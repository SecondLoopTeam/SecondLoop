import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * Issue #83 R2b regression locks for the shell (`App.tsx`).
 *
 * A full `App` mount is not feasible here — there is no @testing-library/react, and App is a
 * single stateful component wired to the entire control-plane API (dozens of endpoints), so a
 * mount would need the whole backend mocked. The behaviour that can be exercised in isolation
 * is covered by real DOM tests (`canvas-wiring.test.tsx` renders the actual <Canvas> and drives
 * clicks; `step-edit-script-patch.test.tsx` drives the drawer+SSE chain). These source locks
 * only pin the specific one-line wiring regressions the reviewer flagged so a later edit cannot
 * silently drop them again.
 */

const app = readFileSync(new URL('../App.tsx', import.meta.url), 'utf8');

function between(start: string, end: string): string {
  const from = app.indexOf(start);
  const to = app.indexOf(end, from + start.length);
  expect(from).toBeGreaterThan(-1);
  expect(to).toBeGreaterThan(from);
  return app.slice(from, to);
}

describe('App wiring regression locks (R2b P1-1 / P1-2 / P2-9)', () => {
  it('re-fetches the run view after a linked apply and after a field sync (3A stale mark)', () => {
    const linked = between('const handleLinkedApplied = useCallback', 'const handleFieldSync = useCallback');
    expect(linked).toContain('void refreshRun()');
    const fieldSync = between('const handleFieldSync = useCallback', 'const handleUndoLinked = useCallback');
    expect(fieldSync).toContain('void refreshRun()');
  });

  it('keeps the four right-hand drawers mutually exclusive in both entry handlers', () => {
    for (const [start, end] of [
      ['const handleOpenStepEdit = useCallback', 'const handleOpenAlignment = useCallback'],
      ['const handleOpenAlignment = useCallback', 'const handleRerun = useCallback'],
    ] as const) {
      const body = between(start, end);
      expect(body).toContain('setAgentPanelOpen(false)');
      expect(body).toContain('setEvolutionDrawerOpen(false)');
      expect(body).toContain('setStepEditTarget(');
      expect(body).toContain('setSelectedNodeId(null)');
    }
  });

  it('never opens an empty alignment drawer — it explains instead (P2-9)', () => {
    const body = between('const handleOpenAlignment = useCallback', 'const handleRerun = useCallback');
    expect(body).toContain('alignmentItems.length === 0');
    expect(body).toContain('setToast(');
  });

  it('degrades a downstream rerun failure to the shared plain banner (UX R1 P1)', () => {
    const body = between('const handleRerun = useCallback', 'const handleNodeAction = useCallback');
    // The canvas step-card bar and the node-detail 底栏 both call handleRerun(..., 'downstream'),
    // so this single shared decision keeps them consistent with the applied drawer.
    expect(body).toContain('rerunFailureBanner(runScope, cause)');
    expect(body).toContain('setRerunFallback(banner)');
  });
});
