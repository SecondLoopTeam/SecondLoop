import {
  createContext,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';

/**
 * The single top-right vertical notification queue.
 *
 * Every canvas toast (skill evolution, linked apply, field sync) mounts here instead of
 * anchoring itself with its own `absolute right-4 top-4`, so multiple toasts stack instead of
 * covering each other. While the run-history dropdown owns the top-right area the queue is
 * hidden AND its auto-dismiss clocks are paused: hiding alone would let a toast expire
 * unseen behind the menu.
 */
const NotificationQueuePauseContext = createContext(false);

export function useNotificationQueuePaused(): boolean {
  return useContext(NotificationQueuePauseContext);
}

export interface NotificationQueueProps {
  /** True while an overlapping surface (run-history menu / edge warning) owns the corner. */
  paused?: boolean;
  children?: ReactNode;
}

export function NotificationQueue(props: NotificationQueueProps) {
  const paused = props.paused === true;
  return (
    <div
      data-notification-queue="true"
      data-notification-queue-paused={paused ? 'true' : 'false'}
      aria-hidden={paused ? 'true' : undefined}
      className={`pointer-events-none ml-auto flex w-full min-w-0 max-w-[min(320px,calc(100%-2rem))] flex-col items-end gap-2 ${
        paused ? 'hidden' : ''
      }`}
    >
      <NotificationQueuePauseContext.Provider value={paused}>
        {props.children}
      </NotificationQueuePauseContext.Provider>
    </div>
  );
}

export interface PausableDismissTimerOptions {
  durationMs: number;
  /** A change restarts the countdown from a full duration. */
  restartKey: string;
  /** False for persistent alerts that never auto-dismiss. */
  enabled: boolean;
  /** External overlap (e.g. the run-history menu) that should freeze the countdown. */
  paused?: boolean;
  onExpire(): void;
}

export interface PausableDismissTimer {
  onMouseEnter(): void;
  onMouseLeave(): void;
}

/**
 * Auto-dismiss with two independent pause sources: pointer hover and the queue pause
 * (run-history menu open). Both freeze the remaining time and resume from that remainder —
 * never resetting the clock and never dropping a toast that was hidden behind a menu.
 */
export function usePausableDismissTimer(
  options: PausableDismissTimerOptions,
): PausableDismissTimer {
  const { durationMs, restartKey, enabled } = options;
  const queuePaused = useNotificationQueuePaused();
  const [hovered, setHovered] = useState(false);
  const paused = queuePaused || hovered || options.paused === true;
  const pausedRef = useRef(paused);
  pausedRef.current = paused;
  const onExpireRef = useRef(options.onExpire);
  onExpireRef.current = options.onExpire;
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const remainingRef = useRef(durationMs);
  const startedAtRef = useRef(0);

  const clear = (): void => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  };

  const stopClock = (): void => {
    if (timerRef.current === null) return;
    remainingRef.current = Math.max(0, remainingRef.current - (Date.now() - startedAtRef.current));
    clear();
  };

  const startClock = (): void => {
    if (timerRef.current !== null) return;
    startedAtRef.current = Date.now();
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      onExpireRef.current();
    }, remainingRef.current);
  };

  useEffect(() => {
    clear();
    remainingRef.current = durationMs;
    if (!enabled) return clear;
    if (!pausedRef.current) startClock();
    return clear;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [restartKey, durationMs, enabled]);

  useEffect(() => {
    if (!enabled) {
      clear();
      return;
    }
    if (paused) stopClock();
    else startClock();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [paused, enabled]);

  return {
    onMouseEnter: () => setHovered(true),
    onMouseLeave: () => setHovered(false),
  };
}
