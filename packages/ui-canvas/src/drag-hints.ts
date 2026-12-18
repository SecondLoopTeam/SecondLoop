import type { GraphIR, TypeMatchState } from '@secondloop/core';
import { checkConnection } from './edge-check.js';

/**
 * The type-match state between the node being dragged from and every other node.
 *
 * While a connection is in flight the canvas wants to light up each candidate card with
 * whether it would accept the drop. That answer is exactly `checkConnection`'s `.state`,
 * so this just runs the one existing check against every other node instead of
 * re-deriving the rule per card.
 */
export function deriveDragPortHints(
  graph: GraphIR,
  sourceNodeId: string,
): Record<string, TypeMatchState> {
  const hints: Record<string, TypeMatchState> = {};
  for (const node of graph.nodes) {
    if (node.id === sourceNodeId) continue;
    hints[node.id] = checkConnection(graph, { source: sourceNodeId, target: node.id }).state;
  }
  return hints;
}
