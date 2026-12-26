import type { BlackboardSnapshot, GraphIR } from '@secondloop/core';
import { randomUUID } from 'node:crypto';
import { drizzle } from 'drizzle-orm/postgres-js';
import type { PgDatabase } from 'drizzle-orm/pg-core';
import postgres from 'postgres';

/**
 * Test database bootstrap for the store suites.
 *
 * Each call gets a throwaway schema instead of `public`. The suites create their tables from
 * the DDL below rather than from the migration files, and vitest runs test files in
 * parallel: two files sharing `public` would drop each other's tables mid-run, and a table
 * left over from an earlier run would keep a pre-`0004` shape that no `IF NOT EXISTS` can
 * repair.
 */

const DDL = [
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
  `CREATE TABLE "workflows" (
    "workspace_id" text NOT NULL,
    "graph_id" text NOT NULL,
    "name" text NOT NULL,
    "created_at" timestamp with time zone DEFAULT now() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT "workflows_workspace_id_graph_id_pk" PRIMARY KEY("workspace_id","graph_id")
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
    CONSTRAINT "run_retention_settings_pk" PRIMARY KEY("workspace_id","graph_id")
  )`,
  `CREATE INDEX "workflows_workspace_updated_idx" ON "workflows" USING btree ("workspace_id","updated_at")`,
  `CREATE TABLE "build_jobs" (
    "creation_id" text NOT NULL,
    "workspace_id" text NOT NULL,
    "graph_id" text NOT NULL,
    "instruction" text NOT NULL,
    "attachments" jsonb DEFAULT '[]'::jsonb NOT NULL,
    "status" text DEFAULT 'queued' NOT NULL,
    "round" integer DEFAULT 0 NOT NULL,
    "seq" bigint DEFAULT 0 NOT NULL,
    "last_valid_draft" jsonb,
    "round_log" jsonb DEFAULT '[]'::jsonb NOT NULL,
    "failure_reason" text,
    "created_at" bigint NOT NULL,
    "updated_at" bigint NOT NULL,
    "expires_at" bigint,
    CONSTRAINT "build_jobs_creation_id_pk" PRIMARY KEY("creation_id")
  )`,
  `CREATE INDEX "build_jobs_ws_status_idx" ON "build_jobs" USING btree ("workspace_id","status","updated_at")`,
  `CREATE INDEX "build_jobs_expires_idx" ON "build_jobs" USING btree ("expires_at")`,
  `CREATE TABLE "build_events" (
    "creation_id" text NOT NULL,
    "seq" bigint NOT NULL,
    "ts" bigint NOT NULL,
    "phase" text NOT NULL,
    "kind" text NOT NULL,
    "payload" jsonb NOT NULL,
    CONSTRAINT "build_events_creation_id_seq_pk" PRIMARY KEY("creation_id","seq")
  )`,
  `CREATE TABLE "canvas_events" (
    "run_id" text NOT NULL,
    "seq" integer NOT NULL,
    "node_id" text NOT NULL,
    "attempt" integer NOT NULL,
    "item_key" text,
    "ts" bigint NOT NULL,
    "kind" text NOT NULL,
    "payload" jsonb NOT NULL,
    CONSTRAINT "canvas_events_run_id_seq_pk" PRIMARY KEY("run_id","seq")
  )`,
  `CREATE TABLE "sandbox_results" (
    "run_id" text NOT NULL,
    "node_id" text NOT NULL,
    "item_key" text DEFAULT '' NOT NULL,
    "attempt" integer NOT NULL,
    "idempotency_key" text NOT NULL,
    "status" text NOT NULL,
    "artifacts" jsonb DEFAULT '[]'::jsonb NOT NULL,
    "usage" jsonb,
    "error" text,
    "process_summary" jsonb,
    "logs" text,
    "applied_at" timestamp with time zone DEFAULT now() NOT NULL
  )`,
  `CREATE UNIQUE INDEX "sandbox_results_attempt_idx" ON "sandbox_results" USING btree ("run_id","node_id","item_key","attempt")`,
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
  `CREATE UNIQUE INDEX "skill_run_insights_attempt_idx" ON "skill_run_insights" USING btree ("run_id","node_id","item_key","attempt")`,
  `CREATE INDEX "skill_run_insights_run_idx" ON "skill_run_insights" USING btree ("run_id")`,
  `CREATE TABLE "skill_evolution_proposals" (
    "id" text PRIMARY KEY NOT NULL,
    "workspace_id" text NOT NULL,
    "graph_id" text NOT NULL,
    "node_id" text NOT NULL,
    "base_revision" integer NOT NULL,
    "pre_change_revision" integer NOT NULL,
    "previous_variant" jsonb NOT NULL,
    "proposed_variant" jsonb NOT NULL,
    "summary" text NOT NULL,
    "insight_fingerprint" text,
    "acknowledged_at" timestamp with time zone,
    "definition_fingerprint" text,
    "base_variant" jsonb,
    "source_attempt_id" text,
    "status" text DEFAULT 'pending' NOT NULL,
    "origin" text DEFAULT 'auto_evolution' NOT NULL,
    "expired_reason" text,
    "created_at" timestamp with time zone DEFAULT now() NOT NULL
  )`,
  `CREATE INDEX "skill_evolution_proposals_node_status_idx" ON "skill_evolution_proposals" USING btree ("graph_id","node_id","status")`,
  // Issue #68 (0022): execution attempts table with the same columns/indexes as the migration.
  `CREATE TABLE "skill_evolution_attempts" (
    "id" text PRIMARY KEY NOT NULL,
    "workspace_id" text NOT NULL,
    "graph_id" text NOT NULL,
    "node_id" text NOT NULL,
    "run_id" text NOT NULL,
    "attempt" integer NOT NULL,
    "item_key" text DEFAULT '' NOT NULL,
    "status" text NOT NULL,
    "reason_code" text,
    "reason_message" text,
    "gate_status" text,
    "gate_summary" jsonb,
    "insight_fingerprint" text,
    "rounds" integer,
    "duration_ms" integer,
    "acknowledged_at" timestamp with time zone,
    "created_at" timestamp with time zone DEFAULT now() NOT NULL,
    "finished_at" timestamp with time zone
  )`,
  `CREATE INDEX "skill_evolution_attempts_graph_node_created_idx" ON "skill_evolution_attempts" USING btree ("graph_id","node_id","created_at" DESC)`,
  `CREATE INDEX "skill_evolution_attempts_run_idx" ON "skill_evolution_attempts" USING btree ("run_id")`,
  `CREATE INDEX "skill_evolution_attempts_workspace_status_idx" ON "skill_evolution_attempts" USING btree ("workspace_id","status")`,
  // Issue #52 stage B (WP-B4): runtime variant overrides, the per-node single-writer lease and
  // the absorb queue. Mirrors 0018 so the evolution engine's real SQL runs against real tables.
  `CREATE TABLE "run_node_variant_overrides" (
    "run_id" text NOT NULL,
    "node_id" text NOT NULL,
    "workspace_id" text NOT NULL,
    "graph_id" text NOT NULL,
    "proposal_id" text,
    "variant_hash" text NOT NULL,
    "variant" jsonb NOT NULL,
    "applied_revision" integer DEFAULT 0 NOT NULL,
    "applied_at" timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT "run_node_variant_overrides_pk" PRIMARY KEY("run_id","node_id")
  )`,
  `CREATE INDEX "run_node_variant_overrides_graph_idx" ON "run_node_variant_overrides" USING btree ("graph_id","node_id")`,
  `CREATE TABLE "skill_evolution_claims" (
    "run_id" text NOT NULL,
    "node_id" text NOT NULL,
    "holder" text,
    "acquired_at" timestamp with time zone,
    "expires_at" timestamp with time zone,
    CONSTRAINT "skill_evolution_claims_pk" PRIMARY KEY("run_id","node_id")
  )`,
  `CREATE TABLE "skill_evolution_absorb_pool" (
    "run_id" text NOT NULL,
    "node_id" text NOT NULL,
    "item_key" text DEFAULT '' NOT NULL,
    "attempt" integer NOT NULL,
    "status" text DEFAULT 'pending' NOT NULL,
    "fingerprint" text NOT NULL,
    "reason" text,
    "created_at" timestamp with time zone DEFAULT now() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT "skill_evolution_absorb_pool_pk" PRIMARY KEY("run_id","node_id","item_key","attempt")
  )`,
  `CREATE INDEX "skill_evolution_absorb_pool_pending_idx" ON "skill_evolution_absorb_pool" USING btree ("run_id","node_id","item_key","status")`,
  // Issue #62 provider/model centre (migration 0021). Registered here so `withDb()` random
  // schemas carry the new tables; the migration test does not depend on this file.
  `CREATE TABLE "providers" (
    "id" uuid DEFAULT gen_random_uuid() NOT NULL,
    "workspace_id" text NOT NULL,
    "name" text NOT NULL,
    "protocol" text NOT NULL,
    "base_url" text NOT NULL,
    "api_key_ciphertext" text DEFAULT '' NOT NULL,
    "enabled" boolean DEFAULT true NOT NULL,
    "sort_order" integer DEFAULT 0 NOT NULL,
    "created_at" timestamp with time zone DEFAULT now() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT "providers_id_pk" PRIMARY KEY("id")
  )`,
  `CREATE UNIQUE INDEX "providers_workspace_name_idx" ON "providers" USING btree ("workspace_id","name")`,
  `CREATE TABLE "models" (
    "id" uuid DEFAULT gen_random_uuid() NOT NULL,
    "workspace_id" text NOT NULL,
    "provider_id" uuid NOT NULL,
    "model_key" text NOT NULL,
    "display_name" text NOT NULL,
    "kind" text NOT NULL,
    "protocol_override" text,
    "capabilities_json" jsonb DEFAULT '{}'::jsonb NOT NULL,
    "defaults_json" jsonb DEFAULT '{}'::jsonb NOT NULL,
    "purpose_note" text,
    "vision_state" text DEFAULT 'unknown' NOT NULL,
    "enabled" boolean DEFAULT true NOT NULL,
    "sort_order" integer DEFAULT 0 NOT NULL,
    "created_at" timestamp with time zone DEFAULT now() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT "models_id_pk" PRIMARY KEY("id"),
    CONSTRAINT "models_provider_id_fk" FOREIGN KEY ("provider_id") REFERENCES "providers"("id") ON DELETE restrict
  )`,
  `CREATE UNIQUE INDEX "models_provider_key_kind_idx" ON "models" USING btree ("provider_id","model_key","kind")`,
  `CREATE INDEX "models_workspace_kind_enabled_idx" ON "models" USING btree ("workspace_id","kind","enabled")`,
  `CREATE TABLE "workspace_model_defaults" (
    "workspace_id" text NOT NULL,
    "llm_model_id" uuid,
    "image_model_id" uuid,
    "tts_model_id" uuid,
    "asr_model_id" uuid,
    "video_model_id" uuid,
    "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT "workspace_model_defaults_workspace_id_pk" PRIMARY KEY("workspace_id"),
    CONSTRAINT "workspace_model_defaults_llm_model_id_fk" FOREIGN KEY ("llm_model_id") REFERENCES "models"("id") ON DELETE set null,
    CONSTRAINT "workspace_model_defaults_image_model_id_fk" FOREIGN KEY ("image_model_id") REFERENCES "models"("id") ON DELETE set null,
    CONSTRAINT "workspace_model_defaults_tts_model_id_fk" FOREIGN KEY ("tts_model_id") REFERENCES "models"("id") ON DELETE set null,
    CONSTRAINT "workspace_model_defaults_asr_model_id_fk" FOREIGN KEY ("asr_model_id") REFERENCES "models"("id") ON DELETE set null,
    CONSTRAINT "workspace_model_defaults_video_model_id_fk" FOREIGN KEY ("video_model_id") REFERENCES "models"("id") ON DELETE set null
  )`,
];

export type TestDb = PgDatabase<any>;

export function testDatabaseUrl(): string {
  return (
    process.env.SECONDLOOP_TEST_DATABASE_URL ??
    'postgres://secondloop:secondloop@127.0.0.1:55432/secondloop'
  );
}

export async function withDb<T>(run: (db: TestDb) => Promise<T>): Promise<T> {
  const schema = `db_test_${randomUUID().replaceAll('-', '')}`;
  const client = postgres(testDatabaseUrl(), { max: 1 });
  try {
    await client.unsafe(`CREATE SCHEMA "${schema}"`);
    await client.unsafe(`SET search_path TO "${schema}"`);
    for (const statement of DDL) {
      await client.unsafe(statement);
    }
    return await run(drizzle(client) as unknown as TestDb);
  } finally {
    await client.unsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await client.end({ timeout: 5 });
  }
}

/** `version` is the marker a test reads back to tell one saved state from another. */
export function testGraph(version: number): GraphIR {
  return { graphId: 'graph-a', version, nodes: [], edges: [], blackboardSchemaVersion: 1 };
}

export function testBlackboard(): BlackboardSnapshot {
  return { version: 1, contentHash: 'h', entries: {}, assetUris: {} };
}
