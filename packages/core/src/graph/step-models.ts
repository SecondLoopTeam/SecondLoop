/**
 * Step-level model bindings: the single resolution point shared by the runtime and the
 * pre-flight check (Issue #63, Ticket 3).
 *
 * Two jobs live here, and both are pure — no IO, no adapter, so `packages/core` stays runnable
 * on workerd:
 *
 * - {@link applyStepModelPatch} is the write side: `updateStep`'s `models` patch is validated
 *   against a model index and against *who asked*, and merged slot by slot.
 * - {@link resolveStepModels} is the read side: a graph in, every step's effective model per slot
 *   plus a structured list of why a slot could not be used.
 *
 * Keeping both here rather than inside `mutations.ts` is deliberate: the executor, the proxy
 * gateway and the future "swap a dead model" flow all need the same answers, and two
 * implementations would drift into "the drawer says one model, the run uses another".
 */
import type {
  GraphNode,
  StepLlmSlotBinding,
  StepMediaSlotBinding,
  StepModelBinding,
  StepModelSource,
  StepNode,
} from '../contracts/graph.js';
import type { ModelCapabilities, ModelKind, ReasoningEffort } from '../models/types.js';
import { normalizeReasoningEffort } from '../models/types.js';

/** The five slots the binding shape reserves. Only `llm`/`image` are live this cycle. */
export type StepModelSlot = 'llm' | 'image' | 'tts' | 'asr' | 'video';

/** Every slot, in the order a drawer would list them. */
export const STEP_MODEL_SLOTS: readonly StepModelSlot[] = ['llm', 'image', 'tts', 'asr', 'video'];

/** The `models.kind` a slot may reference. A slot never accepts another kind. */
export const STEP_MODEL_SLOT_KIND: Record<StepModelSlot, ModelKind> = {
  llm: 'llm',
  image: 'image',
  tts: 'tts',
  asr: 'asr',
  video: 'video',
};

/** Chinese slot label, used for the messages the drawer shows verbatim. */
export const STEP_MODEL_SLOT_LABEL: Record<StepModelSlot, string> = {
  llm: '语言模型',
  image: '生图模型',
  tts: '语音合成模型',
  asr: '语音识别模型',
  video: '视频模型',
};

/**
 * One model as the resolution needs it: identity, kind and whether it may run.
 *
 * Deliberately narrower than `ModelTarget`/`ModelView`: no provider id, no protocol, no
 * credentials. `capabilities` rides along because the drawer's "该步骤依赖看图" hint and the
 * agent's choice both read it, and it is not sensitive.
 */
export interface StepModelIndexEntry {
  /** `models.id`. */
  modelId: string;
  /** The wire name sent upstream; what a legacy `config.model` matches against. */
  modelKey: string;
  kind: ModelKind;
  enabled: boolean;
  /**
   * Whether the **channel** this model belongs to is enabled (Issue #63 review P1-2).
   *
   * `enabled` above only says the model row itself is on, so a model whose provider was switched
   * off used to look runnable here and the runtime silently fell back to the default. Optional
   * because `ModelView` carries no such verdict: a caller that cannot read the provider list leaves
   * it absent, which means "unknown" and is treated as usable — the runtime then fails visibly at
   * the gateway instead of pretending the binding is dead.
   */
  providerEnabled?: boolean;
  capabilities: ModelCapabilities;
}

/**
 * The two lookup directions every caller needs, built once per call from the model centre.
 *
 * `byKey` is what makes legacy `config.model` values (raw wire names written before the model
 * centre existed) resolvable instead of silently dead.
 */
export interface StepModelIndex {
  byId: Map<string, StepModelIndexEntry>;
  byKey: Map<string, StepModelIndexEntry>;
}

/** The two slots this cycle resolves. */
export type StepModelIssueSlot = 'llm' | 'image';

export type StepModelIssueCode =
  | 'model_not_found'
  | 'model_disabled'
  | 'model_kind_mismatch'
  | 'legacy_model_name';

/**
 * Why one slot could not be used as bound.
 *
 * A resolved slot is only emitted when its model exists, is enabled and has the right kind, so
 * `issues` being non-empty means "this step is not runnable exactly as bound" — the caller falls
 * back to the workspace default (which is what the pre-#63 runtime already did) and shows
 * `message`. The machine codes stay stable so Ticket 3's pre-flight and the drawer can branch on
 * them; every `message` is Chinese and safe to render directly.
 *
 * A switched-off **channel** reports `model_disabled` too (with a message naming the channel): the
 * runtime consequence is identical — the binding cannot run — and reusing the code keeps existing
 * consumers working instead of making them learn a second "off" value.
 */
export interface StepModelIssue {
  code: StepModelIssueCode;
  slot: StepModelIssueSlot;
  message: string;
  /** Present for `legacy_model_name`: the dead wire name the step still carries. */
  legacyName?: string;
}

/** A slot resolved to a concrete model the runtime may call. */
export interface ResolvedLlmSlot {
  modelId: string;
  modelKey: string;
  source: StepModelSource;
  reasoningEffort?: ReasoningEffort;
  temperature?: number;
  /**
   * Set when the pin came from the legacy `config.model` field rather than `models.llm.modelId`.
   * Purely informational: the drawer labels it 「旧模型名（已匹配）」 rather than 手动指定.
   */
  legacyConfigModel?: string;
}

/** A resolved non-language slot. */
export interface ResolvedMediaSlot {
  modelId: string;
  modelKey: string;
  source: StepModelSource;
}

/**
 * A per-step thinking/temperature override that applies to the **default** model.
 *
 * Emitted when a step follows the default language model but still overrides its strength (the
 * drawer's 「继承模型默认 / 关闭 / 低 / 中 / 高」 switch). The executor applies it to whichever model
 * `default:llm` resolves to at call time; dropping it — which is what happened while only a pinned
 * `modelId` produced a slot — turned the operator's switch into dead data.
 */
export interface ResolvedLlmOverride {
  source: StepModelSource;
  reasoningEffort?: ReasoningEffort;
  temperature?: number;
}

/** One step's effective models. A slot is absent when the step follows the default for it. */
export interface ResolvedStepModels {
  stepId: string;
  llm?: ResolvedLlmSlot;
  /**
   * Present only when `llm` is absent **and** the step carries a strength/temperature override:
   * "follow the default model, but at these settings". Absent means the plain default (the light
   * channel for a fast step).
   */
  llmOverride?: ResolvedLlmOverride;
  image?: ResolvedMediaSlot;
  issues: StepModelIssue[];
}

export interface ResolveStepModelsResult {
  /** Every step node in graph order, including the ones that resolve to nothing. */
  steps: ResolvedStepModels[];
  byStepId: Record<string, ResolvedStepModels>;
}

/**
 * Resolve every step's bound models against the model centre.
 *
 * Rules, in the order they win:
 *
 * - a `builtin_transform` step never calls a model, so it resolves to nothing with no issue;
 * - an explicit `models.<slot>.modelId` is looked up in `byId`; a disabled model, a disabled
 *   **channel** (when the index carries that verdict) or a kind mismatch is an issue, and the slot
 *   stays unresolved rather than pointing the runtime at a model it must not call;
 * - a `models.llm` with **no** `modelId` but with `reasoningEffort`/`temperature` keeps following
 *   the default and resolves to `llmOverride` instead of a slot, so the per-step switch still
 *   reaches whichever model `default:llm` is;
 * - without an explicit pin, a `fast` step's legacy `config.model` is matched against `byKey`
 *   (the wire `model_key`). A hit resolves to that model with `source: 'default'` — the operator
 *   never chose a binding, so it must not be presented as one — and records `legacyConfigModel`.
 *   A miss keeps the name on the issue as `legacyName` for the 「旧模型名（未纳入渠道管理）」 hint;
 *   the step runs on the workspace default, exactly as it did before the model centre existed;
 * - anything else is default: the slot is absent and no issue is produced.
 */
export function resolveStepModels(
  graph: { nodes: readonly GraphNode[] },
  index: StepModelIndex,
): ResolveStepModelsResult {
  const steps: ResolvedStepModels[] = [];
  const byStepId: Record<string, ResolvedStepModels> = {};

  for (const node of graph.nodes) {
    if (node.nodeType !== 'step') continue;
    const resolved = resolveOneStep(node, index);
    steps.push(resolved);
    byStepId[resolved.stepId] = resolved;
  }

  return { steps, byStepId };
}

function resolveOneStep(step: StepNode, index: StepModelIndex): ResolvedStepModels {
  const result: ResolvedStepModels = { stepId: step.id, issues: [] };

  // A deterministic transform calls no model at all: binding one would be dead data, and an
  // issue about a dead pin would only tempt the operator to "fix" something that cannot run.
  if (step.kind === 'light' && step.lightSpec?.mode === 'builtin_transform') return result;
  // A deterministic MCP step (Issue #89) consumes zero model tokens — it has no model slot and
  // must never produce a model-preflight block.
  if (step.kind === 'mcp') return result;

  resolveLlmSlot(step, index, result);

  const image = resolveMediaSlot(step, index, 'image', result.issues);
  if (image !== undefined) result.image = image;

  return result;
}

/**
 * Fill in the language slot: `llm` when a concrete model is pinned, `llmOverride` when the step
 * follows the default but still overrides the thinking tier or the temperature.
 */
function resolveLlmSlot(
  step: StepNode,
  index: StepModelIndex,
  result: ResolvedStepModels,
): void {
  const binding = step.models?.llm;
  const slot = resolveLlmTarget(step, index, binding, result.issues);
  if (slot !== undefined) {
    result.llm = slot;
    return;
  }
  // Following the default does not make a per-step override dead data: the executor applies it to
  // whatever model `default:llm` resolves to. `reasoningEffort: 'default'` also counts — it means
  // "that model's own default tier", which is not the light channel's lowest tier.
  const override = llmOverrideOf(binding);
  if (override !== undefined) result.llmOverride = override;
}

/** The concrete model a step's `llm` slot pins, or `undefined` when it follows the default. */
function resolveLlmTarget(
  step: StepNode,
  index: StepModelIndex,
  binding: StepLlmSlotBinding | undefined,
  issues: StepModelIssue[],
): ResolvedLlmSlot | undefined {
  const strength = strengthOf(binding);
  const modelId = normalizedModelId(binding?.modelId);
  if (modelId !== undefined) {
    const entry = lookupEntry(modelId, step.id, 'llm', index, issues);
    if (entry === undefined) return undefined;
    return {
      modelId: entry.modelId,
      modelKey: entry.modelKey,
      source: normalizedSource(binding?.source),
      ...strength,
    };
  }

  // Legacy pin. Only a `fast` step ever read `config.model`, so only there is it meaningful;
  // on an agentic step the field is dead jsonb and honouring it would invent a binding.
  if (step.executionTier !== 'fast') return undefined;
  const legacyName = legacyModelName(step);
  if (legacyName === undefined) return undefined;

  // Ticket #62 wrote two different things into `config.model` over its life: the raw wire name,
  // and (from the fast-step executor) the catalogue model id after it resolved the pin. Both are
  // a real model, so both are matched — by `model_key` first, then by `models.id`.
  const candidate = index.byKey.get(legacyName) ?? index.byId.get(legacyName);
  // Only a usable language model can serve the legacy pin. A missing entry, a wrong kind, a
  // switched-off model or a switched-off channel are one and the same operator-facing case here:
  // the legacy field cannot run this step, so it stays the 「旧模型名」 notice (never a kind/enabled
  // diagnosis — the field itself is the problem) and the step follows the default.
  const legacyMiss = (): undefined => {
    issues.push({
      code: 'legacy_model_name',
      slot: 'llm',
      legacyName,
      message: `步骤「${step.id}」的旧模型名（未纳入渠道管理）：${legacyName}，本次将按默认模型执行`,
    });
    return undefined;
  };
  if (candidate === undefined) return legacyMiss();
  if (unusableEntryIssue(step.id, 'llm', candidate) !== undefined) return legacyMiss();
  return {
    modelId: candidate.modelId,
    modelKey: candidate.modelKey,
    source: 'default',
    legacyConfigModel: legacyName,
    ...strength,
  };
}

function resolveMediaSlot(
  step: StepNode,
  index: StepModelIndex,
  slot: StepModelIssueSlot,
  issues: StepModelIssue[],
): ResolvedMediaSlot | undefined {
  const binding: StepMediaSlotBinding | undefined = step.models?.[slot];
  const modelId = normalizedModelId(binding?.modelId);
  if (modelId === undefined) return undefined;
  const entry = lookupEntry(modelId, step.id, slot, index, issues);
  if (entry === undefined) return undefined;
  return {
    modelId: entry.modelId,
    modelKey: entry.modelKey,
    source: normalizedSource(binding?.source),
  };
}

/** `byId` lookup plus the conditions that make an entry unusable for a slot. */
function lookupEntry(
  modelId: string,
  stepId: string,
  slot: StepModelIssueSlot,
  index: StepModelIndex,
  issues: StepModelIssue[],
): StepModelIndexEntry | undefined {
  const entry = index.byId.get(modelId);
  if (entry === undefined) {
    issues.push({
      code: 'model_not_found',
      slot,
      message: `步骤「${stepId}」绑定的${STEP_MODEL_SLOT_LABEL[slot]}（${modelId}）已不存在，请重新选择一个可用模型`,
    });
    return undefined;
  }
  const unusable = unusableEntryIssue(stepId, slot, entry);
  if (unusable !== undefined) {
    issues.push(unusable);
    return undefined;
  }
  return entry;
}

/**
 * The reasons a *found* model cannot serve a slot: wrong kind, the model switched off, or the
 * channel it lives on switched off. `providerEnabled` absent means "unknown" (a caller that could
 * not read the provider list), which must not be reported as a defect.
 */
function unusableEntryIssue(
  stepId: string,
  slot: StepModelIssueSlot,
  entry: StepModelIndexEntry,
): StepModelIssue | undefined {
  if (entry.kind !== STEP_MODEL_SLOT_KIND[slot]) return kindMismatchIssue(stepId, slot, entry);
  if (!entry.enabled) return disabledIssue(stepId, slot, entry);
  if (entry.providerEnabled === false) return providerDisabledIssue(stepId, slot, entry);
  return undefined;
}

/** The step's own thinking/temperature overrides, as fields to spread onto a resolved slot. */
function strengthOf(binding: StepLlmSlotBinding | undefined): {
  reasoningEffort?: ReasoningEffort;
  temperature?: number;
} {
  const reasoningEffort = normalizeReasoningEffort(binding?.reasoningEffort);
  return {
    ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
    ...(binding?.temperature === undefined ? {} : { temperature: binding.temperature }),
  };
}

/** The override to apply to the default model, or `undefined` when the step overrides nothing. */
function llmOverrideOf(
  binding: StepLlmSlotBinding | undefined,
): ResolvedLlmOverride | undefined {
  if (binding === undefined) return undefined;
  const strength = strengthOf(binding);
  if (strength.reasoningEffort === undefined && strength.temperature === undefined) return undefined;
  return { source: normalizedSource(binding.source), ...strength };
}

function kindMismatchIssue(
  stepId: string,
  slot: StepModelIssueSlot,
  entry: StepModelIndexEntry,
): StepModelIssue {
  return {
    code: 'model_kind_mismatch',
    slot,
    message: `步骤「${stepId}」的${STEP_MODEL_SLOT_LABEL[slot]}位置绑定的是模型「${entry.modelKey}」，它的类型是${STEP_MODEL_SLOT_LABEL[entry.kind]}，不能当作${STEP_MODEL_SLOT_LABEL[slot]}使用`,
  };
}

function disabledIssue(
  stepId: string,
  slot: StepModelIssueSlot,
  entry: StepModelIndexEntry,
): StepModelIssue {
  return {
    code: 'model_disabled',
    slot,
    message: `步骤「${stepId}」绑定的${STEP_MODEL_SLOT_LABEL[slot]}「${entry.modelKey}」已停用，请更换模型或恢复跟随默认`,
  };
}

/**
 * The model row is on, but its channel is off — so the model cannot be called either way.
 *
 * Reports `model_disabled` on purpose: the runtime consequence is the same (fall back to the
 * default) and the drawer/Ticket-3 branching on the code keeps working; only the message says
 * which of the two switches is the problem, so the operator knows what to turn back on.
 */
function providerDisabledIssue(
  stepId: string,
  slot: StepModelIssueSlot,
  entry: StepModelIndexEntry,
): StepModelIssue {
  return {
    code: 'model_disabled',
    slot,
    message: `步骤「${stepId}」绑定的${STEP_MODEL_SLOT_LABEL[slot]}「${entry.modelKey}」所在的渠道已停用，本次将按默认模型执行；请启用该渠道或更换模型`,
  };
}

/** `models.id` as stored: an empty/blank string is "no pin", never a model named ``. */
function normalizedModelId(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

/** The legacy wire name a fast step still carries, if any. */
function legacyModelName(step: StepNode): string | undefined {
  return normalizedModelId(step.config?.['model']);
}

/** A missing binding source can only be read as the default; older graphs always read that way. */
function normalizedSource(source: StepModelSource | undefined): StepModelSource {
  return source ?? 'default';
}

/** Who is asking for a binding change. */
export type StepModelMutationOrigin = 'agent' | 'user';

/**
 * The machine codes a rejected `models` patch carries.
 *
 * `model_disabled` is *not* a rejection: an operator may deliberately pin a model they have
 * temporarily switched off, and the resolution layer reports it as an issue instead.
 */
export type StepModelPatchErrorCode =
  | 'model_not_found'
  | 'model_kind_mismatch'
  | 'user_selected_protected'
  | 'invalid_source_for_agent';

/** One reason a `models` patch was rejected. */
export interface StepModelPatchError {
  code: StepModelPatchErrorCode;
  slot: StepModelSlot;
  message: string;
}

export interface ApplyStepModelPatchParams {
  stepId: string;
  /** The step's current bindings; the patch edits slots on top of them. */
  existing?: StepModelBinding;
  patch: StepModelBinding | null;
  /**
   * Defaults to `'user'`. The main agent's proposal path passes `'agent'`, which is what makes
   * `user_selected` protection enforceable on the server instead of only in the drawer.
   */
  origin: StepModelMutationOrigin;
  /**
   * The model centre's index. Omitted skips the existence/kind checks — the caller then owns
   * that validation.
   */
  index?: StepModelIndex;
}

export interface ApplyStepModelPatchResult {
  /** The merged bindings; `undefined` means "no bindings at all", i.e. every slot on default. */
  models?: StepModelBinding;
  errors: StepModelPatchError[];
}

/** The loose shape the slot loop reads; the public types stay exact. */
interface LooseSlotBinding {
  modelId?: unknown;
  source?: unknown;
  reasoningEffort?: unknown;
  temperature?: unknown;
}

/**
 * Validate and merge an `updateStep` `models` patch.
 *
 * Slot by slot: a key the patch does not carry is untouched; a key whose value is `null` or
 * `undefined` clears that slot (back to "follow the default"); a slot object replaces it. `patch:
 * null` clears every slot. Clearing is always allowed — it can only ever move a step *toward*
 * the default, so it cannot silently pin something the operator did not choose.
 *
 * Rejections, with stable codes:
 *
 * - `model_not_found` — the id is not in the index (only when an index is supplied);
 * - `model_kind_mismatch` — the model's kind does not match the slot (only with an index);
 * - `user_selected_protected` — an agent-originated patch names a slot the operator marked as
 *   `user_selected`. The slot is locked as a whole: the agent may not swap the model, re-claim
 *   the source, or even change the thinking override on it. It must leave the slot out of the
 *   patch entirely (a verbatim re-statement counts as a write and is rejected too), while the
 *   rest of the same step — prompt, ports, config — stays editable. Only clearing the slot back
 *   to the default is allowed, because that moves the step toward the default rather than
 *   silently re-pinning it;
 * - `invalid_source_for_agent` — an agent-originated patch claims `source: 'user_selected'`. The
 *   agent may only write `agent_recommended` or omit the source (stamped `agent_recommended`
 *   server-side), otherwise the protection above could be defeated by relabelling.
 *
 * A user-originated patch is allowed in every case, and a patch that omits `source` is stamped
 * `user_selected` for a user and `agent_recommended` for the agent.
 */
export function applyStepModelPatch(params: ApplyStepModelPatchParams): ApplyStepModelPatchResult {
  if (params.patch === null) return { models: undefined, errors: [] };

  const { stepId, origin, index } = params;
  const slotOf = (
    binding: StepModelBinding | undefined,
  ): Record<string, LooseSlotBinding | undefined> =>
    (binding ?? {}) as Record<string, LooseSlotBinding | undefined>;

  const next = { ...(params.existing ?? {}) } as Record<string, LooseSlotBinding | undefined>;
  const patchSlots = slotOf(params.patch);
  const errors: StepModelPatchError[] = [];

  for (const slot of STEP_MODEL_SLOTS) {
    if (!Object.prototype.hasOwnProperty.call(patchSlots, slot)) continue;
    const incoming = patchSlots[slot];
    if (incoming === null || incoming === undefined) {
      delete next[slot];
      continue;
    }

    const existing = next[slot];
    // The operator's lock covers the slot as a whole — model, source and the per-step thinking
    // override — so any agent write to it is refused, whatever source it claims. Otherwise the
    // guarantee would only hold for the exact patch shapes the drawer happens to send.
    if (origin === 'agent' && existing?.source === 'user_selected') {
      errors.push({
        code: 'user_selected_protected',
        slot,
        message: `步骤「${stepId}」的${STEP_MODEL_SLOT_LABEL[slot]}已由用户手动指定，主 Agent 不能更改这个模型槽位`,
      });
      continue;
    }
    // An agent may not relabel a binding as the operator's own choice: that would let a later
    // agent edit take the same slot over through the front door.
    if (origin === 'agent' && incoming.source === 'user_selected') {
      errors.push({
        code: 'invalid_source_for_agent',
        slot,
        message: `主 Agent 不能把${STEP_MODEL_SLOT_LABEL[slot]}的来源标记为「手动指定」，只能标记为「主 Agent 推荐」`,
      });
      continue;
    }

    const source = stampSource(incoming.source, origin);

    const modelId = normalizedModelId(incoming.modelId);
    if (modelId !== undefined && index !== undefined) {
      const entry = index.byId.get(modelId);
      if (entry === undefined) {
        errors.push({
          code: 'model_not_found',
          slot,
          message: `步骤「${stepId}」绑定的模型（${modelId}）不存在，请重新选择一个可用模型`,
        });
        continue;
      }
      if (entry.kind !== STEP_MODEL_SLOT_KIND[slot]) {
        errors.push({
          code: 'model_kind_mismatch',
          slot,
          message: `步骤「${stepId}」的${STEP_MODEL_SLOT_LABEL[slot]}位置不能绑定「${entry.modelKey}」：它的类型是${STEP_MODEL_SLOT_LABEL[entry.kind]}`,
        });
        continue;
      }
    }

    next[slot] = normalizedSlotBinding(slot, incoming, modelId, source);
  }

  if (errors.length > 0) return { errors };

  const merged = next as StepModelBinding;
  return { models: Object.keys(merged).length === 0 ? undefined : merged, errors: [] };
}

/**
 * A patch that omits `source` is stamped by who asked: an operator's edit is `user_selected`
 * (they did click it), an agent's is `agent_recommended`. An explicit source always wins.
 */
function stampSource(source: unknown, origin: StepModelMutationOrigin): StepModelSource {
  if (source === 'default' || source === 'agent_recommended' || source === 'user_selected') {
    return source;
  }
  return origin === 'user' ? 'user_selected' : 'agent_recommended';
}

/** Keep only the fields that slot actually has, so a stray key never lands in the graph's jsonb. */
function normalizedSlotBinding(
  slot: StepModelSlot,
  incoming: LooseSlotBinding,
  modelId: string | undefined,
  source: StepModelSource,
): LooseSlotBinding {
  const binding: LooseSlotBinding = { source };
  if (modelId !== undefined) binding.modelId = modelId;
  if (slot === 'llm') {
    const reasoningEffort = normalizeReasoningEffort(incoming.reasoningEffort);
    if (reasoningEffort !== undefined) binding.reasoningEffort = reasoningEffort;
    if (typeof incoming.temperature === 'number' && Number.isFinite(incoming.temperature)) {
      binding.temperature = incoming.temperature;
    }
  }
  return binding;
}