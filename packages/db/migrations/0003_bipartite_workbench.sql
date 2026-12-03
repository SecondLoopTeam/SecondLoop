-- M1.5: `artifacts` gained a `manual` origin for human-edited or human-adopted products,
-- and the draft gained an undo stack.
-- Both ALTERs are idempotent so the test harness, which applies a migration only when its
-- guard table is absent, can re-run this file on a database that already has the columns.
ALTER TABLE "artifacts" ADD COLUMN IF NOT EXISTS "origin" text DEFAULT 'run' NOT NULL;

ALTER TABLE "runs" ADD COLUMN IF NOT EXISTS "start_node_ids" jsonb;

CREATE TABLE "workbench_undo" (
	"workspace_id" text NOT NULL,
	"seq" integer NOT NULL,
	"graph" jsonb NOT NULL,
	"blackboard" jsonb NOT NULL,
	"positions" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"revision" integer NOT NULL,
	"label" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "workbench_undo_workspace_id_seq_pk" PRIMARY KEY("workspace_id","seq")
);
--> statement-breakpoint
CREATE INDEX "workbench_undo_workspace_idx" ON "workbench_undo" USING btree ("workspace_id","seq");
