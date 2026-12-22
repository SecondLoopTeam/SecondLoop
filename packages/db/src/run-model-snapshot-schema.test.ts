import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';
import { describe, expect, it } from 'vitest';
import { runs } from './schema.js';
import { testDatabaseUrl } from './test-support.js';

/**
 * Issue #64 (Ticket 3) migration 0024: the nullable `runs.model_snapshot` jsonb column and its
 * journal registration, plus a fresh-database migration check (never touches the shared schema).
 */

const migrationSql = readFileSync(
  new URL('../migrations/0024_run_model_snapshot.sql', import.meta.url),
  'utf8',
);

describe('run model snapshot schema (Issue #64)', () => {
  it('adds a nullable runs.model_snapshot jsonb column', () => {
    expect(runs.modelSnapshot.name).toBe('model_snapshot');
    expect(migrationSql).toContain(
      'ALTER TABLE "runs" ADD COLUMN IF NOT EXISTS "model_snapshot" jsonb;',
    );
  });

  it('registers 0024 in the drizzle journal with when strictly after 0023', () => {
    const journal = JSON.parse(
      readFileSync(new URL('../migrations/meta/_journal.json', import.meta.url), 'utf8'),
    ) as { entries: Array<{ idx: number; tag: string; when: number }> };
    const entry = journal.entries.find((candidate) => candidate.tag === '0024_run_model_snapshot');
    const prev = journal.entries.find((candidate) => candidate.tag === '0023_skill_evolution_attempts_ack');
    expect(entry).toMatchObject({ idx: 24, tag: '0024_run_model_snapshot' });
    expect(entry!.when).toBeGreaterThan(prev!.when);
    expect(journal.entries.map((candidate) => candidate.idx)).toEqual(
      journal.entries.map((_, index) => index),
    );
  });

  it('migrates a brand-new database through 0022 with runs.model_snapshot present', async () => {
    const adminUrl = new URL(testDatabaseUrl());
    const dbName = `secondloop_run_snapshot_${Date.now().toString(36)}_${Math.random()
      .toString(36)
      .slice(2, 8)}`;
    const admin = postgres(adminUrl.toString(), { max: 1 });
    const target = new URL(adminUrl.toString());
    target.pathname = `/${dbName}`;
    const sql = postgres(target.toString(), { max: 1 });
    let created = false;
    try {
      await admin.unsafe(`CREATE DATABASE "${dbName}"`);
      created = true;
      await migrate(drizzle(sql), {
        migrationsFolder: fileURLToPath(new URL('../migrations', import.meta.url)),
      });
      const columns = await sql<{ column_name: string; is_nullable: string; data_type: string }[]>`
        select column_name, is_nullable, data_type
        from information_schema.columns
        where table_schema = 'public' and table_name = 'runs' and column_name = 'model_snapshot'
      `;
      expect(columns).toEqual([
        { column_name: 'model_snapshot', is_nullable: 'YES', data_type: 'jsonb' },
      ]);
    } finally {
      await sql.end({ timeout: 5 });
      if (created) await admin.unsafe(`DROP DATABASE IF EXISTS "${dbName}"`);
      await admin.end({ timeout: 5 });
    }
  }, 60_000);
});
