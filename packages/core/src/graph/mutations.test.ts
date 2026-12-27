import { describe, expect, it } from 'vitest';
import type {
  ArtifactNode,
  BipartiteEdge,
  DataTypeSpec,
  GraphIR,
  GraphNode,
  GraphMutation,
  PortSpec,
  StepNode,
} from '../index.js';
import { computeInputHash, stepSourceIdentity } from './input-hash.js';
import {
  MutationError,
  applyMutations,
  applyMutationsLenient,
  isEmptyDiff,
  newArtifactNode,
  newLightStep,
  newStepNode,
} from './mutations.js';
import { projectStepFieldDiff } from './step-field-diff.js';
import { validateGraph, validateTypes } from './topology.js';

/**
 * The mutation primitives, and the two invariants that make them safe to expose to both
 * the canvas and an agent: a batch validates only at its end, and applying it never
 * mutates the graph it was given.
 *
 * The `updateArtifactType` case is the "never silently rewrite a neighbour" criterion: a
 * type change must turn existing connections red rather than quietly adapting the steps
 * that read them.
 */

const MD: DataTypeSpec = { media: 'markdown', cardinality: 'single' };

function port(slot: string, dataType: DataTypeSpec = MD): PortSpec {
  return { slot, label: slot, required: true, dataType };
}

function into(id: string, artifactId: string, stepId: string, slot: string): BipartiteEdge {
  return { id, source: artifactId, target: stepId, direction: 'artifact_to_step', slot, kind: 'data' };
}

function produced(id: string, stepId: string, artifactId: string, slot: string): BipartiteEdge {
  return { id, source: stepId, target: artifactId, direction: 'step_to_artifact', slot, kind: 'data' };
}

/** topic -> draft -> final: the smallest graph with a step, a produced artifact and a sink. */
function pipelineGraph(): GraphIR {
  return {
    graphId: 'graph-mutations',
    version: 3,
    nodes: [
      { id: 'a-topic', nodeType: 'artifact', label: 'Topic', dataType: { ...MD } },
      newStepNode({
        id: 's-draft',
        label: 'Draft',
        skillId: 'draft-writer',
        inputs: [port('topic')],
        outputs: [port('draft')],
        config: { tone: 'warm' },
      }),
      { id: 'a-draft', nodeType: 'artifact', label: 'Draft', dataType: { ...MD } },
      newStepNode({
        id: 's-final',
        label: 'Final',
        skillId: 'polish',
        inputs: [port('draft')],
        outputs: [port('final')],
      }),
      { id: 'a-final', nodeType: 'artifact', label: 'Final', dataType: { ...MD } },
    ],
    edges: [
      into('e-topic', 'a-topic', 's-draft', 'topic'),
      produced('e-draft', 's-draft', 'a-draft', 'draft'),
      into('e-final-in', 'a-draft', 's-final', 'draft'),
      produced('e-final', 's-final', 'a-final', 'final'),
    ],
    blackboardSchemaVersion: 1,
  };
}

function nodeOf<T extends GraphNode>(graph: GraphIR, nodeId: string): T {
  const node = graph.nodes.find((candidate) => candidate.id === nodeId);
  if (node === undefined) throw new Error(`missing node ${nodeId}`);
  return node as T;
}

function identityOf(node: StepNode): string {
  return computeInputHash({
    upstreamArtifactHashes: ['upstream-hash'],
    sourceIdentity: stepSourceIdentity(node),
    nodeConfig: {},
    blackboardContentHash: 'blackboard',
    humanRevisionInstructions: [],
    loopIteration: 0,
  });
}

describe('addArtifact and addStep', () => {
  it('adds both node kinds and reports them in the diff', () => {
    const applied = applyMutations(pipelineGraph(), [
      {
        kind: 'addArtifact',
        node: newArtifactNode({ id: 'a-notes', label: 'Notes', media: 'text' }),
      },
      {
        kind: 'addStep',
        node: newStepNode({
          id: 's-notes',
          label: 'Notes',
          skillId: 'notes-writer',
          inputs: [port('draft')],
          outputs: [port('notes')],
        }),
      },
    ]);

    expect(applied.graph.nodes.map((node) => node.id)).toContain('a-notes');
    expect(applied.graph.nodes.map((node) => node.id)).toContain('s-notes');
    expect(applied.diff.addedNodes.map((node) => node.id)).toEqual(['a-notes', 's-notes']);
    expect(applied.graph.version).toBe(5);
  });

  it('refuses a node id that already exists', () => {
    expect(() =>
      applyMutations(pipelineGraph(), [
        { kind: 'addArtifact', node: newArtifactNode({ id: 'a-topic', label: 'Dup', media: 'text' }) },
      ]),
    ).toThrow(MutationError);
  });

  it('refuses a mutation whose node kind does not match its primitive', () => {
    // Deliberately mistyped: the point of the test is that the runtime rejects an artifact
    // handed to `addStep`, so the cast is the fixture, not a workaround.
    const artifact = newArtifactNode({ id: 'a-x', label: 'X', media: 'text' });
    expect(() =>
      applyMutations(pipelineGraph(), [
        { kind: 'addStep', node: artifact as unknown as StepNode },
      ]),
    ).toThrow(MutationError);
  });
});

describe('removeNode', () => {
  it('drops every edge that touched the node and leaves a graph that still validates', () => {
    const applied = applyMutations(pipelineGraph(), [{ kind: 'removeNode', nodeId: 's-draft' }]);

    expect(applied.graph.nodes.map((node) => node.id)).not.toContain('s-draft');
    const touching = applied.graph.edges.filter(
      (edge) => edge.source === 's-draft' || edge.target === 's-draft',
    );
    expect(touching).toEqual([]);
    // Removing the *step* leaves its produced artifact behind: the artifact is its own
    // node, and deleting data is a separate decision from deleting the work that made it.
    expect(applied.graph.edges.map((edge) => edge.id)).toEqual(['e-final-in', 'e-final']);
    expect(validateGraph(applied.graph)).toEqual([]);
    expect(applied.diff.removedNodeIds).toEqual(['s-draft']);
  });

  it('refuses an unknown node', () => {
    expect(() =>
      applyMutations(pipelineGraph(), [{ kind: 'removeNode', nodeId: 'ghost' }]),
    ).toThrow(MutationError);
  });
});

describe('updateArtifactType', () => {
  it('turns a green connection red without rewriting the neighbour step', () => {
    const before = pipelineGraph();
    expect(validateTypes(before)).toEqual([]);
    const stepBefore = nodeOf<StepNode>(before, 's-draft');

    const applied = applyMutations(before, [
      {
        kind: 'updateArtifactType',
        nodeId: 'a-topic',
        dataType: { media: 'image', cardinality: 'single' },
      },
    ]);

    const diagnostics = validateTypes(applied.graph);
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]?.edgeId).toBe('e-topic');
    expect(diagnostics[0]?.state).toBe('incompatible');
    expect(diagnostics[0]?.layer).toBe('media');

    // The consumer still declares what it declared: a type change reports the conflict
    // instead of silently adapting the step that reads it.
    expect(nodeOf<StepNode>(applied.graph, 's-draft')).toEqual(stepBefore);
    expect(nodeOf<ArtifactNode>(applied.graph, 'a-topic').dataType.media).toBe('image');
  });

  it('refuses to retype a step', () => {
    expect(() =>
      applyMutations(pipelineGraph(), [
        { kind: 'updateArtifactType', nodeId: 's-draft', dataType: { ...MD } },
      ]),
    ).toThrow(MutationError);
  });
});

describe('updateStep', () => {
  it('applies an optional executionTier patch while staying compatible with older patches', () => {
    const graph = pipelineGraph();
    const result = applyMutations(graph, [
      {
        kind: 'updateStep',
        nodeId: 's-draft',
        patch: { executionTier: 'fast' },
      },
    ]);
    expect(nodeOf<StepNode>(result.graph, 's-draft').executionTier).toBe('fast');
  });

  it('patches config and label in place', () => {
    const applied = applyMutations(pipelineGraph(), [
      { kind: 'updateStep', nodeId: 's-draft', patch: { label: 'Redraft', config: { tone: 'cool' } } },
    ]);

    const node = nodeOf<StepNode>(applied.graph, 's-draft');
    expect(node.label).toBe('Redraft');
    expect(node.config).toEqual({ tone: 'cool' });
    expect(applied.diff.modifiedNodes).toHaveLength(1);
    expect(applied.diff.modifiedNodes[0]?.nodeId).toBe('s-draft');
  });

  it('converts a skill step into a light step and drops the skill binding', () => {
    const applied = applyMutations(pipelineGraph(), [
      { kind: 'updateStep', nodeId: 's-draft', patch: { lightPrompt: 'summarise the topic' } },
    ]);

    const node = nodeOf<StepNode>(applied.graph, 's-draft');
    expect(node.kind).toBe('light');
    expect(node.executionTier).toBe('fast');
    expect(node.lightSpec).toEqual({ mode: 'inline_prompt', prompt: 'summarise the topic' });
    expect(node.skillRef).toBeUndefined();
    expect(validateGraph(applied.graph)).toEqual([]);
  });

  it('refuses to patch an artifact as if it were a step', () => {
    expect(() =>
      applyMutations(pipelineGraph(), [
        { kind: 'updateStep', nodeId: 'a-topic', patch: { label: 'nope' } },
      ]),
    ).toThrow(MutationError);
  });
});

describe('forkSkillVariant', () => {
  it('creates a stable variant id and folds the body and ports into the source identity', () => {
    const forked = applyMutations(pipelineGraph(), [
      { kind: 'forkSkillVariant', nodeId: 's-draft', skillMarkdown: '# Draft v1' },
    ]);

    const node = nodeOf<StepNode>(forked.graph, 's-draft');
    expect(node.skillRef?.variant?.variantId).toBe('s-draft-variant');
    expect(node.skillRef?.variant?.baseSkillId).toBe('draft-writer');
    expect(forked.diff.variants).toEqual([
      { nodeId: 's-draft', variantId: 's-draft-variant', baseSkillId: 'draft-writer' },
    ]);

    const identity = (markdown: string): string => {
      const applied = applyMutations(pipelineGraph(), [
        { kind: 'forkSkillVariant', nodeId: 's-draft', skillMarkdown: markdown },
      ]);
      return identityOf(nodeOf<StepNode>(applied.graph, 's-draft'));
    };

    // Same node, same variant id — the body is what separates the two caches.
    expect(identity('# Draft v1')).not.toBe(identity('# Draft v2'));
    expect(identity('# Draft v1')).toBe(identity('# Draft v1'));
    // The variant identity is not the public skill's identity.
    expect(identity('# Draft v1')).not.toBe(identityOf(nodeOf<StepNode>(pipelineGraph(), 's-draft')));
  });

  it('folds the port contract into the identity too', () => {
    const narrow = applyMutations(pipelineGraph(), [
      {
        kind: 'forkSkillVariant',
        nodeId: 's-draft',
        skillMarkdown: '# Draft v1',
        outputs: [port('draft')],
      },
    ]);
    const wide = applyMutations(pipelineGraph(), [
      {
        kind: 'forkSkillVariant',
        nodeId: 's-draft',
        skillMarkdown: '# Draft v1',
        outputs: [port('draft'), port('notes')],
      },
    ]);

    expect(identityOf(nodeOf<StepNode>(narrow.graph, 's-draft'))).not.toBe(
      identityOf(nodeOf<StepNode>(wide.graph, 's-draft')),
    );
    // The variant's ports become the node's ports, so the graph and the hash agree.
    expect(nodeOf<StepNode>(wide.graph, 's-draft').outputs.map((entry) => entry.slot)).toEqual([
      'draft',
      'notes',
    ]);
  });

  it('refuses to fork a step that has no public skill', () => {
    const light = applyMutations(pipelineGraph(), [
      { kind: 'updateStep', nodeId: 's-draft', patch: { lightPrompt: 'inline' } },
    ]);
    expect(() =>
      applyMutations(light.graph, [
        { kind: 'forkSkillVariant', nodeId: 's-draft', skillMarkdown: '# nope' },
      ]),
    ).toThrow(MutationError);
  });
});

describe('promoteVariantToSkill and exportLightToSkill', () => {
  it('promotes a forked variant back onto a public skill and reports the package', () => {
    const forked = applyMutations(pipelineGraph(), [
      { kind: 'forkSkillVariant', nodeId: 's-draft', skillMarkdown: '# Draft v1' },
    ]);

    const promoted = applyMutations(forked.graph, [
      { kind: 'promoteVariantToSkill', nodeId: 's-draft', targetSkillId: 'draft-writer-pro' },
    ]);

    const node = nodeOf<StepNode>(promoted.graph, 's-draft');
    expect(node.kind).toBe('skill');
    expect(node.skillRef).toEqual({ skillId: 'draft-writer-pro', skillVersion: '1.0.0' });
    expect(node.skillRef?.variant).toBeUndefined();
    expect(promoted.diff.promotedSkillIds).toEqual(['draft-writer-pro']);
  });

  it('exports a light step as a skill and drops its inline spec', () => {
    const light = applyMutations(pipelineGraph(), [
      { kind: 'updateStep', nodeId: 's-draft', patch: { lightPrompt: 'inline' } },
    ]);

    const exported = applyMutations(light.graph, [
      { kind: 'exportLightToSkill', nodeId: 's-draft', targetSkillId: 'draft-writer-v2' },
    ]);

    const node = nodeOf<StepNode>(exported.graph, 's-draft');
    expect(node.kind).toBe('skill');
    expect(node.skillRef).toEqual({ skillId: 'draft-writer-v2', skillVersion: '1.0.0' });
    expect(node.lightSpec).toBeUndefined();
    expect(exported.diff.promotedSkillIds).toEqual(['draft-writer-v2']);
    expect(validateGraph(exported.graph)).toEqual([]);
  });
});

describe('connect and disconnect', () => {
  it('derives the edge direction from the endpoint kinds and defaults the kind to data', () => {
    // A fresh consumer of `a-draft`: wiring it back into `s-draft` would close a cycle,
    // which the structural validator rejects for good reason.
    const applied = applyMutations(pipelineGraph(), [
      {
        kind: 'addStep',
        node: newStepNode({
          id: 's-notes',
          label: 'Notes',
          skillId: 'notes',
          inputs: [port('draft')],
          outputs: [port('notes')],
        }),
      },
      {
        kind: 'connect',
        edge: { source: 'a-draft', target: 's-notes', slot: 'draft' },
      },
    ]);

    const edge = applied.graph.edges.find((candidate) => candidate.target === 's-notes');
    expect(edge?.direction).toBe('artifact_to_step');
    expect(edge?.kind).toBe('data');
    expect(edge?.id).toBe('e-a-draft-s-notes-draft');
    expect(applied.diff.addedEdges).toHaveLength(1);
  });

  it('rejects a step-to-step connection', () => {
    expect(() =>
      applyMutations(pipelineGraph(), [
        { kind: 'connect', edge: { source: 's-draft', target: 's-final', slot: 'final' } },
      ]),
    ).toThrow(MutationError);
  });

  it('rejects an artifact-to-artifact connection', () => {
    expect(() =>
      applyMutations(pipelineGraph(), [
        { kind: 'connect', edge: { source: 'a-topic', target: 'a-draft', slot: 'draft' } },
      ]),
    ).toThrow(MutationError);
  });

  it('rejects an edge that binds a slot the receiving step does not declare', () => {
    expect(() =>
      applyMutations(pipelineGraph(), [
        { kind: 'connect', edge: { source: 'a-draft', target: 's-final', slot: 'nope' } },
      ]),
    ).toThrow(MutationError);
  });

  it('removes an edge by id and reports it in the diff', () => {
    const applied = applyMutations(pipelineGraph(), [{ kind: 'disconnect', edgeId: 'e-final-in' }]);

    expect(applied.graph.edges.map((edge) => edge.id)).toEqual(['e-topic', 'e-draft', 'e-final']);
    expect(applied.diff.removedEdgeIds).toEqual(['e-final-in']);
    expect(validateGraph(applied.graph)).toEqual([]);
  });

  it('refuses to remove an edge that is not there', () => {
    expect(() =>
      applyMutations(pipelineGraph(), [{ kind: 'disconnect', edgeId: 'e-ghost' }]),
    ).toThrow(MutationError);
  });
});

describe('setApproval', () => {
  it('marks an artifact as a checkpoint and optionally a deliverable', () => {
    const applied = applyMutations(pipelineGraph(), [
      { kind: 'setApproval', nodeId: 'a-draft', requiresApproval: true, deliverable: true },
    ]);

    const node = nodeOf<ArtifactNode>(applied.graph, 'a-draft');
    expect(node.requiresApproval).toBe(true);
    expect(node.deliverable).toBe(true);
    expect(applied.diff.modifiedNodes.map((entry) => entry.nodeId)).toEqual(['a-draft']);
  });

  it('refuses to persist approval on a step', () => {
    expect(() =>
      applyMutations(pipelineGraph(), [
        { kind: 'setApproval', nodeId: 's-draft', requiresApproval: true },
      ]),
    ).toThrow(MutationError);
  });
});

describe('setBlackboard', () => {
  it('leaves the graph untouched and only flags the draft as changed', () => {
    const before = pipelineGraph();
    const applied = applyMutations(before, [
      { kind: 'setBlackboard', entries: { topic: 'new topic' } },
    ]);

    expect(applied.graph.nodes).toEqual(before.nodes);
    expect(applied.graph.edges).toEqual(before.edges);
    expect(applied.graph.version).toBe(before.version);
    expect(applied.diff.blackboardChanged).toBe(true);
    expect(isEmptyDiff(applied.diff)).toBe(false);
  });
});

describe('batch semantics', () => {
  it('lets a batch add a node and then wire it, even though the middle state is invalid', () => {
    // The step is dropped onto the canvas without ports and connected afterwards; only the
    // end state has to be well formed.
    const batch: GraphMutation[] = [
      { kind: 'addStep', node: newStepNode({ id: 's-notes', label: 'Notes', skillId: 'notes' }) },
      {
        kind: 'updateStep',
        nodeId: 's-notes',
        patch: { inputs: [port('draft')], outputs: [port('notes')] },
      },
      { kind: 'connect', edge: { source: 'a-draft', target: 's-notes', slot: 'draft' } },
      { kind: 'addArtifact', node: newArtifactNode({ id: 'a-notes', label: 'Notes', media: 'text' }) },
      { kind: 'connect', edge: { source: 's-notes', target: 'a-notes', slot: 'notes' } },
    ];

    const applied = applyMutations(pipelineGraph(), batch);
    expect(validateGraph(applied.graph)).toEqual([]);

    // The same first mutation on its own is rejected, which is what "validate at the end" means.
    expect(() => applyMutations(pipelineGraph(), [batch[0] as GraphMutation])).toThrow(
      MutationError,
    );
  });

  it('does not mutate the graph it was given', () => {
    const before = pipelineGraph();
    const snapshot = JSON.parse(JSON.stringify(before)) as GraphIR;

    applyMutations(before, [
      { kind: 'addArtifact', node: newArtifactNode({ id: 'a-x', label: 'X', media: 'text' }) },
      { kind: 'updateArtifactType', nodeId: 'a-topic', dataType: { media: 'image', cardinality: 'single' } },
      { kind: 'setBlackboard', entries: { topic: 'changed' } },
    ]);

    expect(before).toEqual(snapshot);
    expect(before.version).toBe(3);
  });

  it('lists a node added and then modified once, as added', () => {
    const applied = applyMutations(pipelineGraph(), [
      {
        kind: 'addStep',
        node: newStepNode({
          id: 's-notes',
          label: 'Notes',
          skillId: 'notes',
          inputs: [port('draft')],
          outputs: [port('notes')],
        }),
      },
      { kind: 'updateStep', nodeId: 's-notes', patch: { label: 'Notes v2' } },
      { kind: 'connect', edge: { source: 'a-draft', target: 's-notes', slot: 'draft' } },
    ]);

    expect(applied.diff.addedNodes.map((node) => node.id)).toEqual(['s-notes']);
    expect(applied.diff.addedNodes[0]?.label).toBe('Notes v2');
    expect(applied.diff.modifiedNodes).toEqual([]);
  });

  it('throws before returning when the end state is not well formed', () => {
    expect(() =>
      applyMutations(pipelineGraph(), [
        { kind: 'removeNode', nodeId: 'a-topic' },
        { kind: 'removeNode', nodeId: 'a-draft' },
        { kind: 'removeNode', nodeId: 'a-final' },
      ]),
    ).toThrow(MutationError);
  });

  it('can skip structural validation when the caller is mid-edit', () => {
    const applied = applyMutations(
      pipelineGraph(),
      [{ kind: 'addStep', node: newStepNode({ id: 's-bare', label: 'Bare', skillId: 'x' }) }],
      { validate: false },
    );

    expect(validateGraph(applied.graph).map((issue) => issue.code)).toContain('orphan_step');
  });
});

describe('node factories', () => {
  it('builds a light step with the fast tier and no skill reference', () => {
    const light = newLightStep({
      id: 's-extract',
      label: 'Extract',
      transformOp: 'extract_fields',
      transformConfig: { fields: ['coverPrompt'] },
      inputs: [port('source')],
      outputs: [port('fields')],
    });

    expect(light.kind).toBe('light');
    expect(light.executionTier).toBe('fast');
    expect(light.skillRef).toBeUndefined();
    expect(light.lightSpec).toEqual({
      mode: 'builtin_transform',
      transformOp: 'extract_fields',
      transformConfig: { fields: ['coverPrompt'] },
    });
  });

  it('defaults a new artifact to single cardinality', () => {
    expect(newArtifactNode({ id: 'a', label: 'A', media: 'image' }).dataType).toEqual({
      media: 'image',
      cardinality: 'single',
    });
  });
});

describe('unknown mutation kinds', () => {
  it('rejects an unknown kind with a mutation error instead of returning undefined', () => {
    // A caller can post any JSON. Before the `default` branch existed this fell through to
    // `undefined` and the first property read on it threw a TypeError, which the HTTP layer
    // reported as a 400 carrying "Cannot read properties of undefined (reading 'nodes')".
    expect(() =>
      applyMutations(pipelineGraph(), [
        { kind: 'updateArtifact', nodeId: 'a-topic' } as unknown as GraphMutation,
      ]),
    ).toThrow(/unknown mutation kind "updateArtifact"/);
  });
});

describe('step output contract', () => {
  it('flags a step that declares no output port', () => {
    // A step is a skill, and a skill must say what it produces. Without this check the node
    // validated clean, then could never fill an artifact — the graph had nothing to wire it
    // to and the run pruned it with no explanation.
    const graph = pipelineGraph();
    const step = nodeOf<StepNode>(graph, 's-final');
    step.outputs = [];

    expect(validateGraph(graph).map((issue) => issue.code)).toContain('step_without_output_contract');
  });

  it('accepts a step that declares an output port', () => {
    expect(validateGraph(pipelineGraph())).toEqual([]);
  });
});

/**
 * An entry's value is written through a mutation, and only an entry may have one.
 *
 * The entry card is where an operator types what they want produced; `sourceInput` is what
 * the trigger reads to materialise the entry artifact before the run function starts. With
 * no mutation able to write it, the entry stayed empty, every downstream step ran on
 * `{"error": "no topic"}`, and the canvas looked correctly wired the whole time.
 */
describe('setSourceInput', () => {
  function entryGraph(): GraphIR {
    return {
      graphId: 'graph-entry',
      version: 1,
      nodes: [{ id: 'a-topic', nodeType: 'artifact', label: 'Topic', dataType: { ...MD } }],
      edges: [],
      blackboardSchemaVersion: 1,
    };
  }

  it('stores the value on an entry artifact', () => {
    const graph = entryGraph();

    const { graph: next } = applyMutations(graph, [
      { kind: 'setSourceInput', nodeId: 'a-topic', value: '冷萃咖啡液的夏日通勤喝法' },
    ]);

    expect(nodeOf<ArtifactNode>(next, 'a-topic').sourceInput).toEqual({
      value: '冷萃咖啡液的夏日通勤喝法',
    });
    expect(next.version).toBeGreaterThan(graph.version);
  });

  it('refuses a step, where there is no input slot to fill', () => {
    const graph = pipelineGraph();

    expect(() =>
      applyMutations(graph, [{ kind: 'setSourceInput', nodeId: 's-draft', value: 'x' }]),
    ).toThrow(/is a step/);
  });

  /**
   * A mid-graph artifact's value comes from the step that fills it. Accepting a second
   * source of truth here would let the canvas show one thing while the run used another.
   */
  it('refuses an artifact that something already fills', () => {
    const graph = pipelineGraph();

    expect(() =>
      applyMutations(graph, [{ kind: 'setSourceInput', nodeId: 'a-draft', value: 'x' }]),
    ).toThrow(/is not an entry/);
  });
});

/**
 * An entry input is a *patch*: text and files are edited independently.
 *
 * Before this, `setSourceInput` rebuilt `sourceInput` from the mutation alone, so editing the
 * text silently dropped every attachment and updating a file wiped the text. These cases pin
 * the merge rules down: text and a multi-file list survive each other's edits.
 */
describe('setSourceInput multi-attachment merge', () => {
  function entryGraph(): GraphIR {
    return {
      graphId: 'graph-entry',
      version: 1,
      nodes: [{ id: 'a-topic', nodeType: 'artifact', label: 'Topic', dataType: { ...MD } }],
      edges: [],
      blackboardSchemaVersion: 1,
    };
  }

  const first = { id: 'att-1', assetUri: 'sl://local/uploads/one.png', name: 'one.png', mimeType: 'image/png', sizeBytes: 100 };
  const second = { id: 'att-2', assetUri: 'sl://local/uploads/two.pdf', name: 'two.pdf', mimeType: 'application/pdf', sizeBytes: 200 };

  it('keeps text and all files across add, remove and text edits', () => {
    // Set text plus two attachments.
    let graph = applyMutations(entryGraph(), [
      { kind: 'setSourceInput', nodeId: 'a-topic', value: '第一版文案', attachments: [first, second] },
    ]).graph;
    expect(nodeOf<ArtifactNode>(graph, 'a-topic').sourceInput).toEqual({
      value: '第一版文案',
      attachments: [first, second],
    });

    // Remove one attachment by sending the remaining list; the text must survive.
    graph = applyMutations(graph, [
      { kind: 'setSourceInput', nodeId: 'a-topic', attachments: [first] },
    ]).graph;
    expect(nodeOf<ArtifactNode>(graph, 'a-topic').sourceInput).toEqual({
      value: '第一版文案',
      attachments: [first],
    });

    // Edit only the text; the remaining attachment must survive.
    graph = applyMutations(graph, [
      { kind: 'setSourceInput', nodeId: 'a-topic', value: '第二版文案' },
    ]).graph;
    expect(nodeOf<ArtifactNode>(graph, 'a-topic').sourceInput).toEqual({
      value: '第二版文案',
      attachments: [first],
    });
  });

  it('folds a legacy assetUri into the attachment list without touching the text', () => {
    let graph = applyMutations(entryGraph(), [
      { kind: 'setSourceInput', nodeId: 'a-topic', value: '保留文本', assetUri: 'sl://local/uploads/legacy.png' },
    ]).graph;
    // The legacy single file is materialised as a one-element list, text kept.
    expect(nodeOf<ArtifactNode>(graph, 'a-topic').sourceInput).toEqual({
      value: '保留文本',
      attachments: [{ assetUri: 'sl://local/uploads/legacy.png' }],
    });

    // Adding another file keeps the legacy one rather than replacing it.
    graph = applyMutations(graph, [
      { kind: 'setSourceInput', nodeId: 'a-topic', assetUri: 'sl://local/uploads/extra.png' },
    ]).graph;
    expect(nodeOf<ArtifactNode>(graph, 'a-topic').sourceInput).toEqual({
      value: '保留文本',
      attachments: [
        { assetUri: 'sl://local/uploads/legacy.png' },
        { assetUri: 'sl://local/uploads/extra.png' },
      ],
    });
  });

  it('does not resurrect a deleted legacy assetUri on an explicit attachments list (F-05)', () => {
    const legacyGraph: GraphIR = {
      ...entryGraph(),
      nodes: [
        {
          id: 'a-topic',
          nodeType: 'artifact',
          label: 'Topic',
          dataType: { ...MD },
          sourceInput: { value: '旧文本', assetUri: 'sl://local/uploads/legacy.png' },
        },
      ],
    };
    // Deleting the only file sends `attachments: []`; the old legacy URI must stay gone.
    const emptied = applyMutations(legacyGraph, [
      { kind: 'setSourceInput', nodeId: 'a-topic', attachments: [] },
    ]).graph;
    expect(nodeOf<ArtifactNode>(emptied, 'a-topic').sourceInput).toEqual({
      value: '旧文本',
      attachments: [],
    });

    // An explicit non-empty list is authoritative too: the legacy URI is not folded back in.
    const replaced = applyMutations(legacyGraph, [
      { kind: 'setSourceInput', nodeId: 'a-topic', attachments: [first] },
    ]).graph;
    expect(nodeOf<ArtifactNode>(replaced, 'a-topic').sourceInput).toEqual({
      value: '旧文本',
      attachments: [first],
    });
  });

  it('preserves a legacy assetUri when only the value is edited', () => {
    const graph: GraphIR = {
      ...entryGraph(),
      nodes: [
        {
          id: 'a-topic',
          nodeType: 'artifact',
          label: 'Topic',
          dataType: { ...MD },
          sourceInput: { value: '旧文本', assetUri: 'sl://local/uploads/legacy.png' },
        },
      ],
    };
    const next = applyMutations(graph, [
      { kind: 'setSourceInput', nodeId: 'a-topic', value: '新文本' },
    ]).graph;
    expect(nodeOf<ArtifactNode>(next, 'a-topic').sourceInput).toEqual({
      value: '新文本',
      assetUri: 'sl://local/uploads/legacy.png',
    });
  });
});

describe('applyMutationsLenient', () => {
  it('skips a setApproval aimed at a step but keeps the rest of the batch', () => {
    // The live bug: a model wires steps, then hangs approval on one of those steps. The old
    // bare `applyMutations` threw a MutationError and the whole one-sentence creation 500'd.
    const mutations: GraphMutation[] = [
      { kind: 'updateStep', nodeId: 's-draft', patch: { label: 'Draft (renamed)' } },
      { kind: 'setApproval', nodeId: 's-draft', requiresApproval: true },
    ];

    const result = applyMutationsLenient(pipelineGraph(), mutations);

    expect(result.skipped).toHaveLength(1);
    expect(result.skipped[0]?.mutation).toEqual(mutations[1]);
    // The valid updateStep still landed…
    expect(nodeOf<StepNode>(result.graph, 's-draft').label).toBe('Draft (renamed)');
    // …and the graph it produced is still a legal one.
    expect(validateGraph(result.graph)).toEqual([]);
  });

  it('skips a setSourceInput aimed at a step instead of failing the batch', () => {
    const mutations: GraphMutation[] = [
      { kind: 'setSourceInput', nodeId: 's-final', value: 'x' },
      { kind: 'setBlackboard', entries: { topic: 't' } },
    ];
    const result = applyMutationsLenient(pipelineGraph(), mutations);
    expect(result.skipped).toHaveLength(1);
    expect(result.skipped[0]?.mutation.kind).toBe('setSourceInput');
    expect(validateGraph(result.graph)).toEqual([]);
  });

  it('skips an empty setApproval (requiresApproval:false, deliverable:false) as a no-op', () => {
    const before = nodeOf<ArtifactNode>(pipelineGraph(), 'a-topic');
    const result = applyMutationsLenient(pipelineGraph(), [
      { kind: 'setApproval', nodeId: 'a-topic', requiresApproval: false, deliverable: false },
    ]);
    expect(result.skipped).toHaveLength(1);
    // A no-op must leave the artifact exactly as it was, not stamp explicit false flags on it.
    expect(nodeOf<ArtifactNode>(result.graph, 'a-topic')).toEqual(before);
  });

  it('applies a setApproval{false,false} that closes an existing approval instead of skipping it', () => {
    const base = pipelineGraph();
    const graphWithApproval: GraphIR = {
      ...base,
      nodes: base.nodes.map((node) =>
        node.id === 'a-topic' ? ({ ...node, requiresApproval: true } as ArtifactNode) : node,
      ),
    };
    const result = applyMutationsLenient(graphWithApproval, [
      { kind: 'setApproval', nodeId: 'a-topic', requiresApproval: false, deliverable: false },
    ]);
    // Closing a real checkpoint is a legitimate edit: nothing is skipped, and the flag turns off.
    expect(result.skipped).toHaveLength(0);
    expect(nodeOf<ArtifactNode>(result.graph, 'a-topic').requiresApproval).toBe(false);
  });

  it('leaves an empty graph empty when every mutation was skipped — caller decides 4xx', () => {
    // A lone empty setApproval on a node that does not exist is still skipped: it is a no-op,
    // and skipping it is what lets the route answer a friendly 4xx instead of creating a
    // workflow with an empty canvas.
    const empty: GraphIR = {
      graphId: 'graph-empty',
      version: 1,
      nodes: [],
      edges: [],
      blackboardSchemaVersion: 1,
    };
    const result = applyMutationsLenient(empty, [
      { kind: 'setApproval', nodeId: 'ghost', requiresApproval: false, deliverable: false },
    ]);
    expect(result.skipped).toHaveLength(1);
    expect(result.graph.nodes).toEqual([]);
  });

  it('still throws on errors that are not a wrong-node-kind mistake', () => {
    // An unknown node, a dangling connect, or a setSourceInput on an already-filled entry are
    // real mistakes; a lenient apply must not hide them.
    expect(() =>
      applyMutationsLenient(pipelineGraph(), [{ kind: 'removeNode', nodeId: 'ghost' }]),
    ).toThrow(MutationError);
    expect(() =>
      applyMutationsLenient(pipelineGraph(), [
        { kind: 'connect', edge: { source: 'a-topic', target: 'ghost', slot: 'topic' } },
      ]),
    ).toThrow(MutationError);
    // a-draft is an artifact, but it already has an incoming edge: not an entry, not a
    // node-kind mismatch, so this must propagate.
    expect(() =>
      applyMutationsLenient(pipelineGraph(), [
        { kind: 'setSourceInput', nodeId: 'a-draft', value: 'x' },
      ]),
    ).toThrow(MutationError);
  });
});

describe('variant scripts (Issue #42)', () => {
  it('forks a scripts map as the authoritative whole set and reports it in variantChanges', () => {
    const source = { 'collect.py': 'print("v1")', 'helper.py': 'x = 1' };
    const forked = applyMutations(pipelineGraph(), [
      { kind: 'forkSkillVariant', nodeId: 's-draft', skillMarkdown: '# Draft v1', scripts: source },
    ]);

    const variant = nodeOf<StepNode>(forked.graph, 's-draft').skillRef?.variant;
    expect(variant?.scripts).toEqual({ 'collect.py': 'print("v1")', 'helper.py': 'x = 1' });
    expect(forked.diff.variantChanges).toEqual([
      {
        nodeId: 's-draft',
        variantId: 's-draft-variant',
        packageDiff: {
          skillMarkdownChanged: true,
          scripts: { added: ['collect.py', 'helper.py'], updated: [], removed: [] },
        },
      },
    ]);

    // The stored map is a copy: mutating the caller's object cannot reach the graph.
    source['collect.py'] = 'print("mutated")';
    expect(nodeOf<StepNode>(forked.graph, 's-draft').skillRef?.variant?.scripts?.['collect.py']).toBe(
      'print("v1")',
    );
  });

  it('keeps the pre-#42 shape when a fork carries no scripts', () => {
    const forked = applyMutations(pipelineGraph(), [
      { kind: 'forkSkillVariant', nodeId: 's-draft', skillMarkdown: '# Draft v1' },
    ]);
    const variant = nodeOf<StepNode>(forked.graph, 's-draft').skillRef?.variant;
    expect(variant).toBeDefined();
    expect(Object.hasOwn(variant ?? {}, 'scripts')).toBe(false);
    expect(forked.diff.variantChanges).toEqual([
      {
        nodeId: 's-draft',
        variantId: 's-draft-variant',
        packageDiff: {
          skillMarkdownChanged: true,
          scripts: { added: [], updated: [], removed: [] },
        },
      },
    ]);
  });

  it('replaces the whole variant in one updateStep and diffs scripts at file level', () => {
    const forked = applyMutations(pipelineGraph(), [
      {
        kind: 'forkSkillVariant',
        nodeId: 's-draft',
        skillMarkdown: '# Draft v1',
        scripts: { 'keep.py': 'same', 'edit.py': 'old', 'drop.py': 'bye' },
      },
    ]);
    const before = nodeOf<StepNode>(forked.graph, 's-draft').skillRef?.variant;
    if (before === undefined) throw new Error('missing variant');

    const updated = applyMutations(forked.graph, [
      {
        kind: 'updateStep',
        nodeId: 's-draft',
        patch: {
          variant: {
            ...before,
            skillMarkdown: '# Draft v2',
            scripts: { 'keep.py': 'same', 'edit.py': 'new', 'add.py': 'hi' },
          },
        },
      },
    ]);

    const after = nodeOf<StepNode>(updated.graph, 's-draft').skillRef?.variant;
    expect(after?.scripts).toEqual({ 'keep.py': 'same', 'edit.py': 'new', 'add.py': 'hi' });
    // A deleted key is gone from the whole set, not tombstoned.
    expect(Object.hasOwn(after?.scripts ?? {}, 'drop.py')).toBe(false);
    expect(updated.diff.variantChanges).toEqual([
      {
        nodeId: 's-draft',
        variantId: 's-draft-variant',
        packageDiff: {
          skillMarkdownChanged: true,
          scripts: { added: ['add.py'], updated: ['edit.py'], removed: ['drop.py'] },
        },
      },
    ]);
  });

  it('reports markdown-only edits without inventing script changes', () => {
    const forked = applyMutations(pipelineGraph(), [
      {
        kind: 'forkSkillVariant',
        nodeId: 's-draft',
        skillMarkdown: '# Draft v1',
        scripts: { 'collect.py': 'print(1)' },
      },
    ]);
    const before = nodeOf<StepNode>(forked.graph, 's-draft').skillRef?.variant;
    if (before === undefined) throw new Error('missing variant');
    const updated = applyMutations(forked.graph, [
      {
        kind: 'updateStep',
        nodeId: 's-draft',
        patch: { variant: { ...before, skillMarkdown: '# Draft v2' } },
      },
    ]);
    expect(updated.diff.variantChanges).toEqual([
      {
        nodeId: 's-draft',
        variantId: 's-draft-variant',
        packageDiff: {
          skillMarkdownChanged: true,
          scripts: { added: [], updated: [], removed: [] },
        },
      },
    ]);
  });

  it('inherits scripts when re-forking without them and clears them with an empty map', () => {
    const forked = applyMutations(pipelineGraph(), [
      {
        kind: 'forkSkillVariant',
        nodeId: 's-draft',
        skillMarkdown: '# Draft v1',
        scripts: { 'collect.py': 'print(1)' },
      },
    ]);
    const reforked = applyMutations(forked.graph, [
      { kind: 'forkSkillVariant', nodeId: 's-draft', skillMarkdown: '# Draft v2' },
    ]);
    expect(nodeOf<StepNode>(reforked.graph, 's-draft').skillRef?.variant?.scripts).toEqual({
      'collect.py': 'print(1)',
    });

    const cleared = applyMutations(reforked.graph, [
      { kind: 'forkSkillVariant', nodeId: 's-draft', skillMarkdown: '# Draft v2', scripts: {} },
    ]);
    const variant = nodeOf<StepNode>(cleared.graph, 's-draft').skillRef?.variant;
    expect(Object.hasOwn(variant ?? {}, 'scripts')).toBe(false);
    expect(cleared.diff.variantChanges).toEqual([
      {
        nodeId: 's-draft',
        variantId: 's-draft-variant',
        packageDiff: {
          skillMarkdownChanged: false,
          scripts: { added: [], updated: [], removed: ['collect.py'] },
        },
      },
    ]);
  });

  it('changes the step input hash when only a script changes', () => {
    const withScript = (source: string): string => {
      const applied = applyMutations(pipelineGraph(), [
        {
          kind: 'forkSkillVariant',
          nodeId: 's-draft',
          skillMarkdown: '# Draft v1',
          scripts: { 'collect.py': source },
        },
      ]);
      return identityOf(nodeOf<StepNode>(applied.graph, 's-draft'));
    };
    expect(withScript('print(1)')).not.toBe(withScript('print(2)'));
    expect(withScript('print(1)')).toBe(withScript('print(1)'));
  });

  it('reports the dropped package when updateStep sets variant to null', () => {
    const forked = applyMutations(pipelineGraph(), [
      {
        kind: 'forkSkillVariant',
        nodeId: 's-draft',
        skillMarkdown: '# Draft v1',
        scripts: { 'collect.py': 'print(1)' },
      },
    ]);
    const dropped = applyMutations(forked.graph, [
      { kind: 'updateStep', nodeId: 's-draft', patch: { variant: null } },
    ]);
    expect(dropped.diff.variantChanges).toEqual([
      {
        nodeId: 's-draft',
        variantId: 's-draft-variant',
        packageDiff: {
          skillMarkdownChanged: true,
          scripts: { added: [], updated: [], removed: ['collect.py'] },
        },
      },
    ]);
  });
});


describe('itemExecutionMode (Issue #157)', () => {
  it('writes itemExecutionMode on the top-level node field and keeps it out of config', () => {
    const applied = applyMutations(pipelineGraph(), [
      { kind: 'updateStep', nodeId: 's-draft', patch: { itemExecutionMode: 'serial' } },
    ]);
    const node = nodeOf<StepNode>(applied.graph, 's-draft');
    expect(node.itemExecutionMode).toBe('serial');
    expect(node.config).toEqual({ tone: 'warm' });
    expect('itemExecutionMode' in node.config).toBe(false);
  });

  it('rejects config.itemExecutionMode on both updateStep and addStep', () => {
    expect(() =>
      applyMutations(pipelineGraph(), [
        {
          kind: 'updateStep',
          nodeId: 's-draft',
          patch: { config: { itemExecutionMode: 'serial' } },
        },
      ]),
    ).toThrow(/config\.itemExecutionMode/);
    expect(() =>
      applyMutations(pipelineGraph(), [
        {
          kind: 'addStep',
          node: newStepNode({
            id: 's-new',
            label: 'New',
            skillId: 'new-skill',
            config: { itemExecutionMode: 'serial' },
          }),
        },
      ]),
    ).toThrow(MutationError);
  });

  it('rejects an illegal itemExecutionMode on both updateStep and addStep', () => {
    expect(() =>
      applyMutations(pipelineGraph(), [
        {
          kind: 'updateStep',
          nodeId: 's-draft',
          patch: { itemExecutionMode: 'queued' as unknown as 'serial' },
        },
      ]),
    ).toThrow(MutationError);
    const badNode = {
      ...newStepNode({ id: 's-bad', label: 'Bad', skillId: 'skill' }),
      itemExecutionMode: 'concurrent',
    } as unknown as StepNode;
    expect(() =>
      applyMutations(pipelineGraph(), [{ kind: 'addStep', node: badNode }]),
    ).toThrow(MutationError);
  });

  it('keeps input hash and source identity byte-identical across parallel/serial toggles', () => {
    const parallel = applyMutations(pipelineGraph(), [
      { kind: 'updateStep', nodeId: 's-draft', patch: { itemExecutionMode: 'parallel' } },
    ]);
    const serial = applyMutations(pipelineGraph(), [
      { kind: 'updateStep', nodeId: 's-draft', patch: { itemExecutionMode: 'serial' } },
    ]);
    const legacy = pipelineGraph();
    const parallelNode = nodeOf<StepNode>(parallel.graph, 's-draft');
    const serialNode = nodeOf<StepNode>(serial.graph, 's-draft');
    const legacyNode = nodeOf<StepNode>(legacy, 's-draft');

    expect(identityOf(serialNode)).toBe(identityOf(parallelNode));
    expect(identityOf(serialNode)).toBe(identityOf(legacyNode));
    expect(stepSourceIdentity(serialNode)).toBe(stepSourceIdentity(parallelNode));
  });

  it('restores parallel <-> serial and the legacy undefined default through snapshot undo/redo', () => {
    const snapshots: GraphIR[] = [pipelineGraph()];
    let cursor = 0;
    const commit = (mutations: Parameters<typeof applyMutations>[1]): GraphIR => {
      const next = applyMutations(snapshots[cursor]!, mutations).graph;
      snapshots.splice(cursor + 1);
      snapshots.push(next);
      cursor += 1;
      return next;
    };
    const undo = (): GraphIR => {
      cursor -= 1;
      return snapshots[cursor]!;
    };
    const redo = (): GraphIR => {
      cursor += 1;
      return snapshots[cursor]!;
    };

    commit([{ kind: 'updateStep', nodeId: 's-draft', patch: { itemExecutionMode: 'serial' } }]);
    expect(nodeOf<StepNode>(snapshots[cursor]!, 's-draft').itemExecutionMode).toBe('serial');

    // Undo the very first write: the optional field must disappear again, not stick at serial.
    const backToDefault = undo();
    expect(nodeOf<StepNode>(backToDefault, 's-draft').itemExecutionMode).toBeUndefined();
    expect(Object.hasOwn(nodeOf<StepNode>(backToDefault, 's-draft'), 'itemExecutionMode')).toBe(
      false,
    );
    expect(nodeOf<StepNode>(redo(), 's-draft').itemExecutionMode).toBe('serial');

    commit([{ kind: 'updateStep', nodeId: 's-draft', patch: { itemExecutionMode: 'parallel' } }]);
    expect(nodeOf<StepNode>(undo(), 's-draft').itemExecutionMode).toBe('serial');
    expect(nodeOf<StepNode>(undo(), 's-draft').itemExecutionMode).toBeUndefined();
    expect(nodeOf<StepNode>(redo(), 's-draft').itemExecutionMode).toBe('serial');
    expect(nodeOf<StepNode>(redo(), 's-draft').itemExecutionMode).toBe('parallel');
  });

  it('round-trips serial -> parallel like undo/redo and projects the field change', () => {
    const serial = applyMutations(pipelineGraph(), [
      { kind: 'updateStep', nodeId: 's-draft', patch: { itemExecutionMode: 'serial' } },
    ]);
    expect(serial.graph.version).toBe(4);
    const restored = applyMutations(serial.graph, [
      { kind: 'updateStep', nodeId: 's-draft', patch: { itemExecutionMode: 'parallel' } },
    ]);
    expect(nodeOf<StepNode>(restored.graph, 's-draft').itemExecutionMode).toBe('parallel');
    expect(nodeOf<StepNode>(pipelineGraph(), 's-draft').itemExecutionMode).toBeUndefined();

    const changes = projectStepFieldDiff(
      nodeOf<StepNode>(pipelineGraph(), 's-draft'),
      nodeOf<StepNode>(serial.graph, 's-draft'),
    );
    expect(changes).toContainEqual({
      scope: 'config',
      kind: 'add',
      before: null,
      after: 'serial',
      label: '参数 itemExecutionMode',
    });
  });
});
