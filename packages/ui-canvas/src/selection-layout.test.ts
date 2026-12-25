import { describe, expect, it } from 'vitest';
import type { ArtifactNode, BipartiteEdge, GraphIR, PortSpec, StepNode } from '@secondloop/core';
import { layoutSelection } from './selection-layout.js';
import { MIN_NODE_GAP } from './physics.js';

type Point = { x: number; y: number };
type Size = { width: number; height: number };

const EPSILON = 0.01;

const markdown: PortSpec = {
  slot: 'source',
  label: 'source',
  required: true,
  dataType: { media: 'markdown', cardinality: 'single' },
};

function artifact(id: string): ArtifactNode {
  return {
    id,
    nodeType: 'artifact',
    label: id,
    dataType: { media: 'markdown', cardinality: 'single' },
  };
}

function step(id: string): StepNode {
  return {
    id,
    nodeType: 'step',
    label: id,
    kind: 'skill',
    executionTier: 'fast',
    inputs: [markdown],
    outputs: [markdown],
    config: {},
    budget: { maxTokens: 100_000 },
  };
}

function edge(
  id: string,
  source: string,
  target: string,
  kind: BipartiteEdge['kind'] = 'data',
): BipartiteEdge {
  return {
    id,
    source,
    target,
    slot: 'source',
    kind,
    direction: source.startsWith('s') ? 'step_to_artifact' : 'artifact_to_step',
  };
}

function graph(nodes: GraphIR['nodes'], edges: BipartiteEdge[] = []): GraphIR {
  return {
    graphId: 'g',
    version: 1,
    nodes,
    edges,
    blackboardSchemaVersion: 1,
  };
}

function isClear(a: Point, aSize: Size, b: Point, bSize: Size): boolean {
  const gapX = Math.max(b.x - (a.x + aSize.width), a.x - (b.x + bSize.width));
  const gapY = Math.max(b.y - (a.y + aSize.height), a.y - (b.y + bSize.height));
  return gapX >= MIN_NODE_GAP - EPSILON || gapY >= MIN_NODE_GAP - EPSILON;
}

function assertNoOverlap(positions: Record<string, Point>, sizes: Record<string, Size>): void {
  const ids = Object.keys(positions);
  for (let i = 0; i < ids.length; i += 1) {
    for (let j = i + 1; j < ids.length; j += 1) {
      const a = ids[i]!;
      const b = ids[j]!;
      expect(
        isClear(positions[a]!, sizes[a]!, positions[b]!, sizes[b]!),
        `${a} overlaps ${b}`,
      ).toBe(true);
    }
  }
}

const sizes = new Map<string, Size>([
  ['a', { width: 276, height: 188 }],
  ['s1', { width: 232, height: 68 }],
  ['b', { width: 276, height: 188 }],
  ['s2', { width: 232, height: 68 }],
  ['c', { width: 276, height: 188 }],
]);

describe('layoutSelection', () => {
  it('returns positions untouched when fewer than two nodes are selected', async () => {
    const g = graph([artifact('a'), step('s1')], [edge('e1', 'a', 's1')]);
    const positions = { a: { x: 0, y: 0 }, s1: { x: 10, y: 10 } };

    const laid = await layoutSelection({
      graph: g,
      selectedNodeIds: ['s1'],
      positions,
      nodeSizes: sizes,
    });

    expect(laid).toEqual(positions);
    expect(laid).not.toBe(positions);
  });

  it('moves only selected nodes, keeps unselected positions identical, and anchors near the original bbox', async () => {
    const g = graph(
      [artifact('a'), step('s1'), artifact('b'), step('s2'), artifact('c')],
      [edge('e1', 'a', 's1'), edge('e2', 's1', 'b'), edge('e3', 'b', 's2'), edge('e4', 's2', 'c')],
    );
    const positions = {
      a: { x: 0, y: 0 },
      s1: { x: 2000, y: 2000 },
      b: { x: 2100, y: 2050 },
      s2: { x: 2400, y: 2100 },
      c: { x: 6000, y: 6000 },
    };

    const laid = await layoutSelection({
      graph: g,
      selectedNodeIds: ['s1', 'b', 's2'],
      positions,
      nodeSizes: sizes,
    });

    expect(laid.a).toEqual(positions.a);
    expect(laid.c).toEqual(positions.c);
    expect(
      laid.s1!.x !== positions.s1.x ||
        laid.s1!.y !== positions.s1.y ||
        laid.b!.x !== positions.b.x ||
        laid.b!.y !== positions.b.y ||
        laid.s2!.x !== positions.s2.x ||
        laid.s2!.y !== positions.s2.y,
    ).toBe(true);
    const originalMinX = Math.min(2000, 2100, 2400);
    const originalMinY = Math.min(2000, 2050, 2100);
    const newMinX = Math.min(laid.s1!.x, laid.b!.x, laid.s2!.x);
    const newMinY = Math.min(laid.s1!.y, laid.b!.y, laid.s2!.y);
    expect(newMinX).toBeCloseTo(originalMinX, 5);
    expect(newMinY).toBeCloseTo(originalMinY, 5);
    assertNoOverlap(laid, Object.fromEntries(sizes));
  });

  it('avoids unselected neighbours without moving them', async () => {
    const g = graph(
      [artifact('a'), step('s1'), artifact('b'), artifact('obstacle')],
      [edge('e1', 'a', 's1'), edge('e2', 's1', 'b')],
    );
    const positions = {
      a: { x: 0, y: 0 },
      s1: { x: 1000, y: 1000 },
      b: { x: 1100, y: 1000 },
      obstacle: { x: 1100, y: 1000 },
    };
    const allSizes = new Map<string, Size>([
      ...sizes,
      ['obstacle', { width: 276, height: 188 }],
    ]);

    const laid = await layoutSelection({
      graph: g,
      selectedNodeIds: ['s1', 'b'],
      positions,
      nodeSizes: allSizes,
    });

    expect(laid.a).toEqual(positions.a);
    expect(laid.obstacle).toEqual(positions.obstacle);
    assertNoOverlap(laid, Object.fromEntries(allSizes));
  });

  it('lays out disconnected or isolated selected nodes without overlap', async () => {
    const g = graph([artifact('a'), artifact('x'), artifact('y')]);
    const positions = {
      a: { x: 0, y: 0 },
      x: { x: 800, y: 500 },
      y: { x: 1300, y: 900 },
    };
    const iso = new Map<string, Size>([
      ['a', { width: 276, height: 188 }],
      ['x', { width: 276, height: 188 }],
      ['y', { width: 276, height: 188 }],
    ]);

    const laid = await layoutSelection({
      graph: g,
      selectedNodeIds: ['x', 'y'],
      positions,
      nodeSizes: iso,
    });

    expect(laid.a).toEqual(positions.a);
    expect(Math.min(laid.x!.x, laid.y!.x)).toBeGreaterThanOrEqual(800 - EPSILON);
    expect(Math.min(laid.x!.y, laid.y!.y)).toBeGreaterThanOrEqual(500 - EPSILON);
    assertNoOverlap(laid, Object.fromEntries(iso));
  });
});
