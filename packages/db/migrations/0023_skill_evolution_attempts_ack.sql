-- Issue #68 — read marker on evolution execution attempts.
--
-- Additive and idempotent, no BEGIN/COMMIT, matching the rest of the migration set.
--
-- A failed attempt is a user-visible record in its own right (「优化失败」four-state card and
-- the records drawer), so it carries the same `acknowledged_at` marker the proposals table
-- already has. Null means unread. Suppressed attempts (`skipped`) are never listed, so the
-- column only ever marks failed/running rows read.
--
-- The statement separator is drizzle's splitter token; the prose above deliberately avoids it.

ALTER TABLE "skill_evolution_attempts" ADD COLUMN IF NOT EXISTS "acknowledged_at" timestamp with time zone;