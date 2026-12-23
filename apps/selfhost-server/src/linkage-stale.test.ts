import { describe, expect, it } from 'vitest';
import type { ArtifactNode, GraphIR, StepNode } from '@secondloop/core';
import {
  computeArtifactDefinitionStale,
  computeDefinitionStale,
  definitionStaleArtifactIds,
} from './linkage-stale.js';

const step = (id: string, objective: string): StepNode => ({
  id,
  nodeType: 'step',
  label: id,
  kind: 'light',
  executionTier: 'fast',
  lightSpec: { mode: 'inline_prompt', prompt: objective },
  inputs: [{ slot: 'in', label: 'In', required: true, dataType: { media: 'markdown', cardinality: 'single' } }],
  outputs: [{ slot: 'out', label: 'Out', required: true, dataType: { media: 'markdown', cardinality: 'single' } }],
  config: {},
});

const artifact = (id: string): ArtifactNode => ({
  id,
  nodeType: 'artifact',
  label: id,
  dataType: { media: 'markdown', cardinality: 'single' },
});

/** entry→s1→a1→s2→a2 plus a disconnected side branch s3→a3. */
function graph(s1Objective: string): GraphIR {
  return {
    graphId: 'g',
    version: 1,
    blackboardSchemaVersion: 1,
    nodes: [
      { id: 'entry', nodeType: 'artifact', label: 'entry', dataType: { media: 'markdown', cardinality: 'single' }, sourceInput: { value: 'x' } },
      step('s1', s1Objective),
      artifact('a1'),
      step('s2', 'step two'),
      artifact('a2'),
      { id: 'side_entry', nodeType: 'artifact', label: 'side entry', dataType: { media: 'markdown', cardinality: 'single' }, sourceInput: { value: 'y' } },
      step('s3', 'side step'),
      artifact('a3'),
    ],
    edges: [
      { id: 'e1', source: 'entry', target: 's1', direction: 'artifact_to_step', slot: 'in', kind: 'data' },
      { id: 'e2', source: 's1', target: 'a1', direction: 'step_to_artifact', slot: 'out', kind: 'data' },
      { id: 'e3', source: 'a1', target: 's2', direction: 'artifact_to_step', slot: 'in', kind: 'data' },
      { id: 'e4', source: 's2', target: 'a2', direction: 'step_to_artifact', slot: 'out', kind: 'data' },
      { id: 'e5', source: 'side_entry', target: 's3', direction: 'artifact_to_step', slot: 'in', kind: 'data' },
      { id: 'e6', source: 's3', target: 'a3', direction: 'step_to_artifact', slot: 'out', kind: 'data' },
    ],
  };
}

describe('computeDefinitionStale', () => {
  it('marks only the changed step; unrelated steps stay false', () => {
    const stale = computeDefinitionStale(graph('step one v1'), graph('step one v2'));
    expect(stale).toEqual({ s1: true, s2: false, s3: false });
  });

  it('marks nothing when the definitions are identical', () => {
    const stale = computeDefinitionStale(graph('same'), graph('same'));
    expect(Object.values(stale).every((value) => value === false)).toBe(true);
  });
});

describe('definitionStaleArtifactIds', () => {
  it('marks artifacts downstream of the changed step and leaves the unrelated branch alone', () => {
    const snapshot = graph('v1');
    const staleSteps = computeDefinitionStale(snapshot, graph('v2'));
    const staleArtifacts = definitionStaleArtifactIds(snapshot, staleSteps);
    // s1 changed -> a1 and a2 (its whole downstream chain) are stale; a3 is a separate branch.
    expect([...staleArtifacts].sort()).toEqual(['a1', 'a2']);
  });

  it('convenience: derives the same set straight from snapshot vs draft', () => {
    const stale = computeArtifactDefinitionStale(graph('v1'), graph('v2'));
    expect([...stale].sort()).toEqual(['a1', 'a2']);
  });
});

describe('definitionStaleArtifactIds ignores loop back-edges (Issue #83 P1-2)', () => {
  // s1 -> a1 -> s2 -> a2, plus a quality loop `s2 --loop--> a1` that points back upstream.
  function loopGraph(s2Objective: string): GraphIR {
    const g = graph('step one');
    const s2 = g.nodes.find((node) => node.id === 's2') as StepNode;
    return {
      ...g,
      nodes: g.nodes.map((node) => (node.id === 's2' ? { ...s2, lightSpec: { mode: 'inline_prompt', prompt: s2Objective } } : node)),
      edges: [
        ...g.edges,
        { id: 'loop', source: 's2', target: 'a1', direction: 'step_to_artifact', slot: 'out', kind: 'loop' },
      ],
    };
  }

  it('marks only data-downstream artifacts, never the upstream artifact reached by a loop edge', () => {
    const snapshot = loopGraph('qa v1');
    const staleSteps = computeDefinitionStale(snapshot, loopGraph('qa v2'));
    expect(staleSteps['s2']).toBe(true);
    const staleArtifacts = definitionStaleArtifactIds(snapshot, staleSteps);
    // a2 is downstream of s2 over a data edge; a1 is only reachable via the loop back-edge.
    expect([...staleArtifacts].sort()).toEqual(['a2']);
  });
});
