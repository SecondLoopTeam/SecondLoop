import { randomUUID } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import type {
  BrowserProfileStatus,
  BrowserProfileStorePort,
  BrowserProfileSummary,
  SaveEncryptedBrowserStateParams,
  SerializedBrowserState,
  UpsertBrowserProfileParams,
} from '@secondloop/core';
import { isSerializedBrowserState } from '@secondloop/core';
import type { RepositoryDb } from '@secondloop/db';
import { browserProfiles } from '@secondloop/db/schema';
import { decryptWithOptions, encryptWithOptions } from './credential-crypto.js';

/**
 * `BrowserProfileStorePort` over the shared `browser_profiles` table.
 *
 * Two invariants drive the implementation:
 *
 * 1. **No `db.transaction()`.** The cloud adapter targets `drizzle-orm/neon-http`, which has
 *    no interactive transactions. Every write here is a single statement; the CAS that stops
 *    a lost re-login from clobbering a newer one is a `WHERE state_version = expected` clause
 *    on that one `UPDATE ... RETURNING`.
 * 2. **Login state is authentication material, not a workflow artifact.** It is gzipped and
 *    AES-256-GCM encrypted under a purpose subkey that differs from the provider-credential
 *    one, with the tenant triple bound as AAD so a row copied to another tenant fails the tag
 *    rather than decrypting into the wrong place.
 */

/** The AES/AAD purpose string. Distinct from `provider-credentials` by design. */
const STATE_PURPOSE = 'browser-profile-state';

/** Default gzip-plaintext soft cap (bytes) before the row would bloat the database. */
const DEFAULT_MAX_PLAINTEXT_BYTES = 8 * 1024 * 1024;
/** Default ciphertext cap (bytes); well above a normal site's few-hundred-KiB snapshot. */
const DEFAULT_MAX_CIPHERTEXT_BYTES = 4 * 1024 * 1024;

export interface SelfhostBrowserProfileStoreOptions {
  db: RepositoryDb;
  /** Root secret; the state subkey is derived from it. */
  signingSecret: string;
  /** Reject a decrypted plaintext above this many bytes (DB bloat guard). */
  maxPlaintextBytes?: number;
  /** Reject a ciphertext above this many bytes. */
  maxCiphertextBytes?: number;
}

/** AAD binds ciphertext to its tenant triple; a copied row fails to decrypt. */
function aadFor(workspaceId: string, ownerActorId: string, profileKey: string): string {
  return `secondloop/browser-profile/v1:${workspaceId}:${ownerActorId}:${profileKey}`;
}

function iso(value: Date | null | undefined): string | undefined {
  return value instanceof Date ? value.toISOString() : undefined;
}

type ProfileRow = typeof browserProfiles.$inferSelect;

function toSummary(row: ProfileRow): BrowserProfileSummary {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    ownerActorId: row.ownerActorId,
    profileKey: row.profileKey,
    displayName: row.displayName,
    startUrl: row.startUrl,
    allowedDomains: row.allowedDomains ?? [],
    status: row.status as BrowserProfileStatus,
    ...(row.remoteProfileRef === null ? {} : { remoteProfileRef: row.remoteProfileRef }),
    stateVersion: row.stateVersion,
    ...(iso(row.lastVerifiedAt) === undefined ? {} : { lastVerifiedAt: iso(row.lastVerifiedAt) as string }),
    ...(iso(row.expiresAt) === undefined ? {} : { expiresAt: iso(row.expiresAt) as string }),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/**
 * The production store is exactly the port. Test-only byte-level hooks live in
 * `test/support/browser-profile-fixtures.ts` so they are not part of the interface a
 * production caller can reach.
 */
export type SelfhostBrowserProfileStore = BrowserProfileStorePort;

export function createSelfhostBrowserProfileStore(
  options: SelfhostBrowserProfileStoreOptions,
): SelfhostBrowserProfileStore {
  const { db, signingSecret } = options;
  const maxPlaintext = options.maxPlaintextBytes ?? DEFAULT_MAX_PLAINTEXT_BYTES;
  const maxCiphertext = options.maxCiphertextBytes ?? DEFAULT_MAX_CIPHERTEXT_BYTES;

  function keyWhere(workspaceId: string, ownerActorId: string, profileKey: string) {
    return and(
      eq(browserProfiles.workspaceId, workspaceId),
      eq(browserProfiles.ownerActorId, ownerActorId),
      eq(browserProfiles.profileKey, profileKey),
    );
  }

  return {
    async listProfiles(workspaceId, ownerActorId): Promise<BrowserProfileSummary[]> {
      const rows = await db
        .select()
        .from(browserProfiles)
        .where(
          and(
            eq(browserProfiles.workspaceId, workspaceId),
            eq(browserProfiles.ownerActorId, ownerActorId),
          ),
        );
      return rows.map(toSummary);
    },

    async getProfile(workspaceId, ownerActorId, profileKey) {
      const rows = await db
        .select()
        .from(browserProfiles)
        .where(keyWhere(workspaceId, ownerActorId, profileKey))
        .limit(1);
      const row = rows[0];
      return row === undefined ? null : toSummary(row);
    },

    async upsertProfile(params: UpsertBrowserProfileParams): Promise<BrowserProfileSummary> {
      const rows = await db
        .insert(browserProfiles)
        .values({
          id: randomUUID(),
          workspaceId: params.workspaceId,
          ownerActorId: params.ownerActorId,
          profileKey: params.profileKey,
          displayName: params.displayName,
          startUrl: params.startUrl,
          allowedDomains: params.allowedDomains,
          status: 'pending_login',
          stateVersion: 0,
        })
        // One row per (workspace, owner, key). Re-upserting updates the descriptive fields
        // but keeps the id, status and stateVersion, so a rename never invalidates saved state.
        .onConflictDoUpdate({
          target: [
            browserProfiles.workspaceId,
            browserProfiles.ownerActorId,
            browserProfiles.profileKey,
          ],
          set: {
            displayName: params.displayName,
            startUrl: params.startUrl,
            allowedDomains: params.allowedDomains,
            updatedAt: new Date(),
          },
        })
        .returning();
      const row = rows[0];
      if (row === undefined) throw new Error('browser profile upsert returned no row');
      return toSummary(row);
    },

    async loadDecryptedState(workspaceId, ownerActorId, profileKey) {
      const rows = await db
        .select()
        .from(browserProfiles)
        .where(keyWhere(workspaceId, ownerActorId, profileKey))
        .limit(1);
      const row = rows[0];
      if (row === undefined) return null;
      const profile = toSummary(row);
      // A revoked profile keeps its row (for the settings list) but yields no usable state.
      if (row.status === 'revoked') return null;
      if (row.encryptedStateBlob === null) return { profile, state: null };
      // A wrong key, a tampered byte or a mismatched AAD all throw here — loudly, on purpose.
      const plaintext = decryptWithOptions(signingSecret, row.encryptedStateBlob, {
        purpose: STATE_PURPOSE,
        aad: aadFor(workspaceId, ownerActorId, profileKey),
      });
      let parsed: unknown;
      try {
        parsed = JSON.parse(plaintext);
      } catch {
        throw new Error('decrypted browser state is not valid JSON');
      }
      if (!isSerializedBrowserState(parsed)) {
        throw new Error('decrypted browser state failed structural validation');
      }
      return { profile, state: parsed as SerializedBrowserState };
    },

    async saveEncryptedState(
      params: SaveEncryptedBrowserStateParams,
    ): Promise<BrowserProfileSummary> {
      if (!isSerializedBrowserState(params.state)) {
        throw new Error('refusing to save a browser state that failed structural validation');
      }
      const plaintext = JSON.stringify(params.state);
      if (Buffer.byteLength(plaintext, 'utf8') > maxPlaintext) {
        throw new Error(
          `browser state plaintext is ${Buffer.byteLength(plaintext, 'utf8')} bytes, over the ${maxPlaintext}-byte cap`,
        );
      }
      const blob = encryptWithOptions(signingSecret, plaintext, {
        purpose: STATE_PURPOSE,
        aad: aadFor(params.workspaceId, params.ownerActorId, params.profileKey),
        compress: true,
      });
      if (Buffer.byteLength(blob, 'utf8') > maxCiphertext) {
        throw new Error(
          `browser state ciphertext is ${Buffer.byteLength(blob, 'utf8')} bytes, over the ${maxCiphertext}-byte cap`,
        );
      }

      const now = new Date();
      const where =
        params.expectedVersion === undefined
          ? keyWhere(params.workspaceId, params.ownerActorId, params.profileKey)
          : and(
              keyWhere(params.workspaceId, params.ownerActorId, params.profileKey),
              eq(browserProfiles.stateVersion, params.expectedVersion),
            );

      const rows = await db
        .update(browserProfiles)
        .set({
          encryptedStateBlob: blob,
          stateVersion: sql`${browserProfiles.stateVersion} + 1`,
          status: 'active',
          lastVerifiedAt: now,
          updatedAt: now,
          ...(params.remoteProfileRef === undefined
            ? {}
            : { remoteProfileRef: params.remoteProfileRef }),
          ...(params.expiresAt === undefined ? {} : { expiresAt: new Date(params.expiresAt) }),
        })
        .where(where)
        .returning();
      const row = rows[0];
      if (row === undefined) {
        throw new Error(
          `browser profile ${params.profileKey} save conflicted: expectedVersion ${String(
            params.expectedVersion,
          )} did not match the current stateVersion (concurrent update or missing profile)`,
        );
      }
      return toSummary(row);
    },

    async markStatus(workspaceId, ownerActorId, profileKey, status) {
      await db
        .update(browserProfiles)
        .set({
          status,
          updatedAt: new Date(),
          // Revoking must erase the login material, not just relabel it. Keeping the
          // ciphertext around "in case" contradicts the schema comment and the minimal-
          // retention promise the UI makes when it says the state is deleted.
          ...(status === 'revoked' ? { encryptedStateBlob: null } : {}),
        })
        .where(keyWhere(workspaceId, ownerActorId, profileKey));
    },

    async deleteProfile(workspaceId, ownerActorId, profileKey) {
      await db.delete(browserProfiles).where(keyWhere(workspaceId, ownerActorId, profileKey));
    },
  };
}
