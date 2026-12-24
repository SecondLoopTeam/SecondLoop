/**
 * Self-hosted MCP OAuth 2.1 support (Issue #89 WP1).
 *
 * Two parts:
 *
 * 1. `createSelfhostMcpOAuthStore` — persists the {@link McpOAuthStorePort} view. The token
 *    bundle itself lives encrypted in `SecretVaultPort` (`mcp.<uuid>`); only the connection
 *    metadata pointer (`connectionId` / `status` / `tokenVaultId` / `expiresAt`) is stored in
 *    `mcp_servers.config.oauthConnection` (non-sensitive), with the `oauth:access` pointer
 *    mirrored into `mcp_server_credentials`. No token text ever enters the database row.
 * 2. `createMcpOAuthClient` — the 100%-web PKCE sign-in flow: RFC 9728 protected-resource
 *    discovery → RFC 8414 authorization-server metadata → dynamic client registration (DCR
 *    fallback), authorization URL, code exchange, encrypted token storage, and automatic
 *    refresh. A refresh failure or missing/expired token marks the connection `needs-auth`.
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import type {
  McpCredentialSlot,
  McpHttpServerConfig,
  McpOAuthConnection,
  McpOAuthStatus,
  McpOAuthStorePort,
  McpServerRecord,
  SecretVaultPort,
} from '@secondloop/core';
import type { RepositoryDb } from '@secondloop/db';
import { mcpServerCredentials, mcpServers } from '@secondloop/db/schema';
import { McpNotFoundError, McpOAuthError } from './mcp-errors.js';
import { assertMcpUrlAllowed } from './mcp-url.js';

/* ------------------------------------------------------------------ persistent store */

export interface SelfhostMcpOAuthStoreOptions {
  db: RepositoryDb;
  /** Optional vault used to delete an orphaned token bundle when a connection is replaced/removed. */
  vault?: SecretVaultPort;
}

export interface SelfhostMcpOAuthStore extends McpOAuthStorePort {}

type ServerRow = typeof mcpServers.$inferSelect;
type CredentialRow = typeof mcpServerCredentials.$inferSelect;
const OAUTH_STATUSES: readonly McpOAuthStatus[] = ['authorized', 'needs-auth', 'expired'];

function asOAuthConnection(config: unknown): McpOAuthConnection | null {
  if (config === null || typeof config !== 'object' || Array.isArray(config)) return null;
  const raw = (config as Record<string, unknown>)['oauthConnection'];
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  if (typeof record['connectionId'] !== 'string' || record['connectionId'] === '') return null;
  if (typeof record['workspaceId'] !== 'string' || typeof record['serverId'] !== 'string') return null;
  const status = record['status'];
  if (typeof status !== 'string' || !OAUTH_STATUSES.includes(status as McpOAuthStatus)) return null;
  return {
    connectionId: record['connectionId'],
    workspaceId: record['workspaceId'],
    serverId: record['serverId'],
    status: status as McpOAuthStatus,
    ...(typeof record['tokenVaultId'] === 'string' && record['tokenVaultId'] !== ''
      ? { tokenVaultId: record['tokenVaultId'] }
      : {}),
    ...(typeof record['expiresAt'] === 'string' && record['expiresAt'] !== ''
      ? { expiresAt: record['expiresAt'] }
      : {}),
    ...(typeof record['updatedAt'] === 'string' && record['updatedAt'] !== ''
      ? { updatedAt: record['updatedAt'] }
      : {}),
  };
}

function mirrorSlot(
  existing: readonly McpCredentialSlot[],
  tokenVaultId: string | undefined,
): McpCredentialSlot[] {
  const others = existing.filter((slot) => !slot.slot.startsWith('oauth:'));
  if (tokenVaultId === undefined || tokenVaultId === '') return others;
  const slot: McpCredentialSlot = {
    slot: 'oauth:access',
    kind: 'vault',
    vaultId: tokenVaultId,
    version: 1,
    updatedAt: new Date().toISOString(),
  };
  return [...others, slot].sort((a, b) => a.slot.localeCompare(b.slot));
}

export function createSelfhostMcpOAuthStore(
  options: SelfhostMcpOAuthStoreOptions,
): SelfhostMcpOAuthStore {
  const { db, vault } = options;
  const cleanupVault = async (workspaceId: string, vaultId: string | undefined): Promise<void> => {
    if (vault === undefined || vaultId === undefined || vaultId === '') return;
    await vault.delete(workspaceId, vaultId).catch(() => undefined);
  };

  const rowsById = async (workspaceId: string): Promise<ServerRow[]> =>
    db.select().from(mcpServers).where(eq(mcpServers.workspaceId, workspaceId));

  const findRowByConnection = async (
    workspaceId: string,
    connectionId: string,
  ): Promise<{ row: ServerRow; connection: McpOAuthConnection } | null> => {
    const rows = await rowsById(workspaceId);
    for (const row of rows) {
      const connection = asOAuthConnection(row.config);
      if (connection !== null && connection.connectionId === connectionId) {
        return { row, connection };
      }
    }
    return null;
  };

  const upsertOAuthSlot = async (
    workspaceId: string,
    serverId: string,
    tokenVaultId: string | undefined,
  ): Promise<void> => {
    if (tokenVaultId === undefined || tokenVaultId === '') {
      await db
        .delete(mcpServerCredentials)
        .where(
          and(
            eq(mcpServerCredentials.workspaceId, workspaceId),
            eq(mcpServerCredentials.serverId, serverId),
            eq(mcpServerCredentials.slot, 'oauth:access'),
          ),
        );
      return;
    }
    const existing = (await db
      .select()
      .from(mcpServerCredentials)
      .where(
        and(
          eq(mcpServerCredentials.workspaceId, workspaceId),
          eq(mcpServerCredentials.serverId, serverId),
          eq(mcpServerCredentials.slot, 'oauth:access'),
        ),
      )
      .limit(1)) as CredentialRow[];
    const current = existing[0];
    if (current === undefined) {
      await db.insert(mcpServerCredentials).values({
        workspaceId,
        serverId,
        slot: 'oauth:access',
        kind: 'vault',
        vaultId: tokenVaultId,
        version: 1,
        updatedAt: new Date(),
      });
    } else if (current.vaultId !== tokenVaultId || current.kind !== 'vault') {
      await db
        .update(mcpServerCredentials)
        .set({ kind: 'vault', vaultId: tokenVaultId, version: current.version + 1, updatedAt: new Date() })
        .where(
          and(
            eq(mcpServerCredentials.workspaceId, workspaceId),
            eq(mcpServerCredentials.serverId, serverId),
            eq(mcpServerCredentials.slot, 'oauth:access'),
          ),
        );
    }
  };

  return {
    async describe(workspaceId: string, connectionId: string): Promise<McpOAuthConnection | null> {
      const found = await findRowByConnection(workspaceId, connectionId);
      return found?.connection ?? null;
    },

    async save(connection: McpOAuthConnection): Promise<void> {
      const rows = await db
        .select()
        .from(mcpServers)
        .where(
          and(eq(mcpServers.workspaceId, connection.workspaceId), eq(mcpServers.id, connection.serverId)),
        )
        .limit(1);
      const row = rows[0];
      if (row === undefined) {
        throw new McpOAuthError('关联的 MCP 服务器不存在，无法保存授权。', 'mcp_oauth_server_not_found', 404);
      }
      const configRecord =
        row.config !== null && typeof row.config === 'object' && !Array.isArray(row.config)
          ? (row.config as unknown as Record<string, unknown>)
          : {};
      const previousConnection = asOAuthConnection(row.config);
      const nextConfig: Record<string, unknown> = {
        ...configRecord,
        oauthConnectionId: connection.connectionId,
        oauthConnection: connection,
      };
      const credentialRefs = mirrorSlot(
        Array.isArray(row.credentialRefs) ? row.credentialRefs : [],
        connection.tokenVaultId,
      );
      await db
        .update(mcpServers)
        .set({
          config: nextConfig as unknown as McpServerRecord['config'],
          credentialRefs,
          updatedAt: new Date(),
        })
        .where(and(eq(mcpServers.workspaceId, connection.workspaceId), eq(mcpServers.id, connection.serverId)));
      await upsertOAuthSlot(connection.workspaceId, connection.serverId, connection.tokenVaultId);
      if (
        previousConnection !== null &&
        previousConnection.tokenVaultId !== undefined &&
        previousConnection.tokenVaultId !== connection.tokenVaultId
      ) {
        await cleanupVault(connection.workspaceId, previousConnection.tokenVaultId);
      }
    },

    async markStatus(
      workspaceId: string,
      connectionId: string,
      status: McpOAuthStatus,
    ): Promise<void> {
      const found = await findRowByConnection(workspaceId, connectionId);
      if (found === null) {
        throw new McpNotFoundError('OAuth 授权连接不存在。', 'mcp_oauth_connection_not_found');
      }
      const configRecord = found.row.config as unknown as Record<string, unknown>;
      const nextConfig: Record<string, unknown> = {
        ...configRecord,
        oauthConnection: {
          ...found.connection,
          status,
          updatedAt: new Date().toISOString(),
        },
      };
      await db
        .update(mcpServers)
        .set({
          config: nextConfig as unknown as McpServerRecord['config'],
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(mcpServers.workspaceId, workspaceId),
            eq(mcpServers.id, found.row.id),
          ),
        );
    },

    async remove(workspaceId: string, connectionId: string): Promise<void> {
      const found = await findRowByConnection(workspaceId, connectionId);
      if (found === null) return;
      const configRecord = { ...(found.row.config as unknown as Record<string, unknown>) };
      delete configRecord['oauthConnection'];
      if (configRecord['oauthConnectionId'] === connectionId) {
        delete configRecord['oauthConnectionId'];
      }
      const credentialRefs = (Array.isArray(found.row.credentialRefs)
        ? found.row.credentialRefs
        : []
      ).filter((slot) => !slot.slot.startsWith('oauth:'));
      await db
        .update(mcpServers)
        .set({
          config: configRecord as unknown as McpServerRecord['config'],
          credentialRefs,
          updatedAt: new Date(),
        })
        .where(
          and(eq(mcpServers.workspaceId, workspaceId), eq(mcpServers.id, found.row.id)),
        );
      await upsertOAuthSlot(workspaceId, found.row.id, undefined);
      await cleanupVault(workspaceId, found.connection.tokenVaultId);
    },
  };
}

/* ------------------------------------------------------------------ OAuth 2.1 web flow */

interface OAuthMetadata {
  issuer?: string;
  authorization_endpoint: string;
  token_endpoint: string;
  registration_endpoint?: string;
  scopes_supported?: string[];
  token_endpoint_auth_methods_supported?: string[];
}

interface PendingSignIn {
  workspaceId: string;
  serverId: string;
  connectionId: string;
  redirectUri: string;
  state: string;
  verifier: string;
  tokenEndpoint: string;
  clientId: string;
  clientSecret?: string;
  expiresAt: number;
}

interface TokenBundle {
  access_token: string;
  refresh_token?: string;
  token_type?: string;
  scope?: string;
  expires_at?: number;
  token_endpoint: string;
  client_id: string;
  client_secret?: string;
}

export interface McpOAuthClientOptions {
  vault: SecretVaultPort;
  store: McpOAuthStorePort;
  fetch?: typeof fetch;
  blockedPorts?: readonly number[];
  now?: () => number;
  /** Overrides the default 10-minute pending sign-in lifetime (tests). */
  pendingTtlMs?: number;
}

export interface McpOAuthStartInput {
  workspaceId: string;
  server: McpServerRecord;
  redirectUri: string;
}

export interface McpOAuthStartResult {
  authorizationUrl: string;
  state: string;
  connectionId: string;
}

export interface McpOAuthClient {
  start(input: McpOAuthStartInput): Promise<McpOAuthStartResult>;
  complete(input: {
    workspaceId?: string;
    serverId?: string;
    code: string;
    state: string;
  }): Promise<McpOAuthConnection>;
  resolveAuthorizationHeader(server: McpServerRecord): Promise<string | null>;
  markNeedsAuth(server: McpServerRecord): Promise<void>;
}

function base64Url(buffer: Buffer): string {
  return buffer.toString('base64').replace(/\+/gu, '-').replace(/\//gu, '_').replace(/=+$/u, '');
}

function pkcePair(): { verifier: string; challenge: string } {
  const verifier = base64Url(randomBytes(32));
  const challenge = base64Url(createHash('sha256').update(verifier).digest());
  return { verifier, challenge };
}

function describeErrorBody(body: unknown): string {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return '';
  const record = body as Record<string, unknown>;
  const error = typeof record['error'] === 'string' ? record['error'] : '';
  const description = typeof record['error_description'] === 'string' ? record['error_description'] : '';
  return [error, description].filter((part) => part !== '').join(': ').slice(0, 200);
}

function validMetadata(value: unknown): OAuthMetadata | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (
    typeof record['authorization_endpoint'] !== 'string' ||
    typeof record['token_endpoint'] !== 'string'
  ) {
    return null;
  }
  return {
    ...(typeof record['issuer'] === 'string' ? { issuer: record['issuer'] } : {}),
    authorization_endpoint: record['authorization_endpoint'],
    token_endpoint: record['token_endpoint'],
    ...(typeof record['registration_endpoint'] === 'string'
      ? { registration_endpoint: record['registration_endpoint'] }
      : {}),
    ...(Array.isArray(record['scopes_supported'])
      ? {
          scopes_supported: record['scopes_supported'].filter(
            (entry): entry is string => typeof entry === 'string',
          ),
        }
      : {}),
    ...(Array.isArray(record['token_endpoint_auth_methods_supported'])
      ? {
          token_endpoint_auth_methods_supported:
            record['token_endpoint_auth_methods_supported'].filter(
              (entry): entry is string => typeof entry === 'string',
            ),
        }
      : {}),
  };
}

export function createMcpOAuthClient(options: McpOAuthClientOptions): McpOAuthClient {
  const { vault, store } = options;
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const now = options.now ?? Date.now;
  const pendingTtlMs = options.pendingTtlMs ?? 10 * 60 * 1000;
  const pending = new Map<string, PendingSignIn>();
  /**
   * Single-flight refresh per `(workspace, server)` (Issue #93). A rotating refresh token is
   * invalidated by its first use, so two concurrent tool calls of one expired server must
   * share one refresh instead of racing and leaving the connection needs-auth.
   */
  const refreshInFlight = new Map<string, Promise<string>>();

  const prunePending = (): void => {
    const at = now();
    for (const [state, entry] of pending) {
      if (entry.expiresAt <= at) pending.delete(state);
    }
  };

  const fetchJson = async (
    url: string,
    init: RequestInit,
    context: string,
  ): Promise<{ status: number; ok: boolean; body: unknown; text: string }> => {
    await assertMcpUrlAllowed(url, {
      ...(options.blockedPorts === undefined ? {} : { blockedPorts: options.blockedPorts }),
    });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15_000);
    timer.unref?.();
    let response: Response;
    try {
      response = await fetchImpl(url, {
        ...init,
        signal: controller.signal,
        redirect: 'error',
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new McpOAuthError(
        `${context}失败：无法连接 ${new URL(url).origin}（${message}）`,
        'mcp_oauth_network_failed',
        502,
      );
    } finally {
      clearTimeout(timer);
    }
    const text = await response.text().catch(() => '');
    let body: unknown = null;
    if (text.trim() !== '') {
      try {
        body = JSON.parse(text);
      } catch {
        body = null;
      }
    }
    return { status: response.status, ok: response.ok, body, text };
  };

  const discoverMetadata = async (serverUrl: string): Promise<OAuthMetadata> => {
    const resourceUrl = new URL(serverUrl);
    const pathSuffix =
      resourceUrl.pathname === '/' ? '' : resourceUrl.pathname.replace(/\/$/u, '');
    const resourceCandidates = [
      `${resourceUrl.origin}/.well-known/oauth-protected-resource${pathSuffix}`,
      `${resourceUrl.origin}/.well-known/oauth-protected-resource`,
    ];
    let authorizationServers: string[] = [];
    for (const candidate of resourceCandidates) {
      try {
        const response = await fetchJson(candidate, { method: 'GET', headers: { Accept: 'application/json' } }, '读取 OAuth 受保护资源元数据');
        if (response.ok && response.body !== null) {
          const record = response.body as Record<string, unknown>;
          if (Array.isArray(record['authorization_servers'])) {
            authorizationServers = record['authorization_servers'].filter(
              (entry): entry is string => typeof entry === 'string' && entry.trim() !== '',
            );
          }
          const direct = validMetadata(response.body);
          if (direct !== null) return direct;
          break;
        }
      } catch {
        // Fall through to the next candidate / derive the issuer from the server URL.
      }
    }

    const issuerCandidates =
      authorizationServers.length > 0 ? authorizationServers : [resourceUrl.origin];
    for (const issuer of issuerCandidates) {
      let issuerUrl: URL;
      try {
        issuerUrl = new URL(issuer);
      } catch {
        continue;
      }
      const issuerPath = issuerUrl.pathname === '/' ? '' : issuerUrl.pathname.replace(/\/$/u, '');
      const metadataCandidates = [
        `${issuerUrl.origin}/.well-known/oauth-authorization-server${issuerPath}`,
        `${issuerUrl.origin}/.well-known/openid-configuration${issuerPath}`,
        `${issuerUrl.origin}/.well-known/oauth-authorization-server`,
        `${issuerUrl.origin}/.well-known/openid-configuration`,
      ];
      for (const candidate of metadataCandidates) {
        try {
          const response = await fetchJson(candidate, { method: 'GET', headers: { Accept: 'application/json' } }, '读取 OAuth 授权服务器元数据');
          if (response.ok) {
            const metadata = validMetadata(response.body);
            if (metadata !== null) return metadata;
          }
        } catch {
          // try the next well-known candidate
        }
      }
    }
    throw new McpOAuthError(
      '无法发现该 MCP 服务器的 OAuth 2.1 授权服务器元数据（RFC9728 / RFC8414），请确认服务器支持 OAuth 授权。',
      'mcp_oauth_discovery_failed',
      400,
    );
  };

  const registerClient = async (
    metadata: OAuthMetadata,
    redirectUri: string,
  ): Promise<{ clientId: string; clientSecret?: string }> => {
    if (metadata.registration_endpoint === undefined || metadata.registration_endpoint === '') {
      throw new McpOAuthError(
        '该 OAuth 授权服务器不支持动态客户端注册（DCR），当前版本无法自动完成网页授权。',
        'mcp_oauth_dcr_unsupported',
        400,
      );
    }
    const methods = metadata.token_endpoint_auth_methods_supported ?? [];
    const authMethod =
      methods.length === 0 || methods.includes('none')
        ? 'none'
        : methods.includes('client_secret_post')
          ? 'client_secret_post'
          : 'none';
    const response = await fetchJson(
      metadata.registration_endpoint,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({
          client_name: 'SecondLoop MCP Client',
          redirect_uris: [redirectUri],
          grant_types: ['authorization_code', 'refresh_token'],
          response_types: ['code'],
          token_endpoint_auth_method: authMethod,
        }),
      },
      'OAuth 动态客户端注册',
    );
    if (!response.ok) {
      throw new McpOAuthError(
        `OAuth 动态客户端注册失败（HTTP ${String(response.status)}）${describeErrorBody(response.body) === '' ? '' : `：${describeErrorBody(response.body)}`}`,
        'mcp_oauth_dcr_failed',
        400,
      );
    }
    const record = response.body as Record<string, unknown> | null;
    const clientId = typeof record?.['client_id'] === 'string' ? record['client_id'] : '';
    if (clientId === '') {
      throw new McpOAuthError('OAuth 动态客户端注册响应缺少 client_id。', 'mcp_oauth_dcr_failed', 400);
    }
    const clientSecret = typeof record?.['client_secret'] === 'string' ? record['client_secret'] : undefined;
    return { clientId, ...(clientSecret === undefined || clientSecret === '' ? {} : { clientSecret }) };
  };

  const exchangeToken = async (
    tokenEndpoint: string,
    body: URLSearchParams,
    context: string,
  ): Promise<Record<string, unknown>> => {
    const response = await fetchJson(
      tokenEndpoint,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json',
        },
        body: body.toString(),
      },
      context,
    );
    if (!response.ok) {
      const detail = describeErrorBody(response.body);
      throw new McpOAuthError(
        `${context}失败（HTTP ${String(response.status)}）${detail === '' ? '' : `：${detail}`}`,
        'mcp_oauth_token_failed',
        400,
      );
    }
    if (response.body === null || typeof response.body !== 'object' || Array.isArray(response.body)) {
      throw new McpOAuthError(`${context}失败：令牌响应不是合法 JSON。`, 'mcp_oauth_token_failed', 400);
    }
    return response.body as Record<string, unknown>;
  };

  const readBundle = async (
    workspaceId: string,
    tokenVaultId: string,
  ): Promise<TokenBundle | null> => {
    const raw = await vault.get(workspaceId, tokenVaultId);
    if (raw === null) return null;
    try {
      const parsed = JSON.parse(raw) as Partial<TokenBundle>;
      if (typeof parsed.access_token !== 'string' || parsed.access_token === '') return null;
      return {
        access_token: parsed.access_token,
        ...(typeof parsed.refresh_token === 'string' ? { refresh_token: parsed.refresh_token } : {}),
        ...(typeof parsed.token_type === 'string' ? { token_type: parsed.token_type } : {}),
        ...(typeof parsed.scope === 'string' ? { scope: parsed.scope } : {}),
        ...(typeof parsed.expires_at === 'number' ? { expires_at: parsed.expires_at } : {}),
        ...(typeof parsed.token_endpoint === 'string' ? { token_endpoint: parsed.token_endpoint } : {}),
        ...(typeof parsed.client_id === 'string' ? { client_id: parsed.client_id } : {}),
        ...(typeof parsed.client_secret === 'string' ? { client_secret: parsed.client_secret } : {}),
      } as TokenBundle;
    } catch {
      return null;
    }
  };

  const markNeedsAuth = async (server: McpServerRecord): Promise<void> => {
    const config = server.config;
    if (config.transport === 'stdio' || config.oauthConnectionId === undefined) return;
    await store.markStatus(server.workspaceId, config.oauthConnectionId, 'needs-auth').catch(() => undefined);
  };

  return {
    async start({ workspaceId, server, redirectUri }): Promise<McpOAuthStartResult> {
      const config = server.config;
      if (config.transport === 'stdio') {
        throw new McpOAuthError('本地命令型（stdio）MCP 服务器不支持 OAuth 网页授权。', 'mcp_oauth_stdio_unsupported', 400);
      }
      if (server.workspaceId !== workspaceId) {
        throw new McpOAuthError('MCP 服务器不属于当前工作区。', 'mcp_oauth_workspace_mismatch', 403);
      }
      try {
        new URL(redirectUri);
      } catch {
        throw new McpOAuthError('OAuth 回调地址无效。', 'mcp_oauth_redirect_invalid', 400);
      }
      prunePending();
      const metadata = await discoverMetadata(config.url);
      await assertMcpUrlAllowed(metadata.authorization_endpoint, {
        ...(options.blockedPorts === undefined ? {} : { blockedPorts: options.blockedPorts }),
      });
      await assertMcpUrlAllowed(metadata.token_endpoint, {
        ...(options.blockedPorts === undefined ? {} : { blockedPorts: options.blockedPorts }),
      });
      const registration = await registerClient(metadata, redirectUri);
      const { verifier, challenge } = pkcePair();
      const state = base64Url(randomBytes(18));
      const connectionId = `oauth-${randomUUID()}`;
      let authorizationUrl: URL;
      try {
        authorizationUrl = new URL(metadata.authorization_endpoint);
      } catch {
        throw new McpOAuthError('OAuth 授权地址无效。', 'mcp_oauth_discovery_failed', 400);
      }
      authorizationUrl.searchParams.set('response_type', 'code');
      authorizationUrl.searchParams.set('client_id', registration.clientId);
      authorizationUrl.searchParams.set('redirect_uri', redirectUri);
      authorizationUrl.searchParams.set('state', state);
      authorizationUrl.searchParams.set('code_challenge', challenge);
      authorizationUrl.searchParams.set('code_challenge_method', 'S256');
      pending.set(state, {
        workspaceId,
        serverId: server.id,
        connectionId,
        redirectUri,
        state,
        verifier,
        tokenEndpoint: metadata.token_endpoint,
        clientId: registration.clientId,
        ...(registration.clientSecret === undefined ? {} : { clientSecret: registration.clientSecret }),
        expiresAt: now() + pendingTtlMs,
      });
      return { authorizationUrl: authorizationUrl.href, state, connectionId };
    },

    async complete({ workspaceId, serverId, code, state }): Promise<McpOAuthConnection> {
      if (typeof code !== 'string' || code.trim() === '' || typeof state !== 'string' || state === '') {
        throw new McpOAuthError('OAuth 回调缺少授权码 code 或状态 state。', 'mcp_oauth_callback_invalid', 400);
      }
      prunePending();
      const entry = pending.get(state);
      if (entry === undefined) {
        throw new McpOAuthError('OAuth 授权状态无效或已过期，请重新发起授权。', 'mcp_oauth_state_invalid', 400);
      }
      if (
        (workspaceId !== undefined && entry.workspaceId !== workspaceId) ||
        (serverId !== undefined && entry.serverId !== serverId)
      ) {
        throw new McpOAuthError('OAuth 授权状态与当前服务器不匹配，请重新发起授权。', 'mcp_oauth_state_invalid', 400);
      }
      // One-time state: consume before the exchange so a provider retry cannot replay it.
      pending.delete(state);
      const targetWorkspaceId = entry.workspaceId;
      const targetServerId = entry.serverId;
      const form = new URLSearchParams({
        grant_type: 'authorization_code',
        code: code.trim(),
        redirect_uri: entry.redirectUri,
        client_id: entry.clientId,
        code_verifier: entry.verifier,
      });
      if (entry.clientSecret !== undefined) form.set('client_secret', entry.clientSecret);
      const tokenResponse = await exchangeToken(entry.tokenEndpoint, form, 'OAuth 换取令牌');
      const accessToken =
        typeof tokenResponse['access_token'] === 'string' ? tokenResponse['access_token'] : '';
      if (accessToken === '') {
        throw new McpOAuthError('OAuth 换取令牌失败：响应缺少 access_token。', 'mcp_oauth_token_failed', 400);
      }
      const refreshToken =
        typeof tokenResponse['refresh_token'] === 'string' ? tokenResponse['refresh_token'] : undefined;
      const expiresIn =
        typeof tokenResponse['expires_in'] === 'number' && Number.isFinite(tokenResponse['expires_in'])
          ? tokenResponse['expires_in']
          : undefined;
      const expiresAtMs = expiresIn === undefined ? undefined : now() + expiresIn * 1000;
      const bundle: TokenBundle = {
        access_token: accessToken,
        ...(refreshToken === undefined ? {} : { refresh_token: refreshToken }),
        ...(typeof tokenResponse['token_type'] === 'string'
          ? { token_type: tokenResponse['token_type'] }
          : {}),
        ...(typeof tokenResponse['scope'] === 'string' ? { scope: tokenResponse['scope'] } : {}),
        ...(expiresAtMs === undefined ? {} : { expires_at: expiresAtMs }),
        token_endpoint: entry.tokenEndpoint,
        client_id: entry.clientId,
        ...(entry.clientSecret === undefined ? {} : { client_secret: entry.clientSecret }),
      };
      const tokenVaultId = `mcp.${randomUUID()}`;
      await vault.put({ workspaceId: targetWorkspaceId, vaultId: tokenVaultId, value: JSON.stringify(bundle) });
      const connection: McpOAuthConnection = {
        connectionId: entry.connectionId,
        workspaceId: targetWorkspaceId,
        serverId: targetServerId,
        status: 'authorized',
        tokenVaultId,
        ...(expiresAtMs === undefined ? {} : { expiresAt: new Date(expiresAtMs).toISOString() }),
        updatedAt: new Date(now()).toISOString(),
      };
      await store.save(connection);
      return connection;
    },

    async resolveAuthorizationHeader(server: McpServerRecord): Promise<string | null> {
      const config = server.config;
      if (config.transport === 'stdio' || config.oauthConnectionId === undefined) return null;
      const connectionId = config.oauthConnectionId;
      const refreshKey = `${server.workspaceId}\u0000${server.id}`;
      // Single-flight first: a refresh already running for this server is the freshest
      // authority, so entering callers join it before reading a stale rotating token.
      const inFlightAtEntry = refreshInFlight.get(refreshKey);
      if (inFlightAtEntry !== undefined) return inFlightAtEntry;
      const connection = await store.describe(server.workspaceId, connectionId);
      if (connection === null) {
        throw new McpOAuthError(
          '该 MCP 服务器尚未完成 OAuth 授权，请在设置中心点击「网页授权登录」。',
          'mcp_oauth_needs_auth',
          401,
        );
      }
      if (connection.status === 'needs-auth') {
        throw new McpOAuthError(
          'OAuth 授权已失效，请在设置中心重新完成网页授权。',
          'mcp_oauth_needs_auth',
          401,
        );
      }
      if (connection.tokenVaultId === undefined) {
        await store.markStatus(server.workspaceId, connectionId, 'needs-auth').catch(() => undefined);
        throw new McpOAuthError(
          'OAuth 授权缺少令牌记录，请在设置中心重新完成网页授权。',
          'mcp_oauth_needs_auth',
          401,
        );
      }
      const tokenVaultId = connection.tokenVaultId;
      const bundle = await readBundle(server.workspaceId, tokenVaultId);
      if (bundle === null) {
        await store.markStatus(server.workspaceId, connectionId, 'needs-auth').catch(() => undefined);
        throw new McpOAuthError(
          'OAuth 令牌无法读取或已损坏，请在设置中心重新完成网页授权。',
          'mcp_oauth_needs_auth',
          401,
        );
      }
      const currentMs = now();
      const expired =
        connection.status === 'expired' ||
        (bundle.expires_at !== undefined && bundle.expires_at <= currentMs + 5000);
      if (!expired) return bundle.access_token;

      // Re-check after the async reads: another caller may have started (or already finished)
      // a refresh while this caller was reading the old bundle.
      const existingRefresh = refreshInFlight.get(refreshKey);
      if (existingRefresh !== undefined) return existingRefresh;

      let refreshTask: Promise<string> | undefined;
      refreshTask = (async (): Promise<string> => {
        // Yield once before the first await so `finally` can never run before the caller has
        // stored this promise in refreshInFlight (theoretical sync-throw window).
        await Promise.resolve();
        try {
          // Double-checked re-read against store/vault: if a concurrent refresh completed
          // between this caller's first read and the slot registration, return its fresh
          // access token instead of reusing the rotated (now invalid) refresh_token.
          const latestConnection = await store.describe(server.workspaceId, connectionId);
          const activeConnection = latestConnection ?? connection;
          if (activeConnection.status === 'needs-auth') {
            throw new McpOAuthError(
              'OAuth 授权已失效，请在设置中心重新完成网页授权。',
              'mcp_oauth_needs_auth',
              401,
            );
          }
          const activeTokenVaultId = activeConnection.tokenVaultId ?? tokenVaultId;
          const latestBundle = (await readBundle(server.workspaceId, activeTokenVaultId)) ?? bundle;
          const refreshAt = now();
          if (
            activeConnection.status === 'authorized' &&
            (latestBundle.expires_at === undefined ||
              latestBundle.expires_at > refreshAt + 5000)
          ) {
            return latestBundle.access_token;
          }
          if (
            latestBundle.refresh_token !== undefined &&
            latestBundle.refresh_token !== '' &&
            latestBundle.token_endpoint !== undefined &&
            latestBundle.client_id !== undefined
          ) {
            try {
              const form = new URLSearchParams({
                grant_type: 'refresh_token',
                refresh_token: latestBundle.refresh_token,
                client_id: latestBundle.client_id,
              });
              if (latestBundle.client_secret !== undefined) {
                form.set('client_secret', latestBundle.client_secret);
              }
              const refreshed = await exchangeToken(
                latestBundle.token_endpoint,
                form,
                'OAuth 刷新令牌',
              );
              const nextAccess =
                typeof refreshed['access_token'] === 'string' ? refreshed['access_token'] : '';
              if (nextAccess === '') {
                throw new McpOAuthError(
                  'OAuth 刷新令牌失败：响应缺少 access_token。',
                  'mcp_oauth_refresh_failed',
                  401,
                );
              }
              const nextRefresh =
                typeof refreshed['refresh_token'] === 'string' &&
                refreshed['refresh_token'] !== ''
                  ? refreshed['refresh_token']
                  : latestBundle.refresh_token;
              const expiresIn =
                typeof refreshed['expires_in'] === 'number' &&
                Number.isFinite(refreshed['expires_in'])
                  ? refreshed['expires_in']
                  : undefined;
              const nextExpiresAt = expiresIn === undefined ? undefined : refreshAt + expiresIn * 1000;
              const nextBundle: TokenBundle = {
                ...latestBundle,
                access_token: nextAccess,
                refresh_token: nextRefresh,
                ...(nextExpiresAt === undefined ? {} : { expires_at: nextExpiresAt }),
                ...(typeof refreshed['scope'] === 'string' ? { scope: refreshed['scope'] } : {}),
              };
              await vault.put({
                workspaceId: server.workspaceId,
                vaultId: activeTokenVaultId,
                value: JSON.stringify(nextBundle),
              });
              await store.save({
                ...activeConnection,
                status: 'authorized',
                ...(nextExpiresAt === undefined
                  ? {}
                  : { expiresAt: new Date(nextExpiresAt).toISOString() }),
                updatedAt: new Date(refreshAt).toISOString(),
              });
              return nextAccess;
            } catch (error) {
              await store
                .markStatus(server.workspaceId, connectionId, 'needs-auth')
                .catch(() => undefined);
              const message = error instanceof Error ? error.message : String(error);
              throw new McpOAuthError(
                `OAuth 自动续期失败，请在设置中心重新授权（${message}）。`,
                'mcp_oauth_refresh_failed',
                401,
              );
            }
          }
          await store
            .markStatus(server.workspaceId, connectionId, 'needs-auth')
            .catch(() => undefined);
          throw new McpOAuthError(
            'OAuth 授权已过期，请在设置中心重新完成网页授权。',
            'mcp_oauth_expired',
            401,
          );
        } finally {
          if (refreshInFlight.get(refreshKey) === refreshTask) {
            refreshInFlight.delete(refreshKey);
          }
        }
      })();
      refreshInFlight.set(refreshKey, refreshTask);
      return refreshTask;
    },

    markNeedsAuth,
  };
}
