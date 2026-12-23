/**
 * Remote MCP URL safety helpers (Issue #89 WP1).
 *
 * Reuses the self-hosted egress guard (`guardEgressTarget` / `isMetadataLinkLocal`) so a
 * remote MCP URL follows the same SSRF rules as the browser egress path, with two MCP-specific
 * constraints on top:
 *
 * - **https is mandatory**, except an explicit loopback host (`localhost` / `127.*` / `::1`)
 *   which we allow over http for local self-hosted debugging.
 * - only loopback local targets are allowed; LAN / private addresses stay blocked even when
 *   the egress guard would otherwise hand back a `local_private` grant.
 *
 * The blocked infrastructure port list mirrors `deploymentBlockedLocalPorts` but has its own
 * safe defaults so the adapter can validate a URL without importing the server app.
 */
import { normalizeHostname } from '@secondloop/core';
import { guardEgressTarget, isMetadataLinkLocal, type EgressResolver } from './egress-guard.js';
import { McpValidationError } from './mcp-errors.js';

/** Same infrastructure-port baseline the control plane hard-blocks for browser egress. */
export const MCP_DEFAULT_BLOCKED_PORTS: readonly number[] = [
  3000, 3080, 3099, 5174, 5432, 55432, 8288, 9222, 9223, 1080,
];

export interface McpUrlOptions {
  blockedPorts?: readonly number[];
  resolve?: EgressResolver;
}

function isLoopbackHost(host: string): boolean {
  const normalized = normalizeHostname(host);
  if (normalized === 'localhost' || normalized.endsWith('.localhost')) return true;
  if (normalized === '::1' || normalized === '0:0:0:0:0:0:0:1') return true;
  if (normalized.startsWith('127.')) return true;
  const mapped = /^::ffff:(127\.\d+\.\d+\.\d+)$/u.exec(normalized);
  return mapped !== null;
}

/**
 * Synchronous shape/protocol check. Throws {@link McpValidationError} with Chinese messages.
 */
export function assertMcpUrlShape(rawUrl: string, options: McpUrlOptions = {}): URL {
  if (typeof rawUrl !== 'string' || rawUrl.trim() === '') {
    throw new McpValidationError('MCP 服务器地址不能为空。');
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new McpValidationError(`MCP 服务器地址格式无效：「${rawUrl}」`);
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new McpValidationError('MCP 服务器地址仅支持 https://（本机回环地址调试可用 http://）。');
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new McpValidationError('MCP 服务器地址不能包含用户名或密码，请改用请求头凭据。');
  }
  const host = normalizeHostname(parsed.hostname);
  if (host === '') throw new McpValidationError('MCP 服务器地址缺少主机名。');
  const loopback = isLoopbackHost(host);
  if (parsed.protocol === 'http:' && !loopback) {
    throw new McpValidationError(
      `MCP 远程服务器必须使用 https://；仅本机回环地址（localhost/127.0.0.1）允许 http:// 调试，当前为「${parsed.origin}」。`,
    );
  }
  if (isMetadataLinkLocal(host)) {
    throw new McpValidationError(`禁止访问云元数据地址「${host}」。`);
  }
  const port = parsed.port === '' ? (parsed.protocol === 'https:' ? 443 : 80) : Number(parsed.port);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new McpValidationError(`MCP 服务器端口无效：「${parsed.port}」`);
  }
  const blocked = options.blockedPorts ?? MCP_DEFAULT_BLOCKED_PORTS;
  if (blocked.includes(port)) {
    throw new McpValidationError(
      `禁止访问本地基础设施端口 ${String(port)}（MCP 远程地址不能指向控制面、数据库或调试端口）。`,
    );
  }
  return parsed;
}

/**
 * Static + DNS SSRF check. Public hosts resolve every address through `resolveAndCheckHost`,
 * metadata/internal names and infrastructure ports are denied, and only loopback private
 * targets are admitted (never LAN / host NIC addresses).
 */
export async function assertMcpUrlAllowed(
  rawUrl: string,
  options: McpUrlOptions = {},
): Promise<URL> {
  const parsed = assertMcpUrlShape(rawUrl, options);
  const blockedPorts = options.blockedPorts ?? MCP_DEFAULT_BLOCKED_PORTS;
  const verdict = await guardEgressTarget({
    url: parsed.href,
    mode: 'direct',
    localNetworkMode: 'selfhost',
    portBlacklist: blockedPorts,
    ...(options.resolve === undefined ? {} : { resolve: options.resolve }),
  });
  if (!verdict.allowed) {
    throw new McpValidationError(`MCP 服务器地址不被允许：${verdict.message}`);
  }
  if (verdict.targetClass === 'local_private' && !isLoopbackHost(verdict.host)) {
    throw new McpValidationError(
      `禁止访问本机局域网地址「${verdict.host}」；MCP 远程服务器仅允许公网 https:// 或本机回环调试地址。`,
    );
  }
  return parsed;
}

export { isLoopbackHost };
