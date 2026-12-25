import { describe, expect, it } from 'vitest';
import { buildCanvasSearch, canvasModeOf, isRunUrl, readCanvasLocation } from './url.js';

describe('readCanvasLocation', () => {
  it('reads graph, run and the new-draft flag from a query string', () => {
    expect(readCanvasLocation('?graph=g1&run=r1')).toEqual({
      graphId: 'g1',
      runId: 'r1',
      isNewDraft: false,
    });
    expect(readCanvasLocation('?graph=g1&new=1')).toEqual({
      graphId: 'g1',
      runId: null,
      isNewDraft: true,
    });
    expect(readCanvasLocation('')).toEqual({ graphId: null, runId: null, isNewDraft: false });
  });

  it('treats empty values as absent', () => {
    expect(readCanvasLocation('?graph=&run=')).toEqual({
      graphId: null,
      runId: null,
      isNewDraft: false,
    });
  });

  it('parses a run-only deep link', () => {
    expect(readCanvasLocation('?run=r1')).toEqual({
      graphId: null,
      runId: 'r1',
      isNewDraft: false,
    });
  });
});

describe('canvasModeOf', () => {
  it('is history whenever a run id is present, regardless of topology', () => {
    expect(canvasModeOf({ graphId: 'g1', runId: 'r1', isNewDraft: false })).toBe('history');
  });

  it('is draft when there is no run id', () => {
    expect(canvasModeOf({ graphId: 'g1', runId: null, isNewDraft: false })).toBe('draft');
    expect(canvasModeOf({ graphId: null, runId: null, isNewDraft: true })).toBe('draft');
  });
});

describe('buildCanvasSearch', () => {
  it('adds a run while keeping the graph, then removes it again', () => {
    expect(buildCanvasSearch('?graph=g1', { runId: 'r1' })).toBe('?graph=g1&run=r1');
    expect(buildCanvasSearch('?graph=g1&run=r1', { runId: null })).toBe('?graph=g1');
  });

  it('sets and removes the graph, preserving unrelated params', () => {
    expect(buildCanvasSearch('?new=1', { graphId: 'g1' })).toBe('?new=1&graph=g1');
    expect(buildCanvasSearch('?graph=g1&new=1', { graphId: null })).toBe('?new=1');
  });

  it('leaves keys the patch does not name untouched', () => {
    expect(buildCanvasSearch('?graph=g1&run=r1', { runId: 'r2' })).toBe('?graph=g1&run=r2');
  });

  it('returns an empty string when nothing is left', () => {
    expect(buildCanvasSearch('?run=r1', { runId: null })).toBe('');
  });
});

describe('isRunUrl', () => {
  it('accepts only a non-empty string', () => {
    expect(isRunUrl('r1')).toBe(true);
    expect(isRunUrl('')).toBe(false);
    expect(isRunUrl(null)).toBe(false);
    expect(isRunUrl(undefined)).toBe(false);
  });
});
