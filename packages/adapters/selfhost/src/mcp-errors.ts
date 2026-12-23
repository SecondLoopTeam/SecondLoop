/**
 * Shared error vocabulary for the self-hosted MCP adapter (Issue #89 WP1).
 *
 * Every error carries a stable machine `code`, an HTTP `statusCode` and an optional `details`
 * payload, matching the `CatalogError` shape the route layer already maps. Messages are
 * operator-facing Chinese and never contain a credential value.
 */

export class McpError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly details?: unknown;

  constructor(code: string, message: string, statusCode = 500, details?: unknown) {
    super(message);
    this.name = 'McpError';
    this.code = code;
    this.statusCode = statusCode;
    this.details = details;
  }
}

/** Input/config validation failure (HTTP 400). */
export class McpValidationError extends McpError {
  constructor(message: string) {
    super('mcp_validation_error', message, 400);
    this.name = 'McpValidationError';
  }
}

/** Missing MCP server / tool / OAuth connection (HTTP 404). */
export class McpNotFoundError extends McpError {
  constructor(message: string, code = 'mcp_not_found') {
    super(code, message, 404);
    this.name = 'McpNotFoundError';
  }
}

/** Optimistic concurrency (version CAS) mismatch (HTTP 409). */
export class McpVersionConflictError extends McpError {
  constructor(expectedVersion: number, foundVersion: number) {
    super(
      'mcp_version_conflict',
      `MCP 服务器配置已被其他操作更新（期望版本 ${String(expectedVersion)}，当前版本 ${String(
        foundVersion,
      )}），请刷新后重试。`,
      409,
    );
    this.name = 'McpVersionConflictError';
  }
}

/** A server still referenced by workflows/drafts cannot be deleted (HTTP 409). */
export class McpServerReferencedError extends McpError {
  constructor(
    message: string,
    affectedWorkflows: Array<{ graphId: string; graphName?: string }>,
  ) {
    super('mcp_server_referenced', message, 409, { affectedWorkflows });
    this.name = 'McpServerReferencedError';
  }
}

/** Duplicate `(workspace_id, name)` (HTTP 409). */
export class McpServerNameConflictError extends McpError {
  constructor(name: string) {
    super(
      'mcp_server_name_conflict',
      `已存在名为「${name}」的 MCP 服务器，请换一个名称。`,
      409,
    );
    this.name = 'McpServerNameConflictError';
  }
}

/** Runtime connection / protocol / timeout failure (HTTP 502 unless overridden). */
export class McpClientError extends McpError {
  constructor(message: string, code = 'mcp_client_error', statusCode = 502, details?: unknown) {
    super(code, message, statusCode, details);
    this.name = 'McpClientError';
  }
}

/** OAuth discovery / registration / token exchange failure. */
export class McpOAuthError extends McpError {
  constructor(message: string, code = 'mcp_oauth_error', statusCode = 400) {
    super(code, message, statusCode);
    this.name = 'McpOAuthError';
  }
}

interface ErrorChainEntry {
  message: string;
  code?: string;
  name?: string;
}

function errorChainOf(error: unknown): ErrorChainEntry[] {
  const out: ErrorChainEntry[] = [];
  const seen = new Set<unknown>();
  const visit = (value: unknown, depth: number): void => {
    if (depth > 8 || value === null || value === undefined || seen.has(value)) return;
    seen.add(value);
    if (typeof value === 'string') {
      out.push({ message: value });
      return;
    }
    if (typeof value !== 'object') return;
    const record = value as Record<string, unknown>;
    const message = typeof record['message'] === 'string' ? record['message'] : '';
    const code = typeof record['code'] === 'string' ? record['code'] : undefined;
    const name = typeof record['name'] === 'string' ? record['name'] : undefined;
    if (message !== '' || code !== undefined || name !== undefined) {
      out.push({
        message,
        ...(code === undefined ? {} : { code }),
        ...(name === undefined ? {} : { name }),
      });
    }
    for (const key of ['cause', 'data'] as const) visit(record[key], depth + 1);
    if (Array.isArray(record['errors'])) {
      for (const entry of record['errors']) visit(entry, depth + 1);
    }
  };
  visit(error, 0);
  return out;
}

const SAFE_OPERATOR_MESSAGE_CODES = new Set([
  'mcp_command_not_found',
  'mcp_command_permission_denied',
  'mcp_auth_failed',
  'mcp_forbidden',
  'mcp_oauth_needs_auth',
  'mcp_oauth_expired',
  'mcp_oauth_refresh_failed',
  'mcp_environment_missing',
  'mcp_credential_missing',
  'mcp_credential_not_migrated',
  'mcp_tools_unsupported',
  'mcp_server_not_found',
  'mcp_server_disabled',
  'mcp_oauth_server_not_found',
]);

/**
 * Turn any MCP connection/probe failure into a short, pure-Chinese, operator-actionable line.
 *
 * Network signatures are inspected on the whole cause chain BEFORE any message is echoed, so a
 * raw undici/Node error (`fetch failed`, stack text, `ECONNREFUSED 127.0.0.1:9`) never reaches
 * a user-facing `reason`. Only a small whitelist of already-Chinese, action-oriented messages is
 * passed through; everything else becomes a generic Chinese sentence.
 */
export function describeMcpFailureForOperator(error: unknown): string {
  const chain = errorChainOf(error);
  const codes = new Set(
    chain.map((entry) => entry.code).filter((code): code is string => code !== undefined),
  );
  const names = new Set(
    chain.map((entry) => entry.name).filter((name): name is string => name !== undefined),
  );
  const text = chain
    .map((entry) => entry.message)
    .filter(Boolean)
    .join(' | ');

  if (codes.has('ECONNREFUSED') || /ECONNREFUSED/iu.test(text)) {
    return '连接被拒绝，请检查目标服务是否已启动';
  }
  if (
    codes.has('ENOTFOUND') ||
    codes.has('EAI_AGAIN') ||
    /ENOTFOUND|EAI_AGAIN|getaddrinfo/iu.test(text)
  ) {
    return '域名无法解析，请检查服务器地址';
  }
  if (
    codes.has('ETIMEDOUT') ||
    codes.has('ABORT_ERR') ||
    names.has('TimeoutError') ||
    names.has('AbortError') ||
    /ETIMEDOUT|timed?\s*out|abort|超时/iu.test(text)
  ) {
    return '连接超时，请检查网络或服务器状态';
  }
  if (
    /fetch failed|failed to fetch|networkerror|ECONNRESET|EHOSTUNREACH|ENETUNREACH|socket hang up/iu.test(
      text,
    ) ||
    codes.has('ECONNRESET') ||
    codes.has('EHOSTUNREACH') ||
    codes.has('ENETUNREACH')
  ) {
    return '网络请求失败，请检查服务器地址与网络';
  }
  if (error instanceof McpError) {
    if (SAFE_OPERATOR_MESSAGE_CODES.has(error.code)) {
      const message = error.message.trim();
      if (/[\u4e00-\u9fff]/u.test(message)) return message;
    }
    if (
      error.code === 'mcp_process_exited' ||
      error.code === 'mcp_spawn_failed' ||
      error.code === 'mcp_write_failed'
    ) {
      return '本地 MCP 进程启动失败或异常退出，请检查启动命令与依赖后重试';
    }
    if (error.code === 'mcp_endpoint_unavailable') {
      return 'MCP 服务器地址不可用，请检查服务器地址是否正确';
    }
    if (error.code === 'mcp_remote_unavailable') {
      return '远程 MCP 服务器暂时不可用，请稍后重试';
    }
    if (error.code === 'mcp_http_error') {
      return 'MCP 服务器拒绝了请求，请检查服务器地址与凭据后重试';
    }
  }
  return '无法连接到 MCP 服务器，请检查服务器地址、启动命令或网络后重试';
}
