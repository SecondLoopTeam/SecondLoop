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
 * - A `stdio` server reached by an item-scoped job (`request.itemKey` present) gets its own
 *   child per `(workspace, server, itemKey)`, so two list items can never cross over a shared
 *   stdin/stdout session.
 * - Live `stdio` children are bounded by `SECONDLOOP_MCP_STDIO_POOL_MAX` (default 4). A
 *   connection beyond the cap waits in a FIFO queue until another child closes; the wait
 *   honours the caller's `AbortSignal`. `close()` (job teardown) releases the slots.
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

export interface McpConnectOptions {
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
   * Close connections: all of them, every connection of one server, or (when `itemKey` is
   * given) the isolated stdio child of one item. Preserves the `close(serverId?)` contract.
   */
  close(serverId?: string, itemKey?: string): Promise<void>;
}

interface CachedConnection {
  /** Map key: `(workspace, server)` for shared connections, plus `itemKey` for stdio items. */
  key: string;
  workspaceId: string;
  serverId: string;
  itemKey?: string;
  version: number;
  updatedAt?: string;
  oauthConnectionId?: string;
  /** True when this connection holds one slot of the bounded stdio pool. */
  holdsStdioSlot: boolean;
  client: SelfhostMcpClient;
  closePromise: Promise<void> | null;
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

export function createSelfhostMcpExecutionAdapter(
  options: SelfhostMcpExecutionAdapterOptions,
): SelfhostMcpExecutionAdapter {
  const { store, vault } = options;
  const connections = new Map<string, CachedConnection>();
  /** In-flight connect per connection key: two concurrent calls share one spawn. */
  const connecting = new Map<string, Promise<SelfhostMcpClient>>();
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
  const itemKeyOf = (workspaceId: string, serverId: string, itemKey: string): string =>
    `${workspaceId}\u0000${serverId}\u0000item\u0000${itemKey}`;
  const scopedItemKey = (server: McpServerRecord, itemKey?: string): string | undefined =>
    server.config.transport === 'stdio' && itemKey !== undefined && itemKey !== ''
      ? itemKey
      : undefined;
  const connectionKeyFor = (server: McpServerRecord, itemKey?: string): string => {
    const scoped = scopedItemKey(server, itemKey);
    return scoped === undefined
      ? sharedKey(server.workspaceId, server.id)
      : itemKeyOf(server.workspaceId, server.id, scoped);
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

  async function connect(
    server: McpServerRecord,
    connectOptions: McpConnectOptions = {},
  ): Promise<SelfhostMcpClient> {
    const itemKey = scopedItemKey(server, connectOptions.itemKey);
    const key =
      itemKey === undefined
        ? sharedKey(server.workspaceId, server.id)
        : itemKeyOf(server.workspaceId, server.id, itemKey);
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
    const inFlight = connecting.get(key);
    if (inFlight !== undefined) return inFlight;

    const creation = (async (): Promise<SelfhostMcpClient> => {
      const usesPoolSlot = server.config.transport === 'stdio';
      if (usesPoolSlot) await acquireStdioSlot(connectOptions.signal);
      if (connectOptions.signal?.aborted === true) {
        if (usesPoolSlot) releaseStdioSlot();
        throw cancelledError();
      }
      let client: SelfhostMcpClient;
      try {
        client = await createSelfhostMcpClient({
          server,
          vault,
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
      } catch (error) {
        if (usesPoolSlot) releaseStdioSlot();
        throw error;
      }
      if (client.closed) {
        if (usesPoolSlot) releaseStdioSlot();
        throw new McpClientError('MCP 连接已关闭，请重试或在设置中心重新测试连接。', 'mcp_connection_closed', 502);
      }
      connections.set(key, {
        key,
        workspaceId: server.workspaceId,
        serverId: server.id,
        ...(itemKey === undefined ? {} : { itemKey }),
        version: server.version,
        ...(server.updatedAt === undefined ? {} : { updatedAt: server.updatedAt }),
        ...(oauthConnectionId === undefined ? {} : { oauthConnectionId }),
        holdsStdioSlot: usesPoolSlot,
        client,
        closePromise: null,
      });
      return client;
    })();

    connecting.set(key, creation);
    try {
      return await creation;
    } finally {
      if (connecting.get(key) === creation) connecting.delete(key);
    }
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
        return await client.callTool(request, signal === undefined ? undefined : { signal });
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
        const entry = connections.get(connectionKeyFor(server, request.itemKey));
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
      await Promise.all(entries.map((entry) => closeEntry(entry)));
      if (serverId === undefined && itemKey === undefined) killAllMcpStdioProcessGroups();
    },
  };

  return adapter;
}
