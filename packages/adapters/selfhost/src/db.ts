import type { RepositoryDb } from '@secondloop/db';
import {
  createPostgresDatabaseRuntime,
  type DatabaseRuntime,
} from './db-runtime.js';

/**
 * One Postgres connection per control-plane process.
 *
 * `postgres.js` is used (not a pool-per-request driver) because the self-hosted control
 * plane is a single long-lived Node process: the pool lives as long as the process, and
 * every adapter shares it rather than opening its own connections.
 *
 * The concrete runtime contract (including embedded PGlite and programmatic migrations) lives
 * in `db-runtime.ts`; `createDatabase` keeps its original synchronous shape and behaviour.
 */

export type SelfhostDatabase = DatabaseRuntime;
export type { DatabaseRuntime } from './db-runtime.js';

export function createDatabase(databaseUrl: string): SelfhostDatabase {
  return createPostgresDatabaseRuntime(databaseUrl);
}

export {
  createDatabaseRuntime,
  createPgliteDatabaseRuntime,
  createPostgresDatabaseRuntime,
  DEFAULT_MIGRATIONS_DIR,
  loadMigrationFiles,
  type DatabaseRuntimeKind,
  type DatabaseRuntimeOptions,
  type DatabaseRuntimeTarget,
  type MigrationFile,
  type MigrationResult,
  type PgliteRuntimeOptions,
  type PostgresRuntimeOptions,
} from './db-runtime.js';
