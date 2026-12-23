-- Issue #89 WP0: MCP server configuration centre. Three tables plus a frozen per-run snapshot.
--
-- `mcp_servers` holds non-sensitive connection detail only. Every secret is a pointer: the
-- `credential_refs` jsonb mirrors the rows in `mcp_server_credentials`, each of which either
-- names an encrypted `shared_secret_vault` entry (`kind = 'vault'`, `vault_id` shaped
-- `mcp.<uuid>`) or an already-exported process env var (`kind = 'env'`). No plaintext credential
-- is ever stored in `config` / `credential_refs` / this table, and `runs.mcp_snapshot` carries
-- only config versions and schema hashes — so a leak into a draft, a snapshot or a log is
-- impossible by construction.
--
-- `mcp_tools` is the cached tool catalogue refreshed by a `tools/list` probe; `schema_hash` /
-- `server_version` give the preflight a stable drift signature without re-reading the live
-- schema. `(workspace_id, server_id, tool_name)` is the primary key.
--
-- `IF NOT EXISTS` + the statement separator marker matches the hand-written, transaction-free,
-- idempotent style of the surrounding migrations (see 0024/0025/0026). No foreign keys, matching
-- the rest of this schema.
CREATE TABLE IF NOT EXISTS "mcp_servers" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"scope" text DEFAULT 'workspace' NOT NULL,
	"name" text NOT NULL,
	"description" text,
	"transport" text NOT NULL,
	"config" jsonb NOT NULL,
	"credential_refs" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "mcp_servers_workspace_name_idx" ON "mcp_servers" USING btree ("workspace_id","name");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "mcp_server_credentials" (
	"workspace_id" text NOT NULL,
	"server_id" text NOT NULL,
	"slot" text NOT NULL,
	"kind" text NOT NULL,
	"vault_id" text,
	"version" integer DEFAULT 1 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "mcp_server_credentials_ws_server_slot_pk" PRIMARY KEY("workspace_id","server_id","slot")
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "mcp_tools" (
	"workspace_id" text NOT NULL,
	"server_id" text NOT NULL,
	"tool_name" text NOT NULL,
	"title" text,
	"description" text,
	"input_schema" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"output_schema" jsonb,
	"annotations" jsonb,
	"schema_hash" text,
	"server_version" integer,
	"enabled" boolean DEFAULT true NOT NULL,
	"last_seen_at" timestamp with time zone,
	"last_error" text,
	CONSTRAINT "mcp_tools_ws_server_tool_pk" PRIMARY KEY("workspace_id","server_id","tool_name")
);
--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN IF NOT EXISTS "mcp_snapshot" jsonb;
