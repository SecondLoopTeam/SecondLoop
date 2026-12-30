import { useCallback, useEffect, useRef, useState } from 'react';
import type { AuthWallEvidence } from '@secondloop/core';
import type { ProjectedBrowserWindowState } from '@secondloop/ui-canvas';
import { Icon } from '../icons/Icon.js';
import { isDesktopRuntime } from '../desktop/bridge.js';
import {
  BrowserDualModeBar,
  BrowserDualModeOverlay,
  resolveBrowserDualModeState,
} from '../desktop/BrowserDualModeBar.js';
import { AuthWallEvidenceSummary } from './AuthWallEvidenceSummary.js';
import { useModalFocusTrap } from './useModalFocusTrap.js';
import { LIVE_VIEW_ESCAPE_SCOPE, isTopEscapeScope, pushEscapeScope } from './modal-escape-scope.js';

/**
 * The centered Live View modal for a `browser_login` checkpoint.
 *
 * The iframe loads the control-plane embed page, which proxies CDP screencast/input over a
 * one-time WebSocket ticket. The browser UI never sees a CDP URL or a cookie. The top strip
 * carries the task context the operator needs to log into the *right* account for the *right*
 * step (step name, account, domain) plus the amber wait countdown and the connection capsule;
 * the body is the 16:10 remote viewport; the footer keeps the privacy note and the confirm
 * action.
 *
 * The countdown is the human login wait (`deadlineAt` from the checkpoint), not the ticket
 * clock — the ticket only authorises the handshake, and the session outlives it. When the
 * control plane supplies no deadline (Issue #30: human login waits indefinitely), no
 * countdown is rendered and the wait can never time out; only a real socket disconnect
 * offers the re-connect overlay (重新连接 / 放弃等待) without ever framing a dead 404 as a hard
 * error.
 */
export interface BrowserLiveViewModalProps {
  title: string;
  stepLabel?: string;
  /** Account display name, or 临时会话 for an anonymous profile. */
  accountLabel: string;
  /** The target site's host, e.g. xiaohongshu.com. */
  domain?: string;
  /** The address shown in the read-only bar. */
  addressUrl?: string;
  guidance: string;
  embedUrl: string;
  /**
   * ISO absolute deadline for the human login wait, when the control plane supplies one.
   * Omitted/null means an unbounded steady wait: no countdown, never timed out.
   */
  deadlineAt?: string | null;
  /**
   * `runtime` (default) is the canvas drawer answering a `browser_login` checkpoint: the wait
   * can be abandoned, which really aborts the checkpoint. `prelogin` is the settings-page
   * pre-login, where there is no checkpoint to abandon — it only refreshes, closes, or saves.
   */
  mode?: 'prelogin' | 'runtime';
  busy: boolean;
  error: string | null;
  savingLabel: string;
  /** Issue #112: desensitised auth-wall verdict summary rendered inside this modal's dialog. */
  authWallEvidence?: AuthWallEvidence;
  /* --- Optional desktop dual-mode window controls (all optional: zero break for plain web). */
  sessionId?: string;
  windowState?: ProjectedBrowserWindowState | null;
  queuePosition?: number | null;
  queued?: boolean;
  onPopOutWindow?(): void;
  onHandBackToAi?(): void;
  onFocusWindow?(): void;
  onReopenWindow?(): void;
  onContinueEmbedded?(): void;
  windowActionBusy?: boolean;
  windowActionError?: string | null;
  /** Optional override; defaults to whether the desktop preload bridge exists (P1-9). */
  desktopEnabled?: boolean;
  onRefresh(): void;
  onAbort(): void;
  onSave(): void;
  onCancel(): void;
}

function secondsLeft(deadlineAt: string, now: number): number {
  const at = Date.parse(deadlineAt);
  if (Number.isNaN(at)) return 0;
  return Math.max(0, Math.round((at - now) / 1000));
}

function formatCountdown(totalSeconds: number): string {
  const mins = String(Math.floor(totalSeconds / 60)).padStart(2, '0');
  const secs = String(totalSeconds % 60).padStart(2, '0');
  return `${mins}:${secs}`;
}

/** The human login-wait countdown: a fixed mm:ss plus its expired flag. */
export function loginCountdown(
  deadlineAt: string,
  now: number,
): { seconds: number; text: string; timedOut: boolean } {
  const seconds = secondsLeft(deadlineAt, now);
  return { seconds, text: formatCountdown(seconds), timedOut: seconds <= 0 };
}

type ConnectionState = 'connecting' | 'connected' | 'disconnected' | 'timeout';

export function BrowserLiveViewModal(props: BrowserLiveViewModalProps) {
  const dialogRef = useRef<HTMLDivElement>(null);
  useModalFocusTrap(dialogRef);
  const [now, setNow] = useState(() => Date.now());
  const [connected, setConnected] = useState<boolean | null>(null);
  const [continueEmbedded, setContinueEmbedded] = useState(false);

  useEffect(() => {
    setContinueEmbedded(false);
  }, [props.windowState?.sessionId, props.windowState?.state, props.windowState?.reason]);

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    setConnected(null);
    const onMessage = (event: MessageEvent) => {
      // Same-origin only: the live view iframe posts from the control plane's own origin.
      // Accepting a message from any other window would let a third-party page flip the
      // connection pill (or anything else keyed off this channel).
      if (event.origin !== window.location.origin) return;
      const data = event.data as { type?: unknown; status?: unknown } | null;
      if (data === null || typeof data !== 'object') return;
      if (data.type !== 'secondloop-live-view') return;
      if (data.status === 'connected') setConnected(true);
      else if (data.status === 'disconnected') setConnected(false);
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [props.embedUrl]);

  // Escape ownership: while this modal is open it is the innermost scope, so nothing behind
  // it acts on the same key. Mount-only (callback in a ref) so a parent re-render cannot
  // re-order the scope stack and hand Escape to the wrong dialog.
  const onCancelRef = useRef(props.onCancel);
  onCancelRef.current = props.onCancel;
  useEffect(() => {
    const release = pushEscapeScope(LIVE_VIEW_ESCAPE_SCOPE);
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (!isTopEscapeScope(LIVE_VIEW_ESCAPE_SCOPE)) return;
      event.preventDefault();
      onCancelRef.current();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      release();
    };
  }, []);

  const hasDeadline = typeof props.deadlineAt === 'string' && props.deadlineAt.trim() !== '';
  const countdown = hasDeadline ? loginCountdown(props.deadlineAt as string, now) : null;
  const timedOut = countdown?.timedOut === true;
  // Only a runtime checkpoint has something to abandon; a settings pre-login does not.
  const allowAbort = (props.mode ?? 'runtime') === 'runtime';
  const state: ConnectionState = timedOut
    ? 'timeout'
    : connected === true
      ? 'connected'
      : connected === false
        ? 'disconnected'
        : 'connecting';
  const needsReconnect = state === 'disconnected' || state === 'timeout';
  const desktopEnabled = props.desktopEnabled ?? isDesktopRuntime();
  const dualState = resolveBrowserDualModeState({
    windowState: desktopEnabled ? props.windowState : null,
    queued: desktopEnabled && props.queued === true,
    queuePosition: desktopEnabled ? props.queuePosition : null,
    continueEmbedded,
  });
  const detached = desktopEnabled && dualState === 'detached';
  const handleHandBackToAi = useCallback(() => {
    if (!desktopEnabled) {
      props.onSave();
      return;
    }
    (props.onHandBackToAi ?? props.onSave)();
  }, [desktopEnabled, props.onHandBackToAi, props.onSave]);
  const handleContinueEmbedded = useCallback(() => {
    setContinueEmbedded(true);
    props.onContinueEmbedded?.();
  }, [props.onContinueEmbedded]);

  const refresh = useCallback(() => {
    setConnected(null);
    props.onRefresh();
  }, [props.onRefresh]);

  const statePill =
    state === 'connected'
      ? { text: '已连接', cls: 'bg-success-soft text-success-ink', dot: 'bg-success' }
      : state === 'disconnected'
        ? { text: '连接已断开', cls: 'bg-danger-soft text-danger-ink', dot: 'bg-danger' }
        : state === 'timeout'
          ? { text: '等待已超时', cls: 'bg-danger-soft text-danger-ink', dot: 'bg-danger' }
          : { text: '连接中', cls: 'bg-surface-sunken text-text-secondary', dot: 'bg-warning' };

  return (
    <div className="fixed inset-0 z-[75] flex items-center justify-center bg-scrim/35 p-space-lg backdrop-blur-[2px]">
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label={props.title}
        className="flex max-h-[calc(100vh-2rem)] w-full max-w-[1040px] flex-col overflow-hidden rounded-full border border-border bg-surface modal-shadow"
      >
        {/* 1. Top task-context strip */}
        <header
          data-live-view-header="true"
          className="flex min-w-0 shrink-0 flex-wrap items-center justify-between gap-3 border-b border-border bg-surface-sunken/70 px-4 py-2.5"
        >
          <div className="flex min-w-0 items-center gap-3">
            <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-accent-soft/60 text-accent">
              <Icon name="hub" size={18} />
            </div>
            <div className="flex min-w-0 flex-col gap-1">
              <div className="flex flex-wrap items-center gap-2">
                <h1
                  className="truncate font-title-md text-title-md text-text-primary"
                  title={props.guidance}
                >
                  {props.title}
                </h1>
                {props.stepLabel === undefined ? null : (
                  <span className="inline-flex shrink-0 items-center rounded-lg border border-border bg-surface px-2 py-0.5 font-label-sm text-label-sm text-text-secondary">
                    步骤：{props.stepLabel}
                  </span>
                )}
                <span className="inline-flex shrink-0 items-center rounded-lg border border-border bg-surface px-2 py-0.5 font-label-sm text-label-sm text-text-secondary">
                  账号：{props.accountLabel}
                  {props.domain === undefined ? '' : ` · ${props.domain}`}
                </span>
              </div>
            </div>
          </div>
          <div className="flex min-w-0 shrink-0 flex-wrap items-center justify-end gap-2">
            {countdown === null ? (
              <div
                data-live-view-wait="true"
                data-live-view-wait-mode="steady"
                className="inline-flex h-7 items-center gap-1.5 rounded-lg bg-warning-soft px-2.5 font-label-md text-label-md text-warning-ink"
              >
                <Icon name="history" size={14} />
                <span>等待登录中</span>
              </div>
            ) : (
              <div
                data-live-view-wait="true"
                data-live-view-wait-mode={timedOut ? 'timeout' : 'countdown'}
                className={`inline-flex h-7 items-center gap-1.5 rounded-lg px-2.5 font-mono-md text-mono-md ${
                  timedOut ? 'bg-danger-soft text-danger-ink' : 'bg-warning-soft text-warning-ink'
                }`}
              >
                <Icon name="history" size={14} />
                <span>{timedOut ? '等待已超时' : `剩余 ${countdown.text}`}</span>
              </div>
            )}
            <div
              className={`inline-flex h-7 items-center gap-1.5 rounded-lg px-2.5 font-label-md text-label-md ${statePill.cls}`}
            >
              <span className={`h-1.5 w-1.5 rounded-full ${statePill.dot}`} />
              <span>{statePill.text}</span>
            </div>
            <button
              type="button"
              onClick={refresh}
              className="inline-flex h-7 items-center gap-1 rounded-lg border border-border bg-surface px-2.5 font-label-md text-label-md text-text-primary transition-colors hover:bg-surface-sunken"
            >
              <Icon name="refresh" size={15} />
              <span>刷新重连</span>
            </button>
            {allowAbort ? (
              <button
                type="button"
                onClick={props.onAbort}
                className="h-7 rounded-lg border border-border bg-surface px-2.5 font-label-md text-label-md text-text-secondary transition-colors hover:bg-surface-sunken hover:text-text-primary"
              >
                放弃等待
              </button>
            ) : null}
            <button
              type="button"
              aria-label="关闭"
              onClick={props.onCancel}
              className="flex h-7 w-7 items-center justify-center rounded-lg text-text-secondary transition-colors hover:bg-surface-sunken hover:text-text-primary"
            >
              <Icon name="close" size={18} />
            </button>
          </div>
        </header>

        {desktopEnabled ? (
          <BrowserDualModeBar
            state={dualState}
            windowState={props.windowState}
            queued={props.queued}
            queuePosition={props.queuePosition}
            continueEmbedded={continueEmbedded}
            desktopEnabled={desktopEnabled}
            busy={props.windowActionBusy === true}
            error={props.windowActionError ?? null}
            onPopOutWindow={props.onPopOutWindow}
            onFocusWindow={props.onFocusWindow}
            onReopenWindow={props.onReopenWindow}
            onContinueEmbedded={handleContinueEmbedded}
            onHandBackToAi={handleHandBackToAi}
          />
        ) : null}

        {/* 2. Body: visible guidance (reason + hint), read-only address bar + 16:10 viewport */}
        <div className="flex min-h-0 flex-col overflow-y-auto bg-surface-sunken/40 p-3">
          <p
            data-live-view-guidance="true"
            className="mb-2 shrink-0 rounded-lg border border-warning/40 bg-warning-soft/50 px-3 py-1.5 font-body-sm text-body-sm leading-snug text-warning-ink"
          >
            {props.guidance}
          </p>
          {props.authWallEvidence === undefined ? null : (
            <div
              className="mb-2 max-h-[26vh] shrink-0 overflow-y-auto overscroll-contain"
              data-live-view-evidence-slot="true"
            >
              <AuthWallEvidenceSummary evidence={props.authWallEvidence} />
            </div>
          )}
          <div className="flex shrink-0 items-center justify-between gap-3 rounded-t-xl border border-b-0 border-border bg-surface-sunken/60 px-3.5 py-2">
            <div className="flex h-7 min-w-0 flex-1 items-center gap-2 overflow-hidden truncate rounded-lg border border-border bg-surface px-2.5">
              <Icon name="verified_user" size={14} className="shrink-0 text-success" />
              <span
                className="min-w-0 truncate font-mono-md text-mono-md text-text-secondary select-all"
                title={props.addressUrl ?? props.guidance}
                data-live-view-address="true"
              >
                {props.addressUrl ?? props.guidance}
              </span>
            </div>
            <div className="flex shrink-0 items-center gap-1.5 rounded-lg bg-accent-soft/40 px-2.5 py-1 font-label-sm text-label-sm text-accent-ink">
              <Icon name="edit" size={14} className="shrink-0" />
              <span data-live-view-hint="true">点击或输入即可直接操作此网页，完成扫码或账号密码登录</span>
            </div>
          </div>

          <div className="relative mx-auto aspect-[16/10] w-full max-h-[calc(100vh-230px)] max-w-[calc((100vh-230px)*1.6)] overflow-hidden rounded-b-xl border border-border bg-live-view-bg">
            {needsReconnect ? (
              <div className="absolute inset-0 z-10 flex flex-col items-center justify-center gap-3 bg-live-view-bg/90 px-6 text-center">
                <p className="font-body-md text-body-md text-white/80">
                  {state === 'timeout'
                    ? allowAbort
                      ? '等待登录已超时，浏览器会话可能已释放。可重新连接沿用该账号继续登录，或放弃等待。'
                      : '等待登录已超时，浏览器会话可能已释放。可重新连接沿用该账号继续登录。'
                    : allowAbort
                      ? '登录窗口连接已断开（一次性票据已失效）。可重新连接恢复远程画面，或放弃等待。'
                      : '登录窗口连接已断开（一次性票据已失效）。可重新连接恢复远程画面。'}
                </p>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={refresh}
                    className="h-8 rounded-lg bg-accent-solid px-4 font-label-md text-label-md text-white hover:bg-accent-solid-hover"
                  >
                    重新连接
                  </button>
                  {allowAbort ? (
                    <button
                      type="button"
                      onClick={props.onAbort}
                      className="h-8 rounded-lg border border-white/30 bg-transparent px-3 font-label-md text-label-md text-white/90 hover:bg-white/10"
                    >
                      放弃等待
                    </button>
                  ) : null}
                </div>
              </div>
            ) : null}
            <iframe
              key={props.embedUrl}
              title={props.title}
              src={props.embedUrl}
              className="h-full w-full border-0"
              allow="clipboard-write"
            />
            {desktopEnabled ? (
              <BrowserDualModeOverlay
                state={dualState}
                windowState={props.windowState}
                queued={props.queued}
                queuePosition={props.queuePosition}
                continueEmbedded={continueEmbedded}
                desktopEnabled={desktopEnabled}
                busy={props.windowActionBusy === true}
                onPopOutWindow={props.onPopOutWindow}
                onHandBackToAi={handleHandBackToAi}
                onFocusWindow={props.onFocusWindow}
                onReopenWindow={props.onReopenWindow}
                onContinueEmbedded={handleContinueEmbedded}
              />
            ) : null}
          </div>
        </div>

        {props.error === null ? null : (
          <p className="mx-4 mt-space-sm rounded-lg bg-danger-soft/50 px-2.5 py-1.5 font-body-sm text-body-sm text-danger">
            {props.error}
          </p>
        )}

        {/* 3. Footer: privacy note + cancel + confirm */}
        <footer
          data-live-view-footer="true"
          className="flex min-w-0 shrink-0 flex-wrap items-center justify-between gap-space-md border-t border-border bg-surface px-4 py-3"
        >
          <div className="flex min-w-0 items-center gap-2 text-text-secondary">
            <Icon name="verified_user" size={17} className="shrink-0 text-success" />
            <span className="min-w-0 font-body-sm text-body-sm">
              {desktopEnabled
                ? '登录态仅加密保存在本机隔离目录，不接触日常浏览器数据'
                : '登录态仅加密保存在服务端，前端不会接触任何登录凭据'}
            </span>
          </div>
          <div className="flex min-w-0 shrink-0 flex-wrap items-center justify-end gap-2.5">
            {detached ? (
              <>
                <span className="min-w-0 font-body-sm text-body-sm text-text-secondary">
                  接管中 · 完成后请点击画面中央交回 AI
                </span>
                <button
                  type="button"
                  onClick={props.onCancel}
                  className="h-8 rounded-lg border border-border bg-surface px-3.5 font-label-md text-label-md text-text-primary hover:bg-surface-sunken"
                >
                  取消
                </button>
              </>
            ) : (
              <>
                <button
                  type="button"
                  onClick={props.onCancel}
                  className="h-8 rounded-lg border border-border bg-surface px-3.5 font-label-md text-label-md text-text-primary hover:bg-surface-sunken"
                >
                  取消
                </button>
                <button
                  type="button"
                  onClick={props.onSave}
                  // Saving reads the *session*, not the ticket: it stays available while the
                  // session is alive, even after the handshake ticket's clock.
                  disabled={props.busy}
                  className="flex h-8 items-center gap-1.5 rounded-lg bg-accent-solid px-4 font-label-md text-label-md text-white transition-colors hover:bg-accent-solid-hover disabled:opacity-40"
                >
                  <Icon name="check_circle" size={16} />
                  {props.busy ? '保存中…' : props.savingLabel}
                </button>
              </>
            )}
          </div>
        </footer>
      </div>
    </div>
  );
}
