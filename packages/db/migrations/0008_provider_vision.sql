-- Issue #25 Cap1: multimodal vision probe verdict on a provider credential.
--
-- Three-state so an unclassifiable probe (timeout, 5xx, an unrelated 400) is recorded as
-- `unknown` rather than a false negative. `IF NOT EXISTS` matches the idempotent style of
-- the rest of the migration set (no transaction, drizzle-orm/neon-http compatible).
ALTER TABLE "provider_credentials" ADD COLUMN IF NOT EXISTS "supports_vision" text DEFAULT 'unknown' NOT NULL;
