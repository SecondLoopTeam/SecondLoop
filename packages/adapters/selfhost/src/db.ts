import type { DatabaseRuntime } from './db-runtime.js';

/**
 * The self-hosted control plane uses the embedded PGlite runtime exclusively; see
 * `db-runtime.ts` for the runtime contract, programmatic migrations and URL validation.
 */
export type SelfhostDatabase = DatabaseRuntime;
export type { DatabaseRuntime } from './db-runtime.js';

export {
  createDatabaseRuntime,
  createPgliteDatabaseRuntime,
  DEFAULT_MIGRATIONS_DIR,
  loadMigrationFiles,
  type DatabaseRuntimeKind,
  type DatabaseRuntimeOptions,
  type DatabaseRuntimeTarget,
  type MigrationFile,
  type MigrationResult,
  type PgliteRuntimeOptions,
} from './db-runtime.js';
