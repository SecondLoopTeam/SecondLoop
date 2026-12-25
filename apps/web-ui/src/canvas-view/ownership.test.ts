import { describe, expect, it } from 'vitest';
import { checkRunGraphOwnership } from './ownership.js';

describe('checkRunGraphOwnership', () => {
  it('owns a run whose graph matches the URL', () => {
    expect(
      checkRunGraphOwnership({ urlGraphId: 'g1', fetchedGraphId: 'g1', runExists: true }),
    ).toEqual({ ok: true });
  });

  it('rejects a missing run', () => {
    expect(
      checkRunGraphOwnership({ urlGraphId: 'g1', fetchedGraphId: null, runExists: false }),
    ).toEqual({ ok: false, reason: 'run_missing' });
  });

  it('rejects a run that belongs to another workflow', () => {
    expect(
      checkRunGraphOwnership({ urlGraphId: 'gA', fetchedGraphId: 'gB', runExists: true }),
    ).toEqual({ ok: false, reason: 'graph_mismatch' });
  });

  it('owns a run-only deep link (no urlGraphId to mismatch against)', () => {
    expect(
      checkRunGraphOwnership({ urlGraphId: null, fetchedGraphId: 'gB', runExists: true }),
    ).toEqual({ ok: true });
  });

  it('does not declare a mismatch when the fetched graph id is unknown', () => {
    expect(
      checkRunGraphOwnership({ urlGraphId: 'g1', fetchedGraphId: undefined, runExists: true }),
    ).toEqual({ ok: true });
  });
});
