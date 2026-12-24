-- Issue #107 Wave 0: skill evolution version / long-term sample / pointer / trial contracts.
--
-- Additive only and idempotent, matching the hand-written style of 0013/0025/0029: every table
-- and index uses IF NOT EXISTS and the read-only stats view uses CREATE OR REPLACE. There is no
-- transaction (drizzle / neon-http compatible), and the statement separator below is the
-- drizzle splitter token; this comment deliberately does not contain it.
--
--   skill_versions          content-addressed immutable versions (unique (graph,node,content_hash))
--   skill_version_pointers  one active pointer per (workspace,graph,node) + CAS epoch + freeze state
--   skill_version_samples   long-term samples (EXEMPT from run-cleanup; run_id is provenance only)
--   skill_version_trials    controlled trial plans (shadow / nextN) with budget + safety snapshots
--   skill_version_events    append-only version audit timeline
--   skill_version_stats     read-only aggregation view (SQL only, not mirrored as a pgView)
--
-- Rollback: DROP VIEW skill_version_stats; DROP TABLE skill_version_*; the tables are new so a
-- rollback never touches existing data.
CREATE TABLE IF NOT EXISTS "skill_versions" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"graph_id" text NOT NULL,
	"node_id" text NOT NULL,
	"content_hash" text NOT NULL,
	"parent_version_id" text,
	"status" text DEFAULT 'candidate' NOT NULL,
	"skill_id" text,
	"base_skill_version" text,
	"variant" jsonb,
	"summary" text,
	"source_proposal_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"activated_at" timestamp with time zone,
	"retired_at" timestamp with time zone
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "skill_versions_content_idx" ON "skill_versions" USING btree ("graph_id","node_id","content_hash");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "skill_versions_node_status_idx" ON "skill_versions" USING btree ("graph_id","node_id","status");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "skill_version_pointers" (
	"workspace_id" text NOT NULL,
	"graph_id" text NOT NULL,
	"node_id" text NOT NULL,
	"active_version_id" text,
	"epoch" integer DEFAULT 0 NOT NULL,
	"evolution_frozen_at" timestamp with time zone,
	"evolution_frozen_until" timestamp with time zone,
	"evolution_frozen_reason" text,
	"rolled_back_to_version_id" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "skill_version_pointers_workspace_id_graph_id_node_id_pk" PRIMARY KEY("workspace_id","graph_id","node_id")
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "skill_version_samples" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"graph_id" text NOT NULL,
	"node_id" text NOT NULL,
	"content_hash" text,
	"version_id" text,
	"run_id" text NOT NULL,
	"item_key" text DEFAULT '' NOT NULL,
	"attempt" integer NOT NULL,
	"skill_id" text NOT NULL,
	"skill_version" text NOT NULL,
	"outcome" text NOT NULL,
	"failure_category" text,
	"duration_ms" integer,
	"prompt_tokens" integer,
	"completion_tokens" integer,
	"sandbox_seconds" double precision,
	"model_calls" integer,
	"step_count" integer,
	"retries" integer,
	"signals" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "skill_version_samples_attempt_idx" ON "skill_version_samples" USING btree ("run_id","node_id","item_key","attempt");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "skill_version_samples_version_idx" ON "skill_version_samples" USING btree ("version_id","created_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "skill_version_samples_node_idx" ON "skill_version_samples" USING btree ("graph_id","node_id","created_at");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "skill_version_trials" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"graph_id" text NOT NULL,
	"node_id" text NOT NULL,
	"candidate_version_id" text NOT NULL,
	"baseline_version_id" text,
	"source_run_id" text,
	"mode" text NOT NULL,
	"status" text NOT NULL,
	"target_samples" integer NOT NULL,
	"completed_samples" integer DEFAULT 0 NOT NULL,
	"run_ids" jsonb DEFAULT '[]' NOT NULL,
	"budget" jsonb,
	"safety" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "skill_version_trials_node_status_idx" ON "skill_version_trials" USING btree ("graph_id","node_id","status");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "skill_version_events" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"graph_id" text NOT NULL,
	"node_id" text NOT NULL,
	"version_id" text,
	"baseline_version_id" text,
	"kind" text NOT NULL,
	"actor" text,
	"detail" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "skill_version_events_node_created_idx" ON "skill_version_events" USING btree ("graph_id","node_id","created_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "skill_version_events_version_created_idx" ON "skill_version_events" USING btree ("version_id","created_at");
--> statement-breakpoint
CREATE OR REPLACE VIEW "skill_version_stats" AS
SELECT
	"version_id",
	"graph_id",
	"node_id",
	"content_hash",
	COUNT(*)::integer AS "sample_count",
	COUNT(*) FILTER (WHERE "outcome" = 'succeeded')::integer AS "success_count",
	(COUNT(*) FILTER (WHERE "outcome" = 'succeeded')::double precision / NULLIF(COUNT(*), 0)) AS "success_rate",
	AVG("duration_ms") AS "avg_duration_ms",
	AVG("prompt_tokens") AS "avg_prompt_tokens",
	AVG("completion_tokens") AS "avg_completion_tokens",
	AVG("model_calls") AS "avg_model_calls",
	AVG("step_count") AS "avg_step_count",
	MAX("created_at") AS "last_sample_at"
FROM "skill_version_samples"
WHERE "version_id" IS NOT NULL
GROUP BY "version_id","graph_id","node_id","content_hash";
