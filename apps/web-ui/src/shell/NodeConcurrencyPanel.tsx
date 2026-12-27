import { useEffect, useMemo, useState } from 'react';
import type {
  GraphIR,
  GraphMutation,
  SkillEvolutionNodeState,
  StepNode,
} from '@secondloop/core';
import type { ConcurrencyLane } from '@secondloop/ui-canvas';
import {
  aggregateItemProgress,
  describeRunError,
  itemCountBadge,
  progressSummary,
} from '@secondloop/ui-canvas';
import type { ItemApprovalBody, RunNodeItem, SampleTrialResponse } from '../api.js';
import {
  failedItemKeys,
  itemPreviewText,
  itemStatusLabel,
  pickTrialSample,
  sampleLabel,
  trialCompare,
} from '../lib/reviewItems.js';
import { isApprovalPoint } from './node-detail-helpers.js';
import { Icon } from '../icons/Icon.js';

/**
 * The right-hand step drawer's per-item concurrency section (Issue #52 stage B, slimmed
 * down by Issue #159 to the minimal 「概览与运行」 surface).
 *
 * Keeps only what the operator needs at a glance: a plain-Chinese intro, source + progress,
 * batch execution controls (review all / retry failed / pace / approval state) and a compact
 * single-sample trial. Editing the step instruction lives in 「设置与指令」; per-item edits
 * live in the batch review console.
 */

export interface ConcurrencyStepPanelProps {
  graph: GraphIR;
  node: StepNode;
  lane: ConcurrencyLane;
  runId: string | null;
  items: readonly RunNodeItem[];
  /** Authoritative planned item count from the run (Issue #167); absent means unknown. */
  plannedTotal?: number;
  autoRelease?: boolean;
  loading?: boolean;
  error?: string | null;
  readOnly?: boolean;
  evolutionState?: SkillEvolutionNodeState;
  onPropose?(mutations: GraphMutation[], label: string): void;
  onApplyDirect?(mutations: GraphMutation[], label: string): void;
  onItemApproval?(itemKey: string, body: ItemApprovalBody): Promise<void> | void;
  onSampleTrial?(body: {
    itemKey?: string;
    elementId?: string;
    patch?: Partial<StepNode>;
  }): Promise<SampleTrialResponse | null> | void;
  onSetLineage?(edgeId: string, lineageInherit: boolean): Promise<void> | void;
  onRetryFailed?(itemKeys?: string[]): Promise<unknown> | void;
  onOpenBatchReview?(): void;
  onReload?(): void;
  onViewVersions?(): void;
}

const PRIMARY_BTN =
  'flex h-7 items-center justify-center gap-1 rounded-lg bg-accent-solid px-3 font-label-md text-label-md text-white hover:bg-accent-solid-hover disabled:cursor-not-allowed disabled:opacity-50';
const SECONDARY_BTN =
  'flex h-7 items-center justify-center gap-1 rounded-lg border border-border bg-surface-raised px-2.5 font-label-md text-label-md text-text-primary hover:bg-surface-sunken disabled:cursor-not-allowed disabled:opacity-50';

function autoOptimized(props: { evolutionState?: SkillEvolutionNodeState }): boolean {
  return props.evolutionState?.applied?.origin === 'auto_evolution';
}

/** Default auto-release state derived from the graph config when no run response exists yet. */
function defaultAutoRelease(graph: GraphIR, node: StepNode): boolean {
  if (node.config?.['autoRelease'] === true) return true;
  return !isApprovalPoint(graph, node.id);
}

/**
 * The full draft fields the backend shallow-merges into the frozen `StepNode` snapshot
 * (`applyStepPatch`, routes.ts:5953-5977). Sending `lightPrompt` / `variant` at top level
 * would never update `lightSpec.prompt` / `skillRef.variant` (Issue #159 R1).
 */
function draftPatchOf(node: StepNode): Partial<StepNode> {
  const variant = node.skillRef?.variant;
  const config: Record<string, unknown> = { ...(node.config ?? {}) };
  // `applyStepPatch` shallow-merges config into the frozen snapshot. Omitting a cleared
  // browserProfileKey would leave the old account bound, so send the empty string the
  // runtime and `validateStepConfigForAgent` both accept as "no explicit binding"
  // (Issue #159 R2 P1-2).
  if (
    typeof config['browserProfileKey'] !== 'string' ||
    config['browserProfileKey'].trim() === ''
  ) {
    config['browserProfileKey'] = '';
  }
  // Legacy fast-step pin: `normalizedModelId` treats an empty string as absent, the config
  // validator accepts it, and `applyStepPatch` shallow-merges config — so an omitted key would
  // leave the frozen snapshot's old model behind. Send '' when the draft has no pin.
  if (typeof config['model'] !== 'string' || config['model'].trim() === '') {
    config['model'] = '';
  }
  const patch: Partial<StepNode> = {
    label: node.label,
    kind: node.kind,
    executionTier: node.executionTier,
    inputs: node.inputs.map((port) => ({ ...port })),
    outputs: node.outputs.map((port) => ({ ...port })),
    config,
  };
  if (node.skillRef !== undefined) {
    patch.skillRef = {
      skillId: node.skillRef.skillId,
      skillVersion: node.skillRef.skillVersion,
      ...(variant === undefined
        ? {}
        : {
            variant: {
              baseSkillId: variant.baseSkillId,
              baseSkillVersion: variant.baseSkillVersion,
              variantId: variant.variantId,
              skillMarkdown: variant.skillMarkdown,
              ...(variant.scripts === undefined ? {} : { scripts: { ...variant.scripts } }),
              inputs: variant.inputs.map((port) => ({ ...port })),
              outputs: variant.outputs.map((port) => ({ ...port })),
            },
          }),
    };
  }
  if (node.lightSpec !== undefined) {
    patch.lightSpec = {
      ...node.lightSpec,
      ...(node.lightSpec.transformConfig === undefined
        ? {}
        : { transformConfig: { ...node.lightSpec.transformConfig } }),
    };
  }
  if (node.mcp !== undefined) {
    patch.mcp = {
      ...node.mcp,
      arguments: { ...node.mcp.arguments },
    };
  }
  if (node.mcpServers !== undefined) {
    patch.mcpServers = node.mcpServers.map((mount) => ({
      ...mount,
      ...(mount.allowedTools === undefined ? {} : { allowedTools: [...mount.allowedTools] }),
    }));
  }
  // Shallow merge replaces the whole `models` object: an empty binding explicitly restores
  // every slot to the workspace default instead of leaving the old snapshot pins behind.
  // `{}` is a valid StepModelBinding and runtime `step.models?.slot` resolves it as default
  // (Issue #159 R2 P1-2).
  patch.models = node.models === undefined ? {} : { ...node.models };
  if (node.partialFailurePolicy !== undefined) {
    patch.partialFailurePolicy = node.partialFailurePolicy;
  }
  if (node.itemExecutionMode !== undefined) patch.itemExecutionMode = node.itemExecutionMode;
  if (node.allowCache !== undefined) patch.allowCache = node.allowCache;
  if (node.budget !== undefined) patch.budget = { ...node.budget };
  return patch;
}

export function ConcurrencyStepPanel(props: ConcurrencyStepPanelProps) {
  const { node, lane, items, runId, readOnly = false } = props;
  const [selectedKey, setSelectedKey] = useState<string>('');
  const [trialBusy, setTrialBusy] = useState(false);
  const [trialResult, setTrialResult] = useState<SampleTrialResponse | null>(null);
  const [trialError, setTrialError] = useState<string | null>(null);
  const [panelError, setPanelError] = useState<string | null>(null);
  const [retryBusy, setRetryBusy] = useState(false);

  const preferred = useMemo(() => pickTrialSample(items), [items]);
  const selectedItem = useMemo(
    () => items.find((item) => item.itemKey === selectedKey) ?? preferred ?? items[0],
    [items, selectedKey, preferred],
  );
  const sampleIndex = preferred === undefined ? -1 : items.indexOf(preferred);

  useEffect(() => {
    setSelectedKey(preferred?.itemKey ?? '');
    setTrialResult(null);
    setTrialError(null);
  }, [preferred?.itemKey]);

  const baseProgress = aggregateItemProgress(items);
  const plannedTotal = props.plannedTotal;
  const plannedKnown =
    plannedTotal !== undefined && Number.isFinite(plannedTotal) && plannedTotal >= 0;
  const progress: typeof baseProgress = plannedKnown
    ? (() => {
        const target = Math.max(Math.floor(plannedTotal as number), baseProgress.total);
        return {
          ...baseProgress,
          total: target,
          pending: baseProgress.pending + Math.max(0, target - baseProgress.total),
        };
      })()
    : baseProgress;
  const badge = itemCountBadge(items, props.plannedTotal);
  const failedKeys = failedItemKeys(items);
  const failedCount = failedKeys.length;
  const compare = trialCompare(selectedItem, trialResult);
  const executionMode = node.itemExecutionMode ?? 'parallel';
  const showAutoOptimized = autoOptimized(props);
  const effectiveAutoRelease = props.autoRelease ?? defaultAutoRelease(props.graph, node);

  const applyExecutionMode = (mode: 'parallel' | 'serial'): void => {
    if (readOnly || mode === executionMode) return;
    const mutations: GraphMutation[] = [
      {
        kind: 'updateStep',
        nodeId: node.id,
        patch: { itemExecutionMode: mode },
      },
    ];
    if (props.onApplyDirect !== undefined) {
      props.onApplyDirect(mutations, '调整执行节奏');
    } else {
      props.onPropose?.(mutations, '调整执行节奏');
    }
  };

  const runSampleTrial = async (): Promise<void> => {
    if (readOnly || selectedItem === undefined || runId === null) return;
    setTrialBusy(true);
    setTrialError(null);
    try {
      const result = await props.onSampleTrial?.({
        itemKey: selectedItem.itemKey,
        ...(selectedItem.elementId === undefined ? {} : { elementId: selectedItem.elementId }),
        patch: draftPatchOf(node),
      });
      setTrialResult(result ?? null);
    } catch (cause) {
      const raw = cause instanceof Error ? cause.message : String(cause);
      setTrialError(describeRunError(raw));
    } finally {
      setTrialBusy(false);
    }
  };

  const retryFailed = async (): Promise<void> => {
    if (readOnly || failedKeys.length === 0) return;
    setRetryBusy(true);
    setPanelError(null);
    try {
      // Explicitly pass the frontend's failed keys: `rejected` is shown as 已跳过 and must
      // not be silently included by the backend's retry-failed default set (Issue #159 R1).
      await props.onRetryFailed?.(failedKeys);
    } catch (cause) {
      const raw = cause instanceof Error ? cause.message : String(cause);
      setPanelError(describeRunError(raw));
    } finally {
      setRetryBusy(false);
    }
  };

  return (
    <section
      data-concurrency-panel="true"
      data-lane-kind={lane.kind}
      className="space-y-space-md rounded-xl border border-border bg-surface-raised p-space-md"
    >
      <header className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-accent-soft text-accent-ink">
            <Icon name="sync" size={14} />
          </span>
          <span className="truncate font-label-md text-label-md text-text-primary">批量执行</span>
          <span
            data-concurrency-count={badge}
            className="inline-flex h-[18px] items-center rounded-full bg-accent-solid px-1.5 font-mono-sm text-mono-sm leading-none text-white"
          >
            {badge}
          </span>
        </div>
        {progress.running > 0 || progress.waitingBrowser > 0 ? (
          <span className="inline-flex items-center gap-1 rounded-full bg-accent-soft px-2 py-0.5 font-label-sm text-label-sm text-accent-ink">
            <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-accent" />
            {progress.waitingBrowser > 0 ? '排队等浏览器' : '运行中'}
          </span>
        ) : null}
      </header>

      {showAutoOptimized ? (
        <div
          data-hot-inherit-bar="true"
          className="flex items-center justify-between gap-2 rounded-lg border border-border bg-surface px-2.5 py-1.5 font-label-sm text-label-sm text-text-secondary"
        >
          <span className="inline-flex min-w-0 items-center gap-1.5">
            <Icon name="auto_awesome" size={13} className="shrink-0 text-accent-ink" />
            已自动优化 ·
          </span>
          <button
            type="button"
            data-view-versions="true"
            onClick={() => props.onViewVersions?.()}
            className="shrink-0 font-label-sm text-label-sm text-accent-ink hover:underline"
          >
            查看改动
          </button>
        </div>
      ) : null}

      {props.loading === true ? (
        <p className="font-body-sm text-body-sm text-text-muted">正在读取条目清单…</p>
      ) : props.error !== null && props.error !== undefined ? (
        <div className="flex items-center justify-between gap-2 rounded-lg border border-danger/30 bg-danger-soft/40 px-2.5 py-1.5 font-body-sm text-body-sm text-danger-ink">
          <span className="min-w-0 break-words">条目读取失败：{describeRunError(props.error)}</span>
          <button type="button" onClick={() => props.onReload?.()} className="shrink-0 underline">
            重试
          </button>
        </div>
      ) : (
        <div
          data-batch-execution-summary="true"
          className="space-y-2.5 rounded-lg border border-border/60 bg-surface p-2.5"
        >
          <p className="font-label-sm text-label-sm leading-relaxed text-text-secondary">
            {`按上游列表「${lane.sourceLabel}」逐条处理`}
          </p>
          {items.length > 0 || props.plannedTotal !== undefined ? (
            <p
              data-batch-progress-summary="true"
              className="font-label-sm text-label-sm leading-relaxed text-text-muted"
            >
              {progressSummary(progress, plannedKnown)}
            </p>
          ) : null}
          <div className="flex flex-wrap items-center gap-1.5">
            {props.onOpenBatchReview === undefined ? null : (
              <button
                type="button"
                data-open-batch-review="true"
                onClick={props.onOpenBatchReview}
                className={SECONDARY_BTN}
              >
                <Icon name="fact_check" size={13} />
                查看全部条目
              </button>
            )}
            {failedCount > 0 ? (
              <button
                type="button"
                data-retry-failed-items="true"
                disabled={readOnly || retryBusy}
                onClick={() => void retryFailed()}
                className={SECONDARY_BTN}
              >
                {retryBusy ? '重试中…' : `仅重跑失败的 ${String(failedCount)} 条`}
              </button>
            ) : null}
          </div>

          <div className="space-y-1">
            <span className="block font-label-md text-label-md text-text-primary">执行节奏</span>
            <div className="grid grid-cols-2 gap-1" role="group" aria-label="执行节奏">
              <button
                type="button"
                data-execution-mode="parallel"
                aria-pressed={executionMode === 'parallel'}
                disabled={readOnly}
                onClick={() => applyExecutionMode('parallel')}
                className={`flex min-h-7 items-center justify-center rounded-lg border px-2 py-1 font-label-sm text-label-sm transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${
                  executionMode === 'parallel'
                    ? 'border-accent bg-accent-soft font-semibold text-accent-ink'
                    : 'border-border bg-surface text-text-secondary hover:text-text-primary'
                }`}
              >
                同时运行（更快）
              </button>
              <button
                type="button"
                data-execution-mode="serial"
                aria-pressed={executionMode === 'serial'}
                disabled={readOnly}
                onClick={() => applyExecutionMode('serial')}
                className={`flex min-h-7 items-center justify-center rounded-lg border px-2 py-1 font-label-sm text-label-sm transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${
                  executionMode === 'serial'
                    ? 'border-accent bg-accent-soft font-semibold text-accent-ink'
                    : 'border-border bg-surface text-text-secondary hover:text-text-primary'
                }`}
              >
                依次逐条（更稳、防风控）
              </button>
            </div>
          </div>

          <p className="font-label-sm text-label-sm text-text-muted" data-auto-release-note="true">
            {effectiveAutoRelease ? '每条跑完自动继续' : '每条跑完需我确认'}
          </p>
        </div>
      )}

      {panelError === null ? null : (
        <p className="rounded-lg bg-danger-soft/50 px-2.5 py-1.5 font-body-sm text-body-sm text-danger-ink">
          操作失败：{panelError}
        </p>
      )}

      {items.length > 0 ? (
        <div className="space-y-2 border-t border-border/60 pt-2.5" data-sample-trial="true">
          <span className="block font-label-md text-label-md text-text-primary">
            挑 1 条试跑这一步
          </span>
          <select
            aria-label="样本条目"
            data-sample-picker="true"
            value={selectedItem?.itemKey ?? ''}
            disabled={readOnly}
            onChange={(event) => {
              setSelectedKey(event.target.value);
              setTrialResult(null);
              setTrialError(null);
            }}
            className="h-8 w-full rounded-lg border border-border bg-surface px-2 font-body-sm text-body-sm text-text-primary outline-none focus:border-accent disabled:opacity-50"
          >
            {items.map((item, index) => (
              <option key={item.itemKey} value={item.itemKey}>
                {sampleLabel(item, index)}
              </option>
            ))}
          </select>
          {sampleIndex >= 0 && preferred !== undefined ? (
            <p className="font-label-sm text-label-sm text-text-muted" data-preferred-sample="true">
              优先推荐：{sampleLabel(preferred, sampleIndex)}
            </p>
          ) : null}
          <button
            type="button"
            data-run-sample-trial="true"
            disabled={readOnly || runId === null || trialBusy || selectedItem === undefined}
            onClick={() => void runSampleTrial()}
            className={PRIMARY_BTN}
          >
            <Icon name="play_arrow" size={14} filled />
            {trialBusy ? '试跑中…' : '用此条试跑这一步'}
          </button>
          {trialError === null ? null : (
            <p className="rounded-lg bg-danger-soft/50 px-2.5 py-1.5 font-body-sm text-body-sm text-danger-ink">
              试跑失败：{trialError}
            </p>
          )}
          {trialResult !== null &&
          trialResult.state === 'running' &&
          trialResult.after === undefined &&
          trialResult.preview === undefined &&
          trialResult.error === undefined ? (
            <p
              data-trial-running="true"
              className="flex items-center gap-1.5 rounded-lg border border-accent/30 bg-accent-soft/40 px-2.5 py-1.5 font-body-sm text-body-sm text-accent-ink"
            >
              <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-accent" />
              试跑仍在进行中，完成后这里会显示改后结果。
            </p>
          ) : null}
          {compare === null ? null : (
            <div className="grid grid-cols-1 gap-1.5" data-trial-compare="true">
              <div className="rounded-lg border border-danger/30 bg-danger-soft/30 p-2">
                <div className="mb-0.5 font-label-sm text-label-sm text-danger-ink">
                  {`改前（${
                    selectedItem === undefined ? '失败' : itemRowStateLabel(selectedItem)
                  }）`}
                </div>
                <p className="break-words font-body-sm text-body-sm leading-snug text-text-primary">
                  {compare.beforeText}
                </p>
              </div>
              <div
                className={`rounded-lg border p-2 ${
                  compare.ok
                    ? 'border-success/30 bg-success-soft/30'
                    : 'border-danger/30 bg-danger-soft/30'
                }`}
              >
                <div
                  className={`mb-0.5 font-label-sm text-label-sm ${
                    compare.ok ? 'text-success-ink' : 'text-danger-ink'
                  }`}
                >
                  {compare.ok ? '改后（本次试跑 · 成功）' : '改后（本次试跑 · 失败）'}
                </div>
                <p className="break-words font-body-sm text-body-sm leading-snug text-text-primary">
                  {compare.afterText}
                </p>
              </div>
            </div>
          )}
        </div>
      ) : null}
    </section>
  );
}

/** The step's editable template text: a light prompt or a skill variant body. */
export function templateOf(node: StepNode): string {
  if (node.kind === 'light') return node.lightSpec?.prompt ?? '';
  return node.skillRef?.variant?.skillMarkdown ?? '';
}

/** The visible status of one item row (shared by the drawer's picker and the console). */
export function itemRowStateLabel(item: RunNodeItem): string {
  return itemStatusLabel(item);
}

/** The item's preview text, for callers that only need the body. */
export function itemRowPreview(item: RunNodeItem): string {
  return itemPreviewText(item);
}
