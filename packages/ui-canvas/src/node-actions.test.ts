import { describe, expect, it } from 'vitest';
import type { ArtifactNode, StepNode } from '@secondloop/core';
import {
  buildApprovalToggleMutations,
  buildCopyMutations,
  buildDeleteMutations,
  buildDisconnectMutations,
  buildRenameMutations,
} from './node-actions.js';

function step(overrides: Partial<StepNode> = {}): StepNode {
  return {
    id: 'write',
    nodeType: 'step',
    label: '写文案',
    kind: 'skill',
    executionTier: 'agentic',
    skillRef: { skillId: 'xhs-note-writer', skillVersion: '1.2.0' },
    inputs: [{ slot: 'upstream', label: '上游', required: true, dataType: { media: 'markdown', cardinality: 'single' } }],
    outputs: [{ slot: 'card', label: '成图', required: true, dataType: { media: 'image', cardinality: 'single' } }],
    config: { tone: 'warm' },
    budget: { maxSteps: 15, maxTokens: 8192, timeoutSec: 600 },
    ...overrides,
  };
}

function artifact(overrides: Partial<ArtifactNode> = {}): ArtifactNode {
  return {
    id: 'cover',
    nodeType: 'artifact',
    label: '封面图',
    dataType: { media: 'image', cardinality: 'single' },
    ...overrides,
  };
}

describe('buildRenameMutations', () => {
  it('patches a step label with updateStep', () => {
    expect(buildRenameMutations(step(), '新名字')).toEqual([
      { kind: 'updateStep', nodeId: 'write', patch: { label: '新名字' } },
    ]);
  });

  it('re-emits the artifact type with the new label', () => {
    expect(buildRenameMutations(artifact(), '新封面')).toEqual([
      {
        kind: 'updateArtifactType',
        nodeId: 'cover',
        dataType: { media: 'image', cardinality: 'single' },
        label: '新封面',
      },
    ]);
  });
});

describe('buildCopyMutations', () => {
  it('copies a step under a new id, cloning its execution definition only', () => {
    const mutations = buildCopyMutations(step(), 'write-copy');
    expect(mutations).toHaveLength(1);
    const [mutation] = mutations;
    expect(mutation?.kind).toBe('addStep');
    const node = mutation?.kind === 'addStep' ? mutation.node : undefined;
    expect(node).toMatchObject({
      id: 'write-copy',
      nodeType: 'step',
      label: '写文案 副本',
      kind: 'skill',
      executionTier: 'agentic',
      skillRef: { skillId: 'xhs-note-writer', skillVersion: '1.2.0' },
      config: { tone: 'warm' },
      budget: { maxSteps: 15, maxTokens: 8192, timeoutSec: 600 },
    });
    // Copy is a node add, not a node-plus-edge: no `connect` sneaks in.
    expect(mutations.every((entry) => entry.kind === 'addStep')).toBe(true);
    // The arrays/objects are cloned, so editing the copy cannot mutate the original.
    const copiedInputs = node === undefined ? [] : (node as StepNode).inputs;
    expect(copiedInputs).not.toBe(step().inputs);
  });

  it('copies an artifact without its entry value or approval/deliverable flags', () => {
    const original = artifact({
      requiresApproval: true,
      deliverable: true,
      sourceInput: { value: 'topic' },
    });
    const mutations = buildCopyMutations(original, 'cover-copy');
    expect(mutations).toEqual([
      {
        kind: 'addArtifact',
        node: {
          id: 'cover-copy',
          nodeType: 'artifact',
          label: '封面图 副本',
          dataType: { media: 'image', cardinality: 'single' },
        },
      },
    ]);
    const node = mutations[0]?.kind === 'addArtifact' ? mutations[0].node : undefined;
    expect(node?.nodeType === 'artifact' ? node.requiresApproval : undefined).toBeUndefined();
    expect(node?.nodeType === 'artifact' ? node.deliverable : undefined).toBeUndefined();
    expect(node?.nodeType === 'artifact' ? node.sourceInput : undefined).toBeUndefined();
  });
});

describe('buildDeleteMutations / buildDisconnectMutations', () => {
  it('builds a removeNode mutation', () => {
    expect(buildDeleteMutations('write')).toEqual([{ kind: 'removeNode', nodeId: 'write' }]);
  });

  it('builds a disconnect mutation', () => {
    expect(buildDisconnectMutations('e-a-b-upstream')).toEqual([
      { kind: 'disconnect', edgeId: 'e-a-b-upstream' },
    ]);
  });
});

describe('buildApprovalToggleMutations', () => {
  it('toggles requiresApproval while carrying the existing deliverable value', () => {
    const node = artifact({ requiresApproval: false, deliverable: true });
    expect(buildApprovalToggleMutations(node, 'requiresApproval', true)).toEqual([
      { kind: 'setApproval', nodeId: 'cover', requiresApproval: true, deliverable: true },
    ]);
  });

  it('toggles deliverable while carrying the existing requiresApproval value', () => {
    const node = artifact({ requiresApproval: true, deliverable: false });
    expect(buildApprovalToggleMutations(node, 'deliverable', true)).toEqual([
      { kind: 'setApproval', nodeId: 'cover', requiresApproval: true, deliverable: true },
    ]);
  });

  it('defaults the untouched flag to false when the artifact never set it', () => {
    const node = artifact();
    expect(buildApprovalToggleMutations(node, 'requiresApproval', true)).toEqual([
      { kind: 'setApproval', nodeId: 'cover', requiresApproval: true, deliverable: false },
    ]);
  });
});
