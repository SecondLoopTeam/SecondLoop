import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ContainerSpec, DockerEngine } from '../src/docker.js';
import { createSelfhostSandbox, type SelfhostSandbox } from '../src/sandbox.js';

/**
 * Active wall-clock semantics (Issue #23 WP1).
 *
 * The node budget used to be one fixed deadline. With human-in-the-loop pauses, time the
 * operator spends logging in or confirming an action must not count against the step's
 * execution budget: `pauseJobClock` freezes the charge, `resumeJobClock` banks the paused
 * interval, and only active milliseconds can trip the timeout.
 */

function clockDocker(): DockerEngine & {
  killed: boolean;
  specs: ContainerSpec[];
} {
  const state = { killed: false, specs: [] as ContainerSpec[] };
  return {
    get killed() {
      return state.killed;
    },
    specs: state.specs,
    async createContainer(_name: string, spec: ContainerSpec) {
      state.specs.push(spec);
      return 'fake-container';
    },
    async startContainer() {},
    async killContainer() {
      state.killed = true;
    },
    async removeContainer() {},
    async logs() {
      return '{"ok":false,"error":"timed out"}';
    },
    async inspectState() {
      return state.killed ? { running: false, exitCode: 137 } : { running: true, exitCode: null };
    },
  } as unknown as DockerEngine & { killed: boolean; specs: ContainerSpec[] };
}

describe('sandbox active wall-clock', () => {
  let workdirRoot: string;
  let sandbox: SelfhostSandbox | undefined;

  beforeEach(async () => {
    workdirRoot = await mkdtemp(join(tmpdir(), 'sl-clock-'));
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2030-01-01T00:00:00.000Z'));
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(null, { status: 204 })),
    );
  });

  afterEach(async () => {
    if (sandbox !== undefined) await sandbox.cleanup().catch(() => {});
    sandbox = undefined;
    vi.unstubAllGlobals();
    vi.useRealTimers();
    await rm(workdirRoot, { recursive: true, force: true });
  });

  it('does not count a paused interval toward the node timeout', async () => {
    const docker = clockDocker();
    sandbox = createSelfhostSandbox({
      docker,
      workdirRoot,
      image: 'secondloop-sandbox:test',
      limits: { memoryMb: 128, cpus: 0.5, pidsLimit: 64 },
      publicBaseUrl: 'http://control.test',
      modelRef: 'test-model',
      pollIntervalMs: 100,
    });

    const { jobId } = await sandbox.dispatchSkillJob({
      runId: 'run-clock',
      nodeId: 'node-clock',
      attempt: 1,
      skillUri: 'skill://nonexistent',
      upstream: [],
      blackboardSnapshot: { version: 1, contentHash: 'hash', entries: {}, assetUris: {} },
      budget: { maxSteps: 15, maxTokens: 100, timeoutSec: 10 },
      llmProxyToken: 'token',
      callbackUrl: 'http://control.test/api/internal/sandbox-callback',
      callbackSecret: 'secret',
      lifecycleMode: 'ephemeral',
    });

    // 6s of active work: below the 10s cap.
    await vi.advanceTimersByTimeAsync(6_000);
    expect(docker.killed).toBe(false);

    // Pause, then let 20s pass for a human. None of it is charged.
    expect(sandbox.pauseJobClock(jobId)).toBe(true);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(docker.killed).toBe(false);

    // Resume and spend 5 more active seconds: 6 + 5 = 11 > 10, so it finally times out.
    expect(sandbox.resumeJobClock(jobId)).toBe(true);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(docker.killed).toBe(true);
  });

  it('reports accumulated paused milliseconds for token-grace accounting (P0-3)', async () => {
    const docker = clockDocker();
    sandbox = createSelfhostSandbox({
      docker,
      workdirRoot,
      image: 'secondloop-sandbox:test',
      limits: { memoryMb: 128, cpus: 0.5, pidsLimit: 64 },
      publicBaseUrl: 'http://control.test',
      modelRef: 'test-model',
      pollIntervalMs: 100,
      browserMcpTimeoutMs: 2_700_000,
    });

    await sandbox.dispatchSkillJob({
      runId: 'run-paused',
      nodeId: 'node-paused',
      attempt: 1,
      skillUri: 'skill://nonexistent',
      upstream: [],
      blackboardSnapshot: { version: 1, contentHash: 'hash', entries: {}, assetUris: {} },
      budget: { maxSteps: 15, maxTokens: 100, timeoutSec: 10 },
      llmProxyToken: 'token',
      callbackUrl: 'http://control.test/api/internal/sandbox-callback',
      callbackSecret: 'secret',
      lifecycleMode: 'ephemeral',
    });

    expect(docker.specs[0]?.env['SECONDLOOP_BROWSER_MCP_TIMEOUT_MS']).toBe('2700000');
    expect(sandbox.pausedMsByRun('run-paused', 'node-paused', 1)).toBe(0);
    expect(sandbox.pauseJobClockByRun('run-paused', 'node-paused', 1)).toBe(true);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(sandbox.pausedMsByRun('run-paused', 'node-paused', 1)).toBe(10_000);
    expect(sandbox.resumeJobClockByRun('run-paused', 'node-paused', 1)).toBe(true);
    expect(sandbox.pausedMsByRun('run-paused', 'node-paused', 1)).toBe(10_000);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(sandbox.pausedMsByRun('run-paused', 'node-paused', 1)).toBe(10_000);
  });

  it('can find the live job by run/node/attempt and is idempotent', async () => {
    const docker = clockDocker();
    sandbox = createSelfhostSandbox({
      docker,
      workdirRoot,
      image: 'secondloop-sandbox:test',
      limits: { memoryMb: 128, cpus: 0.5, pidsLimit: 64 },
      publicBaseUrl: 'http://control.test',
      modelRef: 'test-model',
      pollIntervalMs: 100,
    });

    await sandbox.dispatchSkillJob({
      runId: 'run-by',
      nodeId: 'node-by',
      attempt: 2,
      skillUri: 'skill://nonexistent',
      upstream: [],
      blackboardSnapshot: { version: 1, contentHash: 'hash', entries: {}, assetUris: {} },
      budget: { maxSteps: 15, maxTokens: 100, timeoutSec: 10 },
      llmProxyToken: 'token',
      callbackUrl: 'http://control.test/api/internal/sandbox-callback',
      callbackSecret: 'secret',
      lifecycleMode: 'ephemeral',
    });

    expect(sandbox.pauseJobClockByRun('run-by', 'node-by', 2)).toBe(true);
    expect(sandbox.pauseJobClockByRun('run-by', 'node-by', 2)).toBe(true);
    // A paused job is observable, which is what the outer durable wait keys on.
    expect(sandbox.isJobClockPausedByRun('run-by', 'node-by', 2)).toBe(true);
    expect(sandbox.resumeJobClockByRun('run-by', 'node-by', 2)).toBe(true);
    expect(sandbox.isJobClockPausedByRun('run-by', 'node-by', 2)).toBe(false);
    expect(sandbox.resumeJobClockByRun('run-by', 'node-by', 2)).toBe(true);
    // An unknown target is a no-op rather than an exception.
    expect(sandbox.pauseJobClock('missing')).toBe(false);
    expect(sandbox.resumeJobClockByRun('run-by', 'node-by', 99)).toBe(false);
    expect(sandbox.isJobClockPausedByRun('run-by', 'node-by', 99)).toBe(false);
  });
});
