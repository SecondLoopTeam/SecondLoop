import { describe, expect, it } from 'vitest';
import type { ArtifactNode, BipartiteEdge, GraphIR, PortSpec, StepNode } from '@secondloop/core';
import { DEFAULT_NODE_HEIGHT, DEFAULT_NODE_WIDTH, layoutGraph } from './layout.js';
import {
  MAX_NODE_DISPLACEMENT,
  MIN_NODE_GAP,
  RELAXATION_EPSILON,
  hasOverlappingCards,
  relaxOverlaps,
} from './physics.js';

type Point = { x: number; y: number };

/** Float arithmetic never lands exactly on the gap, so every bound allows a hair of slack. */
const EPSILON = 1e-9;

/** Two cards are clear of each other once either axis has the gap between them. */
function clearance(a: Point, b: Point): number {
  const horizontal = Math.abs(a.x - b.x) - DEFAULT_NODE_WIDTH;
  const vertical = Math.abs(a.y - b.y) - DEFAULT_NODE_HEIGHT;
  return Math.max(horizontal, vertical);
}

function distance(a: Point, b: Point): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

function pile(ids: readonly string[]): Record<string, Point> {
  const positions: Record<string, Point> = {};
  for (const id of ids) positions[id] = { x: 0, y: 0 };
  return positions;
}

describe('relaxOverlaps', () => {
  it('separates two exactly overlapping cards by at least the minimum gap', () => {
    const relaxed = relaxOverlaps({ a: { x: 0, y: 0 }, b: { x: 0, y: 0 } });

    expect(clearance(relaxed.a!, relaxed.b!)).toBeGreaterThanOrEqual(MIN_NODE_GAP - EPSILON);
  });

  it('leaves an already well-spaced layout untouched', () => {
    const positions = {
      a: { x: 0, y: 0 },
      b: { x: 400, y: 0 },
      c: { x: 800, y: 40 },
    };

    expect(relaxOverlaps(positions)).toEqual(positions);
  });

  it('is deterministic and ignores the order the map was built in', () => {
    const positions = { c: { x: 10, y: 0 }, a: { x: 0, y: 0 }, b: { x: 5, y: 5 } };
    const reordered = { a: { x: 0, y: 0 }, b: { x: 5, y: 5 }, c: { x: 10, y: 0 } };

    expect(relaxOverlaps(positions)).toEqual(relaxOverlaps(positions));
    expect(relaxOverlaps(reordered)).toEqual(relaxOverlaps(positions));
  });

  it('keeps the left-to-right order of a chain', () => {
    const relaxed = relaxOverlaps({
      a: { x: 0, y: 0 },
      b: { x: 130, y: 0 },
      c: { x: 260, y: 0 },
    });

    expect(relaxed.a!.x).toBeLessThan(relaxed.b!.x);
    expect(relaxed.b!.x).toBeLessThan(relaxed.c!.x);
  });

  it('never moves a card further than the displacement clamp', () => {
    const ids = ['n1', 'n2', 'n3', 'n4', 'n5', 'n6', 'n7', 'n8', 'n9'];
    const positions = pile(ids);
    const relaxed = relaxOverlaps(positions);

    const moved = ids.map((id) => distance(relaxed[id]!, positions[id]!));
    expect(Math.max(...moved)).toBeGreaterThan(MIN_NODE_GAP);
    for (const travelled of moved) {
      expect(travelled).toBeLessThanOrEqual(MAX_NODE_DISPLACEMENT + EPSILON);
    }
  });
});

/**
 * Cards are not all one size, and positions are **top-left corners**.
 *
 * The pass used to subtract two top-left corners and compare the result with half of both
 * boxes added together — i.e. it treated a corner difference as a centre difference. For two
 * cards of equal height that is right by accident; for a 320px card above a 112px one it
 * under-reported the overlap by up to 104px, and for the opposite order it pulled apart
 * pairs ELK had already spaced correctly. These assertions are measured on the real AABB
 * edges, so a corner-vs-centre mistake cannot pass.
 */
describe('relaxOverlaps with per-node sizes', () => {
  type Size = { width: number; height: number };

  const IMAGE: Size = { width: 276, height: 320 };
  const STEP: Size = { width: 256, height: 112 };
  const CARD: Size = { width: 276, height: 156 };

  /**
   * The real gap between the two boxes on each axis, minus the required gap: `>= 0` means
   * the pair has the gap between its edges. Negative means the boxes are that far inside
   * each other (or closer than the gap).
   */
  function aabbClearance(
    a: Point,
    aSize: Size,
    b: Point,
    bSize: Size,
  ): { x: number; y: number } {
    const gapX = Math.max(b.x - (a.x + aSize.width), a.x - (b.x + bSize.width));
    const gapY = Math.max(b.y - (a.y + aSize.height), a.y - (b.y + bSize.height));
    return { x: gapX - MIN_NODE_GAP, y: gapY - MIN_NODE_GAP };
  }

  function expectClear(
    positions: Record<string, Point>,
    a: string,
    b: string,
    sizes: Map<string, Size>,
    slack: number,
  ): void {
    const clear = aabbClearance(positions[a]!, sizes.get(a)!, positions[b]!, sizes.get(b)!);
    expect(Math.max(clear.x, clear.y), `${a} vs ${b}`).toBeGreaterThanOrEqual(-slack);
  }

  it('catches a tall card on top of a short one that equal-size maths called clear', () => {
    // 0..320 over 264..376: 56px of real overlap, while the old corner-difference formula
    // measured 264 = 216 + 48 and reported the pair as clear.
    const nodeSizes = new Map<string, Size>([
      ['img', IMAGE],
      ['step', STEP],
    ]);
    const positions = { img: { x: 0, y: 0 }, step: { x: 0, y: 264 } };

    expect(hasOverlappingCards(positions, { nodeSizes })).toBe(true);
    const relaxed = relaxOverlaps(positions, { nodeSizes });
    expect(hasOverlappingCards(relaxed, { nodeSizes })).toBe(false);
    expectClear(relaxed, 'img', 'step', nodeSizes, RELAXATION_EPSILON);
  });

  it('leaves a legitimately clear short-above-tall column alone', () => {
    // 0..112 then 200..520: a real 88px gap. The corner-difference formula saw |dy| = 200
    // and pulled the two apart, rearranging a layout ELK had got right.
    const nodeSizes = new Map<string, Size>([
      ['img', IMAGE],
      ['step', STEP],
    ]);
    const positions = { step: { x: 0, y: 0 }, img: { x: 0, y: 200 } };

    expect(hasOverlappingCards(positions, { nodeSizes })).toBe(false);
    expect(relaxOverlaps(positions, { nodeSizes })).toEqual(positions);
  });

  it.each([
    ['tall above short', { img: { x: 0, y: 0 }, step: { x: 0, y: 100 } }],
    ['short above tall', { step: { x: 0, y: 0 }, img: { x: 0, y: 100 } }],
  ])('clears a %s pair by their own boxes', (_label, positions) => {
    const nodeSizes = new Map<string, Size>([
      ['img', IMAGE],
      ['step', STEP],
    ]);
    const relaxed = relaxOverlaps(positions, { nodeSizes });
    expectClear(relaxed, 'img', 'step', nodeSizes, RELAXATION_EPSILON);
  });

  it('leaves zero overlap in a same-column stack of mixed-height cards', () => {
    // A pair clears exactly; a three-card pile stops within the pass's sub-pixel accuracy
    // contract (`RELAXATION_EPSILON`), which is invisible on screen and documented.
    const nodeSizes = new Map<string, Size>([
      ['img', IMAGE],
      ['step', STEP],
      ['card', CARD],
    ]);
    // Deliberately stacked far too tightly for the tall card.
    const relaxed = relaxOverlaps(
      {
        img: { x: 0, y: 0 },
        step: { x: 0, y: 120 },
        card: { x: 0, y: 240 },
      },
      { nodeSizes },
    );

    const ids = ['img', 'step', 'card'] as const;
    for (let first = 0; first < ids.length; first += 1) {
      for (let second = first + 1; second < ids.length; second += 1) {
        expectClear(relaxed, ids[first]!, ids[second]!, nodeSizes, RELAXATION_EPSILON);
      }
    }
  });

  it('reports overlap with the same per-node boxes it separates with', () => {
    const nodeSizes = new Map<string, Size>([
      ['img', IMAGE],
      ['step', STEP],
    ]);
    // Far enough apart for two 260×160 cards but not for a 320px-tall one over a 112px card.
    const positions = { img: { x: 0, y: 0 }, step: { x: 0, y: 200 } };
    expect(hasOverlappingCards(positions, { nodeSizes })).toBe(true);
    expect(hasOverlappingCards(relaxOverlaps(positions, { nodeSizes }), { nodeSizes })).toBe(false);
  });

  it('finds no overlap in what ELK laid out with the same per-node boxes', async () => {
    // A fork's candidates share one column, so this is the layout that used to stack a tall
    // card onto its short neighbour.
    const nodeSizes = new Map<string, Size>([
      ['review', STEP],
      ['img', IMAGE],
      ['step', STEP],
      ['card', CARD],
    ]);
    const positions = await layoutGraph(forkGraph(), { nodeSizes });

    expect(Object.keys(positions).sort()).toEqual(['card', 'img', 'review', 'step']);
    expect(hasOverlappingCards(positions, { nodeSizes })).toBe(false);
  });
});

/** A step forking to three artifacts of different heights: one column, three boxes. */
function forkGraph(): GraphIR {
  const port = (slot: string): PortSpec => ({
    slot,
    label: slot,
    required: false,
    dataType: { media: 'markdown', cardinality: 'single' },
  });
  const step: StepNode = {
    id: 'review',
    nodeType: 'step',
    label: 'review',
    kind: 'skill',
    executionTier: 'fast',
    inputs: [port('draft')],
    outputs: [port('a'), port('b'), port('c')],
    config: {},
    budget: { maxSteps: 15, maxTokens: 100_000, timeoutSec: 180 },
  };
  const artifact = (id: string): ArtifactNode => ({
    id,
    nodeType: 'artifact',
    label: id,
    dataType: { media: 'markdown', cardinality: 'single' },
  });
  const branch = (id: string, target: string, slot: string): BipartiteEdge => ({
    id,
    source: 'review',
    target,
    slot,
    kind: 'branch',
    direction: 'step_to_artifact',
  });
  return {
    graphId: 'g',
    version: 1,
    nodes: [step, artifact('img'), artifact('step'), artifact('card')],
    edges: [branch('e1', 'img', 'a'), branch('e2', 'step', 'b'), branch('e3', 'card', 'c')],
    blackboardSchemaVersion: 1,
  };
}
