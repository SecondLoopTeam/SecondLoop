import { randomUUID } from 'node:crypto';
import { and, eq, notLike, sql } from 'drizzle-orm';
import type {
  BrowserProfileStatus,
  BrowserProfileStorePort,
  BrowserProfileSummary,
  SaveEncryptedBrowserStateParams,
  SerializedBrowserState,
  UpsertBrowserProfileParams,
} from '@secondloop/core';
import {
  isSerializedBrowserState,
  normalizeHostname,
  registrableDomain,
} from '@secondloop/core';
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

/**
 * Default lifetime of a remembered site session (days).
 *
 * Spec: 30 days. Overridable via the store option (`defaultTtlDays`) which the server wires
 * from `SECONDLOOP_BROWSER_PROFILE_TTL_DAYS`, so the value lives in one place rather than
 * being duplicated at every save site.
 */
export const DEFAULT_BROWSER_PROFILE_TTL_DAYS = 30;

export interface SelfhostBrowserProfileStoreOptions {
  db: RepositoryDb;
  /** Root secret; the state subkey is derived from it. */
  signingSecret: string;
  /** Reject a decrypted plaintext above this many bytes (DB bloat guard). */
  maxPlaintextBytes?: number;
  /** Reject a ciphertext above this many bytes. */
  maxCiphertextBytes?: number;
  /** Default TTL applied when a save names no explicit `expiresAt`. Defaults to 30 days. */
  defaultTtlDays?: number;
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
 * The production store is exactly the port, plus the implicit site-session lookup the port
 * declares optional. Test-only byte-level hooks live in `test/support/browser-profile-fixtures.ts`
 * so they are not part of the interface a production caller can reach.
 */
export interface SelfhostBrowserProfileStore extends BrowserProfileStorePort {
  findActiveProfileForSite(
    workspaceId: string,
    ownerActorId: string,
    hostname: string,
  ): Promise<BrowserProfileSummary | null>;
}

function matchesSiteDomain(profile: BrowserProfileSummary, domain: string): boolean {
  try {
    const startHost = new URL(profile.startUrl).hostname;
    if (registrableDomain(startHost) === domain) return true;
  } catch {
    // An unparseable startUrl contributes no match.
  }
  for (const entry of profile.allowedDomains) {
    const normalized = normalizeHostname(entry);
    const clean = normalized.startsWith('*.') ? normalized.slice(2) : normalized;
    if (clean === '') continue;
    if (clean === domain) return true;
    if (registrableDomain(clean) === domain) return true;
  }
  return false;
}

export function createSelfhostBrowserProfileStore(
  options: SelfhostBrowserProfileStoreOptions,
): SelfhostBrowserProfileStore {
  const { db, signingSecret } = options;
  const maxPlaintext = options.maxPlaintextBytes ?? DEFAULT_MAX_PLAINTEXT_BYTES;
  const maxCiphertext = options.maxCiphertextBytes ?? DEFAULT_MAX_CIPHERTEXT_BYTES;
  const defaultTtlDays =
    options.defaultTtlDays !== undefined && options.defaultTtlDays > 0
      ? options.defaultTtlDays
      : DEFAULT_BROWSER_PROFILE_TTL_DAYS;
  const defaultTtlMs = defaultTtlDays * 24 * 60 * 60 * 1000;

  function isExpired(row: ProfileRow, now: Date): boolean {
    return row.expiresAt !== null && row.expiresAt.getTime() < now.getTime();
  }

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
            // P0-3: device-trust rows (`device.<domain>`) are not login profiles; keep them out
            // of the profile listing so they never surface as user accounts.
            notLike(browserProfiles.profileKey, 'device.%'),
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
      // P0-2: keep the named-account columns in lockstep with the legacy profile columns so a
      // `persistLoginState` write of `auto.<domain>` is still visible to the 3A gate.
      const domainBindings = [...params.allowedDomains];
      // P0-3: `device.<domain>` rows are device-trust state, not a named login account.
      const accountKind = params.profileKey.startsWith('device.')
        ? 'device'
        : params.profileKey.startsWith('auto.')
          ? 'auto'
          : 'named';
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
          domainBindings,
          accountKind,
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
            domainBindings,
            accountKind,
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
      // An elapsed session is treated as gone on read: flip the row to `expired` with a
      // single statement (no transaction) so the settings list reflects reality, and hand
      // back null so callers start anonymous and re-prompt for login.
      const now = new Date();
      if (isExpired(row, now)) {
        await db
          .update(browserProfiles)
          .set({ status: 'expired', updatedAt: now })
          .where(keyWhere(workspaceId, ownerActorId, profileKey));
        return null;
      }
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
      const expiresAt =
        params.expiresAt === undefined ? new Date(now.getTime() + defaultTtlMs) : new Date(params.expiresAt);
      if (Number.isNaN(expiresAt.getTime())) {
        throw new Error(`invalid browser profile expiresAt: ${String(params.expiresAt)}`);
      }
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
          expiresAt,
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
      // P2-1: device-trust rows are cleared only through the proxy trust-clear path; the
      // browser-profile delete facade must never remove them.
      if (profileKey.startsWith('device.')) return;
      await db.delete(browserProfiles).where(keyWhere(workspaceId, ownerActorId, profileKey));
    },

    async findActiveProfileForSite(workspaceId, ownerActorId, hostname) {
      // Accept either a bare hostname (`www.douyin.com`), a registrable domain
      // (`douyin.com`) or a full URL; only public registrable domains qualify.
      let raw = hostname.trim();
      try {
        if (raw.includes('://')) raw = new URL(raw).hostname;
      } catch {
        // Fall through with the raw value.
      }
      const domain = registrableDomain(raw);
      if (domain === null) return null;
      const now = new Date();
      const usable = (row: ProfileRow): boolean => row.status === 'active' && !isExpired(row, now);

      // 1. The implicit site session (`auto.<registrableDomain>`) wins when present.
      const autoRows = await db
        .select()
        .from(browserProfiles)
        .where(keyWhere(workspaceId, ownerActorId, `auto.${domain}`))
        .limit(1);
      const autoRow = autoRows[0];
      if (autoRow !== undefined && usable(autoRow)) return toSummary(autoRow);

      // 2. Otherwise any active, unexpired profile matching the same site (e.g. a manually
      //    pre-logged account under its own key), newest `lastVerifiedAt` first.
      const rows = await db
        .select()
        .from(browserProfiles)
        .where(
          and(
            eq(browserProfiles.workspaceId, workspaceId),
            eq(browserProfiles.ownerActorId, ownerActorId),
          ),
        );
      const matching = rows
        .filter((row) => usable(row))
        .map(toSummary)
        .filter((profile) => matchesSiteDomain(profile, domain));
      const byFreshness = (a: BrowserProfileSummary, b: BrowserProfileSummary): number => {
        const freshA = a.lastVerifiedAt === undefined ? 0 : Date.parse(a.lastVerifiedAt);
        const freshB = b.lastVerifiedAt === undefined ? 0 : Date.parse(b.lastVerifiedAt);
        if (freshA !== freshB) return freshB - freshA;
        return Date.parse(b.updatedAt) - Date.parse(a.updatedAt);
      };
      // P0-3: a `device.<domain>` trust row is a last-resort fallback only — it must never
      // outrank a logged-in named account (or the implicit auto session handled above).
      const accountMatches = matching
        .filter((profile) => !profile.profileKey.startsWith('device.'))
        .sort(byFreshness);
      if (accountMatches[0] !== undefined) return accountMatches[0];
      const deviceMatches = matching
        .filter((profile) => profile.profileKey.startsWith('device.'))
        .sort(byFreshness);
      return deviceMatches[0] ?? null;
    },
  };
}
