import { useEffect, useRef, useState } from 'react';
import type { CanvasStreamEvent } from '@secondloop/core';

/**
 * SSE subscription with resume.
 *
 * `EventSource` retries by itself, but it retries the *original* URL — which replays
 * from `seq 0` and duplicates everything already on screen. So the error path closes
 * the stream and reconnects by hand with `afterSeq` set to the highest seq applied,
 * and every frame is deduplicated by seq because a reconnect can legitimately
 * re-deliver the boundary event.
 */

export interface RunStreamState {
  events: CanvasStreamEvent[];
  connected: boolean;
  /** Set while the stream is down or a frame could not be read; never a silent fallback. */
  error: string | null;
  lastSeq: number;
}

export interface RunStreamOptions {
  /** Operator token; required because EventSource cannot send an Authorization header. */
  token?: string;
  /** Prefix for the endpoint; relative so the app works behind any host. */
  basePath?: string;
  /** Delay before a manual reconnect. */
  reconnectDelayMs?: number;
  /** Frames retained in memory. The card only ever shows the tail. */
  maxEvents?: number;
}

const DEFAULT_BASE_PATH = '/api';
const DEFAULT_RECONNECT_DELAY_MS = 1500;
const DEFAULT_MAX_EVENTS = 5000;

function isCanvasStreamEvent(value: unknown): value is CanvasStreamEvent {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate['runId'] === 'string' &&
    typeof candidate['nodeId'] === 'string' &&
    typeof candidate['seq'] === 'number' &&
    typeof candidate['attempt'] === 'number' &&
    typeof candidate['kind'] === 'string' &&
    typeof candidate['payload'] === 'object' &&
    candidate['payload'] !== null
  );
}

export function useRunStream(
  runId: string | null,
  options: RunStreamOptions = {},
): RunStreamState {
  const basePath = options.basePath ?? DEFAULT_BASE_PATH;
  const reconnectDelayMs = options.reconnectDelayMs ?? DEFAULT_RECONNECT_DELAY_MS;
  const maxEvents = options.maxEvents ?? DEFAULT_MAX_EVENTS;

  const [events, setEvents] = useState<CanvasStreamEvent[]>([]);
  const [connected, setConnected] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [lastSeq, setLastSeq] = useState(0);

  const lastSeqRef = useRef(0);

  useEffect(() => {
    if (runId === null) {
      lastSeqRef.current = 0;
      setEvents([]);
      setLastSeq(0);
      setConnected(false);
      return;
    }

    // A new run starts a new sequence space; keeping the old buffer would mix runs.
    lastSeqRef.current = 0;
    setEvents([]);
    setLastSeq(0);

    let disposed = false;
    let source: EventSource | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const connect = (): void => {
      if (disposed) return;
      // A scheduled retry must not outlive the attempt that scheduled it: two live
      // EventSources would mean two connections and duplicate frames.
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      // `EventSource` cannot set headers, so the operator token rides in the query
      // string. Without it the server answers 401 and every reconnect fails, which the
      // header shows as an endless "reconnecting" badge.
      const token = options.token ?? '';
      const url =
        `${basePath}/runs/${encodeURIComponent(runId)}/stream` +
        `?afterSeq=${String(lastSeqRef.current)}&token=${encodeURIComponent(token)}`;
      const stream = new EventSource(url);
      source = stream;

      stream.onopen = () => {
        if (disposed) return;
        setConnected(true);
        setError(null);
      };

      stream.onmessage = (message: MessageEvent<string>) => {
        if (disposed) return;
        let parsed: unknown;
        try {
          parsed = JSON.parse(message.data);
        } catch (parseError) {
          setError(
            `received an unreadable event frame: ${
              parseError instanceof Error ? parseError.message : String(parseError)
            }`,
          );
          return;
        }
        if (!isCanvasStreamEvent(parsed)) {
          setError('received an event frame that does not match CanvasStreamEvent');
          return;
        }
        if (parsed.seq <= lastSeqRef.current) return;

        // Bound to a const so the narrowed type survives into the state updater below.
        const event = parsed;
        lastSeqRef.current = event.seq;
        setLastSeq(event.seq);
        setEvents((current) => {
          const next = [...current, event];
          return next.length > maxEvents ? next.slice(next.length - maxEvents) : next;
        });
      };

      stream.onerror = () => {
        stream.close();
        if (source === stream) source = null;
        if (disposed) return;
        setConnected(false);
        setError('stream disconnected, reconnecting…');
        if (timer !== null) clearTimeout(timer);
        timer = setTimeout(connect, reconnectDelayMs);
      };
    };

    connect();

    return () => {
      disposed = true;
      if (timer !== null) clearTimeout(timer);
      source?.close();
    };
  }, [runId, basePath, reconnectDelayMs, maxEvents]);

  return { events, connected, error, lastSeq };
}
