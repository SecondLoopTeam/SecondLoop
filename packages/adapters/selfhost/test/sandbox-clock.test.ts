import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ContainerSpec, DockerEngine } from '../src/docker.js';
import { createSelfhostSandbox, type SelfhostSandbox } from '../src/sandbox.js';

/**
 * Sandbox clock semantics after Issue #30.
 *
 * There is no active wall-clock ceiling any more: a job runs until its container exits or the
 * operator stops it. The pause/resume clock bookkeeping is kept because token grace and the
 * outer wait still ask how long a job spent paused for a human.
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

describe('sandbox job clock', () => {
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

  it('never kills a running job for elapsed time (no active wall-clock ceiling)', async () => {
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
      budget: { maxTokens: 100 },
      llmProxyToken: 'token',
      callbackUrl: 'http://control.test/api/internal/sandbox-callback',
      callbackSecret: 'secret',
      lifecycleMode: 'ephemeral',
    });

    // Far past any old wall-clock budget: the job stays alive, no timeout kill.
    await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000);
    expect(docker.killed).toBe(false);

    // Pause/resume bookkeeping still works (used by token grace).
    expect(sandbox.pauseJobClock(jobId)).toBe(true);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(docker.killed).toBe(false);
    expect(sandbox.resumeJobClock(jobId)).toBe(true);
    expect(docker.killed).toBe(false);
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
      budget: { maxTokens: 100 },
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
      budget: { maxTokens: 100 },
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


  it('isolates clock operations between sibling items sharing run/node/attempt (Issue #158)', async () => {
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
    const base = {
      runId: 'run-item-clock',
      nodeId: 'node-item-clock',
      attempt: 1,
      skillUri: 'skill://nonexistent',
      upstream: [],
      blackboardSnapshot: { version: 1, contentHash: 'hash', entries: {}, assetUris: {} },
      budget: { maxTokens: 100 },
      llmProxyToken: 'token',
      callbackUrl: 'http://control.test/api/internal/sandbox-callback',
      callbackSecret: 'secret',
      lifecycleMode: 'ephemeral' as const,
    };
    await sandbox.dispatchSkillJob({ ...base, itemKey: 'item-a' });
    await sandbox.dispatchSkillJob({ ...base, itemKey: 'item-b' });

    // Without an itemKey the two sibling jobs are ambiguous: refuse instead of hitting A.
    expect(sandbox.pauseJobClockByRun('run-item-clock', 'node-item-clock', 1)).toBe(false);
    expect(sandbox.isJobClockPausedByRun('run-item-clock', 'node-item-clock', 1, 'item-a')).toBe(
      false,
    );
    expect(sandbox.isJobClockPausedByRun('run-item-clock', 'node-item-clock', 1, 'item-b')).toBe(
      false,
    );
    expect(sandbox.pausedMsByRun('run-item-clock', 'node-item-clock', 1)).toBe(0);

    expect(sandbox.pauseJobClockByRun('run-item-clock', 'node-item-clock', 1, 'item-a')).toBe(
      true,
    );
    expect(sandbox.isJobClockPausedByRun('run-item-clock', 'node-item-clock', 1, 'item-a')).toBe(
      true,
    );
    expect(sandbox.isJobClockPausedByRun('run-item-clock', 'node-item-clock', 1, 'item-b')).toBe(
      false,
    );
    await vi.advanceTimersByTimeAsync(7_000);
    expect(sandbox.pausedMsByRun('run-item-clock', 'node-item-clock', 1, 'item-a')).toBe(7_000);
    expect(sandbox.pausedMsByRun('run-item-clock', 'node-item-clock', 1, 'item-b')).toBe(0);
    expect(sandbox.resumeJobClockByRun('run-item-clock', 'node-item-clock', 1, 'item-b')).toBe(
      true,
    );
    expect(sandbox.isJobClockPausedByRun('run-item-clock', 'node-item-clock', 1, 'item-a')).toBe(
      true,
    );
    expect(sandbox.resumeJobClockByRun('run-item-clock', 'node-item-clock', 1, 'item-a')).toBe(
      true,
    );
    expect(sandbox.isJobClockPausedByRun('run-item-clock', 'node-item-clock', 1, 'item-a')).toBe(
      false,
    );
  });
});
