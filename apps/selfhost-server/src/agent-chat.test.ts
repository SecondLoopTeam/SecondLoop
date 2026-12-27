import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import {
  createEnvModelCatalog,
  encryptSecret,
  clearRunSecrets,
  registerRunSecret,
  type SelfhostModelCatalog,
} from '@secondloop/adapters-selfhost';
import { allowsMetaSkill, applyMutations, buildSharedContextForAgent } from '@secondloop/core';
import type {
  GraphIR,
  GraphMutation,
  ModelTarget,
  ProvenanceSkill,
  SkillSummary,
  StepNode,
} from '@secondloop/core';
import type { Dependencies } from './deps.js';
import { createApiRoutes } from './routes.js';
import {
  inspectWorkflow,
  listSkillsForAgent,
  lastUserTextFromMessages,
  humanizeAgentError,
  parseAgentScope,
  proposeWorkflowChanges,
  registerAgentChat,
  safeAdvancedParams,
  buildSystemPrompt,
  createWorkflowAgentTools,
  logAgentError,
  validateMutationStructure,
  type ChatSnapshot,
} from './agent-chat.js';
import {
  GRAPH_MUTATION_EXAMPLE,
  GRAPH_MUTATION_KINDS,
  GRAPH_MUTATION_SHAPES,
  ITEM_EXECUTION_GUIDANCE,
  OBJECTIVE_FIDELITY_RULES,
} from './graph-mutation-contract.js';
import { PRIVATE_STEP_TUNING_RULES, REQUIRED_FIELDS_CONTRACT_RULES } from './agent.js';

/**
 * The streaming agent's two halves are tested separately.
 *
 * The tools are pure functions over a graph snapshot, so they are exercised directly — the
 * interesting behaviour (validation failure feeding the model a correction, out-of-scope
 * conflicts, baseRevision) lives there. The route is exercised through Hono against a real
 * OpenAI-compatible SSE stub, which proves the streaming plumbing (message conversion, the
 * `toUIMessageStreamResponse` framing) without spending model quota.
 */

const EMPTY: GraphIR = {
  graphId: 'graph-test',
  version: 1,
  nodes: [],
  edges: [],
  blackboardSchemaVersion: 1,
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
    node: { id: 'note', nodeType: 'artifact', label: '文案', dataType: { media: 'json', cardinality: 'single' } },
  },
  { kind: 'connect', edge: { source: 'brief', target: 'write-note', slot: 'brief' } },
  { kind: 'connect', edge: { source: 'write-note', target: 'note', slot: 'note' } },
];

function snapshot(overrides: Partial<ChatSnapshot> = {}): ChatSnapshot {
  return {
    graph: EMPTY,
    blackboard: { entries: {}, assetUris: {}, version: 1, contentHash: '' },
    revision: 7,
    skills: [],
    scope: { kind: 'graph' },
    ...overrides,
  };
}

describe('inspect_workflow', () => {
  it('reports nodes, edges, revision and diagnostics', () => {
    const result = inspectWorkflow(snapshot()) as {
      revision: number;
      nodes: unknown[];
      edges: unknown[];
      diagnostics: unknown[];
    };
    expect(result.revision).toBe(7);
    expect(result.nodes).toEqual([]);
    expect(result.edges).toEqual([]);
    expect(Array.isArray(result.diagnostics)).toBe(true);
  });
});

describe('inspect_workflow shared settings', () => {
  const SHARED_BLACKBOARD = {
    version: 2,
    contentHash: 'x',
    entries: { brandTone: '科技极客', dbPassword: 'hunter2' },
    assetUris: {},
    params: [
      { key: 'brandTone', secret: false },
      { key: 'dbPassword', secret: true },
    ],
    secretRefs: { dbPassword: { vaultId: 'v1', version: 2, filled: true } },
    assets: [{ slotId: 'logo', name: '品牌 Logo', purpose: '配图', uploaded: false }],
  };

  it('returns a unified shared context that never leaks a secret plaintext', () => {
    const result = inspectWorkflow(
      snapshot({ blackboard: SHARED_BLACKBOARD as never }),
    ) as {
      sharedContext: {
        params: Array<Record<string, unknown>>;
        assets: Array<Record<string, unknown>>;
        summary: string;
        usageGuide: string;
      };
      blackboard: { entries: Record<string, unknown> };
    };

    const pwd = result.sharedContext.params.find((param) => param.key === 'dbPassword');
    // Secret surfaces only as key + secret + filled — never the value.
    expect(pwd).toMatchObject({ key: 'dbPassword', secret: true, filled: true });
    expect(pwd).not.toHaveProperty('value');
    const tone = result.sharedContext.params.find((param) => param.key === 'brandTone');
    expect(tone).toMatchObject({ key: 'brandTone', secret: false, value: '科技极客' });
    // A pending asset slot is surfaced so the model knows to use it.
    expect(result.sharedContext.assets.find((asset) => asset.name === '品牌 Logo')).toMatchObject({
      uploaded: false,
    });
    // The literal secret value is nowhere in the tool payload, including the backward-compat
    // `blackboard.entries` view (normalisation drops a secret key from entries).
    expect(JSON.stringify(result)).not.toContain('hunter2');
    expect(result.blackboard.entries).not.toHaveProperty('dbPassword');
    // The unified view carries the reference syntax the model must use.
    expect(result.sharedContext.usageGuide).toContain('{{param:key}}');
  });

  it('buildSystemPrompt embeds the draft shared-settings summary without plaintext', () => {
    const shared = buildSharedContextForAgent(SHARED_BLACKBOARD as never);
    const prompt = buildSystemPrompt({ kind: 'graph' }, [], shared);
    expect(prompt).toContain('brandTone');
    expect(prompt).toContain('科技极客');
    expect(prompt).toContain('dbPassword');
    expect(prompt).not.toContain('hunter2');
    expect(prompt).toContain('{{param:key}}');
  });
});

describe('list_skills', () => {
  it('projects the skill palette and its port contract', () => {
    const skills: SkillSummary[] = [
      {
        uri: 'skill://note-writer',
        name: 'note-writer',
        description: '写小红书图文',
        role: 'business',
        allowedTools: [],
        executionTier: 'fast',
        inputs: [{ slot: 'brief', label: 'Brief', required: true, dataType: { media: 'markdown', cardinality: 'single' } }],
        outputs: [{ slot: 'note', label: 'Note', required: true, dataType: { media: 'json', cardinality: 'single' } }],
        configSchema: [
          {
            key: 'objective',
            label: 'Objective',
            type: 'string',
            required: false,
            default: '写一篇图文',
            description: 'What the operator wants to accomplish.',
          },
        ],
      },
    ];
    const result = listSkillsForAgent(skills) as {
      skills: Array<{
        name: string;
        skillVersion: string;
        inputs: Array<Record<string, unknown>>;
        outputs: Array<Record<string, unknown>>;
        configKeys: Array<Record<string, unknown>>;
      }>;
    };
    expect(result.skills[0]?.name).toBe('note-writer');
    expect(result.skills[0]?.skillVersion).toBe('1.0.0');
    // Config keys carry type/default/description so the model never guesses their shape.
    expect(result.skills[0]?.configKeys).toEqual([
      {
        key: 'objective',
        type: 'string',
        required: false,
        default: '写一篇图文',
        description: 'What the operator wants to accomplish.',
      },
    ]);
    // Ports must be full PortSpec objects the model can copy verbatim into a step.
    expect(result.skills[0]?.inputs[0]).toEqual({
      slot: 'brief',
      label: 'Brief',
      required: true,
      dataType: { media: 'markdown', cardinality: 'single' },
    });
    expect(result.skills[0]?.outputs[0]).toEqual({
      slot: 'note',
      label: 'Note',
      required: true,
      dataType: { media: 'json', cardinality: 'single' },
    });
  });
});

describe('propose_workflow_changes', () => {
  it('returns the validated batch with counts and baseRevision on success', () => {
    const result = proposeWorkflowChanges(snapshot(), '搭一条图文流水线', PROPOSAL);

    expect(result.ok).toBe(true);
    expect(result.baseRevision).toBe(7);
    expect(result.addedNodes).toEqual(['brief', 'write-note', 'note']);
    expect(result.addedEdges?.length).toBe(2);
    expect(result.conflicts).toEqual([]);
    expect(result.mutations?.length).toBe(PROPOSAL.length);
  });

  it('rejects an empty batch so the model tries again', () => {
    const result = proposeWorkflowChanges(snapshot(), '什么也没改', []);
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/mutations 为空|没有可应用的修改/u);
  });

  it('reports a connect to a nonexistent node instead of silently dropping it', () => {
    const result = proposeWorkflowChanges(snapshot(), '连一个不存在的节点', [
      PROPOSAL[0] as GraphMutation,
      { kind: 'connect', edge: { source: 'brief', target: 'ghost', slot: 'brief' } },
    ]);
    // The dangling connect is sanitised away, leaving only the artifact — which is still a
    // legal graph, so this is a success that simply did not add the bad edge.
    expect(result.ok).toBe(true);
    expect(result.addedNodes).toEqual(['brief']);
    expect(result.addedEdges).toEqual([]);
  });

  it('fails a proposal whose own scope becomes type-incompatible', () => {
    // add a step that declares a json input, then wire a markdown artifact into it.
    const broken: GraphMutation[] = [
      PROPOSAL[0] as GraphMutation,
      {
        kind: 'addStep',
        node: {
          id: 'needs-json',
          nodeType: 'step',
          label: '需要 JSON',
          kind: 'light',
          executionTier: 'fast',
          lightSpec: { mode: 'inline_prompt', prompt: 'x' },
          inputs: [
            { slot: 'in', label: 'In', required: true, dataType: { media: 'json', cardinality: 'single' } },
          ],
          outputs: [],
          config: {},
          budget: { maxTokens: 1024 },
        },
      },
      { kind: 'connect', edge: { source: 'brief', target: 'needs-json', slot: 'in' } },
    ];
    const result = proposeWorkflowChanges(snapshot(), '类型不匹配', broken);
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/未通过校验/u);
  });

  it('blocks graph-level verbs under a node-scoped proposal', () => {
    const nodeScope = snapshot({ scope: { kind: 'node', nodeId: 'write-note', mode: 'design' } });
    const graphLevel: GraphMutation[] = [
      PROPOSAL[0] as GraphMutation, // addArtifact
      { kind: 'setBlackboard', entries: { topic: 'x' } },
    ];
    const result = proposeWorkflowChanges(nodeScope, '越权', graphLevel);
    expect(result.ok).toBe(false);
    expect(result.mutations).toBeUndefined();
  });

  it('reports the current revision in the scope so callers can build a base', () => {
    const nodeScope = snapshot({ scope: { kind: 'node', nodeId: 'write-note', mode: 'design' } });
    const result = inspectWorkflow(nodeScope) as { scope: { kind: string; nodeId?: string } };
    expect(result.scope.kind).toBe('node');
    expect(result.scope.nodeId).toBe('write-note');
  });
});

describe('GraphMutation contract is in the prompt and the tool description', () => {
  it('the system prompt spells out the exact kinds and node/edge shapes', () => {
    const prompt = buildSystemPrompt({ kind: 'graph' });
    for (const keyword of ['kind', 'addArtifact', 'addStep', 'nodeType', 'connect', 'edge']) {
      expect(prompt).toContain(keyword);
    }
    // The wrong field name and the right one must BOTH be present (not "or").
    expect(prompt).toContain('artifactType');
    expect(prompt).toContain('dataType');
  });

  it('the system prompt renders the same objective fidelity rules as the one-shot prompt', () => {
    const prompt = buildSystemPrompt({ kind: 'graph' });
    expect(prompt).toContain(OBJECTIVE_FIDELITY_RULES.join('\n'));
  });

  it('the system prompt renders the shared requiredFields port contract', () => {
    const prompt = buildSystemPrompt({ kind: 'graph' });
    expect(prompt).toContain(REQUIRED_FIELDS_CONTRACT_RULES.join('\n'));
    expect(prompt).toContain('videos[].link');
    expect(prompt).toContain('inputs[].dataType.requiredFields');
    expect(prompt).toContain('outputs[].dataType.requiredFields');
  });

  it('documented shapes cover every declared kind', () => {
    const shapes = GRAPH_MUTATION_SHAPES.join('\n');
    for (const kind of GRAPH_MUTATION_KINDS) {
      expect(shapes).toContain(`"kind":"${kind}"`);
    }
  });

  it('the propose_workflow_changes description repeats the contract', () => {
    const tools = createWorkflowAgentTools(snapshot()) as Record<
      string,
      { description: string }
    >;
    const description = tools['propose_workflow_changes']?.description ?? '';
    for (const keyword of ['kind', 'addArtifact', 'addStep', 'nodeType', 'connect', 'edge']) {
      expect(description).toContain(keyword);
    }
  });

  it('keeps post-proposal prose about the change itself, not card position or button instructions', () => {
    const prompt = buildSystemPrompt({ kind: 'graph' });
    expect(prompt).toContain('围绕修改内容本身');
    expect(prompt).toContain('不要写卡片所在方位');
    expect(prompt).toContain('界面按钮本身就是引导');
  });

  it('documents the same summary rule on the propose_workflow_changes tool schema', () => {
    const tools = createWorkflowAgentTools(snapshot()) as Record<string, unknown>;
    const tool = tools['propose_workflow_changes'] as {
      inputSchema?: { shape?: Record<string, { description?: string }> };
    };
    const description = tool.inputSchema?.shape?.summary?.description ?? '';
    expect(description).toContain('只描述修改内容本身');
    expect(description).toContain('不要写卡片方位或操作指引');
  });

  it('the documented minimal example is a clean, self-contained build', () => {
    const result = proposeWorkflowChanges(snapshot(), '最小示例', GRAPH_MUTATION_EXAMPLE);
    expect(result.ok).toBe(true);
    expect(result.addedNodes).toEqual(['topic', 'write-copy', 'copy']);
    expect(result.addedEdges?.length).toBe(2);
  });
});

describe('structural validation names the exact defect', () => {
  const cases: Array<[string, unknown[], RegExp]> = [
    ['op instead of kind', [{ op: 'addArtifact' }], /第 1 条.*缺少必填字段 "kind".*op/u],
    ['type instead of kind', [{ type: 'addStep' }], /第 1 条.*kind.*type/u],
    ['addStep without node', [{ kind: 'addStep', id: 's1' }], /第 1 条 addStep 必须包含 node 对象/u],
    ['connect without edge', [{ kind: 'connect' }], /第 1 条 connect 必须包含 edge 对象/u],
    [
      'unknown kind',
      [{ kind: 'addNode' }],
      /第 1 条的 kind "addNode" 不合法.*addArtifact/u,
    ],
    [
      'flattened node (nodeType on top level)',
      [{ kind: 'addArtifact', id: 'a1', nodeType: 'artifact' }],
      /第 1 条 addArtifact 必须包含 node 对象/u,
    ],
  ];

  it.each(cases)('reports %s without leaking a JS error or a false 越权', (_label, mutations, pattern) => {
    const result = proposeWorkflowChanges(snapshot(), 'x', mutations);
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(pattern);
    // The old behaviour: a raw TypeError or the misleading "mutations 为空或越权".
    expect(result.error).not.toMatch(/Cannot read propert|mutations 为空|越权/u);
  });

  it('rejects a graph-level verb submitted under a node scope with a clear message', () => {
    const nodeScope = snapshot({ scope: { kind: 'node', nodeId: 'write-note', mode: 'design' } });
    const result = proposeWorkflowChanges(nodeScope, '越权', [
      { kind: 'setBlackboard', entries: { topic: 'x' } },
    ]);
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/单节点模式/u);
    expect(result.mutations).toBeUndefined();
  });

  it('never leaks a raw TypeError when a node is missing its contract fields', () => {
    // A step without `inputs`/`outputs`/`budget` used to slip to `validateGraph`; the
    // shallow structural check must name the missing field in Chinese, never leak a JS error.
    const broken = [
      {
        kind: 'addStep',
        node: {
          id: 's1',
          nodeType: 'step',
          label: 'x',
          kind: 'light',
          executionTier: 'fast',
          lightSpec: { mode: 'inline_prompt', prompt: 'x' },
        },
      },
    ];
    const result = proposeWorkflowChanges(snapshot(), 'x', broken);
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/addStep 的 node\.(inputs|outputs) 必须是数组/u);
    expect(result.error).not.toMatch(/Cannot read propert/u);
  });

  // One fully-valid sample per legal kind. Every one must pass the structural check.
  const VALID_BY_KIND: Record<string, unknown> = {
    addArtifact: {
      kind: 'addArtifact',
      node: {
        id: 'a1',
        nodeType: 'artifact',
        label: 'A',
        dataType: { media: 'markdown', cardinality: 'single' },
      },
    },
    addStep: {
      kind: 'addStep',
      node: {
        id: 's1',
        nodeType: 'step',
        label: 'S',
        kind: 'light',
        executionTier: 'fast',
        lightSpec: { mode: 'inline_prompt', prompt: 'x' },
        inputs: [
          { slot: 'in', label: 'In', required: true, dataType: { media: 'markdown', cardinality: 'single' } },
        ],
        outputs: [
          { slot: 'out', label: 'Out', required: true, dataType: { media: 'markdown', cardinality: 'single' } },
        ],
        config: {},
        budget: { maxTokens: 8192 },
      },
    },
    connect: { kind: 'connect', edge: { source: 'a1', target: 's1', slot: 'in' } },
    updateStep: { kind: 'updateStep', nodeId: 's1', patch: { label: 'new' } },
    updateArtifactType: {
      kind: 'updateArtifactType',
      nodeId: 'a1',
      dataType: { media: 'image', cardinality: 'single' },
    },
    setApproval: { kind: 'setApproval', nodeId: 'a1', requiresApproval: true, deliverable: false },
    setSourceInput: { kind: 'setSourceInput', nodeId: 'a1', value: 'x' },
    setBlackboard: { kind: 'setBlackboard', entries: { topic: 'x' } },
    disconnect: { kind: 'disconnect', edgeId: 'e1' },
    removeNode: { kind: 'removeNode', nodeId: 'a1' },
    forkSkillVariant: { kind: 'forkSkillVariant', nodeId: 's1', skillMarkdown: '# skill' },
    promoteVariantToSkill: { kind: 'promoteVariantToSkill', nodeId: 's1', targetSkillId: 'public' },
    exportLightToSkill: { kind: 'exportLightToSkill', nodeId: 's1', targetSkillId: 'public' },
  };

  it('accepts all 13 legal kinds', () => {
    expect(Object.keys(VALID_BY_KIND).sort()).toEqual([...GRAPH_MUTATION_KINDS].sort());
    for (const kind of GRAPH_MUTATION_KINDS) {
      expect(validateMutationStructure([VALID_BY_KIND[kind]], { kind: 'graph' })).toBeNull();
    }
  });

  const NEGATIVE_CASES: Array<[string, unknown[], RegExp]> = [
    [
      'addArtifact uses artifactType instead of dataType',
      [{ kind: 'addArtifact', node: { id: 'a1', nodeType: 'artifact', label: 'A', artifactType: 'markdown' } }],
      /不要使用 artifactType.*node\.dataType/u,
    ],
    [
      'addArtifact dataType missing cardinality',
      [{ kind: 'addArtifact', node: { id: 'a1', nodeType: 'artifact', label: 'A', dataType: { media: 'markdown' } } }],
      /addArtifact 的 node\.dataType 必须是/u,
    ],
    [
      'addStep bad node.kind',
      [{ kind: 'addStep', node: { id: 's1', nodeType: 'step', label: 'S', kind: 'agent', inputs: [], outputs: [], budget: { maxTokens: 1 } } }],
      /addStep 的 node\.kind 必须是 "skill" 或 "light"/u,
    ],
    [
      'addStep inputs not an array',
      [{ kind: 'addStep', node: { id: 's1', nodeType: 'step', label: 'S', kind: 'light', inputs: {}, outputs: [], budget: { maxTokens: 1 } } }],
      /addStep 的 node\.inputs 必须是数组/u,
    ],
    [
      'addStep budget negative maxTokens',
      [{ kind: 'addStep', node: { id: 's1', nodeType: 'step', label: 'S', kind: 'light', inputs: [], outputs: [], budget: { maxTokens: -1 } } }],
      /addStep 的 node\.budget 若提供，maxTokens 必须是非负有限数字/u,
    ],
    ['updateStep missing patch', [{ kind: 'updateStep', nodeId: 's1' }], /updateStep 必须包含 patch 对象/u],
    ['setApproval non-boolean', [{ kind: 'setApproval', nodeId: 'a1', requiresApproval: 'yes' }], /setApproval 必须包含布尔字段 requiresApproval/u],
    ['forkSkillVariant missing skillMarkdown', [{ kind: 'forkSkillVariant', nodeId: 's1' }], /forkSkillVariant 必须包含非空字符串 skillMarkdown/u],
    [
      'promoteVariantToSkill missing targetSkillId',
      [{ kind: 'promoteVariantToSkill', nodeId: 's1' }],
      /promoteVariantToSkill 必须包含非空字符串 targetSkillId/u,
    ],
    [
      'exportLightToSkill missing targetSkillId',
      [{ kind: 'exportLightToSkill', nodeId: 's1' }],
      /exportLightToSkill 必须包含非空字符串 targetSkillId/u,
    ],
    [
      'setBlackboard entries not an object',
      [{ kind: 'setBlackboard', entries: 'x' }],
      /setBlackboard 的 entries 必须是键值对对象/u,
    ],
    [
      'setBlackboard params not an array',
      [{ kind: 'setBlackboard', params: {} }],
      /setBlackboard 的 params 必须是数组/u,
    ],
    [
      'setBlackboard duplicate param keys',
      [{ kind: 'setBlackboard', params: [
        { key: 'a', secret: false },
        { key: 'a', secret: false },
      ] }],
      /参数键名重复/u,
    ],
    [
      'setBlackboard secret value in entries',
      [{ kind: 'setBlackboard', params: [{ key: 'pwd', secret: true }], entries: { pwd: 'hunter2' } }],
      /敏感参数 "pwd" 的值不能写入 entries/u,
    ],
    [
      'setBlackboard removeKeys not an array',
      [{ kind: 'setBlackboard', removeKeys: 'x' }],
      /removeKeys 必须是字符串数组/u,
    ],
    [
      'setBlackboard assetSlots cannot be uploaded',
      [{ kind: 'setBlackboard', assetSlots: [{ slotId: 's', name: 'n', uploaded: true }] }],
      /assetSlots 只能创建待上传槽位/u,
    ],
  ];

  it.each(NEGATIVE_CASES)('rejects %s with a specific message', (_label, mutations, pattern) => {
    const error = validateMutationStructure(mutations, { kind: 'graph' });
    expect(error).not.toBeNull();
    expect(error ?? '').toMatch(pattern);
  });
});

describe('safeAdvancedParams', () => {
  it('forwards only temperature and maps reasoningEffort to the wire field', () => {
    expect(safeAdvancedParams({ temperature: 0.3, reasoningEffort: 'high' })).toEqual({
      temperature: 0.3,
      reasoning_effort: 'high',
    });
  });

  it('never lets a stored key override stream / tools / messages', () => {
    const safe = safeAdvancedParams({
      stream: false,
      tools: [{ x: 1 }],
      messages: 'x',
      temperature: 0.1,
    });
    expect(safe).toEqual({ temperature: 0.1 });
    expect(safe).not.toHaveProperty('stream');
    expect(safe).not.toHaveProperty('tools');
    expect(safe).not.toHaveProperty('messages');
  });

  it('drops values of the wrong type', () => {
    expect(safeAdvancedParams({ temperature: 'hot', reasoningEffort: 5 })).toEqual({});
  });

  it('normalises the legacy off tier to none and drops unknown strings', () => {
    expect(safeAdvancedParams({ reasoningEffort: 'off' })).toEqual({ reasoning_effort: 'none' });
    expect(safeAdvancedParams({ reasoningEffort: 'minimal' })).toEqual({
      reasoning_effort: 'minimal',
    });
    expect(safeAdvancedParams({ reasoningEffort: 'turbo' })).toEqual({});
  });
});

describe('parseAgentScope', () => {
  it('accepts the two documented shapes', () => {
    expect(parseAgentScope(undefined)).toBeUndefined();
    expect(parseAgentScope({ kind: 'graph' })).toEqual({ kind: 'graph' });
    expect(parseAgentScope({ kind: 'node', nodeId: 'n1' })).toEqual({
      kind: 'node',
      nodeId: 'n1',
      mode: 'design',
    });
    expect(parseAgentScope({ kind: 'node', nodeId: 'n1', mode: 'runtime', runId: 'r1' })).toEqual({
      kind: 'node',
      nodeId: 'n1',
      mode: 'runtime',
      runId: 'r1',
    });
  });

  it('rejects anything else', () => {
    expect(parseAgentScope({ kind: 'node' })).toBe('invalid');
    expect(parseAgentScope({ kind: 'node', nodeId: '' })).toBe('invalid');
    expect(parseAgentScope({ kind: 'other' })).toBe('invalid');
    expect(parseAgentScope('graph')).toBe('invalid');
    expect(parseAgentScope(null)).toBe('invalid');
  });

  it('accepts a subtree scope rooted at a non-empty node and never trusts editableNodeIds', () => {
    expect(
      parseAgentScope({ kind: 'subtree', rootNodeId: 'r1', editableNodeIds: ['a', 'b'] }),
    ).toEqual({ kind: 'subtree', rootNodeId: 'r1', editableNodeIds: ['a', 'b'] });
    // A subtree request without editableNodeIds is still valid: the server recomputes it.
    expect(parseAgentScope({ kind: 'subtree', rootNodeId: 'r1' })).toEqual({
      kind: 'subtree',
      rootNodeId: 'r1',
      editableNodeIds: [],
    });
    expect(parseAgentScope({ kind: 'subtree', rootNodeId: '' })).toBe('invalid');
    expect(parseAgentScope({ kind: 'subtree', rootNodeId: '   ' })).toBe('invalid');
    expect(parseAgentScope({ kind: 'subtree' })).toBe('invalid');
  });
});

describe('humanizeAgentError', () => {
  it('turns auth, rate-limit and network failures into actionable Chinese', () => {
    expect(humanizeAgentError({ statusCode: 401, message: 'x' })).toMatch(/401/u);
    expect(humanizeAgentError({ statusCode: 429, message: 'x' })).toMatch(/429/u);
    expect(humanizeAgentError(new Error('fetch failed'))).toMatch(/无法连接/u);
  });

  it('unwraps an AI_RetryError whose real 5xx lives on lastError/errors', () => {
    // The AI SDK retries internally and throws AI_RetryError with no top-level statusCode;
    // the actual failure is nested. The old code read only the top level and leaked this.
    const retryError = {
      name: 'AI_RetryError',
      message: 'Failed after 3 attempts. Last error: AI_APICallError: Internal Server Error',
      lastError: { statusCode: 500, message: 'Internal Server Error' },
      errors: [{ statusCode: 500, message: 'Internal Server Error' }],
    };
    const out = humanizeAgentError(retryError);
    expect(out).toMatch(/暂时不可用|稍后重试/u);
    expect(out).not.toMatch(/AI_|Internal Server|Failed after/iu);
  });

  it('maps a bare English 5xx string to pure Chinese with no English left', () => {
    for (const text of ['Internal Server Error', 'Bad Gateway', 'Service Unavailable', 'Gateway Timeout']) {
      const out = humanizeAgentError(new Error(text));
      expect(out).toMatch(/暂时不可用/u);
      expect(out).not.toMatch(/Internal Server|Bad Gateway|Service Unavailable|Gateway Timeout/iu);
    }
  });

  it('never echoes an unrecognised English message or raw JSON to the user', () => {
    const out = humanizeAgentError(new Error('some opaque vendor error: {"a":1}'));
    expect(out).not.toMatch(/some opaque vendor|\{/u);
    expect(out).toMatch(/Agent 模型调用失败/u);
  });
});

describe('website account connections', () => {
  const CONNECTION = {
    profileKey: 'douyin-test',
    displayName: '抖音测试号',
    host: 'www.douyin.com',
    allowedDomains: ['douyin.com', '*.douyin.com'],
    status: 'active',
  };

  it('list_skills marks a browser-capable skill and leaves a plain one false', () => {
    const skills: SkillSummary[] = [
      {
        uri: 'skill://douyin-crawl',
        name: 'douyin-crawl',
        description: '抓抖音',
        role: 'business',
        allowedTools: ['browser_goto', 'browser_snapshot'],
        executionTier: 'agentic',
        inputs: [],
        outputs: [
          { slot: 'data', label: 'Data', required: true, dataType: { media: 'json', cardinality: 'single' } },
        ],
        configSchema: [],
      },
      {
        uri: 'skill://copywriter',
        name: 'copywriter',
        description: '写文案',
        role: 'business',
        allowedTools: [],
        executionTier: 'fast',
        inputs: [],
        outputs: [
          { slot: 'copy', label: 'Copy', required: true, dataType: { media: 'text', cardinality: 'single' } },
        ],
        configSchema: [],
      },
    ];
    const result = listSkillsForAgent(skills) as {
      skills: Array<{ name: string; browser: boolean }>;
    };
    expect(result.skills.find((skill) => skill.name === 'douyin-crawl')?.browser).toBe(true);
    expect(result.skills.find((skill) => skill.name === 'copywriter')?.browser).toBe(false);
  });

  it('inspect_workflow exposes the account connections in context', () => {
    const result = inspectWorkflow(snapshot({ connections: [CONNECTION] })) as {
      accounts: Array<Record<string, unknown>>;
    };
    expect(result.accounts).toEqual([CONNECTION]);
  });

  it('buildSystemPrompt names the connections and the default-no-binding rule', () => {
    const prompt = buildSystemPrompt({ kind: 'graph' }, [CONNECTION]);
    expect(prompt).toContain('douyin-test');
    expect(prompt).toContain('抖音测试号');
    expect(prompt).toContain('browserProfileKey');
    expect(prompt).toContain('默认不绑账号');
    expect(prompt).toContain('pending_login');
    expect(prompt).toContain('config.objective');
    expect(prompt).not.toContain('Target URL 可选');
    expect(prompt).toContain('browser-agent');
    expect(prompt).not.toContain('命中上述某个站点');
  });

  it('keeps a browserProfileKey a browser step binds in the accepted proposal', () => {
    const proposal = PROPOSAL.map((mutation) =>
      mutation.kind === 'addStep'
        ? { ...mutation, node: { ...mutation.node, config: { browserProfileKey: 'douyin-test' } } }
        : mutation,
    ) as GraphMutation[];
    const result = proposeWorkflowChanges(
      snapshot({ connections: [CONNECTION] }),
      '用抖音测试号抓取',
      proposal,
    );
    expect(result.ok).toBe(true);
    const added = result.mutations?.find((mutation) => mutation.kind === 'addStep') as
      | Extract<GraphMutation, { kind: 'addStep' }>
      | undefined;
    expect(added?.node.config.browserProfileKey).toBe('douyin-test');
  });
});

/**
 * A catalogue that resolves one hand-built target and its credential.
 *
 * Only the members the chat route touches are implemented; the rest would be the settings centre.
 */
function catalogForTarget(
  target: ModelTarget,
  secret: { apiKey: string; baseUrl: string },
): SelfhostModelCatalog {
  return {
    writable: true,
    resolve: async (ref: string) =>
      ref === 'default:llm' || ref === target.modelId ? target : null,
    capabilities: async () => target.capabilities,
    ready: async () => [],
    resolveSecret: async () => secret,
  } as unknown as SelfhostModelCatalog;
}

/** A catalogue whose default llm speaks Anthropic at the loopback mock. */
function anthropicCatalog(baseUrl: string): SelfhostModelCatalog {
  const target: ModelTarget = {
    modelId: 'anthropic-model',
    providerId: 'anthropic-provider',
    providerName: 'Anthropic mock',
    modelKey: 'claude-sonnet-4-5',
    displayName: 'Claude',
    kind: 'llm',
    protocol: 'anthropic',
    capabilities: {
      vision: 'unknown',
      toolCall: true,
      reasoning: { supported: true, tiers: ['none', 'low', 'medium', 'high'] },
      inputModalities: ['text'],
      outputModalities: ['text'],
    },
    defaults: {},
    enabled: true,
  };
  return catalogForTarget(target, { apiKey: 'sk-ant-test', baseUrl });
}

/* ---------- route ---------- */

const DRAFT = {
  graph: EMPTY,
  blackboard: { entries: {}, assetUris: {}, version: 1, contentHash: '' },
  positions: {},
  revision: 3,
};

function chainDb(): Dependencies['db'] {
  const chain: Record<string, unknown> = {};
  chain['from'] = () => chain;
  chain['where'] = () => chain;
  chain['limit'] = async () => [];
  chain['then'] = (resolve: (rows: unknown[]) => unknown) => Promise.resolve([]).then(resolve);
  return { select: () => chain } as unknown as Dependencies['db'];
}

/** A db whose `limit()` resolves to the given rows — used to feed the credential resolver. */
function rowDb(rows: unknown[]): Dependencies['db'] {
  const chain: Record<string, unknown> = {};
  chain['from'] = () => chain;
  chain['where'] = () => chain;
  chain['limit'] = async () => rows;
  chain['then'] = (resolve: (value: unknown[]) => unknown) => Promise.resolve(rows).then(resolve);
  return { select: () => chain } as unknown as Dependencies['db'];
}

function makeDeps(overrides: {
  verified: boolean;
  baseUrl: string;
  apiKey: string;
  db?: Dependencies['db'];
  browserProfileStore?: Dependencies['browserProfileStore'];
  catalog?: SelfhostModelCatalog;
}): Dependencies {
  return {
    config: {
      workspaceId: 'ws-test',
      signingSecret: 'secret',
      actorId: 'operator',
      llm: { baseUrl: overrides.baseUrl, apiKey: overrides.apiKey, defaultModel: 'ux-mock' },
      imageModel: 'img',
      skillsRoot: '/definitely/not/a/skills/dir',
    },
    db: overrides.db ?? chainDb(),
    // Issue #62: the agent chat resolves its model through the catalogue. The env-only catalogue
    // is the zero-configuration path the mock upstream stands in for.
    catalog:
      overrides.catalog ??
      createEnvModelCatalog({
        baseUrl: overrides.baseUrl,
        apiKey: overrides.apiKey,
        model: 'ux-mock',
        imageModel: 'img',
      }),
    auth: { verifyRequest: async () => (overrides.verified ? { actorId: 'operator' } : null) },
    workbench: { load: async () => DRAFT },
    workflows: { latest: async () => null },
    ...(overrides.browserProfileStore === undefined
      ? {}
      : { browserProfileStore: overrides.browserProfileStore }),
  } as unknown as Dependencies;
}

function chatRequest(body: unknown): Request {
  return new Request('http://127.0.0.1/workbench/agent/chat', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

const USER_MESSAGE = {
  id: 'm1',
  role: 'user',
  parts: [{ type: 'text', text: '帮我搭一条工作流' }],
};

describe('POST /workbench/agent/chat', () => {
  let server: ReturnType<typeof createServer>;
  let anthropicServer: ReturnType<typeof createServer>;
  let baseURL = '';
  let anthropicBaseURL = '';
  let lastBody = '';

  beforeAll(async () => {
    server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        lastBody = Buffer.concat(chunks).toString('utf8');
        response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
        const chunk = (delta: object, finish: string | null): string =>
          `data: ${JSON.stringify({
            id: 'chatcmpl-test',
            object: 'chat.completion.chunk',
            created: 1,
            model: 'ux-mock',
            choices: [{ index: 0, delta, finish_reason: finish }],
          })}\n\n`;
        response.write(chunk({ role: 'assistant', content: '正在查看工作流' }, null));
        response.write(chunk({}, 'stop'));
        response.write('data: [DONE]\n\n');
        response.end();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address() as AddressInfo;
    baseURL = `http://127.0.0.1:${String(address.port)}/v1`;

    // The Anthropic wire is a different protocol on the same transport; one text block proves the
    // chat path is no longer gated on an OpenAI-only credential.
    anthropicServer = createServer((request, response) => {
      request.resume();
      request.on('end', () => {
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        const frames = [
          {
            type: 'message_start',
            message: {
              id: 'msg_chat',
              type: 'message',
              role: 'assistant',
              model: 'claude-sonnet-4-5',
              content: [],
              stop_reason: null,
              stop_sequence: null,
              usage: { input_tokens: 4, output_tokens: 1 },
            },
          },
          { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
          {
            type: 'content_block_delta',
            index: 0,
            delta: { type: 'text_delta', text: '正在查看工作流' },
          },
          { type: 'content_block_stop', index: 0 },
          {
            type: 'message_delta',
            delta: { stop_reason: 'end_turn', stop_sequence: null },
            usage: { output_tokens: 4 },
          },
          { type: 'message_stop' },
        ];
        for (const frame of frames) {
          response.write(`data: ${JSON.stringify(frame)}\n\n`);
        }
        response.end();
      });
    });
    await new Promise<void>((resolve) => anthropicServer.listen(0, '127.0.0.1', resolve));
    anthropicBaseURL = `http://127.0.0.1:${String((anthropicServer.address() as AddressInfo).port)}/v1`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await new Promise<void>((resolve) => anthropicServer.close(() => resolve()));
  });

  function app(deps: Dependencies): Hono {
    const api = new Hono();
    registerAgentChat(api, deps);
    return api;
  }

  it('answers 401 without an identity', async () => {
    const response = await app(makeDeps({ verified: false, baseUrl: baseURL, apiKey: 'k' })).request(
      chatRequest({ messages: [USER_MESSAGE] }),
    );
    expect(response.status).toBe(401);
  });

  it('answers 400 when messages is missing', async () => {
    const response = await app(makeDeps({ verified: true, baseUrl: baseURL, apiKey: 'k' })).request(
      chatRequest({ graphId: 'graph-test' }),
    );
    expect(response.status).toBe(400);
    const body = (await response.json()) as { error: string };
    expect(body.error).toBe('invalid_messages');
  });

  it('answers 400 (not a 500) for a malformed message that lacks parts', async () => {
    const response = await app(makeDeps({ verified: true, baseUrl: baseURL, apiKey: 'k' })).request(
      chatRequest({ graphId: 'graph-test', messages: [{ id: '1', role: 'user' }] }),
    );
    expect(response.status).toBe(400);
    const body = (await response.json()) as { error: string; message: string };
    expect(body.error).toBe('invalid_messages');
    expect(typeof body.message).toBe('string');
  });

  it('answers 400 for an invalid scope shape', async () => {
    const response = await app(makeDeps({ verified: true, baseUrl: baseURL, apiKey: 'k' })).request(
      chatRequest({ graphId: 'graph-test', scope: { kind: 'node' }, messages: [USER_MESSAGE] }),
    );
    expect(response.status).toBe(400);
    const body = (await response.json()) as { error: string };
    expect(body.error).toBe('invalid_scope');
  });

  it('streams an Anthropic model instead of answering unsupported_protocol', async () => {
    const response = await app(
      makeDeps({
        verified: true,
        baseUrl: '',
        apiKey: '',
        catalog: anthropicCatalog(anthropicBaseURL),
      }),
    ).request(chatRequest({ graphId: 'graph-test', messages: [USER_MESSAGE] }));

    // Issue #62 removed the old "only OpenAI-compatible is wired" 400: every protocol is live.
    expect(response.status).toBe(200);
    const body = await response.text();
    expect(body).toContain('正在查看工作流');
    expect(body).not.toContain('unsupported_protocol');
  });

  it('resumes after a cancelled turn that left an unfinished tool part', async () => {
    // The stopped turn persisted an assistant tool part with state `input-available` and no
    // result. Without `ignoreIncompleteToolCalls` this next request would throw
    // AI_MissingToolResultsError and wedge the whole conversation.
    const unfinished = {
      id: 'a1',
      role: 'assistant',
      parts: [
        { type: 'tool-inspect_workflow', toolCallId: 'c1', state: 'input-available', input: {} },
      ],
    };
    const response = await app(makeDeps({ verified: true, baseUrl: baseURL, apiKey: 'k' })).request(
      chatRequest({
        graphId: 'graph-test',
        messages: [USER_MESSAGE, unfinished, { id: 'm2', role: 'user', parts: [{ type: 'text', text: '继续' }] }],
      }),
    );
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(text).toContain('正在查看工作流');
  });

  it('answers a structured 400 when no agent credential is configured', async () => {
    const response = await app(makeDeps({ verified: true, baseUrl: '', apiKey: '' })).request(
      chatRequest({ graphId: 'graph-test', messages: [USER_MESSAGE] }),
    );
    expect(response.status).toBe(400);
    const body = (await response.json()) as { error: string; message: string };
    expect(body.error).toBe('model_not_configured');
    expect(body.message).toMatch(/模型/u);
  });

  it('sends the model defaults and ignores the legacy advancedParams blob', async () => {
    const target: ModelTarget = {
      modelId: 'agent-defaults-model',
      providerId: 'agent-defaults-provider',
      providerName: 'Agent mock',
      modelKey: 'ux-mock',
      displayName: 'Agent model',
      kind: 'llm',
      protocol: 'openai',
      capabilities: {
        vision: 'unknown',
        toolCall: true,
        reasoning: { supported: true, tiers: ['none', 'low', 'medium', 'high'] },
        inputModalities: ['text'],
        outputModalities: ['text'],
      },
      defaults: { temperature: 0.25, reasoningEffort: 'high' },
      enabled: true,
    };
    // The legacy blob may still exist in storage, but the chat no longer reads it: only the
    // model's own defaults decide sampling, so a stored `stream:false` or `tools` key can no
    // longer hijack the request.
    const db = rowDb([
      {
        provider: 'agent',
        protocol: 'openai',
        baseUrl: baseURL,
        defaultModel: 'ux-mock',
        apiKeyCiphertext: encryptSecret('secret', 'sk-test'),
        inheritAgent: false,
        advancedParamsJson: { temperature: 0.9, reasoningEffort: 'low', stream: false, tools: [] },
      },
    ]);
    const response = await app(
      makeDeps({
        verified: true,
        baseUrl: '',
        apiKey: '',
        db,
        catalog: catalogForTarget(target, { apiKey: 'sk-test', baseUrl: baseURL }),
      }),
    ).request(chatRequest({ graphId: 'graph-test', messages: [USER_MESSAGE] }));
    expect(response.status).toBe(200);
    await response.text();

    const sent = JSON.parse(lastBody) as {
      stream?: boolean;
      temperature?: number;
      reasoning_effort?: string;
      tools?: unknown[];
    };
    // The registry marks this OpenAI reasoning call `omitsTemperature: when-thinking`, so a
    // thinking turn carries the model's reasoning tier and drops its sampling temperature.
    expect(sent.temperature).toBeUndefined();
    expect(sent.reasoning_effort).toBe('high');
    // The transport's own fields are untouched by any stored blob.
    expect(sent.stream).toBe(true);
    expect(Array.isArray(sent.tools)).toBe(true);
  });

  it('streams the model reply as UI-message SSE', async () => {
    const response = await app(makeDeps({ verified: true, baseUrl: baseURL, apiKey: 'k' })).request(
      chatRequest({ graphId: 'graph-test', messages: [USER_MESSAGE] }),
    );
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('text/event-stream');

    const text = await response.text();
    expect(text).toContain('正在查看工作流');

    // The endpoint really spoke OpenAI chat completions to the stub, not something else.
    const sent = JSON.parse(lastBody) as { stream?: boolean; messages?: unknown[] };
    expect(sent.stream).toBe(true);
    expect(Array.isArray(sent.messages)).toBe(true);
  });

  it("puts the operator's real account connections into the system prompt", async () => {
    const deps = makeDeps({
      verified: true,
      baseUrl: baseURL,
      apiKey: 'k',
      browserProfileStore: {
        listProfiles: async () => [
          {
            id: 'p1',
            workspaceId: 'ws-test',
            ownerActorId: 'operator',
            profileKey: 'douyin-test',
            displayName: '抖音测试号',
            startUrl: 'https://www.douyin.com',
            allowedDomains: ['douyin.com'],
            status: 'active' as const,
            stateVersion: 0,
            updatedAt: '2026-01-01T00:00:00Z',
          },
        ],
      } as unknown as Dependencies['browserProfileStore'],
    });
    const response = await app(deps).request(
      chatRequest({ graphId: 'graph-test', messages: [USER_MESSAGE] }),
    );
    expect(response.status).toBe(200);
    await response.text();

    const sent = JSON.parse(lastBody) as {
      messages: Array<{ role?: string; content?: unknown }>;
    };
    const system = sent.messages.find((message) => message.role === 'system');
    const prompt =
      typeof system?.content === 'string' ? system.content : JSON.stringify(system?.content ?? '');
    expect(prompt).toContain('douyin-test');
    expect(prompt).toContain('抖音测试号');
  });
});

describe('POST /workbench/agent (one-shot) error contract', () => {
  it('answers structured JSON instead of a plain-text 500 when the model throws', async () => {
    const deps = {
      config: {
        workspaceId: 'ws-test',
        signingSecret: 'secret',
        actorId: 'operator',
        llm: { baseUrl: '', apiKey: '', defaultModel: 'gpt-4o-mini' },
        imageModel: 'img',
        skillsRoot: '/definitely/not/a/skills/dir',
      },
      db: chainDb(),
      auth: { verifyRequest: async () => ({ actorId: 'operator' }) },
      workbench: { load: async () => ({ ...DRAFT, revision: 0 }) },
      workflows: { latest: async () => null },
      llmGateway: {
        invokeFastNode: async () => {
          throw new Error('模型服务炸了');
        },
      },
    } as unknown as Dependencies;

    const api = createApiRoutes(deps);
    const response = await api.request(
      new Request('http://127.0.0.1/workbench/agent', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          scope: { kind: 'graph' },
          instruction: '帮我搭一条工作流',
          baseRevision: 0,
          graphId: 'graph-test',
        }),
      }),
    );

    expect(response.status).toBe(500);
    const body = (await response.json()) as { error: string; message: string };
    expect(body.error).toBe('agent_failed');
    expect(body.message).toContain('模型服务炸了');
  });
});

/* ---------- multi-step tool-calling self-correction ---------- */

/** Emit one OpenAI tool-call delta (full arguments in one chunk) and finish with tool_calls. */
function writeToolCallChunk(
  response: import('node:http').ServerResponse,
  id: string,
  name: string,
  args: unknown,
): void {
  const chunk = (delta: object, finish: string | null): string =>
    `data: ${JSON.stringify({
      id: 'chatcmpl-stub',
      object: 'chat.completion.chunk',
      created: 1,
      model: 'ux-mock',
      choices: [{ index: 0, delta, finish_reason: finish }],
    })}\n\n`;
  response.write(
    chunk(
      {
        role: 'assistant',
        tool_calls: [
          { index: 0, id, type: 'function', function: { name, arguments: JSON.stringify(args) } },
        ],
      },
      null,
    ),
  );
  response.write(chunk({}, 'tool_calls'));
  response.write('data: [DONE]\n\n');
  response.end();
}

describe('multi-step tool-calling self-correction', () => {
  it('feeds a failed proposal back to the model, then accepts the corrected one', async () => {
    const server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          messages?: Array<{ role?: string; tool_calls?: unknown[] }>;
        };
        const round = (body.messages ?? []).filter(
          (m) => m.role === 'assistant' && Array.isArray(m.tool_calls),
        ).length;
        response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
        if (round === 0) {
          // First attempt is invalid: a connect to a node that does not exist.
          writeToolCallChunk(response, 'call_bad', 'propose_workflow_changes', {
            summary: '坏方案',
            mutations: [{ kind: 'connect', edge: { source: 'brief', target: 'ghost', slot: 'brief' } }],
          });
          return;
        }
        if (round === 1) {
          writeToolCallChunk(response, 'call_good', 'propose_workflow_changes', {
            summary: '合法方案',
            mutations: PROPOSAL,
          });
          return;
        }
        const chunk = (delta: object, finish: string | null): string =>
          `data: ${JSON.stringify({
            id: 'chatcmpl-stub',
            object: 'chat.completion.chunk',
            created: 1,
            model: 'ux-mock',
            choices: [{ index: 0, delta, finish_reason: finish }],
          })}\n\n`;
        response.write(chunk({ role: 'assistant', content: '已完成校验并提交方案。' }, null));
        response.write(chunk({}, 'stop'));
        response.write('data: [DONE]\n\n');
        response.end();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    const deps = makeDeps({ verified: true, baseUrl: `http://127.0.0.1:${String(port)}/v1`, apiKey: 'k' });
    const api = new Hono();
    registerAgentChat(api, deps);

    try {
      const response = await api.request(
        chatRequest({ graphId: 'graph-test', messages: [USER_MESSAGE] }),
      );
      expect(response.status).toBe(200);
      const text = await response.text();
      // The first (invalid) proposal came back to the model as a failure…
      expect(text).toContain('"ok":false');
      // …and the corrected proposal succeeded within the same turn.
      expect(text).toContain('"ok":true');
      expect(text).toContain('已完成校验并提交方案');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe('no fixed step ceiling (Issue #30)', () => {
  it('lets the model keep calling tools past the old 8-step cap until it ends naturally', async () => {
    const seenToolChoice: string[] = [];
    let toolRounds = 0;
    const MAX_ROUNDS = 10;

    const server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          tool_choice?: string;
          messages?: Array<{ role?: string; tool_calls?: unknown[] }>;
        };
        seenToolChoice.push(body.tool_choice ?? 'auto');
        const round = (body.messages ?? []).filter(
          (m) => m.role === 'assistant' && Array.isArray(m.tool_calls),
        ).length;
        response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });

        if (round < MAX_ROUNDS) {
          writeToolCallChunk(response, `call_${String(toolRounds)}`, 'inspect_workflow', {});
          toolRounds += 1;
          return;
        }
        const chunk = (delta: object, finish: string | null): string =>
          `data: ${JSON.stringify({
            id: 'chatcmpl-stub',
            object: 'chat.completion.chunk',
            created: 1,
            model: 'ux-mock',
            choices: [{ index: 0, delta, finish_reason: finish }],
          })}\n\n`;
        response.write(chunk({ role: 'assistant', content: '已整理好方案。' }, null));
        response.write(chunk({}, 'stop'));
        response.write('data: [DONE]\n\n');
        response.end();
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    const deps = makeDeps({ verified: true, baseUrl: `http://127.0.0.1:${String(port)}/v1`, apiKey: 'k' });
    const api = new Hono();
    registerAgentChat(api, deps);

    try {
      const response = await api.request(
        chatRequest({ graphId: 'graph-test', messages: [USER_MESSAGE] }),
      );
      expect(response.status).toBe(200);
      const text = await response.text();
      // Tools stay available on every step; the turn ends when the model answers in prose.
      expect(seenToolChoice.every((choice) => choice !== 'none')).toBe(true);
      expect(toolRounds).toBe(MAX_ROUNDS);
      expect(text).toContain('已整理好方案');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});


/* ---------- Issue #51: provenance gate + list_skills search ---------- */

const CHAT_BASE_MARKDOWN = `---
name: browser-agent
description: 通用浏览器能力底板
role: base
allowedTools:
  - browser_goto
  - browser_snapshot
executionTier: agentic
inputs: []
outputs:
  - slot: report
    label: Report
    required: true
    dataType:
      media: json
      cardinality: single
configSchema:
  - key: objective
    label: Objective
    type: string
    required: false
---

# 通用浏览器底板

使用浏览器工具完成任务。
`;

const CHAT_BUSINESS_MARKDOWN = `---
name: xhs-note-writer
description: 写小红书图文
role: business
executionTier: fast
inputs: []
outputs: []
configSchema: []
---

# 写作规范
`;

const CHAT_META_MARKDOWN = `---
name: meta-skill-test
description: 系统元技能
role: meta
executionTier: agentic
inputs: []
outputs: []
configSchema: []
---

# 元技能
`;

const CHAT_BASE_SKILL: SkillSummary = {
  uri: 'skill://browser-agent',
  name: 'browser-agent',
  description: '通用浏览器能力底板',
  role: 'base',
  allowedTools: ['browser_goto', 'browser_snapshot'],
  executionTier: 'agentic',
  inputs: [],
  outputs: [
    { slot: 'report', label: 'Report', required: true, dataType: { media: 'json', cardinality: 'single' } },
  ],
  configSchema: [
    {
      key: 'objective',
      label: 'Objective',
      type: 'string',
      required: false,
      description: 'What the operator wants to accomplish.',
    },
  ],
};

const CHAT_BUSINESS_SKILL: SkillSummary = {
  uri: 'skill://xhs-note-writer',
  name: 'xhs-note-writer',
  description: 'Write Xiaohongshu Note',
  role: 'business',
  allowedTools: [],
  executionTier: 'fast',
  inputs: [
    { slot: 'brief', label: 'Brief Input', required: true, dataType: { media: 'markdown', cardinality: 'single' } },
  ],
  outputs: [
    { slot: 'note', label: 'Note Output', required: true, dataType: { media: 'json', cardinality: 'single' } },
  ],
  configSchema: [],
};

const CHAT_META_SKILL: SkillSummary = {
  uri: 'skill://meta-skill-test',
  name: 'meta-skill-test',
  description: '系统元技能',
  role: 'meta',
  allowedTools: [],
  executionTier: 'agentic',
  inputs: [],
  outputs: [],
  configSchema: [],
};

const CHAT_PROVENANCE: ProvenanceSkill[] = [
  { name: 'browser-agent', role: 'base', skillMarkdown: CHAT_BASE_MARKDOWN },
  { name: 'xhs-note-writer', role: 'business', skillMarkdown: CHAT_BUSINESS_MARKDOWN },
  { name: 'meta-skill-test', role: 'meta', skillMarkdown: CHAT_META_MARKDOWN },
];

function chatSkillProposal(skillId: string, config: Record<string, unknown> = {}) {
  return [
    {
      kind: 'addArtifact',
      node: {
        id: 'brief',
        nodeType: 'artifact',
        label: '需求',
        dataType: { media: 'markdown', cardinality: 'single' },
        sourceInput: { value: '采集抖音主页最近 20 条视频点赞数' },
      },
    },
    {
      kind: 'addStep',
      node: {
        id: 's-skill',
        nodeType: 'step',
        label: '执行技能步骤',
        kind: 'skill',
        executionTier: 'agentic',
        skillRef: { skillId, skillVersion: '1.0.0' },
        inputs: [
          {
            slot: 'brief',
            label: '需求',
            required: true,
            dataType: { media: 'markdown', cardinality: 'single' },
          },
        ],
        outputs: [
          {
            slot: 'report',
            label: '报告',
            required: true,
            dataType: { media: 'json', cardinality: 'single' },
          },
        ],
        config,
        budget: { maxTokens: 8192 },
      },
    },
    {
      kind: 'addArtifact',
      node: {
        id: 'report',
        nodeType: 'artifact',
        label: '报告',
        dataType: { media: 'json', cardinality: 'single' },
      },
    },
    { kind: 'connect', edge: { source: 'brief', target: 's-skill', slot: 'brief' } },
    { kind: 'connect', edge: { source: 's-skill', target: 'report', slot: 'report' } },
  ] as GraphMutation[];
}

describe('list_skills — role isolation and search (Issue #51)', () => {
  const all = [CHAT_BUSINESS_SKILL, CHAT_BASE_SKILL, CHAT_META_SKILL];

  it('hides meta by default and returns each skill role', () => {
    const result = listSkillsForAgent(all) as { skills: Array<{ name: string; role: string }> };
    expect(result.skills.map((skill) => skill.name)).toEqual(['xhs-note-writer', 'browser-agent']);
    expect(result.skills.map((skill) => skill.role)).toEqual(['business', 'base']);
  });

  it('includes meta only when allowMeta is true', () => {
    const result = listSkillsForAgent(all, { allowMeta: true }) as {
      skills: Array<{ name: string; role: string }>;
    };
    expect(result.skills.map((skill) => skill.name)).toContain('meta-skill-test');
    expect(result.skills.find((skill) => skill.name === 'meta-skill-test')?.role).toBe('meta');
  });

  it('filters by query over name, description and port labels (case-insensitive)', () => {
    const byDescription = listSkillsForAgent(all, { query: 'XIAOHONGSHU' }) as {
      skills: Array<{ name: string }>;
    };
    expect(byDescription.skills.map((skill) => skill.name)).toEqual(['xhs-note-writer']);

    const byPortLabel = listSkillsForAgent(all, { query: 'brief input' }) as {
      skills: Array<{ name: string }>;
    };
    expect(byPortLabel.skills.map((skill) => skill.name)).toEqual(['xhs-note-writer']);

    const byName = listSkillsForAgent(all, { query: 'BROWSER-AGENT' }) as {
      skills: Array<{ name: string }>;
    };
    expect(byName.skills.map((skill) => skill.name)).toEqual(['browser-agent']);

    const none = listSkillsForAgent(all, { query: 'no-such-skill' }) as { skills: unknown[] };
    expect(none.skills).toEqual([]);
  });

  it('filters by role', () => {
    const base = listSkillsForAgent(all, { role: 'base' }) as { skills: Array<{ name: string }> };
    expect(base.skills.map((skill) => skill.name)).toEqual(['browser-agent']);
    const meta = listSkillsForAgent(all, { role: 'meta' }) as { skills: unknown[] };
    expect(meta.skills).toEqual([]);
    const metaAllowed = listSkillsForAgent(all, { role: 'meta', allowMeta: true }) as {
      skills: Array<{ name: string }>;
    };
    expect(metaAllowed.skills.map((skill) => skill.name)).toEqual(['meta-skill-test']);
  });
});

describe('allowMeta only reads the last user message (Issue #51 F1-B4)', () => {
  it('ignores an earlier skill-authoring request once the last user message is ordinary', () => {
    const text = lastUserTextFromMessages([
      { role: 'user', parts: [{ type: 'text', text: '帮我创建一个技能包' }] },
      { role: 'assistant', parts: [{ type: 'text', text: '好的' }] },
      { role: 'user', parts: [{ type: 'text', text: '给定一个抖音账号，抓取主页最近 20 条视频点赞数' }] },
    ]);
    expect(text).toContain('抖音账号');
    expect(text).not.toContain('技能包');
    expect(allowsMetaSkill(text)).toBe(false);
  });

  it('reads the last user message content string form', () => {
    const text = lastUserTextFromMessages([
      { role: 'user', content: '给定一个抖音账号，抓取主页最近 20 条视频点赞数' },
      { role: 'user', content: '请新建技能' },
    ]);
    expect(text).toBe('请新建技能');
    expect(allowsMetaSkill(text)).toBe(true);
  });

  it('does not expose the meta skill when the last message negates skill-creator', () => {
    const all = [CHAT_BUSINESS_SKILL, CHAT_BASE_SKILL, CHAT_META_SKILL];
    const text = lastUserTextFromMessages([{ role: 'user', content: '不要用 skill-creator' }]);
    const result = listSkillsForAgent(all, { allowMeta: allowsMetaSkill(text) }) as {
      skills: Array<{ name: string }>;
    };
    expect(result.skills.map((skill) => skill.name)).not.toContain('meta-skill-test');
  });
});

describe('propose_workflow_changes — provenance gate (Issue #51)', () => {
  it('auto-derives a private variant for a base step', () => {
    const snap = snapshot({
      skills: [CHAT_BASE_SKILL],
      provenanceSkills: [CHAT_PROVENANCE[0] as ProvenanceSkill],
    });
    const result = proposeWorkflowChanges(
      snap,
      '采集抖音点赞数',
      chatSkillProposal('browser-agent', { objective: '采集抖音主页点赞数' }),
    );
    expect(result.ok).toBe(true);
    expect(result.mutations?.some((mutation) => mutation.kind === 'forkSkillVariant')).toBe(true);
    const applied = applyMutations(snap.graph, result.mutations ?? []).graph;
    const step = applied.nodes.find((node): node is StepNode => node.nodeType === 'step');
    expect(step?.skillRef?.variant?.baseSkillId).toBe('browser-agent');
    expect(step?.skillRef?.variant?.skillMarkdown).toContain('browser_goto');
    expect(step?.skillRef?.variant?.skillMarkdown).toContain('采集抖音主页点赞数');
  });

  it('returns a Chinese correction for an unknown skillId and applies nothing', () => {
    const snap = snapshot({ skills: [CHAT_BASE_SKILL], provenanceSkills: [CHAT_PROVENANCE[0] as ProvenanceSkill] });
    const result = proposeWorkflowChanges(snap, '使用不存在的技能', chatSkillProposal('ghost-skill'));
    expect(result.ok).toBe(false);
    expect(result.error).toContain('不存在的技能');
    expect(result.error).toContain('ghost-skill');
    expect(result.mutations).toBeUndefined();
  });

  it('keeps a business public step public without a variant', () => {
    const snap = snapshot({
      skills: [CHAT_BUSINESS_SKILL],
      provenanceSkills: [CHAT_PROVENANCE[1] as ProvenanceSkill],
    });
    const result = proposeWorkflowChanges(
      snap,
      '写一篇笔记',
      chatSkillProposal('xhs-note-writer', { objective: '写一篇小红书笔记' }),
    );
    expect(result.ok).toBe(true);
    expect(result.mutations?.some((mutation) => mutation.kind === 'forkSkillVariant')).toBe(false);
    const applied = applyMutations(snap.graph, result.mutations ?? []).graph;
    const step = applied.nodes.find((node): node is StepNode => node.nodeType === 'step');
    expect(step?.skillRef?.variant).toBeUndefined();
  });

  it('blocks a meta skill unless allowMeta is set', () => {
    const snap = snapshot({
      skills: [CHAT_META_SKILL],
      provenanceSkills: [CHAT_PROVENANCE[2] as ProvenanceSkill],
    });
    const blocked = proposeWorkflowChanges(snap, '普通建流', chatSkillProposal('meta-skill-test'));
    expect(blocked.ok).toBe(false);
    expect(blocked.error).toContain('系统元技能');
    expect(blocked.mutations).toBeUndefined();

    const allowed = proposeWorkflowChanges(
      snapshot({
        skills: [CHAT_META_SKILL],
        provenanceSkills: [CHAT_PROVENANCE[2] as ProvenanceSkill],
        allowMeta: true,
      }),
      '创建技能包',
      chatSkillProposal('meta-skill-test'),
    );
    expect(allowed.ok).toBe(true);
  });
});

describe('propose_workflow_changes — business agentic fork contract (Issue #51 F1-A4/C3)', () => {
  const AGENTIC_BUSINESS_MARKDOWN = `---
name: xhs-agentic-writer
description: 浏览器采集并写文案
role: business
allowedTools:
  - read_file
  - browser_goto
  - browser_snapshot
executionTier: agentic
inputs: []
outputs: []
configSchema:
  - key: objective
    label: Objective
    type: string
    required: false
---

# 业务原文

按运营规范执行。
`;

  const AGENTIC_BUSINESS_SKILL: SkillSummary = {
    uri: 'skill://xhs-agentic-writer',
    name: 'xhs-agentic-writer',
    description: '浏览器采集并写文案',
    role: 'business',
    allowedTools: ['read_file', 'browser_goto', 'browser_snapshot'],
    executionTier: 'agentic',
    inputs: [
      { slot: 'brief', label: 'Brief', required: true, dataType: { media: 'markdown', cardinality: 'single' } },
    ],
    outputs: [
      { slot: 'report', label: 'Report', required: true, dataType: { media: 'json', cardinality: 'single' } },
    ],
    configSchema: [
      { key: 'objective', label: 'Objective', type: 'string', required: false },
    ],
  };

  it('preserves the base frontmatter contract when a business step is fine-tuned', () => {
    const snap = snapshot({
      skills: [AGENTIC_BUSINESS_SKILL],
      provenanceSkills: [
        {
          name: 'xhs-agentic-writer',
          role: 'business',
          executionTier: 'agentic',
          skillMarkdown: AGENTIC_BUSINESS_MARKDOWN,
        },
      ],
    });
    const result = proposeWorkflowChanges(snap, '微调业务步骤', [
      ...chatSkillProposal('xhs-agentic-writer', { objective: '写一篇笔记' }),
      {
        kind: 'forkSkillVariant',
        nodeId: 's-skill',
        skillMarkdown: '# 我的微调\n\n更短。',
      },
    ]);
    expect(result.ok).toBe(true);
    const applied = applyMutations(snap.graph, result.mutations ?? []).graph;
    const step = applied.nodes.find((node): node is StepNode => node.nodeType === 'step');
    const markdown = step?.skillRef?.variant?.skillMarkdown ?? '';
    expect(markdown.startsWith('---\n')).toBe(true);
    expect(markdown).toContain('executionTier: agentic');
    expect(markdown).toContain('allowedTools:');
    expect(markdown).toContain('browser_goto');
    expect(markdown).toContain('key: objective');
    expect(markdown).toContain('# 我的微调');
  });
});

describe('agent-chat prompt — provenance rules (Issue #51)', () => {
  it('tells the model to search list_skills before planning and states the three-way rules', () => {
    const prompt = buildSystemPrompt({ kind: 'graph' });
    expect(prompt).toContain('规划步骤前必须先调用 list_skills');
    expect(prompt).toContain('步骤来源三态分流与元技能隔离');
    expect(prompt).toContain('业务公共步骤直用 vs 微调 fork');
    expect(prompt).toContain('绝不编造 skillId');
    expect(prompt).toContain('若已有精确匹配的业务公共浏览器步骤优先直用');
    expect(prompt).toContain('使用通用底板 `browser-agent` 时必须同批 `forkSkillVariant`');
  });

  it('renders the private-step tuning rule scoping objective↔skillMarkdown sync to private steps', () => {
    const prompt = buildSystemPrompt({ kind: 'graph' });
    const rules = PRIVATE_STEP_TUNING_RULES.join('\n');
    expect(prompt).toContain(rules);
    // Objective and the step's own skillMarkdown must move together for a private step,
    // while public read-only steps keep their shared body untouched.
    expect(rules).toContain('config.objective');
    expect(rules).toContain('skillMarkdown');
    expect(rules).toContain('公共只读步骤');
    expect(rules).toContain('forkSkillVariant');
  });
});

describe('logAgentError scrubbing (Issue #62 P1-8)', () => {
  it('never logs a registered plaintext secret an upstream error echoes', async () => {
    const { vi } = await import('vitest');
    const key = '{{SECRET_5k3vzm2q}}';
    registerRunSecret('run-log', key);
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      logAgentError(
        Object.assign(new Error(`401 Incorrect API key provided: ${key}`), { statusCode: 401 }),
      );
      const serialized = spy.mock.calls.map((call) => JSON.stringify(call)).join('\n');
      expect(serialized).not.toContain(key);
      expect(serialized).toContain('***');
    } finally {
      spy.mockRestore();
      clearRunSecrets('run-log');
    }
  });
});

// ---------------------------------------------------------------------------
// Issue #83 WP-SCOPE: subtree scope in the streaming tool path.
// ---------------------------------------------------------------------------

const mkMarkdownPort = (slot: string) => ({
  slot,
  label: slot,
  required: true,
  dataType: { media: 'markdown' as const, cardinality: 'single' as const },
});
const mkJsonPort = (slot: string) => ({
  slot,
  label: slot,
  required: true,
  dataType: { media: 'json' as const, cardinality: 'single' as const },
});

/** entry -> s1 -> a1 -> s2 -> a2, plus a disconnected side branch (s_side). */
const SUBTREE_CHAT_GRAPH: GraphIR = {
  graphId: 'g-subtree-chat',
  version: 1,
  blackboardSchemaVersion: 1,
  nodes: [
    {
      id: 'entry',
      nodeType: 'artifact',
      label: '入口',
      dataType: { media: 'markdown', cardinality: 'single' },
      sourceInput: { value: 'x' },
    },
    {
      id: 's1',
      nodeType: 'step',
      label: '抓取',
      kind: 'skill',
      executionTier: 'agentic',
      skillRef: { skillId: 'base', skillVersion: '1.0.0' },
      inputs: [mkMarkdownPort('in')],
      outputs: [mkJsonPort('out')],
      config: {},
    },
    { id: 'a1', nodeType: 'artifact', label: '中间', dataType: { media: 'json', cardinality: 'single' } },
    {
      id: 's2',
      nodeType: 'step',
      label: '下游',
      kind: 'skill',
      executionTier: 'agentic',
      skillRef: { skillId: 'base2', skillVersion: '1.0.0' },
      inputs: [{ slot: 'in', label: 'in', required: true, dataType: { media: 'json', cardinality: 'single' } }],
      outputs: [mkJsonPort('out')],
      config: {},
    },
    { id: 'a2', nodeType: 'artifact', label: '最终', dataType: { media: 'json', cardinality: 'single' } },
    {
      id: 'side_entry',
      nodeType: 'artifact',
      label: '旁路入口',
      dataType: { media: 'markdown', cardinality: 'single' },
      sourceInput: { value: 'y' },
    },
    {
      id: 's_side',
      nodeType: 'step',
      label: '旁路',
      kind: 'skill',
      executionTier: 'agentic',
      skillRef: { skillId: 'base3', skillVersion: '1.0.0' },
      inputs: [mkMarkdownPort('in')],
      outputs: [mkJsonPort('out')],
      config: {},
    },
    { id: 'a_side', nodeType: 'artifact', label: '旁路产物', dataType: { media: 'json', cardinality: 'single' } },
  ],
  edges: [
    { id: 'e1', source: 'entry', target: 's1', direction: 'artifact_to_step', slot: 'in', kind: 'data' },
    { id: 'e2', source: 's1', target: 'a1', direction: 'step_to_artifact', slot: 'out', kind: 'data' },
    { id: 'e3', source: 'a1', target: 's2', direction: 'artifact_to_step', slot: 'in', kind: 'data' },
    { id: 'e4', source: 's2', target: 'a2', direction: 'step_to_artifact', slot: 'out', kind: 'data' },
    { id: 'e5', source: 'side_entry', target: 's_side', direction: 'artifact_to_step', slot: 'in', kind: 'data' },
    { id: 'e6', source: 's_side', target: 'a_side', direction: 'step_to_artifact', slot: 'out', kind: 'data' },
  ],
};

describe('subtree scope — inspect + structural validation (Issue #83)', () => {
  it('inspect_workflow echoes the server-computed editable set, ignoring the client list', () => {
    const result = inspectWorkflow(
      snapshot({
        graph: SUBTREE_CHAT_GRAPH,
        scope: { kind: 'subtree', rootNodeId: 's1', editableNodeIds: ['s_side'] },
      }),
    ) as { scope: { kind: string; rootNodeId?: string; editable?: string[] } };
    expect(result.scope.kind).toBe('subtree');
    expect(result.scope.rootNodeId).toBe('s1');
    // The client's `['s_side']` is ignored; the server recomputes from the root.
    expect([...(result.scope.editable ?? [])].sort()).toEqual(['a1', 'a2', 's1', 's2']);
  });

  it('rejects graph-level verbs under a subtree proposal', () => {
    const error = validateMutationStructure(
      [{ kind: 'setBlackboard', entries: { topic: 'x' } }],
      { kind: 'subtree', rootNodeId: 's1', editableNodeIds: [] },
      { graph: SUBTREE_CHAT_GRAPH },
    );
    expect(error).toMatch(/子树模式/u);
  });

  it('rejects promotion verbs in a subtree proposal (P1-4)', () => {
    const error = validateMutationStructure(
      [{ kind: 'promoteVariantToSkill', nodeId: 's1', targetSkillId: 'public' }],
      { kind: 'subtree', rootNodeId: 's1', editableNodeIds: [] },
      { graph: SUBTREE_CHAT_GRAPH },
    );
    expect(error).toMatch(/promoteVariantToSkill|子树模式/u);
  });

  it('rejects a target outside the editable subtree (upstream or side branch)', () => {
    const error = validateMutationStructure(
      [{ kind: 'updateStep', nodeId: 's_side', patch: { label: '越权' } }],
      { kind: 'subtree', rootNodeId: 's1', editableNodeIds: ['s_side'] },
      { graph: SUBTREE_CHAT_GRAPH },
    );
    expect(error).toMatch(/不在本次子树可编辑范围/u);
  });

  it('rejects a verb that does not fit the target node kind', () => {
    const error = validateMutationStructure(
      [{ kind: 'forkSkillVariant', nodeId: 'a1', skillMarkdown: '# x' }],
      { kind: 'subtree', rootNodeId: 's1', editableNodeIds: [] },
      { graph: SUBTREE_CHAT_GRAPH },
    );
    expect(error).toMatch(/类型不匹配/u);
  });

  it('accepts an editable step and artifact mutation', () => {
    expect(
      validateMutationStructure(
        [
          { kind: 'updateStep', nodeId: 's1', patch: { label: 'x' } },
          { kind: 'updateArtifactType', nodeId: 'a1', dataType: { media: 'json', cardinality: 'single' } },
        ],
        { kind: 'subtree', rootNodeId: 's1', editableNodeIds: [] },
        { graph: SUBTREE_CHAT_GRAPH },
      ),
    ).toBeNull();
  });
});

describe('list_skills — requiredFields only when declared (Issue #83)', () => {
  it('adds dataType.requiredFields to a decorated port and keeps plain ports unchanged', () => {
    const skills: SkillSummary[] = [
      {
        uri: 'skill://s',
        name: 's',
        description: 'd',
        role: 'business',
        allowedTools: [],
        executionTier: 'fast',
        inputs: [
          {
            slot: 'in',
            label: 'In',
            required: true,
            dataType: {
              media: 'json',
              cardinality: 'single',
              requiredFields: { 'videos[].link': 'string' },
            },
          },
        ],
        outputs: [{ slot: 'out', label: 'Out', required: true, dataType: { media: 'json', cardinality: 'single' } }],
        configSchema: [],
      },
    ];
    const result = listSkillsForAgent(skills) as {
      skills: Array<{
        inputs: Array<{ dataType: Record<string, unknown> }>;
        outputs: Array<{ dataType: Record<string, unknown> }>;
      }>;
    };
    expect(result.skills[0]?.inputs[0]?.dataType).toEqual({
      media: 'json',
      cardinality: 'single',
      requiredFields: { 'videos[].link': 'string' },
    });
    // No requiredFields -> the key is not present at all (pre-#83 shape preserved).
    expect(result.skills[0]?.outputs[0]?.dataType).toEqual({ media: 'json', cardinality: 'single' });
  });
});

describe('buildSystemPrompt — subtree scope line (Issue #83)', () => {
  it('states the downstream-only boundary and forbids upstream edits', () => {
    const prompt = buildSystemPrompt({ kind: 'subtree', rootNodeId: 's1', editableNodeIds: [] });
    expect(prompt).toContain('下游子图');
    expect(prompt).toContain('严禁修改上游');
  });

  it('lists only the allowed in-place mutation shapes for a subtree scope', () => {
    const prompt = buildSystemPrompt({ kind: 'subtree', rootNodeId: 's1', editableNodeIds: [] });
    expect(prompt).toContain('"kind":"updateStep"');
    expect(prompt).toContain('"kind":"updateArtifactType"');
    expect(prompt).toContain('"kind":"forkSkillVariant"');
    for (const forbidden of ['"kind":"addArtifact"', '"kind":"addStep"', '"kind":"connect"', '"kind":"disconnect"', '"kind":"removeNode"', '"kind":"setBlackboard"']) {
      expect(prompt).not.toContain(forbidden);
    }
    expect(prompt).not.toContain('端到端最小示例');
  });
});


describe('itemExecutionMode prompt and structural validation (Issue #157)', () => {
  it('removes the contradictory connect-only-{source,target,slot} line and covers fanout + two-layer guidance', () => {
    const prompt = buildSystemPrompt({ kind: 'graph' });
    expect(prompt).not.toContain('只需 { source, target, slot }');
    expect(prompt).not.toContain('只需 `{ source, target, slot }`');
    expect(prompt).toContain('fanout: "element"');
    expect(prompt).toContain('itemExecutionMode');
    expect(prompt).toContain(ITEM_EXECUTION_GUIDANCE.join('\n'));
    expect(prompt).toContain('list → single');
    expect(prompt).toContain('whole');
    expect(prompt).toContain('依次逐条');
    expect(prompt).toContain('同时运行');
    expect(prompt).toContain('建图说明');
  });

  it('validateMutationStructure accepts top-level parallel/serial and rejects illegal values and config.itemExecutionMode', () => {
    const step = (overrides: Record<string, unknown> = {}) => ({
      id: 's1',
      nodeType: 'step',
      label: 'S',
      kind: 'light',
      executionTier: 'fast',
      lightSpec: { mode: 'inline_prompt', prompt: 'x' },
      inputs: [],
      outputs: [
        {
          slot: 'out',
          label: 'out',
          required: true,
          dataType: { media: 'json', cardinality: 'list' },
        },
      ],
      config: {},
      ...overrides,
    });

    expect(
      validateMutationStructure(
        [{ kind: 'addStep', node: step({ itemExecutionMode: 'parallel' }) }],
        { kind: 'graph' },
      ),
    ).toBeNull();
    expect(
      validateMutationStructure(
        [{ kind: 'addStep', node: step({ itemExecutionMode: 'serial' }) }],
        { kind: 'graph' },
      ),
    ).toBeNull();
    expect(
      validateMutationStructure(
        [{ kind: 'updateStep', nodeId: 's1', patch: { itemExecutionMode: 'serial' } }],
        { kind: 'graph' },
      ),
    ).toBeNull();

    expect(
      validateMutationStructure(
        [{ kind: 'addStep', node: step({ itemExecutionMode: 'queued' }) }],
        { kind: 'graph' },
      ),
    ).toContain('itemExecutionMode');
    expect(
      validateMutationStructure(
        [{ kind: 'updateStep', nodeId: 's1', patch: { itemExecutionMode: 'queued' } }],
        { kind: 'graph' },
      ),
    ).toContain('itemExecutionMode');
    expect(
      validateMutationStructure(
        [{ kind: 'addStep', node: step({ config: { itemExecutionMode: 'serial' } }) }],
        { kind: 'graph' },
      ),
    ).toContain('config.itemExecutionMode');
    expect(
      validateMutationStructure(
        [
          {
            kind: 'updateStep',
            nodeId: 's1',
            patch: { config: { itemExecutionMode: 'serial' } },
          },
        ],
        { kind: 'graph' },
      ),
    ).toContain('config.itemExecutionMode');
  });
});
