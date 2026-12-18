import type { PendingApproval } from '@secondloop/core';

/**
 * Stable identity for one pending approval across list refreshes.
 *
 * A node can be parked more than once across attempts, but the top-bar cycle keys on the
 * run + node pair the operator is looking at; the server order is kept as the source of
 * truth for the sequence.
 */
export function approvalKey(approval: PendingApproval): string {
  return `${approval.runId}:${approval.nodeId}`;
}

/**
 * Pick the next pending approval to focus when the badge is clicked.
 *
 * Passing `null` starts at the first item. Passing the key that was just focused moves to
 * the following item and wraps at the end. If that key is gone (resolved, or the list
 * refreshed without it), start over from the first item instead of jumping unpredictably.
 */
export function nextApprovalTarget(
  pending: readonly PendingApproval[],
  lastKey: string | null,
): PendingApproval | null {
  if (pending.length === 0) return null;
  if (lastKey === null) return pending[0] ?? null;

  const index = pending.findIndex((approval) => approvalKey(approval) === lastKey);
  if (index < 0) return pending[0] ?? null;
  return pending[(index + 1) % pending.length] ?? null;
}
