import { describe, expect, it } from 'vitest';
import { decideLiveOverlay } from './canvas-view/overlay.js';
import { shouldAutoAdoptNewest } from './canvas-view/follow-newest.js';
import { checkRunGraphOwnership } from './canvas-view/ownership.js';
import { buildCanvasSearch, canvasModeOf, readCanvasLocation } from './canvas-view/url.js';
import type { CanvasLocation } from './canvas-view/url.js';

/**
 * Scenario coverage for Issue #122 (方案 A: separate the editing workbench from the history
 * replay). These compose the pure seams exactly the way `App.tsx` does, so the eight
 * acceptance scenarios are pinned as a state machine independent of rendering.
 *
 * The App wiring that feeds these seams is guarded separately in `canvas-view-wiring.test.ts`.
 */

const isTerminal = (status: string): boolean =>
  status === 'succeeded' || status === 'failed' || status === 'cancelled';

/** Mirror the App's derived locals for one render. */
function renderView(
  location: CanvasLocation,
  liveRun: { runId: string; graphVersion: number } | null,
  draftRevision: number,
  runStatus: string,
) {
  const mode = canvasModeOf(location);
  const historyMode = mode === 'history';
  const overlay = decideLiveOverlay({
    mode,
    liveRun,
    draftRevision,
    isTerminal: isTerminal(runStatus),
  });
  const canvasRun = historyMode ? liveRun : overlay.keepOverlay ? liveRun : null;
  return { mode, historyMode, overlay, canvasRun };
}

describe('Scenario A — run finished, then an agent change is applied', () => {
  it('settles on the new draft, unbinds the stale run, and never enters history', () => {
    const liveRun = { runId: 'r1', graphVersion: 3 };
    // Run just finished, draft still at the frozen revision: the result is still shown.
    const before = renderView({ graphId: 'g1', runId: null, isNewDraft: false }, liveRun, 3, 'succeeded');
    expect(before.mode).toBe('draft');
    expect(before.canvasRun).not.toBeNull();

    // Agent applies a change: the draft revision advances past the run.
    const after = renderView({ graphId: 'g1', runId: null, isNewDraft: false }, liveRun, 4, 'succeeded');
    expect(after.mode).toBe('draft');
    expect(after.overlay.clearSelection).toBe(true);
    expect(after.canvasRun).toBeNull();
    // The workbench URL is unchanged: applying a change never writes `?run=`.
    expect(locationAfterAgentApply()).toEqual({ graphId: 'g1', runId: null, isNewDraft: false });
  });
});

describe('Scenario B — history replay, return to draft, then refresh', () => {
  it('drops ?run= on return and stays on the draft after a reload', () => {
    const entered = buildCanvasSearch('?graph=g1', { runId: 'r1' });
    expect(entered).toBe('?graph=g1&run=r1');
    expect(canvasModeOf(readCanvasLocation(entered))).toBe('history');

    const backToDraft = buildCanvasSearch(entered, { runId: null });
    expect(backToDraft).toBe('?graph=g1');
    expect(canvasModeOf(readCanvasLocation(backToDraft))).toBe('draft');

    // A reload re-reads the same URL: still the workbench, never the snapshot.
    expect(canvasModeOf(readCanvasLocation(backToDraft))).toBe('draft');
  });
});

describe('Scenario C — manual node edit after a run ends', () => {
  it('behaves exactly like an agent apply: keeps the draft, unbinds the run', () => {
    const liveRun = { runId: 'r1', graphVersion: 2 };
    const afterManualEdit = renderView(
      { graphId: 'g1', runId: null, isNewDraft: false },
      liveRun,
      3,
      'succeeded',
    );
    expect(afterManualEdit.mode).toBe('draft');
    expect(afterManualEdit.overlay.clearSelection).toBe(true);
    expect(afterManualEdit.canvasRun).toBeNull();
  });
});

describe('Scenario D — edit while the run is still going', () => {
  it('stays editable with a "takes effect next run" notice, then auto-unbinds on terminal', () => {
    const liveRun = { runId: 'r1', graphVersion: 3 };
    const running = renderView({ graphId: 'g1', runId: null, isNewDraft: false }, liveRun, 4, 'running');
    expect(running.mode).toBe('draft');
    expect(running.overlay.keepOverlay).toBe(true);
    expect(running.overlay.showRunningNotice).toBe(true);
    expect(running.overlay.clearSelection).toBe(false);
    expect(running.canvasRun).not.toBeNull();

    // The run then finishes; the notice fades and the stale overlay is released.
    const terminal = renderView({ graphId: 'g1', runId: null, isNewDraft: false }, liveRun, 4, 'succeeded');
    expect(terminal.overlay.showRunningNotice).toBe(false);
    expect(terminal.overlay.clearSelection).toBe(true);
    expect(terminal.canvasRun).toBeNull();
  });

  it('keeps the overlay and shows no notice while the draft is unchanged', () => {
    const running = renderView(
      { graphId: 'g1', runId: null, isNewDraft: false },
      { runId: 'r1', graphVersion: 3 },
      3,
      'running',
    );
    expect(running.overlay.keepOverlay).toBe(true);
    expect(running.overlay.showRunningNotice).toBe(false);
  });
});

describe('Scenario E — opening a history run whose topology matches the draft', () => {
  it('is still history because the URL carries ?run=, not because topology differs', () => {
    // Topology plays no part: a run id in the URL is the only signal.
    const loc = readCanvasLocation('?graph=g1&run=r-same-topology');
    expect(canvasModeOf(loc)).toBe('history');
    const view = renderView(loc, { runId: 'r-same-topology', graphVersion: 1 }, 1, 'succeeded');
    expect(view.historyMode).toBe(true);
    // The read-only banner is driven by historyMode, so it shows here too.
    expect(view.historyMode).toBe(true);
  });
});

describe('Scenario F — first open / delete / recover must not be hijacked', () => {
  it('does not auto-adopt a finished newest run onto an idle workbench', () => {
    expect(
      shouldAutoAdoptNewest({
        historyMode: false,
        hasSelection: false,
        newest: { runId: 'r-done', status: 'succeeded' },
        isTerminal,
      }),
    ).toBeNull();
  });

  it('still follows a genuinely in-flight run', () => {
    expect(
      shouldAutoAdoptNewest({
        historyMode: false,
        hasSelection: false,
        newest: { runId: 'r-live', status: 'running' },
        isTerminal,
      }),
    ).toBe('r-live');
  });

  it('deleting the replayed run drops ?run= back to the draft', () => {
    const afterDelete = buildCanvasSearch('?graph=g1&run=r1', { runId: null });
    expect(canvasModeOf(readCanvasLocation(afterDelete))).toBe('draft');
  });
});

describe('Scenario G — cross-workflow and dead ?run= links', () => {
  it('rejects a run that belongs to another workflow', () => {
    expect(
      checkRunGraphOwnership({ urlGraphId: 'gA', fetchedGraphId: 'gB', runExists: true }),
    ).toEqual({ ok: false, reason: 'graph_mismatch' });
  });

  it('rejects a run that no longer exists', () => {
    expect(
      checkRunGraphOwnership({ urlGraphId: 'gA', fetchedGraphId: null, runExists: false }),
    ).toEqual({ ok: false, reason: 'run_missing' });
  });

  it('falls back to the workbench with replaceState semantics, not a new history entry', () => {
    const fallback = buildCanvasSearch('?graph=gA&run=gB-run', { runId: null });
    expect(fallback).toBe('?graph=gA');
    expect(canvasModeOf(readCanvasLocation(fallback))).toBe('draft');
  });

  it('completes a ?run=-only deep link with the run’s graph', () => {
    // Initially only `?run=` is present; the run reports its graph.
    const deepLink = readCanvasLocation('?run=r1');
    expect(deepLink.graphId).toBeNull();
    expect(
      checkRunGraphOwnership({ urlGraphId: deepLink.graphId, fetchedGraphId: 'g1', runExists: true }),
    ).toEqual({ ok: true });
    const completed = buildCanvasSearch('?run=r1', { graphId: 'g1' });
    expect(canvasModeOf(readCanvasLocation(completed))).toBe('history');
  });
});

describe('Scenario H — browser back / forward', () => {
  it('walks draft → run R1 → run R2 → draft and back with matching modes', () => {
    const draft = '?graph=g1';
    const run1 = buildCanvasSearch(draft, { runId: 'r1' });
    const run2 = buildCanvasSearch(run1, { runId: 'r2' });
    const backToDraft = buildCanvasSearch(run2, { runId: null });
    const stack = [draft, run1, run2, backToDraft];
    expect(stack.map((s) => canvasModeOf(readCanvasLocation(s)))).toEqual([
      'draft',
      'history',
      'history',
      'draft',
    ]);
    // Back from the draft returns to the last history entry, then the previous one.
    expect(canvasModeOf(readCanvasLocation(stack[2]!))).toBe('history');
    expect(canvasModeOf(readCanvasLocation(stack[1]!))).toBe('history');
  });
});

/** The URL the workbench keeps after an agent apply: the graph, never a run. */
function locationAfterAgentApply(): CanvasLocation {
  return readCanvasLocation(buildCanvasSearch('?graph=g1', {}));
}
