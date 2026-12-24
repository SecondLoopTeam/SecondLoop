import { describe, expect, it, vi } from 'vitest';

// Each DB half creates-and-migrates a throwaway database; under full-suite parallelism that migration
// can exceed vitest's 5s default. Give the cases room so the assertion never races the migration.
vi.setConfig({ testTimeout: 30000 });
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';
import type { BlackboardSnapshot, GraphIR, StepNode } from '@secondloop/core';
import type { Dependencies } from './deps.js';
import { collectFailureEvidence, parseTriageResult, renderFailureEvidence } from './step-diagnosis.js';
import { deriveStepFailureClassForView } from './routes.js';

/**
 * Issue #95 WP2 Seam S6 (part 1): the failure-evidence collector, the tolerant triage parser, and
 * the read-only `failureClass` projection.
 *
 * The DB half uses a genuinely migrated throwaway database so the runs / sandbox_results /
 * skill_run_insights joins run against the real schema, not a hand-rolled subset.
 */

type SqlClient = ReturnType<typeof postgres>;

function testDatabaseUrl(): string {
  return (
    process.env.SECONDLOOP_TEST_DATABASE_URL ??
    'postgres://secondloop:secondloop@127.0.0.1:55432/secondloop'
  );
}

async function withMigratedDb<T>(run: (db: ReturnType<typeof drizzle>, sql: SqlClient) => Promise<T>): Promise<T> {
  const adminUrl = new URL(testDatabaseUrl());
  const dbName = `sl_wp2_diag_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  const admin = postgres(adminUrl.toString(), { max: 1 });
  const target = new URL(adminUrl.toString());
  target.pathname = `/${dbName}`;
  const sql = postgres(target.toString(), { max: 1 });
  const db = drizzle(sql);
  try {
    await admin.unsafe(`CREATE DATABASE "${dbName}"`);
    await migrate(db, {
      migrationsFolder: fileURLToPath(new URL('../../../packages/db/migrations', import.meta.url)),
    });
    return await run(db, sql);
  } finally {
    await sql.end({ timeout: 5 }).catch(() => undefined);
    await admin.unsafe(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`).catch(() => undefined);
    await admin.end({ timeout: 5 }).catch(() => undefined);
  }
}

const EMPTY_BB: BlackboardSnapshot = { version: 1, contentHash: 'h', entries: {}, assetUris: {} };
const SKILL_MD = '---\nname: demo-fixer\nversion: 1\n---\n# Demo\nExtract likes.\n';

function skillStep(): StepNode {
  return {
    id: 'fix-step',
    nodeType: 'step',
    label: '提取点赞',
    kind: 'skill',
    executionTier: 'agentic',
    skillRef: {
      skillId: 'demo-fixer',
      skillVersion: '1',
      variant: {
        baseSkillId: 'demo-fixer',
        baseSkillVersion: '1',
        variantId: 'fix-step-variant',
        skillMarkdown: SKILL_MD,
        scripts: { 'run.mjs': 'export function run(){ return {}; }\n' },
        inputs: [{ slot: 'brief', label: 'Brief', required: true, dataType: { media: 'markdown', cardinality: 'single' } }],
        outputs: [{ slot: 'result', label: 'Result', required: true, dataType: { media: 'json', cardinality: 'single' } }],
      },
    },
    inputs: [{ slot: 'brief', label: 'Brief', required: true, dataType: { media: 'markdown', cardinality: 'single' } }],
    outputs: [{ slot: 'result', label: 'Result', required: true, dataType: { media: 'json', cardinality: 'single' } }],
    config: { region: 'cn' },
  };
}

function fixtureGraph(): GraphIR {
  return {
    graphId: 'g-1',
    version: 1,
    blackboardSchemaVersion: 1,
    nodes: [
      { id: 'brief', nodeType: 'artifact', label: '简报', dataType: { media: 'markdown', cardinality: 'single' } },
      skillStep(),
      { id: 'out', nodeType: 'artifact', label: '结果', dataType: { media: 'json', cardinality: 'single' } },
    ],
    edges: [
      { id: 'e1', source: 'brief', target: 'fix-step', direction: 'artifact_to_step', slot: 'brief', kind: 'data' },
      { id: 'e2', source: 'fix-step', target: 'out', direction: 'step_to_artifact', slot: 'result', kind: 'data' },
    ],
  };
}

function depsWith(db: ReturnType<typeof drizzle>, events: unknown[]): Dependencies {
  return {
    config: { workspaceId: 'ws-1', actorId: 'operator', skillsRoot: '/tmp/sl-wp2-none' },
    db,
    workbench: {
      load: async () => ({ graph: fixtureGraph(), blackboard: EMPTY_BB, positions: {}, revision: 1 }),
    },
    eventBus: { replayAfterSeq: async () => events },
  } as unknown as Dependencies;
}

describe('parseTriageResult', () => {
  it('parses a code-fenced multi-direction verdict', () => {
    const text = [
      '```json',
      JSON.stringify({
        failureClass: 'skill',
        rootCause: '提取字段规则过时',
        summary: '修复提取规则',
        directions: [
          { id: 'a', label: '改字段规则', description: '改选择器', recommended: true, instruction: '修订选择器' },
          { id: 'b', label: '翻页兜底', instruction: '加入翻页' },
        ],
      }),
      '```',
    ].join('\n');
    const result = parseTriageResult(text);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.failureClass).toBe('skill');
      expect(result.value.directions).toHaveLength(2);
      expect(result.value.directions[0]?.recommended).toBe(true);
    }
  });

  it('rejects non-JSON with a fixed Chinese reason (never the raw parse error)', () => {
    const result = parseTriageResult('这是一段自然语言，不是 JSON');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toContain('JSON');
      expect(result.reason).not.toContain('Unexpected token');
    }
  });

  it('coerces an unknown failureClass to unknown', () => {
    const result = parseTriageResult(JSON.stringify({ failureClass: 'weird', rootCause: 'r', summary: 's', directions: [] }));
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value.failureClass).toBe('unknown');
  });
});

describe('collectFailureEvidence', () => {
  it('collects the real error, logs, insight signals and the current private skill, all scrubbed', async () => {
    await withMigratedDb(async (db, sql) => {
      const runId = randomUUID();
      const graph = fixtureGraph();
      await sql`
        insert into runs (id, workspace_id, graph_id, graph_version, graph_snapshot, blackboard_snapshot, status)
        values (${runId}, 'ws-1', 'g-1', 1, ${JSON.stringify(graph)}::jsonb, ${JSON.stringify(EMPTY_BB)}::jsonb, 'failed')
      `;
      await sql`
        insert into sandbox_results (run_id, node_id, item_key, attempt, idempotency_key, status, artifacts, logs)
        values (${runId}, 'fix-step', '', 1, ${randomUUID()}, 'failed', '[]'::jsonb, ${'container log tail: frontmatter unexpected indentation'})
      `;
      await sql`
        insert into skill_run_insights
          (id, workspace_id, run_id, node_id, item_key, attempt, skill_id, skill_version, outcome, summary, signals)
        values (${randomUUID()}, 'ws-1', ${runId}, 'fix-step', '', 1, 'demo-fixer', '1', 'failed', '{}'::jsonb,
          ${JSON.stringify({ externalNoise: false, hasScriptErrorOrTimeout: false })}::jsonb)
      `;
      const events = [
        { runId, nodeId: 'fix-step', attempt: 1, seq: 1, ts: 1, kind: 'node_failed', payload: { error: 'Unexpected indentation in frontmatter at line 3' } },
      ];
      const evidence = await collectFailureEvidence(depsWith(db, events), {
        workspaceId: 'ws-1',
        graphId: 'g-1',
        nodeId: 'fix-step',
        runId,
      });
      expect(evidence).not.toBeNull();
      expect(evidence!.failureClass).toBe('skill');
      expect(evidence!.errorText).toContain('Unexpected indentation');
      expect(evidence!.logsTail).toContain('frontmatter');
      expect(evidence!.attempt).toBe(1);
      expect(evidence!.skillMarkdown).toContain('# Demo');
      expect(evidence!.scripts[0]?.name).toBe('run.mjs');
      expect(renderFailureEvidence(evidence!)).toContain('当前步骤 SKILL.md');
    });
  });

  it('returns null for a run outside the workspace', async () => {
    await withMigratedDb(async (db) => {
      const evidence = await collectFailureEvidence(depsWith(db, []), {
        workspaceId: 'ws-1',
        graphId: 'g-1',
        nodeId: 'fix-step',
        runId: randomUUID(),
      });
      expect(evidence).toBeNull();
    });
  });
});

describe('deriveStepFailureClassForView', () => {
  it('only classifies a failed step node', () => {
    expect(deriveStepFailureClassForView({ nodeType: 'artifact', state: 'failed', error: 'boom' })).toBeUndefined();
    expect(deriveStepFailureClassForView({ nodeType: 'step', state: 'succeeded' })).toBeUndefined();
  });

  it('derives external for a network failure and skill for a frontmatter failure', () => {
    expect(
      deriveStepFailureClassForView({
        nodeType: 'step',
        state: 'failed',
        error: 'request failed: ECONNREFUSED connect network unreachable',
      }),
    ).toBe('external');
    expect(
      deriveStepFailureClassForView({
        nodeType: 'step',
        state: 'failed',
        error: 'Unexpected indentation in frontmatter at line 2',
      }),
    ).toBe('skill');
  });
});
