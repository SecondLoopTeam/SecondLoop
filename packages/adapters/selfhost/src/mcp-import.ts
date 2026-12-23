/**
 * Claude Desktop / Cursor `{"mcpServers": {...}}` JSON import (Issue #89 WP1).
 *
 * The parser is the only place where a pasted plaintext credential exists transiently. The
 * preview only exposes non-sensitive names/counts (never an env value or header value), and
 * `applyMcpServerImport` converts every literal env/header value into a `SecretVaultPort` entry
 * (`mcp.<uuid>`) BEFORE writing the server row — `config` and `credential_refs` carry pointers
 * only. `{{env:KEY}}` placeholders stay env pointers instead of being vaulted as literal text.
 */
import { randomUUID } from 'node:crypto';
import type {
  CredentialRef,
  McpCredentialSlot,
  McpServerConfig,
  McpServerRecord,
  McpServerStorePort,
  McpTransportKind,
  SecretVaultPort,
} from '@secondloop/core';
import { McpValidationError } from './mcp-errors.js';
import { assertMcpUrlShape } from './mcp-url.js';

type SecretSource = { kind: 'env'; key: string } | { kind: 'literal'; value: string };

interface ParsedEntry {
  name: string;
  description?: string;
  transport: McpTransportKind;
  // stdio
  command?: string;
  args?: string[];
  cwd?: string;
  env: Record<string, SecretSource>;
  // remote
  url?: string;
  headers: Record<string, SecretSource>;
  timeoutSec?: number;
}

export interface McpImportPreviewServer {
  name: string;
  transport: McpTransportKind;
  description?: string;
  url?: string;
  command?: string;
  args?: string[];
  envKeys: string[];
  headerNames: string[];
  /** True when this entry carries at least one env/header value or credential reference. */
  hasSensitiveValues: boolean;
  conflict: boolean;
  existingServerId?: string;
}

export interface McpImportPreview {
  servers: McpImportPreviewServer[];
  total: number;
  conflicts: number;
}

export interface McpImportServerRef {
  id: string;
  name: string;
}

const ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/u;
const HEADER_NAME_PATTERN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/u;
const ENV_PLACEHOLDER = /^\{\{env:([A-Za-z_][A-Za-z0-9_]{0,127})\}\}$/u;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function secretSourceFor(value: string): SecretSource {
  const match = ENV_PLACEHOLDER.exec(value.trim());
  if (match !== null && match[1] !== undefined) return { kind: 'env', key: match[1] };
  return { kind: 'literal', value };
}

function redactUrl(raw: string): string {
  try {
    const parsed = new URL(raw);
    // Never echo userinfo/query values (they can carry tokens); show origin + pathname only.
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return '[invalid url]';
  }
}

function parseRaw(input: unknown): ParsedEntry[] {
  let root: unknown = input;
  if (typeof root === 'string') {
    try {
      root = JSON.parse(root);
    } catch {
      throw new McpValidationError('JSON 解析失败，请检查粘贴内容是否为合法的 JSON。');
    }
  }
  if (!isRecord(root)) {
    throw new McpValidationError('导入内容必须是一个 JSON 对象，形如 {"mcpServers": {...}}。');
  }
  const servers = root['mcpServers'];
  if (!isRecord(servers)) {
    throw new McpValidationError('导入 JSON 缺少 mcpServers 对象，请使用 Claude Desktop / Cursor 的导出格式。');
  }
  const entries: ParsedEntry[] = [];
  for (const [rawName, rawConfig] of Object.entries(servers)) {
    const name = rawName.trim();
    if (name === '') {
      throw new McpValidationError('mcpServers 中存在空的服务器名称。');
    }
    if (name.length > 200) {
      throw new McpValidationError(`MCP 服务器名称「${name.slice(0, 40)}…」超过 200 个字符。`);
    }
    if (!isRecord(rawConfig)) {
      throw new McpValidationError(`MCP 服务器「${name}」的配置必须是对象。`);
    }
    const description =
      typeof rawConfig['description'] === 'string' && rawConfig['description'].trim() !== ''
        ? rawConfig['description'].trim()
        : undefined;
    const timeoutSecRaw = rawConfig['timeoutSec'];
    let timeoutSec: number | undefined;
    if (timeoutSecRaw !== undefined) {
      if (typeof timeoutSecRaw !== 'number' || !Number.isFinite(timeoutSecRaw) || timeoutSecRaw <= 0) {
        throw new McpValidationError(`MCP 服务器「${name}」的 timeoutSec 必须是大于 0 的数字。`);
      }
      timeoutSec = timeoutSecRaw;
    }

    const hasCommand = typeof rawConfig['command'] === 'string' && rawConfig['command'].trim() !== '';
    const hasUrl = typeof rawConfig['url'] === 'string' && rawConfig['url'].trim() !== '';

    if (hasCommand) {
      const command = (rawConfig['command'] as string).trim();
      let args: string[] | undefined;
      if (rawConfig['args'] !== undefined) {
        if (
          !Array.isArray(rawConfig['args']) ||
          rawConfig['args'].some((entry) => typeof entry !== 'string')
        ) {
          throw new McpValidationError(`MCP 服务器「${name}」的 args 必须是字符串数组。`);
        }
        args = rawConfig['args'] as string[];
      }
      let cwd: string | undefined;
      if (rawConfig['cwd'] !== undefined) {
        if (typeof rawConfig['cwd'] !== 'string' || rawConfig['cwd'].trim() === '') {
          throw new McpValidationError(`MCP 服务器「${name}」的 cwd 必须是非空字符串。`);
        }
        cwd = rawConfig['cwd'].trim();
      }
      const env: Record<string, SecretSource> = {};
      if (rawConfig['env'] !== undefined) {
        if (!isRecord(rawConfig['env'])) {
          throw new McpValidationError(`MCP 服务器「${name}」的 env 必须是「变量名: 值」对象。`);
        }
        for (const [key, value] of Object.entries(rawConfig['env'])) {
          if (!ENV_KEY_PATTERN.test(key)) {
            throw new McpValidationError(`MCP 服务器「${name}」的环境变量名「${key}」无效。`);
          }
          if (typeof value !== 'string') {
            throw new McpValidationError(`MCP 服务器「${name}」的环境变量「${key}」值必须是字符串。`);
          }
          // The injected variable name is the env object key; an `{{env:KEY}}` placeholder may
          // name a different workspace env key (alias binding, kept as an env source pointer).
          env[key] = secretSourceFor(value);
        }
      }
      entries.push({
        name,
        ...(description === undefined ? {} : { description }),
        transport: 'stdio',
        command,
        ...(args === undefined ? {} : { args }),
        ...(cwd === undefined ? {} : { cwd }),
        env,
        headers: {},
        ...(timeoutSec === undefined ? {} : { timeoutSec }),
      });
      continue;
    }

    if (hasUrl) {
      const url = (rawConfig['url'] as string).trim();
      assertMcpUrlShape(url);
      const rawType = rawConfig['type'] ?? rawConfig['transport'];
      let transport: 'streamable_http' | 'sse' = 'streamable_http';
      if (rawType !== undefined) {
        if (rawType === 'sse') transport = 'sse';
        else if (
          rawType === 'http' ||
          rawType === 'streamable_http' ||
          rawType === 'streamable-http'
        ) {
          transport = 'streamable_http';
        } else {
          throw new McpValidationError(
            `MCP 服务器「${name}」的传输类型「${String(rawType)}」不受支持（仅支持 http / sse）。`,
          );
        }
      }
      const headers: Record<string, SecretSource> = {};
      if (rawConfig['headers'] !== undefined) {
        if (!isRecord(rawConfig['headers'])) {
          throw new McpValidationError(`MCP 服务器「${name}」的 headers 必须是「请求头名: 值」对象。`);
        }
        for (const [headerName, value] of Object.entries(rawConfig['headers'])) {
          if (!HEADER_NAME_PATTERN.test(headerName)) {
            throw new McpValidationError(`MCP 服务器「${name}」的请求头名称「${headerName}」无效。`);
          }
          if (typeof value !== 'string') {
            throw new McpValidationError(`MCP 服务器「${name}」的请求头「${headerName}」值必须是字符串。`);
          }
          headers[headerName] = secretSourceFor(value);
        }
      }
      entries.push({
        name,
        ...(description === undefined ? {} : { description }),
        transport,
        url,
        env: {},
        headers,
        ...(timeoutSec === undefined ? {} : { timeoutSec }),
      });
      continue;
    }

    throw new McpValidationError(`MCP 服务器「${name}」缺少 command（本地命令）或 url（远程地址）。`);
  }
  if (entries.length === 0) {
    throw new McpValidationError('导入 JSON 的 mcpServers 中没有任何服务器配置。');
  }
  return entries;
}

function previewOf(
  entries: readonly ParsedEntry[],
  existing: readonly McpImportServerRef[],
): McpImportPreview {
  const existingByName = new Map(existing.map((entry) => [entry.name, entry.id] as const));
  const servers: McpImportPreviewServer[] = entries.map((entry) => {
    const existingId = existingByName.get(entry.name);
    const envKeys = Object.keys(entry.env).sort();
    const headerNames = Object.keys(entry.headers).sort();
    return {
      name: entry.name,
      transport: entry.transport,
      ...(entry.description === undefined ? {} : { description: entry.description }),
      ...(entry.url === undefined ? {} : { url: redactUrl(entry.url) }),
      ...(entry.command === undefined ? {} : { command: entry.command }),
      ...(entry.args === undefined ? {} : { args: [...entry.args] }),
      envKeys,
      headerNames,
      hasSensitiveValues:
        envKeys.length > 0 || headerNames.length > 0,
      conflict: existingId !== undefined,
      ...(existingId === undefined ? {} : { existingServerId: existingId }),
    };
  });
  return {
    servers,
    total: servers.length,
    conflicts: servers.filter((server) => server.conflict).length,
  };
}

/** Parse + conflict preview. May accept raw JSON text or an already-parsed object. */
export function parseMcpImportPreview(
  input: unknown,
  existing: readonly McpImportServerRef[] = [],
): McpImportPreview {
  return previewOf(parseRaw(input), existing);
}

export interface McpImportApplyOptions {
  workspaceId: string;
  raw: unknown;
  store: McpServerStorePort;
  vault: SecretVaultPort;
  /** Only import these names (from the preview checkboxes); omitted = all entries. */
  selectedNames?: readonly string[];
  /** What to do when a same-name server already exists (default `skip`). */
  conflictResolution?: 'skip' | 'overwrite' | 'rename';
  /** Optional async SSRF/DNS validation for remote URLs before persisting (routes supply it). */
  validateUrl?: (url: string) => Promise<void>;
}

export interface McpImportAppliedEntry {
  serverId: string;
  name: string;
  originalName: string;
  action: 'created' | 'overwritten' | 'renamed';
}

export interface McpImportApplyResult {
  imported: McpImportAppliedEntry[];
  skipped: Array<{ name: string; reason: string }>;
}

export async function applyMcpServerImport(
  options: McpImportApplyOptions,
): Promise<McpImportApplyResult> {
  const { workspaceId, store, vault } = options;
  const conflictResolution = options.conflictResolution ?? 'skip';
  const entries = parseRaw(options.raw);
  const existingRecords = await store.list(workspaceId);
  const byName = new Map(existingRecords.map((record) => [record.name, record] as const));
  const usedNames = new Set(byName.keys());
  const selected =
    options.selectedNames === undefined ? null : new Set(options.selectedNames);
  if (selected !== null) {
    const known = new Set(entries.map((entry) => entry.name));
    for (const name of selected) {
      if (!known.has(name)) {
        throw new McpValidationError(`未在导入 JSON 中找到选中的服务器「${name}」。`);
      }
    }
  }

  const imported: McpImportAppliedEntry[] = [];
  const skipped: Array<{ name: string; reason: string }> = [];

  const nextAvailableName = (base: string): string => {
    for (let index = 2; index < 1000; index += 1) {
      const candidate = `${base}-${String(index)}`;
      if (!usedNames.has(candidate)) return candidate;
    }
    return `${base}-${randomUUID().slice(0, 8)}`;
  };

  for (const entry of entries) {
    if (selected !== null && !selected.has(entry.name)) continue;
    const existing = byName.get(entry.name);
    if (existing !== undefined && conflictResolution === 'skip') {
      skipped.push({ name: entry.name, reason: '已存在同名 MCP 服务器，已按跳过处理。' });
      continue;
    }
    const targetName =
      existing !== undefined && conflictResolution === 'rename' ? nextAvailableName(entry.name) : entry.name;
    const serverId = existing !== undefined && conflictResolution === 'overwrite' ? existing.id : randomUUID();
    const action: McpImportAppliedEntry['action'] =
      existing === undefined ? 'created' : conflictResolution === 'overwrite' ? 'overwritten' : 'renamed';

    const createdVaultIds: string[] = [];
    const storeSecret = async (value: string): Promise<string> => {
      const vaultId = `mcp.${randomUUID()}`;
      await vault.put({ workspaceId, vaultId, value });
      createdVaultIds.push(vaultId);
      return vaultId;
    };

    try {
      if (entry.transport !== 'stdio' && entry.url !== undefined && options.validateUrl !== undefined) {
        await options.validateUrl(entry.url);
      }
      const credentialRefs: McpCredentialSlot[] = [];
      let config: McpServerConfig;
      if (entry.transport === 'stdio') {
        for (const [key] of Object.entries(entry.env).sort(([a], [b]) => a.localeCompare(b))) {
          const source = entry.env[key] as SecretSource;
          if (source.kind === 'env') {
            credentialRefs.push({
              slot: `env:${key}`,
              kind: 'env',
              ...(source.key === key ? {} : { envKey: source.key }),
            });
          } else {
            const vaultId = await storeSecret(source.value);
            credentialRefs.push({ slot: `env:${key}`, kind: 'vault', vaultId });
          }
        }
        config = {
          transport: 'stdio',
          command: entry.command as string,
          ...(entry.args === undefined ? {} : { args: entry.args }),
          ...(entry.cwd === undefined ? {} : { cwd: entry.cwd }),
          ...(entry.timeoutSec === undefined ? {} : { timeoutSec: entry.timeoutSec }),
          enabled: true,
        };
      } else {
        const headersRefs: Record<string, CredentialRef> = {};
        for (const [headerName] of Object.entries(entry.headers).sort(([a], [b]) => a.localeCompare(b))) {
          const source = entry.headers[headerName] as SecretSource;
          if (source.kind === 'env') {
            headersRefs[headerName] = { kind: 'env', key: source.key };
            credentialRefs.push({ slot: `header:${headerName}`, kind: 'env' });
          } else {
            const vaultId = await storeSecret(source.value);
            headersRefs[headerName] = { kind: 'vault', vaultId };
            credentialRefs.push({ slot: `header:${headerName}`, kind: 'vault', vaultId });
          }
        }
        config = {
          transport: entry.transport === 'sse' ? 'sse' : 'streamable_http',
          url: entry.url as string,
          ...(Object.keys(headersRefs).length === 0 ? {} : { headersRefs }),
          ...(entry.timeoutSec === undefined ? {} : { timeoutSec: entry.timeoutSec }),
          enabled: true,
        };
      }

      const record = await store.put(
        workspaceId,
        serverId,
        {
          name: targetName,
          ...(entry.description === undefined ? {} : { description: entry.description }),
          config,
          credentialRefs,
          enabled: true,
        },
        action === 'overwritten' && existing !== undefined ? existing.version : undefined,
      );
      imported.push({
        serverId: record.id,
        name: record.name,
        originalName: entry.name,
        action,
      });
      usedNames.add(record.name);
      byName.set(record.name, record);
      if (record.name !== entry.name) byName.set(entry.name, record);
    } catch (error) {
      for (const vaultId of createdVaultIds) {
        await vault.delete(workspaceId, vaultId).catch(() => undefined);
      }
      throw error;
    }
  }

  return { imported, skipped };
}
