import { describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import type { Dependencies } from './deps.js';
import { registerMcpGatewayRoutes } from './mcp-gateway-routes.js';

/**
 * Issue #93: `POST /api/mcp/gateway` is mounted outside the operator identity guard and simply
 * forwards the raw Request to the gateway, which authenticates the job-scoped token itself.
 */
function app(handleHttpRequest: (request: Request) => Promise<Response>) {
  const deps = { mcpGateway: { handleHttpRequest } } as unknown as Dependencies;
  const api = new Hono();
  registerMcpGatewayRoutes(api, deps);
  return api;
}

describe('registerMcpGatewayRoutes', () => {
  it('forwards POST/GET/DELETE /mcp/gateway to the gateway with the raw request', async () => {
    const handleHttpRequest = vi.fn(
      async (_request: Request) => new Response('gateway-ok', { status: 200 }),
    );
    const api = app(handleHttpRequest);

    const post = await api.request(
      new Request('http://127.0.0.1/mcp/gateway', {
        method: 'POST',
        headers: { authorization: 'Bearer slpx.x.y', 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }),
      }),
    );
    expect(post.status).toBe(200);
    expect(await post.text()).toBe('gateway-ok');
    expect(handleHttpRequest).toHaveBeenCalledTimes(1);
    const forwarded = handleHttpRequest.mock.calls[0]?.[0] as Request;
    expect(forwarded.headers.get('authorization')).toBe('Bearer slpx.x.y');

    await api.request(new Request('http://127.0.0.1/mcp/gateway', { method: 'GET' }));
    await api.request(new Request('http://127.0.0.1/mcp/gateway', { method: 'DELETE' }));
    expect(handleHttpRequest).toHaveBeenCalledTimes(3);
  });

  it('answers 503 when the gateway is not wired', async () => {
    const api = new Hono();
    registerMcpGatewayRoutes(api, {} as unknown as Dependencies);
    const response = await api.request(
      new Request('http://127.0.0.1/mcp/gateway', { method: 'POST', body: '{}' }),
    );
    expect(response.status).toBe(503);
  });
});
