import { describe, expect, it } from 'vitest';
import type {
  McpGatewayPort,
  McpGatewayScope,
  McpGatewayTokenClaims,
  RunMcpSnapshotServer,
} from './mcp.js';

/**
 * Issue #93: the extended `McpGatewayPort` surface and its scope/claims shapes must be usable
 * as a contract. This is primarily a compile-time check (the whole object literal below fails
 * `tsc` if any method signature drifts) plus a couple of runtime checks for `resolveNamespace`.
 */
describe('McpGatewayPort contract (Issue #93)', () => {
  it('implements the full capabilities / list / search / schema / invoke / resolve surface', async () => {
    const scope: McpGatewayScope = {
      workspaceId: 'ws-1',
      runId: 'run-1',
      nodeId: 'sk1',
      attempt: 1,
      servers: [{ serverId: 'srv-a', allowedTools: ['read'] }],
    };
    const claims: McpGatewayTokenClaims = {
      version: 1,
      actorId: 'actor-1',
      workspaceId: 'ws-1',
      runId: 'run-1',
      nodeId: 'sk1',
      attempt: 1,
      servers: [{ serverId: 'srv-a' }],
      expiresAtSec: 1_900_000_000,
    };

    const port: McpGatewayPort = {
      capabilities: () => ({ transports: ['stdio', 'streamable_http'], isolation: 'in-process-trusted' }),
      listServers: async (s) => {
        expect(s.workspaceId).toBe('ws-1');
        return [];
      },
      searchTools: async (s, query, opts) => {
        void s;
        void query;
        void opts;
        return [];
      },
      listTools: async (s, serverId) => {
        void s;
        void serverId;
        return [];
      },
      getToolSchema: async (s, serverId, toolName) => {
        void s;
        void serverId;
        void toolName;
        return null;
      },
      invoke: async (request, opts) => {
        void request;
        void opts?.signal;
        void opts?.scope;
        return { content: [], isError: false };
      },
      resolveNamespace: (namespaced) =>
        namespaced.startsWith('mcp__') ? { serverId: 'srv-a', toolName: 'read' } : null,
    };

    expect(port.capabilities().isolation).toBe('in-process-trusted');
    expect(await port.listServers(scope)).toEqual([]);
    expect(port.resolveNamespace('mcp__srv-a__read')).toEqual({ serverId: 'srv-a', toolName: 'read' });
    expect(port.resolveNamespace('not-namespaced')).toBeNull();

    // claims and scope carry the same server-allowlist shape
    expect(claims.servers[0]?.serverId).toBe('srv-a');
    expect(scope.servers?.[0]?.allowedTools).toEqual(['read']);
  });

  it('RunMcpSnapshotServer tolerates a server-level mount with an empty tool list', () => {
    const serverLevel: RunMcpSnapshotServer = {
      serverId: 'srv-a',
      name: 'Notion',
      transport: 'streamable_http',
      configVersion: 1,
      tools: [],
    };
    const deterministic: RunMcpSnapshotServer = {
      serverId: 'srv-b',
      name: 'GitHub',
      transport: 'stdio',
      configVersion: 2,
      toolListHash: 'h',
      tools: [{ name: 'issues', schemaHash: 's', requiredParamsHash: 'r' }],
    };
    expect(serverLevel.toolListHash).toBeUndefined();
    expect(serverLevel.tools).toHaveLength(0);
    expect(deterministic.tools).toHaveLength(1);
  });
});
