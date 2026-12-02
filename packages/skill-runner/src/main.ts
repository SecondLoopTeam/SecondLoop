#!/usr/bin/env node
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { summarizeCollectedOutput } from './harness.js';
import { SkillHarness } from './harness.js';
import { createProxyStreamFn } from './proxy-stream.js';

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

async function main(): Promise<void> {
  // The proxy stream fn is the only network egress; it carries a job-scoped token and
  // never a provider API key.
  const streamFn = createProxyStreamFn({
    proxyUrl: LLM_PROXY_URL,
    token: LLM_PROXY_TOKEN,
    modelRef: MODEL_REF,
  });

  const harness = await SkillHarness.create({ workspaceDir: WORKSPACE_DIR, streamFn });

  const scratch = await mkdtemp(join(tmpdir(), 'secondloop-skill-'));
  try {
    const run = await harness.run(SKILL_PROMPT);
    const validated = await harness.collectOutput();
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
