import ELK from 'elkjs/lib/elk.bundled.js';
import { isSequencingEdge } from '@secondloop/core';
import type { CanvasPositions, GraphIR } from '@secondloop/core';
import { NODE_ANCHOR_Y } from './node-size.js';
import type { NodeSize } from './node-size.js';

/**
 * Automatic layout for the canvas.
 *
 * Only sequencing edges (`data`, `prune`) reach ELK. A `branch` edge joins a fork to
 * its candidates — same layer by definition — and a `loop` edge is a back-edge, so
 * feeding either one to the layered algorithm inverts the layering it should produce.
 *
 * Every node is handed its *own* box. A single width and height for the whole graph was
 * the bug behind the cards piling up: a 276×320 image card and a 232×68 step card were
 * both given 260×160, so ELK reserved less vertical room than the tall card drew into.
 */

const elk = new ELK();

/**
 * The fallback box for a node nobody measured and nobody could estimate.
 *
 * Kept as the last resort rather than as the layout's size: `nodeSizes` overrides it per
 * node, and both card kinds declare their real size in `node-size`.
 */
export const DEFAULT_NODE_WIDTH = 260;
export const DEFAULT_NODE_HEIGHT = 160;

/** Room between two cards in the same column, matching `MIN_NODE_GAP` in the relaxation pass. */
const NODE_SPACING = 48;

/** Room between columns: one card plus a readable gutter, so an edge has somewhere to run. */
const LAYER_SPACING = 140;
export interface LayoutGraphOptions {
  /** One box for every node, when the caller has nothing per-node to say. */
  nodeWidth?: number;
  nodeHeight?: number;
  /** Per-node boxes: the measured size where there is one, the estimate otherwise. */
  nodeSizes?: ReadonlyMap<string, NodeSize>;
  direction?: 'RIGHT' | 'DOWN';
}

export async function layoutGraph(
  graph: GraphIR,
  options: LayoutGraphOptions = {},
): Promise<CanvasPositions> {
  const width = options.nodeWidth ?? DEFAULT_NODE_WIDTH;
  const height = options.nodeHeight ?? DEFAULT_NODE_HEIGHT;

  const sizeOf = (nodeId: string): NodeSize => {
    const size = options.nodeSizes?.get(nodeId);
    return size === undefined ? { width, height } : size;
  };

  const layout = await elk.layout({
    id: graph.graphId,
    layoutOptions: {
      'elk.algorithm': 'layered',
      'elk.direction': options.direction ?? 'RIGHT',
      'elk.spacing.nodeNode': String(NODE_SPACING),
      /**
       * The layered algorithm derives the spacing *within* a layer from its base value, not
       * from `spacing.nodeNode`: with only the latter set, ELK kept its own 20px default and
       * cards in one column came out 20px apart while the canvas promised 48. Setting both
       * is what makes the ELK result clear the same gap the relaxation pass enforces.
       */
      'elk.layered.spacing.baseValue': String(NODE_SPACING),
      'elk.layered.spacing.nodeNodeBetweenLayers': String(LAYER_SPACING),
      'elk.layered.nodePlacement.strategy': 'BRANDES_KOEPF',
      'elk.padding': '[top=0,left=0,bottom=0,right=0]',
    },
    children: graph.nodes.map((node) => {
      const size = sizeOf(node.id);
      return { id: node.id, width: size.width, height: size.height };
    }),
    edges: graph.edges
      .filter(isSequencingEdge)
      .map((edge) => ({ id: edge.id, sources: [edge.source], targets: [edge.target] })),
  });

  const positions: CanvasPositions = {};
  for (const child of layout.children ?? []) {
    const { x, y } = child;
    if (x === undefined || y === undefined) {
      throw new Error(`ELK returned no position for node "${child.id}"`);
    }
    positions[child.id] = { x, y };
  }
  if ((options.direction ?? 'RIGHT') !== 'RIGHT') return positions;
  return alignToAnchorRows(positions, graph.nodes.map((node) => node.id), sizeOf);
}

/** Two boxes are close enough to collide when their x spans come within the node gap. */
function overlapsHorizontally(
  first: { x: number; y: number; width: number; height: number },
  second: { x: number; y: number; width: number; height: number },
): boolean {
  const firstCenter = first.x + first.width / 2;
  const secondCenter = second.x + second.width / 2;
  return (
    Math.abs(firstCenter - secondCenter) <
    (first.width + second.width) / 2 + NODE_SPACING - RELAX_EPSILON
  );
}

const RELAX_EPSILON = 0.5;
/** ELK centres every card in a row on the same axis; anything closer than this is one row. */
const ROW_EPSILON = 0.5;
const MAX_ALIGN_PASSES = 64;

interface AlignedBox {
  id: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

interface AlignedRow {
  /** Shared top edge of every card in the row. */
  top: number;
  /** Tallest card in the row, so the row's bottom clears all of them. */
  height: number;
  boxes: AlignedBox[];
}

function rowBottom(row: AlignedRow): number {
  return row.top + row.height;
}

function rowsOverlapHorizontally(first: AlignedRow, second: AlignedRow): boolean {
  for (const upper of first.boxes) {
    for (const lower of second.boxes) {
      if (overlapsHorizontally(upper, lower)) return true;
    }
  }
  return false;
}

/**
 * Re-seats ELK's centre-aligned rows on the cards' fixed handle line.
 *
 * ELK centres every node in a row on a shared horizontal axis, which is what made the
 * handles line up while they were vertically centred (`top: 50%`). Now that handles sit at a
 * fixed {@link NODE_ANCHOR_Y} from the top, that shared axis must move to `y + ANCHOR_Y`:
 * a chain of mixed-height cards gets flush top edges and a perfectly horizontal line, while
 * the x positions ELK computed are left untouched.
 *
 * Moving cards up by half their own height can pull vertically stacked rows closer together.
 * Separation therefore moves a whole ELK row (every card that shared a centre axis) together:
 * a pair of horizontally overlapping rows is pushed apart by the taller row's real bottom, so
 * parallel lanes keep every node in the lane on one top edge and a lane line never breaks.
 */
function alignToAnchorRows(
  positions: CanvasPositions,
  nodeIds: readonly string[],
  sizeOf: (nodeId: string) => NodeSize,
): CanvasPositions {
  const entries: Array<{ box: AlignedBox; centerY: number }> = [];
  for (const id of nodeIds) {
    const point = positions[id];
    if (point === undefined) continue;
    const size = sizeOf(id);
    const centerY = point.y + size.height / 2;
    entries.push({
      box: {
        id,
        x: point.x,
        y: centerY - NODE_ANCHOR_Y,
        width: size.width,
        height: size.height,
      },
      centerY,
    });
  }
  entries.sort(
    (first, second) =>
      first.centerY - second.centerY ||
      first.box.x - second.box.x ||
      (first.box.id < second.box.id ? -1 : first.box.id > second.box.id ? 1 : 0),
  );

  const rows: AlignedRow[] = [];
  for (const entry of entries) {
    const last = rows[rows.length - 1];
    if (last !== undefined && Math.abs(entry.centerY - (last.top + NODE_ANCHOR_Y)) <= ROW_EPSILON) {
      last.top = last.top;
      entry.box.y = last.top;
      last.boxes.push(entry.box);
      last.height = Math.max(last.height, entry.box.height);
    } else {
      const top = entry.centerY - NODE_ANCHOR_Y;
      entry.box.y = top;
      rows.push({ top, height: entry.box.height, boxes: [entry.box] });
    }
  }

  const byTop = (first: AlignedRow, second: AlignedRow): number =>
    first.top - second.top ||
    first.boxes[0]!.x - second.boxes[0]!.x ||
    (first.boxes[0]!.id < second.boxes[0]!.id ? -1 : 1);

  for (let pass = 0; pass < MAX_ALIGN_PASSES; pass += 1) {
    rows.sort(byTop);
    let moved = false;
    for (let upperIndex = 0; upperIndex < rows.length; upperIndex += 1) {
      const upper = rows[upperIndex]!;
      for (let lowerIndex = upperIndex + 1; lowerIndex < rows.length; lowerIndex += 1) {
        const lower = rows[lowerIndex]!;
        if (!rowsOverlapHorizontally(upper, lower)) continue;
        const neededTop = rowBottom(upper) + NODE_SPACING;
        if (lower.top < neededTop - RELAX_EPSILON) {
          lower.top = neededTop;
          for (const box of lower.boxes) box.y = neededTop;
          moved = true;
        }
      }
    }
    if (!moved) break;
  }

  const aligned: CanvasPositions = {};
  for (const row of rows) {
    for (const box of row.boxes) aligned[box.id] = { x: box.x, y: box.y };
  }
  return aligned;
}
