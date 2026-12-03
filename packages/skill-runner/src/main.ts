#!/usr/bin/env node
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentTool } from '@earendil-works/pi-agent-core';
import { summarizeCollectedOutput } from './harness.js';
import { SkillHarness } from './harness.js';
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

  const harness = await SkillHarness.create({
    workspaceDir: WORKSPACE_DIR,
    streamFn,
    ...(extraTools.length === 0 ? {} : { extraTools }),
  });

  const scratch = await mkdtemp(join(tmpdir(), 'secondloop-skill-'));
  try {
    const run = await harness.run(SKILL_PROMPT);
    // A Skill that writes a manifest in its own invented shape is a recurring failure mode;
    // the model simply guesses key names it was never given. Feeding the validator's own
    // message back as one more turn lets it correct itself against the real contract
    // instead of the run dying on a schema the Skill never saw.
    const validated = await harness.collectOutput().catch(async (error: unknown) => {
      if (!(error instanceof OutputManifestError)) throw error;
      await harness.run(
        `The output manifest was rejected: ${error.message}\n` +
          'Rewrite /workspace/output/manifest.json so it matches the required shape exactly ' +
          '(top-level keys: schemaVersion: 1, summary, artifacts[] with relativePath, type, ' +
          'mimeType). Do not invent other key names.',
      );
      return harness.collectOutput();
    });
    const summary = summarizeCollectedOutput(validated);

    process.stdout.write(
      JSON.stringify({
        ok: true,
        outputText: run.outputText,
        manifest: summary.manifest,
        artifacts: summary.inventory,
      }),
    );
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stdout.write(JSON.stringify({ ok: false, error: message }));
  process.exitCode = 1;
});
