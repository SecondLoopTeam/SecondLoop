import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { and, desc, eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import {
  createLocalStorage,
  createLocalWorkflowRuntime,
  createPgliteDatabaseRuntime,
  createSelfhostRepository,
} from '@secondloop/adapters-selfhost';
import {
  approvals,
  artifacts as artifactsTable,
  runItems,
  runs as runsTable,
  sandboxResults,
  workflowRuns,
  workflowWaits,
} from '@secondloop/db/schema';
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
import type { WorkflowRuntime } from '@secondloop/core';
import type { Dependencies } from './deps.js';
import { createRunFunction } from './run-function.js';
import { RUN_REQUESTED_EVENT, SANDBOX_RESULT_EVENT } from '@secondloop/adapters-selfhost';

const APPROVAL_EVENT = 'secondloop/approval.submitted';
const WORKSPACE = 'ws-approval';
const JSON_SINGLE: DataTypeSpec = { media: 'json', cardinality: 'single' };
const JSON_LIST: DataTypeSpec = { media: 'json', cardinality: 'list', elementType: JSON_SINGLE };
const MD_SINGLE: DataTypeSpec = { media: 'markdown', cardinality: 'single' };

function port(slot: string, dataType: DataTypeSpec): PortSpec {
  return { slot, label: slot, required: true, dataType };
}

function approvalGraph(): GraphIR {
  const source: ArtifactNode = {
    id: 'a-src',
    nodeType: 'artifact',
    label: 'source',
    dataType: JSON_LIST,
  };
  const step: StepNode = {
    id: 's-light',
    nodeType: 'step',
    label: 'light',
    kind: 'light',
    executionTier: 'fast',
    lightSpec: {
      mode: 'builtin_transform',
      transformOp: 'format_transform',
      transformConfig: { as: 'markdown' },
    },
    inputs: [port('item', JSON_SINGLE)],
    outputs: [port('out', MD_SINGLE)],
    config: {},
  };
  const out: ArtifactNode = {
    id: 'a-out',
    nodeType: 'artifact',
    label: 'out',
    dataType: MD_SINGLE,
    requiresApproval: true,
  };
  const edges: BipartiteEdge[] = [
    {
      id: 'e-src-light',
      source: 'a-src',
      target: 's-light',
      direction: 'artifact_to_step',
      slot: 'item',
      kind: 'data',
      fanout: 'element',
    },
    {
      id: 'e-light-out',
      source: 's-light',
      target: 'a-out',
      direction: 'step_to_artifact',
      slot: 'out',
      kind: 'data',
    },
  ];
  return {
    graphId: 'g-approval',
    version: 1,
    blackboardSchemaVersion: 1,
    nodes: [source, step, out],
    edges,
  };
}

interface Harness {
  dir: string;
  dataDir: string;
  database: Awaited<ReturnType<typeof createPgliteDatabaseRuntime>>;
  runtime: WorkflowRuntime;
  deps: Dependencies;
  recorded: ArtifactEnvelope[];
  events: CanvasStreamEvent[];
  dispatches: Array<{ nodeId: string; attempt: number; itemKey?: string }>;
  close: () => Promise<void>;
}

async function createHarness(existing?: { dir: string; dataDir: string }): Promise<Harness> {
  const dir = existing?.dir ?? (await mkdtemp(join(tmpdir(), 'sl-run-approval-')));
  const dataDir = existing?.dataDir ?? join(dir, 'db');
  const storageDir = join(dir, 'storage');
  const database = await createPgliteDatabaseRuntime({ dataDir });
  await database.connect();
  await database.migrate();
  const events: CanvasStreamEvent[] = [];
  let seq = 0;
  const eventBus: EventBusPort = {
    async publish(_runId, event) {
      seq += 1;
      events.push({ ...event, seq });
    },
    async replayAfterSeq(runId, afterSeq) {
      return events.filter((event) => event.runId === runId && event.seq > afterSeq);
    },
    async subscribe() {
      return () => {};
    },
  };
  const recorded: ArtifactEnvelope[] = [];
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
  const repository = createSelfhostRepository({ db: database.db, workspaceId: WORKSPACE }).repository;
  const storage = createLocalStorage({
    storageRoot: storageDir,
    publicBaseUrl: 'http://127.0.0.1:3099',
    signingSecret: 'secret',
    defaultTtlSec: 3600,
  });
  const runtime = createLocalWorkflowRuntime({
    db: database.db,
    pollIntervalMs: 10,
    cronTickIntervalMs: 60_000,
    retryBaseBackoffMs: 10,
    retryMaxBackoffMs: 30,
    leaseMs: 2_000,
  });
  const deps = {
    config: {
      workspaceId: WORKSPACE,
      actorId: 'operator',
      signingSecret: 'secret',
      controlBaseUrl: 'http://127.0.0.1:3099',
      publicBaseUrl: 'http://127.0.0.1:3099',
      skillsRoot: '/nonexistent-skills-root',
    },
    db: database.db,
    eventBus,
    repository,
    sandbox,
    storage,
    llmGateway: {
      async issueSandboxProxyToken() {
        return 'proxy-token';
      },
    },
    scheduler: {
      kind: 'local',
      runtime,
      mountRoutes: () => {},
      start: () => runtime.start(),
      stop: () => runtime.stop(),
    },
    skillConfigDefaults: async () => new Map(),
    workbench: { async load() { return null; } },
    recordArtifact: async (artifact: ArtifactEnvelope) => {
      recorded.push(artifact);
      await database.db
        .insert(artifactsTable)
        .values({
          id: artifact.artifactId,
          workspaceId: WORKSPACE,
          runId: artifact.runId,
          nodeId: artifact.nodeId,
          attempt: artifact.attempt,
          inputHash: artifact.inputHash,
          type: artifact.type,
          summary: artifact.summary,
          storageUri: artifact.storageUri,
          sizeBytes: artifact.sizeBytes,
          origin: artifact.origin ?? 'run',
          itemKey: artifact.itemKey ?? '',
          items: artifact.items ?? null,
          partial: artifact.partial === true,
        })
        .onConflictDoNothing();
    },
    drainSteering: () => [],
    queueSteering: () => {},
  } as unknown as Dependencies;
  createRunFunction(deps);
  await runtime.start();
  return {
    dir,
    dataDir,
    database,
    runtime,
    deps,
    recorded,
    events,
    dispatches,
    close: async () => {
      await runtime.stop();
      await database.close();
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    },
  };
}

function agenticApprovalGraph(): GraphIR {
  const source: ArtifactNode = {
    id: 'a-src',
    nodeType: 'artifact',
    label: 'source',
    dataType: MD_SINGLE,
  };
  const step: StepNode = {
    id: 's-agent',
    nodeType: 'step',
    label: 'agent',
    kind: 'skill',
    executionTier: 'agentic',
    skillRef: { skillId: 'skill-agent', skillVersion: '1.0.0' },
    inputs: [port('input', MD_SINGLE)],
    outputs: [port('output', MD_SINGLE)],
    config: {},
    budget: { maxTokens: 4096 },
  };
  const out: ArtifactNode = {
    id: 'a-out',
    nodeType: 'artifact',
    label: 'out',
    dataType: MD_SINGLE,
    requiresApproval: true,
  };
  return {
    graphId: 'g-agentic-approval',
    version: 1,
    blackboardSchemaVersion: 1,
    nodes: [source, step, out],
    edges: [
      {
        id: 'e-src-agent',
        source: 'a-src',
        target: 's-agent',
        direction: 'artifact_to_step',
        slot: 'input',
        kind: 'data',
      },
      {
        id: 'e-agent-out',
        source: 's-agent',
        target: 'a-out',
        direction: 'step_to_artifact',
        slot: 'output',
        kind: 'data',
      },
    ],
  };
}

async function seedRun(
  h: Harness,
  runId: string,
  options: { items?: Array<Record<string, unknown>>; agentic?: boolean } = {},
): Promise<void> {
  const graph = options.agentic === true ? agenticApprovalGraph() : approvalGraph();
  const blackboard: BlackboardSnapshot = {
    version: 1,
    contentHash: 'bb',
    entries: {},
    assetUris: {},
  };
  await h.database.db.insert(runsTable).values({
    id: runId,
    workspaceId: WORKSPACE,
    graphId: graph.graphId,
    graphVersion: graph.version,
    graphSnapshot: graph,
    blackboardSnapshot: blackboard,
    status: 'queued',
  });
  if (options.agentic === true) {
    const bytes = Buffer.from('# source brief', 'utf8');
    const uri = await h.deps.storage.putObject(
      `seed/${runId}.md`,
      new Uint8Array(bytes).buffer,
      'text/markdown',
    );
    await h.database.db.insert(artifactsTable).values({
      id: `seed-source-${runId}`,
      workspaceId: WORKSPACE,
      runId,
      nodeId: 'a-src',
      attempt: 1,
      inputHash: `seed-source-hash-${runId}`,
      type: 'markdown',
      summary: 'seed source',
      storageUri: uri,
      sizeBytes: bytes.byteLength,
      origin: 'run',
      itemKey: '',
      items: null,
    });
    return;
  }
  const entries = options.items ?? [
    { text: 'item-one' },
    { text: 'item-two' },
  ];
  const body = Buffer.from(JSON.stringify(entries), 'utf8');
  const uri = await h.deps.storage.putObject(
    `seed/${runId}.json`,
    new Uint8Array(body).buffer,
    'application/json',
  );
  await h.database.db.insert(artifactsTable).values({
    id: `seed-list-${runId}`,
    workspaceId: WORKSPACE,
    runId,
    nodeId: 'a-src',
    attempt: 1,
    inputHash: `seed-hash-${runId}`,
    type: 'json',
    summary: 'seed list',
    storageUri: uri,
    sizeBytes: body.byteLength,
    origin: 'run',
    itemKey: '',
    items: [
      { elementId: 'item-a', inline: entries[0] },
      { elementId: 'item-b', inline: entries[1] },
    ],
  });
}

async function waitForValue<T>(
  probe: () => Promise<T | null | undefined | false> | T | null | undefined | false,
  label: string,
  timeoutMs = 10_000,
): Promise<NonNullable<T>> {
  const started = Date.now();
  for (;;) {
    const value = await probe();
    if (value !== null && value !== undefined && value !== false) return value as NonNullable<T>;
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

async function workflowRunForTrigger(h: Harness, triggerId: string) {
  return await waitForValue(async () => {
    const rows = await h.database.db
      .select()
      .from(workflowRuns)
      .where(eq(workflowRuns.triggerEventId, triggerId));
    return rows[0] ?? null;
  }, `workflow run ${triggerId}`);
}

async function decideApproval(
  h: Harness,
  runId: string,
  itemKey: string,
  decision: 'approve' | 'reject',
  extra: { attempt?: number; revisionInstruction?: string } = {},
): Promise<void> {
  const attempt = extra.attempt ?? 1;
  await h.database.db.insert(approvals).values({
    runId,
    nodeId: 'a-out',
    itemKey,
    attempt,
    decision,
    selectedBranchNodeId: null,
    annotations: null,
    revisionInstruction: extra.revisionInstruction ?? null,
    actorId: 'operator',
    idempotencyKey: `ik-${runId}-${itemKey}-${String(attempt)}-${decision}`,
  });
  await h.runtime.send({
    id: `approval-${runId}-${itemKey}-${String(attempt)}-${decision}`,
    name: APPROVAL_EVENT,
    data: {
      runId,
      nodeId: 'a-out',
      itemKey,
      attempt,
      decision,
      actorId: 'operator',
      idempotencyKey: `ik-${runId}-${itemKey}-${String(attempt)}-${decision}`,
      ...(extra.revisionInstruction === undefined
        ? {}
        : { revisionInstruction: extra.revisionInstruction }),
    },
  });
}


async function runWholeStepRejectScenario(revisionInstruction: string | undefined): Promise<void> {
  const h = await createHarness();
  const runId = `run-reject-${randomUUID()}`;
  const triggerId = `trigger-${runId}`;
  const reportSandboxResult = async (
    nodeId: string,
    attempt: number,
    idempotencyKey: string,
  ): Promise<void> => {
    const artifactId = `artifact-${runId}-a-out-${String(attempt)}`;
    const artifact: ArtifactEnvelope = {
      artifactId,
      runId,
      nodeId: 'a-out',
      attempt,
      inputHash: `sandbox-input-${String(attempt)}`,
      type: 'markdown',
      summary: `agent output ${String(attempt)}`,
      storageUri: `sl://local/runs/${runId}/attempt-${String(attempt)}.md`,
      sizeBytes: 15,
      origin: 'run',
    };
    await h.database.db.insert(sandboxResults).values({
      runId,
      nodeId,
      itemKey: '',
      attempt,
      idempotencyKey,
      status: 'succeeded',
      artifacts: [artifact],
      error: null,
    });
    await h.runtime.send({
      id: `sandbox-result-${idempotencyKey}`,
      name: SANDBOX_RESULT_EVENT,
      data: { runId, nodeId, attempt, idempotencyKey, status: 'succeeded' },
    });
  };
  try {
    await seedRun(h, runId, { agentic: true });
    await h.runtime.send({
      id: triggerId,
      name: RUN_REQUESTED_EVENT,
      data: { runId, workspaceId: WORKSPACE },
    });
    await waitForValue(async () => {
      const rows = await h.database.db
        .select()
        .from(workflowRuns)
        .where(eq(workflowRuns.triggerEventId, triggerId));
      return rows[0]?.status === 'waiting' && h.dispatches.length === 1 ? rows[0] : null;
    }, 'sandbox wait after first dispatch');
    expect(h.dispatches[0]).toMatchObject({ nodeId: 's-agent', attempt: 1 });

    await reportSandboxResult('s-agent', 1, `${runId}:1`);
    await waitForValue(async () => {
      const rows = await h.database.db
        .select()
        .from(workflowWaits)
        .where(eq(workflowWaits.eventName, APPROVAL_EVENT));
      return rows.some((row) => row.status === 'waiting') &&
        h.recorded.some((artifact) => artifact.nodeId === 'a-out' && artifact.attempt === 1)
        ? true
        : null;
    }, 'whole-step approval waiting after sandbox result');

    await decideApproval(h, runId, '', 'reject', {
      attempt: 1,
      ...(revisionInstruction === undefined ? {} : { revisionInstruction }),
    });
    await waitForValue(async () => {
      const rows = await h.database.db
        .select()
        .from(workflowRuns)
        .where(eq(workflowRuns.triggerEventId, triggerId));
      const dispatch2 = h.dispatches.some(
        (entry) => entry.nodeId === 's-agent' && entry.attempt === 2,
      );
      return rows[0]?.status === 'waiting' && dispatch2 ? rows[0] : null;
    }, 'rejected attempt re-dispatched and suspended on sandbox wait');
    const afterReject = (
      await h.database.db
        .select()
        .from(workflowRuns)
        .where(eq(workflowRuns.triggerEventId, triggerId))
    )[0];
    expect(afterReject?.status).toBe('waiting');
    expect(afterReject?.lastError).toBeNull();
    expect(afterReject?.attempts).toBe(0);
    expect(h.dispatches.filter((entry) => entry.nodeId === 's-agent')).toEqual([
      { nodeId: 's-agent', attempt: 1 },
      { nodeId: 's-agent', attempt: 2 },
    ]);
    expect(
      await h.database.db.select().from(workflowRuns).where(eq(workflowRuns.status, 'failed')),
    ).toHaveLength(0);
    expect(
      await h.database.db.select().from(runItems).where(eq(runItems.state, 'failed')),
    ).toHaveLength(0);

    await reportSandboxResult('s-agent', 2, `${runId}:2`);
    await waitForValue(async () => {
      const rows = await h.database.db
        .select()
        .from(workflowRuns)
        .where(eq(workflowRuns.triggerEventId, triggerId));
      return rows[0]?.status === 'waiting' &&
        h.recorded.some((artifact) => artifact.nodeId === 'a-out' && artifact.attempt === 2)
        ? rows[0]
        : null;
    }, 'attempt 2 checkpoint waiting again');
    const afterAttempt2 = (
      await h.database.db
        .select()
        .from(workflowRuns)
        .where(eq(workflowRuns.triggerEventId, triggerId))
    )[0];
    expect(afterAttempt2?.status).toBe('waiting');
    expect(afterAttempt2?.lastError).toBeNull();
  } finally {
    await h.close();
  }
}


async function runCrashBeforeApprovalScenario(rejectFirst: boolean): Promise<void> {
  const h = await createHarness();
  const runId = `run-crash-gate-${randomUUID()}`;
  const triggerId = `trigger-${runId}`;
  const reportSandboxResult = async (attempt: number): Promise<void> => {
    const artifactId = `artifact-${runId}-a-out-${String(attempt)}`;
    const artifact: ArtifactEnvelope = {
      artifactId,
      runId,
      nodeId: 'a-out',
      attempt,
      inputHash: `sandbox-input-${String(attempt)}`,
      type: 'markdown',
      summary: `agent output ${String(attempt)}`,
      storageUri: `sl://local/runs/${runId}/attempt-${String(attempt)}.md`,
      sizeBytes: 15,
      origin: 'run',
    };
    await h.database.db.insert(sandboxResults).values({
      runId,
      nodeId: 's-agent',
      itemKey: '',
      attempt,
      idempotencyKey: `${runId}:${String(attempt)}`,
      status: 'succeeded',
      artifacts: [artifact],
      error: null,
    });
    await h.runtime.send({
      id: `sandbox-result-${runId}-${String(attempt)}`,
      name: SANDBOX_RESULT_EVENT,
      data: { runId, nodeId: 's-agent', attempt, idempotencyKey: `${runId}:${String(attempt)}`, status: 'succeeded' },
    });
  };
  try {
    await seedRun(h, runId, { agentic: true });
    await h.runtime.send({
      id: triggerId,
      name: RUN_REQUESTED_EVENT,
      data: { runId, workspaceId: WORKSPACE },
    });
    await waitForValue(async () => {
      const rows = await h.database.db
        .select()
        .from(workflowRuns)
        .where(eq(workflowRuns.triggerEventId, triggerId));
      const workflowRun = rows[0];
      if (workflowRun === undefined || h.dispatches.length !== 1) return null;
      const waits = await h.database.db
        .select()
        .from(workflowWaits)
        .where(eq(workflowWaits.runId, workflowRun.id));
      return waits.some((wait) => wait.eventName === SANDBOX_RESULT_EVENT && wait.status === 'waiting')
        ? workflowRun
        : null;
    }, 'first dispatch and sandbox wait');
    await reportSandboxResult(1);
    const workflowRunId = await waitForValue(async () => {
      const rows = await h.database.db
        .select()
        .from(workflowRuns)
        .where(eq(workflowRuns.triggerEventId, triggerId));
      const workflowRun = rows[0];
      if (workflowRun === undefined) return null;
      const waits = await h.database.db
        .select()
        .from(workflowWaits)
        .where(eq(workflowWaits.runId, workflowRun.id));
      return rows.length > 0 &&
        waits.some((row) => row.status === 'waiting') &&
        h.recorded.some((artifact) => artifact.nodeId === 'a-out' && artifact.attempt === 1)
        ? workflowRun.id
        : null;
    }, 'first checkpoint waiting');

    let targetAttempt = 1;
    if (rejectFirst) {
      await decideApproval(h, runId, '', 'reject', { attempt: 1 });
      await waitForValue(async () => {
        const rows = await h.database.db
          .select()
          .from(workflowRuns)
          .where(eq(workflowRuns.triggerEventId, triggerId));
        return rows[0]?.status === 'waiting' &&
          h.dispatches.some((entry) => entry.nodeId === 's-agent' && entry.attempt === 2)
          ? rows[0]
          : null;
      }, 'attempt 2 dispatched');
      await reportSandboxResult(2);
      await waitForValue(async () => {
        const rows = await h.database.db
          .select()
          .from(workflowWaits)
          .where(eq(workflowWaits.runId, workflowRunId));
        return rows.some((row) => row.status === 'waiting') &&
          h.recorded.some((artifact) => artifact.nodeId === 'a-out' && artifact.attempt === 2)
          ? true
          : null;
      }, 'attempt 2 checkpoint waiting');
      // Production `recordArtifact` upserts on (workspace_id, input_hash), so the
      // replacement attempt overwrites the rejected row in place. The in-memory test
      // repository inserts instead; emulate the upsert for the cache-hit path.
      const replacement = h.recorded.find(
        (artifact) => artifact.nodeId === 'a-out' && artifact.attempt === 2,
      );
      if (replacement === undefined) throw new Error('replacement artifact was not recorded');
      await h.database.db
        .update(artifactsTable)
        .set({
          id: replacement.artifactId,
          runId: replacement.runId,
          nodeId: replacement.nodeId,
          attempt: replacement.attempt,
          type: replacement.type,
          summary: replacement.summary,
          storageUri: replacement.storageUri,
          sizeBytes: replacement.sizeBytes,
          origin: replacement.origin ?? 'run',
          itemKey: replacement.itemKey ?? '',
          items: replacement.items ?? null,
          partial: replacement.partial === true,
        })
        .where(
          and(
            eq(artifactsTable.workspaceId, WORKSPACE),
            eq(artifactsTable.inputHash, replacement.inputHash),
          ),
        );
      targetAttempt = 2;
    }

    // Simulate the process dying after the replacement row was persisted but before the
    // checkpoint wait registration: stop, drop every wait row, then restart on the same DB.
    await h.runtime.stop();
    await h.database.db.delete(workflowWaits).where(eq(workflowWaits.runId, workflowRunId));
    await h.runtime.start();
    await waitForValue(async () => {
      const rows = await h.database.db
        .select()
        .from(workflowRuns)
        .where(eq(workflowRuns.triggerEventId, triggerId));
      return rows[0]?.status === 'waiting' ? rows[0] : null;
    }, 'restarted checkpoint waiting');
    const sandboxDispatches = h.dispatches
      .filter((entry) => entry.nodeId === 's-agent')
      .map((entry) => entry.attempt);
    expect(sandboxDispatches).toEqual(rejectFirst ? [1, 2] : [1]);

    await decideApproval(h, runId, '', 'approve', { attempt: targetAttempt });
    await waitForValue(async () => {
      const rows = await h.database.db
        .select()
        .from(workflowRuns)
        .where(eq(workflowRuns.triggerEventId, triggerId));
      return rows[0]?.status === 'succeeded' ? rows[0] : null;
    }, 'checkpoint approved and run completed');
  } finally {
    await h.close();
  }
}

describe('Issue #181 real run function with multi-item approval on local workflow runtime', () => {
  it('pauses items without failing the run, survives two consecutive approvals, and resumes after restart', async () => {
    const h = await createHarness();
    const runId = `run-${randomUUID()}`;
    const triggerId = `trigger-${runId}`;
    try {
      await seedRun(h, runId);
      await h.runtime.send({
        id: triggerId,
        name: RUN_REQUESTED_EVENT,
        data: { runId, workspaceId: WORKSPACE },
      });
      const firstState = await waitForValue(async () => {
        const rows = await h.database.db
          .select()
          .from(workflowRuns)
          .where(eq(workflowRuns.triggerEventId, triggerId));
        const row = rows[0];
        if (row?.status !== 'waiting') return null;
        const itemRows = await h.database.db
          .select()
          .from(runItems)
          .where(eq(runItems.runId, runId));
        const awaiting = itemRows.find((item) => item.state === 'awaiting_approval');
        return awaiting === undefined ? null : { row, awaiting, itemRows };
      }, 'run waiting for first approval');
      const waits = await h.database.db
        .select()
        .from(workflowWaits)
        .where(eq(workflowWaits.runId, firstState.row.id));
      expect(waits.some((wait) => wait.status === 'waiting')).toBe(true);
      expect(firstState.itemRows.filter((item) => item.state === 'failed')).toHaveLength(0);
      const business = (
        await h.database.db.select().from(runsTable).where(eq(runsTable.id, runId))
      )[0];
      expect(business?.status).toBe('queued');
      const firstItemKey = firstState.awaiting.itemKey;
      const secondItemKey = firstItemKey === 'item-a' ? 'item-b' : 'item-a';

      await decideApproval(h, runId, firstItemKey, 'approve');
      await waitForValue(async () => {
        const itemRows = await h.database.db
          .select()
          .from(runItems)
          .where(eq(runItems.runId, runId));
        const secondAwaiting = itemRows.find(
          (item) => item.itemKey === secondItemKey && item.state === 'awaiting_approval',
        );
        const firstApproved = itemRows.find(
          (item) => item.itemKey === firstItemKey && item.state === 'approved',
        );
        const pumpWaits = await h.database.db
          .select()
          .from(workflowWaits)
          .where(eq(workflowWaits.runId, firstState.row.id));
        return secondAwaiting !== undefined &&
          firstApproved !== undefined &&
          pumpWaits.some((wait) => wait.status === 'waiting')
          ? true
          : null;
      }, 'second item parked after first approval');
      expect(
        (
          await h.database.db
            .select()
            .from(workflowRuns)
            .where(eq(workflowRuns.id, firstState.row.id))
        )[0]?.status,
      ).toBe('waiting');

      // Restart the runtime between the two approvals; the surviving wait must keep working.
      await h.runtime.stop();
      await h.database.close();
      const h2 = await createHarness({ dir: h.dir, dataDir: h.dataDir });
      try {
        await decideApproval(h2, runId, secondItemKey, 'approve');
        await waitForValue(async () => {
          const rows = await h2.database.db
            .select()
            .from(workflowRuns)
            .where(eq(workflowRuns.id, firstState.row.id));
          return rows[0]?.status === 'succeeded' ? rows[0] : null;
        }, 'run succeeded after second approval');
        const business = (
          await h2.database.db.select().from(runsTable).where(eq(runsTable.id, runId))
        )[0];
        expect(business?.status).toBe('succeeded');
        const items = await h2.database.db
          .select()
          .from(runItems)
          .where(eq(runItems.runId, runId));
        expect(items.filter((item) => item.state === 'failed')).toHaveLength(0);
        expect(items.filter((item) => item.state === 'approved')).toHaveLength(2);
        const workflowRows = await h2.database.db
          .select()
          .from(workflowRuns)
          .where(eq(workflowRuns.functionId, firstState.row.functionId));
        expect(workflowRows.every((row) => row.status !== 'failed')).toBe(true);
      } finally {
        await h2.close();
      }
    } finally {
      await h.close().catch(() => undefined);
    }
  }, 45_000);

  for (const variant of [
    { label: 'with a revision instruction', revisionInstruction: 'please revise the draft' },
    { label: 'without a revision instruction', revisionInstruction: undefined },
    { label: 'with an empty revision instruction', revisionInstruction: '' },
  ] as const) {
    it(`rejecting a checkpoint ${variant.label} re-dispatches the sandbox and keeps the run waiting`, async () => {
      await runWholeStepRejectScenario(variant.revisionInstruction);
    }, 45_000);
  }

  it('keeps stop pending until an approval lookup finishes and issues no query after stop returns', async () => {
    const h = await createHarness();
    let releaseLookup!: () => void;
    const lookupGate = new Promise<void>((resolve) => {
      releaseLookup = resolve;
    });
    let approvalsSelects = 0;
    let armed = false;
    const originalSelect = h.database.db.select.bind(h.database.db);
    try {
      const runId = `run-stop-approval-${randomUUID()}`;
      const triggerId = `trigger-${runId}`;
      await seedRun(h, runId, { agentic: true });
      await h.runtime.send({ id: triggerId, name: RUN_REQUESTED_EVENT, data: { runId, workspaceId: WORKSPACE } });
      await waitForValue(async () => {
        const rows = await h.database.db
          .select()
          .from(workflowRuns)
          .where(eq(workflowRuns.triggerEventId, triggerId));
        return rows[0]?.status === 'waiting' ? rows[0] : null;
      }, 'sandbox wait before approval lookup');

      const wrapQuery = (query: unknown): unknown =>
        new Proxy(query as object, {
          get(target, property, receiver) {
            if (property === 'then') {
              return (resolve: (value: unknown) => unknown, reject: (reason: unknown) => unknown) =>
                lookupGate.then(() =>
                  (target as PromiseLike<unknown>).then(resolve, reject),
                );
            }
            const value = Reflect.get(target, property, receiver);
            return typeof value === 'function'
              ? (...args: unknown[]) => wrapQuery((value as (...a: unknown[]) => unknown).apply(target, args))
              : value;
          },
        });
      h.database.db.select = ((...args: Parameters<typeof originalSelect>) => {
        const query = originalSelect(...args);
        if (!armed) return query;
        return new Proxy(query, {
          get(target, property, receiver) {
            if (property === 'from') {
              return (table: unknown) => {
                const builder = (target.from as (value: unknown) => unknown)(table);
                if (armed && table === approvals) {
                  approvalsSelects += 1;
                  armed = false;
                  return wrapQuery(builder);
                }
                return builder;
              };
            }
            const value = Reflect.get(target, property, receiver);
            return typeof value === 'function' ? value.bind(target) : value;
          },
        });
      }) as typeof h.database.db.select;

      await h.database.db.insert(sandboxResults).values({
        runId,
        nodeId: 's-agent',
        itemKey: '',
        attempt: 1,
        idempotencyKey: `${runId}:1`,
        status: 'succeeded',
        artifacts: [{
          artifactId: `artifact-${runId}-a-out-1`,
          runId,
          nodeId: 'a-out',
          attempt: 1,
          inputHash: `sandbox-input-1`,
          type: 'markdown',
          summary: 'agent output',
          storageUri: `sl://local/runs/${runId}/attempt-1.md`,
          sizeBytes: 12,
          origin: 'run',
        }],
        error: null,
      });
      armed = true;
      await h.runtime.send({
        id: `sandbox-result-${runId}-1`,
        name: SANDBOX_RESULT_EVENT,
        data: { runId, nodeId: 's-agent', attempt: 1, idempotencyKey: `${runId}:1`, status: 'succeeded' },
      });
      await waitForValue(async () => (approvalsSelects >= 1 ? true : null), 'approval lookup blocked');

      let stopSettled = false;
      const stopPromise = h.runtime.stop().then(() => {
        stopSettled = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 80));
      expect(stopSettled).toBe(false);
      const beforeRelease = approvalsSelects;
      releaseLookup();
      await stopPromise;
      expect(stopSettled).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 80));
      expect(approvalsSelects).toBe(beforeRelease);
    } finally {
      releaseLookup();
      h.database.db.select = originalSelect;
      await h.close();
    }
  }, 30_000);

  it('resumes the approval gate after a crash between the replacement write and checkpoint registration', async () => {
    await runCrashBeforeApprovalScenario(true);
  }, 45_000);

  it('resumes the approval gate after a crash between the first write and checkpoint registration', async () => {
    await runCrashBeforeApprovalScenario(false);
  }, 45_000);

});
