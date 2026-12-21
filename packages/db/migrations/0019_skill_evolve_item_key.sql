-- Issue #52 milestone 2 (stage B) review P0-3 — the absorb queue needs the item dimension.
--
-- Two items of one node run with the same `attempt` (both are attempt 1), so the pool's
-- `(run_id, node_id, attempt)` key made the second item's parked evolution request collide with
-- the first and be swallowed by `ON CONFLICT DO NOTHING`. Widening the key to
-- `(run_id, node_id, item_key, attempt)` gives each item its own row; `item_key = ''` keeps the
-- whole-step case byte-identical to the old key.
--
-- Additive and idempotent (no BEGIN/COMMIT), matching the rest of the drizzle / neon-http set.
-- The statement separator is drizzle's splitter token; the prose above avoids it.

ALTER TABLE "skill_evolution_absorb_pool" ADD COLUMN IF NOT EXISTS "item_key" text DEFAULT '' NOT NULL;
--> statement-breakpoint
ALTER TABLE "skill_evolution_absorb_pool" DROP CONSTRAINT IF EXISTS "skill_evolution_absorb_pool_pk";
--> statement-breakpoint
ALTER TABLE "skill_evolution_absorb_pool" ADD CONSTRAINT "skill_evolution_absorb_pool_pk" PRIMARY KEY ("run_id","node_id","item_key","attempt");
--> statement-breakpoint
DROP INDEX IF EXISTS "skill_evolution_absorb_pool_pending_idx";
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "skill_evolution_absorb_pool_pending_idx" ON "skill_evolution_absorb_pool" USING btree ("run_id","node_id","item_key","status");