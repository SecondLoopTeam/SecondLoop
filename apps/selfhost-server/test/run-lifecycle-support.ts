import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { drizzle } from 'drizzle-orm/postgres-js';
import type { PgDatabase } from 'drizzle-orm/pg-core';
import postgres from 'postgres';
import { createLocalStorage } from '@secondloop/adapters-selfhost';

/**
 * Shared Postgres + storage fixture for the Issue #52 run-lifecycle tests.
 *
 * Each test file gets its own throwaway `db_test_*` schema seeded from this DDL (the real
 * cascade touches every child table, so a partial schema would fail on a missing relation),
 * and its own temporary storage/workdir roots. This is support code, not a test: it lives
 * under `test/` so vitest does not try to run it.
 */

export type SqlClient = ReturnType<typeof postgres>;

export function testDatabaseUrl(): string {
  return (
    process.env.SECONDLOOP_TEST_DATABASE_URL ??
    'postgres://secondloop:secondloop@127.0.0.1:55432/secondloop'
  );
}

export const DDL = [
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
    "attempt" integer NOT NULL, "item_key" text, "ts" bigint NOT NULL, "kind" text NOT NULL,
    "payload" jsonb NOT NULL, PRIMARY KEY ("run_id", "seq")
  )`,
  `CREATE TABLE "artifacts" (
    "id" text PRIMARY KEY NOT NULL, "workspace_id" text NOT NULL, "run_id" text NOT NULL,
    "node_id" text NOT NULL, "attempt" integer NOT NULL, "input_hash" text NOT NULL,
    "type" text NOT NULL, "summary" text NOT NULL, "storage_uri" text NOT NULL,
    "size_bytes" bigint NOT NULL, "manifest_uri" text, "preview_meta" jsonb,
    "origin" text DEFAULT 'run' NOT NULL,
    "item_key" text DEFAULT '' NOT NULL, "items" jsonb, "partial" boolean DEFAULT false NOT NULL,
    "invalidated" boolean DEFAULT false NOT NULL,
    "created_at" timestamp with time zone DEFAULT now() NOT NULL
  )`,
  // Matches `artifacts_cache_idx` in packages/db/src/schema.ts / migration 0035: a NON-unique
  // partial index over currently valid rows (artifacts are immutable per id).
  `CREATE INDEX "artifacts_cache_idx" ON "artifacts" ("workspace_id", "input_hash") WHERE "invalidated" = false`,
  `CREATE TABLE "sandbox_results" (
    "run_id" text NOT NULL, "node_id" text NOT NULL, "item_key" text DEFAULT '' NOT NULL, "attempt" integer NOT NULL,
    "idempotency_key" text NOT NULL, "status" text NOT NULL, "artifacts" jsonb DEFAULT '[]' NOT NULL,
    "usage" jsonb, "error" text, "process_summary" jsonb, "logs" text,
    "applied_at" timestamp with time zone DEFAULT now() NOT NULL
  )`,
  `CREATE TABLE "approvals" (
    "run_id" text NOT NULL, "node_id" text NOT NULL, "item_key" text DEFAULT '' NOT NULL, "attempt" integer NOT NULL,
    "decision" text NOT NULL, "selected_branch_node_id" text, "annotations" text,
    "revision_instruction" text, "actor_id" text NOT NULL, "idempotency_key" text NOT NULL, "artifact_id" text,
    "created_at" timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT "approvals_pk" PRIMARY KEY ("run_id", "node_id", "item_key", "attempt")
  )`,
  `CREATE TABLE "active_jobs" (
    "run_id" text NOT NULL, "node_id" text NOT NULL, "item_key" text DEFAULT '' NOT NULL, "attempt" integer NOT NULL,
    "job_id" text NOT NULL, "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
    PRIMARY KEY ("run_id", "node_id", "item_key")
  )`,
  `CREATE TABLE "run_items" (
    "run_id" text NOT NULL, "node_id" text NOT NULL, "item_key" text NOT NULL,
    "lineage_id" text, "attempt" integer DEFAULT 0 NOT NULL, "state" text NOT NULL,
    "variant_hash" text, "input_hash" text, "error" text,
    "created_at" timestamp with time zone DEFAULT now() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
    PRIMARY KEY ("run_id", "node_id", "item_key", "attempt")
  )`,
  `CREATE TABLE "frozen_lists" (
    "id" text PRIMARY KEY NOT NULL, "workspace_id" text NOT NULL,
    "source_run_id" text NOT NULL, "source_node_id" text NOT NULL,
    "artifact" jsonb NOT NULL, "item_count" integer DEFAULT 0 NOT NULL,
    "created_at" timestamp with time zone DEFAULT now() NOT NULL
  )`,
  `CREATE TABLE "run_node_auto_release" (
    "run_id" text NOT NULL, "node_id" text NOT NULL,
    "enabled" boolean DEFAULT false NOT NULL,
    "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
    PRIMARY KEY ("run_id", "node_id")
  )`,
  `CREATE TABLE "skill_run_insights" (
    "id" text PRIMARY KEY NOT NULL, "workspace_id" text NOT NULL, "run_id" text NOT NULL,
    "node_id" text NOT NULL, "item_key" text DEFAULT '' NOT NULL, "attempt" integer NOT NULL, "skill_id" text NOT NULL,
    "skill_version" text NOT NULL, "variant_id" text, "outcome" text NOT NULL,
    "trigger_reason" text, "summary" jsonb NOT NULL, "signals" jsonb NOT NULL,
    "created_at" timestamp with time zone DEFAULT now() NOT NULL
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
  // Issue #52 stage B (WP-B4): the run-scoped evolution side state the cleanup cascade and the
  // hot-inheritance status route read (variant override, single-writer claim, absorb queue).
  `CREATE TABLE "run_node_variant_overrides" (
    "run_id" text NOT NULL, "node_id" text NOT NULL, "workspace_id" text NOT NULL,
    "graph_id" text NOT NULL, "proposal_id" text, "variant_hash" text NOT NULL,
    "variant" jsonb NOT NULL, "applied_revision" integer DEFAULT 0 NOT NULL,
    "applied_at" timestamp with time zone DEFAULT now() NOT NULL,
    PRIMARY KEY ("run_id", "node_id")
  )`,
  `CREATE TABLE "skill_evolution_claims" (
    "run_id" text NOT NULL, "node_id" text NOT NULL, "holder" text,
    "acquired_at" timestamp with time zone, "expires_at" timestamp with time zone,
    PRIMARY KEY ("run_id", "node_id")
  )`,
  `CREATE TABLE "skill_evolution_absorb_pool" (
    "run_id" text NOT NULL, "node_id" text NOT NULL, "attempt" integer NOT NULL,
    "status" text DEFAULT 'pending' NOT NULL, "fingerprint" text NOT NULL, "reason" text,
    "created_at" timestamp with time zone DEFAULT now() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
    PRIMARY KEY ("run_id", "node_id", "attempt")
  )`,
  `CREATE TABLE "run_retention_settings" (
    "workspace_id" text NOT NULL,
    "graph_id" text DEFAULT '' NOT NULL,
    "keep_last_n" integer,
    "keep_days" integer,
    "permanent" boolean DEFAULT false NOT NULL,
    "auto_prune_enabled" boolean DEFAULT false NOT NULL,
    "workdir_success_ttl_hours" integer DEFAULT 24 NOT NULL,
    "workdir_fail_ttl_hours" integer DEFAULT 168 NOT NULL,
    "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT "run_retention_settings_pk" PRIMARY KEY ("workspace_id", "graph_id")
  )`,
  // Issue #181: in-process workflow scheduler persistence.
  `CREATE TABLE "workflow_events" (
    "id" text PRIMARY KEY NOT NULL, "name" text NOT NULL, "data" jsonb NOT NULL,
    "ts" bigint NOT NULL, "dedupe_key" text UNIQUE,
    "created_at" timestamp with time zone DEFAULT now() NOT NULL,
    "dispatched_at" timestamp with time zone
  )`,
  `CREATE INDEX "workflow_events_name_ts_idx" ON "workflow_events" ("name", "ts")`,
  `CREATE INDEX "workflow_events_undispatched_ts_idx" ON "workflow_events" ("ts", "created_at", "id") WHERE "dispatched_at" IS NULL`,
  `CREATE TABLE "workflow_runs" (
    "id" text PRIMARY KEY NOT NULL, "function_id" text NOT NULL,
    "trigger_event_id" text, "trigger_event_name" text NOT NULL,
    "event_data" jsonb NOT NULL, "concurrency_key" text,
    "status" text NOT NULL, "attempts" integer DEFAULT 0 NOT NULL,
    "max_retries" integer DEFAULT 2 NOT NULL,
    "next_run_at" timestamp with time zone DEFAULT now() NOT NULL,
    "lease_owner" text, "lease_expires_at" timestamp with time zone,
    "last_error" text, "cancel_reason" text, "output" jsonb,
    "created_at" timestamp with time zone DEFAULT now() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
    "finished_at" timestamp with time zone
  )`,
  `CREATE INDEX "workflow_runs_status_next_idx" ON "workflow_runs" ("status", "next_run_at")`,
  `CREATE INDEX "workflow_runs_fn_concurrency_idx" ON "workflow_runs" ("function_id", "concurrency_key", "status")`,
  `CREATE UNIQUE INDEX "workflow_runs_fn_trigger_event_idx" ON "workflow_runs" ("function_id", "trigger_event_id") WHERE "trigger_event_id" IS NOT NULL`,
  `CREATE TABLE "workflow_steps" (
    "run_id" text NOT NULL, "step_id" text NOT NULL,
    "output" jsonb NOT NULL, "status" text DEFAULT 'completed' NOT NULL,
    "created_at" timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT "workflow_steps_run_id_step_id_pk" PRIMARY KEY ("run_id", "step_id")
  )`,
  `CREATE TABLE "workflow_waits" (
    "run_id" text NOT NULL, "step_id" text NOT NULL,
    "event_name" text NOT NULL, "condition_if" text,
    "expires_at" timestamp with time zone NOT NULL, "status" text NOT NULL,
    "matched_event_id" text, "matched_event" jsonb,
    "created_at" timestamp with time zone DEFAULT now() NOT NULL,
    "resolved_at" timestamp with time zone,
    CONSTRAINT "workflow_waits_run_id_step_id_pk" PRIMARY KEY ("run_id", "step_id")
  )`,
  `CREATE INDEX "workflow_waits_status_event_idx" ON "workflow_waits" ("status", "event_name")`,
  `CREATE INDEX "workflow_waits_status_expires_idx" ON "workflow_waits" ("status", "expires_at")`,
  `CREATE TABLE "workflow_cron_ticks" (
    "function_id" text NOT NULL, "cron_expr" text NOT NULL,
    "last_slot_ts" bigint NOT NULL, "next_slot_ts" bigint NOT NULL,
    "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT "workflow_cron_ticks_function_id_cron_expr_pk" PRIMARY KEY ("function_id", "cron_expr")
  )`,
];

export async function withDb<T>(
  run: (db: PgDatabase<any>, sqlClient: SqlClient) => Promise<T>,
): Promise<T> {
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

export interface InsertRunInput {
  id: string;
  workspaceId?: string;
  graphId?: string;
  status?: string;
  favorite?: boolean;
  locked?: boolean;
  /** Created-at age, in milliseconds before `now`, for retention ordering. */
  ageMs?: number;
  /** Explicit created_at/updated_at age for the *settle* timestamp used by workdir TTL. */
  updatedAgeMs?: number;
}

const emptyGraph = { graphId: 'graph-1', version: 1, blackboardSchemaVersion: 1, nodes: [], edges: [] };
const emptyBlackboard = { version: 1, contentHash: 'h', entries: {}, assetUris: {} };

export async function insertRun(sqlClient: SqlClient, input: InsertRunInput): Promise<void> {
  const graphId = input.graphId ?? 'graph-1';
  const createdAt = new Date(Date.now() - (input.ageMs ?? 0));
  const updatedAt =
    input.updatedAgeMs === undefined ? createdAt : new Date(Date.now() - input.updatedAgeMs);
  await sqlClient`
    INSERT INTO runs (id, workspace_id, graph_id, graph_version, graph_snapshot, blackboard_snapshot,
      status, favorite, locked_at, created_at, updated_at)
    VALUES (${input.id}, ${input.workspaceId ?? 'ws-1'}, ${graphId}, 1,
      ${JSON.stringify({ ...emptyGraph, graphId })}::jsonb, ${JSON.stringify(emptyBlackboard)}::jsonb,
      ${input.status ?? 'succeeded'}, ${input.favorite ?? false},
      CASE WHEN ${input.locked === true} THEN now() ELSE NULL END,
      ${createdAt.toISOString()}::timestamptz, ${updatedAt.toISOString()}::timestamptz)
  `;
}

export async function countRows(
  sqlClient: SqlClient,
  table: string,
  runId: string,
): Promise<number> {
  const column = table === 'runs' ? 'id' : 'run_id';
  const rows = await sqlClient.unsafe(
    `SELECT count(*)::int AS n FROM "${table}" WHERE ${column} = '${runId}'`,
  );
  return Number((rows[0] as unknown as { n: number }).n);
}

export interface FixtureDirs {
  base: string;
  storageRoot: string;
  workdirRoot: string;
  storage: ReturnType<typeof createLocalStorage>;
}

const openFixtures: string[] = [];

export async function makeFixture(): Promise<FixtureDirs> {
  const base = await mkdtemp(join(tmpdir(), 'sl-run-'));
  openFixtures.push(base);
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
  return { base, storageRoot, workdirRoot, storage };
}

export async function cleanupFixtures(): Promise<void> {
  for (const dir of openFixtures.splice(0)) {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** Bytes helper for storage `putObject`, which takes an ArrayBuffer (not a Uint8Array). */
export function bytes(text: string): ArrayBuffer {
  return new TextEncoder().encode(text).buffer as ArrayBuffer;
}
