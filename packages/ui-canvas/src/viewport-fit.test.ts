import { describe, expect, it } from 'vitest';
import {
  isUsableViewportBox,
  isUsableViewportSize,
  unionViewportBoxes,
  viewportBoxForNode,
} from './viewport-fit.js';

const SIZE = { width: 232, height: 68 };

describe('viewport geometry guards', () => {
  it('rejects zero, negative and non-finite container sizes', () => {
    expect(isUsableViewportSize(0, 900)).toBe(false);
    expect(isUsableViewportSize(1280, 0)).toBe(false);
    expect(isUsableViewportSize(-1, 900)).toBe(false);
    expect(isUsableViewportSize(Number.NaN, 900)).toBe(false);
    expect(isUsableViewportSize(1280, Number.POSITIVE_INFINITY)).toBe(false);
    expect(isUsableViewportSize(1280, 900)).toBe(true);
  });

  it('rejects empty or non-finite boxes', () => {
    expect(isUsableViewportBox(null)).toBe(false);
    expect(isUsableViewportBox({ x: 0, y: 0, width: 0, height: 0 })).toBe(false);
    expect(isUsableViewportBox({ x: Number.NaN, y: 0, width: 10, height: 10 })).toBe(false);
    expect(isUsableViewportBox({ x: 0, y: 0, width: 10, height: 10 })).toBe(true);
  });

  it('falls back to the card size before measurement finishes', () => {
    expect(viewportBoxForNode({ position: { x: 10, y: 20 } }, SIZE)).toEqual({
      x: 10,
      y: 20,
      width: 232,
      height: 68,
    });
  });

  it('returns null for a missing or non-finite node position', () => {
    expect(viewportBoxForNode(null, SIZE)).toBeNull();
    expect(viewportBoxForNode({ position: { x: Number.NaN, y: 0 } }, SIZE)).toBeNull();
  });

  it('returns null when no node box is usable', () => {
    expect(unionViewportBoxes([])).toBeNull();
    expect(unionViewportBoxes([null, undefined])).toBeNull();
  });

  it('unions usable boxes and drops unusable ones', () => {
    expect(
      unionViewportBoxes([
        { x: 0, y: 0, width: 100, height: 50 },
        null,
        { x: 100, y: 100, width: 100, height: 50 },
      ]),
    ).toEqual({ x: 0, y: 0, width: 200, height: 150 });
  });

  it('returns null when the union collapses to zero on either axis', () => {
    expect(unionViewportBoxes([{ x: 0, y: 0, width: 100, height: 0 }])).toBeNull();
  });
});
