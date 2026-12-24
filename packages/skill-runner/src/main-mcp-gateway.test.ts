import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { LATEST_PROTOCOL_VERSION, type JsonRpcMessage } from '@earendil-works/pi-mcp';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_MCP_GATEWAY_TIMEOUT_MS,
  connectMcpGateway,
  resolveMcpGatewayTimeoutMs,
} from './main.js';
import { toAgentTools } from './mcp-tools.js';

/**
 * The sandbox reaches mounted MCP servers only through the control-plane gateway's four
 * constant meta-tools (Issue #93). This pins that `main.ts` wires the gateway from the
 * injected env exactly like the browser gateway: bearer token, `/api/mcp/gateway`, and the
 * constant `list_mcp_servers` / `search_mcp_tools` / `get_mcp_tool_schema` / `call_mcp_tool`
 * tools exposed as `AgentTool`s.
 */

const GATEWAY_TOKEN = 'test-gateway-token';
const META_TOOL_NAMES = [
  'list_mcp_servers',
  'search_mcp_tools',
  'get_mcp_tool_schema',
  'call_mcp_tool',
] as const;

function metaTool(name: string) {
  return {
    name,
    description: `Gateway meta tool ${name}`,
    inputSchema: { type: 'object', properties: {} },
  };
}

async function startGateway(): Promise<{
  origin: string;
  url: string;
  requests: Array<{ method: string; path: string; authorization: string }>;
  close: () => Promise<void>;
}> {
  const requests: Array<{ method: string; path: string; authorization: string }> = [];
  const server = createServer((req, res) => {
    requests.push({
      method: req.method ?? '',
      path: req.url ?? '',
      authorization: String(req.headers.authorization ?? ''),
    });
    if (req.method === 'GET') {
      res.writeHead(405).end();
      return;
    }
    if (req.method === 'DELETE') {
      res.writeHead(200).end();
      return;
    }
    if (req.headers.authorization !== `Bearer ${GATEWAY_TOKEN}`) {
      res.writeHead(401, { 'content-type': 'application/json' }).end();
      return;
    }
    let body = '';
    req.on('data', (chunk) => {
      body += String(chunk);
    });
    req.on('end', () => {
      const message = JSON.parse(body) as JsonRpcMessage & { method?: string; id?: unknown };
      if (message.method === 'initialize') {
        res.writeHead(200, { 'content-type': 'application/json' }).end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: message.id,
            result: {
              protocolVersion: LATEST_PROTOCOL_VERSION,
              capabilities: { tools: {} },
              serverInfo: { name: 'mcp-gateway', version: '0.1.0' },
            },
          }),
        );
        return;
      }
      if (message.method === 'tools/list') {
        res.writeHead(200, { 'content-type': 'application/json' }).end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: message.id,
            result: { tools: META_TOOL_NAMES.map(metaTool) },
          }),
        );
        return;
      }
      // `notifications/initialized` and any other notification: accepted with no reply.
      res.writeHead(202).end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    origin: `http://127.0.0.1:${String(port)}`,
    url: `http://127.0.0.1:${String(port)}/api/mcp/gateway`,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe('main MCP gateway connection', () => {
  it('connects via env and exposes the constant four meta-tools as AgentTools', async () => {
    const gateway = await startGateway();
    const connection = await connectMcpGateway({
      // A base origin is expanded to the gateway path; a full endpoint is kept as-is.
      SECONDLOOP_MCP_GATEWAY_URL: gateway.origin,
      SECONDLOOP_MCP_GATEWAY_TOKEN: GATEWAY_TOKEN,
    });
    try {
      expect(connection?.server).toBe('mcp');
      expect(connection?.tools.map((tool) => tool.name)).toEqual([...META_TOOL_NAMES]);

      // The gateway is reached with the injected job token, never as an unauthenticated
      // endpoint; every request in this minimal MCP handshake carried the bearer.
      expect(gateway.requests.length).toBeGreaterThanOrEqual(3);
      expect(gateway.requests.every((request) => request.authorization === `Bearer ${GATEWAY_TOKEN}`)).toBe(true);
      expect(gateway.requests.every((request) => request.path === '/api/mcp/gateway')).toBe(true);

      const bundle = toAgentTools(connection === undefined ? [] : [connection]);
      expect(bundle.tools.map((tool) => tool.name)).toEqual(
        META_TOOL_NAMES.map((name) => `mcp__mcp__${name}`),
      );
      expect(bundle.contributed).toEqual({
        mcp: META_TOOL_NAMES.map((name) => `mcp__mcp__${name}`),
      });
    } finally {
      await connection?.client.close();
      await gateway.close();
    }
  });

  it('accepts a full /api/mcp/gateway endpoint unchanged', async () => {
    const gateway = await startGateway();
    const connection = await connectMcpGateway({
      SECONDLOOP_MCP_GATEWAY_URL: gateway.url,
      SECONDLOOP_MCP_GATEWAY_TOKEN: GATEWAY_TOKEN,
    });
    try {
      expect(connection?.tools.map((tool) => tool.name)).toEqual([...META_TOOL_NAMES]);
      expect(gateway.requests.every((request) => request.path === '/api/mcp/gateway')).toBe(true);
    } finally {
      await connection?.client.close();
      await gateway.close();
    }
  });

  it('uses a five-minute default request timeout and honours the env override (P2-3)', () => {
    expect(DEFAULT_MCP_GATEWAY_TIMEOUT_MS).toBe(5 * 60 * 1000);
    expect(resolveMcpGatewayTimeoutMs({})).toBe(DEFAULT_MCP_GATEWAY_TIMEOUT_MS);
    expect(resolveMcpGatewayTimeoutMs({ SECONDLOOP_MCP_GATEWAY_TIMEOUT_MS: 'not-a-number' })).toBe(
      DEFAULT_MCP_GATEWAY_TIMEOUT_MS,
    );
    expect(resolveMcpGatewayTimeoutMs({ SECONDLOOP_MCP_GATEWAY_TIMEOUT_MS: '900000' })).toBe(
      900_000,
    );
  });

  it('stays disabled when either env value is empty', async () => {
    expect(await connectMcpGateway({})).toBeUndefined();
    expect(
      await connectMcpGateway({ SECONDLOOP_MCP_GATEWAY_URL: 'http://127.0.0.1:1/api/mcp/gateway' }),
    ).toBeUndefined();
    expect(
      await connectMcpGateway({ SECONDLOOP_MCP_GATEWAY_TOKEN: 'only-token' }),
    ).toBeUndefined();
  });
});
