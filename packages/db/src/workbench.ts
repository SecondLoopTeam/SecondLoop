import type { BlackboardSnapshot, CanvasPositions, GraphIR } from '@secondloop/core';
import { eq, sql } from 'drizzle-orm';
import type { PgDatabase } from 'drizzle-orm/pg-core';
import { workbenchDrafts } from './schema.js';

/**
 * The editable canvas draft.
 *
 * `revision` is a compare-and-set token, not a version label: the save only lands when
 * the stored revision still equals the one the client edited from. A plain overwrite
 * would be indistinguishable from a correct save in every single-tab test and would
 * silently discard the other tab's work in the two-tab case.
 *
 * The draft is deliberately not `runs.graph_snapshot`: a run freezes its graph at
 * trigger time, and editing the canvas while that run waits at an approval must not
 * change what the run resumes with.
 */

export type WorkbenchDb = PgDatabase<any>;

export interface WorkbenchDraft {
  graph: GraphIR;
  blackboard: BlackboardSnapshot;
  positions: CanvasPositions;
  revision: number;
}

export interface SaveDraftParams {
  workspaceId: string;
  graph: GraphIR;
  blackboard: BlackboardSnapshot;
  positions: CanvasPositions;
  /** Omitted means "create or overwrite unconditionally". */
  baseRevision?: number;
}

export type SaveDraftResult =
  | { ok: true; revision: number }
  | { ok: false; reason: 'revision_conflict'; revision: number };

export function createWorkbenchStore(db: WorkbenchDb) {
  return {
    async load(workspaceId: string): Promise<WorkbenchDraft | null> {
      const rows = await db
        .select()
        .from(workbenchDrafts)
        .where(eq(workbenchDrafts.workspaceId, workspaceId))
        .limit(1);
      const row = rows[0];
      if (row === undefined) return null;
      return {
        graph: row.graph as GraphIR,
        blackboard: row.blackboard as BlackboardSnapshot,
        positions: row.positions as CanvasPositions,
        revision: row.revision,
      };
    },

    async save(params: SaveDraftParams): Promise<SaveDraftResult> {
      const existing = await this.load(params.workspaceId);

      if (existing === null) {
        await db.insert(workbenchDrafts).values({
          workspaceId: params.workspaceId,
          graph: params.graph,
          blackboard: params.blackboard,
          positions: params.positions,
          revision: 1,
        });
        return { ok: true, revision: 1 };
      }

      if (params.baseRevision !== undefined && params.baseRevision !== existing.revision) {
        return { ok: false, reason: 'revision_conflict', revision: existing.revision };
      }

      const next = existing.revision + 1;
      // The CAS lives in the WHERE clause, not in the read above: two concurrent saves
      // both read revision N, and only one of them may match it.
      const updated = await db
        .update(workbenchDrafts)
        .set({
          graph: params.graph,
          blackboard: params.blackboard,
          positions: params.positions,
          revision: next,
          updatedAt: sql`now()`,
        })
        .where(
          sql`${workbenchDrafts.workspaceId} = ${params.workspaceId} and ${workbenchDrafts.revision} = ${existing.revision}`,
        )
        .returning({ revision: workbenchDrafts.revision });

      const row = updated[0];
      if (row === undefined) {
        const current = await this.load(params.workspaceId);
        return {
          ok: false,
          reason: 'revision_conflict',
          revision: current?.revision ?? existing.revision,
        };
      }
      return { ok: true, revision: row.revision };
    },
  };
}

export type WorkbenchStore = ReturnType<typeof createWorkbenchStore>;
