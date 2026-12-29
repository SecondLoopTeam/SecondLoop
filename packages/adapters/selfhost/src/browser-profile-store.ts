import { randomUUID } from 'node:crypto';
import { and, eq, lt, notLike, sql } from 'drizzle-orm';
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

/**
 * Reserved prefix for session-private reopen snapshots.
 *
 * Rows whose `profileKey` starts with this prefix are internal snapshot state, written only by
 * the dedicated `saveSessionSnapshot` / `loadSessionSnapshot` / `deleteSessionSnapshot` methods.
 * They must never surface as a user/model-visible login account, and no write may reach an
 * explicit account through them. `listProfiles`, `getProfile` and `findActiveProfileForSite`
 * all exclude them.
 */
export const RESERVED_SESSION_SNAPSHOT_PREFIX = '__session_tmp__:';

/** Key for the session-private snapshot methods: `(workspace, owner, session)` scoped. */
export interface SessionSnapshotKeyParams {
  workspaceId: string;
  ownerActorId: string;
  sessionId: string;
}

/** A snapshot write; `expiresAt` defaults to `defaultTtlDays` from the store options. */
export interface SaveSessionSnapshotParams extends SessionSnapshotKeyParams {
  state: SerializedBrowserState;
  expiresAt?: string;
  /**
   * Issue #183 R4 N3: the reopen generation the caller captured when it STARTED the export. When
   * set, the write is dropped unless the owned session row's current `reopenGeneration` still
   * matches — so a late save from an OLD generation can never overwrite the new generation's
   * snapshot after a reopen advanced the generation.
   */
  expectedGeneration?: number;
}

/** Optional filters for the physical expiry sweep. */
export interface PurgeSessionSnapshotsParams {
  workspaceId?: string;
  now?: Date;
}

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
  /** N3/N1: write the session-private `__session_tmp__:<sessionId>` reopen snapshot. */
  saveSessionSnapshot(params: SaveSessionSnapshotParams): Promise<void>;
  /** N3: read the unexpired session-private snapshot, or null. */
  loadSessionSnapshot(params: SessionSnapshotKeyParams): Promise<SerializedBrowserState | null>;
  /** N3: physically delete the session-private snapshot row. */
  deleteSessionSnapshot(params: SessionSnapshotKeyParams): Promise<void>;
  /** N3: physically delete every expired session-private snapshot; returns rows removed. */
  purgeExpiredSessionSnapshots(params?: PurgeSessionSnapshotsParams): Promise<number>;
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

  /** Shared encrypt-at-rest for both explicit profiles and session-private snapshots. */
  function prepareStateBlob(
    workspaceId: string,
    ownerActorId: string,
    profileKey: string,
    state: SerializedBrowserState,
    expiresAt: string | undefined,
  ): { blob: string; now: Date; expiresAt: Date } {
    if (!isSerializedBrowserState(state)) {
      throw new Error('refusing to save a browser state that failed structural validation');
    }
    const plaintext = JSON.stringify(state);
    const plaintextBytes = Buffer.byteLength(plaintext, 'utf8');
    if (plaintextBytes > maxPlaintext) {
      throw new Error(
        `browser state plaintext is ${plaintextBytes} bytes, over the ${maxPlaintext}-byte cap`,
      );
    }
    const blob = encryptWithOptions(signingSecret, plaintext, {
      purpose: STATE_PURPOSE,
      aad: aadFor(workspaceId, ownerActorId, profileKey),
      compress: true,
    });
    if (Buffer.byteLength(blob, 'utf8') > maxCiphertext) {
      throw new Error(
        `browser state ciphertext is ${Buffer.byteLength(blob, 'utf8')} bytes, over the ${maxCiphertext}-byte cap`,
      );
    }
    const now = new Date();
    const expires =
      expiresAt === undefined ? new Date(now.getTime() + defaultTtlMs) : new Date(expiresAt);
    if (Number.isNaN(expires.getTime())) {
      throw new Error(`invalid browser profile expiresAt: ${String(expiresAt)}`);
    }
    return { blob, now, expiresAt: expires };
  }

  /**
   * N3: the reserved session-snapshot namespace is internal. Public profile entry points must
   * reject it with a clear argument error so no caller can read, overwrite, relabel or delete a
   * session-private snapshot through the login/profiles API (which would also let it resurrect
   * an explicit account or surface as a user-visible login).
   */
  function assertWritableProfileKey(profileKey: string, method: string): void {
    if (profileKey.startsWith(RESERVED_SESSION_SNAPSHOT_PREFIX)) {
      throw new Error(
        `参数错误：profile key “${profileKey}” 属于会话私有快照命名空间（${RESERVED_SESSION_SNAPSHOT_PREFIX}），不能通过 ${method}() 访问`,
      );
    }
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
      return rows
        .filter((row) => !row.profileKey.startsWith(RESERVED_SESSION_SNAPSHOT_PREFIX))
        .map(toSummary);
    },

    async getProfile(workspaceId, ownerActorId, profileKey) {
      // N3: reserved session-private snapshots are not addressable through the public store.
      if (profileKey.startsWith(RESERVED_SESSION_SNAPSHOT_PREFIX)) return null;
      const rows = await db
        .select()
        .from(browserProfiles)
        .where(keyWhere(workspaceId, ownerActorId, profileKey))
        .limit(1);
      const row = rows[0];
      return row === undefined ? null : toSummary(row);
    },

    async upsertProfile(params: UpsertBrowserProfileParams): Promise<BrowserProfileSummary> {
      assertWritableProfileKey(params.profileKey, 'upsertProfile');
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
      assertWritableProfileKey(profileKey, 'loadDecryptedState');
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
      assertWritableProfileKey(params.profileKey, 'saveEncryptedState');
      const { blob, now, expiresAt } = prepareStateBlob(
        params.workspaceId,
        params.ownerActorId,
        params.profileKey,
        params.state,
        params.expiresAt,
      );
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
      assertWritableProfileKey(profileKey, 'markStatus');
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
      assertWritableProfileKey(profileKey, 'deleteProfile');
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
      const usable = (row: ProfileRow): boolean =>
        row.status === 'active' &&
        !isExpired(row, now) &&
        // N3: never surface a session-private reopen snapshot as a real site session.
        !row.profileKey.startsWith(RESERVED_SESSION_SNAPSHOT_PREFIX);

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

    /**
     * N3/N1: write the session-private reopen snapshot at `__session_tmp__:<sessionId>`.
     *
     * Deliberately separate from `saveEncryptedState`: it only ever touches a reserved-prefix
     * row, so it can never resurrect a revoked account, flip a status to `active`, or rewrite an
     * explicit profile's `lastVerifiedAt`/`expiresAt`.
     */
    async saveSessionSnapshot({ workspaceId, ownerActorId, sessionId, state, expiresAt, expectedGeneration }) {
      const profileKey = `${RESERVED_SESSION_SNAPSHOT_PREFIX}${sessionId}`;
      const prepared = prepareStateBlob(workspaceId, ownerActorId, profileKey, state, expiresAt);
      // N3: one transaction that LOCKS the owning `browser_sessions` row (`FOR UPDATE`) and then
      // positively validates it before writing. Holding the row lock serializes this snapshot with
      // a concurrent explicit release / reopen terminalization, so the read and the write can never
      // disagree. The guards are positive (not a NOT EXISTS): the row MUST exist, match the tenant,
      // not be in a terminal close reason, and (when supplied) still be at the expected generation.
      // A late save from an old generation is therefore dropped instead of overwriting newer state.
      await db.transaction(async (tx) => {
        const locked = await tx.execute(sql`
          SELECT status AS status,
                 checkpoint_meta->>'closeReason' AS close_reason,
                 COALESCE((checkpoint_meta->>'reopenGeneration')::int, 0) AS reopen_generation
          FROM "browser_sessions"
          WHERE id = ${sessionId}
            AND workspace_id = ${workspaceId}
            AND owner_actor_id = ${ownerActorId}
          FOR UPDATE
        `);
        const rows = (Array.isArray(locked)
          ? locked
          : ((locked as { rows?: unknown[] }).rows ?? [])) as Array<{
          status: string;
          close_reason: string | null;
          reopen_generation: number | string | null;
        }>;
        const row = rows[0];
        // No matching session row: nothing to protect, so drop (never write an orphan snapshot).
        if (row === undefined) return;
        // A failed session is terminal.
        if (row.status === 'failed') return;
        const closeReason = row.close_reason ?? '';
        // Only a live OR OS-close-reopenable (`user_closed`) row accepts a snapshot; any terminal
        // release reason drops it.
        if (closeReason !== '' && closeReason !== 'user_closed') return;
        if (expectedGeneration !== undefined) {
          const rawGeneration = row.reopen_generation;
          const generation =
            typeof rawGeneration === 'number' ? rawGeneration : Number(rawGeneration ?? 0);
          if ((Number.isFinite(generation) ? generation : 0) !== expectedGeneration) return;
        }
        await tx.execute(sql`
          INSERT INTO "browser_profiles"
            ("id", "workspace_id", "owner_actor_id", "profile_key", "display_name", "start_url",
             "allowed_domains", "domain_bindings", "account_kind", "status", "state_version",
             "encrypted_state_blob", "last_verified_at", "expires_at", "updated_at")
          SELECT ${randomUUID()}, ${workspaceId}, ${ownerActorId}, ${profileKey},
                 ${`临时会话 ${sessionId.slice(0, 8)}`}, 'about:blank', '[]'::jsonb, '[]'::jsonb,
                 'auto', 'active', 0, ${prepared.blob},
                 ${prepared.now.toISOString()}::timestamptz,
                 ${prepared.expiresAt.toISOString()}::timestamptz,
                 ${prepared.now.toISOString()}::timestamptz
          ON CONFLICT ("workspace_id", "owner_actor_id", "profile_key") DO UPDATE
            SET "encrypted_state_blob" = EXCLUDED."encrypted_state_blob",
                "state_version" = "browser_profiles"."state_version" + 1,
                "last_verified_at" = EXCLUDED."last_verified_at",
                "expires_at" = EXCLUDED."expires_at",
                "updated_at" = EXCLUDED."updated_at"
        `);
      });
    },

    /** N3: read back the session-private snapshot, dropping it physically once it has expired. */
    async loadSessionSnapshot({ workspaceId, ownerActorId, sessionId }) {
      const profileKey = `${RESERVED_SESSION_SNAPSHOT_PREFIX}${sessionId}`;
      const rows = await db
        .select()
        .from(browserProfiles)
        .where(keyWhere(workspaceId, ownerActorId, profileKey))
        .limit(1);
      const row = rows[0];
      if (row === undefined) return null;
      if (row.status === 'revoked') return null;
      const now = new Date();
      if (isExpired(row, now)) {
        // N3: an expired private snapshot is physically removed, not merely relabelled.
        await db.delete(browserProfiles).where(keyWhere(workspaceId, ownerActorId, profileKey));
        return null;
      }
      if (row.encryptedStateBlob === null) return null;
      const plaintext = decryptWithOptions(signingSecret, row.encryptedStateBlob, {
        purpose: STATE_PURPOSE,
        aad: aadFor(workspaceId, ownerActorId, profileKey),
      });
      let parsed: unknown;
      try {
        parsed = JSON.parse(plaintext);
      } catch {
        throw new Error('decrypted browser session snapshot is not valid JSON');
      }
      if (!isSerializedBrowserState(parsed)) {
        throw new Error('decrypted browser session snapshot failed structural validation');
      }
      return parsed as SerializedBrowserState;
    },

    /** N3: physically delete the session-private snapshot. Never touches a non-reserved row. */
    async deleteSessionSnapshot({ workspaceId, ownerActorId, sessionId }) {
      const profileKey = `${RESERVED_SESSION_SNAPSHOT_PREFIX}${sessionId}`;
      await db.delete(browserProfiles).where(keyWhere(workspaceId, ownerActorId, profileKey));
    },

    /** N3: physically delete every expired `__session_tmp__:` snapshot (startup / reaper). */
    async purgeExpiredSessionSnapshots(params) {
      const now = params?.now ?? new Date();
      const deleted = await db
        .delete(browserProfiles)
        .where(
          and(
            // Exact prefix match: `left()` avoids LIKE treating the `_` in the prefix as a wildcard.
            sql`left(${browserProfiles.profileKey}, ${RESERVED_SESSION_SNAPSHOT_PREFIX.length}) = ${RESERVED_SESSION_SNAPSHOT_PREFIX}`,
            lt(browserProfiles.expiresAt, now),
            ...(params?.workspaceId === undefined
              ? []
              : [eq(browserProfiles.workspaceId, params.workspaceId)]),
          ),
        )
        .returning({ id: browserProfiles.id });
      return deleted.length;
    },
  };
}
