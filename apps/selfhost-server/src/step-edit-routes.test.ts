import { describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { drizzle } from 'drizzle-orm/postgres-js';
import type { PgDatabase } from 'drizzle-orm/pg-core';
import postgres from 'postgres';
import type { BlackboardSnapshot, GraphIR, StepEditStreamEvent, StepEditTask } from '@secondloop/core';
import {
  createSelfhostStepEditEventBus,
  createSelfhostStepEditTaskStore,
  type SelfhostStepEditEventBus,
  type SelfhostStepEditTaskStore,
} from '@secondloop/adapters-selfhost';
import type { Dependencies } from './deps.js';
import { createStepEditRoutes } from './step-edit-routes.js';

/**
 * Seam 3 (Issue #82 WP1): the single-step REST + SSE surface against a real Postgres store and a
 * scripted gateway — create/idempotency, SSE replay, continue, retry, stop, finalize.
 */

type SqlClient = ReturnType<typeof postgres>;

function testDatabaseUrl(): string {
  return (
    process.env.SECONDLOOP_TEST_DATABASE_URL ??
    'postgres://secondloop:secondloop@127.0.0.1:55432/secondloop'
  );
}

async function loadStepEditDdl(): Promise<string[]> {
  const url = new URL('../../../packages/db/migrations/0025_step_edit_tasks.sql', import.meta.url);
  const raw = await readFile(url, 'utf8');
  return raw
    .split(/\n\s*-->\s*statement-breakpoint\s*\n/u)
    .map((statement) => statement.trim())
    .filter((statement) => statement !== '');
}

async function withDb<T>(run: (db: PgDatabase<any>) => Promise<T>): Promise<T> {
  const schema = `step_edit_routes_${randomUUID().replaceAll('-', '')}`;
  const client = postgres(testDatabaseUrl(), { max: 1 });
  try {
    await client.unsafe(`CREATE SCHEMA "${schema}"`);
    await client.unsafe(`SET search_path TO "${schema}"`);
    for (const statement of await loadStepEditDdl()) await client.unsafe(statement);
    return await run(drizzle(client) as unknown as PgDatabase<any>);
  } finally {
    await client.unsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await client.end({ timeout: 5 });
  }
}

const EMPTY_BB: BlackboardSnapshot = { version: 1, contentHash: 'h', entries: {}, assetUris: {} };
const emptyUsage = { promptTokens: 0, completionTokens: 0, sandboxSeconds: 0, modelCalls: 1 };
const NODE_ID = 'write-note';

function fixtureGraph(): GraphIR {
  return {
    graphId: 'g-1',
    version: 1,
    blackboardSchemaVersion: 1,
    nodes: [
      { id: 'brief', nodeType: 'artifact', label: '简报', dataType: { media: 'markdown', cardinality: 'single' } },
      {
        id: NODE_ID,
        nodeType: 'step',
        label: '写文案',
        kind: 'light',
        executionTier: 'fast',
        lightSpec: { mode: 'inline_prompt', prompt: '把简报写成文案' },
        inputs: [{ slot: 'brief', label: 'Brief', required: true, dataType: { media: 'markdown', cardinality: 'single' } }],
        outputs: [{ slot: 'note', label: 'Note', required: true, dataType: { media: 'json', cardinality: 'single' } }],
        config: {},
      },
      { id: 'note', nodeType: 'artifact', label: '文案', dataType: { media: 'json', cardinality: 'single' } },
    ],
    edges: [
      { id: 'e-brief', source: 'brief', target: NODE_ID, direction: 'artifact_to_step', slot: 'brief', kind: 'data' },
      { id: 'e-note', source: NODE_ID, target: 'note', direction: 'step_to_artifact', slot: 'note', kind: 'data' },
    ],
  };
}

const VALID_EDIT_REPLY = {
  summary: '把文案语气改得更温暖',
  mutations: [{ kind: 'updateStep', nodeId: NODE_ID, patch: { config: { tone: 'warm' } } }],
};

interface Harness {
  deps: Dependencies;
  store: SelfhostStepEditTaskStore;
  bus: SelfhostStepEditEventBus;
  app: ReturnType<typeof createStepEditRoutes>;
}

function makeHarness(
  db: PgDatabase<any>,
  gateway: { invokeFastNode: (params: any) => Promise<any> },
): Harness {
  const store = createSelfhostStepEditTaskStore({ db: db as never });
  const bus = createSelfhostStepEditEventBus({ db: db as never });
  const graph = fixtureGraph();
  const deps = {
    config: {
      workspaceId: 'ws-1',
      actorId: 'operator',
      signingSecret: 'secret',
      skillsRoot: '/tmp/sl-step-edit-routes-no-skills',
      llm: { baseUrl: '', apiKey: '', defaultModel: '' },
      imageModel: '',
    },
    auth: {
      verifyRequest: async (req: Request) =>
        req.headers.get('authorization') === 'Bearer test'
          ? { actorId: 'operator', workspaceId: 'ws-1', role: 'operator' }
          : null,
    },
    stepEditTasks: store,
    stepEditEvents: bus,
    llmGateway: gateway,
    workbench: {
      load: async () => ({ graph, blackboard: EMPTY_BB, positions: {}, revision: 1 }),
    },
  } as unknown as Dependencies;
  return { deps, store, bus, app: createStepEditRoutes(deps) };
}

function request(path: string, method = 'GET', body?: unknown, token = 'test'): Request {
  return new Request(`http://127.0.0.1${path}`, {
    method,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function waitFor(
  store: SelfhostStepEditTaskStore,
  taskId: string,
  predicate: (task: StepEditTask) => boolean,
  timeoutMs = 8000,
): Promise<StepEditTask> {
  const start = Date.now();
  for (;;) {
    const task = await store.load(taskId);
    if (task !== null && predicate(task)) return task;
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for task state (${task?.status})`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function readSseEvents(response: Response, idleMs = 150): Promise<StepEditStreamEvent[]> {
  const reader = response.body?.getReader();
  if (reader === undefined) throw new Error('no stream body');
  const decoder = new TextDecoder();
  let text = '';
  for (;;) {
    const result = await Promise.race([
      reader.read(),
      new Promise<'idle'>((resolve) => setTimeout(() => resolve('idle'), idleMs)),
    ]);
    if (result === 'idle') break;
    if (result.done) break;
    text += decoder.decode(result.value);
  }
  await reader.cancel().catch(() => undefined);
  return text
    .split('\n\n')
    .map((frame) => frame.trim())
    .filter((frame) => frame.startsWith('data: '))
    .map((frame) => JSON.parse(frame.slice('data: '.length)) as StepEditStreamEvent);
}

describe('step-edit routes (Seam 3)', () => {
  it('creates idempotently, streams the event log, and finalize releases the active slot', async () => {
    await withDb(async (db) => {
      const harness = makeHarness(db, {
        invokeFastNode: async () => ({ outputText: JSON.stringify(VALID_EDIT_REPLY), usage: emptyUsage }),
      });
      const createBody = { graphId: 'g-1', nodeId: NODE_ID, instruction: '改温暖点', baseRevision: 1 };

      const first = await harness.app.request(request('/step-edit-tasks', 'POST', createBody));
      expect(first.status).toBe(202);
      const { taskId } = (await first.json()) as { taskId: string };
      expect(typeof taskId).toBe('string');

      // Second create for the same (graph, node) focuses the same task — never a new one / 409.
      const second = await harness.app.request(request('/step-edit-tasks', 'POST', createBody));
      expect(second.status).toBe(202);
      expect(((await second.json()) as { taskId: string }).taskId).toBe(taskId);

      await waitFor(harness.store, taskId, (task) => task.status === 'ready');

      // GET list carries the active/recoverable task.
      const list = await harness.app.request(request('/step-edit-tasks?graphId=g-1'));
      const listBody = (await list.json()) as Array<{ id: string; status: string; nodeId: string }>;
      expect(listBody.some((row) => row.id === taskId && row.nodeId === NODE_ID)).toBe(true);

      // SSE replay backlogs the full sequence including ability_loaded and the terminal draft_ready.
      const stream = await harness.app.request(
        new Request(`http://127.0.0.1/step-edit-tasks/${taskId}/stream?afterSeq=0&token=test`),
      );
      expect(stream.status).toBe(200);
      const events = await readSseEvents(stream);
      const kinds = events.map((event) => event.kind);
      expect(kinds).toContain('ability_loaded');
      expect(kinds[kinds.length - 1]).toBe('draft_ready');

      // finalize applied releases the (graph, node) active slot.
      const finalized = await harness.app.request(
        request(`/step-edit-tasks/${taskId}/finalize`, 'POST', { outcome: 'applied' }),
      );
      expect(finalized.status).toBe(200);
      expect(((await finalized.json()) as { status: string }).status).toBe('applied');

      const third = await harness.app.request(request('/step-edit-tasks', 'POST', createBody));
      expect(third.status).toBe(202);
      expect(((await third.json()) as { taskId: string }).taskId).not.toBe(taskId);
      harness.bus.closeAll();
    });
  }, 30_000);

  it('continues a ready task into a next round', async () => {
    await withDb(async (db) => {
      const harness = makeHarness(db, {
        invokeFastNode: async () => ({ outputText: JSON.stringify(VALID_EDIT_REPLY), usage: emptyUsage }),
      });
      const created = await harness.app.request(
        request('/step-edit-tasks', 'POST', {
          graphId: 'g-1',
          nodeId: NODE_ID,
          instruction: '第一轮：改温暖点',
          baseRevision: 1,
        }),
      );
      const { taskId } = (await created.json()) as { taskId: string };
      await waitFor(harness.store, taskId, (task) => task.status === 'ready' && task.round === 1);

      const cont = await harness.app.request(
        request(`/step-edit-tasks/${taskId}/continue`, 'POST', { instruction: '第二轮：再加一句行动号召' }),
      );
      expect(cont.status).toBe(202);
      const ready2 = await waitFor(
        harness.store,
        taskId,
        (task) => task.status === 'ready' && task.round === 2,
      );
      expect(ready2.instruction).toContain('行动号召');
      harness.bus.closeAll();
    });
  }, 30_000);

  it('retries a failed task', async () => {
    await withDb(async (db) => {
      // Empty output → an agent-level failure, so the task lands `failed` and becomes retryable.
      const harness = makeHarness(db, {
        invokeFastNode: async () => ({ outputText: '', usage: emptyUsage }),
      });
      const created = await harness.app.request(
        request('/step-edit-tasks', 'POST', {
          graphId: 'g-1',
          nodeId: NODE_ID,
          instruction: '改一改',
          baseRevision: 1,
        }),
      );
      const { taskId } = (await created.json()) as { taskId: string };
      await waitFor(harness.store, taskId, (task) => task.status === 'failed');

      const retried = await harness.app.request(
        request(`/step-edit-tasks/${taskId}/retry`, 'POST', {}),
      );
      expect(retried.status).toBe(202);
      // The retry re-runs and fails again on the still-empty gateway; the point is the claim works.
      await waitFor(harness.store, taskId, (task) => task.status === 'failed');
      harness.bus.closeAll();
    });
  }, 30_000);

  it('stops a live task and lands it stopped', async () => {
    await withDb(async (db) => {
      const harness = makeHarness(db, {
        invokeFastNode: (params: any) =>
          new Promise((_resolve, reject) => {
            const onAbort = (): void =>
              reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
            if (params.signal?.aborted === true) {
              onAbort();
              return;
            }
            params.signal?.addEventListener('abort', onAbort, { once: true });
          }),
      });
      const created = await harness.app.request(
        request('/step-edit-tasks', 'POST', {
          graphId: 'g-1',
          nodeId: NODE_ID,
          instruction: '慢慢想',
          baseRevision: 1,
        }),
      );
      const { taskId } = (await created.json()) as { taskId: string };

      const start = Date.now();
      while (!harness.store.hasActiveController(taskId)) {
        if (Date.now() - start > 3000) throw new Error('runner never registered a controller');
        await new Promise((resolve) => setTimeout(resolve, 10));
      }

      const stopped = await harness.app.request(
        request(`/step-edit-tasks/${taskId}/stop`, 'POST', {}),
      );
      expect(stopped.status).toBe(200);
      await waitFor(harness.store, taskId, (task) => task.status === 'stopped');
      harness.bus.closeAll();
    });
  }, 30_000);
});
