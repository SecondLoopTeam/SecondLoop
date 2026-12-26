import { and, count, desc, eq, inArray, isNotNull, lt, lte, or } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { approvals, runs, skillRunInsights } from '@secondloop/db/schema';
import type {
  BlackboardSnapshot,
  GraphIR,
  ListRunsResponse,
  RunHistoryEntry,
} from '@secondloop/core';
import { entryArtifactIds } from '@secondloop/core';
import {
  normalizeBlackboard,
  SECRET_MASK_LABEL,
  secretParamKeys,
} from '@secondloop/core';
import type { Dependencies } from './deps.js';
import { checkpointResolvedByEvents, deriveStatusFromEvents, eventItemKey } from './run-status.js';

/**
 * Run history: one workflow's runs, newest first, as a page.
 *
 * Kept out of `routes.ts` because it is the only list route that needs three reads per row
 * (the frozen graph, the event log, the approval rows) and inlining that into the route
 * table would bury the two interesting decisions — what "pending" means, and what an entry
 * digest is — among a dozen unrelated handlers.
 */

/** A short digest of the material a run started from, for the history switcher. */
export function describeEntry(graph: GraphIR, blackboard: BlackboardSnapshot): string {
  // The blackboard is the shared material every run reads, so its keys are the honest
  // answer to "what was this run about". A sensitive parameter never contributes its value —
  // only its key plus the mask — so the digest can never leak a plaintext into the run list.
  const snapshot = normalizeBlackboard(blackboard);
  const secretKeys = secretParamKeys(snapshot);
  const parts = snapshot.params.map((param) =>
    secretKeys.has(param.key) ? `${param.key} ${SECRET_MASK_LABEL}` : param.key,
  );
  if (parts.length > 0) {
    return parts.slice(0, 3).join('、');
  }
  // Falling back to the entry artifacts' labels keeps a run that reads only inline values
  // from showing an empty line.
  const labels = entryArtifactIds(graph)
    .map((nodeId) => graph.nodes.find((node) => node.id === nodeId))
    .map((node) => node?.label ?? '')
    .filter((label) => label !== '');
  return labels.slice(0, 3).join('、');
}

export interface ListRunHistoryParams {
  graphId: string;
  status?: string;
  cursor?: string;
  limit?: string;
}

/**
 * A run's 1-based ordinal within its workflow (workspace + graph): how many runs sort at or
 * before it by `created_at` ascending, `id` as the tie-breaker.
 *
 * Computed in SQL so the comparison is against the stored microsecond `timestamptz`, never a
 * JS `Date`. Feeding `row.createdAt` back into the query truncated it to milliseconds while
 * the row itself is stored with microseconds — the row compared greater than itself and was
 * excluded, so a freshly replayed run reported one short. Here `r1` is joined to the target
 * run and both `created_at` and `id` stay server-side, preserving full precision. This is
 * the one place both the detail view (`buildRunView`) and the history list get the ordinal,
 * so the two cannot drift.
 */
export async function runNumberFor(deps: Dependencies, runId: string): Promise<number> {
  const r2 = alias(runs, 'r2');
  const r1 = alias(runs, 'r1');
  const rows = await deps.db
    .select({ total: count() })
    .from(r2)
    .innerJoin(r1, eq(r1.id, runId))
    .where(
      and(
        eq(r2.workspaceId, r1.workspaceId),
        eq(r2.graphId, r1.graphId),
        or(
          lt(r2.createdAt, r1.createdAt),
          and(eq(r2.createdAt, r1.createdAt), lte(r2.id, r1.id)),
        ),
      ),
    );
  return Number(rows[0]?.total ?? 0);
}

export async function listRunHistory(
  deps: Dependencies,
  params: ListRunHistoryParams,
): Promise<ListRunsResponse> {
  const parsedLimit = Number(params.limit ?? '20');
  const limit = Number.isInteger(parsedLimit) && parsedLimit > 0 ? Math.min(parsedLimit, 100) : 20;
  // The cursor is an offset, not a row key: the sort is `created_at` descending, and two
  // runs created in the same millisecond would make a timestamp cursor skip one of them.
  const parsedCursor = Number(params.cursor ?? '0');
  const offset = Number.isInteger(parsedCursor) && parsedCursor > 0 ? parsedCursor : 0;

  const filters = [eq(runs.workspaceId, deps.config.workspaceId), eq(runs.graphId, params.graphId)];
  if (params.status !== undefined && params.status !== '') {
    filters.push(eq(runs.status, params.status));
  }

  // One extra row answers "is there another page" without a second count query.
  //
  // The offset is part of the query, not just of the cursor arithmetic: without it every
  // page re-read the newest rows and `nextCursor` advanced on its own, so "load more"
  // appended the same runs again and the list could never reach the older ones.
  //
  // `id` is the tie-breaker because `created_at` alone does not define an order. Two runs
  // inserted inside the same microsecond are indistinguishable by timestamp, so Postgres
  // was free to return them in either order — a page boundary could then repeat one and
  // drop the other. Descending `id` pairs with `runNumberFor`'s ascending one: under an
  // equal `created_at` the larger id has the larger ordinal, so the run numbered higher is
  // listed first and a row's position still matches its `#N`.
  const rows = await deps.db
    .select()
    .from(runs)
    .where(and(...filters))
    .orderBy(desc(runs.createdAt), desc(runs.id))
    .limit(limit + 1)
    .offset(offset);

  const page = rows.slice(0, limit);
  const hasMore = rows.length > limit;

  // How many evolution requests each run on this page produced. One grouped count for the
  // whole page, not one query per row: the history tag only needs the number, and the label
  // is "触发了 N 次技能优化" (requests recorded in `skill_run_insights`, not applied proposals).
  const triggersByRun = new Map<string, number>();
  if (page.length > 0) {
    const triggerRows = await deps.db
      .select({ runId: skillRunInsights.runId, triggers: count() })
      .from(skillRunInsights)
      .where(
        and(
          inArray(
            skillRunInsights.runId,
            page.map((row) => row.id),
          ),
          isNotNull(skillRunInsights.triggerReason),
        ),
      )
      .groupBy(skillRunInsights.runId);
    for (const triggerRow of triggerRows) {
      triggersByRun.set(triggerRow.runId, Number(triggerRow.triggers));
    }
  }

  const entries: RunHistoryEntry[] = await Promise.all(
    page.map(async (row) => {
      const events = await deps.eventBus.replayAfterSeq(row.id, 0);
      const decided = await deps.db.select().from(approvals).where(eq(approvals.runId, row.id));

      // A checkpoint is pending when it was announced and never answered, keyed by attempt
      // so a rejection's re-open is counted separately from the one it replaced. Keep the
      // latest wait's seq/identity so a `checkpoint_resolved` event can clear the wait it
      // actually answered (and a later new wait stays pending).
      const waiting = new Map<
        string,
        {
          nodeId: string;
          attempt: number;
          seq: number;
          itemKey?: string;
          checkpointId?: string;
          checkpointKind?: string;
        }
      >();
      for (const event of events) {
        if (event.kind !== 'checkpoint_waiting') continue;
        const payload = event.payload ?? {};
        const itemKey = eventItemKey(event);
        const checkpointId =
          typeof payload['checkpointId'] === 'string' ? payload['checkpointId'] : undefined;
        const checkpointKind =
          typeof payload['checkpointKind'] === 'string' ? payload['checkpointKind'] : undefined;
        waiting.set(`${event.nodeId}\u0000${itemKey ?? ''}\u0000${event.attempt}`, {
          nodeId: event.nodeId,
          attempt: event.attempt,
          seq: event.seq,
          ...(itemKey === undefined ? {} : { itemKey }),
          ...(checkpointId === undefined ? {} : { checkpointId }),
          ...(checkpointKind === undefined ? {} : { checkpointKind }),
        });
      }
      for (const entry of decided) {
        waiting.delete(`${entry.nodeId}\u0000${entry.itemKey ?? ''}\u0000${entry.attempt}`);
      }
      // An in-place answer is a `checkpoint_resolved` event, not an approval row: drop those
      // waits too, or a finished run keeps a stale history badge.
      for (const [key, mark] of [...waiting]) {
        if (checkpointResolvedByEvents(events, mark)) waiting.delete(key);
      }

      // The ordinal is the run's real position in the whole workflow, computed against the
      // stored microseconds in SQL. It deliberately ignores the status filter: the filter
      // narrows which runs are on the page, not where each sits in the workflow.
      return {
        runId: row.id,
        graphId: row.graphId,
        runNumber: await runNumberFor(deps, row.id),
        status: deriveStatusFromEvents(
          row.graphSnapshot as GraphIR,
          events,
          decided,
          row.status,
        ),
        createdAt: row.createdAt.toISOString(),
        updatedAt: row.updatedAt.toISOString(),
        entrySummary: describeEntry(
          row.graphSnapshot as GraphIR,
          row.blackboardSnapshot as BlackboardSnapshot,
        ),
        pendingApprovals: waiting.size,
        // Issue #52: bookmark/lock survive a reload in the history dropdown.
        favorite: row.favorite ?? false,
        lockedAt: row.lockedAt == null ? null : row.lockedAt.toISOString(),
        // Issue #68: the run-history tag that jumps to this run's evolution records.
        ...(triggersByRun.has(row.id) ? { evolutionTriggers: triggersByRun.get(row.id) } : {}),
      };
    }),
  );

  return {
    runs: entries,
    ...(hasMore ? { nextCursor: String(offset + limit) } : {}),
  };
}
