-- Issue #95 WP0: standard interaction cards + failure-diagnosis support.
--
-- `agent_interaction_cards` persists one card per row with a full state machine
-- (`pending｜submitting｜answered｜applied｜skipped｜superseded｜expired`). Cards are created by the
-- server only after `validateInteractionCard` has cleaned the payload; `payload` stores the
-- cleaned `InteractionCardV1` (no server fields). A partial unique index keeps "at most one live
-- card per conversation/node" — two concurrent inserts for the same key can never both be live.
--
-- `step_edit_tasks` gains the failure-diagnosis columns (`trigger_kind`, `source_run_id`,
-- `source_attempt`, `diagnosis_plan`) and its single-active-node partial unique index is rebuilt to
-- include the new `awaiting_input` active status (a pending direction card holds the slot).
--
-- Pure additive migration: new table + new columns (defaulted/nullable) + a rebuilt index. Rollback
-- SQL is documented in the Technical Spec §7.3. `IF NOT EXISTS` + the statement separator marker
-- match the hand-written style of 0025/0026 and keep the migration idempotent/replayable.
CREATE TABLE IF NOT EXISTS "agent_interaction_cards" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"graph_id" text DEFAULT '' NOT NULL,
	"scope" text NOT NULL,
	"kind" text NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"conversation_key" text NOT NULL,
	"node_id" text,
	"task_id" text,
	"run_id" text,
	"tool_call_id" text,
	"payload" jsonb NOT NULL,
	"response" jsonb,
	"answer_summary" text,
	"proposal_id" text,
	"applied_revision" integer,
	"rerun_id" text,
	"error_message" text,
	"submitting_at" bigint,
	"consumed_at" bigint,
	"created_at" bigint NOT NULL,
	"updated_at" bigint NOT NULL,
	"expires_at" bigint
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "agent_interaction_cards_live_key_idx" ON "agent_interaction_cards" USING btree ("workspace_id","graph_id","scope","conversation_key",COALESCE("node_id", '')) WHERE "status" IN ('pending','submitting');
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "agent_interaction_cards_graph_idx" ON "agent_interaction_cards" USING btree ("graph_id","scope","status","updated_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "agent_interaction_cards_task_idx" ON "agent_interaction_cards" USING btree ("task_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "agent_interaction_cards_expires_idx" ON "agent_interaction_cards" USING btree ("expires_at");
--> statement-breakpoint
ALTER TABLE "step_edit_tasks" ADD COLUMN IF NOT EXISTS "trigger_kind" text DEFAULT 'manual' NOT NULL;
--> statement-breakpoint
ALTER TABLE "step_edit_tasks" ADD COLUMN IF NOT EXISTS "source_run_id" text;
--> statement-breakpoint
ALTER TABLE "step_edit_tasks" ADD COLUMN IF NOT EXISTS "source_attempt" integer;
--> statement-breakpoint
ALTER TABLE "step_edit_tasks" ADD COLUMN IF NOT EXISTS "diagnosis_plan" jsonb;
--> statement-breakpoint
DROP INDEX IF EXISTS "step_edit_tasks_active_node_idx";
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "step_edit_tasks_active_node_idx" ON "step_edit_tasks" USING btree ("graph_id","node_id") WHERE "status" IN ('queued','running','paused_repair','stopping','ready','awaiting_input');
