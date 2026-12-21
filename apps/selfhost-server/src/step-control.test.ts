import { describe, expect, it } from 'vitest';
import type { StepControlCommand } from '@secondloop/core';
import {
  StepControlHub,
  type BrowserSessionRef,
  type StepControlHubDeps,
  type StepLocation,
} from './step-control.js';

/**
 * The `stalled` / `operator_takeover` coordinator (Issue #23 WP2/WP4, Issue #30).
 *
 * Three operator decisions drive the container's recovery. Both a `stalled` wait and an
 * attended `operator_takeover` wait indefinitely for an operator decision: Issue #30 removed
 * the 10-minute unattended auto-stop and the 30-minute zero-input idle auto-stop. All side
 * effects are injected, so the decision and status logic is pinned without Docker, a
 * database or Inngest.
 */

const LOCATION: StepLocation = { runId: 'run-1', nodeId: 'node-1', attempt: 1 };

interface SetupOptions {
  browserSessions?: BrowserSessionRef[];
}

function setup(options: SetupOptions = {}) {
  const statusCalls: Array<{ sessionId: string; status: string }> = [];
  const events: string[] = [];
  const waitingPayloads: Array<Record<string, unknown>> = [];
  let browserSessions = options.browserSessions ?? [];

  /** Every hard stop, with the location it was scoped to (review P0-4 per-item assertion). */
  const stopCalls: Array<{ location: StepLocation; reason: string }> = [];
  const deps: StepControlHubDeps = {
    pauseClock: () => events.push('pauseClock'),
    resumeClock: () => events.push('resumeClock'),
    publishCheckpointWaiting: async (params) => {
      waitingPayloads.push(params as unknown as Record<string, unknown>);
      events.push(`waiting:${params.checkpointKind}`);
    },
    publishCheckpointResolved: async (params) => {
      events.push(`resolved:${params.decision}`);
    },
    stopStep: async (location, reason) => {
      stopCalls.push({ location, reason });
      events.push(`stopStep:${reason}`);
    },
    listBrowserSessions: () => browserSessions,
    setBrowserSessionStatus: async (sessionId, status) => {
      statusCalls.push({ sessionId, status });
      events.push(`status:${sessionId}:${status}`);
    },
  };

  const hub = new StepControlHub(deps);
  return {
    hub,
    events,
    statusCalls,
    waitingPayloads,
    stopCalls,
    setBrowserSessions(next: BrowserSessionRef[]) {
      browserSessions = next;
    },
    report: (reason = '连续 8 次滚动没有变化') =>
      hub.reportStall(
        {
          stallReason: reason,
          recentActions: ['browser_scroll', 'browser_scroll'],
          currentUrl: 'https://x/list',
        },
        LOCATION,
      ),
  };
}

describe('StepControlHub — report', () => {
  it('pauses the clock and publishes a stalled checkpoint with no deadline timer', async () => {
    const { hub, events, waitingPayloads, report } = setup();
    const { checkpointId } = await report();

    expect(checkpointId).toMatch(/.+/u);
    expect(events).toContain('pauseClock');
    expect(events).toContain('waiting:stalled');
    const live = hub.stalledFor(LOCATION);
    expect(live?.checkpointKind).toBe('stalled');
    expect(live?.deadlineAtMs).toBeUndefined();
    expect(live?.stallReason).toContain('没有变化');
    expect(waitingPayloads[0]).not.toHaveProperty('deadlineAtMs');
  });

  it('is idempotent: a second report returns the same checkpoint', async () => {
    const { hub, report } = setup();
    const first = await report('a');
    const second = await report('b');
    expect(second.checkpointId).toBe(first.checkpointId);
    expect(hub.stalledFor(LOCATION)?.stallReason).toBe('a');
  });

  it('resolves the browser session from the live list and marks it awaiting_human_login', async () => {
    const env = setup({
      browserSessions: [{ sessionId: 'sess-1', runId: 'run-1', nodeId: 'node-1', attempt: 1 }],
    });
    await env.report();
    expect(env.statusCalls).toEqual([{ sessionId: 'sess-1', status: 'awaiting_human_login' }]);
    expect(env.hub.stalledFor(LOCATION)?.browserSessionId).toBe('sess-1');

    await env.hub.decide(LOCATION, 'continue');
    expect(env.statusCalls).toContainEqual({ sessionId: 'sess-1', status: 'active' });
  });
});

describe('StepControlHub — three decisions', () => {
  it('continue with a hint queues a hint, resumes the clock and resolves as resumed', async () => {
    const { hub, events, report } = setup();
    await report();
    const applied = await hub.decide(LOCATION, 'continue', '换个数据源再抓一次');
    expect(applied).toBe(true);
    const commands = hub.drainCommands(LOCATION);
    expect(commands).toEqual([
      { id: expect.any(String), kind: 'hint', instruction: '换个数据源再抓一次' },
    ]);
    expect(events).toContain('resumeClock');
    expect(events).toContain('resolved:resumed');
    expect(hub.stalledFor(LOCATION)).toBeUndefined();
  });

  it('continue without a hint queues a plain resume', async () => {
    const { hub, report } = setup();
    await report();
    await hub.decide(LOCATION, 'continue');
    const commands: StepControlCommand[] = hub.drainCommands(LOCATION);
    expect(commands).toEqual([{ id: expect.any(String), kind: 'resume' }]);
  });

  it('drops any pending pause when a resume/hint hand-back is queued', async () => {
    const { hub, report } = setup();
    await report();
    hub.queueCommand(LOCATION, { id: 'p', kind: 'pause' });
    hub.queueCommand(LOCATION, { id: 'h', kind: 'hint', instruction: '继续' });
    expect(hub.drainCommands(LOCATION).map((command) => command.kind)).toEqual(['hint']);
  });

  it('takeover keeps the step paused, publishes operator_takeover and arms no auto-stop', async () => {
    const { hub, events, report, statusCalls } = setup({
      browserSessions: [{ sessionId: 'sess-1', runId: 'run-1', nodeId: 'node-1', attempt: 1 }],
    });
    await report();
    const applied = await hub.decide(LOCATION, 'takeover');
    expect(applied).toBe(true);
    expect(events).toContain('waiting:operator_takeover');
    // A pause is queued and no resume happened — the operator is now driving.
    expect(hub.drainCommands(LOCATION).map((command) => command.kind)).toEqual(['pause']);
    expect(events).not.toContain('resumeClock');
    expect(hub.stalledFor(LOCATION)?.operatorTakeover).toBe(true);
    // No auto-stop timer exists: the step waits until an explicit decision.
    expect(events.some((event) => event.startsWith('stopStep:'))).toBe(false);
    expect(
      statusCalls.filter((call) => call.status === 'awaiting_human_login').length,
    ).toBeGreaterThanOrEqual(1);
  });

  it('stop queues a stop, aborts/releases the step, resumes the clock and resolves as stopped', async () => {
    const { hub, events, report } = setup();
    await report();
    const applied = await hub.decide(LOCATION, 'stop');
    expect(applied).toBe(true);
    const commands = hub.drainCommands(LOCATION);
    expect(commands).toEqual([{ id: expect.any(String), kind: 'stop', reason: '用户已停止' }]);
    expect(events).toContain('stopStep:用户已停止');
    expect(events).toContain('resumeClock');
    expect(events).toContain('resolved:stopped');
  });

  it('returns false when there is no live stalled checkpoint', async () => {
    const { hub } = setup();
    expect(await hub.decide(LOCATION, 'stop')).toBe(false);
  });
});

describe('StepControlHub — attended operator takeover (P0-1/P0-2)', () => {
  it('harness-first pause opens an operator_takeover checkpoint, pauses clock and marks browser', async () => {
    const env = setup({
      browserSessions: [{ sessionId: 'sess-1', runId: 'run-1', nodeId: 'node-1', attempt: 1 }],
    });
    const result = await env.hub.reportHarnessPaused(LOCATION, { currentUrl: 'https://x/list' });
    expect(result.mode).toBe('operator_takeover');
    expect(result.checkpointId).toMatch(/.+/u);
    expect(env.events).toContain('pauseClock');
    expect(env.events).toContain('waiting:operator_takeover');
    expect(env.statusCalls).toEqual([{ sessionId: 'sess-1', status: 'awaiting_human_login' }]);
    const live = env.hub.stalledFor(LOCATION);
    expect(live?.checkpointKind).toBe('operator_takeover');
    expect(live?.browserSessionId).toBe('sess-1');
    expect(live?.currentUrl).toBe('https://x/list');
    // No deadline/timer is armed: the wait is steady-state until the operator decides.
    expect(live?.deadlineAtMs).toBeUndefined();
  });

  it('dedupes a repeated freeze receipt so the checkpoint is published once', async () => {
    const env = setup();
    const first = await env.hub.reportHarnessPaused(LOCATION);
    const second = await env.hub.reportHarnessPaused(LOCATION);
    expect(second.mode).toBe('operator_takeover');
    expect(second.checkpointId).toBe(first.checkpointId);
    expect(env.events.filter((event) => event === 'waiting:operator_takeover')).toHaveLength(1);
  });

  it('does not convert an already-open stalled checkpoint when the harness reports its pause', async () => {
    const env = setup();
    const { checkpointId } = await env.report('原地打转');
    const result = await env.hub.reportHarnessPaused(LOCATION);
    expect(result.mode).toBe('stalled');
    expect(result.checkpointId).toBe(checkpointId);
    expect(env.events.filter((event) => event === 'waiting:stalled')).toHaveLength(1);
    expect(env.events.filter((event) => event === 'waiting:operator_takeover')).toHaveLength(0);
  });

  it('gateway-side begin is deduped against an existing takeover checkpoint', async () => {
    const env = setup();
    const first = await env.hub.beginOperatorTakeover(
      { location: LOCATION, browserSessionId: 'sess-1', checkpointId: 'cp-gw' },
      { idleTimerManagedByGateway: true },
    );
    expect(first.deduped).toBe(false);
    const second = await env.hub.beginOperatorTakeover(
      { location: LOCATION, browserSessionId: 'sess-1', checkpointId: 'cp-gw-2' },
      { idleTimerManagedByGateway: true },
    );
    expect(second.deduped).toBe(true);
    expect(second.checkpointId).toBe('cp-gw');
    expect(env.events.filter((event) => event === 'waiting:operator_takeover')).toHaveLength(1);
  });

  it('recordOperatorInput is a harmless no-op without an idle timer', async () => {
    const env = setup({
      browserSessions: [{ sessionId: 'sess-1', runId: 'run-1', nodeId: 'node-1', attempt: 1 }],
    });
    await env.hub.reportHarnessPaused(LOCATION);
    env.hub.recordOperatorInput('sess-1');
    expect(env.hub.stalledFor(LOCATION)).toBeDefined();
    expect(env.events.some((event) => event.startsWith('stopStep:'))).toBe(false);
  });

  it('finishOperatorTakeover clears the entry and restores the browser session', async () => {
    const env = setup({
      browserSessions: [{ sessionId: 'sess-1', runId: 'run-1', nodeId: 'node-1', attempt: 1 }],
    });
    await env.hub.reportHarnessPaused(LOCATION);
    await env.hub.finishOperatorTakeover(LOCATION);
    expect(env.hub.stalledFor(LOCATION)).toBeUndefined();
    expect(env.events).toContain('status:sess-1:active');
    // A later stall report must open a fresh checkpoint rather than silently dedupe.
    const reopened = await env.report('再次卡死');
    expect(reopened.checkpointId).toMatch(/.+/u);
    expect(env.hub.stalledFor(LOCATION)?.stallReason).toBe('再次卡死');
  });
});

/**
 * Issue #52 stage B review P0-4: an element step runs one container per item, all at the same
 * attempt number. A stop keyed on `(run, node, attempt)` alone released a sibling item's
 * container — and with two items parked at once, the operator's decision could not even say
 * which checkpoint it answered.
 */
describe('StepControlHub — per-item stops', () => {
  const ITEM_A: StepLocation = { runId: 'run-1', nodeId: 'node-1', itemKey: 'e1', attempt: 1 };
  const ITEM_B: StepLocation = { runId: 'run-1', nodeId: 'node-1', itemKey: 'e2', attempt: 1 };

  async function parkBoth(hub: StepControlHub): Promise<void> {
    for (const location of [ITEM_A, ITEM_B]) {
      await hub.reportStall(
        { stallReason: '连续 8 次滚动没有变化', recentActions: ['browser_scroll'] },
        location,
      );
    }
  }

  it('keeps two items of one attempt in separate checkpoints', async () => {
    const { hub, waitingPayloads } = setup();
    await parkBoth(hub);

    expect(hub.stalledFor(ITEM_A)?.location.itemKey).toBe('e1');
    expect(hub.stalledFor(ITEM_B)?.location.itemKey).toBe('e2');
    expect(waitingPayloads.map((payload) => (payload['location'] as StepLocation).itemKey)).toEqual([
      'e1',
      'e2',
    ]);
  });

  it('stops only the addressed item and leaves its sibling working', async () => {
    const { hub, stopCalls, events } = setup();
    await parkBoth(hub);

    await expect(hub.decide(ITEM_A, 'stop')).resolves.toBe(true);

    expect(stopCalls).toHaveLength(1);
    expect(stopCalls[0]?.location).toMatchObject({ nodeId: 'node-1', itemKey: 'e1', attempt: 1 });
    // The sibling is untouched: its checkpoint and its command queue survive.
    expect(hub.stalledFor(ITEM_A)).toBeUndefined();
    expect(hub.stalledFor(ITEM_B)?.location.itemKey).toBe('e2');
    expect(hub.drainCommands(ITEM_B)).toEqual([]);
    expect(events.filter((event) => event === 'stopStep:用户已停止')).toHaveLength(1);
  });

  it('resolves a decision that names no item to the single live checkpoint', async () => {
    const { hub, stopCalls } = setup();
    await hub.reportStall(
      { stallReason: '卡住', recentActions: ['browser_scroll'] },
      ITEM_B,
    );

    // The operator's stall-decision route carries (run, node, attempt) but not the item.
    await expect(
      hub.decide({ runId: 'run-1', nodeId: 'node-1', attempt: 1 }, 'stop'),
    ).resolves.toBe(true);
    expect(stopCalls[0]?.location.itemKey).toBe('e2');
  });

  it('refuses an item-less decision when two items are parked, instead of taking one down', async () => {
    const { hub, stopCalls } = setup();
    await parkBoth(hub);

    await expect(
      hub.decide({ runId: 'run-1', nodeId: 'node-1', attempt: 1 }, 'stop'),
    ).resolves.toBe(false);
    expect(stopCalls).toHaveLength(0);
    expect(hub.stalledFor(ITEM_A)).toBeDefined();
    expect(hub.stalledFor(ITEM_B)).toBeDefined();
  });

  it('scopes a takeover stop to the item that owns the browser session', async () => {
    const { hub, stopCalls, statusCalls } = setup({
      browserSessions: [
        { sessionId: 'sess-e1', runId: 'run-1', nodeId: 'node-1', itemKey: 'e1', attempt: 1 },
        { sessionId: 'sess-e2', runId: 'run-1', nodeId: 'node-1', itemKey: 'e2', attempt: 1 },
      ],
    });
    await hub.beginOperatorTakeover({ location: ITEM_A, reason: '请求接管' });
    // The takeover parked the item's own session, not the node's first row.
    expect(statusCalls.map((call) => call.sessionId)).toEqual(['sess-e1']);

    await hub.decide(ITEM_A, 'stop');
    expect(stopCalls[0]?.location.itemKey).toBe('e1');
    // Only the addressed item's checkpoint was cleared.
    expect(hub.stalledFor(ITEM_B)).toBeUndefined();
  });
});
