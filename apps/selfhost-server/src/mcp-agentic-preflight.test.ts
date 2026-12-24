import { describe, expect, it, vi } from 'vitest';
import type { GraphIR, McpServerRecord } from '@secondloop/core';
import { evaluateAgenticMcpAvailability } from '@secondloop/core';
import type { Dependencies } from './deps.js';
import { loadMcpPreflightInput } from './routes.js';

/**
 * Issue #93: a `kind:'skill'` step's dynamic MCP mounts are availability-checked, never
 * drift-checked. Each availability failure (deleted / disabled / OAuth expired / missing env /
 * unreachable) becomes a block item; a whole-server mount never produces a structural-drift
 * item because no per-tool schema is frozen for it.
 */
function skillGraph(serverIds: string[]): GraphIR {
  return {
    graphId: 'g-skill',
    version: 1,
    blackboardSchemaVersion: 1,
    nodes: [
      {
        id: 'a-in',
        nodeType: 'artifact',
        label: 'Entry',
        dataType: { media: 'json', cardinality: 'single' },
      },
      {
        id: 's-skill',
        nodeType: 'step',
        label: '技能步骤',
        kind: 'skill',
        executionTier: 'agentic',
        skillRef: { skillId: 'mcp-analyst', skillVersion: '1.0.0' },
        inputs: [],
        outputs: [
          { slot: 'out', label: 'Out', required: true, dataType: { media: 'json', cardinality: 'single' } },
        ],
        config: {},
        mcpServers: serverIds.map((serverId) => ({ serverId })),
      },
      {
        id: 'a-out',
        nodeType: 'artifact',
        label: 'Out',
        dataType: { media: 'json', cardinality: 'single' },
      },
    ],
    edges: [],
  };
}

function record(overrides: Partial<McpServerRecord> = {}): McpServerRecord {
  return {
    id: 'srv-1',
    workspaceId: 'ws-test',
    scope: 'workspace',
    name: '本地 MCP',
    enabled: true,
    version: 1,
    config: { transport: 'stdio', command: 'npx', enabled: true },
    credentialRefs: [],
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function harness(options: {
  server?: McpServerRecord | null;
  envMetas?: Array<{ key: string; filled: boolean }>;
  oauthStatus?: 'authorized' | 'needs-auth' | 'expired';
  connectError?: unknown;
}) {
  const server = options.server === undefined ? null : options.server;
  const connect = vi.fn(async (_server: McpServerRecord) => {
    if (options.connectError !== undefined) throw options.connectError;
    return {
      listTools: vi.fn(async () => []),
      callTool: vi.fn(async () => ({ content: [], isError: false })),
      close: vi.fn(async () => undefined),
    };
  });
  const deps = {
    config: { workspaceId: 'ws-test', signingSecret: 'secret' },
    mcpServerStore: {
      describe: vi.fn(async () => server),
      list: vi.fn(async () => []),
      countReferences: vi.fn(async () => []),
    },
    mcpCatalog: {
      getToolSchema: vi.fn(async () => null),
      listTools: vi.fn(async () => []),
      listToolsDetailed: vi.fn(async () => []),
      listServers: vi.fn(async () => []),
      refresh: vi.fn(async () => []),
    },
    ...(options.envMetas === undefined ? {} : { environment: { list: async () => options.envMetas } }),
    ...(options.oauthStatus === undefined
      ? {}
      : {
          mcpOAuthStore: {
            describe: async () => ({
              connectionId: 'conn-1',
              workspaceId: 'ws-test',
              serverId: 'srv-1',
              status: options.oauthStatus,
              updatedAt: '2026-01-01T00:00:00.000Z',
            }),
          },
        }),
    mcpExecution: {
      capabilities: () => ({ transports: ['stdio'], isolation: 'in-process-trusted' }),
      connect,
      call: vi.fn(async () => ({ content: [], isError: false })),
      close: vi.fn(async () => undefined),
    },
    mcpPreflightProbeOptions: { timeoutMs: 50, cacheTtlMs: 10_000 },
  } as unknown as Dependencies;
  return { deps, connect };
}

async function blocksFor(deps: Dependencies): Promise<Array<{ id: string }>> {
  const loaded = await loadMcpPreflightInput(deps, skillGraph(['srv-1']));
  expect(loaded).not.toBeNull();
  expect(loaded?.deterministic).toBeNull();
  expect(loaded?.agentic?.mounts).toEqual([{ nodeId: 's-skill', nodeLabel: '技能步骤', serverId: 'srv-1' }]);
  return evaluateAgenticMcpAvailability(loaded!.agentic!);
}

describe('skill-mount MCP preflight (availability only)', () => {
  it('blocks a deleted server', async () => {
    const { deps } = harness({ server: null });
    const items = await blocksFor(deps);
    expect(items).toHaveLength(1);
    expect(items[0]?.id).toContain('server-missing');
    expect(items[0]?.id).not.toContain('drift');
  });

  it('blocks a disabled server', async () => {
    const { deps } = harness({ server: record({ enabled: false }) });
    const items = await blocksFor(deps);
    expect(items).toHaveLength(1);
    expect(items[0]?.id).toContain('server-disabled');
    expect(items[0]?.id).not.toContain('drift');
  });

  it('blocks an expired OAuth connection', async () => {
    const { deps } = harness({
      server: record({
        config: {
          transport: 'streamable_http',
          url: 'https://mcp.example.com/mcp',
          oauthConnectionId: 'conn-1',
          enabled: true,
        },
      }),
      oauthStatus: 'expired',
    });
    const items = await blocksFor(deps);
    expect(items).toHaveLength(1);
    expect(items[0]?.id).toContain('oauth-expired');
    expect(items[0]?.id).not.toContain('drift');
  });

  it('blocks a missing referenced env var', async () => {
    const { deps, connect } = harness({
      server: record({
        config: { transport: 'stdio', command: 'npx', enabled: true },
        credentialRefs: [{ slot: 'env:MISSING_TOKEN', kind: 'env' }],
      }),
      envMetas: [{ key: 'MISSING_TOKEN', filled: false }],
    });
    const items = await blocksFor(deps);
    expect(items).toHaveLength(1);
    expect(items[0]?.id).toContain('missing-env');
    expect(items[0]?.id).not.toContain('drift');
    // A deterministically-blocked server is not probed.
    expect(connect).not.toHaveBeenCalled();
  });

  it('blocks an unreachable server', async () => {
    const refused = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:9'), {
      code: 'ECONNREFUSED',
    });
    const { deps } = harness({
      server: record({
        config: { transport: 'streamable_http', url: 'https://mcp.example.com/mcp', enabled: true },
      }),
      connectError: refused,
    });
    const items = await blocksFor(deps);
    expect(items).toHaveLength(1);
    expect(items[0]?.id).toContain('server-unreachable');
    expect(items[0]?.id).not.toContain('drift');
  });

  it('passes a healthy mount', async () => {
    const { deps } = harness({
      server: record({
        config: { transport: 'streamable_http', url: 'https://mcp.example.com/mcp', enabled: true },
      }),
    });
    const items = await blocksFor(deps);
    expect(items).toEqual([]);
  });
});
