CREATE TABLE "workbench_drafts" (
	"workspace_id" text PRIMARY KEY NOT NULL,
	"graph" jsonb NOT NULL,
	"blackboard" jsonb NOT NULL,
	"positions" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
