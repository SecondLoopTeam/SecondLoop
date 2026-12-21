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
    ? `🔗 同源续跑 · 沿用「${lane.sourceLabel}」ID`
    : `◆ 独立并发 · 源自「${lane.sourceLabel}」`;
}

/** The fan-out connector label. */
export function laneFanoutLabel(lane: Pick<ConcurrencyLane, 'kind'>): string {
  return lane.kind === 'same-source' ? '🔗 按原条目并发' : '按项并发';
}

/** The convergence connector label: a per-item lane always folds back into a whole list. */
export function laneConvergenceLabel(): string {
  return '整表汇总';
}

/** The fixed stacked-card offset (4px per layer) the design uses for concurrent cards. */
export function stackOffset(layer: number): { x: number; y: number } {
  const step = layer > 0 ? layer : 0;
  return { x: step * 4, y: step * 4 };
}

/** How many stacked shadow layers a concurrency card draws behind itself. */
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
      return 'takeover';
    case 'awaiting_approval':
    case 'reviewing':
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
}

/** Aggregate counts for one node's item list. */
export function aggregateItemProgress(
  items: readonly { state: string }[] | undefined,
): ItemProgress {
  const progress: ItemProgress = {
    total: 0,
    pending: 0,
    running: 0,
    approved: 0,
    excluded: 0,
    failed: 0,
    takeover: 0,
  };
  for (const item of items ?? []) {
    progress.total += 1;
    progress[normalizeItemState(item.state)] += 1;
  }
  return progress;
}

/**
 * The aggregate line under a running concurrency card, in the design's exact order:
 * `共20 · 进行中4 · 成功13 · 失败2 · 待接管1`.
 */
export function progressSummary(progress: ItemProgress): string {
  return [
    `共${progress.total}`,
    `进行中${progress.running}`,
    `成功${progress.approved}`,
    `失败${progress.failed}`,
    `待接管${progress.takeover}`,
  ].join(' · ');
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
 * The `×N` corner badge. Design mode (no items yet) shows `×N`; a run with real items
 * shows the true item count. An empty runtime list also falls back to `×N`.
 */
export function itemCountBadge(items: readonly unknown[] | undefined): string {
  return items !== undefined && items.length > 0 ? `×${items.length}` : '×N';
}

/** Whether a lane's `×N` badge is in runtime mode (real count) rather than design mode. */
export function isRuntimeCount(items: readonly unknown[] | undefined): boolean {
  return items !== undefined && items.length > 0;
}

/* ------------------------------------------------------------------ *
 * Connector geometry (screen-independent local coordinates)
 * ------------------------------------------------------------------ */

/**
 * Four-strand fan-out curves from the left middle edge to the right edge, matching the
 * design's `M0 44 C…` strands. `count` is fixed at 4 in the design; other counts spread
 * evenly so a 3- or 5-strand lane still reads as a bundle.
 */
export function fanoutStrandPaths(count: number, width: number, height: number): string[] {
  const strands = Math.max(1, count);
  const startY = height / 2;
  const paths: string[] = [];
  for (let index = 0; index < strands; index += 1) {
    const ratio = strands === 1 ? 0.5 : index / (strands - 1);
    const endY = height * (0.14 + ratio * 0.72);
    const c1x = width * 0.36;
    const c2x = width * 0.46;
    const c1y = startY;
    const c2y = endY;
    paths.push(
      `M0 ${startY} C${c1x} ${c1y}, ${c2x} ${c2y}, ${width} ${endY}`,
    );
  }
  return paths;
}

/** Convergence curves mirroring the fan-out: several strands fold back to one middle point. */
export function convergenceStrandPaths(count: number, width: number, height: number): string[] {
  const strands = Math.max(1, count);
  const endY = height / 2;
  const paths: string[] = [];
  for (let index = 0; index < strands; index += 1) {
    const ratio = strands === 1 ? 0.5 : index / (strands - 1);
    const startY = height * (0.16 + ratio * 0.68);
    const c1x = width * 0.5;
    const c2x = width * 0.6;
    paths.push(`M0 ${startY} C${c1x} ${startY}, ${c2x} ${endY}, ${width} ${endY}`);
  }
  return paths;
}

/** Parallel multi-track lines between a concurrent step and its stacked output card. */
export function parallelTrackLines(
  count: number,
  width: number,
  height: number,
): Array<{ x1: number; y1: number; x2: number; y2: number }> {
  const tracks = Math.max(1, count);
  const lines: Array<{ x1: number; y1: number; x2: number; y2: number }> = [];
  for (let index = 0; index < tracks; index += 1) {
    const ratio = tracks === 1 ? 0.5 : index / (tracks - 1);
    const y = height * (0.18 + ratio * 0.64);
    lines.push({ x1: 0, y1: y, x2: width, y2: y });
  }
  return lines;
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
