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
    expect(app).toMatch(/Promise\.all\(\[\s*getSkillEvolutionState\(graphId\),[\s\S]*?getWorkbench\(graphId\),/u);
    expect(app).toContain('draft.revision > previewRevisionRef.current');
    expect(app).toContain('dispatch(resetPreviewFromWorkbench(reloaded))');
    expect(app).toContain("document.addEventListener('visibilitychange', onVisibilityChange)");
    expect(app).toContain("window.addEventListener('focus', onFocus)");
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
    expect(app).toMatch(/onRestoreEvolution=\{\(nodeId\) => \{[\s\S]*?handleRestoreEvolution\(nodeId\)/u);
  });

  it('renders gentle applied and pending badges on the step card', () => {
    expect(stepCard).toContain('已自动优化');
    expect(stepCard).toContain('查看改动对比');
    expect(stepCard).toContain('一键恢复上一版');
    expect(stepCard).toContain('待查看优化建议');
    expect(stepCard).toContain('data-evolution-badge="applied"');
    expect(stepCard).toContain('data-evolution-badge="pending"');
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
    expect(panel).toContain('data-script-change={row.change}');
  });

  it('hides the template section entirely when there are no templates', () => {
    expect(emptyWorkbench).toContain('props.templates.length === 0 ? null : (');
  });
});
