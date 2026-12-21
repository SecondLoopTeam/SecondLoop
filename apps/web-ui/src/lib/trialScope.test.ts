import { describe, expect, it } from 'vitest';
import type { TrialScope } from '../api.js';
import { isTrialPreviewRun } from './trialScope.js';

/**
 * The 「试跑预览」 badge (Issue #52 stage B) must survive a refresh.
 *
 * Starting a trial run records its id in a session-only set from the POST response, but a
 * reload clears that set. The durable source is the run's frozen `trialScope` on the
 * `RunView`; these cases pin that either source turns the badge on.
 */

function check(params: {
  selectedRunId: string | null;
  sessionTrialRunIds?: ReadonlySet<string>;
  runTrialScope?: TrialScope | null;
}): boolean {
  return isTrialPreviewRun({
    selectedRunId: params.selectedRunId,
    sessionTrialRunIds: params.sessionTrialRunIds ?? new Set(),
    runTrialScope: params.runTrialScope,
  });
}

describe('isTrialPreviewRun', () => {
  it('is off when no run is selected', () => {
    expect(check({ selectedRunId: null })).toBe(false);
  });

  it('is on immediately from the session set right after the POST response', () => {
    expect(check({ selectedRunId: 'run-1', sessionTrialRunIds: new Set(['run-1']) })).toBe(true);
  });

  it('is on from the RunView trialScope after a refresh, when the session set is empty', () => {
    expect(check({ selectedRunId: 'run-1', runTrialScope: { mode: 'firstN', n: 2 } })).toBe(true);
  });

  it('is off for a formal full run with neither signal', () => {
    expect(check({ selectedRunId: 'run-1', runTrialScope: null })).toBe(false);
  });
});
