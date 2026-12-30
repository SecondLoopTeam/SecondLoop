import { describe, expect, it } from 'vitest';
import { createServer } from 'node:http';
import { WebSocket } from 'ws';
import type { CanvasStreamEvent } from '@secondloop/core';
import type { Dependencies } from './deps.js';
import { createBrowserRoutes } from './browser-routes.js';

/**
 * Issue #183 window routes: GET/POST /sessions/:id/window and the parked gate on interactive
 * Live View tickets. Owner isolation and the `not_parked` 409 are the security-critical bits;
 * the window state itself is delegated to the provider.
 */

const WORKSPACE = 'ws-1';
const ACTOR = 'actor-1';

interface HarnessOptions {
  identity?: { actorId: string; workspaceId: string; role: string } | null;
  sessionHandle?: Record<string, unknown> | null;
  windowState?: Record<string, unknown>;
  showResult?: Record<string, unknown>;
  hideResult?: Record<string, unknown>;
  reopenResult?: Record<string, unknown>;
  /** Omit provider window methods to exercise the "unsupported" branch. */
  supportWindow?: boolean;
  interactiveAllowed?: boolean;
  ticketThrows?: boolean;
  /** DB-backed closed local row for the reopen fallback (null = unknown). */
  recoverableRecord?: Record<string, unknown> | null;
  reopenLocalResult?: Record<string, unknown>;
  profiles?: Array<Record<string, unknown>>;
  /** Issue #183 R2 10: report a queued hand-back with these position fields. */
  resumeQueue?: { queuePosition: number; waitingAhead: number };
  /** Live queue position reported by GET /window when set. */
  getQueueInfo?: Record<string, unknown> | null;
  /** Issue #183 R1 08: real runtime telemetry merged into GET /window. */
  getSessionRuntimeInfo?: Record<string, unknown> | null;
  /** Fakes handed back by pageFor/contextFor so attachWebSocket can build a real bridge. */
  liveView?: { page: unknown; context: unknown };
  /** Fake monitor used by getSessionStallMonitor; records viewer attach/detach. */
  stallMonitor?: Record<string, unknown> | null;
  /** Issue #183 R2 05: omit `deps.browserGateway` entirely to exercise the fail-closed path. */
  gatewayMissing?: boolean;
  /** Issue #183 R2 05: provide a step-control hub standing in for a live operator_takeover wait. */
  stepControl?: Record<string, unknown> | null;
  /** Issue #183 R2 10: `pending` makes the queued `ready` promise never resolve (prove no block). */
  resumeReady?: 'resolved' | 'pending';
  /** R3 10: gateway.resolveInterruption synchronously calls provider.setSessionStatus('active'). */
  gatewaySetSessionStatusOnResolve?: boolean;
  /** R3 10: expose a session location so clock resumes are observable. */
  sessionLocation?: boolean;
  /** Issue #183 R5 02: force the no-handle releaseClosedLocalSession behavior. */
  releaseClosedMode?: 'false' | 'throw_not_applied' | 'throw_db';
  /** Issue #183 R5 02: make the SECOND getRecoverableSessionRecord (the recheck) reject. */
  recheckThrows?: boolean;
  /** Issue #183 R5 02: force releaseSession (handle path) to reject. */
  releaseSessionError?: 'release_not_applied' | 'throw_db';
}

function harness(options: HarnessOptions = {}) {
  const calls = {
    show: [] as Array<{ sessionId: string; options?: unknown }>,
    hide: [] as string[],
    reopen: [] as string[],
    reopenLocal: [] as Array<{ sessionId: string; auth: unknown }>,
    release: [] as string[],
    releaseClosedLocal: [] as Array<{ sessionId: string; auth: unknown }>,
    resumedClocks: [] as Array<{ runId: string; nodeId: string; attempt: number }>,
    callOrder: [] as string[],
    resumeQueueCalls: 0,
    setSessionStatus: [] as string[],
    profileDeleted: [] as string[],
    profileMarked: [] as string[],
    ticketConsumed: 0,
    sessionReleasedListeners: [] as Array<(sessionId: string) => void>,
  };
  let recoverableRecord = options.recoverableRecord ?? null;
  let recoverableReads = 0;
  const runtime: {
    provider?: { setSessionStatus?: (sessionId: string, status: string) => Promise<void> };
  } = {};
  const sessionHandle =
    options.sessionHandle === undefined
      ? { sessionId: 'sess-1', workspaceId: WORKSPACE, ownerActorId: ACTOR, status: 'active' }
      : options.sessionHandle;
  const windowState = options.windowState ?? {
    available: true,
    visible: true,
    state: 'normal',
    platform: 'darwin',
  };
  const supportWindow = options.supportWindow ?? true;
  const deps = {
    db: {},
    auth: {
      verifyRequest: async () =>
        options.identity === undefined
          ? { actorId: ACTOR, workspaceId: WORKSPACE, role: 'owner' }
          : options.identity,
    },
    eventBus: {
      replayAfterSeq: async () => [] as CanvasStreamEvent[],
      publish: async () => undefined,
    },
    config: { workspaceId: WORKSPACE, actorId: ACTOR },
    browserGateway: {
      isInteractiveAllowed: () => options.interactiveAllowed ?? false,
      listSessions: () =>
        options.sessionLocation === true
          ? [
              {
                sessionId: 'sess-1',
                workspaceId: WORKSPACE,
                runId: 'run-1',
                nodeId: 'step-1',
                attempt: 1,
              },
            ]
          : [],
      resolveInterruption: (sessionId: string) => {
        calls.callOrder.push('resolveInterruption');
        if (options.gatewaySetSessionStatusOnResolve === true) {
          void runtime.provider?.setSessionStatus?.(sessionId, 'active');
        }
        return true;
      },
      matchPendingLogin: () => ({ status: 'matched' as const, checkpointId: 'cp-1' }),
      resolvePendingLogin: () => ({ status: 'resumed' as const, checkpointId: 'cp-1' }),
    },
    sandbox: {
      resumeJobClockByRun: (runId: string, nodeId: string, attempt: number) => {
        calls.resumedClocks.push({ runId, nodeId, attempt });
        return true;
      },
    },
    browserProvider: {
      maxConcurrency: 2,
      liveCount: 0,
      listSuspendedSessions: () => [],
      getSession: async () => sessionHandle,
      setSessionStatus: async (_sessionId: string, status: string) => {
        calls.setSessionStatus.push(status);
        calls.callOrder.push(`setSessionStatus:${status}`);
      },
      releaseSession: async (sessionId: string) => {
        calls.release.push(sessionId);
        if (options.releaseSessionError === 'release_not_applied') {
          const error = new Error('release not applied') as Error & { code?: string };
          error.code = 'release_not_applied';
          throw error;
        }
        if (options.releaseSessionError === 'throw_db') throw new Error('db release boom');
      },
      releaseClosedLocalSession: async (
        sessionId: string,
        auth: { workspaceId: string; ownerActorId: string; reason: string },
      ) => {
        calls.releaseClosedLocal.push({ sessionId, auth });
        if (options.releaseClosedMode === 'throw_not_applied') {
          const error = new Error('release not applied') as Error & { code?: string };
          error.code = 'release_not_applied';
          throw error;
        }
        if (options.releaseClosedMode === 'throw_db') throw new Error('db release boom');
        if (options.releaseClosedMode === 'false') return false;
        if (recoverableRecord !== null) {
          recoverableRecord = {
            ...recoverableRecord,
            status: 'closed',
            recoverable: false,
            closeReason: auth.reason,
          };
        }
      },
      onSessionReleased: (listener: (sessionId: string) => void) => {
        calls.sessionReleasedListeners.push(listener);
        return () => undefined;
      },
      issueLiveViewTicket: async () => {
        if (options.ticketThrows === true) throw new Error('ticket minting failed');
        return {
          ticket: 'tkt',
          sessionId: 'sess-1',
          embedUrl: '/api/browser/sessions/sess-1/live-view?ticket=tkt',
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
          interactive: true,
        };
      },
      consumeLiveViewTicket: async () => {
        calls.ticketConsumed += 1;
        return { interactive: true };
      },
      verifyLiveViewTicket: () => undefined,
      exportState: async () => ({
        schemaVersion: 1,
        storageState: { cookies: [], origins: [] },
        sessionStorageByOrigin: {},
        capturedAt: new Date().toISOString(),
      }),
      currentUrl: async () => 'https://example.com/',
      pageFor: async () => (options.liveView?.page ?? null) as never,
      contextFor: async () => (options.liveView?.context ?? null) as never,
      createSession: async () => ({
        sessionId: 'sess-1',
        workspaceId: WORKSPACE,
        ownerActorId: ACTOR,
        profileId: 'profile-1',
        status: 'active',
      }),
      getRecoverableSessionRecord: async () => {
        recoverableReads += 1;
        if (options.recheckThrows === true && recoverableReads >= 2) {
          throw new Error('recheck read boom');
        }
        return recoverableRecord;
      },
      getSessionRuntimeInfo: () => options.getSessionRuntimeInfo ?? null,
      getSessionStallMonitor: () => options.stallMonitor ?? null,
      getQueueInfo: () => options.getQueueInfo ?? null,
      resumeSessionWithQueueStatus: async () => {
        calls.resumeQueueCalls += 1;
        calls.callOrder.push('resumeSessionWithQueueStatus');
        const queue = options.resumeQueue;
        if (queue === undefined) return { status: 'resumed' as const };
        return {
          status: 'queued' as const,
          queuePosition: queue.queuePosition,
          waitingAhead: queue.waitingAhead,
          ready: options.resumeReady === 'pending' ? new Promise<void>(() => undefined) : Promise.resolve(),
        };
      },
      reopenLocalSession: async (sessionId: string, auth: unknown) => {
        calls.reopenLocal.push({ sessionId, auth });
        const window = options.reopenLocalResult ?? {
          available: true,
          visible: true,
          state: 'normal',
        };
        return { window, ticket: undefined };
      },
      ...(supportWindow
        ? {
            getWindowState: async () => windowState,
            showWindow: async (sessionId: string, showOptions?: unknown) => {
              calls.show.push({ sessionId, options: showOptions });
              return options.showResult ?? windowState;
            },
            hideWindow: async (sessionId: string) => {
              calls.hide.push(sessionId);
              return options.hideResult ?? { available: true, visible: false, state: 'minimized' };
            },
            reopenWindow: async (sessionId: string) => {
              calls.reopen.push(sessionId);
              return (
                options.reopenResult ?? { available: true, visible: true, state: 'normal' }
              );
            },
          }
        : {}),
    },
    browserProfileStore: {
      listProfiles: async () => options.profiles ?? [],
      getProfile: async (_w: string, _a: string, key: string) => ({
        id: 'profile-1',
        profileKey: key,
        status: 'active',
        allowedDomains: ['example.com'],
        startUrl: 'https://example.com/login',
        stateVersion: 1,
      }),
      loadDecryptedState: async () => null,
      upsertProfile: async () => ({
        id: 'profile-1',
        workspaceId: WORKSPACE,
        ownerActorId: ACTOR,
        profileKey: 'auto.example.com',
        displayName: 'example.com',
        startUrl: 'https://example.com/',
        allowedDomains: ['example.com', '*.example.com'],
        status: 'active',
        stateVersion: 0,
        lastVerifiedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        createdAt: new Date().toISOString(),
      }),
      saveEncryptedState: async () => ({
        id: 'profile-1',
        workspaceId: WORKSPACE,
        ownerActorId: ACTOR,
        profileKey: 'auto.example.com',
        displayName: 'example.com',
        startUrl: 'https://example.com/',
        allowedDomains: ['example.com', '*.example.com'],
        status: 'active',
        stateVersion: 1,
        lastVerifiedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        createdAt: new Date().toISOString(),
      }),
      markStatus: async (_w: string, _a: string, key: string) => {
        calls.profileMarked.push(key);
      },
      deleteProfile: async (_w: string, _a: string, key: string) => {
        calls.profileDeleted.push(key);
      },
    },
    browserLocalAccessGrantStore: {
      listGrants: async () => [],
      addGrant: async () => undefined,
      removeGrant: async () => undefined,
    },
  } as unknown as Dependencies;
  if (options.gatewayMissing === true) {
    (deps as { browserGateway?: unknown }).browserGateway = undefined;
  }
  if (options.stepControl !== undefined) {
    (deps as { stepControl?: unknown }).stepControl = options.stepControl;
  }
  runtime.provider = (deps as unknown as {
    browserProvider: { setSessionStatus?: (sessionId: string, status: string) => Promise<void> };
  }).browserProvider;
  return { deps, calls };
}

function req(
  path: string,
  init?: { method?: string; body?: unknown },
): Request {
  return new Request(`http://127.0.0.1${path}`, {
    method: init?.method ?? 'GET',
    headers: { 'content-type': 'application/json' },
    ...(init?.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  });
}

describe('GET /api/browser/sessions/:id/window', () => {
  it('returns the window state for the owner', async () => {
    const { deps } = harness({});
    const routes = createBrowserRoutes(deps);
    const response = await routes.api.request(req('/sessions/sess-1/window'));
    expect(response.status).toBe(200);
    const body = (await response.json()) as { window: Record<string, unknown> };
    expect(body.window).toMatchObject({ available: true, visible: true, state: 'normal' });
  });

  it('401 without an identity', async () => {
    const { deps } = harness({ identity: null });
    const routes = createBrowserRoutes(deps);
    expect((await routes.api.request(req('/sessions/sess-1/window'))).status).toBe(401);
  });

  it('403 for another workspace’s session', async () => {
    const { deps } = harness({
      sessionHandle: { sessionId: 'sess-1', workspaceId: 'ws-other', ownerActorId: ACTOR },
    });
    const routes = createBrowserRoutes(deps);
    expect((await routes.api.request(req('/sessions/sess-1/window'))).status).toBe(403);
  });

  it('404 when the session is unknown', async () => {
    const { deps } = harness({ sessionHandle: null });
    const routes = createBrowserRoutes(deps);
    expect((await routes.api.request(req('/sessions/sess-1/window'))).status).toBe(404);
  });

  it('200 with an unavailable window when the provider has no window control', async () => {
    const { deps } = harness({ supportWindow: false });
    const routes = createBrowserRoutes(deps);
    const response = await routes.api.request(req('/sessions/sess-1/window'));
    expect(response.status).toBe(200);
    const body = (await response.json()) as { window: Record<string, unknown> };
    expect(body.window).toMatchObject({ available: false, visible: false, state: 'unavailable' });
  });
});

describe('POST /api/browser/sessions/:id/window', () => {
  it('400 for an invalid action', async () => {
    const { deps } = harness({});
    const routes = createBrowserRoutes(deps);
    const response = await routes.api.request(
      req('/sessions/sess-1/window', { method: 'POST', body: { action: 'explode' } }),
    );
    expect(response.status).toBe(400);
  });

  it('409 not_parked for a focused show when the session is not parked', async () => {
    const { deps, calls } = harness({ interactiveAllowed: false });
    const routes = createBrowserRoutes(deps);
    const response = await routes.api.request(
      req('/sessions/sess-1/window', { method: 'POST', body: { action: 'show' } }),
    );
    expect(response.status).toBe(409);
    expect(((await response.json()) as { code?: string }).code).toBe('not_parked');
    expect(calls.show).toHaveLength(0);
  });

  it('allows show with focus:false even when not parked (observe without stealing focus)', async () => {
    const { deps, calls } = harness({ interactiveAllowed: false });
    const routes = createBrowserRoutes(deps);
    const response = await routes.api.request(
      req('/sessions/sess-1/window', { method: 'POST', body: { action: 'show', focus: false } }),
    );
    expect(response.status).toBe(200);
    expect(calls.show).toHaveLength(1);
    expect(calls.show[0]?.options).toEqual({ focus: false });
  });

  it('allows a focused show when the session is parked', async () => {
    const { deps, calls } = harness({ interactiveAllowed: true });
    const routes = createBrowserRoutes(deps);
    const response = await routes.api.request(
      req('/sessions/sess-1/window', { method: 'POST', body: { action: 'show', focus: true } }),
    );
    expect(response.status).toBe(200);
    expect(calls.show).toHaveLength(1);
  });

  it('hide calls hideWindow', async () => {
    const { deps, calls } = harness({});
    const routes = createBrowserRoutes(deps);
    const response = await routes.api.request(
      req('/sessions/sess-1/window', { method: 'POST', body: { action: 'hide' } }),
    );
    expect(response.status).toBe(200);
    expect(calls.hide).toEqual(['sess-1']);
  });

  it('409 window_unavailable when a real provider reports a degraded show (method exists)', async () => {
    const { deps } = harness({
      interactiveAllowed: true,
      showResult: { available: false, visible: false, state: 'unavailable', reason: 'cdp_window_control_unavailable' },
    });
    const routes = createBrowserRoutes(deps);
    const response = await routes.api.request(
      req('/sessions/sess-1/window', { method: 'POST', body: { action: 'show', focus: true } }),
    );
    expect(response.status).toBe(409);
    expect(((await response.json()) as { code?: string }).code).toBe('window_unavailable');
  });

  it('409 window_unavailable when hide is unsupported', async () => {
    const { deps } = harness({ supportWindow: false });
    const routes = createBrowserRoutes(deps);
    const response = await routes.api.request(
      req('/sessions/sess-1/window', { method: 'POST', body: { action: 'hide' } }),
    );
    expect(response.status).toBe(409);
    expect(((await response.json()) as { code?: string }).code).toBe('window_unavailable');
  });

  it('reopen reuses the same sessionId and returns the restored window', async () => {
    const { deps, calls } = harness({ interactiveAllowed: true });
    const routes = createBrowserRoutes(deps);
    const response = await routes.api.request(
      req('/sessions/sess-1/window', { method: 'POST', body: { action: 'reopen' } }),
    );
    expect(response.status).toBe(200);
    expect(calls.reopen).toEqual(['sess-1']);
  });

  it('409 window_unavailable when reopen cannot restore the session', async () => {
    const { deps } = harness({
      interactiveAllowed: true,
      reopenResult: { available: false, visible: false, state: 'unavailable', reason: 'closed' },
    });
    const routes = createBrowserRoutes(deps);
    const response = await routes.api.request(
      req('/sessions/sess-1/window', { method: 'POST', body: { action: 'reopen' } }),
    );
    expect(response.status).toBe(409);
  });
});

describe('POST /sessions/:id/live-view-ticket parked gate', () => {
  it('409 not_parked for an interactive ticket when the session is not parked', async () => {
    const { deps } = harness({ interactiveAllowed: false });
    const routes = createBrowserRoutes(deps);
    const response = await routes.api.request(
      req('/sessions/sess-1/live-view-ticket', { method: 'POST', body: { readOnly: false } }),
    );
    expect(response.status).toBe(409);
    expect(((await response.json()) as { code?: string }).code).toBe('not_parked');
  });

  it('allows an interactive ticket when the session is parked', async () => {
    const { deps } = harness({ interactiveAllowed: true });
    const routes = createBrowserRoutes(deps);
    const response = await routes.api.request(
      req('/sessions/sess-1/live-view-ticket', { method: 'POST', body: { readOnly: false } }),
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as { readOnly: boolean };
    expect(body.readOnly).toBe(false);
  });

  it('allows a read-only ticket regardless of parked state', async () => {
    const { deps } = harness({ interactiveAllowed: false });
    const routes = createBrowserRoutes(deps);
    const response = await routes.api.request(
      req('/sessions/sess-1/live-view-ticket', { method: 'POST', body: {} }),
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as { readOnly: boolean };
    expect(body.readOnly).toBe(true);
  });
});

describe('POST /profiles/:key/login-session (human_login pre-login) unaffected', () => {
  it('mints an interactive ticket for a settings-page human_login session', async () => {
    const { deps } = harness({});
    const routes = createBrowserRoutes(deps);
    const response = await routes.api.request(
      req('/profiles/github/login-session', { method: 'POST', body: {} }),
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as { sessionId?: string; embedUrl?: string };
    expect(body.sessionId).toBe('sess-1');
    expect(body.embedUrl).toContain('live-view');
  });
});

describe('closed local session reopen fallback (R2 02)', () => {
  const closedRow = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
    sessionId: 'sess-1',
    workspaceId: WORKSPACE,
    ownerActorId: ACTOR,
    mode: 'automation',
    status: 'closed',
    allowedDomains: [],
    closeReason: 'user_closed',
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    recoverable: true,
    ...overrides,
  });

  it('GET reports state:closed for a recoverable OS-closed session', async () => {
    const { deps } = harness({ sessionHandle: null, recoverableRecord: closedRow() });
    const routes = createBrowserRoutes(deps);
    const response = await routes.api.request(req('/sessions/sess-1/window'));
    expect(response.status).toBe(200);
    const body = (await response.json()) as { window: Record<string, unknown> };
    expect(body.window).toMatchObject({
      available: true,
      visible: false,
      state: 'closed',
      reason: 'user_closed',
    });
  });

  it('GET 403 for a recoverable row owned by another actor', async () => {
    const { deps } = harness({
      sessionHandle: null,
      recoverableRecord: closedRow({ workspaceId: 'ws-other' }),
    });
    const routes = createBrowserRoutes(deps);
    expect((await routes.api.request(req('/sessions/sess-1/window'))).status).toBe(403);
  });

  it('GET 404 for an unknown session id', async () => {
    const { deps } = harness({ sessionHandle: null, recoverableRecord: null });
    const routes = createBrowserRoutes(deps);
    expect((await routes.api.request(req('/sessions/sess-1/window'))).status).toBe(404);
  });

  it('GET reports unavailable (not closed) for an explicitly released session', async () => {
    const { deps } = harness({
      sessionHandle: null,
      recoverableRecord: closedRow({ recoverable: false, closeReason: 'operator_release' }),
    });
    const routes = createBrowserRoutes(deps);
    const response = await routes.api.request(req('/sessions/sess-1/window'));
    expect(response.status).toBe(200);
    const body = (await response.json()) as { window: Record<string, unknown> };
    expect(body.window).toMatchObject({ available: false, visible: false, state: 'unavailable' });
  });

  it('POST reopen rebuilds the same session id for an OS-closed session', async () => {
    const { deps, calls } = harness({
      sessionHandle: null,
      recoverableRecord: closedRow(),
      reopenLocalResult: { available: true, visible: true, state: 'normal' },
    });
    const routes = createBrowserRoutes(deps);
    const response = await routes.api.request(
      req('/sessions/sess-1/window', { method: 'POST', body: { action: 'reopen' } }),
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as { window: Record<string, unknown> };
    expect(body.window.state).toBe('normal');
    expect(calls.reopenLocal).toHaveLength(1);
    expect(calls.reopenLocal[0]?.sessionId).toBe('sess-1');
    expect(calls.reopenLocal[0]?.auth).toMatchObject({
      workspaceId: WORKSPACE,
      ownerActorId: ACTOR,
    });
  });

  it('POST reopen 409 window_unavailable for an explicitly released session', async () => {
    const { deps, calls } = harness({
      sessionHandle: null,
      recoverableRecord: closedRow({ recoverable: false, closeReason: 'operator_release' }),
    });
    const routes = createBrowserRoutes(deps);
    const response = await routes.api.request(
      req('/sessions/sess-1/window', { method: 'POST', body: { action: 'reopen' } }),
    );
    expect(response.status).toBe(409);
    expect(((await response.json()) as { code?: string }).code).toBe('window_unavailable');
    expect(calls.reopenLocal).toHaveLength(0);
  });

  it('POST reopen 404 for an unknown session id', async () => {
    const { deps } = harness({ sessionHandle: null, recoverableRecord: null });
    const routes = createBrowserRoutes(deps);
    const response = await routes.api.request(
      req('/sessions/sess-1/window', { method: 'POST', body: { action: 'reopen' } }),
    );
    expect(response.status).toBe(404);
  });

  it('POST show on a closed session still 404s (only reopen applies)', async () => {
    const { deps } = harness({ sessionHandle: null, recoverableRecord: closedRow() });
    const routes = createBrowserRoutes(deps);
    const response = await routes.api.request(
      req('/sessions/sess-1/window', { method: 'POST', body: { action: 'show' } }),
    );
    expect(response.status).toBe(404);
  });

  it('POST reopen on a live, unparked session keeps the not_parked gate', async () => {
    const { deps, calls } = harness({ interactiveAllowed: false });
    const routes = createBrowserRoutes(deps);
    const response = await routes.api.request(
      req('/sessions/sess-1/window', { method: 'POST', body: { action: 'reopen' } }),
    );
    expect(response.status).toBe(409);
    expect(((await response.json()) as { code?: string }).code).toBe('not_parked');
    expect(calls.reopen).toHaveLength(0);
    expect(calls.reopenLocal).toHaveLength(0);
  });
});

describe('GET /profiles hides session-private temp snapshots (R2 02)', () => {
  it('filters __session_tmp__:* rows out of the user-facing profile list', async () => {
    const { deps } = harness({
      profiles: [
        { profileKey: '__session_tmp__:sess-1', displayName: '临时会话' },
        { profileKey: 'auto.example.com', displayName: 'Example' },
      ],
    });
    const routes = createBrowserRoutes(deps);
    const response = await routes.api.request(req('/profiles'));
    expect(response.status).toBe(200);
    const body = (await response.json()) as { profiles: Array<{ profileKey: string }> };
    expect(body.profiles.map((p) => p.profileKey)).toEqual(['auto.example.com']);
  });
});

describe('hand-back queue status on the resume path (R2 10)', () => {
  it('GET /window merges the live queue position while queued', async () => {
    const { deps } = harness({
      getQueueInfo: { queued: true, waitingAhead: 0, queuePosition: 1 },
    });
    const routes = createBrowserRoutes(deps);
    const response = await routes.api.request(req('/sessions/sess-1/window'));
    expect(response.status).toBe(200);
    const body = (await response.json()) as { window: Record<string, unknown> };
    expect(body.window).toMatchObject({
      available: true,
      state: 'normal',
      queued: true,
      waitingAhead: 0,
      queuePosition: 1,
    });
  });

  it('interruption-decision continue returns an explicit queued status when the pool is full', async () => {
    const { deps } = harness({ resumeQueue: { queuePosition: 1, waitingAhead: 0 } });
    const routes = createBrowserRoutes(deps);
    const response = await routes.api.request(
      req('/sessions/sess-1/interruption-decision', {
        method: 'POST',
        body: { checkpointKind: 'operator_takeover', decision: 'continue' },
      }),
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body).toMatchObject({
      ok: true,
      decision: 'resumed',
      status: 'queued',
      queuePosition: 1,
      waitingAhead: 0,
    });
  });

  it('interruption-decision continue stays status active-like when the slot is free', async () => {
    const { deps } = harness({});
    const routes = createBrowserRoutes(deps);
    const response = await routes.api.request(
      req('/sessions/sess-1/interruption-decision', {
        method: 'POST',
        body: { checkpointKind: 'operator_takeover', decision: 'continue' },
      }),
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body).toMatchObject({ ok: true, decision: 'resumed' });
    expect(body.status).toBeUndefined();
  });
});

describe('complete-login hand-back queue status (R2 10)', () => {
  it('returns an explicit queued status when the resumed slot is not yet free', async () => {
    const { deps } = harness({ resumeQueue: { queuePosition: 2, waitingAhead: 1 } });
    const routes = createBrowserRoutes(deps);
    const response = await routes.api.request(
      req('/sessions/sess-1/complete-login', { method: 'POST', body: {} }),
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body).toMatchObject({
      status: 'queued',
      queuePosition: 2,
      waitingAhead: 1,
      resumed: true,
    });
  });

  it('returns active when the slot is immediately available', async () => {
    const { deps } = harness({});
    const routes = createBrowserRoutes(deps);
    const response = await routes.api.request(
      req('/sessions/sess-1/complete-login', { method: 'POST', body: {} }),
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body.status).toBe('active');
    expect(body.queuePosition).toBeUndefined();
  });
});

describe('GET /window runtime telemetry merge (R1 08)', () => {
  it('merges lastFrameAtMs/frameStalled/stalledSinceMs/activeUrl/tabCount/queue fields', async () => {
    const { deps } = harness({
      getSessionRuntimeInfo: {
        lastFrameAtMs: 1712345678000,
        frameStalled: true,
        stalledSinceMs: 1712345678000,
        activeUrl: 'https://example.com/dashboard',
        tabCount: 3,
        queuePosition: 1,
        waitingAhead: 0,
      },
    });
    const routes = createBrowserRoutes(deps);
    const response = await routes.api.request(req('/sessions/sess-1/window'));
    expect(response.status).toBe(200);
    const body = (await response.json()) as { window: Record<string, unknown> };
    expect(body.window).toMatchObject({
      available: true,
      state: 'normal',
      lastFrameAtMs: 1712345678000,
      frameStalled: true,
      stalledSinceMs: 1712345678000,
      activeUrl: 'https://example.com/dashboard',
      tabCount: 3,
      queuePosition: 1,
      waitingAhead: 0,
    });
  });
});

function makeLiveViewFakes() {
  const session = {
    send: async () => undefined,
    on: () => undefined,
    detach: async () => undefined,
  };
  const context = {
    newCDPSession: async () => session,
    on: () => undefined,
    off: () => undefined,
    close: () => undefined,
  };
  const page = { url: () => 'https://example.com/', title: async () => '', isClosed: () => false };
  return { page, context };
}

function makeFakeStallMonitor() {
  const counters = { attach: 0, detach: 0, notes: 0, disposed: false };
  const health = () => ({
    lastFrameAtMs: 123 as number | null,
    lastAckAtMs: null,
    frameCount: counters.notes,
    frameStalled: false,
    stalledSinceMs: null,
  });
  const monitor: Record<string, unknown> = {
    attachViewer: () => {
      counters.attach += 1;
      return counters.attach;
    },
    detachViewer: () => {
      counters.detach += 1;
      return 0;
    },
    setViewerCount: () => undefined,
    getViewerCount: () => counters.attach - counters.detach,
    setWindowState: () => undefined,
    getWindowState: () => 'normal',
    noteFrame: () => {
      counters.notes += 1;
    },
    noteAck: () => undefined,
    getFrameHealth: health,
    getState: () => ({ frameStalled: false }),
    evaluate: async () => health(),
    onStallChange: () => () => undefined,
    registerProbe: () => () => undefined,
    start: () => undefined,
    stop: () => undefined,
    dispose: () => {
      counters.disposed = true;
    },
  };
  return { monitor, counters };
}

async function waitForCondition(check: () => boolean, timeoutMs = 3000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  if (!check()) throw new Error('waitForCondition timed out');
}

describe('WS bridge wires the per-session stall monitor (R1 08)', () => {
  it('attaches the monitor to the WS bridge and detaches it when the socket closes', async () => {
    const { page, context } = makeLiveViewFakes();
    const { monitor, counters } = makeFakeStallMonitor();
    const { deps } = harness({
      liveView: { page, context },
      stallMonitor: monitor,
      interactiveAllowed: true,
    });
    const routes = createBrowserRoutes(deps);
    const server = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('alive');
    });
    routes.attachWebSocket(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    const port = typeof address === 'object' && address !== null ? address.port : 0;

    try {
      const client = new WebSocket(
        `ws://127.0.0.1:${String(port)}/api/browser/sessions/sess-1/cast?ticket=tkt`,
      );
      await new Promise<void>((resolve, reject) => {
        client.on('open', () => resolve());
        client.on('error', reject);
      });
      // bridge.start() attaches the shared monitor's viewer once the screencast starts.
      await waitForCondition(() => counters.attach >= 1);
      client.close();
      // Socket cleanup detaches the viewer so a closed tab never leaks the monitor.
      await waitForCondition(() => counters.detach >= 1);
      expect(counters.attach).toBeGreaterThanOrEqual(1);
      expect(counters.detach).toBeGreaterThanOrEqual(1);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

/* -------------------------------------------------------------------------- */
/* Item 04 (R2): live reopen honours focus:false (no forced foreground)       */
/* -------------------------------------------------------------------------- */

describe('item 04 (R2) · live reopen respects focus:false', () => {
  it('passes focus:false through to showWindow and skips the not_parked gate', async () => {
    const { deps, calls } = harness({ interactiveAllowed: false });
    const routes = createBrowserRoutes(deps);
    const response = await routes.api.request(
      req('/sessions/sess-1/window', { method: 'POST', body: { action: 'reopen', focus: false } }),
    );
    expect(response.status).toBe(200);
    expect(calls.show).toEqual([{ sessionId: 'sess-1', options: { focus: false } }]);
    // The live browser was re-shown without focus, never via the focus-forcing reopenWindow.
    expect(calls.reopen).toEqual([]);
  });
});

/* -------------------------------------------------------------------------- */
/* Item 05 (R2): unified fail-closed interactive authorisation                */
/* -------------------------------------------------------------------------- */

describe('item 05 (R2) · fail-closed interactive gate', () => {
  it('refuses an interactive live-view ticket when the gateway is missing', async () => {
    const { deps } = harness({ gatewayMissing: true });
    const routes = createBrowserRoutes(deps);
    const response = await routes.api.request(
      req('/sessions/sess-1/live-view-ticket', { method: 'POST', body: { readOnly: false } }),
    );
    expect(response.status).toBe(409);
    expect(((await response.json()) as { code?: string }).code).toBe('not_parked');
  });

  it('refuses an operator_takeover interactive ticket when the gateway is missing', async () => {
    const { deps } = harness({ gatewayMissing: true });
    const routes = createBrowserRoutes(deps);
    const response = await routes.api.request(
      req('/sessions/sess-1/interruption-decision', {
        method: 'POST',
        body: { checkpointKind: 'operator_takeover', decision: 'takeover' },
      }),
    );
    expect(response.status).toBe(409);
    expect(((await response.json()) as { code?: string }).code).toBe('not_parked');
  });

  it('refuses a focused window show when the gateway is missing', async () => {
    const { deps, calls } = harness({ gatewayMissing: true });
    const routes = createBrowserRoutes(deps);
    const response = await routes.api.request(
      req('/sessions/sess-1/window', { method: 'POST', body: { action: 'show', focus: true } }),
    );
    expect(response.status).toBe(409);
    expect(((await response.json()) as { code?: string }).code).toBe('not_parked');
    expect(calls.show).toHaveLength(0);
  });

  it('allows a human_login session even when the gateway is missing', async () => {
    const { deps } = harness({
      gatewayMissing: true,
      sessionHandle: { sessionId: 'sess-1', workspaceId: WORKSPACE, ownerActorId: ACTOR, status: 'active', mode: 'human_login' },
    });
    const routes = createBrowserRoutes(deps);
    const response = await routes.api.request(
      req('/sessions/sess-1/live-view-ticket', { method: 'POST', body: { readOnly: false } }),
    );
    expect(response.status).toBe(200);
  });

  it('allows a real step-control operator_takeover even when the gateway says not parked', async () => {
    const { deps } = harness({
      interactiveAllowed: false,
      stepControl: {
        stalledFor: () => ({ operatorTakeover: true, checkpointKind: 'operator_takeover' }),
      },
    });
    (deps.browserGateway as { listSessions?: unknown }).listSessions = () => [
      { sessionId: 'sess-1', workspaceId: WORKSPACE, runId: 'run-1', nodeId: 'step-1', attempt: 1 },
    ];
    const routes = createBrowserRoutes(deps);
    const response = await routes.api.request(
      req('/sessions/sess-1/live-view-ticket', { method: 'POST', body: { readOnly: false } }),
    );
    expect(response.status).toBe(200);
  });
});

/* -------------------------------------------------------------------------- */
/* Item 10 (R2): full pool returns `queued` immediately (never blocks HTTP)   */
/* -------------------------------------------------------------------------- */

describe('item 10 (R2) · hand-back returns queued without waiting for a slot', () => {
  async function raceNotBlocked(promise: Response | Promise<Response>): Promise<Response> {
    return await Promise.race([
      Promise.resolve(promise),
      new Promise<Response>((_resolve, reject) => {
        setTimeout(() => reject(new Error('HTTP blocked waiting for a slot')), 1000);
      }),
    ]);
  }

  it('interruption-decision continue returns queued even when the slot never frees', async () => {
    const { deps } = harness({
      resumeQueue: { queuePosition: 3, waitingAhead: 2 },
      resumeReady: 'pending',
    });
    const routes = createBrowserRoutes(deps);
    const response = await raceNotBlocked(
      routes.api.request(
        req('/sessions/sess-1/interruption-decision', {
          method: 'POST',
          body: { checkpointKind: 'operator_takeover', decision: 'continue' },
        }),
      ),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      ok: true,
      decision: 'resumed',
      status: 'queued',
      queuePosition: 3,
      waitingAhead: 2,
    });
  });

  it('complete-login returns queued even when the slot never frees', async () => {
    const { deps } = harness({
      resumeQueue: { queuePosition: 2, waitingAhead: 1 },
      resumeReady: 'pending',
    });
    const routes = createBrowserRoutes(deps);
    const response = await raceNotBlocked(
      routes.api.request(req('/sessions/sess-1/complete-login', { method: 'POST', body: {} })),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      status: 'queued',
      queuePosition: 2,
      waitingAhead: 1,
      resumed: true,
    });
  });
});

/* -------------------------------------------------------------------------- */
/* N2 (R2): single-flight read-only hub + failure/early-close cleanup         */
/* -------------------------------------------------------------------------- */

function makeCountingLiveView(
  opts: { sendDelayMs?: number; failStart?: boolean; newCdpDelayMs?: number } = {},
) {
  const counters = { sessions: 0, inputSends: 0, stopScreencast: 0, detaches: 0, newCdpCalls: 0 };
  const session = {
    send: async (method: string) => {
      if (method.startsWith('Input.')) counters.inputSends += 1;
      if (method === 'Page.stopScreencast') counters.stopScreencast += 1;
      if (method === 'Page.startScreencast') {
        if (opts.failStart === true) throw new Error('start failed');
        if (opts.sendDelayMs !== undefined) {
          await new Promise((resolve) => setTimeout(resolve, opts.sendDelayMs));
        }
      }
      return undefined;
    },
    on: () => undefined,
    detach: async () => {
      counters.detaches += 1;
    },
  };
  const context = {
    newCDPSession: async () => {
      counters.newCdpCalls += 1;
      if (opts.newCdpDelayMs !== undefined) {
        await new Promise((resolve) => setTimeout(resolve, opts.newCdpDelayMs));
      }
      counters.sessions += 1;
      return session;
    },
    on: () => undefined,
    off: () => undefined,
    close: () => undefined,
  };
  const page = { url: () => 'https://example.com/', title: async () => '', isClosed: () => false };
  return { page, context, counters };
}

function openSocket(port: number): WebSocket {
  return new WebSocket(`ws://127.0.0.1:${String(port)}/api/browser/sessions/sess-1/cast?ticket=tkt`);
}

describe('N2 (R2) · single-flight read-only hub', () => {
  it('two concurrent first read-only watchers create exactly one shared bridge', async () => {
    const { page, context, counters } = makeCountingLiveView({ sendDelayMs: 80 });
    const { monitor, counters: monitorCounters } = makeFakeStallMonitor();
    // interactiveAllowed:false downgrades the ticket to read-only → shared hub.
    const { deps } = harness({ liveView: { page, context }, stallMonitor: monitor });
    const routes = createBrowserRoutes(deps);
    const server = createServer((_req, res) => {
      res.writeHead(200);
      res.end('alive');
    });
    routes.attachWebSocket(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    const c1 = openSocket(port);
    const c2 = openSocket(port);
    try {
      await Promise.all([
        new Promise<void>((resolve, reject) => {
          c1.on('open', () => resolve());
          c1.on('error', reject);
        }),
        new Promise<void>((resolve, reject) => {
          c2.on('open', () => resolve());
          c2.on('error', reject);
        }),
      ]);
      await waitForCondition(() => counters.sessions >= 1 && monitorCounters.attach >= 1);
      // Even with the delayed start, a second bridge was never built (single-flight).
      expect(counters.sessions).toBe(1);
      c1.close();
      c2.close();
      await waitForCondition(() => monitorCounters.detach >= 2 || (monitor.getViewerCount as () => number)() === 0);
      expect((monitor.getViewerCount as () => number)()).toBe(0);
    } finally {
      c1.terminate();
      c2.terminate();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('a start() failure stops its own bridge and leaves no viewer behind', async () => {
    const { page, context, counters } = makeCountingLiveView({ failStart: true });
    const { monitor } = makeFakeStallMonitor();
    const { deps } = harness({ liveView: { page, context }, stallMonitor: monitor });
    const routes = createBrowserRoutes(deps);
    const server = createServer((_req, res) => {
      res.writeHead(200);
      res.end('alive');
    });
    routes.attachWebSocket(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    const client = openSocket(port);
    try {
      const closeCode = await new Promise<number>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('socket did not close')), 3000);
        client.on('close', (code: number) => {
          clearTimeout(timer);
          resolve(code);
        });
        client.on('error', () => undefined);
      });
      expect(closeCode).toBe(1011);
      expect(counters.sessions).toBe(1);
      // The viewer that bridge.start() attached before throwing was detached by stop().
      expect((monitor.getViewerCount as () => number)()).toBe(0);
    } finally {
      client.terminate();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('a watcher that closes while start() is pending stops its bridge and clears the map', async () => {
    const { page, context, counters } = makeCountingLiveView({ sendDelayMs: 200 });
    const { monitor } = makeFakeStallMonitor();
    const { deps } = harness({ liveView: { page, context }, stallMonitor: monitor });
    const routes = createBrowserRoutes(deps);
    const server = createServer((_req, res) => {
      res.writeHead(200);
      res.end('alive');
    });
    routes.attachWebSocket(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    const first = openSocket(port);
    try {
      await new Promise<void>((resolve, reject) => {
        first.on('open', () => resolve());
        first.on('error', reject);
      });
      // Close immediately, while the delayed start is still pending.
      first.close();
      await waitForCondition(() => counters.sessions >= 1);
      // After the start resolves and the closed socket is noticed, a NEW watcher builds a fresh
      // bridge (the stale map entry was removed by object identity).
      await new Promise((resolve) => setTimeout(resolve, 350));
      expect((monitor.getViewerCount as () => number)()).toBe(0);
      const second = openSocket(port);
      await new Promise<void>((resolve, reject) => {
        second.on('open', () => resolve());
        second.on('error', reject);
      });
      await waitForCondition(() => counters.sessions >= 2);
      expect(counters.sessions).toBe(2);
      second.terminate();
    } finally {
      first.terminate();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('drops WS input when the gateway is missing (read-only downgrade)', async () => {
    const { page, context, counters } = makeCountingLiveView();
    const { deps } = harness({ liveView: { page, context }, gatewayMissing: true });
    const routes = createBrowserRoutes(deps);
    const server = createServer((_req, res) => {
      res.writeHead(200);
      res.end('alive');
    });
    routes.attachWebSocket(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    const client = openSocket(port);
    try {
      await new Promise<void>((resolve, reject) => {
        client.on('open', () => resolve());
        client.on('error', reject);
      });
      client.send(JSON.stringify({ type: 'mouse', action: 'click', x: 10, y: 10 }));
      await new Promise((resolve) => setTimeout(resolve, 150));
      // Fail-closed: the interactive ticket was downgraded, so no input reaches the page.
      expect(counters.inputSends).toBe(0);
      expect(client.readyState).toBe(WebSocket.OPEN);
    } finally {
      client.terminate();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});


/* -------------------------------------------------------------------------- */
/* R3 02: no-handle release checks DB ownership before terminalizing          */
/* -------------------------------------------------------------------------- */

describe('R3 02 · POST /sessions/:id/release without a live handle', () => {
  const closedRow = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
    sessionId: 'sess-1',
    workspaceId: WORKSPACE,
    ownerActorId: ACTOR,
    mode: 'automation',
    status: 'closed',
    allowedDomains: [],
    closeReason: 'user_closed',
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    recoverable: true,
    ...overrides,
  });

  it('403 for another owner’s closed row (never deletes or releases)', async () => {
    const { deps, calls } = harness({
      sessionHandle: null,
      recoverableRecord: closedRow({ ownerActorId: 'someone-else' }),
    });
    const routes = createBrowserRoutes(deps);
    const response = await routes.api.request(
      req('/sessions/sess-1/release', { method: 'POST' }),
    );
    expect(response.status).toBe(403);
    expect(calls.releaseClosedLocal).toHaveLength(0);
    expect(calls.release).toHaveLength(0);
  });

  it('404 for an unknown session id', async () => {
    const { deps, calls } = harness({ sessionHandle: null, recoverableRecord: null });
    const routes = createBrowserRoutes(deps);
    const response = await routes.api.request(
      req('/sessions/sess-1/release', { method: 'POST' }),
    );
    expect(response.status).toBe(404);
    expect(calls.releaseClosedLocal).toHaveLength(0);
  });

  it('releases the owner’s closed local row through releaseClosedLocalSession (terminal + snapshot/binding)', async () => {
    const { deps, calls } = harness({
      sessionHandle: null,
      recoverableRecord: closedRow(),
    });
    const routes = createBrowserRoutes(deps);
    const response = await routes.api.request(
      req('/sessions/sess-1/release', { method: 'POST' }),
    );
    expect(response.status).toBe(200);
    expect(calls.releaseClosedLocal).toEqual([
      {
        sessionId: 'sess-1',
        auth: {
          workspaceId: WORKSPACE,
          ownerActorId: ACTOR,
          reason: 'operator_release',
        },
      },
    ]);
    // The closed row is now terminal (not reopenable) and can no longer be resurrected.
    const windowResponse = await routes.api.request(req('/sessions/sess-1/window'));
    expect(windowResponse.status).toBe(200);
    expect(((await windowResponse.json()) as { window: Record<string, unknown> }).window).toMatchObject({
      available: false,
      state: 'unavailable',
    });
  });
});

/* -------------------------------------------------------------------------- */
/* R3 N3: public profile routes reject the internal __session_tmp__: prefix   */
/* -------------------------------------------------------------------------- */

describe('R3 N3 · public profile routes reject reserved __session_tmp__: keys', () => {
  const RESERVED = '__session_tmp__:sess-1';

  it('rejects GET, DELETE, revoke, PUT, PATCH, verify and login routes', async () => {
    const { deps, calls } = harness({});
    const routes = createBrowserRoutes(deps);
    const requests: Array<[string, string, unknown?]> = [
      ['GET', `/profiles/${RESERVED}`],
      ['DELETE', `/profiles/${RESERVED}`],
      ['POST', `/profiles/${RESERVED}/revoke`, {}],
      ['PUT', `/profiles/${RESERVED}`, { displayName: 'x' }],
      ['PATCH', `/profiles/${RESERVED}`, { alias: 'x' }],
      ['POST', `/profiles/${RESERVED}/verify`, {}],
      ['POST', `/profiles/${RESERVED}/login`, {}],
      ['POST', `/profiles/${RESERVED}/login-session`, {}],
    ];
    for (const [method, path, body] of requests) {
      const response = await routes.api.request(req(path, { method, ...(body === undefined ? {} : { body }) }));
      expect(response.status, `${method} ${path}`).toBe(400);
      expect(((await response.json()) as { code?: string }).code).toBe('reserved_profile_key_forbidden');
    }
    expect(calls.profileDeleted).toHaveLength(0);
    expect(calls.profileMarked).toHaveLength(0);
  });

  it('rejects POST /profiles upsert for a reserved key', async () => {
    const { deps, calls } = harness({});
    const routes = createBrowserRoutes(deps);
    const response = await routes.api.request(
      req('/profiles', {
        method: 'POST',
        body: {
          profileKey: RESERVED,
          displayName: 'tmp',
          startUrl: 'https://example.com/',
          allowedDomains: ['example.com'],
        },
      }),
    );
    expect(response.status).toBe(400);
    expect(((await response.json()) as { code?: string }).code).toBe('reserved_profile_key_forbidden');
    expect(calls.release).toHaveLength(0);
  });
});

/* -------------------------------------------------------------------------- */
/* R3 10: challenge hand-back queues + operator_takeover single resume         */
/* -------------------------------------------------------------------------- */

describe('R3 10 · challenge hand-back joins the queue and defers the clock', () => {
  it('returns queued immediately for a full pool without resuming the step clock', async () => {
    const { deps, calls } = harness({
      resumeQueue: { queuePosition: 2, waitingAhead: 1 },
      resumeReady: 'pending',
      sessionLocation: true,
    });
    const routes = createBrowserRoutes(deps);
    const response = await routes.api.request(
      req('/sessions/sess-1/interruption-decision', {
        method: 'POST',
        body: { checkpointKind: 'challenge', decision: 'challenge_solved_once' },
      }),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      ok: true,
      resolved: true,
      decision: 'challenge_solved_once',
      status: 'queued',
      queuePosition: 2,
      waitingAhead: 1,
    });
    expect(calls.resumedClocks).toHaveLength(0);
  });

  it('trust-now saveTrust:false (challenge_solved_once) returns queued without persisting trust', async () => {
    const { deps, calls } = harness({
      resumeQueue: { queuePosition: 2, waitingAhead: 1 },
      resumeReady: 'pending',
      sessionLocation: true,
    });
    const routes = createBrowserRoutes(deps);
    const response = await routes.api.request(
      req('/sessions/sess-1/trust-now', {
        method: 'POST',
        body: { saveTrust: false },
      }),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      ok: true,
      resolved: true,
      decision: 'challenge_solved_once',
      trustSaved: false,
      status: 'queued',
      queuePosition: 2,
      waitingAhead: 1,
    });
    expect(calls.resumeQueueCalls).toBe(1);
    expect(calls.resumedClocks).toHaveLength(0);
  });
});

describe('R3 10 · operator_takeover starts one shared resume before resolving', () => {
  it('does not trigger a second conflicting resume after gateway resolve', async () => {
    const { deps, calls } = harness({
      resumeQueue: { queuePosition: 1, waitingAhead: 0 },
      resumeReady: 'pending',
      gatewaySetSessionStatusOnResolve: true,
      sessionLocation: true,
    });
    const routes = createBrowserRoutes(deps);
    const response = await routes.api.request(
      req('/sessions/sess-1/interruption-decision', {
        method: 'POST',
        body: { checkpointKind: 'operator_takeover', decision: 'continue' },
      }),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      ok: true,
      decision: 'resumed',
      status: 'queued',
      queuePosition: 1,
      waitingAhead: 0,
    });
    expect(calls.resumeQueueCalls).toBe(1);
    expect(calls.callOrder.indexOf('resumeSessionWithQueueStatus')).toBeLessThan(
      calls.callOrder.indexOf('resolveInterruption'),
    );
    // The queued hand-back must not resume the clock before the slot is acquired.
    expect(calls.resumedClocks).toHaveLength(0);
  });
});

/* -------------------------------------------------------------------------- */
/* R3 N2: WS cleanup race, viewer reconciliation and late-bridge stop          */
/* -------------------------------------------------------------------------- */

describe('R3 N2 · interactive WS cleans up its own bridge before start resolves', () => {
  it('start() failure stops its own bridge and releases the viewer', async () => {
    const { page, context, counters } = makeCountingLiveView({ failStart: true });
    const { monitor } = makeFakeStallMonitor();
    const { deps } = harness({
      liveView: { page, context },
      stallMonitor: monitor,
      interactiveAllowed: true,
    });
    const routes = createBrowserRoutes(deps);
    const server = createServer((_req, res) => {
      res.writeHead(200);
      res.end('alive');
    });
    routes.attachWebSocket(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    const client = openSocket(port);
    try {
      const closeCode = await new Promise<number>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('socket did not close')), 3000);
        client.on('close', (code: number) => {
          clearTimeout(timer);
          resolve(code);
        });
        client.on('error', () => undefined);
      });
      await waitForCondition(() => counters.stopScreencast >= 1);
      expect(closeCode).toBe(1011);
      expect(counters.detaches).toBeGreaterThanOrEqual(1);
      expect((monitor.getViewerCount as () => number)()).toBe(0);
    } finally {
      client.terminate();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('a socket closing while start() is pending still stops its own bridge', async () => {
    const { page, context, counters } = makeCountingLiveView({ sendDelayMs: 200 });
    const { monitor } = makeFakeStallMonitor();
    const { deps } = harness({
      liveView: { page, context },
      stallMonitor: monitor,
      interactiveAllowed: true,
    });
    const routes = createBrowserRoutes(deps);
    const server = createServer((_req, res) => {
      res.writeHead(200);
      res.end('alive');
    });
    routes.attachWebSocket(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    const client = openSocket(port);
    try {
      await new Promise<void>((resolve, reject) => {
        client.on('open', () => resolve());
        client.on('error', reject);
      });
      await waitForCondition(() => counters.newCdpCalls >= 1);
      client.close();
      await waitForCondition(() => counters.stopScreencast >= 1);
      expect(counters.detaches).toBeGreaterThanOrEqual(1);
      await waitForCondition(() => (monitor.getViewerCount as () => number)() === 0);
    } finally {
      client.terminate();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe('R3 N2 · read-only hub reconciles viewers against live sockets', () => {
  it('first watcher closing during start, second alive: viewer count stays 1 → 0', async () => {
    const { page, context, counters } = makeCountingLiveView({ sendDelayMs: 250 });
    const { monitor } = makeFakeStallMonitor();
    const { deps, calls } = harness({
      liveView: { page, context },
      stallMonitor: monitor,
    });
    const routes = createBrowserRoutes(deps);
    const server = createServer((_req, res) => {
      res.writeHead(200);
      res.end('alive');
    });
    routes.attachWebSocket(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    const first = openSocket(port);
    const second = openSocket(port);
    try {
      await Promise.all([
        new Promise<void>((resolve, reject) => {
          first.on('open', () => resolve());
          first.on('error', reject);
        }),
        new Promise<void>((resolve, reject) => {
          second.on('open', () => resolve());
          second.on('error', reject);
        }),
      ]);
      await waitForCondition(() => calls.ticketConsumed >= 2 && counters.newCdpCalls >= 1);
      await new Promise((resolve) => setTimeout(resolve, 30));
      first.close();
      await waitForCondition(() => counters.sessions >= 1);
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect((monitor.getViewerCount as () => number)()).toBe(1);
      second.close();
      await waitForCondition(() => (monitor.getViewerCount as () => number)() === 0);
      expect(counters.stopScreencast).toBeGreaterThanOrEqual(1);
    } finally {
      first.terminate();
      second.terminate();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('a late bridge removed from the map still stops its own instance', async () => {
    const { page, context, counters } = makeCountingLiveView({ newCdpDelayMs: 120 });
    const { monitor } = makeFakeStallMonitor();
    const { deps, calls } = harness({
      liveView: { page, context },
      stallMonitor: monitor,
    });
    const routes = createBrowserRoutes(deps);
    const server = createServer((_req, res) => {
      res.writeHead(200);
      res.end('alive');
    });
    routes.attachWebSocket(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    const client = openSocket(port);
    try {
      await new Promise<void>((resolve, reject) => {
        client.on('open', () => resolve());
        client.on('error', reject);
      });
      // Wait until bridge creation is in flight (map entry exists, bridge not yet assigned),
      // then release the session so closeSocketsFor removes the hub from the map.
      await waitForCondition(() => counters.newCdpCalls >= 1);
      for (const listener of calls.sessionReleasedListeners) listener('sess-1');
      expect(calls.sessionReleasedListeners).toHaveLength(1);
      // The late-created bridge must still stop itself even though the map no longer holds it.
      await waitForCondition(() => counters.stopScreencast >= 1 && counters.detaches >= 1);
      expect((monitor.getViewerCount as () => number)()).toBe(0);
    } finally {
      client.terminate();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

/* -------------------------------------------------------------------------- */
/* R5 02: release failures surface instead of a fake 200                       */
/* -------------------------------------------------------------------------- */

describe('R5 02 · POST /sessions/:id/release never fakes success on failure', () => {
  const closedRow = (): Record<string, unknown> => ({
    sessionId: 'sess-1',
    workspaceId: WORKSPACE,
    ownerActorId: ACTOR,
    mode: 'automation',
    status: 'closed',
    allowedDomains: [],
    closeReason: 'user_closed',
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    recoverable: true,
  });

  it('no-handle: false + recheck read throws → 503 (release_read_failed), not 200', async () => {
    const { deps } = harness({
      sessionHandle: null,
      recoverableRecord: closedRow(),
      releaseClosedMode: 'false',
      recheckThrows: true,
    });
    const routes = createBrowserRoutes(deps);
    const response = await routes.api.request(
      req('/sessions/sess-1/release', { method: 'POST' }),
    );
    expect([500, 503]).toContain(response.status);
    expect(response.status).not.toBe(200);
    expect(((await response.json()) as { code?: string }).code).toBe('release_read_failed');
  });

  it('handle: releaseSession throwing release_not_applied → 409 (release_not_applied)', async () => {
    const { deps } = harness({
      sessionHandle: {
        sessionId: 'sess-1',
        workspaceId: WORKSPACE,
        ownerActorId: ACTOR,
        status: 'active',
      },
      releaseSessionError: 'release_not_applied',
    });
    const routes = createBrowserRoutes(deps);
    const response = await routes.api.request(
      req('/sessions/sess-1/release', { method: 'POST' }),
    );
    expect(response.status).toBe(409);
    expect(((await response.json()) as { code?: string }).code).toBe('release_not_applied');
  });
});

/* -------------------------------------------------------------------------- */
/* Issue #184: structured BrowserUnavailableError diagnostic pass-through      */
/* -------------------------------------------------------------------------- */

describe('BrowserUnavailableError diagnostic passthrough', () => {
  it('returns 503 browser_unavailable with a sanitized diagnostic (no path leakage)', async () => {
    const { deps } = harness({});
    const provider = deps.browserProvider as unknown as {
      createSession: () => Promise<never>;
    };
    const safeReason = '未找到可用的系统浏览器，可先安装 Chrome / Edge 或下载内置独立浏览器';
    provider.createSession = async () => {
      const error = new Error(
        'probe failed at /Users/alice/Library/Application Support/Chrome and C:\\Users\\alice\\Chrome.exe',
      ) as Error & {
        diagnostic?: unknown;
      };
      error.name = 'BrowserUnavailableError';
      error.diagnostic = {
        available: false,
        source: 'none',
        code: 'browser_missing',
        canDownloadCfT: true,
        minSupportedVersion: 120,
        reason: '未找到 /Users/alice/Library/Chrome 与 C:\\Users\\alice\\Chrome.exe',
        executablePath: '/Users/alice/Library/Chrome',
        version: '/Users/alice/private-version',
        internalOnly: { token: 'secret' },
        extra: 'should-be-stripped',
      };
      throw error;
    };
    const routes = createBrowserRoutes(deps);
    const response = await routes.api.request(
      req('/profiles/github/login-session', { method: 'POST', body: {} }),
    );
    expect(response.status).toBe(503);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body).toEqual({
      error: safeReason,
      code: 'browser_unavailable',
      diagnostic: {
        available: false,
        source: 'none',
        code: 'browser_missing',
        canDownloadCfT: true,
        minSupportedVersion: 120,
        reason: safeReason,
      },
    });
    const serialized = JSON.stringify(body);
    expect(serialized).not.toContain('alice');
    expect(serialized).not.toContain('/Users/');
    expect(serialized).not.toContain('C:\\Users');
    expect(serialized).not.toContain('private-version');
    expect(serialized).not.toContain('executablePath');
  });

  it('maps browser_outdated to a fixed safe reason and drops raw version/path strings', async () => {
    const { deps } = harness({});
    const provider = deps.browserProvider as unknown as {
      createSession: () => Promise<never>;
    };
    const safeReason = '检测到本机浏览器版本过低，请升级或下载内置独立浏览器';
    provider.createSession = async () => {
      const error = new Error('old chrome at C:\\Users\\alice\\Chrome.exe') as Error & {
        diagnostic?: unknown;
      };
      error.name = 'BrowserUnavailableError';
      error.diagnostic = {
        available: false,
        source: 'standard-path',
        channel: 'chrome',
        code: 'browser_outdated',
        version: '95.0.1',
        detectedVersion: '95.0.1',
        minSupportedVersion: 120,
        canDownloadCfT: true,
        downloadAvailable: true,
        tooOld: true,
        versionUnknown: false,
        reason: '/Users/alice/Library/Chrome is old',
        executablePath: '/Users/alice/Library/Chrome',
      };
      throw error;
    };
    const routes = createBrowserRoutes(deps);
    const response = await routes.api.request(
      req('/profiles/github/login-session', { method: 'POST', body: {} }),
    );
    expect(response.status).toBe(503);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body).toEqual({
      error: safeReason,
      code: 'browser_unavailable',
      diagnostic: {
        available: false,
        source: 'standard-path',
        channel: 'chrome',
        code: 'browser_outdated',
        version: '95.0.1',
        detectedVersion: '95.0.1',
        minSupportedVersion: 120,
        canDownloadCfT: true,
        downloadAvailable: true,
        tooOld: true,
        versionUnknown: false,
        reason: safeReason,
      },
    });
    expect(JSON.stringify(body)).not.toContain('alice');
    expect(JSON.stringify(body)).not.toContain('/Users/');
  });

  it('keeps ordinary provider errors mapped to browser_error', async () => {
    const { deps } = harness({});
    const provider = deps.browserProvider as unknown as {
      createSession: () => Promise<never>;
    };
    provider.createSession = async () => {
      throw new Error('boom');
    };
    const routes = createBrowserRoutes(deps);
    const response = await routes.api.request(
      req('/profiles/github/login-session', { method: 'POST', body: {} }),
    );
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: 'boom', code: 'browser_error' });
  });
});
