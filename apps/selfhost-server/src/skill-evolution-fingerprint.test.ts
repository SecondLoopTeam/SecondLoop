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

describe('computeStepDefinitionFingerprint — MCP mounts (Issue #93)', () => {
  it('folds mcpServers in sorted order and changes when the mount scope changes', () => {
    const base = node({ mcpServers: [{ serverId: 'srv-a' }, { serverId: 'srv-b' }] });
    const baseFp = computeStepDefinitionFingerprint(base);

    // Reordering the mounts is byte-identical.
    expect(
      computeStepDefinitionFingerprint(
        node({ mcpServers: [{ serverId: 'srv-b' }, { serverId: 'srv-a' }] }),
      ),
    ).toBe(baseFp);

    // A different server, a narrowed tool range, or a reordered allowedTools list every one
    // of which changes the mount scope.
    expect(
      computeStepDefinitionFingerprint(node({ mcpServers: [{ serverId: 'srv-c' }] })),
    ).not.toBe(baseFp);
    expect(
      computeStepDefinitionFingerprint(
        node({ mcpServers: [{ serverId: 'srv-a', allowedTools: ['read'] }] }),
      ),
    ).not.toBe(baseFp);
    expect(
      computeStepDefinitionFingerprint(
        node({
          mcpServers: [
            { serverId: 'srv-a', allowedTools: ['read', 'write'] },
            { serverId: 'srv-b' },
          ],
        }),
      ),
    ).toBe(
      computeStepDefinitionFingerprint(
        node({
          mcpServers: [
            { serverId: 'srv-a', allowedTools: ['write', 'read'] },
            { serverId: 'srv-b' },
          ],
        }),
      ),
    );
  });

  it('changes the fingerprint when allowCache is present', () => {
    const without = computeStepDefinitionFingerprint(node());
    expect(computeStepDefinitionFingerprint(node({ allowCache: false }))).not.toBe(without);
    expect(computeStepDefinitionFingerprint(node({ allowCache: true }))).not.toBe(without);
    expect(computeStepDefinitionFingerprint(node({ allowCache: true }))).not.toBe(
      computeStepDefinitionFingerprint(node({ allowCache: false })),
    );
  });

  it('leaves a non-MCP step fingerprint byte-identical (absent and empty mount list)', () => {
    const plain = computeStepDefinitionFingerprint(node());
    // An empty mount list is normalised to "no mount", so it must not perturb the hash.
    expect(computeStepDefinitionFingerprint(node({ mcpServers: [] }))).toBe(plain);
  });
});
