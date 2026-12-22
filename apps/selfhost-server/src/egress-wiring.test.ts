import { createServer, Socket, type Server } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import {
  POOL_NO_HEALTHY_NODE_MESSAGE,
  createEgressPoolResolver,
  createEgressRelay,
  createSelfhostEgressDialer,
  formatEgressHandshake,
  type DialerNodeConfig,
  type EgressPoolNodeRow,
  type EgressPoolSnapshot,
  type EgressRelayEvent,
  type EgressSessionPolicy,
  type ProxyIdentityChangedEvent,
} from '@secondloop/adapters-selfhost';
import type { CanvasStreamEvent, ProxyRuleView } from '@secondloop/core';
import {
  createEgressDeviceTrustHooks,
  createProxyIdentityChangeNotifier,
  deploymentBlockedLocalPorts,
  egressRelayBindAddresses,
  proxyIdentitySiteDomain,
  type Dependencies,
  type EgressDeviceTrustProfileStore,
  type ProxyIdentitySessionTarget,
} from './deps.js';
import { resolveTargetRemoteDns, routedTargetsUseRemoteDns } from './executors.js';

/**
 * Issue #57 M3 final wiring (Technical Spec §1–§3) without Docker or Postgres:
 *
 * - a real SOCKS5 proxy stub (loopback) + the real control-plane `createEgressRelay` + the real
 *   `createSelfhostEgressDialer` prove a `node` policy actually tunnels through the protocol
 *   client, and a `pool` policy with no healthy node fails closed with the fixed Chinese reason
 *   and never falls back to a direct dial;
 * - the real `createEgressPoolResolver` + the deps-level callbacks prove an exit-node switch
 *   expires `device.<domain>` trust, marks the live session's challenge watch `aggressive`, and
 *   publishes a `proxy_identity_changed` event that carries no credential.
 */

const TOKEN = '{{SECRET_0a4v0p8h}}';
const PROXY_USER = 'socks-user';
const PROXY_SECRET = '{{SECRET_s0ckspass1}}';

interface SocksRecord {
  host: string;
  port: number;
  username: string;
  password: string;
  tunneled: boolean;
}

const servers: Server[] = [];
const sockets: Socket[] = [];
const relays: Array<{ close(): Promise<void> }> = [];

afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.destroy();
  for (const relay of relays.splice(0)) await relay.close();
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          (server as unknown as { closeAllConnections?: () => void }).closeAllConnections?.();
          server.close(() => resolve());
        }),
    ),
  );
});

async function listen(server: Server): Promise<number> {
  servers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  if (typeof address !== 'object' || address === null) throw new Error('no address');
  return address.port;
}

/**
 * A minimal SOCKS5 proxy stub that requires username/password auth, records each
 * CONNECT and then echoes tunnel bytes. It never dials the requested host, so a passed-through
 * byte can only come from this stub.
 */
async function startSocks5Stub(): Promise<{ port: number; records: SocksRecord[]; connections: () => number }> {
  const records: SocksRecord[] = [];
  let connections = 0;
  const server = createServer((socket) => {
    connections += 1;
    sockets.push(socket);
    socket.once('close', () => {
      const index = sockets.indexOf(socket);
      if (index >= 0) sockets.splice(index, 1);
    });
    let buffer = Buffer.alloc(0);
    let stage: 'greeting' | 'auth' | 'request' | 'tunnel' = 'greeting';
    let authUser = '';
    let authPass = '';
    socket.on('data', (chunk) => {
      if (stage === 'tunnel') {
        socket.write(chunk);
        return;
      }
      buffer = Buffer.concat([buffer, Buffer.from(chunk)]);
      for (;;) {
        if (stage === 'greeting') {
          if (buffer.length < 2) return;
          if (buffer[0] !== 5) {
            socket.destroy();
            return;
          }
          const count = buffer[1] ?? 0;
          if (buffer.length < 2 + count) return;
          const methods = Array.from(buffer.subarray(2, 2 + count));
          buffer = buffer.subarray(2 + count);
          const chosen = methods.includes(2) ? 2 : 0xff;
          socket.write(Buffer.from([5, chosen]));
          if (chosen === 0xff) {
            socket.end();
            return;
          }
          stage = 'auth';
          continue;
        }
        if (stage === 'auth') {
          if (buffer.length < 2) return;
          const version = buffer[0] ?? 0;
          const userLen = buffer[1] ?? 0;
          if (buffer.length < 3 + userLen) return;
          const user = buffer.subarray(2, 2 + userLen).toString('utf8');
          const passLen = buffer[2 + userLen] ?? 0;
          if (buffer.length < 3 + userLen + passLen) return;
          const pass = buffer.subarray(3 + userLen, 3 + userLen + passLen).toString('utf8');
          buffer = buffer.subarray(3 + userLen + passLen);
          const ok = version === 1 && user === PROXY_USER && pass === PROXY_SECRET;
          socket.write(Buffer.from([1, ok ? 0 : 1]));
          if (!ok) {
            socket.end();
            return;
          }
          authUser = user;
          authPass = pass;
          stage = 'request';
          continue;
        }
        // request
        if (buffer.length < 4) return;
        const atyp = buffer[3] ?? 0;
        let addrLen: number;
        if (atyp === 1) addrLen = 4;
        else if (atyp === 4) addrLen = 16;
        else if (atyp === 3) {
          if (buffer.length < 5) return;
          addrLen = 1 + (buffer[4] ?? 0);
        } else {
          socket.destroy();
          return;
        }
        const total = 4 + addrLen + 2;
        if (buffer.length < total) return;
        const host =
          atyp === 3
            ? buffer.subarray(5, 5 + addrLen - 1).toString('utf8')
            : atyp === 1
              ? Array.from(buffer.subarray(4, 8)).join('.')
              : 'ipv6';
        const port = buffer.readUInt16BE(4 + addrLen);
        buffer = buffer.subarray(total);
        records.push({
          host,
          port,
          username: authUser,
          password: authPass,
          tunneled: true,
        });
        socket.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]));
        stage = 'tunnel';
        if (buffer.length > 0) socket.write(buffer);
        return;
      }
    });
    socket.on('error', () => socket.destroy());
  });
  return { port: await listen(server), records, connections: () => connections };
}

function connectRelay(port: number): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = new Socket();
    sockets.push(socket);
    socket.once('error', reject);
    socket.connect(port, '127.0.0.1', () => {
      socket.removeListener('error', reject);
      resolve(socket);
    });
  });
}

/** Resolve once `done(text)` is true (or the timeout passes), without waiting for a close. */
function readUntil(
  socket: Socket,
  done: (text: string) => boolean,
  timeoutMs = 2_000,
): Promise<string> {
  return new Promise((resolve) => {
    let text = '';
    const timer = setTimeout(() => finish(), timeoutMs);
    function finish(): void {
      clearTimeout(timer);
      socket.removeListener('data', onData);
      resolve(text);
    }
    function onData(chunk: Buffer): void {
      text += chunk.toString('utf8');
      if (done(text)) finish();
    }
    socket.on('data', onData);
  });
}

function drain(socket: Socket, timeoutMs = 2_000): Promise<{ text: string; closed: boolean }> {
  return new Promise((resolve) => {
    let text = '';
    let closed = false;
    const timer = setTimeout(() => finish(), timeoutMs);
    function finish(): void {
      clearTimeout(timer);
      socket.removeListener('data', onData);
      socket.removeListener('close', onClose);
      resolve({ text, closed });
    }
    function onData(chunk: Buffer): void {
      text += chunk.toString('utf8');
    }
    function onClose(): void {
      closed = true;
      finish();
    }
    socket.on('data', onData);
    socket.on('close', onClose);
    if (socket.destroyed || socket.readableEnded) onClose();
  });
}

function rule(overrides: Partial<ProxyRuleView>): ProxyRuleView {
  return {
    id: '{{SECRET_k9d0rule1}}',
    workspaceId: 'ws-1',
    scope: 'domain',
    pattern: 'example.test',
    targetKind: 'direct',
    targetId: null,
    humanizePacing: false,
    trustCookieDomains: [],
    enabled: true,
    position: 0,
    ...overrides,
  };
}

function policy(overrides: Partial<EgressSessionPolicy>): EgressSessionPolicy {
  return {
    sessionId: 'sess-node',
    workspaceId: 'ws-1',
    routing: { defaultEgress: { kind: 'direct' }, rules: [] },
    remoteDns: false,
    ...overrides,
  };
}

describe('egress relay + selfhost dialer wiring (Issue #57 M3)', () => {
  it('routes a node policy CONNECT through the SOCKS5 protocol client to the stub and records it', async () => {
    const stub = await startSocks5Stub();
    const events: EgressRelayEvent[] = [];
    const resolvedNodeIds: string[] = [];
    const node: DialerNodeConfig = {
      protocol: 'socks5',
      host: '127.0.0.1',
      port: stub.port,
      credential: { username: PROXY_USER, password: PROXY_SECRET },
    };
    const dialer = createSelfhostEgressDialer({
      resolveNode: async (nodeId) => {
        resolvedNodeIds.push(nodeId);
        return nodeId === 'node-a' ? node : null;
      },
      defaultTimeoutMs: 2_000,
    });
    const relay = createEgressRelay({
      port: 0,
      bindAddresses: ['127.0.0.1'],
      handshakeTimeoutMs: 1_000,
      dialer,
      onEvent: (event) => events.push(event),
    });
    relays.push(relay);
    await relay.ensureListening();
    relay.registerSession({
      sessionId: 'sess-node',
      token: TOKEN,
      policy: policy({
        routing: {
          defaultEgress: { kind: 'direct' },
          rules: [rule({ pattern: 'example.test', targetKind: 'node', targetId: 'node-a' })],
        },
      }),
    });

    const client = await connectRelay(relay.listeningPort());
    const received = readUntil(client, (text) => text.includes('ping-through-node'));
    client.write(formatEgressHandshake({ token: TOKEN, host: 'example.test', port: 443 }));
    client.write('ping-through-node');

    expect(await received).toBe('ping-through-node');
    client.destroy();
    expect(resolvedNodeIds).toEqual(['node-a']);
    expect(stub.connections()).toBe(1);
    expect(stub.records).toHaveLength(1);
    expect(stub.records[0]).toMatchObject({
      host: 'example.test',
      port: 443,
      username: PROXY_USER,
      password: PROXY_SECRET,
    });
    expect(events.map((event) => event.type)).toEqual(['authorized', 'dialed']);
    expect(events[0]).toMatchObject({
      sessionId: 'sess-node',
      host: 'example.test',
      port: 443,
      selection: 'node',
      source: 'domain_rule',
    });
    expect(events[1]).toMatchObject({ selection: 'node', host: 'example.test', port: 443 });
    // The credential traveled only in the SOCKS5 handshake, never into the relay's event log.
    expect(JSON.stringify(events)).not.toContain(PROXY_SECRET);
    expect(JSON.stringify(events)).not.toContain(PROXY_USER);
  });

  it('fails closed with the fixed Chinese reason when the pool has no healthy node and never dials direct', async () => {
    const stub = await startSocks5Stub();
    const events: EgressRelayEvent[] = [];
    const directConnectCalls: string[] = [];
    const resolveCalls: string[] = [];
    const poolSnapshot: EgressPoolSnapshot = {
      id: 'pool-1',
      workspaceId: 'ws-1',
      mode: 'static_nodes',
      templateNodeId: null,
      sessionUsernameTemplate: null,
      strategy: 'rendezvous',
      stickyWindowSec: 86_400,
      onNodeFailure: 'switch_with_trust_invalidation',
      enabled: true,
      members: [{ nodeId: 'pool-node', weight: 1, position: 0 }],
    };
    const poolNodes: EgressPoolNodeRow[] = [{ id: 'pool-node', enabled: false, health: 'unknown' }];
    const pool = createEgressPoolResolver({
      workspaceId: 'ws-1',
      rootSecret: 'egress-wiring-test-root-secret',
      loadPool: async (poolId) => (poolId === 'pool-1' ? poolSnapshot : null),
      loadNodes: async () => poolNodes,
      loadLatestBinding: async () => null,
      upsertBinding: async () => {
        throw new Error('a drained pool must not write a binding');
      },
      now: () => 1_700_000_000_000,
    });
    const dialer = createSelfhostEgressDialer({
      resolveNode: async () => ({
        protocol: 'socks5',
        host: '127.0.0.1',
        port: stub.port,
        credential: { username: PROXY_USER, password: PROXY_SECRET },
      }),
      resolvePool: (params) => pool.resolvePool(params),
      reportDialOutcome: (params) => pool.reportDialOutcome(params),
      defaultTimeoutMs: 2_000,
    });
    const relay = createEgressRelay({
      port: 0,
      bindAddresses: ['127.0.0.1'],
      handshakeTimeoutMs: 1_000,
      dialer,
      resolve: async (host) => {
        resolveCalls.push(host);
        return [{ address: '93.184.216.34', family: 4 }];
      },
      connect: async (address) => {
        directConnectCalls.push(address);
        throw new Error('direct dial must not happen for a pool selection');
      },
      onEvent: (event) => events.push(event),
    });
    relays.push(relay);
    await relay.ensureListening();
    relay.registerSession({
      sessionId: 'sess-pool',
      token: TOKEN,
      policy: policy({
        sessionId: 'sess-pool',
        subjectKey: 'device.pool.example.test',
        routing: {
          defaultEgress: { kind: 'direct' },
          rules: [rule({ pattern: 'pool.example.test', targetKind: 'pool', targetId: 'pool-1' })],
        },
      }),
    });

    const client = await connectRelay(relay.listeningPort());
    const received = drain(client);
    client.write(formatEgressHandshake({ token: TOKEN, host: 'pool.example.test', port: 443 }));
    const { text, closed } = await received;

    expect(text).toBe('');
    expect(closed).toBe(true);
    expect(directConnectCalls).toEqual([]);
    expect(resolveCalls).toEqual([]);
    expect(stub.connections()).toBe(0);
    expect(events.some((event) => event.type === 'direct' || event.type === 'dialed')).toBe(false);
    expect(events[0]).toMatchObject({ type: 'authorized', selection: 'pool', source: 'domain_rule' });
    const failure = events.find((event) => event.type === 'failed');
    expect(failure).toMatchObject({
      type: 'failed',
      selection: 'pool',
      host: 'pool.example.test',
      port: 443,
      reason: POOL_NO_HEALTHY_NODE_MESSAGE,
    });
    expect(POOL_NO_HEALTHY_NODE_MESSAGE).toBe(
      '代理池内没有可用节点，已按 fail-closed 中断，不会回退本机直连',
    );
  });
});

describe('egress pool identity-change callbacks (Issue #57 M3 wiring)', () => {
  it('extracts the site domain only from device.<domain> / :site:<domain> subjects', () => {
    expect(proxyIdentitySiteDomain('device.douyin.com')).toBe('douyin.com');
    expect(proxyIdentitySiteDomain('workspace:ws-1:site:Douyin.com')).toBe('douyin.com');
    expect(proxyIdentitySiteDomain('account:acct-1')).toBeUndefined();
    expect(proxyIdentitySiteDomain('workspace:ws-1')).toBeUndefined();
    expect(proxyIdentitySiteDomain('device.')).toBeUndefined();
  });

  it('device-trust hooks only read/expire device.<domain> rows and keep workspace isolation', async () => {
    interface StoreCall {
      method: 'getProfile' | 'markStatus';
      workspaceId: string;
      ownerActorId: string;
      profileKey: string;
      status?: string;
    }
    const calls: StoreCall[] = [];
    let row:
      | {
          status: 'active' | 'pending_login' | 'expired' | 'revoked';
          expiresAt?: string;
        }
      | null = { status: 'active', expiresAt: '2099-01-01T00:00:00.000Z' };
    const profileStore: EgressDeviceTrustProfileStore = {
      async getProfile(workspaceId, ownerActorId, profileKey) {
        calls.push({ method: 'getProfile', workspaceId, ownerActorId, profileKey });
        if (row === null) return null;
        return {
          id: 'profile-1',
          workspaceId,
          ownerActorId,
          profileKey,
          displayName: 'douyin.com',
          startUrl: 'https://www.douyin.com/',
          allowedDomains: ['douyin.com'],
          status: row.status,
          stateVersion: 1,
          ...(row.expiresAt === undefined ? {} : { expiresAt: row.expiresAt }),
          updatedAt: '2026-01-01T00:00:00.000Z',
        };
      },
      async markStatus(workspaceId, ownerActorId, profileKey, status) {
        calls.push({ method: 'markStatus', workspaceId, ownerActorId, profileKey, status });
      },
    };
    const hooks = createEgressDeviceTrustHooks({
      workspaceId: 'ws-1',
      actorId: 'actor-1',
      profileStore,
      now: () => Date.parse('2026-01-01T00:00:00.000Z'),
    });

    // Non-device subjects never touch the profile store.
    expect(await hooks.hasDeviceTrust('account:acct-1')).toBe(false);
    await hooks.invalidateDeviceTrust('workspace:ws-1:site:douyin.com');
    expect(calls).toEqual([]);

    expect(await hooks.hasDeviceTrust('device.douyin.com')).toBe(true);
    expect(calls.at(-1)).toEqual({
      method: 'getProfile',
      workspaceId: 'ws-1',
      ownerActorId: 'actor-1',
      profileKey: 'device.douyin.com',
    });

    // A stale TTL or a non-active status is not trust.
    row = { status: 'active', expiresAt: '2025-12-31T23:59:59.000Z' };
    expect(await hooks.hasDeviceTrust('device.douyin.com')).toBe(false);
    row = { status: 'expired', expiresAt: '2099-01-01T00:00:00.000Z' };
    expect(await hooks.hasDeviceTrust('device.douyin.com')).toBe(false);

    await hooks.invalidateDeviceTrust('device.douyin.com');
    expect(calls.at(-1)).toEqual({
      method: 'markStatus',
      workspaceId: 'ws-1',
      ownerActorId: 'actor-1',
      profileKey: 'device.douyin.com',
      status: 'expired',
    });

    // Another workspace's hooks carry its own workspace id; rows never cross over.
    const otherCalls: StoreCall[] = [];
    const otherHooks = createEgressDeviceTrustHooks({
      workspaceId: 'ws-2',
      actorId: 'actor-2',
      profileStore: {
        getProfile: async (workspaceId, ownerActorId, profileKey) => {
          otherCalls.push({ method: 'getProfile', workspaceId, ownerActorId, profileKey });
          return null;
        },
        markStatus: async (workspaceId, ownerActorId, profileKey, status) => {
          otherCalls.push({ method: 'markStatus', workspaceId, ownerActorId, profileKey, status });
        },
      },
    });
    await otherHooks.invalidateDeviceTrust('device.douyin.com');
    expect(otherCalls).toEqual([
      {
        method: 'markStatus',
        workspaceId: 'ws-2',
        ownerActorId: 'actor-2',
        profileKey: 'device.douyin.com',
        status: 'expired',
      },
    ]);
  });

  it('an exit-node switch expires device trust, marks challenge watch aggressive and publishes a credential-free event', async () => {
    const now = 1_700_000_000_000;
    const invalidated: Array<{ workspaceId: string; ownerActorId: string; profileKey: string; status: string }> = [];
    const profileStore: EgressDeviceTrustProfileStore = {
      async getProfile(workspaceId, ownerActorId, profileKey) {
        return {
          id: 'profile-1',
          workspaceId,
          ownerActorId,
          profileKey,
          displayName: 'douyin.com',
          startUrl: 'https://www.douyin.com/',
          allowedDomains: ['douyin.com'],
          status: 'active',
          stateVersion: 1,
          expiresAt: '2099-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
        };
      },
      async markStatus(workspaceId, ownerActorId, profileKey, status) {
        invalidated.push({ workspaceId, ownerActorId, profileKey, status });
      },
    };
    const deviceTrust = createEgressDeviceTrustHooks({
      workspaceId: 'ws-1',
      actorId: 'actor-1',
      profileStore,
      now: () => now,
    });
    const published: Array<{ runId: string; event: CanvasStreamEvent }> = [];
    const watched: string[] = [];
    const liveSessions: ProxyIdentitySessionTarget[] = [
      { sessionId: 'sess-1', workspaceId: 'ws-1', runId: 'run-1', nodeId: 'node-1', attempt: 2 },
      { sessionId: 'sess-other', workspaceId: 'ws-2', runId: 'run-2', nodeId: 'node-2', attempt: 1 },
    ];
    const notifier = createProxyIdentityChangeNotifier({
      workspaceId: 'ws-1',
      publish: async (runId, event) => {
        published.push({ runId, event });
      },
      listLiveSessions: () => liveSessions,
      currentUrl: async (sessionId) =>
        sessionId === 'sess-1' ? 'https://www.douyin.com/video/1' : 'https://example.com/',
      markChallengeWatch: (sessionId) => {
        watched.push(sessionId);
      },
    });

    const poolSnapshot: EgressPoolSnapshot = {
      id: 'pool-1',
      workspaceId: 'ws-1',
      mode: 'static_nodes',
      templateNodeId: null,
      sessionUsernameTemplate: null,
      strategy: 'rendezvous',
      stickyWindowSec: 86_400,
      onNodeFailure: 'switch_with_trust_invalidation',
      enabled: true,
      members: [
        { nodeId: 'node-a', weight: 1, position: 0 },
        { nodeId: 'node-b', weight: 1, position: 1 },
      ],
    };
    const bindings: Array<{ nodeId: string; subjectKey: string; poolId: string }> = [];
    const pool = createEgressPoolResolver({
      workspaceId: 'ws-1',
      rootSecret: 'egress-wiring-test-root-secret',
      loadPool: async (poolId) => (poolId === 'pool-1' ? poolSnapshot : null),
      // The previously bound node went down; only node-b remains selectable.
      loadNodes: async () => [
        { id: 'node-a', enabled: false, health: 'unknown' },
        { id: 'node-b', enabled: true, health: 'healthy' },
      ],
      loadLatestBinding: async () => ({ nodeId: 'node-a', windowId: 19675, state: 'active' }),
      upsertBinding: async (params) => {
        bindings.push({ nodeId: params.nodeId, subjectKey: params.subjectKey, poolId: params.poolId });
      },
      hasDeviceTrust: deviceTrust.hasDeviceTrust,
      invalidateDeviceTrust: deviceTrust.invalidateDeviceTrust,
      onIdentityChanged: notifier,
      now: () => now,
    });

    const resolution = await pool.resolvePool({
      poolId: 'pool-1',
      subjectKey: 'device.douyin.com',
      now,
    });

    expect(resolution).toEqual({ nodeId: 'node-b' });
    expect(invalidated).toEqual([
      {
        workspaceId: 'ws-1',
        ownerActorId: 'actor-1',
        profileKey: 'device.douyin.com',
        status: 'expired',
      },
    ]);
    expect(watched).toEqual(['sess-1']);
    expect(bindings).toEqual([{ nodeId: 'node-b', subjectKey: 'device.douyin.com', poolId: 'pool-1' }]);

    expect(published).toHaveLength(1);
    expect(published[0]?.runId).toBe('run-1');
    const event = published[0]!.event as unknown as Record<string, unknown>;
    expect(event['kind']).toBe('proxy_identity_changed');
    expect(event['payload']).toEqual({
      sessionId: 'sess-1',
      siteDomain: 'douyin.com',
      poolId: 'pool-1',
      fromNodeId: 'node-a',
      toNodeId: 'node-b',
      subjectKey: 'device.douyin.com',
      reason: 'node_down',
    });
    const serialized = JSON.stringify(event);
    expect(serialized).not.toContain(PROXY_SECRET);
    expect(serialized).not.toContain('vaultId');
    expect(serialized).not.toContain('vault_id');
    expect(serialized).not.toContain('proxy.');
  });

  it('keeps every workspace session eligible when the session has not navigated yet (about:blank)', async () => {
    const published: string[] = [];
    const watched: string[] = [];
    const notifier = createProxyIdentityChangeNotifier({
      workspaceId: 'ws-1',
      publish: async (runId) => {
        published.push(runId);
      },
      listLiveSessions: () => [
        { sessionId: 'sess-fresh', workspaceId: 'ws-1', runId: 'run-1', nodeId: 'node-1', attempt: 1 },
        { sessionId: 'sess-other', workspaceId: 'ws-2', runId: 'run-2', nodeId: 'node-2', attempt: 1 },
      ],
      currentUrl: async () => 'about:blank',
      markChallengeWatch: (sessionId) => {
        watched.push(sessionId);
      },
    });
    const event: ProxyIdentityChangedEvent = {
      poolId: 'pool-1',
      fromNodeId: 'node-a',
      toNodeId: 'node-b',
      subjectKey: 'device.douyin.com',
      reason: 'window_rollover',
    };
    await notifier(event);
    expect(watched).toEqual(['sess-fresh']);
    expect(published).toEqual(['run-1']);
  });
});


describe('deps.ts R4 security wiring helpers', () => {
  const interfaces = {
    lo0: [{ address: '127.0.0.1', family: 'IPv4', internal: true }],
    en0: [{ address: '192.168.1.5', family: 'IPv4', internal: false }],
    docker0: [{ address: '172.17.0.1', family: 'IPv4', internal: false }],
    'br-abc123': [
      { address: '172.18.0.1', family: 'IPv4', internal: false },
      { address: 'fe80::1', family: 'IPv6', internal: false },
    ],
  } as unknown as ReturnType<typeof import('node:os').networkInterfaces>;

  it('egressRelayBindAddresses binds only loopback on macOS/Windows, never a LAN/public NIC', () => {
    expect(egressRelayBindAddresses({ platform: 'darwin', interfaces })).toEqual(['127.0.0.1']);
    expect(egressRelayBindAddresses({ platform: 'win32', interfaces })).toEqual(['127.0.0.1']);
    expect(
      egressRelayBindAddresses({ platform: 'darwin', interfaces, extra: ['192.168.50.10'] }),
    ).toEqual(['127.0.0.1', '192.168.50.10']);
  });

  it('egressRelayBindAddresses adds only Linux docker bridge addresses (docker0 / br-*)', () => {
    const bound = egressRelayBindAddresses({ platform: 'linux', interfaces });
    expect(bound).toEqual(['127.0.0.1', '172.17.0.1', '172.18.0.1']);
    expect(bound).not.toContain('10.0.0.5');
    expect(bound).not.toContain('192.168.1.5');
  });

  it('egressRelayBindAddresses refuses wildcard addresses', () => {
    for (const wildcard of ['0.0.0.0', '::', '*']) {
      expect(() =>
        egressRelayBindAddresses({ platform: 'darwin', interfaces, extra: [wildcard] }),
      ).toThrow(/通配地址/u);
    }
  });

  it('deploymentBlockedLocalPorts includes the egress relay port', () => {
    const ports = deploymentBlockedLocalPorts({ port: 4321, egressRelayPort: 4111 });
    expect(ports).toEqual(expect.arrayContaining([4321, 4111, 1080, 9222, 9223]));
  });
});

describe('routedTargetsUseRemoteDns (R4 P1-8)', () => {
  interface FakeNode {
    enabled: boolean;
    remoteDns: boolean;
  }
  function fakeStore(state: {
    nodes: Record<string, FakeNode | null>;
    pools?: Record<string, unknown>;
    failNode?: string;
  }): NonNullable<Dependencies['proxy']> {
    return {
      async getNode(_workspaceId: string, nodeId: string) {
        if (state.failNode === nodeId) throw new Error('db down');
        const node = state.nodes[nodeId];
        if (node === undefined || node === null) return null;
        return { id: nodeId, enabled: node.enabled, remoteDns: node.remoteDns };
      },
      async getPool(_workspaceId: string, poolId: string) {
        return (state.pools?.[poolId] as never) ?? null;
      },
    } as unknown as NonNullable<Dependencies['proxy']>;
  }

  it('is true only when every routed node (global default + site rules) resolves remotely', async () => {
    const store = fakeStore({
      nodes: {
        'n-remote': { enabled: true, remoteDns: true },
        'n-local': { enabled: true, remoteDns: false },
      },
    });
    // Global default direct, yet a site rule routes through a remote-DNS node (class R).
    expect(
      await routedTargetsUseRemoteDns(
        store,
        'ws-1',
        { kind: 'direct' },
        [rule({ targetKind: 'node', targetId: 'n-remote' })],
      ),
    ).toBe(true);
    // A second rule naming a local-DNS node keeps the session at the stricter class L.
    expect(
      await routedTargetsUseRemoteDns(
        store,
        'ws-1',
        { kind: 'direct' },
        [
          rule({ id: 'rule-a', targetKind: 'node', targetId: 'n-remote' }),
          rule({ id: 'rule-b', pattern: 'local.test', targetKind: 'node', targetId: 'n-local' }),
        ],
      ),
    ).toBe(false);
    // A missing or disabled routed node is never claimed to be remote-DNS.
    expect(
      await routedTargetsUseRemoteDns(store, 'ws-1', { kind: 'direct' }, []),
    ).toBe(false);
    expect(
      await routedTargetsUseRemoteDns(
        store,
        'ws-1',
        { kind: 'node', targetId: 'n-missing' },
        [],
      ),
    ).toBe(false);
  });

  it('expands pool members and dynamic-template gateways instead of judging only defaultEgress', async () => {
    const pool = (overrides: Record<string, unknown>) => ({
      id: 'pool-1',
      workspaceId: 'ws-1',
      name: 'pool',
      mode: 'static_nodes',
      strategy: 'rendezvous',
      stickyWindowSec: 86_400,
      onNodeFailure: 'switch_with_trust_invalidation',
      enabled: true,
      nodes: [
        { nodeId: 'n-remote', weight: 1, position: 0 },
        { nodeId: 'n-local', weight: 1, position: 1 },
      ],
      ...overrides,
    });
    const store = fakeStore({
      nodes: {
        'n-remote': { enabled: true, remoteDns: true },
        'n-local': { enabled: true, remoteDns: false },
        'n-disabled': { enabled: false, remoteDns: false },
      },
      pools: {
        'pool-mixed': pool({}),
        'pool-remote': pool({ nodes: [{ nodeId: 'n-remote', weight: 1, position: 0 }] }),
        'pool-disabled-member': pool({
          nodes: [
            { nodeId: 'n-remote', weight: 1, position: 0 },
            { nodeId: 'n-disabled', weight: 1, position: 1 },
          ],
        }),
        'pool-template': pool({ mode: 'dynamic_template', templateNodeId: 'n-remote', nodes: [] }),
      },
    });

    const withPool = (poolId: string) =>
      routedTargetsUseRemoteDns(
        store,
        'ws-1',
        { kind: 'direct' },
        [rule({ targetKind: 'pool', targetId: poolId })],
      );
    expect(await withPool('pool-remote')).toBe(true);
    expect(await withPool('pool-mixed')).toBe(false);
    // A disabled member is ignored: the remaining enabled member decides.
    expect(await withPool('pool-disabled-member')).toBe(true);
    expect(await withPool('pool-template')).toBe(true);
    expect(await withPool('pool-unknown')).toBe(false);
  });

  it('propagates a node lookup failure so the caller fails closed', async () => {
    const store = fakeStore({
      nodes: { 'n-remote': { enabled: true, remoteDns: true } },
      failNode: 'n-remote',
    });
    await expect(
      routedTargetsUseRemoteDns(
        store,
        'ws-1',
        { kind: 'node', targetId: 'n-remote' },
        [],
      ),
    ).rejects.toThrow(/db down/u);
  });
});


describe('resolveTargetRemoteDns per-route annotation (R6 follow-up)', () => {
  interface FakeNode {
    enabled: boolean;
    remoteDns: boolean;
  }
  function fakeStore(state: {
    nodes: Record<string, FakeNode | null>;
    pools?: Record<string, unknown>;
  }): NonNullable<Dependencies['proxy']> {
    return {
      async getNode(_workspaceId: string, nodeId: string) {
        const node = state.nodes[nodeId];
        if (node === undefined || node === null) return null;
        return { id: nodeId, enabled: node.enabled, remoteDns: node.remoteDns };
      },
      async getPool(_workspaceId: string, poolId: string) {
        return (state.pools?.[poolId] as never) ?? null;
      },
    } as unknown as NonNullable<Dependencies['proxy']>;
  }

  it('judges one rule’s route, so a mixed workspace reports the node actually dialled', async () => {
    const pool = {
      id: 'pool-1',
      workspaceId: 'ws-1',
      name: 'pool',
      mode: 'static_nodes',
      strategy: 'rendezvous',
      stickyWindowSec: 86_400,
      onNodeFailure: 'switch_with_trust_invalidation',
      enabled: true,
      nodes: [
        { nodeId: 'n-remote', weight: 1, position: 0 },
        { nodeId: 'n-local', weight: 1, position: 1 },
      ],
    };
    const store = fakeStore({
      nodes: {
        'n-remote': { enabled: true, remoteDns: true },
        'n-local': { enabled: true, remoteDns: false },
        'n-disabled': { enabled: false, remoteDns: true },
      },
      pools: { 'pool-1': pool, 'pool-mixed': { ...pool, nodes: [{ nodeId: 'n-remote' }, { nodeId: 'n-local' }] } },
    });
    expect(await resolveTargetRemoteDns(store, 'ws-1', 'node', 'n-remote')).toBe(true);
    expect(await resolveTargetRemoteDns(store, 'ws-1', 'node', 'n-local')).toBe(false);
    expect(await resolveTargetRemoteDns(store, 'ws-1', 'node', 'n-disabled')).toBe(false);
    expect(await resolveTargetRemoteDns(store, 'ws-1', 'node', 'n-missing')).toBe(false);
    expect(await resolveTargetRemoteDns(store, 'ws-1', 'direct', undefined)).toBe(false);
    expect(await resolveTargetRemoteDns(store, 'ws-1', 'pool', 'pool-1')).toBe(false);
  });
});
