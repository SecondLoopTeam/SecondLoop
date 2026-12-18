import { and, count, desc, eq } from 'drizzle-orm';
import { approvals, runs } from '@secondloop/db/schema';
import type {
  BlackboardSnapshot,
  GraphIR,
  ListRunsResponse,
  RunHistoryEntry,
  RunSummary,
} from '@secondloop/core';
import { entryArtifactIds } from '@secondloop/core';
import type { Dependencies } from './deps.js';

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
  // answer to "what was this run about". Falling back to the entry artifacts' labels keeps
  // a run that reads only inline values from showing an empty line.
  const blackboardKeys = Object.keys(blackboard.entries);
  if (blackboardKeys.length > 0) {
    return blackboardKeys.slice(0, 3).join('、');
  }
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

  // `runNumber` is 1-based within the whole workflow, oldest first, so it matches the
  // ordinal `buildRunView` derives from its older siblings. That needs the total up front:
  // the current page alone cannot say how far from the oldest its first row sits. The
  // count ignores the status filter on purpose — an ordinal is about where a run sits in
  // the workflow, not about which runs happen to match a filter this request applied.
  const countRow = await deps.db
    .select({ total: count() })
    .from(runs)
    .where(and(eq(runs.workspaceId, deps.config.workspaceId), eq(runs.graphId, params.graphId)));
  const total = countRow[0]?.total ?? 0;

  // One extra row answers "is there another page" without a second count query.
  //
  // The offset is part of the query, not just of the cursor arithmetic: without it every
  // page re-read the newest rows and `nextCursor` advanced on its own, so "load more"
  // appended the same runs again and the list could never reach the older ones.
  const rows = await deps.db
    .select()
    .from(runs)
    .where(and(...filters))
    .orderBy(desc(runs.createdAt))
    .limit(limit + 1)
    .offset(offset);

  const page = rows.slice(0, limit);
  const hasMore = rows.length > limit;

  const entries: RunHistoryEntry[] = await Promise.all(
    page.map(async (row, index) => {
      const events = await deps.eventBus.replayAfterSeq(row.id, 0);
      const decided = await deps.db.select().from(approvals).where(eq(approvals.runId, row.id));

      // A checkpoint is pending when it was announced and never answered, keyed by attempt
      // so a rejection's re-open is counted separately from the one it replaced.
      const waiting = new Set(
        events
          .filter((event) => event.kind === 'checkpoint_waiting')
          .map((event) => `${event.nodeId}#${event.attempt}`),
      );
      for (const entry of decided) waiting.delete(`${entry.nodeId}#${entry.attempt}`);

      return {
        runId: row.id,
        graphId: row.graphId,
        // Oldest run in the workflow is 1; the newest is `total`. The page is sorted
        // newest-first, so `offset + index` counts from the newest end.
        runNumber: total - (offset + index),
        status: row.status as RunSummary['status'],
        createdAt: row.createdAt.toISOString(),
        updatedAt: row.updatedAt.toISOString(),
        entrySummary: describeEntry(
          row.graphSnapshot as GraphIR,
          row.blackboardSnapshot as BlackboardSnapshot,
        ),
        pendingApprovals: waiting.size,
      };
    }),
  );

  return {
    runs: entries,
    ...(hasMore ? { nextCursor: String(offset + limit) } : {}),
  };
}
