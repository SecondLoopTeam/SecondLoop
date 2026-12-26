import type { GraphNode, MediaKind } from '@secondloop/core';
import { isArtifactNode } from '@secondloop/core';

/**
 * How big a card is, for the layout and the overlap pass.
 *
 * Neither pass can know the rendered size before the first paint: ELK needs a box before
 * React Flow has measured anything, and the relaxation pass runs against whatever the
 * layout produced. So the size has two sources, in this order:
 *
 * 1. `measured` — the `{ width, height }` React Flow wrote onto the node. Exact by
 *    definition, and the only value that stays true when a card grows (a two-line title, a
 *    streamed paragraph, an approval decision bar).
 * 2. An estimate from the node's kind and its run state. Deliberately on the generous
 *    side: a box that is slightly too big leaves a gap, one that is too small stacks cards
 *    on top of each other before the first measurement lands.
 *
 * The width is not estimated from content: it is fixed by the card components
 * (`w-[232px]` / `w-[276px]`), so a wrong width would be a bug in the card, not in the
 * layout.
 */

export interface NodeSize {
  width: number;
  height: number;
}

/** Sizes keyed by node id — what `Canvas` reads off React Flow and hands to the shell. */
export type NodeSizeMap = ReadonlyMap<string, NodeSize>;

/** The step card's width and its idle capsule box. Mirrors `w-[232px]` / `h-[68px]` in `StepCard`. */
export const STEP_NODE_SIZE: NodeSize = { width: 232, height: 68 };

/**
 * The fixed vertical anchor every card's main connection handles sit on, measured from the
 * card's top edge (flow pixels).
 *
 * Anchors used to be React Flow's default `top: 50%`, so a card that grew when a run started
 * (a step opening its stream/actions, an artifact gaining its busy banner or preview) moved
 * its own handle and tilted the straight lines a tidy-up had just produced. Pinning the
 * handle to the title/header line keeps it still while the card expands downward: the
 * compact step capsule is 68px tall (title line centre ~26px, action disc centre 34px), the
 * folded artifact capsule is 44px (centre 22px), and an artifact title line starts at 12px —
 * 24px is the one line that reads as the title bar on all of them.
 */
export const NODE_ANCHOR_Y = 24;

/**
 * Step card geometry the fork rail shares with the layout, all in flow pixels.
 *
 * The fork handles are absolutely positioned at fixed offsets from the card top (never a
 * percentage of its height), so their band must start below the tallest header a step can
 * draw: a two-line title (2 × 20px), its subtitle line (2px gap + 14px) and the optional
 * diff badge (4px gap + 20px) — 78.5px measured in the browser, rounded up to 80px and
 * enforced with a min-height on the forked header. The card's stacked form uses `p-3.5`
 * (14px) and `gap-2.5` (10px), and every branch pill is 26px tall (13px half-height) in
 * both the detailed and overview tiers.
 */
export const STEP_STACKED_PADDING = 14;
export const STEP_STACKED_GAP = 10;
export const STEP_HEADER_MIN_HEIGHT = 80;
export const BRANCH_PILL_HEIGHT = 26;
export const BRANCH_PILL_HALF_HEIGHT = BRANCH_PILL_HEIGHT / 2;
export const FORK_BAND_GAP = 8;

/** One named fork row: the 26px pill plus its 4px share of the 30px pitch. */
export const BRANCH_ROW_HEIGHT = 30;

/**
 * First named fork handle's top offset (centre) on a step card: the fixed header band plus
 * the breathing gap and half a pill. Every later handle steps down by `BRANCH_ROW_HEIGHT`.
 */
export const BRANCH_ANCHOR_START_Y =
  STEP_STACKED_PADDING + STEP_HEADER_MIN_HEIGHT + FORK_BAND_GAP + BRANCH_PILL_HALF_HEIGHT;

/**
 * Height of the in-flow spacer placed after a forked step's header.
 *
 * The article is a flex column with `gap-2.5`, so the spacer starts one gap after the header
 * and the next content block starts one gap after the spacer. Reserving exactly the distance
 * from the spacer's top to the last pill's bottom plus the band gap keeps the flowing
 * content clear of the fixed fork rail without hand-tuning per card state.
 */
export function forkBandSpacerHeight(count: number): number {
  const spacerTop = STEP_STACKED_PADDING + STEP_HEADER_MIN_HEIGHT + STEP_STACKED_GAP;
  const lastPillBottom =
    BRANCH_ANCHOR_START_Y + (count - 1) * BRANCH_ROW_HEIGHT + BRANCH_PILL_HALF_HEIGHT;
  return Math.max(0, lastPillBottom + FORK_BAND_GAP - spacerTop - STEP_STACKED_GAP);
}

/** The artifact card's width and its text-body box. Mirrors `w-[276px]` in `ArtifactCard`. */
export const ARTIFACT_NODE_SIZE: NodeSize = { width: 276, height: 168 };

/** A folded (pruned / branch-loser) artifact is a single `h-[44px]` capsule row, not a card. */
export const FOLDED_ARTIFACT_SIZE: NodeSize = { width: 276, height: 44 };

const STEP_IDLE_HEIGHT = 68;
/** Slimmed running card: header + tool capsule + 3 stream lines + abort button. */
const STEP_RUNNING_HEIGHT = 188;
/** Slimmed failure card: clamped error summary + diagnosis + single-line recovery row. */
const STEP_FAILED_HEIGHT = 188;
/** Forked card: header plus the in-flow branch rail (two 26px pills + 4px gap). */
const STEP_BRANCH_HEIGHT = 142;
/** The in-card progress block: bar, summary row and optional exception chip row. */
const ITEM_PROGRESS_HEIGHT = 64;

const ARTIFACT_TEXT_HEIGHT = 180;
const ARTIFACT_MEDIA_HEIGHT = 244;
/** A media artifact awaiting a decision also carries the decision bar. */
const ARTIFACT_APPROVAL_MEDIA_HEIGHT = 292;
/** The busy banner (spinner + 生成中…) drawn inside a running/queued artifact card. */
const ARTIFACT_BUSY_EXTRA = 36;
/** The clamped error block plus the two compact recovery buttons and optional settings button. */
const ARTIFACT_FAILED_EXTRA = 64;

const MEDIA_BODY: ReadonlySet<MediaKind> = new Set<MediaKind>(['image', 'video']);

/**
 * The run-state fields the estimate reads.
 *
 * Structural rather than `NodeRuntime` so the shell can pass either a runtime record or
 * nothing at all — the layout must work on a graph that has never been run.
 */
export interface NodeSizeRuntime {
  state?: string;
  skipReason?: string;
  branchOutcome?: 'selected' | 'rejected';
  awaitingApproval?: boolean;
  /**
   * Named fork handles drawn under the title. Two or more is what makes a step taller than
   * its head: each pill is its own row, and a card that forgot them would hide the handles
   * behind the card below it.
   */
  branchCount?: number;
  /**
   * The step carries its per-item concurrency progress block inside the card (Issue #52
   * stage B, slimmed in Issue #134). The block is ~64px tall including the optional alert
   * micro-row, so the layout has to reserve it — otherwise the grown card overlaps the
   * artifact card beside it, which is exactly the piercing the audit found when the bar was
   * a separate floating box.
   */
  itemProgress?: boolean;
}

/** The folded shape, as `ArtifactCard` decides it: a rejected candidate or a pruned node. */
function isFoldedArtifact(runtime: NodeSizeRuntime | undefined): boolean {
  if (runtime === undefined) return false;
  if (runtime.branchOutcome === 'rejected') return true;
  return (
    runtime.state === 'skipped' &&
    (runtime.skipReason === 'pruned' || runtime.skipReason === 'branch_not_selected')
  );
}

function isAwaitingApproval(runtime: NodeSizeRuntime | undefined): boolean {
  if (runtime === undefined) return false;
  return runtime.awaitingApproval === true || runtime.state === 'waiting_approval';
}

/**
 * The box a card is expected to occupy before React Flow has measured it.
 *
 * Heights are per state, not per label length: a long title wraps to two lines inside the
 * same box the design reserves for it, and the measurement corrects the estimate the
 * moment the card exists.
 */
export function estimateNodeSize(node: GraphNode, runtime?: NodeSizeRuntime): NodeSize {
  if (isArtifactNode(node)) {
    if (isFoldedArtifact(runtime)) return FOLDED_ARTIFACT_SIZE;
    const media = MEDIA_BODY.has(node.dataType.media);
    if (isAwaitingApproval(runtime)) {
      return {
        width: ARTIFACT_NODE_SIZE.width,
        height: media ? ARTIFACT_APPROVAL_MEDIA_HEIGHT : ARTIFACT_TEXT_HEIGHT + 56,
      };
    }
    const state = runtime?.state;
    const extra =
      state === 'running' || state === 'queued'
        ? ARTIFACT_BUSY_EXTRA
        : state === 'failed' || state === 'aborted'
          ? ARTIFACT_FAILED_EXTRA
          : 0;
    return {
      width: ARTIFACT_NODE_SIZE.width,
      height: (media ? ARTIFACT_MEDIA_HEIGHT : ARTIFACT_TEXT_HEIGHT) + extra,
    };
  }

  const state = runtime?.state;
  const base =
    state === 'running'
      ? STEP_RUNNING_HEIGHT
      : state === 'failed' || state === 'aborted'
        ? STEP_FAILED_HEIGHT
        : STEP_IDLE_HEIGHT;
  const branches = runtime?.branchCount ?? 0;
  const progress = runtime?.itemProgress === true ? ITEM_PROGRESS_HEIGHT : 0;
  // A forked card adds the in-flow branch rail on top of its own state height. Using
  // `Math.max(base, STEP_BRANCH_HEIGHT)` dropped the rail whenever a running/failed card
  // was already taller than the idle fork estimate.
  const branchExtra =
    branches < 2
      ? 0
      : STEP_BRANCH_HEIGHT - STEP_IDLE_HEIGHT + (branches - 2) * BRANCH_ROW_HEIGHT;
  const height = base + branchExtra + progress;
  return { width: STEP_NODE_SIZE.width, height };
}

/**
 * The size to lay out with: the measurement if there is one, the estimate otherwise.
 *
 * The measured value is trusted unconditionally when both dimensions are positive; a zero
 * or `NaN` is React Flow's "not measured yet", not a collapsed card.
 */
export function resolveNodeSize(
  node: GraphNode,
  measuredSizes?: NodeSizeMap,
  runtime?: NodeSizeRuntime,
): NodeSize {
  const measured = measuredSizes?.get(node.id);
  if (measured !== undefined && measured.width > 0 && measured.height > 0) return measured;
  return estimateNodeSize(node, runtime);
}

/** `resolveNodeSize` over a whole graph, keyed by node id, for the layout passes. */
export function resolveNodeSizes(
  nodes: readonly GraphNode[],
  measuredSizes?: NodeSizeMap,
  runtimes?: Readonly<Record<string, NodeSizeRuntime>>,
): Map<string, NodeSize> {
  const sizes = new Map<string, NodeSize>();
  for (const node of nodes) {
    const runtime = runtimes?.[node.id];
    sizes.set(node.id, resolveNodeSize(node, measuredSizes, runtime));
  }
  return sizes;
}
