import { aggregateItemProgress, normalizeItemState } from '@secondloop/ui-canvas';
import type { ItemProgress, ItemUiState } from '@secondloop/ui-canvas';
import type { NodeItemsResponse, RunNodeItem, SampleTrialResponse } from '../api.js';

/**
 * Pure helpers for the full-screen batch review console (Issue #52 stage B).
 *
 * The console's six filter states, per-state counts, item labels and the sample-trial
 * before/after projection all live here so they can be tested without a DOM and shared by
 * the canvas overlay and the drawer.
 */

export type ReviewFilter = 'all' | 'pending' | 'approved' | 'excluded' | 'failed' | 'takeover';

export interface ReviewFilterDef {
  id: ReviewFilter;
  label: string;
}

/** The six filters in the design's order. */
export const REVIEW_FILTERS: readonly ReviewFilterDef[] = [
  { id: 'all', label: '全部' },
  { id: 'pending', label: '待审' },
  { id: 'approved', label: '已放行' },
  { id: 'excluded', label: '已剔除' },
  { id: 'failed', label: '失败' },
  { id: 'takeover', label: '待接管' },
];

export function itemUiState(item: Pick<RunNodeItem, 'state'>): ItemUiState {
  return normalizeItemState(item.state);
}

export function filterReviewItems(
  items: readonly RunNodeItem[],
  filter: ReviewFilter,
): RunNodeItem[] {
  if (filter === 'all') return [...items];
  return items.filter((item) => itemUiState(item) === filter);
}

export function reviewFilterCounts(items: readonly RunNodeItem[]): Record<ReviewFilter, number> {
  const counts: Record<ReviewFilter, number> = {
    all: items.length,
    pending: 0,
    approved: 0,
    excluded: 0,
    failed: 0,
    takeover: 0,
  };
  for (const item of items) {
    const state = itemUiState(item);
    if (state !== 'running') counts[state] += 1;
  }
  return counts;
}

/** The filter pill text: `全部(20)` / `待审(12)` … */
export function filterLabel(def: ReviewFilterDef, count: number): string {
  return `${def.label}(${String(count)})`;
}

export interface ReviewAggregateLine {
  produced: number;
  total: number;
  pending: number;
  approved: number;
  excluded: number;
  failed: number;
  takeover: number;
  text: string;
}

/** The console header's aggregate line: `已产出 17/20 · 待审 12 · 已放行 3 · …`. */
export function reviewAggregate(items: readonly RunNodeItem[]): ReviewAggregateLine {
  const progress: ItemProgress = aggregateItemProgress(items);
  const produced = progress.approved + progress.excluded + progress.pending + progress.takeover;
  const text = [
    `已产出 ${String(produced)}/${String(progress.total)}`,
    `待审 ${String(progress.pending)}`,
    `已放行 ${String(progress.approved)}`,
    `剔除 ${String(progress.excluded)}`,
    `失败 ${String(progress.failed)}`,
    `待接管 ${String(progress.takeover)}`,
  ].join(' · ');
  return {
    produced,
    total: progress.total,
    pending: progress.pending,
    approved: progress.approved,
    excluded: progress.excluded,
    failed: progress.failed,
    takeover: progress.takeover,
    text,
  };
}

/** The top-bar aggregate pending entry text: `1 处待拍板（待审 12/20）`. */
export function pendingReviewEntryText(items: readonly RunNodeItem[]): string | null {
  const entry = pendingReviewEntry(items);
  return entry === null ? null : entry.text;
}

export interface PendingReviewEntry {
  pending: number;
  total: number;
  text: string;
}

/**
 * The aggregate review entry as data, not only a string.
 *
 * The top bar merges this with the plain step approvals into *one* badge, so it needs the
 * numbers rather than a finished sentence it would have to parse back apart.
 */
export function pendingReviewEntry(items: readonly RunNodeItem[]): PendingReviewEntry | null {
  const progress = aggregateItemProgress(items);
  // 待审 counts the items still awaiting a decision; a takeover row is a separate state and
  // is reported inside the console, not folded into the 待审 numerator.
  const pending = progress.pending;
  if (pending <= 0) return null;
  return {
    pending,
    total: progress.total,
    text: `1 处待拍板（待审 ${String(pending)}/${String(progress.total)}）`,
  };
}

/** The state pill label for one row. */
export function itemStateLabel(state: ItemUiState): string {
  switch (state) {
    case 'pending':
      return '待审';
    case 'running':
      return '运行中';
    case 'approved':
      return '已放行';
    case 'excluded':
      return '已剔除';
    case 'failed':
      return '失败';
    case 'takeover':
      return '待接管';
  }
}

/** The display title for an item: explicit title, else `#k` from its element id or key. */
export function itemTitle(item: RunNodeItem, index: number): string {
  const title = item.title?.trim();
  if (title !== undefined && title !== '') return title;
  if (item.elementId !== undefined && item.elementId !== '') return `#${item.elementId}`;
  return `#${String(index + 1)}`;
}

/** The short variant label (`v2`) derived from a variant hash when present. */
export function variantLabel(item: Pick<RunNodeItem, 'variantHash'>): string | null {
  const hash = item.variantHash?.trim();
  if (hash === undefined || hash === '') return null;
  const short = hash.startsWith('v') ? hash : `v${hash.slice(0, 4)}`;
  return short;
}

/** `v2 · 3.8s` meta line; either half may be absent. */
export function itemMetaLine(item: RunNodeItem): string {
  const parts: string[] = [];
  const variant = variantLabel(item);
  if (variant !== null) parts.push(variant);
  if (item.durationMs !== undefined && Number.isFinite(item.durationMs)) {
    parts.push(`${(item.durationMs / 1000).toFixed(1)}s`);
  }
  if (parts.length === 0 && item.attempt > 1) parts.push(`第 ${String(item.attempt)} 次`);
  return parts.join(' · ');
}

/** The failed sample preferred by the drawer's "pick 1 sample to trial" control. */
export function pickTrialSample(items: readonly RunNodeItem[]): RunNodeItem | undefined {
  return (
    items.find((item) => itemUiState(item) === 'failed') ??
    items.find((item) => itemUiState(item) === 'pending') ??
    items[0]
  );
}

/** The item keys that are ready to be released by 「放行当前全部已就绪项」. */
export function readyItemKeys(items: readonly RunNodeItem[]): string[] {
  return items
    .filter((item) => {
      const state = itemUiState(item);
      return state === 'pending';
    })
    .map((item) => item.itemKey);
}

/** The item keys currently failed, for 「一键仅重试失败项」. */
export function failedItemKeys(items: readonly RunNodeItem[]): string[] {
  return items.filter((item) => itemUiState(item) === 'failed').map((item) => item.itemKey);
}

/** The preview text shown in the console's right pane. */
export function itemPreviewText(item: RunNodeItem): string {
  const preview = item.preview;
  if (preview?.text !== undefined && preview.text !== '') return preview.text;
  if (item.error !== undefined && item.error !== '') return item.error;
  return '';
}

/** The upstream sample label for the drawer's trial picker. */
export function sampleLabel(item: RunNodeItem, index: number): string {
  const state = itemUiState(item);
  const id = item.elementId ?? String(index + 1);
  const title = itemTitle(item, index);
  // An item with no title of its own falls back to its own `#id`, which used to be printed
  // twice: `视频 #v17 · #v17`. When the title is that fallback, the id is the whole name.
  const name = title === `#${id}` ? `视频 #${id}` : `视频 #${id} · ${title}`;
  if (state === 'failed') return `⚠ ${name}（上次超时失败）`;
  if (state === 'approved') return `${name}（已成功）`;
  return name;
}

export interface TrialCompareView {
  beforeLabel: string;
  beforeText: string;
  afterLabel: string;
  afterText: string;
  ok: boolean;
}

/** Project the sample-trial response onto the drawer's 改前/改后 compare card. */
export function trialCompare(
  before: RunNodeItem | undefined,
  result: SampleTrialResponse | null,
): TrialCompareView | null {
  if (result === null) return null;
  // A trial that is still working has no 改后 to show yet. Rendering the empty compare card
  // anyway is what printed 「改后（本次试跑 · 成功）（本次试跑没有返回预览）」 for a child run
  // that had merely been created.
  if (
    result.state === 'running' &&
    result.after === undefined &&
    result.preview === undefined &&
    result.error === undefined
  ) {
    return null;
  }
  const beforeText =
    result.before?.text ??
    result.before?.error ??
    before?.error ??
    before?.preview?.text ??
    '（无上次结果）';
  const afterText =
    result.after?.text ??
    result.after?.error ??
    result.preview?.text ??
    result.error ??
    '';
  const ok = result.after?.error === undefined && result.error === undefined;
  const beforeKind = before === undefined ? '失败' : itemStateLabel(itemUiState(before));
  return {
    beforeLabel: `改前（${beforeKind}）`,
    beforeText,
    afterLabel: ok ? '改后（本次试跑 · 成功）' : '改后（本次试跑 · 失败）',
    afterText: afterText === '' ? '（本次试跑没有返回预览）' : afterText,
    ok,
  };
}

/** Whether a response carries items (defensive against an empty body). */
export function itemsOf(response: NodeItemsResponse | undefined): RunNodeItem[] {
  return response?.items ?? [];
}

/** Auto-release state from a response, defaulting off. */
export function autoReleaseOf(response: NodeItemsResponse | undefined): boolean {
  return response?.autoRelease === true;
}
