import { describe, expect, it } from 'vitest';
import { DEFAULT_STEP_BUDGET } from './topology.js';
import { newLightStep, newStepNode } from './mutations.js';

/** Issue #30: the default budget keeps only the single-request output cap. */
describe('default step budget (Issue #30)', () => {
  it('carries maxTokens only, never maxSteps or timeoutSec', () => {
    expect(DEFAULT_STEP_BUDGET).toEqual({ maxTokens: 8192 });
    expect('maxSteps' in DEFAULT_STEP_BUDGET).toBe(false);
    expect('timeoutSec' in DEFAULT_STEP_BUDGET).toBe(false);
  });

  it('new library-created skill and light steps inherit the trimmed budget', () => {
    const skillStep = newStepNode({ id: 's1', label: 'draft', skillId: 'xhs-note-writer' });
    const lightStep = newLightStep({ id: 's2', label: 'light', prompt: 'hi' });
    expect(skillStep.budget).toEqual({ maxTokens: 8192 });
    expect(lightStep.budget).toEqual({ maxTokens: 8192 });
  });
});
