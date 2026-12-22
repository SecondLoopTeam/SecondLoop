/**
 * Unit tests for `createEgressPoolResolver` (Issue #57 M3b-2): sticky window idempotence,
 * cross-window rollover, static HRW + round-robin selection, node eviction redistribution,
 * all-down fail-closed, `fail_run`, dynamic-template username substitution, binding upsert
 * parameters, health/cooldown transitions and the missing-subject fallback. No DB, no network.
 */
import { describe, expect, it } from 'vitest';
import {
  computeStickyWindowId,
  createEgressPoolResolver,
  createPoolHealthTracker,
  resolveStickySubject,
  stickyWindowExpiresAt,
  type EgressPoolNodeRow,
  type EgressPoolResolver,
  type EgressPoolSnapshot,
  type ProxyIdentityChangedEvent,
  type UpsertEgressBindingParams,
} from '../src/egress-pool.js';

const NOW = 1_700_000_000_000;
const WINDOW_SEC = 3600;
const WINDOW_MS = WINDOW_SEC * 1000;

interface StoredBinding extends UpsertEgressBindingParams {
  subjectKey: string;
  poolId: string;
  windowId: number;
}

interface HarnessOptions {
  pool?: Partial<EgressPoolSnapshot>;
  nodes?: EgressPoolNodeRow[];
  trustSubjects?: string[];
  now?: number;
  failureThreshold?: number;
  cooldownMs?: number;
  hasDeviceTrust?: (subjectKey: string) => Promise<boolean> | boolean;
}

function harness(options: HarnessOptions = {}) {
  const workspaceId = 'ws-1';
  const nodes: EgressPoolNodeRow[] = options.nodes ?? [
    { id: 'node-a', enabled: true, health: 'unknown' },
    { id: 'node-b', enabled: true, health: 'unknown' },
    { id: 'node-c', enabled: true, health: 'unknown' },
  ];
  const pool: EgressPoolSnapshot = {
    id: 'pool-1',
    workspaceId,
    mode: 'static_nodes',
    templateNodeId: null,
    sessionUsernameTemplate: null,
    strategy: 'rendezvous',
    stickyWindowSec: WINDOW_SEC,
    onNodeFailure: 'switch_with_trust_invalidation',
    enabled: true,
    members: nodes.map((node, index) => ({ nodeId: node.id, weight: 1, position: index })),
    ...options.pool,
  };
  const upserts: UpsertEgressBindingParams[] = [];
  const stored = new Map<string, StoredBinding>();
  const invalidated: string[] = [];
  const events: ProxyIdentityChangedEvent[] = [];
  const warnings: string[] = [];
  const trust = new Set(options.trustSubjects ?? []);
  const clockValue = options.now ?? NOW;
  let clock = clockValue;

  const bindingKey = (subjectKey: string, poolId: string, windowId: number): string =>
    `${subjectKey}|${poolId}|${String(windowId)}`;

  const resolver: EgressPoolResolver = createEgressPoolResolver({
    workspaceId,
    rootSecret: '{{SECRET_zqxwqsmz}}',
    loadPool: async (poolId) => (poolId === pool.id ? pool : null),
    loadNodes: async () => nodes,
    loadLatestBinding: async (params) => {
      let latest: StoredBinding | null = null;
      for (const binding of stored.values()) {
        if (
          binding.workspaceId !== params.workspaceId ||
          binding.subjectKey !== params.subjectKey ||
          binding.poolId !== params.poolId ||
          binding.windowId > params.windowId
        ) {
          continue;
        }
        if (latest === null || binding.windowId > latest.windowId) latest = binding;
      }
      return latest === null
        ? null
        : { nodeId: latest.nodeId, windowId: latest.windowId, state: latest.state };
    },
    upsertBinding: async (params) => {
      upserts.push(params);
      stored.set(bindingKey(params.subjectKey, params.poolId, params.windowId), { ...params });
    },
    hasDeviceTrust:
      options.hasDeviceTrust ??
      (async (subjectKey: string) => trust.has(subjectKey)),
    invalidateDeviceTrust: async (subjectKey: string) => {
      invalidated.push(subjectKey);
      trust.delete(subjectKey);
    },
    onIdentityChanged: (event) => {
      events.push(event);
    },
    warn: (message) => {
      warnings.push(message);
    },
    now: () => clock,
    ...(options.failureThreshold === undefined
      ? {}
      : { failureThreshold: options.failureThreshold }),
    ...(options.cooldownMs === undefined ? {} : { cooldownMs: options.cooldownMs }),
  });

  return {
    resolver,
    pool,
    nodes,
    upserts,
    stored,
    invalidated,
    events,
    warnings,
    trust,
    setClock: (value: number): void => {
      clock = value;
    },
    advance: (deltaMs: number): void => {
      clock += deltaMs;
    },
  };
}

describe('sticky window + subject pure helpers', () => {
  it('computes the window bucket and its expiry', () => {
    expect(computeStickyWindowId(NOW, WINDOW_SEC)).toBe(Math.floor(NOW / WINDOW_MS));
    expect(computeStickyWindowId(0, WINDOW_SEC)).toBe(0);
    // Non-positive window falls back to the 86400s default instead of dividing by zero.
    expect(computeStickyWindowId(NOW, 0)).toBe(Math.floor(NOW / (86_400 * 1000)));
    const windowId = computeStickyWindowId(NOW, WINDOW_SEC);
    expect(stickyWindowExpiresAt(windowId, WINDOW_SEC).getTime()).toBe((windowId + 1) * WINDOW_MS);
  });

  it('resolves subject key fallbacks and warns only when both are missing', () => {
    const warnings: string[] = [];
    expect(
      resolveStickySubject({ workspaceId: 'ws-1', subjectKey: 'device.douyin.com' }),
    ).toBe('device.douyin.com');
    expect(
      resolveStickySubject({ workspaceId: 'ws-1', domain: 'Douyin.COM' }),
    ).toBe('workspace:ws-1:site:douyin.com');
    expect(warnings).toHaveLength(0);
    expect(
      resolveStickySubject({
        workspaceId: 'ws-1',
        warn: (message) => warnings.push(message),
      }),
    ).toBe('workspace:ws-1');
    expect(warnings).toHaveLength(1);
    // A `|` subject would make core `stickyKeyMaterial` throw; it is treated as absent.
    const invalidWarnings: string[] = [];
    expect(
      resolveStickySubject({
        workspaceId: 'ws-1',
        subjectKey: 'a|b',
        domain: 'example.com',
        warn: (message) => invalidWarnings.push(message),
      }),
    ).toBe('workspace:ws-1:site:example.com');
    expect(invalidWarnings).toHaveLength(1);
  });
});

describe('createEgressPoolResolver static_nodes', () => {
  it('is idempotent within one sticky window and upserts the binding row', async () => {
    const h = harness();
    const first = await h.resolver.resolvePool({
      poolId: 'pool-1',
      subjectKey: 'device.douyin.com',
      now: NOW,
    });
    const second = await h.resolver.resolvePool({
      poolId: 'pool-1',
      subjectKey: 'device.douyin.com',
      now: NOW,
    });
    expect(first).not.toBeNull();
    expect(first?.nodeId).toBe(second?.nodeId);
    expect(first?.username).toBeUndefined();
    expect(h.upserts).toHaveLength(2);

    const windowId = computeStickyWindowId(NOW, WINDOW_SEC);
    for (const upsert of h.upserts) {
      expect(upsert).toMatchObject({
        workspaceId: 'ws-1',
        subjectKey: 'device.douyin.com',
        poolId: 'pool-1',
        nodeId: first?.nodeId,
        windowId,
        state: 'active',
      });
      expect(upsert.stickyKey).toMatch(/^[0-9a-f]{64}$/u);
      expect(upsert.expiresAt.getTime()).toBe((windowId + 1) * WINDOW_MS);
    }
    expect(h.events).toHaveLength(0);
    expect(h.invalidated).toHaveLength(0);
  });

  it('rolls the window and derives a new sticky key + binding row', async () => {
    const h = harness();
    const before = await h.resolver.resolvePool({
      poolId: 'pool-1',
      subjectKey: 'device.douyin.com',
      now: NOW,
    });
    h.advance(WINDOW_MS);
    const after = await h.resolver.resolvePool({
      poolId: 'pool-1',
      subjectKey: 'device.douyin.com',
      now: NOW + WINDOW_MS,
    });
    expect(before).not.toBeNull();
    expect(after).not.toBeNull();
    expect(h.upserts).toHaveLength(2);
    const first = h.upserts[0];
    const second = h.upserts[1];
    expect(first).toBeDefined();
    expect(second).toBeDefined();
    expect(second?.windowId).toBe((first?.windowId ?? 0) + 1);
    expect(second?.stickyKey).not.toBe(first?.stickyKey);
    expect((second?.expiresAt.getTime() ?? 0) - (first?.expiresAt.getTime() ?? 0)).toBe(WINDOW_MS);
    // Two distinct binding rows exist (one per window), both active.
    expect(h.stored.size).toBe(2);
  });

  it('redistributes after a node is disabled and invalidates device trust on switch', async () => {
    const h = harness({ trustSubjects: ['device.douyin.com'] });
    const initial = await h.resolver.resolvePool({
      poolId: 'pool-1',
      subjectKey: 'device.douyin.com',
      now: NOW,
    });
    expect(initial?.nodeId).toBeDefined();
    const firstNodeId = initial?.nodeId ?? '';
    const victim = h.nodes.find((node) => node.id === firstNodeId);
    expect(victim).toBeDefined();
    if (victim !== undefined) victim.enabled = false;

    const moved = await h.resolver.resolvePool({
      poolId: 'pool-1',
      subjectKey: 'device.douyin.com',
      now: NOW,
    });
    expect(moved).not.toBeNull();
    expect(moved?.nodeId).not.toBe(firstNodeId);
    expect(h.invalidated).toEqual(['device.douyin.com']);
    expect(h.events).toEqual([
      {
        poolId: 'pool-1',
        fromNodeId: firstNodeId,
        toNodeId: moved?.nodeId,
        subjectKey: 'device.douyin.com',
        reason: 'node_down',
      },
    ]);
    // The new binding row for this window points at the replacement node.
    const windowId = computeStickyWindowId(NOW, WINDOW_SEC);
    const current = h.stored.get(`device.douyin.com|pool-1|${String(windowId)}`);
    expect(current?.nodeId).toBe(moved?.nodeId);
  });

  it('emits node_down even without device trust but does not invalidate', async () => {
    const h = harness();
    const initial = await h.resolver.resolvePool({
      poolId: 'pool-1',
      subjectKey: 'account:main-site:douyin.com',
      now: NOW,
    });
    const firstNodeId = initial?.nodeId ?? '';
    const victim = h.nodes.find((node) => node.id === firstNodeId);
    if (victim !== undefined) victim.enabled = false;
    const moved = await h.resolver.resolvePool({
      poolId: 'pool-1',
      subjectKey: 'account:main-site:douyin.com',
      now: NOW,
    });
    expect(moved?.nodeId).not.toBe(firstNodeId);
    expect(h.invalidated).toHaveLength(0);
    expect(h.events[0]).toMatchObject({ reason: 'node_down', fromNodeId: firstNodeId });
  });

  it('conservatively invalidates device.* trust when hasDeviceTrust throws', async () => {
    const h = harness({
      hasDeviceTrust: async () => {
        throw new Error('profile store unavailable');
      },
    });
    const initial = await h.resolver.resolvePool({
      poolId: 'pool-1',
      subjectKey: 'device.douyin.com',
      now: NOW,
    });
    const firstNodeId = initial?.nodeId ?? '';
    const victim = h.nodes.find((node) => node.id === firstNodeId);
    expect(victim).toBeDefined();
    if (victim !== undefined) victim.enabled = false;

    const moved = await h.resolver.resolvePool({
      poolId: 'pool-1',
      subjectKey: 'device.douyin.com',
      now: NOW,
    });
    expect(moved).not.toBeNull();
    expect(moved?.nodeId).not.toBe(firstNodeId);
    expect(h.invalidated).toEqual(['device.douyin.com']);
    expect(h.events[0]).toMatchObject({
      poolId: 'pool-1',
      fromNodeId: firstNodeId,
      toNodeId: moved?.nodeId,
      subjectKey: 'device.douyin.com',
      reason: 'node_down',
    });
    expect(h.warnings.some((message) => message.includes('device.douyin.com'))).toBe(true);
  });

  it('removing a member from the pool redistributes like a disabled node', async () => {
    const h = harness();
    const initial = await h.resolver.resolvePool({
      poolId: 'pool-1',
      subjectKey: 'device.example.com',
      now: NOW,
    });
    const firstNodeId = initial?.nodeId ?? '';
    h.pool.members = h.pool.members.filter((member) => member.nodeId !== firstNodeId);
    const moved = await h.resolver.resolvePool({
      poolId: 'pool-1',
      subjectKey: 'device.example.com',
      now: NOW,
    });
    expect(moved?.nodeId).not.toBe(firstNodeId);
    expect(h.events[0]).toMatchObject({ reason: 'node_down', fromNodeId: firstNodeId });
  });

  it('fails closed (null) when every node is disabled', async () => {
    const h = harness();
    for (const node of h.nodes) node.enabled = false;
    await expect(
      h.resolver.resolvePool({ poolId: 'pool-1', subjectKey: 'device.douyin.com', now: NOW }),
    ).resolves.toBeNull();
    expect(h.upserts).toHaveLength(0);
  });

  it('returns null for an unknown or disabled pool', async () => {
    const h = harness();
    await expect(
      h.resolver.resolvePool({ poolId: 'missing', subjectKey: 'device.x', now: NOW }),
    ).resolves.toBeNull();
    h.pool.enabled = false;
    await expect(
      h.resolver.resolvePool({ poolId: 'pool-1', subjectKey: 'device.x', now: NOW }),
    ).resolves.toBeNull();
  });

  it('fails the run without switching under onNodeFailure=fail_run', async () => {
    const h = harness({
      pool: { onNodeFailure: 'fail_run' },
      trustSubjects: ['device.douyin.com'],
    });
    const initial = await h.resolver.resolvePool({
      poolId: 'pool-1',
      subjectKey: 'device.douyin.com',
      now: NOW,
    });
    const firstNodeId = initial?.nodeId ?? '';
    const victim = h.nodes.find((node) => node.id === firstNodeId);
    if (victim !== undefined) victim.enabled = false;
    const upsertsBefore = h.upserts.length;

    await expect(
      h.resolver.resolvePool({ poolId: 'pool-1', subjectKey: 'device.douyin.com', now: NOW }),
    ).resolves.toBeNull();
    expect(h.invalidated).toHaveLength(0);
    expect(h.events).toHaveLength(0);
    expect(h.upserts).toHaveLength(upsertsBefore);
  });

  it('tracks consecutive failures: evicts at 3, recovers after the 60s cooldown, success resets', async () => {
    const h = harness({
      nodes: [{ id: 'only-node', enabled: true, health: 'unknown' }],
    });
    const resolveNow = () =>
      h.resolver.resolvePool({ poolId: 'pool-1', subjectKey: 'device.douyin.com', now: NOW });

    h.resolver.reportDialOutcome({ nodeId: 'only-node', ok: false, now: NOW });
    h.resolver.reportDialOutcome({ nodeId: 'only-node', ok: false, now: NOW });
    expect((await resolveNow())?.nodeId).toBe('only-node');
    h.resolver.reportDialOutcome({ nodeId: 'only-node', ok: true, now: NOW });
    h.resolver.reportDialOutcome({ nodeId: 'only-node', ok: false, now: NOW });
    h.resolver.reportDialOutcome({ nodeId: 'only-node', ok: false, now: NOW });
    expect((await resolveNow())?.nodeId).toBe('only-node');
    h.resolver.reportDialOutcome({ nodeId: 'only-node', ok: false, now: NOW });
    await expect(resolveNow()).resolves.toBeNull();

    // Still in cooldown 59s later.
    h.setClock(NOW + 59_000);
    await expect(
      h.resolver.resolvePool({ poolId: 'pool-1', subjectKey: 'device.douyin.com', now: NOW + 59_000 }),
    ).resolves.toBeNull();

    // Cooldown elapsed: recovers to unknown and may be selected again.
    h.setClock(NOW + 60_000);
    expect(
      (await h.resolver.resolvePool({
        poolId: 'pool-1',
        subjectKey: 'device.douyin.com',
        now: NOW + 60_000,
      }))?.nodeId,
    ).toBe('only-node');
  });

  it('seeds an unhealthy DB node into cooldown and recovers it after 60s', async () => {
    const h = harness({
      nodes: [{ id: 'only-node', enabled: true, health: 'unhealthy' }],
    });
    await expect(
      h.resolver.resolvePool({ poolId: 'pool-1', subjectKey: 'device.x', now: NOW }),
    ).resolves.toBeNull();
    expect(
      (await h.resolver.resolvePool({
        poolId: 'pool-1',
        subjectKey: 'device.x',
        now: NOW + 60_000,
      }))?.nodeId,
    ).toBe('only-node');
  });

  it('round_robin picks by position order and window bucket', async () => {
    const h = harness({
      pool: { strategy: 'round_robin' },
      nodes: [
        { id: 'n-3', enabled: true, health: 'unknown' },
        { id: 'n-1', enabled: true, health: 'unknown' },
        { id: 'n-2', enabled: true, health: 'unknown' },
      ],
    });
    // Position order is n-3 (0), n-1 (1), n-2 (2), independent of declaration order.
    const ordered = ['n-3', 'n-1', 'n-2'];
    const windowId = computeStickyWindowId(NOW, WINDOW_SEC);
    const first = await h.resolver.resolvePool({
      poolId: 'pool-1',
      subjectKey: 'device.rr',
      now: NOW,
    });
    expect(first?.nodeId).toBe(ordered[windowId % ordered.length]);
    const second = await h.resolver.resolvePool({
      poolId: 'pool-1',
      subjectKey: 'device.rr',
      now: NOW + WINDOW_MS,
    });
    expect(second?.nodeId).toBe(ordered[(windowId + 1) % ordered.length]);
  });

  it('falls back to workspace:<id> with a warning when subjectKey is missing', async () => {
    const h = harness();
    await h.resolver.resolvePool({ poolId: 'pool-1', now: NOW });
    expect(h.upserts[0]?.subjectKey).toBe('workspace:ws-1');
    expect(h.warnings.some((message) => message.includes('workspace:ws-1'))).toBe(true);

    const h2 = harness();
    await h2.resolver.resolvePool({ poolId: 'pool-1', domain: 'douyin.com', now: NOW });
    expect(h2.upserts[0]?.subjectKey).toBe('workspace:ws-1:site:douyin.com');
    expect(h2.warnings).toHaveLength(0);
  });

  it('rethrows setup without any loader or db', () => {
    expect(() =>
      createEgressPoolResolver({ workspaceId: 'ws-1', rootSecret: 'secret' }),
    ).toThrow();
  });
});

describe('createEgressPoolResolver dynamic_template', () => {
  it('substitutes {session} from the sticky key and keeps the node credential untouched', async () => {
    const h = harness({
      pool: {
        mode: 'dynamic_template',
        templateNodeId: 'gw-1',
        sessionUsernameTemplate: 'user-session-{session}',
        members: [],
      },
      nodes: [{ id: 'gw-1', enabled: true, health: 'unknown' }],
    });
    const first = await h.resolver.resolvePool({
      poolId: 'pool-1',
      subjectKey: 'device.douyin.com',
      now: NOW,
    });
    const second = await h.resolver.resolvePool({
      poolId: 'pool-1',
      subjectKey: 'device.douyin.com',
      now: NOW,
    });
    expect(first?.nodeId).toBe('gw-1');
    expect(first?.username).toMatch(/^user-session-[0-9a-f]{16}$/u);
    expect(second?.username).toBe(first?.username);
    // No password override: the gateway node credential stays authoritative.
    expect(first?.password).toBeUndefined();
    expect(h.upserts[0]).toMatchObject({
      nodeId: 'gw-1',
      subjectKey: 'device.douyin.com',
      poolId: 'pool-1',
      windowId: computeStickyWindowId(NOW, WINDOW_SEC),
      state: 'active',
    });

    const nextWindow = await h.resolver.resolvePool({
      poolId: 'pool-1',
      subjectKey: 'device.douyin.com',
      now: NOW + WINDOW_MS,
    });
    expect(nextWindow?.username).not.toBe(first?.username);
    expect(nextWindow?.username).toMatch(/^user-session-[0-9a-f]{16}$/u);
  });

  it('omits the username when no template is configured and fails closed when the gateway is down', async () => {
    const h = harness({
      pool: { mode: 'dynamic_template', templateNodeId: 'gw-1', members: [] },
      nodes: [{ id: 'gw-1', enabled: true, health: 'unknown' }],
    });
    const resolved = await h.resolver.resolvePool({
      poolId: 'pool-1',
      subjectKey: 'device.douyin.com',
      now: NOW,
    });
    expect(resolved).toEqual({ nodeId: 'gw-1' });

    h.nodes[0]!.enabled = false;
    await expect(
      h.resolver.resolvePool({
        poolId: 'pool-1',
        subjectKey: 'device.douyin.com',
        now: NOW,
      }),
    ).resolves.toBeNull();
  });

  it('returns null when the template node id is missing', async () => {
    const h = harness({
      pool: { mode: 'dynamic_template', templateNodeId: null, members: [] },
      nodes: [{ id: 'gw-1', enabled: true, health: 'unknown' }],
    });
    await expect(
      h.resolver.resolvePool({ poolId: 'pool-1', subjectKey: 'device.x', now: NOW }),
    ).resolves.toBeNull();
  });
});

describe('createPoolHealthTracker', () => {
  it('evicts after threshold failures, recovers after cooldown and resets on success', () => {
    const tracker = createPoolHealthTracker({ failureThreshold: 3, cooldownMs: 1000 });
    const node: EgressPoolNodeRow = { id: 'n1', enabled: true, health: 'unknown' };
    expect(tracker.isSelectable(node, 0)).toBe(true);
    tracker.recordOutcome('n1', false, 0);
    tracker.recordOutcome('n1', false, 0);
    expect(tracker.stateOf('n1', 0)).toEqual({ state: 'unknown', failures: 2, cooldownUntil: null });
    tracker.recordOutcome('n1', false, 0);
    expect(tracker.stateOf('n1', 0)).toEqual({ state: 'down', failures: 3, cooldownUntil: 1000 });
    expect(tracker.isSelectable(node, 999)).toBe(false);
    // Cooldown elapsed → back to unknown and selectable; a fresh failure counts from 1.
    expect(tracker.isSelectable(node, 1000)).toBe(true);
    expect(tracker.stateOf('n1', 1000)).toEqual({ state: 'unknown', failures: 0, cooldownUntil: null });
    tracker.recordOutcome('n1', false, 1000);
    expect(tracker.stateOf('n1', 1000).failures).toBe(1);
    tracker.recordOutcome('n1', true, 1000);
    expect(tracker.stateOf('n1', 1000)).toEqual({ state: 'healthy', failures: 0, cooldownUntil: null });
  });
});
