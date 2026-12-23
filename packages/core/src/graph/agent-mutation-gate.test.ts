import { describe, expect, it } from 'vitest';
import type { GraphIR, StepNode } from '../contracts/index.js';
import { assertNoRemoveReaddSameNode, dropArtifactOnlyMutationsOnSteps } from './agent-mutation-gate.js';

const MD = { media: 'markdown', cardinality: 'single' } as const;

function step(id: string): StepNode {
  return {
    id,
    nodeType: 'step',
    label: '步骤',
    kind: 'light',
    executionTier: 'fast',
    lightSpec: { mode: 'inline_prompt', prompt: '做点什么' },
    inputs: [{ slot: 'in', label: 'In', required: true, dataType: MD }],
    outputs: [{ slot: 'out', label: 'Out', required: true, dataType: MD }],
    config: {},
  };
}

function graph(): GraphIR {
  return {
    graphId: 'g-1',
    version: 1,
    blackboardSchemaVersion: 1,
    nodes: [
      { id: 'brief', nodeType: 'artifact', label: '简报', dataType: MD },
      step('step-1'),
    ],
    edges: [
      { id: 'e-in', source: 'brief', target: 'step-1', direction: 'artifact_to_step', slot: 'in', kind: 'data' },
    ],
  };
}

describe('assertNoRemoveReaddSameNode (P0-1)', () => {
  it('rejects a batch that removes and re-adds the same node id', () => {
    expect(() =>
      assertNoRemoveReaddSameNode([
        { kind: 'removeNode', nodeId: 'step-1' },
        { kind: 'addStep', node: step('step-1') },
      ]),
    ).toThrow(/删除并重建|同一节点/u);
  });

  it('allows removing one node and adding a different one', () => {
    expect(() =>
      assertNoRemoveReaddSameNode([
        { kind: 'removeNode', nodeId: 'old-step' },
        { kind: 'addStep', node: step('new-step') },
      ]),
    ).not.toThrow();
  });

  it('is a no-op for batches without a removeNode', () => {
    expect(() =>
      assertNoRemoveReaddSameNode([{ kind: 'updateStep', nodeId: 'step-1', patch: { label: 'x' } }]),
    ).not.toThrow();
  });
});

describe('dropArtifactOnlyMutationsOnSteps (P1-5)', () => {
  it('drops setApproval / setSourceInput that target a step node', () => {
    const kept = dropArtifactOnlyMutationsOnSteps(graph(), [
      { kind: 'setApproval', nodeId: 'step-1', requiresApproval: true, deliverable: false },
      { kind: 'setSourceInput', nodeId: 'step-1', value: 'x' },
      { kind: 'updateStep', nodeId: 'step-1', patch: { label: 'y' } },
    ]);
    expect(kept.map((mutation) => mutation.kind)).toEqual(['updateStep']);
  });

  it('keeps setApproval on an artifact target', () => {
    const kept = dropArtifactOnlyMutationsOnSteps(graph(), [
      { kind: 'setApproval', nodeId: 'brief', requiresApproval: true, deliverable: false },
    ]);
    expect(kept).toHaveLength(1);
  });

  it('keeps a target that does not exist yet (may be added in the same batch)', () => {
    const kept = dropArtifactOnlyMutationsOnSteps(graph(), [
      { kind: 'setApproval', nodeId: 'future-artifact', requiresApproval: true, deliverable: false },
    ]);
    expect(kept).toHaveLength(1);
  });
});
