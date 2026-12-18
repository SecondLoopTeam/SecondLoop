import type { CanvasStreamEvent, GraphIR, RunSummary, RunView } from '@secondloop/core';

/**
 * Deriving a run's *state* — not its stored column — from the event log.
 *
 * The stored `runs.status` column only records terminal transitions; a run parked on a
 * checkpoint, or one that just started, still carries the `queued` it was inserted with.
 * Both the detail view and the history switcher must read the same story, so the mapping
 * lives here once rather than being re-implemented per surface (which is how the history
 * list ended up showing a stale "排队中" beside a "1 处待拍板" badge).
 */

/**
 * Reconstruct a node's lifecycle state from its stream events.
 *
 * The last phase-defining event wins: a node that started and then failed is `failed`,
 * not `running`. `checkpoint_waiting` means `waiting_approval` until a matching decision
 * exists. A node with no events never ran, which is what `queued` means.
 */
export function stateFromEvents(
  events: readonly CanvasStreamEvent[],
  nodeId: string,
  awaiting: boolean,
  answered: boolean,
  hasRecordedArtifact: boolean,
): string {
  const own = events.filter((event) => event.nodeId === nodeId);
  const last = own[own.length - 1];
  if (last === undefined) return 'queued';
  // An artifact row means the node finished, whatever the log managed to record.
  if (hasRecordedArtifact && last.kind !== 'node_failed' && last.kind !== 'node_aborted') {
    return awaiting && !answered ? 'waiting_approval' : 'succeeded';
  }
  switch (last.kind) {
    case 'artifact_ready':
      return 'succeeded';
    case 'node_failed':
      return last.payload?.['reason'] === 'rejected' ? 'aborted' : 'failed';
    case 'node_aborted':
      return 'aborted';
    case 'checkpoint_waiting':
      return awaiting && !answered ? 'waiting_approval' : 'succeeded';
    case 'node_skipped':
      // Without this the `default` branch reported a skipped node as `running`, so a node
      // the planner deliberately did not run stayed spinning on the canvas forever.
      return 'skipped';
    case 'node_started':
      return 'running';
    case 'node_queued':
      return 'queued';
    default:
      // assistant_delta / tool_* mean the node is mid-flight.
      return 'running';
  }
}

/**
 * Summarise node states into the run-level status the canvas badges.
 *
 * A terminal stored status wins: once the run function has written `succeeded` or
 * `failed`, no derived state should override it. Before that, the nodes tell the story —
 * most importantly `waiting_approval`, which is exactly when the operator must act.
 *
 * Takes bare state strings so both callers — the rich, artifact-aware node list in the
 * detail view and the event-only derivation in the history list — reduce through one
 * aggregation instead of two that could drift.
 */
export function deriveRunStatus(stored: string, states: readonly string[]): RunView['status'] {
  if (stored === 'succeeded' || stored === 'failed' || stored === 'aborted') {
    return stored;
  }
  if (states.some((state) => state === 'waiting_approval')) return 'waiting_approval';
  if (states.some((state) => state === 'failed')) return 'failed';
  if (states.some((state) => state === 'running')) return 'running';
  if (states.every((state) => state === 'succeeded' || state === 'skipped')) {
    return 'succeeded';
  }
  return 'queued';
}

/**
 * The run-level status for a history entry, derived the same way the detail view does it.
 *
 * The history list has the frozen graph, the event log and the approval rows but not the
 * artifact/execution tables, so it reconstructs each node's state from the events alone
 * and reduces them through {@link deriveRunStatus}. That keeps a parked checkpoint from
 * reading as the stale `queued` the row was inserted with.
 */
export function deriveStatusFromEvents(
  graph: GraphIR,
  events: readonly CanvasStreamEvent[],
  approvals: readonly { nodeId: string; attempt: number }[],
  storedStatus: string,
): RunSummary['status'] {
  const states = graph.nodes.map((node) => {
    const awaiting = events.some(
      (event) => event.nodeId === node.id && event.kind === 'checkpoint_waiting',
    );
    const answered = approvals.some((entry) => entry.nodeId === node.id);
    return stateFromEvents(events, node.id, awaiting, answered, false);
  });
  return deriveRunStatus(storedStatus, states);
}
