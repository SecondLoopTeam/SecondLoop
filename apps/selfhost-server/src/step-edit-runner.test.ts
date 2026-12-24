import { describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { drizzle } from 'drizzle-orm/postgres-js';
import type { PgDatabase } from 'drizzle-orm/pg-core';
import postgres from 'postgres';
import type {
  BlackboardSnapshot,
  GraphIR,
  StepEditStreamEvent,
  StepEditTask,
} from '@secondloop/core';
import {
  createSelfhostStepEditEventBus,
  createSelfhostStepEditTaskStore,
  type SelfhostStepEditEventBus,
  type SelfhostStepEditTaskStore,
} from '@secondloop/adapters-selfhost';
import type { Dependencies } from './deps.js';
import { runStepEditJob } from './step-edit-runner.js';

/**
 * Seam 1 (Issue #82 WP1): the single-step runner maps runBuildAgent's real callbacks into the
 * persisted event stream and its terminal handling is honest. A scripted model gateway stands in
 * for the LLM; the store + event bus are the real Postgres ones against a throwaway schema.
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

async function withDb<T>(run: (db: PgDatabase<any>, sql: SqlClient) => Promise<T>): Promise<T> {
  const schema = `step_edit_runner_${randomUUID().replaceAll('-', '')}`;
  const client = postgres(testDatabaseUrl(), { max: 1 });
  try {
    await client.unsafe(`CREATE SCHEMA "${schema}"`);
    await client.unsafe(`SET search_path TO "${schema}"`);
    for (const statement of await loadStepEditDdl()) await client.unsafe(statement);
    return await run(drizzle(client) as unknown as PgDatabase<any>, client);
  } finally {
    await client.unsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await client.end({ timeout: 5 });
  }
}

const EMPTY_BB: BlackboardSnapshot = { version: 1, contentHash: 'h', entries: {}, assetUris: {} };
const emptyUsage = { promptTokens: 0, completionTokens: 0, sandboxSeconds: 0, modelCalls: 1 };

/** artifact brief -> light step write-note -> artifact note. The step is the edit target. */
function fixtureGraph(): GraphIR {
  return {
    graphId: 'g-1',
    version: 1,
    blackboardSchemaVersion: 1,
    nodes: [
      { id: 'brief', nodeType: 'artifact', label: '简报', dataType: { media: 'markdown', cardinality: 'single' } },
      {
        id: 'write-note',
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
      { id: 'e-brief', source: 'brief', target: 'write-note', direction: 'artifact_to_step', slot: 'brief', kind: 'data' },
      { id: 'e-note', source: 'write-note', target: 'note', direction: 'step_to_artifact', slot: 'note', kind: 'data' },
    ],
  };
}

interface Harness {
  deps: Dependencies;
  store: SelfhostStepEditTaskStore;
  bus: SelfhostStepEditEventBus;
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
      skillsRoot: '/tmp/sl-step-edit-runner-no-skills',
      llm: { baseUrl: '', apiKey: '', defaultModel: '' },
      imageModel: '',
    },
    stepEditTasks: store,
    stepEditEvents: bus,
    llmGateway: gateway,
    workbench: {
      load: async () => ({ graph, blackboard: EMPTY_BB, positions: {}, revision: 1 }),
    },
  } as unknown as Dependencies;
  return { deps, store, bus };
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

function kinds(events: readonly StepEditStreamEvent[]): string[] {
  return events.map((event) => event.kind);
}

const VALID_EDIT_REPLY = {
  summary: '把文案语气改得更温暖',
  mutations: [
    { kind: 'updateStep', nodeId: 'write-note', patch: { config: { tone: 'warm' } } },
  ],
};

describe('step-edit runner — real event stream (Seam 1)', () => {
  it('streams the real phase sequence and lands ready with a draft_ready proposal', async () => {
    await withDb(async (db) => {
      const harness = makeHarness(db, {
        invokeFastNode: async (params: any) => {
          await params.onReasoning?.('先理解简报');
          await params.onDelta?.('正在起草');
          await params.onDelta?.('继续');
          // Give the 2s heartbeat one real tick so the stream carries an honest pulse.
          await new Promise((resolve) => setTimeout(resolve, 2200));
          return { outputText: JSON.stringify(VALID_EDIT_REPLY), usage: emptyUsage };
        },
      });
      const task = await harness.store.create({
        workspaceId: 'ws-1',
        graphId: 'g-1',
        nodeId: 'write-note',
        instruction: '把语气改温暖一些',
        baseRevision: 1,
      });

      await runStepEditJob({ task, deps: harness.deps });
      const ready = await waitFor(harness.store, task.id, (t) => t.status === 'ready');
      expect(ready.round).toBe(1);
      expect(ready.lastValidDraft ?? []).not.toHaveLength(0);

      const events = await harness.bus.replayAfterSeq(task.id, 0);
      const sequence = kinds(events);
      // Core sequence: capability load, then a real drafting round, validation, then the ready draft.
      expect(sequence[0]).toBe('stage'); // loading_capabilities started
      expect(sequence).toContain('ability_loaded');
      expect(sequence).toContain('round_started');
      expect(sequence).toContain('reasoning_delta');
      expect(sequence).toContain('content_delta');
      expect(sequence).toContain('heartbeat');
      expect(sequence).toContain('validation');
      // draft_ready is the terminal event, emitted only once validation passed.
      expect(sequence[sequence.length - 1]).toBe('draft_ready');
      expect(sequence.filter((kind) => kind === 'draft_ready')).toHaveLength(1);

      const draftReady = events.find((event) => event.kind === 'draft_ready');
      const payload = draftReady?.payload as { mutations: unknown[]; summary: string };
      expect(payload.mutations).toHaveLength(1);
      expect(payload.summary).toContain('温暖');

      // afterSeq replay is a suffix of the full log (the reconnection contract).
      const mid = events[Math.floor(events.length / 2)]!.seq;
      const suffix = await harness.bus.replayAfterSeq(task.id, mid);
      expect(suffix.every((event) => event.seq > mid)).toBe(true);
      expect(suffix.map((event) => event.seq)).toEqual(
        events.filter((event) => event.seq > mid).map((event) => event.seq),
      );
      harness.deps.stepEditEvents.closeAll();
    });
  }, 30_000);

  it('turns an empty no-change reply into a gentle ready with zero mutations', async () => {
    await withDb(async (db) => {
      const harness = makeHarness(db, {
        invokeFastNode: async () => ({
          outputText: JSON.stringify({ summary: '当前步骤已满足要求，无需修改', mutations: [] }),
          usage: emptyUsage,
        }),
      });
      const task = await harness.store.create({
        workspaceId: 'ws-1',
        graphId: 'g-1',
        nodeId: 'write-note',
        instruction: '看看还有没有要改的',
        baseRevision: 1,
      });
      await runStepEditJob({ task, deps: harness.deps });
      const ready = await waitFor(harness.store, task.id, (t) => t.status === 'ready');
      expect(ready.lastValidDraft).toEqual([]);

      const events = await harness.bus.replayAfterSeq(task.id, 0);
      const draftReady = events.find((event) => event.kind === 'draft_ready');
      const payload = draftReady?.payload as { mutations: unknown[]; summary: string };
      expect(payload.mutations).toEqual([]);
      expect(payload.summary).toContain('无需修改');
      // It must NOT be reported as a failure.
      expect(kinds(events)).not.toContain('failed');
      harness.deps.stepEditEvents.closeAll();
    });
  }, 30_000);

  it('truly aborts the upstream call on stop and lands stopped', async () => {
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
      const task = await harness.store.create({
        workspaceId: 'ws-1',
        graphId: 'g-1',
        nodeId: 'write-note',
        instruction: '慢慢想想',
        baseRevision: 1,
      });
      const running = runStepEditJob({ task, deps: harness.deps });

      // Wait until the runner has registered its controller, then ask it to stop.
      const start = Date.now();
      while (!harness.store.hasActiveController(task.id)) {
        if (Date.now() - start > 3000) throw new Error('runner never registered a controller');
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      await harness.store.requestStop(task.id);
      await running;

      const stopped = await waitFor(harness.store, task.id, (t) => t.status === 'stopped');
      expect(stopped.status).toBe('stopped');
      const events = await harness.bus.replayAfterSeq(task.id, 0);
      expect(kinds(events)).toContain('stopped');
      // P2-3: the terminal `stopped` event carries the accurate phase, not a misleading `ready`.
      expect(events.find((event) => event.kind === 'stopped')?.phase).toBe('stopped');
      // No draft_ready for an aborted run.
      expect(kinds(events)).not.toContain('draft_ready');
      harness.deps.stepEditEvents.closeAll();
    });
  }, 30_000);

  it('reports a failed run with an accurate `failed` phase (P2-3)', async () => {
    await withDb(async (db) => {
      const harness = makeHarness(db, {
        // Empty upstream output is an outright failure, not a repairable draft.
        invokeFastNode: async () => ({ outputText: '', usage: emptyUsage }),
      });
      const task = await harness.store.create({
        workspaceId: 'ws-1',
        graphId: 'g-1',
        nodeId: 'write-note',
        instruction: '随便改改',
        baseRevision: 1,
      });
      await runStepEditJob({ task, deps: harness.deps });
      await waitFor(harness.store, task.id, (t) => t.status === 'failed');
      const events = await harness.bus.replayAfterSeq(task.id, 0);
      const failed = events.find((event) => event.kind === 'failed');
      expect(failed?.phase).toBe('failed');
      harness.deps.stepEditEvents.closeAll();
    });
  }, 30_000);

  it('throttles content deltas instead of inserting one event per token (P2-2)', async () => {
    await withDb(async (db) => {
      const harness = makeHarness(db, {
        invokeFastNode: async (params: any) => {
          // 100 rapid single-char deltas inside one round (all within the 200ms window).
          for (let i = 0; i < 100; i += 1) await params.onDelta?.('x');
          return { outputText: JSON.stringify(VALID_EDIT_REPLY), usage: emptyUsage };
        },
      });
      const task = await harness.store.create({
        workspaceId: 'ws-1',
        graphId: 'g-1',
        nodeId: 'write-note',
        instruction: '写长一点',
        baseRevision: 1,
      });
      await runStepEditJob({ task, deps: harness.deps });
      await waitFor(harness.store, task.id, (t) => t.status === 'ready');

      const events = await harness.bus.replayAfterSeq(task.id, 0);
      const deltas = events.filter((event) => event.kind === 'content_delta');
      // Far fewer INSERTs than tokens, but the received characters are all still accounted for.
      expect(deltas.length).toBeLessThan(100);
      const totalChars = deltas.reduce(
        (sum, event) => sum + ((event.payload as { chars: number }).chars ?? 0),
        0,
      );
      expect(totalChars).toBe(100);
      harness.deps.stepEditEvents.closeAll();
    });
  }, 30_000);

  it('persists only the gated draft on a paused_repair, never the raw finalMutations (P1-5)', async () => {
    await withDb(async (db) => {
      // The model keeps proposing the same invalid batch (outputs removed → dangling edge) that also
      // writes a model slot claiming `user_selected`. The gated draft rewrites that source to
      // `agent_recommended`; the raw `result.finalMutations` would keep `user_selected`. Two identical
      // failing rounds trigger `paused_duplicate`.
      const reply = {
        summary: '试图改坏输出端口',
        mutations: [
          {
            kind: 'updateStep',
            nodeId: 'write-note',
            patch: { outputs: [], models: { llm: { modelId: 'model-2', source: 'user_selected' } } },
          },
        ],
      };
      const harness = makeHarness(db, {
        invokeFastNode: async () => ({ outputText: JSON.stringify(reply), usage: emptyUsage }),
      });
      const task = await harness.store.create({
        workspaceId: 'ws-1',
        graphId: 'g-1',
        nodeId: 'write-note',
        instruction: '试试',
        baseRevision: 1,
      });
      await runStepEditJob({ task, deps: harness.deps });
      const paused = await waitFor(harness.store, task.id, (t) => t.status === 'paused_repair');
      const draft = (paused.lastValidDraft ?? []) as Array<{
        kind: string;
        patch?: { models?: { llm?: { source?: string } } };
      }>;
      const first = draft[0];
      expect(first?.kind).toBe('updateStep');
      // `agent_recommended` proves the persisted draft is the gated one, not the raw `user_selected`.
      expect(first?.patch?.models?.llm?.source).toBe('agent_recommended');
      harness.deps.stepEditEvents.closeAll();
    });
  }, 30_000);
});
