import { describe, expect, it } from 'vitest';
import { starterGraph } from './starter-graph.js';

describe('starterGraph defaults (Issue #30)', () => {
  it('seeds every step without artificial step or wall-clock limits', () => {
    const graph = starterGraph();
    const steps = graph.nodes.filter((node) => node.nodeType === 'step');
    expect(steps.length).toBeGreaterThan(0);
    for (const step of steps) {
      if (step.nodeType !== 'step') continue;
      expect(step.budget).toEqual({ maxTokens: 8192 });
      expect('maxSteps' in (step.budget ?? {})).toBe(false);
      expect('timeoutSec' in (step.budget ?? {})).toBe(false);
      expect('maxTotalTokens' in (step.budget ?? {})).toBe(false);
    }
  });
});
