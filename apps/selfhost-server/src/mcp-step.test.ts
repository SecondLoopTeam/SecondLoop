import { describe, expect, it, vi } from 'vitest';
import type {
  ArtifactEnvelope,
  McpInvocationRequest,
  McpInvocationResult,
  NodeExecutionContext,
  StepNode,
} from '@secondloop/core';
import type { Dependencies } from './deps.js';
import { executeMcpStep } from './mcp-step.js';

/**
 * Issue #89 WP2: deterministic MCP step execution.
 *
 * Covers the interpolation of `{{param:key}}` / `{{env:KEY}}` into the argument object, the
 * result → artifact mapping (structured → json, text → text), the error path (isError and a
 * thrown adapter error both become a `failed` outcome with a Chinese, retryable message), and
 * that the item identity reaches the adapter (so #52 per-item concurrency works).
 */

function mcpStep(overrides: Partial<StepNode> = {}): StepNode {
  return {
    id: 's-mcp',
    nodeType: 'step',
    label: '拉取列表',
    kind: 'mcp',
    executionTier: 'fast',
    inputs: [{ slot: 'in', label: 'In', required: false, dataType: { media: 'json', cardinality: 'single' } }],
    outputs: [{ slot: 'out', label: 'Out', required: true, dataType: { media: 'json', cardinality: 'single' } }],
    config: {},
    mcp: { serverId: 'srv-1', toolName: 'list_items', arguments: { q: '{{param:company}}' } },
    ...overrides,
  };
}

function context(step: StepNode, blackboardEntries: Record<string, unknown> = {}): NodeExecutionContext {
  return {
    runId: 'run-1',
    graph: { graphId: 'g', version: 1, nodes: [], edges: [], blackboardSchemaVersion: 1 },
    blackboard: { version: 1, contentHash: 'bb', entries: blackboardEntries, assetUris: {} },
    attempt: 1,
    revisionInstructions: [],
    emit: async () => {},
    outputArtifact: {
      id: 'a-out',
      nodeType: 'artifact',
      label: 'Out',
      dataType: { media: 'json', cardinality: 'single' },
    },
    planned: {
      node: step,
      disposition: 'run',
      inputHash: 'hash-step',
      upstreamBySlot: new Map(),
      upstreamArtifacts: [],
      loopIteration: 0,
      effectiveConfig: {},
    },
  };
}

function harness(result: McpInvocationResult | (() => Promise<McpInvocationResult>), env?: unknown) {
  const call = vi.fn<(request: McpInvocationRequest) => Promise<McpInvocationResult>>(
    typeof result === 'function' ? result : async () => result,
  );
  const putObject = vi.fn(async (key: string) => `sl://local/${key}`);
  const deps = {
    config: { actorId: 'operator', workspaceId: 'ws-1', publicBaseUrl: 'http://127.0.0.1:3099', signingSecret: 'secret' },
    mcpExecution: { capabilities: () => ({ transports: ['stdio'], isolation: 'in-process-trusted' }), connect: vi.fn(), call, close: vi.fn() },
    storage: { putObject, readObject: vi.fn() },
    ...(env === undefined ? {} : { environment: env }),
  } as unknown as Dependencies;
  return { deps, call, putObject };
}

describe('executeMcpStep', () => {
  it('interpolates {{param:key}} into the arguments and maps structured output to json', async () => {
    const { deps, call } = harness({
      content: [{ type: 'text', text: 'ok' }],
      isError: false,
      structured: { items: [1, 2, 3] },
    });
    const outcome = await executeMcpStep(deps, context(mcpStep(), { company: 'Acme' }));
    expect(outcome.status).toBe('succeeded');
    expect(call).toHaveBeenCalledTimes(1);
    const request = call.mock.calls[0]?.[0]!;
    expect(request.arguments).toEqual({ q: 'Acme' });
    expect(request.workspaceId).toBe('ws-1');
    expect(request.serverId).toBe('srv-1');
    expect(request.toolName).toBe('list_items');
    const artifact = (outcome as { status: 'succeeded'; artifact: ArtifactEnvelope }).artifact;
    expect(artifact.type).toBe('json');
    expect(artifact.nodeId).toBe('a-out');
    expect(artifact.summary).toContain('items');
  });

  it('interpolates {{env:KEY}} through the three-layer environment resolution', async () => {
    const environment = {
      list: async () => [{ key: 'MY_TOKEN', kind: 'plain', filled: true }],
      resolveForRun: async () => [{ key: 'MY_TOKEN', kind: 'plain', value: 'secret-token' }],
    };
    const { deps, call } = harness(
      { content: [{ type: 'text', text: 'done' }], isError: false },
      environment,
    );
    const step = mcpStep({ mcp: { serverId: 'srv-1', toolName: 'list_items', arguments: { auth: '{{env:MY_TOKEN}}' } } });
    const outcome = await executeMcpStep(deps, context(step));
    expect(outcome.status).toBe('succeeded');
    expect(call.mock.calls[0]?.[0]?.arguments).toEqual({ auth: 'secret-token' });
  });

  it('carries the item identity to the adapter (for #52 per-item concurrency)', async () => {
    const { deps, call } = harness({ content: [{ type: 'text', text: 'x' }], isError: false });
    const base = context(mcpStep());
    await executeMcpStep(deps, { ...base, itemKey: 'item-7' });
    expect(call.mock.calls[0]?.[0]?.itemKey).toBe('item-7');
  });

  it('maps a plain text result to a text artifact when the port declares text', async () => {
    const { deps } = harness({ content: [{ type: 'text', text: 'hello world' }], isError: false });
    const step = mcpStep({
      outputs: [{ slot: 'out', label: 'Out', required: true, dataType: { media: 'text', cardinality: 'single' } }],
    });
    const outcome = await executeMcpStep(deps, context(step));
    expect(outcome.status).toBe('succeeded');
    expect((outcome as { status: 'succeeded'; artifact: ArtifactEnvelope }).artifact.type).toBe('text');
  });

  it('turns isError into a failed outcome with an actionable Chinese message', async () => {
    const { deps } = harness({
      content: [{ type: 'text', text: 'permission denied' }],
      isError: true,
    });
    const outcome = await executeMcpStep(deps, context(mcpStep()));
    expect(outcome.status).toBe('failed');
    expect((outcome as { error: string }).error).toContain('list_items');
    expect((outcome as { error: string }).error).toContain('permission denied');
    expect((outcome as { error: string }).error).toContain('重试');
  });

  it('passes a thrown adapter error through (never swallows it)', async () => {
    const { deps } = harness(async () => {
      throw new Error('MCP 服务器「Notion」已停用，请先在设置中心启用后再运行。');
    });
    const outcome = await executeMcpStep(deps, context(mcpStep()));
    expect(outcome.status).toBe('failed');
    expect((outcome as { error: string }).error).toContain('已停用');
  });

  it('fails cleanly when the step has no binding', async () => {
    const { deps } = harness({ content: [], isError: false });
    const outcome = await executeMcpStep(deps, context(mcpStep({ mcp: undefined })));
    expect(outcome.status).toBe('failed');
  });
});
