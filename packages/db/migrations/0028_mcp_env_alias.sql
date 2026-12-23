-- Issue #89 R1 fix: stdio env slots may bind a target env name to a differently-named workspace
-- env key (e.g. `GITHUB_TOKEN` ← `{{env:GITHUB_PAT}}`). Only the non-secret source key name is
-- stored here; the resolved value never leaves the vault/env store.
ALTER TABLE "mcp_server_credentials" ADD COLUMN IF NOT EXISTS "env_key" text;
