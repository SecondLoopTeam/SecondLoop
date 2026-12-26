import { Children, isValidElement, type ReactNode } from 'react';
import { Icon } from '../icons/Icon.js';

/**
 * The single top-centre rail for every canvas banner, notice and transient toast.
 *
 * Before this rail each surface anchored itself with its own `absolute top-3 / top-14 /
 * top-16 / top-[104px]`, so two notices at once painted over each other and the operator
 * could lose the one that mattered. Stacking them in one vertical flex column makes height
 * the only layout input: a new notice pushes the ones below it down instead of covering
 * them, and every item shares one width bound and wrapping rule.
 *
 * The rail and the top-right notification queue live in the shared top-chrome grid owned by
 * App. This component only renders the centre column; its scroll box caps the rail height so
 * several long errors stay reachable instead of being clipped by the canvas parent.
 */
export interface CanvasTopRailProps {
  /** True while the canvas shows a frozen historical run snapshot (read-only). */
  viewingSnapshot: boolean;
  /** True when the displayed/selected run belongs to a trial-preview run. */
  trialRun?: boolean;
  /** Snapshot graph version, kept in the tooltip rather than the banner copy. */
  snapshotVersion?: number | null;
  /** Formatted run meta (`第 N 次 · 时间 · 状态`) appended to the snapshot banner. */
  runMeta?: string | null;
  onReturnToDraft(): void;
  /** True while the run-history menu owns the top-centre area; hides (does not unmount) the rail. */
  hidden?: boolean;
  children?: ReactNode;
}

export const CANVAS_TOP_RAIL_MAX_WIDTH_PX = 560;
export const NOTIFICATION_QUEUE_MAX_WIDTH_PX = 320;
/** Horizontal wrapper padding (`px-4` on both sides). */
export const CANVAS_TOP_CHROME_GUTTER_PX = 32;
/** Column gap between rail and queue in side-by-side layout (`gap-4`). */
export const CANVAS_TOP_CHROME_GAP_PX = 16;
/**
 * Minimum canvas width that fits the 560px rail and a 320px queue side by side without
 * touching: padding + two gaps + rail + two queue-column reservations. At 1264px the queue
 * still gets its own grid column; narrower canvases stack the queue below the rail instead.
 * Keep in sync with the `@min-[79rem]` classes in App (79rem = 1264px).
 */
export const CANVAS_TOP_CHROME_SIDE_MIN_WIDTH_PX =
  CANVAS_TOP_RAIL_MAX_WIDTH_PX +
  NOTIFICATION_QUEUE_MAX_WIDTH_PX * 2 +
  CANVAS_TOP_CHROME_GUTTER_PX +
  CANVAS_TOP_CHROME_GAP_PX * 2;

export type CanvasTopChromeLayout = 'side-by-side' | 'stacked';

export interface CanvasTopChromeBounds {
  layout: CanvasTopChromeLayout;
  railWidth: number;
  queueWidth: number;
  /** Horizontal bounds in canvas-local pixels; stacked layouts have no horizontal overlap. */
  railRight: number;
  queueLeft: number;
  overlapPx: number;
}

export function canvasTopChromeLayoutForWidth(canvasWidth: number): CanvasTopChromeLayout {
  return canvasWidth >= CANVAS_TOP_CHROME_SIDE_MIN_WIDTH_PX ? 'side-by-side' : 'stacked';
}

/**
 * Pure layout arithmetic for the shared top chrome. Side-by-side uses the same grid tracks
 * as App (`1fr / minmax(0,560px) / 1fr` with `gap-4`); stacked puts the queue below the rail,
 * so both cases are guaranteed zero horizontal overlap by construction.
 */
export function canvasTopChromeBounds(canvasWidth: number): CanvasTopChromeBounds {
  const width = Number.isFinite(canvasWidth) ? Math.max(0, canvasWidth) : 0;
  const innerWidth = Math.max(0, width - CANVAS_TOP_CHROME_GUTTER_PX);
  const layout = canvasTopChromeLayoutForWidth(width);
  if (layout === 'stacked') {
    const bounded = Math.max(0, innerWidth - 32);
    return {
      layout,
      railWidth: Math.min(CANVAS_TOP_RAIL_MAX_WIDTH_PX, bounded),
      queueWidth: Math.min(NOTIFICATION_QUEUE_MAX_WIDTH_PX, bounded),
      railRight: 0,
      queueLeft: 0,
      overlapPx: 0,
    };
  }
  const railWidth = CANVAS_TOP_RAIL_MAX_WIDTH_PX;
  const sideWidth = Math.max(
    0,
    (innerWidth - CANVAS_TOP_CHROME_GAP_PX * 2 - railWidth) / 2,
  );
  const railLeft =
    CANVAS_TOP_CHROME_GUTTER_PX / 2 + sideWidth + CANVAS_TOP_CHROME_GAP_PX;
  const railRight = railLeft + railWidth;
  const queueCellRight = CANVAS_TOP_CHROME_GUTTER_PX / 2 + innerWidth;
  const queueWidth = Math.min(
    NOTIFICATION_QUEUE_MAX_WIDTH_PX,
    Math.max(0, sideWidth - 32),
  );
  const queueLeft = queueCellRight - queueWidth;
  return {
    layout,
    railWidth,
    queueWidth,
    railRight,
    queueLeft,
    overlapPx: Math.max(0, railRight - queueLeft),
  };
}

export function CanvasTopRail(props: CanvasTopRailProps) {
  const hiddenByMenu = props.hidden === true;
  const trial = props.trialRun === true;
  const runMeta = props.runMeta?.trim() ?? '';
  const snapshotText = props.viewingSnapshot
    ? `正在查看历史运行快照（只读${trial ? ' · 试跑预览' : ''}）${runMeta === '' ? '' : ` · ${runMeta}`}`
    : null;
  const snapshotTitle =
    props.snapshotVersion === undefined || props.snapshotVersion === null
      ? undefined
      : `历史运行图谱 v${String(props.snapshotVersion)}`;

  const children = Children.map(props.children, (child, index) => {
    if (child === null || child === undefined || child === false || child === true) return null;
    const key = isValidElement(child) && child.key !== null ? child.key : index;
    return (
      <div
        key={key}
        data-canvas-top-rail-item="true"
        className="pointer-events-auto w-fit max-w-full break-words"
      >
        {child}
      </div>
    );
  });

  return (
    <div
      data-canvas-top-rail="true"
      data-rail-hidden-by-menu={hiddenByMenu ? 'true' : undefined}
      aria-hidden={hiddenByMenu ? 'true' : undefined}
      hidden={hiddenByMenu ? true : undefined}
      className={`pointer-events-none flex flex-col items-center w-full min-w-0 gap-2 ${
        hiddenByMenu ? 'hidden' : ''
      }`}
    >
      <div
        data-canvas-top-rail-scroll="true"
        className="canvas-top-rail-slot pointer-events-none flex max-h-[min(50vh,28rem)] w-fit max-w-[min(560px,calc(100%-2rem))] flex-col items-center gap-2 overflow-y-auto overscroll-contain"
      >
        {props.viewingSnapshot ? (
          <div
            data-snapshot-banner="true"
            data-trial-run={trial ? 'true' : undefined}
            title={snapshotTitle}
            className="pointer-events-auto flex max-w-full shrink-0 items-center gap-2 rounded-lg border border-warning/40 bg-warning-soft/90 px-3 py-1.5 font-body-sm text-body-sm text-warning-ink shadow-lg"
          >
            <Icon name="history" size={15} className="shrink-0" />
            <span className="min-w-0 break-words">{snapshotText}</span>
            <button
              type="button"
              className="shrink-0 rounded-md bg-accent-solid px-2.5 py-1 font-label-md text-label-md text-white hover:bg-accent-solid-hover"
              onClick={() => props.onReturnToDraft()}
            >
              返回编辑草稿
            </button>
          </div>
        ) : trial ? (
          <div
            data-trial-run-banner="true"
            className="pointer-events-auto flex max-w-full shrink-0 items-center gap-2 rounded-lg border border-accent/30 bg-accent-soft/60 px-3 py-1.5 font-body-sm text-body-sm text-accent-ink shadow-lg"
          >
            <Icon name="info" size={15} className="shrink-0" />
            <span className="min-w-0 break-words">
              当前为试跑预览结果（可随时切全量复用缓存）
            </span>
          </div>
        ) : null}
        {children}
      </div>
    </div>
  );
}
