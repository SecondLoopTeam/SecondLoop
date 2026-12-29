import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { drizzle as drizzlePostgres } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import type { RepositoryDb } from '@secondloop/db';

/**
 * Database runtimes for the self-hosted control plane.
 *
 * The embedded PGlite runtime is the default and needs no database server or container;
 * `postgres-js` remains supported for existing deployments. Both implementations expose the
 * same `DatabaseRuntime` seam and the same programmatic SQL migrator, backed by Drizzle's own
 * `drizzle.__drizzle_migrations` ledger.
 */

const HERE = dirname(fileURLToPath(import.meta.url));

/**
 * Locate `packages/db/migrations` from both supported module layouts: the source checkout
 * (`packages/adapters/selfhost/src/db-runtime.ts`) and the bundled server
 * (`apps/selfhost-server/dist/server.js`).
 */
function resolveDefaultMigrationsDir(): string {
  const candidates = [
    resolve(HERE, '../../../db/migrations'),
    resolve(HERE, '../../../packages/db/migrations'),
    resolve(HERE, '../../packages/db/migrations'),
  ];
  return (
    candidates.find((candidate) => existsSync(join(candidate, 'meta', '_journal.json'))) ??
    candidates[0]!
  );
}

export const DEFAULT_MIGRATIONS_DIR = resolveDefaultMigrationsDir();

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

export interface DatabaseRuntimeOptions {
  /** Override the migration directory for string targets that do not carry their own. */
  migrationsDir?: string;
}

export type DatabaseRuntimeTarget =
  | string
  | { kind: 'pglite'; dataDir: string; migrationsDir?: string }
  | { kind: 'postgres-js'; url: string; migrationsDir?: string };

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
 * Every migration is validated and applied inside one transaction. On pooled Postgres the
 * advisory lock uses the transaction-scoped `pg_advisory_xact_lock` on that same transaction,
 * so lock acquisition, ledger validation and migration execution are guaranteed to share one
 * backend session (a session-level lock through a pool could unlock on a different
 * connection). No migration in the journal uses a statement that cannot run inside a
 * transaction (verified: no `CREATE INDEX CONCURRENTLY`, `VACUUM`, `CREATE DATABASE`, etc.).
 */
async function runMigrations(
  driver: MigrationDriver,
  migrationsDir: string,
  useTransactionAdvisoryLock: boolean,
): Promise<MigrationResult> {
  const migrations = await loadMigrationFiles(migrationsDir);

  return await driver.transaction(async (tx) => {
    if (useTransactionAdvisoryLock) {
      await tx.query(`SELECT pg_advisory_xact_lock(${MIGRATION_LOCK_CHANNEL})`);
    }
    await tx.query(CREATE_SCHEMA_SQL);
    await tx.query(CREATE_TABLE_SQL);
    const rows = await tx.query<{ created_at: string | number | bigint | null }>(
      `SELECT created_at FROM "${MIGRATIONS_SCHEMA}"."${MIGRATIONS_TABLE}" ORDER BY created_at DESC LIMIT 1`,
    );
    const lastCreatedAt = rows[0]?.created_at == null ? -1 : Number(rows[0].created_at);
    const pending = migrations.filter((migration) => lastCreatedAt < migration.when);
    const skipped = migrations.length - pending.length;
    const applied: string[] = [];
    if (pending.length === 0) return { applied, skipped };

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
    return { applied, skipped };
  });
}

/**
 * Validate PostgreSQL URLs without ever echoing the raw URL or attaching a parser error as
 * `cause`: Node's URL TypeError carries `.input` (and potentially the userinfo password), and
 * startup/shutdown logging serialises causes. Only safe, fixed diagnostics leave this function.
 */
function parsePostgresUrl(raw: string): URL {
  if (typeof raw !== 'string' || !/^postgres(?:ql)?:\/\//u.test(raw)) {
    throw new Error('postgres-js runtime requires a postgres:// or postgresql:// url');
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error('invalid postgres database url (malformed format or invalid port)');
  }
  if (parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:') {
    throw new Error('unsupported database target protocol (expected postgres:// or postgresql://)');
  }
  return parsed;
}

/** Extract only an RFC-3986 scheme label; never include userinfo/path/query in diagnostics. */
function safeSchemeLabel(raw: string): string | undefined {
  const match = /^([a-zA-Z][a-zA-Z0-9+.-]*):/u.exec(raw);
  return match?.[1]?.toLowerCase();
}

function createPostgresRuntime(
  databaseUrl: string,
  options: PostgresRuntimeOptions = {},
): DatabaseRuntime {
  parsePostgresUrl(databaseUrl);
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
        // Serialize concurrent calls from one process; `pg_advisory_xact_lock` also protects
        // against another process sharing the database, scoped to the single transaction
        // above so the lock and migration statements run on the same reserved connection.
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

// Minimal structural boundaries for the PGlite packages so the bundled server can keep them
// external without pulling their WASM assets into the bundle.
interface PgliteQueryResult<Row extends Record<string, unknown> = Record<string, unknown>> {
  rows: Row[];
}

interface PgliteTransaction {
  exec(sql: string): Promise<unknown>;
  query<Row extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    params?: unknown[],
  ): Promise<PgliteQueryResult<Row>>;
}

interface PgliteClient {
  query<Row extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    params?: unknown[],
    options?: unknown,
  ): Promise<PgliteQueryResult<Row>>;
  exec(sql: string): Promise<unknown>;
  transaction<T>(fn: (tx: PgliteTransaction) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

interface PgliteModule {
  PGlite: { create(options: { dataDir: string }): Promise<unknown> };
}

interface DrizzlePgliteModule {
  drizzle(client: unknown): unknown;
}

/**
 * Create the embedded PGlite runtime.
 *
 * `@electric-sql/pglite` is loaded through a literal dynamic import so the bundled server
 * resolves it at runtime from its external dependency.
 *
 * PGlite's `close()` synchronously shuts the WASM instance down, which can turn an in-flight
 * operation into an `unreachable` trap. We therefore wrap the client passed to Drizzle:
 * every top-level query/transaction is reference-counted, `close()` first marks the runtime
 * closing (new requests reject immediately) and waits for all accepted operations to settle,
 * and only then calls PGlite's own close.
 */
export async function createPgliteDatabaseRuntime(
  options: PgliteRuntimeOptions,
): Promise<DatabaseRuntime> {
  if (options.dataDir.trim() === '') {
    throw new Error('PGlite runtime requires a non-empty dataDir');
  }
  const migrationsDir = options.migrationsDir ?? DEFAULT_MIGRATIONS_DIR;
  let pgliteModule: PgliteModule;
  try {
    pgliteModule = (await import('@electric-sql/pglite')) as PgliteModule;
  } catch (error) {
    throw new Error(
      'PGlite runtime requires @electric-sql/pglite; install it to use the embedded database',
      { cause: error },
    );
  }
  let drizzleModule: DrizzlePgliteModule;
  try {
    drizzleModule = (await import('drizzle-orm/pglite')) as DrizzlePgliteModule;
  } catch (error) {
    throw new Error('PGlite runtime requires drizzle-orm/pglite support', { cause: error });
  }

  const rawClient = (await pgliteModule.PGlite.create({ dataDir: options.dataDir })) as PgliteClient;

  let isClosing = false;
  let inFlight = 0;
  const drainWaiters: Array<() => void> = [];

  const beginOperation = (): (() => void) => {
    if (isClosing) throw new Error('pglite database runtime is closed');
    inFlight += 1;
    let settled = false;
    return () => {
      if (settled) return;
      settled = true;
      inFlight -= 1;
      if (inFlight === 0) {
        for (const resolveDrain of drainWaiters.splice(0)) resolveDrain();
      }
    };
  };

  const runTracked = async <T>(operation: () => Promise<T> | T): Promise<T> => {
    const end = beginOperation();
    try {
      return await operation();
    } finally {
      end();
    }
  };

  const waitForDrain = (): Promise<void> => {
    if (inFlight === 0) return Promise.resolve();
    return new Promise((resolveDrain) => {
      drainWaiters.push(resolveDrain);
    });
  };

  const trackedClient = new Proxy(rawClient, {
    get(target, property) {
      if (property === 'query') {
        return (...args: unknown[]) =>
          runTracked(() =>
            (target.query as (...queryArgs: unknown[]) => Promise<unknown>).apply(
              target,
              args,
            ),
          );
      }
      if (property === 'exec') {
        return (...args: unknown[]) =>
          runTracked(() =>
            (target.exec as (...execArgs: unknown[]) => Promise<unknown>).apply(target, args),
          );
      }
      if (property === 'transaction') {
        return (...args: unknown[]) =>
          runTracked(() =>
            (target.transaction as (...txArgs: unknown[]) => Promise<unknown>).apply(
              target,
              args,
            ),
          );
      }
      const value = Reflect.get(target, property, target) as unknown;
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }) as unknown as PgliteClient;

  const db = drizzleModule.drizzle(trackedClient) as RepositoryDb;
  let connectPromise: Promise<void> | undefined;
  let migrateTail: Promise<unknown> = Promise.resolve();
  let closePromise: Promise<void> | undefined;

  return {
    kind: 'pglite',
    db,
    async connect(): Promise<void> {
      if (isClosing) throw new Error('pglite database runtime is closed');
      if (connectPromise !== undefined) {
        await connectPromise;
        return;
      }
      connectPromise = runTracked(async () => {
        await rawClient.query('SELECT 1');
      });
      try {
        await connectPromise;
      } catch (error) {
        connectPromise = undefined;
        throw error;
      }
    },
    async close(): Promise<void> {
      if (closePromise !== undefined) return await closePromise;
      isClosing = true;
      closePromise = (async () => {
        await waitForDrain();
        await rawClient.close();
      })();
      return await closePromise;
    },
    migrate(): Promise<MigrationResult> {
      return runTracked(async () => {
        const previous = migrateTail;
        const current = (async () => {
          await previous.catch(() => undefined);
          const driver: MigrationDriver = {
            async transaction<T>(fn: (connection: MigrationConnection) => Promise<T>): Promise<T> {
              return await rawClient.transaction(async (tx) => {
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
          return await runMigrations(driver, migrationsDir, false);
        })();
        migrateTail = current.catch(() => undefined);
        return await current;
      });
    },
  };
}

/**
 * Convenience factory for a `DatabaseRuntime` selected by string URL or an explicit runtime
 * descriptor. `pglite:<dataDir>` (or a plain filesystem path) selects PGlite; a `postgres://`
 * / `postgresql://` URL selects postgres-js. Unknown URL schemes fail closed instead of being
 * misinterpreted as a PGlite directory name. The string form stays additive so existing
 * callers of `createDatabase` keep their synchronous signature.
 *
 * URL validation errors deliberately carry no raw URL, no userinfo and no parser cause so a
 * startup runner logging the error cannot leak database passwords.
 */
export async function createDatabaseRuntime(
  target: DatabaseRuntimeTarget,
  options: DatabaseRuntimeOptions = {},
): Promise<DatabaseRuntime> {
  if (typeof target === 'object' && target !== null) {
    if (target.kind === 'postgres-js') {
      parsePostgresUrl(target.url);
      const migrationsDir = target.migrationsDir ?? options.migrationsDir;
      return createPostgresDatabaseRuntime(
        target.url,
        migrationsDir === undefined ? {} : { migrationsDir },
      );
    }
    if (target.kind === 'pglite') {
      if (typeof target.dataDir !== 'string' || target.dataDir.trim() === '') {
        throw new Error('pglite runtime descriptor requires a non-empty dataDir');
      }
      const migrationsDir = target.migrationsDir ?? options.migrationsDir;
      return await createPgliteDatabaseRuntime({
        dataDir: target.dataDir,
        ...(migrationsDir === undefined ? {} : { migrationsDir }),
      });
    }
    const unknownKind = (target as { kind?: unknown }).kind;
    throw new Error(`unsupported database runtime kind: ${JSON.stringify(unknownKind)}`);
  }

  if (typeof target !== 'string' || target.trim() === '') {
    throw new Error('database target must be a non-empty string or runtime descriptor');
  }

  if (target.startsWith('postgres://') || target.startsWith('postgresql://')) {
    parsePostgresUrl(target);
    return createPostgresDatabaseRuntime(target, options);
  }

  if (target.startsWith('pglite:')) {
    const dataDir = target.slice('pglite:'.length);
    if (dataDir.trim() === '' || dataDir.startsWith('//')) {
      throw new Error('pglite database runtime requires a dataDir (pglite:<path>)');
    }
    return await createPgliteDatabaseRuntime({
      dataDir,
      ...(options.migrationsDir === undefined ? {} : { migrationsDir: options.migrationsDir }),
    });
  }

  // Reject explicit URL/scheme forms (`mysql://`, `http://`, `file:`, ...) instead of
  // treating them as path strings. Windows drive-letter paths (`C:\...`, `C:/...`) remain
  // valid plain filesystem targets.
  const looksLikeWindowsDrivePath = /^[a-zA-Z]:[\\/]/u.test(target);
  const hasUrlScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//u.test(target);
  const hasOpaqueScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:/u.test(target);
  if (hasUrlScheme || (hasOpaqueScheme && !looksLikeWindowsDrivePath)) {
    const scheme = safeSchemeLabel(target);
    throw new Error(
      scheme === undefined
        ? 'unsupported database target protocol'
        : `unsupported database target protocol: ${scheme}`,
    );
  }

  return await createPgliteDatabaseRuntime({
    dataDir: target,
    ...(options.migrationsDir === undefined ? {} : { migrationsDir: options.migrationsDir }),
  });
}
