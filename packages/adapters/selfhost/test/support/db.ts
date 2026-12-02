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
const MIGRATIONS = ['0000_lonely_umar.sql', '0001_sandbox_results.sql'];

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

export async function createTestDatabase(): Promise<TestDatabase> {
  const client = postgres(testDatabaseUrl(), { max: 10, onnotice: () => {} });

  // Every migration is idempotent-by-inspection: `0000` only creates tables when
  // `runs` is absent, and `0001` is skipped when `sandbox_results` already exists.
  const existing = await client`
    select 1 from information_schema.tables
    where table_schema = 'public' and table_name = 'runs'
  `;
  if (existing.length === 0) {
    const raw = await readFile(join(MIGRATIONS_DIR, MIGRATIONS[0] ?? ''), 'utf8');
    for (const statement of splitStatements(raw)) {
      await client.unsafe(statement);
    }
  }

  const hasSandboxResults = await client`
    select 1 from information_schema.tables
    where table_schema = 'public' and table_name = 'sandbox_results'
  `;
  if (hasSandboxResults.length === 0) {
    const raw = await readFile(join(MIGRATIONS_DIR, MIGRATIONS[1] ?? ''), 'utf8');
    for (const statement of splitStatements(raw)) {
      await client.unsafe(statement);
    }
  }

  return {
    db: drizzle(client) as unknown as RepositoryDb,
    sql: client,
    async close(): Promise<void> {
      await client.end({ timeout: 5 });
    },
  };
}

function splitStatements(raw: string): string[] {
  return raw
    .split('--> statement-breakpoint')
    .map((statement) => statement.trim())
    .filter((statement) => statement !== '');
}
