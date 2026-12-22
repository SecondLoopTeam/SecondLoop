-- Issue #68 — Skill-evolution execution records and proposal read/fingerprint columns.
--
-- Additive and idempotent, no BEGIN/COMMIT, matching the rest of the migration set.
-- Two pieces:
--
--   1. `skill_evolution_attempts` — one row per evolution execution attempt, carrying the
--      execution state (`running | applied | pending | failed | skipped`), its source run,
--      failure reason, gate outcome and the definition fingerprint used by the repair brake.
--   2. Four nullable columns on `skill_evolution_proposals`: the read marker
--      `acknowledged_at`, the step-definition fingerprint, the run-snapshot baseline
--      `base_variant`, and `source_attempt_id` pointing back at the attempt that produced it.
--
-- The statement separator is drizzle's splitter token; the prose above deliberately avoids it.

CREATE TABLE IF NOT EXISTS "skill_evolution_attempts" (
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
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "skill_evolution_attempts_graph_node_created_idx" ON "skill_evolution_attempts" USING btree ("graph_id","node_id","created_at" DESC);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "skill_evolution_attempts_run_idx" ON "skill_evolution_attempts" USING btree ("run_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "skill_evolution_attempts_workspace_status_idx" ON "skill_evolution_attempts" USING btree ("workspace_id","status");
--> statement-breakpoint
ALTER TABLE "skill_evolution_proposals" ADD COLUMN IF NOT EXISTS "acknowledged_at" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "skill_evolution_proposals" ADD COLUMN IF NOT EXISTS "definition_fingerprint" text;
--> statement-breakpoint
ALTER TABLE "skill_evolution_proposals" ADD COLUMN IF NOT EXISTS "base_variant" jsonb;
--> statement-breakpoint
ALTER TABLE "skill_evolution_proposals" ADD COLUMN IF NOT EXISTS "source_attempt_id" text;
