import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { drizzle as drizzlePostgres } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import type { RepositoryDb } from '@secondloop/db';

/**
 * Database runtimes for the self-hosted control plane.
 *
 * The Docker deployment keeps using `postgres-js` exactly as before. The desktop shell uses
 * the optional embedded PGlite runtime so it needs no database server or container. Both
 * implementations expose the same `DatabaseRuntime` seam and the same programmatic SQL
 * migrator, backed by Drizzle's own `drizzle.__drizzle_migrations` ledger.
 */

const HERE = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_MIGRATIONS_DIR = resolve(HERE, '../../../db/migrations');

const MIGRATION_LOCK_CHANNEL = 4_912_027;
const MIGRATIONS_SCHEMA = 'drizzle';
const MIGRATIONS_TABLE = '__drizzle_migrations';

export type DatabaseRuntimeKind = 'postgres-js' | 'pglite';

export interface MigrationFile {
  idx: number;
  tag: string;
  fileName: string;
  when: number;
  hash: string;
  statements: string[];
}

export interface MigrationResult {
  /** Migration tags applied in this run (empty on a strictly idempotent re-run). */
  applied: string[];
  /** Number of migrations already recorded in the ledger and left untouched. */
  skipped: number;
}

export interface DatabaseRuntime {
  readonly kind: DatabaseRuntimeKind;
  readonly db: RepositoryDb;
  /** Establish the connection (idempotent; postgres-js already connects lazily). */
  connect(): Promise<void>;
  /** Close the underlying client/embedded database (idempotent). */
  close(): Promise<void>;
  /** Apply every pending migration from the journal in order (idempotent). */
  migrate(): Promise<MigrationResult>;
}

export interface PostgresRuntimeOptions {
  /** Override the migration directory (defaults to the repo's packages/db/migrations). */
  migrationsDir?: string;
}

export interface PgliteRuntimeOptions {
  /** Directory used for PGlite's persistent on-disk database. */
  dataDir: string;
  /** Override the migration directory (defaults to the repo's packages/db/migrations). */
  migrationsDir?: string;
}

interface JournalEntry {
  idx: number;
  when: number;
  tag: string;
}

function splitStatements(raw: string): string[] {
  return raw
    .split('--> statement-breakpoint')
    .map((statement) => statement.trim())
    .filter((statement) => statement !== '');
}

/**
 * Read `meta/_journal.json` and every referenced migration in journal order.
 *
 * The journal is the single source of truth for ordering; file names are never globbed so a
 * half-written future migration cannot be picked up out of order.
 */
export async function loadMigrationFiles(
  migrationsDir: string = DEFAULT_MIGRATIONS_DIR,
): Promise<MigrationFile[]> {
  const journalPath = join(migrationsDir, 'meta', '_journal.json');
  let journalRaw: string;
  try {
    journalRaw = await readFile(journalPath, 'utf8');
  } catch {
    throw new Error(`migration journal not found at ${journalPath}`);
  }
  let journal: { entries?: JournalEntry[] };
  try {
    journal = JSON.parse(journalRaw) as { entries?: JournalEntry[] };
  } catch {
    throw new Error(`migration journal is not valid JSON: ${journalPath}`);
  }
  if (!Array.isArray(journal.entries)) {
    throw new Error(`migration journal has no entries array: ${journalPath}`);
  }
  const migrations: MigrationFile[] = [];
  for (const entry of journal.entries) {
    const fileName = `${entry.tag}.sql`;
    const sqlPath = join(migrationsDir, fileName);
    let sql: string;
    try {
      sql = await readFile(sqlPath, 'utf8');
    } catch {
      throw new Error(`migration ${fileName} is listed in _journal.json but missing at ${sqlPath}`);
    }
    migrations.push({
      idx: entry.idx,
      tag: entry.tag,
      fileName,
      when: entry.when,
      hash: createHash('sha256').update(sql).digest('hex'),
      statements: splitStatements(sql),
    });
  }
  return migrations;
}

/**
 * Minimal transactional SQL driver the migrator needs, independent of the concrete client.
 */
interface MigrationConnection {
  exec(sql: string): Promise<void>;
  query<T extends Record<string, unknown>>(
    sql: string,
    params?: unknown[],
  ): Promise<Array<T>>;
}

interface MigrationDriver {
  query<T extends Record<string, unknown>>(
    sql: string,
    params?: unknown[],
  ): Promise<Array<T>>;
  transaction<T>(fn: (connection: MigrationConnection) => Promise<T>): Promise<T>;
}

const CREATE_SCHEMA_SQL = `CREATE SCHEMA IF NOT EXISTS "${MIGRATIONS_SCHEMA}"`;
const CREATE_TABLE_SQL = `CREATE TABLE IF NOT EXISTS "${MIGRATIONS_SCHEMA}"."${MIGRATIONS_TABLE}" (
  id SERIAL PRIMARY KEY,
  hash text NOT NULL,
  created_at bigint
)`;

/**
 * Drizzle-compatible programmatic migration runner.
 *
 * Matches @secondloop/db/migrations semantics (pg-core dialect.migrate in drizzle-orm 0.45.4):
 * create `drizzle.__drizzle_migrations`, read the newest `created_at`, and in one transaction
 * apply each journal entry whose `when` is newer, inserting its SHA-256 hash and timestamp.
 * A second run therefore executes zero statements. `DO $$ ... $$` blocks and comments stay
 * intact because splitting only uses Drizzle's own `--> statement-breakpoint` marker.
 */
async function runMigrations(
  driver: MigrationDriver,
  migrationsDir: string,
  advisoryLock = false,
): Promise<MigrationResult> {
  const migrations = await loadMigrationFiles(migrationsDir);
  const useLock = advisoryLock;

  const run = async (): Promise<MigrationResult> => {
    await driver.query(CREATE_SCHEMA_SQL);
    await driver.query(CREATE_TABLE_SQL);
    const rows = await driver.query<{ created_at: string | number | bigint | null }>(
      `SELECT created_at FROM "${MIGRATIONS_SCHEMA}"."${MIGRATIONS_TABLE}" ORDER BY created_at DESC LIMIT 1`,
    );
    const lastCreatedAt = rows[0]?.created_at == null ? -1 : Number(rows[0].created_at);
    const pending = migrations.filter((migration) => lastCreatedAt < migration.when);
    const skipped = migrations.length - pending.length;
    const applied: string[] = [];
    if (pending.length === 0) return { applied, skipped };

    await driver.transaction(async (tx) => {
      for (const migration of pending) {
        for (const statement of migration.statements) {
          await tx.exec(statement);
        }
        await tx.query(
          `INSERT INTO "${MIGRATIONS_SCHEMA}"."${MIGRATIONS_TABLE}" ("hash", "created_at") VALUES ($1, $2)`,
          [migration.hash, migration.when],
        );
        applied.push(migration.tag);
      }
    });
    return { applied, skipped };
  };

  if (!useLock) return run();
  await driver.query(`SELECT pg_advisory_lock(${MIGRATION_LOCK_CHANNEL})`);
  try {
    return await run();
  } finally {
    await driver.query(`SELECT pg_advisory_unlock(${MIGRATION_LOCK_CHANNEL})`).catch(() => {});
  }
}

function createPostgresRuntime(
  databaseUrl: string,
  options: PostgresRuntimeOptions = {},
): DatabaseRuntime {
  const migrationsDir = options.migrationsDir ?? DEFAULT_MIGRATIONS_DIR;
  const client = postgres(databaseUrl, {
    // Same pool shape as the legacy createDatabase: few concurrent statements on a
    // single-operator control plane, leaving connection slots for sandbox queries.
    max: 10,
    onnotice: () => {},
  });
  const db = drizzlePostgres(client) as unknown as RepositoryDb;
  let connected = false;
  let connectPromise: Promise<void> | undefined;
  let closed = false;
  let migrateTail: Promise<unknown> = Promise.resolve();

  const runtime: DatabaseRuntime = {
    kind: 'postgres-js',
    db,
    async connect(): Promise<void> {
      if (closed) throw new Error('postgres database runtime is closed');
      if (connected) return;
      connectPromise ??= (async () => {
        await client`select 1`;
        connected = true;
      })();
      try {
        await connectPromise;
      } catch (error) {
        connectPromise = undefined;
        throw error;
      }
    },
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      await client.end({ timeout: 5 });
    },
    async migrate(): Promise<MigrationResult> {
      const next = migrateTail.then(async () => {
        if (closed) throw new Error('postgres database runtime is closed');
        const driver: MigrationDriver = {
          async query<T extends Record<string, unknown>>(
            sql: string,
            params: unknown[] = [],
          ): Promise<Array<T>> {
            return (await client.unsafe(sql, params as never[])) as unknown as Array<T>;
          },
          async transaction<T>(fn: (connection: MigrationConnection) => Promise<T>): Promise<T> {
            return (await client.begin(async (tx) => {
              const connection: MigrationConnection = {
                async exec(sql: string): Promise<void> {
                  await tx.unsafe(sql);
                },
                async query<Row extends Record<string, unknown>>(
                  sql: string,
                  params: unknown[] = [],
                ): Promise<Array<Row>> {
                  return (await tx.unsafe(sql, params as never[])) as unknown as Array<Row>;
                },
              };
              return await fn(connection);
            })) as T;
          },
        };
        // Serialize concurrent calls from one process; Postgres advisory lock also protects
        // against a second process sharing the database.
        return await runMigrations(driver, migrationsDir, true);
      });
      migrateTail = next.catch(() => undefined);
      return await next;
    },
  };
  return runtime;
}

export function createPostgresDatabaseRuntime(
  databaseUrl: string,
  options?: PostgresRuntimeOptions,
): DatabaseRuntime {
  return createPostgresRuntime(databaseUrl, options);
}

/**
 * Create the embedded PGlite runtime.
 *
 * `@electric-sql/pglite` is an optional dependency and loaded dynamically so Docker
 * deployments that never touch the embedded database do not need its WASM assets at startup.
 * PGlite is single-connection; its own transaction/query mutex serializes concurrent work so
 * concurrent `db.transaction()` calls queue rather than interleaving on one connection.
 */
export async function createPgliteDatabaseRuntime(
  options: PgliteRuntimeOptions,
): Promise<DatabaseRuntime> {
  const migrationsDir = options.migrationsDir ?? DEFAULT_MIGRATIONS_DIR;
  let pgliteModule: typeof import('@electric-sql/pglite');
  try {
    pgliteModule = await import('@electric-sql/pglite');
  } catch (error) {
    throw new Error(
      'PGlite runtime requires the optional dependency @electric-sql/pglite; install it to use the embedded desktop database',
      { cause: error },
    );
  }
  let drizzleModule: typeof import('drizzle-orm/pglite');
  try {
    drizzleModule = await import('drizzle-orm/pglite');
  } catch (error) {
    throw new Error('PGlite runtime requires drizzle-orm/pglite support', { cause: error });
  }
  const { PGlite } = pgliteModule;
  const { drizzle } = drizzleModule;
  const client = await PGlite.create({ dataDir: options.dataDir });
  const db = drizzle(client) as unknown as RepositoryDb;
  let closed = false;
  let connectPromise: Promise<void> | undefined;
  let migrateTail: Promise<unknown> = Promise.resolve();

  return {
    kind: 'pglite',
    db,
    async connect(): Promise<void> {
      if (closed) throw new Error('pglite database runtime is closed');
      connectPromise ??= (async () => {
        await client.query('SELECT 1');
      })();
      await connectPromise;
    },
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      await client.close();
    },
    async migrate(): Promise<MigrationResult> {
      const next = migrateTail.then(async () => {
        if (closed) throw new Error('pglite database runtime is closed');
        const driver: MigrationDriver = {
          async query<T extends Record<string, unknown>>(
            sql: string,
            params: unknown[] = [],
          ): Promise<Array<T>> {
            const result = await client.query<T>(sql, params);
            return result.rows;
          },
          async transaction<T>(fn: (connection: MigrationConnection) => Promise<T>): Promise<T> {
            return await client.transaction(async (tx) => {
              const connection: MigrationConnection = {
                async exec(sql: string): Promise<void> {
                  await tx.exec(sql);
                },
                async query<Row extends Record<string, unknown>>(
                  sql: string,
                  params: unknown[] = [],
                ): Promise<Array<Row>> {
                  const result = await tx.query<Row>(sql, params);
                  return result.rows;
                },
              };
              return await fn(connection);
            });
          },
        };
        return await runMigrations(driver, migrationsDir);
      });
      migrateTail = next.catch(() => undefined);
      return await next;
    },
  };
}

/**
 * Convenience factory for a `DatabaseRuntime` selected by string URL.
 *
 * `pglite:<dataDir>` (or a plain filesystem path) selects PGlite; a `postgres://` /
 * `postgresql://` URL selects postgres-js. Kept purely additive so existing callers of
 * `createDatabase` keep their synchronous signature.
 */
export async function createDatabaseRuntime(
  target: string,
  options: { migrationsDir?: string } = {},
): Promise<DatabaseRuntime> {
  if (target.startsWith('postgres://') || target.startsWith('postgresql://')) {
    return createPostgresDatabaseRuntime(target, options);
  }
  const dataDir = target.startsWith('pglite:') ? target.slice('pglite:'.length) : target;
  if (dataDir === '') {
    throw new Error('pglite database runtime requires a dataDir (pglite:<path>)');
  }
  return await createPgliteDatabaseRuntime({ dataDir, ...options });
}
