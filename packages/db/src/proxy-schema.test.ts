import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';
import { describe, expect, it } from 'vitest';
import { testDatabaseUrl } from './test-support.js';
import {
  browserAntibotSettings,
  proxyBindings,
  proxyNodes,
  proxyPoolNodes,
  proxyPools,
  proxyRules,
  proxyTestResults,
} from './schema.js';

/**
 * The Issue #57 M1 proxy schema must agree with its migration, in both directions and per table.
 *
 * Same rationale as `schema.test.ts` / `run-lifecycle-schema.test.ts`: a hand-written migration
 * that is not registered in `_journal.json` is silently never applied, and a drizzle column that
 * drifted from its SQL name only breaks at query time. Both are cheap to pin without a database.
 */

const migrationSql = readFileSync(
  new URL('../migrations/0020_proxy_and_antibot.sql', import.meta.url),
  'utf8',
);
const migration0033Sql = readFileSync(
  new URL('../migrations/0033_browser_max_concurrency.sql', import.meta.url),
  'utf8',
);

function columnNames(table: Record<string | symbol, unknown>): string[] {
  return Object.entries(table)
    .filter(([key, value]) => typeof key === 'string' && value !== null && typeof value === 'object')
    .map(([, value]) => (value as { name?: unknown }).name)
    .filter((name): name is string => typeof name === 'string');
}

/** Extract the `CREATE TABLE ... (...)` body for one table, scoped so cross-table drift fails. */
function createBlock(tableName: string): string {
  const block = new RegExp(
    `CREATE TABLE IF NOT EXISTS "${tableName}" \\(([\\s\\S]*?)\\n\\);`,
  ).exec(migrationSql);
  if (block === null) throw new Error(`no CREATE TABLE block for "${tableName}"`);
  return block[1]!;
}

/** The column names declared inside one CREATE TABLE body (skips the CONSTRAINT line). */
function sqlColumnNames(block: string): string[] {
  return block
    .split('\n')
    .map((line) => /^\s*"([^"]+)"\s/u.exec(line)?.[1])
    .filter((name): name is string => typeof name === 'string');
}

/**
 * Assert one table's Drizzle columns exactly equal the SQL block's columns (bidirectional), and
 * that every proxy table is tenant-scoped. Returns the SQL body so a caller can pin per-column
 * type/default text within that table's scope.
 */
function expectTable(table: unknown, tableName: string): string {
  const block = createBlock(tableName);
  const drizzle = columnNames(table as Record<string | symbol, unknown>).sort();
  const sql = sqlColumnNames(block).sort();
  expect(sql).toEqual(drizzle);
  expect(sql).toContain('workspace_id');
  return block;
}

describe('proxy schema (Issue #57 M1)', () => {
  it('defines proxy_nodes with the agreed columns, defaults and indexes', () => {
    const block = expectTable(proxyNodes, 'proxy_nodes');
    expect(block).toContain('"port" integer NOT NULL');
    expect(block).toContain('"remote_dns" boolean DEFAULT false NOT NULL');
    expect(block).toContain('"tags" jsonb DEFAULT \'[]\'::jsonb NOT NULL');
    expect(block).toContain('"enabled" boolean DEFAULT true NOT NULL');
    expect(block).toContain('"health" text DEFAULT \'unknown\' NOT NULL');
    expect(block).toContain('"vault_id" text');
    expect(migrationSql).toContain(
      'CREATE UNIQUE INDEX IF NOT EXISTS "proxy_nodes_workspace_name_idx" ON "proxy_nodes" USING btree ("workspace_id","name")',
    );
    expect(migrationSql).toContain(
      'CREATE INDEX IF NOT EXISTS "proxy_nodes_workspace_enabled_idx" ON "proxy_nodes" USING btree ("workspace_id","enabled")',
    );
  });

  it('defines proxy_pools with the mode/strategy/on-node-failure contract and indexes', () => {
    const block = expectTable(proxyPools, 'proxy_pools');
    expect(block).toContain('"template_node_id" text');
    expect(block).toContain('"session_username_template" text');
    expect(block).toContain('"mode" text DEFAULT \'static_nodes\' NOT NULL');
    expect(block).toContain('"strategy" text DEFAULT \'rendezvous\' NOT NULL');
    expect(block).toContain('"sticky_window_sec" integer DEFAULT 86400 NOT NULL');
    expect(block).toContain('"on_node_failure" text DEFAULT \'switch_with_trust_invalidation\' NOT NULL');
    expect(block).toContain('"enabled" boolean DEFAULT true NOT NULL');
    expect(migrationSql).toContain(
      'CREATE INDEX IF NOT EXISTS "proxy_pools_workspace_enabled_idx" ON "proxy_pools" USING btree ("workspace_id","enabled")',
    );
  });

  it('defines proxy_pool_nodes with the named composite PK, defaults and index', () => {
    const block = expectTable(proxyPoolNodes, 'proxy_pool_nodes');
    expect(block).toContain('"weight" integer DEFAULT 1 NOT NULL');
    expect(block).toContain('"position" integer DEFAULT 0 NOT NULL');
    expect(block).toContain(
      'CONSTRAINT "proxy_pool_nodes_pool_id_node_id_pk" PRIMARY KEY("pool_id","node_id")',
    );
    expect(migrationSql).toContain(
      'CREATE INDEX IF NOT EXISTS "proxy_pool_nodes_pool_idx" ON "proxy_pool_nodes" USING btree ("workspace_id","pool_id")',
    );
  });

  it('defines proxy_rules with scope/target/humanize columns, defaults and index', () => {
    const block = expectTable(proxyRules, 'proxy_rules');
    expect(block).toContain('"pattern" text DEFAULT \'\' NOT NULL');
    expect(block).toContain('"target_kind" text DEFAULT \'direct\' NOT NULL');
    expect(block).toContain('"humanize_pacing" boolean DEFAULT false NOT NULL');
    expect(block).toContain('"trust_cookie_domains" jsonb DEFAULT \'[]\'::jsonb NOT NULL');
    expect(block).toContain('"scope" text DEFAULT \'domain\' NOT NULL');
    expect(block).toContain('"enabled" boolean DEFAULT true NOT NULL');
    expect(block).toContain('"position" integer DEFAULT 0 NOT NULL');
    expect(migrationSql).toContain(
      'CREATE INDEX IF NOT EXISTS "proxy_rules_workspace_scope_idx" ON "proxy_rules" USING btree ("workspace_id","scope","position")',
    );
  });

  it('defines proxy_bindings with a bigint window, column types and the sticky-scope unique index', () => {
    const block = expectTable(proxyBindings, 'proxy_bindings');
    expect(block).toContain('"pool_id" text NOT NULL');
    expect(block).toContain('"node_id" text,');
    expect(block).toContain('"sticky_key" text NOT NULL');
    expect(block).toContain('"window_id" bigint NOT NULL');
    expect(block).toContain('"state" text DEFAULT \'active\' NOT NULL');
    expect(block).toContain('"expires_at" timestamp with time zone');
    expect(migrationSql).toContain(
      'CREATE UNIQUE INDEX IF NOT EXISTS "proxy_bindings_scope_idx" ON "proxy_bindings" USING btree ("workspace_id","subject_key","pool_id","window_id")',
    );
  });

  it('defines proxy_test_results with the probe evidence columns and index', () => {
    const block = expectTable(proxyTestResults, 'proxy_test_results');
    expect(block).toContain('"ok" boolean NOT NULL');
    expect(block).toContain('"latency_ms" integer');
    expect(block).toContain('"stage" text NOT NULL');
    expect(block).toContain('"message" text');
    expect(migrationSql).toContain(
      'CREATE INDEX IF NOT EXISTS "proxy_test_results_node_idx" ON "proxy_test_results" USING btree ("workspace_id","node_id","created_at")',
    );
  });

  it('defines browser_antibot_settings as a per-workspace singleton policy row', () => {
    const block = createBlock('browser_antibot_settings');
    expect(block).toContain('"workspace_id" text PRIMARY KEY NOT NULL');
    expect(block).toContain('"default_egress_kind" text DEFAULT \'direct\' NOT NULL');
    expect(block).toContain('"default_egress_target_id" text');
    expect(block).toContain('"headful_mode_ack" boolean DEFAULT false NOT NULL');
    expect(block).toContain('"humanize_default" boolean DEFAULT false NOT NULL');
    expect(block).toContain('"updated_at" timestamp with time zone DEFAULT now() NOT NULL');
    // Issue #158 adds one nullable integer column via migration 0033, so the Drizzle table is
    // the 0020 block plus exactly that column.
    expect(migration0033Sql).toContain(
      'ALTER TABLE "browser_antibot_settings" ADD COLUMN IF NOT EXISTS "browser_max_concurrency" integer;',
    );
    const drizzle = columnNames(
      browserAntibotSettings as unknown as Record<string | symbol, unknown>,
    ).sort();
    const sql = [...sqlColumnNames(block), 'browser_max_concurrency'].sort();
    expect(sql).toEqual(drizzle);
  });

  it('registers migration 0033 after 0032 with a monotonically increasing timestamp', () => {
    const journal = JSON.parse(
      readFileSync(new URL('../migrations/meta/_journal.json', import.meta.url), 'utf8'),
    ) as { entries: Array<{ idx: number; when: number; tag: string }> };
    const entry = journal.entries.find((item) => item.tag === '0033_browser_max_concurrency');
    expect(entry).toMatchObject({ idx: 33, tag: '0033_browser_max_concurrency' });
    const previous = journal.entries.find((item) => item.tag === '0032_skill_lifecycle_origin');
    expect(entry!.when).toBeGreaterThan(previous!.when);
  });

  it('declares exactly the seven expected indexes for the seven tables', () => {
    const indexNames = [
      'proxy_nodes_workspace_name_idx',
      'proxy_nodes_workspace_enabled_idx',
      'proxy_pools_workspace_enabled_idx',
      'proxy_pool_nodes_pool_idx',
      'proxy_rules_workspace_scope_idx',
      'proxy_bindings_scope_idx',
      'proxy_test_results_node_idx',
    ];
    for (const name of indexNames) {
      const unique = `CREATE UNIQUE INDEX IF NOT EXISTS "${name}"`;
      const plain = `CREATE INDEX IF NOT EXISTS "${name}"`;
      expect(migrationSql.includes(unique) || migrationSql.includes(plain)).toBe(true);
    }
    // No stray index beyond the seven (guards a forgotten or duplicated statement).
    const indexLines = migrationSql
      .split('\n')
      .filter((line) => line.startsWith('CREATE ') && line.includes('INDEX IF NOT EXISTS'));
    expect(indexLines).toHaveLength(7);
  });

  it('registers the migration in the drizzle journal at idx 20', () => {
    const journal = JSON.parse(
      readFileSync(new URL('../migrations/meta/_journal.json', import.meta.url), 'utf8'),
    ) as { entries: Array<{ idx: number; tag: string }> };
    expect(journal.entries.find((entry) => entry.tag === '0020_proxy_and_antibot')).toMatchObject({
      idx: 20,
      tag: '0020_proxy_and_antibot',
    });
    expect(journal.entries.map((entry) => entry.idx)).toEqual(
      journal.entries.map((_, index) => index),
    );
    // Later migrations append after this one; assert 0020 keeps its own slot rather than
    // comparing against the current last entry (which moves as migrations are added).
    expect(journal.entries.find((entry) => entry.tag === '0020_proxy_and_antibot')?.idx).toBe(20);
  });

  it('does not put the drizzle splitter token inside a comment', () => {
    for (const line of migrationSql.split('\n')) {
      const trimmed = line.trimStart();
      const isComment = trimmed.startsWith('--') && !trimmed.startsWith('-->');
      if (isComment && trimmed.includes('statement-breakpoint')) {
        throw new Error(`comment contains the splitter token: ${line}`);
      }
    }
  });


function statementsOf(sql: string): string[] {
  return sql
    .split('--> statement-breakpoint')
    .map((statement) => statement.trim())
    .filter((statement) => statement !== '');
}

async function withTempDatabase(
  label: string,
  run: (sql: postgres.Sql) => Promise<void>,
): Promise<void> {
  const adminUrl = new URL(testDatabaseUrl());
  const dbName = `secondloop_${label}_${Date.now().toString(36)}_${Math.random()
    .toString(36)
    .slice(2, 8)}`;
  const admin = postgres(adminUrl.toString(), { max: 1 });
  const target = new URL(adminUrl.toString());
  target.pathname = `/${dbName}`;
  const sql = postgres(target.toString(), { max: 1 });
  let created = false;
  try {
    await admin.unsafe(`CREATE DATABASE "${dbName}"`);
    created = true;
    await run(sql);
  } finally {
    await sql.end({ timeout: 5 });
    if (created) await admin.unsafe(`DROP DATABASE IF EXISTS "${dbName}"`);
    await admin.end({ timeout: 5 });
  }
}

describe('browser_max_concurrency migration (Issue #158)', () => {
  it('applies to an empty database with a nullable integer column', async () => {
    await withTempDatabase('browser_conc_empty', async (sql) => {
      const db = drizzle(sql);
      await migrate(db, {
        migrationsFolder: fileURLToPath(new URL('../migrations', import.meta.url)),
      });
      const columns = await sql<{ data_type: string; is_nullable: string }[]>`
        select data_type, is_nullable from information_schema.columns
        where table_schema = 'public'
          and table_name = 'browser_antibot_settings'
          and column_name = 'browser_max_concurrency'
      `;
      expect(columns).toEqual([{ data_type: 'integer', is_nullable: 'YES' }]);
    });
  }, 90_000);

  it('is idempotent on a populated database and preserves existing rows', async () => {
    await withTempDatabase('browser_conc_populated', async (sql) => {
      const migrationsFolder = fileURLToPath(new URL('../migrations', import.meta.url));
      const baseFiles = readdirSync(migrationsFolder)
        .filter((name) => /^\d{4}_.*\.sql$/u.test(name) && Number(name.slice(0, 4)) <= 32)
        .sort();
      for (const name of baseFiles) {
        for (const statement of statementsOf(
          readFileSync(new URL(`../migrations/${name}`, import.meta.url), 'utf8'),
        )) {
          await sql.unsafe(statement);
        }
      }
      await sql`
        INSERT INTO browser_antibot_settings
          (workspace_id, default_egress_kind, headful_mode_ack, humanize_default)
        VALUES ('ws-legacy', 'direct', false, true)
      `;
      const statements = statementsOf(migration0033Sql);
      await sql.unsafe(statements[0]!);
      await sql.unsafe(statements[0]!);
      const rows = await sql<{
        workspace_id: string;
        humanize_default: boolean;
        browser_max_concurrency: number | null;
      }[]>`
        select workspace_id, humanize_default, browser_max_concurrency
        from browser_antibot_settings where workspace_id = 'ws-legacy'
      `;
      expect(rows).toEqual([
        { workspace_id: 'ws-legacy', humanize_default: true, browser_max_concurrency: null },
      ]);
      await sql`
        UPDATE browser_antibot_settings SET browser_max_concurrency = 4
        WHERE workspace_id = 'ws-legacy'
      `;
      const updated = await sql<{ browser_max_concurrency: number }[]>`
        select browser_max_concurrency from browser_antibot_settings
        where workspace_id = 'ws-legacy'
      `;
      expect(updated[0]?.browser_max_concurrency).toBe(4);
    });
  }, 90_000);
});
});
