import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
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
    async replayAfterSeq(_runId, afterSeq) {
      return events.filter((event) => event.seq > afterSeq);
    },
    async subscribe() {
      return () => {};
    },
  };
  const dispatches: Array<{ nodeId: string; attempt: number }> = [];
  const sandbox = {
    async dispatchSkillJob(payload: { nodeId: string; attempt: number }) {
      dispatches.push({ nodeId: payload.nodeId, attempt: payload.attempt });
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
    inngest: inngest as never,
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
    llmGateway: {
      async issueSandboxProxyToken() {
        return 'proxy-token';
      },
    },
    inngest,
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
  return { deps, handler, events, dispatches, sentEvents, recordedArtifacts, durableRunner };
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
