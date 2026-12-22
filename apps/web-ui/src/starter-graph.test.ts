import { describe, expect, it } from 'vitest';
import { isStepNode, validateGraph } from '@secondloop/core';
import { STARTER_POSITIONS, starterGraph } from './starter-graph.js';

describe('starterGraph defaults (Issue #30)', () => {
  it('seeds every step without artificial token, step or wall-clock limits', () => {
    const graph = starterGraph();
    const steps = graph.nodes.filter((node) => node.nodeType === 'step');
    expect(steps.length).toBeGreaterThan(0);
    for (const step of steps) {
      if (step.nodeType !== 'step') continue;
      expect(step.budget).toEqual({});
      expect('maxTokens' in (step.budget ?? {})).toBe(false);
      expect('maxSteps' in (step.budget ?? {})).toBe(false);
      expect('timeoutSec' in (step.budget ?? {})).toBe(false);
      expect('maxTotalTokens' in (step.budget ?? {})).toBe(false);
    }
  });
});

describe('starterGraph placeholder (Issue #42)', () => {
  it('is a valid, skill-free first draft that needs no skill package or model call', () => {
    const graph = starterGraph();

    expect(validateGraph(graph)).toEqual([]);
    // The built-in content skills are gone; the starter must not point at a package that no
    // longer exists, so its one step is a deterministic light transform instead.
    const steps = graph.nodes.filter(isStepNode);
    expect(steps.length).toBeGreaterThan(0);
    for (const step of steps) expect(step.kind).toBe('light');
    expect(Object.keys(STARTER_POSITIONS).sort()).toEqual(graph.nodes.map((node) => node.id).sort());
  });
});
