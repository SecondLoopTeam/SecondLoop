/**
 * Proxy-pool egress resolution: static HRW / round-robin, dynamic sticky gateway templates,
 * in-process node health + 60s cooldown, sticky binding persistence and the trust-invalidation
 * downgrade semantics (Issue #57 M3b-2, Technical Spec §2).
 *
 * Four invariants shape this module:
 *
 * 1. **Sticky derivation is the shared M4a derivation.** `stickyKey` comes from
 *    `createProxySticky` (HMAC of `deriveSecret(root, 'proxy-sticky')` over core
 *    `stickyKeyMaterial(...)`), so the pool resolver, a future cloud adapter and the binding row
 *    all agree on one opaque value. The sticky key is never logged or surfaced to a UI.
 * 2. **No silent exit-IP swap.** When the previously bound node is gone (disabled, evicted,
 *    `health = 'unhealthy'`, or cooled down after consecutive failures) the pool either fails the
 *    run (`onNodeFailure: 'fail_run'`) or picks a healthy node and invalidates the site's device
 *    trust (`switch_with_trust_invalidation`). An empty healthy set returns `null` so the dialer
 *    fails closed with a fixed Chinese reason — never a direct dial.
 * 3. **Health is process-local.** A node is marked down after 3 consecutive dial failures and
 *    cools down for 60s, then recovers to `unknown` and is retried. A single success resets the
 *    counter. Health is intentionally NOT written to `proxy_nodes` here: 1B has no background
 *    poller, and `proxy_test_results` / `proxy_nodes.health` are owned by the M4a probe path.
 * 4. **Pure / injectable seam.** All DB access goes through narrow optional loaders so the unit
 *    test can drive the whole state machine without Postgres; the `db` shortcut wires the same
 *    shapes to drizzle for production.
 */
import { randomUUID } from 'node:crypto';
import { and, asc, desc, eq, lte } from 'drizzle-orm';
import type {
  ProxyHealth,
  ProxyOnNodeFailure,
  ProxyPoolMode,
  ProxyPoolStrategy,
} from '@secondloop/core';
import type { RepositoryDb } from '@secondloop/db';
import { proxyBindings, proxyNodes, proxyPoolNodes, proxyPools } from '@secondloop/db/schema';
import { createProxySticky } from './proxy-sticky.js';

/** Default sticky window when a pool row carries a non-positive value (Spec §2: one day). */
export const DEFAULT_STICKY_WINDOW_SEC = 86_400;

/** Consecutive dial failures before a node is evicted from selection. */
export const DEFAULT_FAILURE_THRESHOLD = 3;

/** How long a node stays evicted before it recovers to `unknown` and may be retried. */
export const DEFAULT_COOLDOWN_MS = 60_000;

/** One pool member row as stored (position decides deterministic ordering). */
export interface EgressPoolMemberRow {
  nodeId: string;
  weight: number;
  position: number;
}

/** A pool plus its static members, as the resolver needs it. */
export interface EgressPoolSnapshot {
  id: string;
  workspaceId: string;
  mode: ProxyPoolMode;
  templateNodeId: string | null;
  sessionUsernameTemplate: string | null;
  strategy: ProxyPoolStrategy;
  stickyWindowSec: number;
  onNodeFailure: ProxyOnNodeFailure;
  enabled: boolean;
  members: EgressPoolMemberRow[];
}

/** The node fields selection needs (`proxy_nodes` columns only, never a credential). */
export interface EgressPoolNodeRow {
  id: string;
  enabled: boolean;
  health: ProxyHealth;
}

/** The most recent binding for one (workspace, subject, pool) scope. */
export interface EgressBindingRow {
  nodeId: string | null;
  windowId: number;
  state: 'active' | 'stale';
}

/** The exact `proxy_bindings` upsert payload (window row is created/updated as `active`). */
export interface UpsertEgressBindingParams {
  workspaceId: string;
  subjectKey: string;
  poolId: string;
  nodeId: string;
  stickyKey: string;
  windowId: number;
  state: 'active';
  expiresAt: Date;
}

/** Why the exit node for a sticky subject changed. */
export type ProxyIdentityChangeReason = 'node_down' | 'window_rollover';

/**
 * Emitted when a sticky subject switched nodes. The M3a/M5 wiring turns this into the
 * `proxy_identity_changed` run event and flips the session's `challengeWatch` to `aggressive`.
 *
 * Deliberately carries no credential and no sticky key.
 */
export interface ProxyIdentityChangedEvent {
  poolId: string;
  fromNodeId: string;
  toNodeId: string;
  subjectKey: string;
  reason: ProxyIdentityChangeReason;
}

/**
 * What the dialer's `resolvePool` seam needs. `username` is the dynamic-template override (never
 * a password); `password` is accepted for forward compatibility with a gateway template that needs
 * its own secret, but this resolver never fills it so the node credential stays authoritative.
 */
export interface EgressPoolResolution {
  nodeId: string;
  username?: string;
  password?: string;
}

export interface EgressPoolResolverDeps {
  /** Single workspace this control plane serves (matches the other selfhost stores). */
  workspaceId: string;
  /** Deployment root secret; the `proxy-sticky` HMAC subkey is derived from it. */
  rootSecret: string;
  /**
   * Production DB shortcut. When provided, any omitted loader falls back to a drizzle query over
   * `proxy_pools` / `proxy_pool_nodes` / `proxy_nodes` / `proxy_bindings` scoped to the workspace.
   */
  db?: RepositoryDb;
  loadPool?: (poolId: string) => Promise<EgressPoolSnapshot | null>;
  loadNodes?: () => Promise<EgressPoolNodeRow[]>;
  /** Latest binding for (workspace, subject, pool) whose window is <= the current window. */
  loadLatestBinding?: (params: {
    workspaceId: string;
    subjectKey: string;
    poolId: string;
    windowId: number;
  }) => Promise<EgressBindingRow | null>;
  upsertBinding?: (params: UpsertEgressBindingParams) => Promise<void>;
  /** True when a `device.<domain>` trust profile exists for this sticky subject. */
  hasDeviceTrust?: (subjectKey: string) => Promise<boolean> | boolean;
  /** Marks the subject's `device.<domain>` trust row stale (wired to `browser_profiles`). */
  invalidateDeviceTrust?: (subjectKey: string) => Promise<void> | void;
  /** Identity-change notification (wired to the run event + aggressive challenge watch). */
  onIdentityChanged?: (event: ProxyIdentityChangedEvent) => void | Promise<void>;
  /** Test-controllable clock (ms). */
  now?: () => number;
  /** Warn sink for the missing-subject fallback; defaults to `console.warn`. */
  warn?: (message: string) => void;
  /** Consecutive failures before eviction (default 3). */
  failureThreshold?: number;
  /** Cooldown after eviction in ms (default 60_000). */
  cooldownMs?: number;
}

export interface EgressPoolResolver {
  resolvePool(params: {
    poolId: string;
    subjectKey?: string;
    /**
     * Registrable site domain, used only when `subjectKey` is absent so the fallback subject can
     * be `workspace:<id>:site:<domain>` (Spec §2). Callers that already pass `subjectKey` need
     * not supply it.
     */
    domain?: string;
    now?: number;
  }): Promise<EgressPoolResolution | null>;
  /** Record one dial outcome for pool health accounting (in-memory only). */
  reportDialOutcome(params: { nodeId: string; ok: boolean; now?: number }): void;
}

// ---------------------------------------------------------------------------
// Pure helpers: window bucket, subject fallback, health state machine.
// ---------------------------------------------------------------------------

function normalizedWindowSec(stickyWindowSec: number): number {
  if (!Number.isFinite(stickyWindowSec) || stickyWindowSec <= 0) return DEFAULT_STICKY_WINDOW_SEC;
  return Math.max(1, Math.floor(stickyWindowSec));
}

/** `windowId = floor(now / (stickyWindowSec * 1000))` (Spec §2). */
export function computeStickyWindowId(now: number, stickyWindowSec: number): number {
  const windowMs = normalizedWindowSec(stickyWindowSec) * 1000;
  return Math.floor(now / windowMs);
}

/** The instant the given sticky window ends (`(windowId + 1) * windowMs`). */
export function stickyWindowExpiresAt(windowId: number, stickyWindowSec: number): Date {
  const windowMs = normalizedWindowSec(stickyWindowSec) * 1000;
  return new Date((windowId + 1) * windowMs);
}

// `stickyKeyMaterial` rejects `|` and control characters; fallback parts are cleaned first so
// a hostile workspace id / domain cannot make the resolver throw mid-dial.
const UNSAFE_STICKY_CHAR = /[\u0000-\u001f\u007f|]/gu;

function sanitizeStickyPart(value: string): string {
  return value.replace(UNSAFE_STICKY_CHAR, '_').trim();
}

export interface ResolveStickySubjectParams {
  workspaceId: string;
  subjectKey?: string;
  domain?: string;
  warn?: (message: string) => void;
}

/**
 * Resolve the sticky subject key.
 *
 * Priority (Spec §2):
 *   1. the caller's `subjectKey` (device-trust key such as `device.douyin.com`, or account key);
 *   2. `workspace:<id>:site:<domain>` when `subjectKey` is absent but the site domain is known;
 *   3. `workspace:<id>` with a warning when neither is available.
 *
 * A `subjectKey` that `stickyKeyMaterial` would reject (empty, `|`, control chars) is treated as
 * absent with a warning rather than throwing mid-dial.
 */
export function resolveStickySubject(params: ResolveStickySubjectParams): string {
  const warn = params.warn ?? (() => undefined);
  const workspaceId = sanitizeStickyPart(params.workspaceId) || 'workspace';
  const rawSubject = params.subjectKey?.trim() ?? '';
  if (rawSubject !== '') {
    const cleaned = sanitizeStickyPart(rawSubject);
    if (cleaned === rawSubject) return rawSubject;
    warn('[egress-pool] subjectKey 含非法字符，已按站点域名/工作区回退');
  }
  const rawDomain = params.domain?.trim().toLowerCase() ?? '';
  if (rawDomain !== '') {
    const cleanedDomain = sanitizeStickyPart(rawDomain);
    if (cleanedDomain !== '') return `workspace:${workspaceId}:site:${cleanedDomain}`;
  }
  warn(
    `[egress-pool] 缺少 subjectKey 与站点域名，粘性主体回退为 workspace:${workspaceId}`,
  );
  return `workspace:${workspaceId}`;
}

export interface PoolHealthSnapshot {
  state: 'unknown' | 'healthy' | 'down';
  failures: number;
  cooldownUntil: number | null;
}

export interface PoolHealthTracker {
  /**
   * Whether a node may be selected at `now`. The first observation seeds from the DB `health`
   * column: `unhealthy` starts a cooldown, then recovers to `unknown` and may be retried.
   */
  isSelectable(node: EgressPoolNodeRow, now: number): boolean;
  /** Record one dial outcome; returns the resulting entry. */
  recordOutcome(nodeId: string, ok: boolean, now: number): PoolHealthSnapshot;
  /** Read-only view of the effective in-process health at `now`. */
  stateOf(nodeId: string, now: number): PoolHealthSnapshot;
}

interface HealthEntry {
  failures: number;
  downUntil: number | null;
  /** True once the DB `health` column has been folded into this entry. */
  dbSeeded: boolean;
  lastOutcome?: boolean;
}

export function createPoolHealthTracker(
  options: { failureThreshold?: number; cooldownMs?: number } = {},
): PoolHealthTracker {
  const threshold = Math.max(1, Math.floor(options.failureThreshold ?? DEFAULT_FAILURE_THRESHOLD));
  const cooldownMs = Math.max(0, Math.floor(options.cooldownMs ?? DEFAULT_COOLDOWN_MS));
  const entries = new Map<string, HealthEntry>();

  const recoverIfExpired = (nodeId: string, now: number): void => {
    const entry = entries.get(nodeId);
    if (entry === undefined || entry.downUntil === null) return;
    if (now >= entry.downUntil) {
      // Cooldown elapsed: back to `unknown`, retry permitted. Keep `dbSeeded` so an old
      // `health = 'unhealthy'` column does not immediately re-evict the recovered node.
      entries.set(nodeId, { failures: 0, downUntil: null, dbSeeded: entry.dbSeeded });
    }
  };

  const toSnapshot = (entry: HealthEntry | undefined): PoolHealthSnapshot => {
    if (entry === undefined) return { state: 'unknown', failures: 0, cooldownUntil: null };
    if (entry.downUntil !== null) {
      return { state: 'down', failures: entry.failures, cooldownUntil: entry.downUntil };
    }
    return {
      state: entry.lastOutcome === true ? 'healthy' : 'unknown',
      failures: entry.failures,
      cooldownUntil: null,
    };
  };

  return {
    isSelectable(node: EgressPoolNodeRow, now: number): boolean {
      if (!node.enabled) return false;
      recoverIfExpired(node.id, now);
      let entry = entries.get(node.id);
      if (entry === undefined) {
        if (node.health === 'unhealthy') {
          entry = { failures: threshold, downUntil: now + cooldownMs, dbSeeded: true };
          entries.set(node.id, entry);
          return false;
        }
        entry = { failures: 0, downUntil: null, dbSeeded: true };
        entries.set(node.id, entry);
        return true;
      }
      if (entry.downUntil !== null) return now >= entry.downUntil;
      return true;
    },

    recordOutcome(nodeId: string, ok: boolean, now: number): PoolHealthSnapshot {
      const current = entries.get(nodeId);
      const dbSeeded = current?.dbSeeded ?? false;
      if (ok) {
        const next: HealthEntry = { failures: 0, downUntil: null, dbSeeded, lastOutcome: true };
        entries.set(nodeId, next);
        return toSnapshot(next);
      }
      const failures = (current?.failures ?? 0) + 1;
      const next: HealthEntry = {
        failures,
        downUntil: failures >= threshold ? now + cooldownMs : null,
        dbSeeded,
        lastOutcome: false,
      };
      entries.set(nodeId, next);
      return toSnapshot(next);
    },

    stateOf(nodeId: string, now: number): PoolHealthSnapshot {
      recoverIfExpired(nodeId, now);
      return toSnapshot(entries.get(nodeId));
    },
  };
}

// ---------------------------------------------------------------------------
// Default drizzle loaders (only used when `db` is injected and a loader is omitted).
// ---------------------------------------------------------------------------

interface LoaderSet {
  loadPool: (poolId: string) => Promise<EgressPoolSnapshot | null>;
  loadNodes: () => Promise<EgressPoolNodeRow[]>;
  loadLatestBinding: NonNullable<EgressPoolResolverDeps['loadLatestBinding']>;
  upsertBinding: NonNullable<EgressPoolResolverDeps['upsertBinding']>;
}

function drizzleLoaders(db: RepositoryDb, workspaceId: string): LoaderSet {
  return {
    async loadPool(poolId: string): Promise<EgressPoolSnapshot | null> {
      const poolRows = await db
        .select()
        .from(proxyPools)
        .where(and(eq(proxyPools.workspaceId, workspaceId), eq(proxyPools.id, poolId)))
        .limit(1);
      const row = poolRows[0];
      if (row === undefined) return null;
      const memberRows = await db
        .select({
          nodeId: proxyPoolNodes.nodeId,
          weight: proxyPoolNodes.weight,
          position: proxyPoolNodes.position,
        })
        .from(proxyPoolNodes)
        .where(
          and(
            eq(proxyPoolNodes.workspaceId, workspaceId),
            eq(proxyPoolNodes.poolId, poolId),
          ),
        )
        .orderBy(asc(proxyPoolNodes.position), asc(proxyPoolNodes.nodeId));
      return {
        id: row.id,
        workspaceId: row.workspaceId,
        mode: row.mode,
        templateNodeId: row.templateNodeId,
        sessionUsernameTemplate: row.sessionUsernameTemplate,
        strategy: row.strategy,
        stickyWindowSec: row.stickyWindowSec,
        onNodeFailure: row.onNodeFailure,
        enabled: row.enabled,
        members: memberRows,
      };
    },

    async loadNodes(): Promise<EgressPoolNodeRow[]> {
      const rows = await db
        .select({
          id: proxyNodes.id,
          enabled: proxyNodes.enabled,
          health: proxyNodes.health,
        })
        .from(proxyNodes)
        .where(eq(proxyNodes.workspaceId, workspaceId));
      return rows.map((row) => ({ id: row.id, enabled: row.enabled, health: row.health }));
    },

    async loadLatestBinding(params): Promise<EgressBindingRow | null> {
      const rows = await db
        .select({
          nodeId: proxyBindings.nodeId,
          windowId: proxyBindings.windowId,
          state: proxyBindings.state,
        })
        .from(proxyBindings)
        .where(
          and(
            eq(proxyBindings.workspaceId, params.workspaceId),
            eq(proxyBindings.subjectKey, params.subjectKey),
            eq(proxyBindings.poolId, params.poolId),
            lte(proxyBindings.windowId, params.windowId),
          ),
        )
        .orderBy(desc(proxyBindings.windowId))
        .limit(1);
      const row = rows[0];
      if (row === undefined) return null;
      return { nodeId: row.nodeId, windowId: row.windowId, state: row.state };
    },

    async upsertBinding(params): Promise<void> {
      const now = new Date();
      await db
        .insert(proxyBindings)
        .values({
          id: randomUUID(),
          workspaceId: params.workspaceId,
          subjectKey: params.subjectKey,
          poolId: params.poolId,
          nodeId: params.nodeId,
          stickyKey: params.stickyKey,
          windowId: params.windowId,
          state: params.state,
          expiresAt: params.expiresAt,
          createdAt: now,
          updatedAt: now,
        })
        .onConflictDoUpdate({
          target: [
            proxyBindings.workspaceId,
            proxyBindings.subjectKey,
            proxyBindings.poolId,
            proxyBindings.windowId,
          ],
          set: {
            nodeId: params.nodeId,
            stickyKey: params.stickyKey,
            state: params.state,
            expiresAt: params.expiresAt,
            updatedAt: now,
          },
        });
    },
  };
}

// ---------------------------------------------------------------------------
// Factory.
// ---------------------------------------------------------------------------

export function createEgressPoolResolver(
  deps: EgressPoolResolverDeps,
): EgressPoolResolver {
  const workspaceId = deps.workspaceId;
  if (workspaceId === '') throw new Error('createEgressPoolResolver: workspaceId 不能为空');
  const fallback = deps.db === undefined ? null : drizzleLoaders(deps.db, workspaceId);
  const loadPool = deps.loadPool ?? fallback?.loadPool;
  const loadNodes = deps.loadNodes ?? fallback?.loadNodes;
  const loadLatestBinding = deps.loadLatestBinding ?? fallback?.loadLatestBinding;
  const persistBinding = deps.upsertBinding ?? fallback?.upsertBinding;
  if (
    loadPool === undefined ||
    loadNodes === undefined ||
    loadLatestBinding === undefined ||
    persistBinding === undefined
  ) {
    throw new Error(
      'createEgressPoolResolver: 必须注入 db 或 loadPool/loadNodes/loadLatestBinding/upsertBinding',
    );
  }
  const loadPoolFn = loadPool;
  const loadNodesFn = loadNodes;
  const loadLatestBindingFn = loadLatestBinding;
  const persistBindingFn = persistBinding;
  const sticky = createProxySticky({ rootSecret: deps.rootSecret });
  const health = createPoolHealthTracker({
    ...(deps.failureThreshold === undefined ? {} : { failureThreshold: deps.failureThreshold }),
    ...(deps.cooldownMs === undefined ? {} : { cooldownMs: deps.cooldownMs }),
  });
  const clock = deps.now ?? Date.now;
  const warn = deps.warn ?? ((message: string) => console.warn(message));

  async function hasDeviceTrust(subjectKey: string): Promise<boolean> {
    if (deps.hasDeviceTrust === undefined) return false;
    try {
      return await deps.hasDeviceTrust(subjectKey);
    } catch {
      // A trust lookup failure must not turn a healthy pool into a direct dial, but for a
      // `device.*` subject it must not silently let old device trust ride along on a new exit
      // IP either: treat unknown trust as present so the caller conservatively invalidates it.
      if (subjectKey.startsWith('device.')) {
        warn(`[egress-pool] 读取设备信任状态失败，已按保守策略失效 ${subjectKey}`);
        return true;
      }
      return false;
    }
  }

  async function notifyIdentityChanged(event: ProxyIdentityChangedEvent): Promise<void> {
    try {
      await deps.onIdentityChanged?.(event);
    } catch {
      // Observability/event delivery must never break a dial that already selected a healthy node.
    }
  }

  async function upsertBinding(params: UpsertEgressBindingParams): Promise<void> {
    try {
      await persistBindingFn(params);
    } catch (error) {
      // Binding rows are an audit / stickiness record; a DB hiccup must not leak a direct exit.
      const reason = error instanceof Error ? error.name : 'unknown';
      warn(`[egress-pool] 写入 proxy_bindings 失败（${reason}），本次选路结果不受影响`);
    }
  }

  return {
    async resolvePool(params): Promise<EgressPoolResolution | null> {
      const now = params.now ?? clock();
      const pool = await loadPoolFn(params.poolId);
      if (pool === null || !pool.enabled) return null;

      const windowSec = normalizedWindowSec(pool.stickyWindowSec);
      const windowId = computeStickyWindowId(now, windowSec);
      const expiresAt = stickyWindowExpiresAt(windowId, windowSec);
      const subjectKey = resolveStickySubject({
        workspaceId,
        ...(params.subjectKey === undefined ? {} : { subjectKey: params.subjectKey }),
        ...(params.domain === undefined ? {} : { domain: params.domain }),
        warn,
      });
      const stickyKey = await sticky.stickyKey({
        workspaceId,
        subjectKey,
        poolId: pool.id,
        windowId,
      });
      const nodes = await loadNodesFn();
      const nodeById = new Map(nodes.map((node) => [node.id, node] as const));
      const previous = await loadLatestBindingFn({
        workspaceId,
        subjectKey,
        poolId: pool.id,
        windowId,
      });

      const writeBinding = async (nodeId: string): Promise<void> => {
        await upsertBinding({
          workspaceId,
          subjectKey,
          poolId: pool.id,
          nodeId,
          stickyKey,
          windowId,
          state: 'active',
          expiresAt,
        });
      };

      if (pool.mode === 'dynamic_template') {
        const templateNodeId = pool.templateNodeId;
        if (templateNodeId === null || templateNodeId === '') return null;
        const nodeRow = nodeById.get(templateNodeId);
        if (nodeRow === undefined) return null;
        if (!health.isSelectable(nodeRow, now)) {
          // A dynamic template pool has exactly one gateway; if it is down there is no healthy
          // alternate, so fail closed (dialer raises the fixed Chinese fail-closed reason).
          return null;
        }
        const previousNodeId = previous?.nodeId ?? null;
        if (previousNodeId !== null && previousNodeId !== templateNodeId) {
          if (await hasDeviceTrust(subjectKey)) {
            await deps.invalidateDeviceTrust?.(subjectKey);
            await notifyIdentityChanged({
              poolId: pool.id,
              fromNodeId: previousNodeId,
              toNodeId: templateNodeId,
              subjectKey,
              reason: 'node_down',
            });
          }
        }
        await writeBinding(templateNodeId);
        const template = pool.sessionUsernameTemplate;
        const username =
          template === null || template === ''
            ? undefined
            : sticky.formatUsername(template, sticky.sessionValue(stickyKey));
        return {
          nodeId: templateNodeId,
          ...(username === undefined ? {} : { username }),
        };
      }

      // ---- static_nodes --------------------------------------------------
      const members = [...pool.members].sort(
        (a, b) => a.position - b.position || a.nodeId.localeCompare(b.nodeId),
      );
      const memberIds = new Set(members.map((member) => member.nodeId));
      const selectable: string[] = [];
      for (const member of members) {
        const row = nodeById.get(member.nodeId);
        if (row === undefined) continue;
        if (health.isSelectable(row, now)) selectable.push(row.id);
      }
      if (selectable.length === 0) return null;

      const picked =
        pool.strategy === 'round_robin'
          ? (selectable[windowId % selectable.length] ?? null)
          : sticky.pickNode(selectable, stickyKey);
      if (picked === null) return null;

      const previousNodeId = previous?.nodeId ?? null;
      if (previousNodeId !== null && previousNodeId !== picked) {
        const previousRow = nodeById.get(previousNodeId);
        const previousUnavailable =
          previousRow === undefined ||
          !previousRow.enabled ||
          !memberIds.has(previousNodeId) ||
          !health.isSelectable(previousRow, now);
        if (previousUnavailable) {
          if (pool.onNodeFailure === 'fail_run') {
            // Fail the run instead of silently changing the exit IP (Spec §2).
            return null;
          }
          if (await hasDeviceTrust(subjectKey)) {
            await deps.invalidateDeviceTrust?.(subjectKey);
          }
          // The exit IP changed because the bound node was evicted; the event is emitted even
          // without an existing device-trust row so the session can switch to aggressive
          // challenge watch and the UI can surface the switch.
          await notifyIdentityChanged({
            poolId: pool.id,
            fromNodeId: previousNodeId,
            toNodeId: picked,
            subjectKey,
            reason: 'node_down',
          });
        } else if (await hasDeviceTrust(subjectKey)) {
          // The window rolled (or membership/strategy changed) and the HRW pick moved to another
          // healthy node. The exit IP changes, so an existing device-trust row must not silently
          // ride along with the new IP.
          await deps.invalidateDeviceTrust?.(subjectKey);
          await notifyIdentityChanged({
            poolId: pool.id,
            fromNodeId: previousNodeId,
            toNodeId: picked,
            subjectKey,
            reason: 'window_rollover',
          });
        }
      }

      await writeBinding(picked);
      return { nodeId: picked };
    },

    reportDialOutcome(params): void {
      const now = params.now ?? clock();
      health.recordOutcome(params.nodeId, params.ok, now);
    },
  };
}
