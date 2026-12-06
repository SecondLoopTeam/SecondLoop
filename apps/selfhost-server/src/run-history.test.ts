import { describe, expect, it } from 'vitest';
import type { BlackboardSnapshot, GraphIR } from '@secondloop/core';
import type { Dependencies } from './deps.js';
import { describeEntry, listRunHistory } from './run-history.js';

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
});


/**
 * The cursor has to reach the query, not just the cursor arithmetic.
 *
 * `nextCursor` was computed as `offset + limit` while the query ignored `offset`, so every
 * "load more" re-read the newest rows: the client appended the same runs again, the cursor
 * kept climbing, and the list could never scroll back past the first page.
 */
describe('listRunHistory paging', () => {
  function depsFor(rows: Array<Record<string, unknown>>, seen: { offset?: number }): Dependencies {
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
    return {
      config: { workspaceId: 'ws-1' },
      db: { select: () => chain },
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
