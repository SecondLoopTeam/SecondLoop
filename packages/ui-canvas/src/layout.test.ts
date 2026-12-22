import { describe, expect, it } from 'vitest';
import type { ArtifactNode, BipartiteEdge, GraphIR, PortSpec, StepNode } from '@secondloop/core';
import { layoutGraph } from './layout.js';
import { NODE_ANCHOR_Y } from './node-size.js';
import { hasOverlappingCards, relaxOverlaps } from './physics.js';

/**
 * The layered layout is only as good as the boxes it is given. These pin the two facts the
 * card redesign depends on: each node is laid out with *its own* size, and a caller that
 * passes nothing still gets the old single-box behaviour.
 */

const markdown: PortSpec = {
  slot: 'source',
  label: 'source',
  required: true,
  dataType: { media: 'markdown', cardinality: 'single' },
};

function chain(): GraphIR {
  const artifact: ArtifactNode = {
    id: 'a',
    nodeType: 'artifact',
    label: 'a',
    dataType: { media: 'markdown', cardinality: 'single' },
  };
  const step: StepNode = {
    id: 'b',
    nodeType: 'step',
    label: 'b',
    kind: 'skill',
    executionTier: 'fast',
    inputs: [markdown],
    outputs: [markdown],
    config: {},
    budget: { maxTokens: 100_000 },
  };
  const edge: BipartiteEdge = {
    id: 'e',
    source: 'a',
    target: 'b',
    slot: 'source',
    kind: 'data',
    direction: 'artifact_to_step',
  };
  return {
    graphId: 'g',
    version: 1,
    nodes: [artifact, step],
    edges: [edge],
    blackboardSchemaVersion: 1,
  };
}

function sizes(a: number, b: number, height = 100): Map<string, { width: number; height: number }> {
  return new Map([
    ['a', { width: a, height }],
    ['b', { width: b, height }],
  ]);
}

describe('layoutGraph', () => {
  it('still lays out a graph with no per-node sizes', async () => {
    const positions = await layoutGraph(chain());
    expect(Object.keys(positions).sort()).toEqual(['a', 'b']);
    // Left-to-right: the target sits to the right of its source.
    expect(positions.b!.x).toBeGreaterThan(positions.a!.x);
  });

  it('gives each node its own width, not one width for the whole graph', async () => {
    const base = await layoutGraph(chain(), { nodeSizes: sizes(200, 200) });
    // Widening the *source* pushes the second layer right; widening the target does not
    // move the target's own column, which is what proves the widths are per-node.
    const wideSource = await layoutGraph(chain(), { nodeSizes: sizes(400, 200) });
    const wideTarget = await layoutGraph(chain(), { nodeSizes: sizes(200, 400) });

    expect(wideSource.b!.x).toBeGreaterThan(base.b!.x);
    expect(wideTarget.b!.x).toBeCloseTo(base.b!.x, 5);
  });

  it('honours a tall node box rather than the fallback height', async () => {
    // Two entries with no edges land in one column, stacked by their own heights.
    const artifact: ArtifactNode = {
      id: 'a',
      nodeType: 'artifact',
      label: 'a',
      dataType: { media: 'markdown', cardinality: 'single' },
    };
    const step: StepNode = {
      id: 'b',
      nodeType: 'step',
      label: 'b',
      kind: 'skill',
      executionTier: 'fast',
      inputs: [markdown],
      outputs: [markdown],
      config: {},
      budget: { maxTokens: 100_000 },
    };
    const g: GraphIR = {
      graphId: 'g',
      version: 1,
      nodes: [artifact, step],
      edges: [],
      blackboardSchemaVersion: 1,
    };
    const short = await layoutGraph(g, { nodeSizes: sizes(200, 200, 100) });
    const tall = await layoutGraph(g, { nodeSizes: sizes(200, 200, 320) });
    const spread = (positions: Record<string, { x: number; y: number }>): number =>
      Math.abs(positions.a!.y - positions.b!.y) + Math.abs(positions.a!.x - positions.b!.x);
    expect(spread(tall)).toBeGreaterThan(spread(short));
  });
});


/**
 * The canvas pins every main handle to `NODE_ANCHOR_Y` from the card's top edge, so a row's
 * cards must share a top edge — not a centre — for the connection line to stay horizontal.
 */
describe('layoutGraph anchor alignment', () => {
  function chainWithHeights(): { graph: GraphIR; nodeSizes: Map<string, { width: number; height: number }> } {
    const nodes: GraphIR['nodes'] = [
      {
        id: 'a',
        nodeType: 'artifact',
        label: 'a',
        dataType: { media: 'markdown', cardinality: 'single' },
      },
      {
        id: 's',
        nodeType: 'step',
        label: 's',
        kind: 'skill',
        executionTier: 'fast',
        inputs: [markdown],
        outputs: [markdown],
        config: {},
        budget: { maxTokens: 100_000 },
      },
      {
        id: 'c',
        nodeType: 'artifact',
        label: 'c',
        dataType: { media: 'image', cardinality: 'single' },
      },
      {
        id: 'd',
        nodeType: 'artifact',
        label: 'd',
        dataType: { media: 'video', cardinality: 'single' },
      },
    ];
    const edges: BipartiteEdge[] = [
      { id: 'e1', source: 'a', target: 's', slot: 'source', kind: 'data', direction: 'artifact_to_step' },
      { id: 'e2', source: 's', target: 'c', slot: 'source', kind: 'data', direction: 'step_to_artifact' },
      { id: 'e3', source: 'c', target: 'd', slot: 'source', kind: 'data', direction: 'artifact_to_step' },
    ];
    const graph: GraphIR = {
      graphId: 'anchor-chain',
      version: 1,
      nodes,
      edges,
      blackboardSchemaVersion: 1,
    };
    const nodeSizes = new Map([
      ['a', { width: 276, height: 188 }],
      ['s', { width: 232, height: 68 }],
      ['c', { width: 276, height: 252 }],
      ['d', { width: 276, height: 320 }],
    ]);
    return { graph, nodeSizes };
  }

  it('puts a mixed-height chain on one top edge so every anchor shares one Y', async () => {
    const { graph, nodeSizes } = chainWithHeights();
    const positions = await layoutGraph(graph, { nodeSizes });
    const ys = graph.nodes.map((node) => positions[node.id]!.y);
    const anchorYs = graph.nodes.map((node) => positions[node.id]!.y + NODE_ANCHOR_Y);
    expect(Math.max(...ys) - Math.min(...ys)).toBeLessThanOrEqual(1);
    expect(Math.max(...anchorYs) - Math.min(...anchorYs)).toBeLessThanOrEqual(1);
  });

  it('keeps parallel fork candidates clear using their real heights after alignment', async () => {
    const step: StepNode = {
      id: 'review',
      nodeType: 'step',
      label: 'review',
      kind: 'skill',
      executionTier: 'fast',
      inputs: [markdown],
      outputs: [markdown],
      config: {},
      budget: { maxTokens: 100_000 },
    };
    const candidates: ArtifactNode[] = ['img', 'short', 'card'].map((id) => ({
      id,
      nodeType: 'artifact',
      label: id,
      dataType: { media: id === 'img' ? 'image' : 'markdown', cardinality: 'single' },
    }));
    const graph: GraphIR = {
      graphId: 'anchor-fork',
      version: 1,
      nodes: [step, ...candidates],
      edges: candidates.map((candidate) => ({
        id: `e-${candidate.id}`,
        source: 'review',
        target: candidate.id,
        slot: 'source',
        kind: 'data',
        direction: 'step_to_artifact' as const,
      })),
      blackboardSchemaVersion: 1,
    };
    const nodeSizes = new Map([
      ['review', { width: 232, height: 68 }],
      ['img', { width: 276, height: 320 }],
      ['short', { width: 276, height: 44 }],
      ['card', { width: 276, height: 188 }],
    ]);
    const positions = await layoutGraph(graph, { nodeSizes });
    expect(hasOverlappingCards(positions, { nodeSizes })).toBe(false);
  });

  it('keeps a mixed-height parallel lane aligned after the full Tidy path', async () => {
    const node = (id: string, height: number): ArtifactNode => ({
      id,
      nodeType: 'artifact',
      label: id,
      dataType: { media: 'markdown', cardinality: 'single' },
    });
    // Edge order matters to ELK: this is the exact shape where the tall upper lane used to
    // push only the lower lane's first card down and break U -> U2's horizontal line.
    const graph: GraphIR = {
      graphId: 'anchor-lanes',
      version: 1,
      nodes: [
        node('S', 68),
        node('U', 44),
        node('U2', 44),
        node('T', 320),
        node('T2', 44),
        node('M', 188),
      ],
      edges: [
        { id: 'e-su', source: 'S', target: 'U', slot: 'source', kind: 'data', direction: 'artifact_to_step' },
        { id: 'e-st', source: 'S', target: 'T', slot: 'source', kind: 'data', direction: 'artifact_to_step' },
        { id: 'e-uu2', source: 'U', target: 'U2', slot: 'source', kind: 'data', direction: 'step_to_artifact' },
        { id: 'e-tt2', source: 'T', target: 'T2', slot: 'source', kind: 'data', direction: 'step_to_artifact' },
        { id: 'e-u2m', source: 'U2', target: 'M', slot: 'source', kind: 'data', direction: 'artifact_to_step' },
        { id: 'e-t2m', source: 'T2', target: 'M', slot: 'source', kind: 'data', direction: 'artifact_to_step' },
      ],
      blackboardSchemaVersion: 1,
    };
    const nodeSizes = new Map([
      ['S', { width: 232, height: 68 }],
      ['U', { width: 276, height: 44 }],
      ['U2', { width: 276, height: 44 }],
      ['T', { width: 276, height: 320 }],
      ['T2', { width: 276, height: 44 }],
      ['M', { width: 276, height: 188 }],
    ]);
    const positions = relaxOverlaps(await layoutGraph(graph, { nodeSizes }), { nodeSizes });
    expect(hasOverlappingCards(positions, { nodeSizes })).toBe(false);
    // Each lane keeps one top edge, so every lane edge stays horizontal on the anchor line.
    expect(Math.abs(positions.T!.y - positions.T2!.y)).toBeLessThanOrEqual(1);
    expect(Math.abs(positions.U!.y - positions.U2!.y)).toBeLessThanOrEqual(1);
    expect(positions.U!.y + NODE_ANCHOR_Y).toBeCloseTo(positions.U2!.y + NODE_ANCHOR_Y, 5);
  });

  it('keeps a main chain row aligned when an overlapping disconnected card row is pushed', async () => {
    // Reproduces the fork fixture: branch edges are not fed to ELK, so candidates can sit in
    // columns that horizontally overlap the main chain and must not push only one card of it.
    const graph: GraphIR = {
      graphId: 'anchor-fork-fixture',
      version: 1,
      nodes: [
        { id: 'f0', nodeType: 'artifact', label: '简报', dataType: { media: 'markdown', cardinality: 'single' } },
        { id: 'fs', nodeType: 'step', label: '审核并分支', kind: 'light', executionTier: 'fast', lightSpec: { mode: 'inline_prompt', prompt: '审核' }, inputs: [markdown], outputs: [markdown], config: {}, budget: { maxTokens: 1 } },
        { id: 'fc1', nodeType: 'artifact', label: '通过', dataType: { media: 'markdown', cardinality: 'single' } },
        { id: 'fc2', nodeType: 'artifact', label: '退回', dataType: { media: 'image', cardinality: 'single' } },
      ],
      edges: [
        { id: 'fe0', source: 'f0', target: 'fs', slot: 'source', kind: 'data', direction: 'artifact_to_step' },
      ],
      blackboardSchemaVersion: 1,
    };
    const nodeSizes = new Map([
      ['f0', { width: 276, height: 182 }],
      ['fs', { width: 232, height: 143 }],
      ['fc1', { width: 276, height: 99 }],
      ['fc2', { width: 276, height: 239 }],
    ]);
    const positions = relaxOverlaps(await layoutGraph(graph, { nodeSizes }), { nodeSizes });
    expect(hasOverlappingCards(positions, { nodeSizes })).toBe(false);
    expect(Math.abs(positions.f0!.y - positions.fs!.y)).toBeLessThanOrEqual(1);
  });

  it('clears four mixed-height fork candidates with long labels after Tidy', async () => {
    const step: StepNode = {
      id: 'review',
      nodeType: 'step',
      label: '这是一个非常非常长的步骤标题用来测试四行分叉候选的纵向间距',
      kind: 'skill',
      executionTier: 'fast',
      inputs: [markdown],
      outputs: [markdown],
      config: {},
      budget: { maxTokens: 100_000 },
    };
    const ids = ['a', 'b', 'c', 'd'];
    const heights = [320, 44, 188, 252];
    const graph: GraphIR = {
      graphId: 'anchor-fork-four',
      version: 1,
      nodes: [
        step,
        ...ids.map((id, index): ArtifactNode => ({
          id,
          nodeType: 'artifact',
          label: `很长的分叉产物名称第 ${String(index + 1)} 项`,
          dataType: { media: 'markdown', cardinality: 'single' },
        })),
      ],
      edges: ids.map((id) => ({
        id: `e-${id}`,
        source: 'review',
        target: id,
        slot: 'source',
        kind: 'data' as const,
        direction: 'step_to_artifact' as const,
      })),
      blackboardSchemaVersion: 1,
    };
    const nodeSizes = new Map<string, { width: number; height: number }>([
      ['review', { width: 232, height: 168 }],
      ...ids.map((id, index) => [id, { width: 276, height: heights[index]! }] as const),
    ]);
    const positions = relaxOverlaps(await layoutGraph(graph, { nodeSizes }), { nodeSizes });
    expect(hasOverlappingCards(positions, { nodeSizes })).toBe(false);
  });

  it('lays out a single node and an empty graph without a row-alignment crash', async () => {
    const single: GraphIR = {
      graphId: 'anchor-single',
      version: 1,
      nodes: [
        { id: 'only', nodeType: 'artifact', label: 'only', dataType: { media: 'markdown', cardinality: 'single' } },
      ],
      edges: [],
      blackboardSchemaVersion: 1,
    };
    const singlePositions = await layoutGraph(single, {
      nodeSizes: new Map([['only', { width: 276, height: 188 }]]),
    });
    expect(Number.isFinite(singlePositions.only!.x)).toBe(true);
    expect(Number.isFinite(singlePositions.only!.y)).toBe(true);

    const empty: GraphIR = { graphId: 'anchor-empty', version: 1, nodes: [], edges: [], blackboardSchemaVersion: 1 };
    expect(await layoutGraph(empty)).toEqual({});
  });
});
