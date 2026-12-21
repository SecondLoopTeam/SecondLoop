import { describe, expect, it } from 'vitest';
import {
  GraphInterpreter,
  type ArtifactEnvelope,
  type CanvasStreamEvent,
  type GraphIR,
  type NodeExecutionContext,
  type RecordRunItemParams,
  type RepositoryPort,
} from '@secondloop/core';
import type { Dependencies } from './deps.js';
import { createApiRoutes } from './routes.js';
import { loadAutoReleaseNodes, loadExistingArtifacts } from './run-function.js';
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
  onSignal?: (
    runId: string,
    nodeId: string,
    attempt: number,
    decision: Record<string, unknown>,
    itemKey?: string,
  ) => void,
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
      // Per-item adjust writes the edited body to the object store (review P0-2), so the stub
      // has to accept it or the route 500s. The map doubles as the assertion surface.
      async putObject(key: string, body: ArrayBuffer | ReadableStream, _contentType: string) {
        const bytes =
          body instanceof ArrayBuffer
            ? new Uint8Array(body)
            : new Uint8Array(await new Response(body).arrayBuffer());
        writtenObjects.set(key, Buffer.from(bytes).toString('utf8'));
        return `sl://local/${key}`;
      },
      async readObject(key: string) {
        const text = writtenObjects.get(key);
        if (text === undefined) throw new Error(`missing object: ${key}`);
        return new TextEncoder().encode(text).buffer as ArrayBuffer;
      },
    },
    durableRunner: {
      runner: {
        async triggerRun(params: Record<string, unknown>) {
          onTrigger?.(params);
        },
        async sendHumanSignal(
          runId: string,
          nodeId: string,
          attempt: number,
          decision: Record<string, unknown>,
          itemKey?: string,
        ) {
          onSignal?.(runId, nodeId, attempt, decision, itemKey);
        },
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

function graphWithElementStep(requiresApproval = false): Record<string, unknown> {
  const listType = {
    media: 'json',
    cardinality: 'list',
    elementType: { media: 'json', cardinality: 'single' },
  };
  const singleType = { media: 'json', cardinality: 'single' };
  return {
    graphId: 'g-1',
    version: 1,
    blackboardSchemaVersion: 1,
    nodes: [
      {
        id: 'a-src',
        nodeType: 'artifact',
        label: 'source list',
        dataType: listType,
      },
      {
        id: 's-a',
        nodeType: 'step',
        label: 'step',
        kind: 'skill',
        executionTier: 'fast',
        skillRef: { skillId: 's', skillVersion: '1' },
        inputs: [{ slot: 'item', label: 'item', required: true, dataType: singleType }],
        outputs: [{ slot: 'out', label: 'out', required: true, dataType: listType }],
        config: {},
      },
      {
        id: 'a-out',
        nodeType: 'artifact',
        label: 'out',
        dataType: listType,
        ...(requiresApproval ? { requiresApproval: true } : {}),
      },
    ],
    edges: [
      {
        id: 'e-src-a',
        source: 'a-src',
        target: 's-a',
        direction: 'artifact_to_step',
        slot: 'item',
        kind: 'data',
        fanout: 'element',
      },
      {
        id: 'e-a-out',
        source: 's-a',
        target: 'a-out',
        direction: 'step_to_artifact',
        slot: 'out',
        kind: 'data',
      },
    ],
  };
}

function itemRepo(): RepositoryPort & {
  items: Array<{ nodeId: string; itemKey: string; state: string }>;
} {
  const items: Array<{ nodeId: string; itemKey: string; state: string }> = [];
  return {
    items,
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
    async recordRunItem(params: RecordRunItemParams) {
      const existing = items.find(
        (entry) =>
          entry.nodeId === params.nodeId &&
          entry.itemKey === params.itemKey &&
          entry.state !== 'running',
      );
      const next = { nodeId: params.nodeId, itemKey: params.itemKey, state: params.state };
      if (existing === undefined) items.push(next);
      else existing.state = params.state;
    },
    async listRunItems(runId: string) {
      return items.map((entry) => ({
        runId,
        nodeId: entry.nodeId,
        itemKey: entry.itemKey,
        lineageId: null,
        attempt: 1,
        state: entry.state,
        variantHash: null,
        inputHash: null,
        error: null,
      }));
    },
  } as unknown as RepositoryPort & {
    items: Array<{ nodeId: string; itemKey: string; state: string }>;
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
        items: Array<{
          itemKey: string;
          state: string;
          variantHash?: string;
          title?: string;
          preview?: { kind: string; text?: string };
          lineageId?: string;
        }>;
      };
      expect(body.nodeId).toBe('s-a');
      expect(body.autoRelease).toBe(true);
      expect(body.items.map((item) => item.itemKey)).toEqual(['e1', 'e2']);
      expect(body.items.find((item) => item.itemKey === 'e1')?.state).toBe('succeeded');
      expect(body.items.find((item) => item.itemKey === 'e1')?.title).toBe('标题 e1');
      // The run's lineage grouping is what the canvas rides on to link 并发1 ↔ 并发2.
      expect(body.items.find((item) => item.itemKey === 'e1')?.lineageId).toBe('lineage:a-src');
      expect(body.items.find((item) => item.itemKey === 'e2')?.state).toBe('failed');
      // No previewMeta and no stored object: the row summary is still a displayable preview.
      expect(body.items.find((item) => item.itemKey === 'e1')?.preview).toEqual({
        kind: 'text',
        text: 'result e1',
      });
    });
  });

  it('GET /runs/:runId/nodes/:nodeId/items returns a real preview for a succeeded trial item and the error for a failed one', async () => {
    await withDb(async (db, sql) => {
      const runId = 'run-trial-preview';
      await insertRun(sql, runId, graphWithArtifact('s-a', 'a-out'));
      await sql`INSERT INTO run_items (run_id, node_id, item_key, lineage_id, attempt, state, error)
        VALUES
          (${runId}, 's-a', 'e2', 'lineage:a-src', 1, 'succeeded', NULL),
          (${runId}, 's-a', 'e3', 'lineage:a-src', 1, 'failed', '模型服务超时')`;
      await sql`INSERT INTO artifacts (id, workspace_id, run_id, node_id, attempt, input_hash, type, summary, storage_uri, size_bytes, item_key, items, preview_meta)
        VALUES
          (${'art-trial-e2'}, 'ws-1', ${runId}, 'a-out', 1, 'ih-e2', 'markdown', '改后正文摘要', 'sl://local/trial/e2.md', 12, 'e2', ${JSON.stringify([{ elementId: 'e2', title: '标题 e2' }])}::jsonb, ${JSON.stringify({ text: '真实改后预览正文' })}::jsonb)`;

      const app = createApiRoutes(depsFor(db));
      const response = await app.request(
        new Request(`http://127.0.0.1/runs/${runId}/nodes/s-a/items`),
      );
      expect(response.status).toBe(200);
      const body = (await response.json()) as {
        items: Array<{
          itemKey: string;
          state: string;
          error?: string;
          preview?: { kind: string; text?: string };
        }>;
      };
      const succeeded = body.items.find((item) => item.itemKey === 'e2');
      expect(succeeded?.state).toBe('succeeded');
      expect(succeeded?.preview).toEqual({ kind: 'text', text: '真实改后预览正文' });
      const failed = body.items.find((item) => item.itemKey === 'e3');
      expect(failed?.state).toBe('failed');
      expect(failed?.error).toBe('模型服务超时');
      expect(failed?.preview).toBeUndefined();
    });
  });

  it('GET items resolves the cached artifact preview for a repeated cache-hit trial', async () => {
    await withDb(async (db, sql) => {
      const firstRunId = 'run-trial-first';
      const secondRunId = 'run-trial-second';
      const graph = graphWithArtifact('s-a', 'a-out');
      await insertRun(sql, firstRunId, graph);
      await insertRun(sql, secondRunId, graph);
      // The first trial produced the item artifact; the second hit the cache and only wrote
      // its run_items row with the same input hash.
      await sql`INSERT INTO artifacts (id, workspace_id, run_id, node_id, attempt, input_hash, type, summary, storage_uri, size_bytes, item_key, preview_meta)
        VALUES ('art-first-v01', 'ws-1', ${firstRunId}, 'a-out', 1, 'ih-trial-v01', 'markdown', '改后摘要', 'sl://local/trial/v01.md', 12, 'v01', ${JSON.stringify({ text: '真实改后正文' })}::jsonb)`;
      await sql`INSERT INTO run_items (run_id, node_id, item_key, lineage_id, attempt, state, input_hash)
        VALUES
          (${firstRunId}, 's-a', 'v01', 'lineage:a-src', 1, 'succeeded', 'ih-trial-v01'),
          (${secondRunId}, 's-a', 'v01', 'lineage:a-src', 1, 'succeeded', 'ih-trial-v01')`;

      const app = createApiRoutes(depsFor(db));
      for (const runId of [firstRunId, secondRunId]) {
        const response = await app.request(
          new Request(`http://127.0.0.1/runs/${runId}/nodes/s-a/items`),
        );
        expect(response.status).toBe(200);
        const body = (await response.json()) as {
          items: Array<{ itemKey: string; state: string; preview?: { kind: string; text?: string } }>;
        };
        expect(body.items).toHaveLength(1);
        expect(body.items[0]).toMatchObject({
          itemKey: 'v01',
          state: 'succeeded',
          preview: { kind: 'text', text: '真实改后正文' },
        });
      }
    });
  });

  it('sample-trial on a requiresApproval step auto-releases the target item and returns preview', async () => {
    await withDb(async (db, sql) => {
      const runId = 'run-trial-approval';
      const graph = { ...graphWithElementStep(true), graphId: 'g-1' };
      await insertRun(sql, runId, graph);
      await sql`INSERT INTO artifacts (id, workspace_id, run_id, node_id, attempt, input_hash, type, summary, storage_uri, size_bytes, item_key, items)
        VALUES ('src-art-approval', 'ws-1', ${runId}, 'a-src', 1, 'src-hash', 'json', '1 item', 'sl://local/src.json', 10, '', ${JSON.stringify([{ elementId: 'e1', title: 'one' }])}::jsonb)`;
      const triggered: Array<Record<string, unknown>> = [];
      const app = createApiRoutes(depsFor(db, (params) => triggered.push(params)));
      const response = await app.request(
        new Request(`http://127.0.0.1/runs/${runId}/nodes/s-a/sample-trial`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ itemKey: 'e1' }),
        }),
      );
      expect(response.status).toBe(201);
      const body = (await response.json()) as { runId: string };
      const autoRelease = await sql`SELECT enabled FROM run_node_auto_release WHERE run_id = ${body.runId} AND node_id = 's-a'`;
      expect(autoRelease[0]?.enabled).toBe(true);
      await insertRun(sql, body.runId, graph);

      const deps = depsFor(db);
      const seedArtifacts = await loadExistingArtifacts(deps, body.runId, runId);
      const autoReleaseNodes = await loadAutoReleaseNodes(
        deps,
        body.runId,
        graph as unknown as GraphIR,
      );
      expect([...autoReleaseNodes]).toEqual(['s-a']);
      const repository = itemRepo();
      const approvalCalls: string[] = [];
      const interpreter = new GraphInterpreter({
        sandbox: {
          async dispatchSkillJob() {
            return { jobId: 'unused' };
          },
          async steerRunningJob() {},
          async abortJob() {},
          async killJob() {},
        },
        eventBus: makeBus(),
        repository,
      });
      const result = await interpreter.run({
        runId: body.runId,
        graph: triggered[0]?.['graphSnapshot'] as unknown as GraphIR,
        blackboard: { version: 1, contentHash: 'h', entries: {}, assetUris: {} },
        workspaceId: 'ws-1',
        seedArtifacts,
        startNodeIds: ['s-a'],
        scope: 'single',
        trialScope: { mode: 'specific', itemKeys: ['e1'] },
        itemSeedKeys: ['e1'],
        autoReleaseNodes,
        requestApproval: async (request) => {
          approvalCalls.push(request.nodeId);
          return null;
        },
        executeNode: async (context) => {
          const itemKey = context.itemKey ?? '';
          return {
            status: 'succeeded',
            artifact: {
              artifactId: `item-${itemKey}`,
              runId: context.runId,
              nodeId: context.outputArtifact.id,
              attempt: context.attempt,
              inputHash: context.planned.inputHash,
              type: 'markdown',
              summary: 'requiresApproval 试跑正文',
              storageUri: `sl://local/${itemKey}.md`,
              sizeBytes: 12,
              itemKey,
              previewMeta: { text: 'requiresApproval 试跑正文' },
            },
          };
        },
      });
      expect(result.status).toBe('succeeded');
      expect(approvalCalls).toEqual([]);
      const itemRecord = result.runItems?.find((entry) => entry.itemKey === 'e1');
      expect(itemRecord?.state).toBe('succeeded');
      const itemArtifact = result.itemArtifacts?.get('a-out#e1');
      expect(itemArtifact?.previewMeta).toEqual({ text: 'requiresApproval 试跑正文' });
      await sql`INSERT INTO run_items (run_id, node_id, item_key, lineage_id, attempt, state, input_hash)
        VALUES (${body.runId}, 's-a', 'e1', 'lineage:a-src', 1, 'succeeded', ${itemRecord?.inputHash ?? null})`;
      await sql`INSERT INTO artifacts (id, workspace_id, run_id, node_id, attempt, input_hash, type, summary, storage_uri, size_bytes, item_key, items, preview_meta)
        VALUES ('art-trial-approval-e1', 'ws-1', ${body.runId}, 'a-out', 1, ${itemArtifact?.inputHash ?? 'ih'}, 'markdown', 'requiresApproval 试跑正文', 'sl://local/e1.md', 12, 'e1', ${JSON.stringify([{ elementId: 'e1' }])}::jsonb, ${JSON.stringify(itemArtifact?.previewMeta ?? {})}::jsonb)`;
      const itemsRes = await app.request(
        new Request(`http://127.0.0.1/runs/${body.runId}/nodes/s-a/items`),
      );
      expect(itemsRes.status).toBe(200);
      const itemsBody = (await itemsRes.json()) as {
        autoRelease: boolean;
        items: Array<{ itemKey: string; state: string; preview?: { kind: string; text?: string } }>;
      };
      expect(itemsBody.autoRelease).toBe(true);
      expect(itemsBody.items[0]).toMatchObject({
        itemKey: 'e1',
        state: 'succeeded',
        preview: { kind: 'text', text: 'requiresApproval 试跑正文' },
      });
    });
  });

  it('GET /runs/:runId returns the frozen trial scope so the badge survives a refresh', async () => {
    await withDb(async (db, sql) => {
      const graph = graphWithArtifact('s-a', 'a-out');
      const blackboard = { version: 1, contentHash: 'h', entries: {}, assetUris: {} };
      const trialRunId = 'run-trial';
      const plainRunId = 'run-plain';
      await sql`INSERT INTO runs (id, workspace_id, graph_id, graph_version, graph_snapshot, blackboard_snapshot, status, trial_scope)
        VALUES (${trialRunId}, 'ws-1', 'g-1', 1, ${JSON.stringify(graph)}::jsonb, ${JSON.stringify(blackboard)}::jsonb, 'succeeded', ${JSON.stringify({ mode: 'firstN', n: 2 })}::jsonb)`;
      await sql`INSERT INTO runs (id, workspace_id, graph_id, graph_version, graph_snapshot, blackboard_snapshot, status)
        VALUES (${plainRunId}, 'ws-1', 'g-1', 1, ${JSON.stringify(graph)}::jsonb, ${JSON.stringify(blackboard)}::jsonb, 'succeeded')`;

      const app = createApiRoutes(depsFor(db));

      const trialRes = await app.request(new Request(`http://127.0.0.1/runs/${trialRunId}`));
      expect(trialRes.status).toBe(200);
      const trialBody = (await trialRes.json()) as { trialScope?: { mode: string; n?: number } };
      expect(trialBody.trialScope).toEqual({ mode: 'firstN', n: 2 });

      const plainRes = await app.request(new Request(`http://127.0.0.1/runs/${plainRunId}`));
      expect(plainRes.status).toBe(200);
      const plainBody = (await plainRes.json()) as { trialScope?: unknown };
      expect(plainBody.trialScope).toBeUndefined();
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

  it('GET /workflows/:graphId/frozen-lists lists workspace-scoped frozen lists for the workflow', async () => {
    await withDb(async (db, sql) => {
      const runId = 'run-frozen-list';
      const graph = { ...graphWithElementStep(), graphId: 'g-1' };
      await insertRun(sql, runId, graph);
      const artifact = {
        artifactId: 'frozen-art',
        runId,
        nodeId: 'a-src',
        attempt: 1,
        inputHash: 'h',
        type: 'json',
        summary: '2 items',
        storageUri: 'sl://local/x.json',
        sizeBytes: 10,
        items: [{ elementId: 'e1' }, { elementId: 'e2' }],
      };
      await sql`INSERT INTO frozen_lists (id, workspace_id, source_run_id, source_node_id, artifact, item_count)
        VALUES ('frozen-1', 'ws-1', ${runId}, 'a-src', ${JSON.stringify(artifact)}::jsonb, 2)`;
      // A frozen list whose source run belongs to another graph must not leak in.
      const otherRun = 'run-other-graph';
      await sql`INSERT INTO runs (id, workspace_id, graph_id, graph_version, graph_snapshot, blackboard_snapshot, status)
        VALUES (${otherRun}, 'ws-1', 'g-2', 1, ${JSON.stringify(graph)}::jsonb, '{"version":1,"contentHash":"h","entries":{},"assetUris":{}}'::jsonb, 'succeeded')`;
      await sql`INSERT INTO frozen_lists (id, workspace_id, source_run_id, source_node_id, artifact, item_count)
        VALUES ('frozen-2', 'ws-1', ${otherRun}, 'a-src', ${JSON.stringify(artifact)}::jsonb, 2)`;

      const app = createApiRoutes(depsFor(db));
      const res = await app.request(new Request('http://127.0.0.1/workflows/g-1/frozen-lists'));
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        lists: Array<{
          id: string;
          frozenListId: string;
          graphId: string;
          nodeId: string;
          count: number;
          sourceRunId: string;
          createdAt: string;
        }>;
      };
      expect(body.lists).toHaveLength(1);
      expect(body.lists[0]).toMatchObject({
        id: 'frozen-1',
        frozenListId: 'frozen-1',
        graphId: 'g-1',
        nodeId: 'a-src',
        count: 2,
        sourceRunId: runId,
      });
      expect(typeof body.lists[0]?.createdAt).toBe('string');
    });
  });

  it('sample-trial executes the selected item from the base run upstream list (1 succeeded run_item)', async () => {
    await withDb(async (db, sql) => {
      const runId = 'run-trial-upstream';
      const graph = { ...graphWithElementStep(), graphId: 'g-1' };
      await insertRun(sql, runId, graph);
      await sql`INSERT INTO artifacts (id, workspace_id, run_id, node_id, attempt, input_hash, type, summary, storage_uri, size_bytes, item_key, items)
        VALUES ('src-art', 'ws-1', ${runId}, 'a-src', 1, 'src-hash', 'json', '2 items', 'sl://local/src.json', 10, '', ${JSON.stringify([{ elementId: 'e1', title: 'one' }, { elementId: 'e2', title: 'two' }])}::jsonb)`;
      const triggered: Array<Record<string, unknown>> = [];
      const app = createApiRoutes(depsFor(db, (params) => triggered.push(params)));
      const response = await app.request(
        new Request(`http://127.0.0.1/runs/${runId}/nodes/s-a/sample-trial`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ itemKey: 'e2' }),
        }),
      );
      expect(response.status).toBe(201);
      const body = (await response.json()) as { runId: string };
      expect(triggered).toHaveLength(1);
      const params = triggered[0]!;
      expect(params['startNodeIds']).toEqual(['s-a']);
      expect(params['trialScope']).toEqual({ mode: 'specific', itemKeys: ['e2'] });
      expect(params['itemSeedKeys']).toEqual(['e2']);
      expect(params['frozenLists']).toBeUndefined();

      const seedArtifacts = await loadExistingArtifacts(depsFor(db), body.runId, runId);
      expect(seedArtifacts.get('a-src')?.items?.map((item) => item.elementId)).toEqual([
        'e1',
        'e2',
      ]);
      const repository = itemRepo();
      const calls: string[] = [];
      const interpreter = new GraphInterpreter({
        sandbox: {
          async dispatchSkillJob() {
            return { jobId: 'unused' };
          },
          async steerRunningJob() {},
          async abortJob() {},
          async killJob() {},
        },
        eventBus: makeBus(),
        repository,
      });
      const executeNode = async (context: NodeExecutionContext) => {
        calls.push(`${context.planned.node.id}#${context.itemKey ?? ''}`);
        const itemKey = context.itemKey ?? '';
        const artifact: ArtifactEnvelope = {
          artifactId: `item-${itemKey}`,
          runId: context.runId,
          nodeId: context.outputArtifact.id,
          attempt: context.attempt,
          inputHash: context.planned.inputHash,
          type: 'json',
          summary: `result-${itemKey}`,
          storageUri: `sl://local/${itemKey}.json`,
          sizeBytes: 5,
          itemKey,
        };
        return { status: 'succeeded' as const, artifact };
      };
      const result = await interpreter.run({
        runId: body.runId,
        graph: params['graphSnapshot'] as unknown as GraphIR,
        blackboard: { version: 1, contentHash: 'h', entries: {}, assetUris: {} },
        workspaceId: 'ws-1',
        seedArtifacts,
        startNodeIds: ['s-a'],
        scope: 'single',
        trialScope: { mode: 'specific', itemKeys: ['e2'] },
        itemSeedKeys: ['e2'],
        executeNode,
      });
      expect(result.status).toBe('succeeded');
      expect(calls).toEqual(['s-a#e2']);
      expect(repository.items.filter((entry) => entry.state === 'succeeded')).toEqual([
        { nodeId: 's-a', itemKey: 'e2', state: 'succeeded' },
      ]);
    });
  });

  it('sample-trial derives the upstream item from the base run output list when the source artifact is missing', async () => {
    await withDb(async (db, sql) => {
      const runId = 'run-trial-derived';
      const graph = { ...graphWithElementStep(), graphId: 'g-1' };
      await insertRun(sql, runId, graph);
      await sql`INSERT INTO artifacts (id, workspace_id, run_id, node_id, attempt, input_hash, type, summary, storage_uri, size_bytes, item_key, items)
        VALUES ('out-art', 'ws-1', ${runId}, 'a-out', 1, 'out-hash', 'json', '2 items', 'sl://local/out.json', 10, '', ${JSON.stringify([{ elementId: 'e1', title: 'one' }, { elementId: 'e2', title: 'two' }])}::jsonb)`;
      const triggered: Array<Record<string, unknown>> = [];
      const app = createApiRoutes(depsFor(db, (params) => triggered.push(params)));
      const response = await app.request(
        new Request(`http://127.0.0.1/runs/${runId}/nodes/s-a/sample-trial`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ itemKey: 'e1' }),
        }),
      );
      expect(response.status).toBe(201);
      const body = (await response.json()) as { runId: string };
      const frozenRefs = triggered[0]?.['frozenLists'] as Record<string, string> | undefined;
      expect(Object.keys(frozenRefs ?? {})).toEqual(['a-src']);
      const frozenId = frozenRefs?.['a-src'];
      expect(frozenId).toBeTypeOf('string');
      const frozen = await sql`SELECT artifact, item_count FROM frozen_lists WHERE id = ${frozenId!}`;
      expect(frozen[0]?.item_count).toBe(2);
      const frozenArtifact = frozen[0]?.artifact as ArtifactEnvelope;
      expect(frozenArtifact.items?.map((item) => item.elementId)).toEqual(['e1', 'e2']);

      // The child run consumes the frozen derived list exactly as the run function does.
      const repository = itemRepo();
      const calls: string[] = [];
      const interpreter = new GraphInterpreter({
        sandbox: {
          async dispatchSkillJob() {
            return { jobId: 'unused' };
          },
          async steerRunningJob() {},
          async abortJob() {},
          async killJob() {},
        },
        eventBus: makeBus(),
        repository,
      });
      const result = await interpreter.run({
        runId: body.runId,
        graph: triggered[0]?.['graphSnapshot'] as unknown as GraphIR,
        blackboard: { version: 1, contentHash: 'h', entries: {}, assetUris: {} },
        workspaceId: 'ws-1',
        startNodeIds: ['s-a'],
        scope: 'single',
        trialScope: { mode: 'specific', itemKeys: ['e1'] },
        itemSeedKeys: ['e1'],
        frozenLists: new Map([['a-src', frozenArtifact]]),
        executeNode: async (context) => {
          calls.push(`${context.planned.node.id}#${context.itemKey ?? ''}`);
          return {
            status: 'succeeded',
            artifact: {
              artifactId: 'item-e1',
              runId: context.runId,
              nodeId: context.outputArtifact.id,
              attempt: context.attempt,
              inputHash: context.planned.inputHash,
              type: 'json',
              summary: 'result-e1',
              storageUri: 'sl://local/e1.json',
              sizeBytes: 5,
              itemKey: 'e1',
            },
          };
        },
      });
      expect(result.status).toBe('succeeded');
      expect(calls).toEqual(['s-a#e1']);
      expect(repository.items.find((entry) => entry.state === 'succeeded')).toEqual({
        nodeId: 's-a',
        itemKey: 'e1',
        state: 'succeeded',
      });
    });
  });

  it('sample-trial returns an explicit error when no upstream list or item data exists', async () => {
    await withDb(async (db, sql) => {
      const runId = 'run-trial-missing';
      const graph = { ...graphWithElementStep(), graphId: 'g-1' };
      await insertRun(sql, runId, graph);
      const triggered: Array<Record<string, unknown>> = [];
      const app = createApiRoutes(depsFor(db, (params) => triggered.push(params)));
      const response = await app.request(
        new Request(`http://127.0.0.1/runs/${runId}/nodes/s-a/sample-trial`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ itemKey: 'e1' }),
        }),
      );
      expect(response.status).toBe(400);
      const body = (await response.json()) as { error: string };
      expect(body.error).toContain('upstream list a-src for item e1 is unavailable');
      expect(triggered).toHaveLength(0);
    });
  });
});

/** Objects the per-item adjust path wrote, keyed by their storage key. */
const writtenObjects = new Map<string, string>();

describe('stage B per-item review protocol (WP-B3)', () => {
  async function insertItem(
    sql: Parameters<Parameters<typeof withDb>[0]>[1],
    runId: string,
    itemKey: string,
    state: string,
    attempt = 1,
  ): Promise<void> {
    await sql`INSERT INTO run_items (run_id, node_id, item_key, attempt, state)
      VALUES (${runId}, 's-a', ${itemKey}, ${attempt}, ${state})`;
  }

  it('POST item approval adopt sends an item-scoped approve signal', async () => {
    await withDb(async (db, sql) => {
      const runId = 'run-item-adopt';
      await insertRun(sql, runId, graphWithArtifact('s-a', 'a-out', true));
      await insertItem(sql, runId, 'e1', 'awaiting_approval');
      const signals: Array<{ nodeId: string; itemKey?: string; decision: unknown }> = [];
      const app = createApiRoutes(
        depsFor(db, undefined, (run, nodeId, attempt, decision, itemKey) =>
          signals.push({ nodeId, itemKey, decision }),
        ),
      );
      const res = await app.request(
        new Request(`http://127.0.0.1/runs/${runId}/nodes/s-a/items/e1/approval`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ action: 'adopt' }),
        }),
      );
      expect(res.status).toBe(200);
      expect(signals).toHaveLength(1);
      expect(signals[0]?.nodeId).toBe('a-out');
      expect(signals[0]?.itemKey).toBe('e1');
      expect(signals[0]?.decision).toMatchObject({ decision: 'approve' });
      const row = await sql`SELECT state FROM run_items WHERE run_id=${runId} AND node_id='s-a' AND item_key='e1'`;
      expect(row[0]?.state).toBe('approved');
    });
  });

  it('POST item approval adjust writes a manual artifact scoped to the item', async () => {
    await withDb(async (db, sql) => {
      const runId = 'run-item-adjust';
      await insertRun(sql, runId, graphWithArtifact('s-a', 'a-out', true));
      await insertItem(sql, runId, 'e1', 'awaiting_approval');
      await sql`INSERT INTO artifacts (id, workspace_id, run_id, node_id, attempt, input_hash, type, summary, storage_uri, size_bytes, item_key)
        VALUES ('ai-e1', 'ws-1', ${runId}, 'a-out', 1, 'ih-e1', 'text', 'original', 'sl://local/a/e1.txt', 5, 'e1')`;
      const app = createApiRoutes(depsFor(db));
      const res = await app.request(
        new Request(`http://127.0.0.1/runs/${runId}/nodes/s-a/items/e1/approval`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ action: 'adjust', editedContent: 'edited body' }),
        }),
      );
      expect(res.status).toBe(200);
      const manual = await sql`SELECT summary, origin, item_key, storage_uri, size_bytes FROM artifacts WHERE run_id=${runId} AND node_id='a-out' AND item_key='e1' AND origin='manual'`;
      expect(manual).toHaveLength(1);
      expect(manual[0]?.summary).toBe('edited body');
      // Issue #52 stage B review P0-2: the edit must be its own stored object, not the AI
      // row's URI — every downstream tier reads the body through `storageUri`.
      expect(manual[0]?.storage_uri).not.toBe('sl://local/a/e1.txt');
      expect(Number(manual[0]?.size_bytes)).toBe(Buffer.byteLength('edited body', 'utf8'));
      const storedKey = String(manual[0]?.storage_uri).slice('sl://local/'.length);
      expect(writtenObjects.get(storedKey)).toBe('edited body');
    });
  });

  it('POST item approval reject leaves the state to the durable layer', async () => {
    await withDb(async (db, sql) => {
      const runId = 'run-item-reject-state';
      await insertRun(sql, runId, graphWithArtifact('s-a', 'a-out', true));
      await insertItem(sql, runId, 'e1', 'awaiting_approval');
      const app = createApiRoutes(
        depsFor(db, undefined, () => undefined),
      );
      const res = await app.request(
        new Request(`http://127.0.0.1/runs/${runId}/nodes/s-a/items/e1/approval`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ action: 'reject', instruction: 'shorter' }),
        }),
      );
      expect(res.status).toBe(200);
      // A route-written `rejected` row was read back by the replay guard before the retry, so
      // the retry never ran (P0-1). The durable layer owns this transition now.
      const row = await sql`SELECT state FROM run_items WHERE run_id=${runId} AND node_id='s-a' AND item_key='e1'`;
      expect(row[0]?.state).toBe('awaiting_approval');
    });
  });

  it('POST item approval reject passes the correction instruction', async () => {
    await withDb(async (db, sql) => {
      const runId = 'run-item-reject';
      await insertRun(sql, runId, graphWithArtifact('s-a', 'a-out', true));
      await insertItem(sql, runId, 'e1', 'awaiting_approval');
      const decisions: Array<Record<string, unknown> & { itemKey?: string }> = [];
      const app = createApiRoutes(
        depsFor(db, undefined, (_run, _node, _attempt, decision, itemKey) =>
          decisions.push({ ...decision, itemKey }),
        ),
      );
      const res = await app.request(
        new Request(`http://127.0.0.1/runs/${runId}/nodes/s-a/items/e1/approval`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ action: 'reject', instruction: 'shorter' }),
        }),
      );
      expect(res.status).toBe(200);
      expect(decisions[0]).toMatchObject({
        decision: 'reject',
        revisionInstruction: 'shorter',
        itemKey: 'e1',
      });
    });
  });

  it('POST batch approval adopts every awaiting item', async () => {
    await withDb(async (db, sql) => {
      const runId = 'run-item-batch';
      await insertRun(sql, runId, graphWithArtifact('s-a', 'a-out', true));
      await insertItem(sql, runId, 'e1', 'awaiting_approval');
      await insertItem(sql, runId, 'e2', 'awaiting_approval');
      await insertItem(sql, runId, 'e3', 'approved');
      const keys: string[] = [];
      const app = createApiRoutes(
        depsFor(db, undefined, (_run, _node, _attempt, _decision, itemKey) => {
          if (itemKey !== undefined) keys.push(itemKey);
        }),
      );
      const res = await app.request(
        new Request(`http://127.0.0.1/runs/${runId}/nodes/s-a/items/batch-approval`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ action: 'adopt' }),
        }),
      );
      expect(res.status).toBe(200);
      expect(keys.sort()).toEqual(['e1', 'e2']);
      const approved = await sql`SELECT state FROM run_items WHERE run_id=${runId} AND node_id='s-a' ORDER BY item_key`;
      expect(approved.map((row) => row.state)).toEqual(['approved', 'approved', 'approved']);
    });
  });

  it('PUT auto-release persists and GET items reflects it', async () => {
    await withDb(async (db, sql) => {
      const runId = 'run-auto-release';
      await insertRun(sql, runId, graphWithArtifact('s-a', 'a-out', true));
      await insertItem(sql, runId, 'e1', 'awaiting_approval');
      const app = createApiRoutes(depsFor(db));

      const put = await app.request(
        new Request(`http://127.0.0.1/runs/${runId}/nodes/s-a/auto-release`, {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ enabled: true }),
        }),
      );
      expect(put.status).toBe(200);
      const saved = await sql`SELECT enabled FROM run_node_auto_release WHERE run_id=${runId} AND node_id='s-a'`;
      expect(saved[0]?.enabled).toBe(true);

      const get = await app.request(
        new Request(`http://127.0.0.1/runs/${runId}/nodes/s-a/items`),
      );
      const body = (await get.json()) as { autoRelease: boolean };
      expect(body.autoRelease).toBe(true);
    });
  });

  it('POST retry-failed triggers a seeded child run for the failed items only', async () => {
    await withDb(async (db, sql) => {
      const runId = 'run-retry-failed';
      await insertRun(sql, runId, graphWithArtifact('s-a', 'a-out', true));
      await insertItem(sql, runId, 'e1', 'approved');
      await insertItem(sql, runId, 'e2', 'failed');
      await insertItem(sql, runId, 'e3', 'excluded');
      const triggered: Array<Record<string, unknown>> = [];
      const app = createApiRoutes(depsFor(db, (params) => triggered.push(params)));

      const res = await app.request(
        new Request(`http://127.0.0.1/runs/${runId}/nodes/s-a/items/retry-failed`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({}),
        }),
      );
      expect(res.status).toBe(201);
      const body = (await res.json()) as { runId: string; itemKeys: string[] };
      expect(body.itemKeys).toEqual(['e2']);
      expect(triggered).toHaveLength(1);
      expect(triggered[0]).toMatchObject({
        baseRunId: runId,
        startNodeIds: ['s-a'],
        itemSeedKeys: ['e2'],
        scope: 'downstream',
      });
      expect(triggered[0]?.['runId']).not.toBe(runId);
    });
  });

  it('answers 404 for a run in another workspace', async () => {
    await withDb(async (db, sql) => {
      const runId = 'run-other-ws';
      await sql`INSERT INTO runs (id, workspace_id, graph_id, graph_version, graph_snapshot, blackboard_snapshot, status)
        VALUES (${runId}, 'ws-other', 'g-1', 1, ${JSON.stringify(graphWithArtifact('s-a', 'a-out', true))}::jsonb, ${JSON.stringify({ version: 1, contentHash: 'h', entries: {}, assetUris: {} })}::jsonb, 'succeeded')`;
      const app = createApiRoutes(depsFor(db));
      const res = await app.request(
        new Request(`http://127.0.0.1/runs/${runId}/nodes/s-a/items/e1/approval`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ action: 'adopt' }),
        }),
      );
      expect(res.status).toBe(404);
    });
  });
});

describe('hot-inheritance status route (Issue #52 stage B, WP-B4)', () => {
  it('GET /runs/:runId/nodes/:nodeId/evolution-status reports the applied version and the queue', async () => {
    await withDb(async (db, sql) => {
      const runId = 'run-evolve-status';
      const graph = graphWithArtifact('s-a', 'a-out');
      await insertRun(sql, runId, graph);
      await sql`INSERT INTO run_node_variant_overrides
        (run_id, node_id, workspace_id, graph_id, proposal_id, variant_hash, variant, applied_revision)
        VALUES (${runId}, 's-a', 'ws-1', 'g-1', 'sep-9', 'vh-new',
          ${JSON.stringify({
            baseSkillId: 's',
            baseSkillVersion: '1',
            variantId: 's-a-variant',
            skillMarkdown: 'v2',
            scripts: {},
            inputs: [],
            outputs: [],
          })}::jsonb, 4)`;
      await sql`INSERT INTO skill_evolution_absorb_pool (run_id, node_id, attempt, status, fingerprint)
        VALUES (${runId}, 's-a', 2, 'pending', 'f-2'), (${runId}, 's-a', 3, 'pending', 'f-3')`;

      const app = createApiRoutes(depsFor(db));
      const res = await app.request(
        `http://127.0.0.1/runs/${runId}/nodes/a-out/evolution-status`,
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        nodeId: string;
        applied: { proposalId: string; variantHash: string; appliedRevision: number; appliedAt: string };
        pendingAbsorbCount: number;
        running: boolean;
      };
      // Addressed by the artifact card; the answer names the producing step.
      expect(body.nodeId).toBe('s-a');
      expect(body.applied.proposalId).toBe('sep-9');
      expect(body.applied.variantHash).toBe('vh-new');
      expect(body.applied.appliedRevision).toBe(4);
      expect(typeof body.applied.appliedAt).toBe('string');
      expect(body.pendingAbsorbCount).toBe(2);
      expect(body.running).toBe(false);

      // A live single-writer claim is what the drawer's status line shows as "进化中".
      await sql`INSERT INTO skill_evolution_claims (run_id, node_id, holder, acquired_at, expires_at)
        VALUES (${runId}, 's-a', 'holder-1', now(), now() + interval '5 minutes')`;
      const busy = (await (
        await app.request(`http://127.0.0.1/runs/${runId}/nodes/s-a/evolution-status`)
      ).json()) as { running: boolean };
      expect(busy.running).toBe(true);
    });
  });

  it('answers 404 for a run id outside the workspace or an unknown node', async () => {
    await withDb(async (db, sql) => {
      const graph = graphWithArtifact('s-a', 'a-out');
      await insertRun(sql, 'run-other', graph);
      await sql`UPDATE runs SET workspace_id = 'ws-2' WHERE id = 'run-other'`;
      const app = createApiRoutes(depsFor(db));
      expect(
        (await app.request('http://127.0.0.1/runs/run-other/nodes/s-a/evolution-status')).status,
      ).toBe(404);

      await insertRun(sql, 'run-mine', graph);
      expect(
        (await app.request('http://127.0.0.1/runs/run-mine/nodes/nope/evolution-status')).status,
      ).toBe(404);
    });
  });
});
