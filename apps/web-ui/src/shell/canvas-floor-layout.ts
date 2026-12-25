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

export const DIFF_PREVIEW_MAX_WIDTH_PX = 620;
/** Side margin used when the sheet is lifted above the clusters instead of squeezed. */
export const DIFF_PREVIEW_NARROW_MARGIN_PX = 12;

export const DIFF_PREVIEW_LEFT_CLEARANCE_PX =
  CANVAS_FLOOR_INSET_PX + CANVAS_ZOOM_CLUSTER_WIDTH_PX + CANVAS_FLOOR_GAP_PX;
export const DIFF_PREVIEW_RIGHT_CLEARANCE_PX =
  CANVAS_FLOOR_INSET_PX + CANVAS_MINIMAP_WIDTH_PX + CANVAS_FLOOR_GAP_PX;
export const DIFF_PREVIEW_FLOOR_LIFT_PX =
  CANVAS_FLOOR_INSET_PX + CANVAS_MINIMAP_HEIGHT_PX + CANVAS_FLOOR_GAP_PX;

/**
 * Container-query switch points, kept in sync with the `@min-[36rem]` / `@min-[52rem]`
 * classes on the sheet. Below 576px the sheet remains a full-width phone bottom sheet;
 * 576–831px lifts it above the clusters; 832px+ has room to sit between them.
 */
export const DIFF_PREVIEW_LIFTED_MIN_CANVAS_PX = 576;
export const DIFF_PREVIEW_BETWEEN_MIN_CANVAS_PX = 832;

export type DiffPreviewPlacement = 'sheet' | 'lifted' | 'between';

export function diffPreviewPlacementForCanvasWidth(canvasWidth: number): DiffPreviewPlacement {
  if (canvasWidth < DIFF_PREVIEW_LIFTED_MIN_CANVAS_PX) return 'sheet';
  if (canvasWidth < DIFF_PREVIEW_BETWEEN_MIN_CANVAS_PX) return 'lifted';
  return 'between';
}

/** The width the preview sheet can actually use in each placement. */
export function diffPreviewSheetWidth(canvasWidth: number): number {
  switch (diffPreviewPlacementForCanvasWidth(canvasWidth)) {
    case 'sheet':
      return canvasWidth;
    case 'lifted':
      return Math.min(
        DIFF_PREVIEW_MAX_WIDTH_PX,
        canvasWidth - DIFF_PREVIEW_NARROW_MARGIN_PX * 2,
      );
    case 'between':
      return Math.min(
        DIFF_PREVIEW_MAX_WIDTH_PX,
        canvasWidth - DIFF_PREVIEW_LEFT_CLEARANCE_PX - DIFF_PREVIEW_RIGHT_CLEARANCE_PX,
      );
  }
}

/**
 * The custom properties the sheet's responsive classes read. Set inline on the sheet so the
 * numeric geometry lives in one TS module; the class list only names the variables.
 */
export function diffPreviewFloorStyle(): CSSProperties {
  return {
    '--sl-diff-preview-left-clearance': `${DIFF_PREVIEW_LEFT_CLEARANCE_PX}px`,
    '--sl-diff-preview-right-clearance': `${DIFF_PREVIEW_RIGHT_CLEARANCE_PX}px`,
    '--sl-diff-preview-floor-lift': `${DIFF_PREVIEW_FLOOR_LIFT_PX}px`,
    '--sl-diff-preview-max-width': `${DIFF_PREVIEW_MAX_WIDTH_PX}px`,
    '--sl-diff-preview-narrow-margin': `${DIFF_PREVIEW_NARROW_MARGIN_PX}px`,
  } as CSSProperties;
}
