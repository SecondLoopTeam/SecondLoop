import { describe, expect, it } from 'vitest';
import {
  applyMutations,
  validateTypes,
  type GraphIR,
  type GraphMutation,
  type SkillSummary,
} from '@secondloop/core';
import { proposeMutations } from './agent.js';

/**
 * One-sentence workflow generation on a *blank* canvas.
 *
 * The proposal has to be self-contained: the nodes and the edges between them arrive in
 * the same list, so every `connect` names an id that only a preceding `addArtifact` /
 * `addStep` in that list created. Sanitising each edge against the graph as it stood
 * *before* the proposal dropped all of them, and an empty canvas "generated" a handful of
 * disconnected nodes — the graph-editing endpoint's whole job, silently half-done.
 *
 * The graph here is checked after the real `applyMutations`, not by inspecting the
 * mutation list, because "the list still contains a connect" is not the property that
 * matters; "the resulting graph is wired" is.
 */

const PROPOSAL: GraphMutation[] = [
  {
    kind: 'addArtifact',
    node: {
      id: 'brief',
      nodeType: 'artifact',
      label: 'Topic brief',
      dataType: { media: 'markdown', cardinality: 'single' },
      sourceInput: { value: '冷萃咖啡液' },
    },
  },
  {
    kind: 'addStep',
    node: {
      id: 'write-note',
      nodeType: 'step',
      label: 'Write the note',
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
      budget: { maxSteps: 15, maxTokens: 8192, timeoutSec: 600 },
    },
  },
  {
    kind: 'addArtifact',
    node: {
      id: 'note',
      nodeType: 'artifact',
      label: 'Note',
      dataType: { media: 'json', cardinality: 'single' },
    },
  },
  { kind: 'connect', edge: { source: 'brief', target: 'write-note', slot: 'brief' } },
  { kind: 'connect', edge: { source: 'write-note', target: 'note', slot: 'note' } },
];

const EMPTY_GRAPH: GraphIR = {
  graphId: 'graph-blank',
  version: 1,
  nodes: [],
  edges: [],
  blackboardSchemaVersion: 1,
};

function gatewayReplying(reply: unknown): {
  invokeFastNode: (params: unknown) => Promise<{ outputText: string }>;
} {
  return {
    invokeFastNode: async () => ({ outputText: JSON.stringify(reply) }),
  };
}

async function propose(graph: GraphIR, mutations: GraphMutation[]): Promise<GraphIR> {
  const result = await proposeMutations({
    llmGateway: gatewayReplying({ summary: '搭一条流程', mutations }) as never,
    config: { actorId: 'operator' } as never,
    graph,
    blackboard: { entries: {}, assetUris: {}, version: 1, contentHash: '' } as never,
    skills: [],
    scope: { kind: 'graph' },
    instruction: '写一条冷萃咖啡小红书图文',
  });
  return applyMutations(graph, result.mutations).graph;
}

describe('proposeMutations on a blank canvas', () => {
  it('refuses an empty upstream reply instead of proposing nothing', async () => {
    // Observed live: the relay sometimes streams no deltas at all. Treating that as a
    // successful "no change" produced a workflow whose canvas was blank, and the operator
    // had no way to tell that apart from a model that simply had nothing to say.
    await expect(
      proposeMutations({
        llmGateway: { invokeFastNode: async () => ({ outputText: '   ' }) } as never,
        config: { actorId: 'operator' } as never,
        graph: EMPTY_GRAPH,
        blackboard: { entries: {}, assetUris: {}, version: 1, contentHash: '' } as never,
        skills: [],
        scope: { kind: 'graph' },
        instruction: '写一条冷萃咖啡小红书图文',
      }),
    ).rejects.toThrow(/没有返回任何内容/u);
  });

  it('keeps the connects that wire up nodes added in the same proposal', async () => {
    const result = await propose(EMPTY_GRAPH, PROPOSAL);

    expect(result.nodes.map((node) => node.id)).toEqual(['brief', 'write-note', 'note']);
    expect(result.edges.map((edge) => `${edge.source}->${edge.target}:${edge.slot}`)).toEqual([
      'brief->write-note:brief',
      'write-note->note:note',
    ]);
    // Wired correctly means no type complaints either: a proposal that produced the right
    // edges but the wrong ports would still be a broken workflow.
    expect(validateTypes(result).filter((diagnostic) => diagnostic.state === 'incompatible')).toEqual(
      [],
    );
  });

  it('still drops connects that name a node the proposal never creates', async () => {
    const dangling: GraphMutation[] = [
      PROPOSAL[0] as GraphMutation,
      { kind: 'connect', edge: { source: 'brief', target: 'ghost', slot: 'brief' } },
    ];
    const result = await propose(EMPTY_GRAPH, dangling);

    expect(result.nodes.map((node) => node.id)).toEqual(['brief']);
    expect(result.edges).toEqual([]);
  });
});

describe('proposeMutations prompt — real account connections', () => {
  const BROWSER_SKILL: SkillSummary = {
    uri: 'skill://douyin-crawl',
    name: 'douyin-crawl',
    description: '抓抖音数据',
    allowedTools: ['browser_goto', 'browser_snapshot'],
    executionTier: 'agentic',
    inputs: [],
    outputs: [
      { slot: 'data', label: 'Data', required: true, dataType: { media: 'json', cardinality: 'single' } },
    ],
    configSchema: [],
  };

  async function capturePrompt(extra: {
    skills?: SkillSummary[];
    browserProfiles?: Parameters<typeof proposeMutations>[0]['browserProfiles'];
  }): Promise<string> {
    let captured = '';
    await proposeMutations({
      llmGateway: {
        invokeFastNode: async (params: { messages: Array<{ content: unknown }> }) => {
          captured = String(params.messages[0]?.content ?? '');
          return { outputText: '{"summary":"","mutations":[]}' };
        },
      } as never,
      config: { actorId: 'operator' } as never,
      graph: EMPTY_GRAPH,
      blackboard: { entries: {}, assetUris: {}, version: 1, contentHash: '' } as never,
      skills: extra.skills ?? [],
      scope: { kind: 'graph' },
      instruction: '用我的抖音测试号抓一份热门视频',
      ...(extra.browserProfiles === undefined ? {} : { browserProfiles: extra.browserProfiles }),
    });
    return captured;
  }

  it('lists the real connection and marks the browser skill so the model can bind it', async () => {
    const prompt = await capturePrompt({
      skills: [BROWSER_SKILL],
      browserProfiles: [
        {
          id: 'p1',
          workspaceId: 'ws',
          ownerActorId: 'op',
          profileKey: 'douyin-test',
          displayName: '抖音测试号',
          startUrl: 'https://www.douyin.com/login',
          allowedDomains: ['douyin.com', '*.douyin.com'],
          status: 'active',
          stateVersion: 0,
          updatedAt: '2026-01-01T00:00:00Z',
        },
      ],
    });

    expect(prompt).toContain('可用账号连接');
    expect(prompt).toContain('douyin-test');
    expect(prompt).toContain('抖音测试号');
    expect(prompt).toContain('www.douyin.com');
    // The binding field is named explicitly…
    expect(prompt).toContain('browserProfileKey');
    // …and the browser-capable skill is flagged in the palette.
    expect(prompt).toMatch(/douyin-crawl.*browser/iu);
  });

  it('tells the model to suggest creating a connection when none matches', async () => {
    const prompt = await capturePrompt({ browserProfiles: [] });
    expect(prompt).toContain('（暂无）');
    expect(prompt).toContain('新建');
  });
});