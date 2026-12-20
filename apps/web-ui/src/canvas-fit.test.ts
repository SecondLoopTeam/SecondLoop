import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * The docked agent panel changes the canvas width. Fitting on the same tick reads the stale,
 * wider width and clips the right-hand nodes under the panel (the 1440px apply-with-panel
 * bug). These guards lock the fix in the canvas package: fit is deferred by two animation
 * frames, and a ResizeObserver re-fits if the width changes while a fit is still pending.
 *
 * Lives in web-ui because the ui-canvas package's tsconfig has `types: []` (no `node:fs`).
 */
function canvas(): string {
  return readFileSync(new URL('../../../packages/ui-canvas/src/Canvas.tsx', import.meta.url), 'utf8');
}

describe('canvas auto-fit', () => {
  it('defers fitView by two animation frames so container width has settled', () => {
    const source = canvas();
    expect(source).toMatch(/requestAnimationFrame\([\s\S]*?requestAnimationFrame\([\s\S]*?fitView\(/u);
  });

  it('re-fits on container resize while a fit is pending', () => {
    const source = canvas();
    expect(source).toContain('ResizeObserver');
    expect(source).toContain('fitPendingRef');
  });

  it('fits with a comfortable padding so nodes do not touch the panel edge', () => {
    // @xyflow/react 13's parsePadding floors a bare number (0.2 → 0px), so fitView padding
    // needs a unit-bearing string to take effect.
    expect(canvas()).toContain("padding: '15%'");
    expect(canvas()).toContain("fitViewOptions={{ padding: '15%' }}");
  });
});