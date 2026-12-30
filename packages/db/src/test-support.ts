import type { BlackboardSnapshot, GraphIR } from '@secondloop/core';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import type { PgDatabase } from 'drizzle-orm/pg-core';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Test database bootstrap for the `@secondloop/db` suites.
 *
 * Every call gets its own isolated in-memory PGlite instance migrated from the real
 * `packages/db/migrations` journal (all files, in order). Vitest runs test files in
 * parallel, so no shared database schema or external Postgres server is involved.
 */

const MIGRATIONS_DIR = fileURLToPath(new URL('../migrations/', import.meta.url));

interface MigrationFile {
  tag: string;
  when: number;
  hash: string;
  statements: string[];
}

interface JournalEntry {
  when: number;
  tag: string;
}

function splitStatements(raw: string): string[] {
  return raw
    .split('--> statement-breakpoint')
    .map((statement) => statement.trim())
    .filter((statement) => statement !== '');
}

async function loadAllMigrations(): Promise<MigrationFile[]> {
  const journalPath = join(MIGRATIONS_DIR, 'meta', '_journal.json');
  const journal = JSON.parse(await readFile(journalPath, 'utf8')) as {
    entries?: JournalEntry[];
  };
  if (!Array.isArray(journal.entries)) {
    throw new Error(`migration journal has no entries array: ${journalPath}`);
  }
  const migrations: MigrationFile[] = [];
  for (const entry of journal.entries) {
    const fileName = `${entry.tag}.sql`;
    const sql = await readFile(join(MIGRATIONS_DIR, fileName), 'utf8');
    migrations.push({
      tag: entry.tag,
      when: entry.when,
      hash: createHash('sha256').update(sql).digest('hex'),
      statements: splitStatements(sql),
    });
  }
  return migrations;
}

const MIGRATIONS: MigrationFile[] = await loadAllMigrations();

const MIGRATIONS_SCHEMA = 'drizzle';
const MIGRATIONS_TABLE = '__drizzle_migrations';

export type TestDb = PgDatabase<any>;

export interface TestSql {
  <Row = Record<string, unknown>[]>(
    strings: TemplateStringsArray,
    ...values: unknown[]
  ): Promise<Row>;
  unsafe<Row = Record<string, unknown>[]>(text: string): Promise<Row>;
}

export interface TestDatabase {
  db: TestDb;
  sql: TestSql;
  migrate(): Promise<void>;
  close(): Promise<void>;
}

function buildSqlTag(client: PGlite): TestSql {
  const execute = async <Row>(text: string, params: unknown[] = []): Promise<Row[]> => {
    const result = await client.query<Row>(text, params);
    return result.rows;
  };
  const tag = (<Row = Record<string, unknown>[]>(
    strings: TemplateStringsArray,
    ...values: unknown[]
  ): Promise<Row> => {
    let text = strings[0] ?? '';
    for (let index = 0; index < values.length; index += 1) {
      text += `$${index + 1}${strings[index + 1] ?? ''}`;
    }
    return execute<Record<string, unknown>>(text, values) as unknown as Promise<Row>;
  }) as TestSql;
  tag.unsafe = async <Row = Record<string, unknown>[]>(text: string): Promise<Row> => {
    const results = await client.exec(text);
    return results.flatMap((result) => result.rows) as unknown as Row;
  };
  return tag;
}

async function applyPendingMigrations(client: PGlite): Promise<void> {
  await client.transaction(async (tx) => {
    await tx.query(`CREATE SCHEMA IF NOT EXISTS "${MIGRATIONS_SCHEMA}"`);
    await tx.query(`CREATE TABLE IF NOT EXISTS "${MIGRATIONS_SCHEMA}"."${MIGRATIONS_TABLE}" (
      id SERIAL PRIMARY KEY,
      hash text NOT NULL,
      created_at bigint
    )`);
    const rows = await tx.query<{ created_at: string | number | bigint | null }>(
      `SELECT created_at FROM "${MIGRATIONS_SCHEMA}"."${MIGRATIONS_TABLE}" ORDER BY created_at DESC LIMIT 1`,
    );
    const lastCreatedAt = rows.rows[0]?.created_at == null ? -1 : Number(rows.rows[0].created_at);
    const pending = MIGRATIONS.filter((migration) => lastCreatedAt < migration.when);
    for (const migration of pending) {
      for (const statement of migration.statements) {
        await tx.exec(statement);
      }
      await tx.query(
        `INSERT INTO "${MIGRATIONS_SCHEMA}"."${MIGRATIONS_TABLE}" ("hash", "created_at") VALUES ($1, $2)`,
        [migration.hash, migration.when],
      );
    }
  });
}

/**
 * Create an isolated in-memory PGlite database. Migrations run automatically unless
 * `migrate: false` is passed (used by the migration-upgrade suites that apply a partial
 * prefix by hand).
 */
export async function createTestDatabase(
  options: { migrate?: boolean } = {},
): Promise<TestDatabase> {
  const client = await PGlite.create({ dataDir: 'memory://' });
  const db = drizzle(client) as unknown as TestDb;
  const sql = buildSqlTag(client);
  let closed = false;
  const testDatabase: TestDatabase = {
    db,
    sql,
    async migrate(): Promise<void> {
      await applyPendingMigrations(client);
    },
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      await client.close();
    },
  };
  try {
    if (options.migrate !== false) {
      await testDatabase.migrate();
    }
    return testDatabase;
  } catch (err) {
    await testDatabase.close().catch(() => undefined);
    throw err;
  }
}

export async function withDb<T>(run: (db: TestDb) => Promise<T>): Promise<T> {
  const database = await createTestDatabase();
  try {
    return await run(database.db);
  } finally {
    await database.close();
  }
}

/** `version` is the marker a test reads back to tell one saved state from another. */
export function testGraph(version: number): GraphIR {
  return { graphId: 'graph-a', version, nodes: [], edges: [], blackboardSchemaVersion: 1 };
}

export function testBlackboard(): BlackboardSnapshot {
  return { version: 1, contentHash: 'h', entries: {}, assetUris: {} };
}
