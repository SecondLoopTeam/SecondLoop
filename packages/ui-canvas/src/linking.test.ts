import { describe, expect, it } from 'vitest';
import type { ArtifactNode, DataTypeSpec, GraphIR, PortSpec, StepNode } from '@secondloop/core';
import { analyzeLinking, capabilityGap, linkingMutation } from './linking.js';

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
    budget: { maxTokens: 100_000 },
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

describe('linkingMutation — sync_neighbour_type', () => {
  const json = { media: 'json', cardinality: 'single' } as const;

  it('adds a missing field to the upstream artifact instead of widening the port', () => {
    // The artifact does not declare `coverPrompt`, which the step's port needs. The repair
    // must add the field to the producer: rewriting the port to match the artifact would
    // silence the warning while leaving the step short of data at run time.
    const graph: GraphIR = {
      graphId: 'g',
      version: 1,
      blackboardSchemaVersion: 1,
      nodes: [
        artifact('a', { media: 'json', cardinality: 'single', requiredFields: { title: 'string' } }),
        step('s', {
          inputs: [
            port('note', { media: 'json', cardinality: 'single', requiredFields: { title: 'string', coverPrompt: 'string' } }),
          ],
        }),
      ],
      edges: [{ id: 'e1', source: 'a', target: 's', direction: 'artifact_to_step', slot: 'note', kind: 'data' }],
    };
    const report = analyzeLinking(graph, 'a');
    const sync = report.broken[0]?.actions.find((action) => action.kind === 'sync_neighbour_type');
    expect(sync).toBeDefined();
    // It writes the artifact, not the step.
    expect(sync!.nodeId).toBe('a');
    expect(sync!.dataType?.requiredFields).toEqual({ title: 'string', coverPrompt: 'string' });

    const mutation = linkingMutation(sync!);
    expect(mutation?.kind).toBe('updateArtifactType');
    if (mutation?.kind !== 'updateArtifactType') return;
    expect(mutation.nodeId).toBe('a');
  });

  it('rewrites a step port for a non-field mismatch, as an updateStep patch', () => {
    // A media mismatch is a genuine disagreement, not incompleteness, so the repair lands
    // on the step's port — and must be an `updateStep`, since `updateArtifactType` rejects
    // a step node server-side.
    const graph: GraphIR = {
      graphId: 'g',
      version: 1,
      blackboardSchemaVersion: 1,
      nodes: [
        artifact('a', json),
        step('s', { inputs: [port('note', { media: 'markdown', cardinality: 'single' })] }),
      ],
      edges: [{ id: 'e1', source: 'a', target: 's', direction: 'artifact_to_step', slot: 'note', kind: 'data' }],
    };
    const report = analyzeLinking(graph, 'a');
    const sync = report.broken[0]?.actions.find((action) => action.kind === 'sync_neighbour_type');
    expect(sync).toBeDefined();
    expect(sync!.nodeId).toBe('s');

    const mutation = linkingMutation(sync!);
    expect(mutation?.kind).toBe('updateStep');
    if (mutation?.kind !== 'updateStep') return;
    expect(mutation.patch.inputs).toEqual([
      { slot: 'note', label: 'note', required: true, dataType: json },
    ]);
  });
});

describe('analyzeLinking — artifact inbound edge (Issue #83 bug)', () => {
  it('hits the product side for a step → artifact field gap that only an inbound edge carries', () => {
    // Before the fix the artifact branch scanned only out-edges (artifact → step), so a
    // producer step declaring more fields than its artifact had left `report.broken` empty:
    // the card's 「告警」 button opened nothing. Now the inbound edge is scanned too, so this
    // graph goes from broken=0 to broken=1.
    const g: GraphIR = {
      graphId: 'g',
      version: 1,
      blackboardSchemaVersion: 1,
      nodes: [
        step('scrape', {
          outputs: [
            port('out', {
              media: 'json',
              cardinality: 'single',
              requiredFields: { 'videos[].link': 'string', 'videos[].likes': 'number' },
            }),
          ],
        }),
        artifact('report', { media: 'json', cardinality: 'single' }),
      ],
      edges: [
        {
          id: 'e1',
          source: 'scrape',
          target: 'report',
          slot: 'out',
          kind: 'data',
          direction: 'step_to_artifact',
        },
      ],
    };
    const report = analyzeLinking(g, 'report');
    expect(report.broken).toHaveLength(1);
    const link = report.broken[0]!;
    expect(link.edgeId).toBe('e1');
    expect(link.artifactNodeId).toBe('report');
    expect(link.stepNodeId).toBe('scrape');
    expect(link.state).toBe('warning');
    expect(link.message).toContain('videos[].link');
  });
});
