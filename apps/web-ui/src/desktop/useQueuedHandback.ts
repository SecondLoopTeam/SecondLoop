import { useEffect, useRef } from 'react';
import { getBrowserSessionWindow } from '../api.js';

export interface QueuedHandbackState {
  sessionId: string;
  queuePosition: number;
}

export interface UseQueuedHandbackOptions<T extends QueuedHandbackState> {
  queue: T | null;
  sessionId: string | null;
  /**
   * A changing string derived from matching SSE `browser_queue_*` / `browser_window_state`
   * events. Every change triggers an immediate re-check against the real window status.
   */
  refreshKey: string;
  onPosition(queue: T, queuePosition: number): void;
  onSettled(queue: T): void;
  pollIntervalMs?: number;
}

interface QueueWindowInfo {
  queued: boolean;
  queuePosition: number | null;
}

/**
 * P1-05 (R2): after a hand-back is accepted as queued, poll/verify the real
 * `GET /browser/sessions/:id/window` state by sessionId instead of depending on an ideal
 * `waiting: true -> false` SSE edge. This also handles parallel item queues (where this
 * session may never appear as the stream's single active waiting item) and ignores events
 * belonging to other sessions.
 */
export function queueInfoFromSessionWindow(response: unknown): QueueWindowInfo {
  let record: Record<string, unknown> | null = null;
  if (response !== null && typeof response === 'object' && !Array.isArray(response)) {
    const outer = response as Record<string, unknown>;
    const inner =
      outer['window'] !== null &&
      typeof outer['window'] === 'object' &&
      !Array.isArray(outer['window'])
        ? (outer['window'] as Record<string, unknown>)
        : outer;
    record = inner;
  }
  if (record === null) return { queued: false, queuePosition: null };
  const queued = record['queued'] === true;
  let queuePosition: number | null = null;
  if (
    typeof record['queuePosition'] === 'number' &&
    Number.isFinite(record['queuePosition']) &&
    record['queuePosition'] > 0
  ) {
    queuePosition = record['queuePosition'];
  } else if (
    typeof record['waitingAhead'] === 'number' &&
    Number.isFinite(record['waitingAhead']) &&
    record['waitingAhead'] >= 0
  ) {
    queuePosition = Math.floor(record['waitingAhead']) + 1;
  }
  return { queued, queuePosition };
}

export function useQueuedHandback<T extends QueuedHandbackState>(
  options: UseQueuedHandbackOptions<T>,
): void {
  const { queue, sessionId, refreshKey, pollIntervalMs = 1000 } = options;
  const queueRef = useRef(queue);
  queueRef.current = queue;
  const onPositionRef = useRef(options.onPosition);
  const onSettledRef = useRef(options.onSettled);
  onPositionRef.current = options.onPosition;
  onSettledRef.current = options.onSettled;
  const triggerRef = useRef<() => void>(() => undefined);
  const handledRefreshKeyRef = useRef<string>('');

  useEffect(() => {
    const queueSessionId = queue?.sessionId ?? null;
    if (
      queueSessionId === null ||
      sessionId === null ||
      queueSessionId !== sessionId ||
      typeof getBrowserSessionWindow !== 'function'
    ) {
      triggerRef.current = () => undefined;
      return undefined;
    }
    // The polling effect's own immediate check already covers the queue-creation render;
    // don't double-check when the refreshKey effect fires in that same commit.
    handledRefreshKeyRef.current = refreshKey;
    let cancelled = false;
    let settled = false;
    let inFlight = false;
    let pending = false;

    const check = async (): Promise<void> => {
      if (cancelled || settled) return;
      if (inFlight) {
        pending = true;
        return;
      }
      const current = queueRef.current;
      if (current === null || current.sessionId !== queueSessionId) return;
      inFlight = true;
      try {
        const response = await getBrowserSessionWindow(queueSessionId);
        if (cancelled || settled) return;
        const latest = queueRef.current;
        if (latest === null || latest.sessionId !== queueSessionId) return;
        const info = queueInfoFromSessionWindow(response);
        if (!info.queued) {
          settled = true;
          onSettledRef.current(latest);
          return;
        }
        if (info.queuePosition !== null && info.queuePosition !== latest.queuePosition) {
          onPositionRef.current(latest, info.queuePosition);
        }
      } catch {
        // Keep the current banner/position; the interval or a fresh SSE event retries.
      } finally {
        inFlight = false;
        if (pending && !cancelled && !settled) {
          pending = false;
          void check();
        }
      }
    };

    const trigger = (): void => {
      void check();
    };
    triggerRef.current = trigger;
    void check();
    const interval = setInterval(trigger, pollIntervalMs);
    return () => {
      cancelled = true;
      clearInterval(interval);
      if (triggerRef.current === trigger) triggerRef.current = () => undefined;
    };
  }, [pollIntervalMs, queue?.sessionId, sessionId]);

  useEffect(() => {
    if (refreshKey === '' || queue === null) return;
    if (handledRefreshKeyRef.current === refreshKey) return;
    handledRefreshKeyRef.current = refreshKey;
    triggerRef.current();
    // refreshKey is the matching SSE event signature; queue changes are covered by its effect.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [refreshKey, queue]);
}
