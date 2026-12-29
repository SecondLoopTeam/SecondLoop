#!/usr/bin/env node
/**
 * Apply `packages/db/migrations` to an embedded PGlite data directory.
 *
 * Usage:
 *   node scripts/pglite-migrate.mjs [--data-dir <dir>] [--migrations-dir <dir>]
 *   node scripts/pglite-migrate.mjs <dataDir> [migrationsDir]
 *
 * `--data-dir` defaults to the `pglite:` directory in `SECONDLOOP_DATABASE_URL` when set,
 * otherwise `.secondloop/db` under the current working directory. The runner uses the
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

function resolveDataDir(explicit) {
  if (explicit !== undefined) return explicit;
  const env = process.env.SECONDLOOP_DATABASE_URL;
  if (env !== undefined && env.trim() !== '') {
    if (/^postgres(?:ql)?:\/\//u.test(env)) {
      throw new Error(
        'postgres:// and postgresql:// URLs are no longer supported; the migrate script only supports embedded PGlite',
      );
    }
    if (env.startsWith('pglite:')) {
      const dir = env.slice('pglite:'.length);
      if (dir.trim() === '') throw new Error('pglite: database URL requires a data directory');
      return dir;
    }
    return env;
  }
  return resolve(process.cwd(), '.secondloop/db');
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

if (dataDir !== 'memory://') mkdirSync(dataDir, { recursive: true });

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
