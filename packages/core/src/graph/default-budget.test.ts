import { describe, expect, it } from 'vitest';
import { DEFAULT_STEP_BUDGET } from './topology.js';
import { newLightStep, newStepNode } from './mutations.js';

/** Agent-limit removal: default step budget carries no artificial limits. */
describe('default step budget', () => {
  it('carries no token, step or timeout cap', () => {
    expect(DEFAULT_STEP_BUDGET).toEqual({});
    expect('maxTokens' in DEFAULT_STEP_BUDGET).toBe(false);
    expect('maxSteps' in DEFAULT_STEP_BUDGET).toBe(false);
    expect('timeoutSec' in DEFAULT_STEP_BUDGET).toBe(false);
  });

  it('new library-created skill and light steps inherit the empty budget', () => {
    const skillStep = newStepNode({ id: 's1', label: 'draft', skillId: 'note-writer' });
    const lightStep = newLightStep({ id: 's2', label: 'light', prompt: 'hi' });
    expect(skillStep.budget).toEqual({});
    expect(lightStep.budget).toEqual({});
  });
});
