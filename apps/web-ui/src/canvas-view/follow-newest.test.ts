import { describe, expect, it } from 'vitest';
import { shouldAutoAdoptNewest } from './follow-newest.js';

const isTerminal = (status: string): boolean =>
  status === 'succeeded' || status === 'failed' || status === 'cancelled';

const running = { runId: 'r-run', status: 'running' };
const finished = { runId: 'r-done', status: 'succeeded' };

describe('shouldAutoAdoptNewest', () => {
  it('adopts a running newest run on an untouched draft', () => {
    expect(
      shouldAutoAdoptNewest({
        historyMode: false,
        hasSelection: false,
        newest: running,
        isTerminal,
      }),
    ).toBe('r-run');
  });

  it('never adopts while a history replay is on screen', () => {
    expect(
      shouldAutoAdoptNewest({
        historyMode: true,
        hasSelection: false,
        newest: running,
        isTerminal,
      }),
    ).toBeNull();
  });

  it('never overrides a hand-picked selection', () => {
    expect(
      shouldAutoAdoptNewest({
        historyMode: false,
        hasSelection: true,
        newest: running,
        isTerminal,
      }),
    ).toBeNull();
  });

  it('never pulls a finished run onto an idle draft (scenario F)', () => {
    expect(
      shouldAutoAdoptNewest({
        historyMode: false,
        hasSelection: false,
        newest: finished,
        isTerminal,
      }),
    ).toBeNull();
  });

  it('does nothing with no runs', () => {
    expect(
      shouldAutoAdoptNewest({
        historyMode: false,
        hasSelection: false,
        newest: null,
        isTerminal,
      }),
    ).toBeNull();
  });
});
