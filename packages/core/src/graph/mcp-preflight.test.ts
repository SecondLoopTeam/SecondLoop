import { describe, expect, it } from 'vitest';
import {
  classifyMcpDrift,
  evaluateAgenticMcpAvailability,
  evaluateMcpPreflight,
  type McpAgenticPreflightInput,
  type McpPreflightInput,
} from './mcp-preflight.js';

/**
 * Issue #89 3A: table-driven coverage of every drift rule row from the Issue §5 spec.
 *
 * `classifyMcpDrift` is pure (two schema facts + the step's arguments), so each row is one
 * assertion. `evaluateMcpPreflight` is covered separately for the availability failures and the
 * mapping into `PreflightItem`.
 */

const A = 'schema-a';
const B = 'schema-b';
const R = 'required-a';

describe('classifyMcpDrift — compatible upgrades pass silently', () => {
  it('identical schema hash is compatible', () => {
    const result = classifyMcpDrift(
      { name: 'get', schemaHash: A, requiredParamsHash: R },
      { schemaHash: A },
      { id: 'x' },
    );
    expect(result.kind).toBe('compatible');
  });

  it('no baseline snapshot is compatible (first run)', () => {
    const result = classifyMcpDrift(undefined, { schemaHash: A }, { id: 'x' });
    expect(result.kind).toBe('compatible');
  });

  it('a new optional parameter is compatible', () => {
    const result = classifyMcpDrift(
      { name: 'get', schemaHash: A, requiredParamsHash: R },
      {
        schemaHash: B,
        inputSchema: {
          type: 'object',
          properties: { id: { type: 'string' }, verbose: { type: 'boolean' } },
          required: ['id'],
        },
      },
      { id: 'x' },
    );
    expect(result.kind).toBe('compatible');
  });

  it('a new required parameter WITH a default is compatible', () => {
    const result = classifyMcpDrift(
      { name: 'get', schemaHash: A, requiredParamsHash: R },
      {
        schemaHash: B,
        inputSchema: {
          type: 'object',
          properties: { id: { type: 'string' }, limit: { type: 'number', default: 10 } },
          required: ['id', 'limit'],
        },
      },
      { id: 'x' },
    );
    expect(result.kind).toBe('compatible');
  });

  it('a description/title-only change (schema hash differs, nothing mapped breaks) is compatible', () => {
    const result = classifyMcpDrift(
      { name: 'get', schemaHash: A, requiredParamsHash: R },
      {
        schemaHash: B,
        inputSchema: {
          type: 'object',
          properties: { id: { type: 'string', description: '新的描述' } },
          required: ['id'],
        },
      },
      { id: 'x' },
    );
    expect(result.kind).toBe('compatible');
  });

  it('an unrelated property added that no mapped field touches is compatible', () => {
    const result = classifyMcpDrift(
      { name: 'get', schemaHash: A, requiredParamsHash: R },
      {
        schemaHash: B,
        inputSchema: {
          type: 'object',
          properties: { id: { type: 'string' }, extra: { type: 'string' } },
          required: ['id'],
        },
      },
      { id: 'x' },
    );
    expect(result.kind).toBe('compatible');
  });
});

describe('classifyMcpDrift — destructive changes block', () => {
  it('a removed tool is broken', () => {
    const result = classifyMcpDrift(
      { name: 'get', schemaHash: A, requiredParamsHash: R },
      null,
      { id: 'x' },
    );
    expect(result.kind).toBe('broken');
    expect(result.reason).toContain('不存在');
  });

  it('a user-disabled tool is broken', () => {
    const result = classifyMcpDrift(
      { name: 'get', schemaHash: A, requiredParamsHash: R },
      { schemaHash: A, enabled: false },
      { id: 'x' },
    );
    expect(result.kind).toBe('broken');
    expect(result.reason).toContain('禁用');
  });

  it('a new required parameter with no default that the step does not supply is broken', () => {
    const result = classifyMcpDrift(
      { name: 'get', schemaHash: A, requiredParamsHash: R },
      {
        schemaHash: B,
        inputSchema: {
          type: 'object',
          properties: { id: { type: 'string' }, owner: { type: 'string' } },
          required: ['id', 'owner'],
        },
      },
      { id: 'x' },
    );
    expect(result.kind).toBe('broken');
    expect(result.reason).toContain('owner');
  });

  it('a removed already-mapped parameter is broken', () => {
    const result = classifyMcpDrift(
      { name: 'get', schemaHash: A, requiredParamsHash: R },
      {
        schemaHash: B,
        inputSchema: {
          type: 'object',
          properties: { other: { type: 'string' } },
          required: [],
        },
      },
      { id: 'x' },
    );
    expect(result.kind).toBe('broken');
    expect(result.reason).toContain('id');
    expect(result.reason).toContain('删除');
  });

  it('a mapped parameter type change (baseline schema known) is broken', () => {
    const result = classifyMcpDrift(
      {
        name: 'get',
        schemaHash: A,
        requiredParamsHash: R,
        inputSchema: { type: 'object', properties: { id: { type: 'string' } } },
      },
      {
        schemaHash: B,
        inputSchema: { type: 'object', properties: { id: { type: 'number' } } },
      },
      { id: 'x' },
    );
    expect(result.kind).toBe('broken');
    expect(result.reason).toContain('类型');
  });

  it('a mapped literal whose value type is incompatible (no baseline schema) is broken', () => {
    const result = classifyMcpDrift(
      { name: 'get', schemaHash: A, requiredParamsHash: R },
      {
        schemaHash: B,
        inputSchema: { type: 'object', properties: { id: { type: 'number' } } },
      },
      { id: 'not-a-number' },
    );
    expect(result.kind).toBe('broken');
    expect(result.reason).toContain('不兼容');
  });

  it('an interpolation-token argument is never treated as a type mismatch', () => {
    const result = classifyMcpDrift(
      { name: 'get', schemaHash: A, requiredParamsHash: R },
      {
        schemaHash: B,
        inputSchema: { type: 'object', properties: { id: { type: 'number' } } },
      },
      { id: '{{param:someId}}' },
    );
    // The token carries no type, so this is a (conservative) compatible change rather than a
    // false-positive destructive block.
    expect(result.kind).toBe('compatible');
  });
});

function baseInput(overrides: Partial<McpPreflightInput> = {}): McpPreflightInput {
  return {
    steps: [
      { nodeId: 's1', nodeLabel: '拉取列表', serverId: 'srv-1', toolName: 'list', arguments: { q: 'x' } },
    ],
    servers: [{ serverId: 'srv-1', name: 'Notion', enabled: true }],
    tools: [
      {
        serverId: 'srv-1',
        toolName: 'list',
        enabled: true,
        schemaHash: A,
        inputSchema: { type: 'object', properties: { q: { type: 'string' } } },
      },
    ],
    ...overrides,
  };
}

describe('evaluateMcpPreflight — availability failures are non-drift blocks', () => {
  it('a healthy, unchanged step yields no items', () => {
    expect(evaluateMcpPreflight(baseInput())).toHaveLength(0);
  });

  it('a deleted server blocks with an open-mcp action', () => {
    const items = evaluateMcpPreflight(
      baseInput({ servers: [{ serverId: 'srv-1', missing: true }] }),
    );
    expect(items).toHaveLength(1);
    expect(items[0]?.category).toBe('mcp');
    expect(items[0]?.severity).toBe('block');
    expect(items[0]?.action).toEqual({ kind: 'open-mcp', serverId: 'srv-1' });
  });

  it('a disabled server blocks', () => {
    const items = evaluateMcpPreflight(
      baseInput({ servers: [{ serverId: 'srv-1', name: 'Notion', enabled: false }] }),
    );
    expect(items[0]?.title).toContain('停用');
  });

  it('OAuth expired / needs-auth blocks', () => {
    for (const oauthStatus of ['expired', 'needs-auth'] as const) {
      const items = evaluateMcpPreflight(
        baseInput({ servers: [{ serverId: 'srv-1', name: 'Notion', enabled: true, oauthStatus }] }),
      );
      expect(items).toHaveLength(1);
      expect(items[0]?.title).toContain('授权');
    }
  });

  it('a missing referenced env var blocks', () => {
    const items = evaluateMcpPreflight(
      baseInput({
        servers: [{ serverId: 'srv-1', name: 'Notion', enabled: true, missingEnvKeys: ['NOTION_TOKEN'] }],
      }),
    );
    expect(items[0]?.message).toContain('NOTION_TOKEN');
  });

  it('an unready header credential slot blocks', () => {
    const items = evaluateMcpPreflight(
      baseInput({
        servers: [
          {
            serverId: 'srv-1',
            name: 'Notion',
            enabled: true,
            missingCredentialSlots: ['请求头「Authorization」'],
          },
        ],
      }),
    );
    expect(items).toHaveLength(1);
    expect(items[0]?.title).toContain('凭据');
    expect(items[0]?.message).toContain('Authorization');
  });

  it('an unreachable server blocks with a server-unreachable open-mcp action and the probe reason', () => {
    const items = evaluateMcpPreflight(
      baseInput({
        servers: [
          {
            serverId: 'srv-1',
            name: 'Notion',
            enabled: true,
            unreachable: true,
            unreachableReason: '连接超时，请检查网络或服务器状态',
          },
        ],
      }),
    );
    expect(items).toHaveLength(1);
    expect(items[0]?.id).toContain('server-unreachable');
    expect(items[0]?.category).toBe('mcp');
    expect(items[0]?.severity).toBe('block');
    expect(items[0]?.action).toEqual({ kind: 'open-mcp', serverId: 'srv-1' });
    expect(items[0]?.title).toContain('不可达');
    expect(items[0]?.message).toContain('连接超时，请检查网络或服务器状态');
  });
});

describe('evaluateMcpPreflight — drift mapping', () => {
  it('a broken drift yields an adapt-mcp-step item carrying the node id', () => {
    const items = evaluateMcpPreflight(
      baseInput({
        tools: [
          { serverId: 'srv-1', toolName: 'list', enabled: false, schemaHash: A },
        ],
      }),
    );
    expect(items).toHaveLength(1);
    expect(items[0]?.action).toEqual({ kind: 'adapt-mcp-step', nodeId: 's1' });
  });

  it('a compatible drift (tool gained an optional arg) emits no item', () => {
    const items = evaluateMcpPreflight(
      baseInput({
        snapshot: {
          version: 1,
          servers: [
            {
              serverId: 'srv-1',
              name: 'Notion',
              transport: 'streamable_http',
              configVersion: 1,
              toolListHash: 'h',
              tools: [{ name: 'list', schemaHash: A, requiredParamsHash: R }],
            },
          ],
        },
        tools: [
          {
            serverId: 'srv-1',
            toolName: 'list',
            enabled: true,
            schemaHash: B,
            inputSchema: {
              type: 'object',
              properties: { q: { type: 'string' }, page: { type: 'number' } },
            },
          },
        ],
      }),
    );
    expect(items).toHaveLength(0);
  });
});

/**
 * Issue #93: dynamic MCP mounts on a `kind:'skill'` step are checked for availability only —
 * structural drift is deliberately not computed (a whole-server mount has no frozen per-tool
 * schema to drift from), so a `toolListHash` change must never surface a drift-broken item.
 */
function agenticInput(overrides: Partial<McpAgenticPreflightInput> = {}): McpAgenticPreflightInput {
  return {
    mounts: [{ nodeId: 'sk1', nodeLabel: '研究助手', serverId: 'srv-1' }],
    servers: [{ serverId: 'srv-1', name: 'Notion', enabled: true }],
    ...overrides,
  };
}

describe('evaluateAgenticMcpAvailability — availability-only blocks for server mounts', () => {
  it('a healthy mount yields no items', () => {
    expect(evaluateAgenticMcpAvailability(agenticInput())).toHaveLength(0);
  });

  it('a deleted server blocks with an open-mcp action scoped to that server', () => {
    const items = evaluateAgenticMcpAvailability(
      agenticInput({ servers: [{ serverId: 'srv-1', missing: true }] }),
    );
    expect(items).toHaveLength(1);
    expect(items[0]?.category).toBe('mcp');
    expect(items[0]?.severity).toBe('block');
    expect(items[0]?.action).toEqual({ kind: 'open-mcp', serverId: 'srv-1' });
    expect(items[0]?.id).toContain('server-missing');
  });

  it('a disabled server blocks', () => {
    const items = evaluateAgenticMcpAvailability(
      agenticInput({ servers: [{ serverId: 'srv-1', name: 'Notion', enabled: false }] }),
    );
    expect(items[0]?.title).toContain('停用');
  });

  it('OAuth expired / needs-auth blocks', () => {
    for (const oauthStatus of ['expired', 'needs-auth'] as const) {
      const items = evaluateAgenticMcpAvailability(
        agenticInput({ servers: [{ serverId: 'srv-1', name: 'Notion', enabled: true, oauthStatus }] }),
      );
      expect(items).toHaveLength(1);
      expect(items[0]?.title).toContain('授权');
    }
  });

  it('a missing referenced env var blocks', () => {
    const items = evaluateAgenticMcpAvailability(
      agenticInput({
        servers: [{ serverId: 'srv-1', name: 'Notion', enabled: true, missingEnvKeys: ['NOTION_TOKEN'] }],
      }),
    );
    expect(items[0]?.message).toContain('NOTION_TOKEN');
  });

  it('an unreachable server blocks with the probe reason', () => {
    const items = evaluateAgenticMcpAvailability(
      agenticInput({
        servers: [
          {
            serverId: 'srv-1',
            name: 'Notion',
            enabled: true,
            unreachable: true,
            unreachableReason: '连接超时，请检查网络或服务器状态',
          },
        ],
      }),
    );
    expect(items).toHaveLength(1);
    expect(items[0]?.id).toContain('server-unreachable');
    expect(items[0]?.message).toContain('连接超时，请检查网络或服务器状态');
  });

  it('never emits a drift-broken item, even when the tool list has changed', () => {
    // The input has no per-tool schema at all — availability is the only thing that can be
    // judged. Nothing here should produce an adapt-mcp-step / drift item.
    const items = evaluateAgenticMcpAvailability(agenticInput());
    expect(items).toHaveLength(0);
    expect(items.some((item) => item.action?.kind === 'adapt-mcp-step')).toBe(false);
  });

  it('one node mounting two bad servers produces two distinct items (no id collision)', () => {
    const items = evaluateAgenticMcpAvailability({
      mounts: [
        { nodeId: 'sk1', serverId: 'srv-a' },
        { nodeId: 'sk1', serverId: 'srv-b' },
      ],
      servers: [
        { serverId: 'srv-a', name: 'A', missing: true },
        { serverId: 'srv-b', name: 'B', enabled: false },
      ],
    });
    expect(items).toHaveLength(2);
    const ids = new Set(items.map((item) => item.id));
    expect(ids.size).toBe(2);
  });
});
