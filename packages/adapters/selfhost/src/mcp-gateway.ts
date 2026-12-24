/**
 * Zero-key MCP Runtime Gateway (Issue #93 WP1).
 *
 * Mirrors the Browser MCP Gateway: the sandboxed Skill reaches every mounted MCP server only
 * through `POST /api/mcp/gateway`, speaks the MCP Streamable HTTP protocol (protocol version
 * `2025-11-25`), and presents a short-lived `slpx.<payload>.<sig>` bearer token signed under
 * the independent `mcp-gateway` purpose subkey. A browser MCP token (`browser-mcp`) or an LLM
 * proxy token (`sandbox-proxy-token`) shares the deployment root secret but never verifies
 * here, and an MCP token never verifies there.
 *
 * The endpoint exposes a constant four meta-tools regardless of the step's mounts:
 *
 * - `list_mcp_servers`   → `McpGatewayPort.listServers(scope)`
 * - `search_mcp_tools`   → `McpGatewayPort.searchTools(scope, query, opts)`
 * - `get_mcp_tool_schema`→ `McpGatewayPort.getToolSchema(scope, serverId, toolName)`
 * - `call_mcp_tool`      → `McpGatewayPort.invoke(request, { signal, scope })`
 *
 * `call_mcp_tool` is fail-closed on every layer: the token's frozen mount allowlist
 * (`claims.servers`), the settings-centre switches (server + per-tool enabled, checked through
 * the catalogue port), the optional per-mount `allowedTools` narrowing, and the Skill-side
 * forbidden administration tool list. Arguments are validated against the tool's JSON Schema
 * before the call and violations come back as a Chinese, retryable `isError` result.
 *
 * The token carries only ids — no credential ever enters the payload, the response or the
 * `McpToolEvent` summaries. Credentials are resolved inside the control plane by the runtime
 * client; results and events pass through `scrubRunText` and oversized results through
 * `limitMcpContent` (saving the full text where a `saveOutput` saver is wired to `mcp-output`).
 */
import { Buffer } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import type {
  McpCatalogPort,
  McpExecutionAdapter,
  McpGatewayPort,
  McpGatewayScope,
  McpGatewaySearchOptions,
  McpGatewayTokenClaims,
  McpInvocationRequest,
  McpInvocationResult,
  McpRuntimeCapabilities,
  McpServerRecord,
  McpToolSchema,
  McpToolSummary,
} from '@secondloop/core';
import {
  limitMcpContent,
  MCP_OUTPUT_MAX_BYTES,
  type LlmContent,
  type McpOutputSaver,
} from '@earendil-works/pi-mcp';
import { deriveSecret, equalText, hmacSha256Base64Url } from './signing.js';
import { scrubRunText, scrubRunValue } from './secret-registry.js';
import { McpClientError, McpError, describeMcpFailureForOperator } from './mcp-errors.js';

/** Token prefix shared with the other selfhost gateways; the purpose subkey separates them. */
const TOKEN_PREFIX = 'slpx';

/** Purpose subkey of the deployment root secret (never shared with browser-mcp / proxy token). */
export const MCP_GATEWAY_TOKEN_PURPOSE = 'mcp-gateway';

/** The only MCP protocol version this gateway answers (same as the browser gateway). */
export const MCP_GATEWAY_PROTOCOL_VERSION = '2025-11-25';

/**
 * Administration tool names a sandboxed Skill may never call (Issue #47 WP3).
 *
 * Mirrors `SKILL_FORBIDDEN_TOOL_NAMES` in the skill-runner package. The adapter package must
 * not import the runner, so the list is duplicated verbatim here and applied both by the HTTP
 * layer and by the port for defence in depth.
 */
export const MCP_GATEWAY_FORBIDDEN_TOOL_NAMES: ReadonlySet<string> = new Set<string>([
  'list_environment_variables',
  'list_browser_accounts',
  'bind_step_environment',
  'create_environment_variable',
  'update_environment_variable',
  'request_browser_account_login',
  'read_environment_variable',
  'delete_environment_variable',
  'reveal_environment_variable',
]);

/** True when a tool name (bare or `mcp__<server>__<tool>`) may never reach a Skill. */
export function isSkillForbiddenToolName(name: string): boolean {
  const bare = name.startsWith('mcp__') ? name.slice(name.lastIndexOf('__') + 2) : name;
  return MCP_GATEWAY_FORBIDDEN_TOOL_NAMES.has(bare);
}

/**
 * One redacted, single-line MCP tool call record (Issue #93 §3). Emitted through
 * `onToolEvent` for the control plane's execution log; never carries a credential, a full
 * argument object or a multi-line payload.
 */
export interface McpToolEvent {
  phase: 'start' | 'finish';
  runId: string;
  nodeId: string;
  attempt: number;
  itemKey?: string;
  toolCallId: string;
  serverName: string;
  toolName: string;
  readOnlyHint?: boolean;
  durationMs?: number;
  isError?: boolean;
  inputSummary: string;
  outputSummary?: string;
  errorMessage?: string;
}

/** Wire result of `tools/call` (only the fields pi-mcp / MCP clients consume). */
export interface McpCallToolResult {
  content: Array<Record<string, unknown>>;
  isError: boolean;
  structuredContent?: Record<string, unknown>;
}

export interface SelfhostMcpGatewayOptions {
  /** Deployment root secret; the gateway derives its own purpose subkey from it. */
  signingSecret: string;
  /** Gateway data port, normally `createSelfhostMcpGatewayPort({ catalog, execution })`. */
  port: McpGatewayPort;
  /**
   * Active-job authority (same option name and semantics as the browser gateway). When wired,
   * every request is checked: an inactive/finished job is rejected immediately and an active
   * job's token stays usable past `expiresAtSec`. Absent honours expiry + `pausedGraceMs`.
   */
  isJobActive?: (claims: {
    runId: string;
    nodeId: string;
    attempt: number;
    itemKey?: string;
  }) => Promise<boolean>;
  /** Extra token lifetime (ms) for paused human time, mirroring the browser gateway. */
  pausedGraceMs?: (claims: McpGatewayTokenClaims) => number;
  /** Called after every meta-tool call with redacted single-line summaries. */
  onToolEvent?: (event: McpToolEvent) => void | Promise<void>;
  /**
   * Saves the full text of an oversized `call_mcp_tool` result (e.g. into the run workspace's
   * `mcp-output/`); absent keeps only the inline middle-truncated text.
   */
  saveOutput?: McpOutputSaver;
  /** Clock override for tests. */
  now?: () => number;
}

export interface SelfhostMcpGateway {
  /** MCP Streamable HTTP entry point; mount at `POST /api/mcp/gateway`. */
  handleHttpRequest(request: Request): Promise<Response>;
  /** Mint a job-scoped token for a step's frozen MCP mount allowlist. */
  issueToken(claims: McpGatewayTokenClaims): { token: string; expiresAt: string };
}

export interface SelfhostMcpGatewayPortOptions {
  catalog: McpCatalogPort;
  execution: McpExecutionAdapter;
}

/** A tool summary annotated with the server it belongs to (gateway search output). */
export interface SelfhostMcpGatewaySearchTool extends McpToolSummary {
  serverId: string;
  serverName?: string;
}

/* ------------------------------------------------------------------ mount-scope rules */

/** True when `allowedTools` (if present) permits `toolName` on `serverId`. */
function toolAllowedByMount(
  allowedTools: readonly string[] | undefined,
  serverId: string,
  toolName: string,
): boolean {
  if (allowedTools === undefined) return true;
  if (allowedTools.length === 0) return false;
  const qualified = `mcp__${serverId}__${toolName}`;
  for (const allowed of allowedTools) {
    if (allowed === toolName || allowed === qualified) {
      return true;
    }
  }
  return false;
}

/** Claims-side denial reason (server scope → forbidden name → allowedTools), or null. */
function claimsDenialReason(
  claims: Pick<McpGatewayTokenClaims, 'servers'>,
  serverId: string,
  toolName: string,
): string | null {
  const mount = claims.servers.find((entry) => entry.serverId === serverId);
  if (mount === undefined) {
    return `MCP 服务器「${serverId}」不在本次允许的挂载范围内，已拒绝调用。`;
  }
  if (isSkillForbiddenToolName(toolName)) {
    return `MCP 工具「${toolName}」属于禁止在技能中调用的管理工具，已拒绝。`;
  }
  if (!toolAllowedByMount(mount.allowedTools, serverId, toolName)) {
    return `MCP 工具「${toolName}」不在服务器「${serverId}」允许的工具范围内，已拒绝调用。`;
  }
  return null;
}

/** Scope-side denial reason for the port (same rules, Chinese wording). */
function scopeDenialReason(
  scope: McpGatewayScope | undefined,
  serverId: string,
  toolName: string,
): string | null {
  if (isSkillForbiddenToolName(toolName)) {
    return `MCP 工具「${toolName}」属于禁止在技能中调用的管理工具，已拒绝。`;
  }
  if (scope === undefined) return null;
  const mount = scope.servers?.find((entry) => entry.serverId === serverId);
  if (mount === undefined) {
    return `MCP 服务器「${serverId}」不在本次允许的挂载范围内，已拒绝调用。`;
  }
  if (!toolAllowedByMount(mount.allowedTools, serverId, toolName)) {
    return `MCP 工具「${toolName}」不在服务器「${serverId}」允许的工具范围内，已拒绝调用。`;
  }
  return null;
}

function scopeServerAllowed(scope: McpGatewayScope | undefined, serverId: string): boolean {
  if (scope === undefined) return true;
  return scope.servers?.some((entry) => entry.serverId === serverId) ?? false;
}

function scopeForClaims(claims: McpGatewayTokenClaims): McpGatewayScope {
  return {
    workspaceId: claims.workspaceId,
    actorId: claims.actorId,
    runId: claims.runId,
    nodeId: claims.nodeId,
    attempt: claims.attempt,
    ...(claims.itemKey === undefined || claims.itemKey === '' ? {} : { itemKey: claims.itemKey }),
    servers: claims.servers.map((entry) => ({
      serverId: entry.serverId,
      ...(entry.allowedTools === undefined ? {} : { allowedTools: [...entry.allowedTools] }),
    })),
  };
}

/* ------------------------------------------------------------------ gateway port */

interface SignalAwareExecution {
  call(
    request: McpInvocationRequest,
    options?: { signal?: AbortSignal },
  ): Promise<McpInvocationResult>;
}

const DEFAULT_SEARCH_LIMIT = 50;

function termsOf(query: string): string[] {
  return query
    .trim()
    .toLowerCase()
    .split(/\s+/u)
    .filter((term) => term !== '');
}

function summaryMatchesQuery(
  summary: McpToolSummary,
  server: McpServerRecord | undefined,
  terms: readonly string[],
): boolean {
  if (terms.length === 0) return true;
  const haystack = [
    summary.name,
    summary.title ?? '',
    summary.description ?? '',
    server?.name ?? '',
    server?.description ?? '',
  ]
    .join(' ')
    .toLowerCase();
  return terms.every((term) => haystack.includes(term));
}

export function createSelfhostMcpGatewayPort(
  options: SelfhostMcpGatewayPortOptions,
): McpGatewayPort {
  const { catalog, execution } = options;

  const enabledServersOf = async (workspaceId: string): Promise<McpServerRecord[]> =>
    catalog.listServers(workspaceId);

  const serverIsEnabled = async (workspaceId: string, serverId: string): Promise<boolean> => {
    const servers = await enabledServersOf(workspaceId);
    return servers.some((server) => server.id === serverId);
  };

  const toolIsEnabled = async (
    workspaceId: string,
    serverId: string,
    toolName: string,
  ): Promise<boolean> => {
    const tools = await catalog.listTools(workspaceId, serverId);
    return tools.some((tool) => tool.name === toolName);
  };

  return {
    capabilities(): McpRuntimeCapabilities {
      return execution.capabilities();
    },

    async listServers(scope: McpGatewayScope): Promise<McpServerRecord[]> {
      // `McpCatalogPort.listServers` already returns enabled servers only; intersect with the
      // scope allowlist (absent/empty allowlist means no server at all).
      const servers = await enabledServersOf(scope.workspaceId);
      return servers.filter((server) => scopeServerAllowed(scope, server.id));
    },

    async searchTools(
      scope: McpGatewayScope,
      query: string,
      opts?: McpGatewaySearchOptions,
    ): Promise<McpToolSummary[]> {
      const servers = (await enabledServersOf(scope.workspaceId)).filter((server) =>
        scopeServerAllowed(scope, server.id),
      );
      const terms = termsOf(query);
      const requestedLimit = opts?.limit;
      const limit =
        typeof requestedLimit === 'number' && Number.isFinite(requestedLimit) && requestedLimit > 0
          ? Math.floor(requestedLimit)
          : DEFAULT_SEARCH_LIMIT;
      const results: SelfhostMcpGatewaySearchTool[] = [];
      outer: for (const server of servers) {
        let tools: McpToolSummary[];
        try {
          tools = await catalog.listTools(scope.workspaceId, server.id);
        } catch {
          continue;
        }
        for (const tool of tools) {
          if (results.length >= limit) break outer;
          if (isSkillForbiddenToolName(tool.name)) continue;
          if (scopeDenialReason(scope, server.id, tool.name) !== null) continue;
          if (opts?.readOnlyOnly === true && tool.readOnlyHint !== true) continue;
          if (!summaryMatchesQuery(tool, server, terms)) continue;
          results.push({ ...tool, serverId: server.id, serverName: server.name });
        }
      }
      return results;
    },

    async listTools(scope: McpGatewayScope, serverId: string): Promise<McpToolSummary[]> {
      if (!scopeServerAllowed(scope, serverId)) return [];
      if (!(await serverIsEnabled(scope.workspaceId, serverId))) return [];
      const tools = await catalog.listTools(scope.workspaceId, serverId);
      return tools.filter(
        (tool) =>
          !isSkillForbiddenToolName(tool.name) &&
          scopeDenialReason(scope, serverId, tool.name) === null,
      );
    },

    async getToolSchema(
      scope: McpGatewayScope,
      serverId: string,
      toolName: string,
    ): Promise<McpToolSchema | null> {
      if (scopeDenialReason(scope, serverId, toolName) !== null) return null;
      if (!(await serverIsEnabled(scope.workspaceId, serverId))) return null;
      if (!(await toolIsEnabled(scope.workspaceId, serverId, toolName))) return null;
      return catalog.getToolSchema(scope.workspaceId, serverId, toolName);
    },

    async invoke(
      request: McpInvocationRequest,
      opts?: { signal?: AbortSignal; scope?: McpGatewayScope },
    ): Promise<McpInvocationResult> {
      const scope = opts?.scope;
      const denial = scopeDenialReason(scope, request.serverId, request.toolName);
      if (denial !== null) {
        throw new McpClientError(denial, 'mcp_gateway_scope_denied', 403);
      }
      const workspaceId = scope?.workspaceId ?? request.workspaceId;
      if (!(await serverIsEnabled(workspaceId, request.serverId))) {
        throw new McpClientError(
          `MCP 服务器「${request.serverId}」已停用、不存在或不属于当前工作区，请先在设置中心启用后再调用。`,
          'mcp_server_disabled',
          409,
        );
      }
      if (!(await toolIsEnabled(workspaceId, request.serverId, request.toolName))) {
        throw new McpClientError(
          `MCP 工具「${request.toolName}」未在设置中心启用或已不存在（服务器「${request.serverId}」），请先在设置中心启用该工具。`,
          'mcp_tool_disabled',
          403,
        );
      }
      const invocation: McpInvocationRequest = { ...request, workspaceId };
      const signal = opts?.signal;
      const signalAware = execution as unknown as SignalAwareExecution;
      return signalAware.call(invocation, signal === undefined ? undefined : { signal });
    },

    resolveNamespace(namespaced: string): { serverId: string; toolName: string } | null {
      if (typeof namespaced !== 'string' || !namespaced.startsWith('mcp__')) return null;
      const rest = namespaced.slice('mcp__'.length);
      const separator = rest.indexOf('__');
      if (separator <= 0) return null;
      const serverId = rest.slice(0, separator);
      const toolName = rest.slice(separator + 2);
      if (serverId === '' || toolName === '') return null;
      return { serverId, toolName };
    },
  };
}

/* ------------------------------------------------------------------ JSON Schema validation */

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function jsonTypeOf(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (typeof value === 'number') return Number.isInteger(value) ? 'integer' : 'number';
  return typeof value;
}

function matchesJsonType(value: unknown, expected: string): boolean {
  switch (expected) {
    case 'null':
      return value === null;
    case 'boolean':
      return typeof value === 'boolean';
    case 'string':
      return typeof value === 'string';
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value);
    case 'array':
      return Array.isArray(value);
    case 'object':
      return isPlainObject(value);
    default:
      return true;
  }
}

function deepEqualJson(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (Array.isArray(left) && Array.isArray(right)) {
    return (
      left.length === right.length && left.every((item, index) => deepEqualJson(item, right[index]))
    );
  }
  if (isPlainObject(left) && isPlainObject(right)) {
    const leftKeys = Object.keys(left);
    const rightKeys = Object.keys(right);
    return (
      leftKeys.length === rightKeys.length &&
      leftKeys.every(
        (key) => Object.prototype.hasOwnProperty.call(right, key) && deepEqualJson(left[key], right[key]),
      )
    );
  }
  return false;
}

function validateCombinedBranchConstraint(
  key: 'anyOf' | 'oneOf',
  branches: readonly unknown[],
  value: unknown,
  path: string,
  violations: string[],
  depth: number,
): void {
  const branchViolations = branches.map((branch) => {
    const collected: string[] = [];
    validateSchemaNode(branch, value, path, collected, depth + 1);
    return collected;
  });
  const passing =
    key === 'oneOf'
      ? branchViolations.filter((entry) => entry.length === 0).length === 1
      : branchViolations.some((entry) => entry.length === 0);
  if (!passing) {
    violations.push(`字段「${path}」不满足 ${key} 约束（没有任何一个允许的结构匹配）`);
    const best = branchViolations
      .filter((entry) => entry.length > 0)
      .sort((a, b) => a.length - b.length)[0];
    if (best !== undefined) violations.push(...best.slice(0, 3));
  }
}

function validateSchemaNode(
  schema: unknown,
  value: unknown,
  path: string,
  violations: string[],
  depth: number,
): void {
  if (depth > 24 || !isPlainObject(schema)) return;
  if (schema['nullable'] === true && value === null) return;

  const rawType = schema['type'];
  if (typeof rawType === 'string' || Array.isArray(rawType)) {
    const allowed = (Array.isArray(rawType) ? rawType : [rawType]).filter(
      (entry): entry is string => typeof entry === 'string',
    );
    if (allowed.length > 0 && !allowed.some((expected) => matchesJsonType(value, expected))) {
      violations.push(
        `字段「${path}」类型不正确：期望 ${allowed.join(' | ')}，实际 ${jsonTypeOf(value)}`,
      );
      return;
    }
  }

  if (Array.isArray(schema['enum']) && !schema['enum'].some((entry) => deepEqualJson(entry, value))) {
    violations.push(
      `字段「${path}」取值不在允许范围内（可选值：${schema['enum']
        .map((entry) => JSON.stringify(entry))
        .join('、')}）`,
    );
  }
  if ('const' in schema && !deepEqualJson(schema['const'], value)) {
    violations.push(`字段「${path}」必须等于 ${JSON.stringify(schema['const'])}`);
  }

  if (Array.isArray(schema['allOf'])) {
    for (const sub of schema['allOf']) validateSchemaNode(sub, value, path, violations, depth + 1);
  }
  if (Array.isArray(schema['anyOf'])) {
    validateCombinedBranchConstraint(
      'anyOf',
      schema['anyOf'],
      value,
      path,
      violations,
      depth,
    );
  }
  if (Array.isArray(schema['oneOf'])) {
    validateCombinedBranchConstraint(
      'oneOf',
      schema['oneOf'],
      value,
      path,
      violations,
      depth,
    );
  }

  if (isPlainObject(value)) {
    const required = Array.isArray(schema['required'])
      ? schema['required'].filter((entry): entry is string => typeof entry === 'string')
      : [];
    for (const key of required) {
      if (!Object.prototype.hasOwnProperty.call(value, key)) {
        violations.push(`缺少必填字段「${path}.${key}」`);
      }
    }
    const properties = isPlainObject(schema['properties']) ? schema['properties'] : {};
    for (const [key, propertySchema] of Object.entries(properties)) {
      if (Object.prototype.hasOwnProperty.call(value, key)) {
        validateSchemaNode(propertySchema, value[key], `${path}.${key}`, violations, depth + 1);
      }
    }
    const patterns =
      isPlainObject(schema['patternProperties']) && Object.keys(schema['patternProperties']).length > 0
        ? Object.entries(schema['patternProperties']).flatMap(([pattern, subSchema]) => {
            try {
              return [{ regex: new RegExp(pattern, 'u'), subSchema }];
            } catch {
              return [];
            }
          })
        : [];
    for (const [key, item] of Object.entries(value)) {
      if (Object.prototype.hasOwnProperty.call(properties, key)) continue;
      const matched = patterns.filter((entry) => entry.regex.test(key));
      if (matched.length > 0) {
        for (const patternEntry of matched) {
          validateSchemaNode(patternEntry.subSchema, item, `${path}.${key}`, violations, depth + 1);
        }
        continue;
      }
      const additional = schema['additionalProperties'];
      if (additional === false) {
        violations.push(`字段「${path}.${key}」不在允许的属性中`);
      } else if (isPlainObject(additional)) {
        validateSchemaNode(additional, item, `${path}.${key}`, violations, depth + 1);
      }
    }
  }

  if (Array.isArray(value)) {
    if (typeof schema['minItems'] === 'number' && value.length < schema['minItems']) {
      violations.push(`字段「${path}」至少需要 ${String(schema['minItems'])} 项，实际 ${String(value.length)} 项`);
    }
    if (typeof schema['maxItems'] === 'number' && value.length > schema['maxItems']) {
      violations.push(`字段「${path}」最多允许 ${String(schema['maxItems'])} 项，实际 ${String(value.length)} 项`);
    }
    if (Array.isArray(schema['items'])) {
      schema['items'].forEach((itemSchema, index) => {
        if (index < value.length) {
          validateSchemaNode(itemSchema, value[index], `${path}[${String(index)}]`, violations, depth + 1);
        }
      });
    } else if (schema['items'] !== undefined) {
      value.forEach((item, index) => {
        validateSchemaNode(schema['items'], item, `${path}[${String(index)}]`, violations, depth + 1);
      });
    }
  }

  if (typeof value === 'string') {
    const length = [...value].length;
    if (typeof schema['minLength'] === 'number' && length < schema['minLength']) {
      violations.push(`字段「${path}」长度不足：至少 ${String(schema['minLength'])} 个字符`);
    }
    if (typeof schema['maxLength'] === 'number' && length > schema['maxLength']) {
      violations.push(`字段「${path}」过长：最多 ${String(schema['maxLength'])} 个字符`);
    }
    if (typeof schema['pattern'] === 'string') {
      try {
        if (!new RegExp(schema['pattern'], 'u').test(value)) {
          violations.push(`字段「${path}」格式不符合要求（需匹配 ${schema['pattern']}）`);
        }
      } catch {
        // An invalid server-side pattern must not reject the call.
      }
    }
  }

  if (typeof value === 'number') {
    if (typeof schema['minimum'] === 'number' && value < schema['minimum']) {
      violations.push(`字段「${path}」不能小于 ${String(schema['minimum'])}`);
    }
    if (typeof schema['maximum'] === 'number' && value > schema['maximum']) {
      violations.push(`字段「${path}」不能大于 ${String(schema['maximum'])}`);
    }
    if (typeof schema['exclusiveMinimum'] === 'number' && value <= schema['exclusiveMinimum']) {
      violations.push(`字段「${path}」必须大于 ${String(schema['exclusiveMinimum'])}`);
    }
    if (typeof schema['exclusiveMaximum'] === 'number' && value >= schema['exclusiveMaximum']) {
      violations.push(`字段「${path}」必须小于 ${String(schema['exclusiveMaximum'])}`);
    }
  }
}

/**
 * Validate `call_mcp_tool` arguments against a tool's `inputSchema`. Returns human-readable
 * Chinese violations (empty when valid); each line names the field, the expected type and the
 * missing required keys so a model can repair the call in one retry.
 */
export function validateMcpToolArguments(
  schema: Record<string, unknown>,
  value: unknown,
): string[] {
  const violations: string[] = [];
  validateSchemaNode(schema, value, 'arguments', violations, 0);
  return violations;
}

/* ------------------------------------------------------------------ meta-tool definitions */

const TOOL_DEFINITIONS = [
  {
    name: 'list_mcp_servers',
    description:
      'List the MCP servers mounted for this step (only enabled servers inside this step’s allowlist). Returns serverId, name, description, transport and any per-mount allowedTools restriction.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false,
      idempotentHint: true,
    },
  },
  {
    name: 'search_mcp_tools',
    description:
      'Search tool summaries (name, description, risk hints; never parameter schemas) across the mounted MCP servers. Use it before calling a tool to find its serverId + tool name.',
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Keywords to match against tool/server name and description; empty lists all allowed tools.',
        },
        limit: {
          type: 'number',
          description: 'Optional maximum number of tools to return (default 50).',
        },
        readOnlyOnly: {
          type: 'boolean',
          description: 'When true, return only tools annotated read-only.',
        },
      },
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false,
      idempotentHint: true,
    },
  },
  {
    name: 'get_mcp_tool_schema',
    description:
      'Load the full JSON Schema (L3) of one MCP tool by serverId + toolName before calling it. Returns inputSchema and outputSchema when the server provides them.',
    inputSchema: {
      type: 'object',
      properties: {
        serverId: { type: 'string', description: 'Server id from list_mcp_servers / search_mcp_tools.' },
        toolName: { type: 'string', description: 'Tool name from search_mcp_tools.' },
      },
      required: ['serverId', 'toolName'],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false,
      idempotentHint: true,
    },
  },
  {
    name: 'call_mcp_tool',
    description:
      'Invoke one MCP tool by serverId + toolName with a JSON arguments object matching its inputSchema (from get_mcp_tool_schema). Rejected with a Chinese isError result when the server/tool is out of scope, disabled, forbidden, or the arguments violate the schema.',
    inputSchema: {
      type: 'object',
      properties: {
        serverId: { type: 'string', description: 'Server id from list_mcp_servers / search_mcp_tools.' },
        toolName: { type: 'string', description: 'Tool name from search_mcp_tools.' },
        arguments: {
          type: 'object',
          description: 'Arguments object validated against the tool inputSchema.',
        },
      },
      required: ['serverId', 'toolName'],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      openWorldHint: true,
      idempotentHint: false,
    },
  },
] as const;

const INSTRUCTIONS = [
  '你是 SecondLoop 的 MCP 工具代理，通过 list_mcp_servers / search_mcp_tools / get_mcp_tool_schema / call_mcp_tool 四个元工具使用本次技能挂载的 MCP 服务器。',
  '',
  '1. 先用 list_mcp_servers 查看允许的服务器，再用 search_mcp_tools 按关键词找出目标工具（返回 serverId 与工具名）。',
  '2. 调用前先用 get_mcp_tool_schema 读取该工具的 inputSchema。',
  '3. 统一用 call_mcp_tool({serverId, toolName, arguments}) 调用；arguments 必须符合 inputSchema，不合法会返回中文纠错，请按提示修正后重试。',
  '4. 只能调用本次挂载且设置中心已启用的工具；被拒绝时不要重复尝试同一越权调用。',
].join('\n');

/* ------------------------------------------------------------------ summaries */

const SUMMARY_MAX_CHARS = 240;

/** Collapse any text to one redacted single-line summary. */
function summarizeText(runId: string, text: string): string {
  const scrubbed = scrubRunText(runId, text);
  const oneLine = scrubbed.replace(/\s+/gu, ' ').trim();
  return oneLine.length > SUMMARY_MAX_CHARS
    ? `${oneLine.slice(0, SUMMARY_MAX_CHARS)}…`
    : oneLine;
}

function errorMessageText(runId: string, error: unknown): string {
  if (error instanceof McpError) return scrubRunText(runId, error.message);
  const raw = error instanceof Error ? error.message : String(error);
  if (/[\u4e00-\u9fff]/u.test(raw)) return scrubRunText(runId, raw);
  return scrubRunText(runId, describeMcpFailureForOperator(error));
}

/* ------------------------------------------------------------------ gateway */

function base64UrlEncode(text: string): string {
  return Buffer.from(text, 'utf8').toString('base64url');
}

function sanitizeClaims(claims: McpGatewayTokenClaims): McpGatewayTokenClaims {
  return {
    version: 1,
    actorId: claims.actorId,
    workspaceId: claims.workspaceId,
    runId: claims.runId,
    nodeId: claims.nodeId,
    attempt: claims.attempt,
    ...(claims.itemKey === undefined || claims.itemKey === ''
      ? {}
      : { itemKey: claims.itemKey }),
    servers: claims.servers.map((entry) => ({
      serverId: entry.serverId,
      ...(entry.allowedTools === undefined ? {} : { allowedTools: [...entry.allowedTools] }),
    })),
    expiresAtSec: claims.expiresAtSec,
  };
}

function isValidClaims(value: unknown): value is McpGatewayTokenClaims {
  if (!isPlainObject(value)) return false;
  if (value['version'] !== 1) return false;
  for (const key of ['actorId', 'workspaceId', 'runId', 'nodeId'] as const) {
    if (typeof value[key] !== 'string' || (value[key] as string) === '') return false;
  }
  if (typeof value['attempt'] !== 'number' || !Number.isFinite(value['attempt'])) return false;
  if (
    value['itemKey'] !== undefined &&
    (typeof value['itemKey'] !== 'string' || value['itemKey'] === '')
  ) {
    return false;
  }
  if (typeof value['expiresAtSec'] !== 'number' || !Number.isFinite(value['expiresAtSec'])) {
    return false;
  }
  if (!Array.isArray(value['servers'])) return false;
  for (const entry of value['servers']) {
    if (!isPlainObject(entry)) return false;
    if (typeof entry['serverId'] !== 'string' || entry['serverId'] === '') return false;
    if (entry['allowedTools'] !== undefined) {
      if (
        !Array.isArray(entry['allowedTools']) ||
        !entry['allowedTools'].every((tool) => typeof tool === 'string')
      ) {
        return false;
      }
    }
  }
  return true;
}

function textToolResult(text: string, isError = false): McpCallToolResult {
  return { content: [{ type: 'text', text }], isError };
}

export function createSelfhostMcpGateway(options: SelfhostMcpGatewayOptions): SelfhostMcpGateway {
  const { port } = options;
  const now = options.now ?? Date.now;
  const tokenKey = deriveSecret(options.signingSecret, MCP_GATEWAY_TOKEN_PURPOSE);
  /** Best-effort cache of serverId → display name for `McpToolEvent.serverName`. */
  const serverNames = new Map<string, string>();

  const displayNameKey = (workspaceId: string, serverId: string): string =>
    `${workspaceId}\u0000${serverId}`;

  const rememberServers = (workspaceId: string, servers: readonly McpServerRecord[]): void => {
    for (const server of servers) serverNames.set(displayNameKey(workspaceId, server.id), server.name);
  };

  const serverNameFor = async (
    scope: McpGatewayScope,
    serverId: string,
  ): Promise<string> => {
    const key = displayNameKey(scope.workspaceId, serverId);
    const cached = serverNames.get(key);
    if (cached !== undefined) return cached;
    try {
      rememberServers(scope.workspaceId, await port.listServers(scope));
    } catch {
      // Best-effort only: the event falls back to the server id.
    }
    return serverNames.get(key) ?? serverId;
  };

  function signPayload(encoded: string): string {
    return hmacSha256Base64Url(tokenKey, encoded);
  }

  async function verifyToken(token: string): Promise<McpGatewayTokenClaims | null> {
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    const [prefix, encoded, signature] = parts;
    if (prefix !== TOKEN_PREFIX || encoded === undefined || signature === undefined) return null;
    if (encoded === '' || signature === '') return null;
    if (!equalText(signPayload(encoded), signature)) return null;
    let parsed: unknown;
    try {
      parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
    } catch {
      return null;
    }
    if (!isValidClaims(parsed)) return null;
    const claims = parsed;
    if (options.isJobActive !== undefined) {
      // Mirror the browser gateway: an active job keeps its token usable past the initial TTL,
      // and an inactive/finished job loses it immediately. Fail closed on false/throw.
      let active = false;
      try {
        active = await options.isJobActive({
          runId: claims.runId,
          nodeId: claims.nodeId,
          attempt: claims.attempt,
          ...(claims.itemKey === undefined ? {} : { itemKey: claims.itemKey }),
        });
      } catch {
        active = false;
      }
      if (!active) return null;
      return claims;
    }
    const graceMs = Math.max(0, options.pausedGraceMs?.(claims) ?? 0);
    if (claims.expiresAtSec * 1000 + graceMs < now()) return null;
    return claims;
  }

  async function convertInvocationResult(
    runId: string,
    result: McpInvocationResult,
  ): Promise<McpCallToolResult> {
    const blocks: LlmContent[] = [];
    for (const block of result.content) {
      if (
        block['type'] === 'image' &&
        typeof block['data'] === 'string' &&
        typeof block['mimeType'] === 'string'
      ) {
        blocks.push({ type: 'image', data: block['data'], mimeType: block['mimeType'] });
        continue;
      }
      if (block['type'] === 'text' && typeof block['text'] === 'string') {
        blocks.push({ type: 'text', text: scrubRunText(runId, block['text']) });
        continue;
      }
      blocks.push({ type: 'text', text: scrubRunText(runId, JSON.stringify(block)) });
    }
    let structured =
      result.structured === undefined ? undefined : scrubRunValue(runId, result.structured);
    let structuredTruncatedNote: string | undefined;
    if (structured !== undefined) {
      let serialized = '';
      try {
        serialized = JSON.stringify(structured) ?? '';
      } catch {
        serialized = '';
      }
      const sizeBytes = Buffer.byteLength(serialized, 'utf8');
      if (sizeBytes > MCP_OUTPUT_MAX_BYTES) {
        structured = undefined;
        structuredTruncatedNote = `Warning: structuredContent truncated (${String(sizeBytes)} bytes > ${String(MCP_OUTPUT_MAX_BYTES)} bytes); 结构化结果超出大小上限，已省略。`;
      }
    }
    if (blocks.length === 0 && structured !== undefined) {
      blocks.push({ type: 'text', text: scrubRunText(runId, JSON.stringify(structured)) });
    }
    const limited =
      blocks.length === 0 ? { content: [] as LlmContent[] } : await limitMcpContent(blocks, options.saveOutput);
    const content: Array<Record<string, unknown>> = limited.content.map((block) =>
      block.type === 'text'
        ? { type: 'text', text: block.text }
        : { type: 'image', data: block.data, mimeType: block.mimeType },
    );
    if (structuredTruncatedNote !== undefined) {
      content.push({ type: 'text', text: scrubRunText(runId, structuredTruncatedNote) });
    }
    return {
      content,
      isError: result.isError === true,
      ...(structured === undefined ? {} : { structuredContent: structured }),
    };
  }

  async function executeMetaTool(
    name: string,
    args: Record<string, unknown>,
    claims: McpGatewayTokenClaims,
    signal: AbortSignal | undefined,
  ): Promise<McpCallToolResult> {
    const runId = claims.runId;
    if (name === 'list_mcp_servers') {
      const scope = scopeForClaims(claims);
      try {
        const servers = await port.listServers(scope);
        rememberServers(claims.workspaceId, servers);
        const payload = servers.map((server) => {
          const mount = claims.servers.find((entry) => entry.serverId === server.id);
          return {
            serverId: server.id,
            name: server.name,
            ...(server.description === undefined || server.description === ''
              ? {}
              : { description: server.description }),
            transport: server.config.transport,
            ...(mount?.allowedTools === undefined
              ? {}
              : { allowedTools: [...mount.allowedTools] }),
          };
        });
        return textToolResult(scrubRunText(runId, JSON.stringify({ servers: payload }, null, 2)));
      } catch (error) {
        return textToolResult(errorMessageText(runId, error), true);
      }
    }

    if (name === 'search_mcp_tools') {
      const scope = scopeForClaims(claims);
      const query = typeof args['query'] === 'string' ? args['query'] : '';
      const limit = args['limit'];
      const readOnlyOnly = args['readOnlyOnly'] === true;
      try {
        const tools = await port.searchTools(scope, query, {
          ...(typeof limit === 'number' && Number.isFinite(limit) && limit > 0 ? { limit } : {}),
          ...(readOnlyOnly ? { readOnlyOnly: true } : {}),
        });
        const payload = tools.map((tool) => {
          const annotated = tool as Partial<SelfhostMcpGatewaySearchTool>;
          return {
            ...(typeof annotated.serverId === 'string' ? { serverId: annotated.serverId } : {}),
            ...(typeof annotated.serverName === 'string'
              ? { serverName: annotated.serverName }
              : {}),
            name: tool.name,
            ...(tool.title === undefined ? {} : { title: tool.title }),
            ...(tool.description === undefined ? {} : { description: tool.description }),
            ...(tool.readOnlyHint === undefined ? {} : { readOnlyHint: tool.readOnlyHint }),
            ...(tool.dangerousHint === undefined ? {} : { dangerousHint: tool.dangerousHint }),
          };
        });
        return textToolResult(scrubRunText(runId, JSON.stringify({ tools: payload }, null, 2)));
      } catch (error) {
        return textToolResult(errorMessageText(runId, error), true);
      }
    }

    if (name === 'get_mcp_tool_schema') {
      const serverId = typeof args['serverId'] === 'string' ? args['serverId'].trim() : '';
      const toolName = typeof args['toolName'] === 'string' ? args['toolName'].trim() : '';
      if (serverId === '' || toolName === '') {
        return textToolResult('缺少必填参数「serverId」或「toolName」，请同时提供服务器 ID 与工具名称。', true);
      }
      const denial = claimsDenialReason(claims, serverId, toolName);
      if (denial !== null) return textToolResult(denial, true);
      const scope = scopeForClaims(claims);
      try {
        const schema = await port.getToolSchema(scope, serverId, toolName);
        if (schema === null) return textToolResult(await toolUnavailableReason(scope, serverId, toolName), true);
        const payload = {
          serverId,
          toolName,
          name: schema.name,
          inputSchema: schema.inputSchema,
          ...(schema.outputSchema === undefined ? {} : { outputSchema: schema.outputSchema }),
          ...(schema.annotations === undefined ? {} : { annotations: schema.annotations }),
        };
        return textToolResult(scrubRunText(runId, JSON.stringify(payload, null, 2)));
      } catch (error) {
        return textToolResult(errorMessageText(runId, error), true);
      }
    }

    if (name === 'call_mcp_tool') return callMcpTool(args, claims, signal);

    return textToolResult(
      `未知工具「${name}」：网关仅提供 list_mcp_servers / search_mcp_tools / get_mcp_tool_schema / call_mcp_tool。`,
      true,
    );
  }

  /** Distinguish a disabled/missing server from a disabled/missing tool for the error line. */
  async function toolUnavailableReason(
    scope: McpGatewayScope,
    serverId: string,
    toolName: string,
  ): Promise<string> {
    let serverPresent = false;
    try {
      const servers = await port.listServers(scope);
      rememberServers(scope.workspaceId, servers);
      serverPresent = servers.some((server) => server.id === serverId);
    } catch {
      serverPresent = false;
    }
    if (!serverPresent) {
      return `MCP 服务器「${serverId}」已停用、不存在或不在当前允许范围内，请先在设置中心启用。`;
    }
    return `MCP 工具「${toolName}」未在设置中心启用或已不存在（服务器「${serverId}」），请先在设置中心启用该工具。`;
  }

  async function callMcpTool(
    args: Record<string, unknown>,
    claims: McpGatewayTokenClaims,
    signal: AbortSignal | undefined,
  ): Promise<McpCallToolResult> {
    const runId = claims.runId;
    const startedAt = now();
    const toolCallId = randomUUID();
    const serverId = typeof args['serverId'] === 'string' ? args['serverId'].trim() : '';
    const toolName = typeof args['toolName'] === 'string' ? args['toolName'].trim() : '';
    const rawArguments = args['arguments'];
    const scope = scopeForClaims(claims);
    const inputSummary = summarizeText(
      runId,
      JSON.stringify(rawArguments === undefined ? {} : rawArguments) ?? '',
    );
    let readOnlyHint: boolean | undefined;

    const emitEvent = async (
      phase: 'start' | 'finish',
      eventServerName: string,
      fields: { isError?: boolean; outputSummary?: string; errorMessage?: string },
    ): Promise<void> => {
      if (options.onToolEvent === undefined) return;
      try {
        await options.onToolEvent({
          phase,
          runId,
          nodeId: claims.nodeId,
          attempt: claims.attempt,
          ...(claims.itemKey === undefined || claims.itemKey === ''
            ? {}
            : { itemKey: claims.itemKey }),
          toolCallId,
          serverName: summarizeText(runId, eventServerName),
          toolName: summarizeText(runId, toolName),
          ...(readOnlyHint === undefined ? {} : { readOnlyHint }),
          ...(phase === 'finish'
            ? {
                durationMs: Math.max(0, now() - startedAt),
                isError: fields.isError === true,
                ...(fields.outputSummary === undefined
                  ? {}
                  : { outputSummary: fields.outputSummary }),
                ...(fields.errorMessage === undefined
                  ? {}
                  : { errorMessage: fields.errorMessage }),
              }
            : {}),
          inputSummary,
        });
      } catch {
        // A listener failure must never change the tool result.
      }
    };

    const fail = async (reason: string): Promise<McpCallToolResult> => {
      const text = scrubRunText(runId, reason);
      const eventServerName = serverId === '' ? '' : await serverNameFor(scope, serverId);
      await emitEvent('finish', eventServerName, {
        isError: true,
        outputSummary: summarizeText(runId, `错误：${text}`),
        errorMessage: summarizeText(runId, text),
      });
      return textToolResult(text, true);
    };

    if (serverId === '' || toolName === '') {
      return fail('缺少必填参数「serverId」或「toolName」，请同时提供服务器 ID 与工具名称。');
    }
    if (
      rawArguments !== undefined &&
      (typeof rawArguments !== 'object' || rawArguments === null || Array.isArray(rawArguments))
    ) {
      return fail('参数「arguments」必须是 JSON 对象。');
    }
    const invocationArguments = (rawArguments ?? {}) as Record<string, unknown>;
    const denial = claimsDenialReason(claims, serverId, toolName);
    if (denial !== null) return fail(denial);

    let schema: McpToolSchema | null;
    try {
      schema = await port.getToolSchema(scope, serverId, toolName);
    } catch (error) {
      return fail(errorMessageText(runId, error));
    }
    if (schema === null) {
      return fail(await toolUnavailableReason(scope, serverId, toolName));
    }
    const rawReadOnlyHint = schema.annotations?.['readOnlyHint'];
    readOnlyHint = typeof rawReadOnlyHint === 'boolean' ? rawReadOnlyHint : undefined;

    const violations = validateMcpToolArguments(schema.inputSchema, invocationArguments);
    if (violations.length > 0) {
      return fail(
        `调用 MCP 工具「${toolName}」的参数不符合其 JSON Schema，请修正后重试：\n- ${violations.join('\n- ')}`,
      );
    }

    const eventServerName = await serverNameFor(scope, serverId);
    await emitEvent('start', eventServerName, {});

    const request: McpInvocationRequest = {
      serverId,
      toolName,
      arguments: invocationArguments,
      workspaceId: claims.workspaceId,
      runId: claims.runId,
      nodeId: claims.nodeId,
      attempt: claims.attempt,
      ...(claims.itemKey === undefined || claims.itemKey === ''
        ? {}
        : { itemKey: claims.itemKey }),
    };
    let rawResult: McpInvocationResult;
    try {
      rawResult = await port.invoke(request, {
        scope,
        ...(signal === undefined ? {} : { signal }),
      });
    } catch (error) {
      return fail(errorMessageText(runId, error));
    }
    let result: McpCallToolResult;
    try {
      result = await convertInvocationResult(runId, rawResult);
    } catch (error) {
      return fail(errorMessageText(runId, error));
    }
    const resultText = result.content
      .map((block) => (typeof block['text'] === 'string' ? block['text'] : ''))
      .filter((text) => text !== '')
      .join('\n');
    await emitEvent('finish', eventServerName, {
      isError: result.isError,
      outputSummary: summarizeText(
        runId,
        result.isError ? `错误：${resultText}` : resultText,
      ),
      ...(result.isError
        ? { errorMessage: summarizeText(runId, resultText === '' ? 'MCP 工具调用失败' : resultText) }
        : {}),
    });
    return result;
  }

  async function handleMessage(
    raw: unknown,
    claims: McpGatewayTokenClaims,
    signal: AbortSignal | undefined,
  ): Promise<Record<string, unknown> | null> {
    if (!isPlainObject(raw)) {
      return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'invalid request' } };
    }
    const message = raw as { id?: unknown; method?: unknown; params?: unknown };
    const id = message.id;
    const method = typeof message.method === 'string' ? message.method : undefined;
    // A notification (no id) is acknowledged with no body; a stray response is ignored.
    if (method !== undefined && id === undefined) return null;
    if (method === undefined) return null;
    if (typeof id !== 'string' && typeof id !== 'number') {
      return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'invalid id' } };
    }

    if (method === 'initialize') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: MCP_GATEWAY_PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: { name: 'secondloop-mcp-gateway', version: '1.0.0' },
          instructions: INSTRUCTIONS,
        },
      };
    }
    if (method === 'ping') return { jsonrpc: '2.0', id, result: {} };
    if (method === 'tools/list') {
      return { jsonrpc: '2.0', id, result: { tools: TOOL_DEFINITIONS } };
    }
    if (method === 'tools/call') {
      const params = (message.params ?? {}) as { name?: unknown; arguments?: unknown };
      const toolName = typeof params.name === 'string' ? params.name : '';
      const toolArgs = isPlainObject(params.arguments) ? params.arguments : {};
      try {
        const result = await executeMetaTool(toolName, toolArgs, claims, signal);
        return { jsonrpc: '2.0', id, result };
      } catch (error) {
        const text = scrubRunText(claims.runId, errorMessageText(claims.runId, error));
        return { jsonrpc: '2.0', id, result: textToolResult(text, true) };
      }
    }
    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `method not found: ${method}` },
    };
  }

  function unauthorized(): Response {
    return new Response(
      JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32001, message: 'unauthorized' } }),
      { status: 401, headers: { 'content-type': 'application/json' } },
    );
  }

  return {
    async handleHttpRequest(request: Request): Promise<Response> {
      if (request.method === 'GET') {
        // No server-to-client stream: the client treats 405 as "no GET stream" and moves on.
        return new Response('method not allowed', {
          status: 405,
          headers: { allow: 'POST, DELETE' },
        });
      }
      if (request.method === 'DELETE') {
        const header = request.headers.get('authorization') ?? '';
        const token = /^Bearer\s+(.+)$/iu.exec(header.trim())?.[1]?.trim() ?? '';
        if ((await verifyToken(token)) === null) return unauthorized();
        return new Response(null, { status: 204 });
      }
      if (request.method !== 'POST') {
        return new Response('method not allowed', { status: 405 });
      }
      const header = request.headers.get('authorization') ?? '';
      const token = /^Bearer\s+(.+)$/iu.exec(header.trim())?.[1]?.trim() ?? '';
      const claims = await verifyToken(token);
      if (claims === null) return unauthorized();

      let body: unknown;
      try {
        body = await request.json();
      } catch {
        return new Response(
          JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } }),
          { status: 400, headers: { 'content-type': 'application/json' } },
        );
      }

      if (Array.isArray(body)) {
        const responses: Array<Record<string, unknown>> = [];
        for (const entry of body) {
          const response = await handleMessage(entry, claims, request.signal);
          if (response !== null) responses.push(response);
        }
        if (responses.length === 0) return new Response(null, { status: 202 });
        return new Response(JSON.stringify(responses), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }

      const response = await handleMessage(body, claims, request.signal);
      if (response === null) return new Response(null, { status: 202 });
      return new Response(JSON.stringify(response), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },

    issueToken(claims: McpGatewayTokenClaims) {
      const sanitized = sanitizeClaims(claims);
      const encoded = base64UrlEncode(JSON.stringify(sanitized));
      return {
        token: `${TOKEN_PREFIX}.${encoded}.${signPayload(encoded)}`,
        expiresAt: new Date(sanitized.expiresAtSec * 1000).toISOString(),
      };
    },
  };
}
