import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { makeDispatchSkillJobParams } from '@secondloop/adapter-tests';
import type { DispatchSkillJobParams } from '@secondloop/core';
import {
  createLocalProcessSandbox,
  type LocalProcessSandbox,
} from '../src/local-sandbox.js';

/**
 * Sandbox clock accounting without Docker (restored from the deleted Docker suite).
 *
 * The local process sandbox is driven by a fake hanging runner: it never produces output and
 * is killed by cleanup(), so the suite only exercises the pause/resume accounting used by
 * token-grace extension and sibling item isolation (Issue #158).
 */

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

let workdirRoot = '';
let runnerPath = '';
let sandbox: LocalProcessSandbox | undefined;

beforeEach(async () => {
  workdirRoot = await mkdtemp(join(tmpdir(), 'sl-clock-'));
  runnerPath = join(workdirRoot, 'hang-runner.mjs');
  await writeFile(runnerPath, 'process.stdin.resume(); setInterval(() => {}, 1000);\n', 'utf8');
});

afterEach(async () => {
  if (sandbox !== undefined) await sandbox.cleanup().catch(() => undefined);
  sandbox = undefined;
  await rm(workdirRoot, { recursive: true, force: true });
});

function makeSandbox(): LocalProcessSandbox {
  sandbox = createLocalProcessSandbox({
    workdirRoot,
    runnerEntryPath: runnerPath,
    publicBaseUrl: 'http://127.0.0.1:9',
    limits: { memoryMb: 128, cpus: 0.5, pidsLimit: 64 },
    jobTimeoutMs: 60_000,
  });
  return sandbox;
}

function clockParams(runId: string, overrides: Record<string, unknown> = {}): DispatchSkillJobParams {
  return makeDispatchSkillJobParams({
    runId,
    nodeId: 'node-clock',
    attempt: 1,
    skillUri: 'skill://nonexistent-clock-test',
    skillMarkdown: '---\nname: clock\ndescription: clock\n---\n',
    upstream: [],
    callbackUrl: 'http://127.0.0.1:9/callback',
    callbackSecret: 'clock-test-secret',
    ...overrides,
  } as never);
}

describe('local sandbox job clock', () => {
  it('reports unknown jobs as no-ops and is idempotent for a live job', async () => {
    const sandboxRef = makeSandbox();
    expect(sandboxRef.pauseJobClock('missing')).toBe(false);
    expect(sandboxRef.resumeJobClock('missing')).toBe(false);
    expect(sandboxRef.pauseJobClockByRun('run-unknown', 'node-clock', 1)).toBe(false);
    expect(sandboxRef.isJobClockPausedByRun('run-unknown', 'node-clock', 1)).toBe(false);
    expect(sandboxRef.pausedMsByRun('run-unknown', 'node-clock', 1)).toBe(0);

    await sandboxRef.dispatchSkillJob(clockParams('run-clock'));
    expect(sandboxRef.pausedMsByRun('run-clock', 'node-clock', 1)).toBe(0);
    expect(sandboxRef.pauseJobClockByRun('run-clock', 'node-clock', 1)).toBe(true);
    expect(sandboxRef.pauseJobClockByRun('run-clock', 'node-clock', 1)).toBe(true);
    expect(sandboxRef.isJobClockPausedByRun('run-clock', 'node-clock', 1)).toBe(true);
    await sleep(60);
    expect(sandboxRef.pausedMsByRun('run-clock', 'node-clock', 1)).toBeGreaterThanOrEqual(30);
    expect(sandboxRef.resumeJobClockByRun('run-clock', 'node-clock', 1)).toBe(true);
    expect(sandboxRef.resumeJobClockByRun('run-clock', 'node-clock', 1)).toBe(true);
    expect(sandboxRef.isJobClockPausedByRun('run-clock', 'node-clock', 1)).toBe(false);
    const banked = sandboxRef.pausedMsByRun('run-clock', 'node-clock', 1);
    await sleep(50);
    expect(sandboxRef.pausedMsByRun('run-clock', 'node-clock', 1)).toBe(banked);
  });

  it('isolates clock operations between sibling items sharing run/node/attempt (Issue #158)', async () => {
    const sandboxRef = makeSandbox();
    await sandboxRef.dispatchSkillJob(clockParams('run-item-clock', { itemKey: 'item-a' }));
    await sandboxRef.dispatchSkillJob(clockParams('run-item-clock', { itemKey: 'item-b' }));

    // Without an itemKey the two sibling jobs are ambiguous: refuse instead of hitting A.
    expect(sandboxRef.pauseJobClockByRun('run-item-clock', 'node-clock', 1)).toBe(false);
    expect(sandboxRef.isJobClockPausedByRun('run-item-clock', 'node-clock', 1, 'item-a')).toBe(false);
    expect(sandboxRef.isJobClockPausedByRun('run-item-clock', 'node-clock', 1, 'item-b')).toBe(false);
    expect(sandboxRef.pausedMsByRun('run-item-clock', 'node-clock', 1)).toBe(0);

    expect(sandboxRef.pauseJobClockByRun('run-item-clock', 'node-clock', 1, 'item-a')).toBe(true);
    expect(sandboxRef.isJobClockPausedByRun('run-item-clock', 'node-clock', 1, 'item-a')).toBe(true);
    expect(sandboxRef.isJobClockPausedByRun('run-item-clock', 'node-clock', 1, 'item-b')).toBe(false);
    await sleep(60);
    expect(sandboxRef.pausedMsByRun('run-item-clock', 'node-clock', 1, 'item-a')).toBeGreaterThanOrEqual(30);
    expect(sandboxRef.pausedMsByRun('run-item-clock', 'node-clock', 1, 'item-b')).toBe(0);
    expect(sandboxRef.resumeJobClockByRun('run-item-clock', 'node-clock', 1, 'item-b')).toBe(true);
    expect(sandboxRef.isJobClockPausedByRun('run-item-clock', 'node-clock', 1, 'item-a')).toBe(true);
    expect(sandboxRef.resumeJobClockByRun('run-item-clock', 'node-clock', 1, 'item-a')).toBe(true);
    expect(sandboxRef.isJobClockPausedByRun('run-item-clock', 'node-clock', 1, 'item-a')).toBe(false);
  });
});
