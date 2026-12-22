import type {
  GraphIR,
  GraphMutation,
  ModelAlternative,
  ModelDefaultsView,
  ModelPreflightAffectedStep,
  ModelReadiness,
  ModelsResponse,
  PreflightItem,
  PreflightReport,
  ProviderView,
  RunModelCatalog,
  RunModelCatalogDefaults,
  RunModelCatalogEntry,
  RunModelStatus,
  SkillSummary,
  StartRunModelOverrides,
  StepModelBinding,
  StepNode,
} from '@secondloop/core';
import { STEP_MODEL_SLOT_LABEL } from '@secondloop/core';
import { stepDependsOnVision, stepUsesImageTool } from '../model-badge/catalog.js';

/** The two model slots live in this cycle's preflight and one-run overrides. */
export type ModelPreflightSlot = 'llm' | 'image';

/** One catalogue/readiness read used to build a run preflight. */
export interface RunModelPreflightSource {
  models: ModelsResponse['models'];
  providers: readonly ProviderView[];
  defaults: ModelDefaultsView;
}

/** The pure inputs `evaluatePreflight` consumes for model checks. */
export interface RunModelPreflightInput {
  modelCatalog: RunModelCatalog;
  modelReadySet: ModelReadiness[];
}

/**
 * Project `GET /api/models` (+ defaults/providers) into the pure `RunModelCatalog` and
 * readiness array, deriving the image/vision step sets from the skill grants the drawer uses.
 */
export function buildRunModelPreflightInput(args: {
  source: RunModelPreflightSource;
  graph: GraphIR;
  skills: readonly SkillSummary[];
}): RunModelPreflightInput {
  const { source, graph, skills } = args;
  const providerEnabled = new Map(
    source.providers.map((provider) => [provider.id, provider.enabled]),
  );
  const models: RunModelCatalogEntry[] = source.models.map((model) => ({
    modelId: model.id,
    modelKey: model.modelKey,
    displayName: model.displayName,
    kind: model.kind,
    providerId: model.providerId,
    providerName: model.providerName,
    protocol: model.protocol,
    enabled: model.enabled,
    ...(providerEnabled.has(model.providerId)
      ? { providerEnabled: providerEnabled.get(model.providerId) }
      : {}),
    capabilities: model.capabilities,
    defaults: model.defaults,
    visionState: model.visionState,
  }));

  const defaults: RunModelCatalogDefaults = {
    ...(typeof source.defaults.llmModelId === 'string' &&
    source.defaults.llmModelId !== ''
      ? { llm: source.defaults.llmModelId }
      : {}),
    ...(typeof source.defaults.imageModelId === 'string' &&
    source.defaults.imageModelId !== ''
      ? { image: source.defaults.imageModelId }
      : {}),
  };

  const skillsByName = new Map(skills.map((skill) => [skill.name, skill]));
  const imageStepIds: string[] = [];
  const visionStepIds: string[] = [];
  for (const node of graph.nodes) {
    if (node.nodeType !== 'step') continue;
    const skillId = node.skillRef?.skillId;
    const skill = skillId === undefined ? undefined : skillsByName.get(skillId);
    if (stepUsesImageTool(node, skill)) imageStepIds.push(node.id);
    if (stepDependsOnVision(node, skill)) visionStepIds.push(node.id);
  }

  const readySet: ModelReadiness[] = [];
  for (const model of source.models) {
    if (model.readiness !== undefined) readySet.push(model.readiness);
  }

  return {
    modelCatalog: {
      models,
      defaults,
      ...(imageStepIds.length === 0 ? {} : { imageStepIds }),
      ...(visionStepIds.length === 0 ? {} : { visionStepIds }),
    },
    modelReadySet: readySet,
  };
}

export const MODEL_STATUS_LABEL: Record<Exclude<RunModelStatus, 'ready'>, string> = {
  missing: '已删除或未配置',
  disabled: '已停用',
  provider_disabled: '渠道已停用',
  provider_incomplete: '渠道配置不完整',
  kind_mismatch: '类型不匹配',
};

export function modelChoiceKey(stepId: string, slot: ModelPreflightSlot): string {
  return `${stepId}:${slot}`;
}

/** A model block the replacement UI owns (a legacy model item without steps stays generic). */
export function isModelReplaceBlock(item: PreflightItem): boolean {
  return item.category === 'model' && item.severity === 'block' && (item.affectedSteps?.length ?? 0) > 0;
}

/** A soft model hint (e.g. a vision step using a non-multimodal model) — never blocking. */
export function isModelSuggestion(item: PreflightItem): boolean {
  return item.category === 'model' && item.severity === 'suggest';
}

/** Flatten the affected steps of every model replacement block, de-duplicated by step+slot. */
export function collectModelAffectedSteps(
  blocks: readonly PreflightItem[],
): ModelPreflightAffectedStep[] {
  const seen = new Map<string, ModelPreflightAffectedStep>();
  for (const block of blocks) {
    if (!isModelReplaceBlock(block)) continue;
    const blockAlternatives = block.alternatives ?? [];
    for (const step of block.affectedSteps ?? []) {
      const normalized =
        step.alternatives.length > 0 || blockAlternatives.length === 0
          ? step
          : { ...step, alternatives: blockAlternatives };
      seen.set(modelChoiceKey(step.stepId, step.slot), normalized);
    }
  }
  return [...seen.values()];
}

/** The currently resolved choice for one affected step: explicit selection, else first option. */
export function resolveModelChoice(
  step: ModelPreflightAffectedStep,
  selectedModelIds: Readonly<Record<string, string>>,
): string | undefined {
  const requested = selectedModelIds[modelChoiceKey(step.stepId, step.slot)];
  if (requested !== undefined && step.alternatives.some((alt) => alt.modelId === requested)) {
    return requested;
  }
  return step.alternatives[0]?.modelId;
}

export interface ModelReplacementDecision {
  steps: readonly ModelPreflightAffectedStep[];
  selectedModelIds: Readonly<Record<string, string>>;
  saveAsDefault: boolean;
}

export interface ModelReplacementPlan {
  ok: boolean;
  message?: string;
  /** `updateStep` mutations when saving as the workflow default. */
  mutations: GraphMutation[];
  /** `POST /api/runs` modelOverrides for a one-run replacement (empty when saveAsDefault). */
  overrides: StartRunModelOverrides;
  selections: Array<{
    stepId: string;
    stepLabel: string;
    slot: ModelPreflightSlot;
    modelId: string;
    alternative: ModelAlternative;
  }>;
}

const EMPTY_PLAN = (message: string): ModelReplacementPlan => ({
  ok: false,
  message,
  mutations: [],
  overrides: {},
  selections: [],
});

/**
 * Split the operator's model replacement choices into the two contract paths:
 * - unchecked → `modelOverrides` for this run only, leaving the draft untouched;
 * - checked → one `updateStep` per step writing `models.<slot>` back (undoable), no overrides.
 */
export function planModelReplacements(args: {
  graph: GraphIR;
  steps: readonly ModelPreflightAffectedStep[];
  selectedModelIds: Readonly<Record<string, string>>;
  saveAsDefault: boolean;
}): ModelReplacementPlan {
  const { graph, steps, selectedModelIds, saveAsDefault } = args;
  const seen = new Set<string>();
  const selections: ModelReplacementPlan['selections'] = [];

  for (const step of steps) {
    const key = modelChoiceKey(step.stepId, step.slot);
    if (seen.has(key)) continue;
    seen.add(key);
    const node = graph.nodes.find((candidate) => candidate.id === step.stepId);
    if (node === undefined || node.nodeType !== 'step') {
      return EMPTY_PLAN(`步骤「${step.stepLabel}」不存在于当前工作流`);
    }
    const requested = selectedModelIds[key];
    const alternative =
      requested === undefined
        ? step.alternatives[0]
        : step.alternatives.find((candidate) => candidate.modelId === requested);
    if (alternative === undefined || alternative.kind !== step.slot) {
      return EMPTY_PLAN(
        `步骤「${step.stepLabel}」的${STEP_MODEL_SLOT_LABEL[step.slot]}所选模型不可用，请重新选择`,
      );
    }
    selections.push({
      stepId: step.stepId,
      stepLabel: step.stepLabel,
      slot: step.slot,
      modelId: alternative.modelId,
      alternative,
    });
  }

  if (selections.length === 0) {
    return EMPTY_PLAN('没有需要替换的步骤模型');
  }

  const overrides: StartRunModelOverrides = {};
  const bindings = new Map<string, StepModelBinding>();

  for (const selection of selections) {
    if (saveAsDefault) {
      const node = graph.nodes.find(
        (candidate): candidate is StepNode =>
          candidate.id === selection.stepId && candidate.nodeType === 'step',
      );
      if (node === undefined) {
        return EMPTY_PLAN(`步骤「${selection.stepLabel}」不存在于当前工作流`);
      }
      const existing = bindings.get(selection.stepId) ?? node.models ?? {};
      const previousSlot = existing[selection.slot] ?? {};
      bindings.set(selection.stepId, {
        ...existing,
        [selection.slot]: {
          ...previousSlot,
          modelId: selection.modelId,
          source: 'user_selected',
        },
      } as StepModelBinding);
    } else {
      const override = overrides[selection.stepId] ?? {};
      if (selection.slot === 'llm') override.llmModelId = selection.modelId;
      else override.imageModelId = selection.modelId;
      overrides[selection.stepId] = override;
    }
  }

  const mutations: GraphMutation[] = saveAsDefault
    ? [...bindings.entries()].map(([nodeId, models]) => ({
        kind: 'updateStep' as const,
        nodeId,
        patch: { models },
      }))
    : [];

  return {
    ok: true,
    mutations,
    overrides: saveAsDefault ? {} : overrides,
    selections,
  };
}

function blocksFromAffectedSteps(
  steps: readonly ModelPreflightAffectedStep[],
): PreflightItem[] {
  const blocks: PreflightItem[] = [];
  for (const slot of ['llm', 'image'] as const) {
    const affected = steps.filter((step) => step.slot === slot);
    if (affected.length === 0) continue;
    const originalIds = new Set(
      affected
        .map((step) => step.modelId)
        .filter((modelId): modelId is string => modelId !== undefined),
    );
    const alternatives: ModelAlternative[] = [];
    const seenAlternatives = new Set<string>();
    for (const step of affected) {
      for (const alternative of step.alternatives) {
        if (originalIds.has(alternative.modelId)) continue;
        if (seenAlternatives.has(alternative.modelId)) continue;
        seenAlternatives.add(alternative.modelId);
        alternatives.push(alternative);
      }
    }
    blocks.push({
      id: `block:model:preflight:${slot}`,
      severity: 'block',
      category: 'model',
      title: '步骤模型不可用',
      message: affected
        .map(
          (step) =>
            `步骤「${step.stepLabel}」的${STEP_MODEL_SLOT_LABEL[step.slot]}：${step.reason}`,
        )
        .join('；'),
      action: { kind: 'open-models' },
      affectedSteps: affected,
      alternatives,
    });
  }
  return blocks;
}

/**
 * Merge the server's 409 `model_preflight_failed` affected steps into the dialog's report.
 *
 * The dialog keeps its non-model blocks/suggestions and replaces earlier model blocks with the
 * authoritative server findings, so a stale frontend catalogue can never leave the run silently
 * failing or offer a replacement the server will reject.
 */
export function mergeModelPreflightFailure(
  report: PreflightReport | null,
  steps: readonly ModelPreflightAffectedStep[],
): PreflightReport {
  const base: PreflightReport = report ?? { blocks: [], suggestions: [], blockedEdgeIds: [] };
  const remainingBlocks = base.blocks.filter((item) => !isModelReplaceBlock(item));
  return {
    ...base,
    blocks: [...remainingBlocks, ...blocksFromAffectedSteps(steps)],
  };
}
