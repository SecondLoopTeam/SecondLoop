import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { and, eq, sql } from 'drizzle-orm';
import { mcpServerCredentials, mcpServers, mcpTools, workbenchDrafts, workflows } from '@secondloop/db/schema';
import {
  McpServerNameConflictError,
  McpValidationError,
  McpVersionConflictError,
  createSelfhostMcpServerStore,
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

describe('selfhost MCP server store — CRUD, credential pointer mirror and version CAS', () => {
  it('creates, lists, patches under CAS, mirrors credential slots and removes', async () => {
    const workspaceId = `ws-mcp-store-${randomUUID()}`;
    const serverId = `srv-${randomUUID().slice(0, 8)}`;
    const otherServerId = `srv-other-${randomUUID().slice(0, 8)}`;
    const created = await store.put(workspaceId, serverId, {
      name: '本地脚本 MCP',
      description: '测试用',
      config: {
        transport: 'stdio',
        command: 'npx',
        args: ['-y', 'fake-mcp'],
        enabled: true,
      },
      credentialRefs: [
        { slot: 'env:API_KEY', kind: 'vault', vaultId: 'mcp.vault-1', version: 1 },
        { slot: 'env:PLAIN_FLAG', kind: 'env' },
      ],
    });
    expect(created.version).toBe(1);
    expect(created.workspaceId).toBe(workspaceId);
    expect(created.enabled).toBe(true);
    expect(created.config).toMatchObject({ transport: 'stdio', command: 'npx', enabled: true });
    expect(created.credentialRefs.map((slot) => slot.slot)).toEqual(['env:API_KEY', 'env:PLAIN_FLAG']);
    expect(created.credentialRefs[0]).toMatchObject({ kind: 'vault', vaultId: 'mcp.vault-1', version: 1 });

    const described = await store.describe(workspaceId, serverId);
    expect(described?.name).toBe('本地脚本 MCP');

    const filtered = await store.list(workspaceId, { query: '脚本', enabledOnly: true });
    expect(filtered.map((record) => record.id)).toEqual([serverId]);

    const updated = await store.put(
      workspaceId,
      serverId,
      {
        name: '本地脚本 MCP v2',
        description: null,
        enabled: false,
        config: {
          transport: 'streamable_http',
          url: 'https://mcp.example.com/mcp',
          headersRefs: { Authorization: { kind: 'vault', vaultId: 'mcp.vault-2' } },
          timeoutSec: 12,
          enabled: false,
        },
      },
      1,
    );
    expect(updated.version).toBe(2);
    expect(updated.enabled).toBe(false);
    expect(updated.description).toBeUndefined();
    expect(updated.config.transport).toBe('streamable_http');
    // credentialRefs omitted from patch keeps the existing pointer rows.
    expect(updated.credentialRefs.map((slot) => slot.slot)).toEqual(['env:API_KEY', 'env:PLAIN_FLAG']);

    const replaced = await store.put(
      workspaceId,
      serverId,
      {
        credentialRefs: [
          { slot: 'header:Authorization', kind: 'vault', vaultId: 'mcp.vault-2' },
          { slot: 'header:X-Env', kind: 'env' },
        ],
      },
      2,
    );
    expect(replaced.version).toBe(3);
    expect(replaced.credentialRefs.map((slot) => slot.slot)).toEqual([
      'header:Authorization',
      'header:X-Env',
    ]);
    const credentialRows = await database.db
      .select()
      .from(mcpServerCredentials)
      .where(
        and(
          eq(mcpServerCredentials.workspaceId, workspaceId),
          eq(mcpServerCredentials.serverId, serverId),
        ),
      );
    expect(credentialRows.map((row) => row.slot).sort()).toEqual([
      'header:Authorization',
      'header:X-Env',
    ]);

    await expect(
      store.put(workspaceId, serverId, { name: 'stale write' }, 1),
    ).rejects.toBeInstanceOf(McpVersionConflictError);
    expect((await store.describe(workspaceId, serverId))?.name).toBe('本地脚本 MCP v2');

    await expect(
      store.put(workspaceId, otherServerId, { name: '本地脚本 MCP v2', config: { transport: 'stdio', command: 'node', enabled: true } }),
    ).rejects.toBeInstanceOf(McpServerNameConflictError);

    await expect(
      store.put(workspaceId, `srv-literal-${randomUUID().slice(0, 8)}`, {
        name: 'bad literal',
        config: {
          transport: 'streamable_http',
          url: 'https://mcp.example.com/mcp',
          headersRefs: { Authorization: { kind: 'literal', value: 'secret' } },
          enabled: true,
        },
      }),
    ).rejects.toBeInstanceOf(McpValidationError);

    await database.db.insert(mcpTools).values({
      workspaceId,
      serverId,
      toolName: 'echo',
      inputSchema: {},
      enabled: true,
    });
    await store.remove(workspaceId, serverId);
    expect(await store.describe(workspaceId, serverId)).toBeNull();
    const remainingTools = await database.db
      .select()
      .from(mcpTools)
      .where(and(eq(mcpTools.workspaceId, workspaceId), eq(mcpTools.serverId, serverId)));
    expect(remainingTools).toHaveLength(0);
  });
});

describe('selfhost MCP server store — reference counting over workflows + drafts', () => {
  it('finds every workflow whose StepNode.mcp.serverId binds the server, de-duplicated', async () => {
    const workspaceId = `ws-mcp-refs-${randomUUID()}`;
    const serverId = `srv-ref-${randomUUID().slice(0, 8)}`;
    await store.put(workspaceId, serverId, {
      name: '被引用服务器',
      config: { transport: 'streamable_http', url: 'https://mcp.example.com/sse', enabled: true },
    });
    await database.db.insert(workflows).values([
      { workspaceId, graphId: 'g1', name: '流程甲' },
      { workspaceId, graphId: 'g2', name: '流程乙' },
      { workspaceId, graphId: 'g3', name: '无草稿流程' },
    ]);
    await database.db.insert(workbenchDrafts).values([
      {
        workspaceId,
        graphId: 'g1',
        graph: {
          graphId: 'g1',
          version: 1,
          nodes: [
            {
              id: 'n1',
              nodeType: 'step',
              label: 'MCP 步骤',
              kind: 'mcp',
              executionTier: 'deterministic',
              inputs: [],
              outputs: [],
              config: {},
              mcp: { serverId, toolName: 'echo', arguments: {} },
            },
            {
              id: 'n2',
              nodeType: 'step',
              label: '第二个绑定',
              kind: 'mcp',
              executionTier: 'deterministic',
              inputs: [],
              outputs: [],
              config: {},
              mcp: { serverId, toolName: 'other', arguments: {} },
            },
          ],
          edges: [],
        },
        blackboard: {},
      },
      {
        workspaceId,
        graphId: 'g2',
        graph: {
          graphId: 'g2',
          version: 1,
          nodes: [
            {
              id: 'n3',
              nodeType: 'step',
              label: '其他服务器',
              kind: 'mcp',
              executionTier: 'deterministic',
              inputs: [],
              outputs: [],
              config: {},
              mcp: { serverId: 'srv-other', toolName: 'echo', arguments: {} },
            },
          ],
          edges: [],
        },
        blackboard: {},
      },
    ]);

    const references = await store.countReferences(workspaceId, serverId);
    expect(references).toEqual([{ graphId: 'g1', graphName: '流程甲' }]);
    expect(await store.countReferences(workspaceId, 'srv-other')).toEqual([
      { graphId: 'g2', graphName: '流程乙' },
    ]);
    expect(await store.countReferences(workspaceId, 'srv-unused')).toEqual([]);

    // sanity: the workspaces are isolated.
    const otherWorkspace = await store.list(`ws-other-${randomUUID()}`);
    expect(otherWorkspace).toEqual([]);
    expect(await database.db.execute(sql`select 1`)).toBeDefined();
  });

  it('persists an aliased stdio env binding (env:TARGET + envKey:SOURCE) and rejects invalid envKey', async () => {
    const workspaceId = `ws-mcp-alias-${randomUUID()}`;
    const serverId = `srv-${randomUUID().slice(0, 8)}`;
    const created = await store.put(workspaceId, serverId, {
      name: 'GitHub 本地 MCP',
      config: { transport: 'stdio', command: 'npx', enabled: true },
      credentialRefs: [
        { slot: 'env:GITHUB_TOKEN', kind: 'env', envKey: 'GITHUB_PAT' },
        { slot: 'env:SAME_NAME', kind: 'env' },
      ],
    });
    expect(created.credentialRefs).toMatchObject([
      { slot: 'env:GITHUB_TOKEN', kind: 'env', envKey: 'GITHUB_PAT', version: 1 },
      { slot: 'env:SAME_NAME', kind: 'env', version: 1 },
    ]);
    const described = await store.describe(workspaceId, serverId);
    expect(described?.credentialRefs.find((slot) => slot.slot === 'env:GITHUB_TOKEN')?.envKey).toBe(
      'GITHUB_PAT',
    );
    const rows = await database.db
      .select()
      .from(mcpServerCredentials)
      .where(
        and(
          eq(mcpServerCredentials.workspaceId, workspaceId),
          eq(mcpServerCredentials.serverId, serverId),
        ),
      );
    expect(rows.find((row) => row.slot === 'env:GITHUB_TOKEN')?.envKey).toBe('GITHUB_PAT');
    expect(rows.find((row) => row.slot === 'env:SAME_NAME')?.envKey).toBeNull();

    // Updating the alias source bumps the slot pointer and is reflected on read.
    const updated = await store.put(
      workspaceId,
      serverId,
      { credentialRefs: [{ slot: 'env:GITHUB_TOKEN', kind: 'env', envKey: 'GITHUB_PAT_2' }] },
      created.version,
    );
    expect(updated.credentialRefs[0]).toMatchObject({
      slot: 'env:GITHUB_TOKEN',
      kind: 'env',
      envKey: 'GITHUB_PAT_2',
    });

    await expect(
      store.put(workspaceId, `srv-bad-${randomUUID().slice(0, 8)}`, {
        name: '坏 envKey',
        config: { transport: 'stdio', command: 'npx', enabled: true },
        credentialRefs: [{ slot: 'env:TARGET', kind: 'env', envKey: 'not valid!' }],
      }),
    ).rejects.toBeInstanceOf(McpValidationError);
  });
});

describe('selfhost MCP server store — skill mount references (Issue #93)', () => {
  it('counts a server mounted via StepNode.mcpServers[].serverId across workflows, de-duplicated', async () => {
    const workspaceId = `ws-mcp-mount-refs-${randomUUID()}`;
    const serverId = `srv-mount-${randomUUID().slice(0, 8)}`;
    await store.put(workspaceId, serverId, {
      name: '技能挂载服务器',
      config: { transport: 'streamable_http', url: 'https://mcp.example.com/mcp', enabled: true },
    });
    await database.db.insert(workflows).values([
      { workspaceId, graphId: 'gm1', name: '技能流程甲' },
      { workspaceId, graphId: 'gm2', name: '技能流程乙' },
    ]);
    await database.db.insert(workbenchDrafts).values([
      {
        workspaceId,
        graphId: 'gm1',
        graph: {
          graphId: 'gm1',
          version: 1,
          nodes: [
            {
              id: 's1',
              nodeType: 'step',
              label: '技能步骤',
              kind: 'skill',
              executionTier: 'agentic',
              inputs: [],
              outputs: [],
              config: {},
              mcpServers: [{ serverId }, { serverId: 'srv-other-mounted' }],
            },
            {
              id: 's2',
              nodeType: 'step',
              label: '同流程第二个挂载',
              kind: 'skill',
              executionTier: 'agentic',
              inputs: [],
              outputs: [],
              config: {},
              mcpServers: [{ serverId, allowedTools: ['read'] }],
            },
          ],
          edges: [],
        },
        blackboard: {},
      },
      {
        workspaceId,
        graphId: 'gm2',
        graph: {
          graphId: 'gm2',
          version: 1,
          nodes: [
            {
              id: 's3',
              nodeType: 'step',
              label: '另一流程挂载',
              kind: 'skill',
              executionTier: 'agentic',
              inputs: [],
              outputs: [],
              config: {},
              mcpServers: [{ serverId }],
            },
          ],
          edges: [],
        },
        blackboard: {},
      },
    ]);

    expect(await store.countReferences(workspaceId, serverId)).toEqual([
      { graphId: 'gm1', graphName: '技能流程甲' },
      { graphId: 'gm2', graphName: '技能流程乙' },
    ]);
    expect(await store.countReferences(workspaceId, 'srv-other-mounted')).toEqual([
      { graphId: 'gm1', graphName: '技能流程甲' },
    ]);
  });
});
