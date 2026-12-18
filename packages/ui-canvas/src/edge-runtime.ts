import type { GraphIR, MediaKind, RunNodeView, RunView } from '@secondloop/core';
import { isArtifactNode } from '@secondloop/core';

/**
 * The runtime state of one connection, derived only from the graph and the run snapshot.
 *
 * The canvas draws edges from this: a failed edge never shows a produced-count pill, a
 * pruned or not-yet-reached edge is muted, and only a successful `data` edge from a step to
 * its artifact can carry the compact output pill.
 */

export type EdgeRunState = 'idle' | 'succeeded' | 'running' | 'failed' | 'muted';

export interface EdgeRuntimeView {
  state: EdgeRunState;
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

function unitForMedia(media: MediaKind): string {
  if (media === 'image') return '张';
  if (media === 'audio' || media === 'video') return '段';
  return '份';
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
  const graphNodes = new Map(graph.nodes.map((node) => [node.id, node]));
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

    const view: EdgeRuntimeView = { state: 'succeeded' };
    const targetNode = graphNodes.get(edge.target);
    if (
      edge.kind === 'data' &&
      edge.direction === 'step_to_artifact' &&
      targetNode !== undefined &&
      isArtifactNode(targetNode) &&
      target !== undefined &&
      (target.artifact !== undefined || target.fromCache === true)
    ) {
      const count =
        targetNode.dataType.cardinality === 'single'
          ? 1
          : (target.mediaUrls?.length ?? target.items?.length ?? 1);
      const unit = unitForMedia(targetNode.dataType.media);
      const cached = target.fromCache === true;
      view.pill = {
        text: `${targetNode.label} · ${count} ${unit}${cached ? ' · 缓存' : ''}`,
        cached,
      };
    }
    result[edge.id] = view;
  }

  return result;
}
