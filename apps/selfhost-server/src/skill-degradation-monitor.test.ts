import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { drizzle } from 'drizzle-orm/postgres-js';
import type { PgDatabase } from 'drizzle-orm/pg-core';
import postgres from 'postgres';
import { eq } from 'drizzle-orm';
import type {
  ArtifactNode,
  BipartiteEdge,
  GraphIR,
  PortSpec,
  SkillSampleFailureCategory,
  SkillVariantPackage,
  StepNode,
} from '@secondloop/core';
import { computeSkillVersionId, decideEvolution, skillVariantHash } from '@secondloop/core';
import { createWorkbenchStore, type RepositoryDb } from '@secondloop/db';
import {
  runs,
  sandboxResults,
  skillEvolutionProposals,
  skillVersionEvents,
  skillVersionPointers,
  skillVersionSamples,
  skillVersions,
} from '@secondloop/db/schema';
import type { Dependencies } from './deps.js';
import {
  autoRollback,
  evaluateDegradation,
  resolveEvolutionBaseline,
} from './skill-degradation-monitor.js';
import { loadNodeFrozenState } from './skill-evolve-runtime.js';
import { loadVersionStats, recordSkillRunInsightsAtNodeEnd } from './skill-run-insights.js';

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
  `CREATE TABLE "skill_evolution_proposals" (
    "id" text PRIMARY KEY NOT NULL, "workspace_id" text NOT NULL, "graph_id" text NOT NULL,
    "node_id" text NOT NULL, "base_revision" integer NOT NULL, "pre_change_revision" integer NOT NULL,
    "previous_variant" jsonb NOT NULL, "proposed_variant" jsonb NOT NULL, "summary" text NOT NULL,
    "insight_fingerprint" text, "acknowledged_at" timestamp with time zone,
    "definition_fingerprint" text, "base_variant" jsonb, "source_attempt_id" text,
    "status" text DEFAULT 'pending' NOT NULL, "origin" text DEFAULT 'auto_evolution' NOT NULL, "expired_reason" text, "created_at" timestamp with time zone DEFAULT now() NOT NULL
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
  `CREATE TABLE "skill_version_pointers" (
    "workspace_id" text NOT NULL, "graph_id" text NOT NULL, "node_id" text NOT NULL,
    "active_version_id" text, "epoch" integer DEFAULT 0 NOT NULL,
    "evolution_frozen_at" timestamp with time zone,
    "evolution_frozen_until" timestamp with time zone, "evolution_frozen_reason" text,
    "rolled_back_to_version_id" text,
    "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT "skill_version_pointers_pk" PRIMARY KEY("workspace_id","graph_id","node_id")
  )`,
  `CREATE TABLE "skill_version_events" (
    "id" text PRIMARY KEY NOT NULL, "workspace_id" text NOT NULL, "graph_id" text NOT NULL,
    "node_id" text NOT NULL, "version_id" text, "baseline_version_id" text,
    "kind" text NOT NULL, "actor" text, "detail" jsonb,
    "created_at" timestamp with time zone DEFAULT now() NOT NULL
  )`,
  // Minimal run/insight-support tables so the L0 collector itself can drive the fallback test.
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
  `CREATE TABLE "sandbox_results" (
    "run_id" text NOT NULL, "node_id" text NOT NULL, "item_key" text DEFAULT '' NOT NULL,
    "attempt" integer NOT NULL, "idempotency_key" text NOT NULL, "status" text NOT NULL,
    "artifacts" jsonb DEFAULT '[]'::jsonb NOT NULL, "usage" jsonb, "error" text,
    "process_summary" jsonb, "logs" text,
    "applied_at" timestamp with time zone DEFAULT now() NOT NULL
  )`,
  `CREATE TABLE "canvas_events" (
    "run_id" text NOT NULL, "seq" integer NOT NULL, "node_id" text NOT NULL,
    "attempt" integer NOT NULL, "item_key" text, "ts" bigint NOT NULL,
    "kind" text NOT NULL, "payload" jsonb NOT NULL, PRIMARY KEY ("run_id", "seq")
  )`,
  `CREATE TABLE "skill_run_insights" (
    "id" text PRIMARY KEY NOT NULL, "workspace_id" text NOT NULL, "run_id" text NOT NULL,
    "node_id" text NOT NULL, "item_key" text DEFAULT '' NOT NULL, "attempt" integer NOT NULL,
    "skill_id" text NOT NULL, "skill_version" text NOT NULL, "variant_id" text,
    "outcome" text NOT NULL, "trigger_reason" text, "summary" jsonb NOT NULL,
    "signals" jsonb NOT NULL, "created_at" timestamp with time zone DEFAULT now() NOT NULL
  )`,
  `CREATE UNIQUE INDEX "skill_run_insights_attempt_idx" ON "skill_run_insights" ("run_id","node_id","item_key","attempt")`,
  `CREATE TABLE "skill_evolution_attempts" (
    "id" text PRIMARY KEY NOT NULL, "workspace_id" text NOT NULL, "graph_id" text NOT NULL,
    "node_id" text NOT NULL, "run_id" text NOT NULL, "attempt" integer NOT NULL,
    "item_key" text DEFAULT '' NOT NULL, "status" text NOT NULL, "reason_code" text,
    "reason_message" text, "gate_status" text, "gate_summary" jsonb,
    "insight_fingerprint" text, "rounds" integer, "duration_ms" integer,
    "acknowledged_at" timestamp with time zone,
    "created_at" timestamp with time zone DEFAULT now() NOT NULL,
    "finished_at" timestamp with time zone
  )`,
  `CREATE TABLE "run_node_variant_overrides" (
    "run_id" text NOT NULL, "node_id" text NOT NULL, "workspace_id" text NOT NULL,
    "graph_id" text NOT NULL, "proposal_id" text, "variant_hash" text NOT NULL,
    "variant" jsonb NOT NULL, "applied_revision" integer DEFAULT 0 NOT NULL,
    "applied_at" timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT "run_node_variant_overrides_pk" PRIMARY KEY("run_id","node_id")
  )`,
];

async function withDb<T>(
  run: (db: PgDatabase<any>) => Promise<T>,
): Promise<T> {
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

const pkg = (tag: string): SkillVariantPackage => ({
  skillMarkdown: `# Writer ${tag}`,
  scripts: { 'collect.mjs': `console.log('${tag}');` },
});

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

function graphWith(nodeId: string, variant: SkillVariantPackage): GraphIR {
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
    graphId: GRAPH,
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

function makeDeps(db: PgDatabase<any>, workbench: unknown): Dependencies {
  return {
    config: { workspaceId: WORKSPACE, skillsRoot: '/tmp/sl-108-unused-skills' },
    db,
    workbench,
  } as unknown as Dependencies;
}

interface Scenario {
  v1: SkillVariantPackage;
  v2: SkillVariantPackage;
  v1Id: string;
  v2Id: string;
  workbench: ReturnType<typeof createWorkbenchStore>;
}

async function seedScenario(db: PgDatabase<any>): Promise<Scenario> {
  const v1 = pkg('stable');
  const v2 = pkg('active');
  const workbench = createWorkbenchStore(db);
  await workbench.save({
    workspaceId: WORKSPACE,
    graphId: GRAPH,
    graph: graphWith(NODE, v2),
    blackboard: BLACKBOARD,
    positions: {},
    pushUndo: false,
  });
  const v1Hash = skillVariantHash(variantOverride(NODE, v1));
  const v2Hash = skillVariantHash(variantOverride(NODE, v2));
  const v1Id = computeSkillVersionId(GRAPH, NODE, v1Hash);
  const v2Id = computeSkillVersionId(GRAPH, NODE, v2Hash);
  await db.insert(skillVersions).values([
    {
      id: v1Id,
      workspaceId: WORKSPACE,
      graphId: GRAPH,
      nodeId: NODE,
      contentHash: v1Hash,
      status: 'retired',
      skillId: 'writer',
      baseSkillVersion: '1.0.0',
      variant: v1,
      createdAt: new Date('2026-01-01T00:00:00Z'),
    },
    {
      id: v2Id,
      workspaceId: WORKSPACE,
      graphId: GRAPH,
      nodeId: NODE,
      contentHash: v2Hash,
      parentVersionId: v1Id,
      status: 'active',
      skillId: 'writer',
      baseSkillVersion: '1.0.0',
      variant: v2,
      createdAt: new Date('2026-01-02T00:00:00Z'),
    },
  ]);
  await db.insert(skillVersionPointers).values({
    workspaceId: WORKSPACE,
    graphId: GRAPH,
    nodeId: NODE,
    activeVersionId: v2Id,
    epoch: 3,
  });
  await db.insert(skillEvolutionProposals).values({
    id: 'sep-applied-1',
    workspaceId: WORKSPACE,
    graphId: GRAPH,
    nodeId: NODE,
    baseRevision: 1,
    preChangeRevision: 1,
    previousVariant: v1,
    proposedVariant: v2,
    summary: '脚本优化',
    status: 'applied',
    createdAt: new Date('2026-01-02T00:00:00Z'),
  });
  // Baseline: three healthy samples on the previous stable version.
  await db.insert(skillVersionSamples).values(
    [1, 2, 3].map((attempt) => ({
      id: `svs:base:${NODE}::${String(attempt)}`,
      workspaceId: WORKSPACE,
      graphId: GRAPH,
      nodeId: NODE,
      versionId: v1Id,
      runId: `run-base-${String(attempt)}`,
      attempt,
      skillId: 'writer',
      skillVersion: '1.0.0',
      outcome: 'succeeded' as const,
      failureCategory: null,
      durationMs: 1000,
      promptTokens: 100,
      completionTokens: 50,
      modelCalls: 2,
      createdAt: new Date(`2026-01-01T00:00:0${String(attempt)}Z`),
    })),
  );
  return { v1, v2, v1Id, v2Id, workbench };
}

async function seedActiveFailure(
  db: PgDatabase<any>,
  scenario: Scenario,
  attempt: number,
  failureCategory: SkillSampleFailureCategory,
): Promise<void> {
  await db.insert(skillVersionSamples).values({
    id: `svs:active-fail:${NODE}::${String(attempt)}`,
    workspaceId: WORKSPACE,
    graphId: GRAPH,
    nodeId: NODE,
    versionId: scenario.v2Id,
    runId: `run-active-${String(attempt)}`,
    attempt,
    skillId: 'writer',
    skillVersion: '1.0.0',
    outcome: 'failed',
    failureCategory,
    durationMs: 1000,
    promptTokens: 100,
    completionTokens: 50,
    modelCalls: 2,
    signals: {
      outcome: 'failed',
      hasToolError: false,
      hasScriptErrorOrTimeout: true,
      hadStall: false,
      hadTakeoverOrHint: false,
      aborted: failureCategory === 'aborted',
      externalNoise: failureCategory === 'upstream_noise',
      repeatedMechanicalOps: false,
      existingScriptCount: 1,
    },
    createdAt: new Date(`2026-01-02T00:00:0${String(attempt)}Z`),
  });
}

describe('Issue #108 L5: evaluateDegradation', () => {
  const baseStats = {
    sampleCount: 3,
    successCount: 3,
    successRate: 1,
    meanDurationMs: 1000,
    p50DurationMs: 1000,
    meanPromptTokens: 100,
    meanCompletionTokens: 50,
    meanModelCalls: 2,
    consecutiveFailures: 0,
    failureCounts: {},
    repeatedMechanicalCount: 0,
  };
  const baseline = {
    successRate: 0.9,
    sampleCount: 10,
    meanDurationMs: 1000,
    meanPromptTokens: 100,
    meanCompletionTokens: 50,
  };

  it('triggers on consecutive failures even with only two effective samples', () => {
    const result = evaluateDegradation({
      stats: { ...baseStats, sampleCount: 2, successCount: 0, successRate: 0, consecutiveFailures: 2 },
      baseline,
    });
    expect(result.degraded).toBe(true);
    expect(result.reasons).toContain('consecutive_failures');
  });

  it('triggers on success-rate, duration and token regressions', () => {
    const success = evaluateDegradation({
      stats: { ...baseStats, successCount: 1, successRate: 0.3 },
      baseline,
    });
    expect(success.degraded).toBe(true);
    expect(success.reasons).toContain('success_rate_regression');

    const aboveFloor = evaluateDegradation({
      stats: { ...baseStats, successCount: 2, successRate: 0.6 },
      baseline,
    });
    expect(aboveFloor.degraded).toBe(false);

    const duration = evaluateDegradation({
      stats: { ...baseStats, meanDurationMs: 1600 },
      baseline,
    });
    expect(duration.degraded).toBe(true);
    expect(duration.reasons).toContain('duration_regression');

    const token = evaluateDegradation({
      stats: { ...baseStats, meanPromptTokens: 160, meanCompletionTokens: 100 },
      baseline,
    });
    expect(token.degraded).toBe(true);
    expect(token.reasons).toContain('token_regression');
  });

  it('does not trigger regression with fewer than minSamples', () => {
    const result = evaluateDegradation({
      stats: { ...baseStats, sampleCount: 2, successRate: 0, meanDurationMs: 5000 },
      baseline,
    });
    expect(result.degraded).toBe(false);
  });
});

describe('Issue #108 L5: autoRollback integration', () => {
  it('rolls back after two non-noise failures, writes an idempotent auto event and freezes the node', async () => {
    await withDb(async (db) => {
      const scenario = await seedScenario(db);
      await seedActiveFailure(db, scenario, 1, 'script_error');
      await seedActiveFailure(db, scenario, 2, 'script_error');
      const deps = makeDeps(db, scenario.workbench);

      const result = await autoRollback(deps, {
        workspaceId: WORKSPACE,
        graphId: GRAPH,
        nodeId: NODE,
      });
      expect(result.action).toBe('rolled_back');
      expect(result.fromVersionId).toBe(scenario.v2Id);
      expect(result.toVersionId).toBe(scenario.v1Id);
      expect(result.reason).toContain('consecutive_failures');
      expect(result.revision).toBe(2);

      const draft = await scenario.workbench.load(WORKSPACE, GRAPH);
      const node = draft?.graph.nodes.find((candidate) => candidate.id === NODE) as StepNode;
      expect(node.skillRef?.variant?.skillMarkdown).toBe(scenario.v1.skillMarkdown);
      expect(node.skillRef?.variant?.scripts).toEqual(scenario.v1.scripts);

      const pointers = await db.select().from(skillVersionPointers);
      expect(pointers).toHaveLength(1);
      const pointer = pointers[0]!;
      expect(pointer.activeVersionId).toBe(scenario.v1Id);
      expect(pointer.rolledBackToVersionId).toBe(scenario.v1Id);
      expect(pointer.epoch).toBe(4);
      expect(pointer.evolutionFrozenAt).toBeInstanceOf(Date);
      expect(pointer.evolutionFrozenUntil).toBeNull();
      expect(pointer.evolutionFrozenReason).toContain('consecutive_failures');

      const events = await db.select().from(skillVersionEvents);
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        kind: 'rolled_back',
        actor: 'auto',
        versionId: scenario.v2Id,
        baselineVersionId: scenario.v1Id,
        workspaceId: WORKSPACE,
        graphId: GRAPH,
        nodeId: NODE,
      });

      const proposals = await db
        .select()
        .from(skillEvolutionProposals)
        .where(eq(skillEvolutionProposals.id, 'sep-applied-1'));
      expect(proposals[0]?.status).toBe('rolled_back');

      // Second call is blocked by the freeze: no second rollback, event stays single.
      const again = await autoRollback(deps, {
        workspaceId: WORKSPACE,
        graphId: GRAPH,
        nodeId: NODE,
      });
      expect(again.action).toBe('skipped');
      expect(again.reason).toBe('frozen');
      expect(await db.select().from(skillVersionEvents)).toHaveLength(1);
      const pointerAfter = (await db.select().from(skillVersionPointers))[0]!;
      expect(pointerAfter.epoch).toBe(4);
      expect(pointerAfter.activeVersionId).toBe(scenario.v1Id);
    });
  });

  it('yields without overwriting when a manual edit raises RevisionConflict', async () => {
    await withDb(async (db) => {
      const scenario = await seedScenario(db);
      await seedActiveFailure(db, scenario, 1, 'script_error');
      await seedActiveFailure(db, scenario, 2, 'script_error');
      const manual = pkg('manual-edit');
      let firstLoad = true;
      const wrappedWorkbench = {
        ...scenario.workbench,
        load: async (workspaceId: string, graphId: string) => {
          const draft = await scenario.workbench.load(workspaceId, graphId);
          if (firstLoad && draft !== null) {
            firstLoad = false;
            await scenario.workbench.save({
              workspaceId,
              graphId,
              graph: graphWith(NODE, manual),
              blackboard: BLACKBOARD,
              positions: draft.positions,
              baseRevision: draft.revision,
              pushUndo: true,
              undoLabel: 'manual edit',
            });
          }
          return draft;
        },
      };
      const deps = makeDeps(db, wrappedWorkbench);

      const result = await autoRollback(deps, {
        workspaceId: WORKSPACE,
        graphId: GRAPH,
        nodeId: NODE,
      });
      expect(result.action).toBe('skipped_conflict');
      expect(result.reason).toBe('revision_conflict');

      const draft = await scenario.workbench.load(WORKSPACE, GRAPH);
      const node = draft?.graph.nodes.find((candidate) => candidate.id === NODE) as StepNode;
      expect(node.skillRef?.variant?.skillMarkdown).toBe(manual.skillMarkdown);
      expect(node.skillRef?.variant?.scripts).toEqual(manual.scripts);
      const pointer = (await db.select().from(skillVersionPointers))[0]!;
      expect(pointer.activeVersionId).toBe(scenario.v2Id);
      expect(pointer.evolutionFrozenAt).toBeNull();
      expect(pointer.epoch).toBe(3);
      expect(await db.select().from(skillVersionEvents)).toHaveLength(0);
      const proposal = (
        await db
          .select()
          .from(skillEvolutionProposals)
          .where(eq(skillEvolutionProposals.id, 'sep-applied-1'))
      )[0]!;
      expect(proposal.status).toBe('applied');
    });
  });

  it('does not roll back on external-noise failures', async () => {
    await withDb(async (db) => {
      const scenario = await seedScenario(db);
      await seedActiveFailure(db, scenario, 1, 'upstream_noise');
      await seedActiveFailure(db, scenario, 2, 'upstream_noise');
      const deps = makeDeps(db, scenario.workbench);

      const result = await autoRollback(deps, {
        workspaceId: WORKSPACE,
        graphId: GRAPH,
        nodeId: NODE,
      });
      expect(result.action).toBe('none');
      expect(result.reason).toBe('not_degraded');

      const draft = await scenario.workbench.load(WORKSPACE, GRAPH);
      const node = draft?.graph.nodes.find((candidate) => candidate.id === NODE) as StepNode;
      expect(node.skillRef?.variant?.skillMarkdown).toBe(scenario.v2.skillMarkdown);
      const pointer = (await db.select().from(skillVersionPointers))[0]!;
      expect(pointer.activeVersionId).toBe(scenario.v2Id);
      expect(pointer.evolutionFrozenAt).toBeNull();
      expect(await db.select().from(skillVersionEvents)).toHaveLength(0);
    });
  });

  it('skips when the draft no longer matches the active version', async () => {
    await withDb(async (db) => {
      const scenario = await seedScenario(db);
      await seedActiveFailure(db, scenario, 1, 'script_error');
      await seedActiveFailure(db, scenario, 2, 'script_error');
      const manual = pkg('manual-edit');
      await scenario.workbench.save({
        workspaceId: WORKSPACE,
        graphId: GRAPH,
        graph: graphWith(NODE, manual),
        blackboard: BLACKBOARD,
        positions: {},
        baseRevision: 1,
        pushUndo: true,
        undoLabel: 'manual edit',
      });
      const deps = makeDeps(db, scenario.workbench);
      const result = await autoRollback(deps, {
        workspaceId: WORKSPACE,
        graphId: GRAPH,
        nodeId: NODE,
      });
      expect(result.action).toBe('skipped');
      expect(result.reason).toBe('draft_mismatch');
      expect(await db.select().from(skillVersionEvents)).toHaveLength(0);
    });
  });

  it('uses the applied proposal fallback + L0 samples when no active version/pointer exists', async () => {
    await withDb(async (db) => {
      const v1 = pkg('stable-fallback');
      const v2 = pkg('active-fallback');
      const workbench = createWorkbenchStore(db);
      await workbench.save({
        workspaceId: WORKSPACE,
        graphId: GRAPH,
        graph: graphWith(NODE, v2),
        blackboard: BLACKBOARD,
        positions: {},
        pushUndo: false,
      });
      const v1Hash = skillVariantHash(variantOverride(NODE, v1));
      const v2Hash = skillVariantHash(variantOverride(NODE, v2));
      const v1Id = computeSkillVersionId(GRAPH, NODE, v1Hash);
      const v2Id = computeSkillVersionId(GRAPH, NODE, v2Hash);
      await db.insert(skillEvolutionProposals).values({
        id: 'sep-applied-fallback',
        workspaceId: WORKSPACE,
        graphId: GRAPH,
        nodeId: NODE,
        baseRevision: 1,
        preChangeRevision: 1,
        previousVariant: v1,
        proposedVariant: v2,
        summary: '脚本优化',
        status: 'applied',
      });
      const failureSummary = {
        version: 1 as const,
        steps: [{ kind: 'script' as const, name: 'collect.mjs', ok: false, error: 'script exited 1' }],
      };
      for (const attempt of [1, 2]) {
        const runId = `run-fallback-${String(attempt)}`;
        await db.insert(runs).values({
          id: runId,
          workspaceId: WORKSPACE,
          graphId: GRAPH,
          graphVersion: 1,
          graphSnapshot: graphWith(NODE, v2),
          blackboardSnapshot: BLACKBOARD,
          status: 'failed',
        });
        await db.insert(sandboxResults).values({
          runId,
          nodeId: NODE,
          attempt: 1,
          idempotencyKey: `idem-fallback-${String(attempt)}`,
          status: 'failed',
          error: 'script exited 1',
          processSummary: failureSummary,
        });
        await recordSkillRunInsightsAtNodeEnd(db, {
          runId,
          workspaceId: WORKSPACE,
          nodeId: NODE,
          attempt: 1,
          skillId: 'writer',
          skillVersion: '1.0.0',
          variantId: `${NODE}-variant`,
          existingScriptCount: 1,
          nodeOutcome: { status: 'failed', error: 'script exited 1' },
        });
      }
      const versionsBefore = await db.select().from(skillVersions);
      expect(versionsBefore.length).toBeGreaterThan(0);
      expect(versionsBefore.every((row) => row.status === 'candidate')).toBe(true);
      expect(await db.select().from(skillVersionPointers)).toHaveLength(0);

      const deps = makeDeps(db, workbench);
      const baselineResolution = await resolveEvolutionBaseline(deps, {
        workspaceId: WORKSPACE,
        graphId: GRAPH,
        nodeId: NODE,
      });
      expect(baselineResolution?.targetVersionId).toBe(v1Id);
      expect(baselineResolution?.context.currentVersionId).toBe(v2Id);
      const stats = await loadVersionStats(db, {
        workspaceId: WORKSPACE,
        graphId: GRAPH,
        nodeId: NODE,
        versionId: v2Id,
        windowN: 10,
      });
      expect(stats.sampleCount).toBe(2);
      expect(stats.consecutiveFailures).toBe(2);
      const gateDecision = decideEvolution({
        currentSignals: {
          outcome: 'failed',
          hasToolError: false,
          hasScriptErrorOrTimeout: true,
          hadStall: false,
          hadTakeoverOrHint: false,
          aborted: false,
          externalNoise: false,
          repeatedMechanicalOps: false,
          existingScriptCount: 1,
        },
        outcome: 'failed',
        stats,
        baseline: baselineResolution!.baseline,
      });
      expect(gateDecision.action).toBe('rollback');

      const result = await autoRollback(deps, {
        workspaceId: WORKSPACE,
        graphId: GRAPH,
        nodeId: NODE,
      });
      expect(result.action).toBe('rolled_back');
      expect(result.fromVersionId).toBe(v2Id);
      expect(result.toVersionId).toBe(v1Id);
      expect(result.revision).toBe(2);

      const draft = await workbench.load(WORKSPACE, GRAPH);
      const node = draft?.graph.nodes.find((candidate) => candidate.id === NODE) as StepNode;
      expect(node.skillRef?.variant?.skillMarkdown).toBe(v1.skillMarkdown);
      expect(node.skillRef?.variant?.scripts).toEqual(v1.scripts);
      const pointer = (await db.select().from(skillVersionPointers))[0]!;
      expect(pointer.activeVersionId).toBe(v1Id);
      expect(pointer.rolledBackToVersionId).toBe(v1Id);
      expect(pointer.evolutionFrozenAt).toBeInstanceOf(Date);
      expect(pointer.evolutionFrozenUntil).toBeNull();
      const events = await db.select().from(skillVersionEvents);
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        kind: 'rolled_back',
        actor: 'auto',
        versionId: v2Id,
        baselineVersionId: v1Id,
      });
      const proposal = (
        await db
          .select()
          .from(skillEvolutionProposals)
          .where(eq(skillEvolutionProposals.id, 'sep-applied-fallback'))
      )[0]!;
      expect(proposal.status).toBe('rolled_back');
    });
  });

  it('does not roll back to canary or rolled_back target versions', async () => {
    await withDb(async (db) => {
      const scenario = await seedScenario(db);
      await seedActiveFailure(db, scenario, 1, 'script_error');
      await seedActiveFailure(db, scenario, 2, 'script_error');
      const deps = makeDeps(db, scenario.workbench);
      for (const status of ['canary', 'rolled_back'] as const) {
        await db
          .update(skillVersions)
          .set({ status })
          .where(eq(skillVersions.id, scenario.v1Id));
        const result = await autoRollback(deps, {
          workspaceId: WORKSPACE,
          graphId: GRAPH,
          nodeId: NODE,
        });
        expect(result.action).toBe('none');
        expect(result.reason).toBe('no_previous_stable_version');
      }
      expect(await db.select().from(skillVersionEvents)).toHaveLength(0);
      const pointer = (await db.select().from(skillVersionPointers))[0]!;
      expect(pointer.evolutionFrozenAt).toBeNull();
      expect(pointer.activeVersionId).toBe(scenario.v2Id);
    });
  });

  it('does not mark an unrelated latest applied proposal rolled_back', async () => {
    await withDb(async (db) => {
      const scenario = await seedScenario(db);
      await db
        .update(skillEvolutionProposals)
        .set({ proposedVariant: pkg('unrelated') })
        .where(eq(skillEvolutionProposals.id, 'sep-applied-1'));
      await seedActiveFailure(db, scenario, 1, 'script_error');
      await seedActiveFailure(db, scenario, 2, 'script_error');
      const deps = makeDeps(db, scenario.workbench);
      const result = await autoRollback(deps, {
        workspaceId: WORKSPACE,
        graphId: GRAPH,
        nodeId: NODE,
      });
      expect(result.action).toBe('rolled_back');
      expect(result.fromVersionId).toBe(scenario.v2Id);
      expect(result.toVersionId).toBe(scenario.v1Id);
      const proposal = (
        await db
          .select()
          .from(skillEvolutionProposals)
          .where(eq(skillEvolutionProposals.id, 'sep-applied-1'))
      )[0]!;
      expect(proposal.status).toBe('applied');
    });
  });
});

describe('Issue #108: frozen state normalization', () => {
  it('accepts a string evolution_frozen_until from the driver', async () => {
    const pointer = {
      workspaceId: WORKSPACE,
      graphId: GRAPH,
      nodeId: NODE,
      activeVersionId: 'v1',
      epoch: 1,
      evolutionFrozenAt: new Date('2026-01-01T00:00:00Z'),
      evolutionFrozenUntil: '2099-01-01T00:00:00.000Z' as unknown as Date,
      evolutionFrozenReason: 'consecutive_failures',
      rolledBackToVersionId: 'v1',
      updatedAt: new Date('2026-01-01T00:00:00Z'),
    };
    const fakeDb = {
      select: () => ({
        from: () => ({
          where: () => ({ limit: async () => [pointer] }),
        }),
      }),
    } as unknown as RepositoryDb;
    const state = await loadNodeFrozenState(
      fakeDb,
      { workspaceId: WORKSPACE, graphId: GRAPH, nodeId: NODE },
      new Date('2026-06-01T00:00:00Z'),
    );
    expect(state.frozen).toBe(true);
    expect(state.state?.frozenUntil).toBe('2099-01-01T00:00:00.000Z');
  });
});
