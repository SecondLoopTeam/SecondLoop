import type { Edge, Node } from '@xyflow/react';
import type { CSSProperties } from 'react';
import type {
  CanvasPositions,
  EdgeKind,
  ExecutionTier,
  GraphEdge,
  GraphIR,
} from '@secondloop/core';

/**
 * `GraphIR` is the orchestration contract; React Flow wants its own node and edge
 * shapes. This module is the only place the two meet, so the canvas never invents
 * graph semantics of its own: every visual difference below is one `EdgeKind`.
 */

export const ARTIFACT_NODE_TYPE = 'artifact';

export type FlowNodeData = {
  skillId: string;
  skillVersion: string;
  executionTier: ExecutionTier;
  checkpointAfter: boolean;
  /** Entry nodes are where a run may start, so the canvas makes them findable. */
  entry: boolean;
};

export type FlowNode = Node<FlowNodeData, typeof ARTIFACT_NODE_TYPE>;

export type FlowEdgeData = {
  kind: EdgeKind;
  inputSlot: string;
  condition?: string;
};

export type FlowEdge = Edge<FlowEdgeData>;

/** A node with no stored position lands on a deterministic grid, never stacked at 0,0. */
const FALLBACK_COLUMNS = 4;
const FALLBACK_COLUMN_WIDTH = 320;
const FALLBACK_ROW_HEIGHT = 200;

const EDGE_STROKE: Record<EdgeKind, string> = {
  data: '#475569',
  branch: '#b45309',
  loop: '#6d28d9',
  prune: '#94a3b8',
};

function fallbackPosition(index: number): { x: number; y: number } {
  return {
    x: (index % FALLBACK_COLUMNS) * FALLBACK_COLUMN_WIDTH,
    y: Math.floor(index / FALLBACK_COLUMNS) * FALLBACK_ROW_HEIGHT,
  };
}

function edgePresentation(edge: GraphEdge): Partial<FlowEdge> {
  const stroke = EDGE_STROKE[edge.kind];
  const style: CSSProperties = { stroke, strokeWidth: 1.5 };
  const arrow = { type: 'arrowclosed' as const, color: stroke, width: 18, height: 18 };

  switch (edge.kind) {
    case 'data':
      return { style, markerEnd: arrow };

    case 'branch':
      // Fork point to one candidate. Dashed and labelled so parallel alternatives
      // read as siblings a human picks between, not as a sequence.
      style.strokeDasharray = '7 4';
      return {
        style,
        markerEnd: arrow,
        label: edge.condition ?? edge.inputSlot,
        labelShowBg: true,
        labelStyle: { fill: stroke, fontSize: 11, fontWeight: 600 },
        labelBgStyle: { fill: '#ffffff', fillOpacity: 0.85 },
      };

    case 'loop':
      // A bounded back-edge carries data backwards, so the arrowhead sits at its source.
      style.strokeDasharray = '3 5';
      return {
        style,
        markerStart: arrow,
        label: edge.maxIterations === undefined ? 'loop' : `loop <= ${edge.maxIterations}`,
        labelShowBg: true,
        labelStyle: { fill: stroke, fontSize: 11 },
        labelBgStyle: { fill: '#ffffff', fillOpacity: 0.85 },
      };

    case 'prune':
      // Conditional subtree: greyed out until a `branch_select` decision makes it real.
      style.strokeDasharray = '4 4';
      style.opacity = 0.55;
      return {
        style,
        markerEnd: arrow,
        label: edge.condition ?? 'prune',
        labelShowBg: true,
        labelStyle: { fill: stroke, fontSize: 11 },
        labelBgStyle: { fill: '#ffffff', fillOpacity: 0.85 },
      };
  }
}

export function graphToFlow(
  graph: GraphIR,
  positions: CanvasPositions,
): { nodes: FlowNode[]; edges: FlowEdge[] } {
  const entryNodes = new Set(graph.entryNodeIds);

  const nodes = graph.nodes.map((node, index) => {
    const position = positions[node.id] ?? fallbackPosition(index);
    const data: FlowNodeData = {
      skillId: node.skillId,
      skillVersion: node.skillVersion,
      executionTier: node.executionTier,
      checkpointAfter: node.checkpointAfter === true,
      entry: entryNodes.has(node.id),
    };
    return {
      id: node.id,
      type: ARTIFACT_NODE_TYPE,
      position,
      data,
    } satisfies FlowNode;
  });

  const edges = graph.edges.map((edge) => {
    const data: FlowEdgeData = {
      kind: edge.kind,
      inputSlot: edge.inputSlot,
      ...(edge.condition === undefined ? {} : { condition: edge.condition }),
    };
    return {
      id: edge.id,
      source: edge.source,
      target: edge.target,
      type: 'default',
      data,
      ...edgePresentation(edge),
    } satisfies FlowEdge;
  });

  return { nodes, edges };
}

/** Dragging is the only thing that moves a card, so this is the write-back shape. */
export function flowNodesToPositions(nodes: readonly FlowNode[]): CanvasPositions {
  const positions: CanvasPositions = {};
  for (const node of nodes) {
    positions[node.id] = { x: node.position.x, y: node.position.y };
  }
  return positions;
}
