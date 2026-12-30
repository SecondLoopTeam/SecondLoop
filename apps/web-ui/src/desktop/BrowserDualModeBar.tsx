import type { JSX } from 'react';
import type { ProjectedBrowserWindowState } from '@secondloop/ui-canvas';
import { Icon } from '../icons/Icon.js';
import { isDesktopRuntime } from './bridge.js';
import { isRecoverableUserClosedWindow } from './browser-window-state.js';

export type BrowserDualModeState = 'embedded' | 'detached' | 'stalled' | 'queued' | 'closed';

export type DualModeWindowState = ProjectedBrowserWindowState & {
  queued?: boolean;
  queuePosition?: number;
};

export interface BrowserDualModeInput {
  windowState?: DualModeWindowState | null;
  queued?: boolean;
  queuePosition?: number | null;
  /**
   * Set only when the operator explicitly chose 「继续内嵌查看」 after a manual close; keeps
   * the frame usable without waiting for a fresh window event.
   */
  continueEmbedded?: boolean;
  /** Defaults to the desktop preload bridge presence; plain web never renders dual controls. */
  desktopEnabled?: boolean;
  /**
   * P1-03 (R2): true only when genuinely parked at a human checkpoint (operator takeover /
   * challenge / browser login). Plain read-only observation must never claim the AI paused.
   * Defaults to true for the login modal; LiveWatchOverlay passes its real value.
   */
  humanCheckpoint?: boolean;
}

export function resolveBrowserDualModeState(input: BrowserDualModeInput): BrowserDualModeState {
  const windowState = input.windowState ?? null;
  const queued = input.queued ?? windowState?.queued ?? false;
  const queuePosition = input.queuePosition ?? windowState?.queuePosition ?? null;
  if (queued === true && typeof queuePosition === 'number' && queuePosition > 0) {
    return 'queued';
  }
  if (input.continueEmbedded !== true && windowState !== null) {
    if (isRecoverableUserClosedWindow(windowState)) {
      return 'closed';
    }
    // P1 (UX R1): isolated browsers start minimized by design; minimized alone is NOT a
    // stalled frame. Only an explicit backend frameStalled telemetry signal enters state 3.
    if (windowState.frameStalled === true) {
      return 'stalled';
    }
    if (
      windowState.available === true &&
      windowState.state === 'normal' &&
      windowState.visible === true
    ) {
      return 'detached';
    }
  }
  return 'embedded';
}

export interface BrowserDualModeBarProps extends BrowserDualModeInput {
  state?: BrowserDualModeState;
  busy?: boolean;
  error?: string | null;
  onPopOutWindow?(): void;
  onFocusWindow?(): void;
  onReopenWindow?(): void;
  onContinueEmbedded?(): void;
  onHandBackToAi?(): void;
}

/**
 * The shared 5-state dual-mode control strip.
 *
 * One strip sits above both the Live View modal and the Live Watch overlay so the embedded,
 * independent-window, stalled, queued and closed copy/classes never drift between them.
 */
export function BrowserDualModeBar(props: BrowserDualModeBarProps): JSX.Element | null {
  const desktopEnabled = props.desktopEnabled ?? isDesktopRuntime();
  if (!desktopEnabled) return null;
  const state =
    props.state ??
    resolveBrowserDualModeState({
      windowState: props.windowState,
      queued: props.queued,
      queuePosition: props.queuePosition,
      continueEmbedded: props.continueEmbedded,
    });
  const queuePosition = props.queuePosition ?? props.windowState?.queuePosition ?? 1;

  return (
    <div className="shrink-0" data-browser-dual-mode-bar="true" data-browser-dual-mode-state={state}>
      {state === 'queued' ? (
        <div
          role="status"
          data-browser-dual-mode-queued="true"
          className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-accent-soft px-4 py-2.5 text-accent-ink"
        >
          <span className="flex min-w-0 items-center gap-2 font-body-sm text-body-sm">
            <Icon name="progress_activity" size={16} className="shrink-0 animate-spin" />
            <span className="min-w-0">已保存登录态，正在等待浏览器空闲槽位继续运行…</span>
          </span>
          <span className="inline-flex h-6 shrink-0 items-center rounded-lg border border-border bg-surface px-2.5 font-label-sm text-label-sm text-accent-ink">
            当前排队第 {queuePosition} 位
          </span>
        </div>
      ) : (
        <div className="flex min-h-10 flex-wrap items-center justify-between gap-2 border-b border-border bg-surface-sunken px-4 py-1.5">
          <span className="inline-flex min-w-0 items-center gap-1.5 rounded-lg bg-success-soft px-2.5 py-1 font-label-sm text-label-sm text-success-ink">
            <Icon name="verified_user" size={15} className="shrink-0" />
            <span className="min-w-0">独立隔离窗口 · 不碰日常浏览器数据</span>
          </span>
          {state === 'embedded' ? (
            <button
              type="button"
              data-browser-dual-mode-popout="true"
              disabled={props.busy === true}
              onClick={() => props.onPopOutWindow?.()}
              className="inline-flex h-7 shrink-0 items-center gap-1.5 rounded-full bg-accent-solid px-3 font-label-md text-label-md text-white transition-colors hover:bg-accent-solid-hover disabled:cursor-not-allowed disabled:opacity-40"
            >
              <Icon name="dashboard_customize" size={15} />
              弹出独立窗口接管
            </button>
          ) : null}
          {state === 'detached' ? (
            <span
              data-browser-dual-mode-detached="true"
              className="inline-flex h-7 shrink-0 items-center gap-1.5 rounded-full bg-accent-soft px-3 font-label-md text-label-md text-accent-ink"
            >
              <Icon name="arrow_forward" size={15} />
              {props.humanCheckpoint === false
                ? '独立窗口已弹出（只读观察中）'
                : '独立窗口已弹出'}
            </span>
          ) : null}
          {state === 'stalled' ? (
            <span className="inline-flex h-6 shrink-0 items-center gap-1.5 rounded-full bg-warning-soft px-2.5 font-label-sm text-label-sm text-warning-ink">
              <Icon name="warning" size={14} />
              后台已暂停刷新
            </span>
          ) : null}
          {state === 'closed' ? (
            <span className="inline-flex h-6 shrink-0 items-center gap-1.5 rounded-full bg-warning-soft px-2.5 font-label-sm text-label-sm text-warning-ink">
              <Icon name="warning" size={14} />
              窗口已关闭
            </span>
          ) : null}
        </div>
      )}
      {typeof props.error === 'string' && props.error !== '' ? (
        <p
          role="status"
          data-browser-dual-mode-error="true"
          className="border-b border-border bg-warning-soft px-4 py-1.5 font-body-sm text-body-sm text-warning-ink"
        >
          {props.error}
        </p>
      ) : null}
    </div>
  );
}

export interface BrowserDualModeOverlayProps extends BrowserDualModeInput {
  state?: BrowserDualModeState;
  busy?: boolean;
  desktopEnabled?: boolean;
  onPopOutWindow?(): void;
  onFocusWindow?(): void;
  onReopenWindow?(): void;
  onContinueEmbedded?(): void;
  onHandBackToAi?(): void;
}

/** Body-area cards for states 2–5, positioned over the live frame by the caller. */
export function BrowserDualModeOverlay(
  props: BrowserDualModeOverlayProps,
): JSX.Element | null {
  const desktopEnabled = props.desktopEnabled ?? isDesktopRuntime();
  if (!desktopEnabled) return null;
  const state =
    props.state ??
    resolveBrowserDualModeState({
      windowState: props.windowState,
      queued: props.queued,
      queuePosition: props.queuePosition,
      continueEmbedded: props.continueEmbedded,
    });
  const busy = props.busy === true;
  const primaryClass =
    'inline-flex h-8 shrink-0 items-center justify-center gap-1.5 rounded-lg bg-accent-solid px-3.5 font-label-md text-label-md text-white transition-colors hover:bg-accent-solid-hover disabled:cursor-not-allowed disabled:opacity-40';
  const secondaryClass =
    'inline-flex h-8 shrink-0 items-center justify-center gap-1.5 rounded-lg border border-border bg-surface px-3.5 font-label-md text-label-md text-text-primary transition-colors hover:bg-surface-sunken disabled:cursor-not-allowed disabled:opacity-40';

  if (state === 'queued') {
    const queuePosition = props.queuePosition ?? props.windowState?.queuePosition ?? 1;
    return (
      <div
        data-browser-dual-mode-overlay="queued"
        className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center p-4"
      >
        <span className="inline-flex items-center gap-2 rounded-lg border border-border bg-live-view-bg/80 px-3.5 py-2 font-body-sm text-body-sm text-white">
          <Icon name="history" size={16} />
          当前排队第 {queuePosition} 位 · 槽位就绪后将自动恢复执行
        </span>
      </div>
    );
  }

  if (state === 'detached') {
    if (props.humanCheckpoint === false) {
      return (
        <div
          data-browser-dual-mode-overlay="detached"
          className="absolute inset-0 z-10 flex items-center justify-center bg-live-view-bg/70 p-4 backdrop-blur-[2px]"
        >
          <div className="flex w-full max-w-[440px] flex-col items-center rounded-xl border border-border bg-surface p-6 text-center shadow-xl">
            <div className="mb-3.5 flex h-11 w-11 items-center justify-center rounded-xl bg-accent-soft text-accent-ink">
              <Icon name="arrow_forward" size={24} />
            </div>
            <h2 className="mb-1.5 font-headline-sm text-headline-sm text-text-primary">
              独立窗口已弹出（只读观察中）
            </h2>
            <p className="mb-5 font-body-md text-body-md text-text-secondary">
              独立窗口正在运行，只读观看不会干扰当前步骤
            </p>
            <div className="flex w-full flex-wrap items-center justify-center gap-2.5">
              <button
                type="button"
                data-browser-dual-mode-focus="true"
                disabled={busy}
                onClick={() => props.onFocusWindow?.()}
                className={primaryClass}
              >
                重新把窗口置前
              </button>
            </div>
          </div>
        </div>
      );
    }
    return (
      <div
        data-browser-dual-mode-overlay="detached"
        className="absolute inset-0 z-10 flex items-center justify-center bg-live-view-bg/70 p-4 backdrop-blur-[2px]"
      >
        <div className="flex w-full max-w-[440px] flex-col items-center rounded-xl border border-border bg-surface p-6 text-center shadow-xl">
          <div className="mb-3.5 flex h-11 w-11 items-center justify-center rounded-xl bg-accent-soft text-accent-ink">
            <Icon name="arrow_forward" size={24} />
          </div>
          <h2 className="mb-1.5 font-headline-sm text-headline-sm text-text-primary">
            独立浏览器窗口已弹出
          </h2>
          <p className="mb-5 font-body-md text-body-md text-text-secondary">
            请直接在该窗口完成登录或验证（AI 已暂停操作避免冲突）
          </p>
          <div className="flex w-full flex-wrap items-center justify-center gap-2.5">
            <button
              type="button"
              data-browser-dual-mode-hand-back="true"
              disabled={busy}
              onClick={() => props.onHandBackToAi?.()}
              className={primaryClass}
            >
              已完成接管，交回 AI
            </button>
            <button
              type="button"
              data-browser-dual-mode-focus="true"
              disabled={busy}
              onClick={() => props.onFocusWindow?.()}
              className={secondaryClass}
            >
              重新把窗口置前
            </button>
          </div>
        </div>
      </div>
    );
  }

  if (state === 'stalled') {
    return (
      <div
        data-browser-dual-mode-overlay="stalled"
        className="absolute inset-0 z-10 flex items-center justify-center bg-live-view-bg/70 p-4 backdrop-blur-[2px]"
      >
        <div className="flex w-full max-w-[400px] flex-col items-center rounded-xl border border-border bg-surface p-5 text-center shadow-lg">
          <div className="mb-2.5 flex h-9 w-9 items-center justify-center rounded-xl bg-warning-soft text-warning-ink">
            <Icon name="warning" size={20} />
          </div>
          <p className="mb-3.5 whitespace-normal font-body-sm text-body-sm leading-relaxed text-text-primary">
            浏览器窗口在后台已暂停刷新，点击弹出可查看实时画面
          </p>
          <button
            type="button"
            data-browser-dual-mode-popout="true"
            disabled={busy}
            onClick={() => props.onPopOutWindow?.()}
            className={primaryClass}
          >
            弹出查看
          </button>
        </div>
      </div>
    );
  }

  if (state === 'closed') {
    return (
      <div
        data-browser-dual-mode-overlay="closed"
        className="absolute inset-0 z-10 flex items-center justify-center bg-live-view-bg/70 p-4 backdrop-blur-[2px]"
      >
        <div className="flex w-full max-w-[340px] flex-col items-center rounded-xl border border-border bg-surface p-5 text-center shadow-lg">
          <div className="mb-3 flex h-10 w-10 items-center justify-center rounded-xl bg-danger-soft text-danger-ink">
            <Icon name="warning" size={22} />
          </div>
          <p className="mb-4 font-body-sm text-body-sm text-text-primary">
            独立浏览器窗口已关闭，当前登录态已尽量保存
          </p>
          <div className="flex w-full flex-wrap items-center justify-center gap-2.5">
            <button
              type="button"
              data-browser-dual-mode-reopen="true"
              disabled={busy}
              onClick={() => props.onReopenWindow?.()}
              className={primaryClass}
            >
              重新打开浏览器会话
            </button>
            <button
              type="button"
              data-browser-dual-mode-continue-embedded="true"
              disabled={busy}
              onClick={() => props.onContinueEmbedded?.()}
              className={secondaryClass}
            >
              继续内嵌查看
            </button>
          </div>
        </div>
      </div>
    );
  }

  return null;
}
