import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Icon } from '../icons/Icon.js';
import { useModalFocusTrap } from './useModalFocusTrap.js';
import { LIVE_VIEW_ESCAPE_SCOPE, isTopEscapeScope, pushEscapeScope } from './modal-escape-scope.js';

/**
 * The interactive Live View modal.
 *
 * The iframe loads the control-plane embed page, which proxies CDP screencast/input over a
 * one-time WebSocket ticket. The browser UI never sees a CDP URL or a cookie. Because the
 * WS upgrade consumes the ticket, a reload of the iframe (or a ticket that times out) needs a
 * fresh one — the countdown surfaces that and `onRefreshTicket` mints a new embed URL.
 *
 * The countdown is *not* a login deadline. The ticket only authorises the WebSocket handshake;
 * once the socket is up, the remote login session stays alive for its own (much longer)
 * lifetime. Treating "ticket expired" as "login window expired" locked the 保存登录态 button
 * after sixty seconds and made any 2FA or OAuth flow unfinishable. The embed page reports the
 * socket state over `postMessage`, and only a *disconnected* viewer asks for a refresh.
 *
 * Nothing here persists login material: the operator types credentials into the remote page
 * on the iframe; only "保存登录态" asks the control plane to export and encrypt-save.
 */
export interface BrowserLiveViewModalProps {
  title: string;
  guidance: string;
  embedUrl: string;
  expiresAt: string;
  busy: boolean;
  error: string | null;
  savingLabel: string;
  onRefreshTicket(): void;
  onSave(): void;
  onCancel(): void;
}

function secondsLeft(expiresAt: string, now: number): number {
  const at = Date.parse(expiresAt);
  if (Number.isNaN(at)) return 0;
  return Math.max(0, Math.round((at - now) / 1000));
}

export function BrowserLiveViewModal(props: BrowserLiveViewModalProps) {
  const dialogRef = useRef<HTMLDivElement>(null);
  useModalFocusTrap(dialogRef);
  const [now, setNow] = useState(() => Date.now());
  /** Socket state reported by the embed page; `null` until it says anything. */
  const [connected, setConnected] = useState<boolean | null>(null);

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);

  // The embed page posts on open/close so this modal knows whether the viewer is live. Without
  // it the only signal available was the ticket clock, which says nothing about the socket.
  useEffect(() => {
    setConnected(null);
    const onMessage = (event: MessageEvent) => {
      const data = event.data as { type?: unknown; status?: unknown } | null;
      if (data === null || typeof data !== 'object') return;
      if (data.type !== 'secondloop-live-view') return;
      if (data.status === 'connected') setConnected(true);
      else if (data.status === 'disconnected') setConnected(false);
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [props.embedUrl]);

  // Escape ownership: while this modal is open it is the innermost scope, so the settings
  // dialog behind it must not act on the same key. One Escape closes only this modal and runs
  // `onCancel`, which releases the session.
  //
  // Mount/unmount only: the callback is held in a ref and the dependency list is empty so a
  // parent re-render (the five-second runs poll) cannot re-order the scope stack.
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

  const remaining = useMemo(() => secondsLeft(props.expiresAt, now), [props.expiresAt, now]);
  const ticketExpired = remaining <= 0;
  // Only a viewer we know is disconnected (or one that never connected before its ticket
  // expired) needs the refresh overlay. A live socket keeps working past the ticket clock.
  const disconnected = connected === false || (connected === null && ticketExpired);

  const refresh = useCallback(() => {
    setConnected(null);
    props.onRefreshTicket();
  }, [props.onRefreshTicket]);

  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center bg-text-primary/30 p-space-lg backdrop-blur-[2px]">
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label={props.title}
        className="flex max-h-[calc(100vh-2rem)] w-full max-w-[1180px] flex-col overflow-hidden rounded-xl border border-border bg-surface modal-shadow"
      >
        <header className="flex items-start justify-between gap-space-md border-b border-border px-space-xl py-space-md">
          <div className="flex min-w-0 flex-col gap-1">
            <h2 className="font-title-md text-title-md text-text-primary">{props.title}</h2>
            <p className="font-body-sm text-body-sm text-text-secondary">{props.guidance}</p>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <span
              className={`inline-flex h-6 items-center gap-1.5 rounded-lg px-2 font-mono-sm text-mono-sm ${
                disconnected ? 'bg-danger-soft/50 text-danger' : 'bg-surface-sunken text-text-secondary'
              }`}
              title="票据只用于建立 WebSocket 连接；连接建立后登录窗口仍可继续使用"
            >
              <span className={`h-1.5 w-1.5 rounded-full ${disconnected ? 'bg-danger' : 'bg-success'}`} />
              {connected === true
                ? '已连接'
                : disconnected
                  ? '连接已断开'
                  : `连接中 ${String(remaining)}s`}
            </span>
            <button
              type="button"
              aria-label="刷新票据"
              onClick={refresh}
              className="flex h-7 items-center gap-1 rounded-lg border border-border bg-surface-raised px-2 font-label-sm text-label-sm text-text-primary hover:bg-surface-sunken"
            >
              <Icon name="refresh" size={14} className="text-accent" />
              刷新
            </button>
            <button
              type="button"
              aria-label="关闭"
              onClick={props.onCancel}
              className="flex h-7 w-7 items-center justify-center rounded-lg text-text-secondary hover:bg-surface-sunken hover:text-text-primary"
            >
              <Icon name="close" size={18} />
            </button>
          </div>
        </header>

        {/*
          The remote viewport is 1280×800 (16:10). A fixed short box letterboxed it and left
          ~250px of dead space on each side at 1440 wide, shrinking the actual page to about
          670px. Capping BOTH dimensions from the same height (`max-w` derived from
          `100vh-14rem`) keeps the ratio exact at 1440×900 and at a short 1280×800, where a
          height-only cap still came out about 2.05:1 and kept the side bars.
        */}
        <div className="relative flex w-full items-center justify-center overflow-hidden bg-[#0b0f14]">
          <div
            className="relative mx-auto aspect-[16/10] w-full max-h-[calc(100vh-14rem)] max-w-[calc((100vh-14rem)*16/10)]"
          >
            {disconnected ? (
              <div className="absolute inset-0 z-10 flex flex-col items-center justify-center gap-3 bg-[#0b0f14]/90 text-center">
                <p className="font-body-md text-body-md text-white/80">
                  登录窗口连接已断开（一次性票据已失效），为安全起见连接已结束。
                </p>
                <button
                  type="button"
                  onClick={refresh}
                  className="h-8 rounded-lg bg-accent-solid px-4 font-label-md text-label-md text-white hover:bg-accent-solid-hover"
                >
                  一键刷新重连
                </button>
              </div>
            ) : null}
            <iframe
              key={props.embedUrl}
              title={props.title}
              src={props.embedUrl}
              className="h-full w-full border-0"
              allow="clipboard-write"
            />
          </div>
        </div>

        {props.error === null ? null : (
          <p className="mx-space-xl mt-space-sm rounded-lg bg-danger-soft/50 px-2.5 py-1.5 font-body-sm text-body-sm text-danger">
            {props.error}
          </p>
        )}

        <footer className="flex items-center justify-between gap-space-md border-t border-border bg-surface-sunken/40 px-space-xl py-space-md">
          <span className="font-body-sm text-body-sm text-text-muted">
            请在此窗口内完成该站点的账号密码 / OAuth / 二次验证 / 人机验证。登录态仅加密保存在服务端，前端不会接触任何 Cookie。
          </span>
          <div className="flex shrink-0 items-center gap-2">
            <button
              type="button"
              onClick={props.onCancel}
              className="h-8 rounded-lg border border-border bg-surface-raised px-3 font-label-md text-label-md text-text-primary hover:bg-surface-sunken"
            >
              取消
            </button>
            <button
              type="button"
              onClick={props.onSave}
              // Saving reads the *session*, not the ticket: it stays available for as long as
              // the session is alive, even after the handshake ticket's sixty seconds are up.
              disabled={props.busy}
              className="h-8 rounded-lg bg-accent-solid px-3 font-label-md text-label-md text-white transition-colors hover:bg-accent-solid-hover disabled:opacity-40"
            >
              {props.busy ? '保存中…' : props.savingLabel}
            </button>
          </div>
        </footer>
      </div>
    </div>
  );
}
