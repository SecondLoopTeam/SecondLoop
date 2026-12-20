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

  it('feeds the full recoverable list to the badge (count includes failed/stopped)', () => {
    expect(app).toMatch(/const resumableBuilds = activeBuilds;/u);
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
