import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDatabase, type TestDatabase } from './support/db.js';

/**
 * The 0013 run-lifecycle migration must actually apply against a real database.
 *
 * `run-lifecycle-schema.test.ts` pins the SQL text and journal registration; this suite is the
 * dynamic half: it bootstraps the shared test database through the migration harness (which
 * lists 0013) and inspects the resulting catalog, so a migration that parses statically but
 * fails to execute cannot slip through.
 */

let database: TestDatabase;

beforeAll(async () => {
  database = await createTestDatabase();
});

afterAll(async () => {
  await database.close();
});

async function tableExists(table: string): Promise<boolean> {
  const rows = await database.sql`
    select 1 from information_schema.tables
    where table_schema = 'public' and table_name = ${table}
  `;
  return rows.length > 0;
}

async function columnNames(table: string): Promise<string[]> {
  const rows = await database.sql`
    select column_name from information_schema.columns
    where table_schema = 'public' and table_name = ${table}
  `;
  return rows.map((row) => row['column_name'] as string);
}

describe('0013_run_lifecycle on a real database', () => {
  it('creates run_retention_settings with the agreed columns', async () => {
    expect(await tableExists('run_retention_settings')).toBe(true);
    expect(await columnNames('run_retention_settings')).toEqual(
      expect.arrayContaining([
        'workspace_id',
        'graph_id',
        'keep_last_n',
        'keep_days',
        'permanent',
        'workdir_success_ttl_hours',
        'workdir_fail_ttl_hours',
        'updated_at',
      ]),
    );
  });

  it('adds runs.favorite / runs.locked_at and sandbox_results.logs', async () => {
    expect(await columnNames('runs')).toEqual(expect.arrayContaining(['favorite', 'locked_at']));
    expect(await columnNames('sandbox_results')).toEqual(expect.arrayContaining(['logs']));
  });

  it('supports the single-statement ON CONFLICT upsert the retention writer relies on', async () => {
    const workspaceId = `ws-schema-${Date.now()}`;
    await database.sql`
      insert into run_retention_settings (workspace_id, graph_id, keep_last_n)
      values (${workspaceId}, '', 5)
      on conflict (workspace_id, graph_id) do update set keep_last_n = excluded.keep_last_n
    `;
    await database.sql`
      insert into run_retention_settings (workspace_id, graph_id, keep_last_n)
      values (${workspaceId}, '', 9)
      on conflict (workspace_id, graph_id) do update set keep_last_n = excluded.keep_last_n
    `;
    const rows = await database.sql`
      select keep_last_n, permanent, workdir_success_ttl_hours, workdir_fail_ttl_hours
      from run_retention_settings where workspace_id = ${workspaceId} and graph_id = ''
    `;
    try {
      expect(rows.length).toBe(1);
      expect(Number(rows[0]!['keep_last_n'])).toBe(9);
      expect(rows[0]!['permanent']).toBe(false);
      expect(Number(rows[0]!['workdir_success_ttl_hours'])).toBe(24);
      expect(Number(rows[0]!['workdir_fail_ttl_hours'])).toBe(168);
    } finally {
      await database.sql`delete from run_retention_settings where workspace_id = ${workspaceId}`;
    }
  });
});
