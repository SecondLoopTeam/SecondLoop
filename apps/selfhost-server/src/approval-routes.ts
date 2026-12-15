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
 *
 * Two kinds of checkpoint share this aggregation:
 *
 * - The ordinary artifact checkpoint — the interpreter emits it against an artifact node and
 *   the operator answers with an approval row.
 * - The browser `request_human_login` checkpoint — the MCP gateway publishes it against the
 *   *step* node (`checkpointKind: 'browser_login'`) and the operator answers by completing a
 *   Live View login. It must NOT be dropped by the "artifact nodes only" filter below (the
 *   plan's §8.2 exact-alignment note), or the top-bar badge silently under-reports it.
 */

/** Kinds that end a node's current phase; a checkpoint before one of these is resolved. */
const TERMINAL_EVENT_KINDS = new Set<CanvasStreamEvent['kind']>([
  'artifact_ready',
  'node_failed',
  'node_aborted',
  'node_skipped',
]);

interface CheckpointMark {
  attempt: number;
  seq: number;
  payload: Record<string, unknown>;
}

interface TerminalMark {
  /** Highest seq of a terminal event under any node this checkpoint's step fills. */
  seq: number;
}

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
      // an operator "approve" an error artifact. Only live runs are actionable — except a
      // *suspended* browser login, which deliberately outlives the run that parked it: the
      // step fails when nobody logs in, and the operator logs in later. Skipping the whole
      // run here made that checkpoint disappear from the badge entirely, which is exactly the
      // path-B dead end. The exception is therefore applied per checkpoint below.
      const runEnded = run.status === 'aborted' || run.status === 'failed';
      const events: CanvasStreamEvent[] = await deps.eventBus.replayAfterSeq(run.id, 0);
      const decided = await deps.db
        .select()
        .from(approvals)
        .where(eq(approvals.runId, run.id));

      // Per (node, attempt): a later attempt re-opens the same checkpoint, so a decision
      // recorded against an earlier attempt must not clear the current one. Keep the latest
      // `checkpoint_waiting` per key so a re-published (e.g. suspended) checkpoint wins.
      const waiting = new Map<string, CheckpointMark>();
      // The latest terminal seq seen for any node, so a browser-login checkpoint on a step
      // can tell whether the artifact that step produces has already arrived.
      const terminalSeqByNode = new Map<string, number>();
      for (const event of events) {
        if (event.kind === 'checkpoint_waiting') {
          const key = `${event.nodeId}#${event.attempt}`;
          waiting.set(key, { attempt: event.attempt, seq: event.seq, payload: event.payload });
        } else if (TERMINAL_EVENT_KINDS.has(event.kind)) {
          const current = terminalSeqByNode.get(event.nodeId) ?? 0;
          if (event.seq > current) terminalSeqByNode.set(event.nodeId, event.seq);
        }
      }
      const decidedKeys = new Set(decided.map((row) => `${row.nodeId}#${row.attempt}`));

      const graph = run.graphSnapshot as GraphIR;
      for (const [key, mark] of waiting) {
        const nodeId = key.slice(0, key.lastIndexOf('#'));
        const node = graph.nodes.find((candidate) => candidate.id === nodeId);
        if (node === undefined) continue;
        const answered = decidedKeys.has(key);

        const checkpointKind = mark.payload['checkpointKind'];
        // An ended run may only surface a *suspended* browser login; every other checkpoint
        // on it is dead weight an operator could "approve" into a failed run.
        if (runEnded && !(checkpointKind === 'browser_login' && mark.payload['suspended'] === true)) {
          continue;
        }
        if (checkpointKind === 'browser_login') {
          // A browser login may be parked on a *step* node (a login wall before the output
          // exists), so it is not filtered to artifact nodes.
          const suspended = mark.payload['suspended'] === true;
          // Path A: the operator completed the login in place and the step went on to fill
          // the artifact its `step_to_artifact` edge points at. That later terminal event is
          // the resolution; there is no approval row on the in-place path.
          const producedIds = graph.edges
            .filter((edge) => edge.source === nodeId && edge.direction === 'step_to_artifact')
            .map((edge) => edge.target);
          const resolvedInPlace =
            !suspended &&
            producedIds.some((id) => (terminalSeqByNode.get(id) ?? 0) > mark.seq);
          if (answered || resolvedInPlace) continue;
          pending.push({
            runId: run.id,
            nodeId,
            attempt: mark.attempt,
            artifactNodeId: nodeId,
            checkpointKind: 'browser_login',
            ...(typeof mark.payload['browserSessionId'] === 'string'
              ? { browserSessionId: mark.payload['browserSessionId'] }
              : {}),
            ...(typeof mark.payload['profileKey'] === 'string'
              ? { profileKey: mark.payload['profileKey'] }
              : {}),
            ...(typeof mark.payload['reason'] === 'string'
              ? { reason: mark.payload['reason'] }
              : {}),
            ...(typeof mark.payload['loginUrl'] === 'string'
              ? { loginUrl: mark.payload['loginUrl'] }
              : {}),
            ...(typeof mark.payload['currentUrl'] === 'string'
              ? { currentUrl: mark.payload['currentUrl'] }
              : {}),
            ...(typeof mark.payload['stepLabel'] === 'string'
              ? { stepLabel: mark.payload['stepLabel'] }
              : {}),
            ...(typeof mark.payload['profileDisplayName'] === 'string'
              ? { profileDisplayName: mark.payload['profileDisplayName'] }
              : {}),
            ...(typeof mark.payload['waitTimeoutSec'] === 'number'
              ? { waitTimeoutSec: mark.payload['waitTimeoutSec'] }
              : {}),
            ...(typeof mark.payload['deadlineAt'] === 'string'
              ? { deadlineAt: mark.payload['deadlineAt'] }
              : {}),
            ...(suspended ? { suspended: true } : {}),
          });
          continue;
        }

        // Ordinary approval checkpoint: only an artifact node can carry one.
        if (!isArtifactNode(node)) continue;
        if (answered) continue;
        pending.push({
          runId: run.id,
          nodeId,
          attempt: mark.attempt,
          artifactNodeId: node.id,
        });
      }
    }

    const response: ListPendingApprovalsResponse = { approvals: pending };
    return c.json(response);
  });
}
