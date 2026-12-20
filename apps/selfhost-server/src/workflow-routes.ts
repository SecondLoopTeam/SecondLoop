import { randomUUID } from 'node:crypto';
import type { Hono } from 'hono';
import type {
  BlackboardSnapshot,
  CreateWorkflowRequest,
  CreateWorkflowResponse,
  GraphIR,
  ListWorkflowsResponse,
  ListWorkflowTemplatesResponse,
  WorkflowSummary,
} from '@secondloop/core';
import { computeBlackboardContentHash, mergeSharedSettings } from '@secondloop/core';
import type { WorkflowRow } from '@secondloop/db';
import type { Dependencies } from './deps.js';
import { listSkills } from './skills.js';
import { buildTemplateGraph, listTemplates, templatePositions } from './workflow-templates.js';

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

/**
 * A template has to arrive with a topic.
 *
 * `xhs-note-writer` answers `{"error": "no topic"}` when the blackboard is empty, by design:
 * it refuses to invent one. A template created on an empty blackboard therefore ran, produced
 * an error artifact, and looked broken. These are sample values the operator can see and edit
 * in the blackboard bar — not hidden defaults.
 */
function templateBlackboard(): BlackboardSnapshot {
  const entries = {
    topic: '冷萃咖啡液：冰箱里放一夜，早上直接喝',
    brandVoice: '通勤上班族的轻松口吻，短句，不夸张',
    bannedWords: '最好、第一、国家级',
  };
  return {
    version: 1,
    contentHash: computeBlackboardContentHash(entries, {}),
    entries,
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

    const blackboard: BlackboardSnapshot =
      body.seed === 'template'
        ? mergeSharedSettings(templateBlackboard(), {})
        : mergeSharedSettings(emptyBlackboard(), {});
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

    await deps.workflows.remove(deps.config.workspaceId, graphId);
    // The response carries the new active id so the client does not have to re-list to
    // find out which workflow it just fell back to.
    return c.json(await listResponse(deps));
  });
}
