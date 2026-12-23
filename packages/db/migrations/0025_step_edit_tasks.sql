-- Issue #82 WP0: Agent single-step edit tasks and their sequence-numbered event log.
--
-- Parallel to Issue #35's build job tables but fully isolated: a single-step edit is its own
-- request-independent, resumable background task with its own phase/event stream, and its
-- proposed mutations live in `last_valid_draft` (never written to `workbench_drafts` /
-- `workflows` until the operator applies them), so an unfinished edit cannot leave a
-- half-applied workflow behind. `expires_at` is the post-terminal TTL a `prune()` sweep removes on.
--
-- `step_edit_events` is deliberately its own table rather than reusing `build_events` or
-- `canvas_events`, so a single-step edit's phase-level stream never mixes with a build job's or
-- a live run's events.
--
-- A partial unique index enforces "one active task per (graph, node)": only the statuses a task
-- legitimately occupies while alive are indexed, so a new task may be created again once the
-- previous one settles. Including `ready` means a pending preview still blocks a duplicate task
-- (the entrance focuses the existing one instead of starting a new one).
--
-- `IF NOT EXISTS` + the statement separator marker matches the hand-written style of 0009/0010
-- (no transaction; drizzle-orm/postgres compatible) and keeps the migration idempotent.
CREATE TABLE IF NOT EXISTS "step_edit_tasks" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"graph_id" text NOT NULL,
	"node_id" text NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"round" integer DEFAULT 0 NOT NULL,
	"base_revision" integer NOT NULL,
	"instruction" text NOT NULL,
	"last_valid_draft" jsonb,
	"prev_draft_summary" jsonb,
	"error_code" text,
	"created_at" bigint NOT NULL,
	"updated_at" bigint NOT NULL,
	"expires_at" bigint
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "step_edit_tasks_active_node_idx" ON "step_edit_tasks" USING btree ("graph_id","node_id") WHERE "status" IN ('queued','running','paused_repair','stopping','ready');
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "step_edit_tasks_graph_idx" ON "step_edit_tasks" USING btree ("graph_id","status","updated_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "step_edit_tasks_expires_idx" ON "step_edit_tasks" USING btree ("expires_at");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "step_edit_events" (
	"task_id" text NOT NULL,
	"seq" bigint NOT NULL,
	"ts" bigint NOT NULL,
	"kind" text NOT NULL,
	"phase" text NOT NULL,
	"payload" jsonb NOT NULL,
	CONSTRAINT "step_edit_events_task_id_seq_pk" PRIMARY KEY("task_id","seq")
);
