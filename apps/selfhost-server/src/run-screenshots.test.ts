import { describe, expect, it } from 'vitest';
import type { CanvasStreamEvent } from '@secondloop/core';
import type { Dependencies } from './deps.js';
import { createApiRoutes } from './routes.js';
import { withDb } from '../test/run-lifecycle-support.js';

/**
 * `buildRunView` returns a browser step's key screenshots (Issue #52 A-3).
 *
 * The gateway persists the frames under `ws/<ws>/runs/<runId>/<nodeId>/<attempt>/shots/`,
 * so the view lists that prefix once and turns each `<kind>-<seq>.png` into a browser URL.
 * This drives the route against a fake storage that returns those keys.
 */

function makeBus(seed: CanvasStreamEvent[] = []) {
  const byRun = new Map<string, CanvasStreamEvent[]>();
  for (const event of seed) byRun.set(event.runId, [...(byRun.get(event.runId) ?? []), event]);
  const seqs = new Map<string, number>();
  for (const [runId, list] of byRun) seqs.set(runId, list.reduce((m, e) => Math.max(m, e.seq), 0));
  return {
    async publish(runId: string, event: CanvasStreamEvent): Promise<void> {
      const seq = (seqs.get(runId) ?? 0) + 1;
      seqs.set(runId, seq);
      byRun.set(runId, [...(byRun.get(runId) ?? []), { ...event, runId, seq }]);
    },
    async replayAfterSeq(runId: string, afterSeq: number): Promise<CanvasStreamEvent[]> {
      return (byRun.get(runId) ?? []).filter((event) => event.seq > afterSeq);
    },
    async subscribe(): Promise<() => void> {
      return () => {};
    },
  };
}

interface ScreenshotNode {
  nodeId: string;
  screenshots?: Array<{ kind: string; label: string; url: string }>;
  screenshotUrl?: string;
}

describe('buildRunView returns a step key screenshots', () => {
  it('lists the shots prefix and maps each key to a labelled URL', async () => {
    await withDb(async (db, sql) => {
      const runId = 'run-shots';
      const graph = {
        graphId: 'graph-1',
        version: 1,
        blackboardSchemaVersion: 1,
        nodes: [
          {
            id: 'step-1',
            nodeType: 'step',
            label: '浏览',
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
      // A node_started event pins the attempt the shots belong to.
      const started: CanvasStreamEvent = {
        runId,
        nodeId: 'step-1',
        attempt: 1,
        seq: 1,
        ts: 100,
        kind: 'node_started',
        payload: {},
      } as CanvasStreamEvent;
      const bus = makeBus([started]);

      const shotKeys = [
        `ws/ws-1/runs/${runId}/step-1/1/shots/login_wall-0.png`,
        // A JPEG frame (the real provider's format, and what the gateway is being changed to
        // name with its true extension) must be recognized, not dropped as a non-`.png` key.
        `ws/ws-1/runs/${runId}/step-1/1/shots/final-0.jpg`,
        `ws/ws-1/runs/${runId}/step-1/1/shots/failure-0.png`,
        // A decoy under a different node must never leak into this node's list.
        `ws/ws-1/runs/${runId}/step-2/1/shots/final-0.png`,
      ];
      const storage = {
        async listObjects(prefix: string) {
          return shotKeys
            .filter((key) => key.startsWith(prefix))
            .map((key) => ({ key, size: 10 }));
        },
        async getDownloadUrl(key: string) {
          return `http://storage.local/storage/objects?key=${encodeURIComponent(key)}`;
        },
      } as unknown as Dependencies['storage'];

      const deps = {
        config: {
          workspaceId: 'ws-1',
          workdirRoot: '/tmp/x',
          signingSecret: 'secret',
          llm: { baseUrl: '', apiKey: '', defaultModel: '' },
          imageModel: '',
        },
        db,
        auth: { verifyRequest: async () => ({ actorId: 'operator' }) },
        eventBus: bus,
        storage,
      } as unknown as Dependencies;
      const app = createApiRoutes(deps);

      const response = await app.request(new Request(`http://127.0.0.1/runs/${runId}`));
      expect(response.status).toBe(200);
      const body = (await response.json()) as { nodes: ScreenshotNode[] };
      const node = body.nodes.find((candidate) => candidate.nodeId === 'step-1')!;

      expect(node.screenshots?.map((shot) => shot.kind).sort()).toEqual([
        'failure',
        'final',
        'login_wall',
      ]);
      expect(node.screenshots?.map((shot) => shot.label).sort()).toEqual([
        '步骤失败页面',
        '步骤完成页面',
        '登录墙/验证码',
      ]);
      // Every url is browser-loadable (a same-origin path), never a raw storage key.
      for (const shot of node.screenshots ?? []) {
        expect(shot.url).toContain('/storage/objects?key=');
      }
      // The single compatibility field picks the highest-signal frame: failure.
      const failure = node.screenshots?.find((shot) => shot.kind === 'failure');
      expect(node.screenshotUrl).toBe(failure?.url);
    });
  });
});
