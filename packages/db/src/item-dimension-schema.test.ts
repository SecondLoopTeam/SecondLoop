import { readFileSync, readdirSync } from 'node:fs';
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
    expect(
      journal.entries.find((entry) => entry.tag === '0019_skill_evolve_item_key'),
    ).toMatchObject({
      idx: 19,
      tag: '0019_skill_evolve_item_key',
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
          'skill_evolution_absorb_pool',
          'skill_evolution_attempts',
          'skill_run_insights',
          // Issue #107 Wave 0: long-term samples key on the item too.
          'skill_version_samples',
        ],
      );

      // Issue #52 stage B review P0-3: the absorb queue keys on the item too, so two items of
      // one node at the same attempt each get their own parked row.
      const absorbKey = await sql<{ indexdef: string }[]>`
        select indexdef from pg_indexes
        where schemaname = 'public'
          and indexname = 'skill_evolution_absorb_pool_pk'
      `;
      expect(absorbKey[0]?.indexdef).toContain('run_id');
      expect(absorbKey[0]?.indexdef).toContain('item_key');
      expect(absorbKey[0]?.indexdef).toContain('attempt');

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

/**
 * Issue #52 stage B review P0-3: a database that already carries 0015–0018 rows must take 0019
 * without losing data or its key.
 *
 * The absorb queue's primary key widens from `(run, node, attempt)` to include the item, which
 * is a constraint swap rather than an additive index — the one migration shape that can fail on
 * a non-empty table if it is written carelessly.
 */
describe('absorb-pool item-key upgrade on a populated database', () => {
  /** Split one migration file the way drizzle's migrator does. */
  function statementsOf(sql: string): string[] {
    return sql
      .split('--> statement-breakpoint')
      .map((statement) => statement.trim())
      .filter((statement) => statement !== '');
  }

  it('applies 0015–0018 onto the base schema, keeps a legacy pool row, then widens its key', async () => {
    const adminUrl = new URL(testDatabaseUrl());
    const dbName = `secondloop_upgrade_test_${Date.now().toString(36)}_${Math.random()
      .toString(36)
      .slice(2, 8)}`;
    const admin = postgres(adminUrl.toString(), { max: 1 });
    let created = false;
    const target = new URL(adminUrl.toString());
    target.pathname = `/${dbName}`;
    const sql = postgres(target.toString(), { max: 1 });
    try {
      await admin.unsafe(`CREATE DATABASE "${dbName}"`);
      created = true;

      // Base schema (0000–0014) is what the previous milestones already installed.
      const baseFolder = fileURLToPath(new URL('../migrations', import.meta.url));
      const baseFiles = readdirSync(baseFolder)
        .filter((name) => /^\d{4}_.*\.sql$/u.test(name) && Number(name.slice(0, 4)) <= 14)
        .sort();
      for (const name of baseFiles) {
        for (const statement of statementsOf(
          readFileSync(new URL(`../migrations/${name}`, import.meta.url), 'utf8'),
        )) {
          await sql.unsafe(statement);
        }
      }
      for (const name of ['0015_item_dimension.sql', '0016_item_pipeline_trial_freeze.sql', '0017_run_node_auto_release.sql', '0018_skill_evolve_hot_inherit.sql']) {
        for (const statement of statementsOf(
          readFileSync(new URL(`../migrations/${name}`, import.meta.url), 'utf8'),
        )) {
          await sql.unsafe(statement);
        }
      }

      // Rows a real 0018 database would already hold.
      await sql.unsafe(
        `INSERT INTO "skill_evolution_absorb_pool" ("run_id","node_id","attempt","status","fingerprint")
         VALUES ('run-legacy','s-1',2,'pending','f-legacy')`,
      );
      await sql.unsafe(
        `INSERT INTO "skill_evolution_claims" ("run_id","node_id","holder") VALUES ('run-legacy','s-1','holder-1')`,
      );
      await sql.unsafe(
        `INSERT INTO "run_items" ("run_id","node_id","item_key","attempt","state") VALUES ('run-legacy','s-1','e1',1,'succeeded')`,
      );

      // The upgrade itself.
      for (const statement of statementsOf(
        readFileSync(new URL('../migrations/0019_skill_evolve_item_key.sql', import.meta.url), 'utf8'),
      )) {
        await sql.unsafe(statement);
      }

      // The legacy row survived and defaults to the whole-step item key.
      const legacy = await sql<
        { item_key: string; attempt: number; status: string }[]
      >`SELECT item_key, attempt, status FROM skill_evolution_absorb_pool WHERE run_id = 'run-legacy'`;
      expect(legacy).toHaveLength(1);
      expect(legacy[0]).toMatchObject({ item_key: '', attempt: 2, status: 'pending' });

      // The widened key admits a sibling item at the same attempt…
      await sql.unsafe(
        `INSERT INTO "skill_evolution_absorb_pool" ("run_id","node_id","item_key","attempt","status","fingerprint")
         VALUES ('run-legacy','s-1','e2',2,'pending','f-e2')`,
      );
      // …while the full key is still unique.
      await expect(
        sql.unsafe(
          `INSERT INTO "skill_evolution_absorb_pool" ("run_id","node_id","item_key","attempt","status","fingerprint")
           VALUES ('run-legacy','s-1','',2,'pending','f-dup')`,
        ),
      ).rejects.toThrow();

      // The 0018-side rows are untouched.
      const claim = await sql<
        { holder: string }[]
      >`SELECT holder FROM skill_evolution_claims WHERE run_id = 'run-legacy'`;
      expect(claim[0]?.holder).toBe('holder-1');
      const runItem = await sql<
        { item_key: string }[]
      >`SELECT item_key FROM run_items WHERE run_id = 'run-legacy'`;
      expect(runItem[0]?.item_key).toBe('e1');
    } finally {
      await sql.end({ timeout: 5 });
      if (created) await admin.unsafe(`DROP DATABASE IF EXISTS "${dbName}"`);
      await admin.end({ timeout: 5 });
    }
  }, 60_000);
});
