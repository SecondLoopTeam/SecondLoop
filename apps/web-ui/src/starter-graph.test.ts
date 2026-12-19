import { describe, expect, it } from 'vitest';
import { starterGraph } from './starter-graph.js';

describe('starterGraph defaults (P1-3)', () => {
  it('seeds every step with the 900s active wall-clock default', () => {
    const graph = starterGraph();
    const steps = graph.nodes.filter((node) => node.nodeType === 'step');
    expect(steps.length).toBeGreaterThan(0);
    for (const step of steps) {
      if (step.nodeType === 'step') expect(step.budget?.timeoutSec).toBe(900);
    }
  });
});
