import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  applyMutations,
  applyMutationsLenient,
  validateGraph,
  validateTypes,
  type AgentScope,
  type GraphIR,
  type GraphMutation,
  type ProvenanceSkill,
  type SkillSummary,
  type StepNode,
} from '@secondloop/core';
import {
  describeNode,
  detectSubtreeScopeViolation,
  proposeMutations,
  runBuildAgent,
  sanitizeMutations,
  subtreeEditableNodeIds,
  PRIVATE_STEP_TUNING_RULES,
  REQUIRED_FIELDS_CONTRACT_RULES,
} from './agent.js';
import { ITEM_EXECUTION_GUIDANCE, OBJECTIVE_FIDELITY_RULES } from './graph-mutation-contract.js';
import { listProvenanceSkills } from './skills.js';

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
    role: 'business',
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

  it('renders the port requiredFields contract with the canonical array-element path syntax', async () => {
    const prompt = await capture('把点赞报告转成 Markdown 表格，包含链接列');
    const rules = REQUIRED_FIELDS_CONTRACT_RULES.join('\n');
    expect(prompt).toContain(rules);
    expect(rules).toContain('inputs[].dataType.requiredFields');
    expect(rules).toContain('outputs[].dataType.requiredFields');
    expect(rules).toContain('videos[].link');
    for (const kind of ['string', 'number', 'boolean', 'array', 'object']) {
      expect(rules).toContain(kind);
    }
  });

  it('renders the private-step tuning rule so objective and private skillMarkdown stay consistent', async () => {
    const prompt = await capture('把这一步改成不要搜索，直接把 URL 拼好访问');
    const rules = PRIVATE_STEP_TUNING_RULES.join('\n');
    expect(prompt).toContain(rules);
    // The rule ties an objective change on a private step to a matching edit of its own
    // skillMarkdown, and keeps public read-only steps untouched.
    expect(rules).toContain('config.objective');
    expect(rules).toContain('skillMarkdown');
    expect(rules).toContain('公共只读步骤');
    expect(rules).toContain('forkSkillVariant');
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

const BROWSER_SKILL: SkillSummary = {
  uri: 'skill://browser-agent',
  name: 'browser-agent',
  description: '浏览器调研',
  role: 'business',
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
        skillRef: { skillId: 'browser-agent', skillVersion: '1.0.0' },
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
        skillRef: { skillId: 'browser-agent', skillVersion: '1.0.0' },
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
        skills: [BROWSER_SKILL],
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
        skills: [BROWSER_SKILL],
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

  it('has no fixed repair-round cap: distinct failures keep repairing until one passes', async () => {
    const captured = runBuildDouyin([
      REAL_FAILURE_REPLY,
      OTHER_INVALID_REPLY,
      THIRD_INVALID_REPLY,
      CORRECTED_REPLY,
    ]);
    const result = await captured.run();
    // Four distinct rounds all run; the fourth (valid) proposal completes instead of an
    // artificial three-round pause stopping the loop before it converges.
    expect(captured.prompts.length).toBe(4);
    expect(result.status).toBe('completed');
    expect(result.rounds).toBe(4);

    // Protocol #1: every build event round is 1-based and round_started precedes each round.
    expect(captured.rounds).toEqual([1, 2, 3, 4]);
    expect(captured.drafts).toEqual([1, 2, 3, 4]);
    // Protocol #2: EVERY failed round emits a validation (ok:false, non-empty conflicts) and
    // a repair_round with its own 1-based round; the successful fourth does not.
    expect(captured.validations.map((v) => v.round)).toEqual([1, 2, 3, 4]);
    for (const validation of captured.validations.slice(0, 3)) {
      expect(validation.ok).toBe(false);
      expect(validation.conflicts.length).toBeGreaterThan(0);
    }
    expect(captured.repairs.map((r) => r.round)).toEqual([1, 2, 3]);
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
      skills: [BROWSER_SKILL],
      instruction: '继续修复',
      previousDraftSummary: 'Nodes:\n- step douyin-scraper (抓取)',
    });

    expect(capturedPrompt).toContain('Previous valid draft');
    expect(capturedPrompt).toContain('douyin-scraper');
  });
});


/* ---------- Issue #51: step provenance gate and grouped palette ---------- */

const BASE_BROWSER_MARKDOWN = `---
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

使用浏览器工具完成操作者的网页任务。
`;

const BUSINESS_MARKDOWN = `---
name: xhs-note-writer
description: 写小红书图文
role: business
executionTier: fast
inputs: []
outputs: []
configSchema: []
---

# 写作规范

按小红书风格写文案。
`;

const META_MARKDOWN = `---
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

const BASE_BROWSER_SKILL: SkillSummary = {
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

const BUSINESS_SKILL: SkillSummary = {
  uri: 'skill://xhs-note-writer',
  name: 'xhs-note-writer',
  description: '写小红书图文',
  role: 'business',
  allowedTools: [],
  executionTier: 'fast',
  inputs: [],
  outputs: [],
  configSchema: [],
};

const META_SKILL: SkillSummary = {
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

const BASE_PROVENANCE: ProvenanceSkill = {
  name: 'browser-agent',
  role: 'base',
  skillMarkdown: BASE_BROWSER_MARKDOWN,
};
const BUSINESS_PROVENANCE: ProvenanceSkill = {
  name: 'xhs-note-writer',
  role: 'business',
  skillMarkdown: BUSINESS_MARKDOWN,
};
const META_PROVENANCE: ProvenanceSkill = {
  name: 'meta-skill-test',
  role: 'meta',
  skillMarkdown: META_MARKDOWN,
};

function skillReply(skillId: string, config: Record<string, unknown> = {}) {
  return {
    summary: `使用技能 ${skillId}`,
    mutations: [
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
    ],
  };
}

function stepOf(graph: GraphIR, id: string): StepNode {
  const node = graph.nodes.find((candidate) => candidate.id === id);
  if (node === undefined || node.nodeType !== 'step') throw new Error(`missing step ${id}`);
  return node;
}

function buildAgentParams(
  replies: unknown[],
  extra: {
    skills: SkillSummary[];
    provenanceSkills: ProvenanceSkill[];
    instruction?: string;
    onRepairRound?: (round: number, reason: string) => void;
    onDraft?: (mutations: GraphMutation[], round: number) => void;
    onRoundResult?: (outcome: {
      round: number;
      ok: boolean;
      validatorReason?: string;
      lastValidDraft?: unknown;
    }) => void;
  },
) {
  const seq = sequencedGateway(replies);
  return {
    prompts: seq.prompts,
    run: () =>
      runBuildAgent({
        llmGateway: seq.gateway as never,
        config: { actorId: 'operator' } as never,
        graph: EMPTY_GRAPH,
        blackboard: { entries: {}, assetUris: {}, version: 1, contentHash: '' } as never,
        skills: extra.skills,
        provenanceSkills: extra.provenanceSkills,
        instruction: extra.instruction ?? '给定一个抖音账号，抓取主页最近 20 条视频点赞数',
        ...(extra.onRepairRound === undefined ? {} : { onRepairRound: extra.onRepairRound }),
        ...(extra.onDraft === undefined ? {} : { onDraft: extra.onDraft }),
        ...(extra.onRoundResult === undefined
          ? {}
          : { onRoundResult: (outcome) => {
              extra.onRoundResult?.({
                round: outcome.round,
                ok: outcome.ok,
                ...(outcome.validatorReason === undefined
                  ? {}
                  : { validatorReason: outcome.validatorReason }),
                ...(outcome.lastValidDraft === undefined
                  ? {}
                  : { lastValidDraft: outcome.lastValidDraft }),
              });
            } }),
      }),
  };
}

describe('runBuildAgent — step provenance gate (Issue #51)', () => {
  it('auto-derives a private variant for a base step with zero extra model rounds', async () => {
    const repairs: string[] = [];
    const captured = buildAgentParams([skillReply('browser-agent', { objective: '采集抖音点赞数' })], {
      skills: [BASE_BROWSER_SKILL],
      provenanceSkills: [BASE_PROVENANCE],
      onRepairRound: (_round, reason) => repairs.push(reason),
    });
    const result = await captured.run();

    expect(captured.prompts).toHaveLength(1);
    expect(repairs).toEqual([]);
    expect(result.status).toBe('completed');
    expect(result.rounds).toBe(1);
    expect((result.finalMutations ?? []).map((mutation) => mutation.kind)).toContain('forkSkillVariant');
    const applied = applyMutations(EMPTY_GRAPH, result.finalMutations ?? []).graph;
    const step = stepOf(applied, 's-skill');
    expect(step.skillRef?.variant?.baseSkillId).toBe('browser-agent');
    expect(step.skillRef?.variant?.skillMarkdown).toContain('browser_goto');
    expect(step.skillRef?.variant?.skillMarkdown).toContain('## 本工作流任务指令');
    expect(step.skillRef?.variant?.skillMarkdown).toContain('采集抖音点赞数');
  });

  it('rejects an unknown skillId with a Chinese repair reason, then accepts the corrected reply', async () => {
    const captured = buildAgentParams([skillReply('ghost-skill'), skillReply('browser-agent')], {
      skills: [BASE_BROWSER_SKILL],
      provenanceSkills: [BASE_PROVENANCE],
    });
    const result = await captured.run();

    expect(captured.prompts).toHaveLength(2);
    expect(captured.prompts[1]).toContain('REJECTED');
    expect(captured.prompts[1]).toContain('不存在的技能');
    expect(captured.prompts[1]).toContain('ghost-skill');
    expect(result.status).toBe('completed');
    const applied = applyMutations(EMPTY_GRAPH, result.finalMutations ?? []).graph;
    expect(stepOf(applied, 's-skill').skillRef?.skillId).toBe('browser-agent');
  });

  it('blocks a meta skill for an ordinary instruction and retries with a Chinese reason', async () => {
    const captured = buildAgentParams([skillReply('meta-skill-test'), { summary: '改用轻量步骤', mutations: PROPOSAL }], {
      skills: [META_SKILL],
      provenanceSkills: [META_PROVENANCE],
    });
    const result = await captured.run();

    expect(captured.prompts).toHaveLength(2);
    expect(captured.prompts[1]).toContain('系统元技能');
    expect(captured.prompts[1]).toContain('meta-skill-test');
    expect(result.status).toBe('completed');
    const applied = applyMutations(EMPTY_GRAPH, result.finalMutations ?? []).graph;
    expect(applied.nodes.some((node) => node.id === 's-skill')).toBe(false);
  });

  it('allows a meta skill when the instruction explicitly asks for skill-package authoring', async () => {
    const captured = buildAgentParams([skillReply('meta-skill-test')], {
      skills: [META_SKILL],
      provenanceSkills: [META_PROVENANCE],
      instruction: '帮我创建一个技能包，把这条流程封装成 skill',
    });
    const result = await captured.run();

    expect(captured.prompts).toHaveLength(1);
    expect(captured.prompts[0]).toContain('元技能（仅技能包任务）');
    expect(captured.prompts[0]).toContain('meta-skill-test');
    expect(result.status).toBe('completed');
    const applied = applyMutations(EMPTY_GRAPH, result.finalMutations ?? []).graph;
    expect(stepOf(applied, 's-skill').skillRef?.skillId).toBe('meta-skill-test');
  });

  it('keeps an exact business public step public (no variant forced)', async () => {
    const captured = buildAgentParams([skillReply('xhs-note-writer', { objective: '写一篇笔记' })], {
      skills: [BUSINESS_SKILL],
      provenanceSkills: [BUSINESS_PROVENANCE],
    });
    const result = await captured.run();

    expect(captured.prompts).toHaveLength(1);
    expect(result.status).toBe('completed');
    expect((result.finalMutations ?? []).some((mutation) => mutation.kind === 'forkSkillVariant')).toBe(
      false,
    );
    const applied = applyMutations(EMPTY_GRAPH, result.finalMutations ?? []).graph;
    expect(stepOf(applied, 's-skill').skillRef?.variant).toBeUndefined();
  });

  it('groups the palette by role, hides meta by default, and states an empty business list', async () => {
    const allSkills = [BUSINESS_SKILL, BASE_BROWSER_SKILL, META_SKILL];
    const captured = buildAgentParams([{ summary: '', mutations: [] }], {
      skills: allSkills,
      provenanceSkills: [BUSINESS_PROVENANCE, BASE_PROVENANCE, META_PROVENANCE],
    });
    await captured.run();
    const prompt = captured.prompts[0] ?? '';

    expect(prompt).toContain('业务公共步骤（role=business）');
    expect(prompt).toContain('通用能力底板（role=base）');
    expect(prompt).toContain('- xhs-note-writer (');
    const baseSection = prompt.slice(prompt.indexOf('通用能力底板（role=base）'));
    expect(baseSection).toContain('- browser-agent (');
    expect(baseSection).toContain('仅作底板');
    expect(prompt).not.toContain('元技能（仅技能包任务）');
    expect(prompt).not.toContain('meta-skill-test');

    const emptyBusiness = buildAgentParams([{ summary: '', mutations: [] }], {
      skills: [BASE_BROWSER_SKILL],
      provenanceSkills: [BASE_PROVENANCE],
    });
    await emptyBusiness.run();
    expect(emptyBusiness.prompts[0]).toContain('当前暂无已发布的业务公共步骤');

    const metaAllowed = buildAgentParams([{ summary: '', mutations: [] }], {
      skills: allSkills,
      provenanceSkills: [BUSINESS_PROVENANCE, BASE_PROVENANCE, META_PROVENANCE],
      instruction: '请编辑技能包',
    });
    await metaAllowed.run();
    expect(metaAllowed.prompts[0]).toContain('元技能（仅技能包任务）');
    expect(metaAllowed.prompts[0]).toContain('- meta-skill-test (');
  });
});

describe('runBuildAgent — provenance rejected rounds skip draft events (Issue #51 F1-B2)', () => {
  it('does not publish draft_ready or last_valid_draft for a provenance failure, then publishes the repaired round', async () => {
    const drafts: Array<{ round: number; kinds: string[] }> = [];
    const outcomes: Array<{ round: number; hasDraft: boolean; reason?: string }> = [];
    const captured = buildAgentParams(
      [skillReply('ghost-skill'), skillReply('browser-agent', { objective: '采集抖音点赞数' })],
      {
        skills: [BASE_BROWSER_SKILL],
        provenanceSkills: [BASE_PROVENANCE],
        onDraft: (mutations, round) => {
          drafts.push({ round, kinds: mutations.map((mutation) => mutation.kind) });
        },
        onRoundResult: (outcome) => {
          outcomes.push({
            round: outcome.round,
            hasDraft: outcome.lastValidDraft !== undefined,
            ...(outcome.validatorReason === undefined ? {} : { reason: outcome.validatorReason }),
          });
        },
      },
    );

    const result = await captured.run();

    expect(result.status).toBe('completed');
    expect(drafts.map((draft) => draft.round)).toEqual([2]);
    expect(drafts[0]?.kinds).toContain('forkSkillVariant');
    expect(outcomes.map((outcome) => [outcome.round, outcome.hasDraft])).toEqual([
      [1, false],
      [2, true],
    ]);
    expect(outcomes[0]?.reason).toContain('不存在的技能');
  });
});

describe('proposeMutations — paused results re-run the provenance gate (Issue #51 F1-B1)', () => {
  function pausedParams(replies: unknown[], extra: { skills: SkillSummary[]; provenanceSkills: ProvenanceSkill[]; instruction?: string }) {
    const seq = sequencedGateway(replies);
    return {
      prompts: seq.prompts,
      run: () =>
        proposeMutations({
          llmGateway: seq.gateway as never,
          config: { actorId: 'operator' } as never,
          graph: EMPTY_GRAPH,
          blackboard: { entries: {}, assetUris: {}, version: 1, contentHash: '' } as never,
          skills: extra.skills,
          provenanceSkills: extra.provenanceSkills,
          scope: { kind: 'graph' },
          instruction: extra.instruction ?? '给定一个抖音账号，抓取主页最近 20 条视频点赞数',
        }),
    };
  }

  it('returns no mutations when a paused build is stuck on an unknown skillId', async () => {
    const captured = pausedParams([skillReply('ghost-skill'), skillReply('ghost-skill')], {
      skills: [BASE_BROWSER_SKILL],
      provenanceSkills: [BASE_PROVENANCE],
    });
    const result = await captured.run();

    expect(result.mutations).toEqual([]);
    expect(result.conflicts.join('\n')).toContain('不存在的技能');
    expect(result.conflicts.join('\n')).toContain('ghost-skill');
    expect(result.summary).toContain('不存在的技能');
    expect(result.summary).toContain('ghost-skill');
    expect(result.summary).not.toContain('使用技能 ghost-skill');
    // Nothing invalid can be applied from this response.
    expect(applyMutationsLenient(EMPTY_GRAPH, result.mutations).graph.nodes).toEqual([]);
  });

  it('returns no mutations when a build pauses at max rounds on an unknown skillId', async () => {
    const captured = pausedParams(
      [skillReply('ghost-1'), skillReply('ghost-2'), skillReply('ghost-3')],
      {
        skills: [BASE_BROWSER_SKILL],
        provenanceSkills: [BASE_PROVENANCE],
      },
    );
    const result = await captured.run();

    expect(result.mutations).toEqual([]);
    expect(result.conflicts.join('\n')).toContain('不存在的技能');
    expect(result.conflicts.join('\n')).toContain('ghost-3');
  });

  it('returns no mutations when a paused build is stuck on a meta skill without allowMeta', async () => {
    const captured = pausedParams([skillReply('meta-skill-test'), skillReply('meta-skill-test')], {
      skills: [META_SKILL],
      provenanceSkills: [META_PROVENANCE],
      instruction: '给定一个抖音账号，抓取主页最近 20 条视频点赞数',
    });
    const result = await captured.run();

    expect(result.mutations).toEqual([]);
    expect(result.conflicts.join('\n')).toContain('系统元技能');
    expect(result.conflicts.join('\n')).toContain('meta-skill-test');
    expect(result.summary).toContain('系统元技能');
    expect(result.summary).toContain('meta-skill-test');
    expect(result.summary).not.toContain('使用技能 meta-skill-test');
  });
});

describe('listProvenanceSkills', () => {
  it('reads each skill SKILL.md with its role and skips non-skill directories', async () => {
    const root = await mkdtemp(join(tmpdir(), 'secondloop-skills-'));
    try {
      await mkdir(join(root, 'biz-skill'));
      await writeFile(
        join(root, 'biz-skill', 'SKILL.md'),
        '---\nname: biz-skill\ndescription: 业务技能\nrole: business\nexecutionTier: fast\ninputs: []\noutputs: []\nconfigSchema: []\n---\n\n# 业务原文\n',
      );
      await mkdir(join(root, 'base-skill'));
      await writeFile(
        join(root, 'base-skill', 'SKILL.md'),
        '---\nname: base-skill\ndescription: 底板\nrole: base\nexecutionTier: agentic\ninputs: []\noutputs: []\nconfigSchema: []\n---\n\n# 底板原文\n',
      );
      await mkdir(join(root, 'scratch'));
      await writeFile(join(root, 'scratch', 'notes.txt'), 'not a skill');

      const skills = await listProvenanceSkills(root);
      expect(skills.map((skill) => [skill.name, skill.role])).toEqual([
        ['base-skill', 'base'],
        ['biz-skill', 'business'],
      ]);
      expect(skills.find((skill) => skill.name === 'biz-skill')?.skillMarkdown).toContain('# 业务原文');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe('runBuildAgent — no token cap and early failure observability', () => {
  it('passes an empty budget (no maxTokens) so the provider/model decides the output budget', async () => {
    let seenBudget: unknown;
    await runBuildAgent({
      llmGateway: {
        invokeFastNode: async (params: { budget: unknown }) => {
          seenBudget = params.budget;
          return {
            outputText: JSON.stringify(CORRECTED_REPLY),
            usage: { promptTokens: 1, completionTokens: 1, sandboxSeconds: 0, modelCalls: 1 },
          };
        },
      } as never,
      config: { actorId: 'operator' } as never,
      graph: EMPTY_GRAPH,
      blackboard: { entries: {}, assetUris: {}, version: 1, contentHash: '' } as never,
      skills: [BROWSER_SKILL],
      instruction: DOUYIN_INSTRUCTION,
      browserProfiles: [DOUYIN_PROFILE] as never,
    });
    expect(seenBudget).toEqual({});
  });

  it('classifies a length-truncated reply as truncated and records the round log/usage', async () => {
    const outcomes: unknown[] = [];
    const result = await runBuildAgent({
      llmGateway: {
        invokeFastNode: async () => ({
          outputText: '{"summary":"cut off","mutations":[{"kind":"addStep","node":',
          usage: { promptTokens: 10, completionTokens: 4096, sandboxSeconds: 0, modelCalls: 1 },
          finishReason: 'length',
        }),
      } as never,
      config: { actorId: 'operator' } as never,
      graph: EMPTY_GRAPH,
      blackboard: { entries: {}, assetUris: {}, version: 1, contentHash: '' } as never,
      skills: [BROWSER_SKILL],
      instruction: DOUYIN_INSTRUCTION,
      browserProfiles: [DOUYIN_PROFILE] as never,
      onRoundResult: (outcome) => {
        outcomes.push(outcome);
      },
    });
    expect(result.status).toBe('failed');
    expect(result.failureKind).toBe('truncated');
    expect(result.failureReason).toContain('截断');
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]).toMatchObject({
      round: 1,
      ok: false,
      usage: { completionTokens: 4096 },
    });
  });

  it('classifies malformed JSON as malformed_json instead of no_mutations', async () => {
    const outcomes: unknown[] = [];
    const result = await runBuildAgent({
      llmGateway: {
        invokeFastNode: async () => ({
          outputText: 'not a json proposal',
          usage: { promptTokens: 1, completionTokens: 1, sandboxSeconds: 0, modelCalls: 1 },
        }),
      } as never,
      config: { actorId: 'operator' } as never,
      graph: EMPTY_GRAPH,
      blackboard: { entries: {}, assetUris: {}, version: 1, contentHash: '' } as never,
      skills: [BROWSER_SKILL],
      instruction: DOUYIN_INSTRUCTION,
      browserProfiles: [DOUYIN_PROFILE] as never,
      onRoundResult: (outcome) => {
        outcomes.push(outcome);
      },
    });
    expect(result.status).toBe('failed');
    expect(result.failureKind).toBe('malformed_json');
    expect(outcomes).toHaveLength(1);
  });

  it('keeps no_mutations for valid JSON with nothing usable and still records the round log', async () => {
    const outcomes: unknown[] = [];
    const result = await runBuildAgent({
      llmGateway: {
        invokeFastNode: async () => ({
          outputText: '{"summary":"nothing","mutations":[]}',
          usage: { promptTokens: 1, completionTokens: 1, sandboxSeconds: 0, modelCalls: 1 },
        }),
      } as never,
      config: { actorId: 'operator' } as never,
      graph: EMPTY_GRAPH,
      blackboard: { entries: {}, assetUris: {}, version: 1, contentHash: '' } as never,
      skills: [BROWSER_SKILL],
      instruction: DOUYIN_INSTRUCTION,
      browserProfiles: [DOUYIN_PROFILE] as never,
      onRoundResult: (outcome) => {
        outcomes.push(outcome);
      },
    });
    expect(result.status).toBe('failed');
    expect(result.failureKind).toBe('no_mutations');
    expect(outcomes).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// Issue #83 WP-SCOPE: subtree AgentScope — the server recomputes the editable set.
// ---------------------------------------------------------------------------

const mdPort = (slot: string) => ({
  slot,
  label: slot,
  required: true,
  dataType: { media: 'markdown' as const, cardinality: 'single' as const },
});
const jsonPort = (slot: string) => ({
  slot,
  label: slot,
  required: true,
  dataType: { media: 'json' as const, cardinality: 'single' as const },
});

/**
 * entry -> s1 -> a1 -> s2 -> a2, plus an unrelated side branch. Editing subtree rooted at
 * `s1` may touch s1/a1/s2/a2 only; `entry` is upstream and `s_side` is a separate branch.
 */
const SUBTREE_GRAPH: GraphIR = {
  graphId: 'g-subtree',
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
      inputs: [mdPort('in')],
      outputs: [jsonPort('out')],
      config: {},
    },
    { id: 'a1', nodeType: 'artifact', label: '中间产物', dataType: { media: 'json', cardinality: 'single' } },
    {
      id: 's2',
      nodeType: 'step',
      label: '下游',
      kind: 'skill',
      executionTier: 'agentic',
      skillRef: { skillId: 'base2', skillVersion: '1.0.0' },
      inputs: [{ slot: 'in', label: 'in', required: true, dataType: { media: 'json', cardinality: 'single' } }],
      outputs: [jsonPort('out')],
      config: {},
    },
    { id: 'a2', nodeType: 'artifact', label: '最终产物', dataType: { media: 'json', cardinality: 'single' } },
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
      label: '旁路步骤',
      kind: 'skill',
      executionTier: 'agentic',
      skillRef: { skillId: 'base3', skillVersion: '1.0.0' },
      inputs: [mdPort('in')],
      outputs: [jsonPort('out')],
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

const SUBTREE_SCOPE: AgentScope = { kind: 'subtree', rootNodeId: 's1', editableNodeIds: [] };

describe('subtree scope — server-recomputed editable set (Issue #83)', () => {
  it('computes the editable set from the root over data edges only', () => {
    expect([...subtreeEditableNodeIds(SUBTREE_GRAPH, 's1')].sort()).toEqual(['a1', 'a2', 's1', 's2']);
    // The upstream entry and the unrelated side branch are outside the subtree.
    expect(subtreeEditableNodeIds(SUBTREE_GRAPH, 's1').has('entry')).toBe(false);
    expect(subtreeEditableNodeIds(SUBTREE_GRAPH, 's1').has('s_side')).toBe(false);
  });

  it('ignores a client-supplied editableNodeIds that tries to widen the scope', () => {
    const widened = sanitizeMutations(
      [{ kind: 'updateStep', nodeId: 's_side', patch: { label: '越权' } }],
      SUBTREE_GRAPH,
      { kind: 'subtree', rootNodeId: 's1', editableNodeIds: ['s_side'] },
    );
    expect(widened).toEqual([]);
  });

  it('allows editing an editable downstream step and artifact', () => {
    const result = sanitizeMutations(
      [
        { kind: 'updateStep', nodeId: 's1', patch: { label: '抓取 v2' } },
        { kind: 'updateArtifactType', nodeId: 'a1', dataType: { media: 'json', cardinality: 'single' } },
        { kind: 'updateStep', nodeId: 's2', patch: { label: '下游 v2' } },
      ],
      SUBTREE_GRAPH,
      SUBTREE_SCOPE,
    );
    expect(result.map((mutation) => mutation.kind)).toEqual([
      'updateStep',
      'updateArtifactType',
      'updateStep',
    ]);
  });

  it('drops an upstream node edit and an unrelated-branch edit', () => {
    const result = sanitizeMutations(
      [
        { kind: 'updateArtifactType', nodeId: 'entry', dataType: { media: 'markdown', cardinality: 'single' } },
        { kind: 'updateStep', nodeId: 's_side', patch: { label: '旁路' } },
        { kind: 'updateStep', nodeId: 's1', patch: { label: 'ok' } },
      ],
      SUBTREE_GRAPH,
      SUBTREE_SCOPE,
    );
    expect(result.map((mutation) => (mutation as { nodeId?: string }).nodeId)).toEqual(['s1']);
  });

  it('drops promotion verbs promoted to write skills/ from a subtree proposal (P1-4)', () => {
    const result = sanitizeMutations(
      [
        { kind: 'promoteVariantToSkill', nodeId: 's1', targetSkillId: 'public' },
        { kind: 'exportLightToSkill', nodeId: 's2', targetSkillId: 'public2' },
        { kind: 'updateStep', nodeId: 's1', patch: { label: 'ok' } },
      ],
      SUBTREE_GRAPH,
      SUBTREE_SCOPE,
    );
    expect(result.map((mutation) => mutation.kind)).toEqual(['updateStep']);
  });

  it('reports verb / out-of-subtree violations instead of silently dropping them', () => {
    const rawMutations: GraphMutation[] = [
      { kind: 'setBlackboard', entries: { topic: 'x' } },
      {
        kind: 'addArtifact',
        node: { id: 'new', nodeType: 'artifact', label: 'n', dataType: { media: 'json', cardinality: 'single' } },
      },
      { kind: 'updateStep', nodeId: 's_side', patch: { label: '越权' } },
      { kind: 'updateStep', nodeId: 's1', patch: { label: 'ok' } },
    ];
    // Issue #83 1B: the forbidden structural verbs and out-of-subtree targets become this
    // round's validation failure (a repairable reason), not a silent drop leaving a half-batch.
    const violation = detectSubtreeScopeViolation(rawMutations, SUBTREE_SCOPE, { graph: SUBTREE_GRAPH });
    expect(violation).not.toBeNull();
    expect(violation).toContain('setBlackboard');
    expect(violation).toContain('addArtifact');
    expect(violation).toContain('越权修改子树外节点');
    expect(violation).toContain('s_side');
    // Out-of-subtree script patches are flagged too.
    const patchViolation = detectSubtreeScopeViolation([], SUBTREE_SCOPE, {
      graph: SUBTREE_GRAPH,
      rawScriptsPatches: [{ nodeId: 'entry', upsert: { 'x.mjs': 'export const x = 1;' } }],
    });
    expect(patchViolation).not.toBeNull();
    expect(patchViolation).toContain('越权修改子树外脚本');
    expect(patchViolation).toContain('entry');
    // In-subtree verb that does not fit the target node kind is a repair-worthy shape error too.
    const kindMismatch = detectSubtreeScopeViolation(
      [
        { kind: 'updateArtifactType', nodeId: 's2', dataType: { media: 'json', cardinality: 'single' } },
        { kind: 'updateStep', nodeId: 'a1', patch: { label: 'x' } },
        { kind: 'updateStep', nodeId: 's1', patch: { label: 'ok' } },
      ],
      SUBTREE_SCOPE,
      { graph: SUBTREE_GRAPH },
    );
    expect(kindMismatch).not.toBeNull();
    expect(kindMismatch).toContain('动词与节点类型不匹配');
    expect(kindMismatch).toContain('updateArtifactType');
    expect(kindMismatch).toContain('updateStep');
    // The sanitizer still filters them out for safety; the round-level gate above is what fails.
    const result = sanitizeMutations(rawMutations, SUBTREE_GRAPH, SUBTREE_SCOPE);
    expect(result.map((mutation) => (mutation as { nodeId?: string }).nodeId)).toEqual(['s1']);
    // A clean in-place-only batch is not flagged.
    expect(
      detectSubtreeScopeViolation(
        [{ kind: 'updateStep', nodeId: 's1', patch: { label: 'ok' } }],
        SUBTREE_SCOPE,
        { graph: SUBTREE_GRAPH },
      ),
    ).toBeNull();
    // Node/graph scope behaviour is unchanged (returns null).
    expect(
      detectSubtreeScopeViolation(
        [{ kind: 'updateStep', nodeId: 's_side', patch: { label: 'ok' } }],
        { kind: 'node', nodeId: 's1', mode: 'design' },
        { graph: SUBTREE_GRAPH },
      ),
    ).toBeNull();
  });

  it('runBuildAgent rejects a subtree mixed structural batch with a repairable reason', async () => {
    const reasons: string[] = [];
    const mixed = [
      { kind: 'removeNode', nodeId: 's2' },
      { kind: 'addArtifact', node: { id: 'new', nodeType: 'artifact', label: 'n', dataType: { media: 'json', cardinality: 'single' } } },
      { kind: 'disconnect', edgeId: 'e4' },
      { kind: 'connect', edge: { source: 's1', target: 'new', slot: 'out' } },
      { kind: 'updateStep', nodeId: 's1', patch: { label: 'ok' } },
    ];
    const result = await runBuildAgent({
      llmGateway: {
        invokeFastNode: async () => ({
          outputText: JSON.stringify({ summary: '重建下游', mutations: mixed }),
          usage: { promptTokens: 1, completionTokens: 1, sandboxSeconds: 0, modelCalls: 1 },
        }),
      } as never,
      config: { actorId: 'operator' } as never,
      graph: SUBTREE_GRAPH,
      blackboard: { entries: {}, assetUris: {}, version: 1, contentHash: '' } as never,
      skills: [],
      scope: SUBTREE_SCOPE,
      instruction: '对齐字段',
      onValidation: (_round, ok, _conflicts, reason) => {
        if (!ok && reason !== undefined) reasons.push(reason);
      },
    });
    expect(result.status).toBe('paused_duplicate');
    expect(reasons.length).toBeGreaterThanOrEqual(1);
    expect(reasons[0]).toContain('禁止的图级结构改动');
    expect(reasons[0]).toContain('removeNode');
    expect(reasons[0]).toContain('addArtifact');
  });

  it('runBuildAgent rejects an out-of-subtree in-place verb and out-of-subtree scriptsPatches', async () => {
    const reasons: string[] = [];
    const result = await runBuildAgent({
      llmGateway: {
        invokeFastNode: async () => ({
          outputText: JSON.stringify({
            summary: '越权改上游',
            mutations: [{ kind: 'updateStep', nodeId: 'entry', patch: { label: '越权' } }],
            scriptsPatches: [{ nodeId: 's_side', upsert: { 'x.mjs': 'export const x = 1;' } }],
          }),
          usage: { promptTokens: 1, completionTokens: 1, sandboxSeconds: 0, modelCalls: 1 },
        }),
      } as never,
      config: { actorId: 'operator' } as never,
      graph: SUBTREE_GRAPH,
      blackboard: { entries: {}, assetUris: {}, version: 1, contentHash: '' } as never,
      skills: [],
      scope: SUBTREE_SCOPE,
      instruction: '对齐字段',
      onValidation: (_round, ok, _conflicts, reason) => {
        if (!ok && reason !== undefined) reasons.push(reason);
      },
    });
    expect(result.status).toBe('paused_duplicate');
    expect(reasons[0]).toContain('越权修改子树外节点');
    expect(reasons[0]).toContain('entry');
    expect(reasons[0]).toContain('越权修改子树外脚本');
    expect(reasons[0]).toContain('s_side');
  });

  it('runBuildAgent rejects an in-subtree node-kind mismatch instead of silently dropping it', async () => {
    const reasons: string[] = [];
    const result = await runBuildAgent({
      llmGateway: {
        invokeFastNode: async () => ({
          outputText: JSON.stringify({
            summary: '类型不匹配',
            mutations: [
              { kind: 'updateArtifactType', nodeId: 's2', dataType: { media: 'json', cardinality: 'single' } },
              { kind: 'updateStep', nodeId: 's1', patch: { label: 'ok' } },
            ],
          }),
          usage: { promptTokens: 1, completionTokens: 1, sandboxSeconds: 0, modelCalls: 1 },
        }),
      } as never,
      config: { actorId: 'operator' } as never,
      graph: SUBTREE_GRAPH,
      blackboard: { entries: {}, assetUris: {}, version: 1, contentHash: '' } as never,
      skills: [],
      scope: SUBTREE_SCOPE,
      instruction: '对齐字段',
      onValidation: (_round, ok, _conflicts, reason) => {
        if (!ok && reason !== undefined) reasons.push(reason);
      },
    });
    expect(result.status).toBe('paused_duplicate');
    expect(reasons[0]).toContain('动词与节点类型不匹配');
    expect(reasons[0]).toContain('updateArtifactType');
  });

  it('drops a mutation whose verb does not fit the target node kind', () => {
    const result = sanitizeMutations(
      [
        // forkSkillVariant on an artifact would throw requireStep at apply time -> drop it now.
        { kind: 'forkSkillVariant', nodeId: 'a1', skillMarkdown: '# x' },
        // updateArtifactType on a step would throw requireArtifact -> drop it now.
        { kind: 'updateArtifactType', nodeId: 's2', dataType: { media: 'json', cardinality: 'single' } },
        // A step verb on a step target survives.
        { kind: 'forkSkillVariant', nodeId: 's1', skillMarkdown: '# x' },
      ],
      SUBTREE_GRAPH,
      SUBTREE_SCOPE,
    );
    expect(result.map((mutation) => mutation.kind)).toEqual(['forkSkillVariant']);
    expect((result[0] as { nodeId?: string }).nodeId).toBe('s1');
  });
});

describe('describeNode — port fields + scripts context injection (Issue #83)', () => {
  it('renders an output port requiredFields and the variant script file names', () => {
    const step: StepNode = {
      id: 's1',
      nodeType: 'step',
      label: '抓取主页视频',
      kind: 'skill',
      executionTier: 'agentic',
      skillRef: {
        skillId: 'douyin-scraper',
        skillVersion: '1.0.0',
        variant: {
          baseSkillId: 'douyin-scraper',
          baseSkillVersion: '1.0.0',
          variantId: 's1-variant',
          skillMarkdown: '# variant',
          scripts: { 'resolve_account.mjs': '// a', 'build_report.mjs': '// b' },
          inputs: [mdPort('account')],
          outputs: [
            {
              slot: 'videos',
              label: 'Videos',
              required: true,
              dataType: {
                media: 'json',
                cardinality: 'list',
                requiredFields: { 'videos[].link': 'string', 'videos[].likes': 'number' },
              },
            },
          ],
        },
      },
      inputs: [mdPort('account')],
      outputs: [
        {
          slot: 'videos',
          label: 'Videos',
          required: true,
          dataType: {
            media: 'json',
            cardinality: 'list',
            requiredFields: { 'videos[].link': 'string', 'videos[].likes': 'number' },
          },
        },
      ],
      config: {},
    };
    const text = describeNode(step);
    expect(text).toContain('videos[].link');
    expect(text).toContain('videos[].likes');
    expect(text).toContain('scripts=[resolve_account.mjs,build_report.mjs]');
  });

  it('renders an artifact requiredFields', () => {
    const artifact = {
      id: 'a',
      nodeType: 'artifact' as const,
      label: '报告',
      dataType: {
        media: 'json' as const,
        cardinality: 'single' as const,
        requiredFields: { 'videos[].link': 'string' as const },
      },
    };
    expect(describeNode(artifact)).toContain('fields=videos[].link');
  });

  it('surfaces itemExecutionMode when set and stays unchanged for legacy steps', () => {
    const base: StepNode = {
      id: 's',
      nodeType: 'step',
      label: 'S',
      kind: 'skill',
      executionTier: 'fast',
      skillRef: { skillId: 'writer', skillVersion: '1.0.0' },
      inputs: [],
      outputs: [],
      config: {},
    };
    expect(describeNode(base)).not.toContain('itemExecutionMode');
    expect(describeNode({ ...base, itemExecutionMode: 'serial' })).toContain(
      'itemExecutionMode=serial',
    );
    expect(describeNode({ ...base, itemExecutionMode: 'parallel' })).toContain(
      'itemExecutionMode=parallel',
    );
  });
});

describe('buildPrompt — validateTypes diagnostics injection (Issue #83)', () => {
  it('injects the itemExecutionMode two-layer guidance into the one-shot prompt', async () => {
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
      instruction: '搭一条流程',
    });
    expect(captured).toContain(ITEM_EXECUTION_GUIDANCE.join('\n'));
    expect(captured).toContain('itemExecutionMode');
    expect(captured).toContain('fanout: "element"');
  });

  it('surfaces an incompatible type gap at the top of the one-shot prompt', async () => {
    const mismatched: GraphIR = {
      graphId: 'g-diag',
      version: 1,
      blackboardSchemaVersion: 1,
      nodes: [
        {
          id: 'a',
          nodeType: 'artifact',
          label: 'md',
          dataType: { media: 'markdown', cardinality: 'single' },
          sourceInput: { value: 'x' },
        },
        {
          id: 's',
          nodeType: 'step',
          label: '需要 json',
          kind: 'skill',
          executionTier: 'agentic',
          skillRef: { skillId: 'base', skillVersion: '1.0.0' },
          inputs: [{ slot: 'in', label: 'in', required: true, dataType: { media: 'json', cardinality: 'single' } }],
          outputs: [jsonPort('out')],
          config: {},
        },
      ],
      edges: [{ id: 'e', source: 'a', target: 's', direction: 'artifact_to_step', slot: 'in', kind: 'data' }],
    };
    let captured = '';
    await proposeMutations({
      llmGateway: {
        invokeFastNode: async (params: { messages: Array<{ content: unknown }> }) => {
          captured = String(params.messages[0]?.content ?? '');
          return { outputText: '{"summary":"","mutations":[]}' };
        },
      } as never,
      config: { actorId: 'operator' } as never,
      graph: mismatched,
      blackboard: { entries: {}, assetUris: {}, version: 1, contentHash: '' } as never,
      skills: [],
      scope: { kind: 'graph' },
      instruction: '修一下这个类型不匹配',
    });
    expect(captured).toContain('Current diagnostics');
    expect(captured).toMatch(/\[incompatible\//u);
  });

  it('subtree prompt lists only the allowed in-place mutation shapes (no structural verbs / example)', async () => {
    let captured = '';
    await proposeMutations({
      llmGateway: {
        invokeFastNode: async (params: { messages: Array<{ content: unknown }> }) => {
          captured = String(params.messages[0]?.content ?? '');
          return { outputText: '{"summary":"","mutations":[]}' };
        },
      } as never,
      config: { actorId: 'operator' } as never,
      graph: SUBTREE_GRAPH,
      blackboard: { entries: {}, assetUris: {}, version: 1, contentHash: '' } as never,
      skills: [],
      scope: SUBTREE_SCOPE,
      instruction: '请按上下游联动对齐以下字段缺口：上游「s1」新增字段 title 需同步到下游「s2」。',
    });
    // Allowed in-place shapes are shown…
    expect(captured).toContain('"kind":"updateStep"');
    expect(captured).toContain('"kind":"updateArtifactType"');
    expect(captured).toContain('"kind":"forkSkillVariant"');
    expect(captured).toContain('"kind":"setApproval"');
    expect(captured).toContain('"kind":"setSourceInput"');
    // …but every structural-verb shape (and the from-scratch example) is filtered out.
    for (const forbidden of [
      '"kind":"addArtifact"',
      '"kind":"addStep"',
      '"kind":"connect"',
      '"kind":"disconnect"',
      '"kind":"removeNode"',
      '"kind":"setBlackboard"',
      '"kind":"promoteVariantToSkill"',
      '"kind":"exportLightToSkill"',
    ]) {
      expect(captured).not.toContain(forbidden);
    }
    expect(captured).not.toContain('Minimal end-to-end example');
  });
});

// Issue #83 P1-2: subtree reachability must follow data edges only, never loop/branch.
describe('subtreeEditableNodeIds ignores non-data back-edges', () => {
  it('does not walk a loop edge back into an upstream artifact', () => {
    const loopGraph: GraphIR = {
      ...SUBTREE_GRAPH,
      edges: [
        ...SUBTREE_GRAPH.edges,
        // Quality loop points from downstream qa (s2) back at its upstream artifact (a1).
        { id: 'loop-back', source: 's2', target: 'a1', direction: 'step_to_artifact', slot: 'out', kind: 'loop' },
      ],
    };
    const editable = subtreeEditableNodeIds(loopGraph, 's2');
    // s2 is the root; only a2 is data-downstream. a1 (reached only by the loop edge) and the
    // entry must never become editable.
    expect([...editable].sort()).toEqual(['a2', 's2']);
    expect(editable.has('a1')).toBe(false);
    expect(editable.has('entry')).toBe(false);
  });
});
