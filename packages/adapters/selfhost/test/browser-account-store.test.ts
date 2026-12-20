import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { SerializedBrowserState } from '@secondloop/core';
import { workbenchDrafts, workflows } from '@secondloop/db/schema';
import { createSelfhostAuditStore } from '../src/audit-store.js';
import {
  createSelfhostBrowserAccountStore,
  type SelfhostBrowserAccountStore,
} from '../src/browser-account-store.js';
import {
  createSelfhostBrowserProfileStore,
  type SelfhostBrowserProfileStore,
} from '../src/browser-profile-store.js';
import type { SelfhostBrowserProvider } from '../src/browser-provider.js';
import { createTestDatabase, type TestDatabase } from './support/db.js';

let database: TestDatabase;
let profileStore: SelfhostBrowserProfileStore;
let audit: ReturnType<typeof createSelfhostAuditStore>;

const SIGNING_SECRET = '{{SECRET_browser_account_signing}}';

beforeAll(async () => {
  database = await createTestDatabase();
  profileStore = createSelfhostBrowserProfileStore({
    db: database.db,
    signingSecret: SIGNING_SECRET,
  });
  audit = createSelfhostAuditStore({ db: database.db });
});

afterAll(async () => {
  await database.close();
});

function emptyState(): SerializedBrowserState {
  return {
    schemaVersion: 1,
    storageState: { cookies: [], origins: [] },
    sessionStorageByOrigin: {},
    capturedAt: new Date().toISOString(),
  };
}

interface ProviderCall {
  createSession: Array<Record<string, unknown>>;
  releaseSession: string[];
  issueTicket: Array<Record<string, unknown>>;
  snapshotCalls: string[];
}

interface FakeProviderOptions {
  createSessionError?: Error;
  authWall?: { kind: 'login_wall' | 'captcha'; signals: string[]; closable: boolean };
  snapshotError?: Error;
  /** Runs inside snapshot() to simulate a concurrent re-login landing mid-probe (P1-4). */
  onSnapshot?: () => Promise<void> | void;
}

function fakeProvider(
  options: FakeProviderOptions = {},
): { provider: SelfhostBrowserProvider; calls: ProviderCall } {
  const calls: ProviderCall = {
    createSession: [],
    releaseSession: [],
    issueTicket: [],
    snapshotCalls: [],
  };
  let sessionCounter = 0;
  const provider = {
    async createSession(params: Record<string, unknown>) {
      calls.createSession.push(params);
      if (options.createSessionError !== undefined) throw options.createSessionError;
      sessionCounter += 1;
      return {
        sessionId: `sess-${String(sessionCounter)}`,
        providerKind: 'selfhost_playwright',
        workspaceId: params['workspaceId'],
        ownerActorId: params['ownerActorId'],
        mode: params['mode'],
        status: 'active',
        allowedDomains: params['allowedDomains'],
        viewport: params['viewport'],
        providerSessionRef: 'ref',
        createdAt: new Date().toISOString(),
        expiresAt: new Date().toISOString(),
      };
    },
    async snapshot(sessionId: string) {
      calls.snapshotCalls.push(sessionId);
      if (options.onSnapshot !== undefined) await options.onSnapshot();
      if (options.snapshotError !== undefined) throw options.snapshotError;
      return {
        url: 'https://douyin.com/',
        title: '抖音',
        accessibilityTree: '',
        elements: [],
        ...(options.authWall === undefined ? {} : { authWall: options.authWall }),
      };
    },
    async releaseSession(sessionId: string, reason: string) {
      calls.releaseSession.push(`${sessionId}:${reason}`);
    },
    async issueLiveViewTicket(params: Record<string, unknown>) {
      calls.issueTicket.push(params);
      return {
        ticket: 'ticket-abc',
        sessionId: params['sessionId'],
        embedUrl: `/api/browser/sessions/${String(params['sessionId'])}/live-view?ticket=ticket-abc`,
        expiresAt: new Date().toISOString(),
        interactive: true,
      };
    },
  } as unknown as SelfhostBrowserProvider;
  return { provider, calls };
}

function makeAccountStore(
  workspaceId: string,
  actorId: string,
  provider?: SelfhostBrowserProvider,
): SelfhostBrowserAccountStore {
  return createSelfhostBrowserAccountStore({
    db: database.db,
    workspaceId,
    ownerActorId: actorId,
    profileStore,
    ...(provider === undefined ? {} : { provider }),
    audit,
  });
}

async function seedActiveAccount(
  workspaceId: string,
  actorId: string,
  alias: string,
): Promise<{ profileKey: string; store: SelfhostBrowserAccountStore }> {
  const store = makeAccountStore(workspaceId, actorId);
  const created = await store.createPending({
    alias,
    domainBindings: ['douyin.com'],
    loginMethod: 'interactive_local',
  });
  await profileStore.saveEncryptedState({
    workspaceId,
    ownerActorId: actorId,
    profileKey: created.profileKey,
    expectedVersion: 0,
    state: emptyState(),
    expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
  });
  return { profileKey: created.profileKey, store };
}

describe('selfhost browser account store — metadata lifecycle', () => {
  it('creates pending metadata with no ciphertext, edits metadata and never changes profileKey', async () => {
    const workspaceId = `ws-acct-${randomUUID()}`;
    const actorId = 'operator';
    const store = makeAccountStore(workspaceId, actorId);
    const account = await store.createPending({
      alias: '抖音主号',
      description: '品牌主账号',
      domainBindings: ['Douyin.com'],
      loginMethod: 'interactive_local',
    });
    expect(account.alias).toBe('抖音主号');
    expect(account.description).toBe('品牌主账号');
    expect(account.domainBindings).toEqual(['douyin.com']);
    expect(account.status).toBe('pending_login');
    expect(account.legacyAuto).toBe(false);
    expect(account.stateVersion).toBe(0);
    expect(JSON.stringify(account)).not.toMatch(/encryptedStateBlob|storageState|cookies/iu);

    const raw = await database.sql`
      select encrypted_state_blob, state_version, profile_key, account_kind
      from browser_profiles
      where workspace_id = ${workspaceId} and profile_key = ${account.profileKey}
    `;
    expect(raw[0]?.['encrypted_state_blob']).toBeNull();
    expect(raw[0]?.['state_version']).toBe(0);
    expect(raw[0]?.['profile_key']).toBe(account.profileKey);

    const updated = await store.updateMetadata(account.profileKey, {
      alias: '抖音测试号',
      description: '测试用',
      domainBindings: ['www.douyin.com'],
    });
    expect(updated.profileKey).toBe(account.profileKey);
    expect(updated.alias).toBe('抖音测试号');
    expect(updated.description).toBe('测试用');
    expect(updated.domainBindings).toEqual(['www.douyin.com']);

    await expect(
      store.updateMetadata(account.profileKey, {
        profileKey: 'hacked-key',
      } as unknown as { alias?: string }),
    ).rejects.toMatchObject({ statusCode: 403 });
    const still = await store.describe(account.profileKey);
    expect(still?.profileKey).toBe(account.profileKey);
    expect(still?.alias).toBe('抖音测试号');
  });

  it('lists legacy auto rows with legacyAuto=true and reports referenced workflows', async () => {
    const workspaceId = `ws-acct-ref-${randomUUID()}`;
    const actorId = 'operator';
    const store = makeAccountStore(workspaceId, actorId);
    const account = await store.createPending({
      alias: '抖音主号',
      domainBindings: ['douyin.com'],
      loginMethod: 'interactive_local',
    });
    const now = new Date();
    await database.db.insert(workflows).values({
      workspaceId,
      graphId: 'wf-douyin',
      name: '抖音采集流程',
    });
    await database.db.insert(workbenchDrafts).values({
      workspaceId,
      graphId: 'wf-douyin',
      graph: {
        graphId: 'wf-douyin',
        version: 1,
        blackboardSchemaVersion: 1,
        nodes: [{ id: 's1', nodeType: 'step', label: '采集', config: { browserProfileKey: account.profileKey } }],
        edges: [],
      },
      blackboard: { version: 2, contentHash: '', entries: {}, assetUris: {} },
      positions: {},
      revision: 1,
      undoSeq: 0,
    });
    await database.sql`
      insert into browser_profiles (
        id, workspace_id, owner_actor_id, profile_key, display_name, start_url,
        allowed_domains, domain_bindings, login_method, account_kind, status, state_version
      ) values (
        ${randomUUID()}, ${workspaceId}, ${actorId}, 'auto.douyin.com', '抖音自动会话',
        'https://douyin.com', '["douyin.com"]'::jsonb, '["douyin.com"]'::jsonb,
        'interactive_local', 'auto', 'active', 0
      )
    `;
    const listed = await store.list();
    expect(listed.map((entry) => entry.alias)).toContain('抖音自动会话');
    const legacy = listed.find((entry) => entry.profileKey === 'auto.douyin.com');
    expect(legacy?.legacyAuto).toBe(true);
    const referenced = await store.describe(account.profileKey);
    expect(referenced?.referencedWorkflows).toEqual([
      { id: 'wf-douyin', name: '抖音采集流程' },
    ]);
    expect(now).toBeInstanceOf(Date);
  });

  it('revoke erases the ciphertext and remove deletes the row with account.delete audit', async () => {
    const workspaceId = `ws-acct-rev-${randomUUID()}`;
    const actorId = 'operator';
    const { profileKey, store } = await seedActiveAccount(workspaceId, actorId, '待撤销');
    const before = await database.sql`
      select encrypted_state_blob from browser_profiles
      where workspace_id = ${workspaceId} and profile_key = ${profileKey}
    `;
    expect(before[0]?.['encrypted_state_blob']).not.toBeNull();

    await store.revoke(profileKey);
    const afterRevoke = await database.sql`
      select status, encrypted_state_blob from browser_profiles
      where workspace_id = ${workspaceId} and profile_key = ${profileKey}
    `;
    expect(afterRevoke[0]?.['status']).toBe('revoked');
    expect(afterRevoke[0]?.['encrypted_state_blob']).toBeNull();
    expect((await store.describe(profileKey))?.status).toBe('expired');

    await store.remove(profileKey);
    expect(await store.describe(profileKey)).toBeNull();
    const deleteEvents = (await audit.list({ workspaceId, targetKey: profileKey })).filter(
      (event) => event.action === 'account.delete',
    );
    expect(deleteEvents).toHaveLength(1);
  });
});

describe('selfhost browser account store — verify and requestLogin', () => {
  it('verifies active with injected state, updates lastVerifiedAt and audits without exposing state', async () => {
    const workspaceId = `ws-verify-active-${randomUUID()}`;
    const actorId = 'operator';
    const { profileKey, store } = await seedActiveAccount(workspaceId, actorId, '抖音主号');
    const { provider, calls } = fakeProvider();
    const verifyStore = makeAccountStore(workspaceId, actorId, provider);
    expect(store).toBeDefined();

    const result = await verifyStore.verify(profileKey);
    expect(result.status).toBe('active');
    expect(result.busy).toBeUndefined();
    expect(JSON.stringify(result)).not.toMatch(/storageState|cookies|encryptedStateBlob/iu);
    expect(calls.createSession).toHaveLength(1);
    const createParams = calls.createSession[0];
    expect(createParams?.['mode']).toBe('automation');
    expect(createParams?.['initialUrl']).toBe('https://douyin.com');
    expect((createParams?.['initialState'] as SerializedBrowserState).schemaVersion).toBe(1);
    expect(calls.snapshotCalls).toHaveLength(1);
    expect(calls.releaseSession[0]).toBe('sess-1:account_verify');

    const row = await database.sql`
      select status, last_verified_at from browser_profiles
      where workspace_id = ${workspaceId} and profile_key = ${profileKey}
    `;
    expect(row[0]?.['status']).toBe('active');
    expect(row[0]?.['last_verified_at']).not.toBeNull();
    const events = await audit.list({ workspaceId, targetKey: profileKey });
    expect(events.some((event) => event.action === 'account.verify')).toBe(true);
    expect(JSON.stringify(events)).not.toMatch(/storageState|cookies/iu);
  });

  it('marks expired when the read-only probe hits a login wall', async () => {
    const workspaceId = `ws-verify-wall-${randomUUID()}`;
    const actorId = 'operator';
    const { profileKey, store } = await seedActiveAccount(workspaceId, actorId, '抖音主号');
    const { provider } = fakeProvider({
      authWall: { kind: 'login_wall', signals: ['password form'], closable: false },
    });
    const verifyStore = makeAccountStore(workspaceId, actorId, provider);
    const result = await verifyStore.verify(profileKey);
    expect(result.status).toBe('expired');
    expect(result.reason).toContain('login_wall');
    const row = await database.sql`
      select status, last_verified_at from browser_profiles
      where workspace_id = ${workspaceId} and profile_key = ${profileKey}
    `;
    expect(row[0]?.['status']).toBe('expired');
    expect(row[0]?.['last_verified_at']).not.toBeNull();
    expect((await store.describe(profileKey))?.status).toBe('expired');
  });

  it('returns a gentle busy hint and never flips status when the concurrency cap is hit', async () => {
    const workspaceId = `ws-verify-busy-${randomUUID()}`;
    const actorId = 'operator';
    const { profileKey } = await seedActiveAccount(workspaceId, actorId, '抖音主号');
    const before = await database.sql`
      select status, last_verified_at, updated_at from browser_profiles
      where workspace_id = ${workspaceId} and profile_key = ${profileKey}
    `;
    const { provider } = fakeProvider({
      createSessionError: new Error(
        'browser session concurrency limit reached (max 1); retry after an in-flight session finishes',
      ),
    });
    const verifyStore = makeAccountStore(workspaceId, actorId, provider);
    const result = await verifyStore.verify(profileKey);
    expect(result).toMatchObject({
      status: 'active',
      busy: true,
      reason: '浏览器忙，请稍后重试',
    });
    expect(typeof result.checkedAt).toBe('string');
    const after = await database.sql`
      select status, last_verified_at, updated_at from browser_profiles
      where workspace_id = ${workspaceId} and profile_key = ${profileKey}
    `;
    expect(after[0]?.['status']).toBe(before[0]?.['status']);
    expect(String(after[0]?.['last_verified_at'])).toBe(String(before[0]?.['last_verified_at']));
    expect(String(after[0]?.['updated_at'])).toBe(String(before[0]?.['updated_at']));
  });

  it('marks pending accounts expired without launching a browser session', async () => {
    const workspaceId = `ws-verify-pending-${randomUUID()}`;
    const actorId = 'operator';
    const { provider, calls } = fakeProvider();
    const store = makeAccountStore(workspaceId, actorId, provider);
    const account = await store.createPending({
      alias: '待登录账号',
      domainBindings: ['xiaohongshu.com'],
      loginMethod: 'interactive_local',
    });
    const result = await store.verify(account.profileKey);
    expect(result.status).toBe('expired');
    expect(calls.createSession).toHaveLength(0);
  });

  it('issues an interactive live-view ticket for requestLogin and audits account.login', async () => {
    const workspaceId = `ws-login-${randomUUID()}`;
    const actorId = 'operator';
    const { profileKey, store } = await seedActiveAccount(workspaceId, actorId, '抖音主号');
    const { provider, calls } = fakeProvider();
    const loginStore = makeAccountStore(workspaceId, actorId, provider);
    const { ticket } = await loginStore.requestLogin(profileKey);
    expect(ticket.ticket).toBe('ticket-abc');
    expect(ticket.sessionId).toBe('sess-1');
    expect(ticket.interactive).toBe(true);
    expect(calls.createSession[0]?.['mode']).toBe('human_login');
    expect(calls.issueTicket[0]?.['interactive']).toBe(true);
    const events = await audit.list({ workspaceId, targetKey: profileKey });
    expect(events.some((event) => event.action === 'account.login')).toBe(true);
    expect(store).toBeDefined();
  });
});

describe('selfhost browser account store — auto.<domain> backfill compatibility (P0-2)', () => {
  it('upsertProfile keeps domain_bindings and account_kind in lockstep for an auto.<domain> write', async () => {
    const workspaceId = `ws-acct-auto-${randomUUID()}`;
    const actorId = 'operator';
    const summary = await profileStore.upsertProfile({
      workspaceId,
      ownerActorId: actorId,
      profileKey: 'auto.douyin.com',
      displayName: '抖音自动会话',
      startUrl: 'https://douyin.com',
      allowedDomains: ['douyin.com'],
    });
    expect(summary.profileKey).toBe('auto.douyin.com');

    const raw = await database.sql`
      select domain_bindings, account_kind from browser_profiles
      where workspace_id = ${workspaceId} and profile_key = 'auto.douyin.com'
    `;
    expect(raw[0]?.['domain_bindings']).toEqual(['douyin.com']);
    expect(raw[0]?.['account_kind']).toBe('auto');

    const store = makeAccountStore(workspaceId, actorId);
    const listed = (await store.list()).find((entry) => entry.profileKey === 'auto.douyin.com');
    expect(listed?.domainBindings).toEqual(['douyin.com']);
    expect(listed?.legacyAuto).toBe(true);
  });

  it('reads a legacy row as legacyAuto and falls back to allowedDomains when domain_bindings is empty', async () => {
    const workspaceId = `ws-acct-legacy-${randomUUID()}`;
    const actorId = 'operator';
    // Simulate a pre-backfill row: empty domain_bindings, populated allowed_domains, named kind.
    await database.sql`
      insert into browser_profiles (
        id, workspace_id, owner_actor_id, profile_key, display_name, start_url,
        allowed_domains, domain_bindings, login_method, account_kind, status, state_version
      ) values (
        ${randomUUID()}, ${workspaceId}, ${actorId}, 'auto.xiaohongshu.com', '小红书自动会话',
        'https://xiaohongshu.com', '["xiaohongshu.com"]'::jsonb, '[]'::jsonb,
        'interactive_local', 'named', 'active', 0
      )
    `;
    const store = makeAccountStore(workspaceId, actorId);
    const legacy = (await store.list()).find(
      (entry) => entry.profileKey === 'auto.xiaohongshu.com',
    );
    expect(legacy?.domainBindings).toEqual(['xiaohongshu.com']);
    expect(legacy?.legacyAuto).toBe(true);
  });
});

describe('selfhost browser account store — verify concurrency and pending (P1-4)', () => {
  it('verify on a pending_login account leaves its status untouched', async () => {
    const workspaceId = `ws-verify-pending-keep-${randomUUID()}`;
    const actorId = 'operator';
    const { provider, calls } = fakeProvider();
    const store = makeAccountStore(workspaceId, actorId, provider);
    const account = await store.createPending({
      alias: '待登录',
      domainBindings: ['douyin.com'],
      loginMethod: 'interactive_local',
    });
    const result = await store.verify(account.profileKey);
    expect(result.status).toBe('expired');
    expect(calls.createSession).toHaveLength(0);
    const row = await database.sql`
      select status from browser_profiles
      where workspace_id = ${workspaceId} and profile_key = ${account.profileKey}
    `;
    expect(row[0]?.['status']).toBe('pending_login');
  });

  it('a slow probe cannot flip a concurrently re-logged account back to expired (CAS)', async () => {
    const workspaceId = `ws-verify-cas-${randomUUID()}`;
    const actorId = 'operator';
    const { profileKey } = await seedActiveAccount(workspaceId, actorId, '抖音主号');
    const { provider } = fakeProvider({
      // The probe will report an expired login wall, but a re-login lands before it writes back.
      authWall: { kind: 'login_wall', signals: ['login form'], closable: false },
      onSnapshot: async () => {
        await profileStore.saveEncryptedState({
          workspaceId,
          ownerActorId: actorId,
          profileKey,
          expectedVersion: 1,
          state: emptyState(),
          expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
        });
      },
    });
    const verifyStore = makeAccountStore(workspaceId, actorId, provider);
    const result = await verifyStore.verify(profileKey);
    // The concurrent re-login bumped stateVersion, so the stale `expired` verdict must not win.
    expect(result.status).toBe('active');
    const row = await database.sql`
      select status, state_version from browser_profiles
      where workspace_id = ${workspaceId} and profile_key = ${profileKey}
    `;
    expect(row[0]?.['status']).toBe('active');
    expect(Number(row[0]?.['state_version'])).toBe(2);
  });
});
