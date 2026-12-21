import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';
import { describe, expect, it } from 'vitest';
import {
  activeJobs,
  approvals,
  canvasEvents,
  runItems,
  sandboxResults,
  skillRunInsights,
} from './schema.js';
import { testDatabaseUrl } from './test-support.js';

/**
 * The Issue #52 stage-B item dimension must agree with its migration.
 *
 * The same two cheap static checks as `schema.test.ts` (a column that drifted from its SQL
 * name, or a hand-written migration not registered in `_journal.json`), plus the one claim
 * those cannot make: that the whole migration set actually applies to a **brand-new empty
 * database** and produces the widened keys. That runs against a throwaway database so it never
 * touches the shared test schema.
 */

const migrationSql = readFileSync(
  new URL('../migrations/0015_item_dimension.sql', import.meta.url),
  'utf8',
);

function columnNames(table: Record<string | symbol, unknown>): string[] {
  return Object.entries(table)
    .filter(([key, value]) => typeof key === 'string' && value !== null && typeof value === 'object')
    .map(([, value]) => (value as { name?: unknown }).name)
    .filter((name): name is string => typeof name === 'string');
}

describe('item-dimension schema (Issue #52 stage B)', () => {
  it('defines run_items with the agreed columns and composite primary key', () => {
    const names = columnNames(runItems as unknown as Record<string | symbol, unknown>);
    expect(names).toEqual(
      expect.arrayContaining([
        'run_id',
        'node_id',
        'item_key',
        'lineage_id',
        'attempt',
        'state',
        'variant_hash',
        'input_hash',
        'error',
        'created_at',
        'updated_at',
      ]),
    );
    expect(migrationSql).toContain('CREATE TABLE IF NOT EXISTS "run_items"');
    expect(migrationSql).toContain(
      'PRIMARY KEY("run_id","node_id","item_key","attempt")',
    );
  });

  it('adds an item_key column to every table the requirement names', () => {
    expect(activeJobs.itemKey.name).toBe('item_key');
    expect(approvals.itemKey.name).toBe('item_key');
    expect(sandboxResults.itemKey.name).toBe('item_key');
    expect(skillRunInsights.itemKey.name).toBe('item_key');
    expect(canvasEvents.itemKey.name).toBe('item_key');
    for (const table of ['sandbox_results', 'approvals', 'active_jobs', 'skill_run_insights']) {
      expect(migrationSql).toContain(`ALTER TABLE "${table}" ADD COLUMN IF NOT EXISTS "item_key"`);
    }
    // canvas_events' item_key is annotation only — nullable, not part of any key.
    expect(migrationSql).toContain(
      'ALTER TABLE "canvas_events" ADD COLUMN IF NOT EXISTS "item_key" text;',
    );
  });

  it('widens the unique keys to include item_key', () => {
    expect(migrationSql).toContain(
      'CREATE UNIQUE INDEX IF NOT EXISTS "sandbox_results_attempt_idx" ON "sandbox_results" USING btree ("run_id","node_id","item_key","attempt")',
    );
    expect(migrationSql).toContain(
      'CREATE UNIQUE INDEX IF NOT EXISTS "skill_run_insights_attempt_idx" ON "skill_run_insights" USING btree ("run_id","node_id","item_key","attempt")',
    );
    expect(migrationSql).toContain(
      'ADD CONSTRAINT "approvals_run_id_node_id_item_key_attempt_pk" PRIMARY KEY ("run_id","node_id","item_key","attempt")',
    );
    expect(migrationSql).toContain(
      'ADD CONSTRAINT "active_jobs_run_id_node_id_item_key_pk" PRIMARY KEY ("run_id","node_id","item_key")',
    );
  });

  it('registers the migrations in the drizzle journal with contiguous indices', () => {
    const journal = JSON.parse(
      readFileSync(new URL('../migrations/meta/_journal.json', import.meta.url), 'utf8'),
    ) as { entries: Array<{ idx: number; tag: string }> };
    expect(journal.entries.find((entry) => entry.tag === '0015_item_dimension')).toMatchObject({
      idx: 15,
      tag: '0015_item_dimension',
    });
    expect(
      journal.entries.find((entry) => entry.tag === '0016_item_pipeline_trial_freeze'),
    ).toMatchObject({
      idx: 16,
      tag: '0016_item_pipeline_trial_freeze',
    });
    expect(journal.entries.map((entry) => entry.idx)).toEqual(
      journal.entries.map((_, index) => index),
    );
  });
});

describe('item-dimension migration on a fresh empty database', () => {
  it('migrates a brand-new database and exposes run_items + the widened item columns/keys', async () => {
    const adminUrl = new URL(testDatabaseUrl());
    const dbName = `secondloop_item_test_${Date.now().toString(36)}_${Math.random()
      .toString(36)
      .slice(2, 8)}`;
    const admin = postgres(adminUrl.toString(), { max: 1 });
    let created = false;
    const sql = (() => {
      const target = new URL(adminUrl.toString());
      target.pathname = `/${dbName}`;
      return postgres(target.toString(), { max: 1 });
    })();
    try {
      await admin.unsafe(`CREATE DATABASE "${dbName}"`);
      created = true;

      const db = drizzle(sql);
      await migrate(db, {
        migrationsFolder: fileURLToPath(new URL('../migrations', import.meta.url)),
      });

      const runItemColumns = await sql<{ column_name: string; is_nullable: string }[]>`
        select column_name, is_nullable
        from information_schema.columns
        where table_schema = 'public' and table_name = 'run_items'
        order by ordinal_position
      `;
      expect(runItemColumns.map((row) => row.column_name)).toEqual(
        expect.arrayContaining([
          'run_id',
          'node_id',
          'item_key',
          'lineage_id',
          'attempt',
          'state',
          'variant_hash',
          'input_hash',
          'error',
          'created_at',
          'updated_at',
        ]),
      );

      const itemKeyTables = await sql<{ table_name: string }[]>`
        select table_name
        from information_schema.columns
        where table_schema = 'public' and column_name = 'item_key'
      `;
      expect(itemKeyTables.map((row) => row.table_name).sort()).toEqual(
        [
          'active_jobs',
          'approvals',
          'artifacts',
          'canvas_events',
          'run_items',
          'sandbox_results',
          'skill_run_insights',
        ],
      );

      const canvasItemKey = await sql<{ is_nullable: string }[]>`
        select is_nullable from information_schema.columns
        where table_schema = 'public' and table_name = 'canvas_events' and column_name = 'item_key'
      `;
      expect(canvasItemKey[0]?.is_nullable).toBe('YES');

      // Issue #52 stage B migration 0016: trial/frozen-list persistence + artifact item cols.
      const runColumns = await sql<{ column_name: string }[]>`
        select column_name from information_schema.columns
        where table_schema = 'public' and table_name = 'runs'
      `;
      expect(runColumns.map((row) => row.column_name)).toEqual(
        expect.arrayContaining(['trial_scope', 'retry_item_keys', 'frozen_lists']),
      );
      const artifactColumns = await sql<{ column_name: string }[]>`
        select column_name from information_schema.columns
        where table_schema = 'public' and table_name = 'artifacts'
      `;
      expect(artifactColumns.map((row) => row.column_name)).toEqual(
        expect.arrayContaining(['item_key', 'items', 'partial']),
      );
      const frozenLists = await sql<{ column_name: string }[]>`
        select column_name from information_schema.columns
        where table_schema = 'public' and table_name = 'frozen_lists'
      `;
      expect(frozenLists.map((row) => row.column_name)).toEqual(
        expect.arrayContaining([
          'id',
          'workspace_id',
          'source_run_id',
          'source_node_id',
          'artifact',
          'item_count',
          'created_at',
        ]),
      );

      const indexes = await sql<{ indexname: string; indexdef: string }[]>`
        select indexname, indexdef from pg_indexes
        where schemaname = 'public'
          and indexname in (
            'run_items_run_id_node_id_item_key_attempt_pk',
            'sandbox_results_attempt_idx',
            'skill_run_insights_attempt_idx',
            'approvals_run_id_node_id_item_key_attempt_pk',
            'active_jobs_run_id_node_id_item_key_pk'
          )
      `;
      const byName = new Map(indexes.map((row) => [row.indexname, row.indexdef]));
      for (const name of [
        'run_items_run_id_node_id_item_key_attempt_pk',
        'sandbox_results_attempt_idx',
        'skill_run_insights_attempt_idx',
        'approvals_run_id_node_id_item_key_attempt_pk',
        'active_jobs_run_id_node_id_item_key_pk',
      ]) {
        expect(byName.get(name)).toContain('item_key');
      }
    } finally {
      await sql.end({ timeout: 5 });
      if (created) await admin.unsafe(`DROP DATABASE IF EXISTS "${dbName}"`);
      await admin.end({ timeout: 5 });
    }
  }, 60_000);
});
