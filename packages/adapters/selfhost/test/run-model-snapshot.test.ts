import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import type { Inngest } from 'inngest';
import { runs } from '@secondloop/db/schema';
import type { BlackboardSnapshot, GraphIR, ModelCapabilities, RunModelSnapshotV1 } from '@secondloop/core';
import { makeGraphIR, makeStepNode } from '@secondloop/adapter-tests';
import { createSelfhostModelCatalog, type SelfhostModelCatalog } from '../src/catalog.js';
import { createModelTransport } from '../src/model-transport.js';
import { createSelfhostDurableRunner } from '../src/durable/runner.js';
import { createTestDatabase, type TestDatabase } from './support/db.js';

/**
 * Issue #64 (Ticket 3): `runs.model_snapshot` persistence against the real migrations.
 *
 * Proves migration 0024 is in the test bootstrap, the snapshot is written alongside the graph
 * snapshot, contains model metadata but no credential/endpoint, and that a resumed/re-run run
 * keeps the original snapshot after the workspace default changes.
 */

const SIGNING_SECRET = 'catalog-test-signing-secret';
const PROVIDER_KEY = 'sk-secret-value';
const PROVIDER_URL = 'https://snapshot-channel.example/v1';

let database: TestDatabase;

beforeAll(async () => {
  database = await createTestDatabase();
});

afterAll(async () => {
  await database.close();
});

function capabilities(): ModelCapabilities {
  return {
    vision: 'unknown',
    toolCall: true,
    reasoning: { supported: true, tiers: ['none', 'low', 'medium', 'high'] },
    inputModalities: ['text'],
    outputModalities: ['text'],
  };
}

function stepGraph(stepId: string, modelId?: string): GraphIR {
  const base = makeGraphIR();
  return {
    ...base,
    nodes: base.nodes.map((node) =>
      node.id === stepId
        ? makeStepNode(stepId, {
            models:
              modelId === undefined
                ? undefined
                : { llm: { modelId, source: 'user_selected' } },
          })
        : node,
    ),
  };
}

async function workspaceCatalog(): Promise<{
  workspaceId: string;
  catalog: SelfhostModelCatalog;
  modelA: string;
  modelB: string;
}> {
  const workspaceId = `ws-snapshot-${randomUUID()}`;
  const catalog = createSelfhostModelCatalog({
    db: database.db,
    workspaceId,
    signingSecret: SIGNING_SECRET,
    env: {
      baseUrl: 'https://env.example/v1',
      apiKey: 'env-key',
      model: 'env/llm',
      imageModel: 'env/image',
    },
    transport: createModelTransport({ retryDelayMs: 0 }),
  });
  const provider = await catalog.createProvider({
    name: '快照渠道',
    protocol: 'openai',
    baseUrl: PROVIDER_URL,
    apiKey: PROVIDER_KEY,
  });
  const modelA = await catalog.createModel({
    providerId: provider.id,
    modelKey: 'wire-a',
    displayName: '模型 A',
    kind: 'llm',
    capabilities: capabilities(),
  });
  const modelB = await catalog.createModel({
    providerId: provider.id,
    modelKey: 'wire-b',
    displayName: '模型 B',
    kind: 'llm',
    capabilities: capabilities(),
  });
  await catalog.writeDefaults({ llmModelId: modelB.id, imageModelId: null });
  return { workspaceId, catalog, modelA: modelA.id, modelB: modelB.id };
}

function runnerFor(catalog: SelfhostModelCatalog) {
  const sent: Array<{ name: string; data: Record<string, unknown> }> = [];
  const inngest = {
    send: async (event: { name: string; data: Record<string, unknown> }) => {
      sent.push(event);
      return { ids: ['evt'] };
    },
  } as unknown as Inngest;
  return {
    runner: createSelfhostDurableRunner({
      db: database.db,
      eventSink: { send: async (event) => await inngest.send(event as never) },
      catalog,
    }).runner,
    sent,
  };
}

describe('run model snapshot persistence (Issue #64)', () => {
  it('writes the snapshot with graph_snapshot, no credentials, and reuses it on rerun', async () => {
    const { catalog, modelA, modelB } = await workspaceCatalog();
    const { runner, sent } = runnerFor(catalog);
    const graph = stepGraph('step-1', modelA);

    const runId = `run-snapshot-${randomUUID()}`;
    await runner.triggerRun({
      runId,
      graphSnapshot: graph,
      blackboardSnapshot: { version: 1, contentHash: 'h', entries: {}, assetUris: {} },
      startNodeIds: ['step-1'],
    });
    expect(sent).toHaveLength(1);

    const rows = await database.db
      .select()
      .from(runs)
      .where(eq(runs.id, runId))
      .limit(1);
    const row = rows[0]!;
    expect(row.graphSnapshot).toEqual(graph);
    const snapshot = row.modelSnapshot as RunModelSnapshotV1;
    expect(snapshot.version).toBe(1);
    expect(snapshot.resolvedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/u);
    expect(snapshot.steps['step-1']?.llm).toMatchObject({
      modelId: modelA,
      modelKey: 'wire-a',
      displayName: '模型 A',
      providerName: '快照渠道',
      protocol: 'openai',
    });
    const snapshotJson = JSON.stringify(snapshot);
    expect(snapshotJson).not.toContain(PROVIDER_KEY);
    expect(snapshotJson).not.toContain(PROVIDER_URL);
    expect(snapshotJson).not.toMatch(/apiKey|baseUrl|api_key|base_url/u);

    // The operator changes the workspace default after the run started.
    await catalog.writeDefaults({ llmModelId: modelB, imageModelId: null });

    // A rerun (new run continuing baseRunId) inherits the original snapshot, not model B.
    const rerunId = `run-snapshot-rerun-${randomUUID()}`;
    await runner.triggerRun({
      runId: rerunId,
      graphSnapshot: row.graphSnapshot as GraphIR,
      blackboardSnapshot: row.blackboardSnapshot as BlackboardSnapshot,
      startNodeIds: ['step-1'],
      baseRunId: runId,
    });
    const rerunRows = await database.db
      .select()
      .from(runs)
      .where(eq(runs.id, rerunId))
      .limit(1);
    const rerunSnapshot = rerunRows[0]!.modelSnapshot as RunModelSnapshotV1;
    expect(rerunSnapshot.steps['step-1']?.llm?.modelId).toBe(modelA);

    // A fresh run after the change freezes model B.
    const freshId = `run-snapshot-fresh-${randomUUID()}`;
    await runner.triggerRun({
      runId: freshId,
      graphSnapshot: stepGraph('step-1'),
      blackboardSnapshot: row.blackboardSnapshot as BlackboardSnapshot,
      startNodeIds: ['step-1'],
    });
    const freshRows = await database.db
      .select()
      .from(runs)
      .where(eq(runs.id, freshId))
      .limit(1);
    const freshSnapshot = freshRows[0]!.modelSnapshot as RunModelSnapshotV1;
    expect(freshSnapshot.steps['step-1']?.llm?.modelId).toBe(modelB);
  });
});
