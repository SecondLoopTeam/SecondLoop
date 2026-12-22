import { describe, expect, it, vi } from 'vitest';
import { createAgentEventReporter, type AgentEventWire } from './agent-event-reporter.js';

/**
 * The container-side reporter (Issue #23 WP5).
 *
 * It sits on the tool hot path (beforeToolCall / afterToolCall), so two properties are
 * non-negotiable and pinned here: `report()` never awaits the network (a slow or dead
 * control plane must not slow a tool call), and a transport failure is swallowed (watching
 * the run must never change the run). Batching + delta coalescing is what keeps a long run
 * from writing a row per token.
 */

function jsonResponse(status = 202): Response {
  return new Response(JSON.stringify({ ok: true }), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('agent event reporter — fire and forget', () => {
  it('does not block report() on the network round trip', async () => {
    let release!: (response: Response) => void;
    const fetchImpl = vi.fn(
      () => new Promise<Response>((resolve) => {
        release = resolve;
      }),
    );
    const reporter = createAgentEventReporter({
      eventUrl: 'http://control.test/api/internal/agent-event',
      token: 'job-token',
      fetchImpl: fetchImpl as unknown as typeof fetch,
      batchSize: 1,
      flushIntervalMs: 0,
    });

    reporter.report({ kind: 'tool_start', toolName: 'read_file', path: 'input/a.json' });

    // The POST is scheduled on a microtask, not awaited inside report(): the test would hang
    // here if report() blocked on the unresolved fetch.
    expect(fetchImpl).not.toHaveBeenCalled();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    release(jsonResponse());
    await reporter.flush();
  });

  it('sets the job token as the bearer and posts the batch under {events}', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init: init ?? {} });
      return jsonResponse();
    });
    const reporter = createAgentEventReporter({
      eventUrl: 'http://control.test/api/internal/agent-event',
      token: 'job-token',
      fetchImpl: fetchImpl as unknown as typeof fetch,
      batchSize: 10,
      flushIntervalMs: 0,
    });

    reporter.report({ kind: 'tool_start', toolName: 'read_file', path: 'input/a.json' });
    reporter.report({ kind: 'tool_end', toolName: 'read_file', path: 'input/a.json', ok: true });
    await reporter.flush();

    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe('http://control.test/api/internal/agent-event');
    expect(calls[0]?.init.method).toBe('POST');
    const headers = calls[0]?.init.headers as Record<string, string>;
    expect(headers.authorization).toBe('Bearer job-token');
    const body = JSON.parse(String(calls[0]?.init.body)) as { events: AgentEventWire[] };
    expect(body.events).toHaveLength(2);
    expect(body.events[0]).toEqual({ kind: 'tool_start', toolName: 'read_file', path: 'input/a.json' });
    expect(body.events[1]).toEqual({
      kind: 'tool_end',
      toolName: 'read_file',
      path: 'input/a.json',
      ok: true,
    });
  });

  it('swallows a rejected transport so observability cannot fail the run', async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error('connection refused');
    });
    const reporter = createAgentEventReporter({
      eventUrl: 'http://control.test/api/internal/agent-event',
      token: 'job-token',
      fetchImpl: fetchImpl as unknown as typeof fetch,
      batchSize: 10,
      flushIntervalMs: 0,
    });

    reporter.report({ kind: 'tool_start', toolName: 'write_file', path: 'output/r.md' });
    await expect(reporter.flush()).resolves.toBeUndefined();
  });

  it('flushes automatically once the batch fills', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse());
    const reporter = createAgentEventReporter({
      eventUrl: 'http://control.test/api/internal/agent-event',
      token: 'job-token',
      fetchImpl: fetchImpl as unknown as typeof fetch,
      batchSize: 2,
      flushIntervalMs: 0,
    });

    reporter.report({ kind: 'tool_start', toolName: 'read_file' });
    reporter.report({ kind: 'tool_end', toolName: 'read_file', ok: true });
    await new Promise((resolve) => setTimeout(resolve, 0));
    await reporter.flush();

    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});

describe('agent event reporter — delta coalescing', () => {
  it('collapses repeated identical phases inside the window into one event', async () => {
    const bodies: Array<{ events: AgentEventWire[] }> = [];
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)) as { events: AgentEventWire[] });
      return jsonResponse();
    });
    const reporter = createAgentEventReporter({
      eventUrl: 'http://control.test/api/internal/agent-event',
      token: 'job-token',
      fetchImpl: fetchImpl as unknown as typeof fetch,
      batchSize: 100,
      flushIntervalMs: 0,
      deltaCoalesceMs: 800,
    });

    // A model that streams five "generating" updates must not become five rows.
    reporter.reportPhase('generating');
    reporter.reportPhase('generating');
    reporter.reportPhase('generating');
    reporter.reportPhase('generating');
    reporter.reportPhase('generating');
    await reporter.flush();

    expect(bodies).toHaveLength(1);
    expect(bodies[0]?.events).toEqual([
      { kind: 'assistant_delta', phase: 'generating', detail: undefined },
    ]);
  });

  it('keeps distinct phases as separate events', async () => {
    const bodies: Array<{ events: AgentEventWire[] }> = [];
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)) as { events: AgentEventWire[] });
      return jsonResponse();
    });
    const reporter = createAgentEventReporter({
      eventUrl: 'http://control.test/api/internal/agent-event',
      token: 'job-token',
      fetchImpl: fetchImpl as unknown as typeof fetch,
      batchSize: 100,
      flushIntervalMs: 0,
    });

    reporter.reportPhase('analyzing');
    reporter.reportPhase('generating');
    reporter.reportPhase('tool_call');
    await reporter.flush();

    expect(bodies[0]?.events.map((event) => (event.kind === 'assistant_delta' ? event.phase : ''))).toEqual([
      'analyzing',
      'generating',
      'tool_call',
    ]);
  });
});

describe('agent event reporter — flush-on-exit', () => {
  it('close() flushes events that were still queued (the failure-path guarantee)', async () => {
    const sent: AgentEventWire[] = [];
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const parsed = JSON.parse(String(init?.body)) as { events: AgentEventWire[] };
      sent.push(...parsed.events);
      return jsonResponse();
    });
    const reporter = createAgentEventReporter({
      eventUrl: 'http://control.test/api/internal/agent-event',
      token: 'job-token',
      fetchImpl: fetchImpl as unknown as typeof fetch,
      batchSize: 100,
      flushIntervalMs: 0,
    });

    // The run did some work, then failed; the finally block calls close(), not flush().
    reporter.report({ kind: 'tool_start', toolName: 'read_file', path: 'input/a.json' });
    reporter.report({ kind: 'tool_end', toolName: 'read_file', path: 'input/a.json', ok: true });
    await reporter.close();

    expect(sent).toEqual([
      { kind: 'tool_start', toolName: 'read_file', path: 'input/a.json' },
      { kind: 'tool_end', toolName: 'read_file', path: 'input/a.json', ok: true },
    ]);
  });
});

describe('agent event reporter — vision downgrade (Issue #25 Cap1)', () => {
  it('reports a downgrade as a distinct vision_downgraded event with the Chinese reason', async () => {
    const sent: AgentEventWire[] = [];
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const parsed = JSON.parse(String(init?.body)) as { events: AgentEventWire[] };
      sent.push(...parsed.events);
      return jsonResponse();
    });
    const reporter = createAgentEventReporter({
      eventUrl: 'http://control.test/api/internal/agent-event',
      token: 'job-token',
      fetchImpl: fetchImpl as unknown as typeof fetch,
      batchSize: 100,
      flushIntervalMs: 0,
    });

    // `onPhase` is the container's only pre-wired callback, so the downgrade must survive it
    // as a real `vision_downgraded` wire event rather than an `assistant_delta` phase.
    reporter.reportPhase('vision_downgraded');
    reporter.reportVisionDowngraded();
    await reporter.flush();

    expect(sent).toEqual([
      { kind: 'vision_downgraded', reason: '模型拒绝图片输入，已自动切换纯结构化模式继续' },
      { kind: 'vision_downgraded', reason: '模型拒绝图片输入，已自动切换纯结构化模式继续' },
    ]);
  });
});

describe('agent event reporter — default flush cadence', () => {
  it('flushes a lone queued event at ~250ms, not the old 1500ms', async () => {
    vi.useFakeTimers();
    try {
      const fetchImpl = vi.fn(async () => jsonResponse());
      const reporter = createAgentEventReporter({
        eventUrl: 'http://control.test/api/internal/agent-event',
        token: 'job-token',
        fetchImpl: fetchImpl as unknown as typeof fetch,
        // No flushIntervalMs: exercise the built-in default the canvas relies on.
      });

      reporter.report({ kind: 'tool_start', toolName: 'read_file', path: 'input/a.json' });

      // Still queued just before the new cadence.
      await vi.advanceTimersByTimeAsync(249);
      expect(fetchImpl).not.toHaveBeenCalled();

      // The default flush fires at 250ms.
      await vi.advanceTimersByTimeAsync(1);
      expect(fetchImpl).toHaveBeenCalledTimes(1);

      await reporter.close();
    } finally {
      vi.useRealTimers();
    }
  });
});
