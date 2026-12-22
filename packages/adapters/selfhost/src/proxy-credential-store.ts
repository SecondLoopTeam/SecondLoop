import { randomUUID } from 'node:crypto';
import type { ProxyNodeCredential, SecretVaultPort } from '@secondloop/core';

/**
 * Proxy-node credential persistence (Issue #57 M4a).
 *
 * Mirrors the `environment-store.ts` secret branch exactly: a node stores only a `vault_id`
 * pointer and the opaque credential blob lives in the unified `shared_secret_vault`, encrypted
 * under AAD `(workspaceId, vaultId)`. Every rotate writes a brand-new `proxy.<uuid>` row and the
 * caller switches the node pointer by CAS afterwards, deleting the old row only once the switch
 * commits — so a stale concurrent write can never leave a node pointing at a half-written secret.
 *
 * The credential is serialized to a JSON string before it reaches the vault; the vault (not this
 * module) is responsible for encryption. `read` is the trusted control-plane path used only by the
 * egress dialer, never by a route response.
 */

const VAULT_PREFIX = 'proxy.';

export interface ProxyCredentialVaultOptions {
  vault: SecretVaultPort;
}

export interface ProxyCredentialVault {
  /** Write a credential into a fresh `proxy.<uuid>` vault row and return its id. */
  write(workspaceId: string, credential: ProxyNodeCredential): Promise<string>;
  /** Delete a vault row (idempotent: a missing row is not an error). */
  remove(workspaceId: string, vaultId: string): Promise<void>;
  /** Decrypt + parse a credential for the trusted dialer; `null` when absent or unparseable. */
  read(workspaceId: string, vaultId: string): Promise<ProxyNodeCredential | null>;
}

/** True when a credential carries at least one field worth persisting. */
export function credentialHasContent(credential: ProxyNodeCredential): boolean {
  return Object.keys(credential).length > 0;
}

/** Keep only the known credential fields; drop anything else so a hand-edited body cannot smuggle data. */
export function sanitizeCredential(value: unknown): ProxyNodeCredential | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const credential: ProxyNodeCredential = {};
  if (typeof raw['username'] === 'string' && raw['username'] !== '') {
    credential.username = raw['username'];
  }
  if (typeof raw['password'] === 'string' && raw['password'] !== '') {
    credential.password = raw['password'];
  }
  if (raw['extra'] !== null && typeof raw['extra'] === 'object' && !Array.isArray(raw['extra'])) {
    const extra: Record<string, string> = {};
    for (const [key, entry] of Object.entries(raw['extra'] as Record<string, unknown>)) {
      if (typeof entry === 'string') extra[key] = entry;
    }
    if (Object.keys(extra).length > 0) credential.extra = extra;
  }
  return credential;
}

function isNodeCredential(value: unknown): value is ProxyNodeCredential {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (record['username'] !== undefined && typeof record['username'] !== 'string') return false;
  if (record['password'] !== undefined && typeof record['password'] !== 'string') return false;
  if (record['extra'] !== undefined) {
    if (record['extra'] === null || typeof record['extra'] !== 'object' || Array.isArray(record['extra'])) {
      return false;
    }
  }
  return true;
}

export function createProxyCredentialVault(
  options: ProxyCredentialVaultOptions,
): ProxyCredentialVault {
  const { vault } = options;
  return {
    async write(workspaceId: string, credential: ProxyNodeCredential): Promise<string> {
      const vaultId = `${VAULT_PREFIX}${randomUUID()}`;
      await vault.put({ workspaceId, vaultId, value: JSON.stringify(credential) });
      return vaultId;
    },
    async remove(workspaceId: string, vaultId: string): Promise<void> {
      await vault.delete(workspaceId, vaultId);
    },
    async read(workspaceId: string, vaultId: string): Promise<ProxyNodeCredential | null> {
      const raw = await vault.get(workspaceId, vaultId);
      if (raw === null) return null;
      try {
        const parsed: unknown = JSON.parse(raw);
        return isNodeCredential(parsed) ? parsed : null;
      } catch {
        return null;
      }
    },
  };
}
