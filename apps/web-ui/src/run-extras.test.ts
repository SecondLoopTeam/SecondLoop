import { describe, expect, it } from 'vitest';
import type { CanvasStreamEvent, GraphIR, RunHistoryEntry } from '@secondloop/core';
import { ApiRequestError } from '@secondloop/ui-canvas';
import {
  eventToolResultSummary,
  graphTopologyKey,
  isRunFavorite,
  isRunLocked,
  isRunLockedConflict,
  nodeLogs,
  nodeScreenshotUrl,
  nodeToolResultSummary,
  topologyDiffersFromDraft,
} from './run-extras.js';

function graph(partial: Partial<GraphIR> = {}): GraphIR {
  return {
    graphId: 'g1',
    version: 1,
    nodes: [
      { id: 'a', nodeType: 'artifact', label: 'A', dataType: { media: 'text', fields: [] }, deliverable: false },
      { id: 's', nodeType: 'step', label: 'S', kind: 'light', inputs: [], outputs: [] },
    ] as unknown as GraphIR['nodes'],
    edges: [
      { id: 'e1', source: 'a', target: 's', direction: 'artifact_to_step', slot: 'in', kind: 'data' },
    ] as unknown as GraphIR['edges'],
    blackboardSchemaVersion: 1,
    ...partial,
  };
}

describe('graph topology fingerprint', () => {
  it('ignores differences that are not topology (labels / versions / edge ids)', () => {
    const one = graph();
    const two = graph({ version: 9 });
    expect(graphTopologyKey(one)).toBe(graphTopologyKey(two));
    expect(topologyDiffersFromDraft(one, two)).toBe(false);
  });

  it('detects a changed connection set', () => {
    const one = graph();
    const two = graph({
      edges: [
        { id: 'e1', source: 'a', target: 's', direction: 'artifact_to_step', slot: 'other', kind: 'data' },
      ] as unknown as GraphIR['edges'],
    });
    expect(topologyDiffersFromDraft(one, two)).toBe(true);
  });

  it('detects an added node', () => {
    const one = graph();
    const two = graph({ nodes: [...(graph().nodes as never[]), { id: 'x', nodeType: 'step' } as never] });
    expect(topologyDiffersFromDraft(one, two)).toBe(true);
  });

  it('treats a missing snapshot or draft as "no snapshot"', () => {
    expect(topologyDiffersFromDraft(null, graph())).toBe(false);
    expect(topologyDiffersFromDraft(graph(), null)).toBe(false);
  });
});

describe('run favorite / lock fields', () => {
  const base = {} as RunHistoryEntry;
  it('reads favorite and lockedAt defensively', () => {
    expect(isRunFavorite({ ...base, favorite: true } as RunHistoryEntry)).toBe(true);
    expect(isRunFavorite(base)).toBe(false);
    expect(isRunLocked({ ...base, favorite: true } as RunHistoryEntry)).toBe(true);
    expect(isRunLocked({ ...base, lockedAt: '2026-01-01T00:00:00Z' } as RunHistoryEntry)).toBe(true);
    expect(isRunLocked(base)).toBe(false);
  });
});

describe('node extras', () => {
  it('reads logs and screenshot defensively', () => {
    expect(nodeLogs({ logs: 'line' })).toBe('line');
    expect(nodeLogs({ logs: '' })).toBeUndefined();
    expect(nodeLogs(undefined)).toBeUndefined();
    expect(nodeScreenshotUrl({ screenshotUrl: 'http://x/y.png' })).toBe('http://x/y.png');
    expect(nodeScreenshotUrl({})).toBeUndefined();
    expect(nodeToolResultSummary({ toolResultSummary: 'ok' })).toBe('ok');
    expect(nodeToolResultSummary({})).toBeUndefined();
  });

  it('reads toolResultSummary from a trace event payload', () => {
    const event = { payload: { toolResultSummary: '40 rows' } } as unknown as CanvasStreamEvent;
    expect(eventToolResultSummary(event)).toBe('40 rows');
    expect(eventToolResultSummary({ payload: {} } as unknown as CanvasStreamEvent)).toBeUndefined();
  });
});

describe('isRunLockedConflict', () => {
  it('recognises the 409 locked-run refusal', () => {
    const locked = new ApiRequestError(409, { error: 'run_locked' });
    expect(isRunLockedConflict(locked)).toBe(true);
  });

  it('does not treat other failures as a lock conflict', () => {
    expect(isRunLockedConflict(new ApiRequestError(404, { error: 'not found' }))).toBe(false);
    expect(isRunLockedConflict(new Error('boom'))).toBe(false);
    expect(isRunLockedConflict(undefined)).toBe(false);
  });
});
