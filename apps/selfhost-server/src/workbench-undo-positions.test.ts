import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { drizzle } from 'drizzle-orm/postgres-js';
import type { PgDatabase } from 'drizzle-orm/pg-core';
import postgres from 'postgres';
import { newArtifactNode } from '@secondloop/core';
import type { BlackboardSnapshot, CanvasPositions, GraphIR } from '@secondloop/core';
import { createWorkbenchStore } from '@secondloop/db';
import type { Dependencies } from './deps.js';
import { createApiRoutes } from './routes.js';
import { undoDraft } from './workbench-routes.js';

/**
 * Issue #120 WP1: undo/redo must return the restored canvas positions.
 *
 * `workbench_undo` already stores whole snapshots including `positions`, and the store
 * already restores them, but the routes dropped the field on the way out. Without it the
 * canvas kept showing its pre-undo layout until a refresh, and a merged
 * "mutate + layout save" could not roll both graph and positions back in one step.
 */

const WORKBENCH_DDL = [
  `CREATE TABLE "workbench_drafts" (
    "workspace_id" text NOT NULL,
    "graph_id" text NOT NULL,
    "graph" jsonb NOT NULL,
    "blackboard" jsonb NOT NULL,
    "positions" jsonb DEFAULT '{}'::jsonb NOT NULL,
    "revision" integer DEFAULT 1 NOT NULL,
    "undo_seq" integer DEFAULT 0 NOT NULL,
    "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT "workbench_drafts_workspace_id_graph_id_pk" PRIMARY KEY("workspace_id","graph_id")
  )`,
  `CREATE TABLE "workbench_undo" (
    "workspace_id" text NOT NULL,
    "graph_id" text NOT NULL,
    "seq" integer NOT NULL,
    "graph" jsonb NOT NULL,
    "blackboard" jsonb NOT NULL,
    "positions" jsonb DEFAULT '{}'::jsonb NOT NULL,
    "revision" integer NOT NULL,
    "label" text NOT NULL,
    "created_at" timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT "workbench_undo_workspace_id_graph_id_seq_pk" PRIMARY KEY("workspace_id","graph_id","seq")
  )`,
];

const WS = 'ws-test';
const GRAPH_ID = 'graph-undo-positions';
const EMPTY_BB: BlackboardSnapshot = { version: 1, contentHash: 'h', entries: {}, assetUris: {} };

function testDatabaseUrl(): string {
  return (
    process.env.SECONDLOOP_TEST_DATABASE_URL ??
    'postgres://secondloop:secondloop@127.0.0.1:55432/secondloop'
  );
}

async function withDb<T>(run: (db: PgDatabase<any>) => Promise<T>): Promise<T> {
  const schema = `workbench_undo_positions_${randomUUID().replaceAll('-', '')}`;
  const client = postgres(testDatabaseUrl(), { max: 1 });
  try {
    await client.unsafe(`CREATE SCHEMA "${schema}"`);
    await client.unsafe(`SET search_path TO "${schema}"`);
    for (const statement of WORKBENCH_DDL) await client.unsafe(statement);
    return await run(drizzle(client) as unknown as PgDatabase<any>);
  } finally {
    await client.unsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await client.end({ timeout: 5 });
  }
}

function emptyDb() {
  const chain = {
    from: () => chain,
    where: () => chain,
    limit: async () => [],
    orderBy: () => chain,
    then: (resolve: (rows: unknown[]) => unknown) => Promise.resolve([]).then(resolve),
  };
  return { select: () => chain } as unknown as Dependencies['db'];
}

function graphWith(ids: readonly string[]): GraphIR {
  return {
    graphId: GRAPH_ID,
    version: 1,
    blackboardSchemaVersion: 1,
    nodes: ids.map((id) => newArtifactNode({ id, label: id, media: 'markdown' })),
    edges: [],
  };
}

function harness(workbench: Dependencies['workbench']) {
  const deps = {
    config: {
      workspaceId: WS,
      signingSecret: 'secret',
      skillsRoot: '/tmp/no-skills',
      actorId: 'operator',
      llm: { baseUrl: '', apiKey: '', defaultModel: 'gpt-4o-mini' },
      imageModel: 'gpt-image-2',
    },
    db: emptyDb(),
    auth: {
      verifyRequest: async () => ({ actorId: 'operator', workspaceId: WS, role: 'owner' }),
    },
    workbench,
    workflows: { latest: async () => null },
    durableRunner: { runner: { sendHumanSignal: async () => {} } },
    sandbox: { abortJob: async () => {}, killJob: async () => {} },
    repository: { getActiveJobId: async () => null },
  } as unknown as Dependencies;
  return createApiRoutes(deps);
}

function request(method: string, path: string, body: unknown): Request {
  return new Request(`http://127.0.0.1${path}`, {
    method,
    headers: { 'content-type': 'application/json', authorization: 'Bearer test' },
    body: JSON.stringify(body),
  });
}

describe('workbench undo/redo positions passthrough', () => {
  it('returns restored positions on both undo and redo', async () => {
    await withDb(async (db) => {
      const store = createWorkbenchStore(db);
      const beforePositions: CanvasPositions = { a1: { x: 10, y: 20 } };
      const afterPositions: CanvasPositions = { a1: { x: 110, y: 220 } };

      await store.save({
        workspaceId: WS,
        graphId: GRAPH_ID,
        graph: graphWith(['a1']),
        blackboard: EMPTY_BB,
        positions: beforePositions,
      });
      const edited = await store.save({
        workspaceId: WS,
        graphId: GRAPH_ID,
        graph: graphWith(['a1']),
        blackboard: EMPTY_BB,
        positions: afterPositions,
        baseRevision: 1,
        pushUndo: true,
      });
      expect(edited.ok).toBe(true);
      const editedRevision = edited.ok ? edited.revision : 0;

      const app = harness(store);
      const undoResponse = await app.request(
        request('POST', '/workbench/undo', { baseRevision: editedRevision, graphId: GRAPH_ID }),
      );
      expect(undoResponse.status).toBe(200);
      const undone = (await undoResponse.json()) as {
        revision: number;
        positions: CanvasPositions;
        canUndo: boolean;
        canRedo: boolean;
      };
      expect(undone.positions).toEqual(beforePositions);
      expect(undone.canUndo).toBe(false);
      expect(undone.canRedo).toBe(true);

      const redoResponse = await app.request(
        request('POST', '/workbench/redo', { baseRevision: undone.revision, graphId: GRAPH_ID }),
      );
      expect(redoResponse.status).toBe(200);
      const redone = (await redoResponse.json()) as {
        positions: CanvasPositions;
        canUndo: boolean;
        canRedo: boolean;
      };
      expect(redone.positions).toEqual(afterPositions);
      expect(redone.canUndo).toBe(true);
      expect(redone.canRedo).toBe(false);
    });
  });

  it('merges mutate(pushUndo:true) + PUT(pushUndo:false) into one undo step for graph and positions', async () => {
    await withDb(async (db) => {
      const store = createWorkbenchStore(db);
      const beforePositions: CanvasPositions = { a1: { x: 10, y: 20 } };
      const tidiedPositions: CanvasPositions = { a1: { x: 100, y: 200 }, a2: { x: 300, y: 400 } };

      const seeded = await store.save({
        workspaceId: WS,
        graphId: GRAPH_ID,
        graph: graphWith(['a1']),
        blackboard: EMPTY_BB,
        positions: beforePositions,
      });
      expect(seeded.ok).toBe(true);
      const app = harness(store);

      const mutateResponse = await app.request(
        request('POST', '/workbench/mutations', {
          mutations: [
            {
              kind: 'addArtifact',
              node: newArtifactNode({ id: 'a2', label: 'a2', media: 'markdown' }),
            },
          ],
          baseRevision: 1,
          graphId: GRAPH_ID,
        }),
      );
      expect(mutateResponse.status).toBe(200);
      const mutated = (await mutateResponse.json()) as {
        revision: number;
        graph: GraphIR;
        blackboard: BlackboardSnapshot;
      };
      expect(mutated.graph.nodes.map((node) => node.id)).toEqual(['a1', 'a2']);

      const saveResponse = await app.request(
        request('PUT', '/workbench', {
          graph: mutated.graph,
          blackboard: mutated.blackboard,
          positions: tidiedPositions,
          baseRevision: mutated.revision,
          graphId: GRAPH_ID,
          pushUndo: false,
        }),
      );
      expect(saveResponse.status).toBe(200);
      const saved = (await saveResponse.json()) as { revision: number };

      // One undo must roll back both the added node and the layout written by the
      // follow-up save: the layout save updated the same snapshot row instead of pushing one.
      const undoResponse = await app.request(
        request('POST', '/workbench/undo', { baseRevision: saved.revision, graphId: GRAPH_ID }),
      );
      expect(undoResponse.status).toBe(200);
      const undone = (await undoResponse.json()) as {
        revision: number;
        graph: GraphIR;
        positions: CanvasPositions;
        canUndo: boolean;
        canRedo: boolean;
      };
      expect(undone.graph.nodes.map((node) => node.id)).toEqual(['a1']);
      expect(undone.positions).toEqual(beforePositions);
      expect(undone.canUndo).toBe(false);
      expect(undone.canRedo).toBe(true);

      // Redo brings back the same merged state, proving no extra snapshot sits between.
      const redoResponse = await app.request(
        request('POST', '/workbench/redo', { baseRevision: undone.revision, graphId: GRAPH_ID }),
      );
      expect(redoResponse.status).toBe(200);
      const redone = (await redoResponse.json()) as {
        graph: GraphIR;
        positions: CanvasPositions;
      };
      expect(redone.graph.nodes.map((node) => node.id)).toEqual(['a1', 'a2']);
      expect(redone.positions).toEqual(tidiedPositions);
    });
  });

  it('tolerates a legacy undo snapshot with no positions field', async () => {
    const legacyRestored = {
      graph: graphWith(['a1']),
      blackboard: EMPTY_BB,
      revision: 3,
    };
    const deps = {
      config: { workspaceId: WS },
      workbench: {
        load: async () => ({
          graph: graphWith(['a1']),
          blackboard: EMPTY_BB,
          positions: {},
          revision: 2,
        }),
        undo: async () => ({
          ok: true as const,
          revision: 3,
          canUndo: false,
          canRedo: true,
          restored: legacyRestored,
        }),
      },
    } as unknown as Dependencies;

    const result = await undoDraft(deps, 2, GRAPH_ID);
    // A legacy snapshot with no positions must stay undefined (not `{}`), so the client keeps
    // its on-screen coordinates instead of resetting every card to the fallback grid (P2-3).
    expect((result as unknown as { positions?: CanvasPositions }).positions).toBeUndefined();
  });
});
