import ELK from 'elkjs/lib/elk.bundled.js';
import { isSequencingEdge } from '@secondloop/core';
import type { CanvasPositions, GraphIR } from '@secondloop/core';

/**
 * Automatic layout for the canvas.
 *
 * Only sequencing edges (`data`, `prune`) reach ELK. A `branch` edge joins a fork to
 * its candidates — same layer by definition — and a `loop` edge is a back-edge, so
 * feeding either one to the layered algorithm inverts the layering it should produce.
 */

const elk = new ELK();

export const DEFAULT_NODE_WIDTH = 260;
export const DEFAULT_NODE_HEIGHT = 160;

export interface LayoutGraphOptions {
  nodeWidth?: number;
  nodeHeight?: number;
  direction?: 'RIGHT' | 'DOWN';
}

export async function layoutGraph(
  graph: GraphIR,
  options: LayoutGraphOptions = {},
): Promise<CanvasPositions> {
  const width = options.nodeWidth ?? DEFAULT_NODE_WIDTH;
  const height = options.nodeHeight ?? DEFAULT_NODE_HEIGHT;

  const layout = await elk.layout({
    id: graph.graphId,
    layoutOptions: {
      'elk.algorithm': 'layered',
      'elk.direction': options.direction ?? 'RIGHT',
      'elk.spacing.nodeNode': '48',
      'elk.layered.spacing.nodeNodeBetweenLayers': '140',
      'elk.layered.nodePlacement.strategy': 'BRANDES_KOEPF',
      'elk.padding': '[top=0,left=0,bottom=0,right=0]',
    },
    children: graph.nodes.map((node) => ({ id: node.id, width, height })),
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
