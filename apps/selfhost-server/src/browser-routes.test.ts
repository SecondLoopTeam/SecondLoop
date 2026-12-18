import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import net from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import type { CanvasStreamEvent, GraphIR } from '@secondloop/core';
import type { Dependencies } from './deps.js';
import { createBrowserRoutes } from './browser-routes.js';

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
            skillRef: { skillId: 'web-researcher', skillVersion: '0.1.0' },
            config: {},
            inputs: [],
            outputs: [],
            budget: { maxSteps: 15, maxTokens: 8192, timeoutSec: 600 },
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
        skillRef: { skillId: 'web-researcher', skillVersion: '0.1.0' },
        config: {},
        inputs: [],
        outputs: [],
        budget: { maxSteps: 15, maxTokens: 8192, timeoutSec: 600 },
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

interface RouteHarness {
  deps: Dependencies;
  triggered: string[];
  released: string[];
  inserted: () => number;
  published: CanvasStreamEvent[];
  browserReleased: string[];
  abortedJobs: string[];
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
}): RouteHarness {
  const triggered: string[] = [];
  const released: string[] = [];
  const published: CanvasStreamEvent[] = [];
  const browserReleased: string[] = [];
  const abortedJobs: string[] = [];
  let insertCalls = 0;
  const insertWins = options.insertWins ?? 1;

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
      values: () => ({
        onConflictDoNothing: () => ({
          returning: async () => {
            insertCalls += 1;
            return insertCalls <= insertWins ? [{ idempotencyKey: 'k' }] : [];
          },
        }),
      }),
    }),
  };

  const deps = {
    config: { workspaceId: WORKSPACE, signingSecret: 'secret' },
    db,
    auth: { verifyRequest: async () => ({ actorId: 'actor-1', workspaceId: WORKSPACE }) },
    eventBus: {
      replayAfterSeq: async () => options.events ?? [],
      publish: async (_runId: string, event: CanvasStreamEvent) => {
        published.push(event);
      },
    },
    repository: {
      getActiveJobId: async () => 'job-1',
    },
    sandbox: {
      abortJob: async (jobId: string) => {
        abortedJobs.push(jobId);
      },
    },
    browserGateway: {
      releaseJobSession: async (
        _workspaceId: string,
        _runId: string,
        _nodeId: string,
        _attempt: number,
        reason: string,
      ) => {
        browserReleased.push(reason);
        return true;
      },
    },
    durableRunner: {
      runner: {
        triggerRun: async (params: { runId: string }) => {
          triggered.push(params.runId);
        },
      },
    },
    browserProvider: {
      createSession: async () => ({
        sessionId: 'sess-new',
        workspaceId: WORKSPACE,
        ownerActorId: 'actor-1',
        profileId: 'profile-1',
        status: 'active',
      }),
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
      onSessionReleased: () => () => undefined,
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
      consumeLiveViewTicket: async () => ({ interactive: true }),
      verifyLiveViewTicket: () => undefined,
      exportState: async () => ({
        schemaVersion: 1,
        storageState: { cookies: [], origins: [] },
        sessionStorageByOrigin: {},
        capturedAt: new Date().toISOString(),
      }),
      pageFor: async () => null,
      contextFor: async () => null,
    },
    browserProfileStore: {
      listProfiles: async () => [],
      getProfile: async () => ({
        id: 'profile-1',
        profileKey: 'github',
        status: 'active',
        allowedDomains: ['example.com'],
        startUrl: 'https://example.com/login',
        stateVersion: 3,
      }),
      loadDecryptedState: async () => null,
      upsertProfile: async () => {
        throw new Error('not used');
      },
      saveEncryptedState: async () => ({ lastVerifiedAt: new Date().toISOString() }),
      markStatus: async () => undefined,
      deleteProfile: async () => undefined,
    },
  } as unknown as Dependencies;

  return { deps, triggered, released, inserted: () => insertCalls, published, browserReleased, abortedJobs };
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
    expect(state.abortedJobs).toEqual(['job-1']);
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

describe('POST /profiles/:key/login-session countdown semantics (P1-3 / m-2)', () => {
  it('returns the container idle-reclaim window as expiresAt, not the 60s ticket expiry', async () => {
    // The settings page shows a countdown for "how long can I still complete this login".
    // It must match when the container is actually reclaimed: the idle timeout (600s), not
    // the 60s ticket nor the larger 900s hard cap.
    const state = harness({});
    const routes = createBrowserRoutes(state.deps);
    const response = await routes.api.request(
      new Request('http://127.0.0.1/profiles/github/login-session', { method: 'POST', body: '{}' }),
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as { sessionId: string; embedUrl: string; expiresAt: string };
    expect(body.sessionId).toBe('sess-new');
    const remainingMs = new Date(body.expiresAt).getTime() - Date.now();
    // ~600s, matching `idleTimeoutSec`; comfortably above the 60s ticket and below 900s.
    expect(remainingMs).toBeGreaterThan(9.5 * 60 * 1000);
    expect(remainingMs).toBeLessThanOrEqual(10.5 * 60 * 1000);
  });
});
