import { describe, expect, it } from 'vitest';
import type { ArtifactNode, DataTypeSpec, GraphIR, PortSpec, StepNode } from '@secondloop/core';
import { deriveDragPortHints } from './drag-hints.js';

function port(slot: string, dataType: DataTypeSpec): PortSpec {
  return { slot, label: slot, required: true, dataType };
}

function artifact(id: string, dataType: DataTypeSpec): ArtifactNode {
  return { id, nodeType: 'artifact', label: id, dataType };
}

function step(id: string, overrides: Partial<StepNode> = {}): StepNode {
  return {
    id,
    nodeType: 'step',
    label: id,
    kind: 'skill',
    executionTier: 'fast',
    skillRef: { skillId: `skill-${id}`, skillVersion: '1.0.0' },
    inputs: [],
    outputs: [],
    config: {},
    budget: { maxSteps: 15, maxTokens: 8192, timeoutSec: 600 },
    ...overrides,
  };
}

function graph(nodes: GraphIR['nodes']): GraphIR {
  return { graphId: 'g', version: 1, nodes, edges: [], blackboardSchemaVersion: 1 };
}

describe('deriveDragPortHints', () => {
  it('reports a compatible candidate as valid and an incompatible one as incompatible', () => {
    const g = graph([
      artifact('brief', { media: 'markdown', cardinality: 'single' }),
      step('writer', { inputs: [port('source', { media: 'markdown', cardinality: 'single' })] }),
      step('imager', { inputs: [port('source', { media: 'image', cardinality: 'single' })] }),
    ]);

    const hints = deriveDragPortHints(g, 'brief');
    // The source is never hinted against itself.
    expect(hints['brief']).toBeUndefined();
    expect(hints['writer']).toBe('valid');
    expect(hints['imager']).toBe('incompatible');
  });

  it('reports a missing-field match as a warning rather than valid', () => {
    const g = graph([
      artifact('note', { media: 'json', cardinality: 'single' }),
      step('cover', {
        inputs: [
          port('note', {
            media: 'json',
            cardinality: 'single',
            requiredFields: { coverPrompt: 'string' },
          }),
        ],
      }),
    ]);

    expect(deriveDragPortHints(g, 'note')['cover']).toBe('warning');
  });
});
