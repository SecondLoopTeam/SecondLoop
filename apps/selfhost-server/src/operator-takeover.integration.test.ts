import { describe, expect, it } from 'vitest';
import type { CanvasStreamEvent, SerializedBrowserState } from '@secondloop/core';
import type { Dependencies } from './deps.js';
import { createBrowserRoutes } from './browser-routes.js';
import { createApiRoutes } from './routes.js';
import { StepControlHub, type StepControlHubDeps } from './step-control.js';

/**
 * Cross-module regression suite for the operator-takeover double gate and the `stalled`
 * lifecycle (Issue #23 R1 P0-1 / P0-2).
 *
 * These wire the real `StepControlHub` behind both the `/internal/*` routes and the browser
 * decision routes, so the exact seams the reviewer found broken are exercised together:
 * harness-first freeze receipt, gateway-first `[pause, hint]` hand-back, browser-session
 * status exemption, and clearing the stalled record on hand-back/stop.
 */

const WORKSPACE = 'ws-1';
const LOCATION = { runId: 'run-1', nodeId: 'step-1', attempt: 1 };
const SESSION = { sessionId: 'sess-1', runId: 'run-1', nodeId: 'step-1', attempt: 1 };

interface State {
  published: CanvasStreamEvent[];
  pausedClocks: Array<{ runId: string; nodeId: string; attempt: number }>;
  resumedClocks: Array<{ runId: string; nodeId: string; attempt: number }>;
  statuses: Array<{ sessionId: string; status: string }>;
  abortedJobs: string[];
  releasedSessions: Array<{ runId: string; nodeId: string; attempt: number; reason: string }>;
  queued: Array<{ location: { runId: string; nodeId: string; attempt: number }; command: Record<string, unknown> }>;
  resolvedInterruptions: Array<{ sessionId: string; selector?: string; outcome: string; hint?: string }>;
  idleStops: string[];
  timers: Array<{ id: number; ms: number; cleared: boolean }>;
}

function build() {
  const state: State = {
    published: [],
    pausedClocks: [],
    resumedClocks: [],
    statuses: [],
    abortedJobs: [],
    releasedSessions: [],
    queued: [],
    resolvedInterruptions: [],
    idleStops: [],
    timers: [],
  };
  let nextTimer = 0;
  const hubDeps: StepControlHubDeps = {
    unattendedTimeoutMs: 600_000,
    operatorIdleTimeoutMs: 30 * 60 * 1000,
    now: () => 1_000_000,
    setTimer: (_fn, ms) => {
      nextTimer += 1;
      const timer = { id: nextTimer, ms, cleared: false };
      state.timers.push(timer);
      return timer.id as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimer: (id) => {
      const timer = state.timers.find((entry) => entry.id === (id as unknown as number));
      if (timer !== undefined) timer.cleared = true;
    },
    pauseClock: (location) => {
      state.pausedClocks.push(location);
    },
    resumeClock: (location) => {
      state.resumedClocks.push(location);
    },
    publishCheckpointWaiting: async (params) => {
      state.published.push({
        runId: params.location.runId,
        nodeId: params.location.nodeId,
        attempt: params.location.attempt,
        seq: 1,
        ts: 1,
        kind: 'checkpoint_waiting',
        payload: {
          checkpointKind: params.checkpointKind,
          checkpointId: params.checkpointId,
          stallReason: params.stallReason,
          deadlineAtMs: params.deadlineAtMs,
          ...(params.browserSessionId === undefined
            ? {}
            : { browserSessionId: params.browserSessionId }),
        },
      });
    },
    publishCheckpointResolved: async (params) => {
      state.published.push({
        runId: params.location.runId,
        nodeId: params.location.nodeId,
        attempt: params.location.attempt,
        seq: 2,
        ts: 2,
        kind: 'checkpoint_resolved',
        payload: {
          checkpointId: params.checkpointId,
          checkpointKind: params.checkpointKind,
          decision: params.decision,
        },
      });
    },
    stopStep: async (location, reason) => {
      state.idleStops.push(reason);
      state.releasedSessions.push({ ...location, reason });
    },
    listBrowserSessions: () => [SESSION],
    setBrowserSessionStatus: async (sessionId, status) => {
      state.statuses.push({ sessionId, status });
    },
    onOperatorIdleStop: async ({ message }) => {
      state.idleStops.push(message);
    },
  };
  const hub = new StepControlHub(hubDeps);

  // Mirror the real hub's command queue into `state.queued` while still using the hub itself
  // (so drain/queue filtering semantics are the real ones).
  const stepControl = new Proxy(hub, {
    get(target, prop, receiver) {
      if (prop === 'queueCommand') {
        return (location: typeof LOCATION, command: Record<string, unknown>) => {
          state.queued.push({ location, command });
          target.queueCommand(location, command as never);
        };
      }
      const value = Reflect.get(target, prop, receiver) as unknown;
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });

  const deps = {
    config: {
      workspaceId: WORKSPACE,
      signingSecret: 'secret',
      actorId: 'actor-1',
      llm: { baseUrl: '', apiKey: '', defaultModel: 'gpt-4o-mini' },
      imageModel: 'gpt-image-2',
    },
    db: {},
    auth: { verifyRequest: async () => ({ actorId: 'actor-1', workspaceId: WORKSPACE }) },
    eventBus: {
      replayAfterSeq: async () => [],
      publish: async (_runId: string, event: CanvasStreamEvent) => {
        state.published.push(event);
      },
    },
    repository: { getActiveJobId: async () => 'job-1' },
    sandbox: {
      abortJob: async (jobId: string) => {
        state.abortedJobs.push(jobId);
      },
      resumeJobClockByRun: (runId: string, nodeId: string, attempt: number) => {
        state.resumedClocks.push({ runId, nodeId, attempt });
        return true;
      },
    },
    stepControl,
    verifyProxyToken: (token: string) =>
      token === 'job-token'
        ? {
            version: 1,
            actorId: 'actor-1',
            runId: 'run-1',
            nodeId: 'step-1',
            attempt: 1,
            budget: { maxSteps: 0, maxTokens: 1000, timeoutSec: 60 },
            expiresAtSec: 9_999_999_999,
          }
        : null,
    browserGateway: {
      requestOperatorTakeover: () => 'pausing',
      resolveInterruption: (
        sessionId: string,
        selector: string | undefined,
        outcome: string,
        extra?: { hint?: string },
      ) => {
        state.resolvedInterruptions.push({
          sessionId,
          ...(selector === undefined ? {} : { selector }),
          outcome,
          ...(extra?.hint === undefined ? {} : { hint: extra.hint }),
        });
        return true;
      },
      listSessions: () => [SESSION],
      recordUserInput: () => undefined,
      releaseJobSession: async (
        _workspaceId: string,
        runId: string,
        nodeId: string,
        attempt: number,
        reason: string,
      ) => {
        state.releasedSessions.push({ runId, nodeId, attempt, reason });
        return true;
      },
    },
    browserProvider: {
      getSession: async () => ({
        sessionId: 'sess-1',
        workspaceId: WORKSPACE,
        ownerActorId: 'actor-1',
        profileId: 'profile-1',
        status: 'active',
      }),
      setSessionStatus: async (sessionId: string, status: string) => {
        state.statuses.push({ sessionId, status });
      },
      issueLiveViewTicket: async (params: { interactive: boolean }) => ({
        ticket: 'tkt',
        sessionId: 'sess-1',
        embedUrl: '/api/browser/sessions/sess-1/live-view?ticket=tkt',
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        interactive: params.interactive,
      }),
      currentUrl: async () => 'https://www.douyin.com/user/1',
      exportState: async (): Promise<SerializedBrowserState> => ({
        schemaVersion: 1,
        storageState: { cookies: [], origins: [] },
        sessionStorageByOrigin: {},
        capturedAt: new Date().toISOString(),
      }),
      releaseSession: async () => undefined,
      onSessionReleased: () => () => undefined,
      pageFor: async () => null,
      contextFor: async () => null,
    },
    browserProfileStore: {
      listProfiles: async () => [],
      getProfile: async () => null,
      loadDecryptedState: async () => null,
      upsertProfile: async () => ({}),
      saveEncryptedState: async () => ({}),
    },
  } as unknown as Dependencies;

  return {
    deps,
    state,
    hub,
    api: createApiRoutes(deps),
    browser: createBrowserRoutes(deps),
  };
}

async function post(
  app: { request: (request: Request) => Response | Promise<Response> },
  path: string,
  body: Record<string, unknown> = {},
  headers: Record<string, string> = {},
): Promise<Response> {
  return await app.request(
    new Request(`http://127.0.0.1${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    }),
  );
}

describe('harness-first freeze receipt closes the double gate (P0-1)', () => {
  it('opens operator_takeover, pauses the clock and marks the browser awaiting_human_login', async () => {
    const { api, state, hub, browser } = build();
    // 1. Operator clicks 暂停并接管 while the harness is between tool calls: request-takeover
    //    flags the gateway and queues a pause for the container.
    const request = await post(browser.api, '/sessions/sess-1/request-takeover');
    expect(request.status).toBe(200);
    expect((await request.json()) as Record<string, unknown>).toMatchObject({ status: 'pausing' });
    expect(hub.drainCommands(LOCATION).map((command) => command.kind)).toEqual(['pause']);

    // 2. The harness consumes that pause first and posts its freeze receipt.
    const receipt = await post(
      api,
      '/internal/control/paused',
      { currentUrl: 'https://www.douyin.com/user/1' },
      { authorization: 'Bearer job-token' },
    );
    expect(receipt.status).toBe(200);
    expect(await receipt.json()).toMatchObject({ ok: true, mode: 'operator_takeover' });

    // The control plane published the checkpoint, paused the clock, marked the session and
    // armed the 30-minute idle timer exactly once.
    const waiting = state.published.filter(
      (event) => event.kind === 'checkpoint_waiting' && event.payload['checkpointKind'] === 'operator_takeover',
    );
    expect(waiting).toHaveLength(1);
    expect(state.pausedClocks).toEqual([LOCATION]);
    expect(state.statuses).toContainEqual({ sessionId: 'sess-1', status: 'awaiting_human_login' });
    expect(state.timers.filter((timer) => timer.ms === 30 * 60 * 1000 && !timer.cleared)).toHaveLength(1);

    // A repeated receipt is deduped — no second publish or timer.
    await post(api, '/internal/control/paused', {}, { authorization: 'Bearer job-token' });
    expect(
      state.published.filter(
        (event) => event.kind === 'checkpoint_waiting' && event.payload['checkpointKind'] === 'operator_takeover',
      ),
    ).toHaveLength(1);
    expect(state.timers.filter((timer) => timer.ms === 30 * 60 * 1000)).toHaveLength(1);

    // 3. Hand-back with a hint resolves in place, restores the browser, clears the takeover
    //    record and queues only the hint (the stale pause was already consumed).
    const handback = await post(browser.api, '/sessions/sess-1/interruption-decision', {
      checkpointKind: 'operator_takeover',
      decision: 'continue',
      hint: '继续抓前 20 条',
    });
    expect(handback.status).toBe(200);
    expect(hub.stalledFor(LOCATION)).toBeUndefined();
    expect(state.statuses).toContainEqual({ sessionId: 'sess-1', status: 'active' });
    expect(hub.drainCommands(LOCATION).map((command) => command.kind)).toEqual(['hint']);
    expect(state.timers.every((timer) => timer.cleared)).toBe(true);
    expect(state.published.some((event) => event.kind === 'checkpoint_resolved')).toBe(true);
  });

  it('rejects a freeze receipt with an invalid job token', async () => {
    const { api, state } = build();
    const response = await post(api, '/internal/control/paused', {}, { authorization: 'Bearer bad' });
    expect(response.status).toBe(401);
    expect(state.published).toHaveLength(0);
  });
});

describe('gateway-first hand-back with a hint does not leave [pause, hint] (P0-1)', () => {
  it('drops the unconsumed pause when the hand-back hint is queued', async () => {
    const { browser, hub, state } = build();
    await post(browser.api, '/sessions/sess-1/request-takeover');
    // The gateway tool boundary parked before the harness drained the queued pause, so the
    // queue still holds `pause` when the operator hands back with a hint.
    await hub.beginOperatorTakeover(
      { location: LOCATION, browserSessionId: 'sess-1', checkpointId: 'cp-gw' },
      { idleTimerManagedByGateway: true },
    );
    const response = await post(browser.api, '/sessions/sess-1/interruption-decision', {
      checkpointKind: 'operator_takeover',
      decision: 'continue',
      hint: '回到列表继续滚',
    });
    expect(response.status).toBe(200);
    const commands = hub.drainCommands(LOCATION);
    expect(commands.map((command) => command.kind)).toEqual(['hint']);
    expect(commands[0]).toMatchObject({ kind: 'hint', instruction: '回到列表继续滚' });
    expect(hub.stalledFor(LOCATION)).toBeUndefined();
    expect(state.resumedClocks.length).toBeGreaterThanOrEqual(1);
  });
});

describe('stalled → operator_takeover decision routes (P0-2)', () => {
  it('clears the stalled record when operator_takeover continue hands back (no permanent silence)', async () => {
    const { browser, hub, state } = build();
    await hub.reportStall({ stallReason: '连续 8 次滚动没有变化', recentActions: ['browser_scroll'] }, LOCATION);
    expect(hub.stalledFor(LOCATION)?.checkpointKind).toBe('stalled');
    expect(state.statuses).toContainEqual({ sessionId: 'sess-1', status: 'awaiting_human_login' });

    // 2A decision: takeover turns the stall into an attended takeover.
    expect(await hub.decide(LOCATION, 'takeover')).toBe(true);
    expect(hub.stalledFor(LOCATION)?.checkpointKind).toBe('operator_takeover');
    hub.drainCommands(LOCATION);

    const response = await post(browser.api, '/sessions/sess-1/interruption-decision', {
      checkpointKind: 'operator_takeover',
      decision: 'continue',
      hint: '换一个筛选条件',
    });
    expect(response.status).toBe(200);
    expect(hub.stalledFor(LOCATION)).toBeUndefined();

    // A later stall for the same step must open a brand-new checkpoint rather than dedupe
    // against the stale cleared record and stay silent forever.
    const next = await hub.reportStall({ stallReason: '再次卡死', recentActions: [] }, LOCATION);
    expect(next.checkpointId).toMatch(/.+/u);
    expect(hub.stalledFor(LOCATION)?.stallReason).toBe('再次卡死');
  });

  it('clears the stalled record and aborts/releases on operator_takeover stop', async () => {
    const { browser, hub, state } = build();
    await hub.reportStall({ stallReason: '疑似卡死', recentActions: [] }, LOCATION);
    await hub.decide(LOCATION, 'takeover');
    hub.drainCommands(LOCATION);

    const response = await post(browser.api, '/sessions/sess-1/interruption-decision', {
      checkpointKind: 'operator_takeover',
      decision: 'stop',
    });
    expect(response.status).toBe(200);
    expect(hub.stalledFor(LOCATION)).toBeUndefined();
    expect(state.abortedJobs).toEqual(['job-1']);
    expect(state.releasedSessions.some((entry) => entry.reason === 'operator_takeover_stopped')).toBe(true);
  });
});
