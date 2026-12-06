import { describe, expect, it, vi } from 'vitest';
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
function harness(rows: WorkflowRow[] = []) {
  const store = [...rows];
  const savedDrafts: Array<{ graphId: string; nodes: number }> = [];

  const deps = {
    config: {
      workspaceId: 'ws-test',
      signingSecret: 'secret',
      skillsRoot: '/tmp/no-skills',
      llm: { baseUrl: '', apiKey: '', defaultModel: '' },
      imageModel: '',
    },
    auth: { verifyRequest: async () => ({ actorId: 'operator' }) },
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
      async save(params: { graphId: string; graph: { nodes: unknown[] } }) {
        savedDrafts.push({ graphId: params.graphId, nodes: params.graph.nodes.length });
        return { ok: true, revision: 1, canUndo: false, canRedo: false };
      },
    },
    db: { select: () => ({ from: () => ({ where: () => ({ limit: async () => [] }) }) }) },
    durableRunner: { runner: { sendHumanSignal: async () => {} } },
    sandbox: { abortJob: async () => {}, killJob: async () => {} },
    repository: { getActiveJobId: async () => null },
  } as unknown as Dependencies;

  return { app: createApiRoutes(deps), store, savedDrafts };
}

function row(graphId: string, name: string, updatedAt: Date): WorkflowRow {
  return {
    workspaceId: 'ws-test',
    graphId,
    name,
    createdAt: updatedAt,
    updatedAt,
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
      row('graph-newest', '最新', new Date('2026-01-02T00:00:00Z')),
      row('graph-older', '较早', new Date('2026-01-01T00:00:00Z')),
    ]);

    const body = (await (await app.request(call('GET', '/workflows'))).json()) as {
      workflows: Array<{ graphId: string }>;
      activeGraphId: string | null;
    };

    // The store returns `updated_at` descending, so the first row is the fallback. Naming
    // it here is what keeps the switcher's highlight and the run list's default in step.
    expect(body.workflows[0]?.graphId).toBe('graph-newest');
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
    const body = (await response.json()) as { workflow: { graphId: string; name: string } };

    expect(body.workflow.name).toBe('新流程');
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
