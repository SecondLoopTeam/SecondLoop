#!/usr/bin/env node
/**
 * Apply `packages/db/migrations` to an embedded PGlite data directory.
 *
 * Usage:
 *   node scripts/pglite-migrate.mjs [--data-dir <dir>] [--migrations-dir <dir>]
 *   node scripts/pglite-migrate.mjs <dataDir> [migrationsDir]
 *
 * `--data-dir` defaults to the `pglite:` directory in `SECONDLOOP_DATABASE_URL` when set,
 * otherwise `.secondloop/dev/pglite` under the repository root. The runner uses the
 * same `drizzle.__drizzle_migrations` ledger as the control-plane boot migrator, so it is
 * idempotent and safe to run against an already-migrated database.
 */
import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';

const HERE = dirname(fileURLToPath(import.meta.url));
const DEFAULT_MIGRATIONS_DIR = resolve(HERE, '../migrations');
const DEFAULT_DATA_DIR = resolve(HERE, '../../..', '.secondloop/dev/pglite');
const MIGRATIONS_SCHEMA = 'drizzle';
const MIGRATIONS_TABLE = '__drizzle_migrations';

function parseArgs(argv) {
  const positional = [];
  let dataDir;
  let migrationsDir;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--') continue;
    if (arg === '--data-dir') {
      dataDir = argv[++i];
      if (!dataDir) throw new Error('--data-dir requires a value');
    } else if (arg === '--migrations-dir') {
      migrationsDir = argv[++i];
      if (!migrationsDir) throw new Error('--migrations-dir requires a value');
    } else if (arg.startsWith('--')) {
      throw new Error(`unknown option: ${arg}`);
    } else {
      positional.push(arg);
    }
  }
  if (positional.length > 2) throw new Error('expected at most <dataDir> [migrationsDir]');
  dataDir ??= positional[0];
  migrationsDir ??= positional[1];
  return { dataDir, migrationsDir };
}

/**
 * Fail-closed database target validation mirroring `createDatabaseRuntime` in
 * `db-runtime.ts`: only embedded PGlite paths / `pglite:<dir>` / `memory://` are accepted.
 * Errors carry at most a scheme label, never the raw target, userinfo or password.
 */
function protocolError(raw) {
  const lower = raw.toLowerCase();
  if (lower.startsWith('postgres://') || lower.startsWith('postgresql://')) {
    return 'postgres:// and postgresql:// URLs are no longer supported; the migrate script only supports embedded PGlite';
  }
  if (lower.startsWith('pglite://')) {
    return 'pglite:// URLs are not supported; use pglite:<dataDir>';
  }
  if (lower.startsWith('memory://')) return undefined;
  const looksLikeWindowsDrivePath = /^[a-zA-Z]:[\\/]/u.test(raw);
  const hasUrlScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//u.test(raw);
  const hasOpaqueScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:/u.test(raw);
  if (hasUrlScheme || (hasOpaqueScheme && !looksLikeWindowsDrivePath)) {
    const scheme = /^([a-zA-Z][a-zA-Z0-9+.-]*):/u.exec(raw)?.[1]?.toLowerCase();
    return scheme === undefined
      ? 'unsupported database target protocol'
      : `unsupported database target protocol: ${scheme}`;
  }
  return undefined;
}

function resolveDataDir(explicit) {
  if (explicit !== undefined) {
    const invalid = protocolError(explicit);
    if (invalid !== undefined) throw new Error(invalid);
    return explicit;
  }
  const env = process.env.SECONDLOOP_DATABASE_URL;
  if (env !== undefined && env.trim() !== '') {
    const target = env.trim();
    const lower = target.toLowerCase();
    if (lower.startsWith('pglite://')) {
      throw new Error('pglite:// URLs are not supported; use pglite:<dataDir>');
    }
    if (lower.startsWith('pglite:')) {
      const dir = target.slice('pglite:'.length);
      if (dir.trim() === '') throw new Error('pglite: database URL requires a data directory');
      const invalid = protocolError(dir);
      if (invalid !== undefined) throw new Error(invalid);
      return dir;
    }
    const invalid = protocolError(target);
    if (invalid !== undefined) throw new Error(invalid);
    return target;
  }
  return DEFAULT_DATA_DIR;
}

function splitStatements(raw) {
  return raw
    .split('--> statement-breakpoint')
    .map((statement) => statement.trim())
    .filter((statement) => statement !== '');
}

async function loadMigrations(migrationsDir) {
  const journalPath = join(migrationsDir, 'meta', '_journal.json');
  const journal = JSON.parse(await readFile(journalPath, 'utf8'));
  if (!Array.isArray(journal.entries)) {
    throw new Error(`migration journal has no entries array: ${journalPath}`);
  }
  const migrations = [];
  for (const entry of journal.entries) {
    const fileName = `${entry.tag}.sql`;
    const sql = await readFile(join(migrationsDir, fileName), 'utf8');
    migrations.push({
      tag: entry.tag,
      when: entry.when,
      hash: createHash('sha256').update(sql).digest('hex'),
      statements: splitStatements(sql),
    });
  }
  return migrations;
}

const parsed = parseArgs(process.argv.slice(2));
const dataDir = resolveDataDir(parsed.dataDir);
const migrationsDir = parsed.migrationsDir === undefined
  ? DEFAULT_MIGRATIONS_DIR
  : resolve(parsed.migrationsDir);

if (!dataDir.toLowerCase().startsWith('memory://')) mkdirSync(dataDir, { recursive: true });

const migrations = await loadMigrations(migrationsDir);
const client = await PGlite.create({ dataDir });
try {
  const applied = await client.transaction(async (tx) => {
    await tx.query(`CREATE SCHEMA IF NOT EXISTS "${MIGRATIONS_SCHEMA}"`);
    await tx.query(`CREATE TABLE IF NOT EXISTS "${MIGRATIONS_SCHEMA}"."${MIGRATIONS_TABLE}" (
      id SERIAL PRIMARY KEY,
      hash text NOT NULL,
      created_at bigint
    )`);
    const result = await tx.query(
      `SELECT created_at FROM "${MIGRATIONS_SCHEMA}"."${MIGRATIONS_TABLE}" ORDER BY created_at DESC LIMIT 1`,
    );
    const lastCreatedAt = result.rows[0]?.created_at == null
      ? -1
      : Number(result.rows[0].created_at);
    const pending = migrations.filter((migration) => lastCreatedAt < migration.when);
    const tags = [];
    for (const migration of pending) {
      for (const statement of migration.statements) await tx.exec(statement);
      await tx.query(
        `INSERT INTO "${MIGRATIONS_SCHEMA}"."${MIGRATIONS_TABLE}" ("hash", "created_at") VALUES ($1, $2)`,
        [migration.hash, migration.when],
      );
      tags.push(migration.tag);
    }
    return tags;
  });
  console.log(
    applied.length === 0
      ? `[pglite-migrate] no pending migrations in ${migrationsDir}`
      : `[pglite-migrate] applied ${applied.length} migration(s): ${applied.join(', ')}`,
  );
} finally {
  await client.close();
}
