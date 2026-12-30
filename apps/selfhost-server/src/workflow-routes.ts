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
  GraphMutation,
  ImportWorkflowResult,
  ListFrozenListsResponse,
  ListWorkflowsResponse,
  ListWorkflowTemplatesResponse,
  ModelView,
  ProviderView,
  StepNode,
  TypeDiagnostic,
  WorkflowSummary,
} from '@secondloop/core';
import {
  computeBlackboardContentHash,
  mergeSharedSettings,
  validateGraph,
  validateTypes,
} from '@secondloop/core';
import type { WorkflowRow } from '@secondloop/db';
import type { Dependencies } from './deps.js';
import { listSkills } from './skills.js';
import { buildTemplateGraph, listTemplates, templatePositions } from './workflow-templates.js';
import { deleteRunCascade } from './run-cleanup.js';
import {
  findForbiddenAgentPayload,
  validateEnvBindingKinds,
  validateProposalAccountBindings,
  validateStepConfigForAgent,
} from './graph-mutation-contract.js';
import { SkillEvolutionGateError } from './skill-evolve-guard.js';
import {
  assertScriptsPassStaticGates,
  loadEnvironmentAndAccountSummaries,
  validateBlackboardForStore,
} from './workbench-routes.js';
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


function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Issue #203 review: validate the imported graph's basic node/port/edge shape BEFORE
 * `planWorkflowImport` and `validateGraph`. `planWorkflowImport` only asserts the top-level
 * arrays, while topology validation assumes e.g. a step's `outputs` is an array and reads
 * `.length`; a malformed document must be a stable 400, never a 500.
 *
 * Returns a readable message or `null` (missing/invalid top-level fields are left to
 * `planWorkflowImport`'s own structured `WorkflowImportError`).
 */
function validateImportedDataTypeShape(value: unknown, path: string): string | null {
  if (!isPlainObject(value)) return `${path} 必须是对象`;
  if (typeof value['media'] !== 'string' || value['media'].trim() === '') {
    return `${path}.media 必须是非空字符串`;
  }
  if (value['cardinality'] !== 'single' && value['cardinality'] !== 'list') {
    return `${path}.cardinality 必须是 single 或 list`;
  }
  if (value['requiredFields'] !== undefined && !isPlainObject(value['requiredFields'])) {
    return `${path}.requiredFields 必须是对象`;
  }
  const mediaConstraints = value['mediaConstraints'];
  if (mediaConstraints !== undefined) {
    if (!isPlainObject(mediaConstraints)) return `${path}.mediaConstraints 必须是对象`;
    if (
      mediaConstraints['aspectRatio'] !== undefined &&
      typeof mediaConstraints['aspectRatio'] !== 'string'
    ) {
      return `${path}.mediaConstraints.aspectRatio 必须是字符串`;
    }
    if (
      mediaConstraints['mimeTypes'] !== undefined &&
      !Array.isArray(mediaConstraints['mimeTypes'])
    ) {
      return `${path}.mediaConstraints.mimeTypes 必须是数组`;
    }
  }
  if (value['elementType'] !== undefined) {
    return validateImportedDataTypeShape(value['elementType'], `${path}.elementType`);
  }
  return null;
}

function validateImportedGraphShape(rawExport: unknown): string | null {
  if (!isPlainObject(rawExport)) return null;
  const graphRaw = rawExport['graph'];
  if (!isPlainObject(graphRaw)) return null;
  const nodesRaw = graphRaw['nodes'];
  if (!Array.isArray(nodesRaw)) return null;
  const edgesRaw = graphRaw['edges'];
  if (edgesRaw !== undefined && !Array.isArray(edgesRaw)) {
    return 'graph.edges 必须是数组';
  }
  for (let index = 0; index < nodesRaw.length; index += 1) {
    const node = nodesRaw[index];
    const where = `graph.nodes[${String(index)}]`;
    if (!isPlainObject(node)) return `${where} 必须是对象`;
    const nodeId = node['id'];
    if (typeof nodeId !== 'string' || nodeId.trim() === '') {
      return `${where}.id 必须是非空字符串`;
    }
    const nodeType = node['nodeType'];
    if (nodeType !== 'artifact' && nodeType !== 'step') {
      return `${where}.nodeType 必须是 artifact 或 step`;
    }
    if (nodeType === 'artifact') {
      const dataTypeError = validateImportedDataTypeShape(
        node['dataType'],
        `节点「${nodeId}」的 dataType`,
      );
      if (dataTypeError !== null) return dataTypeError;
      continue;
    }
    for (const side of ['inputs', 'outputs'] as const) {
      const ports = node[side];
      if (!Array.isArray(ports)) {
        return `节点「${nodeId}」的 ${side} 必须是数组`;
      }
      for (let portIndex = 0; portIndex < ports.length; portIndex += 1) {
        const port = ports[portIndex];
        if (!isPlainObject(port)) {
          return `节点「${nodeId}」的 ${side}[${String(portIndex)}] 必须是对象`;
        }
        if (typeof port['slot'] !== 'string') {
          return `节点「${nodeId}」的 ${side}[${String(portIndex)}].slot 必须是字符串`;
        }
        const dataTypeError = validateImportedDataTypeShape(
          port['dataType'],
          `节点「${nodeId}」的 ${side}[${String(portIndex)}].dataType`,
        );
        if (dataTypeError !== null) return dataTypeError;
      }
    }
  }
  if (edgesRaw !== undefined) {
    for (let index = 0; index < edgesRaw.length; index += 1) {
      const edge = edgesRaw[index];
      const where = `graph.edges[${String(index)}]`;
      if (!isPlainObject(edge)) return `${where} 必须是对象`;
      for (const field of ['id', 'source', 'target', 'slot', 'direction', 'kind'] as const) {
        const value = edge[field];
        if (typeof value !== 'string' || value === '') {
          return `${where}.${field} 必须是非空字符串`;
        }
      }
    }
  }
  return null;
}

/**
 * Credential-shaped field names that must never arrive as hardcoded literals in an imported
 * workflow. Mirrors the v2 export scrubber's key vocabulary (without `baseUrl`, which is a
 * non-secret endpoint but is still scrubbed on export).
 */
const IMPORT_CREDENTIAL_KEY_PATTERN =
  /^(api[-_]?(?:key|token)|access[-_]?token|secret[-_]?key|authorization|proxy[-_]?authorization|x-api-key|password|token)$/i;

/** Returns the dotted path of a hardcoded credential field, or `null` when none is present. */
function findHardcodedCredentialField(
  value: unknown,
  path = '$',
  seen = new WeakSet<object>(),
): string | null {
  if (value === null || typeof value !== 'object') return null;
  if (seen.has(value)) return null;
  seen.add(value);
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      const hit = findHardcodedCredentialField(value[index], `${path}[${String(index)}]`, seen);
      if (hit !== null) return hit;
    }
    return null;
  }
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (
      IMPORT_CREDENTIAL_KEY_PATTERN.test(key) &&
      ((typeof item === 'string' && item.trim() !== '' && !item.includes('{{')) ||
        typeof item === 'number' || typeof item === 'boolean')
    ) {
      return `${path}.${key}`;
    }
    const nested = findHardcodedCredentialField(item, `${path}.${key}`, seen);
    if (nested !== null) return nested;
  }
  return null;
}

/**
 * Issue #203: reject any blackboard `secretRefs` pointer that cannot be verified in this
 * workspace's vault. An imported document must never be able to alias another workspace's or a
 * fabricated vault pointer into the new draft. Empty `secretRefs` (the normal v2 export shape)
 * passes unchanged; a vault-backed pointer is accepted only when `describe` finds it live.
 */
async function verifyImportedSecretRefs(
  deps: Dependencies,
  blackboard: BlackboardSnapshot,
): Promise<string | null> {
  const entries = Object.entries(blackboard.secretRefs ?? {});
  if (entries.length === 0) return null;
  const vault = deps.secretVault;
  if (vault === undefined) {
    return `导入文件包含共享密钥指针（${entries
      .map(([key]) => key)
      .join('、')}），但当前工作区无法验证这些密钥引用`;
  }
  for (const [key, ref] of entries) {
    const description = await vault
      .describe(deps.config.workspaceId, ref.vaultId)
      .catch(() => null);
    if (description === null) {
      return `导入的共享密钥「${key}」指向未在当前工作区验证的密钥引用`;
    }
    if (ref.filled === true && description.filled !== true) {
      return `导入的共享密钥「${key}」在当前工作区尚未填写`;
    }
  }
  return null;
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
    const graphShapeError = validateImportedGraphShape(body.export);
    if (graphShapeError !== null) {
      return c.json({ error: `导入的工作流结构不合法：${graphShapeError}` }, 400);
    }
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

    // Issue #203: the import path used to stop at model remapping, leaving every structural,
    // script, forbidden-key and account gate the draft paths enforce as an import bypass.
    // Validate the raw blackboard shape first so malformed secretRefs/entries cannot normalise
    // silently into a clean-looking snapshot.
    if (isPlainObject(body.export) && body.export['blackboard'] !== undefined) {
      const blackboardValidation = validateBlackboardForStore(body.export['blackboard']);
      if (!blackboardValidation.ok) {
        return c.json({ error: blackboardValidation.error }, 400);
      }
    }

    const graphIssues = validateGraph(plan.graph);
    if (graphIssues.length > 0) {
      return c.json(
        {
          error: `导入的工作流结构不合法：${graphIssues.map((issue) => issue.message).join('；')}`,
          issues: graphIssues,
        },
        400,
      );
    }
    const diagnostics: TypeDiagnostic[] = validateTypes(plan.graph);

    const forbidden = findForbiddenAgentPayload(plan.graph, { actionIntent: false });
    if (forbidden !== null) {
      return c.json({ error: forbidden.reason, field: forbidden.field }, 400);
    }
    const credentialField =
      findHardcodedCredentialField(plan.graph) ??
      findHardcodedCredentialField(plan.blackboard.entries);
    if (credentialField !== null) {
      return c.json(
        { error: `导入的工作流包含硬编码凭据字段（${credentialField}），请改用环境变量或共享密钥` },
        400,
      );
    }

    const stepNodes = plan.graph.nodes.filter(
      (node): node is StepNode => node.nodeType === 'step',
    );
    for (const node of stepNodes) {
      const configError = validateStepConfigForAgent(node.config);
      if (configError !== null) return c.json({ error: configError }, 400);
      const config = isPlainObject(node.config) ? node.config : {};
      const boundKey = config['browserProfileKey'];
      if (typeof boundKey === 'string' && boundKey.trim().startsWith('device.')) {
        return c.json(
          {
            error: `设备信任态由网络代理与反爬分区管理，不能绑定到工作流步骤（节点 ${node.id} 绑定 ${boundKey.trim()}）`,
          },
          400,
        );
      }
    }

    // Static script gates evaluate the effective variant package through the same extractor as
    // workbench mutations; addStep candidates carry every step's private variant.
    const scriptGateMutations = stepNodes.map(
      (node) => ({ kind: 'addStep', node }) as GraphMutation,
    );
    try {
      await assertScriptsPassStaticGates(plan.graph, scriptGateMutations);
    } catch (error) {
      if (error instanceof SkillEvolutionGateError) {
        return c.json(
          { error: `导入的工作流包含不合规脚本：${error.message}`, failures: error.failures },
          400,
        );
      }
      throw error;
    }

    const stepConfigMutations = stepNodes.map(
      (node) =>
        ({
          kind: 'updateStep',
          nodeId: node.id,
          patch: { config: node.config ?? {} },
        }) as unknown as GraphMutation,
    );
    const { accounts, environment } = await loadEnvironmentAndAccountSummaries(deps);
    const envKindError = validateEnvBindingKinds(stepConfigMutations, environment);
    if (envKindError !== null) return c.json({ error: envKindError }, 400);
    if (accounts !== undefined) {
      const skills = await listSkills(deps.config.skillsRoot);
      const violations = validateProposalAccountBindings({
        graph: plan.graph,
        mutations: stepConfigMutations,
        accounts,
        skills,
      });
      if (violations.length > 0) {
        return c.json(
          {
            error: `浏览器步骤需要先指定要使用的网站账号：${violations
              .map((violation) => violation.error)
              .join('；')}`,
          },
          400,
        );
      }
    }

    const secretRefError = await verifyImportedSecretRefs(deps, plan.blackboard);
    if (secretRefError !== null) return c.json({ error: secretRefError }, 400);

    const graphId = randomUUID();
    // Dry run: every check above (and `planWorkflowImport`) already ran, so the response is the
    // exact same shape a real import returns — minus the create/save. The `graphId` is a
    // throwaway: nothing is persisted, and the `dryRun: true` marker tells the caller so.
    if (body.dryRun === true) {
      const preview: ImportWorkflowResult & { diagnostics: TypeDiagnostic[] } = {
        graphId,
        name: plan.name,
        matched: plan.matched,
        unmapped: plan.unmapped,
        dryRun: true,
        diagnostics,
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
    const response: ImportWorkflowResult & { diagnostics: TypeDiagnostic[] } = {
      graphId,
      name: plan.name,
      matched: plan.matched,
      unmapped: plan.unmapped,
      diagnostics,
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
