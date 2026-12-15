import { useCallback, useEffect, useRef, useState } from 'react';
import { Icon } from '../icons/Icon.js';
import {
  completeBrowserLogin,
  issueBrowserLiveViewTicket,
  releaseBrowserSession,
  resumeBrowserCheckpoint,
  startBrowserLoginSession,
  type BrowserLoginSession,
} from '../api.js';
import { BrowserLiveViewModal } from './BrowserLiveViewModal.js';
import { describeBrowserError } from './browser-errors.js';
import { LOGIN_DRAWER_ESCAPE_SCOPE, isTopEscapeScope, pushEscapeScope } from './modal-escape-scope.js';

/**
 * The canvas login drawer for a `browser_login` checkpoint.
 *
 * Two ways a checkpoint can be answered:
 *
 * - Path A — the run is still waiting on the browser tool and the session is alive. We issue a
 *   Live View ticket for that *same* session; "我已完成登录" resumes the pending tool so the
 *   agent continues on the same container with no lost context.
 * - Path B — the online window elapsed and the container was released. We start a fresh
 *   interactive login session for the profile, save the state, then ask the control plane to
 *   re-run the step, which injects the just-saved login state.
 *
 * Either way the operator only ever sees the remote page inside the iframe; the drawer never
 * touches a cookie or a CDP endpoint.
 */
export interface BrowserLoginDrawerProps {
  runId: string;
  /** The step node id the checkpoint was published against. */
  nodeId: string;
  attempt: number;
  browserSessionId?: string;
  profileKey?: string;
  reason?: string;
  loginUrl?: string;
  currentUrl?: string;
  suspended?: boolean;
  onClose(): void;
  /** Called after a successful path-B resume, with the id of the new run. */
  onResumed?(newRunId: string): void;
  /** Called after a path-A in-place resume so the shell can refresh the run. */
  onInPlaceResumed?(): void;
}

export function BrowserLoginDrawer(props: BrowserLoginDrawerProps) {
  const [session, setSession] = useState<BrowserLoginSession | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // True when this drawer started its own container, which therefore must be released on
  // cancel. A path-A session belongs to the run and must survive a cancel.
  const ownsSession = useRef(false);
  const started = useRef(false);
  /**
   * The live session id, mirrored into a ref so the unmount effect can release it.
   *
   * A drawer that unmounts (the run finished, the operator navigated away) without going
   * through `cancel` would otherwise leave its container running for its full session
   * lifetime.
   */
  const sessionIdRef = useRef<string | null>(null);
  const unmountedRef = useRef(false);
  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      const owned = sessionIdRef.current;
      sessionIdRef.current = null;
      if (owned !== null && ownsSession.current) {
        void releaseBrowserSession(owned).catch(() => undefined);
      }
    };
  }, []);

  const resolveSession = useCallback(async () => {
    setError(null);
    setBusy(true);
    try {
      if (props.suspended !== true && props.browserSessionId !== undefined) {
        try {
          const ticket = await issueBrowserLiveViewTicket(props.browserSessionId);
          ownsSession.current = false;
          sessionIdRef.current = ticket.sessionId;
          setSession(ticket);
          return;
        } catch {
          // The session was released between the checkpoint and now; fall through to a
          // fresh login session for the same profile.
        }
      }
      if (props.profileKey === undefined) {
        throw new Error('该登录断点缺少 profile 信息，无法拉起登录窗口');
      }
      const opened = await startBrowserLoginSession(props.profileKey);
      ownsSession.current = true;
      if (unmountedRef.current) {
        void releaseBrowserSession(opened.sessionId).catch(() => undefined);
        return;
      }
      sessionIdRef.current = opened.sessionId;
      setSession(opened);
    } catch (cause) {
      setError(describeBrowserError(cause));
    } finally {
      setBusy(false);
    }
  }, [props.browserSessionId, props.profileKey, props.suspended]);

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    void resolveSession();
  }, [resolveSession]);

  const refreshTicket = useCallback(async () => {
    if (session === null) return;
    setBusy(true);
    setError(null);
    try {
      const refreshed = await issueBrowserLiveViewTicket(session.sessionId);
      sessionIdRef.current = refreshed.sessionId;
      setSession(refreshed);
    } catch (cause) {
      setError(describeBrowserError(cause));
    } finally {
      setBusy(false);
    }
  }, [session]);

  const save = useCallback(async () => {
    if (session === null || props.profileKey === undefined) {
      setError('缺少 profile 信息，无法保存登录态');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const result = await completeBrowserLogin(session.sessionId, props.profileKey);
      sessionIdRef.current = null;
      ownsSession.current = false;
      // Path A: the pending tool resumed in place; the session stays alive for the run.
      if (result.resumed) {
        props.onInPlaceResumed?.();
        props.onClose();
        return;
      }
      // Path B: the container was released after saving; re-run the step with the new state.
      const resumed = await resumeBrowserCheckpoint(props.runId, props.nodeId, props.attempt);
      props.onResumed?.(resumed.runId);
      props.onClose();
    } catch (cause) {
      setError(describeBrowserError(cause));
    } finally {
      setBusy(false);
    }
  }, [session, props]);

  const cancel = useCallback(() => {
    const owned = ownsSession.current ? sessionIdRef.current : null;
    sessionIdRef.current = null;
    ownsSession.current = false;
    if (owned !== null) void releaseBrowserSession(owned).catch(() => undefined);
    props.onClose();
  }, [props.onClose]);

  // The preparing overlay is a modal too: Escape closes it (and releases anything it started).
  // Registered only while that overlay is shown, and against a ref so a re-render with a new
  // `cancel` identity cannot re-order the scope stack.
  const cancelRef = useRef(cancel);
  cancelRef.current = cancel;
  const showingPreparing = session === null;
  useEffect(() => {
    if (!showingPreparing) return;
    const release = pushEscapeScope(LOGIN_DRAWER_ESCAPE_SCOPE);
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (!isTopEscapeScope(LOGIN_DRAWER_ESCAPE_SCOPE)) return;
      event.preventDefault();
      cancelRef.current();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      release();
    };
  }, [showingPreparing]);

  if (session === null) {
    return (
      <div className="fixed inset-0 z-[60] flex items-center justify-center bg-text-primary/30 p-space-lg backdrop-blur-[2px]">
        <div className="w-full max-w-[420px] rounded-xl border border-border bg-surface p-space-lg text-center modal-shadow">
          <div className="mb-2 flex items-center justify-center gap-1.5 text-accent">
            <Icon name="verified_user" size={18} />
            <span className="font-title-md text-title-md text-text-primary">准备登录窗口</span>
          </div>
          <p className="font-body-sm text-body-sm text-text-secondary">
            {busy ? '正在拉起隔离的浏览器登录会话…' : '无法打开登录窗口'}
          </p>
          {error === null ? null : (
            <p className="mt-2 rounded-lg bg-danger-soft/50 px-2.5 py-1.5 font-body-sm text-body-sm text-danger">
              {error}
            </p>
          )}
          <div className="mt-3 flex justify-center gap-2">
            <button
              type="button"
              onClick={cancel}
              className="h-8 rounded-lg border border-border bg-surface-raised px-3 font-label-md text-label-md text-text-primary hover:bg-surface-sunken"
            >
              关闭
            </button>
            {error === null ? null : (
              <button
                type="button"
                onClick={() => void resolveSession()}
                className="h-8 rounded-lg bg-accent-solid px-3 font-label-md text-label-md text-white hover:bg-accent-solid-hover"
              >
                重试
              </button>
            )}
          </div>
        </div>
      </div>
    );
  }

  return (
    <BrowserLiveViewModal
      title="工作流运行中需要登录"
      guidance={
        props.reason !== undefined
          ? `${props.reason}${props.currentUrl !== undefined ? `（当前页面：${props.currentUrl}）` : ''}`
          : '该站点出现登录墙 / 二次验证 / 人机验证，请在此完成登录后继续运行。'
      }
      embedUrl={session.embedUrl}
      expiresAt={session.expiresAt}
      busy={busy}
      error={error}
      savingLabel="我已完成登录，继续运行"
      onRefreshTicket={() => void refreshTicket()}
      onSave={() => void save()}
      onCancel={cancel}
    />
  );
}
