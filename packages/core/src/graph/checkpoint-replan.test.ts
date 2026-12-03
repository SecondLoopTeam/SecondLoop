import { describe, expect, it } from 'vitest';
import type {
  ArtifactEnvelope,
  BlackboardSnapshot,
  CanvasStreamEvent,
  GraphIR,
  RepositoryPort,
  SkillNode,
} from '../index.js';
import type { EventBusPort, SandboxPort } from '../ports/index.js';
import { GraphInterpreter, type NodeExecutionContext, type NodeOutcome } from './interpreter.js';

/**
 * Two behaviours the durable layer depends on and the first-pass walker could not give:
 *
 *   1. a `branch_select` decided at a checkpoint stops the work that is sequenced after
 *      that checkpoint, so a rejected branch's private subtree never runs;
 *   2. a resumed run continues its event numbering, because `canvas_events` is keyed by
 *      (runId, seq) and a restart that renumbered from 1 would overwrite the log.
 *
 * The graph below is the same shape as `golden-flow.test.ts`: candidates fan in to the
 * checkpoint, the checkpoint's `branch` edges name the candidates the human may pick, and
 * the work a decision can still stop is sequenced off the checkpoint.
 */

function node(id: string, overrides: Partial<SkillNode> = {}): SkillNode {
  return {
    id,
    skillId: `skill-${id}`,
    skillVersion: '1.0.0',
    executionTier: 'agentic',
    config: {},
    budget: { maxSteps: 15, maxTokens: 8192, timeoutSec: 180 },
    ...overrides,
  };
}

function divergenceGraph(): GraphIR {
  return {
    graphId: 'graph-divergence',
    version: 1,
    nodes: [
      node('brief', { executionTier: 'fast' }),
      node('variant-a'),
      node('variant-b'),
      node('pick', { executionTier: 'fast', checkpointAfter: true }),
      node('final'),
    ],
    edges: [
      { id: 'e-brief-a', source: 'brief', target: 'variant-a', kind: 'data', inputSlot: 'brief' },
      { id: 'e-brief-b', source: 'brief', target: 'variant-b', kind: 'data', inputSlot: 'brief' },
      { id: 'e-a-pick', source: 'variant-a', target: 'pick', kind: 'data', inputSlot: 'candidate' },
      { id: 'e-b-pick', source: 'variant-b', target: 'pick', kind: 'data', inputSlot: 'candidate' },
      { id: 'e-pick-a', source: 'pick', target: 'variant-a', kind: 'branch', inputSlot: 'choice' },
      { id: 'e-pick-b', source: 'pick', target: 'variant-b', kind: 'branch', inputSlot: 'choice' },
      { id: 'e-pick-final', source: 'pick', target: 'final', kind: 'data', inputSlot: 'selected' },
    ],
    entryNodeIds: ['brief'],
    blackboardSchemaVersion: 1,
  };
}

function blackboard(): BlackboardSnapshot {
  return { version: 1, contentHash: 'frozen', entries: { topic: 't' }, assetUris: {} };
}

function artifact(nodeId: string, inputHash: string): ArtifactEnvelope {
  return {
    artifactId: `artifact-${nodeId}`,
    runId: 'run',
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

function emptyCache(): RepositoryPort {
  return {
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
}

const noopSandbox: SandboxPort = {
  async dispatchSkillJob() {
    return { jobId: 'unused' };
  },
  async steerRunningJob() {},
  async abortJob() {},
  async killJob() {},
};

function build(): {
  interpreter: GraphInterpreter;
  eventBus: EventBusPort & { events: CanvasStreamEvent[] };
} {
  const eventBus = recordingBus();
  return {
    interpreter: new GraphInterpreter({
      sandbox: noopSandbox,
      eventBus,
      repository: emptyCache(),
    }),
    eventBus,
  };
}

function recorder(ran: string[], inputs: Map<string, string[]>) {
  return async (context: NodeExecutionContext): Promise<NodeOutcome> => {
    const id = context.planned.node.id;
    ran.push(id);
    inputs.set(
      id,
      context.planned.upstreamArtifacts.map((entry) => entry.nodeId),
    );
    return { status: 'succeeded', artifact: artifact(id, context.planned.inputHash) };
  };
}

describe('branch_select at a checkpoint', () => {
  it('feeds the downstream node the winner plus the decision, never the rejected candidate', async () => {
    const inputs = new Map<string, string[]>();
    const { interpreter } = build();

    const result = await interpreter.run({
      runId: 'run-branch',
      graph: divergenceGraph(),
      blackboard: blackboard(),
      workspaceId: 'ws',
      executeNode: recorder([], inputs),
      requestApproval: async () => ({
        decision: 'branch_select',
        selectedBranchNodeId: 'variant-a',
        actorId: 'operator',
        idempotencyKey: 'idem-branch',
      }),
    });

    expect(result.status).toBe('succeeded');
    expect(inputs.get('final')).toContain('pick');
    // The rejected candidate's artifact must not reach the join.
    expect(inputs.get('final')).not.toContain('variant-b');
  });

  it('honours a decision taken before the run, so a cross-restart approval still prunes', async () => {
    const inputs = new Map<string, string[]>();
    const { interpreter } = build();

    await interpreter.run({
      runId: 'run-branch-preselected',
      graph: divergenceGraph(),
      blackboard: blackboard(),
      workspaceId: 'ws',
      selectedBranchNodeId: 'variant-b',
      executeNode: recorder([], inputs),
      requestApproval: async () => null,
    });

    expect(inputs.get('final')).not.toContain('variant-a');
  });

  it('keeps both candidates when the operator approves without selecting', async () => {
    const ran: string[] = [];
    const { interpreter } = build();

    await interpreter.run({
      runId: 'run-approve',
      graph: divergenceGraph(),
      blackboard: blackboard(),
      workspaceId: 'ws',
      executeNode: recorder(ran, new Map()),
      requestApproval: async () => ({
        decision: 'approve',
        actorId: 'operator',
        idempotencyKey: 'idem-approve',
      }),
    });

    expect(ran).toEqual(expect.arrayContaining(['variant-a', 'variant-b', 'final']));
  });

  it('never runs a node twice across the replans a checkpoint forces', async () => {
    const ran: string[] = [];
    const { interpreter } = build();

    await interpreter.run({
      runId: 'run-no-double',
      graph: divergenceGraph(),
      blackboard: blackboard(),
      workspaceId: 'ws',
      executeNode: recorder(ran, new Map()),
      requestApproval: async () => ({
        decision: 'branch_select',
        selectedBranchNodeId: 'variant-a',
        actorId: 'operator',
        idempotencyKey: 'idem-no-double',
      }),
    });

    expect(new Set(ran).size).toBe(ran.length);
  });
});

describe('event sequence continuity', () => {
  it('continues numbering from startSeq so a resumed run never rewrites the log', async () => {
    const { interpreter, eventBus } = build();

    await interpreter.run({
      runId: 'run-seq',
      graph: {
        graphId: 'g',
        version: 1,
        nodes: [node('a')],
        edges: [],
        entryNodeIds: ['a'],
        blackboardSchemaVersion: 1,
      },
      blackboard: blackboard(),
      workspaceId: 'ws',
      startSeq: 41,
      executeNode: async (context) => ({
        status: 'succeeded',
        artifact: artifact(context.planned.node.id, context.planned.inputHash),
      }),
    });

    expect(eventBus.events.length).toBeGreaterThan(0);
    expect(eventBus.events[0]?.seq).toBe(42);
    const seqs = eventBus.events.map((event) => event.seq);
    expect(new Set(seqs).size).toBe(seqs.length);
  });
});
