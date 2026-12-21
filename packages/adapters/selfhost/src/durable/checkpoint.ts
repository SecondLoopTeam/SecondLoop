import type { ApprovalDecision, ApprovalPayload } from '@secondloop/core';

/**
 * The checkpoint half of the durable runner: wait for a human without losing a
 * decision that arrived early.
 *
 * `step.waitForEvent` only observes events sent *after* it registers. In a
 * self-hosted deployment the window is wide — the human can click approve while
 * the function is still starting up, or while a previous execution is being
 * retried — and an event that lands in that window is silently dropped. The fix
 * is not to widen the window but to stop relying on the event as the only
 * carrier: `sendHumanSignal` writes the decision to `approvals` first, and every
 * wait brackets itself with a read of that row.
 */

/** Event payload the control plane sends when a human decides. */
export interface ApprovalEventData {
  runId: string;
  nodeId: string;
  /** Per-item checkpoint identity (Issue #52 stage B); absent for whole-step events. */
  itemKey?: string;
  attempt: number;
  decision: ApprovalDecision;
  selectedBranchNodeId?: string;
  annotations?: string;
  revisionInstruction?: string;
  actorId: string;
  idempotencyKey: string;
}

/** What the durable layer must provide; Inngest is one implementation, tests another. */
export interface CheckpointHost {
  /** A memoized, retryable unit of work. */
  step<T>(id: string, work: () => Promise<T>): Promise<T>;
  /**
   * Block until a matching approval event arrives. `null` means the timeout
   * elapsed — a checkpoint that nobody answered, not an error.
   */
  waitForApproval(params: {
    stepId: string;
    runId: string;
    nodeId: string;
    attempt: number;
    timeout: string;
  }): Promise<ApprovalEventData | null>;
}

export interface AwaitApprovalParams {
  runId: string;
  nodeId: string;
  /** Per-item checkpoint identity (Issue #52 stage B); absent for whole-step checkpoints. */
  itemKey?: string;
  attempt: number;
  /** How long to hold the run open; `null` from the host is treated as approval. */
  timeout: string;
  loadApproval: (
    runId: string,
    nodeId: string,
    attempt: number,
    itemKey?: string,
  ) => Promise<ApprovalPayload | null>;
}

/**
 * Resolve the human decision for one checkpoint.
 *
 * Three reads and one wait, in this order:
 *
 * 1. before registering the wait — catches a click that happened before this
 *    execution existed at all (the跨天审批 case: the run is re-triggered days
 *    later and the decision is already on disk);
 * 2. the wait itself — the fast path;
 * 3. after the wait — catches a click that raced the registration.
 *
 * The business key is `runId` + `nodeId` + `attempt`, so a re-execution of the
 * same attempt reads the same row rather than asking the human twice.
 */
export async function awaitApproval(
  host: CheckpointHost,
  params: AwaitApprovalParams,
): Promise<ApprovalPayload | null> {
  const key =
    params.itemKey === undefined || params.itemKey === ''
      ? `${params.nodeId}:${params.attempt}`
      : `${params.nodeId}#${params.itemKey}:${params.attempt}`;

  const replayed = await host.step(`checkpoint:replay:${key}`, () =>
    params.loadApproval(params.runId, params.nodeId, params.attempt, params.itemKey),
  );
  if (replayed !== null) return replayed;

  const waited = await host.waitForApproval({
    stepId: `checkpoint:wait:${key}`,
    runId: params.runId,
    nodeId: params.nodeId,
    attempt: params.attempt,
    timeout: params.timeout,
  });

  return host.step(`checkpoint:confirm:${key}`, async () => {
    const confirmed = await params.loadApproval(
      params.runId,
      params.nodeId,
      params.attempt,
      params.itemKey,
    );
    if (confirmed !== null) return confirmed;
    return waited === null ? null : toPayload(waited);
  });
}

/** Strip the event envelope; the interpreter only ever sees `ApprovalPayload`. */
export function toPayload(event: ApprovalEventData): ApprovalPayload {
  return {
    decision: event.decision,
    actorId: event.actorId,
    idempotencyKey: event.idempotencyKey,
    ...(event.selectedBranchNodeId === undefined
      ? {}
      : { selectedBranchNodeId: event.selectedBranchNodeId }),
    ...(event.annotations === undefined ? {} : { annotations: event.annotations }),
    ...(event.revisionInstruction === undefined
      ? {}
      : { revisionInstruction: event.revisionInstruction }),
  };
}
