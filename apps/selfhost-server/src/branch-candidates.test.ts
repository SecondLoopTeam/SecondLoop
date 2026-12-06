import { describe, expect, it } from 'vitest';
import type { GraphIR } from '@secondloop/core';
import { branchCandidatesOf } from './routes.js';

/**
 * The picker's list of candidates.
 *
 * A `branch` edge leaves the *step* that filled the checkpoint artifact, not the artifact:
 * the bipartite graph forbids artifact-to-artifact edges. Deriving the list from the
 * artifact's own outgoing edges always produced `[]`, so a checkpoint that declared two
 * candidates showed an empty picker.
 */
function graph(): GraphIR {
  const img = { media: 'image', cardinality: 'single' } as const;
  return {
    graphId: 'g',
    version: 1,
    blackboardSchemaVersion: 1,
    nodes: [
      { id: 'pick', nodeType: 'step', label: 'Pick', kind: 'light', executionTier: 'fast',
        lightSpec: { mode: 'builtin_transform', transformOp: 'merge_inputs' },
        inputs: [], outputs: [], config: {}, budget: { maxSteps: 15, maxTokens: 1, timeoutSec: 60 } },
      { id: 'sel', nodeType: 'artifact', label: 'Sel', dataType: img },
      { id: 'a', nodeType: 'artifact', label: 'A', dataType: img },
      { id: 'b', nodeType: 'artifact', label: 'B', dataType: img },
    ],
    edges: [
      { id: 'e1', source: 'pick', target: 'sel', direction: 'step_to_artifact', slot: 'choice', kind: 'data' },
      { id: 'e2', source: 'pick', target: 'a', direction: 'step_to_artifact', slot: 'choice', kind: 'branch' },
      { id: 'e3', source: 'pick', target: 'b', direction: 'step_to_artifact', slot: 'choice', kind: 'branch' },
    ],
  };
}

describe('branchCandidatesOf', () => {
  it('names the candidates hanging off the step that filled the checkpoint', () => {
    expect(branchCandidatesOf(graph(), 'sel')).toEqual(['a', 'b']);
  });

  it('offers nothing for a checkpoint whose producer declares no branch', () => {
    // A plain approval checkpoint is not a branch: the operator says yes or no to one
    // artifact and there is nothing to choose between. `mk` has a single data edge and no
    // branch edges, which is the shape every non-branch checkpoint has.
    const plain = graph();
    plain.edges.push({
      id: 'e4', source: 'mk', target: 'plain', direction: 'step_to_artifact', slot: 'cover', kind: 'data',
    });
    plain.nodes.push({ id: 'mk', nodeType: 'step', label: 'Mk', kind: 'light', executionTier: 'fast',
      lightSpec: { mode: 'builtin_transform', transformOp: 'merge_inputs' },
      inputs: [], outputs: [], config: {}, budget: { maxSteps: 15, maxTokens: 1, timeoutSec: 60 } });
    plain.nodes.push({ id: 'plain', nodeType: 'artifact', label: 'Plain',
      dataType: { media: 'image', cardinality: 'single' } });
    expect(branchCandidatesOf(plain, 'plain')).toEqual([]);
  });
});
