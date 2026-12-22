-- Issue #57 (M1 contract freeze) — proxy / anti-bot storage.
--
-- Why: the settings centre's "网络代理与反爬" section, the run-time egress relay and the future
-- commercial-cloud adapter (#56) need a single durable model for proxy nodes, pools, per-site
-- routing rules, sticky bindings and connectivity probes. Credentials never land in these
-- tables: a node stores only a `vault_id` pointer into `shared_secret_vault`, encrypted under
-- AAD `(workspace_id, vault_id)` — deliberately not the browser-profile triple.
--
-- Seven additive tables (six proxy tables plus the workspace policy singleton), all
-- `IF NOT EXISTS`, no transaction, matching the rest of the drizzle / neon-http migration set.
-- The statement separator is drizzle's splitter token; no comment in this file contains that
-- token's text, so the splitter cannot mistake prose for a separator.

CREATE TABLE IF NOT EXISTS "proxy_nodes" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"name" text NOT NULL,
	"protocol" text NOT NULL,
	"host" text NOT NULL,
	"port" integer NOT NULL,
	"vault_id" text,
	"remote_dns" boolean DEFAULT false NOT NULL,
	"tags" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"health" text DEFAULT 'unknown' NOT NULL,
	"last_checked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
-- One node name per workspace: a duplicate is rejected here rather than shadowed.
CREATE UNIQUE INDEX IF NOT EXISTS "proxy_nodes_workspace_name_idx" ON "proxy_nodes" USING btree ("workspace_id","name");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "proxy_nodes_workspace_enabled_idx" ON "proxy_nodes" USING btree ("workspace_id","enabled");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "proxy_pools" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"name" text NOT NULL,
	"mode" text DEFAULT 'static_nodes' NOT NULL,
	"template_node_id" text,
	"session_username_template" text,
	"strategy" text DEFAULT 'rendezvous' NOT NULL,
	"sticky_window_sec" integer DEFAULT 86400 NOT NULL,
	"on_node_failure" text DEFAULT 'switch_with_trust_invalidation' NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "proxy_pools_workspace_enabled_idx" ON "proxy_pools" USING btree ("workspace_id","enabled");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "proxy_pool_nodes" (
	"pool_id" text NOT NULL,
	"node_id" text NOT NULL,
	"workspace_id" text NOT NULL,
	"weight" integer DEFAULT 1 NOT NULL,
	"position" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "proxy_pool_nodes_pool_id_node_id_pk" PRIMARY KEY("pool_id","node_id")
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "proxy_pool_nodes_pool_idx" ON "proxy_pool_nodes" USING btree ("workspace_id","pool_id");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "proxy_rules" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"scope" text DEFAULT 'domain' NOT NULL,
	"pattern" text DEFAULT '' NOT NULL,
	"target_kind" text DEFAULT 'direct' NOT NULL,
	"target_id" text,
	"humanize_pacing" boolean DEFAULT false NOT NULL,
	"trust_cookie_domains" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"position" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "proxy_rules_workspace_scope_idx" ON "proxy_rules" USING btree ("workspace_id","scope","position");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "proxy_bindings" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"subject_key" text NOT NULL,
	"pool_id" text NOT NULL,
	"node_id" text,
	"sticky_key" text NOT NULL,
	"window_id" bigint NOT NULL,
	"state" text DEFAULT 'active' NOT NULL,
	"expires_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
-- The sticky-session identity: one binding per (workspace, subject, pool, window).
CREATE UNIQUE INDEX IF NOT EXISTS "proxy_bindings_scope_idx" ON "proxy_bindings" USING btree ("workspace_id","subject_key","pool_id","window_id");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "proxy_test_results" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"node_id" text NOT NULL,
	"ok" boolean NOT NULL,
	"latency_ms" integer,
	"stage" text NOT NULL,
	"message" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "proxy_test_results_node_idx" ON "proxy_test_results" USING btree ("workspace_id","node_id","created_at");
--> statement-breakpoint
-- Workspace-level policy top bar: one singleton row per workspace (Issue #57 M1).
CREATE TABLE IF NOT EXISTS "browser_antibot_settings" (
	"workspace_id" text PRIMARY KEY NOT NULL,
	"default_egress_kind" text DEFAULT 'direct' NOT NULL,
	"default_egress_target_id" text,
	"headful_mode_ack" boolean DEFAULT false NOT NULL,
	"humanize_default" boolean DEFAULT false NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
