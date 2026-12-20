import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type {
  BrowserAccountEnvironment,
  BrowserAccountEnvironmentPort,
  BrowserAccountVerifyResult,
  CreatePendingBrowserAccountParams,
  UpdateBrowserAccountMetadataParams,
} from '@secondloop/core';
import type { Dependencies } from '../src/deps.js';
import { registerEnvironmentRoutes } from '../src/environment-routes.js';
import { registerBrowserAccountRoutes } from '../src/browser-account-routes.js';
import { createSelfhostAuditStore } from '../../../packages/adapters/selfhost/src/audit-store.js';
import { createSelfhostEnvironmentStore } from '../../../packages/adapters/selfhost/src/environment-store.js';
import { createSelfhostSecretVault } from '../../../packages/adapters/selfhost/src/secret-vault.js';
import {
  createTestDatabase,
  type TestDatabase,
} from '../../../packages/adapters/selfhost/test/support/db.js';

let database: TestDatabase;

beforeAll(async () => {
  database = await createTestDatabase();
});

afterAll(async () => {
  await database.close();
});

function memoryAccountPort(): BrowserAccountEnvironmentPort & {
  setVerifyResult(result: BrowserAccountVerifyResult): void;
} {
  const accounts = new Map<string, BrowserAccountEnvironment>();
  let counter = 0;
  let verifyResult: BrowserAccountVerifyResult = {
    status: 'active',
    checkedAt: new Date().toISOString(),
  };
  const seed: BrowserAccountEnvironment = {
    profileKey: 'seed',
    alias: 'seed',
    workspaceId: 'ws',
    ownerActorId: 'operator',
    domainBindings: ['example.com'],
    status: 'pending_login',
    loginMethod: 'interactive_local',
    legacyAuto: false,
    stateVersion: 0,
    referencedWorkflows: [],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  void seed;
  const port: BrowserAccountEnvironmentPort & {
    setVerifyResult(result: BrowserAccountVerifyResult): void;
  } = {
    async list() {
      return [...accounts.values()];
    },
    async describe(profileKey) {
      return accounts.get(profileKey) ?? null;
    },
    async createPending(params: CreatePendingBrowserAccountParams) {
      counter += 1;
      const now = new Date().toISOString();
      const account: BrowserAccountEnvironment = {
        profileKey: `account.${String(counter)}`,
        alias: params.alias,
        ...(params.description === undefined ? {} : { description: params.description }),
        workspaceId: 'ws',
        ownerActorId: 'operator',
        domainBindings: params.domainBindings,
        status: 'pending_login',
        loginMethod: params.loginMethod,
        legacyAuto: false,
        stateVersion: 0,
        referencedWorkflows: [],
        createdAt: now,
        updatedAt: now,
      };
      accounts.set(account.profileKey, account);
      return account;
    },
    async updateMetadata(profileKey, params: UpdateBrowserAccountMetadataParams) {
      const existing = accounts.get(profileKey);
      if (existing === undefined) throw Object.assign(new Error('not found'), { statusCode: 404 });
      const updated: BrowserAccountEnvironment = {
        ...existing,
        ...(params.alias === undefined ? {} : { alias: params.alias }),
        ...(params.description === undefined ? {} : { description: params.description }),
        ...(params.domainBindings === undefined ? {} : { domainBindings: params.domainBindings }),
        updatedAt: new Date().toISOString(),
      };
      accounts.set(profileKey, updated);
      return updated;
    },
    async verify() {
      return verifyResult;
    },
    async requestLogin(profileKey) {
      return {
        ticket: {
          ticket: 'ticket-1',
          sessionId: 'sess-1',
          embedUrl: `/api/browser/sessions/sess-1/live-view?ticket=ticket-1&profile=${profileKey}`,
          expiresAt: new Date().toISOString(),
          interactive: true,
        },
      };
    },
    async revoke(profileKey) {
      const existing = accounts.get(profileKey);
      if (existing === undefined) throw Object.assign(new Error('not found'), { statusCode: 404 });
      accounts.set(profileKey, { ...existing, status: 'expired' });
    },
    async remove(profileKey) {
      accounts.delete(profileKey);
    },
    setVerifyResult(result) {
      verifyResult = result;
    },
  };
  return port;
}

function harness(options?: { withAccountPort?: boolean }) {
  const workspaceId = `ws-routes-${randomUUID()}`;
  const audit = createSelfhostAuditStore({ db: database.db });
  const vault = createSelfhostSecretVault({
    db: database.db,
    rootSecret: '{{SECRET_route_test_root}}',
  });
  const environment = createSelfhostEnvironmentStore({
    db: database.db,
    workspaceId,
    ownerActorId: 'operator',
    vault,
    audit,
  });
  const accountPort = options?.withAccountPort === true ? memoryAccountPort() : undefined;
  const deps = {
    config: { workspaceId },
    db: database.db,
    environment,
    audit,
    ...(accountPort === undefined ? {} : { browserAccount: accountPort }),
    auth: {
      verifyRequest: async (req: Request) => {
        const header = req.headers.get('authorization');
        if (header === null) return null;
        if (header === 'Bearer user') {
          return { actorId: 'operator', workspaceId, role: 'user' };
        }
        if (header === 'Bearer agent') {
          return { actorId: 'agent-1', workspaceId, role: 'agent' };
        }
        if (header === 'Bearer norole') {
          // A token with no role must fail closed, not be treated as a human.
          return { actorId: 'operator', workspaceId, role: undefined } as unknown as {
            actorId: string;
            workspaceId: string;
            role: string;
          };
        }
        if (header === 'Bearer otherws') {
          return { actorId: 'operator', workspaceId: 'other-workspace', role: 'user' };
        }
        return null;
      },
    },
  } as unknown as Dependencies;
  const app = new Hono();
  registerEnvironmentRoutes(app, deps);
  registerBrowserAccountRoutes(app, deps);
  return { app, workspaceId, accountPort };
}

function call(
  app: Hono,
  method: string,
  path: string,
  body?: unknown,
  role: 'user' | 'agent' | 'none' | 'norole' | 'otherws' = 'user',
): Promise<Response> {
  const headers: Record<string, string> = {};
  if (role !== 'none') headers['authorization'] = `Bearer ${role}`;
  if (body !== undefined) headers['content-type'] = 'application/json';
  return Promise.resolve(
    app.request(
      new Request(`http://127.0.0.1${path}`, {
        method,
        headers,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    ),
  );
}

describe('environment-variable HTTP routes', () => {
  it('requires identity and validates key / kind / length', async () => {
    const { app } = harness();
    expect((await call(app, 'GET', '/environment-variables', undefined, 'none')).status).toBe(401);
    expect(
      (await call(app, 'POST', '/environment-variables', { key: 'bad-key', kind: 'plain', value: 'x' }))
        .status,
    ).toBe(400);
    expect(
      (await call(app, 'POST', '/environment-variables', { key: 'GOOD_KEY', kind: 'weird' })).status,
    ).toBe(400);
    expect(
      (
        await call(app, 'POST', '/environment-variables', {
          key: 'GOOD_KEY',
          kind: 'plain',
          value: 'x',
          description: 'a'.repeat(501),
        })
      ).status,
    ).toBe(400);
  });

  it('creates, updates with CAS, returns history, rolls back and deletes a plain variable', async () => {
    const { app } = harness();
    const created = await call(app, 'POST', '/environment-variables', {
      key: 'FEISHU_GROUP_NAME',
      kind: 'plain',
      value: '初版',
      description: '飞书群名',
    });
    expect(created.status).toBe(200);
    const createdBody = (await created.json()) as { variable: { plainValue: string; version: number } };
    expect(createdBody.variable.plainValue).toBe('初版');
    expect(createdBody.variable.version).toBe(1);

    expect(
      (
        await call(app, 'POST', '/environment-variables', {
          key: 'FEISHU_GROUP_NAME',
          kind: 'plain',
          value: '重复',
        })
      ).status,
    ).toBe(409);

    const list = await call(app, 'GET', '/environment-variables', undefined, 'user');
    const listBody = (await list.json()) as { variables: Array<{ plainValue?: string }> };
    expect(listBody.variables).toHaveLength(1);
    expect(listBody.variables[0]?.plainValue).toBe('初版');

    const stale = await call(app, 'PUT', '/environment-variables/FEISHU_GROUP_NAME', {
      value: '活动版',
      expectedVersion: 0,
    });
    expect(stale.status).toBe(409);

    const updated = await call(app, 'PUT', '/environment-variables/FEISHU_GROUP_NAME', {
      value: '活动版',
      expectedVersion: 1,
    });
    expect(updated.status).toBe(200);
    expect(((await updated.json()) as { variable: { version: number } }).variable.version).toBe(2);

    const history = await call(app, 'GET', '/environment-variables/FEISHU_GROUP_NAME/history');
    const historyBody = (await history.json()) as { history: Array<{ change: string }> };
    expect(historyBody.history.map((entry) => entry.change)).toEqual(['updated', 'created']);

    const rolled = await call(app, 'POST', '/environment-variables/FEISHU_GROUP_NAME/rollback', {
      version: 1,
    });
    expect(rolled.status).toBe(200);
    expect(
      ((await rolled.json()) as { variable: { plainValue: string } }).variable.plainValue,
    ).toBe('初版');

    const deleted = await call(app, 'DELETE', '/environment-variables/FEISHU_GROUP_NAME');
    expect(deleted.status).toBe(200);
    expect((await call(app, 'GET', '/environment-variables/FEISHU_GROUP_NAME')).status).toBe(404);
  });

  it('never leaks a secret through list/describe, reveals only to users, and blocks agent writes', async () => {
    const { app, workspaceId } = harness();
    const secretValue = `route-secret-${randomUUID()}`;
    const created = await call(app, 'POST', '/environment-variables', {
      key: 'FEISHU_WEBHOOK_SECRET',
      kind: 'secret',
      value: secretValue,
    });
    expect(created.status).toBe(200);
    expect(JSON.stringify(await created.json())).not.toContain(secretValue);

    const list = await call(app, 'GET', '/environment-variables');
    expect(JSON.stringify(await list.json())).not.toContain(secretValue);
    const described = await call(app, 'GET', '/environment-variables/FEISHU_WEBHOOK_SECRET');
    expect(JSON.stringify(await described.json())).not.toContain(secretValue);

    const revealed = await call(app, 'POST', '/environment-variables/FEISHU_WEBHOOK_SECRET/reveal', {});
    expect(revealed.status).toBe(200);
    expect(revealed.headers.get('cache-control')).toBe('no-store');
    expect(await revealed.json()).toEqual({ key: 'FEISHU_WEBHOOK_SECRET', value: secretValue });

    const agentReveal = await call(
      app,
      'POST',
      '/environment-variables/FEISHU_WEBHOOK_SECRET/reveal',
      {},
      'agent',
    );
    expect(agentReveal.status).toBe(403);

    const agentWrite = await call(
      app,
      'PUT',
      '/environment-variables/FEISHU_WEBHOOK_SECRET',
      { value: 'agent-forged' },
      'agent',
    );
    expect(agentWrite.status).toBe(403);

    const agentNewSecret = await call(
      app,
      'POST',
      '/environment-variables',
      { key: 'AGENT_SECRET', kind: 'secret', value: 'nope' },
      'agent',
    );
    expect(agentNewSecret.status).toBe(403);

    const agentPlaceholder = await call(
      app,
      'POST',
      '/environment-variables',
      { key: 'AGENT_PLACEHOLDER', kind: 'secret' },
      'agent',
    );
    expect(agentPlaceholder.status).toBe(200);
    const placeholderBody = (await agentPlaceholder.json()) as {
      variable: { status: string; filled: boolean; updatedBy: { type: string } };
    };
    expect(placeholderBody.variable.status).toBe('pending');
    expect(placeholderBody.variable.filled).toBe(false);
    expect(placeholderBody.variable.updatedBy.type).toBe('agent');

    const agentDelete = await call(
      app,
      'DELETE',
      '/environment-variables/FEISHU_WEBHOOK_SECRET',
      undefined,
      'agent',
    );
    expect(agentDelete.status).toBe(403);
    expect(workspaceId).not.toBe('');
  });
});

describe('browser-account HTTP routes', () => {
  it('serves metadata-only CRUD, verify busy hint, login ticket and rejects login-state fields', async () => {
    const { app, accountPort } = harness({ withAccountPort: true });
    expect((await call(app, 'GET', '/accounts', undefined, 'none')).status).toBe(401);

    const createRejected = await call(app, 'POST', '/accounts', {
      alias: '抖音主号',
      domainBindings: ['douyin.com'],
      cookies: [{ name: 'sid', value: 'forged' }],
    });
    expect(createRejected.status).toBe(400);
    expect(JSON.stringify(await createRejected.json())).not.toContain('forged');

    const created = await call(app, 'POST', '/accounts', {
      alias: '抖音主号',
      description: '主号',
      domainBindings: ['douyin.com'],
    });
    expect(created.status).toBe(200);
    const createdBody = (await created.json()) as { account: { profileKey: string; alias: string } };
    expect(createdBody.account.alias).toBe('抖音主号');
    expect(JSON.stringify(createdBody)).not.toMatch(/cookies|storageState|encryptedStateBlob/iu);
    const key = createdBody.account.profileKey;

    const list = await call(app, 'GET', '/accounts');
    expect(JSON.stringify(await list.json())).not.toMatch(/cookies|storageState|encryptedStateBlob/iu);

    const patched = await call(app, 'PATCH', `/accounts/${key}`, {
      alias: '抖音测试号',
      description: '测试号',
      domainBindings: ['www.douyin.com'],
    });
    expect(patched.status).toBe(200);
    const patchedBody = (await patched.json()) as {
      account: { alias: string; description: string; domainBindings: string[] };
    };
    expect(patchedBody.account.alias).toBe('抖音测试号');
    expect(patchedBody.account.description).toBe('测试号');
    expect(patchedBody.account.domainBindings).toEqual(['www.douyin.com']);

    const profileKeyChange = await call(app, 'PATCH', `/accounts/${key}`, {
      profileKey: 'other-key',
    });
    expect(profileKeyChange.status).toBe(403);

    const stateEdit = await call(app, 'PATCH', `/accounts/${key}`, {
      state: { cookies: [] },
    });
    expect(stateEdit.status).toBe(400);

    accountPort?.setVerifyResult({
      status: 'active',
      checkedAt: new Date().toISOString(),
      busy: true,
      reason: '浏览器忙，请稍后重试',
    });
    const verified = await call(app, 'POST', `/accounts/${key}/verify`, {});
    expect(verified.status).toBe(200);
    expect(await verified.json()).toMatchObject({
      status: 'active',
      busy: true,
      reason: '浏览器忙，请稍后重试',
    });

    const login = await call(app, 'POST', `/accounts/${key}/login`, {});
    expect(login.status).toBe(200);
    const loginBody = (await login.json()) as { ticket: { ticket: string }; embedUrl: string };
    expect(loginBody.ticket.ticket).toBe('ticket-1');
    expect(loginBody.embedUrl).toContain('/api/browser/sessions/sess-1/live-view');

    const loginWithState = await call(app, 'POST', `/accounts/${key}/login`, {
      encryptedStateBlob: 'forged',
    });
    expect(loginWithState.status).toBe(400);

    const removed = await call(app, 'DELETE', `/accounts/${key}`);
    expect(removed.status).toBe(200);
    expect((await call(app, 'GET', `/accounts/${key}`)).status).toBe(404);
  });
});

describe('environment-variable routes — fail-closed auth (P1-1 / P1-2)', () => {
  it('rejects a token with a missing role and one from another workspace', async () => {
    const { app } = harness();
    expect(
      (await call(app, 'GET', '/environment-variables', undefined, 'norole')).status,
    ).toBe(403);
    expect(
      (await call(app, 'GET', '/environment-variables', undefined, 'otherws')).status,
    ).toBe(403);
  });

  it('refuses an agent modifying an existing secret (status/description) and an agent rollback', async () => {
    const { app } = harness();
    const created = await call(app, 'POST', '/environment-variables', {
      key: 'ROUTE_SECRET_CAS',
      kind: 'secret',
      value: 'secret-value',
    });
    expect(created.status).toBe(200);

    const agentStatus = await call(
      app,
      'PUT',
      '/environment-variables/ROUTE_SECRET_CAS',
      { status: 'pending', description: 'agent tweak' },
      'agent',
    );
    expect(agentStatus.status).toBe(403);

    await call(app, 'POST', '/environment-variables', {
      key: 'ROUTE_PLAIN_ROLLBACK',
      kind: 'plain',
      value: 'v1',
    });
    const agentRollback = await call(
      app,
      'POST',
      '/environment-variables/ROUTE_PLAIN_ROLLBACK/rollback',
      { version: 1 },
      'agent',
    );
    expect(agentRollback.status).toBe(403);
  });

  it('rejects NUL bytes in a value', async () => {
    const { app } = harness();
    const response = await call(app, 'POST', '/environment-variables', {
      key: 'NUL_VALUE',
      kind: 'plain',
      value: 'a\0b',
    });
    expect(response.status).toBe(400);
  });
});

describe('browser-account routes — agent is refused all mutations (P1-1)', () => {
  it('blocks an agent from creating, patching, verifying, logging in, revoking and deleting', async () => {
    const { app } = harness({ withAccountPort: true });
    const created = await call(app, 'POST', '/accounts', {
      alias: '抖音主号',
      domainBindings: ['douyin.com'],
    });
    expect(created.status).toBe(200);
    const key = ((await created.json()) as { account: { profileKey: string } }).account.profileKey;

    expect(
      (await call(app, 'POST', '/accounts', { alias: 'x', domainBindings: ['a.com'] }, 'agent')).status,
    ).toBe(403);
    expect((await call(app, 'PATCH', `/accounts/${key}`, { alias: 'hacked' }, 'agent')).status).toBe(403);
    expect((await call(app, 'POST', `/accounts/${key}/verify`, {}, 'agent')).status).toBe(403);
    expect((await call(app, 'POST', `/accounts/${key}/login`, {}, 'agent')).status).toBe(403);
    expect((await call(app, 'POST', `/accounts/${key}/revoke`, {}, 'agent')).status).toBe(403);
    expect((await call(app, 'DELETE', `/accounts/${key}`, undefined, 'agent')).status).toBe(403);
  });

  it('rejects a malformed domain binding (P2-1)', async () => {
    const { app } = harness({ withAccountPort: true });
    const bad = await call(app, 'POST', '/accounts', {
      alias: '坏域名',
      domainBindings: ['user:pass@127.0.0.1'],
    });
    expect(bad.status).toBe(400);
  });
});
