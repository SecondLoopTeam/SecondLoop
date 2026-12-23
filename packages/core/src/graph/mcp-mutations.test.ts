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
