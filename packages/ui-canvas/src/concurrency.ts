import type { BipartiteEdge, GraphIR, GraphNode } from '@secondloop/core';

/**
 * Issue #52 stage B: the pure derivation behind the "flat tiled" concurrency canvas.
 *
 * The canvas never mutates the `GraphIR` to draw concurrency: stacked cards, swimlanes,
 * fan-out strands and the aggregate progress line are all derived from the `fanout` /
 * `lineageInherit` bits already on the edges plus the per-item list the run API returns.
 * Keeping that derivation pure means the canvas, the drawer and the batch review console
 * all agree on the same lane and progress numbers, and it is testable without React Flow.
 */

export type ConcurrencyLaneKind = 'same-source' | 'independent';

/** One derived per-item concurrency lane, anchored on its consumer step. */
export interface ConcurrencyLane {
  /** Stable id for React keys and hover linking. */
  id: string;
  /** The `element` fan-out edge that opened this lane. */
  edgeId: string;
  kind: ConcurrencyLaneKind;
  /** True when the outputs keep the source item ids (same-source resume). */
  lineageInherit: boolean;
  sourceArtifactId: string;
  sourceLabel: string;
  stepId: string;
  stepLabel: string;
  /** Artifacts the step produces; the lane's stacked output cards. */
  outputArtifactIds: readonly string[];
  /** Downstream steps that consume the whole output list (convergence). */
  convergenceTargetIds: readonly string[];
  /**
   * The runtime lineage this step's items carry (`run_items.lineage_id`), when the run has
   * item data. Two lanes with the same value are one lineage family even when their
   * immediate source lists differ, which is the whole point of grouping by the run.
   */
  lineageId?: string;
  /**
   * The hover family of this lane: runtime lineage when known, otherwise a graph-derived
   * key that traces the same-source chain back to its originating list artifact.
   */
  familyKey: string;
}

/** Runtime lineage ids keyed by step id, from `run_items.lineage_id`. */
export type LineageIdMap = Readonly<Record<string, string>>;

function nodeOf(graph: GraphIR, id: string): GraphNode | undefined {
  return graph.nodes.find((node) => node.id === id);
}

/**
 * Every per-item concurrency lane in the graph.
 *
 * An `element` edge is by definition artifact -> step (a list feeding a per-item consumer),
 * so one edge = one lane. A step fed by two element edges still gets one lane per edge,
 * because each source list is its own concurrency line.
 */
export function deriveConcurrencyLanes(
  graph: GraphIR,
  lineageIds?: LineageIdMap,
): ConcurrencyLane[] {
  const lanes: ConcurrencyLane[] = [];
  for (const edge of graph.edges) {
    if (edge.fanout !== 'element') continue;
    if (edge.direction !== 'artifact_to_step') continue;
    const source = nodeOf(graph, edge.source);
    const step = nodeOf(graph, edge.target);
    if (source === undefined || step === undefined) continue;
    if (source.nodeType !== 'artifact' || step.nodeType !== 'step') continue;
    const outputArtifactIds = graph.edges
      .filter((candidate) => candidate.source === step.id && candidate.direction === 'step_to_artifact')
      .map((candidate) => candidate.target);
    const convergenceTargetIds: string[] = [];
    for (const artifactId of outputArtifactIds) {
      for (const candidate of graph.edges) {
        if (candidate.source !== artifactId || candidate.direction !== 'artifact_to_step') continue;
        if (candidate.fanout === 'element') continue;
        if (!convergenceTargetIds.includes(candidate.target)) {
          convergenceTargetIds.push(candidate.target);
        }
      }
    }
    const lineageInherit = edge.lineageInherit === true;
    const lane: ConcurrencyLane = {
      id: `lane:${edge.id}`,
      edgeId: edge.id,
      kind: lineageInherit ? 'same-source' : 'independent',
      lineageInherit,
      sourceArtifactId: source.id,
      sourceLabel: source.label,
      stepId: step.id,
      stepLabel: step.label,
      outputArtifactIds,
      convergenceTargetIds,
      familyKey: '',
    };
    const runtime = lineageIds?.[step.id]?.trim();
    if (runtime !== undefined && runtime !== '') lane.lineageId = runtime;
    lane.familyKey = lineageFamilyKey(lane, { graph, ...(lineageIds === undefined ? {} : { lineageIds }) });
    lanes.push(lane);
  }
  return lanes;
}

/** The lane anchored on one step, if the step is a per-item consumer. */
export function laneForStep(graph: GraphIR, stepId: string): ConcurrencyLane | undefined {
  return deriveConcurrencyLanes(graph).find((lane) => lane.stepId === stepId);
}

/**
 * The list artifact a same-source lineage ultimately comes from.
 *
 * Two element lanes can name different immediate sources and still be one lineage: 并发1
 * consumes the整理后清单 while 并发2 consumes the 合并表 built from it. The runtime groups
 * their items under one `lineageId`, and this walk reproduces that group on a graph with no
 * item data: keep climbing while the upstream edge is a whole-list edge or a same-source
 * element edge, and stop at the first list that no step produces.
 */
export function lineageRootOfSource(graph: GraphIR, sourceArtifactId: string): string {
  const seen = new Set<string>();
  let current = sourceArtifactId;
  for (;;) {
    if (seen.has(current)) return current;
    seen.add(current);
    const producer = graph.edges.find(
      (edge) =>
        edge.target === current &&
        edge.direction === 'step_to_artifact' &&
        edge.kind === 'data',
    );
    if (producer === undefined) return current;
    const incoming = graph.edges.filter(
      (edge) =>
        edge.target === producer.source &&
        edge.direction === 'artifact_to_step' &&
        edge.kind === 'data',
    );
    if (incoming.length === 0) return current;
    // A same-source element edge carries the lineage through a per-item step; a whole-list
    // edge does the same implicitly. An independent element edge restarts the lineage, so
    // the walk stops at that list rather than merging two families.
    const lineageEdge =
      incoming.find((edge) => edge.fanout === 'element' && edge.lineageInherit === true) ??
      incoming.find((edge) => edge.fanout !== 'element');
    if (lineageEdge === undefined) return current;
    current = lineageEdge.source;
  }
}

/**
 * The lineage family a lane belongs to.
 *
 * Runtime `run_items.lineage_id` wins: the run is the authority on which items share a
 * lineage, and in the v5 fixture 并发1 and 并发2 both carry `lineage:videos` even though
 * their immediate sources are different lists (整理后清单 vs 合并表). Without item data the
 * graph fallback traces the same-source chain to the originating list artifact, and an
 * independent lane keeps a key of its own so it never lights a same-source sibling.
 */
export function lineageFamilyKey(
  lane: Pick<ConcurrencyLane, 'kind' | 'sourceArtifactId' | 'lineageInherit' | 'stepId'>,
  options: { graph?: GraphIR; lineageIds?: LineageIdMap } = {},
): string {
  const runtime = options.lineageIds?.[lane.stepId]?.trim();
  if (runtime !== undefined && runtime !== '') return `runtime:${runtime}`;
  if (options.graph !== undefined) {
    return lane.lineageInherit
      ? `same-source:${lineageRootOfSource(options.graph, lane.sourceArtifactId)}`
      : `independent:${lane.sourceArtifactId}`;
  }
  return `${lane.kind}:${lane.sourceArtifactId}`;
}

/** Runtime lineage ids by step, for the lanes' item lists. */
export function lineageIdsOfItems(
  nodeItems?: Readonly<Record<string, readonly { state?: string; lineageId?: string }[]>>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [stepId, items] of Object.entries(nodeItems ?? {})) {
    for (const item of items) {
      const lineageId = item.lineageId?.trim();
      if (lineageId !== undefined && lineageId !== '') {
        out[stepId] = lineageId;
        break;
      }
    }
  }
  return out;
}

function lanesWithLineage(graph: GraphIR, lineageIds?: LineageIdMap): ConcurrencyLane[] {
  return deriveConcurrencyLanes(graph, lineageIds);
}

/** Every lane id in the same lineage family as the given lane, itself included. */
export function lineageFamilyLaneIds(
  graph: GraphIR,
  laneId: string | null,
  lineageIds?: LineageIdMap,
): Set<string> {
  const lanes = lanesWithLineage(graph, lineageIds);
  const anchor = lanes.find((lane) => lane.id === laneId);
  if (anchor === undefined) return new Set<string>();
  return new Set(lanes.filter((lane) => lane.familyKey === anchor.familyKey).map((lane) => lane.id));
}

/** The source list cards of a lineage family, for the coordinated source highlight. */
export function lineageFamilySourceIds(
  graph: GraphIR,
  laneId: string | null,
  lineageIds?: LineageIdMap,
): Set<string> {
  const lanes = lanesWithLineage(graph, lineageIds);
  const anchor = lanes.find((lane) => lane.id === laneId);
  if (anchor === undefined) return new Set<string>();
  return new Set(
    lanes.filter((lane) => lane.familyKey === anchor.familyKey).map((lane) => lane.sourceArtifactId),
  );
}

/** The swimlane label: same-source keeps the source's identity, independent names its origin. */
export function laneBadgeLabel(lane: Pick<ConcurrencyLane, 'kind' | 'sourceLabel'>): string {
  return lane.kind === 'same-source'
    ? `同源续跑 · 沿用「${lane.sourceLabel}」`
    : `按项并发 · 源自「${lane.sourceLabel}」`;
}

/** The fan-out edge micro-label. */
export function laneFanoutLabel(lane: Pick<ConcurrencyLane, 'kind'>): string {
  return lane.kind === 'same-source' ? '同源续跑' : '按项并发';
}

/** The convergence edge micro-label: a per-item lane always folds back into a whole list. */
export function laneConvergenceLabel(): string {
  return '汇总';
}

/** How many stacked paper layers a concurrency card draws behind itself. */
export const STACK_LAYERS = 2;

/* ------------------------------------------------------------------ *
 * Item state + aggregate progress
 * ------------------------------------------------------------------ */

/**
 * The six review states the console filters on, plus `running` which is the in-flight
 * state the canvas progress line shows. Every backend spelling is normalised here so the
 * canvas, drawer and console never each invent their own mapping.
 */
export type ItemUiState = 'pending' | 'running' | 'approved' | 'excluded' | 'failed' | 'takeover';

/**
 * Whether a raw items-API state is the real approvable state the backend accepts for
 * adopt / exclude / reject / release (Issue #159 R1). `queued` is *not* approvable and
 * `takeover` is only a legacy/UI grouping; the wire state is `awaiting_approval`.
 */
export function isAwaitingApprovalState(rawState: string): boolean {
  return rawState.trim().toLowerCase() === 'awaiting_approval';
}

/** Normalise a raw `state` string from the items API to the UI state. */
export function normalizeItemState(raw: string): ItemUiState {
  const state = raw.trim().toLowerCase();
  switch (state) {
    case 'running':
    case 'in_progress':
    case 'processing':
    case 'generating':
      return 'running';
    case 'queued':
      return 'pending';
    case 'approved':
    case 'adopted':
    case 'auto_approved':
    case 'auto_released':
    case 'released':
    case 'succeeded':
    case 'success':
    case 'done':
      return 'approved';
    case 'excluded':
    case 'rejected':
    case 'removed':
    case 'skipped':
      return 'excluded';
    case 'failed':
    case 'error':
    case 'failure':
    case 'aborted':
      return 'failed';
    case 'takeover':
    case 'pending_takeover':
    case 'waiting_takeover':
    case 'needs_takeover':
    case 'operator_takeover':
    case 'awaiting_approval':
    case 'reviewing':
      return 'takeover';
    default:
      return 'pending';
  }
}

export interface ItemProgress {
  total: number;
  pending: number;
  running: number;
  approved: number;
  excluded: number;
  failed: number;
  takeover: number;
  /** Items waiting for a free browser slot (`waitingForBrowser` on the items API). */
  waitingBrowser: number;
}

/** Per-item browser queue telemetry carried by the live run stream (Issue #159). */
export interface BrowserQueueItemState {
  waiting: boolean;
  waitingAhead?: number;
  /** Attempt that produced this queue marker; older attempts must not override newer rows. */
  attempt?: number;
}

export interface BrowserQueueStreamSnapshot {
  itemBrowserQueue?: Record<string, BrowserQueueItemState>;
  browserWaiting?: boolean;
}

export interface MergedItemProgress {
  progress: ItemProgress;
  /** False when the GET item list is absent or an SSE item has no matching GET row. */
  totalKnown: boolean;
  browserQueueWaiting: boolean;
}

/** Canonical operator-facing status words shared by canvas, drawer and console. */
export type CanonicalItemStatus =
  | 'waiting'
  | 'browser_queue'
  | 'running'
  | 'awaiting_approval'
  | 'succeeded'
  | 'failed'
  | 'skipped';

export const ITEM_STATUS_LABEL: Record<CanonicalItemStatus, string> = {
  waiting: '等待中',
  browser_queue: '排队等浏览器',
  running: '运行中',
  awaiting_approval: '待确认',
  succeeded: '已完成',
  failed: '失败',
  skipped: '已跳过',
};

/** Map a raw item row to one canonical status word (Issue #159). */
export function canonicalItemStatus(
  rawState: string,
  waitingForBrowser = false,
): CanonicalItemStatus {
  const state = rawState.trim().toLowerCase();
  // A persisted awaiting_approval row is already a human checkpoint; a stale queue flag from
  // before the item parked must never downgrade it back to 排队等浏览器 (Issue #159 R2 P2-4).
  if (state === 'awaiting_approval' || state === 'reviewing') return 'awaiting_approval';
  const terminal =
    state === 'failed' ||
    state === 'error' ||
    state === 'failure' ||
    state === 'aborted' ||
    state === 'excluded' ||
    state === 'rejected' ||
    state === 'removed' ||
    state === 'skipped' ||
    state === 'approved' ||
    state === 'adopted' ||
    state === 'auto_approved' ||
    state === 'auto_released' ||
    state === 'released' ||
    state === 'succeeded' ||
    state === 'success' ||
    state === 'done';
  if (waitingForBrowser && !terminal) {
    return 'browser_queue';
  }
  if (state === 'queued' || state === 'pending' || state === 'waiting') return 'waiting';
  if (state === 'running' || state === 'in_progress' || state === 'processing' || state === 'generating') {
    return 'running';
  }
  if (state === 'failed' || state === 'error' || state === 'failure' || state === 'aborted') {
    return 'failed';
  }
  if (state === 'excluded' || state === 'rejected' || state === 'removed' || state === 'skipped') {
    return 'skipped';
  }
  if (
    state === 'approved' ||
    state === 'adopted' ||
    state === 'auto_approved' ||
    state === 'auto_released' ||
    state === 'released' ||
    state === 'succeeded' ||
    state === 'success' ||
    state === 'done'
  ) {
    return 'succeeded';
  }
  return 'awaiting_approval';
}

export function canonicalItemStatusLabel(rawState: string, waitingForBrowser = false): string {
  return ITEM_STATUS_LABEL[canonicalItemStatus(rawState, waitingForBrowser)];
}

/** Aggregate counts for one node's item list. */
export function aggregateItemProgress(
  items: readonly { state: string; waitingForBrowser?: boolean }[] | undefined,
): ItemProgress {
  const progress: ItemProgress = {
    total: 0,
    pending: 0,
    running: 0,
    approved: 0,
    excluded: 0,
    failed: 0,
    takeover: 0,
    waitingBrowser: 0,
  };
  for (const item of items ?? []) {
    progress.total += 1;
    if (canonicalItemStatus(item.state, item.waitingForBrowser === true) === 'browser_queue') {
      progress.waitingBrowser += 1;
    } else {
      progress[normalizeItemState(item.state)] += 1;
    }
  }
  return progress;
}

/**
 * Fold the authoritative planned total into an aggregate (Issue #167).
 *
 * The `run_items` rows only cover items that have actually been enqueued, so a five-item plan
 * with two rows built so far must still read `共 5` with the remaining three counted as
 * `等待中`. The denominator is the planned total, never the number of rows on hand. When the
 * planned total is absent the aggregate stays as-is — the caller then treats the
 * total as unknown rather than inventing one from `items.length`.
 */
export function withPlannedTotal(
  progress: ItemProgress,
  plannedTotal: number | undefined,
): ItemProgress {
  if (
    plannedTotal === undefined ||
    !Number.isFinite(plannedTotal) ||
    plannedTotal < 0
  ) {
    return progress;
  }
  const target = Math.max(Math.floor(plannedTotal), progress.total);
  const notYetQueued = target - progress.total;
  return {
    ...progress,
    total: target,
    pending: progress.pending + Math.max(0, notYetQueued),
  };
}

/**
 * Merge the latest per-item SSE queue state over the GET items snapshot, keyed by `itemKey`,
 * before aggregating counts (Issue #159 R1). An SSE `{waiting:false}` entry overrides a stale
 * GET `waitingForBrowser:true`; an SSE `{waiting:true}` entry overrides a GET `running` row so
 * it is counted once as `排队等浏览器` rather than both queue and running. Node-level
 * `browserWaiting` only marks the step busy and is never counted as an item.
 */
export function mergeItemProgress(
  items:
    | readonly { itemKey?: string; state: string; waitingForBrowser?: boolean; attempt?: number }[]
    | undefined,
  stream?: BrowserQueueStreamSnapshot,
  plannedTotal?: number,
): MergedItemProgress {
  const queue = stream?.itemBrowserQueue ?? {};
  const list = items ?? [];
  const hasItems = list.length > 0;
  const knownKeys = new Set<string>();
  for (const item of list) {
    if (typeof item.itemKey === 'string' && item.itemKey !== '') knownKeys.add(item.itemKey);
  }
  let unmatchedWaiting = 0;
  for (const [key, entry] of Object.entries(queue)) {
    if (entry.waiting && !knownKeys.has(key)) unmatchedWaiting += 1;
  }
  const merged = hasItems
    ? list.map((item) => {
        const key = item.itemKey;
        const sse = key !== undefined && key !== '' ? queue[key] : undefined;
        const sseApplies =
          sse !== undefined &&
          (sse.attempt === undefined ||
            typeof item.attempt !== 'number' ||
            sse.attempt >= item.attempt);
        return {
          state: item.state,
          waitingForBrowser: sseApplies ? sse.waiting : item.waitingForBrowser === true,
        };
      })
    : [];
  const progress = aggregateItemProgress(merged);
  const sseWaiting = Object.values(queue).filter((entry) => entry.waiting).length;
  const plannedKnown =
    plannedTotal !== undefined && Number.isFinite(plannedTotal) && plannedTotal >= 0;
  // SSE waiters without a matching row occupy planned-but-not-yet-built slots. Count each one
  // once, as 排队等浏览器, and never again as a `等待中` slot filled by `plannedTotal - rows`
  // (Issue #167 P2): the gap covers exactly those slots, so subtract them from the pending fill.
  const rowsWaitingBrowser = hasItems ? progress.waitingBrowser : 0;
  const outsideWaiters = hasItems ? unmatchedWaiting : sseWaiting;
  let withTotal: ItemProgress;
  let totalKnown: boolean;
  if (plannedKnown) {
    const target = Math.max(Math.floor(plannedTotal as number), progress.total);
    const gap = target - progress.total;
    // Clamp the waiters to the gap so buckets can never sum past the authoritative total when
    // an excess burst of SSE waiting events arrives (Issue #167 P2 boundary guard).
    const browserInGap = Math.min(outsideWaiters, Math.max(0, gap));
    withTotal = {
      ...progress,
      total: target,
      waitingBrowser: rowsWaitingBrowser + browserInGap,
      pending: progress.pending + Math.max(0, gap - browserInGap),
    };
    totalKnown = true;
  } else {
    // Rows alone never establish an authoritative plan: without `plannedTotal` the total is
    // unknown, so callers must render absolute counts rather than a `/rows` denominator.
    withTotal = {
      ...progress,
      waitingBrowser: rowsWaitingBrowser + outsideWaiters,
    };
    totalKnown = false;
  }
  return {
    progress: withTotal,
    totalKnown,
    browserQueueWaiting: withTotal.waitingBrowser > 0 || stream?.browserWaiting === true,
  };
}

/**
 * The aggregate line under a running concurrency card, in canonical status words (Issue #159).
 */
export function progressSummary(progress: ItemProgress, totalKnown = true): string {
  if (!totalKnown) {
    // Unknown plan: absolute counts only, never a `共 N` / `N/M` that implies the row count is
    // the total planned count (Issue #167 P1).
    return [
      `已产出${String(progress.approved + progress.excluded + progress.takeover)}条`,
      `等待中${String(progress.pending)}条`,
      `排队等浏览器${String(progress.waitingBrowser)}条`,
      `运行中${String(progress.running)}条`,
      `待确认${String(progress.takeover)}条`,
      `失败${String(progress.failed)}条`,
      `已跳过${String(progress.excluded)}条`,
    ].join(' · ');
  }
  return [
    `共${progress.total}`,
    `等待中${progress.pending}`,
    `排队等浏览器${progress.waitingBrowser}`,
    `运行中${progress.running}`,
    `待确认${progress.takeover}`,
    `已完成${progress.approved}`,
    `失败${progress.failed}`,
    `已跳过${progress.excluded}`,
  ].join(' · ');
}

export interface CompactProgressAlert {
  kind: 'failed' | 'takeover';
  label: string;
  count: number;
}

export interface CompactProgress {
  /** Single-line summary for the card surface, e.g. `运行中 6/7` or `已完成 1/1`. */
  summary: string;
  /** Exception chips only when there is a failure or a takeover waiting for the operator. */
  alerts: readonly CompactProgressAlert[];
  /** Full canonical breakdown, kept for the hover title. */
  detail: string;
}

/**
 * The compact, single-line concurrency progress the canvas card shows (Issue #134/#159/#167).
 *
 * When the planned total is known and both completed and running work exist, the card shows
 * `完成 1/5 · 运行 1` so the operator reads the true denominator plus the in-flight count in
 * one short line (safe inside the 232px step card). When the total is unknown it must never
 * masquerade as a denominator: it reports absolute counts only (`运行中 1 条`).
 */
export function compactProgressSummary(progress: ItemProgress, totalKnown = true): CompactProgress {
  const summary = compactStatusLine(progress, totalKnown);
  const alerts: CompactProgressAlert[] = [];
  if (progress.failed > 0) {
    alerts.push({ kind: 'failed', label: `失败 ${String(progress.failed)}`, count: progress.failed });
  }
  if (progress.takeover > 0) {
    alerts.push({
      kind: 'takeover',
      label: `待确认 ${String(progress.takeover)}`,
      count: progress.takeover,
    });
  }
  return { summary, alerts, detail: progressSummary(progress, totalKnown) };
}

function compactStatusLine(progress: ItemProgress, totalKnown: boolean): string {
  const known = totalKnown && progress.total > 0;
  const fragment = (label: string, count: number): string =>
    known ? `${label} ${String(count)}/${String(progress.total)}` : `${label} ${String(count)} 条`;
  // Both completed and in-flight with a known denominator: show the completion fraction and
  // the running count together, e.g. `完成 1/5 · 运行 1`.
  if (known && progress.waitingBrowser === 0 && progress.approved > 0 && progress.running > 0) {
    return `完成 ${String(progress.approved)}/${String(progress.total)} · 运行 ${String(progress.running)}`;
  }
  if (progress.waitingBrowser > 0) return fragment('排队等浏览器', progress.waitingBrowser);
  if (progress.running > 0) return fragment('运行中', progress.running);
  if (progress.pending > 0) return fragment('等待中', progress.pending);
  return fragment('已完成', progress.approved);
}

/** The four progress-bar segments as percentages (approved/running/failed/takeover). */
export function progressSegments(progress: ItemProgress): {
  approved: number;
  running: number;
  failed: number;
  takeover: number;
} {
  const total = progress.total === 0 ? 1 : progress.total;
  return {
    approved: (progress.approved / total) * 100,
    running: (progress.running / total) * 100,
    failed: (progress.failed / total) * 100,
    takeover: (progress.takeover / total) * 100,
  };
}

/**
 * The `×N` corner badge. The authoritative planned total wins when it is known (Issue #167),
 * so a five-item step with only two rows built so far still shows `×5`. When the plan is
 * unknown the badge stays `×N` — the row count is a lower bound, so passing it off as the
 * planned total would mislead (Issue #167 P1).
 */
export function itemCountBadge(
  items: readonly unknown[] | undefined,
  plannedTotal?: number,
): string {
  if (plannedTotal !== undefined && Number.isFinite(plannedTotal) && plannedTotal >= 0) {
    return `×${String(Math.floor(plannedTotal))}`;
  }
  return '×N';
}

/** Whether a lane's `×N` badge is in runtime mode (real count) rather than design mode. */
export function isRuntimeCount(
  items: readonly unknown[] | undefined,
  plannedTotal?: number,
): boolean {
  if (plannedTotal !== undefined && Number.isFinite(plannedTotal) && plannedTotal >= 0) return true;
  return items !== undefined && items.length > 0;
}

/**
 * Group the graph's `element` edges by kind for callers that only need a quick count
 * (the toolbar's aggregate pending entry, for example).
 */
export function laneCounts(graph: GraphIR): { sameSource: number; independent: number } {
  const lanes = deriveConcurrencyLanes(graph);
  return {
    sameSource: lanes.filter((lane) => lane.kind === 'same-source').length,
    independent: lanes.filter((lane) => lane.kind === 'independent').length,
  };
}

/** Whether an edge is a whole-list convergence edge (non-element data edge into a step). */
export function isWholeListEdge(edge: BipartiteEdge): boolean {
  return edge.kind === 'data' && edge.direction === 'artifact_to_step' && edge.fanout !== 'element';
}
