import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createLocalStorage } from '@secondloop/adapters-selfhost';
import {
  GraphInterpreter,
  materializeListItems,
  type ArtifactEnvelope,
  type ArtifactNode,
  type BipartiteEdge,
  type BlackboardSnapshot,
  type CanvasStreamEvent,
  type DataTypeSpec,
  type EventBusPort,
  type GraphIR,
  type GraphNode,
  type PortSpec,
  type RecordRunItemParams,
  type RepositoryPort,
  type RunItemRecord,
  type SandboxPort,
  type StepNode,
} from '@secondloop/core';
import type { Dependencies } from './deps.js';
import { hydrateListArtifactItems } from './artifact-items.js';
import { createApiRoutes } from './routes.js';
import { withDb } from '../test/run-lifecycle-support.js';

/**
 * Real-wiring integration: the production `hydrateListArtifactItems` reads a real LocalStorage
 * file (no stub hydrator) and its derived `items` reach the planner through every seed entry
 * (from-node rerun, retry-failed-items) and the sample-trial route's old-cache derivation.
 */

const JSON_SINGLE: DataTypeSpec = { media: 'json', cardinality: 'single' };
const JSON_LIST: DataTypeSpec = { media: 'json', cardinality: 'list', elementType: JSON_SINGLE };
const ROWS = Array.from({ length: 5 }, (_, i) => ({ link: `https://example.com/${String(i)}` }));

function port(slot: string, dataType: DataTypeSpec): PortSpec {
  return { slot, label: slot, required: true, dataType };
}
function artifactNode(id: string, dataType: DataTypeSpec): ArtifactNode {
  return { id, nodeType: 'artifact', label: id, dataType };
}
function stepNode(id: string): StepNode {
  return {
    id,
    nodeType: 'step',
    label: id,
    kind: 'skill',
    executionTier: 'fast',
    skillRef: { skillId: 's', skillVersion: '1' },
    inputs: [port('item', JSON_SINGLE)],
    outputs: [port('out', JSON_LIST)],
    config: {},
  };
}

function listFanGraph(): GraphIR {
  const nodes: GraphNode[] = [
    artifactNode('a-src', JSON_LIST),
    stepNode('s-a'),
    artifactNode('a-out', JSON_LIST),
  ];
  const edges: BipartiteEdge[] = [
    { id: 'e-src', source: 'a-src', target: 's-a', direction: 'artifact_to_step', slot: 'item', kind: 'data', fanout: 'element' },
    { id: 'e-out', source: 's-a', target: 'a-out', direction: 'step_to_artifact', slot: 'out', kind: 'data' },
  ];
  return { graphId: 'g-wiring', version: 1, nodes, edges, blackboardSchemaVersion: 1 };
}

function blackboard(): BlackboardSnapshot {
  return { version: 1, contentHash: 'bb', entries: {}, assetUris: {} };
}

const noopSandbox: SandboxPort = {
  async dispatchSkillJob() { return { jobId: 'unused' }; },
  async steerRunningJob() {},
  async abortJob() {},
  async killJob() {},
};

function makeBus(): EventBusPort & { events: CanvasStreamEvent[] } {
  const events: CanvasStreamEvent[] = [];
  return {
    events,
    async publish(_runId, event) { events.push(event); },
    async replayAfterSeq(_runId, afterSeq) { return events.filter((e) => e.seq > afterSeq); },
    async subscribe() { return () => {}; },
  };
}

function repoWithItems(): { repository: RepositoryPort; items: RunItemRecord[] } {
  const items: RunItemRecord[] = [];
  const repository: RepositoryPort = {
    async transitionNodeStateCas() { return true; },
    async saveRunSnapshot() {},
    async findCachedArtifactByInputHash() { return null; },
    async recordActiveJob() {},
    async getActiveJobId() { return null; },
    async recordRunItem(params: RecordRunItemParams) {
      items.push({
        runId: params.runId, nodeId: params.nodeId, itemKey: params.itemKey,
        lineageId: params.lineageId ?? null, attempt: params.attempt, state: params.state,
        variantHash: params.variantHash ?? null, inputHash: params.inputHash ?? null,
        error: params.error ?? null,
      });
    },
    async listRunItems() { return []; },
  };
  return { repository, items };
}

describe('list items real wiring (local storage file, production hydrator)', () => {
  let storageRoot: string;
  let storage: ReturnType<typeof createLocalStorage>;
  let videosUri: string;

  beforeAll(async () => {
    storageRoot = await mkdtemp(join(tmpdir(), 'sl-list-wiring-'));
    storage = createLocalStorage({ storageRoot, publicBaseUrl: 'http://127.0.0.1:3099', signingSecret: 's', defaultTtlSec: 3600 });
    const bytes = Buffer.from(JSON.stringify(ROWS), 'utf8');
    videosUri = await storage.putObject(
      'runs/base/videos.json',
      bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
      'application/json',
    );
  });
  afterAll(async () => {
    await rm(storageRoot, { recursive: true, force: true });
  });

  function seedEnvelope(): ArtifactEnvelope {
    return {
      artifactId: 'artifact-a-src-base', runId: 'base-run', nodeId: 'a-src', attempt: 1,
      inputHash: 'src-hash', type: 'json', summary: 'videos', storageUri: videosUri, sizeBytes: 10,
      // Historical row shape: items absent (DB items = NULL).
    };
  }

  it('backfills a seeded (items NULL) list so a from-node rerun fans out every item', async () => {
    const { repository, items } = repoWithItems();
    const executed: string[] = [];
    const interpreter = new GraphInterpreter({
      sandbox: noopSandbox,
      eventBus: makeBus(),
      repository,
      hydrateListArtifact: (node, artifact) => hydrateListArtifactItems({ storage }, node, artifact),
    });
    const result = await interpreter.run({
      runId: 'run-from-node',
      graph: listFanGraph(),
      blackboard: blackboard(),
      workspaceId: 'ws',
      seedArtifacts: new Map([['a-src', seedEnvelope()]]),
      startNodeIds: ['s-a'],
      executeNode: async (context) => {
        executed.push(context.itemKey ?? '');
        return {
          status: 'succeeded',
          artifact: {
            artifactId: `item-${context.itemKey ?? ''}`, runId: context.runId,
            nodeId: context.outputArtifact.id, attempt: context.attempt,
            inputHash: context.planned.inputHash, type: 'json', summary: 'r',
            storageUri: `sl://local/runs/${context.runId}/${context.itemKey ?? 'whole'}.json`,
            sizeBytes: 1, ...(context.itemKey ? { itemKey: context.itemKey } : {}),
          },
        };
      },
    });
    expect(result.status).toBe('succeeded');
    expect(executed.sort()).toEqual(materializeListItems(ROWS).map((i) => i.elementId).sort());
    expect(new Set(items.filter((r) => r.nodeId === 's-a').map((r) => r.itemKey)).size).toBe(5);
  });

  it('backfills a seeded (items NULL) list so retry-failed-items runs only the seeded item', async () => {
    const { repository, items } = repoWithItems();
    const third = materializeListItems(ROWS)[2]!.elementId;
    const executed: string[] = [];
    const interpreter = new GraphInterpreter({
      sandbox: noopSandbox,
      eventBus: makeBus(),
      repository,
      hydrateListArtifact: (node, artifact) => hydrateListArtifactItems({ storage }, node, artifact),
    });
    const result = await interpreter.run({
      runId: 'run-retry',
      graph: listFanGraph(),
      blackboard: blackboard(),
      workspaceId: 'ws',
      seedArtifacts: new Map([['a-src', seedEnvelope()]]),
      startNodeIds: ['s-a'],
      itemSeedKeys: [third],
      trialScope: { mode: 'specific', itemKeys: [third] },
      executeNode: async (context) => {
        executed.push(context.itemKey ?? '');
        return {
          status: 'succeeded',
          artifact: {
            artifactId: `item-${context.itemKey ?? ''}`, runId: context.runId,
            nodeId: context.outputArtifact.id, attempt: context.attempt,
            inputHash: context.planned.inputHash, type: 'json', summary: 'r',
            storageUri: `sl://local/runs/${context.runId}/${context.itemKey ?? 'whole'}.json`,
            sizeBytes: 1, ...(context.itemKey ? { itemKey: context.itemKey } : {}),
          },
        };
      },
    });
    expect(result.status).toBe('succeeded');
    expect(executed).toEqual([third]);
    expect(items.filter((r) => r.nodeId === 's-a' && r.state === 'succeeded')).toHaveLength(1);
  });

  it('sample-trial route derives items from the real file for an old (items NULL) row instead of 400', async () => {
    await withDb(async (db, sql) => {
      const runId = `run-sample-old-${randomUUID()}`;
      const graph = listFanGraph();
      const blackboard = { version: 1, contentHash: 'h', entries: {}, assetUris: {} };
      await sql`INSERT INTO runs (id, workspace_id, graph_id, graph_version, graph_snapshot, blackboard_snapshot, status)
        VALUES (${runId}, 'ws-1', ${graph.graphId}, ${graph.version}, ${JSON.stringify(graph)}::jsonb, ${JSON.stringify(blackboard)}::jsonb, 'succeeded')`;
      await sql`INSERT INTO artifacts (id, workspace_id, run_id, node_id, attempt, input_hash, type, summary, storage_uri, size_bytes, item_key, items)
        VALUES ('src-old', 'ws-1', ${runId}, 'a-src', 1, 'src-hash', 'json', 'videos', ${videosUri}, 10, '', NULL)`;
      const firstId = materializeListItems(ROWS)[0]!.elementId;

      const triggered: Array<Record<string, unknown>> = [];
      const deps = {
        config: {
          workspaceId: 'ws-1', workdirRoot: '/tmp/x', signingSecret: 'secret',
          llm: { baseUrl: '', apiKey: '', defaultModel: '' }, imageModel: '',
        },
        db,
        auth: { verifyRequest: async () => ({ actorId: 'operator' }) },
        eventBus: makeBus(),
        storage,
        durableRunner: {
          runner: {
            async triggerRun(params: Record<string, unknown>) { triggered.push(params); },
            async sendHumanSignal() {},
            async sendSandboxResult() {},
          },
        },
        repository: {
          async transitionNodeStateCas() { return true; },
          async saveRunSnapshot() {},
          async findCachedArtifactByInputHash() { return null; },
          async recordActiveJob() {},
          async getActiveJobId() { return null; },
        },
      } as unknown as Dependencies;
      const app = createApiRoutes(deps);
      const response = await app.request(
        new Request(`http://127.0.0.1/runs/${runId}/nodes/s-a/sample-trial`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ itemKey: firstId }),
        }),
      );
      // 201 (not the old 400) proves the old `items = NULL` row was hydrated from the real
      // file: with no per-item rows and no output rows, the pre-fix route could not derive it.
      expect(response.status).toBe(201);
      expect(triggered).toHaveLength(1);
      expect(triggered[0]?.['baseRunId']).toBe(runId);
      expect(triggered[0]?.['startNodeIds']).toEqual(['s-a']);
      expect(triggered[0]?.['itemSeedKeys']).toEqual([firstId]);
    });
  });
});
