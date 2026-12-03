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

export function lodForZoom(zoom: number): LodTier {
  if (!Number.isFinite(zoom)) {
    throw new RangeError(`zoom must be a finite number, received ${String(zoom)}`);
  }
  if (zoom < OVERVIEW_MAX_ZOOM) return 'overview';
  if (zoom < DETAIL_MIN_ZOOM) return 'standard';
  return 'detail';
}
