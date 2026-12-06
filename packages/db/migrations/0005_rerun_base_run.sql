-- M1.6: a re-run carries the artifacts of the run it replaces.
--
-- `POST /runs/:runId/nodes/:nodeId/rerun` starts a *new* run seeded at one step. Everything
-- upstream of that step must keep the bytes the previous run produced — only the seeded
-- subtree is being recomputed. Nothing recorded that link, so the new run loaded its own
-- (empty) artifact set, the seeded step dispatched with an empty `/workspace/input`, and the
-- container failed on `cannot read output manifest` because it never received its input.
--
-- A nullable column rather than a copy of the rows: `artifacts_cache_idx` is unique on
-- (workspace_id, input_hash), so duplicating a parent's rows would collide, and the
-- interpreter already knows how to seed from an envelope map.
ALTER TABLE "runs" ADD COLUMN IF NOT EXISTS "base_run_id" text;
--> statement-breakpoint
-- Every re-run reads its parent by this column, so the lookup wants its own index.
CREATE INDEX IF NOT EXISTS "runs_base_run_idx" ON "runs" USING btree ("base_run_id");