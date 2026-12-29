import { describe, expect, it } from 'vitest';
import type {
  ArtifactEnvelope,
  ArtifactItem,
  ArtifactNode,
  BipartiteEdge,
  BlackboardSnapshot,
  CanvasStreamEvent,
  DataTypeSpec,
  EventBusPort,
  GraphIR,
  GraphNode,
  RecordRunItemParams,
  RepositoryPort,
  RunItemRecord,
  SandboxPort,
  StepNode,
} from '@secondloop/core';
import { GraphInterpreter } from '@secondloop/core';
import type { RepositoryDb } from '@secondloop/db';
import type { Inngest } from 'inngest';
import { createSelfhostDurableRunner } from '@secondloop/adapters-selfhost';
import { artifacts, runs } from '@secondloop/db/schema';
import { replayAttemptState } from './run-function.js';

/**
 * A transaction-aware in-memory stand-in for the durable runner's DB, enough to drive
 * `sendHumanSignal` end-to-end here (the real PGlite boundary coverage lives in the adapter
 * test `artifact-invalidation-pglite.test.ts`). `select` resolves a trusted run workspace and
 * an owning artifact row so a reject can bind an exact artifact id.
 */
function fakeApprovalDb(opts?: { workspaceId?: string; artifactId?: string }): {
  db: RepositoryDb;
  inserted: Array<Record<string, unknown>>;
  updated: Array<Record<string, unknown>>;
} {
  const inserted: Array<Record<string, unknown>> = [];
  const updated: Array<Record<string, unknown>> = [];
  const make = () => {
    const rowsFor = (table: unknown): Array<Record<string, unknown>> => {
      if (table === runs) return [{ workspaceId: opts?.workspaceId ?? 'ws' }];
      if (table === artifacts) {
        return opts?.artifactId ? [{ id: opts.artifactId, origin: 'run' }] : [];
      }
      return [];
    };
    const select = (_cols: unknown) => ({
      from: (table: unknown) => ({
        where: (_cond: unknown) => {
          const resolve = async () => rowsFor(table);
          return {
            limit: resolve,
            orderBy: (_dir: unknown) => resolve(),
          };
        },
      }),
    });
    const insert = (_table: unknown) => ({
      values: (values: Record<string, unknown>) => ({
        onConflictDoNothing: () => ({
          returning: async () => {
            inserted.push(values);
            return [{ idempotencyKey: 'k' }];
          },
        }),
      }),
    });
    const update = (_table: unknown) => ({
      set: (values: Record<string, unknown>) => ({
        where: (_cond: unknown) => ({
          returning: async () => {
            updated.push(values);
            return [{ id: opts?.artifactId ?? 'a' }];
          },
        }),
      }),
    });
    return { select, insert, update };
  };
  const exec = make();
  const db = {
    ...exec,
    transaction: async (cb: (tx: typeof exec) => Promise<unknown>) => cb(exec),
  };
  return { db: db as unknown as RepositoryDb, inserted, updated };
}

/**
 * Issue #52 stage B review 复审 #3: a per-item rejection must fold its correction exactly once.
 *
 * The durable replay seeds the corrections from the `approvals` log *and* re-enters the parked
 * item's wait, which recovers the same row — so a naive append produced `['shorter', 'shorter']`
 * and the retried attempt hashed differently from the attempt a later pass recomputed from the
 * log alone. This drives the real write path (the durable runner's `sendHumanSignal`, which the
 * reject route calls), the real `replayAttemptState`, and the real interpreter's Pass 2 wake and
 * Pass 3 running replay, asserting one correction and one stable hash on both passes.
 */

const JSON_SINGLE: DataTypeSpec = { media: 'json', cardinality: 'single' };
const JSON_LIST: DataTypeSpec = { media: 'json', cardinality: 'list', elementType: JSON_SINGLE };

function listArtifact(nodeId: string, elementIds: string[]): ArtifactEnvelope {
  const items: ArtifactItem[] = elementIds.map((elementId) => ({
    elementId,
    title: `title-${elementId}`,
    inline: { elementId, content: `content-${elementId}` },
  }));
  return {
    artifactId: `artifact-${nodeId}`,
    runId: 'seed-run',
    nodeId,
    attempt: 1,
    inputHash: 'src-hash',
    type: 'json',
    summary: `${elementIds.length} items`,
    storageUri: `artifacts/${nodeId}.json`,
    sizeBytes: 10,
    items,
  };
}

function itemEnvelope(nodeId: string, itemKey: string, inputHash: string): ArtifactEnvelope {
  return {
    artifactId: `item-${nodeId}-${itemKey}`,
    runId: 'run-1',
    nodeId,
    attempt: 1,
    inputHash,
    type: 'json',
    summary: `result-${itemKey}`,
    storageUri: `artifacts/${nodeId}/${itemKey}.json`,
    sizeBytes: 5,
    itemKey,
  };
}

function blackboard(): BlackboardSnapshot {
  return { version: 1, contentHash: 'bb', entries: {}, assetUris: {} };
}

/** Entry list → one element step `s-draft` whose artifact `a-draft` requires approval. */
function graph(): GraphIR {
  const step: StepNode = {
    id: 's-draft',
    nodeType: 'step',
    label: 'draft',
    kind: 'skill',
    executionTier: 'fast',
    skillRef: { skillId: 'skill-draft', skillVersion: '1.0.0' },
    inputs: [{ slot: 'item', label: 'item', required: true, dataType: JSON_SINGLE }],
    outputs: [{ slot: 'out', label: 'out', required: true, dataType: JSON_LIST }],
    config: {},
  };
  const nodes: GraphNode[] = [
    { id: 'a-src', nodeType: 'artifact', label: 'src', dataType: JSON_LIST },
    step,
    {
      id: 'a-draft',
      nodeType: 'artifact',
      label: 'draft',
      dataType: JSON_LIST,
      requiresApproval: true,
    } as ArtifactNode,
  ];
  const edges: BipartiteEdge[] = [
    {
      id: 'e-src',
      source: 'a-src',
      target: 's-draft',
      direction: 'artifact_to_step',
      slot: 'item',
      kind: 'data',
      fanout: 'element',
    },
    {
      id: 'e-draft',
      source: 's-draft',
      target: 'a-draft',
      direction: 'step_to_artifact',
      slot: 'out',
      kind: 'data',
    },
  ];
  return { graphId: 'g-reject', version: 1, nodes, edges, blackboardSchemaVersion: 1 };
}

function repository(
  rows: RunItemRecord[],
): RepositoryPort & { cache: Map<string, ArtifactEnvelope> } {
  const cache = new Map<string, ArtifactEnvelope>();
  return {
    cache,
    async findCachedArtifactByInputHash(_workspaceId: string, inputHash: string) {
      return cache.get(inputHash) ?? null;
    },
    async recordRunItem(params: RecordRunItemParams) {
      rows.push({
        runId: params.runId,
        nodeId: params.nodeId,
        itemKey: params.itemKey,
        lineageId: params.lineageId ?? null,
        attempt: params.attempt,
        state: params.state,
        variantHash: params.variantHash ?? null,
        inputHash: params.inputHash ?? null,
        error: params.error ?? null,
      });
    },
    async listRunItems() {
      return rows;
    },
  } as unknown as RepositoryPort & { cache: Map<string, ArtifactEnvelope> };
}

const noopSandbox: SandboxPort = {
  async dispatchSkillJob() {
    return { jobId: 'unused' };
  },
  async steerRunningJob() {},
  async abortJob() {},
  async killJob() {},
};

function eventBus(): EventBusPort {
  return {
    async publish() {},
    async replayAfterSeq() {
      return [];
    },
    async subscribe() {
      return () => {};
    },
  };
}

/** Write one reject through the durable layer's real approval writer and read the row back. */
async function rejectionRow(params: {
  itemKey: string;
  instruction: string;
}): Promise<{ nodeId: string; itemKey: string; attempt: number; decision: string; revisionInstruction: string | null }> {
  const { db, inserted } = fakeApprovalDb({ workspaceId: 'ws', artifactId: `artifact-a-draft-${params.itemKey}` });
  const runner = createSelfhostDurableRunner({
    db,
    eventSink: { send: async () => undefined },
  }).runner;
  await runner.sendHumanSignal(
    'run-1',
    'a-draft',
    1,
    {
      decision: 'reject',
      revisionInstruction: params.instruction,
      actorId: 'op',
      idempotencyKey: `k-${params.itemKey}`,
    },
    params.itemKey,
  );
  expect(inserted).toHaveLength(1);
  const row = inserted[0] as Record<string, unknown>;
  return {
    nodeId: row['nodeId'] as string,
    itemKey: row['itemKey'] as string,
    attempt: row['attempt'] as number,
    decision: row['decision'] as string,
    revisionInstruction: row['revisionInstruction'] as string | null,
  };
}

interface AttemptCapture {
  attempt: number;
  instructions: string[];
  inputHash: string;
}

async function runPass(params: {
  approvalRows: Awaited<ReturnType<typeof rejectionRow>>[];
  runItemRows: Array<{ nodeId: string; itemKey: string; attempt: number; state: string }>;
}): Promise<AttemptCapture[]> {
  const state = replayAttemptState({
    graph: graph(),
    approvalRows: params.approvalRows,
    sandboxResultRows: [],
    runItemRows: params.runItemRows,
  });
  const rows = [...params.runItemRows] as RunItemRecord[];
  const repo = repository(rows);
  const interpreter = new GraphInterpreter({
    sandbox: noopSandbox,
    eventBus: eventBus(),
    repository: repo,
    recordArtifact: async (artifact) => {
      repo.cache.set(artifact.inputHash, artifact);
    },
  });
  const calls: AttemptCapture[] = [];
  await interpreter.run({
    runId: 'run-1',
    graph: graph(),
    blackboard: blackboard(),
    workspaceId: 'ws',
    // The attempt-1 artifact e1 parked on, as the durable log would already hold it: without it
    // the re-entry cannot resume the wait and would re-run attempt 1 itself.
    seedArtifacts: new Map<string, ArtifactEnvelope>([
      ['a-src', listArtifact('a-src', ['e1', 'e2'])],
      ['a-draft#e1', itemEnvelope('a-draft', 'e1', 'attempt-1-hash')],
    ]),
    nextAttemptByNode: new Map(state.nextAttemptByNode),
    itemRevisionInstructionsByItem: new Map(state.itemRevisionInstructionsByItem),
    itemConcurrency: 2,
    // Pass 2 recovers the parked decision from the row; a fresh attempt 2 is unattended (null =
    // approved). Only item e1 was ever rejected, so its attempt 1 decision is the one recovered.
    requestApproval: async (request) => {
      if ((request.itemKey ?? '') !== 'e1' || request.attempt !== 1) return null;
      return {
        decision: 'reject',
        revisionInstruction: params.approvalRows[0]?.revisionInstruction ?? undefined,
        actorId: 'op',
        idempotencyKey: 'k-e1',
      };
    },
    executeNode: async (context) => {
      calls.push({
        attempt: context.attempt,
        instructions: [...context.revisionInstructions],
        inputHash: context.planned.inputHash,
      });
      return {
        status: 'succeeded',
        artifact: itemEnvelope(context.outputArtifact.id, context.itemKey ?? '', context.planned.inputHash),
      };
    },
  });
  return calls;
}

describe('item rejection folds its correction once across replay passes (review 复审 #3)', () => {
  it('Pass 2 wake and Pass 3 running replay retry e1 with one correction and one hash', async () => {
    const approval = await rejectionRow({ itemKey: 'e1', instruction: 'shorter' });
    // The real writer put the item on the row — that is what makes the per-item lookup hit.
    expect(approval).toMatchObject({ itemKey: 'e1', decision: 'reject', revisionInstruction: 'shorter' });

    // Pass 2: the item is parked `awaiting_approval` at attempt 1; the wake recovers the reject.
    const pass2 = await runPass({
      approvalRows: [approval],
      runItemRows: [{ nodeId: 's-draft', itemKey: 'e1', attempt: 1, state: 'awaiting_approval' }],
    });
    const retry2 = pass2.find((call) => call.attempt === 2);
    expect(retry2?.instructions).toEqual(['shorter']);
    // The sibling never sees the correction.
    const sibling = pass2.filter((call) => call.attempt === 1 && call !== retry2);
    expect(sibling.every((call) => call.instructions.length === 0)).toBe(true);

    // Pass 3: a running attempt-2 row replays the retry without the parked row above.
    const pass3 = await runPass({
      approvalRows: [approval],
      runItemRows: [{ nodeId: 's-draft', itemKey: 'e1', attempt: 2, state: 'running' }],
    });
    const retry3 = pass3.find((call) => call.attempt === 2);
    expect(retry3?.instructions).toEqual(['shorter']);
    // Same correction, same attempt → same input hash, so the retry's identity is stable.
    expect(retry3?.inputHash).toBe(retry2?.inputHash);
  });
});
