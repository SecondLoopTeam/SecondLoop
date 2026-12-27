import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { browserProfiles, proxyNodes, proxyRules, proxyTestResults } from '@secondloop/db/schema';
import type { Dependencies } from '../src/deps.js';
import { registerProxyRoutes } from '../src/proxy-routes.js';
import { createSelfhostAuditStore } from '../../../packages/adapters/selfhost/src/audit-store.js';
import { createSelfhostSecretVault } from '../../../packages/adapters/selfhost/src/secret-vault.js';
import {
  createSelfhostProxyStore,
  type ProxyProbeDialer,
} from '../../../packages/adapters/selfhost/src/proxy-store.js';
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

function harness(options?: {
  dialer?: ProxyProbeDialer;
  defaultBrowserMaxConcurrency?: number;
  browserProvider?: { setMaxConcurrency: (next: number) => void; maxConcurrency?: number };
}) {
  const workspaceId = `ws-proxy-${randomUUID()}`;
  const audit = createSelfhostAuditStore({ db: database.db });
  const vault = createSelfhostSecretVault({
    db: database.db,
    rootSecret: '{{SECRET_proxy_route_test_root}}',
  });
  const proxy = createSelfhostProxyStore({
    db: database.db,
    workspaceId,
    vault,
    ...(options?.dialer === undefined ? {} : { dialer: options.dialer }),
    ...(options?.defaultBrowserMaxConcurrency === undefined
      ? {}
      : { defaultBrowserMaxConcurrency: options.defaultBrowserMaxConcurrency }),
  });
  const deps = {
    config: {
      workspaceId,
      browserMaxConcurrency: options?.defaultBrowserMaxConcurrency ?? 2,
    },
    db: database.db,
    proxy,
    audit,
    ...(options?.browserProvider === undefined ? {} : { browserProvider: options.browserProvider }),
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
        if (header === 'Bearer otherws') {
          return { actorId: 'operator', workspaceId: 'other-workspace', role: 'user' };
        }
        return null;
      },
    },
  } as unknown as Dependencies;
  const app = new Hono();
  registerProxyRoutes(app, deps);
  return { app, workspaceId, proxy };
}

function call(
  app: Hono,
  method: string,
  path: string,
  body?: unknown,
  role: 'user' | 'agent' | 'none' | 'otherws' = 'user',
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

interface NodeBody {
  id: string;
  name: string;
  hasCredential: boolean;
  warnings?: string[];
}

async function storedVaultId(nodeId: string): Promise<string | null> {
  const rows = await database.db
    .select({ vaultId: proxyNodes.vaultId })
    .from(proxyNodes)
    .where(eq(proxyNodes.id, nodeId));
  return rows[0]?.vaultId ?? null;
}

async function createNode(
  app: Hono,
  overrides?: Record<string, unknown>,
): Promise<NodeBody> {
  const response = await call(app, 'POST', '/proxy/nodes', {
    name: `节点-${randomUUID()}`,
    protocol: 'socks5',
    host: '203.0.113.10',
    port: 1080,
    credential: { username: 'alice', password: 'node-key' },
    remoteDns: true,
    tags: ['cn'],
    ...overrides,
  });
  expect(response.status).toBe(200);
  return (await response.json()) as NodeBody;
}

describe('proxy node CRUD and credential redaction', () => {
  it('requires identity and rejects a cross-workspace token', async () => {
    const { app } = harness();
    expect((await call(app, 'GET', '/proxy/nodes', undefined, 'none')).status).toBe(401);
    expect((await call(app, 'GET', '/proxy/nodes', undefined, 'otherws')).status).toBe(403);
  });

  it('creates, lists, updates and deletes a node without leaking its credential', async () => {
    const { app } = harness();
    const keyOne = ['pw', randomUUID()].join('-');
    const created = await call(app, 'POST', '/proxy/nodes', {
      name: `节点-${randomUUID()}`,
      protocol: 'socks5',
      host: '203.0.113.10',
      port: 1080,
      credential: { username: 'alice', password: keyOne },
      remoteDns: true,
      tags: ['cn'],
    });
    expect(created.status).toBe(200);
    const node = (await created.json()) as NodeBody;
    expect(node.hasCredential).toBe(true);
    expect(JSON.stringify(node)).not.toContain('vaultId');
    const createdVaultId = await storedVaultId(node.id);
    expect(createdVaultId).not.toBeNull();

    const listed = await call(app, 'GET', '/proxy/nodes');
    expect(listed.status).toBe(200);
    const listedBody = (await listed.json()) as NodeBody[];
    expect(listedBody).toHaveLength(1);
    expect(JSON.stringify(listedBody)).not.toContain(keyOne);
    expect(JSON.stringify(listedBody)).not.toContain('vaultId');

    const keyTwo = ['pw', randomUUID()].join('-');
    const rotated = await call(app, 'PATCH', `/proxy/nodes/${node.id}`, {
      name: '改名节点',
      credential: { username: 'bob', password: keyTwo },
    });
    expect(rotated.status).toBe(200);
    const rotatedBody = (await rotated.json()) as NodeBody;
    expect(rotatedBody.name).toBe('改名节点');
    expect(rotatedBody.hasCredential).toBe(true);
    expect(JSON.stringify(rotatedBody)).not.toContain(keyTwo);
    expect(JSON.stringify(rotatedBody)).not.toContain('vaultId');
    const rotatedVaultId = await storedVaultId(node.id);
    expect(rotatedVaultId).not.toBeNull();
    expect(rotatedVaultId).not.toBe(createdVaultId);

    // An empty-string credential on PATCH means "leave the stored secret unchanged".
    const unchanged = await call(app, 'PATCH', `/proxy/nodes/${node.id}`, { credential: '' });
    expect(unchanged.status).toBe(200);
    expect(((await unchanged.json()) as NodeBody).hasCredential).toBe(true);
    expect(await storedVaultId(node.id)).toBe(rotatedVaultId);

    const deleted = await call(app, 'DELETE', `/proxy/nodes/${node.id}`);
    expect(deleted.status).toBe(200);
    expect(await deleted.json()).toEqual({ ok: true, warnings: [] });
    expect(await (await call(app, 'GET', '/proxy/nodes')).json()).toEqual([]);
  });

  it('rejects a duplicate node name with 409', async () => {
    const { app } = harness();
    await createNode(app, { name: '同名节点' });
    const duplicate = await call(app, 'POST', '/proxy/nodes', {
      name: '同名节点',
      protocol: 'http',
      host: '198.51.100.1',
      port: 8080,
    });
    expect(duplicate.status).toBe(409);
    expect(((await duplicate.json()) as { code: string }).code).toBe('proxy_node_name_exists');
  });

  it('returns Chinese validation errors for a bad protocol / port / host', async () => {
    const { app } = harness();
    const badProtocol = await call(app, 'POST', '/proxy/nodes', {
      name: 'x',
      protocol: 'ftp',
      host: '1.1.1.1',
      port: 1,
    });
    expect(badProtocol.status).toBe(400);
    const badProtocolBody = (await badProtocol.json()) as { error: string; code: string };
    expect(badProtocolBody.code).toBe('proxy_validation_error');
    expect(badProtocolBody.error).toMatch(/协议/u);

    expect(
      (await call(app, 'POST', '/proxy/nodes', {
        name: 'y',
        protocol: 'http',
        host: '',
        port: 1,
      })).status,
    ).toBe(400);
    expect(
      (await call(app, 'POST', '/proxy/nodes', {
        name: 'z',
        protocol: 'http',
        host: '1.1.1.1',
        port: 70000,
      })).status,
    ).toBe(400);
  });

  it('probes with an injected dialer and reports unsupported without one', async () => {
    const withoutDialer = harness();
    const nodeNoDialer = await createNode(withoutDialer.app);
    const unsupported = await call(
      withoutDialer.app,
      'POST',
      `/proxy/nodes/${nodeNoDialer.id}/test`,
      {},
    );
    expect(unsupported.status).toBe(200);
    expect(((await unsupported.json()) as { stage: string }).stage).toBe('error');

    const withDialer = harness({
      dialer: {
        async probe() {
          return { ok: true, latencyMs: 42, stage: 'ok', exitIp: '203.0.113.9' };
        },
      },
    });
    const node = await createNode(withDialer.app);
    const probed = await call(withDialer.app, 'POST', `/proxy/nodes/${node.id}/test`, {});
    expect(probed.status).toBe(200);
    const probedBody = (await probed.json()) as { ok: boolean; latencyMs: number; exitIp: string };
    expect(probedBody.ok).toBe(true);
    expect(probedBody.latencyMs).toBe(42);
    expect(probedBody.exitIp).toBe('203.0.113.9');
  });
});

describe('node delete / disable keeps rule references (no silent direct downgrade)', () => {
  it('removes pool memberships but keeps rules pointing at the deleted node and warns', async () => {
    const { app } = harness();
    const node = await createNode(app);

    const pool = await call(app, 'POST', '/proxy/pools', {
      name: '静态池',
      mode: 'static_nodes',
      strategy: 'rendezvous',
      stickyWindowSec: 86_400,
      onNodeFailure: 'switch_with_trust_invalidation',
      nodes: [{ nodeId: node.id, weight: 1 }],
    });
    expect(pool.status).toBe(200);

    const rules = await call(app, 'PUT', '/proxy/rules', {
      rules: [
        {
          scope: 'domain',
          pattern: 'douyin.com',
          targetKind: 'node',
          targetId: node.id,
          humanizePacing: true,
          trustCookieDomains: [],
          enabled: true,
          position: 0,
        },
      ],
    });
    expect(rules.status).toBe(200);

    const deleted = await call(app, 'DELETE', `/proxy/nodes/${node.id}`);
    expect(deleted.status).toBe(200);
    const deletedBody = (await deleted.json()) as { ok: boolean; warnings: string[] };
    expect(deletedBody.ok).toBe(true);
    expect(deletedBody.warnings.length).toBeGreaterThanOrEqual(2);
    expect(deletedBody.warnings.some((warning) => warning.includes('代理池'))).toBe(true);
    expect(
      deletedBody.warnings.some(
        (warning) => warning.includes('douyin.com') && warning.includes('请重新指定出口'),
      ),
    ).toBe(true);

    const remainingRules = (await (await call(app, 'GET', '/proxy/rules')).json()) as Array<{
      scope: string;
      targetKind: string;
      targetId: string | null;
    }>;
    const domainRule = remainingRules.find((rule) => rule.scope === 'domain');
    // P0-6: the reference is preserved (never rewritten to direct) so preflight/relay fail closed.
    expect(domainRule?.targetKind).toBe('node');
    expect(domainRule?.targetId).toBe(node.id);

    const pools = (await (await call(app, 'GET', '/proxy/pools')).json()) as Array<{
      nodes: unknown[];
    }>;
    expect(pools[0]?.nodes).toHaveLength(0);
  });

  it('warns about dynamic template pools and the global default egress on delete', async () => {
    const { app } = harness();
    const node = await createNode(app);
    const pool = await call(app, 'POST', '/proxy/pools', {
      name: '动态池',
      mode: 'dynamic_template',
      templateNodeId: node.id,
      sessionUsernameTemplate: 'user-{session}',
      strategy: 'rendezvous',
      stickyWindowSec: 86_400,
      onNodeFailure: 'switch_with_trust_invalidation',
    });
    expect(pool.status).toBe(200);
    const settings = await call(app, 'PUT', '/proxy/settings', {
      defaultEgressKind: 'node',
      defaultEgressTargetId: node.id,
    });
    expect(settings.status).toBe(200);

    const deleted = await call(app, 'DELETE', `/proxy/nodes/${node.id}`);
    expect(deleted.status).toBe(200);
    const body = (await deleted.json()) as { warnings: string[] };
    expect(body.warnings.some((warning) => warning.includes('动态模板池'))).toBe(true);
    expect(body.warnings.some((warning) => warning.includes('全局默认出口'))).toBe(true);
  });

  it('keeps rules referencing a disabled node and warns', async () => {
    const { app } = harness();
    const node = await createNode(app);
    await call(app, 'PUT', '/proxy/rules', {
      rules: [
        {
          scope: 'domain',
          pattern: 'douyin.com',
          targetKind: 'node',
          targetId: node.id,
          humanizePacing: false,
          trustCookieDomains: [],
          enabled: true,
          position: 0,
        },
      ],
    });
    const disabled = await call(app, 'PATCH', `/proxy/nodes/${node.id}`, { enabled: false });
    expect(disabled.status).toBe(200);
    const body = (await disabled.json()) as { enabled: boolean; warnings: string[] };
    expect(body.enabled).toBe(false);
    expect(body.warnings.some((warning) => warning.includes('请重新指定出口'))).toBe(true);
    const rules = (await (await call(app, 'GET', '/proxy/rules')).json()) as Array<{
      targetKind: string;
      targetId: string | null;
    }>;
    expect(rules[0]?.targetKind).toBe('node');
    expect(rules[0]?.targetId).toBe(node.id);
  });
});

describe('site rules replacement (domain only)', () => {
  it('rejects a scope=global row and points at the settings route', async () => {
    const { app } = harness();
    const response = await call(app, 'PUT', '/proxy/rules', {
      rules: [
        { scope: 'global', pattern: '', targetKind: 'direct', targetId: null, position: 0 },
      ],
    });
    expect(response.status).toBe(400);
    expect(((await response.json()) as { error: string }).error).toBe(
      '全局默认出口请用设置接口',
    );
  });

  it('rejects a mixed payload instead of filtering it silently', async () => {
    const { app } = harness();
    const response = await call(app, 'PUT', '/proxy/rules', {
      rules: [
        {
          scope: 'domain',
          pattern: 'douyin.com',
          targetKind: 'direct',
          targetId: null,
          humanizePacing: true,
          trustCookieDomains: [],
          enabled: true,
          position: 0,
        },
        { scope: 'global', pattern: '', targetKind: 'direct', targetId: null, position: 1 },
      ],
    });
    expect(response.status).toBe(400);
    // Nothing was written: the domain row did not sneak through with the rejected global one.
    const listed = (await (await call(app, 'GET', '/proxy/rules')).json()) as unknown[];
    expect(listed).toHaveLength(0);
  });

  it('rejects a body whose rules field is not an array', async () => {
    const { app } = harness();
    const response = await call(app, 'PUT', '/proxy/rules', { rules: 'nope' });
    expect(response.status).toBe(400);
    expect(((await response.json()) as { error: string }).error).toBe('rules 必须是数组');
  });

  it('replaces the whole domain table', async () => {
    const { app } = harness();
    const first = await call(app, 'PUT', '/proxy/rules', {
      rules: [
        { scope: 'domain', pattern: 'douyin.com', targetKind: 'direct', targetId: null, position: 0 },
        {
          scope: 'domain',
          pattern: 'xiaohongshu.com',
          targetKind: 'direct',
          targetId: null,
          position: 1,
        },
      ],
    });
    expect(first.status).toBe(200);
    expect((await first.json()) as unknown[]).toHaveLength(2);

    const second = await call(app, 'PUT', '/proxy/rules', {
      rules: [
        {
          scope: 'domain',
          pattern: 'bilibili.com',
          targetKind: 'direct',
          targetId: null,
          position: 0,
        },
      ],
    });
    expect(second.status).toBe(200);
    const rules = (await second.json()) as Array<{ pattern: string }>;
    expect(rules).toHaveLength(1);
    expect(rules[0]?.pattern).toBe('bilibili.com');
    const listed = (await (await call(app, 'GET', '/proxy/rules')).json()) as Array<{
      pattern: string;
    }>;
    expect(listed.map((rule) => rule.pattern)).toEqual(['bilibili.com']);
  });

  it('lists only domain rows even when a legacy global row is still in the table', async () => {
    const { app, workspaceId } = harness();
    await database.db.insert(proxyRules).values({
      id: `rule-domain-${randomUUID()}`,
      workspaceId,
      scope: 'domain',
      pattern: 'douyin.com',
      targetKind: 'direct',
      position: 1,
    });
    await database.db.insert(proxyRules).values({
      id: `rule-global-${randomUUID()}`,
      workspaceId,
      scope: 'global',
      pattern: '',
      targetKind: 'direct',
      position: 0,
    });

    const listed = (await (await call(app, 'GET', '/proxy/rules')).json()) as Array<{
      scope: string;
      pattern: string;
    }>;
    expect(listed).toHaveLength(1);
    expect(listed[0]?.scope).toBe('domain');

    // The default egress is the settings row's, never a legacy rule's.
    const settings = (await (await call(app, 'GET', '/proxy/settings')).json()) as {
      defaultEgress: { kind: string };
    };
    expect(settings.defaultEgress.kind).toBe('direct');
  });
});

describe('global default egress lives in the settings row', () => {
  it('writes and reads the default through /proxy/settings and creates no rule', async () => {
    const { app } = harness();
    const node = await createNode(app);

    const written = await call(app, 'PUT', '/proxy/settings', {
      defaultEgressKind: 'node',
      defaultEgressTargetId: node.id,
    });
    expect(written.status).toBe(200);
    const writtenBody = (await written.json()) as {
      defaultEgress: { kind: string; targetId?: string };
    };
    expect(writtenBody.defaultEgress).toEqual({ kind: 'node', targetId: node.id });

    const overview = (await (await call(app, 'GET', '/proxy/overview')).json()) as {
      settings: { defaultEgress: { kind: string; targetId?: string } };
      rules: unknown[];
    };
    expect(overview.settings.defaultEgress).toEqual({ kind: 'node', targetId: node.id });
    expect(overview.rules).toHaveLength(0);
  });

  it('rejects a node default without a target id', async () => {
    const { app } = harness();
    const response = await call(app, 'PUT', '/proxy/settings', { defaultEgressKind: 'node' });
    expect(response.status).toBe(400);
  });
});

describe('device trust listing and clearing', () => {
  async function seedTrustProfile(workspaceId: string, profileKey: string): Promise<void> {
    await database.db.insert(browserProfiles).values({
      id: randomUUID(),
      workspaceId,
      ownerActorId: 'operator',
      profileKey,
      displayName: profileKey,
      startUrl: 'https://example.com',
    });
  }

  it('lists device.* trust state and clears only the normalized device row', async () => {
    const { app, workspaceId } = harness();
    await seedTrustProfile(workspaceId, 'device.douyin.com');
    await seedTrustProfile(workspaceId, 'auto.douyin.com');
    await seedTrustProfile(workspaceId, 'device.xiaohongshu.com');

    const overview = await call(app, 'GET', '/proxy/overview');
    expect(overview.status).toBe(200);
    const overviewBody = (await overview.json()) as {
      trust: Array<{ domain: string }>;
    };
    expect(overviewBody.trust.map((entry) => entry.domain).sort()).toEqual([
      'douyin.com',
      'xiaohongshu.com',
    ]);

    // `www.douyin.com` normalizes to `douyin.com`; only `device.douyin.com` is removed.
    const cleared = await call(app, 'POST', '/proxy/trust/www.douyin.com/clear');
    expect(cleared.status).toBe(200);
    expect(await cleared.json()).toEqual({ ok: true });

    const remaining = await database.db
      .select({ profileKey: browserProfiles.profileKey })
      .from(browserProfiles)
      .where(eq(browserProfiles.workspaceId, workspaceId));
    expect(remaining.map((row) => row.profileKey).sort()).toEqual([
      'auto.douyin.com',
      'device.xiaohongshu.com',
    ]);
  });

  it('rejects an invalid domain', async () => {
    const { app } = harness();
    const response = await call(app, 'POST', '/proxy/trust/not_a_domain/clear');
    expect(response.status).toBe(400);
    expect(((await response.json()) as { code: string }).code).toBe('proxy_validation_error');
  });
});

describe('global settings and overview wiring', () => {
  it('reads defaults, writes flattened settings, and reflects them in the overview', async () => {
    const { app } = harness();
    const initial = await call(app, 'GET', '/proxy/settings');
    expect(initial.status).toBe(200);
    const initialBody = (await initial.json()) as {
      defaultEgress: { kind: string };
      headfulModeAck: boolean;
      humanizeDefault: boolean;
    };
    expect(initialBody.defaultEgress.kind).toBe('direct');
    expect(initialBody.headfulModeAck).toBe(false);
    expect(initialBody.humanizeDefault).toBe(false);

    const written = await call(app, 'PUT', '/proxy/settings', {
      defaultEgressKind: 'direct',
      headfulModeAck: true,
      humanizeDefault: true,
    });
    expect(written.status).toBe(200);
    const writtenBody = (await written.json()) as {
      headfulModeAck: boolean;
      humanizeDefault: boolean;
    };
    expect(writtenBody.headfulModeAck).toBe(true);
    expect(writtenBody.humanizeDefault).toBe(true);

    const overview = await call(app, 'GET', '/proxy/overview');
    const overviewBody = (await overview.json()) as {
      settings: { headfulModeAck: boolean };
      nodes: unknown[];
      pools: unknown[];
      rules: unknown[];
      trust: unknown[];
    };
    expect(overviewBody.settings.headfulModeAck).toBe(true);
    expect(Array.isArray(overviewBody.nodes)).toBe(true);
    expect(Array.isArray(overviewBody.pools)).toBe(true);
    expect(Array.isArray(overviewBody.rules)).toBe(true);
    expect(Array.isArray(overviewBody.trust)).toBe(true);
  });
});


describe('trustCookieDomains validation (P1-3)', () => {
  it('rejects wildcard / public-suffix / uppercase entries with 400 and accepts real domains', async () => {
    const { app } = harness();
    const put = (trustCookieDomains: string[]) =>
      call(app, 'PUT', '/proxy/rules', {
        rules: [
          {
            scope: 'domain',
            pattern: 'douyin.com',
            targetKind: 'direct',
            targetId: null,
            trustCookieDomains,
            enabled: true,
            position: 0,
          },
        ],
      });
    for (const bad of [['*'], ['*.com'], ['com'], ['DOUYIN.com'], ['*.douyin.com']]) {
      const response = await put(bad);
      expect(response.status).toBe(400);
      const body = (await response.json()) as { error: string; code: string };
      expect(body.code).toBe('proxy_validation_error');
    }
    const ok = await put(['douyin.com', 'example.com.cn']);
    expect(ok.status).toBe(200);
    const rules = (await ok.json()) as Array<{ trustCookieDomains: string[] }>;
    expect(rules[0]?.trustCookieDomains).toEqual(['douyin.com', 'example.com.cn']);
  });
});

describe('rules replacement uses fresh ids and is insert-before-delete (P1-4)', () => {
  it('ignores a client-supplied id', async () => {
    const { app } = harness();
    const response = await call(app, 'PUT', '/proxy/rules', {
      rules: [
        {
          id: 'client-supplied-id',
          scope: 'domain',
          pattern: 'douyin.com',
          targetKind: 'direct',
          targetId: null,
          position: 0,
        },
      ],
    });
    expect(response.status).toBe(200);
    const rules = (await response.json()) as Array<{ id: string }>;
    expect(rules[0]?.id).not.toBe('client-supplied-id');
    expect(rules[0]?.id).toMatch(/^[0-9a-f-]{36}$/u);
  });

  it('keeps the old rules intact when the new insert fails', async () => {
    const { app } = harness();
    const first = await call(app, 'PUT', '/proxy/rules', {
      rules: [
        { scope: 'domain', pattern: 'douyin.com', targetKind: 'direct', targetId: null, position: 0 },
      ],
    });
    expect(first.status).toBe(200);
    const firstRules = (await first.json()) as Array<{ id: string; pattern: string }>;
    const originalId = firstRules[0]!.id;

    // `position` is an int4 column; 2^31 overflows it, so the insert fails AFTER validation and
    // BEFORE the old-row delete (the P1-4 invariant under test).
    const failed = await call(app, 'PUT', '/proxy/rules', {
      rules: [
        {
          scope: 'domain',
          pattern: 'bilibili.com',
          targetKind: 'direct',
          targetId: null,
          position: 2_147_483_648,
        },
      ],
    });
    expect(failed.status).toBe(500);
    const failedBody = (await failed.json()) as { error: string; code: string };
    expect(failedBody.code).toBe('proxy_internal_error');
    expect(failedBody.error).not.toMatch(/integer|query|position/iu);

    const listed = (await (await call(app, 'GET', '/proxy/rules')).json()) as Array<{
      id: string;
      pattern: string;
    }>;
    expect(listed).toHaveLength(1);
    expect(listed[0]?.id).toBe(originalId);
    expect(listed[0]?.pattern).toBe('douyin.com');
  });
});

describe('dangling reference handling (P1-5)', () => {
  it('clears static pool members when switching to dynamic_template', async () => {
    const { app } = harness();
    const node = await createNode(app);
    const created = await call(app, 'POST', '/proxy/pools', {
      name: '池',
      mode: 'static_nodes',
      strategy: 'rendezvous',
      stickyWindowSec: 86_400,
      onNodeFailure: 'switch_with_trust_invalidation',
      nodes: [{ nodeId: node.id, weight: 1 }],
    });
    expect(created.status).toBe(200);
    const poolId = ((await created.json()) as { id: string }).id;
    const switched = await call(app, 'PATCH', `/proxy/pools/${poolId}`, {
      mode: 'dynamic_template',
      templateNodeId: node.id,
      sessionUsernameTemplate: 'user-{session}',
    });
    expect(switched.status).toBe(200);
    const body = (await switched.json()) as { mode: string; nodes: unknown[] };
    expect(body.mode).toBe('dynamic_template');
    expect(body.nodes).toHaveLength(0);
  });

  it('deletePool warns about referencing rules and settings without rewriting them', async () => {
    const { app } = harness();
    const node = await createNode(app);
    const pool = await call(app, 'POST', '/proxy/pools', {
      name: '池2',
      mode: 'static_nodes',
      strategy: 'rendezvous',
      stickyWindowSec: 86_400,
      onNodeFailure: 'switch_with_trust_invalidation',
      nodes: [{ nodeId: node.id, weight: 1 }],
    });
    const poolId = ((await pool.json()) as { id: string }).id;
    await call(app, 'PUT', '/proxy/rules', {
      rules: [
        { scope: 'domain', pattern: 'douyin.com', targetKind: 'pool', targetId: poolId, position: 0 },
      ],
    });
    await call(app, 'PUT', '/proxy/settings', {
      defaultEgressKind: 'pool',
      defaultEgressTargetId: poolId,
    });

    const deleted = await call(app, 'DELETE', `/proxy/pools/${poolId}`);
    expect(deleted.status).toBe(200);
    const body = (await deleted.json()) as { ok: boolean; warnings: string[] };
    expect(body.ok).toBe(true);
    expect(body.warnings.some((warning) => warning.includes('douyin.com'))).toBe(true);
    expect(body.warnings.some((warning) => warning.includes('全局默认出口'))).toBe(true);

    const rules = (await (await call(app, 'GET', '/proxy/rules')).json()) as Array<{
      targetKind: string;
      targetId: string | null;
    }>;
    expect(rules[0]?.targetKind).toBe('pool');
    expect(rules[0]?.targetId).toBe(poolId);
  });

  it('rejects a global default egress targeting a nonexistent node or pool', async () => {
    const { app } = harness();
    const nodeDefault = await call(app, 'PUT', '/proxy/settings', {
      defaultEgressKind: 'node',
      defaultEgressTargetId: 'missing-node',
    });
    expect(nodeDefault.status).toBe(400);
    const poolDefault = await call(app, 'PUT', '/proxy/settings', {
      defaultEgressKind: 'pool',
      defaultEgressTargetId: 'missing-pool',
    });
    expect(poolDefault.status).toBe(400);
  });
});

describe('proxy mutations are human-only (P1-2)', () => {
  it('rejects agent writes with 403 but allows reads', async () => {
    const { app } = harness();
    const created = await call(
      app,
      'POST',
      '/proxy/nodes',
      { name: 'n', protocol: 'http', host: '1.1.1.1', port: 80 },
      'agent',
    );
    expect(created.status).toBe(403);
    expect(((await created.json()) as { error: string }).error).toMatch(/仅用户/u);

    // Reads remain allowed for an agent token.
    expect((await call(app, 'GET', '/proxy/nodes', undefined, 'agent')).status).toBe(200);

    const node = await createNode(app);
    expect((await call(app, 'PATCH', `/proxy/nodes/${node.id}`, { name: 'x' }, 'agent')).status).toBe(403);
    expect((await call(app, 'DELETE', `/proxy/nodes/${node.id}`, undefined, 'agent')).status).toBe(403);
    expect(
      (
        await call(
          app,
          'POST',
          '/proxy/pools',
          { name: 'p', mode: 'static_nodes', nodes: [] },
          'agent',
        )
      ).status,
    ).toBe(403);
    const pool = await call(app, 'POST', '/proxy/pools', {
      name: 'p',
      mode: 'static_nodes',
      nodes: [],
    });
    const poolId = ((await pool.json()) as { id: string }).id;
    expect((await call(app, 'PATCH', `/proxy/pools/${poolId}`, { name: 'q' }, 'agent')).status).toBe(403);
    expect((await call(app, 'DELETE', `/proxy/pools/${poolId}`, undefined, 'agent')).status).toBe(403);
    expect((await call(app, 'PUT', '/proxy/rules', { rules: [] }, 'agent')).status).toBe(403);
    expect((await call(app, 'PUT', '/proxy/settings', { headfulModeAck: true }, 'agent')).status).toBe(403);
    expect((await call(app, 'POST', '/proxy/trust/douyin.com/clear', {}, 'agent')).status).toBe(403);
  });
});

describe('probe error scrubbing (P1-1)', () => {
  it('scrubs a credential echoed by a dialer error from the response and the test row', async () => {
    const needle = 'pass';
    const secretValue = [needle, randomUUID()].join('-');
    const { app } = harness({
      dialer: {
        async probe() {
          throw new Error(`upstream failed: http://user:${secretValue}@proxy.invalid`);
        },
      },
    });
    const created = await call(app, 'POST', '/proxy/nodes', {
      name: `节点-${randomUUID()}`,
      protocol: 'http',
      host: '203.0.113.10',
      port: 8080,
      credential: { username: 'user', password: secretValue },
    });
    expect(created.status).toBe(200);
    const node = (await created.json()) as NodeBody;

    const probed = await call(app, 'POST', `/proxy/nodes/${node.id}/test`, {});
    expect(probed.status).toBe(200);
    const text = JSON.stringify(await probed.json());
    expect(text).not.toContain(secretValue);
    expect(text).not.toContain(needle);

    const rows = await database.db
      .select({ message: proxyTestResults.message })
      .from(proxyTestResults)
      .where(eq(proxyTestResults.nodeId, node.id));
    expect(rows).toHaveLength(1);
    expect(rows[0]?.message ?? '').not.toContain(secretValue);
    expect(rows[0]?.message ?? '').not.toContain(needle);
  });
});


describe('probe routes are human-only (P1-A)', () => {
  it('rejects agent test probes without dialing, writing test rows or changing health', async () => {
    let dialCalls = 0;
    const { app } = harness({
      dialer: {
        async probe() {
          dialCalls += 1;
          return { ok: true, latencyMs: 1, stage: 'ok' };
        },
      },
    });
    const node = await createNode(app);
    const deniedNode = await call(
      app,
      'POST',
      `/proxy/nodes/${node.id}/test`,
      { probeUrl: 'https://example.com' },
      'agent',
    );
    expect(deniedNode.status).toBe(403);

    const pool = await call(app, 'POST', '/proxy/pools', {
      name: '探测池',
      mode: 'static_nodes',
      strategy: 'rendezvous',
      stickyWindowSec: 86_400,
      onNodeFailure: 'switch_with_trust_invalidation',
      nodes: [{ nodeId: node.id, weight: 1 }],
    });
    const poolId = ((await pool.json()) as { id: string }).id;
    const deniedPool = await call(
      app,
      'POST',
      `/proxy/pools/${poolId}/test`,
      { probeUrl: 'https://example.com' },
      'agent',
    );
    expect(deniedPool.status).toBe(403);

    expect(dialCalls).toBe(0);
    const rows = await database.db
      .select({ workspaceId: proxyTestResults.workspaceId })
      .from(proxyTestResults)
      .where(eq(proxyTestResults.nodeId, node.id));
    expect(rows).toHaveLength(0);
    const nodeRows = await database.db
      .select({ health: proxyNodes.health, lastCheckedAt: proxyNodes.lastCheckedAt })
      .from(proxyNodes)
      .where(eq(proxyNodes.id, node.id));
    expect(nodeRows[0]?.health).toBe('unknown');
    expect(nodeRows[0]?.lastCheckedAt).toBeNull();
  });
});

describe('dangling references remain editable (P1-D)', () => {
  it('updating settings other than the default egress does not fail on a dangling default node', async () => {
    const { app } = harness();
    const node = await createNode(app);
    const set = await call(app, 'PUT', '/proxy/settings', {
      defaultEgressKind: 'node',
      defaultEgressTargetId: node.id,
      headfulModeAck: false,
    });
    expect(set.status).toBe(200);
    expect((await call(app, 'DELETE', `/proxy/nodes/${node.id}`)).status).toBe(200);

    const toggled = await call(app, 'PUT', '/proxy/settings', { headfulModeAck: true });
    expect(toggled.status).toBe(200);
    const body = (await toggled.json()) as {
      headfulModeAck: boolean;
      defaultEgress: { kind: string; targetId?: string };
    };
    expect(body.headfulModeAck).toBe(true);
    expect(body.defaultEgress.kind).toBe('node');

    const rewrite = await call(app, 'PUT', '/proxy/settings', {
      defaultEgressKind: 'node',
      defaultEgressTargetId: node.id,
    });
    expect(rewrite.status).toBe(400);
  });

  it('allows preserving an existing dangling rule while rejecting new rules with missing targets', async () => {
    const { app } = harness();
    const node = await createNode(app);
    const first = await call(app, 'PUT', '/proxy/rules', {
      rules: [
        {
          scope: 'domain',
          pattern: 'douyin.com',
          targetKind: 'node',
          targetId: node.id,
          position: 0,
        },
      ],
    });
    expect(first.status).toBe(200);
    const firstRule = ((await first.json()) as Array<{ id: string }>)[0]!;
    expect((await call(app, 'DELETE', `/proxy/nodes/${node.id}`)).status).toBe(200);

    const preserved = await call(app, 'PUT', '/proxy/rules', {
      rules: [
        {
          id: firstRule.id,
          scope: 'domain',
          pattern: 'douyin.com',
          targetKind: 'node',
          targetId: node.id,
          position: 0,
        },
        {
          scope: 'domain',
          pattern: 'xiaohongshu.com',
          targetKind: 'direct',
          targetId: null,
          position: 1,
        },
      ],
    });
    expect(preserved.status).toBe(200);
    const preservedRules = (await preserved.json()) as Array<{
      pattern: string;
      targetKind: string;
      targetId: string | null;
    }>;
    expect(preservedRules).toHaveLength(2);
    const dangling = preservedRules.find((rule) => rule.pattern === 'douyin.com');
    expect(dangling?.targetKind).toBe('node');
    expect(dangling?.targetId).toBe(node.id);

    const rejectedNew = await call(app, 'PUT', '/proxy/rules', {
      rules: [
        {
          scope: 'domain',
          pattern: 'bilibili.com',
          targetKind: 'node',
          targetId: 'missing-node',
          position: 0,
        },
      ],
    });
    expect(rejectedNew.status).toBe(400);

    const rejectedChange = await call(app, 'PUT', '/proxy/rules', {
      rules: [
        {
          id: firstRule.id,
          scope: 'domain',
          pattern: 'douyin.com',
          targetKind: 'node',
          targetId: 'other-missing',
          position: 0,
        },
      ],
    });
    expect(rejectedChange.status).toBe(400);
  });

  it('rejects reusing a dangling rule id for a different pattern', async () => {
    const { app } = harness();
    const node = await createNode(app);
    const first = await call(app, 'PUT', '/proxy/rules', {
      rules: [
        {
          scope: 'domain',
          pattern: 'douyin.com',
          targetKind: 'node',
          targetId: node.id,
          position: 0,
        },
      ],
    });
    expect(first.status).toBe(200);
    const rule = ((await first.json()) as Array<{ id: string }>)[0]!;
    expect((await call(app, 'DELETE', `/proxy/nodes/${node.id}`)).status).toBe(200);

    // Same id + same targetId, but a brand-new domain: must be treated as a new rule and
    // rejected because the node is gone (R7 P1-D clone attempt).
    const cloned = await call(app, 'PUT', '/proxy/rules', {
      rules: [
        {
          id: rule.id,
          scope: 'domain',
          pattern: 'evil.example.com',
          targetKind: 'node',
          targetId: node.id,
          position: 0,
        },
      ],
    });
    expect(cloned.status).toBe(400);
    const listed = (await (await call(app, 'GET', '/proxy/rules')).json()) as Array<{
      pattern: string;
    }>;
    expect(listed.map((entry) => entry.pattern)).toEqual(['douyin.com']);
  });

  it('allows re-pointing a dangling rule to an existing node', async () => {
    const { app } = harness();
    const node = await createNode(app);
    const first = await call(app, 'PUT', '/proxy/rules', {
      rules: [
        {
          scope: 'domain',
          pattern: 'douyin.com',
          targetKind: 'node',
          targetId: node.id,
          position: 0,
        },
      ],
    });
    expect(first.status).toBe(200);
    const rule = ((await first.json()) as Array<{ id: string }>)[0]!;
    expect((await call(app, 'DELETE', `/proxy/nodes/${node.id}`)).status).toBe(200);

    const replacement = await createNode(app);
    const rePointed = await call(app, 'PUT', '/proxy/rules', {
      rules: [
        {
          id: rule.id,
          scope: 'domain',
          pattern: 'douyin.com',
          targetKind: 'node',
          targetId: replacement.id,
          position: 0,
        },
      ],
    });
    expect(rePointed.status).toBe(200);
    const body = (await rePointed.json()) as Array<{
      targetKind: string;
      targetId: string | null;
    }>;
    expect(body).toHaveLength(1);
    expect(body[0]?.targetKind).toBe('node');
    expect(body[0]?.targetId).toBe(replacement.id);
  });

  it('rejects duplicate incoming rule ids', async () => {
    const { app } = harness();
    const node = await createNode(app);
    const first = await call(app, 'PUT', '/proxy/rules', {
      rules: [
        {
          scope: 'domain',
          pattern: 'douyin.com',
          targetKind: 'node',
          targetId: node.id,
          position: 0,
        },
      ],
    });
    expect(first.status).toBe(200);
    const rule = ((await first.json()) as Array<{ id: string }>)[0]!;

    const duplicated = await call(app, 'PUT', '/proxy/rules', {
      rules: [
        {
          id: rule.id,
          scope: 'domain',
          pattern: 'douyin.com',
          targetKind: 'node',
          targetId: node.id,
          position: 0,
        },
        {
          id: rule.id,
          scope: 'domain',
          pattern: 'xiaohongshu.com',
          targetKind: 'direct',
          targetId: null,
          position: 1,
        },
      ],
    });
    expect(duplicated.status).toBe(400);
    const body = (await duplicated.json()) as { error: string };
    expect(body.error).toContain('规则 id 重复');
    const listed = (await (await call(app, 'GET', '/proxy/rules')).json()) as Array<{
      pattern: string;
    }>;
    expect(listed.map((entry) => entry.pattern)).toEqual(['douyin.com']);
  });
});

describe('static pool members tolerate unchanged dangling members (R9 P2)', () => {
  it('accepts an unchanged dangling member but rejects new missing or re-weighted ones', async () => {
    const { app } = harness();
    const dangling = await createNode(app);
    const valid = await createNode(app);
    const created = await call(app, 'POST', '/proxy/pools', {
      name: '静态池',
      mode: 'static_nodes',
      nodes: [
        { nodeId: dangling.id, weight: 2 },
        { nodeId: valid.id, weight: 1 },
      ],
      strategy: 'rendezvous',
      stickyWindowSec: 86_400,
      onNodeFailure: 'switch_with_trust_invalidation',
    });
    expect(created.status).toBe(200);
    const poolId = ((await created.json()) as { id: string }).id;

    // Simulate legacy/direct-DB data: drop the node row without the route cascade so the
    // `proxy_pool_nodes` membership stays dangling.
    await database.db.delete(proxyNodes).where(eq(proxyNodes.id, dangling.id));

    const preserved = await call(app, 'PATCH', `/proxy/pools/${poolId}`, {
      mode: 'static_nodes',
      nodes: [
        { nodeId: dangling.id, weight: 2 },
        { nodeId: valid.id, weight: 1 },
      ],
    });
    expect(preserved.status).toBe(200);
    const preservedBody = (await preserved.json()) as {
      nodes: Array<{ nodeId: string; weight: number }>;
    };
    expect(preservedBody.nodes).toEqual([
      { nodeId: dangling.id, weight: 2, position: 0 },
      { nodeId: valid.id, weight: 1, position: 1 },
    ]);

    const newMissing = await call(app, 'PATCH', `/proxy/pools/${poolId}`, {
      mode: 'static_nodes',
      nodes: [
        { nodeId: dangling.id, weight: 2 },
        { nodeId: valid.id, weight: 1 },
        { nodeId: 'missing-node', weight: 1 },
      ],
    });
    expect(newMissing.status).toBe(400);

    const changedWeight = await call(app, 'PATCH', `/proxy/pools/${poolId}`, {
      mode: 'static_nodes',
      nodes: [
        { nodeId: dangling.id, weight: 3 },
        { nodeId: valid.id, weight: 1 },
      ],
    });
    expect(changedWeight.status).toBe(400);
  });
});

describe('updatePool tolerates a dangling template node unless it must validate (P2-2)', () => {
  it('allows disabling/renaming a dynamic pool whose template node was deleted, but rejects re-enabling', async () => {
    const { app } = harness();
    const node = await createNode(app);
    const created = await call(app, 'POST', '/proxy/pools', {
      name: '动态池',
      mode: 'dynamic_template',
      templateNodeId: node.id,
      sessionUsernameTemplate: 'user-{session}',
      strategy: 'rendezvous',
      stickyWindowSec: 86_400,
      onNodeFailure: 'switch_with_trust_invalidation',
    });
    expect(created.status).toBe(200);
    const poolId = ((await created.json()) as { id: string }).id;
    expect((await call(app, 'DELETE', `/proxy/nodes/${node.id}`)).status).toBe(200);

    expect((await call(app, 'PATCH', `/proxy/pools/${poolId}`, { name: '改名池' })).status).toBe(200);
    // A full-form UI PATCH echoes the unchanged (dangling) templateNodeId while disabling.
    const disabled = await call(app, 'PATCH', `/proxy/pools/${poolId}`, {
      name: '改名池',
      mode: 'dynamic_template',
      templateNodeId: node.id,
      enabled: false,
    });
    expect(disabled.status).toBe(200);
    const disabledPool = (await disabled.json()) as { enabled: boolean; templateNodeId: string };
    expect(disabledPool.enabled).toBe(false);
    expect(disabledPool.templateNodeId).toBe(node.id);
    // disabled -> enabled must revalidate and fail while the template node is missing.
    expect(
      (
        await call(app, 'PATCH', `/proxy/pools/${poolId}`, {
          mode: 'dynamic_template',
          templateNodeId: node.id,
          enabled: true,
        })
      ).status,
    ).toBe(400);
  });
});

describe('trustCookieDomains extra validation (P2-3 / P2-4)', () => {
  it('handles empty, port, path, subdomain, trailing-dot and hyphen-label entries', async () => {
    const { app } = harness();
    const put = (trustCookieDomains: string[]) =>
      call(app, 'PUT', '/proxy/rules', {
        rules: [
          {
            scope: 'domain',
            pattern: 'douyin.com',
            targetKind: 'direct',
            targetId: null,
            trustCookieDomains,
            enabled: true,
            position: 0,
          },
        ],
      });
    for (const bad of [
      [''],
      ['douyin.com:8080'],
      ['douyin.com/path'],
      ['-a.douyin.com'],
      ['a'.repeat(254)],
    ]) {
      expect((await put(bad)).status).toBe(400);
    }
    const sub = await put(['www.douyin.com', 'douyin.com.']);
    expect(sub.status).toBe(200);
    const rules = (await sub.json()) as Array<{ trustCookieDomains: string[] }>;
    expect(rules[0]?.trustCookieDomains).toEqual(['www.douyin.com', 'douyin.com']);
  });
});

describe('short credential scrubbing in bare user:pass@ (P2-3)', () => {
  it('scrubs a <4-char password from a bare user:pass@ error message', async () => {
    const shortPw = 'zq9';
    const { app } = harness({
      dialer: {
        async probe() {
          throw new Error(`dial failed for user:${shortPw}@proxy.invalid`);
        },
      },
    });
    const created = await call(app, 'POST', '/proxy/nodes', {
      name: `节点-${randomUUID()}`,
      protocol: 'http',
      host: '203.0.113.10',
      port: 8080,
      credential: { username: 'user', password: shortPw },
    });
    const node = (await created.json()) as NodeBody;
    const probed = await call(app, 'POST', `/proxy/nodes/${node.id}/test`, {});
    expect(probed.status).toBe(200);
    const text = JSON.stringify(await probed.json());
    expect(text).not.toContain(shortPw);
    const rows = await database.db
      .select({ message: proxyTestResults.message })
      .from(proxyTestResults)
      .where(eq(proxyTestResults.nodeId, node.id));
    expect(rows[0]?.message ?? '').not.toContain(shortPw);
  });


describe('browser max concurrency settings (Issue #158)', () => {
  it('returns effective/persisted values, range and memory estimate with defaults', async () => {
    const { app } = harness({ defaultBrowserMaxConcurrency: 3 });
    const response = await call(app, 'GET', '/proxy/settings');
    expect(response.status).toBe(200);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body).toMatchObject({
      browserMaxConcurrency: null,
      effectiveBrowserMaxConcurrency: 3,
      browserMaxConcurrencyMin: 1,
      browserMaxConcurrencyMax: 8,
      estimatedMemoryMbPerWindow: 2048,
    });
  });

  it('persists 1..8, keeps omitted fields, clears with null and applies immediately', async () => {
    const setMaxConcurrency = vi.fn();
    const { app } = harness({
      defaultBrowserMaxConcurrency: 2,
      browserProvider: { setMaxConcurrency },
    });
    const first = await call(app, 'PUT', '/proxy/settings', { browserMaxConcurrency: 4 });
    expect(first.status).toBe(200);
    expect(await first.json()).toMatchObject({
      browserMaxConcurrency: 4,
      effectiveBrowserMaxConcurrency: 4,
    });
    expect(setMaxConcurrency).toHaveBeenLastCalledWith(4);

    // Omitted field keeps the stored value (and still re-applies effective ceiling).
    const omitted = await call(app, 'PUT', '/proxy/settings', { headfulModeAck: true });
    expect(omitted.status).toBe(200);
    expect(await omitted.json()).toMatchObject({
      headfulModeAck: true,
      browserMaxConcurrency: 4,
      effectiveBrowserMaxConcurrency: 4,
    });
    expect(setMaxConcurrency).toHaveBeenLastCalledWith(4);

    const cleared = await call(app, 'PUT', '/proxy/settings', { browserMaxConcurrency: null });
    expect(cleared.status).toBe(200);
    expect(await cleared.json()).toMatchObject({
      browserMaxConcurrency: null,
      effectiveBrowserMaxConcurrency: 2,
    });
    expect(setMaxConcurrency).toHaveBeenLastCalledWith(2);

    const read = await call(app, 'GET', '/proxy/settings');
    expect(await read.json()).toMatchObject({
      browserMaxConcurrency: null,
      effectiveBrowserMaxConcurrency: 2,
    });
  });

  it('rejects every non-integer/out-of-range/string/NaN/Infinity value without writing or applying', async () => {
    const setMaxConcurrency = vi.fn();
    const { app } = harness({
      defaultBrowserMaxConcurrency: 2,
      browserProvider: { setMaxConcurrency },
    });
    for (const bad of [0, 9, 1.5, -1, '3', true, {}, []]) {
      const response = await call(app, 'PUT', '/proxy/settings', {
        browserMaxConcurrency: bad,
      });
      expect(response.status).toBe(400);
      expect(((await response.json()) as { error: string }).error).toContain(
        'browserMaxConcurrency',
      );
    }
    // JSON cannot encode NaN literally; `1e999` parses to Infinity, and malformed NaN is 400.
    for (const rawBody of [
      '{"browserMaxConcurrency":1e999}',
      '{"browserMaxConcurrency":-1e999}',
      '{"browserMaxConcurrency":NaN}',
    ]) {
      const response = await app.request(
        new Request('http://127.0.0.1/proxy/settings', {
          method: 'PUT',
          headers: {
            authorization: 'Bearer user',
            'content-type': 'application/json',
          },
          body: rawBody,
        }),
      );
      expect(response.status).toBe(400);
    }
    expect(setMaxConcurrency).not.toHaveBeenCalled();
    const read = await call(app, 'GET', '/proxy/settings');
    expect(await read.json()).toMatchObject({
      browserMaxConcurrency: null,
      effectiveBrowserMaxConcurrency: 2,
    });
  });

  it('keeps PUT /proxy/settings human-only for the concurrency field', async () => {
    const { app } = harness();
    const denied = await call(
      app,
      'PUT',
      '/proxy/settings',
      { browserMaxConcurrency: 4 },
      'agent',
    );
    expect(denied.status).toBe(403);
    const read = await call(app, 'GET', '/proxy/settings', undefined, 'agent');
    expect(read.status).toBe(200);
    expect(await read.json()).toMatchObject({ effectiveBrowserMaxConcurrency: 2 });
  });
  it('interleaved PUTs that omit different fields do not roll back each other', async () => {
    for (let iteration = 0; iteration < 5; iteration += 1) {
      const { app } = harness({ defaultBrowserMaxConcurrency: 2 });
      const [headful, concurrency] = await Promise.all([
        call(app, 'PUT', '/proxy/settings', { headfulModeAck: true }),
        call(app, 'PUT', '/proxy/settings', { browserMaxConcurrency: 5 }),
      ]);
      expect([headful.status, concurrency.status]).toEqual([200, 200]);
      const read = await call(app, 'GET', '/proxy/settings');
      expect(await read.json()).toMatchObject({
        headfulModeAck: true,
        browserMaxConcurrency: 5,
        effectiveBrowserMaxConcurrency: 5,
      });
    }
  });
});
});
