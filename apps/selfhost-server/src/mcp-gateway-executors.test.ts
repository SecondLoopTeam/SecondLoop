import { describe, expect, it, vi } from 'vitest';
import type { NodeExecutionContext, StepNode } from '@secondloop/core';
import type { Dependencies } from './deps.js';
import { startSandboxStep } from './executors.js';

/**
 * Issue #93: `maybeIssueMcpGateway` mints a job-scoped gateway token only for a `kind:'skill'`
 * step that mounts at least one MCP server, and threads the URL + token onto the sandbox
 * dispatch payload (which the adapter turns into `SECONDLOOP_MCP_GATEWAY_URL/TOKEN`). Every other
 * step's payload stays unchanged.
 */
function skillStep(mcpServers?: StepNode['mcpServers']): StepNode {
  return {
    id: 's-skill',
    nodeType: 'step',
    label: 'Analyse with MCP',
    kind: 'skill',
    executionTier: 'agentic',
    skillRef: { skillId: 'mcp-analyst', skillVersion: '1.0.0' },
    inputs: [],
    outputs: [
      { slot: 'out', label: 'Out', required: true, dataType: { media: 'json', cardinality: 'single' } },
    ],
    config: {},
    ...(mcpServers === undefined ? {} : { mcpServers }),
  };
}

function context(node: StepNode, overrides: { itemKey?: string; attempt?: number } = {}): NodeExecutionContext {
  return {
    runId: 'run-1',
    graph: { graphId: 'g', version: 1, nodes: [], edges: [], blackboardSchemaVersion: 1 },
    blackboard: { version: 1, contentHash: 'bb', entries: {}, assetUris: {} },
    attempt: overrides.attempt ?? 1,
    revisionInstructions: [],
    emit: async () => {},
    ...(overrides.itemKey === undefined ? {} : { itemKey: overrides.itemKey }),
    outputArtifact: {
      id: 'a-out',
      nodeType: 'artifact',
      label: 'Out',
      dataType: { media: 'json', cardinality: 'single' },
    },
    planned: {
      node,
      disposition: 'run',
      inputHash: 'hash-step',
      upstreamBySlot: new Map(),
      upstreamArtifacts: [],
      loopIteration: 0,
      effectiveConfig: {},
    },
  };
}

function harness() {
  const dispatchSkillJob = vi.fn(async (_params: unknown) => ({ jobId: 'job-1' }));
  const issueToken = vi.fn((_claims: unknown) => ({
    token: 'issued-cred-1',
    expiresAt: new Date(Date.now() + 600_000).toISOString(),
  }));
  const deps = {
    config: {
      actorId: 'operator',
      workspaceId: 'ws-1',
      publicBaseUrl: 'http://127.0.0.1:3099/',
      signingSecret: 'secret',
    },
    sandbox: { dispatchSkillJob },
    repository: { recordActiveJob: vi.fn(async () => {}), clearActiveJob: vi.fn(async () => {}) },
    llmGateway: { issueSandboxProxyToken: async () => 'llm-token' },
    mcpGateway: { issueToken },
  } as unknown as Dependencies;
  return { deps, dispatchSkillJob, issueToken };
}

function payloadOf(dispatchSkillJob: ReturnType<typeof vi.fn>): Record<string, unknown> {
  return dispatchSkillJob.mock.calls[0]?.[0] as unknown as Record<string, unknown>;
}

describe('maybeIssueMcpGateway wiring via startSandboxStep', () => {
  it('issues a token scoped to the step mounts and threads URL + token onto the dispatch', async () => {
    const { deps, dispatchSkillJob, issueToken } = harness();
    await startSandboxStep(
      deps,
      context(skillStep([{ serverId: 'srv-a' }, { serverId: 'srv-b', allowedTools: ['read'] }])),
    );

    expect(issueToken).toHaveBeenCalledTimes(1);
    const claims = issueToken.mock.calls[0]?.[0] as {
      runId: string;
      nodeId: string;
      attempt: number;
      servers: Array<{ serverId: string; allowedTools?: string[] }>;
      expiresAtSec: number;
    };
    expect(claims.runId).toBe('run-1');
    expect(claims.nodeId).toBe('s-skill');
    expect(claims.attempt).toBe(1);
    expect(claims.servers).toEqual([{ serverId: 'srv-a' }, { serverId: 'srv-b', allowedTools: ['read'] }]);
    expect(claims.expiresAtSec).toBeGreaterThan(Math.floor(Date.now() / 1000));

    const payload = payloadOf(dispatchSkillJob);
    expect(payload['mcpGatewayUrl']).toBe('http://127.0.0.1:3099/api/mcp/gateway');
    expect(payload['mcpGatewayToken']).toBe('issued-cred-1');
  });

  it('carries the per-item identity onto the token', async () => {
    const { deps, issueToken } = harness();
    await startSandboxStep(
      deps,
      context(skillStep([{ serverId: 'srv-a' }]), { itemKey: 'item-7', attempt: 3 }),
    );
    const claims = issueToken.mock.calls[0]?.[0] as { itemKey?: string; attempt: number };
    expect(claims.itemKey).toBe('item-7');
    expect(claims.attempt).toBe(3);
  });

  it('issues nothing for a skill step without mounts and leaves the payload unchanged', async () => {
    const { deps, dispatchSkillJob, issueToken } = harness();
    await startSandboxStep(deps, context(skillStep()));
    expect(issueToken).not.toHaveBeenCalled();
    const payload = payloadOf(dispatchSkillJob);
    expect(payload['mcpGatewayUrl']).toBeUndefined();
    expect(payload['mcpGatewayToken']).toBeUndefined();
  });

  it('issues nothing for a non-skill (deterministic mcp) step', async () => {
    const { deps, issueToken } = harness();
    const node: StepNode = {
      ...skillStep([{ serverId: 'srv-a' }]),
      kind: 'mcp',
      skillRef: undefined,
      mcp: { serverId: 'srv-a', toolName: 'read', arguments: {} },
    };
    await startSandboxStep(deps, context(node));
    expect(issueToken).not.toHaveBeenCalled();
  });
});
