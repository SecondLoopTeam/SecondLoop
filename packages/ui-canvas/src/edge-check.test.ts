import { describe, expect, it } from 'vitest';
import type { ArtifactNode, DataTypeSpec, GraphIR, PortSpec, StepNode } from '@secondloop/core';
import { checkConnection, connectionMutation } from './edge-check.js';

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
    executionTier: 'agentic',
    skillRef: { skillId: `skill-${id}`, skillVersion: '1.0.0' },
    inputs: [],
    outputs: [],
    config: {},
    budget: { maxSteps: 15, maxTokens: 100_000, timeoutSec: 180 },
    ...overrides,
  };
}

function graph(nodes: GraphIR['nodes'], edges: GraphIR['edges'] = []): GraphIR {
  return { graphId: 'g', version: 1, nodes, edges, blackboardSchemaVersion: 1 };
}

describe('checkConnection', () => {
  it('accepts a matching connection and names the port it binds', () => {
    const g = graph([
      artifact('note', { media: 'markdown', cardinality: 'single' }),
      step('writer', { inputs: [port('upstream', { media: 'markdown', cardinality: 'single' })] }),
    ]);
    const check = checkConnection(g, { source: 'note', target: 'writer' });
    expect(check.accepted).toBe(true);
    expect(check.state).toBe('valid');
    expect(check.slot).toBe('upstream');
    expect(connectionMutation({ source: 'note', target: 'writer' }, check)).toEqual({
      source: 'note',
      target: 'writer',
      slot: 'upstream',
    });
  });

  it('refuses an image into a markdown port and says why', () => {
    const g = graph([
      artifact('cover', { media: 'image', cardinality: 'single' }),
      step('writer', { inputs: [port('upstream', { media: 'markdown', cardinality: 'single' })] }),
    ]);
    const check = checkConnection(g, { source: 'cover', target: 'writer' });
    expect(check.accepted).toBe(false);
    expect(check.state).toBe('incompatible');
    expect(check.message).toContain('cannot be read');
    expect(connectionMutation({ source: 'cover', target: 'writer' }, check)).toBeNull();
  });

  it('accepts a missing-field connection as a warning rather than a refusal', () => {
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
    const check = checkConnection(g, { source: 'note', target: 'cover' });
    expect(check.accepted).toBe(true);
    expect(check.state).toBe('warning');
    expect(check.diagnostics[0]?.missingFields).toEqual(['coverPrompt']);
  });

  it('binds the best of several ports instead of the first one', () => {
    const g = graph([
      artifact('cover', { media: 'image', cardinality: 'single' }),
      step('multi', {
        inputs: [
          port('copy', { media: 'markdown', cardinality: 'single' }),
          port('art', { media: 'image', cardinality: 'single' }),
        ],
      }),
    ]);
    const check = checkConnection(g, { source: 'cover', target: 'multi' });
    expect(check.accepted).toBe(true);
    expect(check.slot).toBe('art');
  });

  it('refuses two nodes of the same kind and a self-connection', () => {
    const g = graph([
      artifact('a', { media: 'text', cardinality: 'single' }),
      artifact('b', { media: 'text', cardinality: 'single' }),
      step('s'),
    ]);
    expect(checkConnection(g, { source: 'a', target: 'b' }).accepted).toBe(false);
    expect(checkConnection(g, { source: 'a', target: 'a' }).accepted).toBe(false);
  });

  it('refuses a connection whose edge already exists', () => {
    const g = graph(
      [
        artifact('note', { media: 'markdown', cardinality: 'single' }),
        step('writer', { inputs: [port('upstream', { media: 'markdown', cardinality: 'single' })] }),
      ],
      [
        {
          id: 'e-note-writer-upstream',
          source: 'note',
          target: 'writer',
          slot: 'upstream',
          kind: 'data',
          direction: 'artifact_to_step',
        },
      ],
    );
    expect(checkConnection(g, { source: 'note', target: 'writer' }).accepted).toBe(false);
  });

  it('accepts a step -> artifact connection when the step declares the output', () => {
    const g = graph([
      step('render', { outputs: [port('card', { media: 'image', cardinality: 'single' })] }),
      artifact('card', { media: 'image', cardinality: 'single' }),
    ]);
    const check = checkConnection(g, { source: 'render', target: 'card' });
    expect(check.accepted).toBe(true);
    expect(check.slot).toBe('card');
  });
});
