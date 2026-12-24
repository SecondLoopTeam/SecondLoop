-- Issue #107 Wave 0: persist the desensitised auth-wall evidence on a browser session.
--
-- Additive and nullable: older sessions and public skills that ran directly have no evidence,
-- and the column is never required for the row to be valid (100% backwards compatible). The
-- value is always the output of `sanitizeAuthWallEvidence`, so no raw page text, input value or
-- sensitive URL parameter ever lands here. `checkpoint_meta` is intentionally NOT overloaded.
ALTER TABLE "browser_sessions" ADD COLUMN IF NOT EXISTS "auth_wall_evidence" jsonb;
