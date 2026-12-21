import { describe, expect, it, vi } from 'vitest';
import type { CanvasStreamEvent } from '@secondloop/core';
import type { SandboxProxyTokenClaims } from '@secondloop/adapters-selfhost';
import type { Dependencies } from './deps.js';
import { createApiRoutes, DEFAULT_AGENT_EVENT_LIMITS } from './routes.js';

/**
 * The container's agent-event ingest endpoint (Issue #23 WP5).
 *
 * The container is untrusted. Three properties are pinned here and none of them is optional:
 * the run identity comes from the job token (a body-supplied `runId` cannot redirect events
 * to another run), the endpoint is rate/volume limited so a buggy reporter cannot flood
 * `canvas_events`, and what lands on the bus is a redacted, size-bounded payload — a host
 * absolute path or a wall of error text never reaches the operator.
 */

/** An in-memory `EventBusPort` that allocates seqs and can replay, standing in for `canvas_events`. */
function makeBus() {
  const byRun = new Map<string, CanvasStreamEvent[]>();
  const seqs = new Map<string, number>();
  const bus = {
    published: [] as CanvasStreamEvent[],
    async publish(runId: string, event: CanvasStreamEvent): Promise<void> {
      const seq = (seqs.get(runId) ?? 0) + 1;
      seqs.set(runId, seq);
      const stored = { ...event, runId, seq };
      const list = byRun.get(runId) ?? [];
      list.push(stored);
      byRun.set(runId, list);
      bus.published.push(stored);
    },
    async replayAfterSeq(runId: string, afterSeq: number): Promise<CanvasStreamEvent[]> {
      return (byRun.get(runId) ?? []).filter((event) => event.seq > afterSeq);
    },
    async subscribe(): Promise<() => void> {
      return () => {};
    },
  };
  return bus;
}

const CLAIMS: SandboxProxyTokenClaims = {
  version: 1,
  actorId: 'sandbox',
  runId: 'run-real',
  nodeId: 'node-real',
  attempt: 2,
  budget: { maxTokens: 1000 },
  expiresAtSec: Math.floor(Date.now() / 1000) + 3600,
};

function harness(options?: {
  limits?: Partial<typeof DEFAULT_AGENT_EVENT_LIMITS>;
  secondClaims?: SandboxProxyTokenClaims;
}) {
  const bus = makeBus();
  const deps = {
    config: {
      workspaceId: 'ws-test',
      signingSecret: 'secret',
      llm: { baseUrl: '', apiKey: '', defaultModel: 'gpt-4o-mini' },
      imageModel: 'gpt-image-2',
    },
    db: {
      select: () => ({
        from: () => ({
          where: () => ({ limit: async () => [{ id: 'run-real', workspaceId: 'ws-test' }] }),
        }),
      }),
    } as unknown,
    auth: { verifyRequest: async () => ({ actorId: 'operator' }) },
    eventBus: bus,
    verifyProxyToken: async (token: string): Promise<SandboxProxyTokenClaims | null> =>
      token === 'good-token'
        ? CLAIMS
        : token === 'good-token-2' && options?.secondClaims !== undefined
          ? options.secondClaims
          : null,
    durableRunner: { runner: { sendHumanSignal: vi.fn(async () => {}) } },
    sandbox: { abortJob: vi.fn(async () => {}), killJob: vi.fn(async () => {}) },
    repository: { getActiveJobId: async () => 'job-1' },
    ...(options?.limits === undefined
      ? {}
      : { agentEventLimits: { ...DEFAULT_AGENT_EVENT_LIMITS, ...options.limits } }),
  } as unknown as Dependencies;

  return { app: createApiRoutes(deps), bus };
}

function post(body: unknown, token = 'good-token'): Request {
  return new Request('http://127.0.0.1/internal/agent-event', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });
}

describe('POST /internal/agent-event — identity from the token', () => {
  it('publishes the events under the token identity with the right kinds', async () => {
    const { app, bus } = harness();
    const response = await app.request(
      post({
        events: [
          { kind: 'tool_start', toolName: 'read_file', path: 'input/brief.json' },
          { kind: 'tool_end', toolName: 'read_file', path: 'input/brief.json', ok: false, error: 'cannot read input/brief.json' },
        ],
      }),
    );

    expect(response.status).toBe(202);
    expect(bus.published).toHaveLength(2);
    expect(bus.published[0]).toMatchObject({
      runId: 'run-real',
      nodeId: 'node-real',
      attempt: 2,
      kind: 'tool_start',
      payload: { toolName: 'read_file', path: 'input/brief.json' },
    });
    expect(bus.published[1]).toMatchObject({
      kind: 'tool_end',
      payload: { toolName: 'read_file', path: 'input/brief.json', ok: false, error: 'cannot read input/brief.json' },
    });
  });

  it('ignores a body-supplied run identity so it cannot write another run', async () => {
    const { app, bus } = harness();
    const response = await app.request(
      post({
        runId: 'run-victim',
        nodeId: 'node-victim',
        attempt: 9,
        events: [{ kind: 'tool_start', toolName: 'write_file', path: 'output/x.md' }],
      }),
    );

    expect(response.status).toBe(202);
    expect(bus.published).toHaveLength(1);
    // The event is written where the token says, never where the body claims.
    expect(bus.published[0]?.runId).toBe('run-real');
    expect(bus.published[0]?.nodeId).toBe('node-real');
    expect(bus.published[0]?.attempt).toBe(2);
  });

  it('rejects an unknown token and publishes nothing', async () => {
    const { app, bus } = harness();
    const response = await app.request(
      post({ events: [{ kind: 'tool_start', toolName: 'read_file' }] }, 'bad-token'),
    );

    expect(response.status).toBe(401);
    expect(bus.published).toHaveLength(0);
  });

  it('rejects a body without an events array', async () => {
    const { app } = harness();
    const response = await app.request(post({ events: 'nope' }));
    expect(response.status).toBe(400);
  });
});

describe('POST /internal/agent-event — redaction', () => {
  it('drops an absolute or escaping path and truncates the error summary', async () => {
    const { app, bus } = harness();
    const longError = `boom ${'x'.repeat(500)} /Users/secret/workspace/output/a.md`;
    await app.request(
      post({
        events: [
          { kind: 'tool_start', toolName: 'read_file', path: '/etc/passwd' },
          { kind: 'tool_start', toolName: 'read_file', path: '../secret.txt' },
          { kind: 'tool_end', toolName: 'write_file', path: 'output/a.md', ok: true },
          { kind: 'tool_end', toolName: 'write_file', path: 'output/a.md', ok: false, error: longError },
        ],
      }),
    );

    // Absolute and escaping paths are simply absent from the payload.
    expect(bus.published[0]?.payload).toEqual({ toolName: 'read_file' });
    expect(bus.published[1]?.payload).toEqual({ toolName: 'read_file' });
    // A relative path survives untouched.
    expect(bus.published[2]?.payload).toMatchObject({ toolName: 'write_file', path: 'output/a.md', ok: true });
    // A failed end keeps a bounded error, never the unbounded text or the host path.
    const error = String(bus.published[3]?.payload['error'] ?? '');
    expect(error.length).toBeLessThanOrEqual(240);
    expect(error).not.toContain('/Users/secret');
  });

  it('redacts host paths and credentials even when they sit at the start of the error', async () => {
    const { app, bus } = harness();
    const raw =
      'Bearer secret-token-123 failed reading /Users/secret/workspace/output/a.md ' +
      'cookie=sid=abc; theme=dark PASSWORD_sample=hunter2 /Volumes/LogicExt/private/key.pem ' +
      'C:\\Users\\bob\\secret.txt token=zzz999 api_key=key-999';
    await app.request(
      post({
        events: [
          { kind: 'tool_end', toolName: 'write_file', path: 'output/a.md', ok: false, error: raw },
          { kind: 'assistant_delta', phase: 'generating', detail: raw },
        ],
      }),
    );

    const error = String(bus.published[0]?.payload['error'] ?? '');
    expect(error.length).toBeGreaterThan(0);
    expect(error.length).toBeLessThanOrEqual(240);
    for (const secret of [
      'secret-token-123',
      '/Users/secret',
      '/Volumes/LogicExt',
      'C:\\Users\\bob',
      'sid=abc',
      'hunter2',
      'zzz999',
      'key-999',
      'secret.txt',
    ]) {
      expect(error).not.toContain(secret);
    }
    // The bounded detail field is scrubbed by the same redactor.
    const detail = String(bus.published[1]?.payload['detail'] ?? '');
    expect(detail).not.toContain('secret-token-123');
    expect(detail).not.toContain('/Users/secret');
    expect(detail.length).toBeLessThanOrEqual(120);
  });

  it('skips a tool event with no tool name', async () => {
    const { app, bus } = harness();
    await app.request(post({ events: [{ kind: 'tool_start' }] }));
    expect(bus.published).toHaveLength(0);
  });
});

describe('POST /internal/agent-event — throttling', () => {
  it('returns 429 once the per-window rate is exceeded', async () => {
    const { app } = harness({ limits: { maxPerWindow: 3, maxPerRun: 100, maxBatch: 100 } });

    const first = await app.request(
      post({
        events: Array.from({ length: 3 }, (_v, i) => ({ kind: 'tool_start', toolName: `t${String(i)}` })),
      }),
    );
    const second = await app.request(
      post({ events: [{ kind: 'tool_start', toolName: 't9' }] }),
    );

    expect(first.status).toBe(202);
    expect(second.status).toBe(429);
  });

  it('returns 429 once the per-run volume cap is exceeded', async () => {
    const { app } = harness({ limits: { maxPerRun: 3, maxPerWindow: 100, maxBatch: 100 } });

    const first = await app.request(
      post({
        events: Array.from({ length: 3 }, (_v, i) => ({ kind: 'tool_start', toolName: `t${String(i)}` })),
      }),
    );
    const second = await app.request(
      post({ events: [{ kind: 'tool_start', toolName: 't9' }] }),
    );

    expect(first.status).toBe(202);
    expect(second.status).toBe(429);
  });

  it('rejects a batch larger than the per-request cap', async () => {
    const { app } = harness({ limits: { maxBatch: 2 } });
    const response = await app.request(
      post({ events: Array.from({ length: 3 }, (_v, i) => ({ kind: 'tool_start', toolName: `t${String(i)}` })) }),
    );
    expect(response.status).toBe(400);
  });

  it('coalesces repeated assistant_delta phases instead of writing a row per token', async () => {
    const { app, bus } = harness();
    await app.request(
      post({
        events: Array.from({ length: 6 }, () => ({ kind: 'assistant_delta', phase: 'generating' })),
      }),
    );

    const deltas = bus.published.filter((event) => event.kind === 'assistant_delta');
    expect(deltas).toHaveLength(1);
    expect(deltas[0]?.payload).toEqual({ phase: 'generating' });
  });

  it('coalesces assistant_delta per step (node+attempt), not across parallel nodes (P2-2)', async () => {
    const other: SandboxProxyTokenClaims = { ...CLAIMS, nodeId: 'node-other' };
    const { app, bus } = harness({ secondClaims: other });
    await app.request(post({ events: [{ kind: 'assistant_delta', phase: 'generating' }] }));
    await app.request(
      post({ events: [{ kind: 'assistant_delta', phase: 'generating' }] }, 'good-token-2'),
    );

    const deltas = bus.published.filter((event) => event.kind === 'assistant_delta');
    expect(deltas).toHaveLength(2);
    expect(deltas.map((event) => event.nodeId).sort()).toEqual(['node-other', 'node-real']);
  });
});

describe('agent events reach the SSE replay endpoint', () => {
  it('a published tool event is retrievable via GET /runs/:runId/events', async () => {
    const { app } = harness();
    await app.request(
      post({ events: [{ kind: 'tool_start', toolName: 'copy_file', path: 'output/renamed.png' }] }),
    );

    const replay = await app.request(new Request('http://127.0.0.1/runs/run-real/events?afterSeq=0'));
    expect(replay.status).toBe(200);
    const events = (await replay.json()) as CanvasStreamEvent[];
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      runId: 'run-real',
      seq: 1,
      kind: 'tool_start',
      payload: { toolName: 'copy_file', path: 'output/renamed.png' },
    });
  });
});
