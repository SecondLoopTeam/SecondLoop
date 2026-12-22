import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  sandboxResults,
  skillEvolutionAttempts,
  skillEvolutionProposals,
  skillRunInsights,
} from './schema.js';

/**
 * The Issue #42 schema additions must agree with their migration.
 *
 * A hand-written migration that is not registered in `_journal.json` is never applied (the
 * tables silently do not exist at runtime), and a drizzle column that drifted from the SQL
 * name breaks every query only when it runs. Both are cheap to pin here without a database.
 */

const migrationSql = readFileSync(
  new URL('../migrations/0011_skill_evolution.sql', import.meta.url),
  'utf8',
);
// Issue #52 stage B widened skill_run_insights with `item_key`, so a schema column can be
// added by a later migration than 0011; the per-column check below searches both.
const itemDimensionMigrationSql = readFileSync(
  new URL('../migrations/0015_item_dimension.sql', import.meta.url),
  'utf8',
);
const issue68MigrationSql = readFileSync(
  new URL('../migrations/0022_skill_evolution_records.sql', import.meta.url),
  'utf8',
);
const issue68AckMigrationSql = readFileSync(
  new URL('../migrations/0023_skill_evolution_attempts_ack.sql', import.meta.url),
  'utf8',
);

function columnNames(table: Record<string | symbol, unknown>): string[] {
  return Object.entries(table)
    .filter(([key, value]) => typeof key === 'string' && value !== null && typeof value === 'object')
    .map(([, value]) => (value as { name?: unknown }).name)
    .filter((name): name is string => typeof name === 'string');
}

describe('skill evolution schema (Issue #42)', () => {
  it('defines skill_run_insights with the agreed columns and keys', () => {
    const names = columnNames(skillRunInsights as unknown as Record<string | symbol, unknown>);
    expect(names).toEqual(
      expect.arrayContaining([
        'id',
        'workspace_id',
        'run_id',
        'node_id',
        'attempt',
        'skill_id',
        'skill_version',
        'variant_id',
        'outcome',
        'trigger_reason',
        'summary',
        'signals',
        'created_at',
      ]),
    );
    for (const name of names) {
      expect(`${migrationSql}\n${itemDimensionMigrationSql}`).toContain(`"${name}"`);
    }
    expect(migrationSql).toContain(
      'CREATE UNIQUE INDEX IF NOT EXISTS "skill_run_insights_attempt_idx" ON "skill_run_insights" USING btree ("run_id","node_id","attempt")',
    );
    expect(migrationSql).toContain(
      'CREATE INDEX IF NOT EXISTS "skill_run_insights_run_idx" ON "skill_run_insights" USING btree ("run_id")',
    );
  });

  it('defines skill_evolution_proposals with previous_variant and the node/status index', () => {
    const names = columnNames(
      skillEvolutionProposals as unknown as Record<string | symbol, unknown>,
    );
    const createdBy0011 = [
      'id',
      'workspace_id',
      'graph_id',
      'node_id',
      'base_revision',
      'pre_change_revision',
      'previous_variant',
      'proposed_variant',
      'summary',
      'status',
      'created_at',
    ];
    expect(names).toEqual(expect.arrayContaining(createdBy0011));
    for (const name of createdBy0011) {
      expect(migrationSql).toContain(`"${name}"`);
    }
    // Issue #52 stage B (0018) adds the evidence fingerprint the absorb queue deduplicates on.
    expect(names).toContain('insight_fingerprint');
    expect(migrationSql).toContain(
      'CREATE INDEX IF NOT EXISTS "skill_evolution_proposals_node_status_idx" ON "skill_evolution_proposals" USING btree ("graph_id","node_id","status")',
    );
  });

  it('adds the nullable sandbox_results.process_summary column', () => {
    expect(sandboxResults.processSummary.name).toBe('process_summary');
    expect(migrationSql).toContain(
      'ALTER TABLE "sandbox_results" ADD COLUMN IF NOT EXISTS "process_summary" jsonb;',
    );
  });

  it('defines skill_evolution_attempts and the Issue #68 proposal columns', () => {
    const attemptNames = columnNames(
      skillEvolutionAttempts as unknown as Record<string | symbol, unknown>,
    );
    for (const name of [
      'id',
      'workspace_id',
      'graph_id',
      'node_id',
      'run_id',
      'attempt',
      'item_key',
      'status',
      'reason_code',
      'reason_message',
      'gate_status',
      'gate_summary',
      'insight_fingerprint',
      'rounds',
      'duration_ms',
      'created_at',
      'finished_at',
    ]) {
      expect(attemptNames).toContain(name);
      expect(issue68MigrationSql).toContain(`"${name}"`);
    }
    // 0023 adds the read marker for the record surface (failed attempts are user-visible).
    expect(attemptNames).toContain('acknowledged_at');
    expect(issue68AckMigrationSql).toContain(
      'ALTER TABLE "skill_evolution_attempts" ADD COLUMN IF NOT EXISTS "acknowledged_at" timestamp with time zone',
    );
    expect(issue68MigrationSql).toContain(
      'CREATE INDEX IF NOT EXISTS "skill_evolution_attempts_graph_node_created_idx" ON "skill_evolution_attempts" USING btree ("graph_id","node_id","created_at" DESC)',
    );
    expect(issue68MigrationSql).toContain(
      'CREATE INDEX IF NOT EXISTS "skill_evolution_attempts_run_idx" ON "skill_evolution_attempts" USING btree ("run_id")',
    );
    expect(issue68MigrationSql).toContain(
      'CREATE INDEX IF NOT EXISTS "skill_evolution_attempts_workspace_status_idx" ON "skill_evolution_attempts" USING btree ("workspace_id","status")',
    );

    const proposalNames = columnNames(
      skillEvolutionProposals as unknown as Record<string | symbol, unknown>,
    );
    for (const name of [
      'acknowledged_at',
      'definition_fingerprint',
      'base_variant',
      'source_attempt_id',
    ]) {
      expect(proposalNames).toContain(name);
      expect(issue68MigrationSql).toContain(
        `ALTER TABLE "skill_evolution_proposals" ADD COLUMN IF NOT EXISTS "${name}"`,
      );
    }
    // The proposal status default must stay as it was before Issue #68.
    expect(skillEvolutionProposals.status.default).toBe('pending');
  });

  it('registers the migration in the drizzle journal as idx 11', () => {
    const journal = JSON.parse(
      readFileSync(new URL('../migrations/meta/_journal.json', import.meta.url), 'utf8'),
    ) as { entries: Array<{ idx: number; tag: string }> };
    expect(journal.entries.find((entry) => entry.tag === '0011_skill_evolution')).toMatchObject({
      idx: 11,
      tag: '0011_skill_evolution',
    });
    expect(journal.entries.map((entry) => entry.idx)).toEqual(
      journal.entries.map((_, index) => index),
    );
  });
});
