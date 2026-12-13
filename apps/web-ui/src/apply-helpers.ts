import type { CanvasPositions } from '@secondloop/core';

/**
 * Pure decisions used by the shell's apply paths.
 *
 * They live in their own module so the two invariants the code review cared about can be
 * tested directly (rather than by scanning App.tsx source strings):
 *
 * 1. A direct agent apply carries the proposal's own base revision, so a manual edit made
 *    while the conversation was open is not silently overwritten (CAS).
 * 2. A batch that adds nodes without a layout position needs a layout pass; a batch whose
 *    new nodes were dropped or already positioned does not.
 */

/**
 * The revision a direct apply must send.
 *
 * The proposal's `baseRevision` (captured when its tool validated) wins: if the draft has
 * moved since, the server rejects the stale base with a 409 instead of clobbering the manual
 * edit. `currentRevision` is only a fallback for a reply that carried none.
 */
export function proposalBaseRevision(
  proposalBaseRevision: number | undefined,
  currentRevision: number,
): number {
  return proposalBaseRevision ?? currentRevision;
}

/**
 * Whether a batch's newly added nodes need a layout pass.
 *
 * A node that already has a position (from a prior layout) or a drop point (from a manual
 * drag) is left where it is; only the rest would otherwise stack at the origin.
 */
export function needsNodeLayout(
  addedNodeIds: readonly string[],
  positions: CanvasPositions,
  introduced: CanvasPositions,
): boolean {
  return addedNodeIds.some(
    (id) => positions[id] === undefined && introduced[id] === undefined,
  );
}

/** Shown when a direct apply loses the revision race; guides the operator to re-preview. */
export const PROPOSAL_CONFLICT_MESSAGE =
  '画布已被修改（版本冲突），已刷新到最新草稿。请点击「预览差异」基于最新草稿重新校验，或让 Agent 重新生成。';