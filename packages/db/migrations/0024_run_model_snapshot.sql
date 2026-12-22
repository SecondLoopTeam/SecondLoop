-- Issue #64 (Ticket 3) — freeze the per-step model binding snapshot on each run.
--
-- One nullable jsonb column: runs created before this migration have no snapshot, and a run
-- whose preflight failed never writes one. The persisted shape is `RunModelSnapshotV1` in
-- `@secondloop/core` — model metadata and resolved thinking/temperature only, never an API key
-- or endpoint (the credential stays owned by the channel adapter).
--
-- Idempotent so a database whose migration history table was restored empty can re-apply it
-- safely alongside the other `IF NOT EXISTS` migrations (see AGENTS.md).

ALTER TABLE "runs" ADD COLUMN IF NOT EXISTS "model_snapshot" jsonb;
