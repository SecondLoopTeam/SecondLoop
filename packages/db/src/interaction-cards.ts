import type {
  CreatePendingInteractionCardParams,
  InteractionCardRecord,
  InteractionCardScope,
  InteractionCardStatus,
  InteractionCardSettlePatch,
  ListInteractionCardsQuery,
} from '@secondloop/core';
import { and, desc, eq, gt, inArray, isNotNull, isNull, lt, or, sql } from 'drizzle-orm';
import type { PgDatabase } from 'drizzle-orm/pg-core';
import { randomUUID } from 'node:crypto';
import { agentInteractionCards } from './schema.js';

/**
 * Drizzle data access for the standard interaction cards (Issue #95 WP0).
 *
 * A card is a single row whose `status` column is the persisted state machine
 * (`pending → submitting → answered/applied/skipped`, with `superseded`/`expired` side exits).
 * The partial unique index `agent_interaction_cards_live_key_idx` (see schema.ts) enforces "at
 * most one live card per conversation/node"; `createPendingInteractionCard` proactively
 * supersedes the previous live card inside the same transaction so the normal path never trips
 * the index, and one retry covers the rare concurrent-insert race (23505).
 *
 * All update helpers are CAS (`WHERE status IN (...) RETURNING`), so a double-click or a second
 * tab can never settle the same card twice. Terminal cards keep a 24h TTL (`prune` removes them),
 * mirroring `step_edit_tasks`.
 */

export type InteractionCardDb = PgDatabase<any>;

/** Terminal cards keep their payload + timeline for 24h before `prune` removes them. */
export const INTERACTION_CARD_TERMINAL_TTL_MS = 24 * 60 * 60 * 1000;

/** The statuses a card can legitimately occupy while still "live" (indexed by the partial unique index). */
export const INTERACTION_CARD_LIVE_STATUSES: readonly InteractionCardStatus[] = ['pending', 'submitting'];

type InteractionCardRow = typeof agentInteractionCards.$inferSelect;

function toRecord(row: InteractionCardRow): InteractionCardRecord {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    graphId: row.graphId,
    scope: row.scope as InteractionCardScope,
    kind: row.kind as InteractionCardRecord['kind'],
    version: row.version,
    status: row.status as InteractionCardStatus,
    conversationKey: row.conversationKey,
    nodeId: row.nodeId ?? null,
    taskId: row.taskId ?? null,
    runId: row.runId ?? null,
    toolCallId: row.toolCallId ?? null,
    payload: row.payload,
    response: row.response ?? null,
    answerSummary: row.answerSummary ?? null,
    proposalId: row.proposalId ?? null,
    appliedRevision: row.appliedRevision ?? null,
    rerunId: row.rerunId ?? null,
    errorMessage: row.errorMessage ?? null,
    submittingAt: row.submittingAt ?? null,
    consumedAt: row.consumedAt ?? null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    expiresAt: row.expiresAt ?? null,
  };
}

function isUniqueViolation(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === '23505';
}

/** `COALESCE(node_id,'')` equality used both by the live-key lookup and the live-key index. */
function sameNode(nodeId: string | null | undefined): ReturnType<typeof sql> {
  return sql`COALESCE(${agentInteractionCards.nodeId}, '') = COALESCE(${nodeId ?? null}, '')`;
}

/** Supersede every live card for one conversation/node (shared by create + free-text interrupt). */
async function supersedeLiveCards(
  tx: InteractionCardDb,
  params: {
    workspaceId: string;
    graphId: string;
    scope: InteractionCardScope;
    conversationKey: string;
    nodeId?: string | null;
  },
  nowMs: number,
): Promise<void> {
  await tx
    .update(agentInteractionCards)
    .set({
      status: 'superseded',
      updatedAt: nowMs,
      // P1-1: a superseded card is terminal and MUST carry a TTL so `pruneInteractionCards`
      // eventually removes it; otherwise every "new card replaces old" / free-text interrupt
      // leaves an immortal row and the card table grows without bound.
      expiresAt: nowMs + INTERACTION_CARD_TERMINAL_TTL_MS,
    })
    .where(
      and(
        eq(agentInteractionCards.workspaceId, params.workspaceId),
        eq(agentInteractionCards.graphId, params.graphId),
        eq(agentInteractionCards.scope, params.scope),
        eq(agentInteractionCards.conversationKey, params.conversationKey),
        sameNode(params.nodeId),
        inArray(agentInteractionCards.status, [...INTERACTION_CARD_LIVE_STATUSES]),
      ),
    );
}

/**
 * Create a new `pending` card, superseding the previous live card for the same conversation/node
 * in the same transaction. Retries once on a 23505 race (a concurrent insert won the unique index).
 *
 * P2-5: on the retry path the whole transaction (including `supersedeLiveCards`) re-runs, so a
 * concurrent card that just won the index is also superseded — final state is this transaction's
 * card (the documented "new replaces old" semantics). This is intentional; callers must not treat
 * a concurrent create as a durable second card.
 */
export async function createPendingInteractionCard(
  db: InteractionCardDb,
  params: CreatePendingInteractionCardParams,
  nowMs: number,
): Promise<InteractionCardRecord> {
  const graphId = params.graphId ?? '';
  const id = randomUUID();
  const run = async (): Promise<InteractionCardRecord> =>
    db.transaction(async (tx) => {
      await supersedeLiveCards(tx as unknown as InteractionCardDb, {
        workspaceId: params.workspaceId,
        graphId,
        scope: params.scope,
        conversationKey: params.conversationKey,
        nodeId: params.nodeId ?? null,
      }, nowMs);
      await tx.insert(agentInteractionCards).values({
        id,
        workspaceId: params.workspaceId,
        graphId,
        scope: params.scope,
        kind: params.payload.kind,
        version: params.payload.version,
        status: 'pending',
        conversationKey: params.conversationKey,
        nodeId: params.nodeId ?? null,
        taskId: params.taskId ?? null,
        runId: params.runId ?? null,
        toolCallId: params.toolCallId ?? null,
        payload: params.payload,
        response: null,
        answerSummary: null,
        proposalId: null,
        appliedRevision: null,
        rerunId: null,
        errorMessage: null,
        submittingAt: null,
        consumedAt: null,
        createdAt: nowMs,
        updatedAt: nowMs,
        expiresAt: null,
      });
      const rows = await tx.select().from(agentInteractionCards).where(eq(agentInteractionCards.id, id)).limit(1);
      const row = rows[0];
      if (row === undefined) throw new Error(`interaction card ${id} vanished right after insert`);
      return toRecord(row);
    });

  try {
    return await run();
  } catch (error) {
    if (isUniqueViolation(error)) return run();
    throw error;
  }
}

/** One card by id within a workspace (cross-workspace/absent → null, never leaks existence). */
export async function getInteractionCard(
  db: InteractionCardDb,
  workspaceId: string,
  id: string,
): Promise<InteractionCardRecord | null> {
  const rows = await db
    .select()
    .from(agentInteractionCards)
    .where(and(eq(agentInteractionCards.workspaceId, workspaceId), eq(agentInteractionCards.id, id)))
    .limit(1);
  const row = rows[0];
  return row === undefined ? null : toRecord(row);
}

/** The single live card for one conversation/node, or null. */
export async function findLiveInteractionCardForConversation(
  db: InteractionCardDb,
  workspaceId: string,
  graphId: string,
  scope: InteractionCardScope,
  conversationKey: string,
  nodeId?: string | null,
): Promise<InteractionCardRecord | null> {
  const rows = await db
    .select()
    .from(agentInteractionCards)
    .where(
      and(
        eq(agentInteractionCards.workspaceId, workspaceId),
        eq(agentInteractionCards.graphId, graphId),
        eq(agentInteractionCards.scope, scope),
        eq(agentInteractionCards.conversationKey, conversationKey),
        sameNode(nodeId ?? null),
        inArray(agentInteractionCards.status, [...INTERACTION_CARD_LIVE_STATUSES]),
      ),
    )
    .orderBy(desc(agentInteractionCards.updatedAt))
    .limit(1);
  const row = rows[0];
  return row === undefined ? null : toRecord(row);
}

/** Filtered card list (default: active cards = pending/submitting/answered within TTL). */
export async function listInteractionCards(
  db: InteractionCardDb,
  query: ListInteractionCardsQuery,
  nowMs: number,
): Promise<InteractionCardRecord[]> {
  const conditions = [eq(agentInteractionCards.workspaceId, query.workspaceId)];
  if (query.graphId !== undefined) conditions.push(eq(agentInteractionCards.graphId, query.graphId));
  if (query.scope !== undefined) conditions.push(eq(agentInteractionCards.scope, query.scope));
  if (query.conversationKey !== undefined) conditions.push(eq(agentInteractionCards.conversationKey, query.conversationKey));
  if (query.taskId !== undefined) conditions.push(eq(agentInteractionCards.taskId, query.taskId));

  if (query.status === undefined || query.status === 'active') {
    conditions.push(inArray(agentInteractionCards.status, ['pending', 'submitting', 'answered']));
    conditions.push(or(isNull(agentInteractionCards.expiresAt), gt(agentInteractionCards.expiresAt, nowMs))!);
  } else if (query.status !== 'all') {
    conditions.push(eq(agentInteractionCards.status, query.status));
  }

  const limit = Math.min(Math.max(query.limit ?? 50, 1), 50);
  const rows = await db
    .select()
    .from(agentInteractionCards)
    .where(and(...conditions))
    .orderBy(desc(agentInteractionCards.updatedAt))
    .limit(limit);
  return rows.map(toRecord);
}

function statusSet(
  status: InteractionCardStatus,
  patch: InteractionCardSettlePatch | undefined,
  nowMs: number,
): Record<string, unknown> {
  const set: Record<string, unknown> = { status, updatedAt: nowMs };
  if (patch !== undefined) {
    if ('response' in patch) set['response'] = patch.response ?? null;
    if ('answerSummary' in patch) set['answerSummary'] = patch.answerSummary ?? null;
    if ('proposalId' in patch) set['proposalId'] = patch.proposalId ?? null;
    if ('appliedRevision' in patch) set['appliedRevision'] = patch.appliedRevision ?? null;
    if ('rerunId' in patch) set['rerunId'] = patch.rerunId ?? null;
    if ('errorMessage' in patch) set['errorMessage'] = patch.errorMessage ?? null;
  }
  return set;
}

/**
 * CAS a card into a new status from an allowed set of prior statuses, optionally writing the narrow
 * settle patch. Returns the updated record, or null when no row matched (concurrent/state mismatch).
 */
export async function transitionInteractionCard(
  db: InteractionCardDb,
  id: string,
  toStatus: InteractionCardStatus,
  fromStatuses: readonly InteractionCardStatus[],
  patch: InteractionCardSettlePatch | undefined,
  nowMs: number,
): Promise<InteractionCardRecord | null> {
  const set = statusSet(toStatus, patch, nowMs);
  // A settled/skipped/expired card carries a terminal TTL; live cards clear it.
  if (toStatus === 'pending' || toStatus === 'submitting') set['expiresAt'] = null;
  else set['expiresAt'] = nowMs + INTERACTION_CARD_TERMINAL_TTL_MS;
  if (toStatus === 'submitting') set['submittingAt'] = nowMs;
  const rows = await db
    .update(agentInteractionCards)
    .set(set)
    .where(and(eq(agentInteractionCards.id, id), inArray(agentInteractionCards.status, [...fromStatuses])))
    .returning();
  const row = rows[0];
  return row === undefined ? null : toRecord(row);
}

/** `pending → submitting` (records the submit lease stamp). */
export async function claimInteractionCardForSubmit(
  db: InteractionCardDb,
  id: string,
  nowMs: number,
): Promise<InteractionCardRecord | null> {
  return transitionInteractionCard(db, id, 'submitting', ['pending'], undefined, nowMs);
}

/** `submitting → answered`, persisting the normalized answer + summary. */
export async function settleInteractionCardAnswer(
  db: InteractionCardDb,
  id: string,
  patch: InteractionCardSettlePatch,
  nowMs: number,
): Promise<InteractionCardRecord | null> {
  return transitionInteractionCard(db, id, 'answered', ['submitting'], patch, nowMs);
}

/** `submitting → applied` for a `skill_diff_confirm` action that actually changed the draft. */
export async function markInteractionCardApplied(
  db: InteractionCardDb,
  id: string,
  patch: InteractionCardSettlePatch,
  nowMs: number,
): Promise<InteractionCardRecord | null> {
  return transitionInteractionCard(db, id, 'applied', ['submitting'], patch, nowMs);
}

/** `pending|submitting → skipped` (the universal skip). */
export async function skipInteractionCard(
  db: InteractionCardDb,
  id: string,
  nowMs: number,
): Promise<InteractionCardRecord | null> {
  return transitionInteractionCard(db, id, 'skipped', ['pending', 'submitting'], undefined, nowMs);
}

/** `submitting → pending` when an action failed (writes the human-readable reason). */
export async function revertInteractionCardToPending(
  db: InteractionCardDb,
  id: string,
  errorMessage: string,
  nowMs: number,
): Promise<InteractionCardRecord | null> {
  return transitionInteractionCard(db, id, 'pending', ['submitting'], { errorMessage }, nowMs);
}

/** Free-text interrupt / new card: supersede every live card in a conversation. Returns affected rows. */
export async function supersedePendingForConversation(
  db: InteractionCardDb,
  workspaceId: string,
  graphId: string,
  scope: InteractionCardScope,
  conversationKey: string,
  nowMs: number,
): Promise<number> {
  const changed = await db
    .update(agentInteractionCards)
    .set({
      status: 'superseded',
      updatedAt: nowMs,
      // P1-1: supersede is terminal — stamp a TTL so `pruneInteractionCards` can remove it.
      expiresAt: nowMs + INTERACTION_CARD_TERMINAL_TTL_MS,
    })
    .where(
      and(
        eq(agentInteractionCards.workspaceId, workspaceId),
        eq(agentInteractionCards.graphId, graphId),
        eq(agentInteractionCards.scope, scope),
        eq(agentInteractionCards.conversationKey, conversationKey),
        inArray(agentInteractionCards.status, [...INTERACTION_CARD_LIVE_STATUSES]),
      ),
    )
    .returning({ id: agentInteractionCards.id });
  return changed.length;
}

/** Expire every live card bound to a task when the task settles (so refresh never shows a dead card). */
export async function expireCardsForTask(db: InteractionCardDb, taskId: string, nowMs: number): Promise<number> {
  const changed = await db
    .update(agentInteractionCards)
    .set({ status: 'expired', updatedAt: nowMs, expiresAt: nowMs + INTERACTION_CARD_TERMINAL_TTL_MS })
    .where(
      and(
        eq(agentInteractionCards.taskId, taskId),
        inArray(agentInteractionCards.status, [...INTERACTION_CARD_LIVE_STATUSES]),
      ),
    )
    .returning({ id: agentInteractionCards.id });
  return changed.length;
}

/** Delete cards past their terminal TTL; returns the number removed. */
export async function pruneInteractionCards(db: InteractionCardDb, nowMs: number): Promise<number> {
  const removed = await db
    .delete(agentInteractionCards)
    .where(and(isNotNull(agentInteractionCards.expiresAt), lt(agentInteractionCards.expiresAt, nowMs)))
    .returning({ id: agentInteractionCards.id });
  return removed.length;
}
