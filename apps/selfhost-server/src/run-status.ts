import { isArtifactNode } from '@secondloop/core';
import type {
  CanvasStreamEvent,
  GraphIR,
  RunModelSnapshotV1,
  RunStepModelSnapshot,
  RunSummary,
  RunView,
} from '@secondloop/core';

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
 * The item key an event is scoped to, or `undefined` for a whole-step event.
 *
 * The interpreter puts `itemKey` on both the event envelope and its payload; older logs
 * may carry only one. Normalising both places here keeps every parent-state check honest
 * about whether an event belongs to one concurrent item or the whole node.
 */
export function eventItemKey(
  event: Pick<CanvasStreamEvent, 'itemKey' | 'payload'>,
): string | undefined {
  const fromEvent = event.itemKey;
  if (typeof fromEvent === 'string' && fromEvent !== '') return fromEvent;
  const fromPayload = event.payload?.['itemKey'];
  return typeof fromPayload === 'string' && fromPayload !== '' ? fromPayload : undefined;
}

/** True when an event describes the whole node, not one concurrent item. */
export function isWholeStepEvent(
  event: Pick<CanvasStreamEvent, 'itemKey' | 'payload'>,
): boolean {
  return eventItemKey(event) === undefined;
}

/**
 * Parent state derived from item-scoped events while the aggregate event has not landed.
 *
 * An item's success is never the parent's success: only the aggregate `artifact_ready`
 * without an `itemKey` closes the node. Child activity still has to surface honestly —
 * running/queued work keeps the parent busy, a pending decision makes it
 * `waiting_approval`, and a failed/aborted item is not hidden behind a sibling's success.
 */
function itemDerivedParentState(
  itemEvents: readonly CanvasStreamEvent[],
  awaiting: boolean,
  answered: boolean,
): string {
  // Correlate the step and its artifact events by itemKey, and only trust each item's
  // highest attempt: attempt 2 starting after attempt 1's rejection is active work, not the
  // old attempt's terminal state. Item-level failure/abort/success never closes the parent
  // by itself; the aggregate event without an itemKey (or a whole-step failure) does that.
  const eventsByItem = new Map<string, CanvasStreamEvent[]>();
  for (const event of itemEvents) {
    const key = eventItemKey(event) ?? '';
    const list = eventsByItem.get(key);
    if (list === undefined) eventsByItem.set(key, [event]);
    else list.push(event);
  }
  const states: string[] = [];
  for (const events of eventsByItem.values()) {
    const maxAttempt = events.reduce((max, event) => Math.max(max, event.attempt ?? 1), 1);
    const current = events
      .filter((event) => (event.attempt ?? 1) === maxAttempt)
      .sort((left, right) => left.seq - right.seq);
    let state = 'queued';
    for (const event of current) {
      switch (event.kind) {
        case 'node_queued':
          state = 'queued';
          break;
        case 'checkpoint_waiting':
          state = awaiting && !answered ? 'waiting_approval' : 'running';
          break;
        case 'node_failed':
        case 'node_aborted':
        case 'node_skipped':
          // Settled at item level; the parent still waits for the whole aggregate/failure.
          state = 'settled';
          break;
        case 'node_started':
        case 'artifact_ready':
        case 'checkpoint_resolved':
        default:
          state = 'running';
          break;
      }
    }
    states.push(state);
  }
  if (states.includes('waiting_approval')) return 'waiting_approval';
  if (states.includes('running')) return 'running';
  if (states.length > 0 && states.every((state) => state === 'queued')) return 'queued';
  if (states.includes('queued')) return 'running';
  // All items settled (or failed/aborted) at item level: wait for the no-itemKey aggregate
  // artifact_ready or a whole-step failure before closing the parent.
  return 'running';
}

/**
 * Events that mean a node/item is genuinely starting or doing work again.
 *
 * Reopening a settled artifact must only follow real activity: a human relay emits
 * `artifact_ready` and then `node_skipped(reason=relayed)` for the producer step, and a
 * non-start event like that skip must never turn the relayed artifact back into `skipped`.
 */
function isReopenActivityEvent(event: Pick<CanvasStreamEvent, 'kind'>): boolean {
  return (
    event.kind === 'node_queued' ||
    event.kind === 'node_started' ||
    event.kind === 'assistant_delta' ||
    event.kind === 'tool_start' ||
    event.kind === 'tool_update' ||
    event.kind === 'tool_end' ||
    event.kind === 'steering_applied' ||
    event.kind === 'checkpoint_waiting' ||
    event.kind === 'checkpoint_resolved' ||
    event.kind === 'browser_session_started' ||
    event.kind === 'vision_downgraded' ||
    event.kind === 'challenge_detected' ||
    event.kind === 'challenge_resolution' ||
    event.kind === 'proxy_identity_changed' ||
    event.kind === 'mcp_tool_started' ||
    event.kind === 'mcp_tool_finished' ||
    event.kind === 'artifact_edited'
  );
}

function latestWholeEvent(
  events: readonly CanvasStreamEvent[],
  nodeId: string,
): CanvasStreamEvent | undefined {
  let latest: CanvasStreamEvent | undefined;
  for (const event of events) {
    if (event.nodeId !== nodeId || !isWholeStepEvent(event)) continue;
    if (latest === undefined || event.seq >= latest.seq) latest = event;
  }
  return latest;
}

/**
 * Reconstruct a node's lifecycle state from its stream events.
 *
 * The last phase-defining event wins: a node that started and then failed is `failed`,
 * not `running`. `checkpoint_waiting` means `waiting_approval` until a matching decision
 * exists. A node with no events never ran, which is what `queued` means.
 *
 * Item-scoped events (Issue #133) are read only as child activity; they can never satisfy
 * the parent as a terminal `artifact_ready`. The aggregate event without an `itemKey` is
 * what closes the node.
 */
export function stateFromEvents(
  events: readonly CanvasStreamEvent[],
  nodeId: string,
  awaiting: boolean,
  answered: boolean,
  hasRecordedArtifact: boolean,
  isEntry = false,
): string {
  const ownAll = events.filter((event) => event.nodeId === nodeId);
  const own = ownAll.filter(isWholeStepEvent);
  const itemEvents = ownAll.filter((event) => !isWholeStepEvent(event));
  const last = own[own.length - 1];
  // An entry artifact is the run's *input*, not something a step generates: no step writes
  // it, so no `artifact_ready` is ever emitted and it carries no producer. Deriving it from
  // its own (empty) log read `queued`, which the canvas drew as a permanent “等待生成…”.
  // An entry is always at rest; a pending decision is a waiting state, never a busy one.
  if (isEntry) {
    return awaiting && !answered ? 'waiting_approval' : 'succeeded';
  }
  if (last === undefined) {
    // No whole-step events. A recorded aggregate artifact row is still durable proof the
    // node finished (a memoized step may have replayed without re-emitting `artifact_ready`),
    // so it lands on `succeeded` rather than `queued`.
    if (hasRecordedArtifact) return awaiting && !answered ? 'waiting_approval' : 'succeeded';
    if (itemEvents.length > 0) return itemDerivedParentState(itemEvents, awaiting, answered);
    return 'queued';
  }
  // An artifact row means the node finished, whatever the log managed to record.
  if (hasRecordedArtifact && last.kind !== 'node_failed' && last.kind !== 'node_aborted') {
    return awaiting && !answered ? 'waiting_approval' : 'succeeded';
  }
  // An unresolved effective wait outranks an artifact_ready/start event; detail (which may
  // have an artifact row) and history (events only) must agree on that pending decision.
  if (
    awaiting &&
    !answered &&
    last.kind !== 'node_failed' &&
    last.kind !== 'node_aborted' &&
    last.kind !== 'node_skipped'
  ) {
    return 'waiting_approval';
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

/** The busy states the canvas renders as a spinning card. */
function isBusyState(state: string): boolean {
  return state === 'queued' || state === 'running';
}

/**
 * The ids of the graph's entry artifacts: artifact nodes with no incoming edge.
 *
 * An entry is the run's input material, never generated by a step, so it must never be
 * reported busy. Derived from the edges rather than a stored list, which could disagree
 * with the graph it describes.
 */
export function entryArtifactIdSet(graph: GraphIR): ReadonlySet<string> {
  const fed = new Set(graph.edges.map((edge) => edge.target));
  return new Set(
    graph.nodes.filter((node) => isArtifactNode(node) && !fed.has(node.id)).map((node) => node.id),
  );
}

/**
 * How badly a producer's terminal state must close the product it would have filled.
 *
 * A failure/abort is worse than a skip, which is worse than a success; anything else (a step
 * still running or queued) does not force the product closed. Higher rank wins when a product
 * has several producers.
 */
const PRODUCER_TERMINAL_RANK: Readonly<Record<string, number>> = {
  // failed and aborted share the top rank. A tie resolves to whichever is seen first, so a
  // product with both may borrow either one; treating failed as no worse than aborted is the
  // intended "worst terminal" semantics and needs no further disambiguation.
  failed: 4,
  aborted: 4,
  skipped: 3,
};

/**
 * The worst terminal state among a product's producing steps.
 *
 * A product can have more than one producer edge: a `loop` edge points from the checking step
 * back at the artifact it wants redone, and a `data` edge from the real step fills it. Only
 * the data edges are true producers, but when several remain, any one that failed, aborted or
 * skipped must close the product — a failure outranks a skip.
 */
function worstProducerTerminal(states: readonly string[]): string | undefined {
  let worst: string | undefined;
  let worstRank = 0;
  for (const state of states) {
    const rank = PRODUCER_TERMINAL_RANK[state] ?? 0;
    if (rank > worstRank) {
      worst = state;
      worstRank = rank;
    }
  }
  return worst;
}

/**
 * Close a produced artifact with the terminal state of the step that was supposed to produce
 * it.
 *
 * A step's failure, abort or skip is emitted under the *step* id (`node_failed`,
 * `node_aborted`, `node_skipped`), never under the artifact it would have filled. Left to
 * derive from its own empty log the artifact sat at `queued` and spun forever, even though
 * the step it depends on had already given up. It borrows that terminal state so it stops
 * spinning and closes the same way.
 */
export function borrowProducerTerminal(
  ownState: string,
  producerStates: readonly string[],
): string {
  if (!isBusyState(ownState)) return ownState;
  return worstProducerTerminal(producerStates) ?? ownState;
}

/**
 * The state of an artifact node, folding in the two facts `stateFromEvents` alone cannot see:
 * an optional (possibly stale) `node_executions.state` and the states of the steps that
 * produce it.
 *
 * Read-only: it repairs the *derivation*, never the stored row. A stale execution state that
 * claims an entry or a recorded artifact is still `running` is overridden, because a finished
 * input or a written artifact cannot be busy. A producer-artifact with no artifact of its own
 * borrows the worst terminal state of its producing steps so it does not spin after one of
 * them failed.
 */
export function deriveArtifactNodeState(input: {
  events: readonly CanvasStreamEvent[];
  nodeId: string;
  awaiting: boolean;
  answered: boolean;
  hasRecordedArtifact: boolean;
  isEntry: boolean;
  executionState?: string;
  producerNodeIds?: readonly string[];
  approvals?: readonly { nodeId: string; attempt: number; itemKey?: string }[];
}): string {
  const derived =
    input.executionState ??
    stateFromEvents(
      input.events,
      input.nodeId,
      input.awaiting,
      input.answered,
      input.hasRecordedArtifact,
      input.isEntry,
    );
  // A stale `node_executions.state` row can outlive the event log that should decide.
  if (input.isEntry && isBusyState(derived)) {
    return input.awaiting && !input.answered ? 'waiting_approval' : 'succeeded';
  }
  if (input.hasRecordedArtifact && isBusyState(derived)) {
    return input.awaiting && !input.answered ? 'waiting_approval' : 'succeeded';
  }
  if (!input.isEntry && input.producerNodeIds !== undefined && input.producerNodeIds.length > 0) {
    const producerIds = input.producerNodeIds;
    const relatedIds = new Set([input.nodeId, ...producerIds]);
    const relatedItemEvents = input.events.filter(
      (event) => relatedIds.has(event.nodeId) && !isWholeStepEvent(event),
    );
    const artifactWholeLast = latestWholeEvent(input.events, input.nodeId);
    // Attempt numbers are only monotonic inside one itemKey; across items/aggregate they can
    // move backwards (aggregate attempt 3, then another item retries at attempt 2). Stage
    // boundaries therefore follow event order, and only real activity can reopen a closed
    // artifact — never a relayed node_skipped.
    const itemActivityAfterWhole =
      artifactWholeLast !== undefined
        ? relatedItemEvents.some(
            (event) =>
              event.seq > artifactWholeLast.seq && isReopenActivityEvent(event),
          )
        : !input.hasRecordedArtifact;
    let nextDerived = derived;
    if (relatedItemEvents.length > 0 && itemActivityAfterWhole) {
      nextDerived = itemDerivedParentState(relatedItemEvents, input.awaiting, input.answered);
    } else {
      // A whole-step retry can start on the producer id after the artifact's old
      // artifact_ready. Only a real start/execution event after the aggregate reopens the
      // product; a relayed skip or other non-start event leaves the success untouched.
      const newerProducer = producerIds.find((id) => {
        if (artifactWholeLast === undefined) return false;
        return input.events.some(
          (event) =>
            event.nodeId === id &&
            isWholeStepEvent(event) &&
            event.seq > artifactWholeLast.seq &&
            isReopenActivityEvent(event),
        );
      });
      if (newerProducer !== undefined) {
        const { awaiting, answered } = checkpointStatus(
          input.events,
          input.approvals ?? [],
          newerProducer,
        );
        nextDerived = stateFromEvents(input.events, newerProducer, awaiting, answered, false);
      }
    }
    const producerStates = producerIds.map((id) => {
      const { awaiting, answered } = checkpointStatus(input.events, input.approvals ?? [], id);
      return stateFromEvents(input.events, id, awaiting, answered, false);
    });
    const borrowed = borrowProducerTerminal(nextDerived, producerStates);
    if (borrowed !== nextDerived) return borrowed;
    // Item-scoped child activity keeps the aggregate product busy/waiting until the whole
    // aggregate event lands; a plain whole-step producer still follows the existing rule.
    const producerHasItemActivity = producerIds.some((id) =>
      input.events.some((event) => event.nodeId === id && !isWholeStepEvent(event)),
    );
    if (producerHasItemActivity && (borrowed === 'queued' || borrowed === 'running')) {
      if (producerStates.some((state) => state === 'waiting_approval')) return 'waiting_approval';
      if (borrowed === 'queued' && producerStates.some((state) => state === 'running')) {
        return 'running';
      }
    }
    return borrowed;
  }
  return derived;
}

/** Whether a node logged a terminal event of its *own* (as opposed to under its artifact). */
export function hasOwnTerminalEvent(
  events: readonly CanvasStreamEvent[],
  nodeId: string,
): boolean {
  return events.some(
    (event) =>
      event.nodeId === nodeId &&
      isWholeStepEvent(event) &&
      TERMINAL_EVENT_KINDS.has(event.kind),
  );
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
    itemKey?: string;
    checkpointId?: string;
    checkpointKind?: string;
  },
): boolean {
  return events.some((event) => {
    if ((event.kind as string) !== 'checkpoint_resolved' || event.seq <= mark.seq) return false;
    const payload = event.payload ?? {};
    const resolvedItemKey = eventItemKey(event) ?? '';
    if (resolvedItemKey !== (mark.itemKey ?? '')) return false;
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

export interface EffectiveCheckpointWait {
  nodeId: string;
  attempt: number;
  seq: number;
  itemKey?: string;
  checkpointId?: string;
  checkpointKind?: string;
}

/**
 * The checkpoint waits that are still effective right now.
 *
 * Shared by node-state derivation (`checkpointStatus`), the detail route and the history
 * list, so a pending badge and a status label cannot disagree. A wait is dropped when an
 * approval row decided it, a matching `checkpoint_resolved` answered it, a newer attempt or
 * terminal event on the same node/item superseded it, or the run itself is already terminal
 * (a dead wait on an aborted/failed/succeeded run must not keep asking for a decision).
 */
export function effectiveCheckpointWaits(
  events: readonly CanvasStreamEvent[],
  approvals: readonly {
    nodeId: string;
    attempt: number;
    itemKey?: string;
    decision?: string;
  }[],
  options: { terminalRun?: boolean } = {},
): EffectiveCheckpointWait[] {
  if (options.terminalRun === true) return [];
  const latestByNodeItem = new Map<string, CanvasStreamEvent>();
  for (const event of events) {
    if (event.kind !== 'checkpoint_waiting') continue;
    const key = `${event.nodeId}\u0000${eventItemKey(event) ?? ''}`;
    const previous = latestByNodeItem.get(key);
    if (previous === undefined || event.seq >= previous.seq) latestByNodeItem.set(key, event);
  }
  const pending: EffectiveCheckpointWait[] = [];
  for (const wait of latestByNodeItem.values()) {
    const itemKey = eventItemKey(wait);
    const normalizedItemKey = itemKey ?? '';
    const checkpointKind =
      typeof wait.payload?.['checkpointKind'] === 'string'
        ? (wait.payload['checkpointKind'] as string)
        : undefined;
    const checkpointId =
      typeof wait.payload?.['checkpointId'] === 'string'
        ? (wait.payload['checkpointId'] as string)
        : undefined;
    const mark: EffectiveCheckpointWait = {
      nodeId: wait.nodeId,
      attempt: wait.attempt,
      seq: wait.seq,
      ...(itemKey === undefined ? {} : { itemKey }),
      ...(checkpointId === undefined ? {} : { checkpointId }),
      ...(checkpointKind === undefined ? {} : { checkpointKind }),
    };
    const answeredByApproval = approvals.some(
      (entry) =>
        entry.nodeId === wait.nodeId &&
        entry.attempt === wait.attempt &&
        (entry.itemKey ?? '') === normalizedItemKey,
    );
    if (answeredByApproval) continue;
    if (checkpointResolvedByEvents(events, mark)) continue;
    const superseded = events.some((event) => {
      if (event.nodeId !== wait.nodeId) return false;
      if ((eventItemKey(event) ?? '') !== normalizedItemKey) return false;
      if (event.seq <= wait.seq) return false;
      const attempt = event.attempt ?? 1;
      const waitAttempt = wait.attempt ?? 1;
      if (attempt > waitAttempt) return true;
      return (
        attempt === waitAttempt &&
        (event.kind === 'node_queued' ||
          event.kind === 'node_started' ||
          event.kind === 'node_failed' ||
          event.kind === 'node_aborted' ||
          event.kind === 'node_skipped')
      );
    });
    if (superseded) continue;
    pending.push(mark);
  }
  return pending;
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
  approvals: readonly { nodeId: string; attempt: number; itemKey?: string }[],
  nodeId: string,
): CheckpointStatus {
  const hasWait = events.some(
    (event) => event.nodeId === nodeId && event.kind === 'checkpoint_waiting',
  );
  if (!hasWait) return { awaiting: false, answered: false };
  const pending = effectiveCheckpointWaits(events, approvals).filter(
    (wait) => wait.nodeId === nodeId,
  );
  return { awaiting: true, answered: pending.length === 0 };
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
  if (producedStates.length === 0) {
    return ownEvents.some((event) => event.kind === 'node_started') ? 'running' : 'queued';
  }
  if (producedStates.some((state) => state === 'failed')) return 'failed';
  // A pending decision outranks a skip and an abort: the step is waiting on a human, not
  // "skipped" because a sibling product was branch-pruned. Ordered before aborted/skipped
  // on purpose — a live wait must not be masked by a pruned sibling.
  if (producedStates.some((state) => state === 'waiting_approval')) return 'waiting_approval';
  if (producedStates.some((state) => state === 'aborted')) return 'aborted';
  // Only when every product was skipped is the step itself skipped. Without this a step that
  // started but whose only output was skipped fell through to `running` and spun forever.
  if (producedStates.every((state) => state === 'skipped')) return 'skipped';
  // A partial success is not a skip: a step that produced at least one artifact ran, so
  // succeeded-plus-pruned settles it as succeeded — but only once nothing is still queued or
  // running, so a sibling output still generating keeps the step honest as running.
  if (producedStates.every((state) => state === 'succeeded' || state === 'skipped')) {
    return 'succeeded';
  }
  // A product that is explicitly running keeps its step running even when no item-level
  // `node_started` landed on the step (e.g. every item was a cache hit waiting for the
  // aggregate event).
  if (producedStates.some((state) => state === 'running')) return 'running';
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
  if (states.some((state) => state === 'aborted')) return 'aborted';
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
  approvals: readonly { nodeId: string; attempt: number; itemKey?: string }[],
  storedStatus: string,
): RunSummary['status'] {
  // No artifact table here, so `hasRecordedArtifact` is always false and the events are the
  // only evidence. Artifact states come first because a step borrows its output's state.
  const entryIds = entryArtifactIdSet(graph);
  // A product's real producers are its `data` step_to_artifact edges only: a loop edge points
  // from the checking step back at the artifact to redo, and branch/prune edges are structural
  // markers, so trusting direction alone names the wrong step.
  const producersByArtifact = new Map<string, string[]>();
  for (const edge of graph.edges) {
    if (edge.direction !== 'step_to_artifact' || edge.kind !== 'data') continue;
    const list = producersByArtifact.get(edge.target);
    if (list === undefined) producersByArtifact.set(edge.target, [edge.source]);
    else list.push(edge.source);
  }
  const artifactStateById = new Map<string, string>();
  for (const node of graph.nodes) {
    if (!isArtifactNode(node)) continue;
    const { awaiting, answered } = checkpointStatus(events, approvals, node.id);
    const producerNodeIds = producersByArtifact.get(node.id);
    artifactStateById.set(
      node.id,
      deriveArtifactNodeState({
        events,
        nodeId: node.id,
        awaiting,
        answered,
        hasRecordedArtifact: false,
        isEntry: entryIds.has(node.id),
        approvals,
        ...(producerNodeIds === undefined ? {} : { producerNodeIds }),
      }),
    );
  }

  const states = graph.nodes.map((node) => {
    const { awaiting, answered } = checkpointStatus(events, approvals, node.id);
    const ownEvents = events.filter((event) => event.nodeId === node.id);
    if (!isArtifactNode(node) && !hasOwnTerminalEvent(events, node.id)) {
      const producedStates = graph.edges
        .filter(
          (edge) =>
            edge.source === node.id && edge.direction === 'step_to_artifact' && edge.kind === 'data',
        )
        .map((edge) => artifactStateById.get(edge.target))
        .filter((value): value is string => value !== undefined);
      if (producedStates.length > 0) {
        return stateFromProducedArtifacts(producedStates, ownEvents);
      }
    }
    if (isArtifactNode(node)) {
      return artifactStateById.get(node.id) ?? 'queued';
    }
    return stateFromEvents(events, node.id, awaiting, answered, false);
  });
  return deriveRunStatus(storedStatus, states);
}


/* ------------------------------------------------------------------------- *
 * Issue #64 (Ticket 3): run history model snapshot DTO projection
 * ------------------------------------------------------------------------- */

/** The `runs` row fields the model-snapshot DTO reads; legacy rows have no column value. */
export interface RunModelSnapshotRow {
  modelSnapshot?: unknown;
  model_snapshot?: unknown;
}

function isModelSnapshotV1(value: unknown): value is RunModelSnapshotV1 {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Partial<RunModelSnapshotV1>;
  return (
    candidate.version === 1 &&
    typeof candidate.resolvedAt === 'string' &&
    typeof candidate.defaults === 'object' &&
    candidate.defaults !== null &&
    typeof candidate.steps === 'object' &&
    candidate.steps !== null
  );
}

/**
 * Read the frozen run model snapshot from a `runs` row for the DTO.
 *
 * Pre-0022 runs return `null` (the contract's backward-compatible absent value); a malformed
 * value is treated the same way rather than leaking an untyped blob into `RunView`.
 */
export function readRunModelSnapshot(row: RunModelSnapshotRow): RunModelSnapshotV1 | null {
  const raw = row.modelSnapshot ?? row.model_snapshot;
  return isModelSnapshotV1(raw) ? raw : null;
}

/**
 * The per-node slice of the run snapshot.
 *
 * Only step nodes have an entry (`steps` is keyed by step node id); artifact nodes and old runs
 * yield `null`. A step entry is returned as-is — including its frozen `providerName`,
 * `displayName` and `reasoningEffort` for each `llm`/`image` slot — with no credential fields.
 */
export function modelSnapshotForNode(
  snapshot: RunModelSnapshotV1 | null | undefined,
  nodeId: string,
): RunStepModelSnapshot | null {
  if (snapshot === null || snapshot === undefined) return null;
  if (!Object.prototype.hasOwnProperty.call(snapshot.steps, nodeId)) return null;
  return snapshot.steps[nodeId] ?? null;
}

/**
 * Project the frozen model snapshot onto a `RunView` and each `RunNodeView`.
 *
 * Kept as one pure projection so the run detail route, the rerun response and the history list
 * expose the exact same shape. `RunView.modelSnapshot` is the full snapshot (defaults + every
 * step); `RunNodeView.modelSnapshot` is that node's `llm`/`image` slice, or `null` for an old
 * run / artifact node.
 */
export function withRunModelSnapshotDto(
  view: RunView,
  snapshot: RunModelSnapshotV1 | null,
): RunView {
  return {
    ...view,
    modelSnapshot: snapshot,
    nodes: view.nodes.map((node) => ({
      ...node,
      modelSnapshot: modelSnapshotForNode(snapshot, node.nodeId),
    })),
  };
}
