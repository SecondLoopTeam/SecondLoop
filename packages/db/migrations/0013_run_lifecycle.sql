-- Issue #52 milestone 1 (stage A) — run lifecycle contract.
--
-- Four additive pieces, all `IF NOT EXISTS` and no transaction, matching the rest of the
-- migration set (drizzle-orm / neon-http compatible, so no explicit BEGIN/COMMIT):
--
--   1. `runs.favorite`      — an operator bookmark that exempts a run from retention pruning.
--   2. `runs.locked_at`     — a non-null value pins the run (and its artifacts) against pruning.
--   3. `sandbox_results.logs` — the desensitised, truncated container log for one attempt.
--      Nullable; a log is 1:1 with (run, node, attempt), so it is a column on the existing
--      result row rather than a new table.
--   4. `run_retention_settings` — one row per (workspace, graph) scope; `graph_id = ''` is the
--      workspace-global default, a concrete id a per-workflow override. The composite primary
--      key is what enables a single-statement `INSERT ... ON CONFLICT DO UPDATE` upsert.
--
-- The statement separator below is drizzle's splitter token; this comment deliberately does
-- not contain it, so the splitter cannot mistake prose for a separator.

ALTER TABLE "runs" ADD COLUMN IF NOT EXISTS "favorite" boolean DEFAULT false NOT NULL;
--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN IF NOT EXISTS "locked_at" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "sandbox_results" ADD COLUMN IF NOT EXISTS "logs" text;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "run_retention_settings" (
	"workspace_id" text NOT NULL,
	"graph_id" text DEFAULT '' NOT NULL,
	"keep_last_n" integer,
	"keep_days" integer,
	"permanent" boolean DEFAULT false NOT NULL,
	"workdir_success_ttl_hours" integer DEFAULT 24 NOT NULL,
	"workdir_fail_ttl_hours" integer DEFAULT 168 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "run_retention_settings_workspace_id_graph_id_pk" PRIMARY KEY("workspace_id","graph_id")
);
