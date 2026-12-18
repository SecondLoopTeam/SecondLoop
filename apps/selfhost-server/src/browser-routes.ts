import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { eq } from 'drizzle-orm';
import { WebSocketServer, type WebSocket } from 'ws';
import { approvals, runs } from '@secondloop/db/schema';
import type { BlackboardSnapshot, GraphIR, SerializedBrowserState } from '@secondloop/core';
import { normalizeHostname } from '@secondloop/core';
import { createLiveViewBridge, renderLiveViewResponse } from '@secondloop/adapters-selfhost';
import type { Dependencies } from './deps.js';

/**
 * Authenticated browser routes plus the Live View WebSocket bridge.
 *
 * These sit on the trusted control plane. They hand the front-end a profile CRUD surface, a
 * settings-page pre-login session, a short-lived Live View ticket and the interactive
 * WebSocket that proxies CDP screencast/input. The browser container's raw CDP is never
 * reachable from the browser UI or a Skill: the ticket is the only handle the UI gets.
 *
 * `/api/browser/mcp` is deliberately NOT behind the operator identity guard — the MCP
 * gateway authenticates each request itself with a job-scoped `slpx.*` token, which is the
 * whole point of the zero-key boundary.
 */

export interface BrowserRoutes {
  api: Hono;
  attachWebSocket(server: Server): void;
}

interface Identity {
  actorId: string;
  workspaceId: string;
}

/**
 * Every status this module answers with. Kept as a union rather than a bare number so a
 * typo in a status is a compile error, and so Hono's `c.json` overloads line up.
 */
type BrowserErrorStatus = 400 | 401 | 403 | 404 | 409 | 429 | 500 | 503;

/** The profile key shape the store's AAD (`:`-joined) can safely carry. */
const PROFILE_KEY_PATTERN = /^[a-zA-Z0-9_-]+$/u;

/**
 * Map a domain error onto an HTTP status instead of letting everything bubble as a 500.
 *
 * A concurrency ceiling is a 429 the UI can retry, a stale CAS is a 409 the operator has to
 * resolve by reloading, and a rejected navigation is a 400 the request caused. Reporting all
 * three as "Internal Server Error" is what made the settings page show an English bare string
 * and offer no next step.
 */
function browserErrorStatus(error: unknown): BrowserErrorStatus {
  const message = error instanceof Error ? error.message : String(error);
  if (/concurrency limit reached/iu.test(message)) return 429;
  if (/save conflicted|stateVersion/iu.test(message)) return 409;
  if (
    /navigation rejected|redirected off the allowlist|navigated off the allowlist|not a recognised|structural validation/iu.test(
      message,
    )
  ) {
    return 400;
  }
  if (/not found/iu.test(message)) return 404;
  return 500;
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

interface JsonContext {
  json: (body: unknown, status?: BrowserErrorStatus) => Response;
}

function fail(c: JsonContext, error: unknown): Response {
  return c.json({ error: describe(error), code: 'browser_error' }, browserErrorStatus(error));
}

/**
 * Validation shared by create and update. Returns an error message, or null when the input is
 * usable.
 *
 * `profileKey` is part of the encryption AAD (`workspace:actor:key`), so a key containing a
 * colon could in principle collide with a different tenant triple. Rejecting anything outside
 * `[a-zA-Z0-9_-]` removes the question rather than reasoning about it.
 */
function validateProfileInput(input: {
  profileKey?: string;
  displayName?: string;
  startUrl?: string;
  allowedDomains?: string[];
}): string | null {
  if (input.profileKey !== undefined && !PROFILE_KEY_PATTERN.test(input.profileKey)) {
    return 'profileKey 只能包含字母、数字、下划线与连字符';
  }
  if (input.displayName !== undefined && input.displayName.trim() === '') {
    return 'displayName 不能为空';
  }
  if (input.startUrl !== undefined) {
    let parsed: URL;
    try {
      parsed = new URL(input.startUrl);
    } catch {
      return 'startUrl 必须是合法的绝对 URL';
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return 'startUrl 只支持 http/https';
    }
  }
  if (input.allowedDomains !== undefined) {
    if (input.allowedDomains.length === 0) return 'allowedDomains 至少需要一个域名';
    for (const domain of input.allowedDomains) {
      if (normalizeHostname(domain) === '') return 'allowedDomains 含有空域名';
    }
  }
  return null;
}

export function createBrowserRoutes(deps: Dependencies): BrowserRoutes {
  const api = new Hono();
  const provider = deps.browserProvider;
  const store = deps.browserProfileStore;
  const gateway = deps.browserGateway;

  async function requireIdentity(context: {
    req: { raw: Request };
    json: (body: unknown, status?: BrowserErrorStatus) => Response;
  }): Promise<{ identity: Identity | null; response: Response | null }> {
    const identity = await deps.auth.verifyRequest(context.req.raw);
    if (identity === null) {
      return { identity: null, response: context.json({ error: 'unauthorized' }, 401) };
    }
    return { identity: { actorId: identity.actorId, workspaceId: identity.workspaceId }, response: null };
  }

  const notConfigured = (c: JsonContext): Response =>
    c.json({ error: 'browser capability is not configured' }, 503);

  // --- MCP gateway (self-authenticating; no operator identity) ---
  // GET answers 405 ("no server-to-client stream") and DELETE tears the transport down; the
  // gateway validates the job token on both, so mounting them here is what makes those
  // branches reachable at all.
  api.post('/mcp', async (c) => {
    if (gateway === undefined) return c.text('browser gateway not configured', 503);
    return gateway.handleHttpRequest(c.req.raw);
  });
  api.get('/mcp', async (c) => {
    if (gateway === undefined) return c.text('browser gateway not configured', 503);
    return gateway.handleHttpRequest(c.req.raw);
  });
  api.delete('/mcp', async (c) => {
    if (gateway === undefined) return c.text('browser gateway not configured', 503);
    return gateway.handleHttpRequest(c.req.raw);
  });

  // --- Profile CRUD ---
  api.get('/profiles', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;
    if (store === undefined) return notConfigured(c);
    const identity = guard.identity as Identity;
    return c.json({ profiles: await store.listProfiles(identity.workspaceId, identity.actorId) });
  });

  api.post('/profiles', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;
    if (store === undefined) return notConfigured(c);
    const identity = guard.identity as Identity;
    const body = (await c.req.json().catch(() => null)) as {
      profileKey?: unknown;
      displayName?: unknown;
      startUrl?: unknown;
      allowedDomains?: unknown;
    } | null;
    if (
      body === null ||
      typeof body.profileKey !== 'string' ||
      typeof body.displayName !== 'string' ||
      typeof body.startUrl !== 'string' ||
      !Array.isArray(body.allowedDomains)
    ) {
      return c.json({ error: 'profileKey, displayName, startUrl and allowedDomains[] are required' }, 400);
    }
    const allowedDomains = body.allowedDomains.filter((v): v is string => typeof v === 'string');
    const invalid = validateProfileInput({
      profileKey: body.profileKey,
      displayName: body.displayName,
      startUrl: body.startUrl,
      allowedDomains,
    });
    if (invalid !== null) return c.json({ error: invalid }, 400);
    try {
      const profile = await store.upsertProfile({
        workspaceId: identity.workspaceId,
        ownerActorId: identity.actorId,
        profileKey: body.profileKey,
        displayName: body.displayName,
        startUrl: body.startUrl,
        allowedDomains,
      });
      return c.json({ profile });
    } catch (error) {
      return fail(c, error);
    }
  });

  api.get('/profiles/:key', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;
    if (store === undefined) return notConfigured(c);
    const identity = guard.identity as Identity;
    const profile = await store.getProfile(identity.workspaceId, identity.actorId, c.req.param('key'));
    return profile === null ? c.json({ error: 'not found' }, 404) : c.json({ profile });
  });

  api.delete('/profiles/:key', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;
    if (store === undefined) return notConfigured(c);
    const identity = guard.identity as Identity;
    await store.deleteProfile(identity.workspaceId, identity.actorId, c.req.param('key'));
    return c.json({ ok: true });
  });

  // Edit a profile's descriptive fields (allowed domains, name, start URL). Re-upserting
  // keeps the row id, status and saved state, so editing the allowlist never revokes a login.
  api.put('/profiles/:key', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;
    if (store === undefined) return notConfigured(c);
    const identity = guard.identity as Identity;
    const key = c.req.param('key');
    const existing = await store.getProfile(identity.workspaceId, identity.actorId, key);
    if (existing === null) return c.json({ error: 'profile not found' }, 404);
    const body = (await c.req.json().catch(() => ({}))) as {
      displayName?: unknown;
      startUrl?: unknown;
      allowedDomains?: unknown;
    };
    const allowedDomains = Array.isArray(body.allowedDomains)
      ? body.allowedDomains.filter((value): value is string => typeof value === 'string')
      : existing.allowedDomains;
    const displayName = typeof body.displayName === 'string' ? body.displayName : existing.displayName;
    const startUrl = typeof body.startUrl === 'string' ? body.startUrl : existing.startUrl;
    const invalid = validateProfileInput({ displayName, startUrl, allowedDomains });
    if (invalid !== null) return c.json({ error: invalid }, 400);
    try {
      const profile = await store.upsertProfile({
        workspaceId: identity.workspaceId,
        ownerActorId: identity.actorId,
        profileKey: key,
        displayName,
        startUrl,
        allowedDomains,
      });
      return c.json({ profile });
    } catch (error) {
      return fail(c, error);
    }
  });

  // --- Settings-page pre-login session ---
  api.post('/profiles/:key/login-session', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;
    if (store === undefined || provider === undefined) return notConfigured(c);
    const identity = guard.identity as Identity;
    const key = c.req.param('key');
    // The settings login window. The ticket below is a 60s handshake token; the countdown the
    // UI shows must match how long the container actually lives — an idle login session is
    // reclaimed at `idleTimeoutSec`, so the deadline is that idle timeout, not the (larger)
    // hard max-duration cap. Returning the cap would leave the operator counting down a
    // window the reaper already closed.
    const SESSION_MAX_DURATION_SEC = 900;
    const SESSION_IDLE_TIMEOUT_SEC = 600;
    try {
      const profile = await store.getProfile(identity.workspaceId, identity.actorId, key);
      if (profile === null) return c.json({ error: 'profile not found' }, 404);

      // A re-login on an already-connected profile starts from its saved state, so the
      // operator lands on the site already logged in and only refreshes what expired.
      // Without this every "重新登录" began from a blank browser and looked like a logout.
      let initialState: SerializedBrowserState | undefined;
      if (profile.status === 'active') {
        const loaded = await store.loadDecryptedState(identity.workspaceId, identity.actorId, key);
        if (loaded?.state != null) initialState = loaded.state;
      }

      const handle = await provider.createSession({
        workspaceId: identity.workspaceId,
        ownerActorId: identity.actorId,
        mode: 'human_login',
        profileId: profile.id,
        ...(initialState === undefined ? {} : { initialState }),
        allowedDomains: profile.allowedDomains,
        initialUrl: profile.startUrl,
        viewport: { width: 1280, height: 800 },
        maxDurationSec: SESSION_MAX_DURATION_SEC,
        idleTimeoutSec: SESSION_IDLE_TIMEOUT_SEC,
      });
      let ticket;
      try {
        ticket = await provider.issueLiveViewTicket({
          sessionId: handle.sessionId,
          actorId: identity.actorId,
          workspaceId: identity.workspaceId,
          interactive: true,
          ttlSec: 60,
        });
      } catch (error) {
        // The container is already running; a failed ticket would otherwise leak it for the
        // full ten-minute session lifetime and burn a concurrency slot.
        await provider.releaseSession(handle.sessionId, 'ticket_issue_failed').catch(() => undefined);
        throw error;
      }
      return c.json({
        sessionId: handle.sessionId,
        embedUrl: ticket.embedUrl,
        // The login-window deadline, not the ticket's 60s handshake expiry: the UI counts this
        // down against the session, and the ticket is only consumed by the WebSocket upgrade.
        // Aligned with the container's idle reclamation so the countdown reaches zero exactly
        // when the session is reaped.
        expiresAt: new Date(Date.now() + SESSION_IDLE_TIMEOUT_SEC * 1000).toISOString(),
      });
    } catch (error) {
      return fail(c, error);
    }
  });

  // --- Issue a Live View ticket for an already-open session (path A: online in-place login) ---
  api.post('/sessions/:id/live-view-ticket', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;
    if (provider === undefined) return notConfigured(c);
    const identity = guard.identity as Identity;
    const sessionId = c.req.param('id');
    const handle = await provider.getSession(sessionId);
    if (handle === null) return c.json({ error: 'session not found' }, 404);
    if (handle.workspaceId !== identity.workspaceId || handle.ownerActorId !== identity.actorId) {
      return c.json({ error: 'forbidden' }, 403);
    }
    try {
      const ticket = await provider.issueLiveViewTicket({
        sessionId,
        actorId: identity.actorId,
        workspaceId: identity.workspaceId,
        interactive: true,
        ttlSec: 60,
      });
      return c.json({ sessionId, embedUrl: ticket.embedUrl, expiresAt: ticket.expiresAt });
    } catch (error) {
      return fail(c, error);
    }
  });

  // --- Resume a suspended browser-login checkpoint (path B): record the human resolution
  // and re-run the step, which injects the just-saved login state into a fresh container. ---
  api.post('/checkpoints/:runId/:nodeId/resume', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;
    const identity = guard.identity as Identity;
    const runId = c.req.param('runId');
    const nodeId = c.req.param('nodeId');

    const found = await deps.db.select().from(runs).where(eq(runs.id, runId)).limit(1);
    const row = found[0];
    if (row === undefined) return c.json({ error: 'run not found' }, 404);
    // Tenant isolation: knowing a run id must never be enough to approve someone else's run.
    if (row.workspaceId !== identity.workspaceId) {
      return c.json({ error: 'forbidden' }, 403);
    }
    const graph = row.graphSnapshot as GraphIR;
    const node = graph.nodes.find((candidate) => candidate.id === nodeId);
    if (node === undefined) return c.json({ error: 'node not found' }, 404);
    // Only a step can carry a browser login; an artifact node here is an attempt to answer an
    // ordinary approval through the wrong door.
    if (node.nodeType !== 'step') {
      return c.json({ error: 'node is not a step' }, 400);
    }

    const body = (await c.req.json().catch(() => ({}))) as { attempt?: unknown; profileKey?: unknown };
    const requestedAttempt = typeof body.attempt === 'number' ? body.attempt : undefined;

    // The checkpoint must actually exist in the run's event log. Without this check any
    // authenticated caller could inject an approval onto any step of any run.
    const events = await deps.eventBus.replayAfterSeq(runId, 0);
    const waitingCheckpoints = events.filter(
      (event) =>
        event.kind === 'checkpoint_waiting' &&
        event.nodeId === nodeId &&
        (requestedAttempt === undefined || event.attempt === requestedAttempt) &&
        event.payload['checkpointKind'] === 'browser_login',
    );
    const checkpoint = waitingCheckpoints.sort((a, b) => b.seq - a.seq)[0];
    if (checkpoint === undefined) {
      return c.json({ error: 'no pending browser-login checkpoint for this node' }, 409);
    }
    const attempt = checkpoint.attempt;

    // Single-statement replay guard. The approvals primary key is
    // `(runId, nodeId, attempt)`, so `ON CONFLICT DO NOTHING RETURNING` decides atomically
    // whether this call is the first — a double-click or a network retry gets 409 instead of
    // a second concurrent re-run. Never a `db.transaction()`: the cloud adapter has no
    // interactive transactions.
    const inserted = await deps.db
      .insert(approvals)
      .values({
        runId,
        nodeId,
        attempt,
        decision: 'approve',
        actorId: identity.actorId,
        idempotencyKey: `browser-resume-${runId}-${nodeId}-${String(attempt)}`,
      })
      .onConflictDoNothing()
      .returning({ idempotencyKey: approvals.idempotencyKey });
    if (inserted.length === 0) {
      return c.json({ error: 'this checkpoint has already been resumed', code: 'already_resumed' }, 409);
    }

    // Re-run the step (and its downstream) in a fresh run that injects the latest login state
    // via the browser profile. This is the "wake Inngest to re-run the StepNode" step.
    const nextRunId = randomUUID();
    try {
      await deps.durableRunner.runner.triggerRun({
        runId: nextRunId,
        graphSnapshot: graph,
        blackboardSnapshot: row.blackboardSnapshot as BlackboardSnapshot,
        startNodeIds: [nodeId],
        scope: 'downstream',
        baseRunId: runId,
      });
    } catch (error) {
      return fail(c, error);
    }
    return c.json({ ok: true, runId: nextRunId });
  });

  // --- Abandon a browser-login checkpoint. Two paths, one exit. ---
  //
  // Path A (session still waiting): release the browser container and let the tool's wait
  // resolve, so the operator is not stuck behind a login wall they have given up on.
  // Path B (already suspended): the container is gone; the record below is what clears it.
  // Either way a rejecting decision row removes the checkpoint from `pendingApprovals` and a
  // `node_aborted` event clears the step card, so nothing is left looking live.
  api.post('/checkpoints/:runId/:nodeId/abort', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;
    const identity = guard.identity as Identity;
    const runId = c.req.param('runId');
    const nodeId = c.req.param('nodeId');

    const found = await deps.db.select().from(runs).where(eq(runs.id, runId)).limit(1);
    const row = found[0];
    if (row === undefined) return c.json({ error: 'run not found' }, 404);
    if (row.workspaceId !== identity.workspaceId) {
      return c.json({ error: 'forbidden' }, 403);
    }
    const graph = row.graphSnapshot as GraphIR;
    const node = graph.nodes.find((candidate) => candidate.id === nodeId);
    if (node === undefined) return c.json({ error: 'node not found' }, 404);
    if (node.nodeType !== 'step') {
      return c.json({ error: 'node is not a step' }, 400);
    }

    const body = (await c.req.json().catch(() => ({}))) as { attempt?: unknown };
    const requestedAttempt = typeof body.attempt === 'number' ? body.attempt : undefined;

    // The checkpoint must exist, or any authenticated caller could conjure an abort onto an
    // arbitrary step. Same guard the resume route uses.
    const events = await deps.eventBus.replayAfterSeq(runId, 0);
    const checkpoint = events
      .filter(
        (event) =>
          event.kind === 'checkpoint_waiting' &&
          event.nodeId === nodeId &&
          (requestedAttempt === undefined || event.attempt === requestedAttempt) &&
          event.payload['checkpointKind'] === 'browser_login',
      )
      .sort((a, b) => b.seq - a.seq)[0];
    if (checkpoint === undefined) {
      return c.json({ error: 'no pending browser-login checkpoint for this node' }, 409);
    }
    const attempt = checkpoint.attempt;
    const suspended = checkpoint.payload['suspended'] === true;

    // A terminal event for this attempt means the checkpoint was already resolved (resumed,
    // finished or aborted). A late `abort` must not kill a container that is already running
    // the resumed step, nor append a second `node_aborted`. A step's own completion is
    // signalled either by a terminal event on the step node itself or — the normal path — by
    // `artifact_ready` on an artifact node the step produces (`step_to_artifact` edges).
    const producedIds = new Set(
      (graph.edges ?? [])
        .filter((edge) => edge.source === nodeId && edge.direction === 'step_to_artifact')
        .map((edge) => edge.target),
    );
    const terminalStepKinds = new Set<string>(['node_aborted', 'node_failed', 'node_succeeded']);
    const terminal = events.find(
      (event) =>
        event.attempt === attempt &&
        ((event.nodeId === nodeId && terminalStepKinds.has(event.kind)) ||
          (producedIds.has(event.nodeId) && event.kind === 'artifact_ready')),
    );
    if (terminal !== undefined) {
      return c.json({ error: 'this checkpoint has already been resolved', code: 'already_resolved' }, 409);
    }

    // Atomic decision gate. `ON CONFLICT DO NOTHING RETURNING` is the same race guard the
    // resume route uses: only the first caller to claim `(runId, nodeId, attempt)` proceeds to
    // release sessions and abort jobs; a concurrent resume or a double-click gets 409 instead
    // of having its live container killed out from under it.
    const inserted = await deps.db
      .insert(approvals)
      .values({
        runId,
        nodeId,
        attempt,
        decision: 'reject',
        actorId: identity.actorId,
        idempotencyKey: `browser-abort-${runId}-${nodeId}-${String(attempt)}`,
      })
      .onConflictDoNothing()
      .returning({ idempotencyKey: approvals.idempotencyKey });
    if (inserted.length === 0) {
      return c.json({ error: 'this checkpoint has already been decided', code: 'already_decided' }, 409);
    }

    // Path A: release the live container so the tool's wait resolves as `aborted` (not a
    // deferred `suspended_for_later`, which would re-publish a waiting checkpoint). Path B: no
    // live session, but calling this is harmless and also covers a session that outlived its
    // suspension.
    await deps.browserGateway
      ?.releaseJobSession(identity.workspaceId, runId, nodeId, attempt, 'login_aborted_by_operator')
      .catch(() => undefined);
    // A still-running sandbox job would otherwise keep burning tokens after the operator
    // gave up; abort it so the callback reports the step stopped rather than a success.
    const jobId = await deps.repository.getActiveJobId(runId, nodeId).catch(() => null);
    if (jobId !== null) {
      await deps.sandbox.abortJob(jobId).catch(() => undefined);
    }

    // Clear the step card with a terminal `node_aborted`. Re-read the event log first: the
    // snapshot taken before releasing the session may already be stale (the tool can publish a
    // checkpoint from its wake-up path), and publishing onto a taken `seq` is dropped by the
    // event bus's `ON CONFLICT DO NOTHING`. Always publish at `max(seq) + 1` of the *latest*
    // log.
    const latest = await deps.eventBus.replayAfterSeq(runId, 0).catch(() => events);
    const seq = latest.reduce((max, event) => Math.max(max, event.seq), 0) + 1;
    await deps.eventBus.publish(runId, {
      runId,
      nodeId,
      attempt,
      seq,
      ts: Date.now(),
      kind: 'node_aborted',
      payload: { reason: suspended ? 'login_aborted_by_operator' : 'login_abandoned' },
    });

    return c.json({ ok: true });
  });

  api.post('/sessions/:id/complete-login', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;
    if (store === undefined || provider === undefined) return notConfigured(c);
    const identity = guard.identity as Identity;
    const sessionId = c.req.param('id');
    const handle = await provider.getSession(sessionId);
    if (handle === null) return c.json({ error: 'session not found' }, 404);
    if (handle.workspaceId !== identity.workspaceId || handle.ownerActorId !== identity.actorId) {
      return c.json({ error: 'forbidden' }, 403);
    }

    const body = (await c.req.json().catch(() => ({}))) as { profileKey?: unknown };
    let profileKey = typeof body.profileKey === 'string' ? body.profileKey : undefined;
    if (profileKey === undefined && handle.profileId !== undefined) {
      const list = await store.listProfiles(identity.workspaceId, identity.actorId);
      profileKey = list.find((row) => row.id === handle.profileId)?.profileKey;
    }
    if (profileKey === undefined) return c.json({ error: 'profileKey could not be resolved' }, 400);

    const profile = await store.getProfile(identity.workspaceId, identity.actorId, profileKey);
    if (profile === null) return c.json({ error: 'profile not found' }, 404);
    // A session opened for profile A must not write its cookies over profile B: the body's
    // `profileKey` is caller-supplied, so the session's own binding has the final say.
    if (handle.profileId !== undefined && profile.id !== handle.profileId) {
      return c.json(
        { error: 'this session was opened for a different browser profile', code: 'profile_mismatch' },
        400,
      );
    }

    try {
      const state = await provider.exportState(sessionId);
      const saved = await store.saveEncryptedState({
        workspaceId: identity.workspaceId,
        ownerActorId: identity.actorId,
        profileKey,
        expectedVersion: profile.stateVersion,
        state,
      });

      // Path A (workflow run waiting on request_human_login): resume in place, keep the
      // session. Path 1 (settings pre-login): there is no waiter, so release the container.
      const resumed = gateway?.resumePendingLogin(sessionId) ?? false;
      if (!resumed) await provider.releaseSession(sessionId, 'login_completed');
      return c.json({ status: 'active', lastVerifiedAt: saved.lastVerifiedAt, resumed });
    } catch (error) {
      return fail(c, error);
    }
  });

  api.post('/sessions/:id/release', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;
    if (provider === undefined) return notConfigured(c);
    const identity = guard.identity as Identity;
    const sessionId = c.req.param('id');
    const handle = await provider.getSession(sessionId);
    if (handle !== null && (handle.workspaceId !== identity.workspaceId || handle.ownerActorId !== identity.actorId)) {
      return c.json({ error: 'forbidden' }, 403);
    }
    await provider.releaseSession(sessionId, 'operator_release');
    return c.json({ ok: true });
  });

  // --- Live View embed page (verify ticket but do not consume it; WS upgrade consumes) ---
  api.get('/sessions/:id/live-view', async (c) => {
    if (provider === undefined) return c.text('browser not configured', 503);
    const sessionId = c.req.param('id');
    const ticket = c.req.query('ticket') ?? '';
    const handle = await provider.getSession(sessionId);
    if (handle === null) return c.text('session not found', 404);
    try {
      provider.verifyLiveViewTicket(ticket, sessionId);
    } catch {
      return c.text('invalid or expired ticket', 401);
    }
    return renderLiveViewResponse({
      sessionId,
      castPath: `/api/browser/sessions/${encodeURIComponent(sessionId)}/cast`,
      ticket,
    });
  });

  return {
    api,
    attachWebSocket(server: Server): void {
      if (provider === undefined) return;
      const wss = new WebSocketServer({ noServer: true });
      /** Live sockets per session, so a release closes the viewer instead of leaking it. */
      const liveSockets = new Map<string, Set<WebSocket>>();

      function closeSocketsFor(sessionId: string): void {
        const set = liveSockets.get(sessionId);
        if (set === undefined) return;
        liveSockets.delete(sessionId);
        for (const socket of set) {
          try {
            socket.close(1000, 'session released');
          } catch {
            // already gone
          }
        }
      }

      // Releasing a session must stop streaming it. Without this the operator kept watching
      // (and clicking into) a container that had already been torn down.
      provider.onSessionReleased((sessionId) => closeSocketsFor(sessionId));

      server.on('upgrade', (request: IncomingMessage, socket: Duplex, head: Buffer) => {
        let sessionId: string;
        let ticket: string;
        try {
          const url = new URL(request.url ?? '/', 'http://x');
          const match = /^\/api\/browser\/sessions\/([^/]+)\/cast$/u.exec(url.pathname);
          if (match === null) return; // not a Live View upgrade; leave it alone
          sessionId = decodeURIComponent(match[1] ?? '');
          ticket = url.searchParams.get('ticket') ?? '';
        } catch {
          // `decodeURIComponent` throws URIError on a malformed escape such as `%E0%A4%A`, and
          // this listener is synchronous: an uncaught throw there took the whole control plane
          // down. A bad path just loses its socket.
          socket.destroy();
          return;
        }
        void startBridge(request, socket, head, sessionId, ticket);
      });

      async function startBridge(
        request: IncomingMessage,
        socket: Duplex,
        head: Buffer,
        sessionId: string,
        ticket: string,
      ): Promise<void> {
        try {
          if (provider === undefined) {
            socket.destroy();
            return;
          }
          const handle = await provider.getSession(sessionId);
          if (handle === null) {
            socket.destroy();
            return;
          }
          // Consume the one-time ticket bound to this session *and* its owner: a ticket minted
          // for another session of the same actor cannot be replayed here.
          const claims = await provider.consumeLiveViewTicket(
            ticket,
            sessionId,
            handle.ownerActorId,
            handle.workspaceId,
          );
          const page = await provider.pageFor(sessionId);
          const context = await provider.contextFor(sessionId);
          if (page === null || context === null) {
            socket.destroy();
            return;
          }
          wss.handleUpgrade(request, socket, head, (ws: WebSocket) => {
            // A bridge that fails to start must close its socket: an open, silent WebSocket
            // looks to the operator like a frozen browser.
            void runBridge(ws, page, context, sessionId, claims.interactive).catch(() => {
              try {
                ws.close(1011, 'live view bridge failed');
              } catch {
                // already gone
              }
            });
          });
        } catch {
          socket.destroy();
        }
      }

      async function runBridge(
        ws: WebSocket,
        page: NonNullable<Awaited<ReturnType<NonNullable<typeof provider>['pageFor']>>>,
        context: NonNullable<Awaited<ReturnType<NonNullable<typeof provider>['contextFor']>>>,
        sessionId: string,
        interactive: boolean,
      ): Promise<void> {
        const bridge = await createLiveViewBridge({
          context,
          page,
          sink: {
            onFrame: (jpegBase64) => {
              if (ws.readyState === ws.OPEN) {
                ws.send(JSON.stringify({ type: 'frame', data: jpegBase64 }));
              }
            },
          },
        });
        await bridge.start();

        const set = liveSockets.get(sessionId) ?? new Set<WebSocket>();
        set.add(ws);
        liveSockets.set(sessionId, set);

        const cleanup = (): void => {
          set.delete(ws);
          if (set.size === 0) liveSockets.delete(sessionId);
          void bridge.stop().catch(() => undefined);
        };

        // Remote input is a privilege of the ticket, not of the transport: a ticket minted with
        // `interactive: false` may watch, and must not be able to type or click.
        if (interactive) {
          ws.on('message', (raw: WebSocket.RawData) => {
            let message: unknown;
            try {
              message = JSON.parse(raw.toString());
            } catch {
              return;
            }
            void bridge.dispatchInput(message).catch(() => undefined);
          });
        }

        const onContextClose = (): void => {
          try {
            ws.close(1001, 'browser context closed');
          } catch {
            // already gone
          }
          cleanup();
        };
        context.on('close', onContextClose);

        ws.on('close', () => {
          context.off('close', onContextClose);
          cleanup();
        });
        ws.on('error', () => {
          context.off('close', onContextClose);
          try {
            ws.close();
          } catch {
            // already gone
          }
          cleanup();
        });
      }
    },
  };
}
