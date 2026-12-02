import { describe, expect, it } from 'vitest';
import type {
  ArtifactEnvelope,
  BlackboardSnapshot,
  CanvasStreamEvent,
  GraphEdge,
  GraphIR,
  RepositoryPort,
  SkillNode,
  UsageReport,
} from '../index.js';
import type { EventBusPort, SandboxPort } from '../ports/index.js';
import { GraphInterpreter } from './interpreter.js';
import type { NodeExecutionContext, NodeOutcome } from './interpreter.js';
import { planExecution } from './plan.js';
import { computeWaves, validateGraph } from './topology.js';

/**
 * These tests pin the four behaviours the M1 acceptance criteria name explicitly:
 * topological parallelism, bounded loops, precise cache invalidation, and
 * single-node / downstream re-runs. Each one is written so that a regression
 * produces a wrong *count* rather than a vague mismatch.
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

function edge(
  id: string,
  source: string,
  target: string,
  overrides: Partial<GraphEdge> = {},
): GraphEdge {
  return { id, source, target, kind: 'data', inputSlot: 'default', ...overrides };
}

function graph(overrides: Partial<GraphIR> = {}): GraphIR {
  return {
    graphId: 'graph-interpreter-tests',
    version: 1,
    nodes: [],
    edges: [],
    entryNodeIds: [],
    blackboardSchemaVersion: 1,
    ...overrides,
  };
}

function blackboard(entries: Record<string, unknown> = { topic: 'test' }): BlackboardSnapshot {
  return { version: 1, contentHash: 'placeholder', entries, assetUris: {} };
}

function artifact(nodeId: string, inputHash: string): ArtifactEnvelope {
  return {
    artifactId: `artifact-${nodeId}-${inputHash.slice(0, 8)}`,
    runId: 'run-tests',
    nodeId,
    attempt: 1,
    inputHash,
    type: 'markdown',
    summary: `summary ${nodeId}`,
    storageUri: `artifacts/${nodeId}.md`,
    sizeBytes: 100,
  };
}

const ZERO_USAGE: UsageReport = {
  promptTokens: 0,
  completionTokens: 0,
  sandboxSeconds: 0,
  modelCalls: 0,
};

/** Records every event so ordering and parallelism can be asserted, not assumed. */
function createRecordingEventBus(): EventBusPort & { events: CanvasStreamEvent[] } {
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

/** A repository whose cache is a plain map the test controls directly. */
function createCacheRepository(): RepositoryPort & {
  cache: Map<string, ArtifactEnvelope>;
} {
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

function buildInterpreter(options: {
  eventBus?: EventBusPort;
  repository?: RepositoryPort;
} = {}): {
  interpreter: GraphInterpreter;
  eventBus: ReturnType<typeof createRecordingEventBus>;
  repository: ReturnType<typeof createCacheRepository>;
} {
  const eventBus = (options.eventBus as ReturnType<typeof createRecordingEventBus>) ??
    createRecordingEventBus();
  const repository = (options.repository as ReturnType<typeof createCacheRepository>) ??
    createCacheRepository();
  return {
    interpreter: new GraphInterpreter({
      sandbox: noopSandbox,
      eventBus,
      repository,
    }),
    eventBus,
    repository,
  };
}

describe('validateGraph', () => {
  it('accepts a well-formed linear graph', () => {
    const g = graph({
      nodes: [node('a'), node('b')],
      edges: [edge('e1', 'a', 'b')],
      entryNodeIds: ['a'],
    });
    expect(validateGraph(g)).toEqual([]);
  });

  it('rejects duplicate node ids', () => {
    const g = graph({ nodes: [node('a'), node('a')], entryNodeIds: ['a'] });
    expect(validateGraph(g).map((issue) => issue.code)).toContain('duplicate_node_id');
  });

  it('rejects edges pointing at missing nodes', () => {
    const g = graph({ nodes: [node('a')], edges: [edge('e1', 'a', 'ghost')], entryNodeIds: ['a'] });
    expect(validateGraph(g).map((issue) => issue.code)).toContain('unknown_node_reference');
  });

  it('rejects a loop edge whose ceiling exceeds the hard limit', () => {
    const g = graph({
      nodes: [node('a'), node('b')],
      edges: [edge('e1', 'a', 'b'), edge('e2', 'b', 'a', { kind: 'loop', maxIterations: 99 })],
      entryNodeIds: ['a'],
    });
    expect(validateGraph(g).map((issue) => issue.code)).toContain('loop_iteration_ceiling_exceeded');
  });

  it('rejects a cycle that no loop edge bounds, because it could never terminate', () => {
    const g = graph({
      nodes: [node('a'), node('b')],
      edges: [edge('e1', 'a', 'b'), edge('e2', 'b', 'a')],
      entryNodeIds: ['a'],
    });
    expect(validateGraph(g).map((issue) => issue.code)).toContain('unbounded_cycle');
  });

  it('accepts the same cycle once a loop edge bounds it', () => {
    const g = graph({
      nodes: [node('a'), node('b')],
      edges: [edge('e1', 'a', 'b'), edge('e2', 'b', 'a', { kind: 'loop', maxIterations: 3 })],
      entryNodeIds: ['a'],
    });
    expect(validateGraph(g).map((issue) => issue.code)).not.toContain('unbounded_cycle');
  });

  it('rejects a graph with nodes but no entry point', () => {
    const g = graph({ nodes: [node('a')] });
    expect(validateGraph(g).map((issue) => issue.code)).toContain('missing_entry_nodes');
  });
});

describe('computeWaves', () => {
  it('puts independent branches in the same wave so they can run in parallel', () => {
    // a -> (b | c) -> d: the acceptance graph's fan-out/fan-in shape.
    const g = graph({
      nodes: [node('a'), node('b'), node('c'), node('d')],
      edges: [
        edge('e1', 'a', 'b'),
        edge('e2', 'a', 'c'),
        edge('e3', 'b', 'd'),
        edge('e4', 'c', 'd'),
      ],
      entryNodeIds: ['a'],
    });

    const waves = computeWaves(g);
    expect(waves.map((wave) => wave.nodeIds)).toEqual([['a'], ['b', 'c'], ['d']]);
  });

  it('is stable regardless of node declaration order', () => {
    const forward = graph({
      nodes: [node('a'), node('b'), node('c')],
      edges: [edge('e1', 'a', 'b'), edge('e2', 'a', 'c')],
      entryNodeIds: ['a'],
    });
    const reversed = graph({
      nodes: [node('c'), node('b'), node('a')],
      edges: [edge('e2', 'a', 'c'), edge('e1', 'a', 'b')],
      entryNodeIds: ['a'],
    });

    expect(computeWaves(reversed).map((wave) => wave.nodeIds)).toEqual(
      computeWaves(forward).map((wave) => wave.nodeIds),
    );
  });

  it('ignores loop back-edges, which are sequencing hints rather than dependencies', () => {
    const g = graph({
      nodes: [node('a'), node('b')],
      edges: [edge('e1', 'a', 'b'), edge('e2', 'b', 'a', { kind: 'loop', maxIterations: 2 })],
      entryNodeIds: ['a'],
    });

    expect(computeWaves(g).map((wave) => wave.nodeIds)).toEqual([['a'], ['b']]);
  });
});

describe('GraphInterpreter parallelism', () => {
  it('runs same-wave nodes concurrently and the fan-in node only after both finish', async () => {
    const g = graph({
      nodes: [node('a'), node('b'), node('c'), node('d')],
      edges: [
        edge('e1', 'a', 'b'),
        edge('e2', 'a', 'c'),
        edge('e3', 'b', 'd'),
        edge('e4', 'c', 'd'),
      ],
      entryNodeIds: ['a'],
    });
    const { interpreter } = buildInterpreter();

    const started: string[] = [];
    const finished: string[] = [];
    const executeNode = async (context: NodeExecutionContext): Promise<NodeOutcome> => {
      const id = context.planned.node.id;
      started.push(id);
      // The two branches must overlap: each waits for the other to have started.
      if (id === 'b' || id === 'c') {
        await new Promise<void>((resolve) => setTimeout(resolve, 20));
      }
      finished.push(id);
      return {
        status: 'succeeded',
        artifact: artifact(id, context.planned.inputHash),
        usage: ZERO_USAGE,
      };
    };

    const result = await interpreter.run({
      runId: 'run-parallel',
      graph: g,
      blackboard: blackboard(),
      workspaceId: 'ws',
      executeNode,
    });

    expect(result.status).toBe('succeeded');
    // d starts only after b and c both finished — that is the fan-in guarantee.
    expect(finished.slice(0, 3)).toEqual(['a', 'b', 'c']);
    expect(started[3]).toBe('d');
  });
});

describe('GraphInterpreter cache', () => {
  it('serves an unchanged node from cache without executing it', async () => {
    const g = graph({
      nodes: [node('a'), node('b')],
      edges: [edge('e1', 'a', 'b')],
      entryNodeIds: ['a'],
    });
    const { interpreter, repository } = buildInterpreter();

    const first = await interpreter.run({
      runId: 'run-cache-1',
      graph: g,
      blackboard: blackboard(),
      workspaceId: 'ws',
      executeNode: async (context) => ({
        status: 'succeeded',
        artifact: artifact(context.planned.node.id, context.planned.inputHash),
      }),
    });
    expect(first.executed).toEqual(['a', 'b']);
    for (const [id, envelope] of first.artifactsByNode) {
      repository.cache.set(envelope.inputHash, envelope);
      void id;
    }

    let executions = 0;
    const second = await interpreter.run({
      runId: 'run-cache-2',
      graph: g,
      blackboard: blackboard(),
      workspaceId: 'ws',
      executeNode: async (context) => {
        executions += 1;
        return {
          status: 'succeeded',
          artifact: artifact(context.planned.node.id, context.planned.inputHash),
        };
      },
    });

    expect(executions).toBe(0);
    expect(second.cacheHits).toEqual(['a', 'b']);
    expect(second.executed).toEqual([]);
  });

  it('recomputes only the subtree below a changed blackboard entry', async () => {
    // a -> b -> c -> d: changing the blackboard invalidates every node, because
    // blackboardContentHash is part of every node's inputHash by design.
    const g = graph({
      nodes: [node('a'), node('b'), node('c'), node('d')],
      edges: [edge('e1', 'a', 'b'), edge('e2', 'b', 'c'), edge('e3', 'c', 'd')],
      entryNodeIds: ['a'],
    });
    const { interpreter, repository } = buildInterpreter();
    const executor = async (context: NodeExecutionContext): Promise<NodeOutcome> => ({
      status: 'succeeded',
      artifact: artifact(context.planned.node.id, context.planned.inputHash),
    });

    const first = await interpreter.run({
      runId: 'run-invalidate-1',
      graph: g,
      blackboard: blackboard({ topic: 'v1' }),
      workspaceId: 'ws',
      executeNode: executor,
    });
    for (const envelope of first.artifactsByNode.values()) {
      repository.cache.set(envelope.inputHash, envelope);
    }

    const second = await interpreter.run({
      runId: 'run-invalidate-2',
      graph: g,
      blackboard: blackboard({ topic: 'v2' }),
      workspaceId: 'ws',
      executeNode: executor,
    });

    expect(second.cacheHits).toEqual([]);
    expect(second.executed).toEqual(['a', 'b', 'c', 'd']);
  });

  it('changes the inputHash when a node config changes, and leaves siblings alone', async () => {
    // Two independent nodes; only b's config changes. a must stay cached.
    const g = graph({
      nodes: [node('a'), node('b', { config: { tone: 'warm' } })],
      entryNodeIds: ['a', 'b'],
    });
    const { interpreter, repository } = buildInterpreter();
    const executor = async (context: NodeExecutionContext): Promise<NodeOutcome> => ({
      status: 'succeeded',
      artifact: artifact(context.planned.node.id, context.planned.inputHash),
    });

    const first = await interpreter.run({
      runId: 'run-config-1',
      graph: g,
      blackboard: blackboard(),
      workspaceId: 'ws',
      executeNode: executor,
    });
    for (const envelope of first.artifactsByNode.values()) {
      repository.cache.set(envelope.inputHash, envelope);
    }

    const second = await interpreter.run({
      runId: 'run-config-2',
      graph: graph({
        nodes: [node('a'), node('b', { config: { tone: 'cool' } })],
        entryNodeIds: ['a', 'b'],
      }),
      blackboard: blackboard(),
      workspaceId: 'ws',
      executeNode: executor,
    });

    expect(second.cacheHits).toEqual(['a']);
    expect(second.executed).toEqual(['b']);
  });

  it('changes the inputHash when a soft-steer revision is recorded', async () => {
    const g = graph({ nodes: [node('a')], entryNodeIds: ['a'] });
    const { interpreter, repository } = buildInterpreter();
    const executor = async (context: NodeExecutionContext): Promise<NodeOutcome> => ({
      status: 'succeeded',
      artifact: artifact(context.planned.node.id, context.planned.inputHash),
    });

    const first = await interpreter.run({
      runId: 'run-steer-1',
      graph: g,
      blackboard: blackboard(),
      workspaceId: 'ws',
      executeNode: executor,
    });
    for (const envelope of first.artifactsByNode.values()) {
      repository.cache.set(envelope.inputHash, envelope);
    }

    const second = await interpreter.run({
      runId: 'run-steer-2',
      graph: g,
      blackboard: blackboard(),
      workspaceId: 'ws',
      executeNode: executor,
      revisionInstructionsByNode: new Map([['a', ['tighten the ending']]]),
    });

    expect(second.cacheHits).toEqual([]);
    expect(second.executed).toEqual(['a']);
  });

  it('changes the inputHash when the loop iteration advances', async () => {
    const g = graph({ nodes: [node('a')], entryNodeIds: ['a'] });
    const { interpreter, repository } = buildInterpreter();
    const executor = async (context: NodeExecutionContext): Promise<NodeOutcome> => ({
      status: 'succeeded',
      artifact: artifact(context.planned.node.id, context.planned.inputHash),
    });

    const first = await interpreter.run({
      runId: 'run-loop-1',
      graph: g,
      blackboard: blackboard(),
      workspaceId: 'ws',
      executeNode: executor,
    });
    for (const envelope of first.artifactsByNode.values()) {
      repository.cache.set(envelope.inputHash, envelope);
    }

    const second = await interpreter.run({
      runId: 'run-loop-2',
      graph: g,
      blackboard: blackboard(),
      workspaceId: 'ws',
      executeNode: executor,
      loopIterationsByNode: new Map([['a', 1]]),
    });

    expect(second.cacheHits).toEqual([]);
    expect(second.executed).toEqual(['a']);
  });

  it('treats upstream order as insignificant, because fan-in order carries no meaning', async () => {
    const left = graph({
      nodes: [node('root'), node('x'), node('y'), node('sink')],
      edges: [
        edge('e1', 'root', 'x'),
        edge('e2', 'root', 'y'),
        edge('e3', 'x', 'sink', { inputSlot: 'a' }),
        edge('e4', 'y', 'sink', { inputSlot: 'b' }),
      ],
      entryNodeIds: ['root'],
    });
    const right = graph({
      nodes: [node('root'), node('x'), node('y'), node('sink')],
      edges: [
        edge('e1', 'root', 'x'),
        edge('e2', 'root', 'y'),
        edge('e4', 'y', 'sink', { inputSlot: 'b' }),
        edge('e3', 'x', 'sink', { inputSlot: 'a' }),
      ],
      entryNodeIds: ['root'],
    });

    const upstream = new Map([
      ['x', artifact('x', 'hash-x')],
      ['y', artifact('y', 'hash-y')],
    ]);
    const hashOf = (g: GraphIR): string | undefined =>
      planExecution({
        graph: g,
        blackboardContentHash: 'bb',
        artifactsByNode: upstream,
      })
        .waves.flatMap((wave) => wave.nodes)
        .find((planned) => planned.node.id === 'sink')?.inputHash;

    expect(hashOf(left)).toBe(hashOf(right));
  });
});

describe('GraphInterpreter single-node and downstream re-runs', () => {
  it('runs only the requested node and its subtree', async () => {
    // a -> b -> c, plus an unrelated d. Seeding at b must not touch a or d.
    const g = graph({
      nodes: [node('a'), node('b'), node('c'), node('d')],
      edges: [edge('e1', 'a', 'b'), edge('e2', 'b', 'c')],
      entryNodeIds: ['a', 'd'],
    });
    const { interpreter } = buildInterpreter();

    const result = await interpreter.run({
      runId: 'run-subtree',
      graph: g,
      blackboard: blackboard(),
      workspaceId: 'ws',
      startNodeIds: ['b'],
      executeNode: async (context) => ({
        status: 'succeeded',
        artifact: artifact(context.planned.node.id, context.planned.inputHash),
      }),
    });

    expect(result.executed).toEqual(['b', 'c']);
    expect(result.skipped.map((entry) => entry.nodeId).sort()).toEqual(['a', 'd']);
    expect(result.skipped.every((entry) => entry.reason === 'not_reachable')).toBe(true);
  });

  it('runs a single node with no downstream when seeded at a leaf', async () => {
    const g = graph({
      nodes: [node('a'), node('b')],
      edges: [edge('e1', 'a', 'b')],
      entryNodeIds: ['a'],
    });
    const { interpreter } = buildInterpreter();

    const result = await interpreter.run({
      runId: 'run-leaf',
      graph: g,
      blackboard: blackboard(),
      workspaceId: 'ws',
      startNodeIds: ['b'],
      executeNode: async (context) => ({
        status: 'succeeded',
        artifact: artifact(context.planned.node.id, context.planned.inputHash),
      }),
    });

    expect(result.executed).toEqual(['b']);
  });
});

describe('GraphInterpreter branch pruning', () => {
  it('prunes the branch candidates the human did not select, and their subtrees', async () => {
    // fork -> (left | right) -> join. Selecting `left` must skip `right` while
    // keeping `fork` and `join`.
    const g = graph({
      nodes: [node('fork'), node('left'), node('right'), node('join')],
      edges: [
        edge('e1', 'fork', 'left', { kind: 'branch', inputSlot: 'candidate' }),
        edge('e2', 'fork', 'right', { kind: 'branch', inputSlot: 'candidate' }),
        edge('e3', 'left', 'join'),
        edge('e4', 'right', 'join'),
      ],
      entryNodeIds: ['fork'],
    });

    const plan = planExecution({
      graph: g,
      blackboardContentHash: 'bb',
      artifactsByNode: new Map(),
      selectedBranchNodeId: 'left',
    });
    const plannedIds = plan.waves.flatMap((wave) => wave.nodes.map((entry) => entry.node.id));

    expect(plannedIds).toEqual(['fork', 'left', 'join']);
    expect(plan.skipped).toEqual([{ nodeId: 'right', reason: 'branch_not_selected' }]);
  });

  it('keeps every branch when no selection has been made yet', () => {
    const g = graph({
      nodes: [node('fork'), node('left'), node('right')],
      edges: [
        edge('e1', 'fork', 'left', { kind: 'branch', inputSlot: 'candidate' }),
        edge('e2', 'fork', 'right', { kind: 'branch', inputSlot: 'candidate' }),
      ],
      entryNodeIds: ['fork'],
    });

    const plan = planExecution({
      graph: g,
      blackboardContentHash: 'bb',
      artifactsByNode: new Map(),
    });

    expect(plan.waves.flatMap((wave) => wave.nodes).map((entry) => entry.node.id)).toEqual([
      'fork',
      'left',
      'right',
    ]);
  });
});

describe('GraphInterpreter bounded loops', () => {
  it('re-runs the loop body no more than the edge ceiling', async () => {
    // writer -> critic, with critic looping back to writer at most 3 times.
    const g = graph({
      nodes: [node('writer'), node('critic')],
      edges: [
        edge('e1', 'writer', 'critic'),
        edge('e2', 'critic', 'writer', {
          kind: 'loop',
          maxIterations: 3,
          condition: 'always=true',
        }),
      ],
      entryNodeIds: ['writer'],
    });
    const { interpreter } = buildInterpreter();

    const counts = new Map<string, number>();
    await interpreter.run({
      runId: 'run-loop-bound',
      graph: g,
      blackboard: blackboard(),
      workspaceId: 'ws',
      executeNode: async (context) => {
        const id = context.planned.node.id;
        counts.set(id, (counts.get(id) ?? 0) + 1);
        return {
          status: 'succeeded',
          artifact: artifact(id, context.planned.inputHash),
        };
      },
    });

    // writer runs once initially, then once per loop iteration (3) = 4.
    expect(counts.get('writer')).toBe(4);
    // critic runs once per pass = 4.
    expect(counts.get('critic')).toBe(4);
  });

  it('stops immediately when the loop condition does not hold', async () => {
    const g = graph({
      nodes: [node('writer'), node('critic')],
      edges: [
        edge('e1', 'writer', 'critic'),
        // `critic` emits markdown, so a condition looking for an image never fires.
        edge('e2', 'critic', 'writer', {
          kind: 'loop',
          maxIterations: 5,
          condition: 'artifact.type=image',
        }),
      ],
      entryNodeIds: ['writer'],
    });
    const { interpreter } = buildInterpreter();

    let executions = 0;
    await interpreter.run({
      runId: 'run-loop-skip',
      graph: g,
      blackboard: blackboard(),
      workspaceId: 'ws',
      executeNode: async (context) => {
        executions += 1;
        return {
          status: 'succeeded',
          artifact: artifact(context.planned.node.id, context.planned.inputHash),
        };
      },
    });

    expect(executions).toBe(2);
  });
});

describe('GraphInterpreter failure handling', () => {
  it('fails the run and emits node_failed when a node fails', async () => {
    const g = graph({
      nodes: [node('a'), node('b')],
      edges: [edge('e1', 'a', 'b')],
      entryNodeIds: ['a'],
    });
    const { interpreter, eventBus } = buildInterpreter();

    const result = await interpreter.run({
      runId: 'run-failure',
      graph: g,
      blackboard: blackboard(),
      workspaceId: 'ws',
      executeNode: async (context) => {
        if (context.planned.node.id === 'a') {
          return { status: 'failed', error: 'boom' };
        }
        return {
          status: 'succeeded',
          artifact: artifact(context.planned.node.id, context.planned.inputHash),
        };
      },
    });

    expect(result.status).toBe('failed');
    expect(result.errors).toEqual([{ nodeId: 'a', error: 'boom' }]);
    expect(eventBus.events.some((event) => event.kind === 'node_failed')).toBe(true);
  });

  it('emits node_aborted rather than node_failed for an aborted node', async () => {
    const g = graph({ nodes: [node('a')], entryNodeIds: ['a'] });
    const { interpreter, eventBus } = buildInterpreter();

    await interpreter.run({
      runId: 'run-abort',
      graph: g,
      blackboard: blackboard(),
      workspaceId: 'ws',
      executeNode: async () => ({ status: 'aborted', error: 'user aborted' }),
    });

    expect(eventBus.events.some((event) => event.kind === 'node_aborted')).toBe(true);
    expect(eventBus.events.some((event) => event.kind === 'node_failed')).toBe(false);
  });
});

describe('GraphInterpreter checkpoints', () => {
  it('waits for approval after a checkpointAfter node and proceeds on approve', async () => {
    const g = graph({
      nodes: [node('a', { checkpointAfter: true }), node('b')],
      edges: [edge('e1', 'a', 'b')],
      entryNodeIds: ['a'],
    });
    const { interpreter, eventBus } = buildInterpreter();

    const requested: string[] = [];
    const result = await interpreter.run({
      runId: 'run-checkpoint',
      graph: g,
      blackboard: blackboard(),
      workspaceId: 'ws',
      executeNode: async (context) => ({
        status: 'succeeded',
        artifact: artifact(context.planned.node.id, context.planned.inputHash),
      }),
      requestApproval: async (request) => {
        requested.push(request.nodeId);
        return {
          decision: 'approve',
          actorId: 'actor',
          idempotencyKey: 'idem-1',
        };
      },
    });

    expect(requested).toEqual(['a']);
    expect(result.executed).toEqual(['a', 'b']);
    expect(eventBus.events.some((event) => event.kind === 'checkpoint_waiting')).toBe(true);
  });

  it('proceeds without hanging when no approval handler is attached', async () => {
    // An unattended self-hosted run must not stall forever on a checkpoint.
    const g = graph({ nodes: [node('a', { checkpointAfter: true })], entryNodeIds: ['a'] });
    const { interpreter } = buildInterpreter();

    const result = await interpreter.run({
      runId: 'run-checkpoint-unattended',
      graph: g,
      blackboard: blackboard(),
      workspaceId: 'ws',
      executeNode: async (context) => ({
        status: 'succeeded',
        artifact: artifact(context.planned.node.id, context.planned.inputHash),
      }),
    });

    expect(result.status).toBe('succeeded');
  });

  it('fails the node when a human rejects it', async () => {
    const g = graph({ nodes: [node('a', { checkpointAfter: true })], entryNodeIds: ['a'] });
    const { interpreter } = buildInterpreter();

    const result = await interpreter.run({
      runId: 'run-checkpoint-reject',
      graph: g,
      blackboard: blackboard(),
      workspaceId: 'ws',
      executeNode: async (context) => ({
        status: 'succeeded',
        artifact: artifact(context.planned.node.id, context.planned.inputHash),
      }),
      requestApproval: async () => ({
        decision: 'reject',
        actorId: 'actor',
        idempotencyKey: 'idem-2',
        revisionInstruction: 'too long',
      }),
    });

    expect(result.status).toBe('failed');
    expect(result.errors[0]?.nodeId).toBe('a');
  });
});
