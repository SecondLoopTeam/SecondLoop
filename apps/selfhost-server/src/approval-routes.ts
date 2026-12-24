import type { Hono } from 'hono';
import { and, eq } from 'drizzle-orm';
import { approvals, runs } from '@secondloop/db/schema';
import type {
  BrowserCheckpointKind,
  CanvasStreamEvent,
  GraphIR,
  ListPendingApprovalsResponse,
  PendingApproval,
} from '@secondloop/core';
import { isArtifactNode, sanitizeAuthWallEvidence } from '@secondloop/core';
import type { Dependencies } from './deps.js';

/**
 * Nodes parked on a checkpoint right now, across every run of one workflow.
 *
 * "Parked" is derived from the event log rather than from a status column: the interpreter
 * emits `checkpoint_waiting` when it stops and the approval row is what answers it, so a
 * node is pending exactly when it has the former and not the latter. Reading a stored
 * status would go stale the moment a decision arrived out of band.
 *
 * Two families of checkpoint share this aggregation:
 *
 * - The ordinary artifact checkpoint — the interpreter emits it against an artifact node and
 *   the operator answers with an approval row.
 * - The browser intervention checkpoints (`browser_login`, `local_network_access`,
 *   `sensitive_action`) — the MCP gateway publishes them against the *step* node and the
 *   operator answers through the Live View / decision dialogs. They must NOT be dropped by
 *   the "artifact nodes only" filter below (the plan's §8.2 exact-alignment note), or the
 *   top-bar badge silently under-reports them. An in-place answer publishes a
 *   `checkpoint_resolved` event, which clears the pending entry immediately.
 */

/** Kinds that end a node's current phase; a checkpoint before one of these is resolved. */
const TERMINAL_EVENT_KINDS = new Set<CanvasStreamEvent['kind']>([
  'artifact_ready',
  'node_failed',
  'node_aborted',
  'node_skipped',
]);

/** Every kind of browser intervention checkpoint (all parked on the *step* node). */
const BROWSER_CHECKPOINT_KINDS: ReadonlySet<string> = new Set([
  'browser_login',
  'local_network_access',
  'sensitive_action',
  'account_selection',
  // Issue #57 M5: slider/captcha "安全验证" handoff.
  'challenge',
]);

/** Fields shared by every browser checkpoint, plus the per-kind whitelist. */
const BROWSER_COMMON_FIELDS = [
  'checkpointId',
  'browserSessionId',
  'profileKey',
  'reason',
  'currentUrl',
  'stepLabel',
  'siteDomain',
  'waitTimeoutSec',
  'deadlineAt',
] as const;

const BROWSER_KIND_FIELDS: Record<BrowserCheckpointKind, readonly string[]> = {
  browser_login: ['loginUrl', 'profileDisplayName', 'hint'],
  local_network_access: ['origin', 'host', 'port', 'protocol'],
  sensitive_action: ['action', 'targetSite', 'intent', 'elementSummary'],
  // `candidates` is an array, projected separately below (not a string/number field).
  account_selection: [],
  // Issue #57 M5: the slider/captcha `challenge` handoff carries its detected cue so the
  // pending drawer can name it.
  challenge: ['hint', 'challengeKind', 'vendor', 'confidence', 'frameUrl'],
};

/**
 * Project a persisted checkpoint payload onto the `PendingApproval` fields its kind allows.
 *
 * Whitelisting per kind keeps a `browser_login` from carrying origin/action fields (and vice
 * versa) even if a payload was hand-edited or left over from an older shape.
 */
function browserPendingFields(
  kind: BrowserCheckpointKind,
  payload: Record<string, unknown>,
): Partial<PendingApproval> {
  const fields: Record<string, unknown> = { checkpointKind: kind };
  for (const key of [...BROWSER_COMMON_FIELDS, ...BROWSER_KIND_FIELDS[kind]]) {
    // `authWallEvidence` is an object and MUST only ever come from the sanitizer below; never
    // let the generic string/number copy pass a raw value through.
    if (key === 'authWallEvidence') continue;
    const value = payload[key];
    if (typeof value === 'string' || typeof value === 'number') fields[key] = value;
  }
  if (payload['suspended'] === true) fields['suspended'] = true;
  // The multi-account picker needs the real candidates; carry them through as-is (metadata only).
  if (kind === 'account_selection' && Array.isArray(payload['candidates'])) {
    fields['candidates'] = payload['candidates'];
  }
  // Issue #107 Wave 0: auth-wall evidence is an object, so the string|number loop above would
  // drop it. Project only its sanitised, whitelisted form so a hand-edited payload cannot leak
  // raw page text / input values through the pending-approval surface.
  if (
    (kind === 'browser_login' || kind === 'challenge') &&
    payload['authWallEvidence'] !== undefined
  ) {
    const sanitized = sanitizeAuthWallEvidence(payload['authWallEvidence']);
    if (sanitized !== undefined) fields['authWallEvidence'] = sanitized;
  }
  return fields as Partial<PendingApproval>;
}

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
      // In-place decisions publish `checkpoint_resolved`; remember the latest resolution per
      // explicit checkpointId and per (node, attempt, kind) so a waiting mark older than the
      // resolution is dropped immediately, even before the step produces any artifact.
      const resolvedByCheckpointId = new Map<string, number>();
      const resolvedByNodeAttemptKind = new Map<string, number>();
      for (const event of events) {
        // `checkpoint_resolved` is a new event kind; compare as string so this module also
        // reads logs written before the union gained it.
        const eventKind = event.kind as string;
        if (eventKind === 'checkpoint_resolved') {
          const payload = event.payload ?? {};
          const resolvedId = payload['checkpointId'];
          if (typeof resolvedId === 'string' && resolvedId !== '') {
            const previous = resolvedByCheckpointId.get(resolvedId) ?? 0;
            if (event.seq > previous) resolvedByCheckpointId.set(resolvedId, event.seq);
          }
          const resolvedKind = payload['checkpointKind'];
          if (typeof resolvedKind === 'string' && BROWSER_CHECKPOINT_KINDS.has(resolvedKind)) {
            const resolvedNodeId =
              typeof payload['nodeId'] === 'string' ? payload['nodeId'] : event.nodeId;
            const resolvedAttempt =
              typeof payload['attempt'] === 'number' ? payload['attempt'] : event.attempt;
            const resolvedKey = `${resolvedNodeId}#${resolvedAttempt}#${resolvedKind}`;
            const previous = resolvedByNodeAttemptKind.get(resolvedKey) ?? 0;
            if (event.seq > previous) resolvedByNodeAttemptKind.set(resolvedKey, event.seq);
          }
        } else if (event.kind === 'checkpoint_waiting') {
          // Key by (node, item, attempt): one node can park several items at once, and a
          // decision for one item must not mark a sibling as answered.
          const key = `${event.nodeId}\u0000${event.itemKey ?? ''}\u0000${event.attempt}`;
          waiting.set(key, { attempt: event.attempt, seq: event.seq, payload: event.payload });
        } else if (TERMINAL_EVENT_KINDS.has(event.kind)) {
          const current = terminalSeqByNode.get(event.nodeId) ?? 0;
          if (event.seq > current) terminalSeqByNode.set(event.nodeId, event.seq);
        }
      }
      const decidedKeys = new Set(
        decided.map((row) => `${row.nodeId}\u0000${row.itemKey ?? ''}\u0000${row.attempt}`),
      );

      const graph = run.graphSnapshot as GraphIR;
      for (const [key, mark] of waiting) {
        const parts = key.split('\u0000');
        const nodeId = parts[0] ?? key;
        const waitingItemKey = parts[1] === undefined || parts[1] === '' ? undefined : parts[1];
        const node = graph.nodes.find((candidate) => candidate.id === nodeId);
        if (node === undefined) continue;
        const answered = decidedKeys.has(key);

        const checkpointKind = mark.payload['checkpointKind'];
        const browserKind =
          typeof checkpointKind === 'string' && BROWSER_CHECKPOINT_KINDS.has(checkpointKind)
            ? (checkpointKind as BrowserCheckpointKind)
            : undefined;
        const suspended = mark.payload['suspended'] === true;
        // Only a suspended browser_login may outlive its run (path B: the container is gone
        // and the operator logs in later). A local-network or sensitive-action wait resolves
        // deny/cancel in place on timeout, so a suspended variant of those kinds is a dead
        // checkpoint and is never surfaced.
        if (suspended && browserKind !== undefined && browserKind !== 'browser_login') {
          continue;
        }
        // An ended run may only surface a *suspended* browser_login; every other checkpoint
        // on it is dead weight an operator could "approve" into a failed run.
        if (runEnded && !(browserKind === 'browser_login' && suspended)) {
          continue;
        }
        if (browserKind !== undefined) {
          // A browser checkpoint is parked on a *step* node (before the output exists), so it
          // is not filtered to artifact nodes. All three kinds share this derivation.
          // An explicit in-place decision publishes `checkpoint_resolved`; that clears the
          // pending entry immediately, without waiting for the step to fill its artifact.
          const checkpointId =
            typeof mark.payload['checkpointId'] === 'string' && mark.payload['checkpointId'] !== ''
              ? mark.payload['checkpointId']
              : undefined;
          const resolvedByEvent =
            (checkpointId !== undefined &&
              (resolvedByCheckpointId.get(checkpointId) ?? 0) > mark.seq) ||
            (resolvedByNodeAttemptKind.get(`${nodeId}#${mark.attempt}#${browserKind}`) ?? 0) >
              mark.seq;
          if (resolvedByEvent) continue;
          // Path A fallback: the operator answered in place and the step went on to fill the
          // artifact its `step_to_artifact` edge points at. That later terminal event is also
          // a resolution; there is no approval row on the in-place path.
          const producedIds = graph.edges
            .filter((edge) => edge.source === nodeId && edge.direction === 'step_to_artifact')
            .map((edge) => edge.target);
          const resolvedInPlace =
            !suspended && producedIds.some((id) => (terminalSeqByNode.get(id) ?? 0) > mark.seq);
          if (answered || resolvedInPlace) continue;
          pending.push({
            runId: run.id,
            nodeId,
            attempt: mark.attempt,
            artifactNodeId: nodeId,
            ...(waitingItemKey === undefined ? {} : { itemKey: waitingItemKey }),
            ...browserPendingFields(browserKind, mark.payload),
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
          ...(waitingItemKey === undefined ? {} : { itemKey: waitingItemKey }),
        });
      }
    }

    const response: ListPendingApprovalsResponse = { approvals: pending };
    return c.json(response);
  });
}
