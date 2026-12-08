import { describe, expect, it } from 'vitest';
import { initialPreviewState, previewReducer } from '@secondloop/ui-canvas';
import { resetPreviewFromWorkbench, resolveInitialGraph } from './graph-request.js';

const available = [{ graphId: 'graph-a' }, { graphId: 'graph-b' }];

describe('resolveInitialGraph', () => {
  it('keeps an explicit graph that still exists', () => {
    expect(resolveInitialGraph('graph-b', available, 'graph-a')).toEqual({
      graphId: 'graph-b',
      requestedMissing: false,
    });
  });

  it('falls back to the server default when the URL names no graph', () => {
    expect(resolveInitialGraph(null, available, 'graph-a')).toEqual({
      graphId: 'graph-a',
      requestedMissing: false,
    });
  });

  it('keeps the requested id and marks it missing when it was deleted', () => {
    expect(resolveInitialGraph('graph-gone', available, 'graph-a')).toEqual({
      graphId: 'graph-gone',
      requestedMissing: true,
    });
  });
});

describe('resetPreviewFromWorkbench', () => {
  it('adopts the reloaded revision and undo flags after a 404 recovery', () => {
    const stale = initialPreviewState(0, false, false);
    const recovered = previewReducer(
      stale,
      resetPreviewFromWorkbench({ revision: 44, canUndo: true, canRedo: true }),
    );

    expect(recovered.revision).toBe(44);
    expect(recovered.canUndo).toBe(true);
    expect(recovered.canRedo).toBe(true);
    expect(recovered.preview).toBeNull();
    expect(recovered.error).toBeNull();
  });
});
