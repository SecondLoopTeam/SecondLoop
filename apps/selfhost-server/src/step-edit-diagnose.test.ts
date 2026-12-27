import { describe, expect, it, vi } from 'vitest';

// The runner drives asynchronous background jobs; give each case room to settle.
vi.setConfig({ testTimeout: 30000 });
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';
import type {
  BlackboardSnapshot,
  CanvasStreamEvent,
  GraphIR,
  InteractionCardV1,
  StepEditTask,
  StepNode,
} from '@secondloop/core';
import { INTERACTION_CARD_VERSION, validateInteractionCard } from '@secondloop/core';
import {
  clearRunSecrets,
  createSelfhostStepEditEventBus,
  createSelfhostStepEditTaskStore,
  registerRunSecret,
  type SelfhostStepEditEventBus,
  type SelfhostStepEditTaskStore,
  type SkillSelfTestRunner,
} from '@secondloop/adapters-selfhost';
import {
  claimInteractionCardForSubmit,
  createPendingInteractionCard,
  findLiveInteractionCardForConversation,
  getInteractionCard,
  skipInteractionCard,
} from '@secondloop/db';
import { createInteractionCardStore, type Dependencies } from './deps.js';
import { runStepEditJob } from './step-edit-runner.js';
import { FAILURE_DIAGNOSIS_INSTRUCTION } from './step-diagnosis.js';
import { applySkillFix, respondStepEditInteraction } from './step-fix-apply.js';
import { createStepEditRoutes } from './step-edit-routes.js';
import { insertSkillEvolutionProposal, latestAppliedSkillEvolutionProposal } from './skill-evolve-guard.js';
import { listSkillVersionsWithStats } from './skill-version-state.js';
import { restoreSkillEvolution } from './workbench-routes.js';

/**
 * Issue #95 WP2 Seam S6 (part 2): the failure-diagnosis chain, the atomic skill-fix apply, and the
 * step-edit respond seam — driven end to end against a genuinely migrated throwaway database with
 * a scripted gateway / Gate-3 runner / durable-runner spy (no real model or container).
 */

type SqlClient = ReturnType<typeof postgres>;
type Db = ReturnType<typeof drizzle>;

function testDatabaseUrl(): string {
  return (
    process.env.SECONDLOOP_TEST_DATABASE_URL ??
    'postgres://secondloop:secondloop@127.0.0.1:55432/secondloop'
  );
}

async function withMigratedDb<T>(run: (db: any, sql: SqlClient) => Promise<T>): Promise<T> {
  const adminUrl = new URL(testDatabaseUrl());
  const dbName = `sl_wp2_apply_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  const admin = postgres(adminUrl.toString(), { max: 1 });
  const target = new URL(adminUrl.toString());
  target.pathname = `/${dbName}`;
  const sql = postgres(target.toString(), { max: 1 });
  const db = drizzle(sql);
  try {
    await admin.unsafe(`CREATE DATABASE "${dbName}"`);
    await migrate(db, {
      migrationsFolder: fileURLToPath(new URL('../../../packages/db/migrations', import.meta.url)),
    });
    return await run(db, sql);
  } finally {
    await sql.end({ timeout: 5 }).catch(() => undefined);
    await admin.unsafe(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`).catch(() => undefined);
    await admin.end({ timeout: 5 }).catch(() => undefined);
  }
}

const EMPTY_BB: BlackboardSnapshot = { version: 1, contentHash: 'h', entries: {}, assetUris: {} };

// A temp skills palette so the provenance gate sees the `demo-fixer` skill the fixture forks.
const SKILLS_ROOT = mkdtempSync(join(tmpdir(), 'sl-wp2-skills-'));
mkdirSync(join(SKILLS_ROOT, 'demo-fixer'), { recursive: true });
writeFileSync(
  join(SKILLS_ROOT, 'demo-fixer', 'SKILL.md'),
  '---\nname: demo-fixer\ndescription: demo skill\nrole: business\n---\n# Demo\nExtract likes.\n',
);
const RUN_ID = 'run-failed-1';
const NODE_ID = 'fix-step';
const SKILL_V1 = '---\nname: demo-fixer\ndescription: demo\nversion: 1\n---\n# Demo\nExtract likes.\n';
const SKILL_V2 = '---\nname: demo-fixer\ndescription: demo\nversion: 1\n---\n# Demo\nExtract likes and shares.\n';
const SKILL_BAD = '---\nname: demo-fixer\ndescription: demo\n  bad: indented\n---\n# Demo\n';

function skillStep(overrides: Partial<{ skillMarkdown: string; scripts: Record<string, string> }> = {}): StepNode {
  return {
    id: NODE_ID,
    nodeType: 'step',
    label: '提取点赞',
    kind: 'skill',
    executionTier: 'agentic',
    skillRef: {
      skillId: 'demo-fixer',
      skillVersion: '1',
      variant: {
        baseSkillId: 'demo-fixer',
        baseSkillVersion: '1',
        variantId: 'fix-step-variant',
        skillMarkdown: overrides.skillMarkdown ?? SKILL_V1,
        scripts: overrides.scripts ?? { 'run.mjs': 'export function run(){ return {}; }\n' },
        inputs: [{ slot: 'brief', label: 'Brief', required: true, dataType: { media: 'markdown', cardinality: 'single' } }],
        outputs: [{ slot: 'result', label: 'Result', required: true, dataType: { media: 'json', cardinality: 'single' } }],
      },
    },
    inputs: [{ slot: 'brief', label: 'Brief', required: true, dataType: { media: 'markdown', cardinality: 'single' } }],
    outputs: [{ slot: 'result', label: 'Result', required: true, dataType: { media: 'json', cardinality: 'single' } }],
    config: {},
  };
}

function fixtureGraph(node: StepNode = skillStep()): GraphIR {
  return {
    graphId: 'g-1',
    version: 1,
    blackboardSchemaVersion: 1,
    nodes: [
      { id: 'brief', nodeType: 'artifact', label: '简报', dataType: { media: 'markdown', cardinality: 'single' } },
      node,
      { id: 'out', nodeType: 'artifact', label: '结果', dataType: { media: 'json', cardinality: 'single' } },
    ],
    edges: [
      { id: 'e1', source: 'brief', target: NODE_ID, direction: 'artifact_to_step', slot: 'brief', kind: 'data' },
      { id: 'e2', source: NODE_ID, target: 'out', direction: 'step_to_artifact', slot: 'result', kind: 'data' },
    ],
  };
}

/** A mutable in-memory workbench store mirroring the CAS semantics `mutateDraft` relies on. */
function makeWorkbench(graph: GraphIR) {
  let current = {
    graph,
    blackboard: EMPTY_BB,
    positions: {} as Record<string, { x: number; y: number }>,
    revision: 1,
  };
  const saves: Array<{ graph: GraphIR; revision: number }> = [];
  return {
    get revision() {
      return current.revision;
    },
    get graph() {
      return current.graph;
    },
    saves,
    async load() {
      return current;
    },
    async save(params: { baseRevision: number; graph: GraphIR; blackboard: BlackboardSnapshot }) {
      if (params.baseRevision !== current.revision) return { ok: false as const, revision: current.revision };
      current = { ...current, graph: params.graph, blackboard: params.blackboard, revision: current.revision + 1 };
      saves.push({ graph: params.graph, revision: current.revision });
      return { ok: true as const, revision: current.revision, canUndo: true, canRedo: false };
    },
    async canUndo() {
      return saves.length > 0;
    },
    async canRedo() {
      return false;
    },
    async undo() {
      return { ok: false as const, revision: current.revision, canUndo: false, canRedo: false };
    },
  };
}

const emptyUsage = { promptTokens: 0, completionTokens: 0, sandboxSeconds: 0, modelCalls: 1 };

/** A gateway that answers triage prompts from one queue and repair prompts from another. */
function makeGateway(opts: { triage?: string[]; agent?: string[] }) {
  const triage = [...(opts.triage ?? [])];
  const agent = [...(opts.agent ?? [])];
  return {
    invokeFastNode: async (params: { messages: Array<{ content?: unknown }> }) => {
      const content = String(params.messages[0]?.content ?? '');
      const outputText = content.includes('分诊专家')
        ? (triage.shift() ?? 'not json')
        : (agent.shift() ?? JSON.stringify({ summary: '无改动', mutations: [] }));
      return { outputText, usage: emptyUsage, finishReason: 'stop' };
    },
  };
}

const okRunner: SkillSelfTestRunner = {
  async run(request) {
    return {
      ok: true,
      exitCode: 0,
      timedOut: false,
      durationMs: 1,
      stdout: '',
      stderr: '',
      checks: Object.keys(request.scripts).map((script) => ({ script, phase: 'smoke' as const, ok: true, exitCode: 0 })),
    };
  },
};

const failingRunner: SkillSelfTestRunner = {
  async run() {
    return {
      ok: false,
      exitCode: 1,
      timedOut: false,
      durationMs: 1,
      stdout: '',
      stderr: 'smoke failed',
      checks: [{ script: 'run.mjs', phase: 'smoke' as const, ok: false, exitCode: 1, message: '脚本 smoke 未通过' }],
    };
  },
};

interface Harness {
  deps: Dependencies;
  store: SelfhostStepEditTaskStore;
  bus: SelfhostStepEditEventBus;
  workbench: ReturnType<typeof makeWorkbench>;
  triggerRun: ReturnType<typeof vi.fn>;
}

function makeDeps(args: {
  db: Db;
  graph: GraphIR;
  gateway: ReturnType<typeof makeGateway>;
  events?: CanvasStreamEvent[];
  triggerRun?: ReturnType<typeof vi.fn>;
}): Harness {
  const store = createSelfhostStepEditTaskStore({ db: args.db as never });
  const bus = createSelfhostStepEditEventBus({ db: args.db as never });
  const workbench = makeWorkbench(args.graph);
  const triggerRun = args.triggerRun ?? vi.fn(async () => {});
  const deps = {
    config: {
      workspaceId: 'ws-1',
      actorId: 'operator',
      signingSecret: 'secret',
      skillsRoot: SKILLS_ROOT,
      llm: { baseUrl: '', apiKey: '', defaultModel: '' },
      imageModel: '',
    },
    db: args.db,
    workbench,
    stepEditTasks: store,
    stepEditEvents: bus,
    interactionCards: createInteractionCardStore(args.db as never),
    llmGateway: args.gateway,
    eventBus: { replayAfterSeq: async () => args.events ?? [] },
    durableRunner: { runner: { triggerRun } },
    auth: { verifyRequest: async () => ({ actorId: 'operator' }) },
  } as unknown as Dependencies;
  return { deps, store, bus, workbench, triggerRun };
}

async function insertRun(sql: SqlClient, runId: string, graph: GraphIR): Promise<void> {
  await sql`
    insert into runs (id, workspace_id, graph_id, graph_version, graph_snapshot, blackboard_snapshot, status)
    values (${runId}, 'ws-1', 'g-1', 1, ${JSON.stringify(graph)}::jsonb, ${JSON.stringify(EMPTY_BB)}::jsonb, 'failed')
  `;
}

function nodeFailed(error: string, attempt = 1): CanvasStreamEvent {
  return {
    runId: RUN_ID,
    nodeId: NODE_ID,
    attempt,
    seq: 1,
    ts: 1,
    kind: 'node_failed',
    payload: { error },
  } as CanvasStreamEvent;
}

async function claimCard(db: any, cardId: string) {
  const claimed = await claimInteractionCardForSubmit(db, cardId, Date.now());
  if (claimed === null) throw new Error('claim failed');
  return claimed;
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
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for task (${task?.status})`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function createDiagnosisTask(
  store: SelfhostStepEditTaskStore,
  baseRevision: number,
): Promise<StepEditTask> {
  return store.create({
    workspaceId: 'ws-1',
    graphId: 'g-1',
    nodeId: NODE_ID,
    instruction: FAILURE_DIAGNOSIS_INSTRUCTION,
    baseRevision,
    triggerKind: 'failure_diagnosis',
    sourceRunId: RUN_ID,
    sourceAttempt: 1,
  });
}

async function createReadyTask(
  store: SelfhostStepEditTaskStore,
  baseRevision: number,
  mutations: unknown[],
): Promise<StepEditTask> {
  const task = await createDiagnosisTask(store, baseRevision);
  await store.updateStatus(task.id, 'ready', {
    lastValidDraft: mutations as never,
    prevDraftSummary: { round: 1, summary: '修复提取字段规则', instruction: FAILURE_DIAGNOSIS_INSTRUCTION },
  });
  const reloaded = await store.load(task.id);
  if (reloaded === null) throw new Error('task vanished');
  return reloaded;
}

function singleChoiceCard(): InteractionCardV1 {
  return {
    version: INTERACTION_CARD_VERSION,
    kind: 'single_choice',
    title: '选择修复方向',
    description: '存在多个修复方向',
    options: [
      { id: 'dir-0', label: '改字段规则', description: '修订选择器' },
      { id: 'dir-1', label: '翻页兜底', description: '加入翻页' },
    ],
    allowOther: true,
  };
}

function diffCard(nodeId: string): InteractionCardV1 {
  const card: InteractionCardV1 = {
    version: INTERACTION_CARD_VERSION,
    kind: 'skill_diff_confirm',
    title: '技能改动确认',
    nodeId,
    stepLabel: '提取点赞',
    reason: '修复提取字段规则',
    diff: { files: [{ path: 'SKILL.md', change: 'modified', beforeExcerpt: 'old', afterExcerpt: 'new' }] },
    actions: ['apply_and_rerun', 'apply_only', 'discuss', 'skip'],
    defaultAction: 'apply_and_rerun',
  };
  const validation = validateInteractionCard(card);
  if (!validation.ok) throw new Error('bad diff card fixture');
  return validation.card;
}

const FORK_V2 = { kind: 'forkSkillVariant', nodeId: NODE_ID, skillMarkdown: SKILL_V2 } as const;

/** A skill step whose output port (and its variant port) declares a `requiredFields` key. */
function fieldedSkillStep(): StepNode {
  const base = skillStep();
  const outputs = [
    {
      slot: 'result',
      label: 'Result',
      required: true,
      dataType: { media: 'json', cardinality: 'single', requiredFields: { likes: 'number' } },
    },
  ] as StepNode['outputs'];
  const variant = base.skillRef?.variant;
  if (variant === undefined) throw new Error('fixture variant missing');
  return { ...base, outputs, skillRef: { ...base.skillRef!, variant: { ...variant, outputs } } };
}

/** An `updateStep` that drops the `requiredFields` from the node's output port (P1-1 fixture). */
const DROP_REQUIRED_FIELDS = {
  kind: 'updateStep',
  nodeId: NODE_ID,
  patch: {
    outputs: [{ slot: 'result', label: 'Result', required: true, dataType: { media: 'json', cardinality: 'single' } }],
  },
} as const;

describe('failure-diagnosis runner (Phase A)', () => {
  it('parks at awaiting_input with a single_choice card when triage finds 2+ directions', async () => {
    await withMigratedDb(async (db, sql) => {
      const graph = fixtureGraph();
      await insertRun(sql, RUN_ID, graph);
      const gateway = makeGateway({
        triage: [
          JSON.stringify({
            failureClass: 'skill',
            rootCause: '提取规则过时',
            summary: '需在改规则与翻页兜底间选择',
            directions: [
              { id: 'a', label: '改字段规则', description: '修订选择器', recommended: true, instruction: '修订选择器' },
              { id: 'b', label: '翻页兜底', instruction: '加入翻页' },
            ],
          }),
        ],
      });
      const { deps, store, bus } = makeDeps({ db, graph, gateway, events: [nodeFailed('Unexpected indentation in frontmatter')] });
      const task = await createDiagnosisTask(store, 1);
      await runStepEditJob({ task, deps });

      const parked = await waitFor(store, task.id, (t) => t.status === 'awaiting_input');
      expect(parked.diagnosisPlan?.directions).toHaveLength(2);
      const card = await findLiveInteractionCardForConversation(db, 'ws-1', 'g-1', 'step_edit', task.id, NODE_ID);
      expect(card?.kind).toBe('single_choice');
      const events = await bus.replayAfterSeq(task.id, 0);
      expect(events.some((event) => event.kind === 'interaction_requested')).toBe(true);
    });
  });

  it('goes straight to ready + a skill_diff_confirm card when triage finds a single direction', async () => {
    await withMigratedDb(async (db, sql) => {
      const graph = fixtureGraph();
      await insertRun(sql, RUN_ID, graph);
      const gateway = makeGateway({
        triage: [
          JSON.stringify({
            failureClass: 'skill',
            rootCause: '提取规则过时',
            summary: '直接修订提取规则',
            directions: [{ id: 'a', label: '修订选择器', instruction: '修订选择器' }],
          }),
        ],
        agent: [JSON.stringify({ summary: '修复提取规则', mutations: [FORK_V2] })],
      });
      const { deps, store, bus } = makeDeps({ db, graph, gateway, events: [nodeFailed('selector not found')] });
      const task = await createDiagnosisTask(store, 1);
      await runStepEditJob({ task, deps });

      const ready = await waitFor(store, task.id, (t) => t.status === 'ready', 12000);
      expect(ready.lastValidDraft).not.toBeNull();
      const card = await findLiveInteractionCardForConversation(db, 'ws-1', 'g-1', 'step_edit', task.id, NODE_ID);
      expect(card?.kind).toBe('skill_diff_confirm');
      expect(card?.payload.kind === 'skill_diff_confirm' && card.payload.nodeId).toBe(NODE_ID);
    });
  });

  it('degrades to the fixed instruction after one non-JSON retry and still reaches ready', async () => {
    await withMigratedDb(async (db, sql) => {
      const graph = fixtureGraph();
      await insertRun(sql, RUN_ID, graph);
      const gateway = makeGateway({
        triage: ['nonsense', 'still nonsense'],
        agent: [JSON.stringify({ summary: '修复', mutations: [FORK_V2] })],
      });
      const { deps, store } = makeDeps({ db, graph, gateway, events: [nodeFailed('script failed: selector missing')] });
      const task = await createDiagnosisTask(store, 1);
      await runStepEditJob({ task, deps });
      const ready = await waitFor(store, task.id, (t) => t.status === 'ready', 12000);
      expect(ready.status).toBe('ready');
    });
  });

  it('fails as external (no card, no Phase C) when the failure is a platform fault', async () => {
    await withMigratedDb(async (db, sql) => {
      const graph = fixtureGraph();
      await insertRun(sql, RUN_ID, graph);
      const gateway = makeGateway({ triage: [JSON.stringify({ failureClass: 'external', rootCause: 'network', summary: '网络故障', directions: [] })] });
      const { deps, store } = makeDeps({ db, graph, gateway, events: [nodeFailed('connect ECONNREFUSED network unreachable')] });
      const task = await createDiagnosisTask(store, 1);
      await runStepEditJob({ task, deps });
      const failed = await waitFor(store, task.id, (t) => t.status === 'failed');
      expect(failed.errorCode).toBe('external_failure');
      const card = await findLiveInteractionCardForConversation(db, 'ws-1', 'g-1', 'step_edit', task.id, NODE_ID);
      expect(card).toBeNull();
    });
  });
});

describe('applySkillFix', () => {
  it('applies once (one revision) + records an applied proposal + is restorable', async () => {
    await withMigratedDb(async (db, sql) => {
      const graph = fixtureGraph();
      await insertRun(sql, RUN_ID, graph);
      const { deps, store, workbench } = makeDeps({ db, graph, gateway: makeGateway({}) });
      const task = await createReadyTask(store, 1, [FORK_V2]);

      const result = await applySkillFix(deps, {
        workspaceId: 'ws-1',
        graphId: 'g-1',
        nodeId: NODE_ID,
        taskId: task.id,
        cardId: 'card-x',
        action: 'apply_only',
        sourceRunId: RUN_ID,
        selfTestRunner: okRunner,
      });
      expect(result.revision).toBe(2);
      expect(result.proposalId).toBeTruthy();
      expect(workbench.saves).toHaveLength(1);
      // Issue #147 P1-4: the #146 apply-linkage summary must be passed through verbatim.
      expect(result.applySummary?.newActiveVersionId).toBeTruthy();
      expect(result.applySummary?.expiredProposalIds).toEqual([]);
      expect(result.applySummary?.cancelledTrialIds).toEqual([]);

      const proposal = await latestAppliedSkillEvolutionProposal(deps, 'ws-1', 'g-1', NODE_ID);
      expect(proposal?.status).toBe('applied');
      expect((proposal?.previousVariant as { skillMarkdown: string }).skillMarkdown).toBe(SKILL_V1);
      expect((proposal?.proposedVariant as { skillMarkdown: string }).skillMarkdown).toBe(SKILL_V2);

      const restored = await restoreSkillEvolution(deps, { graphId: 'g-1', nodeId: NODE_ID, baseRevision: 2 });
      expect(restored.revision).toBe(3);
      const node = workbench.graph.nodes.find((candidate) => candidate.id === NODE_ID) as StepNode;
      expect(node.skillRef?.variant?.skillMarkdown).toBe(SKILL_V1);
    });
  });

  it('passes through applySummary.expiredProposalIds when the fix expires a stale auto suggestion', async () => {
    await withMigratedDb(async (db, sql) => {
      const graph = fixtureGraph();
      await insertRun(sql, RUN_ID, graph);
      const { deps, store } = makeDeps({ db, graph, gateway: makeGateway({}) });
      const task = await createReadyTask(store, 1, [FORK_V2]);
      // Stage a live auto_evolution pending suggestion that the step_fix apply must supersede.
      const stale = await insertSkillEvolutionProposal(deps, {
        workspaceId: 'ws-1',
        graphId: 'g-1',
        nodeId: NODE_ID,
        baseRevision: 1,
        preChangeRevision: 1,
        previousVariant: { skillMarkdown: SKILL_V1, scripts: {} },
        proposedVariant: { skillMarkdown: SKILL_V2, scripts: {} },
        summary: '自动优化建议',
        status: 'pending',
        origin: 'auto_evolution',
      });

      const result = await applySkillFix(deps, {
        workspaceId: 'ws-1',
        graphId: 'g-1',
        nodeId: NODE_ID,
        taskId: task.id,
        cardId: 'card-x',
        action: 'apply_only',
        sourceRunId: RUN_ID,
        selfTestRunner: okRunner,
      });
      expect(result.applySummary?.newActiveVersionId).toBeTruthy();
      expect(result.applySummary?.expiredProposalIds).toContain(stale.id);
    });
  });

  it('rejects a stale draft (revision CAS) without writing', async () => {
    await withMigratedDb(async (db, sql) => {
      const graph = fixtureGraph();
      await insertRun(sql, RUN_ID, graph);
      const { deps, store, workbench } = makeDeps({ db, graph, gateway: makeGateway({}) });
      const task = await createReadyTask(store, 1, [FORK_V2]);
      await store.updateStatus(task.id, 'ready', { baseRevision: 99 });

      await expect(
        applySkillFix(deps, {
          workspaceId: 'ws-1',
          graphId: 'g-1',
          nodeId: NODE_ID,
          taskId: task.id,
          cardId: 'card-x',
          action: 'apply_only',
          sourceRunId: RUN_ID,
          selfTestRunner: okRunner,
        }),
      ).rejects.toMatchObject({ httpStatus: 409 });
      expect(workbench.saves).toHaveLength(0);
    });
  });

  it('blocks on a bad-frontmatter Gate1 and writes nothing', async () => {
    await withMigratedDb(async (db, sql) => {
      const graph = fixtureGraph();
      await insertRun(sql, RUN_ID, graph);
      const { deps, store, workbench } = makeDeps({ db, graph, gateway: makeGateway({}) });
      const task = await createReadyTask(store, 1, [{ kind: 'forkSkillVariant', nodeId: NODE_ID, skillMarkdown: SKILL_BAD }]);
      await expect(
        applySkillFix(deps, {
          workspaceId: 'ws-1', graphId: 'g-1', nodeId: NODE_ID, taskId: task.id, cardId: 'c', action: 'apply_only', sourceRunId: RUN_ID, selfTestRunner: okRunner,
        }),
      ).rejects.toMatchObject({ httpStatus: 422, code: 'gate_failed' });
      expect(workbench.saves).toHaveLength(0);
    });
  });

  it('blocks on a Gate2 sensitive literal', async () => {
    await withMigratedDb(async (db, sql) => {
      const graph = fixtureGraph();
      await insertRun(sql, RUN_ID, graph);
      const { deps, store, workbench } = makeDeps({ db, graph, gateway: makeGateway({}) });
      const secret = 'sk-' + 'abcdefghijklmnopqrstuvwx';
      const task = await createReadyTask(store, 1, [
        { kind: 'forkSkillVariant', nodeId: NODE_ID, skillMarkdown: SKILL_V2, scripts: { 'run.mjs': `const token = '${secret}';` } },
      ]);
      await expect(
        applySkillFix(deps, {
          workspaceId: 'ws-1', graphId: 'g-1', nodeId: NODE_ID, taskId: task.id, cardId: 'c', action: 'apply_only', sourceRunId: RUN_ID, selfTestRunner: okRunner,
        }),
      ).rejects.toMatchObject({ httpStatus: 422, code: 'gate_failed' });
      expect(workbench.saves).toHaveLength(0);
    });
  });

  it('blocks on a Gate3 self-test failure', async () => {
    await withMigratedDb(async (db, sql) => {
      const graph = fixtureGraph();
      await insertRun(sql, RUN_ID, graph);
      const { deps, store, workbench } = makeDeps({ db, graph, gateway: makeGateway({}) });
      const task = await createReadyTask(store, 1, [FORK_V2]);
      await expect(
        applySkillFix(deps, {
          workspaceId: 'ws-1', graphId: 'g-1', nodeId: NODE_ID, taskId: task.id, cardId: 'c', action: 'apply_only', sourceRunId: RUN_ID, selfTestRunner: failingRunner,
        }),
      ).rejects.toMatchObject({ httpStatus: 422, code: 'gate_failed' });
      expect(workbench.saves).toHaveLength(0);
    });
  });

  it('apply_only never triggers a rerun', async () => {
    await withMigratedDb(async (db, sql) => {
      const graph = fixtureGraph();
      await insertRun(sql, RUN_ID, graph);
      const { deps, store, triggerRun } = makeDeps({ db, graph, gateway: makeGateway({}) });
      const task = await createReadyTask(store, 1, [FORK_V2]);
      const result = await applySkillFix(deps, {
        workspaceId: 'ws-1', graphId: 'g-1', nodeId: NODE_ID, taskId: task.id, cardId: 'c', action: 'apply_only', sourceRunId: RUN_ID, selfTestRunner: okRunner,
      });
      expect(result.runId).toBeUndefined();
      expect(triggerRun).not.toHaveBeenCalled();
    });
  });

  it('apply_and_rerun pre-validates the rerun graph and triggers exactly the single-step params', async () => {
    await withMigratedDb(async (db, sql) => {
      const graph = fixtureGraph();
      await insertRun(sql, RUN_ID, graph);
      const { deps, store, triggerRun } = makeDeps({ db, graph, gateway: makeGateway({}) });
      const task = await createReadyTask(store, 1, [FORK_V2]);
      const result = await applySkillFix(deps, {
        workspaceId: 'ws-1', graphId: 'g-1', nodeId: NODE_ID, taskId: task.id, cardId: 'c', action: 'apply_and_rerun', sourceRunId: RUN_ID, selfTestRunner: okRunner,
      });
      expect(result.runId).toBeTruthy();
      expect(triggerRun).toHaveBeenCalledTimes(1);
      expect(triggerRun.mock.calls[0]?.[0]).toMatchObject({
        startNodeIds: [NODE_ID],
        scope: 'single',
        baseRunId: RUN_ID,
        forceExecuteNodeIds: [NODE_ID],
      });
    });
  });

  it('keeps the applied draft and returns rerunError when triggerRun throws', async () => {
    await withMigratedDb(async (db, sql) => {
      const graph = fixtureGraph();
      await insertRun(sql, RUN_ID, graph);
      const triggerRun = vi.fn(async () => {
        throw new Error('inngest down');
      });
      const { deps, store, workbench } = makeDeps({ db, graph, gateway: makeGateway({}), triggerRun });
      const task = await createReadyTask(store, 1, [FORK_V2]);
      const result = await applySkillFix(deps, {
        workspaceId: 'ws-1', graphId: 'g-1', nodeId: NODE_ID, taskId: task.id, cardId: 'c', action: 'apply_and_rerun', sourceRunId: RUN_ID, selfTestRunner: okRunner,
      });
      expect(result.revision).toBe(2);
      expect(result.proposalId).toBeTruthy();
      expect(result.rerunError?.message).toContain('重跑');
      expect(workbench.saves).toHaveLength(1);
    });
  });

  it('blocks an apply that deletes an existing requiredFields key (P1-1)', async () => {
    await withMigratedDb(async (db, sql) => {
      const graph = fixtureGraph(fieldedSkillStep());
      await insertRun(sql, RUN_ID, graph);
      const { deps, store, workbench } = makeDeps({ db, graph, gateway: makeGateway({}) });
      const task = await createReadyTask(store, 1, [DROP_REQUIRED_FIELDS]);
      await expect(
        applySkillFix(deps, {
          workspaceId: 'ws-1',
          graphId: 'g-1',
          nodeId: NODE_ID,
          taskId: task.id,
          cardId: 'c',
          action: 'apply_only',
          sourceRunId: RUN_ID,
          selfTestRunner: okRunner,
        }),
      ).rejects.toMatchObject({ httpStatus: 422, code: 'gate_failed' });
      // The draft was never written and the preview task is untouched.
      expect(workbench.saves).toHaveLength(0);
      expect((await store.load(task.id))?.status).toBe('ready');
    });
  });

  it('uses the diagnosis rootCause when prev summary is blank and never splits a surrogate', async () => {
    await withMigratedDb(async (db, sql) => {
      const graph = fixtureGraph();
      await insertRun(sql, RUN_ID, graph);
      const { deps, store } = makeDeps({ db, graph, gateway: makeGateway({}) });
      const task = await createReadyTask(store, 1, [FORK_V2]);
      // 299 hanzi + one emoji: a UTF-16 .slice(0,300) would leave a lone high surrogate.
      const rootCause = '汉'.repeat(299) + '😀';
      await store.updateStatus(task.id, 'ready', {
        lastValidDraft: [FORK_V2] as never,
        prevDraftSummary: { round: 1, summary: '   ', instruction: FAILURE_DIAGNOSIS_INSTRUCTION },
        diagnosisPlan: { rootCause } as never,
      });
      await applySkillFix(deps, {
        workspaceId: 'ws-1', graphId: 'g-1', nodeId: NODE_ID, taskId: task.id, cardId: 'c', action: 'apply_only', sourceRunId: RUN_ID, selfTestRunner: okRunner,
      });
      const rows = await sql`select summary from skill_versions where node_id = ${NODE_ID} and status = 'active'`;
      const summary = String(rows[0]?.summary ?? '');
      // Blank prev summary did not block rootCause; no lone surrogate and no UTF-16 truncation.
      expect(summary).toBe(rootCause);
      const hasLoneSurrogate = (value: string): boolean => {
        for (let i = 0; i < value.length; i += 1) {
          const code = value.charCodeAt(i);
          if (code >= 0xd800 && code <= 0xdbff) {
            const next = value.charCodeAt(i + 1);
            if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
            i += 1;
          } else if (code >= 0xdc00 && code <= 0xdfff) {
            return true;
          }
        }
        return false;
      };
      expect(hasLoneSurrogate(summary)).toBe(false);
      expect(Array.from(summary)).toHaveLength(300);
      expect(summary.endsWith('😀')).toBe(true);
    });
  });

  it('scrubs credential-shaped text out of the persisted version summary', async () => {
    // Verifies the applySkillFix real entry scrubs a credential-shaped (Bearer) token. The
    // specific runId alignment is covered by the 301-code-point cross-run case below.
    await withMigratedDb(async (db, sql) => {
      const graph = fixtureGraph();
      await insertRun(sql, RUN_ID, graph);
      const { deps, store } = makeDeps({ db, graph, gateway: makeGateway({}) });
      const task = await createReadyTask(store, 1, [FORK_V2]);
      const secretToken = 'tok_fix_secret_0987654321';
      await store.updateStatus(task.id, 'ready', {
        lastValidDraft: [FORK_V2] as never,
        prevDraftSummary: {
          round: 1,
          summary: `修复失败：请求头带了 Bearer ${secretToken}`,
          instruction: FAILURE_DIAGNOSIS_INSTRUCTION,
        },
      });
      await applySkillFix(deps, {
        workspaceId: 'ws-1', graphId: 'g-1', nodeId: NODE_ID, taskId: task.id, cardId: 'c', action: 'apply_only', sourceRunId: RUN_ID, selfTestRunner: okRunner,
      });
      const rows = await sql`select summary from skill_versions where node_id = ${NODE_ID} and status = 'active'`;
      const summary = String(rows[0]?.summary ?? '');
      expect(summary).not.toContain(secretToken);
      expect(summary).toContain('***');
      expect(summary).toContain('修复失败');
    });
  });

  it('redacts a known non-pattern run secret when params.sourceRunId is supplied', async () => {
    await withMigratedDb(async (db, sql) => {
      const graph = fixtureGraph();
      await insertRun(sql, RUN_ID, graph);
      const runId = 'run-known-secret';
      const knownSecret = '{{SECRET_v6xrzx6s}}';
      registerRunSecret(runId, knownSecret);
      try {
        const { deps, store } = makeDeps({ db, graph, gateway: makeGateway({}) });
        const task = await createReadyTask(store, 1, [FORK_V2]);
        await store.updateStatus(task.id, 'ready', {
          lastValidDraft: [FORK_V2] as never,
          prevDraftSummary: {
            round: 1,
            summary: `按诊断修复，凭证 ${knownSecret} 顺带泄露了`,
            instruction: FAILURE_DIAGNOSIS_INSTRUCTION,
          },
        });
        await applySkillFix(deps, {
          workspaceId: 'ws-1', graphId: 'g-1', nodeId: NODE_ID, taskId: task.id, cardId: 'c', action: 'apply_only', sourceRunId: runId, selfTestRunner: okRunner,
        });
        const rows = await sql`select summary from skill_versions where node_id = ${NODE_ID} and status = 'active'`;
        const summary = String(rows[0]?.summary ?? '');
        // The secret matches no credential pattern, so only the registered-secret scrub
        // (cross-run `scrubAnyRunText`) can remove it — proving a known run secret is redacted at
        // the applySkillFix real entry point.
        expect(summary).not.toContain(knownSecret);
        expect(summary).toContain('***');
        expect(summary).toContain('按诊断修复');
      } finally {
        clearRunSecrets(runId);
      }
    });
  });
});

describe('Issue #152 P0: step-edit auto-apply summary is scrubbed and falls back to the instruction', () => {
  it('redacts credentials from the persisted version summary when the AI summary is blank', async () => {
    await withMigratedDb(async (db, sql) => {
      const graph = fixtureGraph();
      await insertRun(sql, RUN_ID, graph);
      const secretToken = 'tok_edit_secret_1234567890';
      const { deps, store } = makeDeps({
        db,
        graph,
        gateway: makeGateway({ agent: [JSON.stringify({ summary: '   ', mutations: [FORK_V2] })] }),
      });
      const task = await store.create({
        workspaceId: 'ws-1',
        graphId: 'g-1',
        nodeId: NODE_ID,
        instruction: `请修复这个步骤，请求时应使用 Authorization: Bearer ${secretToken} 访问上游`,
        baseRevision: 1,
        autoApply: true,
      });
      await runStepEditJob({ task, deps });
      const applied = await waitFor(store, task.id, (t) => t.status === 'applied', 12000);
      expect(applied.status).toBe('applied');

      // Library: the stored summary is the scrubbed fallback instruction, never the raw secret.
      const rows = await sql`select summary from skill_versions where node_id = ${NODE_ID} and status = 'active'`;
      const stored = String(rows[0]?.summary ?? '');
      expect(stored).not.toContain(secretToken);
      expect(stored).toContain('***');
      expect(stored).toContain('请修复这个步骤');

      // Response: the versions read model also surfaces the redacted summary only.
      const response = await listSkillVersionsWithStats(deps, {
        workspaceId: 'ws-1',
        graphId: 'g-1',
        nodeId: NODE_ID,
      });
      const activeView = response.versions.find((view) => view.status === 'active');
      expect(activeView?.summary).not.toContain(secretToken);
      expect(activeView?.summary).toContain('***');
    });
  });

  it('redacts a 20-char cross-run secret that straddles the 300-code-point truncation boundary', async () => {
    await withMigratedDb(async (db, sql) => {
      const graph = fixtureGraph();
      await insertRun(sql, RUN_ID, graph);
      // 20-char non-pattern plaintext registered under an unrelated *active* run. The task below
      // has no sourceRunId, so a run-scoped scrub keyed by task.id would miss it and truncation
      // would leave a 19-char prefix; only an unconditional cross-run scrub before truncation is
      // safe. This is the exact regression R3 reproduced at the original function.
      const activeRunId = 'other-active-run-id';
      const crossRunSecret = 'WfCrossRunSecret1234';
      registerRunSecret(activeRunId, crossRunSecret);
      try {
        const { deps, store } = makeDeps({
          db,
          graph,
          gateway: makeGateway({ agent: [JSON.stringify({ summary: '   ', mutations: [FORK_V2] })] }),
        });
        // 281 hanzi + 20-char secret = 301 code points; the secret sits across the 300 boundary.
        const instruction = `${'中'.repeat(281)}${crossRunSecret}`;
        expect(Array.from(instruction)).toHaveLength(301);
        const task = await store.create({
          workspaceId: 'ws-1',
          graphId: 'g-1',
          nodeId: NODE_ID,
          instruction,
          baseRevision: 1,
          autoApply: true,
        });
        expect(task.sourceRunId ?? null).toBeNull();
        await runStepEditJob({ task, deps });
        const applied = await waitFor(store, task.id, (t) => t.status === 'applied', 12000);
        expect(applied.status).toBe('applied');

        const prefix19 = crossRunSecret.slice(0, 19);
        const rows = await sql`select summary from skill_versions where node_id = ${NODE_ID} and status = 'active'`;
        const stored = String(rows[0]?.summary ?? '');
        expect(stored).not.toContain(crossRunSecret);
        expect(stored).not.toContain(prefix19);
        expect(stored).toContain('***');
        expect(stored.startsWith('中'.repeat(281))).toBe(true);

        // The `registered` audit event payload carries the same scrubbed summary.
        const eventRows = await sql`select detail from skill_version_events where node_id = ${NODE_ID}`;
        const eventsSerialized = JSON.stringify(eventRows);
        expect(eventsSerialized).not.toContain(crossRunSecret);
        expect(eventsSerialized).not.toContain(prefix19);

        // The versions read model surfaces only the redacted summary.
        const response = await listSkillVersionsWithStats(deps, {
          workspaceId: 'ws-1',
          graphId: 'g-1',
          nodeId: NODE_ID,
        });
        const activeView = response.versions.find((view) => view.status === 'active');
        const responseSerialized = JSON.stringify(response);
        expect(activeView?.summary).not.toContain(crossRunSecret);
        expect(activeView?.summary).not.toContain(prefix19);
        expect(activeView?.summary).toContain('***');
        expect(responseSerialized).not.toContain(crossRunSecret);
        expect(responseSerialized).not.toContain(prefix19);
      } finally {
        clearRunSecrets(activeRunId);
      }
    });
  });
});

describe('respondStepEditInteraction (step_edit seam)', () => {
  it('applies a skill_diff_confirm card, marks it applied, and releases the task', async () => {
    await withMigratedDb(async (db, sql) => {
      const graph = fixtureGraph();
      await insertRun(sql, RUN_ID, graph);
      const { deps, store } = makeDeps({ db, graph, gateway: makeGateway({}) });
      const task = await createReadyTask(store, 1, [FORK_V2]);
      const card = await createPendingInteractionCard(
        db,
        { workspaceId: 'ws-1', graphId: 'g-1', scope: 'step_edit', conversationKey: task.id, nodeId: NODE_ID, taskId: task.id, runId: RUN_ID, payload: diffCard(NODE_ID) },
        Date.now(),
      );
      const claimed = await claimCard(db, card.id);
      const outcome = await respondStepEditInteraction(deps, {
        workspaceId: 'ws-1',
        action: 'answer',
        cardId: card.id,
        taskId: claimed.taskId,
        scope: 'step_edit',
        answer: { kind: 'skill_diff_confirm', action: 'apply_only' },
        card: claimed,
        nowMs: Date.now(),
        selfTestRunner: okRunner,
      });
      expect(outcome.status).toBe('applied');
      expect(outcome.result?.revision).toBe(2);
      // Issue #147 P1-4: the respond seam must carry the applySummary through to the route.
      expect(outcome.result?.applySummary?.newActiveVersionId).toBeTruthy();
      expect((await getInteractionCard(db, 'ws-1', card.id))?.status).toBe('applied');
      expect((await store.load(task.id))?.status).toBe('applied');
    });
  });

  it('throws a 409-class error and leaves no draft write on a stale baseRevision', async () => {
    await withMigratedDb(async (db, sql) => {
      const graph = fixtureGraph();
      await insertRun(sql, RUN_ID, graph);
      const { deps, store, workbench } = makeDeps({ db, graph, gateway: makeGateway({}) });
      const task = await createReadyTask(store, 1, [FORK_V2]);
      await store.updateStatus(task.id, 'ready', { baseRevision: 99 });
      const card = await createPendingInteractionCard(
        db,
        { workspaceId: 'ws-1', graphId: 'g-1', scope: 'step_edit', conversationKey: task.id, nodeId: NODE_ID, taskId: task.id, runId: RUN_ID, payload: diffCard(NODE_ID) },
        Date.now(),
      );
      const claimed = await claimCard(db, card.id);
      await expect(
        respondStepEditInteraction(deps, {
          workspaceId: 'ws-1',
          action: 'answer',
          cardId: card.id,
          taskId: claimed.taskId,
          scope: 'step_edit',
          answer: { kind: 'skill_diff_confirm', action: 'apply_only' },
          card: claimed,
          nowMs: Date.now(),
          selfTestRunner: okRunner,
        }),
      ).rejects.toMatchObject({ httpStatus: 409, code: 'revision_conflict' });
      expect(workbench.saves).toHaveLength(0);
      expect((await store.load(task.id))?.status).toBe('ready');
    });
  });

  it('skips a direction card: releases the awaiting task to stopped (WP1 marks the card skipped)', async () => {
    await withMigratedDb(async (db, sql) => {
      const graph = fixtureGraph();
      await insertRun(sql, RUN_ID, graph);
      const { deps, store } = makeDeps({ db, graph, gateway: makeGateway({}) });
      const task = await createDiagnosisTask(store, 1);
      await store.updateStatus(task.id, 'awaiting_input', {});
      const card = await createPendingInteractionCard(
        db,
        { workspaceId: 'ws-1', graphId: 'g-1', scope: 'step_edit', conversationKey: task.id, nodeId: NODE_ID, taskId: task.id, runId: RUN_ID, payload: singleChoiceCard() },
        Date.now(),
      );
      const claimed = await claimCard(db, card.id);
      const outcome = await respondStepEditInteraction(deps, {
        workspaceId: 'ws-1',
        action: 'skip',
        cardId: card.id,
        taskId: claimed.taskId,
        scope: 'step_edit',
        card: claimed,
        nowMs: Date.now(),
      });
      expect(outcome.status).toBe('skipped');
      // WP1 sets the card `skipped` only after the seam succeeds.
      expect((await skipInteractionCard(db, card.id, Date.now()))?.status).toBe('skipped');
      expect((await store.load(task.id))?.status).toBe('stopped');
    });
  });

  it('skips a skill_diff_confirm card but keeps its task ready (not applied)', async () => {
    await withMigratedDb(async (db, sql) => {
      const graph = fixtureGraph();
      await insertRun(sql, RUN_ID, graph);
      const { deps, store } = makeDeps({ db, graph, gateway: makeGateway({}) });
      const task = await createReadyTask(store, 1, [FORK_V2]);
      const card = await createPendingInteractionCard(
        db,
        { workspaceId: 'ws-1', graphId: 'g-1', scope: 'step_edit', conversationKey: task.id, nodeId: NODE_ID, taskId: task.id, runId: RUN_ID, payload: diffCard(NODE_ID) },
        Date.now(),
      );
      const claimed = await claimCard(db, card.id);
      const outcome = await respondStepEditInteraction(deps, {
        workspaceId: 'ws-1',
        action: 'skip',
        cardId: card.id,
        taskId: claimed.taskId,
        scope: 'step_edit',
        card: claimed,
        nowMs: Date.now(),
      });
      expect(outcome.status).toBe('skipped');
      expect((await skipInteractionCard(db, card.id, Date.now()))?.status).toBe('skipped');
      expect((await store.load(task.id))?.status).toBe('ready');
    });
  });

  it('treats an answer {action: skip} the same as a universal skip (P2-5)', async () => {
    await withMigratedDb(async (db, sql) => {
      const graph = fixtureGraph();
      await insertRun(sql, RUN_ID, graph);
      const { deps, store } = makeDeps({ db, graph, gateway: makeGateway({}) });
      const task = await createReadyTask(store, 1, [FORK_V2]);
      const card = await createPendingInteractionCard(
        db,
        { workspaceId: 'ws-1', graphId: 'g-1', scope: 'step_edit', conversationKey: task.id, nodeId: NODE_ID, taskId: task.id, runId: RUN_ID, payload: diffCard(NODE_ID) },
        Date.now(),
      );
      const claimed = await claimCard(db, card.id);
      const outcome = await respondStepEditInteraction(deps, {
        workspaceId: 'ws-1',
        action: 'answer',
        cardId: card.id,
        taskId: claimed.taskId,
        scope: 'step_edit',
        answer: { kind: 'skill_diff_confirm', action: 'skip' },
        card: claimed,
        nowMs: Date.now(),
      });
      expect(outcome.status).toBe('skipped');
      expect((await getInteractionCard(db, 'ws-1', card.id))?.status).toBe('skipped');
      expect((await store.load(task.id))?.status).toBe('ready');
    });
  });

  it('resumes Phase C from a chosen direction card (claim awaiting_input → running)', async () => {
    await withMigratedDb(async (db, sql) => {
      const graph = fixtureGraph();
      await insertRun(sql, RUN_ID, graph);
      const gateway = makeGateway({ agent: [JSON.stringify({ summary: '修复', mutations: [FORK_V2] })] });
      const { deps, store } = makeDeps({ db, graph, gateway });
      const task = await createDiagnosisTask(store, 1);
      await store.updateStatus(task.id, 'awaiting_input', {
        diagnosisPlan: {
          rootCause: '根因',
          summary: '结论',
          directions: [
            { id: 'dir-0', label: '改字段规则', instruction: '修订选择器' },
            { id: 'dir-1', label: '翻页兜底', instruction: '加入翻页' },
          ],
        },
      });
      const card = await createPendingInteractionCard(
        db,
        { workspaceId: 'ws-1', graphId: 'g-1', scope: 'step_edit', conversationKey: task.id, nodeId: NODE_ID, taskId: task.id, runId: RUN_ID, payload: singleChoiceCard() },
        Date.now(),
      );
      const claimed = await claimCard(db, card.id);
      const outcome = await respondStepEditInteraction(deps, {
        workspaceId: 'ws-1',
        action: 'answer',
        cardId: card.id,
        taskId: claimed.taskId,
        scope: 'step_edit',
        answer: { kind: 'single_choice', optionId: 'dir-0' },
        card: claimed,
        nowMs: Date.now(),
      });
      expect(outcome.status).toBe('answered');
      expect((await getInteractionCard(db, 'ws-1', card.id))?.status).toBe('answered');
      await waitFor(store, task.id, (t) => t.status === 'ready', 12000);
    });
  });
});

describe('POST /step-edit-tasks {diagnose}', () => {
  it('rejects a non-skill step with step_kind_not_diagnosable', async () => {
    await withMigratedDb(async (db, sql) => {
      const lightNode: StepNode = {
        id: NODE_ID,
        nodeType: 'step',
        label: '轻步骤',
        kind: 'light',
        executionTier: 'fast',
        lightSpec: { mode: 'inline_prompt', prompt: 'x' },
        inputs: [{ slot: 'brief', label: 'Brief', required: true, dataType: { media: 'markdown', cardinality: 'single' } }],
        outputs: [{ slot: 'result', label: 'Result', required: true, dataType: { media: 'json', cardinality: 'single' } }],
        config: {},
      };
      const graph = fixtureGraph(lightNode);
      await insertRun(sql, RUN_ID, graph);
      const { deps } = makeDeps({ db, graph, gateway: makeGateway({}) });
      const app = createStepEditRoutes(deps);
      const res = await app.request(
        new Request('http://127.0.0.1/step-edit-tasks', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ graphId: 'g-1', nodeId: NODE_ID, diagnose: { runId: RUN_ID } }),
        }),
      );
      expect(res.status).toBe(422);
      expect(await res.json()).toMatchObject({ error: 'step_kind_not_diagnosable' });
    });
  });

  it('rejects an external failure with external_failure_not_diagnosable', async () => {
    await withMigratedDb(async (db, sql) => {
      const graph = fixtureGraph();
      await insertRun(sql, RUN_ID, graph);
      const { deps } = makeDeps({ db, graph, gateway: makeGateway({}), events: [nodeFailed('connect ECONNREFUSED network unreachable')] });
      const app = createStepEditRoutes(deps);
      const res = await app.request(
        new Request('http://127.0.0.1/step-edit-tasks', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ graphId: 'g-1', nodeId: NODE_ID, diagnose: { runId: RUN_ID } }),
        }),
      );
      expect(res.status).toBe(422);
      expect(await res.json()).toMatchObject({ error: 'external_failure_not_diagnosable' });
    });
  });

  it('creates a failure_diagnosis task for a skill failure and parks on a direction card', async () => {
    await withMigratedDb(async (db, sql) => {
      const graph = fixtureGraph();
      await insertRun(sql, RUN_ID, graph);
      const gateway = makeGateway({
        triage: [
          JSON.stringify({
            failureClass: 'skill',
            rootCause: '提取规则过时',
            summary: '两个方向',
            directions: [
              { id: 'a', label: '改字段规则', instruction: '修订选择器' },
              { id: 'b', label: '翻页兜底', instruction: '加入翻页' },
            ],
          }),
        ],
      });
      const { deps, store } = makeDeps({ db, graph, gateway, events: [nodeFailed('Unexpected indentation in frontmatter')] });
      const app = createStepEditRoutes(deps);
      const res = await app.request(
        new Request('http://127.0.0.1/step-edit-tasks', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ graphId: 'g-1', nodeId: NODE_ID, diagnose: { runId: RUN_ID } }),
        }),
      );
      expect(res.status).toBe(202);
      const body = (await res.json()) as { taskId: string };
      const parked = await waitFor(store, body.taskId, (t) => t.status === 'awaiting_input', 12000);
      expect(parked.triggerKind).toBe('failure_diagnosis');
      expect(parked.sourceRunId).toBe(RUN_ID);
    });
  });
});
