import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import net from 'node:net';
import WebSocket from 'ws';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { classifyNavigationTarget } from '@secondloop/core';
import type { CanvasStreamEvent, GraphIR, SerializedBrowserState } from '@secondloop/core';
import type { Dependencies } from './deps.js';
import {
  collectHostInterfaceIps,
  createCheckpointResolutionPublisher,
  deploymentBlockedLocalPorts,
  explicitProfileKeyForCheckpoint,
  resolveSiteSessionState,
} from './deps.js';
import { createBrowserRoutes } from './browser-routes.js';
import { browserSessionStartedEvent } from './deps.js';

/**
 * Browser routes: authorisation, replay protection and crash-safety of the WebSocket upgrade.
 *
 * The resume endpoint used to trust a run id from the path, accept any node, and trigger a
 * fresh run on every call — so knowing a run id was enough to approve someone else's run and a
 * double click started two concurrent runs. The upgrade listener used to call
 * `decodeURIComponent` unguarded inside a synchronous handler, so one malformed request took
 * the whole control plane down.
 */

const WORKSPACE = 'ws-1';

function graphWith(options: { nodeType: 'step' | 'artifact'; nodeId: string }): GraphIR {
  return {
    graphId: 'graph-1',
    version: 1,
    nodes: [
      options.nodeType === 'step'
        ? {
            id: options.nodeId,
            nodeType: 'step',
            label: '研究',
            kind: 'skill',
            executionTier: 'agentic',
            skillRef: { skillId: 'browser-agent', skillVersion: '0.1.0' },
            config: {},
            inputs: [],
            outputs: [],
            budget: { maxTokens: 8192 },
          }
        : {
            id: options.nodeId,
            nodeType: 'artifact',
            label: '报告',
            dataType: { media: 'markdown', cardinality: 'single' },
          },
    ],
    edges: [],
    blackboardSchemaVersion: 1,
  } as unknown as GraphIR;
}

/** Step `step-1` producing artifact `art-1` through a `step_to_artifact` edge. */
function graphWithProducedArtifact(): GraphIR {
  return {
    graphId: 'graph-1',
    version: 1,
    nodes: [
      {
        id: 'step-1',
        nodeType: 'step',
        label: '研究',
        kind: 'skill',
        executionTier: 'agentic',
        skillRef: { skillId: 'browser-agent', skillVersion: '0.1.0' },
        config: {},
        inputs: [],
        outputs: [],
        budget: { maxTokens: 8192 },
      },
      {
        id: 'art-1',
        nodeType: 'artifact',
        label: '报告',
        dataType: { media: 'markdown', cardinality: 'single' },
      },
    ],
    edges: [
      { id: 'e1', source: 'step-1', target: 'art-1', direction: 'step_to_artifact', slot: 'out', kind: 'data' },
    ],
    blackboardSchemaVersion: 1,
  } as unknown as GraphIR;
}

function checkpoint(runId: string, nodeId: string, suspended = true): CanvasStreamEvent {
  return {
    runId,
    nodeId,
    attempt: 1,
    seq: 1,
    ts: 1,
    kind: 'checkpoint_waiting',
    payload: { checkpointKind: 'browser_login', browserSessionId: 'sess-1', suspended },
  } as CanvasStreamEvent;
}

/** One item's browser-login checkpoint (Issue #52 stage B review P0-4). */
function itemCheckpoint(
  params: { itemKey: string; seq: number; suspended?: boolean },
): CanvasStreamEvent {
  return {
    runId: 'run-1',
    nodeId: 'step-1',
    itemKey: params.itemKey,
    attempt: 1,
    seq: params.seq,
    ts: params.seq,
    kind: 'checkpoint_waiting',
    payload: {
      checkpointKind: 'browser_login',
      browserSessionId: `sess-${params.itemKey}`,
      itemKey: params.itemKey,
      suspended: params.suspended ?? false,
    },
  } as CanvasStreamEvent;
}

interface InterruptionCall {
  sessionId: string;
  selector: string | undefined;
  outcome: string;
}

interface RouteHarness {
  deps: Dependencies;
  triggered: string[];
  released: string[];
  inserted: () => number;
  published: CanvasStreamEvent[];
  browserReleased: string[];
  /** Best-effort terminal captures requested before a session is released (Issue #52 P1-6a). */
  stepShots: Array<{ runId: string; nodeId: string; attempt: number; status: string }>;
  /** The item each release/capture/active-marker clear was scoped to (review P0-4). */
  releasedJobItems: Array<{ runId: string; nodeId: string; attempt: number; itemKey?: string }>;
  stepShotItems: Array<{ nodeId: string; attempt: number; itemKey?: string }>;
  clearedJobItems: Array<{ nodeId: string; itemKey?: string }>;
  /** The approval rows the abort route wrote, so the item and idempotency key are checkable. */
  approvalRows: Array<Record<string, unknown>>;
  abortedJobs: string[];
  clearedActiveJobs: Array<{ runId: string; nodeId: string }>;
  resumedClocks: Array<{ runId: string; nodeId: string; attempt: number; itemKey?: string }>;
  resolvedInterruptions: InterruptionCall[];
  resumedLogins: string[];
  upsertedProfiles: Array<Record<string, unknown>>;
  savedStates: Array<Record<string, unknown>>;
  markedStatuses: Array<{ profileKey: string; status: string }>;
  grantStore: Map<string, Array<{ workspaceId: string; ownerActorId: string; origin: string; createdAt: string }>>;
  createdSessions: Array<Record<string, unknown>>;
  exportStateCalls: Array<{ sessionId: string; options?: Record<string, unknown> }>;
  /** Provider `onSessionReleased` callbacks, so a test can simulate a released session. */
  sessionReleasedCallbacks: Array<(sessionId: string) => void>;
}

function harness(options: {
  runWorkspaceId?: string;
  runStatus?: string;
  graph?: GraphIR;
  events?: CanvasStreamEvent[];
  /** How many approval inserts report success; 0 makes every resume a replay. */
  insertWins?: number;
  ticketThrows?: boolean;
  sessionHandle?: Record<string, unknown> | null;
  /** Page URL reported by the fake provider (`null` makes it unavailable). */
  currentUrl?: string | null;
  /** Whether the gateway reports a pending interruption was resolved. */
  interruptionResolved?: boolean;
  /** State returned by the fake provider's `exportState`. */
  exportedState?: SerializedBrowserState;
  /** Per-profile rows for `getProfile`, keyed by profileKey. */
  profiles?: Record<string, Record<string, unknown>>;
  /** Fake page/context the Live View bridge attaches to (for the WebSocket close-code test). */
  liveViewBridge?: { page: unknown; context: unknown };
  /** Ticket interactivity, so the close-code test can exercise the read-only hub branch too. */
  interactive?: boolean;
  /**
   * Site-rule rows returned by the fake proxy. Undefined keeps `deps.proxy` absent (so every
   * existing route keeps its "proxy not configured" behaviour); a value adds a fake
   * `listRules` for the `trustCookieDomains` allowlist tests (Issue #57 M5 P2-4).
   */
  proxyRules?: Array<{ pattern: string; enabled?: boolean; trustCookieDomains?: string[] }>;
  /** Provider live count / ceiling for the suspended-queue status route (Issue #158). */
  liveCount?: number;
  maxConcurrency?: number;
  /** Item carried by the fake gateway's listed session (Issue #158). */
  sessionItemKey?: string;
  /** Pending browser_login checkpoint ids exposed by the fake gateway (Issue #158 P1-5). */
  pendingLoginCheckpointIds?: string[];
}): RouteHarness {
  const triggered: string[] = [];
  const released: string[] = [];
  const published: CanvasStreamEvent[] = [];
  const browserReleased: string[] = [];
  const stepShots: Array<{ runId: string; nodeId: string; attempt: number; status: string }> = [];
  /** Per-item scoping of the abort path (Issue #52 stage B review P0-4). */
  const releasedJobItems: Array<{
    runId: string;
    nodeId: string;
    attempt: number;
    itemKey?: string;
  }> = [];
  const stepShotItems: Array<{ nodeId: string; attempt: number; itemKey?: string }> = [];
  const clearedJobItems: Array<{ nodeId: string; itemKey?: string }> = [];
  const abortedJobs: string[] = [];
  const clearedActiveJobs: Array<{ runId: string; nodeId: string }> = [];
  const resumedClocks: Array<{
    runId: string;
    nodeId: string;
    attempt: number;
    itemKey?: string;
  }> = [];
  const resolvedInterruptions: InterruptionCall[] = [];
  const resumedLogins: string[] = [];
  const upsertedProfiles: Array<Record<string, unknown>> = [];
  const savedStates: Array<Record<string, unknown>> = [];
  const markedStatuses: Array<{ profileKey: string; status: string }> = [];
  const createdSessions: Array<Record<string, unknown>> = [];
  const exportStateCalls: Array<{ sessionId: string; options?: Record<string, unknown> }> = [];
  const sessionReleasedCallbacks: Array<(sessionId: string) => void> = [];
  const grantStore = new Map<
    string,
    Array<{ workspaceId: string; ownerActorId: string; origin: string; createdAt: string }>
  >();
  let insertCalls = 0;
  const insertWins = options.insertWins ?? 1;
  const interruptionResolved = options.interruptionResolved ?? true;
  const pendingLoginCheckpointIds = [
    ...(options.pendingLoginCheckpointIds ?? (interruptionResolved ? ['cp-login-1'] : [])),
  ];
  /** Every approval row the abort route wrote, in order (review 复审 #2). */
  const approvalRows: Array<Record<string, unknown>> = [];
  /** The `(run, node, item, attempt)` keys already claimed, so a sibling item is not a fake 409. */
  const approvalKeys = new Set<string>();

  const db = {
    select: () => {
      const chain = {
        from: () => chain,
        where: () => chain,
        limit: async () => [
          {
            id: 'run-1',
            workspaceId: options.runWorkspaceId ?? WORKSPACE,
            status: options.runStatus ?? 'running',
            graphSnapshot: options.graph ?? graphWith({ nodeType: 'step', nodeId: 'step-1' }),
            blackboardSnapshot: { version: 1, entries: {} },
          },
        ],
      };
      return chain;
    },
    insert: () => ({
      values: (row: Record<string, unknown>) => ({
        onConflictDoNothing: () => ({
          returning: async () => {
            insertCalls += 1;
            if (insertCalls > insertWins) return [];
            // The real primary key is (run, node, item, attempt): model it so an item-scoped
            // abort is not rejected merely because a sibling item already wrote its own row.
            const key = [row['runId'], row['nodeId'], row['itemKey'] ?? '', row['attempt']].join('|');
            if (approvalKeys.has(key)) return [];
            approvalKeys.add(key);
            approvalRows.push(row);
            return [{ idempotencyKey: 'k' }];
          },
        }),
      }),
    }),
  };

  const deps = {
    config: { workspaceId: WORKSPACE, actorId: 'actor-1', signingSecret: 'secret' },
    db,
    auth: { verifyRequest: async () => ({ actorId: 'actor-1', workspaceId: WORKSPACE, role: 'owner' }) },
    eventBus: {
      replayAfterSeq: async () => options.events ?? [],
      publish: async (_runId: string, event: CanvasStreamEvent) => {
        published.push(event);
      },
    },
    repository: {
      getActiveJobId: async () => 'job-1',
      clearActiveJob: async (runId: string, nodeId: string, itemKey?: string) => {
        clearedActiveJobs.push({ runId, nodeId });
        clearedJobItems.push({ nodeId, ...(itemKey === undefined ? {} : { itemKey }) });
      },
    },
    sandbox: {
      abortJob: async (jobId: string) => {
        abortedJobs.push(jobId);
      },
      resumeJobClockByRun: (
        runId: string,
        nodeId: string,
        attempt: number,
        itemKey?: string,
      ) => {
        resumedClocks.push({
          runId,
          nodeId,
          attempt,
          ...(itemKey === undefined ? {} : { itemKey }),
        });
        return true;
      },
    },
    browserGateway: {
      captureStepShots: async (params: {
        workspaceId: string;
        runId: string;
        nodeId: string;
        attempt: number;
        itemKey?: string;
        status: string;
      }) => {
        stepShots.push({
          runId: params.runId,
          nodeId: params.nodeId,
          attempt: params.attempt,
          status: params.status,
        });
        stepShotItems.push({
          nodeId: params.nodeId,
          attempt: params.attempt,
          ...(params.itemKey === undefined ? {} : { itemKey: params.itemKey }),
        });
      },
      releaseJobSession: async (
        _workspaceId: string,
        jobRunId: string,
        jobNodeId: string,
        jobAttempt: number,
        reason: string,
        itemKey?: string,
      ) => {
        browserReleased.push(reason);
        releasedJobItems.push({
          runId: jobRunId,
          nodeId: jobNodeId,
          attempt: jobAttempt,
          ...(itemKey === undefined ? {} : { itemKey }),
        });
        return true;
      },
      resumePendingLogin: (sessionId: string) => {
        resumedLogins.push(sessionId);
        return interruptionResolved;
      },
      matchPendingLogin: (_sessionId: string, requestedCheckpointId?: string) => {
        if (requestedCheckpointId !== undefined && requestedCheckpointId !== '') {
          if (pendingLoginCheckpointIds.includes(requestedCheckpointId)) {
            return { status: 'matched' as const, checkpointId: requestedCheckpointId };
          }
          return {
            status: 'mismatch' as const,
            ...(pendingLoginCheckpointIds.length === 1
              ? { pendingCheckpointId: pendingLoginCheckpointIds[0]! }
              : {}),
          };
        }
        if (pendingLoginCheckpointIds.length === 0) return { status: 'none' as const };
        if (pendingLoginCheckpointIds.length > 1) {
          return {
            status: 'ambiguous' as const,
            pendingCount: pendingLoginCheckpointIds.length,
          };
        }
        return { status: 'matched' as const, checkpointId: pendingLoginCheckpointIds[0]! };
      },
      resolvePendingLogin: (
        sessionId: string,
        resolveOptions?: { checkpointId?: string; currentUrl?: string },
      ) => {
        const requested = resolveOptions?.checkpointId;
        const index =
          requested !== undefined && requested !== ''
            ? pendingLoginCheckpointIds.indexOf(requested)
            : pendingLoginCheckpointIds.length === 1
              ? 0
              : -1;
        if (requested !== undefined && requested !== '' && index < 0) {
          return {
            status: 'mismatch' as const,
            ...(pendingLoginCheckpointIds.length === 1
              ? { pendingCheckpointId: pendingLoginCheckpointIds[0]! }
              : {}),
          };
        }
        if (index < 0) {
          return pendingLoginCheckpointIds.length > 1
            ? { status: 'ambiguous' as const, pendingCount: pendingLoginCheckpointIds.length }
            : { status: 'none' as const };
        }
        const [checkpointId] = pendingLoginCheckpointIds.splice(index, 1);
        resumedLogins.push(sessionId);
        resolvedInterruptions.push({
          sessionId,
          selector: checkpointId,
          outcome: 'resumed',
        });
        return { status: 'resumed' as const, checkpointId: checkpointId! };
      },
      resolveInterruption: (
        sessionId: string,
        selector: string | undefined,
        outcome: string,
      ) => {
        resolvedInterruptions.push({ sessionId, selector, outcome });
        return interruptionResolved;
      },
      listSessions: () => [
        {
          sessionId: 'sess-1',
          workspaceId: WORKSPACE,
          runId: 'run-1',
          nodeId: 'step-1',
          attempt: 1,
          ...(options.sessionItemKey === undefined
            ? {}
            : { itemKey: options.sessionItemKey }),
        },
      ],
    },
    durableRunner: {
      runner: {
        triggerRun: async (params: { runId: string }) => {
          triggered.push(params.runId);
        },
      },
    },
    browserProvider: {
      maxConcurrency: options.maxConcurrency ?? 2,
      liveCount: options.liveCount ?? 1,
      listSuspendedSessions: () => [
        {
          sessionId: 'sess-1',
          workspaceId: WORKSPACE,
          ownerActorId: 'actor-1',
          mode: 'automation',
          status: 'awaiting_human_login',
          runContext: { runId: 'run-1', nodeId: 'step-1', attempt: 1 },
          createdAt: '2026-12-19T00:00:00.000Z',
          suspendedAt: '2026-12-19T00:00:01.000Z',
        },
        {
          sessionId: 'sess-other',
          workspaceId: 'ws-other',
          ownerActorId: 'actor-1',
          mode: 'automation',
          status: 'awaiting_human_login',
          createdAt: '2026-12-19T00:00:00.000Z',
          suspendedAt: '2026-12-19T00:00:02.000Z',
        },
      ],
      createSession: async (params: Record<string, unknown>) => {
        createdSessions.push(params);
        return {
          sessionId: 'sess-new',
          workspaceId: WORKSPACE,
          ownerActorId: 'actor-1',
          profileId: 'profile-1',
          status: 'active',
        };
      },
      getSession: async () =>
        options.sessionHandle === undefined
          ? {
              sessionId: 'sess-1',
              workspaceId: WORKSPACE,
              ownerActorId: 'actor-1',
              profileId: 'profile-1',
              status: 'active',
            }
          : options.sessionHandle,
      releaseSession: async (sessionId: string) => {
        released.push(sessionId);
      },
      setSessionStatus: async () => undefined,
      onSessionReleased: (cb: (sessionId: string) => void) => {
        sessionReleasedCallbacks.push(cb);
        return () => undefined;
      },
      issueLiveViewTicket: async () => {
        if (options.ticketThrows === true) throw new Error('ticket minting failed');
        return {
          ticket: 'tkt',
          sessionId: 'sess-new',
          embedUrl: '/api/browser/sessions/sess-new/live-view?ticket=tkt',
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
          interactive: true,
        };
      },
      consumeLiveViewTicket: async () => ({ interactive: options.interactive ?? true }),
      verifyLiveViewTicket: () => undefined,
      exportState: async (sessionId: string, exportOptions?: Record<string, unknown>) => {
        exportStateCalls.push({
          sessionId,
          ...(exportOptions === undefined ? {} : { options: exportOptions }),
        });
        return (
          options.exportedState ?? {
            schemaVersion: 1,
            storageState: { cookies: [], origins: [] },
            sessionStorageByOrigin: {},
            capturedAt: new Date().toISOString(),
          }
        );
      },
      pageFor: async () => options.liveViewBridge?.page ?? null,
      contextFor: async () => options.liveViewBridge?.context ?? null,
      currentUrl: async () => {
        if (options.currentUrl === null) throw new Error('no current url');
        return options.currentUrl ?? 'https://www.douyin.com/user/1';
      },
    },
    browserProfileStore: {
      listProfiles: async () => [],
      getProfile: async (
        _workspaceId: string,
        _ownerActorId: string,
        profileKey: string,
      ) => {
        const marked = markedStatuses.find((entry) => entry.profileKey === profileKey);
        const preset = options.profiles?.[profileKey];
        if (preset !== undefined) {
          return { ...preset, ...(marked === undefined ? {} : { status: marked.status }) };
        }
        return {
          id: 'profile-1',
          profileKey: profileKey === '' ? 'github' : profileKey,
          status: marked?.status ?? 'active',
          allowedDomains: ['example.com'],
          startUrl: 'https://example.com/login',
          stateVersion: 3,
        };
      },
      loadDecryptedState: async () => null,
      upsertProfile: async (params: Record<string, unknown>) => {
        upsertedProfiles.push(params);
        return {
          id: 'profile-auto',
          workspaceId: params['workspaceId'],
          ownerActorId: params['ownerActorId'],
          profileKey: params['profileKey'],
          displayName: params['displayName'],
          startUrl: params['startUrl'],
          allowedDomains: params['allowedDomains'],
          status: 'pending_login',
          stateVersion: 0,
          updatedAt: new Date().toISOString(),
        };
      },
      saveEncryptedState: async (params: Record<string, unknown>) => {
        savedStates.push(params);
        return {
          profileKey: params['profileKey'],
          stateVersion: 1,
          lastVerifiedAt: new Date().toISOString(),
        };
      },
      markStatus: async (
        _workspaceId: string,
        _ownerActorId: string,
        profileKey: string,
        status: string,
      ) => {
        markedStatuses.push({ profileKey, status });
      },
      deleteProfile: async () => undefined,
    },
    browserLocalAccessGrantStore: {
      listGrants: async (workspaceId: string, ownerActorId: string) =>
        [...(grantStore.get(`${workspaceId}\u0000${ownerActorId}`) ?? [])].sort((a, b) =>
          a.origin.localeCompare(b.origin),
        ),
      addGrant: async (workspaceId: string, ownerActorId: string, origin: string) => {
        const key = `${workspaceId}\u0000${ownerActorId}`;
        const list = grantStore.get(key) ?? [];
        const existing = list.find((grant) => grant.origin === origin);
        if (existing !== undefined) return existing;
        const created = {
          workspaceId,
          ownerActorId,
          origin,
          createdAt: new Date().toISOString(),
        };
        list.push(created);
        grantStore.set(key, list);
        return created;
      },
      removeGrant: async (workspaceId: string, ownerActorId: string, origin: string) => {
        const key = `${workspaceId}\u0000${ownerActorId}`;
        const list = grantStore.get(key) ?? [];
        grantStore.set(
          key,
          list.filter((grant) => grant.origin !== origin),
        );
      },
    },
    ...(options.proxyRules === undefined
      ? {}
      : { proxy: { listRules: async () => options.proxyRules ?? [] } }),
  } as unknown as Dependencies;

  return {
    deps,
    triggered,
    released,
    inserted: () => insertCalls,
    published,
    browserReleased,
    stepShots,
    releasedJobItems,
    stepShotItems,
    clearedJobItems,
    approvalRows,
    abortedJobs,
    clearedActiveJobs,
    resumedClocks,
    resolvedInterruptions,
    resumedLogins,
    upsertedProfiles,
    savedStates,
    markedStatuses,
    grantStore,
    createdSessions,
    exportStateCalls,
    sessionReleasedCallbacks,
  };
}

async function resume(
  routes: ReturnType<typeof createBrowserRoutes>,
  body: Record<string, unknown> = { attempt: 1 },
): Promise<Response> {
  return routes.api.request(
    new Request('http://127.0.0.1/checkpoints/run-1/step-1/resume', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
  );
}

describe('POST /checkpoints/:runId/:nodeId/resume', () => {
  it('refuses a run that belongs to another workspace', async () => {
    const state = harness({
      runWorkspaceId: 'ws-other',
      events: [checkpoint('run-1', 'step-1')],
    });
    const response = await resume(createBrowserRoutes(state.deps));
    expect(response.status).toBe(403);
    expect(state.triggered).toHaveLength(0);
  });

  it('refuses a node that is not a step', async () => {
    const state = harness({
      graph: graphWith({ nodeType: 'artifact', nodeId: 'step-1' }),
      events: [checkpoint('run-1', 'step-1')],
    });
    const response = await resume(createBrowserRoutes(state.deps));
    expect(response.status).toBe(400);
    expect(state.triggered).toHaveLength(0);
  });

  it('refuses when there is no pending browser-login checkpoint', async () => {
    const state = harness({ events: [] });
    const response = await resume(createBrowserRoutes(state.deps));
    expect(response.status).toBe(409);
    expect(state.triggered).toHaveLength(0);
  });

  it('refuses a checkpoint that is an ordinary approval', async () => {
    const state = harness({
      events: [
        {
          runId: 'run-1',
          nodeId: 'step-1',
          attempt: 1,
          seq: 1,
          ts: 1,
          kind: 'checkpoint_waiting',
          payload: {},
        } as CanvasStreamEvent,
      ],
    });
    const response = await resume(createBrowserRoutes(state.deps));
    expect(response.status).toBe(409);
    expect(state.triggered).toHaveLength(0);
  });

  it('resumes once and refuses a replay with 409', async () => {
    const state = harness({
      events: [checkpoint('run-1', 'step-1')],
      insertWins: 1,
    });
    const routes = createBrowserRoutes(state.deps);
    const first = await resume(routes);
    expect(first.status).toBe(200);
    expect(state.triggered).toHaveLength(1);

    // Same request again: the approvals row already exists, so the atomic insert loses.
    const second = await resume(routes);
    expect(second.status).toBe(409);
    expect(state.triggered).toHaveLength(1);
  });
});

describe('POST /profiles/:key/login-session', () => {
  it('releases the freshly created container when the ticket cannot be minted', async () => {
    const state = harness({ ticketThrows: true });
    const routes = createBrowserRoutes(state.deps);
    const response = await routes.api.request(
      new Request('http://127.0.0.1/profiles/github/login-session', { method: 'POST', body: '{}' }),
    );
    expect(response.status).toBe(500);
    expect(state.released).toContain('sess-new');
  });
});

describe('POST /sessions/:id/complete-login', () => {
  it('refuses to write a session\'s cookies over a different profile', async () => {
    // The session was opened for `profile-1`; the body names a profile that resolves to
    // `profile-other`. Writing here would silently overwrite another site's login state.
    const state = harness({
      sessionHandle: {
        sessionId: 'sess-1',
        workspaceId: WORKSPACE,
        ownerActorId: 'actor-1',
        profileId: 'profile-1',
        status: 'active',
      },
    });
    (state.deps.browserProfileStore as unknown as { getProfile: () => Promise<unknown> }).getProfile =
      async () => ({
        id: 'profile-other',
        profileKey: 'other',
        status: 'active',
        allowedDomains: ['other.example'],
        startUrl: 'https://other.example/login',
        stateVersion: 0,
      });
    const routes = createBrowserRoutes(state.deps);
    const response = await routes.api.request(
      new Request('http://127.0.0.1/sessions/sess-1/complete-login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ profileKey: 'other' }),
      }),
    );
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ code: 'profile_mismatch' });
  });

  it('rejects a device.* profileKey with 400 and persists nothing', async () => {
    const state = harness({});
    const routes = createBrowserRoutes(state.deps);
    const response = await routes.api.request(
      jsonRequest('/sessions/sess-1/complete-login', 'POST', {
        profileKey: 'device.douyin.com',
      }),
    );
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      code: 'device_trust_key_forbidden',
      error: '设备信任态不由网站账号接口管理，请在网络代理与反爬分区查看或清除',
    });
    expect(state.upsertedProfiles).toHaveLength(0);
    expect(state.savedStates).toHaveLength(0);
    expect(state.resumedLogins).toHaveLength(0);
    expect(state.released).toHaveLength(0);
  });
});

describe('GET /sessions/suspended — suspended-takeover queue (Issue #52 B-2)', () => {
  it('returns only the caller workspace/actor entries parked in awaiting_human_login', async () => {
    const state = harness({});
    const routes = createBrowserRoutes(state.deps);
    const response = await routes.api.request(
      new Request('http://127.0.0.1/sessions/suspended'),
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      sessions: Array<{ sessionId: string; status: string }>;
      count: number;
      maxConcurrency: number;
    };
    expect(body.count).toBe(1);
    expect(body.sessions.map((entry) => entry.sessionId)).toEqual(['sess-1']);
    expect(body.sessions[0]?.status).toBe('awaiting_human_login');
    expect(body.maxConcurrency).toBe(2);
  });
});

describe('POST /profiles validation', () => {
  it('rejects a profileKey outside [a-zA-Z0-9_-]', async () => {
    const state = harness({});
    const routes = createBrowserRoutes(state.deps);
    const response = await routes.api.request(
      new Request('http://127.0.0.1/profiles', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          profileKey: 'bad:key',
          displayName: 'x',
          startUrl: 'https://example.com',
          allowedDomains: ['example.com'],
        }),
      }),
    );
    expect(response.status).toBe(400);
  });

  it('rejects an empty allowedDomains list', async () => {
    const state = harness({});
    const routes = createBrowserRoutes(state.deps);
    const response = await routes.api.request(
      new Request('http://127.0.0.1/profiles', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          profileKey: 'ok',
          displayName: 'x',
          startUrl: 'https://example.com',
          allowedDomains: [],
        }),
      }),
    );
    expect(response.status).toBe(400);
  });

  it('rejects a startUrl that is not an absolute http(s) URL', async () => {
    const state = harness({});
    const routes = createBrowserRoutes(state.deps);
    const response = await routes.api.request(
      new Request('http://127.0.0.1/profiles', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          profileKey: 'ok',
          displayName: 'x',
          startUrl: 'javascript:alert(1)',
          allowedDomains: ['example.com'],
        }),
      }),
    );
    expect(response.status).toBe(400);
  });
});

describe('device.* keys are rejected by the website-account profile routes', () => {
  it('rejects GET/PUT/PATCH/DELETE on device.<domain> without touching the profile store', async () => {
    const state = harness({});
    const profileStore = state.deps.browserProfileStore as unknown as Record<
      string,
      (...args: unknown[]) => unknown
    >;
    const storeCalls: string[] = [];
    for (const method of [
      'getProfile',
      'upsertProfile',
      'saveEncryptedState',
      'markStatus',
      'deleteProfile',
    ]) {
      const original = profileStore[method]!;
      profileStore[method] = (...args: unknown[]) => {
        storeCalls.push(method);
        return original(...args);
      };
    }
    const routes = createBrowserRoutes(state.deps);
    const deviceKey = 'device.douyin.com';

    // A normal profile key still reads fine (the guard is device-prefix specific).
    const normal = await routes.api.request(
      new Request('http://127.0.0.1/profiles/github', { method: 'GET' }),
    );
    expect(normal.status).toBe(200);
    storeCalls.length = 0;

    const getRes = await routes.api.request(
      new Request(`http://127.0.0.1/profiles/${deviceKey}`, { method: 'GET' }),
    );
    expect(getRes.status).toBe(400);
    expect(await getRes.json()).toMatchObject({
      code: 'device_trust_key_forbidden',
      error: '设备信任态不由网站账号接口管理，请在网络代理与反爬分区查看或清除',
    });
    expect(storeCalls).toEqual([]);

    const putRes = await routes.api.request(
      new Request(`http://127.0.0.1/profiles/${deviceKey}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          displayName: 'x',
          startUrl: 'https://douyin.com',
          allowedDomains: ['douyin.com'],
        }),
      }),
    );
    expect(putRes.status).toBe(400);
    expect(await putRes.json()).toMatchObject({
      code: 'device_trust_key_forbidden',
      error: '设备信任态不由网站账号接口管理，请在网络代理与反爬分区查看或清除',
    });
    expect(storeCalls).toEqual([]);

    let patched = false;
    (state.deps as unknown as Record<string, unknown>).browserAccount = {
      updateMetadata: async () => {
        patched = true;
        throw new Error('should not be called');
      },
    };
    const patchRes = await routes.api.request(
      new Request(`http://127.0.0.1/profiles/${deviceKey}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ alias: 'x' }),
      }),
    );
    expect(patchRes.status).toBe(400);
    expect(await patchRes.json()).toMatchObject({ code: 'device_trust_key_forbidden' });
    expect(patched).toBe(false);
    expect(storeCalls).toEqual([]);

    const deleteRes = await routes.api.request(
      new Request(`http://127.0.0.1/profiles/${deviceKey}`, { method: 'DELETE' }),
    );
    expect(deleteRes.status).toBe(400);
    expect(await deleteRes.json()).toMatchObject({ code: 'device_trust_key_forbidden' });
    expect(storeCalls).toEqual([]);

    expect(state.upsertedProfiles).toHaveLength(0);
    expect(state.savedStates).toHaveLength(0);
    expect(state.markedStatuses).toHaveLength(0);
  });

  it('rejects POST /profiles with a device.<domain> key without persisting', async () => {
    const state = harness({});
    const routes = createBrowserRoutes(state.deps);
    const response = await routes.api.request(
      new Request('http://127.0.0.1/profiles', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          profileKey: 'device.douyin.com',
          displayName: 'x',
          startUrl: 'https://www.douyin.com',
          allowedDomains: ['douyin.com', '*.douyin.com'],
        }),
      }),
    );
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      code: 'device_trust_key_forbidden',
      error: '设备信任态不由网站账号接口管理，请在网络代理与反爬分区查看或清除',
    });
    expect(state.upsertedProfiles).toHaveLength(0);
    expect(state.savedStates).toHaveLength(0);
    expect(state.markedStatuses).toHaveLength(0);
  });
});

describe('Live View input privilege', () => {
  it('binds remote input only for an interactive ticket', () => {
    // A read-only ticket (minted with `interactive: false`) must be able to watch and nothing
    // else. The gate is the ticket claim, not the transport.
    const source = readFileSync(new URL('./browser-routes.ts', import.meta.url), 'utf8');
    expect(source).toContain('claims.interactive');
    expect(source).toContain('if (interactive) {');
    expect(source).toContain('consumeLiveViewTicket(');
    expect(source).toContain('sessionId,');
  });
});

describe('Live View WebSocket upgrade', () => {
  let server: Server | undefined;

  afterEach(async () => {
    if (server !== undefined) await new Promise<void>((resolve) => server?.close(() => resolve()));
    server = undefined;
  });

  it('drops a malformed percent-encoded path without taking the process down', async () => {
    const state = harness({});
    const routes = createBrowserRoutes(state.deps);
    server = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('alive');
    });
    routes.attachWebSocket(server);
    await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    const port = typeof address === 'object' && address !== null ? address.port : 0;

    const closed = await new Promise<boolean>((resolve) => {
      const socket = net.connect(port, '127.0.0.1');
      socket.on('error', () => resolve(true));
      socket.on('close', () => resolve(true));
      socket.on('connect', () => {
        socket.write(
          'GET /api/browser/sessions/%E0%A4%A/cast?ticket=x HTTP/1.1\r\n' +
            'Host: 127.0.0.1\r\n' +
            'Upgrade: websocket\r\n' +
            'Connection: Upgrade\r\n' +
            'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n' +
            'Sec-WebSocket-Version: 13\r\n\r\n',
        );
      });
      setTimeout(() => resolve(false), 3_000);
    });
    expect(closed).toBe(true);

    // The listener is still serving: the URIError did not reach the process.
    const response = await fetch(`http://127.0.0.1:${String(port)}/anything`);
    expect(await response.text()).toBe('alive');
  });

  /**
   * Stand up a real WebSocket upgrade, drive the bridge to its first `Page.startScreencast`,
   * then release the session and capture the client-side close frame. Covers both the
   * interactive `liveSockets` branch and the read-only `readonlyHubs` branch.
   */
  async function closeCodeOnSessionRelease(
    interactive: boolean,
  ): Promise<{ code: number; reason: string }> {
    let releasedCallbacks: Array<(sessionId: string) => void> = [];
    const fakeSession = {
      send: async (method: string) => {
        // The socket is registered right after `bridge.start()` resolves; firing the release on
        // a 0ms timer lands after that microtask, so no polling/latency race or leaked interval.
        if (method === 'Page.startScreencast') {
          setTimeout(() => {
            for (const callback of releasedCallbacks) callback('sess-1');
          }, 0);
        }
      },
      on: () => undefined,
      detach: async () => undefined,
    };
    const fakeContext = {
      newCDPSession: async () => fakeSession,
      on: () => undefined,
      off: () => undefined,
      close: () => undefined,
    };
    const state = harness({
      interactive,
      liveViewBridge: { page: { id: 'p1' }, context: fakeContext },
    });
    releasedCallbacks = state.sessionReleasedCallbacks;
    const routes = createBrowserRoutes(state.deps);
    server = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('alive');
    });
    routes.attachWebSocket(server);
    await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    const port = typeof address === 'object' && address !== null ? address.port : 0;

    return await new Promise<{ code: number; reason: string }>((resolve, reject) => {
      const client = new WebSocket(
        `ws://127.0.0.1:${String(port)}/api/browser/sessions/sess-1/cast?ticket=tkt`,
      );
      const timer = setTimeout(() => {
        client.terminate();
        reject(new Error('socket did not close'));
      }, 3_000);
      client.on('error', (error) => {
        clearTimeout(timer);
        client.terminate();
        reject(error);
      });
      client.on('close', (code, reason) => {
        clearTimeout(timer);
        resolve({ code, reason: reason.toString() });
      });
    });
  }

  it('interactive: closes the viewer socket with code 1000 when the session is released', async () => {
    const close = await closeCodeOnSessionRelease(true);
    expect(close.code).toBe(1000);
    expect(close.reason).toBe('session released');
  });

  it('read-only: closes the viewer socket with code 1000 when the session is released', async () => {
    // Default Live Watch is read-only, which runs through the shared `readonlyHubs` branch.
    const close = await closeCodeOnSessionRelease(false);
    expect(close.code).toBe(1000);
    expect(close.reason).toBe('session released');
  });
});

async function abortCheckpoint(
  routes: ReturnType<typeof createBrowserRoutes>,
  body: Record<string, unknown> = { attempt: 1 },
): Promise<Response> {
  return routes.api.request(
    new Request('http://127.0.0.1/checkpoints/run-1/step-1/abort', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
  );
}

describe('POST /checkpoints/:runId/:nodeId/abort', () => {
  it('refuses another workspace', async () => {
    const state = harness({
      runWorkspaceId: 'ws-other',
      events: [checkpoint('run-1', 'step-1')],
    });
    const response = await abortCheckpoint(createBrowserRoutes(state.deps));
    expect(response.status).toBe(403);
    expect(state.browserReleased).toHaveLength(0);
  });

  it('refuses when there is no pending browser-login checkpoint', async () => {
    const state = harness({ events: [] });
    const response = await abortCheckpoint(createBrowserRoutes(state.deps));
    expect(response.status).toBe(409);
  });

  it('releases the session, aborts the job and clears the checkpoint', async () => {
    // Path A: the session is still waiting (not suspended).
    const state = harness({ events: [checkpoint('run-1', 'step-1', false)] });
    const response = await abortCheckpoint(createBrowserRoutes(state.deps));
    expect(response.status).toBe(200);
    expect(state.browserReleased).toEqual(['login_aborted_by_operator']);
    // Issue #52 P1-6a: a failure frame is captured before the session is released.
    expect(state.stepShots).toEqual([
      { runId: 'run-1', nodeId: 'step-1', attempt: 1, status: 'aborted' },
    ]);
    expect(state.abortedJobs).toEqual(['job-1']);
    // The login-abort path clears the active-job marker too (Issue #25 P1 #6).
    expect(state.clearedActiveJobs).toEqual([{ runId: 'run-1', nodeId: 'step-1' }]);
    // A terminal event is what clears the step card.
    expect(state.published.some((event) => event.kind === 'node_aborted')).toBe(true);
  });

  it('clears a suspended checkpoint without a live session', async () => {
    // Path B: already suspended.
    const state = harness({ events: [checkpoint('run-1', 'step-1', true)] });
    const response = await abortCheckpoint(createBrowserRoutes(state.deps));
    expect(response.status).toBe(200);
    expect(state.published.some((event) => event.kind === 'node_aborted')).toBe(true);
  });
});

describe('POST /checkpoints/:runId/:nodeId/abort — atomic gate and stale-seq guard (F-02)', () => {
  it('does not kill the container when the checkpoint was already decided', async () => {
    // Another writer (a concurrent resume) won the approvals insert; this late abort must
    // get 409 and leave the live session untouched.
    const state = harness({ events: [checkpoint('run-1', 'step-1', false)], insertWins: 0 });
    const response = await abortCheckpoint(createBrowserRoutes(state.deps));
    expect(response.status).toBe(409);
    expect(state.browserReleased).toHaveLength(0);
    expect(state.abortedJobs).toHaveLength(0);
    expect(state.published.some((event) => event.kind === 'node_aborted')).toBe(false);
  });

  it('refuses to abort a step that already reached a terminal event', async () => {
    const terminal = {
      runId: 'run-1',
      nodeId: 'step-1',
      attempt: 1,
      seq: 2,
      ts: 2,
      kind: 'node_failed',
      payload: { error: 'boom' },
    } as unknown as CanvasStreamEvent;
    const state = harness({ events: [checkpoint('run-1', 'step-1', false), terminal] });
    const response = await abortCheckpoint(createBrowserRoutes(state.deps));
    expect(response.status).toBe(409);
    expect(state.browserReleased).toHaveLength(0);
    expect(state.abortedJobs).toHaveLength(0);
  });

  it('refuses a late abort after Path A produced its artifact_ready event (R2-03)', async () => {
    // The interpreter emits `artifact_ready` against the artifact node the step produced,
    // not against the step node itself. A late abort after the login resumed must see that
    // downstream artifact as terminal: 409, no extra `node_aborted`, no container release.
    const artifactReady = {
      runId: 'run-1',
      nodeId: 'art-1',
      attempt: 1,
      seq: 2,
      ts: 2,
      kind: 'artifact_ready',
      payload: { artifactId: 'a-1' },
    } as unknown as CanvasStreamEvent;
    const state = harness({
      graph: graphWithProducedArtifact(),
      events: [checkpoint('run-1', 'step-1', false), artifactReady],
    });
    const response = await abortCheckpoint(createBrowserRoutes(state.deps));
    expect(response.status).toBe(409);
    expect(state.browserReleased).toHaveLength(0);
    expect(state.abortedJobs).toHaveLength(0);
    expect(state.published.some((event) => event.kind === 'node_aborted')).toBe(false);
  });

  it('publishes node_aborted at the latest max(seq) + 1, not the stale snapshot', async () => {
    const events: CanvasStreamEvent[] = [checkpoint('run-1', 'step-1', false)];
    const state = harness({ events });
    // While the session is being released the tool wakes and publishes a checkpoint at seq 2.
    const gateway = state.deps.browserGateway as {
      releaseJobSession(...args: unknown[]): Promise<boolean>;
    };
    const release = gateway.releaseJobSession.bind(gateway);
    gateway.releaseJobSession = async (...args: unknown[]) => {
      events.push({
        runId: 'run-1',
        nodeId: 'step-1',
        attempt: 1,
        seq: 2,
        ts: 2,
        kind: 'checkpoint_waiting',
        payload: {
          checkpointKind: 'browser_login',
          browserSessionId: 'sess-1',
          suspended: true,
        },
      } as CanvasStreamEvent);
      return release(...args);
    };

    const response = await abortCheckpoint(createBrowserRoutes(state.deps));
    expect(response.status).toBe(200);
    const aborted = state.published.find((event) => event.kind === 'node_aborted');
    expect(aborted?.seq).toBe(3);
  });
});

describe('POST /profiles/:key/login-session has no fake deadline (Issue #30 rework P1-1)', () => {
  it('does not hard-cap the settings login session or return a 600s countdown expiresAt', async () => {
    // The old 900s max-duration / 600s idle timeout made the UI show a countdown that
    // eventually blocked a human login the backend had already stopped reclaiming.
    const state = harness({});
    const routes = createBrowserRoutes(state.deps);
    const response = await routes.api.request(
      new Request('http://127.0.0.1/profiles/github/login-session', { method: 'POST', body: '{}' }),
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body.sessionId).toBe('sess-new');
    expect(body.expiresAt).toBeUndefined();
    expect('expiresAt' in body).toBe(false);
    // Provider still receives a horizon, but it is the provider-neutral no-cap value rather
    // than the old 900s / 600s hard stop.
    expect(state.createdSessions).toHaveLength(1);
    expect(state.createdSessions[0]?.maxDurationSec).toBeGreaterThanOrEqual(31_536_000);
    expect(state.createdSessions[0]?.idleTimeoutSec).toBeGreaterThanOrEqual(31_536_000);
  });
});

/** A checkpoint event of any browser kind, for the unified-decision and kind-aware routes. */
function checkpointOfKind(
  kind: 'browser_login' | 'local_network_access' | 'sensitive_action',
  suspended = false,
  payload: Record<string, unknown> = {},
): CanvasStreamEvent {
  return {
    runId: 'run-1',
    nodeId: 'step-1',
    attempt: 1,
    seq: 1,
    ts: 1,
    kind: 'checkpoint_waiting',
    payload: { checkpointKind: kind, browserSessionId: 'sess-1', suspended, ...payload },
  } as CanvasStreamEvent;
}

function anonymousSession(): Record<string, unknown> {
  return {
    sessionId: 'sess-1',
    workspaceId: WORKSPACE,
    ownerActorId: 'actor-1',
    status: 'active',
  };
}

function jsonRequest(path: string, method: string, body: unknown): Request {
  return new Request(`http://127.0.0.1${path}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

describe('POST /sessions/:id/complete-login — implicit site session', () => {
  it('upserts auto.<domain>, saves the encrypted state and resumes in place when no profileKey is given', async () => {
    const state = harness({
      sessionHandle: anonymousSession(),
      currentUrl: 'https://www.douyin.com/user/abc',
    });
    const routes = createBrowserRoutes(state.deps);
    const response = await routes.api.request(
      jsonRequest('/sessions/sess-1/complete-login', 'POST', {}),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      status: 'active',
      resumed: true,
      profileKey: 'auto.douyin.com',
    });
    expect(state.upsertedProfiles).toHaveLength(1);
    expect(state.upsertedProfiles[0]).toMatchObject({
      profileKey: 'auto.douyin.com',
      displayName: 'douyin.com',
      startUrl: 'https://www.douyin.com/user/abc',
      allowedDomains: ['douyin.com', '*.douyin.com'],
    });
    expect(state.savedStates).toHaveLength(1);
    expect(state.savedStates[0]).toMatchObject({
      profileKey: 'auto.douyin.com',
      expectedVersion: 0,
    });
    expect(state.resumedLogins).toEqual(['sess-1']);
    // The waiting tool call was resumed, so the container must not be released.
    expect(state.released).toHaveLength(0);
  });

  it('does not persist a site session for a localhost page but still resumes the login', async () => {
    const state = harness({
      sessionHandle: anonymousSession(),
      currentUrl: 'http://localhost:3000/dashboard',
    });
    const routes = createBrowserRoutes(state.deps);
    const response = await routes.api.request(
      jsonRequest('/sessions/sess-1/complete-login', 'POST', {}),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ status: 'active', resumed: true });
    expect(state.upsertedProfiles).toHaveLength(0);
    expect(state.savedStates).toHaveLength(0);
    expect(state.resumedLogins).toEqual(['sess-1']);
  });

  it('releases the session when there is no waiting login (settings pre-login)', async () => {
    const state = harness({
      sessionHandle: { ...anonymousSession(), mode: 'human_login' },
      currentUrl: 'https://www.douyin.com/user/abc',
      interruptionResolved: false,
    });
    const routes = createBrowserRoutes(state.deps);
    const response = await routes.api.request(
      jsonRequest('/sessions/sess-1/complete-login', 'POST', {}),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ resumed: false });
    expect(state.released).toEqual(['sess-1']);
  });
});

describe('POST /sessions/:id/interruption-decision', () => {
  it('browser_login rejects a device.* profileKey with 400 and persists nothing', async () => {
    const state = harness({
      sessionHandle: anonymousSession(),
      currentUrl: 'https://www.douyin.com/user/abc',
      pendingLoginCheckpointIds: ['cp-1'],
    });
    const routes = createBrowserRoutes(state.deps);
    const response = await routes.api.request(
      jsonRequest('/sessions/sess-1/interruption-decision', 'POST', {
        checkpointId: 'cp-1',
        checkpointKind: 'browser_login',
        decision: 'login_completed',
        profileKey: 'device.douyin.com',
      }),
    );
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      code: 'device_trust_key_forbidden',
      error: '设备信任态不由网站账号接口管理，请在网络代理与反爬分区查看或清除',
    });
    expect(state.upsertedProfiles).toHaveLength(0);
    expect(state.savedStates).toHaveLength(0);
    expect(state.resolvedInterruptions).toHaveLength(0);
    expect(state.resumedClocks).toHaveLength(0);
  });

  it('browser_login + login_completed saves the implicit site session and resolves the waiting login', async () => {
    const state = harness({
      sessionHandle: anonymousSession(),
      currentUrl: 'https://www.github.com/settings',
      pendingLoginCheckpointIds: ['cp-1'],
    });
    const routes = createBrowserRoutes(state.deps);
    const response = await routes.api.request(
      jsonRequest('/sessions/sess-1/interruption-decision', 'POST', {
        checkpointId: 'cp-1',
        checkpointKind: 'browser_login',
        decision: 'login_completed',
      }),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      status: 'active',
      resumed: true,
      resolved: true,
      profileKey: 'auto.github.com',
    });
    expect(state.upsertedProfiles[0]).toMatchObject({
      profileKey: 'auto.github.com',
      displayName: 'github.com',
      allowedDomains: ['github.com', '*.github.com'],
    });
    expect(state.savedStates).toHaveLength(1);
    expect(state.resolvedInterruptions).toEqual([
      { sessionId: 'sess-1', selector: 'cp-1', outcome: 'resumed' },
    ]);
    expect(state.released).toHaveLength(0);
    // Answering the pause resumes the step's active wall-clock.
    expect(state.resumedClocks).toContainEqual({ runId: 'run-1', nodeId: 'step-1', attempt: 1 });
  });

  it('local_network_access allow_once resolves the parked navigation with allow_once', async () => {
    const state = harness({});
    const routes = createBrowserRoutes(state.deps);
    const response = await routes.api.request(
      jsonRequest('/sessions/sess-1/interruption-decision', 'POST', {
        checkpointId: 'cp-local',
        checkpointKind: 'local_network_access',
        decision: 'allow_once',
      }),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true, decision: 'allow_once' });
    expect(state.resolvedInterruptions).toEqual([
      { sessionId: 'sess-1', selector: 'cp-local', outcome: 'allow_once' },
    ]);
  });

  it('local_network_access allow_once with remember=true resolves as allow_remember', async () => {
    const state = harness({});
    const routes = createBrowserRoutes(state.deps);
    const response = await routes.api.request(
      jsonRequest('/sessions/sess-1/interruption-decision', 'POST', {
        checkpointId: 'cp-local',
        checkpointKind: 'local_network_access',
        decision: 'allow_once',
        remember: true,
      }),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ decision: 'allow_remember' });
    expect(state.resolvedInterruptions).toEqual([
      { sessionId: 'sess-1', selector: 'cp-local', outcome: 'allow_remember' },
    ]);
  });

  it('local_network_access allow_remember resolves as allow_remember and deny as deny', async () => {
    const allowState = harness({});
    const allowRoutes = createBrowserRoutes(allowState.deps);
    const allowResponse = await allowRoutes.api.request(
      jsonRequest('/sessions/sess-1/interruption-decision', 'POST', {
        checkpointId: 'cp-local',
        checkpointKind: 'local_network_access',
        decision: 'allow_remember',
      }),
    );
    expect(allowResponse.status).toBe(200);
    expect(allowState.resolvedInterruptions[0]?.outcome).toBe('allow_remember');

    const denyState = harness({});
    const denyRoutes = createBrowserRoutes(denyState.deps);
    const denyResponse = await denyRoutes.api.request(
      jsonRequest('/sessions/sess-1/interruption-decision', 'POST', {
        checkpointId: 'cp-local',
        checkpointKind: 'local_network_access',
        decision: 'deny',
      }),
    );
    expect(denyResponse.status).toBe(200);
    expect(denyState.resolvedInterruptions[0]?.outcome).toBe('deny');
  });

  it('local_network_access rejects an unknown decision with 400', async () => {
    const state = harness({});
    const routes = createBrowserRoutes(state.deps);
    const response = await routes.api.request(
      jsonRequest('/sessions/sess-1/interruption-decision', 'POST', {
        checkpointKind: 'local_network_access',
        decision: 'approve',
      }),
    );
    expect(response.status).toBe(400);
    expect(state.resolvedInterruptions).toHaveLength(0);
  });

  it('sensitive_action approves and cancels the parked tool call', async () => {
    const approveState = harness({});
    const approveRoutes = createBrowserRoutes(approveState.deps);
    const approveResponse = await approveRoutes.api.request(
      jsonRequest('/sessions/sess-1/interruption-decision', 'POST', {
        checkpointId: 'cp-sensitive',
        checkpointKind: 'sensitive_action',
        decision: 'approve',
      }),
    );
    expect(approveResponse.status).toBe(200);
    expect(approveState.resolvedInterruptions).toEqual([
      { sessionId: 'sess-1', selector: 'cp-sensitive', outcome: 'approve' },
    ]);

    const cancelState = harness({});
    const cancelRoutes = createBrowserRoutes(cancelState.deps);
    const cancelResponse = await cancelRoutes.api.request(
      jsonRequest('/sessions/sess-1/interruption-decision', 'POST', {
        checkpointId: 'cp-sensitive',
        checkpointKind: 'sensitive_action',
        decision: 'cancel',
      }),
    );
    expect(cancelResponse.status).toBe(200);
    expect(cancelState.resolvedInterruptions[0]?.outcome).toBe('cancel');
  });

  it('returns 409 when no interruption is pending for the session', async () => {
    const state = harness({ interruptionResolved: false });
    const routes = createBrowserRoutes(state.deps);
    const response = await routes.api.request(
      jsonRequest('/sessions/sess-1/interruption-decision', 'POST', {
        checkpointKind: 'sensitive_action',
        decision: 'approve',
      }),
    );
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: 'no_pending_interruption' });
  });

  it('returns 409 for an unmatched browser_login checkpointId without releasing the container', async () => {
    const state = harness({
      sessionHandle: anonymousSession(),
      currentUrl: 'https://www.douyin.com/user/1',
      interruptionResolved: false,
    });
    const routes = createBrowserRoutes(state.deps);
    const response = await routes.api.request(
      jsonRequest('/sessions/sess-1/interruption-decision', 'POST', {
        checkpointId: 'stale-id',
        checkpointKind: 'browser_login',
        decision: 'login_completed',
      }),
    );
    expect(response.status).toBe(409);
    expect(state.released).toHaveLength(0);
  });

  it('refuses a session that belongs to another owner', async () => {
    const state = harness({
      sessionHandle: {
        sessionId: 'sess-1',
        workspaceId: WORKSPACE,
        ownerActorId: 'someone-else',
        status: 'active',
      },
    });
    const routes = createBrowserRoutes(state.deps);
    const response = await routes.api.request(
      jsonRequest('/sessions/sess-1/interruption-decision', 'POST', {
        checkpointKind: 'sensitive_action',
        decision: 'approve',
      }),
    );
    expect(response.status).toBe(403);
    expect(state.resolvedInterruptions).toHaveLength(0);
  });

  it('rejects an unknown checkpointKind', async () => {
    const state = harness({});
    const routes = createBrowserRoutes(state.deps);
    const response = await routes.api.request(
      jsonRequest('/sessions/sess-1/interruption-decision', 'POST', {
        checkpointKind: 'artifact_approval',
        decision: 'approve',
      }),
    );
    expect(response.status).toBe(400);
  });
});

describe('POST /sessions/:id/trust-now — device trust persistence (Issue #57 M5 / R3 P1-9)', () => {
  async function trustNow(
    routes: ReturnType<typeof createBrowserRoutes>,
    body: Record<string, unknown> = {},
  ): Promise<Response> {
    return routes.api.request(jsonRequest('/sessions/sess-1/trust-now', 'POST', body));
  }

  it('writes device.<domain> and reports trustSaved:true, then resumes the parked challenge', async () => {
    const state = harness({
      currentUrl: 'https://www.douyin.com/user/1',
      proxyRules: [
        { pattern: 'douyin.com', trustCookieDomains: ['bytedance.com', '*.bytedance.com'] },
      ],
    });
    const response = await trustNow(createBrowserRoutes(state.deps));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      ok: true,
      resolved: true,
      decision: 'challenge_solved_trust',
      trustSaved: true,
      profileKey: 'device.douyin.com',
    });
    expect(state.savedStates).toHaveLength(1);
    expect(state.savedStates[0]).toMatchObject({
      profileKey: 'device.douyin.com',
      expectedVersion: 0,
    });
    expect(state.upsertedProfiles[0]).toMatchObject({
      profileKey: 'device.douyin.com',
      displayName: 'douyin.com',
      allowedDomains: ['douyin.com', '*.douyin.com'],
    });
    // P2-4: the associated-domain allowlist comes from the same matchesProxyDomainPattern engine.
    expect(state.exportStateCalls[0]?.options).toMatchObject({
      allowedDomains: ['douyin.com', '*.douyin.com'],
      trustCookieDomains: ['bytedance.com', '*.bytedance.com'],
    });
    expect(state.resolvedInterruptions).toEqual([
      { sessionId: 'sess-1', selector: 'challenge', outcome: 'challenge_solved_trust' },
    ]);
    expect(state.resumedClocks).toContainEqual({ runId: 'run-1', nodeId: 'step-1', attempt: 1 });
  });

  it('matches a wildcard rule with the core matcher (bare apex host is not a *. match)', async () => {
    // P2-4: guards against a second hand-rolled matcher drifting from selectEgress/preflight.
    const sub = harness({
      currentUrl: 'https://www.douyin.com/user/1',
      proxyRules: [{ pattern: '*.douyin.com', trustCookieDomains: ['sub.test'] }],
    });
    await trustNow(createBrowserRoutes(sub.deps));
    expect(sub.exportStateCalls[0]?.options?.['trustCookieDomains']).toEqual(['sub.test']);

    const apex = harness({
      currentUrl: 'https://douyin.com/user/1',
      proxyRules: [{ pattern: '*.douyin.com', trustCookieDomains: ['sub.test'] }],
    });
    await trustNow(createBrowserRoutes(apex.deps));
    expect(apex.exportStateCalls[0]?.options?.['trustCookieDomains']).toBeUndefined();
  });

  it('rejects a non-web, empty or local page with 400 and leaves the challenge parked', async () => {
    for (const currentUrl of [null, '', 'ftp://example.com/x', 'http://localhost:3000/x']) {
      const state = harness({ currentUrl });
      const response = await trustNow(createBrowserRoutes(state.deps));
      expect(response.status, `currentUrl=${String(currentUrl)}`).toBe(400);
      expect(state.savedStates).toHaveLength(0);
      expect(state.resolvedInterruptions).toHaveLength(0);
    }
  });

  it('never overwrites an account profile or a site session with the device key', async () => {
    const state = harness({
      currentUrl: 'https://www.github.com/settings',
      profiles: { 'profile.github': { profileKey: 'profile.github', stateVersion: 9 } },
    });
    const response = await trustNow(createBrowserRoutes(state.deps));
    expect(response.status).toBe(200);
    expect(state.savedStates.every((row) => String(row.profileKey).startsWith('device.'))).toBe(
      true,
    );
    expect(state.savedStates[0]).toMatchObject({ profileKey: 'device.github.com' });
    expect(
      state.upsertedProfiles.every((row) => String(row.profileKey).startsWith('device.')),
    ).toBe(true);
    // The account row itself is never touched by a device-trust save.
    expect(state.savedStates.some((row) => row.profileKey === 'profile.github')).toBe(false);
  });
});

describe('POST /sessions/:id/interruption-decision — challenge decisions (Issue #57 M5 / R3 P1-9)', () => {
  async function decide(
    routes: ReturnType<typeof createBrowserRoutes>,
    body: Record<string, unknown>,
  ): Promise<Response> {
    return routes.api.request(jsonRequest('/sessions/sess-1/interruption-decision', 'POST', body));
  }

  it('challenge_solved_once resumes without persisting device trust', async () => {
    const state = harness({});
    const response = await decide(createBrowserRoutes(state.deps), {
      checkpointId: 'cp-1',
      checkpointKind: 'challenge',
      decision: 'challenge_solved_once',
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      ok: true,
      resolved: true,
      decision: 'challenge_solved_once',
      trustSaved: false,
    });
    expect(state.savedStates).toHaveLength(0);
    expect(state.upsertedProfiles).toHaveLength(0);
    expect(state.resolvedInterruptions).toEqual([
      { sessionId: 'sess-1', selector: 'cp-1', outcome: 'challenge_solved_once' },
    ]);
    expect(state.resumedClocks).toContainEqual({ runId: 'run-1', nodeId: 'step-1', attempt: 1 });
  });

  it('challenge_solved_trust persists device.<domain> first and reports trustSaved:true', async () => {
    const state = harness({ currentUrl: 'https://www.douyin.com/user/1' });
    const response = await decide(createBrowserRoutes(state.deps), {
      checkpointId: 'cp-1',
      checkpointKind: 'challenge',
      decision: 'challenge_solved_trust',
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      ok: true,
      resolved: true,
      decision: 'challenge_solved_trust',
      trustSaved: true,
      profileKey: 'device.douyin.com',
    });
    expect(state.savedStates[0]).toMatchObject({ profileKey: 'device.douyin.com' });
    expect(state.resolvedInterruptions[0]?.outcome).toBe('challenge_solved_trust');
    expect(state.resumedClocks).toContainEqual({ runId: 'run-1', nodeId: 'step-1', attempt: 1 });
  });

  it('challenge_solved_trust still resumes but reports trustSaved:false when the page is unusable', async () => {
    const state = harness({ currentUrl: null });
    const response = await decide(createBrowserRoutes(state.deps), {
      checkpointKind: 'challenge',
      decision: 'challenge_solved_trust',
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ resolved: true, trustSaved: false });
    expect(state.savedStates).toHaveLength(0);
    expect(state.resumedClocks).toContainEqual({ runId: 'run-1', nodeId: 'step-1', attempt: 1 });
  });

  it('stopped resumes the step clock too (P1-9 regression)', async () => {
    const state = harness({});
    const response = await decide(createBrowserRoutes(state.deps), {
      checkpointId: 'cp-1',
      checkpointKind: 'challenge',
      decision: 'stopped',
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ decision: 'stopped' });
    expect(state.resolvedInterruptions).toEqual([
      { sessionId: 'sess-1', selector: 'cp-1', outcome: 'stopped' },
    ]);
    expect(state.savedStates).toHaveLength(0);
    // Before the fix this branch returned without resuming, leaving the run's clock paused.
    expect(state.resumedClocks).toContainEqual({ runId: 'run-1', nodeId: 'step-1', attempt: 1 });
  });

  it('rejects an unknown challenge decision with a Chinese 400', async () => {
    const state = harness({});
    const response = await decide(createBrowserRoutes(state.deps), {
      checkpointKind: 'challenge',
      decision: 'accept',
    });
    expect(response.status).toBe(400);
    expect(((await response.json()) as { error: string }).error).toContain(
      'challenge_solved_once',
    );
    expect(state.resolvedInterruptions).toHaveLength(0);
  });
});

describe('abort — device-trust export boundary (Issue #57 M5 / R3 P0-5 skeleton)', () => {
  it('delegates the abort release to releaseJobSession and writes no device-trust row itself', async () => {
    // Skeleton only: the device-trust export on release lives in the gateway's
    // exportDeviceTrustOnRelease (suppress rules pending M5-B-2). The route-side contract
    // asserted here is that the abort delegates to releaseJobSession and never persists a
    // `device.*` profile on its own.
    const state = harness({
      events: [checkpoint('run-1', 'step-1', false)],
      currentUrl: 'https://www.douyin.com/user/1',
    });
    const response = await abortCheckpoint(createBrowserRoutes(state.deps));
    expect(response.status).toBe(200);
    expect(state.browserReleased).toEqual(['login_aborted_by_operator']);
    expect(
      state.savedStates.filter((row) => String(row.profileKey).startsWith('device.')),
    ).toHaveLength(0);
  });
});

describe('kind-aware resume and abort routes', () => {
  it('refuses to re-run a suspended local_network_access checkpoint', async () => {
    const state = harness({ events: [checkpointOfKind('local_network_access', true)] });
    const response = await resume(createBrowserRoutes(state.deps));
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: 'not_resumable' });
    expect(state.triggered).toHaveLength(0);
  });

  it('refuses to re-run a suspended sensitive_action checkpoint', async () => {
    const state = harness({ events: [checkpointOfKind('sensitive_action', true)] });
    const response = await resume(createBrowserRoutes(state.deps));
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: 'not_resumable' });
    expect(state.triggered).toHaveLength(0);
  });

  it('aborts and releases the session for a local_network_access checkpoint', async () => {
    const state = harness({
      events: [checkpointOfKind('local_network_access', false, { origin: 'http://localhost:3000' })],
    });
    const response = await abortCheckpoint(createBrowserRoutes(state.deps));
    expect(response.status).toBe(200);
    expect(state.browserReleased).toEqual(['login_aborted_by_operator']);
    expect(state.abortedJobs).toEqual(['job-1']);
    expect(state.published.some((event) => event.kind === 'node_aborted')).toBe(true);
  });
});

describe('POST /profiles/:key/revoke', () => {
  it('marks the profile revoked and returns the updated row', async () => {
    const state = harness({});
    const routes = createBrowserRoutes(state.deps);
    const response = await routes.api.request(
      new Request('http://127.0.0.1/profiles/github/revoke', { method: 'POST', body: '{}' }),
    );
    expect(response.status).toBe(200);
    expect(state.markedStatuses).toEqual([{ profileKey: 'github', status: 'revoked' }]);
    expect(await response.json()).toMatchObject({ ok: true, profile: { status: 'revoked' } });
  });

  it('returns 404 for a profile that does not exist', async () => {
    const state = harness({});
    (state.deps.browserProfileStore as unknown as { getProfile: () => Promise<null> }).getProfile =
      async () => null;
    const routes = createBrowserRoutes(state.deps);
    const response = await routes.api.request(
      new Request('http://127.0.0.1/profiles/missing/revoke', { method: 'POST', body: '{}' }),
    );
    expect(response.status).toBe(404);
    expect(state.markedStatuses).toHaveLength(0);
  });
});

describe('profileKey pattern accepts implicit site keys', () => {
  it('accepts an auto.<domain> profileKey', async () => {
    const state = harness({});
    const routes = createBrowserRoutes(state.deps);
    const response = await routes.api.request(
      jsonRequest('/profiles', 'POST', {
        profileKey: 'auto.douyin.com',
        displayName: 'douyin.com',
        startUrl: 'https://www.douyin.com/',
        allowedDomains: ['douyin.com', '*.douyin.com'],
      }),
    );
    expect(response.status).toBe(200);
  });
});

describe('local-access-grants API', () => {
  it('POST normalizes the origin, GET lists it and DELETE removes it', async () => {
    const state = harness({});
    const routes = createBrowserRoutes(state.deps);
    const created = await routes.api.request(
      jsonRequest('/local-access-grants', 'POST', { origin: 'http://LOCALHOST:80/' }),
    );
    expect(created.status).toBe(200);
    expect(await created.json()).toMatchObject({ grant: { origin: 'http://localhost' } });

    const listed = await routes.api.request(new Request('http://127.0.0.1/local-access-grants'));
    const listBody = (await listed.json()) as { grants: Array<{ origin: string }> };
    expect(listBody.grants.map((grant) => grant.origin)).toEqual(['http://localhost']);

    const deleted = await routes.api.request(
      new Request(
        `http://127.0.0.1/local-access-grants?origin=${encodeURIComponent('http://localhost:80')}`,
        { method: 'DELETE' },
      ),
    );
    expect(deleted.status).toBe(200);
    const after = await routes.api.request(new Request('http://127.0.0.1/local-access-grants'));
    expect(((await after.json()) as { grants: unknown[] }).grants).toEqual([]);
  });

  it('accepts DELETE with a JSON body origin', async () => {
    const state = harness({});
    const routes = createBrowserRoutes(state.deps);
    await routes.api.request(
      jsonRequest('/local-access-grants', 'POST', { origin: 'http://192.168.1.10:8080' }),
    );
    const deleted = await routes.api.request(
      jsonRequest('/local-access-grants', 'DELETE', { origin: 'http://192.168.1.10:8080' }),
    );
    expect(deleted.status).toBe(200);
    const listed = await routes.api.request(new Request('http://127.0.0.1/local-access-grants'));
    expect(((await listed.json()) as { grants: unknown[] }).grants).toEqual([]);
  });

  it('rejects a non-http(s) origin with 400', async () => {
    const state = harness({});
    const routes = createBrowserRoutes(state.deps);
    const response = await routes.api.request(
      jsonRequest('/local-access-grants', 'POST', { origin: 'file:///etc/passwd' }),
    );
    expect(response.status).toBe(400);
    const listed = await routes.api.request(new Request('http://127.0.0.1/local-access-grants'));
    expect(((await listed.json()) as { grants: unknown[] }).grants).toEqual([]);
  });

  it('rejects hard-blocked and public origins (only local_private is grantable)', async () => {
    const state = harness({});
    const routes = createBrowserRoutes(state.deps);
    const rejected = [
      'http://169.254.169.254',
      'https://example.com',
      'http://localhost:3099',
      'http://localhost:3000',
      'http://metadata.google.internal',
    ];
    for (const origin of rejected) {
      const response = await routes.api.request(
        jsonRequest('/local-access-grants', 'POST', { origin }),
      );
      expect(response.status, origin).toBe(400);
      expect(await response.json()).toMatchObject({ code: 'not_local_private' });
    }
    const listed = await routes.api.request(new Request('http://127.0.0.1/local-access-grants'));
    expect(((await listed.json()) as { grants: unknown[] }).grants).toEqual([]);
  });

  it('isolates grants between workspace/owner identities', async () => {
    const state = harness({});
    const routes = createBrowserRoutes(state.deps);
    await routes.api.request(
      jsonRequest('/local-access-grants', 'POST', { origin: 'http://localhost:8080' }),
    );

    const auth = state.deps.auth as unknown as {
      verifyRequest: () => Promise<{ actorId: string; workspaceId: string; role?: string }>;
    };
    const original = auth.verifyRequest;
    auth.verifyRequest = async () => ({ actorId: 'actor-2', workspaceId: 'ws-2', role: 'owner' });

    const otherListed = await routes.api.request(new Request('http://127.0.0.1/local-access-grants'));
    expect(((await otherListed.json()) as { grants: unknown[] }).grants).toEqual([]);

    // Same origin, different owner: a separate grant row, not a cross-tenant read.
    await routes.api.request(
      jsonRequest('/local-access-grants', 'POST', { origin: 'http://localhost:8080' }),
    );
    const otherAfter = await routes.api.request(new Request('http://127.0.0.1/local-access-grants'));
    expect(((await otherAfter.json()) as { grants: unknown[] }).grants).toHaveLength(1);

    auth.verifyRequest = original;
    const mine = await routes.api.request(new Request('http://127.0.0.1/local-access-grants'));
    expect(((await mine.json()) as { grants: unknown[] }).grants).toHaveLength(1);
  });

  it('requires authentication', async () => {
    const state = harness({});
    const auth = state.deps.auth as unknown as {
      verifyRequest: () => Promise<null>;
    };
    auth.verifyRequest = async () => null;
    const routes = createBrowserRoutes(state.deps);
    const response = await routes.api.request(new Request('http://127.0.0.1/local-access-grants'));
    expect(response.status).toBe(401);
  });
});

describe('browser route human + tenant gates (R2-P1-1)', () => {
  function asRole(state: RouteHarness, identity: { actorId?: string; workspaceId?: string; role: string }): void {
    const auth = state.deps.auth as unknown as {
      verifyRequest: () => Promise<{ actorId: string; workspaceId: string; role: string }>;
    };
    auth.verifyRequest = async () => ({
      actorId: identity.actorId ?? 'actor-1',
      workspaceId: identity.workspaceId ?? WORKSPACE,
      role: identity.role,
    });
  }
  function stubAccount(state: RouteHarness): void {
    (state.deps as unknown as Record<string, unknown>).browserAccount = {
      updateMetadata: async () => ({}),
      verify: async () => ({}),
      requestLogin: async () => ({
        ticket: { sessionId: 's', embedUrl: '/e', expiresAt: '', interactive: true },
      }),
    };
  }

  it('rejects an agent POST /profiles, whose upsert could overwrite an existing account', async () => {
    const state = harness({});
    asRole(state, { role: 'agent' });
    const routes = createBrowserRoutes(state.deps);
    const response = await routes.api.request(
      jsonRequest('/profiles', 'POST', {
        profileKey: 'github',
        displayName: 'GitHub',
        startUrl: 'https://github.com/login',
        allowedDomains: ['github.com'],
      }),
    );
    expect(response.status).toBe(403);
    expect(state.upsertedProfiles).toHaveLength(0);
  });

  it('rejects an agent POST/DELETE of local-access-grants', async () => {
    const state = harness({});
    asRole(state, { role: 'agent' });
    const routes = createBrowserRoutes(state.deps);
    const created = await routes.api.request(
      jsonRequest('/local-access-grants', 'POST', { origin: 'http://localhost:8080' }),
    );
    expect(created.status).toBe(403);
    const deleted = await routes.api.request(
      jsonRequest('/local-access-grants', 'DELETE', { origin: 'http://localhost:8080' }),
    );
    expect(deleted.status).toBe(403);
  });

  it('rejects PATCH/verify/login from another workspace', async () => {
    const state = harness({});
    stubAccount(state);
    asRole(state, { role: 'owner', workspaceId: 'ws-2' });
    const routes = createBrowserRoutes(state.deps);
    const patch = await routes.api.request(
      new Request('http://127.0.0.1/profiles/github', {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ alias: 'x' }),
      }),
    );
    expect(patch.status).toBe(403);
    const verify = await routes.api.request(
      new Request('http://127.0.0.1/profiles/github/verify', { method: 'POST', body: '{}' }),
    );
    expect(verify.status).toBe(403);
    const login = await routes.api.request(
      new Request('http://127.0.0.1/profiles/github/login', { method: 'POST', body: '{}' }),
    );
    expect(login.status).toBe(403);
  });

  it('rejects PATCH/verify/login from another actor', async () => {
    const state = harness({});
    stubAccount(state);
    asRole(state, { role: 'owner', actorId: 'actor-2' });
    const routes = createBrowserRoutes(state.deps);
    const patch = await routes.api.request(
      new Request('http://127.0.0.1/profiles/github', {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ alias: 'x' }),
      }),
    );
    expect(patch.status).toBe(403);
  });
});

/** A state snapshot polluted with credentials from two different sites. */
function mixedSiteState(): SerializedBrowserState {
  return {
    schemaVersion: 1,
    storageState: {
      cookies: [
        { name: 'douyin_sid', value: 'a-cookie', domain: '.douyin.com', path: '/' },
        { name: 'github_sid', value: 'b-cookie', domain: '.github.com', path: '/' },
        { name: 'github_host', value: 'b-host', domain: 'github.com', path: '/' },
      ],
      origins: [
        {
          origin: 'https://www.douyin.com',
          localStorage: [{ name: 'douyin_token', value: 'a-local' }],
        },
        {
          origin: 'https://github.com',
          localStorage: [{ name: 'github_token', value: 'b-local' }],
        },
      ],
    },
    sessionStorageByOrigin: {
      'https://www.douyin.com': { douyinDraft: 'a-session' },
      'https://github.com': { githubDraft: 'b-session' },
    },
    capturedAt: '2026-12-19T00:00:00.000Z',
  };
}

describe('cross-site login persistence isolation (P0-1)', () => {
  it('redirects a stale auto.<A> profileKey to auto.<B> and filters A-site credentials out', async () => {
    const state = harness({
      sessionHandle: anonymousSession(),
      currentUrl: 'https://github.com/login',
      exportedState: mixedSiteState(),
      profiles: {
        'auto.douyin.com': {
          id: 'profile-a',
          profileKey: 'auto.douyin.com',
          status: 'active',
          allowedDomains: ['douyin.com', '*.douyin.com'],
          startUrl: 'https://www.douyin.com/',
          stateVersion: 4,
          updatedAt: '2026-12-18T00:00:00.000Z',
        },
      },
    });
    const routes = createBrowserRoutes(state.deps);
    const response = await routes.api.request(
      jsonRequest('/sessions/sess-1/complete-login', 'POST', { profileKey: 'auto.douyin.com' }),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ profileKey: 'auto.github.com' });
    // Only auto.github.com was upserted/saved; auto.douyin.com was never overwritten.
    expect(state.upsertedProfiles.map((profile) => profile['profileKey'])).toEqual(['auto.github.com']);
    expect(state.savedStates).toHaveLength(1);
    expect(state.savedStates[0]).toMatchObject({
      profileKey: 'auto.github.com',
      expectedVersion: 0,
    });
    const saved = state.savedStates[0]?.['state'] as SerializedBrowserState;
    expect(saved.storageState.cookies.map((cookie) => cookie['name'])).toEqual([
      'github_sid',
      'github_host',
    ]);
    expect(saved.storageState.origins.map((origin) => origin.origin)).toEqual(['https://github.com']);
    expect(Object.keys(saved.sessionStorageByOrigin)).toEqual(['https://github.com']);
    expect(JSON.stringify(saved)).not.toContain('douyin');
  });

  it('anonymous session on B saves only B-site entries into auto.<B>', async () => {
    const state = harness({
      sessionHandle: anonymousSession(),
      currentUrl: 'https://www.github.com/login',
      exportedState: mixedSiteState(),
    });
    const routes = createBrowserRoutes(state.deps);
    const response = await routes.api.request(
      jsonRequest('/sessions/sess-1/complete-login', 'POST', {}),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ profileKey: 'auto.github.com' });
    const saved = state.savedStates[0]?.['state'] as SerializedBrowserState;
    expect(JSON.stringify(saved)).not.toContain('douyin');
    expect(saved.storageState.cookies).toHaveLength(2);
  });

  it('an explicit profile bound to site A does not absorb a login completed on site B', async () => {
    const state = harness({
      sessionHandle: {
        sessionId: 'sess-1',
        workspaceId: WORKSPACE,
        ownerActorId: 'actor-1',
        profileId: 'profile-1',
        status: 'active',
      },
      currentUrl: 'https://www.douyin.com/user/1',
      exportedState: mixedSiteState(),
      profiles: {
        'github-main': {
          id: 'profile-1',
          profileKey: 'github-main',
          status: 'active',
          allowedDomains: ['github.com'],
          startUrl: 'https://github.com/login',
          stateVersion: 2,
          updatedAt: '2026-12-18T00:00:00.000Z',
        },
      },
    });
    (
      state.deps.browserProfileStore as unknown as {
        listProfiles: () => Promise<unknown[]>;
      }
    ).listProfiles = async () => [{ id: 'profile-1', profileKey: 'github-main' }];
    const routes = createBrowserRoutes(state.deps);
    const response = await routes.api.request(
      jsonRequest('/sessions/sess-1/complete-login', 'POST', {}),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ profileKey: 'auto.douyin.com' });
    expect(state.upsertedProfiles.map((profile) => profile['profileKey'])).toEqual(['auto.douyin.com']);
    expect(state.savedStates.map((entry) => entry['profileKey'])).toEqual(['auto.douyin.com']);
    const saved = state.savedStates[0]?.['state'] as SerializedBrowserState;
    expect(saved.storageState.cookies.map((cookie) => cookie['name'])).toEqual(['douyin_sid']);
    expect(JSON.stringify(saved)).not.toContain('github');
  });

  it('exports the full allowedDomains scope for a multi-domain human_login profile and still filters it', async () => {
    const multiDomainState: SerializedBrowserState = {
      schemaVersion: 1,
      storageState: {
        cookies: [
          { name: 'alpha_sid', value: 'a', domain: '.alpha.com', path: '/' },
          { name: 'beta_sid', value: 'b', domain: '.beta.com', path: '/' },
          { name: 'evil_sid', value: 'c', domain: '.evil.example', path: '/' },
        ],
        origins: [
          { origin: 'https://app.alpha.com', localStorage: [{ name: 'alpha_token', value: 'a' }] },
          { origin: 'https://app.beta.com', localStorage: [{ name: 'beta_token', value: 'b' }] },
          { origin: 'https://evil.example', localStorage: [{ name: 'evil', value: 'c' }] },
        ],
      },
      sessionStorageByOrigin: {
        'https://app.alpha.com': { alpha: 'a' },
        'https://app.beta.com': { beta: 'b' },
        'https://evil.example': { evil: 'c' },
      },
      capturedAt: '2026-12-19T00:00:00.000Z',
    };
    const allowedDomains = ['alpha.com', '*.alpha.com', 'beta.com', '*.beta.com'];
    const state = harness({
      sessionHandle: {
        sessionId: 'sess-1',
        workspaceId: WORKSPACE,
        ownerActorId: 'actor-1',
        profileId: 'profile-multi',
        mode: 'human_login',
        status: 'active',
      },
      currentUrl: 'https://accounts.google.com/o/oauth2/auth',
      exportedState: multiDomainState,
      profiles: {
        'multi-site': {
          id: 'profile-multi',
          profileKey: 'multi-site',
          status: 'active',
          allowedDomains,
          startUrl: 'https://app.alpha.com/login',
          stateVersion: 1,
          updatedAt: '2026-12-18T00:00:00.000Z',
        },
      },
    });
    const routes = createBrowserRoutes(state.deps);
    const response = await routes.api.request(
      jsonRequest('/sessions/sess-1/complete-login', 'POST', { profileKey: 'multi-site' }),
    );
    expect(response.status).toBe(200);
    // The provider is asked for the profile's full scope, not just its start domain.
    expect(state.exportStateCalls).toHaveLength(1);
    expect(state.exportStateCalls[0]?.options?.['allowedDomains']).toEqual(allowedDomains);
    const saved = state.savedStates[0]?.['state'] as SerializedBrowserState;
    expect(saved.storageState.cookies.map((cookie) => cookie['name']).sort()).toEqual([
      'alpha_sid',
      'beta_sid',
    ]);
    expect(saved.storageState.origins.map((origin) => origin.origin).sort()).toEqual([
      'https://app.alpha.com',
      'https://app.beta.com',
    ]);
    expect(Object.keys(saved.sessionStorageByOrigin).sort()).toEqual([
      'https://app.alpha.com',
      'https://app.beta.com',
    ]);
    expect(JSON.stringify(saved)).not.toContain('evil');
  });

  it('saves into an explicit profile only when its allowedDomains cover the page', async () => {
    const state = harness({
      sessionHandle: {
        sessionId: 'sess-1',
        workspaceId: WORKSPACE,
        ownerActorId: 'actor-1',
        profileId: 'profile-1',
        status: 'active',
      },
      currentUrl: 'https://www.github.com/settings',
      exportedState: mixedSiteState(),
      profiles: {
        'github-main': {
          id: 'profile-1',
          profileKey: 'github-main',
          status: 'active',
          allowedDomains: ['github.com'],
          startUrl: 'https://github.com/login',
          stateVersion: 2,
          updatedAt: '2026-12-18T00:00:00.000Z',
        },
      },
    });
    (
      state.deps.browserProfileStore as unknown as {
        listProfiles: () => Promise<unknown[]>;
      }
    ).listProfiles = async () => [{ id: 'profile-1', profileKey: 'github-main' }];
    const routes = createBrowserRoutes(state.deps);
    const response = await routes.api.request(
      jsonRequest('/sessions/sess-1/complete-login', 'POST', {}),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ profileKey: 'github-main' });
    expect(state.upsertedProfiles).toHaveLength(0);
    expect(state.savedStates[0]).toMatchObject({ profileKey: 'github-main', expectedVersion: 2 });
    const saved = state.savedStates[0]?.['state'] as SerializedBrowserState;
    expect(JSON.stringify(saved)).not.toContain('douyin');
  });

  it('keeps an explicit human_login session bound to its profile when it finishes on an OAuth page', async () => {
    const state = harness({
      sessionHandle: {
        sessionId: 'sess-1',
        workspaceId: WORKSPACE,
        ownerActorId: 'actor-1',
        profileId: 'profile-1',
        mode: 'human_login',
        status: 'active',
      },
      // The operator finished signing in on a third-party OAuth page.
      currentUrl: 'https://accounts.google.com/o/oauth2/auth',
      exportedState: mixedSiteState(),
      profiles: {
        'github-main': {
          id: 'profile-1',
          profileKey: 'github-main',
          status: 'active',
          allowedDomains: ['github.com'],
          startUrl: 'https://github.com/login',
          stateVersion: 2,
          updatedAt: '2026-12-18T00:00:00.000Z',
        },
      },
    });
    const routes = createBrowserRoutes(state.deps);
    const response = await routes.api.request(
      jsonRequest('/sessions/sess-1/complete-login', 'POST', { profileKey: 'github-main' }),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ profileKey: 'github-main' });
    expect(state.savedStates[0]).toMatchObject({ profileKey: 'github-main', expectedVersion: 2 });
    const saved = state.savedStates[0]?.['state'] as SerializedBrowserState;
    // Filtered to the profile's allowedDomains: no OAuth-provider or other-site cookies leak in.
    expect(JSON.stringify(saved)).not.toContain('douyin');
    expect(JSON.stringify(saved)).not.toContain('accounts.google.com');
    expect(saved.storageState.cookies.map((cookie) => cookie['name'])).toEqual([
      'github_sid',
      'github_host',
    ]);
  });

  it('keeps an implicit human_login window on its own site when it finishes on an OAuth page', async () => {
    const state = harness({
      sessionHandle: {
        sessionId: 'sess-1',
        workspaceId: WORKSPACE,
        ownerActorId: 'actor-1',
        profileId: 'profile-auto-github',
        mode: 'human_login',
        status: 'active',
      },
      currentUrl: 'https://accounts.google.com/o/oauth2/auth',
      exportedState: mixedSiteState(),
      profiles: {
        'auto.github.com': {
          id: 'profile-auto-github',
          profileKey: 'auto.github.com',
          status: 'pending_login',
          allowedDomains: ['github.com', '*.github.com'],
          startUrl: 'https://github.com/login',
          stateVersion: 0,
          updatedAt: '2026-12-18T00:00:00.000Z',
        },
      },
    });
    (
      state.deps.browserProfileStore as unknown as {
        listProfiles: () => Promise<unknown[]>;
      }
    ).listProfiles = async () => [{ id: 'profile-auto-github', profileKey: 'auto.github.com' }];
    const routes = createBrowserRoutes(state.deps);
    const response = await routes.api.request(
      jsonRequest('/sessions/sess-1/complete-login', 'POST', {}),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ profileKey: 'auto.github.com' });
    expect(state.savedStates[0]).toMatchObject({
      profileKey: 'auto.github.com',
      expectedVersion: 0,
    });
    const saved = state.savedStates[0]?.['state'] as SerializedBrowserState;
    expect(JSON.stringify(saved)).not.toContain('douyin');
    expect(JSON.stringify(saved)).not.toContain('accounts.google.com');
  });
});

describe('POST /profiles/:key/login-session — human_login scope (P0-4)', () => {
  it('creates a public-open human_login session (allowedDomains: []) even when the profile is scoped', async () => {
    const state = harness({
      profiles: {
        github: {
          id: 'profile-1',
          profileKey: 'github',
          status: 'active',
          allowedDomains: ['github.com', '*.github.com'],
          startUrl: 'https://github.com/login',
          stateVersion: 1,
        },
      },
    });
    const routes = createBrowserRoutes(state.deps);
    const response = await routes.api.request(
      new Request('http://127.0.0.1/profiles/github/login-session', { method: 'POST', body: '{}' }),
    );
    expect(response.status).toBe(200);
    expect(state.createdSessions).toHaveLength(1);
    expect(state.createdSessions[0]).toMatchObject({
      mode: 'human_login',
      allowedDomains: [],
      initialUrl: 'https://github.com/login',
    });
  });
});

describe('checkpoint_resolved publishing (P0-5)', () => {
  it('complete-login publishes checkpoint_resolved when it resumes a waiting login', async () => {
    const state = harness({
      sessionHandle: anonymousSession(),
      currentUrl: 'https://www.douyin.com/user/1',
    });
    const routes = createBrowserRoutes(state.deps);
    const response = await routes.api.request(
      jsonRequest('/sessions/sess-1/complete-login', 'POST', {}),
    );
    expect(response.status).toBe(200);
    const resolved = state.published.find((event) => (event.kind as string) === 'checkpoint_resolved');
    expect(resolved).toBeDefined();
    expect(resolved).toMatchObject({
      runId: 'run-1',
      nodeId: 'step-1',
      attempt: 1,
      payload: {
        checkpointKind: 'browser_login',
        decision: 'login_completed',
        nodeId: 'step-1',
        attempt: 1,
      },
    });
  });

  it('complete-login does not publish checkpoint_resolved when there is no waiter', async () => {
    const state = harness({
      sessionHandle: { ...anonymousSession(), mode: 'human_login' },
      currentUrl: 'https://www.douyin.com/user/1',
      interruptionResolved: false,
    });
    const routes = createBrowserRoutes(state.deps);
    const response = await routes.api.request(
      jsonRequest('/sessions/sess-1/complete-login', 'POST', {}),
    );
    expect(response.status).toBe(200);
    expect(
      state.published.some((event) => (event.kind as string) === 'checkpoint_resolved'),
    ).toBe(false);
  });

  it('interruption-decision local_network_access publishes checkpoint_resolved with checkpointId and decision', async () => {
    const state = harness({});
    const routes = createBrowserRoutes(state.deps);
    const response = await routes.api.request(
      jsonRequest('/sessions/sess-1/interruption-decision', 'POST', {
        checkpointId: 'cp-local',
        checkpointKind: 'local_network_access',
        decision: 'allow_once',
      }),
    );
    expect(response.status).toBe(200);
    const resolved = state.published.find((event) => (event.kind as string) === 'checkpoint_resolved');
    expect(resolved).toMatchObject({
      runId: 'run-1',
      nodeId: 'step-1',
      attempt: 1,
      payload: {
        checkpointId: 'cp-local',
        checkpointKind: 'local_network_access',
        decision: 'allow_once',
        nodeId: 'step-1',
        attempt: 1,
      },
    });
  });

  it('interruption-decision sensitive_action publishes checkpoint_resolved with the decision', async () => {
    const state = harness({});
    const routes = createBrowserRoutes(state.deps);
    const response = await routes.api.request(
      jsonRequest('/sessions/sess-1/interruption-decision', 'POST', {
        checkpointId: 'cp-sensitive',
        checkpointKind: 'sensitive_action',
        decision: 'cancel',
      }),
    );
    expect(response.status).toBe(200);
    const resolved = state.published.find((event) => (event.kind as string) === 'checkpoint_resolved');
    expect(resolved).toMatchObject({
      payload: {
        checkpointId: 'cp-sensitive',
        checkpointKind: 'sensitive_action',
        decision: 'cancel',
      },
    });
  });
});

describe('deployment network helpers (P1-2)', () => {
  it('collects non-loopback interface IPs and skips loopback entries', () => {
    const interfaces = {
      lo0: [
        { address: '127.0.0.1', family: 'IPv4', internal: true, mac: '', netmask: '', cidr: null, scopeid: 0 },
      ],
      lo: [
        { address: '::1', family: 'IPv6', internal: true, mac: '', netmask: '', cidr: null, scopeid: 0 },
      ],
      en0: [
        { address: '192.168.1.5', family: 'IPv4', internal: false, mac: '', netmask: '', cidr: null, scopeid: 0 },
        { address: 'fe80::1', family: 'IPv6', internal: false, mac: '', netmask: '', cidr: null, scopeid: 0 },
      ],
      en1: [
        { address: '127.0.0.2', family: 'IPv4', internal: false, mac: '', netmask: '', cidr: null, scopeid: 0 },
      ],
    };
    const ips = collectHostInterfaceIps(
      interfaces as unknown as Parameters<typeof collectHostInterfaceIps>[0],
    );
    expect(ips).toEqual(['192.168.1.5', 'fe80::1']);
  });

  it('deploymentBlockedLocalPorts includes static defaults and config-derived ports', () => {
    const ports = deploymentBlockedLocalPorts({
      port: 4321,
      databaseUrl: 'postgres://u:p@db.example:6543/x',
    });
    expect(ports).toEqual(
      expect.arrayContaining([3000, 3080, 3099, 5174, 5432, 9222, 9223, 4321, 6543]),
    );
    expect(ports).not.toContain(8288);
    expect(ports).not.toContain(55432);
  });

  it('explicitProfileKeyForCheckpoint drops implicit auto.* keys only', () => {
    expect(explicitProfileKeyForCheckpoint('auto.douyin.com')).toBeUndefined();
    expect(explicitProfileKeyForCheckpoint('github')).toBe('github');
    expect(explicitProfileKeyForCheckpoint(undefined)).toBeUndefined();
  });

  it('hard-blocks infrastructure ports on host interface IPs without mis-blocking public non-standard ports', () => {
    const hostIp = collectHostInterfaceIps()[0] ?? '203.0.113.10';
    const portBlacklist = deploymentBlockedLocalPorts(undefined);
    expect(
      classifyNavigationTarget({
        url: `http://${hostIp}:3099`,
        mode: 'selfhost',
        portBlacklist,
        hostInterfaceIps: [hostIp],
      }),
    ).toBe('hard_block');
    expect(
      classifyNavigationTarget({
        url: 'https://example.com:3000',
        mode: 'selfhost',
        portBlacklist,
        hostInterfaceIps: [hostIp],
      }),
    ).toBe('public');
  });
});

describe('lazy site-session resolver (P2-6)', () => {
  it('returns decrypted state on a hit', async () => {
    const stateObj: SerializedBrowserState = {
      schemaVersion: 1,
      storageState: { cookies: [], origins: [] },
      sessionStorageByOrigin: {},
      capturedAt: '2026-12-19T00:00:00.000Z',
    };
    const store = {
      findActiveProfileForSite: async () => ({ profileKey: 'auto.douyin.com', status: 'active' }),
      loadDecryptedState: async () => ({ profile: { profileKey: 'auto.douyin.com' }, state: stateObj }),
    };
    const resolved = await resolveSiteSessionState(store as never, {
      workspaceId: 'ws',
      actorId: 'a',
      registrableDomain: 'douyin.com',
    });
    expect(resolved).toEqual({ profileKey: 'auto.douyin.com', state: stateObj });
  });

  it('logs a credential-free error and rethrows when decryption fails instead of silently degrading', async () => {
    const errors: unknown[][] = [];
    const spy = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      errors.push(args);
    });
    try {
      const store = {
        findActiveProfileForSite: async () => ({ profileKey: 'auto.douyin.com', status: 'active' }),
        loadDecryptedState: async () => {
          throw new Error('browser state ciphertext failed authentication tag check');
        },
      };
      await expect(
        resolveSiteSessionState(store as never, {
          workspaceId: 'ws',
          actorId: 'a',
          registrableDomain: 'douyin.com',
        }),
      ).rejects.toThrow('authentication tag');
      expect(errors).toHaveLength(1);
      const logged = errors.flat().map(String).join(' ');
      expect(logged).toContain('auto.douyin.com');
      expect(logged).not.toContain('CIPHERTEXT_SECRET');
    } finally {
      spy.mockRestore();
    }
  });

  it('returns null when no active profile matches', async () => {
    const store = {
      findActiveProfileForSite: async () => null,
      loadDecryptedState: async () => {
        throw new Error('must not be called');
      },
    };
    expect(
      await resolveSiteSessionState(store as never, {
        workspaceId: 'ws',
        actorId: 'a',
        registrableDomain: 'github.com',
      }),
    ).toBeNull();
  });
});

describe('gateway onCheckpointResolved bridge (deps)', () => {
  function fakeEventBus(): {
    published: CanvasStreamEvent[];
    publish: (runId: string, event: CanvasStreamEvent) => Promise<void>;
  } {
    const published: CanvasStreamEvent[] = [];
    return {
      published,
      publish: async (_runId, event) => {
        published.push(event);
      },
    };
  }

  it('publishes one checkpoint_resolved event for a recorded checkpoint id, at most once', async () => {
    const bus = fakeEventBus();
    const publisher = createCheckpointResolutionPublisher(bus as never);
    publisher.record({
      checkpointId: 'cp-1',
      runId: 'run-1',
      nodeId: 'step-1',
      attempt: 2,
      checkpointKind: 'local_network_access',
    });
    await publisher.publish('cp-1', 'local_network_access', 'deny');
    await publisher.publish('cp-1', 'local_network_access', 'deny');
    expect(bus.published).toHaveLength(1);
    expect(bus.published[0]).toMatchObject({
      runId: 'run-1',
      nodeId: 'step-1',
      attempt: 2,
      kind: 'checkpoint_resolved',
      payload: {
        checkpointId: 'cp-1',
        checkpointKind: 'local_network_access',
        decision: 'deny',
        nodeId: 'step-1',
        attempt: 2,
      },
    });
  });

  it('ignores a resolution for a checkpoint that was never recorded', async () => {
    const bus = fakeEventBus();
    const publisher = createCheckpointResolutionPublisher(bus as never);
    await publisher.publish('cp-unknown', 'sensitive_action', 'cancel');
    expect(bus.published).toHaveLength(0);
  });

  it('ignores an empty checkpoint id', async () => {
    const bus = fakeEventBus();
    const publisher = createCheckpointResolutionPublisher(bus as never);
    await publisher.publish(undefined, 'sensitive_action', 'cancel');
    expect(bus.published).toHaveLength(0);
  });
});

describe('profile mutations — agent is refused (P1-1)', () => {
  it('rejects an agent on delete / revoke / put / complete-login', async () => {
    const state = harness({});
    (state.deps.auth as unknown as { verifyRequest: () => Promise<unknown> }).verifyRequest =
      async () => ({ actorId: 'agent-1', workspaceId: WORKSPACE, role: 'agent' });
    const routes = createBrowserRoutes(state.deps);
    const del = await routes.api.request(
      new Request('http://127.0.0.1/profiles/abc', { method: 'DELETE' }),
    );
    expect(del.status).toBe(403);
    const revoke = await routes.api.request(jsonRequest('/profiles/abc/revoke', 'POST', {}));
    expect(revoke.status).toBe(403);
    const put = await routes.api.request(jsonRequest('/profiles/abc', 'PUT', {}));
    expect(put.status).toBe(403);
    const complete = await routes.api.request(
      jsonRequest('/sessions/sess-1/complete-login', 'POST', {}),
    );
    expect(complete.status).toBe(403);
  });
});

/**
 * Issue #52 stage B review P0-4: an element step parks one login wall per item.
 *
 * Aborting "the node" would release whichever container happened to publish last; with two items
 * waiting and no item named, the route refuses explicitly instead of guessing, and a named item
 * releases exactly its own session, job and active marker.
 */
describe('POST /checkpoints/:runId/:nodeId/abort — per-item scope', () => {
  it('releases only the addressed item', async () => {
    const state = harness({
      events: [itemCheckpoint({ itemKey: 'e1', seq: 1 }), itemCheckpoint({ itemKey: 'e2', seq: 2 })],
    });
    const response = await abortCheckpoint(createBrowserRoutes(state.deps), {
      attempt: 1,
      itemKey: 'e1',
    });

    expect(response.status).toBe(200);
    expect(state.releasedJobItems).toEqual([
      { runId: 'run-1', nodeId: 'step-1', attempt: 1, itemKey: 'e1' },
    ]);
    expect(state.stepShotItems).toEqual([{ nodeId: 'step-1', attempt: 1, itemKey: 'e1' }]);
    expect(state.clearedJobItems).toEqual([{ nodeId: 'step-1', itemKey: 'e1' }]);
  });

  it('refuses an item-less abort while two items are waiting', async () => {
    const state = harness({
      events: [itemCheckpoint({ itemKey: 'e1', seq: 1 }), itemCheckpoint({ itemKey: 'e2', seq: 2 })],
    });
    const response = await abortCheckpoint(createBrowserRoutes(state.deps), { attempt: 1 });

    expect(response.status).toBe(409);
    expect(((await response.json()) as { code?: string }).code).toBe('item_key_required');
    // Nothing was torn down, so neither item's container was taken down with the other.
    expect(state.releasedJobItems).toHaveLength(0);
    expect(state.abortedJobs).toHaveLength(0);
    expect(state.published.some((event) => event.kind === 'node_aborted')).toBe(false);
  });

  it('records each item on its own approval row and idempotency key', async () => {
    const state = harness({
      events: [itemCheckpoint({ itemKey: 'e1', seq: 1 }), itemCheckpoint({ itemKey: 'e2', seq: 2 })],
      // Two inserts of different items both win; only a genuine same-item replay loses.
      insertWins: 10,
    });
    const routes = createBrowserRoutes(state.deps);
    expect((await abortCheckpoint(routes, { attempt: 1, itemKey: 'e1' })).status).toBe(200);
    // The sibling's abort must not collide with e1's row: same node and attempt, different item.
    expect((await abortCheckpoint(routes, { attempt: 1, itemKey: 'e2' })).status).toBe(200);

    expect(state.approvalRows.map((row) => row['itemKey'])).toEqual(['e1', 'e2']);
    const keys = state.approvalRows.map((row) => row['idempotencyKey'] as string);
    expect(keys[0]).toContain('e1');
    expect(keys[1]).toContain('e2');
    expect(new Set(keys).size).toBe(2);
    // The terminal event names the item it aborted, so the canvas clears only that item's card.
    expect(
      state.published
        .filter((event) => event.kind === 'node_aborted')
        .map((event) => event.itemKey),
    ).toEqual(['e1', 'e2']);
  });

  it('is not 409d by a sibling item that already finished', async () => {
    // e1 produced its artifact, e2 is still waiting. Aborting e2 must ignore e1's terminal
    // `artifact_ready` (it carries e1's itemKey) instead of reporting "already resolved".
    const resolved = {
      runId: 'run-1',
      nodeId: 'art-1',
      itemKey: 'e1',
      attempt: 1,
      seq: 3,
      ts: 3,
      kind: 'artifact_ready',
      payload: { artifactId: 'a-1', itemKey: 'e1' },
    } as unknown as CanvasStreamEvent;
    const state = harness({
      graph: graphWithProducedArtifact(),
      events: [
        itemCheckpoint({ itemKey: 'e1', seq: 1 }),
        itemCheckpoint({ itemKey: 'e2', seq: 2 }),
        resolved,
      ],
    });
    const response = await abortCheckpoint(createBrowserRoutes(state.deps), {
      attempt: 1,
      itemKey: 'e2',
    });
    expect(response.status).toBe(200);
    expect(state.releasedJobItems).toEqual([
      { runId: 'run-1', nodeId: 'step-1', attempt: 1, itemKey: 'e2' },
    ]);
  });

  it('keeps a whole-step checkpoint node-wide (no item to name)', async () => {
    const state = harness({ events: [checkpoint('run-1', 'step-1', false)] });
    const response = await abortCheckpoint(createBrowserRoutes(state.deps));
    expect(response.status).toBe(200);
    expect(state.releasedJobItems).toEqual([
      { runId: 'run-1', nodeId: 'step-1', attempt: 1 },
    ]);
  });


describe('browser concurrency regression fixes (Issue #158)', () => {
  it('complete-login retries a CAS 409 by decrypting and merging concurrent unique cookies/storage', async () => {
    const state = harness({
      sessionHandle: {
        sessionId: 'sess-1',
        workspaceId: WORKSPACE,
        ownerActorId: 'actor-1',
        profileId: 'profile-1',
        mode: 'automation',
        status: 'active',
      },
      currentUrl: 'https://douyin.com/user/abc',
      sessionItemKey: 'item-a',
      exportedState: {
        schemaVersion: 1,
        storageState: {
          cookies: [
            { domain: 'douyin.com', name: 'cookie-b', value: 'from-b', path: '/' },
            { domain: 'douyin.com', name: 'shared', value: 'new-b', path: '/' },
          ],
          origins: [
            {
              origin: 'https://douyin.com',
              localStorage: [
                { name: 'local-b', value: 'from-b' },
                { name: 'shared', value: 'new-b' },
              ],
            },
          ],
        },
        sessionStorageByOrigin: {
          'https://douyin.com': { 'session-b': 'from-b', shared: 'new-b' },
        },
        capturedAt: '2026-12-19T00:00:02.000Z',
      },
    });
    const store = state.deps.browserProfileStore as unknown as {
      getProfile: (ws: string, actor: string, key: string) => Promise<unknown>;
      loadDecryptedState: (
        ws: string,
        actor: string,
        key: string,
      ) => Promise<{ profile: Record<string, unknown>; state: SerializedBrowserState } | null>;
      saveEncryptedState: (params: Record<string, unknown>) => Promise<unknown>;
    };
    const originalSave = store.saveEncryptedState;
    store.getProfile = async () => ({
      id: 'profile-1',
      profileKey: 'github',
      status: 'active',
      allowedDomains: ['douyin.com', '*.douyin.com'],
      startUrl: 'https://douyin.com/login',
      stateVersion: 3,
    });
    store.loadDecryptedState = async () => ({
      profile: {
        id: 'profile-1',
        profileKey: 'github',
        status: 'active',
        allowedDomains: ['douyin.com', '*.douyin.com'],
        startUrl: 'https://douyin.com/login',
        stateVersion: 5,
      },
      state: {
        schemaVersion: 1,
        storageState: {
          cookies: [
            { domain: 'douyin.com', name: 'cookie-a', value: 'from-a', path: '/' },
            { domain: 'douyin.com', name: 'shared', value: 'old-a', path: '/' },
          ],
          origins: [
            {
              origin: 'https://douyin.com',
              localStorage: [
                { name: 'local-a', value: 'from-a' },
                { name: 'shared', value: 'old-a' },
              ],
            },
          ],
        },
        sessionStorageByOrigin: {
          'https://douyin.com': { 'session-a': 'from-a', shared: 'old-a' },
        },
        capturedAt: '2026-12-19T00:00:01.000Z',
      },
    });
    store.saveEncryptedState = async (params) => {
      if (params['expectedVersion'] === 3) {
        state.savedStates.push(params);
        throw new Error('save conflicted: stateVersion mismatch');
      }
      return originalSave(params);
    };
    const routes = createBrowserRoutes(state.deps);
    const response = await routes.api.request(
      jsonRequest('/sessions/sess-1/complete-login', 'POST', {
        profileKey: 'github',
        checkpointId: 'cp-login-1',
      }),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ status: 'active', resumed: true });
    expect(state.savedStates.map((entry) => entry['expectedVersion'])).toEqual([3, 5]);
    const retryState = state.savedStates[1]?.['state'] as SerializedBrowserState;
    const cookieNames = retryState.storageState.cookies.map((cookie) => cookie['name']);
    expect(cookieNames).toEqual(expect.arrayContaining(['cookie-a', 'cookie-b', 'shared']));
    expect(
      retryState.storageState.cookies.find((cookie) => cookie['name'] === 'shared')?.['value'],
    ).toBe('new-b');
    const origin = retryState.storageState.origins.find((entry) => entry.origin === 'https://douyin.com');
    expect(origin?.localStorage).toEqual(
      expect.arrayContaining([
        { name: 'local-a', value: 'from-a' },
        { name: 'local-b', value: 'from-b' },
        { name: 'shared', value: 'new-b' },
      ]),
    );
    expect(retryState.sessionStorageByOrigin['https://douyin.com']).toMatchObject({
      'session-a': 'from-a',
      'session-b': 'from-b',
      shared: 'new-b',
    });
    expect(state.resumedLogins).toEqual(['sess-1']);

    const resolved = state.published.find((event) => event.kind === 'checkpoint_resolved');
    expect(resolved).toBeDefined();
    expect(resolved?.itemKey).toBe('item-a');
    expect(resolved?.payload).toMatchObject({
      checkpointId: 'cp-login-1',
      checkpointKind: 'browser_login',
      decision: 'login_completed',
      itemKey: 'item-a',
    });
    expect(state.resumedClocks).toContainEqual({
      runId: 'run-1',
      nodeId: 'step-1',
      attempt: 1,
      itemKey: 'item-a',
    });
  });

  it('complete-login surfaces an explicit recoverable Chinese 409 after a second CAS conflict and never resumes', async () => {
    const state = harness({
      sessionHandle: {
        sessionId: 'sess-1',
        workspaceId: WORKSPACE,
        ownerActorId: 'actor-1',
        profileId: 'profile-1',
        status: 'active',
      },
      currentUrl: 'https://www.douyin.com/user/abc',
    });
    const store = state.deps.browserProfileStore as unknown as {
      loadDecryptedState: () => Promise<{
        profile: Record<string, unknown>;
        state: SerializedBrowserState | null;
      }>;
      saveEncryptedState: (params: Record<string, unknown>) => Promise<unknown>;
    };
    store.loadDecryptedState = async () => ({
      profile: {
        id: 'profile-auto',
        profileKey: 'auto.douyin.com',
        status: 'active',
        allowedDomains: ['douyin.com', '*.douyin.com'],
        startUrl: 'https://www.douyin.com/login',
        stateVersion: 4,
      },
      state: null,
    });
    store.saveEncryptedState = async (params) => {
      state.savedStates.push(params);
      throw new Error('save conflicted: stateVersion mismatch');
    };
    const routes = createBrowserRoutes(state.deps);
    const response = await routes.api.request(
      jsonRequest('/sessions/sess-1/complete-login', 'POST', {
        profileKey: 'github',
      }),
    );
    expect(response.status).toBe(409);
    const body = (await response.json()) as { error: string; code: string };
    expect(body.code).toBe('login_state_conflict');
    expect(body.error).toMatch(/登录态保存冲突/u);
    expect(state.savedStates).toHaveLength(2);
    expect(state.resumedLogins).toHaveLength(0);
    expect(state.released).toHaveLength(0);
    expect(state.published).toHaveLength(0);
  });

  it('complete-login returns 409 without resuming when the profile vanishes before retry', async () => {
    const state = harness({
      sessionHandle: {
        sessionId: 'sess-1',
        workspaceId: WORKSPACE,
        ownerActorId: 'actor-1',
        profileId: 'profile-1',
        status: 'active',
      },
      currentUrl: 'https://www.douyin.com/user/abc',
    });
    const store = state.deps.browserProfileStore as unknown as {
      getProfile: (ws: string, actor: string, key: string) => Promise<unknown>;
      loadDecryptedState: () => Promise<null>;
      saveEncryptedState: (params: Record<string, unknown>) => Promise<unknown>;
    };
    store.getProfile = async () => ({
      id: 'profile-1',
      profileKey: 'github',
      status: 'active',
      allowedDomains: ['douyin.com'],
      startUrl: 'https://www.douyin.com/login',
      stateVersion: 3,
    });
    store.loadDecryptedState = async () => null;
    store.saveEncryptedState = async () => {
      throw new Error('save conflicted: stateVersion mismatch');
    };
    const routes = createBrowserRoutes(state.deps);
    const response = await routes.api.request(
      jsonRequest('/sessions/sess-1/complete-login', 'POST', { profileKey: 'github' }),
    );
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: 'login_state_conflict' });
    expect(state.resumedLogins).toHaveLength(0);
  });

  it('suspended status warns when held + suspended high-water exceeds the ceiling', async () => {
    const low = harness({ maxConcurrency: 2, liveCount: 1 });
    const lowRoutes = createBrowserRoutes(low.deps);
    const lowResponse = await lowRoutes.api.request(
      new Request('http://127.0.0.1/sessions/suspended'),
    );
    expect(lowResponse.status).toBe(200);
    expect(await lowResponse.json()).toMatchObject({
      count: 1,
      suspendedCount: 1,
      liveCount: 1,
      occupiedCount: 2,
      maxConcurrency: 2,
      estimatedMemoryMbPerWindow: 2048,
      memoryWarning: false,
    });

    const overloaded = harness({ maxConcurrency: 2, liveCount: 0 });
    const suspended = Array.from({ length: 10 }, (_, index) => ({
      sessionId: `sess-s-${String(index)}`,
      workspaceId: WORKSPACE,
      ownerActorId: 'actor-1',
      mode: 'human_login',
      status: 'awaiting_human_login',
      createdAt: '2026-12-19T00:00:00.000Z',
      suspendedAt: `2026-12-19T00:00:${String(index).padStart(2, '0')}.000Z`,
    }));
    (
      overloaded.deps.browserProvider as unknown as {
        listSuspendedSessions: () => unknown[];
      }
    ).listSuspendedSessions = () => suspended;
    const overloadedRoutes = createBrowserRoutes(overloaded.deps);
    const overloadedResponse = await overloadedRoutes.api.request(
      new Request('http://127.0.0.1/sessions/suspended'),
    );
    expect(overloadedResponse.status).toBe(200);
    expect(await overloadedResponse.json()).toMatchObject({
      count: 10,
      suspendedCount: 10,
      liveCount: 0,
      occupiedCount: 10,
      maxConcurrency: 2,
      memoryWarning: true,
      highWaterMemoryWarning: true,
    });

    // Ceiling alone does not warn when no live or suspended session is actually occupying it.
    const idleHighCeiling = harness({ maxConcurrency: 8, liveCount: 0 });
    (
      idleHighCeiling.deps.browserProvider as unknown as {
        listSuspendedSessions: () => unknown[];
      }
    ).listSuspendedSessions = () => [];
    const idleResponse = await createBrowserRoutes(idleHighCeiling.deps).api.request(
      new Request('http://127.0.0.1/sessions/suspended'),
    );
    expect(await idleResponse.json()).toMatchObject({
      occupiedCount: 0,
      maxConcurrency: 8,
      memoryWarning: false,
    });
  });

  it('complete-login rejects a stale checkpointId with 409 before saving or releasing', async () => {
    const state = harness({
      sessionHandle: { ...anonymousSession(), mode: 'automation' },
      currentUrl: 'https://douyin.com/user/abc',
      pendingLoginCheckpointIds: ['cp-real'],
    });
    const response = await createBrowserRoutes(state.deps).api.request(
      jsonRequest('/sessions/sess-1/complete-login', 'POST', {
        checkpointId: 'cp-stale',
      }),
    );
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: 'login_checkpoint_mismatch' });
    expect(state.savedStates).toHaveLength(0);
    expect(state.released).toHaveLength(0);
    expect(state.resumedLogins).toHaveLength(0);
    expect(state.published).toHaveLength(0);
  });

  it('complete-login matches a unique pending login without checkpointId and returns the real id', async () => {
    const state = harness({
      sessionHandle: { ...anonymousSession(), mode: 'automation' },
      currentUrl: 'https://douyin.com/user/abc',
      pendingLoginCheckpointIds: ['cp-real'],
    });
    const response = await createBrowserRoutes(state.deps).api.request(
      jsonRequest('/sessions/sess-1/complete-login', 'POST', {}),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      status: 'active',
      resumed: true,
      checkpointId: 'cp-real',
    });
    const resolved = state.published.find((event) => event.kind === 'checkpoint_resolved');
    expect(resolved?.payload).toMatchObject({
      checkpointId: 'cp-real',
      checkpointKind: 'browser_login',
    });
  });

  it('complete-login rejects an ambiguous no-id request when multiple logins are pending', async () => {
    const state = harness({
      sessionHandle: { ...anonymousSession(), mode: 'automation' },
      currentUrl: 'https://douyin.com/user/abc',
      pendingLoginCheckpointIds: ['cp-a', 'cp-b'],
    });
    const response = await createBrowserRoutes(state.deps).api.request(
      jsonRequest('/sessions/sess-1/complete-login', 'POST', {}),
    );
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: 'login_checkpoint_ambiguous' });
    expect(state.savedStates).toHaveLength(0);
    expect(state.released).toHaveLength(0);
    expect(state.resumedLogins).toHaveLength(0);
  });

  it('a duplicate complete-login on a resumed automation session is 409 and never releases it', async () => {
    const state = harness({
      sessionHandle: { ...anonymousSession(), mode: 'automation' },
      currentUrl: 'https://douyin.com/user/abc',
      pendingLoginCheckpointIds: ['cp-real'],
    });
    const routes = createBrowserRoutes(state.deps);
    const first = await routes.api.request(
      jsonRequest('/sessions/sess-1/complete-login', 'POST', { checkpointId: 'cp-real' }),
    );
    expect(first.status).toBe(200);
    expect(await first.json()).toMatchObject({ resumed: true, checkpointId: 'cp-real' });
    const second = await routes.api.request(
      jsonRequest('/sessions/sess-1/complete-login', 'POST', {}),
    );
    expect(second.status).toBe(409);
    expect(await second.json()).toMatchObject({ code: 'no_pending_login' });
    expect(state.released).toHaveLength(0);
    expect(state.savedStates).toHaveLength(1);
  });

  it('interruption-decision resume and checkpoint_resolved carry the session itemKey', async () => {
    const state = harness({ sessionItemKey: 'item-b' });
    const routes = createBrowserRoutes(state.deps);
    const response = await routes.api.request(
      jsonRequest('/sessions/sess-1/interruption-decision', 'POST', {
        checkpointId: 'cp-b',
        checkpointKind: 'local_network_access',
        decision: 'allow_once',
      }),
    );
    expect(response.status).toBe(200);
    expect(state.resumedClocks).toContainEqual({
      runId: 'run-1',
      nodeId: 'step-1',
      attempt: 1,
      itemKey: 'item-b',
    });
    const resolved = state.published.find((event) => event.kind === 'checkpoint_resolved');
    expect(resolved?.itemKey).toBe('item-b');
    expect(resolved?.payload).toMatchObject({
      checkpointId: 'cp-b',
      itemKey: 'item-b',
    });
  });
  it('deps browser_session_started event carries itemKey in envelope and payload', () => {
    const event = browserSessionStartedEvent({
      runId: 'run-s',
      nodeId: 'step-s',
      attempt: 2,
      itemKey: 'item-s',
      browserSessionId: 'sess-s',
      currentUrl: 'https://example.com',
    });
    expect(event).toMatchObject({
      runId: 'run-s',
      nodeId: 'step-s',
      attempt: 2,
      itemKey: 'item-s',
      kind: 'browser_session_started',
      payload: {
        browserSessionId: 'sess-s',
        itemKey: 'item-s',
        currentUrl: 'https://example.com',
      },
    });
  });
  it('operator takeover logs a redacted non-blocking 409 and still completes stop', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const state = harness({
        sessionHandle: {
          ...anonymousSession(),
          profileId: 'profile-1',
          mode: 'automation',
        },
        currentUrl: 'https://douyin.com/user/abc',
      });
      const store = state.deps.browserProfileStore as unknown as {
        getProfile: () => Promise<unknown>;
        loadDecryptedState: () => Promise<{
          profile: Record<string, unknown>;
          state: null;
        }>;
        saveEncryptedState: () => Promise<unknown>;
      };
      store.getProfile = async () => ({
        id: 'profile-1',
        profileKey: 'github',
        status: 'active',
        allowedDomains: ['douyin.com', '*.douyin.com'],
        startUrl: 'https://douyin.com/login',
        stateVersion: 3,
      });
      store.loadDecryptedState = async () => ({
        profile: {
          id: 'profile-1',
          profileKey: 'github',
          status: 'active',
          allowedDomains: ['douyin.com', '*.douyin.com'],
          startUrl: 'https://douyin.com/login',
          stateVersion: 4,
        },
        state: null,
      });
      store.saveEncryptedState = async () => {
        throw new Error('save conflicted: stateVersion mismatch secret-value');
      };
      const response = await createBrowserRoutes(state.deps).api.request(
        jsonRequest('/sessions/sess-1/interruption-decision', 'POST', {
          checkpointKind: 'operator_takeover',
          decision: 'stop',
          profileKey: 'github',
        }),
      );
      expect(response.status).toBe(200);
      const logged = warn.mock.calls.map((args) => args.map(String).join(' ')).join('\n');
      expect(logged).toContain('login_state_conflict');
      expect(logged).not.toContain('secret-value');
    } finally {
      warn.mockRestore();
    }
  });
});
});

describe('Issue #158 R2 login persistence and login-entry consistency', () => {
  const profile = (stateVersion: number): Record<string, unknown> => ({
    id: 'profile-1',
    profileKey: 'github',
    status: 'active',
    allowedDomains: ['douyin.com', '*.douyin.com'],
    startUrl: 'https://douyin.com/login',
    stateVersion,
  });

  function indexedDBState(records: Array<{ key: string; value: string }>): SerializedBrowserState {
    return {
      schemaVersion: 1,
      storageState: {
        cookies: [],
        origins: [
          {
            origin: 'https://douyin.com',
            indexedDB: [
              {
                name: 'auth',
                stores: [{ name: 'tokens', records }],
              },
            ],
          },
        ],
      },
      sessionStorageByOrigin: {},
      capturedAt: '2026-12-19T00:00:02.000Z',
    };
  }

  function localState(value: string): SerializedBrowserState {
    return {
      schemaVersion: 1,
      storageState: {
        cookies: [],
        origins: [
          {
            origin: 'https://douyin.com',
            localStorage: [{ name: 'token', value }],
          },
        ],
      },
      sessionStorageByOrigin: {},
      capturedAt: '2026-12-19T00:00:02.000Z',
    };
  }

  it('P0 refuses a same-origin same-name IndexedDB conflict on CAS retry without overwriting or resuming', async () => {
    const state = harness({
      sessionHandle: {
        sessionId: 'sess-1',
        workspaceId: WORKSPACE,
        ownerActorId: 'actor-1',
        profileId: 'profile-1',
        mode: 'automation',
        status: 'active',
      },
      currentUrl: 'https://douyin.com/user/abc',
      pendingLoginCheckpointIds: ['cp-login-1'],
      exportedState: indexedDBState([{ key: 'b', value: 'from-b' }]),
    });
    const store = state.deps.browserProfileStore as unknown as {
      getProfile: () => Promise<unknown>;
      loadDecryptedState: () => Promise<{
        profile: Record<string, unknown>;
        state: SerializedBrowserState | null;
      }>;
      saveEncryptedState: (params: Record<string, unknown>) => Promise<unknown>;
    };
    store.getProfile = async () => profile(3);
    store.loadDecryptedState = async () => ({
      profile: profile(5),
      state: indexedDBState([{ key: 'a', value: 'from-a' }]),
    });
    store.saveEncryptedState = async (params) => {
      state.savedStates.push(params);
      throw new Error('save conflicted: stateVersion mismatch');
    };
    const response = await createBrowserRoutes(state.deps).api.request(
      jsonRequest('/sessions/sess-1/complete-login', 'POST', {
        profileKey: 'github',
        checkpointId: 'cp-login-1',
      }),
    );
    expect(response.status).toBe(409);
    const body = (await response.json()) as { error: string; code: string };
    expect(body.code).toBe('login_state_conflict');
    expect(body.error).toMatch(/登录态保存冲突/u);
    expect(state.savedStates).toHaveLength(1);
    expect(state.resumedLogins).toHaveLength(0);
    expect(state.resolvedInterruptions).toHaveLength(0);
    expect(state.released).toHaveLength(0);
    expect(state.published).toHaveLength(0);
  });

  it('P0 allows identical normalized IndexedDB content on CAS retry', async () => {
    const latest = indexedDBState([{ key: 'a', value: 'same' }]);
    const incoming = indexedDBState([{ key: 'a', value: 'same' }]);
    // Same content with different object key insertion order must normalize equal.
    const latestEntry = latest.storageState.origins[0]?.indexedDB?.[0] as Record<string, unknown>;
    const reordered = {
      stores: latestEntry['stores'],
      name: latestEntry['name'],
    };
    latest.storageState.origins[0]!.indexedDB = [reordered];
    const state = harness({
      sessionHandle: {
        sessionId: 'sess-1',
        workspaceId: WORKSPACE,
        ownerActorId: 'actor-1',
        profileId: 'profile-1',
        mode: 'automation',
        status: 'active',
      },
      currentUrl: 'https://douyin.com/user/abc',
      pendingLoginCheckpointIds: ['cp-login-1'],
      exportedState: incoming,
    });
    const store = state.deps.browserProfileStore as unknown as {
      getProfile: () => Promise<unknown>;
      loadDecryptedState: () => Promise<{
        profile: Record<string, unknown>;
        state: SerializedBrowserState | null;
      }>;
      saveEncryptedState: (params: Record<string, unknown>) => Promise<unknown>;
    };
    const originalSave = store.saveEncryptedState;
    store.getProfile = async () => profile(3);
    store.loadDecryptedState = async () => ({ profile: profile(5), state: latest });
    store.saveEncryptedState = async (params) => {
      if (params['expectedVersion'] === 3) {
        state.savedStates.push(params);
        throw new Error('save conflicted: stateVersion mismatch');
      }
      return originalSave(params);
    };
    const response = await createBrowserRoutes(state.deps).api.request(
      jsonRequest('/sessions/sess-1/complete-login', 'POST', {
        profileKey: 'github',
        checkpointId: 'cp-login-1',
      }),
    );
    expect(response.status).toBe(200);
    expect(state.savedStates.map((entry) => entry['expectedVersion'])).toEqual([3, 5]);
    const merged = state.savedStates[1]?.['state'] as SerializedBrowserState;
    expect(merged.storageState.origins[0]?.indexedDB).toHaveLength(1);
    expect(state.resumedLogins).toEqual(['sess-1']);
  });

  it('P1-2 maps a merge-retry capacity failure to recoverable Chinese 409 without resuming', async () => {
    const state = harness({
      sessionHandle: {
        sessionId: 'sess-1',
        workspaceId: WORKSPACE,
        ownerActorId: 'actor-1',
        profileId: 'profile-1',
        mode: 'automation',
        status: 'active',
      },
      currentUrl: 'https://douyin.com/user/abc',
      pendingLoginCheckpointIds: ['cp-login-1'],
      exportedState: localState('b'.repeat(4_400_000)),
    });
    const store = state.deps.browserProfileStore as unknown as {
      getProfile: () => Promise<unknown>;
      loadDecryptedState: () => Promise<{
        profile: Record<string, unknown>;
        state: SerializedBrowserState | null;
      }>;
      saveEncryptedState: (params: Record<string, unknown>) => Promise<unknown>;
    };
    store.getProfile = async () => profile(3);
    store.loadDecryptedState = async () => ({
      profile: profile(5),
      state: localState('a'.repeat(4_400_000)),
    });
    store.saveEncryptedState = async (params) => {
      state.savedStates.push(params);
      if (params['expectedVersion'] === 3) {
        throw new Error('save conflicted: stateVersion mismatch');
      }
      throw new Error(
        'browser state plaintext is 8800000 bytes, over the 8388608-byte cap',
      );
    };
    const response = await createBrowserRoutes(state.deps).api.request(
      jsonRequest('/sessions/sess-1/complete-login', 'POST', {
        profileKey: 'github',
        checkpointId: 'cp-login-1',
      }),
    );
    expect(response.status).toBe(409);
    const body = (await response.json()) as { error: string; code: string };
    expect(body.code).toBe('login_state_conflict');
    expect(body.error).toMatch(/登录态保存冲突/u);
    expect(state.savedStates).toHaveLength(2);
    expect(state.resumedLogins).toHaveLength(0);
    expect(state.resolvedInterruptions).toHaveLength(0);
    expect(state.released).toHaveLength(0);
    expect(state.published).toHaveLength(0);
  });

  it('P1-2 keeps unrelated merge-retry infrastructure failures on the original error path', async () => {
    const state = harness({
      sessionHandle: {
        sessionId: 'sess-1',
        workspaceId: WORKSPACE,
        ownerActorId: 'actor-1',
        profileId: 'profile-1',
        mode: 'automation',
        status: 'active',
      },
      currentUrl: 'https://douyin.com/user/abc',
      pendingLoginCheckpointIds: ['cp-login-1'],
      exportedState: localState('new'),
    });
    const store = state.deps.browserProfileStore as unknown as {
      getProfile: () => Promise<unknown>;
      loadDecryptedState: () => Promise<{
        profile: Record<string, unknown>;
        state: SerializedBrowserState | null;
      }>;
      saveEncryptedState: (params: Record<string, unknown>) => Promise<unknown>;
    };
    store.getProfile = async () => profile(3);
    store.loadDecryptedState = async () => ({ profile: profile(5), state: localState('old') });
    store.saveEncryptedState = async (params) => {
      state.savedStates.push(params);
      if (params['expectedVersion'] === 3) {
        throw new Error('save conflicted: stateVersion mismatch');
      }
      throw new Error('database connection lost');
    };
    const response = await createBrowserRoutes(state.deps).api.request(
      jsonRequest('/sessions/sess-1/complete-login', 'POST', {
        profileKey: 'github',
        checkpointId: 'cp-login-1',
      }),
    );
    expect(response.status).toBe(500);
    expect(await response.json()).toMatchObject({
      error: 'database connection lost',
      code: 'browser_error',
    });
    expect(state.resumedLogins).toHaveLength(0);
  });

  const loginEntries = [
    {
      name: 'complete-login',
      path: '/sessions/sess-1/complete-login',
      body: (checkpointId?: string): Record<string, unknown> => ({
        ...(checkpointId === undefined ? {} : { checkpointId }),
      }),
    },
    {
      name: 'interruption-decision browser_login',
      path: '/sessions/sess-1/interruption-decision',
      body: (checkpointId?: string): Record<string, unknown> => ({
        checkpointKind: 'browser_login',
        decision: 'login_completed',
        ...(checkpointId === undefined ? {} : { checkpointId }),
      }),
    },
  ] as const;

  for (const entry of loginEntries) {
    describe(entry.name, () => {
      const automationSession = {
        sessionId: 'sess-1',
        workspaceId: WORKSPACE,
        ownerActorId: 'actor-1',
        mode: 'automation',
        status: 'active',
      };

      it('rejects a stale checkpointId with 409 before writing state or resolving anything', async () => {
        const state = harness({
          sessionHandle: automationSession,
          currentUrl: 'https://douyin.com/user/abc',
          pendingLoginCheckpointIds: ['cp-real'],
        });
        const response = await createBrowserRoutes(state.deps).api.request(
          jsonRequest(entry.path, 'POST', entry.body('cp-stale')),
        );
        expect(response.status).toBe(409);
        expect(await response.json()).toMatchObject({
          code: 'login_checkpoint_mismatch',
          error: '登录断点已过期或与当前等待不匹配，请刷新页面后重试',
        });
        expect(state.savedStates).toHaveLength(0);
        expect(state.upsertedProfiles).toHaveLength(0);
        expect(state.resumedLogins).toHaveLength(0);
        expect(state.resolvedInterruptions).toHaveLength(0);
        expect(state.released).toHaveLength(0);
        expect(state.published).toHaveLength(0);
      });

      it('rejects an ambiguous no-id request when multiple logins are pending', async () => {
        const state = harness({
          sessionHandle: automationSession,
          currentUrl: 'https://douyin.com/user/abc',
          pendingLoginCheckpointIds: ['cp-a', 'cp-b'],
        });
        const response = await createBrowserRoutes(state.deps).api.request(
          jsonRequest(entry.path, 'POST', entry.body()),
        );
        expect(response.status).toBe(409);
        expect(await response.json()).toMatchObject({
          code: 'login_checkpoint_ambiguous',
          error: '当前有多个并发登录等待，请指定 checkpointId 后再提交',
        });
        expect(state.savedStates).toHaveLength(0);
        expect(state.resumedLogins).toHaveLength(0);
        expect(state.resolvedInterruptions).toHaveLength(0);
        expect(state.released).toHaveLength(0);
      });

      it('matches a unique pending login without checkpointId and returns/resolves the real id', async () => {
        const state = harness({
          sessionHandle: automationSession,
          currentUrl: 'https://douyin.com/user/abc',
          pendingLoginCheckpointIds: ['cp-real'],
        });
        const response = await createBrowserRoutes(state.deps).api.request(
          jsonRequest(entry.path, 'POST', entry.body()),
        );
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({
          status: 'active',
          resumed: true,
          ...(entry.name === 'complete-login' ? {} : { resolved: true }),
          checkpointId: 'cp-real',
        });
        expect(state.savedStates).toHaveLength(1);
        expect(state.resumedLogins).toEqual(['sess-1']);
        expect(state.resolvedInterruptions).toEqual([
          { sessionId: 'sess-1', selector: 'cp-real', outcome: 'resumed' },
        ]);
        const resolved = state.published.find((event) => event.kind === 'checkpoint_resolved');
        expect(resolved?.payload).toMatchObject({
          checkpointId: 'cp-real',
          checkpointKind: 'browser_login',
          decision: 'login_completed',
        });
      });

      it('rejects a foreign sensitive_action checkpointId without writing state or consuming it', async () => {
        const state = harness({
          sessionHandle: automationSession,
          currentUrl: 'https://douyin.com/user/abc',
          pendingLoginCheckpointIds: ['cp-login-1'],
        });
        const response = await createBrowserRoutes(state.deps).api.request(
          jsonRequest(entry.path, 'POST', entry.body('sensitive-action-1')),
        );
        expect(response.status).toBe(409);
        expect(await response.json()).toMatchObject({
          code: 'login_checkpoint_mismatch',
        });
        expect(state.savedStates).toHaveLength(0);
        expect(state.upsertedProfiles).toHaveLength(0);
        expect(state.resumedLogins).toHaveLength(0);
        expect(state.resolvedInterruptions).toHaveLength(0);
        expect(state.released).toHaveLength(0);
      });

      it('keeps the human_login pre-login path when no waiter is pending', async () => {
        const state = harness({
          sessionHandle: { ...automationSession, mode: 'human_login' },
          currentUrl: 'https://douyin.com/user/abc',
          pendingLoginCheckpointIds: [],
        });
        const response = await createBrowserRoutes(state.deps).api.request(
          jsonRequest(entry.path, 'POST', entry.body()),
        );
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({
          status: 'active',
          resumed: false,
          ...(entry.name === 'complete-login' ? {} : { resolved: false }),
        });
        expect(state.savedStates).toHaveLength(1);
        expect(state.released).toEqual(['sess-1']);
        expect(state.resumedLogins).toHaveLength(0);
        expect(state.resolvedInterruptions).toHaveLength(0);
      });
    });
  }
});
