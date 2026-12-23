/**
 * Self-hosted `McpExecutionAdapter` (Issue #89 WP1).
 *
 * Owns the process-local connection cache keyed by `(workspaceId, serverId)`. A connection is
 * reused while the server's `config.version` is unchanged (so an edit/add credential invalidates
 * the next call), and is evicted + closed on any connection-level failure. `stdio` children are
 * reaped through the client's process-group lifecycle (SIGTERM → grace → SIGKILL; exit hooks).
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
}

export interface SelfhostMcpExecutionAdapter extends McpExecutionAdapter {
  connect(server: McpServerRecord): Promise<SelfhostMcpClient>;
  close(serverId?: string): Promise<void>;
}

interface CachedConnection {
  workspaceId: string;
  serverId: string;
  version: number;
  updatedAt?: string;
  oauthConnectionId?: string;
  client: SelfhostMcpClient;
}

export function createSelfhostMcpExecutionAdapter(
  options: SelfhostMcpExecutionOptionsAlias,
): SelfhostMcpExecutionAdapter {
  const { store, vault } = options;
  const connections = new Map<string, CachedConnection>();
  const keyOf = (workspaceId: string, serverId: string): string => `${workspaceId}\u0000${serverId}`;

  const closeEntry = async (entry: CachedConnection): Promise<void> => {
    connections.delete(keyOf(entry.workspaceId, entry.serverId));
    await entry.client.close().catch(() => undefined);
  };

  const adapter: SelfhostMcpExecutionAdapter = {
    capabilities(): McpRuntimeCapabilities {
      return {
        transports: ['stdio', 'streamable_http', 'sse'],
        isolation: 'in-process-trusted',
      };
    },

    async connect(server: McpServerRecord): Promise<SelfhostMcpClient> {
      const key = keyOf(server.workspaceId, server.id);
      const existing = connections.get(key);
      const oauthConnectionId =
        server.config.transport === 'stdio' ? undefined : server.config.oauthConnectionId;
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
      const client = await createSelfhostMcpClient({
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
      connections.set(key, {
        workspaceId: server.workspaceId,
        serverId: server.id,
        version: server.version,
        ...(server.updatedAt === undefined ? {} : { updatedAt: server.updatedAt }),
        ...(oauthConnectionId === undefined ? {} : { oauthConnectionId }),
        client,
      });
      return client;
    },

    async call(request: McpInvocationRequest): Promise<McpInvocationResult> {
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
        client = await adapter.connect(server);
      } catch (error) {
        throw mapMcpClientError(error, {
          timeoutSec: server.config.timeoutSec ?? options.defaultTimeoutSec ?? 30,
          ...(server.config.transport === 'stdio' ? { command: server.config.command } : {}),
        });
      }
      try {
        return await client.callTool(request);
      } catch (error) {
        if (error instanceof McpError && error.statusCode === 401) {
          if (
            server.config.transport !== 'stdio' &&
            server.config.oauthConnectionId !== undefined &&
            options.onUnauthorized !== undefined
          ) {
            await options.onUnauthorized(server).catch(() => undefined);
          }
        }
        const entry = connections.get(keyOf(request.workspaceId, request.serverId));
        if (entry !== undefined) await closeEntry(entry);
        throw error;
      }
    },

    async close(serverId?: string): Promise<void> {
      const entries = [...connections.values()].filter(
        (entry) => serverId === undefined || entry.serverId === serverId,
      );
      for (const entry of entries) connections.delete(keyOf(entry.workspaceId, entry.serverId));
      await Promise.all(entries.map((entry) => entry.client.close().catch(() => undefined)));
      if (serverId === undefined) killAllMcpStdioProcessGroups();
    },
  };

  return adapter;
}

type SelfhostMcpExecutionOptionsAlias = SelfhostMcpExecutionAdapterOptions;
