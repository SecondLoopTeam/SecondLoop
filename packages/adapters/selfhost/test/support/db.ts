import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import type { Sql } from 'postgres';
import type { RepositoryDb } from '../../../../db/src/repository.js';

/**
 * Test database bootstrap.
 *
 * The contract suites need real tables, and the schema has exactly one source of truth: the
 * generated migration. Applying that file — rather than a hand-copied `CREATE TABLE` block
 * here — is what keeps the tests honest when the schema moves.
 */

const HERE = dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = join(HERE, '../../../../db/migrations');

/**
 * Migrations in application order. Listed explicitly rather than globbed so that a
 * new file cannot be silently picked up half-written during a parallel edit.
 */
const MIGRATIONS = [
  '0000_lonely_umar.sql',
  '0001_sandbox_results.sql',
  '0002_workbench_drafts.sql',
  '0003_bipartite_workbench.sql',
  '0004_multi_workflow.sql',
  '0005_rerun_base_run.sql',
  '0006_browser_profiles.sql',
  '0007_browser_local_access.sql',
  '0008_provider_vision.sql',
  '0009_shared_secret_vault.sql',
  '0011_skill_evolution.sql',
  // 0012 extends `browser_profiles` with the Issue #47 named-account columns; the drizzle
  // insert references them, so the harness must apply it alongside 0006.
  '0012_environment_management.sql',
  // Issue #52 stage A: runs.favorite/locked_at, sandbox_results.logs, run_retention_settings.
  '0013_run_lifecycle.sql',
  // Issue #52 follow-up: non-destructive auto_prune_enabled opt-in column.
  '0014_run_retention_auto_prune.sql',
  // Issue #52 stage B: item dimension (run_items + item_key on the run/result/approval/job/
  // insight/event tables). The runtime insert references item_key, so the harness must apply it.
  '0015_item_dimension.sql',
  // Issue #52 stage B: trial scope, frozen lists and the item-dimension artifact columns.
  '0016_item_pipeline_trial_freeze.sql',
  // Issue #52 stage B (WP-B4): hot-inheritance variant overrides, the per-node evolution
  // lease/absorb queue and the proposal evidence fingerprint. Independent of 0017, which only
  // adds the auto-release toggle those suites create on demand.
  '0018_skill_evolve_hot_inherit.sql',
  // Issue #57 M1: seven proxy / anti-bot tables (nodes, pools, members, rules, bindings, probes,
  // plus the workspace-level browser_antibot_settings singleton).
  '0020_proxy_and_antibot.sql',
  // Issue #62 provider/model centre: `providers`, `models`, `workspace_model_defaults` plus the
  // legacy `provider_credentials` copy. The catalogue suite reads the real migration, so it must
  // be applied here like every other schema source.
  '0021_provider_catalog.sql',
  // Issue #68: evolution attempt records plus proposal read/fingerprint/base-variant columns.
  // Registered here so parallel workers' shared test database has the table and columns.
  '0022_skill_evolution_records.sql',
  // Issue #68: read marker on `skill_evolution_attempts`, so a failed attempt can be
  // acknowledged like a proposal record.
  '0023_skill_evolution_attempts_ack.sql',
  // Issue #64 T3-0: runs.model_snapshot (nullable jsonb) added by migration 0024.
  '0024_run_model_snapshot.sql',
  // Issue #82 WP0: step_edit_tasks + step_edit_events (Agent single-step edit). Registered here
  // so every adapter suite bootstrapping this shared schema gets the tables.
  '0025_step_edit_tasks.sql',
  // Issue #83 1B+2A: linkage options + script patches columns on step_edit_tasks.
  '0026_step_edit_linkage.sql',
  // Issue #89 WP0: mcp_servers / mcp_server_credentials / mcp_tools + runs.mcp_snapshot
  // (nullable jsonb). Registered here so every adapter suite bootstrapping this shared schema
  // gets the MCP tables and the snapshot column.
  '0027_mcp_servers.sql',
  // Issue #89 R1: `mcp_server_credentials.env_key` for stdio alias env bindings.
  '0028_mcp_env_alias.sql',
  // Issue #95 WP0: agent_interaction_cards (standard interaction cards) + step_edit_tasks
  // failure-diagnosis columns + rebuilt active-node index (awaiting_input). Registered here so
  // every adapter suite bootstrapping this shared schema gets the table and columns.
  '0029_interaction_cards_and_failure_diagnosis.sql',
  // Issue #107 Wave 0: immutable skill versions / pointers / long-term samples / trials /
  // events + the read-only skill_version_stats view. Registered so every adapter suite
  // bootstrapping this shared schema gets the tables.
  '0030_skill_evolution_versions.sql',
  // Issue #107 Wave 0: browser_sessions.auth_wall_evidence (nullable jsonb) for the unified
  // login-intercept evidence column.
  '0031_authwall_evidence.sql',
  // Issue #146 (Wave 1): proposal/version source isolation columns + single-active partial
  // unique index. Registered so every adapter suite bootstrapping this shared schema gets them.
  '0032_skill_lifecycle_origin.sql',
  // Issue #158: workspace-configurable browser concurrency ceiling (nullable integer).
  '0033_browser_max_concurrency.sql',
];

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
 * Each migration is guarded by what it is responsible for, so applying an
 * already-applied file is a no-op rather than an error. Most files create a table;
 * a file that only adds a column to an existing table is guarded by that column. A
 * multi-object migration lists every object so a partially applied file is re-run (each
 * statement is idempotent) instead of being wrongly skipped.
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
  // 0010 adds `sandbox_results.process_summary` and then creates the insight and proposal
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
  // 0018 creates the hot-inheritance tables and adds `insight_fingerprint` to the proposal
  // table. Guard on the `skill_evolution_proposals.insight_fingerprint` column so a re-run of
  // the whole file (every statement is IF NOT EXISTS / idempotent) is a no-op.
  '0018_skill_evolve_hot_inherit.sql': {
    table: 'skill_evolution_proposals',
    column: 'insight_fingerprint',
  },
  // 0020 creates the seven proxy/anti-bot tables; guard on the LAST one (browser_antibot_settings)
  // so a database that already built the first six still gets the seventh on a re-run.
  '0020_proxy_and_antibot.sql': 'browser_antibot_settings',
  // 0021 creates the provider catalogue tables; guard on `providers`.
  '0021_provider_catalog.sql': 'providers',
  // 0022 creates `skill_evolution_attempts` and adds four columns to
  // `skill_evolution_proposals`. Guard on the new table (every statement is IF NOT EXISTS) so
  // a re-run of the whole file is a no-op and the shared suite database gets the table.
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

async function applyIfNeeded(client: Sql, fileName: string): Promise<void> {
  const guard = MIGRATION_GUARDS[fileName];
  if (guard === undefined) {
    throw new Error(`migration ${fileName} has no guard; add it to MIGRATION_GUARDS`);
  }

  const checks = Array.isArray(guard) ? guard : [guard];
  let allPresent = true;
  for (const check of checks) {
    if (!(await guardPresent(client, check))) {
      allPresent = false;
      break;
    }
  }
  if (allPresent) return;

  const raw = await readFile(join(MIGRATIONS_DIR, fileName), 'utf8');
  for (const statement of splitStatements(raw)) {
    await client.unsafe(statement);
  }
}

function splitStatements(raw: string): string[] {
  return raw
    .split('--> statement-breakpoint')
    .map((statement) => statement.trim())
    .filter((statement) => statement !== '');
}
