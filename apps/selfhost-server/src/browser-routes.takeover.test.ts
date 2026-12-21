import { describe, expect, it } from 'vitest';
import type { CanvasStreamEvent, SerializedBrowserState } from '@secondloop/core';
import type { Dependencies } from './deps.js';
import { createBrowserRoutes } from './browser-routes.js';

/**
 * Operator takeover + read-only Live View at the HTTP seam (Issue #23 WP3/WP4).
 *
 * These pin the server-side half of the double lock (the `pause` queued on the step-internal
 * channel), the read-only ticket default, the atomic "pausing → interactive ticket" handshake,
 * the hand-back/stop decisions, and 裁定 2's best-effort login persistence.
 */

const WORKSPACE = 'ws-1';

interface QueuedCommand {
  location: { runId: string; nodeId: string; attempt: number };
  command: Record<string, unknown>;
}

interface State {
  queuedCommands: QueuedCommand[];
  resolvedInterruptions: Array<{ sessionId: string; selector?: string; outcome: string; hint?: string }>;
  releasedSessions: Array<{ runId: string; nodeId: string; attempt: number; reason: string }>;
  stepShots: Array<{ runId: string; nodeId: string; attempt: number; status: string }>;
  abortedJobs: string[];
  resumedClocks: Array<{ runId: string; nodeId: string; attempt: number }>;
  published: CanvasStreamEvent[];
  liveViewTickets: Array<{ interactive: boolean }>;
  upsertedProfiles: number;
  savedStates: number;
  requestTakeoverCalls: number;
  requestedTakeoverSession: string;
}

function harness(options: {
  takeoverStatus?: 'paused' | 'pausing' | 'not_found';
  currentUrl?: string | null;
  saveThrows?: boolean;
}): { deps: Dependencies; state: State } {
  const state: State = {
    queuedCommands: [],
    resolvedInterruptions: [],
    releasedSessions: [],
    stepShots: [],
    abortedJobs: [],
    resumedClocks: [],
    published: [],
    liveViewTickets: [],
    upsertedProfiles: 0,
    savedStates: 0,
    requestTakeoverCalls: 0,
    requestedTakeoverSession: '',
  };
  const takeoverStatus = options.takeoverStatus ?? 'pausing';
  const currentUrl = options.currentUrl === undefined ? 'https://www.douyin.com/user/1' : options.currentUrl;

  const deps = {
    config: { workspaceId: WORKSPACE, signingSecret: 'secret' },
    db: {},
    auth: { verifyRequest: async () => ({ actorId: 'actor-1', workspaceId: WORKSPACE, role: 'owner' }) },
    eventBus: {
      replayAfterSeq: async () => [],
      publish: async (_runId: string, event: CanvasStreamEvent) => {
        state.published.push(event);
      },
    },
    repository: {
      getActiveJobId: async () => 'job-1',
    },
    sandbox: {
      abortJob: async (jobId: string) => {
        state.abortedJobs.push(jobId);
      },
      resumeJobClockByRun: (runId: string, nodeId: string, attempt: number) => {
        state.resumedClocks.push({ runId, nodeId, attempt });
        return true;
      },
    },
    stepControl: {
      queueCommand: (location: { runId: string; nodeId: string; attempt: number }, command: Record<string, unknown>) => {
        state.queuedCommands.push({ location, command });
      },
    },
    browserGateway: {
      captureStepShots: async (params: {
        workspaceId: string;
        runId: string;
        nodeId: string;
        attempt: number;
        status: string;
      }) => {
        state.stepShots.push({
          runId: params.runId,
          nodeId: params.nodeId,
          attempt: params.attempt,
          status: params.status,
        });
      },
      requestOperatorTakeover: (sessionId: string) => {
        state.requestTakeoverCalls += 1;
        state.requestedTakeoverSession = sessionId;
        return takeoverStatus;
      },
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
      listSessions: () => [
        { sessionId: 'sess-1', workspaceId: WORKSPACE, runId: 'run-1', nodeId: 'step-1', attempt: 1 },
      ],
      recordUserInput: () => undefined,
    },
    browserProvider: {
      getSession: async () => ({
        sessionId: 'sess-1',
        workspaceId: WORKSPACE,
        ownerActorId: 'actor-1',
        profileId: 'profile-1',
        status: 'active',
      }),
      issueLiveViewTicket: async (params: { interactive: boolean }) => {
        state.liveViewTickets.push({ interactive: params.interactive });
        return {
          ticket: 'tkt',
          sessionId: 'sess-1',
          embedUrl: `/api/browser/sessions/sess-1/live-view?ticket=tkt`,
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
          interactive: params.interactive,
        };
      },
      currentUrl: async () => {
        if (currentUrl === null) throw new Error('no current url');
        return currentUrl;
      },
      exportState: async (): Promise<SerializedBrowserState> => ({
        schemaVersion: 1,
        storageState: {
          cookies: [{ name: 'sid', value: 'x', domain: '.douyin.com', path: '/', expires: -1 }],
          origins: [],
        },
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
      getProfile: async () => ({
        id: 'profile-1',
        profileKey: 'auto.douyin.com',
        status: 'active',
        allowedDomains: ['douyin.com'],
        startUrl: 'https://www.douyin.com/',
        stateVersion: 1,
      }),
      loadDecryptedState: async () => null,
      upsertProfile: async (params: Record<string, unknown>) => {
        state.upsertedProfiles += 1;
        return {
          id: 'profile-auto',
          workspaceId: params['workspaceId'],
          ownerActorId: params['ownerActorId'],
          profileKey: params['profileKey'],
          displayName: params['displayName'],
          startUrl: params['startUrl'],
          allowedDomains: params['allowedDomains'],
          status: 'active',
          stateVersion: 0,
          updatedAt: new Date().toISOString(),
        };
      },
      saveEncryptedState: async () => {
        if (options.saveThrows === true) throw new Error('disk full');
        state.savedStates += 1;
        return { profileKey: 'auto.douyin.com', stateVersion: 2, lastVerifiedAt: new Date().toISOString() };
      },
    },
  } as unknown as Dependencies;

  return { deps, state };
}

function decode(body: unknown): Record<string, unknown> {
  return body as Record<string, unknown>;
}

async function post(
  routes: ReturnType<typeof createBrowserRoutes>,
  path: string,
  body: Record<string, unknown> = {},
): Promise<Response> {
  return routes.api.request(
    new Request(`http://127.0.0.1${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
  );
}

describe('POST /sessions/:id/live-view-ticket — read-only by default (WP3)', () => {
  it('mints a non-interactive ticket for a watch and an interactive one only on readOnly:false', async () => {
    const { deps, state } = harness({});
    const routes = createBrowserRoutes(deps);

    const watch = await post(routes, '/sessions/sess-1/live-view-ticket', {});
    expect(watch.status).toBe(200);
    expect(decode(await watch.json())['readOnly']).toBe(true);

    const drive = await post(routes, '/sessions/sess-1/live-view-ticket', { readOnly: false });
    expect(drive.status).toBe(200);
    expect(decode(await drive.json())['readOnly']).toBe(false);

    expect(state.liveViewTickets.map((entry) => entry.interactive)).toEqual([false, true]);
  });

  it('refuses another actor\'s session with 403', async () => {
    const { deps, state } = harness({});
    (deps.browserProvider as { getSession: unknown }).getSession = async () => ({
      sessionId: 'sess-1',
      workspaceId: WORKSPACE,
      ownerActorId: 'someone-else',
      status: 'active',
    });
    const routes = createBrowserRoutes(deps);
    const response = await post(routes, '/sessions/sess-1/live-view-ticket', {});
    expect(response.status).toBe(403);
    expect(state.liveViewTickets).toHaveLength(0);
  });
});

describe('POST /sessions/:id/request-takeover (WP4 double lock)', () => {
  it('flags the gateway and queues a harness-side pause for the step location', async () => {
    const { deps, state } = harness({ takeoverStatus: 'pausing' });
    const routes = createBrowserRoutes(deps);
    const response = await post(routes, '/sessions/sess-1/request-takeover', {});
    expect(response.status).toBe(200);
    expect(decode(await response.json())['status']).toBe('pausing');

    expect(state.requestTakeoverCalls).toBe(1);
    expect(state.requestedTakeoverSession).toBe('sess-1');
    // Harness-side half of the gate: a typed `pause` on the step-internal channel.
    expect(state.queuedCommands).toHaveLength(1);
    expect(state.queuedCommands[0]?.command['kind']).toBe('pause');
    expect(state.queuedCommands[0]?.location).toEqual({ runId: 'run-1', nodeId: 'step-1', attempt: 1 });
    // Nothing is parked yet, so no interactive ticket and no container kill.
    expect(state.liveViewTickets).toHaveLength(0);
  });

  it('hands out an interactive ticket once the wait is parked (atomicity: pause first, then control)', async () => {
    const paused = harness({ takeoverStatus: 'paused' });
    const pausedRoutes = createBrowserRoutes(paused.deps);
    const parked = await post(pausedRoutes, '/sessions/sess-1/request-takeover', {});
    expect(parked.status).toBe(200);
    expect(decode(await parked.json())['status']).toBe('paused');
    // The interactive ticket is only minted after the wait is parked.
    expect(paused.state.liveViewTickets.map((entry) => entry.interactive)).toEqual([true]);
  });
});

describe('POST /sessions/:id/interruption-decision — operator_takeover (WP4)', () => {
  it('takeover keeps the wait parked and returns an interactive ticket', async () => {
    const { deps, state } = harness({});
    const routes = createBrowserRoutes(deps);
    const response = await post(routes, '/sessions/sess-1/interruption-decision', {
      checkpointKind: 'operator_takeover',
      decision: 'takeover',
    });
    expect(response.status).toBe(200);
    const body = decode(await response.json());
    expect(body['status']).toBe('interactive');
    expect(state.resolvedInterruptions).toHaveLength(0); // not resolved: the operator is driving
    expect(state.liveViewTickets.map((entry) => entry.interactive)).toEqual([true]);
  });

  it('hand-back (continue + hint) resumes in place and persists the login best-effort', async () => {
    const { deps, state } = harness({});
    const routes = createBrowserRoutes(deps);
    const response = await post(routes, '/sessions/sess-1/interruption-decision', {
      checkpointKind: 'operator_takeover',
      checkpointId: 'cp-1',
      decision: 'continue',
      hint: '用 A 账号继续',
    });
    expect(response.status).toBe(200);
    expect(decode(await response.json())['decision']).toBe('resumed');

    expect(state.resolvedInterruptions).toEqual([
      { sessionId: 'sess-1', selector: 'cp-1', outcome: 'resumed', hint: '用 A 账号继续' },
    ]);
    // The hint rides the harness resume command (原位续).
    expect(state.queuedCommands).toHaveLength(1);
    expect(state.queuedCommands[0]?.command).toMatchObject({ kind: 'hint', instruction: '用 A 账号继续' });
    expect(state.published.some((event) => event.kind === 'checkpoint_resolved')).toBe(true);
    // 裁定 2: the main-domain login was silently persisted.
    expect(state.savedStates).toBeGreaterThan(0);
  });

  it('does not block the resume when login persistence fails (best-effort)', async () => {
    const { deps, state } = harness({ saveThrows: true });
    const routes = createBrowserRoutes(deps);
    const response = await post(routes, '/sessions/sess-1/interruption-decision', {
      checkpointKind: 'operator_takeover',
      decision: 'resumed',
    });
    expect(response.status).toBe(200);
    expect(decode(await response.json())['decision']).toBe('resumed');
    expect(state.resolvedInterruptions[0]?.outcome).toBe('resumed');
    expect(state.savedStates).toBe(0); // the save threw, but the resume still went through
  });

  it('stop aborts the job, releases the browser and resolves the wait as stopped', async () => {
    const { deps, state } = harness({});
    const routes = createBrowserRoutes(deps);
    const response = await post(routes, '/sessions/sess-1/interruption-decision', {
      checkpointKind: 'operator_takeover',
      decision: 'stop',
    });
    expect(response.status).toBe(200);
    expect(decode(await response.json())['decision']).toBe('stopped');

    expect(state.resolvedInterruptions[0]?.outcome).toBe('stopped');
    expect(state.abortedJobs).toEqual(['job-1']);
    // Issue #52 P1-6a: capture a failure frame while the session is still alive.
    expect(state.stepShots).toEqual([
      { runId: 'run-1', nodeId: 'step-1', attempt: 1, status: 'aborted' },
    ]);
    expect(state.releasedSessions).toEqual([
      { runId: 'run-1', nodeId: 'step-1', attempt: 1, reason: 'operator_takeover_stopped' },
    ]);
    expect(state.queuedCommands[0]?.command['kind']).toBe('stop');
  });

  it('does not persist a login for a local/unknown page', async () => {
    const { deps, state } = harness({ currentUrl: null });
    const routes = createBrowserRoutes(deps);
    const response = await post(routes, '/sessions/sess-1/interruption-decision', {
      checkpointKind: 'operator_takeover',
      decision: 'continue',
    });
    expect(response.status).toBe(200);
    expect(state.savedStates).toBe(0);
    expect(state.upsertedProfiles).toBe(0);
  });
});
