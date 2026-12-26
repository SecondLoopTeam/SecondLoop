import {
  BaseEdge,
  EdgeLabelRenderer,
  getBezierPath,
  useEdgesStore,
  useInternalNode,
  useNodesStore,
} from '@xyflow/react';
import type { EdgeProps, InternalNode } from '@xyflow/react';
import { createContext, useContext, useMemo } from 'react';
import { ConcurrencyHoverContext } from './ConcurrencyOverlay.js';
import { laneConvergenceLabel } from './concurrency.js';
import type {
  EdgePillBox,
  EdgePillPlacement,
  EdgePillPoint,
  EdgePillSize,
} from './edge-pill.js';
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

export interface EdgeHandleGeometry {
  id: string | null;
  x: number;
  y: number;
  width: number;
  height: number;
  position: string;
}

export interface EdgeNodeGeometry {
  box: EdgePillBox;
  hidden: boolean;
  sourcePosition?: string;
  targetPosition?: string;
  sourceHandles: EdgeHandleGeometry[];
  targetHandles: EdgeHandleGeometry[];
}

interface SerializedNode {
  id: string;
  x: number;
  y: number;
  measuredWidth: number | null;
  measuredHeight: number | null;
  widthProp: number | null;
  heightProp: number | null;
  hidden: boolean;
  sourcePosition?: string;
  targetPosition?: string;
  sourceHandles: EdgeHandleGeometry[];
  targetHandles: EdgeHandleGeometry[];
}

export interface SiblingLabel {
  id: string;
  source: string;
  target: string;
  sourceHandle: string | null;
  targetHandle: string | null;
  label: string;
}

function edgeLabelOf(data: FlowEdgeData, selected = false): string | undefined {
  const label = diffLabelOf(data) ?? staticLabelOf(data);
  if (label !== undefined) return label;
  const visual = visualStateOf(data);
  if (!selected && data.concurrencyRole === 'converge' && data.ghost !== true && (visual === 'valid' || visual === 'succeeded')) return laneConvergenceLabel();
  return undefined;
}

function parseNodeBoxes(key: string): Map<string, EdgeNodeGeometry> {
  const nodes = new Map<string, EdgeNodeGeometry>();
  if (key === '') return nodes;
  const rows = JSON.parse(key) as SerializedNode[];
  for (const row of rows) {
    const width = row.measuredWidth ?? row.widthProp ?? 0;
    const height = row.measuredHeight ?? row.heightProp ?? 0;
    if (width <= 0 || height <= 0) continue;
    nodes.set(row.id, {
      box: { x: row.x, y: row.y, width, height },
      hidden: row.hidden,
      ...(row.sourcePosition === undefined ? {} : { sourcePosition: row.sourcePosition }),
      ...(row.targetPosition === undefined ? {} : { targetPosition: row.targetPosition }),
      sourceHandles: row.sourceHandles,
      targetHandles: row.targetHandles,
    });
  }
  return nodes;
}

function parseSiblingLabels(key: string): SiblingLabel[] {
  return JSON.parse(key) as SiblingLabel[];
}

function handlePoint(box: EdgePillBox, position: EdgeProps['sourcePosition']): EdgePillPoint {
  switch (String(position)) {
    case 'left':
      return { x: box.x, y: box.y + box.height / 2 };
    case 'top':
      return { x: box.x + box.width / 2, y: box.y };
    case 'bottom':
      return { x: box.x + box.width / 2, y: box.y + box.height };
    case 'right':
    default:
      return { x: box.x + box.width, y: box.y + box.height / 2 };
  }
}

function resolveEdgeEndpoint(
  node: EdgeNodeGeometry | undefined,
  fallbackBox: EdgePillBox | null,
  handleId: string | null | undefined,
  kind: 'source' | 'target',
  fallbackPosition: string,
): { x: number; y: number; position: EdgeProps['sourcePosition'] } | null {
  const box = node?.box ?? fallbackBox;
  if (box === null) return null;
  const handles = kind === 'source' ? node?.sourceHandles : node?.targetHandles;
  let handle: EdgeHandleGeometry | undefined;
  if (handles !== undefined && handles.length > 0) {
    handle = handleId ? handles.find((candidate) => candidate.id === handleId) : handles[0];
  }
  if (handle !== undefined) {
    const position = handle.position as EdgeProps['sourcePosition'];
    const x = box.x + handle.x;
    const y = box.y + handle.y;
    switch (handle.position) {
      case 'top':
        return { x: x + handle.width / 2, y, position };
      case 'right':
        return { x: x + handle.width, y: y + handle.height / 2, position };
      case 'bottom':
        return { x: x + handle.width / 2, y: y + handle.height, position };
      case 'left':
        return { x, y: y + handle.height / 2, position };
      default:
        return { ...handlePoint(box, position), position };
    }
  }
  const nodePosition = kind === 'source' ? node?.sourcePosition : node?.targetPosition;
  const position = (nodePosition ?? fallbackPosition) as EdgeProps['sourcePosition'];
  return { ...handlePoint(box, position), position };
}

export interface EdgeLabelPlacementInput {
  sourceNode: EdgeNodeGeometry | undefined;
  targetNode: EdgeNodeGeometry | undefined;
  sourceBox: EdgePillBox | null;
  targetBox: EdgePillBox | null;
  sourceHandleId?: string | null;
  targetHandleId?: string | null;
  sourcePosition: string;
  targetPosition: string;
  label: string;
  obstacles: readonly EdgePillBox[];
  occupied?: readonly EdgePillBox[];
}

export interface EdgeLabelPlacementResult {
  placement: EdgePillPlacement;
  midpoint: EdgePillPoint;
  pill: EdgePillBox;
}

export function placeEdgeLabelFor(input: EdgeLabelPlacementInput): EdgeLabelPlacementResult | null {
  const sourcePoint = resolveEdgeEndpoint(
    input.sourceNode,
    input.sourceBox,
    input.sourceHandleId,
    'source',
    input.sourcePosition,
  );
  const targetPoint = resolveEdgeEndpoint(
    input.targetNode,
    input.targetBox,
    input.targetHandleId,
    'target',
    input.targetPosition,
  );
  if (sourcePoint === null || targetPoint === null) return null;
  const [, x, y] = getBezierPath({
    sourceX: sourcePoint.x,
    sourceY: sourcePoint.y,
    sourcePosition: sourcePoint.position,
    targetX: targetPoint.x,
    targetY: targetPoint.y,
    targetPosition: targetPoint.position,
  });
  const midpoint = { x, y };
  const size = estimatePillSize(input.label);
  const placement = placeEdgePill({
    source: input.sourceBox,
    target: input.targetBox,
    midpoint,
    pill: size,
    gap: EDGE_PILL_GAP,
    obstacles: input.obstacles,
    occupied: input.occupied ?? [],
  });
  return { placement, midpoint, pill: pillBoxAt(placement.x, placement.y, size) };
}

function otherBoxesFor(
  nodes: ReadonlyMap<string, EdgeNodeGeometry>,
  sourceId: string,
  targetId: string,
): EdgePillBox[] {
  const boxes: EdgePillBox[] = [];
  for (const [nodeId, node] of nodes) {
    if (nodeId === sourceId || nodeId === targetId) continue;
    if (node.hidden) continue;
    boxes.push(node.box);
  }
  return boxes;
}

export interface SiblingOccupiedInput {
  edgeId: string;
  source: string;
  sourceBox: EdgePillBox | null;
  nodes: ReadonlyMap<string, EdgeNodeGeometry>;
  siblings: readonly SiblingLabel[];
  sourcePosition: string;
  targetPosition: string;
}

export function computeSiblingOccupied(input: SiblingOccupiedInput): EdgePillBox[] {
  const occupied: EdgePillBox[] = [];
  for (const sibling of input.siblings) {
    if (!(sibling.id < input.edgeId)) continue;
    const sourceNode = input.nodes.get(sibling.source);
    const targetNode = input.nodes.get(sibling.target);
    const siblingSourceBox =
      sourceNode?.box ?? (sibling.source === input.source ? input.sourceBox : null);
    const siblingTargetBox = targetNode?.box ?? null;
    if (siblingSourceBox === null || siblingTargetBox === null) continue;
    const placed = placeEdgeLabelFor({
      sourceNode,
      targetNode,
      sourceBox: siblingSourceBox,
      targetBox: siblingTargetBox,
      sourceHandleId: sibling.sourceHandle,
      targetHandleId: sibling.targetHandle,
      sourcePosition: input.sourcePosition,
      targetPosition: input.targetPosition,
      label: sibling.label,
      obstacles: otherBoxesFor(input.nodes, sibling.source, sibling.target),
      occupied,
    });
    if (placed !== null && placed.placement.visible) {
      occupied.push(placed.pill);
    }
  }
  return occupied;
}

function pillBoxAt(x: number, y: number, size: EdgePillSize): EdgePillBox {
  return {
    x: x - size.width / 2,
    y: y - size.height / 2,
    width: size.width,
    height: size.height,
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
  const preliminaryLabel =
    data === undefined ? undefined : (diffLabelOf(data) ?? staticLabelOf(data));
  const needsLabel =
    preliminaryLabel !== undefined ||
    (data !== undefined && data.concurrencyRole === 'converge');
  // Narrow store selectors: only label-bearing edges subscribe, and only to a primitive
  // signature of node geometry (boxes, handles, visibility) and sibling edge descriptors,
  // so panning or selecting does not re-render every edge on the canvas.
  const nodeRectsKey = useNodesStore((state) => {
    if (!needsLabel) return '';
    const rows: SerializedNode[] = [];
    for (const [nodeId, node] of state.nodeLookup) {
      const measuredWidth = node.measured.width ?? null;
      const measuredHeight = node.measured.height ?? null;
      const widthProp = node.width ?? null;
      const heightProp = node.height ?? null;
      const width = measuredWidth ?? widthProp ?? 0;
      const height = measuredHeight ?? heightProp ?? 0;
      if (width <= 0 || height <= 0) continue;
      const position = node.internals.positionAbsolute;
      const handleBounds = node.internals.handleBounds;
      const sourceHandles: EdgeHandleGeometry[] = (handleBounds?.source ?? []).map((handle) => ({
        id: handle.id ?? null,
        x: handle.x,
        y: handle.y,
        width: handle.width,
        height: handle.height,
        position: String(handle.position),
      }));
      const targetHandles: EdgeHandleGeometry[] = (handleBounds?.target ?? []).map((handle) => ({
        id: handle.id ?? null,
        x: handle.x,
        y: handle.y,
        width: handle.width,
        height: handle.height,
        position: String(handle.position),
      }));
      rows.push({
        id: nodeId,
        x: position.x,
        y: position.y,
        measuredWidth,
        measuredHeight,
        widthProp,
        heightProp,
        hidden: node.hidden === true,
        ...(node.sourcePosition === undefined
          ? {}
          : { sourcePosition: String(node.sourcePosition) }),
        ...(node.targetPosition === undefined
          ? {}
          : { targetPosition: String(node.targetPosition) }),
        sourceHandles,
        targetHandles,
      });
    }
    rows.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    return JSON.stringify(rows);
  });
  const siblingEdgesKey = useEdgesStore((state) => {
    if (!needsLabel) return '[]';
    const rows: SiblingLabel[] = [];
    for (const edge of state.edges) {
      if (edge.source !== source || edge.hidden === true) continue;
      const flowData = edge.data as unknown as FlowEdgeData | undefined;
      if (flowData === undefined) continue;
      const label = edgeLabelOf(flowData, edge.selected === true);
      if (label === undefined) continue;
      rows.push({
        id: edge.id,
        source: edge.source,
        target: edge.target,
        sourceHandle: edge.sourceHandle ?? null,
        targetHandle: edge.targetHandle ?? null,
        label,
      });
    }
    rows.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    return JSON.stringify(rows);
  });
  const nodeBoxes = useMemo(() => parseNodeBoxes(nodeRectsKey), [nodeRectsKey]);
  const siblingLabels = useMemo(() => parseSiblingLabels(siblingEdgesKey), [siblingEdgesKey]);
  const sourceBox = measuredBox(sourceNode) ?? nodeBoxes.get(source)?.box ?? null;
  const targetBox = measuredBox(targetNode) ?? nodeBoxes.get(target)?.box ?? null;
  const nodeGeometries = new Map(nodeBoxes);
  if (!nodeGeometries.has(source) && sourceBox !== null) {
    nodeGeometries.set(source, {
      box: sourceBox,
      hidden: false,
      sourceHandles: [],
      targetHandles: [],
    });
  }
  if (!nodeGeometries.has(target) && targetBox !== null) {
    nodeGeometries.set(target, {
      box: targetBox,
      hidden: false,
      sourceHandles: [],
      targetHandles: [],
    });
  }
  // The rendered SVG path and disconnect button always use React Flow's authoritative
  // handle anchors from props; resolveEdgeEndpoint is only for label avoidance/prediction.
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
  const staticLabel = diffLabel ?? staticLabelOf(data);
  // Issue #126: the convergence edge keeps its compact 汇总 micro label, positioned by the
  // same card-clearing clamp as the old data pill and suppressed when a static label is
  // already drawn so one line never carries two labels. Fan-out edges no longer repeat the
  // swimlane header's 按项并发 / 同源续跑 micro label.
  const concLabel = !concShown
    ? undefined
    : concRole === 'converge'
      ? laneConvergenceLabel()
      : undefined;
  const needsPlacement = staticLabel !== undefined || concLabel !== undefined;
  const obstacles = needsPlacement ? otherBoxesFor(nodeGeometries, source, target) : [];
  const occupied = needsPlacement
    ? computeSiblingOccupied({
        edgeId: id,
        source,
        sourceBox,
        nodes: nodeGeometries,
        siblings: siblingLabels,
        sourcePosition,
        targetPosition,
      })
    : [];
  const placeLabel = (text: string) =>
    placeEdgePill({
      source: sourceBox,
      target: targetBox,
      midpoint: { x: labelX, y: labelY },
      pill: estimatePillSize(text),
      gap: EDGE_PILL_GAP,
      obstacles,
      occupied,
    });
  // Every retained label (branch/loop/prune/diff/type warning and convergence) goes through
  // the same card-clearing clamp so a 180px-capped label never covers any card or sibling.
  const staticPlacement = staticLabel === undefined ? null : placeLabel(staticLabel);
  const concPlacement = concLabel === undefined ? null : placeLabel(concLabel);
  // A data edge that a type diagnostic flags is still clickable even when not selected: the
  // reviewer-flagged fourth entry (Issue #83 §1 / R2b P1-2). Fields gaps open the unified
  // alignment drawer; incompatible/media gaps keep the edge-warning repair panel.
  const actionableEdge =
    data.kind === 'data' &&
    data.ghost !== true &&
    data.diffHighlight === undefined &&
    data.typeState !== 'valid' &&
    staticLabel !== undefined &&
    (edgeWarn?.onOpenAlignment !== undefined || edgeWarn?.onOpenEdgeWarning !== undefined);
  // Only a healthy data edge offers a quick disconnect; a branch's handle and a ghost's
  // removal are structural edits, not a single connection to cut.
  const showDisconnect =
    selected === true && onDisconnectEdge !== null && data.kind === 'data' && !data.ghost;

  // Issue #126 T1: light the concurrency edge and its micro-label when its lane joins the
  // currently hovered lineage family (driven by Canvas's ConcurrencyHoverContext).
  const concLit = concShown && data.laneId !== undefined && litLaneIds.has(data.laneId);
  const concLabelTone = concLit
    ? 'border-lane-indep-border bg-independent-soft text-independent-ink shadow-sm'
    : 'border-lane-indep-border/60 bg-surface/95 text-independent-ink';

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
        {staticLabel === undefined ||
        staticPlacement === null ||
        !staticPlacement.visible ? null : actionableEdge ? (
          <button
            type="button"
            data-edge-warning={id}
            data-edge-warning-state={data.typeState}
            title={staticLabel}
            className={`nodrag nopan pointer-events-auto absolute max-w-[180px] truncate whitespace-nowrap rounded-[4px] border bg-surface px-1.5 py-0.5 font-label-sm text-label-sm shadow-sm transition-colors hover:brightness-95 ${LABEL_TONE[visual]}`}
            style={{
              transform: `translate(-50%, -50%) translate(${String(staticPlacement.x)}px, ${String(staticPlacement.y)}px)`,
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
            title={staticLabel}
            className={`nodrag nopan pointer-events-auto absolute max-w-[180px] truncate whitespace-nowrap rounded-[4px] border bg-surface px-1.5 py-0.5 font-label-sm text-label-sm ${LABEL_TONE[visual]}`}
            style={{
              transform: `translate(-50%, -50%) translate(${String(staticPlacement.x)}px, ${String(staticPlacement.y)}px)`,
            }}
          >
            {staticLabel}
          </div>
        )}
        {concLabel !== undefined &&
        staticLabel === undefined &&
        concPlacement !== null &&
        concPlacement.visible ? (
          <div
            title={concLabel}
            className={`nodrag nopan pointer-events-auto absolute max-w-[180px] truncate whitespace-nowrap rounded-full border px-1.5 py-0.5 font-label-sm text-label-sm transition-colors ${concLabelTone}`}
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
