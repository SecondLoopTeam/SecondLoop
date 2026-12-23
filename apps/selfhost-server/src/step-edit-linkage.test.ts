import { describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { drizzle } from 'drizzle-orm/postgres-js';
import type { PgDatabase } from 'drizzle-orm/pg-core';
import postgres from 'postgres';
import type {
  BlackboardSnapshot,
  GraphIR,
  StepEditStreamEvent,
  StepEditTask,
  StepNode,
} from '@secondloop/core';
import {
  createSelfhostStepEditEventBus,
  createSelfhostStepEditTaskStore,
  type SelfhostStepEditEventBus,
  type SelfhostStepEditTaskStore,
} from '@secondloop/adapters-selfhost';
import type { Dependencies } from './deps.js';
import { runStepEditJob } from './step-edit-runner.js';
import { undoDraft } from './workbench-routes.js';

/**
 * Issue #83 1B+2A integration: subtree scope, filename-scoped script patches, the 2-round
 * static-gate repair cap, and auto-apply as exactly one undo snapshot. Real Postgres step-edit
 * store/event bus; a scripted model gateway stands in for the LLM.
 */

type SqlClient = ReturnType<typeof postgres>;

function testDatabaseUrl(): string {
  return (
    process.env.SECONDLOOP_TEST_DATABASE_URL ??
    'postgres://secondloop:secondloop@127.0.0.1:55432/secondloop'
  );
}

async function loadStepEditDdl(): Promise<string[]> {
  const files = ['0025_step_edit_tasks.sql', '0026_step_edit_linkage.sql'];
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
  const schema = `step_edit_linkage_${randomUUID().replaceAll('-', '')}`;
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

const md = (slot: string) => ({
  slot,
  label: slot,
  required: true,
  dataType: { media: 'markdown' as const, cardinality: 'single' as const },
});
const json = (slot: string, fields?: Record<string, 'string' | 'number' | 'array' | 'object' | 'boolean'>) => ({
  slot,
  label: slot,
  required: true,
  dataType: {
    media: 'json' as const,
    cardinality: 'single' as const,
    ...(fields === undefined ? {} : { requiredFields: fields }),
  },
});

function skillStep(
  id: string,
  skillId: string,
  scripts: Record<string, string>,
  fields: Record<string, 'string' | 'array'> = { title: 'string' },
): StepNode {
  return {
    id,
    nodeType: 'step',
    label: id,
    kind: 'skill',
    executionTier: 'agentic',
    skillRef: {
      skillId,
      skillVersion: '1.0.0',
      variant: {
        baseSkillId: skillId,
        baseSkillVersion: '1.0.0',
        variantId: `${id}-variant`,
        skillMarkdown: `# ${id} body`,
        scripts,
        inputs: [md('in')],
        outputs: [json('out', fields)],
      },
    },
    inputs: [md('in')],
    outputs: [json('out', fields)],
    config: {},
  };
}

/** entry -> s1(scripts) -> a1 -> s2(script) -> a2, and a scriptless downstream step s3. */
function linkageGraph(): GraphIR {
  return {
    graphId: 'g-1',
    version: 1,
    blackboardSchemaVersion: 1,
    nodes: [
      { id: 'entry', nodeType: 'artifact', label: '入口', dataType: { media: 'markdown', cardinality: 'single' }, sourceInput: { value: 'x' } },
      skillStep('s1', 'scraper', {
        'resolve_account.mjs': 'export const resolve = () => "ok";',
        'build_report.mjs': 'export const rows = [];',
      }),
      { id: 'a1', nodeType: 'artifact', label: '点赞报告', dataType: { media: 'json', cardinality: 'single', requiredFields: { title: 'string' } } },
      skillStep('s2', 'formatter', { 'format.mjs': 'export const fmt = (x) => x;' }, { title: 'string' }),
      { id: 'a2', nodeType: 'artifact', label: '表格', dataType: { media: 'json', cardinality: 'single', requiredFields: { title: 'string' } } },
      { id: 'a2b', nodeType: 'artifact', label: '旁路产物', dataType: { media: 'json', cardinality: 'single' } },
      {
        id: 's3',
        nodeType: 'step',
        label: '无脚本步骤',
        kind: 'light',
        executionTier: 'fast',
        lightSpec: { mode: 'inline_prompt', prompt: 'x' },
        inputs: [{ slot: 'in', label: 'in', required: true, dataType: { media: 'json', cardinality: 'single' } }],
        outputs: [{ slot: 'out', label: 'out', required: true, dataType: { media: 'json', cardinality: 'single' } }],
        config: {},
      },
    ],
    edges: [
      { id: 'e1', source: 'entry', target: 's1', direction: 'artifact_to_step', slot: 'in', kind: 'data' },
      { id: 'e2', source: 's1', target: 'a1', direction: 'step_to_artifact', slot: 'out', kind: 'data' },
      { id: 'e3', source: 'a1', target: 's2', direction: 'artifact_to_step', slot: 'in', kind: 'data' },
      { id: 'e4', source: 's2', target: 'a2', direction: 'step_to_artifact', slot: 'out', kind: 'data' },
      { id: 'e5', source: 'a2', target: 's3', direction: 'artifact_to_step', slot: 'in', kind: 'data' },
      { id: 'e6', source: 's3', target: 'a2b', direction: 'step_to_artifact', slot: 'out', kind: 'data' },
    ],
  };
}

interface SaveRecord {
  graph: GraphIR;
  baseRevision: number;
  pushUndo?: boolean;
  label?: string;
}

interface Harness {
  deps: Dependencies;
  store: SelfhostStepEditTaskStore;
  bus: SelfhostStepEditEventBus;
  saved: SaveRecord[];
  skillsRoot: string;
  hooks: { beforeSave?: () => Promise<void> };
  close(): Promise<void>;
}

async function makeHarness(
  db: PgDatabase<any>,
  gateway: { invokeFastNode: (params: any) => Promise<any> },
  options: { initialRevision?: number; skillsRoot?: string } = {},
): Promise<Harness> {
  let skillsRoot = options.skillsRoot;
  let ownsSkills = false;
  if (skillsRoot === undefined) {
    skillsRoot = await mkdtemp(join(tmpdir(), 'sl-step-edit-linkage-skills-'));
    ownsSkills = true;
    const write = async (name: string, role: string, markdown: string): Promise<void> => {
      await mkdir(join(skillsRoot!, name));
      await writeFile(
        join(skillsRoot!, name, 'SKILL.md'),
        `---\nname: ${name}\ndescription: ${name}\nrole: ${role}\nexecutionTier: agentic\ninputs:\n  - slot: in\n    label: In\n    required: true\n    dataType:\n      media: markdown\n      cardinality: single\noutputs:\n  - slot: out\n    label: Out\n    required: true\n    dataType:\n      media: json\n      cardinality: single\nconfigSchema: []\n---\n\n${markdown}\n`,
      );
    };
    await write('scraper', 'business', '# scraper');
    await write('formatter', 'business', '# formatter');
  }
  const store = createSelfhostStepEditTaskStore({ db: db as never });
  const bus = createSelfhostStepEditEventBus({ db: db as never });
  const graph = linkageGraph();
  let current = {
    graph,
    blackboard: EMPTY_BB,
    positions: {},
    revision: options.initialRevision ?? 1,
  };
  const saved: SaveRecord[] = [];
  const history: Array<typeof current> = [];
  const hooks: Harness['hooks'] = {};
  const workbench = {
    async load() {
      return current;
    },
    async save(params: {
      baseRevision: number;
      graph: GraphIR;
      blackboard: BlackboardSnapshot;
      pushUndo?: boolean;
      label?: string;
    }) {
      if (params.baseRevision !== current.revision) {
        return { ok: false as const, revision: current.revision };
      }
      if (hooks.beforeSave !== undefined) await hooks.beforeSave();
      const record: SaveRecord = {
        graph: params.graph,
        baseRevision: params.baseRevision,
        ...(params.pushUndo === undefined ? {} : { pushUndo: params.pushUndo }),
        ...(params.label === undefined ? {} : { label: params.label }),
      };
      if (params.pushUndo === true) history.push(current);
      saved.push(record);
      current = { ...current, graph: params.graph, blackboard: params.blackboard, revision: current.revision + 1 };
      return { ok: true as const, revision: current.revision, canUndo: true, canRedo: false };
    },
    async canUndo() {
      return history.length > 0;
    },
    async canRedo() {
      return false;
    },
    async undo(params: { baseRevision: number }) {
      if (params.baseRevision !== current.revision) {
        return { ok: false as const, revision: current.revision, canUndo: false, canRedo: false, reason: 'revision_conflict' };
      }
      const restored = history.pop();
      if (restored === undefined) {
        return { ok: false as const, revision: current.revision, canUndo: false, canRedo: false, reason: 'nothing_to_undo' };
      }
      current = { ...restored, revision: current.revision + 1 };
      return {
        ok: true as const,
        revision: current.revision,
        restored: { graph: current.graph, blackboard: current.blackboard },
        canUndo: history.length > 0,
        canRedo: true,
      };
    },
  };
  const deps = {
    config: {
      workspaceId: 'ws-1',
      actorId: 'operator',
      signingSecret: 'secret',
      skillsRoot,
      llm: { baseUrl: '', apiKey: '', defaultModel: '' },
      imageModel: '',
    },
    stepEditTasks: store,
    stepEditEvents: bus,
    llmGateway: gateway,
    workbench,
  } as unknown as Dependencies;
  return {
    deps,
    store,
    bus,
    saved,
    skillsRoot,
    hooks,
    close: async () => {
      bus.closeAll();
      if (ownsSkills) await rm(skillsRoot, { recursive: true, force: true });
    },
  };
}

async function waitFor(
  store: SelfhostStepEditTaskStore,
  taskId: string,
  predicate: (task: StepEditTask) => boolean,
  timeoutMs = 10000,
): Promise<StepEditTask> {
  const start = Date.now();
  for (;;) {
    const task = await store.load(taskId);
    if (task !== null && predicate(task)) return task;
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting (${task?.status})`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function createTask(
  harness: Harness,
  params: { nodeId?: string; instruction?: string; syncDownstream?: boolean; autoApply?: boolean; baseRevision?: number },
): Promise<StepEditTask> {
  return harness.store.create({
    workspaceId: 'ws-1',
    graphId: 'g-1',
    nodeId: params.nodeId ?? 's1',
    instruction: params.instruction ?? '要求输出每个视频的链接',
    baseRevision: params.baseRevision ?? 1,
    syncDownstream: params.syncDownstream ?? true,
    autoApply: params.autoApply ?? false,
  });
}

function kinds(events: readonly StepEditStreamEvent[]): string[] {
  return events.map((event) => event.kind);
}

function findNode(graph: GraphIR, id: string): StepNode {
  const node = graph.nodes.find((candidate) => candidate.id === id);
  if (node === undefined || node.nodeType !== 'step') throw new Error(`step ${id} missing`);
  return node;
}

describe('step-edit linkage runner (Issue #83 1B+2A)', () => {
  it('uses subtree scope, returns ready with a filename patch, and never touches the upstream entry', async () => {
    await withDb(async (db) => {
      const harness = await makeHarness(db, {
        invokeFastNode: async () =>
          ({
            outputText: JSON.stringify({
              summary: '给抓取步骤补视频链接并同步报告脚本',
              mutations: [
                { kind: 'updateStep', nodeId: 's2', patch: { label: '生成表格 v2' } },
                { kind: 'updateStep', nodeId: 'entry', patch: { label: '越权改入口' } },
              ],
              scriptsPatches: [{ nodeId: 's1', upsert: { 'build_report.mjs': 'export const rows = [{ link: "x" }];' } }],
            }),
            usage: emptyUsage,
          }),
      });
      try {
        const task = await createTask(harness, { syncDownstream: true, autoApply: false });
        await runStepEditJob({ task, deps: harness.deps });
        const ready = await waitFor(harness.store, task.id, (t) => t.status === 'ready');
        expect(ready.syncDownstream).toBe(true);
        expect(ready.autoApply).toBe(false);
        expect(ready.lastValidScriptsPatches).toEqual([
          { nodeId: 's1', upsert: { 'build_report.mjs': 'export const rows = [{ link: "x" }];' } },
        ]);
        // Only the in-subtree s2 edit survives; the upstream entry edit was dropped.
        expect(ready.lastValidDraft?.map((mutation) => (mutation as { nodeId?: string }).nodeId)).toEqual(['s2']);
        const events = await harness.bus.replayAfterSeq(task.id, 0);
        const draftReady = events.find((event) => event.kind === 'draft_ready');
        expect(draftReady?.payload).toMatchObject({
          scriptsPatches: [
            { nodeId: 's1', upsert: { 'build_report.mjs': 'export const rows = [{ link: "x" }];' } },
          ],
        });
        // Auto-apply is off: nothing was written.
        expect(harness.saved).toHaveLength(0);
      } finally {
        await harness.close();
      }
    });
  }, 30_000);

  it('autoApply applies the whole batch as exactly one undo snapshot and preserves unmentioned scripts', async () => {
    await withDb(async (db) => {
      const harness = await makeHarness(db, {
        invokeFastNode: async () =>
          ({
            outputText: JSON.stringify({
              summary: '联动修改抓取脚本与下游步骤',
              mutations: [
                { kind: 'updateStep', nodeId: 's2', patch: { label: '生成表格 v2' } },
              ],
              scriptsPatches: [{ nodeId: 's1', upsert: { 'build_report.mjs': 'export const rows = [{ link: "x" }];' } }],
            }),
            usage: emptyUsage,
          }),
      });
      try {
        const task = await createTask(harness, { syncDownstream: true, autoApply: true });
        await runStepEditJob({ task, deps: harness.deps });
        const applied = await waitFor(harness.store, task.id, (t) => t.status === 'applied');
        expect(applied.lastValidScriptsPatches).toHaveLength(1);
        expect(harness.saved).toHaveLength(1);
        expect(harness.saved[0]?.pushUndo).toBe(true);
        const savedGraph = harness.saved[0]!.graph;
        // The patch updated build_report.mjs but kept the untouched resolve_account.mjs.
        expect(findNode(savedGraph, 's1').skillRef?.variant?.scripts).toEqual({
          'resolve_account.mjs': 'export const resolve = () => "ok";',
          'build_report.mjs': 'export const rows = [{ link: "x" }];',
        });
        expect(findNode(savedGraph, 's2').label).toBe('生成表格 v2');
        const events = await harness.bus.replayAfterSeq(task.id, 0);
        expect(kinds(events)).toContain('applied');
        const appliedEvent = events.find((event) => event.kind === 'applied');
        expect(appliedEvent?.payload).toMatchObject({
          summary: '联动修改抓取脚本与下游步骤',
          singleUndo: true,
          undoLabel: 'AI 联动修改',
        });
        const payload = appliedEvent?.payload as { affectedNodeIds: string[] };
        expect(payload.affectedNodeIds).toEqual(expect.arrayContaining(['s1', 's2']));

        // One undo restores the whole linked batch (scripts + downstream step) atomically.
        const undone = await undoDraft(harness.deps, 2, 'g-1');
        const restoredS1 = findNode(undone.graph, 's1');
        const restoredS2 = findNode(undone.graph, 's2');
        expect(restoredS1.skillRef?.variant?.scripts).toEqual({
          'resolve_account.mjs': 'export const resolve = () => "ok";',
          'build_report.mjs': 'export const rows = [];',
        });
        expect(restoredS2.label).toBe('s2');
      } finally {
        await harness.close();
      }
    });
  }, 30_000);

  it('blocks after exactly 2 targeted script-gate repair rounds and writes nothing damaged', async () => {
    await withDb(async (db) => {
      let calls = 0;
      const harness = await makeHarness(db, {
        invokeFastNode: async () => {
          calls += 1;
          return {
            outputText: JSON.stringify({
              summary: '写坏脚本',
              mutations: [],
              scriptsPatches: [
                { nodeId: 's1', upsert: { 'build_report.mjs': 'const broken = ;' } },
              ],
            }),
            usage: emptyUsage,
          };
        },
      });
      try {
        const task = await createTask(harness, {
          syncDownstream: true,
          autoApply: true,
          instruction: '把报告脚本补上链接',
        });
        await runStepEditJob({ task, deps: harness.deps });
        const paused = await waitFor(harness.store, task.id, (t) => t.status === 'paused_repair');
        expect(calls).toBe(3); // initial + exactly two targeted repair rounds
        expect(paused.errorCode).toBe('script_gate_failed');
        expect(paused.instruction).toBe('把报告脚本补上链接');
        expect(paused.lastValidScriptsPatches).toBeNull();
        expect(harness.saved).toHaveLength(0);
        const events = await harness.bus.replayAfterSeq(task.id, 0);
        const pausedEvent = events.find((event) => event.kind === 'paused');
        expect(pausedEvent?.payload).toMatchObject({ reasonType: 'script_gate' });
        const payload = pausedEvent?.payload as {
          reason: string;
          gateSummary?: { failures: Array<{ gate: string; script?: string; message: string }> };
        };
        expect(payload.reason).toContain('脚本安检未通过');
        expect(payload.gateSummary?.failures.some((failure) => failure.gate === 'syntax')).toBe(true);
      } finally {
        await harness.close();
      }
    });
  }, 30_000);

  it('degrades a CAS conflict into a recoverable paused task without writing or overwriting input', async () => {
    await withDb(async (db) => {
      const harness = await makeHarness(
        db,
        {
          invokeFastNode: async () =>
            ({
              outputText: JSON.stringify({
                summary: '联动',
                mutations: [{ kind: 'updateStep', nodeId: 's2', patch: { label: 'v2' } }],
                scriptsPatches: [{ nodeId: 's1', upsert: { 'build_report.mjs': 'export const rows = [];' } }],
              }),
              usage: emptyUsage,
            }),
        },
        { initialRevision: 2 },
      );
      try {
        // Task computed against revision 1, but the canvas already moved to 2.
        const task = await createTask(harness, {
          syncDownstream: true,
          autoApply: true,
          baseRevision: 1,
          instruction: '原始指令：联动修改',
        });
        await runStepEditJob({ task, deps: harness.deps });
        const paused = await waitFor(harness.store, task.id, (t) => t.status === 'paused_repair');
        expect(paused.errorCode).toBe('revision_conflict');
        expect(paused.instruction).toBe('原始指令：联动修改');
        // The task now points at the current canvas, so a later continue regenerates safely.
        expect(paused.baseRevision).toBe(2);
        expect(harness.saved).toHaveLength(0);
        const events = await harness.bus.replayAfterSeq(task.id, 0);
        const pausedEvent = events.find((event) => event.kind === 'paused');
        expect(pausedEvent?.payload).toMatchObject({ reasonType: 'revision_conflict' });
        expect(String((pausedEvent?.payload as { reason?: string }).reason)).toContain('版本冲突');
      } finally {
        await harness.close();
      }
    });
  }, 30_000);

  it('does not fabricate a script for a step that had none', async () => {
    await withDb(async (db) => {
      const harness = await makeHarness(db, {
        invokeFastNode: async () =>
          ({
            outputText: JSON.stringify({
              summary: '给无脚本步骤造脚本',
              mutations: [],
              scriptsPatches: [
                { nodeId: 's3', upsert: { 'new.mjs': 'export const x = 1;' } },
              ],
            }),
            usage: emptyUsage,
          }),
      });
      try {
        const task = await createTask(harness, { syncDownstream: true, autoApply: false });
        await runStepEditJob({ task, deps: harness.deps });
        const ready = await waitFor(harness.store, task.id, (t) => t.status === 'ready');
        expect(ready.lastValidScriptsPatches).toBeNull();
        expect(ready.lastValidDraft).toEqual([]);
        expect(findNode(linkageGraph(), 's3').skillRef).toBeUndefined();
        const events = await harness.bus.replayAfterSeq(task.id, 0);
        const draftReady = events.find((event) => event.kind === 'draft_ready');
        expect((draftReady?.payload as { scriptsPatches?: unknown }).scriptsPatches).toBeUndefined();
      } finally {
        await harness.close();
      }
    });
  }, 30_000);
  it('does not wipe existing companion scripts on updateStep.patch.variant without scripts (P0-1)', async () => {
    await withDb(async (db) => {
      const harness = await makeHarness(db, {
        invokeFastNode: async () =>
          ({
            outputText: JSON.stringify({
              summary: '只改抓取步骤正文，不动脚本',
              mutations: [
                {
                  kind: 'updateStep',
                  nodeId: 's1',
                  patch: {
                    variant: {
                      baseSkillId: 'scraper',
                      baseSkillVersion: '1.0.0',
                      variantId: 's1-variant',
                      skillMarkdown: '# 抓取 v2',
                      inputs: [md('in')],
                      outputs: [json('out', { title: 'string' })],
                    },
                  },
                },
              ],
            }),
            usage: emptyUsage,
          }),
      });
      try {
        const task = await createTask(harness, { syncDownstream: true, autoApply: true });
        await runStepEditJob({ task, deps: harness.deps });
        await waitFor(harness.store, task.id, (t) => t.status === 'applied');
        expect(harness.saved).toHaveLength(1);
        expect(findNode(harness.saved[0]!.graph, 's1').skillRef?.variant?.scripts).toEqual({
          'resolve_account.mjs': 'export const resolve = () => "ok";',
          'build_report.mjs': 'export const rows = [];',
        });
      } finally {
        await harness.close();
      }
    });
  }, 30_000);

  it('keeps new updateStep outputs when a script patch synthesizes the variant fork (P0-2)', async () => {
    await withDb(async (db) => {
      const newOutputs = [
        {
          ...json('out', { title: 'string', 'videos[].link': 'string' }),
        },
      ];
      const harness = await makeHarness(db, {
        invokeFastNode: async () =>
          ({
            outputText: JSON.stringify({
              summary: '新增视频链接字段并更新报告脚本',
              mutations: [{ kind: 'updateStep', nodeId: 's1', patch: { outputs: newOutputs } }],
              scriptsPatches: [{ nodeId: 's1', upsert: { 'build_report.mjs': 'export const rows = [{ link: "x" }];' } }],
            }),
            usage: emptyUsage,
          }),
      });
      try {
        const task = await createTask(harness, { syncDownstream: true, autoApply: true });
        await runStepEditJob({ task, deps: harness.deps });
        await waitFor(harness.store, task.id, (t) => t.status === 'applied');
        const saved = findNode(harness.saved[0]!.graph, 's1');
        expect(saved.outputs[0]?.dataType.requiredFields).toMatchObject({
          title: 'string',
          'videos[].link': 'string',
        });
        expect(saved.skillRef?.variant?.outputs[0]?.dataType.requiredFields).toMatchObject({
          'videos[].link': 'string',
        });
      } finally {
        await harness.close();
      }
    });
  }, 30_000);

  it('repairs a Gate-2 sensitive script and then applies the clean script (P2-6)', async () => {
    await withDb(async (db) => {
      let calls = 0;
      const harness = await makeHarness(db, {
        invokeFastNode: async () => {
          calls += 1;
          const source =
            calls === 1
              ? "const header = 'Bearer ABCDEFGHIJKLMNOPQRSTUVWX012345';"
              : 'export const rows = [{ link: "x" }];';
          return {
            outputText: JSON.stringify({
              summary: '更新报告脚本',
              mutations: [],
              scriptsPatches: [{ nodeId: 's1', upsert: { 'build_report.mjs': source } }],
            }),
            usage: emptyUsage,
          };
        },
      });
      try {
        const task = await createTask(harness, { syncDownstream: true, autoApply: true });
        await runStepEditJob({ task, deps: harness.deps });
        const applied = await waitFor(harness.store, task.id, (t) => t.status === 'applied');
        expect(calls).toBe(2);
        expect(applied.status).toBe('applied');
        expect(findNode(harness.saved[0]!.graph, 's1').skillRef?.variant?.scripts?.['build_report.mjs']).toBe(
          'export const rows = [{ link: "x" }];',
        );
      } finally {
        await harness.close();
      }
    });
  }, 30_000);

  it('settles applied (not stopped) when /stop races the auto-apply save (P1-1)', async () => {
    await withDb(async (db) => {
      const harness = await makeHarness(db, {
        invokeFastNode: async () =>
          ({
            outputText: JSON.stringify({
              summary: '联动',
              mutations: [{ kind: 'updateStep', nodeId: 's2', patch: { label: 'v2' } }],
              scriptsPatches: [{ nodeId: 's1', upsert: { 'build_report.mjs': 'export const rows = [];' } }],
            }),
            usage: emptyUsage,
          }),
      });
      try {
        const task = await createTask(harness, { syncDownstream: true, autoApply: true });
        harness.hooks.beforeSave = async () => {
          // Emulate POST /stop landing while mutateDraft's save is in flight.
          await harness.store.updateStatusIf(task.id, 'stopping', ['running']);
          await harness.store.requestStop(task.id);
        };
        await runStepEditJob({ task, deps: harness.deps });
        const after = await waitFor(harness.store, task.id, (t) =>
          t.status === 'applied' || t.status === 'stopped',
        );
        expect(after.status).toBe('applied');
        const events = await harness.bus.replayAfterSeq(task.id, 0);
        expect(kinds(events)).toContain('applied');
        expect(kinds(events)).not.toContain('stopped');
      } finally {
        await harness.close();
      }
    });
  }, 30_000);
  it('keeps a same-node scriptsPatch upsert/delete when updateStep.patch.variant also omits scripts (R3-P1-1)', async () => {
    await withDb(async (db) => {
      const harness = await makeHarness(db, {
        invokeFastNode: async () =>
          ({
            outputText: JSON.stringify({
              summary: '改正文并替换报告脚本、删除旧脚本',
              mutations: [
                {
                  kind: 'updateStep',
                  nodeId: 's1',
                  patch: {
                    variant: {
                      baseSkillId: 'scraper',
                      baseSkillVersion: '1.0.0',
                      variantId: 's1-variant',
                      skillMarkdown: '# 抓取 v3',
                      inputs: [md('in')],
                      outputs: [json('out', { title: 'string' })],
                    },
                  },
                },
              ],
              scriptsPatches: [
                { nodeId: 's1', upsert: { 'build_report.mjs': 'export const rows = [{ link: "new" }];' }, delete: ['resolve_account.mjs'] },
              ],
            }),
            usage: emptyUsage,
          }),
      });
      try {
        const task = await createTask(harness, { syncDownstream: true, autoApply: true });
        await runStepEditJob({ task, deps: harness.deps });
        const applied = await waitFor(harness.store, task.id, (t) => t.status === 'applied');
        expect(findNode(harness.saved[0]!.graph, 's1').skillRef?.variant?.scripts).toEqual({
          'build_report.mjs': 'export const rows = [{ link: "new" }];',
        });
        // No synthetic “write back all old scripts” upsert may leak into the applied payload.
        expect(applied.lastValidScriptsPatches).toEqual([
          { nodeId: 's1', upsert: { 'build_report.mjs': 'export const rows = [{ link: "new" }];' }, delete: ['resolve_account.mjs'] },
        ]);
        const events = await harness.bus.replayAfterSeq(task.id, 0);
        const appliedEvent = events.find((event) => event.kind === 'applied');
        expect((appliedEvent?.payload as { scriptsPatches?: unknown }).scriptsPatches).toEqual([
          { nodeId: 's1', upsert: { 'build_report.mjs': 'export const rows = [{ link: "new" }];' }, delete: ['resolve_account.mjs'] },
        ]);
      } finally {
        await harness.close();
      }
    });
  }, 30_000);
});
