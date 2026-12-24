/**
 * Self-hosted `McpExecutionAdapter` (Issue #89 WP1, Issue #93 WP1 concurrency).
 *
 * Owns the process-local connection cache. A connection is reused while the server's
 * `config.version` is unchanged (so an edit/add credential invalidates the next call), and is
 * evicted + closed on any connection-level failure. `stdio` children are reaped through the
 * client's process-group lifecycle (SIGTERM → grace → SIGKILL; exit hooks).
 *
 * Issue #93 concurrency model:
 *
 * - Remote (`streamable_http` / `sse`) connections stay shared per `(workspace, server)`.
 * - A `stdio` server reached by a job gets its own child per owner
 *   `(workspace, server, runId, nodeId, itemKey ?? '__step__')`, so two runs, two nodes or
 *   two list items can never cross over a shared stdin/stdout session.
 * - Live `stdio` children are bounded by `SECONDLOOP_MCP_STDIO_POOL_MAX` (default 4). A
 *   connection beyond the cap waits in a FIFO queue until another child closes; the wait
 *   honours the caller's `AbortSignal`. `closeStdioForJob` / `closeStdioForRun` release only
 *   the caller-owned stdio children (never shared HTTP/SSE connections or another owner's
 *   stdio child), while the administrative `close(serverId?)` still tears a whole server down.
 */
import type {
  EnvironmentStorePort,
  McpExecutionAdapter,
  McpInvocationRequest,
  McpInvocationResult,
  McpRuntimeCapabilities,
  McpServerRecord,
  McpServerStorePort,
  SecretVaultPort,
} from '@secondloop/core';
import {
  createSelfhostMcpClient,
  killAllMcpStdioProcessGroups,
  mapMcpClientError,
  type McpEnvResolver,
  type SelfhostMcpClient,
} from './mcp-client.js';
import { McpClientError, McpError } from './mcp-errors.js';

/** Default cap on live stdio child processes (overridable via env / option). */
export const DEFAULT_MCP_STDIO_POOL_MAX = 4;

/** Parse `SECONDLOOP_MCP_STDIO_POOL_MAX` / option into a positive integer cap. */
export function resolveMcpStdioPoolMax(raw: unknown): number {
  const value =
    typeof raw === 'number'
      ? raw
      : typeof raw === 'string' && raw.trim() !== ''
        ? Number(raw)
        : Number.NaN;
  return Number.isInteger(value) && value >= 1 ? value : DEFAULT_MCP_STDIO_POOL_MAX;
}

export interface McpJobOwner {
  runId: string;
  nodeId: string;
  /** Absent / empty for a whole-step job (`__step__` in the connection key). */
  itemKey?: string;
}

export interface McpConnectOptions {
  /** Job owner identity; scopes an isolated stdio child when present (Issue #93). */
  runId?: string;
  nodeId?: string;
  /** Per-item identity (Issue #52 stage B); scopes an isolated stdio child when present. */
  itemKey?: string;
  /** Cancels waiting for a pool slot (and surfaces as `mcp_cancelled`). */
  signal?: AbortSignal;
}

export interface McpExecutionCallOptions {
  signal?: AbortSignal;
}

export interface SelfhostMcpExecutionAdapterOptions {
  store: McpServerStorePort;
  vault: SecretVaultPort;
  environment?: EnvironmentStorePort;
  resolveEnvValue?: McpEnvResolver;
  /** OAuth access-token resolver (auto-refreshes; throws Chinese needs-auth on failure). */
  resolveAuthorizationHeader?: (server: McpServerRecord) => Promise<string | null>;
  /** Called when a remote server answered 401 (marks the OAuth connection `needs-auth`). */
  onUnauthorized?: (server: McpServerRecord) => Promise<void>;
  blockedPorts?: readonly number[];
  fetch?: typeof fetch;
  spawnEnv?: NodeJS.ProcessEnv;
  killGraceMs?: number;
  defaultTimeoutSec?: number;
  /** Max live stdio children for this adapter; defaults to `SECONDLOOP_MCP_STDIO_POOL_MAX` or 4. */
  stdioPoolMax?: number;
}

export interface SelfhostMcpExecutionAdapter extends McpExecutionAdapter {
  connect(server: McpServerRecord, options?: McpConnectOptions): Promise<SelfhostMcpClient>;
  call(request: McpInvocationRequest, options?: McpExecutionCallOptions): Promise<McpInvocationResult>;
  /**
   * Administrative close: all connections, every connection of one server, or (when
   * `itemKey` is given) one legacy item-scoped connection. Preserves the `close(serverId?)`
   * contract used by server delete/disable.
   */
  close(serverId?: string, itemKey?: string): Promise<void>;
  /**
   * Close ONLY the stdio children owned by one job/item (never shared HTTP/SSE connections
   * and never another owner's stdio child). Matches the owner key built from
   * `(runId, nodeId, itemKey ?? '__step__')`.
   */
  closeStdioForJob(owner: McpJobOwner, serverId?: string): Promise<void>;
  /** Close every stdio child owned by a finished/aborted run (never remote HTTP/SSE). */
  closeStdioForRun(runId: string): Promise<void>;
}

interface JobOwnerIdentity {
  runId: string;
  nodeId: string;
  itemKey?: string;
}

interface CachedConnection {
  /** Map key: `(workspace, server)`, legacy item key, or the owner-level stdio key. */
  key: string;
  workspaceId: string;
  serverId: string;
  itemKey?: string;
  owner?: JobOwnerIdentity;
  isStdio: boolean;
  version: number;
  updatedAt?: string;
  oauthConnectionId?: string;
  /** True when this connection holds one slot of the bounded stdio pool. */
  holdsStdioSlot: boolean;
  client: SelfhostMcpClient;
  closePromise: Promise<void> | null;
}

interface InFlightConnection {
  key: string;
  workspaceId: string;
  serverId: string;
  itemKey?: string;
  owner?: JobOwnerIdentity;
  isStdio: boolean;
  controller: AbortController;
  cancelled: boolean;
  settled: boolean;
  /** Number of connect() callers currently awaiting this creation. */
  waiters: number;
  promise: Promise<SelfhostMcpClient>;
}

interface StdioSlotWaiter {
  resolve: () => void;
  reject: (error: Error) => void;
  signal?: AbortSignal;
  detach: () => void;
}

function cancelledError(): McpClientError {
  return new McpClientError('MCP 调用已取消。', 'mcp_cancelled', 499);
}

function normalizedItemKey(itemKey: string | undefined): string | undefined {
  return itemKey === undefined || itemKey === '' ? undefined : itemKey;
}

function ownerKeyOf(workspaceId: string, serverId: string, owner: JobOwnerIdentity): string {
  return `${workspaceId}\u0000${serverId}\u0000owner\u0000${owner.runId}\u0000${owner.nodeId}\u0000${owner.itemKey ?? '__step__'}`;
}

function normalizeOwner(options: McpConnectOptions): JobOwnerIdentity | undefined {
  if (
    typeof options.runId !== 'string' ||
    options.runId === '' ||
    typeof options.nodeId !== 'string' ||
    options.nodeId === ''
  ) {
    return undefined;
  }
  const itemKey = normalizedItemKey(options.itemKey);
  return {
    runId: options.runId,
    nodeId: options.nodeId,
    ...(itemKey === undefined ? {} : { itemKey }),
  };
}

function normalizeOwnerInput(owner: McpJobOwner): JobOwnerIdentity {
  const itemKey = normalizedItemKey(owner.itemKey);
  return {
    runId: owner.runId,
    nodeId: owner.nodeId,
    ...(itemKey === undefined ? {} : { itemKey }),
  };
}

function ownerMatches(
  entryOwner: JobOwnerIdentity | undefined,
  target: JobOwnerIdentity,
): boolean {
  return (
    entryOwner !== undefined &&
    entryOwner.runId === target.runId &&
    entryOwner.nodeId === target.nodeId &&
    (entryOwner.itemKey ?? '') === (target.itemKey ?? '')
  );
}

export function createSelfhostMcpExecutionAdapter(
  options: SelfhostMcpExecutionAdapterOptions,
): SelfhostMcpExecutionAdapter {
  const { store, vault } = options;
  const connections = new Map<string, CachedConnection>();
  /** In-flight connects per connection key: two concurrent calls share one spawn. */
  const connecting = new Map<string, InFlightConnection>();
  const stdioPoolMax = resolveMcpStdioPoolMax(
    options.stdioPoolMax ?? process.env['SECONDLOOP_MCP_STDIO_POOL_MAX'],
  );

  /* ---------------------------------------------------------------- stdio pool */

  let activeStdioSlots = 0;
  const stdioWaiters: StdioSlotWaiter[] = [];

  function acquireStdioSlot(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted === true) return Promise.reject(cancelledError());
    if (activeStdioSlots < stdioPoolMax && stdioWaiters.length === 0) {
      activeStdioSlots += 1;
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      const waiter: StdioSlotWaiter = {
        resolve,
        reject,
        ...(signal === undefined ? {} : { signal }),
        detach: () => undefined,
      };
      if (signal !== undefined) {
        const onAbort = (): void => {
          const index = stdioWaiters.indexOf(waiter);
          if (index >= 0) stdioWaiters.splice(index, 1);
          waiter.detach();
          reject(cancelledError());
        };
        signal.addEventListener('abort', onAbort, { once: true });
        waiter.detach = () => signal.removeEventListener('abort', onAbort);
      }
      stdioWaiters.push(waiter);
    });
  }

  /** Release one slot: hand it directly to the next live waiter, or free it. */
  function releaseStdioSlot(): void {
    const next = stdioWaiters.shift();
    if (next === undefined) {
      activeStdioSlots = Math.max(0, activeStdioSlots - 1);
      return;
    }
    next.detach();
    if (next.signal?.aborted === true) {
      next.reject(cancelledError());
      releaseStdioSlot();
      return;
    }
    // Slot ownership transfers to the waiter; the active count stays unchanged.
    next.resolve();
  }

  /* ---------------------------------------------------------------- cache keys */

  const sharedKey = (workspaceId: string, serverId: string): string =>
    `${workspaceId}\u0000${serverId}`;
  const legacyItemKeyOf = (workspaceId: string, serverId: string, itemKey: string): string =>
    `${workspaceId}\u0000${serverId}\u0000item\u0000${itemKey}`;

  interface ConnectionIdentity {
    key: string;
    owner?: JobOwnerIdentity;
    itemKey?: string;
  }

  const connectionIdentityFor = (
    server: McpServerRecord,
    connectOptions: McpConnectOptions,
  ): ConnectionIdentity => {
    if (server.config.transport !== 'stdio') {
      return { key: sharedKey(server.workspaceId, server.id) };
    }
    const owner = normalizeOwner(connectOptions);
    if (owner !== undefined) {
      return { key: ownerKeyOf(server.workspaceId, server.id, owner), owner };
    }
    // Legacy/direct callers without a full job owner keep the older isolation shape so
    // preflight probes and direct adapter tests still work.
    const itemKey = normalizedItemKey(connectOptions.itemKey);
    if (itemKey !== undefined) {
      return { key: legacyItemKeyOf(server.workspaceId, server.id, itemKey), itemKey };
    }
    return { key: sharedKey(server.workspaceId, server.id) };
  };

  /* ---------------------------------------------------------------- cache lifecycle */

  const closeEntry = (entry: CachedConnection): Promise<void> => {
    if (connections.get(entry.key) === entry) connections.delete(entry.key);
    if (entry.closePromise === null) {
      entry.closePromise = entry.client
        .close()
        .catch(() => undefined)
        .finally(() => {
          if (entry.holdsStdioSlot) releaseStdioSlot();
        });
    }
    return entry.closePromise;
  };

  const cancelInFlight = (entry: InFlightConnection): void => {
    entry.cancelled = true;
    if (!entry.controller.signal.aborted) entry.controller.abort();
    if (connecting.get(entry.key) === entry) connecting.delete(entry.key);
  };

  async function waitForInFlight(
    entry: InFlightConnection,
    signal: AbortSignal | undefined,
    cancelWhenNoWaiters: boolean,
  ): Promise<SelfhostMcpClient> {
    if (signal?.aborted === true) throw cancelledError();
    entry.waiters += 1;
    let abortHandler: (() => void) | undefined;
    let abortPromise: Promise<never> | undefined;
    if (signal !== undefined) {
      abortPromise = new Promise<never>((_resolve, reject) => {
        abortHandler = () => reject(cancelledError());
        signal.addEventListener('abort', abortHandler, { once: true });
      });
      // The race may be won by the creation promise; mark the abort rejection observed.
      abortPromise.catch(() => undefined);
    }
    try {
      if (abortPromise === undefined) return await entry.promise;
      return await Promise.race([entry.promise, abortPromise]);
    } finally {
      entry.waiters = Math.max(0, entry.waiters - 1);
      if (signal !== undefined && abortHandler !== undefined) {
        signal.removeEventListener('abort', abortHandler);
      }
      if (
        cancelWhenNoWaiters &&
        entry.waiters === 0 &&
        !entry.settled &&
        connecting.get(entry.key) === entry
      ) {
        cancelInFlight(entry);
      }
    }
  }

  async function createConnection(
    server: McpServerRecord,
    identity: ConnectionIdentity,
    entry: InFlightConnection,
    runId: string | undefined,
  ): Promise<SelfhostMcpClient> {
    const usesPoolSlot = server.config.transport === 'stdio';
    let slotHeld = false;
    let client: SelfhostMcpClient | undefined;
    const releaseSlot = (): void => {
      if (!slotHeld) return;
      slotHeld = false;
      releaseStdioSlot();
    };
    const oauthConnectionId =
      server.config.transport === 'stdio' ? undefined : server.config.oauthConnectionId;
    // A shared remote HTTP/SSE client must not be bound to the first caller's runId: later
    // runs reuse it after that run's secrets were cleared. Only an owner-isolated stdio child
    // carries a runId at creation; every call registers the current request.runId below.
    const creationRunId = usesPoolSlot ? runId : undefined;
    try {
      if (usesPoolSlot) {
        await acquireStdioSlot(entry.controller.signal);
        slotHeld = true;
      }
      if (entry.cancelled || entry.controller.signal.aborted) throw cancelledError();
      client = await createSelfhostMcpClient({
        server,
        vault,
        ...(creationRunId === undefined || creationRunId === '' ? {} : { runId: creationRunId }),
        ...(options.environment === undefined ? {} : { environment: options.environment }),
        ...(options.resolveEnvValue === undefined ? {} : { resolveEnvValue: options.resolveEnvValue }),
        ...(options.resolveAuthorizationHeader === undefined
          ? {}
          : { resolveAuthorizationHeader: options.resolveAuthorizationHeader }),
        ...(options.blockedPorts === undefined ? {} : { blockedPorts: options.blockedPorts }),
        ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
        ...(options.spawnEnv === undefined ? {} : { spawnEnv: options.spawnEnv }),
        ...(options.killGraceMs === undefined ? {} : { killGraceMs: options.killGraceMs }),
        ...(options.defaultTimeoutSec === undefined
          ? {}
          : { defaultTimeoutSec: options.defaultTimeoutSec }),
      });
      if (entry.cancelled || entry.controller.signal.aborted) throw cancelledError();
      if (client.closed) {
        throw new McpClientError(
          'MCP 连接已关闭，请重试或在设置中心重新测试连接。',
          'mcp_connection_closed',
          502,
        );
      }
      // A close* that raced the spawn already removed this entry from `connecting`; never
      // write the late client back into the cache (that would strand its pool slot).
      if (entry.cancelled || connecting.get(entry.key) !== entry) throw cancelledError();
      connections.set(entry.key, {
        key: entry.key,
        workspaceId: server.workspaceId,
        serverId: server.id,
        ...(identity.itemKey === undefined ? {} : { itemKey: identity.itemKey }),
        ...(identity.owner === undefined ? {} : { owner: identity.owner }),
        isStdio: usesPoolSlot,
        version: server.version,
        ...(server.updatedAt === undefined ? {} : { updatedAt: server.updatedAt }),
        ...(oauthConnectionId === undefined ? {} : { oauthConnectionId }),
        holdsStdioSlot: usesPoolSlot,
        client,
        closePromise: null,
      });
      // The connection entry now owns the stdio slot and releases it through `closeEntry`.
      slotHeld = false;
      return client;
    } catch (error) {
      if (client !== undefined) await client.close().catch(() => undefined);
      releaseSlot();
      if (entry.cancelled || entry.controller.signal.aborted) throw cancelledError();
      throw error;
    }
  }

  async function connect(
    server: McpServerRecord,
    connectOptions: McpConnectOptions = {},
  ): Promise<SelfhostMcpClient> {
    if (connectOptions.signal?.aborted === true) throw cancelledError();
    const identity = connectionIdentityFor(server, connectOptions);
    const key = identity.key;
    const oauthConnectionId =
      server.config.transport === 'stdio' ? undefined : server.config.oauthConnectionId;
    const existing = connections.get(key);
    if (existing !== undefined) {
      if (
        existing.version === server.version &&
        existing.updatedAt === server.updatedAt &&
        existing.oauthConnectionId === oauthConnectionId &&
        !existing.client.closed
      ) {
        return existing.client;
      }
      await closeEntry(existing);
    }
    let entry = connecting.get(key);
    if (entry === undefined) {
      const controller = new AbortController();
      const created: InFlightConnection = {
        key,
        workspaceId: server.workspaceId,
        serverId: server.id,
        ...(identity.itemKey === undefined ? {} : { itemKey: identity.itemKey }),
        ...(identity.owner === undefined ? {} : { owner: identity.owner }),
        isStdio: server.config.transport === 'stdio',
        controller,
        cancelled: false,
        settled: false,
        waiters: 0,
        promise: undefined as unknown as Promise<SelfhostMcpClient>,
      };
      const creation = createConnection(
        server,
        identity,
        created,
        connectOptions.runId,
      ).finally(() => {
        created.settled = true;
        if (connecting.get(key) === created) connecting.delete(key);
      });
      // Keep a late rejection observed when every caller aborted and stopped awaiting it.
      creation.catch(() => undefined);
      created.promise = creation;
      connecting.set(key, created);
      entry = created;
    }
    // Shared remote connections are never bound to one caller's AbortSignal: each caller
    // races its own signal against the shared creation. Stdio owners cancel the creation only
    // when every waiter has aborted (no one is waiting for that child anymore).
    return waitForInFlight(entry, connectOptions.signal, entry.isStdio);
  }

  const adapter: SelfhostMcpExecutionAdapter = {
    capabilities(): McpRuntimeCapabilities {
      return {
        transports: ['stdio', 'streamable_http', 'sse'],
        isolation: 'in-process-trusted',
      };
    },

    connect,

    async call(
      request: McpInvocationRequest,
      callOptions: McpExecutionCallOptions = {},
    ): Promise<McpInvocationResult> {
      const signal = callOptions.signal;
      const server = await store.describe(request.workspaceId, request.serverId);
      if (server === null) {
        throw new McpClientError(
          'MCP 服务器不存在或已被删除，请在设置中心检查后重试。',
          'mcp_server_not_found',
          404,
        );
      }
      if (!server.enabled) {
        throw new McpClientError(
          `MCP 服务器「${server.name}」已停用，请先在设置中心启用后再运行。`,
          'mcp_server_disabled',
          409,
        );
      }
      let client: SelfhostMcpClient;
      try {
        client = await connect(server, {
          ...(request.runId === undefined || request.runId === ''
            ? {}
            : { runId: request.runId }),
          ...(request.nodeId === undefined || request.nodeId === ''
            ? {}
            : { nodeId: request.nodeId }),
          ...(request.itemKey === undefined || request.itemKey === ''
            ? {}
            : { itemKey: request.itemKey }),
          ...(signal === undefined ? {} : { signal }),
        });
      } catch (error) {
        if (error instanceof McpError && error.code === 'mcp_cancelled') throw error;
        if (signal?.aborted === true) throw cancelledError();
        throw mapMcpClientError(error, {
          timeoutSec: server.config.timeoutSec ?? options.defaultTimeoutSec ?? 30,
          ...(server.config.transport === 'stdio' ? { command: server.config.command } : {}),
        });
      }
      try {
        if (request.runId !== undefined && request.runId !== '') {
          client.registerSecretsForRun?.(request.runId);
        }
        try {
          return await client.callTool(request, signal === undefined ? undefined : { signal });
        } finally {
          // Dynamic OAuth tokens are resolved during the call; register everything the client
          // holds for this run before its result/error reaches the scrubbing boundary.
          if (request.runId !== undefined && request.runId !== '') {
            client.registerSecretsForRun?.(request.runId);
          }
        }
      } catch (error) {
        if (error instanceof McpError && error.code === 'mcp_cancelled') throw error;
        if (signal?.aborted === true) throw cancelledError();
        if (error instanceof McpError && error.statusCode === 401) {
          if (
            server.config.transport !== 'stdio' &&
            server.config.oauthConnectionId !== undefined &&
            options.onUnauthorized !== undefined
          ) {
            await options.onUnauthorized(server).catch(() => undefined);
          }
        }
        const entry = connections.get(connectionIdentityFor(server, request).key);
        if (entry !== undefined) await closeEntry(entry);
        throw error;
      }
    },

    async close(serverId?: string, itemKey?: string): Promise<void> {
      const entries = [...connections.values()].filter(
        (entry) =>
          (serverId === undefined || entry.serverId === serverId) &&
          (itemKey === undefined || entry.itemKey === itemKey),
      );
      for (const inFlight of [...connecting.values()]) {
        if (
          (serverId === undefined || inFlight.serverId === serverId) &&
          (itemKey === undefined || inFlight.itemKey === itemKey)
        ) {
          cancelInFlight(inFlight);
        }
      }
      await Promise.all(entries.map((entry) => closeEntry(entry)));
      if (serverId === undefined && itemKey === undefined) killAllMcpStdioProcessGroups();
    },

    async closeStdioForJob(owner: McpJobOwner, serverId?: string): Promise<void> {
      const target = normalizeOwnerInput(owner);
      const entries = [...connections.values()].filter(
        (entry) =>
          entry.isStdio &&
          ownerMatches(entry.owner, target) &&
          (serverId === undefined || entry.serverId === serverId),
      );
      const inFlights = [...connecting.values()].filter(
        (entry) =>
          entry.isStdio &&
          ownerMatches(entry.owner, target) &&
          (serverId === undefined || entry.serverId === serverId),
      );
      await Promise.all([
        ...entries.map((entry) => closeEntry(entry)),
        ...inFlights.map((entry) => {
          cancelInFlight(entry);
          return entry.promise.catch(() => undefined);
        }),
      ]);
    },

    async closeStdioForRun(runId: string): Promise<void> {
      const entries = [...connections.values()].filter(
        (entry) => entry.isStdio && entry.owner?.runId === runId,
      );
      const inFlights = [...connecting.values()].filter(
        (entry) => entry.isStdio && entry.owner?.runId === runId,
      );
      await Promise.all([
        ...entries.map((entry) => closeEntry(entry)),
        ...inFlights.map((entry) => {
          cancelInFlight(entry);
          return entry.promise.catch(() => undefined);
        }),
      ]);
    },
  };

  return adapter;
}
