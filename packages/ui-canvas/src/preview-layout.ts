import { applyMutationsLenient, isSequencingEdge } from '@secondloop/core';
import type { CanvasPositions, GraphIR, GraphMutation } from '@secondloop/core';
import { resolveAddedOverlaps, layoutIncremental } from './incremental-layout.js';
import { DEFAULT_NODE_HEIGHT, DEFAULT_NODE_WIDTH, layoutGraph } from './layout.js';
import { NODE_ANCHOR_Y, resolveNodeSizes } from './node-size.js';
import type { NodeSize, NodeSizeMap } from './node-size.js';
import { MIN_NODE_GAP, relaxOverlaps } from './physics.js';
import { layoutSelection } from './selection-layout.js';

/**
 * The preview layout state machine.
 *
 * Pending agent proposals must never lose the operator's layout or fall back to a 4-column
 * grid. This module holds the preview-only copy of the canvas coordinates:
 *
 * - `basePositions` / `baseViewport` are the snapshot from before the preview opened, so
 *   discard restores the canvas completely.
 * - `positions` is what the canvas renders while the preview is open: real result nodes
 *   (retained + added) plus deleted ghost nodes anchored beside their old neighbours.
 * - `layoutDirty` records that the operator tidied the preview; apply then reuses those
 *   coordinates instead of running a second automatic layout.
 *
 * Pure state, no React: the shell owns one of these while a preview is active.
 */

export interface PreviewViewport {
  x: number;
  y: number;
  zoom: number;
}

export interface PreviewLayout {
  basePositions: CanvasPositions;
  baseViewport: PreviewViewport;
  positions: CanvasPositions;
  layoutDirty: boolean;
}

export interface InitPreviewLayoutInput {
  graph: GraphIR;
  mutations: readonly GraphMutation[];
  basePositions: CanvasPositions;
  baseViewport: PreviewViewport;
  nodeSizes?: ReadonlyMap<string, NodeSize>;
  measured?: NodeSizeMap;
}

export interface TidyPreviewLayoutInput {
  layout: PreviewLayout;
  graph: GraphIR;
  mutations: readonly GraphMutation[];
  /** 提供且至少选中 2 个结果节点时只整理选区；否则整理全图。 */
  selectedNodeIds?: readonly string[];
  nodeSizes?: ReadonlyMap<string, NodeSize>;
  measured?: NodeSizeMap;
}

export interface DiscardPreviewResult {
  positions: CanvasPositions;
  viewport: PreviewViewport;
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

function cloneViewport(viewport: PreviewViewport): PreviewViewport {
  return { x: viewport.x, y: viewport.y, zoom: viewport.zoom };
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

function combineSizes(
  resultSizes: ReadonlyMap<string, NodeSize>,
  ghostSizes: ReadonlyMap<string, NodeSize>,
): Map<string, NodeSize> {
  const sizes = new Map<string, NodeSize>(resultSizes);
  for (const [id, size] of ghostSizes) sizes.set(id, size);
  return sizes;
}

function collectGhostIds(
  baseGraph: GraphIR,
  resultGraph: GraphIR,
  mutations: readonly GraphMutation[],
): string[] {
  const resultIds = new Set(resultGraph.nodes.map((node) => node.id));
  const ghostIds = new Set<string>();
  for (const node of baseGraph.nodes) {
    if (!resultIds.has(node.id)) ghostIds.add(node.id);
  }
  for (const mutation of mutations) {
    if (mutation.kind === 'removeNode' && !resultIds.has(mutation.nodeId)) {
      ghostIds.add(mutation.nodeId);
    }
  }
  return [...ghostIds];
}

function pickPositions(
  positions: CanvasPositions,
  ids: Iterable<string>,
): CanvasPositions {
  const picked: CanvasPositions = {};
  for (const id of ids) {
    const point = positions[id];
    if (point !== undefined) picked[id] = { x: point.x, y: point.y };
  }
  return picked;
}

function sizeOf(
  sizes: ReadonlyMap<string, NodeSize>,
  id: string,
): NodeSize {
  return sizes.get(id) ?? { width: DEFAULT_NODE_WIDTH, height: DEFAULT_NODE_HEIGHT };
}

interface AnchorGhostsInput {
  baseGraph: GraphIR;
  basePositions: CanvasPositions;
  referencePositions: CanvasPositions;
  ghostIds: readonly string[];
  ghostSizes: ReadonlyMap<string, NodeSize>;
  referenceSizes: ReadonlyMap<string, NodeSize>;
  /** True in preview init: keep the ghost's original base coordinate when one exists. */
  preferBase: boolean;
}

/**
 * Places deleted nodes beside their old neighbours.
 *
 * In init the ghost keeps its original base coordinate; in a tidy the real result graph has
 * moved, so the ghost follows its former parent/child context instead. Ghosts never affect
 * the real result positions — the caller runs a one-way avoidance pass with only ghosts
 * movable afterwards.
 */
function anchorGhosts(input: AnchorGhostsInput): CanvasPositions {
  const {
    baseGraph,
    basePositions,
    referencePositions,
    ghostIds,
    ghostSizes,
    referenceSizes,
    preferBase,
  } = input;
  const anchored: CanvasPositions = {};
  const sequencingEdges = baseGraph.edges.filter(isSequencingEdge);
  const allEdges = baseGraph.edges;

  const referenceBBox = (): { minX: number; minY: number; maxRight: number } | null => {
    let minX = Number.POSITIVE_INFINITY;
    let minY = Number.POSITIVE_INFINITY;
    let maxRight = Number.NEGATIVE_INFINITY;
    for (const [id, point] of Object.entries(referencePositions)) {
      if (!isValidPoint(point)) continue;
      const size = sizeOf(referenceSizes, id);
      minX = Math.min(minX, point.x);
      minY = Math.min(minY, point.y);
      maxRight = Math.max(maxRight, point.x + size.width);
    }
    if (!Number.isFinite(minX)) return null;
    return { minX, minY, maxRight };
  };

  for (const id of ghostIds) {
    const basePoint = basePositions[id];
    if (preferBase && isValidPoint(basePoint)) {
      anchored[id] = { x: basePoint!.x, y: basePoint!.y };
      continue;
    }

    const ghostSize = sizeOf(ghostSizes, id);
    const incident = sequencingEdges.filter((edge) => edge.source === id || edge.target === id);
    const edges =
      incident.length > 0
        ? incident
        : allEdges.filter((edge) => edge.source === id || edge.target === id);

    const parents: Array<{ point: { x: number; y: number }; size: NodeSize }> = [];
    const children: Array<{ point: { x: number; y: number }; size: NodeSize }> = [];
    for (const edge of edges) {
      if (edge.target === id) {
        const point = referencePositions[edge.source];
        if (isValidPoint(point)) {
          parents.push({ point: point!, size: sizeOf(referenceSizes, edge.source) });
        }
      }
      if (edge.source === id) {
        const point = referencePositions[edge.target];
        if (isValidPoint(point)) {
          children.push({ point: point!, size: sizeOf(referenceSizes, edge.target) });
        }
      }
    }

    if (parents.length > 0) {
      const maxRight = Math.max(...parents.map((entry) => entry.point.x + entry.size.width));
      const anchorLine =
        parents.reduce((sum, entry) => sum + entry.point.y + NODE_ANCHOR_Y, 0) / parents.length;
      anchored[id] = { x: maxRight + MIN_NODE_GAP, y: anchorLine - NODE_ANCHOR_Y };
      continue;
    }
    if (children.length > 0) {
      const minLeft = Math.min(...children.map((entry) => entry.point.x));
      const anchorLine =
        children.reduce((sum, entry) => sum + entry.point.y + NODE_ANCHOR_Y, 0) / children.length;
      anchored[id] = {
        x: minLeft - ghostSize.width - MIN_NODE_GAP,
        y: anchorLine - NODE_ANCHOR_Y,
      };
      continue;
    }
    if (isValidPoint(basePoint)) {
      anchored[id] = { x: basePoint!.x, y: basePoint!.y };
      continue;
    }
    const bbox = referenceBBox();
    if (bbox !== null) {
      anchored[id] = { x: bbox.maxRight + MIN_NODE_GAP, y: bbox.minY };
    } else {
      anchored[id] = { x: 0, y: 0 };
    }
  }
  return anchored;
}

/**
 * Enter the preview: build the synthetic result graph with the same lenient applier the
 * dry run used, incrementally place only the added nodes, and keep deleted ghost nodes at
 * their old coordinates (or anchored beside their old neighbours when the base had none).
 */
export async function initPreviewLayout(input: InitPreviewLayoutInput): Promise<PreviewLayout> {
  const { graph, mutations, basePositions, baseViewport, nodeSizes, measured } = input;
  const resultGraph = applyMutationsLenient(graph, mutations).graph;
  const baseIds = new Set(graph.nodes.map((node) => node.id));
  const addedIds = resultGraph.nodes
    .filter((node) => !baseIds.has(node.id))
    .map((node) => node.id);
  const ghostIds = collectGhostIds(graph, resultGraph, mutations);

  const resultSizes = resolveSizes(resultGraph, nodeSizes, measured);
  const baseSizes = resolveSizes(graph, nodeSizes, measured);
  const ghostSizes = new Map<string, NodeSize>();
  for (const id of ghostIds) {
    const size = baseSizes.get(id);
    if (size !== undefined) ghostSizes.set(id, size);
  }

  const laid = await layoutIncremental({
    graph: resultGraph,
    basePositions,
    addedNodeIds: addedIds,
    nodeSizes: resultSizes,
  });

  const baseSnapshot = clonePositions(basePositions);
  const viewportSnapshot = cloneViewport(baseViewport);

  if (addedIds.length === 0) {
    let positions = clonePositions(laid);
    const referencePositions = pickPositions(
      positions,
      resultGraph.nodes.map((node) => node.id),
    );
    const missingGhosts = ghostIds.filter((id) => !isValidPoint(positions[id]));
    if (missingGhosts.length > 0) {
      Object.assign(
        positions,
        anchorGhosts({
          baseGraph: graph,
          basePositions,
          referencePositions,
          ghostIds: missingGhosts,
          ghostSizes,
          referenceSizes: resultSizes,
          preferBase: true,
        }),
      );
      const missingSet = new Set(missingGhosts);
      const fixedPositions: CanvasPositions = {};
      for (const [id, point] of Object.entries(positions)) {
        if (!missingSet.has(id)) fixedPositions[id] = { x: point.x, y: point.y };
      }
      positions = resolveAddedOverlaps(
        missingGhosts,
        fixedPositions,
        positions,
        combineSizes(resultSizes, ghostSizes),
      );
    }
    return {
      basePositions: baseSnapshot,
      baseViewport: viewportSnapshot,
      positions,
      layoutDirty: false,
    };
  }

  const referencePositions = pickPositions(
    laid,
    resultGraph.nodes.map((node) => node.id),
  );
  const ghostPositions = anchorGhosts({
    baseGraph: graph,
    basePositions,
    referencePositions,
    ghostIds,
    ghostSizes,
    referenceSizes: resultSizes,
    preferBase: true,
  });
  const positions: CanvasPositions = { ...referencePositions, ...ghostPositions };
  const missingGhostIds = ghostIds.filter((id) => !isValidPoint(basePositions[id]));
  const movableIds = [...addedIds, ...missingGhostIds];
  const movableSet = new Set(movableIds);
  const fixedPositions: CanvasPositions = {};
  for (const [id, point] of Object.entries(positions)) {
    if (!movableSet.has(id)) fixedPositions[id] = { x: point.x, y: point.y };
  }
  const allSizes = combineSizes(resultSizes, ghostSizes);
  const avoided = resolveAddedOverlaps(movableIds, fixedPositions, positions, allSizes);

  return {
    basePositions: baseSnapshot,
    baseViewport: viewportSnapshot,
    positions: avoided,
    layoutDirty: false,
  };
}

/**
 * Tidy inside the preview without touching the server or the undo history.
 *
 * Full tidy first lays out the *real result graph* (retained + added, ghosts excluded) so
 * applying the proposal leaves no hole where a deleted card used to be. Ghosts are then
 * anchored beside their old neighbours and moved only on their own (one-way avoidance) so
 * they stay visible without pushing the real result cards around.
 *
 * Selection tidy reuses the same selection rules as the canvas: only the selected result
 * nodes move; unselected result nodes and ghosts stay fixed and are avoided.
 */
export async function tidyPreviewLayout(input: TidyPreviewLayoutInput): Promise<PreviewLayout> {
  const { layout, graph, mutations, selectedNodeIds, nodeSizes, measured } = input;
  const resultGraph = applyMutationsLenient(graph, mutations).graph;
  const ghostIds = collectGhostIds(graph, resultGraph, mutations);

  const resultSizes = resolveSizes(resultGraph, nodeSizes, measured);
  const baseSizes = resolveSizes(graph, nodeSizes, measured);
  const ghostSizes = new Map<string, NodeSize>();
  for (const id of ghostIds) {
    const size = baseSizes.get(id);
    if (size !== undefined) ghostSizes.set(id, size);
  }
  const allSizes = combineSizes(resultSizes, ghostSizes);

  const resultIds = new Set(resultGraph.nodes.map((node) => node.id));
  const selected = [
    ...new Set((selectedNodeIds ?? []).filter((id) => resultIds.has(id))),
  ];
  if (selected.length >= 2) {
    const positions = await layoutSelection({
      graph: resultGraph,
      selectedNodeIds: selected,
      positions: layout.positions,
      nodeSizes: allSizes,
    });
    return { ...layout, positions, layoutDirty: true };
  }

  const realLaid = relaxOverlaps(
    await layoutGraph(resultGraph, { nodeSizes: resultSizes }),
    { nodeSizes: resultSizes },
  );
  const ghostPositions = anchorGhosts({
    baseGraph: graph,
    basePositions: layout.basePositions,
    referencePositions: realLaid,
    ghostIds,
    ghostSizes,
    referenceSizes: resultSizes,
    preferBase: false,
  });
  const positions: CanvasPositions = { ...realLaid, ...ghostPositions };
  const fixedPositions = pickPositions(realLaid, resultIds);
  const avoided = resolveAddedOverlaps(ghostIds, fixedPositions, positions, allSizes);
  return { ...layout, positions: avoided, layoutDirty: true };
}

/**
 * Coordinates to persist on apply.
 *
 * When the operator tidied inside the preview, apply reuses exactly that layout; otherwise
 * `null` tells the caller to run its normal incremental/no-op decision.
 */
export function positionsForApply(
  layout: PreviewLayout,
  keepIds?: ReadonlySet<string>,
): CanvasPositions | null {
  if (!layout.layoutDirty) return null;
  if (keepIds === undefined) return clonePositions(layout.positions);
  // Only persist ids the result graph still contains; a preview layout also carries ghost
  // entries for deleted nodes, which must not be written back to the draft (Tester P2).
  const kept: CanvasPositions = {};
  for (const [id, point] of Object.entries(layout.positions)) {
    if (keepIds.has(id)) kept[id] = { x: point.x, y: point.y };
  }
  return kept;
}

/** Coordinates and viewport to restore on discard — the complete pre-preview snapshot. */
export function discardPositions(layout: PreviewLayout): DiscardPreviewResult {
  return {
    positions: clonePositions(layout.basePositions),
    viewport: cloneViewport(layout.baseViewport),
  };
}
