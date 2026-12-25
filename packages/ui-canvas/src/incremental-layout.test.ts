import { describe, expect, it } from 'vitest';
import type { ArtifactNode, BipartiteEdge, GraphIR, PortSpec, StepNode } from '@secondloop/core';
import { layoutIncremental, resolveAddedOverlaps } from './incremental-layout.js';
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

/** Two boxes are clear when either axis has at least the minimum gap between the edges. */
function clearance(
  a: Point,
  aSize: Size,
  b: Point,
  bSize: Size,
): { x: number; y: number } {
  const gapX = Math.max(b.x - (a.x + aSize.width), a.x - (b.x + bSize.width));
  const gapY = Math.max(b.y - (a.y + aSize.height), a.y - (b.y + bSize.height));
  return { x: gapX, y: gapY };
}

function isClear(a: Point, aSize: Size, b: Point, bSize: Size): boolean {
  const { x, y } = clearance(a, aSize, b, bSize);
  return x >= MIN_NODE_GAP - EPSILON || y >= MIN_NODE_GAP - EPSILON;
}

function assertNoOverlap(positions: Record<string, Point>, sizes: Record<string, Size>): void {
  const ids = Object.keys(positions);
  for (let i = 0; i < ids.length; i += 1) {
    for (let j = i + 1; j < ids.length; j += 1) {
      const a = ids[i]!;
      const b = ids[j]!;
      expect(
        isClear(positions[a]!, sizes[a]!, positions[b]!, sizes[b]!),
        `${a} overlaps ${b}: ${JSON.stringify(positions[a])} vs ${JSON.stringify(positions[b])}`,
      ).toBe(true);
    }
  }
}

describe('resolveAddedOverlaps', () => {
  it('moves only movable nodes off fixed ones and never moves a fixed node', () => {
    const sizes = new Map<string, Size>([
      ['fixed', { width: 232, height: 68 }],
      ['added', { width: 232, height: 68 }],
    ]);
    const fixedPositions: Record<string, Point> = { fixed: { x: 100, y: 100 } };
    const positions: Record<string, Point> = {
      fixed: { x: 100, y: 100 },
      added: { x: 110, y: 105 },
    };

    const resolved = resolveAddedOverlaps(['added'], fixedPositions, positions, sizes);

    expect(resolved.fixed).toEqual({ x: 100, y: 100 });
    expect(resolved.added).not.toEqual(positions.added);
    assertNoOverlap(resolved, {
      fixed: sizes.get('fixed')!,
      added: sizes.get('added')!,
    });
  });

  it('also separates movable nodes from each other', () => {
    const sizes = new Map<string, Size>([
      ['a', { width: 232, height: 68 }],
      ['b', { width: 232, height: 68 }],
    ]);
    const fixedPositions: Record<string, Point> = {};
    const positions: Record<string, Point> = {
      a: { x: 0, y: 0 },
      b: { x: 10, y: 10 },
    };

    const resolved = resolveAddedOverlaps(['a', 'b'], fixedPositions, positions, sizes);
    assertNoOverlap(resolved, { a: sizes.get('a')!, b: sizes.get('b')! });
  });
});

describe('layoutIncremental', () => {
  it('returns a copy of basePositions untouched when no nodes were added', async () => {
    const g = graph([artifact('a'), step('s')], [edge('e1', 'a', 's')]);
    const basePositions = { a: { x: 0, y: 0 }, s: { x: 320, y: 12 } };

    const laid = await layoutIncremental({
      graph: g,
      basePositions,
      addedNodeIds: [],
    });

    expect(laid).toEqual(basePositions);
    expect(laid).not.toBe(basePositions);
  });

  it('keeps old coordinates for pure deletion and edge reconnects (no added nodes)', async () => {
    const basePositions = {
      a: { x: 0, y: 0 },
      s1: { x: 324, y: 0 },
      b: { x: 604, y: 0 },
      s2: { x: 928, y: 0 },
    };
    // s1 was deleted and the edge rewired; no new node exists.
    const rewired = graph(
      [artifact('a'), artifact('b'), step('s2')],
      [edge('e1', 'a', 's2'), edge('e2', 's2', 'b')],
    );

    const laid = await layoutIncremental({
      graph: rewired,
      basePositions,
      addedNodeIds: [],
    });

    expect(laid).toEqual(basePositions);
  });

  it('anchors a single added node to the right of its fixed parent on the anchor row', async () => {
    const g = graph([artifact('a'), step('s')], [edge('e1', 'a', 's')]);
    const sizes = new Map<string, Size>([
      ['a', { width: 276, height: 188 }],
      ['s', { width: 232, height: 68 }],
    ]);
    const basePositions = { a: { x: 100, y: 80 } };

    const laid = await layoutIncremental({
      graph: g,
      basePositions,
      addedNodeIds: ['s'],
      nodeSizes: sizes,
    });

    expect(laid.a).toEqual({ x: 100, y: 80 });
    expect(laid.s!.x).toBeGreaterThanOrEqual(100 + 276 + MIN_NODE_GAP - EPSILON);
    expect(laid.s!.y).toBeCloseTo(80, 5);
  });
});

describe('layoutIncremental topology', () => {
  const sizes = new Map<string, Size>([
    ['a', { width: 276, height: 188 }],
    ['s1', { width: 232, height: 68 }],
    ['b', { width: 276, height: 188 }],
    ['s2', { width: 232, height: 68 }],
    ['c', { width: 276, height: 188 }],
  ]);

  it('lays out an added chain left-to-right from its fixed parent without moving old nodes', async () => {
    const g = graph(
      [artifact('a'), step('s1'), artifact('b'), step('s2'), artifact('c')],
      [edge('e1', 'a', 's1'), edge('e2', 's1', 'b'), edge('e3', 'b', 's2'), edge('e4', 's2', 'c')],
    );
    const basePositions = { a: { x: 0, y: 0 }, b: { x: 1500, y: 0 } };

    const laid = await layoutIncremental({
      graph: g,
      basePositions,
      addedNodeIds: ['s1', 's2', 'c'],
      nodeSizes: sizes,
    });

    expect(laid.a).toEqual(basePositions.a);
    expect(laid.b).toEqual(basePositions.b);
    expect(laid.s1!.x).toBeGreaterThan(laid.a!.x);
    expect(laid.s2!.x).toBeGreaterThan(laid.b!.x);
    expect(laid.c!.x).toBeGreaterThan(laid.s2!.x);
    expect(laid.s1!.y).toBeCloseTo(laid.a!.y, 5);
    expect(laid.s2!.y).toBeCloseTo(laid.b!.y, 5);
    assertNoOverlap(laid, Object.fromEntries(sizes));
  });

  it('stacks sibling additions on separate rows in the same column', async () => {
    const g = graph(
      [artifact('a'), step('s1'), artifact('b'), artifact('c')],
      [edge('e1', 'a', 's1'), edge('e2', 's1', 'b'), edge('e3', 's1', 'c')],
    );
    const basePositions = { a: { x: 0, y: 0 } };

    const laid = await layoutIncremental({
      graph: g,
      basePositions,
      addedNodeIds: ['s1', 'b', 'c'],
      nodeSizes: sizes,
    });

    expect(laid.s1!.x).toBeGreaterThan(laid.a!.x);
    expect(laid.b!.x).toBeGreaterThan(laid.s1!.x);
    expect(laid.c!.x).toBeGreaterThan(laid.s1!.x);
    expect(Math.abs(laid.b!.y - laid.c!.y)).toBeGreaterThanOrEqual(68 + MIN_NODE_GAP - EPSILON);
    assertNoOverlap(laid, Object.fromEntries(sizes));
  });

  it('clamps an added node between a fixed parent and fixed child, and moves right when no room', async () => {
    const roomy = graph(
      [artifact('a'), step('s1'), artifact('b')],
      [edge('e1', 'a', 's1'), edge('e2', 's1', 'b')],
    );
    const roomyBase = { a: { x: 0, y: 0 }, b: { x: 800, y: 0 } };
    const roomyLaid = await layoutIncremental({
      graph: roomy,
      basePositions: roomyBase,
      addedNodeIds: ['s1'],
      nodeSizes: sizes,
    });
    expect(roomyLaid.s1!.x).toBeGreaterThan(roomyLaid.a!.x);
    expect(roomyLaid.s1!.x + 232).toBeLessThanOrEqual(roomyLaid.b!.x - MIN_NODE_GAP + EPSILON);
    expect(roomyLaid.a).toEqual(roomyBase.a);
    expect(roomyLaid.b).toEqual(roomyBase.b);

    const tightBase = { a: { x: 0, y: 0 }, b: { x: 350, y: 0 } };
    const tightLaid = await layoutIncremental({
      graph: roomy,
      basePositions: tightBase,
      addedNodeIds: ['s1'],
      nodeSizes: sizes,
    });
    expect(tightLaid.a).toEqual(tightBase.a);
    expect(tightLaid.b).toEqual(tightBase.b);
    expect(tightLaid.s1!.x).toBeGreaterThanOrEqual(350 + 276 + MIN_NODE_GAP - EPSILON);
    assertNoOverlap(tightLaid, Object.fromEntries(sizes));
  });

  it('places isolated additions to the right of the existing bounding box without overlap', async () => {
    const g = graph([artifact('a'), artifact('x'), artifact('y')]);
    const basePositions = { a: { x: 50, y: 40 } };
    const isolatedSizes = new Map<string, Size>([
      ['a', { width: 276, height: 188 }],
      ['x', { width: 276, height: 188 }],
      ['y', { width: 276, height: 188 }],
    ]);

    const laid = await layoutIncremental({
      graph: g,
      basePositions,
      addedNodeIds: ['x', 'y'],
      nodeSizes: isolatedSizes,
    });

    expect(laid.a).toEqual({ x: 50, y: 40 });
    expect(laid.x!.x).toBeGreaterThan(50 + 276 + MIN_NODE_GAP - EPSILON);
    expect(laid.y!.x).toBeGreaterThan(50 + 276 + MIN_NODE_GAP - EPSILON);
    assertNoOverlap(laid, Object.fromEntries(isolatedSizes));
  });

  it('ignores loop back-edges when anchoring a new node', async () => {
    const g = graph(
      [artifact('a'), step('s1'), artifact('b')],
      [edge('e1', 'a', 's1'), edge('e2', 's1', 'b'), edge('e3', 'b', 's1', 'loop')],
    );
    const basePositions = { a: { x: 0, y: 0 }, b: { x: 700, y: 0 } };

    const laid = await layoutIncremental({
      graph: g,
      basePositions,
      addedNodeIds: ['s1'],
      nodeSizes: sizes,
    });

    expect(laid.a).toEqual(basePositions.a);
    expect(laid.b).toEqual(basePositions.b);
    // Anchored by the fixed data parent `a`, not pulled left by the loop edge from `b`.
    expect(laid.s1!.x).toBeCloseTo(0 + 276 + MIN_NODE_GAP, 5);
    assertNoOverlap(laid, Object.fromEntries(sizes));
  });

  it('falls back to the full layout when no existing node has a valid coordinate', async () => {
    const g = graph([artifact('a'), step('s1'), artifact('b')], [edge('e1', 'a', 's1'), edge('e2', 's1', 'b')]);

    const laid = await layoutIncremental({
      graph: g,
      basePositions: {},
      addedNodeIds: ['a', 's1', 'b'],
      nodeSizes: sizes,
    });

    expect(Object.keys(laid).sort()).toEqual(['a', 'b', 's1']);
    expect(laid.s1!.x).toBeGreaterThan(laid.a!.x);
    expect(laid.b!.x).toBeGreaterThan(laid.s1!.x);
    assertNoOverlap(laid, Object.fromEntries(sizes));
  });

  it('keeps a 50-node graph under the performance budget', async () => {
    const nodes: GraphIR['nodes'] = [];
    const edges: BipartiteEdge[] = [];
    const basePositions: Record<string, Point> = {};
    for (let i = 0; i < 24; i += 1) {
      const aid = `a${String(i)}`;
      const sid = `s${String(i)}`;
      nodes.push(artifact(aid), step(sid));
      basePositions[aid] = { x: i * 700, y: 0 };
      basePositions[sid] = { x: i * 700 + 324, y: 0 };
      edges.push(edge(`e${String(i)}`, aid, sid));
    }
    nodes.push(artifact('new1'), step('new2'));
    edges.push(edge('en1', 's23', 'new1'), edge('en2', 'new1', 'new2'));
    const sizes = new Map<string, Size>();
    for (const node of nodes) sizes.set(node.id, { width: 232, height: 68 });
    const started = performance.now();
    const laid = await layoutIncremental({
      graph: graph(nodes, edges),
      basePositions,
      addedNodeIds: ['new1', 'new2'],
      nodeSizes: sizes,
    });
    const elapsed = performance.now() - started;
    // 宽松阈值防 CI 抖动；记录实际耗时便于人工观察 150ms 目标。
    console.info(`[incremental-layout] 50-node layout: ${elapsed.toFixed(1)}ms`);
    expect(elapsed).toBeLessThan(500);
    expect(Object.keys(laid)).toHaveLength(50);
    assertNoOverlap(laid, Object.fromEntries(sizes));
  });
});
