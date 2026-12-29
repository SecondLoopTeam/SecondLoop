import { describe, expect, it, vi } from 'vitest';
import type {
  BlackboardSnapshot,
  GraphIR,
  McpServerRecord,
  RunMcpSnapshotV1,
  TriggerRunParams,
} from '@secondloop/core';
import type { Inngest } from 'inngest';
import type { RepositoryDb } from '@secondloop/db';
import { createSelfhostDurableRunner } from './runner.js';

/**
 * Issue #89 WP2: `runs.mcp_snapshot` freeze + `baseRunId` inheritance, and the frozen graph
 * annotation the planner reads as `mcpBinding`. Credentials never appear — only the config
 * version and schema hashes are copied.
 */

const blackboard: BlackboardSnapshot = { version: 1, contentHash: 'h', entries: {}, assetUris: {} };

function mcpGraph(): GraphIR {
  return {
    graphId: 'g-mcp',
    version: 2,
    blackboardSchemaVersion: 1,
    nodes: [
      {
        id: 's-mcp',
        nodeType: 'step',
        label: 'Notion 拉取',
        kind: 'mcp',
        executionTier: 'fast',
        inputs: [{ slot: 'in', label: 'In', required: false, dataType: { media: 'json', cardinality: 'single' } }],
        outputs: [{ slot: 'out', label: 'Out', required: true, dataType: { media: 'json', cardinality: 'single' } }],
        config: {},
        mcp: { serverId: 'srv-1', toolName: 'list', arguments: { q: 'x' } },
      },
    ],
    edges: [],
  };
}

function serverRecord(version: number): McpServerRecord {
  return {
    id: 'srv-1',
    workspaceId: 'workspace-selfhost',
    scope: 'workspace',
    name: 'Notion',
    config: { transport: 'streamable_http', url: 'https://example.test/mcp', enabled: true },
    credentialRefs: [],
    enabled: true,
    version,
  };
}

function harness(options: { baseSnapshot?: RunMcpSnapshotV1; skillTools?: Array<{ name: string }> } = {}) {
  const insertedValues: Array<Record<string, unknown>> = [];
  const send = vi.fn(async () => ({ ids: ['evt'] }));
  let selectCount = 0;
  const db = {
    insert: () => ({
      values: (values: Record<string, unknown>) => {
        insertedValues.push(values);
        return {
          onConflictDoNothing: () => ({ returning: async () => [{ id: values['id'] as string }] }),
        };
      },
    }),
    select: () => ({
      from: () => ({
        where: () => ({
          limit: async () => {
            selectCount += 1;
            // 1st select: the idempotency pre-check (no existing row). 2nd: base inheritance.
            if (selectCount === 1) return [] as unknown[];
            return options.baseSnapshot === undefined
              ? ([] as unknown[])
              : [{ mcpSnapshot: options.baseSnapshot }];
          },
        }),
      }),
    }),
  } as unknown as RepositoryDb;

  const mcpStore = {
    list: vi.fn(async () => []),
    describe: vi.fn(async () => serverRecord(3)),
    put: vi.fn(),
    remove: vi.fn(),
    countReferences: vi.fn(async () => []),
  };
  const mcpCatalog = {
    listServers: vi.fn(async () => []),
    listTools: vi.fn(async () => options.skillTools ?? []),
    refresh: vi.fn(async () => []),
    getToolSchema: vi.fn(async () => ({
      name: 'list',
      inputSchema: {
        type: 'object',
        properties: { q: { type: 'string' }, limit: { type: 'number', default: 10 } },
        required: ['q', 'limit'],
      },
    })),
  };

  const runner = createSelfhostDurableRunner({
    db,
    eventSink: { send: async () => await send() },
    mcpStore: mcpStore as never,
    mcpCatalog: mcpCatalog as never,
  }).runner;

  return { runner, insertedValues };
}

function params(overrides: Partial<TriggerRunParams> = {}): TriggerRunParams {
  return {
    runId: 'run-mcp',
    graphSnapshot: mcpGraph(),
    blackboardSnapshot: blackboard,
    ...overrides,
  };
}

describe('triggerRun freezes runs.mcp_snapshot', () => {
  it('freezes per-server config version + per-tool schema/required hashes (no credentials)', async () => {
    const { runner, insertedValues } = harness();
    await runner.triggerRun(params());
    expect(insertedValues).toHaveLength(1);
    const snapshot = insertedValues[0]!['mcpSnapshot'] as RunMcpSnapshotV1;
    expect(snapshot.version).toBe(1);
    expect(snapshot.servers).toHaveLength(1);
    const server = snapshot.servers[0]!;
    expect(server.serverId).toBe('srv-1');
    expect(server.name).toBe('Notion');
    expect(server.transport).toBe('streamable_http');
    expect(server.configVersion).toBe(3);
    expect(server.tools).toHaveLength(1);
    expect(server.tools[0]!.name).toBe('list');
    expect(server.tools[0]!.schemaHash).toMatch(/^[0-9a-f]{64}$/);
    expect(server.tools[0]!.requiredParamsHash).toMatch(/^[0-9a-f]{64}$/);
    // No credential fields ever land in the snapshot.
    expect(JSON.stringify(snapshot)).not.toContain('credentialRefs');
    expect(JSON.stringify(snapshot)).not.toContain('vaultId');
  });

  it('annotates the frozen graph step with the server config version + tool schema hash', async () => {
    const { runner, insertedValues } = harness();
    await runner.triggerRun(params());
    const frozenGraph = insertedValues[0]!['graphSnapshot'] as {
      nodes: Array<{ id: string; mcpBinding?: { configVersion?: number; toolSchemaHash?: string } }>;
    };
    const step = frozenGraph.nodes.find((node) => node.id === 's-mcp');
    expect(step?.mcpBinding?.configVersion).toBe(3);
    expect(step?.mcpBinding?.toolSchemaHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('inherits the base run mcp_snapshot on a rerun', async () => {
    const base: RunMcpSnapshotV1 = {
      version: 1,
      servers: [
        {
          serverId: 'srv-1',
          name: 'Notion',
          transport: 'streamable_http',
          configVersion: 1,
          toolListHash: 'old',
          tools: [{ name: 'list', schemaHash: 'old-schema', requiredParamsHash: 'old-req' }],
        },
      ],
    };
    const { runner, insertedValues } = harness({ baseSnapshot: base });
    await runner.triggerRun(params({ runId: 'run-rerun', baseRunId: 'run-base' }));
    // Step 2 select returns the base row; the frozen snapshot is the inherited one.
    expect(insertedValues[0]!['mcpSnapshot']).toEqual(base);
  });

  it('writes mcpSnapshot null for a graph without MCP steps', async () => {
    const { runner, insertedValues } = harness();
    await runner.triggerRun(
      params({
        graphSnapshot: { graphId: 'g', version: 1, blackboardSchemaVersion: 1, nodes: [], edges: [] },
      }),
    );
    expect(insertedValues[0]!['mcpSnapshot']).toBeNull();
  });
});

function skillMountGraph(): GraphIR {
  return {
    graphId: 'g-skill-mount',
    version: 1,
    blackboardSchemaVersion: 1,
    nodes: [
      {
        id: 's-skill',
        nodeType: 'step',
        label: '技能挂载 MCP',
        kind: 'skill',
        executionTier: 'agentic',
        skillRef: { skillId: 'mcp-analyst', skillVersion: '1.0.0' },
        inputs: [],
        outputs: [],
        config: {},
        mcpServers: [{ serverId: 'srv-1' }],
      },
    ],
    edges: [],
  };
}

describe('triggerRun freezes a server-level snapshot for skill mounts (Issue #93)', () => {
  it('writes a server-level entry with toolListHash and no per-tool schema', async () => {
    const { runner, insertedValues } = harness({
      skillTools: [{ name: 'read' }, { name: 'write' }],
    });
    await runner.triggerRun(params({ graphSnapshot: skillMountGraph() }));
    const snapshot = insertedValues[0]!['mcpSnapshot'] as RunMcpSnapshotV1;
    expect(snapshot.version).toBe(1);
    expect(snapshot.servers).toHaveLength(1);
    const server = snapshot.servers[0]!;
    expect(server.serverId).toBe('srv-1');
    expect(server.name).toBe('Notion');
    expect(server.transport).toBe('streamable_http');
    expect(server.configVersion).toBe(3);
    // Server-level only: the hash commits to the enabled tool names + schema hashes, but the
    // per-tool schemas themselves are deliberately NOT frozen on a dynamic mount.
    expect(server.toolListHash).toMatch(/^[0-9a-f]{64}$/);
    expect(server.tools).toEqual([]);
  });

  it('changes toolListHash when the enabled tool list changes (recorded, never blocking)', async () => {
    const first = harness({ skillTools: [{ name: 'read' }] });
    await first.runner.triggerRun(params({ runId: 'run-skill-1', graphSnapshot: skillMountGraph() }));
    const firstHash = (first.insertedValues[0]!['mcpSnapshot'] as RunMcpSnapshotV1).servers[0]!.toolListHash;

    const second = harness({ skillTools: [{ name: 'read' }, { name: 'write' }] });
    await second.runner.triggerRun(params({ runId: 'run-skill-2', graphSnapshot: skillMountGraph() }));
    const secondHash = (second.insertedValues[0]!['mcpSnapshot'] as RunMcpSnapshotV1).servers[0]!.toolListHash;

    expect(firstHash).toMatch(/^[0-9a-f]{64}$/);
    expect(secondHash).toMatch(/^[0-9a-f]{64}$/);
    expect(firstHash).not.toBe(secondHash);
  });
});
