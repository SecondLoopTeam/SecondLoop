import { useCallback, useEffect, useRef, useState } from 'react';
import { Icon } from '../icons/Icon.js';
import { useModalFocusTrap } from './useModalFocusTrap.js';
import { ApiRequestError, type ProjectedBrowserWindowState } from '@secondloop/ui-canvas';
import { registrableDomain, siteProfileKey, type AuthWallEvidence } from '@secondloop/core';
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
import { useBrowserWindowControl } from '../desktop/useBrowserWindowControl.js';
import { useQueuedHandback } from '../desktop/useQueuedHandback.js';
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
export interface LoginHandbackPendingMarker {
  sessionId: string;
  checkpointId?: string;
  runId: string;
  nodeId: string;
  attempt: number;
}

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
  /** Issue #112: desensitised auth-wall evidence summary for this login pause, when present. */
  authWallEvidence?: AuthWallEvidence;
  /** The step's human label, for the top context strip. */
  stepLabel?: string;
  /** The profile's display name, so the operator knows which account to log into. */
  profileDisplayName?: string;
  /**
   * Legacy wait window from older control planes. Kept for wire compatibility, but Issue #30
   * removed the human-login timeout: the UI never synthesizes a countdown from this value.
   */
  waitTimeoutSec?: number;
  /** Explicit ISO deadline supplied by the backend; absent means an unbounded steady wait. */
  deadlineAt?: string;
  suspended?: boolean;
  onClose(): void;
  /** Called after a successful path-B resume, with the id of the new run. */
  onResumed?(newRunId: string): void;
  /** Called after a path-A in-place resume so the shell can refresh the run. */
  onInPlaceResumed?(): void;
  /** Called after "放弃等待" so the shell can refresh the run and pending approvals. */
  onAborted?(): void;
  /* --- Optional desktop window projection/queue forwarded by the shell. */
  windowState?: ProjectedBrowserWindowState | null;
  queued?: boolean;
  queuePosition?: number | null;
  /** P1-12: keep the shell's auto-close suppression in sync with a queued hand-back. */
  onHandbackQueued?(sessionId: string, queuePosition: number): void;
  onHandbackSettled?(sessionId: string): void;
  /** P1-2 (R3): notified before the hand-back HTTP request so App suppresses auto-close. */
  onHandbackPendingChange?(pending: LoginHandbackPendingMarker | null): void;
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
  const [handbackQueue, setHandbackQueue] = useState<{
    sessionId: string;
    queuePosition: number;
    inPlace: boolean;
  } | null>(null);
  // True when this drawer started its own container, which therefore must be released on
  // cancel. A path-A session belongs to the run and must survive a cancel.
  const ownsSession = useRef(false);
  const initKeyRef = useRef<string | null>(null);
  const sessionGenRef = useRef(0);
  const reopenTicketSeqRef = useRef(0);
  const handbackQueueRef = useRef(handbackQueue);
  handbackQueueRef.current = handbackQueue;
  const onHandbackQueuedRef = useRef(props.onHandbackQueued);
  const onHandbackSettledRef = useRef(props.onHandbackSettled);
  const onHandbackPendingChangeRef = useRef(props.onHandbackPendingChange);
  onHandbackQueuedRef.current = props.onHandbackQueued;
  onHandbackSettledRef.current = props.onHandbackSettled;
  onHandbackPendingChangeRef.current = props.onHandbackPendingChange;
  const pendingMarkerRef = useRef<LoginHandbackPendingMarker | null>(null);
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
      // Do NOT bump session generations synchronously here: React StrictMode runs a simulated
      // cleanup+setup on first mount, and bumping would discard the single in-flight init
      // promise and leave the drawer permanently on 「正在拉起…」 (P1-02 R2). Genuine unmounts
      // are guarded by unmountedRef everywhere, and real browserSessionId switches bump via
      // resolveSession below.
      if (pendingMarkerRef.current !== null) {
        pendingMarkerRef.current = null;
        onHandbackPendingChangeRef.current?.(null);
      }
      const queued = handbackQueueRef.current;
      if (queued !== null) {
        handbackQueueRef.current = null;
        onHandbackSettledRef.current?.(queued.sessionId);
      }
      const owned = sessionIdRef.current;
      sessionIdRef.current = null;
      if (owned !== null && ownsSession.current) {
        void releaseBrowserSession(owned).catch(() => undefined);
      }
    };
  }, []);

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

  const initTargetKey = [
    props.runId,
    props.nodeId,
    String(props.attempt),
    props.checkpointId ?? '',
    props.browserSessionId ?? '',
    props.suspended === true ? '1' : '0',
    props.profileKey ?? '',
    props.siteDomain ?? '',
    props.currentUrl ?? '',
    props.loginUrl ?? '',
  ].join('|');
  const targetKeyRef = useRef(initTargetKey);
  targetKeyRef.current = initTargetKey;

  const beginHandbackPending = useCallback(
    (sessionId: string): LoginHandbackPendingMarker => {
      const marker: LoginHandbackPendingMarker = {
        sessionId,
        ...(props.checkpointId === undefined ? {} : { checkpointId: props.checkpointId }),
        runId: props.runId,
        nodeId: props.nodeId,
        attempt: props.attempt,
      };
      pendingMarkerRef.current = marker;
      onHandbackPendingChangeRef.current?.(marker);
      return marker;
    },
    [props.attempt, props.checkpointId, props.nodeId, props.runId],
  );
  const clearHandbackPending = useCallback((expected?: LoginHandbackPendingMarker): void => {
    if (pendingMarkerRef.current === null) return;
    if (expected !== undefined && pendingMarkerRef.current !== expected) return;
    pendingMarkerRef.current = null;
    onHandbackPendingChangeRef.current?.(null);
  }, []);

  const resolveSession = useCallback(async () => {
    const generation = sessionGenRef.current + 1;
    sessionGenRef.current = generation;
    const requestedTargetKey = targetKeyRef.current;
    const isCurrent = (): boolean =>
      !unmountedRef.current &&
      generation === sessionGenRef.current &&
      requestedTargetKey === targetKeyRef.current;
    setError(null);
    setBusy(true);
    try {
      if (props.suspended !== true && props.browserSessionId !== undefined) {
        try {
          const ticket = await issueBrowserLiveViewTicket(props.browserSessionId);
          if (!isCurrent()) return;
          ownsSession.current = false;
          sessionIdRef.current = ticket.sessionId;
          setSession(ticket);
          return;
        } catch {
          if (!isCurrent()) return;
          // The session was released between the checkpoint and now; fall through to a
          // fresh login session for the same site (or profile).
        }
      }
      const opened = await openFreshSession();
      if (!isCurrent()) {
        // P1-1 (R3): verify ownership before touching the current drawer state; a stale
        // request may only release the container it opened itself.
        void releaseBrowserSession(opened.sessionId).catch(() => undefined);
        return;
      }
      ownsSession.current = true;
      sessionIdRef.current = opened.sessionId;
      setSession(opened);
    } catch (cause) {
      if (!isCurrent()) return;
      setError(describeBrowserError(cause));
    } finally {
      if (isCurrent()) setBusy(false);
    }
  }, [props.browserSessionId, props.suspended, openFreshSession]);

  useEffect(() => {
    // Bind init to the session target, not StrictMode's effect replay: a simulated cleanup keeps
    // the same key and leaves the in-flight resolveSession promise current, while a real
    // browserSessionId/profile switch changes the key and runs a new generation.
    const previousKey = initKeyRef.current;
    if (previousKey === initTargetKey) return;
    initKeyRef.current = initTargetKey;
    if (previousKey !== null) {
      // P1-1 (R3): switching targets while an owned session is open must clear the old screen
      // and release the old owned container immediately, before starting the new target.
      sessionGenRef.current += 1;
      reopenTicketSeqRef.current += 1;
      const queued = handbackQueueRef.current;
      if (queued !== null) {
        handbackQueueRef.current = null;
        setHandbackQueue(null);
        onHandbackSettledRef.current?.(queued.sessionId);
      }
      clearHandbackPending();
      const owned = ownsSession.current ? sessionIdRef.current : null;
      sessionIdRef.current = null;
      ownsSession.current = false;
      setSession(null);
      setError(null);
      setConfirmAbort(false);
      if (owned !== null) {
        void releaseBrowserSession(owned).catch(() => undefined);
      }
    }
    void resolveSession();
  }, [clearHandbackPending, initTargetKey, resolveSession]);

  const currentSessionId = session?.sessionId ?? null;
  const propsWindowMatchesSession =
    props.windowState === undefined ||
    props.windowState === null ||
    currentSessionId === null ||
    props.windowState.sessionId === currentSessionId;
  const lastMatchedWindowRef = useRef<{
    sessionId: string | null;
    windowState: typeof props.windowState | null;
    queued: boolean;
    queuePosition: number | null;
  } | null>(null);
  if (
    lastMatchedWindowRef.current === null ||
    lastMatchedWindowRef.current.sessionId !== currentSessionId
  ) {
    lastMatchedWindowRef.current = {
      sessionId: currentSessionId,
      windowState: propsWindowMatchesSession ? (props.windowState ?? null) : null,
      queued: propsWindowMatchesSession && props.queued === true,
      queuePosition:
        propsWindowMatchesSession && typeof props.queuePosition === 'number'
          ? props.queuePosition
          : null,
    };
  } else if (propsWindowMatchesSession) {
    lastMatchedWindowRef.current = {
      sessionId: currentSessionId,
      windowState: props.windowState ?? null,
      queued: props.queued === true,
      queuePosition: typeof props.queuePosition === 'number' ? props.queuePosition : null,
    };
  }
  const liveWindowStateForSession = lastMatchedWindowRef.current.windowState;
  const liveQueuedProp = lastMatchedWindowRef.current.queued;
  const liveQueuePositionProp = lastMatchedWindowRef.current.queuePosition;

  // Desktop local window state for this session. The shared hook is gated by isDesktopRuntime()
  // so plain web builds (and legacy test api mocks) never touch the window-only endpoints; a
  // fresh SSE windowState overrides an older GET snapshot (P1-10) and stale responses are
  // discarded by session + monotonic lifecycle generations (P1-13).
  const windowControl = useBrowserWindowControl({
    sessionId: currentSessionId,
    liveWindowState: liveWindowStateForSession,
    onReopenResponse(response, reopenedSessionId) {
      if (response.ticket?.embedUrl !== undefined) {
        const nextSessionId = response.ticket.sessionId ?? reopenedSessionId;
        sessionIdRef.current = nextSessionId;
        setSession((current) =>
          current === null
            ? current
            : { ...current, sessionId: nextSessionId, embedUrl: response.ticket!.embedUrl },
        );
        return;
      }
      const requestSeq = reopenTicketSeqRef.current + 1;
      reopenTicketSeqRef.current = requestSeq;
      void issueBrowserLiveViewTicket(reopenedSessionId)
        .then((refreshed) => {
          if (
            unmountedRef.current ||
            requestSeq !== reopenTicketSeqRef.current ||
            sessionIdRef.current !== reopenedSessionId
          ) {
            return;
          }
          sessionIdRef.current = refreshed.sessionId;
          setSession((current) =>
            current === null
              ? current
              : { sessionId: refreshed.sessionId, embedUrl: refreshed.embedUrl },
          );
        })
        .catch(() => undefined);
    },
  });
  const runWindowAction = windowControl.runWindowAction;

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
    const generation = sessionGenRef.current + 1;
    sessionGenRef.current = generation;
    const requestedTargetKey = targetKeyRef.current;
    const isCurrent = (): boolean =>
      !unmountedRef.current &&
      generation === sessionGenRef.current &&
      requestedTargetKey === targetKeyRef.current;
    setBusy(true);
    setError(null);
    try {
      const refreshed = await issueBrowserLiveViewTicket(session.sessionId);
      if (!isCurrent()) return;
      sessionIdRef.current = refreshed.sessionId;
      setSession(refreshed);
    } catch {
      if (!isCurrent()) return;
      try {
        const opened = await openFreshSession();
        // The drawer may have been closed while the new session was being started: release it
        // instead of leaking a container nobody can see or cancel. P1-1 (R3): verify the
        // request is still current before claiming ownership of the new container.
        if (!isCurrent()) {
          void releaseBrowserSession(opened.sessionId).catch(() => undefined);
          return;
        }
        const previousOwned = ownsSession.current ? sessionIdRef.current : null;
        ownsSession.current = true;
        sessionIdRef.current = opened.sessionId;
        setSession(opened);
        if (previousOwned !== null && previousOwned !== opened.sessionId) {
          void releaseBrowserSession(previousOwned).catch(() => undefined);
        }
      } catch (cause) {
        if (!isCurrent()) return;
        setError(describeBrowserError(cause));
      }
    } finally {
      if (isCurrent()) setBusy(false);
    }
  }, [session, openFreshSession, resolveSession]);

  const save = useCallback(async () => {
    if (session === null) {
      setError('登录窗口尚未就绪，请稍后重试。');
      return;
    }
    const sessionSnapshot = session;
    const generation = sessionGenRef.current;
    const requestedTargetKey = targetKeyRef.current;
    const isCurrent = (): boolean =>
      !unmountedRef.current &&
      generation === sessionGenRef.current &&
      requestedTargetKey === targetKeyRef.current;
    let pendingMarker: LoginHandbackPendingMarker | null = null;
    setBusy(true);
    setError(null);
    try {
      // P1-2 (R3): mark the hand-back pending BEFORE the HTTP request so an early SSE
      // `checkpoint_resolved` or pending-list refresh cannot unmount this drawer mid-submit.
      pendingMarker = beginHandbackPending(sessionSnapshot.sessionId);
      // Path A names the checkpoint so the server resolves the exact waiting login call in
      // place. Path B runs in a freshly opened settings-style session with no waiter: omit
      // the checkpointId so the server persists by main domain, releases the container, and
      // reports `resolved: false`, after which we re-run the step with the saved state.
      const pathA = !ownsSession.current && props.checkpointId !== undefined;
      const result = await submitInterruptionDecision(sessionSnapshot.sessionId, {
        checkpointKind: 'browser_login',
        decision: 'login_completed',
        ...(props.profileKey === undefined ? {} : { profileKey: props.profileKey }),
        ...(pathA ? { checkpointId: props.checkpointId as string } : {}),
      });
      const currentAfterSubmit = isCurrent();
      const status = (result as { status?: string }).status;
      if (status === 'queued' || typeof result.queuePosition === 'number') {
        if (!currentAfterSubmit) {
          clearHandbackPending(pendingMarker);
          return;
        }
        const queuePosition =
          typeof result.queuePosition === 'number' && result.queuePosition > 0
            ? result.queuePosition
            : Math.max(0, result.waitingAhead ?? 0) + 1;
        setHandbackQueue({
          sessionId: sessionSnapshot.sessionId,
          queuePosition,
          inPlace: result.resolved === true || result.resumed === true,
        });
        onHandbackQueuedRef.current?.(sessionSnapshot.sessionId, queuePosition);
        return;
      }
      clearHandbackPending(pendingMarker);
      if (currentAfterSubmit) {
        sessionIdRef.current = null;
        ownsSession.current = false;
        // Path A: the pending tool resumed in place; the session stays alive for the run.
        if (result.resolved === true || result.resumed === true) {
          props.onInPlaceResumed?.();
          props.onClose();
          return;
        }
      } else if (result.resolved === true || result.resumed === true) {
        return;
      }
      // Path B: the container was released after saving; re-run the step with the new state.
      // Keep this resume even if the drawer was replaced/unmounted meanwhile (the shell guards
      // callbacks against a moved draft), but never touch drawer state after unmount.
      const resumed = await resumeBrowserCheckpoint(props.runId, props.nodeId, props.attempt);
      if (!isCurrent()) return;
      props.onResumed?.(resumed.runId);
      props.onClose();
    } catch (cause) {
      clearHandbackPending(pendingMarker ?? undefined);
      if (!isCurrent()) return;
      setError(describeBrowserError(cause));
    } finally {
      if (!unmountedRef.current) setBusy(false);
    }
  }, [session, props, beginHandbackPending, clearHandbackPending]);

  const saveRef = useRef(save);
  saveRef.current = save;

  const handleHandBackToAi = useCallback(() => {
    void runWindowAction('hide', { silent: true });
    void saveRef.current();
  }, [runWindowAction]);

  const activeHandbackQueue =
    session !== null &&
    handbackQueue !== null &&
    handbackQueue.sessionId === session.sessionId
      ? handbackQueue
      : null;
  const liveWindowQueueState = liveWindowStateForSession as
    | (typeof liveWindowStateForSession & { queued?: boolean; queuePosition?: number })
    | null;
  const queueRefreshKey =
    activeHandbackQueue === null
      ? ''
      : [
          liveQueuedProp ? '1' : '0',
          liveQueuePositionProp === null ? '' : String(liveQueuePositionProp),
          liveWindowStateForSession?.state ?? '',
          String(liveWindowStateForSession?.available ?? ''),
          String(liveWindowStateForSession?.visible ?? ''),
          liveWindowQueueState?.queued === true ? '1' : '0',
          liveWindowQueueState?.queuePosition === undefined
            ? ''
            : String(liveWindowQueueState.queuePosition),
        ].join(':');
  // P1-05 (R2): keep the panel open while queued and track the real GET /window state by
  // sessionId. SSE queue/window events are immediate refresh triggers; settlement comes from
  // the authoritative `queued === false` (no observed waiting edge required).
  useQueuedHandback({
    queue: activeHandbackQueue,
    sessionId: currentSessionId,
    refreshKey: queueRefreshKey,
    onPosition(queue, queuePosition) {
      setHandbackQueue((current) => {
        if (
          current === null ||
          current.sessionId !== queue.sessionId ||
          current.queuePosition === queuePosition
        ) {
          return current;
        }
        return { ...current, queuePosition };
      });
    },
    onSettled(queue) {
      const current = handbackQueueRef.current;
      if (current === null || current.sessionId !== queue.sessionId) return;
      handbackQueueRef.current = null;
      setHandbackQueue(null);
      clearHandbackPending();
      onHandbackSettledRef.current?.(queue.sessionId);
      if (queue.sessionId === sessionIdRef.current && current.inPlace) {
        sessionIdRef.current = null;
        ownsSession.current = false;
        props.onInPlaceResumed?.();
        props.onClose();
      }
    },
  });

  useEffect(() => {
    const queue = handbackQueue;
    if (queue === null) return;
    if (session?.sessionId !== undefined && queue.sessionId !== session.sessionId) {
      handbackQueueRef.current = null;
      setHandbackQueue(null);
    }
  }, [handbackQueue, session?.sessionId]);

  const dismissHandbackQueue = useCallback(() => {
    const queued = handbackQueueRef.current;
    if (queued === null) return;
    handbackQueueRef.current = null;
    setHandbackQueue(null);
    clearHandbackPending();
    onHandbackSettledRef.current?.(queued.sessionId);
    props.onClose();
  }, [clearHandbackPending, props.onClose]);

  const cancel = useCallback(() => {
    sessionGenRef.current += 1;
    reopenTicketSeqRef.current += 1;
    clearHandbackPending();
    const queued = handbackQueueRef.current;
    if (queued !== null) {
      handbackQueueRef.current = null;
      setHandbackQueue(null);
      onHandbackSettledRef.current?.(queued.sessionId);
    }
    const owned = ownsSession.current ? sessionIdRef.current : null;
    sessionIdRef.current = null;
    ownsSession.current = false;
    if (owned !== null) void releaseBrowserSession(owned).catch(() => undefined);
    props.onClose();
  }, [clearHandbackPending, props.onClose]);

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
    sessionGenRef.current += 1;
    reopenTicketSeqRef.current += 1;
    clearHandbackPending();
    const queued = handbackQueueRef.current;
    if (queued !== null) {
      handbackQueueRef.current = null;
      setHandbackQueue(null);
      onHandbackSettledRef.current?.(queued.sessionId);
    }
    const owned = ownsSession.current ? sessionIdRef.current : null;
    sessionIdRef.current = null;
    ownsSession.current = false;
    if (owned !== null) void releaseBrowserSession(owned).catch(() => undefined);
    setAborting(false);
    setConfirmAbort(false);
    props.onAborted?.();
    props.onClose();
  }, [clearHandbackPending, props]);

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
      <div className="sl-app-no-drag fixed inset-0 z-[75] flex items-center justify-center bg-scrim/35 p-space-lg backdrop-blur-[2px]">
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

  const activeQueue = activeHandbackQueue;
  const effectiveWindowState = windowControl.continueEmbedded
    ? null
    : windowControl.windowState;

  return (
    <>
      {activeQueue === null ? null : (
        <div
          role="status"
          data-login-handback-queue="true"
          className="sl-app-no-drag fixed left-1/2 top-4 z-[90] w-[min(92vw,420px)] -translate-x-1/2 rounded-xl border border-border bg-surface p-space-md modal-shadow"
        >
          <p className="text-center font-body-sm text-body-sm text-text-primary">
            已保存登录态，正在等待浏览器空闲槽位继续运行…
          </p>
          <p
            data-login-handback-queue-position="true"
            className="mt-1 text-center font-label-sm text-label-sm text-accent-ink"
          >
            当前排队第 {activeQueue.queuePosition} 位
          </p>
          <div className="mt-2 flex justify-center">
            <button
              type="button"
              data-login-handback-cancel="true"
              onClick={dismissHandbackQueue}
              className="h-7 rounded-lg border border-border bg-surface-raised px-3 font-label-sm text-label-sm text-text-primary hover:bg-surface-sunken"
            >
              关闭提示，排队继续
            </button>
          </div>
        </div>
      )}
      <BrowserLiveViewModal
        sessionId={session.sessionId}
        title="请登录目标网站以继续运行"
        {...(props.stepLabel === undefined ? {} : { stepLabel: props.stepLabel })}
        accountLabel={props.profileDisplayName ?? props.profileKey ?? '临时会话'}
        {...(displayDomain === undefined ? {} : { domain: displayDomain })}
        {...(props.currentUrl === undefined && props.loginUrl === undefined
          ? {}
          : { addressUrl: props.currentUrl ?? props.loginUrl })}
        guidance={guidance}
        embedUrl={session.embedUrl}
        {...(props.deadlineAt === undefined ? {} : { deadlineAt: props.deadlineAt })}
        busy={busy || activeQueue !== null}
        error={error}
        savingLabel="我已完成登录，继续运行"
        {...(props.authWallEvidence === undefined
          ? {}
          : { authWallEvidence: props.authWallEvidence })}
        windowState={effectiveWindowState}
        queued={
          liveQueuedProp || activeQueue !== null || windowControl.windowState?.queued === true
        }
        queuePosition={
          activeQueue?.queuePosition ??
          liveQueuePositionProp ??
          windowControl.windowState?.queuePosition ??
          null
        }
        onPopOutWindow={() => void runWindowAction('show', { focus: true })}
        onFocusWindow={() => void runWindowAction('show', { focus: true })}
        onReopenWindow={() => void runWindowAction('reopen')}
        onContinueEmbedded={() => windowControl.setContinueEmbedded(true)}
        onHandBackToAi={handleHandBackToAi}
        windowActionBusy={windowControl.actionBusy}
        windowActionError={windowControl.actionError}
        onRefresh={() => void reconnect()}
        onAbort={() => setConfirmAbort(true)}
        onSave={() => void save()}
        onCancel={cancel}
      />

      {confirmAbort ? (
        <div className="sl-app-no-drag fixed inset-0 z-[80] flex items-center justify-center bg-scrim/45 p-space-lg backdrop-blur-[2px]">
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
