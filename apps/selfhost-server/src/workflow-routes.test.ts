import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import type { BlackboardSnapshot } from '@secondloop/core';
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

function harness(rows: WorkflowRow[] = [], options: { skillsRoot?: string } = {}) {
  const store = [...rows];
  const savedDrafts: Array<{ graphId: string; nodes: number; blackboard: BlackboardSnapshot }> = [];
  const prompts: string[] = [];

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
        return { outputText: '{"summary":"","mutations":[]}' };
      },
    },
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
        graph: { nodes: unknown[] };
        blackboard: BlackboardSnapshot;
      }) {
        savedDrafts.push({
          graphId: params.graphId,
          nodes: params.graph.nodes.length,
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
    const { app, savedDrafts, prompts } = harness();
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
    expect(savedDrafts[0]?.blackboard.contentHash).toBe(
      computeBlackboardContentHash({}, assetUris),
    );
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain('Instruction: 做一套冷萃咖啡图文');
    expect(prompts[0]).toContain('参考素材：file1.png、file2.pdf');
  });

  it('leaves the agent path unchanged without attachments', async () => {
    const { app, savedDrafts, prompts } = harness();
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
    const { app, savedDrafts, prompts } = harness();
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
