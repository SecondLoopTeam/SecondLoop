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
  createSelfhostDurableRunner,
  createSelfhostRepository,
} from '@secondloop/adapters-selfhost';
import {
  approvals,
  artifacts as artifactsTable,
  canvasEvents,
  runItems,
  runs as runsTable,
  sandboxResults,
  workflowRuns,
  workflowSteps,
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

function aggregateGraph(): GraphIR {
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
    outputs: [port('out', JSON_SINGLE)],
    config: {},
  };
  const out: ArtifactNode = {
    id: 'a-out',
    nodeType: 'artifact',
    label: 'out',
    dataType: JSON_LIST,
  };
  return {
    graphId: 'g-aggregate',
    version: 1,
    blackboardSchemaVersion: 1,
    nodes: [source, step, out],
    edges: [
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
    ],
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
  dispatchEvents: Array<{ runId: string; nodeId: string; attempt: number; itemKey?: string }>;
  close: () => Promise<void>;
}

interface HarnessHooks {
  beforeRecordRunItem?: () => Promise<void>;
  beforeRecordArtifact?: (artifact: ArtifactEnvelope) => Promise<void>;
}

async function createHarness(
  existing?: { dir: string; dataDir: string },
  hooks: HarnessHooks = {},
): Promise<Harness> {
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
  const dispatchEvents: Array<{
    runId: string;
    nodeId: string;
    attempt: number;
    itemKey?: string;
  }> = [];
  const sandbox = {
    async dispatchSkillJob(payload: {
      runId: string;
      nodeId: string;
      attempt: number;
      itemKey?: string;
    }) {
      dispatches.push({
        nodeId: payload.nodeId,
        attempt: payload.attempt,
        ...(payload.itemKey === undefined || payload.itemKey === ''
          ? {}
          : { itemKey: payload.itemKey }),
      });
      dispatchEvents.push({
        runId: payload.runId,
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
  if (hooks.beforeRecordRunItem !== undefined && repository.recordRunItem !== undefined) {
    const originalRecordRunItem = repository.recordRunItem.bind(repository);
    repository.recordRunItem = async (params) => {
      await hooks.beforeRecordRunItem!();
      return originalRecordRunItem(params);
    };
  }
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
      if (hooks.beforeRecordArtifact !== undefined) await hooks.beforeRecordArtifact(artifact);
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
    dispatchEvents,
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
  options: { items?: Array<Record<string, unknown>>; agentic?: boolean; aggregate?: boolean } = {},
): Promise<void> {
  const graph =
    options.agentic === true
      ? agenticApprovalGraph()
      : options.aggregate === true
        ? aggregateGraph()
        : approvalGraph();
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

async function seedPreapprovedAgenticRun(h: Harness, runId: string): Promise<void> {
  await seedRun(h, runId, { agentic: true });
  await h.database.db.insert(approvals).values({
    runId,
    nodeId: 'a-out',
    itemKey: '',
    attempt: 1,
    decision: 'approve',
    selectedBranchNodeId: null,
    annotations: null,
    revisionInstruction: null,
    actorId: 'operator',
    idempotencyKey: `ik-${runId}-preapproved`,
  });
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
  extra: { attempt?: number; revisionInstruction?: string; nodeId?: string } = {},
): Promise<void> {
  const attempt = extra.attempt ?? 1;
  const nodeId = extra.nodeId ?? 'a-out';
  await h.database.db.insert(approvals).values({
    runId,
    nodeId,
    itemKey,
    attempt,
    decision,
    selectedBranchNodeId: null,
    annotations: null,
    revisionInstruction: extra.revisionInstruction ?? null,
    actorId: 'operator',
    idempotencyKey: `ik-${runId}-${nodeId}-${itemKey}-${String(attempt)}-${decision}`,
  });
  await h.runtime.send({
    id: `approval-${runId}-${nodeId}-${itemKey}-${String(attempt)}-${decision}`,
    name: APPROVAL_EVENT,
    data: {
      runId,
      nodeId,
      itemKey,
      attempt,
      decision,
      actorId: 'operator',
      idempotencyKey: `ik-${runId}-${nodeId}-${itemKey}-${String(attempt)}-${decision}`,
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

  it('keeps stop pending on a tracked recordRunItem and stops further row writes after return', async () => {
    let releaseRecord!: () => void;
    const recordGate = new Promise<void>((resolve) => {
      releaseRecord = resolve;
    });
    let recordStarted = false;
    let recordCalls = 0;
    const h = await createHarness(undefined, {
      beforeRecordRunItem: async () => {
        recordCalls += 1;
        if (!recordStarted) {
          recordStarted = true;
          await recordGate;
        }
      },
    });
    try {
      const runId = `run-stop-record-${randomUUID()}`;
      await seedRun(h, runId);
      await h.runtime.send({ name: RUN_REQUESTED_EVENT, data: { runId, workspaceId: WORKSPACE } });
      await waitForValue(async () => (recordStarted ? true : null), 'recordRunItem blocked');

      let stopSettled = false;
      const stopPromise = h.runtime.stop().then(() => {
        stopSettled = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 80));
      expect(stopSettled).toBe(false);
      const beforeRelease = recordCalls;
      releaseRecord();
      await Promise.race([
        stopPromise,
        new Promise((_, reject) => setTimeout(() => reject(new Error('stop did not settle after recordRunItem')), 2_000)),
      ]);
      expect(stopSettled).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 80));
      expect(recordCalls).toBe(beforeRelease);
    } finally {
      releaseRecord();
      await h.close();
    }
  }, 30_000);


  it('waits for an aggregate artifact write before stop returns', async () => {
    let releaseAggregate!: () => void;
    const aggregateGate = new Promise<void>((resolve) => {
      releaseAggregate = resolve;
    });
    let aggregateStarted = false;
    const h = await createHarness(undefined, {
      beforeRecordArtifact: async (artifact) => {
        if (artifact.artifactId.startsWith('aggregate:')) {
          aggregateStarted = true;
          await aggregateGate;
        }
      },
    });
    const originalInsert = h.database.db.insert.bind(h.database.db);
    let insertCalls = 0;
    h.database.db.insert = ((...args: Parameters<typeof originalInsert>) => {
      insertCalls += 1;
      return originalInsert(...args);
    }) as typeof h.database.db.insert;
    try {
      const runId = `run-stop-aggregate-${randomUUID()}`;
      await seedRun(h, runId, { aggregate: true });
      await h.runtime.send({ name: RUN_REQUESTED_EVENT, data: { runId, workspaceId: WORKSPACE } });
      await waitForValue(async () => (aggregateStarted ? true : null), 'aggregate artifact write blocked');

      let stopSettled = false;
      const stopPromise = h.runtime.stop().then(() => {
        stopSettled = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 80));
      expect(stopSettled).toBe(false);
      releaseAggregate();
      await Promise.race([
        stopPromise,
        new Promise((_, reject) => setTimeout(() => reject(new Error('stop did not settle after aggregate write')), 2_000)),
      ]);
      expect(stopSettled).toBe(true);
      expect(h.recorded.some((artifact) => artifact.artifactId.startsWith('aggregate:'))).toBe(true);
      const insertsAtStop = insertCalls;
      const eventsAtStop = h.events.length;
      await new Promise((resolve) => setTimeout(resolve, 80));
      expect(insertCalls).toBe(insertsAtStop);
      expect(h.events.length).toBe(eventsAtStop);
    } finally {
      releaseAggregate();
      h.database.db.insert = originalInsert;
      await h.close().catch(() => undefined);
    }
  }, 30_000);

  it('does not start the manual artifact read after stop wins at checkpoint replay', async () => {
    const h = await createHarness();
    let releaseReplay!: () => void;
    const replayGate = new Promise<void>((resolve) => {
      releaseReplay = resolve;
    });
    let approvalsSelects = 0;
    let artifactsSelects = 0;
    let replayBlocked = false;
    const originalSelect = h.database.db.select.bind(h.database.db);
    const wrapQuery = (query: unknown): unknown =>
      new Proxy(query as object, {
        get(target, property, receiver) {
          if (property === 'then') {
            return (resolve: (value: unknown) => unknown, reject: (reason: unknown) => unknown) =>
              replayGate.then(() =>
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
      return new Proxy(query, {
        get(target, property, receiver) {
          if (property === 'from') {
            return (table: unknown) => {
              const builder = (target.from as (value: unknown) => unknown)(table);
              if (table === approvals) {
                approvalsSelects += 1;
                if (approvalsSelects === 2 && !replayBlocked) {
                  replayBlocked = true;
                  return wrapQuery(builder);
                }
              }
              if (table === artifactsTable) artifactsSelects += 1;
              return builder;
            };
          }
          const value = Reflect.get(target, property, receiver);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
    }) as typeof h.database.db.select;
    try {
      const runId = `run-stop-replay-a-${randomUUID()}`;
      await seedPreapprovedAgenticRun(h, runId);
      await h.runtime.send({ name: RUN_REQUESTED_EVENT, data: { runId, workspaceId: WORKSPACE } });
      await waitForValue(async () => (replayBlocked ? true : null), 'checkpoint replay read blocked');

      artifactsSelects = 0;
      let stopSettled = false;
      const stopPromise = h.runtime.stop().then(() => {
        stopSettled = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 80));
      expect(stopSettled).toBe(false);
      releaseReplay();
      await Promise.race([
        stopPromise,
        new Promise((_, reject) => setTimeout(() => reject(new Error('stop did not settle after replay read')), 2_000)),
      ]);
      expect(stopSettled).toBe(true);
      expect(artifactsSelects).toBe(0);
    } finally {
      releaseReplay();
      h.database.db.select = originalSelect;
      await h.close().catch(() => undefined);
    }
  }, 30_000);

  it('waits for the manual artifact read already in flight at checkpoint replay', async () => {
    const h = await createHarness();
    let releaseArtifacts!: () => void;
    const artifactsGate = new Promise<void>((resolve) => {
      releaseArtifacts = resolve;
    });
    let approvalsSelects = 0;
    let artifactsSelects = 0;
    let armArtifacts = false;
    let artifactsBlocked = false;
    const originalSelect = h.database.db.select.bind(h.database.db);
    const wrapQuery = (query: unknown): unknown =>
      new Proxy(query as object, {
        get(target, property, receiver) {
          if (property === 'then') {
            return (resolve: (value: unknown) => unknown, reject: (reason: unknown) => unknown) =>
              artifactsGate.then(() =>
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
      return new Proxy(query, {
        get(target, property, receiver) {
          if (property === 'from') {
            return (table: unknown) => {
              const builder = (target.from as (value: unknown) => unknown)(table);
              if (table === approvals) {
                approvalsSelects += 1;
                if (approvalsSelects === 2) armArtifacts = true;
              }
              if (table === artifactsTable) {
                artifactsSelects += 1;
                if (armArtifacts && !artifactsBlocked) {
                  artifactsBlocked = true;
                  return wrapQuery(builder);
                }
              }
              return builder;
            };
          }
          const value = Reflect.get(target, property, receiver);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
    }) as typeof h.database.db.select;
    try {
      const runId = `run-stop-replay-b-${randomUUID()}`;
      await seedPreapprovedAgenticRun(h, runId);
      await h.runtime.send({ name: RUN_REQUESTED_EVENT, data: { runId, workspaceId: WORKSPACE } });
      await waitForValue(async () => (artifactsBlocked ? true : null), 'manual artifact read blocked');

      let stopSettled = false;
      const stopPromise = h.runtime.stop().then(() => {
        stopSettled = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 80));
      expect(stopSettled).toBe(false);
      releaseArtifacts();
      await Promise.race([
        stopPromise,
        new Promise((_, reject) => setTimeout(() => reject(new Error('stop did not settle after artifact read')), 2_000)),
      ]);
      expect(stopSettled).toBe(true);
      const selectsAtStop = artifactsSelects;
      await new Promise((resolve) => setTimeout(resolve, 80));
      expect(artifactsSelects).toBe(selectsAtStop);
    } finally {
      releaseArtifacts();
      h.database.db.select = originalSelect;
      await h.close().catch(() => undefined);
    }
  }, 30_000);

});

/**
 * Issue #191 [P1] R2-P0-1 (S8): a per-item producer's aggregate artifact is gated by
 * `run_items`, NEVER by the whole-step `pendingApprovalArtifactIds`. A persistent replay
 * (Pass 2) after both items were approved must still run the downstream whole step `s-b`
 * and produce `a-out`.
 */
function s8ReplayGraph(): GraphIR {
  const source: ArtifactNode = { id: 'a-src', nodeType: 'artifact', label: 'source', dataType: JSON_LIST };
  const element: StepNode = {
    id: 's-a',
    nodeType: 'step',
    label: 'element',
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
  const mid: ArtifactNode = {
    id: 'a-mid',
    nodeType: 'artifact',
    label: 'mid',
    dataType: MD_SINGLE,
    requiresApproval: true,
  };
  const whole: StepNode = {
    id: 's-b',
    nodeType: 'step',
    label: 'whole',
    kind: 'light',
    executionTier: 'fast',
    lightSpec: {
      mode: 'builtin_transform',
      transformOp: 'format_transform',
      transformConfig: { as: 'markdown' },
    },
    inputs: [port('in', MD_SINGLE)],
    outputs: [port('out', MD_SINGLE)],
    config: {},
  };
  const out: ArtifactNode = { id: 'a-out', nodeType: 'artifact', label: 'out', dataType: MD_SINGLE };
  const edges: BipartiteEdge[] = [
    { id: 'e-src-a', source: 'a-src', target: 's-a', direction: 'artifact_to_step', slot: 'item', kind: 'data', fanout: 'element' },
    { id: 'e-a-mid', source: 's-a', target: 'a-mid', direction: 'step_to_artifact', slot: 'out', kind: 'data' },
    { id: 'e-mid-b', source: 'a-mid', target: 's-b', direction: 'artifact_to_step', slot: 'in', kind: 'data' },
    { id: 'e-b-out', source: 's-b', target: 'a-out', direction: 'step_to_artifact', slot: 'out', kind: 'data' },
  ];
  return { graphId: 'g-s8-replay', version: 1, blackboardSchemaVersion: 1, nodes: [source, element, mid, whole, out], edges };
}

async function seedRunForGraph(
  h: Harness,
  runId: string,
  graph: GraphIR,
  entries: Array<Record<string, unknown>>,
): Promise<void> {
  const blackboard: BlackboardSnapshot = { version: 1, contentHash: 'bb', entries: {}, assetUris: {} };
  await h.database.db.insert(runsTable).values({
    id: runId,
    workspaceId: WORKSPACE,
    graphId: graph.graphId,
    graphVersion: graph.version,
    graphSnapshot: graph,
    blackboardSnapshot: blackboard,
    status: 'queued',
  });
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
    items: entries.map((entry, index) => ({
      elementId: index === 0 ? 'item-a' : 'item-b',
      inline: entry,
    })),
  });
}

describe('Issue #191 S8: persistent replay does not gate downstream on per-item aggregate artifacts', () => {
  it('runs the whole-step s-b and produces a-out after Pass 2 replay', async () => {
    const h = await createHarness();
    const runId = `run-s8-${randomUUID()}`;
    const triggerId = `trigger-s8-${runId}`;
    try {
      await seedRunForGraph(h, runId, s8ReplayGraph(), [{ text: 'one' }, { text: 'two' }]);
      await h.runtime.send({
        id: triggerId,
        name: RUN_REQUESTED_EVENT,
        data: { runId, workspaceId: WORKSPACE },
      });
      // Item approvals are processed one at a time: one parks and suspends the workflow, the
      // next runs after that approval event resumes it.
      const approvedKeys: string[] = [];
      for (let i = 0; i < 2; i += 1) {
        const next = await waitForValue(async () => {
          const rows = await h.database.db.select().from(runItems).where(eq(runItems.runId, runId));
          return (
            rows.find(
              (row) => row.state === 'awaiting_approval' && !approvedKeys.includes(row.itemKey),
            ) ?? null
          );
        }, 'S8 item awaiting approval');
        approvedKeys.push(next.itemKey);
        await decideApproval(h, runId, next.itemKey, 'approve', {
          attempt: next.attempt,
          nodeId: 'a-mid',
        });
      }
      const aOutWhere = and(
        eq(artifactsTable.runId, runId),
        eq(artifactsTable.nodeId, 'a-out'),
        eq(artifactsTable.itemKey, ''),
      );
      await waitForValue(async () => {
        const rows = await h.database.db.select().from(artifactsTable).where(aOutWhere);
        return rows.length > 0 ? rows : null;
      }, 'S8 pass 1 a-out produced');

      // Simulate the crash window between a-mid's aggregate row existing and s-b recording
      // a-out: remove a-out, then trigger a persistent replay (Pass 2).
      await h.database.db.delete(artifactsTable).where(aOutWhere);
      // A terminal business run is never re-launched by the runtime; reset it so the replay is
      // actually executed (the crash window is before the run settled).
      await h.database.db
        .update(runsTable)
        .set({ status: 'queued' })
        .where(eq(runsTable.id, runId));
      const replayTrigger = `trigger-s8-replay-${runId}`;
      await h.runtime.send({
        id: replayTrigger,
        name: RUN_REQUESTED_EVENT,
        data: { runId, workspaceId: WORKSPACE },
      });
      await waitForValue(async () => {
        const rows = await h.database.db.select().from(artifactsTable).where(aOutWhere);
        return rows.length > 0 ? rows : null;
      }, 'S8 pass 2 a-out re-produced');
      const replayWorkflow = await workflowRunForTrigger(h, replayTrigger);
      await waitForValue(async () => {
        const rows = await h.database.db
          .select()
          .from(workflowRuns)
          .where(eq(workflowRuns.id, replayWorkflow.id));
        return rows[0]?.status === 'succeeded' ? true : null;
      }, 'S8 replay workflow succeeded');
      const aOutRows = await h.database.db.select().from(artifactsTable).where(aOutWhere);
      expect(aOutRows.length).toBeGreaterThan(0);
    } finally {
      await h.close().catch(() => undefined);
    }
  }, 45_000);
});

async function seedSharedSourceAgenticRun(
  h: Harness,
  runId: string,
  shared: { inputHash: string; storageUri: string; sizeBytes: number },
): Promise<void> {
  const graph = agenticApprovalGraph();
  const blackboard: BlackboardSnapshot = { version: 1, contentHash: 'bb', entries: {}, assetUris: {} };
  await h.database.db.insert(runsTable).values({
    id: runId,
    workspaceId: WORKSPACE,
    graphId: graph.graphId,
    graphVersion: graph.version,
    graphSnapshot: graph,
    blackboardSnapshot: blackboard,
    status: 'queued',
  });
  await h.database.db.insert(artifactsTable).values({
    id: `seed-source-${runId}`,
    workspaceId: WORKSPACE,
    runId,
    nodeId: 'a-src',
    attempt: 1,
    inputHash: shared.inputHash,
    type: 'markdown',
    summary: 'seed source',
    storageUri: shared.storageUri,
    sizeBytes: shared.sizeBytes,
    origin: 'run',
    itemKey: '',
    items: null,
  });
}

/**
 * Issue #191 [P0] F01 end-to-end (real PGlite + local workflow runtime + run-function):
 * A explicitly approves its requiresApproval artifact → B reuses it免审 with no dispatch;
 * rejecting B with NO revision instruction invalidates the borrowed source artifact; both
 * a replay of B and a fresh C must therefore re-execute (not reuse the rejected bytes).
 */
describe('Issue #191 F01 end-to-end: cross-run reuse needs source approval; reject with no opinion invalidates', () => {
  it('A approved → B reuses; reject B with no opinion → B replay and C re-dispatch', async () => {
    const h = await createHarness();
    const suffix = randomUUID().slice(0, 8);
    const runA = `run-f01-a-${suffix}`;
    const runB = `run-f01-b-${suffix}`;
    const runC = `run-f01-c-${suffix}`;
    try {
      const bytes = Buffer.from('# shared source brief', 'utf8');
      const storageUri = await h.deps.storage.putObject(
        `seed/f01-shared-${suffix}.md`,
        new Uint8Array(bytes).buffer,
        'text/markdown',
      );
      const shared = {
        inputHash: `f01-shared-src-${suffix}`,
        storageUri,
        sizeBytes: bytes.byteLength,
      };
      const runner = createSelfhostDurableRunner({
        db: h.database.db,
        eventSink: { send: async (event) => { await h.runtime.send(event as never); } },
      }).runner;
      const reportResult = async (
        runId: string,
        attempt: number,
        artifactId: string,
      ): Promise<void> => {
        const artifact: ArtifactEnvelope = {
          artifactId,
          runId,
          nodeId: 'a-out',
          attempt,
          inputHash: 'sandbox-input',
          type: 'markdown',
          summary: `agent output ${runId}#${String(attempt)}`,
          storageUri: `sl://local/${runId}/${String(attempt)}.md`,
          sizeBytes: 12,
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
      const waitWorkflowStatus = async (triggerId: string, status: string) => {
        const wf = await workflowRunForTrigger(h, triggerId);
        return await waitForValue(async () => {
          const rows = await h.database.db
            .select()
            .from(workflowRuns)
            .where(eq(workflowRuns.id, wf.id));
          return rows[0]?.status === status ? rows[0] : null;
        }, `workflow ${triggerId} ${status}`);
      };

      // --- A: dispatch → sandbox result → explicit approve → succeeded ---
      await seedSharedSourceAgenticRun(h, runA, shared);
      const triggerA = `trigger-f01-a-${suffix}`;
      await h.runtime.send({
        id: triggerA,
        name: RUN_REQUESTED_EVENT,
        data: { runId: runA, workspaceId: WORKSPACE },
      });
      await waitForValue(
        async () =>
          h.dispatchEvents.some((entry) => entry.runId === runA && entry.nodeId === 's-agent')
            ? true
            : null,
        'F01 A dispatched',
      );
      const artAId = `art-f01-a-${suffix}`;
      await reportResult(runA, 1, artAId);
      await waitForValue(
        async () =>
          h.recorded.some(
            (artifact) => artifact.runId === runA && artifact.nodeId === 'a-out' && artifact.attempt === 1,
          )
            ? true
            : null,
        'F01 A recorded a-out',
      );
      await runner.sendHumanSignal(runA, 'a-out', 1, {
        decision: 'approve',
        actorId: 'operator',
        idempotencyKey: `ik-f01-a-${suffix}`,
      });
      await waitWorkflowStatus(triggerA, 'succeeded');

      // --- B: same source hash → reuses A's explicitly approved artifact免审, no dispatch ---
      await seedSharedSourceAgenticRun(h, runB, shared);
      const triggerB = `trigger-f01-b-${suffix}`;
      await h.runtime.send({
        id: triggerB,
        name: RUN_REQUESTED_EVENT,
        data: { runId: runB, workspaceId: WORKSPACE },
      });
      await waitWorkflowStatus(triggerB, 'succeeded');
      expect(h.dispatchEvents.filter((entry) => entry.runId === runB)).toEqual([]);

      // B's durable log persisted its borrowed artifact_ready (the harness event bus is in
      // memory only, so write the canvas_events row production would have persisted).
      await h.database.db.insert(canvasEvents).values({
        runId: runB,
        seq: 1,
        nodeId: 'a-out',
        attempt: 1,
        itemKey: null,
        ts: Date.now(),
        kind: 'artifact_ready',
        payload: { artifactId: artAId, fromCache: true, sourceRunId: runA },
      });

      // --- Reject B with NO revision instruction → invalidates the borrowed artA ---
      await runner.sendHumanSignal(runB, 'a-out', 1, {
        decision: 'reject',
        actorId: 'operator',
        idempotencyKey: `ik-f01-b-reject-${suffix}`,
      });
      const artARow = (
        await h.database.db.select().from(artifactsTable).where(eq(artifactsTable.id, artAId))
      )[0];
      expect(artARow?.invalidated).toBe(true);
      const artAKept = (
        await h.database.db.select().from(artifactsTable).where(eq(artifactsTable.id, artAId))
      )[0];
      expect(artAKept).toBeDefined(); // historical preview/download stays readable

      // --- B replay: rejected source must not be reused → re-dispatch ---
      // A terminal business run is never re-launched by the runtime; simulate a durable replay
      // of an in-flight B (status reset out of terminal) after the reject invalidated artA.
      await h.database.db
        .update(runsTable)
        .set({ status: 'queued' })
        .where(eq(runsTable.id, runB));
      const replayTriggerB = `trigger-f01-b-replay-${suffix}`;
      await h.runtime.send({
        id: replayTriggerB,
        name: RUN_REQUESTED_EVENT,
        data: { runId: runB, workspaceId: WORKSPACE },
      });
      await waitForValue(
        async () =>
          h.dispatchEvents.some((entry) => entry.runId === runB && entry.nodeId === 's-agent')
            ? true
            : null,
        'F01 B replay re-dispatched',
      );

      // --- C: fresh run with same source hash must NOT reuse the rejected artifact ---
      await seedSharedSourceAgenticRun(h, runC, shared);
      const triggerC = `trigger-f01-c-${suffix}`;
      await h.runtime.send({
        id: triggerC,
        name: RUN_REQUESTED_EVENT,
        data: { runId: runC, workspaceId: WORKSPACE },
      });
      await waitForValue(
        async () =>
          h.dispatchEvents.some((entry) => entry.runId === runC && entry.nodeId === 's-agent')
            ? true
            : null,
        'F01 C re-dispatched (did not reuse)',
      );
    } finally {
      await h.close().catch(() => undefined);
    }
  }, 60_000);
});
