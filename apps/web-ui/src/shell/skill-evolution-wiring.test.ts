import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

function read(relative: string): string {
  return readFileSync(new URL(relative, import.meta.url), 'utf8');
}

const app = read('../App.tsx');
const canvas = read('../../../../packages/ui-canvas/src/Canvas.tsx');
const stepCard = read('../../../../packages/ui-canvas/src/StepCard.tsx');
const drawer = read('./NodeDetailDrawer.tsx');
const panel = read('./SkillEvolutionPanel.tsx');
const emptyWorkbench = read('./EmptyWorkbench.tsx');
const topBar = read('./TopBar.tsx');
const shellMenus = read('./ShellMenus.tsx');
const recordsDrawer = read('./SkillEvolutionRecordsDrawer.tsx');
const toast = read('./SkillEvolutionToast.tsx');
const portFieldsEditor = read('./PortFieldsEditor.tsx');
const evolutionStatus = read('../lib/evolution-status.ts');

describe('Skill evolution shell wiring (Issue #42 WP7)', () => {
  it('loads GET /workbench/evolution by the current draft graph and refreshes on revision', () => {
    expect(app).toContain('getSkillEvolutionState(graphId)');
    expect(app).toMatch(/getSkillEvolutionState\(graphId\)[\s\S]*?setEvolution\(\{ graphId, nodes: result\.nodes \?\? \{\} \}\)/u);
    expect(app).toMatch(/const evolutionGraphId = newDraft \? null : \(graph\?\.graphId \?\? null\) \|\| null;/u);
    expect(app).toMatch(/useEffect\(\(\) => \{\s*void reloadEvolution\(evolutionGraphId\);\s*\}, \[evolutionGraphId, preview\.revision, reloadEvolution\]\);/u);
  });

  it('polls evolution with backoff after a terminal run and catches up on focus/visibility (P1-5)', () => {
    expect(app).toContain('evolutionPollDelayMs');
    expect(app).toContain('evolutionStateChanged');
    expect(app).toContain('isTerminalRunStatus');
    expect(app).toMatch(/Promise\.allSettled\(\[\s*getSkillEvolutionState\(graphId\),[\s\S]*?getWorkbench\(graphId\),[\s\S]*?listAllSkillEvolutionRecords\(\{ graphId \}\),/u);
    expect(app).toContain('draft.revision > previewRevisionRef.current');
    expect(app).toContain('dispatch(resetPreviewFromWorkbench(reloaded))');
    expect(app).toContain("document.addEventListener('visibilitychange', onVisibilityChange)");
    expect(app).toContain("window.addEventListener('focus', onFocus)");
    expect(app).toContain('pollSeq === evolutionRequestSeqRef.current');
  });

  it('reloads draft and evolution state when accept/restore lose the revision race (P1-5)', () => {
    expect(app).toContain('isEvolutionRevisionConflict(cause)');
    expect(app).toContain('EVOLUTION_CONFLICT_MESSAGE');
    const acceptBody = app.slice(
      app.indexOf('const handleAcceptEvolution = useCallback('),
      app.indexOf('const handleRejectEvolution = useCallback('),
    );
    expect(acceptBody).toContain('await reloadAfterConflict()');
    expect(acceptBody).toContain('await reloadEvolution(evolutionGraphIdRef.current)');
    const restoreBody = app.slice(
      app.indexOf('const handleRestoreEvolution = useCallback('),
      app.indexOf('const flushSharedPersist = useCallback('),
    );
    expect(restoreBody).toContain('await reloadAfterConflict()');
    expect(restoreBody).toContain('await reloadEvolution(evolutionGraphIdRef.current)');
  });

  it('passes evolution state and actions to the canvas cards', () => {
    expect(canvas).toContain('evolution?: Readonly<Record<string, SkillEvolutionNodeState>>;');
    expect(canvas).toContain('onOpenEvolution');
    expect(canvas).toContain('onRestoreEvolution');
    expect(app).toContain('evolution={evolutionNodes}');
    expect(app).toMatch(/onOpenEvolution=\{\(nodeId\) => \{[\s\S]*?setDrawerTab\('settings'\)/u);
    expect(app).toContain('onOpenEvolutionRecord={(focus) => {');
    expect(app).toMatch(/onOpenEvolutionRecord=\{\(focus\) => \{[\s\S]*?openEvolutionRecords\(/u);
    expect(app).toMatch(/onRestoreEvolution=\{\(nodeId\) => \{[\s\S]*?handleRestoreEvolution\(nodeId\)/u);
  });

  it('renders the 1A four-state footer on the step card', () => {
    expect(stepCard).toContain('已自动优化');
    expect(stepCard).toContain('查看改动');
    expect(stepCard).toContain('正在后台优化技能…');
    expect(stepCard).toContain('待确认优化');
    expect(stepCard).toContain('优化失败');
    expect(stepCard).toContain('data-evolution-badge="applied"');
    expect(stepCard).toContain('data-evolution-badge="pending"');
    expect(stepCard).toContain('data-evolution-badge="evolving"');
    expect(stepCard).toContain('data-evolution-badge="failed"');
    expect(stepCard).toContain('onOpenEvolutionRecord');
    expect(stepCard).toContain('resolveEvolutionCardDisplay');
    expect(stepCard).toContain('-mx-3.5 -mb-3.5');
  });

  it('mounts the top-bar entry, toast, records drawer and run-history tag (Issue #68)', () => {
    expect(topBar).toContain('data-evolution-entry="true"');
    expect(topBar).toContain('data-evolution-unread-badge="true"');
    expect(topBar).toContain('data-evolution-running="true"');
    expect(topBar).toContain('bg-accent-soft text-accent-ink');
    expect(app).toContain('evolutionUnreadCount={evolutionUnreadCount}');
    expect(app).toContain('onOpenEvolutionRecords=');
    expect(app).toContain('<SkillEvolutionRecordsDrawer');
    expect(app).toContain('<SkillEvolutionToast');
    expect(app).toContain('listAllSkillEvolutionRecords');
    expect(app).toContain('markSkillEvolutionRecordsRead');
    expect(recordsDrawer).toContain('全部标为已读');
    expect(recordsDrawer).toContain('data-evolution-unread-count="true"');
    expect(panel).toContain('overflow-x-auto');
    expect(toast).toContain('EVOLUTION_TOAST_AUTO_DISMISS_MS = 6000');
    expect(toast).toContain('EVOLUTION_TOAST_TEXT');
    expect(app).toContain('key={`${evolutionToast.kind}:${evolutionToast.nodeId}:${evolutionToast.recordId ?? \'\'}`}');
    expect(evolutionStatus).toContain('已完成自动优化');
    expect(shellMenus).toContain('data-evolution-trigger-tag');
    expect(shellMenus).toContain('触发了');
    expect(shellMenus).toContain('position: \'fixed\'');
    expect(shellMenus).toContain('props.anchor.left');
    expect(app).toContain('setRunMenuAnchor(null)');
  });

  it('wires PortFieldsEditor into the drawer settings tab (Issue #68 D5)', () => {
    expect(drawer).toContain("import { PortFieldsEditor } from './PortFieldsEditor.js'");
    expect(drawer).toContain('<PortFieldsEditor');
    expect(drawer).toContain('node.inputs.length > 0');
    expect(drawer).toContain("kind: 'updateStep'");
    expect(drawer).toContain('更新期望输入字段');
    expect(portFieldsEditor).toContain('PortFieldsEditorProps');
  });

  it('passes per-node state and single-node actions into the drawer', () => {
    expect(app).toContain('evolutionState={evolutionNodes[selectedNode.id]}');
    expect(app).toContain('onAcceptEvolution={handleAcceptEvolution}');
    expect(app).toContain('onRejectEvolution={handleRejectEvolution}');
    expect(app).toContain('onRestoreEvolution={handleRestoreEvolution}');
    expect(drawer).toContain('<SkillEvolutionPanel');
    expect(drawer).toContain('data-skill-scripts="true"');
    expect(drawer).toContain('normalize-likes.mjs');
  });

  it('accepts/rejects/restores through the API and refreshes without a global draft undo', () => {
    expect(app).toMatch(/handleAcceptEvolution[\s\S]*?acceptSkillEvolutionProposal\(proposalId,[\s\S]*?adoptEvolutionWrite\(result\)/u);
    expect(app).toMatch(/handleRejectEvolution[\s\S]*?rejectSkillEvolutionProposal\(proposalId\)[\s\S]*?reloadEvolution\(result\.proposal\.graphId\)/u);
    expect(app).toMatch(/handleRestoreEvolution[\s\S]*?restoreSkillEvolutionNode\(\{[\s\S]*?graphId,[\s\S]*?nodeId,[\s\S]*?baseRevision: previewRevisionRef\.current,[\s\S]*?\}\)[\s\S]*?adoptEvolutionWrite\(result\)/u);
    const restoreBody = app.slice(
      app.indexOf('const handleRestoreEvolution = useCallback('),
      app.indexOf('const flushSharedPersist = useCallback('),
    );
    expect(restoreBody).not.toContain('undoWorkbench');
    expect(restoreBody).toContain('adoptEvolutionWrite(result)');
  });

  it('keeps the pending suggestion panel buttons and diff view wired', () => {
    expect(panel).toContain('data-evolution-panel="pending"');
    expect(panel).toContain('data-evolution-panel="applied"');
    expect(panel).toContain('data-evolution-action="accept"');
    expect(panel).toContain('data-evolution-action="reject"');
    expect(panel).toContain('data-evolution-action="restore"');
    expect(panel).toContain('data-skill-markdown-diff');
    expect(panel).toContain('data-script-change={file.change}');
    expect(panel).toContain('data-diff-file=');
    expect(panel).toContain('data-diff-line-number=');
  });

  it('hides the template section entirely when there are no templates', () => {
    expect(emptyWorkbench).toContain('props.templates.length === 0 ? null : (');
  });
});
