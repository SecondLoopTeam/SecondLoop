#!/usr/bin/env node
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentTool } from '@earendil-works/pi-agent-core';
import { StreamableHttpTransport } from '@earendil-works/pi-mcp';
import { SkillHarness, diagnoseRunFailure, summarizeCollectedOutput } from './harness.js';
import { connectMcpServer, type McpServerConnection } from './mcp-tools.js';
import { createProxyStreamFn } from './proxy-stream.js';
import { createImageTool } from './image-tool.js';
import { createCheckControlTool, createControlPoller } from './control-poll.js';
import { createFileTools } from './file-tools.js';
import { OutputManifestError } from './output-manifest.js';

/**
 * Container entrypoint for the trusted outer harness.
 *
 * The harness runs the untrusted Skill, then validates `/workspace/output/manifest.json`
 * and prints only the collected inventory to stdout. The control plane reads that JSON
 * and uploads the files itself; nothing here holds storage or database credentials.
 */

const WORKSPACE_DIR = process.env.SECONDLOOP_WORKSPACE_DIR ?? '/workspace';
const SKILL_PROMPT = process.env.SECONDLOOP_SKILL_PROMPT ?? '';
const LLM_PROXY_URL = process.env.SECONDLOOP_LLM_PROXY_URL ?? '';
const LLM_PROXY_TOKEN = process.env.SECONDLOOP_LLM_PROXY_TOKEN ?? '';
const MODEL_REF = process.env.SECONDLOOP_MODEL_REF ?? '';
const IMAGE_MODEL_REF = process.env.SECONDLOOP_IMAGE_MODEL_REF ?? '';
const CONTROL_URL = process.env.SECONDLOOP_CONTROL_URL ?? '';
const BROWSER_MCP_URL = process.env.SECONDLOOP_BROWSER_MCP_URL ?? '';
const BROWSER_MCP_TOKEN = process.env.SECONDLOOP_BROWSER_MCP_TOKEN ?? '';
// The per-node step ceiling the control plane injected. Absent/empty means "no container-side
// limit" (older deployments); the gateway still enforces its own backstop.
// Accept only a positive integer: `Number('')` is 0 and a negative would trip the guard on
// the very first tool call, so anything else falls back to "no container-side ceiling".
const MAX_STEPS = (() => {
  const raw = process.env.SECONDLOOP_MAX_STEPS;
  if (raw === undefined || raw.trim() === '') return undefined;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
})();
/**
 * How long one browser MCP call may take.
 *
 * `request_human_login` holds its response for the whole in-place wait window (five minutes
 * by default) so the operator can finish a login. A 60s client timeout cut that off and threw
 * the step away at the 60-second mark, which broke both the in-place resume (path A) and the
 * suspended-for-later answer (path B) that arrives only when the window closes. The default
 * therefore sits above the gateway's window; the control plane can still tighten or extend it.
 */
const BROWSER_MCP_TIMEOUT_MS = Number(process.env.SECONDLOOP_BROWSER_MCP_TIMEOUT_MS ?? '') || 360_000;

async function main(): Promise<void> {
  // The proxy stream fn is the only network egress; it carries a job-scoped token and
  // never a provider API key.
  const streamFn = createProxyStreamFn({
    proxyUrl: LLM_PROXY_URL,
    token: LLM_PROXY_TOKEN,
    modelRef: MODEL_REF,
  });

  // The two tools every Skill may reach, each gated by its own `allowedTools` entry. They
  // are built here rather than in the harness because only the container knows the proxy
  // URL and its job token.
  // Every Skill needs to read its inputs and write its deliverable. Without these two the
  // model has no way to produce `/workspace/output/manifest.json` at all, so the harness
  // fails every run with "cannot read output manifest" no matter what the Skill says.
  const extraTools: AgentTool[] = createFileTools({
    workspaceDir: WORKSPACE_DIR,
    outputDir: join(WORKSPACE_DIR, 'output'),
  });
  if (IMAGE_MODEL_REF !== '') {
    extraTools.push(
      createImageTool({
        proxyUrl: LLM_PROXY_URL,
        token: LLM_PROXY_TOKEN,
        modelRef: IMAGE_MODEL_REF,
        outputDir: join(WORKSPACE_DIR, 'output'),
      }),
    );
  }
  if (CONTROL_URL !== '') {
    extraTools.push(
      createCheckControlTool(
        createControlPoller({ controlUrl: CONTROL_URL, token: LLM_PROXY_TOKEN }),
      ),
    );
  }

  // Connect the zero-key Browser MCP gateway when the control plane injected its endpoint
  // and job token. The Skill never learns a Cookie or a CDP URL; it only gets these six
  // semantic tools, filtered further by its SKILL.md `allowedTools` inside the harness.
  const mcpConnections: McpServerConnection[] = [];
  let harness!: SkillHarness;
  try {
    if (BROWSER_MCP_URL !== '' && BROWSER_MCP_TOKEN !== '') {
      const transport = new StreamableHttpTransport({
        url: BROWSER_MCP_URL,
        headers: { Authorization: `Bearer ${BROWSER_MCP_TOKEN}` },
      });
      mcpConnections.push(
        await connectMcpServer('browser', transport, { requestTimeoutMs: BROWSER_MCP_TIMEOUT_MS }),
      );
    }
    harness = await SkillHarness.create({
      workspaceDir: WORKSPACE_DIR,
      streamFn,
      ...(extraTools.length === 0 ? {} : { extraTools }),
      ...(mcpConnections.length === 0 ? {} : { mcpConnections }),
      ...(MAX_STEPS === undefined ? {} : { maxSteps: MAX_STEPS }),
    });
  } catch (error) {
    // Nothing owns the MCP transports yet, so close them here rather than leak the HTTP/SSE
    // long-connections that would otherwise keep the container process alive.
    await Promise.allSettled(mcpConnections.map((connection) => connection.client.close()));
    throw error;
  }

  const scratch = await mkdtemp(join(tmpdir(), 'secondloop-skill-'));
  try {
    const run = await harness.run(SKILL_PROMPT);
    const initialDiagnosis = diagnoseRunFailure(run.messages);
    if (initialDiagnosis.streamError !== undefined) {
      throw new Error(`LLM stream failed: ${initialDiagnosis.streamError}`);
    }
    // A Skill that writes a manifest in its own invented shape is a recurring failure mode;
    // the model simply guesses key names it was never given. Feeding the validator's own
    // message back as one more turn lets it correct itself against the real contract
    // instead of the run dying on a schema the Skill never saw.
    const validated = await harness.collectOutput().catch(async (error: unknown) => {
      if (!(error instanceof OutputManifestError)) throw error;
      // Do not waste another turn when a tool already failed and no manifest exists:
      // surface the underlying tool error directly so the operator sees why it stopped.
      if (initialDiagnosis.toolError !== undefined && error.message.includes('cannot read output manifest')) {
        throw new Error(initialDiagnosis.toolError);
      }
      const retryRun = await harness.run(
        `The output manifest was rejected: ${error.message}\n` +
          'Rewrite /workspace/output/manifest.json so it matches the required shape exactly ' +
          '(top-level keys: schemaVersion: 1, summary, artifacts[] with relativePath, type, ' +
          'mimeType). Do not invent other key names.',
      );
      const retryDiagnosis = diagnoseRunFailure(retryRun.messages);
      if (retryDiagnosis.streamError !== undefined) {
        throw new Error(`LLM stream failed: ${retryDiagnosis.streamError}`);
      }
      return harness.collectOutput().catch((finalError: unknown) => {
        const detail = retryDiagnosis.toolError ?? retryDiagnosis.assistantText;
        if (detail !== undefined && finalError instanceof OutputManifestError) {
          throw new Error(`${detail.slice(0, 400)} (${finalError.message})`);
        }
        throw finalError;
      });
    });
    const summary = summarizeCollectedOutput(validated);

    process.stdout.write(
      JSON.stringify({
        ok: true,
        outputText: run.outputText,
        manifest: summary.manifest,
        artifacts: summary.inventory,
        // The harness already measured these for the manifest; carrying them on the result
        // line is what lets the control plane show a real duration and token count on the
        // card. Without it every sandbox step reported zero, which reads as "the model did
        // nothing" on a node that just spent a minute inside a container.
        metrics: summary.manifest.metrics,
      }),
    );
  } finally {
    // Release the MCP transports (HTTP/SSE) before exiting: a leaked connection keeps the
    // container process alive and its children unreaped.
    await harness.close().catch(() => undefined);
    await rm(scratch, { recursive: true, force: true });
  }
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stdout.write(JSON.stringify({ ok: false, error: message }));
  process.exitCode = 1;
});
