import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import type { BlackboardSnapshot, BrowserProfileSummary, GraphIR } from '@secondloop/core';
import { computeBlackboardContentHash } from '@secondloop/core';
import type { WorkflowRow } from '@secondloop/db';
import type { Dependencies } from './deps.js';
import { listSkills } from './skills.js';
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
    /** Website accounts the deps' browserAccount port should list (empty array means configured). */
    browserAccounts?: unknown[];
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
    ...(options.browserAccounts === undefined
      ? {}
      : { browserAccount: { list: async () => options.browserAccounts } }),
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
    db: {
      // `DELETE /workflows/:graphId` lists the workflow's runs before cascading. Return an
      // empty, awaitable list here (there are none in these unit fixtures); also expose
      // `.limit()` because other reads in the route chain end with it.
      select: () => ({
        from: () => ({
          where: () => Object.assign(Promise.resolve([] as unknown[]), {
            limit: async () => [] as unknown[],
          }),
        }),
      }),
    },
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
        skillRef: { skillId: 'browser-agent', skillVersion: '1' },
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
        skillRef: { skillId: 'browser-agent', skillVersion: '1' },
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

describe('GET /skills', () => {
  it('exposes each shipped skill role (base / meta) on the palette', async () => {
    const { app } = harness([], { skillsRoot: REPO_SKILLS });
    const response = await app.request(call('GET', '/skills'));
    expect(response.status).toBe(200);
    const body = (await response.json()) as Array<{ name: string; role: string }>;
    expect(body.map((skill) => [skill.name, skill.role])).toEqual([
      ['browser-agent', 'base'],
      ['skill-creator', 'meta'],
    ]);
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
  it('guides the client to the build-job API instead of building AI workflows synchronously (Issue #35)', async () => {
    const { app, savedDrafts } = harness();
    const response = await app.request(
      call('POST', '/workflows', { name: 'AI 建流', seed: 'agent', instruction: '写一条冷萃咖啡笔记' }),
    );
    expect(response.status).toBe(400);
    const body = (await response.json()) as { error: string };
    expect(body.error).toContain('/api/build-jobs');
    // The retired synchronous path left no half-created workflow row behind.
    expect(savedDrafts).toHaveLength(0);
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

  it('offers no template for the shipped skills (Issue #42 removed the content skills)', async () => {
    // The shipped catalogue is `browser-agent` + `skill-creator`, which compose into no
    // template, so the empty workbench must not be offered a card it cannot build.
    const { app } = harness([], { skillsRoot: REPO_SKILLS });
    const body = (await (await app.request(call('GET', '/workflow-templates'))).json()) as {
      templates: unknown[];
    };
    expect(body.templates).toEqual([]);
    // The palette is read from `skills/` itself, so this also proves both surviving packages
    // parse: a frontmatter outside the small YAML subset would silently drop one.
    expect((await listSkills(REPO_SKILLS)).map((skill) => skill.name)).toEqual([
      'browser-agent',
      'skill-creator',
    ]);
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


describe('POST /workflows/import safety gates (Issue #203)', () => {
  it('rejects a v1 import carrying a device.* binding without writing', async () => {
    const { app, store, savedDrafts } = harness();
    const response = await app.request(
      call('POST', '/workflows/import', {
        export: {
          formatVersion: 1,
          name: '旧版导入',
          graph: {
            graphId: 'old',
            version: 1,
            blackboardSchemaVersion: 1,
            nodes: [
              {
                id: 'b1',
                nodeType: 'artifact',
                label: '入口',
                dataType: { media: 'markdown', cardinality: 'single' },
              },
              {
                id: 's1',
                nodeType: 'step',
                label: '浏览器步骤',
                kind: 'light',
                executionTier: 'fast',
                lightSpec: { mode: 'inline_prompt', prompt: '打开页面' },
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
                config: { browserProfileKey: 'device.douyin.trust-state' },
                budget: { maxTokens: 100 },
              },
            ],
            edges: [
              {
                id: 'e1',
                source: 'b1',
                target: 's1',
                direction: 'artifact_to_step',
                slot: 'in',
                kind: 'data',
              },
            ],
          },
          blackboard: { version: 1, contentHash: '', entries: {}, assetUris: {} },
        },
      }),
    );
    expect(response.status).toBe(400);
    const body = (await response.json()) as { error: string };
    expect(body.error).toContain('device.');
    expect(store).toHaveLength(0);
    expect(savedDrafts).toHaveLength(0);
  });
});


describe('POST /workflows/import empty-account-list gate (Issue #203 review fixes)', () => {
  it('rejects a browser step bound to a nonexistent account when account metadata is configured as []', async () => {
    const { app, store, savedDrafts } = harness([], {
      skillsRoot: REPO_SKILLS,
      browserAccounts: [],
    });
    const response = await app.request(
      call('POST', '/workflows/import', {
        export: {
          formatVersion: 1,
          name: '空账号列表导入',
          graph: {
            graphId: 'empty-accounts',
            version: 1,
            blackboardSchemaVersion: 1,
            nodes: [
              {
                id: 'b1',
                nodeType: 'artifact',
                label: '入口',
                dataType: { media: 'markdown', cardinality: 'single' },
              },
              {
                id: 'browser-step',
                nodeType: 'step',
                label: '浏览器步骤',
                kind: 'skill',
                executionTier: 'agentic',
                skillRef: { skillId: 'browser-agent', skillVersion: '0.1.0' },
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
                config: { browserProfileKey: 'ghost-account' },
                budget: { maxTokens: 100 },
              },
            ],
            edges: [
              {
                id: 'e1',
                source: 'b1',
                target: 'browser-step',
                direction: 'artifact_to_step',
                slot: 'in',
                kind: 'data',
              },
            ],
          },
          blackboard: { version: 1, contentHash: '', entries: {}, assetUris: {} },
        },
      }),
    );
    expect(response.status).toBe(400);
    const body = (await response.json()) as { error: string };
    expect(body.error).toContain('ghost-account');
    expect(store).toHaveLength(0);
    expect(savedDrafts).toHaveLength(0);
  });
});
