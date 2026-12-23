import { describe, expect, it } from 'vitest';
import type {
  BipartiteEdge,
  DataTypeSpec,
  GraphIR,
  ModelCapabilities,
  PortSpec,
  StepModelBinding,
  StepModelIndex,
  StepModelIndexEntry,
  StepNode,
} from '../index.js';
import {
  MutationError,
  applyMutations,
  newLightStep,
  newStepNode,
} from './mutations.js';
import { applyStepModelPatch, resolveStepModels } from './step-models.js';

/**
 * The step-level model binding contract (Issue #63, T2-0).
 *
 * Two things are asserted here, and they are the two the other workstreams lean on:
 *
 * - `resolveStepModels` decides *which* model a step actually runs on, including the legacy
 *   `config.model` reconciliation, and never hands the runtime a model it must not call;
 * - `applyStepModelPatch` — reached through `applyMutations` — is where a `user_selected` slot is
 *   protected from the main agent, so the protection cannot be bypassed by editing the graph
 *   through the chat instead of the drawer.
 */

const MD: DataTypeSpec = { media: 'markdown', cardinality: 'single' };

function port(slot: string, dataType: DataTypeSpec = MD): PortSpec {
  return { slot, label: slot, required: true, dataType };
}

function caps(overrides: Partial<ModelCapabilities> = {}): ModelCapabilities {
  return {
    vision: 'unknown',
    toolCall: true,
    reasoning: { supported: false, tiers: [] },
    inputModalities: ['text'],
    outputModalities: ['text'],
    ...overrides,
  };
}

const SONNET: StepModelIndexEntry = {
  modelId: 'm-sonnet',
  modelKey: 'claude-sonnet',
  kind: 'llm',
  enabled: true,
  capabilities: caps({ vision: 'true', reasoning: { supported: true, tiers: ['low', 'medium', 'high'] } }),
};
const MINI: StepModelIndexEntry = {
  modelId: 'm-mini',
  modelKey: 'gpt-4o-mini',
  kind: 'llm',
  enabled: true,
  capabilities: caps(),
};
const DEAD_LLM: StepModelIndexEntry = {
  modelId: 'm-retired',
  modelKey: 'gpt-4-old',
  kind: 'llm',
  enabled: false,
  capabilities: caps(),
};
const IMAGE: StepModelIndexEntry = {
  modelId: 'm-image',
  modelKey: 'gemini-image',
  kind: 'image',
  enabled: true,
  capabilities: caps(),
};

function indexOf(entries: StepModelIndexEntry[]): StepModelIndex {
  return {
    byId: new Map(entries.map((entry) => [entry.modelId, entry])),
    byKey: new Map(entries.map((entry) => [entry.modelKey, entry])),
  };
}

const INDEX = indexOf([SONNET, MINI, DEAD_LLM, IMAGE]);

function into(id: string, artifactId: string, stepId: string, slot: string): BipartiteEdge {
  return { id, source: artifactId, target: stepId, direction: 'artifact_to_step', slot, kind: 'data' };
}

function produced(id: string, stepId: string, artifactId: string, slot: string): BipartiteEdge {
  return { id, source: stepId, target: artifactId, direction: 'step_to_artifact', slot, kind: 'data' };
}

/** topic -> draft -> final: the smallest graph that passes `validateGraph`. */
function pipelineGraph(): GraphIR {
  return {
    graphId: 'graph-step-models',
    version: 1,
    nodes: [
      { id: 'a-topic', nodeType: 'artifact', label: 'Topic', dataType: { ...MD } },
      newStepNode({
        id: 's-draft',
        label: 'Draft',
        skillId: 'draft-writer',
        inputs: [port('topic')],
        outputs: [port('draft')],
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

/** `pipelineGraph` with the draft step carrying the given bindings. */
function graphWithModels(models: StepModelBinding): GraphIR {
  const graph = pipelineGraph();
  return {
    ...graph,
    nodes: graph.nodes.map((node) =>
      node.id === 's-draft' && node.nodeType === 'step' ? { ...node, models } : node,
    ),
  };
}

function updateModels(graph: GraphIR, models: StepModelBinding | null, origin: 'agent' | 'user' = 'user', modelIndex: StepModelIndex = INDEX): GraphIR {
  const applied = applyMutations(
    graph,
    [{ kind: 'updateStep', nodeId: 's-draft', patch: { models } }],
    { origin, modelIndex },
  );
  return applied.graph;
}

/** Add a step that carries the given bindings, wired in so the graph still validates. */
function addedStep(
  models: StepModelBinding | undefined,
  origin: 'agent' | 'user',
): StepNode {
  const node = {
    ...newStepNode({
      id: 's-extra',
      label: 'Extra',
      skillId: 'extra',
      inputs: [port('topic')],
      outputs: [port('extra')],
    }),
    ...(models === undefined ? {} : { models }),
  };
  const applied = applyMutations(
    pipelineGraph(),
    [
      { kind: 'addStep', node },
      { kind: 'connect', edge: { source: 'a-topic', target: 's-extra', slot: 'topic' } },
    ],
    { origin, modelIndex: INDEX },
  );
  const added = applied.graph.nodes.find((candidate) => candidate.id === 's-extra');
  if (added === undefined || added.nodeType !== 'step') throw new Error('added step missing');
  return added;
}

function draftStep(graph: GraphIR) {
  const node = graph.nodes.find((candidate) => candidate.id === 's-draft');
  if (node === undefined || node.nodeType !== 'step') throw new Error('draft step missing');
  return node;
}

describe('resolveStepModels', () => {
  it('resolves a step with no bindings to the defaults and reports no issue', () => {
    const graph = pipelineGraph();
    const resolved = resolveStepModels(graph, INDEX);

    expect(resolved.steps.map((step) => step.stepId)).toEqual(['s-draft', 's-final']);
    expect(resolved.byStepId['s-draft']).toEqual({ stepId: 's-draft', issues: [] });
    expect(resolved.byStepId['s-final']?.llm).toBeUndefined();
    expect(resolved.byStepId['s-final']?.issues).toEqual([]);
  });

  it('resolves an explicit language model with its single-step thinking overrides', () => {
    const graph = graphWithModels({
      llm: { modelId: 'm-sonnet', source: 'user_selected', reasoningEffort: 'high', temperature: 0.3 },
      image: { modelId: 'm-image', source: 'agent_recommended' },
    });
    const resolved = resolveStepModels(graph, INDEX).byStepId['s-draft'];

    expect(resolved?.issues).toEqual([]);
    expect(resolved?.llm).toEqual({
      modelId: 'm-sonnet',
      modelKey: 'claude-sonnet',
      source: 'user_selected',
      reasoningEffort: 'high',
      temperature: 0.3,
    });
    expect(resolved?.image).toEqual({
      modelId: 'm-image',
      modelKey: 'gemini-image',
      source: 'agent_recommended',
    });
  });

  it('normalises a legacy graph reasoningEffort off to none on read', () => {
    const legacy = graphWithModels({
      llm: { modelId: 'm-sonnet', source: 'user_selected', reasoningEffort: 'off' as never },
    });
    const resolved = resolveStepModels(legacy, INDEX).byStepId['s-draft'];
    expect(resolved?.llm?.reasoningEffort).toBe('none');
  });

  it('normalises a legacy default-model override off to none on read', () => {
    const legacy = graphWithModels({
      llm: { source: 'user_selected', reasoningEffort: 'off' as never },
    });
    const resolved = resolveStepModels(legacy, INDEX).byStepId['s-draft'];
    expect(resolved?.llm).toBeUndefined();
    expect(resolved?.llmOverride).toEqual({
      source: 'user_selected',
      reasoningEffort: 'none',
    });
  });

  it('reports a kind mismatch instead of resolving a media model into the language slot', () => {
    const graph = graphWithModels({ llm: { modelId: 'm-image', source: 'user_selected' } });
    const resolved = resolveStepModels(graph, INDEX).byStepId['s-draft'];

    expect(resolved?.llm).toBeUndefined();
    expect(resolved?.issues).toHaveLength(1);
    expect(resolved?.issues[0]?.code).toBe('model_kind_mismatch');
    expect(resolved?.issues[0]?.slot).toBe('llm');
    expect(resolved?.issues[0]?.message).toContain('生图模型');
  });

  it('reports a disabled model and leaves the slot unresolved so the runtime cannot call it', () => {
    const graph = graphWithModels({ llm: { modelId: 'm-retired', source: 'agent_recommended' } });
    const resolved = resolveStepModels(graph, INDEX).byStepId['s-draft'];

    expect(resolved?.llm).toBeUndefined();
    expect(resolved?.issues[0]?.code).toBe('model_disabled');
    expect(resolved?.issues[0]?.message).toContain('已停用');
  });

  it('reports a switched-off channel and leaves the slot unresolved, naming the channel', () => {
    const onDeadChannel: StepModelIndexEntry = {
      ...MINI,
      modelId: 'm-mini-dead-channel',
      modelKey: 'gpt-4o-mini-dead-channel',
      enabled: true,
      providerEnabled: false,
    };
    const index = indexOf([SONNET, MINI, onDeadChannel]);
    const graph = graphWithModels({
      llm: { modelId: 'm-mini-dead-channel', source: 'user_selected' },
    });
    const resolved = resolveStepModels(graph, index).byStepId['s-draft'];

    expect(resolved?.llm).toBeUndefined();
    // Same machine code as a switched-off model: the runtime falls back for both, and the code's
    // consumers (drawer, Ticket 3 pre-flight) then need no new branch.
    expect(resolved?.issues[0]?.code).toBe('model_disabled');
    expect(resolved?.issues[0]?.message).toContain('渠道已停用');
  });

  it('treats an index without a channel verdict as usable (unknown, not disabled)', () => {
    const graph = graphWithModels({ llm: { modelId: 'm-mini', source: 'user_selected' } });
    const resolved = resolveStepModels(graph, INDEX).byStepId['s-draft'];

    expect(resolved?.issues).toEqual([]);
    expect(resolved?.llm?.modelId).toBe('m-mini');
  });

  it("keeps a follow-default step's thinking override so the runtime can apply it", () => {
    // No `modelId`: the step follows `default:llm`, but the operator did set a strength — that
    // switch used to be dropped entirely, which is what made it look like a no-op in the drawer.
    const graph = graphWithModels({
      llm: { source: 'user_selected', reasoningEffort: 'high', temperature: 0.2 },
    });
    const resolved = resolveStepModels(graph, INDEX).byStepId['s-draft'];

    expect(resolved?.issues).toEqual([]);
    expect(resolved?.llm).toBeUndefined();
    expect(resolved?.llmOverride).toEqual({
      source: 'user_selected',
      reasoningEffort: 'high',
      temperature: 0.2,
    });
  });

  it('emits no override for a binding that only records its source', () => {
    const graph = graphWithModels({ llm: { source: 'agent_recommended' } });
    const resolved = resolveStepModels(graph, INDEX).byStepId['s-draft'];

    expect(resolved?.issues).toEqual([]);
    expect(resolved?.llm).toBeUndefined();
    expect(resolved?.llmOverride).toBeUndefined();
  });

  it('applies the strength override to a legacy config.model that does match', () => {
    const graph = pipelineGraph();
    const fast = newLightStep({ id: 's-fast', label: 'Fast', prompt: 'hi', outputs: [port('out')] });
    const withLegacy: GraphIR = {
      ...graph,
      nodes: [
        ...graph.nodes,
        {
          ...fast,
          config: { model: 'gpt-4o-mini' },
          models: { llm: { source: 'user_selected', reasoningEffort: 'medium' } },
        },
      ],
    };

    const resolved = resolveStepModels(withLegacy, INDEX).byStepId['s-fast'];
    expect(resolved?.llm).toEqual({
      modelId: 'm-mini',
      modelKey: 'gpt-4o-mini',
      source: 'default',
      legacyConfigModel: 'gpt-4o-mini',
      reasoningEffort: 'medium',
    });
    expect(resolved?.llmOverride).toBeUndefined();
  });

  it('reports a model id that is no longer in the centre', () => {
    const graph = graphWithModels({ llm: { modelId: 'm-gone', source: 'user_selected' } });
    const resolved = resolveStepModels(graph, INDEX).byStepId['s-draft'];

    expect(resolved?.llm).toBeUndefined();
    expect(resolved?.issues[0]?.code).toBe('model_not_found');
    expect(resolved?.issues[0]?.message).toContain('m-gone');
  });

  it('resolves no model at all for a deterministic builtin_transform step', () => {
    const graph = pipelineGraph();
    const transform = newLightStep({
      id: 's-transform',
      label: 'Transform',
      transformOp: 'merge_inputs',
      outputs: [port('merged')],
    });
    const withTransform: GraphIR = {
      ...graph,
      nodes: [
        ...graph.nodes,
        {
          ...transform,
          models: {
            llm: { modelId: 'm-sonnet', source: 'agent_recommended' },
            image: { modelId: 'm-image', source: 'agent_recommended' },
          },
        },
      ],
    };

    const resolved = resolveStepModels(withTransform, INDEX).byStepId['s-transform'];
    expect(resolved).toEqual({ stepId: 's-transform', issues: [] });
  });

  it('maps a legacy config.model that matches a model_key, keeping it as a default-source pin', () => {
    const graph = pipelineGraph();
    const fast = newLightStep({ id: 's-fast', label: 'Fast', prompt: 'hi', outputs: [port('out')] });
    const withLegacy: GraphIR = {
      ...graph,
      nodes: [...graph.nodes, { ...fast, config: { model: 'gpt-4o-mini' } }],
    };

    const resolved = resolveStepModels(withLegacy, INDEX).byStepId['s-fast'];
    expect(resolved?.issues).toEqual([]);
    expect(resolved?.llm).toEqual({
      modelId: 'm-mini',
      modelKey: 'gpt-4o-mini',
      // The operator never picked a binding, so this is not presented as one of the three
      // chosen states; `legacyConfigModel` is what the drawer labels instead.
      source: 'default',
      legacyConfigModel: 'gpt-4o-mini',
    });
  });

  it('maps a legacy config.model that holds a catalogue model id, not just a wire key', () => {
    const graph = pipelineGraph();
    const fast = newLightStep({ id: 's-fast', label: 'Fast', prompt: 'hi', outputs: [port('out')] });
    // #62's fast-step executor resolved a pin before writing it back, so `config.model` can hold
    // a `models.id` rather than the wire name; it must not be reported as a dead legacy name.
    const withLegacy: GraphIR = {
      ...graph,
      nodes: [...graph.nodes, { ...fast, config: { model: 'm-mini' } }],
    };

    const resolved = resolveStepModels(withLegacy, INDEX).byStepId['s-fast'];
    expect(resolved?.issues).toEqual([]);
    expect(resolved?.llm).toEqual({
      modelId: 'm-mini',
      modelKey: 'gpt-4o-mini',
      source: 'default',
      legacyConfigModel: 'm-mini',
    });
  });

  it('treats a legacy config.model matching an image key as unmatched', () => {
    const graph = pipelineGraph();
    const fast = newLightStep({ id: 's-fast', label: 'Fast', prompt: 'hi', outputs: [port('out')] });
    const withLegacy: GraphIR = {
      ...graph,
      nodes: [...graph.nodes, { ...fast, config: { model: 'gemini-image' } }],
    };

    const resolved = resolveStepModels(withLegacy, INDEX).byStepId['s-fast'];
    expect(resolved?.llm).toBeUndefined();
    expect(resolved?.issues.map((issue) => issue.code)).toEqual(['legacy_model_name']);
    expect(resolved?.issues[0]?.legacyName).toBe('gemini-image');
  });

  it('treats a legacy config.model matching a disabled model as unmatched', () => {
    const graph = pipelineGraph();
    const fast = newLightStep({ id: 's-fast', label: 'Fast', prompt: 'hi', outputs: [port('out')] });
    const byKey: GraphIR = {
      ...graph,
      nodes: [...graph.nodes, { ...fast, config: { model: 'gpt-4-old' } }],
    };
    const byId: GraphIR = {
      ...graph,
      nodes: [...graph.nodes, { ...fast, config: { model: 'm-retired' } }],
    };

    expect(resolveStepModels(byKey, INDEX).byStepId['s-fast']?.issues.map((i) => i.code)).toEqual([
      'legacy_model_name',
    ]);
    expect(resolveStepModels(byKey, INDEX).byStepId['s-fast']?.llm).toBeUndefined();
    expect(resolveStepModels(byId, INDEX).byStepId['s-fast']?.issues.map((i) => i.code)).toEqual([
      'legacy_model_name',
    ]);
    expect(resolveStepModels(byId, INDEX).byStepId['s-fast']?.llm).toBeUndefined();
  });

  it('keeps an unmatched legacy config.model as a gentle, structured notice', () => {
    const graph = pipelineGraph();
    const fast = newLightStep({ id: 's-fast', label: 'Fast', prompt: 'hi', outputs: [port('out')] });
    const withLegacy: GraphIR = {
      ...graph,
      nodes: [...graph.nodes, { ...fast, config: { model: 'hand-written-old-name' } }],
    };

    const resolved = resolveStepModels(withLegacy, INDEX).byStepId['s-fast'];
    expect(resolved?.llm).toBeUndefined();
    expect(resolved?.issues).toHaveLength(1);
    expect(resolved?.issues[0]?.code).toBe('legacy_model_name');
    expect(resolved?.issues[0]?.legacyName).toBe('hand-written-old-name');
    expect(resolved?.issues[0]?.message).toContain('旧模型名（未纳入渠道管理）');
  });

  it('leaves an agentic step’s dead config.model alone', () => {
    const graph = pipelineGraph();
    const withLegacy: GraphIR = {
      ...graph,
      nodes: graph.nodes.map((node) =>
        node.id === 's-draft' && node.nodeType === 'step'
          ? { ...node, config: { model: 'hand-written-old-name' } }
          : node,
      ),
    };

    expect(resolveStepModels(withLegacy, INDEX).byStepId['s-draft']?.issues).toEqual([]);
  });

  it('prefers an explicit binding over a legacy config.model', () => {
    const graph = graphWithModels({ llm: { modelId: 'm-sonnet', source: 'user_selected' } });
    const withLegacy: GraphIR = {
      ...graph,
      nodes: graph.nodes.map((node) =>
        node.id === 's-draft' && node.nodeType === 'step'
          ? { ...node, executionTier: 'fast' as const, config: { model: 'gpt-4o-mini' } }
          : node,
      ),
    };

    const resolved = resolveStepModels(withLegacy, INDEX).byStepId['s-draft'];
    expect(resolved?.llm?.modelId).toBe('m-sonnet');
    expect(resolved?.llm?.legacyConfigModel).toBeUndefined();
  });
});

describe('updateStep models patch', () => {
  it('lets a user keep a user_selected slot and preserves its source', () => {
    const before = graphWithModels({ llm: { modelId: 'm-mini', source: 'user_selected' } });
    const after = updateModels(before, { llm: { modelId: 'm-sonnet', source: 'user_selected' } });

    expect(draftStep(after).models).toEqual({
      llm: { modelId: 'm-sonnet', source: 'user_selected' },
    });
  });

  it('stamps user_selected when a user patch omits the source', () => {
    const after = updateModels(pipelineGraph(), {
      llm: { modelId: 'm-sonnet' } as StepModelBinding['llm'],
    });

    expect(draftStep(after).models?.llm?.source).toBe('user_selected');
  });

  it('keeps an explicit agent_recommended source on a user-originated patch', () => {
    const after = updateModels(pipelineGraph(), {
      llm: { modelId: 'm-mini', source: 'agent_recommended' },
    });

    // The agent's recommendation is replayed through the user's drawer edit: relabelling it as
    // `user_selected` would silently promote "the agent picked this" into "the operator pinned
    // this", and lock the slot against the agent from then on.
    expect(draftStep(after).models?.llm).toEqual({
      modelId: 'm-mini',
      source: 'agent_recommended',
    });
  });

  it('stamps agent_recommended when the agent recommends without a source', () => {
    const after = updateModels(
      pipelineGraph(),
      { llm: { modelId: 'm-mini' } as StepModelBinding['llm'] },
      'agent',
    );

    expect(draftStep(after).models?.llm?.source).toBe('agent_recommended');
  });

  it('rejects an agent overwrite of a user_selected slot with a machine code', () => {
    const before = graphWithModels({ llm: { modelId: 'm-sonnet', source: 'user_selected' } });

    try {
      updateModels(before, { llm: { modelId: 'm-mini', source: 'agent_recommended' } }, 'agent');
      throw new Error('the agent overwrite should have been rejected');
    } catch (error) {
      expect(error).toBeInstanceOf(MutationError);
      expect((error as MutationError).code).toBe('user_selected_protected');
      expect((error as MutationError).message).toContain('已由用户手动指定');
    }
  });

  it('rejects the same overwrite when the agent only re-labels the source', () => {
    const before = graphWithModels({ llm: { modelId: 'm-sonnet', source: 'user_selected' } });

    try {
      updateModels(before, { llm: { modelId: 'm-sonnet', source: 'agent_recommended' } }, 'agent');
      throw new Error('an agent re-label of a locked slot should have been rejected');
    } catch (error) {
      expect((error as MutationError).code).toBe('user_selected_protected');
    }
  });

  it('rejects an agent that spoofs user_selected while changing the locked model', () => {
    const before = graphWithModels({ llm: { modelId: 'm-sonnet', source: 'user_selected' } });

    try {
      updateModels(before, { llm: { modelId: 'm-mini', source: 'user_selected' } }, 'agent');
      throw new Error('an agent spoofing the source should have been rejected');
    } catch (error) {
      expect((error as MutationError).code).toBe('user_selected_protected');
    }
  });

  it('rejects an agent that only touches the thinking override of a locked slot', () => {
    const before = graphWithModels({
      llm: { modelId: 'm-sonnet', source: 'user_selected', reasoningEffort: 'low' },
    });

    try {
      updateModels(
        before,
        { llm: { modelId: 'm-sonnet', source: 'user_selected', reasoningEffort: 'high' } },
        'agent',
      );
      throw new Error('a half-edit of a locked slot should have been rejected');
    } catch (error) {
      expect((error as MutationError).code).toBe('user_selected_protected');
    }
  });

  it('rejects an agent re-stating a locked slot verbatim', () => {
    const before = graphWithModels({ llm: { modelId: 'm-sonnet', source: 'user_selected' } });

    try {
      updateModels(before, { llm: { modelId: 'm-sonnet', source: 'user_selected' } }, 'agent');
      throw new Error('an agent write to a locked slot should have been rejected');
    } catch (error) {
      expect((error as MutationError).code).toBe('user_selected_protected');
    }
  });

  it('rejects an agent claiming user_selected on a slot the user never locked', () => {
    const before = graphWithModels({ llm: { modelId: 'm-sonnet', source: 'agent_recommended' } });

    try {
      updateModels(before, { llm: { modelId: 'm-mini', source: 'user_selected' } }, 'agent');
      throw new Error('an agent claiming user_selected should have been rejected');
    } catch (error) {
      expect((error as MutationError).code).toBe('invalid_source_for_agent');
      expect((error as MutationError).message).toContain('主 Agent');
    }
  });

  it('lets the agent edit the rest of a step that carries a locked slot', () => {
    const before = graphWithModels({ llm: { modelId: 'm-sonnet', source: 'user_selected' } });
    const after = applyMutations(
      before,
      [{ kind: 'updateStep', nodeId: 's-draft', patch: { label: '改写后的草稿' } }],
      { origin: 'agent', modelIndex: INDEX },
    ).graph;

    expect(draftStep(after).label).toBe('改写后的草稿');
    expect(draftStep(after).models).toEqual({ llm: { modelId: 'm-sonnet', source: 'user_selected' } });
  });

  it('still lets the agent recommend a slot the user never touched', () => {
    const before = graphWithModels({ image: { modelId: 'm-image', source: 'user_selected' } });
    const after = updateModels(before, { llm: { modelId: 'm-sonnet', source: 'agent_recommended' } }, 'agent');

    expect(draftStep(after).models).toEqual({
      llm: { modelId: 'm-sonnet', source: 'agent_recommended' },
      // The untouched image slot survives a patch that only names llm.
      image: { modelId: 'm-image', source: 'user_selected' },
    });
  });

  it('always allows clearing back to the default, whoever asks', () => {
    const before = graphWithModels({
      llm: { modelId: 'm-sonnet', source: 'user_selected' },
      image: { modelId: 'm-image', source: 'user_selected' },
    });

    const cleared = updateModels(before, null, 'agent');
    expect(draftStep(cleared).models).toBeUndefined();

    const oneSlot = updateModels(before, { llm: undefined }, 'agent');
    expect(draftStep(oneSlot).models).toEqual({ image: { modelId: 'm-image', source: 'user_selected' } });
  });

  it('rejects a kind mismatch', () => {
    try {
      updateModels(pipelineGraph(), { llm: { modelId: 'm-image', source: 'user_selected' } });
      throw new Error('a media model in the language slot should have been rejected');
    } catch (error) {
      expect((error as MutationError).code).toBe('model_kind_mismatch');
    }
  });

  it('rejects a model id the centre does not know', () => {
    try {
      updateModels(pipelineGraph(), { image: { modelId: 'm-nope', source: 'user_selected' } });
      throw new Error('an unknown model id should have been rejected');
    } catch (error) {
      expect((error as MutationError).code).toBe('model_not_found');
    }
  });

  it('keeps the language slot’s thinking overrides and drops stray fields', () => {
    const after = updateModels(pipelineGraph(), {
      llm: {
        modelId: 'm-sonnet',
        source: 'user_selected',
        reasoningEffort: 'medium',
        temperature: 0.2,
      },
      image: { modelId: 'm-image', source: 'user_selected', temperature: 0.9 } as StepModelBinding['image'],
    });

    expect(draftStep(after).models).toEqual({
      llm: { modelId: 'm-sonnet', source: 'user_selected', reasoningEffort: 'medium', temperature: 0.2 },
      image: { modelId: 'm-image', source: 'user_selected' },
    });
  });

  it('normalises a legacy off reasoningEffort to none when writing back', () => {
    const after = updateModels(pipelineGraph(), {
      llm: {
        modelId: 'm-sonnet',
        source: 'user_selected',
        reasoningEffort: 'off' as never,
      },
    });

    expect(draftStep(after).models?.llm?.reasoningEffort).toBe('none');
  });

  it('skips the existence check when no model index is supplied', () => {
    const after = applyMutations(
      pipelineGraph(),
      [{ kind: 'updateStep', nodeId: 's-draft', patch: { models: { llm: { modelId: 'm-not-in-index', source: 'user_selected' } } } }],
      { origin: 'user' },
    ).graph;

    expect(draftStep(after).models?.llm?.modelId).toBe('m-not-in-index');
  });

  it('leaves the graph untouched when a patch is rejected', () => {
    const before = graphWithModels({ llm: { modelId: 'm-sonnet', source: 'user_selected' } });

    expect(() =>
      updateModels(before, { llm: { modelId: 'm-mini', source: 'agent_recommended' } }, 'agent'),
    ).toThrow(MutationError);
    expect(before.nodes.find((node) => node.id === 's-draft')).toMatchObject({
      models: { llm: { modelId: 'm-sonnet', source: 'user_selected' } },
    });
  });
});

describe('addStep models', () => {
  it('stamps an omitted source with the requesting origin on a brand-new step', () => {
    const userAdded = addedStep({ llm: { modelId: 'm-mini' } as StepModelBinding['llm'] }, 'user');
    expect(userAdded.models?.llm).toEqual({ modelId: 'm-mini', source: 'user_selected' });

    const agentAdded = addedStep({ llm: { modelId: 'm-mini' } as StepModelBinding['llm'] }, 'agent');
    expect(agentAdded.models?.llm).toEqual({ modelId: 'm-mini', source: 'agent_recommended' });
  });

  it('keeps an explicit agent_recommended source on a user-originated addStep', () => {
    const added = addedStep({ llm: { modelId: 'm-mini', source: 'agent_recommended' } }, 'user');

    expect(added.models?.llm).toEqual({ modelId: 'm-mini', source: 'agent_recommended' });
  });

  it('rejects an unknown model id on addStep', () => {
    try {
      addedStep({ llm: { modelId: 'm-nope', source: 'agent_recommended' } }, 'agent');
      throw new Error('an unknown model id on a new step should have been rejected');
    } catch (error) {
      expect((error as MutationError).code).toBe('model_not_found');
    }
  });

  it('rejects a kind mismatch on addStep', () => {
    try {
      addedStep({ image: { modelId: 'm-mini', source: 'agent_recommended' } }, 'agent');
      throw new Error('a language model in the image slot should have been rejected');
    } catch (error) {
      expect((error as MutationError).code).toBe('model_kind_mismatch');
    }
  });

  it('rejects an agent-authored addStep claiming user_selected', () => {
    try {
      addedStep({ llm: { modelId: 'm-mini', source: 'user_selected' } }, 'agent');
      throw new Error('an agent claiming user_selected on a new step should have been rejected');
    } catch (error) {
      expect((error as MutationError).code).toBe('invalid_source_for_agent');
    }
  });

  it('stores no models field when the new step declares none or only empty slots', () => {
    expect(addedStep(undefined, 'user').models).toBeUndefined();
    expect(addedStep({ llm: undefined }, 'user').models).toBeUndefined();
  });
});

describe('applyStepModelPatch', () => {
  it('refuses an agent-authored user_selected source even with a valid model', () => {
    const result = applyStepModelPatch({
      stepId: 's',
      patch: { llm: { modelId: 'm-sonnet', source: 'user_selected' } },
      origin: 'agent',
      index: INDEX,
    });

    expect(result.models).toBeUndefined();
    expect(result.errors.map((error) => error.code)).toEqual(['invalid_source_for_agent']);
    expect(result.errors[0]?.slot).toBe('llm');
  });

  it('treats an empty object patch as clearing nothing', () => {
    const result = applyStepModelPatch({
      stepId: 's',
      existing: { llm: { modelId: 'm-sonnet', source: 'user_selected' } },
      patch: {},
      origin: 'user',
      index: INDEX,
    });

    expect(result.errors).toEqual([]);
    expect(result.models).toEqual({ llm: { modelId: 'm-sonnet', source: 'user_selected' } });
  });
});