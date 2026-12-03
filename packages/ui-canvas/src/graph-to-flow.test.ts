import { describe, expect, it } from 'vitest';
import type { GraphIR, SkillNode } from '@secondloop/core';
import { ARTIFACT_NODE_TYPE, flowNodesToPositions, graphToFlow } from './graph-to-flow.js';

function node(id: string, overrides: Partial<SkillNode> = {}): SkillNode {
  return {
    id,
    skillId: `skill-${id}`,
    skillVersion: '1.0.0',
    executionTier: 'fast',
    config: {},
    budget: { maxSteps: 15, maxTokens: 100_000, timeoutSec: 180 },
    ...overrides,
  };
}

function graph(overrides: Partial<GraphIR> = {}): GraphIR {
  return {
    graphId: 'graph-1',
    version: 1,
    nodes: [node('a'), node('b')],
    edges: [],
    entryNodeIds: ['a'],
    blackboardSchemaVersion: 1,
    ...overrides,
  };
}

describe('graphToFlow', () => {
  it('uses the stored position when the canvas has one', () => {
    const { nodes } = graphToFlow(graph(), { a: { x: 120, y: 40 } });
    const first = nodes.find((candidate) => candidate.id === 'a');
    expect(first?.position).toEqual({ x: 120, y: 40 });
    expect(first?.type).toBe(ARTIFACT_NODE_TYPE);
  });

  it('gives an unpositioned node a deterministic slot instead of stacking it at 0,0', () => {
    const positions = { a: { x: 10, y: 10 } };
    const first = graphToFlow(graph(), positions).nodes.find((n) => n.id === 'b');
    const second = graphToFlow(graph(), positions).nodes.find((n) => n.id === 'b');
    expect(first?.position).toEqual(second?.position);
    expect(first?.position).not.toEqual({ x: 0, y: 0 });
  });

  it('marks entry nodes and checkpoint nodes in the card data', () => {
    const g = graph({ nodes: [node('a'), node('b', { checkpointAfter: true })] });
    const { nodes } = graphToFlow(g, {});
    expect(nodes.find((n) => n.id === 'a')?.data.entry).toBe(true);
    expect(nodes.find((n) => n.id === 'b')?.data.entry).toBe(false);
    expect(nodes.find((n) => n.id === 'b')?.data.checkpointAfter).toBe(true);
  });

  it('draws branch edges dashed and labelled, and loops as reversed dashed edges', () => {
    const g = graph({
      edges: [
        { id: 'e-data', source: 'a', target: 'b', kind: 'data', inputSlot: 'in' },
        { id: 'e-branch', source: 'a', target: 'b', kind: 'branch', inputSlot: 'in', condition: 'style=anime' },
        { id: 'e-loop', source: 'b', target: 'a', kind: 'loop', inputSlot: 'in', maxIterations: 3 },
        { id: 'e-prune', source: 'a', target: 'b', kind: 'prune', inputSlot: 'in' },
      ],
    });
    const { edges } = graphToFlow(g, {});

    const data = edges.find((edge) => edge.id === 'e-data');
    expect(data?.style?.strokeDasharray).toBeUndefined();
    expect(data?.markerEnd).toBeDefined();
    expect(data?.markerStart).toBeUndefined();

    const branch = edges.find((edge) => edge.id === 'e-branch');
    expect(branch?.style?.strokeDasharray).toBe('7 4');
    expect(branch?.label).toBe('style=anime');

    const loop = edges.find((edge) => edge.id === 'e-loop');
    expect(loop?.style?.strokeDasharray).toBe('3 5');
    expect(loop?.markerStart).toBeDefined();
    expect(loop?.label).toBe('loop <= 3');

    const prune = edges.find((edge) => edge.id === 'e-prune');
    expect(prune?.style?.strokeDasharray).toBe('4 4');
    expect(prune?.style?.opacity).toBe(0.55);
  });

  it('round-trips dragged positions back into CanvasPositions', () => {
    const { nodes } = graphToFlow(graph(), {});
    const moved = nodes.map((n) => ({ ...n, position: { x: n.position.x + 5, y: n.position.y + 7 } }));
    const positions = flowNodesToPositions(moved);
    expect(positions.a).toEqual({ x: nodes[0]!.position.x + 5, y: nodes[0]!.position.y + 7 });
    expect(Object.keys(positions)).toHaveLength(2);
  });
});
