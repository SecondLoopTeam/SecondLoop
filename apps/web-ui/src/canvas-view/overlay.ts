/**
 * Whether the selected run's live state should still be painted over the draft (Issue #122).
 *
 * The workbench can carry a run that is either still going or just finished. Painting its
 * node status / logs over the canvas is useful — right up until the draft moves past the
 * revision the run froze. From then on the run's overlay describes a version the operator no
 * longer sees, so it must be dropped (and the run unselected) rather than left to mislead.
 *
 * The load-bearing fact: a run freezes `runs.graphVersion` aligned to `draft.revision` at
 * trigger time (`apps/selfhost-server/src/run-graph-helpers.ts`). So
 * `draftRevision > liveRun.graphVersion` is a sufficient signal that the draft has moved past
 * this run. Pure translation/zoom never bumps `preview.revision`, so it never trips this.
 */

export interface LiveRunLike {
  runId: string;
  graphVersion: number;
}

export interface OverlayDecision {
  /** Keep painting the run's live status/logs over the canvas. */
  keepOverlay: boolean;
  /** The run's overlay now describes a superseded revision. */
  stale: boolean;
  /** While running, tell the operator their new edits take effect next run. */
  showRunningNotice: boolean;
  /** Drop the run selection so the canvas returns to a clean draft. */
  clearSelection: boolean;
}

export interface DecideLiveOverlayInput {
  mode: 'draft' | 'history';
  liveRun: LiveRunLike | null;
  draftRevision: number;
  isTerminal: boolean;
}

export function decideLiveOverlay({
  mode,
  liveRun,
  draftRevision,
  isTerminal,
}: DecideLiveOverlayInput): OverlayDecision {
  // History replay owns the whole canvas; the run is the content, never an "overlay" to drop.
  if (mode === 'history') {
    return { keepOverlay: true, stale: false, showRunningNotice: false, clearSelection: false };
  }

  // Draft mode with no live run selected: nothing to overlay or clear.
  if (liveRun === null) {
    return { keepOverlay: false, stale: false, showRunningNotice: false, clearSelection: false };
  }

  const draftAdvanced = draftRevision > liveRun.graphVersion;

  if (!isTerminal) {
    // Still running: keep the live status visible, but if the draft moved on warn that this
    // run is on the pre-edit version and the edits land next run.
    return {
      keepOverlay: true,
      stale: false,
      showRunningNotice: draftAdvanced,
      clearSelection: false,
    };
  }

  // Terminal: if the draft advanced, the frozen run is stale — drop it and let the selection
  // go so the canvas settles on the clean new draft. Otherwise keep showing the result.
  return {
    keepOverlay: !draftAdvanced,
    stale: draftAdvanced,
    showRunningNotice: false,
    clearSelection: draftAdvanced,
  };
}
