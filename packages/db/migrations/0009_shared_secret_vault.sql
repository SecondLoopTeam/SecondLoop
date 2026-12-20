-- Issue #33 WP1: the shared sensitive-parameter vault.
--
-- A shared parameter marked `secret` is never written into the draft / run / undo JSON. The
-- snapshot carries only a SecretRef pointer; the plaintext lives AES-256-GCM-encrypted here,
-- one row per (workspace_id, vault_id). `ciphertext` is opaque to this layer (the credential
-- layer owns the encoding), and `version` is the monotonic CAS token a referencing step's
-- hash folds in so a secret change invalidates exactly the steps that use it.
--
-- `IF NOT EXISTS` matches the idempotent style of the rest of the migration set (no
-- transaction, drizzle-orm/neon-http compatible).
CREATE TABLE IF NOT EXISTS "shared_secret_vault" (
	"workspace_id" text NOT NULL,
	"vault_id" text NOT NULL,
	"key" text NOT NULL,
	"ciphertext" text NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "shared_secret_vault_workspace_id_vault_id_pk" PRIMARY KEY("workspace_id","vault_id")
);
