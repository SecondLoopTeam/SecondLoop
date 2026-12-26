import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * Source-level wiring locks for Issue #122 (separate the editing workbench from the history
 * replay). The pure decisions live in `canvas-view/*`; the behavioural scenarios in
 * `canvas-view-scenarios.test.ts`. This file pins that `App.tsx` actually feeds those seams
 * and that the read-only safety guards (#95 / #82) survive the refactor.
 */

const app = readFileSync(new URL('./App.tsx', import.meta.url), 'utf8');
const topRail = readFileSync(new URL('./shell/CanvasTopRail.tsx', import.meta.url), 'utf8');
const drawer = readFileSync(new URL('./shell/NodeDetailDrawer.tsx', import.meta.url), 'utf8');
const stepCard = readFileSync(
  new URL('../../../packages/ui-canvas/src/StepCard.tsx', import.meta.url),
  'utf8',
);

describe('mode is derived from the URL, not from topology', () => {
  it('uses the view-mode router and historyMode', () => {
    expect(app).toContain('useCanvasViewMode()');
    expect(app).toMatch(/const historyMode = viewMode\.mode === 'history';/u);
    expect(app).toContain('const viewingSnapshot = historyMode;');
  });

  it('drops the old implicit snapshot inference entirely', () => {
    expect(app).not.toContain('snapshotDismissed');
    expect(app).not.toContain('topologyDiffersFromDraft');
    expect(app).not.toMatch(/snapshotDiffers/u);
  });

  it('banners are driven by historyMode', () => {
    // The read-only banner condition is the mode, so a same-topology run still shows it.
    expect(topRail).toContain('data-snapshot-banner="true"');
    expect(topRail).toMatch(/\{props\.viewingSnapshot \? \(/u);
    expect(app).toContain('viewingSnapshot={viewingSnapshot}');
  });
});

describe('overlay keep / unbind seam', () => {
  it('derives the live overlay and gates the canvas run on it', () => {
    expect(app).toContain('decideLiveOverlay({');
    expect(app).toContain('const canvasRun = historyMode ? run : overlay.keepOverlay ? run : null;');
    expect(app).toContain('const canvasEvents = canvasRun === null ? [] : displayEvents;');
    // The canvas and the drawer receive the gated run/events, not the raw ones.
    expect(app).toMatch(/run=\{canvasRun\}/u);
    expect(app).toMatch(/events=\{canvasEvents\}/u);
  });

  it('unbinds a stale run through one effect keyed on clearSelection', () => {
    expect(app).toContain('if (!overlay.clearSelection) return;');
    expect(app).toContain('}, [historyMode, selectedRunId, overlay.clearSelection]);');
  });

  it('surfaces the "takes effect next run" notice while a running run is superseded', () => {
    expect(app).toContain('data-running-notice="true"');
    expect(app).toContain('当前运行使用的是修改前版本，新修改将在下次运行生效');
  });
});

describe('entry / exit navigation is atomic and routed', () => {
  it('history selection pushes ?run= and collapses any open preview first', () => {
    expect(app).toMatch(/viewMode\.enterHistory\(/u);
    expect(app).toMatch(/viewMode\.switchHistoryRun\(/u);
    // Both the run-history menu and the palette route through the one history entry, which
    // cancels any open preview before the replay opens (review P1-2).
    const onSelect = app.slice(app.indexOf('onSelect={(runId) => {'), app.indexOf('onLoadMore='));
    expect(onSelect).toContain('enterHistoryRun(runId);');
    const enter = app.slice(
      app.indexOf('const enterHistoryRun = useCallback('),
      app.indexOf('const handleOpenDefaultGraph = useCallback('),
    );
    expect(enter).toContain("dispatch({ type: 'cancelled' })");
    expect(enter).toContain('viewMode.enterHistory(');
    expect(enter).toContain('viewMode.switchHistoryRun(');
  });

  it('returning to the draft uses returnToDraft and reloads the latest draft', () => {
    expect(app).toMatch(/const handleReturnToDraft = useCallback/u);
    expect(app).toMatch(/viewMode\.returnToDraft\(activeGraphIdRef\.current\)/u);
    expect(app).toMatch(/handleReturnToDraft[\s\S]*?workbench[\s\S]*?\.reload\(\)[\s\S]*?resetPreviewFromWorkbench/u);
    // Both exit affordances (top banner + drawer button) call it.
    expect(app).toContain('onReturnToDraft={() => handleReturnToDraft()}');
    expect(topRail).toContain('onClick={() => props.onReturnToDraft()}');
    expect(app).toContain('onExitSnapshot={() => handleReturnToDraft()}');
    expect(drawer).toContain('onExitSnapshot');
  });

  it('a real workflow switch leaves history and clears ?run=', () => {
    // chooseGraphId drops the run on a real switch (but keeps a link run on first resolution).
    expect(app).toMatch(/if \(!keepInitialRun\) url\.searchParams\.delete\('run'\);/u);
    expect(app).toContain('viewMode.syncFromUrl();');
  });
});

describe('deep-link ownership and fallback', () => {
  it('checks ownership and falls back with the router (replaceState, never push)', () => {
    expect(app).toContain('checkRunGraphOwnership({');
    expect(app).toMatch(/getRunGraph\(runId\)/u);
    expect(app).toContain('viewMode.replaceInvalidRunFallback(');
    expect(app).toMatch(/该历史运行不存在或不属于当前工作流/u);
  });
});

describe('browser back / forward reconciliation', () => {
  it('listens to popstate and reconciles selection + snapshot + reload', () => {
    expect(app).toContain("addEventListener('popstate', onPopState)");
    const effect = app.slice(app.indexOf('const onPopState = '), app.indexOf("addEventListener('popstate'"));
    expect(effect).toContain('setSelectedRunId(null)');
    expect(effect).toContain('setSnapshotGraph(null)');
    expect(effect).toContain('workbenchRef.current.reload()');
    expect(effect).toContain("dispatch({ type: 'cancelled' })");
    // Forward into history clears verification and cancels the preview; the snapshot effect
    // re-selects the run only after ownership is verified (review P1-3).
    expect(effect).toContain('setVerifiedHistoryRunId(null)');
    expect(app).toMatch(/setSnapshotRunId\(runId\)/u);
  });
});

describe('read-only safety guards survive (#95 / #82)', () => {
  it('keeps the shared write guard on every draft handler', () => {
    const guards = (app.match(/viewingSnapshotRef\.current/gu) ?? []).length;
    expect(guards).toBeGreaterThanOrEqual(30);
    expect(app).toContain('viewingSnapshotRef.current = viewingSnapshot;');
    expect(app).toMatch(/if \(viewingSnapshotRef\.current\) return;/u);
  });

  it('disables single-step AI and the visible edit affordances in history', () => {
    expect(app).toContain('useStepEditTasks(graph?.graphId ?? null, graph !== null && !viewingSnapshot)');
    expect(app).toMatch(/readOnly=\{viewingSnapshot\}/u);
    // #120 renamed the tidy flag: the tidy button is disabled through one derived var that
    // already folds in the history read-only state.
    expect(app).toContain('const tidyDisabled = viewingSnapshot || newDraft || tidying || autoTidying;');
    expect(app).toMatch(/tidyDisabled=\{tidyDisabled\}/u);
  });

  it('hides the #95 diagnose / rerun controls in the drawer and the step card when read-only', () => {
    // Drawer: diagnose requires onDiagnoseFailure AND not readOnly; rerun controls are disabled
    // and the revision-retry block is withheld entirely (review P0-1).
    expect(drawer).toMatch(/props\.readOnly !== true &&[\s\S]*?props\.onDiagnoseFailure !== undefined/u);
    expect(drawer).toMatch(/disabled=\{!props\.runAvailable \|\| props\.readOnly === true\}/u);
    expect(drawer).toContain('{props.readOnly === true ? null : (');
    // StepCard: canDiagnoseFailure is gated on readOnly, and the floating/detailed rerun
    // actions are hidden while read-only.
    expect(stepCard).toMatch(/runtime\.readOnly !== true &&[\s\S]*?runtime\.onDiagnoseFailure !== undefined/u);
    expect(stepCard).toContain('{detailed && runtime.readOnly !== true ? (');
  });

  it('makes the drawer read-only with the exit action', () => {
    expect(drawer).toContain('readOnly');
    expect(drawer).toContain('正在查看历史运行快照');
    expect(drawer).toContain('返回编辑草稿');
  });
});

describe('follow-newest never pulls a finished run onto the draft', () => {
  it('routes auto-adoption through shouldAutoAdoptNewest', () => {
    expect(app).toContain('shouldAutoAdoptNewest({');
    expect(app).toContain('isTerminal: isTerminalRunStatus,');
  });
});
