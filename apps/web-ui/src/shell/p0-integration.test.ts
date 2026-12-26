import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * Source-level wiring locks for the P0 shell integration.
 *
 * The shell has no DOM testing library in this package, so — like the other wiring guards —
 * these pin the contracts at the source they must hold in: which component is mounted in
 * which state, which props reach it, and which retired path is gone for good.
 */
function read(relative: string): string {
  return readFileSync(new URL(relative, import.meta.url), 'utf8');
}

const app = read('../App.tsx');
const canvas = read('../../../../packages/ui-canvas/src/Canvas.tsx');
const settingsDialog = read('./SettingsDialog.tsx');
const profilesTab = read('./BrowserProfilesTab.tsx');
const agentShared = read('./workflow-agent-shared.ts');
const agentBody = read('./WorkflowAgentPanelBody.tsx');

function walk(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    const stat = statSync(path);
    if (stat.isDirectory()) files.push(...walk(path));
    else if (/\.(tsx?|json)$/u.test(entry)) files.push(path);
  }
  return files;
}

describe('empty workbench wiring (module C)', () => {
  it('mounts EmptyWorkbench on a blank graph and removes the old placeholder card', () => {
    expect(app).toContain('<EmptyWorkbench');
    expect(app).not.toContain('这张工作流还没有节点');
    expect(app).not.toContain('先放一个入口节点，再把它连到后面的步骤。');
  });

  it('passes every required prop, including readiness inputs and template creation', () => {
    expect(app).toMatch(/<EmptyWorkbench[\s\S]*?onCreateFromPrompt=\{/u);
    expect(app).toMatch(/<EmptyWorkbench[\s\S]*?onStartBlank=\{/u);
    expect(app).toMatch(/<EmptyWorkbench[\s\S]*?onCreateFromTemplate=\{/u);
    expect(app).toMatch(/<EmptyWorkbench[\s\S]*?onOpenSettings=\{/u);
    expect(app).toMatch(/<EmptyWorkbench[\s\S]*?templates=\{workflowTemplates\}/u);
    expect(app).toMatch(/<EmptyWorkbench[\s\S]*?busy=\{bootstrapping\}/u);
    expect(app).toMatch(/<EmptyWorkbench[\s\S]*?blocked=\{!\(settings\?\.ready\.agent \?\? false\)\}/u);
    expect(app).toMatch(/<EmptyWorkbench[\s\S]*?error=\{shellError\}/u);
    expect(app).toMatch(/<EmptyWorkbench[\s\S]*?settings=\{settings\}/u);
    expect(app).toMatch(/<EmptyWorkbench[\s\S]*?skills=\{skills\}/u);
    expect(app).toMatch(/<EmptyWorkbench[\s\S]*?skillsUnavailable=\{skillsError !== null\}/u);
  });

  it('renders the workspace error only once on the blank graph', () => {
    // The inline `EmptyWorkbench` error owns the blank state; the canvas-level absolute red
    // bar must stand down there so the same message is never shown twice (nor covers the
    // page title/subtitle).
    expect(app).toMatch(/shellError === null \|\| isBlankGraph \? null : \(/u);
    expect(app).toMatch(/<EmptyWorkbench[\s\S]*?error=\{shellError\}/u);
  });

  it('starts a build job from a prompt with attachments and clears the error banner', () => {
    expect(app).toMatch(/handleCreateFromPrompt[\s\S]*?attachments\?: SourceAttachment\[\]/u);
    // The prompt path no longer calls the synchronous `createWorkflow`; it POSTs a build job
    // (Issue #35) so the agent's phases stream back instead of blocking on one request.
    expect(app).toMatch(/handleCreateFromPrompt[\s\S]*?createBuildJob\(/u);
    expect(app).toMatch(/handleCreateFromPrompt[\s\S]*?attachments\.length > 0 \? \{ attachments \}/u);
    expect(app).toMatch(/handleCreateFromPrompt[\s\S]*?setShellError\(null\)/u);
  });
});

describe('node drawer direct-write wiring', () => {
  it('hands the drawer a direct-write callback backed by applyMutationsDirect', () => {
    expect(app).toMatch(/<NodeDetailDrawer[\s\S]*?onApplyDirect=\{\(mutations, label\) => void applyMutationsDirect\(mutations, label\)\}/u);
  });
});

describe('pre-run check wiring (module D)', () => {
  it('replaces the old run gate with the preflight dialog and report state', () => {
    expect(app).not.toContain('RunGateDialog');
    expect(app).not.toContain('setRunGate');
    expect(app).toContain("from './shell/RunPreflightDialog.js'");
    expect(app).toContain('useState<PreflightReport | null>(null)');
    expect(app).toContain('evaluatePreflight(');
    expect(app).toContain('<RunPreflightDialog');
    expect(app).toContain('onRunAnyway={() => void handleStartRun(true)}');
  });

  it('leaves no RunGateDialog reference anywhere in the UI sources', () => {
    const offenders: string[] = [];
    for (const file of walk(fileURLToPath(new URL('..', import.meta.url)))) {
      if (file.endsWith('p0-integration.test.ts')) continue;
      if (readFileSync(file, 'utf8').includes('RunGateDialog')) offenders.push(file);
    }
    expect(offenders).toEqual([]);
  });

  it('refreshes skills before evaluating and blocks or warns before starting', () => {
    expect(app).toMatch(/handleStartRun[\s\S]*?await refreshSkills\(\)/u);
    expect(app).toMatch(/handleStartRun[\s\S]*?nonAccountBlocks\.length > 0/u);
    expect(app).toMatch(/handleStartRun[\s\S]*?report\.suggestions\.length > 0 && !acknowledgeWarnings/u);
    expect(app).toMatch(/handleStartRun[\s\S]*?setPreflight\(null\)/u);
    expect(app).toMatch(/handleStartRun[\s\S]*?captureDraftScope\(\)/u);
    expect(app).toMatch(/handleStartRun[\s\S]*?listRuns\(\{ graphId \}\)/u);
  });

  it('keeps 运行 clickable on a graph with errors so the check can explain them', () => {
    // Still enabled on an error graph (the preflight check explains the errors); it is only
    // additionally disabled while a build job owns the canvas, because Run is meaningless
    // against a draft that has not settled yet.
    expect(app).toContain('canRun={graph !== null && buildJob === null && !newDraft && !viewingSnapshot}');
    expect(app).not.toContain('errors.length === 0');
  });

  it('handles every preflight action kind', () => {
    expect(app).toMatch(/action\.kind === 'focus'[\s\S]*?setFocusRequest\(/u);
    expect(app).toMatch(/action\.kind === 'open-models'[\s\S]*?openSettings\('models'\)/u);
    expect(app).toMatch(/action\.kind === 'open-accounts'[\s\S]*?openSettings\('accounts', action\.profileKey\)/u);
    expect(app).toMatch(/retry-skills[\s\S]*?evaluatePreflight\(/u);
  });

  it('merges type and structural blocked edges live and passes them to the canvas', () => {
    // A pre-run structural block (`unknown_slot`, `direction_mismatch`, ...) belongs to the
    // same highlight as an incompatible type edge, so both sources feed `blockedEdgeIds`.
    expect(app).toMatch(/blockedEdgeIds[\s\S]*?entry\.edgeId/u);
    expect(app).toMatch(/blockedEdgeIds[\s\S]*?validateGraph\(graph\)[\s\S]*?issue\.edgeId/u);
    expect(app).toMatch(/import \{[\s\S]*?validateGraph,[\s\S]*?\} from '@secondloop\/core';/u);
    expect(app).toContain('blockedEdgeIds={blockedEdgeIds}');
  });
});

describe('settings focus wiring', () => {
  it('opens the dialog on a tab and locates the requested account', () => {
    expect(app).toMatch(/openSettings[\s\S]*?setSettingsFocusProfileKey\(focusProfileKey\)/u);
    expect(app).toMatch(/const openSettings = useCallback\([\s\S]*?setSettingsSection\(section \?\? 'models'\)/u);
    expect(settingsDialog).toContain('focusProfileKey?: string;');
    expect(settingsDialog).toContain('focusProfileKey: props.focusProfileKey');
    expect(profilesTab).toContain('focusProfileKey?: string;');
    expect(profilesTab).toContain('data-focused-profile');
    expect(profilesTab).toContain('scrollIntoView');
  });

  it('refreshes settings and profiles after closing so the next check is current', () => {
    expect(app).toMatch(/const closeSettings = useCallback\([\s\S]*?getSettings\(\)/u);
    expect(app).toMatch(/const closeSettings = useCallback\([\s\S]*?reloadBrowserProfiles\(\)/u);
  });
});

describe('canvas focus, approval cycling and rerun follow (module A / E)', () => {
  it('passes the one-shot focus request and the settings shortcut to the canvas', () => {
    expect(app).toContain('focusNonceRef');
    expect(app).toContain('focusRequest={focusRequest ?? undefined}');
    expect(app).toContain("onOpenSettings={() => openSettings('models')}");
  });

  it('cycles pending approvals with nextApprovalTarget and focuses the card', () => {
    expect(app).toContain('nextApprovalTarget(pendingApprovals, lastApprovalKeyRef.current)');
    expect(app).toContain('lastApprovalKeyRef.current = approvalKey(next)');
    expect(app).toMatch(/if \(next\.checkpointKind === 'browser_login'\) setLoginDrawer\(next\)/u);
    expect(app).toMatch(/pendingApprovals\.length === 0\) lastApprovalKeyRef\.current = null/u);
    expect(app).toContain('onFocusApprovals={focusNextApproval}');
  });

  it('follows the RerunNodeResponse runId without hijacking a manual switch', () => {
    expect(app).toContain('const sourceRunId = runId;');
    // The revision instruction now rides along in the same options object, so match the
    // call site rather than the exact old `{ scope }` literal.
    expect(app).toMatch(/const result = await rerunNode\(\s*sourceRunId,\s*nodeId,/u);
    // The new run id is read from the response, not assumed from the source run.
    expect(app).toMatch(/result\.runId === undefined/u);
    expect(app).toMatch(/selectedRunIdRef\.current !== sourceRunId/u);
    expect(app).toMatch(/setSelectedRunId\(result\.runId\)/u);
    // The drawer stays on the step the operator retried.
    const rerunBody = app.slice(
      app.indexOf('const handleRerun = useCallback('),
      app.indexOf('const handleStopRun = useCallback('),
    );
    expect(rerunBody.length).toBeGreaterThan(0);
    expect(rerunBody).not.toContain('setSelectedNodeId');
  });
});

describe('AI change preview wiring (module B)', () => {
  it('shows the checking notice while a preview is in flight', () => {
    expect(app).toContain('PreviewingNotice');
    expect(app).toMatch(/preview\.status === 'previewing'[\s\S]*?<PreviewingNotice/u);
    const diffAndDraft = readFileSync(new URL('./DiffAndDraft.tsx', import.meta.url), 'utf8');
    expect(diffAndDraft).toContain('data-previewing-notice="true"');
    expect(diffAndDraft).not.toContain('top-16');
  });

  it('shows the unapplied banner above the draft-isolation banner and returns to the active run', () => {
    expect(app).toContain('PreviewPendingBanner');
    expect(app.indexOf('<PreviewPendingBanner')).toBeGreaterThan(-1);
    // The old standalone draft-isolation banner is gone; the running notice is the single
    // top-of-canvas hint now (Issue #122 review P1-5).
    expect(app).not.toContain('<DraftIsolationBanner');
    expect(app).toContain('data-running-notice');
    expect(app).toMatch(/onReturnToActiveRun: \(\) => \{[\s\S]*?setSelectedRunId\(activeRun\.runId\)/u);
  });

  it('passes the diff detail inputs into the preview panel', () => {
    for (const prop of [
      'graph={graph}',
      'summary={preview.preview.summary}',
      'issues={preview.preview.issues}',
      'graphIssues={preview.preview.graphIssues}',
      'conflicts={preview.preview.conflicts}',
    ]) {
      expect(app).toContain(prop);
    }
  });

  it('only shows the scope tag for an agent proposal, never a manual edit label', () => {
    // A manual edit's label ("connect step-<uuid> → …", "entry <uuid>") carries English
    // engineering words and ids, so the tag is passed only when a summary exists — which
    // means the proposal came from the agent and the label is already plain Chinese.
    expect(app).toContain(
      'scopeLabel={preview.preview.summary === undefined ? undefined : preview.preview.label}',
    );
    expect(app).not.toContain('scopeLabel={preview.preview.label}');
  });

  it('dismisses a lingering undo highlight after a short beat', () => {
    expect(app).toMatch(/preview\.lastDiff === null\) return;[\s\S]*?setTimeout\(\(\) => dispatch\(\{ type: 'dismissDiff' \}\), 1200\)/u);
  });

  it('stores structured graph issues from the dry run', () => {
    expect(app).toMatch(/graphIssues: result\.graphIssues/u);
  });

  it('uses Chinese proposal labels and never the retired English ones', () => {
    expect(app).not.toContain('agent edit');
    expect(app).toContain("'调整工作流'");
    expect(app).toContain("'修改流程模板'");
    expect(app).toContain("'只改本次结果'");
  });

  it('carries conflicts and the proposal id from the agent panel through to the preview', () => {
    expect(agentShared).toMatch(
      /onPreviewProposal\(\s*proposalId: string,\s*mutations: GraphMutation\[\],\s*summary: string,\s*conflicts\?: string\[\],\s*\): void/u,
    );
    expect(agentBody).toContain('props.onPreviewProposal(proposalId, mutations, summary, conflicts)');
    expect(agentBody).toContain('output.conflicts ?? []');
    expect(app).toMatch(
      /onPreviewProposal=\{\(proposalId, mutations, summary, conflicts\)[\s\S]*?conflicts: conflicts \?\? \[\][\s\S]*?proposalId,/u,
    );
  });
});

describe('canvas deletion and edge-selection wiring (F2)', () => {
  it('disables React Flow local deletion so server mutations stay the only path', () => {
    expect(canvas).toContain('deleteKeyCode={null}');
  });

  it('reports edge-selection changes up on select, pane clear and node select', () => {
    expect(canvas).toContain('onEdgeSelectionChange?(edgeId: string | null): void;');
    // An edge React Flow cannot cut (a branch, a ghost) reports a cleared selection instead
    // of arming 断开连线 for it.
    expect(canvas).toContain('onEdgeSelectionChange?.(nextId)');
    expect(canvas).toContain('onEdgeSelectionChange?.(null)');
    expect(canvas).toMatch(
      /const handleNodeClick = useCallback\([\s\S]*?onEdgeSelectionChange\?\.\(null\)/u,
    );
  });

  it('derives edge selection from the id so a re-derive cannot clear it (E1)', () => {
    expect(canvas).toContain('const [selectedEdgeId, setSelectedEdgeId] = useState<string | null>(null);');
    // The rendered edges are a pure function of the derived list and the selected id, so
    // selecting an edge (which clears the node selection and re-runs graphToFlow) keeps it.
    expect(canvas).toMatch(
      /const derivedEdges = useMemo\([\s\S]*?applyEdgeSelection\(derived\.edges, selectedEdgeId\)/u,
    );
    expect(canvas).toContain('setEdges(derivedEdges)');
    expect(canvas).not.toContain('setEdges(derived.edges)');
    expect(canvas).toContain('export function applyEdgeSelection(');
  });

  it('only arms 断开连线 on a plain data edge (E2)', () => {
    const clickBody = canvas.slice(
      canvas.indexOf('const handleEdgeClick = useCallback('),
      canvas.indexOf('const handlePaneClick = useCallback('),
    );
    expect(clickBody.length).toBeGreaterThan(0);
    expect(clickBody).toContain("edge.data?.kind === 'data'");
    expect(clickBody).toContain('edge.data?.ghost !== true');
    expect(clickBody).toContain('const nextId = deletable ? edge.id : null;');
  });

  it('drops the edge selection when the edge is cut or the view moves (E3)', () => {
    const disconnectBody = app.slice(
      app.indexOf('const handleDisconnectEdge = useCallback('),
      app.indexOf('const handleStopRun = useCallback('),
    );
    expect(disconnectBody).toContain('buildDisconnectMutations(edgeId)');
    expect(disconnectBody).toContain('setSelectedEdgeId(null);');
    const paletteBody = app.slice(
      app.indexOf('const handlePaletteExecute = useCallback('),
      app.indexOf('// The palette\'s contents'),
    );
    const nodeBranch = paletteBody.slice(
      paletteBody.indexOf("if (id.startsWith('node:'))"),
      paletteBody.indexOf("if (id.startsWith('workflow:'))"),
    );
    expect(nodeBranch).toContain('setSelectedEdgeId(null);');
    const runBranch = paletteBody.slice(paletteBody.indexOf("if (id.startsWith('run:'))"));
    // The run branch routes through the shared history entry, which clears node/edge/drawer.
    expect(runBranch).toContain('enterHistoryRun(');
    // The canvas drops its own selection once the edge leaves the graph, so a cut that
    // arrives from a shortcut or an undo cannot resurrect the button.
    expect(canvas).toContain('if (derived.edges.some((edge) => edge.id === selectedEdgeId)) return;');
  });
});

describe('drawer and settings shortcuts', () => {
  it('hands the drawer a settings shortcut and routes runtime corrections through onRuntimeSteer', () => {
    expect(app).toMatch(/<NodeDetailDrawer[\s\S]*?onOpenSettings=\{\(\) => openSettings\('models'\)\}/u);
    expect(app).toMatch(/<NodeDetailDrawer[\s\S]*?onRuntimeSteer=\{\(nodeId, instruction\) => void handleRuntimeSteer\(nodeId, instruction\)\}/u);
    // The dead `onConverse` prop was removed (P2-5); the runtime short route replaces it.
    expect(app).not.toContain('onConverse=');
  });
});

describe('WP-FIX2 interaction/state wiring (F1, F3, F4, F6)', () => {
  it('restores preview state and serialises applyMutationsDirect (F1)', () => {
    const body = app.slice(
      app.indexOf('const applyMutationsDirect = useCallback('),
      app.indexOf('const handleUndo = useCallback('),
    );
    expect(body.length).toBeGreaterThan(0);
    // A real (non-409) error flips the machine off `applying`, or panels stay latched busy.
    expect(body).toContain("dispatch({ type: 'applyFailed', error: messageOf(cause) })");
    // An in-flight lock drops a second overlapping gesture instead of racing the revision.
    expect(body).toContain('if (directApplyingRef.current) return;');
    expect(body).toContain('directApplyingRef.current = true;');
    expect(body).toContain('directApplyingRef.current = false;');
    expect(app).toContain('const directApplyingRef = useRef(false);');
  });

  it('deletes a selected edge through the server mutation path (F3)', () => {
    expect(app).toContain('const [selectedEdgeId, setSelectedEdgeId] = useState<string | null>(null);');
    expect(app).toContain('onEdgeSelectionChange={(edgeId) => {');
    const deleteBody = app.slice(
      app.indexOf('onDeleteSelected: () => {'),
      app.indexOf('enabled: graph !== null,'),
    );
    expect(deleteBody).toContain('if (selectedEdgeId !== null) {');
    expect(deleteBody).toContain('handleDisconnectEdge(selectedEdgeId);');
    expect(deleteBody).toContain('setSelectedEdgeId(null);');
    expect(deleteBody).toContain("handleNodeAction({ kind: 'delete', nodeId: selectedNodeId })");
    // Selecting a node clears any edge selection so Delete has one target.
    expect(app).toMatch(/onSelectNode=\{\(nodeId\) => \{[\s\S]*?setSelectedEdgeId\(null\)/u);
  });

  it('lets every centred modal/overlay own the keyboard (F4)', () => {
    const stateBody = app.slice(
      app.indexOf('modalOpen:'),
      app.indexOf('if (workbench.loading)'),
    );
    expect(stateBody).toContain('settingsOpen');
    expect(stateBody).toContain('preflight !== null');
    expect(stateBody).toContain('reviewNodeId !== null');
    expect(stateBody).toContain('deliverablesOpen');
    expect(stateBody).toContain('loginDrawer !== null');
  });

  it('guards handleReplay against re-entrant starts (F6)', () => {
    const replayBody = app.slice(
      app.indexOf('const handleReplay = useCallback('),
      app.indexOf('const handlePreflightAction = useCallback('),
    );
    expect(replayBody.length).toBeGreaterThan(0);
    expect(replayBody).toContain('if (startingRef.current) return;');
    expect(replayBody).toContain('startingRef.current = true;');
    expect(replayBody).toContain('startingRef.current = false;');
  });
});

describe('run data panel docking (P1-4)', () => {
  it('renders the expanded panel as a flex-none block below the canvas row', () => {
    // The shell column is `main`: the canvas row is its flex-1 child, and the expanded panel
    // is the flex-none block that is left. It must be in the flow, not an overlay — an
    // absolutely positioned sheet covered the zoom cluster, the minimap and the
    // "修改工作流" capsule that live on the canvas floor.
    expect(app).toContain(
      'data-run-data-dock="" className="flex-none border-t border-border bg-surface"',
    );
    expect(app).toMatch(/data-run-data-dock=""[\s\S]{0,160}?renderRunDataPanel\(true\)/u);
    expect(app).not.toContain('absolute inset-x-0 bottom-0');
  });

  it('keeps the panel below every piece of canvas chrome it used to cover', () => {
    const dock = app.indexOf('data-run-data-dock');
    expect(dock).toBeGreaterThan(app.indexOf('</section>'));
    expect(app.indexOf('<ZoomCluster')).toBeLessThan(dock);
    expect(app.indexOf('<WorkflowAgentPanel')).toBeLessThan(dock);
  });

  it('draws the collapsed capsule inside the canvas, within the unified bottom dock', () => {
    expect(app).not.toContain('expanded={dataPanelExpanded}');
    // Exactly one collapsed-capsule placement: a pointer-events-auto wrapper inside the dock.
    expect(app).toMatch(
      /dataPanelExpanded \? null : \(\s*<div className="pointer-events-auto">\{renderRunDataPanel\(false\)\}<\/div>/u,
    );
    // The whole dock (run data + agent trigger) is hidden while a build foreground owns the
    // canvas, with the rest of the floor chrome.
    expect(app).toMatch(
      /buildJob !== null \? null : \(\s*<div\s+data-canvas-bottom-dock=""/u,
    );
    // It lives inside the canvas `<section>`, so it is measured against the visible canvas.
    const capsule = app.indexOf('{renderRunDataPanel(false)}');
    expect(capsule).toBeGreaterThan(0);
    expect(capsule).toBeLessThan(app.indexOf('</section>'));
  });

  it('mounts both placements from one helper so their wiring cannot drift', () => {
    expect(app).toContain('const renderRunDataPanel = (expanded: boolean) => (');
    expect(app).toContain('expanded={expanded}');
    expect(app).toContain('onToggleExpanded={() => setDataPanelExpanded((value) => !value)}');
  });
});

describe('canvas bottom dock (unified centring)', () => {
  const dockAnchor = '@container flex items-end justify-center';

  it('puts the run-data capsule and the agent trigger in one centred bottom dock', () => {
    // One container that is absolutely positioned and horizontally centred.
    expect(app).toContain(`pointer-events-none absolute inset-0 z-30 ${dockAnchor}`);
    // The run-data capsule and the trigger portal target are siblings inside that dock.
    expect(app).toMatch(
      /dataPanelExpanded \? null : \(\s*<div className="pointer-events-auto">\{renderRunDataPanel\(false\)\}<\/div>\s*\)\}\s*<div\s+ref=\{setAgentTriggerTarget\}/u,
    );
    // The dock is inside the canvas `<section>`, not a sibling of it.
    const dock = app.indexOf(dockAnchor);
    expect(dock).toBeGreaterThan(app.indexOf('<section className="relative min-w-0 flex-1'));
    expect(dock).toBeLessThan(app.indexOf('</section>'));
  });

  it('wraps only the diff preview in a container, never the Canvas section', () => {
    const sectionClass =
      app.match(/<section className="([^"]*)" aria-label="工作流画布">/u)?.[1] ?? '';
    expect(sectionClass).not.toContain('@container');
    const layer = app.match(/data-diff-preview-layer=""[\s\S]*?<DiffPreviewPanel/u)?.[0] ?? '';
    expect(layer).toContain('data-diff-preview-layer=""');
    expect(layer).toContain('pointer-events-none absolute inset-0 z-40 @container');
    expect(layer).toContain('<DiffPreviewPanel');
    const preview = read('./DiffAndDraft.tsx');
    expect(preview).toContain('pointer-events-auto');
    expect(preview).toContain('max-w-[var(--sl-diff-preview-max-width)]');
    expect(preview).toContain('@min-[36rem]:bottom-[var(--sl-diff-preview-floor-lift)]');
    expect(preview).toContain('@min-[52rem]:left-[var(--sl-diff-preview-left-clearance)]');
    expect(preview).toContain('@min-[52rem]:right-[var(--sl-diff-preview-right-clearance)]');
  });

  it('keeps the fixed canvas popovers outside any layout-containment scope', () => {
    // Node menus and rename editors are position:fixed so they align to the viewport. The
    // Canvas section must not become their containing block / stacking context.
    for (const relative of [
      '../../../../packages/ui-canvas/src/NodeCreatorPopover.tsx',
      '../../../../packages/ui-canvas/src/NodeContextMenu.tsx',
      '../../../../packages/ui-canvas/src/NodeRenameEditor.tsx',
    ]) {
      expect(read(relative)).toContain('fixed z-50');
    }
    // RunHistoryMenu is rendered by App but its shell is fixed in ShellMenus.
    expect(read('./ShellMenus.tsx')).toContain("style={{ position: 'fixed'");
  });

  it('never puts a container-query variant on the @container element itself', () => {
    // A container query matches an ANCESTOR container, never the element declaring
    // `@container`, so a self-query (e.g. `@container ... @min-[48rem]:pb-3`) is a permanently
    // dead rule. The width switch must live on a CHILD of the container (P1).
    const match = app.match(/className="([^"]*@container[^"]*)"/u);
    expect(match).not.toBeNull();
    const containerClass = match?.[1] ?? '';
    expect(containerClass).not.toMatch(/@min-\[/u);
    expect(containerClass).not.toMatch(/@max-\[/u);
    // The width-dependent padding/row switch lives on the child, querying the ancestor.
    expect(app).toContain('@min-[48rem]:flex-row');
    expect(app).toContain('@min-[48rem]:pb-3');
  });

  it('removes the hard-coded offset hacks that broke centring', () => {
    // Split so Tailwind's source scan never sees a real class token and emits dead CSS (P2-3).
    const oldRight = 'md:right-' + '[calc(50%' + '+8px)]';
    const oldTranslate = 'md:translate-x-' + '[8px]';
    expect(app).not.toContain(oldRight);
    expect(read('./CanvasFloating.tsx')).not.toContain(oldTranslate);
  });

  it('keeps the dock pointer-transparent, with only the capsules interactive', () => {
    const dock = app.match(/data-canvas-bottom-dock[\s\S]*?data-canvas-dock-trigger[\s\S]*?\/>/u);
    expect(dock).not.toBeNull();
    const block = dock?.[0] ?? '';
    // Outer layer is pointer-transparent...
    expect(block).toContain('pointer-events-none absolute inset-0 z-30 @container');
    // ...both the run-data wrapper AND the trigger slot opt back in...
    expect((block.match(/pointer-events-auto/gu) ?? []).length).toBeGreaterThanOrEqual(2);
    // ...and the empty trigger slot collapses so a lone capsule centres exactly.
    expect(block).toContain('empty:hidden');
  });

  it('stacks on a narrow canvas and rows up when wide, never forcing one line', () => {
    expect(app).toMatch(/flex flex-col items-center gap-2[^"]*@min-\[48rem\]:flex-row/u);
  });

  it('portals the trigger into the dock while keeping its state in the body', () => {
    // The target is threaded from App through the panel props, never hard-coded to a DOM node.
    expect(app).toContain('triggerPortalTarget={agentTriggerTarget}');
    expect(app).toContain(
      'const [agentTriggerTarget, setAgentTriggerTarget] = useState<HTMLDivElement | null>(null)',
    );
    const surface = read('./WorkflowAgentTriggerSurface.tsx');
    expect(surface).toContain('createPortal');
    // The trigger keeps its own state ownership: the surface forwards running/onOpen verbatim.
    expect(surface).toContain('running={props.running}');
    // The body still owns `useChat`; the dock never re-derives the running flag.
    expect(read('./WorkflowAgentPanelBody.tsx')).toContain('useChat(');
  });
});

describe('unified browser interruption wiring (WP5b)', () => {
  it('routes card interruptions to the dedicated dialogs and mounts them', () => {
    expect(app).toContain("from './shell/LocalAccessDialog.js'");
    expect(app).toContain("from './shell/SensitiveActionDialog.js'");
    expect(app).toContain('onOpenInterruption={openInterruptionForNode}');
    expect(app).toContain('<LocalAccessDialog');
    expect(app).toContain('<SensitiveActionDialog');
    expect(app).toMatch(/if \(kind === 'local_network_access'\) setLocalAccessDialog\(approval\)/u);
    expect(app).toMatch(/else if \(kind === 'sensitive_action'\) setSensitiveActionDialog\(approval\)/u);
  });

  it('auto-opens a new browser checkpoint while on the workbench and remembers manual dismissal', () => {
    expect(app).toContain('dismissedCheckpointsRef');
    expect(app).toContain('pendingCheckpointKey');
    expect(app).toMatch(/const candidate = pendingApprovals\.find\(\(entry\) => \{/u);
    expect(app).toContain('!dismissedCheckpointsRef.current.has(key)');
    expect(app).toMatch(/candidate\.checkpointKind === 'browser_login'\) setLoginDrawer\(candidate\)/u);
    expect(app).toMatch(/candidate\.checkpointKind === 'local_network_access'\) setLocalAccessDialog\(candidate\)/u);
    expect(app).toMatch(/candidate\.checkpointKind === 'sensitive_action'\) setSensitiveActionDialog\(candidate\)/u);
    // The pending badge / card can still reopen a dismissed checkpoint.
    expect(app).toMatch(/next\.checkpointKind === 'local_network_access'\) setLocalAccessDialog\(next\)/u);
    expect(app).toMatch(/next\.checkpointKind === 'sensitive_action'\) setSensitiveActionDialog\(next\)/u);
  });

  it('counts the top-bar badge by checkpoint kind', () => {
    expect(app).toContain('pendingLocalAccess={');
    expect(app).toContain('pendingSensitiveActions={');
    expect(app).toContain("entry.checkpointKind === undefined");
    expect(app).toContain("entry.checkpointKind === 'browser_login'");
    expect(app).toContain("entry.checkpointKind === 'local_network_access'");
    expect(app).toContain("entry.checkpointKind === 'sensitive_action'");
  });

  it('passes siteDomain, hint and checkpointId into the login drawer', () => {
    expect(app).toContain('{ checkpointId: loginDrawer.checkpointId }');
    expect(app).toContain('{ siteDomain: loginDrawer.siteDomain }');
    expect(app).toContain('{ hint: loginDrawer.hint }');
  });
});

describe('WP5b rework: SSE immediacy, resolved cleanup and suspended handling', () => {
  it('refreshes pending approvals immediately when SSE delivers a checkpoint event', () => {
    expect(app).toContain('const displayEvents = useMemo(() => sanitizeStreamEvents(stream.events)');
    expect(app).toContain("fresh.some((event) => event.kind === 'checkpoint_waiting')");
    expect(app).toMatch(/if \(hasWaiting \|\| resolutions\.length > 0\) void refreshPendingApprovals\(\)/u);
    expect(app).toContain('streamCursorRef');
  });

  it('closes dialogs and clears state on checkpoint_resolved and marks it resolved', () => {
    expect(app).toContain("event.kind === 'checkpoint_resolved'");
    expect(app).toContain('resolvedCheckpointsRef');
    expect(app).toContain('approvalMatchesResolution');
    expect(app).toContain('markCheckpointResolved');
    expect(app).toMatch(/resolvedCheckpointsRef\.current\.has\(key\)/u);
    expect(app).toMatch(/setLoginDrawer\(\(current\) => \{[\s\S]*?!matchesResolved\(current\)[\s\S]*?return null;/u);
    expect(app).toMatch(/setLocalAccessDialog\(\(current\) => \{[\s\S]*?!matchesResolved\(current\)[\s\S]*?return null;/u);
    expect(app).toMatch(/setSensitiveActionDialog\(\(current\) => \{[\s\S]*?!matchesResolved\(current\)[\s\S]*?return null;/u);
  });

  it('builds dialog payloads from the live stream before pending syncs', () => {
    expect(app).toContain('approvalFromCheckpoint');
    expect(app).toMatch(/checkpoint\?\.checkpointKind === 'browser_login'[\s\S]*?approvalFromCheckpoint\(/u);
    expect(app).toMatch(/const approval =[\s\S]*?match \?\? approvalFromCheckpoint\(/u);
  });

  it('hides legacy non-login suspended checkpoints from pending, dialogs and the canvas', () => {
    expect(app).toContain('isHiddenSuspendedInterruption');
    expect(app).toContain('sanitizeStreamEvents');
    expect(app).toContain("entry.checkpointKind !== 'browser_login'");
    expect(app).toMatch(/if \(checkpoint\.suspended === true\) return;/u);
    expect(app).toContain('events={canvasEvents}');
    expect(app).toContain('deriveNodeStreams(canvasEvents');
  });
});
