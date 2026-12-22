import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { rendezvousPick } from '@secondloop/core';
import { browserProfiles, proxyNodes, proxyTestResults } from '@secondloop/db/schema';
import { createProxySticky } from '../src/proxy-sticky.js';
import { createSelfhostBrowserAccountStore } from '../src/browser-account-store.js';
import { createSelfhostBrowserProfileStore } from '../src/browser-profile-store.js';
import { createSelfhostProxyStore } from '../src/proxy-store.js';
import { createSelfhostSecretVault } from '../src/secret-vault.js';
import { createTestDatabase, type TestDatabase } from './support/db.js';

let database: TestDatabase;

beforeAll(async () => {
  database = await createTestDatabase();
});

afterAll(async () => {
  await database.close();
});

/**
 * Issue #57 M4a — sticky-session determinism.
 *
 * The sticky key must be a pure function of its pre-image (same input → same value, a new
 * window → a new value), the dynamic-template `{session}` substitution must be literal, and
 * Rendezvous must keep the map stable except for the sessions that had selected an evicted node.
 */

const sticky = createProxySticky({ rootSecret: 'test-root-secret' });

describe('proxy sticky key derivation', () => {
  it('is deterministic for the same pre-image', async () => {
    const params = {
      workspaceId: 'ws-1',
      subjectKey: 'device.douyin.com',
      poolId: 'pool-1',
      windowId: 100,
    };
    const first = await sticky.stickyKey(params);
    const second = await sticky.stickyKey({ ...params });
    expect(first).toBe(second);
    expect(first).toMatch(/^[0-9a-f]{64}$/u);
  });

  it('changes across windows and across subjects', async () => {
    const base = {
      workspaceId: 'ws-1',
      subjectKey: 'device.douyin.com',
      poolId: 'pool-1',
      windowId: 100,
    };
    const nextWindow = await sticky.stickyKey({ ...base, windowId: 101 });
    const otherSubject = await sticky.stickyKey({ ...base, subjectKey: 'device.xiaohongshu.com' });
    const baseKey = await sticky.stickyKey(base);
    expect(nextWindow).not.toBe(baseKey);
    expect(otherSubject).not.toBe(baseKey);
  });

  it('derives a 16-hex-char session value from the sticky key', async () => {
    const key = await sticky.stickyKey({
      workspaceId: 'ws-1',
      subjectKey: 'device.douyin.com',
      poolId: 'pool-1',
      windowId: 100,
    });
    const session = sticky.sessionValue(key);
    expect(session).toBe(key.slice(0, 16));
    expect(session).toMatch(/^[0-9a-f]{16}$/u);
  });
});

describe('dynamic template substitution', () => {
  it('replaces {session} literally', () => {
    expect(sticky.formatUsername('user-session-{session}', 'abc123')).toBe('user-session-abc123');
  });

  it('leaves a template without the placeholder unchanged', () => {
    expect(sticky.formatUsername('fixed-user', 'abc123')).toBe('fixed-user');
  });

  it('inserts a session containing regex metacharacters literally', () => {
    expect(sticky.formatUsername('u-{session}', 'a.b*c')).toBe('u-a.b*c');
  });
});

describe('rendezvous redistribution after eviction', () => {
  it('re-maps only the sessions that had selected the evicted node', () => {
    const nodes = ['a', 'b', 'c'];
    const keys = Array.from({ length: 60 }, (_, index) => `key-${String(index)}`);
    const before = new Map(keys.map((key) => [key, rendezvousPick(nodes, key)]));

    // Pick a node to evict: the one most keys landed on (always exists).
    const evict = before.get(keys[0]!)!;
    const remaining = nodes.filter((node) => node !== evict);

    for (const key of keys) {
      const after = rendezvousPick(remaining, key);
      expect(after).not.toBeNull();
      expect(after).not.toBe(evict);
      if (before.get(key) !== evict) {
        // Sessions that did not select the evicted node are untouched (minimal disruption).
        expect(after).toBe(before.get(key));
      }
    }
    // Sanity: at least one session actually selected the evicted node.
    expect([...before.values()]).toContain(evict);
  });

  it('is deterministic and returns null for an empty pool', () => {
    const nodes = ['node-1', 'node-2'];
    expect(rendezvousPick(nodes, 'same-key')).toBe(rendezvousPick(nodes, 'same-key'));
    expect(rendezvousPick([], 'same-key')).toBeNull();
  });
});


// ---------------------------------------------------------------------------
// P0-3: device.<domain> rows must not pollute accounts/profiles and are a lowest-priority
// fallback for site sessions.
// ---------------------------------------------------------------------------

function makeDeviceTrustStores(workspaceId: string, ownerActorId = 'operator') {
  const profileStore = createSelfhostBrowserProfileStore({
    db: database.db,
    signingSecret: ['test-root', randomUUID()].join('-'),
  });
  const accountStore = createSelfhostBrowserAccountStore({
    db: database.db,
    workspaceId,
    ownerActorId,
    profileStore,
  });
  return { ownerActorId, profileStore, accountStore };
}

async function upsertProfile(
  profileStore: ReturnType<typeof createSelfhostBrowserProfileStore>,
  workspaceId: string,
  ownerActorId: string,
  profileKey: string,
  domain: string,
): Promise<void> {
  await profileStore.upsertProfile({
    workspaceId,
    ownerActorId,
    profileKey,
    displayName: profileKey,
    startUrl: `https://${domain}`,
    allowedDomains: [domain],
  });
}

async function markActive(
  workspaceId: string,
  ownerActorId: string,
  profileKey: string,
): Promise<void> {
  await database.db
    .update(browserProfiles)
    .set({ status: 'active' })
    .where(
      and(
        eq(browserProfiles.workspaceId, workspaceId),
        eq(browserProfiles.ownerActorId, ownerActorId),
        eq(browserProfiles.profileKey, profileKey),
      ),
    );
}

describe('device.<domain> isolation from accounts and profiles (P0-3)', () => {
  it('marks device rows as accountKind=device and excludes them from account/profile listings', async () => {
    const workspaceId = `ws-dev-${randomUUID()}`;
    const { ownerActorId, profileStore, accountStore } = makeDeviceTrustStores(workspaceId);
    await upsertProfile(profileStore, workspaceId, ownerActorId, 'device.douyin.com', 'douyin.com');
    await upsertProfile(profileStore, workspaceId, ownerActorId, 'auto.douyin.com', 'douyin.com');
    await upsertProfile(profileStore, workspaceId, ownerActorId, 'account.named', 'douyin.com');

    const rows = await database.db
      .select({ profileKey: browserProfiles.profileKey, accountKind: browserProfiles.accountKind })
      .from(browserProfiles)
      .where(eq(browserProfiles.workspaceId, workspaceId));
    expect(rows.find((row) => row.profileKey === 'device.douyin.com')?.accountKind).toBe('device');
    expect(rows.find((row) => row.profileKey === 'auto.douyin.com')?.accountKind).toBe('auto');
    expect(rows.find((row) => row.profileKey === 'account.named')?.accountKind).toBe('named');

    const profiles = await profileStore.listProfiles(workspaceId, ownerActorId);
    expect(profiles.map((profile) => profile.profileKey)).not.toContain('device.douyin.com');
    expect(profiles.map((profile) => profile.profileKey).sort()).toEqual([
      'account.named',
      'auto.douyin.com',
    ]);

    const accounts = await accountStore.list();
    expect(accounts.map((account) => account.profileKey)).not.toContain('device.douyin.com');
    expect(await accountStore.describe('device.douyin.com')).toBeNull();
  });

  it('prefers a logged-in named account over a device row (device is never higher priority)', async () => {
    const workspaceId = `ws-dev2-${randomUUID()}`;
    const { ownerActorId, profileStore } = makeDeviceTrustStores(workspaceId);
    await upsertProfile(profileStore, workspaceId, ownerActorId, 'device.douyin.com', 'douyin.com');
    await upsertProfile(profileStore, workspaceId, ownerActorId, 'account.named', 'douyin.com');
    await markActive(workspaceId, ownerActorId, 'device.douyin.com');
    await markActive(workspaceId, ownerActorId, 'account.named');

    const picked = await profileStore.findActiveProfileForSite(
      workspaceId,
      ownerActorId,
      'www.douyin.com',
    );
    expect(picked?.profileKey).toBe('account.named');
  });

  it('never lets a device row outrank an auto.<domain> session', async () => {
    const workspaceId = `ws-dev3-${randomUUID()}`;
    const { ownerActorId, profileStore } = makeDeviceTrustStores(workspaceId);
    await upsertProfile(profileStore, workspaceId, ownerActorId, 'device.douyin.com', 'douyin.com');
    await upsertProfile(profileStore, workspaceId, ownerActorId, 'auto.douyin.com', 'douyin.com');
    await markActive(workspaceId, ownerActorId, 'device.douyin.com');
    await markActive(workspaceId, ownerActorId, 'auto.douyin.com');

    const picked = await profileStore.findActiveProfileForSite(
      workspaceId,
      ownerActorId,
      'www.douyin.com',
    );
    expect(picked?.profileKey).toBe('auto.douyin.com');
  });

  it('returns a device row only as a last-resort fallback', async () => {
    const workspaceId = `ws-dev4-${randomUUID()}`;
    const { ownerActorId, profileStore } = makeDeviceTrustStores(workspaceId);
    await upsertProfile(
      profileStore,
      workspaceId,
      ownerActorId,
      'device.xiaohongshu.com',
      'xiaohongshu.com',
    );
    await markActive(workspaceId, ownerActorId, 'device.xiaohongshu.com');

    const picked = await profileStore.findActiveProfileForSite(
      workspaceId,
      ownerActorId,
      'www.xiaohongshu.com',
    );
    expect(picked?.profileKey).toBe('device.xiaohongshu.com');
  });
});


describe('device.* rows are not deletable via account/profile facades (P2-1)', () => {
  it('remove() and deleteProfile() are no-ops for device.<domain> rows', async () => {
    const workspaceId = `ws-dev-rm-${randomUUID()}`;
    const { ownerActorId, profileStore, accountStore } = makeDeviceTrustStores(workspaceId);
    await upsertProfile(profileStore, workspaceId, ownerActorId, 'device.douyin.com', 'douyin.com');

    await accountStore.remove('device.douyin.com');
    await profileStore.deleteProfile(workspaceId, ownerActorId, 'device.douyin.com');
    await expect(accountStore.remove('account.missing')).resolves.toBeUndefined();

    const rows = await database.db
      .select({ profileKey: browserProfiles.profileKey })
      .from(browserProfiles)
      .where(eq(browserProfiles.workspaceId, workspaceId));
    expect(rows.map((row) => row.profileKey)).toContain('device.douyin.com');
  });
});

describe('headfulModeAck initial value (Issue #57 UX R1 P1-3)', () => {
  it('seeds a brand-new workspace from defaultHeadfulModeAck and keeps the row idempotent', async () => {
    const workspaceId = `ws-headful-${randomUUID()}`;
    const vault = createSelfhostSecretVault({
      db: database.db,
      rootSecret: ['root', randomUUID()].join('-'),
    });
    const store = createSelfhostProxyStore({
      db: database.db,
      workspaceId,
      vault,
      defaultHeadfulModeAck: true,
    });

    expect((await store.getGlobalSettings(workspaceId)).headfulModeAck).toBe(true);
    // The second read must find the same seeded row, not overwrite a later toggle.
    await store.putGlobalSettings(workspaceId, { headfulModeAck: false });
    expect((await store.getGlobalSettings(workspaceId)).headfulModeAck).toBe(false);
  });

  it('defaults to false when the deployment did not opt into headful', async () => {
    const workspaceId = `ws-headless-${randomUUID()}`;
    const vault = createSelfhostSecretVault({
      db: database.db,
      rootSecret: ['root', randomUUID()].join('-'),
    });
    const store = createSelfhostProxyStore({ db: database.db, workspaceId, vault });
    expect((await store.getGlobalSettings(workspaceId)).headfulModeAck).toBe(false);
  });
});

describe('caller workspaceId threads through probe + credential vault (P2-2)', () => {
  it('stores credentials and probe rows under the passed workspaceId, not the construction workspace', async () => {
    const constructionWorkspace = `ws-ctor-${randomUUID()}`;
    const actualWorkspace = `ws-actual-${randomUUID()}`;
    const vault = createSelfhostSecretVault({
      db: database.db,
      rootSecret: ['root', randomUUID()].join('-'),
    });
    const seen: Array<{ username?: string; pw?: string }> = [];
    const store = createSelfhostProxyStore({
      db: database.db,
      workspaceId: constructionWorkspace,
      vault,
      dialer: {
        async probe(request) {
          seen.push({
            ...(request.credential?.username === undefined
              ? {}
              : { username: request.credential.username }),
            ...(request.credential?.password === undefined
              ? {}
              : { pw: request.credential.password }),
          });
          return { ok: true, latencyMs: 7, stage: 'ok' };
        },
      },
    });
    const node = await store.createNode(actualWorkspace, {
      name: `node-${randomUUID()}`,
      protocol: 'http',
      host: '203.0.113.10',
      port: 8080,
      credential: { username: 'alice', password: 'pw-value' },
    });
    const outcome = await store.testNode(actualWorkspace, node.id, {});
    expect(outcome.ok).toBe(true);
    expect(seen).toEqual([{ username: 'alice', pw: 'pw-value' }]);

    const testRows = await database.db
      .select({ workspaceId: proxyTestResults.workspaceId })
      .from(proxyTestResults)
      .where(eq(proxyTestResults.nodeId, node.id));
    expect(testRows).toHaveLength(1);
    expect(testRows[0]?.workspaceId).toBe(actualWorkspace);
    expect(testRows[0]?.workspaceId).not.toBe(constructionWorkspace);

    // The construction workspace cannot see or probe the node.
    await expect(store.testNode(constructionWorkspace, node.id, {})).rejects.toThrow(/不存在/u);
    expect(await store.listNodes(constructionWorkspace)).toEqual([]);
    const storedNode = await database.db
      .select({ id: proxyNodes.id })
      .from(proxyNodes)
      .where(eq(proxyNodes.id, node.id));
    expect(storedNode).toHaveLength(1);
  });
});
