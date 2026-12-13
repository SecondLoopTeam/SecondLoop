import ELK from 'elkjs/lib/elk.bundled.js';
import { isSequencingEdge } from '@secondloop/core';
import type { CanvasPositions, GraphIR } from '@secondloop/core';
import type { NodeSize } from './node-size.js';

/**
 * Automatic layout for the canvas.
 *
 * Only sequencing edges (`data`, `prune`) reach ELK. A `branch` edge joins a fork to
 * its candidates — same layer by definition — and a `loop` edge is a back-edge, so
 * feeding either one to the layered algorithm inverts the layering it should produce.
 *
 * Every node is handed its *own* box. A single width and height for the whole graph was
 * the bug behind the cards piling up: a 276×320 image card and a 256×112 step card were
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
  return positions;
}
