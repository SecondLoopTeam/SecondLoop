-- Issue #52 milestone 2 (stage B) — Skill-evolution hot inheritance, single-writer gate and
-- absorb queue (WP-B4, strategy B).
--
-- Additive and idempotent, no BEGIN/COMMIT, matching the rest of the drizzle / neon-http
-- migration set. Four independent pieces:
--
--   1. `run_node_variant_overrides` — the runtime-effective variant of one node in one run. A
--      frozen `runs.graph_snapshot` is never rewritten, so a queued item inherits the newest
--      applied variant from this row when it starts, and records its hash in
--      `run_items.variant_hash`.
--   2. `skill_evolution_claims` — the per-`(run, node)` single-writer lease. Acquired and
--      released by one statement each; an expired lease self-heals a dead writer.
--   3. `skill_evolution_absorb_pool` — the queue of evolution requests that arrived while
--      another writer held the claim; drained in order, deduplicated by evidence fingerprint.
--   4. `skill_evolution_proposals.insight_fingerprint` + a duplicate-pending sweep, so one
--      node never carries two pending proposals (the second is superseded, not stacked).
--
-- The statement separator is drizzle's splitter token; the prose above deliberately avoids it.

-- 1. Runtime variant override table.
CREATE TABLE IF NOT EXISTS "run_node_variant_overrides" (
	"run_id" text NOT NULL,
	"node_id" text NOT NULL,
	"workspace_id" text NOT NULL,
	"graph_id" text NOT NULL,
	"proposal_id" text,
	"variant_hash" text NOT NULL,
	"variant" jsonb NOT NULL,
	"applied_revision" integer DEFAULT 0 NOT NULL,
	"applied_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "run_node_variant_overrides_pk" PRIMARY KEY("run_id","node_id")
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "run_node_variant_overrides_graph_idx" ON "run_node_variant_overrides" USING btree ("graph_id","node_id");
--> statement-breakpoint

-- 2. Per-(run, node) single-writer lease.
CREATE TABLE IF NOT EXISTS "skill_evolution_claims" (
	"run_id" text NOT NULL,
	"node_id" text NOT NULL,
	"holder" text,
	"acquired_at" timestamp with time zone,
	"expires_at" timestamp with time zone,
	CONSTRAINT "skill_evolution_claims_pk" PRIMARY KEY("run_id","node_id")
);
--> statement-breakpoint

-- 3. Absorb queue for requests that lost the claim race.
CREATE TABLE IF NOT EXISTS "skill_evolution_absorb_pool" (
	"run_id" text NOT NULL,
	"node_id" text NOT NULL,
	"attempt" integer NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"fingerprint" text NOT NULL,
	"reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "skill_evolution_absorb_pool_pk" PRIMARY KEY("run_id","node_id","attempt")
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "skill_evolution_absorb_pool_pending_idx" ON "skill_evolution_absorb_pool" USING btree ("run_id","node_id","status");
--> statement-breakpoint

-- 4. Proposals remember the evidence they answer, and never stack two pendings per node.
ALTER TABLE "skill_evolution_proposals" ADD COLUMN IF NOT EXISTS "insight_fingerprint" text;
--> statement-breakpoint
UPDATE "skill_evolution_proposals" AS stale
SET "status" = 'rejected'
WHERE stale."status" = 'pending'
	AND EXISTS (
		SELECT 1
		FROM "skill_evolution_proposals" AS newer
		WHERE newer."graph_id" = stale."graph_id"
			AND newer."node_id" = stale."node_id"
			AND newer."status" = 'pending'
			AND (
				newer."created_at" > stale."created_at"
				OR (newer."created_at" = stale."created_at" AND newer."id" > stale."id")
			)
	);