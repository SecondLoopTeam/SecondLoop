-- Issue #191 [P0] cache-hit × human-approval deep race.
--
-- (1) `artifacts.invalidated`: a rejected artifact's cache row is kept (so its historical
--     preview/download never 404s) but excluded from cache lookups. It is monotonic: once
--     true it never flips back, so a replay of an old write or a late reject can never
--     resurrect the rejected bytes.
--
-- (2) The cache uniqueness becomes *partial*: only non-invalidated rows are unique per
--     (workspace_id, input_hash). A fresh legitimate recompute of the same hash then inserts
--     a brand-new valid row (new id) without touching the rejected historical row, so the old
--     id keeps resolving (S7) and an old invalidated row can never be overwritten/revived by
--     an id collision.
--
-- (3) `approvals.artifact_id`: the exact artifact a decision is about, so a `reject` can
--     invalidate precisely that row within the trusted run's workspace instead of a broad
--     (node, item, attempt) UPDATE that could hit another workspace's identically-named node
--     (S1/S2).
--
-- Additive, idempotent, transaction-friendly and PGlite/PG17-compatible: `IF NOT EXISTS` /
-- `IF EXISTS`, no CONCURRENTLY and no session/transaction advisory lock.
ALTER TABLE "artifacts" ADD COLUMN IF NOT EXISTS "invalidated" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "approvals" ADD COLUMN IF NOT EXISTS "artifact_id" text;--> statement-breakpoint
DROP INDEX IF EXISTS "artifacts_cache_idx";--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "artifacts_cache_idx" ON "artifacts" USING btree ("workspace_id","input_hash") WHERE "invalidated" = false;
