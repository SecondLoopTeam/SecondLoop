import { describe, expect, it } from 'vitest';
import type { RunNodeItem } from '../api.js';
import { SAMPLE_TRIAL_POLL_MS, sampleTrialOutcome } from './sampleTrial.js';
import { isTerminalRunStatus } from '../run-refresh.js';

/**
 * The single-step sample trial must report what the child run actually did.
 *
 * The regression this pins: a child run was created, the client polled five times and then
 * reported 「成功（本次试跑没有返回预览）」 — for a run that had failed, and for a run that
 * executed zero items. Neither is a success, and both have to say so.
 */

function item(over: Partial<RunNodeItem> = {}): RunNodeItem {
  return { itemKey: 'v17', elementId: 'v17', state: 'succeeded', attempt: 1, ...over };
}

describe('sampleTrialOutcome', () => {
  it('keeps a still-running child run as running, never success', () => {
    const outcome = sampleTrialOutcome('child-1', 'v17', {
      status: 'running',
      items: [],
    });
    expect(outcome.state).toBe('running');
    expect(outcome.after).toBeUndefined();
    expect(isTerminalRunStatus(outcome.state)).toBe(false);
  });

  it('reports the real preview of a produced item', () => {
    const outcome = sampleTrialOutcome('child-1', 'v17', {
      status: 'succeeded',
      items: [item({ state: 'succeeded', preview: { kind: 'text', text: '改后的真实评论' } })],
    });
    expect(outcome.state).toBe('succeeded');
    expect(outcome.after?.text).toBe('改后的真实评论');
    expect(outcome.error).toBeUndefined();
  });

  it('reports the step error of a failed child run', () => {
    const outcome = sampleTrialOutcome('child-1', 'v17', {
      status: 'failed',
      items: [],
      nodeError: 'model returned empty response',
    });
    expect(outcome.state).toBe('failed');
    expect(outcome.after?.error).toBe('model returned empty response');
  });

  it('does not call a zero-item succeeded run a success', () => {
    const outcome = sampleTrialOutcome('child-1', 'v17', {
      status: 'succeeded',
      items: [],
    });
    expect(outcome.state).toBe('failed');
    expect(outcome.after?.error).toContain('没有产出任何条目');
  });

  it('does not call a produced row with no preview a success', () => {
    const outcome = sampleTrialOutcome('child-1', 'v17', {
      status: 'succeeded',
      items: [item({ state: 'succeeded' })],
    });
    expect(outcome.state).toBe('failed');
    expect(outcome.after?.error).toContain('没有可展示的预览内容');
  });

  it('uses the item-level failure reason when the run failed after writing the item', () => {
    const outcome = sampleTrialOutcome('child-1', 'v17', {
      status: 'failed',
      items: [item({ state: 'failed', error: '抓取超时' })],
    });
    expect(outcome.state).toBe('failed');
    expect(outcome.after?.error).toBe('抓取超时');
  });
});

describe('polling cadence', () => {
  it('is a gentle interval rather than a fixed attempt window', () => {
    expect(SAMPLE_TRIAL_POLL_MS).toBeGreaterThanOrEqual(500);
  });
});