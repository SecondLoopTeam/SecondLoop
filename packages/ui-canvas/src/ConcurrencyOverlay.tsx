import { createContext, useContext, useMemo } from 'react';
import type { GraphIR } from '@secondloop/core';
import {
  STACK_LAYERS,
  aggregateItemProgress,
  deriveConcurrencyLanes,
  isRuntimeCount,
  itemCountBadge,
  laneBadgeLabel,
  lineageFamilyLaneIds,
  lineageFamilySourceIds,
  lineageIdsOfItems,
  withPlannedTotal,
} from './concurrency.js';
import type { ConcurrencyLane, ConcurrencyLaneKind } from './concurrency.js';

/**
 * The visual layer for Issue #126's concurrency canvas.
 *
 * It draws lightweight swimlanes and card-matched paper stacks behind React Flow without
 * adding synthetic nodes to the graph: all connectors now ride the real `RuntimeEdge`s
 * anchored on card ports, and `×N` badges live inside the cards themselves.
 *
 * Two spaces, on purpose:
 *
 * - `background` is rendered *inside* React Flow's viewport (through `ViewportPortal`), so
 *   it paints above the dot grid and below the node cards in flow coordinates.
 * - `foreground` is a screen-space layer above the whole flow that paints only the family
 *   hover highlights over the cards (including the out-of-lane source list card glow).
 */

export const ARTIFACT_CARD_RADIUS = 6;
export const STEP_CARD_RADIUS = 24;

const LANE_PAD_X = 24;
/**
 * Top padding ≥ 52px. Set to 68px so the 20px top-left lane header (at `top + 10`, ending
 * 38px above card top) stays cleanly clear of a hovered card's 36px floating toolbar.
 */
const LANE_PAD_TOP = 68;
/** Bottom padding ≥ 24px: covers the 8px deepest paper stack reveal + 16px breathing room. */
const LANE_PAD_BOTTOM = 24;
/** Minimum horizontal gap kept between the upstream source card's right edge and the lane. */
const MIN_SOURCE_GAP = 32;

export interface FlowBox {
  id: string;
  x: number;
  y: number;
  width: number;
  height: number;
  /** Card corner radius in flow pixels (artifact = 6, step = 24). */
  radius?: number;
  /** True when the node is a pending-deletion diff ghost and must be excluded from lanes. */
  ghost?: boolean;
}

export interface ViewportLike {
  x: number;
  y: number;
  zoom: number;
}

export interface ConcurrencyOverlayProps {
  graph: GraphIR;
  boxes: Readonly<Record<string, FlowBox>>;
  /** Screen-space transform; ignored for a `flow`-space background layer. */
  viewport: ViewportLike;
  /**
   * Per-node item lists from `GET /runs/:runId/nodes/:nodeId/items`, keyed by step id.
   *
   * `lineageId` is the run's own grouping (`run_items.lineage_id`); when present it decides
   * the hover family, and the graph-derived chain is only the fallback.
   */
  nodeItems?: Readonly<Record<string, readonly { state: string; lineageId?: string }[]>>;
  hoveredLaneId?: string | null;
  onHoverLane?(laneId: string | null): void;
  /** Retained for caller compatibility; `×N` badges now open the console from inside cards. */
  onOpenConcurrency?(nodeId: string): void;
  /** Frozen history snapshot: renders concurrency visuals with calmer saturation and no motion. */
  readOnly?: boolean;
  layer: 'background' | 'foreground';
  /**
   * Which coordinate space the layer positions in. `flow` is what the in-viewport
   * background uses; the default keeps the historical screen-space foreground layer.
   */
  space?: 'screen' | 'flow';
}

/* ------------------------------------------------------------------ *
 * Card-embedded ×N badge & edge hover contexts
 * ------------------------------------------------------------------ */

export interface ConcurrencyCardBadge {
  laneId: string;
  stepId: string;
  kind: ConcurrencyLaneKind;
  mode: 'design' | 'runtime';
  /** `×N` in design mode, `×<count>` in runtime mode. */
  text: string;
  count: number;
  hasFailure: boolean;
  hasTakeover: boolean;
}

export interface ConcurrencyBadgeContextValue {
  badgesByNode: Readonly<Record<string, ConcurrencyCardBadge>>;
  onHoverLane?(laneId: string | null): void;
  onOpenConcurrency?(stepId: string): void;
  readOnly?: boolean;
}

export const ConcurrencyBadgeContext = createContext<ConcurrencyBadgeContextValue | null>(null);

export interface ConcurrencyHoverValue {
  hoveredLaneId: string | null;
  litLaneIds: ReadonlySet<string>;
}

const EMPTY_LIT_LANES: ReadonlySet<string> = new Set<string>();

export const ConcurrencyHoverContext = createContext<ConcurrencyHoverValue>({
  hoveredLaneId: null,
  litLaneIds: EMPTY_LIT_LANES,
});

/**
 * Derive card-embedded `×N` badge data for every concurrent step and its output artifacts.
 *
 * The upstream source list artifact is deliberately omitted — it sits outside the swimlane
 * and represents a single list rather than per-item outputs. Ghost steps/outputs in a diff
 * preview are also omitted so deleted nodes never display badges.
 */
export function deriveNodeConcurrencyBadges(
  graph: GraphIR,
  nodeItems?: Readonly<Record<string, readonly { state: string; lineageId?: string }[]>>,
  ghostNodeIds?: ReadonlySet<string>,
  plannedTotals?: Readonly<Record<string, number>>,
): Record<string, ConcurrencyCardBadge> {
  const lineageIds = lineageIdsOfItems(nodeItems);
  const lanes = deriveConcurrencyLanes(graph, lineageIds);
  const badges: Record<string, ConcurrencyCardBadge> = {};
  for (const lane of lanes) {
    if (ghostNodeIds?.has(lane.stepId) === true) continue;
    const items = nodeItems?.[lane.stepId];
    const planned = plannedTotals?.[lane.stepId];
    const progress = withPlannedTotal(aggregateItemProgress(items), planned);
    const badge: ConcurrencyCardBadge = {
      laneId: lane.id,
      stepId: lane.stepId,
      kind: lane.kind,
      mode: isRuntimeCount(items, planned) ? 'runtime' : 'design',
      text: itemCountBadge(items, planned),
      count: progress.total,
      hasFailure: progress.failed > 0,
      hasTakeover: progress.takeover > 0,
    };
    if (badges[lane.stepId] === undefined) {
      badges[lane.stepId] = badge;
    }
    for (const outputId of lane.outputArtifactIds) {
      if (ghostNodeIds?.has(outputId) === true) continue;
      if (badges[outputId] === undefined) {
        badges[outputId] = badge;
      }
    }
  }
  return badges;
}

export interface ResolvedNodeConcurrencyBadge {
  badge: ConcurrencyCardBadge | null;
  onHoverLane?(laneId: string | null): void;
  onOpenConcurrency?(stepId: string): void;
  readOnly: boolean;
}

/**
 * Read the embedded `×N` badge for a node card.
 *
 * Inside `<Canvas>` this is an O(1) lookup from `ConcurrencyBadgeContext`. When a card is
 * mounted standalone (e.g. a component test wrapping only `CanvasRuntimeContext`), it falls
 * back to deriving the badge directly from `graph` + `nodeItems`.
 */
export function useNodeConcurrencyBadge(
  nodeId: string,
  graph?: GraphIR,
  nodeItems?: Readonly<Record<string, readonly { state: string; lineageId?: string }[]>>,
  readOnly?: boolean,
  plannedTotals?: Readonly<Record<string, number>>,
): ResolvedNodeConcurrencyBadge {
  const ctx = useContext(ConcurrencyBadgeContext);
  const fallback = useMemo(
    () =>
      ctx === null && graph !== undefined
        ? deriveNodeConcurrencyBadges(graph, nodeItems, undefined, plannedTotals)
        : null,
    [ctx, graph, nodeItems, plannedTotals],
  );
  if (ctx !== null) {
    return {
      badge: ctx.badgesByNode[nodeId] ?? null,
      ...(ctx.onHoverLane === undefined ? {} : { onHoverLane: ctx.onHoverLane }),
      ...(ctx.onOpenConcurrency === undefined ? {} : { onOpenConcurrency: ctx.onOpenConcurrency }),
      readOnly: ctx.readOnly === true || readOnly === true,
    };
  }
  return {
    badge: fallback?.[nodeId] ?? null,
    readOnly: readOnly === true,
  };
}

/**
 * The card-integrated `×N` / `×<count>` concurrency pill rendered inside StepCard and
 * ArtifactCard safe zones. Clicking opens the batch review console without selecting the
 * card; hovering lights the whole lineage family.
 */
export function ConcurrencyBadge(props: {
  badge: ConcurrencyCardBadge;
  onOpenConcurrency?(stepId: string): void;
  onHoverLane?(laneId: string | null): void;
  readOnly?: boolean;
  className?: string;
}) {
  const { badge, onOpenConcurrency, onHoverLane, readOnly = false, className } = props;
  const { litLaneIds } = useContext(ConcurrencyHoverContext);
  const lit = litLaneIds.has(badge.laneId);
  const isSame = badge.kind === 'same-source';

  const toneClass =
    badge.mode === 'runtime'
      ? isSame
        ? readOnly
          ? 'border-lane-same-border/60 bg-same-soft text-same-ink'
          : 'border-transparent bg-same-solid text-white hover:brightness-110'
        : readOnly
          ? 'border-lane-indep-border/60 bg-independent-soft text-independent-ink'
          : 'border-transparent bg-independent-solid text-white hover:brightness-110'
      : isSame
        ? readOnly
          ? 'border-lane-same-border/55 bg-same-soft/80 text-same-ink'
          : 'border-lane-same-border/70 bg-same-soft text-same-ink hover:border-same-solid hover:bg-same-solid hover:text-white'
        : readOnly
          ? 'border-lane-indep-border/55 bg-independent-soft/80 text-independent-ink'
          : 'border-lane-indep-border/70 bg-independent-soft text-independent-ink hover:border-independent-solid hover:bg-independent-solid hover:text-white';

  const alertRing =
    badge.mode === 'runtime' && badge.hasFailure
      ? 'ring-1 ring-danger/60'
      : badge.mode === 'runtime' && badge.hasTakeover
        ? 'ring-1 ring-warning/60'
        : lit
          ? isSame
            ? 'ring-1 ring-same-solid/50'
            : 'ring-1 ring-independent-solid/50'
          : '';

  const alertKind =
    badge.mode === 'runtime'
      ? badge.hasFailure
        ? 'failed'
        : badge.hasTakeover
          ? 'takeover'
          : undefined
      : undefined;

  const ariaLabel = [
    isSame ? '同源续跑' : '按项并发',
    badge.text,
    badge.mode === 'runtime' && badge.hasFailure
      ? '存在失败项'
      : badge.mode === 'runtime' && badge.hasTakeover
        ? '存在待确认项'
        : null,
    readOnly ? '只读查看' : null,
    '打开批量审校台',
  ]
    .filter((part): part is string => part !== null)
    .join(' · ');

  return (
    <button
      type="button"
      data-fanout-badge={badge.text}
      data-fanout-badge-mode={badge.mode}
      data-fanout-badge-lane={badge.laneId}
      data-fanout-badge-kind={badge.kind}
      data-fanout-badge-alert={alertKind}
      title="打开批量审校台"
      aria-label={ariaLabel}
      onClick={(event) => {
        event.stopPropagation();
        onOpenConcurrency?.(badge.stepId);
      }}
      onMouseEnter={() => onHoverLane?.(badge.laneId)}
      onMouseLeave={() => onHoverLane?.(null)}
      onFocus={() => onHoverLane?.(badge.laneId)}
      onBlur={() => onHoverLane?.(null)}
      className={[
        'nodrag nopan inline-flex h-[18px] shrink-0 items-center justify-center gap-1 rounded-full border px-1.5 font-mono-sm text-mono-sm leading-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring',
        onOpenConcurrency === undefined ? 'cursor-default' : 'cursor-pointer',
        readOnly ? 'saturate-[0.75]' : 'transition-colors',
        toneClass,
        alertRing,
        className ?? '',
      ]
        .filter((part) => part.length > 0)
        .join(' ')}
    >
      {alertKind === undefined ? null : (
        <span
          data-fanout-badge-dot={alertKind}
          aria-hidden="true"
          className={`h-1.5 w-1.5 shrink-0 rounded-full ring-1 ring-surface/80 ${
            alertKind === 'failed' ? 'bg-danger' : 'bg-warning'
          }`}
        />
      )}
      <span>{badge.text}</span>
    </button>
  );
}

/* ------------------------------------------------------------------ *
 * Swimlane & paper-stack geometry
 * ------------------------------------------------------------------ */

interface Rect {
  left: number;
  top: number;
  width: number;
  height: number;
  right: number;
  bottom: number;
  radius: number;
}

function toRect(
  box: FlowBox | undefined,
  viewport: ViewportLike,
  space: 'screen' | 'flow',
  fallbackRadius: number,
): Rect | null {
  if (box === undefined || box.ghost === true) return null;
  const radius = box.radius ?? fallbackRadius;
  if (space === 'flow') {
    return {
      left: box.x,
      top: box.y,
      width: box.width,
      height: box.height,
      right: box.x + box.width,
      bottom: box.y + box.height,
      radius,
    };
  }
  const left = box.x * viewport.zoom + viewport.x;
  const top = box.y * viewport.zoom + viewport.y;
  const width = box.width * viewport.zoom;
  const height = box.height * viewport.zoom;
  return {
    left,
    top,
    width,
    height,
    right: left + width,
    bottom: top + height,
    radius: radius * viewport.zoom,
  };
}

function laneBoxes(
  lane: ConcurrencyLane,
  boxes: Readonly<Record<string, FlowBox>>,
  viewport: ViewportLike,
  space: 'screen' | 'flow',
): { source: Rect | null; step: Rect; outputs: Rect[]; all: Rect[] } | null {
  const step = toRect(boxes[lane.stepId], viewport, space, STEP_CARD_RADIUS);
  if (step === null) return null;
  const source = toRect(boxes[lane.sourceArtifactId], viewport, space, ARTIFACT_CARD_RADIUS);
  const outputs = lane.outputArtifactIds
    .map((id) => toRect(boxes[id], viewport, space, ARTIFACT_CARD_RADIUS))
    .filter((box): box is Rect => box !== null);
  return { source, step, outputs, all: [step, ...outputs] };
}

const LANE_TONE: Record<
  ConcurrencyLane['kind'],
  {
    box: string;
    boxLit: string;
    label: string;
    labelLit: string;
    dot: string;
    stackFrontBorder: string;
    stackBack: string;
    ring: string;
    sourceGlow: string;
  }
> = {
  'same-source': {
    box: 'border-lane-same-border/50 bg-lane-same-bg/50',
    boxLit: 'border-lane-same-border bg-lane-same-bg/80 ring-1 ring-same-solid/30',
    label: 'text-same-ink hover:bg-same-soft/85',
    labelLit: 'bg-same-soft/95 text-same-ink ring-1 ring-lane-same-border/60',
    dot: 'bg-same-solid',
    stackFrontBorder: 'border-lane-same-border/60',
    stackBack: 'border-lane-same-border/40 bg-lane-same-bg/85',
    ring: 'ring-2 ring-same-solid/50',
    sourceGlow: 'bg-same-soft/35 ring-2 ring-same-solid/50',
  },
  independent: {
    box: 'border-lane-indep-border/50 bg-lane-indep-bg/50',
    boxLit: 'border-lane-indep-border bg-lane-indep-bg/80 ring-1 ring-independent-solid/30',
    label: 'text-independent-ink hover:bg-independent-soft/85',
    labelLit: 'bg-independent-soft/95 text-independent-ink ring-1 ring-lane-indep-border/60',
    dot: 'bg-independent-solid',
    stackFrontBorder: 'border-lane-indep-border/60',
    stackBack: 'border-lane-indep-border/40 bg-lane-indep-bg/85',
    ring: 'ring-2 ring-independent-solid/50',
    sourceGlow: 'bg-independent-soft/35 ring-2 ring-independent-solid/50',
  },
};

function LaneLabel(props: {
  lane: ConcurrencyLane;
  left: number;
  top: number;
  maxWidth: number;
  hovered: boolean;
  readOnly: boolean;
  onHoverLane?(laneId: string | null): void;
}) {
  const tone = LANE_TONE[props.lane.kind];
  const fullLabel = laneBadgeLabel(props.lane);
  return (
    <button
      type="button"
      data-lane-label={props.lane.id}
      data-lane-kind={props.lane.kind}
      data-lane-hovered={props.hovered ? 'true' : undefined}
      title={fullLabel}
      onMouseEnter={() => props.onHoverLane?.(props.lane.id)}
      onMouseLeave={() => props.onHoverLane?.(null)}
      onFocus={() => props.onHoverLane?.(props.lane.id)}
      onBlur={() => props.onHoverLane?.(null)}
      style={{ left: props.left, top: props.top, maxWidth: props.maxWidth }}
      className={`pointer-events-auto absolute z-10 inline-flex h-[20px] items-center gap-1.5 rounded-full px-2 font-label-sm text-label-sm ${
        props.readOnly ? 'saturate-[0.75]' : 'transition-colors'
      } ${props.hovered ? tone.labelLit : tone.label}`}
    >
      <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${tone.dot}`} aria-hidden="true" />
      <span className="min-w-0 truncate">{fullLabel}</span>
    </button>
  );
}

const STACK_LAYER_ORDER = Array.from({ length: STACK_LAYERS }, (_, idx) => STACK_LAYERS - idx);

function BackgroundLayer(props: ConcurrencyOverlayProps) {
  const space = props.space ?? 'screen';
  const scale = space === 'flow' ? 1 : props.viewport.zoom;
  const readOnly = props.readOnly === true;
  const lineageIds = lineageIdsOfItems(props.nodeItems);
  const lanes = deriveConcurrencyLanes(props.graph, lineageIds);
  const family = lineageFamilyLaneIds(props.graph, props.hoveredLaneId ?? null, lineageIds);
  return (
    <div
      data-concurrency-overlay="background"
      data-overlay-space={space}
      data-overlay-readonly={readOnly ? 'true' : undefined}
      className={
        space === 'flow'
          ? 'pointer-events-none absolute inset-0 z-[-1]'
          : 'pointer-events-none absolute inset-0 z-0 overflow-hidden'
      }
      aria-hidden="true"
    >
      {lanes.map((lane) => {
        const geometry = laneBoxes(lane, props.boxes, props.viewport, space);
        if (geometry === null) return null;
        const tone = LANE_TONE[lane.kind];
        const lit = family.has(lane.id);
        const minAllLeft = Math.min(...geometry.all.map((box) => box.left));
        const rawLeft = minAllLeft - LANE_PAD_X * scale;
        const left =
          geometry.source !== null && geometry.source.right < minAllLeft
            ? Math.min(minAllLeft, Math.max(rawLeft, geometry.source.right + MIN_SOURCE_GAP * scale))
            : rawLeft;
        const top = Math.min(...geometry.all.map((box) => box.top)) - LANE_PAD_TOP * scale;
        const right = Math.max(...geometry.all.map((box) => box.right)) + LANE_PAD_X * scale;
        const bottom = Math.max(...geometry.all.map((box) => box.bottom)) + LANE_PAD_BOTTOM * scale;
        const width = Math.max(80 * scale, right - left);
        const height = Math.max(64 * scale, bottom - top);
        const stackCards: Array<{ box: Rect; cardKind: 'step' | 'artifact' }> = [
          { box: geometry.step, cardKind: 'step' },
          ...geometry.outputs.map((box) => ({ box, cardKind: 'artifact' as const })),
        ];
        return (
          <div
            key={lane.id}
            data-concurrency-lane={lane.kind}
            data-lane-id={lane.id}
            data-lane-family-key={lane.familyKey}
            data-lane-lineage-id={lane.lineageId}
            data-lane-family-lit={lit ? 'true' : undefined}
          >
            <div
              data-lane-swimlane={lane.id}
              className={`absolute rounded-[20px] border ${
                readOnly ? 'saturate-[0.75] opacity-90' : 'transition-colors duration-150'
              } ${lit ? tone.boxLit : tone.box}`}
              style={{ left, top, width, height }}
            />
            {/* Card-matched paper stack sheets (painted back-to-front: L=2 then L=1). */}
            {stackCards.flatMap(({ box, cardKind }, boxIndex) =>
              STACK_LAYER_ORDER.map((layer) => {
                const inset = 2 * layer * scale;
                const shiftY = 4 * layer * scale;
                const layerRadius = Math.max(0, box.radius - layer * scale);
                const sheetBg =
                  layer === 1
                    ? `${cardKind === 'step' ? 'bg-card-step' : 'bg-card-artifact'} ${tone.stackFrontBorder}`
                    : tone.stackBack;
                return (
                  <div
                    key={`${lane.id}-stack-${String(boxIndex)}-${String(layer)}`}
                    data-stack-shadow="true"
                    data-stack-layer={layer}
                    aria-hidden="true"
                    className={`pointer-events-none absolute border ${
                      readOnly ? 'saturate-[0.75] opacity-85' : ''
                    } ${sheetBg}`}
                    style={{
                      left: box.left + inset,
                      top: box.top + shiftY,
                      width: Math.max(0, box.width - inset * 2),
                      height: box.height,
                      borderRadius: layerRadius,
                    }}
                  />
                );
              }),
            )}
            <LaneLabel
              lane={lane}
              left={left + 12 * scale}
              top={top + 10 * scale}
              maxWidth={Math.max(80 * scale, width - 24 * scale)}
              hovered={lit}
              readOnly={readOnly}
              {...(props.onHoverLane === undefined ? {} : { onHoverLane: props.onHoverLane })}
            />
          </div>
        );
      })}
    </div>
  );
}

function ForegroundLayer(props: ConcurrencyOverlayProps) {
  const space = props.space ?? 'screen';
  const scale = space === 'flow' ? 1 : props.viewport.zoom;
  const readOnly = props.readOnly === true;
  const lineageIds = lineageIdsOfItems(props.nodeItems);
  const lanes = deriveConcurrencyLanes(props.graph, lineageIds);
  const family = lineageFamilyLaneIds(props.graph, props.hoveredLaneId ?? null, lineageIds);
  const sources = lineageFamilySourceIds(props.graph, props.hoveredLaneId ?? null, lineageIds);
  const hoveredKind: ConcurrencyLaneKind =
    lanes.find((lane) => lane.id === props.hoveredLaneId)?.kind ?? 'independent';
  const sourceTone = LANE_TONE[hoveredKind];
  return (
    <div
      data-concurrency-overlay="foreground"
      className="pointer-events-none absolute inset-0 z-20 overflow-hidden"
    >
      {lanes.map((lane) => {
        if (!family.has(lane.id)) return null;
        const geometry = laneBoxes(lane, props.boxes, props.viewport, space);
        if (geometry === null) return null;
        const tone = LANE_TONE[lane.kind];
        const ringNodes = [geometry.step, ...geometry.outputs];
        return (
          <div key={lane.id} data-foreground-lane={lane.id}>
            {ringNodes.map((box, index) => (
              <div
                key={`${lane.id}-ring-${String(index)}`}
                data-lane-highlight={lane.id}
                className={`pointer-events-none absolute ${
                  readOnly ? '' : 'transition-all'
                } ${tone.ring}`}
                style={{
                  left: box.left - 2 * scale,
                  top: box.top - 2 * scale,
                  width: box.width + 4 * scale,
                  height: box.height + 4 * scale,
                  borderRadius: box.radius + 2 * scale,
                }}
              />
            ))}
          </div>
        );
      })}
      {[...sources].map((sourceId) => {
        const box = toRect(props.boxes[sourceId], props.viewport, space, ARTIFACT_CARD_RADIUS);
        if (box === null) return null;
        return (
          <div
            key={`source-${sourceId}`}
            data-source-highlight={sourceId}
            className={`pointer-events-none absolute ${
              readOnly ? '' : 'transition-all'
            } ${sourceTone.sourceGlow}`}
            style={{
              left: box.left - 3 * scale,
              top: box.top - 3 * scale,
              width: box.width + 6 * scale,
              height: box.height + 6 * scale,
              borderRadius: box.radius + 2 * scale,
            }}
          />
        );
      })}
    </div>
  );
}

export function ConcurrencyOverlay(props: ConcurrencyOverlayProps) {
  return props.layer === 'background' ? <BackgroundLayer {...props} /> : <ForegroundLayer {...props} />;
}

export type { ConcurrencyLane };
