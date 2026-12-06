import { describe, expect, it } from 'vitest';
import {
  describeSkipReason,
  formatCost,
  formatDuration,
  formatRunLabel,
  runtimesFromRunView,
} from './run-state.js';

/**
 * The card and top-bar formatters. Each case pins a string the design prints verbatim —
 * `12.4 s`, `$0.0012`, `Run #14 · 10:28 · 待拍板` — because the string *is* the contract
 * here: a wrong unit, or a truncated UUID where an ordinal belongs, is the regression.
 */

describe('formatDuration', () => {
  it('uses milliseconds below a second and seconds with one decimal above', () => {
    expect(formatDuration(840)).toBe('840 ms');
    expect(formatDuration(12_400)).toBe('12.4 s');
  });

  it('switches to minutes so a long step does not read as three digits of seconds', () => {
    expect(formatDuration(95_000)).toBe('1m 35s');
  });
});

describe('formatCost', () => {
  it('keeps four decimals under a cent, which is where sandbox runs actually land', () => {
    expect(formatCost(1_200)).toBe('$0.0012');
  });

  it('rounds to cents once the amount is worth cents', () => {
    expect(formatCost(2_410_000)).toBe('$2.41');
  });
});

describe('formatRunLabel', () => {
  const labels = { waiting_approval: '待拍板', succeeded: '已完成' };

  it('prints the ordinal, the clock time and the status word, not a run id', () => {
    const label = formatRunLabel(
      { runNumber: 14, createdAt: '2026-12-05T02:28:00.000Z', status: 'waiting_approval' },
      labels,
      'Asia/Shanghai',
    );
    expect(label).toBe('Run #14 · 10:28 · 待拍板');
  });

  it('falls back to the raw status when no label is registered', () => {
    const label = formatRunLabel(
      { runNumber: 1, createdAt: '2026-12-05T02:28:00.000Z', status: 'aborted' },
      labels,
      'Asia/Shanghai',
    );
    expect(label).toBe('Run #1 · 10:28 · aborted');
  });
});

describe('describeSkipReason', () => {
  it('turns every planner tag into a sentence, so the card shows no enum name', () => {
    for (const tag of ['stale', 'not_reachable', 'branch_not_selected', 'pruned']) {
      const text = describeSkipReason(tag);
      expect(text).not.toBe(tag);
      // The card prints this verbatim; ASCII identifiers there are the regression.
      expect(text).toMatch(/[\u4e00-\u9fff]/);
    }
  });

  it('falls back to plain language for a reason it does not know', () => {
    expect(describeSkipReason('some_future_reason')).toBe('本次运行未计算此节点');
  });
});

describe('runtimesFromRunView', () => {
  /**
   * The card's readout is elapsed time, and a refreshed page reads it from here.
   *
   * `sandboxSeconds` is container time, which is zero for an LLM step — most of the graph.
   * Deriving the duration from it alone made every such step show "0 ms" after a refresh
   * while the live stream had shown the real number.
   */
  it('prefers the reported elapsed time over the container seconds', () => {
    const runtimes = runtimesFromRunView({
      nodes: [
        {
          nodeId: 'write-note',
          state: 'succeeded',
          attempt: 1,
          usage: {
            promptTokens: 694,
            completionTokens: 783,
            sandboxSeconds: 0,
            modelCalls: 1,
            durationMs: 6512,
          },
        },
      ],
    } as never);

    expect(runtimes['write-note']?.usage?.durationMs).toBe(6512);
  });

  it('carries the branch outcome so a losing candidate can fold', () => {
    // A rejected candidate keeps its artifact — it had to exist for the operator to
    // compare — so the card cannot infer "pruned" from state alone the way it can for a
    // skipped node. Without this flag both covers stayed on the canvas looking live.
    const runtimes = runtimesFromRunView({
      nodes: [
        { nodeId: 'varA', state: 'succeeded', attempt: 1, branchOutcome: 'selected' },
        { nodeId: 'varB', state: 'succeeded', attempt: 1, branchOutcome: 'rejected' },
      ],
    } as never);

    expect(runtimes['varA']?.branchOutcome).toBe('selected');
    expect(runtimes['varB']?.branchOutcome).toBe('rejected');
  });
});
