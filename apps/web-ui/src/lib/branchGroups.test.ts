import { describe, expect, it } from 'vitest';
import type { ArtifactNode, BipartiteEdge, GraphNode, StepNode } from '@secondloop/core';
import {
  branchCandidateCount,
  groupForArtifact,
  groupImageCandidates,
} from './branchGroups.js';

function imageNode(id: string): ArtifactNode {
  return { id, nodeType: 'artifact', label: id, dataType: { media: 'image', cardinality: 'single' } };
}

function textNode(id: string): ArtifactNode {
  return { id, nodeType: 'artifact', label: id, dataType: { media: 'markdown', cardinality: 'single' } };
}

function stepNode(id: string): StepNode {
  return {
    id,
    nodeType: 'step',
    label: id,
    kind: 'skill',
    executionTier: 'fast',
    inputs: [],
    outputs: [],
    config: {},
    budget: { maxSteps: 1, maxTokens: 1, timeoutSec: 1 },
  };
}

function produces(edgeId: string, source: string, target: string): BipartiteEdge {
  return { id: edgeId, source, target, direction: 'step_to_artifact', slot: 'card', kind: 'data' };
}

describe('groupImageCandidates', () => {
  it('gathers several image siblings of one step into a single group', () => {
    const nodes: GraphNode[] = [stepNode('s1'), imageNode('a1'), imageNode('a2'), imageNode('a3')];
    const edges = [produces('e1', 's1', 'a1'), produces('e2', 's1', 'a2'), produces('e3', 's1', 'a3')];

    const groups = groupImageCandidates(nodes, edges);

    expect(groups).toHaveLength(1);
    expect(groups[0]?.producerStepId).toBe('s1');
    expect(groups[0]?.nodeIds).toEqual(['a1', 'a2', 'a3']);
    expect(branchCandidateCount(groups, 'a2')).toBe(3);
  });

  it('keeps a lone image as a one-member group, so the caller can decide it needs no button', () => {
    const nodes: GraphNode[] = [stepNode('s1'), imageNode('only')];
    const edges = [produces('e1', 's1', 'only')];

    const groups = groupImageCandidates(nodes, edges);

    expect(groups).toHaveLength(1);
    expect(groups[0]?.nodeIds).toEqual(['only']);
    // N === 1: the comparison button must not appear.
    expect(branchCandidateCount(groups, 'only')).toBe(1);
    expect(branchCandidateCount(groups, 'only') > 1).toBe(false);
  });

  it('never merges candidates across different producers', () => {
    const nodes: GraphNode[] = [stepNode('s1'), stepNode('s2'), imageNode('a1'), imageNode('a2')];
    const edges = [produces('e1', 's1', 'a1'), produces('e2', 's2', 'a2')];

    const groups = groupImageCandidates(nodes, edges);

    expect(groups).toHaveLength(2);
    expect(groups.map((group) => group.producerStepId)).toEqual(['s1', 's2']);
    expect(groupForArtifact(groups, 'a1')?.nodeIds).toEqual(['a1']);
    expect(groupForArtifact(groups, 'a2')?.nodeIds).toEqual(['a2']);
  });

  it('leaves non-image artifacts out of every group', () => {
    const nodes: GraphNode[] = [stepNode('s1'), imageNode('a1'), textNode('t1')];
    const edges = [produces('e1', 's1', 'a1'), produces('e2', 's1', 't1')];

    const groups = groupImageCandidates(nodes, edges);

    expect(groups).toHaveLength(1);
    expect(groups[0]?.nodeIds).toEqual(['a1']);
    expect(groupForArtifact(groups, 't1')).toBeUndefined();
  });

  it('drops an image with no producer edge — there is nothing to compare it with', () => {
    const nodes: GraphNode[] = [imageNode('loose')];
    expect(groupImageCandidates(nodes, [])).toEqual([]);
  });

  it('folds a checkpoint candidate list into its owner producer group', () => {
    // The owner is an image the step produced; the branch candidates are its alternatives,
    // which the saved graph does not yet link as siblings.
    const nodes: GraphNode[] = [stepNode('s1'), imageNode('owner'), imageNode('opt-a'), imageNode('opt-b')];
    const edges = [produces('e1', 's1', 'owner')];

    const groups = groupImageCandidates(nodes, edges, { owner: ['opt-a', 'opt-b'] });

    expect(groups).toHaveLength(1);
    expect(groups[0]?.nodeIds).toEqual(['owner', 'opt-a', 'opt-b']);
    expect(branchCandidateCount(groups, 'opt-b')).toBe(3);
  });

  it('does not double-count a candidate that is already a sibling', () => {
    const nodes: GraphNode[] = [stepNode('s1'), imageNode('a1'), imageNode('a2')];
    const edges = [produces('e1', 's1', 'a1'), produces('e2', 's1', 'a2')];

    const groups = groupImageCandidates(nodes, edges, { a1: ['a2'] });

    expect(groups[0]?.nodeIds).toEqual(['a1', 'a2']);
  });
});
