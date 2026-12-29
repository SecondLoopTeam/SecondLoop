import { sql as drizzleSql, type SQL } from 'drizzle-orm';
import type { PgDatabase } from 'drizzle-orm/pg-core';
import { createPgliteDatabaseRuntime } from '@secondloop/adapters-selfhost';

export interface SqlClient {
  <Row = Record<string, unknown>[]>(
    strings: TemplateStringsArray,
    ...values: unknown[]
  ): Promise<Row>;
  unsafe<Row = Record<string, unknown>[]>(text: string): Promise<Row>;
}

/**
 * Build the small template-tag RPC wrapper the test suites use for raw SQL on top of a
 * Drizzle PGlite database. PGlite returns a `{ rows }` result for `execute`, while Drizzle
 * on some drivers returns a bare array, so accept both.
 *
 * `unsafe` issues ONE raw statement through Drizzle's `execute(sql.raw(text))`, without
 * parameters. That differs from `packages/db/src/test-support.ts`, whose `unsafe` calls
 * PGlite `client.exec` and accepts multi-statement batches (flattening their rows): callers
 * here split DDL/migration text into individual statements first.
 */
export function buildSqlTag(db: PgDatabase<any>): SqlClient {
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
    execute(drizzleSql(strings, ...values)) as unknown as Promise<Row>) as SqlClient;
  tag.unsafe = <Row = Record<string, unknown>[]>(text: string): Promise<Row> =>
    execute(drizzleSql.raw(text)) as unknown as Promise<Row>;
  return tag;
}

/**
 * Run `run` against a throwaway in-memory PGlite database seeded with the given DDL
 * statements, closing the runtime (and draining in-flight queries) even on failure.
 */
export async function withDdlDb<T>(
  statements: readonly string[],
  run: (db: PgDatabase<any>, sqlClient: SqlClient) => Promise<T>,
): Promise<T> {
  const runtime = await createPgliteDatabaseRuntime({ dataDir: 'memory://' });
  try {
    const db = runtime.db as unknown as PgDatabase<any>;
    for (const statement of statements) {
      await (db as unknown as { execute(query: SQL): Promise<unknown> }).execute(
        drizzleSql.raw(statement),
      );
    }
    return await run(db, buildSqlTag(db));
  } finally {
    await runtime.close();
  }
}
