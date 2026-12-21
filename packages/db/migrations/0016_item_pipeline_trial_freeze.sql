-- Issue #52 milestone 2 (stage B) — trial scope, frozen lists and item-dimension artifact columns.
--
-- Additive and idempotent, no BEGIN/COMMIT, matching the rest of the drizzle / neon-http
-- migration set (every statement can autocommit; nothing depends on an interactive
-- transaction). 0015 already created `run_items` and widened the run/result/approval/job/
-- insight keys; this migration adds the remaining stage-B persistence:
--
--   1. `runs.trial_scope` / `runs.retry_item_keys` / `runs.frozen_lists` freeze a run's trial
--      slice, its retry seed and its frozen intermediate-list references at trigger time.
--   2. `frozen_lists` stores one immutable intermediate list artifact for reuse by downstream
--      trials (skipping the upstream producer step).
--   3. `artifacts` gains `item_key` (multi-row per node+item), `items` (list rows) and
--      `partial` (trial / partial-failure marker).
--
-- The statement separator is drizzle's splitter token; the prose above deliberately avoids it.

-- 1. runs — trial scope, retry seed and frozen-list references.
ALTER TABLE "runs" ADD COLUMN IF NOT EXISTS "trial_scope" jsonb;
--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN IF NOT EXISTS "retry_item_keys" jsonb;
--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN IF NOT EXISTS "frozen_lists" jsonb;
--> statement-breakpoint
-- 2. frozen_lists — an immutable intermediate list used as test data.
CREATE TABLE IF NOT EXISTS "frozen_lists" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"source_run_id" text NOT NULL,
	"source_node_id" text NOT NULL,
	"artifact" jsonb NOT NULL,
	"item_count" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "frozen_lists_workspace_source_idx" ON "frozen_lists" USING btree ("workspace_id","source_node_id","created_at");
--> statement-breakpoint
-- 3. artifacts — item dimension columns.
ALTER TABLE "artifacts" ADD COLUMN IF NOT EXISTS "item_key" text DEFAULT '' NOT NULL;
--> statement-breakpoint
ALTER TABLE "artifacts" ADD COLUMN IF NOT EXISTS "items" jsonb;
--> statement-breakpoint
ALTER TABLE "artifacts" ADD COLUMN IF NOT EXISTS "partial" boolean DEFAULT false NOT NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "artifacts_run_node_item_idx" ON "artifacts" USING btree ("run_id","node_id","item_key");
