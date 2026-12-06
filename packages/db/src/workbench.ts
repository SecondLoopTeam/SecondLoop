import type { BlackboardSnapshot, CanvasPositions, GraphIR } from '@secondloop/core';
import { and, eq, sql } from 'drizzle-orm';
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
 *
 * Undo and redo move the draft's `undo_seq` pointer over one undo table instead of
 * deleting rows. The row at `seq = undo_seq` is the state on screen, so the row below it
 * is the undo target and the row above it the redo target. That is what makes redo
 * possible at all: a stack that deleted the row it restored could never walk forward.
 * Every pointer move also bumps `revision`, so the revision CAS that keeps two tabs apart
 * serializes pointer moves against edits for free.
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
  graphId: string;
  graph: GraphIR;
  blackboard: BlackboardSnapshot;
  positions: CanvasPositions;
  /** Omitted means "create or overwrite unconditionally". */
  baseRevision?: number;
  /**
   * Count this save as an undoable edit. A plain `PUT /workbench` (the "save draft"
   * button) sets this false: saving what is already on screen is not an edit an operator
   * would want to undo, and stacking it would bury the real one.
   */
  pushUndo?: boolean;
  /** Shown in the undo stack so an operator can tell an agent's edit from their own. */
  undoLabel?: string;
}

export type SaveDraftResult =
  | { ok: true; revision: number; canUndo: boolean; canRedo: boolean }
  | { ok: false; reason: 'revision_conflict'; revision: number };

/**
 * A step that could not move the cursor.
 *
 * `revision_conflict` means "someone else got there first — reload". `nothing_to_undo` /
 * `nothing_to_redo` mean the cursor is already at the end of its stack in that direction.
 * They used to share one code with the conflict, so a client that had correctly held the
 * current revision was still told its revision was stale and the UI could only offer
 * "reload", which changes nothing. The three are separate because only one is a race.
 */
export type StepFailure = 'revision_conflict' | 'nothing_to_undo' | 'nothing_to_redo';

/**
 * A cursor move, success or not.
 *
 * Both arms carry `restored?` and `reason?` so a caller can write the one guard the route
 * needs — `!result.ok || result.restored === undefined` — and still read `reason` inside it.
 * Intersecting `SaveDraftResult` instead would pin `reason` to `'revision_conflict'` and
 * reject the new `'nothing_to_undo'` arm.
 */
export type StepResult =
  | {
      ok: true;
      revision: number;
      canUndo: boolean;
      canRedo: boolean;
      restored?: WorkbenchDraft;
      reason?: StepFailure;
    }
  | { ok: false; reason: StepFailure; revision: number; restored?: WorkbenchDraft };

/** How many undo steps a draft keeps. Enough to cover one editing session's mistakes. */
export const UNDO_DEPTH = 50;

export function createWorkbenchStore(db: WorkbenchDb) {
  const readRow = async (workspaceId: string, graphId: string) => {
    const rows = await db
      .select()
      .from(workbenchDrafts)
      .where(
        and(eq(workbenchDrafts.workspaceId, workspaceId), eq(workbenchDrafts.graphId, graphId)),
      )
      .limit(1);
    return rows[0] ?? null;
  };

  /**
   * Whether an undo row exists `offset` steps from the draft's pointer.
   *
   * `canUndo` cannot just be `undoSeq > 0`: pruning deletes the oldest rows, so a session
   * longer than `UNDO_DEPTH` ends with the pointer above a hole. Reading only the counter
   * lights up an undo button whose click returns a conflict — a bug no one-step manual
   * test can see.
   */
  const pointerReaches = async (
    workspaceId: string,
    graphId: string,
    offset: 1 | -1,
  ): Promise<boolean> => {
    const draft = await readRow(workspaceId, graphId);
    if (draft === null) return false;
    const target = draft.undoSeq + offset;
    if (target < 0) return false;
    const rows = await db
      .select({ seq: workbenchUndo.seq })
      .from(workbenchUndo)
      .where(
        and(
          eq(workbenchUndo.workspaceId, workspaceId),
          eq(workbenchUndo.graphId, graphId),
          eq(workbenchUndo.seq, target),
        ),
      )
      .limit(1);
    return rows.length > 0;
  };

  const canUndo = async (workspaceId: string, graphId: string): Promise<boolean> =>
    await pointerReaches(workspaceId, graphId, -1);

  const canRedo = async (workspaceId: string, graphId: string): Promise<boolean> =>
    await pointerReaches(workspaceId, graphId, 1);

  /**
   * Make the row at `seq` hold the state a save just wrote.
   *
   * Both kinds of save rewrite that row, because it is the state on screen: leaving it
   * stale would make a later redo restore a canvas the operator never saw.
   *
   * Only a business edit (`isStep`) abandons the rows above the pointer and counts toward
   * the depth cap. A plain "save draft" keeps them: it writes back what is already on
   * screen, so it must not cost the operator the redo branch an undo just opened.
   *
   * Runs only after the CAS in `save` has won, so two concurrent saves cannot both claim
   * the same seq. The row is upserted rather than inserted because an edit made after an
   * undo lands on a seq a stale row already occupies: that row described the branch the
   * undo walked back over and has to be replaced, not duplicated.
   */
  const writeState = async (
    params: SaveDraftParams,
    seq: number,
    revision: number,
    isStep: boolean,
  ): Promise<void> => {
    const values = {
      workspaceId: params.workspaceId,
      graphId: params.graphId,
      seq,
      graph: params.graph,
      blackboard: params.blackboard,
      positions: params.positions,
      revision,
      label: params.undoLabel ?? 'edit',
    };

    await db
      .insert(workbenchUndo)
      .values(values)
      .onConflictDoUpdate({
        target: [workbenchUndo.workspaceId, workbenchUndo.graphId, workbenchUndo.seq],
        set: {
          graph: values.graph,
          blackboard: values.blackboard,
          positions: values.positions,
          revision: values.revision,
          // A plain save writes back the state on screen; it must not relabel the step it
          // happens to land on.
          ...(isStep ? { label: values.label } : {}),
        },
      });

    if (!isStep) return;

    const scope = and(
      eq(workbenchUndo.workspaceId, params.workspaceId),
      eq(workbenchUndo.graphId, params.graphId),
    );
    // An edit made after an undo abandons the branch the undo walked back over.
    await db.delete(workbenchUndo).where(and(scope, sql`${workbenchUndo.seq} > ${seq}`));
    // Pruning drops the oldest rows. The pointer names the newest seq, so it is never a
    // candidate — the depth cap cannot strand it on a row that no longer exists.
    await db
      .delete(workbenchUndo)
      .where(and(scope, sql`${workbenchUndo.seq} < ${seq - UNDO_DEPTH}`));
  };

  /**
   * Move the pointer one row and restore what that row holds.
   *
   * The restore is a CAS write at the *next* revision rather than a rewind of the counter:
   * a client that held revision N+1 must see the step as a new revision, or its next save
   * would be silently accepted against a graph it never loaded.
   */
  const step = async (
    params: { workspaceId: string; graphId: string; baseRevision: number },
    offset: 1 | -1,
  ): Promise<StepResult> => {
    const existing = await readRow(params.workspaceId, params.graphId);
    // No draft at all is not "you are out of steps": the caller is pointed at a workflow
    // that does not exist, which the route reports as a conflict like any other stale id.
    if (existing === null) return { ok: false, reason: 'revision_conflict', revision: 0 };
    if (params.baseRevision !== existing.revision) {
      return { ok: false, reason: 'revision_conflict', revision: existing.revision };
    }

    const targetSeq = existing.undoSeq + offset;
    if (targetSeq < 0) {
      // Name the direction: "nothing to undo" and "nothing to redo" are different dead
      // ends, and a caller that only sees one word cannot tell the operator which button
      // did nothing. Both remain distinct from `revision_conflict`, which is a real race.
      return {
        ok: false,
        reason: offset < 0 ? 'nothing_to_undo' : 'nothing_to_redo',
        revision: existing.revision,
      };
    }
    const rows = await db
      .select()
      .from(workbenchUndo)
      .where(
        and(
          eq(workbenchUndo.workspaceId, params.workspaceId),
          eq(workbenchUndo.graphId, params.graphId),
          eq(workbenchUndo.seq, targetSeq),
        ),
      )
      .limit(1);
    const entry = rows[0];
    if (entry === undefined) {
      // A forward step past the newest row is the same "nothing there" as a negative seq,
      // and the CAS failure below is genuinely a race. Name the direction so the caller can
      // say which button did nothing.
      return {
        ok: false,
        reason: offset < 0 ? 'nothing_to_undo' : 'nothing_to_redo',
        revision: existing.revision,
      };
    }

    const next = existing.revision + 1;
    const graph = entry.graph as GraphIR;
    const blackboard = entry.blackboard as BlackboardSnapshot;
    const positions = entry.positions as CanvasPositions;

    // Both the revision and the pointer are CAS conditions: the row read above is only
    // still the intended target if neither moved since.
    const updated = await db
      .update(workbenchDrafts)
      .set({
        graph,
        blackboard,
        positions,
        revision: next,
        undoSeq: targetSeq,
        updatedAt: sql`now()`,
      })
      .where(
        sql`${workbenchDrafts.workspaceId} = ${params.workspaceId}
          and ${workbenchDrafts.graphId} = ${params.graphId}
          and ${workbenchDrafts.revision} = ${existing.revision}
          and ${workbenchDrafts.undoSeq} = ${existing.undoSeq}`,
      )
      .returning({ revision: workbenchDrafts.revision });
    if (updated[0] === undefined) {
      const current = await readRow(params.workspaceId, params.graphId);
      return {
        ok: false,
        reason: 'revision_conflict',
        revision: current?.revision ?? existing.revision,
      };
    }

    return {
      ok: true,
      revision: next,
      canUndo: await canUndo(params.workspaceId, params.graphId),
      canRedo: await canRedo(params.workspaceId, params.graphId),
      restored: { graph, blackboard, positions, revision: next },
    };
  };

  const save = async (params: SaveDraftParams): Promise<SaveDraftResult> => {
    const existing = await readRow(params.workspaceId, params.graphId);

    if (existing === null) {
      await db.insert(workbenchDrafts).values({
        workspaceId: params.workspaceId,
        graphId: params.graphId,
        graph: params.graph,
        blackboard: params.blackboard,
        positions: params.positions,
        revision: 1,
      });
      // The state a draft starts in is the bottom of its stack. Without this row the
      // first edit could never be undone back to the canvas it started from, because
      // there would be nothing below the pointer to walk to.
      await db.insert(workbenchUndo).values({
        workspaceId: params.workspaceId,
        graphId: params.graphId,
        seq: 0,
        graph: params.graph,
        blackboard: params.blackboard,
        positions: params.positions,
        revision: 1,
        label: params.undoLabel ?? 'create',
      });
      return { ok: true, revision: 1, canUndo: false, canRedo: false };
    }

    if (params.baseRevision !== undefined && params.baseRevision !== existing.revision) {
      return { ok: false, reason: 'revision_conflict', revision: existing.revision };
    }

    const isStep = params.pushUndo === true;
    const next = existing.revision + 1;
    // Only a step consumes a seq; a plain save rewrites the row the pointer already names.
    const nextSeq = isStep ? existing.undoSeq + 1 : existing.undoSeq;

    // The CAS lives in the WHERE clause, not in the read above: two concurrent saves
    // both read revision N, and only one of them may match it. The pointer rides in the
    // same statement so a reader never sees the new graph under the old pointer, which
    // would make one undo skip a state.
    const updated = await db
      .update(workbenchDrafts)
      .set({
        graph: params.graph,
        blackboard: params.blackboard,
        positions: params.positions,
        revision: next,
        undoSeq: nextSeq,
        updatedAt: sql`now()`,
      })
      .where(
        sql`${workbenchDrafts.workspaceId} = ${params.workspaceId}
          and ${workbenchDrafts.graphId} = ${params.graphId}
          and ${workbenchDrafts.revision} = ${existing.revision}
          and ${workbenchDrafts.undoSeq} = ${existing.undoSeq}`,
      )
      .returning({ revision: workbenchDrafts.revision });

    if (updated[0] === undefined) {
      const current = await readRow(params.workspaceId, params.graphId);
      return {
        ok: false,
        reason: 'revision_conflict',
        revision: current?.revision ?? existing.revision,
      };
    }

    await writeState(params, nextSeq, next, isStep);

    return {
      ok: true,
      revision: next,
      canUndo: await canUndo(params.workspaceId, params.graphId),
      canRedo: await canRedo(params.workspaceId, params.graphId),
    };
  };

  return {
    async load(workspaceId: string, graphId: string): Promise<WorkbenchDraft | null> {
      const row = await readRow(workspaceId, graphId);
      if (row === null) return null;
      return {
        graph: row.graph as GraphIR,
        blackboard: row.blackboard as BlackboardSnapshot,
        positions: row.positions as CanvasPositions,
        revision: row.revision,
      };
    },

    save,

    async undo(params: {
      workspaceId: string;
      graphId: string;
      baseRevision: number;
    }): Promise<StepResult> {
      return await step(params, -1);
    },

    async redo(params: {
      workspaceId: string;
      graphId: string;
      baseRevision: number;
    }): Promise<StepResult> {
      return await step(params, 1);
    },

    /**
     * Record `draft` as the state on screen and as a step to undo back to.
     *
     * This is `save` with the undo flag rather than a bare insert: a caller that wants a
     * stack entry is exactly a caller that wants that state written, and an insert alone
     * would leave the pointer naming a state the draft does not hold.
     */
    async pushUndo(
      workspaceId: string,
      graphId: string,
      draft: WorkbenchDraft,
      label: string,
    ): Promise<SaveDraftResult> {
      return await save({
        workspaceId,
        graphId,
        graph: draft.graph,
        blackboard: draft.blackboard,
        positions: draft.positions,
        pushUndo: true,
        undoLabel: label,
      });
    },

    canUndo,

    canRedo,
  };
}

export type WorkbenchStore = ReturnType<typeof createWorkbenchStore>;
