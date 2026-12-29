-- Issue #181: in-process persistent workflow scheduler engine (local runtime).
--
-- Additive, idempotent, transaction-friendly and PGlite-compatible: every object uses
-- IF NOT EXISTS, no CONCURRENTLY and no session/transaction advisory lock is required.
-- Statement separator below is the Drizzle breakpoint token; this comment deliberately
-- does not contain it.
CREATE TABLE IF NOT EXISTS "workflow_events" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"data" jsonb NOT NULL,
	"ts" bigint NOT NULL,
	"dedupe_key" text UNIQUE,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"dispatched_at" timestamp with time zone
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "workflow_events_name_ts_idx" ON "workflow_events" USING btree ("name","ts");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "workflow_events_undispatched_ts_idx" ON "workflow_events" USING btree ("ts","created_at","id") WHERE "dispatched_at" IS NULL;--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "workflow_runs" (
	"id" text PRIMARY KEY NOT NULL,
	"function_id" text NOT NULL,
	"trigger_event_id" text,
	"trigger_event_name" text NOT NULL,
	"event_data" jsonb NOT NULL,
	"concurrency_key" text,
	"status" text NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"max_retries" integer DEFAULT 2 NOT NULL,
	"next_run_at" timestamp with time zone DEFAULT now() NOT NULL,
	"lease_owner" text,
	"lease_expires_at" timestamp with time zone,
	"last_error" text,
	"cancel_reason" text,
	"output" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "workflow_runs_status_next_idx" ON "workflow_runs" USING btree ("status","next_run_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "workflow_runs_fn_concurrency_idx" ON "workflow_runs" USING btree ("function_id","concurrency_key","status");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "workflow_runs_fn_trigger_event_idx" ON "workflow_runs" USING btree ("function_id","trigger_event_id") WHERE "trigger_event_id" IS NOT NULL;--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "workflow_steps" (
	"run_id" text NOT NULL,
	"step_id" text NOT NULL,
	"output" jsonb NOT NULL,
	"status" text DEFAULT 'completed' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "workflow_steps_run_id_step_id_pk" PRIMARY KEY ("run_id","step_id")
);--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "workflow_waits" (
	"run_id" text NOT NULL,
	"step_id" text NOT NULL,
	"event_name" text NOT NULL,
	"condition_if" text,
	"expires_at" timestamp with time zone NOT NULL,
	"status" text NOT NULL,
	"matched_event_id" text,
	"matched_event" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"resolved_at" timestamp with time zone,
	CONSTRAINT "workflow_waits_run_id_step_id_pk" PRIMARY KEY ("run_id","step_id")
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "workflow_waits_status_event_idx" ON "workflow_waits" USING btree ("status","event_name");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "workflow_waits_status_expires_idx" ON "workflow_waits" USING btree ("status","expires_at");--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "workflow_cron_ticks" (
	"function_id" text NOT NULL,
	"cron_expr" text NOT NULL,
	"last_slot_ts" bigint NOT NULL,
	"next_slot_ts" bigint NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "workflow_cron_ticks_function_id_cron_expr_pk" PRIMARY KEY ("function_id","cron_expr")
);
