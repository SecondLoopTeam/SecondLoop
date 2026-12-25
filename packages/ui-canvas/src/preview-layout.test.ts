import { describe, expect, it } from 'vitest';
import type {
  ArtifactNode,
  BipartiteEdge,
  GraphIR,
  GraphMutation,
  PortSpec,
  StepNode,
} from '@secondloop/core';
import { layoutGraph } from './layout.js';
import { MIN_NODE_GAP, relaxOverlaps } from './physics.js';
import {
  discardPositions,
  initPreviewLayout,
  positionsForApply,
  tidyPreviewLayout,
} from './preview-layout.js';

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
    skillRef: { skillId: 'skill-test', skillVersion: '1.0.0' },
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

const viewport = { x: 12, y: 34, zoom: 1.25 };

function baseChain(): { graph: GraphIR; positions: Record<string, Point> } {
  return {
    graph: graph(
      [artifact('a'), step('s1'), artifact('b')],
      [edge('e1', 'a', 's1'), edge('e2', 's1', 'b')],
    ),
    positions: {
      a: { x: 0, y: 0 },
      s1: { x: 324, y: 0 },
      b: { x: 604, y: 0 },
    },
  };
}

describe('preview layout', () => {
  it('snapshots base positions/viewport and lays out added nodes incrementally without overlap', async () => {
    const base = baseChain();
    const mutations: GraphMutation[] = [
      { kind: 'addStep', node: step('s2') },
      { kind: 'connect', edge: { source: 'b', target: 's2', slot: 'source', kind: 'data' } },
    ];

    const layout = await initPreviewLayout({
      graph: base.graph,
      mutations,
      basePositions: base.positions,
      baseViewport: viewport,
      nodeSizes: sizes,
    });

    expect(layout.layoutDirty).toBe(false);
    expect(layout.basePositions).toEqual(base.positions);
    expect(layout.basePositions).not.toBe(base.positions);
    expect(layout.baseViewport).toEqual(viewport);
    expect(layout.baseViewport).not.toBe(viewport);
    expect(layout.positions.a).toEqual(base.positions.a);
    expect(layout.positions.s1).toEqual(base.positions.s1);
    expect(layout.positions.b).toEqual(base.positions.b);
    expect(layout.positions.s2!.x).toBeGreaterThan(base.positions.b!.x);
    expect(layout.positions.s2!.y).toBeCloseTo(base.positions.b!.y, 5);
    assertNoOverlap(layout.positions, Object.fromEntries(sizes));
  });

  it('keeps base positions byte-identical when no node was added', async () => {
    const base = baseChain();
    const mutations: GraphMutation[] = [
      { kind: 'updateStep', nodeId: 's1', patch: { label: 'renamed' } },
    ];

    const layout = await initPreviewLayout({
      graph: base.graph,
      mutations,
      basePositions: base.positions,
      baseViewport: viewport,
      nodeSizes: sizes,
    });

    expect(layout.positions).toEqual(base.positions);
    expect(layout.positions).not.toBe(base.positions);
    expect(layout.layoutDirty).toBe(false);
  });

  it('keeps a deleted ghost node visible at its base position during preview init', async () => {
    const base = baseChain();
    const mutations: GraphMutation[] = [{ kind: 'removeNode', nodeId: 's1' }];

    const layout = await initPreviewLayout({
      graph: base.graph,
      mutations,
      basePositions: base.positions,
      baseViewport: viewport,
      nodeSizes: sizes,
    });

    expect(layout.positions.s1).toEqual(base.positions.s1);
    expect(layout.positions.a).toEqual(base.positions.a);
    expect(layout.positions.b).toEqual(base.positions.b);
  });
});

describe('tidyPreviewLayout full', () => {
  it('lays out the real result graph compactly and keeps the deleted ghost visible beside it', async () => {
    const baseGraph = graph(
      [artifact('a'), step('s1'), artifact('b'), step('s2'), artifact('c')],
      [edge('e1', 'a', 's1'), edge('e2', 's1', 'b'), edge('e3', 'b', 's2'), edge('e4', 's2', 'c')],
    );
    const basePositions = {
      a: { x: 0, y: 0 },
      s1: { x: 324, y: 0 },
      b: { x: 604, y: 0 },
      s2: { x: 928, y: 0 },
      c: { x: 1208, y: 0 },
    };
    const mutations: GraphMutation[] = [{ kind: 'removeNode', nodeId: 'b' }];

    const initial = await initPreviewLayout({
      graph: baseGraph,
      mutations,
      basePositions,
      baseViewport: viewport,
      nodeSizes: sizes,
    });
    expect(initial.positions.b).toEqual(basePositions.b);

    const tidied = await tidyPreviewLayout({
      layout: initial,
      graph: baseGraph,
      mutations,
      nodeSizes: sizes,
    });

    expect(tidied.layoutDirty).toBe(true);
    expect(tidied.basePositions).toEqual(basePositions);

    // Product revision 2: the real result graph (retained + added, ghosts excluded) gets
    // the same full layout it will have after apply, so applying leaves no hole.
    const resultGraph = graph(
      [artifact('a'), step('s1'), step('s2'), artifact('c')],
      [edge('e1', 'a', 's1'), edge('e4', 's2', 'c')],
    );
    const expectedReal = relaxOverlaps(await layoutGraph(resultGraph, { nodeSizes: sizes }), {
      nodeSizes: sizes,
    });
    for (const id of ['a', 's1', 's2', 'c']) {
      expect(tidied.positions[id]).toEqual(expectedReal[id]);
    }

    // The ghost stays in the preview and does not overlap any real card.
    expect(tidied.positions.b).toBeDefined();
    expect(Number.isFinite(tidied.positions.b!.x)).toBe(true);
    expect(Number.isFinite(tidied.positions.b!.y)).toBe(true);
    assertNoOverlap(tidied.positions, Object.fromEntries(sizes));
  });

  it('tidies only the selected preview nodes and leaves unselected real nodes and ghosts fixed', async () => {
    const baseGraph = graph(
      [artifact('a'), step('s1'), artifact('b'), step('s2'), artifact('c')],
      [edge('e1', 'a', 's1'), edge('e2', 's1', 'b'), edge('e3', 'b', 's2'), edge('e4', 's2', 'c')],
    );
    const basePositions = {
      a: { x: 0, y: 0 },
      s1: { x: 1800, y: 900 },
      b: { x: 2600, y: 0 },
      s2: { x: 2924, y: 0 },
      c: { x: 3204, y: 0 },
    };
    const mutations: GraphMutation[] = [{ kind: 'removeNode', nodeId: 'b' }];

    const initial = await initPreviewLayout({
      graph: baseGraph,
      mutations,
      basePositions,
      baseViewport: viewport,
      nodeSizes: sizes,
    });
    const tidied = await tidyPreviewLayout({
      layout: initial,
      graph: baseGraph,
      mutations,
      selectedNodeIds: ['a', 's1'],
      nodeSizes: sizes,
    });

    expect(tidied.layoutDirty).toBe(true);
    for (const id of ['s2', 'c', 'b']) {
      expect(tidied.positions[id]).toEqual(initial.positions[id]);
    }
    expect(tidied.positions.a).toEqual({ x: 0, y: 0 });
    expect(tidied.positions.s1!.x).toBeGreaterThan(0);
    expect(tidied.positions.s1!.x).toBeLessThan(initial.positions.s1!.x);
    assertNoOverlap(tidied.positions, Object.fromEntries(sizes));
  });

  it('applies the tidied positions only when dirty and restores base snapshot on discard', async () => {
    const base = baseChain();
    const mutations: GraphMutation[] = [
      { kind: 'updateStep', nodeId: 's1', patch: { label: 'renamed' } },
    ];
    const initial = await initPreviewLayout({
      graph: base.graph,
      mutations,
      basePositions: base.positions,
      baseViewport: viewport,
      nodeSizes: sizes,
    });

    expect(positionsForApply(initial)).toBeNull();

    const tidied = await tidyPreviewLayout({
      layout: initial,
      graph: base.graph,
      mutations,
      nodeSizes: sizes,
    });
    const applied = positionsForApply(tidied);
    expect(applied).toEqual(tidied.positions);
    expect(applied).not.toBe(tidied.positions);

    const discarded = discardPositions(tidied);
    expect(discarded.positions).toEqual(base.positions);
    expect(discarded.positions).not.toBe(tidied.basePositions);
    expect(discarded.viewport).toEqual(viewport);
    expect(discarded.viewport).not.toBe(tidied.baseViewport);
  });

  it('anchors a ghost missing from base positions beside its old neighbour', async () => {
    const baseGraph = graph([artifact('a'), step('s1'), artifact('b')], [edge('e1', 'a', 's1'), edge('e2', 's1', 'b')]);
    const basePositions = { a: { x: 100, y: 50 }, b: { x: 700, y: 50 } };
    const mutations: GraphMutation[] = [{ kind: 'removeNode', nodeId: 's1' }];

    const layout = await initPreviewLayout({
      graph: baseGraph,
      mutations,
      basePositions,
      baseViewport: viewport,
      nodeSizes: sizes,
    });

    expect(layout.positions.s1).toBeDefined();
    expect(Number.isFinite(layout.positions.s1!.x)).toBe(true);
    expect(layout.positions.s1!.x).toBeGreaterThanOrEqual(100 + 276 + MIN_NODE_GAP - EPSILON);
    assertNoOverlap(layout.positions, Object.fromEntries(sizes));
  });
});

describe('positionsForApply ghost filtering (Tester P2)', () => {
  it('drops ids absent from the result graph when a keep-set is supplied', () => {
    const layout = {
      basePositions: { a: { x: 0, y: 0 } },
      baseViewport: { x: 0, y: 0, zoom: 1 },
      positions: { a: { x: 1, y: 2 }, ghost: { x: 9, y: 9 } },
      layoutDirty: true,
    };
    expect(positionsForApply(layout, new Set(['a']))).toEqual({ a: { x: 1, y: 2 } });
    // Without a filter the raw composite (including ghosts) is returned as before.
    expect(positionsForApply(layout)).toEqual(layout.positions);
  });
});
