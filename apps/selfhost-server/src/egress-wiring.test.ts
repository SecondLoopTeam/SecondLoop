import { describe, expect, it } from 'vitest';
import {
  createEgressPoolResolver,
  type EgressPoolNodeRow,
  type EgressPoolSnapshot,
  type ProxyIdentityChangedEvent,
} from '@secondloop/adapters-selfhost';
import type { CanvasStreamEvent, ProxyRuleView } from '@secondloop/core';
import {
  createEgressDeviceTrustHooks,
  createProxyIdentityChangeNotifier,
  deploymentBlockedLocalPorts,
  proxyIdentitySiteDomain,
  type Dependencies,
  type EgressDeviceTrustProfileStore,
  type ProxyIdentitySessionTarget,
} from './deps.js';
import { resolveTargetRemoteDns, routedTargetsUseRemoteDns } from './executors.js';

const PROXY_SECRET = 'proxy-secret-value';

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
  it('deploymentBlockedLocalPorts includes configured and env ports', () => {
    const ports = deploymentBlockedLocalPorts({ port: 4321, databaseUrl: 'postgres://u:p@db.example:6543/x' });
    expect(ports).toEqual(expect.arrayContaining([3000, 3099, 5174, 5432, 9222, 9223, 4321, 6543]));
    expect(ports).not.toContain(8288);
    expect(ports).not.toContain(55432);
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
