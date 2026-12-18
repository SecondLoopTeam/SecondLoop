// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest';
import { runIdAfterGraphSwitch } from './App.js';

/**
 * The top bar's run badge is driven by `selectedRunId`. A run belongs to one graph, so when
 * the canvas switches to another workflow the previous workflow's badge must not linger — the
 * reported bug was "第 1 次 · 00:23 · 失败" still showing on a freshly created blank workflow.
 */
describe('runIdAfterGraphSwitch', () => {
  it('clears the selected run when switching to a different workflow', () => {
    expect(runIdAfterGraphSwitch('graph-a', 'graph-b', 'run-1')).toBeNull();
  });

  it('clears the selected run when a new blank workflow is created from no graph', () => {
    expect(runIdAfterGraphSwitch(null, 'graph-new', 'run-1')).toBeNull();
  });

  it('keeps the selection when the same graph is re-selected', () => {
    expect(runIdAfterGraphSwitch('graph-a', 'graph-a', 'run-1')).toBe('run-1');
  });

  it('stays empty when there was no selection', () => {
    expect(runIdAfterGraphSwitch('graph-a', 'graph-b', null)).toBeNull();
  });
});
