import { describe, expect, it } from 'vitest';
import type { GraphIR, StepNode } from '../contracts/index.js';
import { applyMutations, MutationError, newMcpStep } from './mutations.js';
import { validateGraph } from './topology.js';

/**
 * Issue #89: a deterministic MCP step stores its binding on the top-level `StepNode.mcp` field
 * only. These lock the mutation contract — creation, editing, validation and the ban on a
 * `config.mcp` double-write — so an unexecutable step can never be saved.
 */

function skillStep(): StepNode {
  return {
    id: 'step',
    nodeType: 'step',
    label: '整理',
    kind: 'skill',
    executionTier: 'agentic',
    skillRef: { skillId: 'tidy', skillVersion: '1.0.0' },
    inputs: [{ slot: 'in', label: 'in', required: true, dataType: { media: 'markdown', cardinality: 'single' } }],
    outputs: [{ slot: 'out', label: 'out', required: true, dataType: { media: 'markdown', cardinality: 'single' } }],
    config: {},
  };
}

function baseGraph(): GraphIR {
  return {
    graphId: 'g',
    version: 1,
    blackboardSchemaVersion: 1,
    nodes: [
      {
        id: 'entry',
        nodeType: 'artifact',
        label: '入口',
        dataType: { media: 'markdown', cardinality: 'single' },
        sourceInput: { value: 'x' },
      },
      skillStep(),
      { id: 'out', nodeType: 'artifact', label: '产物', dataType: { media: 'markdown', cardinality: 'single' } },
    ],
    edges: [
      { id: 'e1', source: 'entry', target: 'step', direction: 'artifact_to_step', slot: 'in', kind: 'data' },
      { id: 'e2', source: 'step', target: 'out', direction: 'step_to_artifact', slot: 'out', kind: 'data' },
    ],
  };
}

const binding = { serverId: 'srv-1', toolName: 'query_database', arguments: { database_id: '{{env:DB}}' } };

describe('newMcpStep', () => {
  it('builds a fast mcp step with a top-level binding and empty config', () => {
    const node = newMcpStep({ id: 'm', label: '检索', mcp: binding });
    expect(node.kind).toBe('mcp');
    expect(node.executionTier).toBe('fast');
    expect(node.mcp).toEqual(binding);
    expect(node.config).toEqual({});
    expect(node.skillRef).toBeUndefined();
  });
});

describe('applyMutations — MCP steps', () => {
  it('adds an mcp step carrying the top-level mcp binding (no skillRef/lightSpec)', () => {
    const node = { ...newMcpStep({ id: 'm', label: '检索', mcp: binding }) };
    const { graph, diff } = applyMutations(
      baseGraph(),
      [{ kind: 'addStep', node }],
      { validate: false },
    );
    const added = graph.nodes.find((candidate) => candidate.id === 'm') as StepNode;
    expect(added.kind).toBe('mcp');
    expect(added.mcp).toEqual(binding);
    expect(added.skillRef).toBeUndefined();
    expect(added.lightSpec).toBeUndefined();
    expect(diff.addedNodes.map((candidate) => candidate.id)).toContain('m');
  });

  it('rejects an mcp step whose binding lacks a toolName', () => {
    const node = newMcpStep({ id: 'm', label: '检索', mcp: binding });
    expect(() =>
      applyMutations(
        baseGraph(),
        [{ kind: 'addStep', node: { ...node, mcp: { serverId: 'srv-1', toolName: '', arguments: {} } } }],
        { validate: false },
      ),
    ).toThrow(/toolName/);
  });

  it('rejects a config.mcp double-write on addStep', () => {
    const node = { ...newMcpStep({ id: 'm', label: '检索', mcp: binding }), config: { mcp: { serverId: 'x' } } };
    expect(() =>
      applyMutations(baseGraph(), [{ kind: 'addStep', node }], { validate: false }),
    ).toThrow(MutationError);
  });

  it('converts a skill step to mcp via updateStep patch.mcp and drops the skillRef', () => {
    const { graph } = applyMutations(
      baseGraph(),
      [{ kind: 'updateStep', nodeId: 'step', patch: { mcp: binding } }],
      { validate: false },
    );
    const after = graph.nodes.find((candidate) => candidate.id === 'step') as StepNode;
    expect(after.kind).toBe('mcp');
    expect(after.mcp).toEqual(binding);
    expect(after.skillRef).toBeUndefined();
    expect(after.executionTier).toBe('fast');
  });

  it('rejects a config.mcp double-write on updateStep', () => {
    expect(() =>
      applyMutations(
        baseGraph(),
        [{ kind: 'updateStep', nodeId: 'step', patch: { config: { mcp: {} } } }],
        { validate: false },
      ),
    ).toThrow(/config\.mcp/);
  });

  it('rejects a non-object arguments map', () => {
    expect(() =>
      applyMutations(
        baseGraph(),
        [
          {
            kind: 'updateStep',
            nodeId: 'step',
            patch: { mcp: { serverId: 's', toolName: 't', arguments: [] as unknown as Record<string, unknown> } },
          },
        ],
        { validate: false },
      ),
    ).toThrow(/arguments/);
  });
});

describe('validateGraph — MCP topology', () => {
  function graphWith(mcpStep: StepNode): GraphIR {
    return {
      ...baseGraph(),
      nodes: [
        baseGraph().nodes[0]!,
        { ...baseGraph().nodes[1]!, ...mcpStep },
        baseGraph().nodes[2]!,
      ],
    };
  }

  it('flags an mcp step with no binding exactly once', () => {
    const step = { ...skillStep(), kind: 'mcp' as const, skillRef: undefined };
    const issues = validateGraph(graphWith(step));
    expect(issues.filter((issue) => issue.code === 'mcp_step_without_binding')).toHaveLength(1);
  });

  it('flags a config.mcp double-write', () => {
    const step = {
      ...skillStep(),
      kind: 'mcp' as const,
      skillRef: undefined,
      mcp: binding,
      config: { mcp: {} },
    };
    const issues = validateGraph(graphWith(step));
    expect(issues.some((issue) => issue.code === 'mcp_step_config_duplicate')).toBe(true);
  });

  it('accepts an mcp step with a complete binding', () => {
    const step = { ...skillStep(), kind: 'mcp' as const, skillRef: undefined, mcp: binding };
    const issues = validateGraph(graphWith(step));
    expect(issues.some((issue) => issue.code === 'mcp_step_without_binding')).toBe(false);
    expect(issues.some((issue) => issue.code === 'mcp_step_config_duplicate')).toBe(false);
  });
});

/**
 * Issue #93: a `kind:'skill'` step may dynamically mount MCP servers on the top-level
 * `mcpServers` field, plus an execution-time `allowCache` switch. Both are written only through
 * `updateStep`, and are mutually exclusive with a deterministic `mcp` binding.
 */
describe('applyMutations — dynamic mcpServers / allowCache (Issue #93)', () => {
  it('writes mcpServers onto a skill step, normalising serverId and allowedTools', () => {
    const { graph } = applyMutations(
      baseGraph(),
      [
        {
          kind: 'updateStep',
          nodeId: 'step',
          patch: {
            mcpServers: [
              { serverId: ' srv-a ' },
              { serverId: 'srv-b', allowedTools: ['read', 'write'] },
            ],
          },
        },
      ],
      { validate: false },
    );
    const after = graph.nodes.find((candidate) => candidate.id === 'step') as StepNode;
    expect(after.kind).toBe('skill');
    expect(after.mcpServers).toEqual([
      { serverId: 'srv-a' },
      { serverId: 'srv-b', allowedTools: ['read', 'write'] },
    ]);
  });

  it('writes allowCache onto the step', () => {
    const { graph } = applyMutations(
      baseGraph(),
      [{ kind: 'updateStep', nodeId: 'step', patch: { allowCache: true } }],
      { validate: false },
    );
    const after = graph.nodes.find((candidate) => candidate.id === 'step') as StepNode;
    expect(after.allowCache).toBe(true);
  });

  it('rejects mcpServers on a kind:"mcp" step', () => {
    expect(() =>
      applyMutations(
        baseGraph(),
        [
          { kind: 'updateStep', nodeId: 'step', patch: { mcp: binding } },
          { kind: 'updateStep', nodeId: 'step', patch: { mcpServers: [{ serverId: 'srv-a' }] } },
        ],
        { validate: false },
      ),
    ).toThrow(/mcpServers/);
  });

  it('rejects a patch that supplies both mcp and mcpServers', () => {
    expect(() =>
      applyMutations(
        baseGraph(),
        [
          {
            kind: 'updateStep',
            nodeId: 'step',
            patch: { mcp: binding, mcpServers: [{ serverId: 'srv-a' }] },
          },
        ],
        { validate: false },
      ),
    ).toThrow(/互斥/);
  });

  it('converting a mounted skill step to mcp drops the carry-over mcpServers', () => {
    const { graph } = applyMutations(
      baseGraph(),
      [
        { kind: 'updateStep', nodeId: 'step', patch: { mcpServers: [{ serverId: 'srv-a' }] } },
        { kind: 'updateStep', nodeId: 'step', patch: { mcp: binding } },
      ],
      { validate: false },
    );
    const after = graph.nodes.find((candidate) => candidate.id === 'step') as StepNode;
    expect(after.kind).toBe('mcp');
    expect(after.mcpServers).toBeUndefined();
  });

  it('rejects a malformed mcpServers entry (empty serverId)', () => {
    expect(() =>
      applyMutations(
        baseGraph(),
        [{ kind: 'updateStep', nodeId: 'step', patch: { mcpServers: [{ serverId: '  ' }] } }],
        { validate: false },
      ),
    ).toThrow(/serverId/);
  });
});

describe('applyMutations — addStep MCP invariants (Issue #93 review P1-1)', () => {
  it('adds a skill step with mcpServers, normalising serverId and allowedTools', () => {
    const node: StepNode = {
      ...skillStep(),
      id: 'mounted',
      mcpServers: [
        { serverId: ' srv-a ' },
        { serverId: 'srv-b', allowedTools: [' read '] },
      ],
    };
    const { graph } = applyMutations(baseGraph(), [{ kind: 'addStep', node }], { validate: false });
    const added = graph.nodes.find((candidate) => candidate.id === 'mounted') as StepNode;
    expect(added.mcpServers).toEqual([
      { serverId: 'srv-a' },
      { serverId: 'srv-b', allowedTools: ['read'] },
    ]);
  });

  it('rejects an addStep that mounts the same server twice', () => {
    const node: StepNode = {
      ...skillStep(),
      id: 'mounted',
      mcpServers: [{ serverId: 'srv-a' }, { serverId: 'srv-a' }],
    };
    expect(() =>
      applyMutations(baseGraph(), [{ kind: 'addStep', node }], { validate: false }),
    ).toThrow(/重复挂载/);
  });

  it('rejects an addStep mounting a server with an empty serverId', () => {
    const node: StepNode = {
      ...skillStep(),
      id: 'mounted',
      mcpServers: [{ serverId: '  ' }],
    };
    expect(() =>
      applyMutations(baseGraph(), [{ kind: 'addStep', node }], { validate: false }),
    ).toThrow(/serverId/);
  });

  it('rejects an addStep mounting a server with an illegal allowedTools entry', () => {
    const node: StepNode = {
      ...skillStep(),
      id: 'mounted',
      mcpServers: [{ serverId: 'srv-a', allowedTools: [' '] }],
    };
    expect(() =>
      applyMutations(baseGraph(), [{ kind: 'addStep', node }], { validate: false }),
    ).toThrow(/allowedTools/);
  });

  it('rejects an addStep (kind:"mcp") that also carries mcpServers', () => {
    const node: StepNode = {
      ...newMcpStep({ id: 'm', label: '检索', mcp: binding }),
      mcpServers: [{ serverId: 'srv-a' }],
    };
    expect(() =>
      applyMutations(baseGraph(), [{ kind: 'addStep', node }], { validate: false }),
    ).toThrow(/mcpServers/);
  });

  it('rejects an addStep (kind:"skill") that also carries a top-level mcp binding', () => {
    const node: StepNode = { ...skillStep(), id: 'mounted', mcp: binding };
    expect(() =>
      applyMutations(baseGraph(), [{ kind: 'addStep', node }], { validate: false }),
    ).toThrow(/mcp/);
  });

  it('rejects mcpServers on an addStep whose kind is not "skill"', () => {
    const node: StepNode = {
      ...skillStep(),
      id: 'light',
      kind: 'light',
      skillRef: undefined,
      lightSpec: { mode: 'inline_prompt', prompt: '整理' },
      mcpServers: [{ serverId: 'srv-a' }],
    };
    expect(() =>
      applyMutations(baseGraph(), [{ kind: 'addStep', node }], { validate: false }),
    ).toThrow(/mcpServers/);
  });

  it('rejects a config.mcpServers double-write on addStep', () => {
    const node: StepNode = {
      ...skillStep(),
      id: 'mounted',
      config: { mcpServers: [{ serverId: 'srv-a' }] },
    };
    expect(() =>
      applyMutations(baseGraph(), [{ kind: 'addStep', node }], { validate: false }),
    ).toThrow(/config\.mcpServers/);
  });

  it('rejects a config.allowCache double-write on addStep', () => {
    const node: StepNode = { ...skillStep(), id: 'mounted', config: { allowCache: true } };
    expect(() =>
      applyMutations(baseGraph(), [{ kind: 'addStep', node }], { validate: false }),
    ).toThrow(/config\.allowCache/);
  });

  it('rejects a config.mcpServers / config.allowCache double-write on updateStep', () => {
    expect(() =>
      applyMutations(
        baseGraph(),
        [{ kind: 'updateStep', nodeId: 'step', patch: { config: { mcpServers: [] } } }],
        { validate: false },
      ),
    ).toThrow(/config\.mcpServers/);
    expect(() =>
      applyMutations(
        baseGraph(),
        [{ kind: 'updateStep', nodeId: 'step', patch: { config: { allowCache: true } } }],
        { validate: false },
      ),
    ).toThrow(/config\.allowCache/);
  });
});
