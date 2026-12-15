-- Phase 1 WP1.1: the encrypted browser login-state domain and ephemeral session table.
--
-- Two tables, both keyed by (workspace_id, owner_actor_id, ...). Login state is authentication
-- material (cookies, localStorage, sessionStorage, IndexedDB) and must never ride the
-- `artifacts`/IStorage path, so it gets its own encrypted column here. Every statement is
-- `IF NOT EXISTS` so a database whose guard table lags its actual shape can still apply this.
CREATE TABLE IF NOT EXISTS "browser_profiles" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"owner_actor_id" text NOT NULL,
	"profile_key" text NOT NULL,
	"display_name" text NOT NULL,
	"start_url" text NOT NULL,
	"allowed_domains" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"status" text DEFAULT 'pending_login' NOT NULL,
	"encrypted_state_blob" text,
	"state_storage_uri" text,
	"remote_profile_ref" text,
	"state_version" integer DEFAULT 0 NOT NULL,
	"last_verified_at" timestamp with time zone,
	"expires_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
-- One profile per (workspace, owner, key): the CAS upsert and per-tab settings page rely on
-- this uniqueness to reject a duplicate rather than create a second row.
CREATE UNIQUE INDEX IF NOT EXISTS "browser_profiles_owner_key_idx" ON "browser_profiles" USING btree ("workspace_id","owner_actor_id","profile_key");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "browser_profiles_workspace_owner_idx" ON "browser_profiles" USING btree ("workspace_id","owner_actor_id");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "browser_sessions" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"owner_actor_id" text NOT NULL,
	"profile_id" text,
	"run_id" text,
	"node_id" text,
	"attempt" integer,
	"mode" text NOT NULL,
	"status" text NOT NULL,
	"provider_kind" text NOT NULL,
	"provider_session_ref" text NOT NULL,
	"allowed_domains" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"checkpoint_meta" jsonb,
	"last_activity_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"closed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "browser_sessions_workspace_status_idx" ON "browser_sessions" USING btree ("workspace_id","status");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "browser_sessions_run_node_idx" ON "browser_sessions" USING btree ("run_id","node_id","attempt");
--> statement-breakpoint
-- The reaper scans `status = open` ordered by `expires_at`; this is the index that scan uses.
CREATE INDEX IF NOT EXISTS "browser_sessions_expires_idx" ON "browser_sessions" USING btree ("status","expires_at");
