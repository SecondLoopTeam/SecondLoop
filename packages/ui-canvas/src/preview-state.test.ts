import { describe, expect, it } from 'vitest';
import type { GraphDiff, GraphIssue } from '@secondloop/core';
import {
  canApply,
  initialPreviewState,
  previewIsCurrent,
  previewReducer,
} from './preview-state.js';
import type { PendingPreview, PreviewState } from './preview-state.js';

function emptyDiff(): GraphDiff {
  return {
    addedNodes: [],
    removedNodeIds: [],
    modifiedNodes: [],
    addedEdges: [],
    removedEdgeIds: [],
    modifiedEdges: [],
    variants: [],
    promotedSkillIds: [],
    blackboardChanged: false,
  };
}

function preview(baseRevision: number): PendingPreview {
  return {
    baseRevision,
    mutations: [{ kind: 'removeNode', nodeId: 'n1' }],
    diff: emptyDiff(),
    diagnostics: [],
    issues: [],
    label: 'agent edit',
    conflicts: [],
  };
}

function ready(baseRevision = 4): PreviewState {
  return previewReducer(
    previewReducer(initialPreviewState(baseRevision, false, false), { type: 'previewStarted' }),
    {
      type: 'previewReady',
      preview: preview(baseRevision),
    },
  );
}

describe('preview state machine', () => {
  it('does not move the revision when a preview arrives', () => {
    const state = ready(4);
    expect(state.revision).toBe(4);
    expect(state.preview?.baseRevision).toBe(4);
    expect(previewIsCurrent(state)).toBe(true);
    expect(canApply(state)).toBe(true);
  });

  it('clears the preview on cancel and leaves the revision where it was', () => {
    const state = previewReducer(ready(4), { type: 'cancelled' });
    expect(state.preview).toBeNull();
    expect(state.revision).toBe(4);
    expect(canApply(state)).toBe(false);
  });

  it('advances the revision and clears the diff highlight on apply', () => {
    const diff = emptyDiff();
    const state = previewReducer(ready(4), {
      type: 'applied',
      revision: 5,
      canUndo: true,
      canRedo: false,
      diff,
    });
    expect(state.revision).toBe(5);
    expect(state.canUndo).toBe(true);
    expect(state.canRedo).toBe(false);
    expect(state.preview).toBeNull();
    expect(state.lastDiff).toBeNull();
  });

  it('keeps structured graph issues on the ready preview', () => {
    const graphIssues: GraphIssue[] = [
      { code: 'unbounded_cycle', message: 'raw english issue' },
    ];
    const state = previewReducer(
      previewReducer(initialPreviewState(4, false, false), { type: 'previewStarted' }),
      {
        type: 'previewReady',
        preview: { ...preview(4), graphIssues },
      },
    );
    expect(state.preview?.graphIssues).toEqual(graphIssues);
  });

  it('adopts the newer revision and drops the preview on a conflict', () => {
    const state = previewReducer(ready(4), {
      type: 'conflicted',
      revision: 9,
      error: 'revision_conflict',
    });
    expect(state.revision).toBe(9);
    expect(state.preview).toBeNull();
    // The error slot stays clean: a conflict is a recoverable prompt, not a failure
    // banner, and mixing the two makes the operator read it as a crash.
    expect(state.error).toBeNull();
    expect(state.conflict).toBe('revision_conflict');
  });

  it('carries the reloaded undo flag through a conflict', () => {
    const state = previewReducer(
      { ...ready(4), canUndo: false },
      { type: 'conflicted', revision: 9, error: 'revision_conflict', canUndo: true },
    );
    expect(state.canUndo).toBe(true);
  });

  it('carries the reloaded redo flag through a conflict', () => {
    const state = previewReducer(
      { ...ready(4), canRedo: false },
      { type: 'conflicted', revision: 9, error: 'revision_conflict', canRedo: true },
    );
    expect(state.canRedo).toBe(true);
  });

  it('keeps the redo flag when a conflict does not report one', () => {
    const state = previewReducer(
      { ...ready(4), canRedo: true },
      { type: 'conflicted', revision: 9, error: 'revision_conflict' },
    );
    expect(state.canRedo).toBe(true);
  });

  it('keeps the undo flag when a conflict does not report one', () => {
    const state = previewReducer(
      { ...ready(4), canUndo: true },
      { type: 'conflicted', revision: 9, error: 'revision_conflict' },
    );
    expect(state.canUndo).toBe(true);
  });

  it('keeps the preview when an apply fails, so a retry needs no rebuild', () => {
    const state = previewReducer(ready(4), { type: 'applyFailed', error: 'network' });
    expect(state.preview).not.toBeNull();
    expect(state.status).toBe('idle');
    expect(canApply(state)).toBe(true);
  });

  it('reports a preview computed against an older revision as stale', () => {
    const stale: PreviewState = { ...ready(4), revision: 6 };
    expect(previewIsCurrent(stale)).toBe(false);
  });

  it('records the undone diff as the highlight and keeps the stack flags from the response', () => {
    const state = previewReducer(
      { ...initialPreviewState(7, true, false), lastDiff: emptyDiff() },
      { type: 'undone', revision: 6, canUndo: false, canRedo: true, diff: emptyDiff() },
    );
    expect(state.revision).toBe(6);
    expect(state.canUndo).toBe(false);
    expect(state.canRedo).toBe(true);
    expect(state.lastDiff).not.toBeNull();
  });

  it('drops the highlight without touching the revision', () => {
    const applied = previewReducer(ready(4), {
      type: 'applied',
      revision: 5,
      canUndo: true,
      canRedo: false,
      diff: emptyDiff(),
    });
    const cleared = previewReducer(applied, { type: 'dismissDiff' });
    expect(cleared.lastDiff).toBeNull();
    expect(cleared.revision).toBe(5);
    expect(cleared.canRedo).toBe(false);
  });

  it('refuses to apply while an apply is already in flight', () => {
    const state = previewReducer(ready(4), { type: 'applyStarted' });
    expect(canApply(state)).toBe(false);
  });
});
