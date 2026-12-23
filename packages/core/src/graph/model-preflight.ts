/**
 * Issue #64 (Ticket 3) model lifecycle pure logic: run-step model resolution, preflight
 * blockers/vision hints, per-run overrides and the frozen run model snapshot.
 *
 * Everything here is pure — no DB, no clock of its own, no adapter — so the same answers drive
 * the browser preflight dialog, the server `POST /api/runs` hard gate and the snapshot writer.
 * Readiness is injected (the result of `ModelResolutionPort.ready()` or an equivalent pure map)
 * rather than queried here, which keeps the contract testable and free of N+1 lookups.
 */
import { canonicalJson } from '../crypto/canonical-json.js';
import { sha256Hex } from '../crypto/sha256.js';
import type {
  ModelPreflightAffectedStep,
  ModelAlternative,
  RunModelSnapshotDefaults,
  RunModelSnapshotV1,
  RunModelStatus,
  RunStepModelSnapshot,
  StartRunModelOverrides,
  StepModelSnapshot,
} from '../contracts/model-lifecycle.js';
import type {
  GraphIR,
  StepModelSource,
  StepNode,
} from '../contracts/graph.js';
import type { PreflightItem } from '../contracts/preflight.js';
import type {
  ModelCapabilities,
  ModelKind,
  ProviderProtocol,
  ReasoningEffort,
  VisionState,
} from '../models/types.js';
import { normalizeReasoningEffort } from '../models/types.js';
import { resolveModelReasoning } from '../models/reasoning-registry.js';
import { clampReasoningEffort } from '../models/reasoning-policy.js';
import type { ModelReadiness } from '../ports/catalog.js';
import type { StepModelIndex, StepModelIndexEntry, ResolvedStepModels } from './step-models.js';
import { resolveStepModels } from './step-models.js';
import { isArtifactNode, isStepNode } from './topology.js';

/** One model as the model-centre preflight sees it — metadata only, never credentials. */
export interface RunModelCatalogEntry {
  modelId: string;
  modelKey: string;
  displayName: string;
  kind: ModelKind;
  providerId: string;
  providerName: string;
  protocol: ProviderProtocol;
  enabled: boolean;
  /** Whether the owning channel is enabled; absent means "unknown" (treated as usable). */
  providerEnabled?: boolean;
  capabilities: ModelCapabilities;
  defaults?: { reasoningEffort?: ReasoningEffort; temperature?: number };
  visionState?: VisionState;
}

export interface RunModelCatalogDefaults {
  llm?: string;
  image?: string;
}

/**
 * The pure catalogue input for a run preflight.
 *
 * `imageStepIds` / `visionStepIds` let a caller supply skill-derived needs (a skill declaring
 * `generate_image`, or a browser step that reads screenshots) without this module reading
 * skill metadata.
 */
export interface RunModelCatalog {
  models: readonly RunModelCatalogEntry[];
  defaults?: RunModelCatalogDefaults;
  imageStepIds?: readonly string[];
  visionStepIds?: readonly string[];
}

/** `ModelResolutionPort.ready()` output, accepted as the raw array or keyed by `ref`. */
export type ModelReadySet =
  | ReadonlyMap<string, ModelReadiness>
  | readonly ModelReadiness[];

/** One slot's merged resolution + availability verdict. */
export interface RunModelResolution {
  modelId?: string;
  modelKey?: string;
  displayName?: string;
  status: RunModelStatus;
  /** Chinese reason safe to render directly. */
  reason: string;
  /** Catalogue metadata when the model was found (may still be disabled/mismatched). */
  model?: RunModelCatalogEntry;
  source?: StepModelSource;
  reasoningEffort?: ReasoningEffort;
  temperature?: number;
}

export interface ResolvedRunStepModels {
  stepId: string;
  stepLabel: string;
  llm?: RunModelResolution;
  image?: RunModelResolution;
  /** True when the step reads images and its resolved language model is known non-vision. */
  visionSuggest?: boolean;
}

export interface ResolveRunModelsResult {
  steps: ResolvedRunStepModels[];
  byStepId: Record<string, ResolvedRunStepModels>;
  /** True when every present slot is `ready`. */
  ok: boolean;
}

export interface ModelPreflightInput {
  graph: GraphIR;
  catalog: RunModelCatalog;
  readySet: ModelReadySet;
  modelOverrides?: StartRunModelOverrides;
}

/** A blocking model preflight item, also shaped for the server's 409 details. */
export interface ModelPreflightBlockItem extends PreflightItem {
  severity: 'block';
  category: 'model';
  affectedSteps: ModelPreflightAffectedStep[];
  alternatives: ModelAlternative[];
}

/** A non-blocking vision hint for a step that reads images with a text-only model. */
export interface ModelPreflightSuggestItem extends PreflightItem {
  severity: 'suggest';
  category: 'model';
  stepId: string;
  stepLabel: string;
  modelId: string;
  modelKey: string;
  displayName: string;
}

export interface ModelPreflightReport {
  blocks: ModelPreflightBlockItem[];
  suggestions: ModelPreflightSuggestItem[];
  /** Flat view of every blocked slot, for the server's 409 `details.steps`. */
  affectedSteps: ModelPreflightAffectedStep[];
  resolved: ResolveRunModelsResult;
}

const SLOT_LABEL: Record<'llm' | 'image', string> = {
  llm: '语言模型',
  image: '生图模型',
};

function isBuiltinTransform(step: StepNode): boolean {
  return step.kind === 'light' && step.lightSpec?.mode === 'builtin_transform';
}

/**
 * A step that resolves no model slots: a deterministic transform or a deterministic MCP step
 * (Issue #89). These must never produce a model-preflight block or a frozen model slot.
 */
function stepUsesNoModel(step: StepNode): boolean {
  return isBuiltinTransform(step) || step.kind === 'mcp';
}

function normalizedModelId(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

function toReadinessMap(readySet: ModelReadySet): ReadonlyMap<string, ModelReadiness> {
  if (typeof (readySet as ReadonlyMap<string, ModelReadiness>).get === 'function') {
    return readySet as ReadonlyMap<string, ModelReadiness>;
  }
  const map = new Map<string, ModelReadiness>();
  for (const entry of readySet as readonly ModelReadiness[]) map.set(entry.ref, entry);
  return map;
}

function buildIndex(models: readonly RunModelCatalogEntry[]): StepModelIndex {
  const byId = new Map<string, StepModelIndexEntry>();
  const byKey = new Map<string, StepModelIndexEntry>();
  for (const entry of models) {
    const indexed: StepModelIndexEntry = {
      modelId: entry.modelId,
      modelKey: entry.modelKey,
      kind: entry.kind,
      enabled: entry.enabled,
      capabilities: entry.capabilities,
      ...(entry.providerEnabled === undefined ? {} : { providerEnabled: entry.providerEnabled }),
    };
    byId.set(entry.modelId, indexed);
    if (!byKey.has(entry.modelKey)) byKey.set(entry.modelKey, indexed);
  }
  return { byId, byKey };
}

function explicitSlotModelId(step: StepNode, slot: 'llm' | 'image'): string | undefined {
  return normalizedModelId(step.models?.[slot]?.modelId);
}

/**
 * Produce the "this run only" binding view for a graph: overridden step slots point at the
 * replacement model id without mutating or saving the original graph. The returned graph is a
 * fresh copy only along the changed steps; everything else is shared structurally.
 */
export function applyModelOverridesToSteps(
  graph: GraphIR,
  overrides?: StartRunModelOverrides,
): GraphIR {
  if (overrides === undefined || Object.keys(overrides).length === 0) return graph;
  return {
    ...graph,
    nodes: graph.nodes.map((node) => {
      if (node.nodeType !== 'step') return node;
      const override = overrides[node.id];
      if (override === undefined) return node;
      const existing = node.models ?? {};
      let next = existing;
      let changed = false;
      const apply = (
        slot: 'llm' | 'image',
        incoming: string | undefined,
      ): void => {
        const modelId = normalizedModelId(incoming);
        if (modelId === undefined) return;
        if (!changed) {
          next = { ...existing };
          changed = true;
        }
        if (slot === 'llm') {
          next.llm = {
            ...(existing.llm ?? { source: 'user_selected' }),
            modelId,
            source: existing.llm?.source ?? 'user_selected',
          };
        } else {
          next.image = {
            ...(existing.image ?? { source: 'user_selected' }),
            modelId,
            source: existing.image?.source ?? 'user_selected',
          };
        }
      };
      apply('llm', override.llmModelId);
      apply('image', override.imageModelId);
      if (!changed) return node;
      return { ...node, models: next };
    }),
  };
}

function stepProducesImage(graph: GraphIR, step: StepNode): boolean {
  if (step.outputs.some((port) => port.dataType.media === 'image')) return true;
  return graph.edges.some((edge) => {
    if (edge.source !== step.id || edge.direction !== 'step_to_artifact') return false;
    const target = graph.nodes.find((node) => node.id === edge.target);
    return target !== undefined && isArtifactNode(target) && target.dataType.media === 'image';
  });
}

function stepNeedsImageModel(
  graph: GraphIR,
  step: StepNode,
  catalog: RunModelCatalog,
): boolean {
  if (step.models?.image !== undefined) return true;
  if (catalog.imageStepIds?.includes(step.id) === true) return true;
  return stepProducesImage(graph, step);
}

function stepReadsImages(graph: GraphIR, step: StepNode, catalog: RunModelCatalog): boolean {
  if (catalog.visionStepIds?.includes(step.id) === true) return true;
  if (step.inputs.some((port) => port.dataType.media === 'image')) return true;
  return graph.edges.some((edge) => {
    if (edge.target !== step.id || edge.direction !== 'artifact_to_step') return false;
    const source = graph.nodes.find((node) => node.id === edge.source);
    return source !== undefined && isArtifactNode(source) && source.dataType.media === 'image';
  });
}

interface SlotEvaluationParams {
  kind: 'llm' | 'image';
  modelId: string | undefined;
  modelsById: ReadonlyMap<string, RunModelCatalogEntry>;
  readiness: ReadonlyMap<string, ModelReadiness>;
  readyRef?: string;
  reasoningEffort?: ReasoningEffort;
  temperature?: number;
  source?: StepModelSource;
}

function evaluateSlot(params: SlotEvaluationParams): RunModelResolution {
  const { kind, modelId, modelsById, readiness, readyRef, reasoningEffort, temperature, source } =
    params;
  const label = SLOT_LABEL[kind];
  if (modelId === undefined) {
    return {
      status: 'missing',
      reason: kind === 'llm' ? '尚未设置默认语言模型' : '尚未设置默认生图模型',
    };
  }
  const entry = modelsById.get(modelId);
  if (entry === undefined) {
    return {
      modelId,
      status: 'missing',
      reason: `${label}不存在或已被删除，请重新选择可用模型`,
    };
  }
  const base = {
    modelId: entry.modelId,
    modelKey: entry.modelKey,
    displayName: entry.displayName,
    model: entry,
    ...(source === undefined ? {} : { source }),
    ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
    ...(temperature === undefined ? {} : { temperature }),
  };
  if (entry.kind !== kind) {
    return {
      ...base,
      status: 'kind_mismatch',
      reason: `模型「${entry.displayName}」的类型与${label}槽位不匹配`,
    };
  }
  if (!entry.enabled) {
    return {
      ...base,
      status: 'disabled',
      reason: `模型「${entry.displayName}」已停用，请更换模型或恢复跟随默认`,
    };
  }
  if (entry.providerEnabled === false) {
    return {
      ...base,
      status: 'provider_disabled',
      reason: `模型「${entry.displayName}」所在的渠道「${entry.providerName}」已停用，请启用渠道或更换模型`,
    };
  }
  const reading = readiness.get(entry.modelId) ?? (readyRef === undefined ? undefined : readiness.get(readyRef));
  if (reading !== undefined && !reading.ok) {
    switch (reading.reason) {
      case 'missing':
        return {
          ...base,
          status: 'missing',
          reason: reading.message ?? `${label}不存在或已被删除，请重新选择可用模型`,
        };
      case 'disabled':
        return {
          ...base,
          status: 'provider_disabled',
          reason:
            reading.message ??
            `模型「${entry.displayName}」所在的渠道「${entry.providerName}」已停用`,
        };
      case 'no_key':
        return {
          ...base,
          status: 'provider_incomplete',
          reason: `模型「${entry.displayName}」所在渠道配置不完整：${reading.message ?? '尚未配置 API Key'}`,
        };
      case 'unsupported_protocol':
        return {
          ...base,
          status: 'provider_incomplete',
          reason: `模型「${entry.displayName}」所在渠道配置不完整：${reading.message ?? '当前协议不支持该类型模型'}`,
        };
      default:
        return {
          ...base,
          status: 'provider_incomplete',
          reason: reading.message ?? `模型「${entry.displayName}」所在渠道配置不完整`,
        };
    }
  }
  return { ...base, status: 'ready', reason: '模型可用' };
}

function resolutionFromIssue(
  issue: ResolvedStepModels['issues'][number],
  kind: 'llm' | 'image',
  stepLabel: string,
  bindingModelId: string | undefined,
  modelsById: ReadonlyMap<string, RunModelCatalogEntry>,
): RunModelResolution {
  const entry = bindingModelId === undefined ? undefined : modelsById.get(bindingModelId);
  const label = SLOT_LABEL[kind];
  const base = {
    ...(bindingModelId === undefined ? {} : { modelId: bindingModelId }),
    ...(entry === undefined
      ? {}
      : { modelKey: entry.modelKey, displayName: entry.displayName, model: entry }),
  };
  switch (issue.code) {
    case 'model_not_found':
      return {
        ...base,
        status: 'missing',
        reason: `步骤「${stepLabel}」绑定的${label}不存在或已被删除，请重新选择可用模型`,
      };
    case 'model_kind_mismatch':
      return {
        ...base,
        status: 'kind_mismatch',
        reason: `步骤「${stepLabel}」绑定的${label}「${entry?.displayName ?? '模型'}」类型不匹配`,
      };
    case 'model_disabled':
      if (entry !== undefined && entry.enabled && entry.providerEnabled === false) {
        return {
          ...base,
          status: 'provider_disabled',
          reason: `步骤「${stepLabel}」绑定的${label}「${entry.displayName}」所在的渠道「${entry.providerName}」已停用`,
        };
      }
      return {
        ...base,
        status: 'disabled',
        reason: `步骤「${stepLabel}」绑定的${label}「${entry?.displayName ?? '模型'}」已停用`,
      };
    case 'legacy_model_name':
    default:
      return {
        ...base,
        status: 'missing',
        reason: `步骤「${stepLabel}」绑定的${label}不存在或已被删除，请重新选择可用模型`,
      };
  }
}

/**
 * Resolve every step's effective models (defaults, step pins, legacy pins and per-run overrides)
 * and judge whether each slot is runnable right now.
 *
 * A slot is `ready` only when the model exists, is enabled, its kind matches the slot and its
 * channel is enabled with a complete configuration. A pinned-but-broken slot is *not* silently
 * replaced by the workspace default: it reports its failure status so preflight can block and
 * offer alternatives. Deterministic `builtin_transform` steps resolve no model slots.
 */
export function resolveRunModels(
  graph: GraphIR,
  catalog: RunModelCatalog,
  readySet: ModelReadySet,
  modelOverrides?: StartRunModelOverrides,
): ResolveRunModelsResult {
  const effectiveGraph = applyModelOverridesToSteps(graph, modelOverrides);
  const index = buildIndex(catalog.models);
  const modelsById = new Map(catalog.models.map((entry) => [entry.modelId, entry]));
  const readiness = toReadinessMap(readySet);
  const resolved = resolveStepModels(effectiveGraph, index);
  const steps: ResolvedRunStepModels[] = [];
  const byStepId: Record<string, ResolvedRunStepModels> = {};

  for (const node of effectiveGraph.nodes) {
    if (!isStepNode(node)) continue;
    const stepResolved = resolved.byStepId[node.id];
    if (stepResolved === undefined) continue;
    const step: ResolvedRunStepModels = { stepId: node.id, stepLabel: node.label };

    if (!stepUsesNoModel(node)) {
      const llmIssue = stepResolved.issues.find(
        (issue) => issue.slot === 'llm' && issue.code !== 'legacy_model_name',
      );
      let llm: RunModelResolution;
      if (llmIssue !== undefined) {
        llm = resolutionFromIssue(
          llmIssue,
          'llm',
          node.label,
          explicitSlotModelId(node, 'llm'),
          modelsById,
        );
      } else if (stepResolved.llm !== undefined) {
        llm = evaluateSlot({
          kind: 'llm',
          modelId: stepResolved.llm.modelId,
          modelsById,
          readiness,
          ...(stepResolved.llm.reasoningEffort === undefined
            ? {}
            : { reasoningEffort: stepResolved.llm.reasoningEffort }),
          ...(stepResolved.llm.temperature === undefined
            ? {}
            : { temperature: stepResolved.llm.temperature }),
          source: stepResolved.llm.source,
        });
      } else {
        llm = evaluateSlot({
          kind: 'llm',
          modelId: catalog.defaults?.llm,
          modelsById,
          readiness,
          readyRef: 'default:llm',
          ...(stepResolved.llmOverride?.reasoningEffort === undefined
            ? {}
            : { reasoningEffort: stepResolved.llmOverride.reasoningEffort }),
          ...(stepResolved.llmOverride?.temperature === undefined
            ? {}
            : { temperature: stepResolved.llmOverride.temperature }),
          ...(stepResolved.llmOverride === undefined
            ? {}
            : { source: stepResolved.llmOverride.source }),
        });
      }
      step.llm = llm;

      if (stepNeedsImageModel(effectiveGraph, node, catalog)) {
        const imageIssue = stepResolved.issues.find((issue) => issue.slot === 'image');
        if (imageIssue !== undefined) {
          step.image = resolutionFromIssue(
            imageIssue,
            'image',
            node.label,
            explicitSlotModelId(node, 'image'),
            modelsById,
          );
        } else if (stepResolved.image !== undefined) {
          step.image = evaluateSlot({
            kind: 'image',
            modelId: stepResolved.image.modelId,
            modelsById,
            readiness,
            source: stepResolved.image.source,
          });
        } else {
          step.image = evaluateSlot({
            kind: 'image',
            modelId: catalog.defaults?.image,
            modelsById,
            readiness,
            readyRef: 'default:image',
          });
        }
      }

      if (
        stepReadsImages(effectiveGraph, node, catalog) &&
        llm.status === 'ready' &&
        llm.model !== undefined &&
        (llm.model.visionState ?? llm.model.capabilities.vision) === 'false'
      ) {
        step.visionSuggest = true;
      }
    }

    steps.push(step);
    byStepId[step.stepId] = step;
  }

  const ok = steps.every(
    (step) =>
      (step.llm === undefined || step.llm.status === 'ready') &&
      (step.image === undefined || step.image.status === 'ready'),
  );
  return { steps, byStepId, ok };
}

function candidateReady(
  entry: RunModelCatalogEntry,
  readiness: ReadonlyMap<string, ModelReadiness>,
): boolean {
  if (!entry.enabled || entry.providerEnabled === false) return false;
  const reading = readiness.get(entry.modelId);
  return reading === undefined || reading.ok;
}

function alternativesFor(
  kind: 'llm' | 'image',
  excludeModelId: string | undefined,
  catalog: RunModelCatalog,
  readiness: ReadonlyMap<string, ModelReadiness>,
): ModelAlternative[] {
  const alternatives: ModelAlternative[] = [];
  for (const entry of catalog.models) {
    if (entry.kind !== kind) continue;
    if (excludeModelId !== undefined && entry.modelId === excludeModelId) continue;
    if (!candidateReady(entry, readiness)) continue;
    alternatives.push({
      modelId: entry.modelId,
      modelKey: entry.modelKey,
      displayName: entry.displayName,
      providerId: entry.providerId,
      providerName: entry.providerName,
      protocol: entry.protocol,
      kind: entry.kind,
    });
  }
  return alternatives;
}

/**
 * Aggregate model preflight findings from the same resolution the runtime uses.
 *
 * Any non-ready slot becomes one block listing its affected steps, original model, Chinese
 * reason and same-kind ready alternatives (excluding the original). A step that reads images
 * with a non-vision language model yields a non-blocking `suggest` item instead.
 */
export function evaluateModelPreflight(input: ModelPreflightInput): ModelPreflightReport {
  const { graph, catalog, readySet, modelOverrides } = input;
  const effectiveGraph = applyModelOverridesToSteps(graph, modelOverrides);
  const resolved = resolveRunModels(graph, catalog, readySet, modelOverrides);
  const readiness = toReadinessMap(readySet);
  const affectedSteps: ModelPreflightAffectedStep[] = [];

  for (const step of resolved.steps) {
    const node = effectiveGraph.nodes.find((candidate) => candidate.id === step.stepId);
    if (node === undefined || !isStepNode(node)) continue;
    for (const slot of ['llm', 'image'] as const) {
      const slotResolution = step[slot];
      if (slotResolution === undefined || slotResolution.status === 'ready') continue;
      const kind: 'llm' | 'image' = slot;
      const originalId =
        slotResolution.modelId ?? explicitSlotModelId(node, slot) ?? undefined;
      affectedSteps.push({
        stepId: step.stepId,
        stepLabel: step.stepLabel,
        slot,
        ...(originalId === undefined ? {} : { modelId: originalId }),
        ...(slotResolution.modelKey === undefined ? {} : { modelKey: slotResolution.modelKey }),
        ...(slotResolution.displayName === undefined
          ? {}
          : { displayName: slotResolution.displayName }),
        status: slotResolution.status,
        reason: slotResolution.reason,
        alternatives: alternativesFor(kind, originalId, catalog, readiness),
      });
    }
  }

  const blocks: ModelPreflightBlockItem[] = [];
  for (const slot of ['llm', 'image'] as const) {
    const slotAffected = affectedSteps.filter((affected) => affected.slot === slot);
    if (slotAffected.length === 0) continue;
    // One block per slot kind keeps every `alternatives[]` strictly same-kind.
    blocks.push({
      id: `block:model:preflight:${slot}`,
      severity: 'block',
      category: 'model',
      title: '步骤模型不可用',
      message: slotAffected
        .map((affected) => `步骤「${affected.stepLabel}」的${SLOT_LABEL[affected.slot]}：${affected.reason}`)
        .join('；'),
      action: { kind: 'open-models' },
      affectedSteps: slotAffected,
      alternatives: alternativesFor(slot, undefined, catalog, readiness).filter(
        (candidate) => !slotAffected.some((affected) => affected.modelId === candidate.modelId),
      ),
    });
  }

  const suggestions: ModelPreflightSuggestItem[] = [];
  for (const step of resolved.steps) {
    if (step.visionSuggest !== true || step.llm?.model === undefined) continue;
    const model = step.llm.model;
    suggestions.push({
      id: `suggest:model:vision:${step.stepId}`,
      severity: 'suggest',
      category: 'model',
      title: '模型可能不支持看图',
      message: `步骤「${step.stepLabel}」需要查看图片，当前语言模型「${model.displayName}」未确认支持多模态看图，可能影响执行效果`,
      stepId: step.stepId,
      stepLabel: step.stepLabel,
      modelId: model.modelId,
      modelKey: model.modelKey,
      displayName: model.displayName,
    });
  }

  return { blocks, suggestions, affectedSteps, resolved };
}

/** Stable fingerprint of a model's capabilities, used in the run snapshot. */
export function modelCapabilitiesFingerprint(capabilities: ModelCapabilities): string {
  return sha256Hex(canonicalJson(capabilities));
}

/** Clamp the effective reasoning effort against the model's registry spec before freezing. */
function snapshotReasoningEffort(
  slot: RunModelResolution,
  model: RunModelCatalogEntry,
): ReasoningEffort | undefined {
  const normalized = normalizeReasoningEffort(
    slot.reasoningEffort ?? model.defaults?.reasoningEffort,
  );
  if (normalized === undefined) return undefined;
  const spec = resolveModelReasoning({ protocol: model.protocol, modelKey: model.modelKey });
  return clampReasoningEffort(spec, normalized).effort;
}

function snapshotSlot(slot: RunModelResolution | undefined): StepModelSnapshot | undefined {
  if (slot?.model === undefined) return undefined;
  const model = slot.model;
  const reasoningEffort = snapshotReasoningEffort(slot, model);
  const temperature = slot.temperature ?? model.defaults?.temperature ?? null;
  return {
    modelId: model.modelId,
    modelKey: model.modelKey,
    displayName: model.displayName,
    providerId: model.providerId,
    providerName: model.providerName,
    protocol: model.protocol,
    ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
    temperature,
    capabilitiesFingerprint: modelCapabilitiesFingerprint(model.capabilities),
  };
}

/**
 * Freeze the resolved model decisions into the persisted v1 snapshot.
 *
 * Only metadata and effective thinking parameters are copied (explicit whitelist, never a
 * spread of catalogue objects), so `apiKey`/`baseUrl` structurally cannot leak. Every step node
 * gets a key in `steps` (deterministic graph order); slots with no resolvable model are omitted.
 */
export function buildModelSnapshotV1(
  graph: Pick<GraphIR, 'nodes'>,
  resolved: ResolveRunModelsResult,
  catalogMeta: { defaults?: RunModelCatalogDefaults },
  now: Date | string = new Date(),
): RunModelSnapshotV1 {
  const defaults: RunModelSnapshotDefaults = {};
  const defaultLlm = normalizedModelId(catalogMeta.defaults?.llm);
  const defaultImage = normalizedModelId(catalogMeta.defaults?.image);
  if (defaultLlm !== undefined) defaults.llm = defaultLlm;
  if (defaultImage !== undefined) defaults.image = defaultImage;

  const steps: Record<string, RunStepModelSnapshot> = {};
  for (const node of graph.nodes) {
    if (!isStepNode(node)) continue;
    const stepResolved = resolved.byStepId[node.id];
    const stepSnapshot: RunStepModelSnapshot = {};
    const llm = snapshotSlot(stepResolved?.llm);
    if (llm !== undefined) stepSnapshot.llm = llm;
    const image = snapshotSlot(stepResolved?.image);
    if (image !== undefined) stepSnapshot.image = image;
    steps[node.id] = stepSnapshot;
  }

  const resolvedAt = typeof now === 'string' ? new Date(now).toISOString() : now.toISOString();
  return { version: 1, resolvedAt, defaults, steps };
}
