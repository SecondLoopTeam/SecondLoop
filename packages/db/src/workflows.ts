import { and, desc, eq, sql } from 'drizzle-orm';
import type { PgDatabase } from 'drizzle-orm/pg-core';
import { workbenchDrafts, workbenchUndo, workflows, runRetentionSettings } from './schema.js';

/**
 * The workflow index.
 *
 * A workflow is identified by `GraphIR.graphId`, so this table carries no second id. Its
 * `updated_at` is what "the workflow you were last editing" means: the workbench routes
 * fall back to it when a URL arrives without a graphId, which keeps old links working
 * across the switch to multiple workflows.
 */

export type WorkflowDb = PgDatabase<any>;

export interface WorkflowRow {
  graphId: string;
  name: string;
  createdAt: Date;
  updatedAt: Date;
  nodeCount: number;
}

const COLUMNS = {
  graphId: workflows.graphId,
  name: workflows.name,
  createdAt: workflows.createdAt,
  updatedAt: workflows.updatedAt,
};

const NODE_COUNT = sql<number>`coalesce(jsonb_array_length(${workbenchDrafts.graph} -> 'nodes'), 0)`.mapWith(Number);

const DRAFT_JOIN = and(
  eq(workbenchDrafts.workspaceId, workflows.workspaceId),
  eq(workbenchDrafts.graphId, workflows.graphId),
);

export function createWorkflowStore(db: WorkflowDb) {
  return {
    async list(workspaceId: string): Promise<WorkflowRow[]> {
      return await db
        .select({ ...COLUMNS, nodeCount: NODE_COUNT })
        .from(workflows)
        .leftJoin(workbenchDrafts, DRAFT_JOIN)
        .where(eq(workflows.workspaceId, workspaceId))
        .orderBy(desc(workflows.updatedAt));
    },

    async get(workspaceId: string, graphId: string): Promise<WorkflowRow | null> {
      const rows = await db
        .select({ ...COLUMNS, nodeCount: NODE_COUNT })
        .from(workflows)
        .leftJoin(workbenchDrafts, DRAFT_JOIN)
        .where(and(eq(workflows.workspaceId, workspaceId), eq(workflows.graphId, graphId)))
        .limit(1);
      return rows[0] ?? null;
    },

    async latest(workspaceId: string): Promise<WorkflowRow | null> {
      const rows = await db
        .select({ ...COLUMNS, nodeCount: NODE_COUNT })
        .from(workflows)
        .leftJoin(workbenchDrafts, DRAFT_JOIN)
        .where(eq(workflows.workspaceId, workspaceId))
        .orderBy(desc(workflows.updatedAt))
        .limit(1);
      return rows[0] ?? null;
    },

    async create(params: { workspaceId: string; graphId: string; name: string }): Promise<void> {
      await db.insert(workflows).values({
        workspaceId: params.workspaceId,
        graphId: params.graphId,
        name: params.name,
      });
    },

    /** Renaming is not editing: it must not reorder the list or move the fallback. */
    async rename(workspaceId: string, graphId: string, name: string): Promise<void> {
      await db
        .update(workflows)
        .set({ name })
        .where(and(eq(workflows.workspaceId, workspaceId), eq(workflows.graphId, graphId)));
    },

    /**
     * Rename only if the row still carries `expectedName` (compare-and-swap).
     *
     * A late async naming result must not clobber a name the operator changed by hand while the
     * build was settling. Like {@link rename} this never touches `updated_at` — renaming is not
     * editing and must not move the "last edited" fallback.
     *
     * @returns true when the row was updated, false when the expected name no longer matched
     * (including a missing row) — a lost race is reported, never thrown.
     */
    async renameIfCurrent(
      workspaceId: string,
      graphId: string,
      expectedName: string,
      nextName: string,
    ): Promise<boolean> {
      const updated = await db
        .update(workflows)
        .set({ name: nextName })
        .where(
          and(
            eq(workflows.workspaceId, workspaceId),
            eq(workflows.graphId, graphId),
            eq(workflows.name, expectedName),
          ),
        )
        .returning({ graphId: workflows.graphId });
      return updated.length > 0;
    },

    async touch(workspaceId: string, graphId: string): Promise<void> {
      await db
        .update(workflows)
        .set({ updatedAt: sql`now()` })
        .where(and(eq(workflows.workspaceId, workspaceId), eq(workflows.graphId, graphId)));
    },

    /**
     * Delete the workflow and everything hanging off it.
     *
     * Three statements rather than one cascade: the tables have no foreign keys (the
     * workbench tables never declared one, and adding it now would be a migration the
     * cloud path cannot take), and `db.transaction()` is unavailable. The order is
     * index-last so a failure partway leaves an orphan row a later delete can find,
     * rather than a draft with no workflow to reach it from.
     */
    async remove(workspaceId: string, graphId: string): Promise<void> {
      const scope = and(
        eq(workbenchUndo.workspaceId, workspaceId),
        eq(workbenchUndo.graphId, graphId),
      );
      await db.delete(workbenchUndo).where(scope);
      await db
        .delete(workbenchDrafts)
        .where(
          and(
            eq(workbenchDrafts.workspaceId, workspaceId),
            eq(workbenchDrafts.graphId, graphId),
          ),
        );
      // Drop any per-workflow retention override for this graph. `graph_id = ''` is the
      // workspace-global default and is deliberately excluded — a concrete `graphId` can
      // never equal it, so the workspace's own default (and every other workflow's override)
      // survives.
      await db
        .delete(runRetentionSettings)
        .where(
          and(
            eq(runRetentionSettings.workspaceId, workspaceId),
            eq(runRetentionSettings.graphId, graphId),
          ),
        );
      await db
        .delete(workflows)
        .where(and(eq(workflows.workspaceId, workspaceId), eq(workflows.graphId, graphId)));
    },
  };
}

export type WorkflowStore = ReturnType<typeof createWorkflowStore>;
