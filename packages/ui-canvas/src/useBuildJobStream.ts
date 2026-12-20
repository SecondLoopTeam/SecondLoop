import { useEffect, useRef, useState } from 'react';
import type { BuildStreamEvent } from '@secondloop/core';

/**
 * SSE subscription to a build job's event stream, with resume.
 *
 * Mirrors {@link useRunStream} one-to-one, but for `/api/build-jobs/:id/stream`: `EventSource`
 * retries the *original* URL on its own, which would replay from `seq 0` and duplicate every
 * event already on screen. So the error path closes the stream and reconnects by hand with
 * `afterSeq` set to the highest seq applied, and every frame is deduplicated by seq because a
 * reconnect can legitimately re-deliver the boundary event. The operator token rides in the
 * query because `EventSource` cannot set an Authorization header.
 */

export interface BuildStreamState {
  events: BuildStreamEvent[];
  connected: boolean;
  /** Set while the stream is down or a frame could not be read; never a silent fallback. */
  error: string | null;
  lastSeq: number;
}

export interface BuildStreamOptions {
  /** Operator token; required because EventSource cannot send an Authorization header. */
  token?: string;
  /** Prefix for the endpoint; relative so the app works behind any host. */
  basePath?: string;
  /** Delay before a manual reconnect. */
  reconnectDelayMs?: number;
  /** Frames retained in memory. The projection only needs the full run, but this bounds it. */
  maxEvents?: number;
}

const DEFAULT_BASE_PATH = '/api';
const DEFAULT_RECONNECT_DELAY_MS = 1500;
const DEFAULT_MAX_EVENTS = 5000;

function isBuildStreamEvent(value: unknown): value is BuildStreamEvent {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate['kind'] === 'string' &&
    typeof candidate['seq'] === 'number' &&
    typeof candidate['ts'] === 'number' &&
    typeof candidate['creationId'] === 'string'
  );
}

export function useBuildJobStream(
  creationId: string | null,
  options: BuildStreamOptions = {},
): BuildStreamState {
  const basePath = options.basePath ?? DEFAULT_BASE_PATH;
  const reconnectDelayMs = options.reconnectDelayMs ?? DEFAULT_RECONNECT_DELAY_MS;
  const maxEvents = options.maxEvents ?? DEFAULT_MAX_EVENTS;

  const [events, setEvents] = useState<BuildStreamEvent[]>([]);
  const [connected, setConnected] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [lastSeq, setLastSeq] = useState(0);

  const lastSeqRef = useRef(0);

  useEffect(() => {
    if (creationId === null) {
      lastSeqRef.current = 0;
      setEvents([]);
      setLastSeq(0);
      setConnected(false);
      setError(null);
      return;
    }

    // A new job starts a new sequence space; keeping the old buffer would mix jobs.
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
      const token = options.token ?? '';
      const url =
        `${basePath}/build-jobs/${encodeURIComponent(creationId)}/stream` +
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
            `接收到的建流事件无法解析：${
              parseError instanceof Error ? parseError.message : String(parseError)
            }`,
          );
          return;
        }
        if (!isBuildStreamEvent(parsed)) {
          setError('接收到的建流事件格式不符合 BuildStreamEvent');
          return;
        }
        if (parsed.seq <= lastSeqRef.current) return;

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
        setError('建流事件流已断开，正在重连…');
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
  }, [creationId, basePath, reconnectDelayMs, maxEvents, options.token]);

  return { events, connected, error, lastSeq };
}
