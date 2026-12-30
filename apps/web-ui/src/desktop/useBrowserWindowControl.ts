import { useCallback, useEffect, useRef, useState } from 'react';
import type { ProjectedBrowserWindowState } from '@secondloop/ui-canvas';
import {
  describeBrowserWindowActionError,
  getBrowserSessionWindow,
  postBrowserSessionWindow,
  type BrowserSessionWindowAction,
  type BrowserSessionWindowResponse,
  type BrowserSessionWindowState,
} from '../api.js';
import { isDesktopRuntime } from './bridge.js';
import { projectBrowserWindowState } from './browser-window-state.js';

export type WindowControlState = ProjectedBrowserWindowState & {
  queued?: boolean;
  queuePosition?: number;
};

export interface UseBrowserWindowControlOptions {
  sessionId: string | null;
  /** Live SSE window state from the run stream; takes precedence over an older GET snapshot. */
  liveWindowState?: ProjectedBrowserWindowState | null;
  /** Poll GET /window while open on pages without run SSE (settings login modal). */
  pollIntervalMs?: number | null;
  /** Called after a successful reopen only when the response is still the current request. */
  onReopenResponse?(response: BrowserSessionWindowResponse, sessionId: string): void;
}

export interface BrowserWindowControlResult {
  windowState: WindowControlState | null;
  actionBusy: boolean;
  actionError: string | null;
  continueEmbedded: boolean;
  setContinueEmbedded(next: boolean): void;
  runWindowAction(
    action: BrowserSessionWindowAction,
    options?: { focus?: boolean; silent?: boolean },
  ): Promise<BrowserSessionWindowResponse | null>;
}

type Setter = (next: boolean) => void;

/**
 * Shared desktop-only window state control for the login drawer and settings account tab.
 *
 * P1-10: a live SSE `browser_window_state` overrides the initial GET snapshot. P1-13: every
 * request is tied to the current session id + monotonic lifecycle/request generations, and the
 * latest request owns `busy` so a late reopen/detect response can never overwrite a newer one
 * or start work after close/unmount. Plain web never calls the window endpoints.
 */
export function useBrowserWindowControl(
  options: UseBrowserWindowControlOptions,
): BrowserWindowControlResult {
  const { sessionId, liveWindowState = null, pollIntervalMs = null } = options;
  const [pollWindow, setPollWindow] = useState<BrowserSessionWindowState | null>(null);
  const [actionWindow, setActionWindow] = useState<BrowserSessionWindowState | null | undefined>(
    undefined,
  );
  const [actionBusy, setActionBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [continueEmbedded, setContinueEmbeddedState] = useState(false);

  const sessionIdRef = useRef(sessionId);
  sessionIdRef.current = sessionId;
  const lifecycleRef = useRef(0);
  const requestSeqRef = useRef(0);
  const pollAbortRef = useRef<AbortController | null>(null);
  const actionAbortRef = useRef<AbortController | null>(null);
  const actionBusyRef = useRef(false);
  const onReopenRef = useRef(options.onReopenResponse);
  onReopenRef.current = options.onReopenResponse;

  const liveSignature =
    liveWindowState === null
      ? ''
      : [
          liveWindowState.sessionId,
          liveWindowState.state,
          String(liveWindowState.available),
          String(liveWindowState.visible),
          liveWindowState.reason ?? '',
          String(liveWindowState.frameStalled === true),
          String(liveWindowState.stalledSinceMs ?? ''),
        ].join(':');
  const liveSignatureRef = useRef(liveSignature);
  const liveVersionRef = useRef(0);
  if (liveSignatureRef.current !== liveSignature) {
    liveSignatureRef.current = liveSignature;
    liveVersionRef.current += 1;
  }

  useEffect(() => {
    if (liveSignature !== '') setActionWindow(undefined);
  }, [liveSignature]);

  useEffect(() => {
    const lifecycle = lifecycleRef.current + 1;
    lifecycleRef.current = lifecycle;
    requestSeqRef.current += 1;
    pollAbortRef.current?.abort();
    pollAbortRef.current = null;
    actionAbortRef.current?.abort();
    actionAbortRef.current = null;
    actionBusyRef.current = false;
    setPollWindow(null);
    setActionWindow(undefined);
    setActionBusy(false);
    setActionError(null);
    setContinueEmbeddedState(false);
    if (sessionId === null) return;
    if (!isDesktopRuntime()) return;
    if (typeof getBrowserSessionWindow !== 'function') return;

    let cancelled = false;
    const pollOnce = (): void => {
      if (cancelled || lifecycle !== lifecycleRef.current) return;
      if (actionBusyRef.current) return;
      const requestSeq = requestSeqRef.current + 1;
      requestSeqRef.current = requestSeq;
      pollAbortRef.current?.abort();
      const controller = new AbortController();
      pollAbortRef.current = controller;
      void getBrowserSessionWindow(sessionId, controller.signal)
        .then((response) => {
          if (
            cancelled ||
            lifecycle !== lifecycleRef.current ||
            requestSeq !== requestSeqRef.current ||
            sessionIdRef.current !== sessionId
          ) {
            return;
          }
          setPollWindow(response.window);
          // A newer GET (polled after the action finished) supersedes the one-shot action
          // response, so later OS close/reopen changes are reflected in settings polling.
          setActionWindow(undefined);
        })
        .catch(() => undefined);
    };

    pollOnce();
    let interval: ReturnType<typeof setInterval> | null = null;
    if (typeof pollIntervalMs === 'number' && pollIntervalMs > 0) {
      interval = setInterval(pollOnce, pollIntervalMs);
    }
    return () => {
      cancelled = true;
      if (interval !== null) clearInterval(interval);
      pollAbortRef.current?.abort();
      pollAbortRef.current = null;
      actionAbortRef.current?.abort();
      actionAbortRef.current = null;
      actionBusyRef.current = false;
      lifecycleRef.current += 1;
    };
  }, [sessionId, pollIntervalMs]);

  const runWindowAction = useCallback(
    async (
      action: BrowserSessionWindowAction,
      actionOptions: { focus?: boolean; silent?: boolean } = {},
    ): Promise<BrowserSessionWindowResponse | null> => {
      const currentSessionId = sessionIdRef.current;
      if (currentSessionId === null) return null;
      if (!isDesktopRuntime() || typeof postBrowserSessionWindow !== 'function') {
        if (actionOptions.silent !== true) {
          setActionError('当前环境暂不支持独立浏览器窗口操作。');
        }
        return null;
      }
      if (actionBusyRef.current) return null;
      const lifecycle = lifecycleRef.current;
      const liveVersionAtStart = liveVersionRef.current;
      const requestSeq = requestSeqRef.current + 1;
      requestSeqRef.current = requestSeq;
      actionBusyRef.current = true;
      if (actionOptions.silent !== true) {
        setActionBusy(true);
        setActionError(null);
      }
      pollAbortRef.current?.abort();
      pollAbortRef.current = null;
      actionAbortRef.current?.abort();
      const controller = new AbortController();
      actionAbortRef.current = controller;
      try {
        const request =
          actionOptions.focus === undefined
            ? { action }
            : { action, focus: actionOptions.focus };
        const response = await postBrowserSessionWindow(
          currentSessionId,
          request,
          controller.signal,
        );
        if (
          lifecycle !== lifecycleRef.current ||
          requestSeq !== requestSeqRef.current ||
          sessionIdRef.current !== currentSessionId ||
          controller.signal.aborted
        ) {
          return null;
        }
        if (response?.window !== undefined) {
          // P1-10/P1-13: a newer live SSE window event wins over a late action response.
          if (liveVersionRef.current === liveVersionAtStart) {
            setActionWindow(response.window);
          }
          setContinueEmbeddedState(false);
        }
        if (action === 'reopen') {
          onReopenRef.current?.(response, currentSessionId);
        }
        return response;
      } catch (cause) {
        if (
          controller.signal.aborted ||
          lifecycle !== lifecycleRef.current ||
          requestSeq !== requestSeqRef.current
        ) {
          return null;
        }
        if (actionOptions.silent !== true) {
          setActionError(describeBrowserWindowActionError(cause));
        }
        return null;
      } finally {
        if (actionAbortRef.current === controller) actionAbortRef.current = null;
        if (lifecycle === lifecycleRef.current) {
          actionBusyRef.current = false;
          if (actionOptions.silent !== true) setActionBusy(false);
        }
      }
    },
    [],
  );

  const setContinueEmbedded: Setter = useCallback((next) => {
    setContinueEmbeddedState(next);
  }, []);

  const actionProjected =
    actionWindow === undefined || actionWindow === null || sessionId === null
      ? null
      : projectBrowserWindowState(sessionId, actionWindow);
  const pollProjected =
    pollWindow === null || sessionId === null
      ? null
      : projectBrowserWindowState(sessionId, pollWindow);
  const projected = actionProjected ?? liveWindowState ?? pollProjected ?? null;
  const queueSource =
    actionWindow !== undefined
      ? actionWindow
      : liveWindowState !== null
        ? null
        : pollWindow;
  const liveQueue = liveWindowState as WindowControlState | null | undefined;
  const queued = queueSource?.queued === true || liveQueue?.queued === true;
  const queuePosition = queueSource?.queuePosition ?? liveQueue?.queuePosition ?? null;
  const windowState: WindowControlState | null =
    projected === null
      ? null
      : {
          ...projected,
          ...(queued ? { queued: true } : {}),
          ...(queuePosition !== null ? { queuePosition } : {}),
        };

  return {
    windowState,
    actionBusy,
    actionError,
    continueEmbedded,
    setContinueEmbedded,
    runWindowAction,
  };
}
