import type { CanvasPositions, GraphIR } from '@secondloop/core';
import { resolveAddedOverlaps } from './incremental-layout.js';
import { DEFAULT_NODE_HEIGHT, DEFAULT_NODE_WIDTH, layoutGraph } from './layout.js';
import { resolveNodeSizes } from './node-size.js';
import type { NodeSize, NodeSizeMap } from './node-size.js';
import { relaxOverlaps } from './physics.js';

/**
 * Local tidy for a multi-node selection.
 *
 * The operator selected a subset and asked to tidy *that*: every unselected card is an
 * immovable obstacle and keeps its exact coordinates. The selected induced subgraph is laid
 * out on its own, translated back to the selection's original bounding-box anchor so the
 * cluster stays where the operator left it, and then one-way avoidance clears it from the
 * surrounding unselected cards.
 */

export interface SelectionLayoutInput {
  graph: GraphIR;
  selectedNodeIds: readonly string[];
  positions: CanvasPositions;
  /** Pre-resolved per-node boxes. Overrides `measured` when both are supplied. */
  nodeSizes?: ReadonlyMap<string, NodeSize>;
  /** React Flow measurements, resolved through `resolveNodeSizes`. */
  measured?: NodeSizeMap;
}

function isValidPoint(point: { x: number; y: number } | undefined): boolean {
  return point !== undefined && Number.isFinite(point.x) && Number.isFinite(point.y);
}

function clonePositions(positions: CanvasPositions): CanvasPositions {
  const copy: CanvasPositions = {};
  for (const [id, point] of Object.entries(positions)) {
    copy[id] = { x: point.x, y: point.y };
  }
  return copy;
}

function resolveSizes(
  graph: GraphIR,
  nodeSizes: ReadonlyMap<string, NodeSize> | undefined,
  measured: NodeSizeMap | undefined,
): Map<string, NodeSize> {
  const sizes = new Map<string, NodeSize>();
  if (nodeSizes !== undefined) {
    for (const [id, size] of nodeSizes) sizes.set(id, size);
  }
  for (const [id, size] of resolveNodeSizes(graph.nodes, measured)) {
    if (!sizes.has(id)) sizes.set(id, size);
  }
  return sizes;
}

/**
 * Tidy the selected nodes around their original bbox anchor.
 *
 * Selected nodes that are isolated or form disconnected components are still laid out by
 * the layered pass (and relaxed), so they come back as an ordered cluster instead of
 * piling on one spot. Unselected nodes are copied through byte-for-byte.
 */
export async function layoutSelection(input: SelectionLayoutInput): Promise<CanvasPositions> {
  const { graph, selectedNodeIds, positions, nodeSizes, measured } = input;
  const graphNodeIds = new Set(graph.nodes.map((node) => node.id));
  const selectedIds = [
    ...new Set(selectedNodeIds.filter((id) => graphNodeIds.has(id))),
  ];
  if (selectedIds.length < 2) return clonePositions(positions);

  const selectedSet = new Set(selectedIds);
  const sizes = resolveSizes(graph, nodeSizes, measured);
  const sizeOf = (id: string): NodeSize =>
    sizes.get(id) ?? { width: DEFAULT_NODE_WIDTH, height: DEFAULT_NODE_HEIGHT };

  const selectedGraph: GraphIR = {
    ...graph,
    nodes: graph.nodes.filter((node) => selectedSet.has(node.id)),
    edges: graph.edges.filter(
      (edge) => selectedSet.has(edge.source) && selectedSet.has(edge.target),
    ),
  };

  const laid = relaxOverlaps(
    await layoutGraph(selectedGraph, { nodeSizes: sizes }),
    { nodeSizes: sizes },
  );

  let originalMinX = Number.POSITIVE_INFINITY;
  let originalMinY = Number.POSITIVE_INFINITY;
  let hasOriginal = false;
  for (const id of selectedIds) {
    const point = positions[id];
    if (!isValidPoint(point)) continue;
    hasOriginal = true;
    originalMinX = Math.min(originalMinX, point!.x);
    originalMinY = Math.min(originalMinY, point!.y);
  }
  if (!hasOriginal) {
    originalMinX = 0;
    originalMinY = 0;
  }

  let newMinX = Number.POSITIVE_INFINITY;
  let newMinY = Number.POSITIVE_INFINITY;
  for (const id of selectedIds) {
    const point = laid[id];
    if (point === undefined) continue;
    newMinX = Math.min(newMinX, point.x);
    newMinY = Math.min(newMinY, point.y);
  }
  const dx = Number.isFinite(newMinX) ? originalMinX - newMinX : 0;
  const dy = Number.isFinite(newMinY) ? originalMinY - newMinY : 0;

  const fixedPositions: CanvasPositions = {};
  for (const [id, point] of Object.entries(positions)) {
    if (!selectedSet.has(id)) fixedPositions[id] = { x: point.x, y: point.y };
  }

  const merged = clonePositions(positions);
  for (const id of selectedIds) {
    const point = laid[id];
    if (point === undefined) continue;
    merged[id] = { x: point.x + dx, y: point.y + dy };
  }

  // Fixed positions are passed separately so even a position map carrying extra ids (for
  // example preview ghost nodes) stays exactly where it was.
  for (const [id, point] of Object.entries(fixedPositions)) {
    merged[id] = { x: point.x, y: point.y };
  }
  return resolveAddedOverlaps(selectedIds, fixedPositions, merged, sizes);
}
