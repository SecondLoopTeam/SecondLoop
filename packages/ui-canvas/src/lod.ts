/**
 * Level-of-detail tiers for the canvas.
 *
 * Zoomed out, a card only needs to say which skill it is and whether it is healthy;
 * zoomed in, an operator is inspecting one node and wants the hashes. Deciding this
 * from a single number keeps the rendering components free of threshold literals.
 */

export type LodTier = 'overview' | 'standard' | 'detail';

/** Below this zoom the canvas is a map, not a workspace. */
export const OVERVIEW_MAX_ZOOM = 0.4;

/** At or above this zoom a single card is the subject. */
export const DETAIL_MIN_ZOOM = 1.5;

/** The zoom range the canvas is allowed to hold. Mirrors React Flow's min/max zoom. */
export const MIN_CANVAS_ZOOM = 0.1;
export const MAX_CANVAS_ZOOM = 2.5;

/** Where a non-finite zoom lands. One-to-one keeps the card in its normal working tier. */
export const DEFAULT_CANVAS_ZOOM = 1;

/**
 * Coerce whatever the viewport store reports into a usable zoom.
 *
 * During a fit the store can briefly expose `NaN` (a zero-size container divided against a
 * zero-size node bbox). Rendering must never throw on that: a transient bad frame is a
 * reason to draw the normal tier, not to unmount the whole workbench. Finite values outside
 * the canvas range are clamped; non-finite values fall back to the default.
 */
export function safeZoom(zoom: number | undefined | null): number {
  if (typeof zoom !== 'number' || !Number.isFinite(zoom)) return DEFAULT_CANVAS_ZOOM;
  return Math.min(MAX_CANVAS_ZOOM, Math.max(MIN_CANVAS_ZOOM, zoom));
}

export function lodForZoom(zoom: number | undefined | null): LodTier {
  const value = safeZoom(zoom);
  if (value < OVERVIEW_MAX_ZOOM) return 'overview';
  if (value < DETAIL_MIN_ZOOM) return 'standard';
  return 'detail';
}

/**
 * What the zoom cluster shows for a given viewport zoom.
 *
 * The percentage is rounded for display, but the button limits are judged against the real
 * zoom so a button disables exactly at the canvas range instead of one notch past it. A
 * small epsilon absorbs the floating-point residue React Flow leaves after clamping
 * (0.12 / 1.2 is not exactly 0.1).
 */
export interface ZoomReadout {
  /** The integer percentage the indicator displays. */
  zoomPercent: number;
  /** True while there is room to zoom in; false at the canvas maximum. */
  canZoomIn: boolean;
  /** True while there is room to zoom out; false at the canvas minimum. */
  canZoomOut: boolean;
}

export function zoomReadout(zoom: number | undefined | null): ZoomReadout {
  const value = safeZoom(zoom);
  return {
    zoomPercent: Math.round(value * 100),
    canZoomIn: value < MAX_CANVAS_ZOOM - 1e-4,
    canZoomOut: value > MIN_CANVAS_ZOOM + 1e-4,
  };
}
