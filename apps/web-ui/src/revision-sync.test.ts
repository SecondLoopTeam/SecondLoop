import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { initialPreviewState, previewReducer } from '@secondloop/ui-canvas';
import { resetPreviewFromWorkbench } from './graph-request.js';
import { needsNodeLayout, proposalBaseRevision } from './apply-helpers.js';

/**
 * The preview machine must be re-seeded whenever the draft is reloaded outside the initial
 * load — a workflow switch, a new prompt/template workflow, a delete that lands on another
 * draft, or a bootstrap. Skipping that left `preview.revision` at the previous graph's
 * number, so the next edit or agent turn carried a stale base and the server answered 409
 * `revision_conflict` with no visible change.
 *
 * The invariant is exercised through the real reducer and the pure apply helpers rather than
 * by slicing App.tsx source, which the first cut did and which broke on harmless refactors.
 */

describe('preview revision sync', () => {
  it('adopts the reloaded revision so the next write does not 409 against a stale base', () => {
    let state = initialPreviewState(0, false, false);
    // A reload comes back several revisions ahead (another tab, or a freshly created draft).
    state = previewReducer(
      state,
      resetPreviewFromWorkbench({ revision: 7, canUndo: true, canRedo: false }),
    );

    expect(state.revision).toBe(7);
    expect(state.canUndo).toBe(true);
    expect(state.preview).toBeNull();
  });
});

describe('direct agent apply uses CAS', () => {
  it("carries the proposal's own base revision so a manual edit is not clobbered", () => {
    // Proposal validated at revision 1; the draft has since moved to 2. Sending 1 makes the
    // server reject it (409) instead of silently applying over the manual edit.
    expect(proposalBaseRevision(1, 2)).toBe(1);
  });

  it('falls back to the current revision only when the proposal carried none', () => {
    expect(proposalBaseRevision(undefined, 2)).toBe(2);
  });
});

describe('new-node layout decision', () => {
  it('lays out a node with neither an existing position nor a drop point', () => {
    expect(needsNodeLayout(['n1'], {}, {})).toBe(true);
  });

  it('leaves an already-positioned node alone', () => {
    expect(needsNodeLayout(['n1'], { n1: { x: 10, y: 20 } }, {})).toBe(false);
  });

  it('respects a manual drop point', () => {
    expect(needsNodeLayout(['n1'], {}, { n1: { x: 5, y: 5 } })).toBe(false);
  });
});

describe('reload paths re-seed the preview', () => {
  it('adopt resetPreviewFromWorkbench on every reload handler', () => {
    // A deliberately coarse wiring guard: the helper is imported by App and must appear on
    // each of the switch/create-prompt/create-template/delete reload paths. Counting keeps
    // it from breaking on renaming or reordering the surrounding code.
    const app = readFileSync(new URL('./App.tsx', import.meta.url), 'utf8');
    const count = (app.match(/resetPreviewFromWorkbench\(/gu) ?? []).length;
    expect(count).toBeGreaterThanOrEqual(4);
  });
});