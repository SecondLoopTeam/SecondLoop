import { describe, expect, it } from 'vitest';
import { createSelfhostRepository } from '@secondloop/adapters-selfhost';
import {
  GraphInterpreter,
  SKILL_EVOLVE_REQUESTED_EVENT,
  type ArtifactEnvelope,
  type BipartiteEdge,
  type BlackboardSnapshot,
  type CanvasStreamEvent,
  type DataTypeSpec,
  type EventBusPort,
  type GraphIR,
  type NodeExecutionContext,
  type NodeOutcome,
  type RepositoryPort,
  type SandboxPort,
} from '@secondloop/core';
import type { Dependencies } from './deps.js';
import {
  ItemApprovalPump,
  MAX_BASE_RUN_DEPTH,
  resolveBaseRunChain,
  type ApprovalPumpStep,
  loadExistingArtifacts,
  replayOnceOnlyKeys,
  selectBranchDecisions,
  replayAttemptState,
  stepId,
  awaitSandboxResult,
  nodeWasAborted,
  loadOrProbeSandboxResult,
  outcomeForUnsuccessfulSandboxResult,
  outcomeForMissingSandboxArtifact,
  requestSkillEvolutionForAttempt,
} from './run-function.js';
import { usageFromEvents } from './routes.js';
import { loadRecordedSandboxResult, loadSandboxResult } from './sandbox-results.js';
import { withDb, type SqlClient } from '../test/run-lifecycle-support.js';
import { resolveLatestVariantScriptCount } from './skill-run-insights.js';

/**
 * Which stored row a rerun or continuation seeds downstream.
 *
 * A node can carry two rows — the AI original and a `manual` edit — and `loadExistingArtifacts`
 * used to keep whichever the database returned last, so a rerun could hand the AI draft to the
 * next step while the canvas showed the edit. It now routes through `pickArtifactRow`, the same
 * rule the canvas uses, which is what this pins.
 */

function row(overrides: Record<string, unknown>): Record<string, unknown> {
  return {
    id: 'ai-row',
    workspaceId: 'ws-test',
    runId: 'run-1',
    nodeId: 'a-draft',
    attempt: 1,
    inputHash: 'hash',
    type: 'markdown',
    summary: 'summary',
    storageUri: 'sl://local/x.md',
    sizeBytes: 10,
    manifestUri: null,
    previewMeta: null,
    origin: 'run',
    createdAt: new Date(),
    ...overrides,
  };
}

function depsWithRows(
  rows: Array<Record<string, unknown>>,
  seen?: unknown[],
): Dependencies {
  const chain = {
    from: () => chain,
    where: (condition: unknown) => {
      seen?.push(condition);
      // A drizzle query is thenable *and* chainable: `.where(...)` alone resolves, while
      // `.where(...).limit(1)` also resolves. Handing back a promise with a `limit` that
      // returns itself covers both call shapes these readers use.
      return Object.assign(Promise.resolve(rows), { limit: async () => rows });
    },
  };
  return { db: { select: () => chain } } as unknown as Dependencies;
}

describe('loadExistingArtifacts', () => {
  it('seeds the manual row over the AI row regardless of database order', async () => {
    const ai = row({ id: 'ai-row', origin: 'run' });
    const manual = row({ id: 'manual-row', origin: 'manual', inputHash: 'manual:ai-row:1' });

    // Both orders: the old map-by-node let the last row win, so order was the bug.
    for (const rows of [
      [ai, manual],
      [manual, ai],
    ]) {
      const seeded = await loadExistingArtifacts(depsWithRows(rows), 'run-1');
      expect(seeded.get('a-draft')?.artifactId).toBe('manual-row');
    }
  });

  it('keeps the higher attempt when only AI rows exist', async () => {
    const first = row({ id: 'first', attempt: 1 });
    const second = row({ id: 'second', attempt: 2 });

    const seeded = await loadExistingArtifacts(depsWithRows([first, second]), 'run-1');
    expect(seeded.get('a-draft')?.artifactId).toBe('second');
  });

  it('seeds a human_relay row over the AI row from the base run it replaced', async () => {
    const ai = row({ id: 'ai-row', runId: 'run-base', origin: 'run' });
    const relay = row({
      id: 'relay-row',
      runId: 'run-next',
      origin: 'human_relay',
      inputHash: 'relay:run-next:a-draft:1',
    });

    // A continuation reads both runs; the relay is the current output for this node and must
    // be what downstream consumes, ahead of the base run's AI draft.
    const seeded = await loadExistingArtifacts(
      depsWithRows([ai, relay]),
      'run-next',
      'run-base',
    );
    expect(seeded.get('a-draft')?.artifactId).toBe('relay-row');
  });

  it('prefers this run’s AI row over the base run’s relay on a replay', async () => {
    // A downstream re-run (run3) re-computed the step and wrote its own AI row; the base run
    // (run2) still holds the older human_relay it superseded. On an Inngest replay the two
    // rows are read together, and `originRank` would pick run2's relay (rank 1) over run3's
    // fresh AI row (rank 0). Preferring this run's rows keeps the new AI output (P0-A).
    const freshAi = row({ id: 'run3-ai', runId: 'run3', origin: 'run' });
    const staleRelay = row({
      id: 'run2-relay',
      runId: 'run2',
      origin: 'human_relay',
      inputHash: 'relay:run2:a-draft:1',
    });

    const seeded = await loadExistingArtifacts(
      depsWithRows([staleRelay, freshAi]),
      'run3',
      'run2',
    );
    expect(seeded.get('a-draft')?.artifactId).toBe('run3-ai');
  });
});


/**
 * A partial re-run has to read two runs, not one.
 *
 * `POST /runs/:runId/nodes/:nodeId/rerun` starts a *new* run seeded at one step; everything
 * upstream of that step keeps the bytes the previous run produced. Only this run's rows were
 * loaded, so the seeded step dispatched with an empty `/workspace/input` and its container
 * failed on `cannot read output manifest` — a message that says nothing about a missing
 * upstream. The parent run has to be in the query.
 */
describe('loadExistingArtifacts on a partial re-run', () => {
  it('reads the base run too, so upstream artifacts are not lost', async () => {
    const filters: unknown[] = [];
    const upstream = row({ id: 'from-base', nodeId: 'note', runId: 'run-base' });

    const seeded = await loadExistingArtifacts(
      depsWithRows([upstream], filters),
      'run-next',
      'run-base',
    );

    expect(seeded.get('note')?.artifactId).toBe('from-base');
    // One condition naming both run ids, rather than two sequential queries: the rule that
    // picks a version per node has to see both candidates at once, or the base run's copy
    // and this run's copy would be picked between separately.
    expect(filters).toHaveLength(1);
    expect(boundValues(filters[0])).toEqual(expect.arrayContaining(['run-next', 'run-base']));
  });
});


/**
 * The literal parameters a drizzle condition binds.
 *
 * `JSON.stringify` cannot see them: a `SQL` object points back at its table, which points
 * back at the column. The chunks hold the bound values directly, so reading those is both
 * possible and exactly what the query will compare against.
 */
function boundValues(node: unknown, out: string[] = []): string[] {
  if (Array.isArray(node)) {
    for (const entry of node) boundValues(entry, out);
    return out;
  }
  if (typeof node === 'string') {
    out.push(node);
    return out;
  }
  if (typeof node === 'object' && node !== null) {
    // A `SQL` object holds its pieces in `queryChunks`; a bound parameter chunk holds the
    // value directly. A column chunk carries its table and type, which is not data.
    const chunks = (node as { queryChunks?: unknown }).queryChunks;
    if (chunks !== undefined) boundValues(chunks, out);
    const value = (node as { value?: unknown }).value;
    if (value !== undefined) boundValues(value, out);
  }
  return out;
}


/**
 * A sandbox step's usage has to reach the step's outcome, not stop at the row.
 *
 * The callback writes `{promptTokens, completionTokens, sandboxSeconds, modelCalls}` into
 * `sandbox_results`. Reading back only the artifact left that column stranded, so a node
 * that ran a model five times showed "0 tokens, 0s" on the card — indistinguishable from a
 * cache hit that did no work at all. Both come from the same row and are read together.
 */
describe('loadSandboxResult', () => {
  it('returns the artifact and the container usage from the same row', async () => {
    const usage = { promptTokens: 2560, completionTokens: 480, sandboxSeconds: 42, modelCalls: 5 };
    const artifact = { artifactId: 'job-1:cover.png', nodeId: 'cover' };
    const result = await loadSandboxResult(
      depsWithRows([{ artifacts: [artifact], usage }]),
      'run-1',
      'make-cover',
      1,
    );

    expect(result.artifact).toEqual(artifact);
    expect(result.usage).toEqual(usage);
  });

  it('reports no usage rather than zeros when the row has none', async () => {
    // A null column must stay absent: a fabricated `{0,0,0,0}` would be reported as a real
    // measurement of zero, which is the very thing this read is meant to stop.
    const result = await loadSandboxResult(
      depsWithRows([{ artifacts: [], usage: null }]),
      'run-1',
      'make-cover',
      1,
    );

    expect(result.artifact).toBeNull();
    expect(result.usage).toBeUndefined();
  });
});

/**
 * The fallback for a missed callback event.
 *
 * `waitForEvent` only observes events sent after it registers, so with two sandbox steps in
 * one wave a fast container can report before its sibling is waiting. The row is written
 * regardless, so a miss must read it rather than time out: without this the run sat in
 * `running` forever with both containers already exited and both rows `succeeded`.
 */
describe('loadRecordedSandboxResult', () => {
  it('reports the recorded status so a missed event is not a timeout', async () => {
    const result = await loadRecordedSandboxResult(
      depsWithRows([{ status: 'succeeded', error: null }]),
      'run-1',
      'make-cover',
      1,
    );
    expect(result).toEqual({ status: 'succeeded' });
  });

  it('carries the container error through when the node failed', async () => {
    const result = await loadRecordedSandboxResult(
      depsWithRows([{ status: 'failed', error: 'skill exited 1' }]),
      'run-1',
      'make-cover',
      1,
    );
    expect(result).toEqual({ status: 'failed', error: 'skill exited 1' });
  });

  it('carries the container usage an aborted row recorded', async () => {
    const usage = { promptTokens: 2_228_101, completionTokens: 44_425, sandboxSeconds: 697, modelCalls: 58, durationMs: 696_958 };
    const result = await loadRecordedSandboxResult(
      depsWithRows([{ status: 'aborted', error: 'operator aborted', usage }]),
      'run-1',
      'make-cover',
      1,
    );
    expect(result).toEqual({ status: 'aborted', error: 'operator aborted', usage });
  });

  it('answers null when the container has not reported at all', async () => {
    // Only then is the run genuinely out of time, which is what the caller turns into a
    // timeout and a killed container.
    expect(
      await loadRecordedSandboxResult(depsWithRows([]), 'run-1', 'make-cover', 1),
    ).toBeNull();
  });
});

/**
 * P0-2b wiring: `replayOnceOnlyKeys` feeds `interpreter.run`, so a durable replay does not
 * stack "排队→开始" pairs.
 *
 * The interpreter test pins the suppression itself. This one pins the run-function side —
 * that the keys are collected from the durable log and that a replay driven by them emits
 * no second `node_queued`/`node_started`.
 */
const MD: DataTypeSpec = { media: 'markdown', cardinality: 'single' };

function tinyGraph(): GraphIR {
  const nodes = [
    { id: 'a-topic', nodeType: 'artifact' as const, label: 'topic', dataType: { ...MD } },
    {
      id: 's-draft',
      nodeType: 'step' as const,
      label: 'draft',
      kind: 'skill' as const,
      executionTier: 'agentic' as const,
      skillRef: { skillId: 'skill-draft', skillVersion: '1.0.0' },
      inputs: [{ slot: 'topic', label: 'topic', required: true, dataType: { ...MD } }],
      outputs: [{ slot: 'draft', label: 'draft', required: true, dataType: { ...MD } }],
      config: {},
      budget: { maxTokens: 8192 },
    },
    {
      id: 'a-draft',
      nodeType: 'artifact' as const,
      label: 'draft',
      dataType: { ...MD },
      deliverable: true,
    },
  ];
  const edges: BipartiteEdge[] = [
    { id: 'e-topic', source: 'a-topic', target: 's-draft', direction: 'artifact_to_step', slot: 'topic', kind: 'data' },
    { id: 'e-draft', source: 's-draft', target: 'a-draft', direction: 'step_to_artifact', slot: 'draft', kind: 'data' },
  ];
  return { graphId: 'g-replay', version: 1, nodes, edges, blackboardSchemaVersion: 1 };
}

function recordingBus(): EventBusPort & { events: CanvasStreamEvent[] } {
  const events: CanvasStreamEvent[] = [];
  return {
    events,
    async publish(_runId, event) {
      events.push(event);
    },
    async replayAfterSeq(_runId, afterSeq) {
      return events.filter((event) => event.seq > afterSeq);
    },
    async subscribe() {
      return () => {};
    },
  };
}

const replayRepository: RepositoryPort = {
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
};

const replaySandbox: SandboxPort = {
  async dispatchSkillJob() {
    return { jobId: 'unused' };
  },
  async steerRunningJob() {},
  async abortJob() {},
  async killJob() {},
};

function envelopeOf(nodeId: string, inputHash: string): ArtifactEnvelope {
  return {
    artifactId: `artifact-${nodeId}`,
    runId: 'run-replay',
    nodeId,
    attempt: 1,
    inputHash,
    type: 'markdown',
    summary: `summary ${nodeId}`,
    storageUri: `artifacts/${nodeId}.md`,
    sizeBytes: 100,
  };
}

describe('replayOnceOnlyKeys', () => {
  it('collects the queued/started/artifact_ready keys a run already published', () => {
    const keys = replayOnceOnlyKeys([
      { runId: 'r', nodeId: 's1', attempt: 1, seq: 1, ts: 0, kind: 'node_queued', payload: {} },
      { runId: 'r', nodeId: 's1', attempt: 1, seq: 2, ts: 0, kind: 'node_started', payload: {} },
      { runId: 'r', nodeId: 'a1', attempt: 1, seq: 3, ts: 0, kind: 'artifact_ready', payload: {} },
    ]);
    // Issue #191 [P0] S10: `artifact_ready` is now a once-only terminal event per
    // (node, item, attempt), so a replay re-publishes a missing one idempotently and never
    // duplicates one the durable log already holds.
    expect([...keys].sort()).toEqual(['a1:1:artifact_ready', 's1:1:node_queued', 's1:1:node_started']);
  });

  it('keys per-item lifecycle events by their item (review P2-1)', () => {
    // Two items of one node share an attempt number. Without the item in the key, item e2's
    // queued/started pair looked like a duplicate of e1's and its replay was suppressed.
    const keys = replayOnceOnlyKeys([
      { runId: 'r', nodeId: 's1', itemKey: 'e1', attempt: 1, seq: 1, ts: 0, kind: 'node_queued', payload: {} },
      { runId: 'r', nodeId: 's1', itemKey: 'e2', attempt: 1, seq: 2, ts: 0, kind: 'node_queued', payload: {} },
    ]);
    expect([...keys].sort()).toEqual(['s1#e1:1:node_queued', 's1#e2:1:node_queued']);
  });

  it('keeps a replay from stacking a second queued→started pair', async () => {
    const bus = recordingBus();
    const interpreter = new GraphInterpreter({
      sandbox: replaySandbox,
      eventBus: bus,
      repository: replayRepository,
    });
    const blackboard: BlackboardSnapshot = { version: 1, contentHash: 'h', entries: { topic: 'x' }, assetUris: {} };
    const execute = async (context: { planned: { node: { id: string }; inputHash: string } }) => ({
      status: 'succeeded' as const,
      artifact: envelopeOf(context.planned.node.id, context.planned.inputHash),
    });

    await interpreter.run({ runId: 'run-replay', graph: tinyGraph(), blackboard, workspaceId: 'ws', executeNode: execute });
    expect(bus.events.filter((event) => event.kind === 'node_queued')).toHaveLength(1);

    const alreadyEmitted = replayOnceOnlyKeys(bus.events);
    bus.events.length = 0;

    await interpreter.run({
      runId: 'run-replay',
      graph: tinyGraph(),
      blackboard,
      workspaceId: 'ws',
      startSeq: 100,
      alreadyEmitted,
      executeNode: execute,
    });

    expect(bus.events.filter((event) => event.kind === 'node_queued')).toHaveLength(0);
    expect(bus.events.filter((event) => event.kind === 'node_started')).toHaveLength(0);
  });
});

/**
 * Outer durable wait after Issue #30.
 *
 * There is no active wall-clock, pause cap or slice budget any more: the wait keeps polling
 * until a result row arrives or an abort probe ends it. These pin that a long wait (and a
 * long human pause) never times out, and that an abort still returns within a slice.
 */
describe('awaitSandboxResult wait semantics', () => {
  it('waits indefinitely through a long pause and returns the later result', async () => {
    let waits = 0;
    const result = await awaitSandboxResult({
      sliceSec: 2,
      stepIdPrefix: 'node:1',
      loadRecorded: async () => null,
      waitForSlice: async () => {
        waits += 1;
        return waits >= 30 ? { status: 'succeeded' } : null;
      },
    });
    expect(result).toEqual({ status: 'succeeded' });
    expect(waits).toBe(30);
  });

  it('returns a result the row probe finds before waiting again', async () => {
    let waits = 0;
    const result = await awaitSandboxResult({
      sliceSec: 2,
      stepIdPrefix: 'node:4',
      loadRecorded: async (iteration) => (iteration === 2 ? { status: 'succeeded' } : null),
      waitForSlice: async () => {
        waits += 1;
        return null;
      },
    });
    expect(result).toEqual({ status: 'succeeded' });
    // Probed at iterations 0,1 (null) then 2 (found) — no wait after finding it.
    expect(waits).toBe(2);
  });

  it('covers a 30-minute attended takeover without any paused cap (P0-3)', async () => {
    let waits = 0;
    const result = await awaitSandboxResult({
      sliceSec: 60,
      stepIdPrefix: 'node:5',
      loadRecorded: async () => null,
      waitForSlice: async () => {
        waits += 1;
        return waits >= 35 ? { status: 'succeeded' } : null;
      },
    });
    expect(result).toEqual({ status: 'succeeded' });
    expect(waits).toBe(35);
  });
});

/**
 * Aborting a node must cut the wait short (Issue #25 Cap5).
 *
 * `killJobById` deliberately posts no callback, so without an abort probe `awaitSandboxResult`
 * would only ever exit on a result row that will never arrive. The probe is checked before
 * every slice, so a stop returns `aborted` in one slice, never after a fixed timeout.
 */
describe('awaitSandboxResult abort detection', () => {
  it('returns aborted within a slice when the node is aborted', async () => {
    let waits = 0;
    const result = await awaitSandboxResult({
      sliceSec: 2,
      stepIdPrefix: 'node:abort',
      loadRecorded: async () => null,
      waitForSlice: async () => {
        waits += 1;
        return null;
      },
      // Abort becomes visible only after the first slice — a click arriving mid-wait.
      probeAbort: async () => waits >= 1,
    });
    expect(result).toEqual({
      status: 'aborted',
      error: 'aborted before the node reported a result',
    });
    expect(waits).toBe(1);
  });

  it('returns aborted with the row usage instead of a bare status', async () => {
    const usage = { promptTokens: 12, completionTokens: 3, sandboxSeconds: 4, modelCalls: 1, durationMs: 5 };
    const result = await awaitSandboxResult({
      sliceSec: 2,
      stepIdPrefix: 'node:abort-usage',
      loadRecorded: async () => ({ status: 'aborted', error: 'aborted before the node reported a result', usage }),
      waitForSlice: async () => null,
    });
    expect(result).toEqual({
      status: 'aborted',
      error: 'aborted before the node reported a result',
      usage,
    });
  });

  it('keeps waiting while the job is still live', async () => {
    let waits = 0;
    const result = await awaitSandboxResult({
      sliceSec: 2,
      stepIdPrefix: 'node:live',
      loadRecorded: async () => null,
      waitForSlice: async () => {
        waits += 1;
        return waits >= 3 ? { status: 'succeeded' } : null;
      },
      probeAbort: async () => false,
    });
    expect(result).toEqual({ status: 'succeeded' });
    expect(waits).toBe(3);
  });

  it('lets a real result win over the abort probe', async () => {
    // The row is read before the probe, so a container that reported just before the abort
    // is still credited with its result rather than being forced to `aborted`.
    const result = await awaitSandboxResult({
      sliceSec: 2,
      stepIdPrefix: 'node:race',
      loadRecorded: async () => ({ status: 'succeeded' }),
      waitForSlice: async () => null,
      probeAbort: async () => true,
    });
    expect(result).toEqual({ status: 'succeeded' });
  });
});

/**
 * `nodeWasAborted` is the probe's payload: either the run was flipped to `aborted`, or the
 * active-job row the abort route clears is gone. Both are server-known within a slice.
 *
 * A recorded result row always wins (Issue #25 P0 #1): once the container reported, a replay
 * that sees an already-cleared active row must not relabel a succeeded step `aborted`.
 */
describe('nodeWasAborted', () => {
  function depsWith(
    status: string | undefined,
    activeJobId: string | null,
    recorded?: { status: string; error?: string },
  ): Dependencies {
    const runRows = status === undefined ? [] : [{ status }];
    const resultRows = recorded === undefined ? [] : [recorded];
    let selectCount = 0;
    const chainFor = (rows: unknown[]) => {
      const chain = {
        from: () => chain,
        where: () => chain,
        limit: async () => rows,
        orderBy: () => chain,
        then: (resolve: (value: unknown[]) => unknown) => Promise.resolve(rows).then(resolve),
      };
      return chain;
    };
    return {
      db: {
        select: () => {
          selectCount += 1;
          // First select is the recorded-result lookup, second is the run status lookup.
          return chainFor(selectCount === 1 ? resultRows : runRows);
        },
      },
      repository: { getActiveJobId: async () => activeJobId },
    } as unknown as Dependencies;
  }

  it('reports aborted when the run status is aborted', async () => {
    expect(await nodeWasAborted(depsWith('aborted', 'job-1'), 'run-1', 'node-a', 1)).toBe(true);
  });

  it('reports aborted when the active-job row is gone', async () => {
    expect(await nodeWasAborted(depsWith('running', null), 'run-1', 'node-a', 1)).toBe(true);
  });

  it('does not abort while the run is live and the job row exists', async () => {
    expect(await nodeWasAborted(depsWith('running', 'job-1'), 'run-1', 'node-a', 1)).toBe(false);
  });

  it('never aborts when a recorded result row already exists', async () => {
    // The replay scenario: the job row was cleared by a later step, but the container had
    // already reported success. The row is decisive over both abort signals.
    expect(
      await nodeWasAborted(
        depsWith('aborted', null, { status: 'succeeded' }),
        'run-1',
        'node-a',
        1,
      ),
    ).toBe(false);
  });

  it('returns the recorded result instead of an abort on replay', async () => {
    const deps = depsWith('aborted', null, { status: 'succeeded' });
    await expect(loadOrProbeSandboxResult(deps, 'run-1', 'node-a', 1)).resolves.toEqual({
      status: 'succeeded',
    });
  });

  it('probes abort only when no result row exists', async () => {
    const deps = depsWith('running', null);
    await expect(loadOrProbeSandboxResult(deps, 'run-1', 'node-a', 1)).resolves.toEqual({
      status: 'aborted',
      error: 'aborted before the node reported a result',
    });
  });
});

/**
 * The regression this change is for: an aborted row's usage must reach the emitted event and
 * the run view's `usageFromEvents`, not stop at `sandbox_results`.
 */
describe('aborted sandbox usage reaches node_aborted and usageFromEvents', () => {
  const usage = {
    promptTokens: 2_228_101,
    completionTokens: 44_425,
    sandboxSeconds: 697,
    modelCalls: 58,
    durationMs: 696_958,
  };

  it('carries usage through the artifact-null failure branch', () => {
    expect(outcomeForMissingSandboxArtifact('s-draft', usage)).toEqual({
      status: 'failed',
      error: 'sandbox reported success but recorded no artifact for s-draft',
      usage,
    });
    expect(outcomeForMissingSandboxArtifact('s-draft', undefined)).toEqual({
      status: 'failed',
      error: 'sandbox reported success but recorded no artifact for s-draft',
    });
  });

  it('falls back to the abort-written row when the reported event has no usage', async () => {
    const outcome = await outcomeForUnsuccessfulSandboxResult(
      depsWithRows([{ artifacts: [], usage }]),
      'run-1',
      's-draft',
      1,
      { status: 'aborted', error: 'operator aborted' },
    );
    expect(outcome).toEqual({ status: 'aborted', error: 'operator aborted', usage });
  });

  it('emits node_aborted with the row usage and usageFromEvents reports it', async () => {
    const deps = depsWithRows([{ status: 'aborted', error: 'operator aborted', artifacts: [], usage }]);
    const bus = recordingBus();
    const interpreter = new GraphInterpreter({
      sandbox: replaySandbox,
      eventBus: bus,
      repository: replayRepository,
    });
    const blackboard: BlackboardSnapshot = {
      version: 1,
      contentHash: 'h',
      entries: { topic: 'x' },
      assetUris: {},
    };
    const execute = async (context: NodeExecutionContext): Promise<NodeOutcome> => {
      const reported = await loadOrProbeSandboxResult(
        deps,
        'run-replay',
        context.planned.node.id,
        context.attempt,
      );
      if (reported !== null) {
        return outcomeForUnsuccessfulSandboxResult(
          deps,
          'run-replay',
          context.planned.node.id,
          context.attempt,
          reported,
        );
      }
      throw new Error('no recorded result');
    };

    await interpreter.run({
      runId: 'run-replay',
      graph: tinyGraph(),
      blackboard,
      workspaceId: 'ws',
      executeNode: execute,
    });

    const aborted = bus.events.filter((event) => event.kind === 'node_aborted');
    expect(aborted).toHaveLength(1);
    expect(aborted[0]!.payload['usage']).toEqual(usage);

    const fromEvents = usageFromEvents(bus.events, 's-draft', ['a-draft']);
    expect(fromEvents).toMatchObject({
      modelCalls: 58,
      promptTokens: 2_228_101,
      completionTokens: 44_425,
      durationMs: 696_958,
    });
  });
});

/**
 * Issue #42 WP4: the node-end evolution trigger event.
 *
 * The event id is deterministic on (runId, nodeId, attempt) so an Inngest replay or a
 * retried step cannot enqueue a second evolution request for the same attempt; a transport
 * failure is swallowed so evidence collection never breaks the main run.
 */
describe('requestSkillEvolutionForAttempt', () => {
  it('sends the evolution event with a deterministic idempotent id per attempt', async () => {
    const sent: unknown[] = [];
    const inngest = {
      send: async (event: unknown) => {
        sent.push(event);
        return { ids: ['evt'] };
      },
    } as unknown as { send(event: { id?: string; name: string; data: Record<string, unknown> }): Promise<unknown> };

    await requestSkillEvolutionForAttempt(inngest, {
      runId: 'run-1',
      nodeId: 's-draft',
      attempt: 2,
    });
    await requestSkillEvolutionForAttempt(inngest, {
      runId: 'run-1',
      nodeId: 's-draft',
      attempt: 2,
    });

    expect(sent).toEqual([
      {
        id: 'skill-evolve:run-1:s-draft:2',
        name: SKILL_EVOLVE_REQUESTED_EVENT,
        data: {
          runId: 'run-1',
          nodeId: 's-draft',
          attempt: 2,
          nodeKey: 'run-1:s-draft',
        },
      },
      {
        id: 'skill-evolve:run-1:s-draft:2',
        name: SKILL_EVOLVE_REQUESTED_EVENT,
        data: {
          runId: 'run-1',
          nodeId: 's-draft',
          attempt: 2,
          nodeKey: 'run-1:s-draft',
        },
      },
    ]);
  });

  it('keys the event by item so two items of one attempt both evolve (review P0-3)', async () => {
    const sent: Array<{ id?: string; data?: Record<string, unknown> }> = [];
    const inngest = {
      send: async (event: unknown) => {
        sent.push(event as { id?: string; data?: Record<string, unknown> });
        return { ids: ['evt'] };
      },
    } as unknown as { send(event: { id?: string; name: string; data: Record<string, unknown> }): Promise<unknown> };

    for (const itemKey of ['e1', 'e2']) {
      await requestSkillEvolutionForAttempt(inngest, {
        runId: 'run-1',
        nodeId: 's-draft',
        attempt: 1,
        itemKey,
      });
    }

    // Without the item in the event id, Inngest's dedupe dropped the second item's request —
    // both items run attempt 1, so the whole event identity had to widen.
    expect(sent.map((event) => event.id)).toEqual([
      'skill-evolve:run-1:s-draft:e1:1',
      'skill-evolve:run-1:s-draft:e2:1',
    ]);
    expect(sent.map((event) => event.data?.['itemKey'])).toEqual(['e1', 'e2']);
    // Concurrency stays per (run, node): two items of one node still serialize.
    expect(sent.map((event) => event.data?.['nodeKey'])).toEqual([
      'run-1:s-draft',
      'run-1:s-draft',
    ]);
  });

  it('swallows send failures and reports false', async () => {
    const inngest = {
      send: async () => {
        throw new Error('inngest down');
      },
    } as unknown as { send(event: { id?: string; name: string; data: Record<string, unknown> }): Promise<unknown> };
    await expect(
      requestSkillEvolutionForAttempt(inngest, {
        runId: 'run-1',
        nodeId: 's-draft',
        attempt: 1,
      }),
    ).resolves.toBe(false);
  });
});

/**
 * Issue #52 stage B review P0-1: what a durable replay re-enters the item pipeline with.
 *
 * Two identities had to be reconciled: the attempt counter/corrections are per *item* (two
 * items of a node both run attempt 1), and `approvals` names the *artifact* while
 * `sandbox_results`/`run_items` name the *step*, while the interpreter asks by artifact id.
 */
describe('replayAttemptState', () => {
  it('keys attempts and corrections per item and publishes both node id spellings', () => {
    const state = replayAttemptState({
      graph: tinyGraph(),
      approvalRows: [
        // `approvals` stores the artifact node in `node_id`.
        { nodeId: 'a-draft', itemKey: 'e1', attempt: 1, decision: 'reject', revisionInstruction: 'shorter' },
        { nodeId: 'a-draft', itemKey: 'e1', attempt: 2, decision: 'reject', revisionInstruction: 'add a source' },
        { nodeId: 'a-draft', itemKey: 'e2', attempt: 1, decision: 'approve', revisionInstruction: null },
      ],
      sandboxResultRows: [{ nodeId: 's-draft', itemKey: 'e2', attempt: 1, state: 'succeeded' }],
      runItemRows: [
        { nodeId: 's-draft', itemKey: 'e2', attempt: 1, state: 'succeeded' },
      ],
    });

    const attempts = new Map(state.nextAttemptByNode);
    // Artifact id spelling (what the interpreter asks by) and step id spelling both answer.
    expect(attempts.get('a-draft#e1')).toBe(2);
    expect(attempts.get('s-draft#e1')).toBe(2);
    expect(attempts.get('a-draft#e2')).toBe(1);
    expect(attempts.get('s-draft#e2')).toBe(1);
    // A whole-step and an item row of one node do not bleed into each other.
    expect(attempts.get('a-draft')).toBeUndefined();

    const instructions = new Map(state.itemRevisionInstructionsByItem);
    // Every rejection of one item accumulates in decision order, each tagged with the attempt
    // that produced it so a replay can fold idempotently (review 复审 #3).
    expect(instructions.get('s-draft#e1')).toEqual([
      { attempt: 1, instruction: 'shorter' },
      { attempt: 2, instruction: 'add a source' },
    ]);
    expect(instructions.get('a-draft#e1')).toEqual([
      { attempt: 1, instruction: 'shorter' },
      { attempt: 2, instruction: 'add a source' },
    ]);
    expect(instructions.has('s-draft#e2')).toBe(false);
  });

  it('does not let an in-flight attempt row advance the counter', () => {
    const state = replayAttemptState({
      graph: tinyGraph(),
      approvalRows: [],
      sandboxResultRows: [],
      runItemRows: [
        // A replay of a running attempt 2 must resume attempt 2, not dispatch attempt 3.
        { nodeId: 's-draft', itemKey: 'e1', attempt: 2, state: 'running' },
        // A settled attempt does count.
        { nodeId: 's-draft', itemKey: 'e2', attempt: 3, state: 'succeeded' },
      ],
    });
    const attempts = new Map(state.nextAttemptByNode);
    expect(attempts.get('a-draft#e1')).toBeUndefined();
    expect(attempts.get('s-draft#e1')).toBeUndefined();
    expect(attempts.get('a-draft#e2')).toBe(3);
  });

  it('re-enters the same attempt when a sandbox result already exists', () => {
    // ba9abf0b replay regression: a failed (or succeeded) sandbox_results row at attempt N
    // must not push the next attempt to N+1, which dispatched a fresh container each replay.
    for (const state of ['failed', 'succeeded', 'aborted'] as const) {
      const replay = replayAttemptState({
        graph: tinyGraph(),
        approvalRows: [],
        sandboxResultRows: [{ nodeId: 's-draft', attempt: 1, state }],
        runItemRows: [],
      });
      const attempts = new Map(replay.nextAttemptByNode);
      expect(attempts.get('a-draft') ?? 0).toBe(0);
      expect((attempts.get('a-draft') ?? 0) + 1).toBe(1);
      expect((attempts.get('s-draft') ?? 0) + 1).toBe(1);
    }

    // An attempt 2 result (after an attempt 1 rejection) still re-enters attempt 2.
    const afterReject = replayAttemptState({
      graph: tinyGraph(),
      approvalRows: [
        { nodeId: 'a-draft', attempt: 1, decision: 'reject', revisionInstruction: 'redo' },
      ],
      sandboxResultRows: [{ nodeId: 's-draft', attempt: 2, state: 'failed' }],
      runItemRows: [],
    });
    const attempts = new Map(afterReject.nextAttemptByNode);
    expect((attempts.get('a-draft') ?? 0) + 1).toBe(2);
    expect((attempts.get('s-draft') ?? 0) + 1).toBe(2);

    // An approval decision about attempt 1 (approve / branch_select / exclude) is not a retry.
    for (const decision of ['approve', 'branch_select', 'exclude'] as const) {
      const approved = replayAttemptState({
        graph: tinyGraph(),
        approvalRows: [{ nodeId: 'a-draft', attempt: 1, decision }],
        sandboxResultRows: [{ nodeId: 's-draft', attempt: 1, state: 'succeeded' }],
        runItemRows: [],
      });
      const approvedAttempts = new Map(approved.nextAttemptByNode);
      expect((approvedAttempts.get('a-draft') ?? 0) + 1).toBe(1);
      expect((approvedAttempts.get('s-draft') ?? 0) + 1).toBe(1);
    }
  });
});

/**
 * Issue #52 stage B review P0-1: the Inngest step id is the memoization key, so it has to carry
 * both the item and the attempt.
 *
 * Without the item, two items of one element step (both attempt 1) replayed each other's
 * memoized `record:`/`dispatch:` step. Without the attempt, a rejection retry replayed attempt
 * 1's recorded outcome — including for `fast`/`builtin_transform`, whose record step used to
 * omit it. The whole-step shape is asserted too, because an existing run's recorded step ids
 * must keep resolving.
 */
describe('stepId', () => {
  it('keeps a whole-step id byte-identical to the pre-stage-B shape', () => {
    expect(stepId('dispatch', 's-draft', undefined, 1)).toBe('dispatch:s-draft:1');
    expect(stepId('record', 'a-draft', undefined, 1)).toBe('record:a-draft:1');
    expect(stepId('record', 'a-draft')).toBe('record:a-draft');
    expect(stepId('record', 'a-draft', '', 1)).toBe('record:a-draft:1');
  });

  it('separates two items of one node at the same attempt', () => {
    const ids = [stepId('dispatch', 's-a', 'e1', 1), stepId('dispatch', 's-a', 'e2', 1)];
    expect(ids).toEqual(['dispatch:s-a:e1:1', 'dispatch:s-a:e2:1']);
    expect(new Set([...ids, stepId('record', 'a-mid', 'e1', 1), stepId('record', 'a-mid', 'e2', 1)]).size).toBe(4);
  });

  it('separates attempts of one item so a rejection retry is not served the old step', () => {
    expect(stepId('record', 'a-mid', 'e1', 1)).not.toBe(stepId('record', 'a-mid', 'e1', 2));
    expect(stepId('record', 'a-mid', 'e1', 2)).toBe('record:a-mid:e1:2');
  });

  it('appends the sandbox wait slice suffix', () => {
    expect(stepId('sandbox-replay', 's-a', 'e1', 2, '3')).toBe('sandbox-replay:s-a:e1:2:3');
    expect(stepId('sandbox-replay', 's-a', undefined, 1, '0')).toBe('sandbox-replay:s-a:1:0');
  });
});

/**
 * Issue #52 stage B review P0-5: per-item checkpoints are served by ONE run-level wait.
 *
 * The shape being pinned is the cost model: a parked item must not consume a step per polling
 * slice. One delivered approval wakes every item that has a decision (the pump re-reads
 * `approvals` rather than trusting which item the event named), and a timeout resolves the
 * remainder as explicitly aborted — never as `null`, which the interpreter reads as "approved".
 */
describe('ItemApprovalPump', () => {
  async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
    const started = Date.now();
    while (!predicate()) {
      if (Date.now() - started > timeoutMs) throw new Error('waitFor timed out');
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
  }

  function scriptedStep() {
    const started: Array<{ id: string; params: { event: string; timeout: string; if: string } }> = [];
    const waiters: Array<(value: { data: unknown } | null) => void> = [];
    const step: ApprovalPumpStep = {
      waitForEvent(id, params) {
        started.push({ id, params });
        return new Promise((resolve) => {
          waiters.push(resolve);
        });
      },
    };
    return {
      step,
      started,
      async deliver(data: { data: unknown } | null): Promise<void> {
        const next = waiters.shift();
        if (next === undefined) throw new Error('no parked wait to deliver to');
        next(data);
        await new Promise((resolve) => setTimeout(resolve, 0));
      },
    };
  }

  const approve = (itemKey: string) => ({
    decision: 'approve' as const,
    actorId: 'operator',
    idempotencyKey: `approve:${itemKey}`,
  });

  it('serves every parked item from a single wait and consumes no slice steps', async () => {
    const harness = scriptedStep();
    const pump = new ItemApprovalPump({ step: harness.step, runId: 'run-1' });
    const decisions = new Map<string, ReturnType<typeof approve>>();

    const first = pump.register('s-a#e1:1', async () => decisions.get('e1') ?? null);
    const second = pump.register('s-a#e2:1', async () => decisions.get('e2') ?? null);
    await waitFor(() => harness.started.length === 1);
    // Both items are parked behind ONE wait, not one slice each.
    expect(pump.pendingKeys.sort()).toEqual(['s-a#e1:1', 's-a#e2:1']);
    expect(harness.started).toHaveLength(1);
    expect(harness.started[0]?.params.timeout).toBe('7d');
    expect(harness.started[0]?.params.if).toBe('async.data.runId == "run-1"');

    // One delivered approval answers both items: the decision comes from the rows, not the event.
    decisions.set('e1', approve('e1'));
    decisions.set('e2', approve('e2'));
    await harness.deliver({ data: { itemKey: 'e1' } });

    await expect(first).resolves.toMatchObject({ decision: 'approve', idempotencyKey: 'approve:e1' });
    await expect(second).resolves.toMatchObject({ decision: 'approve', idempotencyKey: 'approve:e2' });
    expect(pump.waits).toBe(1);
    expect(pump.pendingKeys).toEqual([]);
    // Every step id the pump consumes is its own wait — no abort probe, no per-item slice.
    expect(harness.started.every((wait) => wait.id.startsWith('item-approval:'))).toBe(true);
  });

  it('re-arms one wait for the item that is still undecided', async () => {
    const harness = scriptedStep();
    const pump = new ItemApprovalPump({ step: harness.step, runId: 'run-1' });
    const decisions = new Map<string, ReturnType<typeof approve>>();

    const first = pump.register('e1', async () => decisions.get('e1') ?? null);
    const second = pump.register('e2', async () => decisions.get('e2') ?? null);
    await waitFor(() => harness.started.length === 1);

    decisions.set('e1', approve('e1'));
    await harness.deliver({ data: { itemKey: 'e1' } });
    await expect(first).resolves.toMatchObject({ idempotencyKey: 'approve:e1' });
    // e2 is still parked and immediately covered by the next wait.
    await waitFor(() => harness.started.length === 2);
    expect(pump.pendingKeys).toEqual(['e2']);

    decisions.set('e2', approve('e2'));
    await harness.deliver({ data: { itemKey: 'e2' } });
    await expect(second).resolves.toMatchObject({ idempotencyKey: 'approve:e2' });
    expect(pump.waits).toBe(2);
  });

  it('resolves a timed-out wait as explicitly aborted instead of automatic approval', async () => {
    const harness = scriptedStep();
    const pump = new ItemApprovalPump({ step: harness.step, runId: 'run-1' });
    const first = pump.register('e1', async () => null);
    const second = pump.register('e2', async () => null);
    await waitFor(() => harness.started.length === 1);

    await harness.deliver(null);

    for (const decision of await Promise.all([first, second])) {
      // `aborted` is the runtime signal the interpreter turns into a terminal `aborted` item; a
      // `null` result would have been read as "nobody is attached" and released the item.
      expect(decision.aborted).toBe(true);
    }
    expect(pump.waits).toBe(1);
    expect(pump.pendingKeys).toEqual([]);
  });
});


const noopSandbox: SandboxPort = {
  async dispatchSkillJob() {
    return { jobId: 'unused' };
  },
  async steerRunningJob() {},
  async abortJob() {},
  async killJob() {},
};

/**
 * Issue #68 D1: a forced re-run must produce a NEW artifact row.
 *
 * `findCachedArtifactByInputHash` looks up by `(workspace_id, input_hash)` and picks the newest
 * valid row. A forced execution must produce its own artifact row rather than reuse the old
 * hash, otherwise it would shadow the source run's `artifact_ready.artifactId` link. Folding
 * `forcedRerunToken` into the forced step's hash keeps the old row intact and inserts a distinct
 * new one.
 */
describe('forced re-run artifact row isolation', () => {
  it('writes a new artifact row and leaves the old row id/run_id unchanged', async () => {
    await withDb(async (db, sql) => {
      const workspaceId = 'ws-force';
      const repo = createSelfhostRepository({ db, workspaceId });
      const entry: ArtifactEnvelope = {
        artifactId: 'entry-art',
        runId: 'run-old',
        nodeId: 'a-topic',
        attempt: 1,
        inputHash: 'entry-hash',
        type: 'markdown',
        summary: 'entry',
        storageUri: 'sl://local/entry.md',
        sizeBytes: 10,
      };

      const runOnce = async (
        runId: string,
        artifactId: string,
        forceExecuteNodeIds?: ReadonlySet<string>,
      ) => {
        const eventBus = recordingBus();
        const interpreter = new GraphInterpreter({
          sandbox: noopSandbox,
          eventBus,
          repository: repo.repository,
        });
        return interpreter.run({
          runId,
          graph: tinyGraph(),
          blackboard: { version: 1, contentHash: 'h', entries: {}, assetUris: {} },
          workspaceId,
          seedArtifacts: new Map([['a-topic', entry]]),
          ...(forceExecuteNodeIds === undefined ? {} : { forceExecuteNodeIds }),
          executeNode: async (context) => {
            const artifact: ArtifactEnvelope = {
              artifactId,
              runId,
              nodeId: context.outputArtifact.id,
              attempt: 1,
              inputHash: context.planned.inputHash,
              type: 'markdown',
              summary: `${runId} summary`,
              storageUri: `sl://local/${runId}.md`,
              sizeBytes: 12,
            };
            await repo.seed.seedArtifact(workspaceId, artifact);
            return { status: 'succeeded', artifact };
          },
        });
      };

      const first = await runOnce('run-old', 'old-artifact');
      const oldHash = first.artifactsByNode.get('a-draft')?.inputHash;
      if (oldHash === undefined) throw new Error('expected old artifact');

      const second = await runOnce('run-new', 'new-artifact', new Set(['s-draft']));
      const newHash = second.artifactsByNode.get('a-draft')?.inputHash;
      expect(newHash).toBeDefined();
      expect(newHash).not.toBe(oldHash);

      const rows = await sql<Array<{ id: string; run_id: string; input_hash: string }>>`
        SELECT id, run_id, input_hash FROM artifacts WHERE workspace_id = ${workspaceId}
      `;
      const oldRow = rows.find((row) => row.id === 'old-artifact');
      expect(oldRow).toMatchObject({ run_id: 'run-old', input_hash: oldHash });
      const newRow = rows.find((row) => row.id === 'new-artifact');
      expect(newRow).toMatchObject({ run_id: 'run-new', input_hash: newHash });
      expect(rows).toHaveLength(2);
    });
  });
});

async function insertChainRun(
  sql: SqlClient,
  id: string,
  baseRunId: string | null,
  workspaceId = 'ws-chain',
): Promise<void> {
  const graph = { graphId: 'graph-chain', version: 1, blackboardSchemaVersion: 1, nodes: [], edges: [] };
  const blackboard = { version: 1, contentHash: 'h', entries: {}, assetUris: {} };
  await sql`
    INSERT INTO runs (
      id, workspace_id, graph_id, graph_version, graph_snapshot, blackboard_snapshot,
      base_run_id, status
    ) VALUES (
      ${id}, ${workspaceId}, 'graph-chain', 1,
      ${JSON.stringify(graph)}::jsonb, ${JSON.stringify(blackboard)}::jsonb,
      ${baseRunId}, 'succeeded'
    )
  `;
}

async function insertArtifactRow(
  sql: SqlClient,
  input: { id: string; workspaceId: string; runId: string; nodeId: string; inputHash: string },
): Promise<void> {
  await sql`
    INSERT INTO artifacts (
      id, workspace_id, run_id, node_id, attempt, input_hash, type, summary, storage_uri,
      size_bytes, origin, item_key, partial
    ) VALUES (
      ${input.id}, ${input.workspaceId}, ${input.runId}, ${input.nodeId}, 1,
      ${input.inputHash}, 'markdown', ${input.id}, ${`sl://local/${input.id}.md`},
      10, 'run', '', false
    )
  `;
}

/**
 * Issue #68 D1: artifact inheritance follows the whole `base_run_id` chain, nearest run first,
 * and stops at a cycle or after `MAX_BASE_RUN_DEPTH` hops instead of looping forever.
 */
describe('resolveBaseRunChain and ancestor artifact inheritance', () => {
  it('inherits from a three-generation chain, nearest ancestor winning', async () => {
    await withDb(async (db, sql) => {
      await insertChainRun(sql, 'run-1', null);
      await insertChainRun(sql, 'run-2', 'run-1');
      await insertChainRun(sql, 'run-3', 'run-2');
      await insertArtifactRow(sql, {
        id: 'art-run-1',
        workspaceId: 'ws-chain',
        runId: 'run-1',
        nodeId: 'note',
        inputHash: 'hash-run-1',
      });
      await insertArtifactRow(sql, {
        id: 'art-run-2',
        workspaceId: 'ws-chain',
        runId: 'run-2',
        nodeId: 'note',
        inputHash: 'hash-run-2',
      });

      const deps = { db } as unknown as Dependencies;
      const chain = await resolveBaseRunChain(deps, 'run-3');
      expect(chain).toEqual(['run-3', 'run-2', 'run-1']);

      const inherited = await loadExistingArtifacts(deps, 'run-3', chain);
      // No row in run-3 itself; the nearest ancestor (run-2) beats run-1.
      expect(inherited.get('note')?.artifactId).toBe('art-run-2');

      await insertArtifactRow(sql, {
        id: 'art-run-3',
        workspaceId: 'ws-chain',
        runId: 'run-3',
        nodeId: 'note',
        inputHash: 'hash-run-3',
      });
      const own = await loadExistingArtifacts(deps, 'run-3', chain);
      expect(own.get('note')?.artifactId).toBe('art-run-3');
    });
  });

  it('stops at a cycle instead of looping forever', async () => {
    await withDb(async (db, sql) => {
      await insertChainRun(sql, 'cycle-a', 'cycle-b');
      await insertChainRun(sql, 'cycle-b', 'cycle-a');
      const deps = { db } as unknown as Dependencies;
      const chain = await resolveBaseRunChain(deps, 'cycle-a');
      expect(chain).toEqual(['cycle-a', 'cycle-b']);
    });
  });

  it('caps the chain at MAX_BASE_RUN_DEPTH hops', async () => {
    await withDb(async (db, sql) => {
      const total = MAX_BASE_RUN_DEPTH + 4;
      for (let index = 0; index < total; index += 1) {
        await insertChainRun(
          sql,
          `deep-${String(index)}`,
          index === 0 ? null : `deep-${String(index - 1)}`,
        );
      }
      const deps = { db } as unknown as Dependencies;
      const tip = `deep-${String(total - 1)}`;
      const chain = await resolveBaseRunChain(deps, tip);
      expect(chain).toHaveLength(MAX_BASE_RUN_DEPTH + 1);
      expect(chain[0]).toBe(tip);
      expect(chain.at(-1)).toBe(`deep-${String(total - 1 - MAX_BASE_RUN_DEPTH)}`);
    });
  });
});

/**
 * Issue #68 D3.1 (C5): `existingScriptCount` reads the node's latest draft variant, falling
 * back to the run snapshot when the draft or the node is missing.
 */
describe('resolveLatestVariantScriptCount', () => {
  const snapshotVariant = {
    baseSkillId: 'skill',
    baseSkillVersion: '1',
    variantId: 'snap',
    skillMarkdown: 'snap',
    scripts: { 'one.sh': 'echo 1' },
    inputs: [],
    outputs: [],
  };

  function depsWithDraft(draft: unknown) {
    const chain: Record<string, unknown> = {
      from: () => chain,
      where: () => chain,
      orderBy: () => chain,
      limit: async () => [],
    };
    return {
      db: { select: () => chain },
      workbench: {
        load: async () => draft,
      },
    } as unknown as Parameters<typeof resolveLatestVariantScriptCount>[0];
  }

  it('prefers the current draft node variant over the snapshot', async () => {
    const draft = {
      graph: {
        nodes: [
          {
            id: 's-step',
            nodeType: 'step',
            skillRef: {
              skillId: 'skill',
              skillVersion: '1',
              variant: { ...snapshotVariant, variantId: 'draft', scripts: { 'a.sh': '1', 'b.sh': '2' } },
            },
          },
        ],
      },
    };
    const counts = await resolveLatestVariantScriptCount(depsWithDraft(draft), {
      workspaceId: 'ws',
      graphId: 'g',
      nodeId: 's-step',
      snapshotVariant,
    });
    expect(counts).toEqual({ existingScriptCount: 2, snapshotScriptCount: 1 });
  });

  it('falls back to the snapshot when the draft or node is missing', async () => {
    const params = {
      workspaceId: 'ws',
      graphId: 'g',
      nodeId: 's-step',
      snapshotVariant,
    };
    expect(await resolveLatestVariantScriptCount(depsWithDraft(null), params)).toEqual({
      existingScriptCount: 1,
      snapshotScriptCount: 1,
    });
    expect(
      await resolveLatestVariantScriptCount(
        depsWithDraft({ graph: { nodes: [{ id: 'other', nodeType: 'step' }] } }),
        params,
      ),
    ).toEqual({ existingScriptCount: 1, snapshotScriptCount: 1 });
  });
});

describe('Issue #191 S9: per-node newest branch_select row is authoritative', () => {
  it('does not fall back to an older valid row when the newest row is corrupt', () => {
    const result = selectBranchDecisions([
      { nodeId: 'a-selection', attempt: 1, selectedBranchNodeId: 'a-variant-a' },
      { nodeId: 'a-selection', attempt: 2, selectedBranchNodeId: null },
    ]);
    expect(result.selectedBranchNodeId).toBeUndefined();
    expect(result.corruptNodeIds).toEqual(['a-selection']);
  });

  it('does not let an older corrupt row poison a newer repaired row', () => {
    const result = selectBranchDecisions([
      { nodeId: 'a-selection', attempt: 1, selectedBranchNodeId: null },
      { nodeId: 'a-selection', attempt: 2, selectedBranchNodeId: 'a-variant-b' },
    ]);
    expect(result.selectedBranchNodeId).toBe('a-variant-b');
    expect(result.corruptNodeIds).toEqual([]);
  });

  it('treats an empty-string choice as corrupt', () => {
    const result = selectBranchDecisions([
      { nodeId: 'a-selection', attempt: 1, selectedBranchNodeId: '' },
    ]);
    expect(result.selectedBranchNodeId).toBeUndefined();
    expect(result.corruptNodeIds).toEqual(['a-selection']);
  });
});
