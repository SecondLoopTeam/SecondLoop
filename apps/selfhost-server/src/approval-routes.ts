import type { Hono } from 'hono';
import { and, eq } from 'drizzle-orm';
import { approvals, runs } from '@secondloop/db/schema';
import type {
  CanvasStreamEvent,
  GraphIR,
  ListPendingApprovalsResponse,
  PendingApproval,
} from '@secondloop/core';
import { isArtifactNode } from '@secondloop/core';
import type { Dependencies } from './deps.js';

/**
 * Nodes parked on a checkpoint right now, across every run of one workflow.
 *
 * "Parked" is derived from the event log rather than from a status column: the interpreter
 * emits `checkpoint_waiting` when it stops and the approval row is what answers it, so a
 * node is pending exactly when it has the former and not the latter. Reading a stored
 * status would go stale the moment a decision arrived out of band.
 */
export function registerApprovalRoutes(api: Hono, deps: Dependencies): void {
  const requireIdentity = async (context: {
    req: { raw: Request };
    json: (body: unknown, status?: 400 | 401 | 403 | 404 | 409 | 500) => Response;
  }) => {
    const identity = await deps.auth.verifyRequest(context.req.raw);
    if (identity === null) {
      return { identity: null, response: context.json({ error: 'unauthorized' }, 401) };
    }
    return { identity, response: null };
  };

  api.get('/approvals/pending', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;

    const requested = c.req.query('graphId');
    const graphId =
      requested !== undefined && requested !== ''
        ? requested
        : (await deps.workflows.latest(deps.config.workspaceId))?.graphId;

    // No workflow at all is a legitimate empty answer, not an error: the top bar's badge
    // simply shows zero until the operator creates one.
    if (graphId === undefined) {
      const empty: ListPendingApprovalsResponse = { approvals: [] };
      return c.json(empty);
    }

    const runRows = await deps.db
      .select({ id: runs.id, status: runs.status, graphSnapshot: runs.graphSnapshot })
      .from(runs)
      .where(and(eq(runs.workspaceId, deps.config.workspaceId), eq(runs.graphId, graphId)));

    const pending: PendingApproval[] = [];
    for (const run of runRows) {
      // A run that already ended (aborted or failed) can still carry an un-decided
      // `checkpoint_waiting` in its log; surfacing it puts the badge on a dead run and lets
      // an operator "approve" an error artifact. Only live runs are actionable.
      if (run.status === 'aborted' || run.status === 'failed') continue;
      const events: CanvasStreamEvent[] = await deps.eventBus.replayAfterSeq(run.id, 0);
      const decided = await deps.db
        .select()
        .from(approvals)
        .where(eq(approvals.runId, run.id));

      // Per (node, attempt): a later attempt re-opens the same checkpoint, so a decision
      // recorded against an earlier attempt must not clear the current one.
      const waiting = new Map<string, number>();
      for (const event of events) {
        if (event.kind !== 'checkpoint_waiting') continue;
        const key = `${event.nodeId}#${event.attempt}`;
        waiting.set(key, event.attempt);
      }
      for (const row of decided) {
        waiting.delete(`${row.nodeId}#${row.attempt}`);
      }

      const graph = run.graphSnapshot as GraphIR;
      for (const [key, attempt] of waiting) {
        const nodeId = key.slice(0, key.lastIndexOf('#'));
        const node = graph.nodes.find((candidate) => candidate.id === nodeId);
        // Only an artifact node can carry a checkpoint, and only its own id is what the
        // canvas should focus. Anything else in the log is a stale or foreign event.
        if (node === undefined || !isArtifactNode(node)) continue;
        pending.push({
          runId: run.id,
          nodeId,
          attempt,
          artifactNodeId: node.id,
        });
      }
    }

    const response: ListPendingApprovalsResponse = { approvals: pending };
    return c.json(response);
  });
}
