import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import type { BlackboardSnapshot, BrowserProfileSummary, GraphIR } from '@secondloop/core';
import { computeBlackboardContentHash } from '@secondloop/core';
import type { WorkflowRow } from '@secondloop/db';
import type { Dependencies } from './deps.js';
import { createApiRoutes } from './routes.js';

/**
 * The workflow switcher's four routes.
 *
 * They are thin over `WorkflowStore`, so what is worth asserting is the part that is not:
 * creation has to leave a draft behind, because a workflow row with no draft is one the
 * workbench cannot open, and the list has to name the same fallback a request without a
 * `graphId` would resolve to.
 */
const REPO_SKILLS = fileURLToPath(new URL('../../../skills', import.meta.url));

function harness(
  rows: WorkflowRow[] = [],
  options: {
    skillsRoot?: string;
    /** The one-shot model reply to return (defaults to an empty proposal). */
    reply?: unknown;
    /** A sequence of replies across the bounded repair loop (takes precedence over `reply`). */
    replies?: unknown[];
    /** Make `proposeMutations` throw, to exercise the 502 path. */
    throwOnPropose?: Error;
    /** Website-account connections the deps' browserProfileStore should list. */
    browserProfiles?: BrowserProfileSummary[];
  } = {},
) {
  const store = [...rows];
  const savedDrafts: Array<{
    graphId: string;
    nodes: number;
    graph: GraphIR;
    blackboard: BlackboardSnapshot;
  }> = [];
  const prompts: string[] = [];
  let replyIndex = 0;

  const deps = {
    config: {
      workspaceId: 'ws-test',
      signingSecret: 'secret',
      skillsRoot: options.skillsRoot ?? '/tmp/no-skills',
      actorId: 'operator',
      llm: { baseUrl: '', apiKey: '', defaultModel: '' },
      imageModel: '',
    },
    auth: { verifyRequest: async () => ({ actorId: 'operator' }) },
    llmGateway: {
      invokeFastNode: async (params: { messages?: Array<{ content?: unknown }> }) => {
        const content = params.messages?.[0]?.content;
        prompts.push(typeof content === 'string' ? content : '');
        if (options.throwOnPropose !== undefined) throw options.throwOnPropose;
        const seq = options.replies;
        const reply = seq === undefined ? options.reply : seq[Math.min(replyIndex, seq.length - 1)];
        replyIndex += 1;
        return { outputText: JSON.stringify(reply ?? { summary: '', mutations: [] }) };
      },
    },
    ...(options.browserProfiles === undefined
      ? {}
      : { browserProfileStore: { listProfiles: async () => options.browserProfiles } }),
    workflows: {
      async list() {
        return store;
      },
      async latest() {
        return store[0] ?? null;
      },
      async get(_workspaceId: string, graphId: string) {
        return store.find((row) => row.graphId === graphId) ?? null;
      },
      async create(params: { graphId: string; name: string }) {
        store.unshift({
          workspaceId: 'ws-test',
          graphId: params.graphId,
          name: params.name,
          createdAt: new Date(),
          updatedAt: new Date(),
          nodeCount: 0,
        } as WorkflowRow);
      },
      async rename(_workspaceId: string, graphId: string, name: string) {
        const row = store.find((candidate) => candidate.graphId === graphId);
        if (row !== undefined) row.name = name;
      },
      async remove(_workspaceId: string, graphId: string) {
        const index = store.findIndex((candidate) => candidate.graphId === graphId);
        if (index >= 0) store.splice(index, 1);
      },
    },
    workbench: {
      async save(params: {
        graphId: string;
        graph: GraphIR;
        blackboard: BlackboardSnapshot;
      }) {
        savedDrafts.push({
          graphId: params.graphId,
          nodes: params.graph.nodes.length,
          graph: params.graph,
          blackboard: params.blackboard,
        });
        return { ok: true, revision: 1, canUndo: false, canRedo: false };
      },
    },
    db: { select: () => ({ from: () => ({ where: () => ({ limit: async () => [] }) }) }) },
    durableRunner: { runner: { sendHumanSignal: async () => {} } },
    sandbox: { abortJob: async () => {}, killJob: async () => {} },
    repository: { getActiveJobId: async () => null },
  } as unknown as Dependencies;

  return { app: createApiRoutes(deps), store, savedDrafts, prompts };
}

function row(graphId: string, name: string, updatedAt: Date, nodeCount = 0): WorkflowRow {
  return {
    workspaceId: 'ws-test',
    graphId,
    name,
    createdAt: updatedAt,
    updatedAt,
    nodeCount,
  } as WorkflowRow;
}

function call(method: string, path: string, body?: unknown): Request {
  return new Request(`http://127.0.0.1${path}`, {
    method,
    headers: { 'content-type': 'application/json', authorization: 'Bearer test' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

/**
 * A minimal, fully-wired agent proposal. Seeded creation refuses an empty mutation list with a
 * 400, so tests that exercise the attachment/blackboard plumbing must hand the route a real
 * proposal to reach the save path.
 */
const MINIMAL_AGENT_REPLY = {
  summary: '搭一条最小流程',
  mutations: [
    {
      kind: 'addArtifact',
      node: {
        id: 'brief',
        nodeType: 'artifact',
        label: '选题',
        dataType: { media: 'markdown', cardinality: 'single' },
        sourceInput: { value: '冷萃咖啡' },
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
          { slot: 'brief', label: 'Brief', required: true, dataType: { media: 'markdown', cardinality: 'single' } },
        ],
        outputs: [
          { slot: 'note', label: 'Note', required: true, dataType: { media: 'json', cardinality: 'single' } },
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
  ],
};

/**
 * The exact mutation shape the real model returned for the Douyin instruction (captured live):
 * one step with `inputs: []` and one artifact fed *by* that step, so there is no entry artifact
 * and the step is orphaned — `applyMutationsLenient` used to reject this with an opaque error.
 */
const REAL_FAILURE_AGENT_REPLY = {
  summary: '抖音前20视频点赞',
  mutations: [
    {
      kind: 'addStep',
      node: {
        id: 'step_douyin_scrape',
        nodeType: 'step',
        label: '抓取抖音',
        kind: 'skill',
        skillRef: { skillId: 'web-researcher', skillVersion: '1' },
        executionTier: 'agentic',
        inputs: [],
        outputs: [
          { slot: 'report', label: '报告', required: true, dataType: { media: 'json', cardinality: 'single' } },
        ],
        config: { targetUrl: 'https://www.douyin.com', browserProfileKey: 'douyin-test' },
        budget: { maxTokens: 8192 },
      },
    },
    {
      kind: 'addArtifact',
      node: { id: 'artifact_douyin', nodeType: 'artifact', label: '报告', dataType: { media: 'json', cardinality: 'single' } },
    },
    { kind: 'connect', edge: { source: 'step_douyin_scrape', target: 'artifact_douyin', slot: 'report', kind: 'data' } },
  ],
};

/** A repaired, valid build with a real entry artifact and a properly fed step. */
const CORRECTED_AGENT_REPLY = {
  summary: '抖音视频抓取：入口需求 → 抓取 → JSON 报告',
  mutations: [
    {
      kind: 'addArtifact',
      node: {
        id: 'douyin-brief',
        nodeType: 'artifact',
        label: '抓取需求',
        dataType: { media: 'markdown', cardinality: 'single' },
        sourceInput: { value: '抓取抖音账号前20视频点赞' },
      },
    },
    {
      kind: 'addStep',
      node: {
        id: 'douyin-scraper',
        nodeType: 'step',
        label: '登录抖音并抓取',
        kind: 'skill',
        skillRef: { skillId: 'web-researcher', skillVersion: '1' },
        executionTier: 'agentic',
        inputs: [
          { slot: 'target', label: '需求', required: true, dataType: { media: 'markdown', cardinality: 'single' } },
        ],
        outputs: [
          { slot: 'report', label: '报告', required: true, dataType: { media: 'json', cardinality: 'single' } },
        ],
        config: { targetUrl: 'https://www.douyin.com', browserProfileKey: 'douyin-test' },
        budget: { maxTokens: 8192 },
      },
    },
    {
      kind: 'addArtifact',
      node: { id: 'douyin-report', nodeType: 'artifact', label: '报告', dataType: { media: 'json', cardinality: 'single' } },
    },
    { kind: 'connect', edge: { source: 'douyin-brief', target: 'douyin-scraper', slot: 'target' } },
    { kind: 'connect', edge: { source: 'douyin-scraper', target: 'douyin-report', slot: 'report' } },
  ],
};

describe('GET /workflows', () => {
  it('names the fallback a request without a graphId would resolve to', async () => {
    const { app } = harness([
      row('graph-newest', '最新', new Date('2026-01-02T00:00:00Z'), 3),
      row('graph-older', '较早', new Date('2026-01-01T00:00:00Z')),
    ]);

    const body = (await (await app.request(call('GET', '/workflows'))).json()) as {
      workflows: Array<{ graphId: string; nodeCount: number }>;
      activeGraphId: string | null;
    };

    // The store returns `updated_at` descending, so the first row is the fallback. Naming
    // it here is what keeps the switcher's highlight and the run list's default in step.
    expect(body.workflows[0]?.graphId).toBe('graph-newest');
    expect(body.workflows[0]?.nodeCount).toBe(3);
    expect(body.workflows[1]?.nodeCount).toBe(0);
    expect(body.activeGraphId).toBe('graph-newest');
  });

  it('reports no fallback on a workspace with no workflows', async () => {
    const { app } = harness();
    const body = (await (await app.request(call('GET', '/workflows'))).json()) as {
      workflows: unknown[];
      activeGraphId: string | null;
    };
    expect(body.workflows).toEqual([]);
    expect(body.activeGraphId).toBeNull();
  });
});

describe('POST /workflows', () => {
  it('leaves a draft behind, because a workflow without one cannot be opened', async () => {
    const { app, savedDrafts } = harness();

    const response = await app.request(call('POST', '/workflows', { name: '新流程' }));
    expect(response.status).toBe(201);
    const body = (await response.json()) as {
      workflow: { graphId: string; name: string; nodeCount: number };
    };

    expect(body.workflow.name).toBe('新流程');
    expect(body.workflow.nodeCount).toBe(0);
    expect(savedDrafts).toHaveLength(1);
    expect(savedDrafts[0]?.graphId).toBe(body.workflow.graphId);
    // A blank canvas, not a missing one.
    expect(savedDrafts[0]?.nodes).toBe(0);
  });

  it('falls back to a placeholder name rather than rejecting the request', async () => {
    const { app } = harness();
    const response = await app.request(call('POST', '/workflows', {}));
    expect(response.status).toBe(201);
    const body = (await response.json()) as { workflow: { name: string } };
    expect(body.workflow.name).toBe('未命名工作流');
  });

  it('folds agent attachments into the saved blackboard and names them in the prompt', async () => {
    const { app, savedDrafts, prompts } = harness([], { reply: MINIMAL_AGENT_REPLY });
    const attachments = [
      {
        assetUri: 'sl://local/uploads/a/file1.png',
        name: 'file1.png',
        mimeType: 'image/png',
        sizeBytes: 1200,
      },
      { assetUri: 'sl://local/uploads/b/file2.pdf' },
      // Same display name later: the newer attachment wins, but the key keeps its position.
      { assetUri: 'sl://local/uploads/c/file1.png', name: ' file1.png ' },
      // Malformed entries are skipped rather than failing the whole creation.
      { assetUri: '   ' },
      'not-an-object',
    ];

    const response = await app.request(
      call('POST', '/workflows', {
        name: '生成流程',
        seed: 'agent',
        instruction: '做一套冷萃咖啡图文',
        attachments,
      }),
    );
    expect(response.status).toBe(201);

    const assetUris = {
      'file1.png': 'sl://local/uploads/c/file1.png',
      'file2.pdf': 'sl://local/uploads/b/file2.pdf',
    };
    expect(savedDrafts).toHaveLength(1);
    expect(savedDrafts[0]?.blackboard.assetUris).toEqual(assetUris);
    // Attachment metadata travels into V2 `assets` (name/mimeType/sizeBytes/uploaded/uri).
    const assets = savedDrafts[0]?.blackboard.assets ?? [];
    expect(assets.find((asset) => asset.name === 'file1.png')).toMatchObject({
      slotId: 'file1.png',
      name: 'file1.png',
      uploaded: true,
      uri: 'sl://local/uploads/c/file1.png',
    });
    expect(assets.find((asset) => asset.name === 'file2.pdf')).toMatchObject({
      slotId: 'file2.pdf',
      name: 'file2.pdf',
      uploaded: true,
      uri: 'sl://local/uploads/b/file2.pdf',
    });
    // The content hash covers the V2 fields (entries/params/assets/assetUris), not just v1.
    const bb = savedDrafts[0]!.blackboard;
    expect(bb.contentHash).toBe(
      computeBlackboardContentHash(bb.entries, bb.assetUris, {
        params: bb.params,
        secretRefs: bb.secretRefs,
        assets: bb.assets,
      }),
    );
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain('Instruction: 做一套冷萃咖啡图文');
    expect(prompts[0]).toContain('参考素材：file1.png、file2.pdf');
  });

  it('preserves the setBlackboard the model emitted instead of dropping it (one-sentence build)', async () => {
    // The regression: `applyMutationsLenient` applied the graph but the route then rebuilt an
    // empty blackboard, so every shared param/asset the model produced was silently lost.
    const reply = {
      summary: '科技极客风爆款图文',
      mutations: [
        ...MINIMAL_AGENT_REPLY.mutations,
        {
          kind: 'setBlackboard',
          entries: { brandTone: '科技极客' },
          params: [
            { key: 'brandTone', secret: false },
            { key: 'targetDouyin', secret: false, description: '目标抖音号' },
            { key: 'apiKey', secret: true, type: 'string' },
          ],
          assetSlots: [
            { slotId: 'brand-manual', name: '品牌手册', purpose: '品牌调性与禁用词参考', uploaded: false },
          ],
        },
      ],
    };
    const { app, savedDrafts } = harness([], { reply });
    const response = await app.request(
      call('POST', '/workflows', {
        name: '科技极客流程',
        seed: 'agent',
        instruction: '参考品牌手册，用科技极客风格做图文',
      }),
    );
    expect(response.status).toBe(201);
    expect(savedDrafts).toHaveLength(1);
    const blackboard = savedDrafts[0]!.blackboard;

    // Non-secret value lands in entries; the secret never does.
    expect(blackboard.entries).toMatchObject({ brandTone: '科技极客' });
    expect(blackboard.entries).not.toHaveProperty('apiKey');
    // A declared-but-unfilled non-secret param is registered with no value.
    expect(blackboard.entries).not.toHaveProperty('targetDouyin');

    const params = blackboard.params ?? [];
    expect(params.find((param) => param.key === 'apiKey')?.secret).toBe(true);
    expect(params.find((param) => param.key === 'targetDouyin')?.secret).toBe(false);
    // The pending slot survives with its readable metadata, not just a bare URI.
    const slot = (blackboard.assets ?? []).find((asset) => asset.name === '品牌手册');
    expect(slot).toMatchObject({
      slotId: 'brand-manual',
      name: '品牌手册',
      purpose: '品牌调性与禁用词参考',
      uploaded: false,
    });
  });

  it('keeps attachment mimeType/sizeBytes in the V2 assets (metadata not dropped)', async () => {
    const { app, savedDrafts } = harness([], { reply: MINIMAL_AGENT_REPLY });
    const response = await app.request(
      call('POST', '/workflows', {
        name: '带元数据附件',
        seed: 'agent',
        instruction: '用这张 Logo 做图文',
        attachments: [
          {
            assetUri: 'sl://local/uploads/x/logo.png',
            name: 'logo.png',
            mimeType: 'image/png',
            sizeBytes: 2048,
          },
        ],
      }),
    );
    expect(response.status).toBe(201);
    const logo = (savedDrafts[0]?.blackboard.assets ?? []).find((asset) => asset.name === 'logo.png');
    expect(logo).toMatchObject({
      name: 'logo.png',
      uploaded: true,
      uri: 'sl://local/uploads/x/logo.png',
      mimeType: 'image/png',
      sizeBytes: 2048,
    });
  });

  it('leaves the agent path unchanged without attachments', async () => {
    const { app, savedDrafts, prompts } = harness([], { reply: MINIMAL_AGENT_REPLY });
    const response = await app.request(
      call('POST', '/workflows', {
        name: '无附件流程',
        seed: 'agent',
        instruction: '写一条笔记',
      }),
    );
    expect(response.status).toBe(201);
    expect(savedDrafts[0]?.blackboard.assetUris).toEqual({});
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain('Instruction: 写一条笔记');
    expect(prompts[0]).not.toContain('参考素材');
  });

  it('treats a non-array attachments field as empty', async () => {
    const { app, savedDrafts, prompts } = harness([], { reply: MINIMAL_AGENT_REPLY });
    const response = await app.request(
      call('POST', '/workflows', {
        name: '异常附件',
        seed: 'agent',
        instruction: '写一条笔记',
        attachments: 'not-an-array',
      }),
    );
    expect(response.status).toBe(201);
    expect(savedDrafts[0]?.blackboard.assetUris).toEqual({});
    expect(prompts[0]).not.toContain('参考素材');
  });

  it('ignores attachments for a blank canvas', async () => {
    const { app, savedDrafts, prompts } = harness();
    const response = await app.request(
      call('POST', '/workflows', {
        name: '空白流程',
        seed: 'blank',
        attachments: [{ assetUri: 'sl://local/uploads/a/file1.png', name: 'file1.png' }],
      }),
    );
    expect(response.status).toBe(201);
    expect(savedDrafts[0]?.blackboard.assetUris).toEqual({});
    expect(prompts).toEqual([]);
  });

  it('ignores attachments for a template and keeps its sample blackboard', async () => {
    const { app, savedDrafts, prompts } = harness([], { skillsRoot: REPO_SKILLS });
    const response = await app.request(
      call('POST', '/workflows', {
        name: '模板流程',
        seed: 'template',
        templateId: 'xhs-image-note',
        attachments: [{ assetUri: 'sl://local/uploads/a/file1.png', name: 'file1.png' }],
      }),
    );
    expect(response.status).toBe(201);
    expect(savedDrafts[0]?.nodes).toBeGreaterThan(0);
    expect(savedDrafts[0]?.blackboard.assetUris).toEqual({});
    expect(savedDrafts[0]?.blackboard.entries.topic).toBeDefined();
    expect(prompts).toEqual([]);
  });

  it('skips a setApproval aimed at a step instead of 500ing the one-sentence build (P0-1)', async () => {
    const reply = {
      summary: '搭一条流程',
      mutations: [
        {
          kind: 'addArtifact',
          node: {
            id: 'brief',
            nodeType: 'artifact',
            label: '选题简报',
            dataType: { media: 'markdown', cardinality: 'single' },
            sourceInput: { value: '冷萃咖啡' },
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
              { slot: 'brief', label: 'Brief', required: true, dataType: { media: 'markdown', cardinality: 'single' } },
            ],
            outputs: [
              { slot: 'note', label: 'Note', required: true, dataType: { media: 'json', cardinality: 'single' } },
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
        // The mistake that used to throw: approval on a step node.
        { kind: 'setApproval', nodeId: 'write-note', requiresApproval: true },
      ],
    };
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const { app, savedDrafts } = harness([], { reply });
      const response = await app.request(
        call('POST', '/workflows', { name: '容错建流', seed: 'agent', instruction: '写一条冷萃咖啡图文' }),
      );
      expect(response.status).toBe(201);
      expect(savedDrafts).toHaveLength(1);
      // The steps survived; only the bad setApproval was dropped.
      expect(savedDrafts[0]?.graph.nodes.map((node) => node.id)).toEqual(['brief', 'write-note', 'note']);
      // The dropped mutation is recorded to the server log, not silently lost.
      expect(warnSpy).toHaveBeenCalledWith(
        '[workflow] skipped lenient mutations',
        expect.objectContaining({
          skipped: expect.arrayContaining([
            expect.objectContaining({ kind: 'setApproval', nodeId: 'write-note' }),
          ]),
        }),
      );
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('answers a friendly 400 (not a 500) when every proposed mutation was skipped', async () => {
    const reply = {
      summary: '只发了个空操作',
      mutations: [{ kind: 'setApproval', nodeId: 'ghost', requiresApproval: false, deliverable: false }],
    };
    const { app, savedDrafts } = harness([], { reply });
    const response = await app.request(
      call('POST', '/workflows', { name: '空方案', seed: 'agent', instruction: '写一条图文' }),
    );
    expect(response.status).toBe(400);
    const body = (await response.json()) as { error: string };
    expect(body.error).toMatch(/没能生成可用的步骤/u);
    // No half-created workflow left behind.
    expect(savedDrafts).toHaveLength(0);
  });

  it('turns an unusable proposal into a Chinese 400, never a raw English MutationError/500', async () => {
    const artifact = {
      kind: 'addArtifact',
      node: {
        id: 'brief',
        nodeType: 'artifact',
        label: 'Brief',
        dataType: { media: 'markdown', cardinality: 'single' },
        sourceInput: { value: 'x' },
      },
    };
    // Two adds of the same node id is a real MutationError that is NOT a wrong-node-kind
    // mistake, so it must propagate into a clear Chinese 4xx, not an English 500.
    const reply = { summary: '重复节点', mutations: [artifact, artifact] };
    const { app, savedDrafts } = harness([], { reply });
    const response = await app.request(
      call('POST', '/workflows', { name: '坏方案', seed: 'agent', instruction: '写一条' }),
    );
    expect(response.status).toBe(400);
    const body = (await response.json()) as { error: string };
    expect(body.error).toMatch(/无法应用/u);
    expect(body.error).not.toMatch(/already exists|node "/u);
    expect(savedDrafts).toHaveLength(0);
  });

  it('feeds real account connections into the prompt and preserves a bound browserProfileKey (P1-1)', async () => {
    const reply = {
      summary: '用抖音测试号抓取',
      mutations: [
        {
          kind: 'addArtifact',
          node: {
            id: 'brief',
            nodeType: 'artifact',
            label: '选题',
            dataType: { media: 'markdown', cardinality: 'single' },
            sourceInput: { value: '热门视频' },
          },
        },
        {
          kind: 'addStep',
          node: {
            id: 'douyin-step',
            nodeType: 'step',
            label: '抓取',
            kind: 'skill',
            skillRef: { skillId: 'douyin-crawl', skillVersion: '1.0.0' },
            executionTier: 'agentic',
            inputs: [
              { slot: 'brief', label: 'Brief', required: true, dataType: { media: 'markdown', cardinality: 'single' } },
            ],
            outputs: [
              { slot: 'data', label: 'Data', required: true, dataType: { media: 'json', cardinality: 'single' } },
            ],
            config: { browserProfileKey: 'douyin-test' },
            budget: { maxTokens: 8192 },
          },
        },
        {
          kind: 'addArtifact',
          node: { id: 'data', nodeType: 'artifact', label: '数据', dataType: { media: 'json', cardinality: 'single' } },
        },
        { kind: 'connect', edge: { source: 'brief', target: 'douyin-step', slot: 'brief' } },
        { kind: 'connect', edge: { source: 'douyin-step', target: 'data', slot: 'data' } },
      ],
    };
    const { app, savedDrafts, prompts } = harness([], {
      reply,
      browserProfiles: [
        {
          id: 'p1',
          workspaceId: 'ws-test',
          ownerActorId: 'operator',
          profileKey: 'douyin-test',
          displayName: '抖音测试号',
          startUrl: 'https://www.douyin.com',
          allowedDomains: ['douyin.com'],
          status: 'active',
          stateVersion: 0,
          updatedAt: '2026-01-01T00:00:00Z',
        },
      ],
    });
    const response = await app.request(
      call('POST', '/workflows', { name: '抖音流程', seed: 'agent', instruction: '用我的抖音测试号抓热门视频' }),
    );
    expect(response.status).toBe(201);
    // The connection reached the model's prompt…
    expect(prompts[0]).toContain('douyin-test');
    expect(prompts[0]).toContain('抖音测试号');
    // The prompt no longer forces binding: it defaults to no account and recommends browser-agent.
    expect(prompts[0]).toContain('默认不绑账号');
    expect(prompts[0]).toContain('pending_login');
    expect(prompts[0]).toContain('config.objective');
    expect(prompts[0]).not.toContain('Target URL 可选');
    expect(prompts[0]).toContain('browser-agent');
    expect(prompts[0]).toContain('web-researcher');
    expect(prompts[0]).not.toContain('命中上述某个站点');
    // …and the bound profileKey survived into the saved draft.
    const step = savedDrafts[0]?.graph.nodes.find((node) => node.id === 'douyin-step');
    expect((step as { config?: { browserProfileKey?: string } } | undefined)?.config?.browserProfileKey).toBe(
      'douyin-test',
    );
  });

  it('repairs the real failure payload into a valid draft bound to douyin-test (P0-1)', async () => {
    // First turn is the exact shape that used to 400 with "方案无法应用"; the repair loop must
    // feed the validator error back and accept the corrected second turn.
    const { app, savedDrafts, prompts } = harness([], {
      replies: [REAL_FAILURE_AGENT_REPLY, CORRECTED_AGENT_REPLY],
      browserProfiles: [
        {
          id: 'p1',
          workspaceId: 'ws-test',
          ownerActorId: 'operator',
          profileKey: 'douyin-test',
          displayName: '抖音测试号',
          startUrl: 'https://www.douyin.com',
          allowedDomains: ['douyin.com'],
          status: 'active',
          stateVersion: 0,
          updatedAt: '2026-01-01T00:00:00Z',
        },
      ],
    });
    const response = await app.request(
      call('POST', '/workflows', {
        name: '抖音抓取',
        seed: 'agent',
        instruction: '登录抖音，随便找一个账号，进入他的主页，抓取前 20 个视频，获取每个视频的点赞数量',
      }),
    );
    expect(response.status).toBe(201);
    // The second turn was told the exact first-turn rejection.
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toMatch(/REJECTED/u);
    // A draft was saved, wired, and carries the bound connection.
    const draft = savedDrafts[0];
    expect(draft).toBeDefined();
    expect(draft?.graph.nodes.length).toBeGreaterThan(0);
    const step = draft?.graph.nodes.find((node) => node.nodeType === 'step');
    expect((step as { config?: { browserProfileKey?: string } } | undefined)?.config?.browserProfileKey).toBe(
      'douyin-test',
    );
  });

  it('answers a clear Chinese 400 (never the raw English validator) when repair is exhausted', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const { app, savedDrafts } = harness([], { replies: [REAL_FAILURE_AGENT_REPLY] });
      const response = await app.request(
        call('POST', '/workflows', { name: '抖音', seed: 'agent', instruction: '登录抖音抓取视频点赞' }),
      );
      expect(response.status).toBe(400);
      const body = (await response.json()) as { error: string };
      expect(body.error).toMatch(/无法应用/u);
      // No raw English validator prefix leaked to the operator.
      expect(body.error).not.toMatch(/the resulting graph is not well formed/u);
      // The exact rejection reason went to the server log.
      expect(errorSpy).toHaveBeenCalled();
      // No half-created workflow left behind.
      expect(savedDrafts).toHaveLength(0);
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('answers 502 with the model error when proposeMutations throws', async () => {
    const { app } = harness([], {
      throwOnPropose: new Error('模型没有返回任何内容，请重试或换一个模型。'),
    });
    const response = await app.request(
      call('POST', '/workflows', { name: '失败', seed: 'agent', instruction: '写一条' }),
    );
    expect(response.status).toBe(502);
    const body = (await response.json()) as { error: string };
    expect(body.error).toContain('模型没有返回任何内容');
  });

  it('maps an English upstream failure to clear Chinese and keeps the raw text in the server log (M-2)', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const { app } = harness([], {
        throwOnPropose: new Error('Internal Server Error: fetch failed, got 429 Too Many Requests'),
      });
      const response = await app.request(
        call('POST', '/workflows', { name: '上游炸了', seed: 'agent', instruction: '写一条' }),
      );
      expect(response.status).toBe(502);
      const body = (await response.json()) as { error: string };
      expect(body.error).toMatch(/模型服务调用失败/u);
      // The operator must never see the raw English / status codes.
      expect(body.error).not.toMatch(/Internal Server|fetch failed|429|Too Many Requests/u);
      // The raw text went to the server log instead.
      expect(errorSpy).toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('answers 400 instead of silently creating a blank workflow when the mutation list is empty (M-2)', async () => {
    const { app, savedDrafts } = harness([], { reply: { summary: '没想法', mutations: [] } });
    const response = await app.request(
      call('POST', '/workflows', { name: '空生成', seed: 'agent', instruction: '写一条图文' }),
    );
    expect(response.status).toBe(400);
    const body = (await response.json()) as { error: string };
    expect(body.error).toMatch(/没有生成有效工作流/u);
    // No workflow row was left behind.
    expect(savedDrafts).toHaveLength(0);
  });
});

describe('PUT /workflows/:graphId', () => {
  it('renames without moving the last-edited fallback', async () => {
    const older = new Date('2026-01-01T00:00:00Z');
    const newer = new Date('2026-01-02T00:00:00Z');
    const { app, store } = harness([
      row('graph-newest', '最新', newer),
      row('graph-older', '较早', older),
    ]);

    const response = await app.request(call('PUT', '/workflows/graph-older', { name: '改名' }));
    expect(response.status).toBe(200);

    const renamed = store.find((candidate) => candidate.graphId === 'graph-older');
    expect(renamed?.name).toBe('改名');
    // Renaming is not editing: bumping `updated_at` would silently move which workflow the
    // switcher opens next, and the operator did not ask for that.
    expect(renamed?.updatedAt).toEqual(older);
  });

  it('rejects an empty name and an unknown workflow', async () => {
    const { app } = harness([row('graph-a', '甲', new Date())]);
    expect((await app.request(call('PUT', '/workflows/graph-a', { name: '' }))).status).toBe(400);
    expect((await app.request(call('PUT', '/workflows/missing', { name: 'x' }))).status).toBe(404);
  });
});

describe('DELETE /workflows/:graphId', () => {
  it('removes the workflow from the list', async () => {
    const { app, store } = harness([row('graph-a', '甲', new Date())]);

    expect((await app.request(call('DELETE', '/workflows/graph-a'))).status).toBe(200);
    expect(store).toHaveLength(0);
  });

  it('answers 404 for a workflow that is already gone', async () => {
    const { app } = harness();
    expect((await app.request(call('DELETE', '/workflows/missing'))).status).toBe(404);
  });
});
