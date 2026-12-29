import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { drizzle } from 'drizzle-orm/postgres-js';
import type { PgDatabase } from 'drizzle-orm/pg-core';
import postgres from 'postgres';
import type { BlackboardSnapshot, GraphIR } from '@secondloop/core';
import type { Dependencies } from './deps.js';
import { describeEntry, listRunHistory, runNumberFor } from './run-history.js';

/**
 * The history switcher's one line per run.
 *
 * `entrySummary` answers "what was this run about", and the only honest source is the
 * shared material the run actually read. Getting it wrong is not a crash — it is a list of
 * runs that all look identical, which is worse than an empty label because it looks like
 * the feature works.
 */

function graph(entries: Array<{ id: string; label: string }>): GraphIR {
  return {
    graphId: 'graph-1',
    version: 1,
    blackboardSchemaVersion: 1,
    nodes: entries.map((entry) => ({
      id: entry.id,
      nodeType: 'artifact' as const,
      label: entry.label,
      dataType: { media: 'markdown' as const, cardinality: 'single' as const },
    })),
    edges: [],
  };
}

function blackboard(keys: string[]): BlackboardSnapshot {
  const entries: Record<string, unknown> = {};
  for (const key of keys) entries[key] = `value of ${key}`;
  return { version: 1, contentHash: 'hash', entries, assetUris: {} };
}

describe('describeEntry', () => {
  it('names the shared material the run read', () => {
    const summary = describeEntry(graph([]), blackboard(['topic', 'audience']));

    expect(summary).toBe('topic、audience');
  });

  it('caps the digest so the switcher stays one line', () => {
    const summary = describeEntry(graph([]), blackboard(['a', 'b', 'c', 'd', 'e']));

    expect(summary).toBe('a、b、c');
  });

  it('falls back to the entry artifact labels when there is no shared material', () => {
    // A run that reads only inline values has an empty blackboard; showing nothing would
    // make every such run look the same.
    const summary = describeEntry(
      graph([
        { id: 'a-topic', label: '选题' },
        { id: 'a-tone', label: '语气' },
      ]),
      blackboard([]),
    );

    // `entryArtifactIds` sorts by node id so a run's digest is stable across graph
    // reorderings, which is why `a-tone` leads `a-topic` here despite the declaration order.
    expect(summary).toBe('语气、选题');
  });

  it('is empty rather than fabricated when there is nothing to describe', () => {
    expect(describeEntry(graph([]), blackboard([]))).toBe('');
  });

  it('masks a sensitive parameter instead of ever naming its plaintext', () => {
    const snapshot: BlackboardSnapshot = {
      version: 2,
      contentHash: 'hash',
      entries: { brandVoice: 'warm' },
      assetUris: {},
      params: [
        { key: 'brandVoice', secret: false },
        { key: 'accessToken', secret: true },
      ],
      secretRefs: { accessToken: { vaultId: 'v', version: 3, filled: true } },
    };

    expect(describeEntry(graph([]), snapshot)).toBe(
      'brandVoice、accessToken ••••••••（敏感已隐藏）',
    );
  });
});


/**
 * The cursor has to reach the query, not just the cursor arithmetic.
 *
 * `nextCursor` was computed as `offset + limit` while the query ignored `offset`, so every
 * "load more" re-read the newest rows: the client appended the same runs again, the cursor
 * kept climbing, and the list could never scroll back past the first page.
 */
describe('listRunHistory paging', () => {
  function depsFor(
    rows: Array<Record<string, unknown>>,
    seen: { offset?: number },
    total = rows.length,
  ): Dependencies {
    const chain = {
      from: () => chain,
      where: () => chain,
      orderBy: () => chain,
      limit: () => chain,
      offset: (value: number) => {
        seen.offset = value;
        return Promise.resolve(rows);
      },
      then: (resolve: (value: unknown) => unknown) => Promise.resolve(rows).then(resolve),
    };
    // `runNumber` resolves through `runNumberFor`'s self-join count. Its column map is the
    // only one carrying `total`, which distinguishes it from the page load and the per-row
    // approval reads (both of which call `select()` with no args).
    const countChain = {
      from: () => countChain,
      innerJoin: () => countChain,
      where: () => Promise.resolve([{ total }]),
    };
    // Issue #68: the per-page evolution-trigger count (`select({ runId, triggers })`). The
    // paging tests only assert the page read, so it resolves empty.
    const insightsChain = {
      from: () => insightsChain,
      where: () => insightsChain,
      groupBy: () => Promise.resolve([]),
    };
    return {
      config: { workspaceId: 'ws-1' },
      db: {
        select: (fields?: unknown) =>
          fields === undefined
            ? chain
            : typeof fields === 'object' &&
                fields !== null &&
                'runId' in fields &&
                'triggers' in fields
              ? insightsChain
              : countChain,
      },
      eventBus: { replayAfterSeq: async () => [] },
    } as unknown as Dependencies;
  }

  // `select().from(approvals)` inside the row loop resolves straight off `from`, so the chain
  // must also be awaitable without `offset`.
  function row(id: string): Record<string, unknown> {
    return {
      id,
      graphId: 'graph-1',
      status: 'succeeded',
      createdAt: new Date('2026-01-01T00:00:00Z'),
      updatedAt: new Date('2026-01-01T00:00:00Z'),
      graphSnapshot: { graphId: 'graph-1', version: 1, blackboardSchemaVersion: 1, nodes: [], edges: [] },
      blackboardSnapshot: { version: 1, contentHash: 'h', entries: {}, assetUris: {} },
    };
  }

  it('applies the cursor as a query offset', async () => {
    const seen: { offset?: number } = {};
    const response = await listRunHistory(depsFor([row('r-3')], seen), {
      graphId: 'graph-1',
      cursor: '20',
      limit: '20',
    });

    expect(seen.offset).toBe(20);
    expect(response.runs.map((entry) => entry.runId)).toEqual(['r-3']);
  });

  it('does not carry an offset on the first page', async () => {
    const seen: { offset?: number } = {};
    await listRunHistory(depsFor([row('r-1')], seen), { graphId: 'graph-1', limit: '20' });
    expect(seen.offset).toBe(0);
  });
});

/**
 * `runNumber` has to be the workflow-wide ordinal, continuous across pages and correct for a
 * run created within the same millisecond as its neighbours.
 *
 * The old per-row `count(created_at <= row.createdAt)` bound a JS `Date` (milliseconds)
 * against a `timestamptz` stored with microseconds. A run written by the server's `now()` is
 * stored with a larger microsecond value than its own millisecond truncation, so it compared
 * greater than itself and was excluded — a replayed run showed `#2` where it was `#3`. These
 * cases run against a real Postgres so the microseconds are real.
 */
describe('listRunHistory runNumber', () => {
  it('numbers runs by true position, continuous across pages and a status filter', async () => {
    await withDb(async (db, sqlClient) => {
      // Five runs one second apart, oldest first; the third is failed so a filter can narrow
      // the page without changing where each run sits in the workflow.
      for (let index = 1; index <= 5; index += 1) {
        await insertRun(sqlClient, {
          id: `r-${index}`,
          workspaceId: 'ws-1',
          graphId: 'graph-1',
          status: index === 3 ? 'failed' : 'succeeded',
          createdAt: `2026-01-01T00:00:0${index}.000000Z`,
        });
      }
      const deps = historyDeps(db);

      const newestPage = await listRunHistory(deps, { graphId: 'graph-1', limit: '2' });
      expect(newestPage.runs.map((entry) => [entry.runId, entry.runNumber])).toEqual([
        ['r-5', 5],
        ['r-4', 4],
      ]);

      const secondPage = await listRunHistory(deps, { graphId: 'graph-1', cursor: '2', limit: '2' });
      expect(secondPage.runs.map((entry) => entry.runNumber)).toEqual([3, 2]);

      // The status filter narrows the page, not the workflow: r-3 keeps its true position 3
      // even though r-4, r-2 and r-1 are absent from this page.
      const filtered = await listRunHistory(deps, { graphId: 'graph-1', status: 'failed', limit: '5' });
      expect(filtered.runs.map((entry) => [entry.runId, entry.runNumber])).toEqual([['r-3', 3]]);
    });
  });

  it('counts a sub-millisecond run as at or before itself (never self-excluded)', async () => {
    await withDb(async (db, sqlClient) => {
      // Three runs adjacent within one millisecond: the microseconds differ, the milliseconds
      // do not. This is the replay-after-now() case in miniature — the stored `created_at`
      // sits past its own millisecond truncation. The newest run must still report `#3`.
      await insertRun(sqlClient, { id: 'r-1', workspaceId: 'ws-1', graphId: 'graph-1', status: 'succeeded', createdAt: '2026-01-01T00:00:00.123456Z' });
      await insertRun(sqlClient, { id: 'r-2', workspaceId: 'ws-1', graphId: 'graph-1', status: 'succeeded', createdAt: '2026-01-01T00:00:00.123457Z' });
      await insertRun(sqlClient, { id: 'r-3', workspaceId: 'ws-1', graphId: 'graph-1', status: 'succeeded', createdAt: '2026-01-01T00:00:00.123458Z' });

      expect(await runNumberFor(historyDeps(db), 'r-1')).toBe(1);
      expect(await runNumberFor(historyDeps(db), 'r-2')).toBe(2);
      expect(await runNumberFor(historyDeps(db), 'r-3')).toBe(3);

      const response = await listRunHistory(historyDeps(db), { graphId: 'graph-1', limit: '10' });
      expect(response.runs.map((entry) => [entry.runId, entry.runNumber])).toEqual([
        ['r-3', 3],
        ['r-2', 2],
        ['r-1', 1],
      ]);
    });
  });

  /**
   * Two runs inserted inside the same microsecond have no timestamp order at all.
   *
   * `created_at` alone left Postgres free to return them either way, so a page boundary could
   * repeat one run and drop the other — and the same-microsecond pair's `#N` could contradict
   * its position in the list. The `id` tie-breaker (descending, pairing with `runNumberFor`'s
   * ascending one) fixes the order.
   */
  it('orders runs that share a created_at by id, so paging neither repeats nor skips', async () => {
    await withDb(async (db, sqlClient) => {
      await insertRun(sqlClient, { id: 'r-1', workspaceId: 'ws-1', graphId: 'graph-1', status: 'succeeded', createdAt: '2026-01-01T00:00:01.000000Z' });
      // Same microsecond, distinctly different ids: the only thing that can order them.
      await insertRun(sqlClient, { id: 'r-2', workspaceId: 'ws-1', graphId: 'graph-1', status: 'succeeded', createdAt: '2026-01-01T00:00:05.000000Z' });
      await insertRun(sqlClient, { id: 'r-3', workspaceId: 'ws-1', graphId: 'graph-1', status: 'succeeded', createdAt: '2026-01-01T00:00:05.000000Z' });

      const deps = historyDeps(db);

      const firstPage = await listRunHistory(deps, { graphId: 'graph-1', limit: '2' });
      expect(firstPage.runs.map((entry) => [entry.runId, entry.runNumber])).toEqual([
        ['r-3', 3],
        ['r-2', 2],
      ]);
      expect(firstPage.nextCursor).toBe('2');

      const secondPage = await listRunHistory(deps, {
        graphId: 'graph-1',
        cursor: firstPage.nextCursor,
        limit: '2',
      });
      expect(secondPage.runs.map((entry) => [entry.runId, entry.runNumber])).toEqual([
        ['r-1', 1],
      ]);

      // No run is repeated across the pages and none is missing: the union is the whole set,
      // each run exactly once, in the order the unfiltered list gives.
      const paged = [...firstPage.runs, ...secondPage.runs].map((entry) => entry.runId);
      const whole = await listRunHistory(deps, { graphId: 'graph-1', limit: '10' });
      expect(paged).toEqual(whole.runs.map((entry) => entry.runId));
      expect(new Set(paged).size).toBe(paged.length);
      expect(whole.runs.map((entry) => entry.runNumber)).toEqual([3, 2, 1]);
    });
  });
});

/**
 * The history status must be the derived run status, not the stored column — and it must be
 * derived the way the detail view derives it.
 *
 * A run parked on a checkpoint keeps its inserted `queued` in `runs.status` (the column only
 * records terminal transitions). Showing that stale value beside a `1 处待拍板` badge told
 * the operator "排队中" while a human decision was actually needed.
 *
 * The two cases below are the places the event-only derivation drifted from `buildRunView`:
 * a step's terminal event lands under the artifact it fills, and a rejection re-opens the same
 * checkpoint as a new attempt while the old decision row survives.
 */
describe('listRunHistory status', () => {
  it('reports a stored-queued run with an unanswered checkpoint as waiting_approval', async () => {
    await withDb(async (db, sqlClient) => {
      const graph = {
        graphId: 'graph-1',
        version: 1,
        blackboardSchemaVersion: 1,
        nodes: [
          {
            id: 'step-1',
            nodeType: 'step',
            label: '改写',
            kind: 'skill',
            executionTier: 'fast',
            skillRef: { skillId: 'x', skillVersion: '1' },
            inputs: [],
            outputs: [],
            config: {},
            budget: { maxTokens: 1 },
          },
        ],
        edges: [],
      };
      await insertRun(sqlClient, {
        id: 'r-1',
        workspaceId: 'ws-1',
        graphId: 'graph-1',
        status: 'queued',
        createdAt: '2026-01-01T00:00:00.500000Z',
        graphSnapshot: graph,
      });

      const deps = {
        config: { workspaceId: 'ws-1' },
        db,
        eventBus: {
          replayAfterSeq: async () => [
            { runId: 'r-1', nodeId: 'step-1', attempt: 1, seq: 1, kind: 'checkpoint_waiting', payload: {}, ts: 1 },
          ],
        },
      } as unknown as Dependencies;

      const response = await listRunHistory(deps, { graphId: 'graph-1', limit: '10' });
      const entry = response.runs[0]!;
      expect(entry.status).toBe('waiting_approval');
      // The badge and the status come from the same source, so they can no longer disagree.
      expect(entry.pendingApprovals).toBe(1);
    });
  });

  /**
   * A step with no terminal event of its own is as finished as the artifact it produced.
   *
   * The interpreter emits `artifact_ready` under the *artifact node* the step fills, never
   * under the step. Deriving every node from its own events left the step `running`, and the
   * run badge then read “运行中” for a run the detail view already showed as `succeeded`.
   */
  it('reads a step as finished when only its produced artifact went terminal', async () => {
    await withDb(async (db, sqlClient) => {
      await insertRun(sqlClient, {
        id: 'r-1',
        workspaceId: 'ws-1',
        graphId: 'graph-1',
        status: 'queued',
        createdAt: '2026-01-01T00:00:00.500000Z',
        graphSnapshot: stepAndArtifactGraph(),
      });

      const deps = {
        config: { workspaceId: 'ws-1' },
        db,
        eventBus: {
          replayAfterSeq: async () => [
            event(1, 'step-1', 'node_started'),
            event(2, 'art-1', 'artifact_ready'),
          ],
        },
      } as unknown as Dependencies;

      const entry = (await listRunHistory(deps, { graphId: 'graph-1', limit: '10' })).runs[0]!;
      expect(entry.status).toBe('succeeded');
      expect(entry.pendingApprovals).toBe(0);
    });
  });

  /**
   * A rejected checkpoint's re-open is pending, however many decisions its earlier attempt
   * collected.
   *
   * The approval row from attempt 1 stayed in the table, and matching on the node id alone
   * read the fresh attempt-2 wait as answered: the run reported `succeeded` while
   * `pendingApprovals` still counted one. Both have to key on (node, attempt), like
   * `GET /approvals/pending` already does.
   */
  it('keeps a rejected-then-reopened checkpoint waiting, not succeeded', async () => {
    await withDb(async (db, sqlClient) => {
      await insertRun(sqlClient, {
        id: 'r-1',
        workspaceId: 'ws-1',
        graphId: 'graph-1',
        status: 'running',
        createdAt: '2026-01-01T00:00:00.500000Z',
        graphSnapshot: stepAndArtifactGraph(),
      });
      await insertApproval(sqlClient, {
        runId: 'r-1',
        nodeId: 'art-1',
        attempt: 1,
        decision: 'reject',
      });

      const deps = {
        config: { workspaceId: 'ws-1' },
        db,
        eventBus: {
          replayAfterSeq: async () => [
            event(1, 'step-1', 'node_started', 1),
            event(2, 'art-1', 'artifact_ready', 1),
            event(3, 'art-1', 'checkpoint_waiting', 1),
            event(4, 'art-1', 'node_failed', 1, { reason: 'rejected' }),
            event(5, 'step-1', 'node_started', 2),
            event(6, 'art-1', 'artifact_ready', 2),
            event(7, 'art-1', 'checkpoint_waiting', 2),
          ],
        },
      } as unknown as Dependencies;

      const entry = (await listRunHistory(deps, { graphId: 'graph-1', limit: '10' })).runs[0]!;
      expect(entry.status).toBe('waiting_approval');
      expect(entry.pendingApprovals).toBe(1);
    });
  });

  it('drops a checkpoint resolved in place (checkpointId) from the history pending count', async () => {
    await withDb(async (db, sqlClient) => {
      await insertRun(sqlClient, {
        id: 'r-1',
        workspaceId: 'ws-1',
        graphId: 'graph-1',
        status: 'running',
        createdAt: '2026-01-01T00:00:00.500000Z',
        graphSnapshot: stepOnlyGraph(),
      });
      const deps = {
        config: { workspaceId: 'ws-1' },
        db,
        eventBus: {
          replayAfterSeq: async () => [
            event(1, 'step-1', 'node_started'),
            event(2, 'step-1', 'checkpoint_waiting', 1, {
              checkpointId: 'cp-1',
              checkpointKind: 'local_network_access',
            }),
            event(3, 'step-1', 'checkpoint_resolved', 1, {
              checkpointId: 'cp-1',
              checkpointKind: 'local_network_access',
              decision: 'allow_once',
              nodeId: 'step-1',
              attempt: 1,
            }),
          ],
        },
      } as unknown as Dependencies;

      const entry = (await listRunHistory(deps, { graphId: 'graph-1', limit: '10' })).runs[0]!;
      expect(entry.pendingApprovals).toBe(0);
      // The step resumed in place, so it is running rather than waiting on a human.
      expect(entry.status).toBe('running');
    });
  });

  it('drops a checkpoint resolved in place matched by node+attempt+kind without a checkpointId', async () => {
    await withDb(async (db, sqlClient) => {
      await insertRun(sqlClient, {
        id: 'r-1',
        workspaceId: 'ws-1',
        graphId: 'graph-1',
        status: 'running',
        createdAt: '2026-01-01T00:00:00.500000Z',
        graphSnapshot: stepOnlyGraph(),
      });
      const deps = {
        config: { workspaceId: 'ws-1' },
        db,
        eventBus: {
          replayAfterSeq: async () => [
            event(1, 'step-1', 'checkpoint_waiting', 1, {
              checkpointId: 'cp-1',
              checkpointKind: 'sensitive_action',
            }),
            event(2, 'step-1', 'checkpoint_resolved', 1, {
              checkpointKind: 'sensitive_action',
              decision: 'cancel',
              nodeId: 'step-1',
              attempt: 1,
            }),
          ],
        },
      } as unknown as Dependencies;

      const entry = (await listRunHistory(deps, { graphId: 'graph-1', limit: '10' })).runs[0]!;
      expect(entry.pendingApprovals).toBe(0);
    });
  });

  it('keeps a newer checkpoint waiting after an earlier checkpoint_resolved', async () => {
    await withDb(async (db, sqlClient) => {
      await insertRun(sqlClient, {
        id: 'r-1',
        workspaceId: 'ws-1',
        graphId: 'graph-1',
        status: 'running',
        createdAt: '2026-01-01T00:00:00.500000Z',
        graphSnapshot: stepOnlyGraph(),
      });
      const deps = {
        config: { workspaceId: 'ws-1' },
        db,
        eventBus: {
          replayAfterSeq: async () => [
            event(1, 'step-1', 'checkpoint_waiting', 1, {
              checkpointId: 'cp-1',
              checkpointKind: 'local_network_access',
            }),
            event(2, 'step-1', 'checkpoint_resolved', 1, {
              checkpointId: 'cp-1',
              checkpointKind: 'local_network_access',
              decision: 'allow_once',
              nodeId: 'step-1',
              attempt: 1,
            }),
            event(3, 'step-1', 'checkpoint_waiting', 1, {
              checkpointId: 'cp-2',
              checkpointKind: 'local_network_access',
            }),
          ],
        },
      } as unknown as Dependencies;

      const entry = (await listRunHistory(deps, { graphId: 'graph-1', limit: '10' })).runs[0]!;
      expect(entry.pendingApprovals).toBe(1);
      expect(entry.status).toBe('waiting_approval');
    });
  });
});

describe('listRunHistory evolutionTriggers (Issue #68)', () => {
  it('counts the run insights that asked for evolution and omits runs without any', async () => {
    await withDb(async (db, sqlClient) => {
      await insertRun(sqlClient, {
        id: 'r-1',
        workspaceId: 'ws-1',
        graphId: 'graph-1',
        status: 'succeeded',
        createdAt: '2026-01-01T00:00:02.000000Z',
      });
      await insertRun(sqlClient, {
        id: 'r-2',
        workspaceId: 'ws-1',
        graphId: 'graph-1',
        status: 'succeeded',
        createdAt: '2026-01-01T00:00:01.000000Z',
      });
      const insertInsight = async (
        id: string,
        runId: string,
        triggerReason: string | null,
      ): Promise<void> => {
        await sqlClient`
          INSERT INTO skill_run_insights (
            id, workspace_id, run_id, node_id, attempt, skill_id, skill_version, outcome,
            trigger_reason, summary, signals
          ) VALUES (
            ${id}, 'ws-1', ${runId}, 's-1', 1, 'writer', '1.0.0', 'succeeded',
            ${triggerReason}, '{}'::jsonb, '{}'::jsonb
          )
        `;
      };
      await insertInsight('i-1', 'r-1', 'tool_error');
      await insertInsight('i-2', 'r-1', 'repeated_mechanical_ops');
      // A recorded insight that triggered nothing must not be counted.
      await insertInsight('i-3', 'r-1', null);
      await insertInsight('i-4', 'r-2', null);

      const response = await listRunHistory(historyDeps(db), { graphId: 'graph-1', limit: '10' });
      expect(response.runs.map((entry) => [entry.runId, entry.evolutionTriggers])).toEqual([
        ['r-1', 2],
        ['r-2', undefined],
      ]);
    });
  });
});

/** A single-step graph, for checkpoint status tests that emit only step-node events. */
function stepOnlyGraph(): GraphIR {
  return {
    graphId: 'graph-1',
    version: 1,
    blackboardSchemaVersion: 1,
    nodes: [
      {
        id: 'step-1',
        nodeType: 'step',
        label: '改写',
        kind: 'skill',
        executionTier: 'fast',
        skillRef: { skillId: 'x', skillVersion: '1' },
        inputs: [],
        outputs: [],
        config: {},
        budget: { maxTokens: 1 },
      },
    ],
    edges: [],
  } as unknown as GraphIR;
}

/** A `step_to_artifact` pair, the shape the interpreter emits its terminal events through. */
function stepAndArtifactGraph(): GraphIR {
  return {
    graphId: 'graph-1',
    version: 1,
    blackboardSchemaVersion: 1,
    nodes: [
      {
        id: 'step-1',
        nodeType: 'step',
        label: '改写',
        kind: 'skill',
        executionTier: 'fast',
        skillRef: { skillId: 'x', skillVersion: '1' },
        inputs: [],
        outputs: [],
        config: {},
        budget: { maxTokens: 1 },
      },
      {
        id: 'art-1',
        nodeType: 'artifact',
        label: '产物',
        dataType: { media: 'markdown', cardinality: 'single' },
      },
    ],
    edges: [
      {
        id: 'e1',
        source: 'step-1',
        target: 'art-1',
        direction: 'step_to_artifact',
        slot: 'out',
        kind: 'data',
      },
    ],
  };
}

function event(
  seq: number,
  nodeId: string,
  kind: string,
  attempt = 1,
  payload: Record<string, unknown> = {},
): Record<string, unknown> {
  return { runId: 'r-1', nodeId, attempt, seq, ts: seq, kind, payload };
}

/**
 * A throwaway schema in the shared test Postgres, so parallel test files never collide.
 * Modelled on `packages/db/src/test-support.ts`; only the two tables this file touches are
 * created rather than the whole migration set.
 */
const DDL = [
  `CREATE TABLE "runs" (
    "id" text PRIMARY KEY NOT NULL,
    "workspace_id" text NOT NULL,
    "graph_id" text NOT NULL,
    "graph_version" integer NOT NULL,
    "graph_snapshot" jsonb NOT NULL,
    "blackboard_snapshot" jsonb NOT NULL,
    "start_node_ids" jsonb,
    "base_run_id" text,
    "trial_scope" jsonb,
    "retry_item_keys" jsonb,
    "frozen_lists" jsonb,
    "model_snapshot" jsonb,
    "mcp_snapshot" jsonb,
    "status" text NOT NULL,
    "favorite" boolean DEFAULT false NOT NULL,
    "locked_at" timestamp with time zone,
    "created_at" timestamp with time zone DEFAULT now() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT now() NOT NULL
  )`,
  `CREATE TABLE "approvals" (
    "run_id" text NOT NULL,
    "node_id" text NOT NULL,
    "item_key" text DEFAULT '' NOT NULL,
    "attempt" integer NOT NULL,
    "decision" text NOT NULL,
    "selected_branch_node_id" text,
    "annotations" text,
    "revision_instruction" text,
    "actor_id" text NOT NULL,
    "idempotency_key" text NOT NULL,
    "artifact_id" text,
    "created_at" timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT "approvals_run_id_node_id_item_key_attempt_pk" PRIMARY KEY("run_id","node_id","item_key","attempt")
  )`,
  // Issue #68: the run-history evolution tag counts these rows' non-null `trigger_reason`.
  `CREATE TABLE "skill_run_insights" (
    "id" text PRIMARY KEY NOT NULL,
    "workspace_id" text NOT NULL,
    "run_id" text NOT NULL,
    "node_id" text NOT NULL,
    "item_key" text DEFAULT '' NOT NULL,
    "attempt" integer NOT NULL,
    "skill_id" text NOT NULL,
    "skill_version" text NOT NULL,
    "variant_id" text,
    "outcome" text NOT NULL,
    "trigger_reason" text,
    "summary" jsonb NOT NULL,
    "signals" jsonb NOT NULL,
    "created_at" timestamp with time zone DEFAULT now() NOT NULL
  )`,
];

type SqlClient = ReturnType<typeof postgres>;

function testDatabaseUrl(): string {
  return (
    process.env.SECONDLOOP_TEST_DATABASE_URL ??
    'postgres://secondloop:secondloop@127.0.0.1:55432/secondloop'
  );
}

async function withDb<T>(run: (db: PgDatabase<any>, sqlClient: SqlClient) => Promise<T>): Promise<T> {
  const schema = `db_test_${randomUUID().replaceAll('-', '')}`;
  const client = postgres(testDatabaseUrl(), { max: 1 });
  try {
    await client.unsafe(`CREATE SCHEMA "${schema}"`);
    await client.unsafe(`SET search_path TO "${schema}"`);
    for (const statement of DDL) await client.unsafe(statement);
    return await run(drizzle(client) as unknown as PgDatabase<any>, client);
  } finally {
    await client.unsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await client.end({ timeout: 5 });
  }
}

function historyDeps(db: PgDatabase<any>): Dependencies {
  return {
    config: { workspaceId: 'ws-1' },
    db,
    eventBus: { replayAfterSeq: async () => [] },
  } as unknown as Dependencies;
}

/**
 * Insert a run with an explicit microsecond `created_at` string, which a JS `Date` cannot
 * express — the whole point of these cases.
 */
async function insertRun(
  sqlClient: SqlClient,
  row: {
    id: string;
    workspaceId: string;
    graphId: string;
    status: string;
    createdAt: string;
    graphSnapshot?: unknown;
  },
): Promise<void> {
  const graph = row.graphSnapshot ?? {
    graphId: row.graphId,
    version: 1,
    blackboardSchemaVersion: 1,
    nodes: [],
    edges: [],
  };
  const blackboard = { version: 1, contentHash: 'h', entries: {}, assetUris: {} };
  await sqlClient`
    INSERT INTO runs (
      id, workspace_id, graph_id, graph_version, graph_snapshot, blackboard_snapshot, status,
      created_at, updated_at
    ) VALUES (
      ${row.id}, ${row.workspaceId}, ${row.graphId}, 1,
      ${JSON.stringify(graph)}::jsonb, ${JSON.stringify(blackboard)}::jsonb, ${row.status},
      ${row.createdAt}::timestamptz, ${row.createdAt}::timestamptz
    )
  `;
}

/** A decision row, which is what makes a `checkpoint_waiting` answered — for one attempt. */
async function insertApproval(
  sqlClient: SqlClient,
  row: { runId: string; nodeId: string; attempt: number; decision: string },
): Promise<void> {
  await sqlClient`
    INSERT INTO approvals (run_id, node_id, attempt, decision, actor_id, idempotency_key)
    VALUES (
      ${row.runId}, ${row.nodeId}, ${row.attempt}, ${row.decision}, 'operator',
      ${`${row.runId}:${row.nodeId}:${row.attempt}`}
    )
  `;
}

