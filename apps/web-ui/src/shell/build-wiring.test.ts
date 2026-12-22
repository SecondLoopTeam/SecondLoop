import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * Source-level locks for the Issue #35 rework wiring.
 *
 * The shell has no DOM testing library in this package, so — like `p0-integration.test.ts` —
 * these pin the contracts at the source they must hold in: closing the build overlay on a
 * workflow switch, restoring the request when resuming, blocking canvas shortcuts during a
 * build, and the React Flow attribution flag that was accidentally dropped.
 */
function read(relative: string): string {
  return readFileSync(new URL(relative, import.meta.url), 'utf8');
}

const app = read('../App.tsx');
const canvas = read('../../../../packages/ui-canvas/src/Canvas.tsx');
const topBar = read('./TopBar.tsx');
const recovery = read('./BuildRecoveryCard.tsx');

describe('build overlay lifecycle (P0-3)', () => {
  it('closes the overlay when switching or creating a workflow, not just clearing a flag', () => {
    expect(app).toMatch(/const switchWorkflow = useCallback\(\s*async \(graphId: string\) => \{[\s\S]*?setBuildJob\(null\)/u);
    expect(app).toMatch(/const handleCreateWorkflow = useCallback\(async \(\) => \{[\s\S]*?setBuildJob\(null\)/u);
    expect(app).toMatch(/const handleCreateFromTemplate = useCallback\([\s\S]*?setBuildJob\(null\)/u);
  });

  it('resumes using the real instruction, not an empty placeholder', () => {
    expect(app).toMatch(/const handleResumeBuild = useCallback\([\s\S]*?deriveWorkflowName\(target\.instruction\)/u);
    expect(app).toMatch(/const handleResumeBuild = useCallback\([\s\S]*?instruction: target\.instruction/u);
    expect(app).not.toContain("name: '后台建流任务'");
  });

  it('feeds the background jobs (excluding the foreground one) to the badge', () => {
    expect(app).toMatch(
      /const resumableBuilds = activeBuilds\.filter\(\s*\(entry\) => entry\.creationId !== buildJob\?\.creationId,?\s*\);/u,
    );
    expect(app).toContain('jobs={resumableBuilds}');
  });
});

describe('build disables canvas shortcuts (P1-7) and restores attribution', () => {
  it('blocks global shortcuts while a build overlay is open', () => {
    expect(app).toMatch(/modalOpen:[\s\S]*?buildJob !== null/u);
  });

  it('keeps the React Flow attribution hidden', () => {
    expect(canvas).toContain('proOptions={{ hideAttribution: true }}');
  });
});

describe('R1 UX fixes', () => {
  it('optimistically updates the 2B badge after stop/continue/retry/regenerate/abandon', () => {
    expect(app).toMatch(/const refreshActiveBuilds = useCallback\(/u);
    expect(app).toMatch(/handleStopBuild = useCallback[\s\S]*?patchActiveBuild\(id, 'stopped'\)[\s\S]*?refreshActiveBuilds\(\)/u);
    expect(app).toMatch(/handleContinueBuild = useCallback[\s\S]*?patchActiveBuild\(id, 'running'\)[\s\S]*?refreshActiveBuilds\(\)/u);
    expect(app).toMatch(/handleRetryBuild = useCallback[\s\S]*?patchActiveBuild\(id, 'running'\)[\s\S]*?refreshActiveBuilds\(\)/u);
    expect(app).toMatch(/handleRegenerateBuild = useCallback[\s\S]*?patchActiveBuild\(id, 'running'\)[\s\S]*?refreshActiveBuilds\(\)/u);
    expect(app).toMatch(/handleAbandonBuild = useCallback[\s\S]*?setActiveBuilds\(\(list\) => list\.filter/u);
  });

  it('hides the floor chrome (modify-workflow, run data, zoom) while a build owns the canvas', () => {
    expect(app).toMatch(/buildJob === null \? \(\s*<ZoomCluster/u);
    expect(app).toMatch(/buildJob !== null \? null : \(\s*<div\s+data-canvas-bottom-dock=""/u);
    expect(app).toMatch(/buildJob === null && !newDraft \? \(\s*<WorkflowAgentPanel/u);
    expect(app).toContain('buildJob === null && !isBlankGraph && dataPanelExpanded ? (');
  });

  it('fits the settled canvas once with padding after it mounts', () => {
    expect(app).toContain('fitAfterBuildRef.current = true');
    expect(app).toMatch(/if \(!fitAfterBuildRef\.current\) return;[\s\S]*?setFitViewKey/u);
    expect(canvas).toContain("fitViewOptions={{ padding: '48px' }}");
    expect(canvas).toContain("fitView({ padding: '48px', duration: 200 })");
  });

  it('guards an empty edited request before regenerating', () => {
    expect(app).toMatch(
      /handleRegenerateBuild = useCallback[\s\S]*?const trimmed = instruction\.trim\(\);[\s\S]*?if \(trimmed === ''\) return;/u,
    );
    expect(recovery).toContain('resolveRegenerateInstruction');
    expect(recovery).toContain('disabled={regenerateInstruction === null}');
  });

  it('lets the top bar shrink its left cluster instead of clipping the right cluster', () => {
    expect(topBar).toContain('md:min-w-0 md:flex-1');
    expect(topBar).toContain('md:shrink');
  });
});

describe('Issue #41 workflow naming (D1/D2)', () => {
  it('widens the workflow switcher and its name span to fit 14 Chinese characters', () => {
    const workflowSwitcher = topBar.slice(
      topBar.indexOf('onClick={props.onOpenWorkflowMenu}'),
      topBar.indexOf('{props.buildSlot'),
    );
    expect(workflowSwitcher).toContain('md:max-w-[232px]');
    expect(workflowSwitcher).toContain('max-w-[232px] truncate');
    expect(workflowSwitcher).not.toContain('168px');
    expect(workflowSwitcher).toContain('title={props.workflowName}');
  });

  it('passes the refreshed workflow name into the completion toast by summary graphId', () => {
    expect(app).toMatch(
      /<BuildCompletionToast[\s\S]*?workflowName=\{\s*workflows\.find\([\s\S]*?workflow\.graphId === completionToast\.graphId[\s\S]*?\)\?\.name\s*\}[\s\S]*?\/>/u,
    );
  });

  it('captures the settled graph and placeholder name before clearing the build job', () => {
    expect(app).toMatch(/const settledGraphId = summary\?\.graphId \?\? buildJob\.graphId;/u);
    expect(app).toMatch(/const placeholderName = buildJob\?\.name \?\? '';/u);
    const effect = app.slice(app.indexOf('const placeholderName = buildJob?.name'));
    expect(effect.indexOf('setBuildJob(null)')).toBeGreaterThan(-1);
    expect(effect).toMatch(/await refreshWorkflows\(\)/u);
    expect(effect).toMatch(/currentName === placeholderName[\s\S]*?startNameBackfill\(settledGraphId, placeholderName\)/u);
  });

  it('polls listWorkflows on a bounded 1.5s interval for up to 12s', () => {
    expect(app).toContain('const NAME_BACKFILL_INTERVAL_MS = 1500;');
    expect(app).toContain('const NAME_BACKFILL_MAX_MS = 12_000;');
    expect(app).toMatch(/setInterval\(\(\) => void tick\(\), NAME_BACKFILL_INTERVAL_MS\)/u);
    expect(app).toMatch(/setTimeout\(\(\) => stopNameBackfill\(\), NAME_BACKFILL_MAX_MS\)/u);
    expect(app).toMatch(/const startNameBackfill = useCallback\([\s\S]*?await listWorkflows\(\)[\s\S]*?find\(\(workflow\) => workflow\.graphId === settledGraphId\)/u);
    expect(app).toMatch(/if \(newName === placeholderName\) return;[\s\S]*?stopNameBackfill\(\);/u);
  });

  it('only patches the placeholder name and stops on a manual rename or unmount', () => {
    expect(app).toMatch(
      /setWorkflows\(\(prev\) =>\s*prev\.map\(\(workflow\) =>\s*workflow\.graphId === settledGraphId && workflow\.name === placeholderName\s*\?\s*\{ \.\.\.workflow, name: newName \}\s*:\s*workflow,?\s*\),?\s*\)/u,
    );
    expect(app).toMatch(
      /const handleRenameWorkflow = useCallback\([\s\S]*?await renameWorkflow\(graphId, name\)[\s\S]*?manuallyRenamedGraphIdsRef\.current\.add\(graphId\)[\s\S]*?stopNameBackfill\(\)/u,
    );
    expect(app).toMatch(/useEffect\(\(\) => \(\) => stopNameBackfill\(\), \[stopNameBackfill\]\)/u);
  });

  it('keeps the heuristic placeholder naming paths unchanged', () => {
    expect(app).toMatch(/const handleCreateFromPrompt = useCallback\([\s\S]*?const name = deriveWorkflowName\(instruction\);/u);
  });

  it('regenerate sends the derived placeholder name and updates the job name', () => {
    expect(app).toMatch(
      /handleRegenerateBuild = useCallback[\s\S]*?const trimmed = instruction\.trim\(\);[\s\S]*?const name = deriveWorkflowName\(trimmed\);[\s\S]*?await retryBuildJob\(id, trimmed, name\);[\s\S]*?instruction: trimmed, name/u,
    );
  });

  it('stops the name backfill when the polled workflow is deleted', () => {
    expect(app).toMatch(
      /const handleDeleteWorkflow = useCallback\([\s\S]*?await deleteWorkflow\(graphId\)[\s\S]*?nameBackfillRef\.current\?\.graphId === graphId[\s\S]*?stopNameBackfill\(\)/u,
    );
  });
});
