import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BlackboardSnapshot, FieldChange, GraphIR, MutateWorkbenchResponse, StepNode } from '@secondloop/core';
import type { Dependencies } from './deps.js';
import { RevisionConflict, mutateDraft } from './workbench-routes.js';
import { createApiRoutes } from './routes.js';

/**
 * The `origin: 'agent'` safety gate on `/workbench/mutations` (Issue #82 §2) plus the
 * field-level diff wiring (§3). Exercised at the `mutateDraft` level with an in-memory draft so
 * the gate is tested without a database — the protection logic is what matters here.
 *
 * The gate re-runs the SAME chain the proposer runs (stripAgentModelSlots + enforceStepProvenance
 * + apply as agent), so a client posting the AI's mutations directly cannot bypass #63/#51.
 */

let skillsRoot = '';

beforeAll(async () => {
  skillsRoot = await mkdtemp(join(tmpdir(), 'sl-origin-skills-'));
  const write = async (name: string, body: string): Promise<void> => {
    await mkdir(join(skillsRoot, name));
    await writeFile(join(skillsRoot, name, 'SKILL.md'), body);
  };
  await write(
    'writer',
    '---\nname: writer\ndescription: 写文案\nrole: business\nexecutionTier: agentic\ninputs: []\noutputs:\n  - slot: out\n    label: Out\n    required: true\n    dataType:\n      media: json\n      cardinality: single\nconfigSchema: []\n---\n\n# 写文案\n',
  );
  await write(
    'browser-agent',
    '---\nname: browser-agent\ndescription: 浏览器代理\nrole: base\nexecutionTier: agentic\ninputs: []\noutputs: []\nconfigSchema: []\n---\n\n# browser-agent\n',
  );
  await write(
    'skill-creator',
    '---\nname: skill-creator\ndescription: 技能作者\nrole: meta\nexecutionTier: agentic\ninputs: []\noutputs: []\nconfigSchema: []\n---\n\n# skill-creator\n',
  );
});

afterAll(async () => {
  if (skillsRoot !== '') await rm(skillsRoot, { recursive: true, force: true });
});

const MD = { media: 'markdown', cardinality: 'single' } as const;
const JSON_TYPE = { media: 'json', cardinality: 'single' } as const;

function step(skillId: string, overrides: Partial<StepNode> = {}): StepNode {
  return {
    id: 'step-1',
    nodeType: 'step',
    label: '步骤',
    kind: 'skill',
    executionTier: 'agentic',
    skillRef: { skillId, skillVersion: '1.0.0' },
    inputs: [{ slot: 'in', label: 'In', required: true, dataType: MD }],
    outputs: [{ slot: 'out', label: 'Out', required: true, dataType: JSON_TYPE }],
    config: {},
    ...overrides,
  };
}

function graphWith(target: StepNode): GraphIR {
  return {
    graphId: 'g-1',
    version: 1,
    blackboardSchemaVersion: 1,
    nodes: [
      { id: 'brief', nodeType: 'artifact', label: '简报', dataType: MD },
      target,
      { id: 'note', nodeType: 'artifact', label: '文案', dataType: JSON_TYPE },
    ],
    edges: [
      { id: 'e-in', source: 'brief', target: target.id, direction: 'artifact_to_step', slot: 'in', kind: 'data' },
      { id: 'e-out', source: target.id, target: 'note', direction: 'step_to_artifact', slot: 'out', kind: 'data' },
    ],
  };
}

const EMPTY_BB: BlackboardSnapshot = { version: 1, contentHash: 'h', entries: {}, assetUris: {} };

function makeDeps(graph: GraphIR, revision = 1): {
  deps: Dependencies;
  savedCount: () => number;
} {
  let saved = 0;
  const deps = {
    config: {
      workspaceId: 'ws-1',
      actorId: 'operator',
      signingSecret: 'secret',
      skillsRoot,
      llm: { baseUrl: '', apiKey: '', defaultModel: '' },
      imageModel: '',
    },
    workbench: {
      load: async () => ({ graph, blackboard: EMPTY_BB, positions: {}, revision }),
      save: async (params: { graph: GraphIR; blackboard: BlackboardSnapshot; positions: unknown; baseRevision: number }) => {
        saved += 1;
        return { ok: true, revision: params.baseRevision + 1, canUndo: true, canRedo: false };
      },
      canUndo: async () => true,
      canRedo: async () => false,
    },
  } as unknown as Dependencies;
  return { deps, savedCount: () => saved };
}

function twoStepGraph(): GraphIR {
  const s1 = step('writer', { id: 's1' });
  const s2 = step('writer', { id: 's2' });
  return {
    graphId: 'g-2',
    version: 1,
    blackboardSchemaVersion: 1,
    nodes: [
      { id: 'brief', nodeType: 'artifact', label: '简报', dataType: MD },
      s1,
      { id: 'mid', nodeType: 'artifact', label: '中间', dataType: JSON_TYPE },
      s2,
      { id: 'final', nodeType: 'artifact', label: '最终', dataType: JSON_TYPE },
    ],
    edges: [
      { id: 'e1', source: 'brief', target: 's1', direction: 'artifact_to_step', slot: 'in', kind: 'data' },
      { id: 'e2', source: 's1', target: 'mid', direction: 'step_to_artifact', slot: 'out', kind: 'data' },
      { id: 'e3', source: 'mid', target: 's2', direction: 'artifact_to_step', slot: 'in', kind: 'data' },
      { id: 'e4', source: 's2', target: 'final', direction: 'step_to_artifact', slot: 'out', kind: 'data' },
    ],
  };
}

function findStep(graph: GraphIR, id = 'step-1'): StepNode {
  const node = graph.nodes.find((candidate) => candidate.id === id);
  if (node === undefined || node.nodeType !== 'step') throw new Error('step missing');
  return node;
}

describe('workbench agent-origin gate (Issue #82)', () => {
  it('protects a user_selected model slot from an agent-origin overwrite', async () => {
    const target = step('writer', { models: { llm: { modelId: 'm1', source: 'user_selected' } } });
    const { deps } = makeDeps(graphWith(target));
    const response = await mutateDraft(deps, {
      mutations: [
        { kind: 'updateStep', nodeId: 'step-1', patch: { label: '新名字', models: { llm: { modelId: 'm2', source: 'agent_recommended' } } } },
      ],
      baseRevision: 1,
      graphId: 'g-1',
      dryRun: true,
      origin: 'agent',
    });
    // The model slot survives untouched; only the label changed.
    expect(findStep(response.graph).models?.llm?.modelId).toBe('m1');
    expect(findStep(response.graph).label).toBe('新名字');
  });

  it('auto-forks a base step into a draft-private variant and reports it', async () => {
    const target = step('browser-agent');
    const { deps } = makeDeps(graphWith(target));
    const response = await mutateDraft(deps, {
      mutations: [{ kind: 'updateStep', nodeId: 'step-1', patch: { config: { objective: '抓取商品' } } }],
      baseRevision: 1,
      graphId: 'g-1',
      dryRun: true,
      origin: 'agent',
    });
    const after = findStep(response.graph);
    expect(after.skillRef?.variant).toBeDefined();
    const fieldChanges = response.fieldChanges ?? [];
    expect(fieldChanges.some((change) => change.scope === 'variantSource' && change.kind === 'add')).toBe(true);
  });

  it('rejects a meta skill binding for an agent-origin batch', async () => {
    const target = step('skill-creator');
    const { deps } = makeDeps(graphWith(target));
    await expect(
      mutateDraft(deps, {
        mutations: [{ kind: 'updateStep', nodeId: 'step-1', patch: { label: '改个名' } }],
        baseRevision: 1,
        graphId: 'g-1',
        dryRun: true,
        origin: 'agent',
      }),
    ).rejects.toThrow(/元技能|meta|skill-creator/u);
  });

  it('attaches fieldChanges for an agent batch and omits them for a user batch', async () => {
    const target = step('writer');
    const { deps } = makeDeps(graphWith(target));
    const agentResponse: MutateWorkbenchResponse = await mutateDraft(deps, {
      mutations: [
        {
          kind: 'updateStep',
          nodeId: 'step-1',
          patch: {
            label: '新名字',
            config: { objective: '新目标' },
            inputs: [{ slot: 'in', label: 'In', required: true, dataType: JSON_TYPE }],
          },
        },
      ],
      baseRevision: 1,
      graphId: 'g-1',
      dryRun: true,
      origin: 'agent',
    });
    const scopes = new Set((agentResponse.fieldChanges ?? []).map((change: FieldChange) => change.scope));
    expect(scopes.has('name')).toBe(true);
    expect(scopes.has('config')).toBe(true);
    expect(scopes.has('ports')).toBe(true);

    const userResponse = await mutateDraft(deps, {
      mutations: [{ kind: 'updateStep', nodeId: 'step-1', patch: { label: '人改的' } }],
      baseRevision: 1,
      graphId: 'g-1',
      dryRun: true,
    });
    expect(userResponse.fieldChanges).toBeUndefined();
  });

  it('returns a revision conflict (and does not save) when baseRevision is stale', async () => {
    const target = step('writer');
    const { deps, savedCount } = makeDeps(graphWith(target), 9);
    await expect(
      mutateDraft(deps, {
        mutations: [{ kind: 'updateStep', nodeId: 'step-1', patch: { label: 'x' } }],
        baseRevision: 8,
        graphId: 'g-1',
        origin: 'agent',
      }),
    ).rejects.toBeInstanceOf(RevisionConflict);
    expect(savedCount()).toBe(0);
  });

  it('refuses removeNode + addStep of the same id so it cannot bypass user_selected (P0-1)', async () => {
    const target = step('writer', { models: { llm: { modelId: 'm1', source: 'user_selected' } } });
    const { deps, savedCount } = makeDeps(graphWith(target));
    const recreated = step('writer', { models: { llm: { modelId: 'm2', source: 'agent_recommended' } } });
    await expect(
      mutateDraft(deps, {
        mutations: [
          { kind: 'removeNode', nodeId: 'step-1' },
          { kind: 'addStep', node: recreated },
        ],
        baseRevision: 1,
        graphId: 'g-1',
        dryRun: true,
        origin: 'agent',
      }),
    ).rejects.toThrow(/删除并重建|同一节点|手选模型/u);
    // The bypass never gets to persist or preview: nothing was saved.
    expect(savedCount()).toBe(0);
  });

  it('returns modelNotices when an agent batch tried to overwrite a protected slot (P1-4)', async () => {
    const target = step('writer', { models: { llm: { modelId: 'm1', source: 'user_selected' } } });
    const { deps } = makeDeps(graphWith(target));
    const response = await mutateDraft(deps, {
      mutations: [
        { kind: 'updateStep', nodeId: 'step-1', patch: { models: { llm: { modelId: 'm2', source: 'agent_recommended' } } } },
      ],
      baseRevision: 1,
      graphId: 'g-1',
      dryRun: true,
      origin: 'agent',
    });
    // The slot is untouched and a notice tells the drawer why nothing changed.
    expect(findStep(response.graph).models?.llm?.modelId).toBe('m1');
    expect(response.modelNotices ?? []).toEqual(
      expect.arrayContaining([expect.stringContaining('手动指定')]),
    );
  });

  it('rejects an invalid origin enum with a 400 at the route boundary (P2-1)', async () => {
    const { deps } = makeDeps(graphWith(step('writer')));
    const auth = {
      verifyRequest: async (req: Request) =>
        req.headers.get('authorization') === 'Bearer test'
          ? { actorId: 'operator', workspaceId: 'ws-1', role: 'operator' }
          : null,
    };
    const app = createApiRoutes({ ...deps, auth } as unknown as Dependencies);
    const response = await app.request(
      new Request('http://127.0.0.1/workbench/mutations', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer test' },
        body: JSON.stringify({
          mutations: [{ kind: 'updateStep', nodeId: 'step-1', patch: { label: 'x' } }],
          baseRevision: 1,
          // A typo must be a 400, never a silent fall-through to the 'user' channel.
          origin: 'Agent',
        }),
      }),
    );
    expect(response.status).toBe(400);
  });
  it('aggregates fieldChanges for every touched step in a multi-step linkage batch (P1-3)', async () => {
    const { deps } = makeDeps(twoStepGraph());
    const response = await mutateDraft(deps, {
      mutations: [
        { kind: 'updateStep', nodeId: 's1', patch: { label: '抓取 v2' } },
        { kind: 'updateStep', nodeId: 's2', patch: { label: '表格 v2' } },
      ],
      baseRevision: 1,
      graphId: 'g-2',
      dryRun: true,
      origin: 'agent',
    });
    const nameChanges = (response.fieldChanges ?? []).filter((change) => change.scope === 'name');
    expect(nameChanges).toHaveLength(2);
    expect(nameChanges.map((change) => change.after)).toEqual(
      expect.arrayContaining(['抓取 v2', '表格 v2']),
    );
  });

  it('rejects promotion verbs in an agent-origin batch (P1-4)', async () => {
    const { deps, savedCount } = makeDeps(graphWith(step('writer')));
    await expect(
      mutateDraft(deps, {
        mutations: [{ kind: 'exportLightToSkill', nodeId: 'step-1', targetSkillId: 'public' }],
        baseRevision: 1,
        graphId: 'g-1',
        origin: 'agent',
      }),
    ).rejects.toThrow(/不允许|公共技能/u);
    expect(savedCount()).toBe(0);
  });

});
