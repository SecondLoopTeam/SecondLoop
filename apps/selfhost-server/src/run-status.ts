import { isArtifactNode } from '@secondloop/core';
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

/** Kinds that end a node's current phase. */
const TERMINAL_EVENT_KINDS: ReadonlySet<CanvasStreamEvent['kind']> = new Set([
  'artifact_ready',
  'node_failed',
  'node_aborted',
  'node_skipped',
]);

/** Whether a node logged a terminal event of its *own* (as opposed to under its artifact). */
export function hasOwnTerminalEvent(
  events: readonly CanvasStreamEvent[],
  nodeId: string,
): boolean {
  return events.some((event) => event.nodeId === nodeId && TERMINAL_EVENT_KINDS.has(event.kind));
}

/** A node's checkpoint: does it wait, and was *the wait it is in* answered? */
export interface CheckpointStatus {
  awaiting: boolean;
  answered: boolean;
}

/**
 * True when a `checkpoint_resolved` event answered the given checkpoint mark.
 *
 * Matching is by explicit `checkpointId` when both sides have one; otherwise by
 * `(nodeId, attempt, checkpointKind)`. A resolution only counts when it was logged after the
 * checkpoint was announced (`seq >`), so a new wait after an earlier resolution stays pending.
 */
export function checkpointResolvedByEvents(
  events: readonly CanvasStreamEvent[],
  mark: {
    nodeId: string;
    attempt: number;
    seq: number;
    checkpointId?: string;
    checkpointKind?: string;
  },
): boolean {
  return events.some((event) => {
    if ((event.kind as string) !== 'checkpoint_resolved' || event.seq <= mark.seq) return false;
    const payload = event.payload ?? {};
    const resolvedId =
      typeof payload['checkpointId'] === 'string' ? payload['checkpointId'] : undefined;
    if (mark.checkpointId !== undefined && resolvedId !== undefined) {
      // Both sides name a checkpoint: the id decides, never the (node, attempt, kind) tuple.
      return resolvedId === mark.checkpointId;
    }
    const resolvedKind =
      typeof payload['checkpointKind'] === 'string' ? payload['checkpointKind'] : undefined;
    if (resolvedKind === undefined || mark.checkpointKind === undefined) return false;
    if (resolvedKind !== mark.checkpointKind) return false;
    const resolvedNodeId =
      typeof payload['nodeId'] === 'string' ? payload['nodeId'] : event.nodeId;
    const resolvedAttempt =
      typeof payload['attempt'] === 'number' ? payload['attempt'] : event.attempt;
    return resolvedNodeId === mark.nodeId && resolvedAttempt === mark.attempt;
  });
}

/**
 * Whether a node is parked on a checkpoint, and whether that specific attempt was decided.
 *
 * The attempt belongs in the key, not beside it: a rejection re-enters the node as attempt
 * N+1, and the decision row for attempt N is still in the table. Matching on the node id
 * alone therefore read the fresh wait as answered, so the run reported `succeeded` while
 * `pendingApprovals` still counted one — a run that claimed to be done beside a badge asking
 * for a decision. `GET /approvals/pending` has always keyed these by (node, attempt); this is
 * the same key, so the badge, the run status and the pending count cannot disagree.
 *
 * An in-place answer is recorded as a `checkpoint_resolved` event rather than an approval
 * row, so it also has to clear the wait here; otherwise a resolved browser checkpoint keeps
 * a finished run reading `waiting_approval`.
 */
export function checkpointStatus(
  events: readonly CanvasStreamEvent[],
  approvals: readonly { nodeId: string; attempt: number }[],
  nodeId: string,
): CheckpointStatus {
  const latest = events
    .filter((event) => event.nodeId === nodeId && event.kind === 'checkpoint_waiting')
    .at(-1);
  if (latest === undefined) return { awaiting: false, answered: false };
  const checkpointKind =
    typeof latest.payload?.['checkpointKind'] === 'string'
      ? (latest.payload['checkpointKind'] as string)
      : undefined;
  const checkpointId =
    typeof latest.payload?.['checkpointId'] === 'string'
      ? (latest.payload['checkpointId'] as string)
      : undefined;
  const answeredByApproval = approvals.some(
    (entry) => entry.nodeId === nodeId && entry.attempt === latest.attempt,
  );
  const answeredByResolved =
    answeredByApproval
      ? false
      : checkpointResolvedByEvents(events, {
          nodeId,
          attempt: latest.attempt,
          seq: latest.seq,
          ...(checkpointId === undefined ? {} : { checkpointId }),
          ...(checkpointKind === undefined ? {} : { checkpointKind }),
        });
  return { awaiting: true, answered: answeredByApproval || answeredByResolved };
}

/**
 * The state a step borrows from the artifacts it fills.
 *
 * A step's terminal event lands under the id of the artifact node it produces —
 * `artifact_ready`, and the `node_failed`/`node_skipped` that can follow it — never under the
 * step's own id. Deriving every node from its own events alone therefore left a finished step
 * reporting `running` forever, which the run badge then aggregated into a “运行中” that
 * contradicted the detail view's `succeeded`. Callers invoke this only for a step with no
 * terminal event of its own; `ownEvents` is what decides between `running` and `queued` when
 * the produced artifacts say nothing yet.
 */
export function stateFromProducedArtifacts(
  producedStates: readonly string[],
  ownEvents: readonly CanvasStreamEvent[],
): string {
  if (producedStates.every((state) => state === 'succeeded')) return 'succeeded';
  if (producedStates.some((state) => state === 'failed')) return 'failed';
  if (producedStates.some((state) => state === 'waiting_approval')) return 'waiting_approval';
  // Not `running` blindly: a step whose output is merely absent has not necessarily started.
  // Claiming it runs leaves a node spinning that the planner has not reached yet — what a
  // downstream node showed while an upstream checkpoint was still waiting on a human.
  return ownEvents.some((event) => event.kind === 'node_started') ? 'running' : 'queued';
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
 * artifact/execution tables, so it reconstructs each node's state from the events alone and
 * reduces them through {@link deriveRunStatus}. That keeps a parked checkpoint from reading
 * as the stale `queued` the row was inserted with.
 *
 * The reconstruction has to follow `buildRunView`'s two-step logic, not merely its
 * aggregation: artifact nodes first, then steps that borrow the state of the artifacts their
 * `step_to_artifact` edges name. Skipping the borrowing pass is what left a run the detail
 * view had already finished showing “运行中” in the history switcher.
 */
export function deriveStatusFromEvents(
  graph: GraphIR,
  events: readonly CanvasStreamEvent[],
  approvals: readonly { nodeId: string; attempt: number }[],
  storedStatus: string,
): RunSummary['status'] {
  // No artifact table here, so `hasRecordedArtifact` is always false and the events are the
  // only evidence. Artifact states come first because a step borrows its output's state.
  const artifactStateById = new Map<string, string>();
  for (const node of graph.nodes) {
    if (!isArtifactNode(node)) continue;
    const { awaiting, answered } = checkpointStatus(events, approvals, node.id);
    artifactStateById.set(node.id, stateFromEvents(events, node.id, awaiting, answered, false));
  }

  const states = graph.nodes.map((node) => {
    const { awaiting, answered } = checkpointStatus(events, approvals, node.id);
    const ownEvents = events.filter((event) => event.nodeId === node.id);
    if (!isArtifactNode(node) && !hasOwnTerminalEvent(events, node.id)) {
      const producedStates = graph.edges
        .filter((edge) => edge.source === node.id && edge.direction === 'step_to_artifact')
        .map((edge) => artifactStateById.get(edge.target))
        .filter((value): value is string => value !== undefined);
      if (producedStates.length > 0) {
        return stateFromProducedArtifacts(producedStates, ownEvents);
      }
    }
    return stateFromEvents(events, node.id, awaiting, answered, false);
  });
  return deriveRunStatus(storedStatus, states);
}
