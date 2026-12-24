import { describe, expect, it } from 'vitest';
import type {
  McpCatalogPort,
  McpServerRecord,
  McpToolSchema,
  McpToolSummary,
} from '@secondloop/core';
import {
  buildSystemPrompt,
  createWorkflowAgentTools,
  getMcpToolSchemaForAgent,
  listMcpServersForAgent,
  listMcpToolsForAgent,
  loadMcpDirectory,
  searchMcpTools,
  searchMcpToolsForAgent,
} from './agent-chat.js';
import type { ChatSnapshot, McpSearchTool, WorkflowAgentToolRuntime } from './agent-chat.js';
import { describeMcpDirectoryForAgent, MCP_INSTRUCTIONS_MAX_CHARS, truncateMcpInstructions } from './graph-mutation-contract.js';
import { describeMcpForStepEdit, describeScopedStepMcpMount } from './agent.js';
import type { PromptInput } from './agent.js';

/**
 * Issue #89 §6 — the three-layer progressive-disclosure MCP directory.
 *
 * L1 returns servers only (no schema); L2 returns tool summaries (no schema); L3 is the only
 * place a full inputSchema appears. Ordering is deterministic and server instructions are
 * truncated ≤2KB so one verbose server cannot bloat every prompt.
 */

const WS = 'ws-1';

function server(id: string, name: string, over: Partial<Record<string, unknown>> = {}): McpServerRecord {
  return {
    id,
    workspaceId: WS,
    scope: 'workspace',
    name,
    config: { transport: 'streamable_http', url: 'https://example.invalid', enabled: true },
    credentialRefs: [],
    enabled: true,
    version: 1,
    ...over,
  } as McpServerRecord;
}

const toolsByServer: Record<string, McpToolSummary[]> = {
  'srv-notion': [
    { name: 'query_database', description: '查询 Notion 数据库', readOnlyHint: true },
    { name: 'create_page', description: '创建页面', readOnlyHint: false, dangerousHint: true },
  ],
  'srv-github': [{ name: 'list_issues', description: '列出 GitHub issue', readOnlyHint: true }],
};

function fakeCatalog(over: { instructions?: string } = {}): McpCatalogPort {
  const servers = [
    server('srv-notion', 'Notion 官方 MCP', { description: '读写 Notion 页面与数据库', instructions: over.instructions }),
    server('srv-github', 'GitHub', { description: '管理仓库与 issue' }),
  ].sort((a, b) => b.name.localeCompare(a.name)); // deliberately unsorted
  return {
    listServers: async () => servers,
    listTools: async (_ws: string, id: string) => toolsByServer[id] ?? [],
    refresh: async (_ws: string, id: string) => toolsByServer[id] ?? [],
    getToolSchema: async (_ws: string, id: string, tool: string): Promise<McpToolSchema | null> =>
      id === 'srv-notion' && tool === 'query_database'
        ? {
            name: tool,
            inputSchema: {
              type: 'object',
              properties: { database_id: { type: 'string' }, filter_keywords: { type: 'string' } },
              required: ['database_id'],
            },
          }
        : null,
    listToolsDetailed: async (_ws: string, id: string) =>
      (toolsByServer[id] ?? []).map((tool) => ({ ...tool, enabled: true, dangerousHint: tool.dangerousHint ?? false })),
  } as unknown as McpCatalogPort;
}

function runtime(catalog: McpCatalogPort): WorkflowAgentToolRuntime {
  return { workspaceId: WS, mcpCatalog: catalog } as unknown as WorkflowAgentToolRuntime;
}

describe('L1 list_mcp_servers', () => {
  it('returns enabled servers sorted by name with tool counts and no schema', async () => {
    const result = await listMcpServersForAgent(runtime(fakeCatalog()));
    expect(result.ok).toBe(true);
    const servers = result.servers as Array<{ name: string; enabledToolCount: number }>;
    expect(servers.map((entry) => entry.name)).toEqual(['GitHub', 'Notion 官方 MCP']);
    expect(servers.find((entry) => entry.name === 'Notion 官方 MCP')?.enabledToolCount).toBe(2);
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain('inputSchema');
    expect(serialized).not.toContain('properties');
  });
});

describe('instructions truncation', () => {
  it('caps server instructions at 2KB', async () => {
    const long = 'x'.repeat(MCP_INSTRUCTIONS_MAX_CHARS + 500);
    const directory = await loadMcpDirectory(fakeCatalog({ instructions: long }), WS);
    const notion = directory?.find((entry) => entry.name === 'Notion 官方 MCP');
    expect(notion?.instructions?.length).toBeLessThanOrEqual(MCP_INSTRUCTIONS_MAX_CHARS);
    expect(notion?.instructions?.endsWith('…')).toBe(true);
    expect(truncateMcpInstructions('short')).toBe('short');
  });
});

describe('L2 search/list', () => {
  it('ranks by keyword, is deterministic, and never carries a schema', () => {
    const tools: McpSearchTool[] = [
      { serverId: 's1', serverName: 'Notion', name: 'query_database', description: '查询 Notion 数据库' },
      { serverId: 's1', serverName: 'Notion', name: 'create_page', description: '创建页面' },
      { serverId: 's2', serverName: 'GitHub', name: 'list_issues', description: '列出 issue' },
    ];
    const ranked = searchMcpTools(tools, 'database');
    expect(ranked[0]?.name).toBe('query_database');
    expect(searchMcpTools(tools, '')).toEqual([...tools].sort((a, b) => a.serverName.localeCompare(b.serverName) || a.name.localeCompare(b.name)));
    expect(JSON.stringify(searchMcpTools(tools, 'database'))).not.toContain('inputSchema');
  });

  it('returns a single server’s tools sorted by name (no schema)', async () => {
    const result = await listMcpToolsForAgent(runtime(fakeCatalog()), 'srv-notion');
    expect(result.ok).toBe(true);
    const tools = result.tools as Array<{ name: string }>;
    expect(tools.map((tool) => tool.name)).toEqual(['create_page', 'query_database']);
    expect(JSON.stringify(result)).not.toContain('inputSchema');
  });

  it('searches across enabled servers and returns summaries only', async () => {
    const result = await searchMcpToolsForAgent(runtime(fakeCatalog()), 'issue');
    expect(result.ok).toBe(true);
    const tools = result.tools as Array<{ name: string }>;
    expect(tools.some((tool) => tool.name === 'list_issues')).toBe(true);
    expect(JSON.stringify(result)).not.toContain('properties');
  });
});

describe('L3 get_mcp_tool_schema', () => {
  it('returns the full input schema for the requested tool only', async () => {
    const result = await getMcpToolSchemaForAgent(runtime(fakeCatalog()), 'srv-notion', 'query_database');
    expect(result.ok).toBe(true);
    const schema = result.inputSchema as { required?: string[] };
    expect(schema.required).toEqual(['database_id']);
  });

  it('soft-fails when the tool no longer exists', async () => {
    const result = await getMcpToolSchemaForAgent(runtime(fakeCatalog()), 'srv-notion', 'gone');
    expect(result.ok).toBe(false);
    expect(result.code).toBe('mcp_tool_not_found');
  });

  it('soft-fails when no catalogue is wired', async () => {
    const result = await getMcpToolSchemaForAgent(runtime(undefined as unknown as McpCatalogPort), 's', 't');
    expect(result.ok).toBe(false);
    expect(result.code).toBe('mcp_unavailable');
  });
});

describe('system prompt injection', () => {
  it('injects the compact L1 directory without schemas', () => {
    const block = describeMcpDirectoryForAgent([
      { id: 's2', name: 'GitHub', status: 'ready', enabledToolCount: 1, description: '管理仓库' },
      { id: 's1', name: 'Notion', status: 'ready', enabledToolCount: 2 },
    ]);
    expect(block).toContain('Notion');
    expect(block).toContain('已启用 2 个工具');
    expect(block).not.toContain('inputSchema');
    expect(block).not.toContain('properties');
  });

  it('says when there is no enabled MCP server', () => {
    expect(describeMcpDirectoryForAgent([])).toContain('没有已启用的 MCP 服务器');
  });

  it('buildSystemPrompt includes the MCP directory when servers are supplied', () => {
    const prompt = buildSystemPrompt(
      { kind: 'graph' },
      [],
      undefined,
      [],
      [],
      undefined,
      [{ id: 's1', name: 'Notion', status: 'ready', enabledToolCount: 2, description: '读写页面' }],
    );
    expect(prompt).toContain('可用 MCP 服务器总目录');
    expect(prompt).toContain('Notion');
  });
});

describe('single-step edit prompt injection', () => {
  it('injects the bound tool schema and directory for an MCP step edit', () => {
    const lines = describeMcpForStepEdit(
      [{ id: 's1', name: 'Notion', status: 'ready', enabledToolCount: 2 }],
      {
        serverId: 's1',
        serverName: 'Notion',
        toolName: 'query_database',
        inputSchema: { type: 'object', properties: { database_id: { type: 'string' } }, required: ['database_id'] },
      },
    ).join('\n');
    expect(lines).toContain('可用 MCP 服务器总目录');
    expect(lines).toContain('query_database');
    expect(lines).toContain('database_id');
    expect(lines).toContain('patch.mcp');
  });
});

describe('createWorkflowAgentTools — MCP tools registered', () => {
  it('exposes the L1/L2/L3 MCP directory tools to the build agent', () => {
    const snapshot = {
      graph: { graphId: 'g', version: 1, blackboardSchemaVersion: 1, nodes: [], edges: [] },
      blackboard: { version: 1, contentHash: '', entries: {}, assetUris: {} },
      revision: 0,
      skills: [],
      scope: { kind: 'graph' },
      allowMeta: false,
    } as unknown as ChatSnapshot;
    const tools = createWorkflowAgentTools(snapshot, {
      workspaceId: WS,
      mode: 'builder',
      mcpCatalog: fakeCatalog(),
    });
    for (const name of ['list_mcp_servers', 'search_mcp_tools', 'list_mcp_tools', 'get_mcp_tool_schema']) {
      expect(Object.prototype.hasOwnProperty.call(tools, name)).toBe(true);
    }
  });
});

describe('validateMutationStructure — MCP steps', () => {
  const ports = [
    { slot: 'in', label: 'in', required: true, dataType: { media: 'markdown', cardinality: 'single' } },
  ];
  const outputs = [
    { slot: 'out', label: 'out', required: true, dataType: { media: 'json', cardinality: 'list' } },
  ];
  const mcpNode = {
    id: 'm1',
    nodeType: 'step',
    label: '检索',
    kind: 'mcp',
    executionTier: 'fast',
    mcp: { serverId: 's1', toolName: 'query_database', arguments: {} },
    inputs: ports,
    outputs,
    config: {},
  };

  it('accepts a well-shaped mcp addStep', async () => {
    const { validateMutationStructure } = await import('./agent-chat.js');
    expect(
      validateMutationStructure([{ kind: 'addStep', node: mcpNode }], { kind: 'graph' }),
    ).toBeNull();
  });

  it('rejects an mcp addStep with no toolName', async () => {
    const { validateMutationStructure } = await import('./agent-chat.js');
    const bad = { ...mcpNode, mcp: { serverId: 's1', toolName: '', arguments: {} } };
    const error = validateMutationStructure([{ kind: 'addStep', node: bad }], { kind: 'graph' });
    expect(error).toContain('toolName');
  });

  it('rejects a config.mcp double-write on addStep and updateStep', async () => {
    const { validateMutationStructure } = await import('./agent-chat.js');
    const badAdd = { ...mcpNode, config: { mcp: {} } };
    expect(
      validateMutationStructure([{ kind: 'addStep', node: badAdd }], { kind: 'graph' }),
    ).toContain('config');
    expect(
      validateMutationStructure(
        [{ kind: 'updateStep', nodeId: 'm1', patch: { config: { mcp: {} } } }],
        { kind: 'graph' },
      ),
    ).toContain('config');
  });

  it('accepts an updateStep patch.mcp', async () => {
    const { validateMutationStructure } = await import('./agent-chat.js');
    expect(
      validateMutationStructure(
        [{ kind: 'updateStep', nodeId: 'm1', patch: { mcp: mcpNode.mcp } }],
        { kind: 'graph' },
      ),
    ).toBeNull();
  });
});

describe('validateMutationStructure — skill MCP mounts (Issue #93)', () => {
  const ports = [
    { slot: 'in', label: 'in', required: true, dataType: { media: 'markdown', cardinality: 'single' } },
  ];
  const outputs = [
    { slot: 'out', label: 'out', required: true, dataType: { media: 'json', cardinality: 'list' } },
  ];
  const skillNode = (overrides: Record<string, unknown> = {}) => ({
    id: 'sk1',
    nodeType: 'step',
    label: '自主检索',
    kind: 'skill',
    executionTier: 'agentic',
    skillRef: { skillId: 'writer', skillVersion: '1.0.0' },
    inputs: ports,
    outputs,
    config: {},
    ...overrides,
  });

  it('accepts a skill addStep with mcpServers + allowCache', async () => {
    const { validateMutationStructure } = await import('./agent-chat.js');
    expect(
      validateMutationStructure(
        [
          {
            kind: 'addStep',
            node: skillNode({
              mcpServers: [{ serverId: 'srv-a' }, { serverId: 'srv-b', allowedTools: ['read'] }],
              allowCache: true,
            }),
          },
        ],
        { kind: 'graph' },
      ),
    ).toBeNull();
  });

  it('rejects an mcp addStep that also carries mcpServers (mutually exclusive)', async () => {
    const { validateMutationStructure } = await import('./agent-chat.js');
    const error = validateMutationStructure(
      [
        {
          kind: 'addStep',
          node: {
            id: 'm1',
            nodeType: 'step',
            label: '检索',
            kind: 'mcp',
            executionTier: 'fast',
            mcp: { serverId: 's1', toolName: 'query_database', arguments: {} },
            mcpServers: [{ serverId: 's1' }],
            inputs: ports,
            outputs,
            config: {},
          },
        },
      ],
      { kind: 'graph' },
    );
    expect(error).not.toBeNull();
    expect(error).toContain('mcpServers');
  });

  it('rejects a skill addStep that carries a top-level mcp (mutually exclusive)', async () => {
    const { validateMutationStructure } = await import('./agent-chat.js');
    const error = validateMutationStructure(
      [
        {
          kind: 'addStep',
          node: skillNode({ mcp: { serverId: 's1', toolName: 't', arguments: {} } }),
        },
      ],
      { kind: 'graph' },
    );
    expect(error).not.toBeNull();
    expect(error).toContain('mcp');
  });

  it('rejects an mcpServers entry whose serverId is empty', async () => {
    const { validateMutationStructure } = await import('./agent-chat.js');
    const error = validateMutationStructure(
      [{ kind: 'addStep', node: skillNode({ mcpServers: [{ serverId: '  ' }] }) }],
      { kind: 'graph' },
    );
    expect(error).not.toBeNull();
    expect(error).toContain('serverId');
  });

  it('accepts an updateStep patch.mcpServers + patch.allowCache and rejects mixing mcp with mcpServers', async () => {
    const { validateMutationStructure } = await import('./agent-chat.js');
    expect(
      validateMutationStructure(
        [
          {
            kind: 'updateStep',
            nodeId: 'sk1',
            patch: { mcpServers: [{ serverId: 'srv-a' }], allowCache: false },
          },
        ],
        { kind: 'graph' },
      ),
    ).toBeNull();
    expect(
      validateMutationStructure(
        [
          {
            kind: 'updateStep',
            nodeId: 'sk1',
            patch: { mcp: { serverId: 's1', toolName: 't', arguments: {} }, mcpServers: [{ serverId: 's1' }] },
          },
        ],
        { kind: 'graph' },
      ),
    ).toContain('互斥');
  });
});

describe('MCP selection guidance and mount visibility (Issue #93)', () => {
  it('buildSystemPrompt injects the mcp vs skill+mcpServers selection guidance', () => {
    const prompt = buildSystemPrompt({ kind: 'graph' });
    expect(prompt).toContain('MCP 步骤选型');
    expect(prompt).toContain('kind:"mcp"');
    expect(prompt).toContain('mcpServers');
    expect(prompt).toContain('allowCache 默认 false');
  });

  it('describeScopedStepMcpMount surfaces the current mounts and allowCache of the edited step', () => {
    const params = {
      scope: { kind: 'node', nodeId: 's1', mode: 'design' },
      graph: {
        graphId: 'g',
        version: 1,
        blackboardSchemaVersion: 1,
        nodes: [
          {
            id: 's1',
            nodeType: 'step',
            label: '自主检索',
            kind: 'skill',
            executionTier: 'agentic',
            skillRef: { skillId: 'writer', skillVersion: '1.0.0' },
            inputs: [],
            outputs: [],
            config: {},
            mcpServers: [{ serverId: 'srv-a', allowedTools: ['read'] }, { serverId: 'srv-b' }],
            allowCache: true,
          },
        ],
        edges: [],
      },
    } as unknown as PromptInput;
    const text = describeScopedStepMcpMount(params).join('\n');
    expect(text).toContain('srv-a[read]');
    expect(text).toContain('srv-b');
    expect(text).toContain('allowCache=true');
  });

  it('describeScopedStepMcpMount is empty for a step with no mount', () => {
    const params = {
      scope: { kind: 'node', nodeId: 's1', mode: 'design' },
      graph: {
        graphId: 'g',
        version: 1,
        blackboardSchemaVersion: 1,
        nodes: [
          {
            id: 's1',
            nodeType: 'step',
            label: 'writer',
            kind: 'skill',
            executionTier: 'agentic',
            skillRef: { skillId: 'writer', skillVersion: '1.0.0' },
            inputs: [],
            outputs: [],
            config: {},
          },
        ],
        edges: [],
      },
    } as unknown as PromptInput;
    expect(describeScopedStepMcpMount(params)).toEqual([]);
  });
});
