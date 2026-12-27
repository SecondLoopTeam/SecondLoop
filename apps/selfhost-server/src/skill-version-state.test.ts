import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { drizzle } from 'drizzle-orm/postgres-js';
import type { PgDatabase } from 'drizzle-orm/pg-core';
import postgres from 'postgres';
import { eq, sql } from 'drizzle-orm';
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
  applyVariantsWithPointer,
  backfillHistoricalAppliedProposals,
  decorateVersionNodeStates,
  healDivergedPointers,
  listSkillVersionRows,
  listSkillVersionsWithStats,
  pointerEpochCondition,
  promoteVersion,
  registerVersionCandidate,
  restoreVersionSnapshots,
  retireVersion,
  rollbackToVersion,
  sanitizeSkillVersionSummary,
  switchActiveVersionGuarded,
  syncPointersToDraft,
  toSkillVersionView,
  type VersionStatusSnapshot,
} from './skill-version-state.js';
import {
  insertSkillEvolutionProposal,
  latestAppliedSkillEvolutionProposal,
  listSkillEvolutionProposals,
} from './skill-evolve-guard.js';
import { supersedePendingProposals } from './skill-evolve-runtime.js';
import { resolveEvolutionRollbackContext } from './skill-degradation-monitor.js';
import { RevisionConflict, mutateDraft, undoDraft } from './workbench-routes.js';
import { redoDraft } from './redo-routes.js';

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

/**
 * Same schema as {@link withDb} but WITH the `skill_versions_active_node_idx` partial unique
 * index, so ordering bugs (two active rows / `23505`) actually surface. Kept separate because
 * older Issue #110 tests deliberately seed duplicate actives and would break under the index.
 */
async function withActiveIndex<T>(run: (db: PgDatabase<any>) => Promise<T>): Promise<T> {
  const schema = `db_test_${randomUUID().replaceAll('-', '')}`;
  const client = postgres(testDatabaseUrl(), { max: 1 });
  try {
    await client.unsafe(`CREATE SCHEMA "${schema}"`);
    await client.unsafe(`SET search_path TO "${schema}"`);
    for (const statement of DDL) await client.unsafe(statement);
    await client.unsafe(
      `CREATE UNIQUE INDEX "skill_versions_active_node_idx" ON "skill_versions" ("workspace_id","graph_id","node_id") WHERE "status" = 'active'`,
    );
    return await run(drizzle(client) as unknown as PgDatabase<any>);
  } finally {
    await client.unsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await client.end({ timeout: 5 });
  }
}

/**
 * Same schema as {@link withDb} but with a `max: 2` pooled client whose every connection pins
 * `search_path` to the throwaway schema, so two `registerVersionCandidate` calls actually race on
 * two backends instead of being interleaved on a single connection. `options=-c search_path=…` is
 * a libpq startup parameter applied to every pooled connection.
 */
async function withConcurrentDb<T>(run: (db: PgDatabase<any>) => Promise<T>): Promise<T> {
  const schema = `db_test_${randomUUID().replaceAll('-', '')}`;
  const admin = postgres(testDatabaseUrl(), { max: 1 });
  try {
    await admin.unsafe(`CREATE SCHEMA "${schema}"`);
  } finally {
    await admin.end({ timeout: 5 });
  }
  const client = postgres(testDatabaseUrl(), {
    max: 2,
    connection: { options: `-c search_path=${schema}` },
  });
  try {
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
      expect(list.versions).toHaveLength(1);
      expect(list.totalVersions).toBe(1);
      expect(list.events).toEqual([]);
      expect(list.versions[0]?.stats).toMatchObject({
        versionId: version.version.id,
        sampleCount: 1,
        successCount: 1,
        successRate: 1,
      });
      expect(list.versions[0]?.versionNumber).toBe(1);
      expect(typeof list.versions[0]?.createdAt).toBe('string');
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

describe('Issue #146: unified apply + source isolation', () => {
  const autoProposal = (
    id: string,
    origin: 'auto_evolution' | 'step_fix',
    status: 'pending' | 'applied' | 'rejected' | 'superseded' | 'rolled_back',
  ) => ({
    id,
    workspaceId: WORKSPACE,
    graphId: GRAPH,
    nodeId: NODE,
    baseRevision: 1,
    preChangeRevision: 1,
    previousVariant: pkg('v1'),
    proposedVariant: pkg('v2'),
    summary: id,
    status,
    origin,
  });

  it('applyVariantsWithPointer lands a manual baseline and batch-links supersede/cancel/unfreeze', async () => {
    await withDb(async (db) => {
      const workbench = createWorkbenchStore(db);
      const v1 = pkg('v1');
      const v2 = pkg('v2');
      await seedDraft(db, workbench, v1);
      const deps = makeDeps(db, workbench);

      const saveAs = (variant: SkillVariantPackage) => async (): Promise<void> => {
        const d = await workbench.load(WORKSPACE, GRAPH);
        const saved = await workbench.save({
          workspaceId: WORKSPACE,
          graphId: GRAPH,
          graph: graphWith(NODE, variant),
          blackboard: BLACKBOARD,
          positions: d!.positions,
          baseRevision: d!.revision,
          pushUndo: true,
        });
        if (!saved.ok) throw new Error('save conflict');
      };

      // Put v1 live first.
      await applyVariantsWithPointer(deps, {
        graphId: GRAPH,
        origin: 'manual_edit',
        targets: [{ nodeId: NODE, variant: v1, node: draftNode(await workbench.load(WORKSPACE, GRAPH)) }],
        saveDraft: saveAs(v1),
      });
      const v1Id = computeSkillVersionId(GRAPH, NODE, skillVariantHash(variantOverride(NODE, v1)));
      const v2Id = computeSkillVersionId(GRAPH, NODE, skillVariantHash(variantOverride(NODE, v2)));

      // Seed an auto pending proposal, a running trial, and a degraded freeze.
      const prop = await insertSkillEvolutionProposal(deps, {
        workspaceId: WORKSPACE,
        graphId: GRAPH,
        nodeId: NODE,
        baseRevision: 1,
        preChangeRevision: 1,
        previousVariant: v1,
        proposedVariant: v2,
        summary: 'auto',
        status: 'pending',
        origin: 'auto_evolution',
      });
      await db.insert(skillVersionTrials).values({
        id: 'trial-1',
        workspaceId: WORKSPACE,
        graphId: GRAPH,
        nodeId: NODE,
        candidateVersionId: v2Id,
        mode: 'shadow',
        status: 'running',
        targetSamples: 3,
      });
      await db
        .update(skillVersionPointers)
        .set({ evolutionFrozenAt: new Date(), evolutionFrozenReason: 'degraded' })
        .where(eq(skillVersionPointers.nodeId, NODE));

      const draft2 = await workbench.load(WORKSPACE, GRAPH);
      const result = await applyVariantsWithPointer(deps, {
        graphId: GRAPH,
        origin: 'manual_edit',
        targets: [{ nodeId: NODE, variant: v2, node: draftNode(draft2) }],
        saveDraft: saveAs(v2),
      });

      expect(result.applySummary).toBeDefined();
      expect(result.applySummary!.newActiveVersionId).toBe(v2Id);
      expect(result.applySummary!.expiredProposalIds).toEqual([prop.id]);
      expect(result.applySummary!.cancelledTrialIds).toEqual(['trial-1']);
      expect(result.applySummary!.unfrozen).toBe(true);

      const v1Row = (await db.select().from(skillVersions).where(eq(skillVersions.id, v1Id)))[0]!;
      const v2Row = (await db.select().from(skillVersions).where(eq(skillVersions.id, v2Id)))[0]!;
      expect(v1Row.status).toBe('retired');
      expect(v2Row.status).toBe('active');
      expect(v2Row.origin).toBe('manual_edit');

      const propRow = (
        await db.select().from(skillEvolutionProposals).where(eq(skillEvolutionProposals.id, prop.id))
      )[0]!;
      expect(propRow.status).toBe('superseded');
      expect(propRow.expiredReason).toBe('superseded_by_user_edit');
      const trialRow = (await db.select().from(skillVersionTrials).where(eq(skillVersionTrials.id, 'trial-1')))[0]!;
      expect(trialRow.status).toBe('cancelled');
      const pointer = (await db.select().from(skillVersionPointers))[0]!;
      expect(pointer.activeVersionId).toBe(v2Id);
      expect(pointer.evolutionFrozenAt).toBeNull();
      expect(pointer.evolutionFrozenReason).toBeNull();
    });
  });

  it('supersedePendingProposals only supersedes auto_evolution pendings', async () => {
    await withDb(async (db) => {
      const workbench = createWorkbenchStore(db);
      await seedDraft(db, workbench, pkg('v1'));
      await db.insert(skillEvolutionProposals).values([
        autoProposal('sep-auto', 'auto_evolution', 'pending'),
        autoProposal('sep-fix', 'step_fix', 'pending'),
      ]);
      await supersedePendingProposals(db, { workspaceId: WORKSPACE, graphId: GRAPH, nodeId: NODE });
      const rows = await db.select().from(skillEvolutionProposals);
      const byId = new Map(rows.map((row) => [row.id, row.status]));
      expect(byId.get('sep-auto')).toBe('superseded');
      expect(byId.get('sep-fix')).toBe('pending');
    });
  });

  it('listSkillEvolutionProposals isolates origins and can opt out', async () => {
    await withDb(async (db) => {
      const workbench = createWorkbenchStore(db);
      await seedDraft(db, workbench, pkg('v1'));
      const deps = makeDeps(db, workbench);
      await db.insert(skillEvolutionProposals).values([
        autoProposal('sep-auto', 'auto_evolution', 'pending'),
        autoProposal('sep-fix', 'step_fix', 'applied'),
      ]);
      const autoOnly = await listSkillEvolutionProposals(deps, WORKSPACE, GRAPH);
      expect(autoOnly.map((row) => row.id)).toEqual(['sep-auto']);
      const all = await listSkillEvolutionProposals(deps, WORKSPACE, GRAPH, NODE, { origin: 'all' });
      expect(all.map((row) => row.id).sort()).toEqual(['sep-auto', 'sep-fix']);
    });
  });

  it('healDivergedPointers repairs a forked pointer once and is idempotent', async () => {
    await withDb(async (db) => {
      const workbench = createWorkbenchStore(db);
      const v1 = pkg('v1');
      const v2 = pkg('v2');
      await seedDraft(db, workbench, v1);
      const deps = makeDeps(db, workbench);
      // v1 live via pointer.
      await applyVariantsWithPointer(deps, {
        graphId: GRAPH,
        origin: 'manual_edit',
        targets: [{ nodeId: NODE, variant: v1, node: draftNode(await workbench.load(WORKSPACE, GRAPH)) }],
        saveDraft: async () => {},
      });
      const v1Id = computeSkillVersionId(GRAPH, NODE, skillVariantHash(variantOverride(NODE, v1)));
      const v2Id = computeSkillVersionId(GRAPH, NODE, skillVariantHash(variantOverride(NODE, v2)));
      // Draft diverges to v2 without touching the pointer (historical fork).
      const d = await workbench.load(WORKSPACE, GRAPH);
      await workbench.save({
        workspaceId: WORKSPACE,
        graphId: GRAPH,
        graph: graphWith(NODE, v2),
        blackboard: BLACKBOARD,
        positions: d!.positions,
        baseRevision: d!.revision,
        pushUndo: true,
      });

      const first = await healDivergedPointers(deps, { graphId: GRAPH });
      expect(first.changed).toBe(true);
      expect(first.healedNodeIds).toEqual([NODE]);
      const pointer = (await db.select().from(skillVersionPointers))[0]!;
      expect(pointer.activeVersionId).toBe(v2Id);
      const v1Row = (await db.select().from(skillVersions).where(eq(skillVersions.id, v1Id)))[0]!;
      expect(v1Row.status).toBe('retired');
      const v2Row = (await db.select().from(skillVersions).where(eq(skillVersions.id, v2Id)))[0]!;
      expect(v2Row.status).toBe('active');
      expect(v2Row.origin).toBe('manual_edit');

      const second = await healDivergedPointers(deps, { graphId: GRAPH });
      expect(second.changed).toBe(false);
    });
  });
});

describe('Issue #146 R1: apply compensation, origin reconciliation, sync & degradation fallback', () => {
  async function saveAs(
    workbench: ReturnType<typeof createWorkbenchStore>,
    variant: SkillVariantPackage,
  ): Promise<() => Promise<void>> {
    return async () => {
      const d = await workbench.load(WORKSPACE, GRAPH);
      const saved = await workbench.save({
        workspaceId: WORKSPACE,
        graphId: GRAPH,
        graph: graphWith(NODE, variant),
        blackboard: BLACKBOARD,
        positions: d!.positions,
        baseRevision: d!.revision,
        pushUndo: true,
      });
      if (!saved.ok) throw new Error('save conflict');
    };
  }

  it('compensates pointer + status when the draft save fails, leaving no double active (with the unique index)', async () => {
    await withActiveIndex(async (db) => {
      const workbench = createWorkbenchStore(db);
      const v1 = pkg('v1');
      const v2 = pkg('v2');
      await seedDraft(db, workbench, v1);
      const deps = makeDeps(db, workbench);
      // Land v1 live first.
      await applyVariantsWithPointer(deps, {
        graphId: GRAPH,
        origin: 'manual_edit',
        targets: [{ nodeId: NODE, variant: v1, node: draftNode(await workbench.load(WORKSPACE, GRAPH)) }],
        saveDraft: await saveAs(workbench, v1),
      });
      const v1Id = computeSkillVersionId(GRAPH, NODE, skillVariantHash(variantOverride(NODE, v1)));
      const v2Id = computeSkillVersionId(GRAPH, NODE, skillVariantHash(variantOverride(NODE, v2)));

      // Applying v2 succeeds through linkage but the draft save throws (simulated CAS loss).
      await expect(
        applyVariantsWithPointer(deps, {
          graphId: GRAPH,
          origin: 'step_fix',
          targets: [{ nodeId: NODE, variant: v2, node: draftNode(await workbench.load(WORKSPACE, GRAPH)) }],
          saveDraft: async () => {
            throw new Error('draft-cas-lost');
          },
        }),
      ).rejects.toThrow('draft-cas-lost');

      const pointer = (await db.select().from(skillVersionPointers))[0]!;
      expect(pointer.activeVersionId).toBe(v1Id);
      const rows = await db.select().from(skillVersions);
      const active = rows.filter((row) => row.status === 'active');
      expect(active).toHaveLength(1);
      expect(active[0]!.id).toBe(v1Id);
      const v2Row = rows.find((row) => row.id === v2Id)!;
      expect(v2Row.status).toBe('candidate');
    });
  });

  it('retires the old active before activating (no 23505) and reuses a pre-registered candidate row', async () => {
    await withActiveIndex(async (db) => {
      const workbench = createWorkbenchStore(db);
      const v1 = pkg('v1');
      const v2 = pkg('v2');
      await seedDraft(db, workbench, v1);
      const deps = makeDeps(db, workbench);
      await applyVariantsWithPointer(deps, {
        graphId: GRAPH,
        origin: 'manual_edit',
        targets: [{ nodeId: NODE, variant: v1, node: draftNode(await workbench.load(WORKSPACE, GRAPH)) }],
        saveDraft: await saveAs(workbench, v1),
      });
      const v1Id = computeSkillVersionId(GRAPH, NODE, skillVariantHash(variantOverride(NODE, v1)));
      const v2Id = computeSkillVersionId(GRAPH, NODE, skillVariantHash(variantOverride(NODE, v2)));
      // Pre-register v2 as a *candidate* row, exercising the reuse branch under the index.
      await registerVersionCandidate(deps, {
        workspaceId: WORKSPACE,
        graphId: GRAPH,
        nodeId: NODE,
        variant: v2,
        node: draftNode(await workbench.load(WORKSPACE, GRAPH)),
        status: 'candidate',
      });
      const res = await applyVariantsWithPointer(deps, {
        graphId: GRAPH,
        origin: 'manual_edit',
        targets: [{ nodeId: NODE, variant: v2, node: draftNode(await workbench.load(WORKSPACE, GRAPH)) }],
        saveDraft: await saveAs(workbench, v2),
      });
      expect(res.applySummary!.newActiveVersionId).toBe(v2Id);
      const rows = await db.select().from(skillVersions);
      const active = rows.filter((row) => row.status === 'active');
      expect(active).toHaveLength(1);
      expect(active[0]!.id).toBe(v2Id);
      expect(rows.find((row) => row.id === v1Id)!.status).toBe('retired');
      // Re-applying the same content is a no-op (already active) and keeps a single active row.
      const again = await applyVariantsWithPointer(deps, {
        graphId: GRAPH,
        origin: 'manual_edit',
        targets: [{ nodeId: NODE, variant: v2, node: draftNode(await workbench.load(WORKSPACE, GRAPH)) }],
        saveDraft: async () => {},
      });
      expect((await db.select().from(skillVersions)).filter((row) => row.status === 'active')).toHaveLength(1);
      expect(again.applySummary).toBeUndefined();
    });
  });

  it('reconciles origin both ways when a content hash is reused', async () => {
    await withDb(async (db) => {
      const workbench = createWorkbenchStore(db);
      const v1 = pkg('v1');
      const v2 = pkg('v2');
      await seedDraft(db, workbench, v1);
      const deps = makeDeps(db, workbench);
      const node = () => draftNode({ graph: graphWith(NODE, v1) } as never);
      // auto_evolution row for v2.
      const auto = await registerVersionCandidate(deps, {
        workspaceId: WORKSPACE,
        graphId: GRAPH,
        nodeId: NODE,
        variant: v2,
        node: node(),
        origin: 'auto_evolution',
      });
      expect(auto.version.origin).toBe('auto_evolution');
      // A user applies the SAME content as step_fix → the row is promoted to step_fix.
      const promoted = await registerVersionCandidate(deps, {
        workspaceId: WORKSPACE,
        graphId: GRAPH,
        nodeId: NODE,
        variant: v2,
        node: node(),
        origin: 'step_fix',
      });
      expect(promoted.inserted).toBe(false);
      expect(promoted.version.origin).toBe('step_fix');
      // A manual baseline for v1…
      const manual = await registerVersionCandidate(deps, {
        workspaceId: WORKSPACE,
        graphId: GRAPH,
        nodeId: NODE,
        variant: v1,
        node: node(),
        origin: 'manual_edit',
      });
      expect(manual.version.origin).toBe('manual_edit');
      // …is never downgraded when auto_evolution tries to reuse the same content.
      const notDowngraded = await registerVersionCandidate(deps, {
        workspaceId: WORKSPACE,
        graphId: GRAPH,
        nodeId: NODE,
        variant: v1,
        node: node(),
        origin: 'auto_evolution',
      });
      expect(notDowngraded.version.origin).toBe('manual_edit');
    });
  });

  it('latestApplied / degradation fallback never treats an applied step_fix as an auto baseline', async () => {
    await withDb(async (db) => {
      const workbench = createWorkbenchStore(db);
      const v1 = pkg('v1');
      const v2 = pkg('v2');
      await seedDraft(db, workbench, v2);
      const deps = makeDeps(db, workbench);
      await db.insert(skillEvolutionProposals).values({
        id: 'sep-fix-applied',
        workspaceId: WORKSPACE,
        graphId: GRAPH,
        nodeId: NODE,
        baseRevision: 1,
        preChangeRevision: 1,
        previousVariant: v1,
        proposedVariant: v2,
        summary: 'fix',
        status: 'applied',
        origin: 'step_fix',
      });
      const all = await latestAppliedSkillEvolutionProposal(deps, WORKSPACE, GRAPH, NODE);
      expect(all?.id).toBe('sep-fix-applied');
      const autoOnly = await latestAppliedSkillEvolutionProposal(deps, WORKSPACE, GRAPH, NODE, {
        origin: 'auto_evolution',
      });
      expect(autoOnly).toBeNull();
      const resolved = await resolveEvolutionRollbackContext(deps, {
        workspaceId: WORKSPACE,
        graphId: GRAPH,
        nodeId: NODE,
      });
      expect(resolved.context).toBeNull();
      expect(resolved.reason).toBe('no_active_version');
    });
  });

  it('syncPointersToDraft advances the pointer to the restored draft purely by content hash', async () => {
    await withActiveIndex(async (db) => {
      const workbench = createWorkbenchStore(db);
      const v1 = pkg('v1');
      const v2 = pkg('v2');
      await seedDraft(db, workbench, v1);
      const deps = makeDeps(db, workbench);
      await applyVariantsWithPointer(deps, {
        graphId: GRAPH,
        origin: 'manual_edit',
        targets: [{ nodeId: NODE, variant: v1, node: draftNode(await workbench.load(WORKSPACE, GRAPH)) }],
        saveDraft: async () => {},
      });
      const v1Id = computeSkillVersionId(GRAPH, NODE, skillVariantHash(variantOverride(NODE, v1)));
      const v2Id = computeSkillVersionId(GRAPH, NODE, skillVariantHash(variantOverride(NODE, v2)));
      // Undo/redo restore: the snapshot carries no version ids, only the old/new graphs.
      const summaries = await syncPointersToDraft(deps, {
        graphId: GRAPH,
        beforeGraph: graphWith(NODE, v1),
        afterGraph: graphWith(NODE, v2),
        origin: 'manual_edit',
      });
      expect(summaries).toHaveLength(1);
      expect(summaries[0]!.newActiveVersionId).toBe(v2Id);
      const pointer = (await db.select().from(skillVersionPointers))[0]!;
      expect(pointer.activeVersionId).toBe(v2Id);
      const rows = await db.select().from(skillVersions);
      expect(rows.find((row) => row.id === v1Id)!.status).toBe('retired');
      const v2Row = rows.find((row) => row.id === v2Id)!;
      expect(v2Row.status).toBe('active');
      expect(v2Row.origin).toBe('manual_edit');
      expect(rows.filter((row) => row.status === 'active')).toHaveLength(1);

      // Redo back to v1: the reverse snapshot must move the pointer back and swap active/retired.
      const redo = await syncPointersToDraft(deps, {
        graphId: GRAPH,
        beforeGraph: graphWith(NODE, v2),
        afterGraph: graphWith(NODE, v1),
        origin: 'manual_edit',
      });
      expect(redo).toHaveLength(1);
      expect(redo[0]!.newActiveVersionId).toBe(v1Id);
      const pointerRedo = (await db.select().from(skillVersionPointers))[0]!;
      expect(pointerRedo.activeVersionId).toBe(v1Id);
      const rowsRedo = await db.select().from(skillVersions);
      expect(rowsRedo.find((row) => row.id === v1Id)!.status).toBe('active');
      expect(rowsRedo.find((row) => row.id === v2Id)!.status).toBe('retired');
      expect(rowsRedo.filter((row) => row.status === 'active')).toHaveLength(1);
    });
  });

  it('mutateDraft maps origin agent→step_edit and user→manual_edit onto the registered version', async () => {
    const skillsRoot = await mkdtemp(join(tmpdir(), 'sl-146-origin-skills-'));
    try {
      await mkdir(join(skillsRoot, 'writer'));
      await writeFile(
        join(skillsRoot, 'writer', 'SKILL.md'),
        '---\nname: writer\ndescription: 写文案\nrole: business\nexecutionTier: agentic\ninputs: []\noutputs:\n  - slot: out\n    label: Out\n    required: true\n    dataType:\n      media: json\n      cardinality: single\nconfigSchema: []\n---\n\n# 写文案\n',
      );
      const run = async (origin: 'agent' | 'user'): Promise<string | undefined> => {
        let result: string | undefined;
        await withActiveIndex(async (db) => {
          const base = graphWith(NODE);
          let current = {
            graph: base,
            blackboard: BLACKBOARD,
            positions: {},
            revision: 1,
            canUndo: false,
            canRedo: false,
          };
          const workbench = {
            load: async () => current,
            save: async (params: { baseRevision: number; graph: GraphIR; blackboard: unknown }) => {
              if (params.baseRevision !== current.revision) return { ok: false as const, revision: current.revision };
              current = { ...current, graph: params.graph, revision: current.revision + 1, canUndo: true };
              return { ok: true as const, revision: current.revision, canUndo: true, canRedo: false };
            },
            canUndo: async () => true,
            canRedo: async () => false,
          };
          const deps = {
            config: { workspaceId: WORKSPACE, skillsRoot },
            db,
            workbench,
            workflows: { latest: async () => ({ graphId: GRAPH }) },
          } as unknown as Dependencies;
          await mutateDraft(deps, {
            graphId: GRAPH,
            baseRevision: 1,
            origin,
            mutations: [
              { kind: 'updateStep', nodeId: NODE, patch: { variant: variantOverride(NODE, pkg('edit')) } },
            ],
          });
          const rows = await db.select().from(skillVersions);
          result = rows.find((row) => row.status === 'active')?.origin ?? rows[0]?.origin;
        });
        return result;
      };
      expect(await run('agent')).toBe('step_edit');
      expect(await run('user')).toBe('manual_edit');
    } finally {
      await rm(skillsRoot, { recursive: true, force: true });
    }
  });
});

describe('Issue #146 R2: guarded switch, origin restore, accept-trial exclusion', () => {
  async function landLive(
    db: PgDatabase<any>,
    workbench: ReturnType<typeof createWorkbenchStore>,
    variant: SkillVariantPackage,
    origin: 'manual_edit' | 'auto_evolution' = 'manual_edit',
  ) {
    const deps = makeDeps(db, workbench);
    await applyVariantsWithPointer(deps, {
      graphId: GRAPH,
      origin,
      targets: [{ nodeId: NODE, variant, node: draftNode(await workbench.load(WORKSPACE, GRAPH)) }],
      saveDraft: async () => {
        const d = await workbench.load(WORKSPACE, GRAPH);
        await workbench.save({
          workspaceId: WORKSPACE,
          graphId: GRAPH,
          graph: graphWith(NODE, variant),
          blackboard: BLACKBOARD,
          positions: d!.positions,
          baseRevision: d!.revision,
          pushUndo: false,
        });
      },
    });
    return deps;
  }

  function failingSave(workbench: ReturnType<typeof createWorkbenchStore>) {
    return new Proxy(workbench, {
      get(target, prop) {
        if (prop === 'save') {
          return async () => {
            throw new Error('injected-save-failure');
          };
        }
        const value = (target as unknown as Record<string | symbol, unknown>)[prop];
        return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
      },
    });
  }

  it('restores a reused row’s original origin when the apply fails before commit', async () => {
    await withActiveIndex(async (db) => {
      const workbench = createWorkbenchStore(db);
      const v1 = pkg('v1');
      const v2 = pkg('v2');
      await seedDraft(db, workbench, v1);
      const deps = await landLive(db, workbench, v1);
      const v1Id = computeSkillVersionId(GRAPH, NODE, skillVariantHash(variantOverride(NODE, v1)));
      const v2Id = computeSkillVersionId(GRAPH, NODE, skillVariantHash(variantOverride(NODE, v2)));
      // Pre-insert v2 as an auto_evolution candidate; applying it as manual_edit would promote
      // its origin — the failure must roll that back to auto_evolution (not leave it mislabeled).
      await db.insert(skillVersions).values({
        id: v2Id,
        workspaceId: WORKSPACE,
        graphId: GRAPH,
        nodeId: NODE,
        contentHash: skillVariantHash(variantOverride(NODE, v2)),
        status: 'candidate',
        origin: 'auto_evolution',
        variant: variantOverride(NODE, v2) as never,
      });
      await expect(
        applyVariantsWithPointer(deps, {
          graphId: GRAPH,
          origin: 'manual_edit',
          targets: [{ nodeId: NODE, variant: v2, node: draftNode(await workbench.load(WORKSPACE, GRAPH)) }],
          saveDraft: async () => {
            throw new Error('boom');
          },
        }),
      ).rejects.toThrow('boom');
      const rows = await db.select().from(skillVersions);
      const v2Row = rows.find((row) => row.id === v2Id)!;
      expect(v2Row.origin).toBe('auto_evolution');
      expect(v2Row.status).toBe('candidate');
      const pointer = (await db.select().from(skillVersionPointers))[0]!;
      expect(pointer.activeVersionId).toBe(v1Id);
      expect(rows.filter((row) => row.status === 'active').map((row) => row.id)).toEqual([v1Id]);
    });
  });

  it('restoreVersionSnapshots dedupes a corrupt multi-active snapshot, keeping only the preferred active', async () => {
    // Base schema has no single-active index, so we can seed the corrupt input the helper defends against.
    await withDb(async (db) => {
      await db.insert(skillVersions).values([
        {
          id: 'skv_dup_a',
          workspaceId: WORKSPACE,
          graphId: GRAPH,
          nodeId: NODE,
          contentHash: 'hash-a',
          status: 'active',
          origin: 'auto_evolution',
        },
        {
          id: 'skv_dup_b',
          workspaceId: WORKSPACE,
          graphId: GRAPH,
          nodeId: NODE,
          contentHash: 'hash-b',
          status: 'active',
          origin: 'manual_edit',
        },
      ]);
      const snapshots: VersionStatusSnapshot[] = [
        { id: 'skv_dup_a', nodeId: NODE, status: 'active', origin: 'auto_evolution', activatedAt: null, retiredAt: null },
        { id: 'skv_dup_b', nodeId: NODE, status: 'active', origin: 'manual_edit', activatedAt: null, retiredAt: null },
      ];
      const workbench = createWorkbenchStore(db);
      await restoreVersionSnapshots(makeDeps(db, workbench), snapshots, 'skv_dup_b', 'test');
      const rows = await db.select().from(skillVersions);
      expect(rows.find((row) => row.id === 'skv_dup_b')!.status).toBe('active');
      expect(rows.find((row) => row.id === 'skv_dup_a')!.status).toBe('retired');
      expect(rows.filter((row) => row.status === 'active')).toHaveLength(1);
    });
  });

  it('switchActiveVersionGuarded restores the snapshot and throws when activation hits no row', async () => {
    await withActiveIndex(async (db) => {
      const workbench = createWorkbenchStore(db);
      const v1 = pkg('v1');
      const v2 = pkg('v2');
      await seedDraft(db, workbench, v1);
      const deps = await landLive(db, workbench, v1);
      const v1Id = computeSkillVersionId(GRAPH, NODE, skillVariantHash(variantOverride(NODE, v1)));
      await registerVersionCandidate(deps, {
        workspaceId: WORKSPACE,
        graphId: GRAPH,
        nodeId: NODE,
        variant: v2,
        node: draftNode(await workbench.load(WORKSPACE, GRAPH)),
        status: 'candidate',
        origin: 'manual_edit',
      });
      const pointer = (await db.select().from(skillVersionPointers))[0]!;
      const guard = pointerEpochCondition(WORKSPACE, GRAPH, NODE, pointer.epoch, v1Id);
      // Target id does not exist → the activation `returning` is empty → failure + revert.
      await expect(
        switchActiveVersionGuarded(deps, {
          workspaceId: WORKSPACE,
          graphId: GRAPH,
          nodeId: NODE,
          targetVersionId: 'skv_missing',
          demotePreviousTo: 'retired',
          previousActiveId: v1Id,
          epochGuard: guard,
          now: new Date(),
        }),
      ).rejects.toBeInstanceOf(SkillVersionPointerConflictError);
      const rows = await db.select().from(skillVersions);
      expect(rows.filter((row) => row.status === 'active').map((row) => row.id)).toEqual([v1Id]);
    });
  });

  it('promoteVersion compensates status + pointer when the draft save fails', async () => {
    await withActiveIndex(async (db) => {
      const workbench = createWorkbenchStore(db);
      const v1 = pkg('v1');
      const v2 = pkg('v2');
      await seedDraft(db, workbench, v1);
      const goodDeps = await landLive(db, workbench, v1);
      const v1Id = computeSkillVersionId(GRAPH, NODE, skillVariantHash(variantOverride(NODE, v1)));
      const v2Id = computeSkillVersionId(GRAPH, NODE, skillVariantHash(variantOverride(NODE, v2)));
      await registerVersionCandidate(goodDeps, {
        workspaceId: WORKSPACE,
        graphId: GRAPH,
        nodeId: NODE,
        variant: v2,
        node: draftNode(await workbench.load(WORKSPACE, GRAPH)),
        status: 'candidate',
        origin: 'manual_edit',
      });
      const deps = makeDeps(db, failingSave(workbench));
      await expect(
        promoteVersion(deps, { versionId: v2Id, workspaceId: WORKSPACE, graphId: GRAPH, nodeId: NODE }),
      ).rejects.toThrow('injected-save-failure');
      const rows = await db.select().from(skillVersions);
      expect(rows.filter((row) => row.status === 'active').map((row) => row.id)).toEqual([v1Id]);
      expect(rows.find((row) => row.id === v2Id)!.status).toBe('candidate');
      const pointer = (await db.select().from(skillVersionPointers))[0]!;
      expect(pointer.activeVersionId).toBe(v1Id);
      // Compensation fences forward (epoch only grows); the key invariant is the active id, not a
      // rollback of the epoch counter.
      expect(pointer.epoch).toBeGreaterThan(1);
    });
  });

  it('rollbackToVersion compensates status + pointer when the draft save fails', async () => {
    await withActiveIndex(async (db) => {
      const workbench = createWorkbenchStore(db);
      const v1 = pkg('v1');
      const v2 = pkg('v2');
      await seedDraft(db, workbench, v1);
      const deps = await landLive(db, workbench, v1);
      await landLive(db, workbench, v2);
      const v1Id = computeSkillVersionId(GRAPH, NODE, skillVariantHash(variantOverride(NODE, v1)));
      const v2Id = computeSkillVersionId(GRAPH, NODE, skillVariantHash(variantOverride(NODE, v2)));
      const failingDeps = makeDeps(db, failingSave(workbench));
      await expect(
        rollbackToVersion(failingDeps, {
          workspaceId: WORKSPACE,
          graphId: GRAPH,
          nodeId: NODE,
          targetVersionId: v1Id,
          actor: 'manual',
          reasonCode: 'r2-test',
        }),
      ).rejects.toThrow('injected-save-failure');
      const rows = await db.select().from(skillVersions);
      expect(rows.filter((row) => row.status === 'active').map((row) => row.id)).toEqual([v2Id]);
      expect(rows.find((row) => row.id === v1Id)!.status).toBe('retired');
      const pointer = (await db.select().from(skillVersionPointers))[0]!;
      expect(pointer.activeVersionId).toBe(v2Id);
    });
  });

  it('accept (promote with landingLinkage) keeps the adopted version’s own trial and labels expired proposals neutrally', async () => {
    await withActiveIndex(async (db) => {
      const workbench = createWorkbenchStore(db);
      const v1 = pkg('v1');
      const v2 = pkg('v2');
      await seedDraft(db, workbench, v1);
      const deps = await landLive(db, workbench, v1);
      const v2Id = computeSkillVersionId(GRAPH, NODE, skillVariantHash(variantOverride(NODE, v2)));
      await registerVersionCandidate(deps, {
        workspaceId: WORKSPACE,
        graphId: GRAPH,
        nodeId: NODE,
        variant: v2,
        node: draftNode(await workbench.load(WORKSPACE, GRAPH)),
        status: 'candidate',
        origin: 'auto_evolution',
      });
      await db.insert(skillVersionTrials).values([
        {
          id: 'trial-self',
          workspaceId: WORKSPACE,
          graphId: GRAPH,
          nodeId: NODE,
          candidateVersionId: v2Id,
          baselineVersionId: null,
          mode: 'shadow',
          status: 'running',
          targetSamples: 3,
          completedSamples: 0,
          runIds: [] as never,
        },
        {
          id: 'trial-other',
          workspaceId: WORKSPACE,
          graphId: GRAPH,
          nodeId: NODE,
          candidateVersionId: 'skv-other',
          baselineVersionId: null,
          mode: 'shadow',
          status: 'running',
          targetSamples: 3,
          completedSamples: 0,
          runIds: [] as never,
        },
      ]);
      await db.insert(skillEvolutionProposals).values({
        id: 'sep-auto-pending',
        workspaceId: WORKSPACE,
        graphId: GRAPH,
        nodeId: NODE,
        baseRevision: 1,
        preChangeRevision: 1,
        previousVariant: pkg('base') as never,
        proposedVariant: pkg('prop') as never,
        summary: 'auto',
        status: 'pending',
        origin: 'auto_evolution',
      });
      const result = await promoteVersion(deps, {
        versionId: v2Id,
        workspaceId: WORKSPACE,
        graphId: GRAPH,
        nodeId: NODE,
        actor: 'manual',
        landingLinkage: { excludeTrialVersionId: v2Id, expiredReason: 'superseded_by_accept' },
      });
      expect(result.applySummary!.newActiveVersionId).toBe(v2Id);
      const trials = await db.select().from(skillVersionTrials);
      expect(trials.find((row) => row.id === 'trial-self')!.status).toBe('running');
      expect(trials.find((row) => row.id === 'trial-other')!.status).toBe('cancelled');
      expect(result.applySummary!.cancelledTrialIds).toEqual(['trial-other']);
      const proposals = await db.select().from(skillEvolutionProposals);
      const expired = proposals.find((row) => row.id === 'sep-auto-pending')!;
      expect(expired.status).toBe('superseded');
      expect(expired.expiredReason).toBe('superseded_by_accept');
      expect(result.applySummary!.expiredProposalIds).toEqual(['sep-auto-pending']);
    });
  });
});

describe('Issue #146 R3: prepare-phase origin rollback, sync linkage guard, pointer-compensation surfacing', () => {
  async function landLive(
    db: PgDatabase<any>,
    workbench: ReturnType<typeof createWorkbenchStore>,
    variant: SkillVariantPackage,
  ) {
    const deps = makeDeps(db, workbench);
    await applyVariantsWithPointer(deps, {
      graphId: GRAPH,
      origin: 'manual_edit',
      targets: [{ nodeId: NODE, variant, node: draftNode(await workbench.load(WORKSPACE, GRAPH)) }],
      saveDraft: async () => {
        const d = await workbench.load(WORKSPACE, GRAPH);
        await workbench.save({
          workspaceId: WORKSPACE,
          graphId: GRAPH,
          graph: graphWith(NODE, variant),
          blackboard: BLACKBOARD,
          positions: d!.positions,
          baseRevision: d!.revision,
          pushUndo: false,
        });
      },
    });
    return deps;
  }

  function collectMessages(error: unknown, out: string[] = [], seen = new Set<unknown>()): string[] {
    if (error === null || error === undefined) return out;
    if (typeof error === 'object' && seen.has(error)) return out;
    if (typeof error === 'object') seen.add(error);
    if (error instanceof AggregateError) {
      for (const inner of error.errors) collectMessages(inner, out, seen);
    }
    if (error instanceof Error) {
      out.push(error.message);
      const cause = (error as { cause?: unknown }).cause;
      if (cause !== undefined) collectMessages(cause, out, seen);
    } else {
      out.push(String(error));
    }
    return out;
  }

  it('P1-1: rolls back a reuse-row origin already promoted when a later target throws in prepare', async () => {
    await withActiveIndex(async (db) => {
      const workbench = createWorkbenchStore(db);
      const v1 = pkg('v1');
      const v2 = pkg('v2');
      await seedDraft(db, workbench, v1);
      const deps = await landLive(db, workbench, v1);
      const v2Id = computeSkillVersionId(GRAPH, NODE, skillVariantHash(variantOverride(NODE, v2)));
      // Existing auto_evolution row for node 1; applying it as manual_edit promotes its origin.
      await db.insert(skillVersions).values({
        id: v2Id,
        workspaceId: WORKSPACE,
        graphId: GRAPH,
        nodeId: NODE,
        contentHash: skillVariantHash(variantOverride(NODE, v2)),
        status: 'candidate',
        origin: 'auto_evolution',
        variant: variantOverride(NODE, v2) as never,
      });
      // Second target points at a node missing from the draft → prepare throws AFTER node 1 promoted.
      await expect(
        applyVariantsWithPointer(deps, {
          graphId: GRAPH,
          origin: 'manual_edit',
          targets: [
            { nodeId: NODE, variant: v2 },
            { nodeId: 's-missing', variant: pkg('v3') },
          ],
          saveDraft: async () => {},
        }),
      ).rejects.toThrow();
      const v2Row = (await db.select().from(skillVersions)).find((row) => row.id === v2Id)!;
      expect(v2Row.origin).toBe('auto_evolution');
      expect(v2Row.status).toBe('candidate');
    });
  });

  it('P1-2: syncPointersToDraft restores proposal/trial + version/pointer when the trial update throws after the proposal was superseded', async () => {
    await withDb(async (db) => {
      const workbench = createWorkbenchStore(db);
      const v1 = pkg('v1');
      const v2 = pkg('v2');
      await seedDraft(db, workbench, v1);
      const deps = await landLive(db, workbench, v1);
      const v1Id = computeSkillVersionId(GRAPH, NODE, skillVariantHash(variantOverride(NODE, v1)));
      const v2Id = computeSkillVersionId(GRAPH, NODE, skillVariantHash(variantOverride(NODE, v2)));
      await db.insert(skillEvolutionProposals).values({
        id: 'sep-r3-pending',
        workspaceId: WORKSPACE,
        graphId: GRAPH,
        nodeId: NODE,
        baseRevision: 1,
        preChangeRevision: 1,
        previousVariant: pkg('base') as never,
        proposedVariant: pkg('prop') as never,
        summary: 'pending',
        status: 'pending',
        origin: 'auto_evolution',
      });
      await db.insert(skillVersionTrials).values({
        id: 'trial-r3',
        workspaceId: WORKSPACE,
        graphId: GRAPH,
        nodeId: NODE,
        candidateVersionId: v2Id,
        baselineVersionId: null,
        mode: 'shadow',
        status: 'running',
        targetSamples: 3,
        completedSamples: 0,
        runIds: [] as never,
      });
      // The proposal UPDATE succeeds first (pending→superseded), then the trial UPDATE throws —
      // the failure must roll the already-superseded proposal back to pending/null.
      await db.execute(
        sql.raw(
          `CREATE FUNCTION r3_fail_trial_update() RETURNS trigger AS $$ BEGIN IF NEW.status = 'cancelled' THEN RAISE EXCEPTION 'trial linkage boom'; END IF; RETURN NEW; END; $$ LANGUAGE plpgsql`,
        ),
      );
      await db.execute(
        sql.raw(
          `CREATE TRIGGER r3_fail_trial_trg BEFORE UPDATE ON skill_version_trials FOR EACH ROW EXECUTE FUNCTION r3_fail_trial_update()`,
        ),
      );
      await expect(
        syncPointersToDraft(deps, {
          graphId: GRAPH,
          beforeGraph: graphWith(NODE, v1),
          afterGraph: graphWith(NODE, v2),
          origin: 'manual_edit',
        }),
      ).rejects.toThrow(/skill_version_trials/);
      const proposal = (await db.select().from(skillEvolutionProposals)).find(
        (row) => row.id === 'sep-r3-pending',
      )!;
      expect(proposal.status).toBe('pending');
      expect(proposal.expiredReason).toBeNull();
      const trial = (await db.select().from(skillVersionTrials)).find((row) => row.id === 'trial-r3')!;
      expect(trial.status).toBe('running');
      const rows = await db.select().from(skillVersions);
      const active = rows.filter((row) => row.status === 'active');
      expect(active).toHaveLength(1);
      expect(active[0]!.id).toBe(v1Id);
      expect(rows.find((row) => row.id === v2Id)!.status).toBe('candidate');
      const pointer = (await db.select().from(skillVersionPointers))[0]!;
      expect(pointer.activeVersionId).toBe(v1Id);
    });
  });

  it('P1-2: syncPointersToDraft lifts an auto-rollback freeze when landing a manual baseline', async () => {
    await withActiveIndex(async (db) => {
      const workbench = createWorkbenchStore(db);
      const v1 = pkg('v1');
      const v2 = pkg('v2');
      await seedDraft(db, workbench, v1);
      const deps = await landLive(db, workbench, v1);
      const v2Id = computeSkillVersionId(GRAPH, NODE, skillVariantHash(variantOverride(NODE, v2)));
      await db
        .update(skillVersionPointers)
        .set({ evolutionFrozenAt: new Date(), evolutionFrozenReason: 'auto_rollback' })
        .where(eq(skillVersionPointers.nodeId, NODE));
      const summaries = await syncPointersToDraft(deps, {
        graphId: GRAPH,
        beforeGraph: graphWith(NODE, v1),
        afterGraph: graphWith(NODE, v2),
        origin: 'manual_edit',
      });
      expect(summaries).toHaveLength(1);
      expect(summaries[0]!.newActiveVersionId).toBe(v2Id);
      expect(summaries[0]!.unfrozen).toBe(true);
      const pointer = (await db.select().from(skillVersionPointers))[0]!;
      expect(pointer.evolutionFrozenAt).toBeNull();
      expect(pointer.evolutionFrozenReason).toBeNull();
    });
  });

  it('P1-3: a pointer-compensation failure during rollback surfaces as AggregateError, not swallowed', async () => {
    await withActiveIndex(async (db) => {
      const workbench = createWorkbenchStore(db);
      const v1 = pkg('v1');
      const v2 = pkg('v2');
      await seedDraft(db, workbench, v1);
      const deps = await landLive(db, workbench, v1);
      const v1Id = computeSkillVersionId(GRAPH, NODE, skillVariantHash(variantOverride(NODE, v1)));
      const v2Id = computeSkillVersionId(GRAPH, NODE, skillVariantHash(variantOverride(NODE, v2)));
      await registerVersionCandidate(deps, {
        workspaceId: WORKSPACE,
        graphId: GRAPH,
        nodeId: NODE,
        variant: v2,
        node: draftNode(await workbench.load(WORKSPACE, GRAPH)),
        status: 'candidate',
        origin: 'manual_edit',
      });
      // Fail ONLY the rollback direction (active v2 → v1); the forward CAS (v1 → v2) still works.
      await db.execute(
        sql.raw(
          `CREATE FUNCTION r3_fail_compensate() RETURNS trigger AS $$ BEGIN IF NEW.active_version_id = '${v1Id}' AND OLD.active_version_id = '${v2Id}' THEN RAISE EXCEPTION 'pointer rollback boom'; END IF; RETURN NEW; END; $$ LANGUAGE plpgsql`,
        ),
      );
      await db.execute(
        sql.raw(
          `CREATE TRIGGER r3_fail_compensate_trg BEFORE UPDATE ON skill_version_pointers FOR EACH ROW EXECUTE FUNCTION r3_fail_compensate()`,
        ),
      );
      let caught: unknown;
      try {
        await applyVariantsWithPointer(deps, {
          graphId: GRAPH,
          origin: 'manual_edit',
          targets: [{ nodeId: NODE, variant: v2 }],
          saveDraft: async () => {
            throw new Error('draft-fail');
          },
        });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(AggregateError);
      const messages = collectMessages(caught);
      expect(messages.some((message) => message.includes('draft-fail'))).toBe(true);
      expect(messages.some((message) => message.includes('pointer rollback boom'))).toBe(true);
    });
  });
});

describe('Issue #146 R5: sync/heal origin restore on non-success exit', () => {
  async function landVariant(
    db: PgDatabase<any>,
    workbench: ReturnType<typeof createWorkbenchStore>,
    variant: SkillVariantPackage,
  ) {
    const deps = makeDeps(db, workbench);
    await applyVariantsWithPointer(deps, {
      graphId: GRAPH,
      origin: 'manual_edit',
      targets: [{ nodeId: NODE, variant, node: draftNode(await workbench.load(WORKSPACE, GRAPH)) }],
      saveDraft: async () => {
        const d = await workbench.load(WORKSPACE, GRAPH);
        await workbench.save({
          workspaceId: WORKSPACE,
          graphId: GRAPH,
          graph: graphWith(NODE, variant),
          blackboard: BLACKBOARD,
          positions: d!.positions,
          baseRevision: d!.revision,
          pushUndo: false,
        });
      },
    });
    return deps;
  }

  it('syncPointersToDraft restores a reused row’s origin to auto_evolution when linkage fails', async () => {
    await withDb(async (db) => {
      const workbench = createWorkbenchStore(db);
      const v1 = pkg('v1');
      const v2 = pkg('v2');
      await seedDraft(db, workbench, v1);
      const deps = await landVariant(db, workbench, v1);
      const v1Id = computeSkillVersionId(GRAPH, NODE, skillVariantHash(variantOverride(NODE, v1)));
      const v2Id = computeSkillVersionId(GRAPH, NODE, skillVariantHash(variantOverride(NODE, v2)));
      await db.insert(skillVersions).values({
        id: v2Id,
        workspaceId: WORKSPACE,
        graphId: GRAPH,
        nodeId: NODE,
        contentHash: skillVariantHash(variantOverride(NODE, v2)),
        status: 'candidate',
        origin: 'auto_evolution',
        variant: variantOverride(NODE, v2) as never,
      });
      await db.insert(skillEvolutionProposals).values({
        id: 'sep-r5-pending',
        workspaceId: WORKSPACE,
        graphId: GRAPH,
        nodeId: NODE,
        baseRevision: 1,
        preChangeRevision: 1,
        previousVariant: pkg('base') as never,
        proposedVariant: pkg('prop') as never,
        summary: 'pending',
        status: 'pending',
        origin: 'auto_evolution',
      });
      await db.insert(skillVersionTrials).values({
        id: 'trial-r5',
        workspaceId: WORKSPACE,
        graphId: GRAPH,
        nodeId: NODE,
        candidateVersionId: v2Id,
        baselineVersionId: null,
        mode: 'shadow',
        status: 'running',
        targetSamples: 3,
        completedSamples: 0,
        runIds: [] as never,
      });
      await db.execute(
        sql.raw(
          `CREATE FUNCTION r5_fail_trial() RETURNS trigger AS $$ BEGIN IF NEW.status = 'cancelled' THEN RAISE EXCEPTION 'trial boom'; END IF; RETURN NEW; END; $$ LANGUAGE plpgsql`,
        ),
      );
      await db.execute(
        sql.raw(
          `CREATE TRIGGER r5_fail_trial_trg BEFORE UPDATE ON skill_version_trials FOR EACH ROW EXECUTE FUNCTION r5_fail_trial()`,
        ),
      );
      await expect(
        syncPointersToDraft(deps, {
          graphId: GRAPH,
          beforeGraph: graphWith(NODE, v1),
          afterGraph: graphWith(NODE, v2),
          origin: 'manual_edit',
        }),
      ).rejects.toThrow();
      const v2Row = (await db.select().from(skillVersions)).find((row) => row.id === v2Id)!;
      expect(v2Row.origin).toBe('auto_evolution');
      expect(v2Row.status).toBe('candidate');
      const pointer = (await db.select().from(skillVersionPointers))[0]!;
      expect(pointer.activeVersionId).toBe(v1Id);
    });
  });

  it('healDivergedPointers restores a reused row’s origin to auto_evolution when the switch fails', async () => {
    await withActiveIndex(async (db) => {
      const workbench = createWorkbenchStore(db);
      const vA = pkg('va');
      const vB = pkg('vb');
      await seedDraft(db, workbench, vA);
      const deps = await landVariant(db, workbench, vA);
      const vAId = computeSkillVersionId(GRAPH, NODE, skillVariantHash(variantOverride(NODE, vA)));
      const vBId = computeSkillVersionId(GRAPH, NODE, skillVariantHash(variantOverride(NODE, vB)));
      // Fork the draft to vB without moving the pointer, so heal tries to advance pointer→vB.
      await workbench.save({
        workspaceId: WORKSPACE,
        graphId: GRAPH,
        graph: graphWith(NODE, vB),
        blackboard: BLACKBOARD,
        positions: (await workbench.load(WORKSPACE, GRAPH))!.positions,
        baseRevision: (await workbench.load(WORKSPACE, GRAPH))!.revision,
        pushUndo: false,
      });
      await db.insert(skillVersions).values({
        id: vBId,
        workspaceId: WORKSPACE,
        graphId: GRAPH,
        nodeId: NODE,
        contentHash: skillVariantHash(variantOverride(NODE, vB)),
        status: 'candidate',
        origin: 'auto_evolution',
        variant: variantOverride(NODE, vB) as never,
      });
      // Fail only the switch's activation of the vB row (id-scoped) so the revert (vA→active) is safe.
      await db.execute(
        sql.raw(
          `CREATE FUNCTION r5_fail_activate() RETURNS trigger AS $$ BEGIN IF NEW.id = '${vBId}' AND NEW.status = 'active' THEN RAISE EXCEPTION 'activate boom'; END IF; RETURN NEW; END; $$ LANGUAGE plpgsql`,
        ),
      );
      await db.execute(
        sql.raw(
          `CREATE TRIGGER r5_fail_activate_trg BEFORE UPDATE ON skill_versions FOR EACH ROW EXECUTE FUNCTION r5_fail_activate()`,
        ),
      );
      const result = await healDivergedPointers(deps, { graphId: GRAPH });
      expect(result.healedNodeIds).not.toContain(NODE);
      const vBRow = (await db.select().from(skillVersions)).find((row) => row.id === vBId)!;
      expect(vBRow.origin).toBe('auto_evolution');
      expect(vBRow.status).toBe('candidate');
      const rows = await db.select().from(skillVersions);
      expect(rows.filter((row) => row.status === 'active').map((row) => row.id)).toEqual([vAId]);
      const pointer = (await db.select().from(skillVersionPointers))[0]!;
      expect(pointer.activeVersionId).toBe(vAId);
    });
  });
});

describe('Issue #152: human summaries, stable version ordinals and restore events', () => {
  const WRITER_SKILL_MD =
    '---\nname: writer\ndescription: 写文案\nrole: business\nexecutionTier: agentic\ninputs: []\noutputs:\n  - slot: out\n    label: Out\n    required: true\n    dataType:\n      media: json\n      cardinality: single\nconfigSchema: []\n---\n\n# 写文案\n';

  async function runMutateDraft(opts: {
    origin: 'agent' | 'user';
    variantOrigin?: 'step_edit' | 'step_fix' | 'auto_evolution' | 'manual_edit';
    changeSummary?: string;
  }): Promise<{ summary?: string | null; origin?: string }> {
    const skillsRoot = await mkdtemp(join(tmpdir(), 'sl-152-mut-'));
    try {
      await mkdir(join(skillsRoot, 'writer'));
      await writeFile(join(skillsRoot, 'writer', 'SKILL.md'), WRITER_SKILL_MD);
      let out: { summary?: string | null; origin?: string } = {};
      await withActiveIndex(async (db) => {
        const workbench = createWorkbenchStore(db);
        await seedDraft(db, workbench, pkg('base'));
        const deps = {
          config: { workspaceId: WORKSPACE, skillsRoot },
          db,
          workbench,
          workflows: { latest: async () => ({ graphId: GRAPH }) },
        } as unknown as Dependencies;
        const draft = await workbench.load(WORKSPACE, GRAPH);
        await mutateDraft(deps, {
          graphId: GRAPH,
          baseRevision: draft!.revision,
          origin: opts.origin,
          ...(opts.variantOrigin === undefined ? {} : { variantOrigin: opts.variantOrigin }),
          ...(opts.changeSummary === undefined ? {} : { changeSummary: opts.changeSummary }),
          mutations: [
            {
              kind: 'updateStep',
              nodeId: NODE,
              patch: { variant: variantOverride(NODE, pkg('edit')) },
            },
          ],
        });
        const rows = await db.select().from(skillVersions);
        const active = rows.find((row) => row.status === 'active') ?? rows[0];
        out = { summary: active?.summary, origin: active?.origin };
      });
      return out;
    } finally {
      await rm(skillsRoot, { recursive: true, force: true });
    }
  }

  it('sanitizeSkillVersionSummary collapses whitespace/control chars and truncates to 300 code points', () => {
    expect(sanitizeSkillVersionSummary(undefined)).toBeUndefined();
    expect(sanitizeSkillVersionSummary(null)).toBeUndefined();
    expect(sanitizeSkillVersionSummary('   \n\t  ')).toBeUndefined();
    expect(sanitizeSkillVersionSummary('把  标题\n\n改成了\t第二版')).toBe('把 标题 改成了 第二版');
    expect(sanitizeSkillVersionSummary('a\u0000b\u0007c')).toBe('a b c');
    const long = '汉'.repeat(500);
    const cut = sanitizeSkillVersionSummary(long)!;
    expect(Array.from(cut)).toHaveLength(300);
    // Surrogate pairs must not be split.
    const emoji = '😀'.repeat(400);
    const cutEmoji = sanitizeSkillVersionSummary(emoji)!;
    expect(Array.from(cutEmoji)).toHaveLength(300);
    expect(cutEmoji).toBe('😀'.repeat(300));
  });

  it('registerVersionCandidate persists a sanitised ≤300 summary and fills an empty reused row', async () => {
    await withDb(async (db) => {
      const workbench = createWorkbenchStore(db);
      await seedDraft(db, workbench, pkg('base'));
      const deps = makeDeps(db, workbench);
      const longSummary = `AI 首行\n第二行 ${'详细'.repeat(200)}`;
      const first = await register(deps, pkg('v1'), { summary: longSummary });
      expect(first.inserted).toBe(true);
      const stored = first.version.summary!;
      expect(stored).not.toContain('\n');
      expect(Array.from(stored).length).toBeLessThanOrEqual(300);
      expect(stored.startsWith('AI 首行 第二行')).toBe(true);

      // A bare reuse keeps the existing summary.
      const reuseBare = await register(deps, pkg('v1'));
      expect(reuseBare.inserted).toBe(false);
      expect(reuseBare.version.summary).toBe(stored);

      // A row first registered without a summary can adopt one on reuse (content-addressed).
      const v2 = pkg('v2');
      const noSummary = await register(deps, v2);
      expect(noSummary.version.summary).toBeNull();
      const filled = await register(deps, v2, { summary: '补上的人话摘要' });
      expect(filled.inserted).toBe(false);
      expect(filled.version.summary).toBe('补上的人话摘要');
    });
  });

  it('mutateDraft writes changeSummary onto the registered version across step_edit/step_fix/auto_evolution and keeps null for a bare manual edit', async () => {
    const res = await runMutateDraft({
      origin: 'agent',
      changeSummary: '把输出字段从摘要改成要点列表\n并补充了校验',
    });
    expect(res.origin).toBe('step_edit');
    expect(res.summary).toBe('把输出字段从摘要改成要点列表 并补充了校验');

    const fix = await runMutateDraft({
      origin: 'user',
      variantOrigin: 'step_fix',
      changeSummary: '报错原因：空输入导致脚本崩溃；改为先校验',
    });
    expect(fix.origin).toBe('step_fix');
    expect(fix.summary).toBe('报错原因：空输入导致脚本崩溃；改为先校验');

    const evo = await runMutateDraft({
      origin: 'user',
      variantOrigin: 'auto_evolution',
      changeSummary: '因上次运行取不到标题，自动补了兜底抓取',
    });
    expect(evo.origin).toBe('auto_evolution');
    expect(evo.summary).toBe('因上次运行取不到标题，自动补了兜底抓取');

    // A pure manual edit that passes no summary keeps the null fallback (undo label path).
    const manual = await runMutateDraft({ origin: 'user' });
    expect(manual.origin).toBe('manual_edit');
    expect(manual.summary).toBeNull();

    // Over-long input is truncated to ≤300 on the way in.
    const huge = await runMutateDraft({
      origin: 'user',
      variantOrigin: 'manual_edit',
      changeSummary: '长'.repeat(1000),
    });
    expect(Array.from(huge.summary ?? '').length).toBe(300);
  });

  it('nodes keep immutable versionNumber/totalVersions across >50 versions, limit truncation, origin filter and status changes', async () => {
    await withDb(async (db) => {
      const workbench = createWorkbenchStore(db);
      await seedDraft(db, workbench, pkg('base'));
      const deps = makeDeps(db, workbench);
      const base = new Date('2026-05-01T00:00:00.000Z').getTime();
      // 60 rows, several sharing the same millisecond created_at to exercise the id tiebreak.
      for (let i = 0; i < 60; i += 1) {
        await db.insert(skillVersions).values({
          id: `skv-${String(i).padStart(3, '0')}`,
          workspaceId: WORKSPACE,
          graphId: GRAPH,
          nodeId: NODE,
          contentHash: `hash-${i}`,
          status: i % 3 === 0 ? 'active' : i % 3 === 1 ? 'candidate' : 'retired',
          origin: i % 2 === 0 ? 'step_edit' : 'auto_evolution',
          variant: variantOverride(NODE, pkg(`v${i}`)) as never,
          // Rows 10..19 deliberately share the exact same timestamp.
          createdAt: new Date(base + (i >= 10 && i < 20 ? 5000 : i * 1000)),
        });
      }
      // The expected full-history ordinal is 1-based by (created_at asc, id asc).
      const all = await db.select().from(skillVersions);
      const expectedOrdinal = new Map<string, number>();
      [...all]
        .sort((a, b) => {
          const dt = a.createdAt.getTime() - b.createdAt.getTime();
          return dt !== 0 ? dt : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
        })
        .forEach((row, index) => expectedOrdinal.set(row.id, index + 1));

      // Default limit=50: return 50 rows but ordinals still reference the full 60.
      const page = await listSkillVersionsWithStats(deps, {
        workspaceId: WORKSPACE,
        graphId: GRAPH,
        nodeId: NODE,
      });
      expect(page.versions).toHaveLength(50);
      expect(page.totalVersions).toBe(60);
      for (const view of page.versions) {
        expect(view.versionNumber).toBe(expectedOrdinal.get(view.id));
      }

      // origin filter: ordinals stay the full-history ones, totalVersions unchanged.
      const filtered = await listSkillVersionsWithStats(deps, {
        workspaceId: WORKSPACE,
        graphId: GRAPH,
        nodeId: NODE,
        origin: 'step_edit',
        limit: 100,
      });
      expect(filtered.totalVersions).toBe(60);
      expect(filtered.versions).toHaveLength(30);
      for (const view of filtered.versions) {
        expect(view.origin).toBe('step_edit');
        expect(view.versionNumber).toBe(expectedOrdinal.get(view.id));
      }

      // An origin with no rows still reports the true node total.
      const empty = await listSkillVersionsWithStats(deps, {
        workspaceId: WORKSPACE,
        graphId: GRAPH,
        nodeId: NODE,
        origin: 'observed_unattributed',
      });
      expect(empty.versions).toHaveLength(0);
      expect(empty.totalVersions).toBe(60);
    });
  });

  it('versionNumber survives candidate → active → retired transitions', async () => {
    await withActiveIndex(async (db) => {
      const workbench = createWorkbenchStore(db);
      await seedDraft(db, workbench, pkg('v1'));
      const deps = makeDeps(db, workbench);
      const v1 = await register(deps, pkg('v1'));
      const v2 = await register(deps, pkg('v2'));
      const v3 = await register(deps, pkg('v3'));

      const ordinalOf = async (id: string): Promise<number | undefined> => {
        const list = await listSkillVersionsWithStats(deps, {
          workspaceId: WORKSPACE,
          graphId: GRAPH,
          nodeId: NODE,
          limit: 100,
        });
        return list.versions.find((view) => view.id === id)?.versionNumber;
      };
      // created in order v1 < v2 < v3 within the same test tick — ordinals are stable 1/2/3.
      expect(await ordinalOf(v1.version.id)).toBe(1);
      expect(await ordinalOf(v2.version.id)).toBe(2);
      expect(await ordinalOf(v3.version.id)).toBe(3);

      await promoteVersion(deps, { versionId: v2.version.id });
      expect(await ordinalOf(v2.version.id)).toBe(2);
      await promoteVersion(deps, { versionId: v3.version.id });
      expect(await ordinalOf(v2.version.id)).toBe(2);
      expect(await ordinalOf(v3.version.id)).toBe(3);

      await retireVersion(deps, { versionId: v3.version.id, graphId: GRAPH, nodeId: NODE, restoreBase: true, fallbackVersionId: v2.version.id });
      const list = await listSkillVersionsWithStats(deps, {
        workspaceId: WORKSPACE,
        graphId: GRAPH,
        nodeId: NODE,
        limit: 100,
      });
      expect(list.versions.find((view) => view.id === v3.version.id)?.status).toBe('retired');
      expect(list.versions.find((view) => view.id === v3.version.id)?.versionNumber).toBe(3);
    });
  });

  it('rollbackToVersion and retireVersion(restoreBase) stay reversible and surface rolled_back/restored_base events with ordinals', async () => {
    await withActiveIndex(async (db) => {
      const workbench = createWorkbenchStore(db);
      const v1 = pkg('v1');
      const v2 = pkg('v2');
      await seedDraft(db, workbench, v1);
      const deps = makeDeps(db, workbench);
      const first = await register(deps, v1);
      await promoteVersion(deps, { versionId: first.version.id });
      const second = await register(deps, v2);
      await promoteVersion(deps, { versionId: second.version.id });

      // Roll back to v1 (manual): content returns, v2 becomes rolled_back, event recorded.
      const rolled = await rollbackToVersion(deps, {
        workspaceId: WORKSPACE,
        graphId: GRAPH,
        nodeId: NODE,
        targetVersionId: first.version.id,
        actor: 'manual',
        reasonCode: 'manual_rollback',
      });
      expect(rolled.changed).toBe(true);
      let draft = await workbench.load(WORKSPACE, GRAPH);
      expect(draftNode(draft)?.skillRef?.variant?.skillMarkdown).toBe(v1.skillMarkdown);

      let list = await listSkillVersionsWithStats(deps, {
        workspaceId: WORKSPACE,
        graphId: GRAPH,
        nodeId: NODE,
        limit: 100,
      });
      const backEvent = list.events.find((event) => event.kind === 'rolled_back');
      expect(backEvent).toBeDefined();
      expect(backEvent?.targetVersionId).toBe(first.version.id);
      expect(backEvent?.targetVersionNumber).toBe(1);
      expect(backEvent?.sourceVersionId).toBe(second.version.id);
      expect(backEvent?.sourceVersionNumber).toBe(2);
      expect(backEvent?.actor).toBe('manual');
      expect(backEvent?.reason).toBe('manual_rollback');
      expect(typeof backEvent?.createdAt).toBe('string');

      // v2's content is intact: rolling back to it again restores v2 verbatim.
      const again = await rollbackToVersion(deps, {
        workspaceId: WORKSPACE,
        graphId: GRAPH,
        nodeId: NODE,
        targetVersionId: second.version.id,
        actor: 'manual',
        reasonCode: 'manual_rollback',
      });
      expect(again.changed).toBe(true);
      draft = await workbench.load(WORKSPACE, GRAPH);
      expect(draftNode(draft)?.skillRef?.variant?.skillMarkdown).toBe(v2.skillMarkdown);

      // restoreBase: retire the active v2 back to the initial default skill (zero-migration).
      await retireVersion(deps, {
        versionId: second.version.id,
        graphId: GRAPH,
        nodeId: NODE,
        restoreBase: true,
        reason: 'restore_default',
      });
      draft = await workbench.load(WORKSPACE, GRAPH);
      expect(draftNode(draft)?.skillRef?.variant).toBeUndefined();

      list = await listSkillVersionsWithStats(deps, {
        workspaceId: WORKSPACE,
        graphId: GRAPH,
        nodeId: NODE,
        limit: 100,
      });
      const baseEvent = list.events.find((event) => event.kind === 'restored_base');
      expect(baseEvent).toBeDefined();
      expect(baseEvent?.sourceVersionId).toBe(second.version.id);
      expect(baseEvent?.sourceVersionNumber).toBe(2);
      expect(baseEvent?.actor).toBe('manual');
      expect(baseEvent?.reason).toBe('restore_default');

      // Reversibility: v2's row is retained (retired) so it can be restored yet again.
      const restored = await rollbackToVersion(deps, {
        workspaceId: WORKSPACE,
        graphId: GRAPH,
        nodeId: NODE,
        targetVersionId: second.version.id,
        actor: 'manual',
        reasonCode: 'manual_rollback',
      });
      expect(restored.changed).toBe(true);
      draft = await workbench.load(WORKSPACE, GRAPH);
      expect(draftNode(draft)?.skillRef?.variant?.skillMarkdown).toBe(v2.skillMarkdown);
    });
  });

  it('undo/redo sync and heal writes explicit short summaries instead of null', async () => {
    await withActiveIndex(async (db) => {
      const workbench = createWorkbenchStore(db);
      const v1 = pkg('v1');
      const v2 = pkg('v2');
      await seedDraft(db, workbench, v1);
      const deps = makeDeps(db, workbench);
      await applyVariantsWithPointer(deps, {
        graphId: GRAPH,
        origin: 'manual_edit',
        targets: [{ nodeId: NODE, variant: v1, node: draftNode(await workbench.load(WORKSPACE, GRAPH)) }],
        saveDraft: async () => {},
      });
      const v2Id = computeSkillVersionId(GRAPH, NODE, skillVariantHash(variantOverride(NODE, v2)));
      await syncPointersToDraft(deps, {
        graphId: GRAPH,
        beforeGraph: graphWith(NODE, v1),
        afterGraph: graphWith(NODE, v2),
        summary: '撤销修改',
      });
      let row = (await db.select().from(skillVersions)).find((r) => r.id === v2Id)!;
      expect(row.summary).toBe('撤销修改');

      // healDivergedPointers defaults to the explicit sync summary, not null.
      const v3 = pkg('v3');
      const draft = await workbench.load(WORKSPACE, GRAPH);
      await workbench.save({
        workspaceId: WORKSPACE,
        graphId: GRAPH,
        graph: graphWith(NODE, v3),
        blackboard: BLACKBOARD,
        positions: draft!.positions,
        baseRevision: draft!.revision,
        pushUndo: false,
      });
      const healed = await healDivergedPointers(deps, { graphId: GRAPH });
      expect(healed.healedNodeIds).toContain(NODE);
      const v3Id = computeSkillVersionId(GRAPH, NODE, skillVariantHash(variantOverride(NODE, v3)));
      row = (await db.select().from(skillVersions)).find((r) => r.id === v3Id)!;
      expect(row.summary).toBe('同步草稿指令');
    });
  });

  it('undo writes 撤销修改 and redo writes 恢复修改 to the registered version summary', async () => {
    await withActiveIndex(async (db) => {
      const workbench = createWorkbenchStore(db);
      const v1 = pkg('v1');
      const v2 = pkg('v2');
      await seedDraft(db, workbench, v1);
      const deps = makeDeps(db, workbench);
      // A real edit that pushes an undo entry: v1 → v2 at revision 1.
      await workbench.save({
        workspaceId: WORKSPACE,
        graphId: GRAPH,
        graph: graphWith(NODE, v2),
        blackboard: BLACKBOARD,
        positions: {},
        baseRevision: 1,
        pushUndo: true,
        undoLabel: 'edit',
      });
      const undone = await undoDraft(deps, 2, GRAPH);
      const v1Id = computeSkillVersionId(GRAPH, NODE, skillVariantHash(variantOverride(NODE, v1)));
      let row = (await db.select().from(skillVersions)).find((r) => r.id === v1Id)!;
      expect(row.summary).toBe('撤销修改');
      await redoDraft(deps, undone.revision, GRAPH);
      const v2Id = computeSkillVersionId(GRAPH, NODE, skillVariantHash(variantOverride(NODE, v2)));
      row = (await db.select().from(skillVersions)).find((r) => r.id === v2Id)!;
      expect(row.summary).toBe('恢复修改');
    });
  });

  it('restoring from the default skill does not emit a V2 → V2 rolled_back event', async () => {
    await withActiveIndex(async (db) => {
      const workbench = createWorkbenchStore(db);
      const v2 = pkg('v2');
      await seedDraft(db, workbench, v2);
      const deps = makeDeps(db, workbench);
      const second = await register(deps, v2);
      await promoteVersion(deps, { versionId: second.version.id });
      // Drop the draft back to the initial default (no variant): the pointer active becomes null.
      await retireVersion(deps, {
        versionId: second.version.id,
        graphId: GRAPH,
        nodeId: NODE,
        restoreBase: true,
      });
      // Restore V2 from the default: there is no previous active version.
      const restored = await rollbackToVersion(deps, {
        workspaceId: WORKSPACE,
        graphId: GRAPH,
        nodeId: NODE,
        targetVersionId: second.version.id,
        actor: 'manual',
        reasonCode: 'manual_rollback',
      });
      expect(restored.changed).toBe(true);
      const list = await listSkillVersionsWithStats(deps, {
        workspaceId: WORKSPACE,
        graphId: GRAPH,
        nodeId: NODE,
        limit: 100,
      });
      const latest = list.events.find((event) => event.kind === 'rolled_back');
      expect(latest).toBeDefined();
      expect(latest?.targetVersionId).toBe(second.version.id);
      expect(latest?.targetVersionNumber).toBe(1);
      // No distinct source version → no misleading V2 → V2.
      expect(latest?.sourceVersionId).toBeUndefined();
      expect(latest?.sourceVersionNumber).toBeUndefined();
    });
  });

  it('V2 → default → V2 → default keeps two distinct restored_base events and retries idempotently', async () => {
    await withActiveIndex(async (db) => {
      const workbench = createWorkbenchStore(db);
      const v2 = pkg('v2');
      await seedDraft(db, workbench, v2);
      const deps = makeDeps(db, workbench);
      const second = await register(deps, v2);
      await promoteVersion(deps, { versionId: second.version.id });
      const restoreBase = async () =>
        retireVersion(deps, {
          versionId: second.version.id,
          graphId: GRAPH,
          nodeId: NODE,
          restoreBase: true,
          reason: 'restore_default',
        });
      await restoreBase();
      await rollbackToVersion(deps, {
        workspaceId: WORKSPACE,
        graphId: GRAPH,
        nodeId: NODE,
        targetVersionId: second.version.id,
        actor: 'manual',
        reasonCode: 'manual_rollback',
      });
      await restoreBase();
      let list = await listSkillVersionsWithStats(deps, {
        workspaceId: WORKSPACE,
        graphId: GRAPH,
        nodeId: NODE,
        limit: 100,
      });
      const baseEvents = list.events.filter((event) => event.kind === 'restored_base');
      expect(baseEvents).toHaveLength(2);
      expect(baseEvents[0]?.id).not.toBe(baseEvents[1]?.id);
      // Retrying the same retirement (already retired) must not add a third event.
      await restoreBase();
      list = await listSkillVersionsWithStats(deps, {
        workspaceId: WORKSPACE,
        graphId: GRAPH,
        nodeId: NODE,
        limit: 100,
      });
      expect(list.events.filter((event) => event.kind === 'restored_base')).toHaveLength(2);
    });
  });

  it('contentHash reuse fills an empty summary atomically and never overwrites a non-empty one', async () => {
    await withConcurrentDb(async (db) => {
      const workbench = createWorkbenchStore(db);
      await seedDraft(db, workbench, pkg('base'));
      const deps = makeDeps(db, workbench);
      const v = pkg('atomic');
      await register(deps, v);
      const first = await register(deps, v, { summary: '第一个摘要' });
      expect(first.version.summary).toBe('第一个摘要');
      // A later reuse with a different summary must NOT overwrite the non-empty column.
      const second = await register(deps, v, { summary: '第二个摘要' });
      expect(second.version.summary).toBe('第一个摘要');
      // Issue #152 R2: two *real concurrent* reuses of the same still-empty contentHash must
      // converge on whichever summary landed first, never last-writer-wins.
      const race = pkg('race');
      await register(deps, race);
      const [a, b] = await Promise.all([
        register(deps, race, { summary: '并发摘要甲' }),
        register(deps, race, { summary: '并发摘要乙' }),
      ]);
      const raced = (await db.select().from(skillVersions)).find((row) => row.id === a.version.id)!;
      const landed = raced.summary;
      expect(['并发摘要甲', '并发摘要乙']).toContain(landed);
      // Both concurrent results and the stored row agree on the single winning value.
      expect(a.version.summary).toBe(landed);
      expect(b.version.summary).toBe(landed);
      // A third, later reuse can never overwrite the now non-empty summary.
      const later = await register(deps, race, { summary: '后面的摘要' });
      expect(later.version.summary).toBe(landed);
      expect(
        (await db.select().from(skillVersions)).find((row) => row.id === a.version.id)!.summary,
      ).toBe(landed);
    });
  });

  it('restore-event ordinals resolve across a limit=50 page for a >50-version node', async () => {
    await withActiveIndex(async (db) => {
      const workbench = createWorkbenchStore(db);
      const base = new Date('2026-05-01T00:00:00.000Z').getTime();
      const variants = Array.from({ length: 55 }, (_, i) => pkg(`seq${i}`));
      const ids: string[] = [];
      for (let i = 0; i < variants.length; i += 1) {
        const override = variantOverride(NODE, variants[i]!);
        const contentHash = skillVariantHash(override);
        const id = computeSkillVersionId(GRAPH, NODE, contentHash);
        ids.push(id);
        await db.insert(skillVersions).values({
          id,
          workspaceId: WORKSPACE,
          graphId: GRAPH,
          nodeId: NODE,
          contentHash,
          status: i === variants.length - 1 ? 'active' : 'retired',
          origin: 'step_edit',
          variant: override as never,
          createdAt: new Date(base + i * 1000),
        });
      }
      // Draft + pointer track the newest version (ordinal 55) so the rollback is valid.
      await seedDraft(db, workbench, variants[54]!);
      await db.insert(skillVersionPointers).values({
        workspaceId: WORKSPACE,
        graphId: GRAPH,
        nodeId: NODE,
        activeVersionId: ids[54]!,
        epoch: 1,
      });
      const deps = makeDeps(db, workbench);
      // Roll back to the oldest version (ordinal 1) — far outside a limit=50 page.
      await rollbackToVersion(deps, {
        workspaceId: WORKSPACE,
        graphId: GRAPH,
        nodeId: NODE,
        targetVersionId: ids[0]!,
        actor: 'manual',
        reasonCode: 'manual_rollback',
      });
      const list = await listSkillVersionsWithStats(deps, {
        workspaceId: WORKSPACE,
        graphId: GRAPH,
        nodeId: NODE,
        limit: 50,
      });
      expect(list.totalVersions).toBe(55);
      // The rollback target is not on the page, yet its ordinal still resolves exactly.
      expect(list.versions.some((view) => view.id === ids[0])).toBe(false);
      const rolled = list.events.find((event) => event.kind === 'rolled_back');
      expect(rolled).toBeDefined();
      expect(rolled?.targetVersionId).toBe(ids[0]);
      expect(rolled?.targetVersionNumber).toBe(1);
      expect(rolled?.sourceVersionId).toBe(ids[54]);
      expect(rolled?.sourceVersionNumber).toBe(55);
    });
  });
});
