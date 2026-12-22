/**
 * Workflow export (formatVersion 2) and cross-environment import/remap (Issue #64, T3-D).
 *
 * The export document carries model *requirements* only — `{kind, modelKey, displayName,
 * capabilities}` — and never an API key, an endpoint or a local model id. Import matches each
 * requirement against the local enabled catalogue by `kind + modelKey`, lets the operator remap
 * the misses (or fall back to the workspace default), and leaves formatVersion 1 documents
 * untouched.
 *
 * Everything here is plain data transformation over an injected catalogue projection (no DB or
 * adapter), so the route layer stays a thin HTTP wrapper and the rules are assertable directly.
 */
import {
  STEP_MODEL_SLOTS,
  STEP_MODEL_SLOT_KIND,
  computeBlackboardContentHash,
  normalizeBlackboard,
} from '@secondloop/core';
import type {
  BlackboardSnapshot,
  GraphIR,
  GraphNode,
  ModelCapabilities,
  ModelView,
  ProviderView,
  SharedParamMeta,
  StepModelBinding,
  StepNode,
  WorkflowExportModelCapabilities,
  WorkflowExportModelRequirement,
  WorkflowExportStepModelRequirements,
  WorkflowExportV2,
  WorkflowImportMatched,
  WorkflowImportUnmapped,
  WorkflowModelSlot,
} from '@secondloop/core';

const CREDENTIAL_KEY_PATTERN =
  /^(api[-_]?key|base[-_]?url|api[-_]?base|authorization|proxy[-_]?authorization|access[-_]?token|secret[-_]?key|x-api-key)$/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Recursively drop credential-shaped keys from a JSON-shaped value. */
function scrubCredentialKeys<T>(value: T): T {
  if (Array.isArray(value)) return value.map((item) => scrubCredentialKeys(item)) as unknown as T;
  if (isRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      if (CREDENTIAL_KEY_PATTERN.test(key)) continue;
      out[key] = scrubCredentialKeys(item);
    }
    return out as T;
  }
  return value;
}

/** Replace any occurrence of a known private channel endpoint inside exported strings. */
function scrubKnownEndpoints<T>(value: T, endpoints: readonly string[]): T {
  if (endpoints.length === 0) return value;
  if (typeof value === 'string') {
    let out: string = value;
    for (const endpoint of endpoints) {
      if (endpoint === '') continue;
      if (out.includes(endpoint)) out = out.split(endpoint).join('[已移除]');
    }
    return out as unknown as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => scrubKnownEndpoints(item, endpoints)) as unknown as T;
  }
  if (isRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      out[key] = scrubKnownEndpoints(item, endpoints);
    }
    return out as T;
  }
  return value;
}

function projectCapabilities(model: ModelView): WorkflowExportModelCapabilities {
  const capabilities: ModelCapabilities = model.capabilities;
  const projected: WorkflowExportModelCapabilities = {
    vision: model.visionState ?? capabilities.vision,
  };
  if (typeof capabilities.contextWindow === 'number' && Number.isFinite(capabilities.contextWindow)) {
    projected.contextWindow = capabilities.contextWindow;
  }
  if (Array.isArray(capabilities.inputModalities)) {
    projected.inputModalities = [...capabilities.inputModalities];
  }
  return projected;
}

/**
 * Sanitised shared-settings snapshot: non-secret entries/params survive, while secret pointers,
 * uploaded asset addresses and anything credential-shaped are removed before serialising.
 */
function sanitizeBlackboard(raw: unknown): BlackboardSnapshot {
  const normalized = normalizeBlackboard(raw);
  const secretKeys = new Set(Object.keys(normalized.secretRefs));
  const rawEntries: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(normalized.entries)) {
    if (secretKeys.has(key)) continue;
    rawEntries[key] = value;
  }
  const entries = scrubCredentialKeys(rawEntries);
  const params: SharedParamMeta[] = normalized.params
    .filter((param) => !param.secret && !secretKeys.has(param.key))
    .map((param) => ({ ...param }));
  return {
    version: normalized.version,
    contentHash: computeBlackboardContentHash(entries, {}, { params }),
    entries,
    assetUris: {},
    params,
    secretRefs: {},
    assets: [],
  };
}

/** Strip the per-step model binding and the legacy wire-model name from an exported step. */
function stripStepModelFields(node: StepNode): StepNode {
  const clone = { ...node } as Record<string, unknown>;
  delete clone['models'];
  const config = node.config;
  if (isRecord(config) && Object.prototype.hasOwnProperty.call(config, 'model')) {
    const nextConfig = { ...config };
    delete nextConfig['model'];
    clone['config'] = nextConfig;
  }
  return clone as unknown as StepNode;
}

export interface BuildWorkflowExportParams {
  name: string;
  graph: GraphIR;
  blackboard?: unknown;
  positions?: Record<string, { x: number; y: number }>;
  catalogModels: readonly ModelView[];
  catalogProviders?: readonly ProviderView[];
  exportedAt?: string;
}

/**
 * Build the credential-free v2 export document.
 *
 * Every model binding is replaced by a public requirement entry, the private provider catalogue
 * is never serialised, and both credential-shaped keys and known channel base URLs are scrubbed
 * from the resulting JSON.
 */
export function buildWorkflowExportV2(params: BuildWorkflowExportParams): WorkflowExportV2 {
  const modelsById = new Map(params.catalogModels.map((model) => [model.id, model]));
  const modelRequirements: Record<string, WorkflowExportStepModelRequirements> = {};
  const nodes: GraphNode[] = params.graph.nodes.map((node) => {
    if (node.nodeType !== 'step') return node;
    const requirements: WorkflowExportStepModelRequirements = {};
    for (const slot of STEP_MODEL_SLOTS) {
      const binding = node.models?.[slot];
      const modelId = typeof binding?.modelId === 'string' ? binding.modelId.trim() : '';
      if (modelId === '') continue;
      const model = modelsById.get(modelId);
      if (model === undefined) continue;
      if (model.kind !== STEP_MODEL_SLOT_KIND[slot]) continue;
      requirements[slot] = {
        kind: model.kind,
        modelKey: model.modelKey,
        displayName: model.displayName,
        capabilities: projectCapabilities(model),
      };
    }
    if (Object.keys(requirements).length > 0) modelRequirements[node.id] = requirements;
    return stripStepModelFields(node);
  });

  const document: WorkflowExportV2 = {
    formatVersion: 2,
    ...(params.exportedAt === undefined ? {} : { exportedAt: params.exportedAt }),
    name: params.name,
    graph: { ...params.graph, nodes },
    ...(params.blackboard === undefined
      ? {}
      : { blackboard: sanitizeBlackboard(params.blackboard) }),
    ...(params.positions === undefined ? {} : { positions: params.positions }),
    ...(Object.keys(modelRequirements).length === 0 ? {} : { modelRequirements }),
  };

  const endpoints = (params.catalogProviders ?? [])
    .map((provider) => provider.baseUrl.trim())
    .filter((baseUrl) => baseUrl !== '');
  return scrubKnownEndpoints(scrubCredentialKeys(document), endpoints);
}

/* ------------------------------------------------------------------------- *
 * Import (v1 passthrough + v2 requirement matching/remapping)
 * ------------------------------------------------------------------------- */

export class WorkflowImportError extends Error {
  readonly status: 400 | 422;
  readonly code?: string;

  constructor(status: 400 | 422, message: string, code?: string) {
    super(message);
    this.name = 'WorkflowImportError';
    this.status = status;
    if (code !== undefined) this.code = code;
  }
}

export interface ImportWorkflowPlan {
  formatVersion: 1 | 2;
  name: string;
  graph: GraphIR;
  blackboard: BlackboardSnapshot;
  positions: Record<string, { x: number; y: number }>;
  matched: WorkflowImportMatched[];
  unmapped: WorkflowImportUnmapped[];
}

export interface PlanWorkflowImportParams {
  rawExport: unknown;
  remap?: unknown;
  models: readonly ModelView[];
  providers: readonly ProviderView[];
}

interface RequirementEntry {
  stepId: string;
  slot: WorkflowModelSlot;
  requirement: WorkflowExportModelRequirement;
}

interface LocalModelIndex {
  byId: Map<string, ModelView>;
  usableByKey: Map<string, ModelView>;
  providerEnabled: Map<string, boolean>;
}

interface ResolvedRemapEntry {
  slot: WorkflowModelSlot;
  modelId: string | null;
  model?: ModelView;
}

function isWorkflowModelSlot(value: unknown): value is WorkflowModelSlot {
  return value === 'llm' || value === 'image' || value === 'tts' || value === 'asr' || value === 'video';
}

function cloneGraph(graphRaw: Record<string, unknown>): GraphIR {
  const cloned = JSON.parse(JSON.stringify(graphRaw)) as Record<string, unknown>;
  const nodes = Array.isArray(cloned['nodes']) ? (cloned['nodes'] as GraphNode[]) : [];
  const edges = Array.isArray(cloned['edges'])
    ? (cloned['edges'] as GraphIR['edges'])
    : [];
  return {
    ...(cloned as unknown as GraphIR),
    graphId: typeof cloned['graphId'] === 'string' ? cloned['graphId'] : '',
    version: typeof cloned['version'] === 'number' ? cloned['version'] : 1,
    nodes,
    edges,
    blackboardSchemaVersion:
      typeof cloned['blackboardSchemaVersion'] === 'number'
        ? cloned['blackboardSchemaVersion']
        : 1,
  };
}

function normalizeImportedBlackboard(raw: unknown): BlackboardSnapshot {
  const normalized = normalizeBlackboard(raw);
  return {
    ...normalized,
    contentHash: computeBlackboardContentHash(normalized.entries, normalized.assetUris, {
      params: normalized.params,
      secretRefs: normalized.secretRefs,
      assets: normalized.assets,
    }),
  };
}

function parsePositions(raw: unknown): Record<string, { x: number; y: number }> {
  if (!isRecord(raw)) return {};
  const out: Record<string, { x: number; y: number }> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!isRecord(value)) continue;
    const x = value['x'];
    const y = value['y'];
    if (typeof x !== 'number' || typeof y !== 'number') continue;
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    out[key] = { x, y };
  }
  return out;
}

function normalizeRequirementCapabilities(raw: unknown): WorkflowExportModelCapabilities {
  if (!isRecord(raw)) return {};
  const out: WorkflowExportModelCapabilities = {};
  const contextWindow = raw['contextWindow'];
  if (typeof contextWindow === 'number' && Number.isFinite(contextWindow)) {
    out.contextWindow = contextWindow;
  }
  const vision = raw['vision'];
  if (vision === 'true' || vision === 'false' || vision === 'unknown') out.vision = vision;
  const modalities = raw['inputModalities'];
  if (Array.isArray(modalities)) {
    const cleaned = modalities.filter(
      (item): item is 'text' | 'image' | 'audio' | 'video' =>
        item === 'text' || item === 'image' || item === 'audio' || item === 'video',
    );
    out.inputModalities = cleaned;
  }
  return out;
}

function normalizeRequirement(
  raw: unknown,
  stepId: string,
  slot: WorkflowModelSlot,
): WorkflowExportModelRequirement {
  if (!isRecord(raw)) {
    throw new WorkflowImportError(400, `步骤「${stepId}」的${slot}模型需求格式无效`);
  }
  const expectedKind = STEP_MODEL_SLOT_KIND[slot];
  if (raw['kind'] !== expectedKind) {
    throw new WorkflowImportError(400, `步骤「${stepId}」的${slot}模型需求类型无效`);
  }
  const modelKey = raw['modelKey'];
  if (typeof modelKey !== 'string' || modelKey.trim() === '') {
    throw new WorkflowImportError(400, `步骤「${stepId}」的${slot}模型需求缺少 modelKey`);
  }
  const rawDisplayName = raw['displayName'];
  const displayName =
    typeof rawDisplayName === 'string' && rawDisplayName.trim() !== ''
      ? rawDisplayName
      : modelKey;
  return {
    kind: expectedKind,
    modelKey,
    displayName,
    capabilities: normalizeRequirementCapabilities(raw['capabilities']),
  };
}

function readRequirements(raw: unknown, graph: GraphIR): RequirementEntry[] {
  if (raw === undefined || raw === null) return [];
  if (!isRecord(raw)) {
    throw new WorkflowImportError(400, '导出文件的 modelRequirements 必须是对象');
  }
  const entries: RequirementEntry[] = [];
  for (const node of graph.nodes) {
    if (node.nodeType !== 'step') continue;
    const rawStep = raw[node.id];
    if (rawStep === undefined || rawStep === null) continue;
    if (!isRecord(rawStep)) {
      throw new WorkflowImportError(400, `步骤「${node.id}」的模型需求格式无效`);
    }
    for (const slot of STEP_MODEL_SLOTS) {
      const rawRequirement = rawStep[slot];
      if (rawRequirement === undefined || rawRequirement === null) continue;
      entries.push({
        stepId: node.id,
        slot,
        requirement: normalizeRequirement(rawRequirement, node.id, slot),
      });
    }
  }
  return entries;
}

function buildLocalIndex(
  models: readonly ModelView[],
  providers: readonly ProviderView[],
): LocalModelIndex {
  const providerEnabled = new Map<string, boolean>();
  for (const provider of providers) providerEnabled.set(provider.id, provider.enabled);
  const sorted = [...models].sort(
    (left, right) => left.sortOrder - right.sortOrder || left.id.localeCompare(right.id),
  );
  const byId = new Map<string, ModelView>();
  const usableByKey = new Map<string, ModelView>();
  for (const model of sorted) {
    byId.set(model.id, model);
    if (!model.enabled) continue;
    const providerOn = providerEnabled.get(model.providerId);
    if (providerOn === false) continue;
    const key = `${model.kind}\u0000${model.modelKey}`;
    if (!usableByKey.has(key)) usableByKey.set(key, model);
  }
  return { byId, usableByKey, providerEnabled };
}

function resolveRemap(
  rawRemap: unknown,
  index: LocalModelIndex,
): Map<string, ResolvedRemapEntry> {
  const resolved = new Map<string, ResolvedRemapEntry>();
  if (rawRemap === undefined || rawRemap === null) return resolved;
  if (!isRecord(rawRemap)) {
    throw new WorkflowImportError(422, 'remap 必须是对象', 'invalid_remap');
  }
  for (const [key, rawEntry] of Object.entries(rawRemap)) {
    if (!isRecord(rawEntry)) {
      throw new WorkflowImportError(422, `remap「${key}」格式无效`, 'invalid_remap');
    }
    const slot = rawEntry['slot'];
    if (!isWorkflowModelSlot(slot)) {
      throw new WorkflowImportError(422, `remap「${key}」的槽位无效`, 'invalid_remap');
    }
    const rawModelId = rawEntry['modelId'];
    if (rawModelId === null) {
      resolved.set(key, { slot, modelId: null });
      continue;
    }
    if (typeof rawModelId !== 'string' || rawModelId.trim() === '') {
      throw new WorkflowImportError(422, `remap「${key}」必须指定 modelId 或 null`, 'invalid_remap');
    }
    const modelId = rawModelId.trim();
    const model = index.byId.get(modelId);
    if (model === undefined) {
      throw new WorkflowImportError(
        422,
        `重映射指定的模型（${modelId}）不存在`,
        'invalid_remap',
      );
    }
    if (model.kind !== STEP_MODEL_SLOT_KIND[slot]) {
      throw new WorkflowImportError(
        422,
        `模型「${model.displayName}」的类型与「${slot}」槽位不匹配`,
        'invalid_remap',
      );
    }
    if (!model.enabled) {
      throw new WorkflowImportError(422, `模型「${model.displayName}」已停用`, 'invalid_remap');
    }
    if (index.providerEnabled.get(model.providerId) === false) {
      throw new WorkflowImportError(
        422,
        `模型「${model.displayName}」所在的渠道已停用`,
        'invalid_remap',
      );
    }
    resolved.set(key, { slot, modelId, model });
  }
  return resolved;
}

function unmatchedReason(
  requirement: WorkflowExportModelRequirement,
  index: LocalModelIndex,
): string {
  const sameKey = [...index.byId.values()].filter(
    (model) => model.kind === requirement.kind && model.modelKey === requirement.modelKey,
  );
  if (sameKey.length === 0) {
    return `本地未找到类型为 ${requirement.kind}、标识为「${requirement.modelKey}」的模型`;
  }
  if (!sameKey.some((model) => model.enabled)) {
    return `本地模型「${sameKey[0]?.displayName ?? requirement.modelKey}」已停用`;
  }
  return `本地模型「${sameKey[0]?.displayName ?? requirement.modelKey}」所在的渠道已停用`;
}

function setBinding(
  bindings: Map<string, Partial<Record<WorkflowModelSlot, string>>>,
  stepId: string,
  slot: WorkflowModelSlot,
  modelId: string,
): void {
  const existing = bindings.get(stepId) ?? {};
  existing[slot] = modelId;
  bindings.set(stepId, existing);
}

/** Rebuild step bindings from the imported resolution; v2 files never trust inbound model ids. */
function applyBindingsToGraph(
  graph: GraphIR,
  bindings: Map<string, Partial<Record<WorkflowModelSlot, string>>>,
): GraphIR {
  const nodes: GraphNode[] = graph.nodes.map((node) => {
    if (node.nodeType !== 'step') return node;
    const clone = stripStepModelFields(node);
    const stepBindings = bindings.get(clone.id);
    if (stepBindings === undefined) return clone;
    const models: Record<string, { modelId: string; source: 'user_selected' }> = {};
    for (const slot of STEP_MODEL_SLOTS) {
      const modelId = stepBindings[slot];
      if (modelId === undefined) continue;
      models[slot] = { modelId, source: 'user_selected' };
    }
    if (Object.keys(models).length === 0) return clone;
    return { ...clone, models: models as unknown as StepModelBinding };
  });
  return { ...graph, nodes };
}

function planV2(params: {
  graph: GraphIR;
  raw: Record<string, unknown>;
  name: string;
  blackboard: BlackboardSnapshot;
  positions: Record<string, { x: number; y: number }>;
  remap: unknown;
  models: readonly ModelView[];
  providers: readonly ProviderView[];
}): ImportWorkflowPlan {
  const requirementEntries = readRequirements(params.raw['modelRequirements'], params.graph);
  const index = buildLocalIndex(params.models, params.providers);
  const remap = resolveRemap(params.remap, index);

  const matched: WorkflowImportMatched[] = [];
  const unmapped: WorkflowImportUnmapped[] = [];
  const bindings = new Map<string, Partial<Record<WorkflowModelSlot, string>>>();

  for (const entry of requirementEntries) {
    const { stepId, slot, requirement } = entry;
    let remapEntry = remap.get(`${stepId}:${slot}`);
    if (remapEntry !== undefined && remapEntry.slot !== slot) {
      throw new WorkflowImportError(
        422,
        `remap「${stepId}:${slot}」的槽位与导出需求不一致`,
        'invalid_remap',
      );
    }
    if (remapEntry === undefined) {
      const byStep = remap.get(stepId);
      if (byStep !== undefined && byStep.slot === slot) remapEntry = byStep;
    }

    if (remapEntry !== undefined) {
      // `null` means "follow the system default": drop the slot from `matched`/`unmapped`
      // and leave the step unbound for that slot.
      if (remapEntry.modelId === null || remapEntry.model === undefined) continue;
      setBinding(bindings, stepId, slot, remapEntry.modelId);
      matched.push({
        stepId,
        slot,
        kind: requirement.kind,
        modelKey: requirement.modelKey,
        modelId: remapEntry.modelId,
        displayName: remapEntry.model.displayName,
      });
      continue;
    }

    const local = index.usableByKey.get(`${requirement.kind}\u0000${requirement.modelKey}`);
    if (local !== undefined) {
      setBinding(bindings, stepId, slot, local.id);
      matched.push({
        stepId,
        slot,
        kind: requirement.kind,
        modelKey: requirement.modelKey,
        modelId: local.id,
        displayName: local.displayName,
      });
      continue;
    }

    unmapped.push({
      stepId,
      slot,
      requirement,
      reason: unmatchedReason(requirement, index),
    });
  }

  return {
    formatVersion: 2,
    name: params.name,
    graph: applyBindingsToGraph(params.graph, bindings),
    blackboard: params.blackboard,
    positions: params.positions,
    matched,
    unmapped,
  };
}

/** Validate an export document and plan the new workflow's graph, bindings and remap report. */
export function planWorkflowImport(params: PlanWorkflowImportParams): ImportWorkflowPlan {
  const raw = params.rawExport;
  if (!isRecord(raw)) {
    throw new WorkflowImportError(400, '导入内容缺少有效的导出文件（export）');
  }
  const version = raw['formatVersion'];
  if (version !== 1 && version !== 2) {
    throw new WorkflowImportError(400, `不支持的导出格式版本：${String(version)}`);
  }
  const graphRaw = raw['graph'];
  if (!isRecord(graphRaw) || !Array.isArray(graphRaw['nodes'])) {
    throw new WorkflowImportError(400, '导出文件缺少有效的 graph.nodes');
  }
  const graph = cloneGraph(graphRaw);
  const name =
    typeof raw['name'] === 'string' && raw['name'].trim() !== '' ? raw['name'] : '未命名工作流';
  const positions = parsePositions(raw['positions']);
  const blackboard = normalizeImportedBlackboard(raw['blackboard']);

  // v1 predates per-step model bindings: import it as-is and report no model resolution.
  if (version === 1) {
    return { formatVersion: 1, name, graph, blackboard, positions, matched: [], unmapped: [] };
  }
  return planV2({
    graph,
    raw,
    name,
    blackboard,
    positions,
    remap: params.remap,
    models: params.models,
    providers: params.providers,
  });
}
