import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { describeBrowserProfileStoreContract, type BrowserProfileStoreFixture } from '@secondloop/adapter-tests';
import {
  createSelfhostBrowserProfileStore,
  type SelfhostBrowserProfileStore,
} from '../src/browser-profile-store.js';
import { createTestDatabase, type TestDatabase } from './support/db.js';
import { readStoredCiphertext, tamperStoredCiphertext } from './support/browser-profile-fixtures.js';

/**
 * The store's CAS is a single-statement UPDATE, and its encryption invariants are checked
 * against the bytes actually persisted, so the suite must run against real Postgres. A fake
 * driver cannot exercise the "exactly one concurrent save wins" serialisation the port
 * promises.
 */

let database: TestDatabase;
let store: SelfhostBrowserProfileStore;

beforeAll(async () => {
  database = await createTestDatabase();
  store = createSelfhostBrowserProfileStore({
    db: database.db,
    signingSecret: 'contract-root-secret',
  });
});

afterAll(async () => {
  await database.close();
});

describeBrowserProfileStoreContract('selfhost drizzle + AES-256-GCM', (): BrowserProfileStoreFixture => {
  return {
    store,
    readStoredCiphertext: (workspaceId, ownerActorId, profileKey) =>
      readStoredCiphertext(database.sql, workspaceId, ownerActorId, profileKey),
    tamperStoredCiphertext: (workspaceId, ownerActorId, profileKey) =>
      tamperStoredCiphertext(database.sql, workspaceId, ownerActorId, profileKey),
  };
});

/**
 * Revoking has to erase, not relabel.
 *
 * The row survives so the settings list can still show "已撤销", but keeping the ciphertext
 * around contradicts the minimal-retention promise the UI makes and leaves the login material
 * decryptable by anything holding the key.
 */
describe('revocation erases the stored login state', () => {
  it('sets encryptedStateBlob to null when a profile is revoked', async () => {
    const workspaceId = 'ws-revoke';
    const ownerActorId = 'actor-revoke';
    // Unique per run: the suite shares one database, and a re-used key would carry the
    // previous run's stateVersion into the CAS below.
    const profileKey = `revoke-${randomUUID()}`;
    const created = await store.upsertProfile({
      workspaceId,
      ownerActorId,
      profileKey,
      displayName: 'Revoke me',
      startUrl: 'https://example.com/login',
      allowedDomains: ['example.com'],
    });
    await store.saveEncryptedState({
      workspaceId,
      ownerActorId,
      profileKey,
      expectedVersion: created.stateVersion,
      state: {
        schemaVersion: 1,
        storageState: { cookies: [], origins: [] },
        sessionStorageByOrigin: {},
        capturedAt: new Date().toISOString(),
      },
    });
    expect(await readStoredCiphertext(database.sql, workspaceId, ownerActorId, profileKey)).not.toBeNull();

    await store.markStatus(workspaceId, ownerActorId, profileKey, 'revoked');

    expect(await readStoredCiphertext(database.sql, workspaceId, ownerActorId, profileKey)).toBeNull();
    const profile = await store.getProfile(workspaceId, ownerActorId, profileKey);
    expect(profile?.status).toBe('revoked');
    // And the revoked profile yields no usable state on load.
    expect(await store.loadDecryptedState(workspaceId, ownerActorId, profileKey)).toBeNull();
  });
});
