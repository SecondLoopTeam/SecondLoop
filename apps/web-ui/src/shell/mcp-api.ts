import type {
  CredentialRef,
  McpCredentialSlot,
  McpCredentialSlotKey,
  McpServerConfig,
  McpServerScope,
  McpTransportKind,
} from '@secondloop/core';
import { operatorToken } from '../api.js';

/**
 * The MCP settings HTTP client (Issue #89 WP3).
 *
 * Kept in its own module (like `model-center/api.ts`) so the settings-centre tests can mock
 * exactly this surface. Every path matches WP1's `apps/selfhost-server/src/mcp-routes.ts`.
 * Errors are normalised into Chinese lines: the routes put the human message in `error`
 * when they carry a `code`, and spread the 409 details (`affectedWorkflows`) at the top level.
 */

const BASE = '/api';

export interface McpAuthorizationView {
  connectionId: string;
  status: 'authorized' | 'needs-auth' | 'expired';
  expiresAt?: string;
  updatedAt?: string;
}

export interface McpServerView {
  id: string;
  workspaceId: string;
  scope: McpServerScope;
  name: string;
  description?: string;
  transport: McpTransportKind;
  config: McpServerConfig;
  credentialRefs: McpCredentialSlot[];
  enabled: boolean;
  version: number;
  createdAt?: string;
  updatedAt?: string;
  toolCount: { total: number; enabled: number };
  authorization: McpAuthorizationView | null;
  status: string;
}

export interface McpToolView {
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

export interface McpTestResponse {
  ok: boolean;
  durationMs: number;
  tools: McpToolView[];
  status: string;
  reason?: string;
}

export interface McpServerReferenceView {
  graphId: string;
  graphName?: string;
}

export interface McpServerWriteBody {
  name: string;
  description?: string | null;
  scope?: McpServerScope;
  config: McpServerConfig;
  credentialRefs?: McpCredentialSlot[];
  enabled?: boolean;
  expectedVersion?: number;
}

export interface McpPatchResponse {
  server: McpServerView;
  warning?: string;
  affectedWorkflows?: McpServerReferenceView[];
}

export interface McpImportPreviewServerView {
  name: string;
  transport: McpTransportKind;
  description?: string;
  url?: string;
  command?: string;
  args?: string[];
  envKeys: string[];
  headerNames: string[];
  hasSensitiveValues: boolean;
  conflict: boolean;
  existingServerId?: string;
}

export interface McpImportPreviewView {
  servers: McpImportPreviewServerView[];
  total: number;
  conflicts: number;
}

export interface McpImportAppliedEntryView {
  serverId: string;
  name: string;
  originalName: string;
  action: 'created' | 'overwritten' | 'renamed';
}

export interface McpImportApplyResultView {
  ok: true;
  imported: McpImportAppliedEntryView[];
  skipped: Array<{ name: string; reason: string }>;
}

export interface McpOAuthStartView {
  authorizationUrl: string;
  state: string;
  redirectUri: string;
}

/** A failed MCP request. `status === 0` means the request never reached the server. */
export class McpHttpError extends Error {
  readonly status: number;
  readonly code: string | undefined;
  readonly affectedWorkflows: McpServerReferenceView[];

  constructor(
    status: number,
    code: string | undefined,
    message: string,
    affectedWorkflows: McpServerReferenceView[] = [],
  ) {
    super(message);
    this.name = 'McpHttpError';
    this.status = status;
    this.code = code;
    this.affectedWorkflows = affectedWorkflows;
  }
}

function authHeaders(json: boolean): HeadersInit {
  const token = operatorToken();
  return {
    ...(json ? { 'content-type': 'application/json' } : {}),
    ...(token.length === 0 ? {} : { authorization: `Bearer ${token}` }),
  };
}

function statusMessageZh(status: number): string {
  if (status === 401) return '登录已失效，请刷新页面后重试';
  if (status === 403) return '没有权限执行此操作';
  if (status === 404) return '请求的资源不存在';
  if (status === 409) return '操作与当前状态冲突，请刷新后重试';
  if (status === 413) return '提交内容过大，请精简后重试';
  if (status === 429) return '请求过于频繁，请稍后再试';
  if (status >= 500) return '服务暂时不可用，请稍后重试';
  return '请求失败，请重试';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parseReferences(value: unknown): McpServerReferenceView[] {
  if (!Array.isArray(value)) return [];
  const out: McpServerReferenceView[] = [];
  for (const entry of value) {
    if (!isRecord(entry) || typeof entry['graphId'] !== 'string') continue;
    out.push({
      graphId: entry['graphId'],
      ...(typeof entry['graphName'] === 'string' && entry['graphName'] !== ''
        ? { graphName: entry['graphName'] }
        : {}),
    });
  }
  return out;
}

async function readError(response: Response): Promise<{
  code?: string;
  message: string;
  affectedWorkflows: McpServerReferenceView[];
}> {
  let body: Record<string, unknown> = {};
  try {
    const parsed = (await response.json()) as unknown;
    if (isRecord(parsed)) body = parsed;
  } catch {
    // A proxy or crash can answer non-JSON; the HTTP status is still the fact that matters.
  }
  const messageCandidates = [body['message'], body['error']].filter(
    (value): value is string => typeof value === 'string' && value.trim() !== '',
  );
  const chinese = messageCandidates.find((value) => /[\u4e00-\u9fff]/u.test(value));
  const code = typeof body['code'] === 'string' ? body['code'] : undefined;
  const details = isRecord(body['details']) ? body['details'] : undefined;
  const affectedWorkflows = parseReferences(
    body['affectedWorkflows'] ?? details?.['affectedWorkflows'],
  );
  return {
    ...(code === undefined ? {} : { code }),
    message: chinese ?? statusMessageZh(response.status),
    affectedWorkflows,
  };
}

async function request<T>(path: string, method: string, body?: unknown): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`${BASE}${path}`, {
      method,
      headers: authHeaders(body !== undefined),
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  } catch {
    throw new McpHttpError(0, 'network', '无法连接服务器，请检查网络后重试');
  }
  if (!response.ok) {
    const { code, message, affectedWorkflows } = await readError(response);
    throw new McpHttpError(response.status, code, message, affectedWorkflows);
  }
  if (response.status === 204) return undefined as T;
  return (await response.json()) as T;
}

/** Turn any thrown value into one Chinese line an operator can read. Never throws. */
export function describeMcpError(error: unknown): string {
  if (error instanceof McpHttpError) {
    switch (error.code) {
      case 'mcp_version_conflict':
        return error.message || 'MCP 服务器配置已被其他操作更新，请刷新后重试';
      case 'mcp_server_referenced':
        return error.message || '该 MCP 服务器仍被工作流引用，请先解除引用后再删除';
      case 'mcp_server_name_conflict':
        return error.message || '已存在同名 MCP 服务器，请换一个名称';
      case 'mcp_validation_error':
        return error.message || '请求参数有误，请检查后重试';
      case 'mcp_not_found':
      case 'mcp_server_not_found':
        return error.message || 'MCP 服务器不存在，可能已被删除';
      case 'mcp_auth_failed':
      case 'mcp_oauth_needs_auth':
      case 'mcp_oauth_expired':
      case 'mcp_oauth_refresh_failed':
        return error.message || '授权已失效，请重新授权后再试';
      case 'mcp_command_not_found':
        return error.message || '未找到本地启动命令，请检查命令是否已安装并在 PATH 中';
      case 'mcp_oauth_server_not_found':
        return error.message || '关联的 MCP 服务器不存在，请刷新后重试';
      case 'mcp_oauth_connection_not_found':
        return error.message || 'OAuth 授权连接不存在，请重新发起授权';
      case 'network':
        return '无法连接服务器，请检查网络后重试';
      default:
        return error.message || '操作失败，请重试';
    }
  }
  if (error instanceof Error) {
    const message = error.message.trim();
    if (/fetch failed|failed to fetch|networkerror/i.test(message)) {
      return '无法连接服务器，请检查网络后重试';
    }
    if (message !== '') return message;
  }
  return '操作失败，请重试';
}

/**
 * Normalise a soft-failure `/test` reason into a readable Chinese sentence.
 *
 * The backend already maps network failures to pure Chinese, so a Chinese reason passes through.
 * When an older/raw English reason still arrives, map it to the same operator-actionable Chinese
 * lines — never append the raw error text or a stack trace to the user-facing sentence.
 */
export function describeMcpTestFailure(
  reason: string | undefined,
  status?: string,
): string {
  const raw = (reason ?? '').trim();
  if (raw !== '' && /[\u4e00-\u9fff]/u.test(raw)) return raw;
  if (status === 'needs-auth') {
    return '鉴权失败，请检查 API Key / 请求头凭据或重新完成 OAuth 授权。';
  }
  if (/ECONNREFUSED/iu.test(raw)) {
    return '连接被拒绝，请检查目标服务是否已启动';
  }
  if (/ENOTFOUND|EAI_AGAIN|getaddrinfo/iu.test(raw)) {
    return '域名无法解析，请检查服务器地址';
  }
  if (/timeout|timed out|aborted|AbortError/iu.test(raw)) {
    return '连接超时，请检查网络或服务器状态';
  }
  if (/fetch failed|failed to fetch|networkerror/iu.test(raw)) {
    return '网络请求失败，请检查服务器地址与网络';
  }
  return '连接失败，请检查服务器地址、启动命令或凭据后重试。';
}

/* ------------------------------------------------------------------------- *
 * Servers
 * ------------------------------------------------------------------------- */

export function listMcpServers(): Promise<{ servers: McpServerView[] }> {
  return request<{ servers: McpServerView[] }>('/mcp/servers', 'GET');
}

export function getMcpServer(id: string): Promise<{ server: McpServerView }> {
  return request<{ server: McpServerView }>(`/mcp/servers/${encodeURIComponent(id)}`, 'GET');
}

export function createMcpServer(body: McpServerWriteBody): Promise<{ server: McpServerView }> {
  return request<{ server: McpServerView }>('/mcp/servers', 'POST', body);
}

export function updateMcpServer(
  id: string,
  body: McpServerWriteBody,
): Promise<{ server: McpServerView }> {
  return request<{ server: McpServerView }>(
    `/mcp/servers/${encodeURIComponent(id)}`,
    'PUT',
    body,
  );
}

export function deleteMcpServer(id: string): Promise<{ ok: boolean; deleted: boolean }> {
  return request<{ ok: boolean; deleted: boolean }>(
    `/mcp/servers/${encodeURIComponent(id)}`,
    'DELETE',
  );
}

export function setMcpServerEnabled(
  id: string,
  enabled: boolean,
  expectedVersion?: number,
): Promise<McpPatchResponse> {
  return request<McpPatchResponse>(`/mcp/servers/${encodeURIComponent(id)}`, 'PATCH', {
    enabled,
    ...(expectedVersion === undefined ? {} : { expectedVersion }),
  });
}

export function testMcpServer(id: string): Promise<McpTestResponse> {
  return request<McpTestResponse>(`/mcp/servers/${encodeURIComponent(id)}/test`, 'POST');
}

/* ------------------------------------------------------------------------- *
 * Tools
 * ------------------------------------------------------------------------- */

export function listMcpTools(id: string): Promise<{ tools: McpToolView[] }> {
  return request<{ tools: McpToolView[] }>(
    `/mcp/servers/${encodeURIComponent(id)}/tools`,
    'GET',
  );
}

export function setMcpToolEnabled(
  id: string,
  toolName: string,
  enabled: boolean,
): Promise<{ tool: McpToolView }> {
  return request<{ tool: McpToolView }>(
    `/mcp/servers/${encodeURIComponent(id)}/tools/${encodeURIComponent(toolName)}`,
    'PATCH',
    { enabled },
  );
}

/* ------------------------------------------------------------------------- *
 * JSON import
 * ------------------------------------------------------------------------- */

export function parseMcpImport(json: string): Promise<McpImportPreviewView> {
  return request<McpImportPreviewView>('/mcp/import/parse', 'POST', { json });
}

export function applyMcpImport(body: {
  json: string;
  selectedNames?: string[];
  conflictResolution?: 'skip' | 'overwrite' | 'rename';
}): Promise<McpImportApplyResultView> {
  return request<McpImportApplyResultView>('/mcp/import/apply', 'POST', body);
}

/* ------------------------------------------------------------------------- *
 * OAuth
 * ------------------------------------------------------------------------- */

export function startMcpOAuth(id: string): Promise<McpOAuthStartView> {
  return request<McpOAuthStartView>(
    `/mcp/servers/${encodeURIComponent(id)}/oauth/start`,
    'POST',
  );
}

/* ------------------------------------------------------------------------- *
 * Secret vault write (Issue #33 `PUT /workbench/secrets/:vaultId`)
 * ------------------------------------------------------------------------- */

export interface SaveVaultSecretResponse {
  vaultId: string;
  version: number;
  filled: boolean;
}

export function saveMcpVaultSecret(
  vaultId: string,
  value: string,
): Promise<SaveVaultSecretResponse> {
  return request<SaveVaultSecretResponse>(
    `/workbench/secrets/${encodeURIComponent(vaultId)}`,
    'PUT',
    { value },
  );
}

export function newMcpVaultId(): string {
  const cryptoLike = globalThis.crypto as { randomUUID?: () => string } | undefined;
  const uuid =
    typeof cryptoLike?.randomUUID === 'function'
      ? cryptoLike.randomUUID()
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  return `mcp.${uuid}`;
}

/* ------------------------------------------------------------------------- *
 * Shared credential helpers
 * ------------------------------------------------------------------------- */

const ENV_PLACEHOLDER = /^\{\{env:([A-Za-z_][A-Za-z0-9_]{0,127})\}\}$/u;
export const MCP_ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/u;
export const MCP_HEADER_NAME_PATTERN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/u;

export function parseEnvPlaceholder(raw: string): string | null {
  const match = ENV_PLACEHOLDER.exec(raw.trim());
  return match?.[1] ?? null;
}

/**
 * Resolve a saved row's value into a non-literal credential ref.
 *
 * - `{{env:KEY}}` becomes an env pointer (`envKey` carries KEY).
 * - anything else is a sensitive literal and is written to the vault first (`vaultId` set).
 * - an empty value keeps the row's existing ref (edit mode) when one exists.
 */
export async function resolveCredentialInput(options: {
  rawValue: string;
  existingRef?: CredentialRef;
}): Promise<{ ref: Exclude<CredentialRef, { kind: 'literal' }>; kind: 'env' | 'vault' }> {
  const raw = options.rawValue.trim();
  if (raw === '') {
    if (options.existingRef !== undefined && options.existingRef.kind !== 'literal') {
      if (options.existingRef.kind === 'env') return { ref: options.existingRef, kind: 'env' };
      return { ref: options.existingRef, kind: 'vault' };
    }
    throw new Error('请填写值或 {{env:KEY}} 引用');
  }
  const envKey = parseEnvPlaceholder(raw);
  if (envKey !== null) {
    return { ref: { kind: 'env', key: envKey }, kind: 'env' };
  }
  if (/\{\{env:/u.test(raw)) {
    throw new Error('环境变量引用格式应为 {{env:KEY}}');
  }
  const vaultId = newMcpVaultId();
  await saveMcpVaultSecret(vaultId, raw);
  return { ref: { kind: 'vault', vaultId }, kind: 'vault' };
}

export type { CredentialRef, McpCredentialSlot, McpCredentialSlotKey };
