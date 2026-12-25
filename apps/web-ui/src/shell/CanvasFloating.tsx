import { useEffect, useState } from 'react';
import type { BuildJobUiStatus } from '@secondloop/ui-canvas';
import { Icon } from '../icons/Icon.js';
import { BuildMiniCapsule } from './BuildMiniCapsule.js';
import { CANVAS_FLOOR_INSET_PX } from './canvas-floor-layout.js';

/**
 * The floating pieces over the canvas.
 *
 * Three separate widgets, deliberately not one toolbar: the zoom cluster is bottom-left, the
 * "修改工作流" agent trigger is bottom-centre, and the minimap is bottom-right. They stay put
 * while the canvas pans, because an operator reaching for "fit to view" should not have to
 * find it again after every drag.
 *
 * The trigger is a single compact capsule by default. That is a subtraction rule, not a
 * style choice: the conversation lives in the docked panel, and a permanent transcript over
 * the canvas would take a third of the graph away from the thing it is editing. When the
 * panel is collapsed but the agent is still streaming, the capsule carries a pulsing dot so
 * a background turn is never invisible.
 */

export interface CanvasFloatingBarProps {
  zoomPercent: number;
  /** The real viewport zoom is at the canvas minimum, so 「缩小」 has nothing left to do. */
  zoomOutDisabled?: boolean;
  /** The real viewport zoom is at the canvas maximum, so 「放大」 has nothing left to do. */
  zoomInDisabled?: boolean;
  /** Unified disabled guard: frozen snapshot, new draft, or a tidy already in flight. */
  tidyDisabled?: boolean;
  /** Dynamic label shared with the other tidy entries. */
  tidyLabel?: string;
  /** Tooltip/aria text carrying both Chinese label and its English equivalent. */
  tidyTitle?: string;
  /** True while a tidy layout is running, so the button shows a busy spinner. */
  tidying?: boolean;
  onZoomIn(): void;
  onZoomOut(): void;
  onFitView(): void;
  onTidy(): void;
}

export function ZoomCluster(props: CanvasFloatingBarProps) {
  return (
    <div
      style={{ left: CANVAS_FLOOR_INSET_PX, bottom: CANVAS_FLOOR_INSET_PX }}
      className="absolute z-30 flex h-auto min-h-11 items-center gap-0.5 rounded-lg border border-border bg-surface px-1 floating-shadow md:h-8 md:min-h-0"
    >
      <button
        type="button"
        aria-label="缩小"
        onClick={props.onZoomOut}
        disabled={props.zoomOutDisabled ?? false}
        className="flex h-11 w-11 items-center justify-center rounded text-text-secondary hover:bg-surface-sunken disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent md:h-6 md:w-6"
      >
        <Icon name="remove" size={15} />
      </button>
      <span className="px-1.5 font-mono-sm text-mono-sm text-text-primary">{props.zoomPercent}%</span>
      <button
        type="button"
        aria-label="放大"
        onClick={props.onZoomIn}
        disabled={props.zoomInDisabled ?? false}
        className="flex h-11 w-11 items-center justify-center rounded text-text-secondary hover:bg-surface-sunken disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent md:h-6 md:w-6"
      >
        <Icon name="add" size={15} />
      </button>
      <span className="mx-0.5 h-4 w-px bg-border" />
      <button
        type="button"
        aria-label="适应画布"
        onClick={props.onFitView}
        className="flex h-11 w-11 items-center justify-center rounded text-text-secondary hover:bg-surface-sunken md:h-6 md:w-6"
      >
        <Icon name="fit_screen" size={15} />
      </button>
      <button
        type="button"
        data-tidy-entry="floating"
        aria-label={props.tidyTitle ?? props.tidyLabel ?? '整理画布'}
        title={props.tidyTitle ?? props.tidyLabel ?? '整理画布'}
        aria-busy={props.tidying === true ? 'true' : undefined}
        onClick={props.onTidy}
        disabled={props.tidyDisabled === true || props.tidying === true}
        className="flex h-11 w-11 items-center justify-center rounded text-text-secondary hover:bg-surface-sunken disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent md:h-6 md:w-6"
      >
        {props.tidying === true ? (
          <span
            data-tidy-spinner="true"
            aria-hidden="true"
            className="h-3.5 w-3.5 animate-spin rounded-full border-2 border-border border-t-accent"
          />
        ) : (
          <Icon name="auto_fix_high" size={15} />
        )}
      </button>
    </div>
  );
}

export interface StepEditCapsuleItem {
  taskId: string;
  nodeId: string;
  nodeLabel: string;
  /** A few words for the current stage, e.g. `AI 正在修改` / `第 2 轮修复中`. */
  stageLabel: string;
  status: BuildJobUiStatus;
  /** When the shell first observed the task; seeds the local elapsed clock. */
  startedAt: number;
}

/**
 * The single-step AI edit mini capsule (Issue #82 WP2B / 2A).
 *
 * Visually the same family as the #35 build capsule (reuses `BuildMiniCapsule`): a breathing
 * dot, `<步骤名> · <阶段短文案>`, a monospace `mm:ss`, an expand/list toggle and an independent
 * stop. It only appears while a task is actually running — a task that is waiting to be
 * confirmed lives on the card badge, not here. Clicking it (or a list row) focuses that step's
 * drawer, which is the way back after the drawer was closed.
 */
export function StepEditMiniCapsule(props: {
  items: readonly StepEditCapsuleItem[];
  onOpenTask(nodeId: string): void;
  onStopTask(taskId: string): void;
}) {
  const latest = props.items[0];
  const [expanded, setExpanded] = useState(false);
  const [nowTick, setNowTick] = useState(() => Date.now());

  useEffect(() => {
    if (props.items.length === 0) return;
    const timer = setInterval(() => setNowTick(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [props.items.length]);

  if (latest === undefined) return null;
  const elapsedMs = Math.max(0, nowTick - latest.startedAt);

  return (
    <div className="flex flex-col items-start gap-1.5" data-step-edit-capsule-host="true">
      {expanded && props.items.length > 1 ? (
        <ul className="w-[300px] overflow-hidden rounded-lg border border-border bg-surface shadow-[0_4px_12px_rgba(15,23,42,0.06)]">
          {props.items.map((item) => (
            <li key={item.taskId}>
              <button
                type="button"
                onClick={() => props.onOpenTask(item.nodeId)}
                className="flex w-full items-center justify-between gap-2 px-3 py-1.5 text-left font-body-sm text-body-sm text-text-primary transition-colors hover:bg-surface-sunken"
              >
                <span className="min-w-0 truncate">{item.nodeLabel}</span>
                <span className="shrink-0 font-label-sm text-label-sm text-text-secondary">
                  {item.stageLabel}
                </span>
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      <div
        onClick={() => props.onOpenTask(latest.nodeId)}
        role="button"
        tabIndex={0}
        onKeyDown={(event) => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            props.onOpenTask(latest.nodeId);
          }
        }}
      >
        <BuildMiniCapsule
          status={latest.status}
          stageLabel={`${latest.nodeLabel} · ${latest.stageLabel}`}
          elapsedMs={elapsedMs}
          stopLabel="停止修改"
          onExpand={() =>
            props.items.length > 1 ? setExpanded((value) => !value) : props.onOpenTask(latest.nodeId)
          }
          onStop={() => props.onStopTask(latest.taskId)}
        />
      </div>
    </div>
  );
}

export interface WorkflowAgentTriggerProps {
  /** True while the panel is collapsed but the agent is still streaming a turn. */
  running: boolean;
  /**
   * True while a diff preview is open. The diff is a bottom sheet with a higher stack order
   * than this capsule, so on a phone it would cover the capsule and trap the user out of the
   * conversation. When set, move the capsule to the top safe area (below the top bar) with a
   * stack order above the diff, so it stays visible and clickable.
   */
  hasOpenPreview?: boolean;
  /**
   * Hide the collapsed capsule while the run-data panel is expanded (Issue #23 P2). The panel
   * docks at the bottom and shrinks the canvas, so the floating capsule would sit over the
   * cards' own controls; reviewing run data is not a moment to start a new agent turn, so the
   * capsule steps aside and reappears the moment the panel collapses.
   */
  suppressed?: boolean;
  /**
   * Set when the capsule is portaled into the canvas bottom dock. The dock owns positioning,
   * so in this mode the capsule renders as a plain flex child instead of anchoring itself.
   */
  docked?: boolean;
  onOpen(): void;
}

/**
 * The collapsed entry point to the workflow agent.
 *
 * Its whole job is to be small and always reachable. Everything else — the transcript, the
 * composer, the proposal cards — lives in the docked panel this opens.
 */
export function WorkflowAgentTrigger(props: WorkflowAgentTriggerProps) {
  if (props.suppressed === true) return null;
  const overPreview = props.hasOpenPreview === true;
  const docked = props.docked === true;
  const wrapperClass = overPreview
    ? // Top-right safe area, clear of the bottom diff sheet and of the top bar, above z-40.
      'absolute right-3 top-24 z-[45] w-auto max-w-[calc(100vw-24px)]'
    : docked
      ? // Inside the dock: a plain flex child, the dock positions the whole row.
        'pointer-events-auto'
      : // Inline fallback (blank workbench, or before the dock portal target exists).
        'absolute bottom-16 left-1/2 z-30 w-[calc(100vw-24px)] max-w-[420px] -translate-x-1/2 md:bottom-3 md:w-auto md:max-w-none';
  const buttonClass = overPreview
    ? 'flex h-11 w-full items-center gap-2 rounded-full border border-border bg-surface pl-3 pr-1.5 floating-shadow md:h-10 md:w-auto'
    : docked
      ? 'flex h-11 items-center gap-2 rounded-full border border-border bg-surface pl-3 pr-1.5 floating-shadow md:h-10'
      : 'flex h-11 w-full items-center gap-2 rounded-full border border-border bg-surface pl-3 pr-1.5 floating-shadow md:h-10 md:w-auto';
  const labelClass = overPreview
    ? 'min-w-0 flex-1 truncate text-left font-body-md text-body-md text-text-secondary'
    : docked
      ? 'min-w-0 truncate text-left font-body-md text-body-md text-text-secondary'
      : 'min-w-0 flex-1 truncate text-left font-body-md text-body-md text-text-secondary md:flex-none md:min-w-[260px]';
  return (
    <div className={wrapperClass}>
      <button type="button" onClick={props.onOpen} className={buttonClass}>
        <Icon name="auto_awesome" size={18} className="shrink-0 text-accent" />
        <span className={labelClass}>
          {props.running ? '正在修改工作流…' : '修改工作流'}
        </span>
        {props.running ? (
          <span
            className="h-2.5 w-2.5 shrink-0 animate-pulse rounded-full bg-accent"
            aria-label="Agent 正在运行"
          />
        ) : null}
        <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-accent-solid text-white hover:bg-accent-solid-hover">
          <Icon name="arrow_upward" size={15} />
        </span>
      </button>
    </div>
  );
}

/**
 * The minimap.
 *
 * A real one — it reads the same nodes and edges the canvas draws, so a glance tells an
 * operator where the cards they are not looking at are. The design draws it as a framed
 * thumbnail; the frame is the whole chrome.
 */
export function MiniMapFrame(props: { children: React.ReactNode }) {
  return (
    <div
      style={{ right: CANVAS_FLOOR_INSET_PX, bottom: CANVAS_FLOOR_INSET_PX }}
      className="absolute z-30 h-[96px] w-[160px] overflow-hidden rounded-lg border border-border bg-surface p-2 floating-shadow"
    >
      <div className="relative h-full w-full overflow-hidden rounded border border-border/40 bg-surface-sunken/60">
        {props.children}
      </div>
    </div>
  );
}
