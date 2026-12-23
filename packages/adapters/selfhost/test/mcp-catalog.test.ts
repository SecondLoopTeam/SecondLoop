import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type {
  McpExecutionAdapter,
  McpInvocationRequest,
  McpInvocationResult,
  McpRuntimeCapabilities,
  McpServerRecord,
  McpToolSummary,
} from '@secondloop/core';
import {
  McpClientError,
  createSelfhostMcpCatalog,
  createSelfhostMcpServerStore,
  type McpToolDefinition,
  type SelfhostMcpCatalog,
  type SelfhostMcpServerStore,
} from '../src/index.js';
import { createTestDatabase, type TestDatabase } from './support/db.js';

let database: TestDatabase;
let store: SelfhostMcpServerStore;

beforeAll(async () => {
  database = await createTestDatabase();
  store = createSelfhostMcpServerStore({ db: database.db });
});

afterAll(async () => {
  await database.close();
});

function definition(name: string, description: string, required: string[] = []): McpToolDefinition {
  return {
    name,
    title: name,
    description,
    inputSchema: {
      type: 'object',
      properties: Object.fromEntries(required.map((param) => [param, { type: 'string' }])),
      ...(required.length === 0 ? {} : { required }),
    },
    annotations: name === 'echo' ? { readOnlyHint: true } : { destructiveHint: true },
  };
}

function summaryOf(def: McpToolDefinition): McpToolSummary {
  const readOnlyHint = def.annotations?.['readOnlyHint'] === true ? true : undefined;
  return {
    name: def.name,
    ...(def.title === undefined ? {} : { title: def.title }),
    ...(def.description === undefined ? {} : { description: def.description }),
    ...(readOnlyHint === undefined ? {} : { readOnlyHint }),
    dangerousHint: readOnlyHint === true ? false : def.annotations?.['destructiveHint'] === true || true,
  };
}

function fakeExecution(initialTools: McpToolDefinition[]): {
  execution: McpExecutionAdapter;
  state: { tools: McpToolDefinition[]; fail: Error | null; connects: number };
} {
  const state = { tools: initialTools, fail: null as Error | null, connects: 0 };
  const execution: McpExecutionAdapter = {
    capabilities(): McpRuntimeCapabilities {
      return { transports: ['stdio', 'streamable_http', 'sse'], isolation: 'in-process-trusted' };
    },
    async connect(_server: McpServerRecord) {
      state.connects += 1;
      if (state.fail !== null) throw state.fail;
      return {
        async listTools() {
          if (state.fail !== null) throw state.fail;
          return state.tools.map(summaryOf);
        },
        async listToolsDetailed() {
          if (state.fail !== null) throw state.fail;
          return state.tools;
        },
        async callTool(_request: McpInvocationRequest): Promise<McpInvocationResult> {
          return { content: [{ type: 'text', text: 'ok' }], isError: false };
        },
        async close() {},
      };
    },
    async call(_request: McpInvocationRequest): Promise<McpInvocationResult> {
      return { content: [], isError: false };
    },
    async close() {},
  };
  return { execution, state };
}

function catalogFor(execution: McpExecutionAdapter): SelfhostMcpCatalog {
  return createSelfhostMcpCatalog({ db: database.db, store, execution, cacheTtlMs: 10 * 60 * 1000 });
}

describe('selfhost MCP catalogue — cached tools, per-tool switch, schema loader and last_error', () => {
  it('refresh caches tool schemas, preserves per-tool enabled flags across refreshes, and exposes L2/L3', async () => {
    const workspaceId = `ws-mcp-cat-${randomUUID()}`;
    const serverId = `srv-${randomUUID().slice(0, 8)}`;
    await store.put(workspaceId, serverId, {
      name: '工具目录服务器',
      config: { transport: 'streamable_http', url: 'https://catalog.example.com/mcp', enabled: true },
    });
    const { execution, state } = fakeExecution([
      definition('echo', 'Echo back', ['text']),
      definition('write_note', 'Write a note', ['title']),
    ]);
    const catalog = catalogFor(execution);

    const first = await catalog.refresh(workspaceId, serverId);
    expect(first.map((tool) => tool.name)).toEqual(['echo', 'write_note']);
    const l2 = await catalog.listTools(workspaceId, serverId);
    expect(l2).toEqual([
      { name: 'echo', title: 'echo', description: 'Echo back', readOnlyHint: true, dangerousHint: false },
      { name: 'write_note', title: 'write_note', description: 'Write a note', dangerousHint: true },
    ]);
    expect(state.connects).toBe(1);
    await catalog.listTools(workspaceId, serverId);
    expect(state.connects).toBe(1);

    const schema = await catalog.getToolSchema(workspaceId, serverId, 'write_note');
    expect(schema).toEqual({
      name: 'write_note',
      inputSchema: {
        type: 'object',
        properties: { title: { type: 'string' } },
        required: ['title'],
      },
      annotations: { destructiveHint: true },
    });
    expect(await catalog.getToolSchema(workspaceId, serverId, 'missing_tool')).toBeNull();

    const toggled = await catalog.setToolEnabled(workspaceId, serverId, 'write_note', false);
    expect(toggled.enabled).toBe(false);
    expect((await catalog.listTools(workspaceId, serverId)).map((tool) => tool.name)).toEqual(['echo']);
    await expect(
      catalog.setToolEnabled(workspaceId, serverId, 'missing_tool', false),
    ).rejects.toSatisfy((error: unknown) => (error as { statusCode?: number }).statusCode === 404);

    // A later refresh adds a tool and changes the description but keeps the disabled flag.
    state.tools = [
      definition('echo', 'Echo back v2', ['text']),
      definition('write_note', 'Write a note', ['title']),
      definition('list_files', 'List files'),
    ];
    await catalog.refresh(workspaceId, serverId);
    const detailed = await catalog.listToolsDetailed(workspaceId, serverId);
    expect(detailed.map((tool) => [tool.name, tool.enabled])).toEqual([
      ['echo', true],
      ['list_files', true],
      ['write_note', false],
    ]);
    expect(detailed.find((tool) => tool.name === 'echo')?.description).toBe('Echo back v2');
    expect(detailed.find((tool) => tool.name === 'echo')?.schemaHash).toMatch(/^[0-9a-f]{64}$/u);

    // A tool that disappears from the server is deleted from the cache.
    state.tools = [definition('echo', 'Echo back v2', ['text'])];
    await catalog.refresh(workspaceId, serverId);
    expect((await catalog.listToolsDetailed(workspaceId, serverId)).map((tool) => tool.name)).toEqual([
      'echo',
    ]);

    // Failure records last_error on existing cached rows and rethrows the Chinese error.
    state.fail = new McpClientError('连接失败（模拟）', 'mcp_client_error', 502);
    await expect(catalog.refresh(workspaceId, serverId)).rejects.toSatisfy(
      (error: unknown) => error instanceof Error && error.message === '连接失败（模拟）',
    );
    const failedView = await catalog.listToolsDetailed(workspaceId, serverId);
    expect(failedView[0]?.lastError).toBe('连接失败（模拟）');
  });

  it('listServers returns only enabled records', async () => {
    const workspaceId = `ws-mcp-cat-${randomUUID()}`;
    await store.put(workspaceId, `enabled-${randomUUID().slice(0, 8)}`, {
      name: '已启用',
      config: { transport: 'streamable_http', url: 'https://enabled.example.com/mcp', enabled: true },
    });
    await store.put(workspaceId, `disabled-${randomUUID().slice(0, 8)}`, {
      name: '已停用',
      enabled: false,
      config: { transport: 'streamable_http', url: 'https://disabled.example.com/mcp', enabled: false },
    });
    const { execution } = fakeExecution([]);
    const catalog = catalogFor(execution);
    const servers = await catalog.listServers(workspaceId);
    expect(servers.map((server) => server.name)).toEqual(['已启用']);
  });
});
