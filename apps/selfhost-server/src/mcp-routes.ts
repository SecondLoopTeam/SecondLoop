/**
 * MCP server settings HTTP routes (Issue #89 WP1).
 *
 * Mounted under `/api` (so the full paths are `/api/mcp/...`). Every mutation validates the
 * shape at the boundary, re-runs the remote-URL SSRF check (https/loopback + blocked infra
 * ports + DNS), and delegates persistence to `McpServerStorePort` / `McpOAuthStorePort`.
 * Responses serialize only non-sensitive config/pointers — never a plaintext credential or
 * token. Delete/enable guards return 409 `mcp_server_referenced` with `affectedWorkflows`.
 */
import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import type {
  McpCredentialSlot,
  McpServerConfig,
  McpServerPatch,
  McpServerRecord,
  McpServerScope,
} from '@secondloop/core';
import {
  McpError,
  McpServerReferencedError,
  McpValidationError,
  applyMcpServerImport,
  assertMcpUrlAllowed,
  describeMcpFailureForOperator,
  parseMcpImportPreview,
  scrubAnyRunText,
} from '@secondloop/adapters-selfhost';
import type { Dependencies } from './deps.js';
import { deploymentBlockedLocalPorts } from './deps.js';

type RouteStatus = 400 | 401 | 403 | 404 | 409 | 413 | 500 | 502 | 504;

interface JsonContext {
  json: (body: unknown, status?: RouteStatus) => Response;
}

const HUMAN_ROLES = new Set(['owner', 'user', 'admin', 'operator']);
const SCOPES: readonly McpServerScope[] = ['workspace', 'personal', 'team'];

function classifyRole(role: string | undefined): 'user' | 'agent' | null {
  if (role === undefined || role === '') return null;
  if (HUMAN_ROLES.has(role)) return 'user';
  if (role === 'agent') return 'agent';
  return null;
}

function statusOf(error: unknown): RouteStatus {
  const statusCode = (error as { statusCode?: unknown } | null)?.statusCode;
  if (
    statusCode === 400 ||
    statusCode === 401 ||
    statusCode === 403 ||
    statusCode === 404 ||
    statusCode === 409 ||
    statusCode === 413 ||
    statusCode === 500 ||
    statusCode === 502 ||
    statusCode === 504
  ) {
    return statusCode;
  }
  return 500;
}

function fail(c: JsonContext, error: unknown): Response {
  if (error instanceof McpError) {
    const details =
      error.details !== null && typeof error.details === 'object' && !Array.isArray(error.details)
        ? (error.details as Record<string, unknown>)
        : {};
    return c.json(
      { error: error.message, code: error.code, ...details },
      statusOf(error) as RouteStatus,
    );
  }
  return c.json(
    { error: error instanceof Error ? error.message : String(error) },
    statusOf(error),
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

async function readJsonObject(c: {
  req: { json: () => Promise<unknown> };
}): Promise<Record<string, unknown>> {
  const body = await c.req.json().catch(() => null);
  if (!isRecord(body)) {
    throw new McpValidationError('请求体必须是合法的 JSON 对象。');
  }
  return body;
}

function parseExpectedVersion(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new McpValidationError('expectedVersion 必须是非负整数。');
  }
  return value;
}

function parseServerPatch(body: Record<string, unknown>): McpServerPatch {
  const patch: McpServerPatch = {};
  if (body['name'] !== undefined) {
    if (typeof body['name'] !== 'string') throw new McpValidationError('name 必须是字符串。');
    patch.name = body['name'];
  }
  if (body['description'] !== undefined) {
    if (body['description'] !== null && typeof body['description'] !== 'string') {
      throw new McpValidationError('description 必须是字符串或 null。');
    }
    patch.description = body['description'] as string | null;
  }
  if (body['scope'] !== undefined) {
    if (typeof body['scope'] !== 'string' || !SCOPES.includes(body['scope'] as McpServerScope)) {
      throw new McpValidationError('scope 只能是 workspace / personal / team。');
    }
    patch.scope = body['scope'] as McpServerScope;
  }
  if (body['config'] !== undefined) {
    if (!isRecord(body['config'])) throw new McpValidationError('config 必须是对象。');
    patch.config = body['config'] as unknown as McpServerConfig;
  }
  if (body['credentialRefs'] !== undefined) {
    if (!Array.isArray(body['credentialRefs'])) {
      throw new McpValidationError('credentialRefs 必须是数组。');
    }
    patch.credentialRefs = body['credentialRefs'] as McpCredentialSlot[];
  }
  if (body['enabled'] !== undefined) {
    if (typeof body['enabled'] !== 'boolean') throw new McpValidationError('enabled 必须是布尔值。');
    patch.enabled = body['enabled'];
  }
  return patch;
}

function blockedPortsFor(deps: Dependencies): readonly number[] {
  return deploymentBlockedLocalPorts(deps.config);
}

async function validateRemoteConfig(deps: Dependencies, config: McpServerConfig): Promise<void> {
  if (config.transport === 'stdio') return;
  if (typeof config.url !== 'string' || config.url.trim() === '') {
    throw new McpValidationError('远程 MCP 服务器必须填写地址 url。');
  }
  await assertMcpUrlAllowed(config.url, { blockedPorts: blockedPortsFor(deps) });
}

function serializeConfig(config: McpServerConfig): Record<string, unknown> {
  const record = { ...(config as unknown as Record<string, unknown>) };
  // Reserved internal OAuth metadata is surfaced through `authorization`, not mixed into config.
  delete record['oauthConnection'];
  return record;
}

async function serializeServer(
  deps: Dependencies,
  record: McpServerRecord,
): Promise<Record<string, unknown>> {
  let tools: Array<{ enabled: boolean }> = [];
  const catalog = deps.mcpCatalog;
  if (catalog !== undefined && typeof catalog.listToolsDetailed === 'function') {
    tools = await catalog.listToolsDetailed(record.workspaceId, record.id).catch(() => []);
  }
  const enabledTools = tools.filter((tool) => tool.enabled).length;
  let authorization: Record<string, unknown> | null = null;
  const config = record.config;
  if (
    config.transport !== 'stdio' &&
    config.oauthConnectionId !== undefined &&
    deps.mcpOAuthStore !== undefined
  ) {
    const connection = await deps.mcpOAuthStore
      .describe(record.workspaceId, config.oauthConnectionId)
      .catch(() => null);
    if (connection !== null) {
      authorization = {
        connectionId: connection.connectionId,
        status: connection.status,
        ...(connection.expiresAt === undefined ? {} : { expiresAt: connection.expiresAt }),
        ...(connection.updatedAt === undefined ? {} : { updatedAt: connection.updatedAt }),
      };
    }
  }
  let status: string;
  if (!record.enabled) status = 'disabled';
  else if (
    authorization !== null &&
    (authorization['status'] === 'needs-auth' || authorization['status'] === 'expired')
  ) {
    status = 'needs-auth';
  } else status = 'ready';
  return {
    ...record,
    transport: config.transport,
    config: serializeConfig(config),
    toolCount: { total: tools.length, enabled: enabledTools },
    authorization,
    status,
  };
}

async function serializeServers(
  deps: Dependencies,
  records: readonly McpServerRecord[],
): Promise<Array<Record<string, unknown>>> {
  const out: Array<Record<string, unknown>> = [];
  for (const record of records) out.push(await serializeServer(deps, record));
  return out;
}

function requireStore(deps: Dependencies) {
  if (deps.mcpServerStore === undefined) {
    throw new McpError('mcp_not_configured', 'MCP 服务尚未配置，请检查服务端装配。', 500);
  }
  return deps.mcpServerStore;
}

function requireCatalog(deps: Dependencies) {
  if (deps.mcpCatalog === undefined) {
    throw new McpError('mcp_not_configured', 'MCP 服务尚未配置，请检查服务端装配。', 500);
  }
  return deps.mcpCatalog;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/gu, '&amp;')
    .replace(/</gu, '&lt;')
    .replace(/>/gu, '&gt;')
    .replace(/"/gu, '&quot;');
}

function oauthResultHtml(ok: boolean, message: string, targetOrigin: string): string {
  const payload = JSON.stringify({ type: 'mcp-oauth-result', ok }).replace(/</gu, '\\u003c');
  const originLiteral = JSON.stringify(targetOrigin);
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>${ok ? 'MCP 授权完成' : 'MCP 授权失败'}</title>
<style>body{font-family:system-ui,-apple-system,"PingFang SC",sans-serif;margin:48px;color:#111827}h1{font-size:20px}p{color:#374151}</style>
</head><body>
<h1>${ok ? '授权完成' : '授权失败'}</h1>
<p>${escapeHtml(message)}</p>
<script>try{window.opener&&window.opener.postMessage(${payload},${originLiteral})}catch(e){}${ok ? 'setTimeout(function(){window.close()},80)' : ''}</script>
</body></html>`;
}

/** The control plane's own browser origin; the OAuth callback only posts back to it. */
function ownPublicOrigin(publicBaseUrl: string): string {
  try {
    return new URL(publicBaseUrl).origin;
  } catch {
    // Fail closed: an invalid configured origin posts to no window rather than any origin.
    return '';
  }
}

export function registerMcpRoutes(api: Hono, deps: Dependencies): void {
  const requireIdentity = async (context: {
    req: { raw: Request };
    json: (body: unknown, status?: RouteStatus) => Response;
  }) => {
    const identity = await deps.auth.verifyRequest(context.req.raw);
    if (identity === null) {
      return { identity: null, response: context.json({ error: 'unauthorized' }, 401) };
    }
    if (identity.workspaceId !== deps.config.workspaceId) {
      return { identity: null, response: context.json({ error: 'forbidden' }, 403) };
    }
    if (classifyRole(identity.role) === null) {
      return { identity: null, response: context.json({ error: 'forbidden' }, 403) };
    }
    return { identity, response: null };
  };

  api.get('/mcp/servers', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;
    try {
      const store = requireStore(deps);
      const scopeRaw = c.req.query('scope');
      if (scopeRaw !== undefined && !SCOPES.includes(scopeRaw as McpServerScope)) {
        throw new McpValidationError('scope 只能是 workspace / personal / team。');
      }
      const records = await store.list(deps.config.workspaceId, {
        ...(scopeRaw === undefined ? {} : { scope: scopeRaw as McpServerScope }),
        ...(c.req.query('enabledOnly') === 'true' ? { enabledOnly: true } : {}),
        ...(c.req.query('query') === undefined ? {} : { query: c.req.query('query') as string }),
      });
      return c.json({ servers: await serializeServers(deps, records) });
    } catch (error) {
      return fail(c, error);
    }
  });

  api.post('/mcp/servers', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;
    try {
      const store = requireStore(deps);
      const body = await readJsonObject(c);
      if (body['name'] === undefined) throw new McpValidationError('创建 MCP 服务器必须填写名称 name。');
      if (body['config'] === undefined) throw new McpValidationError('创建 MCP 服务器必须提供配置 config。');
      const patch = parseServerPatch(body);
      await validateRemoteConfig(deps, patch.config as McpServerConfig);
      const record = await store.put(deps.config.workspaceId, randomUUID(), {
        ...patch,
        enabled: patch.enabled ?? true,
      });
      return c.json({ server: await serializeServer(deps, record) }, 201);
    } catch (error) {
      return fail(c, error);
    }
  });

  api.get('/mcp/servers/:id', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;
    try {
      const store = requireStore(deps);
      const record = await store.describe(deps.config.workspaceId, c.req.param('id'));
      if (record === null) {
        return c.json({ error: 'MCP 服务器不存在。', code: 'mcp_server_not_found' }, 404);
      }
      return c.json({ server: await serializeServer(deps, record) });
    } catch (error) {
      return fail(c, error);
    }
  });

  api.put('/mcp/servers/:id', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;
    try {
      const store = requireStore(deps);
      const id = c.req.param('id');
      const existing = await store.describe(deps.config.workspaceId, id);
      if (existing === null) {
        return c.json({ error: 'MCP 服务器不存在。', code: 'mcp_server_not_found' }, 404);
      }
      const body = await readJsonObject(c);
      const patch = parseServerPatch(body);
      if (patch.config !== undefined) await validateRemoteConfig(deps, patch.config);
      const expectedVersion = parseExpectedVersion(body['expectedVersion']);
      const record = await store.put(
        deps.config.workspaceId,
        id,
        patch,
        expectedVersion,
      );
      return c.json({ server: await serializeServer(deps, record) });
    } catch (error) {
      return fail(c, error);
    }
  });

  api.delete('/mcp/servers/:id', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;
    try {
      const store = requireStore(deps);
      const id = c.req.param('id');
      const existing = await store.describe(deps.config.workspaceId, id);
      if (existing === null) {
        return c.json({ error: 'MCP 服务器不存在。', code: 'mcp_server_not_found' }, 404);
      }
      const references = await store.countReferences(deps.config.workspaceId, id);
      if (references.length > 0) {
        const names = references.map((reference) => reference.graphName ?? reference.graphId);
        throw new McpServerReferencedError(
          `该 MCP 服务器仍被 ${String(references.length)} 个工作流引用（${names.join('、')}），请先解除引用后再删除。`,
          references,
        );
      }
      if (
        existing.config.transport !== 'stdio' &&
        existing.config.oauthConnectionId !== undefined &&
        deps.mcpOAuthStore !== undefined
      ) {
        await deps.mcpOAuthStore
          .remove(deps.config.workspaceId, existing.config.oauthConnectionId)
          .catch(() => undefined);
      }
      await deps.mcpExecution?.close(id);
      await store.remove(deps.config.workspaceId, id);
      return c.json({ ok: true, deleted: true });
    } catch (error) {
      return fail(c, error);
    }
  });

  api.patch('/mcp/servers/:id', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;
    try {
      const store = requireStore(deps);
      const id = c.req.param('id');
      const existing = await store.describe(deps.config.workspaceId, id);
      if (existing === null) {
        return c.json({ error: 'MCP 服务器不存在。', code: 'mcp_server_not_found' }, 404);
      }
      const body = await readJsonObject(c);
      if (typeof body['enabled'] !== 'boolean') {
        throw new McpValidationError('PATCH 仅支持切换 enabled（布尔值）。');
      }
      const enabled = body['enabled'];
      const expectedVersion = parseExpectedVersion(body['expectedVersion']);
      let references: Awaited<ReturnType<typeof store.countReferences>> = [];
      if (!enabled) {
        references = await store.countReferences(deps.config.workspaceId, id);
      }
      const record = await store.put(
        deps.config.workspaceId,
        id,
        { enabled },
        expectedVersion,
      );
      if (!enabled) await deps.mcpExecution?.close(id);
      const serialized = await serializeServer(deps, record);
      if (!enabled && references.length > 0) {
        const names = references.map((reference) => reference.graphName ?? reference.graphId);
        return c.json({
          server: serialized,
          warning: `该 MCP 服务器仍被 ${String(references.length)} 个工作流引用（${names.join('、')}），停用后这些步骤将无法运行。`,
          affectedWorkflows: references,
        });
      }
      return c.json({ server: serialized });
    } catch (error) {
      return fail(c, error);
    }
  });

  api.post('/mcp/servers/:id/test', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;
    const startedAt = Date.now();
    try {
      const store = requireStore(deps);
      const catalog = requireCatalog(deps);
      const id = c.req.param('id');
      const existing = await store.describe(deps.config.workspaceId, id);
      if (existing === null) {
        return c.json({ error: 'MCP 服务器不存在。', code: 'mcp_server_not_found' }, 404);
      }
      try {
        const summaries = await catalog.refresh(deps.config.workspaceId, id);
        const tools =
          typeof catalog.listToolsDetailed === 'function'
            ? await catalog.listToolsDetailed(deps.config.workspaceId, id)
            : summaries.map((summary) => ({
                ...summary,
                enabled: true,
                dangerousHint: summary.dangerousHint ?? true,
              }));
        return c.json({
          ok: true,
          durationMs: Date.now() - startedAt,
          tools,
          status: 'ready',
        });
      } catch (error) {
        const message = scrubAnyRunText(describeMcpFailureForOperator(error));
        const errorStatus = statusOf(error);
        const needsAuth =
          errorStatus === 401 ||
          (error instanceof McpError &&
            (error.code === 'mcp_auth_failed' ||
              error.code === 'mcp_oauth_needs_auth' ||
              error.code === 'mcp_oauth_refresh_failed' ||
              error.code === 'mcp_oauth_expired'));
        if (
          needsAuth &&
          existing.config.transport !== 'stdio' &&
          existing.config.oauthConnectionId !== undefined &&
          deps.mcpOAuthStore !== undefined
        ) {
          const connection = await deps.mcpOAuthStore
            .describe(deps.config.workspaceId, existing.config.oauthConnectionId)
            .catch(() => null);
          if (connection !== null) {
            await deps.mcpOAuthStore
              .markStatus(deps.config.workspaceId, connection.connectionId, 'needs-auth')
              .catch(() => undefined);
          }
        }
        const cached =
          typeof catalog.listToolsDetailed === 'function'
            ? await catalog.listToolsDetailed(deps.config.workspaceId, id).catch(() => [])
            : [];
        return c.json({
          ok: false,
          durationMs: Date.now() - startedAt,
          tools: cached,
          status: needsAuth ? 'needs-auth' : 'error',
          reason: message,
        });
      }
    } catch (error) {
      return fail(c, error);
    }
  });

  api.get('/mcp/servers/:id/tools', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;
    try {
      const store = requireStore(deps);
      const catalog = requireCatalog(deps);
      const id = c.req.param('id');
      const existing = await store.describe(deps.config.workspaceId, id);
      if (existing === null) {
        return c.json({ error: 'MCP 服务器不存在。', code: 'mcp_server_not_found' }, 404);
      }
      const tools =
        typeof catalog.listToolsDetailed === 'function'
          ? await catalog.listToolsDetailed(deps.config.workspaceId, id)
          : (await catalog.listTools(deps.config.workspaceId, id)).map((summary) => ({
              ...summary,
              enabled: true,
              dangerousHint: summary.dangerousHint ?? true,
            }));
      return c.json({ tools });
    } catch (error) {
      return fail(c, error);
    }
  });

  // Issue #89: the step drawer's parameter editor needs the selected tool's full inputSchema to
  // hint argument fields, and the settings tools routes only expose summaries. This is a read-only
  // projection of `McpCatalogPort.getToolSchema`; it never returns a credential, URL or command.
  api.get('/mcp/servers/:id/tools/:toolName/schema', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;
    const catalog = deps.mcpCatalog;
    if (catalog === undefined) {
      return c.json({ error: 'mcp_not_configured', message: 'MCP 服务尚未配置。' }, 500);
    }
    try {
      const schema = await catalog.getToolSchema(
        deps.config.workspaceId,
        c.req.param('id'),
        c.req.param('toolName'),
      );
      return c.json({ schema });
    } catch (error) {
      return c.json(
        {
          error: 'mcp_schema_failed',
          message: error instanceof Error ? error.message : String(error),
        },
        500,
      );
    }
  });

  api.patch('/mcp/servers/:id/tools/:toolName', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;
    try {
      const store = requireStore(deps);
      const catalog = requireCatalog(deps);
      const id = c.req.param('id');
      const toolName = c.req.param('toolName');
      const existing = await store.describe(deps.config.workspaceId, id);
      if (existing === null) {
        return c.json({ error: 'MCP 服务器不存在。', code: 'mcp_server_not_found' }, 404);
      }
      if (toolName.trim() === '') throw new McpValidationError('工具名不能为空。');
      const body = await readJsonObject(c);
      if (typeof body['enabled'] !== 'boolean') {
        throw new McpValidationError('enabled 必须是布尔值。');
      }
      if (typeof catalog.setToolEnabled !== 'function') {
        throw new McpError('mcp_not_configured', 'MCP 工具目录服务不支持工具开关。', 500);
      }
      const tool = await catalog.setToolEnabled(
        deps.config.workspaceId,
        id,
        toolName,
        body['enabled'],
      );
      return c.json({ tool });
    } catch (error) {
      return fail(c, error);
    }
  });

  api.post('/mcp/import/parse', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;
    try {
      const store = requireStore(deps);
      const body = await readJsonObject(c);
      if (body['json'] === undefined) throw new McpValidationError('缺少待导入的 json 字段。');
      const existing = await store.list(deps.config.workspaceId);
      const preview = parseMcpImportPreview(
        body['json'],
        existing.map((record) => ({ id: record.id, name: record.name })),
      );
      return c.json(preview);
    } catch (error) {
      return fail(c, error);
    }
  });

  api.post('/mcp/import/apply', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;
    try {
      const store = requireStore(deps);
      const vault = deps.secretVault;
      if (vault === undefined) {
        throw new McpError('mcp_not_configured', '加密凭据库尚未配置，无法导入 MCP 服务器。', 500);
      }
      const body = await readJsonObject(c);
      if (body['json'] === undefined) throw new McpValidationError('缺少待导入的 json 字段。');
      let selectedNames: string[] | undefined;
      if (body['selectedNames'] !== undefined) {
        if (
          !Array.isArray(body['selectedNames']) ||
          body['selectedNames'].some((entry) => typeof entry !== 'string')
        ) {
          throw new McpValidationError('selectedNames 必须是字符串数组。');
        }
        selectedNames = body['selectedNames'] as string[];
      }
      const conflictRaw = body['conflictResolution'];
      if (
        conflictRaw !== undefined &&
        conflictRaw !== 'skip' &&
        conflictRaw !== 'overwrite' &&
        conflictRaw !== 'rename'
      ) {
        throw new McpValidationError('conflictResolution 只能是 skip / overwrite / rename。');
      }
      const result = await applyMcpServerImport({
        workspaceId: deps.config.workspaceId,
        raw: body['json'],
        store,
        vault,
        ...(selectedNames === undefined ? {} : { selectedNames }),
        ...(conflictRaw === undefined
          ? {}
          : { conflictResolution: conflictRaw as 'skip' | 'overwrite' | 'rename' }),
        validateUrl: async (url) => {
          await assertMcpUrlAllowed(url, { blockedPorts: blockedPortsFor(deps) });
        },
      });
      return c.json({ ok: true, ...result });
    } catch (error) {
      return fail(c, error);
    }
  });

  api.post('/mcp/servers/:id/oauth/start', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;
    try {
      const store = requireStore(deps);
      const oauth = deps.mcpOAuth;
      if (oauth === undefined) {
        throw new McpError('mcp_not_configured', 'MCP OAuth 服务尚未配置。', 500);
      }
      const id = c.req.param('id');
      const server = await store.describe(deps.config.workspaceId, id);
      if (server === null) {
        return c.json({ error: 'MCP 服务器不存在。', code: 'mcp_server_not_found' }, 404);
      }
      const redirectUri = new URL('/api/mcp/oauth/callback', deps.config.publicBaseUrl).href;
      const started = await oauth.start({
        workspaceId: deps.config.workspaceId,
        server,
        redirectUri,
      });
      return c.json({
        authorizationUrl: started.authorizationUrl,
        state: started.state,
        redirectUri,
      });
    } catch (error) {
      return fail(c, error);
    }
  });

  // Public browser callback: the provider redirect carries no operator bearer token, so the
  // unguessable one-time `state` (validated inside the OAuth client) is the capability here.
  api.get('/mcp/oauth/callback', async (c) => {
    c.header('Cache-Control', 'no-store');
    const targetOrigin = ownPublicOrigin(deps.config.publicBaseUrl);
    const oauth = deps.mcpOAuth;
    if (oauth === undefined) {
      return c.html(oauthResultHtml(false, 'MCP OAuth 服务尚未配置。', targetOrigin), 500);
    }
    const providerError = c.req.query('error');
    if (providerError !== undefined && providerError !== '') {
      const description = c.req.query('error_description') ?? '';
      const message = `授权被拒绝或失败：${providerError}${description === '' ? '' : `（${description}）`}`;
      return c.html(oauthResultHtml(false, message, targetOrigin), 400);
    }
    const code = c.req.query('code');
    const state = c.req.query('state');
    if (code === undefined || code === '' || state === undefined || state === '') {
      return c.html(oauthResultHtml(false, '授权回调缺少 code 或 state 参数，请返回设置中心重新发起授权。', targetOrigin), 400);
    }
    try {
      await oauth.complete({ code, state });
      return c.html(oauthResultHtml(true, '授权成功，可关闭此页面并返回设置中心。', targetOrigin), 200);
    } catch (error) {
      const message = scrubAnyRunText(
        error instanceof Error ? error.message : String(error),
      );
      const status = statusOf(error) === 500 ? 500 : 400;
      return c.html(oauthResultHtml(false, message, targetOrigin), status);
    }
  });
}

export function createMcpRoutes(deps: Dependencies): Hono {
  const api = new Hono();
  registerMcpRoutes(api, deps);
  return api;
}
