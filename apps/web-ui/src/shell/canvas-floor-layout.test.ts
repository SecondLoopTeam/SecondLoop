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
  DIFF_PREVIEW_LIVE_WATCH_SIDE_MIN_CANVAS_PX,
  DIFF_PREVIEW_MAX_WIDTH_PX,
  DIFF_PREVIEW_MIN_HEIGHT_PX,
  DIFF_PREVIEW_MIN_WIDTH_PX,
  DIFF_PREVIEW_NARROW_MARGIN_PX,
  DIFF_PREVIEW_RIGHT_CLEARANCE_PX,
  LIVE_WATCH_COLLAPSED_HEIGHT_PX,
  LIVE_WATCH_COLLAPSED_WIDTH_PX,
  LIVE_WATCH_FLOOR_LIFT_PX,
  LIVE_WATCH_INSET_PX,
  LIVE_WATCH_RIGHT_CLEARANCE_PX,
  diffPreviewFloorStyle,
  diffPreviewMaxHeightForCanvas,
  diffPreviewPlacementForCanvasWidth,
  diffPreviewSheetWidth,
  liveWatchCollapsedHeightForFloor,
  liveWatchFloorLiftForHeight,
  liveWatchRightClearanceForCanvas,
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

describe('Live Watch collapsed floor reservation (Issue #136)', () => {
  it('reserves the bottom-right corner for the 460px collapsed overlay', () => {
    expect(LIVE_WATCH_COLLAPSED_WIDTH_PX).toBe(460);
    expect(LIVE_WATCH_RIGHT_CLEARANCE_PX).toBe(
      LIVE_WATCH_INSET_PX + LIVE_WATCH_COLLAPSED_WIDTH_PX + CANVAS_FLOOR_GAP_PX,
    );
    expect(LIVE_WATCH_FLOOR_LIFT_PX).toBe(
      LIVE_WATCH_INSET_PX + LIVE_WATCH_COLLAPSED_HEIGHT_PX + CANVAS_FLOOR_GAP_PX,
    );
    expect(LIVE_WATCH_FLOOR_LIFT_PX).toBeGreaterThan(DIFF_PREVIEW_FLOOR_LIFT_PX);
  });

  it('keeps wide-canvas diffs at the bottom beside the 496px Live Watch clearance', () => {
    expect(DIFF_PREVIEW_LIVE_WATCH_SIDE_MIN_CANVAS_PX).toBe(
      DIFF_PREVIEW_LEFT_CLEARANCE_PX + DIFF_PREVIEW_MIN_WIDTH_PX + LIVE_WATCH_RIGHT_CLEARANCE_PX,
    );
    const style = diffPreviewFloorStyle({ liveWatchOpen: true }) as Record<string, string>;
    expect(style['--sl-diff-preview-right-clearance']).toBe(`${LIVE_WATCH_RIGHT_CLEARANCE_PX}px`);
    expect(style['--sl-diff-preview-live-watch-right-clearance']).toBe(
      `${LIVE_WATCH_RIGHT_CLEARANCE_PX}px`,
    );
    // 1280 full canvas has 592px between the zoom cluster and Live Watch: enough to stay at
    // the bottom without the old 456px vertical lift.
    expect(diffPreviewPlacementForCanvasWidth(1280, { liveWatchOpen: true })).toBe(
      'between',
    );
    expect(diffPreviewSheetWidth(1280, { liveWatchOpen: true })).toBe(
      1280 - DIFF_PREVIEW_LEFT_CLEARANCE_PX - LIVE_WATCH_RIGHT_CLEARANCE_PX,
    );
    expect(diffPreviewPlacementForCanvasWidth(1440, { liveWatchOpen: true })).toBe(
      'between',
    );
    expect(diffPreviewSheetWidth(1440, { liveWatchOpen: true })).toBe(DIFF_PREVIEW_MAX_WIDTH_PX);
    expect(diffPreviewPlacementForCanvasWidth(DIFF_PREVIEW_LIVE_WATCH_SIDE_MIN_CANVAS_PX, { liveWatchOpen: true })).toBe(
      'between',
    );
    expect(diffPreviewPlacementForCanvasWidth(DIFF_PREVIEW_LIVE_WATCH_SIDE_MIN_CANVAS_PX - 1, { liveWatchOpen: true })).toBe(
      'lifted',
    );
    // Narrower canvases (e.g. with the right drawer open) lift instead of squeezing.
    expect(diffPreviewPlacementForCanvasWidth(860, { liveWatchOpen: true })).toBe('lifted');
    expect(diffPreviewSheetWidth(860, { liveWatchOpen: true })).toBeLessThanOrEqual(
      DIFF_PREVIEW_MAX_WIDTH_PX,
    );
    // Without the overlay the normal three-placement geometry is untouched.
    expect(diffPreviewPlacementForCanvasWidth(1280)).toBe('between');
    expect((diffPreviewFloorStyle() as Record<string, string>)['--sl-diff-preview-floor-lift']).toBe(
      `${DIFF_PREVIEW_FLOOR_LIFT_PX}px`,
    );
  });

  it('uses the real canvas/Live Watch horizontal intersection instead of a fixed 496px', () => {
    const viewportWidth = 1280;
    const liveWatchLeft =
      viewportWidth - LIVE_WATCH_INSET_PX - LIVE_WATCH_COLLAPSED_WIDTH_PX;
    // 420px right drawer narrows the canvas to 860px: only 56px overlaps the fixed overlay.
    expect(liveWatchRightClearanceForCanvas(860, liveWatchLeft)).toBe(76);
    expect(liveWatchRightClearanceForCanvas(viewportWidth, liveWatchLeft)).toBe(
      LIVE_WATCH_RIGHT_CLEARANCE_PX,
    );
    expect(liveWatchRightClearanceForCanvas(780, liveWatchLeft)).toBe(0);

    const clearance = liveWatchRightClearanceForCanvas(860, liveWatchLeft);
    expect(
      diffPreviewPlacementForCanvasWidth(860, {
        liveWatchOpen: true,
        liveWatchRightClearance: clearance,
      }),
    ).toBe('between');
    expect(
      diffPreviewSheetWidth(860, { liveWatchOpen: true, liveWatchRightClearance: clearance }),
    ).toBe(860 - DIFF_PREVIEW_LEFT_CLEARANCE_PX - clearance);
    const style = diffPreviewFloorStyle({
      liveWatchOpen: true,
      liveWatchRightClearance: clearance,
    }) as Record<string, string>;
    expect(style['--sl-diff-preview-live-watch-right-clearance']).toBe('76px');
    expect(style['--sl-diff-preview-right-clearance']).toBe('76px');

    // With only the left 260px rail open, the 1020px canvas still reaches the viewport right
    // edge, so the full 496px clearance applies and the sheet lifts instead of squeezing.
    expect(
      diffPreviewPlacementForCanvasWidth(1020, {
        liveWatchOpen: true,
        liveWatchRightClearance: 496,
      }),
    ).toBe('lifted');
  });

  it('keeps a usable diff height when a tall Live Watch would otherwise crush the body', () => {
    const canvasHeight = 800 - 48;
    expect(liveWatchFloorLiftForHeight(620, canvasHeight)).toBeLessThan(
      liveWatchFloorLiftForHeight(620),
    );
    const maxHeight = diffPreviewMaxHeightForCanvas(canvasHeight, 'lifted', {
      liveWatchOpen: true,
      liveWatchHeight: 620,
    });
    expect(maxHeight).toBeGreaterThan(99);
    expect(maxHeight).toBeGreaterThanOrEqual(DIFF_PREVIEW_MIN_HEIGHT_PX);
    const style = diffPreviewFloorStyle({
      liveWatchOpen: true,
      liveWatchHeight: 620,
      canvasHeight,
    }) as Record<string, string>;
    expect(
      Number.parseFloat(style['--sl-diff-preview-floor-lift'] ?? '0') + 12 + maxHeight,
    ).toBe(canvasHeight);
    // The overlay is capped to calc(100vh - 280px) = 520px at 800px; even with the measured
    // 620px log-open value the sheet still gets a scrollable body well above 99px.
    expect(
      diffPreviewMaxHeightForCanvas(canvasHeight, 'lifted', {
        liveWatchOpen: true,
        liveWatchHeight: 520,
      }),
    ).toBeGreaterThan(99);
  });

  it('uses the measured collapsed Live Watch height for narrow-canvas avoidance', () => {
    // The log panel adds ~200px; the lift follows the measured panel instead of 456px.
    expect(liveWatchFloorLiftForHeight(620)).toBe(
      LIVE_WATCH_INSET_PX + 620 + CANVAS_FLOOR_GAP_PX,
    );
    expect(liveWatchFloorLiftForHeight(620)).not.toBe(LIVE_WATCH_FLOOR_LIFT_PX);
    const tall = diffPreviewFloorStyle({ liveWatchOpen: true, liveWatchHeight: 620 }) as Record<
      string,
      string
    >;
    expect(tall['--sl-diff-preview-floor-lift']).toBe(`${LIVE_WATCH_INSET_PX + 620 + CANVAS_FLOOR_GAP_PX}px`);
    const short = diffPreviewFloorStyle({ liveWatchOpen: true, liveWatchHeight: 360 }) as Record<
      string,
      string
    >;
    expect(short['--sl-diff-preview-floor-lift']).toBe(
      `${Math.max(DIFF_PREVIEW_FLOOR_LIFT_PX, LIVE_WATCH_INSET_PX + 360 + CANVAS_FLOOR_GAP_PX)}px`,
    );
    // No measurement falls back to the nominal 420px height for SSR/first paint.
    const fallback = diffPreviewFloorStyle({ liveWatchOpen: true }) as Record<string, string>;
    expect(fallback['--sl-diff-preview-floor-lift']).toBe(`${LIVE_WATCH_FLOOR_LIFT_PX}px`);
  });

  it('reserves the floor only for a visible, collapsed overlay of the active session', () => {
    const active = { sessionId: 'sess-1' };
    expect(
      liveWatchCollapsedHeightForFloor(active, true, { sessionId: 'sess-1', height: 620 }),
    ).toBe(620);
    expect(liveWatchCollapsedHeightForFloor(active, false, { sessionId: 'sess-1', height: 620 })).toBeNull();
    expect(liveWatchCollapsedHeightForFloor(null, true, { sessionId: 'sess-1', height: 620 })).toBeNull();
    // Expanded/full-screen reports collapsed:false => App stores null occupancy.
    expect(liveWatchCollapsedHeightForFloor(active, true, null)).toBeNull();
    expect(
      liveWatchCollapsedHeightForFloor(active, true, { sessionId: 'sess-2', height: 620 }),
    ).toBeNull();
    expect(
      liveWatchCollapsedHeightForFloor(active, true, { sessionId: 'sess-1', height: 0 }),
    ).toBeNull();
  });
});
