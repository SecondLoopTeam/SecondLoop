import { createPgliteDatabaseRuntime } from '../../src/db-runtime.js';
import type { RepositoryDb } from '@secondloop/db';
import { sql as drizzleSql, type SQL } from 'drizzle-orm';
import { fileURLToPath } from 'node:url';

/**
 * Test database bootstrap.
 *
 * The contract suites need real tables, and the schema has exactly one source of truth: the
 * generated migrations listed in `packages/db/migrations/meta/_journal.json`. Every suite gets
 * its own isolated in-memory PGlite runtime migrated from that journal — no Postgres server,
 * schema juggling or shared advisory locks.
 */

const MIGRATIONS_DIR = fileURLToPath(new URL('../../../../db/migrations', import.meta.url));

export interface TestSql {
  <Row = Record<string, unknown>[]>(
    strings: TemplateStringsArray,
    ...values: unknown[]
  ): Promise<Row>;
  unsafe<Row = Record<string, unknown>[]>(text: string): Promise<Row>;
}

export interface TestDatabase {
  db: RepositoryDb;
  sql: TestSql;
  close(): Promise<void>;
}

function buildSqlTag(db: RepositoryDb): TestSql {
  const execute = async (query: SQL): Promise<Record<string, unknown>[]> => {
    const result = await (
      db as unknown as { execute(query: SQL): Promise<unknown> }
    ).execute(query);
    if (Array.isArray(result)) return result as Record<string, unknown>[];
    const wrapped = result as { rows?: Record<string, unknown>[] };
    return wrapped.rows ?? [];
  };
  const tag = (<Row = Record<string, unknown>[]>(
    strings: TemplateStringsArray,
    ...values: unknown[]
  ): Promise<Row> =>
    execute(drizzleSql(strings, ...values)) as unknown as Promise<Row>) as TestSql;
  tag.unsafe = <Row = Record<string, unknown>[]>(text: string): Promise<Row> =>
    execute(drizzleSql.raw(text)) as unknown as Promise<Row>;
  return tag;
}

export async function createTestDatabase(): Promise<TestDatabase> {
  const runtime = await createPgliteDatabaseRuntime({
    dataDir: 'memory://',
    migrationsDir: MIGRATIONS_DIR,
  });
  try {
    await runtime.migrate();
    return {
      db: runtime.db,
      sql: buildSqlTag(runtime.db),
      async close(): Promise<void> {
        await runtime.close();
      },
    };
  } catch (err) {
    await runtime.close().catch(() => undefined);
    throw err;
  }
}
