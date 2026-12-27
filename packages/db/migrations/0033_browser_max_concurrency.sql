-- Issue #158: workspace-configurable browser concurrency ceiling.
--
-- Additive and nullable: NULL follows the deployment default
-- (SECONDLOOP_BROWSER_MAX_CONCURRENCY, falling back to 2), so existing workspaces keep their
-- current behaviour without a backfill. The proxy store validates persisted values to 1..8.
ALTER TABLE "browser_antibot_settings" ADD COLUMN IF NOT EXISTS "browser_max_concurrency" integer;
