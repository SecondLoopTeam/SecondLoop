import type {
  ArtifactEnvelope,
  BlackboardSnapshot,
  GraphIR,
  RecordRunItemParams,
  RunItemRecord,
} from '@secondloop/core';
import { and, desc, eq, sql } from 'drizzle-orm';
import type { PgDatabase } from 'drizzle-orm/pg-core';
import { activeJobs, artifacts, nodeExecutions, runItems, runs } from './schema.js';

/**
 * Both postgres.js and neon-http return a PgDatabase, so typing against the base
 * class is what keeps M2's driver swap free of business rewrites. The query-result
 * HKT stays `any` because the two drivers disagree there and nothing here reads it.
 */
export type RepositoryDb = PgDatabase<any>;

/**
 * Delete the active-job marker for either a whole run or one node of it.
 *
 * `active_jobs` is written at dispatch and used by the abort routes to find the live
 * container. It used to be insert/select-only, so a finished or aborted node left a stale
 * row that a later abort could aim at a container that no longer exists. Clearing it on
 * every terminal transition keeps the table meaning "currently running".
 */
export async function clearActiveJob(
  db: RepositoryDb,
  runId: string,
  nodeId: string,
  itemKey?: string,
): Promise<void> {
  await db
    .delete(activeJobs)
    .where(
      and(
        eq(activeJobs.runId, runId),
        eq(activeJobs.nodeId, nodeId),
        ...(itemKey === undefined ? [] : [eq(activeJobs.itemKey, itemKey)]),
      ),
    );
}

export function createCasRepository(db: RepositoryDb) {
  return {
    async transitionNodeStateCas(params: {
      runId: string;
      nodeId: string;
      expectedState: string;
      nextState: string;
      patch?: Record<string, unknown>;
    }): Promise<boolean> {
      // Single statement: the WHERE clause carries the expected state, so a lost
      // race yields zero rows instead of needing an interactive transaction.
      const rows = await db
        .update(nodeExecutions)
        .set({
          state: params.nextState,
          attempt: sql`${nodeExecutions.attempt} + 1`,
          patch: params.patch ?? {},
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(nodeExecutions.runId, params.runId),
            eq(nodeExecutions.nodeId, params.nodeId),
            eq(nodeExecutions.state, params.expectedState),
          ),
        )
        .returning({ nodeId: nodeExecutions.nodeId });
      return rows.length > 0;
    },

    async saveRunSnapshot(
      runId: string,
      graph: GraphIR,
      blackboard: BlackboardSnapshot,
    ): Promise<void> {
      await db
        .update(runs)
        .set({
          graphSnapshot: graph,
          blackboardSnapshot: blackboard,
          updatedAt: new Date(),
        })
        .where(eq(runs.id, runId));
    },

    async findCachedArtifactByInputHash(
      workspaceId: string,
      inputHash: string,
    ): Promise<ArtifactEnvelope | null> {
      const rows = await db
        .select()
        .from(artifacts)
        .where(
          and(
            eq(artifacts.workspaceId, workspaceId),
            eq(artifacts.inputHash, inputHash),
            // Issue #191 [P0] F01: a rejected artifact row is kept for preview/download but must
            // never be served as a cache hit, or a later run would reuse the rejected bytes.
            eq(artifacts.invalidated, false),
          ),
        )
        // Issue #191 [P0] S2/S7: multiple valid rows can share one (workspace, input_hash) when
        // two runs recompute the same unapproved hash. Pick the newest valid row deterministically
        // so the result never depends on physical row order.
        .orderBy(desc(artifacts.createdAt), desc(artifacts.id))
        .limit(1);
      const row = rows[0];
      if (!row) return null;
      return {
        artifactId: row.id,
        runId: row.runId,
        nodeId: row.nodeId,
        attempt: row.attempt,
        inputHash: row.inputHash,
        type: row.type as ArtifactEnvelope['type'],
        summary: row.summary,
        storageUri: row.storageUri,
        sizeBytes: row.sizeBytes,
        ...(row.manifestUri ? { manifestUri: row.manifestUri } : {}),
        ...(row.previewMeta ? { previewMeta: row.previewMeta } : {}),
        ...(row.itemKey === '' ? {} : { itemKey: row.itemKey }),
        ...(row.items !== null && row.items !== undefined ? { items: row.items } : {}),
        ...(row.partial ? { partial: true } : {}),
      } as ArtifactEnvelope;
    },

    async recordActiveJob(
      runId: string,
      nodeId: string,
      attempt: number,
      jobId: string,
      itemKey?: string,
    ): Promise<void> {
      await db
        .insert(activeJobs)
        .values({ runId, nodeId, itemKey: itemKey ?? '', attempt, jobId, updatedAt: new Date() })
        .onConflictDoUpdate({
          // Issue #52 stage B: the active_jobs primary key widened to include item_key (the
          // whole-step case writes ''), so the conflict target must name it too.
          target: [activeJobs.runId, activeJobs.nodeId, activeJobs.itemKey],
          set: { attempt, jobId, updatedAt: new Date() },
        });
    },

    async getActiveJobId(
      runId: string,
      nodeId: string,
      itemKey?: string,
    ): Promise<string | null> {
      const rows = await db
        .select({ jobId: activeJobs.jobId })
        .from(activeJobs)
        .where(
          and(
            eq(activeJobs.runId, runId),
            eq(activeJobs.nodeId, nodeId),
            eq(activeJobs.itemKey, itemKey ?? ''),
          ),
        )
        .limit(1);
      return rows[0]?.jobId ?? null;
    },

    async clearActiveJob(runId: string, nodeId: string, itemKey?: string): Promise<void> {
      await clearActiveJob(db, runId, nodeId, itemKey);
    },

    async recordRunItem(params: RecordRunItemParams): Promise<void> {
      await db
        .insert(runItems)
        .values({
          runId: params.runId,
          nodeId: params.nodeId,
          itemKey: params.itemKey,
          lineageId: params.lineageId ?? null,
          attempt: params.attempt,
          state: params.state,
          variantHash: params.variantHash ?? null,
          inputHash: params.inputHash ?? null,
          error: params.error ?? null,
          updatedAt: new Date(),
        })
        .onConflictDoUpdate({
          target: [
            runItems.runId,
            runItems.nodeId,
            runItems.itemKey,
            runItems.attempt,
          ],
          set: {
            lineageId: params.lineageId ?? null,
            state: params.state,
            variantHash: params.variantHash ?? null,
            inputHash: params.inputHash ?? null,
            error: params.error ?? null,
            updatedAt: new Date(),
          },
        });
    },

    async listRunItems(runId: string, nodeId?: string): Promise<RunItemRecord[]> {
      const rows = await db
        .select()
        .from(runItems)
        .where(
          nodeId === undefined
            ? eq(runItems.runId, runId)
            : and(eq(runItems.runId, runId), eq(runItems.nodeId, nodeId)),
        );
      return rows.map((row) => ({
        runId: row.runId,
        nodeId: row.nodeId,
        itemKey: row.itemKey,
        lineageId: row.lineageId,
        attempt: row.attempt,
        state: row.state as RunItemRecord['state'],
        variantHash: row.variantHash,
        inputHash: row.inputHash,
        error: row.error,
      }));
    },
  };
}

export type CasRepository = ReturnType<typeof createCasRepository>;
