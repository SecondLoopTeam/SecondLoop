-- Issue #191 [P0] cache-hit × human-approval deep race.
--
-- (1) `artifacts.invalidated`: a rejected artifact's cache row is kept (so its historical
--     preview/download never 404s) but excluded from cache lookups. It is monotonic: once
--     true it never flips back, so a replay of an old write or a late reject can never
--     resurrect the rejected bytes.
--
-- (2) `artifacts_cache_idx` becomes a NON-unique partial index over valid rows. Artifacts are
--     immutable per id: an unapproved artifact from run A and a fresh recompute from run B may
--     coexist for the same (workspace_id, input_hash) without either overwriting the other's
--     id/run_id. `seedArtifact` inserts with `ON CONFLICT (id) DO NOTHING` (never resurrecting a
--     rejected id, never colliding with another row's primary key) and
--     `findCachedArtifactByInputHash` deterministically picks the newest valid row.
--
-- (3) `approvals.artifact_id`: the exact artifact a `reject` is about, so the signal invalidates
--     precisely that row within the trusted run's workspace instead of a broad
--     (node, item, attempt) UPDATE that could hit another workspace's identically-named node.
--
-- Additive, idempotent, transaction-friendly and PGlite/PG17-compatible: `IF NOT EXISTS` /
-- `IF EXISTS`, no CONCURRENTLY and no session/transaction advisory lock.
ALTER TABLE "artifacts" ADD COLUMN IF NOT EXISTS "invalidated" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "approvals" ADD COLUMN IF NOT EXISTS "artifact_id" text;--> statement-breakpoint
DROP INDEX IF EXISTS "artifacts_cache_idx";--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "artifacts_cache_idx" ON "artifacts" USING btree ("workspace_id","input_hash") WHERE "invalidated" = false;
