import { describe, expect, it } from 'vitest';
import {
  alignedRunStatus,
  deliverablesRefreshKey,
  isTerminalRunStatus,
} from './run-refresh.js';

describe('isTerminalRunStatus', () => {
  it('treats a finished, failed or aborted run as terminal', () => {
    expect(isTerminalRunStatus('succeeded')).toBe(true);
    expect(isTerminalRunStatus('failed')).toBe(true);
    expect(isTerminalRunStatus('aborted')).toBe(true);
  });

  it('keeps live and unknown states non-terminal', () => {
    expect(isTerminalRunStatus('running')).toBe(false);
    expect(isTerminalRunStatus('queued')).toBe(false);
    expect(isTerminalRunStatus('waiting_approval')).toBe(false);
    expect(isTerminalRunStatus(null)).toBe(false);
  });
});

describe('deliverablesRefreshKey', () => {
  it('changes when the selected run changes', () => {
    expect(deliverablesRefreshKey('run-1', 'running')).not.toBe(
      deliverablesRefreshKey('run-2', 'running'),
    );
  });

  it('changes once the run reaches a terminal state', () => {
    expect(deliverablesRefreshKey('run-1', 'running')).not.toBe(
      deliverablesRefreshKey('run-1', 'succeeded'),
    );
  });

  it('does not churn between two live states or two terminal states', () => {
    expect(deliverablesRefreshKey('run-1', 'queued')).toBe(
      deliverablesRefreshKey('run-1', 'running'),
    );
    expect(deliverablesRefreshKey('run-1', 'succeeded')).toBe(
      deliverablesRefreshKey('run-1', 'failed'),
    );
  });
});

describe('alignedRunStatus', () => {
  it('drops the previous run status until the fetched run matches the selection', () => {
    const previous = { runId: 'run-old', status: 'succeeded' };
    expect(alignedRunStatus(previous, 'run-new')).toBeNull();
    expect(alignedRunStatus(previous, 'run-old')).toBe('succeeded');
    expect(alignedRunStatus(null, 'run-new')).toBeNull();
  });

  it('refreshes when a new run goes from its first frame to a fast terminal state', () => {
    const previous = { runId: 'run-old', status: 'succeeded' };
    const firstFrame = deliverablesRefreshKey(
      'run-new',
      alignedRunStatus(previous, 'run-new'),
    );
    const completed = deliverablesRefreshKey(
      'run-new',
      alignedRunStatus({ runId: 'run-new', status: 'succeeded' }, 'run-new'),
    );

    expect(firstFrame).toBe('run-new:live');
    expect(completed).toBe('run-new:terminal');
    expect(firstFrame).not.toBe(completed);
  });
});
