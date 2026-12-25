import { BaseEdge, EdgeLabelRenderer, getBezierPath, useInternalNode } from '@xyflow/react';
import type { EdgeProps, InternalNode } from '@xyflow/react';
import { createContext, useContext } from 'react';
import { ConcurrencyHoverContext } from './ConcurrencyOverlay.js';
import { laneConvergenceLabel, laneFanoutLabel } from './concurrency.js';
import type { EdgePillBox } from './edge-pill.js';
import { EDGE_PILL_GAP, estimatePillSize, placeEdgePill } from './edge-pill.js';
import type { FlowEdge, FlowEdgeData } from './graph-to-flow.js';

/**
 * The disconnect callback, handed down out-of-band.
 *
 * React Flow passes edge components only their edge props, so a callback cannot ride on
 * `data` (which is derived from the saved graph). A context the canvas provides around the
 * flow keeps `RuntimeEdge` a pure view of `data` while still letting the selected edge's
 * button reach the shell. `null` means the canvas has not wired a disconnect handler — in
 * which case no button is drawn, so the canvas keeps working with no new props.
 */
export const EdgeDisconnectContext = createContext<((edgeId: string) => void) | null>(null);

/**
 * Issue #83 §1 fourth entry: a type-warning edge label is clickable and routes to a repair.
 *
 * `onOpenAlignment` handles a fields-layer gap (the unified drawer); `onOpenEdgeWarning`
 * keeps the legacy `EdgeWarningPanel` path for incompatible / media / cardinality problems
 * (where `sync_neighbour_type` is the real fix). Provided by the canvas around the flow so
 * `RuntimeEdge` stays a pure view of its `data`.
 */
export interface EdgeWarningActions {
  onOpenAlignment?(nodeId: string): void;
  onOpenEdgeWarning?(nodeId: string): void;
}

export const EdgeWarningContext = createContext<EdgeWarningActions | null>(null);

/**
 * Route a click on a type-warning edge: a fields-layer `warning` opens the unified alignment
 * drawer; an `incompatible` (media/cardinality) opens the edge-warning repair panel, where
 * `sync_neighbour_type` is the real fix. Exported so the routing can be unit-tested without a
 * mounted React Flow store (edges do not mount under happy-dom).
 */
export function routeEdgeWarning(
  typeState: 'valid' | 'warning' | 'incompatible',
  targetId: string,
  actions: EdgeWarningActions | null,
): void {
  if (typeState === 'valid' || actions === null) return;
  if (typeState === 'incompatible') {
    if (actions.onOpenEdgeWarning !== undefined) actions.onOpenEdgeWarning(targetId);
    else actions.onOpenAlignment?.(targetId);
    return;
  }
  if (actions.onOpenAlignment !== undefined) actions.onOpenAlignment(targetId);
  else actions.onOpenEdgeWarning?.(targetId);
}

/**
 * The one edge component the canvas draws.
 *
 * React Flow's default edge can paint a stroke and a text label, but the run path needs
 * more than that: a state-coloured line, a flowing dash for the running path, an arrow
 * whose colour matches the line, and a data pill that is clamped clear of the cards it
 * connects. Doing all of that here keeps `graph-to-flow` a pure data mapping: the edge's
 * priority (ghost > diff highlight > runtime > static type) is encoded in its class list,
 * and the styling lives in the stylesheet's semantic tokens.
 */

type VisualState =
  | 'ghost'
  | 'diff-added'
  | 'diff-modified'
  | 'succeeded'
  | 'running'
  | 'failed'
  | 'muted'
  | 'valid'
  | 'warning'
  | 'incompatible';

function visualStateOf(data: FlowEdgeData): VisualState {
  if (data.ghost || data.diffHighlight === 'removed') return 'ghost';
  if (data.diffHighlight === 'added') return 'diff-added';
  if (data.diffHighlight === 'modified') return 'diff-modified';
  const runtime = data.runtime?.state ?? 'idle';
  if (runtime === 'succeeded' || runtime === 'running' || runtime === 'failed' || runtime === 'muted') {
    return runtime;
  }
  return data.typeState;
}

/** Arrow fill per visual state, always a token so both themes follow. */
const MARKER_COLOR: Record<VisualState, string> = {
  ghost: 'var(--sl-edge-removed)',
  'diff-added': 'var(--sl-edge-added)',
  'diff-modified': 'var(--sl-edge-modified)',
  succeeded: 'var(--sl-edge-success)',
  running: 'var(--sl-edge-running)',
  failed: 'var(--sl-edge-failed)',
  muted: 'var(--sl-edge-muted)',
  valid: 'var(--sl-success)',
  warning: 'var(--sl-warning)',
  incompatible: 'var(--sl-danger)',
};

function staticLabelOf(data: FlowEdgeData): string | undefined {
  switch (data.kind) {
    case 'data':
      return data.typeState === 'valid'
        ? undefined
        : `${data.slot} · ${data.typeState === 'incompatible' ? '格式不匹配' : '请检查字段'}`;
    case 'branch':
      return data.condition ?? data.slot;
    case 'loop':
      return data.maxIterations === undefined ? '循环' : `最多循环 ${data.maxIterations} 次`;
    case 'prune':
      return data.condition ?? '未采用分支';
  }
}

function diffLabelOf(data: FlowEdgeData): string | undefined {
  if (data.ghost || data.diffHighlight === 'removed') return '将移除';
  if (data.diffHighlight === 'added') return '新增';
  if (data.diffHighlight === 'modified') return '格式已变更';
  return undefined;
}

const LABEL_TONE: Record<VisualState, string> = {
  ghost: 'border-danger/40 text-danger-ink',
  'diff-added': 'border-success/40 text-success-ink',
  'diff-modified': 'border-warning/40 text-warning-ink',
  succeeded: 'border-success/40 text-success-ink',
  running: 'border-accent/40 text-accent-ink',
  failed: 'border-danger/40 text-danger-ink',
  muted: 'border-border-step text-text-muted',
  valid: 'border-border-step text-success-ink',
  warning: 'border-warning/40 text-warning-ink',
  incompatible: 'border-danger/40 text-danger-ink',
};

function measuredBox(node: InternalNode | undefined): EdgePillBox | null {
  if (node === undefined) return null;
  const width = node.measured.width ?? 0;
  const height = node.measured.height ?? 0;
  if (width <= 0 || height <= 0) return null;
  return {
    x: node.internals.positionAbsolute.x,
    y: node.internals.positionAbsolute.y,
    width,
    height,
  };
}

export function RuntimeEdge(props: EdgeProps<FlowEdge>) {
  const {
    id,
    source,
    target,
    sourceX,
    sourceY,
    targetX,
    targetY,
    sourcePosition,
    targetPosition,
    selected,
    data,
  } = props;
  const onDisconnectEdge = useContext(EdgeDisconnectContext);
  const edgeWarn = useContext(EdgeWarningContext);
  const { litLaneIds } = useContext(ConcurrencyHoverContext);
  const sourceNode = useInternalNode(source);
  const targetNode = useInternalNode(target);
  const [edgePath, labelX, labelY] = getBezierPath({
    sourceX,
    sourceY,
    sourcePosition,
    targetX,
    targetY,
    targetPosition,
  });

  if (data === undefined) {
    return <BaseEdge id={id} path={edgePath} />;
  }

  const visual = visualStateOf(data);
  // Issue #126 T0: a real edge that carries concurrency paints the lane-family colour, but
  // only on a healthy idle / succeeded edge. Running, failed, muted, diff/ghost and selected
  // states keep their own priority colour, so the class/data hooks only apply when `concShown`.
  const concRole = data.concurrencyRole;
  const concShown =
    concRole !== undefined && selected !== true && (visual === 'valid' || visual === 'succeeded');
  // Prefer the lane's own kind so a `lane` (step -> artifact) edge inside a same-source
  // resume inherits Indigo instead of defaulting to independent Teal (Issue #126 P1-1).
  // `lineageInherit` only rides the fan-out edge, so it stays the fallback for edges that
  // predate `laneKind`.
  const concKind: 'same-source' | 'independent' =
    data.laneKind ?? (data.lineageInherit === true ? 'same-source' : 'independent');
  const concColor =
    concRole === 'converge'
      ? 'var(--sl-conc-converge)'
      : concKind === 'same-source'
        ? 'var(--sl-conc-same)'
        : 'var(--sl-conc-independent)';
  const concClass = !concShown
    ? ''
    : concRole === 'converge'
      ? 'slc-edge--conc-converge'
      : concRole === 'fanout'
        ? 'slc-edge--conc-fanout'
        : 'slc-edge--conc-lane';
  const markerColor = concShown ? concColor : MARKER_COLOR[visual];
  const safeId = id.replace(/[^a-zA-Z0-9_-]/g, '_');
  const markerId = concShown
    ? `slc-arrow-${safeId}-${visual}-${concRole}-${concKind}`
    : `slc-arrow-${safeId}-${visual}`;
  const markerUrl = `url(#${markerId})`;
  const isLoop = data.kind === 'loop';

  const diffLabel = diffLabelOf(data);
  const runtime = data.runtime;
  const showPill =
    diffLabel === undefined &&
    data.ghost !== true &&
    runtime?.state === 'succeeded' &&
    runtime.pill !== undefined;
  const pill = showPill ? runtime?.pill : undefined;
  const placement =
    pill === undefined
      ? null
      : placeEdgePill({
          source: measuredBox(sourceNode),
          target: measuredBox(targetNode),
          midpoint: { x: labelX, y: labelY },
          pill: estimatePillSize(pill.text),
          gap: EDGE_PILL_GAP,
        });
  const staticLabel = diffLabel ?? (pill === undefined ? staticLabelOf(data) : undefined);
  // Issue #126: the always-on micro label names the edge's concurrency role, positioned
  // by the same card-clearing clamp as the data pill, and suppressed when a pill or static
  // label is already drawn so one line never carries two labels.
  const concLabel = !concShown
    ? undefined
    : concRole === 'fanout'
      ? laneFanoutLabel({ kind: concKind })
      : concRole === 'converge'
        ? laneConvergenceLabel()
        : undefined;
  const concPlacement =
    concLabel === undefined
      ? null
      : placeEdgePill({
          source: measuredBox(sourceNode),
          target: measuredBox(targetNode),
          midpoint: { x: labelX, y: labelY },
          pill: estimatePillSize(concLabel),
          gap: EDGE_PILL_GAP,
        });
  // A data edge that a type diagnostic flags is still clickable even when not selected: the
  // reviewer-flagged fourth entry (Issue #83 §1 / R2b P1-2). Fields gaps open the unified
  // alignment drawer; incompatible/media gaps keep the edge-warning repair panel.
  const actionableEdge =
    data.kind === 'data' &&
    data.ghost !== true &&
    data.diffHighlight === undefined &&
    data.typeState !== 'valid' &&
    pill === undefined &&
    staticLabel !== undefined &&
    (edgeWarn?.onOpenAlignment !== undefined || edgeWarn?.onOpenEdgeWarning !== undefined);
  // Only a healthy data edge offers a quick disconnect; a branch's handle and a ghost's
  // removal are structural edits, not a single connection to cut.
  const showDisconnect =
    selected === true && onDisconnectEdge !== null && data.kind === 'data' && !data.ghost;

  // Issue #126 T1: light the concurrency edge and its micro-label when its lane joins the
  // currently hovered lineage family (driven by Canvas's ConcurrencyHoverContext).
  const concLit = concShown && data.laneId !== undefined && litLaneIds.has(data.laneId);
  const concLabelTone =
    concRole === 'converge'
      ? concLit
        ? 'border-lane-indep-border bg-independent-soft text-independent-ink shadow-sm'
        : 'border-lane-indep-border/60 bg-surface/95 text-independent-ink'
      : concKind === 'same-source'
        ? concLit
          ? 'border-lane-same-border bg-same-soft text-same-ink shadow-sm'
          : 'border-lane-same-border/65 bg-same-soft/90 text-same-ink'
        : concLit
          ? 'border-lane-indep-border bg-independent-soft text-independent-ink shadow-sm'
          : 'border-lane-indep-border/65 bg-independent-soft/90 text-independent-ink';

  return (
    <>
      <defs>
        <marker
          id={markerId}
          viewBox="0 0 12 12"
          refX="10"
          refY="6"
          markerWidth="12"
          markerHeight="12"
          markerUnits="userSpaceOnUse"
          orient="auto-start-reverse"
        >
          <path className="slc-edge-marker" d="M 1 1 L 11 6 L 1 11 Z" fill={markerColor} />
        </marker>
      </defs>
      <g
        className={concClass}
        data-edge-conc-role={concRole}
        data-edge-conc-kind={concRole === undefined ? undefined : concKind}
        data-edge-conc-lit={concLit === true ? 'true' : undefined}
      >
        <BaseEdge
          id={id}
          path={edgePath}
          {...(isLoop ? { markerStart: markerUrl } : { markerEnd: markerUrl })}
        />
      </g>
      <EdgeLabelRenderer>
        {pill !== undefined && placement?.visible === true ? (
          <div
            className="nodrag nopan pointer-events-none absolute whitespace-nowrap rounded-full border border-pill-border bg-pill-bg px-2 py-0.5 font-mono-sm text-mono-sm text-pill-ink"
            style={{
              transform: `translate(-50%, -50%) translate(${String(placement.x)}px, ${String(placement.y)}px)`,
            }}
            data-edge-pill={id}
          >
            {pill.text}
          </div>
        ) : staticLabel === undefined ? null : actionableEdge ? (
          <button
            type="button"
            data-edge-warning={id}
            data-edge-warning-state={data.typeState}
            title={
              data.typeState === 'incompatible' ? '类型不匹配，查看修复方式' : '字段需核对，查看差异'
            }
            className={`nodrag nopan pointer-events-auto absolute whitespace-nowrap rounded-[4px] border bg-surface px-1.5 py-0.5 font-label-sm text-label-sm shadow-sm transition-colors hover:brightness-95 ${LABEL_TONE[visual]}`}
            style={{
              transform: `translate(-50%, -50%) translate(${String(labelX)}px, ${String(labelY)}px)`,
            }}
            onClick={(event) => {
              event.stopPropagation();
              routeEdgeWarning(data.typeState, target, edgeWarn);
            }}
          >
            {staticLabel}
          </button>
        ) : (
          <div
            className={`nodrag nopan pointer-events-none absolute whitespace-nowrap rounded-[4px] border bg-surface px-1.5 py-0.5 font-label-sm text-label-sm ${LABEL_TONE[visual]}`}
            style={{
              transform: `translate(-50%, -50%) translate(${String(labelX)}px, ${String(labelY)}px)`,
            }}
          >
            {staticLabel}
          </div>
        )}
        {concLabel !== undefined &&
        pill === undefined &&
        staticLabel === undefined &&
        concPlacement !== null &&
        concPlacement.visible ? (
          <div
            className={`nodrag nopan pointer-events-none absolute whitespace-nowrap rounded-full border px-1.5 py-0.5 font-label-sm text-label-sm transition-colors ${concLabelTone}`}
            style={{
              transform: `translate(-50%, -50%) translate(${String(concPlacement.x)}px, ${String(concPlacement.y)}px)`,
            }}
            data-edge-conc-label={concLabel}
            data-edge-conc-lit={concLit ? 'true' : undefined}
          >
            {concLabel}
          </div>
        ) : null}
        {showDisconnect ? (
          <button
            type="button"
            className="nodrag nopan pointer-events-auto absolute flex h-6 w-6 items-center justify-center rounded-full border border-danger/40 bg-surface text-danger-ink shadow-sm hover:bg-danger-soft"
            style={{
              transform: `translate(-50%, -50%) translate(${String(labelX)}px, ${String(labelY + 20)}px)`,
            }}
            title="断开连线"
            aria-label="断开连线"
            onClick={(event) => {
              event.stopPropagation();
              onDisconnectEdge?.(id);
            }}
          >
            <svg aria-hidden="true" focusable="false" width={13} height={13} viewBox="0 -960 960 960" fill="currentColor">
              <path d="M256-200l-56-56 224-224-224-224 56-56 224 224 224-224 56 56-224 224 224 224-56 56-224-224-224 224Z" />
            </svg>
          </button>
        ) : null}
      </EdgeLabelRenderer>
    </>
  );
}
