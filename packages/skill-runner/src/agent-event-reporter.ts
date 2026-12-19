/**
 * Container-side agent event reporter (Issue #23 WP5).
 *
 * The non-browser tools (`read_file`/`write_file`/`copy_file`, `check_control`) and the
 * model's coarse phase never pass through the browser MCP gateway, so nothing published a
 * `tool_start`/`tool_end`/`assistant_delta` for them. This reporter carries those events back
 * to the control plane.
 *
 * It lives on the tool hot path, so two rules govern it:
 *
 * - **fire-and-forget** — `report()` only enqueues; the POST happens on a background chain.
 *   A slow or dead control plane must never delay a tool call.
 * - **observe, never interfere** — any transport failure is swallowed. Watching a run can
 *   never change the run.
 *
 * Events are batched (one POST per N) and repeated `assistant_delta` phases are coalesced
 * inside a short window, so a long generation writes a phase once rather than a row per
 * token. Identity is *not* part of the wire body: the control plane takes `runId`/`nodeId`/
 * `attempt` from the job token, so the container never names its own run.
 */

/**
 * A coarse model phase. Never a token stream; see {@link AgentEventReporter.reportPhase}.
 *
 * `vision_downgraded` rides the same phase-notification channel so the container's only
 * pre-wired callback (`onPhase`) can carry it without a second transport; `reportPhase`
 * turns it into the dedicated `vision_downgraded` wire event rather than an `assistant_delta`.
 */
export type AgentPhase = 'analyzing' | 'generating' | 'tool_call' | 'waiting_human' | 'vision_downgraded';

/**
 * The one-shot notice written when the runtime drops images because the model refused them
 * (Issue #25 Cap1). Kept here, beside the wire event, so the Chinese wording the operator
 * sees is defined in exactly one place.
 */
export const VISION_DOWNGRADED_REASON = '模型拒绝图片输入，已自动切换纯结构化模式继续';

/** One event on the wire from the container to `/api/internal/agent-event`. */
export type AgentEventWire =
  | { kind: 'tool_start'; toolName: string; path?: string }
  | { kind: 'tool_end'; toolName: string; path?: string; ok: boolean; error?: string }
  | { kind: 'assistant_delta'; phase: AgentPhase; detail?: string }
  | { kind: 'vision_downgraded'; reason: string };

export interface AgentEventReporter {
  /** Enqueue one event. Returns immediately; never awaits the network. */
  report(event: AgentEventWire): void;
  /** Coarse phase convenience; repeated identical phases are coalesced inside the window. */
  reportPhase(phase: AgentPhase, detail?: string): void;
  /**
   * Report a real vision downgrade (Issue #25 Cap1). Fire-and-forget like the rest; the
   * execution record renders {@link VISION_DOWNGRADED_REASON} so a downgrade is never silent.
   */
  reportVisionDowngraded(reason?: string): void;
  /** Best-effort drain of everything queued. Resolves after the POST settles (success or not). */
  flush(): Promise<void>;
  /** Stop the periodic flush and drain once. Safe to call more than once. */
  close(): Promise<void>;
}

export interface AgentEventReporterOptions {
  /** `…/api/internal/agent-event`. */
  eventUrl: string;
  /** The job-scoped proxy token; the server derives run/node/attempt from it. */
  token: string;
  fetchImpl?: typeof fetch;
  /** Flush once this many events are queued. Default 20. */
  batchSize?: number;
  /** Background flush cadence; 0 disables the timer (flush only on batch/full/explicit). */
  flushIntervalMs?: number;
  /** Coalesce identical phases that arrive within this window. Default 800ms. */
  deltaCoalesceMs?: number;
  /** Hard cap on the in-memory queue; oldest events are dropped past it. Default 500. */
  maxQueue?: number;
}

const DEFAULT_BATCH_SIZE = 20;
const DEFAULT_FLUSH_INTERVAL_MS = 1500;
const DEFAULT_DELTA_COALESCE_MS = 800;
const DEFAULT_MAX_QUEUE = 500;

export function createAgentEventReporter(
  options: AgentEventReporterOptions,
): AgentEventReporter {
  const fetchImpl = options.fetchImpl ?? fetch;
  const batchSize = Math.max(1, options.batchSize ?? DEFAULT_BATCH_SIZE);
  const flushIntervalMs = Math.max(0, options.flushIntervalMs ?? DEFAULT_FLUSH_INTERVAL_MS);
  const deltaCoalesceMs = Math.max(0, options.deltaCoalesceMs ?? DEFAULT_DELTA_COALESCE_MS);
  const maxQueue = Math.max(batchSize, options.maxQueue ?? DEFAULT_MAX_QUEUE);

  let queue: AgentEventWire[] = [];
  // One serialized chain so two flushes never race the same queue.
  let chain: Promise<void> = Promise.resolve();
  let closed = false;
  let lastPhase: { phase: AgentPhase; ts: number } | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;

  function enqueue(event: AgentEventWire): void {
    if (closed) return;
    if (event.kind === 'assistant_delta') {
      const now = Date.now();
      if (
        lastPhase !== undefined &&
        lastPhase.phase === event.phase &&
        now - lastPhase.ts < deltaCoalesceMs
      ) {
        // Same phase already on the way; a second row would tell the operator nothing new.
        return;
      }
      lastPhase = { phase: event.phase, ts: now };
    }
    queue.push(event);
    if (queue.length > maxQueue) queue.splice(0, queue.length - maxQueue);
    if (queue.length >= batchSize) void flush();
  }

  function flush(): Promise<void> {
    chain = chain.catch(() => undefined).then(drain);
    return chain;
  }

  async function drain(): Promise<void> {
    if (queue.length === 0) return;
    const batch = queue;
    queue = [];
    try {
      await fetchImpl(options.eventUrl, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${options.token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ events: batch }),
      });
    } catch {
      // Observability must never change the run; a dropped batch is recoverable by nothing
      // worse than a missing badge.
    }
  }

  if (flushIntervalMs > 0 && typeof setInterval === 'function') {
    timer = setInterval(() => {
      void flush();
    }, flushIntervalMs);
    // Do not keep the container process alive just for the flush timer.
    timer.unref?.();
  }

  return {
    report(event) {
      enqueue(event);
    },
    reportPhase(phase, detail) {
      // `vision_downgraded` is a distinct canvas event kind, not an `assistant_delta` phase.
      // The one pre-wired phase callback carries it here so no second transport is needed.
      if (phase === 'vision_downgraded') {
        enqueue({ kind: 'vision_downgraded', reason: detail ?? VISION_DOWNGRADED_REASON });
        return;
      }
      enqueue({ kind: 'assistant_delta', phase, ...(detail === undefined ? {} : { detail }) });
    },
    reportVisionDowngraded(reason) {
      enqueue({ kind: 'vision_downgraded', reason: reason ?? VISION_DOWNGRADED_REASON });
    },
    flush,
    async close() {
      closed = true;
      if (timer !== undefined) clearInterval(timer);
      await flush();
    },
  };
}
