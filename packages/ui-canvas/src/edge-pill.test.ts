import { describe, expect, it } from 'vitest';
import type { EdgePillBox } from './edge-pill.js';
import { EDGE_PILL_GAP, estimatePillSize, placeEdgePill } from './edge-pill.js';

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

  it('keeps the 8px clearance when the target card is lower than the source', () => {
    const lower: EdgePillBox = { x: 150, y: 200, width: 100, height: 80 };
    const placement = placeEdgePill({
      source,
      target: lower,
      midpoint: { x: 125, y: 140 },
      pill,
      gap: 8,
    });

    expect(placement.visible).toBe(true);
    expect(placement.placement).toBe('above');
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
});
