import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { and, desc, eq } from 'drizzle-orm';
import {
  approvals,
  artifacts as artifactsTable,
  nodeExecutions,
  runs,
  sandboxResults,
} from '@secondloop/db/schema';
import {
  SANDBOX_SIGNATURE_HEADER,
  equalText,
  hmacSha256Hex,
  parseContainerOutput,
} from '@secondloop/adapters-selfhost';
import type {
  AgentMutateRequest,
  AgentMutateResponse,
  ApprovalPayload,
  ArtifactEnvelope,
  CanvasStreamEvent,
  GraphIR,
  MutateWorkbenchRequest,
  MutateWorkbenchResponse,
  RunNodeState,
  RunNodeView,
  RunSummary,
  RunView,
  StartRunRequest,
  StartRunResponse,
  SubmitApprovalRequest,
  UndoWorkbenchRequest,
  UndoWorkbenchResponse,
  WorkbenchState,
} from '@secondloop/core';
import { canRun, validateGraph, validateTypes } from '@secondloop/core';
import type { Dependencies } from './deps.js';
import { listSkills } from './skills.js';
import {
  DraftMissing,
  RevisionConflict,
  agentMutate,
  artifactPreview,
  loadDraft,
  mutateDraft,
  undoDraft,
} from './workbench-routes.js';

/**
 * The control-plane HTTP surface.
 *
 * Every route is written against the frozen contract in `packages/core/src/api`, which
 * the browser bundle imports too — so a field renamed on one side fails the build on the
 * other instead of surfacing as a blank panel at runtime.
 */

export function createApiRoutes(deps: Dependencies): Hono {
  const api = new Hono();

  /** Resolve the caller, or answer 401. Self-hosted has one operator, but the shape is
   * the same as the cloud build so the routes do not need rewriting later. */
  const requireIdentity = async (context: {
    req: { raw: Request };
    json: (body: unknown, status?: 400 | 401 | 403 | 404 | 409 | 500) => Response;
  }) => {
    const identity = await deps.auth.verifyRequest(context.req.raw);
    if (identity === null) return { identity: null, response: context.json({ error: 'unauthorized' }, 401) };
    return { identity, response: null };
  };

  api.get('/workbench', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;

    try {
      return c.json(await loadDraft(deps));
    } catch (error) {
      // A fresh workspace legitimately has no draft yet. The client's job is to offer a
      // starting graph, so this is a 404 with a stable body rather than an error page.
      if (error instanceof DraftMissing) return c.json({ error: 'no draft' }, 404);
      throw error;
    }
  });

  /**
   * A batch of graph changes, applied atomically or previewed.
   *
   * `dryRun` returns the diff and the type diagnostics the batch *would* produce without
   * writing. It is the same code path as a real apply, so a preview can never promise
   * something the apply would refuse.
   */
  api.post('/workbench/mutations', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;

    const body = (await c.req.json()) as MutateWorkbenchRequest;
    if (!Array.isArray(body.mutations)) return c.json({ error: 'mutations required' }, 400);

    try {
      const result: MutateWorkbenchResponse = await mutateDraft(deps, {
        mutations: body.mutations,
        baseRevision: body.baseRevision,
        ...(body.dryRun === undefined ? {} : { dryRun: body.dryRun }),
        ...(body.label === undefined ? {} : { label: body.label }),
      });
      return c.json(result);
    } catch (error) {
      if (error instanceof DraftMissing) return c.json({ error: 'no draft' }, 404);
      if (error instanceof RevisionConflict) {
        return c.json({ error: 'revision_conflict', revision: error.revision }, 409);
      }
      // A structurally invalid batch is the operator's mistake, not a server fault: 400
      // with the reason, so the drawer can show it against the field they just changed.
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
  });

  api.post('/workbench/undo', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;

    const body = (await c.req.json()) as UndoWorkbenchRequest;
    try {
      const result: UndoWorkbenchResponse = await undoDraft(deps, body.baseRevision);
      return c.json(result);
    } catch (error) {
      if (error instanceof DraftMissing) return c.json({ error: 'no draft' }, 404);
      if (error instanceof RevisionConflict) {
        return c.json({ error: 'revision_conflict', revision: error.revision }, 409);
      }
      throw error;
    }
  });

  /**
   * The workbench's own agent, scoped to one node or the whole graph.
   *
   * It returns mutations, never a saved graph: the client previews them and posts back to
   * `/workbench/mutations`. A runtime-scoped request carries no mutations at all — it
   * carries the steering text, which belongs to the run, not the draft.
   */
  api.post('/workbench/agent', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;

    const body = (await c.req.json()) as AgentMutateRequest;
    if (typeof body.instruction !== 'string' || body.instruction.trim() === '') {
      return c.json({ error: 'instruction required' }, 400);
    }

    try {
      const result: AgentMutateResponse = await agentMutate(deps, {
        scope: body.scope,
        instruction: body.instruction,
        baseRevision: body.baseRevision,
      });
      // A runtime-scope reply is a steering instruction. Deliver it to the live container
      // here so the browser does not have to make a second call it could forget.
      if (result.steering !== undefined) {
        deps.queueSteering(result.steering.runId, result.steering.nodeId, result.steering.instruction);
      }
      return c.json(result);
    } catch (error) {
      if (error instanceof DraftMissing) return c.json({ error: 'no draft' }, 404);
      if (error instanceof RevisionConflict) {
        return c.json({ error: 'revision_conflict', revision: error.revision }, 409);
      }
      throw error;
    }
  });

  api.put('/workbench', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;

    const body = (await c.req.json()) as {
      graph: GraphIR;
      blackboard: WorkbenchState['blackboard'];
      positions: WorkbenchState['positions'];
      baseRevision?: number;
    };

    const saved = await deps.workbench.save({
      workspaceId: deps.config.workspaceId,
      graph: body.graph,
      blackboard: body.blackboard,
      positions: body.positions,
      ...(body.baseRevision === undefined ? {} : { baseRevision: body.baseRevision }),
      // Saving a whole draft from the client is an edit like any other, so it belongs on
      // the undo stack; otherwise "undo" would silently skip the biggest change of all.
      pushUndo: true,
      undoLabel: 'save draft',
    });

    if (!saved.ok) {
      // 409, not 200-with-a-flag: a stale save is a failed write, and the browser needs
      // to distinguish it from a save that landed.
      return c.json({ error: 'revision_conflict', revision: saved.revision }, 409);
    }
    return c.json({ revision: saved.revision, blackboard: body.blackboard });
  });

  api.post('/runs', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;

    const body = (await c.req.json().catch(() => ({}))) as StartRunRequest;

    const draft = await deps.workbench.load(deps.config.workspaceId);
    if (draft === null) return c.json({ error: 'no draft' }, 404);

    // The gate the canvas mirrors: a red connection blocks, a yellow one needs an explicit
    // acknowledgement. Letting a red graph through would start a run that is guaranteed to
    // feed a step an input it cannot read, and the failure would surface minutes later.
    const gate = canRun(draft.graph);
    if (!gate.ok) {
      const blocking = gate.reasons.filter((reason) => !isWarningOnly(draft.graph, reason));
      if (blocking.length > 0) {
        return c.json({ error: 'graph is not runnable', reasons: blocking }, 400);
      }
      if (body.acknowledgeWarnings !== true) {
        return c.json({ error: 'warnings not acknowledged', reasons: gate.reasons }, 409);
      }
    }

    const runId = randomUUID();

    // `triggerRun` writes the frozen snapshot row itself, and treats an existing row as
    // "already triggered" — so inserting here first would make it a silent no-op and the
    // event would never be sent.
    const startNodeIds =
      body.startNodeIds ??
      (body.fromNodeId === undefined ? undefined : [body.fromNodeId]);

    await deps.durableRunner.runner.triggerRun({
      runId,
      graphSnapshot: draft.graph,
      blackboardSnapshot: draft.blackboard,
      ...(startNodeIds === undefined ? {} : { startNodeIds }),
    });

    const response: StartRunResponse = { runId, status: 'queued' };
    return c.json(response, 201);
  });

  api.get('/runs', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;

    const rows = await deps.db
      .select()
      .from(runs)
      .where(eq(runs.workspaceId, deps.config.workspaceId))
      .orderBy(desc(runs.createdAt))
      .limit(50);

    const summaries: RunSummary[] = rows.map((row) => ({
      runId: row.id,
      graphId: row.graphId,
      status: row.status as RunSummary['status'],
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    }));
    return c.json(summaries);
  });

  api.get('/runs/:runId', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;

    const runId = c.req.param('runId');
    const view = await buildRunView(deps, runId);
    if (view === null) return c.json({ error: 'not found' }, 404);
    return c.json(view);
  });

  api.post('/runs/:runId/approvals', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;

    const runId = c.req.param('runId');
    const body = (await c.req.json()) as SubmitApprovalRequest;
    const nodeId = (body as SubmitApprovalRequest & { nodeId?: string }).nodeId;
    if (typeof nodeId !== 'string') return c.json({ error: 'nodeId required' }, 400);

    // A decision for a run that does not exist must not reach the durable layer: the
    // approvals table has no foreign key back to `runs`, so an unguarded signal inserts an
    // orphan row and answers 200 for a run nobody can see.
    if ((await buildRunView(deps, runId)) === null) {
      return c.json({ error: 'not found' }, 404);
    }

    // The attempt must come from the client: the panel knows which checkpoint it is
    // answering, and defaulting to 1 would let a decision for attempt 1 satisfy a wait for
    // attempt 2 after a rejection.
    const attempt = (body as { attempt?: number }).attempt;
    if (typeof attempt !== 'number') return c.json({ error: 'attempt required' }, 400);
    const decision: ApprovalPayload = {
      decision: body.decision,
      ...(body.selectedBranchNodeId === undefined
        ? {}
        : { selectedBranchNodeId: body.selectedBranchNodeId }),
      ...(body.annotations === undefined ? {} : { annotations: body.annotations }),
      ...(body.revisionInstruction === undefined
        ? {}
        : { revisionInstruction: body.revisionInstruction }),
      actorId: guard.identity.actorId,
      // Client-supplied when present so a double-click resolves to the same decision;
      // generated otherwise, because a missing key would let the same click apply twice.
      idempotencyKey: body.idempotencyKey ?? randomUUID(),
    };

    await deps.durableRunner.runner.sendHumanSignal(runId, nodeId, attempt, decision);
    return c.json({ ok: true });
  });

  /**
   * Two-tier correction. `hard` aborts the running container and re-runs the node with
   * the instruction folded into its `inputHash`; `soft` injects into the live agent and
   * costs nothing. Which one applies is the caller's choice, not an inference.
   */
  api.post('/runs/:runId/nodes/:nodeId/steer', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;

    const runId = c.req.param('runId');
    const nodeId = c.req.param('nodeId');
    const body = (await c.req.json()) as { instruction: string; mode?: 'soft' | 'hard' };

    const jobId = await deps.repository.getActiveJobId(runId, nodeId);
    if (jobId === null) return c.json({ error: 'node has no running job' }, 409);

    if (body.mode === 'hard') {
      await deps.sandbox.abortJob(jobId);
      await deps.sandbox.killJob(jobId);
    } else {
      // Soft steer: queue it for the container's next poll. The job keeps running, so
      // the work already done is not thrown away.
      deps.queueSteering(runId, nodeId, body.instruction);
    }
    return c.json({ ok: true });
  });

  /** Resume one node and everything downstream of it, without touching the rest. */
  api.post('/runs/:runId/nodes/:nodeId/rerun', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;

    const runId = c.req.param('runId');
    const nodeId = c.req.param('nodeId');

    const found = await deps.db.select().from(runs).where(eq(runs.id, runId)).limit(1);
    const row = found[0];
    if (row === undefined) return c.json({ error: 'not found' }, 404);

    const graph = row.graphSnapshot as GraphIR;
    if (!graph.nodes.some((node) => node.id === nodeId)) {
      return c.json({ error: 'unknown node' }, 404);
    }

    // Re-running a card is re-running *its producer*: the operator points at the artifact
    // they are unhappy with, and the work to redo is the step that wrote it. Seeding at the
    // artifact itself would skip that step and re-emit the same bytes.
    const producer = graph.edges.find(
      (edge) => edge.target === nodeId && edge.direction === 'step_to_artifact',
    )?.source;
    const seedId = producer ?? nodeId;

    const nextRunId = randomUUID();

    await deps.durableRunner.runner.triggerRun({
      runId: nextRunId,
      graphSnapshot: graph,
      blackboardSnapshot: row.blackboardSnapshot as WorkbenchState['blackboard'],
      startNodeIds: [seedId],
    });

    return c.json({ runId: nextRunId, status: 'queued' }, 201);
  });

  /**
   * Hard abort of one node's live container.
   *
   * Separate from `steer`: steering keeps the job and nudges it, aborting kills the work
   * and lets the run re-enter the node. The two are different operator intents and must
   * not be reachable only by a `mode` string a caller can mistype.
   */
  api.post('/runs/:runId/nodes/:nodeId/abort', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;

    const runId = c.req.param('runId');
    const nodeId = c.req.param('nodeId');

    // A missing run is a 404, not a 409: "there is no such run" and "this node is not
    // running" are different answers, and only the second one is worth retrying.
    if ((await buildRunView(deps, runId)) === null) {
      return c.json({ error: 'not found' }, 404);
    }

    const jobId = await deps.repository.getActiveJobId(runId, nodeId);
    if (jobId === null) return c.json({ error: 'node has no running job' }, 409);

    await deps.sandbox.abortJob(jobId);
    await deps.sandbox.killJob(jobId);
    return c.json({ ok: true });
  });

  /** Reconnect with `?afterSeq=`; the browser passes the highest seq it has applied. */
  api.get('/runs/:runId/events', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;

    const runId = c.req.param('runId');
    const afterSeq = Number(c.req.query('afterSeq') ?? '0');
    const events = await deps.eventBus.replayAfterSeq(runId, Number.isFinite(afterSeq) ? afterSeq : 0);
    return c.json(events);
  });

  /**
   * The live canvas stream.
   *
   * `EventSource` cannot set an Authorization header, so the operator token arrives as a
   * query parameter. It is checked against the same operator list as every other route;
   * a missing or wrong token is a plain 401 and the client stops retrying.
   *
   * Replay-then-subscribe is deliberate: the gap between `afterSeq` and the live tail is
   * closed by replaying first, so a reconnecting tab neither loses nor duplicates frames.
   */
  api.get('/runs/:runId/stream', async (c) => {
    const token = c.req.query('token') ?? '';
    if (token === '') return c.json({ error: 'unauthorized' }, 401);
    const identity = await deps.auth.verifyRequest(
      new Request(c.req.url, { headers: { authorization: `Bearer ${token}` } }),
    );
    if (identity === null) return c.json({ error: 'unauthorized' }, 401);

    const runId = c.req.param('runId');
    const afterSeq = Number(c.req.query('afterSeq') ?? '0');
    const backlog = await deps.eventBus.replayAfterSeq(
      runId,
      Number.isFinite(afterSeq) ? afterSeq : 0,
    );

    const encoder = new TextEncoder();
    let unsubscribe: () => void = () => {};
    let heartbeat: ReturnType<typeof setInterval> | null = null;

    const body = new ReadableStream<Uint8Array>({
      async start(controller) {
        const write = (event: unknown): void => {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
        };
        for (const event of backlog) write(event);

        unsubscribe = await deps.eventBus.subscribe(runId, (event) => {
          try {
            write(event);
          } catch {
            // The client went away between frames; `cancel` handles cleanup.
          }
        });

        // A comment frame keeps proxies from closing an idle connection.
        heartbeat = setInterval(() => {
          try {
            controller.enqueue(encoder.encode(': keep-alive\n\n'));
          } catch {
            // Ignore: the stream is already closing.
          }
        }, 15_000);
      },
      cancel() {
        unsubscribe();
        if (heartbeat !== null) clearInterval(heartbeat);
      },
    });

    return new Response(body, {
      headers: {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      },
    });
  });

  api.get('/runs/:runId/nodes/:nodeId/trace', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;

    const runId = c.req.param('runId');
    const nodeId = c.req.param('nodeId');
    const events: CanvasStreamEvent[] = (await deps.eventBus.replayAfterSeq(runId, 0)).filter(
      (event) => event.nodeId === nodeId,
    );
    return c.json({ nodeId, events });
  });

  api.get('/skills', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;
    return c.json(await listSkills(deps.config.skillsRoot));
  });

  /**
   * The real content of one artifact, for the card's preview.
   *
   * Text-like bodies are decoded here rather than in the browser: the browser cannot read
   * a `sl://` URI, and a signed URL for a 40KB markdown file would only be fetched to be
   * decoded again on the other side.
   */
  api.get('/artifacts/:artifactId/preview', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;

    const preview = await artifactPreview(deps, c.req.param('artifactId'));
    if (preview === null) return c.json({ error: 'not found' }, 404);
    return c.json(preview);
  });

  /**
   * Soft-steer intake for a running container. The sandbox polls this with its job token;
   * instructions are handed out once and then dropped, so a poller that reconnects does
   * not re-apply the same correction.
   */
  api.get('/internal/control', async (c) => {
    const authorization = c.req.header('authorization') ?? '';
    const token = authorization.startsWith('Bearer ') ? authorization.slice(7) : '';
    const claims = deps.verifyProxyToken(token);
    if (claims === null) return c.json({ error: 'unauthorized' }, 401);

    const instructions = deps.drainSteering(claims.runId, claims.nodeId);
    return c.json({ instructions });
  });

  /**
   * The sandbox callback. Signature-checked before the body is trusted, and idempotent
   * on `idempotencyKey` so a retried delivery from a container that already reported
   * cannot apply twice.
   */
  api.post('/internal/sandbox-callback', async (c) => {
    const raw = await c.req.text();
    const signature = c.req.header(SANDBOX_SIGNATURE_HEADER) ?? '';
    const body = JSON.parse(raw) as {
      runId: string;
      nodeId: string;
      attempt: number;
      idempotencyKey: string;
      status: 'succeeded' | 'failed' | 'timed_out' | 'aborted';
      logs?: string;
      artifacts?: unknown;
      usage?: { promptTokens?: number; completionTokens?: number; sandboxSeconds?: number; modelCalls?: number };
      error?: string;
    };

    // The secret is derived here, from the same inputs the dispatcher derived it from,
    // rather than read out of the body: the dispatcher signs with it but never ships it,
    // and trusting a body-supplied secret would let any caller sign its own request.
    const callbackSecret = `${deps.config.signingSecret}:${body.runId}:${body.nodeId}:${String(body.attempt)}`;
    const expected = `sha256=${hmacSha256Hex(callbackSecret, raw)}`;
    // Constant-time compare: a byte-by-byte early return would leak the expected digest
    // to a caller that can time the endpoint.
    if (!equalText(expected, signature)) {
      return c.json({ error: 'bad signature' }, 401);
    }

    // `body.artifacts` is what the dispatcher uploaded (storage URIs and all); `parsed` is
    // only the raw in-container manifest, which has paths but no storage location. Using
    // the parsed list here would drop every artifact on the floor.
    const parsed = parseContainerOutput(body.logs ?? '');
    const reported = Array.isArray(body.artifacts) ? body.artifacts : parsed.artifacts;
    await deps.durableRunner.runner.sendSandboxResult({
      runId: body.runId,
      nodeId: body.nodeId,
      attempt: body.attempt,
      idempotencyKey: body.idempotencyKey,
      status: body.status,
      artifacts: (reported ?? []) as ArtifactEnvelope[],
      ...(body.usage === undefined
        ? {}
        : {
            usage: {
              promptTokens: body.usage.promptTokens ?? 0,
              completionTokens: body.usage.completionTokens ?? 0,
              sandboxSeconds: body.usage.sandboxSeconds ?? 0,
              modelCalls: body.usage.modelCalls ?? 0,
            },
          }),
      ...(body.error === undefined ? {} : { error: body.error }),
    });

    return c.json({ ok: true });
  });

  return api;
}

async function buildRunView(deps: Dependencies, runId: string): Promise<RunView | null> {
  const found = await deps.db.select().from(runs).where(eq(runs.id, runId)).limit(1);
  const row = found[0];
  if (row === undefined) return null;

  const graph = row.graphSnapshot as GraphIR;
  const executions = await deps.db
    .select()
    .from(nodeExecutions)
    .where(eq(nodeExecutions.runId, runId));

  const resultRows = await deps.db
    .select()
    .from(sandboxResults)
    .where(eq(sandboxResults.runId, runId));

  const approvalRows = await deps.db.select().from(approvals).where(eq(approvals.runId, runId));

  // A fast node's artifact row is written inside a memoized Inngest step. If that step
  // replays, the `artifact_ready` event it emitted the first time is not re-emitted, so
  // the event log alone can show a finished node as still `running`. The artifact table is
  // the durable record, so it is consulted as the tie-breaker.
  const artifactRows = await deps.db.select().from(artifactsTable).where(eq(artifactsTable.runId, runId));

  const events = await deps.eventBus.replayAfterSeq(runId, 0);
  const lastSeq = events.reduce((max, event) => Math.max(max, event.seq), 0);

  const nodes: RunNodeView[] = await Promise.all(graph.nodes.map(async (node) => {
    const execution = executions.find((entry) => entry.nodeId === node.id);
    const result = resultRows.find((entry) => entry.nodeId === node.id);
    const reported = (result?.artifacts ?? []) as ArtifactEnvelope[];

    const awaiting = events.some(
      (event) => event.nodeId === node.id && event.kind === 'checkpoint_waiting',
    );
    const answered = approvalRows.some((entry) => entry.nodeId === node.id);

    // State is derived from the event log, which is the record the interpreter actually
    // writes. `node_executions` is a cache-fill table nothing populates per run, so
    // reading it alone reported every node as `queued` even after the run succeeded.
    //
    // The artifact table is keyed by the *artifact node*, which is what the interpreter
    // stamps. Looking it up by step id found nothing, so a finished node kept reporting
    // `queued` — the M1 leftover this lookup fixes.
    const recorded = artifactRows.find((entry) => entry.nodeId === node.id);
    const state =
      execution?.state ?? stateFromEvents(events, node.id, awaiting, answered, recorded !== undefined);
    const attemptForNode =
      execution?.attempt ??
      events.filter((event) => event.nodeId === node.id).reduce((max, event) => Math.max(max, event.attempt ?? 0), 0);

    // Prefer the durable row: the callback's artifact list is what the container reported,
    // while the row is what the control plane actually recorded and what a downstream step
    // will be handed.
    const primary = recorded === undefined ? reported[0] : toEnvelope(recorded);
    // The canvas needs a URL it can put straight into an <img>; the envelope only carries
    // a storage URI, which is not fetchable from a browser.
    const artifactUrl =
      primary === undefined || primary.type !== 'image'
        ? undefined
        : await deps.storage
            .getDownloadUrl(primary.storageUri.slice('sl://local/'.length))
            // The signature covers key+expiry, not the host, so the URL can be handed to
            // the browser as a path: it then resolves against whichever origin served the
            // SPA. The absolute form names the *sandbox-facing* host (e.g. app:3080),
            // which no browser can resolve.
            .then((url) => new URL(url).pathname + new URL(url).search)
            .catch(() => undefined);

    return {
      nodeId: node.id,
      state: state as RunNodeState,
      attempt: attemptForNode,
      ...(primary === undefined ? {} : { artifact: primary }),
      ...(artifactUrl === undefined ? {} : { artifactUrl }),
      ...(awaiting && !answered
        ? {
            awaitingApproval: {
              attempt: attemptForNode || 1,
              // The `branch` edges out of this node name exactly the candidates the
              // operator is allowed to pick between.
              branchCandidates: graph.edges
                .filter((edge) => edge.source === node.id && edge.kind === 'branch')
                .map((edge) => edge.target),
            },
          }
        : {}),
    };
  }));

  return {
    runId: row.id,
    workspaceId: row.workspaceId,
    graphId: row.graphId,
    graphVersion: row.graphVersion,
    // The stored column only records terminal transitions, so a run parked on a checkpoint
    // (or one that just started) would report the stale `queued` it was inserted with.
    // The node states are derived from events, so they are the authoritative summary.
    status: deriveRunStatus(row.status, nodes),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    nodes,
    lastSeq,
  };
}

/** A stored artifact row as the envelope the client renders. */
function toEnvelope(row: typeof artifactsTable.$inferSelect): ArtifactEnvelope {
  return {
    artifactId: row.id,
    runId: row.runId,
    nodeId: row.nodeId,
    attempt: row.attempt,
    inputHash: row.inputHash,
    type: row.type as ArtifactEnvelope['type'],
    summary: row.summary,
    storageUri: row.storageUri,
    sizeBytes: row.sizeBytes,
    origin: row.origin as ArtifactEnvelope['origin'],
    ...(row.manifestUri === null ? {} : { manifestUri: row.manifestUri }),
    ...(row.previewMeta === null
      ? {}
      : { previewMeta: row.previewMeta as Record<string, unknown> }),
  };
}

/**
 * Whether a `canRun` reason came from a yellow type diagnostic rather than a hard block.
 *
 * `canRun` flattens both into one string list, and the run gate has to tell them apart:
 * a red connection blocks unconditionally, a yellow one needs an acknowledgement. Matching
 * on the message text is what the diagnostic set actually offers, so the check re-derives
 * the diagnostic set and compares membership instead of pattern-matching prose.
 */
function isWarningOnly(graph: GraphIR, reason: string): boolean {
  const issues = new Set(validateGraph(graph).map((issue) => issue.message));
  if (issues.has(reason)) return false;
  return validateTypes(graph).some(
    (diagnostic) => diagnostic.message === reason && diagnostic.state === 'warning',
  );
}

/**
 * Reconstruct a node's lifecycle state from its stream events.
 *
 * The last phase-defining event wins: a node that started and then failed is `failed`,
 * not `running`. `checkpoint_waiting` means `waiting_approval` until a matching decision
 * exists. A node with no events never ran, which is what `queued` means.
 */
export function stateFromEvents(
  events: CanvasStreamEvent[],
  nodeId: string,
  awaiting: boolean,
  answered: boolean,
  hasRecordedArtifact: boolean,
): string {
  const own = events.filter((event) => event.nodeId === nodeId);
  const last = own[own.length - 1];
  if (last === undefined) return 'queued';
  // An artifact row means the node finished, whatever the log managed to record.
  if (hasRecordedArtifact && last.kind !== 'node_failed' && last.kind !== 'node_aborted') {
    return awaiting && !answered ? 'waiting_approval' : 'succeeded';
  }
  switch (last.kind) {
    case 'artifact_ready':
      return 'succeeded';
    case 'node_failed':
      return last.payload?.['reason'] === 'rejected' ? 'aborted' : 'failed';
    case 'node_aborted':
      return 'aborted';
    case 'checkpoint_waiting':
      return awaiting && !answered ? 'waiting_approval' : 'succeeded';
    case 'node_started':
      return 'running';
    case 'node_queued':
      return 'queued';
    default:
      // assistant_delta / tool_* mean the node is mid-flight.
      return 'running';
  }
}

/**
 * Summarise node states into the run-level status the canvas badges.
 *
 * A terminal stored status wins: once the run function has written `succeeded` or
 * `failed`, no derived state should override it. Before that, the nodes tell the story —
 * most importantly `waiting_approval`, which is exactly when the operator must act.
 */
function deriveRunStatus(
  stored: string,
  nodes: RunNodeView[],
): RunView['status'] {
  if (stored === 'succeeded' || stored === 'failed' || stored === 'aborted') {
    return stored;
  }
  if (nodes.some((node) => node.state === 'waiting_approval')) return 'waiting_approval';
  if (nodes.some((node) => node.state === 'failed')) return 'failed';
  if (nodes.some((node) => node.state === 'running')) return 'running';
  if (nodes.every((node) => node.state === 'succeeded' || node.state === 'skipped')) {
    return 'succeeded';
  }
  return 'queued';
}
