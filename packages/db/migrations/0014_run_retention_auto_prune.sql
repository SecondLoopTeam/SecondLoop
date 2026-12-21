-- Issue #52 milestone 1 (stage A) follow-up — explicit auto-prune opt-in.
--
-- The retention sweep (boot + hourly `runMaintenance.prune`) must be non-destructive by
-- default: an operator who has never configured retention must never have historical runs,
-- artifacts or temp workdirs deleted automatically. `auto_prune_enabled` defaults to false,
-- so a fresh `run_retention_settings` row (or the absence of one) leaves the sweep a no-op;
-- the sweep only acts once the operator saves a policy with this flag on.
--
-- Additive `IF NOT EXISTS`, no BEGIN/COMMIT, matching the rest of the drizzle / neon-http
-- migration set. The statement separator is drizzle's splitter token; this comment avoids it.

ALTER TABLE "run_retention_settings" ADD COLUMN IF NOT EXISTS "auto_prune_enabled" boolean DEFAULT false NOT NULL;
