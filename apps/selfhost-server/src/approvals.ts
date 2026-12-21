import { and, eq } from 'drizzle-orm';
import { approvals } from '@secondloop/db/schema';
import type { ApprovalPayload } from '@secondloop/core';
import type { Dependencies } from './deps.js';

/**
 * The approval a human already gave, if any.
 *
 * Read before the durable wait, never after: the decision is persisted *before* the
 * event is sent, so a click that landed while the run was restarting has no event left
 * to deliver but is still recorded here. Checking this row first turns that race into
 * "the answer is already known" instead of a run that waits seven days for a click it
 * already received.
 */
export async function loadApprovalDecision(
  deps: Dependencies,
  runId: string,
  nodeId: string,
  attempt: number,
  itemKey?: string,
): Promise<ApprovalPayload | null> {
  const rows = await deps.db
    .select()
    .from(approvals)
    .where(
      and(
        eq(approvals.runId, runId),
        eq(approvals.nodeId, nodeId),
        eq(approvals.itemKey, itemKey ?? ''),
        eq(approvals.attempt, attempt),
      ),
    )
    .limit(1);

  const row = rows[0];
  if (row === undefined) return null;

  return {
    decision: row.decision as ApprovalPayload['decision'],
    ...(row.selectedBranchNodeId === null
      ? {}
      : { selectedBranchNodeId: row.selectedBranchNodeId }),
    ...(row.annotations === null ? {} : { annotations: row.annotations }),
    ...(row.revisionInstruction === null
      ? {}
      : { revisionInstruction: row.revisionInstruction }),
    actorId: row.actorId,
    idempotencyKey: row.idempotencyKey,
  };
}
