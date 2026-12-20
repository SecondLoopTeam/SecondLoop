import { and, eq, sql } from 'drizzle-orm';
import type {
  PutSecretParams,
  SecretRef,
  SecretVaultDescription,
  SecretVaultPort,
} from '@secondloop/core';
import type { RepositoryDb } from '@secondloop/db';
import { sharedSecretVault } from '@secondloop/db/schema';
import { decryptWithOptions, encryptWithOptions } from './credential-crypto.js';

/**
 * Self-hosted `SecretVaultPort` over the `shared_secret_vault` table (Issue #33 §2.2).
 *
 * Shared sensitive parameters are authentication material, so this mirrors the browser
 * profile store's two invariants:
 *
 * 1. **No `db.transaction()`.** The cloud adapter targets `drizzle-orm/neon-http`, which has
 *    no interactive transactions. Every write here is a single statement; the unconditional
 *    `put` is an atomic `insert ... on conflict do update`, and the compare-and-set `put` is a
 *    single conditional `UPDATE ... WHERE version = expected`.
 * 2. **Purpose-separated, tenant-bound ciphertext.** The value is AES-256-GCM encrypted under
 *    the `shared-secret-params` purpose subkey (independent of the provider-credential and
 *    browser-state keys), with `(workspaceId, vaultId)` bound as AAD so a row copied to
 *    another tenant fails the tag rather than decrypting into the wrong place.
 */

/** AES/AAD purpose. Distinct from `provider-credentials` and `browser-profile-state`. */
const SECRET_PURPOSE = 'shared-secret-params';

/** AAD binds ciphertext to its exact (workspace, vault) row; a copied row fails to decrypt. */
function aadFor(workspaceId: string, vaultId: string): string {
  return `secondloop/shared-secret/v1:${workspaceId}:${vaultId}`;
}

/**
 * Thrown when a CAS `put` loses to a newer write (stale `expectedVersion`).
 *
 * A distinct class so the HTTP layer can answer 409 rather than treating a race like an
 * internal error. `expectedVersion: 0` means "create only if absent", matching the port's
 * in-memory reference.
 */
export class SecretVersionConflictError extends Error {
  constructor(vaultId: string, expectedVersion: number, foundVersion: number) {
    super(
      `SecretVault CAS conflict on "${vaultId}": expected version ${String(
        expectedVersion,
      )}, found ${String(foundVersion)}`,
    );
    this.name = 'SecretVersionConflictError';
  }
}

export interface SelfhostSecretVaultOptions {
  db: RepositoryDb;
  /** Deployment root secret; the `shared-secret-params` subkey is derived from it. */
  rootSecret: string;
}

export interface SelfhostSecretVault extends SecretVaultPort {}

export function createSelfhostSecretVault(
  options: SelfhostSecretVaultOptions,
): SelfhostSecretVault {
  const { db, rootSecret } = options;

  const encrypt = (workspaceId: string, vaultId: string, value: string): string =>
    encryptWithOptions(rootSecret, value, {
      purpose: SECRET_PURPOSE,
      aad: aadFor(workspaceId, vaultId),
    });

  const decrypt = (workspaceId: string, vaultId: string, ciphertext: string): string =>
    decryptWithOptions(rootSecret, ciphertext, {
      purpose: SECRET_PURPOSE,
      aad: aadFor(workspaceId, vaultId),
    });

  const rowWhere = (workspaceId: string, vaultId: string) =>
    and(eq(sharedSecretVault.workspaceId, workspaceId), eq(sharedSecretVault.vaultId, vaultId));

  return {
    async put({ workspaceId, vaultId, value, expectedVersion }: PutSecretParams): Promise<SecretRef> {
      const ciphertext = encrypt(workspaceId, vaultId, value);

      if (expectedVersion === undefined) {
        // Unconditional upsert: one statement, version bumps on every overwrite, first write
        // lands at 1 via the column default.
        const rows = await db
          .insert(sharedSecretVault)
          .values({ workspaceId, vaultId, key: vaultId, ciphertext, version: 1 })
          .onConflictDoUpdate({
            target: [sharedSecretVault.workspaceId, sharedSecretVault.vaultId],
            set: {
              ciphertext,
              version: sql`${sharedSecretVault.version} + 1`,
              updatedAt: new Date(),
            },
          })
          .returning({ version: sharedSecretVault.version });
        const row = rows[0];
        if (row === undefined) throw new Error('shared secret upsert returned no row');
        return { vaultId, version: row.version, filled: true };
      }

      // CAS: a single conditional UPDATE lands only when the stored version matches.
      const updated = await db
        .update(sharedSecretVault)
        .set({ ciphertext, version: sql`${sharedSecretVault.version} + 1`, updatedAt: new Date() })
        .where(and(rowWhere(workspaceId, vaultId), eq(sharedSecretVault.version, expectedVersion)))
        .returning({ version: sharedSecretVault.version });
      const updatedRow = updated[0];
      if (updatedRow !== undefined) return { vaultId, version: updatedRow.version, filled: true };

      // Nothing matched. Distinguish "row exists with a different version" (a real conflict)
      // from "row is absent" (only creatable when the caller expected version 0).
      const existing = await db
        .select({ version: sharedSecretVault.version })
        .from(sharedSecretVault)
        .where(rowWhere(workspaceId, vaultId))
        .limit(1);
      const existingRow = existing[0];
      if (existingRow !== undefined) {
        throw new SecretVersionConflictError(vaultId, expectedVersion, existingRow.version);
      }
      if (expectedVersion !== 0) {
        throw new SecretVersionConflictError(vaultId, expectedVersion, 0);
      }
      // Create-only with expectedVersion 0. `onConflictDoNothing` keeps a concurrent insert
      // from turning this into a lost update: the loser sees no row and reports a conflict.
      const inserted = await db
        .insert(sharedSecretVault)
        .values({ workspaceId, vaultId, key: vaultId, ciphertext, version: 1 })
        .onConflictDoNothing()
        .returning({ version: sharedSecretVault.version });
      const insertedRow = inserted[0];
      if (insertedRow === undefined) {
        throw new SecretVersionConflictError(vaultId, expectedVersion, 1);
      }
      return { vaultId, version: insertedRow.version, filled: true };
    },

    async get(workspaceId: string, vaultId: string): Promise<string | null> {
      const rows = await db
        .select({ ciphertext: sharedSecretVault.ciphertext })
        .from(sharedSecretVault)
        .where(rowWhere(workspaceId, vaultId))
        .limit(1);
      const row = rows[0];
      if (row === undefined) return null;
      // A wrong key, a tampered byte or a mismatched AAD all throw here — loudly, on purpose.
      return decrypt(workspaceId, vaultId, row.ciphertext);
    },

    async describe(workspaceId: string, vaultId: string): Promise<SecretVaultDescription | null> {
      // Metadata only: never select `ciphertext` (or anything derived from it) on this path.
      const rows = await db
        .select({
          version: sharedSecretVault.version,
          createdAt: sharedSecretVault.createdAt,
          updatedAt: sharedSecretVault.updatedAt,
        })
        .from(sharedSecretVault)
        .where(rowWhere(workspaceId, vaultId))
        .limit(1);
      const row = rows[0];
      if (row === undefined) return null;
      return {
        vaultId,
        version: row.version,
        filled: true,
        createdAt: row.createdAt.toISOString(),
        updatedAt: row.updatedAt.toISOString(),
      };
    },

    async delete(workspaceId: string, vaultId: string): Promise<void> {
      await db.delete(sharedSecretVault).where(rowWhere(workspaceId, vaultId));
    },
  };
}
