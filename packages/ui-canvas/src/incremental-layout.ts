import { isSequencingEdge } from '@secondloop/core';
import type { CanvasPositions, GraphIR } from '@secondloop/core';
import { DEFAULT_NODE_HEIGHT, DEFAULT_NODE_WIDTH, layoutGraph } from './layout.js';
import { NODE_ANCHOR_Y, resolveNodeSizes } from './node-size.js';
import type { NodeSize, NodeSizeMap } from './node-size.js';
import { MIN_NODE_GAP, relaxOverlaps } from './physics.js';

/**
 * Incremental layout for Agent batches that add nodes to an existing canvas.
 *
 * The full layout (`layoutGraph` + `relaxOverlaps`) rearranges the whole graph, which is
 * exactly what we must not do when the operator has already arranged five cards by hand.
 * This module keeps every unchanged node's coordinates bit-for-bit and only seats the new
 * nodes next to the fixed parent/child context they were wired into. Only when there is no
 * usable existing layout at all does it fall back to the full graph layout.
 */

const EPSILON = 0.01;
/** Horizontal gap between a fixed neighbour and the added node anchored beside it. */
const ANCHOR_GAP = MIN_NODE_GAP;
const MAX_AVOIDANCE_ROUNDS = 40;

export interface IncrementalLayoutInput {
  graph: GraphIR;
  basePositions: CanvasPositions;
  addedNodeIds: readonly string[];
  /** Pre-resolved per-node boxes. Overrides `measured` when both are supplied. */
  nodeSizes?: ReadonlyMap<string, NodeSize>;
  /** React Flow measurements, resolved through `resolveNodeSizes` for nodes without an entry in `nodeSizes`. */
  measured?: NodeSizeMap;
}

interface Box {
  id: string;
  x: number;
  y: number;
  width: number;
  height: number;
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
  if (measured !== undefined) {
    for (const [id, size] of resolveNodeSizes(graph.nodes, measured)) {
      sizes.set(id, size);
    }
  }
  if (nodeSizes !== undefined) {
    for (const [id, size] of nodeSizes) sizes.set(id, size);
  }
  return sizes;
}

function boxOf(id: string, point: { x: number; y: number }, size: NodeSize | undefined): Box {
  return {
    id,
    x: point.x,
    y: point.y,
    width: size?.width ?? DEFAULT_NODE_WIDTH,
    height: size?.height ?? DEFAULT_NODE_HEIGHT,
  };
}

function horizontalClearance(a: Box, b: Box): number {
  return Math.max(b.x - (a.x + a.width), a.x - (b.x + b.width));
}

function verticalClearance(a: Box, b: Box): number {
  return Math.max(b.y - (a.y + a.height), a.y - (b.y + b.height));
}

/** True while the two boxes are closer than the minimum gap on both axes. */
function boxesCollide(a: Box, b: Box): boolean {
  return (
    horizontalClearance(a, b) < MIN_NODE_GAP - EPSILON &&
    verticalClearance(a, b) < MIN_NODE_GAP - EPSILON
  );
}

/**
 * One-way avoidance: only `movableIds` may move.
 *
 * `relaxOverlaps` splits every collision between both cards, which is right after a full
 * layout but wrong here — an added node must never shove a hand-placed existing card.
 * Fixed nodes are copied through byte-for-byte and every move is chosen from the movable
 * card's own box, preferring right / down over pushing up.
 */
export function resolveAddedOverlaps(
  movableIds: readonly string[],
  fixedPositions: CanvasPositions,
  positions: CanvasPositions,
  nodeSizes?: ReadonlyMap<string, NodeSize>,
): CanvasPositions {
  const movableSet = new Set(movableIds.filter((id) => positions[id] !== undefined));
  const movableBoxes: Box[] = [];
  for (const id of movableSet) {
    const point = positions[id]!;
    movableBoxes.push(boxOf(id, point, nodeSizes?.get(id)));
  }
  // Deterministic reading order: the result must not depend on map insertion order.
  movableBoxes.sort(
    (a, b) =>
      a.y - b.y ||
      a.x - b.x ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );

  const fixedBoxes: Box[] = [];
  const fixedIds = new Set<string>();
  for (const [id, point] of Object.entries(fixedPositions)) {
    if (movableSet.has(id)) continue;
    fixedIds.add(id);
    fixedBoxes.push(boxOf(id, point, nodeSizes?.get(id)));
  }
  for (const [id, point] of Object.entries(positions)) {
    if (movableSet.has(id) || fixedIds.has(id)) continue;
    fixedIds.add(id);
    fixedBoxes.push(boxOf(id, point, nodeSizes?.get(id)));
  }
  fixedBoxes.sort(
    (a, b) =>
      a.y - b.y ||
      a.x - b.x ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );

  const movableById = new Map(movableBoxes.map((box) => [box.id, box]));

  for (let round = 0; round < MAX_AVOIDANCE_ROUNDS; round += 1) {
    let moved = false;
    for (const node of movableBoxes) {
      for (const obstacle of fixedBoxes) {
        if (!boxesCollide(node, obstacle)) continue;
        if (separateMovableFrom(node, obstacle, fixedBoxes)) moved = true;
      }
      for (const other of movableBoxes) {
        if (other === node) continue;
        if (!boxesCollide(node, other)) continue;
        if (separateMovableFrom(node, other, fixedBoxes)) moved = true;
      }
    }
    if (!moved) break;
  }

  const resolved = clonePositions(positions);
  for (const [id, point] of Object.entries(fixedPositions)) {
    if (movableSet.has(id)) continue;
    resolved[id] = { x: point.x, y: point.y };
  }
  for (const node of movableBoxes) {
    const placed = movableById.get(node.id);
    if (placed !== undefined) resolved[node.id] = { x: placed.x, y: placed.y };
  }
  return resolved;
}

/**
 * Moves one movable card clear of one obstacle, choosing the smallest of the right / down /
 * up escapes (right, down, up on a tie). Pushing up is skipped when it would land inside a
 * fixed card, which keeps the pass from trading one overlap for another.
 */
function separateMovableFrom(node: Box, obstacle: Box, fixedBoxes: readonly Box[]): boolean {
  const rightShift = obstacle.x + obstacle.width + MIN_NODE_GAP - node.x;
  const downShift = obstacle.y + obstacle.height + MIN_NODE_GAP - node.y;
  const upShift = node.y - (obstacle.y - MIN_NODE_GAP - node.height);

  const candidates: Array<{ axis: 'x' | 'y'; delta: number; rank: number }> = [];
  if (rightShift > EPSILON) candidates.push({ axis: 'x', delta: rightShift, rank: 0 });
  if (downShift > EPSILON) candidates.push({ axis: 'y', delta: downShift, rank: 1 });
  if (upShift > EPSILON) candidates.push({ axis: 'y', delta: -upShift, rank: 2 });
  candidates.sort((a, b) => Math.abs(a.delta) - Math.abs(b.delta) || a.rank - b.rank);
  if (candidates.length === 0) return false;

  for (const candidate of candidates) {
    const next: Box = {
      ...node,
      x: candidate.axis === 'x' ? node.x + candidate.delta : node.x,
      y: candidate.axis === 'y' ? node.y + candidate.delta : node.y,
    };
    if (
      candidate.rank === 2 &&
      fixedBoxes.some((fixed) => boxesCollide(next, fixed))
    ) {
      continue;
    }
    node.x = next.x;
    node.y = next.y;
    return true;
  }
  return false;
}

/**
 * Whether the incremental input has to fall back to a full graph layout.
 *
 * The fallback is only for a canvas with no usable existing layout at all (a brand-new AI
 * workflow or an import with no coordinates). Any valid unchanged node is enough to anchor
 * the incremental path.
 */
export function shouldFullLayout(
  graph: GraphIR,
  basePositions: CanvasPositions,
  addedNodeIds: readonly string[],
): boolean {
  if (addedNodeIds.length === 0) return false;
  const addedSet = new Set(addedNodeIds);
  return !graph.nodes.some(
    (node) => !addedSet.has(node.id) && isValidPoint(basePositions[node.id]),
  );
}

/**
 * Lay out only the added nodes against the fixed existing canvas.
 *
 * - No added nodes: `basePositions` comes back as a copy, so attribute edits, deletions and
 *   edge reconnects never disturb a hand-placed layout.
 * - No usable existing coordinates: full `layoutGraph` + `relaxOverlaps` fallback.
 * - Otherwise: unchanged nodes are immovable obstacles; each added node is anchored on the
 *   `NODE_ANCHOR_Y` line of its fixed parent/child context, internal chains flow left to
 *   right, siblings stack downward, isolated additions sit to the right of the current
 *   bounding box, and a final one-way avoidance pass clears any residual overlap.
 */
export async function layoutIncremental(input: IncrementalLayoutInput): Promise<CanvasPositions> {
  const { graph, basePositions, addedNodeIds, nodeSizes, measured } = input;
  if (addedNodeIds.length === 0) return clonePositions(basePositions);

  const sizes = resolveSizes(graph, nodeSizes, measured);
  const sizeOf = (id: string): NodeSize | undefined => sizes.get(id);
  const nodeIds = new Set(graph.nodes.map((node) => node.id));
  const addedSet = new Set(addedNodeIds.filter((id) => nodeIds.has(id)));

  if (shouldFullLayout(graph, basePositions, [...addedSet])) {
    const laid = await layoutGraph(graph, { nodeSizes: sizes });
    return relaxOverlaps(laid, { nodeSizes: sizes });
  }

  const fixedBoxes = new Map<string, Box>();
  const movableIds: string[] = [];
  for (const node of graph.nodes) {
    const point = basePositions[node.id];
    if (!addedSet.has(node.id) && isValidPoint(point)) {
      fixedBoxes.set(node.id, boxOf(node.id, point!, sizeOf(node.id)));
    } else {
      movableIds.push(node.id);
    }
  }
  const movableSet = new Set(movableIds);
  const placedBoxes = new Map<string, Box>();

  const sequencingEdges = graph.edges.filter(
    (edge) =>
      isSequencingEdge(edge) && nodeIds.has(edge.source) && nodeIds.has(edge.target),
  );
  const incoming = new Map<string, typeof sequencingEdges>();
  const outgoing = new Map<string, typeof sequencingEdges>();
  for (const edge of sequencingEdges) {
    const inList = incoming.get(edge.target) ?? [];
    inList.push(edge);
    incoming.set(edge.target, inList);
    const outList = outgoing.get(edge.source) ?? [];
    outList.push(edge);
    outgoing.set(edge.source, outList);
  }

  // Kahn over the added subgraph keeps chains/branches upstream-first; any cycle falls back
  // to graph order and is placed from the bbox below.
  const order = topoOrder(movableIds, sequencingEdges, graph.nodes.map((node) => node.id));
  const remaining = new Set(order);
  const allObstacles = (): Box[] => [...fixedBoxes.values(), ...placedBoxes.values()];

  const placeAnchored = (id: string): boolean => {
    const size = sizeOf(id);
    const width = size?.width ?? DEFAULT_NODE_WIDTH;
    const height = size?.height ?? DEFAULT_NODE_HEIGHT;
    const inEdges = incoming.get(id) ?? [];
    const outEdges = outgoing.get(id) ?? [];
    const parentBoxes: Box[] = [];
    for (const edge of inEdges) {
      const box = fixedBoxes.get(edge.source) ?? placedBoxes.get(edge.source);
      if (box !== undefined) parentBoxes.push(box);
    }
    const fixedChildren: Box[] = [];
    for (const edge of outEdges) {
      const box = fixedBoxes.get(edge.target);
      if (box !== undefined) fixedChildren.push(box);
    }
    const placedChildren: Box[] = [];
    for (const edge of outEdges) {
      const box = placedBoxes.get(edge.target);
      if (box !== undefined) placedChildren.push(box);
    }

    let x: number;
    let y: number;
    if (parentBoxes.length > 0) {
      const parentRight = Math.max(...parentBoxes.map((box) => box.x + box.width));
      x = parentRight + ANCHOR_GAP;
      if (fixedChildren.length > 0) {
        const minChildLeft = Math.min(...fixedChildren.map((box) => box.x));
        const maxAllowed = minChildLeft - ANCHOR_GAP - width;
        if (x > maxAllowed) {
          // No room between the fixed parent and child: move to the right of the child.
          const maxChildRight = Math.max(...fixedChildren.map((box) => box.x + box.width));
          x = maxChildRight + ANCHOR_GAP;
        }
      }
      y = mean(parentBoxes.map((box) => box.y + NODE_ANCHOR_Y)) - NODE_ANCHOR_Y;
    } else if (fixedChildren.length > 0) {
      x = Math.min(...fixedChildren.map((box) => box.x)) - ANCHOR_GAP - width;
      y = mean(fixedChildren.map((box) => box.y + NODE_ANCHOR_Y)) - NODE_ANCHOR_Y;
    } else if (placedChildren.length > 0) {
      x = Math.min(...placedChildren.map((box) => box.x)) - ANCHOR_GAP - width;
      y = mean(placedChildren.map((box) => box.y + NODE_ANCHOR_Y)) - NODE_ANCHOR_Y;
    } else {
      return false;
    }

    const box: Box = { id, x, y, width, height };
    box.y = seatWithoutOverlap(box, allObstacles());
    placedBoxes.set(id, box);
    return true;
  };

  let progressed = true;
  while (remaining.size > 0 && progressed) {
    progressed = false;
    for (const id of order) {
      if (!remaining.has(id)) continue;
      if (placeAnchored(id)) {
        remaining.delete(id);
        progressed = true;
      }
    }
  }

  // Whatever is left is an isolated node or a detached cycle: seat it to the right of the
  // current bbox and let the same vertical seating stack multiple additions downward.
  let isolatedColumnX: number | undefined;
  let isolatedTopY = 0;
  for (const id of order) {
    if (!remaining.has(id)) continue;
    if (placeAnchored(id)) {
      remaining.delete(id);
      continue;
    }
    const size = sizeOf(id);
    const width = size?.width ?? DEFAULT_NODE_WIDTH;
    const height = size?.height ?? DEFAULT_NODE_HEIGHT;
    if (isolatedColumnX === undefined) {
      const boxes = allObstacles();
      if (boxes.length === 0) {
        isolatedColumnX = 0;
        isolatedTopY = 0;
      } else {
        isolatedColumnX = Math.max(...boxes.map((box) => box.x + box.width)) + ANCHOR_GAP;
        isolatedTopY = Math.min(...boxes.map((box) => box.y));
      }
    }
    const box: Box = { id, x: isolatedColumnX, y: isolatedTopY, width, height };
    box.y = seatWithoutOverlap(box, allObstacles());
    placedBoxes.set(id, box);
    remaining.delete(id);
  }

  const fixedPositions: CanvasPositions = {};
  const positions: CanvasPositions = {};
  for (const [id, box] of fixedBoxes) {
    fixedPositions[id] = { x: box.x, y: box.y };
    positions[id] = { x: box.x, y: box.y };
  }
  for (const [id, box] of placedBoxes) {
    positions[id] = { x: box.x, y: box.y };
  }
  return resolveAddedOverlaps(movableIds, fixedPositions, positions, sizes);
}

function topoOrder(
  movableIds: readonly string[],
  sequencingEdges: ReadonlyArray<{ source: string; target: string }>,
  graphOrder: readonly string[],
): string[] {
  const movableSet = new Set(movableIds);
  const indegree = new Map<string, number>();
  const next = new Map<string, string[]>();
  for (const id of movableIds) indegree.set(id, 0);
  for (const edge of sequencingEdges) {
    if (!movableSet.has(edge.source) || !movableSet.has(edge.target)) continue;
    indegree.set(edge.target, (indegree.get(edge.target) ?? 0) + 1);
    const list = next.get(edge.source) ?? [];
    list.push(edge.target);
    next.set(edge.source, list);
  }
  const rank = new Map(graphOrder.map((id, index) => [id, index]));
  const ready = movableIds
    .filter((id) => (indegree.get(id) ?? 0) === 0)
    .sort((a, b) => (rank.get(a) ?? 0) - (rank.get(b) ?? 0));
  const ordered: string[] = [];
  while (ready.length > 0) {
    const id = ready.shift()!;
    ordered.push(id);
    for (const target of next.get(id) ?? []) {
      const degree = (indegree.get(target) ?? 0) - 1;
      indegree.set(target, degree);
      if (degree === 0) {
        ready.push(target);
        ready.sort((a, b) => (rank.get(a) ?? 0) - (rank.get(b) ?? 0));
      }
    }
  }
  if (ordered.length < movableIds.length) {
    for (const id of movableIds) {
      if (!ordered.includes(id)) ordered.push(id);
    }
  }
  return ordered;
}

function mean(values: readonly number[]): number {
  if (values.length === 0) return 0;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

/**
 * Slides a card downward until it clears every obstacle that shares its column. Pushing
 * downward is what turns siblings anchored on the same parent row into stacked rows
 * instead of overlapping cards.
 */
function seatWithoutOverlap(box: Box, obstacles: readonly Box[]): number {
  let y = box.y;
  for (let pass = 0; pass < 200; pass += 1) {
    let bumped = false;
    for (const obstacle of obstacles) {
      if (obstacle.id === box.id) continue;
      const candidate: Box = { ...box, y };
      if (!boxesCollide(candidate, obstacle)) continue;
      y = obstacle.y + obstacle.height + MIN_NODE_GAP;
      bumped = true;
    }
    if (!bumped) break;
  }
  return y;
}

