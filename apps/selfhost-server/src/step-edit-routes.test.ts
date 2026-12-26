import { describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { drizzle } from 'drizzle-orm/postgres-js';
import { sql } from 'drizzle-orm';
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
import { recoverStaleStepEditTasks } from './step-edit-recovery.js';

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
  const files = ['0025_step_edit_tasks.sql', '0026_step_edit_linkage.sql', '0029_interaction_cards_and_failure_diagnosis.sql'];
  const chunks = await Promise.all(
    files.map((file) =>
      readFile(new URL(`../../../packages/db/migrations/${file}`, import.meta.url), 'utf8'),
    ),
  );
  return chunks
    .join('\n--> statement-breakpoint\n')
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
    db: db as never,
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

      // Issue #146: a repeated `applied` finalize is homomorphic idempotent (200, not 409).
      const finalizedAgain = await harness.app.request(
        request(`/step-edit-tasks/${taskId}/finalize`, 'POST', { outcome: 'applied' }),
      );
      expect(finalizedAgain.status).toBe(200);
      const againBody = (await finalizedAgain.json()) as { status: string; alreadyApplied?: boolean };
      expect(againBody.status).toBe('applied');
      expect(againBody.alreadyApplied).toBe(true);

      // Default list hides applied tasks (badges/capsules stay clean); the drawer's recovery
      // query opts in with includeApplied=1 to rebuild the applied fix panel after a remount.
      const listAfterApply = await harness.app.request(request('/step-edit-tasks?graphId=g-1'));
      const afterApplyBody = (await listAfterApply.json()) as Array<{ id: string }>;
      expect(afterApplyBody.some((row) => row.id === taskId)).toBe(false);
      const listWithApplied = await harness.app.request(
        request('/step-edit-tasks?graphId=g-1&includeApplied=1'),
      );
      const withAppliedBody = (await listWithApplied.json()) as Array<{
        id: string;
        status: string;
      }>;
      expect(withAppliedBody.find((row) => row.id === taskId)?.status).toBe('applied');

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

  it('does not move an already-stopped task back to stopping when a stale controller lingers (P0-2)', async () => {
    await withDb(async (db) => {
      const harness = makeHarness(db, {
        invokeFastNode: async () => ({ outputText: '', usage: emptyUsage }),
      });
      // Create directly (no runner), settle it stopped, then leave a controller registered to
      // emulate the runner having settled a moment before /stop looked.
      const task = await harness.store.create({
        workspaceId: 'ws-1',
        graphId: 'g-1',
        nodeId: NODE_ID,
        instruction: '停一下',
        baseRevision: 1,
      });
      await harness.store.updateStatus(task.id, 'stopped', { expiresAt: Date.now() + 60_000 });
      const controller = new AbortController();
      harness.store.registerAbortController(task.id, controller);

      const response = await harness.app.request(
        request(`/step-edit-tasks/${task.id}/stop`, 'POST', {}),
      );
      expect(response.status).toBe(200);
      // The conditional update must NOT clobber the terminal row back to `stopping`.
      expect(((await response.json()) as { status: string }).status).toBe('stopped');
      const after = await harness.store.load(task.id);
      expect(after?.status).toBe('stopped');
      harness.store.releaseAbortController(task.id, controller);
      harness.bus.closeAll();
    });
  }, 30_000);

  it('stops a ready preview, releases the slot, and the runner never resurrects it (P1-1)', async () => {
    await withDb(async (db) => {
      const harness = makeHarness(db, {
        invokeFastNode: async () => ({ outputText: JSON.stringify(VALID_EDIT_REPLY), usage: emptyUsage }),
      });
      const createBody = { graphId: 'g-1', nodeId: NODE_ID, instruction: '改温暖点', baseRevision: 1 };
      const created = await harness.app.request(request('/step-edit-tasks', 'POST', createBody));
      const { taskId } = (await created.json()) as { taskId: string };
      await waitFor(harness.store, taskId, (task) => task.status === 'ready');

      const stopped = await harness.app.request(
        request(`/step-edit-tasks/${taskId}/stop`, 'POST', {}),
      );
      expect(stopped.status).toBe(200);
      expect(((await stopped.json()) as { status: string }).status).toBe('stopped');
      await waitFor(harness.store, taskId, (task) => task.status === 'stopped');

      // The single-active slot is released: a fresh create is a NEW task, not the stopped one.
      const again = await harness.app.request(request('/step-edit-tasks', 'POST', createBody));
      expect(again.status).toBe(202);
      expect(((await again.json()) as { taskId: string }).taskId).not.toBe(taskId);
      harness.bus.closeAll();
    });
  }, 30_000);

  it('aborts a running task on finalize(discard) and never revives it (P0-3)', async () => {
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
          instruction: '长期运行',
          baseRevision: 1,
        }),
      );
      const { taskId } = (await created.json()) as { taskId: string };
      const start = Date.now();
      while (!harness.store.hasActiveController(taskId)) {
        if (Date.now() - start > 3000) throw new Error('runner never registered a controller');
        await new Promise((resolve) => setTimeout(resolve, 10));
      }

      const discarded = await harness.app.request(
        request(`/step-edit-tasks/${taskId}/finalize`, 'POST', { outcome: 'discard' }),
      );
      expect(discarded.status).toBe(200);
      expect(((await discarded.json()) as { status: string }).status).toBe('abandoned');
      // Give the aborted runner a moment to run its catch; it must not flip the task back.
      await new Promise((resolve) => setTimeout(resolve, 150));
      const after = await harness.store.load(taskId);
      expect(after?.status).toBe('abandoned');
      harness.bus.closeAll();
    });
  }, 30_000);

  it('continues a paused_repair task with no new instruction, keeping the accumulated one (P1-2)', async () => {
    await withDb(async (db) => {
      const harness = makeHarness(db, {
        invokeFastNode: async () => ({ outputText: JSON.stringify(VALID_EDIT_REPLY), usage: emptyUsage }),
      });
      // Create directly so no runner is kicked; then put it in paused_repair with a recorded reason.
      const task = await harness.store.create({
        workspaceId: 'ws-1',
        graphId: 'g-1',
        nodeId: NODE_ID,
        instruction: '原始指令：把语气改温暖',
        baseRevision: 1,
      });
      await harness.store.updateStatus(task.id, 'paused_repair', {
        round: 1,
        lastValidDraft: [{ kind: 'updateStep', nodeId: NODE_ID, patch: { config: { tone: 'warm' } } }] as never,
        prevDraftSummary: { round: 1, summary: '端口类型不匹配，请先补齐输入端口', instruction: '原始指令：把语气改温暖' },
        expiresAt: null,
      });

      const cont = await harness.app.request(
        request(`/step-edit-tasks/${task.id}/continue`, 'POST', {}),
      );
      expect(cont.status).toBe(202);
      const ready = await waitFor(harness.store, task.id, (t) => t.status === 'ready');
      // The paused resume with no new instruction kept the accumulated original instruction.
      expect(ready.instruction).toBe('原始指令：把语气改温暖');
      harness.bus.closeAll();
    });
  }, 30_000);

  it('accumulates the instruction when continuing a ready task (P1-2)', async () => {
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
      // Both rounds' requests survive (the first is not overwritten by the second).
      expect(ready2.instruction).toContain('第一轮');
      expect(ready2.instruction).toContain('第二轮');
      harness.bus.closeAll();
    });
  }, 30_000);

  it('returns 409 (not 500) when retry collides with the (graph,node) active slot (P1-3)', async () => {
    await withDb(async (db) => {
      let calls = 0;
      const harness = makeHarness(db, {
        invokeFastNode: async () => {
          calls += 1;
          return calls === 1
            ? { outputText: '', usage: emptyUsage }
            : { outputText: JSON.stringify(VALID_EDIT_REPLY), usage: emptyUsage };
        },
      });
      // task1 fails (empty reply).
      const first = await harness.app.request(
        request('/step-edit-tasks', 'POST', {
          graphId: 'g-1',
          nodeId: NODE_ID,
          instruction: '会失败',
          baseRevision: 1,
        }),
      );
      const task1 = ((await first.json()) as { taskId: string }).taskId;
      await waitFor(harness.store, task1, (task) => task.status === 'failed');

      // task2 takes the same (graph,node) slot and becomes ready.
      const second = await harness.app.request(
        request('/step-edit-tasks', 'POST', {
          graphId: 'g-1',
          nodeId: NODE_ID,
          instruction: '会成功',
          baseRevision: 1,
        }),
      );
      const task2 = ((await second.json()) as { taskId: string }).taskId;
      await waitFor(harness.store, task2, (task) => task.status === 'ready');

      // Retrying task1 tries to move it back to an active status, colliding with task2's slot.
      const retried = await harness.app.request(
        request(`/step-edit-tasks/${task1}/retry`, 'POST', {}),
      );
      expect(retried.status).toBe(409);
      const body = (await retried.json()) as { error: string; taskId?: string };
      expect(body.taskId).toBe(task2);
      harness.bus.closeAll();
    });
  }, 30_000);

  it('startup recovery republishes the failed event with phase=failed (P2-3)', async () => {
    await withDb(async (db) => {
      const harness = makeHarness(db, {
        invokeFastNode: async () => ({ outputText: '', usage: emptyUsage }),
      });
      // A task left queued/in-flight by the previous process. Created directly so no runner runs.
      const task = await harness.store.create({
        workspaceId: 'ws-1',
        graphId: 'g-1',
        nodeId: NODE_ID,
        instruction: '重启前未完成',
        baseRevision: 1,
      });
      const recovered = await recoverStaleStepEditTasks(harness.deps, '服务已重启，本次 AI 修改已中断');
      expect(recovered).toContain(task.id);
      const after = await harness.store.load(task.id);
      expect(after?.status).toBe('failed');
      const events = await harness.bus.replayAfterSeq(task.id, 0);
      // The startup-recovery failure must carry the accurate `failed` phase (P2-3 residual).
      expect(events.find((event) => event.kind === 'failed')?.phase).toBe('failed');
      harness.bus.closeAll();
    });
  }, 30_000);
});

describe('step-edit routes — Issue #83 linkage flags', () => {
  it('persists syncDownstream/autoApply and echoes them in list + detail', async () => {
    await withDb(async (db) => {
      const harness = makeHarness(db, {
        invokeFastNode: async () => ({ outputText: JSON.stringify(VALID_EDIT_REPLY), usage: emptyUsage }),
      });
      const created = await harness.app.request(
        request('/step-edit-tasks', 'POST', {
          graphId: 'g-1',
          nodeId: NODE_ID,
          instruction: '联动改下游',
          baseRevision: 1,
          syncDownstream: true,
          autoApply: false,
        }),
      );
      expect(created.status).toBe(202);
      const { taskId } = (await created.json()) as { taskId: string };
      await waitFor(harness.store, taskId, (task) => task.status === 'ready');

      const list = await harness.app.request(request('/step-edit-tasks?graphId=g-1'));
      const listBody = (await list.json()) as Array<{
        id: string;
        syncDownstream: boolean;
        autoApply: boolean;
      }>;
      expect(listBody.find((row) => row.id === taskId)).toMatchObject({
        syncDownstream: true,
        autoApply: false,
      });

      const detail = await harness.app.request(request(`/step-edit-tasks/${taskId}`));
      const detailBody = (await detail.json()) as {
        syncDownstream: boolean;
        autoApply: boolean;
        lastValidScriptsPatches: unknown;
      };
      expect(detailBody.syncDownstream).toBe(true);
      expect(detailBody.autoApply).toBe(false);
      expect(detailBody.lastValidScriptsPatches).toBeNull();
      harness.bus.closeAll();
    });
  }, 30_000);

  it('rejects non-boolean linkage flags at the boundary', async () => {
    await withDb(async (db) => {
      const harness = makeHarness(db, {
        invokeFastNode: async () => ({ outputText: JSON.stringify(VALID_EDIT_REPLY), usage: emptyUsage }),
      });
      const badSync = await harness.app.request(
        request('/step-edit-tasks', 'POST', {
          graphId: 'g-1',
          nodeId: NODE_ID,
          instruction: 'x',
          baseRevision: 1,
          syncDownstream: 'yes',
        }),
      );
      expect(badSync.status).toBe(400);
      const badAuto = await harness.app.request(
        request('/step-edit-tasks', 'POST', {
          graphId: 'g-1',
          nodeId: NODE_ID,
          instruction: 'x',
          baseRevision: 1,
          autoApply: 1,
        }),
      );
      expect(badAuto.status).toBe(400);
      harness.bus.closeAll();
    });
  }, 30_000);
});

describe('step-edit routes — P2-5 refresh baseRevision on continue/retry', () => {
  it('points a resumed task at the latest draft revision before rerunning', async () => {
    await withDb(async (db) => {
      const harness = makeHarness(db, {
        invokeFastNode: async () => ({ outputText: JSON.stringify(VALID_EDIT_REPLY), usage: emptyUsage }),
      });
      const task = await harness.store.create({
        workspaceId: 'ws-1',
        graphId: 'g-1',
        nodeId: NODE_ID,
        instruction: '继续改温暖点',
        baseRevision: 1,
      });
      await harness.store.updateStatus(task.id, 'paused_repair', {
        round: 1,
        lastValidDraft: [],
        prevDraftSummary: { round: 1, summary: '端口不匹配', instruction: '继续改温暖点' },
        expiresAt: null,
      });
      // The canvas has moved on since the task was created.
      (harness.deps.workbench as unknown as { load: () => Promise<unknown> }).load = async () => ({
        graph: fixtureGraph(),
        blackboard: EMPTY_BB,
        positions: {},
        revision: 2,
      });

      const cont = await harness.app.request(
        request(`/step-edit-tasks/${task.id}/continue`, 'POST', {}),
      );
      expect(cont.status).toBe(202);
      await waitFor(harness.store, task.id, (current) => current.status === 'ready');
      const after = await harness.store.load(task.id);
      expect(after?.baseRevision).toBe(2);
      harness.bus.closeAll();
    });
  }, 30_000);
});

describe('step-edit routes — R3-P2-1 guarded baseRevision refresh', () => {
  it('does not revive a task that became terminal while the draft was being loaded', async () => {
    await withDb(async (db) => {
      const harness = makeHarness(db, {
        invokeFastNode: async () => ({ outputText: JSON.stringify(VALID_EDIT_REPLY), usage: emptyUsage }),
      });
      const task = await harness.store.create({
        workspaceId: 'ws-1',
        graphId: 'g-1',
        nodeId: NODE_ID,
        instruction: '继续改',
        baseRevision: 1,
      });
      await harness.store.updateStatus(task.id, 'paused_repair', {
        round: 1,
        lastValidDraft: [],
        prevDraftSummary: { round: 1, summary: '暂停', instruction: '继续改' },
        expiresAt: null,
      });
      let first = true;
      (harness.deps.workbench as unknown as { load: () => Promise<unknown> }).load = async () => {
        if (first) {
          first = false;
          // Emulate /stop or finalize(discard) landing in the load gap.
          await harness.store.updateStatus(task.id, 'stopped', { expiresAt: Date.now() + 60_000 });
        }
        return { graph: fixtureGraph(), blackboard: EMPTY_BB, positions: {}, revision: 2 };
      };

      const cont = await harness.app.request(
        request(`/step-edit-tasks/${task.id}/continue`, 'POST', {}),
      );
      expect(cont.status).toBe(409);
      const after = await harness.store.load(task.id);
      expect(after?.status).toBe('stopped');
      expect(after?.baseRevision).toBe(1);
      harness.bus.closeAll();
    });
  }, 30_000);
});

describe('step-edit routes — Issue #146 finalize(applied) applySummary', () => {
  it('returns applySummary.newActiveVersionId from the live pointer on applied + idempotent repeat', async () => {
    await withDb(async (db) => {
      await db.execute(sql`
        CREATE TABLE "skill_version_pointers" (
          "workspace_id" text NOT NULL, "graph_id" text NOT NULL, "node_id" text NOT NULL,
          "active_version_id" text, "epoch" integer DEFAULT 0 NOT NULL,
          "evolution_frozen_at" timestamp with time zone,
          "evolution_frozen_until" timestamp with time zone, "evolution_frozen_reason" text,
          "rolled_back_to_version_id" text,
          "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
          CONSTRAINT "skill_version_pointers_pk" PRIMARY KEY("workspace_id","graph_id","node_id")
        )
      `);
      await db.execute(sql`
        INSERT INTO "skill_version_pointers" ("workspace_id","graph_id","node_id","active_version_id","epoch","updated_at")
        VALUES ('ws-1','g-1',${NODE_ID},'skv-live',3, now())
      `);
      const harness = makeHarness(db, {
        invokeFastNode: async () => ({ outputText: JSON.stringify(VALID_EDIT_REPLY), usage: emptyUsage }),
      });
      const created = await harness.app.request(
        request('/step-edit-tasks', 'POST', { graphId: 'g-1', nodeId: NODE_ID, instruction: '改温暖点', baseRevision: 1 }),
      );
      expect(created.status).toBe(202);
      const { taskId } = (await created.json()) as { taskId: string };
      await waitFor(harness.store, taskId, (task) => task.status === 'ready');

      const finalized = await harness.app.request(
        request(`/step-edit-tasks/${taskId}/finalize`, 'POST', { outcome: 'applied' }),
      );
      expect(finalized.status).toBe(200);
      const body = (await finalized.json()) as {
        status: string;
        applySummary?: { newActiveVersionId: string; expiredProposalIds?: string[]; cancelledTrialIds?: string[]; unfrozen?: boolean };
      };
      expect(body.status).toBe('applied');
      expect(body.applySummary?.newActiveVersionId).toBe('skv-live');
      // P2 honesty: apply-time-only linkage fields must be ABSENT, never faked as []/false.
      expect(body.applySummary?.expiredProposalIds).toBeUndefined();
      expect(body.applySummary?.cancelledTrialIds).toBeUndefined();
      expect(body.applySummary?.unfrozen).toBeUndefined();

      const again = await harness.app.request(
        request(`/step-edit-tasks/${taskId}/finalize`, 'POST', { outcome: 'applied' }),
      );
      expect(again.status).toBe(200);
      const againBody = (await again.json()) as {
        alreadyApplied?: boolean;
        applySummary?: { newActiveVersionId: string };
      };
      expect(againBody.alreadyApplied).toBe(true);
      expect(againBody.applySummary?.newActiveVersionId).toBe('skv-live');
      harness.bus.closeAll();
    });
  });
});
