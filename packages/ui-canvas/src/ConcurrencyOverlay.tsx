import type { CSSProperties } from 'react';
import type { GraphIR } from '@secondloop/core';
import {
  STACK_LAYERS,
  deriveConcurrencyLanes,
  fanoutStrandPaths,
  itemCountBadge,
  laneBadgeLabel,
  laneConvergenceLabel,
  laneFanoutLabel,
  lineageFamilyLaneIds,
  lineageFamilySourceIds,
  lineageIdsOfItems,
  parallelTrackLines,
  stackOffset,
  convergenceStrandPaths,
} from './concurrency.js';
import type { ConcurrencyLane } from './concurrency.js';

/**
 * The visual layer for Issue #52 stage B's "flat tiled" concurrency canvas.
 *
 * It draws lanes behind and in front of React Flow without adding a single node to the
 * graph: the swimlanes, stacked shadow cards, fan-out strands, parallel tracks, convergence
 * curves and `×N` badges are all derived from `fanout` / `lineageInherit` and the node's
 * item list.
 *
 * Two spaces, on purpose:
 *
 * - `background` is rendered *inside* React Flow's viewport (through `ViewportPortal`), so
 *   it paints above the dot grid and below the node cards. Its coordinates are flow
 *   coordinates: the viewport transform is applied by React Flow itself, and its lane labels
 *   can still receive hover because the viewport sits above `.react-flow__pane`.
 * - `foreground` is a screen-space layer above the whole flow: badges are clickable, and the
 *   hover rings are painted over the cards they mark.
 */

export interface FlowBox {
  id: string;
  x: number;
  y: number;
  width: number;
  height: number;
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
  /** Opens the full-screen batch review console for a concurrent step. */
  onOpenConcurrency?(nodeId: string): void;
  layer: 'background' | 'foreground';
  /**
   * Which coordinate space the layer positions in. `flow` is what the in-viewport
   * background uses; the default keeps the historical screen-space foreground layer.
   */
  space?: 'screen' | 'flow';
}

interface Rect {
  left: number;
  top: number;
  width: number;
  height: number;
  right: number;
  bottom: number;
}

function toRect(
  box: FlowBox | undefined,
  viewport: ViewportLike,
  space: 'screen' | 'flow',
): Rect | null {
  if (box === undefined) return null;
  if (space === 'flow') {
    return {
      left: box.x,
      top: box.y,
      width: box.width,
      height: box.height,
      right: box.x + box.width,
      bottom: box.y + box.height,
    };
  }
  const left = box.x * viewport.zoom + viewport.x;
  const top = box.y * viewport.zoom + viewport.y;
  const width = box.width * viewport.zoom;
  const height = box.height * viewport.zoom;
  return { left, top, width, height, right: left + width, bottom: top + height };
}

function laneBoxes(
  lane: ConcurrencyLane,
  boxes: Readonly<Record<string, FlowBox>>,
  viewport: ViewportLike,
  space: 'screen' | 'flow',
): { source: Rect; step: Rect; outputs: Rect[]; all: Rect[] } | null {
  const source = toRect(boxes[lane.sourceArtifactId], viewport, space);
  const step = toRect(boxes[lane.stepId], viewport, space);
  if (source === null || step === null) return null;
  const outputs = lane.outputArtifactIds
    .map((id) => toRect(boxes[id], viewport, space))
    .filter((box): box is Rect => box !== null);
  return { source, step, outputs, all: [source, step, ...outputs] };
}

const LANE_TONE: Record<ConcurrencyLane['kind'], { box: string; pill: string; strand: string }> = {
  'same-source': {
    box: 'border-lane-same-border bg-lane-same-bg/85',
    pill: 'border-lane-same-border bg-surface text-accent-ink',
    strand: 'var(--sl-accent)',
  },
  independent: {
    box: 'border-lane-indep-border bg-lane-indep-bg/85',
    pill: 'border-lane-indep-border bg-surface text-independent-ink',
    strand: 'var(--sl-independent-solid)',
  },
};

function LaneLabel(props: {
  lane: ConcurrencyLane;
  left: number;
  top: number;
  hovered: boolean;
  onHoverLane?(laneId: string | null): void;
}) {
  const tone = LANE_TONE[props.lane.kind];
  return (
    <button
      type="button"
      data-lane-label={props.lane.id}
      data-lane-kind={props.lane.kind}
      data-lane-hovered={props.hovered ? 'true' : undefined}
      onMouseEnter={() => props.onHoverLane?.(props.lane.id)}
      onMouseLeave={() => props.onHoverLane?.(null)}
      onFocus={() => props.onHoverLane?.(props.lane.id)}
      onBlur={() => props.onHoverLane?.(null)}
      style={{ left: props.left, top: props.top }}
      className={`pointer-events-auto absolute z-10 inline-flex h-[20px] items-center gap-1 whitespace-nowrap rounded-full border px-2 font-label-sm text-label-sm transition-colors ${tone.pill} ${
        props.hovered ? 'shadow-sm ring-1 ring-accent/40' : ''
      }`}
    >
      {laneBadgeLabel(props.lane)}
    </button>
  );
}

function StrandSvg(props: {
  left: number;
  top: number;
  width: number;
  height: number;
  paths: readonly string[];
  color: string;
  opacity?: number;
  dashed?: boolean;
  label?: string;
  dataAttr: string;
  lit?: boolean;
}) {
  const width = Math.max(16, props.width);
  const height = Math.max(24, props.height);
  return (
    <div
      className="pointer-events-none absolute"
      style={{ left: props.left, top: props.top, width, height }}
      data-connector={props.dataAttr}
      data-connector-lit={props.lit === true ? 'true' : undefined}
    >
      <svg
        className="h-full w-full overflow-visible"
        viewBox={`0 0 ${width} ${height}`}
        fill="none"
        aria-hidden="true"
      >
        {props.paths.map((path, index) => (
          <path
            key={`${path}-${String(index)}`}
            d={path}
            stroke={props.color}
            strokeOpacity={props.opacity ?? (index === 0 || index === props.paths.length - 1 ? 0.65 : 0.9)}
            strokeWidth={props.lit === true ? 1.8 : 1.2}
            strokeDasharray={props.dashed === true ? '5 3' : undefined}
            strokeLinecap="round"
          />
        ))}
      </svg>
      {props.label === undefined ? null : (
        <span
          data-connector-label={props.dataAttr}
          className={`absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 whitespace-nowrap rounded-full border bg-surface px-1.5 py-0.5 font-label-sm text-label-sm ${
            props.lit === true
              ? 'border-accent/40 text-text-primary shadow-sm'
              : 'border-border text-text-secondary'
          }`}
        >
          {props.label}
        </span>
      )}
    </div>
  );
}

function BackgroundLayer(props: ConcurrencyOverlayProps) {
  const space = props.space ?? 'screen';
  const lineageIds = lineageIdsOfItems(props.nodeItems);
  const lanes = deriveConcurrencyLanes(props.graph, lineageIds);
  const family = lineageFamilyLaneIds(props.graph, props.hoveredLaneId ?? null, lineageIds);
  return (
    <div
      data-concurrency-overlay="background"
      data-overlay-space={space}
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
        const left = Math.min(...geometry.all.map((box) => box.left)) - 14;
        const top = Math.min(...geometry.all.map((box) => box.top)) - 30;
        const right = Math.max(...geometry.all.map((box) => box.right)) + 14;
        const bottom = Math.max(...geometry.all.map((box) => box.bottom)) + 16;
        const width = Math.max(80, right - left);
        const height = Math.max(64, bottom - top);
        const sourceRight = geometry.source.right;
        const stepLeft = geometry.step.left;
        const fanWidth = Math.max(16, stepLeft - sourceRight);
        const stepRight = geometry.step.right;
        const firstOutput = geometry.outputs[0];
        const trackWidth = firstOutput === undefined ? 0 : Math.max(12, firstOutput.left - stepRight);
        const lastOutput = geometry.outputs[geometry.outputs.length - 1];
        const convergeTarget = lane.convergenceTargetIds
          .map((id) => toRect(props.boxes[id], props.viewport, space))
          .find((box): box is Rect => box !== null);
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
              className={`absolute rounded-xl border border-dashed transition-all duration-150 ${tone.box} ${
                lit ? 'brightness-[1.02] ring-1 ring-accent/40' : ''
              }`}
              style={{ left, top, width, height }}
            />
            {/* 并发卡叠卡：基坐标 + 固定 4px 偏移，纯视觉，不建真节点 */}
            {[geometry.step, ...geometry.outputs].flatMap((box, boxIndex) =>
              Array.from({ length: STACK_LAYERS }, (_, layerIndex) => {
                const offset = stackOffset(layerIndex + 1);
                return (
                  <div
                    key={`${lane.id}-stack-${String(boxIndex)}-${String(layerIndex)}`}
                    data-stack-shadow="true"
                    aria-hidden="true"
                    className={`pointer-events-none absolute rounded-xl border shadow-sm ${
                      lane.kind === 'same-source'
                        ? 'border-lane-same-border bg-lane-same-bg'
                        : 'border-lane-indep-border bg-lane-indep-bg'
                    }`}
                    style={{
                      left: box.left + offset.x,
                      top: box.top + offset.y,
                      width: box.width,
                      height: box.height,
                    }}
                  />
                );
              }),
            )}
            <LaneLabel
              lane={lane}
              left={left + 10}
              top={top + 6}
              hovered={lit}
              {...(props.onHoverLane === undefined ? {} : { onHoverLane: props.onHoverLane })}
            />
            <StrandSvg
              left={sourceRight}
              top={geometry.step.top}
              width={fanWidth}
              height={geometry.step.height}
              paths={fanoutStrandPaths(4, fanWidth, geometry.step.height)}
              color={tone.strand}
              label={laneFanoutLabel(lane)}
              dataAttr="fanout"
              dashed
              lit={lit}
            />
            {firstOutput === undefined ? null : (
              <StrandSvg
                left={stepRight}
                top={Math.min(geometry.step.top, firstOutput.top)}
                width={trackWidth}
                height={Math.max(geometry.step.height, firstOutput.height)}
                paths={parallelTrackLines(4, trackWidth, Math.max(geometry.step.height, firstOutput.height)).map(
                  (line) => `M${line.x1} ${line.y1} L${line.x2} ${line.y2}`,
                )}
                color={tone.strand}
                dataAttr="parallel-tracks"
                lit={lit}
              />
            )}
            {lastOutput === undefined || convergeTarget === undefined ? null : (
              <StrandSvg
                left={lastOutput.right}
                top={Math.min(lastOutput.top, convergeTarget.top)}
                width={Math.max(16, convergeTarget.left - lastOutput.right)}
                height={Math.max(lastOutput.height, convergeTarget.height)}
                paths={convergenceStrandPaths(
                  3,
                  Math.max(16, convergeTarget.left - lastOutput.right),
                  Math.max(lastOutput.height, convergeTarget.height),
                )}
                color="var(--sl-text-muted)"
                label={laneConvergenceLabel()}
                dataAttr="converge"
                dashed
                lit={lit}
              />
            )}
          </div>
        );
      })}
    </div>
  );
}

function Badge(props: {
  left: number;
  top: number;
  text: string;
  tone: 'accent' | 'independent';
  runtime: boolean;
  laneId: string;
  onOpen?: () => void;
  onHoverLane?(laneId: string | null): void;
}) {
  const cls = props.tone === 'independent' ? 'bg-independent-solid' : 'bg-accent-solid';
  const content = (
    <span
      data-fanout-badge={props.text}
      data-fanout-badge-mode={props.runtime ? 'runtime' : 'design'}
      className={`inline-flex h-[18px] min-w-[26px] items-center justify-center rounded-full px-1.5 font-mono-sm text-mono-sm leading-none text-white ${cls}`}
    >
      {props.text}
    </span>
  );
  const style: CSSProperties = {
    left: props.left,
    top: props.top,
    transform: 'translateX(-100%)',
  };
  const hover =
    props.onHoverLane === undefined
      ? {}
      : {
          onMouseEnter: () => props.onHoverLane?.(props.laneId),
          onMouseLeave: () => props.onHoverLane?.(null),
          onFocus: () => props.onHoverLane?.(props.laneId),
          onBlur: () => props.onHoverLane?.(null),
        };
  if (props.onOpen === undefined) {
    // The badge is a hover target even when there is no console to open: its lineage
    // family lights the same way the lane label's does.
    return (
      <span
        className="absolute"
        style={{ ...style, pointerEvents: props.onHoverLane === undefined ? 'none' : 'auto' }}
        data-fanout-badge-lane={props.laneId}
        {...hover}
      >
        {content}
      </span>
    );
  }
  return (
    <button
      type="button"
      title="打开批量审校台"
      onClick={props.onOpen}
      className="pointer-events-auto absolute"
      style={style}
      data-fanout-badge-lane={props.laneId}
      {...hover}
    >
      {content}
    </button>
  );
}

function ForegroundLayer(props: ConcurrencyOverlayProps) {
  const space = props.space ?? 'screen';
  const lineageIds = lineageIdsOfItems(props.nodeItems);
  const lanes = deriveConcurrencyLanes(props.graph, lineageIds);
  const family = lineageFamilyLaneIds(props.graph, props.hoveredLaneId ?? null, lineageIds);
  const sources = lineageFamilySourceIds(props.graph, props.hoveredLaneId ?? null, lineageIds);
  return (
    <div
      data-concurrency-overlay="foreground"
      className="pointer-events-none absolute inset-0 z-20 overflow-hidden"
    >
      {lanes.map((lane) => {
        const geometry = laneBoxes(lane, props.boxes, props.viewport, space);
        if (geometry === null) return null;
        const items = props.nodeItems?.[lane.stepId];
        const runtime = items !== undefined && items.length > 0;
        const badge = itemCountBadge(items);
        const tone = lane.kind === 'independent' ? 'independent' : 'accent';
        const lit = family.has(lane.id);
        const open =
          props.onOpenConcurrency === undefined
            ? undefined
            : () => props.onOpenConcurrency?.(lane.stepId);
        const badgeNodes = [geometry.step, ...geometry.outputs];
        return (
          <div key={lane.id} data-foreground-lane={lane.id}>
            {badgeNodes.map((box, index) => (
              <Badge
                key={`${lane.id}-badge-${String(index)}`}
                left={box.right + 6}
                top={box.top - 8}
                text={badge}
                tone={tone}
                runtime={runtime}
                laneId={lane.id}
                {...(open === undefined ? {} : { onOpen: open })}
                {...(props.onHoverLane === undefined ? {} : { onHoverLane: props.onHoverLane })}
              />
            ))}
            {lit
              ? badgeNodes.map((box, index) => (
                  <div
                    key={`${lane.id}-ring-${String(index)}`}
                    data-lane-highlight={lane.id}
                    className="pointer-events-none absolute rounded-xl ring-2 ring-accent/50 transition-all"
                    style={{
                      left: box.left - 2,
                      top: box.top - 2,
                      width: box.width + 4,
                      height: box.height + 4,
                    }}
                  />
                ))
              : null}
          </div>
        );
      })}
      {[...sources].map((sourceId) => {
        const box = toRect(props.boxes[sourceId], props.viewport, space);
        if (box === null) return null;
        return (
          <div
            key={`source-${sourceId}`}
            data-source-highlight={sourceId}
            className="pointer-events-none absolute rounded-xl bg-accent-soft/40 ring-2 ring-accent/50 transition-all"
            style={{
              left: box.left - 3,
              top: box.top - 3,
              width: box.width + 6,
              height: box.height + 6,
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