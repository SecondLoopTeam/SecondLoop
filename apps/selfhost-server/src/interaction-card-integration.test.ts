import { describe, expect, it, vi } from 'vitest';

// Boosting a whole control-plane dependency graph and driving background runners: give each
// case room to settle without a flaky timeout.
vi.setConfig({ testTimeout: 90000 });

import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';
import { Hono } from 'hono';
import type {
  BlackboardSnapshot,
  CanvasStreamEvent,
  GraphIR,
  InteractionCardV1,
  StepEditTask,
  StepNode,
} from '@secondloop/core';
import { INTERACTION_CARD_VERSION, validateInteractionCard } from '@secondloop/core';
import type { SkillSelfTestRunner } from '@secondloop/adapters-selfhost';
import type { ServerConfig } from './config.js';
import { loadConfig } from './config.js';
import { createDependencies, type Dependencies } from './deps.js';
import { createApiRoutes } from './routes.js';
import { createStepEditRoutes } from './step-edit-routes.js';
import { createInteractionCardRoutes } from './interaction-card-routes.js';
import { createStepEditInteractionResponder } from './step-fix-apply.js';
import { latestAppliedSkillEvolutionProposal } from './skill-evolve-guard.js';

/**
 * Issue #95 integration seam: the REAL control plane (`createDependencies` + `createApiRoutes`
 * + `createStepEditRoutes` + `createInteractionCardRoutes`) against a genuinely migrated
 * throwaway Postgres, driven through real HTTP handlers. Only the model gateway, the container
 * self-test runner and the durable-runner trigger are stubbed — exactly the three ports that
 * would otherwise boot an LLM or a container.
 */

type SqlClient = ReturnType<typeof postgres>;

function testDatabaseUrl(): string {
  return (
    process.env.SECONDLOOP_TEST_DATABASE_URL ??
    'postgres://secondloop:secondloop@127.0.0.1:55432/secondloop'
  );
}

const WORKSPACE_ID = 'ws-int';
const ACTOR_ID = 'operator';

// A temp skills palette so the provenance gate sees the `demo-fixer` skill the fixture forks.
const SKILLS_ROOT = mkdtempSync(join(tmpdir(), 'sl-int-skills-'));
mkdirSync(join(SKILLS_ROOT, 'demo-fixer'), { recursive: true });
writeFileSync(
  join(SKILLS_ROOT, 'demo-fixer', 'SKILL.md'),
  '---\nname: demo-fixer\ndescription: demo skill\nrole: business\n---\n# Demo\nExtract likes.\n',
);

const RUN_ID = 'run-int-failed-1';
const NODE_ID = 'fix-step';
const SKILL_V1 = '---\nname: demo-fixer\ndescription: demo\nversion: 1\n---\n# Demo\nExtract likes.\n';
const SKILL_V2 = '---\nname: demo-fixer\ndescription: demo\nversion: 1\n---\n# Demo\nExtract likes and shares.\n';

const EMPTY_BB: BlackboardSnapshot = { version: 1, contentHash: 'h', entries: {}, assetUris: {} };
const FORK_V2 = { kind: 'forkSkillVariant', nodeId: NODE_ID, skillMarkdown: SKILL_V2 } as const;

/**
 * Promisified secrets `loadConfig` requires are pulled from `docker/.env.example` so the test
 * never hardcodes the operator secret names (kept in one place) and never needs `docker/.env`.
 */
function applyBaseEnv(databaseUrl: string, storageRoot: string, workdirRoot: string): void {
  const envExample = readFileSync(
    fileURLToPath(new URL('../../../docker/.env.example', import.meta.url)),
    'utf8',
  );
  for (const line of envExample.split('\n')) {
    const match = /^([A-Z0-9_]+)=/.exec(line.trim());
    if (match !== null && match[1] !== undefined) {
      process.env[match[1]] = 'integration-test-value-1234567890';
    }
  }
  Object.assign(process.env, {
    SECONDLOOP_DATABASE_URL: databaseUrl,
    SECONDLOOP_WORKSPACE_ID: WORKSPACE_ID,
    SECONDLOOP_ACTOR_ID: ACTOR_ID,
    SECONDLOOP_STORAGE_ROOT: storageRoot,
    SECONDLOOP_WORKDIR_ROOT: workdirRoot,
    SECONDLOOP_SKILLS_ROOT: SKILLS_ROOT,
    // A nonexistent socket keeps every eager docker touch (orphan reap, dispose) a harmless miss.
    SECONDLOOP_DOCKER_SOCKET: '/nonexistent/do-not-touch-docker.sock',
    SECONDLOOP_INNGEST_BASE_URL: 'http://127.0.0.1:1',
  });
}

interface BootContext {
  deps: Dependencies;
  sql: SqlClient;
  config: ServerConfig;
  app: Hono;
  triggerRun: ReturnType<typeof vi.fn>;
  gateway: ReturnType<typeof makeGateway>;
}

/**
 * Boot a fresh isolated DB + the real dependency graph. Every artifact is torn down at the end;
 * nothing touches the shared dev database or a real container daemon.
 */
async function withBootedDeps<T>(
  args: {
    triage?: string[];
    agent?: string[];
    selfTestRunner?: SkillSelfTestRunner;
    /** When false the production responder (no injected self-test runner) is kept. */
    stubSelfTest?: boolean;
  },
  run: (ctx: BootContext) => Promise<T>,
): Promise<T> {
  const adminUrl = new URL(testDatabaseUrl());
  const dbName = `sl_int_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  const admin = postgres(adminUrl.toString(), { max: 1 });
  const target = new URL(adminUrl.toString());
  target.pathname = `/${dbName}`;
  const targetUrl = target.toString();
  const sql = postgres(targetUrl, { max: 2 });
  const db = drizzle(sql);
  const storageRoot = mkdtempSync(join(tmpdir(), 'sl-int-store-'));
  const workdirRoot = mkdtempSync(join(tmpdir(), 'sl-int-work-'));
  let deps: Dependencies | undefined;
  try {
    await admin.unsafe(`CREATE DATABASE "${dbName}"`);
    await migrate(db, {
      migrationsFolder: fileURLToPath(new URL('../../../packages/db/migrations', import.meta.url)),
    });
    applyBaseEnv(targetUrl, storageRoot, workdirRoot);
    const config = loadConfig();
    deps = await createDependencies(config);

    const gateway = makeGateway({ triage: args.triage, agent: args.agent });
    deps.llmGateway = gateway as unknown as Dependencies['llmGateway'];
    const triggerRun = vi.fn(async () => {});
    (deps.durableRunner as unknown as { runner: { triggerRun: typeof triggerRun } }).runner.triggerRun =
      triggerRun;
    if (args.stubSelfTest !== false) {
      deps.stepEditInteractionResponder = createStepEditInteractionResponder(deps, {
        selfTestRunner: args.selfTestRunner ?? okRunner,
      });
    }

    const app = new Hono();
    app.route('/api', createApiRoutes(deps));
    app.route('/api', createStepEditRoutes(deps));
    app.route('/api', createInteractionCardRoutes(deps));

    return await run({ deps, sql, config, app, triggerRun, gateway });
  } finally {
    if (deps !== undefined) await deps.close().catch(() => undefined);
    await sql.end({ timeout: 5 }).catch(() => undefined);
    await admin.unsafe(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`).catch(() => undefined);
    await admin.end({ timeout: 5 }).catch(() => undefined);
  }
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

function skillStep(): StepNode {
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
        skillMarkdown: SKILL_V1,
        scripts: { 'run.mjs': 'export function run(){ return {}; }\n' },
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

/** Seed the failed run's frozen snapshot + the editable draft the diagnosis/apply paths read. */
async function seedRunAndDraft(ctx: BootContext, graph: GraphIR): Promise<void> {
  await ctx.sql`
    insert into runs (id, workspace_id, graph_id, graph_version, graph_snapshot, blackboard_snapshot, status)
    values (${RUN_ID}, ${WORKSPACE_ID}, 'g-1', 1, ${JSON.stringify(graph)}::jsonb, ${JSON.stringify(EMPTY_BB)}::jsonb, 'failed')
  `;
  await ctx.deps.workbench.save({
    workspaceId: WORKSPACE_ID,
    graphId: 'g-1',
    graph,
    blackboard: EMPTY_BB,
    positions: {},
    pushUndo: false,
  });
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

function authHeaders(config: ServerConfig): Record<string, string> {
  return {
    authorization: `Bearer ${config.signingSecret}`,
    'content-type': 'application/json',
  };
}

async function waitForTask(
  deps: Dependencies,
  taskId: string,
  predicate: (task: StepEditTask) => boolean,
  timeoutMs = 20000,
): Promise<StepEditTask> {
  const start = Date.now();
  for (;;) {
    const task = await deps.stepEditTasks.load(taskId);
    if (task !== null && predicate(task)) return task;
    if (Date.now() - start > timeoutMs) {
      throw new Error(`timed out waiting for task ${taskId} (status=${task?.status ?? 'null'})`);
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

const TRIAGE_TWO_DIRECTIONS = JSON.stringify({
  failureClass: 'skill',
  rootCause: '提取规则过时',
  summary: '需在改规则与翻页兜底间选择',
  directions: [
    { id: 'a', label: '改字段规则', description: '修订选择器', recommended: true, instruction: '修订选择器' },
    { id: 'b', label: '翻页兜底', instruction: '加入翻页' },
  ],
});

const AGENT_FIX = JSON.stringify({ summary: '修复提取规则', mutations: [FORK_V2] });

/** Drive the flow from a parked direction card to a ready `skill_diff_confirm` card. */
async function reachDiffCard(ctx: BootContext): Promise<{ taskId: string; cardId: string }> {
  const headers = authHeaders(ctx.config);
  const created = await ctx.app.request('/api/step-edit-tasks', {
    method: 'POST',
    headers,
    body: JSON.stringify({ graphId: 'g-1', nodeId: NODE_ID, diagnose: { runId: RUN_ID } }),
  });
  expect(created.status).toBe(202);
  const { taskId } = (await created.json()) as { taskId: string };
  await waitForTask(ctx.deps, taskId, (task) => task.status === 'awaiting_input');

  const listed = await ctx.app.request('/api/workbench/interaction-cards?graphId=g-1&scope=step_edit', {
    headers,
  });
  expect(listed.status).toBe(200);
  const { cards } = (await listed.json()) as {
    cards: Array<{ id: string; kind: string; taskId: string | null }>;
  };
  const directionCard = cards.find((card) => card.kind === 'single_choice' && card.taskId === taskId);
  expect(directionCard).toBeDefined();

  const responded = await ctx.app.request(
    `/api/workbench/interaction-cards/${directionCard!.id}/respond`,
    {
      method: 'POST',
      headers,
      body: JSON.stringify({ answer: { kind: 'single_choice', optionId: 'dir-0' } }),
    },
  );
  expect(responded.status).toBe(200);

  await waitForTask(ctx.deps, taskId, (task) => task.status === 'ready');
  const listed2 = await ctx.app.request('/api/workbench/interaction-cards?graphId=g-1&scope=step_edit', {
    headers,
  });
  const { cards: cards2 } = (await listed2.json()) as {
    cards: Array<{ id: string; kind: string; taskId: string | null; status: string }>;
  };
  const diffCard = cards2.find(
    (card) => card.kind === 'skill_diff_confirm' && card.taskId === taskId,
  );
  expect(diffCard).toBeDefined();
  return { taskId, cardId: diffCard!.id };
}

describe('Issue #95 interaction-card ⇄ step-fix apply seam over real HTTP', () => {
  it('accepts the real browser-agent SKILL.md as a skill_diff_confirm excerpt (WP6 D4)', () => {
    const skill = readFileSync(
      new URL('../../../skills/browser-agent/SKILL.md', import.meta.url),
      'utf8',
    );
    expect(skill).toContain('javascript:');
    expect(skill).toContain('data:');
    const result = validateInteractionCard({
      version: INTERACTION_CARD_VERSION,
      kind: 'skill_diff_confirm',
      title: '技能改动确认',
      nodeId: NODE_ID,
      stepLabel: '提取点赞',
      reason: '修正 frontmatter 缩进并补齐 report 字段提取说明',
      diff: {
        files: [
          {
            path: 'SKILL.md',
            change: 'modified',
            beforeExcerpt: skill.slice(0, 3800),
            afterExcerpt: `${skill.slice(0, 3800)}\n<!-- issue95 test marker -->`,
          },
        ],
      },
      actions: ['apply_and_rerun', 'apply_only', 'discuss', 'skip'],
      defaultAction: 'apply_and_rerun',
    });
    expect(result.ok).toBe(true);
  });

  it('diagnose → awaiting_input + a step_edit single_choice card', async () => {
    await withBootedDeps({ triage: [TRIAGE_TWO_DIRECTIONS], agent: [AGENT_FIX] }, async (ctx) => {
      const graph = fixtureGraph();
      await seedRunAndDraft(ctx, graph);
      await ctx.deps.eventBus.publish(RUN_ID, nodeFailed('Unexpected indentation in frontmatter'));
      const headers = authHeaders(ctx.config);

      const res = await ctx.app.request('/api/step-edit-tasks', {
        method: 'POST',
        headers,
        body: JSON.stringify({ graphId: 'g-1', nodeId: NODE_ID, diagnose: { runId: RUN_ID } }),
      });
      expect(res.status).toBe(202);
      const { taskId } = (await res.json()) as { taskId: string };

      const parked = await waitForTask(ctx.deps, taskId, (task) => task.status === 'awaiting_input');
      expect(parked.triggerKind).toBe('failure_diagnosis');
      expect(parked.diagnosisPlan?.directions).toHaveLength(2);

      const listed = await ctx.app.request(
        '/api/workbench/interaction-cards?graphId=g-1&scope=step_edit',
        { headers },
      );
      expect(listed.status).toBe(200);
      const { cards } = (await listed.json()) as {
        cards: Array<{ id: string; kind: string; scope: string; taskId: string | null; status: string }>;
      };
      const card = cards.find((entry) => entry.kind === 'single_choice' && entry.taskId === taskId);
      expect(card).toBeDefined();
      expect(card?.scope).toBe('step_edit');
      expect(card?.status).toBe('pending');

      // WP6 D3: the task detail must surface the live pending card id (the DB lookup needs the
      // task's nodeId or it never matches step_edit cards, which always carry node_id).
      const detail = await ctx.app.request(`/api/step-edit-tasks/${taskId}`, { headers });
      expect(detail.status).toBe(200);
      const detailBody = (await detail.json()) as {
        status: string;
        interactionCardId?: string | null;
      };
      expect(detailBody.status).toBe('awaiting_input');
      expect(detailBody.interactionCardId).toBe(card?.id);
    });
  });

  it('direction respond → running → ready → a skill_diff_confirm card', async () => {
    await withBootedDeps({ triage: [TRIAGE_TWO_DIRECTIONS], agent: [AGENT_FIX] }, async (ctx) => {
      const graph = fixtureGraph();
      await seedRunAndDraft(ctx, graph);
      await ctx.deps.eventBus.publish(RUN_ID, nodeFailed('Unexpected indentation in frontmatter'));

      const { taskId, cardId } = await reachDiffCard(ctx);
      const cards = await ctx.app.request('/api/workbench/interaction-cards?graphId=g-1&scope=step_edit', {
        headers: authHeaders(ctx.config),
      });
      const body = (await cards.json()) as { cards: Array<{ id: string; kind: string; taskId: string | null }> };
      const diff = body.cards.find((card) => card.id === cardId);
      expect(diff?.kind).toBe('skill_diff_confirm');
      expect(diff?.taskId).toBe(taskId);
    });
  });

  it('respond apply_and_rerun → draft revision +1, applied proposal, single-step triggerRun params', async () => {
    await withBootedDeps({ triage: [TRIAGE_TWO_DIRECTIONS], agent: [AGENT_FIX] }, async (ctx) => {
      const graph = fixtureGraph();
      await seedRunAndDraft(ctx, graph);
      await ctx.deps.eventBus.publish(RUN_ID, nodeFailed('Unexpected indentation in frontmatter'));
      const { taskId, cardId } = await reachDiffCard(ctx);

      const res = await ctx.app.request(`/api/workbench/interaction-cards/${cardId}/respond`, {
        method: 'POST',
        headers: authHeaders(ctx.config),
        body: JSON.stringify({ answer: { kind: 'skill_diff_confirm', action: 'apply_and_rerun' } }),
      });
      expect(res.status).toBe(200);
      const responseBody = (await res.json()) as {
        card: { status: string };
        result?: { revision?: number; proposalId?: string; runId?: string };
      };
      expect(responseBody.card.status).toBe('applied');
      expect(responseBody.result?.revision).toBe(2);

      const draft = await ctx.deps.workbench.load(WORKSPACE_ID, 'g-1');
      expect(draft?.revision).toBe(2);

      const proposal = await latestAppliedSkillEvolutionProposal(ctx.deps, WORKSPACE_ID, 'g-1', NODE_ID);
      expect(proposal?.status).toBe('applied');

      const card = await ctx.deps.interactionCards?.load(WORKSPACE_ID, cardId);
      expect(card?.status).toBe('applied');
      expect((await ctx.deps.stepEditTasks.load(taskId))?.status).toBe('applied');

      // WP6 D1: a remounted drawer rebuilds the applied panel from GET detail (task status
      // applied + applied card + latest applied proposal), not from volatile local state.
      const detail = await ctx.app.request(`/api/step-edit-tasks/${taskId}`, {
        headers: authHeaders(ctx.config),
      });
      expect(detail.status).toBe(200);
      const detailBody = (await detail.json()) as {
        status: string;
        appliedFix?: {
          interactionCardId: string;
          revision?: number;
          proposalId?: string;
          runId?: string;
        } | null;
      };
      expect(detailBody.status).toBe('applied');
      expect(detailBody.appliedFix).toMatchObject({
        interactionCardId: cardId,
        revision: 2,
        proposalId: responseBody.result?.proposalId,
        runId: responseBody.result?.runId,
      });

      expect(ctx.triggerRun).toHaveBeenCalledTimes(1);
      expect(ctx.triggerRun.mock.calls[0]?.[0]).toMatchObject({
        startNodeIds: [NODE_ID],
        scope: 'single',
        baseRunId: RUN_ID,
        forceExecuteNodeIds: [NODE_ID],
      });
    });
  });

  it('direction card skip → task stopped, card skipped', async () => {
    await withBootedDeps({ triage: [TRIAGE_TWO_DIRECTIONS], agent: [AGENT_FIX] }, async (ctx) => {
      const graph = fixtureGraph();
      await seedRunAndDraft(ctx, graph);
      await ctx.deps.eventBus.publish(RUN_ID, nodeFailed('Unexpected indentation in frontmatter'));
      const headers = authHeaders(ctx.config);

      const created = await ctx.app.request('/api/step-edit-tasks', {
        method: 'POST',
        headers,
        body: JSON.stringify({ graphId: 'g-1', nodeId: NODE_ID, diagnose: { runId: RUN_ID } }),
      });
      const { taskId } = (await created.json()) as { taskId: string };
      await waitForTask(ctx.deps, taskId, (task) => task.status === 'awaiting_input');

      const listed = await ctx.app.request('/api/workbench/interaction-cards?graphId=g-1&scope=step_edit', {
        headers,
      });
      const { cards } = (await listed.json()) as { cards: Array<{ id: string; kind: string; taskId: string | null }> };
      const card = cards.find((entry) => entry.kind === 'single_choice' && entry.taskId === taskId);
      expect(card).toBeDefined();

      const res = await ctx.app.request(`/api/workbench/interaction-cards/${card!.id}/respond`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ skip: true }),
      });
      expect(res.status).toBe(200);
      expect((await ctx.deps.stepEditTasks.load(taskId))?.status).toBe('stopped');
      expect((await ctx.deps.interactionCards?.load(WORKSPACE_ID, card!.id))?.status).toBe('skipped');
    });
  });

  it('skill_diff_confirm card skip → task stays ready, card skipped', async () => {
    await withBootedDeps({ triage: [TRIAGE_TWO_DIRECTIONS], agent: [AGENT_FIX] }, async (ctx) => {
      const graph = fixtureGraph();
      await seedRunAndDraft(ctx, graph);
      await ctx.deps.eventBus.publish(RUN_ID, nodeFailed('Unexpected indentation in frontmatter'));
      const { taskId, cardId } = await reachDiffCard(ctx);

      const res = await ctx.app.request(`/api/workbench/interaction-cards/${cardId}/respond`, {
        method: 'POST',
        headers: authHeaders(ctx.config),
        body: JSON.stringify({ skip: true }),
      });
      expect(res.status).toBe(200);
      expect((await ctx.deps.stepEditTasks.load(taskId))?.status).toBe('ready');
      expect((await ctx.deps.interactionCards?.load(WORKSPACE_ID, cardId))?.status).toBe('skipped');
      // The draft was never written by a skip.
      expect((await ctx.deps.workbench.load(WORKSPACE_ID, 'g-1'))?.revision).toBe(1);
    });
  });

  it('external failure diagnose → 422 external_failure_not_diagnosable (no card)', async () => {
    await withBootedDeps({ triage: [], agent: [] }, async (ctx) => {
      const graph = fixtureGraph();
      await seedRunAndDraft(ctx, graph);
      await ctx.deps.eventBus.publish(
        RUN_ID,
        nodeFailed('connect ECONNREFUSED 127.0.0.1:443 network unreachable'),
      );
      const res = await ctx.app.request('/api/step-edit-tasks', {
        method: 'POST',
        headers: authHeaders(ctx.config),
        body: JSON.stringify({ graphId: 'g-1', nodeId: NODE_ID, diagnose: { runId: RUN_ID } }),
      });
      expect(res.status).toBe(422);
      expect(await res.json()).toMatchObject({ error: 'external_failure_not_diagnosable' });
    });
  });

  it('bad input and a stale step_edit card answer map to 4xx, never 500', async () => {
    await withBootedDeps({ triage: [], agent: [] }, async (ctx) => {
      const graph = fixtureGraph();
      await seedRunAndDraft(ctx, graph);
      const headers = authHeaders(ctx.config);

      // Invalid status filter → 400.
      const badStatus = await ctx.app.request(
        '/api/workbench/interaction-cards?graphId=g-1&status=not-a-status',
        { headers },
      );
      expect(badStatus.status).toBe(400);

      // Unknown card id → 404.
      const missing = await ctx.app.request('/api/workbench/interaction-cards/does-not-exist/respond', {
        method: 'POST',
        headers,
        body: JSON.stringify({ answer: { kind: 'single_choice', optionId: 'dir-0' } }),
      });
      expect(missing.status).toBe(404);

      // A ready (not awaiting_input) task behind a single_choice card: the seam's 409 must surface
      // as 409 (P2-a), not a blanket 500, and the card must revert to pending.
      const task = await ctx.deps.stepEditTasks.create({
        workspaceId: WORKSPACE_ID,
        graphId: 'g-1',
        nodeId: NODE_ID,
        instruction: '诊断修复',
        baseRevision: 1,
        triggerKind: 'failure_diagnosis',
        sourceRunId: RUN_ID,
      });
      await ctx.deps.stepEditTasks.updateStatus(task.id, 'ready', {});
      const card = await ctx.deps.interactionCards!.createPending({
        workspaceId: WORKSPACE_ID,
        graphId: 'g-1',
        scope: 'step_edit',
        conversationKey: task.id,
        nodeId: NODE_ID,
        taskId: task.id,
        runId: RUN_ID,
        payload: singleChoiceCard(),
      });
      const conflict = await ctx.app.request(`/api/workbench/interaction-cards/${card.id}/respond`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ answer: { kind: 'single_choice', optionId: 'dir-0' } }),
      });
      expect(conflict.status).toBe(409);
      expect((await conflict.json()) as { error: string }).toMatchObject({ error: 'not_ready' });
      expect((await ctx.deps.interactionCards!.load(WORKSPACE_ID, card.id))?.status).toBe('pending');
      expect((await ctx.deps.stepEditTasks.load(task.id))?.status).toBe('ready');

      // A malformed (unrenderable) card is rejected before any seam call → 409, not 500.
      const broken = await ctx.deps.interactionCards!.createPending({
        workspaceId: WORKSPACE_ID,
        graphId: 'g-1',
        scope: 'step_edit',
        conversationKey: randomUUID(),
        nodeId: NODE_ID,
        taskId: null,
        runId: RUN_ID,
        payload: { version: INTERACTION_CARD_VERSION, kind: 'single_choice', title: 'x', options: [] } as unknown as InteractionCardV1,
      });
      const invalid = await ctx.app.request(`/api/workbench/interaction-cards/${broken.id}/respond`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ answer: { kind: 'single_choice', optionId: 'dir-0' } }),
      });
      expect(invalid.status).toBe(409);
      expect(await invalid.json()).toMatchObject({ error: 'interaction_invalid_payload' });
    });
  });

  it('a gate-failed apply surfaces 422 (not 500) and leaves the card pending', async () => {
    await withBootedDeps(
      { triage: [TRIAGE_TWO_DIRECTIONS], agent: [AGENT_FIX], selfTestRunner: failingRunner },
      async (ctx) => {
        const graph = fixtureGraph();
        await seedRunAndDraft(ctx, graph);
        await ctx.deps.eventBus.publish(RUN_ID, nodeFailed('Unexpected indentation in frontmatter'));
        const { taskId, cardId } = await reachDiffCard(ctx);

        const res = await ctx.app.request(`/api/workbench/interaction-cards/${cardId}/respond`, {
          method: 'POST',
          headers: authHeaders(ctx.config),
          body: JSON.stringify({ answer: { kind: 'skill_diff_confirm', action: 'apply_and_rerun' } }),
        });
        expect(res.status).toBe(422);
        expect((await res.json()) as { error: string }).toMatchObject({ error: 'gate_failed' });
        // Never a partial write, and the preview is preserved for a retry.
        expect((await ctx.deps.workbench.load(WORKSPACE_ID, 'g-1'))?.revision).toBe(1);
        expect((await ctx.deps.interactionCards!.load(WORKSPACE_ID, cardId))?.status).toBe('pending');
        expect((await ctx.deps.stepEditTasks.load(taskId))?.status).toBe('ready');
      },
    );
  });

  it('the production dependency graph wires a live step-edit responder', async () => {
    await withBootedDeps({ stubSelfTest: false }, async (ctx) => {
      // Task 1: `createDependencies` must bind the seam (not leave it undefined).
      expect(typeof ctx.deps.stepEditInteractionResponder).toBe('function');
    });
  });
});

describe('Issue #152: POST /workbench/mutations changeSummary lands sanitised version summaries', () => {
  it('persists normal, over-long and non-string changeSummary correctly', async () => {
    await withBootedDeps({}, async (ctx) => {
      const graph = fixtureGraph();
      await seedRunAndDraft(ctx, graph);
      const headers = authHeaders(ctx.config);
      const post = (changeSummary: unknown, baseRevision: number, markdown: string) =>
        ctx.app.request('/api/workbench/mutations', {
          method: 'POST',
          headers,
          body: JSON.stringify({
            graphId: 'g-1',
            baseRevision,
            origin: 'user',
            changeSummary,
            mutations: [{ kind: 'forkSkillVariant', nodeId: NODE_ID, skillMarkdown: markdown }],
          }),
        });

      const first = await post('把提取字段从点赞扩展到点赞和分享', 1, SKILL_V2);
      expect(first.status).toBe(200);
      const firstBody = (await first.json()) as { revision: number };
      const longSummary = `${'长'.repeat(320)}\n第二行`;
      const second = await post(longSummary, firstBody.revision, `${SKILL_V2}\n# round 2\n`);
      expect(second.status).toBe(200);
      const secondBody = (await second.json()) as { revision: number };
      const third = await post(12345, secondBody.revision, `${SKILL_V2}\n# round 3\n`);
      expect(third.status).toBe(200);

      const rows = (await ctx.sql`
        select summary from skill_versions where node_id = ${NODE_ID} order by created_at asc
      `) as Array<{ summary: string | null }>;
      const summaries = rows.map((row) => row.summary);
      expect(summaries).toHaveLength(3);
      // 1) normal Chinese preserved.
      expect(summaries).toContain('把提取字段从点赞扩展到点赞和分享');
      // 2) over-long: whitespace collapsed + truncated to 300 code points.
      const long = summaries.find((value) => typeof value === 'string' && value.startsWith('长'));
      expect(long).toBeDefined();
      expect(long).not.toContain('\n');
      expect(Array.from(long ?? '')).toHaveLength(300);
      // 3) a non-string changeSummary is ignored, so that version keeps the null fallback.
      expect(summaries.some((value) => value === null)).toBe(true);
    });
  });
});

describe('Issue #152 R2: manual changeSummary is scrubbed end to end', () => {
  it('redacts Bearer / api_key tokens in DB and the versions response', async () => {
    await withBootedDeps({}, async (ctx) => {
      const graph = fixtureGraph();
      await seedRunAndDraft(ctx, graph);
      const headers = authHeaders(ctx.config);
      const changeSummary =
        '手动改动：请求上游用 Bearer tok_manual_secret_9876543210，配置 api_key=manual_key_9876543210 即可';
      const res = await ctx.app.request('/api/workbench/mutations', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          graphId: 'g-1',
          baseRevision: 1,
          origin: 'user',
          changeSummary,
          mutations: [{ kind: 'forkSkillVariant', nodeId: NODE_ID, skillMarkdown: SKILL_V2 }],
        }),
      });
      expect(res.status).toBe(200);

      const rows = (await ctx.sql`
        select summary from skill_versions where node_id = ${NODE_ID} and status = 'active'
      `) as Array<{ summary: string | null }>;
      const stored = String(rows[0]?.summary ?? '');
      expect(stored).not.toContain('tok_manual_secret_9876543210');
      expect(stored).not.toContain('manual_key_9876543210');
      expect(stored).toContain('***');
      expect(stored).toContain('手动改动');

      const versionsRes = await ctx.app.request(
        `/api/workbench/evolution/versions?graphId=g-1&nodeId=${encodeURIComponent(NODE_ID)}`,
        { method: 'GET', headers },
      );
      expect(versionsRes.status).toBe(200);
      const body = (await versionsRes.json()) as {
        versions: Array<{ status: string; summary: string | null }>;
      };
      const serialized = JSON.stringify(body);
      expect(serialized).not.toContain('tok_manual_secret_9876543210');
      expect(serialized).not.toContain('manual_key_9876543210');
      const active = body.versions.find((view) => view.status === 'active');
      expect(active?.summary).toContain('***');
    });
  });
});
