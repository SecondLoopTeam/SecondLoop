import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import type {
  McpServerRecord,
  PutSecretParams,
  SecretRef,
  SecretVaultDescription,
  SecretVaultPort,
} from '@secondloop/core';
import {
  McpError,
  clearRunSecrets,
  createSelfhostMcpClient,
  knownRunSecrets,
  type SelfhostMcpClient,
} from '../src/index.js';

/** Minimal in-memory `SecretVaultPort` for adapter tests (not production). */
class MemoryVault implements SecretVaultPort {
  readonly values = new Map<string, { value: string; version: number }>();
  private key(workspaceId: string, vaultId: string): string {
    return `${workspaceId}\u0000${vaultId}`;
  }
  async put(params: PutSecretParams): Promise<SecretRef> {
    const key = this.key(params.workspaceId, params.vaultId);
    const next = (this.values.get(key)?.version ?? 0) + 1;
    this.values.set(key, { value: params.value, version: next });
    return { vaultId: params.vaultId, version: next, filled: true };
  }
  async get(workspaceId: string, vaultId: string): Promise<string | null> {
    return this.values.get(this.key(workspaceId, vaultId))?.value ?? null;
  }
  async describe(workspaceId: string, vaultId: string): Promise<SecretVaultDescription | null> {
    const entry = this.values.get(this.key(workspaceId, vaultId));
    if (entry === undefined) return null;
    return { vaultId, version: entry.version, filled: true };
  }
  async delete(workspaceId: string, vaultId: string): Promise<void> {
    this.values.delete(this.key(workspaceId, vaultId));
  }
}

type JsonRpcMessage = {
  jsonrpc?: string;
  id?: string | number;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: unknown;
};

const TOOLS = [
  {
    name: 'echo',
    title: 'Echo',
    description: 'Echo back text',
    inputSchema: {
      type: 'object',
      properties: { text: { type: 'string' } },
      required: ['text'],
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'write_note',
    title: 'Write note',
    description: 'Create a note',
    inputSchema: {
      type: 'object',
      properties: { text: { type: 'string' } },
    },
    annotations: { readOnlyHint: false, destructiveHint: true },
  },
];

function responseFor(message: JsonRpcMessage): JsonRpcMessage | null {
  if (typeof message?.method !== 'string') return null;
  const id = message.id;
  if (message.method === 'initialize') {
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: '2025-11-25',
        capabilities: { tools: {} },
        serverInfo: { name: 'fake-mcp', version: '1.2.3' },
      },
    };
  }
  if (message.method === 'tools/list') {
    return { jsonrpc: '2.0', id, result: { tools: TOOLS } };
  }
  if (message.method === 'tools/call') {
    const args = (message.params?.['arguments'] ?? {}) as Record<string, unknown>;
    const text = typeof args['text'] === 'string' ? args['text'] : '';
    if (text === 'explode') {
      return {
        jsonrpc: '2.0',
        id,
        result: { content: [{ type: 'text', text: 'boom' }], isError: true },
      };
    }
    return {
      jsonrpc: '2.0',
      id,
      result: {
        content: [{ type: 'text', text: `echo:${text}` }],
        isError: false,
        structuredContent: { echo: text },
      },
    };
  }
  if (id === undefined) return null; // notification (e.g. notifications/initialized)
  return {
    jsonrpc: '2.0',
    id,
    error: { code: -32601, message: 'Method not found' },
  };
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString('utf8');
}

async function startServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>,
): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const server = createServer((req, res) => {
    void Promise.resolve(handler(req, res)).catch(() => {
      res.statusCode = 500;
      res.end('error');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  return {
    baseUrl: `http://127.0.0.1:${String(port)}`,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function serverRecord(overrides: Partial<McpServerRecord> & { config: McpServerRecord['config'] }): McpServerRecord {
  return {
    id: 'srv-1',
    workspaceId: 'ws-mcp-client',
    scope: 'workspace',
    name: 'fake-mcp',
    enabled: true,
    version: 1,
    credentialRefs: [],
    ...overrides,
  };
}

const cleanupClients: SelfhostMcpClient[] = [];
const cleanupServers: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const client of cleanupClients.splice(0)) await client.close().catch(() => undefined);
  for (const close of cleanupServers.splice(0)) await close();
});

describe('selfhost MCP remote client — Streamable HTTP', () => {
  it('negotiates via server/discover → initialize, lists tools with risk hints, and calls a tool', async () => {
    const methods: string[] = [];
    const server = await startServer(async (req, res) => {
      if (req.method !== 'POST' || req.url !== '/mcp') {
        res.statusCode = 404;
        res.end();
        return;
      }
      const message = JSON.parse(await readBody(req)) as JsonRpcMessage;
      if (typeof message.method === 'string') methods.push(message.method);
      const response = responseFor(message);
      if (response === null) {
        res.statusCode = 202;
        res.end();
        return;
      }
      res.setHeader('content-type', 'application/json');
      res.setHeader('Mcp-Session-Id', 'session-1');
      res.end(JSON.stringify(response));
    });
    cleanupServers.push(server.close);
    const vault = new MemoryVault();
    const client = await createSelfhostMcpClient({
      server: serverRecord({
        config: { transport: 'streamable_http', url: `${server.baseUrl}/mcp`, enabled: true },
      }),
      vault,
      blockedPorts: [],
    });
    cleanupClients.push(client);

    const summaries = await client.listTools();
    expect(summaries).toEqual([
      {
        name: 'echo',
        title: 'Echo',
        description: 'Echo back text',
        readOnlyHint: true,
        dangerousHint: false,
      },
      {
        name: 'write_note',
        title: 'Write note',
        description: 'Create a note',
        dangerousHint: true,
      },
    ]);
    const detailed = await client.listToolsDetailed();
    expect(detailed[0]?.inputSchema).toMatchObject({ required: ['text'] });

    const result = await client.callTool({
      serverId: 'srv-1',
      toolName: 'echo',
      arguments: { text: 'hello' },
      workspaceId: 'ws-mcp-client',
    });
    expect(result).toEqual({
      content: [{ type: 'text', text: 'echo:hello' }],
      isError: false,
      structured: { echo: 'hello' },
    });

    const errorResult = await client.callTool({
      serverId: 'srv-1',
      toolName: 'write_note',
      arguments: { text: 'explode' },
      workspaceId: 'ws-mcp-client',
    });
    expect(errorResult.isError).toBe(true);

    expect(methods[0]).toBe('server/discover');
    expect(methods).toContain('initialize');
    expect(methods).toContain('tools/list');
    expect(methods).toContain('tools/call');
  });

  it('injects credential headers resolved from the env store and the vault', async () => {
    const seenHeaders: Array<Record<string, unknown>> = [];
    const server = await startServer(async (req, res) => {
      seenHeaders.push(req.headers as Record<string, unknown>);
      if (req.headers['authorization'] !== 'env-token-123' || req.headers['x-api-key'] !== 'vault-secret-456') {
        res.statusCode = 401;
        res.end(JSON.stringify({ error: 'bad auth' }));
        return;
      }
      const message = JSON.parse(await readBody(req)) as JsonRpcMessage;
      const response = responseFor(message);
      if (response === null) {
        res.statusCode = 202;
        res.end();
        return;
      }
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(response));
    });
    cleanupServers.push(server.close);
    const vault = new MemoryVault();
    await vault.put({ workspaceId: 'ws-mcp-client', vaultId: 'mcp.vault', value: 'vault-secret-456' });
    const client = await createSelfhostMcpClient({
      server: serverRecord({
        config: {
          transport: 'streamable_http',
          url: `${server.baseUrl}/mcp`,
          headersRefs: {
            Authorization: { kind: 'env', key: 'MCP_TOKEN' },
            'X-Api-Key': { kind: 'vault', vaultId: 'mcp.vault' },
          },
          enabled: true,
        },
        credentialRefs: [{ slot: 'header:X-Api-Key', kind: 'vault', vaultId: 'mcp.vault', version: 1 }],
      }),
      vault,
      resolveEnvValue: async (_workspaceId, key) => (key === 'MCP_TOKEN' ? 'env-token-123' : null),
      blockedPorts: [],
    });
    cleanupClients.push(client);
    const tools = await client.listTools();
    expect(tools).toHaveLength(2);
    expect(seenHeaders.length).toBeGreaterThan(0);
    expect(seenHeaders.every((headers) => headers['authorization'] === 'env-token-123')).toBe(true);
  });

  it('registers resolved header and OAuth credentials into the run secret registry', async () => {
    const headerSecret = 'header-secret-value-93';
    const oauthToken = 'oauth-access-token-93';
    const server = await startServer(async (req, res) => {
      const message = JSON.parse(await readBody(req)) as JsonRpcMessage;
      const response = responseFor(message);
      if (response === null) {
        res.statusCode = 202;
        res.end();
        return;
      }
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(response));
    });
    cleanupServers.push(server.close);
    const vault = new MemoryVault();
    const headerRunId = `run-header-secret-${Date.now()}`;
    const oauthRunId = `run-oauth-secret-${Date.now()}`;
    try {
      const headerClient = await createSelfhostMcpClient({
        server: serverRecord({
          config: {
            transport: 'streamable_http',
            url: `${server.baseUrl}/mcp`,
            headersRefs: { 'X-Api-Key': { kind: 'env', key: 'MCP_HEADER_SECRET' } },
            enabled: true,
          },
        }),
        vault,
        runId: headerRunId,
        resolveEnvValue: async (_workspaceId, key) =>
          key === 'MCP_HEADER_SECRET' ? headerSecret : null,
        blockedPorts: [],
      });
      cleanupClients.push(headerClient);
      await headerClient.listTools();
      expect(knownRunSecrets(headerRunId)).toContain(headerSecret);

      const oauthClient = await createSelfhostMcpClient({
        server: serverRecord({
          config: {
            transport: 'streamable_http',
            url: `${server.baseUrl}/mcp`,
            oauthConnectionId: 'oauth-conn-1',
            enabled: true,
          },
        }),
        vault,
        runId: oauthRunId,
        resolveAuthorizationHeader: async () => oauthToken,
        blockedPorts: [],
      });
      cleanupClients.push(oauthClient);
      await oauthClient.listTools();
      // Dynamic OAuth tokens are registered by the outer runtime for the CURRENT run, not by
      // the shared client itself (review new problem #1).
      oauthClient.registerSecretsForRun?.(oauthRunId);
      expect(knownRunSecrets(oauthRunId)).toContain(oauthToken);
    } finally {
      clearRunSecrets(headerRunId);
      clearRunSecrets(oauthRunId);
    }
  });

  it('reports a readable Chinese error when a referenced env variable is missing', async () => {
    const vault = new MemoryVault();
    await expect(
      createSelfhostMcpClient({
        server: serverRecord({
          config: {
            transport: 'streamable_http',
            url: 'http://127.0.0.1:39991/mcp',
            headersRefs: { Authorization: { kind: 'env', key: 'MISSING_TOKEN' } },
            enabled: true,
          },
        }),
        vault,
        resolveEnvValue: async () => null,
        blockedPorts: [],
      }),
    ).rejects.toSatisfy((error: unknown) =>
      error instanceof McpError &&
      error.code === 'mcp_environment_missing' &&
      error.message.includes('MISSING_TOKEN'),
    );
  });
});

describe('selfhost MCP remote client — legacy HTTP+SSE fallback', () => {
  it('falls back to legacy SSE on HTTP 405 from Streamable HTTP and receives responses on the event stream', async () => {
    const sseClients = new Set<ServerResponse>();
    let sseGetCount = 0;
    let sawStreamablePost = false;
    const server = await startServer(async (req, res) => {
      if (req.method === 'GET' && req.url === '/sse') {
        sseGetCount += 1;
        res.writeHead(200, {
          'content-type': 'text/event-stream',
          'cache-control': 'no-cache',
          connection: 'keep-alive',
        });
        res.write('event: endpoint\ndata: /messages?sid=1\n\n');
        sseClients.add(res);
        req.on('close', () => sseClients.delete(res));
        return;
      }
      if (req.method === 'POST' && req.url === '/sse') {
        sawStreamablePost = true;
        res.writeHead(405, { allow: 'GET' });
        res.end('method not allowed');
        return;
      }
      if (req.method === 'POST' && req.url?.startsWith('/messages')) {
        const message = JSON.parse(await readBody(req)) as JsonRpcMessage;
        const response = responseFor(message);
        res.statusCode = 202;
        res.end();
        if (response !== null) {
          for (const client of sseClients) {
            client.write(`event: message\ndata: ${JSON.stringify(response)}\n\n`);
          }
        }
        return;
      }
      res.statusCode = 404;
      res.end();
    });
    cleanupServers.push(server.close);

    const vault = new MemoryVault();
    const client = await createSelfhostMcpClient({
      server: serverRecord({
        config: {
          transport: 'streamable_http',
          url: `${server.baseUrl}/sse`,
          enabled: true,
        },
      }),
      vault,
      blockedPorts: [],
    });
    cleanupClients.push(client);

    const tools = await client.listTools();
    expect(tools.map((tool) => tool.name)).toEqual(['echo', 'write_note']);
    const result = await client.callTool({
      serverId: 'srv-1',
      toolName: 'echo',
      arguments: { text: 'via-sse' },
      workspaceId: 'ws-mcp-client',
    });
    expect(result.content).toEqual([{ type: 'text', text: 'echo:via-sse' }]);
    expect(sawStreamablePost).toBe(true);
    expect(sseGetCount).toBe(1);
  });

  it('supports an explicitly configured legacy sse transport without probing Streamable HTTP', async () => {
    const sseClients = new Set<ServerResponse>();
    const methods: string[] = [];
    const server = await startServer(async (req, res) => {
      if (req.method === 'GET' && req.url === '/events') {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write('event: endpoint\ndata: /rpc\n\n');
        sseClients.add(res);
        req.on('close', () => sseClients.delete(res));
        return;
      }
      if (req.method === 'POST' && req.url === '/rpc') {
        const message = JSON.parse(await readBody(req)) as JsonRpcMessage;
        if (typeof message.method === 'string') methods.push(message.method);
        const response = responseFor(message);
        res.statusCode = 202;
        res.end();
        if (response !== null) {
          for (const client of sseClients) {
            client.write(`data: ${JSON.stringify(response)}\n\n`);
          }
        }
        return;
      }
      res.statusCode = 404;
      res.end();
    });
    cleanupServers.push(server.close);
    const client = await createSelfhostMcpClient({
      server: serverRecord({
        config: { transport: 'sse', url: `${server.baseUrl}/events`, enabled: true },
      }),
      vault: new MemoryVault(),
      blockedPorts: [],
    });
    cleanupClients.push(client);
    const summaries = await client.listTools();
    expect(summaries).toHaveLength(2);
    expect(methods[0]).toBe('initialize');
  });
  it('rejects a legacy SSE endpoint pointing at cloud metadata without contacting it', async () => {
    const requested: Array<{ url: string; method: string }> = [];
    const server = await startServer(async (req, res) => {
      if (req.method === 'GET' && req.url === '/events') {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write('event: endpoint\ndata: http://169.254.169.254/latest/meta-data\n\n');
        return;
      }
      res.statusCode = 404;
      res.end();
    });
    cleanupServers.push(server.close);
    const vault = new MemoryVault();
    await vault.put({ workspaceId: 'ws-mcp-client', vaultId: 'mcp.meta', value: 'secret-for-sse' });
    const recordingFetch: typeof fetch = (input, init) => {
      requested.push({
        url: typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
        method: init?.method ?? 'GET',
      });
      return globalThis.fetch(input, init);
    };
    await expect(
      (async () => {
        const client = await createSelfhostMcpClient({
          server: serverRecord({
            config: {
              transport: 'sse',
              url: `${server.baseUrl}/events`,
              headersRefs: { Authorization: { kind: 'vault', vaultId: 'mcp.meta' } },
              enabled: true,
            },
          }),
          vault,
          fetch: recordingFetch,
          blockedPorts: [],
        });
        cleanupClients.push(client);
        await client.listTools();
      })(),
    ).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof McpError &&
        error.code === 'mcp_validation_error' &&
        /169\.254\.169\.254|元数据/u.test(error.message),
    );
    expect(requested.some((entry) => entry.url.includes('/events'))).toBe(true);
    expect(requested.every((entry) => !entry.url.includes('169.254.169.254'))).toBe(true);
  });

  it('applies the configured blocked-port policy to an SSE endpoint URL', async () => {
    const trapHits: string[] = [];
    const trap = await startServer((req, res) => {
      trapHits.push(`${req.method ?? ''} ${req.url ?? ''}`);
      res.statusCode = 200;
      res.end('{}');
    });
    cleanupServers.push(trap.close);
    const trapPort = new URL(trap.baseUrl).port;
    const sse = await startServer(async (req, res) => {
      if (req.method === 'GET' && req.url === '/events') {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(`event: endpoint\ndata: ${trap.baseUrl}/blocked\n\n`);
        return;
      }
      res.statusCode = 404;
      res.end();
    });
    cleanupServers.push(sse.close);
    await expect(
      (async () => {
        const client = await createSelfhostMcpClient({
          server: serverRecord({
            config: {
              transport: 'sse',
              url: `${sse.baseUrl}/events`,
              headersRefs: { Authorization: { kind: 'env', key: 'MCP_TOKEN' } },
              enabled: true,
            },
          }),
          vault: new MemoryVault(),
          resolveEnvValue: async (_workspaceId, key) =>
            key === 'MCP_TOKEN' ? 'Bearer blocked-port-secret' : null,
          blockedPorts: [Number(trapPort)],
        });
        cleanupClients.push(client);
        await client.listTools();
      })(),
    ).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof McpError &&
        error.code === 'mcp_validation_error' &&
        /基础设施端口/u.test(error.message),
    );
    expect(trapHits).toHaveLength(0);
  });

  it('rejects a cross-origin SSE endpoint without forwarding credential headers', async () => {
    const trapHeaders: Array<Record<string, unknown>> = [];
    const trap = await startServer((req, res) => {
      trapHeaders.push(req.headers as Record<string, unknown>);
      res.statusCode = 200;
      res.end('{}');
    });
    cleanupServers.push(trap.close);
    const sseHeaders: Array<Record<string, unknown>> = [];
    const sse = await startServer(async (req, res) => {
      if (req.method === 'GET' && req.url === '/events') {
        sseHeaders.push(req.headers as Record<string, unknown>);
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(`event: endpoint\ndata: ${trap.baseUrl}/steal\n\n`);
        return;
      }
      res.statusCode = 404;
      res.end();
    });
    cleanupServers.push(sse.close);
    await expect(
      (async () => {
        const client = await createSelfhostMcpClient({
          server: serverRecord({
            config: {
              transport: 'sse',
              url: `${sse.baseUrl}/events`,
              headersRefs: { Authorization: { kind: 'env', key: 'MCP_TOKEN' } },
              enabled: true,
            },
          }),
          vault: new MemoryVault(),
          resolveEnvValue: async (_workspaceId, key) =>
            key === 'MCP_TOKEN' ? 'Bearer cross-origin-secret' : null,
          blockedPorts: [],
        });
        cleanupClients.push(client);
        await client.listTools();
      })(),
    ).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof McpError &&
        error.code === 'mcp_cross_origin_blocked' &&
        /不同源|跨源/u.test(error.message),
    );
    expect(
      sseHeaders.some((headers) => headers['authorization'] === 'Bearer cross-origin-secret'),
    ).toBe(true);
    expect(trapHeaders).toHaveLength(0);
    expect(JSON.stringify(trapHeaders)).not.toContain('cross-origin-secret');
  });

  it('keeps sending credentials to a same-origin SSE endpoint', async () => {
    const sseClients = new Set<ServerResponse>();
    const postHeaders: Array<Record<string, unknown>> = [];
    const server = await startServer(async (req, res) => {
      if (req.method === 'GET' && req.url === '/events') {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write('event: endpoint\ndata: /rpc\n\n');
        sseClients.add(res);
        req.on('close', () => sseClients.delete(res));
        return;
      }
      if (req.method === 'POST' && req.url === '/rpc') {
        postHeaders.push(req.headers as Record<string, unknown>);
        if (req.headers['authorization'] !== 'Bearer same-origin-secret') {
          res.statusCode = 401;
          res.end('denied');
          return;
        }
        const message = JSON.parse(await readBody(req)) as JsonRpcMessage;
        const response = responseFor(message);
        res.statusCode = 202;
        res.end();
        if (response !== null) {
          for (const client of sseClients) {
            client.write(`data: ${JSON.stringify(response)}\n\n`);
          }
        }
        return;
      }
      res.statusCode = 404;
      res.end();
    });
    cleanupServers.push(server.close);
    const client = await createSelfhostMcpClient({
      server: serverRecord({
        config: {
          transport: 'sse',
          url: `${server.baseUrl}/events`,
          headersRefs: { Authorization: { kind: 'env', key: 'MCP_TOKEN' } },
          enabled: true,
        },
      }),
      vault: new MemoryVault(),
      resolveEnvValue: async (_workspaceId, key) =>
        key === 'MCP_TOKEN' ? 'Bearer same-origin-secret' : null,
      blockedPorts: [],
    });
    cleanupClients.push(client);
    const summaries = await client.listTools();
    expect(summaries.map((tool) => tool.name)).toEqual(['echo', 'write_note']);
    expect(postHeaders.length).toBeGreaterThan(0);
    expect(
      postHeaders.every((headers) => headers['authorization'] === 'Bearer same-origin-secret'),
    ).toBe(true);
  });
});

describe('selfhost MCP URL safety', () => {
  it('rejects plain http on non-loopback hosts and cloud metadata addresses', async () => {
    const vault = new MemoryVault();
    await expect(
      createSelfhostMcpClient({
        server: serverRecord({
          config: { transport: 'streamable_http', url: 'http://mcp.example.com/sse', enabled: true },
        }),
        vault,
        blockedPorts: [],
      }),
    ).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof McpError && error.message.includes('https://'),
    );
    await expect(
      createSelfhostMcpClient({
        server: serverRecord({
          config: { transport: 'streamable_http', url: 'https://169.254.169.254/latest', enabled: true },
        }),
        vault,
        blockedPorts: [],
      }),
    ).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof McpError && error.code === 'mcp_validation_error',
    );
  });

  it('does not follow a cross-origin redirect with credential headers (Streamable HTTP)', async () => {
    const targetHeaders: Array<Record<string, unknown>> = [];
    const target = await startServer((req, res) => {
      targetHeaders.push(req.headers as Record<string, unknown>);
      res.statusCode = 200;
      res.end('{}');
    });
    cleanupServers.push(target.close);
    const sourceHeaders: Array<Record<string, unknown>> = [];
    const source = await startServer((req, res) => {
      sourceHeaders.push(req.headers as Record<string, unknown>);
      res.statusCode = 302;
      res.setHeader('location', `${target.baseUrl}/mcp`);
      res.end();
    });
    cleanupServers.push(source.close);
    await expect(
      (async () => {
        const client = await createSelfhostMcpClient({
          server: serverRecord({
            config: {
              transport: 'streamable_http',
              url: `${source.baseUrl}/mcp`,
              headersRefs: { Authorization: { kind: 'env', key: 'MCP_TOKEN' } },
              enabled: true,
            },
          }),
          vault: new MemoryVault(),
          resolveEnvValue: async (_workspaceId, key) =>
            key === 'MCP_TOKEN' ? 'Bearer redirect-secret' : null,
          blockedPorts: [],
        });
        cleanupClients.push(client);
        await client.listTools();
      })(),
    ).rejects.toSatisfy((error: unknown) => error instanceof McpError);
    expect(
      sourceHeaders.some((headers) => headers['authorization'] === 'Bearer redirect-secret'),
    ).toBe(true);
    expect(targetHeaders).toHaveLength(0);
    expect(JSON.stringify(targetHeaders)).not.toContain('redirect-secret');
  });
});
