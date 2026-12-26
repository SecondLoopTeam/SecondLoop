import type { CSSProperties } from 'react';

/**
 * Geometry shared by the canvas floor chrome and the AI diff preview sheet.
 *
 * The bottom-left ZoomCluster and the bottom-right React Flow MiniMap sit at fixed corners.
 * The preview sheet has to stay clear of both on a narrow desktop canvas, so its clearances
 * are derived from the same component sizes here instead of hard-coded pixels in a class.
 *
 * The values are layout facts, not theme tokens: React Flow's MiniMap is 200×150 CSS px plus
 * its 1px border (202×152 measured), and the zoom cluster measures ~160px wide at its widest
 * (four icon buttons, the percentage readout and the divider). If either component changes
 * size, only this file changes.
 */
export const CANVAS_FLOOR_INSET_PX = 12;
export const CANVAS_ZOOM_CLUSTER_WIDTH_PX = 160;
export const CANVAS_MINIMAP_WIDTH_PX = 202;
export const CANVAS_MINIMAP_HEIGHT_PX = 152;
/** Breathing room kept between the preview sheet and either bottom cluster. */
export const CANVAS_FLOOR_GAP_PX = 20;

/**
 * The collapsed Live Watch overlay (Issue #136): a 460px-wide floating panel pinned to the
 * bottom-right corner (`right-4 bottom-4`), roughly 420px tall with its header, 16:10 frame
 * and footer. While it is open the minimap is hidden and the diff sheet must lift above the
 * overlay instead of sitting under it. These are layout facts kept beside the other floor
 * measurements so the geometry is reviewable in one module.
 */
export const LIVE_WATCH_INSET_PX = 16;
export const LIVE_WATCH_COLLAPSED_WIDTH_PX = 460;
export const LIVE_WATCH_COLLAPSED_HEIGHT_PX = 420;
/** Collapsed overlay must leave this much viewport height for canvas chrome + diff sheet. */
export const LIVE_WATCH_MAX_VIEWPORT_INSET_PX = 280;

export const LIVE_WATCH_RIGHT_CLEARANCE_PX =
  LIVE_WATCH_INSET_PX + LIVE_WATCH_COLLAPSED_WIDTH_PX + CANVAS_FLOOR_GAP_PX;
export const LIVE_WATCH_FLOOR_LIFT_PX =
  LIVE_WATCH_INSET_PX + LIVE_WATCH_COLLAPSED_HEIGHT_PX + CANVAS_FLOOR_GAP_PX;

export const DIFF_PREVIEW_MAX_WIDTH_PX = 620;
/** Side margin used when the sheet is lifted above the clusters instead of squeezed. */
export const DIFF_PREVIEW_NARROW_MARGIN_PX = 12;
/** Minimum usable diff width before the sheet switches from side-by-side to lifted. */
export const DIFF_PREVIEW_MIN_WIDTH_PX = 400;

export const DIFF_PREVIEW_LEFT_CLEARANCE_PX =
  CANVAS_FLOOR_INSET_PX + CANVAS_ZOOM_CLUSTER_WIDTH_PX + CANVAS_FLOOR_GAP_PX;
export const DIFF_PREVIEW_RIGHT_CLEARANCE_PX =
  CANVAS_FLOOR_INSET_PX + CANVAS_MINIMAP_WIDTH_PX + CANVAS_FLOOR_GAP_PX;
export const DIFF_PREVIEW_FLOOR_LIFT_PX =
  CANVAS_FLOOR_INSET_PX + CANVAS_MINIMAP_HEIGHT_PX + CANVAS_FLOOR_GAP_PX;
/** Header + footer + vertical padding measured from the rendered diff sheet. */
export const DIFF_PREVIEW_CHROME_HEIGHT_PX = 99;
/** Minimum visible scrollable body kept even when Live Watch is tall. */
export const DIFF_PREVIEW_MIN_BODY_HEIGHT_PX = 96;
export const DIFF_PREVIEW_MIN_HEIGHT_PX =
  DIFF_PREVIEW_CHROME_HEIGHT_PX + DIFF_PREVIEW_MIN_BODY_HEIGHT_PX;

/**
 * Container-query switch points, kept in sync with the `@min-[36rem]` / `@min-[52rem]`
 * classes on the sheet. Below 576px the sheet remains a full-width phone bottom sheet;
 * 576–831px lifts it above the clusters; 832px+ has room to sit between them.
 */
export const DIFF_PREVIEW_LIFTED_MIN_CANVAS_PX = 576;
export const DIFF_PREVIEW_BETWEEN_MIN_CANVAS_PX = 832;
/**
 * With the collapsed Live Watch overlay open, the sheet stays at the bottom only while the
 * canvas can fit the left cluster clearance + a usable diff + the 496px right clearance.
 * Below this width it lifts above the overlay's measured height instead.
 */
export const DIFF_PREVIEW_LIVE_WATCH_SIDE_MIN_CANVAS_PX =
  DIFF_PREVIEW_LEFT_CLEARANCE_PX +
  DIFF_PREVIEW_MIN_WIDTH_PX +
  LIVE_WATCH_RIGHT_CLEARANCE_PX;

export type DiffPreviewPlacement = 'sheet' | 'lifted' | 'between';

export interface DiffPreviewPlacementOptions {
  /** Collapsed Live Watch overlay open: reserve its corner / lift above it. */
  liveWatchOpen?: boolean;
  /** Measured height of the collapsed Live Watch overlay in CSS px. */
  liveWatchHeight?: number;
  /** Actual horizontal clearance where the fixed overlay intersects the canvas, in CSS px. */
  liveWatchRightClearance?: number;
  /** Measured canvas height in CSS px, used to keep the sheet's body from collapsing to 0. */
  canvasHeight?: number;
}

export interface LiveWatchCollapsedOccupancy {
  sessionId: string;
  height: number;
  /** Measured viewport left edge of the fixed overlay. */
  left?: number;
  /** Measured width of the fixed overlay. */
  width?: number;
}

/**
 * The floor reservation is only valid while the Live Watch overlay is mounted, visible, in
 * its collapsed (not expanded) form, and reports a positive measured height for the same
 * session. An expanded full-screen overlay or a closed one must not reserve the corner.
 */
export function liveWatchCollapsedHeightForFloor(
  liveWatch: { sessionId: string } | null,
  visible: boolean,
  occupancy: LiveWatchCollapsedOccupancy | null,
): number | null {
  if (!visible || liveWatch === null || occupancy === null) return null;
  if (occupancy.sessionId !== liveWatch.sessionId) return null;
  return Number.isFinite(occupancy.height) && occupancy.height > 0 ? occupancy.height : null;
}

/**
 * Real horizontal overlap between the canvas and the fixed collapsed Live Watch overlay.
 * The overlay is anchored to the viewport, not the canvas, so a right-hand drawer can hide
 * most of it outside the canvas: e.g. 860px canvas + 420px drawer leaves 76px clearance
 * (56px overlap + 20px gap), not the full 496px.
 */
export function liveWatchRightClearanceForCanvas(
  canvasRight: number,
  liveWatchLeft: number,
  gap: number = CANVAS_FLOOR_GAP_PX,
): number {
  if (!Number.isFinite(canvasRight) || !Number.isFinite(liveWatchLeft)) {
    return LIVE_WATCH_RIGHT_CLEARANCE_PX;
  }
  const overlap = Math.max(0, canvasRight - liveWatchLeft);
  return overlap > 0 ? overlap + gap : 0;
}

/**
 * Bottom lift for the sheet above a collapsed Live Watch overlay of the given measured height.
 * When the canvas height is known, the lift is capped so the sheet always keeps a scrollable
 * minimum body (header/footer stay fixed, the body scrolls) instead of collapsing to 0px.
 */
export function liveWatchFloorLiftForHeight(
  height: number | undefined,
  canvasHeight?: number,
): number {
  const measured =
    height !== undefined && Number.isFinite(height) && height > 0
      ? height
      : LIVE_WATCH_COLLAPSED_HEIGHT_PX;
  const raw = Math.max(
    DIFF_PREVIEW_FLOOR_LIFT_PX,
    LIVE_WATCH_INSET_PX + measured + CANVAS_FLOOR_GAP_PX,
  );
  if (canvasHeight === undefined || !Number.isFinite(canvasHeight) || canvasHeight <= 0) {
    return raw;
  }
  const maxLift = Math.max(0, canvasHeight - DIFF_PREVIEW_MIN_HEIGHT_PX - 12);
  return Math.min(raw, maxLift);
}

function liveWatchRightClearance(options: DiffPreviewPlacementOptions): number {
  const value = options.liveWatchRightClearance;
  return value !== undefined && Number.isFinite(value) && value >= 0
    ? value
    : LIVE_WATCH_RIGHT_CLEARANCE_PX;
}

export function diffPreviewPlacementForCanvasWidth(
  canvasWidth: number,
  options: DiffPreviewPlacementOptions = {},
): DiffPreviewPlacement {
  if (options.liveWatchOpen === true) {
    const minSideWidth =
      DIFF_PREVIEW_LEFT_CLEARANCE_PX +
      DIFF_PREVIEW_MIN_WIDTH_PX +
      liveWatchRightClearance(options);
    return canvasWidth >= minSideWidth ? 'between' : 'lifted';
  }
  if (canvasWidth < DIFF_PREVIEW_LIFTED_MIN_CANVAS_PX) return 'sheet';
  if (canvasWidth < DIFF_PREVIEW_BETWEEN_MIN_CANVAS_PX) return 'lifted';
  return 'between';
}

/** The width the preview sheet can actually use in each placement. */
export function diffPreviewSheetWidth(
  canvasWidth: number,
  options: DiffPreviewPlacementOptions = {},
): number {
  switch (diffPreviewPlacementForCanvasWidth(canvasWidth, options)) {
    case 'sheet':
      return canvasWidth;
    case 'lifted':
      return Math.min(
        DIFF_PREVIEW_MAX_WIDTH_PX,
        canvasWidth - DIFF_PREVIEW_NARROW_MARGIN_PX * 2,
      );
    case 'between': {
      const rightClearance =
        options.liveWatchOpen === true
          ? liveWatchRightClearance(options)
          : DIFF_PREVIEW_RIGHT_CLEARANCE_PX;
      return Math.min(
        DIFF_PREVIEW_MAX_WIDTH_PX,
        canvasWidth - DIFF_PREVIEW_LEFT_CLEARANCE_PX - rightClearance,
      );
    }
  }
}

/** Height available to the sheet inside the canvas, after its bottom offset and 12px top margin. */
export function diffPreviewMaxHeightForCanvas(
  canvasHeight: number,
  placement: DiffPreviewPlacement,
  options: DiffPreviewPlacementOptions = {},
): number {
  if (!Number.isFinite(canvasHeight) || canvasHeight <= 0) return 0;
  const bottomOffset =
    placement === 'lifted'
      ? options.liveWatchOpen === true
        ? liveWatchFloorLiftForHeight(options.liveWatchHeight, canvasHeight)
        : Math.min(
            DIFF_PREVIEW_FLOOR_LIFT_PX,
            Math.max(0, canvasHeight - DIFF_PREVIEW_MIN_HEIGHT_PX - 12),
          )
      : 0;
  return Math.max(0, canvasHeight - bottomOffset - 12);
}

/**
 * The custom properties the sheet's responsive classes read. Set inline on the sheet so the
 * numeric geometry lives in one TS module; the class list only names the variables.
 */
export function diffPreviewFloorStyle(
  options: DiffPreviewPlacementOptions = {},
): CSSProperties {
  const liveWatchOpen = options.liveWatchOpen === true;
  const actualRightClearance = liveWatchRightClearance(options);
  const rightClearance = liveWatchOpen
    ? actualRightClearance
    : DIFF_PREVIEW_RIGHT_CLEARANCE_PX;
  const floorLift = liveWatchOpen
    ? liveWatchFloorLiftForHeight(options.liveWatchHeight, options.canvasHeight)
    : options.canvasHeight === undefined
      ? DIFF_PREVIEW_FLOOR_LIFT_PX
      : Math.min(
          DIFF_PREVIEW_FLOOR_LIFT_PX,
          Math.max(0, options.canvasHeight - DIFF_PREVIEW_MIN_HEIGHT_PX - 12),
        );
  return {
    '--sl-diff-preview-left-clearance': `${DIFF_PREVIEW_LEFT_CLEARANCE_PX}px`,
    '--sl-diff-preview-right-clearance': `${rightClearance}px`,
    '--sl-diff-preview-live-watch-right-clearance': `${actualRightClearance}px`,
    '--sl-diff-preview-floor-lift': `${floorLift}px`,
    '--sl-diff-preview-max-width': `${DIFF_PREVIEW_MAX_WIDTH_PX}px`,
    '--sl-diff-preview-narrow-margin': `${DIFF_PREVIEW_NARROW_MARGIN_PX}px`,
  } as CSSProperties;
}
