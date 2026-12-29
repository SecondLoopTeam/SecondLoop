import { describe, expect, it } from 'vitest';
import type {
  ArtifactEnvelope,
  ArtifactNode,
  BlackboardSnapshot,
  BipartiteEdge,
  CanvasStreamEvent,
  DataTypeSpec,
  EventBusPort,
  GraphIR,
  PortSpec,
  RepositoryPort,
  SandboxPort,
  StepNode,
} from '../index.js';
import { GraphInterpreter } from './interpreter.js';
import type { NodeExecutor } from './interpreter.js';

/**
 * The two behaviours the durable layer depends on and a single-pass walker cannot give:
 *
 *   1. a `branch_select` decided at a checkpoint stops the work sequenced after that
 *      checkpoint, so the rejected candidate never reaches the join;
 *   2. a resumed run continues its attempt numbers and its event numbering, because
 *      `canvas_events` is keyed by (runId, seq) and `sandbox_results` by attempt — a
 *      restart that renumbered either would overwrite rows the previous attempt wrote.
 *
 * On the bipartite graph the checkpoint parks on the *artifact*: the candidates fan into
 * the picker step, the picker fills a `requiresApproval` artifact, and the `branch` edges
 * out of the picker name the candidate artifacts the operator may pick between.
 */

const MD: DataTypeSpec = { media: 'markdown', cardinality: 'single' };

function port(slot: string, dataType: DataTypeSpec = MD): PortSpec {
  return { slot, label: slot, required: true, dataType };
}

function artifactNode(id: string, overrides: Partial<ArtifactNode> = {}): ArtifactNode {
  return { id, nodeType: 'artifact', label: id, dataType: { ...MD }, ...overrides };
}

function stepNode(
  id: string,
  params: {
    inputs?: PortSpec[];
    outputs?: PortSpec[];
    executionTier?: StepNode['executionTier'];
  } = {},
): StepNode {
  return {
    id,
    nodeType: 'step',
    label: id,
    kind: 'skill',
    executionTier: params.executionTier ?? 'agentic',
    skillRef: { skillId: `skill-${id}`, skillVersion: '1.0.0' },
    inputs: params.inputs ?? [],
    outputs: params.outputs ?? [],
    config: {},
    budget: { maxTokens: 8192 },
  };
}

function into(id: string, artifactId: string, stepId: string, slot: string): BipartiteEdge {
  return { id, source: artifactId, target: stepId, direction: 'artifact_to_step', slot, kind: 'data' };
}

function produced(
  id: string,
  stepId: string,
  artifactId: string,
  slot: string,
  kind: BipartiteEdge['kind'] = 'data',
): BipartiteEdge {
  return { id, source: stepId, target: artifactId, direction: 'step_to_artifact', slot, kind };
}

function divergenceGraph(): GraphIR {
  return {
    graphId: 'graph-divergence',
    version: 1,
    nodes: [
      artifactNode('a-topic'),
      stepNode('s-brief', {
        executionTier: 'fast',
        inputs: [port('topic')],
        outputs: [port('brief')],
      }),
      artifactNode('a-brief'),
      stepNode('s-variant-a', { inputs: [port('brief')], outputs: [port('variant')] }),
      stepNode('s-variant-b', { inputs: [port('brief')], outputs: [port('variant')] }),
      artifactNode('a-variant-a'),
      artifactNode('a-variant-b'),
      stepNode('s-pick', {
        executionTier: 'fast',
        inputs: [port('candidateA'), port('candidateB')],
        outputs: [port('choice')],
      }),
      artifactNode('a-selection', { requiresApproval: true }),
      stepNode('s-join', {
        inputs: [port('choice'), port('candidateA'), port('candidateB')],
        outputs: [port('final')],
      }),
      artifactNode('a-final', { deliverable: true }),
    ],
    edges: [
      into('e-topic', 'a-topic', 's-brief', 'topic'),
      produced('e-brief', 's-brief', 'a-brief', 'brief'),
      into('e-brief-a', 'a-brief', 's-variant-a', 'brief'),
      into('e-brief-b', 'a-brief', 's-variant-b', 'brief'),
      produced('e-variant-a', 's-variant-a', 'a-variant-a', 'variant'),
      produced('e-variant-b', 's-variant-b', 'a-variant-b', 'variant'),
      into('e-pick-a', 'a-variant-a', 's-pick', 'candidateA'),
      into('e-pick-b', 'a-variant-b', 's-pick', 'candidateB'),
      produced('e-selection', 's-pick', 'a-selection', 'choice'),
      produced('e-branch-a', 's-pick', 'a-variant-a', 'choice', 'branch'),
      produced('e-branch-b', 's-pick', 'a-variant-b', 'choice', 'branch'),
      into('e-join-choice', 'a-selection', 's-join', 'choice'),
      into('e-join-a', 'a-variant-a', 's-join', 'candidateA'),
      into('e-join-b', 'a-variant-b', 's-join', 'candidateB'),
      produced('e-final', 's-join', 'a-final', 'final'),
    ],
    blackboardSchemaVersion: 1,
  };
}

function blackboard(): BlackboardSnapshot {
  return { version: 1, contentHash: 'frozen', entries: { topic: 't' }, assetUris: {} };
}

function envelope(nodeId: string, inputHash: string): ArtifactEnvelope {
  return {
    artifactId: `artifact-${nodeId}`,
    runId: 'run-divergence',
    nodeId,
    attempt: 1,
    inputHash,
    type: 'markdown',
    summary: `${nodeId} output`,
    storageUri: `artifacts/${nodeId}.md`,
    sizeBytes: 10,
  };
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

function cacheRepository(): RepositoryPort & { cache: Map<string, ArtifactEnvelope> } {
  const cache = new Map<string, ArtifactEnvelope>();
  return {
    cache,
    async transitionNodeStateCas() {
      return true;
    },
    async saveRunSnapshot() {},
    async findCachedArtifactByInputHash(_workspaceId, inputHash) {
      return cache.get(inputHash) ?? null;
    },
    async recordActiveJob() {},
    async getActiveJobId() {
      return null;
    },
  };
}

const noopSandbox: SandboxPort = {
  async dispatchSkillJob() {
    return { jobId: 'unused' };
  },
  async steerRunningJob() {},
  async abortJob() {},
  async killJob() {},
};

function harness(): {
  interpreter: GraphInterpreter;
  eventBus: EventBusPort & { events: CanvasStreamEvent[] };
  repository: RepositoryPort & { cache: Map<string, ArtifactEnvelope> };
} {
  const eventBus = recordingBus();
  const repository = cacheRepository();
  return {
    interpreter: new GraphInterpreter({ sandbox: noopSandbox, eventBus, repository }),
    eventBus,
    repository,
  };
}

/** Records which steps ran, how often, and what each one was fed. */
function recorder(): {
  executeNode: NodeExecutor;
  ran: string[];
  upstream: Map<string, string[]>;
} {
  const ran: string[] = [];
  const upstream = new Map<string, string[]>();
  return {
    ran,
    upstream,
    executeNode: async (context) => {
      const id = context.planned.node.id;
      ran.push(id);
      upstream.set(
        id,
        context.planned.upstreamArtifacts.map((artifact) => artifact.nodeId),
      );
      return {
        status: 'succeeded',
        artifact: envelope(id, context.planned.inputHash),
      };
    },
  };
}

describe('branch_select at a checkpoint', () => {
  it('feeds the join the winner plus the decision, never the rejected candidate', async () => {
    const { interpreter } = harness();
    const { executeNode, upstream } = recorder();

    const result = await interpreter.run({
      runId: 'run-branch',
      graph: divergenceGraph(),
      blackboard: blackboard(),
      workspaceId: 'ws-divergence',
      executeNode,
      requestApproval: async () => ({
        decision: 'branch_select',
        selectedBranchNodeId: 'a-variant-a',
        actorId: 'operator',
        idempotencyKey: 'idem-branch',
      }),
    });

    expect(result.status).toBe('succeeded');
    expect(upstream.get('s-join')).toContain('a-selection');
    expect(upstream.get('s-join')).toContain('a-variant-a');
    // The rejected candidate's artifact must not reach the join.
    expect(upstream.get('s-join')).not.toContain('a-variant-b');
  });

  it('honours a decision taken before the run, so a cross-restart approval still prunes', async () => {
    const { interpreter } = harness();
    const { executeNode, upstream } = recorder();

    await interpreter.run({
      runId: 'run-branch-preselected',
      graph: divergenceGraph(),
      blackboard: blackboard(),
      workspaceId: 'ws-divergence',
      selectedBranchNodeId: 'a-variant-b',
      executeNode,
      requestApproval: async () => null,
    });

    expect(upstream.get('s-join')).toContain('a-variant-b');
    expect(upstream.get('s-join')).not.toContain('a-variant-a');
  });

  it('keeps both candidates when the operator approves without selecting', async () => {
    const { interpreter } = harness();
    const { executeNode, ran, upstream } = recorder();

    await interpreter.run({
      runId: 'run-approve',
      graph: divergenceGraph(),
      blackboard: blackboard(),
      workspaceId: 'ws-divergence',
      executeNode,
      requestApproval: async () => ({
        decision: 'approve',
        actorId: 'operator',
        idempotencyKey: 'idem-approve',
      }),
    });

    expect(ran).toEqual(expect.arrayContaining(['s-variant-a', 's-variant-b', 's-join']));
    expect(upstream.get('s-join')).toContain('a-variant-a');
    expect(upstream.get('s-join')).toContain('a-variant-b');
  });

  it('never runs a step twice across the replans a checkpoint forces', async () => {
    const { interpreter } = harness();
    const { executeNode, ran } = recorder();

    await interpreter.run({
      runId: 'run-no-double',
      graph: divergenceGraph(),
      blackboard: blackboard(),
      workspaceId: 'ws-divergence',
      executeNode,
      requestApproval: async () => ({
        decision: 'branch_select',
        selectedBranchNodeId: 'a-variant-a',
        actorId: 'operator',
        idempotencyKey: 'idem-no-double',
      }),
    });

    expect(new Set(ran).size).toBe(ran.length);
    expect(ran.filter((id) => id === 's-pick')).toHaveLength(1);
    expect(ran.filter((id) => id === 's-join')).toHaveLength(1);
  });
});

describe('approval recovery across a restart', () => {
  it('continues the attempt counter from nextAttemptByNode instead of reusing an attempt', async () => {
    const { interpreter } = harness();
    const attempts: number[] = [];

    const first = await interpreter.run({
      runId: 'run-attempt-1',
      graph: divergenceGraph(),
      blackboard: blackboard(),
      workspaceId: 'ws-divergence',
      executeNode: async (context) => {
        if (context.planned.node.id === 's-pick') attempts.push(context.attempt);
        return {
          status: 'succeeded',
          artifact: envelope(context.planned.node.id, context.planned.inputHash),
        };
      },
      requestApproval: async () =>
        attempts.length === 1
          ? {
              decision: 'reject',
              actorId: 'operator',
              idempotencyKey: 'idem-retry',
              revisionInstruction: 'warmer',
            }
          : null,
    });

    expect(attempts).toEqual([1, 2]);
    expect(first.attemptsByNode.get('a-selection')).toBe(2);

    const resumed: number[] = [];
    const second = await interpreter.run({
      runId: 'run-attempt-2',
      graph: divergenceGraph(),
      blackboard: blackboard(),
      workspaceId: 'ws-divergence',
      nextAttemptByNode: first.attemptsByNode,
      executeNode: async (context) => {
        if (context.planned.node.id === 's-pick') resumed.push(context.attempt);
        return {
          status: 'succeeded',
          artifact: envelope(context.planned.node.id, context.planned.inputHash),
        };
      },
      requestApproval: async () => null,
    });

    expect(resumed).toEqual([3]);
    expect(second.attemptsByNode.get('a-selection')).toBe(3);
  });

  it('reuses a cross-run checkpoint artifact免审 when its source run explicitly approved it', async () => {
    const { interpreter, repository } = harness();
    const graph = divergenceGraph();

    // Source run records an explicit approving decision (production `run-function.ts` only
    // lets a cross-run requiresApproval hit skip re-approval in this case).
    const first = await interpreter.run({
      runId: 'run-resume-1',
      graph,
      blackboard: blackboard(),
      workspaceId: 'ws-divergence',
      executeNode: async (context) => ({
        status: 'succeeded',
        artifact: envelope(context.planned.node.id, context.planned.inputHash),
      }),
      requestApproval: async () => ({
        decision: 'approve',
        actorId: 'operator',
        idempotencyKey: 'idem-approve-source',
      }),
    });
    for (const artifact of first.artifactsByNode.values()) {
      repository.cache.set(artifact.inputHash, artifact);
    }

    let approvals = 0;
    const executed: string[] = [];
    const second = await interpreter.run({
      runId: 'run-resume-2',
      graph,
      blackboard: blackboard(),
      workspaceId: 'ws-divergence',
      nextAttemptByNode: first.attemptsByNode,
      executeNode: async (context) => {
        executed.push(context.planned.node.id);
        return {
          status: 'succeeded',
          artifact: envelope(context.planned.node.id, context.planned.inputHash),
        };
      },
      requestApproval: async () => {
        approvals += 1;
        return null;
      },
    });

    // Same inputs + explicitly approved source → cache hits, no re-approval, no re-execution.
    expect(approvals).toBe(0);
    expect(executed).toEqual([]);
    expect(second.executed).toEqual([]);
    expect(second.cacheHits).toContain('a-selection');
    // The decision made before the restart is still in force, so the join keeps its inputs.
    expect(second.attemptsByNode.get('a-selection')).toBe(1);
  });
});

describe('event sequence continuity', () => {
  it('continues numbering from startSeq so a resumed run never rewrites the log', async () => {
    const { interpreter, eventBus } = harness();

    await interpreter.run({
      runId: 'run-seq',
      graph: divergenceGraph(),
      blackboard: blackboard(),
      workspaceId: 'ws-divergence',
      startSeq: 41,
      executeNode: async (context) => ({
        status: 'succeeded',
        artifact: envelope(context.planned.node.id, context.planned.inputHash),
      }),
      requestApproval: async () => null,
    });

    expect(eventBus.events.length).toBeGreaterThan(0);
    expect(eventBus.events[0]?.seq).toBe(42);
    const seqs = eventBus.events.map((event) => event.seq);
    expect(new Set(seqs).size).toBe(seqs.length);
  });
});

/**
 * Issue #191 [P0] N01: a requiresApproval artifact this run produced but never had approved
 * (crash between the artifact write and the checkpoint) must re-enter approval on a same-run
 * replay — never be released downstream as a cache hit.
 */
function singleApprovalGraph(): GraphIR {
  return {
    graphId: 'g-n01',
    version: 1,
    nodes: [
      artifactNode('a-src'),
      stepNode('s-x', { executionTier: 'fast', inputs: [port('src')], outputs: [port('out')] }),
      artifactNode('a-x', { requiresApproval: true }),
    ],
    edges: [
      into('e-src', 'a-src', 's-x', 'src'),
      produced('e-x', 's-x', 'a-x', 'out'),
    ],
    blackboardSchemaVersion: 1,
  };
}

function entryArtifact(nodeId: string, inputHash: string, runId = 'seed-run'): ArtifactEnvelope {
  return {
    artifactId: `artifact-${nodeId}`,
    runId,
    nodeId,
    attempt: 1,
    inputHash,
    type: 'markdown',
    summary: `${nodeId} entry`,
    storageUri: `artifacts/${nodeId}.md`,
    sizeBytes: 3,
  };
}

describe('Issue #191 N01: produced-but-unapproved artifact re-enters approval on replay', () => {
  it('re-asks (parks) instead of releasing a same-run cache hit downstream', async () => {
    const repository = cacheRepository();
    const interpreter = new GraphInterpreter({
      sandbox: noopSandbox,
      eventBus: recordingBus(),
      repository,
      recordArtifact: async (artifact) => {
        repository.cache.set(artifact.inputHash, artifact);
      },
    });
    const graph = singleApprovalGraph();
    const seeded = new Map<string, ArtifactEnvelope>([
      ['a-src', entryArtifact('a-src', 'src-hash')],
    ]);

    // First pass: produce a-x at attempt 1, approve unattended.
    let executed = 0;
    const first = await interpreter.run({
      runId: 'run-n01',
      graph,
      blackboard: blackboard(),
      workspaceId: 'ws-n01',
      seedArtifacts: seeded,
      executeNode: async (context) => {
        executed += 1;
        return {
          status: 'succeeded',
          artifact: {
            ...entryArtifact('a-x', context.planned.inputHash, 'run-n01'),
          },
        };
      },
      requestApproval: async () => null,
    });
    expect(executed).toBe(1);
    const produced = first.artifactsByNode.get('a-x');
    expect(produced).toBeDefined();
    // The row is cached under this run's id (a provisional write, no approval row).
    repository.cache.set(produced!.inputHash, produced!);

    // Replay the SAME run with the artifact already recorded but NO approval decision: the
    // crash window. The step must NOT be released as a cache hit — it must park on approval.
    let approvals = 0;
    let replayExecuted = 0;
    const second = await interpreter.run({
      runId: 'run-n01',
      graph,
      blackboard: blackboard(),
      workspaceId: 'ws-n01',
      seedArtifacts: seeded,
      pendingApprovalArtifactIds: new Set(['a-x']),
      executeNode: async () => {
        replayExecuted += 1;
        throw new Error('must not execute during N01 replay');
      },
      requestApproval: async () => {
        approvals += 1;
        return null;
      },
    });

    expect(approvals).toBeGreaterThanOrEqual(1);
    expect(replayExecuted).toBe(0);
    expect(second.status).toBe('succeeded');
  });

  it('does NOT re-ask when a cross-run cache hit is NOT pending (approved upstream reuse)', async () => {
    const repository = cacheRepository();
    const interpreter = new GraphInterpreter({
      sandbox: noopSandbox,
      eventBus: recordingBus(),
      repository,
      recordArtifact: async (artifact) => {
        repository.cache.set(artifact.inputHash, artifact);
      },
    });
    const graph = singleApprovalGraph();
    const seeded = new Map<string, ArtifactEnvelope>([
      ['a-src', entryArtifact('a-src', 'src-hash')],
    ]);
    // Precompute the exact input hash by running once (no cache), then move the artifact to
    // an EARLIER run so the replay is a cross-run reuse.
    let approvals = 0;
    const first = await interpreter.run({
      runId: 'run-source',
      graph,
      blackboard: blackboard(),
      workspaceId: 'ws-n01',
      seedArtifacts: seeded,
      executeNode: async (context) => ({
        status: 'succeeded',
        artifact: { ...entryArtifact('a-x', context.planned.inputHash, 'run-source') },
      }),
      requestApproval: async () => null,
    });
    const fromSource = first.artifactsByNode.get('a-x');
    repository.cache.set(fromSource!.inputHash, fromSource!);

    await interpreter.run({
      runId: 'run-consumer',
      graph,
      blackboard: blackboard(),
      workspaceId: 'ws-n01',
      seedArtifacts: seeded,
      executeNode: async () => {
        throw new Error('cross-run approved reuse must not execute');
      },
      requestApproval: async () => {
        approvals += 1;
        return null;
      },
    });
    expect(approvals).toBe(0);
  });

  it('recomputes a cross-run hit whose source has NO approving decision (missing), matching run-function', async () => {
    // Production `run-function.ts` wrapper: a cross-run requiresApproval artifact is only
    //免审-reused when the source run recorded an explicit approving decision; a `missing`
    // source makes `findCachedArtifactByInputHash` return null so the step re-executes and
    // re-enters approval. Model that wrapper here rather than hand-setting pending state.
    const base = cacheRepository();
    let consumerRunId = '';
    const interpreter = new GraphInterpreter({
      sandbox: noopSandbox,
      eventBus: recordingBus(),
      repository: {
        ...base,
        async findCachedArtifactByInputHash(workspaceId, inputHash) {
          const cached = await base.findCachedArtifactByInputHash(workspaceId, inputHash);
          if (cached === null) return null;
          if (cached.runId !== consumerRunId && cached.nodeId === 'a-x') return null;
          return cached;
        },
      },
      recordArtifact: async (artifact) => {
        base.cache.set(artifact.inputHash, artifact);
      },
    });
    const graph = singleApprovalGraph();
    const seeded = new Map<string, ArtifactEnvelope>([
      ['a-src', entryArtifact('a-src', 'src-hash')],
    ]);
    const first = await interpreter.run({
      runId: 'run-source-unapproved',
      graph,
      blackboard: blackboard(),
      workspaceId: 'ws-n01',
      seedArtifacts: seeded,
      executeNode: async (context) => ({
        status: 'succeeded',
        artifact: { ...entryArtifact('a-x', context.planned.inputHash, 'run-source-unapproved') },
      }),
      requestApproval: async () => null,
    });
    const fromSource = first.artifactsByNode.get('a-x');
    base.cache.set(fromSource!.inputHash, fromSource!);

    consumerRunId = 'run-consumer-missing';
    let approvals = 0;
    let executed = 0;
    await interpreter.run({
      runId: consumerRunId,
      graph,
      blackboard: blackboard(),
      workspaceId: 'ws-n01',
      seedArtifacts: seeded,
      executeNode: async (context) => {
        executed += 1;
        return {
          status: 'succeeded',
          artifact: { ...entryArtifact('a-x', context.planned.inputHash, consumerRunId) },
        };
      },
      requestApproval: async () => {
        approvals += 1;
        return null;
      },
    });
    // Missing source is not免审: the step re-executes and re-enters approval.
    expect(executed).toBe(1);
    expect(approvals).toBeGreaterThanOrEqual(1);
  });
});

describe('Issue #191 F04: corrupt branch_select fails closed', () => {
  it('fails the run rather than silently keeping both branches', async () => {
    const { interpreter } = harness();
    const { executeNode } = recorder();
    const result = await interpreter.run({
      runId: 'run-branch-corrupt',
      graph: divergenceGraph(),
      blackboard: blackboard(),
      workspaceId: 'ws-divergence',
      executeNode,
      // branch_select with no chosen branch — a corrupt historical row.
      requestApproval: async () => ({
        decision: 'branch_select',
        actorId: 'operator',
        idempotencyKey: 'idem-corrupt',
      }),
    });
    expect(result.status).toBe('failed');
    expect(result.errors.some((entry) => /branch_select/.test(entry.error))).toBe(true);
  });
});

/**
 * Issue #191 [P0] S6: a production `requestApproval` that times out (`null`, no decision row)
 * must NOT be treated as unattended approval — the artifact stays gated and the run fails closed.
 */
describe('Issue #191 S6: production approval timeout fails closed', () => {
  it('does not release the join when a configured requester times out', async () => {
    const { interpreter } = harness();
    const { executeNode, ran } = recorder();
    const result = await interpreter.run({
      runId: 'run-s6',
      graph: divergenceGraph(),
      blackboard: blackboard(),
      workspaceId: 'ws-divergence',
      approvalTimeoutFailsClosed: true,
      executeNode,
      // A real requester whose 7-day durable wait elapsed with nothing on disk returns null.
      requestApproval: async () => null,
    });
    expect(result.status).toBe('failed');
    expect(result.errors.some((entry) => /timed out|not decided/.test(entry.error))).toBe(true);
    // The join consumes a-selection; it must never run against unreviewed bytes.
    expect(ran).not.toContain('s-join');
  });
});

/**
 * Issue #191 [P0] S5: a cross-run, already-approved `branch_select` must carry its chosen branch
 * so the losing candidate is pruned from the join's upstream (INV-4), never both.
 */
describe('Issue #191 S5: cross-run branch_select prunes the loser', () => {
  it('drops the unselected candidate when a cross-run a-selection is reused', async () => {
    const { interpreter, repository } = harness();
    const graph = divergenceGraph();
    const first = await interpreter.run({
      runId: 'run-s5-a',
      graph,
      blackboard: blackboard(),
      workspaceId: 'ws-divergence',
      executeNode: async (context) => ({
        status: 'succeeded',
        artifact: envelope(context.planned.node.id, context.planned.inputHash),
      }),
      requestApproval: async () => ({
        decision: 'branch_select',
        selectedBranchNodeId: 'a-variant-a',
        actorId: 'op',
        idempotencyKey: 'idem-s5',
      }),
    });
    // Cache everything EXCEPT a-final so s-join actually executes in the second run and its
    // upstream input list is observed (caching a-final would skip s-join entirely and make the
    // assertion below vacuous).
    for (const [nodeId, artifact] of first.artifactsByNode) {
      if (nodeId === 'a-final') continue;
      repository.cache.set(artifact.inputHash, artifact);
    }

    const { executeNode, upstream } = recorder();
    const second = await interpreter.run({
      runId: 'run-s5-b',
      graph,
      blackboard: blackboard(),
      workspaceId: 'ws-divergence',
      // The host resolves the source run's exact selection for the reused a-selection row.
      resolveCrossRunBranchSelection: async (_sourceRunId, nodeId) =>
        nodeId === 'a-selection' ? 'a-variant-a' : undefined,
      executeNode,
      requestApproval: async () => null,
    });
    expect(second.status).toBe('succeeded');
    expect(second.executed).toContain('s-join');
    // Real assertion: s-join's upstream is exactly the selection + the winning candidate.
    expect([...(upstream.get('s-join') ?? [])].sort()).toEqual(['a-selection', 'a-variant-a']);
  });
});

/**
 * Issue #191 [P0] S4: a manual (operator-edited) version is NOT an approval. When the node
 * requires approval, the manual version must still pass the checkpoint — never be silently
 * released just because `source === 'manual'`.
 */
describe('Issue #191 S4: a manual seed does not skip the checkpoint', () => {
  it('requests approval for a manual version instead of releasing it', async () => {
    const repository = cacheRepository();
    const interpreter = new GraphInterpreter({
      sandbox: noopSandbox,
      eventBus: recordingBus(),
      repository,
      recordArtifact: async (artifact) => {
        repository.cache.set(artifact.inputHash, artifact);
      },
    });
    const graph = singleApprovalGraph();
    const seededEntry = new Map<string, ArtifactEnvelope>([
      ['a-src', entryArtifact('a-src', 'src-hash')],
    ]);
    const first = await interpreter.run({
      runId: 'run-s4-a',
      graph,
      blackboard: blackboard(),
      workspaceId: 'ws-s4',
      seedArtifacts: seededEntry,
      executeNode: async (context) => ({
        status: 'succeeded',
        artifact: { ...entryArtifact('a-x', context.planned.inputHash, 'run-s4-a') },
      }),
      requestApproval: async () => null,
    });
    const ai = first.artifactsByNode.get('a-x');
    repository.cache.set(ai!.inputHash, ai!);

    // This run carries the operator's manual edit for the same node/hash.
    const manual: ArtifactEnvelope = {
      ...entryArtifact('a-x', ai!.inputHash, 'run-s4-b'),
      artifactId: 'manual-a-x',
      origin: 'manual',
    };
    let approvals = 0;
    let executed = 0;
    await interpreter.run({
      runId: 'run-s4-b',
      graph,
      blackboard: blackboard(),
      workspaceId: 'ws-s4',
      seedArtifacts: new Map<string, ArtifactEnvelope>([
        ['a-src', entryArtifact('a-src', 'src-hash')],
        ['a-x', manual],
      ]),
      executeNode: async () => {
        executed += 1;
        throw new Error('a manual cache hit must not re-execute');
      },
      requestApproval: async () => {
        approvals += 1;
        return { decision: 'approve', actorId: 'op', idempotencyKey: 'idem-s4' };
      },
    });
    expect(approvals).toBeGreaterThanOrEqual(1);
    expect(executed).toBe(0);
  });
});
