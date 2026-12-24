import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';
import { describe, expect, it } from 'vitest';
import { stepEditEvents, stepEditTasks } from './schema.js';
import { testDatabaseUrl } from './test-support.js';

/**
 * Issue #82 WP0 migration 0025: `step_edit_tasks` + `step_edit_events`, the single-active-task
 * partial unique index, journal registration, and a genuine fresh-database migration.
 *
 * The static half pins the drizzle columns to their SQL names (a drift otherwise only fails when
 * a query runs). The dynamic half proves the partial unique index really enforces "one active
 * task per (graph, node)" and lets a fresh task be created once the previous one settles.
 */

const migrationSql = [
  readFileSync(new URL('../migrations/0025_step_edit_tasks.sql', import.meta.url), 'utf8'),
  readFileSync(new URL('../migrations/0026_step_edit_linkage.sql', import.meta.url), 'utf8'),
  readFileSync(new URL('../migrations/0029_interaction_cards_and_failure_diagnosis.sql', import.meta.url), 'utf8'),
].join('\n');

function columnNames(table: Record<string | symbol, unknown>): string[] {
  return Object.entries(table)
    .filter(([key, value]) => typeof key === 'string' && value !== null && typeof value === 'object')
    .map(([, value]) => (value as { name?: unknown }).name)
    .filter((name): name is string => typeof name === 'string');
}

describe('step edit schema (Issue #82)', () => {
  it('defines step_edit_tasks with the agreed columns', () => {
    const names = columnNames(stepEditTasks as unknown as Record<string | symbol, unknown>);
    expect(names).toEqual(
      expect.arrayContaining([
        'id',
        'workspace_id',
        'graph_id',
        'node_id',
        'status',
        'round',
        'base_revision',
        'instruction',
        'sync_downstream',
        'auto_apply',
        'last_valid_draft',
        'last_valid_scripts_patches',
        'prev_draft_summary',
        'error_code',
        'trigger_kind',
        'source_run_id',
        'source_attempt',
        'diagnosis_plan',
        'created_at',
        'updated_at',
        'expires_at',
      ]),
    );
    for (const name of names) {
      expect(migrationSql).toContain(`"${name}"`);
    }
  });

  it('defines step_edit_events with a (task_id, seq) primary key', () => {
    const names = columnNames(stepEditEvents as unknown as Record<string | symbol, unknown>);
    expect(names).toEqual(expect.arrayContaining(['task_id', 'seq', 'ts', 'kind', 'phase', 'payload']));
    expect(migrationSql).toContain('CONSTRAINT "step_edit_events_task_id_seq_pk" PRIMARY KEY("task_id","seq")');
  });

  it('creates a partial unique index over the live statuses only', () => {
    expect(migrationSql).toContain(
      '"step_edit_tasks_active_node_idx" ON "step_edit_tasks" USING btree ("graph_id","node_id") WHERE "status" IN (\'queued\',\'running\',\'paused_repair\',\'stopping\',\'ready\')',
    );
  });

  it('Issue #95: adds the failure-diagnosis columns and rebuilds the active index with awaiting_input', () => {
    expect(migrationSql).toContain('ADD COLUMN IF NOT EXISTS "trigger_kind" text DEFAULT \'manual\' NOT NULL');
    expect(migrationSql).toContain('ADD COLUMN IF NOT EXISTS "source_run_id" text');
    expect(migrationSql).toContain('ADD COLUMN IF NOT EXISTS "source_attempt" integer');
    expect(migrationSql).toContain('ADD COLUMN IF NOT EXISTS "diagnosis_plan" jsonb');
    expect(migrationSql).toContain(
      '"step_edit_tasks_active_node_idx" ON "step_edit_tasks" USING btree ("graph_id","node_id") WHERE "status" IN (\'queued\',\'running\',\'paused_repair\',\'stopping\',\'ready\',\'awaiting_input\')',
    );
  });

  it('registers 0025 and 0026 in the drizzle journal with strictly increasing when', () => {
    const journal = JSON.parse(
      readFileSync(new URL('../migrations/meta/_journal.json', import.meta.url), 'utf8'),
    ) as { entries: Array<{ idx: number; tag: string; when: number }> };
    const entry = journal.entries.find((candidate) => candidate.tag === '0025_step_edit_tasks');
    const prev = journal.entries.find((candidate) => candidate.tag === '0024_run_model_snapshot');
    const linkage = journal.entries.find((candidate) => candidate.tag === '0026_step_edit_linkage');
    expect(entry).toMatchObject({ idx: 25, tag: '0025_step_edit_tasks' });
    expect(entry!.when).toBeGreaterThan(prev!.when);
    expect(linkage).toMatchObject({ idx: 26, tag: '0026_step_edit_linkage' });
    expect(linkage!.when).toBeGreaterThan(entry!.when);
    expect(journal.entries.map((candidate) => candidate.idx)).toEqual(
      journal.entries.map((_, index) => index),
    );
  });

  it('adds the Issue #83 linkage columns with safe defaults', () => {
    expect(migrationSql).toContain('"sync_downstream" boolean DEFAULT false NOT NULL');
    expect(migrationSql).toContain('"auto_apply" boolean DEFAULT false NOT NULL');
    expect(migrationSql).toContain('"last_valid_scripts_patches" jsonb');
  });

  it('migrates a brand-new database through 0025 and enforces the single-active-task index', async () => {
    const adminUrl = new URL(testDatabaseUrl());
    const dbName = `secondloop_step_edit_${Date.now().toString(36)}_${Math.random()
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

      const insert = (id: string, status: string, node: string) => sql`
        insert into step_edit_tasks
          (id, workspace_id, graph_id, node_id, status, base_revision, instruction, created_at, updated_at)
        values (${id}, 'ws-1', 'graph-1', ${node}, ${status}, 1, '改一下这一步', 1, 1)
      `;

      await insert('t1', 'running', 'node-1');
      // A second live task for the same (graph, node) violates the partial unique index.
      await expect(insert('t2', 'ready', 'node-1')).rejects.toMatchObject({ code: '23505' });

      // Once the first task settles (applied is outside the indexed statuses) a new one is allowed.
      await sql`update step_edit_tasks set status = 'applied' where id = 't1'`;
      await insert('t3', 'queued', 'node-1');
      const rows = await sql<{ n: number }[]>`
        select count(*)::int as n from step_edit_tasks where node_id = 'node-1'
      `;
      expect(rows[0]!.n).toBe(2);

      // P2-6: the 0026 linkage columns actually exist in a fresh database with safe defaults.
      const linkage = await sql<
        { sync_downstream: boolean; auto_apply: boolean; last_valid_scripts_patches: unknown }[]
      >`
        select sync_downstream, auto_apply, last_valid_scripts_patches
        from step_edit_tasks where id = 't3'
      `;
      expect(linkage[0]).toEqual({
        sync_downstream: false,
        auto_apply: false,
        last_valid_scripts_patches: null,
      });

      // step_edit_events composite primary key rejects a duplicate (task_id, seq).
      await sql`insert into step_edit_events (task_id, seq, ts, kind, phase, payload) values ('t3', 1, 1, 'stage', 'drafting', '{}'::jsonb)`;
      await expect(
        sql`insert into step_edit_events (task_id, seq, ts, kind, phase, payload) values ('t3', 1, 2, 'stage', 'drafting', '{}'::jsonb)`,
      ).rejects.toMatchObject({ code: '23505' });
    } finally {
      await sql.end({ timeout: 5 });
      if (created) await admin.unsafe(`DROP DATABASE IF EXISTS "${dbName}"`);
      await admin.end({ timeout: 5 });
    }
  }, 60_000);
});
