import { describe, expect, it } from 'vitest';
import type { PortSpec, StepNode } from '@secondloop/core';
import { computeStepDefinitionFingerprint } from './skill-evolution-fingerprint.js';

const PORT = (slot: string): PortSpec => ({
  slot,
  label: slot,
  required: true,
  dataType: { media: 'markdown', cardinality: 'single' },
});

function node(overrides: Partial<StepNode> = {}): StepNode {
  return {
    id: 's-1',
    nodeType: 'step',
    label: 'Write',
    kind: 'skill',
    executionTier: 'agentic',
    skillRef: {
      skillId: 'writer',
      skillVersion: '1.0.0',
      variant: {
        baseSkillId: 'writer',
        baseSkillVersion: '1.0.0',
        variantId: 's-1-variant',
        skillMarkdown: '# Writer\n\nBody.',
        scripts: { 'b.mjs': 'b', 'a.mjs': 'a' },
        inputs: [PORT('topic')],
        outputs: [PORT('result')],
      },
    },
    inputs: [PORT('topic')],
    outputs: [PORT('result')],
    config: { objective: 'collect likes' },
    ...overrides,
  };
}

describe('computeStepDefinitionFingerprint', () => {
  it('is stable across key order and changes for every defining field', () => {
    const base = computeStepDefinitionFingerprint(node());
    const reordered = node({
      skillRef: {
        ...node().skillRef!,
        variant: { ...node().skillRef!.variant!, scripts: { 'a.mjs': 'a', 'b.mjs': 'b' } },
      },
    });
    expect(computeStepDefinitionFingerprint(reordered)).toBe(base);

    expect(
      computeStepDefinitionFingerprint(node({ config: { objective: 'changed' } })),
    ).not.toBe(base);
    expect(
      computeStepDefinitionFingerprint(
        node({
          inputs: [
            {
              ...PORT('topic'),
              dataType: { media: 'markdown', cardinality: 'single', requiredFields: { title: 'string' } },
            },
          ],
        }),
      ),
    ).not.toBe(base);
    expect(
      computeStepDefinitionFingerprint(
        node({ outputs: [{ ...PORT('result'), dataType: { media: 'json', cardinality: 'single' } }] }),
      ),
    ).not.toBe(base);
    expect(
      computeStepDefinitionFingerprint(
        node({ skillRef: { ...node().skillRef!, skillId: 'other' } }),
      ),
    ).not.toBe(base);
    expect(
      computeStepDefinitionFingerprint(
        node({
          skillRef: {
            ...node().skillRef!,
            variant: { ...node().skillRef!.variant!, skillMarkdown: '# Changed' },
          },
        }),
      ),
    ).not.toBe(base);
    expect(
      computeStepDefinitionFingerprint(
        node({
          skillRef: {
            ...node().skillRef!,
            variant: { ...node().skillRef!.variant!, scripts: { 'a.mjs': 'a', 'b.mjs': 'changed' } },
          },
        }),
      ),
    ).not.toBe(base);
  });
});
