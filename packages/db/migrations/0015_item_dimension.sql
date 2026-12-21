-- Issue #52 milestone 2 (stage B) — item dimension (WP-B0).
--
-- Additive and idempotent, no BEGIN/COMMIT, matching the rest of the drizzle / neon-http
-- migration set (every statement can autocommit; nothing depends on an interactive
-- transaction). Two things drive the shape below:
--
--   1. `item_key` is NOT NULL DEFAULT '' everywhere it joins a key. On every existing row it
--      becomes '', so the widened key reduces exactly to the old (run, node[, attempt]) for
--      every pre-stage-B row — no duplicate, no lost upsert. A NULL item_key would instead be
--      distinct under a unique index (NULLs do not conflict), which would silently defeat the
--      replay/idempotency guards, so it is deliberately avoided on key columns. `canvas_events`
--      keeps a nullable item_key because that column is annotation only, not part of any key.
--   2. The primary-key / unique-index swaps are guarded so re-running the migration is a no-op.
--
-- The statement separator is drizzle's splitter token; the prose above deliberately avoids it.

-- 1. run_items — per (run, node, item, attempt) execution state.
CREATE TABLE IF NOT EXISTS "run_items" (
	"run_id" text NOT NULL,
	"node_id" text NOT NULL,
	"item_key" text NOT NULL,
	"lineage_id" text,
	"attempt" integer DEFAULT 0 NOT NULL,
	"state" text NOT NULL,
	"variant_hash" text,
	"input_hash" text,
	"error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "run_items_run_id_node_id_item_key_attempt_pk" PRIMARY KEY("run_id","node_id","item_key","attempt")
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "run_items_run_node_idx" ON "run_items" USING btree ("run_id","node_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "run_items_state_idx" ON "run_items" USING btree ("run_id","state");
--> statement-breakpoint
-- 2. sandbox_results — one delivery per (run, node, item, attempt).
ALTER TABLE "sandbox_results" ADD COLUMN IF NOT EXISTS "item_key" text DEFAULT '' NOT NULL;
--> statement-breakpoint
DROP INDEX IF EXISTS "sandbox_results_attempt_idx";
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "sandbox_results_attempt_idx" ON "sandbox_results" USING btree ("run_id","node_id","item_key","attempt");
--> statement-breakpoint
-- 3. approvals — primary key widens to include item_key.
ALTER TABLE "approvals" ADD COLUMN IF NOT EXISTS "item_key" text DEFAULT '' NOT NULL;
--> statement-breakpoint
DO $$
BEGIN
	IF NOT EXISTS (
		SELECT 1
		FROM pg_index i
		JOIN pg_attribute a
			ON a.attrelid = i.indrelid AND a.attnum = ANY (i.indkey)
		WHERE i.indrelid = 'approvals'::regclass
			AND i.indisprimary
			AND a.attname = 'item_key'
	) THEN
		ALTER TABLE "approvals" DROP CONSTRAINT IF EXISTS "approvals_run_id_node_id_attempt_pk";
		ALTER TABLE "approvals" ADD CONSTRAINT "approvals_run_id_node_id_item_key_attempt_pk" PRIMARY KEY ("run_id","node_id","item_key","attempt");
	END IF;
END $$;
--> statement-breakpoint
-- 4. active_jobs — primary key widens to include item_key.
ALTER TABLE "active_jobs" ADD COLUMN IF NOT EXISTS "item_key" text DEFAULT '' NOT NULL;
--> statement-breakpoint
DO $$
BEGIN
	IF NOT EXISTS (
		SELECT 1
		FROM pg_index i
		JOIN pg_attribute a
			ON a.attrelid = i.indrelid AND a.attnum = ANY (i.indkey)
		WHERE i.indrelid = 'active_jobs'::regclass
			AND i.indisprimary
			AND a.attname = 'item_key'
	) THEN
		ALTER TABLE "active_jobs" DROP CONSTRAINT IF EXISTS "active_jobs_run_id_node_id_pk";
		ALTER TABLE "active_jobs" ADD CONSTRAINT "active_jobs_run_id_node_id_item_key_pk" PRIMARY KEY ("run_id","node_id","item_key");
	END IF;
END $$;
--> statement-breakpoint
-- 5. skill_run_insights — unique key widens to include item_key.
ALTER TABLE "skill_run_insights" ADD COLUMN IF NOT EXISTS "item_key" text DEFAULT '' NOT NULL;
--> statement-breakpoint
DROP INDEX IF EXISTS "skill_run_insights_attempt_idx";
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "skill_run_insights_attempt_idx" ON "skill_run_insights" USING btree ("run_id","node_id","item_key","attempt");
--> statement-breakpoint
-- 6. canvas_events — nullable item annotation, outside every key.
ALTER TABLE "canvas_events" ADD COLUMN IF NOT EXISTS "item_key" text;
