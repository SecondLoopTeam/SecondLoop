import {
  aggregateItemProgress,
  canonicalItemStatus,
  canonicalItemStatusLabel,
  describeRunError,
  isAwaitingApprovalState,
  normalizeItemState,
} from '@secondloop/ui-canvas';
import type { CanonicalItemStatus, ItemProgress, ItemUiState } from '@secondloop/ui-canvas';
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
  { id: 'pending', label: '等待中' },
  { id: 'approved', label: '已完成' },
  { id: 'excluded', label: '已跳过' },
  { id: 'failed', label: '失败' },
  { id: 'takeover', label: '待确认' },
];

export function itemUiState(item: Pick<RunNodeItem, 'state'>): ItemUiState {
  return normalizeItemState(item.state);
}

/** True only for the real approvable wire state (`awaiting_approval`). */
export function isAwaitingApproval(item: Pick<RunNodeItem, 'state'>): boolean {
  return isAwaitingApprovalState(item.state);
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
  running: number;
  waitingBrowser: number;
  approved: number;
  excluded: number;
  failed: number;
  takeover: number;
  text: string;
}

/** Fold the run's planned total into a row-based aggregate (Issue #167). */
function withPlannedTotal(progress: ItemProgress, plannedTotal?: number): ItemProgress {
  if (plannedTotal === undefined || !Number.isFinite(plannedTotal) || plannedTotal < 0) {
    return progress;
  }
  const target = Math.max(Math.floor(plannedTotal), progress.total);
  return {
    ...progress,
    total: target,
    pending: progress.pending + Math.max(0, target - progress.total),
  };
}

/** The console header's aggregate line in the canonical status words (Issue #159/#167). */
export function reviewAggregate(
  items: readonly RunNodeItem[],
  plannedTotal?: number,
): ReviewAggregateLine {
  const progress: ItemProgress = withPlannedTotal(aggregateItemProgress(items), plannedTotal);
  // Only items that actually reached an output count as 「已产出」: a `queued` row that has
  // not been enqueued yet must never inflate the numerator (Issue #167).
  const produced = progress.approved + progress.excluded + progress.takeover;
  const plannedKnown =
    plannedTotal !== undefined && Number.isFinite(plannedTotal) && plannedTotal >= 0;
  // Unknown plan: absolute counts only, never `共 rows` — the row count is a lower bound, not
  // the planned total (Issue #167 P1).
  const text = plannedKnown
    ? [
        `共 ${String(progress.total)}`,
        `等待中 ${String(progress.pending)}`,
        `排队等浏览器 ${String(progress.waitingBrowser)}`,
        `运行中 ${String(progress.running)}`,
        `待确认 ${String(progress.takeover)}`,
        `已完成 ${String(progress.approved)}`,
        `失败 ${String(progress.failed)}`,
        `已跳过 ${String(progress.excluded)}`,
      ].join(' · ')
    : [
        `已产出 ${String(produced)} 条`,
        `等待中 ${String(progress.pending)} 条`,
        `排队等浏览器 ${String(progress.waitingBrowser)} 条`,
        `运行中 ${String(progress.running)} 条`,
        `待确认 ${String(progress.takeover)} 条`,
        `已完成 ${String(progress.approved)} 条`,
        `失败 ${String(progress.failed)} 条`,
        `已跳过 ${String(progress.excluded)} 条`,
      ].join(' · ');
  return {
    produced,
    total: progress.total,
    pending: progress.pending,
    running: progress.running,
    waitingBrowser: progress.waitingBrowser,
    approved: progress.approved,
    excluded: progress.excluded,
    failed: progress.failed,
    takeover: progress.takeover,
    text,
  };
}

/** The top-bar aggregate pending entry text: `1 处待确认（待确认 12/20）`. */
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
  // Only real `awaiting_approval` rows can be released by the backend; pure `queued` rows
  // must not open the batch entry or count towards its numerator (Issue #159 R1).
  const pending = items.filter(isAwaitingApproval).length;
  if (pending <= 0) return null;
  return {
    pending,
    total: items.length,
    text: `1 处待确认（待确认 ${String(pending)}/${String(items.length)}）`,
  };
}

/** The canonical state key for one item row (Issue #159). */
export function itemDisplayState(item: Pick<RunNodeItem, 'state' | 'waitingForBrowser'>): CanonicalItemStatus {
  return canonicalItemStatus(item.state, item.waitingForBrowser === true);
}

/** The canonical pill label for one item row. */
export function itemStatusLabel(item: Pick<RunNodeItem, 'state' | 'waitingForBrowser'>): string {
  return canonicalItemStatusLabel(item.state, item.waitingForBrowser === true);
}

/** The state pill label for one normalized UI state. */
export function itemStateLabel(state: ItemUiState): string {
  switch (state) {
    case 'pending':
      return '等待中';
    case 'running':
      return '运行中';
    case 'approved':
      return '已完成';
    case 'excluded':
      return '已跳过';
    case 'failed':
      return '失败';
    case 'takeover':
      return '待确认';
  }
}

const MACHINE_FILE_EXT =
  'json|jsonl|md|markdown|txt|html?|csv|tsv|xml|ya?ml|mp4|mov|webm|mkv|avi|m4v|mp3|wav|m4a|flac|png|jpe?g|gif|webp|bmp|svg|pdf|zip|tar|gz|log';
const MACHINE_FILE_BOUNDARY = '[\\s，,。；;：:、（）()\\[\\]【】「」]';
// Only a whole, delimiter-bounded filename token is machine noise: pure ASCII (including
// multi-dot versions such as `report.v2.pdf`), pure Chinese (`年度报告.pdf`), or a mixed token
// carrying digits (`报告2025.pdf`). A mixed token glued into Chinese prose (`附件report.pdf`)
// has no digit and must be preserved (Issue #159 R2 P2-6 / R3 P2-8).
const MACHINE_FILE_SEGMENT = new RegExp(
  `(^|${MACHINE_FILE_BOUNDARY})(?:` +
    `[A-Za-z0-9_-]+(?:\\.[A-Za-z0-9_-]+)*` +
    `|[\\u4e00-\\u9fff]+` +
    `|(?=[A-Za-z0-9_.\\u4e00-\\u9fff-]*\\d)[A-Za-z0-9_.\\u4e00-\\u9fff-]+` +
    `)\\.(?:${MACHINE_FILE_EXT})(?=$|${MACHINE_FILE_BOUNDARY})`,
  'giu',
);
const MACHINE_HASH_PATTERN =
  /\b[0-9a-f]{16,}\b|\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b|\b[A-Za-z0-9_-]*[0-9a-f]{16,}[A-Za-z0-9_-]*\b/giu;
const MACHINE_ID_PATTERN =
  /\b(?:item|elem|element|node|artifact|clip|video|file|asset|row|rec|record)[_-][A-Za-z0-9_-]{4,}\b/giu;

/**
 * Hide workspace paths, 16-char hashes, UUIDs, machine ids and whole bare filenames from
 * titles and sample summaries. Previews and trial bodies deliberately keep their raw text
 * (Issue #159 R2 P2-6): rewriting operator prose around `附件report.pdf` corrupted Chinese.
 */
export function stripMachineIdentifiers(raw: string): string {
  return raw
    .replace(/\/workspace\/[^\s，。；、）)]*/gu, '')
    .replace(MACHINE_FILE_SEGMENT, (_match, prefix: string) => prefix)
    .replace(MACHINE_HASH_PATTERN, '')
    .replace(MACHINE_ID_PATTERN, '')
    .replace(/[ \t]{2,}/gu, ' ')
    .replace(/^[\s·\-_:：,，;；]+|[\s·\-_:：,，;；]+$/gu, '')
    .trim();
}

/** The display title for an item: explicit readable title, else its ordinal. */
export function itemTitle(item: RunNodeItem, index: number): string {
  const title = stripMachineIdentifiers(item.title ?? '').replace(/\s+/gu, ' ');
  if (title !== '') return title;
  return `第 ${String(index + 1)} 条`;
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
  return items.filter(isAwaitingApproval).map((item) => item.itemKey);
}

/** The item keys currently failed, for 「一键仅重试失败项」. */
export function failedItemKeys(items: readonly RunNodeItem[]): string[] {
  return items.filter((item) => itemUiState(item) === 'failed').map((item) => item.itemKey);
}

/** The preview text shown in the console's right pane (never rewritten). */
export function itemPreviewText(item: RunNodeItem): string {
  const preview = item.preview?.text;
  if (preview !== undefined && preview !== '') return preview;
  if (item.error !== undefined && item.error !== '') return describeRunError(item.error);
  return '';
}

/** The readable sample label for the drawer's trial picker: ordinal + content summary. */
export function sampleLabel(item: RunNodeItem, index: number): string {
  const title = stripMachineIdentifiers(item.title ?? '');
  const raw =
    title ||
    stripMachineIdentifiers(itemPreviewText(item)) ||
    itemStatusLabel(item);
  const summary = raw.replace(/\s+/gu, ' ').trim();
  const clipped = summary.length > 24 ? `${summary.slice(0, 24)}…` : summary;
  return `第 ${String(index + 1)} 条 · ${clipped}`;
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
    (result.before?.text ?? '') ||
    (result.before?.error !== undefined && result.before.error !== ''
      ? describeRunError(result.before.error)
      : '') ||
    (before?.error !== undefined && before.error !== ''
      ? describeRunError(before.error)
      : '') ||
    (before?.preview?.text ?? '') ||
    '（无上次结果）';
  const afterText =
    (result.after?.text ?? '') ||
    (result.after?.error !== undefined && result.after.error !== ''
      ? describeRunError(result.after.error)
      : '') ||
    (result.preview?.text ?? '') ||
    (result.error !== undefined && result.error !== ''
      ? describeRunError(result.error)
      : '') ||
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
