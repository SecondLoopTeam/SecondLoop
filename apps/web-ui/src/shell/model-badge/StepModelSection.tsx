import { useEffect, useRef, useState } from 'react';
import type { ReactElement } from 'react';
import {
  clampReasoningEffort,
  normalizeReasoningEffort,
  resolveModelReasoning,
  type GraphMutation,
  type ModelReasoningSpec,
  type ReasoningClampResult,
  type ReasoningEffort,
  type SkillSummary,
  type StepLlmSlotBinding,
  type StepModelBinding,
  type StepModelSource,
  type StepNode,
} from '@secondloop/core';
import { Icon } from '../../icons/Icon.js';
import {
  effectiveLlmEntry,
  legacyModelName,
  legacyModelVisible,
  modelAcceptsImages,
  modelContextLabel,
  modelLacksVision,
  stepConfig,
  stepDependsOnVision,
  stepImageToolState,
  stepIsBuiltinTransform,
  stepLlmSource,
} from './catalog.js';
import { ModelSelect } from './ModelSelect.js';
import type { ModelSelectGroup, ModelSelectOption } from './ModelSelect.js';
import { EFFORT_LABEL, MODEL_SOURCE_LABEL } from './types.js';
import type { ModelCatalog, ModelCatalogEntry } from './types.js';

/**
 * 使用模型 — the step drawer's model section (Issue #63, T2-C).
 *
 * Placement is the S2 screen's: the first block of 「设置与指令」, above the instruction body.
 * Both slots write through `updateStep`'s `models` patch, so every pick is one undoable batch
 * and the server validates it against the same catalogue the drawer shows. Nothing here talks
 * to the network: the catalogue arrives as a prop and a failed load degrades this section only.
 */

export interface StepModelSectionProps {
  node: StepNode;
  /** The public skill this step references, for the `generate_image` / vision判定. */
  skill: SkillSummary | undefined;
  catalog: ModelCatalog | null;
  /** Set when the catalogue read failed; the section offers a retry and touches nothing else. */
  error: string | null;
  /**
   * Whether the drawer's skill list has finished loading.
   *
   * Until it has, a step's tool grants are unknown: the image slot must show a loading state
   * rather than disappear ("no image tool" and "not read yet" are different answers).
   */
  skillListLoaded?: boolean;
  readOnly: boolean;
  onReload(): void;
  onApply(mutations: GraphMutation[], label: string): void;
}

/** The reasoning spec for a catalogue entry; an unknown model falls back to the full 7 tiers. */
function reasoningSpecFor(entry: ModelCatalogEntry | undefined): ModelReasoningSpec {
  return resolveModelReasoning({
    protocol: entry?.protocol ?? 'openai',
    modelKey: entry?.modelKey ?? '',
  });
}

/** The Chinese explanation shown when a requested tier had to be clamped. */
function effortLabel(effort: ReasoningEffort): string {
  return EFFORT_LABEL[normalizeReasoningEffort(effort) ?? 'default'];
}

function clampNoticeFor(
  spec: ModelReasoningSpec,
  clamp: ReasoningClampResult,
): string | undefined {
  if (spec.tiers.length === 0 || clamp.clampedFrom === undefined) return undefined;
  return clamp.reason === 'cannot-disable'
    ? `该模型不支持完全关闭思考，已调整为「${effortLabel(clamp.effort)}」`
    : `所选模型不支持「${effortLabel(clamp.clampedFrom)}」，已调整为「${effortLabel(clamp.effort)}」`;
}

export function StepModelSection(props: StepModelSectionProps) {
  const { node, catalog, skill } = props;

  const llmBinding = node.models?.llm;
  const imageBinding = node.models?.image;
  // Historical graph jsonb may still carry the retired `off` spelling; normalize it at every
  // read boundary so display, clamping and write-back comparisons all speak the 8-state enum.
  const bindingEffort = normalizeReasoningEffort(llmBinding?.reasoningEffort) ?? 'default';

  const [llmDraft, setLlmDraft] = useState<string>(llmBinding?.modelId ?? '');
  const [effortDraft, setEffortDraft] = useState<ReasoningEffort>(bindingEffort);
  const [imageDraft, setImageDraft] = useState<string>(imageBinding?.modelId ?? '');
  // A model switch clamps the effort and writes the clamped value back, so the clamp result
  // is remembered against that draft pair to keep the explanation visible after the write.
  const [clampNotice, setClampNotice] = useState<{ key: string; text: string } | undefined>(
    undefined,
  );

  /*
   * Same rule the 技能参数 inputs follow: every *clean* control tracks the graph, so an
   * undo/redo or an agent edit lands immediately, while a choice the operator just made is
   * never reverted by a props refresh that still carries the old binding. The effect only
   * re-runs when the stored bindings actually change, which is exactly when the server (or
   * another surface) had something to say; a failed write leaves the local choice alone.
   */
  const externalKey = [
    node.id,
    llmBinding?.modelId ?? '',
    bindingEffort,
    imageBinding?.modelId ?? '',
  ].join('\u0001');
  const firstRunRef = useRef(true);
  useEffect(() => {
    if (firstRunRef.current) {
      firstRunRef.current = false;
      return;
    }
    setLlmDraft(llmBinding?.modelId ?? '');
    setEffortDraft(bindingEffort);
    setImageDraft(imageBinding?.modelId ?? '');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [externalKey]);

  // A deterministic transform calls no model, so the whole section does not exist for it.
  // Checked after the hooks so switching a light step's mode never changes their order.
  if (stepIsBuiltinTransform(node)) return null;

  const apply = (mutations: GraphMutation[], label: string): void => {
    if (props.readOnly) return;
    props.onApply(mutations, label);
  };

  const llmEntryFor = (modelId: string): ModelCatalogEntry | undefined => {
    if (catalog === null) return undefined;
    const resolvedId = modelId === '' ? catalog.defaults.llmModelId : modelId;
    return resolvedId === undefined ? undefined : catalog.byId[resolvedId];
  };

  /**
   * The step's config with the legacy `config.model` removed, or `undefined` when it has none.
   *
   * R1 P1-1: a legacy pin lives beside the slot bindings and `resolveStepModels` still reads it
   * for a `fast` step, so clearing or changing the slot without clearing `config.model` left
   * the old wire name in charge — 「跟随默认」 would resolve to the legacy model instead of the
   * workspace default. `config` is a whole-object replacement, so it is attached only when the
   * key is actually there and always as a copy minus `model`: the other parameters travel
   * unchanged, and a step with no legacy pin is not rewritten at all.
   */
  const configWithoutLegacy = ((): Record<string, unknown> | undefined => {
    // `stepConfig` turns a missing/null config into an empty record: a node whose jsonb never
    // carried `config` must read as "nothing to clean up", not blow up the whole drawer.
    const config = stepConfig(node);
    if (!Object.prototype.hasOwnProperty.call(config, 'model')) return undefined;
    const next = { ...config };
    delete next['model'];
    return next;
  })();

  /** One `updateStep` batch for a slot change, carrying the legacy-key removal when needed. */
  const modelsPatch = (models: StepModelBinding | null): GraphMutation[] => [
    {
      kind: 'updateStep',
      nodeId: node.id,
      patch:
        configWithoutLegacy === undefined ? { models } : { models, config: configWithoutLegacy },
    },
  ];

  /**
   * The language slot's source.
   *
   * A fresh pick is `user_selected` — the operator clicked it, and the server relies on that
   * label to protect the slot from the agent. Following the default is `default`. Keeping the
   * agent's own model while only changing the thinking tier preserves `agent_recommended`:
   * relabelling the recommendation as the operator's pick would quietly take the slot over.
   */
  const llmSource = (modelId: string): StepModelSource => {
    if (modelId === '') return 'default';
    if (llmBinding?.modelId === modelId && llmBinding.source === 'agent_recommended') {
      return 'agent_recommended';
    }
    return 'user_selected';
  };

  const writeLlm = (modelId: string, effort: ReasoningEffort, label: string): void => {
    // A pick that changes nothing still has one job when a legacy pin exists: clearing the
    // shadow. Otherwise it would spend an undo entry on a no-op.
    const unchanged =
      modelId === (llmBinding?.modelId ?? '') && effort === bindingEffort;
    if (unchanged && configWithoutLegacy === undefined) return;
    const slot: StepLlmSlotBinding = {
      source: llmSource(modelId),
      ...(modelId === '' ? {} : { modelId }),
      ...(effort === 'default' ? {} : { reasoningEffort: effort }),
    };
    apply(modelsPatch({ llm: slot }), label);
    // The draft keeps the operator's choice until the graph confirms it (see the effect).
    setLlmDraft(modelId);
    setEffortDraft(effort);
  };

  const writeImage = (modelId: string): void => {
    if (modelId === (imageBinding?.modelId ?? '') && configWithoutLegacy === undefined) return;
    apply(
      modelsPatch({
        image: {
          ...(modelId === '' ? {} : { modelId }),
          source: modelId === '' ? 'default' : 'user_selected',
        },
      }),
      modelId === '' ? '恢复默认生图模型' : '指定本步生图模型',
    );
    setImageDraft(modelId);
  };

  /**
   * 恢复默认 clears both slots in one patch that enters the undo stack once.
   *
   * `models: null` is the contract's "every slot follows the workspace default", which also
   * removes the single-step thinking override — that override only means something next to a
   * chosen model, so leaving it behind would pin a step the operator just un-pinned.
   */
  const resetModels = (): void => {
    setClampNotice(undefined);
    apply(modelsPatch(null), '恢复默认模型');
  };

  /**
   * 切换到模型库: drop the legacy `config.model` shadow and pin the matched model (or the
   * default) in the slot the runtime actually reads.
   */
  const switchLegacyToLibrary = (): void => {
    const legacy = legacyModelName(node);
    if (legacy === undefined) return;
    const matched = catalog?.byKey[legacy];
    apply(
      [
        {
          kind: 'updateStep',
          nodeId: node.id,
          patch: {
            ...(configWithoutLegacy === undefined ? {} : { config: configWithoutLegacy }),
            models: {
              llm:
                matched === undefined
                  ? { source: 'default' }
                  : { modelId: matched.modelId, source: 'user_selected' },
            },
          },
        },
      ],
      '切换到模型库',
    );
    setClampNotice(undefined);
    setLlmDraft(matched?.modelId ?? '');
    setEffortDraft('default');
  };

  const defaultLlm = catalog?.defaults.llmModelId === undefined
    ? undefined
    : catalog.byId[catalog.defaults.llmModelId];
  const defaultImage = catalog?.defaults.imageModelId === undefined
    ? undefined
    : catalog.byId[catalog.defaults.imageModelId];
  const followLlmLabel =
    defaultLlm === undefined ? '跟随默认' : `跟随默认（${defaultLlm.displayName}）`;
  const followImageLabel =
    defaultImage === undefined ? '跟随默认生图模型' : `跟随默认生图模型（${defaultImage.displayName}）`;

  const llmTriggerText =
    llmDraft === ''
      ? followLlmLabel
      : catalog?.byId[llmDraft] === undefined
        ? `${llmDraft}（模型不可用）`
        : `${catalog.byId[llmDraft].displayName}（${catalog.byId[llmDraft].providerName}）`;
  const imageTriggerText =
    imageDraft === ''
      ? followImageLabel
      : catalog?.byId[imageDraft] === undefined
        ? `${imageDraft}（模型不可用）`
        : `${catalog.byId[imageDraft].displayName}（${catalog.byId[imageDraft].providerName}）`;

  const effective = effectiveLlmEntry(node, catalog);
  const visionHint =
    catalog !== null && stepDependsOnVision(node, skill) && modelLacksVision(effective);

  // The thinking selector follows the currently resolved model (draft pick, else default) and
  // clamps any unsupported tier for display. The runtime applies the same clamp server-side.
  const reasoningSpec = reasoningSpecFor(llmEntryFor(llmDraft));
  const effortClamp = clampReasoningEffort(reasoningSpec, effortDraft);
  const effectiveEffort = effortClamp.effort;
  const effortOptions: ReasoningEffort[] = ['default', ...reasoningSpec.tiers];
  const derivedClampNotice = clampNoticeFor(reasoningSpec, effortClamp);
  const effortClampNotice =
    derivedClampNotice ??
    (clampNotice?.key === `${node.id}\u0001${llmDraft}\u0001${effortDraft}`
      ? clampNotice.text
      : undefined);
  const reasoningNote = reasoningSpec.note;

  /**
   * The image slot's three answers: the step calls `generate_image`, it does not, or its tool
   * grants cannot be read yet. Only the middle one hides the slot — an unloaded skill list must
   * not read as "this step generates no image".
   *
   * 3A: the grants judged here are the ones the runtime will use, i.e. the variant's own
   * `allowedTools` when its SKILL.md declares them, else the base skill's.
   */
  const imageToolState = stepImageToolState(node, skill);
  const imageSlotState: 'shown' | 'hidden' | 'pending' =
    imageToolState === 'used'
      ? 'shown'
      : imageToolState === 'unknown' && props.skillListLoaded !== true
        ? 'pending'
        : 'hidden';
  // The badge reports the binding's own origin, never a guess from the local draft: an
  // `agent_recommended` image model must not read as 手动指定 until the operator actually picks.
  const imageSource: StepModelSource = imageBinding?.source ?? 'default';
  /** The catalogue is unavailable; the slots stay, only the pickers degrade. */
  const degradedText = props.error === null ? '模型清单加载中…' : '模型清单加载失败，可重试';
  const degradedPicker = (
    slot: 'llm' | 'image',
  ): ReactElement => (
    <ModelPickerPlaceholder
      slot={slot}
      text={degradedText}
      {...(props.error === null
        ? {}
        : { onRetry: props.onReload, retryDisabled: props.readOnly })}
    />
  );

  const legacy = legacyModelVisible(node) ? legacyModelName(node) : undefined;
  const legacyMatched = legacy === undefined ? undefined : catalog?.byKey[legacy];
  const source = stepLlmSource(node);
  // The header states the step's *own* origin, so a step that only pins its image model
  // must not read as 跟随默认 while the slot below it says 手动指定.
  const sectionSource: StepModelSource =
    source === 'default' ? (imageBinding?.modelId === undefined ? 'default' : imageBinding.source) : source;
  const anyBinding = node.models !== undefined &&
    (node.models.llm !== undefined || node.models.image !== undefined);
  // A legacy `config.model` pin is a binding too, just one the model centre cannot see: the only
  // way to "follow the default" on such a step is 恢复默认 (or 切换到模型库), so the button must
  // be offered for it — otherwise the shadow has no clear action at all.
  const canReset = anyBinding || legacy !== undefined;

  return (
    <section data-step-models="true" className="space-y-space-md">
      <div className="flex items-center justify-between gap-2">
        <h3 className="font-title-md text-title-md text-text-primary">使用模型</h3>
        <span className="flex shrink-0 items-center gap-1.5">
          {canReset ? (
            <button
              type="button"
              data-model-reset="true"
              disabled={props.readOnly}
              onClick={resetModels}
              className="font-label-sm text-label-sm text-text-secondary underline-offset-2 hover:text-accent-ink hover:underline disabled:cursor-not-allowed disabled:opacity-50"
            >
              恢复默认
            </button>
          ) : null}
          <ModelSourceBadge source={sectionSource} />
        </span>
      </div>

      <div className="space-y-1.5" data-model-slot="llm">
        <label className="block font-label-sm text-label-sm text-text-secondary">
          主模型（语言模型）
        </label>
        {catalog === null ? (
          degradedPicker('llm')
        ) : (
          <ModelSelect
            slot="llm"
            ariaLabel="主模型（语言模型）"
            value={llmDraft}
            followLabel={followLlmLabel}
            triggerText={llmTriggerText}
            groups={llmGroups(catalog)}
            disabled={props.readOnly}
            onChange={(modelId) => {
              const nextSpec = reasoningSpecFor(llmEntryFor(modelId));
              const nextClamp = clampReasoningEffort(nextSpec, effortDraft);
              const notice = clampNoticeFor(nextSpec, nextClamp);
              setClampNotice(
                notice === undefined
                  ? undefined
                  : { key: `${node.id}\u0001${modelId}\u0001${nextClamp.effort}`, text: notice },
              );
              writeLlm(
                modelId,
                nextClamp.effort,
                modelId === '' ? '恢复默认模型' : '指定本步模型',
              );
            }}
          />
        )}

        {visionHint ? (
          <div
            data-vision-warning="true"
            className="mt-2 flex items-start gap-2 rounded-lg border border-warning/50 bg-warning-soft p-2.5"
          >
            <Icon name="info" size={16} className="mt-0.5 shrink-0 text-warning-ink" />
            <p className="font-body-sm text-body-sm leading-snug text-warning-ink">
              该步骤依赖页面截图，所选模型不支持多模态看图，可能影响执行准确度
            </p>
          </div>
        ) : null}

        {legacy === undefined ? null : (
          <div
            data-legacy-model="true"
            className="mt-2 rounded-lg border border-border bg-surface-sunken px-2.5 py-1.5"
          >
            <div className="flex items-center justify-between gap-2">
              <span className="min-w-0 truncate font-body-sm text-body-sm text-text-secondary">
                {legacyMatched === undefined
                  ? catalog === null
                    ? // Without the catalogue we cannot tell whether the name is managed or not.
                      `旧模型名：${legacy}`
                    : `旧模型名（未纳入渠道管理）：${legacy}`
                  : `旧模型名（已匹配渠道模型）：${legacy}`}
              </span>
              <button
                type="button"
                data-switch-to-model-library="true"
                disabled={props.readOnly}
                onClick={switchLegacyToLibrary}
                className="shrink-0 font-label-sm text-label-sm text-accent-ink underline-offset-2 hover:underline disabled:cursor-not-allowed disabled:opacity-50"
              >
                切换到模型库
              </button>
            </div>
          </div>
        )}

        {/*
          * The thinking tier is the step's own data, not a property of the catalogue: it stays
          * usable when the model list failed to load (and, per T2-A, an override on top of
          * 跟随默认 is honoured at run time).
          */}
        <div className="space-y-1.5 pt-1">
          <label className="block font-label-sm text-label-sm text-text-secondary">
            思考强度
          </label>
          {reasoningSpec.tiers.length === 0 ? (
            <p
              data-model-effort-note="true"
              className="rounded-lg bg-warning-soft/40 px-2 py-1 font-body-sm text-body-sm text-warning-ink"
            >
              {reasoningNote ?? '该模型不支持思考强度调节'}
            </p>
          ) : (
            <>
              <div
                role="group"
                aria-label="单步思考强度"
                data-model-effort-group="true"
                className="flex flex-wrap gap-0.5 rounded-lg border border-border bg-surface-sunken p-0.5"
              >
                {effortOptions.map((effort) => (
                  <button
                    key={effort}
                    type="button"
                    aria-pressed={effectiveEffort === effort}
                    data-model-effort={effort}
                    disabled={props.readOnly}
                    onClick={() => {
                      setClampNotice(undefined);
                      writeLlm(
                        llmDraft,
                        effort,
                        effort === 'default' ? '继承模型默认思考强度' : '修改思考强度',
                      );
                    }}
                    className={
                      effectiveEffort === effort
                        ? 'h-7 min-w-[40px] flex-1 basis-[44px] rounded-md border border-border/70 bg-surface-raised px-1 font-label-sm text-label-sm font-semibold whitespace-nowrap text-accent-ink shadow-sm'
                        : 'h-7 min-w-[40px] flex-1 basis-[44px] rounded-md px-1 font-label-sm text-label-sm whitespace-nowrap text-text-secondary hover:text-text-primary disabled:cursor-not-allowed disabled:opacity-50'
                    }
                  >
                    {EFFORT_LABEL[effort]}
                  </button>
                ))}
              </div>
              {effortClampNotice === undefined ? null : (
                <p
                  role="status"
                  data-model-effort-clamp="true"
                  className="rounded-lg bg-warning-soft/40 px-2 py-1 font-body-sm text-body-sm text-warning-ink"
                >
                  {effortClampNotice}
                </p>
              )}
              {reasoningNote === undefined ? null : (
                <p
                  data-model-effort-note="true"
                  className="rounded-lg bg-warning-soft/40 px-2 py-1 font-body-sm text-body-sm text-warning-ink"
                >
                  {reasoningNote}
                </p>
              )}
            </>
          )}
        </div>
      </div>

      {imageSlotState === 'hidden' ? null : (
        <div className="space-y-1.5 pt-1" data-model-slot="image">
          <div className="flex items-center justify-between gap-2">
            <label className="font-label-sm text-label-sm text-text-secondary">
              生图模型（本步使用生图工具）
            </label>
            {imageSlotState === 'shown' ? (
              <ModelSourceBadge source={imageSource} />
            ) : null}
          </div>
          {imageSlotState === 'pending' ? (
            <ModelPickerPlaceholder slot="image" text="技能信息加载中…" />
          ) : catalog === null ? (
            degradedPicker('image')
          ) : (
            <ModelSelect
              slot="image"
              ariaLabel="生图模型"
              value={imageDraft}
              followLabel={followImageLabel}
              triggerText={imageTriggerText}
              groups={imageGroups(catalog)}
              disabled={props.readOnly}
              onChange={writeImage}
            />
          )}
        </div>
      )}
    </section>
  );
}

/**
 * A slot whose picker is unavailable, drawn in place of the trigger.
 *
 * Used for both degradations — the catalogue read failed, or the skill list has not loaded yet
 * — so the slot keeps its heading and the section never collapses into nothing. The retry link
 * is `text-accent-ink` on the sunken ground: plain `text-accent` measured 4.01:1 (light) / 4.39:1
 * (dark) on the amber ground an earlier version of this row used, below the 4.5:1 floor.
 */
function ModelPickerPlaceholder(props: {
  slot: 'llm' | 'image';
  text: string;
  onRetry?: () => void;
  retryDisabled?: boolean;
}) {
  return (
    <div
      data-model-placeholder={props.slot}
      className="flex h-[32px] w-full items-center justify-between gap-2 rounded-lg border border-border bg-surface-sunken px-2.5"
    >
      <span className="min-w-0 truncate font-body-sm text-body-sm text-text-secondary">
        {props.text}
      </span>
      {props.onRetry === undefined ? null : (
        <button
          type="button"
          data-model-reload="true"
          disabled={props.retryDisabled === true}
          onClick={props.onRetry}
          className="shrink-0 font-label-sm text-label-sm text-accent-ink underline underline-offset-2 hover:opacity-80 disabled:cursor-not-allowed disabled:opacity-50"
        >
          重试
        </button>
      )}
    </div>
  );
}

/**
 * 跟随默认 / 主 Agent 推荐 / 手动指定.
 *
 * Values are S2's: the two "someone pinned this" states share the accent tint, the default
 * state stays neutral. The dark column's accent-ink (#93c5fd) on accent-soft (#172554) is
 * pinned at ≥4.5:1 by `theme-contrast.test.ts`.
 */
export function ModelSourceBadge(props: { source: StepModelSource }) {
  const cls =
    props.source === 'default'
      ? 'bg-surface-sunken text-text-secondary'
      : 'bg-accent-soft text-accent-ink';
  return (
    <span
      data-model-source-badge={props.source}
      className={`shrink-0 rounded px-1.5 py-0.5 font-label-sm text-label-sm ${cls}`}
    >
      {MODEL_SOURCE_LABEL[props.source]}
    </span>
  );
}

function optionOf(entry: ModelCatalogEntry): ModelSelectOption {
  const chips: Array<{ text: string; tone?: 'accent' | 'neutral' }> = [];
  if (modelAcceptsImages(entry)) chips.push({ text: '多模态', tone: 'accent' });
  const context = modelContextLabel(entry);
  if (context !== undefined) chips.push({ text: context, tone: 'neutral' });
  return {
    id: entry.modelId,
    label: entry.displayName,
    ...(chips.length === 0 ? {} : { chips }),
    ...(entry.purposeNote === undefined ? {} : { note: entry.purposeNote }),
  };
}

/** The enabled language models, grouped by channel. Only these may be picked. */
export function llmGroups(catalog: ModelCatalog): ModelSelectGroup[] {
  return catalog.groups
    .map((group) => ({
      providerId: group.providerId,
      providerName: group.providerName,
      options: group.models.filter((model) => model.kind === 'llm').map(optionOf),
    }))
    .filter((group) => group.options.length > 0);
}

/** The enabled image models, grouped by channel. */
export function imageGroups(catalog: ModelCatalog): ModelSelectGroup[] {
  return catalog.groups
    .map((group) => ({
      providerId: group.providerId,
      providerName: group.providerName,
      options: group.models.filter((model) => model.kind === 'image').map(optionOf),
    }))
    .filter((group) => group.options.length > 0);
}