-- Issue #52 milestone 2 (stage B) — persisted per-node auto-release gate (WP-B3).
--
-- Additive and idempotent, no BEGIN/COMMIT, matching the rest of the drizzle / neon-http
-- migration set. `GET .../items` derives `autoRelease` from whether the output artifact
-- requires approval; this row is the operator's explicit override so the setting survives a
-- replay and applies to items the node produces after the toggle. One row per (run, node).
--
-- The statement separator is drizzle's splitter token; the prose above deliberately avoids it.

CREATE TABLE IF NOT EXISTS "run_node_auto_release" (
	"run_id" text NOT NULL,
	"node_id" text NOT NULL,
	"enabled" boolean DEFAULT false NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "run_node_auto_release_pk" PRIMARY KEY("run_id","node_id")
);
