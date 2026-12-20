import { randomUUID } from 'node:crypto';
import type { Hono } from 'hono';
import type {
  BlackboardSnapshot,
  CreateWorkflowRequest,
  CreateWorkflowResponse,
  GraphIR,
  ListWorkflowsResponse,
  ListWorkflowTemplatesResponse,
  SharedAssetMeta,
  WorkflowSummary,
} from '@secondloop/core';
import {
  applyMutationsLenient,
  computeBlackboardContentHash,
  mergeSharedSettings,
  MutationError,
} from '@secondloop/core';
import type { WorkflowRow } from '@secondloop/db';
import type { Dependencies } from './deps.js';
import { proposeMutations } from './agent.js';
import { listSkills } from './skills.js';
import { mergeBlackboard, readBrowserProfiles } from './workbench-routes.js';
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

function tailOfAssetUri(assetUri: string): string {
  const withoutQuery = assetUri.split(/[?#]/u)[0] ?? assetUri;
  const segments = withoutQuery.split('/');
  const tail = segments[segments.length - 1] ?? '';
  return tail === '' ? assetUri : tail;
}

/**
 * Turn a one-sentence build's reference attachments into shared asset metadata + the compat
 * `assetUris` view (Issue #33).
 *
 * The display file name (when present, else the URI's last segment) is both the `slotId` and
 * the `assetUris` key, so downstream steps can refer to the file by a name the operator
 * recognises. Same-name entries keep the last one, but the key keeps its original position
 * (the newer file replaces the bytes, not the slot). Crucially the attachment's
 * `mimeType` / `sizeBytes` travel into `assets` instead of being dropped, so the model and the
 * UI can show readable metadata and future upload flows have the content hash hook. Non-array
 * or malformed entries are ignored rather than failing the whole creation.
 */
function attachmentAssets(raw: unknown): {
  assets: SharedAssetMeta[];
  assetUris: Record<string, string>;
} {
  if (!Array.isArray(raw)) return { assets: [], assetUris: {} };
  const byName = new Map<string, SharedAssetMeta>();
  const assetUris: Record<string, string> = {};
  for (const item of raw) {
    if (typeof item !== 'object' || item === null) continue;
    const entry = item as Record<string, unknown>;
    const assetUri = typeof entry.assetUri === 'string' ? entry.assetUri.trim() : '';
    if (assetUri === '') continue;
    const rawName = typeof entry.name === 'string' ? entry.name.trim() : '';
    const name = rawName === '' ? tailOfAssetUri(assetUri) : rawName;
    const asset: SharedAssetMeta = { slotId: name, name, uploaded: true, uri: assetUri };
    if (typeof entry.mimeType === 'string' && entry.mimeType !== '') {
      asset.mimeType = entry.mimeType;
    }
    if (typeof entry.sizeBytes === 'number' && Number.isFinite(entry.sizeBytes)) {
      asset.sizeBytes = entry.sizeBytes;
    }
    // `Map.set` keeps the first insertion position on overwrite, so the name stays where it
    // first appeared while the latest attachment wins the bytes.
    byName.set(name, asset);
    assetUris[name] = assetUri;
  }
  return { assets: [...byName.values()], assetUris };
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
    // Shared settings a one-sentence build starts from: attachment files become uploaded
    // shared assets, then the model's own `setBlackboard` payload is merged on top. Persisting
    // this (instead of rebuilding an empty blackboard) is what stops the build dropping the
    // shared params/assets the model produced.
    let agentBlackboard: BlackboardSnapshot = emptyBlackboard();
    if (body.seed === 'agent') {
      const attachment = attachmentAssets(body.attachments);
      agentBlackboard = mergeBlackboard(emptyBlackboard(), [
        { kind: 'setBlackboard', assets: attachment.assets, assetUris: attachment.assetUris },
      ]);
      const baseInstruction =
        typeof body.instruction === 'string' && body.instruction !== ''
          ? body.instruction
          : name;
      const referenceNames = attachment.assets.map((asset) => asset.name);
      // The agent prompt reads blackboard entries, not `assetUris`, so name the references
      // in the instruction too. Without this the model cannot tell that files were attached.
      const instruction =
        referenceNames.length === 0
          ? baseInstruction
          : `${baseInstruction}\n参考素材：${referenceNames.join('、')}`;
      // A failed proposal must not leave a half-created workflow behind: the row is written
      // after this block, so answering 502 here means the operator retries a clean slate
      // instead of finding an empty canvas they did not ask for. The message is passed
      // through because "the model returned nothing" is actionable and a bare 500 is not.
      let proposed;
      try {
        proposed = await proposeMutations({
          llmGateway: deps.llmGateway,
          config: deps.config,
          graph,
          blackboard: agentBlackboard,
          skills: await listSkills(deps.config.skillsRoot),
          scope: { kind: 'graph' },
          instruction,
          browserProfiles: await readBrowserProfiles(deps),
        });
      } catch (cause: unknown) {
        const message = cause instanceof Error ? cause.message : String(cause);
        // The home page renders this `error` verbatim, so an English upstream message
        // ("Internal Server Error", "fetch failed", "429 ...") must never reach it. Keep the
        // raw text in the server log and answer a clear Chinese sentence; a message that is
        // already Chinese (our own "模型没有返回任何内容") is safe to pass through.
        if (!/[\u4e00-\u9fff]/u.test(message)) {
          console.error('[workflow] proposeMutations failed', { message });
          return c.json({ error: '模型服务调用失败，请检查模型配置或网络后重试' }, 502);
        }
        return c.json({ error: message }, 502);
      }
      // An empty proposal is not success: the model returned valid JSON but no mutation, or
      // an unparseable reply folded to `[]`. Silently creating a blank workflow left the
      // operator on an empty canvas that looked like a generated one — answer 400 instead.
      if (proposed.mutations.length === 0) {
        return c.json({ error: '模型没有生成有效工作流，请重试或换一个模型' }, 400);
      }
      // The proposal is applied here rather than handed back as mutations: a workflow that
      // exists but whose canvas is still empty would be indistinguishable from `blank`, and
      // the client would have to run a second round trip to make it real.
      //
      // Lenient on purpose: a model that wires a step and then hangs `setApproval` on that
      // step (or emits an empty approval no-op) used to throw a MutationError and 500 the
      // whole one-sentence build. Those wrong-node-kind mistakes are skipped; anything else
      // still fails.
      let applied;
      try {
        applied = applyMutationsLenient(emptyGraph(graphId), proposed.mutations);
      } catch (cause: unknown) {
        if (cause instanceof MutationError) {
          // The proposal itself is unusable — answer in Chinese (4xx), never a raw English
          // MutationError as a 500. Log the exact rejection and the mutations that caused it
          // so a support engineer can see what the model emitted without changing the reply.
          console.error('[workflow] agent proposal rejected by applyMutations', {
            graphId,
            message: cause.message,
            mutations: proposed.mutations,
          });
          return c.json({ error: '模型返回的方案无法应用，请调整需求后重试。' }, 400);
        }
        throw cause;
      }
      graph = applied.graph;
      // Preserve the shared settings the model emitted (params/entries/assets/slots) instead of
      // overwriting them with an empty blackboard. `mergeBlackboard` normalises to V2, rejects
      // any secret written into `entries`, and recomputes the content hash + version.
      try {
        agentBlackboard = mergeBlackboard(agentBlackboard, proposed.mutations);
      } catch (cause: unknown) {
        if (cause instanceof MutationError) {
          console.error('[workflow] setBlackboard rejected', { graphId, message: cause.message });
          return c.json({ error: '模型返回的共享设定无法应用，请调整需求后重试。' }, 400);
        }
        throw cause;
      }
      if (applied.skipped.length > 0) {
        // Record what the lenient apply dropped so a support engineer can see why a node the
        // model named never appeared, without changing the operator-facing response.
        console.warn('[workflow] skipped lenient mutations', {
          graphId,
          skipped: applied.skipped.map((entry) => ({
            kind: entry.mutation.kind,
            nodeId: 'nodeId' in entry.mutation ? entry.mutation.nodeId : undefined,
            reason: entry.reason,
          })),
        });
      }
      // If every mutation was skipped the canvas is empty, which is the same "workflow
      // exists but has nothing in it" trap as a blank seed. Answer a friendly 4xx instead.
      if (applied.skipped.length > 0 && graph.nodes.length === 0) {
        return c.json(
          { error: '模型没能生成可用的步骤（部分修改无法应用），请补充更具体的需求后重试。' },
          400,
        );
      }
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
        : body.seed === 'agent'
          ? agentBlackboard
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
      ...(body.seed === 'agent' ? { graph } : {}),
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
