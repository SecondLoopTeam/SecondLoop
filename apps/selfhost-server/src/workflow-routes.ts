import { randomUUID } from 'node:crypto';
import { and, desc, eq } from 'drizzle-orm';
import type { Hono } from 'hono';
import { frozenLists, runs } from '@secondloop/db/schema';
import type {
  BlackboardSnapshot,
  CreateWorkflowRequest,
  CreateWorkflowResponse,
  FrozenListSummary,
  GraphIR,
  ImportWorkflowResult,
  ListFrozenListsResponse,
  ListWorkflowsResponse,
  ListWorkflowTemplatesResponse,
  ModelView,
  ProviderView,
  WorkflowSummary,
} from '@secondloop/core';
import { computeBlackboardContentHash, mergeSharedSettings } from '@secondloop/core';
import type { WorkflowRow } from '@secondloop/db';
import type { Dependencies } from './deps.js';
import { listSkills } from './skills.js';
import { buildTemplateGraph, listTemplates, templatePositions } from './workflow-templates.js';
import { deleteRunCascade } from './run-cleanup.js';
import {
  WorkflowImportError,
  buildWorkflowExportV2,
  planWorkflowImport,
} from './workflow-export.js';

/**
 * The workflow switcher's four routes.
 *
 * A workflow *is* a `GraphIR.graphId` — there is no second identifier, so every route here
 * is a thin layer over `WorkflowStore` plus the draft it addresses. The one piece of real
 * logic is creation: a new workflow must arrive with a draft already in place, because a
 * graph with no draft row is a workflow the workbench cannot open.
 */

/** A brand-new, empty canvas. The agent path replaces this with a proposed graph. */
function emptyGraph(graphId: string): GraphIR {
  return {
    graphId,
    version: 1,
    nodes: [],
    edges: [],
    blackboardSchemaVersion: 1,
  };
}

function emptyBlackboard(): BlackboardSnapshot {
  return {
    version: 1,
    contentHash: computeBlackboardContentHash({}, {}),
    entries: {},
    assetUris: {},
  };
}

function toSummary(row: WorkflowRow): WorkflowSummary {
  return {
    graphId: row.graphId,
    name: row.name,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    nodeCount: row.nodeCount,
  };
}

async function listResponse(deps: Dependencies): Promise<ListWorkflowsResponse> {
  const rows = await deps.workflows.list(deps.config.workspaceId);
  const latest = rows[0];
  return {
    workflows: rows.map(toSummary),
    // The list is ordered by `updated_at` descending, so the first row *is* the fallback a
    // request without a graphId resolves to. Reading it here keeps the two in agreement by
    // construction instead of by a second query that could disagree.
    activeGraphId: latest === undefined ? null : latest.graphId,
  };
}

/**
 * The operator's website-account connections now live in `workbench-routes.ts` as
 * `readBrowserProfiles`, shared with the drawer's one-shot mutate and the streaming chat.
 */
/** A pasted export document is at most a few hundred KB; 4 MB leaves ample headroom. */
const MAX_IMPORT_BODY_BYTES = 4 * 1024 * 1024;

/**
 * Read a request body up to `maxBytes`, aborting the stream rather than buffering a hostile
 * payload. Returns `ok: false` as soon as the declared length (or the bytes seen) exceed the cap.
 */
async function readBodyWithLimit(
  request: Request,
  maxBytes: number,
): Promise<{ ok: true; text: string } | { ok: false }> {
  const declared = request.headers.get('content-length');
  if (declared !== null) {
    const length = Number(declared);
    if (Number.isFinite(length) && length > maxBytes) return { ok: false };
  }
  const body = request.body;
  if (body === null) return { ok: true, text: '' };
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value === undefined) continue;
    received += value.byteLength;
    if (received > maxBytes) {
      await reader.cancel().catch(() => {});
      return { ok: false };
    }
    chunks.push(value);
  }
  const merged = new Uint8Array(received);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, text: new TextDecoder().decode(merged) };
}

export function registerWorkflowRoutes(api: Hono, deps: Dependencies): void {
  const requireIdentity = async (context: {
    req: { raw: Request };
    json: (body: unknown, status?: 400 | 401 | 403 | 404 | 409 | 500) => Response;
  }) => {
    const identity = await deps.auth.verifyRequest(context.req.raw);
    if (identity === null) {
      return { identity: null, response: context.json({ error: 'unauthorized' }, 401) };
    }
    return { identity, response: null };
  };

  api.get('/workflows', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;
    return c.json(await listResponse(deps));
  });

  /**
   * The ready-made pipelines an empty workspace can start from. Only templates whose every
   * skill currently exists under `skills/` are returned, so the list can never offer a
   * combination that would fail at create time.
   */
  api.get('/workflow-templates', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;
    const response: ListWorkflowTemplatesResponse = {
      templates: listTemplates(await listSkills(deps.config.skillsRoot)),
    };
    return c.json(response);
  });

  api.post('/workflows', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;

    const body = (await c.req.json().catch(() => ({}))) as Partial<CreateWorkflowRequest>;
    const name = typeof body.name === 'string' && body.name !== '' ? body.name : '未命名工作流';
    const graphId = randomUUID();

    let graph = emptyGraph(graphId);
    if (body.seed === 'agent') {
      // AI workflow creation now runs as a resumable background build job (Issue #35). The
      // old synchronous in-request build path is retired so blank/template stay byte-for-byte
      // unchanged; the client must submit through the build-job API instead.
      return c.json({ error: '请使用 /api/build-jobs 创建 AI 工作流' }, 400);
    }

    if (body.seed === 'template') {
      // A template is instantiated from the skills that exist right now, so a template whose
      // skills are gone answers 400 rather than creating a graph with a dangling step.
      if (typeof body.templateId !== 'string' || body.templateId === '') {
        return c.json({ error: 'templateId is required for seed: template' }, 400);
      }
      try {
        graph = buildTemplateGraph(body.templateId, graphId, await listSkills(deps.config.skillsRoot));
      } catch (cause: unknown) {
        return c.json({ error: cause instanceof Error ? cause.message : String(cause) }, 400);
      }
    }

    // No shipped template carries sample blackboard values any more (Issue #42 removed the
    // built-in content skills), so a template draft starts from the same empty blackboard as
    // a blank one.
    const blackboard: BlackboardSnapshot =
      mergeSharedSettings(emptyBlackboard(), {});
    // Index first: the draft row is unreachable without it, and `save` writes the draft and
    // its undo baseline in two statements that assume the workflow exists.
    await deps.workflows.create({ workspaceId: deps.config.workspaceId, graphId, name });
    await deps.workbench.save({
      workspaceId: deps.config.workspaceId,
      graphId,
      graph,
      blackboard,
      positions: body.seed === 'template' ? templatePositions(graph) : {},
    });

    const response: CreateWorkflowResponse = {
      workflow: {
        graphId,
        name,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        nodeCount: graph.nodes.length,
      },
    };
    return c.json(response, 201);
  });

  /**
   * Frozen intermediate lists of one workflow, newest first (Issue #52 stage B R1).
   *
   * The frozen_lists row has no graphId of its own: it belongs to the workflow of the run it
   * was frozen from. Joining runs keeps the endpoint workspace-scoped and makes a deleted
   * source run's lists disappear with it.
   */
  api.get('/workflows/:graphId/frozen-lists', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;

    const graphId = c.req.param('graphId');
    const rows = await deps.db
      .select({
        id: frozenLists.id,
        graphId: runs.graphId,
        nodeId: frozenLists.sourceNodeId,
        count: frozenLists.itemCount,
        sourceRunId: frozenLists.sourceRunId,
        createdAt: frozenLists.createdAt,
      })
      .from(frozenLists)
      .innerJoin(runs, eq(frozenLists.sourceRunId, runs.id))
      .where(
        and(
          eq(frozenLists.workspaceId, deps.config.workspaceId),
          eq(runs.workspaceId, deps.config.workspaceId),
          eq(runs.graphId, graphId),
        ),
      )
      .orderBy(desc(frozenLists.createdAt));

    const lists: FrozenListSummary[] = rows.map((row) => ({
      id: row.id,
      frozenListId: row.id,
      graphId: row.graphId,
      nodeId: row.nodeId,
      count: row.count,
      sourceRunId: row.sourceRunId,
      createdAt: row.createdAt.toISOString(),
    }));
    return c.json({ lists } satisfies ListFrozenListsResponse);
  });

  /**
   * Credential-free v2 export of one workflow. Model bindings are replaced by public model
   * requirements (`{kind, modelKey, displayName, capabilities}`) and the private channel
   * catalogue is never serialised, so no API key, base URL or local model id can leave.
   */
  api.get('/workflows/:graphId/export', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;

    const graphId = c.req.param('graphId');
    const workflow = await deps.workflows.get(deps.config.workspaceId, graphId);
    if (workflow === null) return c.json({ error: 'not found' }, 404);
    const draft = await deps.workbench
      .load(deps.config.workspaceId, graphId)
      .catch(() => null);
    if (draft === null) return c.json({ error: 'not found' }, 404);

    const models: ModelView[] =
      deps.catalog === undefined ? [] : await deps.catalog.listModels();
    const providers: ProviderView[] =
      deps.catalog === undefined
        ? []
        : await deps.catalog.listProviders().catch(() => []);
    const document = buildWorkflowExportV2({
      name: workflow.name,
      graph: draft.graph,
      blackboard: draft.blackboard,
      positions: draft.positions,
      catalogModels: models,
      catalogProviders: providers,
    });
    return c.json(document, 200, {
      'content-disposition': `attachment; filename="workflow.json"; filename*=UTF-8''${encodeURIComponent(`${workflow.name}.json`)}`,
    });
  });

  /**
   * Import a v1/v2 workflow export as a brand-new workflow. v2 requirements are auto-matched
   * against enabled local models by `kind + modelKey`; unmatched requirements are reported in
   * `unmapped` and can be bound (or pointed back at the default with `null`) through `remap`.
   */
  api.post('/workflows/import', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;

    const bodyResult = await readBodyWithLimit(c.req.raw, MAX_IMPORT_BODY_BYTES);
    if (!bodyResult.ok) {
      return c.json({ error: '导入文件过大，最大支持 4MB' }, 413);
    }
    let rawBody: unknown;
    try {
      rawBody = JSON.parse(bodyResult.text);
    } catch {
      rawBody = null;
    }
    if (rawBody === null || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
      return c.json({ error: '导入请求体必须是 JSON 对象' }, 400);
    }
    const body = rawBody as { export?: unknown; remap?: unknown; dryRun?: unknown };
    const models: ModelView[] =
      deps.catalog === undefined ? [] : await deps.catalog.listModels();
    const providers: ProviderView[] =
      deps.catalog === undefined
        ? []
        : await deps.catalog.listProviders().catch(() => []);

    let plan: ReturnType<typeof planWorkflowImport>;
    try {
      plan = planWorkflowImport({
        rawExport: body.export,
        remap: body.remap,
        models,
        providers,
      });
    } catch (error) {
      if (error instanceof WorkflowImportError) {
        return c.json(
          {
            error: error.message,
            ...(error.code === undefined ? {} : { code: error.code }),
          },
          error.status,
        );
      }
      throw error;
    }

    const graphId = randomUUID();
    // Dry run: every check above (and `planWorkflowImport`) already ran, so the response is the
    // exact same shape a real import returns — minus the create/save. The `graphId` is a
    // throwaway: nothing is persisted, and the `dryRun: true` marker tells the caller so.
    if (body.dryRun === true) {
      const preview: ImportWorkflowResult = {
        graphId,
        name: plan.name,
        matched: plan.matched,
        unmapped: plan.unmapped,
        dryRun: true,
      };
      return c.json(preview, 200);
    }

    const graph: GraphIR = { ...plan.graph, graphId };
    await deps.workflows.create({
      workspaceId: deps.config.workspaceId,
      graphId,
      name: plan.name,
    });
    await deps.workbench.save({
      workspaceId: deps.config.workspaceId,
      graphId,
      graph,
      blackboard: plan.blackboard,
      positions: plan.positions,
    });
    const response: ImportWorkflowResult = {
      graphId,
      name: plan.name,
      matched: plan.matched,
      unmapped: plan.unmapped,
    };
    return c.json(response, 201);
  });

  api.put('/workflows/:graphId', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;

    const graphId = c.req.param('graphId');
    const body = (await c.req.json().catch(() => ({}))) as { name?: unknown };
    if (typeof body.name !== 'string' || body.name === '') {
      return c.json({ error: 'name required' }, 400);
    }

    const existing = await deps.workflows.get(deps.config.workspaceId, graphId);
    if (existing === null) return c.json({ error: 'not found' }, 404);

    // `rename` deliberately does not touch `updated_at`: renaming is not editing, and
    // bumping it would silently move the "workflow you were last editing" fallback.
    await deps.workflows.rename(deps.config.workspaceId, graphId, body.name);
    return c.json(await listResponse(deps));
  });

  api.delete('/workflows/:graphId', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;

    const graphId = c.req.param('graphId');
    const existing = await deps.workflows.get(deps.config.workspaceId, graphId);
    if (existing === null) return c.json({ error: 'not found' }, 404);

    // Cascade every run under this workflow through the *same* per-run cleanup the single
    // DELETE uses (Issue #52): storage objects, host workdirs and the run's child rows, then
    // the run row. Doing it here, before the draft/index are removed, is what stops deleting a
    // workflow from stranding its runs' objects and workdirs. A locked run is still removed —
    // deleting the workflow is an explicit destructive act, unlike the retention sweep.
    const runRows = await deps.db
      .select({ id: runs.id })
      .from(runs)
      .where(
        and(
          eq(runs.workspaceId, deps.config.workspaceId),
          eq(runs.graphId, graphId),
        ),
      );
    for (const run of runRows) {
      await deleteRunCascade(
        { db: deps.db, storage: deps.storage, workdirRoot: deps.config.workdirRoot },
        run.id,
      );
    }

    await deps.workflows.remove(deps.config.workspaceId, graphId);
    // The response carries the new active id so the client does not have to re-list to
    // find out which workflow it just fell back to.
    return c.json(await listResponse(deps));
  });
}
