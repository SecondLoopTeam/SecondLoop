/**
 * Self-hosted `McpServerStorePort` (Issue #89 WP1).
 *
 * Persists `mcp_servers` (non-sensitive connection detail only) plus the pointer rows in
 * `mcp_server_credentials`. Every write is a single statement (no `db.transaction()`), matching
 * the neon-http-compatible adapter invariant. `version` is the optimistic-concurrency token:
 * every successful `put` bumps it, and a caller-supplied `expectedVersion` must match.
 *
 * Reference counting scans `workflows LEFT JOIN workbench_drafts` for `StepNode.mcp.serverId`
 * (mirroring the model catalogue's `loadReferenceRows` scan), so the route's 409 delete guard
 * and disable warning stay in sync with canvas edits without a separate index table.
 */
import { and, asc, eq } from 'drizzle-orm';
import type {
  CredentialRef,
  McpCredentialSlot,
  McpCredentialSlotKey,
  McpServerConfig,
  McpServerListFilter,
  McpServerPatch,
  McpServerRecord,
  McpServerReference,
  McpServerScope,
  McpServerStorePort,
  McpTransportKind,
} from '@secondloop/core';
import type { RepositoryDb } from '@secondloop/db';
import { mcpServerCredentials, mcpServers, mcpTools, workbenchDrafts, workflows } from '@secondloop/db/schema';
import {
  McpServerNameConflictError,
  McpNotFoundError,
  McpValidationError,
  McpVersionConflictError,
} from './mcp-errors.js';
import { assertMcpUrlShape } from './mcp-url.js';

export interface SelfhostMcpServerStoreOptions {
  db: RepositoryDb;
}

export interface SelfhostMcpServerStore extends McpServerStorePort {}

type ServerRow = typeof mcpServers.$inferSelect;
type CredentialRow = typeof mcpServerCredentials.$inferSelect;

interface StoredHttpConfig extends Record<string, unknown> {
  transport: 'streamable_http' | 'sse';
  url: string;
  headersRefs?: Record<string, CredentialRef>;
  oauthConnectionId?: string;
  timeoutSec?: number;
  enabled: boolean;
  /** Reserved non-sensitive OAuth connection metadata written by `mcp-oauth.ts`. */
  oauthConnection?: Record<string, unknown>;
}

interface ReferenceWorkflowRow {
  graphId: string;
  name: string;
  graph: unknown;
}

const SCOPES: readonly McpServerScope[] = ['workspace', 'personal', 'team'];
const SLOT_PATTERN = /^(?:env:[A-Za-z_][A-Za-z0-9_]{0,127}|header:[^\s:]+|oauth:(?:access|refresh|client_secret))$/u;
const ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/u;
const HEADER_NAME_PATTERN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/u;

function isUniqueViolation(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && typeof current === 'object' && current !== null; depth += 1) {
    if ((current as { code?: unknown }).code === '23505') return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

function normalizeTimeout(value: unknown, label: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new McpValidationError(`${label} 的 timeoutSec 必须是大于 0 的数字。`);
  }
  return value;
}

function validateCredentialRefShape(ref: unknown, label: string): CredentialRef {
  if (ref === null || typeof ref !== 'object' || Array.isArray(ref)) {
    throw new McpValidationError(`${label} 必须是 { kind: 'env' | 'vault' } 指针。`);
  }
  const candidate = ref as Record<string, unknown>;
  if (candidate['kind'] === 'literal') {
    throw new McpValidationError(
      `${label} 不能以明文保存；请先将敏感值转存到加密凭据库（vault 引用）。`,
    );
  }
  if (candidate['kind'] === 'env') {
    if (typeof candidate['key'] !== 'string' || !ENV_KEY_PATTERN.test(candidate['key'])) {
      throw new McpValidationError(`${label} 的环境变量名无效。`);
    }
    return { kind: 'env', key: candidate['key'] };
  }
  if (candidate['kind'] === 'vault') {
    if (typeof candidate['vaultId'] !== 'string' || candidate['vaultId'].trim() === '') {
      throw new McpValidationError(`${label} 缺少 vaultId 指针。`);
    }
    return { kind: 'vault', vaultId: candidate['vaultId'] };
  }
  throw new McpValidationError(`${label} 的凭据类型只能是 env 或 vault。`);
}

function normalizeConfig(input: unknown, enabled: boolean): McpServerConfig {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new McpValidationError('MCP 服务器配置 config 必须是对象。');
  }
  const raw = input as Record<string, unknown>;
  const transport = raw['transport'];
  if (transport !== 'stdio' && transport !== 'streamable_http' && transport !== 'sse') {
    throw new McpValidationError(
      `不支持的 MCP 传输类型：「${String(transport)}」（仅支持 stdio / streamable_http / sse）。`,
    );
  }
  if (transport === 'stdio') {
    const command = raw['command'];
    if (typeof command !== 'string' || command.trim() === '') {
      throw new McpValidationError('本地命令型 MCP 服务器必须填写启动命令 command。');
    }
    const argsRaw = raw['args'];
    let args: string[] | undefined;
    if (argsRaw !== undefined) {
      if (!Array.isArray(argsRaw) || argsRaw.some((entry) => typeof entry !== 'string')) {
        throw new McpValidationError('stdio 服务器的 args 必须是字符串数组。');
      }
      args = argsRaw as string[];
    }
    const cwdRaw = raw['cwd'];
    if (cwdRaw !== undefined && (typeof cwdRaw !== 'string' || cwdRaw.trim() === '')) {
      throw new McpValidationError('stdio 服务器的 cwd 必须是非空字符串。');
    }
    const timeoutSec = normalizeTimeout(raw['timeoutSec'], 'stdio 服务器');
    if (raw['env'] !== undefined || raw['envRefs'] !== undefined) {
      throw new McpValidationError(
        'stdio 服务器的环境变量不能以明文写入 config，请使用 credentialRefs 的 env:<NAME> 指针。',
      );
    }
    return {
      transport: 'stdio',
      command: command.trim(),
      ...(args === undefined ? {} : { args }),
      ...(cwdRaw === undefined ? {} : { cwd: (cwdRaw as string).trim() }),
      ...(timeoutSec === undefined ? {} : { timeoutSec }),
      enabled,
    };
  }

  const url = raw['url'];
  if (typeof url !== 'string' || url.trim() === '') {
    throw new McpValidationError('远程 MCP 服务器必须填写地址 url。');
  }
  // Synchronous protocol/port/shape check; the DNS-level SSRF check runs at connect/probe time.
  const parsedUrl = assertMcpUrlShape(url);
  const headersRaw = raw['headersRefs'];
  let headersRefs: Record<string, CredentialRef> | undefined;
  if (headersRaw !== undefined) {
    if (headersRaw === null || typeof headersRaw !== 'object' || Array.isArray(headersRaw)) {
      throw new McpValidationError('远程 MCP 服务器的 headersRefs 必须是「请求头名 → 凭据指针」对象。');
    }
    headersRefs = {};
    for (const [name, ref] of Object.entries(headersRaw as Record<string, unknown>)) {
      if (!HEADER_NAME_PATTERN.test(name)) {
        throw new McpValidationError(`请求头名称无效：「${name}」`);
      }
      headersRefs[name] = validateCredentialRefShape(ref, `请求头 ${name}`);
    }
    if (Object.keys(headersRefs).length === 0) headersRefs = undefined;
  }
  if (raw['headers'] !== undefined) {
    throw new McpValidationError(
      '远程 MCP 服务器的请求头不能以明文写入 config，请使用 headersRefs 凭据指针。',
    );
  }
  const oauthConnectionIdRaw = raw['oauthConnectionId'];
  if (
    oauthConnectionIdRaw !== undefined &&
    (typeof oauthConnectionIdRaw !== 'string' || oauthConnectionIdRaw.trim() === '')
  ) {
    throw new McpValidationError('oauthConnectionId 必须是非空字符串。');
  }
  const timeoutSec = normalizeTimeout(raw['timeoutSec'], '远程 MCP 服务器');
  const config: StoredHttpConfig = {
    transport,
    url: parsedUrl.href,
    ...(headersRefs === undefined ? {} : { headersRefs }),
    ...(oauthConnectionIdRaw === undefined ? {} : { oauthConnectionId: oauthConnectionIdRaw }),
    ...(timeoutSec === undefined ? {} : { timeoutSec }),
    enabled,
  };
  if (raw['oauthConnection'] !== undefined) {
    if (
      raw['oauthConnection'] === null ||
      typeof raw['oauthConnection'] !== 'object' ||
      Array.isArray(raw['oauthConnection'])
    ) {
      throw new McpValidationError('oauthConnection 必须是对象。');
    }
    config.oauthConnection = raw['oauthConnection'] as Record<string, unknown>;
  }
  return config as unknown as McpServerConfig;
}

function normalizeCredentialRefs(input: unknown): McpCredentialSlot[] {
  if (input === undefined) return [];
  if (!Array.isArray(input)) {
    throw new McpValidationError('credentialRefs 必须是凭据指针数组。');
  }
  const bySlot = new Map<McpCredentialSlotKey, McpCredentialSlot>();
  for (const entry of input) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new McpValidationError('credentialRefs 的每一项必须是凭据指针对象。');
    }
    const raw = entry as Record<string, unknown>;
    const slot = raw['slot'];
    if (typeof slot !== 'string' || !SLOT_PATTERN.test(slot)) {
      throw new McpValidationError(`credentialRefs 的 slot 无效：「${String(slot)}」`);
    }
    const kind = raw['kind'];
    if (kind !== 'vault' && kind !== 'env') {
      throw new McpValidationError(
        `凭据槽位 ${slot} 的 kind 只能是 vault 或 env（明文凭据不允许落库）。`,
      );
    }
    if (slot.startsWith('env:')) {
      const key = slot.slice('env:'.length);
      if (!ENV_KEY_PATTERN.test(key)) {
        throw new McpValidationError(`凭据槽位 ${slot} 的环境变量名无效。`);
      }
    }
    const vaultId = raw['vaultId'];
    if (kind === 'vault' && (typeof vaultId !== 'string' || vaultId.trim() === '')) {
      throw new McpValidationError(`凭据槽位 ${slot} 必须提供 vaultId 指针。`);
    }
    if (kind === 'env' && vaultId !== undefined && vaultId !== null && vaultId !== '') {
      throw new McpValidationError(`凭据槽位 ${slot} 为 env 引用时不能带 vaultId。`);
    }
    const envKeyRaw = raw['envKey'];
    let envKey: string | undefined;
    if (envKeyRaw !== undefined && envKeyRaw !== null && envKeyRaw !== '') {
      if (!slot.startsWith('env:') || kind !== 'env') {
        throw new McpValidationError(`只有 env 类型的 env:<NAME> 槽位支持 envKey 异名绑定。`);
      }
      if (typeof envKeyRaw !== 'string' || !ENV_KEY_PATTERN.test(envKeyRaw.trim())) {
        throw new McpValidationError(`凭据槽位 ${slot} 的源环境变量名 envKey 无效。`);
      }
      const trimmed = envKeyRaw.trim();
      if (trimmed !== slot.slice('env:'.length)) envKey = trimmed;
    }
    const version = raw['version'];
    const next: McpCredentialSlot = {
      slot: slot as McpCredentialSlotKey,
      kind,
      ...(envKey === undefined ? {} : { envKey }),
      ...(kind === 'vault' ? { vaultId: (vaultId as string).trim() } : {}),
      ...(typeof version === 'number' && Number.isInteger(version) && version > 0
        ? { version }
        : {}),
      ...(typeof raw['updatedAt'] === 'string' ? { updatedAt: raw['updatedAt'] } : {}),
    };
    bySlot.set(next.slot, next);
  }
  return [...bySlot.values()];
}

function credentialSlotFromRow(
  row: Pick<CredentialRow, 'slot' | 'kind' | 'envKey' | 'vaultId' | 'version' | 'updatedAt'>,
): McpCredentialSlot {
  return {
    slot: row.slot as McpCredentialSlotKey,
    kind: row.kind,
    ...(row.envKey === null ? {} : { envKey: row.envKey }),
    ...(row.vaultId === null ? {} : { vaultId: row.vaultId }),
    version: row.version,
    updatedAt: row.updatedAt.toISOString(),
  };
}

function mapRow(row: ServerRow, credentials: McpCredentialSlot[]): McpServerRecord {
  const config = row.config as McpServerConfig;
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    scope: SCOPES.includes(row.scope) ? row.scope : 'workspace',
    name: row.name,
    ...(row.description === null ? {} : { description: row.description }),
    config,
    credentialRefs: credentials,
    enabled: row.enabled,
    version: row.version,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function configWithOAuthMetadata(
  next: McpServerConfig,
  existing: McpServerConfig | null,
): McpServerConfig {
  if (next.transport === 'stdio' || existing === null || existing.transport === 'stdio') return next;
  const existingExtras = existing as unknown as StoredHttpConfig;
  if (existingExtras.oauthConnection === undefined) return next;
  const nextHttp = next as unknown as StoredHttpConfig;
  if (nextHttp.oauthConnection !== undefined) return next;
  if (
    existingExtras.oauthConnectionId !== undefined &&
    nextHttp.oauthConnectionId !== undefined &&
    existingExtras.oauthConnectionId === nextHttp.oauthConnectionId &&
    nextHttp.url === existingExtras.url
  ) {
    nextHttp.oauthConnection = existingExtras.oauthConnection;
  }
  return nextHttp as unknown as McpServerConfig;
}

function collectServerReferences(
  rows: readonly ReferenceWorkflowRow[],
  serverId: string,
): McpServerReference[] {
  const out: McpServerReference[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    if (seen.has(row.graphId)) continue;
    const graph = row.graph as { nodes?: unknown } | null;
    const nodes = Array.isArray(graph?.nodes) ? (graph.nodes as unknown[]) : [];
    let matched = false;
    for (const node of nodes) {
      if (node === null || typeof node !== 'object') continue;
      const record = node as { nodeType?: unknown; mcp?: unknown; mcpServers?: unknown };
      if (record.nodeType !== undefined && record.nodeType !== 'step') continue;
      // Deterministic `kind:'mcp'` binding: `node.mcp.serverId`.
      const binding = record.mcp;
      if (binding !== null && typeof binding === 'object') {
        const boundServerId = (binding as { serverId?: unknown }).serverId;
        if (typeof boundServerId === 'string' && boundServerId === serverId) {
          matched = true;
          break;
        }
      }
      // Issue #93: a `kind:'skill'` step mounts servers via `node.mcpServers[].serverId`.
      // The delete/disable guard and the reference badge must count those too.
      const mounts = record.mcpServers;
      if (Array.isArray(mounts)) {
        for (const mount of mounts) {
          if (mount === null || typeof mount !== 'object') continue;
          const mountedServerId = (mount as { serverId?: unknown }).serverId;
          if (typeof mountedServerId === 'string' && mountedServerId === serverId) {
            matched = true;
            break;
          }
        }
      }
      if (matched) break;
    }
    if (matched) {
      seen.add(row.graphId);
      out.push({
        graphId: row.graphId,
        ...(row.name === undefined || row.name === '' ? {} : { graphName: row.name }),
      });
    }
  }
  return out.sort((a, b) => a.graphId.localeCompare(b.graphId));
}

export function createSelfhostMcpServerStore(
  options: SelfhostMcpServerStoreOptions,
): SelfhostMcpServerStore {
  const { db } = options;

  const loadCredentials = async (
    workspaceId: string,
    serverIds?: readonly string[],
  ): Promise<Map<string, McpCredentialSlot[]>> => {
    const rows =
      serverIds === undefined
        ? await db
            .select()
            .from(mcpServerCredentials)
            .where(eq(mcpServerCredentials.workspaceId, workspaceId))
        : serverIds.length === 0
          ? []
          : await db
              .select()
              .from(mcpServerCredentials)
              .where(eq(mcpServerCredentials.workspaceId, workspaceId));
    const wanted = serverIds === undefined ? null : new Set(serverIds);
    const grouped = new Map<string, McpCredentialSlot[]>();
    for (const row of rows) {
      if (wanted !== null && !wanted.has(row.serverId)) continue;
      const list = grouped.get(row.serverId) ?? [];
      list.push(credentialSlotFromRow(row));
      grouped.set(row.serverId, list);
    }
    for (const list of grouped.values()) {
      list.sort((a, b) => a.slot.localeCompare(b.slot));
    }
    return grouped;
  };

  const rowById = async (workspaceId: string, serverId: string): Promise<ServerRow | null> => {
    const rows = await db
      .select()
      .from(mcpServers)
      .where(and(eq(mcpServers.workspaceId, workspaceId), eq(mcpServers.id, serverId)))
      .limit(1);
    return rows[0] ?? null;
  };

  const syncCredentials = async (
    workspaceId: string,
    serverId: string,
    refs: readonly McpCredentialSlot[],
  ): Promise<McpCredentialSlot[]> => {
    const existingRows = await db
      .select()
      .from(mcpServerCredentials)
      .where(
        and(
          eq(mcpServerCredentials.workspaceId, workspaceId),
          eq(mcpServerCredentials.serverId, serverId),
        ),
      );
    const existingBySlot = new Map(existingRows.map((row) => [row.slot, row] as const));
    const wantedSlots = new Set(refs.map((ref) => ref.slot as string));
    for (const row of existingRows) {
      if (!wantedSlots.has(row.slot)) {
        await db
          .delete(mcpServerCredentials)
          .where(
            and(
              eq(mcpServerCredentials.workspaceId, workspaceId),
              eq(mcpServerCredentials.serverId, serverId),
              eq(mcpServerCredentials.slot, row.slot),
            ),
          );
      }
    }
    const stored: McpCredentialSlot[] = [];
    const now = new Date();
    for (const ref of refs) {
      const existing = existingBySlot.get(ref.slot as string);
      const unchanged =
        existing !== undefined &&
        existing.kind === ref.kind &&
        (existing.envKey ?? undefined) === (ref.kind === 'env' ? ref.envKey : undefined) &&
        (existing.vaultId ?? undefined) === (ref.kind === 'vault' ? ref.vaultId : undefined);
      const nextVersion =
        existing === undefined
          ? Math.max(1, ref.version ?? 1)
          : unchanged
            ? existing.version
            : existing.version + 1;
      if (existing === undefined) {
        await db.insert(mcpServerCredentials).values({
          workspaceId,
          serverId,
          slot: ref.slot,
          kind: ref.kind,
          envKey: ref.kind === 'env' ? (ref.envKey ?? null) : null,
          vaultId: ref.kind === 'vault' ? (ref.vaultId ?? null) : null,
          version: nextVersion,
          updatedAt: now,
        });
      } else if (!unchanged) {
        await db
          .update(mcpServerCredentials)
          .set({
            kind: ref.kind,
            envKey: ref.kind === 'env' ? (ref.envKey ?? null) : null,
            vaultId: ref.kind === 'vault' ? (ref.vaultId ?? null) : null,
            version: nextVersion,
            updatedAt: now,
          })
          .where(
            and(
              eq(mcpServerCredentials.workspaceId, workspaceId),
              eq(mcpServerCredentials.serverId, serverId),
              eq(mcpServerCredentials.slot, ref.slot),
            ),
          );
      } else {
        // Same pointer: keep the existing version/updatedAt untouched.
        stored.push(credentialSlotFromRow(existing));
        continue;
      }
      stored.push({
        slot: ref.slot,
        kind: ref.kind,
        ...(ref.kind === 'env' && ref.envKey !== undefined ? { envKey: ref.envKey } : {}),
        ...(ref.kind === 'vault' ? { vaultId: ref.vaultId } : {}),
        version: nextVersion,
        updatedAt: now.toISOString(),
      });
    }
    stored.sort((a, b) => a.slot.localeCompare(b.slot));
    return stored;
  };

  return {
    async list(workspaceId: string, filter?: McpServerListFilter): Promise<McpServerRecord[]> {
      const rows = await db
        .select()
        .from(mcpServers)
        .where(eq(mcpServers.workspaceId, workspaceId))
        .orderBy(asc(mcpServers.name), asc(mcpServers.createdAt));
      const creds = await loadCredentials(
        workspaceId,
        rows.map((row) => row.id),
      );
      const query = filter?.query?.trim().toLowerCase() ?? '';
      return rows
        .filter((row) => filter?.scope === undefined || row.scope === filter.scope)
        .filter((row) => filter?.enabledOnly !== true || row.enabled)
        .filter(
          (row) =>
            query === '' ||
            row.name.toLowerCase().includes(query) ||
            (row.description ?? '').toLowerCase().includes(query),
        )
        .map((row) => mapRow(row, creds.get(row.id) ?? []));
    },

    async describe(workspaceId: string, serverId: string): Promise<McpServerRecord | null> {
      const row = await rowById(workspaceId, serverId);
      if (row === null) return null;
      const creds = await loadCredentials(workspaceId, [serverId]);
      return mapRow(row, creds.get(serverId) ?? []);
    },

    async put(
      workspaceId: string,
      serverId: string,
      patch: McpServerPatch,
      expectedVersion?: number,
    ): Promise<McpServerRecord> {
      if (typeof serverId !== 'string' || serverId.trim() === '') {
        throw new McpValidationError('MCP 服务器 id 不能为空。');
      }
      if (
        expectedVersion !== undefined &&
        (!Number.isInteger(expectedVersion) || expectedVersion < 0)
      ) {
        throw new McpValidationError('expectedVersion 必须是非负整数。');
      }
      const existing = await rowById(workspaceId, serverId);
      if (existing === null && expectedVersion !== undefined && expectedVersion !== 0) {
        throw new McpVersionConflictError(expectedVersion, 0);
      }
      if (existing !== null && expectedVersion !== undefined && existing.version !== expectedVersion) {
        throw new McpVersionConflictError(expectedVersion, existing.version);
      }

      const enabled = patch.enabled ?? existing?.enabled ?? true;
      if (typeof enabled !== 'boolean') {
        throw new McpValidationError('enabled 必须是布尔值。');
      }
      const existingConfig = existing === null ? null : (existing.config as McpServerConfig);
      let nextConfig: McpServerConfig;
      if (patch.config !== undefined) {
        nextConfig = configWithOAuthMetadata(
          normalizeConfig(patch.config, enabled),
          existingConfig,
        );
      } else if (existingConfig !== null) {
        nextConfig = { ...existingConfig, enabled } as McpServerConfig;
      } else {
        throw new McpValidationError('创建 MCP 服务器时必须提供 config。');
      }

      const nextName =
        patch.name !== undefined
          ? patch.name.trim()
          : existing === null
            ? ''
            : existing.name;
      if (nextName === '') throw new McpValidationError('MCP 服务器名称不能为空。');
      const nextDescription =
        patch.description === undefined
          ? (existing?.description ?? null)
          : patch.description === null
            ? null
            : patch.description.trim() === ''
              ? null
              : patch.description.trim();
      const nextScope: McpServerScope =
        patch.scope !== undefined
          ? patch.scope
          : existing === null
            ? 'workspace'
            : SCOPES.includes(existing.scope)
              ? existing.scope
              : 'workspace';
      if (!SCOPES.includes(nextScope)) {
        throw new McpValidationError(
          `scope 只能是 workspace / personal / team，当前为「${String(nextScope)}」。`,
        );
      }

      const now = new Date();
      const nextVersion = existing === null ? 1 : existing.version + 1;
      let saved: ServerRow;
      try {
        if (existing === null) {
          const inserted = await db
            .insert(mcpServers)
            .values({
              id: serverId,
              workspaceId,
              scope: nextScope,
              name: nextName,
              description: nextDescription,
              transport: nextConfig.transport as McpTransportKind,
              config: nextConfig,
              credentialRefs: [],
              enabled,
              version: nextVersion,
              createdAt: now,
              updatedAt: now,
            })
            .returning();
          const row = inserted[0];
          if (row === undefined) throw new McpValidationError('MCP 服务器创建失败。');
          saved = row;
        } else {
          const updated = await db
            .update(mcpServers)
            .set({
              scope: nextScope,
              name: nextName,
              description: nextDescription,
              transport: nextConfig.transport,
              config: nextConfig,
              enabled,
              version: nextVersion,
              updatedAt: now,
            })
            .where(and(eq(mcpServers.workspaceId, workspaceId), eq(mcpServers.id, serverId)))
            .returning();
          const row = updated[0];
          if (row === undefined) throw new McpNotFoundError('MCP 服务器不存在。', 'mcp_server_not_found');
          saved = row;
        }
      } catch (error) {
        if (isUniqueViolation(error)) throw new McpServerNameConflictError(nextName);
        throw error;
      }

      let credentialRefs: McpCredentialSlot[];
      if (patch.credentialRefs !== undefined) {
        const normalizedRefs = normalizeCredentialRefs(patch.credentialRefs);
        credentialRefs = await syncCredentials(workspaceId, serverId, normalizedRefs);
      } else {
        const creds = await loadCredentials(workspaceId, [serverId]);
        credentialRefs = creds.get(serverId) ?? [];
      }
      // Keep the jsonb mirror in `mcp_servers.credential_refs` in step with the pointer rows.
      const mirrored = await db
        .update(mcpServers)
        .set({ credentialRefs })
        .where(and(eq(mcpServers.workspaceId, workspaceId), eq(mcpServers.id, serverId)))
        .returning();
      if (mirrored[0] !== undefined) saved = mirrored[0];
      return mapRow(saved, credentialRefs);
    },

    async remove(workspaceId: string, serverId: string): Promise<void> {
      await db
        .delete(mcpServerCredentials)
        .where(
          and(
            eq(mcpServerCredentials.workspaceId, workspaceId),
            eq(mcpServerCredentials.serverId, serverId),
          ),
        );
      await db
        .delete(mcpTools)
        .where(and(eq(mcpTools.workspaceId, workspaceId), eq(mcpTools.serverId, serverId)));
      await db
        .delete(mcpServers)
        .where(and(eq(mcpServers.workspaceId, workspaceId), eq(mcpServers.id, serverId)));
    },

    async countReferences(workspaceId: string, serverId: string): Promise<McpServerReference[]> {
      const rows = (await db
        .select({ graphId: workflows.graphId, name: workflows.name, graph: workbenchDrafts.graph })
        .from(workflows)
        .leftJoin(
          workbenchDrafts,
          and(
            eq(workbenchDrafts.workspaceId, workflows.workspaceId),
            eq(workbenchDrafts.graphId, workflows.graphId),
          ),
        )
        .where(eq(workflows.workspaceId, workspaceId))) as ReferenceWorkflowRow[];
      return collectServerReferences(rows, serverId);
    },
  };
}
