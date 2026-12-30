import type { Hono } from 'hono';
import { and, eq } from 'drizzle-orm';
import { approvals, runs } from '@secondloop/db/schema';
import type {
  BrowserCheckpointKind,
  CanvasStreamEvent,
  GraphIR,
  ListPendingApprovalsResponse,
  PendingApproval,
  StepCheckpointKind,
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

/** Step-control checkpoints (Issue #23 / #203): stall reports and operator takeover handoffs. */
const STEP_CHECKPOINT_KINDS: ReadonlySet<string> = new Set<StepCheckpointKind>([
  'stalled',
  'operator_takeover',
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

/**
 * Project a step-level checkpoint (`stalled` / `operator_takeover`) without routing it through
 * the browser-only whitelist. Carries only the step-control fields the approval surface needs.
 */
function stepPendingFields(
  kind: StepCheckpointKind,
  payload: Record<string, unknown>,
  fallbackStepLabel: string | undefined,
): Partial<PendingApproval> {
  const fields: Record<string, unknown> = { checkpointKind: kind };
  const reason =
    typeof payload['reason'] === 'string' && payload['reason'] !== ''
      ? payload['reason']
      : typeof payload['stallReason'] === 'string' && payload['stallReason'] !== ''
        ? payload['stallReason']
        : undefined;
  if (reason !== undefined) fields['reason'] = reason;
  for (const key of ['hint', 'stepLabel', 'browserSessionId'] as const) {
    const value = payload[key];
    if (typeof value === 'string' && value !== '') fields[key] = value;
  }
  if (fields['stepLabel'] === undefined && fallbackStepLabel !== undefined && fallbackStepLabel !== '') {
    fields['stepLabel'] = fallbackStepLabel;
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

      // Per (node, item, attempt): a later attempt re-opens the same checkpoint, and sibling
      // items of one node each keep their own pending mark (Issue #158 P1-1).
      const waiting = new Map<string, CheckpointMark>();
      interface ResolvedCheckpointMark {
        seq: number;
        nodeId: string;
        itemKey?: string;
        attempt: number;
        kind?: BrowserCheckpointKind | StepCheckpointKind;
        checkpointId?: string;
      }
      interface TerminalMark {
        seq: number;
        nodeId: string;
        itemKey?: string;
        attempt: number;
      }
      const resolvedMarks: ResolvedCheckpointMark[] = [];
      const terminalEvents: TerminalMark[] = [];
      const eventItemKeyOf = (event: CanvasStreamEvent): string | undefined => {
        if (typeof event.itemKey === 'string' && event.itemKey !== '') return event.itemKey;
        const payloadKey = event.payload?.['itemKey'];
        return typeof payloadKey === 'string' && payloadKey !== '' ? payloadKey : undefined;
      };
      for (const event of events) {
        const eventKind = event.kind as string;
        if (eventKind === 'checkpoint_resolved') {
          const payload = event.payload ?? {};
          const resolvedNodeId =
            typeof payload['nodeId'] === 'string' && payload['nodeId'] !== ''
              ? payload['nodeId']
              : event.nodeId;
          const resolvedAttempt =
            typeof payload['attempt'] === 'number' ? payload['attempt'] : event.attempt;
          const resolvedKind = payload['checkpointKind'];
          const resolvedId = payload['checkpointId'];
          resolvedMarks.push({
            seq: event.seq,
            nodeId: resolvedNodeId,
            ...(eventItemKeyOf(event) === undefined ? {} : { itemKey: eventItemKeyOf(event) }),
            attempt: resolvedAttempt,
            ...(typeof resolvedKind === 'string' &&
            BROWSER_CHECKPOINT_KINDS.has(resolvedKind)
              ? { kind: resolvedKind as BrowserCheckpointKind }
              : typeof resolvedKind === 'string' && STEP_CHECKPOINT_KINDS.has(resolvedKind)
                ? { kind: resolvedKind as StepCheckpointKind }
                : {}),
            ...(typeof resolvedId === 'string' && resolvedId !== ''
              ? { checkpointId: resolvedId }
              : {}),
          });
        } else if (event.kind === 'checkpoint_waiting') {
          const eventItemKey = eventItemKeyOf(event);
          const key = `${event.nodeId}\u0000${eventItemKey ?? ''}\u0000${event.attempt}`;
          waiting.set(key, { attempt: event.attempt, seq: event.seq, payload: event.payload });
        } else if (TERMINAL_EVENT_KINDS.has(event.kind)) {
          const eventItemKey = eventItemKeyOf(event);
          terminalEvents.push({
            seq: event.seq,
            nodeId: event.nodeId,
            ...(eventItemKey === undefined ? {} : { itemKey: eventItemKey }),
            attempt: event.attempt,
          });
        }
      }
      const waitingEntries = [...waiting.entries()].map(([key, mark]) => {
        const parts = key.split('\u0000');
        return {
          key,
          nodeId: parts[0] ?? key,
          itemKey: parts[1] === undefined || parts[1] === '' ? undefined : parts[1],
          attempt: mark.attempt,
          mark,
        };
      });
      const browserKindOfMark = (mark: CheckpointMark): BrowserCheckpointKind | undefined => {
        const kind = mark.payload['checkpointKind'];
        return typeof kind === 'string' && BROWSER_CHECKPOINT_KINDS.has(kind)
          ? (kind as BrowserCheckpointKind)
          : undefined;
      };
      const stepKindOfMark = (mark: CheckpointMark): StepCheckpointKind | undefined => {
        const kind = mark.payload['checkpointKind'];
        return typeof kind === 'string' && STEP_CHECKPOINT_KINDS.has(kind)
          ? (kind as StepCheckpointKind)
          : undefined;
      };
      const checkpointIdOfMark = (mark: CheckpointMark): string | undefined => {
        const id = mark.payload['checkpointId'];
        return typeof id === 'string' && id !== '' ? id : undefined;
      };
      const matchingWaitingCount = (
        predicate: (candidate: (typeof waitingEntries)[number]) => boolean,
      ): number => waitingEntries.filter(predicate).length;
      const decidedKeys = new Set(
        decided.map((row) => `${row.nodeId}\u0000${row.itemKey ?? ''}\u0000${row.attempt}`),
      );
      /**
       * Whether a later `checkpoint_resolved` event already cleared this wait.
       *
       * Shared by browser and step checkpoints so a stale event can never fall back to a
       * kind/item match when both sides carry distinct `checkpointId`s.
       */
      const resolvedByEventFor = (input: {
        nodeId: string;
        attempt: number;
        waitingItemKey: string | undefined;
        mark: CheckpointMark;
        kind: BrowserCheckpointKind | StepCheckpointKind;
        kindOfMark: (
          candidate: CheckpointMark,
        ) => BrowserCheckpointKind | StepCheckpointKind | undefined;
      }): boolean => {
        const { nodeId, attempt, waitingItemKey, mark, kind, kindOfMark } = input;
        const checkpointId = checkpointIdOfMark(mark);
        return resolvedMarks.some((resolved) => {
          if (resolved.seq <= mark.seq) return false;
          if (resolved.nodeId !== nodeId || resolved.attempt !== attempt) return false;
          if (checkpointId !== undefined && resolved.checkpointId === checkpointId) {
            if (resolved.itemKey !== undefined) {
              return waitingItemKey !== undefined && resolved.itemKey === waitingItemKey;
            }
            if (waitingItemKey === undefined) return true;
            // A legacy resolution without itemKey only clears an item when it uniquely
            // identifies one sibling; ambiguous siblings must stay pending.
            return (
              matchingWaitingCount(
                (candidate) =>
                  candidate.nodeId === nodeId &&
                  candidate.attempt === attempt &&
                  checkpointIdOfMark(candidate.mark) === checkpointId,
              ) === 1
            );
          }
          // A delayed resolution for checkpoint A must not clear a newer wait B when both
          // carry distinct ids, even if node/attempt/item/kind match.
          if (
            checkpointId !== undefined &&
            resolved.checkpointId !== undefined &&
            resolved.checkpointId !== checkpointId
          ) {
            return false;
          }
          if (resolved.kind === undefined || resolved.kind !== kind) return false;
          if (resolved.itemKey !== undefined) {
            return waitingItemKey !== undefined && resolved.itemKey === waitingItemKey;
          }
          if (waitingItemKey === undefined) return true;
          return (
            matchingWaitingCount(
              (candidate) =>
                candidate.nodeId === nodeId &&
                candidate.attempt === attempt &&
                kindOfMark(candidate.mark) === kind,
            ) === 1
          );
        });
      };

      const graph = run.graphSnapshot as GraphIR;
      for (const entry of waitingEntries) {
        const { key, nodeId, itemKey: waitingItemKey, mark } = entry;
        const node = graph.nodes.find((candidate) => candidate.id === nodeId);
        if (node === undefined) continue;
        const answered = decidedKeys.has(key);

        const browserKind = browserKindOfMark(mark);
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
          const resolvedByEvent = resolvedByEventFor({
            nodeId,
            attempt: mark.attempt,
            waitingItemKey,
            mark,
            kind: browserKind,
            kindOfMark: browserKindOfMark,
          });
          if (resolvedByEvent) continue;
          // Path A fallback: the operator answered in place and the step went on to fill the
          // artifact its `step_to_artifact` edge points at. Match the produced artifact node
          // plus itemKey and attempt so one sibling's artifact never clears another's wait.
          const producedIds = new Set(
            graph.edges
              .filter((edge) => edge.source === nodeId && edge.direction === 'step_to_artifact')
              .map((edge) => edge.target),
          );
          const resolvedInPlace =
            !suspended &&
            terminalEvents.some((terminal) => {
              if (terminal.seq <= mark.seq || !producedIds.has(terminal.nodeId)) return false;
              if (terminal.attempt > 0 && terminal.attempt !== mark.attempt) return false;
              if (terminal.itemKey !== undefined) {
                return waitingItemKey !== undefined && terminal.itemKey === waitingItemKey;
              }
              if (waitingItemKey === undefined) return true;
              return (
                matchingWaitingCount(
                  (candidate) =>
                    candidate.nodeId === nodeId && candidate.attempt === mark.attempt,
                ) === 1
              );
            });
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

        const stepKind = stepKindOfMark(mark);
        if (stepKind !== undefined) {
          // Step-control checkpoints are parked on a *step* node; keep them out of the
          // browser whitelist and out of the artifact-only branch below.
          if (node.nodeType !== 'step') continue;
          const resolvedByEvent = resolvedByEventFor({
            nodeId,
            attempt: mark.attempt,
            waitingItemKey,
            mark,
            kind: stepKind,
            kindOfMark: stepKindOfMark,
          });
          const endedAfterWait = terminalEvents.some((terminal) => {
            if (terminal.seq <= mark.seq) return false;
            if (terminal.nodeId !== nodeId || terminal.attempt !== mark.attempt) return false;
            if (terminal.itemKey !== undefined) {
              return waitingItemKey !== undefined && terminal.itemKey === waitingItemKey;
            }
            return waitingItemKey === undefined;
          });
          if (answered || resolvedByEvent || endedAfterWait) continue;
          pending.push({
            runId: run.id,
            nodeId,
            attempt: mark.attempt,
            artifactNodeId: nodeId,
            ...(waitingItemKey === undefined ? {} : { itemKey: waitingItemKey }),
            ...stepPendingFields(stepKind, mark.payload, node.label),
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
