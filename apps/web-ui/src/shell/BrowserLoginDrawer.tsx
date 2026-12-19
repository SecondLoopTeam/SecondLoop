import { useCallback, useEffect, useRef, useState } from 'react';
import { Icon } from '../icons/Icon.js';
import { useModalFocusTrap } from './useModalFocusTrap.js';
import { ApiRequestError } from '@secondloop/ui-canvas';
import { registrableDomain, siteProfileKey } from '@secondloop/core';
import {
  abortBrowserCheckpoint,
  createBrowserProfile,
  issueBrowserLiveViewTicket,
  releaseBrowserSession,
  resumeBrowserCheckpoint,
  startBrowserLoginSession,
  submitInterruptionDecision,
  type BrowserLoginSession,
} from '../api.js';
import { BrowserLiveViewModal } from './BrowserLiveViewModal.js';
import { describeBrowserError } from './browser-errors.js';
import {
  LOGIN_CONFIRM_ESCAPE_SCOPE,
  LOGIN_DRAWER_ESCAPE_SCOPE,
  isTopEscapeScope,
  pushEscapeScope,
} from './modal-escape-scope.js';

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
 * Reconnect degrades A→B automatically: if the original session's Live View ticket 404s, the
 * drawer opens a fresh login session for the same profile instead of framing a dead link.
 * "放弃等待" is a real action: it calls `abortBrowserCheckpoint`, releases whatever container
 * this drawer owns, and tells the shell to refresh the run and the pending-approval badge.
 */
export interface BrowserLoginDrawerProps {
  runId: string;
  /** The step node id the checkpoint was published against. */
  nodeId: string;
  attempt: number;
  browserSessionId?: string;
  profileKey?: string;
  /** Unique id of this checkpoint, used to route the decision back to the waiting tool. */
  checkpointId?: string;
  reason?: string;
  loginUrl?: string;
  currentUrl?: string;
  /** Registrable site domain the pause concerns, when the server already resolved it. */
  siteDomain?: string;
  /** Operator-facing hint passed through from `request_human_login`, in plain Chinese. */
  hint?: string;
  /** The step's human label, for the top context strip. */
  stepLabel?: string;
  /** The profile's display name, so the operator knows which account to log into. */
  profileDisplayName?: string;
  /** How long the backend waits for a human login, in seconds. */
  waitTimeoutSec?: number;
  /** ISO timestamp of when that wait window closes. */
  deadlineAt?: string;
  suspended?: boolean;
  onClose(): void;
  /** Called after a successful path-B resume, with the id of the new run. */
  onResumed?(newRunId: string): void;
  /** Called after a path-A in-place resume so the shell can refresh the run. */
  onInPlaceResumed?(): void;
  /** Called after "放弃等待" so the shell can refresh the run and pending approvals. */
  onAborted?(): void;
}

/** Map a raw checkpoint reason to a natural Chinese sentence (never leak English "login required"). */
function chineseReason(reason: string | undefined): string {
  if (reason === undefined || reason.trim() === '') {
    return '该站点出现登录墙 / 二次验证 / 人机验证，请在此完成登录后继续运行。';
  }
  const trimmed = reason.trim();
  const lowered = trimmed.toLowerCase();
  if (lowered.includes('login required') || lowered.includes('login_required')) {
    return '该站点要求登录后继续，请在此完成登录。';
  }
  // Only a reason that already reads as Chinese is shown verbatim; any other server enum
  // falls back to a plain Chinese sentence instead of leaking English to the operator.
  if (/[\u4e00-\u9fff]/u.test(trimmed)) return trimmed;
  return '该站点要求登录后继续，请在此完成登录。';
}

function domainOfUrl(url: string | undefined): string | undefined {
  if (url === undefined) return undefined;
  try {
    return new URL(url).hostname;
  } catch {
    return undefined;
  }
}

export function BrowserLoginDrawer(props: BrowserLoginDrawerProps) {
  const [session, setSession] = useState<BrowserLoginSession | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmAbort, setConfirmAbort] = useState(false);
  const [aborting, setAborting] = useState(false);
  // True when this drawer started its own container, which therefore must be released on
  // cancel. A path-A session belongs to the run and must survive a cancel.
  const ownsSession = useRef(false);
  const started = useRef(false);
  const prepDialogRef = useRef<HTMLDivElement>(null);
  useModalFocusTrap(prepDialogRef);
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

  // The countdown deadline is reactive, not frozen at mount: a timed-out session that is
  // reconnected (path A) or degraded to a fresh login session (path B) gets a brand-new wait
  // window, so the timeout overlay must clear instead of staying pinned to the old deadline.
  const renewedDeadline = useCallback(
    () => new Date(Date.now() + (props.waitTimeoutSec ?? 300) * 1000).toISOString(),
    [props.waitTimeoutSec],
  );
  const [deadlineAt, setDeadlineAt] = useState<string>(() =>
    props.deadlineAt !== undefined ? props.deadlineAt : renewedDeadline(),
  );

  /**
   * Open a fresh interactive login session (path B / reconnect fallback).
   *
   * With an explicit `profileKey` this is the profile's own login window. Without one — the
   * anonymous-run case where the step never bound an account — derive the implicit site
   * session key from the checkpoint's site domain (or current URL) so the server can still
   * remember the login by main domain once the operator finishes. A site without a public
   * registrable domain (localhost / IP) cannot own an automatic site session, so it reports a
   * plain Chinese reason instead of trying to invent one.
   */
  const openFreshSession = useCallback(async (): Promise<BrowserLoginSession> => {
    if (props.profileKey !== undefined) return startBrowserLoginSession(props.profileKey);
    const rawDomain = props.siteDomain ?? domainOfUrl(props.currentUrl ?? props.loginUrl);
    const domain = rawDomain === undefined ? null : registrableDomain(rawDomain);
    const profileKey = rawDomain === undefined ? null : siteProfileKey(rawDomain);
    const startUrl = props.currentUrl ?? props.loginUrl ?? (domain === null ? undefined : `https://${domain}/`);
    if (domain === null || profileKey === null || startUrl === undefined) {
      throw new Error('原登录窗口已失效，且无法确定目标网站，请关闭后重新运行该步骤。');
    }
    try {
      return await startBrowserLoginSession(profileKey);
    } catch (cause) {
      if (!(cause instanceof ApiRequestError) || cause.status !== 404) throw cause;
    }
    await createBrowserProfile({
      profileKey,
      displayName: domain,
      startUrl,
      allowedDomains: [domain, `*.${domain}`],
    });
    return startBrowserLoginSession(profileKey);
  }, [props.profileKey, props.siteDomain, props.currentUrl, props.loginUrl]);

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
          // fresh login session for the same site (or profile).
        }
      }
      const opened = await openFreshSession();
      ownsSession.current = true;
      if (unmountedRef.current) {
        void releaseBrowserSession(opened.sessionId).catch(() => undefined);
        return;
      }
      sessionIdRef.current = opened.sessionId;
      setDeadlineAt(renewedDeadline());
      setSession(opened);
    } catch (cause) {
      setError(describeBrowserError(cause));
    } finally {
      setBusy(false);
    }
  }, [props.browserSessionId, props.suspended, openFreshSession, renewedDeadline]);

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    void resolveSession();
  }, [resolveSession]);

  /**
   * Reconnect: re-issue a Live View ticket for the current session, degrading to a fresh
   * Path B login session for the same profile when the original session has been released
   * (a 404 from `issueBrowserLiveViewTicket`).
   */
  const reconnect = useCallback(async () => {
    if (session === null) {
      void resolveSession();
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const refreshed = await issueBrowserLiveViewTicket(session.sessionId);
      sessionIdRef.current = refreshed.sessionId;
      setDeadlineAt(renewedDeadline());
      setSession(refreshed);
    } catch {
      try {
        const opened = await openFreshSession();
        ownsSession.current = true;
        // The drawer may have been closed while the new session was being started: release it
        // instead of leaking a container nobody can see or cancel.
        if (unmountedRef.current) {
          void releaseBrowserSession(opened.sessionId).catch(() => undefined);
          return;
        }
        sessionIdRef.current = opened.sessionId;
        setDeadlineAt(renewedDeadline());
        setSession(opened);
      } catch (cause) {
        setError(describeBrowserError(cause));
      }
    } finally {
      setBusy(false);
    }
  }, [session, openFreshSession, resolveSession, renewedDeadline]);

  const save = useCallback(async () => {
    if (session === null) {
      setError('登录窗口尚未就绪，请稍后重试。');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      // Path A names the checkpoint so the server resolves the exact waiting login call in
      // place. Path B runs in a freshly opened settings-style session with no waiter: omit
      // the checkpointId so the server persists by main domain, releases the container, and
      // reports `resolved: false`, after which we re-run the step with the saved state.
      const pathA = !ownsSession.current && props.checkpointId !== undefined;
      const result = await submitInterruptionDecision(session.sessionId, {
        checkpointKind: 'browser_login',
        decision: 'login_completed',
        ...(props.profileKey === undefined ? {} : { profileKey: props.profileKey }),
        ...(pathA ? { checkpointId: props.checkpointId as string } : {}),
      });
      sessionIdRef.current = null;
      ownsSession.current = false;
      // Path A: the pending tool resumed in place; the session stays alive for the run.
      if (result.resolved === true || result.resumed === true) {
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

  /** "放弃等待": really release the checkpoint and the container, then refresh + close. */
  const doAbort = useCallback(async () => {
    setAborting(true);
    try {
      await abortBrowserCheckpoint(props.runId, props.nodeId, props.attempt);
    } catch (cause) {
      setError(describeBrowserError(cause));
      setAborting(false);
      setConfirmAbort(false);
      return;
    }
    const owned = ownsSession.current ? sessionIdRef.current : null;
    sessionIdRef.current = null;
    ownsSession.current = false;
    if (owned !== null) void releaseBrowserSession(owned).catch(() => undefined);
    setAborting(false);
    setConfirmAbort(false);
    props.onAborted?.();
    props.onClose();
  }, [props]);

  // The "确定放弃等待？" confirmation is its own modal layer. Register a LIFO scope while it
  // is open so one Escape dismisses only the confirmation and leaves the login window behind
  // — without this, Escape reached the Live View's own handler and closed the whole login.
  useEffect(() => {
    if (!confirmAbort) return;
    const release = pushEscapeScope(LOGIN_CONFIRM_ESCAPE_SCOPE);
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (!isTopEscapeScope(LOGIN_CONFIRM_ESCAPE_SCOPE)) return;
      event.preventDefault();
      if (!aborting) setConfirmAbort(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      release();
    };
  }, [confirmAbort, aborting]);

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

  const displayDomain = props.siteDomain ?? domainOfUrl(props.currentUrl ?? props.loginUrl);
  const guidanceParts = [chineseReason(props.reason)];
  if (props.hint !== undefined && props.hint.trim() !== '') guidanceParts.push(props.hint.trim());
  if (props.currentUrl !== undefined) guidanceParts.push(`当前页面：${props.currentUrl}`);
  const guidance = guidanceParts.join(' ');

  if (session === null) {
    return (
      <div className="fixed inset-0 z-[75] flex items-center justify-center bg-text-primary/30 p-space-lg backdrop-blur-[2px]">
        <div
          ref={prepDialogRef}
          role="dialog"
          aria-modal="true"
          aria-label="准备登录窗口"
          className="w-full max-w-[420px] rounded-xl border border-border bg-surface p-space-lg text-center modal-shadow"
        >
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
    <>
      <BrowserLiveViewModal
        title="请登录目标网站以继续运行"
        {...(props.stepLabel === undefined ? {} : { stepLabel: props.stepLabel })}
        accountLabel={props.profileDisplayName ?? props.profileKey ?? '临时会话'}
        {...(displayDomain === undefined ? {} : { domain: displayDomain })}
        {...(props.currentUrl === undefined && props.loginUrl === undefined
          ? {}
          : { addressUrl: props.currentUrl ?? props.loginUrl })}
        guidance={guidance}
        embedUrl={session.embedUrl}
        deadlineAt={deadlineAt}
        busy={busy}
        error={error}
        savingLabel="我已完成登录，继续运行"
        onRefresh={() => void reconnect()}
        onAbort={() => setConfirmAbort(true)}
        onSave={() => void save()}
        onCancel={cancel}
      />

      {confirmAbort ? (
        <div className="fixed inset-0 z-[80] flex items-center justify-center bg-text-primary/40 p-space-lg backdrop-blur-[2px]">
          <div
            role="alertdialog"
            aria-modal="true"
            aria-label="确认放弃等待"
            className="w-full max-w-[380px] rounded-xl border border-border bg-surface p-space-lg text-center modal-shadow"
          >
            <p className="font-title-md text-title-md text-text-primary">确定放弃本次登录等待？</p>
            <p className="mt-1 font-body-sm text-body-sm text-text-secondary">
              放弃后将释放浏览器会话并结束该断点，本次步骤会被中止。若只是想暂时关闭窗口，请用「取消」。
            </p>
            <div className="mt-3 flex justify-center gap-2">
              <button
                type="button"
                disabled={aborting}
                onClick={() => setConfirmAbort(false)}
                className="h-8 rounded-lg border border-border bg-surface-raised px-3 font-label-md text-label-md text-text-primary hover:bg-surface-sunken disabled:opacity-40"
              >
                取消
              </button>
              <button
                type="button"
                disabled={aborting}
                onClick={() => void doAbort()}
                className="h-8 rounded-lg bg-danger-solid px-3 font-label-md text-label-md text-white hover:opacity-90 disabled:opacity-40"
              >
                {aborting ? '正在放弃…' : '确认放弃等待'}
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </>
  );
}
