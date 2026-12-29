import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { runs } from './schema.js';
import { createTestDatabase } from './test-support.js';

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
    const testDb = await createTestDatabase();
    const { sql } = testDb;
    try {
      const columns = await sql<{ column_name: string; is_nullable: string; data_type: string }[]>`
        select column_name, is_nullable, data_type
        from information_schema.columns
        where table_schema = 'public' and table_name = 'runs' and column_name = 'model_snapshot'
      `;
      expect(columns).toEqual([
        { column_name: 'model_snapshot', is_nullable: 'YES', data_type: 'jsonb' },
      ]);
    } finally {
      await testDb.close();
    }
  }, 60_000);
});
