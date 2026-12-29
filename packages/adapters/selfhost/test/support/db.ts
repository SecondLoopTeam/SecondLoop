import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import type { Sql } from 'postgres';
import type { RepositoryDb } from '../../../../db/src/repository.js';
import { loadMigrationFiles, type MigrationFile } from '../../src/db-runtime.js';

/**
 * Test database bootstrap.
 *
 * The contract suites need real tables, and the schema has exactly one source of truth: the
 * generated migrations listed in `packages/db/migrations/meta/_journal.json`. Deriving the
 * apply order from the journal means a future `0034_*` migration is picked up automatically
 * with no second hand-maintained list.
 */

const HERE = dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = join(HERE, '../../../../db/migrations');

/**
 * Migrations in application order, derived from the Drizzle journal.
 */
const MIGRATIONS: MigrationFile[] = await loadMigrationFiles(MIGRATIONS_DIR);

export interface TestDatabase {
  db: RepositoryDb;
  sql: Sql;
  close(): Promise<void>;
}

export function testDatabaseUrl(): string {
  return (
    process.env.SECONDLOOP_TEST_DATABASE_URL ??
    'postgres://secondloop:secondloop@127.0.0.1:55432/secondloop'
  );
}

/**
 * Arbitrary but stable advisory-lock key. Any constant works; it only has to be the
 * same in every worker so they queue behind one another.
 */
const MIGRATION_LOCK_KEY = 4_912_027;

export async function createTestDatabase(): Promise<TestDatabase> {
  const client = postgres(testDatabaseUrl(), { max: 10, onnotice: () => {} });

  // Vitest runs test files in parallel workers, and every one of them bootstraps
  // against the same database. Without serialization they all read "table absent"
  // at the same moment and race to create it, so the first run against a fresh
  // volume fails with duplicate-object errors while every later run passes. A
  // session-level advisory lock makes the check-then-create atomic across workers.
  await client`select pg_advisory_lock(${MIGRATION_LOCK_KEY})`;
  try {
    await ensureMigrationLedger(client);
    for (const migration of MIGRATIONS) {
      await applyIfNeeded(client, migration);
    }
  } finally {
    // Released explicitly rather than by closing the session, because this client
    // goes on to serve the suite's queries.
    await client`select pg_advisory_unlock(${MIGRATION_LOCK_KEY})`;
  }

  return {
    db: drizzle(client) as unknown as RepositoryDb,
    sql: client,
    async close(): Promise<void> {
      await client.end({ timeout: 5 });
    },
  };
}

/**
 * Each legacy migration is guarded by what it is responsible for, so applying an
 * already-applied file is a no-op rather than an error. Most files create a table;
 * a file that only adds a column to an existing table is guarded by that column. A
 * multi-object migration lists every object so a partially applied file is re-run (each
 * statement is idempotent) instead of being wrongly skipped.
 *
 * New migrations need no entry here: they are guarded automatically through the Drizzle
 * migration ledger (`drizzle.__drizzle_migrations`), which every successful apply records.
 */
type GuardCheck =
  | string
  | { table: string; column: string }
  | { index: string };
type MigrationGuard = GuardCheck | GuardCheck[];

const MIGRATION_GUARDS: Record<string, MigrationGuard> = {
  '0000_lonely_umar.sql': 'runs',
  '0001_sandbox_results.sql': 'sandbox_results',
  '0002_workbench_drafts.sql': 'workbench_drafts',
  // Guarded by the table it creates rather than by a column it adds: a guard can only ask
  // "does this table exist", and the ALTERs in this file are idempotent only on a fresh
  // database — which is what the guard makes them.
  '0003_bipartite_workbench.sql': 'workbench_undo',
  '0004_multi_workflow.sql': 'provider_credentials',
  // 0005 only adds `runs.base_run_id`, and `runs` exists since 0000, so its guard is
  // the column rather than the table.
  '0005_rerun_base_run.sql': { table: 'runs', column: 'base_run_id' },
  // 0006 creates `browser_profiles` and `browser_sessions` together; guarding on the first
  // table means a second run skips the whole file once either has been created.
  '0006_browser_profiles.sql': 'browser_profiles',
  // 0007 creates the local-network access grant table.
  '0007_browser_local_access.sql': 'browser_local_access_grants',
  // 0008 only adds `provider_credentials.supports_vision`; guard on the column.
  '0008_provider_vision.sql': { table: 'provider_credentials', column: 'supports_vision' },
  // 0009 creates the encrypted shared secret vault.
  '0009_shared_secret_vault.sql': 'shared_secret_vault',
  // 0010 creates the background build job + build event tables.
  '0010_build_jobs.sql': 'build_jobs',
  // 0011 adds `sandbox_results.process_summary` and then creates the insight and proposal
  // tables with `IF NOT EXISTS`. Guarding on the column the file adds (as 0005/0008 do) keeps
  // a re-run of the whole file a no-op.
  '0011_skill_evolution.sql': { table: 'sandbox_results', column: 'process_summary' },
  // 0012 creates the environment-management tables and alters `browser_profiles`. Guard on the
  // new `environment_variable_history.workspace_id` column so a database that already has the
  // earlier environment-management tables still gets the P1-2 tenant column and the P0-2 backfills applied.
  '0012_environment_management.sql': { table: 'environment_variable_history', column: 'workspace_id' },
  // 0013 creates `run_retention_settings` and adds the two `runs` columns; guard on the
  // table so a re-run of the whole file (its ALTERs use IF NOT EXISTS) is a no-op.
  '0013_run_lifecycle.sql': 'run_retention_settings',
  // 0014 only adds `run_retention_settings.auto_prune_enabled`; guard on the column so a
  // re-run is a no-op.
  '0014_run_retention_auto_prune.sql': {
    table: 'run_retention_settings',
    column: 'auto_prune_enabled',
  },
  // 0015 creates `run_items` and adds `item_key` to several tables. Guard on the
  // `sandbox_results.item_key` column it adds so a re-run of the whole file is a no-op.
  '0015_item_dimension.sql': { table: 'sandbox_results', column: 'item_key' },
  // 0016 adds trial/frozen-list columns, `frozen_lists` and the item-dimension artifact
  // columns. Guard on `artifacts.item_key` so a re-run of the whole file is a no-op.
  '0016_item_pipeline_trial_freeze.sql': { table: 'artifacts', column: 'item_key' },
  // 0017 creates the persisted per-node auto-release gate.
  '0017_run_node_auto_release.sql': 'run_node_auto_release',
  // 0018 creates the hot-inheritance tables and adds `insight_fingerprint` to the proposal
  // table. Guard on the `skill_evolution_proposals.insight_fingerprint` column so a re-run of
  // the whole file (every statement is IF NOT EXISTS / idempotent) is a no-op.
  '0018_skill_evolve_hot_inherit.sql': {
    table: 'skill_evolution_proposals',
    column: 'insight_fingerprint',
  },
  // 0019 widens the absorb-pool primary key to include `item_key`.
  '0019_skill_evolve_item_key.sql': {
    table: 'skill_evolution_absorb_pool',
    column: 'item_key',
  },
  // 0020 creates the seven proxy/anti-bot tables; guard on the LAST one (browser_antibot_settings)
  // so a database that already built the first six still gets the seventh on a re-run.
  '0020_proxy_and_antibot.sql': 'browser_antibot_settings',
  // 0021 creates the provider catalogue tables; guard on `providers`.
  '0021_provider_catalog.sql': 'providers',
  // 0022 creates `skill_evolution_attempts` and adds four columns to
  // `skill_evolution_proposals`. Guard on the new table (every statement is IF NOT EXISTS) so a
  // re-run of the whole file is a no-op and the shared suite database gets the table.
  '0022_skill_evolution_records.sql': 'skill_evolution_attempts',
  // 0023 adds the attempts read marker; guard on the column so a re-run of the whole file is a
  // no-op and the shared suite database gets it.
  '0023_skill_evolution_attempts_ack.sql': {
    table: 'skill_evolution_attempts',
    column: 'acknowledged_at',
  },
  // 0024 only adds `runs.model_snapshot`; guard on the column so a re-run is a no-op.
  '0024_run_model_snapshot.sql': { table: 'runs', column: 'model_snapshot' },
  // 0025 creates `step_edit_tasks` and `step_edit_events`; guard on the first table so a re-run
  // of the whole file (every statement is IF NOT EXISTS) is a no-op.
  '0025_step_edit_tasks.sql': 'step_edit_tasks',
  // 0026 adds the linkage columns; guard on `sync_downstream` so a re-run is a no-op.
  '0026_step_edit_linkage.sql': { table: 'step_edit_tasks', column: 'sync_downstream' },
  // 0027 creates `mcp_servers` / `mcp_server_credentials` / `mcp_tools` and adds
  // `runs.mcp_snapshot`; guard on the first table so a re-run of the whole file is a no-op.
  '0027_mcp_servers.sql': 'mcp_servers',
  // 0028 only adds `mcp_server_credentials.env_key`; guard on the column so a re-run is a no-op.
  '0028_mcp_env_alias.sql': { table: 'mcp_server_credentials', column: 'env_key' },
  // 0029 creates `agent_interaction_cards` and adds the failure-diagnosis columns to
  // `step_edit_tasks`; guard on the new table so a re-run of the whole file (every statement is
  // IF NOT EXISTS / idempotent) is a no-op and the shared suite database gets the table.
  '0029_interaction_cards_and_failure_diagnosis.sql': 'agent_interaction_cards',
  // 0030 creates the five skill-version tables and the stats view; guard on `skill_versions` so
  // a re-run of the whole file (every statement is IF NOT EXISTS / CREATE OR REPLACE) is a no-op.
  '0030_skill_evolution_versions.sql': 'skill_versions',
  // 0031 only adds `browser_sessions.auth_wall_evidence`; guard on the column so a re-run is a
  // no-op.
  '0031_authwall_evidence.sql': { table: 'browser_sessions', column: 'auth_wall_evidence' },
  // 0032 adds `skill_versions.origin` / `skill_evolution_proposals.origin`+`expired_reason` and
  // the `skill_versions_active_node_idx` single-active partial index. Guard on ALL four objects so
  // a partially applied file (e.g. an interrupted re-run) is re-run and completes the remaining
  // columns + index instead of being skipped.
  '0032_skill_lifecycle_origin.sql': [
    { table: 'skill_versions', column: 'origin' },
    { table: 'skill_evolution_proposals', column: 'origin' },
    { table: 'skill_evolution_proposals', column: 'expired_reason' },
    { index: 'skill_versions_active_node_idx' },
  ],
  // Issue #158: adds `browser_antibot_settings.browser_max_concurrency`; guard on the column so
  // a re-run is a no-op and the shared suite database gets it.
  '0033_browser_max_concurrency.sql': {
    table: 'browser_antibot_settings',
    column: 'browser_max_concurrency',
  },
};

const LEDGER_SCHEMA = 'drizzle';
const LEDGER_TABLE = '__drizzle_migrations';

async function ensureMigrationLedger(client: Sql): Promise<void> {
  await client.unsafe(`CREATE SCHEMA IF NOT EXISTS "${LEDGER_SCHEMA}"`);
  await client.unsafe(
    `CREATE TABLE IF NOT EXISTS "${LEDGER_SCHEMA}"."${LEDGER_TABLE}" (id SERIAL PRIMARY KEY, hash text NOT NULL, created_at bigint)`,
  );
}

async function ledgerHasMigration(client: Sql, migration: MigrationFile): Promise<boolean> {
  const rows = await client`
    select 1 from drizzle.__drizzle_migrations where created_at = ${migration.when} limit 1
  `;
  return rows.length > 0;
}

async function recordMigration(client: Sql, migration: MigrationFile): Promise<void> {
  if (await ledgerHasMigration(client, migration)) return;
  await client`
    insert into drizzle.__drizzle_migrations (hash, created_at)
    values (${migration.hash}, ${migration.when})
  `;
}

async function guardPresent(client: Sql, guard: GuardCheck): Promise<boolean> {
  if (typeof guard === 'string') {
    const rows = await client`
      select 1 from information_schema.tables
      where table_schema = 'public' and table_name = ${guard}
    `;
    return rows.length > 0;
  }
  if ('index' in guard) {
    const rows = await client`
      select 1 from pg_indexes
      where schemaname = 'public' and indexname = ${guard.index}
    `;
    return rows.length > 0;
  }
  const rows = await client`
    select 1 from information_schema.columns
    where table_schema = 'public'
      and table_name = ${guard.table}
      and column_name = ${guard.column}
  `;
  return rows.length > 0;
}

async function applyFiles(client: Sql, migration: MigrationFile): Promise<void> {
  for (const statement of migration.statements) {
    await client.unsafe(statement);
  }
  await recordMigration(client, migration);
}

async function applyIfNeeded(client: Sql, migration: MigrationFile): Promise<void> {
  const guard = MIGRATION_GUARDS[migration.fileName];
  if (guard === undefined) {
    // Automated guard for new migrations: the Drizzle ledger is the single source of truth.
    if (await ledgerHasMigration(client, migration)) return;
    await applyFiles(client, migration);
    return;
  }

  const checks = Array.isArray(guard) ? guard : [guard];
  let allPresent = true;
  for (const check of checks) {
    if (!(await guardPresent(client, check))) {
      allPresent = false;
      break;
    }
  }
  if (allPresent) {
    // Legacy database restored before the ledger existed: reconcile it so future migrations
    // can rely on the ledger.
    await recordMigration(client, migration);
    return;
  }
  await applyFiles(client, migration);
}
