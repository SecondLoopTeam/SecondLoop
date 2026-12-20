-- Issue #42: non-public Skill evolution after a run.
--
-- Three pieces:
--   1. `sandbox_results.process_summary` — the container-level compact step summary passed
--      through the sandbox callback, stored beside the step's result (nullable: pre-#42 rows
--      and summary-less callbacks have none).
--   2. `skill_run_insights` — one aggregated, desensitised evidence row per (run, node,
--      attempt): outcome, compact summary jsonb, and the plain `signals` booleans/counts
--      `shouldEvolve` decides over. No raw container log, no secret plaintext, no binary.
--   3. `skill_evolution_proposals` — one node's proposed variant change. `previous_variant`
--      is the node's complete `{ skillMarkdown, scripts }` snapshot before the change, which
--      is what makes "restore previous version" a single-node atomic restore instead of a
--      global draft undo.
--
-- Every statement is `IF NOT EXISTS` and there is no transaction, matching the rest of the
-- migration set (drizzle-orm/neon-http compatible).
ALTER TABLE "sandbox_results" ADD COLUMN IF NOT EXISTS "process_summary" jsonb;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "skill_run_insights" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"run_id" text NOT NULL,
	"node_id" text NOT NULL,
	"attempt" integer NOT NULL,
	"skill_id" text NOT NULL,
	"skill_version" text NOT NULL,
	"variant_id" text,
	"outcome" text NOT NULL,
	"trigger_reason" text,
	"summary" jsonb NOT NULL,
	"signals" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "skill_run_insights_attempt_idx" ON "skill_run_insights" USING btree ("run_id","node_id","attempt");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "skill_run_insights_run_idx" ON "skill_run_insights" USING btree ("run_id");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "skill_evolution_proposals" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"graph_id" text NOT NULL,
	"node_id" text NOT NULL,
	"base_revision" integer NOT NULL,
	"pre_change_revision" integer NOT NULL,
	"previous_variant" jsonb NOT NULL,
	"proposed_variant" jsonb NOT NULL,
	"summary" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "skill_evolution_proposals_node_status_idx" ON "skill_evolution_proposals" USING btree ("graph_id","node_id","status");
