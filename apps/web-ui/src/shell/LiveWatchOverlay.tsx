import { useCallback, useEffect, useRef, useState } from 'react';
import type { LiveLogEntry } from '@secondloop/core';
import { describeRunError } from '@secondloop/ui-canvas';
import { Icon } from '../icons/Icon.js';
import {
  LIVE_WATCH_COLLAPSED_HEIGHT_PX,
  LIVE_WATCH_COLLAPSED_WIDTH_PX,
  LIVE_WATCH_INSET_PX,
  LIVE_WATCH_MAX_VIEWPORT_INSET_PX,
} from './canvas-floor-layout.js';
import { JumpToLatestStrip, useAutoFollowScroll } from '../lib/useAutoFollowScroll.js';
import {
  describeBrowserWindowActionError,
  issueBrowserLiveViewTicket,
  postBrowserSessionWindow,
  requestBrowserTakeover,
  submitInterruptionDecision,
  submitOperatorTakeoverDecision,
  trustBrowserDeviceNow,
  type BrowserLoginSession,
  type BrowserSessionWindowAction,
  type BrowserSessionWindowActionRequest,
  type BrowserTakeoverResponse,
} from '../api.js';
import {
  BrowserDualModeBar,
  BrowserDualModeOverlay,
  resolveBrowserDualModeState,
  type DualModeWindowState,
} from '../desktop/BrowserDualModeBar.js';
import { isDesktopRuntime } from '../desktop/bridge.js';
import {
  isRecoverableUserClosedWindow,
  projectBrowserWindowState,
} from '../desktop/browser-window-state.js';
import { useQueuedHandback } from '../desktop/useQueuedHandback.js';
import {
  CHALLENGE_TAKEOVER,
  displayUrl,
  filterNoiseLog,
  isChallengeCheckpoint,
  liveWatchPhasePill,
  POINTER_HIGHLIGHT_FRESHNESS_MS,
  takeoverBar,
  type LiveWatchPhase,
} from './live-watch-helpers.js';

/**
 * The read-only Live Watch overlay for a running browser step (Issue #23 WP3/WP4).
 *
 * It is a lightweight floating panel (bottom-right) with a one-click 放大 to a full-screen
 * view, so watching never covers the canvas. Watching is read-only by default: the ticket is
 * minted `readOnly:true` and the server hard-blocks keyboard/mouse. The top bar carries the
 * step name, a state capsule (只读观看中 / 正在暂停… / 人工接管中), the current (truncated) URL and
 * the live Chinese action summary. A 暂停并接管 button turns the same panel interactive; from
 * there 交回 AI 继续 (optional one-line hint) or 停止运行 finish the takeover. Closing the panel
 * only detaches the view — it never touches the running step.
 *
 * The server calls are behind an injectable `client` so the whole state machine can be tested
 * without a live browser container.
 */
export interface LiveWatchClient {
  issueTicket(sessionId: string, readOnly: boolean): Promise<BrowserLoginSession>;
  requestTakeover(sessionId: string): Promise<BrowserTakeoverResponse>;
  decideTakeover(
    sessionId: string,
    request: { decision: 'continue' | 'stop'; checkpointId?: string; hint?: string },
  ): Promise<{
    ok?: boolean;
    resolved?: boolean;
    decision?: string;
    status?: string;
    queuePosition?: number;
    waitingAhead?: number;
  }>;
  /** Issue #57 M5: primary "记住信任态并继续" for a challenge checkpoint. */
  trustNow?: (
    sessionId: string,
    request: { saveTrust: boolean; checkpointId?: string },
  ) => Promise<{
    ok?: boolean;
    resolved?: boolean;
    decision?: string;
    trustSaved?: boolean;
    status?: string;
    queuePosition?: number;
    waitingAhead?: number;
  }>;
  /** Issue #57 M5: secondary "仅本次继续" (no device trust saved). */
  challengeOnce?: (
    sessionId: string,
    request: { checkpointId?: string },
  ) => Promise<{
    ok?: boolean;
    resolved?: boolean;
    decision?: string;
    status?: string;
    queuePosition?: number;
    waitingAhead?: number;
  }>;
  /** Issue #57 M5: "放弃等待" — stop the parked challenge. */
  challengeStop?: (
    sessionId: string,
    request: { checkpointId?: string },
  ) => Promise<{ ok?: boolean; resolved?: boolean; decision?: string }>;
}

/**
 * The amber bar's guidance names *where* the continue buttons are, so it has to follow the
 * layout: the compact window stacks them under the sentence, the full-screen window puts them
 * to its right. Kept beside the component (not in live-watch-helpers) because it is pure layout
 * wording and each variant must stay in step with the class that produces it below.
 */
const CHALLENGE_GUIDANCE = {
  stacked: '请在下方画面直接拖动完成滑块验证，完成后点击下方按钮记住信任态继续运行',
  inline: CHALLENGE_TAKEOVER.guidance,
} as const;

export const defaultLiveWatchClient: LiveWatchClient = {
  issueTicket: (sessionId, readOnly) => issueBrowserLiveViewTicket(sessionId, { readOnly }),
  requestTakeover: (sessionId) => requestBrowserTakeover(sessionId),
  decideTakeover: (sessionId, request) => submitOperatorTakeoverDecision(sessionId, request),
  trustNow: (sessionId, request) => trustBrowserDeviceNow(sessionId, request),
  challengeOnce: (sessionId, request) =>
    submitInterruptionDecision(sessionId, {
      checkpointKind: 'challenge' as unknown as Parameters<typeof submitInterruptionDecision>[1]['checkpointKind'],
      decision: 'challenge_solved_once',
      ...(request.checkpointId === undefined ? {} : { checkpointId: request.checkpointId }),
    }),
  challengeStop: (sessionId, request) =>
    submitInterruptionDecision(sessionId, {
      checkpointKind: 'challenge' as unknown as Parameters<typeof submitInterruptionDecision>[1]['checkpointKind'],
      decision: 'stopped' as unknown as Parameters<typeof submitInterruptionDecision>[1]['decision'],
      ...(request.checkpointId === undefined ? {} : { checkpointId: request.checkpointId }),
    }),
};

export interface LiveWatchOverlayProps {
  sessionId: string;
  /** The step's human label, shown in the top bar. */
  stepLabel: string;
  currentUrl?: string;
  /** A short Chinese summary of what the AI is doing right now (from the live stream). */
  actionSummary?: string;
  /**
   * Set by the parent when the step reached a terminal state (succeeded / failed / aborted).
   * The overlay then stops streaming and shows a gentle "步骤已结束" panel instead of leaving a
   * dead iframe attached; this is the authoritative fallback that does not rely on the cross-frame
   * `secondloop-live-view:ended` postMessage.
   */
  stepEnded?: boolean;
  /**
   * The per-step live execution log (Issue #25 Cap4), built from `canvas_events` by
   * `buildRunLog`. The small window shows it behind a toggle; full screen lays it out beside
   * the live frame. Kept optional so the read-only viewer still works before the stream
   * produces its first tool event.
   */
  log?: readonly LiveLogEntry[];
  /** Live checkpoint kind for this session, so a parked operator_takeover flips to interactive. */
  checkpointKind?: string;
  checkpointId?: string;
  /** Desktop local window projection forwarded by App via browserWindowStateForSession. */
  windowState?: DualModeWindowState | null;
  queued?: boolean;
  queuePosition?: number | null;
  /** P1-12: notify the shell to keep this overlay mounted / suppressed while queued. */
  onHandbackQueued?(sessionId: string, queuePosition: number): void;
  onHandbackSettled?(sessionId: string): void;
  /** Optional override for tests; defaults to preload bridge presence (P1-9). */
  desktopEnabled?: boolean;
  /**
   * A transient click-location highlight (Issue #26). When this changes, the overlay forwards
   * it into the same-origin live-view iframe, which paints a short-lived ring on the frame.
   * `ts` only identifies the source event (repeat posts with the same `ts` are coalesced by
   * the effect); the fade timing lives in the embed page.
   */
  pointerHighlight?: { nx: number; ny: number; ts: number };
  /**
   * Open the interactive login flow for the session's `browser_login` checkpoint (Issue #25
   * P0#5). The gateway is parked inside the login interruption, so requesting a takeover would
   * queue a pause that can never be reached; the login drawer resolves the checkpoint instead.
   */
  onOpenLogin?: () => void;
  client?: LiveWatchClient;
  /**
   * Reports whether this overlay is currently occupying the collapsed bottom-right corner
   * and its measured height, so the diff preview can reserve exactly that much floor space
   * (including the extra height when the 200px log panel is open). Expanded full-screen
   * reports `collapsed: false` and releases the reservation.
   */
  onCollapsedMetricsChange?(metrics: {
    collapsed: boolean;
    left: number;
    width: number;
    height: number;
  }): void;
  onClose(): void;
}

export function LiveWatchOverlay(props: LiveWatchOverlayProps) {
  const client = props.client ?? defaultLiveWatchClient;
  const desktopEnabled = props.desktopEnabled ?? isDesktopRuntime();
  const interactiveCheckpoint =
    props.checkpointKind === 'operator_takeover' || props.checkpointKind === 'challenge';
  const humanCheckpoint =
    interactiveCheckpoint || props.checkpointKind === 'browser_login';
  const windowStateMatchesSession =
    props.windowState === undefined ||
    props.windowState === null ||
    props.windowState.sessionId === props.sessionId;
  const lastMatchedWindowRef = useRef<{
    sessionId: string;
    windowState: DualModeWindowState | null;
    queued: boolean;
    queuePosition: number | null;
  } | null>(null);
  if (lastMatchedWindowRef.current === null || lastMatchedWindowRef.current.sessionId !== props.sessionId) {
    lastMatchedWindowRef.current = {
      sessionId: props.sessionId,
      windowState:
        windowStateMatchesSession && props.windowState !== undefined && props.windowState !== null
          ? (props.windowState as DualModeWindowState)
          : null,
      queued: windowStateMatchesSession && props.queued === true,
      queuePosition:
        windowStateMatchesSession && typeof props.queuePosition === 'number'
          ? props.queuePosition
          : null,
    };
  } else if (windowStateMatchesSession) {
    lastMatchedWindowRef.current = {
      sessionId: props.sessionId,
      windowState:
        props.windowState !== undefined && props.windowState !== null
          ? (props.windowState as DualModeWindowState)
          : null,
      queued: props.queued === true,
      queuePosition: typeof props.queuePosition === 'number' ? props.queuePosition : null,
    };
  }
  const matchedWindowState = lastMatchedWindowRef.current.windowState;
  const propsQueued = lastMatchedWindowRef.current.queued;
  const propsQueuePosition = lastMatchedWindowRef.current.queuePosition;
  const liveWindowQueued = matchedWindowState?.queued === true;
  const liveWindowQueuePosition = matchedWindowState?.queuePosition ?? null;
  const [phase, setPhase] = useState<LiveWatchPhase>('connecting');
  const [embedUrl, setEmbedUrl] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [hint, setHint] = useState('');
  const [expanded, setExpanded] = useState(false);
  // Small window hides the log until asked; full screen always shows it beside the frame.
  const [showLog, setShowLog] = useState(false);
  // The embed page's normal close (code 1000/1001) posts `status:'ended'`; this mirror lets the
  // same-origin message end the view even before the parent's `stepEnded` prop catches up.
  const [ended, setEnded] = useState(false);
  // Connection state from the embed page's `secondloop-live-view` posts. A `disconnected`
  // state offers the reconnect fallback (Issue §3 "重新连接 / 放弃等待"); a normal close is
  // `ended`, never a reconnect prompt.
  const [connection, setConnection] = useState<'connecting' | 'connected' | 'disconnected'>(
    'connecting',
  );
  const [windowOverride, setWindowOverride] = useState<DualModeWindowState | null | undefined>(
    undefined,
  );
  const [windowActionBusy, setWindowActionBusy] = useState(false);
  const [windowActionError, setWindowActionError] = useState<string | null>(null);
  const [continueEmbedded, setContinueEmbedded] = useState(false);
  const [handbackQueue, setHandbackQueue] = useState<{
    sessionId: string;
    queuePosition: number;
  } | null>(null);
  const handbackQueueRef = useRef(handbackQueue);
  handbackQueueRef.current = handbackQueue;
  const propsSessionIdRef = useRef(props.sessionId);
  propsSessionIdRef.current = props.sessionId;
  const onHandbackSettledRef = useRef(props.onHandbackSettled);
  onHandbackSettledRef.current = props.onHandbackSettled;
  const unmountedRef = useRef(false);
  const windowGenRef = useRef(0);
  const ticketGenRef = useRef(0);
  const actionLockRef = useRef(false);
  const decisionLockRef = useRef(false);
  const liveWindowSignature =
    matchedWindowState === null
      ? ''
      : [
          matchedWindowState.sessionId,
          matchedWindowState.state,
          String(matchedWindowState.available),
          String(matchedWindowState.visible),
          matchedWindowState.reason ?? '',
          String(matchedWindowState.frameStalled === true),
          String(matchedWindowState.stalledSinceMs ?? ''),
        ].join(':');
  const liveWindowSignatureRef = useRef(liveWindowSignature);
  const liveWindowVersionRef = useRef(0);
  if (liveWindowSignatureRef.current !== liveWindowSignature) {
    liveWindowSignatureRef.current = liveWindowSignature;
    liveWindowVersionRef.current += 1;
  }

  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      actionLockRef.current = false;
      decisionLockRef.current = false;
      const queue = handbackQueueRef.current;
      if (queue !== null) {
        handbackQueueRef.current = null;
        onHandbackSettledRef.current?.(queue.sessionId);
      }
    };
  }, []);

  useEffect(() => {
    setWindowOverride(undefined);
    setContinueEmbedded(false);
    setWindowActionError(null);
  }, [
    props.sessionId,
    matchedWindowState?.sessionId,
    matchedWindowState?.state,
    matchedWindowState?.reason,
    matchedWindowState?.visible,
    matchedWindowState?.available,
    matchedWindowState?.frameStalled,
    matchedWindowState?.stalledSinceMs,
  ]);

  useEffect(() => {
    const queue = handbackQueueRef.current;
    if (queue !== null && queue.sessionId !== props.sessionId) {
      handbackQueueRef.current = null;
      setHandbackQueue(null);
      onHandbackSettledRef.current?.(queue.sessionId);
      return;
    }
    if (queue !== null) {
      handbackQueueRef.current = null;
      setHandbackQueue(null);
    }
  }, [props.sessionId]);

  const openTicket = useCallback(
    async (readOnly: boolean, nextPhase: LiveWatchPhase): Promise<void> => {
      const sessionId = props.sessionId;
      const generation = ticketGenRef.current + 1;
      ticketGenRef.current = generation;
      const isCurrent = (): boolean =>
        !unmountedRef.current &&
        generation === ticketGenRef.current &&
        propsSessionIdRef.current === sessionId;
      setError(null);
      setConnection('connecting');
      try {
        const ticket = await client.issueTicket(sessionId, readOnly);
        if (!isCurrent()) return;
        setEmbedUrl(ticket.embedUrl);
        setPhase(nextPhase);
      } catch (cause) {
        if (!isCurrent()) return;
        setError(cause instanceof Error ? cause.message : String(cause));
        setPhase(nextPhase);
      }
    },
    [client, props.sessionId],
  );

  const startedRef = useRef(false);
  const upgradedRef = useRef(false);
  const autoShownRef = useRef(false);
  const previousSessionIdRef = useRef(props.sessionId);
  useEffect(() => {
    const sessionChanged = previousSessionIdRef.current !== props.sessionId;
    if (sessionChanged) {
      previousSessionIdRef.current = props.sessionId;
      // Real session switch: invalidate all in-flight ticket/window work and reset per-session
      // view state. (StrictMode's simulated cleanup/remount keeps the same sessionId, so it
      // does not bump these generations and the first ticket promise still lands — P1-02 R2.)
      ticketGenRef.current += 1;
      windowGenRef.current += 1;
      actionLockRef.current = false;
      decisionLockRef.current = false;
      upgradedRef.current = false;
      autoShownRef.current = false;
      startedRef.current = false;
      setEmbedUrl(null);
      setPhase('connecting');
      setConnection('connecting');
      setError(null);
      setEnded(false);
      setWindowOverride(undefined);
      setContinueEmbedded(false);
      setWindowActionError(null);
    }
    // A step that is already over must not mint a ticket for a released session (that request
    // can only 404). `stepEnded` flips this on; `ended` can also arrive before the first ticket.
    if (props.stepEnded === true) return;
    if (!sessionChanged && ended) return;
    if (startedRef.current) return;
    startedRef.current = true;
    // Issue #57 M5 P0-2: a `challenge` needs an INTERACTIVE ticket (readOnly:false) so the
    // operator can drag the slider in the canvas; only a plain running step is read-only.
    void openTicket(
      !interactiveCheckpoint,
      interactiveCheckpoint ? 'interactive' : 'readonly',
    );
  }, [interactiveCheckpoint, openTicket, props.checkpointKind, props.sessionId, props.stepEnded, ended]);

  // Issue #26: forward a transient click-location highlight into the same-origin embed page.
  // The embed page validates `event.origin === location.origin` on its side too; here we only
  // post to the exact iframe we own (`contentWindow`), targeted at our own origin.
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const shellRef = useRef<HTMLDivElement>(null);
  const collapsedMetricsRef = useRef(props.onCollapsedMetricsChange);
  collapsedMetricsRef.current = props.onCollapsedMetricsChange;
  const highlightRef = useRef<LiveWatchOverlayProps['pointerHighlight']>(undefined);
  const postHighlight = useCallback((pointer: { nx: number; ny: number; ts: number }): void => {
    const target = iframeRef.current?.contentWindow;
    if (target == null) return;
    target.postMessage(
      { type: 'secondloop-live-view-highlight', nx: pointer.nx, ny: pointer.ny, ts: pointer.ts },
      window.location.origin,
    );
  }, []);
  // Depend only on `ts`: a re-render that carries the same pointer must not restart the fade.
  const highlightTs = props.pointerHighlight?.ts;
  useEffect(() => {
    const pointer = props.pointerHighlight;
    highlightRef.current = pointer;
    if (pointer === undefined) return;
    postHighlight(pointer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [highlightTs, postHighlight]);

  // The embed page posts from the same origin when its socket closes normally (the step
  // ended). Only accept that same-origin `ended` signal when it comes from the exact iframe we
  // own: a null `contentWindow` or a different `event.source` is ignored, never treated as
  // trustworthy. This deliberately does not rely on a permissive "source missing = allow" path.
  useEffect(() => {
    const onMessage = (event: MessageEvent): void => {
      if (event.origin !== window.location.origin) return;
      const source = iframeRef.current?.contentWindow;
      if (source == null || event.source !== source) return;
      const data = event.data as { type?: unknown; status?: unknown } | null;
      if (data === null || typeof data !== 'object') return;
      if (data.type !== 'secondloop-live-view') return;
      if (data.status === 'ended') setEnded(true);
      else if (data.status === 'connected') setConnection('connected');
      else if (data.status === 'disconnected') setConnection('disconnected');
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, []);

  // A takeover requested while the AI was mid-action parks only when the gateway reaches the
  // tool boundary; the resulting `operator_takeover` checkpoint is what upgrades this panel.
  // It also covers opening the panel right as a takeover checkpoint lands (readonly → interactive).
  useEffect(() => {
    // Nothing to upgrade once the step is over.
    if (props.stepEnded === true || ended) return;
    // Issue #57 M5 P0-2: upgrade to an interactive ticket for both an operator takeover and a
    // slider/captcha `challenge` (an earlier read-only ticket could not drive the canvas).
    if (props.checkpointKind !== 'operator_takeover' && props.checkpointKind !== 'challenge') return;
    if (upgradedRef.current) return;
    if (phase !== 'pausing' && phase !== 'readonly') return;
    upgradedRef.current = true;
    void openTicket(false, 'interactive');
  }, [props.checkpointKind, phase, openTicket, props.stepEnded, ended]);

  // Issue §3 reconnect fallback: re-mint a fresh single-use ticket (the old one is consumed)
  // and reload the frame. Keeps the same interactive/read-only intent as the current checkpoint.
  const reconnect = useCallback(() => {
    const interactiveCheckpoint =
      props.checkpointKind === 'operator_takeover' || props.checkpointKind === 'challenge';
    void openTicket(!interactiveCheckpoint, interactiveCheckpoint ? 'interactive' : 'readonly');
  }, [openTicket, props.checkpointKind]);

  const startTakeover = useCallback(async () => {
    if (decisionLockRef.current) return;
    decisionLockRef.current = true;
    const sessionId = props.sessionId;
    setBusy(true);
    setError(null);
    try {
      const response = await client.requestTakeover(sessionId);
      if (unmountedRef.current || propsSessionIdRef.current !== sessionId) return;
      if (response.status === 'paused' && response.embedUrl !== undefined) {
        setEmbedUrl(response.embedUrl);
        setPhase('interactive');
      } else {
        setPhase('pausing');
      }
    } catch (cause) {
      if (unmountedRef.current || propsSessionIdRef.current !== sessionId) return;
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      decisionLockRef.current = false;
      if (!unmountedRef.current) setBusy(false);
    }
  }, [client, props.sessionId]);

  const openLoginOrTakeover = useCallback(() => {
    if (props.checkpointKind === 'browser_login') {
      props.onOpenLogin?.();
      return;
    }
    void startTakeover();
  }, [props.checkpointKind, props.onOpenLogin, startTakeover]);

  const runWindowAction = useCallback(
    async (
      action: BrowserSessionWindowAction,
      options: { focus?: boolean; silent?: boolean } = {},
    ): Promise<void> => {
      if (!desktopEnabled || typeof postBrowserSessionWindow !== 'function') {
        if (options.silent !== true) {
          setWindowActionError('当前环境暂不支持独立浏览器窗口操作。');
        }
        return;
      }
      const sessionId = props.sessionId;
      if (options.silent !== true) {
        if (actionLockRef.current) return;
        setWindowActionBusy(true);
        setWindowActionError(null);
      }
      actionLockRef.current = true;
      const liveVersionAtStart = liveWindowVersionRef.current;
      const generation = windowGenRef.current + 1;
      windowGenRef.current = generation;
      const isCurrent = (): boolean =>
        !unmountedRef.current &&
        generation === windowGenRef.current &&
        propsSessionIdRef.current === sessionId;
      const readOnlyMode = !interactiveCheckpoint;
      try {
        // P1-11: read-only watch never steals focus and always sends focus:false, avoiding
        // 409 not_parked from the server's interactive gate; interactive checkpoints allow focus.
        let request: BrowserSessionWindowActionRequest = { action };
        if (action === 'show' || action === 'reopen') {
          if (readOnlyMode) request = { action, focus: false };
          else if (options.focus !== undefined) request = { action, focus: options.focus };
        }
        const response = await postBrowserSessionWindow(sessionId, request);
        if (!isCurrent()) return;
        if (response?.window !== undefined) {
          // A newer SSE window state overrides a late action response (P1-10/P1-13).
          if (liveWindowVersionRef.current === liveVersionAtStart) {
            setWindowOverride(projectBrowserWindowState(sessionId, response.window));
          }
          setContinueEmbedded(false);
        }
        if (action === 'reopen') {
          // P1-10: a successful reopen clears the terminal/closed view and refreshes the
          // single-use ticket/embedUrl so the iframe rebinds to the live session.
          setEnded(false);
          setConnection('connecting');
          setError(null);
          if (response?.ticket?.embedUrl !== undefined) {
            setEmbedUrl(response.ticket.embedUrl);
          } else {
            try {
              const ticket = await client.issueTicket(sessionId, readOnlyMode);
              if (!isCurrent()) return;
              setEmbedUrl(ticket.embedUrl);
              setPhase(interactiveCheckpoint ? 'interactive' : 'readonly');
            } catch (cause) {
              if (!isCurrent()) return;
              setError(cause instanceof Error ? cause.message : String(cause));
            }
          }
        }
      } catch (cause) {
        if (!isCurrent()) return;
        if (options.silent !== true) {
          setWindowActionError(describeBrowserWindowActionError(cause));
        }
      } finally {
        if (!unmountedRef.current && generation === windowGenRef.current) {
          actionLockRef.current = false;
          if (options.silent !== true) setWindowActionBusy(false);
        }
      }
    },
    [client, desktopEnabled, interactiveCheckpoint, props.sessionId],
  );

  useEffect(() => {
    // P1-03 (R2): plain read-only observation must NEVER auto-show the native window at mount.
    // Only a genuinely parked human checkpoint (operator takeover / challenge) brings it forward
    // once; a read-only pop-out is an explicit operator click with focus:false.
    if (!desktopEnabled || !interactiveCheckpoint || typeof postBrowserSessionWindow !== 'function') {
      return;
    }
    if (props.stepEnded === true || ended || autoShownRef.current) return;
    autoShownRef.current = true;
    void runWindowAction('show', { focus: true, silent: true });
  }, [desktopEnabled, interactiveCheckpoint, props.stepEnded, ended, runWindowAction]);

  type QueueCapableResult = {
    status?: string;
    queuePosition?: number;
    waitingAhead?: number;
  };

  const handleQueuedResult = useCallback(
    (result: QueueCapableResult | null | undefined, sessionId: string): boolean => {
      if (result === null || result === undefined) return false;
      if (result.status !== 'queued' && typeof result.queuePosition !== 'number') return false;
      const queuePosition =
        typeof result.queuePosition === 'number' && result.queuePosition > 0
          ? result.queuePosition
          : Math.max(0, result.waitingAhead ?? 0) + 1;
      const next = { sessionId, queuePosition };
      handbackQueueRef.current = next;
      setHandbackQueue(next);
      props.onHandbackQueued?.(sessionId, queuePosition);
      return true;
    },
    [props],
  );

  const decide = useCallback(
    async (decision: 'continue' | 'stop') => {
      if (decisionLockRef.current) return;
      decisionLockRef.current = true;
      const sessionId = props.sessionId;
      setBusy(true);
      setError(null);
      try {
        const trimmed = hint.trim();
        const result = await client.decideTakeover(sessionId, {
          decision,
          ...(props.checkpointId === undefined ? {} : { checkpointId: props.checkpointId }),
          ...(decision === 'continue' && trimmed !== '' ? { hint: trimmed } : {}),
        });
        if (unmountedRef.current || propsSessionIdRef.current !== sessionId) return;
        if (handleQueuedResult(result, sessionId)) return;
        props.onClose();
      } catch (cause) {
        if (unmountedRef.current || propsSessionIdRef.current !== sessionId) return;
        setError(cause instanceof Error ? cause.message : String(cause));
      } finally {
        decisionLockRef.current = false;
        if (!unmountedRef.current) setBusy(false);
      }
    },
    [client, handleQueuedResult, hint, props],
  );

  // Issue #57 M5: the two continue paths of a `challenge` checkpoint.
  const confirmTrust = useCallback(async () => {
    if (decisionLockRef.current) return;
    decisionLockRef.current = true;
    const sessionId = props.sessionId;
    setBusy(true);
    setError(null);
    try {
      const call = client.trustNow;
      if (call === undefined) throw new Error('当前环境不支持保存设备信任态');
      const result = await call(sessionId, {
        saveTrust: true,
        ...(props.checkpointId === undefined ? {} : { checkpointId: props.checkpointId }),
      });
      if (unmountedRef.current || propsSessionIdRef.current !== sessionId) return;
      if (handleQueuedResult(result, sessionId)) return;
      props.onClose();
    } catch (cause) {
      if (unmountedRef.current || propsSessionIdRef.current !== sessionId) return;
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      decisionLockRef.current = false;
      if (!unmountedRef.current) setBusy(false);
    }
  }, [client, handleQueuedResult, props]);

  const continueOnce = useCallback(async () => {
    if (decisionLockRef.current) return;
    decisionLockRef.current = true;
    const sessionId = props.sessionId;
    setBusy(true);
    setError(null);
    try {
      const call = client.challengeOnce;
      if (call === undefined) throw new Error('当前环境不支持仅本次继续');
      const result = await call(sessionId, {
        ...(props.checkpointId === undefined ? {} : { checkpointId: props.checkpointId }),
      });
      if (unmountedRef.current || propsSessionIdRef.current !== sessionId) return;
      if (handleQueuedResult(result, sessionId)) return;
      props.onClose();
    } catch (cause) {
      if (unmountedRef.current || propsSessionIdRef.current !== sessionId) return;
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      decisionLockRef.current = false;
      if (!unmountedRef.current) setBusy(false);
    }
  }, [client, handleQueuedResult, props]);

  const abandonChallenge = useCallback(async () => {
    if (decisionLockRef.current) return;
    decisionLockRef.current = true;
    const sessionId = props.sessionId;
    setBusy(true);
    setError(null);
    try {
      const call = client.challengeStop;
      await call?.(sessionId, {
        ...(props.checkpointId === undefined ? {} : { checkpointId: props.checkpointId }),
      });
      if (unmountedRef.current || propsSessionIdRef.current !== sessionId) return;
      props.onClose();
    } catch (cause) {
      if (unmountedRef.current || propsSessionIdRef.current !== sessionId) return;
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      decisionLockRef.current = false;
      if (!unmountedRef.current) setBusy(false);
    }
  }, [client, props]);

  const effectiveWindowState =
    windowOverride === undefined ? matchedWindowState : windowOverride;
  // P1-10: a user-closed window is recoverable and must win over the terminal `ended` page
  // produced by the embed socket closing; `stepEnded` remains the terminal authority.
  const windowUserClosed = desktopEnabled && isRecoverableUserClosedWindow(effectiveWindowState);
  const finished = props.stepEnded === true || (ended && !windowUserClosed);
  const pill = finished
    ? { text: '已结束', cls: 'bg-surface-sunken text-text-secondary', dot: 'bg-text-muted' }
    : liveWatchPhasePill(phase);
  const interactive = phase === 'interactive' && !finished;
  const challenge = isChallengeCheckpoint(props.checkpointKind) && !finished;
  const activeQueue =
    handbackQueue !== null && handbackQueue.sessionId === props.sessionId
      ? handbackQueue
      : null;
  const dualInputQueued = activeQueue === null ? propsQueued || liveWindowQueued : false;
  const dualQueuePosition =
    activeQueue?.queuePosition ?? propsQueuePosition ?? liveWindowQueuePosition;
  const dualState = resolveBrowserDualModeState({
    windowState: desktopEnabled ? effectiveWindowState : null,
    queued: desktopEnabled ? dualInputQueued : false,
    queuePosition: dualQueuePosition,
    continueEmbedded,
  });
  const detachedWindow = desktopEnabled && dualState === 'detached';
  const handleHandBackToAi = useCallback(() => {
    if (decisionLockRef.current || activeQueue !== null) return;
    void runWindowAction('hide', { silent: true });
    if (challenge) {
      // P1-04 (R2): the generic hand-back in a challenge must NOT persist device trust.
      // Use challenge_solved_once via the same branch as 「仅本次继续」; the explicit
      // 「记住信任态继续运行」 button remains the only trust-now path.
      void continueOnce();
      return;
    }
    if (interactive) void decide('continue');
  }, [
    activeQueue,
    challenge,
    continueOnce,
    decide,
    interactive,
    runWindowAction,
  ]);
  const handleContinueEmbedded = useCallback(() => {
    setContinueEmbedded(true);
    setEnded(false);
    setConnection('connecting');
    setWindowActionError(null);
  }, []);
  const cancelHandbackQueue = useCallback(() => {
    const queue = handbackQueueRef.current;
    if (queue === null) return;
    handbackQueueRef.current = null;
    setHandbackQueue(null);
    onHandbackSettledRef.current?.(queue.sessionId);
    props.onClose();
  }, [props.onClose]);
  const queueRefreshKey =
    activeQueue === null
      ? ''
      : [
          propsQueued ? '1' : '0',
          propsQueuePosition === null ? '' : String(propsQueuePosition),
          matchedWindowState?.state ?? '',
          String(matchedWindowState?.available ?? ''),
          String(matchedWindowState?.visible ?? ''),
          liveWindowQueued ? '1' : '0',
          liveWindowQueuePosition === null ? '' : String(liveWindowQueuePosition),
        ].join(':');
  useQueuedHandback({
    queue: activeQueue,
    sessionId: props.sessionId,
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
        const next = { ...current, queuePosition };
        handbackQueueRef.current = next;
        return next;
      });
    },
    onSettled(queue) {
      const current = handbackQueueRef.current;
      if (current === null || current.sessionId !== queue.sessionId) return;
      handbackQueueRef.current = null;
      setHandbackQueue(null);
      onHandbackSettledRef.current?.(queue.sessionId);
      props.onClose();
    },
  });
  const logEntries = filterNoiseLog(props.log ?? []);
  // Cap2 × Cap4: a deterministic browser_login checkpoint is a detected auth wall; failing
  // that, repeated consecutive failures mean the agent is likely stuck behind an overlay.
  const takeover = takeoverBar(props.log ?? [], {
    authWall: props.checkpointKind === 'browser_login',
  });
  const showTakeoverBar = takeover.show && !interactive && !finished && !challenge;
  const logVisible = expanded || showLog;
  // 实时执行日志 follows its newest action line while it is on screen, and handing the
  // scrollbar to the operator is permanent until they come back to the bottom. A new live
  // session re-arms it (the overlay is remounted per session, and the key changes too).
  const logFollow = useAutoFollowScroll({ resetKey: props.sessionId, enabled: logVisible });
  // The collapsed panel owns the bottom-right corner (MiniMap is hidden there by styles.css);
  // expanding to full screen releases that claim so closing restores the minimap.
  useEffect(() => {
    if (typeof document === 'undefined') return;
    const body = document.body;
    if (expanded) {
      body.removeAttribute('data-live-watch-open');
      return;
    }
    body.setAttribute('data-live-watch-open', 'true');
    return () => {
      body.removeAttribute('data-live-watch-open');
    };
  }, [expanded]);

  // Report the collapsed panel's real height (including the log panel toggle) to the parent.
  // ResizeObserver covers content/font/layout changes in the browser; re-running on `showLog`
  // also gives happy-dom tests a deterministic measurement point.
  useEffect(() => {
    if (expanded) {
      collapsedMetricsRef.current?.({ collapsed: false, left: 0, width: 0, height: 0 });
      return;
    }
    const report = (): void => {
      const element = shellRef.current;
      const rect = element === null ? null : element.getBoundingClientRect();
      const measuredHeight = rect === null ? 0 : rect.height;
      const measuredWidth =
        rect !== null && Number.isFinite(rect.width) && rect.width > 0
          ? rect.width
          : LIVE_WATCH_COLLAPSED_WIDTH_PX;
      const measuredLeft =
        rect !== null && Number.isFinite(rect.left) && rect.width > 0
          ? rect.left
          : typeof window === 'undefined'
            ? 0
            : window.innerWidth - LIVE_WATCH_INSET_PX - LIVE_WATCH_COLLAPSED_WIDTH_PX;
      const height = measuredHeight > 0 ? measuredHeight : LIVE_WATCH_COLLAPSED_HEIGHT_PX;
      collapsedMetricsRef.current?.({
        collapsed: true,
        left: measuredLeft,
        width: measuredWidth,
        height,
      });
    };
    report();
    const element = shellRef.current;
    let observer: ResizeObserver | null = null;
    if (element !== null && typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(() => report());
      observer.observe(element);
    }
    // The collapsed panel is fixed-right, so a horizontal window resize leaves its own box
    // size unchanged and ResizeObserver never fires; subscribe to window resize for `left`.
    if (typeof window !== 'undefined') {
      window.addEventListener('resize', report);
    }
    return () => {
      observer?.disconnect();
      if (typeof window !== 'undefined') {
        window.removeEventListener('resize', report);
      }
    };
  }, [expanded, showLog, props.log?.length]);
  const shell = expanded
    ? 'fixed inset-0 z-[78] flex items-center justify-center bg-scrim/35 p-space-lg backdrop-blur-[2px]'
    : 'fixed z-[70] max-w-[calc(100vw-2rem)]';
  const collapsedMaxHeight = `calc(100vh - ${String(LIVE_WATCH_MAX_VIEWPORT_INSET_PX)}px)`;
  const collapsedShellStyle = expanded
    ? undefined
    : {
        right: LIVE_WATCH_INSET_PX,
        bottom: LIVE_WATCH_INSET_PX,
        width: LIVE_WATCH_COLLAPSED_WIDTH_PX,
        maxHeight: collapsedMaxHeight,
      };
  const panel = expanded
    ? 'flex h-[calc(100vh-2rem)] max-h-[880px] w-full max-w-[1100px] flex-col overflow-hidden rounded-2xl border border-border bg-surface modal-shadow'
    : 'flex max-h-[calc(100vh-280px)] flex-col overflow-hidden rounded-2xl border border-border bg-surface modal-shadow';
  const combinedBusy = busy || windowActionBusy || activeQueue !== null;

  return (
    <div
      ref={shellRef}
      className={`${shell} sl-app-no-drag`}
      style={collapsedShellStyle}
      data-live-watch="true"
      data-live-watch-phase={phase}
      data-live-watch-ended={finished ? 'true' : undefined}
      data-live-watch-expanded={expanded ? 'true' : 'false'}
    >
      <div className={panel} role="dialog" aria-label={`实时观看：${props.stepLabel}`}>
        {/* Top bar: step name · state capsule · current URL (truncated) · live action · actions */}
        <header className="flex shrink-0 items-center gap-2 border-b border-border bg-surface-sunken/70 px-3 py-2">
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <div className="flex min-w-0 flex-col">
              <div className="flex min-w-0 items-center gap-1.5">
                <h2
                  className="min-w-0 max-w-[180px] truncate font-title-sm text-title-sm text-text-primary"
                  title={props.stepLabel}
                >
                  {props.stepLabel}
                </h2>
                <span
                  className={`inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 font-label-sm text-label-sm ${pill.cls}`}
                  data-live-watch-state={finished ? 'ended' : phase}
                >
                  <span className={`h-1.5 w-1.5 rounded-full ${pill.dot}`} />
                  {pill.text}
                </span>
                {challenge ? (
                  <span
                    data-live-watch-challenge-badge="true"
                    className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-warning/40 bg-warning-soft px-2 py-0.5 font-label-sm text-label-sm text-warning-ink"
                  >
                    {CHALLENGE_TAKEOVER.badge}
                  </span>
                ) : null}
              </div>
              <div className="mt-1 flex min-w-0 items-center gap-1.5">
                <Icon name="verified_user" size={12} className="shrink-0 text-text-muted" />
                <span
                  className="min-w-0 flex-1 truncate font-mono-sm text-mono-sm text-text-secondary select-all"
                  title={props.currentUrl ?? ''}
                  data-live-watch-url="true"
                >
                  {displayUrl(props.currentUrl) === '' ? '当前页面地址加载中…' : displayUrl(props.currentUrl)}
                </span>
              </div>
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            {props.actionSummary === undefined || !expanded ? null : (
              <span
                className="inline-flex max-w-[160px] shrink-0 items-center truncate rounded-lg bg-accent-soft/50 px-2 py-1 font-label-sm text-label-sm text-accent-ink"
                title={props.actionSummary}
                data-live-watch-action="true"
              >
                {props.actionSummary}
              </span>
            )}
            <button
              type="button"
              aria-label="实时日志"
              aria-pressed={expanded || showLog}
              data-live-watch-log-toggle="true"
              onClick={() => setShowLog((value) => !value)}
              className="flex h-7 w-7 items-center justify-center rounded-lg text-text-secondary transition-colors hover:bg-surface-sunken hover:text-text-primary"
            >
              <Icon name="fact_check" size={16} />
            </button>
            <button
              type="button"
              aria-label={expanded ? '退出全屏' : '放大全屏'}
              onClick={() => setExpanded((value) => !value)}
              className="flex h-7 w-7 items-center justify-center rounded-lg text-text-secondary transition-colors hover:bg-surface-sunken hover:text-text-primary"
            >
              <Icon name="fit_screen" size={16} />
            </button>
            <button
              type="button"
              aria-label="关闭观看窗口"
              onClick={props.onClose}
              className="flex h-7 w-7 items-center justify-center rounded-lg text-text-secondary transition-colors hover:bg-surface-sunken hover:text-text-primary"
            >
              <Icon name="close" size={16} />
            </button>
          </div>
        </header>

        {activeQueue === null ? null : (
          <div
            role="status"
            data-live-watch-handback-queue="true"
            className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border bg-accent-soft px-3 py-2 text-accent-ink"
          >
            <span className="flex min-w-0 items-center gap-2 font-body-sm text-body-sm">
              <Icon name="progress_activity" size={15} className="shrink-0 animate-spin" />
              <span className="min-w-0">
                已保存登录态，正在等待浏览器空闲槽位继续运行…
              </span>
            </span>
            <span className="flex shrink-0 items-center gap-1.5">
              <span
                data-live-watch-handback-queue-position="true"
                className="inline-flex h-6 items-center rounded-lg border border-border bg-surface px-2.5 font-label-sm text-label-sm text-accent-ink"
              >
                当前排队第 {activeQueue.queuePosition} 位
              </span>
              <button
                type="button"
                data-live-watch-handback-cancel="true"
                onClick={cancelHandbackQueue}
                className="h-6 rounded-lg border border-border bg-surface px-2.5 font-label-sm text-label-sm text-text-primary hover:bg-surface-sunken"
              >
                关闭提示，排队继续
              </button>
            </span>
          </div>
        )}

        {desktopEnabled && !finished ? (
          <BrowserDualModeBar
            windowState={effectiveWindowState}
            queued={dualInputQueued}
            queuePosition={dualQueuePosition}
            continueEmbedded={continueEmbedded}
            desktopEnabled={desktopEnabled}
            humanCheckpoint={humanCheckpoint}
            busy={combinedBusy}
            error={windowActionError}
            onPopOutWindow={() => void runWindowAction('show', { focus: interactiveCheckpoint })}
            onFocusWindow={() => void runWindowAction('show', { focus: interactiveCheckpoint })}
            onReopenWindow={() => void runWindowAction('reopen')}
            onContinueEmbedded={handleContinueEmbedded}
            onHandBackToAi={handleHandBackToAi}
          />
        ) : null}

        {/* Body: the live frame plus the log; the takeover bar sits above both (Cap2 × Cap4). */}
        <div className="flex min-h-0 flex-1 flex-col bg-surface-sunken/40 p-2">
          {challenge ? (
            <div
              role="status"
              data-live-watch-challenge-bar="true"
              className={`mb-1.5 flex shrink-0 flex-col gap-2 rounded-lg border border-warning/40 bg-warning-soft px-3 py-2 ${
                // M6: the Live Watch window is ~460px wide even on a 1280/1440 desktop, so a
                // viewport-based `md:flex-row` squeezed the Chinese guidance into a narrow
                // 4-line column. Stay stacked unless the user expands to the true full width.
                expanded ? 'md:flex-row md:items-center md:justify-between' : ''
              }`}
            >
              <span className="flex min-w-0 items-center gap-2 font-body-md text-body-md text-warning-ink">
                <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-warning/40 bg-warning-soft">
                  <Icon name="warning" size={18} className="shrink-0" />
                </span>
                <span className="min-w-0 break-words" data-live-watch-challenge-guidance="true">
                  {expanded ? CHALLENGE_GUIDANCE.inline : CHALLENGE_GUIDANCE.stacked}
                </span>
              </span>
              <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  disabled={combinedBusy}
                  data-live-watch-challenge-trust="true"
                  onClick={() => void confirmTrust()}
                  className="flex h-8 items-center gap-1 rounded-lg bg-accent-solid px-3 font-label-md text-label-md text-white shadow-sm transition-colors hover:bg-accent-solid-hover disabled:opacity-40"
                >
                  {CHALLENGE_TAKEOVER.primaryAction}
                </button>
                <button
                  type="button"
                  disabled={combinedBusy}
                  data-live-watch-challenge-once="true"
                  onClick={() => void continueOnce()}
                  className="flex h-8 items-center rounded-lg border border-border bg-surface px-3 font-label-md text-label-md text-text-primary transition-colors hover:bg-surface-sunken disabled:opacity-40"
                >
                  {CHALLENGE_TAKEOVER.secondaryAction}
                </button>
              </div>
            </div>
          ) : showTakeoverBar ? (
            <div
              role="status"
              data-live-watch-takeover-bar="true"
              className="mb-1.5 flex shrink-0 items-center justify-between gap-2 rounded-lg border border-warning/50 bg-warning-soft px-2.5 py-1.5"
            >
              <span className="flex min-w-0 items-center gap-1.5 font-body-sm text-body-sm text-warning-ink">
                <Icon name="warning" size={14} className="shrink-0" />
                <span className="min-w-0 break-words">{takeover.text}</span>
              </span>
              <button
                type="button"
                disabled={combinedBusy}
                data-live-watch-takeover-bar-action="true"
                onClick={openLoginOrTakeover}
                className="flex h-7 shrink-0 items-center gap-1 rounded-lg bg-warning-solid px-2.5 font-label-sm text-label-sm text-white hover:brightness-95 disabled:opacity-40"
              >
                <Icon name="smart_toy" size={14} />
                {takeover.actionText}
              </button>
            </div>
          ) : null}
          {interactive && !challenge ? (
            <p
              className="mb-1.5 shrink-0 break-words rounded-lg border border-success/40 bg-success-soft/50 px-2.5 py-1.5 font-body-sm text-body-sm leading-snug text-success-ink"
              data-live-watch-guidance="true"
            >
              你现在可以直接点击、滚动或输入操作此网页，完成后点击下方按钮交回 AI 继续。
            </p>
          ) : null}
          <div
            className={
              expanded
                ? 'flex min-h-0 flex-1 flex-col gap-2 md:flex-row'
                : 'flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto'
            }
          >
            <div
              className={`relative min-h-0 overflow-hidden rounded-xl border border-border bg-live-view-bg ${
                expanded ? 'flex-1' : 'mx-auto w-full aspect-[16/10]'
              }`}
            >
              {finished ? (
                <div
                  data-live-watch-ended-panel="true"
                  className="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-live-view-bg/90 px-6 text-center"
                >
                  <Icon name="check_circle" size={28} className="text-white/70" />
                  <p className="break-words font-body-md text-body-md leading-snug text-white/90">
                    步骤已结束，实时画面已关闭
                  </p>
                  <button
                    type="button"
                    onClick={props.onClose}
                    data-live-watch-ended-close="true"
                    className="h-8 rounded-lg border border-white/30 bg-transparent px-3 font-label-md text-label-md text-white/90 hover:bg-white/10"
                  >
                    关闭
                  </button>
                </div>
              ) : embedUrl === null ? (
                <div className="absolute inset-0 flex items-center justify-center px-4 text-center font-body-sm text-body-sm text-white/80">
                  <span className="min-w-0 break-words">{error ?? '正在连接实时画面…'}</span>
                </div>
              ) : (
                <>
                  {connection === 'disconnected' ? (
                    <div
                      className="absolute inset-0 z-10 flex flex-col items-center justify-center gap-3 bg-live-view-bg/90 px-6 text-center"
                      data-live-watch-disconnected="true"
                    >
                      <p className="break-words font-body-md text-body-md text-white/80">
                        实时画面连接已断开（一次性票据已失效）。
                      </p>
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          onClick={reconnect}
                          data-live-watch-reconnect="true"
                          className="h-8 rounded-lg bg-accent-solid px-4 font-label-md text-label-md text-white hover:bg-accent-solid-hover"
                        >
                          重新连接
                        </button>
                        {challenge ? (
                          <button
                            type="button"
                            disabled={combinedBusy}
                            onClick={() => void abandonChallenge()}
                            data-live-watch-reconnect-abandon="true"
                            className="h-8 rounded-lg border border-white/30 bg-transparent px-3 font-label-md text-label-md text-white/90 hover:bg-white/10 disabled:opacity-40"
                          >
                            放弃等待
                          </button>
                        ) : null}
                      </div>
                    </div>
                  ) : null}
                  <iframe
                    key={embedUrl}
                    ref={iframeRef}
                    onLoad={() => {
                      const pointer = highlightRef.current;
                      // Issue #26 P2-5: re-posting on (re)load must re-check the freshness window,
                      // so a stale pointer captured just before the iframe reloaded is not replayed.
                      if (
                        pointer !== undefined &&
                        Date.now() - pointer.ts < POINTER_HIGHLIGHT_FRESHNESS_MS
                      ) {
                        postHighlight(pointer);
                      }
                    }}
                    title={`实时观看：${props.stepLabel}`}
                    src={embedUrl}
                    className="h-full w-full border-0"
                    allow="clipboard-write"
                    data-live-watch-frame="true"
                  />
                </>
              )}
              {desktopEnabled && !finished ? (
                <BrowserDualModeOverlay
                  windowState={effectiveWindowState}
                  queued={dualInputQueued}
                  queuePosition={dualQueuePosition}
                  continueEmbedded={continueEmbedded}
                  desktopEnabled={desktopEnabled}
                  humanCheckpoint={humanCheckpoint}
                  busy={combinedBusy}
                  onPopOutWindow={() => void runWindowAction('show', { focus: interactiveCheckpoint })}
                  onHandBackToAi={handleHandBackToAi}
                  onFocusWindow={() => void runWindowAction('show', { focus: interactiveCheckpoint })}
                  onReopenWindow={() => void runWindowAction('reopen')}
                  onContinueEmbedded={handleContinueEmbedded}
                />
              ) : null}
            </div>
            {logVisible ? (
              <aside
                data-live-watch-log="true"
                className={
                  expanded
                    ? 'flex min-h-0 w-full shrink-0 flex-col overflow-hidden rounded-xl border border-border bg-surface md:w-[340px]'
                    : 'flex max-h-[200px] flex-col overflow-hidden rounded-xl border border-border bg-surface'
                }
              >
                <div className="flex shrink-0 items-center gap-1 border-b border-border bg-surface-sunken/60 px-2.5 py-1.5 font-label-sm text-label-sm text-text-secondary">
                  <Icon name="fact_check" size={13} className="shrink-0" />
                  实时执行日志
                  <span className="ml-auto text-text-muted">{logEntries.length} 条</span>
                </div>
                {logEntries.length === 0 ? (
                  <p className="px-3 py-3 font-body-sm text-body-sm text-text-muted">
                    暂无动作记录，稍候…
                  </p>
                ) : (
                  <div className="relative flex min-h-0 flex-1 flex-col">
                    {logFollow.showJumpToBottom ? (
                      <JumpToLatestStrip onClick={logFollow.jumpToBottom} onWheel={logFollow.wheelToScroll} />
                    ) : null}
                    <ul
                      ref={logFollow.containerRef}
                      className="min-h-0 flex-1 overflow-y-auto px-1.5 py-1.5"
                      data-live-watch-log-list="true"
                      data-follow-tail={String(logFollow.following)}
                    >
                      {logEntries.map((entry, index) => {
                        const failed = entry.status === 'fail';
                        const detail =
                          entry.detailZh === undefined
                            ? undefined
                            : failed
                              ? describeRunError(entry.detailZh)
                              : entry.detailZh;
                        return (
                          <li
                            key={`${String(entry.ts)}-${String(index)}`}
                            data-live-watch-log-entry={entry.status}
                            className="mb-1 rounded-lg px-2 py-1.5 last:mb-0 hover:bg-surface-sunken/40"
                          >
                            <div className="flex items-center gap-1.5">
                              <span className="shrink-0 rounded bg-surface-sunken px-1 py-0.5 font-label-sm text-label-sm text-text-secondary">
                                {entry.phase}
                              </span>
                              <span
                                className={`shrink-0 font-label-sm text-label-sm ${
                                  failed ? 'text-danger-ink' : 'text-success'
                                }`}
                              >
                                {failed ? '失败' : '成功'}
                              </span>
                            </div>
                            <p className="mt-0.5 break-words font-body-sm text-body-sm text-text-primary">
                              {entry.summaryZh}
                            </p>
                            {detail === undefined || detail === '' ? null : (
                              <p
                                className={`mt-0.5 break-words font-body-sm text-body-sm ${
                                  failed ? 'text-danger-ink' : 'text-text-secondary'
                                }`}
                                data-live-watch-log-detail="true"
                              >
                                {detail}
                              </p>
                            )}
                          </li>
                        );
                      })}
                    </ul>
                  </div>
                )}
              </aside>
            ) : null}
          </div>
        </div>

        {error !== null && embedUrl !== null && !finished ? (
          <p
            data-live-watch-error="true"
            className="mx-2 mb-1 break-words rounded-lg bg-danger-soft/50 px-2.5 py-1.5 font-body-sm text-body-sm text-danger-ink"
          >
            {error}
          </p>
        ) : null}

        {/* Footer: read-only → 暂停并接管; interactive → hint + 交回 / 停止 */}
        <footer className="flex shrink-0 items-center justify-between gap-2 border-t border-border bg-surface px-3 py-2">
          {finished ? (
            <>
              <span className="flex min-w-0 items-center gap-1 font-label-sm text-label-sm text-text-muted">
                <Icon name="check_circle" size={13} className="shrink-0" />
                <span className="min-w-0 break-words">步骤已结束</span>
              </span>
              <button
                type="button"
                onClick={props.onClose}
                data-live-watch-ended-footer-close="true"
                className="flex h-8 shrink-0 items-center gap-1 rounded-lg border border-border bg-surface px-3.5 font-label-md text-label-md text-text-secondary hover:bg-surface-sunken hover:text-text-primary"
              >
                关闭
              </button>
            </>
          ) : challenge ? (
            <>
              <span className="flex min-w-0 items-center gap-1 font-label-sm text-label-sm text-text-muted">
                <Icon name="verified_user" size={13} className="shrink-0" />
                <span className="truncate" title={CHALLENGE_TAKEOVER.privacyNote}>
                  {CHALLENGE_TAKEOVER.privacyNote}
                </span>
              </span>
              <button
                type="button"
                disabled={combinedBusy}
                data-live-watch-challenge-abandon="true"
                onClick={() => void abandonChallenge()}
                className="flex h-8 shrink-0 items-center gap-1 rounded-lg border border-border bg-surface px-3.5 font-label-md text-label-md text-text-secondary hover:bg-surface-sunken hover:text-text-primary disabled:opacity-40"
              >
                放弃等待
              </button>
            </>
          ) : interactive ? (
            <>
              <input
                value={hint}
                onChange={(event) => setHint(event.target.value)}
                placeholder="可选：给 AI 留一句提示，如「已点进作品列表，直接抓前 20 条」"
                aria-label="交回 AI 时附带的提示"
                className="h-8 min-w-0 flex-1 rounded-lg border border-border bg-surface px-2.5 font-body-sm text-body-sm text-text-primary focus:border-accent focus:outline-none"
                data-live-watch-hint-input="true"
              />
              <div className="flex shrink-0 items-center gap-1.5">
                <button
                  type="button"
                  disabled={combinedBusy}
                  onClick={() => void decide('stop')}
                  className="h-8 rounded-lg border border-border bg-surface px-3 font-label-md text-label-md text-text-secondary hover:bg-surface-sunken hover:text-text-primary disabled:opacity-40"
                >
                  停止运行
                </button>
                {detachedWindow ? null : (
                  <button
                    type="button"
                    disabled={combinedBusy}
                    onClick={() => void decide('continue')}
                    className="flex h-8 items-center gap-1 rounded-lg bg-accent-solid px-3.5 font-label-md text-label-md text-white hover:bg-accent-solid-hover disabled:opacity-40"
                  >
                    <Icon name="play_arrow" size={15} />
                    交回 AI 继续
                  </button>
                )}
              </div>
            </>
          ) : (
            <>
              <span className="flex min-w-0 items-center gap-1 font-label-sm text-label-sm text-text-muted">
                <Icon name="verified_user" size={13} className="shrink-0" />
                <span className="min-w-0 break-words">只读观看，不会干扰 AI 操作；关闭窗口不影响后台运行</span>
              </span>
              <button
                type="button"
                disabled={combinedBusy || phase === 'connecting'}
                onClick={openLoginOrTakeover}
                className="flex h-8 shrink-0 items-center gap-1 rounded-lg bg-accent-solid px-3.5 font-label-md text-label-md text-white hover:bg-accent-solid-hover disabled:opacity-40"
                data-live-watch-takeover="true"
              >
                <Icon name="smart_toy" size={15} />
                {phase === 'pausing' ? '正在暂停…' : '暂停并接管'}
              </button>
            </>
          )}
        </footer>
      </div>
    </div>
  );
}
