import type { GraphIR, RunNodeView, RunView } from '@secondloop/core';

/**
 * The runtime state of one connection, derived only from the graph and the run snapshot.
 *
 * The canvas draws edges from this: a failed edge is failed, a pruned or not-yet-reached
 * edge is muted, and a successful `data` edge from a step to its artifact is succeeded.
 * Edges no longer carry a runtime data pill that repeats the artifact card title.
 */

export type EdgeRunState = 'idle' | 'succeeded' | 'running' | 'failed' | 'muted';

export interface EdgeRuntimeView {
  state: EdgeRunState;
  /**
   * @deprecated Edges no longer render a runtime data pill. Kept optional for source
   * compatibility with existing consumers; deriveEdgeRuntimes never populates it.
   */
  pill?: { text: string; cached: boolean };
}

function isFailed(node: RunNodeView | undefined): boolean {
  return node?.state === 'failed' || node?.state === 'aborted';
}

function isRunning(node: RunNodeView | undefined): boolean {
  return node?.state === 'running';
}

function isMuted(node: RunNodeView | undefined): boolean {
  if (node === undefined) return false;
  return (
    node.state === 'skipped' ||
    node.branchOutcome === 'rejected' ||
    node.state === 'queued'
  );
}

function succeededForDirection(
  direction: 'artifact_to_step' | 'step_to_artifact',
  source: RunNodeView | undefined,
  target: RunNodeView | undefined,
): boolean {
  if (direction === 'step_to_artifact') {
    return (
      source?.state === 'succeeded' &&
      (target?.state === 'succeeded' || target?.state === 'waiting_approval')
    );
  }
  if (direction === 'artifact_to_step') {
    return (
      (source?.state === 'succeeded' || source?.state === 'waiting_approval') &&
      target?.state === 'succeeded'
    );
  }
  return false;
}

export function deriveEdgeRuntimes(
  graph: GraphIR,
  run: RunView | null,
): Record<string, EdgeRuntimeView> {
  if (run === null) {
    const idle: Record<string, EdgeRuntimeView> = {};
    for (const edge of graph.edges) idle[edge.id] = { state: 'idle' };
    return idle;
  }

  const runNodes = new Map(run.nodes.map((node) => [node.nodeId, node]));
  const result: Record<string, EdgeRuntimeView> = {};

  for (const edge of graph.edges) {
    const source = runNodes.get(edge.source);
    const target = runNodes.get(edge.target);

    if (isFailed(source) || isFailed(target)) {
      result[edge.id] = { state: 'failed' };
      continue;
    }
    if (isRunning(source) || isRunning(target)) {
      result[edge.id] = { state: 'running' };
      continue;
    }
    if (isMuted(source) || isMuted(target)) {
      result[edge.id] = { state: 'muted' };
      continue;
    }
    if (!succeededForDirection(edge.direction, source, target)) {
      result[edge.id] = { state: 'idle' };
      continue;
    }

    result[edge.id] = { state: 'succeeded' };
  }

  return result;
}
