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
    // `runNumber` needs a `count(*)` read up front. That query is the only `select()` here
    // that passes a column map, so its presence distinguishes it from the page load and the
    // per-row approval reads (both of which call `select()` with no arguments).
    const countChain = {
      from: () => countChain,
      where: () => Promise.resolve([{ total }]),
    };
    return {
      config: { workspaceId: 'ws-1' },
      db: {
        select: (fields?: unknown) => (fields === undefined ? chain : countChain),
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
 * `runNumber` has to be the workflow-wide ordinal, continuous across pages.
 *
 * The top bar and the history menu name a run by it, so an off-by-one or a per-page restart
 * would make two different runs answer to the same label.
 */
describe('listRunHistory runNumber', () => {
  function row(id: string, createdAt: string): Record<string, unknown> {
    return {
      id,
      graphId: 'graph-1',
      status: 'succeeded',
      createdAt: new Date(createdAt),
      updatedAt: new Date(createdAt),
      graphSnapshot: { graphId: 'graph-1', version: 1, blackboardSchemaVersion: 1, nodes: [], edges: [] },
      blackboardSnapshot: { version: 1, contentHash: 'h', entries: {}, assetUris: {} },
    };
  }

  // Five runs a second apart, so each has a distinct `createdAt`. `all` is the whole
  // workflow regardless of any status filter; the caller passes only the page rows.
  const all = [
    row('r-1', '2026-01-01T00:00:01Z'),
    row('r-2', '2026-01-01T00:00:02Z'),
    row('r-3', '2026-01-01T00:00:03Z'),
    row('r-4', '2026-01-01T00:00:04Z'),
    row('r-5', '2026-01-01T00:00:05Z'),
  ];

  // The per-row count query is not executed as SQL; instead we read the `createdAt` Date it
  // bound (the row whose ordinal is being computed) and count the full workflow's runs at or
  // before it — exactly `count(createdAt <= row.createdAt)` with the status filter ignored.
  function extractCutoff(condition: unknown): Date {
    let found: Date | undefined;
    const visit = (node: unknown): void => {
      if (found !== undefined || node === null || typeof node !== 'object') return;
      if (node instanceof Date) {
        found = node;
        return;
      }
      const chunks = (node as { queryChunks?: unknown[] }).queryChunks;
      if (Array.isArray(chunks)) {
        for (const chunk of chunks) visit(chunk);
        return;
      }
      const value = (node as { value?: unknown }).value;
      if (value instanceof Date) found = value;
    };
    visit(condition);
    if (found === undefined) throw new Error('count condition bound no createdAt');
    return found;
  }

  function depsFor(pageRows: Array<Record<string, unknown>>): Dependencies {
    const pageChain = {
      from: () => pageChain,
      where: () => pageChain,
      orderBy: () => pageChain,
      limit: () => pageChain,
      offset: () => Promise.resolve(pageRows),
      then: (resolve: (value: unknown) => unknown) => Promise.resolve(pageRows).then(resolve),
    };
    const countChain = () => {
      const chain = {
        from: () => chain,
        where: (condition: unknown) => {
          const cutoff = extractCutoff(condition);
          const total = all.filter(
            (entry) => (entry.createdAt as Date).getTime() <= cutoff.getTime(),
          ).length;
          return Promise.resolve([{ total }]);
        },
      };
      return chain;
    };
    return {
      config: { workspaceId: 'ws-1' },
      db: { select: (fields?: unknown) => (fields === undefined ? pageChain : countChain()) },
      eventBus: { replayAfterSeq: async () => [] },
    } as unknown as Dependencies;
  }

  it('numbers each run by its true position in the whole workflow', async () => {
    // Newest page of two: r-5, r-4 → ordinals 5, 4.
    const response = await listRunHistory(depsFor([all[4]!, all[3]!]), {
      graphId: 'graph-1',
      limit: '2',
    });

    expect(response.runs.map((entry) => entry.runNumber)).toEqual([5, 4]);
  });

  it('keeps the ordinals continuous on a later page', async () => {
    // Second page (offset 2) holds r-3, r-2 → ordinals 3, 2.
    const response = await listRunHistory(depsFor([all[2]!, all[1]!]), {
      graphId: 'graph-1',
      cursor: '2',
      limit: '2',
    });

    expect(response.runs.map((entry) => entry.runNumber)).toEqual([3, 2]);
  });

  it('keeps each run’s true ordinal under a status filter', async () => {
    // Only some runs match the filter, so this page is r-5, r-3. Their true positions are
    // 5 and 3 — not the 5, 4 a total-based count-down produced by counting page position,
    // because r-4 is missing from the filtered page but still part of the workflow.
    const response = await listRunHistory(depsFor([all[4]!, all[2]!]), {
      graphId: 'graph-1',
      status: 'failed',
      limit: '2',
    });

    expect(response.runs.map((entry) => entry.runNumber)).toEqual([5, 3]);
  });
});
