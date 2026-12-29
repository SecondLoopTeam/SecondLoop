import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { drizzle } from 'drizzle-orm/postgres-js';
import type { PgDatabase } from 'drizzle-orm/pg-core';
import postgres from 'postgres';
import { createLocalStorage } from '@secondloop/adapters-selfhost';
import type { Dependencies } from './deps.js';
import { createApiRoutes } from './routes.js';
import { deleteRunCascade } from './run-cleanup.js';

/**
 * The one run cascade (Issue #52).
 *
 * A run owns rows across seven tables, storage objects under both the workspace and legacy
 * key prefixes, and a host workdir. These cases drive the real Postgres schema (an isolated
 * `db_test_*` schema), a real local storage root and a real workdir, so the assertion covers
 * what the per-run DELETE, the workflow delete and the retention sweep all rely on: after the
 * cascade, nothing is left behind, and a locked run is refused rather than half-deleted.
 */

type SqlClient = ReturnType<typeof postgres>;

function testDatabaseUrl(): string {
  return (
    process.env.SECONDLOOP_TEST_DATABASE_URL ??
    'postgres://secondloop:secondloop@127.0.0.1:55432/secondloop'
  );
}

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
  `CREATE TABLE "canvas_events" (
    "run_id" text NOT NULL, "seq" integer NOT NULL, "node_id" text NOT NULL,
    "attempt" integer NOT NULL, "ts" bigint NOT NULL, "kind" text NOT NULL,
    "payload" jsonb NOT NULL, PRIMARY KEY ("run_id", "seq")
  )`,
  `CREATE TABLE "artifacts" (
    "id" text PRIMARY KEY NOT NULL, "workspace_id" text NOT NULL, "run_id" text NOT NULL,
    "node_id" text NOT NULL, "attempt" integer NOT NULL, "input_hash" text NOT NULL,
    "type" text NOT NULL, "summary" text NOT NULL, "storage_uri" text NOT NULL,
    "size_bytes" bigint NOT NULL, "manifest_uri" text, "preview_meta" jsonb,
    "origin" text DEFAULT 'run' NOT NULL,
    "item_key" text DEFAULT '' NOT NULL,
    "items" jsonb,
    "partial" boolean DEFAULT false NOT NULL,
    "invalidated" boolean DEFAULT false NOT NULL,
    "created_at" timestamp with time zone DEFAULT now() NOT NULL
  )`,
  `CREATE TABLE "sandbox_results" (
    "run_id" text NOT NULL, "node_id" text NOT NULL, "attempt" integer NOT NULL,
    "idempotency_key" text NOT NULL, "status" text NOT NULL, "artifacts" jsonb DEFAULT '[]' NOT NULL,
    "usage" jsonb, "error" text, "process_summary" jsonb, "logs" text,
    "applied_at" timestamp with time zone DEFAULT now() NOT NULL
  )`,
  `CREATE TABLE "approvals" (
    "run_id" text NOT NULL, "node_id" text NOT NULL, "attempt" integer NOT NULL,
    "decision" text NOT NULL, "selected_branch_node_id" text, "annotations" text,
    "revision_instruction" text, "actor_id" text NOT NULL, "idempotency_key" text NOT NULL, "artifact_id" text,
    "created_at" timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT "approvals_pk" PRIMARY KEY ("run_id", "node_id", "attempt")
  )`,
  `CREATE TABLE "active_jobs" (
    "run_id" text NOT NULL, "node_id" text NOT NULL, "attempt" integer NOT NULL,
    "job_id" text NOT NULL, "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
    PRIMARY KEY ("run_id", "node_id")
  )`,
  `CREATE TABLE "skill_run_insights" (
    "id" text PRIMARY KEY NOT NULL, "workspace_id" text NOT NULL, "run_id" text NOT NULL,
    "node_id" text NOT NULL, "attempt" integer NOT NULL, "skill_id" text NOT NULL,
    "skill_version" text NOT NULL, "variant_id" text, "outcome" text NOT NULL,
    "trigger_reason" text, "summary" jsonb NOT NULL, "signals" jsonb NOT NULL,
    "created_at" timestamp with time zone DEFAULT now() NOT NULL
  )`,
  // Issue #52 stage B: the per-node auto-release toggle is run-owned, so the cascade must
  // clear it (review P2-2) instead of leaving rows pointing at a pruned run.
  `CREATE TABLE "run_node_auto_release" (
    "run_id" text NOT NULL, "node_id" text NOT NULL, "enabled" boolean DEFAULT true NOT NULL,
    "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
    PRIMARY KEY ("run_id", "node_id")
  )`,
  `CREATE TABLE "node_executions" (
    "run_id" text NOT NULL, "node_id" text NOT NULL, "state" text NOT NULL,
    "attempt" integer DEFAULT 0 NOT NULL, "patch" jsonb DEFAULT '{}' NOT NULL,
    "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
    PRIMARY KEY ("run_id", "node_id")
  )`,
  `CREATE TABLE "browser_sessions" (
    "id" text PRIMARY KEY NOT NULL, "workspace_id" text NOT NULL,
    "owner_actor_id" text NOT NULL, "profile_id" text, "run_id" text, "node_id" text,
    "attempt" integer, "mode" text NOT NULL, "status" text NOT NULL,
    "provider_kind" text NOT NULL, "provider_session_ref" text NOT NULL,
    "allowed_domains" jsonb DEFAULT '[]'::jsonb NOT NULL, "checkpoint_meta" jsonb,
    "last_activity_at" timestamp with time zone DEFAULT now() NOT NULL,
    "expires_at" timestamp with time zone NOT NULL, "closed_at" timestamp with time zone,
    "created_at" timestamp with time zone DEFAULT now() NOT NULL
  )`,
  // Issue #108 L0: long-term version data is exempt from the run cascade.
  `CREATE TABLE "skill_versions" (
    "id" text PRIMARY KEY NOT NULL, "workspace_id" text NOT NULL, "graph_id" text NOT NULL,
    "node_id" text NOT NULL, "content_hash" text NOT NULL, "parent_version_id" text,
    "status" text DEFAULT 'candidate' NOT NULL, "origin" text DEFAULT 'auto_evolution' NOT NULL, "skill_id" text, "base_skill_version" text,
    "variant" jsonb, "summary" text, "source_proposal_id" text,
    "created_at" timestamp with time zone DEFAULT now() NOT NULL,
    "activated_at" timestamp with time zone, "retired_at" timestamp with time zone
  )`,
  `CREATE TABLE "skill_version_samples" (
    "id" text PRIMARY KEY NOT NULL, "workspace_id" text NOT NULL, "graph_id" text NOT NULL,
    "node_id" text NOT NULL, "content_hash" text, "version_id" text, "run_id" text NOT NULL,
    "item_key" text DEFAULT '' NOT NULL, "attempt" integer NOT NULL,
    "skill_id" text NOT NULL, "skill_version" text NOT NULL, "outcome" text NOT NULL,
    "failure_category" text, "duration_ms" integer, "prompt_tokens" integer,
    "completion_tokens" integer, "sandbox_seconds" double precision,
    "model_calls" integer, "step_count" integer, "retries" integer, "signals" jsonb,
    "created_at" timestamp with time zone DEFAULT now() NOT NULL
  )`,
  `CREATE TABLE "skill_version_pointers" (
    "workspace_id" text NOT NULL, "graph_id" text NOT NULL, "node_id" text NOT NULL,
    "active_version_id" text, "epoch" integer DEFAULT 0 NOT NULL,
    "evolution_frozen_at" timestamp with time zone,
    "evolution_frozen_until" timestamp with time zone, "evolution_frozen_reason" text,
    "rolled_back_to_version_id" text,
    "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT "skill_version_pointers_pk" PRIMARY KEY("workspace_id","graph_id","node_id")
  )`,
  `CREATE TABLE "skill_version_events" (
    "id" text PRIMARY KEY NOT NULL, "workspace_id" text NOT NULL, "graph_id" text NOT NULL,
    "node_id" text NOT NULL, "version_id" text, "baseline_version_id" text,
    "kind" text NOT NULL, "actor" text, "detail" jsonb,
    "created_at" timestamp with time zone DEFAULT now() NOT NULL
  )`,
];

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

const WORKSPACE = 'ws-1';

async function insertRun(
  sqlClient: SqlClient,
  row: { id: string; status?: string; locked?: boolean; favorite?: boolean },
): Promise<void> {
  const graph = { graphId: 'graph-1', version: 1, blackboardSchemaVersion: 1, nodes: [], edges: [] };
  const blackboard = { version: 1, contentHash: 'h', entries: {}, assetUris: {} };
  await sqlClient`
    INSERT INTO runs (id, workspace_id, graph_id, graph_version, graph_snapshot, blackboard_snapshot,
      status, favorite, locked_at)
    VALUES (${row.id}, ${WORKSPACE}, 'graph-1', 1, ${JSON.stringify(graph)}::jsonb,
      ${JSON.stringify(blackboard)}::jsonb, ${row.status ?? 'succeeded'},
      ${row.favorite ?? false}, CASE WHEN ${row.locked === true} THEN now() ELSE NULL END)
  `;
}

async function seedChildRows(sqlClient: SqlClient, runId: string): Promise<void> {
  await sqlClient`INSERT INTO canvas_events (run_id, seq, node_id, attempt, ts, kind, payload)
    VALUES (${runId}, 1, 'n1', 1, 1, 'node_started', '{}'::jsonb)`;
  await sqlClient`INSERT INTO artifacts (id, workspace_id, run_id, node_id, attempt, input_hash, type, summary, storage_uri, size_bytes)
    VALUES (${`a-${runId}`}, ${WORKSPACE}, ${runId}, 'n1', 1, 'h', 'text', 's', 'sl://local/artifacts/x', 3)`;
  await sqlClient`INSERT INTO sandbox_results (run_id, node_id, attempt, idempotency_key, status, logs)
    VALUES (${runId}, 'n1', 1, ${`idem-${runId}`}, 'succeeded', 'hello log')`;
  await sqlClient`INSERT INTO approvals (run_id, node_id, attempt, decision, actor_id, idempotency_key)
    VALUES (${runId}, 'n1', 1, 'approve', 'op', ${`appr-${runId}`})`;
  await sqlClient`INSERT INTO active_jobs (run_id, node_id, attempt, job_id)
    VALUES (${runId}, 'n1', 1, ${`${runId}-n1-1-abc`})`;
  await sqlClient`INSERT INTO skill_run_insights (id, workspace_id, run_id, node_id, attempt, skill_id, skill_version, outcome, summary, signals)
    VALUES (${`i-${runId}`}, ${WORKSPACE}, ${runId}, 'n1', 1, 's', '1', 'succeeded', '{}'::jsonb, '{}'::jsonb)`;
  await sqlClient`INSERT INTO node_executions (run_id, node_id, state, attempt)
    VALUES (${runId}, 'n1', 'succeeded', 1)`;
  await sqlClient`INSERT INTO run_node_auto_release (run_id, node_id, enabled)
    VALUES (${runId}, 'n1', true)`;
  await sqlClient`INSERT INTO browser_sessions (id, workspace_id, owner_actor_id, run_id, node_id, attempt, mode, status, provider_kind, provider_session_ref, expires_at)
    VALUES (${`bs-${runId}`}, ${WORKSPACE}, 'op', ${runId}, 'n1', 1, 'automation', 'closed', 'selfhost_playwright', 'ref', now())`;
}

async function countRows(sqlClient: SqlClient, table: string, runId: string): Promise<number> {
  const rows = await sqlClient.unsafe(`SELECT count(*)::int AS n FROM "${table}" WHERE ${table === 'runs' ? 'id' : 'run_id'} = '${runId}'`);
  return Number((rows[0] as unknown as { n: number }).n);
}

/** A deps object good enough for `DELETE /runs/:runId` and `GET /runs/:runId/graph`. */
function routeDeps(db: PgDatabase<any>, storage: unknown, workdirRoot: string): Dependencies {
  return {
    config: {
      workspaceId: WORKSPACE,
      workdirRoot,
      signingSecret: 'secret',
      llm: { baseUrl: '', apiKey: '', defaultModel: 'gpt-4o-mini' },
      imageModel: 'gpt-image-2',
    },
    db,
    storage,
    auth: { verifyRequest: async () => ({ actorId: 'operator' }) },
  } as unknown as Dependencies;
}

const tempDirs: string[] = [];

async function makeStorageAndWorkdir(): Promise<{ storage: unknown; storageRoot: string; workdirRoot: string }> {
  const base = await mkdtemp(join(tmpdir(), 'sl-cleanup-'));
  tempDirs.push(base);
  const storageRoot = join(base, 'storage');
  const workdirRoot = join(base, 'workdirs');
  await mkdir(storageRoot, { recursive: true });
  await mkdir(workdirRoot, { recursive: true });
  const storage = createLocalStorage({
    storageRoot,
    publicBaseUrl: 'http://127.0.0.1',
    signingSecret: 'secret',
    defaultTtlSec: 60,
  });
  return { storage, storageRoot, workdirRoot };
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
});

describe('deleteRunCascade', () => {
  it('removes every child row, the run row, its objects and its workdir', async () => {
    await withDb(async (db, sqlClient) => {
      const { storage, workdirRoot } = await makeStorageAndWorkdir();
      const typedStorage = storage as ReturnType<typeof createLocalStorage>;
      const runId = 'run-1';
      await insertRun(sqlClient, { id: runId });
      await seedChildRows(sqlClient, runId);

      // Objects under both the new workspace prefix and the legacy layout.
      await typedStorage.putObject(`ws/${WORKSPACE}/runs/${runId}/container.log`, new TextEncoder().encode('a').buffer, 'text/plain');
      await typedStorage.putObject(`artifacts/${runId}/n1/1/out.md`, new TextEncoder().encode('hello').buffer, 'text/markdown');
      // A workdir named with the run id prefix (the sandbox's job-id convention).
      const workdir = join(workdirRoot, `${runId}-n1-1-abc`);
      await mkdir(workdir, { recursive: true });
      await writeFile(join(workdir, 'output.txt'), 'x', 'utf8');

      const result = await deleteRunCascade({ db, storage: typedStorage, workdirRoot }, runId);

      expect(result.runsDeleted).toBe(1);
      expect(result.objectsDeleted).toBe(2);
      expect(result.workdirsDeleted).toBe(1);
      expect(result.bytesFreed).toBeGreaterThanOrEqual(6);

      for (const table of [
        'canvas_events',
        'artifacts',
        'sandbox_results',
        'approvals',
        'active_jobs',
        'browser_sessions',
        'skill_run_insights',
        'node_executions',
        'run_node_auto_release',
        'runs',
      ]) {
        expect(await countRows(sqlClient, table, runId)).toBe(0);
      }
      // Objects and workdir are gone from disk too.
      expect(await typedStorage.listObjects(`ws/${WORKSPACE}/runs/${runId}/`)).toHaveLength(0);
      expect(await typedStorage.listObjects(`artifacts/${runId}/`)).toHaveLength(0);
    });
  });

  it('keeps long-term skill version samples and events while deleting run insights', async () => {
    await withDb(async (db, sqlClient) => {
      const { storage, workdirRoot } = await makeStorageAndWorkdir();
      const typedStorage = storage as ReturnType<typeof createLocalStorage>;
      const runId = 'run-long-term';
      await insertRun(sqlClient, { id: runId });
      await seedChildRows(sqlClient, runId);
      await sqlClient`INSERT INTO skill_versions (id, workspace_id, graph_id, node_id, content_hash, status)
        VALUES ('skv-1', ${WORKSPACE}, 'graph-1', 'n1', 'hash-1', 'active')`;
      await sqlClient`INSERT INTO skill_version_samples (id, workspace_id, graph_id, node_id, content_hash, version_id, run_id, attempt, skill_id, skill_version, outcome, failure_category)
        VALUES ('svs:run-long-term:n1::1', ${WORKSPACE}, 'graph-1', 'n1', 'hash-1', 'skv-1', ${runId}, 1, 's', '1', 'succeeded', 'none')`;
      await sqlClient`INSERT INTO skill_version_pointers (workspace_id, graph_id, node_id, active_version_id, epoch)
        VALUES (${WORKSPACE}, 'graph-1', 'n1', 'skv-1', 2)`;
      await sqlClient`INSERT INTO skill_version_events (id, workspace_id, graph_id, node_id, version_id, kind, actor)
        VALUES ('sve-1', ${WORKSPACE}, 'graph-1', 'n1', 'skv-1', 'registered', 'auto')`;

      const result = await deleteRunCascade({ db, storage: typedStorage, workdirRoot }, runId);
      expect(result.runsDeleted).toBe(1);
      expect(await countRows(sqlClient, 'skill_run_insights', runId)).toBe(0);
      expect(await countRows(sqlClient, 'skill_version_samples', runId)).toBe(1);
      const events = await sqlClient`SELECT count(*)::int AS n FROM skill_version_events`;
      expect(Number((events[0] as unknown as { n: number }).n)).toBe(1);
      const versions = await sqlClient`SELECT count(*)::int AS n FROM skill_versions`;
      expect(Number((versions[0] as unknown as { n: number }).n)).toBe(1);
      const pointers = await sqlClient`SELECT count(*)::int AS n FROM skill_version_pointers`;
      expect(Number((pointers[0] as unknown as { n: number }).n)).toBe(1);
    });
  });

  it('is idempotent: a second cascade over an already-deleted run reports nothing', async () => {
    await withDb(async (db, sqlClient) => {
      const { storage, workdirRoot } = await makeStorageAndWorkdir();
      const typedStorage = storage as ReturnType<typeof createLocalStorage>;
      const runId = 'run-2';
      await insertRun(sqlClient, { id: runId });

      await deleteRunCascade({ db, storage: typedStorage, workdirRoot }, runId);
      const again = await deleteRunCascade({ db, storage: typedStorage, workdirRoot }, runId);
      expect(again).toEqual({ runsDeleted: 0, objectsDeleted: 0, bytesFreed: 0, workdirsDeleted: 0 });
    });
  });
});

describe('DELETE /runs/:runId', () => {
  it('refuses a locked run with 409 and leaves it intact', async () => {
    await withDb(async (db, sqlClient) => {
      const { storage, workdirRoot } = await makeStorageAndWorkdir();
      const runId = 'run-locked';
      await insertRun(sqlClient, { id: runId, locked: true });
      await seedChildRows(sqlClient, runId);
      const app = createApiRoutes(routeDeps(db, storage, workdirRoot));

      const response = await app.request(
        new Request(`http://127.0.0.1/runs/${runId}`, { method: 'DELETE' }),
      );
      expect(response.status).toBe(409);
      const body = (await response.json()) as { error: string };
      expect(body.error).toBe('run_locked');
      expect(await countRows(sqlClient, 'runs', runId)).toBe(1);
      expect(await countRows(sqlClient, 'sandbox_results', runId)).toBe(1);
    });
  });

  it('deletes an unlocked run and returns the deletion stats', async () => {
    await withDb(async (db, sqlClient) => {
      const { storage, workdirRoot } = await makeStorageAndWorkdir();
      const runId = 'run-open';
      await insertRun(sqlClient, { id: runId });
      await seedChildRows(sqlClient, runId);
      const app = createApiRoutes(routeDeps(db, storage, workdirRoot));

      const response = await app.request(
        new Request(`http://127.0.0.1/runs/${runId}`, { method: 'DELETE' }),
      );
      expect(response.status).toBe(200);
      const body = (await response.json()) as { runsDeleted: number };
      expect(body.runsDeleted).toBe(1);
      expect(await countRows(sqlClient, 'runs', runId)).toBe(0);
    });
  });

  it('refuses a non-terminal (running) run with 409 run_active and leaves it intact', async () => {
    // P1-1: a running run still owns a live workdir/container; DELETE must not tear it down.
    await withDb(async (db, sqlClient) => {
      const { storage, workdirRoot } = await makeStorageAndWorkdir();
      const runId = 'run-active';
      await insertRun(sqlClient, { id: runId, status: 'running' });
      await seedChildRows(sqlClient, runId);
      const app = createApiRoutes(routeDeps(db, storage, workdirRoot));

      const response = await app.request(
        new Request(`http://127.0.0.1/runs/${runId}`, { method: 'DELETE' }),
      );
      expect(response.status).toBe(409);
      const body = (await response.json()) as { error: string };
      expect(body.error).toBe('run_active');
      expect(await countRows(sqlClient, 'runs', runId)).toBe(1);
      expect(await countRows(sqlClient, 'sandbox_results', runId)).toBe(1);
    });
  });

  it('answers 404 for a run that does not exist', async () => {
    await withDb(async (db) => {
      const { storage, workdirRoot } = await makeStorageAndWorkdir();
      const app = createApiRoutes(routeDeps(db, storage, workdirRoot));
      const response = await app.request(
        new Request('http://127.0.0.1/runs/nope', { method: 'DELETE' }),
      );
      expect(response.status).toBe(404);
    });
  });
});

describe('GET /runs/:runId/graph', () => {
  it('returns the frozen snapshot read-only', async () => {
    await withDb(async (db, sqlClient) => {
      const { storage, workdirRoot } = await makeStorageAndWorkdir();
      const runId = 'run-graph';
      await insertRun(sqlClient, { id: runId });
      const app = createApiRoutes(routeDeps(db, storage, workdirRoot));

      const response = await app.request(
        new Request(`http://127.0.0.1/runs/${runId}/graph`),
      );
      expect(response.status).toBe(200);
      const body = (await response.json()) as {
        runId: string;
        graphId: string;
        graphVersion: number;
        graph: { graphId: string };
      };
      expect(body.runId).toBe(runId);
      expect(body.graphId).toBe('graph-1');
      expect(body.graphVersion).toBe(1);
      expect(body.graph.graphId).toBe('graph-1');
    });
  });
});

describe('PUT /runs/:runId/favorite', () => {
  async function state(sqlClient: SqlClient, runId: string): Promise<{ favorite: boolean; locked: boolean }> {
    const rows = await sqlClient`SELECT favorite, locked_at FROM runs WHERE id = ${runId}`;
    const row = rows[0] as unknown as { favorite: boolean; locked_at: string | null };
    return { favorite: row.favorite, locked: row.locked_at !== null };
  }

  it('persists favorite and lock, and a lock then blocks DELETE 409 until cleared', async () => {
    await withDb(async (db, sqlClient) => {
      const { storage, workdirRoot } = await makeStorageAndWorkdir();
      const runId = 'run-fav';
      await insertRun(sqlClient, { id: runId });
      const app = createApiRoutes(routeDeps(db, storage, workdirRoot));

      const fav = await app.request(
        new Request(`http://127.0.0.1/runs/${runId}/favorite`, {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ favorite: true }),
        }),
      );
      expect(fav.status).toBe(200);
      expect(((await fav.json()) as { favorite: boolean }).favorite).toBe(true);
      expect((await state(sqlClient, runId)).favorite).toBe(true);

      const lock = await app.request(
        new Request(`http://127.0.0.1/runs/${runId}/favorite`, {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ locked: true }),
        }),
      );
      expect(lock.status).toBe(200);
      expect((await state(sqlClient, runId)).locked).toBe(true);

      const blocked = await app.request(
        new Request(`http://127.0.0.1/runs/${runId}`, { method: 'DELETE' }),
      );
      expect(blocked.status).toBe(409);

      await app.request(
        new Request(`http://127.0.0.1/runs/${runId}/favorite`, {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ locked: false }),
        }),
      );
      const allowed = await app.request(
        new Request(`http://127.0.0.1/runs/${runId}`, { method: 'DELETE' }),
      );
      expect(allowed.status).toBe(200);
    });
  });

  it('rejects a body that names neither favorite nor locked', async () => {
    await withDb(async (db, sqlClient) => {
      const { storage, workdirRoot } = await makeStorageAndWorkdir();
      const runId = 'run-empty';
      await insertRun(sqlClient, { id: runId });
      const app = createApiRoutes(routeDeps(db, storage, workdirRoot));
      const response = await app.request(
        new Request(`http://127.0.0.1/runs/${runId}/favorite`, {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({}),
        }),
      );
      expect(response.status).toBe(400);
    });
  });
});

describe('cross-workspace run subresource scoping', () => {
  it('answers 404 on every /runs/:runId subresource when the run belongs to another workspace', async () => {
    // A guessed run id from another tenant must read exactly like a missing run across the
    // whole subresource surface, not just the three routes previously scoped.
    await withDb(async (db, sqlClient) => {
      const { storage, workdirRoot } = await makeStorageAndWorkdir();
      const graph = { graphId: 'graph-1', version: 1, blackboardSchemaVersion: 1, nodes: [], edges: [] };
      const blackboard = { version: 1, contentHash: 'h', entries: {}, assetUris: {} };
      await sqlClient`INSERT INTO runs (id, workspace_id, graph_id, graph_version, graph_snapshot, blackboard_snapshot, status)
        VALUES ('foreign-run', 'ws-other', 'graph-1', 1, ${JSON.stringify(graph)}::jsonb, ${JSON.stringify(blackboard)}::jsonb, 'succeeded')`;
      const app = createApiRoutes(routeDeps(db, storage, workdirRoot));
      const get = (path: string) => app.request(new Request(`http://127.0.0.1${path}`));

      expect((await get('/runs/foreign-run')).status).toBe(404);
      expect((await get('/runs/foreign-run/graph')).status).toBe(404);
      expect((await get('/runs/foreign-run/events?afterSeq=0')).status).toBe(404);
      expect((await get('/runs/foreign-run/stream?token=x&afterSeq=0')).status).toBe(404);
      expect((await get('/runs/foreign-run/nodes/n1/trace')).status).toBe(404);
      // Deliverables live in `artifact-routes.ts`, not `routes.ts`; both must be scoped too.
      expect((await get('/runs/foreign-run/deliverables')).status).toBe(404);
      expect((await get('/runs/foreign-run/deliverables.zip')).status).toBe(404);

      const favorite = await app.request(
        new Request('http://127.0.0.1/runs/foreign-run/favorite', {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ favorite: true }),
        }),
      );
      expect(favorite.status).toBe(404);

      const approvals = await app.request(
        new Request('http://127.0.0.1/runs/foreign-run/approvals', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ nodeId: 'n1', attempt: 1, decision: 'approve' }),
        }),
      );
      expect(approvals.status).toBe(404);

      expect(
        (
          await app.request(
            new Request('http://127.0.0.1/runs/foreign-run', { method: 'DELETE' }),
          )
        ).status,
      ).toBe(404);

      // Nothing about the foreign run was read or mutated.
      expect(await countRows(sqlClient, 'runs', 'foreign-run')).toBe(1);
    });
  });
});

describe('cross-run / cross-workflow isolation', () => {
  it('deleting run-1 never touches run-10 or run-1-2 objects, workdirs or rows', async () => {
    // P1-5: `run-1` is a strict prefix of `run-10` and `run-1-2`. The cascade must scope both
    // its storage prefixes and its workdir job ids so a sibling is left wholly intact.
    await withDb(async (db, sqlClient) => {
      const { storage, workdirRoot } = await makeStorageAndWorkdir();
      const typedStorage = storage as ReturnType<typeof createLocalStorage>;
      const siblingIds = ['run-10', 'run-1-2'];
      for (const id of ['run-1', ...siblingIds]) {
        await insertRun(sqlClient, { id });
        await seedChildRows(sqlClient, id);
        await typedStorage.putObject(
          `artifacts/${id}/n1/1/out.md`,
          new TextEncoder().encode('x').buffer,
          'text/markdown',
        );
        const dir = join(workdirRoot, `${id}-n1-1-abc`);
        await mkdir(dir, { recursive: true });
        await writeFile(join(dir, 'o.txt'), 'x', 'utf8');
      }

      const result = await deleteRunCascade(
        { db, storage: typedStorage, workdirRoot },
        'run-1',
      );
      expect(result.runsDeleted).toBe(1);
      expect((await typedStorage.listObjects('artifacts/run-1/'))).toHaveLength(0);

      const { stat } = await import('node:fs/promises');
      for (const id of siblingIds) {
        expect(await countRows(sqlClient, 'runs', id)).toBe(1);
        expect(await countRows(sqlClient, 'sandbox_results', id)).toBe(1);
        expect(await countRows(sqlClient, 'browser_sessions', id)).toBe(1);
        expect(await typedStorage.listObjects(`artifacts/${id}/`)).toHaveLength(1);
        const kept = await stat(join(workdirRoot, `${id}-n1-1-abc`))
          .then(() => true)
          .catch(() => false);
        expect(kept).toBe(true);
      }
    });
  });
});

describe('DELETE /workflows/:graphId', () => {
  it('cascades every run under the workflow before removing it', async () => {
    await withDb(async (db, sqlClient) => {
      const { storage, workdirRoot } = await makeStorageAndWorkdir();
      const graph = { graphId: 'graph-w', version: 1, blackboardSchemaVersion: 1, nodes: [], edges: [] };
      const blackboard = { version: 1, contentHash: 'h', entries: {}, assetUris: {} };
      await sqlClient`INSERT INTO runs (id, workspace_id, graph_id, graph_version, graph_snapshot, blackboard_snapshot, status)
        VALUES ('wr-1', ${WORKSPACE}, 'graph-w', 1, ${JSON.stringify(graph)}::jsonb, ${JSON.stringify(blackboard)}::jsonb, 'succeeded')`;
      await seedChildRows(sqlClient, 'wr-1');

      let removed = false;
      const deps = {
        ...routeDeps(db, storage, workdirRoot),
        workflows: {
          async get(_ws: string, graphId: string) {
            return graphId === 'graph-w'
              ? { workspaceId: WORKSPACE, graphId, name: '流程', createdAt: new Date(), updatedAt: new Date(), nodeCount: 0 }
              : null;
          },
          async list() {
            return [];
          },
          async remove() {
            removed = true;
          },
        },
      } as unknown as Dependencies;
      const app = createApiRoutes(deps);

      const response = await app.request(
        new Request('http://127.0.0.1/workflows/graph-w', { method: 'DELETE' }),
      );
      expect(response.status).toBe(200);
      expect(removed).toBe(true);
      expect(await countRows(sqlClient, 'runs', 'wr-1')).toBe(0);
      expect(await countRows(sqlClient, 'sandbox_results', 'wr-1')).toBe(0);
    });
  });

  it("does not touch another workflow's runs", async () => {
    // P1-5: the cascade filters by the deleted graphId; a run under a different workflow in
    // the same workspace must survive untouched.
    await withDb(async (db, sqlClient) => {
      const { storage, workdirRoot } = await makeStorageAndWorkdir();
      const graph = { graphId: 'graph-w', version: 1, blackboardSchemaVersion: 1, nodes: [], edges: [] };
      const blackboard = { version: 1, contentHash: 'h', entries: {}, assetUris: {} };
      const insertRunRow = (id: string, graphId: string) =>
        sqlClient`INSERT INTO runs (id, workspace_id, graph_id, graph_version, graph_snapshot, blackboard_snapshot, status)
          VALUES (${id}, ${WORKSPACE}, ${graphId}, 1, ${JSON.stringify(graph)}::jsonb, ${JSON.stringify(blackboard)}::jsonb, 'succeeded')`;
      await insertRunRow('wr-doomed', 'graph-w');
      await insertRunRow('wr-kept', 'graph-other');
      await seedChildRows(sqlClient, 'wr-doomed');
      await seedChildRows(sqlClient, 'wr-kept');

      const deps = {
        ...routeDeps(db, storage, workdirRoot),
        workflows: {
          async get(_ws: string, graphId: string) {
            return graphId === 'graph-w'
              ? { workspaceId: WORKSPACE, graphId, name: '流程', createdAt: new Date(), updatedAt: new Date(), nodeCount: 0 }
              : null;
          },
          async list() {
            return [];
          },
          async remove() {},
        },
      } as unknown as Dependencies;
      const app = createApiRoutes(deps);

      const response = await app.request(
        new Request('http://127.0.0.1/workflows/graph-w', { method: 'DELETE' }),
      );
      expect(response.status).toBe(200);
      expect(await countRows(sqlClient, 'runs', 'wr-doomed')).toBe(0);
      expect(await countRows(sqlClient, 'runs', 'wr-kept')).toBe(1);
      expect(await countRows(sqlClient, 'sandbox_results', 'wr-kept')).toBe(1);
    });
  });
});
