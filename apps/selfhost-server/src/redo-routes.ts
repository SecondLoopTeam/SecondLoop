import type { Hono } from 'hono';
import { applyMutations, normalizeBlackboard } from '@secondloop/core';
import type { UndoWorkbenchRequest, UndoWorkbenchResponse } from '@secondloop/core';
import type { Dependencies } from './deps.js';
import {
  DraftMissing,
  RevisionConflict,
  reconcileSecretFilled,
  resolveGraphId,
} from './workbench-routes.js';
import { isOptionalVersionSchemaError, syncPointersToDraft } from './skill-version-state.js';

/**
 * Redo: the forward half of the undo cursor.
 *
 * Undo and redo are the same operation with the offset flipped, because the plan's design
 * is a single `workbench_undo` table plus a `workbench_drafts.undo_seq` pointer. Undo moves
 * the pointer back over a row that already exists; redo moves it forward over one that a
 * previous undo left behind. A new graph edit deletes everything past the pointer, which is
 * what makes the pair symmetric instead of a one-way street.
 *
 * This lives in its own module rather than beside `undoDraft` only to keep concurrent edits
 * to `workbench-routes.ts` from colliding; it follows that file's structure exactly.
 */
export async function redoDraft(
  deps: Dependencies,
  baseRevision: number,
  requestedGraphId?: string,
): Promise<UndoWorkbenchResponse> {
  const graphId = await resolveGraphId(deps, requestedGraphId);
  if (graphId === null) throw new DraftMissing();
  const before = await deps.workbench.load(deps.config.workspaceId, graphId);
  if (before === null) throw new DraftMissing();

  const redone = await deps.workbench.redo({
    workspaceId: deps.config.workspaceId,
    graphId,
    baseRevision,
  });
  // "Nothing to redo" and "another tab moved the revision" are both refusals, and the
  // cursor is the only place that can tell them apart — so the store names which one it was
  // and the client re-syncs on a real conflict, or simply stops offering the button on the
  // end of the stack.
  if (!redone.ok || redone.restored === undefined) {
    throw new RevisionConflict(redone.revision, redone.reason);
  }

  // The restored state is a whole snapshot, so the diff is computed against what is on
  // screen rather than stored: the canvas needs to highlight what came *back*.
  const applied = applyMutations(redone.restored.graph, []);
  // Issue #146: keep `skill_version_pointers` in lockstep with the redone draft (same as undo).
  try {
    if ((deps as { db?: unknown }).db !== undefined) {
      await syncPointersToDraft(deps, {
        graphId,
        beforeGraph: before.graph,
        afterGraph: redone.restored.graph,
        summary: '恢复修改',
      });
    }
  } catch (versionError) {
    if (!isOptionalVersionSchemaError(versionError)) throw versionError;
  }
  // Like loadDraft / undoDraft: a redo can resurrect a pointer whose vault row was deleted
  // since, so reconcile before returning or pre-flight would stay silent (Issue #33 P2-1).
  const blackboard = await reconcileSecretFilled(deps, normalizeBlackboard(redone.restored.blackboard));

  return {
    revision: redone.revision,
    graph: redone.restored.graph,
    blackboard,
    positions: redone.restored.positions,
    diff: applied.diff,
    canUndo: redone.canUndo,
    canRedo: redone.canRedo,
  };
}

export function registerRedoRoutes(api: Hono, deps: Dependencies): void {
  api.post('/workbench/redo', async (c) => {
    const identity = await deps.auth.verifyRequest(c.req.raw);
    if (identity === null) return c.json({ error: 'unauthorized' }, 401);

    const body = (await c.req.json().catch(() => ({}))) as Partial<UndoWorkbenchRequest> & {
      graphId?: string;
    };
    if (typeof body.baseRevision !== 'number') {
      return c.json({ error: 'baseRevision required' }, 400);
    }

    try {
      const result: UndoWorkbenchResponse = await redoDraft(deps, body.baseRevision, body.graphId);
      return c.json(result);
    } catch (error) {
      if (error instanceof DraftMissing) return c.json({ error: 'no draft' }, 404);
      if (error instanceof RevisionConflict) {
        // The body says which refusal it was; the status stays 409 for both, because the
        // client's existing conflict handling keys off it and a cursor at the end is not a
        // success.
        return c.json(
          { error: error.reason, revision: error.revision },
          409,
        );
      }
      throw error;
    }
  });
}
