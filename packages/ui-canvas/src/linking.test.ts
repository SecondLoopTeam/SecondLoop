import { describe, expect, it } from 'vitest';
import type { ArtifactNode, DataTypeSpec, GraphIR, PortSpec, StepNode } from '@secondloop/core';
import { analyzeLinking, capabilityGap } from './linking.js';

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

describe('analyzeLinking', () => {
  it('offers exactly three repairs for a type the operator just changed', () => {
    const g: GraphIR = {
      graphId: 'g',
      version: 1,
      blackboardSchemaVersion: 1,
      nodes: [
        artifact('cover', { media: 'image', cardinality: 'single' }),
        step('writer', {
          inputs: [port('upstream', { media: 'markdown', cardinality: 'single' })],
        }),
      ],
      edges: [
        {
          id: 'e1',
          source: 'cover',
          target: 'writer',
          slot: 'upstream',
          kind: 'data',
          direction: 'artifact_to_step',
        },
      ],
    };
    const report = analyzeLinking(g, 'cover');
    expect(report.broken).toHaveLength(1);
    const link = report.broken[0]!;
    expect(link.state).toBe('incompatible');
    expect(link.changedSide).toBe('artifact');
    expect(link.actions.map((action) => action.kind)).toEqual([
      'sync_neighbour_type',
      'agent_adapt',
      'disconnect',
    ]);
    // Sync writes the neighbour, never the node the operator is holding.
    expect(link.actions[0]?.nodeId).toBe('writer');
    expect(link.actions[0]?.dataType).toEqual({ media: 'image', cardinality: 'single' });
    // Disconnect names the edge it removes.
    expect(link.actions[2]?.edgeId).toBe('e1');
  });

  it('reports a dangling connection instead of hiding a port that no longer exists', () => {
    const g: GraphIR = {
      graphId: 'g',
      version: 1,
      blackboardSchemaVersion: 1,
      nodes: [
        artifact('note', { media: 'json', cardinality: 'single' }),
        step('writer', { inputs: [] }),
      ],
      edges: [
        {
          id: 'e1',
          source: 'note',
          target: 'writer',
          slot: 'note',
          kind: 'data',
          direction: 'artifact_to_step',
        },
      ],
    };
    const report = analyzeLinking(g, 'note');
    expect(report.broken[0]?.state).toBe('incompatible');
    expect(report.broken[0]?.message).toContain('no longer declares');
    expect(report.broken[0]?.actions.map((action) => action.kind)).toEqual([
      'agent_adapt',
      'disconnect',
    ]);
  });

  it('leaves a valid connection alone', () => {
    const g: GraphIR = {
      graphId: 'g',
      version: 1,
      blackboardSchemaVersion: 1,
      nodes: [
        artifact('note', { media: 'json', cardinality: 'single' }),
        step('writer', { inputs: [port('note', { media: 'json', cardinality: 'single' })] }),
      ],
      edges: [
        {
          id: 'e1',
          source: 'note',
          target: 'writer',
          slot: 'note',
          kind: 'data',
          direction: 'artifact_to_step',
        },
      ],
    };
    expect(analyzeLinking(g, 'note').broken).toEqual([]);
  });

  it('reports the producing step as a capability gap when the artifact wants a media it cannot make', () => {
    const g: GraphIR = {
      graphId: 'g',
      version: 1,
      blackboardSchemaVersion: 1,
      nodes: [
        step('writer', {
          outputs: [port('document', { media: 'markdown', cardinality: 'single' })],
        }),
        artifact('document', { media: 'image', cardinality: 'single' }),
      ],
      edges: [
        {
          id: 'e1',
          source: 'writer',
          target: 'document',
          slot: 'document',
          kind: 'data',
          direction: 'step_to_artifact',
        },
      ],
    };
    const report = analyzeLinking(g, 'document');
    expect(report.gaps).toHaveLength(1);
    expect(report.gaps[0]?.stepNodeId).toBe('writer');
    expect(report.gaps[0]?.requiredMedia).toBe('image');
    expect(report.gaps[0]?.supported).toEqual(['markdown']);
    expect(report.gaps[0]?.guidance.map((action) => action.kind)).toEqual([
      'replace_skill',
      'escalate_tier',
      'insert_adapter',
    ]);
  });
});

describe('capabilityGap', () => {
  it('lists every media the step can already reach, so the guidance is not redundant', () => {
    const gap = capabilityGap(
      step('multi', {
        outputs: [
          port('a', { media: 'markdown', cardinality: 'single' }),
          port('b', { media: 'json', cardinality: 'single' }),
          port('c', { media: 'markdown', cardinality: 'list' }),
        ],
      }),
      'audio',
    );
    expect(gap.supported).toEqual(['markdown', 'json']);
  });
});
