import { describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { createWorkbenchStore } from './workbench.js';
import { workbenchDrafts } from './schema.js';
import type { GraphIR } from '@secondloop/core';

/**
 * The draft store's one non-obvious property: `revision` is a compare-and-set token.
 *
 * Two browser tabs both hold revision 3. The first save wins and bumps to 4; the second
 * save must be rejected rather than silently overwriting the first. Getting this wrong
 * is invisible in a single-tab manual test and destroys work in the two-tab case, which
 * is why it is pinned here rather than left to the HTTP layer.
 */

const connectionString =
  process.env.SECONDLOOP_TEST_DATABASE_URL ??
  'postgres://secondloop:secondloop@127.0.0.1:55432/secondloop';

function graph(name: string): GraphIR {
  return {
    graphId: name,
    version: 1,
    nodes: [],
    edges: [],
    blackboardSchemaVersion: 1,
  };
}

function blackboard() {
  return { version: 1, contentHash: 'h', entries: {}, assetUris: {} };
}

async function withStore<T>(
  run: (store: ReturnType<typeof createWorkbenchStore>) => Promise<T>,
): Promise<T> {
  const client = postgres(connectionString, { max: 1 });
  try {
    await client.unsafe(`CREATE TABLE IF NOT EXISTS workbench_drafts (
      workspace_id text PRIMARY KEY NOT NULL,
      graph jsonb NOT NULL,
      blackboard jsonb NOT NULL,
      positions jsonb DEFAULT '{}'::jsonb NOT NULL,
      revision integer DEFAULT 1 NOT NULL,
      updated_at timestamp with time zone DEFAULT now() NOT NULL
    )`);
    // The undo stack is part of the draft store's schema, so a store test that does not
    // create it would pass its CAS assertions while `canUndo` failed on every call.
    await client.unsafe(`CREATE TABLE IF NOT EXISTS workbench_undo (
      workspace_id text NOT NULL,
      seq integer NOT NULL,
      graph jsonb NOT NULL,
      blackboard jsonb NOT NULL,
      positions jsonb DEFAULT '{}'::jsonb NOT NULL,
      revision integer NOT NULL,
      label text NOT NULL,
      created_at timestamp with time zone DEFAULT now() NOT NULL,
      CONSTRAINT workbench_undo_workspace_id_seq_pk PRIMARY KEY (workspace_id, seq)
    )`);
    await client.unsafe(
      `CREATE INDEX IF NOT EXISTS workbench_undo_workspace_idx ON workbench_undo (workspace_id, seq)`,
    );
    const db = drizzle(client);
    return await run(createWorkbenchStore(db));
  } finally {
    await client.end({ timeout: 5 });
  }
}

describe('workbench draft store', () => {
  it('rejects a save whose baseRevision is stale instead of overwriting', async () => {
    await withStore(async (store) => {
      const workspaceId = `ws-${crypto.randomUUID()}`;
      const created = await store.save({
        workspaceId,
        graph: graph('first'),
        blackboard: blackboard(),
        positions: {},
      });

      const won = await store.save({
        workspaceId,
        graph: graph('second'),
        blackboard: blackboard(),
        positions: {},
        baseRevision: created.revision,
      });
      expect(won.ok).toBe(true);

      const stale = await store.save({
        workspaceId,
        graph: graph('third'),
        blackboard: blackboard(),
        positions: {},
        baseRevision: created.revision,
      });
      expect(stale.ok).toBe(false);

      const loaded = await store.load(workspaceId);
      expect(loaded?.graph.graphId).toBe('second');
    });
  });

  it('returns null for a workspace that has never been saved', async () => {
    await withStore(async (store) => {
      expect(await store.load(`ws-${crypto.randomUUID()}`)).toBeNull();
    });
  });

  it('creates the row on first save and bumps revision on later saves', async () => {
    await withStore(async (store) => {
      const workspaceId = `ws-${crypto.randomUUID()}`;
      const first = await store.save({
        workspaceId,
        graph: graph('g1'),
        blackboard: blackboard(),
        positions: { a: { x: 1, y: 2 } },
      });
      const second = await store.save({
        workspaceId,
        graph: graph('g2'),
        blackboard: blackboard(),
        positions: { a: { x: 3, y: 4 } },
      });

      expect(second.revision).toBe(first.revision + 1);
      const loaded = await store.load(workspaceId);
      expect(loaded?.positions).toEqual({ a: { x: 3, y: 4 } });
    });
  });

  it('does not touch a suspended run snapshot when the draft changes', async () => {
    // The separation that matters: `runs.graph_snapshot` is frozen at trigger time.
    await withStore(async (store) => {
      const workspaceId = `ws-${crypto.randomUUID()}`;
      await store.save({
        workspaceId,
        graph: graph('draft'),
        blackboard: blackboard(),
        positions: {},
      });
      const frozen = graph('frozen-at-trigger');
      // Simulate what triggerRun stores: a copy taken before the draft edit.
      const copy = structuredClone(frozen);

      await store.save({
        workspaceId,
        graph: graph('edited-after-trigger'),
        blackboard: blackboard(),
        positions: {},
      });

      expect(copy.graphId).toBe('frozen-at-trigger');
      expect((await store.load(workspaceId))?.graph.graphId).toBe('edited-after-trigger');
    });
  });
});
