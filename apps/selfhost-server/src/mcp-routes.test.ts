import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';
import type {
  McpCredentialSlot,
  McpExecutionAdapter,
  McpInvocationRequest,
  McpInvocationResult,
  McpOAuthConnection,
  McpOAuthStatus,
  McpOAuthStorePort,
  McpServerListFilter,
  McpServerPatch,
  McpServerRecord,
  McpServerReference,
  McpServerStorePort,
  McpToolSchema,
  McpToolSummary,
  PutSecretParams,
  SecretRef,
  SecretVaultDescription,
  SecretVaultPort,
} from '@secondloop/core';
import {
  McpClientError,
  McpError,
  McpOAuthError,
  McpServerNameConflictError,
  McpVersionConflictError,
} from '@secondloop/adapters-selfhost';
import type { Dependencies } from './deps.js';
import { registerMcpRoutes } from './mcp-routes.js';

class MemoryVault implements SecretVaultPort {
  readonly values = new Map<string, string>();
  async put(params: PutSecretParams): Promise<SecretRef> {
    this.values.set(`${params.workspaceId}\u0000${params.vaultId}`, params.value);
    return { vaultId: params.vaultId, version: 1, filled: true };
  }
  async get(workspaceId: string, vaultId: string): Promise<string | null> {
    return this.values.get(`${workspaceId}\u0000${vaultId}`) ?? null;
  }
  async describe(workspaceId: string, vaultId: string): Promise<SecretVaultDescription | null> {
    return this.values.has(`${workspaceId}\u0000${vaultId}`)
      ? { vaultId, version: 1, filled: true }
      : null;
  }
  async delete(workspaceId: string, vaultId: string): Promise<void> {
    this.values.delete(`${workspaceId}\u0000${vaultId}`);
  }
}

interface FakeState {
  records: Map<string, McpServerRecord>;
  references: Map<string, McpServerReference[]>;
  toolsByServer: Map<string, Array<{ name: string; title?: string; description?: string; readOnlyHint?: boolean; dangerousHint: boolean; enabled: boolean; lastError?: string }>>;
  connections: Map<string, McpOAuthConnection>;
  completeCalls: Array<Record<string, unknown>>;
  startCalls: Array<Record<string, unknown>>;
  testFailure: Error | null;
  oauthError: Error | null;
  closedServers: string[];
  toolSchema: McpToolSchema | null;
  toolSchemaError: Error | null;
}

function createHarness() {
  const state: FakeState = {
    records: new Map(),
    references: new Map(),
    toolsByServer: new Map(),
    connections: new Map(),
    completeCalls: [],
    startCalls: [],
    testFailure: null,
    oauthError: null,
    closedServers: [],
    toolSchema: null,
    toolSchemaError: null,
  };

  const store: McpServerStorePort = {
    async list(workspaceId: string, filter?: McpServerListFilter): Promise<McpServerRecord[]> {
      const query = filter?.query?.trim().toLowerCase() ?? '';
      return [...state.records.values()]
        .filter((record) => record.workspaceId === workspaceId)
        .filter((record) => filter?.scope === undefined || record.scope === filter.scope)
        .filter((record) => filter?.enabledOnly !== true || record.enabled)
        .filter(
          (record) =>
            query === '' ||
            record.name.toLowerCase().includes(query) ||
            (record.description ?? '').toLowerCase().includes(query),
        )
        .sort((a, b) => a.name.localeCompare(b.name));
    },
    async describe(workspaceId: string, serverId: string): Promise<McpServerRecord | null> {
      const record = state.records.get(serverId);
      return record !== undefined && record.workspaceId === workspaceId ? record : null;
    },
    async put(
      workspaceId: string,
      serverId: string,
      patch: McpServerPatch,
      expectedVersion?: number,
    ): Promise<McpServerRecord> {
      const existing = state.records.get(serverId);
      if (existing !== undefined && existing.workspaceId !== workspaceId) {
        throw new McpError('mcp_not_found', 'MCP 服务器不存在。', 404);
      }
      if (existing === undefined && expectedVersion !== undefined && expectedVersion !== 0) {
        throw new McpVersionConflictError(expectedVersion, 0);
      }
      if (existing !== undefined && expectedVersion !== undefined) {
        if (expectedVersion !== existing.version) {
          throw new McpVersionConflictError(expectedVersion, existing.version);
        }
      }
      const nextName = patch.name ?? existing?.name ?? '';
      if (
        patch.name !== undefined &&
        [...state.records.values()].some(
          (record) =>
            record.workspaceId === workspaceId &&
            record.id !== serverId &&
            record.name === nextName,
        )
      ) {
        throw new McpServerNameConflictError(nextName);
      }
      const enabled = patch.enabled ?? existing?.enabled ?? true;
      const config =
        patch.config === undefined
          ? existing?.config
          : { ...patch.config, enabled } as McpServerRecord['config'];
      if (config === undefined) throw new McpError('mcp_validation_error', '缺少配置', 400);
      if (patch.config === undefined && existing !== undefined) {
        (config as { enabled: boolean }).enabled = enabled;
      }
      const credentialRefs: McpCredentialSlot[] =
        patch.credentialRefs ?? existing?.credentialRefs ?? [];
      const now = new Date().toISOString();
      const record: McpServerRecord = {
        id: serverId,
        workspaceId,
        scope: patch.scope ?? existing?.scope ?? 'workspace',
        name: nextName,
        ...(patch.description === null
          ? {}
          : { description: patch.description ?? existing?.description }),
        config,
        credentialRefs,
        enabled,
        version: existing === undefined ? 1 : existing.version + 1,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
      };
      if (record.description === undefined) delete record.description;
      state.records.set(serverId, record);
      return record;
    },
    async remove(workspaceId: string, serverId: string): Promise<void> {
      const record = state.records.get(serverId);
      if (record?.workspaceId === workspaceId) state.records.delete(serverId);
    },
    async countReferences(workspaceId: string, serverId: string): Promise<McpServerReference[]> {
      const record = state.records.get(serverId);
      if (record?.workspaceId !== workspaceId) return [];
      return state.references.get(serverId) ?? [];
    },
  };

  const defaultTools = () => [
    {
      name: 'echo',
      title: 'Echo',
      description: 'Echo text',
      readOnlyHint: true,
      dangerousHint: false,
      enabled: true,
    },
    {
      name: 'write_note',
      title: 'Write note',
      description: 'Write a note',
      readOnlyHint: undefined,
      dangerousHint: true,
      enabled: true,
    },
  ];

  const catalog = {
    async listServers(workspaceId: string): Promise<McpServerRecord[]> {
      return store.list(workspaceId, { enabledOnly: true });
    },
    async listTools(workspaceId: string, serverId: string): Promise<McpToolSummary[]> {
      return (state.toolsByServer.get(serverId) ?? [])
        .filter((tool) => tool.enabled)
        .map((tool) => ({
          name: tool.name,
          ...(tool.title === undefined ? {} : { title: tool.title }),
          ...(tool.description === undefined ? {} : { description: tool.description }),
          ...(tool.readOnlyHint === undefined ? {} : { readOnlyHint: tool.readOnlyHint }),
          dangerousHint: tool.dangerousHint,
        }));
    },
    async refresh(workspaceId: string, serverId: string): Promise<McpToolSummary[]> {
      const record = await store.describe(workspaceId, serverId);
      if (record === null) throw new McpError('mcp_server_not_found', 'MCP 服务器不存在。', 404);
      if (state.testFailure !== null) throw state.testFailure;
      const existing = state.toolsByServer.get(serverId) ?? [];
      const enabledByName = new Map(existing.map((tool) => [tool.name, tool.enabled] as const));
      const tools = defaultTools().map((tool) => ({
        ...tool,
        enabled: enabledByName.get(tool.name) ?? true,
      }));
      state.toolsByServer.set(serverId, tools);
      return this.listTools(workspaceId, serverId);
    },
    async getToolSchema(
      _workspaceId: string,
      _serverId: string,
      _toolName: string,
    ): Promise<McpToolSchema | null> {
      if (state.toolSchemaError !== null) throw state.toolSchemaError;
      return state.toolSchema;
    },
    async listToolsDetailed(_workspaceId: string, serverId: string) {
      return state.toolsByServer.get(serverId) ?? [];
    },
    async setToolEnabled(
      _workspaceId: string,
      serverId: string,
      toolName: string,
      enabled: boolean,
    ) {
      const tools = state.toolsByServer.get(serverId) ?? [];
      const tool = tools.find((entry) => entry.name === toolName);
      if (tool === undefined) {
        throw new McpError('mcp_tool_not_found', `MCP 工具「${toolName}」不存在。`, 404);
      }
      tool.enabled = enabled;
      return tool;
    },
  };

  const oauthStore: McpOAuthStorePort & { markStatusCalls: Array<[string, McpOAuthStatus]> } = {
    markStatusCalls: [],
    async describe(workspaceId: string, connectionId: string) {
      const connection = state.connections.get(connectionId);
      return connection?.workspaceId === workspaceId ? connection : null;
    },
    async save(connection: McpOAuthConnection) {
      state.connections.set(connection.connectionId, connection);
    },
    async markStatus(workspaceId: string, connectionId: string, status: McpOAuthStatus) {
      oauthStore.markStatusCalls.push([connectionId, status]);
      const connection = state.connections.get(connectionId);
      if (connection?.workspaceId === workspaceId) {
        state.connections.set(connectionId, { ...connection, status });
      }
    },
    async remove(workspaceId: string, connectionId: string) {
      const connection = state.connections.get(connectionId);
      if (connection?.workspaceId === workspaceId) state.connections.delete(connectionId);
    },
  };

  const oauth = {
    async start(input: Record<string, unknown>) {
      state.startCalls.push(input);
      return {
        authorizationUrl: 'http://127.0.0.1:9876/authorize?state=state-1&code_challenge=abc',
        state: 'state-1',
        connectionId: 'conn-1',
      };
    },
    async complete(input: Record<string, unknown>): Promise<McpOAuthConnection> {
      state.completeCalls.push(input);
      if (state.oauthError !== null) throw state.oauthError;
      const connection: McpOAuthConnection = {
        connectionId: 'conn-1',
        workspaceId: 'ws-1',
        serverId: 'oauth-server',
        status: 'authorized',
        updatedAt: new Date().toISOString(),
      };
      state.connections.set(connection.connectionId, connection);
      return connection;
    },
    async resolveAuthorizationHeader(): Promise<string | null> {
      return 'oauth-access-token-value';
    },
    async markNeedsAuth() {},
  };

  const execution: McpExecutionAdapter = {
    capabilities: () => ({ transports: ['stdio', 'streamable_http', 'sse'], isolation: 'in-process-trusted' }),
    async connect() {
      throw new Error('not used in route tests');
    },
    async call(_request: McpInvocationRequest): Promise<McpInvocationResult> {
      return { content: [], isError: false };
    },
    async close(serverId?: string) {
      if (serverId !== undefined) state.closedServers.push(serverId);
    },
  };

  const verifyRequest = vi.fn(async (request: Request) => {
    const auth = request.headers.get('authorization') ?? '';
    if (auth === '') return null;
    if (auth.includes('other-ws')) {
      return { actorId: 'other', workspaceId: 'ws-other', role: 'operator' };
    }
    if (auth.includes('weird-role')) {
      return { actorId: 'operator', workspaceId: 'ws-1', role: 'robot' };
    }
    return { actorId: 'operator', workspaceId: 'ws-1', role: 'operator' };
  });

  const vault = new MemoryVault();
  const deps = {
    config: { workspaceId: 'ws-1', publicBaseUrl: 'http://127.0.0.1:5174', port: 3099 },
    auth: { verifyRequest },
    mcpServerStore: store,
    mcpCatalog: catalog,
    mcpExecution: { ...execution, close: async (serverId?: string) => { if (serverId) state.closedServers.push(serverId); } },
    mcpOAuthStore: oauthStore,
    mcpOAuth: oauth,
    secretVault: vault,
  } as unknown as Dependencies;

  const app = new Hono();
  const api = new Hono();
  registerMcpRoutes(api, deps);
  app.route('/api', api);

  const request = async (
    path: string,
    options: { method?: string; body?: unknown; auth?: string | null } = {},
  ): Promise<Response> => {
    const headers: Record<string, string> = {};
    if (options.auth !== null) headers['authorization'] = options.auth ?? 'Bearer test';
    if (options.body !== undefined) headers['content-type'] = 'application/json';
    return app.request(`http://127.0.0.1${path}`, {
      method: options.method ?? 'GET',
      headers,
      ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
    });
  };

  return { app, deps, state, vault, oauthStore, request };
}

describe('MCP routes — auth, CRUD and version CAS', () => {
  it('guards every management route by workspace and known role', async () => {
    const { request } = createHarness();
    expect((await request('/api/mcp/servers', { auth: null })).status).toBe(401);
    expect((await request('/api/mcp/servers', { auth: 'Bearer other-ws' })).status).toBe(403);
    expect((await request('/api/mcp/servers', { auth: 'Bearer weird-role' })).status).toBe(403);
    expect((await request('/api/mcp/servers')).status).toBe(200);
  });

  it('creates, lists, gets, updates under CAS and reports 409 on stale versions', async () => {
    const { request, state } = createHarness();
    const created = await request('/api/mcp/servers', {
      method: 'POST',
      body: {
        name: '本地 MCP',
        description: '测试服务器',
        config: {
          transport: 'stdio',
          command: 'npx',
          args: ['-y', 'secondloop-mcp'],
          enabled: true,
        },
        credentialRefs: [
          { slot: 'env:API_KEY', kind: 'vault', vaultId: 'mcp.vault-1' },
          { slot: 'env:PLAIN', kind: 'env' },
        ],
      },
    });
    expect(created.status).toBe(201);
    const createdBody = (await created.json()) as {
      server: { id: string; version: number; transport: string; status: string; config: unknown };
    };
    const id = createdBody.server.id;
    expect(createdBody.server).toMatchObject({ version: 1, transport: 'stdio', status: 'ready' });
    // Pointers are safe to echo; only plaintext credential values are forbidden.
    expect(JSON.stringify(createdBody)).toContain('env:API_KEY');
    expect(state.records.get(id)?.name).toBe('本地 MCP');

    const list = await request('/api/mcp/servers');
    expect(list.status).toBe(200);
    const listBody = (await list.json()) as { servers: Array<{ id: string; toolCount: unknown }> };
    expect(listBody.servers).toHaveLength(1);
    expect((await request(`/api/mcp/servers/${id}`)).status).toBe(200);
    expect((await request('/api/mcp/servers/missing')).status).toBe(404);

    const updated = await request(`/api/mcp/servers/${id}`, {
      method: 'PUT',
      body: { name: '本地 MCP v2', expectedVersion: 1 },
    });
    expect(updated.status).toBe(200);
    const updatedBody = (await updated.json()) as { server: { name: string; version: number } };
    expect(updatedBody.server).toMatchObject({ name: '本地 MCP v2', version: 2 });

    const stale = await request(`/api/mcp/servers/${id}`, {
      method: 'PUT',
      body: { name: '过期写入', expectedVersion: 1 },
    });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ code: 'mcp_version_conflict' });
    expect(state.records.get(id)?.name).toBe('本地 MCP v2');
  });
});

describe('MCP routes — reference guard, disable warning and cascade cleanup', () => {
  it('blocks delete with 409 + affectedWorkflows while referenced, and warns on disable', async () => {
    const { request, state } = createHarness();
    const created = await request('/api/mcp/servers', {
      method: 'POST',
      body: {
        name: '被引用的远程 MCP',
        config: { transport: 'streamable_http', url: 'http://127.0.0.1:39999/mcp', enabled: true },
      },
    });
    const id = ((await created.json()) as { server: { id: string } }).server.id;
    state.references.set(id, [
      { graphId: 'g1', graphName: '同步工作流' },
      { graphId: 'g2', graphName: '日报工作流' },
    ]);

    const blocked = await request(`/api/mcp/servers/${id}`, { method: 'DELETE' });
    expect(blocked.status).toBe(409);
    const blockedBody = (await blocked.json()) as {
      code: string;
      error: string;
      affectedWorkflows: McpServerReference[];
    };
    expect(blockedBody.code).toBe('mcp_server_referenced');
    expect(blockedBody.error).toContain('同步工作流');
    expect(blockedBody.affectedWorkflows).toEqual([
      { graphId: 'g1', graphName: '同步工作流' },
      { graphId: 'g2', graphName: '日报工作流' },
    ]);
    expect(state.records.has(id)).toBe(true);

    const disabled = await request(`/api/mcp/servers/${id}`, {
      method: 'PATCH',
      body: { enabled: false },
    });
    expect(disabled.status).toBe(200);
    const disabledBody = (await disabled.json()) as {
      server: { enabled: boolean };
      warning: string;
      affectedWorkflows: McpServerReference[];
    };
    expect(disabledBody.server.enabled).toBe(false);
    expect(disabledBody.warning).toContain('同步工作流');
    expect(disabledBody.affectedWorkflows).toHaveLength(2);
    expect(state.closedServers).toContain(id);

    const invalidPatch = await request(`/api/mcp/servers/${id}`, {
      method: 'PATCH',
      body: { enabled: 'yes' },
    });
    expect(invalidPatch.status).toBe(400);

    state.references.delete(id);
    const deleted = await request(`/api/mcp/servers/${id}`, { method: 'DELETE' });
    expect(deleted.status).toBe(200);
    expect(await deleted.json()).toEqual({ ok: true, deleted: true });
    expect(state.records.has(id)).toBe(false);
  });
});

describe('MCP routes — connectivity test, tool list and per-tool switch', () => {
  it('returns soft failure { ok:false, reason } instead of throwing on a failed probe', async () => {
    const { request, state } = createHarness();
    const created = await request('/api/mcp/servers', {
      method: 'POST',
      body: {
        name: '测通服务器',
        config: { transport: 'streamable_http', url: 'http://127.0.0.1:39999/mcp', enabled: true },
      },
    });
    const id = ((await created.json()) as { server: { id: string } }).server.id;

    const ok = await request(`/api/mcp/servers/${id}/test`, { method: 'POST', body: {} });
    expect(ok.status).toBe(200);
    const okBody = (await ok.json()) as {
      ok: boolean;
      durationMs: number;
      status: string;
      tools: Array<{ name: string; enabled: boolean }>;
    };
    expect(okBody).toMatchObject({ ok: true, status: 'ready' });
    expect(okBody.durationMs).toBeGreaterThanOrEqual(0);
    expect(okBody.tools.map((tool) => tool.name)).toEqual(['echo', 'write_note']);

    const tools = await request(`/api/mcp/servers/${id}/tools`);
    expect(tools.status).toBe(200);
    expect(((await tools.json()) as { tools: unknown[] }).tools).toHaveLength(2);

    const toggled = await request(`/api/mcp/servers/${id}/tools/write_note`, {
      method: 'PATCH',
      body: { enabled: false },
    });
    expect(toggled.status).toBe(200);
    expect(((await toggled.json()) as { tool: { enabled: boolean } }).tool.enabled).toBe(false);
    const afterToggle = await request(`/api/mcp/servers/${id}/tools`);
    const afterToggleBody = (await afterToggle.json()) as { tools: Array<{ name: string; enabled: boolean }> };
    expect(afterToggleBody.tools.find((tool) => tool.name === 'write_note')?.enabled).toBe(false);
    expect((await request(`/api/mcp/servers/${id}/tools/missing`, { method: 'PATCH', body: { enabled: false } })).status).toBe(404);

    state.testFailure = new McpClientError('无法连接到模拟服务器（超时）', 'mcp_timeout', 504);
    const failed = await request(`/api/mcp/servers/${id}/test`, { method: 'POST', body: {} });
    expect(failed.status).toBe(200);
    const failedBody = (await failed.json()) as { ok: boolean; status: string; reason: string; tools: unknown[] };
    expect(failedBody.ok).toBe(false);
    expect(failedBody.status).toBe('error');
    expect(failedBody.reason).toBe('连接超时，请检查网络或服务器状态');
    expect(failedBody.tools.length).toBeGreaterThanOrEqual(1);

    state.testFailure = new McpClientError(
      '无法连接远程 MCP 服务器：connect ECONNREFUSED 127.0.0.1:9',
      'mcp_network_error',
      502,
    );
    const refused = await request(`/api/mcp/servers/${id}/test`, { method: 'POST', body: {} });
    expect(refused.status).toBe(200);
    const refusedBody = (await refused.json()) as { ok: boolean; reason: string };
    expect(refusedBody.ok).toBe(false);
    expect(refusedBody.reason).toBe('连接被拒绝，请检查目标服务是否已启动');
    expect(refusedBody.reason).not.toMatch(/ECONNREFUSED|127\.0\.0\.1/u);
  });

  it('maps a 401 OAuth probe failure to needs-auth and marks the connection', async () => {
    const { request, state, oauthStore } = createHarness();
    const created = await request('/api/mcp/servers', {
      method: 'POST',
      body: {
        name: 'OAuth MCP',
        config: {
          transport: 'streamable_http',
          url: 'http://127.0.0.1:39999/mcp',
          oauthConnectionId: 'conn-1',
          enabled: true,
        },
      },
    });
    const id = ((await created.json()) as { server: { id: string } }).server.id;
    state.connections.set('conn-1', {
      connectionId: 'conn-1',
      workspaceId: 'ws-1',
      serverId: id,
      status: 'authorized',
    });
    state.testFailure = new McpClientError('鉴权失败', 'mcp_auth_failed', 401);
    const response = await request(`/api/mcp/servers/${id}/test`, { method: 'POST', body: {} });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: false, status: 'needs-auth' });
    expect(oauthStore.markStatusCalls).toContainEqual(['conn-1', 'needs-auth']);
  });
});

describe('MCP routes — JSON import and OAuth web callback', () => {
  it('parses/imports JSON through the vault without echoing secrets', async () => {
    const { request, state, vault } = createHarness();
    const envSecret = `env-${randomUUID()}`;
    const headerSecret = `header-${randomUUID()}`;
    const json = {
      mcpServers: {
        'local-import': {
          command: 'npx',
          args: ['-y', 'imported-mcp'],
          env: { TOKEN: envSecret },
        },
        'remote-import': {
          url: 'http://127.0.0.1:39998/mcp',
          headers: { Authorization: `Bearer ${headerSecret}` },
        },
      },
    };

    const parsed = await request('/api/mcp/import/parse', {
      method: 'POST',
      body: { json },
    });
    expect(parsed.status).toBe(200);
    const previewText = await parsed.text();
    expect(previewText).not.toContain(envSecret);
    expect(previewText).not.toContain(headerSecret);
    const preview = JSON.parse(previewText) as { total: number; conflicts: number; servers: unknown[] };
    expect(preview).toMatchObject({ total: 2, conflicts: 0 });
    expect(preview.servers).toHaveLength(2);

    const applied = await request('/api/mcp/import/apply', {
      method: 'POST',
      body: { json, conflictResolution: 'skip' },
    });
    expect(applied.status).toBe(200);
    const appliedText = await applied.text();
    expect(appliedText).not.toContain(envSecret);
    expect(appliedText).not.toContain(headerSecret);
    const appliedBody = JSON.parse(appliedText) as {
      ok: boolean;
      imported: Array<{ name: string; action: string; serverId: string }>;
      skipped: unknown[];
    };
    expect(appliedBody.ok).toBe(true);
    expect(appliedBody.imported.map((entry) => entry.name).sort()).toEqual([
      'local-import',
      'remote-import',
    ]);
    const storedText = JSON.stringify([...state.records.values()]);
    expect(storedText).not.toContain(envSecret);
    expect(storedText).not.toContain(headerSecret);
    expect([...vault.values.values()].sort()).toEqual([envSecret, `Bearer ${headerSecret}`].sort());

    const conflicts = await request('/api/mcp/import/parse', { method: 'POST', body: { json } });
    expect(await conflicts.json()).toMatchObject({ total: 2, conflicts: 2 });
  });

  it('starts OAuth sign-in and closes the loop on the public callback with HTML only', async () => {
    const { request, state } = createHarness();
    const created = await request('/api/mcp/servers', {
      method: 'POST',
      body: {
        name: 'OAuth 回调服务器',
        config: {
          transport: 'streamable_http',
          url: 'http://127.0.0.1:39997/mcp',
          enabled: true,
        },
      },
    });
    const id = ((await created.json()) as { server: { id: string } }).server.id;

    const started = await request(`/api/mcp/servers/${id}/oauth/start`, {
      method: 'POST',
      body: {},
    });
    expect(started.status).toBe(200);
    const startedBody = (await started.json()) as {
      authorizationUrl: string;
      state: string;
      redirectUri: string;
    };
    expect(startedBody.authorizationUrl).toContain('/authorize');
    expect(startedBody.redirectUri).toBe('http://127.0.0.1:5174/api/mcp/oauth/callback');
    expect(state.startCalls).toHaveLength(1);

    // The callback must be reachable without the operator bearer token (provider redirect).
    const callback = await request('/api/mcp/oauth/callback?code=abc&state=state-1', { auth: null });
    expect(callback.status).toBe(200);
    expect(callback.headers.get('content-type')).toContain('text/html');
    expect(callback.headers.get('cache-control')).toBe('no-store');
    const html = await callback.text();
    expect(html).toContain('授权完成');
    expect(html).not.toContain('oauth-access-token-value');
    // Issue #89 security review: postMessage targets our own origin, never a wildcard.
    expect(html).not.toContain(",'*'");
    expect(html).toContain('postMessage({"type":"mcp-oauth-result","ok":true},"http://127.0.0.1:5174")');
    expect(state.completeCalls[0]).toEqual({ code: 'abc', state: 'state-1' });

    const denied = await request(
      '/api/mcp/oauth/callback?error=access_denied&error_description=user+cancelled',
      { auth: null },
    );
    expect(denied.status).toBe(400);
    expect(await denied.text()).toContain('授权失败');

    const missing = await request('/api/mcp/oauth/callback', { auth: null });
    expect(missing.status).toBe(400);

  });

  it('renders a Chinese error page when OAuth completion fails', async () => {
    const { request, state } = createHarness();
    const created = await request('/api/mcp/servers', {
      method: 'POST',
      body: {
        name: 'OAuth 失败服务器',
        config: {
          transport: 'streamable_http',
          url: 'http://127.0.0.1:39996/mcp',
          enabled: true,
        },
      },
    });
    expect(created.status).toBe(201);
    state.oauthError = new McpOAuthError(
      'OAuth 授权状态无效或已过期，请重新发起授权。',
      'mcp_oauth_state_invalid',
      400,
    );
    const response = await request('/api/mcp/oauth/callback?code=bad&state=bad-state', { auth: null });
    expect(response.status).toBe(400);
    const html = await response.text();
    expect(html).toContain('授权失败');
    expect(html).toContain('重新发起授权');
  });
});

describe('MCP routes — tool schema projection (Issue #89)', () => {
  it('returns the selected tool schema behind the workspace auth guard', async () => {
    const { request, state } = createHarness();
    const schema: McpToolSchema = {
      name: 'query_database',
      inputSchema: {
        type: 'object',
        properties: { database_id: { type: 'string' } },
        required: ['database_id'],
      },
    };
    state.toolSchema = schema;
    const ok = await request('/api/mcp/servers/srv-notion/tools/query_database/schema');
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ schema });
    expect((await request('/api/mcp/servers/srv-notion/tools/query_database/schema', { auth: null })).status).toBe(401);
    expect((await request('/api/mcp/servers/srv-notion/tools/query_database/schema', { auth: 'Bearer other-ws' })).status).toBe(403);
    state.toolSchemaError = new Error('boom');
    const failed = await request('/api/mcp/servers/srv-notion/tools/query_database/schema');
    expect(failed.status).toBe(500);
    expect(await failed.json()).toEqual({ error: 'mcp_schema_failed', message: 'boom' });
  });
});
