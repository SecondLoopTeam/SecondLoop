import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * Source-level locks for the local new-draft state machine (方案 B).
 *
 * The behavioural half lives in `new-draft.test.tsx`. This file pins the guards that make the
 * server's `resolveGraphId` fallback-to-latest impossible to hit silently from any path the
 * hidden chrome cannot reach in a DOM test.
 */
const app = readFileSync(new URL('./App.tsx', import.meta.url), 'utf8').replace(/\r\n/g, '\n');

function body(start: string, end: string): string {
  const from = app.indexOf(start);
  const to = app.indexOf(end, from + start.length);
  if (from < 0 || to < 0) throw new Error(`slice not found: ${start} -> ${end}`);
  return app.slice(from, to);
}

describe('new draft state entry and URL', () => {
  it('keeps the draft local in the workbench load seam', () => {
    const seam = body('const workbenchLoadSeqRef = useRef(', 'const hasValidGraphId = useCallback(');
    expect(seam).toContain('const startedInNewDraft = newDraftRef.current;');
    expect(seam).toContain('const graphId = activeGraphIdRef.current;');
    expect(seam).toContain('const epoch = draftEpochRef.current;');
    expect(seam).toMatch(/if \(newDraftRef\.current\) return localNewDraftWorkbench\(\);/u);
    expect(seam).toContain('if (superseded === null || superseded.seq === seq) {');
    expect(seam).toContain('if (startedInNewDraft) return currentHookState();');
    expect(seam).toContain('draftEpochRef.current !== epoch || activeGraphIdRef.current !== graphId');
    expect(seam).toMatch(/superseded\.graphId === activeGraphIdRef\.current &&\s*superseded\.epoch === draftEpochRef\.current/u);
    expect(seam).toContain('if (!superseded.settled) {');
    expect(seam).toContain('if (superseded.rejected) {');
    expect(seam).toContain('const resolved = superseded.resolvedState;');
    expect(seam).toContain('if (scopeMatches && !hookHasLocalProgressBeyond(resolved)) return resolved;');
    expect(seam).toContain('record.settled = true;');
    expect(seam).toContain('const currentRevision = currentDraftRevision(current);');
    expect(seam).toContain('if (currentRevision < resolved.revision) return false;');
    expect(seam).toContain('return emptyStateForGraph(activeGraphId);');
    expect(seam).toContain('revision: currentDraftRevision(current),');
    expect(seam).toContain('return currentHookState();');
    expect(app).toContain("url.searchParams.set('new', '1')");
    expect(app).toContain("url.searchParams.delete('new')");
    expect(app).toContain("readNewDraftFromUrl");
    expect(app).toContain("get('new') === '1'");
    // ?new=1&graph=old is normalised on load: the stale graph parameter is removed.
    expect(app).toMatch(/if \(!newDraftRef\.current\) return;\s*const url = new URL\(window\.location\.href\);\s*if \(url\.searchParams\.get\('new'\) !== '1'\) return;/u);
  });

  it('clears every workflow-scoped slice and resets preview when entering the new draft', () => {
    const enter = body('const enterNewDraft = useCallback(', 'const handleCreateWorkflow = useCallback(');
    for (const line of [
      'setBuildJob(null);',
      'setSelectedRunId(null);',
      'setRuns([]);',
      'setRunHistory([]);',
      'setRunCursor(null);',
      'setPendingApprovals([]);',
      'setDeliverables([]);',
      'setShellError(null);',
      'setTrialState(DEFAULT_TRIAL_STATE);',
      'setAgentNotice(null);',
      'draftEpochRef.current += 1;',
      'resetPreviewFromWorkbench({ revision: 0, canUndo: false, canRedo: false })',
      'chooseGraphId(null);',
      "url.searchParams.delete('graph');",
      "url.searchParams.set('new', '1');",
    ]) {
      expect(enter).toContain(line);
    }
  });

  it('bumps the draft epoch only when chooseGraphId really switches or leaves the new draft', () => {
    const choose = body('const chooseGraphId = useCallback(', 'const [workflows, setWorkflows]');
    expect(choose).toContain('const switching = activeGraphIdRef.current !== graphId;');
    expect(choose).toContain('const leavingNewDraft = graphId !== null && newDraftRef.current;');
    expect(choose).toContain('if (switching || leavingNewDraft) draftEpochRef.current += 1;');
    expect(choose).not.toMatch(/const chooseGraphId = useCallback\(\(graphId: string \| null\) => \{\s*draftEpochRef\.current \+= 1;/u);
  });

  it('keeps ?new=1 reloads on the local draft instead of resolving the default workflow', () => {
    const effect = body('loadInitialWorkflows()\n      .then((result) => {', 'listWorkflowTemplates()');
    expect(effect).toMatch(/if \(newDraftRef\.current\) \{[\s\S]*?bootstrappingGraphRef\.current = false;[\s\S]*?return;/u);
  });

  it('hides or disables every workflow-scoped chrome while in the new draft', () => {
    expect(app).toContain('canRun={graph !== null && buildJob === null && !newDraft && !viewingSnapshot}');
    expect(app).toMatch(/runDisabledTitle=\{/u);
    expect(app).toContain('新建工作流草稿尚未保存，暂不能运行');
    expect(app).toContain('tidyDisabled={tidyDisabled}');
    expect(app).toContain('const tidyDisabled = viewingSnapshot || newDraft || tidying || autoTidying;');
    expect(app).toMatch(/trialSlot=\{\s*newDraft \? null : \(/u);
    expect(app).toContain('canUndo={!newDraft && preview.canUndo && !viewingSnapshot}');
    expect(app).toContain('canRedo={!newDraft && preview.canRedo && !viewingSnapshot}');
    expect(app).toMatch(/newDraft \? null : \(\s*<SharedSettingsRail/u);
    expect(app).toMatch(/buildJob === null && !newDraft \? \(\s*<WorkflowAgentPanel/u);
  });
});

describe('new draft request guard', () => {
  it('defines one shared valid-graph guard and uses it across graph-scoped paths', () => {
    expect(app).toMatch(/const hasValidGraphId = useCallback\(\s*\(\): boolean => !newDraftRef\.current && activeGraphIdRef\.current !== null,/u);
    expect(app).toContain('const captureDraftScope = useCallback(');
    expect(app).toContain('const isDraftScopeCurrent = useCallback(');
    const guardUses =
      (app.match(/hasValidGraphId\(\)/gu) ?? []).length +
      (app.match(/captureDraftScope\(\)/gu) ?? []).length +
      (app.match(/isDraftScopeCurrent\(/gu) ?? []).length;
    expect(guardUses).toBeGreaterThanOrEqual(50);
  });

  it('gates every handler named in the safety review', () => {
    const slices: Array<[string, string, string, string]> = [
      ['propose', 'const propose = useCallback(', 'const commitAppliedBatch = useCallback(', 'captureDraftScope()'],
      ['commitAppliedBatch', 'const commitAppliedBatch = useCallback(', 'const applyPreview = useCallback(', 'isDraftScopeCurrent('],
      ['applyPreview', 'const applyPreview = useCallback(', 'const applyProposalDirect = useCallback(', 'captureDraftScope()'],
      ['applyProposalDirect', 'const applyProposalDirect = useCallback(', 'const applyMutationsDirect = useCallback(', 'captureDraftScope()'],
      ['applyMutationsDirect', 'const applyMutationsDirect = useCallback(', '/* ---- Issue #52 stage B', 'captureDraftScope()'],
      ['handleAcceptEvolution', 'const handleAcceptEvolution = useCallback(', 'const handleRejectEvolution = useCallback(', 'captureDraftScope()'],
      ['handleRejectEvolution', 'const handleRejectEvolution = useCallback(', 'const handleRestoreEvolution = useCallback(', 'captureDraftScope()'],
      ['handleRestoreEvolution', 'const handleRestoreEvolution = useCallback(', 'Serial queue for manual shared-settings writes', 'captureDraftScope()'],
      ['flushSharedPersist', 'const flushSharedPersist = useCallback(', 'const persistSharedSettings = useCallback(', 'captureDraftScope()'],
      ['persistSharedSettings', 'const persistSharedSettings = useCallback(', 'const handleUndo = useCallback(', 'hasValidGraphId()'],
      ['handleUndo', 'const handleUndo = useCallback(', 'const handleBootstrap = useCallback(', 'captureDraftScope()'],
      ['handleStartRun', 'const handleStartRun = useCallback(', 'const handleAccountPreflightCancel = useCallback(', 'captureDraftScope()'],
      ['handleAccountPreflightConfirm', 'const handleAccountPreflightConfirm = useCallback(', 'const handleReplay = useCallback(', 'captureDraftScope()'],
      ['handleReplay', 'const handleReplay = useCallback(', 'const handlePreflightAction = useCallback(', 'captureDraftScope()'],
      ['handlePreflightAction', 'const handlePreflightAction = useCallback(', 'const handlePreflightGoFill = useCallback(', 'captureDraftScope()'],
      ['flushPositions', 'const flushPositions = useCallback(', 'const handlePositionsChange = useCallback(', 'captureDraftScope()'],
      ['handlePositionsChange', 'const handlePositionsChange = useCallback(', 'Flush the debounced draft writes', 'hasValidGraphId()'],
      ['handleTidy', 'const handleTidy = useCallback(', 'const withNode = useCallback(', 'captureDraftScope()'],
      ['handleRedo', 'const handleRedo = useCallback(', 'const switchWorkflow = useCallback(', 'captureDraftScope()'],
      ['handleUploadSharedAssets', 'const handleUploadSharedAssets = useCallback(', 'const handleRevealSecret = useCallback(', 'captureDraftScope()'],
      ['handleRevealSecret', 'const handleRevealSecret = useCallback(', 'const handleSaveSecret = useCallback(', 'captureDraftScope()'],
      ['handleSaveSecret', 'const handleSaveSecret = useCallback(', 'const handleRenameSecret = useCallback(', 'captureDraftScope()'],
      ['handleRenameSecret', 'const handleRenameSecret = useCallback(', 'const handleReplaceArtifact = useCallback(', 'captureDraftScope()'],
      ['loadMoreRuns', 'const loadMoreRuns = useCallback(', 'Toggle 「收藏锁定」', 'hasValidGraphId()'],
      ['submitAgent', 'const submitAgent = useCallback(', 'const handleBlackboardChange = useCallback(', 'hasValidGraphId()'],
      ['handleBlackboardChange', 'const handleBlackboardChange = useCallback(', 'const highlight: FlowHighlight', 'hasValidGraphId()'],
      ['reloadAfterConflict', 'const reloadAfterConflict = useCallback(', 'const propose = useCallback(', 'isDraftScopeCurrent('],
      ['resyncAfterExhausted', 'const resyncAfterExhausted = useCallback(', 'const reloadAfterConflict = useCallback(', 'isDraftScopeCurrent('],
      ['refreshPendingApprovals', 'const refreshPendingApprovals = useCallback(', 'const markCheckpointResolved = useCallback(', 'isDraftScopeCurrent('],
    ];
    for (const [name, start, end, guard] of slices) {
      expect(body(start, end), name).toContain(guard);
    }
    expect(
      body('const reloadEvolution = useCallback(', 'useEffect(() => {\n    void reloadEvolution(evolutionGraphId);'),
    ).toContain('newDraftRef.current');
  });

  it('re-checks the captured draft scope after every await on the P0/P1 paths', () => {
    const startRun = body('const handleStartRun = useCallback(', 'const handleAccountPreflightCancel = useCallback(');
    expect((startRun.match(/isDraftScopeCurrent\(scope\)/gu) ?? []).length).toBeGreaterThanOrEqual(4);
    expect(startRun).toContain('graphId,');
    expect(startRun).toContain('listRuns({ graphId })');

    const preflight = body('const handleAccountPreflightConfirm = useCallback(', 'const handleReplay = useCallback(');
    expect((preflight.match(/isDraftScopeCurrent\(scope\)/gu) ?? []).length).toBeGreaterThanOrEqual(4);
    expect(preflight).toContain('await commitAppliedBatchRef.current(result, undefined, { flushPending: false });');
    expect(preflight).toContain('listRuns({ graphId })');

    const replay = body('const handleReplay = useCallback(', 'const handlePreflightAction = useCallback(');
    expect((replay.match(/isDraftScopeCurrent\(scope\)/gu) ?? []).length).toBeGreaterThanOrEqual(2);
    expect(replay).toContain('listRuns({ graphId })');

    const undo = body('const handleUndo = useCallback(', 'const handleBootstrap = useCallback(');
    expect(undo).toMatch(/const result = await undoWorkbench\([\s\S]*?if \(!isDraftScopeCurrent\(scope\)\) return;\s*workbench\.replace/u);

    const redo = body('const handleRedo = useCallback(', 'const switchWorkflow = useCallback(');
    expect(redo).toMatch(/const state = await redoWorkbench\([\s\S]*?if \(!isDraftScopeCurrent\(scope\)\) return;\s*workbench\.replace/u);

    const flushPositions = body('const flushPositions = useCallback(', 'const handlePositionsChange = useCallback(');
    expect(flushPositions).toMatch(/await saveWorkbench\([\s\S]*?if \(!isDraftScopeCurrent\(scope\)\) return \{ revision: null, conflict: false \};\s*dispatch/u);
    expect(flushPositions).toContain('graphId: scope.graphId');

    const reloadAfterConflict = body('const reloadAfterConflict = useCallback(', 'const propose = useCallback(');
    expect(reloadAfterConflict).toMatch(/const state = await getWorkbench\(scope\.graphId\);[\s\S]*?if \(!appMountedRef\.current \|\| !isDraftScopeCurrent\(scope\)\) return;/u);
    expect(reloadAfterConflict).toContain('draftEditEpochRef.current !== startedEditEpoch');
    expect(reloadAfterConflict).toContain('isMigrationDraftWritePaused(scope)');

    const saveSecret = body('const handleSaveSecret = useCallback(', 'const handleRenameSecret = useCallback(');
    expect((saveSecret.match(/isDraftScopeCurrent\(scope\)/gu) ?? []).length).toBeGreaterThanOrEqual(4);
    const upload = body('const handleUploadSharedAssets = useCallback(', 'const handleRevealSecret = useCallback(');
    expect((upload.match(/isDraftScopeCurrent\(scope\)/gu) ?? []).length).toBeGreaterThanOrEqual(4);

    const preflightAction = body('const handlePreflightAction = useCallback(', 'const handlePreflightGoFill = useCallback(');
    expect(preflightAction).toMatch(/const refreshed = await refreshSkills\(\);[\s\S]*?if \(!isDraftScopeCurrent\(scope\)\) return;/u);
    expect((preflightAction.match(/isDraftScopeCurrent\(scope\)/gu) ?? []).length).toBeGreaterThanOrEqual(2);

    const onResumed = body('onResumed={(newRunId) => {', '        />\n      )}');
    expect(onResumed).toMatch(/markCheckpointResolved\(loginDrawer\);\s*if \(!hasValidGraphId\(\)\) return;\s*const graphId = activeGraphIdRef\.current;\s*if \(graphId === null\) return;\s*setSelectedRunId\(newRunId\);/u);
    expect(onResumed).toContain('listRuns({ graphId })');
  });

  it('guards the poll effects, auto-open popup and hide flush', () => {
    expect(app).toMatch(/const poll = \(\): void => \{\s*if \(!hasValidGraphId\(\)\) \{/u);
    expect(app).toMatch(/const poll = \(\): void => \{\s*if \(!hasValidGraphId\(\)\) \{\s*if \(active\) \{/u);
    expect(app).toMatch(/useEffect\(\(\) => \{\s*if \(!hasValidGraphId\(\)\) return;\s*const modalBusy =/u);
    expect(app).toMatch(/const flushPending = \(\): void => \{\s*if \(!hasValidGraphId\(\)\) return;/u);
    expect(body('const refreshPendingApprovals = useCallback(', 'const markCheckpointResolved = useCallback(')).toContain('listPendingApprovals(scope.graphId)');
  });

  it('does not pull the operator out of the new draft when deleting another workflow', () => {
    const del = body('const handleDeleteWorkflow = useCallback(', 'Start a build job from a sentence');
    expect(del).toMatch(/setWorkflows\(result\.workflows\);[\s\S]*?if \(newDraftRef\.current\) return;/u);
  });
});

describe('three persistence exits', () => {
  it('creates a blank workflow on the first starter node against revision 1', () => {
    const starter = body('const handleAddStarterNode = useCallback(', 'const handleCreateBlank = useCallback(');
    expect(starter).toContain("createWorkflow({ name: '未命名工作流', seed: 'blank' })");
    expect(starter).toContain('baseRevision = 1;');
    expect(starter).toMatch(/if \(!stillOwnNewDraft\(\)\) \{[\s\S]*?refreshWorkflows\(\)[\s\S]*?return;\s*\}[\s\S]*?targetGraphId = created\.workflow\.graphId;\s*exitNewDraft\(\);\s*chooseGraphId\(targetGraphId\);/u);
    expect(starter).toContain('if (isDraftScopeCurrent(scope)) reportError(cause);');
    expect(starter).toMatch(/cause instanceof ApiRequestError && cause\.status === 409[\s\S]*?await reloadAfterConflict\(\);/u);
    expect(app).toContain('if (starterNodeBusyRef.current) return;');
    expect(starter).toContain('starterNodeBusyRef.current = true;');
  });

  it('clears the new draft before choosing the settled AI graph', () => {
    const settled = body('const settledGraphId = summary?.graphId ?? buildJob.graphId;', '// After a settled build hands the canvas back');
    expect(settled.indexOf('exitNewDraft()')).toBeGreaterThan(-1);
    expect(settled.indexOf('exitNewDraft()')).toBeLessThan(settled.indexOf('chooseGraphId('));
    expect(settled).toContain('if (scope === null || !isDraftScopeCurrent(scope)) return;');
    expect(settled).toMatch(/try \{\s*refreshed = await refreshWorkflows\(\);/u);
    expect(settled).toMatch(/catch \(cause\) \{\s*if \(!isDraftScopeCurrent\(scope\)\) return;\s*adoptUnloadedGraphFallback\(scope\.graphId, cause\);/u);
  });

  it('clears the new draft before choosing the template graph and on switch/default', () => {
    const template = body('const handleCreateFromTemplate = useCallback(', 'Upload one or more shared material files');
    expect(template).toMatch(/if \(!stillCurrent\(\)\) \{[\s\S]*?refreshWorkflows\(\)[\s\S]*?return;\s*\}[\s\S]*?exitNewDraft\(\);\s*chooseGraphId\(created\.workflow\.graphId\);/u);
    expect(template).toContain('if (scope === null || !isDraftScopeCurrent(scope)) return;');
    expect(template).toContain('if (scope !== null && isDraftScopeCurrent(scope)) reportError(cause);');
    expect(template).toMatch(/catch \(cause\) \{\s*if \(!isDraftScopeCurrent\(scope\)\) return;\s*adoptUnloadedGraphFallback\(scope\.graphId, cause\);/u);
    expect(body('const switchWorkflow = useCallback(', 'const adoptRecoveredWorkbench = useCallback(')).toContain('exitNewDraft();');
    expect(body('const handleOpenDefaultGraph = useCallback(', 'const refreshWorkflows = useCallback(')).toContain('exitNewDraft();');
  });
});
