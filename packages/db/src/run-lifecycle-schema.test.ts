import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { runRetentionSettings, runs, sandboxResults } from './schema.js';

/**
 * The Issue #52 stage-A run-lifecycle contract must agree with its migration.
 *
 * Same rationale as `schema.test.ts` (Issue #42): a hand-written migration that is never
 * registered in `_journal.json` is silently not applied, and a drizzle column that drifted
 * from its SQL name only fails once a query runs. Both are cheap to pin without a database.
 */

const migrationSql = readFileSync(
  new URL('../migrations/0013_run_lifecycle.sql', import.meta.url),
  'utf8',
);
const autoPruneMigrationSql = readFileSync(
  new URL('../migrations/0014_run_retention_auto_prune.sql', import.meta.url),
  'utf8',
);

function columnNames(table: Record<string | symbol, unknown>): string[] {
  return Object.entries(table)
    .filter(([key, value]) => typeof key === 'string' && value !== null && typeof value === 'object')
    .map(([, value]) => (value as { name?: unknown }).name)
    .filter((name): name is string => typeof name === 'string');
}

describe('run lifecycle schema (Issue #52 stage A)', () => {
  it('adds runs.favorite and runs.locked_at', () => {
    expect(runs.favorite.name).toBe('favorite');
    expect(runs.lockedAt.name).toBe('locked_at');
    expect(migrationSql).toContain(
      'ALTER TABLE "runs" ADD COLUMN IF NOT EXISTS "favorite" boolean DEFAULT false NOT NULL;',
    );
    expect(migrationSql).toContain(
      'ALTER TABLE "runs" ADD COLUMN IF NOT EXISTS "locked_at" timestamp with time zone;',
    );
  });

  it('adds the nullable sandbox_results.logs column', () => {
    expect(sandboxResults.logs.name).toBe('logs');
    expect(migrationSql).toContain(
      'ALTER TABLE "sandbox_results" ADD COLUMN IF NOT EXISTS "logs" text;',
    );
  });

  it('defines run_retention_settings with the agreed columns and composite primary key', () => {
    const names = columnNames(runRetentionSettings as unknown as Record<string | symbol, unknown>);
    expect(names).toEqual(
      expect.arrayContaining([
        'workspace_id',
        'graph_id',
        'keep_last_n',
        'keep_days',
        'permanent',
        'auto_prune_enabled',
        'workdir_success_ttl_hours',
        'workdir_fail_ttl_hours',
        'updated_at',
      ]),
    );
    for (const name of names) {
      expect(`${migrationSql}\n${autoPruneMigrationSql}`).toContain(`"${name}"`);
    }
    expect(migrationSql).toContain('CREATE TABLE IF NOT EXISTS "run_retention_settings"');
    expect(migrationSql).toContain('PRIMARY KEY("workspace_id","graph_id")');
    // The stage-A defaults are part of the frozen contract, not an implementation detail.
    expect(migrationSql).toContain('"workdir_success_ttl_hours" integer DEFAULT 24 NOT NULL');
    expect(migrationSql).toContain('"workdir_fail_ttl_hours" integer DEFAULT 168 NOT NULL');
    expect(migrationSql).toContain('"permanent" boolean DEFAULT false NOT NULL');
  });

  it('adds the non-destructive auto_prune_enabled opt-in (default false)', () => {
    expect(runRetentionSettings.autoPruneEnabled.name).toBe('auto_prune_enabled');
    expect(autoPruneMigrationSql).toContain(
      'ALTER TABLE "run_retention_settings" ADD COLUMN IF NOT EXISTS "auto_prune_enabled" boolean DEFAULT false NOT NULL;',
    );
  });

  it('registers its migration in the drizzle journal', () => {
    const journal = JSON.parse(
      readFileSync(new URL('../migrations/meta/_journal.json', import.meta.url), 'utf8'),
    ) as { entries: Array<{ idx: number; tag: string }> };
    expect(journal.entries.find((entry) => entry.tag === '0013_run_lifecycle')).toMatchObject({
      idx: 13,
      tag: '0013_run_lifecycle',
    });
    expect(journal.entries.map((entry) => entry.idx)).toEqual(
      journal.entries.map((_, index) => index),
    );
    // Later stage-B work keeps appending migrations, so this asserts the journal's numbering
    // stays contiguous rather than that 0013 is the last entry.
    expect(journal.entries.find((entry) => entry.idx === 13)?.tag).toBe('0013_run_lifecycle');
    expect(journal.entries.find((entry) => entry.tag === '0018_skill_evolve_hot_inherit')).toMatchObject({
      idx: 18,
    });
    // Later work appends after 0021, so assert the tag exists rather than being last.
    expect(journal.entries.find((entry) => entry.tag === '0021_provider_catalog')).toMatchObject({
      idx: 21,
    });
    // Issue #89: 0027_mcp_servers is registered after 0026 and keeps the journal contiguous.
    expect(journal.entries.find((entry) => entry.tag === '0027_mcp_servers')).toMatchObject({
      idx: 27,
      tag: '0027_mcp_servers',
    });
    // Issue #95: 0029_interaction_cards_and_failure_diagnosis follows 0028 and keeps numbering contiguous.
    expect(
      journal.entries.find((entry) => entry.tag === '0029_interaction_cards_and_failure_diagnosis'),
    ).toMatchObject({ idx: 29, tag: '0029_interaction_cards_and_failure_diagnosis' });
  });
});
