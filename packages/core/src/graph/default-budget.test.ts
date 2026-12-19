import { describe, expect, it } from 'vitest';
import { DEFAULT_STEP_ACTIVE_WALLCLOCK_SEC } from '../contracts/graph.js';
import { DEFAULT_STEP_BUDGET } from './topology.js';
import { newLightStep, newStepNode } from './mutations.js';

/** P1-3: every default budget path carries the 900s active wall-clock, not the old 600s. */
describe('default step budget (P1-3)', () => {
  it('uses the 900s active wall-clock constant', () => {
    expect(DEFAULT_STEP_ACTIVE_WALLCLOCK_SEC).toBe(900);
    expect(DEFAULT_STEP_BUDGET.timeoutSec).toBe(900);
  });

  it('new library-created skill and light steps inherit timeoutSec 900', () => {
    const skillStep = newStepNode({ id: 's1', label: 'draft', skillId: 'xhs-note-writer' });
    const lightStep = newLightStep({ id: 's2', label: 'light', prompt: 'hi' });
    expect(skillStep.budget?.timeoutSec).toBe(900);
    expect(lightStep.budget?.timeoutSec).toBe(900);
  });
});
