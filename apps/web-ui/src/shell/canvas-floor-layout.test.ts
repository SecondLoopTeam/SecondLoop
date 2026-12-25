import { describe, expect, it } from 'vitest';
import {
  CANVAS_FLOOR_GAP_PX,
  CANVAS_FLOOR_INSET_PX,
  CANVAS_MINIMAP_HEIGHT_PX,
  CANVAS_MINIMAP_WIDTH_PX,
  CANVAS_ZOOM_CLUSTER_WIDTH_PX,
  DIFF_PREVIEW_BETWEEN_MIN_CANVAS_PX,
  DIFF_PREVIEW_FLOOR_LIFT_PX,
  DIFF_PREVIEW_LEFT_CLEARANCE_PX,
  DIFF_PREVIEW_LIFTED_MIN_CANVAS_PX,
  DIFF_PREVIEW_MAX_WIDTH_PX,
  DIFF_PREVIEW_NARROW_MARGIN_PX,
  DIFF_PREVIEW_RIGHT_CLEARANCE_PX,
  diffPreviewPlacementForCanvasWidth,
  diffPreviewSheetWidth,
} from './canvas-floor-layout.js';

/**
 * Executable geometry locks for the diff preview placement. The browser audit covers the
 * rendered result; these assertions make the arithmetic reviewable in CI, including the
 * rail-open cases where the visible canvas is only 600–760px wide.
 */
function canvasWidth(viewportWidth: number, railExpanded: boolean): number {
  const agentPanelWidth = 420;
  const railExpandedWidth = 260;
  return viewportWidth - agentPanelWidth - (railExpanded ? railExpandedWidth : 0);
}

describe('diff preview canvas-floor geometry', () => {
  it('derives each clearance from the cluster sizes instead of magic pixels', () => {
    expect(DIFF_PREVIEW_LEFT_CLEARANCE_PX).toBe(
      CANVAS_FLOOR_INSET_PX + CANVAS_ZOOM_CLUSTER_WIDTH_PX + CANVAS_FLOOR_GAP_PX,
    );
    expect(DIFF_PREVIEW_RIGHT_CLEARANCE_PX).toBe(
      CANVAS_FLOOR_INSET_PX + CANVAS_MINIMAP_WIDTH_PX + CANVAS_FLOOR_GAP_PX,
    );
    expect(DIFF_PREVIEW_FLOOR_LIFT_PX).toBe(
      CANVAS_FLOOR_INSET_PX + CANVAS_MINIMAP_HEIGHT_PX + CANVAS_FLOOR_GAP_PX,
    );
    // A lifted sheet sits fully above the tallest floor cluster (the minimap).
    expect(DIFF_PREVIEW_FLOOR_LIFT_PX).toBeGreaterThan(
      CANVAS_FLOOR_INSET_PX + CANVAS_MINIMAP_HEIGHT_PX,
    );
  });

  it('switches placement exactly at the two container breakpoints', () => {
    expect(diffPreviewPlacementForCanvasWidth(DIFF_PREVIEW_LIFTED_MIN_CANVAS_PX - 1)).toBe('sheet');
    expect(diffPreviewPlacementForCanvasWidth(DIFF_PREVIEW_LIFTED_MIN_CANVAS_PX)).toBe('lifted');
    expect(diffPreviewPlacementForCanvasWidth(DIFF_PREVIEW_BETWEEN_MIN_CANVAS_PX - 1)).toBe('lifted');
    expect(diffPreviewPlacementForCanvasWidth(DIFF_PREVIEW_BETWEEN_MIN_CANVAS_PX)).toBe('between');
  });

  it.each([
    ['1280 + sidebar (shared rail collapsed)', 1280, false, 860, 'between'],
    ['1280 + sidebar + shared rail expanded', 1280, true, 600, 'lifted'],
    ['1440 + sidebar (shared rail collapsed)', 1440, false, 1020, 'between'],
    ['1440 + sidebar + shared rail expanded', 1440, true, 760, 'lifted'],
    ['1024 + sidebar only', 1024, false, 604, 'lifted'],
    ['1188 + sidebar only', 1188, false, 768, 'lifted'],
  ] as const)(
    'keeps %s clear of both bottom clusters',
    (_label, viewportWidth, railExpanded, expectedCanvas, expectedPlacement) => {
      const width = canvasWidth(viewportWidth, railExpanded);
      expect(width).toBe(expectedCanvas);
      expect(diffPreviewPlacementForCanvasWidth(width)).toBe(expectedPlacement);
      expect(diffPreviewSheetWidth(width)).toBeGreaterThanOrEqual(400);
      if (expectedPlacement === 'between') {
        // Horizontal clearance from both clusters is guaranteed by the two insets.
        expect(DIFF_PREVIEW_LEFT_CLEARANCE_PX).toBeGreaterThanOrEqual(
          CANVAS_FLOOR_INSET_PX + CANVAS_ZOOM_CLUSTER_WIDTH_PX,
        );
        expect(DIFF_PREVIEW_RIGHT_CLEARANCE_PX).toBeGreaterThanOrEqual(
          CANVAS_FLOOR_INSET_PX + CANVAS_MINIMAP_WIDTH_PX,
        );
        expect(diffPreviewSheetWidth(width)).toBeLessThanOrEqual(DIFF_PREVIEW_MAX_WIDTH_PX);
      } else {
        // A lifted sheet is above the minimap; its width keeps the narrow side margin.
        expect(DIFF_PREVIEW_FLOOR_LIFT_PX).toBeGreaterThan(
          CANVAS_FLOOR_INSET_PX + CANVAS_MINIMAP_HEIGHT_PX,
        );
        expect(diffPreviewSheetWidth(width)).toBeLessThanOrEqual(DIFF_PREVIEW_MAX_WIDTH_PX);
        expect(diffPreviewSheetWidth(width)).toBeLessThanOrEqual(
          width - DIFF_PREVIEW_NARROW_MARGIN_PX * 2,
        );
      }
    },
  );
});
