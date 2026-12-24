import { Buffer } from 'node:buffer';
import { describe, expect, it, vi } from 'vitest';
import type {
  McpCatalogPort,
  McpExecutionAdapter,
  McpGatewayScope,
  McpGatewayTokenClaims,
  McpInvocationRequest,
  McpInvocationResult,
  McpRuntimeCapabilities,
  McpServerRecord,
  McpToolSchema,
  McpToolSummary,
} from '@secondloop/core';
import {
  MCP_GATEWAY_PROTOCOL_VERSION,
  MCP_GATEWAY_TOKEN_PURPOSE,
  clearRunSecrets,
  createSelfhostMcpGateway,
  createSelfhostMcpGatewayPort,
  deriveSecret,
  hmacSha256Base64Url,
  registerRunSecret,
  type McpToolEvent,
  type SelfhostMcpGateway,
} from '../src/index.js';

const SECRET = 'mcp-gateway-test-root-secret';

interface FakeTool {
  summary: McpToolSummary;
  schema: McpToolSchema;
  enabled: boolean;
}

interface FakeServer {
  record: McpServerRecord;
  tools: FakeTool[];
}

function serverRecord(overrides: Partial<McpServerRecord> & { id: string; name: string }): McpServerRecord {
  return {
    workspaceId: 'ws-1',
    scope: 'workspace',
    description: `${overrides.name} 描述`,
    enabled: true,
    version: 1,
    credentialRefs: [],
    config: {
      transport: 'streamable_http',
      url: `https://${overrides.id}.example.com/mcp`,
      enabled: true,
    },
    ...overrides,
  };
}

function tool(
  name: string,
  inputSchema: Record<string, unknown>,
  options: { enabled?: boolean; readOnlyHint?: boolean; description?: string } = {},
): FakeTool {
  return {
    summary: {
      name,
      title: name,
      description: options.description ?? `${name} tool`,
      ...(options.readOnlyHint === undefined ? {} : { readOnlyHint: options.readOnlyHint }),
      dangerousHint: options.readOnlyHint !== true,
    },
    schema: {
      name,
      inputSchema,
      ...(options.readOnlyHint === undefined
        ? {}
        : { annotations: { readOnlyHint: options.readOnlyHint } }),
    },
    enabled: options.enabled !== false,
  };
}

function createFakeCatalog(servers: FakeServer[]): {
  catalog: McpCatalogPort;
  servers: FakeServer[];
} {
  const catalog: McpCatalogPort = {
    async listServers(workspaceId: string): Promise<McpServerRecord[]> {
      return servers
        .filter((server) => server.record.workspaceId === workspaceId && server.record.enabled)
        .map((server) => server.record);
    },
    async listTools(workspaceId: string, serverId: string): Promise<McpToolSummary[]> {
      const server = servers.find(
        (entry) =>
          entry.record.workspaceId === workspaceId &&
          entry.record.id === serverId &&
          entry.record.enabled,
      );
      if (server === undefined) return [];
      return server.tools.filter((entry) => entry.enabled).map((entry) => entry.summary);
    },
    async refresh(workspaceId: string, serverId: string): Promise<McpToolSummary[]> {
      return catalog.listTools(workspaceId, serverId);
    },
    async getToolSchema(
      workspaceId: string,
      serverId: string,
      toolName: string,
    ): Promise<McpToolSchema | null> {
      const server = servers.find(
        (entry) => entry.record.workspaceId === workspaceId && entry.record.id === serverId,
      );
      return server?.tools.find((entry) => entry.summary.name === toolName)?.schema ?? null;
    },
  };
  return { catalog, servers };
}

function createFakeExecution(
  handler: (request: McpInvocationRequest) => Promise<McpInvocationResult> | McpInvocationResult,
): {
  execution: McpExecutionAdapter;
  calls: Array<{ request: McpInvocationRequest; signal?: AbortSignal }>;
} {
  const calls: Array<{ request: McpInvocationRequest; signal?: AbortSignal }> = [];
  const capabilities: McpRuntimeCapabilities = {
    transports: ['stdio', 'streamable_http', 'sse'],
    isolation: 'in-process-trusted',
  };
  const execution = {
    capabilities: () => capabilities,
    connect: async (): Promise<never> => {
      throw new Error('connect must not be used by the gateway port');
    },
    call: async (
      request: McpInvocationRequest,
      options?: { signal?: AbortSignal },
    ): Promise<McpInvocationResult> => {
      calls.push({ request, ...(options?.signal === undefined ? {} : { signal: options.signal }) });
      return handler(request);
    },
    close: async (): Promise<void> => undefined,
  } satisfies McpExecutionAdapter;
  return { execution, calls };
}

const READ_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    repo: { type: 'string', description: '仓库名' },
    number: { type: 'integer', minimum: 1 },
    labels: { type: 'array', items: { type: 'string' }, maxItems: 2 },
  },
  required: ['repo', 'number'],
  additionalProperties: false,
};

const WRITE_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    repo: { type: 'string' },
    title: { type: 'string' },
  },
  required: ['repo', 'title'],
  additionalProperties: false,
};

function defaultServers(): FakeServer[] {
  return [
    {
      record: serverRecord({ id: 'srv-a', name: 'GitHub 工具' }),
      tools: [
        tool('read_issue', READ_SCHEMA, { readOnlyHint: true }),
        tool('write_issue', WRITE_SCHEMA),
        // Advertised and enabled by the settings centre, but a forbidden administration tool.
        tool('list_environment_variables', { type: 'object', properties: {} }, { readOnlyHint: true }),
      ],
    },
    {
      record: serverRecord({ id: 'srv-b', name: 'Notion 工具' }),
      tools: [tool('search_pages', { type: 'object', properties: { query: { type: 'string' } } })],
    },
    {
      record: serverRecord({ id: 'srv-off', name: '停用服务器', enabled: false }),
      tools: [tool('ping', { type: 'object', properties: {} })],
    },
  ];
}

function claims(overrides: Partial<McpGatewayTokenClaims> = {}): McpGatewayTokenClaims {
  return {
    version: 1,
    actorId: 'actor-1',
    workspaceId: 'ws-1',
    runId: 'run-1',
    nodeId: 'node-1',
    attempt: 1,
    servers: [{ serverId: 'srv-a' }],
    expiresAtSec: Math.floor(Date.now() / 1000) + 600,
    ...overrides,
  };
}

interface Harness {
  gateway: SelfhostMcpGateway;
  port: ReturnType<typeof createSelfhostMcpGatewayPort>;
  servers: FakeServer[];
  calls: Array<{ request: McpInvocationRequest; signal?: AbortSignal }>;
  events: McpToolEvent[];
}

function buildHarness(
  options: {
    servers?: FakeServer[];
    handler?: (request: McpInvocationRequest) => Promise<McpInvocationResult> | McpInvocationResult;
    saveOutput?: (data: string | Uint8Array, extension: string) => Promise<string>;
    isJobActive?: (job: { runId: string; nodeId: string; attempt: number; itemKey?: string }) => Promise<boolean>;
    now?: () => number;
  } = {},
): Harness {
  const servers = options.servers ?? defaultServers();
  const { catalog } = createFakeCatalog(servers);
  const { execution, calls } = createFakeExecution(
    options.handler ?? (() => ({ content: [{ type: 'text', text: 'ok' }], isError: false })),
  );
  const port = createSelfhostMcpGatewayPort({ catalog, execution });
  const events: McpToolEvent[] = [];
  const gateway = createSelfhostMcpGateway({
    signingSecret: SECRET,
    port,
    onToolEvent: (event) => {
      events.push(event);
    },
    ...(options.saveOutput === undefined ? {} : { saveOutput: options.saveOutput }),
    ...(options.isJobActive === undefined ? {} : { isJobActive: options.isJobActive }),
    ...(options.now === undefined ? {} : { now: options.now }),
  });
  return { gateway, port, servers, calls, events };
}

async function rpc(
  gateway: SelfhostMcpGateway,
  token: string,
  body: unknown,
  init: { signal?: AbortSignal } = {},
): Promise<{ status: number; body: unknown }> {
  const response = await gateway.handleHttpRequest(
    new Request('http://gateway.local/api/mcp/gateway', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
      ...(init.signal === undefined ? {} : { signal: init.signal }),
    }),
  );
  const text = await response.text();
  return { status: response.status, body: text === '' ? null : JSON.parse(text) };
}

interface ToolCallEnvelope {
  content: Array<{ type: string; text?: string }>;
  isError: boolean;
  structuredContent?: Record<string, unknown>;
}

async function callMeta(
  gateway: SelfhostMcpGateway,
  token: string,
  name: string,
  args: Record<string, unknown> = {},
): Promise<ToolCallEnvelope> {
  const { status, body } = await rpc(gateway, token, {
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name, arguments: args },
  });
  expect(status).toBe(200);
  const parsed = body as { result?: ToolCallEnvelope };
  if (parsed.result === undefined) throw new Error(`unexpected rpc body: ${JSON.stringify(body)}`);
  return parsed.result;
}

function resultText(envelope: ToolCallEnvelope): string {
  return envelope.content
    .map((block) => (typeof block.text === 'string' ? block.text : ''))
    .join('\n');
}

async function metaText(
  gateway: SelfhostMcpGateway,
  token: string,
  name: string,
  args: Record<string, unknown> = {},
): Promise<{ text: string; isError: boolean }> {
  const result = await callMeta(gateway, token, name, args);
  return { text: resultText(result), isError: result.isError };
}

describe('selfhost MCP gateway — token & Streamable HTTP transport', () => {
  it('answers initialize with the browser protocol version and constant instructions', async () => {
    const { gateway } = buildHarness();
    const { token } = gateway.issueToken(claims());
    const { status, body } = await rpc(gateway, token, {
      jsonrpc: '2.0',
      id: 7,
      method: 'initialize',
    });
    expect(status).toBe(200);
    const result = (body as { result: Record<string, unknown> }).result;
    expect(result['protocolVersion']).toBe(MCP_GATEWAY_PROTOCOL_VERSION);
    expect(result['protocolVersion']).toBe('2025-11-25');
    expect((result['serverInfo'] as { name: string }).name).toContain('mcp-gateway');
    expect(typeof result['instructions']).toBe('string');
    expect(result['instructions']).toContain('call_mcp_tool');
  });

  it('always exposes exactly the constant four meta-tools, even with an empty mount allowlist', async () => {
    const { gateway } = buildHarness();
    let firstSchemas: string[] | undefined;
    for (const serverClaims of [[{ serverId: 'srv-a' }], []] as Array<McpGatewayTokenClaims['servers']>) {
      const { token } = gateway.issueToken(claims({ servers: serverClaims }));
      const { status, body } = await rpc(gateway, token, {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/list',
      });
      expect(status).toBe(200);
      const tools = (body as { result: { tools: Array<{ name: string; inputSchema: unknown }> } }).result.tools;
      expect(tools.map((entry) => entry.name)).toEqual([
        'list_mcp_servers',
        'search_mcp_tools',
        'get_mcp_tool_schema',
        'call_mcp_tool',
      ]);
      // Schemas are fixed constants, independent of which servers are mounted.
      const schemas = tools.map((entry) => JSON.stringify(entry.inputSchema));
      if (firstSchemas === undefined) firstSchemas = schemas;
      else expect(schemas).toEqual(firstSchemas);
    }
  });

  it('signs with the independent mcp-gateway purpose subkey and rejects tampered / cross-purpose tokens', async () => {
    const { gateway } = buildHarness();
    const { token, expiresAt } = gateway.issueToken(claims());
    expect(expiresAt).toMatch(/^\d{4}-\d{2}-\d{2}T/u);
    const [prefix, encoded, signature] = token.split('.');
    expect(prefix).toBe('slpx');
    expect(encoded).toBeDefined();
    expect(signature).toBe(
      hmacSha256Base64Url(deriveSecret(SECRET, MCP_GATEWAY_TOKEN_PURPOSE), encoded as string),
    );
    expect(signature).not.toBe(
      hmacSha256Base64Url(deriveSecret(SECRET, 'browser-mcp'), encoded as string),
    );
    expect(signature).not.toBe(
      hmacSha256Base64Url(deriveSecret(SECRET, 'sandbox-proxy-token'), encoded as string),
    );

    // The correctly signed token works.
    expect((await rpc(gateway, token, { jsonrpc: '2.0', id: 1, method: 'ping' })).status).toBe(200);

    // Any other purpose subkey is rejected even though the root secret and claims are identical.
    for (const purpose of ['browser-mcp', 'sandbox-proxy-token']) {
      const foreign = `${prefix}.${encoded}.${hmacSha256Base64Url(
        deriveSecret(SECRET, purpose),
        encoded as string,
      )}`;
      expect((await rpc(gateway, foreign, { jsonrpc: '2.0', id: 1, method: 'ping' })).status).toBe(401);
    }
    // Tampered signature / payload and garbage tokens.
    const tampered = `${prefix}.${encoded}.${(signature as string).slice(0, -2)}xx`;
    expect((await rpc(gateway, tampered, { jsonrpc: '2.0', id: 1, method: 'ping' })).status).toBe(401);
    expect((await rpc(gateway, 'not-a-token', { jsonrpc: '2.0', id: 1, method: 'ping' })).status).toBe(401);
    const anonymous = await gateway.handleHttpRequest(
      new Request('http://gateway.local/api/mcp/gateway', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
      }),
    );
    expect(anonymous.status).toBe(401);
  });

  it('honours expiry and the active-job override (same contract as the browser gateway)', async () => {
    const expiredAt = Math.floor(Date.now() / 1000) - 60;
    const futureAt = Math.floor(Date.now() / 1000) + 600;

    const withoutAuthority = buildHarness();
    const expiredToken = withoutAuthority.gateway.issueToken(
      claims({ expiresAtSec: expiredAt }),
    ).token;
    expect(
      (await rpc(withoutAuthority.gateway, expiredToken, { jsonrpc: '2.0', id: 1, method: 'ping' }))
        .status,
    ).toBe(401);

    let active = true;
    const withAuthority = buildHarness({
      isJobActive: async () => active,
    });
    const tokenForActive = withAuthority.gateway.issueToken(
      claims({ expiresAtSec: expiredAt }),
    ).token;
    // Expired but the job is still active → the token stays usable.
    expect(
      (await rpc(withAuthority.gateway, tokenForActive, { jsonrpc: '2.0', id: 1, method: 'ping' }))
        .status,
    ).toBe(200);
    // An inactive/finished job loses even an unexpired token immediately.
    const tokenForInactive = withAuthority.gateway.issueToken(
      claims({ expiresAtSec: futureAt }),
    ).token;
    active = false;
    expect(
      (await rpc(withAuthority.gateway, tokenForInactive, { jsonrpc: '2.0', id: 1, method: 'ping' }))
        .status,
    ).toBe(401);
  });

  it('handles GET/DELETE/notifications/bad JSON like the browser gateway', async () => {
    const { gateway } = buildHarness();
    const { token } = gateway.issueToken(claims());
    const get = await gateway.handleHttpRequest(
      new Request('http://gateway.local/api/mcp/gateway', { method: 'GET' }),
    );
    expect(get.status).toBe(405);

    const anonymousDelete = await gateway.handleHttpRequest(
      new Request('http://gateway.local/api/mcp/gateway', { method: 'DELETE' }),
    );
    expect(anonymousDelete.status).toBe(401);
    const deleteResponse = await gateway.handleHttpRequest(
      new Request('http://gateway.local/api/mcp/gateway', {
        method: 'DELETE',
        headers: { authorization: `Bearer ${token}` },
      }),
    );
    expect(deleteResponse.status).toBe(204);

    const notification = await rpc(gateway, token, {
      jsonrpc: '2.0',
      method: 'notifications/initialized',
    });
    expect(notification.status).toBe(202);
    expect(notification.body).toBeNull();

    const badJson = await gateway.handleHttpRequest(
      new Request('http://gateway.local/api/mcp/gateway', {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: '{not json',
      }),
    );
    expect(badJson.status).toBe(400);
  });
});

describe('selfhost MCP gateway — meta tools over the port', () => {
  it('list_mcp_servers returns only mounts inside the claims allowlist', async () => {
    const { gateway } = buildHarness();
    const { token } = gateway.issueToken(
      claims({
        servers: [{ serverId: 'srv-a', allowedTools: ['read_issue'] }, { serverId: 'srv-off' }],
      }),
    );
    const { text, isError } = await metaText(gateway, token, 'list_mcp_servers');
    expect(isError).toBe(false);
    const payload = JSON.parse(text) as {
      servers: Array<{ serverId: string; name: string; transport: string; allowedTools?: string[] }>;
    };
    // srv-off is disabled in the catalogue, srv-b is outside the claims allowlist.
    expect(payload.servers.map((entry) => entry.serverId)).toEqual(['srv-a']);
    expect(payload.servers[0]).toMatchObject({
      serverId: 'srv-a',
      name: 'GitHub 工具',
      transport: 'streamable_http',
      allowedTools: ['read_issue'],
    });
  });

  it('search_mcp_tools filters by query / readOnlyOnly and never reveals disabled or out-of-scope tools', async () => {
    const servers = defaultServers();
    servers[0]!.tools.push(tool('write_hidden', WRITE_SCHEMA, { enabled: false }));
    const { gateway } = buildHarness({ servers });
    const { token } = gateway.issueToken(
      claims({ servers: [{ serverId: 'srv-a' }] }),
    );

    const all = await metaText(gateway, token, 'search_mcp_tools', { query: '' });
    expect(all.isError).toBe(false);
    const allTools = (JSON.parse(all.text) as { tools: Array<{ name: string; serverId?: string }> })
      .tools;
    // search_pages lives on srv-b (out of scope), write_hidden is disabled, and the forbidden
    // administration tool is never listed.
    expect(allTools.map((entry) => entry.name)).toEqual(['read_issue', 'write_issue']);
    expect(allTools.every((entry) => entry.serverId === 'srv-a')).toBe(true);

    const filtered = await metaText(gateway, token, 'search_mcp_tools', { query: 'write' });
    expect(
      (JSON.parse(filtered.text) as { tools: Array<{ name: string }> }).tools.map((entry) => entry.name),
    ).toEqual(['write_issue']);

    const readOnly = await metaText(gateway, token, 'search_mcp_tools', { readOnlyOnly: true });
    expect(
      (JSON.parse(readOnly.text) as { tools: Array<{ name: string }> }).tools.map((entry) => entry.name),
    ).toEqual(['read_issue']);
  });

  it('get_mcp_tool_schema returns the schema only inside the allowed scope', async () => {
    const { gateway } = buildHarness();
    const { token } = gateway.issueToken(claims({ servers: [{ serverId: 'srv-a' }] }));

    const found = await metaText(gateway, token, 'get_mcp_tool_schema', {
      serverId: 'srv-a',
      toolName: 'read_issue',
    });
    expect(found.isError).toBe(false);
    const payload = JSON.parse(found.text) as {
      serverId: string;
      toolName: string;
      inputSchema: Record<string, unknown>;
    };
    expect(payload.serverId).toBe('srv-a');
    expect(payload.toolName).toBe('read_issue');
    expect(payload.inputSchema).toMatchObject({ required: ['repo', 'number'] });

    const outOfScope = await metaText(gateway, token, 'get_mcp_tool_schema', {
      serverId: 'srv-b',
      toolName: 'search_pages',
    });
    expect(outOfScope.isError).toBe(true);
    expect(outOfScope.text).toContain('不在本次允许的挂载范围');
    expect(outOfScope.text).toMatch(/[\u4e00-\u9fff]/u);

    const forbidden = await metaText(gateway, token, 'get_mcp_tool_schema', {
      serverId: 'srv-a',
      toolName: 'list_environment_variables',
    });
    expect(forbidden.isError).toBe(true);
    expect(forbidden.text).toContain('禁止在技能中调用');

    const missing = await metaText(gateway, token, 'get_mcp_tool_schema', {
      serverId: 'srv-a',
      toolName: 'nope',
    });
    expect(missing.isError).toBe(true);
    expect(missing.text).toContain('未在设置中心启用');
  });
});

describe('selfhost MCP gateway — fail-closed three layers on call_mcp_tool', () => {
  const validReadArgs = { repo: 'secondloop', number: 93 };

  it('rejects a server outside the token mount allowlist', async () => {
    const { gateway, calls, events } = buildHarness();
    const { token } = gateway.issueToken(claims({ servers: [{ serverId: 'srv-a' }] }));
    const result = await callMeta(gateway, token, 'call_mcp_tool', {
      serverId: 'srv-b',
      toolName: 'search_pages',
      arguments: { query: 'x' },
    });
    expect(result.isError).toBe(true);
    expect(resultText(result)).toContain('不在本次允许的挂载范围');
    expect(calls).toEqual([]);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ toolName: 'search_pages', isError: true });
  });

  it('rejects a disabled server through the catalogue', async () => {
    const { gateway, calls, events } = buildHarness();
    const { token } = gateway.issueToken(
      claims({ servers: [{ serverId: 'srv-a' }, { serverId: 'srv-off' }] }),
    );
    const result = await callMeta(gateway, token, 'call_mcp_tool', {
      serverId: 'srv-off',
      toolName: 'ping',
      arguments: {},
    });
    expect(result.isError).toBe(true);
    expect(resultText(result)).toContain('已停用');
    expect(calls).toEqual([]);
    expect(events[0]?.isError).toBe(true);
  });

  it('rejects a tool disabled in the settings centre (per-tool enabled=false)', async () => {
    const servers = defaultServers();
    servers[0]!.tools.find((entry) => entry.summary.name === 'write_issue')!.enabled = false;
    const { gateway, calls } = buildHarness({ servers });
    const { token } = gateway.issueToken(claims());
    const result = await callMeta(gateway, token, 'call_mcp_tool', {
      serverId: 'srv-a',
      toolName: 'write_issue',
      arguments: { repo: 'secondloop', title: 'x' },
    });
    expect(result.isError).toBe(true);
    expect(resultText(result)).toContain('未在设置中心启用');
    expect(calls).toEqual([]);
  });

  it('narrows to the per-mount allowedTools list', async () => {
    const { gateway, calls } = buildHarness();
    const { token } = gateway.issueToken(
      claims({ servers: [{ serverId: 'srv-a', allowedTools: ['read_issue'] }] }),
    );
    const denied = await callMeta(gateway, token, 'call_mcp_tool', {
      serverId: 'srv-a',
      toolName: 'write_issue',
      arguments: { repo: 'secondloop', title: 'x' },
    });
    expect(denied.isError).toBe(true);
    expect(resultText(denied)).toContain('不在服务器「srv-a」允许的工具范围内');
    expect(calls).toEqual([]);

    const allowed = await callMeta(gateway, token, 'call_mcp_tool', {
      serverId: 'srv-a',
      toolName: 'read_issue',
      arguments: validReadArgs,
    });
    expect(allowed.isError).toBe(false);
    expect(calls).toHaveLength(1);

    // An explicit empty allowedTools list allows nothing.
    const empty = gateway.issueToken(
      claims({ servers: [{ serverId: 'srv-a', allowedTools: [] }] }),
    ).token;
    const none = await callMeta(gateway, empty, 'call_mcp_tool', {
      serverId: 'srv-a',
      toolName: 'read_issue',
      arguments: validReadArgs,
    });
    expect(none.isError).toBe(true);
  });

  it('always refuses the forbidden administration tool names', async () => {
    const { gateway, calls } = buildHarness();
    const { token } = gateway.issueToken(claims());
    const result = await callMeta(gateway, token, 'call_mcp_tool', {
      serverId: 'srv-a',
      toolName: 'list_environment_variables',
      arguments: {},
    });
    expect(result.isError).toBe(true);
    expect(resultText(result)).toContain('禁止在技能中调用');
    expect(calls).toEqual([]);
  });

  it('enforces the same rules on the port when called with a scope, and still rejects forbidden names without one', async () => {
    const { port, calls } = buildHarness();
    const scope: McpGatewayScope = {
      workspaceId: 'ws-1',
      servers: [{ serverId: 'srv-a', allowedTools: ['read_issue'] }],
    };
    const baseRequest: McpInvocationRequest = {
      serverId: 'srv-a',
      toolName: 'write_issue',
      arguments: { repo: 'secondloop', title: 'x' },
      workspaceId: 'ws-1',
    };
    await expect(port.invoke(baseRequest, { scope })).rejects.toMatchObject({
      code: 'mcp_gateway_scope_denied',
      statusCode: 403,
    });
    await expect(
      port.invoke({ ...baseRequest, serverId: 'srv-b', toolName: 'search_pages' }, { scope }),
    ).rejects.toMatchObject({ code: 'mcp_gateway_scope_denied', statusCode: 403 });
    expect(calls).toEqual([]);

    // No scope → no range adjudication (used by trusted control-plane callers).
    const result = await port.invoke(baseRequest);
    expect(result.isError).toBe(false);
    expect(calls).toHaveLength(1);
    // Server enabled / tool enabled checks still apply without a scope.
    await expect(
      port.invoke({ ...baseRequest, serverId: 'srv-off', toolName: 'ping', arguments: {} }),
    ).rejects.toMatchObject({ code: 'mcp_server_disabled' });
    // Forbidden administration tool names stay denied even when no scope is passed.
    await expect(
      port.invoke({
        serverId: 'srv-a',
        toolName: 'list_environment_variables',
        arguments: {},
        workspaceId: 'ws-1',
      }),
    ).rejects.toMatchObject({ code: 'mcp_gateway_scope_denied', statusCode: 403 });
    // `mcp__<serverId>` is not a whole-server wildcard for allowedTools.
    const wildcardScope: McpGatewayScope = {
      workspaceId: 'ws-1',
      servers: [{ serverId: 'srv-a', allowedTools: ['mcp__srv-a'] }],
    };
    await expect(
      port.invoke(baseRequest, { scope: wildcardScope }),
    ).rejects.toMatchObject({ code: 'mcp_gateway_scope_denied', statusCode: 403 });
    expect(calls).toHaveLength(1);
  });

  it('passes the abort signal through to the execution adapter', async () => {
    const { port, calls } = buildHarness();
    const controller = new AbortController();
    await port.invoke(
      {
        serverId: 'srv-a',
        toolName: 'read_issue',
        arguments: validReadArgs,
        workspaceId: 'ws-1',
      },
      { signal: controller.signal },
    );
    expect(calls[0]?.signal).toBe(controller.signal);
  });
});

describe('selfhost MCP gateway — JSON Schema validation of call_mcp_tool arguments', () => {
  it('rejects missing required fields, wrong types and unknown properties in Chinese', async () => {
    const { gateway, calls, events } = buildHarness();
    const { token } = gateway.issueToken(claims());

    const missing = await callMeta(gateway, token, 'call_mcp_tool', {
      serverId: 'srv-a',
      toolName: 'read_issue',
      arguments: {},
    });
    expect(missing.isError).toBe(true);
    const missingText = resultText(missing);
    expect(missingText).toContain('缺少必填字段「arguments.repo」');
    expect(missingText).toContain('缺少必填字段「arguments.number」');
    expect(missingText).toMatch(/[\u4e00-\u9fff]/u);

    const wrongTypes = await callMeta(gateway, token, 'call_mcp_tool', {
      serverId: 'srv-a',
      toolName: 'read_issue',
      arguments: { repo: 123, number: 'ninety-three', labels: ['a', 'b', 'c'] },
    });
    expect(wrongTypes.isError).toBe(true);
    const typeText = resultText(wrongTypes);
    expect(typeText).toContain('字段「arguments.repo」类型不正确：期望 string，实际 integer');
    expect(typeText).toContain('字段「arguments.number」类型不正确：期望 integer，实际 string');
    expect(typeText).toContain('字段「arguments.labels」最多允许 2 项');

    const extraProp = await callMeta(gateway, token, 'call_mcp_tool', {
      serverId: 'srv-a',
      toolName: 'read_issue',
      arguments: { repo: 'secondloop', number: 93, unexpected: true },
    });
    expect(extraProp.isError).toBe(true);
    expect(resultText(extraProp)).toContain('字段「arguments.unexpected」不在允许的属性中');

    // None of the invalid calls reached the runtime.
    expect(calls).toEqual([]);
    expect(events).toHaveLength(3);
    expect(events.every((event) => event.isError)).toBe(true);
  });

  it('rejects a non-object arguments field and succeeds on schema-valid arguments', async () => {
    const { gateway, calls } = buildHarness();
    const { token } = gateway.issueToken(claims());

    const badArgs = await callMeta(gateway, token, 'call_mcp_tool', {
      serverId: 'srv-a',
      toolName: 'read_issue',
      arguments: ['not', 'an', 'object'],
    });
    expect(badArgs.isError).toBe(true);
    expect(resultText(badArgs)).toContain('参数「arguments」必须是 JSON 对象');

    const ok = await callMeta(gateway, token, 'call_mcp_tool', {
      serverId: 'srv-a',
      toolName: 'read_issue',
      arguments: { repo: 'secondloop', number: 93, labels: ['mcp'] },
    });
    expect(ok.isError).toBe(false);
    expect(resultText(ok)).toBe('ok');
    expect(calls).toHaveLength(1);
    expect(calls[0]?.request.arguments).toEqual({
      repo: 'secondloop',
      number: 93,
      labels: ['mcp'],
    });
  });

  it('evaluates both anyOf and oneOf when a schema declares both', async () => {
    const schema = {
      type: 'object',
      properties: {
        v: {
          anyOf: [{ type: 'string' }, { type: 'number' }],
          oneOf: [{ type: 'number', minimum: 10 }, { type: 'string', minLength: 2 }],
        },
      },
      required: ['v'],
    };
    const servers: FakeServer[] = [
      {
        record: serverRecord({ id: 'srv-a', name: '组合校验' }),
        tools: [tool('check', schema)],
      },
    ];
    const { gateway, calls } = buildHarness({ servers });
    const { token } = gateway.issueToken(claims());
    const bad = await callMeta(gateway, token, 'call_mcp_tool', {
      serverId: 'srv-a',
      toolName: 'check',
      arguments: { v: 'a' },
    });
    expect(bad.isError).toBe(true);
    expect(resultText(bad)).toContain('oneOf');
    expect(calls).toEqual([]);
    const good = await callMeta(gateway, token, 'call_mcp_tool', {
      serverId: 'srv-a',
      toolName: 'check',
      arguments: { v: 'ab' },
    });
    expect(good.isError).toBe(false);
    expect(calls).toHaveLength(1);
  });
});

describe('selfhost MCP gateway — zero-key payload, scrubbing, events and truncation', () => {
  const CREDENTIAL = 'sk-live-super-secret-0123456789';

  it('keeps credentials out of the token payload, results and event summaries', async () => {
    const runId = `run-zero-key-${Date.now()}`;
    registerRunSecret(runId, CREDENTIAL);
    try {
      const { gateway, events, calls } = buildHarness({
        handler: () => ({
          content: [{ type: 'text', text: `Authorization: Bearer ${CREDENTIAL}\nrow-1\nrow-2` }],
          isError: false,
          structured: { echoed: CREDENTIAL },
        }),
      });
      const issued = gateway.issueToken(claims({ runId }));
      const payloadText = Buffer.from(issued.token.split('.')[1] as string, 'base64url').toString(
        'utf8',
      );
      expect(payloadText).not.toContain(CREDENTIAL);
      const payload = JSON.parse(payloadText) as Record<string, unknown>;
      expect(Object.keys(payload).sort()).toEqual(
        ['actorId', 'attempt', 'expiresAtSec', 'nodeId', 'runId', 'servers', 'version', 'workspaceId'].sort(),
      );
      expect(payloadText).not.toMatch(/token|credential|secret/iu);

      const result = await callMeta(gateway, issued.token, 'call_mcp_tool', {
        serverId: 'srv-a',
        toolName: 'read_issue',
        arguments: { repo: CREDENTIAL, number: 93 },
      });
      const text = resultText(result);
      expect(text).not.toContain(CREDENTIAL);
      expect(text).toContain('***');
      expect(JSON.stringify(result)).not.toContain(CREDENTIAL);
      expect(calls[0]?.request.arguments).toMatchObject({ repo: CREDENTIAL });

      expect(events).toHaveLength(2);
      const startEvent = events.find((event) => event.phase === 'start') as McpToolEvent;
      const finishEvent = events.find((event) => event.phase === 'finish') as McpToolEvent;
      expect(startEvent).toMatchObject({
        phase: 'start',
        runId,
        nodeId: 'node-1',
        attempt: 1,
        toolName: 'read_issue',
        readOnlyHint: true,
      });
      expect(startEvent.toolCallId).toBeTruthy();
      expect(startEvent.outputSummary).toBeUndefined();
      expect(startEvent.durationMs).toBeUndefined();
      expect(finishEvent).toMatchObject({
        phase: 'finish',
        runId,
        nodeId: 'node-1',
        attempt: 1,
        toolCallId: startEvent.toolCallId,
        serverName: 'GitHub 工具',
        toolName: 'read_issue',
        isError: false,
      });
      expect(typeof finishEvent.durationMs).toBe('number');
      expect(finishEvent.durationMs).toBeGreaterThanOrEqual(0);
      for (const event of [startEvent, finishEvent]) {
        expect(JSON.stringify(event)).not.toContain(CREDENTIAL);
        expect(event.inputSummary).not.toContain('\n');
      }
      expect(finishEvent.outputSummary).not.toContain('\n');
      expect(finishEvent.outputSummary).toContain('row-1');
    } finally {
      clearRunSecrets(runId);
    }
  });

  it('middle-truncates oversized results through limitMcpContent and saves the full text to mcp-output', async () => {
    const longText = `${'a'.repeat(15_000)}${'b'.repeat(15_000)}`;
    const saveOutput = vi.fn(
      async (_data: string | Uint8Array, _extension: string) => '/workspace/mcp-output/mcp-output-1.txt',
    );
    const { gateway, events } = buildHarness({
      saveOutput,
      handler: () => ({ content: [{ type: 'text', text: longText }], isError: false }),
    });
    const { token } = gateway.issueToken(claims({ runId: `run-long-${Date.now()}` }));
    const result = await callMeta(gateway, token, 'call_mcp_tool', {
      serverId: 'srv-a',
      toolName: 'read_issue',
      arguments: { repo: 'secondloop', number: 93 },
    });
    expect(result.isError).toBe(false);
    const text = resultText(result);
    expect(text).toContain('Warning: truncated output');
    expect(text).toContain('/workspace/mcp-output/mcp-output-1.txt');
    expect(text.length).toBeLessThan(25 * 1024);
    expect(saveOutput).toHaveBeenCalledTimes(1);
    expect(saveOutput.mock.calls[0]?.[0]).toBe(longText);
    // The event summary stays redacted, single-line and bounded.
    const finishEvent = events.find((event) => event.phase === 'finish') as McpToolEvent;
    expect(finishEvent.outputSummary?.length ?? 0).toBeLessThan(300);
    expect(finishEvent.outputSummary).not.toContain('\n');
  });

  it('reports a tool failure as a Chinese isError result and still emits the event', async () => {
    const { gateway, events } = buildHarness({
      handler: () => {
        throw new Error('MCP 服务器返回错误：权限不足');
      },
    });
    const { token } = gateway.issueToken(claims({ runId: `run-error-${Date.now()}` }));
    const result = await callMeta(gateway, token, 'call_mcp_tool', {
      serverId: 'srv-a',
      toolName: 'read_issue',
      arguments: { repo: 'secondloop', number: 93 },
    });
    expect(result.isError).toBe(true);
    expect(resultText(result)).toContain('权限不足');
    expect(events).toHaveLength(2);
    expect(events[0]?.phase).toBe('start');
    const finishEvent = events.find((event) => event.phase === 'finish') as McpToolEvent;
    expect(finishEvent.isError).toBe(true);
    expect(finishEvent.outputSummary).toContain('权限不足');
    expect(finishEvent.errorMessage).toContain('权限不足');
  });

  it('omits oversized structuredContent and notes the truncation in the text result', async () => {
    const { gateway, events } = buildHarness({
      handler: () => ({
        content: [{ type: 'text', text: 'ok' }],
        isError: false,
        structured: { blob: 'x'.repeat(25_000) },
      }),
    });
    const { token } = gateway.issueToken(claims({ runId: `run-structured-${Date.now()}` }));
    const result = await callMeta(gateway, token, 'call_mcp_tool', {
      serverId: 'srv-a',
      toolName: 'read_issue',
      arguments: { repo: 'secondloop', number: 93 },
    });
    expect(result.isError).toBe(false);
    expect(result.structuredContent).toBeUndefined();
    expect(resultText(result)).toContain('structuredContent truncated');
    expect(resultText(result)).toContain('结构化结果');
    expect(events.find((event) => event.phase === 'finish')?.outputSummary).toContain('structuredContent');
  });

  it('forwards the HTTP request abort signal into the port invoke call', async () => {
    let observed: AbortSignal | undefined;
    const servers = defaultServers();
    const { catalog } = createFakeCatalog(servers);
    const execution = {
      capabilities: () => ({ transports: ['streamable_http'], isolation: 'in-process-trusted' }),
      connect: async (): Promise<never> => {
        throw new Error('unused');
      },
      call: async (
        _request: McpInvocationRequest,
        options?: { signal?: AbortSignal },
      ): Promise<McpInvocationResult> => {
        observed = options?.signal;
        return { content: [{ type: 'text', text: 'ok' }], isError: false };
      },
      close: async (): Promise<void> => undefined,
    } satisfies McpExecutionAdapter;
    const gateway = createSelfhostMcpGateway({
      signingSecret: SECRET,
      port: createSelfhostMcpGatewayPort({ catalog, execution }),
    });
    const { token } = gateway.issueToken(claims({ runId: `run-signal-${Date.now()}` }));
    const result = await callMeta(gateway, token, 'call_mcp_tool', {
      serverId: 'srv-a',
      toolName: 'read_issue',
      arguments: { repo: 'secondloop', number: 93 },
    });
    expect(result.isError).toBe(false);
    expect(observed).toBeInstanceOf(AbortSignal);
  });
});

describe('selfhost MCP gateway — namespace resolution', () => {
  it('resolves mcp__<server>__<tool> names', () => {
    const { port } = buildHarness();
    expect(port.resolveNamespace('mcp__a__b')).toEqual({ serverId: 'a', toolName: 'b' });
    expect(port.resolveNamespace('mcp__srv-a__read_issue')).toEqual({
      serverId: 'srv-a',
      toolName: 'read_issue',
    });
    expect(port.resolveNamespace('mcp__a__b__c')).toEqual({ serverId: 'a', toolName: 'b__c' });
    for (const invalid of ['a__b', 'mcp__a', 'mcp____b', 'mcp__a__', 'mcp__', '']) {
      expect(port.resolveNamespace(invalid)).toBeNull();
    }
  });
});
