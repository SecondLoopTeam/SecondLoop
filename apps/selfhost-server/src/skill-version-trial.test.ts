import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { drizzle } from 'drizzle-orm/postgres-js';
import type { PgDatabase } from 'drizzle-orm/pg-core';
import postgres from 'postgres';
import { eq } from 'drizzle-orm';
import type {
  ArtifactNode,
  BipartiteEdge,
  GraphIR,
  PortSpec,
  SkillVariantPackage,
  StepNode,
} from '@secondloop/core';
import { computeSkillVersionId, skillVariantHash } from '@secondloop/core';
import { createWorkbenchStore } from '@secondloop/db';
import {
  artifacts,
  frozenLists,
  runItems,
  runNodeAutoRelease,
  runs,
  skillVersionEvents,
  skillVersionPointers,
  skillVersionSamples,
  skillVersionTrials,
  skillVersions,
} from '@secondloop/db/schema';
import { RUN_ABORTED_EVENT } from '@secondloop/adapters-selfhost';
import type { Dependencies } from './deps.js';
import {
  CANARY_MAX_AGE_MS,
  TRIAL_DEFAULT_SAMPLE_N,
  TRIAL_MAX_SAMPLE_N,
  TRIAL_MAX_TOKENS_PER_RUN,
  TrialIneligibleError,
  TrialRequestError,
  computeTrialComparison,
  createSkillVersionTrial,
  injectNextNCanaryForRun,
  reconcileTrialProgress,
  releaseNextNCanaryRun,
  startSkillVersionTrial,
  toSkillVersionTrialView,
} from './skill-version-trial.js';
import { registerVersionCandidate } from './skill-version-state.js';
import { createSkillTrialDeadlineFunction } from './skill-trial-deadline-function.js';
import { createApiRoutes } from './routes.js';

const testDatabaseUrl = (): string =>
  process.env.SECONDLOOP_TEST_DATABASE_URL ??
  'postgres://secondloop:secondloop@127.0.0.1:55432/secondloop';

const DDL = [
  `CREATE TABLE "workbench_drafts" (
    "workspace_id" text NOT NULL, "graph_id" text NOT NULL, "graph" jsonb NOT NULL,
    "blackboard" jsonb NOT NULL, "positions" jsonb DEFAULT '{}'::jsonb NOT NULL,
    "revision" integer DEFAULT 1 NOT NULL, "undo_seq" integer DEFAULT 0 NOT NULL,
    "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT "workbench_drafts_pk" PRIMARY KEY("workspace_id","graph_id")
  )`,
  `CREATE TABLE "workbench_undo" (
    "workspace_id" text NOT NULL, "graph_id" text NOT NULL, "seq" integer NOT NULL,
    "graph" jsonb NOT NULL, "blackboard" jsonb NOT NULL,
    "positions" jsonb DEFAULT '{}'::jsonb NOT NULL, "revision" integer NOT NULL,
    "label" text NOT NULL, "created_at" timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT "workbench_undo_pk" PRIMARY KEY("workspace_id","graph_id","seq")
  )`,
  `CREATE TABLE "skill_versions" (
    "id" text PRIMARY KEY NOT NULL, "workspace_id" text NOT NULL, "graph_id" text NOT NULL,
    "node_id" text NOT NULL, "content_hash" text NOT NULL, "parent_version_id" text,
    "status" text DEFAULT 'candidate' NOT NULL, "origin" text DEFAULT 'auto_evolution' NOT NULL, "skill_id" text, "base_skill_version" text,
    "variant" jsonb, "summary" text, "source_proposal_id" text,
    "created_at" timestamp with time zone DEFAULT now() NOT NULL,
    "activated_at" timestamp with time zone, "retired_at" timestamp with time zone
  )`,
  `CREATE UNIQUE INDEX "skill_versions_content_idx" ON "skill_versions" ("graph_id","node_id","content_hash")`,
  `CREATE TABLE "skill_version_pointers" (
    "workspace_id" text NOT NULL, "graph_id" text NOT NULL, "node_id" text NOT NULL,
    "active_version_id" text, "epoch" integer DEFAULT 0 NOT NULL,
    "evolution_frozen_at" timestamp with time zone,
    "evolution_frozen_until" timestamp with time zone, "evolution_frozen_reason" text,
    "rolled_back_to_version_id" text,
    "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT "skill_version_pointers_pk" PRIMARY KEY("workspace_id","graph_id","node_id")
  )`,
  `CREATE TABLE "skill_version_samples" (
    "id" text PRIMARY KEY NOT NULL, "workspace_id" text NOT NULL, "graph_id" text NOT NULL,
    "node_id" text NOT NULL, "content_hash" text, "version_id" text, "run_id" text NOT NULL,
    "item_key" text DEFAULT '' NOT NULL, "attempt" integer NOT NULL,
    "skill_id" text NOT NULL, "skill_version" text NOT NULL, "outcome" text NOT NULL,
    "failure_category" text, "duration_ms" integer, "prompt_tokens" integer,
    "completion_tokens" integer, "sandbox_seconds" double precision,
    "model_calls" integer, "step_count" integer, "retries" integer, "signals" jsonb,
    "created_at" timestamp with time zone DEFAULT now() NOT NULL
  )`,
  `CREATE UNIQUE INDEX "skill_version_samples_attempt_idx" ON "skill_version_samples" ("run_id","node_id","item_key","attempt")`,
  `CREATE TABLE "skill_version_trials" (
    "id" text PRIMARY KEY NOT NULL, "workspace_id" text NOT NULL, "graph_id" text NOT NULL,
    "node_id" text NOT NULL, "candidate_version_id" text NOT NULL, "baseline_version_id" text,
    "source_run_id" text, "mode" text NOT NULL, "status" text NOT NULL,
    "target_samples" integer NOT NULL, "completed_samples" integer DEFAULT 0 NOT NULL,
    "run_ids" jsonb DEFAULT '[]'::jsonb NOT NULL, "budget" jsonb, "safety" jsonb,
    "created_at" timestamp with time zone DEFAULT now() NOT NULL,
    "started_at" timestamp with time zone, "finished_at" timestamp with time zone
  )`,
  `CREATE TABLE "skill_version_events" (
    "id" text PRIMARY KEY NOT NULL, "workspace_id" text NOT NULL, "graph_id" text NOT NULL,
    "node_id" text NOT NULL, "version_id" text, "baseline_version_id" text,
    "kind" text NOT NULL, "actor" text, "detail" jsonb,
    "created_at" timestamp with time zone DEFAULT now() NOT NULL
  )`,
  `CREATE TABLE "runs" (
    "id" text PRIMARY KEY NOT NULL, "workspace_id" text NOT NULL, "graph_id" text NOT NULL,
    "graph_version" integer NOT NULL, "graph_snapshot" jsonb NOT NULL,
    "blackboard_snapshot" jsonb NOT NULL, "start_node_ids" jsonb, "base_run_id" text,
    "trial_scope" jsonb, "retry_item_keys" jsonb, "frozen_lists" jsonb,
    "model_snapshot" jsonb, "mcp_snapshot" jsonb, "status" text NOT NULL,
    "favorite" boolean DEFAULT false NOT NULL, "locked_at" timestamp with time zone,
    "created_at" timestamp with time zone DEFAULT now() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT now() NOT NULL
  )`,
  `CREATE TABLE "artifacts" (
    "id" text PRIMARY KEY NOT NULL, "workspace_id" text NOT NULL, "run_id" text NOT NULL,
    "node_id" text NOT NULL, "attempt" integer NOT NULL, "input_hash" text NOT NULL,
    "type" text NOT NULL, "summary" text NOT NULL, "storage_uri" text NOT NULL,
    "size_bytes" bigint DEFAULT 0 NOT NULL, "manifest_uri" text, "preview_meta" jsonb,
    "origin" text DEFAULT 'run' NOT NULL, "item_key" text DEFAULT '' NOT NULL,
    "items" jsonb, "partial" boolean DEFAULT false NOT NULL,
    "invalidated" boolean DEFAULT false NOT NULL,
    "created_at" timestamp with time zone DEFAULT now() NOT NULL
  )`,
  `CREATE TABLE "frozen_lists" (
    "id" text PRIMARY KEY NOT NULL, "workspace_id" text NOT NULL, "source_run_id" text NOT NULL,
    "source_node_id" text NOT NULL, "artifact" jsonb NOT NULL,
    "item_count" integer DEFAULT 0 NOT NULL,
    "created_at" timestamp with time zone DEFAULT now() NOT NULL
  )`,
  `CREATE TABLE "run_items" (
    "run_id" text NOT NULL, "node_id" text NOT NULL, "item_key" text NOT NULL,
    "lineage_id" text, "attempt" integer DEFAULT 0 NOT NULL, "state" text NOT NULL,
    "variant_hash" text, "input_hash" text, "error" text,
    "created_at" timestamp with time zone DEFAULT now() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT "run_items_pk" PRIMARY KEY("run_id","node_id","item_key","attempt")
  )`,
  `CREATE TABLE "run_node_auto_release" (
    "run_id" text NOT NULL, "node_id" text NOT NULL,
    "enabled" boolean DEFAULT false NOT NULL,
    "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT "run_node_auto_release_pk" PRIMARY KEY("run_id","node_id")
  )`,
];

async function withDb<T>(run: (db: PgDatabase<any>) => Promise<T>): Promise<T> {
  const schema = `db_test_${randomUUID().replaceAll('-', '')}`;
  const client = postgres(testDatabaseUrl(), { max: 1 });
  try {
    await client.unsafe(`CREATE SCHEMA "${schema}"`);
    await client.unsafe(`SET search_path TO "${schema}"`);
    for (const statement of DDL) await client.unsafe(statement);
    return await run(drizzle(client) as unknown as PgDatabase<any>);
  } finally {
    await client.unsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await client.end({ timeout: 5 });
  }
}

const PORT = (slot: string): PortSpec => ({
  slot,
  label: slot,
  required: true,
  dataType: { media: 'markdown', cardinality: 'single' },
});

function pkg(tag: string, allowedTools: string[] = ['read_file']): SkillVariantPackage {
  const markdown = [
    '---',
    'name: writer',
    'description: Writes a note',
    'allowedTools:',
    ...allowedTools.map((tool) => `  - ${tool}`),
    '---',
    '',
    `# Writer ${tag}`,
    '',
    `Body ${tag}.`,
  ].join('\n');
  return { skillMarkdown: markdown, scripts: { 'collect.mjs': `console.log('${tag}');` } };
}

function variantOverride(nodeId: string, variant: SkillVariantPackage) {
  return {
    baseSkillId: 'writer',
    baseSkillVersion: '1.0.0',
    variantId: `${nodeId}-variant`,
    skillMarkdown: variant.skillMarkdown,
    scripts: { ...variant.scripts },
    inputs: [PORT('topic')],
    outputs: [PORT('result')],
  };
}

function graphWith(
  nodeId: string,
  variant: SkillVariantPackage,
  opts: { elementEdge?: boolean } = {},
): GraphIR {
  const step: StepNode = {
    id: nodeId,
    nodeType: 'step',
    label: 'Write',
    kind: 'skill',
    executionTier: 'agentic',
    skillRef: {
      skillId: 'writer',
      skillVersion: '1.0.0',
      variant: variantOverride(nodeId, variant),
    },
    inputs: [PORT('topic')],
    outputs: [PORT('result')],
    config: {},
    budget: { maxTokens: 2048 },
  };
  const artifact = (id: string, label: string): ArtifactNode => ({
    id,
    nodeType: 'artifact',
    label,
    dataType: { media: 'markdown', cardinality: 'single' },
  });
  const edges: BipartiteEdge[] = [
    {
      id: 'e-in',
      source: 'a-in',
      target: nodeId,
      direction: 'artifact_to_step',
      slot: 'topic',
      kind: 'data',
      ...(opts.elementEdge === true ? { fanout: 'element' as const } : {}),
    },
    {
      id: 'e-out',
      source: nodeId,
      target: 'a-out',
      direction: 'step_to_artifact',
      slot: 'result',
      kind: 'data',
    },
  ];
  return {
    graphId: 'g-1',
    version: 1,
    blackboardSchemaVersion: 1,
    nodes: [artifact('a-in', 'Input'), step, artifact('a-out', 'Output')],
    edges,
  };
}

const WORKSPACE = 'ws-1';
const GRAPH = 'g-1';
const NODE = 's-1';
const BLACKBOARD = { version: 1, contentHash: 'h', entries: {}, assetUris: {} } as const;

interface Harness {
  deps: Dependencies;
  workbench: ReturnType<typeof createWorkbenchStore>;
  triggerRun: ReturnType<typeof vi.fn>;
  inngestSend: ReturnType<typeof vi.fn>;
}

async function seedHarness(
  db: PgDatabase<any>,
  opts: { base?: SkillVariantPackage; elementEdge?: boolean } = {},
): Promise<Harness> {
  const base = opts.base ?? pkg('base');
  const workbench = createWorkbenchStore(db);
  await workbench.save({
    workspaceId: WORKSPACE,
    graphId: GRAPH,
    graph: graphWith(NODE, base, {
      ...(opts.elementEdge === undefined ? {} : { elementEdge: opts.elementEdge }),
    }),
    blackboard: BLACKBOARD,
    positions: {},
    pushUndo: false,
  });
  const triggerRun = vi.fn(async () => undefined);
  const inngestSend = vi.fn(async (_event: unknown) => undefined);
  const deps = {
    config: { workspaceId: WORKSPACE, skillsRoot: '/tmp/sl-110-nonexistent-skills' },
    db,
    workbench,
    durableRunner: { runner: { triggerRun } },
    scheduler: {
      kind: 'local',
      runtime: {
        kind: 'local',
        defineFunction: (config: unknown, handler: unknown) => ({
          id: (config as { id: string }).id,
          config,
          handler,
        }),
        send: async (event: unknown) => {
          await inngestSend(event);
          return { ids: [] };
        },
        start: async () => {},
        stop: async () => {},
        registerServe: () => () => new Response('{}'),
      },
      mountRoutes: () => {},
      start: () => {},
      stop: () => {},
    },
  } as unknown as Dependencies;
  return { deps, workbench, triggerRun, inngestSend };
}

async function registerCandidate(
  h: Harness,
  variant: SkillVariantPackage,
): Promise<{ id: string; contentHash: string }> {
  const draft = await h.workbench.load(WORKSPACE, GRAPH);
  const node = draft?.graph.nodes.find((entry) => entry.id === NODE) as StepNode;
  const registered = await registerVersionCandidate(h.deps, {
    workspaceId: WORKSPACE,
    graphId: GRAPH,
    nodeId: NODE,
    variant,
    node,
  });
  return { id: registered.version.id, contentHash: registered.version.contentHash };
}

describe('Issue #110 A3: controlled skill version trials', () => {
  it('dispatches a shadow child run with baseRunId/frozenLists/TrialScope/auto-release and candidate variant without touching the draft', async () => {
    await withDb(async (db) => {
      const base = pkg('base');
      const candidate = pkg('candidate');
      const h = await seedHarness(db, { base, elementEdge: true });
      const sourceGraph = graphWith(NODE, base, { elementEdge: true });
      await db.insert(runs).values({
        id: 'run-base',
        workspaceId: WORKSPACE,
        graphId: GRAPH,
        graphVersion: 1,
        graphSnapshot: sourceGraph,
        blackboardSnapshot: BLACKBOARD,
        status: 'succeeded',
      });
      await db.insert(artifacts).values({
        id: 'art-in',
        workspaceId: WORKSPACE,
        runId: 'run-base',
        nodeId: 'a-in',
        attempt: 1,
        inputHash: 'hash-in',
        type: 'markdown',
        summary: 'Input list',
        storageUri: 'sl://local/input',
        sizeBytes: 10,
        items: [{ elementId: 'item-1', title: 'Item 1' }],
      });
      const version = await registerCandidate(h, candidate);

      const result = await createSkillVersionTrial(h.deps, {
        graphId: GRAPH,
        nodeId: NODE,
        candidateVersionId: version.id,
        mode: 'shadow',
        sourceRunId: 'run-base',
        itemKey: 'item-1',
      });
      expect(result.runId).toBeDefined();
      expect(result.trial).toMatchObject({
        graphId: GRAPH,
        nodeId: NODE,
        mode: 'shadow',
        status: 'running',
        targetSamples: 1,
        completedSamples: 0,
      });
      expect(result.trial.runIds).toEqual([result.runId]);

      expect(h.triggerRun).toHaveBeenCalledTimes(1);
      const args = h.triggerRun.mock.calls[0]![0] as Record<string, unknown>;
      expect(args['runId']).toBe(result.runId);
      expect(args['baseRunId']).toBe('run-base');
      expect(args['startNodeIds']).toEqual([NODE]);
      expect(args['scope']).toBe('single');
      expect(args['trialScope']).toEqual({ mode: 'specific', itemKeys: ['item-1'] });
      expect(args['itemSeedKeys']).toEqual(['item-1']);
      const frozen = args['frozenLists'] as Record<string, string>;
      expect(Object.keys(frozen)).toEqual(['a-in']);
      const frozenRow = (
        await db.select().from(frozenLists).where(eq(frozenLists.id, frozen['a-in']!))
      )[0]!;
      expect(frozenRow.sourceRunId).toBe('run-base');
      const snapshot = args['graphSnapshot'] as GraphIR;
      const step = snapshot.nodes.find((node) => node.id === NODE) as StepNode;
      expect(step.skillRef?.variant?.skillMarkdown ?? '').toBe(candidate.skillMarkdown);
      expect(step.skillRef?.variant?.scripts ?? '').toEqual(candidate.scripts);

      const autoRelease = await db.select().from(runNodeAutoRelease);
      expect(autoRelease).toHaveLength(1);
      expect(autoRelease[0]).toMatchObject({
        runId: result.runId,
        nodeId: NODE,
        enabled: true,
      });

      // Draft and active pointer are untouched.
      const draft = await h.workbench.load(WORKSPACE, GRAPH);
      const draftStep = draft?.graph.nodes.find((node) => node.id === NODE) as StepNode;
      expect(draftStep.skillRef?.variant?.skillMarkdown ?? '').toBe(base.skillMarkdown);
      expect(await db.select().from(skillVersionPointers)).toHaveLength(0);
      const versionRow = (await db.select().from(skillVersions).where(eq(skillVersions.id, version.id)))[0]!;
      expect(versionRow.status).toBe('trial');
      const events = await db.select().from(skillVersionEvents);
      expect(events.some((event) => event.kind === 'trial_started')).toBe(true);
    });
  });

  it('rejects an ineligible candidate before inserting a trial or triggering any run', async () => {
    await withDb(async (db) => {
      const base = pkg('base');
      const unsafe = pkg('unsafe', ['browser_goto']);
      const h = await seedHarness(db, { base });
      const version = await registerCandidate(h, unsafe);

      const error = await startSkillVersionTrial(h.deps, {
        graphId: GRAPH,
        nodeId: NODE,
        candidateVersionId: version.id,
        mode: 'shadow',
        sourceRunId: 'run-base',
        itemKey: 'item-1',
      }).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(TrialIneligibleError);
      expect((error as TrialIneligibleError).reasons.join('\n')).toContain('browser_goto');
      expect(h.triggerRun).not.toHaveBeenCalled();
      expect(await db.select().from(skillVersionTrials)).toHaveLength(0);
    });
  });

  it('claims nextN canary slots atomically (over-capacity runs keep the base snapshot)', async () => {
    await withDb(async (db) => {
      const base = pkg('base');
      const candidate = pkg('candidate');
      const h = await seedHarness(db, { base });
      const version = await registerCandidate(h, candidate);

      const started = await startSkillVersionTrial(h.deps, {
        graphId: GRAPH,
        nodeId: NODE,
        candidateVersionId: version.id,
        mode: 'nextN',
        sampleN: 1,
      });
      expect(started.trial.mode).toBe('nextN');
      expect(started.trial.targetSamples).toBe(1);
      expect(started.trial.runIds).toEqual([]);
      const versionRow = (await db.select().from(skillVersions).where(eq(skillVersions.id, version.id)))[0]!;
      expect(versionRow.status).toBe('canary');
      expect((await db.select().from(skillVersionEvents)).some((e) => e.kind === 'canary_started')).toBe(true);

      const first = await injectNextNCanaryForRun(h.deps, {
        workspaceId: WORKSPACE,
        graphId: GRAPH,
        runId: 'run-a',
        graph: graphWith(NODE, base),
      });
      expect(first.claimedTrialIds).toEqual([started.trial.id]);
      const firstStep = first.graph.nodes.find((node) => node.id === NODE) as StepNode;
      expect(firstStep.skillRef?.variant?.skillMarkdown ?? '').toBe(candidate.skillMarkdown);

      const second = await injectNextNCanaryForRun(h.deps, {
        workspaceId: WORKSPACE,
        graphId: GRAPH,
        runId: 'run-b',
        graph: graphWith(NODE, base),
      });
      expect(second.claimedTrialIds).toEqual([]);
      const secondStep = second.graph.nodes.find((node) => node.id === NODE) as StepNode;
      expect(secondStep.skillRef?.variant?.skillMarkdown ?? '').toBe(base.skillMarkdown);

      const trialRow = (
        await db.select().from(skillVersionTrials).where(eq(skillVersionTrials.id, started.trial.id))
      )[0]!;
      expect(trialRow.runIds).toEqual(['run-a']);
    });
  });

  it('expires nextN trials older than 24h without injecting or promoting', async () => {
    await withDb(async (db) => {
      const base = pkg('base');
      const candidate = pkg('candidate');
      const h = await seedHarness(db, { base });
      const version = await registerCandidate(h, candidate);
      const old = new Date(Date.now() - CANARY_MAX_AGE_MS - 60_000);
      await db.insert(skillVersionTrials).values({
        id: 'trial-old',
        workspaceId: WORKSPACE,
        graphId: GRAPH,
        nodeId: NODE,
        candidateVersionId: version.id,
        mode: 'nextN',
        status: 'running',
        targetSamples: 5,
        completedSamples: 0,
        runIds: [],
        createdAt: old,
        startedAt: old,
      });

      const injected = await injectNextNCanaryForRun(h.deps, {
        workspaceId: WORKSPACE,
        graphId: GRAPH,
        runId: 'run-late',
        graph: graphWith(NODE, base),
      });
      expect(injected.claimedTrialIds).toEqual([]);
      const injectedStep = injected.graph.nodes.find((node) => node.id === NODE) as StepNode;
      expect(injectedStep.skillRef?.variant?.skillMarkdown ?? '').toBe(base.skillMarkdown);
      const row = (
        await db.select().from(skillVersionTrials).where(eq(skillVersionTrials.id, 'trial-old'))
      )[0]!;
      expect(row.status).toBe('expired');
      expect(row.finishedAt).toBeInstanceOf(Date);
      expect(row.runIds).toEqual([]);
      // Never promoted: no pointer row was created.
      expect(await db.select().from(skillVersionPointers)).toHaveLength(0);
    });
  });

  it('reconciles completed samples and finalizes a passed trial with a candidate-vs-baseline comparison', async () => {
    await withDb(async (db) => {
      const candidate = pkg('candidate');
      const baseline = pkg('baseline');
      const h = await seedHarness(db, { base: baseline });
      const candidateVersion = await registerCandidate(h, candidate);
      const baselineVersion = await registerCandidate(h, baseline);

      await db.insert(skillVersionTrials).values({
        id: 'trial-pass',
        workspaceId: WORKSPACE,
        graphId: GRAPH,
        nodeId: NODE,
        candidateVersionId: candidateVersion.id,
        baselineVersionId: baselineVersion.id,
        mode: 'shadow',
        status: 'running',
        targetSamples: 2,
        completedSamples: 0,
        runIds: ['run-a', 'run-b'],
        createdAt: new Date(),
        startedAt: new Date(),
      });
      await db.insert(skillVersionSamples).values([
        {
          id: 'svs-base-1',
          workspaceId: WORKSPACE,
          graphId: GRAPH,
          nodeId: NODE,
          versionId: baselineVersion.id,
          runId: 'run-base-1',
          attempt: 1,
          skillId: 'writer',
          skillVersion: '1.0.0',
          outcome: 'succeeded',
          durationMs: 1000,
          modelCalls: 2,
          createdAt: new Date(Date.now() - 10_000),
        },
        {
          id: 'svs-cand-1',
          workspaceId: WORKSPACE,
          graphId: GRAPH,
          nodeId: NODE,
          versionId: candidateVersion.id,
          runId: 'run-a',
          attempt: 1,
          skillId: 'writer',
          skillVersion: '1.0.0',
          outcome: 'succeeded',
          durationMs: 800,
          modelCalls: 2,
          createdAt: new Date(),
        },
        {
          id: 'svs-cand-2',
          workspaceId: WORKSPACE,
          graphId: GRAPH,
          nodeId: NODE,
          versionId: candidateVersion.id,
          runId: 'run-b',
          attempt: 1,
          skillId: 'writer',
          skillVersion: '1.0.0',
          outcome: 'succeeded',
          durationMs: 900,
          modelCalls: 2,
          createdAt: new Date(Date.now() + 1000),
        },
      ]);

      const result = await reconcileTrialProgress(h.deps, 'trial-pass');
      expect(result.changed).toBe(true);
      expect(result.trial.completedSamples).toBe(2);
      expect(result.trial.status).toBe('succeeded');
      expect(result.trial.finishedAt).toBeDefined();
      expect(result.comparison).toMatchObject({
        mode: 'shadow',
        candidate: {
          versionId: candidateVersion.id,
          sampleCount: 2,
          successCount: 2,
          successRate: 1,
        },
        baseline: {
          versionId: baselineVersion.id,
          sampleCount: 1,
          successCount: 1,
          successRate: 1,
        },
        successRateDelta: 0,
      });
      const events = await db.select().from(skillVersionEvents);
      expect(events.some((event) => event.kind === 'trial_passed')).toBe(true);
      const passedEvent = events.find((event) => event.kind === 'trial_passed')!;
      expect(passedEvent.detail).toMatchObject({
        trialId: 'trial-pass',
        status: 'succeeded',
        comparison: result.comparison,
      });
      // No auto promotion: pointer table stays empty.
      expect(await db.select().from(skillVersionPointers)).toHaveLength(0);
      const versionRow = (
        await db.select().from(skillVersions).where(eq(skillVersions.id, candidateVersion.id))
      )[0]!;
      expect(versionRow.status).toBe('candidate');
      const recomputed = await computeTrialComparison(
        h.deps,
        (await db.select().from(skillVersionTrials).where(eq(skillVersionTrials.id, 'trial-pass')))[0]!,
      );
      expect(recomputed.candidate.successRate).toBe(1);
      const again = await reconcileTrialProgress(h.deps, 'trial-pass');
      expect(again.changed).toBe(false);
      expect(again.comparison?.candidate.successRate).toBe(1);
    });
  });

  it('finalizes a failed trial when the candidate regresses versus baseline', async () => {
    await withDb(async (db) => {
      const candidate = pkg('candidate');
      const baseline = pkg('baseline');
      const h = await seedHarness(db, { base: baseline });
      const candidateVersion = await registerCandidate(h, candidate);
      const baselineVersion = await registerCandidate(h, baseline);
      await db.insert(skillVersionTrials).values({
        id: 'trial-fail',
        workspaceId: WORKSPACE,
        graphId: GRAPH,
        nodeId: NODE,
        candidateVersionId: candidateVersion.id,
        baselineVersionId: baselineVersion.id,
        mode: 'shadow',
        status: 'running',
        targetSamples: 1,
        completedSamples: 0,
        runIds: ['run-f'],
        createdAt: new Date(),
        startedAt: new Date(),
      });
      await db.insert(skillVersionSamples).values([
        {
          id: 'svs-base-f',
          workspaceId: WORKSPACE,
          graphId: GRAPH,
          nodeId: NODE,
          versionId: baselineVersion.id,
          runId: 'run-base-f',
          attempt: 1,
          skillId: 'writer',
          skillVersion: '1.0.0',
          outcome: 'succeeded',
          durationMs: 1000,
          modelCalls: 2,
          createdAt: new Date(Date.now() - 5000),
        },
        {
          id: 'svs-cand-f',
          workspaceId: WORKSPACE,
          graphId: GRAPH,
          nodeId: NODE,
          versionId: candidateVersion.id,
          runId: 'run-f',
          attempt: 1,
          skillId: 'writer',
          skillVersion: '1.0.0',
          outcome: 'failed',
          failureCategory: 'script_error',
          durationMs: 1000,
          modelCalls: 2,
          createdAt: new Date(),
        },
      ]);
      const result = await reconcileTrialProgress(h.deps, 'trial-fail');
      expect(result.trial.status).toBe('failed');
      expect(result.trial.completedSamples).toBe(1);
      expect(result.comparison?.candidate.successRate).toBe(0);
      expect(result.comparison?.successRateDelta).toBe(-1);
      const events = await db.select().from(skillVersionEvents);
      expect(events.some((event) => event.kind === 'trial_failed')).toBe(true);
      expect(await db.select().from(skillVersionPointers)).toHaveLength(0);
    });
  });

  it('stops an over-budget trial, aborts in-flight runs and never promotes', async () => {
    await withDb(async (db) => {
      const candidate = pkg('candidate');
      const h = await seedHarness(db, { base: pkg('base') });
      const version = await registerCandidate(h, candidate);
      await db.insert(runs).values({
        id: 'run-budget',
        workspaceId: WORKSPACE,
        graphId: GRAPH,
        graphVersion: 1,
        graphSnapshot: graphWith(NODE, candidate),
        blackboardSnapshot: BLACKBOARD,
        status: 'running',
      });
      await db.insert(skillVersionTrials).values({
        id: 'trial-budget',
        workspaceId: WORKSPACE,
        graphId: GRAPH,
        nodeId: NODE,
        candidateVersionId: version.id,
        mode: 'shadow',
        status: 'running',
        targetSamples: 5,
        completedSamples: 0,
        runIds: ['run-budget'],
        budget: {
          maxWallMs: 10 * 60 * 1000,
          maxTokensPerRun: TRIAL_MAX_TOKENS_PER_RUN,
          maxModelCalls: 30,
          maxSandboxSeconds: 300,
        },
        createdAt: new Date(),
        startedAt: new Date(),
      });
      await db.insert(skillVersionSamples).values({
        id: 'svs-over-budget',
        workspaceId: WORKSPACE,
        graphId: GRAPH,
        nodeId: NODE,
        versionId: version.id,
        runId: 'run-budget',
        attempt: 1,
        skillId: 'writer',
        skillVersion: '1.0.0',
        outcome: 'succeeded',
        promptTokens: TRIAL_MAX_TOKENS_PER_RUN + 1,
        completionTokens: 0,
        modelCalls: 2,
        createdAt: new Date(),
      });

      const result = await reconcileTrialProgress(h.deps, 'trial-budget');
      expect(result.trial.status).toBe('budget_exceeded');
      expect(result.trial.completedSamples).toBe(1);
      const runRow = (await db.select().from(runs).where(eq(runs.id, 'run-budget')))[0]!;
      expect(runRow.status).toBe('aborted');
      expect(h.inngestSend).toHaveBeenCalledWith({
        name: RUN_ABORTED_EVENT,
        data: { runId: 'run-budget' },
      });
      const events = await db.select().from(skillVersionEvents);
      expect(events.some((event) => event.kind === 'trial_failed')).toBe(true);
      expect(await db.select().from(skillVersionPointers)).toHaveLength(0);
      expect(
        (await db.select().from(skillVersions).where(eq(skillVersions.id, version.id)))[0]!.status,
      ).toBe('candidate');
    });
  });

  it('times out a trial past the wall-clock budget', async () => {
    await withDb(async (db) => {
      const h = await seedHarness(db, { base: pkg('base') });
      const version = await registerCandidate(h, pkg('candidate'));
      const old = new Date(Date.now() - 11 * 60 * 1000);
      await db.insert(skillVersionTrials).values({
        id: 'trial-wall',
        workspaceId: WORKSPACE,
        graphId: GRAPH,
        nodeId: NODE,
        candidateVersionId: version.id,
        mode: 'shadow',
        status: 'running',
        targetSamples: 3,
        completedSamples: 0,
        runIds: [],
        createdAt: old,
        startedAt: old,
      });
      const result = await reconcileTrialProgress(h.deps, 'trial-wall');
      expect(result.trial.status).toBe('timed_out');
      expect(result.trial.finishedAt).toBeDefined();
      const events = await db.select().from(skillVersionEvents);
      expect(
        events.some(
          (event) =>
            event.kind === 'trial_failed' &&
            (event.detail as { status?: string } | null)?.status === 'timed_out',
        ),
      ).toBe(true);
      expect(await db.select().from(skillVersionPointers)).toHaveLength(0);
    });
  });

  it('registers the skill-trial-deadline Inngest function and reconciles active trials from it', async () => {
    await withDb(async (db) => {
      const h = await seedHarness(db, { base: pkg('base') });
      const version = await registerCandidate(h, pkg('candidate'));
      const old = new Date(Date.now() - 11 * 60 * 1000);
      await db.insert(skillVersionTrials).values({
        id: 'trial-deadline',
        workspaceId: WORKSPACE,
        graphId: GRAPH,
        nodeId: NODE,
        candidateVersionId: version.id,
        mode: 'shadow',
        status: 'running',
        targetSamples: 1,
        completedSamples: 0,
        runIds: [],
        createdAt: old,
        startedAt: old,
      });
      let capturedConfig: unknown;
      let handler:
        | ((args: {
            event?: { data?: unknown };
            step?: { run: <T>(id: string, fn: () => Promise<T>) => Promise<T> };
          }) => Promise<unknown>)
        | undefined;
      const depsWithFn = {
        ...h.deps,
        scheduler: {
          ...(h.deps.scheduler as object),
          runtime: {
            ...(h.deps.scheduler?.runtime as object),
            defineFunction: (config: unknown, fn: typeof handler) => {
              capturedConfig = config;
              handler = fn;
              return { id: (config as { id: string }).id, config, handler: fn };
            },
          },
        },
      } as unknown as Dependencies;
      const fn = createSkillTrialDeadlineFunction(depsWithFn);
      expect(fn).toBeDefined();
      expect(capturedConfig).toMatchObject({
        id: 'skill-trial-deadline',
        triggers: expect.arrayContaining([{ event: 'secondloop/skill.trial.deadline' }]),
      });
      const result = await handler?.({
        event: { data: {} },
        step: { run: async (_id, work) => await work() },
      });
      expect(result).toMatchObject({ status: 'checked', checked: 1, updated: 1 });
      const row = (
        await db.select().from(skillVersionTrials).where(eq(skillVersionTrials.id, 'trial-deadline'))
      )[0]!;
      expect(row.status).toBe('timed_out');
      expect(toSkillVersionTrialView(row).status).toBe('timed_out');
    });
  });
});


describe('Issue #110 A3: POST /runs nextN canary injection', () => {
  it('injects the candidate only into runs that win an atomic slot (rerun/sample-trial never call it)', async () => {
    await withDb(async (db) => {
      const base = pkg('base');
      const candidate = pkg('candidate');
      const h = await seedHarness(db, { base });
      const version = await registerCandidate(h, candidate);
      const started = await startSkillVersionTrial(h.deps, {
        graphId: GRAPH,
        nodeId: NODE,
        candidateVersionId: version.id,
        mode: 'nextN',
        sampleN: 1,
      });
      const triggerRun = vi.fn(async (_params: Record<string, unknown>) => undefined);
      const deps = {
        ...h.deps,
        auth: {
          verifyRequest: async () => ({ actorId: 'operator', workspaceId: WORKSPACE, role: 'owner' }),
        },
        durableRunner: { runner: { triggerRun } },
        catalog: {
          listProviders: async () => [
            {
              id: 'p-default',
              name: '默认渠道',
              protocol: 'openai',
              baseUrl: '',
              hasApiKey: true,
              enabled: true,
              sortOrder: 0,
              source: 'db',
              modelCounts: { llm: 1, image: 0, tts: 0, asr: 0, video: 0 },
              createdAt: '2026-01-01T00:00:00.000Z',
              updatedAt: '2026-01-01T00:00:00.000Z',
            },
          ],
          listModels: async () => [
            {
              id: 'm-default',
              providerId: 'p-default',
              providerName: '默认渠道',
              modelKey: 'gpt-4o-mini',
              displayName: 'GPT-4o mini',
              kind: 'llm',
              protocol: 'openai',
              protocolInherited: true,
              capabilities: {
                vision: 'unknown',
                toolCall: true,
                reasoning: { supported: false, tiers: [] },
                inputModalities: ['text'],
                outputModalities: ['text'],
              },
              defaults: {},
              visionState: 'unknown',
              enabled: true,
              sortOrder: 0,
              source: 'db',
            },
          ],
          readDefaults: async () => ({ llmModelId: 'm-default' }),
          ready: async (refs: string[]) => refs.map((ref) => ({ ref, ok: true })),
        },
      } as unknown as Dependencies;
      const app = createApiRoutes(deps);

      const firstRes = await app.request(
        new Request('http://127.0.0.1/runs', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ graphId: GRAPH }),
        }),
      );
      expect(firstRes.status).toBe(201);
      const firstBody = (await firstRes.json()) as { runId: string };
      expect(triggerRun).toHaveBeenCalledTimes(1);
      const firstArgs = triggerRun.mock.calls[0]![0] as Record<string, unknown>;
      const firstSnapshot = firstArgs['graphSnapshot'] as GraphIR;
      const firstStep = firstSnapshot.nodes.find((node) => node.id === NODE) as StepNode;
      expect(firstStep.skillRef?.variant?.skillMarkdown ?? '').toBe(candidate.skillMarkdown);

      const trialAfterFirst = (
        await db.select().from(skillVersionTrials).where(eq(skillVersionTrials.id, started.trial.id))
      )[0]!;
      expect(trialAfterFirst.runIds).toEqual([firstBody.runId]);

      const secondRes = await app.request(
        new Request('http://127.0.0.1/runs', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ graphId: GRAPH }),
        }),
      );
      expect(secondRes.status).toBe(201);
      expect(triggerRun).toHaveBeenCalledTimes(2);
      const secondArgs = triggerRun.mock.calls[1]![0] as Record<string, unknown>;
      const secondSnapshot = secondArgs['graphSnapshot'] as GraphIR;
      const secondStep = secondSnapshot.nodes.find((node) => node.id === NODE) as StepNode;
      expect(secondStep.skillRef?.variant?.skillMarkdown ?? '').toBe(base.skillMarkdown);
      const trialAfterSecond = (
        await db.select().from(skillVersionTrials).where(eq(skillVersionTrials.id, started.trial.id))
      )[0]!;
      expect(trialAfterSecond.runIds).toEqual([firstBody.runId]);
    });
  });
});

describe('Issue #110 rework: nextN lifetime, scoped comparison and shadow default items', () => {
  it('does not kill a nextN canary at the 10-minute shadow wall-clock', async () => {
    await withDb(async (db) => {
      const h = await seedHarness(db, { base: pkg('base') });
      const version = await registerCandidate(h, pkg('candidate'));
      const old = new Date(Date.now() - 11 * 60 * 1000);
      await db.insert(skillVersionTrials).values({
        id: 'trial-nextn-11m',
        workspaceId: WORKSPACE,
        graphId: GRAPH,
        nodeId: NODE,
        candidateVersionId: version.id,
        mode: 'nextN',
        status: 'running',
        targetSamples: 5,
        completedSamples: 0,
        runIds: [],
        createdAt: old,
        startedAt: old,
      });
      const result = await reconcileTrialProgress(h.deps, 'trial-nextn-11m');
      expect(result.trial.status).toBe('running');
      expect(result.changed).toBe(false);
      expect(
        (await db.select().from(skillVersionEvents)).some(
          (event) => event.kind === 'trial_failed' || event.kind === 'trial_passed',
        ),
      ).toBe(false);
    });
  });

  it('computes candidate comparison only from this trial runIds, never historical samples', async () => {
    await withDb(async (db) => {
      const h = await seedHarness(db, { base: pkg('base') });
      const version = await registerCandidate(h, pkg('candidate'));
      const now = Date.now();
      const historical: Array<typeof skillVersionSamples.$inferInsert> = Array.from(
        { length: 10 },
        (_, index) => ({
        id: `hist-${index}`,
        workspaceId: WORKSPACE,
        graphId: GRAPH,
        nodeId: NODE,
        versionId: version.id,
        runId: `run-history-${index}`,
        attempt: 1,
        skillId: 'writer',
        skillVersion: '1.0.0',
          outcome: 'succeeded',
          createdAt: new Date(now - 60_000 - index),
        }),
      );
      await db.insert(skillVersionSamples).values([
        ...historical,
        {
          id: 'trial-noise-fail',
          workspaceId: WORKSPACE,
          graphId: GRAPH,
          nodeId: NODE,
          versionId: version.id,
          runId: 'run-trial',
          attempt: 1,
          skillId: 'writer',
          skillVersion: '1.0.0',
          outcome: 'failed',
          failureCategory: 'script_error',
          createdAt: new Date(now),
        },
      ]);
      await db.insert(skillVersionTrials).values({
        id: 'trial-scoped',
        workspaceId: WORKSPACE,
        graphId: GRAPH,
        nodeId: NODE,
        candidateVersionId: version.id,
        mode: 'shadow',
        status: 'running',
        targetSamples: 1,
        completedSamples: 0,
        runIds: ['run-trial'],
        createdAt: new Date(now),
        startedAt: new Date(now),
      });
      const result = await reconcileTrialProgress(h.deps, 'trial-scoped');
      expect(result.trial.status).toBe('failed');
      expect(result.comparison?.candidate).toMatchObject({ sampleCount: 1, successCount: 0 });
      expect(result.comparison?.candidate.successRate).toBe(0);
    });
  });

  it('dedupes retry attempts per (runId,itemKey) and ignores noise/aborted samples', async () => {
    await withDb(async (db) => {
      const h = await seedHarness(db, { base: pkg('base') });
      const version = await registerCandidate(h, pkg('candidate'));
      const now = Date.now();
      await db.insert(skillVersionSamples).values([
        {
          id: 'attempt-1',
          workspaceId: WORKSPACE,
          graphId: GRAPH,
          nodeId: NODE,
          versionId: version.id,
          runId: 'run-retry',
          itemKey: 'item-1',
          attempt: 1,
          skillId: 'writer',
          skillVersion: '1.0.0',
          outcome: 'failed',
          failureCategory: 'script_error',
          createdAt: new Date(now - 1000),
        },
        {
          id: 'attempt-2',
          workspaceId: WORKSPACE,
          graphId: GRAPH,
          nodeId: NODE,
          versionId: version.id,
          runId: 'run-retry',
          itemKey: 'item-1',
          attempt: 2,
          skillId: 'writer',
          skillVersion: '1.0.0',
          outcome: 'succeeded',
          createdAt: new Date(now),
        },
        {
          id: 'noise',
          workspaceId: WORKSPACE,
          graphId: GRAPH,
          nodeId: NODE,
          versionId: version.id,
          runId: 'run-retry',
          itemKey: 'item-2',
          attempt: 1,
          skillId: 'writer',
          skillVersion: '1.0.0',
          outcome: 'failed',
          failureCategory: 'upstream_noise',
          createdAt: new Date(now),
        },
      ]);
      await db.insert(skillVersionTrials).values({
        id: 'trial-dedupe',
        workspaceId: WORKSPACE,
        graphId: GRAPH,
        nodeId: NODE,
        candidateVersionId: version.id,
        mode: 'shadow',
        status: 'running',
        targetSamples: 1,
        completedSamples: 0,
        runIds: ['run-retry'],
        createdAt: new Date(now),
        startedAt: new Date(now),
      });
      const result = await reconcileTrialProgress(h.deps, 'trial-dedupe');
      expect(result.trial.completedSamples).toBe(1);
      expect(result.trial.status).toBe('succeeded');
      expect(result.comparison?.candidate).toMatchObject({ sampleCount: 1, successCount: 1 });
    });
  });

  it('injects nextN only into nodes reachable from explicit starts and releases failed slots', async () => {
    await withDb(async (db) => {
      const base = pkg('base');
      const candidate = pkg('candidate');
      const h = await seedHarness(db, { base });
      const version = await registerCandidate(h, candidate);
      const started = await startSkillVersionTrial(h.deps, {
        graphId: GRAPH,
        nodeId: NODE,
        candidateVersionId: version.id,
        mode: 'nextN',
        sampleN: 1,
      });
      const unreachable = await injectNextNCanaryForRun(h.deps, {
        workspaceId: WORKSPACE,
        graphId: GRAPH,
        runId: 'run-unreachable',
        graph: graphWith(NODE, base),
        startNodeIds: ['a-out'],
      });
      expect(unreachable.claimedTrialIds).toEqual([]);

      const claimed = await injectNextNCanaryForRun(h.deps, {
        workspaceId: WORKSPACE,
        graphId: GRAPH,
        runId: 'run-reachable',
        graph: graphWith(NODE, base),
        startNodeIds: ['a-in'],
      });
      expect(claimed.claimedTrialIds).toEqual([started.trial.id]);
      let row = (
        await db.select().from(skillVersionTrials).where(eq(skillVersionTrials.id, started.trial.id))
      )[0]!;
      expect(row.runIds).toEqual(['run-reachable']);

      await releaseNextNCanaryRun(h.deps, {
        workspaceId: WORKSPACE,
        graphId: GRAPH,
        runId: 'run-reachable',
      });
      row = (
        await db.select().from(skillVersionTrials).where(eq(skillVersionTrials.id, started.trial.id))
      )[0]!;
      expect(row.runIds).toEqual([]);
    });
  });

  it('derives shadow itemKeys from run_items when itemKey/itemKeys are omitted', async () => {
    await withDb(async (db) => {
      const base = pkg('base');
      const candidate = pkg('candidate');
      const h = await seedHarness(db, { base, elementEdge: true });
      const sourceGraph = graphWith(NODE, base, { elementEdge: true });
      await db.insert(runs).values({
        id: 'run-items',
        workspaceId: WORKSPACE,
        graphId: GRAPH,
        graphVersion: 1,
        graphSnapshot: sourceGraph,
        blackboardSnapshot: BLACKBOARD,
        status: 'succeeded',
      });
      await db.insert(artifacts).values({
        id: 'art-items',
        workspaceId: WORKSPACE,
        runId: 'run-items',
        nodeId: 'a-in',
        attempt: 1,
        inputHash: 'hash-items',
        type: 'markdown',
        summary: 'Items',
        storageUri: 'sl://local/items',
        sizeBytes: 10,
        items: [{ elementId: 'item-1', title: 'Item 1' }],
      });
      await db.insert(runItems).values(
        ['item-1', 'item-2', 'item-3'].map((itemKey) => ({
          runId: 'run-items',
          nodeId: NODE,
          itemKey,
          attempt: 0,
          state: 'succeeded',
        })),
      );
      const version = await registerCandidate(h, candidate);
      const started = await createSkillVersionTrial(h.deps, {
        graphId: GRAPH,
        nodeId: NODE,
        candidateVersionId: version.id,
        mode: 'shadow',
        sourceRunId: 'run-items',
      });
      expect(started.trial.targetSamples).toBe(TRIAL_DEFAULT_SAMPLE_N);
      const args = h.triggerRun.mock.calls[0]![0] as Record<string, unknown>;
      expect(args['trialScope']).toEqual({
        mode: 'specific',
        itemKeys: ['item-1', 'item-2', 'item-3'],
      });
      expect(args['itemSeedKeys']).toEqual(['item-1', 'item-2', 'item-3']);
    });
  });
  it('enforces the 10-item shadow cap before dispatching', async () => {
    await withDb(async (db) => {
      const base = pkg('base');
      const h = await seedHarness(db, { base });
      const sourceGraph = graphWith(NODE, base);
      await db.insert(runs).values({
        id: 'run-any',
        workspaceId: WORKSPACE,
        graphId: GRAPH,
        graphVersion: 1,
        graphSnapshot: sourceGraph,
        blackboardSnapshot: BLACKBOARD,
        status: 'succeeded',
      });
      const version = await registerCandidate(h, pkg('candidate'));
      const error = await startSkillVersionTrial(h.deps, {
        graphId: GRAPH,
        nodeId: NODE,
        candidateVersionId: version.id,
        mode: 'shadow',
        sourceRunId: 'run-any',
        itemKeys: Array.from({ length: TRIAL_MAX_SAMPLE_N + 1 }, (_, index) => `item-${index}`),
      }).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(TrialRequestError);
      expect((error as TrialRequestError).code).toBe('sample_n_out_of_range');
      expect(h.triggerRun).not.toHaveBeenCalled();
    });
  });

  it('does not fall back to another run when an explicit sourceRunId has no run_items', async () => {
    await withDb(async (db) => {
      const base = pkg('base');
      const h = await seedHarness(db, { base, elementEdge: true });
      const sourceGraph = graphWith(NODE, base, { elementEdge: true });
      await db.insert(runs).values({
        id: 'run-explicit-empty',
        workspaceId: WORKSPACE,
        graphId: GRAPH,
        graphVersion: 1,
        graphSnapshot: sourceGraph,
        blackboardSnapshot: BLACKBOARD,
        status: 'succeeded',
        createdAt: new Date(Date.now() - 1000),
      });
      await db.insert(runs).values({
        id: 'run-latest-with-items',
        workspaceId: WORKSPACE,
        graphId: GRAPH,
        graphVersion: 1,
        graphSnapshot: sourceGraph,
        blackboardSnapshot: BLACKBOARD,
        status: 'succeeded',
        createdAt: new Date(),
      });
      await db.insert(runItems).values({
        runId: 'run-latest-with-items',
        nodeId: NODE,
        itemKey: 'item-other',
        attempt: 0,
        state: 'succeeded',
      });
      const version = await registerCandidate(h, pkg('candidate'));
      const error = await startSkillVersionTrial(h.deps, {
        graphId: GRAPH,
        nodeId: NODE,
        candidateVersionId: version.id,
        mode: 'shadow',
        sourceRunId: 'run-explicit-empty',
      }).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(TrialRequestError);
      expect((error as TrialRequestError).code).toBe('shadow_item_required');
      expect(h.triggerRun).not.toHaveBeenCalled();
    });
  });

});

describe('Issue #181 skill-trial-deadline wrapper retries', () => {
  it('retries transient reconcile failures twice and fails after exhaustion', async () => {
    const { mkdtemp, rm } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const {
      createLocalWorkflowRuntime,
      createPgliteDatabaseRuntime,
    } = await import('@secondloop/adapters-selfhost');
    const { workflowRuns } = await import('@secondloop/db/schema');
    const { SKILL_TRIAL_DEADLINE_EVENT } = await import('./skill-trial-deadline-function.js');
    const dir = await mkdtemp(join(tmpdir(), 'sl-trial-retry-'));
    const database = await createPgliteDatabaseRuntime({ dataDir: dir });
    await database.connect();
    await database.migrate();
    const realDb = database.db;
    let failSelects = 2;
    const proxyDb = new Proxy(realDb as unknown as Record<PropertyKey, unknown>, {
      get(target, prop) {
        const value = Reflect.get(target, prop, target);
        if (typeof value !== 'function') return value;
        if (prop === 'select') {
          return (...args: unknown[]) => {
            if (failSelects > 0) {
              failSelects -= 1;
              throw new Error('transient-select-outage');
            }
            return (value as (...inner: unknown[]) => unknown).apply(target, args);
          };
        }
        return (value as (...args: unknown[]) => unknown).bind(target);
      },
    });
    const runtime = createLocalWorkflowRuntime({
      db: realDb,
      pollIntervalMs: 10,
      cronTickIntervalMs: 60_000,
      retryBaseBackoffMs: 10,
      retryMaxBackoffMs: 30,
      leaseMs: 2_000,
    });
    const deps = {
      config: { workspaceId: 'ws-trial-retry' },
      db: proxyDb,
      scheduler: { runtime },
    } as unknown as Dependencies;
    createSkillTrialDeadlineFunction(deps);
    await runtime.start();
    const waitSettled = async (label: string) => {
      const deadline = Date.now() + 10_000;
      let row: (typeof workflowRuns.$inferSelect) | undefined;
      while (Date.now() < deadline) {
        const rows = await realDb
          .select()
          .from(workflowRuns)
          .where(eq(workflowRuns.functionId, 'skill-trial-deadline'));
        redirect: for (const candidate of rows) {
          if (candidate.status === 'succeeded' || candidate.status === 'failed') {
            row = candidate;
            break redirect;
          }
        }
        if (row !== undefined) break;
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
      if (row === undefined) throw new Error(`timed out waiting for ${label}`);
      return row;
    };
    try {
      await runtime.send({ name: SKILL_TRIAL_DEADLINE_EVENT, data: {} });
      const first = await waitSettled('first deadline run');
      expect(first.status).toBe('succeeded');
      expect(first.attempts).toBe(2);
      expect(first.output).toMatchObject({ status: 'checked', checked: 0, updated: 0 });

      failSelects = 99;
      await runtime.send({ name: SKILL_TRIAL_DEADLINE_EVENT, data: {} });
      const all = await realDb
        .select()
        .from(workflowRuns)
        .where(eq(workflowRuns.functionId, 'skill-trial-deadline'));
      const deadline = Date.now() + 10_000;
      let failed: (typeof workflowRuns.$inferSelect) | undefined;
      while (Date.now() < deadline) {
        const rows = await realDb
          .select()
          .from(workflowRuns)
          .where(eq(workflowRuns.functionId, 'skill-trial-deadline'));
        failed = rows.find((candidate) => candidate.status === 'failed');
        if (failed !== undefined) break;
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
      expect(all.length).toBeGreaterThanOrEqual(1);
      expect(failed?.status).toBe('failed');
      expect(failed?.attempts).toBe(3);
      expect(failed?.lastError).toContain('transient-select-outage');
    } finally {
      await runtime.stop();
      await database.close();
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }, 30_000);
});
