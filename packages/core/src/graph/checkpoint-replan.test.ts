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
    budget: { maxSteps: 15, maxTokens: 8192, timeoutSec: 180 },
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

  it('does not re-ask the human when the checkpoint artifact is already produced', async () => {
    const { interpreter, repository } = harness();
    const graph = divergenceGraph();

    const first = await interpreter.run({
      runId: 'run-resume-1',
      graph,
      blackboard: blackboard(),
      workspaceId: 'ws-divergence',
      executeNode: async (context) => ({
        status: 'succeeded',
        artifact: envelope(context.planned.node.id, context.planned.inputHash),
      }),
      requestApproval: async () => null,
    });
    for (const artifact of first.artifactsByNode.values()) {
      repository.cache.set(artifact.inputHash, artifact);
    }

    let approvals = 0;
    const second = await interpreter.run({
      runId: 'run-resume-2',
      graph,
      blackboard: blackboard(),
      workspaceId: 'ws-divergence',
      nextAttemptByNode: first.attemptsByNode,
      executeNode: async (context) => ({
        status: 'succeeded',
        artifact: envelope(context.planned.node.id, context.planned.inputHash),
      }),
      requestApproval: async () => {
        approvals += 1;
        return null;
      },
    });

    expect(approvals).toBe(0);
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
