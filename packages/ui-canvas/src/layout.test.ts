import { describe, expect, it } from 'vitest';
import type { ArtifactNode, BipartiteEdge, GraphIR, PortSpec, StepNode } from '@secondloop/core';
import { layoutGraph } from './layout.js';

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
    budget: { maxSteps: 15, maxTokens: 100_000, timeoutSec: 180 },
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
      budget: { maxSteps: 15, maxTokens: 100_000, timeoutSec: 180 },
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
