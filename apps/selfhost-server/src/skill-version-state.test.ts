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
  SkillVariantPackage,
  StepNode,
} from '@secondloop/core';
import { computeSkillVersionId, skillVariantHash } from '@secondloop/core';
import { createWorkbenchStore } from '@secondloop/db';
import {
  skillEvolutionProposals,
  skillVersionEvents,
  skillVersionPointers,
  skillVersionSamples,
  skillVersionTrials,
  skillVersions,
} from '@secondloop/db/schema';
import type { Dependencies } from './deps.js';
import {
  ActiveFallbackRequiredError,
  SkillVersionPointerConflictError,
  SkillVersionTransitionError,
  backfillHistoricalAppliedProposals,
  decorateVersionNodeStates,
  listSkillVersionRows,
  listSkillVersionsWithStats,
  promoteVersion,
  registerVersionCandidate,
  retireVersion,
  rollbackToVersion,
  toSkillVersionView,
} from './skill-version-state.js';
import { RevisionConflict } from './workbench-routes.js';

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
    "status" text DEFAULT 'pending' NOT NULL, "created_at" timestamp with time zone DEFAULT now() NOT NULL
  )`,
  `CREATE TABLE "skill_versions" (
    "id" text PRIMARY KEY NOT NULL, "workspace_id" text NOT NULL, "graph_id" text NOT NULL,
    "node_id" text NOT NULL, "content_hash" text NOT NULL, "parent_version_id" text,
    "status" text DEFAULT 'candidate' NOT NULL, "skill_id" text, "base_skill_version" text,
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
  `CREATE TABLE "skill_evolution_claims" (
    "run_id" text NOT NULL, "node_id" text NOT NULL, "holder" text,
    "acquired_at" timestamp with time zone, "expires_at" timestamp with time zone,
    CONSTRAINT "skill_evolution_claims_pk" PRIMARY KEY("run_id","node_id")
  )`,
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

const PORT = (slot: string, media: PortSpec['dataType']['media'] = 'markdown'): PortSpec => ({
  slot,
  label: slot,
  required: true,
  dataType: { media, cardinality: 'single' },
});

function pkg(tag: string): SkillVariantPackage {
  const markdown = [
    '---',
    'name: writer',
    'description: Writes a note',
    'allowedTools:',
    '  - read_file',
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

function graphWith(nodeId: string, variant?: SkillVariantPackage): GraphIR {
  const step: StepNode = {
    id: nodeId,
    nodeType: 'step',
    label: 'Write',
    kind: 'skill',
    executionTier: 'agentic',
    skillRef: {
      skillId: 'writer',
      skillVersion: '1.0.0',
      ...(variant === undefined ? {} : { variant: variantOverride(nodeId, variant) }),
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

function makeDeps(db: PgDatabase<any>, workbench: unknown): Dependencies {
  return {
    config: { workspaceId: WORKSPACE, skillsRoot: '/tmp/sl-110-unused-skills' },
    db,
    workbench,
  } as unknown as Dependencies;
}

async function seedDraft(
  db: PgDatabase<any>,
  workbench: ReturnType<typeof createWorkbenchStore>,
  variant: SkillVariantPackage,
): Promise<void> {
  await workbench.save({
    workspaceId: WORKSPACE,
    graphId: GRAPH,
    graph: graphWith(NODE, variant),
    blackboard: BLACKBOARD,
    positions: {},
    pushUndo: false,
  });
}

function draftNode(draft: Awaited<ReturnType<ReturnType<typeof createWorkbenchStore>['load']>>) {
  return draft?.graph.nodes.find((node) => node.id === NODE) as StepNode;
}

async function register(
  deps: Dependencies,
  variant: SkillVariantPackage,
  input: { status?: 'candidate' | 'retired'; summary?: string; sourceProposalId?: string } = {},
) {
  const draft = await deps.workbench.load(WORKSPACE, GRAPH);
  const node = draftNode(draft);
  return await registerVersionCandidate(deps, {
    workspaceId: WORKSPACE,
    graphId: GRAPH,
    nodeId: NODE,
    variant,
    node,
    ...(input.summary === undefined ? {} : { summary: input.summary }),
    ...(input.sourceProposalId === undefined
      ? {}
      : { sourceProposalId: input.sourceProposalId }),
    ...(input.status === undefined ? {} : { status: input.status }),
  });
}

describe('Issue #110 A3: immutable skill version state machine', () => {
  it('registers a candidate idempotently with a deterministic id and one registered event', async () => {
    await withDb(async (db) => {
      const workbench = createWorkbenchStore(db);
      const v1 = pkg('v1');
      await seedDraft(db, workbench, v1);
      const deps = makeDeps(db, workbench);

      const first = await register(deps, v1, { summary: 'candidate v1' });
      expect(first.inserted).toBe(true);
      const expectedHash = skillVariantHash(variantOverride(NODE, v1));
      expect(first.version.id).toBe(computeSkillVersionId(GRAPH, NODE, expectedHash));
      expect(first.version.contentHash).toBe(expectedHash);
      expect(first.version.status).toBe('candidate');

      const second = await register(deps, v1);
      expect(second.inserted).toBe(false);
      expect(second.version.id).toBe(first.version.id);
      const rows = await listSkillVersionRows(db, {
        workspaceId: WORKSPACE,
        graphId: GRAPH,
        nodeId: NODE,
      });
      expect(rows).toHaveLength(1);
      const events = await db.select().from(skillVersionEvents);
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ kind: 'registered', versionId: first.version.id });
    });
  });

  it('promotes a candidate through pointer CAS, applies its variant and retires the previous active', async () => {
    await withDb(async (db) => {
      const workbench = createWorkbenchStore(db);
      const v1 = pkg('v1');
      const v2 = pkg('v2');
      await seedDraft(db, workbench, v1);
      const deps = makeDeps(db, workbench);

      const firstVersion = await register(deps, v1);
      const promoted1 = await promoteVersion(deps, { versionId: firstVersion.version.id });
      expect(promoted1.changed).toBe(true);
      expect(promoted1.version.status).toBe('active');
      expect(promoted1.epoch).toBe(1);
      expect(promoted1.revision).toBe(2);

      const secondVersion = await register(deps, v2);
      const staleEpoch = await promoteVersion(deps, {
        versionId: secondVersion.version.id,
        expectedEpoch: 99,
      }).catch((error: unknown) => error);
      expect(staleEpoch).toBeInstanceOf(SkillVersionPointerConflictError);
      let draft = await workbench.load(WORKSPACE, GRAPH);
      expect(draftNode(draft)?.skillRef?.variant?.skillMarkdown).toBe(v1.skillMarkdown);

      const promoted2 = await promoteVersion(deps, {
        versionId: secondVersion.version.id,
        expectedEpoch: 1,
      });
      expect(promoted2.changed).toBe(true);
      expect(promoted2.version.status).toBe('active');
      expect(promoted2.epoch).toBe(2);
      expect(promoted2.revision).toBe(3);
      draft = await workbench.load(WORKSPACE, GRAPH);
      expect(draftNode(draft)?.skillRef?.variant?.skillMarkdown).toBe(v2.skillMarkdown);
      expect(draftNode(draft)?.skillRef?.variant?.scripts).toEqual(v2.scripts);

      const rows = await listSkillVersionRows(db, {
        workspaceId: WORKSPACE,
        graphId: GRAPH,
        nodeId: NODE,
      });
      expect(rows.find((row) => row.id === firstVersion.version.id)?.status).toBe('retired');
      expect(rows.find((row) => row.id === secondVersion.version.id)?.status).toBe('active');
      const pointer = (await db.select().from(skillVersionPointers))[0]!;
      expect(pointer.activeVersionId).toBe(secondVersion.version.id);
      expect(pointer.epoch).toBe(2);

      const events = await db.select().from(skillVersionEvents);
      expect(events.filter((event) => event.kind === 'promoted')).toHaveLength(2);

      const repeated = await promoteVersion(deps, { versionId: secondVersion.version.id });
      expect(repeated.changed).toBe(false);
      expect(repeated.version.status).toBe('active');
    });
  });

  it('rejects promoting retired / rolled_back versions', async () => {
    await withDb(async (db) => {
      const workbench = createWorkbenchStore(db);
      const v1 = pkg('v1');
      await seedDraft(db, workbench, v1);
      const deps = makeDeps(db, workbench);
      const registered = await register(deps, v1, { status: 'retired' });
      await expect(promoteVersion(deps, { versionId: registered.version.id })).rejects.toBeInstanceOf(
        SkillVersionTransitionError,
      );
    });
  });

  it('compensates the pointer with a monotonic epoch when the draft CAS conflicts', async () => {
    await withDb(async (db) => {
      const workbench = createWorkbenchStore(db);
      const v1 = pkg('v1');
      const v2 = pkg('v2');
      await seedDraft(db, workbench, v1);
      const deps = makeDeps(db, workbench);
      const active = await register(deps, v1);
      await promoteVersion(deps, { versionId: active.version.id });
      const candidate = await register(deps, v2);
      const beforePointer = (await db.select().from(skillVersionPointers))[0]!;
      expect(beforePointer.epoch).toBe(1);
      const beforeEvents = await db.select().from(skillVersionEvents);

      const originalLoad = workbench.load.bind(workbench);
      let loads = 0;
      workbench.load = async (workspaceId, graphId) => {
        loads += 1;
        const draft = await originalLoad(workspaceId, graphId);
        if (loads === 2 && draft !== null) {
          await workbench.save({
            workspaceId,
            graphId,
            graph: draft.graph,
            blackboard: draft.blackboard,
            positions: draft.positions,
            baseRevision: draft.revision,
            pushUndo: true,
            undoLabel: 'concurrent manual edit',
          });
        }
        return await originalLoad(workspaceId, graphId);
      };

      const result = await promoteVersion(deps, {
        versionId: candidate.version.id,
      }).catch((error: unknown) => error);
      expect(result).toBeInstanceOf(RevisionConflict);
      expect((result as RevisionConflict).revision).toBe(3);

      const pointer = (await db.select().from(skillVersionPointers))[0]!;
      expect(pointer.activeVersionId).toBe(active.version.id);
      // CAS reserved epoch 2, compensation incremented to 3 (monotonic, never decremented).
      expect(pointer.epoch).toBe(3);
      const rows = await listSkillVersionRows(db, {
        workspaceId: WORKSPACE,
        graphId: GRAPH,
        nodeId: NODE,
      });
      expect(rows.find((row) => row.id === active.version.id)?.status).toBe('active');
      expect(rows.find((row) => row.id === candidate.version.id)?.status).toBe('candidate');
      const afterEvents = await db.select().from(skillVersionEvents);
      expect(afterEvents.filter((event) => event.kind === 'promoted')).toHaveLength(
        beforeEvents.filter((event) => event.kind === 'promoted').length,
      );
      const draft = await workbench.load(WORKSPACE, GRAPH);
      expect(draftNode(draft)?.skillRef?.variant?.skillMarkdown).toBe(v1.skillMarkdown);
    });
  });

  it('retires non-active versions idempotently and guards active retirement', async () => {
    await withDb(async (db) => {
      const workbench = createWorkbenchStore(db);
      const v1 = pkg('v1');
      const v2 = pkg('v2');
      await seedDraft(db, workbench, v1);
      const deps = makeDeps(db, workbench);

      const candidate = await register(deps, v1);
      const retiredOnce = await retireVersion(deps, { versionId: candidate.version.id });
      expect(retiredOnce.changed).toBe(true);
      expect(retiredOnce.version.status).toBe('retired');
      const retiredTwice = await retireVersion(deps, { versionId: candidate.version.id });
      expect(retiredTwice.changed).toBe(false);

      // Promote v2 to active, then guard retirement without a fallback.
      const active = await register(deps, v2);
      await promoteVersion(deps, { versionId: active.version.id });
      await expect(retireVersion(deps, { versionId: active.version.id })).rejects.toBeInstanceOf(
        ActiveFallbackRequiredError,
      );

      const fallback = await retireVersion(deps, {
        versionId: active.version.id,
        fallbackVersionId: candidate.version.id,
        reason: 'rollback-to-base',
      });
      expect(fallback.changed).toBe(true);
      expect(fallback.version.status).toBe('retired');
      expect(fallback.toVersionId).toBe(candidate.version.id);
      expect(fallback.revision).toBe(3);
      const pointer = (await db.select().from(skillVersionPointers))[0]!;
      expect(pointer.activeVersionId).toBe(candidate.version.id);
      const draft = await workbench.load(WORKSPACE, GRAPH);
      expect(draftNode(draft)?.skillRef?.variant?.skillMarkdown).toBe(v1.skillMarkdown);
      const rows = await listSkillVersionRows(db, {
        workspaceId: WORKSPACE,
        graphId: GRAPH,
        nodeId: NODE,
      });
      expect(rows.find((row) => row.id === candidate.version.id)?.status).toBe('active');
      const retiredEvents = (await db.select().from(skillVersionEvents)).filter(
        (event) => event.kind === 'retired',
      );
      expect(retiredEvents.some((event) => event.baselineVersionId === candidate.version.id)).toBe(
        true,
      );
    });
  });

  it('retire with restoreBase:true drops the draft variant and clears the active pointer', async () => {
    await withDb(async (db) => {
      const workbench = createWorkbenchStore(db);
      const v1 = pkg('v1');
      await seedDraft(db, workbench, v1);
      const deps = makeDeps(db, workbench);
      const active = await register(deps, v1);
      await promoteVersion(deps, { versionId: active.version.id });
      const result = await retireVersion(deps, {
        versionId: active.version.id,
        restoreBase: true,
        reason: 'restore public base',
      });
      expect(result.changed).toBe(true);
      const pointer = (await db.select().from(skillVersionPointers))[0]!;
      expect(pointer.activeVersionId).toBeNull();
      const draft = await workbench.load(WORKSPACE, GRAPH);
      expect(draftNode(draft)?.skillRef?.variant).toBeUndefined();
    });
  });

  it('rolls back only to stable versions, writes an idempotent event and returns changed:false on replay', async () => {
    await withDb(async (db) => {
      const workbench = createWorkbenchStore(db);
      const v1 = pkg('v1');
      const v2 = pkg('v2');
      const v3 = pkg('v3');
      await seedDraft(db, workbench, v1);
      const deps = makeDeps(db, workbench);
      const version1 = await register(deps, v1);
      await promoteVersion(deps, { versionId: version1.version.id });
      const version2 = await register(deps, v2);
      await promoteVersion(deps, { versionId: version2.version.id });
      const candidate3 = await register(deps, v3);

      const invalid = await rollbackToVersion(deps, {
        workspaceId: WORKSPACE,
        graphId: GRAPH,
        nodeId: NODE,
        targetVersionId: candidate3.version.id,
        actor: 'manual',
        reasonCode: 'manual_rollback',
      }).catch((error: unknown) => error);
      expect(invalid).toBeInstanceOf(SkillVersionTransitionError);
      expect((invalid as SkillVersionTransitionError).code).toBe('invalid_rollback_target');

      const rolled = await rollbackToVersion(deps, {
        workspaceId: WORKSPACE,
        graphId: GRAPH,
        nodeId: NODE,
        targetVersionId: version1.version.id,
        actor: 'manual',
        reasonCode: 'manual_rollback',
      });
      expect(rolled.changed).toBe(true);
      expect(rolled.fromVersionId).toBe(version2.version.id);
      expect(rolled.toVersionId).toBe(version1.version.id);
      expect(rolled.revision).toBe(4);
      expect(rolled.pointer?.activeVersionId).toBe(version1.version.id);
      expect(rolled.pointer?.evolutionFrozenAt).toBeNull();

      const draft = await workbench.load(WORKSPACE, GRAPH);
      expect(draftNode(draft)?.skillRef?.variant?.skillMarkdown).toBe(v1.skillMarkdown);
      const rows = await listSkillVersionRows(db, {
        workspaceId: WORKSPACE,
        graphId: GRAPH,
        nodeId: NODE,
      });
      expect(rows.find((row) => row.id === version1.version.id)?.status).toBe('active');
      expect(rows.find((row) => row.id === version2.version.id)?.status).toBe('rolled_back');

      const rollbackEvents = (await db.select().from(skillVersionEvents)).filter(
        (event) => event.kind === 'rolled_back',
      );
      expect(rollbackEvents).toHaveLength(1);
      expect(rollbackEvents[0]).toMatchObject({
        actor: 'manual',
        versionId: version2.version.id,
        baselineVersionId: version1.version.id,
      });
      expect(rollbackEvents[0]?.detail).toMatchObject({ reason: 'manual_rollback' });

      const replay = await rollbackToVersion(deps, {
        workspaceId: WORKSPACE,
        graphId: GRAPH,
        nodeId: NODE,
        targetVersionId: version1.version.id,
        actor: 'manual',
        reasonCode: 'manual_rollback',
      });
      expect(replay.changed).toBe(false);
      expect((await db.select().from(skillVersionEvents)).filter((e) => e.kind === 'rolled_back'))
        .toHaveLength(1);
    });
  });

  it('auto rollback freezes the pointer with a monotonic epoch', async () => {
    await withDb(async (db) => {
      const workbench = createWorkbenchStore(db);
      const v1 = pkg('v1');
      const v2 = pkg('v2');
      await seedDraft(db, workbench, v1);
      const deps = makeDeps(db, workbench);
      const version1 = await register(deps, v1);
      await promoteVersion(deps, { versionId: version1.version.id });
      const version2 = await register(deps, v2);
      await promoteVersion(deps, { versionId: version2.version.id });

      const rolled = await rollbackToVersion(deps, {
        workspaceId: WORKSPACE,
        graphId: GRAPH,
        nodeId: NODE,
        targetVersionId: version1.version.id,
        actor: 'auto',
        reasonCode: 'consecutive_failures',
      });
      expect(rolled.changed).toBe(true);
      expect(rolled.pointer?.activeVersionId).toBe(version1.version.id);
      expect(rolled.pointer?.epoch).toBe(3);
      expect(rolled.pointer?.evolutionFrozenAt).toBeInstanceOf(Date);
      expect(rolled.pointer?.evolutionFrozenUntil).toBeNull();
      expect(rolled.pointer?.evolutionFrozenReason).toBe('consecutive_failures');
      const event = (await db.select().from(skillVersionEvents)).find(
        (row) => row.kind === 'rolled_back',
      );
      expect(event).toMatchObject({ actor: 'auto', versionId: version2.version.id });
      expect(event?.detail).toMatchObject({ reason: 'consecutive_failures' });
    });
  });

  it('lazily backfills historical applied proposals with newest active and others retired', async () => {
    await withDb(async (db) => {
      const workbench = createWorkbenchStore(db);
      const v0 = pkg('v0');
      const v1 = pkg('v1');
      const v2 = pkg('v2');
      await seedDraft(db, workbench, v2);
      const deps = makeDeps(db, workbench);
      await db.insert(skillEvolutionProposals).values([
        {
          id: 'sep-old',
          workspaceId: WORKSPACE,
          graphId: GRAPH,
          nodeId: NODE,
          baseRevision: 1,
          preChangeRevision: 1,
          previousVariant: v0,
          proposedVariant: v1,
          summary: 'old applied',
          status: 'applied',
          createdAt: new Date('2026-01-01T00:00:00Z'),
        },
        {
          id: 'sep-new',
          workspaceId: WORKSPACE,
          graphId: GRAPH,
          nodeId: NODE,
          baseRevision: 2,
          preChangeRevision: 2,
          previousVariant: v1,
          proposedVariant: v2,
          summary: 'new applied',
          status: 'applied',
          createdAt: new Date('2026-01-02T00:00:00Z'),
        },
        {
          id: 'sep-pending',
          workspaceId: WORKSPACE,
          graphId: GRAPH,
          nodeId: NODE,
          baseRevision: 3,
          preChangeRevision: 3,
          previousVariant: v2,
          proposedVariant: pkg('v3'),
          summary: 'pending ignored',
          status: 'pending',
          createdAt: new Date('2026-01-03T00:00:00Z'),
        },
      ]);

      const backfilled = await backfillHistoricalAppliedProposals(deps, {
        workspaceId: WORKSPACE,
        graphId: GRAPH,
        graph: graphWith(NODE, v2),
      });
      expect(backfilled.changed).toBe(true);
      expect(backfilled.versionIds).toHaveLength(2);

      const rows = await listSkillVersionRows(db, {
        workspaceId: WORKSPACE,
        graphId: GRAPH,
        nodeId: NODE,
      });
      expect(rows).toHaveLength(2);
      const newestHash = skillVariantHash(variantOverride(NODE, v2));
      const newestId = computeSkillVersionId(GRAPH, NODE, newestHash);
      expect(rows.find((row) => row.id === newestId)?.status).toBe('active');
      const oldHash = skillVariantHash(variantOverride(NODE, v1));
      const oldId = computeSkillVersionId(GRAPH, NODE, oldHash);
      expect(rows.find((row) => row.id === oldId)?.status).toBe('retired');
      const pointer = (await db.select().from(skillVersionPointers))[0]!;
      expect(pointer.activeVersionId).toBe(newestId);
      expect(pointer.epoch).toBe(1);
      const events = await db.select().from(skillVersionEvents);
      expect(events.filter((event) => event.kind === 'registered')).toHaveLength(2);

      const again = await backfillHistoricalAppliedProposals(deps, {
        workspaceId: WORKSPACE,
        graphId: GRAPH,
        graph: graphWith(NODE, v2),
      });
      expect(again.changed).toBe(false);
    });
  });

  it('decorates node states with activeVersion/versions/trial/lastRollback/frozen', async () => {
    await withDb(async (db) => {
      const workbench = createWorkbenchStore(db);
      const v1 = pkg('v1');
      await seedDraft(db, workbench, v1);
      const deps = makeDeps(db, workbench);
      const version = await register(deps, v1);
      await promoteVersion(deps, { versionId: version.version.id });
      await db.insert(skillVersionTrials).values({
        id: 'trial-1',
        workspaceId: WORKSPACE,
        graphId: GRAPH,
        nodeId: NODE,
        candidateVersionId: version.version.id,
        mode: 'nextN',
        status: 'running',
        targetSamples: 5,
        completedSamples: 1,
        runIds: ['run-1'],
        createdAt: new Date('2026-02-01T00:00:00Z'),
        startedAt: new Date('2026-02-01T00:00:00Z'),
      });
      await db.insert(skillVersionEvents).values({
        id: 'evt-rollback',
        workspaceId: WORKSPACE,
        graphId: GRAPH,
        nodeId: NODE,
        versionId: version.version.id,
        kind: 'rolled_back',
        actor: 'auto',
        detail: { reason: 'test' },
        createdAt: new Date('2026-02-02T00:00:00Z'),
      });
      const frozenAt = new Date('2026-02-03T00:00:00Z');
      await db
        .update(skillVersionPointers)
        .set({
          evolutionFrozenAt: frozenAt,
          evolutionFrozenUntil: null,
          evolutionFrozenReason: 'consecutive_failures',
          updatedAt: frozenAt,
        })
        .where(eq(skillVersionPointers.nodeId, NODE));

      const decorated = await decorateVersionNodeStates(deps, graphWith(NODE, v1), {});
      const state = decorated[NODE]!;
      expect(state.activeVersion?.id).toBe(version.version.id);
      expect(state.versions).toHaveLength(1);
      expect(state.versions?.[0]?.status).toBe('active');
      expect(state.trial?.id).toBe('trial-1');
      expect(state.trial?.mode).toBe('nextN');
      expect(typeof state.trial?.createdAt).toBe('string');
      expect(state.lastRollback?.id).toBe('evt-rollback');
      expect(state.lastRollback?.kind).toBe('rolled_back');
      expect(state.frozen?.frozenAt).toBe(frozenAt.toISOString());
      expect(state.frozen?.reason).toBe('consecutive_failures');
      expect(state.frozen?.epoch).toBe(1);
    });
  });

  it('lists versions with stats and Date→ISO conversion', async () => {
    await withDb(async (db) => {
      const workbench = createWorkbenchStore(db);
      const v1 = pkg('v1');
      await seedDraft(db, workbench, v1);
      const deps = makeDeps(db, workbench);
      const version = await register(deps, v1);
      await promoteVersion(deps, { versionId: version.version.id });
      await db.insert(skillVersionSamples).values({
        id: 'svs-1',
        workspaceId: WORKSPACE,
        graphId: GRAPH,
        nodeId: NODE,
        versionId: version.version.id,
        runId: 'run-1',
        attempt: 1,
        skillId: 'writer',
        skillVersion: '1.0.0',
        outcome: 'succeeded',
        durationMs: 1000,
        modelCalls: 2,
        createdAt: new Date('2026-03-01T00:00:00Z'),
      });
      const list = await listSkillVersionsWithStats(deps, {
        workspaceId: WORKSPACE,
        graphId: GRAPH,
        nodeId: NODE,
      });
      expect(list).toHaveLength(1);
      expect(list[0]?.stats).toMatchObject({
        versionId: version.version.id,
        sampleCount: 1,
        successCount: 1,
        successRate: 1,
      });
      expect(typeof list[0]?.createdAt).toBe('string');
      const view = toSkillVersionView(version.version);
      expect(view.createdAt).toBe(version.version.createdAt.toISOString());
      expect(view.status).toBe('candidate');
    });
  });
});

describe('Issue #110 rework: pointer reservation guards and active-row cleanup', () => {
  it('fails closed on an uncommitted reservation but allows a manually edited draft (block 1/2)', async () => {
    await withDb(async (db) => {
      const workbench = createWorkbenchStore(db);
      await seedDraft(db, workbench, pkg('v1'));
      const deps = makeDeps(db, workbench);
      const v1 = await register(deps, pkg('v1'));
      await promoteVersion(deps, { versionId: v1.version.id });
      const v2 = await register(deps, pkg('v2'));
      const v3 = await register(deps, pkg('v3'));

      // Simulate another request holding an uncommitted reservation: pointer says v2 but the
      // version row is still `candidate`.
      await db
        .update(skillVersionPointers)
        .set({ activeVersionId: v2.version.id, epoch: 2 })
        .where(eq(skillVersionPointers.nodeId, NODE));
      const first = await promoteVersion(deps, { versionId: v3.version.id }).catch(
        (caught: unknown) => caught,
      );
      expect(first).toBeInstanceOf(SkillVersionPointerConflictError);

      // Once the pointer row is visibly active again, a manual draft edit must NOT deadlock:
      // the status-based reservation check allows promote to proceed and repair the draft.
      await db
        .update(skillVersions)
        .set({ status: 'active' })
        .where(eq(skillVersions.id, v2.version.id));
      const promoted = await promoteVersion(deps, { versionId: v3.version.id });
      expect(promoted.changed).toBe(true);
      const draft = await workbench.load(WORKSPACE, GRAPH);
      const step = draft?.graph.nodes.find((node) => node.id === NODE) as StepNode;
      expect(step.skillRef?.variant?.skillMarkdown ?? '').toContain('Writer v3');
    });
  });

  it('detects an uncommitted restoreBase reservation with a null pointer (block 2)', async () => {
    await withDb(async (db) => {
      const workbench = createWorkbenchStore(db);
      await seedDraft(db, workbench, pkg('v1'));
      const deps = makeDeps(db, workbench);
      const v1 = await register(deps, pkg('v1'));
      await promoteVersion(deps, { versionId: v1.version.id });
      const v2 = await register(deps, pkg('v2'));
      // restoreBase reserves active=null before it can retire v1 in `skill_versions`.
      await db
        .update(skillVersionPointers)
        .set({ activeVersionId: null, epoch: 2 })
        .where(eq(skillVersionPointers.nodeId, NODE));
      const conflict = await promoteVersion(deps, { versionId: v2.version.id }).catch(
        (caught: unknown) => caught,
      );
      expect(conflict).toBeInstanceOf(SkillVersionPointerConflictError);
    });
  });

  it('retiring an active version leaves exactly one active row even when a stale active exists', async () => {
    await withDb(async (db) => {
      const workbench = createWorkbenchStore(db);
      await seedDraft(db, workbench, pkg('v1'));
      const deps = makeDeps(db, workbench);
      const v1 = await register(deps, pkg('v1'));
      await promoteVersion(deps, { versionId: v1.version.id });
      const v2 = await register(deps, pkg('v2'));
      await promoteVersion(deps, { versionId: v2.version.id });
      // Simulate a compensation leaving v1 active alongside v2.
      await db
        .update(skillVersions)
        .set({ status: 'active' })
        .where(eq(skillVersions.id, v1.version.id));

      await retireVersion(deps, {
        versionId: v2.version.id,
        fallbackVersionId: v1.version.id,
      });
      const rows = await db.select().from(skillVersions);
      expect(rows.filter((row) => row.status === 'active')).toHaveLength(1);
      expect(rows.find((row) => row.id === v1.version.id)?.status).toBe('active');
      expect(rows.find((row) => row.id === v2.version.id)?.status).toBe('retired');
    });
  });
});

  it('refuses to retire a version that is no longer the pointer active (block 3)', async () => {
    await withDb(async (db) => {
      const workbench = createWorkbenchStore(db);
      await seedDraft(db, workbench, pkg('v1'));
      const deps = makeDeps(db, workbench);
      const v1 = await register(deps, pkg('v1'));
      await promoteVersion(deps, { versionId: v1.version.id });
      const v2 = await register(deps, pkg('v2'));
      await promoteVersion(deps, { versionId: v2.version.id });
      // Stale row: v1 still says active while the pointer already names v2.
      await db
        .update(skillVersions)
        .set({ status: 'active' })
        .where(eq(skillVersions.id, v1.version.id));
      const conflict = await retireVersion(deps, {
        versionId: v1.version.id,
        fallbackVersionId: v2.version.id,
      }).catch((caught: unknown) => caught);
      expect(conflict).toBeInstanceOf(SkillVersionPointerConflictError);
      const pointer = (await db.select().from(skillVersionPointers))[0]!;
      expect(pointer.activeVersionId).toBe(v2.version.id);
    });
  });

  it('restoreBase retirement leaves no orphan active row behind (block 3)', async () => {
    await withDb(async (db) => {
      const workbench = createWorkbenchStore(db);
      await seedDraft(db, workbench, pkg('v1'));
      const deps = makeDeps(db, workbench);
      const v1 = await register(deps, pkg('v1'));
      await promoteVersion(deps, { versionId: v1.version.id });
      const orphan = await register(deps, pkg('orphan'));
      await db
        .update(skillVersions)
        .set({ status: 'active' })
        .where(eq(skillVersions.id, orphan.version.id));

      await retireVersion(deps, { versionId: v1.version.id, restoreBase: true });
      const rows = await db.select().from(skillVersions);
      expect(rows.filter((row) => row.status === 'active')).toHaveLength(0);
      const pointer = (await db.select().from(skillVersionPointers))[0]!;
      expect(pointer.activeVersionId).toBeNull();
    });
  });
