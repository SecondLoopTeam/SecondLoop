import { describe, expect, it } from 'vitest';
import type { GraphDiff, GraphIR, StepNode } from '@secondloop/core';
import { graphToFlow } from './graph-to-flow.js';
import type { StepFlowData } from './graph-to-flow.js';
import { describeDiffDetail } from './diff-detail.js';
import { SOURCE_BADGE, SOURCE_LABEL, sourceOf, stepSource } from './skill-variant.js';

/**
 * Issue #89 canvas presentation: a deterministic MCP step reads as `kind: 'mcp'` with its
 * server + tool visible, its source label/badge is "MCP", and a diff names a binding change.
 */

function mcpStep(overrides: Partial<StepNode> = {}): StepNode {
  return {
    id: 'mcp-1',
    nodeType: 'step',
    label: '检索 Notion 需求库',
    kind: 'mcp',
    executionTier: 'fast',
    mcp: { serverId: 'srv-notion', toolName: 'query_database', arguments: {} },
    inputs: [{ slot: 'in', label: 'in', required: true, dataType: { media: 'markdown', cardinality: 'single' } }],
    outputs: [{ slot: 'out', label: 'out', required: true, dataType: { media: 'json', cardinality: 'list' } }],
    config: {},
    ...overrides,
  };
}

describe('graphToFlow — MCP step', () => {
  it('carries the mcp server/tool onto the flow data and resolves the server display name', () => {
    const graph: GraphIR = {
      graphId: 'g',
      version: 1,
      blackboardSchemaVersion: 1,
      nodes: [
        {
          id: 'entry',
          nodeType: 'artifact',
          label: '入口',
          dataType: { media: 'markdown', cardinality: 'single' },
        },
        mcpStep(),
      ],
      edges: [
        {
          id: 'e1',
          source: 'entry',
          target: 'mcp-1',
          direction: 'artifact_to_step',
          slot: 'in',
          kind: 'data',
        },
      ],
    };
    const { nodes } = graphToFlow(graph, {}, { mcpServerNames: { 'srv-notion': 'Notion 官方 MCP' } });
    const data = nodes.find((node) => node.id === 'mcp-1')?.data as StepFlowData;
    expect(data.kind).toBe('mcp');
    expect(data.mcpServerId).toBe('srv-notion');
    expect(data.mcpServerName).toBe('Notion 官方 MCP');
    expect(data.mcpToolName).toBe('query_database');
  });

  it('falls back to the raw server id when no display name is supplied', () => {
    const graph: GraphIR = {
      graphId: 'g',
      version: 1,
      blackboardSchemaVersion: 1,
      nodes: [
        { id: 'entry', nodeType: 'artifact', label: '入口', dataType: { media: 'markdown', cardinality: 'single' } },
        mcpStep(),
      ],
      edges: [
        { id: 'e1', source: 'entry', target: 'mcp-1', direction: 'artifact_to_step', slot: 'in', kind: 'data' },
      ],
    };
    const { nodes } = graphToFlow(graph, {});
    const data = nodes.find((node) => node.id === 'mcp-1')?.data as StepFlowData;
    expect(data.mcpServerName).toBe('srv-notion');
  });
});

describe('graphToFlow — skill step mounted MCP servers', () => {
  function skillStep(mcpServers: StepNode['mcpServers']): StepNode {
    return {
      id: 'skill-1',
      nodeType: 'step',
      label: '跨源客户反馈调研与建单',
      kind: 'skill',
      executionTier: 'agentic',
      skillRef: { skillId: 'feedback-research', skillVersion: '1' },
      ...(mcpServers === undefined ? {} : { mcpServers }),
      inputs: [{ slot: 'in', label: 'in', required: true, dataType: { media: 'markdown', cardinality: 'single' } }],
      outputs: [{ slot: 'out', label: 'out', required: true, dataType: { media: 'json', cardinality: 'list' } }],
      config: {},
    };
  }

  function graphWith(node: StepNode): GraphIR {
    return {
      graphId: 'g',
      version: 1,
      blackboardSchemaVersion: 1,
      nodes: [
        { id: 'entry', nodeType: 'artifact', label: '入口', dataType: { media: 'markdown', cardinality: 'single' } },
        node,
      ],
      edges: [
        { id: 'e1', source: 'entry', target: node.id, direction: 'artifact_to_step', slot: 'in', kind: 'data' },
      ],
    };
  }

  it('passes mounted servers with display names resolved from the catalogue map', () => {
    const { nodes } = graphToFlow(
      graphWith(
        skillStep([
          { serverId: 'srv-notion' },
          { serverId: 'srv-github', allowedTools: ['search_issues'] },
        ]),
      ),
      {},
      {
        mcpServerNames: {
          'srv-notion': 'Notion 官方 MCP',
          'srv-github': 'GitHub 本地 MCP',
        },
      },
    );
    const data = nodes.find((node) => node.id === 'skill-1')?.data as StepFlowData;
    expect(data.kind).toBe('skill');
    expect(data.mcpServers).toEqual([
      { serverId: 'srv-notion', name: 'Notion 官方 MCP' },
      { serverId: 'srv-github', name: 'GitHub 本地 MCP', allowedTools: ['search_issues'] },
    ]);
  });

  it('falls back to the server id and omits the field when no servers are mounted', () => {
    const { nodes } = graphToFlow(graphWith(skillStep([{ serverId: 'srv-raw' }])), {});
    const data = nodes.find((node) => node.id === 'skill-1')?.data as StepFlowData;
    expect(data.mcpServers).toEqual([{ serverId: 'srv-raw', name: 'srv-raw' }]);

    const empty = graphToFlow(graphWith(skillStep([])), {});
    const emptyData = empty.nodes.find((node) => node.id === 'skill-1')?.data as StepFlowData;
    expect(emptyData.mcpServers).toBeUndefined();
  });
});

describe('skill-variant — MCP source', () => {
  it('classifies an mcp step with a dedicated source, label and badge', () => {
    expect(stepSource(mcpStep())).toBe('mcp');
    expect(sourceOf('mcp', false)).toBe('mcp');
    expect(SOURCE_LABEL.mcp).toBe('MCP 步骤');
    expect(SOURCE_BADGE.mcp).toBe('MCP');
  });
});

describe('diff-detail — MCP binding change', () => {
  it('reports that the MCP tool/arguments changed', () => {
    const before = mcpStep();
    const after = mcpStep({ mcp: { serverId: 'srv-notion', toolName: 'search_pages', arguments: { q: 'x' } } });
    const graph: GraphIR = {
      graphId: 'g',
      version: 2,
      blackboardSchemaVersion: 1,
      nodes: [before],
      edges: [],
    };
    const diff: GraphDiff = {
      addedNodes: [],
      removedNodeIds: [],
      modifiedNodes: [{ nodeId: 'mcp-1', before, after }],
      addedEdges: [],
      removedEdgeIds: [],
      modifiedEdges: [],
      variants: [],
      promotedSkillIds: [],
      blackboardChanged: false,
    };
    const detail = describeDiffDetail(diff, graph);
    expect(detail.items.some((item) => item.text.includes('MCP 工具与参数已调整'))).toBe(true);
  });
});
