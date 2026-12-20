import { describe, expect, it } from 'vitest';
import {
  applyMutations,
  applyMutationsLenient,
  validateGraph,
  validateTypes,
  type GraphIR,
  type GraphMutation,
  type SkillSummary,
} from '@secondloop/core';
import { proposeMutations, runBuildAgent, sanitizeMutations } from './agent.js';
import { OBJECTIVE_FIDELITY_RULES } from './graph-mutation-contract.js';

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
      budget: { maxTokens: 8192 },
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

  it('lists the real connection, marks the browser skill, and defaults to no binding', async () => {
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
    // …but binding is opt-in only; the old "match the site and bind it" rule is gone.
    expect(prompt).toContain('默认不绑账号');
    expect(prompt).toContain('pending_login');
    expect(prompt).toContain('config.objective');
    expect(prompt).not.toContain('Target URL 可选');
    expect(prompt).toContain('browser-agent');
    expect(prompt).toContain('web-researcher');
    expect(prompt).not.toContain('命中上述某个站点');
    // …and the browser-capable skill is flagged in the palette.
    expect(prompt).toMatch(/douyin-crawl.*browser/iu);
  });

  it('tells the model to leave browser steps unbound when no connection exists', async () => {
    const prompt = await capturePrompt({ browserProfiles: [] });
    expect(prompt).toContain('（暂无）');
    expect(prompt).toContain('默认不绑账号');
    expect(prompt).toContain('不要凭空编造 profileKey');
    expect(prompt).toContain('browser-agent');
  });
});

describe('proposeMutations prompt — objective field fidelity', () => {
  async function capture(instruction: string): Promise<string> {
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
      skills: [],
      scope: { kind: 'graph' },
      instruction,
    });
    return captured;
  }

  it('renders the shared fidelity rules for a latest-N like-count instruction', async () => {
    const prompt = await capture('给定一个抖音用户 id，打开他的主页，抓取最新 20 个视频的点赞数');
    const rules = OBJECTIVE_FIDELITY_RULES.join('\n');
    expect(prompt).toContain(rules);
    // The rules steer both the step objective and the artifact contract, and forbid
    // inventing fields a list page does not show (which is what forced detail-page visits).
    expect(rules).toContain('明确点名');
    expect(rules).toContain('requiredFields');
    expect(rules).toContain('最新 N 条');
    expect(rules).toContain('页面展示顺序');
    expect(rules).toContain('null');
    // Rules sit after the hard rules so they read as a constraint on the proposal.
    expect(prompt.indexOf('Hard rules:')).toBeLessThan(prompt.indexOf(rules));
    // Generic across sites: no site name or fabricated field key baked into the rule.
    expect(rules).not.toMatch(/douyin|抖音|publishTime|publish_time/iu);
  });
});
/**
 * The P0-1 regression: the real `group/deepseek-flash` model repeatedly produced a graph whose
 * only step declared `inputs: []` and whose only artifact was fed *by* that step, so there was
 * no entry artifact and the step was orphaned. `applyMutationsLenient` rejected it with an
 * opaque "方案无法应用". These tests pin the bounded repair loop that feeds the exact validator
 * error back to the model, mirroring the chat panel's tool loop.
 */
const DOUYIN_PROFILE = {
  id: 'p1',
  workspaceId: 'ws',
  ownerActorId: 'op',
  profileKey: 'douyin-test',
  displayName: '抖音测试号',
  startUrl: 'https://www.douyin.com',
  allowedDomains: ['douyin.com', '*.douyin.com'],
  status: 'active',
  stateVersion: 0,
  updatedAt: '2026-01-01T00:00:00Z',
} as const;

const WEB_RESEARCHER: SkillSummary = {
  uri: 'skill://web-researcher',
  name: 'web-researcher',
  description: '浏览器调研',
  allowedTools: ['browser_goto', 'browser_snapshot', 'browser_extract'],
  executionTier: 'agentic',
  inputs: [],
  outputs: [
    { slot: 'report', label: 'Report', required: true, dataType: { media: 'json', cardinality: 'single' } },
  ],
  configSchema: [],
};

/** The exact shape the real model emitted (captured live): step inputs [], artifact fed by the step. */
const REAL_FAILURE_REPLY = {
  summary: '用抖音测试号抓取前 20 个视频点赞数',
  mutations: [
    {
      kind: 'addStep',
      node: {
        id: 'step_douyin_scrape',
        nodeType: 'step',
        label: '抓取抖音主页视频点赞',
        kind: 'skill',
        executionTier: 'agentic',
        skillRef: { skillId: 'web-researcher', skillVersion: '1.0.0' },
        inputs: [],
        outputs: [
          {
            slot: 'report',
            label: '报告',
            required: true,
            dataType: { media: 'json', cardinality: 'single' },
          },
        ],
        config: { targetUrl: 'https://www.douyin.com', objective: '抓取点赞', browserProfileKey: 'douyin-test' },
        budget: { maxTokens: 8192 },
      },
    },
    {
      kind: 'addArtifact',
      node: {
        id: 'artifact_douyin_report',
        nodeType: 'artifact',
        label: '抖音视频点赞报告',
        dataType: { media: 'json', cardinality: 'single' },
      },
    },
    {
      kind: 'connect',
      edge: { source: 'step_douyin_scrape', target: 'artifact_douyin_report', slot: 'report', kind: 'data' },
    },
  ],
};

/** The corrected build: an entry artifact, a fed step with a real input port, and an output artifact. */
const CORRECTED_REPLY = {
  summary: '抖音视频抓取：入口需求 → 抓取步骤 → JSON 报告',
  mutations: [
    {
      kind: 'addArtifact',
      node: {
        id: 'douyin-brief',
        nodeType: 'artifact',
        label: '抓取需求',
        dataType: { media: 'markdown', cardinality: 'single' },
        sourceInput: { value: '登录抖音，进入任意账号主页，抓取前 20 个视频的点赞数' },
      },
    },
    {
      kind: 'addStep',
      node: {
        id: 'douyin-scraper',
        nodeType: 'step',
        label: '登录抖音并抓取',
        kind: 'skill',
        executionTier: 'agentic',
        skillRef: { skillId: 'web-researcher', skillVersion: '1.0.0' },
        inputs: [
          { slot: 'target', label: '抓取需求', required: true, dataType: { media: 'markdown', cardinality: 'single' } },
        ],
        outputs: [
          { slot: 'report', label: '报告', required: true, dataType: { media: 'json', cardinality: 'single' } },
        ],
        config: { targetUrl: 'https://www.douyin.com', objective: '抓取点赞', browserProfileKey: 'douyin-test' },
        budget: { maxTokens: 8192 },
      },
    },
    {
      kind: 'addArtifact',
      node: {
        id: 'douyin-report',
        nodeType: 'artifact',
        label: '抖音视频点赞报告',
        dataType: { media: 'json', cardinality: 'single' },
      },
    },
    { kind: 'connect', edge: { source: 'douyin-brief', target: 'douyin-scraper', slot: 'target' } },
    { kind: 'connect', edge: { source: 'douyin-scraper', target: 'douyin-report', slot: 'report' } },
  ],
};

const OTHER_INVALID_REPLY = {
  summary: '另一个坏方案',
  mutations: [
    {
      kind: 'addStep',
      node: {
        id: 'solo',
        nodeType: 'step',
        label: 'Solo',
        kind: 'light',
        executionTier: 'fast',
        lightSpec: { mode: 'inline_prompt', prompt: 'x' },
        inputs: [],
        outputs: [],
        config: {},
        budget: { maxTokens: 100 },
      },
    },
  ],
};

const THIRD_INVALID_REPLY = {
  summary: '第三个坏方案',
  mutations: [
    {
      kind: 'addArtifact',
      node: {
        id: 'c-brief',
        nodeType: 'artifact',
        label: 'C 需求',
        dataType: { media: 'markdown', cardinality: 'single' },
      },
    },
    {
      kind: 'addStep',
      node: {
        id: 'c-step',
        nodeType: 'step',
        label: 'C Step',
        kind: 'light',
        executionTier: 'fast',
        inputs: [
          {
            slot: 'in',
            label: 'In',
            required: true,
            dataType: { media: 'markdown', cardinality: 'single' },
          },
        ],
        outputs: [
          {
            slot: 'out',
            label: 'Out',
            required: true,
            dataType: { media: 'markdown', cardinality: 'single' },
          },
        ],
        config: {},
        budget: { maxTokens: 100 },
      },
    },
    {
      kind: 'addArtifact',
      node: {
        id: 'c-out',
        nodeType: 'artifact',
        label: 'C Out',
        dataType: { media: 'markdown', cardinality: 'single' },
      },
    },
    { kind: 'connect', edge: { source: 'c-brief', target: 'c-step', slot: 'in' } },
    { kind: 'connect', edge: { source: 'c-step', target: 'c-out', slot: 'out' } },
  ],
};

function sequencedGateway(replies: unknown[]): {
  prompts: string[];
  gateway: { invokeFastNode: (params: { messages: Array<{ content: unknown }> }) => Promise<{ outputText: string }> };
} {
  const prompts: string[] = [];
  let index = 0;
  return {
    prompts,
    gateway: {
      invokeFastNode: async (params) => {
        prompts.push(String(params.messages[0]?.content ?? ''));
        const reply = replies[Math.min(index, replies.length - 1)];
        index += 1;
        return { outputText: JSON.stringify(reply) };
      },
    },
  };
}

const DOUYIN_INSTRUCTION = '登录抖音，随便找一个账号，进入他的主页，抓取前 20 个视频，获取每个视频的点赞数量';

function proposeDouyin(replies: unknown[]) {
  const seq = sequencedGateway(replies);
  return {
    prompts: seq.prompts,
    run: () =>
      proposeMutations({
        llmGateway: seq.gateway as never,
        config: { actorId: 'operator' } as never,
        graph: EMPTY_GRAPH,
        blackboard: { entries: {}, assetUris: {}, version: 1, contentHash: '' } as never,
        skills: [WEB_RESEARCHER],
        scope: { kind: 'graph' },
        instruction: DOUYIN_INSTRUCTION,
        browserProfiles: [DOUYIN_PROFILE] as never,
      }),
  };
}

function runBuildDouyin(replies: unknown[]) {
  const seq = sequencedGateway(replies);
  const rounds: number[] = [];
  const repairs: Array<{ round: number; reason: string }> = [];
  const validations: Array<{ round: number; ok: boolean; conflicts: string[] }> = [];
  const drafts: number[] = [];
  return {
    prompts: seq.prompts,
    rounds,
    repairs,
    validations,
    drafts,
    run: () =>
      runBuildAgent({
        llmGateway: seq.gateway as never,
        config: { actorId: 'operator' } as never,
        graph: EMPTY_GRAPH,
        blackboard: { entries: {}, assetUris: {}, version: 1, contentHash: '' } as never,
        skills: [WEB_RESEARCHER],
        instruction: DOUYIN_INSTRUCTION,
        browserProfiles: [DOUYIN_PROFILE] as never,
        onRoundStarted: (round) => {
          rounds.push(round);
        },
        onDraft: (_mutations, round) => {
          drafts.push(round);
        },
        onValidation: (round, ok, conflicts) => {
          validations.push({ round, ok, conflicts });
        },
        onRepairRound: (round, reason) => {
          repairs.push({ round, reason });
        },
      }),
  };
}

describe('proposeMutations bounded repair loop (P0-1)', () => {
  it('repairs the real "step inputs [] / no entry artifact" payload into a valid, wired graph', async () => {
    const { run, prompts } = proposeDouyin([REAL_FAILURE_REPLY, CORRECTED_REPLY]);
    const result = await run();

    // The proposal now survives the same apply+validate the route uses.
    const applied = applyMutationsLenient(EMPTY_GRAPH, result.mutations);
    expect(applied.graph.nodes.length).toBeGreaterThan(0);
    expect(validateGraph(applied.graph)).toEqual([]);
    expect(validateTypes(applied.graph).filter((d) => d.state === 'incompatible')).toEqual([]);

    // The browser step kept the real account binding.
    const step = applied.graph.nodes.find((node) => node.id === 'douyin-scraper');
    expect((step as { config?: { browserProfileKey?: string } } | undefined)?.config?.browserProfileKey).toBe(
      'douyin-test',
    );

    // The second turn was told exactly why the first was rejected.
    expect(prompts.length).toBe(2);
    expect(prompts[1]).toMatch(/REJECTED/u);
    expect(prompts[1]).toContain('既没有输入端口');
  });

  it('turns one Douyin instruction into a valid workflow with the browserProfileKey bound', async () => {
    const { run } = proposeDouyin([CORRECTED_REPLY]);
    const result = await run();

    const applied = applyMutationsLenient(EMPTY_GRAPH, result.mutations).graph;
    expect(validateGraph(applied)).toEqual([]);
    expect(applied.nodes.filter((node) => node.nodeType === 'step')).toHaveLength(1);
    const step = applied.nodes.find((node) => node.nodeType === 'step');
    expect((step as { config?: { browserProfileKey?: string } }).config?.browserProfileKey).toBe('douyin-test');
  });

  it('stops after two consecutive identical failures and returns the last proposal for the route gate', async () => {
    const { run, prompts } = proposeDouyin([REAL_FAILURE_REPLY]);
    // Does not throw: the proposer hands the last attempt back so the route's own
    // applyMutationsLenient gate renders its clear Chinese 4xx and logs the rejection.
    const result = await run();
    // Anti-idle exit: the same validator error twice in a row ends the repair loop.
    expect(prompts.length).toBe(2);
    expect(result.mutations.length).toBeGreaterThan(0);
    // Still unusable, so the downstream gate (not a raw English 500) is what surfaces it.
    expect(() => applyMutationsLenient(EMPTY_GRAPH, result.mutations)).toThrow();
  });

  it('soft-pauses after three consecutive failed rounds instead of repairing forever (Issue #35)', async () => {
    const captured = runBuildDouyin([
      REAL_FAILURE_REPLY,
      OTHER_INVALID_REPLY,
      THIRD_INVALID_REPLY,
      CORRECTED_REPLY,
    ]);
    const result = await captured.run();
    // Three distinct failures in a row trip the soft pause; the fixable fourth round is NOT
    // auto-run (it stays reachable through `continue`), so only three prompts were sent.
    expect(captured.prompts.length).toBe(3);
    expect(result.status).toBe('paused_max_rounds');
    expect(result.rounds).toBe(3);

    // Protocol #1: every build event round is 1-based and round_started precedes each round.
    expect(captured.rounds).toEqual([1, 2, 3]);
    expect(captured.drafts).toEqual([1, 2, 3]);
    // Protocol #2: EVERY failed round (including the third that pauses) emits a validation
    // (ok:false, non-empty conflicts) and a repair_round with its own 1-based round.
    expect(captured.validations.map((v) => v.round)).toEqual([1, 2, 3]);
    for (const validation of captured.validations) {
      expect(validation.ok).toBe(false);
      expect(validation.conflicts.length).toBeGreaterThan(0);
    }
    expect(captured.repairs.map((r) => r.round)).toEqual([1, 2, 3]);
    // The last attempt is still handed back so the route gate renders its Chinese 4xx.
    expect(result.finalMutations?.length ?? 0).toBeGreaterThan(0);
    expect(() => applyMutationsLenient(EMPTY_GRAPH, result.finalMutations ?? [])).toThrow();
  });

  it('soft-pauses on a historical A↔B repeat rather than breaking (Issue #35)', async () => {
    // Each turn differs from the one immediately before it, so an adjacent-only streak check
    // would loop forever; historical repeat detection pauses at the first repeated proposal.
    const captured = runBuildDouyin([
      REAL_FAILURE_REPLY,
      OTHER_INVALID_REPLY,
      REAL_FAILURE_REPLY,
      CORRECTED_REPLY,
    ]);
    const result = await captured.run();
    expect(captured.prompts.length).toBe(3);
    expect(result.status).toBe('paused_duplicate');
    expect(result.rounds).toBe(3);
    // Even the duplicate round reports its conflict + repair reason (1-based).
    expect(captured.repairs.map((r) => r.round)).toEqual([1, 2, 3]);
    for (const validation of captured.validations) {
      expect(validation.ok).toBe(false);
      expect(validation.conflicts.length).toBeGreaterThan(0);
    }
    // The repaired proposal was never reached; the last attempt is still unusable.
    expect(() => applyMutationsLenient(EMPTY_GRAPH, result.finalMutations ?? [])).toThrow();
  });

  it('teaches the one-shot prompt the well-formedness rules and shows the minimal example', async () => {
    const { run, prompts } = proposeDouyin([{ summary: '', mutations: [] }]);
    await run();
    expect(prompts[0]).toContain('ENTRY artifact');
    expect(prompts[0]).toContain('inputs: []');
    expect(prompts[0]).toContain('Minimal end-to-end example');
  });
});

describe('proposeMutations prompt — shared settings context', () => {
  it('injects existing shared params/assets and never leaks a secret plaintext', async () => {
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
      blackboard: {
        version: 2,
        contentHash: 'x',
        // A mistakenly-stored secret plaintext must still never reach the prompt.
        entries: { brandTone: '科技极客', dbPassword: 'hunter2' },
        assetUris: {},
        params: [
          { key: 'brandTone', secret: false },
          { key: 'targetAccount', secret: false },
          { key: 'dbPassword', secret: true },
        ],
        secretRefs: { dbPassword: { vaultId: 'v1', version: 1, filled: true } },
        assets: [{ slotId: 'brand-manual', name: '品牌手册', purpose: '参考', uploaded: false }],
      } as never,
      skills: [],
      scope: { kind: 'graph' },
      instruction: '用品牌手册做图文',
    });

    // Non-secret value and pending slot are visible to the model…
    expect(captured).toContain('brandTone');
    expect(captured).toContain('科技极客');
    expect(captured).toContain('品牌手册');
    expect(captured).toContain('待上传');
    // …a secret is surfaced only as key + filled state, never the plaintext.
    expect(captured).toContain('dbPassword');
    expect(captured).toMatch(/dbPassword.*(已填值|待填写).*敏感已隐藏/u);
    expect(captured).not.toContain('hunter2');
    // …and the prompt teaches the reference syntax and the proactive-planning rules.
    expect(captured).toContain('{{param:key}}');
    expect(captured).toContain('assetSlots');
    expect(captured).toContain('secret:true');
  });
});

describe('sanitizeMutations — secret split bypass (P1-4)', () => {
  it('drops a plaintext entry for a key declared secret by an earlier setBlackboard in the same batch', () => {
    const mutations = [
      { kind: 'setBlackboard', params: [{ key: 'apiToken', secret: true }] },
      { kind: 'setBlackboard', entries: { apiToken: 'PLAINTEXTVALUE' } },
    ] as never;

    const result = sanitizeMutations(mutations, EMPTY_GRAPH);
    // The second setBlackboard must be dropped: it writes a value into entries for a key the
    // batch already declared `secret:true` (otherwise the plaintext would reach draft_ready).
    const wrotePlaintext = result.some(
      (mutation: { kind?: string; entries?: Record<string, unknown> }) =>
        mutation.kind === 'setBlackboard' &&
        typeof mutation.entries === 'object' &&
        mutation.entries !== null &&
        mutation.entries['apiToken'] !== undefined,
    );
    expect(wrotePlaintext).toBe(false);
    // The declaration itself survives.
    expect(
      result.some(
        (mutation: { kind?: string; params?: unknown }) =>
          mutation.kind === 'setBlackboard' && Array.isArray(mutation.params),
      ),
    ).toBe(true);
  });
});

describe('runBuildAgent — continue context (P2-3)', () => {
  it('injects the last valid draft summary into the prompt when provided', async () => {
    let capturedPrompt = '';
    await runBuildAgent({
      llmGateway: {
        invokeFastNode: async (params: { messages: Array<{ content: unknown }> }) => {
          capturedPrompt = String(params.messages[0]?.content ?? '');
          return { outputText: JSON.stringify(CORRECTED_REPLY), usage: { promptTokens: 0, completionTokens: 0, sandboxSeconds: 0, modelCalls: 1 } };
        },
      } as never,
      config: { actorId: 'operator' } as never,
      graph: EMPTY_GRAPH,
      blackboard: { entries: {}, assetUris: {}, version: 1, contentHash: '' } as never,
      skills: [WEB_RESEARCHER],
      instruction: '继续修复',
      previousDraftSummary: 'Nodes:\n- step douyin-scraper (抓取)',
    });

    expect(capturedPrompt).toContain('Previous valid draft');
    expect(capturedPrompt).toContain('douyin-scraper');
  });
});
