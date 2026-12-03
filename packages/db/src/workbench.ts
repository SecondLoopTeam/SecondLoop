import type { BlackboardSnapshot, CanvasPositions, GraphIR } from '@secondloop/core';
import { and, desc, eq, sql } from 'drizzle-orm';
import type { PgDatabase } from 'drizzle-orm/pg-core';
import { workbenchDrafts, workbenchUndo } from './schema.js';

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
 *
 * Private skill variants need no separate table. A variant is part of the `StepNode` that
 * owns it, so persisting the graph persists the variant — and an undo that restores a
 * graph restores the exact body the variant had, which a side table keyed by variant id
 * could not promise.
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
  /**
   * Push the state being replaced onto the undo stack. A plain `PUT /workbench` (the
   * "save draft" button) sets this false: saving what is already on screen is not an edit
   * an operator would want to undo, and stacking it would bury the real one.
   */
  pushUndo?: boolean;
  /** Shown in the undo stack so an operator can tell an agent's edit from their own. */
  undoLabel?: string;
}

export type SaveDraftResult =
  | { ok: true; revision: number; canUndo: boolean }
  | { ok: false; reason: 'revision_conflict'; revision: number };

/** How many undo steps a draft keeps. Enough to cover one editing session's mistakes. */
export const UNDO_DEPTH = 50;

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
        return { ok: true, revision: 1, canUndo: false };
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

      if (params.pushUndo === true) {
        await this.pushUndo(params.workspaceId, existing, params.undoLabel ?? 'edit');
      }

      return { ok: true, revision: row.revision, canUndo: await this.canUndo(params.workspaceId) };
    },

    /**
     * Restore the most recent undo entry.
     *
     * The restore is itself a CAS write at the *next* revision rather than a rewind of the
     * counter: a client that held revision N+1 must see the undo as a new revision, or its
     * next save would be silently accepted against a graph it never loaded.
     */
    async undo(params: {
      workspaceId: string;
      baseRevision: number;
    }): Promise<SaveDraftResult & { restored?: WorkbenchDraft }> {
      const existing = await this.load(params.workspaceId);
      if (existing === null) return { ok: false, reason: 'revision_conflict', revision: 0 };
      if (params.baseRevision !== existing.revision) {
        return { ok: false, reason: 'revision_conflict', revision: existing.revision };
      }

      const rows = await db
        .select()
        .from(workbenchUndo)
        .where(eq(workbenchUndo.workspaceId, params.workspaceId))
        .orderBy(desc(workbenchUndo.seq))
        .limit(1);
      const entry = rows[0];
      if (entry === undefined) {
        return { ok: false, reason: 'revision_conflict', revision: existing.revision };
      }

      const next = existing.revision + 1;
      const graph = entry.graph as GraphIR;
      const blackboard = entry.blackboard as BlackboardSnapshot;
      const positions = entry.positions as CanvasPositions;

      const updated = await db
        .update(workbenchDrafts)
        .set({ graph, blackboard, positions, revision: next, updatedAt: sql`now()` })
        .where(
          sql`${workbenchDrafts.workspaceId} = ${params.workspaceId} and ${workbenchDrafts.revision} = ${existing.revision}`,
        )
        .returning({ revision: workbenchDrafts.revision });
      if (updated[0] === undefined) {
        const current = await this.load(params.workspaceId);
        return {
          ok: false,
          reason: 'revision_conflict',
          revision: current?.revision ?? existing.revision,
        };
      }

      await db
        .delete(workbenchUndo)
        .where(
          and(
            eq(workbenchUndo.workspaceId, params.workspaceId),
            eq(workbenchUndo.seq, entry.seq),
          ),
        );

      return {
        ok: true,
        revision: next,
        canUndo: await this.canUndo(params.workspaceId),
        restored: { graph, blackboard, positions, revision: next },
      };
    },

    async canUndo(workspaceId: string): Promise<boolean> {
      const rows = await db
        .select({ seq: workbenchUndo.seq })
        .from(workbenchUndo)
        .where(eq(workbenchUndo.workspaceId, workspaceId))
        .limit(1);
      return rows.length > 0;
    },

    async pushUndo(
      workspaceId: string,
      draft: WorkbenchDraft,
      label: string,
    ): Promise<void> {
      // `seq` is assigned from the current maximum so a concurrent pair cannot both claim
      // the same slot; the unique index then rejects the loser instead of interleaving two
      // histories.
      const rows = await db
        .select({ maxSeq: sql<number>`coalesce(max(${workbenchUndo.seq}), 0)` })
        .from(workbenchUndo)
        .where(eq(workbenchUndo.workspaceId, workspaceId));
      const nextSeq = Number(rows[0]?.maxSeq ?? 0) + 1;

      await db.insert(workbenchUndo).values({
        workspaceId,
        seq: nextSeq,
        graph: draft.graph,
        blackboard: draft.blackboard,
        positions: draft.positions,
        revision: draft.revision,
        label,
      });

      // Bound the stack: the oldest entries are the least likely to be wanted, and an
      // unbounded stack would keep every graph version of a long session forever.
      await db.delete(workbenchUndo).where(
        sql`${workbenchUndo.workspaceId} = ${workspaceId} and ${workbenchUndo.seq} <= ${nextSeq - UNDO_DEPTH}`,
      );
    },
  };
}

export type WorkbenchStore = ReturnType<typeof createWorkbenchStore>;
