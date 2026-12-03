import { describe, expect, it } from 'vitest';
import { DEFAULT_NODE_HEIGHT, DEFAULT_NODE_WIDTH } from './layout.js';
import { MAX_NODE_DISPLACEMENT, MIN_NODE_GAP, relaxOverlaps } from './physics.js';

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
