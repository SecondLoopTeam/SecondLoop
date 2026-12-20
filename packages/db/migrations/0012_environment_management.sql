-- Issue #47 WP0: environment management — global env vars, their history, access audit, and the
-- named browser-account extension of `browser_profiles`.
--
-- Three new tables plus four additive columns on `browser_profiles` (no parallel profile table:
-- keeping the existing rows preserves the login-state ciphertext AAD). Secret values never land
-- here — a `secret` env row keeps only a `vault_id` pointer into `shared_secret_vault` and this
-- table's history rows always leave `before_value` / `after_value` null for secrets.
--
-- Idempotent style (`IF NOT EXISTS`) matching 0009/0010: no transaction, drizzle-orm/postgres
-- compatible. The statement separator below is drizzle's splitter token; it intentionally does
-- not appear anywhere in this comment so the splitter cannot mistake the prose for a separator.

CREATE TABLE IF NOT EXISTS "workspace_environment_variables" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"owner_actor_id" text,
	"scope" text DEFAULT 'workspace' NOT NULL,
	"key" text NOT NULL,
	"kind" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"description" text,
	"delivery_mode" text DEFAULT 'sandbox_env' NOT NULL,
	"vault_id" text,
	"plain_value" text,
	"version" integer DEFAULT 1 NOT NULL,
	"updated_by_type" text NOT NULL,
	"updated_by_actor_id" text NOT NULL,
	"updated_by_workflow_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
-- One variable per (workspace, key): a duplicate name is rejected here rather than shadowed.
CREATE UNIQUE INDEX IF NOT EXISTS "workspace_env_vars_workspace_key_idx" ON "workspace_environment_variables" USING btree ("workspace_id","key");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "workspace_env_vars_workspace_idx" ON "workspace_environment_variables" USING btree ("workspace_id");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "environment_variable_history" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"env_id" text NOT NULL,
	"key" text NOT NULL,
	"change" text NOT NULL,
	"before_value" text,
	"after_value" text,
	"source_type" text NOT NULL,
	"source_actor_id" text NOT NULL,
	"workflow_id" text,
	"version" integer NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
-- Upgrade path (Issue #47 P1-2): an existing history table predates `workspace_id`. Add it with
-- an empty-string default so legacy rows stay readable, then best-effort backfill from the still
-- existing env row; un-backfillable orphan rows keep '' and are simply never matched by a tenant
-- query. A fresh database already has the NOT NULL column from CREATE above.
ALTER TABLE "environment_variable_history" ADD COLUMN IF NOT EXISTS "workspace_id" text NOT NULL DEFAULT '';
--> statement-breakpoint
UPDATE "environment_variable_history" h SET "workspace_id" = ev."workspace_id" FROM "workspace_environment_variables" ev WHERE h."env_id" = ev."id" AND h."workspace_id" = '';
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "environment_variable_history_workspace_key_idx" ON "environment_variable_history" USING btree ("workspace_id","key","at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "environment_variable_history_env_idx" ON "environment_variable_history" USING btree ("env_id","at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "environment_variable_history_key_idx" ON "environment_variable_history" USING btree ("key","at");
--> statement-breakpoint
-- `browser_profiles` extension: named-account metadata. `status` stays text (no pg enum), so the
-- new `pending_login` value needs no type change. `remote_profile_ref` already exists from 0006.
ALTER TABLE "browser_profiles" ADD COLUMN IF NOT EXISTS "description" text;
--> statement-breakpoint
ALTER TABLE "browser_profiles" ADD COLUMN IF NOT EXISTS "domain_bindings" jsonb DEFAULT '[]'::jsonb NOT NULL;
--> statement-breakpoint
ALTER TABLE "browser_profiles" ADD COLUMN IF NOT EXISTS "login_method" text DEFAULT 'interactive_local' NOT NULL;
--> statement-breakpoint
ALTER TABLE "browser_profiles" ADD COLUMN IF NOT EXISTS "account_kind" text DEFAULT 'named' NOT NULL;
--> statement-breakpoint
-- P0-2 #1: backfill the additive columns for rows that predate this migration. A legacy
-- `auto.<domain>` session must carry its domain bindings and be flagged `auto`, or the 3A
-- multi-account gate cannot see it and silently reuses the wrong login state.
UPDATE "browser_profiles" SET "domain_bindings" = "allowed_domains" WHERE "domain_bindings" = '[]'::jsonb AND jsonb_array_length("allowed_domains") > 0;
--> statement-breakpoint
UPDATE "browser_profiles" SET "account_kind" = 'auto' WHERE "profile_key" LIKE 'auto.%' AND "account_kind" <> 'auto';
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "access_audit_events" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"actor_type" text NOT NULL,
	"actor_id" text NOT NULL,
	"action" text NOT NULL,
	"target_kind" text NOT NULL,
	"target_key" text NOT NULL,
	"run_id" text,
	"workflow_id" text,
	"meta" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "access_audit_events_target_idx" ON "access_audit_events" USING btree ("workspace_id","target_kind","target_key","created_at");
