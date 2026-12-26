import { describe, expect, it } from 'vitest';
import type { EdgePillBox } from './edge-pill.js';
import { EDGE_PILL_GAP, EDGE_PILL_MAX_WIDTH, estimatePillSize, placeEdgePill } from './edge-pill.js';

function pillRect(
  placement: { x: number; y: number },
  size: { width: number; height: number },
): EdgePillBox {
  return {
    x: placement.x - size.width / 2,
    y: placement.y - size.height / 2,
    width: size.width,
    height: size.height,
  };
}

function distance(a: EdgePillBox, b: EdgePillBox): number {
  const dx = Math.max(b.x - (a.x + a.width), a.x - (b.x + b.width), 0);
  const dy = Math.max(b.y - (a.y + a.height), a.y - (b.y + b.height), 0);
  return Math.hypot(dx, dy);
}

const pill = { width: 120, height: 22 };
const source: EdgePillBox = { x: 0, y: 0, width: 100, height: 80 };
const target: EdgePillBox = { x: 300, y: 0, width: 100, height: 80 };

describe('placeEdgePill', () => {
  it('clamps a midpoint that sits too close to the source card to the 8px corridor', () => {
    const placement = placeEdgePill({
      source,
      target,
      midpoint: { x: 120, y: 40 },
      pill,
      gap: EDGE_PILL_GAP,
    });

    expect(placement.visible).toBe(true);
    expect(placement.placement).toBe('between');
    // leftEdge 100 + gap 8 + half pill 60 = 168.
    expect(placement.x).toBe(168);
    const rect = pillRect(placement, pill);
    expect(distance(rect, source)).toBeGreaterThanOrEqual(EDGE_PILL_GAP);
    expect(distance(rect, target)).toBeGreaterThanOrEqual(EDGE_PILL_GAP);
  });

  it('clamps a midpoint near the target card to the right-hand bound', () => {
    const placement = placeEdgePill({
      source,
      target,
      midpoint: { x: 295, y: 40 },
      pill,
      gap: 8,
    });

    // rightEdge 300 - gap 8 - half pill 60 = 232.
    expect(placement.x).toBe(232);
    expect(distance(pillRect(placement, pill), target)).toBeGreaterThanOrEqual(8);
  });

  it('lifts the pill above the line when the horizontal corridor is too narrow', () => {
    const tight: EdgePillBox = { x: 150, y: 0, width: 100, height: 80 };
    const placement = placeEdgePill({
      source,
      target: tight,
      midpoint: { x: 125, y: 40 },
      pill,
      gap: 8,
    });

    expect(placement.visible).toBe(true);
    expect(placement.placement).toBe('above');
    // The pill's bottom edge sits 8px above the higher card top (y = 0).
    expect(placement.y + pill.height / 2).toBeLessThanOrEqual(-8);
    const rect = pillRect(placement, pill);
    expect(distance(rect, source)).toBeGreaterThanOrEqual(8);
    expect(distance(rect, tight)).toBeGreaterThanOrEqual(8);
  });

  it('prefers the collision-free original midpoint when the target card is lower than the source', () => {
    const lower: EdgePillBox = { x: 150, y: 200, width: 100, height: 80 };
    const placement = placeEdgePill({
      source,
      target: lower,
      midpoint: { x: 125, y: 140 },
      pill,
      gap: 8,
    });

    expect(placement.visible).toBe(true);
    expect(placement.placement).toBe('midpoint');
    expect(placement.x).toBe(125);
    expect(placement.y).toBe(140);
    const rect = pillRect(placement, pill);
    expect(distance(rect, source)).toBeGreaterThanOrEqual(8);
    expect(distance(rect, lower)).toBeGreaterThanOrEqual(8);
  });

  it('keeps the midpoint when neither card has been measured yet', () => {
    const placement = placeEdgePill({
      source: null,
      target: null,
      midpoint: { x: 50, y: 60 },
      pill,
    });
    expect(placement).toEqual({ x: 50, y: 60, visible: true, placement: 'midpoint' });
  });

  it('clamps against the one measured card when the other is missing', () => {
    const placement = placeEdgePill({
      source: null,
      target,
      midpoint: { x: 280, y: 40 },
      pill,
      gap: 8,
    });
    expect(placement.visible).toBe(true);
    expect(distance(pillRect(placement, pill), target)).toBeGreaterThanOrEqual(8);
  });

  it('hides a pill with no usable size', () => {
    const placement = placeEdgePill({
      source,
      target,
      midpoint: { x: 200, y: 40 },
      pill: { width: 0, height: 22 },
    });
    expect(placement.visible).toBe(false);
    expect(placement.placement).toBe('hidden');
  });

  it('estimates a size large enough for CJK and ASCII labels', () => {
    const short = estimatePillSize('文案 · 1 份');
    const long = estimatePillSize('配图 · 3 张 · 缓存');
    expect(short.width).toBeGreaterThan(0);
    expect(long.width).toBeGreaterThan(short.width);
    expect(short.height).toBeGreaterThan(0);
  });

  it('caps the estimated width at EDGE_PILL_MAX_WIDTH so it matches the DOM max-w cap', () => {
    const huge = estimatePillSize('这是一个非常非常长的分支条件'.repeat(10));
    expect(huge.width).toBe(EDGE_PILL_MAX_WIDTH);
    expect(huge.height).toBe(22);
    expect(estimatePillSize('短').width).toBeLessThan(EDGE_PILL_MAX_WIDTH);

    const placement = placeEdgePill({
      source,
      target,
      midpoint: { x: 120, y: 40 },
      pill: huge,
      gap: EDGE_PILL_GAP,
    });
    expect(placement.visible).toBe(true);
    expect(distance(pillRect(placement, huge), source)).toBeGreaterThanOrEqual(EDGE_PILL_GAP);
    expect(distance(pillRect(placement, huge), target)).toBeGreaterThanOrEqual(EDGE_PILL_GAP);
  });

  it('stacks two 180px sibling branch labels from one source without overlap at a 48px gap', () => {
    const branchSource: EdgePillBox = { x: 76, y: 0, width: 200, height: 60 };
    const targetA: EdgePillBox = { x: 324, y: 0, width: 200, height: 60 };
    const targetB: EdgePillBox = { x: 324, y: 240, width: 200, height: 60 };
    const size = estimatePillSize('超长分支条件'.repeat(30));
    expect(size.width).toBe(EDGE_PILL_MAX_WIDTH);

    const first = placeEdgePill({
      source: branchSource,
      target: targetA,
      midpoint: { x: 300, y: 30 },
      pill: size,
      gap: EDGE_PILL_GAP,
      obstacles: [targetB],
    });
    expect(first.visible).toBe(true);
    const firstRect = pillRect(first, size);
    expect(distance(firstRect, branchSource)).toBeGreaterThanOrEqual(EDGE_PILL_GAP);
    expect(distance(firstRect, targetA)).toBeGreaterThanOrEqual(EDGE_PILL_GAP);
    expect(distance(firstRect, targetB)).toBeGreaterThanOrEqual(EDGE_PILL_GAP);

    const second = placeEdgePill({
      source: branchSource,
      target: targetB,
      midpoint: { x: 300, y: 30 },
      pill: size,
      gap: EDGE_PILL_GAP,
      obstacles: [targetA],
      occupied: [firstRect],
    });
    expect(second.visible).toBe(true);
    const secondRect = pillRect(second, size);
    expect(distance(secondRect, branchSource)).toBeGreaterThanOrEqual(EDGE_PILL_GAP);
    expect(distance(secondRect, targetA)).toBeGreaterThanOrEqual(EDGE_PILL_GAP);
    expect(distance(secondRect, targetB)).toBeGreaterThanOrEqual(EDGE_PILL_GAP);
    expect(distance(secondRect, firstRect)).toBeGreaterThanOrEqual(EDGE_PILL_GAP);
    expect(first.x === second.x && first.y === second.y).toBe(false);
  });

  it('clears a third neighbouring card above the right column and keeps siblings distinct', () => {
    const branchSource: EdgePillBox = { x: 76, y: 0, width: 200, height: 60 };
    const upperNeighbour: EdgePillBox = { x: 324, y: -120, width: 200, height: 120 };
    const targetA: EdgePillBox = { x: 324, y: 240, width: 200, height: 60 };
    const targetB: EdgePillBox = { x: 324, y: 480, width: 200, height: 60 };
    const size = estimatePillSize('超长分支条件'.repeat(30));

    const first = placeEdgePill({
      source: branchSource,
      target: targetA,
      midpoint: { x: 300, y: 30 },
      pill: size,
      gap: EDGE_PILL_GAP,
      obstacles: [upperNeighbour, targetB],
    });
    expect(first.visible).toBe(true);
    const firstRect = pillRect(first, size);
    for (const card of [branchSource, upperNeighbour, targetA, targetB]) {
      expect(distance(firstRect, card)).toBeGreaterThanOrEqual(EDGE_PILL_GAP);
    }

    const second = placeEdgePill({
      source: branchSource,
      target: targetB,
      midpoint: { x: 300, y: 30 },
      pill: size,
      gap: EDGE_PILL_GAP,
      obstacles: [upperNeighbour, targetA],
      occupied: [firstRect],
    });
    expect(second.visible).toBe(true);
    const secondRect = pillRect(second, size);
    for (const card of [branchSource, upperNeighbour, targetA, targetB]) {
      expect(distance(secondRect, card)).toBeGreaterThanOrEqual(EDGE_PILL_GAP);
    }
    expect(distance(secondRect, firstRect)).toBeGreaterThanOrEqual(EDGE_PILL_GAP);
    expect(firstRect.y + firstRect.height).toBeLessThan(upperNeighbour.y + upperNeighbour.height);
  });

  it('ignores a far unrelated card and keeps local labels at y=-19 and y=-49 (P1-B)', () => {
    const localSource: EdgePillBox = { x: 0, y: 0, width: 100, height: 60 };
    const localTarget: EdgePillBox = { x: 148, y: 0, width: 100, height: 60 };
    const farCard: EdgePillBox = { x: 1300, y: -1200, width: 100, height: 80 };
    const size = estimatePillSize('超长分支条件'.repeat(30));
    expect(size.width).toBe(EDGE_PILL_MAX_WIDTH);

    const first = placeEdgePill({
      source: localSource,
      target: localTarget,
      midpoint: { x: 100, y: 50 },
      pill: size,
      gap: EDGE_PILL_GAP,
      obstacles: [farCard],
    });
    expect(first.visible).toBe(true);
    expect(first.placement).toBe('above');
    expect(first.x).toBe(100);
    expect(first.y).toBe(-19);
    const firstRect = pillRect(first, size);
    for (const card of [localSource, localTarget, farCard]) {
      expect(distance(firstRect, card)).toBeGreaterThanOrEqual(EDGE_PILL_GAP);
    }

    const second = placeEdgePill({
      source: localSource,
      target: localTarget,
      midpoint: { x: 100, y: 50 },
      pill: size,
      gap: EDGE_PILL_GAP,
      obstacles: [farCard],
      occupied: [firstRect],
    });
    expect(second.visible).toBe(true);
    expect(second.x).toBe(100);
    expect(second.y).toBe(-49);
    expect(second.y).not.toBe(-1219);
    const secondRect = pillRect(second, size);
    for (const card of [localSource, localTarget, farCard]) {
      expect(distance(secondRect, card)).toBeGreaterThanOrEqual(EDGE_PILL_GAP);
    }
    expect(distance(secondRect, firstRect)).toBeGreaterThanOrEqual(EDGE_PILL_GAP);
  });

  it('keeps the original midpoint when it is clear of all cards on a wide edge', () => {
    const wideSource: EdgePillBox = { x: 0, y: 0, width: 100, height: 60 };
    const wideTarget: EdgePillBox = { x: 400, y: 0, width: 100, height: 60 };
    const obstacle: EdgePillBox = { x: 200, y: 200, width: 100, height: 60 };
    const placement = placeEdgePill({
      source: wideSource,
      target: wideTarget,
      midpoint: { x: 300, y: 30 },
      pill: { width: 180, height: 22 },
      gap: EDGE_PILL_GAP,
      obstacles: [obstacle],
    });
    expect(placement).toEqual({ x: 300, y: 30, visible: true, placement: 'midpoint' });
  });
});
