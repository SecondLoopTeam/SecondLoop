import { createHmac } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import type { CanvasStreamEvent } from '@secondloop/core';
import { SANDBOX_SIGNATURE_HEADER, type SandboxProxyTokenClaims } from '@secondloop/adapters-selfhost';
import type { PgDatabase } from 'drizzle-orm/pg-core';
import type { Dependencies } from './deps.js';
import { createApiRoutes } from './routes.js';
import { withDb, type SqlClient } from '../test/run-lifecycle-support.js';

/**
 * Process-material persistence (Issue #52 backend).
 *
 *   - the sandbox callback carries the container log; the route forwards a *capped* copy to
 *     the durable runner so it lands on `sandbox_results.logs`;
 *   - the agent-event ingest keeps a truncated `toolResultSummary` on a `tool_end` payload;
 *   - `buildRunView` (via `GET /runs/:runId`) returns both `logs` and `toolResultSummary` on
 *     the node so the node drawer / Trace can show them after a refresh.
 */

/** An in-memory event bus that allocates seqs and replays, standing in for `canvas_events`. */
function makeBus(seed: CanvasStreamEvent[] = []) {
  const byRun = new Map<string, CanvasStreamEvent[]>();
  for (const event of seed) byRun.set(event.runId, [...(byRun.get(event.runId) ?? []), event]);
  const seqs = new Map<string, number>();
  for (const [runId, list] of byRun) seqs.set(runId, list.reduce((m, e) => Math.max(m, e.seq), 0));
  return {
    published: [] as CanvasStreamEvent[],
    async publish(runId: string, event: CanvasStreamEvent): Promise<void> {
      const seq = (seqs.get(runId) ?? 0) + 1;
      seqs.set(runId, seq);
      const stored = { ...event, runId, seq };
      byRun.set(runId, [...(byRun.get(runId) ?? []), stored]);
      this.published.push(stored);
    },
    async replayAfterSeq(runId: string, afterSeq: number): Promise<CanvasStreamEvent[]> {
      return (byRun.get(runId) ?? []).filter((event) => event.seq > afterSeq);
    },
    async subscribe(): Promise<() => void> {
      return () => {};
    },
  };
}

const emptyDb = () =>
  ({
    select: () =>
      ({
        from: () => ({ where: () => ({ limit: async () => [] }) }),
      }) as unknown,
  }) as unknown as Dependencies['db'];

describe('POST /internal/sandbox-callback forwards the container log', () => {
  it('passes a capped log to the durable runner', async () => {
    const sendSandboxResult = vi.fn(async (_body: Record<string, unknown>) => {});
    const deps = {
      config: {
        workspaceId: 'ws-test',
        signingSecret: 'secret',
        llm: { baseUrl: '', apiKey: '', defaultModel: 'gpt-4o-mini' },
        imageModel: 'gpt-image-2',
      },
      db: emptyDb(),
      auth: { verifyRequest: async () => ({ actorId: 'operator' }) },
      durableRunner: { runner: { sendHumanSignal: async () => {}, sendSandboxResult } },
      sandbox: { abortJob: async () => {}, killJob: async () => {} },
      repository: { getActiveJobId: async () => null },
      browserGateway: undefined,
    } as unknown as Dependencies;
    const app = createApiRoutes(deps);

    const logs = 'x'.repeat(40_000);
    const payload = {
      runId: 'run-log',
      nodeId: 'node-log',
      attempt: 1,
      idempotencyKey: 'sandbox-result:job-log',
      status: 'succeeded',
      artifacts: [],
      logs,
    };
    const raw = JSON.stringify(payload);
    const signature = `sha256=${createHmac('sha256', 'secret:run-log:node-log:1').update(raw).digest('hex')}`;

    const response = await app.request(
      new Request('http://127.0.0.1/internal/sandbox-callback', {
        method: 'POST',
        headers: { 'content-type': 'application/json', [SANDBOX_SIGNATURE_HEADER]: signature },
        body: raw,
      }),
    );
    expect(response.status).toBe(200);
    const forwarded = sendSandboxResult.mock.calls[0]![0] as unknown as { logs?: string };
    expect(forwarded.logs).toBeDefined();
    expect(forwarded.logs!.length).toBe(32_000);
  });
});

describe('POST /internal/agent-event stores a truncated toolResultSummary', () => {
  it('adds toolResultSummary while keeping the original fields', async () => {
    const bus = makeBus();
    const claims: SandboxProxyTokenClaims = {
      version: 1,
      actorId: 'sandbox',
      runId: 'run-ae',
      nodeId: 'node-ae',
      attempt: 1,
      budget: { maxTokens: 100 },
      expiresAtSec: Math.floor(Date.now() / 1000) + 3600,
    };
    const deps = {
      config: { workspaceId: 'ws-test', signingSecret: 'secret', llm: { baseUrl: '', apiKey: '', defaultModel: '' }, imageModel: '' },
      db: emptyDb(),
      auth: { verifyRequest: async () => ({ actorId: 'operator' }) },
      eventBus: bus,
      verifyProxyToken: async (token: string) => (token === 'tok' ? claims : null),
      durableRunner: { runner: { sendHumanSignal: async () => {} } },
      sandbox: { abortJob: async () => {}, killJob: async () => {} },
      repository: { getActiveJobId: async () => 'j' },
    } as unknown as Dependencies;
    const app = createApiRoutes(deps);

    const longSummary = 'r'.repeat(900);
    const response = await app.request(
      new Request('http://127.0.0.1/internal/agent-event', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer tok' },
        body: JSON.stringify({
          events: [{ kind: 'tool_end', toolName: 'read_file', ok: true, resultSummary: longSummary }],
        }),
      }),
    );
    expect(response.status).toBe(202);
    const event = bus.published[0]!;
    expect(event.payload['toolName']).toBe('read_file');
    expect(event.payload['ok']).toBe(true);
    const summary = event.payload['toolResultSummary'];
    expect(typeof summary).toBe('string');
    expect((summary as string).length).toBe(500);
  });
});

describe('buildRunView returns logs and toolResultSummary', () => {
  it('reads sandbox_results.logs for the node and reconstructs the tool summary from events', async () => {
    await withDb(async (db, sql: SqlClient) => {
      const runId = 'run-view';
      const graph = {
        graphId: 'graph-1',
        version: 1,
        blackboardSchemaVersion: 1,
        nodes: [
          {
            id: 'step-1',
            nodeType: 'step',
            label: '写',
            kind: 'skill',
            executionTier: 'fast',
            skillRef: { skillId: 's', skillVersion: '1' },
            inputs: [],
            outputs: [],
            config: {},
            budget: { maxTokens: 1 },
          },
        ],
        edges: [],
      };
      const blackboard = { version: 1, contentHash: 'h', entries: {}, assetUris: {} };
      await sql`INSERT INTO runs (id, workspace_id, graph_id, graph_version, graph_snapshot, blackboard_snapshot, status)
        VALUES (${runId}, 'ws-1', 'graph-1', 1, ${JSON.stringify(graph)}::jsonb, ${JSON.stringify(blackboard)}::jsonb, 'succeeded')`;
      await sql`INSERT INTO sandbox_results (run_id, node_id, attempt, idempotency_key, status, logs)
        VALUES (${runId}, 'step-1', 1, ${`idem-${runId}`}, 'succeeded', 'persisted container log')`;

      const toolEvent: CanvasStreamEvent = {
        runId,
        nodeId: 'step-1',
        attempt: 1,
        seq: 1,
        ts: 1,
        kind: 'tool_end',
        payload: { toolName: 'write_file', ok: true, toolResultSummary: 'wrote output/result.md' },
      } as CanvasStreamEvent;
      const bus = makeBus([toolEvent]);

      const deps = {
        config: { workspaceId: 'ws-1', workdirRoot: '/tmp/x', signingSecret: 'secret', llm: { baseUrl: '', apiKey: '', defaultModel: '' }, imageModel: '' },
        db,
        auth: { verifyRequest: async () => ({ actorId: 'operator' }) },
        eventBus: bus,
        storage: { getDownloadUrl: async () => 'http://x/storage/objects?k=v' },
      } as unknown as Dependencies;
      const app = createApiRoutes(deps);

      const response = await app.request(new Request(`http://127.0.0.1/runs/${runId}`));
      expect(response.status).toBe(200);
      const body = (await response.json()) as {
        nodes: Array<{ nodeId: string; logs?: string; toolResultSummary?: string }>;
      };
      const node = body.nodes.find((candidate) => candidate.nodeId === 'step-1')!;
      expect(node.logs).toBe('persisted container log');
      expect(node.toolResultSummary).toBe('wrote output/result.md');
    });
  });
});
