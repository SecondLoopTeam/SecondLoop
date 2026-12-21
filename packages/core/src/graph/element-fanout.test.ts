import { describe, expect, it } from 'vitest';
import type {
  ArtifactEnvelope,
  ArtifactNode,
  BipartiteEdge,
  DataTypeSpec,
  GraphIR,
  OutputManifest,
  PartialFailurePolicy,
  PortSpec,
  StepNode,
} from '../contracts/graph.js';
import { validateGraph, validateTypes } from './topology.js';

/**
 * Issue #52 stage B: element vs whole fan-out and the item-dimension contract types.
 *
 * The split these pin is the whole point of the WP: a `whole` edge is the old list-as-one
 * wire and keeps the strict cardinality rule; an `element` edge carries one item at a time,
 * so it is checked against the element type and may feed a `single` port.
 */

const IMG_LIST: DataTypeSpec = {
  media: 'image',
  cardinality: 'list',
  elementType: { media: 'image', cardinality: 'single' },
};

function port(slot: string, dataType: DataTypeSpec): PortSpec {
  return { slot, label: slot, required: true, dataType };
}

function artifact(id: string, dataType: DataTypeSpec): ArtifactNode {
  return { id, nodeType: 'artifact', label: id, dataType };
}

function step(id: string, inputs: PortSpec[], outputs: PortSpec[]): StepNode {
  return {
    id,
    nodeType: 'step',
    label: id,
    kind: 'light',
    executionTier: 'fast',
    lightSpec: { mode: 'inline_prompt', prompt: 'x' },
    inputs,
    outputs,
    config: {},
  };
}

function dataEdge(id: string, source: string, target: string, slot: string, extra: Partial<BipartiteEdge> = {}): BipartiteEdge {
  const direction = source.startsWith('a-') ? 'artifact_to_step' : 'step_to_artifact';
  return { id, source, target, direction, slot, kind: 'data', ...extra };
}

function graph(nodes: GraphIR['nodes'], edges: BipartiteEdge[]): GraphIR {
  return { graphId: 'g', version: 1, nodes, edges, blackboardSchemaVersion: 1 };
}

describe('validateTypes element vs whole fan-out', () => {
  it('keeps the strict cardinality rule for a whole (omitted fanout) edge', () => {
    const g = graph(
      [
        artifact('a-in', IMG_LIST),
        step('s1', [port('in', { media: 'image', cardinality: 'single' })], [port('out', { media: 'image', cardinality: 'single' })]),
        artifact('a-out', { media: 'image', cardinality: 'single' }),
      ],
      [
        dataEdge('e-in', 'a-in', 's1', 'in'),
        dataEdge('e-out', 's1', 'a-out', 'out'),
      ],
    );
    const diagnostics = validateTypes(g).filter((d) => d.edgeId === 'e-in');
    expect(diagnostics.some((d) => d.state === 'incompatible' && d.layer === 'cardinality')).toBe(true);
  });

  it('compares the element type and accepts a list feeding a single port on an element edge', () => {
    const g = graph(
      [
        artifact('a-in', IMG_LIST),
        step('s1', [port('in', { media: 'image', cardinality: 'single' })], [port('out', { media: 'image', cardinality: 'single' })]),
        artifact('a-out', { media: 'image', cardinality: 'single' }),
      ],
      [
        dataEdge('e-in', 'a-in', 's1', 'in', { fanout: 'element' }),
        dataEdge('e-out', 's1', 'a-out', 'out'),
      ],
    );
    const diagnostics = validateTypes(g).filter((d) => d.edgeId === 'e-in');
    expect(diagnostics.some((d) => d.state === 'incompatible')).toBe(false);
  });

  it('reports an incompatible element media even when the list feeds a single port on an element edge', () => {
    const g = graph(
      [
        artifact('a-in', IMG_LIST),
        step('s1', [port('in', { media: 'markdown', cardinality: 'single' })], [port('out', { media: 'markdown', cardinality: 'single' })]),
        artifact('a-out', { media: 'markdown', cardinality: 'single' }),
      ],
      [
        dataEdge('e-in', 'a-in', 's1', 'in', { fanout: 'element' }),
        dataEdge('e-out', 's1', 'a-out', 'out'),
      ],
    );
    const diagnostics = validateTypes(g).filter((d) => d.edgeId === 'e-in');
    expect(diagnostics.some((d) => d.state === 'incompatible' && d.layer === 'media')).toBe(true);
  });

  it('derives the element type from the spec own media/fields when elementType is absent', () => {
    const g = graph(
      [
        artifact('a-in', { media: 'json', cardinality: 'list', requiredFields: { title: 'string' } }),
        step('s1', [port('in', { media: 'json', cardinality: 'single', requiredFields: { title: 'string' } })], [port('out', { media: 'json', cardinality: 'single' })]),
        artifact('a-out', { media: 'json', cardinality: 'single' }),
      ],
      [
        dataEdge('e-in', 'a-in', 's1', 'in', { fanout: 'element' }),
        dataEdge('e-out', 's1', 'a-out', 'out'),
      ],
    );
    const diagnostics = validateTypes(g).filter((d) => d.edgeId === 'e-in');
    expect(diagnostics).toEqual([]);
  });
});

describe('validateGraph element-fanout structure', () => {
  it('requires an element edge source to be a list', () => {
    const g = graph(
      [
        artifact('a-in', { media: 'image', cardinality: 'single' }),
        step('s1', [port('in', { media: 'image', cardinality: 'single' })], [port('out', { media: 'image', cardinality: 'single' })]),
        artifact('a-out', { media: 'image', cardinality: 'single' }),
      ],
      [
        dataEdge('e-in', 'a-in', 's1', 'in', { fanout: 'element' }),
        dataEdge('e-out', 's1', 'a-out', 'out'),
      ],
    );
    expect(validateGraph(g).map((issue) => issue.code)).toContain('element_fanout_requires_list_source');
  });

  it('flags element inputs from different source artifacts as mixed_lineage_element_inputs', () => {
    const g = graph(
      [
        artifact('a-in-1', IMG_LIST),
        artifact('a-in-2', IMG_LIST),
        step(
          's1',
          [port('left', { media: 'image', cardinality: 'single' }), port('right', { media: 'image', cardinality: 'single' })],
          [port('out', { media: 'image', cardinality: 'single' })],
        ),
        artifact('a-out', { media: 'image', cardinality: 'single' }),
      ],
      [
        dataEdge('e-left', 'a-in-1', 's1', 'left', { fanout: 'element' }),
        dataEdge('e-right', 'a-in-2', 's1', 'right', { fanout: 'element' }),
        dataEdge('e-out', 's1', 'a-out', 'out'),
      ],
    );
    expect(validateGraph(g).map((issue) => issue.code)).toContain('mixed_lineage_element_inputs');
  });

  it('does not flag two element slots fed from the same source artifact', () => {
    const g = graph(
      [
        artifact('a-in', IMG_LIST),
        step(
          's1',
          [port('left', { media: 'image', cardinality: 'single' }), port('right', { media: 'image', cardinality: 'single' })],
          [port('out', { media: 'image', cardinality: 'single' })],
        ),
        artifact('a-out', { media: 'image', cardinality: 'single' }),
      ],
      [
        dataEdge('e-left', 'a-in', 's1', 'left', { fanout: 'element' }),
        dataEdge('e-right', 'a-in', 's1', 'right', { fanout: 'element' }),
        dataEdge('e-out', 's1', 'a-out', 'out'),
      ],
    );
    expect(validateGraph(g).map((issue) => issue.code)).not.toContain('mixed_lineage_element_inputs');
  });
});

describe('item-dimension contract types', () => {
  it('carries structured items on an artifact envelope and an output manifest', () => {
    const envelope: ArtifactEnvelope = {
      artifactId: 'a',
      runId: 'r',
      nodeId: 'n',
      attempt: 0,
      inputHash: 'h',
      type: 'json',
      summary: 's',
      storageUri: 'u',
      sizeBytes: 1,
      items: [{ elementId: 'e1', title: '标题', thumbnail: 'thumb', payloadRef: 'p', inline: { x: 1 } }],
    };
    expect(envelope.items?.[0]?.elementId).toBe('e1');

    const manifest: OutputManifest = {
      schemaVersion: 1,
      summary: 's',
      artifacts: [],
      items: [{ elementId: 'e1' }, { elementId: 'e2' }],
      metrics: {
        promptTokens: 0,
        completionTokens: 0,
        sandboxSeconds: 0,
        modelCalls: 0,
        stepsUsed: 1,
        durationMs: 1,
      },
    };
    expect(manifest.items?.map((item) => item.elementId)).toEqual(['e1', 'e2']);
  });

  it('accepts every partial-failure policy on a step', () => {
    const policies: PartialFailurePolicy[] = ['skip_failed', 'keep_null', 'pause_for_retry'];
    const s = step('s1', [], [port('out', { media: 'json', cardinality: 'single' })]);
    expect({ ...s, partialFailurePolicy: policies[0] }.partialFailurePolicy).toBe('skip_failed');
    expect(policies).toHaveLength(3);
  });
});
