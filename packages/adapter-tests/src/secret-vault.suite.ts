import type { SecretVaultPort } from '@secondloop/core';
import { describe, expect, it } from 'vitest';
import { uniqueId } from './support.js';

/**
 * The `SecretVaultPort` contract (Issue #33 §2.2).
 *
 * Every adapter that stores shared sensitive parameters must satisfy this suite: the
 * self-hosted AES-256-GCM vault, the future commercial-cloud KMS/tenant vault (M2 / #34), and
 * the in-memory reference implementation exported below. The shared assertions are exactly the
 * guarantees the workflow layer depends on — plaintext round-trips, `describe` never leaks it,
 * versions bump monotonically, deletes are idempotent, and tenants are isolated.
 */
export function describeSecretVaultPortContract(
  name: string,
  factory: () => SecretVaultPort | Promise<SecretVaultPort>,
): void {
  describe(`SecretVaultPort contract (${name})`, () => {
    it('put stores a secret and returns a filled SecretRef', async () => {
      const vault = await factory();
      const workspaceId = uniqueId('ws');
      const vaultId = uniqueId('vault');
      const ref = await vault.put({ workspaceId, vaultId, value: 'hunter2' });

      expect(ref.vaultId).toBe(vaultId);
      expect(ref.filled).toBe(true);
      expect(ref.version).toBeGreaterThanOrEqual(1);
    });

    it('get returns exactly the plaintext that was put', async () => {
      const vault = await factory();
      const workspaceId = uniqueId('ws');
      const vaultId = uniqueId('vault');
      const secret = 'fixture-secret-value';
      await vault.put({ workspaceId, vaultId, value: secret });

      await expect(vault.get(workspaceId, vaultId)).resolves.toBe(secret);
    });

    it('get returns null for an unknown secret', async () => {
      const vault = await factory();
      await expect(vault.get(uniqueId('ws'), uniqueId('vault'))).resolves.toBeNull();
    });

    it('describe exposes metadata but never the plaintext', async () => {
      const vault = await factory();
      const workspaceId = uniqueId('ws');
      const vaultId = uniqueId('vault');
      const secret = `describe-me-${uniqueId('x')}`;
      const ref = await vault.put({ workspaceId, vaultId, value: secret });

      const description = await vault.describe(workspaceId, vaultId);
      expect(description).not.toBeNull();
      expect(description?.vaultId).toBe(vaultId);
      expect(description?.filled).toBe(true);
      expect(description?.version).toBe(ref.version);
      expect(JSON.stringify(description)).not.toContain(secret);
      // The metadata type deliberately has no `value` field at all.
      expect(Object.prototype.hasOwnProperty.call(description ?? {}, 'value')).toBe(false);
    });

    it('describe returns null for an unknown secret', async () => {
      const vault = await factory();
      await expect(vault.describe(uniqueId('ws'), uniqueId('vault'))).resolves.toBeNull();
    });

    it('put bumps the version monotonically on overwrite', async () => {
      const vault = await factory();
      const workspaceId = uniqueId('ws');
      const vaultId = uniqueId('vault');
      const first = await vault.put({ workspaceId, vaultId, value: 'one' });
      const second = await vault.put({ workspaceId, vaultId, value: 'two' });

      expect(second.version).toBeGreaterThan(first.version);
      await expect(vault.get(workspaceId, vaultId)).resolves.toBe('two');
    });

    it('put honours expectedVersion: a match succeeds, a stale value is rejected', async () => {
      const vault = await factory();
      const workspaceId = uniqueId('ws');
      const vaultId = uniqueId('vault');
      const first = await vault.put({ workspaceId, vaultId, value: 'a' });
      const second = await vault.put({
        workspaceId,
        vaultId,
        value: 'b',
        expectedVersion: first.version,
      });
      expect(second.version).toBeGreaterThan(first.version);

      await expect(
        vault.put({ workspaceId, vaultId, value: 'c', expectedVersion: first.version }),
      ).rejects.toThrow();
      // The stale write must not have clobbered the newer value.
      await expect(vault.get(workspaceId, vaultId)).resolves.toBe('b');
    });

    it('delete removes the secret and is idempotent', async () => {
      const vault = await factory();
      const workspaceId = uniqueId('ws');
      const vaultId = uniqueId('vault');
      await vault.put({ workspaceId, vaultId, value: 'bye' });

      await vault.delete(workspaceId, vaultId);
      await expect(vault.get(workspaceId, vaultId)).resolves.toBeNull();
      await expect(vault.describe(workspaceId, vaultId)).resolves.toBeNull();
      // Deleting an absent secret is a no-op, not an error.
      await expect(vault.delete(workspaceId, vaultId)).resolves.toBeUndefined();
    });

    it('isolates secrets by workspace (tenant / AAD binding)', async () => {
      const vault = await factory();
      const vaultId = uniqueId('vault');
      const workspaceA = uniqueId('ws-a');
      const workspaceB = uniqueId('ws-b');
      await vault.put({ workspaceId: workspaceA, vaultId, value: 'secret-a' });
      await vault.put({ workspaceId: workspaceB, vaultId, value: 'secret-b' });

      await expect(vault.get(workspaceA, vaultId)).resolves.toBe('secret-a');
      await expect(vault.get(workspaceB, vaultId)).resolves.toBe('secret-b');

      await vault.delete(workspaceA, vaultId);
      await expect(vault.get(workspaceA, vaultId)).resolves.toBeNull();
      // Deleting in one tenant must not touch the identically-named secret in another.
      await expect(vault.get(workspaceB, vaultId)).resolves.toBe('secret-b');
    });
  });
}

interface StoredSecret {
  value: string;
  version: number;
  createdAt: string;
  updatedAt: string;
}

/**
 * An in-memory `SecretVaultPort` used only by the contract suite as its known-good target.
 *
 * NOT a production adapter — it stores plaintext in a Map. Its job is to prove the suite can be
 * satisfied by a correct implementation and to give future adapters a local reference.
 */
export function createInMemorySecretVault(): SecretVaultPort {
  const store = new Map<string, StoredSecret>();
  const keyOf = (workspaceId: string, vaultId: string): string => `${workspaceId}\u0000${vaultId}`;
  const now = (): string => new Date().toISOString();

  return {
    async put({ workspaceId, vaultId, value, expectedVersion }) {
      const key = keyOf(workspaceId, vaultId);
      const existing = store.get(key);
      if (expectedVersion !== undefined) {
        const currentVersion = existing?.version ?? 0;
        if (currentVersion !== expectedVersion) {
          throw new Error(
            `SecretVault CAS conflict on "${vaultId}": expected version ${expectedVersion}, found ${currentVersion}`,
          );
        }
      }
      const version = (existing?.version ?? 0) + 1;
      store.set(key, {
        value,
        version,
        createdAt: existing?.createdAt ?? now(),
        updatedAt: now(),
      });
      return { vaultId, version, filled: true };
    },

    async get(workspaceId, vaultId) {
      return store.get(keyOf(workspaceId, vaultId))?.value ?? null;
    },

    async describe(workspaceId, vaultId) {
      const entry = store.get(keyOf(workspaceId, vaultId));
      if (entry === undefined) return null;
      return {
        vaultId,
        version: entry.version,
        filled: true,
        createdAt: entry.createdAt,
        updatedAt: entry.updatedAt,
      };
    },

    async delete(workspaceId, vaultId) {
      store.delete(keyOf(workspaceId, vaultId));
    },
  };
}
