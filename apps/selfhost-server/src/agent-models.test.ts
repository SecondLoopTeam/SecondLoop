import { describe, expect, it } from 'vitest';
import {
  applyMutations,
  MutationError,
  type GraphIR,
  type GraphMutation,
  type ModelDescriptor,
  type ModelView,
  type StepNode,
} from '@secondloop/core';
import {
  buildStepModelIndex,
  describeModelsForAgent,
  dropRejectedModelPatch,
  listModelsForAgent,
  loadAgentModelContext,
  proposeMutations,
  resolveAgentModelMutations,
  stripAgentModelSlots,
  type AgentModelContext,
} from './agent.js';
import { mutateDraft } from './workbench-routes.js';
import type { Dependencies } from './deps.js';
import {
  buildSystemPrompt,
  createWorkflowAgentTools,
  inspectWorkflow,
  proposeWorkflowChanges,
  type ChatSnapshot,
} from './agent-chat.js';

/**
 * Issue #63 T2-B: the model catalogue reaches the three agent entry points, the `list_models`
 * tool, and the `models` patch writes an agent is allowed to make.
 *
 * The properties under test:
 * - every prompt renders the allow-list (display name / wire name / kind / channel / vision /
 *   context window / purpose / default marker) and never a credential or an endpoint;
 * - `list_models` returns the same projection as data, filterable by kind;
 * - an agent-originated `models` write that names a `user_selected` slot is dropped, the rest of
 *   the same `updateStep` still lands, and a Chinese notice says so;
 * - a first-time recommendation is stamped `agent_recommended` by the server, never
 *   `user_selected`;
 * - a rejection that escapes the deterministic pre-pass is retried once with that one mutation's
 *   `models` stripped, so the batch still lands.
 */

const EMPTY: GraphIR = {
  graphId: 'graph-models',
  version: 1,
  nodes: [],
  edges: [],
  blackboardSchemaVersion: 1,
};

const BLACKBOARD = { entries: {}, assetUris: {}, version: 1, contentHash: '' } as never;

const DESCRIPTORS: ModelDescriptor[] = [
  {
    modelId: 'model-llm-fast',
    displayName: '极速语言模型',
    modelKey: 'fast-wire',
    kind: 'llm',
    providerName: '快速渠道',
    protocol: 'openai',
    purposeNote: '写短文、抽取字段',
    capabilities: {
      vision: 'false',
      toolCall: true,
      reasoning: { supported: false, tiers: [] },
      contextWindow: 128000,
      inputModalities: ['text'],
      outputModalities: ['text'],
    },
    isDefaultLlm: true,
    source: 'db',
  },
  {
    modelId: 'model-llm-vision',
    displayName: '看图写作模型',
    modelKey: 'vision-wire',
    kind: 'llm',
    providerName: '视觉渠道',
    protocol: 'anthropic',
    capabilities: {
      vision: 'true',
      toolCall: true,
      reasoning: { supported: true, tiers: ['none', 'low', 'high'] },
      contextWindow: 200000,
      inputModalities: ['text', 'image'],
      outputModalities: ['text'],
    },
    source: 'db',
  },
  {
    modelId: 'model-image',
    displayName: '生图模型',
    modelKey: 'image-wire',
    kind: 'image',
    providerName: '图像渠道',
    protocol: 'gemini',
    capabilities: {
      vision: 'unknown',
      toolCall: false,
      reasoning: { supported: false, tiers: [] },
      inputModalities: ['text'],
      outputModalities: ['image'],
    },
    isDefaultImage: true,
    source: 'db',
  },
];

function viewOf(model: ModelDescriptor, enabled = true): ModelView {
  return {
    id: model.modelId,
    providerId: `provider-${model.kind}`,
    providerName: model.providerName,
    modelKey: model.modelKey,
    displayName: model.displayName,
    kind: model.kind,
    protocol: model.protocol,
    protocolInherited: true,
    capabilities: model.capabilities,
    defaults: {},
    ...(model.purposeNote === undefined ? {} : { purposeNote: model.purposeNote }),
    visionState: model.capabilities.vision,
    enabled,
    sortOrder: 0,
    source: 'db',
  };
}

/** `tts` is a real kind with no agent slot: the index must call binding it to `llm` a mismatch. */
const TTS_VIEW: ModelView = {
  ...viewOf(DESCRIPTORS[0] as ModelDescriptor),
  id: 'model-tts',
  modelKey: 'tts-wire',
  displayName: '语音模型',
  kind: 'tts',
};

const MODEL_CONTEXT: AgentModelContext = {
  descriptors: DESCRIPTORS,
  index: buildStepModelIndex([...DESCRIPTORS.map((model) => viewOf(model)), TTS_VIEW]),
};

const PROPOSAL: GraphMutation[] = [
  {
    kind: 'addArtifact',
    node: {
      id: 'brief',
      nodeType: 'artifact',
      label: '选题简报',
      dataType: { media: 'markdown', cardinality: 'single' },
      sourceInput: { value: '冷萃咖啡液' },
    },
  },
  {
    kind: 'addStep',
    node: {
      id: 'write-note',
      nodeType: 'step',
      label: '写文案',
      kind: 'light',
      executionTier: 'fast',
      lightSpec: { mode: 'inline_prompt', prompt: '把简报写成文案' },
      inputs: [
        {
          slot: 'brief',
          label: 'Brief',
          required: true,
          dataType: { media: 'markdown', cardinality: 'single' },
        },
      ],
      outputs: [
        {
          slot: 'note',
          label: 'Note',
          required: true,
          dataType: { media: 'json', cardinality: 'single' },
        },
      ],
      config: {},
      budget: { maxTokens: 8192 },
    },
  },
  {
    kind: 'addArtifact',
    node: {
      id: 'note',
      nodeType: 'artifact',
      label: '文案',
      dataType: { media: 'json', cardinality: 'single' },
    },
  },
  { kind: 'connect', edge: { source: 'brief', target: 'write-note', slot: 'brief' } },
  { kind: 'connect', edge: { source: 'write-note', target: 'note', slot: 'note' } },
];

/** The proposal as a real graph, with `write-note`'s bindings replaced by `models`. */
function graphWithModels(models: StepNode['models']): GraphIR {
  const applied = applyMutations(EMPTY, PROPOSAL, { validate: false }).graph;
  return {
    ...applied,
    nodes: applied.nodes.map((node) =>
      node.id === 'write-note' && node.nodeType === 'step'
        ? { ...node, ...(models === undefined ? {} : { models }) }
        : node,
    ),
  };
}

/**
 * An `updateStep` as a model actually emits it: `models` slots with no `source`.
 *
 * That is exactly what the prompt requires (the server stamps `agent_recommended`), so the
 * literal has to be cast past the stored `StepLlmSlotBinding.source` requirement.
 */
function agentUpdateStep(nodeId: string, patch: Record<string, unknown>): GraphMutation {
  return { kind: 'updateStep', nodeId, patch } as unknown as GraphMutation;
}

function stepOf(graph: GraphIR, id: string): StepNode {
  const node = graph.nodes.find((candidate) => candidate.id === id);
  if (node === undefined || node.nodeType !== 'step') throw new Error(`no step ${id}`);
  return node;
}

function gatewayReplying(mutations: readonly GraphMutation[]): {
  invokeFastNode: (params: unknown) => Promise<{ outputText: string }>;
} {
  return {
    invokeFastNode: async () => ({
      outputText: JSON.stringify({ summary: '调整这个步骤', mutations }),
    }),
  };
}

const CREDENTIAL_WORDS = ['apiKey', 'baseUrl', 'http', 'sk-', 'Bearer'] as const;

describe('prompt injection — the allow-listed model catalogue', () => {
  it('renders every selection field and no credential or endpoint', () => {
    const text = describeModelsForAgent(DESCRIPTORS);

    expect(text).toContain('可用模型列表');
    expect(text).toContain('极速语言模型');
    expect(text).toContain('fast-wire');
    expect(text).toContain('类型 语言模型');
    expect(text).toContain('渠道 快速渠道');
    expect(text).toContain('看图 支持');
    expect(text).toContain('上下文 128000 tokens');
    expect(text).toContain('用途：写短文、抽取字段');
    expect(text).toContain('（默认）');
    // The selection rules the agent must follow, not just the data.
    expect(text).toContain('看图 支持');
    expect(text).toContain('builtin_transform');
    expect(text).toContain('不要写 source');
    for (const forbidden of CREDENTIAL_WORDS) expect(text).not.toContain(forbidden);
  });

  it('reaches the chat system prompt, and only when the catalogue is wired', () => {
    const prompt = buildSystemPrompt(
      { kind: 'graph' },
      [],
      undefined,
      [],
      [],
      DESCRIPTORS,
    );

    expect(prompt).toContain('## 可用模型清单');
    expect(prompt).toContain('极速语言模型');
    expect(prompt).toContain('vision-wire');
    expect(prompt).toContain('看图 支持');
    expect(prompt).toContain('上下文 200000 tokens');

    // A caller that never wired the catalogue gets no section rather than a wrong "no models".
    expect(buildSystemPrompt({ kind: 'graph' })).not.toContain('## 可用模型清单');
  });

  it('reaches the build agent prompt (drawer single-node / whole-graph and build-runner)', async () => {
    let captured = '';
    await proposeMutations({
      llmGateway: {
        invokeFastNode: async (params: { messages: Array<{ content: unknown }> }) => {
          captured = String(params.messages[0]?.content ?? '');
          return { outputText: '{"summary":"","mutations":[]}' };
        },
      } as never,
      config: { actorId: 'operator' } as never,
      graph: EMPTY,
      blackboard: BLACKBOARD,
      skills: [],
      scope: { kind: 'graph' },
      instruction: '给这个步骤选一个便宜点的模型',
      modelContext: MODEL_CONTEXT,
    });

    expect(captured).toContain('模型选择');
    expect(captured).toContain('极速语言模型');
    expect(captured).toContain('fast-wire');
    expect(captured).toContain('上下文 128000 tokens');
    expect(captured).toContain('（默认）');
    expect(captured).toContain('当前各步骤已绑定的模型槽位');
    expect(captured).not.toContain('apiKey');
    expect(captured).not.toContain('baseUrl');
  });

  it('shows the existing bindings and who chose them, so a locked slot is visible', () => {
    const graph = graphWithModels({
      llm: { modelId: 'model-llm-fast', source: 'user_selected' },
    });
    const result = inspectWorkflow({
      graph,
      blackboard: BLACKBOARD,
      revision: 2,
      skills: [],
      scope: { kind: 'graph' },
    }) as { nodes: Array<{ id: string; models?: Record<string, { modelId?: string; source: string }> }> };

    expect(result.nodes.find((node) => node.id === 'write-note')?.models).toEqual({
      llm: { modelId: 'model-llm-fast', source: 'user_selected' },
    });
    // Nothing about a binding is a credential: an id and a source label only.
    const text = JSON.stringify(result);
    for (const forbidden of CREDENTIAL_WORDS) expect(text).not.toContain(forbidden);
  });
});

describe('list_models tool', () => {
  it('returns the allow-list projection with no credential field', () => {
    const result = listModelsForAgent(DESCRIPTORS);

    expect(result.models.map((model) => model.modelId)).toEqual([
      'model-llm-fast',
      'model-llm-vision',
      'model-image',
    ]);
    expect(result.models[0]).toEqual({
      modelId: 'model-llm-fast',
      displayName: '极速语言模型',
      modelKey: 'fast-wire',
      kind: 'llm',
      providerName: '快速渠道',
      vision: 'false',
      contextWindow: 128000,
      purposeNote: '写短文、抽取字段',
      isDefault: true,
    });
    const text = JSON.stringify(result);
    for (const forbidden of CREDENTIAL_WORDS) expect(text).not.toContain(forbidden);
  });

  it('filters by kind and is registered as a read-only tool', () => {
    expect(listModelsForAgent(DESCRIPTORS, 'image').models.map((model) => model.modelId)).toEqual([
      'model-image',
    ]);

    const tools = createWorkflowAgentTools({
      graph: EMPTY,
      blackboard: BLACKBOARD,
      revision: 1,
      skills: [],
      scope: { kind: 'graph' },
      models: DESCRIPTORS,
    } as ChatSnapshot);
    expect(tools['list_models']).toBeDefined();
  });
});

describe('agent-originated model writes', () => {
  it('drops a user_selected slot whole but keeps the rest of the same updateStep', () => {
    const graph = graphWithModels({
      llm: { modelId: 'model-llm-fast', source: 'user_selected' },
    });
    const mutations: GraphMutation[] = [
      {
        kind: 'updateStep',
        nodeId: 'write-note',
        patch: {
          label: '改写后的文案步骤',
          models: { llm: { modelId: 'model-llm-vision', source: 'agent_recommended' } },
        },
      },
    ];

    const resolved = resolveAgentModelMutations(graph, mutations, MODEL_CONTEXT.index);

    expect(resolved.notices).toHaveLength(1);
    expect(resolved.notices[0]).toContain('手动指定');
    expect(resolved.notices[0]).toContain('本次未改动它的模型');
    const patch = (resolved.mutations[0] as Extract<GraphMutation, { kind: 'updateStep' }>).patch;
    expect(patch.label).toBe('改写后的文案步骤');
    expect(patch.models).toBeUndefined();
  });

  it('drops an unknown model id and a kind mismatch instead of failing the batch', () => {
    const graph = graphWithModels(undefined);
    const mutations: GraphMutation[] = [
      agentUpdateStep('write-note', {
        models: {
          llm: { modelId: 'model-tts' },
          image: { modelId: 'model-does-not-exist' },
        },
      }),
    ];

    const stripped = stripAgentModelSlots(graph, mutations, MODEL_CONTEXT.index);

    expect(stripped.notices).toHaveLength(2);
    expect(stripped.notices.join('\n')).toContain('不能绑定');
    expect(stripped.notices.join('\n')).toContain('不存在');
    expect(
      (stripped.mutations[0] as Extract<GraphMutation, { kind: 'updateStep' }>).patch.models,
    ).toBeUndefined();
  });

  it('stamps agent_recommended explicitly, whatever source the agent claimed', () => {
    const graph = graphWithModels(undefined);
    const stripped = stripAgentModelSlots(
      graph,
      [
        {
          kind: 'updateStep',
          nodeId: 'write-note',
          patch: { models: { llm: { modelId: 'model-llm-vision', source: 'user_selected' } } },
        },
      ],
      MODEL_CONTEXT.index,
    );

    const models = (stripped.mutations[0] as Extract<GraphMutation, { kind: 'updateStep' }>).patch
      .models;
    // An agent may not speak for the operator, and an *omitted* source would be read as the
    // operator's own choice by the client-side apply — so the server writes the label itself.
    expect(models).toEqual({ llm: { modelId: 'model-llm-vision', source: 'agent_recommended' } });
  });

  it('drops one mutation’s models as the fallback remedy for an escaped rejection', () => {
    // The pre-pass normalizes every slot it can see, so a model rejection is a safety net rather
    // than the common path. Its remedy is unit-tested directly: drop the *one* offending
    // mutation's `models` patch, keep every other edit in the batch, and say so in Chinese.
    const edit = agentUpdateStep('write-note', {
      label: '改名',
      models: { llm: { modelId: 'model-llm-vision' } },
    });
    const other = agentUpdateStep('write-note', { label: '另一个改动' });
    const error = new MutationError(
      edit,
      '步骤「write-note」的模型已由用户手动指定，主 Agent 不能更改这个模型槽位',
      'user_selected_protected',
    );

    const remedy = dropRejectedModelPatch([edit, other], error);

    expect(remedy?.mutations).toHaveLength(2);
    expect((remedy?.mutations[0] as Extract<GraphMutation, { kind: 'updateStep' }>).patch).toEqual({
      label: '改名',
    });
    expect(remedy?.mutations[1]).toEqual(other);
    expect(remedy?.notice).toContain('本次未改动它的模型');

    // An error the remedy cannot fix (a non-model code, or a mutation with no models patch)
    // stays an error instead of being swallowed.
    expect(
      dropRejectedModelPatch([edit], new MutationError(edit, 'node missing')),
    ).toBeNull();
    expect(
      dropRejectedModelPatch(
        [other],
        new MutationError(other, 'node missing', 'user_selected_protected'),
      ),
    ).toBeNull();
  });

  it('keeps an operator-chosen model, lands the rest of the edit, and says so', async () => {
    const graph = graphWithModels({
      llm: { modelId: 'model-llm-fast', source: 'user_selected' },
    });
    const result = await proposeMutations({
      llmGateway: gatewayReplying([
        agentUpdateStep('write-note', {
          label: '改写后的文案步骤',
          models: { llm: { modelId: 'model-llm-vision' } },
        }),
      ]) as never,
      config: { actorId: 'operator' } as never,
      graph,
      blackboard: BLACKBOARD,
      skills: [],
      scope: { kind: 'graph' },
      instruction: '换成更强的模型并改个名字',
      modelContext: MODEL_CONTEXT,
    });

    const applied = applyMutations(graph, result.mutations, {
      origin: 'agent',
      modelIndex: MODEL_CONTEXT.index as NonNullable<AgentModelContext['index']>,
    }).graph;

    const step = stepOf(applied, 'write-note');
    expect(step.label).toBe('改写后的文案步骤');
    expect(step.models).toEqual({ llm: { modelId: 'model-llm-fast', source: 'user_selected' } });
    expect(result.conflicts.some((conflict) => conflict.includes('本次未改动它的模型'))).toBe(true);
  });

  it('stamps a first-time agent recommendation as agent_recommended, outcome and all', async () => {
    const graph = graphWithModels(undefined);
    const result = await proposeMutations({
      llmGateway: gatewayReplying([
        agentUpdateStep('write-note', { models: { llm: { modelId: 'model-llm-vision' } } }),
      ]) as never,
      config: { actorId: 'operator' } as never,
      graph,
      blackboard: BLACKBOARD,
      skills: [],
      scope: { kind: 'graph' },
      instruction: '这个步骤要看图，换个能看图的模型',
      modelContext: MODEL_CONTEXT,
    });

    const mutations = result.mutations as GraphMutation[];
    // The label travels in the mutation, not only in the server's own apply: the operator's
    // client is the one that persists it, so the mutation itself must carry it.
    expect((mutations[0] as Extract<GraphMutation, { kind: 'updateStep' }>).patch.models).toEqual({
      llm: { modelId: 'model-llm-vision', source: 'agent_recommended' },
    });

    const applied = applyMutations(graph, mutations, {
      origin: 'agent',
      modelIndex: MODEL_CONTEXT.index as NonNullable<AgentModelContext['index']>,
    }).graph;

    expect(stepOf(applied, 'write-note').models).toEqual({
      llm: { modelId: 'model-llm-vision', source: 'agent_recommended' },
    });
  });

  it('hands the client stamped mutations, never sourceless ones, from the chat tool', () => {
    const graph = graphWithModels(undefined);
    const snapshot: ChatSnapshot = {
      graph,
      blackboard: BLACKBOARD,
      revision: 5,
      skills: [],
      scope: { kind: 'graph' },
      modelIndex: MODEL_CONTEXT.index,
    };

    const result = proposeWorkflowChanges(snapshot, '选一个能看图的模型', [
      agentUpdateStep('write-note', { models: { llm: { modelId: 'model-llm-vision' } } }),
    ]);

    expect(result.ok).toBe(true);
    // The chat tool returns the mutations the client will post to `/workbench/mutations`, so the
    // recommendation has to be labelled here — the client's origin is the operator's.
    expect(
      (result.mutations?.[0] as Extract<GraphMutation, { kind: 'updateStep' }> | undefined)?.patch
        .models,
    ).toEqual({ llm: { modelId: 'model-llm-vision', source: 'agent_recommended' } });
    expect(result.notices).toBeUndefined();
  });

  it('does the same inside the chat proposal tool and reports the notice to the panel', () => {
    const graph = graphWithModels({
      llm: { modelId: 'model-llm-fast', source: 'user_selected' },
    });
    const snapshot: ChatSnapshot = {
      graph,
      blackboard: BLACKBOARD,
      revision: 5,
      skills: [],
      scope: { kind: 'graph' },
      modelIndex: MODEL_CONTEXT.index,
    };

    const result = proposeWorkflowChanges(snapshot, '换模型', [
      agentUpdateStep('write-note', {
        label: '新标签',
        models: { llm: { modelId: 'model-llm-vision' } },
      }),
    ]);

    expect(result.ok).toBe(true);
    expect(result.notices?.[0]).toContain('本次未改动它的模型');
    expect(result.conflicts).toContain(result.notices?.[0]);
    const mutation = result.mutations?.[0] as
      | Extract<GraphMutation, { kind: 'updateStep' }>
      | undefined;
    expect(mutation?.patch.label).toBe('新标签');
    expect(mutation?.patch.models).toBeUndefined();
  });
});

/**
 * The client's own apply path, end to end.
 *
 * The proposal never persists itself: the operator's browser posts the mutations to
 * `/workbench/mutations`, where `origin` defaults to `'user'`. A slot that does not declare its
 * source explicitly is therefore stamped `user_selected` there — which is why these tests go
 * through `mutateDraft` (the exact function behind that route) instead of applying server-side.
 */
interface ClientApplyHarness {
  deps: Dependencies;
  saved: GraphIR[];
}

function clientApplyHarness(graph: GraphIR, revision = 4): ClientApplyHarness {
  const saved: GraphIR[] = [];
  let current = {
    graph,
    blackboard: BLACKBOARD,
    positions: {},
    revision,
    canUndo: false,
    canRedo: false,
  };
  const workbench = {
    async load() {
      return current;
    },
    async save(params: { baseRevision: number; graph: GraphIR; blackboard: never }) {
      if (params.baseRevision !== current.revision) {
        return { ok: false as const, revision: current.revision };
      }
      current = {
        ...current,
        graph: params.graph,
        blackboard: params.blackboard,
        revision: current.revision + 1,
      };
      saved.push(params.graph);
      return { ok: true as const, revision: current.revision, canUndo: true, canRedo: false };
    },
    async canUndo() {
      return saved.length > 0;
    },
    async canRedo() {
      return false;
    },
  };
  const deps = {
    config: { workspaceId: 'ws-test' },
    workbench,
    // `mutateDraft` resolves an absent graphId through the registry, so `latest` has to answer.
    workflows: {
      async latest() {
        return { workspaceId: 'ws-test', graphId: graph.graphId, name: graph.graphId };
      },
    },
    writeSkillPackage: async () => {},
  } as unknown as Dependencies;
  return { deps, saved };
}

/** Apply a proposal exactly the way the operator's browser does: no origin, no model index. */
async function applyAsClientBatch(
  harness: ClientApplyHarness,
  baseRevision: number,
  mutations: GraphMutation[],
): Promise<{ graph: GraphIR }> {
  return await mutateDraft(harness.deps, { mutations, baseRevision });
}

describe('the client apply path keeps the agent’s recommendation a recommendation', () => {
  it('persists an agent-recommended language model as agent_recommended, not user_selected', async () => {
    const graph = graphWithModels(undefined);
    const proposal = await proposeMutations({
      llmGateway: gatewayReplying([
        agentUpdateStep('write-note', { models: { llm: { modelId: 'model-llm-vision' } } }),
      ]) as never,
      config: { actorId: 'operator' } as never,
      graph,
      blackboard: BLACKBOARD,
      skills: [],
      scope: { kind: 'graph' },
      instruction: '这个步骤要看图，换个能看图的模型',
      modelContext: MODEL_CONTEXT,
    });

    const harness = clientApplyHarness(graph);
    const applied = await applyAsClientBatch(harness, 4, proposal.mutations as GraphMutation[]);

    // The persisted draft is what a later agent edit will read; a `user_selected` here would
    // lock the slot for good.
    expect(stepOf(harness.saved.at(-1) as GraphIR, 'write-note').models).toEqual({
      llm: { modelId: 'model-llm-vision', source: 'agent_recommended' },
    });
    expect(stepOf(applied.graph, 'write-note').models).toEqual({
      llm: { modelId: 'model-llm-vision', source: 'agent_recommended' },
    });
  });

  it('keeps an operator-chosen slot untouched while the rest of the edit lands', async () => {
    const graph = graphWithModels({
      llm: { modelId: 'model-llm-fast', source: 'user_selected' },
    });
    const proposal = await proposeMutations({
      llmGateway: gatewayReplying([
        agentUpdateStep('write-note', {
          label: '改写后的文案步骤',
          models: { llm: { modelId: 'model-llm-vision' } },
        }),
      ]) as never,
      config: { actorId: 'operator' } as never,
      graph,
      blackboard: BLACKBOARD,
      skills: [],
      scope: { kind: 'graph' },
      instruction: '换个模型并改名',
      modelContext: MODEL_CONTEXT,
    });

    // Omitted at construction time, never handed to the client to be dropped later.
    expect(
      (proposal.mutations[0] as Extract<GraphMutation, { kind: 'updateStep' }>).patch.models,
    ).toBeUndefined();

    const harness = clientApplyHarness(graph);
    await applyAsClientBatch(harness, 4, proposal.mutations as GraphMutation[]);

    const step = stepOf(harness.saved.at(-1) as GraphIR, 'write-note');
    expect(step.label).toBe('改写后的文案步骤');
    expect(step.models).toEqual({ llm: { modelId: 'model-llm-fast', source: 'user_selected' } });
    expect(proposal.conflicts.some((conflict) => conflict.includes('本次未改动它的模型'))).toBe(
      true,
    );
  });

  it('stamps a recommended model on a step the agent creates in the same batch', async () => {
    // `addStep` copies its node verbatim — `applyMutations` never stamps a binding there, so the
    // batch itself has to carry the source or the new step's slot stays sourceless forever.
    const createProposal = PROPOSAL.map((mutation) =>
      mutation.kind === 'addStep'
        ? {
            kind: 'addStep' as const,
            // Raw model output: no `source`, exactly as the prompt requires it to be omitted.
            node: {
              ...mutation.node,
              models: { llm: { modelId: 'model-llm-vision' } } as unknown as StepNode['models'],
            },
          }
        : mutation,
    );
    const proposal = await proposeMutations({
      llmGateway: gatewayReplying(createProposal) as never,
      config: { actorId: 'operator' } as never,
      graph: EMPTY,
      blackboard: BLACKBOARD,
      skills: [],
      scope: { kind: 'graph' },
      instruction: '搭一条要看得懂图片的文案流程',
      modelContext: MODEL_CONTEXT,
    });

    const created = proposal.mutations.find((mutation) => mutation.kind === 'addStep') as
      | Extract<GraphMutation, { kind: 'addStep' }>
      | undefined;
    expect(created?.node.models).toEqual({
      llm: { modelId: 'model-llm-vision', source: 'agent_recommended' },
    });

    const harness = clientApplyHarness(EMPTY);
    await applyAsClientBatch(harness, 4, proposal.mutations as GraphMutation[]);

    expect(stepOf(harness.saved.at(-1) as GraphIR, 'write-note').models).toEqual({
      llm: { modelId: 'model-llm-vision', source: 'agent_recommended' },
    });
  });
});

describe('loadAgentModelContext', () => {
  it('builds both the allow-list and the index, and degrades instead of failing', async () => {
    const loaded = await loadAgentModelContext({
      listForAgent: async () => DESCRIPTORS,
      listModels: async () => DESCRIPTORS.map((model) => viewOf(model)),
    });
    expect(loaded.descriptors).toHaveLength(3);
    expect(loaded.index?.byId.get('model-llm-vision')?.kind).toBe('llm');
    expect(loaded.index?.byKey.get('vision-wire')?.modelId).toBe('model-llm-vision');

    // A catalogue that throws, or one built before `listModels` existed, must not sink a prompt.
    const broken = await loadAgentModelContext({
      listForAgent: async () => {
        throw new Error('db down');
      },
    });
    expect(broken).toEqual({ descriptors: [] });
    expect(await loadAgentModelContext(undefined)).toEqual({ descriptors: [] });
  });
});