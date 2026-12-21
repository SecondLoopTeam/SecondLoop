import { describe, expect, it } from 'vitest';
import type { CanvasStreamEvent } from '@secondloop/core';
import type { Dependencies } from './deps.js';
import { createApiRoutes } from './routes.js';
import { withDb } from '../test/run-lifecycle-support.js';

/**
 * Issue #52 stage B route contracts: freeze-list, per-node items and the sample-trial item
 * seed all read/write the real tables through the migration-created schema.
 */

function makeBus(): Dependencies['eventBus'] {
  return {
    async publish() {},
    async replayAfterSeq() {
      return [] as CanvasStreamEvent[];
    },
    async subscribe() {
      return () => {};
    },
  };
}

function depsFor(
  db: Dependencies['db'],
  onTrigger?: (params: Record<string, unknown>) => void,
): Dependencies {
  return {
    config: {
      workspaceId: 'ws-1',
      workdirRoot: '/tmp/x',
      signingSecret: 'secret',
      llm: { baseUrl: '', apiKey: '', defaultModel: '' },
      imageModel: '',
    },
    db,
    auth: { verifyRequest: async () => ({ actorId: 'operator' }) },
    eventBus: makeBus(),
    storage: {
      async getDownloadUrl(key: string) {
        return `http://storage.local/objects/${encodeURIComponent(key)}`;
      },
    },
    durableRunner: {
      runner: {
        async triggerRun(params: Record<string, unknown>) {
          onTrigger?.(params);
        },
        async sendHumanSignal() {},
        async sendSandboxResult() {},
      },
    },
    repository: {
      async transitionNodeStateCas() {
        return true;
      },
      async saveRunSnapshot() {},
      async findCachedArtifactByInputHash() {
        return null;
      },
      async recordActiveJob() {},
      async getActiveJobId() {
        return null;
      },
    },
  } as unknown as Dependencies;
}

function graphWithArtifact(stepId: string, artifactId: string, requiresApproval = false) {
  return {
    graphId: 'g-1',
    version: 1,
    blackboardSchemaVersion: 1,
    nodes: [
      {
        id: stepId,
        nodeType: 'step',
        label: 'step',
        kind: 'skill',
        executionTier: 'fast',
        skillRef: { skillId: 's', skillVersion: '1' },
        inputs: [],
        outputs: [{ slot: 'out', label: 'out', required: true, dataType: { media: 'json', cardinality: 'list' } }],
        config: {},
      },
      {
        id: artifactId,
        nodeType: 'artifact',
        label: 'out',
        dataType: { media: 'json', cardinality: 'list' },
        ...(requiresApproval ? { requiresApproval: true } : {}),
      },
    ],
    edges: [
      {
        id: 'e-out',
        source: stepId,
        target: artifactId,
        direction: 'step_to_artifact',
        slot: 'out',
        kind: 'data',
      },
    ],
  };
}

async function insertRun(
  sql: Parameters<Parameters<typeof withDb>[0]>[1],
  runId: string,
  graph: unknown,
): Promise<void> {
  const blackboard = { version: 1, contentHash: 'h', entries: {}, assetUris: {} };
  await sql`INSERT INTO runs (id, workspace_id, graph_id, graph_version, graph_snapshot, blackboard_snapshot, status)
    VALUES (${runId}, 'ws-1', 'g-1', 1, ${JSON.stringify(graph)}::jsonb, ${JSON.stringify(blackboard)}::jsonb, 'succeeded')`;
}

describe('stage B item route contracts', () => {
  it('GET /runs/:runId/nodes/:nodeId/items returns the per-item matrix', async () => {
    await withDb(async (db, sql) => {
      const runId = 'run-items';
      await insertRun(sql, runId, graphWithArtifact('s-a', 'a-out'));
      await sql`INSERT INTO run_items (run_id, node_id, item_key, lineage_id, attempt, state, variant_hash, input_hash)
        VALUES
          (${runId}, 's-a', 'e1', 'lineage:a-src', 1, 'succeeded', 'vh-1', 'ih-1'),
          (${runId}, 's-a', 'e2', 'lineage:a-src', 1, 'failed', NULL, 'ih-2')`;
      await sql`INSERT INTO artifacts (id, workspace_id, run_id, node_id, attempt, input_hash, type, summary, storage_uri, size_bytes, item_key, items, partial)
        VALUES
          (${'art-e1'}, 'ws-1', ${runId}, 'a-out', 1, 'ih-1', 'json', 'result e1', 'sl://local/a/e1.json', 5, 'e1', ${JSON.stringify([{ elementId: 'e1', title: '标题 e1' }])}::jsonb, false)`;

      const app = createApiRoutes(depsFor(db));
      const response = await app.request(
        new Request(`http://127.0.0.1/runs/${runId}/nodes/s-a/items`),
      );
      expect(response.status).toBe(200);
      const body = (await response.json()) as {
        nodeId: string;
        autoRelease: boolean;
        items: Array<{ itemKey: string; state: string; variantHash?: string; title?: string }>;
      };
      expect(body.nodeId).toBe('s-a');
      expect(body.autoRelease).toBe(true);
      expect(body.items.map((item) => item.itemKey)).toEqual(['e1', 'e2']);
      expect(body.items.find((item) => item.itemKey === 'e1')?.state).toBe('succeeded');
      expect(body.items.find((item) => item.itemKey === 'e1')?.title).toBe('标题 e1');
      expect(body.items.find((item) => item.itemKey === 'e2')?.state).toBe('failed');
    });
  });

  it('POST /runs/:runId/nodes/:nodeId/sample-trial starts a single-item child run', async () => {
    await withDb(async (db, sql) => {
      const runId = 'run-sample-trial';
      await insertRun(sql, runId, graphWithArtifact('s-a', 'a-out'));
      const triggered: Array<Record<string, unknown>> = [];
      const app = createApiRoutes(depsFor(db, (params) => triggered.push(params)));

      const response = await app.request(
        new Request(`http://127.0.0.1/runs/${runId}/nodes/s-a/sample-trial`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ itemKey: 'e1', patch: { config: { tone: 'cool' } } }),
        }),
      );
      expect(response.status).toBe(201);
      const body = (await response.json()) as { runId: string };
      expect(triggered).toHaveLength(1);
      const params = triggered[0]!;
      expect(params['baseRunId']).toBe(runId);
      expect(params['startNodeIds']).toEqual(['s-a']);
      expect(params['trialScope']).toEqual({ mode: 'specific', itemKeys: ['e1'] });
      expect(params['itemSeedKeys']).toEqual(['e1']);
      const graph = params['graphSnapshot'] as {
        nodes: Array<{ id: string; config?: Record<string, unknown> }>;
      };
      expect(graph.nodes.find((node) => node.id === 's-a')?.config?.['tone']).toBe('cool');
      expect(body.runId).not.toBe(runId);
    });
  });

  it('POST /runs/:runId/freeze-list copies a produced list as test data', async () => {
    await withDb(async (db, sql) => {
      const runId = 'run-freeze';
      const graph = { ...graphWithArtifact('s-a', 'a-mid'), graphId: 'g-1' };
      await insertRun(sql, runId, graph);
      await sql`INSERT INTO artifacts (id, workspace_id, run_id, node_id, attempt, input_hash, type, summary, storage_uri, size_bytes, item_key, items)
        VALUES (${'agg-1'}, 'ws-1', ${runId}, 'a-mid', 1, 'agg-hash', 'json', '2 items', 'sl://local/agg.json', 20, '', ${JSON.stringify([{ elementId: 'e1' }, { elementId: 'e2' }])}::jsonb)`;

      const app = createApiRoutes(depsFor(db));
      const response = await app.request(
        new Request(`http://127.0.0.1/runs/${runId}/freeze-list`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ nodeId: 'a-mid' }),
        }),
      );
      expect(response.status).toBe(201);
      const body = (await response.json()) as {
        frozenListId: string;
        nodeId: string;
        count: number;
      };
      expect(body.nodeId).toBe('a-mid');
      expect(body.count).toBe(2);
      const frozen = await sql`SELECT source_node_id, item_count FROM frozen_lists WHERE id = ${body.frozenListId}`;
      expect(frozen[0]?.source_node_id).toBe('a-mid');
      expect(frozen[0]?.item_count).toBe(2);
    });
  });
});
