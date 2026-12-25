/**
 * The canvas's URL contract (Issue #122).
 *
 * The canvas has exactly two user-visible modes and the URL is the single source of truth
 * for which one is showing:
 *
 *   `?graph=<graphId>`            → the editing workbench (draft, editable)
 *   `?graph=<graphId>&run=<runId>`→ the read-only history replay
 *   `?run=<runId>` (no graph)     → a deep link into history; the graph is normalised in
 *
 * Nothing about the *shape* of a run's graph decides the mode any more — a run whose topology
 * happens to match the draft is still a history replay while `?run=` is present, and a live run
 * started from the workbench never enters history just because the draft moved on.
 */

export interface CanvasLocation {
  graphId: string | null;
  runId: string | null;
  isNewDraft: boolean;
}

export type CanvasMode = 'draft' | 'history';

/** Parse the parts of the location bar the canvas cares about. */
export function readCanvasLocation(search: string): CanvasLocation {
  const params = new URLSearchParams(search);
  const graph = params.get('graph');
  const run = params.get('run');
  return {
    graphId: graph === null || graph === '' ? null : graph,
    runId: run === null || run === '' ? null : run,
    isNewDraft: params.get('new') === '1',
  };
}

/**
 * The only routing truth: a run id in the URL means a read-only history replay, no run id
 * means the editable workbench. Everything else (banners, guards, overlays) derives from this.
 */
export function canvasModeOf(loc: CanvasLocation): CanvasMode {
  return loc.runId !== null ? 'history' : 'draft';
}

/**
 * Rebuild the search string from the current one, changing only what the patch names.
 *
 * `undefined` leaves a key untouched, `null` removes it. Other query params (`new`, `graph`,
 * …) are preserved so this composes with the workflow chooser's own URL writes.
 */
export function buildCanvasSearch(
  current: string,
  patch: { graphId?: string | null; runId?: string | null },
): string {
  const params = new URLSearchParams(current);
  if (patch.graphId !== undefined) {
    if (patch.graphId === null) params.delete('graph');
    else params.set('graph', patch.graphId);
  }
  if (patch.runId !== undefined) {
    if (patch.runId === null) params.delete('run');
    else params.set('run', patch.runId);
  }
  const next = params.toString();
  return next === '' ? '' : `?${next}`;
}

/** Whether a value names a run (non-null, non-empty). */
export function isRunUrl(value: string | null | undefined): value is string {
  return typeof value === 'string' && value !== '';
}
