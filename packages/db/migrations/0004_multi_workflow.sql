-- M1.6: multiple workflows per workspace, model credentials, and a redo-capable undo
-- cursor.
--
-- The undo table keeps every state and the draft names the current one in `undo_seq`,
-- so undo and redo only move that pointer. Existing rows are backfilled into a single
-- first workflow built from the one draft they already describe.
--
-- Every statement is re-runnable. The test harness applies a migration only when its
-- guard table is absent, but a database whose guard table exists and whose columns do not
-- would otherwise fail halfway through this file.
CREATE TABLE IF NOT EXISTS "provider_credentials" (
	"workspace_id" text NOT NULL,
	"provider" text NOT NULL,
	"protocol" text NOT NULL,
	"base_url" text NOT NULL,
	"api_key_ciphertext" text NOT NULL,
	"default_model" text NOT NULL,
	"inherit_agent" boolean DEFAULT false NOT NULL,
	"advanced_params_json" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "provider_credentials_workspace_id_provider_pk" PRIMARY KEY("workspace_id","provider")
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "workflows" (
	"workspace_id" text NOT NULL,
	"graph_id" text NOT NULL,
	"name" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "workflows_workspace_id_graph_id_pk" PRIMARY KEY("workspace_id","graph_id")
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "workflows_workspace_updated_idx" ON "workflows" USING btree ("workspace_id","updated_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "runs_workspace_graph_created_idx" ON "runs" USING btree ("workspace_id","graph_id","created_at");
--> statement-breakpoint
ALTER TABLE "workbench_drafts" ADD COLUMN IF NOT EXISTS "graph_id" text;
--> statement-breakpoint
ALTER TABLE "workbench_drafts" ADD COLUMN IF NOT EXISTS "undo_seq" integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE "workbench_undo" ADD COLUMN IF NOT EXISTS "graph_id" text;
--> statement-breakpoint
-- The one existing draft becomes the first workflow. Its graph body carries the
-- identifier, and the identifier is the only field the rest of the schema keys on, so a
-- draft whose graph has no graphId gets the literal `default` rather than failing the
-- NOT NULL below.
INSERT INTO "workflows" ("workspace_id", "graph_id", "name", "created_at", "updated_at")
SELECT
	"workspace_id",
	COALESCE(NULLIF("graph"->>'graphId', ''), 'default'),
	COALESCE(NULLIF("graph"->>'graphId', ''), 'default'),
	"updated_at",
	"updated_at"
FROM "workbench_drafts"
ON CONFLICT ("workspace_id", "graph_id") DO NOTHING;
--> statement-breakpoint
UPDATE "workbench_drafts"
SET "graph_id" = COALESCE(NULLIF("graph"->>'graphId', ''), 'default');
--> statement-breakpoint
-- Every pre-existing undo row belongs to that one draft's workflow, so it can take the
-- graph_id the statement above just resolved instead of re-deriving it.
UPDATE "workbench_undo" u
SET "graph_id" = d."graph_id"
FROM "workbench_drafts" d
WHERE d."workspace_id" = u."workspace_id";
--> statement-breakpoint
-- The pointer names the newest surviving state, which is the state the draft already
-- holds; an empty stack leaves it at 0, matching the column default.
UPDATE "workbench_drafts" SET "undo_seq" = COALESCE((
	SELECT max(u."seq") FROM "workbench_undo" u
	WHERE u."workspace_id" = "workbench_drafts"."workspace_id"
	  AND u."graph_id" = "workbench_drafts"."graph_id"
), 0);
--> statement-breakpoint
ALTER TABLE "workbench_drafts" ALTER COLUMN "graph_id" SET NOT NULL;
--> statement-breakpoint
ALTER TABLE "workbench_undo" ALTER COLUMN "graph_id" SET NOT NULL;
--> statement-breakpoint
-- `0002` declared the draft key inline (`workspace_id text PRIMARY KEY`), so Postgres
-- named it `workbench_drafts_pkey`; `0003` named the undo key explicitly. Both spellings
-- are dropped with IF EXISTS so this file applies to a database built from either.
ALTER TABLE "workbench_drafts" DROP CONSTRAINT IF EXISTS "workbench_drafts_pkey";
--> statement-breakpoint
ALTER TABLE "workbench_drafts" DROP CONSTRAINT IF EXISTS "workbench_drafts_workspace_id_pk";
--> statement-breakpoint
ALTER TABLE "workbench_drafts" DROP CONSTRAINT IF EXISTS "workbench_drafts_workspace_id_graph_id_pk";
--> statement-breakpoint
ALTER TABLE "workbench_drafts" ADD CONSTRAINT "workbench_drafts_workspace_id_graph_id_pk" PRIMARY KEY("workspace_id","graph_id");
--> statement-breakpoint
ALTER TABLE "workbench_undo" DROP CONSTRAINT IF EXISTS "workbench_undo_workspace_id_seq_pk";
--> statement-breakpoint
ALTER TABLE "workbench_undo" DROP CONSTRAINT IF EXISTS "workbench_undo_workspace_id_graph_id_seq_pk";
--> statement-breakpoint
ALTER TABLE "workbench_undo" ADD CONSTRAINT "workbench_undo_workspace_id_graph_id_seq_pk" PRIMARY KEY("workspace_id","graph_id","seq");
