-- Issue #35 WP0: background workflow-build jobs and their sequence-numbered event log.
--
-- A build job is a first-class, request-independent task: it is created the moment an
-- operator asks the agent to build a workflow and keeps running even if the browser
-- refreshes. Its draft lives in `last_valid_draft`, NOT in `workbench_drafts`/`workflows`,
-- so an unfinished build can never leave an orphan workflow behind. `seq` is the highest
-- published event seq (`afterSeq` reconnect bound) and `expires_at` is the post-terminal TTL
-- a `prune()` sweep removes on.
--
-- `build_events` is deliberately its own table rather than reusing `canvas_events`, so a
-- build job's phase-level stream never mixes with a live run's node-level events.
--
-- `IF NOT EXISTS` + the statement-breakpoint marker (arrow + the phrase, not spelled out
-- here so drizzle's splitter cannot mistake this comment for a separator) matches the
-- hand-written style of 0009 (no transaction; drizzle-orm/postgres compatible) and keeps the
-- migration idempotent.
CREATE TABLE IF NOT EXISTS "build_jobs" (
	"creation_id" text PRIMARY KEY NOT NULL,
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
	"expires_at" bigint
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "build_jobs_ws_status_idx" ON "build_jobs" USING btree ("workspace_id","status","updated_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "build_jobs_expires_idx" ON "build_jobs" USING btree ("expires_at");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "build_events" (
	"creation_id" text NOT NULL,
	"seq" bigint NOT NULL,
	"ts" bigint NOT NULL,
	"phase" text NOT NULL,
	"kind" text NOT NULL,
	"payload" jsonb NOT NULL,
	CONSTRAINT "build_events_creation_id_seq_pk" PRIMARY KEY("creation_id","seq")
);
