-- Issue #20: self-hosted "allow and remember" grants for local/private browser origins.
--
-- One row per (workspace_id, owner_actor_id, origin), where origin is normalized to
-- `scheme://host[:port]` (default http/https ports omitted). Every statement is
-- `IF NOT EXISTS` and there is no transaction, matching the rest of the migration set and
-- staying compatible with drizzle-orm/neon-http.
CREATE TABLE IF NOT EXISTS "browser_local_access_grants" (
	"workspace_id" text NOT NULL,
	"owner_actor_id" text NOT NULL,
	"origin" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "browser_local_access_grants_owner_origin_idx" ON "browser_local_access_grants" USING btree ("workspace_id","owner_actor_id","origin");
