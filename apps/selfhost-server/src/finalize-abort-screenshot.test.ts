import { describe, expect, it, vi } from 'vitest';
import type { CanvasStreamEvent } from '@secondloop/core';
import type { Dependencies } from './deps.js';
import { ABORT_SCREENSHOT_TIMEOUT_MS, finalizeAbortedNode } from './routes.js';

function event(overrides: Partial<CanvasStreamEvent>): CanvasStreamEvent {
  return {
    runId: 'run-1',
    nodeId: 'n1',
    attempt: 1,
    seq: 1,
    ts: 1000,
    kind: 'node_started',
    payload: {},
    ...overrides,
  };
}

function harness(options: {
  priorEvents?: CanvasStreamEvent[];
  sessions?: Array<{ workspaceId: string; runId: string; nodeId: string; attempt: number; itemKey?: string }>;
  capture?: () => Promise<void>;
}) {
  const events: CanvasStreamEvent[] = [...(options.priorEvents ?? [])];
  const published: CanvasStreamEvent[] = [];
  const captureStepShots = vi.fn(options.capture ?? (async () => {}));
  const browserGateway = {
    captureStepShots,
    listSessions: () => options.sessions ?? [],
    releaseJobSession: async () => true,
  };
  const deps = {
    config: { workspaceId: 'ws-1' },
    sandbox: {},
    browserGateway,
    eventBus: {
      async replayAfterSeq(_runId: string, afterSeq: number) {
        return events.filter((entry) => entry.seq > afterSeq);
      },
      async publish(_runId: string, entry: CanvasStreamEvent) {
        published.push(entry);
        events.push(entry);
        return entry.seq;
      },
    },
    repository: { async clearActiveJob() {} },
  } as unknown as Dependencies;
  return { deps, captureStepShots, published };
}

const liveSession = {
  workspaceId: 'ws-1',
  runId: 'run-1',
  nodeId: 'n1',
  attempt: 1,
};

describe('finalizeAbortedNode abort screenshot guards', () => {
  it('skips captureStepShots when no live browser session exists (already aborted/closed)', async () => {
    const h = harness({ sessions: [] });

    await finalizeAbortedNode(h.deps, {
      runId: 'run-1',
      nodeId: 'n1',
      attempt: 1,
      reason: 'operator_aborted',
      error: 'operator aborted',
      releaseReason: 'node_aborted',
      priorEvents: [event({})],
      producedIds: [],
    });

    expect(h.captureStepShots).not.toHaveBeenCalled();
    expect(h.published.some((entry) => entry.kind === 'node_aborted')).toBe(true);
  });

  it('skips captureStepShots when the attempt already has a node_aborted event', async () => {
    const prior = [
      event({}),
      event({ seq: 2, kind: 'node_aborted', payload: { reason: 'aborted before result' } }),
    ];
    const h = harness({ sessions: [liveSession], priorEvents: prior });

    await finalizeAbortedNode(h.deps, {
      runId: 'run-1',
      nodeId: 'n1',
      attempt: 1,
      reason: 'run_aborted',
      error: 'run aborted',
      releaseReason: 'run_aborted',
      priorEvents: prior,
      producedIds: [],
    });

    expect(h.captureStepShots).not.toHaveBeenCalled();
  });

  it('captures a failure screenshot for a live session in the normal abort case', async () => {
    const h = harness({ sessions: [liveSession] });

    await finalizeAbortedNode(h.deps, {
      runId: 'run-1',
      nodeId: 'n1',
      attempt: 1,
      reason: 'operator_aborted',
      error: 'operator aborted',
      releaseReason: 'node_aborted',
      priorEvents: [event({})],
      producedIds: [],
    });

    expect(h.captureStepShots).toHaveBeenCalledTimes(1);
    expect(h.captureStepShots).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceId: 'ws-1',
        runId: 'run-1',
        nodeId: 'n1',
        attempt: 1,
        status: 'aborted',
      }),
    );
  });

  it('bounds a hung captureStepShots with a short timeout so Stop cannot hang', async () => {
    vi.useFakeTimers();
    try {
      const h = harness({
        sessions: [liveSession],
        capture: () => new Promise<void>(() => {}),
      });

      const finalizing = finalizeAbortedNode(h.deps, {
        runId: 'run-1',
        nodeId: 'n1',
        attempt: 1,
        reason: 'operator_aborted',
        error: 'operator aborted',
        releaseReason: 'node_aborted',
        priorEvents: [event({})],
        producedIds: [],
      });

      await vi.advanceTimersByTimeAsync(ABORT_SCREENSHOT_TIMEOUT_MS);
      await finalizing;

      expect(h.captureStepShots).toHaveBeenCalledTimes(1);
      expect(h.published.some((entry) => entry.kind === 'node_aborted')).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});
