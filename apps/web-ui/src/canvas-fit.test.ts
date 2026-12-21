import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { OVERVIEW_MAX_ZOOM } from '@secondloop/ui-canvas';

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

/**
 * `@xyflow/system`'s `parsePadding`, mirrored for the guard below. A bare number is floored
 * as pixels (the trap that once turned `0.2` into `0px`); a `%` is a fraction of the viewport
 * on each side — which is exactly what made a mid-size canvas over-compress.
 */
function parsePaddingPx(padding: string, viewport: number): number {
  if (padding.endsWith('px')) return Math.floor(Number.parseFloat(padding));
  if (padding.endsWith('%')) return Math.floor(viewport * Number.parseFloat(padding) * 0.01);
  return Math.floor(Number(padding));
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
    // needs a unit-bearing string to take effect. A fixed pixel gutter keeps the margin on a
    // mid-size canvas without the %-relative over-compression that hid the recovery buttons.
    expect(canvas()).toContain("padding: '48px'");
    expect(canvas()).toContain("fitViewOptions={{ padding: '48px' }}");
  });

  it('keeps a representative failure graph out of the overview LOD after auto-fit', () => {
    // Behaviour guard for the regression this fix closes: with '15%' the fit zoom of the
    // p0-run-path fixture fell to ~0.365 at 1280×900, below OVERVIEW_MAX_ZOOM, so the failed
    // card's 「仅重试此步 / 重跑下游」 buttons were hidden until a manual zoom-in.
    //
    // The bbox is the live flow-space bounds of that 13-node, 3-branch, 2-approval graph,
    // measured on the canvas; the viewport height is the 900px window minus the ~77px top bar.
    // Fixed here so the guard tests the fit maths (real source padding × real bbox), not a
    // rendered graph.
    const bbox = { width: 2456, height: 788.5 };
    const viewportHeight = 823;

    const paddings = [...canvas().matchAll(/padding: '([^']+)'/gu)].map((match) => match[1]);
    const padding = paddings[0];
    if (padding === undefined) throw new Error('no string fitView padding found in Canvas.tsx');
    // All fit paths must agree on one value.
    expect(new Set(paddings).size).toBe(1);

    for (const width of [1280, 1440]) {
      const paddingX = parsePaddingPx(padding, width);
      const paddingY = parsePaddingPx(padding, viewportHeight);
      const zoom = Math.min(
        (width - 2 * paddingX) / bbox.width,
        (viewportHeight - 2 * paddingY) / bbox.height,
      );
      expect(zoom).toBeGreaterThanOrEqual(OVERVIEW_MAX_ZOOM);
    }
  });
});
