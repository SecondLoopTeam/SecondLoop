/**
 * Self-hosted `McpCatalogPort` over the cached `mcp_tools` table (Issue #89 WP1).
 *
 * `refresh` probes the live server via the execution adapter, upserts each tool's schema and
 * stable `schema_hash`, preserves the operator's per-tool `enabled` switch, and removes tools
 * that disappeared from the server. `listTools` is the L2 directory (enabled tools only, no
 * parameter schemas); `getToolSchema` is the L3 loader. Probe failures are recorded as
 * `last_error` on the server's existing tool rows and rethrown as Chinese `McpError`s.
 */
import { createHash } from 'node:crypto';
import { and, eq, notInArray } from 'drizzle-orm';
import type {
  McpCatalogPort,
  McpClientPort,
  McpExecutionAdapter,
  McpServerRecord,
  McpServerStorePort,
  McpToolSchema,
  McpToolSummary,
} from '@secondloop/core';
import type { RepositoryDb } from '@secondloop/db';
import { mcpTools } from '@secondloop/db/schema';
import type { McpToolDefinition, SelfhostMcpClient } from './mcp-client.js';
import { McpNotFoundError } from './mcp-errors.js';

export interface SelfhostMcpCatalogOptions {
  db: RepositoryDb;
  store: McpServerStorePort;
  execution: McpExecutionAdapter;
  /** Cache freshness window before a read triggers a best-effort refresh (default 5 min). */
  cacheTtlMs?: number;
  now?: () => number;
}

export interface McpCatalogToolView {
  name: string;
  title?: string;
  description?: string;
  readOnlyHint?: boolean;
  dangerousHint: boolean;
  enabled: boolean;
  schemaHash?: string;
  serverVersion?: number;
  lastSeenAt?: string;
  lastError?: string;
}

export interface SelfhostMcpCatalog extends McpCatalogPort {
  /** Settings route view: every cached tool including disabled ones and its enabled flag. */
  listToolsDetailed(workspaceId: string, serverId: string): Promise<McpCatalogToolView[]>;
  /** Per-tool "允许 AI 使用" switch. */
  setToolEnabled(
    workspaceId: string,
    serverId: string,
    toolName: string,
    enabled: boolean,
  ): Promise<McpCatalogToolView>;
}

type ToolRow = typeof mcpTools.$inferSelect;
const DEFAULT_CACHE_TTL_MS = 5 * 60 * 1000;

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(',')}}`;
}

function schemaHashOf(schema: Record<string, unknown>): string {
  return createHash('sha256').update(canonicalJson(schema)).digest('hex');
}

function hintsOf(annotations: Record<string, unknown> | null | undefined): {
  readOnlyHint?: boolean;
  dangerousHint: boolean;
} {
  const readOnlyHint = annotations?.['readOnlyHint'] === true ? true : undefined;
  const dangerousHint =
    readOnlyHint === true ? false : annotations?.['destructiveHint'] === true || readOnlyHint !== true;
  return {
    ...(readOnlyHint === undefined ? {} : { readOnlyHint }),
    dangerousHint,
  };
}

function summaryOfRow(row: ToolRow): McpToolSummary {
  const hints = hintsOf(row.annotations);
  return {
    name: row.toolName,
    ...(row.title === null ? {} : { title: row.title }),
    ...(row.description === null ? {} : { description: row.description }),
    ...(hints.readOnlyHint === undefined ? {} : { readOnlyHint: hints.readOnlyHint }),
    dangerousHint: hints.dangerousHint,
  };
}

function viewOfRow(row: ToolRow): McpCatalogToolView {
  const hints = hintsOf(row.annotations);
  return {
    name: row.toolName,
    ...(row.title === null ? {} : { title: row.title }),
    ...(row.description === null ? {} : { description: row.description }),
    ...(hints.readOnlyHint === undefined ? {} : { readOnlyHint: hints.readOnlyHint }),
    dangerousHint: hints.dangerousHint,
    enabled: row.enabled,
    ...(row.schemaHash === null ? {} : { schemaHash: row.schemaHash }),
    ...(row.serverVersion === null ? {} : { serverVersion: row.serverVersion }),
    ...(row.lastSeenAt === null ? {} : { lastSeenAt: row.lastSeenAt.toISOString() }),
    ...(row.lastError === null ? {} : { lastError: row.lastError }),
  };
}

function parseServerVersion(server: McpServerRecord, client: McpClientPort): number {
  const raw = (client as SelfhostMcpClient).serverInfo?.version;
  if (typeof raw === 'string') {
    const match = /^\d+/u.exec(raw.trim());
    if (match !== null) {
      const parsed = Number.parseInt(match[0], 10);
      if (Number.isSafeInteger(parsed)) return parsed;
    }
  }
  return server.version;
}

async function detailedToolsOf(client: McpClientPort): Promise<McpToolDefinition[]> {
  const withDetails = client as SelfhostMcpClient;
  if (typeof withDetails.listToolsDetailed === 'function') {
    return withDetails.listToolsDetailed();
  }
  const summaries = await client.listTools();
  return summaries.map((summary) => ({
    name: summary.name,
    ...(summary.title === undefined ? {} : { title: summary.title }),
    ...(summary.description === undefined ? {} : { description: summary.description }),
    inputSchema: {},
    ...(summary.readOnlyHint === undefined && summary.dangerousHint === undefined
      ? {}
      : {
          annotations: {
            ...(summary.readOnlyHint === undefined ? {} : { readOnlyHint: summary.readOnlyHint }),
            destructiveHint: summary.dangerousHint,
          },
        }),
  }));
}

export function createSelfhostMcpCatalog(
  options: SelfhostMcpCatalogOptions,
): SelfhostMcpCatalog {
  const { db, store, execution } = options;
  const cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
  const now = options.now ?? Date.now;

  const loadRows = async (workspaceId: string, serverId: string): Promise<ToolRow[]> =>
    db
      .select()
      .from(mcpTools)
      .where(and(eq(mcpTools.workspaceId, workspaceId), eq(mcpTools.serverId, serverId)));

  const refresh = async (workspaceId: string, serverId: string): Promise<McpToolSummary[]> => {
    const server = await store.describe(workspaceId, serverId);
    if (server === null) {
      throw new McpNotFoundError('MCP 服务器不存在。', 'mcp_server_not_found');
    }
    try {
      const client = await execution.connect(server);
      const definitions = await detailedToolsOf(client);
      const serverVersion = parseServerVersion(server, client);
      const seenAt = new Date(now());
      const existing = await loadRows(workspaceId, serverId);
      const existingByName = new Map(existing.map((row) => [row.toolName, row] as const));
      const seenNames = new Set<string>();

      for (const definition of definitions) {
        const inputSchema = definition.inputSchema ?? {};
        const schemaHash = schemaHashOf(inputSchema);
        const values = {
          title: definition.title ?? null,
          description: definition.description ?? null,
          inputSchema,
          outputSchema: definition.outputSchema ?? null,
          annotations: definition.annotations ?? null,
          schemaHash,
          serverVersion,
          lastSeenAt: seenAt,
          lastError: null,
        };
        seenNames.add(definition.name);
        if (existingByName.has(definition.name)) {
          await db
            .update(mcpTools)
            .set(values)
            .where(
              and(
                eq(mcpTools.workspaceId, workspaceId),
                eq(mcpTools.serverId, serverId),
                eq(mcpTools.toolName, definition.name),
              ),
            );
        } else {
          await db.insert(mcpTools).values({
            workspaceId,
            serverId,
            toolName: definition.name,
            ...values,
            enabled: true,
          });
        }
      }

      if (seenNames.size === 0) {
        await db
          .delete(mcpTools)
          .where(and(eq(mcpTools.workspaceId, workspaceId), eq(mcpTools.serverId, serverId)));
      } else {
        await db
          .delete(mcpTools)
          .where(
            and(
              eq(mcpTools.workspaceId, workspaceId),
              eq(mcpTools.serverId, serverId),
              notInArray(mcpTools.toolName, [...seenNames]),
            ),
          );
      }

      const summaries: McpToolSummary[] = definitions.map((definition) => {
        const annotations = definition.annotations;
        const readOnlyHint = annotations?.['readOnlyHint'] === true ? true : undefined;
        return {
          name: definition.name,
          ...(definition.title === undefined || definition.title === ''
            ? {}
            : { title: definition.title }),
          ...(definition.description === undefined || definition.description === ''
            ? {}
            : { description: definition.description }),
          ...(readOnlyHint === undefined ? {} : { readOnlyHint }),
          dangerousHint: readOnlyHint === true ? false : annotations?.['destructiveHint'] === true || readOnlyHint !== true,
        };
      });
      summaries.sort((a, b) => a.name.localeCompare(b.name));
      return summaries;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await db
        .update(mcpTools)
        .set({ lastError: message })
        .where(and(eq(mcpTools.workspaceId, workspaceId), eq(mcpTools.serverId, serverId)))
        .catch(() => undefined);
      throw error;
    }
  };

  const needsStaleRefresh = (rows: readonly ToolRow[]): boolean => {
    if (rows.length === 0) return true;
    const cutoff = now() - cacheTtlMs;
    return rows.every((row) => row.lastSeenAt === null || row.lastSeenAt.getTime() <= cutoff);
  };

  return {
    async listServers(workspaceId: string): Promise<McpServerRecord[]> {
      return store.list(workspaceId, { enabledOnly: true });
    },

    async listTools(workspaceId: string, serverId: string): Promise<McpToolSummary[]> {
      let rows = await loadRows(workspaceId, serverId);
      if (needsStaleRefresh(rows)) {
        const server = await store.describe(workspaceId, serverId);
        if (server?.enabled === true) {
          try {
            await refresh(workspaceId, serverId);
            rows = await loadRows(workspaceId, serverId);
          } catch {
            // Stale cache is still served if the best-effort refresh failed.
          }
        }
      }
      return rows
        .filter((row) => row.enabled)
        .sort((a, b) => a.toolName.localeCompare(b.toolName))
        .map(summaryOfRow);
    },

    refresh,

    async getToolSchema(
      workspaceId: string,
      serverId: string,
      toolName: string,
    ): Promise<McpToolSchema | null> {
      const rows = await db
        .select()
        .from(mcpTools)
        .where(
          and(
            eq(mcpTools.workspaceId, workspaceId),
            eq(mcpTools.serverId, serverId),
            eq(mcpTools.toolName, toolName),
          ),
        )
        .limit(1);
      const row = rows[0];
      if (row === undefined) return null;
      return {
        name: row.toolName,
        inputSchema: row.inputSchema ?? {},
        ...(row.outputSchema === null ? {} : { outputSchema: row.outputSchema }),
        ...(row.annotations === null ? {} : { annotations: row.annotations }),
      };
    },

    async listToolsDetailed(
      workspaceId: string,
      serverId: string,
    ): Promise<McpCatalogToolView[]> {
      const rows = await loadRows(workspaceId, serverId);
      return rows
        .sort((a, b) => a.toolName.localeCompare(b.toolName))
        .map(viewOfRow);
    },

    async setToolEnabled(
      workspaceId: string,
      serverId: string,
      toolName: string,
      enabled: boolean,
    ): Promise<McpCatalogToolView> {
      const updated = await db
        .update(mcpTools)
        .set({ enabled })
        .where(
          and(
            eq(mcpTools.workspaceId, workspaceId),
            eq(mcpTools.serverId, serverId),
            eq(mcpTools.toolName, toolName),
          ),
        )
        .returning();
      const row = updated[0];
      if (row === undefined) {
        throw new McpNotFoundError(
          `MCP 工具「${toolName}」不存在，请先刷新工具列表。`,
          'mcp_tool_not_found',
        );
      }
      return viewOfRow(row);
    },
  };
}
