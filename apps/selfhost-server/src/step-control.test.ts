import { describe, expect, it } from 'vitest';
import type { StepControlCommand } from '@secondloop/core';
import {
  StepControlHub,
  openBudgetSoftLimitStall,
  type BrowserSessionRef,
  type StepControlHubDeps,
  type StepLocation,
} from './step-control.js';

/**
 * The `stalled` / `operator_takeover` coordinator (Issue #23 WP2/WP4).
 *
 * Three operator decisions drive the container's recovery, an unattended `stalled` wait
 * auto-stops after ten minutes, and an attended `operator_takeover` is governed by a
 * 30-minute zero-input idle timer that user input refreshes. All side effects are injected,
 * so the decision, status and timeout logic is pinned without Docker, a database or Inngest.
 */

const LOCATION: StepLocation = { runId: 'run-1', nodeId: 'node-1', attempt: 1 };

interface TimerRecord {
  id: number;
  ms: number;
  fn: () => void;
  cleared: boolean;
  fired?: boolean;
}

interface SetupOptions {
  unattendedTimeoutMs?: number;
  operatorIdleTimeoutMs?: number;
  browserSessions?: BrowserSessionRef[];
}

function setup(options: SetupOptions | number = {}) {
  const opts: SetupOptions = typeof options === 'number' ? { unattendedTimeoutMs: options } : options;
  const state = { now: 1_000_000 };
  const timers: TimerRecord[] = [];
  const statusCalls: Array<{ sessionId: string; status: string }> = [];
  const idleStops: Array<{ location: StepLocation; browserSessionId?: string; message: string }> = [];
  let nextTimer = 0;
  const events: string[] = [];
  let browserSessions = opts.browserSessions ?? [];

  const deps: StepControlHubDeps = {
    unattendedTimeoutMs: opts.unattendedTimeoutMs ?? 600_000,
    operatorIdleTimeoutMs: opts.operatorIdleTimeoutMs ?? 30 * 60 * 1000,
    now: () => state.now,
    setTimer: (fn, ms) => {
      nextTimer += 1;
      const record: TimerRecord = { id: nextTimer, ms, fn, cleared: false };
      timers.push(record);
      return record.id as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimer: (id) => {
      const timer = timers.find((entry) => entry.id === (id as unknown as number));
      if (timer !== undefined) timer.cleared = true;
    },
    pauseClock: () => events.push('pauseClock'),
    resumeClock: () => events.push('resumeClock'),
    publishCheckpointWaiting: async (params) => {
      events.push(`waiting:${params.checkpointKind}`);
    },
    publishCheckpointResolved: async (params) => {
      events.push(`resolved:${params.decision}`);
    },
    stopStep: async (_location, reason) => {
      events.push(`stopStep:${reason}`);
    },
    listBrowserSessions: () => browserSessions,
    setBrowserSessionStatus: async (sessionId, status) => {
      statusCalls.push({ sessionId, status });
      events.push(`status:${sessionId}:${status}`);
    },
    onOperatorIdleStop: async (params) => {
      idleStops.push(params);
      events.push('operatorIdleStop');
    },
  };

  const hub = new StepControlHub(deps);
  return {
    hub,
    events,
    timers,
    statusCalls,
    idleStops,
    setBrowserSessions(next: BrowserSessionRef[]) {
      browserSessions = next;
    },
    advance(ms: number) {
      state.now += ms;
      for (const timer of timers) {
        if (!timer.cleared && !timer.fired && state.now >= 1_000_000 + (timer.id > 0 ? timer.ms : 0)) {
          // Timers above are armed at the time of creation; this helper is only used for a
          // single fresh timer in the refresh test. Full firing is done with fireTimers.
          void timer;
        }
      }
    },
    report: (reason = '连续 8 次滚动没有变化') =>
      hub.reportStall(
        { stallReason: reason, recentActions: ['browser_scroll', 'browser_scroll'], currentUrl: 'https://x/list' },
        LOCATION,
      ),
    async fireTimers(ms?: number) {
      for (const timer of timers) {
        if (timer.cleared || timer.fired) continue;
        if (ms !== undefined && timer.ms !== ms) continue;
        timer.fired = true;
        timer.fn();
      }
      // Let the async timeout handlers settle.
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    },
  };
}

describe('StepControlHub — report', () => {
  it('pauses the clock, publishes a stalled checkpoint with a 10-minute deadline, and starts a timer', async () => {
    const { hub, events, timers, report } = setup();
    const { checkpointId } = await report();

    expect(checkpointId).toMatch(/.+/u);
    expect(events).toContain('pauseClock');
    expect(events).toContain('waiting:stalled');
    expect(timers).toHaveLength(1);
    expect(timers[0]?.ms).toBe(600_000);
    const live = hub.stalledFor(LOCATION);
    expect(live?.deadlineAtMs).toBe(1_000_000 + 600_000);
    expect(live?.stallReason).toContain('没有变化');
  });

  it('is idempotent: a second report returns the same checkpoint and opens no new timer', async () => {
    const { hub, timers, report } = setup();
    const first = await report('a');
    const second = await report('b');
    expect(second.checkpointId).toBe(first.checkpointId);
    expect(timers).toHaveLength(1);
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
    const { hub, events, timers, report } = setup();
    await report();
    const applied = await hub.decide(LOCATION, 'continue', '换个数据源再抓一次');
    expect(applied).toBe(true);
    const commands = hub.drainCommands(LOCATION);
    expect(commands).toEqual([{ id: expect.any(String), kind: 'hint', instruction: '换个数据源再抓一次' }]);
    expect(events).toContain('resumeClock');
    expect(events).toContain('resolved:resumed');
    expect(timers[0]?.cleared).toBe(true);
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

  it('takeover keeps the step paused, cancels the unattended timer and arms the 30-minute idle timer', async () => {
    const { hub, events, timers, report, statusCalls } = setup({
      browserSessions: [{ sessionId: 'sess-1', runId: 'run-1', nodeId: 'node-1', attempt: 1 }],
    });
    await report();
    const applied = await hub.decide(LOCATION, 'takeover');
    expect(applied).toBe(true);
    expect(events).toContain('waiting:operator_takeover');
    expect(timers[0]?.cleared).toBe(true);
    // A pause is queued and no resume happened — the operator is now driving.
    expect(hub.drainCommands(LOCATION).map((command) => command.kind)).toEqual(['pause']);
    expect(events).not.toContain('resumeClock');
    expect(hub.stalledFor(LOCATION)?.operatorTakeover).toBe(true);
    // The new timer is the 30-minute attended idle window, not another 10-minute kill.
    const idleTimer = timers.find((timer) => !timer.cleared && timer.ms === 30 * 60 * 1000);
    expect(idleTimer).toBeDefined();
    expect(statusCalls.filter((call) => call.status === 'awaiting_human_login').length).toBeGreaterThanOrEqual(1);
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

describe('StepControlHub — unattended timeout', () => {
  it('auto-stops and releases with the timeout reason when the 10 minutes elapse', async () => {
    const env = setup();
    await env.report();
    await env.fireTimers(600_000);

    const commands = env.hub.drainCommands(LOCATION);
    expect(commands).toEqual([
      { id: expect.any(String), kind: 'stop', reason: '疑似卡死且等待人工确认超时（10 分钟），已自动停止并已释放资源' },
    ]);
    expect(env.events).toContain('stopStep:疑似卡死且等待人工确认超时（10 分钟），已自动停止并已释放资源');
    expect(env.events).toContain('resumeClock');
    expect(env.events).toContain('resolved:stalled_timeout');
    expect(env.hub.stalledFor(LOCATION)).toBeUndefined();
  });

  it('does not let the 10-minute unattended timer stop an operator-taken-over step', async () => {
    const env = setup();
    await env.report();
    await env.hub.decide(LOCATION, 'takeover');
    env.hub.drainCommands(LOCATION);
    await env.fireTimers(600_000);
    expect(env.hub.drainCommands(LOCATION)).toEqual([]);
    expect(env.events.some((event) => event.startsWith('stopStep:'))).toBe(false);
    expect(env.events).not.toContain('resolved:stalled_timeout');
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
    // The 30-minute idle timer is armed, not the 10-minute unattended one.
    expect(env.timers.some((timer) => timer.ms === 30 * 60 * 1000 && !timer.cleared)).toBe(true);
  });

  it('dedupes a repeated freeze receipt so the checkpoint is published and timed once', async () => {
    const env = setup();
    const first = await env.hub.reportHarnessPaused(LOCATION);
    const second = await env.hub.reportHarnessPaused(LOCATION);
    expect(second.mode).toBe('operator_takeover');
    expect(second.checkpointId).toBe(first.checkpointId);
    expect(env.events.filter((event) => event === 'waiting:operator_takeover')).toHaveLength(1);
    expect(env.timers.filter((timer) => timer.ms === 30 * 60 * 1000)).toHaveLength(1);
  });

  it('does not convert an already-open stalled checkpoint when the harness reports its pause', async () => {
    const env = setup();
    const { checkpointId } = await env.report('累计用量已达保护软上限');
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
    // The gateway owns its own timer, so the hub must not arm a duplicate.
    expect(env.timers.filter((timer) => timer.ms === 30 * 60 * 1000)).toHaveLength(0);
  });

  it('auto-stops after the 30-minute zero-input idle window', async () => {
    const env = setup();
    await env.hub.reportHarnessPaused(LOCATION);
    await env.fireTimers(30 * 60 * 1000);
    expect(env.hub.stalledFor(LOCATION)).toBeUndefined();
    expect(env.idleStops).toHaveLength(1);
    expect(env.idleStops[0]?.message).toContain('人工接管 30 分钟无操作');
    expect(env.events).toContain('operatorIdleStop');
    expect(env.hub.drainCommands(LOCATION).map((command) => command.kind)).toEqual(['stop']);
  });

  it('refreshes the 30-minute idle window on user input and ignores a stale timer callback', async () => {
    const env = setup({
      browserSessions: [{ sessionId: 'sess-1', runId: 'run-1', nodeId: 'node-1', attempt: 1 }],
    });
    await env.hub.reportHarnessPaused(LOCATION);
    const firstTimer = env.timers.find((timer) => timer.ms === 30 * 60 * 1000);
    expect(firstTimer).toBeDefined();
    env.hub.recordOperatorInput('sess-1');
    const idleTimers = env.timers.filter((timer) => timer.ms === 30 * 60 * 1000);
    expect(idleTimers).toHaveLength(2);
    expect(idleTimers[0]?.cleared).toBe(true);
    // A callback that was already queued before the clear must not stop the fresh window.
    firstTimer?.fn();
    await Promise.resolve();
    expect(env.hub.stalledFor(LOCATION)).toBeDefined();
    expect(env.idleStops).toHaveLength(0);
    // Firing the live (re-armed) timer does stop it.
    await env.fireTimers(30 * 60 * 1000);
    expect(env.idleStops).toHaveLength(1);
    expect(env.hub.stalledFor(LOCATION)).toBeUndefined();
  });

  it('finishOperatorTakeover clears the entry, timers and restores the browser session', async () => {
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

describe('openBudgetSoftLimitStall — 1.5M token soft limit to 2A (P1-1)', () => {
  it('opens a Chinese stalled checkpoint for the soft limit and queues a pause', async () => {
    const env = setup();
    await openBudgetSoftLimitStall(env.hub, LOCATION, {
      tokens: 1_500_000,
      softLimit: 1_500_000,
      hardLimit: 2_250_000,
    });
    const live = env.hub.stalledFor(LOCATION);
    expect(live?.checkpointKind).toBe('stalled');
    expect(live?.stallReason).toContain('保护软上限');
    expect(live?.stallReason).toContain('1,500,000');
    expect(live?.stallReason).toContain('继续');
    expect(live?.stallReason).toContain('人工接管');
    expect(live?.stallReason).toContain('停止');
    expect(live?.recentActions.join(' ')).toContain('2,250,000');
    expect(env.hub.drainCommands(LOCATION).map((command) => command.kind)).toEqual(['pause']);
  });
});
