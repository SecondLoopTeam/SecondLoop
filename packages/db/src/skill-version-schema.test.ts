import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';
import { describe, expect, it } from 'vitest';
import {
  skillVersionEvents,
  skillVersionPointers,
  skillVersionSamples,
  skillVersionTrials,
  skillVersions,
} from './schema.js';
import {
  SKILL_EVOLUTION_CANDIDATE_KINDS,
  SKILL_PROPOSAL_ORIGINS,
  SKILL_SAMPLE_FAILURE_CATEGORIES,
  SKILL_VERSION_EVENT_KINDS,
  SKILL_VERSION_ORIGINS,
  SKILL_VERSION_STATUSES,
  SKILL_VERSION_TRIAL_MODES,
  SKILL_VERSION_TRIAL_STATUSES,
  computeSkillVersionId,
} from '@secondloop/core';
import { testDatabaseUrl } from './test-support.js';

/**
 * Issue #107 Wave 0 migration 0030: immutable versions, pointer, long-term samples, trials and
 * events plus the read-only `skill_version_stats` view.
 *
 * The static half pins each drizzle column to its SQL name and the journal registration (a
 * drift otherwise only fails when a query runs). The dynamic half proves the real schema: a
 * genuine fresh-database migration that is idempotent on a second run, the stats view's
 * aggregation over multi-outcome/usage samples (excluding `version_id IS NULL`), and that the
 * nullable legacy-compat columns still accept an empty insert.
 */

const migrationSql = readFileSync(
  new URL('../migrations/0030_skill_evolution_versions.sql', import.meta.url),
  'utf8',
);
const migration0032Sql = readFileSync(
  new URL('../migrations/0032_skill_lifecycle_origin.sql', import.meta.url),
  'utf8',
);

function columnNames(table: Record<string | symbol, unknown>): string[] {
  return Object.entries(table)
    .filter(([key, value]) => typeof key === 'string' && value !== null && typeof value === 'object')
    .map(([, value]) => (value as { name?: unknown }).name)
    .filter((name): name is string => typeof name === 'string');
}

const VERSION_COLUMNS = [
  'id',
  'workspace_id',
  'graph_id',
  'node_id',
  'content_hash',
  'parent_version_id',
  'status',
  'origin',
  'skill_id',
  'base_skill_version',
  'variant',
  'summary',
  'source_proposal_id',
  'created_at',
  'activated_at',
  'retired_at',
];

describe('skill version schema (Issue #107 Wave 0)', () => {
  it('defines skill_versions with the agreed columns and indexes', () => {
    const names = columnNames(skillVersions as unknown as Record<string | symbol, unknown>);
    expect(names).toEqual(expect.arrayContaining(VERSION_COLUMNS));
    // `origin` arrives in 0032; every other column is created by 0030.
    for (const name of names) {
      if (name === 'origin') {
        expect(migration0032Sql).toContain('"origin"');
        continue;
      }
      expect(migrationSql).toContain(`"${name}"`);
    }
    expect(migrationSql).toContain(
      'CREATE UNIQUE INDEX IF NOT EXISTS "skill_versions_content_idx" ON "skill_versions" USING btree ("graph_id","node_id","content_hash")',
    );
    expect(migrationSql).toContain(
      'CREATE INDEX IF NOT EXISTS "skill_versions_node_status_idx" ON "skill_versions" USING btree ("graph_id","node_id","status")',
    );
    expect(migrationSql).toContain('"status" text DEFAULT \'candidate\' NOT NULL');
    // Issue #146: origin column + single-active partial unique index arrive in 0032.
    expect(migration0032Sql).toContain('ADD COLUMN IF NOT EXISTS "origin" text');
    expect(migration0032Sql).toContain(
      'CREATE UNIQUE INDEX IF NOT EXISTS "skill_versions_active_node_idx" ON "skill_versions" USING btree ("workspace_id","graph_id","node_id") WHERE "status" = \'active\'',
    );
  });

  it('adds proposal origin/expired_reason in migration 0032', () => {
    expect(migration0032Sql).toContain(
      'ALTER TABLE "skill_evolution_proposals" ADD COLUMN IF NOT EXISTS "origin" text DEFAULT \'auto_evolution\' NOT NULL',
    );
    expect(migration0032Sql).toContain(
      'ALTER TABLE "skill_evolution_proposals" ADD COLUMN IF NOT EXISTS "expired_reason" text',
    );
    // Idempotent duplicate-active cleanup runs before the unique index is created.
    expect(migration0032Sql).toContain('UPDATE "skill_versions" v');
  });

  it('defines skill_version_pointers with the frozen fields and CAS epoch', () => {
    const names = columnNames(
      skillVersionPointers as unknown as Record<string | symbol, unknown>,
    );
    expect(names).toEqual(
      expect.arrayContaining([
        'workspace_id',
        'graph_id',
        'node_id',
        'active_version_id',
        'epoch',
        'evolution_frozen_at',
        'evolution_frozen_until',
        'evolution_frozen_reason',
        'rolled_back_to_version_id',
        'updated_at',
      ]),
    );
    for (const name of names) expect(migrationSql).toContain(`"${name}"`);
    expect(migrationSql).toContain('"epoch" integer DEFAULT 0 NOT NULL');
    expect(migrationSql).toContain(
      'CONSTRAINT "skill_version_pointers_workspace_id_graph_id_node_id_pk" PRIMARY KEY("workspace_id","graph_id","node_id")',
    );
  });

  it('defines skill_version_samples with nullable version/hash/metrics and its indexes', () => {
    const names = columnNames(skillVersionSamples as unknown as Record<string | symbol, unknown>);
    expect(names).toEqual(
      expect.arrayContaining([
        'id',
        'workspace_id',
        'graph_id',
        'node_id',
        'content_hash',
        'version_id',
        'run_id',
        'item_key',
        'attempt',
        'skill_id',
        'skill_version',
        'outcome',
        'failure_category',
        'duration_ms',
        'prompt_tokens',
        'completion_tokens',
        'sandbox_seconds',
        'model_calls',
        'step_count',
        'retries',
        'signals',
        'created_at',
      ]),
    );
    for (const name of names) expect(migrationSql).toContain(`"${name}"`);
    expect(migrationSql).toContain('"content_hash" text,');
    expect(migrationSql).toContain('"version_id" text,');
    expect(migrationSql).toContain('"sandbox_seconds" double precision,');
    expect(migrationSql).toContain(
      'CREATE UNIQUE INDEX IF NOT EXISTS "skill_version_samples_attempt_idx" ON "skill_version_samples" USING btree ("run_id","node_id","item_key","attempt")',
    );
    expect(migrationSql).toContain(
      'CREATE INDEX IF NOT EXISTS "skill_version_samples_version_idx" ON "skill_version_samples" USING btree ("version_id","created_at")',
    );
    expect(migrationSql).toContain(
      'CREATE INDEX IF NOT EXISTS "skill_version_samples_node_idx" ON "skill_version_samples" USING btree ("graph_id","node_id","created_at")',
    );
  });

  it('defines skill_version_trials with budget/safety snapshots and the node/status index', () => {
    const names = columnNames(skillVersionTrials as unknown as Record<string | symbol, unknown>);
    expect(names).toEqual(
      expect.arrayContaining([
        'id',
        'workspace_id',
        'graph_id',
        'node_id',
        'candidate_version_id',
        'baseline_version_id',
        'source_run_id',
        'mode',
        'status',
        'target_samples',
        'completed_samples',
        'run_ids',
        'budget',
        'safety',
        'created_at',
        'started_at',
        'finished_at',
      ]),
    );
    for (const name of names) expect(migrationSql).toContain(`"${name}"`);
    expect(migrationSql).toContain('"run_ids" jsonb DEFAULT \'[]\' NOT NULL');
    expect(migrationSql).toContain(
      'CREATE INDEX IF NOT EXISTS "skill_version_trials_node_status_idx" ON "skill_version_trials" USING btree ("graph_id","node_id","status")',
    );
  });

  it('defines skill_version_events with the two timeline indexes', () => {
    const names = columnNames(skillVersionEvents as unknown as Record<string | symbol, unknown>);
    expect(names).toEqual(
      expect.arrayContaining([
        'id',
        'workspace_id',
        'graph_id',
        'node_id',
        'version_id',
        'baseline_version_id',
        'kind',
        'actor',
        'detail',
        'created_at',
      ]),
    );
    for (const name of names) expect(migrationSql).toContain(`"${name}"`);
    expect(migrationSql).toContain(
      'CREATE INDEX IF NOT EXISTS "skill_version_events_node_created_idx" ON "skill_version_events" USING btree ("graph_id","node_id","created_at")',
    );
    expect(migrationSql).toContain(
      'CREATE INDEX IF NOT EXISTS "skill_version_events_version_created_idx" ON "skill_version_events" USING btree ("version_id","created_at")',
    );
  });

  it('ships the read-only skill_version_stats view in SQL only', () => {
    expect(migrationSql).toContain('CREATE OR REPLACE VIEW "skill_version_stats" AS');
    expect(migrationSql).toContain('WHERE "version_id" IS NOT NULL');
    // The view is not mirrored as a drizzle pgView (SQL-only by contract).
    const schemaSource = readFileSync(new URL('./schema.ts', import.meta.url), 'utf8');
    expect(schemaSource).not.toContain('skillVersionStats');
    expect(schemaSource).not.toContain('skill_version_stats');
  });

  it('registers 0030/0031/0032 in the drizzle journal with contiguous idx and increasing when', () => {
    const journal = JSON.parse(
      readFileSync(new URL('../migrations/meta/_journal.json', import.meta.url), 'utf8'),
    ) as { entries: Array<{ idx: number; tag: string; when: number }> };
    expect(journal.entries.map((entry) => entry.idx)).toEqual(
      journal.entries.map((_, index) => index),
    );
    const v30 = journal.entries.find((entry) => entry.tag === '0030_skill_evolution_versions');
    const v31 = journal.entries.find((entry) => entry.tag === '0031_authwall_evidence');
    const v32 = journal.entries.find((entry) => entry.tag === '0032_skill_lifecycle_origin');
    const v29 = journal.entries.find((entry) => entry.tag === '0029_interaction_cards_and_failure_diagnosis');
    expect(v30).toMatchObject({ idx: 30, tag: '0030_skill_evolution_versions' });
    expect(v31).toMatchObject({ idx: 31, tag: '0031_authwall_evidence' });
    expect(v32).toMatchObject({ idx: 32, tag: '0032_skill_lifecycle_origin' });
    expect(v30!.when).toBeGreaterThan(v29!.when);
    expect(v31!.when).toBeGreaterThan(v30!.when);
    expect(v32!.when).toBeGreaterThan(v31!.when);
  });

  it('migrates a fresh database twice idempotently and aggregates the stats view', async () => {
    const adminUrl = new URL(testDatabaseUrl());
    const dbName = `sl_versions_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    const admin = postgres(adminUrl.toString(), { max: 1 });
    const target = new URL(adminUrl.toString());
    target.pathname = `/${dbName}`;
    const sql = postgres(target.toString(), { max: 1 });
    const db = drizzle(sql);
    let created = false;
    try {
      await admin.unsafe(`CREATE DATABASE "${dbName}"`);
      created = true;
      const migrationsFolder = fileURLToPath(new URL('../migrations', import.meta.url));
      await migrate(db, { migrationsFolder });
      // A second migrate over the same database must be a no-op, not an error.
      await migrate(db, { migrationsFolder });

      // Nullable legacy-compat path: version/hash/metrics all null inserts fine.
      await sql`
        insert into skill_version_samples
          (id, workspace_id, graph_id, node_id, run_id, attempt, skill_id, skill_version, outcome)
        values ('svs:legacy', 'ws-1', 'g1', 'n1', 'run-legacy', 1, 'public-skill', '1.0.0', 'succeeded')
      `;

      const t1 = '2026-01-01T00:00:01.000Z';
      const t2 = '2026-01-01T00:00:02.000Z';
      const t3 = '2026-01-01T00:00:03.000Z';
      const insert = (
        id: string,
        outcome: string,
        duration: number,
        prompt: number,
        completion: number,
        modelCalls: number,
        stepCount: number,
        createdAt: string,
      ) => sql`
        insert into skill_version_samples
          (id, workspace_id, graph_id, node_id, content_hash, version_id, run_id, attempt,
           skill_id, skill_version, outcome, duration_ms, prompt_tokens, completion_tokens,
           model_calls, step_count, created_at)
        values (${id}, 'ws-1', 'g1', 'n1', 'ch1', 'skv_v1', ${`run-${id}`}, 1,
                's1', 'v1', ${outcome}, ${duration}, ${prompt}, ${completion},
                ${modelCalls}, ${stepCount}, ${createdAt})
      `;
      await insert('a', 'succeeded', 100, 10, 5, 1, 2, t1);
      await insert('b', 'succeeded', 200, 20, 15, 3, 4, t2);
      await insert('c', 'failed', 300, 30, 25, 2, 6, t3);

      const rows = await sql<
        Array<{
          version_id: string;
          graph_id: string;
          node_id: string;
          content_hash: string;
          sample_count: number;
          success_count: number;
          success_rate: number;
          avg_duration_ms: string;
          avg_prompt_tokens: string;
          avg_completion_tokens: string;
          avg_model_calls: string;
          avg_step_count: string;
          last_sample_at: Date;
        }>
      >`select * from skill_version_stats where version_id = 'skv_v1'`;
      expect(rows).toHaveLength(1);
      const row = rows[0]!;
      expect(row.sample_count).toBe(3);
      expect(row.success_count).toBe(2);
      expect(Number(row.success_rate)).toBeCloseTo(2 / 3, 5);
      expect(Number(row.avg_duration_ms)).toBeCloseTo(200, 5);
      expect(Number(row.avg_prompt_tokens)).toBeCloseTo(20, 5);
      expect(Number(row.avg_completion_tokens)).toBeCloseTo(15, 5);
      expect(Number(row.avg_model_calls)).toBeCloseTo(2, 5);
      expect(Number(row.avg_step_count)).toBeCloseTo(4, 5);
      expect(new Date(row.last_sample_at).toISOString()).toBe(t3);

      // The `version_id IS NULL` sample is excluded from the view entirely.
      const nullRows = await sql`select * from skill_version_stats where version_id is null`;
      expect(nullRows).toHaveLength(0);
      const totalRows = await sql`select count(*)::integer as n from skill_version_stats`;
      expect(totalRows[0]!.n).toBe(1);
    } finally {
      await sql.end({ timeout: 5 });
      if (created) await admin.unsafe(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
      await admin.end({ timeout: 5 });
    }
  }, 120_000);

  it('0032 cleans duplicate active rows, reruns idempotently and enforces the single-active index', async () => {
    const adminUrl = new URL(testDatabaseUrl());
    const dbName = `sl_0032_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    const admin = postgres(adminUrl.toString(), { max: 1 });
    const target = new URL(adminUrl.toString());
    target.pathname = `/${dbName}`;
    const sql = postgres(target.toString(), { max: 1 });
    const db = drizzle(sql);
    let created = false;
    const runSqlFile = async (text: string): Promise<void> => {
      for (const statement of text.split('--> statement-breakpoint')) {
        const trimmed = statement.trim();
        if (trimmed === '') continue;
        await sql.unsafe(trimmed);
      }
    };
    try {
      await admin.unsafe(`CREATE DATABASE "${dbName}"`);
      created = true;
      const migrationsFolder = fileURLToPath(new URL('../migrations', import.meta.url));
      await migrate(db, { migrationsFolder });

      // Simulate a pre-0032 forked database: drop the guard index, then seed a pointer that
      // names one active row plus two newer duplicate `active` rows on the same node.
      await sql`drop index if exists "skill_versions_active_node_idx"`;
      await sql`
        insert into skill_version_pointers (workspace_id, graph_id, node_id, active_version_id, epoch)
        values ('ws-1', 'g1', 'n1', 'skv_keep', 3)
      `;
      await sql`
        insert into skill_versions (id, workspace_id, graph_id, node_id, content_hash, status, created_at)
        values
          ('skv_keep', 'ws-1', 'g1', 'n1', 'ch-keep', 'active', '2026-01-01T00:00:01Z'),
          ('skv_dup1', 'ws-1', 'g1', 'n1', 'ch-dup1', 'active', '2026-01-01T00:00:02Z'),
          ('skv_dup2', 'ws-1', 'g1', 'n1', 'ch-dup2', 'active', '2026-01-01T00:00:03Z')
      `;

      // Re-run 0032 twice: the cleanup must keep exactly the pointer's row active, retire the
      // rest, and the whole file must be idempotent (second run is a no-op, not an error).
      await runSqlFile(migration0032Sql);
      await runSqlFile(migration0032Sql);

      const active = await sql<Array<{ id: string }>>`
        select id from skill_versions where graph_id = 'g1' and node_id = 'n1' and status = 'active'
      `;
      expect(active.map((row) => row.id)).toEqual(['skv_keep']);
      const retired = await sql<Array<{ id: string }>>`
        select id from skill_versions where graph_id = 'g1' and node_id = 'n1' and status = 'retired' order by id
      `;
      expect(retired.map((row) => row.id)).toEqual(['skv_dup1', 'skv_dup2']);

      // The partial unique index now rejects a second `active` row on the same node.
      await expect(
        sql`
          insert into skill_versions (id, workspace_id, graph_id, node_id, content_hash, status)
          values ('skv_new', 'ws-1', 'g1', 'n1', 'ch-new', 'active')
        `,
      ).rejects.toMatchObject({ code: '23505' });
    } finally {
      await sql.end({ timeout: 5 });
      if (created) await admin.unsafe(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
      await admin.end({ timeout: 5 });
    }
  }, 120_000);
});

describe('skill version pure contract (Issue #107 Wave 0)', () => {
  it('computeSkillVersionId is deterministic, prefixed and 32 hex chars', () => {
    const first = computeSkillVersionId('graph-1', 'node-1', 'abc123');
    const second = computeSkillVersionId('graph-1', 'node-1', 'abc123');
    expect(first).toBe(second);
    expect(first.startsWith('skv_')).toBe(true);
    expect(first.slice('skv_'.length)).toMatch(/^[0-9a-f]{32}$/);
    // Any component difference yields a different id (content addressing).
    expect(computeSkillVersionId('graph-2', 'node-1', 'abc123')).not.toBe(first);
    expect(computeSkillVersionId('graph-1', 'node-2', 'abc123')).not.toBe(first);
    expect(computeSkillVersionId('graph-1', 'node-1', 'abc124')).not.toBe(first);
  });

  it('pins the closed enum sets', () => {
    expect(SKILL_VERSION_STATUSES).toEqual([
      'candidate',
      'trial',
      'canary',
      'active',
      'retired',
      'rolled_back',
    ]);
    expect(SKILL_VERSION_EVENT_KINDS).toEqual([
      'registered',
      'trial_started',
      'trial_passed',
      'trial_failed',
      'promoted',
      'canary_started',
      'degraded',
      'rolled_back',
      'retired',
    ]);
    expect(SKILL_VERSION_TRIAL_MODES).toEqual(['shadow', 'nextN']);
    expect(SKILL_VERSION_TRIAL_STATUSES).toEqual([
      'pending',
      'running',
      'succeeded',
      'failed',
      'timed_out',
      'budget_exceeded',
      'cancelled',
      'expired',
    ]);
    expect(SKILL_EVOLUTION_CANDIDATE_KINDS).toEqual(['prompt', 'script', 'both']);
    expect(SKILL_SAMPLE_FAILURE_CATEGORIES).toContain('upstream_noise');
    expect(SKILL_SAMPLE_FAILURE_CATEGORIES).toContain('other');
    // Issue #146 source isolation enums.
    expect(SKILL_PROPOSAL_ORIGINS).toEqual(['auto_evolution', 'step_fix']);
    expect(SKILL_VERSION_ORIGINS).toEqual([
      'auto_evolution',
      'step_edit',
      'step_fix',
      'manual_edit',
      'observed_unattributed',
    ]);
  });
});
