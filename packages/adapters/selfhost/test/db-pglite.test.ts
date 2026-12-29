import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sql, type SQL } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createPendingInteractionCard,
  createWorkbenchStore,
  createWorkflowStore,
  insertBuildJob,
  insertStepEditTask,
  pruneBuildJobs,
  pruneStepEditTasks,
  updateBuildJob,
  updateStepEditTask,
} from '@secondloop/db';
import type { InteractionCardV1 } from '@secondloop/core';
import {
  createDatabaseRuntime,
  createPgliteDatabaseRuntime,
  loadMigrationFiles,
  type DatabaseRuntime,
} from '../src/db-runtime.js';
import { createSelfhostEventBus } from '../src/event-bus.js';
import { createSelfhostRepository } from '../src/repository.js';
import {
  claimNextAbsorbEntry,
  enqueueAbsorbEntry,
} from '../../../../apps/selfhost-server/src/skill-evolve-runtime.js';


interface MigrationJournal {
  entries: Array<{ idx: number; when: number; tag: string }>;
}

const MIGRATIONS_DIR = fileURLToPath(new URL('../../../db/migrations', import.meta.url));
const JOURNAL = JSON.parse(
  readFileSync(join(MIGRATIONS_DIR, 'meta', '_journal.json'), 'utf8'),
) as MigrationJournal;
const EXPECTED_MIGRATION_COUNT = JOURNAL.entries.length;
const EXPECTED_LATEST_TAG = JOURNAL.entries[JOURNAL.entries.length - 1]?.tag;
const EXPECTED_LATEST_WHEN = JOURNAL.entries[JOURNAL.entries.length - 1]?.when;

const CARD_PAYLOAD = {
  version: 1,
  kind: 'confirm',
  title: '确认',
  description: '测试卡片',
} as InteractionCardV1;

async function queryRows<T extends Record<string, unknown>>(
  runtime: DatabaseRuntime,
  query: SQL,
): Promise<T[]> {
  const result = await runtime.db.execute(query);
  if (Array.isArray(result)) return result as T[];
  const wrapped = result as unknown as { rows?: T[] };
  return wrapped.rows ?? [];
}

async function rawRows<T extends Record<string, unknown>>(
  runtime: DatabaseRuntime,
  statement: string,
): Promise<T[]> {
  return await queryRows<T>(runtime, sql.raw(statement));
}

function tempDataDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), `pglite-${prefix}-`));
}

describe('PGlite embedded runtime (Wave 0 hard gate)', () => {
  let dataDir: string;
  let runtime: DatabaseRuntime;
  let initResult: { applied: string[]; skipped: number };
  let initDurationMs: number;
  let pgliteVersion: string;

  beforeAll(async () => {
    dataDir = tempDataDir('pglite-main');
    const started = performance.now();
    runtime = await createPgliteDatabaseRuntime({ dataDir });
    await runtime.connect();
    initResult = await runtime.migrate();
    initDurationMs = performance.now() - started;
    const versionRows = await rawRows<{ server_version: string }>(
      runtime,
      'SELECT current_setting($$server_version$$) AS server_version',
    );
    pgliteVersion = versionRows[0]?.server_version ?? 'unknown';
  }, 120_000);

  afterAll(async () => {
    await runtime?.close();
    if (dataDir !== undefined) rmSync(dataDir, { recursive: true, force: true });
  });

  it('applies all journal migrations from an empty database', async () => {
    const migrations = await loadMigrationFiles();
    expect(migrations).toHaveLength(EXPECTED_MIGRATION_COUNT);
    expect(migrations[0]?.tag).toBe('0000_lonely_umar');
    expect(migrations.at(-1)?.tag).toBe(EXPECTED_LATEST_TAG);
    expect(initResult.applied).toEqual(migrations.map((m) => m.tag));
    expect(initResult.skipped).toBe(0);
    console.log(
      `[pglite-probe] version=${pgliteVersion} migrations=${initResult.applied.length} initMs=${initDurationMs.toFixed(1)}`,
    );

    const tables = await rawRows<{ table_name: string }>(
      runtime,
      `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'`,
    );
    const tableNames = new Set(tables.map((row) => row.table_name));
    for (const expected of [
      'runs',
      'sandbox_results',
      'build_jobs',
      'step_edit_tasks',
      'providers',
      'models',
      'agent_interaction_cards',
      'skill_versions',
      'skill_version_samples',
      'browser_antibot_settings',
      'step_edit_events',
      'workflow_events',
      'workflow_runs',
      'workflow_steps',
      'workflow_waits',
      'workflow_cron_ticks',
    ]) {
      expect(tableNames.has(expected), `table ${expected} should exist`).toBe(true);
    }

    const views = await rawRows<{ table_name: string }>(
      runtime,
      `SELECT table_name FROM information_schema.views WHERE table_schema = 'public'`,
    );
    expect(views.map((row) => row.table_name)).toContain('skill_version_stats');

    const indexes = await rawRows<{ indexname: string }>(
      runtime,
      `SELECT indexname FROM pg_indexes WHERE schemaname = 'public'`,
    );
    const indexNames = new Set(indexes.map((row) => row.indexname));
    for (const expected of [
      'skill_versions_active_node_idx',
      'agent_interaction_cards_live_key_idx',
      'sandbox_results_attempt_idx',
      'step_edit_tasks_active_node_idx',
      'workflow_events_name_ts_idx',
      'workflow_events_undispatched_ts_idx',
      'workflow_runs_status_next_idx',
      'workflow_runs_fn_concurrency_idx',
      'workflow_runs_fn_trigger_event_idx',
      'workflow_waits_status_event_idx',
      'workflow_waits_status_expires_idx',
    ]) {
      expect(indexNames.has(expected), `index ${expected} should exist`).toBe(true);
    }

    const ledger = await rawRows<{ count: string | number; last_created_at: string | number }>(
      runtime,
      `SELECT count(*) AS count, max(created_at) AS last_created_at FROM drizzle.__drizzle_migrations`,
    );
    expect(Number(ledger[0]?.count)).toBe(EXPECTED_MIGRATION_COUNT);
    expect(Number(ledger[0]?.last_created_at)).toBe(EXPECTED_LATEST_WHEN);
  }, 120_000);

  it('persists to disk and re-runs migrate() strictly idempotently after reopen', async () => {
    const dir = tempDataDir('pglite-persist');
    try {
      const first = await createPgliteDatabaseRuntime({ dataDir: dir });
      const firstResult = await first.migrate();
      expect(firstResult.applied).toHaveLength(EXPECTED_MIGRATION_COUNT);
      await first.db.execute(sql`INSERT INTO "workspaces" ("id", "name") VALUES ('ws-persist', 'Persisted')`);
      await first.close();

      const second = await createPgliteDatabaseRuntime({ dataDir: dir });
      const secondResult = await second.migrate();
      expect(secondResult.applied).toEqual([]);
      expect(secondResult.skipped).toBe(EXPECTED_MIGRATION_COUNT);
      const rows = await queryRows<{ name: string }>(
        second,
        sql`SELECT "name" FROM "workspaces" WHERE "id" = 'ws-persist'`,
      );
      expect(rows[0]?.name).toBe('Persisted');
      // A second migrate() in the same process is also a strict no-op.
      const thirdResult = await second.migrate();
      expect(thirdResult.applied).toEqual([]);
      expect(thirdResult.skipped).toBe(EXPECTED_MIGRATION_COUNT);
      await second.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  it('probe 0015: DO $$ / pg_index / regclass widened primary keys', async () => {
    const rows = await rawRows<{ table_name: string; has_item_key: boolean }>(
      runtime,
      `SELECT c.relname AS table_name, EXISTS (
         SELECT 1 FROM pg_index i
         JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey)
         WHERE i.indrelid = c.oid AND i.indisprimary AND a.attname = 'item_key'
       ) AS has_item_key
       FROM pg_class c
       WHERE c.relname IN ('approvals', 'active_jobs') ORDER BY c.relname`,
    );
    expect(rows).toHaveLength(2);
    expect(rows.every((row) => row.has_item_key)).toBe(true);

    const constraints = await rawRows<{ conname: string }>(
      runtime,
      `SELECT conname FROM pg_constraint
       WHERE conrelid IN ('approvals'::regclass, 'active_jobs'::regclass) AND contype = 'p'
       ORDER BY conname`,
    );
    expect(constraints.map((row) => row.conname)).toEqual([
      'active_jobs_run_id_node_id_item_key_pk',
      'approvals_run_id_node_id_item_key_attempt_pk',
    ]);

    // Re-running 0015's statements exercises the DO $$ guard branch (no-op, no error).
    const migration = (await loadMigrationFiles()).find((m) => m.tag === '0015_item_dimension');
    expect(migration).toBeDefined();
    for (const statement of migration?.statements ?? []) {
      await runtime.db.execute(sql.raw(statement));
    }
  }, 60_000);

  it('probe 0021: CTE + DML + jsonb_build_object migrates legacy rows', async () => {
    await runtime.db.execute(sql`DELETE FROM "provider_credentials" WHERE "workspace_id" = 'ws-0021'`);
    await runtime.db.execute(sql`
      INSERT INTO "provider_credentials"
        ("workspace_id", "provider", "protocol", "base_url", "api_key_ciphertext", "default_model", "inherit_agent", "supports_vision", "advanced_params_json")
      VALUES
        ('ws-0021', 'agent', 'openai-compatible', 'https://llm.example/v1', 'ct-agent', 'gpt-4o-mini', false, 'true', '{"reasoningEffort":"high","temperature":0.3}'::jsonb),
        ('ws-0021', 'image', 'openai-compatible', 'https://llm.example/v1', 'ct-agent', 'gpt-image-2', true, 'false', '{}'::jsonb),
        ('ws-0021', 'fast_text', 'openai-compatible', 'https://llm.example/v1', 'ct-agent', 'gpt-4o-mini', true, 'false', '{}'::jsonb)
    `);
    const migration = (await loadMigrationFiles()).find((m) => m.tag === '0021_provider_catalog');
    expect(migration).toBeDefined();
    for (const statement of migration?.statements ?? []) {
      await runtime.db.execute(sql.raw(statement));
    }

    const providers = await queryRows<{ name: string; protocol: string }>(
      runtime,
      sql`SELECT "name", "protocol" FROM "providers" WHERE "workspace_id" = 'ws-0021' ORDER BY "name"`,
    );
    expect(providers.length).toBeGreaterThanOrEqual(1);
    expect(providers[0]?.protocol).toBe('openai-compatible');

    const models = await queryRows<{
      model_key: string;
      kind: string;
      capabilities_json: unknown;
      defaults_json: unknown;
    }>(
      runtime,
      sql`SELECT "model_key", "kind", "capabilities_json", "defaults_json"
          FROM "models" WHERE "workspace_id" = 'ws-0021' ORDER BY "kind", "model_key"`,
    );
    const llm = models.find((row) => row.kind === 'llm');
    expect(llm?.model_key).toBe('gpt-4o-mini');
    const capabilities =
      typeof llm?.capabilities_json === 'string'
        ? (JSON.parse(llm.capabilities_json) as Record<string, unknown>)
        : (llm?.capabilities_json as Record<string, unknown>);
    expect(capabilities?.['vision']).toBe('true');
    expect(capabilities?.['reasoning']).toEqual({
      supported: true,
      tiers: ['off', 'low', 'medium', 'high'],
    });
    const defaults =
      typeof llm?.defaults_json === 'string'
        ? (JSON.parse(llm.defaults_json) as Record<string, unknown>)
        : (llm?.defaults_json as Record<string, unknown>);
    expect(defaults?.['reasoningEffort']).toBe('high');
    expect(defaults?.['temperature']).toBe(0.3);

    const defaultsRows = await queryRows<{ llm_model_id: string | null; image_model_id: string | null }>(
      runtime,
      sql`SELECT "llm_model_id", "image_model_id" FROM "workspace_model_defaults" WHERE "workspace_id" = 'ws-0021'`,
    );
    expect(defaultsRows[0]?.llm_model_id).not.toBeNull();
    expect(defaultsRows[0]?.image_model_id).not.toBeNull();
  }, 60_000);

  it('probe 0030: CREATE OR REPLACE VIEW with FILTER aggregates correctly', async () => {
    await runtime.db.execute(sql`
      INSERT INTO "skill_version_samples"
        ("id", "workspace_id", "graph_id", "node_id", "content_hash", "version_id", "run_id", "item_key", "attempt", "skill_id", "skill_version", "outcome", "duration_ms", "prompt_tokens")
      VALUES
        ('s-1', 'ws-0030', 'g-1', 'n-1', 'hash-a', 'v-1', 'r-1', '', 1, 'skill-a', '1.0.0', 'succeeded', 100, 10),
        ('s-2', 'ws-0030', 'g-1', 'n-1', 'hash-a', 'v-1', 'r-2', '', 1, 'skill-a', '1.0.0', 'failed', 300, 30),
        ('s-3', 'ws-0030', 'g-1', 'n-1', 'hash-a', 'v-1', 'r-3', '', 1, 'skill-a', '1.0.0', 'succeeded', 200, 20)
    `);
    const migration = (await loadMigrationFiles()).find(
      (m) => m.tag === '0030_skill_evolution_versions',
    );
    const viewStatement = migration?.statements.find((statement) =>
      statement.includes('CREATE OR REPLACE VIEW'),
    );
    expect(viewStatement).toBeDefined();
    await runtime.db.execute(sql.raw(viewStatement ?? ''));

    const stats = await queryRows<{
      sample_count: number;
      success_count: number;
      success_rate: number;
      avg_duration_ms: number;
    }>(
      runtime,
      sql`SELECT "sample_count", "success_count", "success_rate", "avg_duration_ms"
          FROM "skill_version_stats" WHERE "version_id" = 'v-1'`,
    );
    expect(Number(stats[0]?.sample_count)).toBe(3);
    expect(Number(stats[0]?.success_count)).toBe(2);
    expect(Number(stats[0]?.success_rate)).toBeCloseTo(2 / 3, 5);
    expect(Number(stats[0]?.avg_duration_ms)).toBe(200);
  }, 60_000);

  it('probe 0032: window dedupe UPDATE and partial unique index raise 23505', async () => {
    const migration = (await loadMigrationFiles()).find(
      (m) => m.tag === '0032_skill_lifecycle_origin',
    );
    expect(migration).toBeDefined();
    const updateStatement = migration?.statements.find((statement) =>
      statement.trim().startsWith('UPDATE'),
    );
    const indexStatement = migration?.statements.find((statement) =>
      statement.includes('CREATE UNIQUE INDEX'),
    );
    expect(updateStatement).toBeDefined();
    expect(indexStatement).toBeDefined();

    // Insert two active rows with the index temporarily absent, then run 0032's window UPDATE.
    await runtime.db.execute(sql`DROP INDEX IF EXISTS "skill_versions_active_node_idx"`);
    await runtime.db.execute(sql`DELETE FROM "skill_versions" WHERE "workspace_id" = 'ws-0032'`);
    await runtime.db.execute(sql`
      INSERT INTO "skill_versions" ("id", "workspace_id", "graph_id", "node_id", "content_hash", "status", "created_at")
      VALUES
        ('sv-old', 'ws-0032', 'g-1', 'n-1', 'hash-old', 'active', '2025-01-01T00:00:00Z'),
        ('sv-new', 'ws-0032', 'g-1', 'n-1', 'hash-new', 'active', '2025-01-02T00:00:00Z')
    `);
    await runtime.db.execute(sql.raw(updateStatement ?? ''));
    await runtime.db.execute(sql.raw(indexStatement ?? ''));

    const activeRows = await queryRows<{ id: string; status: string }>(
      runtime,
      sql`SELECT "id", "status" FROM "skill_versions" WHERE "workspace_id" = 'ws-0032' ORDER BY "id"`,
    );
    expect(activeRows).toEqual([
      { id: 'sv-new', status: 'active' },
      { id: 'sv-old', status: 'retired' },
    ]);

    let uniqueCode: string | undefined;
    try {
      await runtime.db.execute(sql`
        INSERT INTO "skill_versions" ("id", "workspace_id", "graph_id", "node_id", "content_hash", "status")
        VALUES ('sv-dup', 'ws-0032', 'g-1', 'n-1', 'hash-dup', 'active')
      `);
    } catch (error) {
      const wrapped = error as { code?: string; cause?: { code?: string } };
      uniqueCode = wrapped.code ?? wrapped.cause?.code;
    }
    expect(uniqueCode).toBe('23505');

    // A non-active row is outside the partial index and can duplicate the node key.
    await runtime.db.execute(sql`
      INSERT INTO "skill_versions" ("id", "workspace_id", "graph_id", "node_id", "content_hash", "status")
      VALUES ('sv-candidate', 'ws-0032', 'g-1', 'n-1', 'hash-candidate', 'candidate')
    `);
  }, 60_000);

  it('probe skill-evolve-runtime: FOR UPDATE SKIP LOCKED claims distinct entries', async () => {
    await enqueueAbsorbEntry(runtime.db, {
      runId: 'run-lock',
      nodeId: 'n-1',
      itemKey: 'e1',
      attempt: 1,
      fingerprint: 'f-1',
    });
    await enqueueAbsorbEntry(runtime.db, {
      runId: 'run-lock',
      nodeId: 'n-1',
      itemKey: 'e2',
      attempt: 1,
      fingerprint: 'f-2',
    });
    const claimed = await Promise.all([
      claimNextAbsorbEntry(runtime.db, { runId: 'run-lock', nodeId: 'n-1' }),
      claimNextAbsorbEntry(runtime.db, { runId: 'run-lock', nodeId: 'n-1' }),
    ]);
    expect(claimed.map((entry) => entry?.itemKey).sort()).toEqual(['e1', 'e2']);
    expect(claimed.every((entry) => entry?.status === 'absorbing')).toBe(true);
    expect(
      await claimNextAbsorbEntry(runtime.db, { runId: 'run-lock', nodeId: 'n-1' }),
    ).toBeNull();
  }, 60_000);

  it('runs the three db.transaction() paths concurrently without deadlock or corruption', async () => {
    const now = Date.now();

    // 1. build-jobs.ts pruneBuildJobs: concurrent transactions deleting expired jobs + events.
    for (let i = 0; i < 12; i += 1) {
      const id = `bj-${i}`;
      await insertBuildJob(
        runtime.db,
        id,
        { workspaceId: 'ws-tx', graphId: 'g-tx', instruction: `job ${i}` },
        1_000 + i,
      );
      await updateBuildJob(runtime.db, id, 'completed', { expiresAt: 1 }, now);
    }
    const buildPruned = await Promise.all([
      pruneBuildJobs(runtime.db, now),
      pruneBuildJobs(runtime.db, now),
      pruneBuildJobs(runtime.db, now),
      pruneBuildJobs(runtime.db, now),
    ]);
    expect(buildPruned.reduce((sum, count) => sum + count, 0)).toBe(12);

    // 2. step-edit.ts pruneStepEditTasks: concurrent transactions deleting expired tasks.
    for (let i = 0; i < 12; i += 1) {
      const id = `se-${i}`;
      await insertStepEditTask(
        runtime.db,
        id,
        {
          workspaceId: 'ws-tx',
          graphId: 'g-tx',
          nodeId: `n-${i}`,
          instruction: `edit ${i}`,
          baseRevision: 1,
        },
        1_000 + i,
      );
      await updateStepEditTask(runtime.db, id, 'applied', { expiresAt: 1 }, now);
    }
    const stepPruned = await Promise.all([
      pruneStepEditTasks(runtime.db, now),
      pruneStepEditTasks(runtime.db, now),
      pruneStepEditTasks(runtime.db, now),
      pruneStepEditTasks(runtime.db, now),
    ]);
    expect(stepPruned.reduce((sum, count) => sum + count, 0)).toBe(12);

    // 3. interaction-cards.ts createPendingInteractionCard: concurrent transactions creating
    //    independent cards plus a same-conversation race exercising supersede + retry.
    const independent = await Promise.all(
      Array.from({ length: 8 }, (_, index) =>
        createPendingInteractionCard(
          runtime.db,
          {
            workspaceId: 'ws-tx',
            graphId: 'g-tx',
            scope: 'chat',
            conversationKey: `conv-${index}`,
            payload: CARD_PAYLOAD,
          },
          now,
        ),
      ),
    );
    expect(new Set(independent.map((card) => card.id)).size).toBe(8);

    const sameConversationResults = await Promise.all(
      Array.from({ length: 4 }, () =>
        createPendingInteractionCard(
          runtime.db,
          {
            workspaceId: 'ws-tx',
            graphId: 'g-tx',
            scope: 'chat',
            conversationKey: 'conv-race',
            payload: CARD_PAYLOAD,
          },
          now,
        ),
      ),
    );
    expect(sameConversationResults).toHaveLength(4);
    const cardRows = await queryRows<{ status: string }>(
      runtime,
      sql`SELECT "status" FROM "agent_interaction_cards"
          WHERE "workspace_id" = 'ws-tx' AND "conversation_key" = 'conv-race'`,
    );
    expect(cardRows.filter((row) => row.status === 'pending')).toHaveLength(1);
    expect(cardRows.filter((row) => row.status === 'superseded')).toHaveLength(3);
  }, 120_000);

  it('reuses existing stores consistently under PGlite (event bus + workflows)', async () => {
    const bus = createSelfhostEventBus({ db: runtime.db });
    await bus.publish('run-store', {
      runId: 'run-store',
      nodeId: 'n-1',
      attempt: 1,
      seq: 0,
      ts: Date.now(),
      kind: 'node_started',
      payload: {},
    } as never);
    const replayed = await bus.replayAfterSeq('run-store', 0);
    expect(replayed).toHaveLength(1);
    expect(replayed[0]?.seq).toBe(1);

    const workspaceId = `ws-store-${randomUUID()}`;
    const workflows = createWorkflowStore(runtime.db);
    await workflows.create({ workspaceId, graphId: 'g-store', name: 'Store smoke' });
    expect((await workflows.get(workspaceId, 'g-store'))?.name).toBe('Store smoke');
    expect((await workflows.list(workspaceId)).map((row) => row.graphId)).toEqual(['g-store']);

    const workbench = createWorkbenchStore(runtime.db);
    const graph = { graphId: 'g-store', version: 1, nodes: [], edges: [], blackboardSchemaVersion: 1 };
    const blackboard = { version: 1, contentHash: 'h', entries: {}, assetUris: {} };
    const saved = await workbench.save({
      workspaceId,
      graphId: 'g-store',
      graph,
      blackboard,
      positions: {},
    });
    expect(saved.ok).toBe(true);
    const stepped = await workbench.save({
      workspaceId,
      graphId: 'g-store',
      graph: { ...graph, version: 2 },
      blackboard,
      positions: {},
      baseRevision: saved.revision,
      pushUndo: true,
    });
    expect(stepped.ok).toBe(true);
    const loaded = await workbench.load(workspaceId, 'g-store');
    expect(loaded?.revision).toBe(stepped.revision);
    const undone = await workbench.undo({
      workspaceId,
      graphId: 'g-store',
      baseRevision: stepped.revision,
    });
    expect(undone.ok).toBe(true);
    bus.closeAll();
  }, 60_000);

  it('round-trips jsonb / timestamptz / uuid / text[] through SQL export into a fresh PGlite', async () => {
    await runtime.db.execute(sql`DROP TABLE IF EXISTS "pg_compat_probe"`);
    await runtime.db.execute(sql`
      CREATE TABLE "pg_compat_probe" (
        "id" text PRIMARY KEY NOT NULL,
        "payload" jsonb NOT NULL,
        "created_at" timestamp with time zone NOT NULL,
        "ref" uuid NOT NULL,
        "tags" text[] NOT NULL
      )
    `);
    await runtime.db.execute(sql`
      INSERT INTO "pg_compat_probe" ("id", "payload", "created_at", "ref", "tags")
      VALUES (
        'row-1',
        '{"a":1,"b":[true,null],"中文":"值"}'::jsonb,
        '2025-01-02T03:04:05.123Z'::timestamptz,
        '123e4567-e89b-12d3-a456-426614174000'::uuid,
        ARRAY['alpha','中文','quote''s']::text[]
      )
    `);

    const dump = await rawRows<{ statement: string }>(
      runtime,
      `SELECT format(
         'INSERT INTO "pg_compat_probe" ("id", "payload", "created_at", "ref", "tags") VALUES (%L, %L::jsonb, %L::timestamptz, %L::uuid, %L::text[]);',
         "id", "payload"::text, "created_at"::text, "ref"::text, "tags"::text
       ) AS statement
       FROM "pg_compat_probe" ORDER BY "id"`,
    );
    expect(dump).toHaveLength(1);

    const targetDir = tempDataDir('pglite-target');
    try {
      const target = await createPgliteDatabaseRuntime({ dataDir: targetDir });
      await target.db.execute(sql`
        CREATE TABLE "pg_compat_probe" (
          "id" text PRIMARY KEY NOT NULL,
          "payload" jsonb NOT NULL,
          "created_at" timestamp with time zone NOT NULL,
          "ref" uuid NOT NULL,
          "tags" text[] NOT NULL
        )
      `);
      for (const row of dump) {
        await target.db.execute(sql.raw(row.statement));
      }
      const projection = `
        SELECT "id", "payload"::text AS payload, "ref"::text AS ref, "tags"::text AS tags,
          to_char("created_at" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS created_at
        FROM "pg_compat_probe" ORDER BY "id"`;
      const sourceRows = await rawRows(runtime, projection);
      const targetRows = await rawRows(target, projection);
      expect(targetRows).toEqual(sourceRows);
      expect(sourceRows[0]).toEqual({
        id: 'row-1',
        payload: '{"a": 1, "b": [true, null], "中文": "值"}',
        ref: '123e4567-e89b-12d3-a456-426614174000',
        tags: "{alpha,中文,quote's}",
        created_at: '2025-01-02T03:04:05.123Z',
      });
      await target.close();
    } finally {
      rmSync(targetDir, { recursive: true, force: true });
    }
  }, 120_000);

  it('accepts descriptor targets, honors explicit migrationsDir and rejects unknown protocols', async () => {
    await expect(createDatabaseRuntime('mysql://user@host/db')).rejects.toThrow(
      /unsupported database target protocol/u,
    );
    await expect(createDatabaseRuntime('http://127.0.0.1:5432/db')).rejects.toThrow(
      /unsupported database target protocol/u,
    );
    await expect(createDatabaseRuntime('file:/tmp/secondloop')).rejects.toThrow(
      /unsupported database target protocol/u,
    );
    await expect(
      createDatabaseRuntime({ kind: 'pglite', dataDir: '   ' }),
    ).rejects.toThrow(/non-empty dataDir/u);
    await expect(
      createDatabaseRuntime({ kind: 'unknown', dataDir: '/tmp/nope' } as never),
    ).rejects.toThrow(/unsupported database runtime kind/u);

    const dir = tempDataDir('pglite-descriptor');
    try {
      const runtime = await createDatabaseRuntime({
        kind: 'pglite',
        dataDir: dir,
        migrationsDir: MIGRATIONS_DIR,
      });
      const result = await runtime.migrate();
      expect(result.applied).toHaveLength(EXPECTED_MIGRATION_COUNT);
      await runtime.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  it('drains queued work on close, rejects new work immediately and never traps WASM', async () => {
    const dir = tempDataDir('pglite-drain');
    try {
      const drain = await createPgliteDatabaseRuntime({ dataDir: dir });
      await drain.migrate();

      let releaseFirst!: () => void;
      let releaseSecond!: () => void;
      const firstGate = new Promise<void>((resolveGate) => {
        releaseFirst = resolveGate;
      });
      const secondGate = new Promise<void>((resolveGate) => {
        releaseSecond = resolveGate;
      });

      const firstTx = drain.db.transaction(async (tx) => {
        await tx.execute(sql`SELECT 1`);
        await firstGate;
        await tx.execute(sql`SELECT 2`);
        return 'first';
      });
      const secondTx = drain.db.transaction(async (tx) => {
        await tx.execute(sql`SELECT 3`);
        await secondGate;
        await tx.execute(sql`SELECT 4`);
        return 'second';
      });

      await new Promise((resolveWait) => setTimeout(resolveWait, 20));
      const closePromise = drain.close();

      // The closing flag rejects new work before it reaches PGlite's WASM layer. Drizzle
      // wraps driver failures, so check the underlying message in the cause chain too.
      const rejectionText = async (operation: Promise<unknown>): Promise<string> => {
        try {
          await operation;
          return '';
        } catch (error) {
          const err = error as { message?: string; cause?: { message?: string } };
          return `${err.message ?? ''} ${err.cause?.message ?? ''}`;
        }
      };
      expect(await rejectionText(drain.db.execute(sql`SELECT 5`))).toMatch(/closed/u);
      expect(await rejectionText(drain.migrate())).toMatch(/closed/u);
      expect(await rejectionText(drain.connect())).toMatch(/closed/u);

      // Already-accepted transactions are allowed to settle before the raw client closes.
      releaseFirst();
      releaseSecond();
      await expect(firstTx).resolves.toBe('first');
      await expect(secondTx).resolves.toBe('second');
      await expect(closePromise).resolves.toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  it('rejects postgres URLs with a clear unsupported error and redacts credentials from validation errors', async () => {
    const secret = 'super-secret-pw-999';
    const postgresSecret = 'secret';
    const assertSanitized = (error: unknown, forbidden: string): void => {
      expect(error).toBeInstanceOf(Error);
      const err = error as Error & { cause?: unknown; input?: unknown };
      expect(err.message).not.toContain(forbidden);
      expect(err.stack ?? '').not.toContain(forbidden);
      expect(JSON.stringify(err.cause ?? null)).not.toContain(forbidden);
      expect(JSON.stringify(err.input ?? null)).not.toContain(forbidden);
      // Raw URL parser TypeErrors carry `.input`; validation must not attach them as cause.
      expect(err.cause).toBeUndefined();
    };

    let postgresCaught: unknown;
    try {
      await createDatabaseRuntime(`postgres://user:${postgresSecret}@host/db`);
    } catch (error) {
      postgresCaught = error;
    }
    expect(postgresCaught).toBeInstanceOf(Error);
    expect((postgresCaught as Error).message).toMatch(
      /postgres:\/\/ and postgresql:\/\/ database URLs are no longer supported/u,
    );
    expect((postgresCaught as Error).message).toMatch(/only supports embedded PGlite/u);
    assertSanitized(postgresCaught, postgresSecret);

    const targets: Array<Parameters<typeof createDatabaseRuntime>[0]> = [
      `postgres://user:${secret}@host:badport/db`,
      `postgresql://user:${secret}@host/db`,
      `mysql://user:${secret}@host/db`,
      `http://user:${secret}@host:5432/db`,
    ];
    for (const target of targets) {
      let caught: unknown;
      try {
        await createDatabaseRuntime(target);
      } catch (error) {
        caught = error;
      }
      assertSanitized(caught, secret);
    }
  });
});

describe('Issue #191 migration 0035: rejected artifacts are invalidated, never deleted', () => {
  it('excludes an invalidated row from cache lookups but keeps it for preview, and resets on a fresh write', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pglite-0035-'));
    const rt = await createPgliteDatabaseRuntime({ dataDir: dir });
    try {
      await rt.connect();
      await rt.migrate();
      const cols = await rawRows<{ column_name: string }>(
        rt,
        `SELECT column_name FROM information_schema.columns WHERE table_name = 'artifacts' AND column_name = 'invalidated'`,
      );
      expect(cols).toHaveLength(1);

      const suffix = randomUUID().slice(0, 8);
      const workspaceId = `ws-0035-${suffix}`;
      const inputHash = `h-0035-${suffix}`;
      const { repository, seed } = createSelfhostRepository({ db: rt.db, workspaceId });
      const artifact = {
        artifactId: `art-0035-${suffix}`,
        runId: 'run-0035',
        nodeId: 'a-out',
        attempt: 1,
        inputHash,
        type: 'markdown' as const,
        summary: 'rejected bytes',
        storageUri: `sl://local/${suffix}.md`,
        sizeBytes: 5,
        origin: 'run' as const,
      };
      await seed.seedArtifact(workspaceId, artifact);

      // Valid row is a cache hit.
      expect(await repository.findCachedArtifactByInputHash(workspaceId, inputHash)).not.toBeNull();

      // A rejection invalidates it (what `sendHumanSignal` writes).
      await rt.db.execute(
        sql`UPDATE "artifacts" SET "invalidated" = true WHERE "id" = ${artifact.artifactId}`,
      );
      // No longer a cache hit...
      expect(await repository.findCachedArtifactByInputHash(workspaceId, inputHash)).toBeNull();
      // ...but the row is retained (preview/download by id never 404s).
      const kept = await rawRows<{ count: string | number }>(
        rt,
        `SELECT count(*) AS count FROM "artifacts" WHERE "id" = '${artifact.artifactId}'`,
      );
      expect(Number(kept[0]?.count)).toBe(1);

      // A fresh legitimate re-execution of the same hash inserts a NEW valid row (new id); the
      // invalidated historical row is never resurrected (invalidated is monotonic).
      await seed.seedArtifact(workspaceId, { ...artifact, artifactId: `art-0035b-${suffix}` });
      expect(await repository.findCachedArtifactByInputHash(workspaceId, inputHash)).not.toBeNull();
    } finally {
      await rt.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);
});
