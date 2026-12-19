import type {
  BrowserProfileStorePort,
  BrowserProfileSummary,
  SaveEncryptedBrowserStateParams,
  SerializedBrowserState,
} from '@secondloop/core';
import { describe, expect, it } from 'vitest';
import { uniqueId } from './support.js';

/**
 * Hooks the suite needs but the port deliberately does not expose.
 *
 * The port surface is all "give me a decrypted snapshot"; the static-encryption guarantees
 * can only be checked by looking at the bytes actually persisted. Rather than reach into a
 * specific schema, the adapter's test harness supplies these two primitives. `readStored`
 * returns the on-disk ciphertext, `tamper` flips one byte of it in place.
 */
export interface BrowserProfileStoreFixture {
  store: BrowserProfileStorePort;
  /** The raw persisted ciphertext for a profile, or null when there is none. */
  readStoredCiphertext(
    workspaceId: string,
    ownerActorId: string,
    profileKey: string,
  ): Promise<string | null>;
  /** Corrupt a single byte of the persisted ciphertext so decryption must fail. */
  tamperStoredCiphertext(
    workspaceId: string,
    ownerActorId: string,
    profileKey: string,
  ): Promise<void>;
}

/** Sentinel values that must never appear verbatim in a stored blob. */
const SECRET_COOKIE = 'SECRET-cookie-value-9f2a';
const SECRET_LOCALSTORAGE = 'SECRET-local-storage-value-7b1c';
const SECRET_SESSIONSTORAGE = 'SECRET-session-storage-value-3d4e';
const SECRET_INDEXEDDB = 'SECRET-indexeddb-value-5a6f';

/**
 * A full 4/4 snapshot: an HttpOnly cookie, a localStorage entry, a sessionStorage entry, and
 * an IndexedDB row written to a store with the custom `keyPath: 'k'` that steel-browser got
 * wrong. Round-tripping this byte-for-byte is the point of the whole persistence layer.
 */
function makeFullState(seed: string): SerializedBrowserState {
  return {
    schemaVersion: 1,
    storageState: {
      cookies: [
        {
          name: 'session',
          value: SECRET_COOKIE,
          domain: 'app.example.com',
          path: '/',
          httpOnly: true,
          secure: true,
          sameSite: 'Lax',
          expires: 1_900_000_000,
        },
      ],
      origins: [
        {
          origin: 'https://app.example.com',
          localStorage: [{ name: `token-${seed}`, value: SECRET_LOCALSTORAGE }],
          indexedDB: [
            {
              name: 'app-db',
              version: 3,
              stores: [
                {
                  name: `records-${seed}`,
                  keyPath: 'k',
                  autoIncrement: false,
                  indexes: [{ name: 'by-name', keyPath: 'name', unique: false }],
                  records: [{ k: 'r1', name: 'Alpha', payload: SECRET_INDEXEDDB }],
                },
              ],
            },
          ],
        },
      ],
    },
    sessionStorageByOrigin: {
      'https://app.example.com': { draft: SECRET_SESSIONSTORAGE },
    },
    capturedAt: '2026-12-13T08:30:00.000Z',
  };
}

function newKey(): { workspaceId: string; ownerActorId: string; profileKey: string } {
  return {
    workspaceId: uniqueId('ws'),
    ownerActorId: uniqueId('actor'),
    profileKey: uniqueId('profile'),
  };
}

export function describeBrowserProfileStoreContract(
  name: string,
  factory: () => BrowserProfileStoreFixture | Promise<BrowserProfileStoreFixture>,
): void {
  describe(`BrowserProfileStorePort contract (${name})`, () => {
    it('upsertProfile creates a pending_login profile visible through getProfile and listProfiles', async () => {
      const { store } = await factory();
      const { workspaceId, ownerActorId, profileKey } = newKey();

      const created = await store.upsertProfile({
        workspaceId,
        ownerActorId,
        profileKey,
        displayName: 'GitHub research',
        startUrl: 'https://github.com/login',
        allowedDomains: ['github.com', '*.githubusercontent.com'],
      });

      expect(created.status).toBe('pending_login');
      expect(created.stateVersion).toBe(0);
      expect(created.allowedDomains).toEqual(['github.com', '*.githubusercontent.com']);

      const fetched = await store.getProfile(workspaceId, ownerActorId, profileKey);
      expect(fetched?.id).toBe(created.id);

      const listed = await store.listProfiles(workspaceId, ownerActorId);
      expect(listed.map((row) => row.profileKey)).toContain(profileKey);
    });

    it('upsertProfile is idempotent per key and updates fields in place', async () => {
      const { store } = await factory();
      const { workspaceId, ownerActorId, profileKey } = newKey();
      const base = { workspaceId, ownerActorId, profileKey, startUrl: 'https://a.example.com' };

      const first = await store.upsertProfile({ ...base, displayName: 'First', allowedDomains: ['a.example.com'] });
      const second = await store.upsertProfile({
        ...base,
        displayName: 'Second name',
        allowedDomains: ['a.example.com', '*.example.com'],
      });

      expect(second.id).toBe(first.id);
      expect(second.displayName).toBe('Second name');
      const listed = await store.listProfiles(workspaceId, ownerActorId);
      expect(listed.filter((row) => row.profileKey === profileKey)).toHaveLength(1);
    });

    it('isolates the same profileKey across workspace and ownerActor', async () => {
      const { store } = await factory();
      const profileKey = uniqueId('shared-key');
      const workspaceA = uniqueId('ws');
      const workspaceB = uniqueId('ws');
      const actorA = uniqueId('actor');
      const actorB = uniqueId('actor');
      const params = { profileKey, startUrl: 'https://x.example.com', allowedDomains: ['x.example.com'] };

      await store.upsertProfile({ ...params, workspaceId: workspaceA, ownerActorId: actorA, displayName: 'A' });
      await store.upsertProfile({ ...params, workspaceId: workspaceB, ownerActorId: actorA, displayName: 'B' });
      await store.upsertProfile({ ...params, workspaceId: workspaceA, ownerActorId: actorB, displayName: 'C' });

      // Each tenancy sees only its own row.
      expect((await store.getProfile(workspaceA, actorA, profileKey))?.displayName).toBe('A');
      expect((await store.getProfile(workspaceB, actorA, profileKey))?.displayName).toBe('B');
      expect((await store.getProfile(workspaceA, actorB, profileKey))?.displayName).toBe('C');
    });

    it('listProfiles never leaks another owner or workspace', async () => {
      const { store } = await factory();
      const workspaceA = uniqueId('ws');
      const workspaceB = uniqueId('ws');
      const actor = uniqueId('actor');
      const other = uniqueId('actor');

      await store.upsertProfile({
        workspaceId: workspaceA,
        ownerActorId: actor,
        profileKey: 'mine',
        displayName: 'Mine',
        startUrl: 'https://a.example.com',
        allowedDomains: ['a.example.com'],
      });
      await store.upsertProfile({
        workspaceId: workspaceB,
        ownerActorId: actor,
        profileKey: 'other-ws',
        displayName: 'Other ws',
        startUrl: 'https://b.example.com',
        allowedDomains: ['b.example.com'],
      });
      await store.upsertProfile({
        workspaceId: workspaceA,
        ownerActorId: other,
        profileKey: 'other-owner',
        displayName: 'Other owner',
        startUrl: 'https://c.example.com',
        allowedDomains: ['c.example.com'],
      });

      const mine = await store.listProfiles(workspaceA, actor);
      expect(mine.map((row) => row.profileKey)).toEqual(['mine']);
    });

    it('saveEncryptedState then loadDecryptedState round-trips the 4/4 snapshot byte-for-byte', async () => {
      const { store } = await factory();
      const { workspaceId, ownerActorId, profileKey } = newKey();
      const state = makeFullState('roundtrip');
      await store.upsertProfile({
        workspaceId,
        ownerActorId,
        profileKey,
        displayName: 'Roundtrip',
        startUrl: 'https://app.example.com',
        allowedDomains: ['app.example.com'],
      });

      const saved = await store.saveEncryptedState({ workspaceId, ownerActorId, profileKey, expectedVersion: 0, state });
      expect(saved.status).toBe('active');
      expect(saved.stateVersion).toBe(1);
      expect(typeof saved.lastVerifiedAt).toBe('string');

      const loaded = await store.loadDecryptedState(workspaceId, ownerActorId, profileKey);
      expect(loaded).not.toBeNull();
      expect(loaded?.state).toEqual(state);
    });

    it('persists ciphertext that never contains the plaintext secrets', async () => {
      const fixture = await factory();
      const { store } = fixture;
      const { workspaceId, ownerActorId, profileKey } = newKey();
      const state = makeFullState('encrypt-at-rest');
      await store.upsertProfile({
        workspaceId,
        ownerActorId,
        profileKey,
        displayName: 'Encrypted',
        startUrl: 'https://app.example.com',
        allowedDomains: ['app.example.com'],
      });
      await store.saveEncryptedState({ workspaceId, ownerActorId, profileKey, expectedVersion: 0, state });

      const blob = await fixture.readStoredCiphertext(workspaceId, ownerActorId, profileKey);
      expect(blob).not.toBeNull();
      const text = blob ?? '';
      for (const secret of [SECRET_COOKIE, SECRET_LOCALSTORAGE, SECRET_SESSIONSTORAGE, SECRET_INDEXEDDB]) {
        expect(text).not.toContain(secret);
      }
      // The stored value must not be the raw JSON either.
      expect(text).not.toContain('storageState');
    });

    it('rejects a tampered ciphertext instead of silently returning empty state', async () => {
      const fixture = await factory();
      const { store } = fixture;
      const { workspaceId, ownerActorId, profileKey } = newKey();
      await store.upsertProfile({
        workspaceId,
        ownerActorId,
        profileKey,
        displayName: 'Tamper',
        startUrl: 'https://app.example.com',
        allowedDomains: ['app.example.com'],
      });
      await store.saveEncryptedState({
        workspaceId,
        ownerActorId,
        profileKey,
        expectedVersion: 0,
        state: makeFullState('tamper'),
      });

      await fixture.tamperStoredCiphertext(workspaceId, ownerActorId, profileKey);

      // A tampered row must fail loudly. Silently returning null/empty would send blank
      // cookies to the site and surface as a confusing "logged out" instead of a corrupt row.
      await expect(store.loadDecryptedState(workspaceId, ownerActorId, profileKey)).rejects.toThrow();
    });

    it('rejects a stale expectedVersion instead of overwriting', async () => {
      const { store } = await factory();
      const { workspaceId, ownerActorId, profileKey } = newKey();
      await store.upsertProfile({
        workspaceId,
        ownerActorId,
        profileKey,
        displayName: 'CAS',
        startUrl: 'https://app.example.com',
        allowedDomains: ['app.example.com'],
      });
      await store.saveEncryptedState({ workspaceId, ownerActorId, profileKey, expectedVersion: 0, state: makeFullState('v1') });

      const stale: SaveEncryptedBrowserStateParams = {
        workspaceId,
        ownerActorId,
        profileKey,
        expectedVersion: 0,
        state: makeFullState('stale'),
      };
      await expect(store.saveEncryptedState(stale)).rejects.toThrow();

      // The first write is intact.
      const loaded = await store.loadDecryptedState(workspaceId, ownerActorId, profileKey);
      expect(loaded?.profile.stateVersion).toBe(1);
    });

    it('lets exactly one of two concurrent saves with the same expectedVersion win', async () => {
      const { store } = await factory();
      const { workspaceId, ownerActorId, profileKey } = newKey();
      await store.upsertProfile({
        workspaceId,
        ownerActorId,
        profileKey,
        displayName: 'Concurrent CAS',
        startUrl: 'https://app.example.com',
        allowedDomains: ['app.example.com'],
      });

      const results = await Promise.allSettled([
        store.saveEncryptedState({ workspaceId, ownerActorId, profileKey, expectedVersion: 0, state: makeFullState('a') }),
        store.saveEncryptedState({ workspaceId, ownerActorId, profileKey, expectedVersion: 0, state: makeFullState('b') }),
      ]);

      expect(results.filter((row) => row.status === 'fulfilled')).toHaveLength(1);
      expect(results.filter((row) => row.status === 'rejected')).toHaveLength(1);

      const loaded = await store.loadDecryptedState(workspaceId, ownerActorId, profileKey);
      expect(loaded?.profile.stateVersion).toBe(1);
    });

    it('markStatus(revoked) makes loadDecryptedState unavailable', async () => {
      const { store } = await factory();
      const { workspaceId, ownerActorId, profileKey } = newKey();
      await store.upsertProfile({
        workspaceId,
        ownerActorId,
        profileKey,
        displayName: 'Revoke',
        startUrl: 'https://app.example.com',
        allowedDomains: ['app.example.com'],
      });
      await store.saveEncryptedState({ workspaceId, ownerActorId, profileKey, expectedVersion: 0, state: makeFullState('revoke') });

      await store.markStatus(workspaceId, ownerActorId, profileKey, 'revoked');

      const profile = await store.getProfile(workspaceId, ownerActorId, profileKey);
      expect(profile?.status).toBe('revoked');
      const loaded = await store.loadDecryptedState(workspaceId, ownerActorId, profileKey);
      expect(loaded === null || loaded.state === null).toBe(true);
    });

    it('deleteProfile removes the profile and its state', async () => {
      const { store } = await factory();
      const { workspaceId, ownerActorId, profileKey } = newKey();
      await store.upsertProfile({
        workspaceId,
        ownerActorId,
        profileKey,
        displayName: 'Delete',
        startUrl: 'https://app.example.com',
        allowedDomains: ['app.example.com'],
      });
      await store.saveEncryptedState({ workspaceId, ownerActorId, profileKey, expectedVersion: 0, state: makeFullState('delete') });

      await store.deleteProfile(workspaceId, ownerActorId, profileKey);

      expect(await store.getProfile(workspaceId, ownerActorId, profileKey)).toBeNull();
      expect(await store.loadDecryptedState(workspaceId, ownerActorId, profileKey)).toBeNull();
    });

    it('loadDecryptedState returns null (not throw) for a profile that was never created', async () => {
      const { store } = await factory();
      const { workspaceId, ownerActorId, profileKey } = newKey();
      const loaded = await store.loadDecryptedState(workspaceId, ownerActorId, profileKey);
      expect(loaded).toBeNull();
    });

    it('the profile summary returned by saveEncryptedState reflects its persisted counterpart', async () => {
      const { store } = await factory();
      const { workspaceId, ownerActorId, profileKey } = newKey();
      await store.upsertProfile({
        workspaceId,
        ownerActorId,
        profileKey,
        displayName: 'Summary',
        startUrl: 'https://app.example.com',
        allowedDomains: ['app.example.com'],
      });

      const saved: BrowserProfileSummary = await store.saveEncryptedState({
        workspaceId,
        ownerActorId,
        profileKey,
        expectedVersion: 0,
        state: makeFullState('summary'),
      });
      const fetched = await store.getProfile(workspaceId, ownerActorId, profileKey);
      expect(fetched).toEqual(saved);
    });

    it('saveEncryptedState applies the default 30-day TTL when no expiresAt is given', async () => {
      const { store } = await factory();
      const { workspaceId, ownerActorId, profileKey } = newKey();
      await store.upsertProfile({
        workspaceId,
        ownerActorId,
        profileKey,
        displayName: 'Default TTL',
        startUrl: 'https://app.example.com',
        allowedDomains: ['app.example.com'],
      });

      const before = Date.now();
      const saved = await store.saveEncryptedState({
        workspaceId,
        ownerActorId,
        profileKey,
        expectedVersion: 0,
        state: makeFullState('ttl'),
      });
      expect(typeof saved.expiresAt).toBe('string');
      const deltaDays = (Date.parse(saved.expiresAt as string) - before) / 86_400_000;
      expect(deltaDays).toBeGreaterThan(29);
      expect(deltaDays).toBeLessThan(31);
    });

    it('loadDecryptedState returns null and flips the profile to expired once expiresAt has passed', async () => {
      const { store } = await factory();
      const { workspaceId, ownerActorId, profileKey } = newKey();
      await store.upsertProfile({
        workspaceId,
        ownerActorId,
        profileKey,
        displayName: 'Expired',
        startUrl: 'https://app.example.com',
        allowedDomains: ['app.example.com'],
      });
      await store.saveEncryptedState({
        workspaceId,
        ownerActorId,
        profileKey,
        expectedVersion: 0,
        state: makeFullState('expired'),
        expiresAt: new Date(Date.now() - 60_000).toISOString(),
      });

      const loaded = await store.loadDecryptedState(workspaceId, ownerActorId, profileKey);
      expect(loaded).toBeNull();
      const profile = await store.getProfile(workspaceId, ownerActorId, profileKey);
      expect(profile?.status).toBe('expired');
    });

    it('findActiveProfileForSite prefers auto.<domain>, falls back to matching active profiles, and skips revoked/expired/local', async () => {
      const { store } = await factory();
      const { workspaceId, ownerActorId } = newKey();
      const other = newKey();

      // A manually pre-logged account under its own key for the same site.
      await store.upsertProfile({
        workspaceId,
        ownerActorId,
        profileKey: 'github-main',
        displayName: 'GitHub',
        startUrl: 'https://github.com/login',
        allowedDomains: ['github.com'],
      });
      await store.saveEncryptedState({
        workspaceId,
        ownerActorId,
        profileKey: 'github-main',
        expectedVersion: 0,
        state: makeFullState('manual'),
      });

      // The implicit site session for the same domain.
      await store.upsertProfile({
        workspaceId,
        ownerActorId,
        profileKey: 'auto.github.com',
        displayName: 'github.com',
        startUrl: 'https://github.com/session',
        allowedDomains: ['github.com', '*.github.com'],
      });
      await store.saveEncryptedState({
        workspaceId,
        ownerActorId,
        profileKey: 'auto.github.com',
        expectedVersion: 0,
        state: makeFullState('auto'),
      });

      const autoFound = await store.findActiveProfileForSite?.(workspaceId, ownerActorId, 'github.com');
      expect(autoFound?.profileKey).toBe('auto.github.com');

      // Revoking the implicit session falls back to the still-active manual profile.
      await store.markStatus(workspaceId, ownerActorId, 'auto.github.com', 'revoked');
      const fallback = await store.findActiveProfileForSite?.(
        workspaceId,
        ownerActorId,
        'www.github.com',
      );
      expect(fallback?.profileKey).toBe('github-main');

      // Tenant isolation: another workspace/owner sees nothing.
      expect(
        await store.findActiveProfileForSite?.(other.workspaceId, other.ownerActorId, 'github.com'),
      ).toBeNull();

      // Local hosts never own a site session.
      expect(await store.findActiveProfileForSite?.(workspaceId, ownerActorId, 'localhost')).toBeNull();
      expect(await store.findActiveProfileForSite?.(workspaceId, ownerActorId, '127.0.0.1')).toBeNull();

      // An expired implicit session is skipped without being loaded.
      await store.upsertProfile({
        workspaceId,
        ownerActorId,
        profileKey: 'auto.douyin.com',
        displayName: 'douyin.com',
        startUrl: 'https://douyin.com/',
        allowedDomains: ['douyin.com', '*.douyin.com'],
      });
      await store.saveEncryptedState({
        workspaceId,
        ownerActorId,
        profileKey: 'auto.douyin.com',
        expectedVersion: 0,
        state: makeFullState('douyin-expired'),
        expiresAt: new Date(Date.now() - 60_000).toISOString(),
      });
      expect(
        await store.findActiveProfileForSite?.(workspaceId, ownerActorId, 'douyin.com'),
      ).toBeNull();
    });

    it('findActiveProfileForSite returns the newest active profile for the same site', async () => {
      const { store } = await factory();
      const { workspaceId, ownerActorId } = newKey();
      const state = makeFullState('order');

      await store.upsertProfile({
        workspaceId,
        ownerActorId,
        profileKey: 'linkedin-old',
        displayName: 'LinkedIn old',
        startUrl: 'https://www.linkedin.com/login',
        allowedDomains: ['linkedin.com', '*.linkedin.com'],
      });
      await store.saveEncryptedState({
        workspaceId,
        ownerActorId,
        profileKey: 'linkedin-old',
        expectedVersion: 0,
        state,
      });
      // Distinct `lastVerifiedAt` values: Postgres timestamps have sub-millisecond precision.
      await new Promise((resolve) => setTimeout(resolve, 10));
      await store.upsertProfile({
        workspaceId,
        ownerActorId,
        profileKey: 'linkedin-new',
        displayName: 'LinkedIn new',
        startUrl: 'https://www.linkedin.com/feed',
        allowedDomains: ['linkedin.com', '*.linkedin.com'],
      });
      await store.saveEncryptedState({
        workspaceId,
        ownerActorId,
        profileKey: 'linkedin-new',
        expectedVersion: 0,
        state,
      });

      const found = await store.findActiveProfileForSite?.(
        workspaceId,
        ownerActorId,
        'linkedin.com',
      );
      expect(found?.profileKey).toBe('linkedin-new');
    });
  });
}
