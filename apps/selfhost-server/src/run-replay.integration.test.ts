import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  createLocalStorage,
  createSelfhostDurableRunner,
  type SelfhostDurableRunner,
} from '@secondloop/adapters-selfhost';
import type {
  ArtifactEnvelope,
  ArtifactNode,
  BipartiteEdge,
  BlackboardSnapshot,
  CanvasStreamEvent,
  DataTypeSpec,
  EventBusPort,
  GraphIR,
  PortSpec,
  RepositoryPort,
  SandboxPort,
  StepNode,
} from '@secondloop/core';
import { materializeListItems } from '@secondloop/core';
import type { Dependencies } from './deps.js';
import { createRunFunction } from './run-function.js';
import { withDb, type SqlClient } from '../test/run-lifecycle-support.js';
import type { PgDatabase } from 'drizzle-orm/pg-core';

/**
 * Durable-replay integration regressions for the ba9abf0b run.
 *
 * The workflow is `fetch-likes -> likes-table` (two agentic sandbox steps, wave-based walk).
 * Inngest suspends the function at the sandbox `waitForEvent`; when the container reports, the
 * function body is replayed from the top with every completed step memoized and the
 * `sandbox_results` row now present. The bug: replayAttemptState seeded the attempt counter
 * from that result row, so the replay computed attempt N+1 and dispatched a brand-new
 * container. These tests drive the real run function + real durable runner against a real
 * Postgres schema and a small durable-step driver that reproduces suspend/replay.
 */

const MD: DataTypeSpec = { media: 'markdown', cardinality: 'single' };

function port(slot: string): PortSpec {
  return { slot, label: slot, required: true, dataType: { ...MD } };
}

function artifactNode(id: string): ArtifactNode {
  return { id, nodeType: 'artifact', label: id, dataType: { ...MD } };
}

function skillStep(id: string): StepNode {
  return {
    id,
    nodeType: 'step',
    label: id,
    kind: 'skill',
    executionTier: 'agentic',
    skillRef: { skillId: `skill-${id}`, skillVersion: '1.0.0' },
    inputs: [port('input')],
    outputs: [port('output')],
    config: {},
    budget: { maxTokens: 8192 },
  };
}

function into(id: string, artifactId: string, stepId: string): BipartiteEdge {
  return {
    id,
    source: artifactId,
    target: stepId,
    direction: 'artifact_to_step',
    slot: 'input',
    kind: 'data',
  };
}

function produced(id: string, stepId: string, artifactId: string): BipartiteEdge {
  return {
    id,
    source: stepId,
    target: artifactId,
    direction: 'step_to_artifact',
    slot: 'output',
    kind: 'data',
  };
}

function replayGraph(): GraphIR {
  return {
    graphId: 'graph-replay',
    version: 1,
    nodes: [
      artifactNode('a-topic'),
      skillStep('s-fetch'),
      artifactNode('a-likes'),
      skillStep('s-table'),
      artifactNode('a-table'),
    ],
    edges: [
      into('e-topic', 'a-topic', 's-fetch'),
      produced('e-likes', 's-fetch', 'a-likes'),
      into('e-table-in', 'a-likes', 's-table'),
      produced('e-table', 's-table', 'a-table'),
    ],
    blackboardSchemaVersion: 1,
  };
}

class SuspendSignal extends Error {
  constructor(readonly waitId: string) {
    super(`suspended at ${waitId}`);
  }
}

interface DeliveredEvent {
  name: string;
  data: Record<string, unknown>;
}

/** Evaluate the tiny CEL subset the run function uses for `waitForEvent.if`. */
function matchesIf(expression: string, data: Record<string, unknown>): boolean {
  const checks = [
    ...expression.matchAll(
      /async\.data\.(\w+)\s*==\s*(?:"((?:[^"\\]|\\.)*)"|([0-9]+))/gu,
    ),
  ];
  for (const match of checks) {
    const key = match[1] as string;
    const expected = match[2] !== undefined ? (JSON.parse(`"${match[2]}"`) as string) : Number(match[3]);
    if ((data as Record<string, unknown>)[key] !== expected) return false;
  }
  return true;
}

/**
 * Minimal Inngest durable-step driver: memoizes `step.run` results across invocations,
 * delivers queued events to `waitForEvent`, and suspends (throws) when a wait has no event.
 */
class DurableStepDriver {
  readonly memo = new Map<string, unknown>();
  readonly delivered: DeliveredEvent[] = [];
  readonly waitIds: string[] = [];

  async invoke(
    handler: (args: { event: { name: string; data: unknown }; step: unknown }) => Promise<unknown>,
    event: { name: string; data: unknown },
  ): Promise<'completed' | 'suspended'> {
    const step = {
      run: async <T>(id: string, work: () => Promise<T>): Promise<T> => {
        if (this.memo.has(id)) return this.memo.get(id) as T;
        const result = await work();
        this.memo.set(id, result);
        return result;
      },
      waitForEvent: async (
        id: string,
        params: { event: string; timeout: string; if: string },
      ): Promise<{ name: string; data: unknown } | null> => {
        if (this.memo.has(id)) return this.memo.get(id) as { name: string; data: unknown } | null;
        const index = this.delivered.findIndex(
          (candidate) =>
            candidate.name === params.event && matchesIf(params.if, candidate.data),
        );
        if (index < 0) {
          this.waitIds.push(id);
          throw new SuspendSignal(id);
        }
        const [matched] = this.delivered.splice(index, 1);
        const value = { name: matched!.name, data: matched!.data };
        this.memo.set(id, value);
        return value;
      },
    };
    try {
      await handler({ event, step });
      return 'completed';
    } catch (error) {
      if (error instanceof SuspendSignal) return 'suspended';
      throw error;
    }
  }
}

interface SentEvent {
  name: string;
  data: Record<string, unknown>;
}

function makeHarness(db: PgDatabase<any>, sqlClient: SqlClient) {
  const events: CanvasStreamEvent[] = [];
  let seq = 0;
  const eventBus: EventBusPort = {
    async publish(_runId, event) {
      seq += 1;
      events.push({ ...event, seq });
    },
    async replayAfterSeq(runId, afterSeq) {
      // Match production: canvas_events is per-run, so a replay only sees THIS run's events.
      return events.filter((event) => event.runId === runId && event.seq > afterSeq);
    },
    async subscribe() {
      return () => {};
    },
  };
  const dispatches: Array<{ nodeId: string; attempt: number; itemKey?: string }> = [];
  const sandbox = {
    async dispatchSkillJob(payload: { nodeId: string; attempt: number; itemKey?: string }) {
      dispatches.push({
        nodeId: payload.nodeId,
        attempt: payload.attempt,
        ...(payload.itemKey === undefined || payload.itemKey === ''
          ? {}
          : { itemKey: payload.itemKey }),
      });
      return { jobId: `job-${payload.nodeId}-${payload.attempt}` };
    },
    async steerRunningJob() {},
    async abortJob() {},
    async killJob() {},
  } as unknown as SandboxPort;
  const activeJobs = new Map<string, string>();
  const recordedArtifacts: ArtifactEnvelope[] = [];
  const repository = {
    async transitionNodeStateCas() {
      return true;
    },
    async saveRunSnapshot() {},
    async findCachedArtifactByInputHash(_workspaceId: string, inputHash: string) {
      return recordedArtifacts.find((artifact) => artifact.inputHash === inputHash) ?? null;
    },
    async recordActiveJob(runId: string, nodeId: string, _attempt: number, jobId: string, itemKey?: string) {
      activeJobs.set(`${runId}:${nodeId}:${itemKey ?? ''}`, jobId);
    },
    async getActiveJobId(runId: string, nodeId: string, itemKey?: string) {
      return activeJobs.get(`${runId}:${nodeId}:${itemKey ?? ''}`) ?? null;
    },
    async clearActiveJob(runId: string, nodeId: string, itemKey?: string) {
      activeJobs.delete(`${runId}:${nodeId}:${itemKey ?? ''}`);
    },
    async listRunItems() {
      return [];
    },
  } as unknown as RepositoryPort;
  const sentEvents: SentEvent[] = [];
  const inngest = {
    createFunction: (_config: unknown, handler: unknown) => {
      handlerRef = handler as typeof handlerRef;
      return { id: 'run' };
    },
    send: async (payload: { name: string; data: Record<string, unknown> }) => {
      sentEvents.push(payload);
    },
  };
  let handlerRef: ((args: { event: { name: string; data: unknown }; step: unknown }) => Promise<unknown>) | undefined;
  const durableRunner: SelfhostDurableRunner = createSelfhostDurableRunner({
    db: db as never,
    eventSink: { send: async (event) => await inngest.send(event as never) },
  });
  // A real local object store: run-function's list hydration reads a genuine file from it
  // (no stub hydrator), which is what these integration tests exercise.
  const storage = createLocalStorage({
    storageRoot: mkdtempSync(join(tmpdir(), 'sl-replay-storage-')),
    publicBaseUrl: 'http://127.0.0.1:3099',
    signingSecret: 'secret',
    defaultTtlSec: 3600,
  });
  const deps = {
    config: {
      workspaceId: 'ws-replay',
      actorId: 'operator',
      signingSecret: 'secret',
      controlBaseUrl: 'http://127.0.0.1:3099',
      publicBaseUrl: 'http://127.0.0.1:3099',
      skillsRoot: '/nonexistent-skills-root',
    },
    db,
    eventBus,
    repository,
    sandbox,
    storage,
    llmGateway: {
      async issueSandboxProxyToken() {
        return 'proxy-token';
      },
    },
    inngest,
    scheduler: {
      kind: 'test',
      runtime: {
        kind: 'local',
        defineFunction: (_config: unknown, handler: unknown) => {
          handlerRef = handler as typeof handlerRef;
          return { id: 'run', config: _config, handler };
        },
        send: async (event: unknown) => {
          sentEvents.push(event as SentEvent);
          return { ids: ['evt'] };
        },
        start: async () => {},
        stop: async () => {},
        registerServe: () => () => new Response('{}'),
      },
      mountRoutes: () => {},
      start: () => {},
      stop: () => {},
    },
    durableRunner,
    skillConfigDefaults: async () => new Map(),
    recordArtifact: async (artifact: ArtifactEnvelope) => {
      recordedArtifacts.push(artifact);
      await sqlClient`
        INSERT INTO artifacts (id, workspace_id, run_id, node_id, attempt, input_hash, type, summary, storage_uri, size_bytes)
        VALUES (${artifact.artifactId}, 'ws-replay', ${artifact.runId}, ${artifact.nodeId}, ${artifact.attempt},
          ${artifact.inputHash}, ${artifact.type}, ${artifact.summary}, ${artifact.storageUri}, ${artifact.sizeBytes})
      `;
    },
    drainSteering: () => [],
    queueSteering: () => {},
  } as unknown as Dependencies;
  createRunFunction(deps);
  if (handlerRef === undefined) throw new Error('createRunFunction did not capture a handler');
  const handler = handlerRef;
  return { deps, handler, events, dispatches, sentEvents, recordedArtifacts, durableRunner, storage };
}

async function insertRun(
  sqlClient: SqlClient,
  runId: string,
  graph: GraphIR,
  status = 'queued',
): Promise<void> {
  const blackboard: BlackboardSnapshot = {
    version: 1,
    contentHash: 'h',
    entries: {},
    assetUris: {},
  };
  await sqlClient`
    INSERT INTO runs (id, workspace_id, graph_id, graph_version, graph_snapshot, blackboard_snapshot, status)
    VALUES (${runId}, 'ws-replay', ${graph.graphId}, ${graph.version},
      ${JSON.stringify(graph)}::jsonb, ${JSON.stringify(blackboard)}::jsonb, ${status})
  `;
}

async function runStatus(sqlClient: SqlClient, runId: string): Promise<string> {
  const rows = await sqlClient`SELECT status FROM runs WHERE id = ${runId}`;
  return String(rows[0]?.['status']);
}

describe('orchestration durable replay (ba9abf0b regression)', () => {
  it('replays a failed sandbox result at the same attempt: no second dispatch, node_failed, downstream skipped', async () => {
    await withDb(async (db, sqlClient) => {
      const runId = `run-replay-fail-${randomUUID()}`;
      const graph = replayGraph();
      await insertRun(sqlClient, runId, graph);
      const h = makeHarness(db, sqlClient);
      const driver = new DurableStepDriver();
      const trigger = {
        name: 'secondloop/run.requested',
        data: { runId, workspaceId: 'ws-replay' },
      };

      const first = await driver.invoke(h.handler, trigger);
      expect(first).toBe('suspended');
      expect(h.dispatches).toEqual([{ nodeId: 's-fetch', attempt: 1 }]);

      // The container reports failure (e.g. manifest rejected) over the real durable runner.
      await h.durableRunner.runner.sendSandboxResult({
        runId,
        nodeId: 's-fetch',
        attempt: 1,
        idempotencyKey: `sandbox-result:${runId}:s-fetch:1`,
        status: 'failed',
        artifacts: [],
        error: 'manifest type must be one of markdown, text, json, image, audio, video, bundle, got "data"',
      });
      const resultEvent = h.sentEvents.find((event) => event.name === 'secondloop/sandbox.result');
      expect(resultEvent).toBeDefined();
      driver.delivered.push({ name: resultEvent!.name, data: resultEvent!.data });

      // Inngest replays the body with the sandbox_results row now present.
      const second = await driver.invoke(h.handler, trigger);
      expect(second).toBe('completed');

      // No second container was dispatched for s-fetch, and downstream never ran.
      expect(h.dispatches).toEqual([{ nodeId: 's-fetch', attempt: 1 }]);

      const fetchEvents = h.events.filter((event) => event.nodeId === 's-fetch');
      const failed = fetchEvents.filter((event) => event.kind === 'node_failed');
      expect(failed).toHaveLength(1);
      expect(failed[0]!.attempt).toBe(1);
      expect(failed[0]!.payload['error']).toContain('manifest type');

      const skipped = h.events.filter(
        (event) => event.nodeId === 's-table' && event.kind === 'node_skipped',
      );
      expect(skipped).toHaveLength(1);
      expect(skipped[0]!.payload['reason']).toBe('upstream_failed');
      expect(h.events.some((event) => event.nodeId === 's-table' && event.kind === 'node_started')).toBe(false);
      expect(h.recordedArtifacts).toEqual([]);
      expect(await runStatus(sqlClient, runId)).toBe('failed');
    });
  });

  it('replays a succeeded sandbox result at the same attempt: no second dispatch, artifact_ready', async () => {
    await withDb(async (db, sqlClient) => {
      const runId = `run-replay-ok-${randomUUID()}`;
      const graph = replayGraph();
      await insertRun(sqlClient, runId, graph);
      const h = makeHarness(db, sqlClient);
      const driver = new DurableStepDriver();
      const trigger = {
        name: 'secondloop/run.requested',
        data: { runId, workspaceId: 'ws-replay' },
      };

      const first = await driver.invoke(h.handler, trigger);
      expect(first).toBe('suspended');
      expect(h.dispatches).toEqual([{ nodeId: 's-fetch', attempt: 1 }]);

      const artifact: ArtifactEnvelope = {
        artifactId: `artifact-${runId}-likes`,
        runId,
        nodeId: 'a-likes',
        attempt: 1,
        inputHash: 'hash-likes',
        type: 'json',
        summary: '20 liked videos',
        storageUri: 'sl://local/likes.json',
        sizeBytes: 1234,
      };
      await h.durableRunner.runner.sendSandboxResult({
        runId,
        nodeId: 's-fetch',
        attempt: 1,
        idempotencyKey: `sandbox-result:${runId}:s-fetch:1`,
        status: 'succeeded',
        artifacts: [artifact],
        usage: { promptTokens: 10, completionTokens: 5, sandboxSeconds: 2, modelCalls: 1 },
      });
      const resultEvent = h.sentEvents.find((event) => event.name === 'secondloop/sandbox.result');
      expect(resultEvent).toBeDefined();
      driver.delivered.push({ name: resultEvent!.name, data: resultEvent!.data });

      const second = await driver.invoke(h.handler, trigger);
      // Downstream now waits on its own sandbox result, so the replay suspends there.
      expect(second).toBe('suspended');

      // s-fetch was dispatched exactly once across both passes; the replay walked collect/record.
      expect(h.dispatches.filter((entry) => entry.nodeId === 's-fetch')).toEqual([
        { nodeId: 's-fetch', attempt: 1 },
      ]);
      const ready = h.events.filter(
        (event) => event.nodeId === 'a-likes' && event.kind === 'artifact_ready',
      );
      expect(ready).toHaveLength(1);
      expect(ready[0]!.attempt).toBe(1);
      expect(ready[0]!.payload['artifactId']).toBe(artifact.artifactId);
      expect(h.recordedArtifacts.map((entry) => entry.artifactId)).toContain(artifact.artifactId);

      // Downstream ran legitimately against the produced artifact (its own attempt 1).
      const tableStarted = h.events.find(
        (event) => event.nodeId === 's-table' && event.kind === 'node_started',
      );
      expect(tableStarted).toBeDefined();
      expect(h.dispatches.filter((entry) => entry.nodeId === 's-table')).toEqual([
        { nodeId: 's-table', attempt: 1 },
      ]);
    });
  });
});

/* ------------------------------------------------------------------ Issue #93 1A cache policy */

function mcpSkillGraph(graphId: string, allowCache?: boolean): GraphIR {
  const base = skillStep('s-mcp');
  const mounted: StepNode = {
    ...base,
    mcpServers: [{ serverId: 'srv-a' }],
    ...(allowCache === undefined ? {} : { allowCache }),
  };
  return {
    graphId,
    version: 1,
    nodes: [artifactNode('a-in'), mounted, artifactNode('a-out')],
    edges: [into('e-in', 'a-in', 's-mcp'), produced('e-out', 's-mcp', 'a-out')],
    blackboardSchemaVersion: 1,
  };
}

async function completeSingleMcpRun(
  h: ReturnType<typeof makeHarness>,
  runId: string,
): Promise<void> {
  const driver = new DurableStepDriver();
  const trigger = {
    name: 'secondloop/run.requested',
    data: { runId, workspaceId: 'ws-replay' },
  };
  const first = await driver.invoke(h.handler, trigger);
  expect(first).toBe('suspended');
  const artifact: ArtifactEnvelope = {
    artifactId: `artifact-${runId}`,
    runId,
    nodeId: 'a-out',
    attempt: 1,
    inputHash: 'pending',
    type: 'markdown',
    summary: `${runId} summary`,
    storageUri: `sl://local/${runId}.md`,
    sizeBytes: 12,
  };
  await h.durableRunner.runner.sendSandboxResult({
    runId,
    nodeId: 's-mcp',
    attempt: 1,
    idempotencyKey: `sandbox-result:${runId}:s-mcp:1`,
    status: 'succeeded',
    artifacts: [artifact],
    usage: { promptTokens: 1, completionTokens: 1, sandboxSeconds: 1, modelCalls: 1 },
  });
  const resultEvent = h.sentEvents.find(
    (event) =>
      event.name === 'secondloop/sandbox.result' &&
      event.data['runId'] === runId &&
      event.data['nodeId'] === 's-mcp',
  );
  expect(resultEvent).toBeDefined();
  driver.delivered.push({ name: resultEvent!.name, data: resultEvent!.data });
  const second = await driver.invoke(h.handler, trigger);
  expect(second).toBe('completed');
}

describe('mounted-MCP skill cache policy (Issue #93 1A)', () => {
  it('re-executes a mounted-MCP skill step live when allowCache is omitted', async () => {
    await withDb(async (db, sqlClient) => {
      const graph = mcpSkillGraph('graph-mcp-default');
      const run1 = `run-mcp-default-1-${randomUUID()}`;
      await insertRun(sqlClient, run1, graph);
      const h = makeHarness(db, sqlClient);
      await completeSingleMcpRun(h, run1);
      expect(h.dispatches).toEqual([{ nodeId: 's-mcp', attempt: 1 }]);

      const run2 = `run-mcp-default-2-${randomUUID()}`;
      await insertRun(sqlClient, run2, graph);
      const driver = new DurableStepDriver();
      const second = await driver.invoke(h.handler, {
        name: 'secondloop/run.requested',
        data: { runId: run2, workspaceId: 'ws-replay' },
      });
      expect(second).toBe('suspended');
      expect(h.dispatches).toHaveLength(2);
      expect(h.dispatches[1]).toEqual({ nodeId: 's-mcp', attempt: 1 });
    });
  });

  it('re-executes live when allowCache is explicitly false', async () => {
    await withDb(async (db, sqlClient) => {
      const graph = mcpSkillGraph('graph-mcp-no-cache', false);
      const run1 = `run-mcp-false-1-${randomUUID()}`;
      await insertRun(sqlClient, run1, graph);
      const h = makeHarness(db, sqlClient);
      await completeSingleMcpRun(h, run1);
      expect(h.dispatches).toEqual([{ nodeId: 's-mcp', attempt: 1 }]);

      const run2 = `run-mcp-false-2-${randomUUID()}`;
      await insertRun(sqlClient, run2, graph);
      const driver = new DurableStepDriver();
      const second = await driver.invoke(h.handler, {
        name: 'secondloop/run.requested',
        data: { runId: run2, workspaceId: 'ws-replay' },
      });
      expect(second).toBe('suspended');
      expect(h.dispatches).toHaveLength(2);
    });
  });

  it('reuses the cache when allowCache is true and the input is unchanged', async () => {
    await withDb(async (db, sqlClient) => {
      const graph = mcpSkillGraph('graph-mcp-cache', true);
      const run1 = `run-mcp-cache-1-${randomUUID()}`;
      await insertRun(sqlClient, run1, graph);
      const h = makeHarness(db, sqlClient);
      await completeSingleMcpRun(h, run1);
      expect(h.dispatches).toEqual([{ nodeId: 's-mcp', attempt: 1 }]);
      expect(h.recordedArtifacts).toHaveLength(1);

      const run2 = `run-mcp-cache-2-${randomUUID()}`;
      await insertRun(sqlClient, run2, graph);
      const driver = new DurableStepDriver();
      const second = await driver.invoke(h.handler, {
        name: 'secondloop/run.requested',
        data: { runId: run2, workspaceId: 'ws-replay' },
      });
      expect(second).toBe('completed');
      expect(h.dispatches).toEqual([{ nodeId: 's-mcp', attempt: 1 }]);
      expect(h.recordedArtifacts).toHaveLength(1);
      const cacheReady = h.events.find(
        (event) =>
          event.runId === run2 &&
          event.kind === 'artifact_ready' &&
          event.payload['fromCache'] === true,
      );
      expect(cacheReady).toBeDefined();
    });
  });
});

/* ------------------------------------------------ list artifact hydration wiring (real storage) */

function parallelMcpAndSandboxGraph(): GraphIR {
  const artifact = (id: string): ArtifactNode => ({
    id, nodeType: 'artifact', label: id, dataType: { ...MD },
  });
  const mcp: StepNode = {
    id: 's-mcp',
    nodeType: 'step',
    label: 'mcp',
    kind: 'mcp',
    executionTier: 'fast',
    mcp: { serverId: 'srv-a', toolName: 'do-work', arguments: {} },
    inputs: [port('input')],
    outputs: [port('output')],
    config: {},
    budget: { maxTokens: 128 },
  };
  const sandbox = skillStep('s-sandbox');
  return {
    graphId: 'graph-parallel-mcp-sandbox',
    version: 1,
    blackboardSchemaVersion: 1,
    nodes: [
      artifact('a-in-mcp'),
      mcp,
      artifact('a-out-mcp'),
      artifact('a-in-sandbox'),
      sandbox,
      artifact('a-out-sandbox'),
    ],
    edges: [
      into('e-mcp-in', 'a-in-mcp', 's-mcp'),
      produced('e-mcp-out', 's-mcp', 'a-out-mcp'),
      into('e-sandbox-in', 'a-in-sandbox', 's-sandbox'),
      produced('e-sandbox-out', 's-sandbox', 'a-out-sandbox'),
    ],
  };
}

function listFanGraph(): GraphIR {
  const list: DataTypeSpec = {
    media: 'json',
    cardinality: 'list',
    elementType: { media: 'json', cardinality: 'single' },
  };
  const single: DataTypeSpec = { media: 'json', cardinality: 'single' };
  const artifact = (id: string, dataType: DataTypeSpec = list): ArtifactNode => ({
    id, nodeType: 'artifact', label: id, dataType,
  });
  const producer: StepNode = {
    id: 's-collect', nodeType: 'step', label: 's-collect', kind: 'skill', executionTier: 'agentic',
    skillRef: { skillId: 'skill-collect', skillVersion: '1.0.0' },
    inputs: [{ slot: 'topic', label: 'topic', required: true, dataType: single }],
    outputs: [{ slot: 'out', label: 'out', required: true, dataType: list }],
    config: {}, budget: { maxTokens: 1024 },
  };
  const fan: StepNode = {
    id: 's-fan', nodeType: 'step', label: 's-fan', kind: 'skill', executionTier: 'agentic',
    skillRef: { skillId: 'skill-fan', skillVersion: '1.0.0' },
    inputs: [{ slot: 'item', label: 'item', required: true, dataType: single }],
    outputs: [{ slot: 'out', label: 'out', required: true, dataType: list }],
    config: {}, budget: { maxTokens: 1024 },
  };
  return {
    graphId: 'graph-list-fan', version: 1, blackboardSchemaVersion: 1,
    nodes: [artifact('a-topic', single), producer, artifact('a-videos'), fan, artifact('a-out')],
    edges: [
      { id: 'e0', source: 'a-topic', target: 's-collect', direction: 'artifact_to_step', slot: 'topic', kind: 'data' },
      { id: 'e1', source: 's-collect', target: 'a-videos', direction: 'step_to_artifact', slot: 'out', kind: 'data' },
      { id: 'e2', source: 'a-videos', target: 's-fan', direction: 'artifact_to_step', slot: 'item', kind: 'data', fanout: 'element' },
      { id: 'e3', source: 's-fan', target: 'a-out', direction: 'step_to_artifact', slot: 'out', kind: 'data' },
    ],
  };
}

function findSandboxResultEvent(
  h: ReturnType<typeof makeHarness>,
  runId: string,
  nodeId: string,
  itemKey?: string,
): SentEvent {
  const event = [...h.sentEvents]
    .reverse()
    .find(
      (candidate) =>
        candidate.name === 'secondloop/sandbox.result' &&
        candidate.data['runId'] === runId &&
        candidate.data['nodeId'] === nodeId &&
        (itemKey === undefined || candidate.data['itemKey'] === itemKey),
    );
  if (event === undefined) throw new Error(`no sandbox.result event for ${nodeId}/${itemKey ?? ''}`);
  return event;
}

describe('list artifact hydration wiring (real LocalStorage)', () => {
  it('memoizes a slow MCP branch recorded after a sibling sandbox branch suspends', async () => {
    await withDb(async (db, sqlClient) => {
      const runId = `run-parallel-mcp-${randomUUID()}`;
      const graph = parallelMcpAndSandboxGraph();
      await insertRun(sqlClient, runId, graph);
      await sqlClient`
        INSERT INTO artifacts (id, workspace_id, run_id, node_id, attempt, input_hash, type, summary, storage_uri, size_bytes)
        VALUES
          (${`in-mcp-${runId}`}, 'ws-replay', ${runId}, 'a-in-mcp', 1, ${`in-mcp-hash-${runId}`}, 'text', 'mcp input', 'sl://in/mcp', 1),
          (${`in-sandbox-${runId}`}, 'ws-replay', ${runId}, 'a-in-sandbox', 1, ${`in-sandbox-hash-${runId}`}, 'text', 'sandbox input', 'sl://in/sandbox', 1)`;
      const h = makeHarness(db, sqlClient);
      let releaseMcp!: () => void;
      const mcpGate = new Promise<void>((resolve) => {
        releaseMcp = resolve;
      });
      let mcpStarted = false;
      let mcpCalls = 0;
      (h.deps as unknown as { mcpExecution: unknown }).mcpExecution = {
        async call() {
          mcpCalls += 1;
          mcpStarted = true;
          await mcpGate;
          return { content: [{ type: 'text', text: 'mcp output' }], isError: false };
        },
      };
      const driver = new DurableStepDriver();
      const trigger = { name: 'secondloop/run.requested', data: { runId, workspaceId: 'ws-replay' } };
      const inflight = driver.invoke(h.handler, trigger);
      const startedAt = Date.now();
      while (!mcpStarted) {
        if (Date.now() - startedAt > 5_000) throw new Error('MCP branch never started');
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(await inflight).toBe('suspended');
      releaseMcp();
      const mcpArtifact = await (async () => {
        const end = Date.now() + 5_000;
        while (Date.now() < end) {
          const found = h.recordedArtifacts.find((artifact) => artifact.nodeId === 'a-out-mcp');
          if (found !== undefined) return found;
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        throw new Error('MCP artifact was not recorded');
      })();
      expect(mcpArtifact.summary).toBe('mcp output');

      await h.durableRunner.runner.sendSandboxResult({
        runId,
        nodeId: 's-sandbox',
        attempt: 1,
        idempotencyKey: `sandbox-result:${runId}:s-sandbox:1`,
        status: 'succeeded',
        artifacts: [{
          artifactId: `artifact-${runId}-sandbox`,
          runId,
          nodeId: 'a-out-sandbox',
          attempt: 1,
          inputHash: 'pending',
          type: 'markdown',
          summary: 'sandbox output',
          storageUri: `sl://local/runs/${runId}/sandbox.md`,
          sizeBytes: 4,
        }],
        usage: { promptTokens: 1, completionTokens: 1, sandboxSeconds: 1, modelCalls: 1 },
      });
      driver.delivered.push({
        name: 'secondloop/sandbox.result',
        data: findSandboxResultEvent(h, runId, 's-sandbox').data,
      });
      expect(await driver.invoke(h.handler, trigger)).toBe('completed');
      expect(mcpCalls).toBe(1);
      expect(h.recordedArtifacts.filter((artifact) => artifact.nodeId === 'a-out-mcp')).toHaveLength(1);
    });
  }, 30_000);

  it('hydrates a sandbox list producer from the real file and fans out exactly one trial item', async () => {
    await withDb(async (db, sqlClient) => {
      const runId = `run-list-${randomUUID()}`;
      const graph = listFanGraph();
      const blackboard: BlackboardSnapshot = { version: 1, contentHash: 'h', entries: {}, assetUris: {} };
      await sqlClient`
        INSERT INTO runs (id, workspace_id, graph_id, graph_version, graph_snapshot, blackboard_snapshot, trial_scope, status)
        VALUES (${runId}, 'ws-replay', ${graph.graphId}, ${graph.version},
          ${JSON.stringify(graph)}::jsonb, ${JSON.stringify(blackboard)}::jsonb,
          ${JSON.stringify({ mode: 'firstN', n: 1 })}::jsonb, 'queued')`;

      const h = makeHarness(db, sqlClient);
      const driver = new DurableStepDriver();
      const trigger = { name: 'secondloop/run.requested', data: { runId, workspaceId: 'ws-replay' } };

      expect(await driver.invoke(h.handler, trigger)).toBe('suspended');
      expect(h.dispatches.filter((d) => d.nodeId === 's-collect')).toEqual([
        { nodeId: 's-collect', attempt: 1 },
      ]);

      // The producer writes a real 20-row JSON array (no items) into local storage.
      const rows = Array.from({ length: 20 }, (_, i) => ({ link: `https://example.com/${String(i)}`, likeCount: i }));
      const bytes = Buffer.from(JSON.stringify(rows), 'utf8');
      const uri = await h.storage.putObject(
        `runs/${runId}/videos.json`,
        bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
        'application/json',
      );
      await h.durableRunner.runner.sendSandboxResult({
        runId, nodeId: 's-collect', attempt: 1,
        idempotencyKey: `sandbox-result:${runId}:s-collect:1`,
        status: 'succeeded',
        artifacts: [{
          artifactId: `artifact-${runId}-videos`, runId, nodeId: 'a-videos', attempt: 1,
          inputHash: 'pending', type: 'json', summary: 'videos.json', storageUri: uri, sizeBytes: bytes.length,
        }],
        usage: { promptTokens: 1, completionTokens: 1, sandboxSeconds: 1, modelCalls: 1 },
      });
      driver.delivered.push({ name: 'secondloop/sandbox.result', data: findSandboxResultEvent(h, runId, 's-collect').data });

      // run-function hydrates the list from the real file before planning, then dispatches one item.
      expect(await driver.invoke(h.handler, trigger)).toBe('suspended');
      const videos = h.recordedArtifacts.find((artifact) => artifact.nodeId === 'a-videos');
      expect(videos?.items).toHaveLength(20);
      const firstId = videos!.items![0]!.elementId;
      expect(firstId).toBe(materializeListItems(rows)[0]!.elementId);
      expect(h.dispatches.filter((d) => d.nodeId === 's-fan')).toEqual([
        { nodeId: 's-fan', attempt: 1, itemKey: firstId },
      ]);

      await h.durableRunner.runner.sendSandboxResult({
        runId, nodeId: 's-fan', attempt: 1, itemKey: firstId,
        idempotencyKey: `sandbox-result:${runId}:s-fan:${firstId}:1`,
        status: 'succeeded',
        artifacts: [{
          artifactId: `item-${firstId}`, runId, nodeId: 'a-out', attempt: 1, inputHash: 'pending-item',
          type: 'json', summary: 'one', storageUri: `sl://local/runs/${runId}/${firstId}.json`, sizeBytes: 1, itemKey: firstId,
        }],
        usage: { promptTokens: 1, completionTokens: 1, sandboxSeconds: 1, modelCalls: 1 },
      });
      driver.delivered.push({ name: 'secondloop/sandbox.result', data: findSandboxResultEvent(h, runId, 's-fan', firstId).data });

      expect(await driver.invoke(h.handler, trigger)).toBe('completed');
      expect(await runStatus(sqlClient, runId)).toBe('succeeded');
    });
  });
  it('applies a seeded revision instruction once on an item-aware graph', async () => {
    await withDb(async (db, sqlClient) => {
      const graph = listFanGraph();
      let capturedSeedInstructionArrays: string[][] = [];
      const runWith = async (
        suffix: string,
        revisionInstruction?: string,
      ): Promise<{ inputHash: string; instructionArrays: string[][] }> => {
        const runId = `run-seeded-revision-${suffix}-${randomUUID()}`;
        capturedSeedInstructionArrays = [];
        const h = makeHarness(db, sqlClient);
        const blackboard: BlackboardSnapshot = {
          version: 1,
          contentHash: 'h',
          entries: {},
          assetUris: {},
        };
        const seedBytes = Buffer.from('source topic', 'utf8');
        const seedUri = await h.storage.putObject(
          `runs/${runId}/topic.txt`,
          seedBytes.buffer.slice(seedBytes.byteOffset, seedBytes.byteOffset + seedBytes.byteLength),
          'text/plain',
        );
        await sqlClient`
          INSERT INTO artifacts (id, workspace_id, run_id, node_id, attempt, input_hash, type, summary, storage_uri, size_bytes)
          VALUES (${`seed-${runId}`}, 'ws-replay', ${runId}, 'a-topic', 1, ${'seed-hash-fixed'}, 'text', 'topic', ${seedUri}, ${seedBytes.length})`;
        await sqlClient`
          INSERT INTO runs (id, workspace_id, graph_id, graph_version, graph_snapshot, blackboard_snapshot, start_node_ids, status)
          VALUES (${runId}, 'ws-replay', ${graph.graphId}, ${graph.version},
            ${JSON.stringify(graph)}::jsonb, ${JSON.stringify(blackboard)}::jsonb,
            ${JSON.stringify(['s-collect'])}::jsonb, 'queued')`;
        const driver = new DurableStepDriver();
        const trigger = {
          name: 'secondloop/run.requested',
          data: {
            runId,
            workspaceId: 'ws-replay',
            ...(revisionInstruction === undefined ? {} : { revisionInstruction }),
          },
        };
        expect(await driver.invoke(h.handler, trigger)).toBe('suspended');
        expect(h.dispatches.filter((dispatch) => dispatch.nodeId === 's-collect')).toEqual([
          { nodeId: 's-collect', attempt: 1 },
        ]);
        const listBytes = Buffer.from('[]', 'utf8');
        const listUri = await h.storage.putObject(
          `runs/${runId}/videos.json`,
          listBytes.buffer.slice(listBytes.byteOffset, listBytes.byteOffset + listBytes.byteLength),
          'application/json',
        );
        await h.durableRunner.runner.sendSandboxResult({
          runId,
          nodeId: 's-collect',
          attempt: 1,
          idempotencyKey: `sandbox-result:${runId}:s-collect:1`,
          status: 'succeeded',
          artifacts: [
            {
              artifactId: `artifact-${runId}-videos`,
              runId,
              nodeId: 'a-videos',
              attempt: 1,
              inputHash: 'pending',
              type: 'json',
              summary: 'videos.json',
              storageUri: listUri,
              sizeBytes: listBytes.length,
            },
          ],
          usage: { promptTokens: 1, completionTokens: 1, sandboxSeconds: 1, modelCalls: 1 },
        });
        driver.delivered.push({
          name: 'secondloop/sandbox.result',
          data: findSandboxResultEvent(h, runId, 's-collect').data,
        });
        await driver.invoke(h.handler, trigger);
        const videos = h.recordedArtifacts.find((artifact) => artifact.nodeId === 'a-videos');
        if (videos === undefined) throw new Error('a-videos was not recorded');
        const inputHash = videos.inputHash;
        await sqlClient`DELETE FROM artifacts WHERE workspace_id = 'ws-replay'`;
        return { inputHash, instructionArrays: capturedSeedInstructionArrays.slice() };
      };

      // The same upstream seed must hash identically across runs: the only thing that may
      // change the seeded step is the instruction, folded exactly once. A missing fold makes
      // the revised hash equal the plain one; the old fixture changed the seed per run, so it
      // passed even when the fold was lost.
      const originalMapGet = Map.prototype.get;
      Map.prototype.get = function (this: Map<unknown, unknown>, key: unknown) {
        const value = originalMapGet.call(this, key);
        if (
          key === 's-collect' &&
          Array.isArray(value) &&
          value.includes('seed revision note')
        ) {
          capturedSeedInstructionArrays.push(value.map((entry) => String(entry)));
        }
        return value;
      };
      try {
        const plainA = await runWith('plain-a');
        const plainB = await runWith('plain-b');
        const revisedA = await runWith('revised-a', 'seed revision note');
        const revisedB = await runWith('revised-b', 'seed revision note');
        expect(plainB.inputHash).toBe(plainA.inputHash);
        expect(revisedB.inputHash).toBe(revisedA.inputHash);
        expect(revisedA.inputHash).not.toBe(plainA.inputHash);
        expect(plainA.instructionArrays).toEqual([]);
        expect(plainB.instructionArrays.every((array) => array.length === 0)).toBe(true);
        expect(revisedA.instructionArrays.length).toBeGreaterThan(0);
        expect(revisedB.instructionArrays.length).toBeGreaterThan(0);
        expect(
          revisedA.instructionArrays.every(
            (array) => array.length === 1 && array[0] === 'seed revision note',
          ),
        ).toBe(true);
        expect(
          revisedB.instructionArrays.every(
            (array) => array.length === 1 && array[0] === 'seed revision note',
          ),
        ).toBe(true);
      } finally {
        Map.prototype.get = originalMapGet;
      }
    });
  }, 30_000);

});
