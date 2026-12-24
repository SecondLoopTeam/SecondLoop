/**
 * Issue #93: the zero-key MCP runtime gateway HTTP entry point.
 *
 * Mounted at `POST /api/mcp/gateway`, it is deliberately NOT behind the operator identity
 * guard — exactly like `/api/browser/mcp`: the sandboxed Skill authenticates with a short-lived
 * job-scoped `slpx.*` token (signed under the independent `mcp-gateway` purpose subkey), which
 * the gateway verifies itself. `GET` is mounted so the client's probe reaches the gateway's
 * deliberate 405 (no server-to-client stream) without token verification, while `POST`
 * (JSON-RPC) and `DELETE` (transport teardown) validate the token first and answer 401 to an
 * unauthenticated caller, never an empty stream.
 */
import { Hono } from 'hono';
import type { Context } from 'hono';
import type { Dependencies } from './deps.js';

export function registerMcpGatewayRoutes(api: Hono, deps: Dependencies): void {
  const gateway = deps.mcpGateway;
  const forward = async (c: Context): Promise<Response> => {
    if (gateway === undefined) return c.text('mcp gateway not configured', 503);
    return gateway.handleHttpRequest(c.req.raw);
  };
  api.post('/mcp/gateway', forward);
  api.get('/mcp/gateway', forward);
  api.delete('/mcp/gateway', forward);
}
