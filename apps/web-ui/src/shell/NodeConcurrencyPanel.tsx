import { useEffect, useMemo, useState } from 'react';
import type { GraphIR, GraphMutation, SkillEvolutionNodeState, StepNode } from '@secondloop/core';
import type { ConcurrencyLane } from '@secondloop/ui-canvas';
import {
  aggregateItemProgress,
  itemCountBadge,
  laneBadgeLabel,
} from '@secondloop/ui-canvas';
import type { ItemApprovalBody, RunNodeItem, SampleTrialResponse } from '../api.js';
import {
  itemPreviewText,
  itemStateLabel,
  itemUiState,
  pickTrialSample,
  sampleLabel,
  trialCompare,
} from '../lib/reviewItems.js';
import { Icon } from '../icons/Icon.js';

/**
 * The right-hand step drawer's per-item concurrency section (Issue #52 stage B, screen
 * `f4c52e0d49654a19a0bfe2c042675551`).
 *
 * Top dual-mode switch (edit the whole template vs one item), the minimal lineage switch,
 * the single-sample trial with a before/after compare card, and the hot-inheritance status
 * bar. Every technical id (lineageId, itemKey internals) stays hidden: the operator only
 * ever sees item numbers and labels.
 */

export interface HotInheritView {
  appliedVersion?: string;
  previousVersion?: string;
  pendingCount?: number;
  runningOldCount?: number;
  queuedCount?: number;
  /** True while B4 holds the single-writer evolution claim for this node. */
  running?: boolean;
}

export interface ConcurrencyStepPanelProps {
  graph: GraphIR;
  node: StepNode;
  lane: ConcurrencyLane;
  runId: string | null;
  items: readonly RunNodeItem[];
  autoRelease?: boolean;
  loading?: boolean;
  error?: string | null;
  readOnly?: boolean;
  evolutionState?: SkillEvolutionNodeState;
  hotInherit?: HotInheritView;
  onPropose?(mutations: GraphMutation[], label: string): void;
  onItemApproval?(itemKey: string, body: ItemApprovalBody): Promise<void> | void;
  onSampleTrial?(body: { itemKey?: string; elementId?: string }): Promise<SampleTrialResponse | null> | void;
  onSetLineage?(edgeId: string, lineageInherit: boolean): Promise<void> | void;
  onRetryFailed?(): Promise<unknown> | void;
  onOpenBatchReview?(): void;
  onReload?(): void;
  onViewVersions?(): void;
}

const PRIMARY_BTN =
  'flex h-7 items-center justify-center gap-1 rounded-lg bg-accent-solid px-3 font-label-md text-label-md text-white hover:bg-accent-solid-hover disabled:cursor-not-allowed disabled:opacity-50';
const SECONDARY_BTN =
  'flex h-7 items-center justify-center gap-1 rounded-lg border border-border bg-surface-raised px-2.5 font-label-md text-label-md text-text-primary hover:bg-surface-sunken disabled:cursor-not-allowed disabled:opacity-50';

function hotInheritLine(props: {
  evolutionState?: SkillEvolutionNodeState;
  hotInherit?: HotInheritView;
}): { version: string; text: string; pending: number } | null {
  const applied = props.evolutionState?.applied;
  const view = props.hotInherit;
  if (applied === undefined && view?.appliedVersion === undefined) return null;
  const version = view?.appliedVersion ?? 'v2';
  const previous = view?.previousVersion ?? 'v1';
  const pending = view?.pendingCount ?? (props.evolutionState?.pending === undefined ? 0 : 1);
  const runningOld = view?.runningOldCount ?? 0;
  const queued = view?.queuedCount ?? 0;
  const head =
    runningOld > 0 || queued > 0
      ? `热继承进化：已应用 ${version}（在途 ${String(runningOld)} 条按 ${previous} 跑完，排队 ${String(queued)} 条自动继承 ${version}）`
      : `热继承进化：已应用 ${version}`;
  return {
    version,
    pending,
    text: `${head} · 串行合并队列 ${String(pending)} 条待吸收${
      view?.running === true ? ' · 进化执行中' : ''
    }`,
  };
}

export function ConcurrencyStepPanel(props: ConcurrencyStepPanelProps) {
  const { node, lane, items, runId, readOnly = false } = props;
  const [mode, setMode] = useState<'template' | 'single'>('template');
  const [selectedKey, setSelectedKey] = useState<string>('');
  const [templateText, setTemplateText] = useState<string>(() => templateOf(node));
  const [editedContent, setEditedContent] = useState<string>('');
  const [trialBusy, setTrialBusy] = useState(false);
  const [trialResult, setTrialResult] = useState<SampleTrialResponse | null>(null);
  const [trialError, setTrialError] = useState<string | null>(null);
  const [saveNotice, setSaveNotice] = useState<string | null>(null);
  const [panelError, setPanelError] = useState<string | null>(null);
  const [retryBusy, setRetryBusy] = useState(false);

  useEffect(() => {
    setTemplateText(templateOf(node));
  }, [node.id, node.lightSpec?.prompt, node.skillRef?.variant?.skillMarkdown]);

  const preferred = useMemo(() => pickTrialSample(items), [items]);
  const selectedItem = useMemo(
    () => items.find((item) => item.itemKey === selectedKey) ?? preferred ?? items[0],
    [items, selectedKey, preferred],
  );
  const selectedIndex = selectedItem === undefined ? -1 : items.indexOf(selectedItem);
  const sampleIndex = preferred === undefined ? -1 : items.indexOf(preferred);

  useEffect(() => {
    setSelectedKey(preferred?.itemKey ?? '');
    setTrialResult(null);
    setTrialError(null);
  }, [preferred?.itemKey]);

  useEffect(() => {
    setEditedContent(selectedItem?.preview?.text ?? '');
  }, [selectedItem?.itemKey, selectedItem?.preview?.text]);

  const progress = aggregateItemProgress(items);
  const badge = itemCountBadge(items);
  const hot = hotInheritLine(props);
  const failedCount = progress.failed;
  const compare = trialCompare(selectedItem, trialResult);
  const statusRunning = progress.running > 0;

  const saveTemplate = (): void => {
    if (readOnly) return;
    if (node.kind === 'light') {
      props.onPropose?.(
        [{ kind: 'updateStep', nodeId: node.id, patch: { lightPrompt: templateText } }],
        '保存并发步骤模板',
      );
    } else if (node.skillRef?.variant !== undefined) {
      const variant = node.skillRef.variant;
      props.onPropose?.(
        [
          {
            kind: 'updateStep',
            nodeId: node.id,
            patch: {
              variant: {
                baseSkillId: variant.baseSkillId,
                baseSkillVersion: variant.baseSkillVersion,
                variantId: variant.variantId,
                skillMarkdown: templateText,
                scripts: { ...variant.scripts },
                inputs: variant.inputs,
                outputs: variant.outputs,
              },
            },
          },
        ],
        '保存并发步骤模板',
      );
    } else {
      props.onPropose?.(
        [{ kind: 'forkSkillVariant', nodeId: node.id, skillMarkdown: templateText }],
        '保存并发步骤模板',
      );
    }
    setSaveNotice('模板已保存，后续新条目将使用新模板');
  };

  const saveSingleAdjust = async (): Promise<void> => {
    if (selectedItem === undefined || readOnly) return;
    setPanelError(null);
    try {
      await props.onItemApproval?.(selectedItem.itemKey, {
        action: 'adjust',
        editedContent,
      });
      setSaveNotice('已按微调内容放行该条');
    } catch (cause) {
      setPanelError(cause instanceof Error ? cause.message : String(cause));
    }
  };

  const runSampleTrial = async (): Promise<void> => {
    if (selectedItem === undefined || runId === null) return;
    setTrialBusy(true);
    setTrialError(null);
    try {
      const result = await props.onSampleTrial?.({
        itemKey: selectedItem.itemKey,
        ...(selectedItem.elementId === undefined ? {} : { elementId: selectedItem.elementId }),
      });
      setTrialResult(result ?? null);
    } catch (cause) {
      setTrialError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setTrialBusy(false);
    }
  };

  const retryFailed = async (): Promise<void> => {
    if (failedCount === 0) return;
    setRetryBusy(true);
    setPanelError(null);
    try {
      await props.onRetryFailed?.();
    } catch (cause) {
      setPanelError(cause instanceof Error ? cause.message : String(cause));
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
          <span className="truncate font-label-md text-label-md text-text-primary">并发</span>
          <span
            data-concurrency-count={badge}
            className="inline-flex h-[18px] items-center rounded-full bg-accent-solid px-1.5 font-mono-sm text-mono-sm leading-none text-white"
          >
            {badge}
          </span>
        </div>
        <div className="flex items-center gap-1.5">
          {statusRunning ? (
            <span className="inline-flex items-center gap-1 rounded-full bg-accent-soft px-2 py-0.5 font-label-sm text-label-sm text-accent-ink">
              <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-accent" />
              运行中
            </span>
          ) : null}
          {props.onOpenBatchReview === undefined ? null : (
            <button
              type="button"
              data-open-batch-review="true"
              onClick={props.onOpenBatchReview}
              className="inline-flex items-center gap-1 rounded-lg border border-border bg-surface px-2 py-0.5 font-label-sm text-label-sm text-text-primary hover:bg-surface-sunken"
            >
              <Icon name="fact_check" size={13} />
              批量审校
            </button>
          )}
        </div>
      </header>

      <p className="font-label-sm text-label-sm text-text-secondary">{laneBadgeLabel(lane)}</p>

      {hot === null ? null : (
        <div
          data-hot-inherit-bar="true"
          className="flex flex-wrap items-center gap-1.5 rounded-lg border border-lane-same-border bg-lane-same-bg px-2.5 py-1.5 font-label-sm text-label-sm text-text-secondary"
        >
          <Icon name="auto_awesome" size={13} className="shrink-0 text-accent-ink" />
          <span className="min-w-0 flex-1 break-words" data-hot-inherit-text="true">
            {hot.text}
          </span>
          <button
            type="button"
            data-view-versions="true"
            onClick={() => props.onViewVersions?.()}
            className="shrink-0 font-label-sm text-label-sm text-accent-ink hover:underline"
          >
            查看版本
          </button>
        </div>
      )}

      {props.loading === true ? (
        <p className="font-body-sm text-body-sm text-text-muted">正在读取条目清单…</p>
      ) : props.error !== null && props.error !== undefined ? (
        <div className="flex items-center justify-between gap-2 rounded-lg border border-danger/30 bg-danger-soft/40 px-2.5 py-1.5 font-body-sm text-body-sm text-danger-ink">
          <span className="min-w-0 break-words">条目读取失败：{props.error}</span>
          <button type="button" onClick={() => props.onReload?.()} className="shrink-0 underline">
            重试
          </button>
        </div>
      ) : (
        <>
          <div
            role="tablist"
            aria-label="并发编辑范围"
            className="grid grid-cols-2 gap-1 rounded-lg border border-border bg-surface-sunken p-0.5"
          >
            <button
              type="button"
              role="tab"
              data-edit-scope="template"
              aria-selected={mode === 'template'}
              disabled={readOnly}
              onClick={() => setMode('template')}
              className={`flex h-7 items-center justify-center rounded-md px-2 font-label-md text-label-md transition-colors disabled:opacity-50 ${
                mode === 'template'
                  ? 'bg-selected-bg font-semibold text-selected-ink shadow-sm'
                  : 'text-text-secondary hover:text-text-primary'
              }`}
            >
              修改全体模板 ({badge})
            </button>
            <button
              type="button"
              role="tab"
              data-edit-scope="single"
              aria-selected={mode === 'single'}
              disabled={readOnly || items.length === 0}
              onClick={() => setMode('single')}
              className={`flex h-7 items-center justify-center rounded-md px-2 font-label-md text-label-md transition-colors disabled:opacity-50 ${
                mode === 'single'
                  ? 'bg-selected-bg font-semibold text-selected-ink shadow-sm'
                  : 'text-text-secondary hover:text-text-primary'
              }`}
            >
              仅调单条 (#{selectedIndex >= 0 ? String(selectedIndex + 1) : 'k'} 本次)
            </button>
          </div>
          <p className="font-label-sm text-label-sm text-text-muted" data-edit-scope-note="true">
            {mode === 'template'
              ? `当前修改将同步作用于全部 ${badge} 并发线`
              : `仅调整本次第 #${selectedIndex >= 0 ? String(selectedIndex + 1) : 'k'} 条，不影响模板与其他条目`}
          </p>

          {items.length === 0 ? (
            <p className="font-body-sm text-body-sm text-text-muted" data-concurrency-empty="true">
              这个并发步骤还没有产出条目；运行后可在此逐条审校。
            </p>
          ) : null}

          {mode === 'template' ? (
            <div className="space-y-2" data-template-editor="true">
              <label className="block font-label-md text-label-md text-text-primary">步骤指令</label>
              <textarea
                rows={4}
                aria-label="并发步骤模板"
                value={templateText}
                readOnly={readOnly}
                onChange={(event) => setTemplateText(event.target.value)}
                placeholder="这一步对每一条要做什么…"
                className="w-full rounded-lg border border-border bg-surface px-2.5 py-2 font-body-sm text-body-sm leading-relaxed text-text-primary outline-none focus:border-accent focus:ring-2 focus:ring-accent/15 disabled:opacity-60"
              />
              <div className="flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  data-save-template="true"
                  disabled={readOnly}
                  onClick={saveTemplate}
                  className={PRIMARY_BTN}
                >
                  保存模板
                </button>
                {failedCount > 0 ? (
                  <button
                    type="button"
                    data-save-retry-failed="true"
                    disabled={readOnly || retryBusy}
                    onClick={() => void retryFailed()}
                    className={SECONDARY_BTN}
                  >
                    {retryBusy ? '重试中…' : `保存并仅重跑失败的 ${String(failedCount)} 条`}
                  </button>
                ) : null}
              </div>
            </div>
          ) : (
            <div className="space-y-2" data-single-editor="true">
              <label className="block font-label-md text-label-md text-text-primary">
                单条内容（第 #{selectedIndex >= 0 ? String(selectedIndex + 1) : 'k'} 条）
              </label>
              <textarea
                rows={4}
                aria-label="单条内容微调"
                value={editedContent}
                readOnly={readOnly}
                onChange={(event) => setEditedContent(event.target.value)}
                placeholder="可直接微调这一条的内容…"
                className="w-full rounded-lg border border-border bg-surface px-2.5 py-2 font-body-sm text-body-sm leading-relaxed text-text-primary outline-none focus:border-accent focus:ring-2 focus:ring-accent/15 disabled:opacity-60"
              />
              <button
                type="button"
                data-adjust-single="true"
                disabled={readOnly || selectedItem === undefined}
                onClick={() => void saveSingleAdjust()}
                className={PRIMARY_BTN}
              >
                单条微调放行
              </button>
            </div>
          )}

          {saveNotice === null ? null : (
            <p className="font-label-sm text-label-sm text-success-ink" data-save-notice="true">
              {saveNotice}
            </p>
          )}
          {panelError === null ? null : (
            <p className="rounded-lg bg-danger-soft/50 px-2.5 py-1.5 font-body-sm text-body-sm text-danger-ink">
              操作失败：{panelError}
            </p>
          )}
        </>
      )}

      {/* 并发血统对齐：极简二选一，不暴露技术 ID */}
      <div className="space-y-1.5 border-t border-border/60 pt-2.5" data-lineage-switch="true">
        <span className="block font-label-md text-label-md text-text-primary">并发血统对齐</span>
        <div className="grid grid-cols-1 gap-1">
          <button
            type="button"
            data-lineage-option="independent"
            aria-pressed={!lane.lineageInherit}
            disabled={readOnly}
            onClick={() => void props.onSetLineage?.(lane.edgeId, false)}
            className={`flex min-h-7 items-center justify-between gap-2 rounded-lg border px-2.5 py-1 text-left font-label-md text-label-md transition-colors disabled:opacity-50 ${
              !lane.lineageInherit
                ? 'border-lane-indep-border bg-lane-indep-bg text-independent-ink'
                : 'border-border bg-surface text-text-secondary hover:text-text-primary'
            }`}
          >
            <span>独立新列表</span>
            {!lane.lineageInherit ? <Icon name="check" size={14} /> : null}
          </button>
          <button
            type="button"
            data-lineage-option="same-source"
            aria-pressed={lane.lineageInherit}
            disabled={readOnly}
            onClick={() => void props.onSetLineage?.(lane.edgeId, true)}
            className={`flex min-h-7 items-center justify-between gap-2 rounded-lg border px-2.5 py-1 text-left font-label-md text-label-md transition-colors disabled:opacity-50 ${
              lane.lineageInherit
                ? 'border-lane-same-border bg-lane-same-bg text-accent-ink'
                : 'border-border bg-surface text-text-secondary hover:text-text-primary'
            }`}
          >
            <span>与上游「{lane.sourceLabel}」逐条对应（沿用原 ID）</span>
            {lane.lineageInherit ? <Icon name="check" size={14} /> : null}
          </button>
        </div>
        <p className="font-label-sm text-label-sm text-text-muted">单条失败或剔除不发生错位</p>
      </div>

      {/* 挑 1 条样本单步试跑 */}
      <div className="space-y-2 border-t border-border/60 pt-2.5" data-sample-trial="true">
        <span className="block font-label-md text-label-md text-text-primary">
          挑 1 条样本单步试跑
        </span>
        {items.length === 0 ? (
          <p className="font-body-sm text-body-sm text-text-muted">
            运行一次后可从条目中挑 1 条样本单步试跑。
          </p>
        ) : (
          <>
            <select
              aria-label="样本条目"
              data-sample-picker="true"
              value={selectedItem?.itemKey ?? ''}
              onChange={(event) => {
                setSelectedKey(event.target.value);
                setTrialResult(null);
                setTrialError(null);
              }}
              className="h-8 w-full rounded-lg border border-border bg-surface px-2 font-body-sm text-body-sm text-text-primary outline-none focus:border-accent"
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
              disabled={runId === null || trialBusy || selectedItem === undefined}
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
          </>
        )}
      </div>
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
  return itemStateLabel(itemUiState(item));
}

/** The item's preview text, for callers that only need the body. */
export function itemRowPreview(item: RunNodeItem): string {
  return itemPreviewText(item);
}
