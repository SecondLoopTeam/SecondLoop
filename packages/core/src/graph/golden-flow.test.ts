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
import { planExecution } from './plan.js';
import { validateGraph } from './topology.js';

/**
 * The M1 golden flow, end to end at the interpreter level.
 *
 * The acceptance criteria name one specific shape: shared blackboard → fast node →
 * two parallel heavy sandbox branches → human `branch_select` → downstream join.
 * It is encoded here as a graph rather than as prose so that a regression in any of
 * the five properties it depends on fails a named assertion:
 *
 *   1. the fast node runs before either branch starts,
 *   2. the two branches genuinely overlap in time,
 *   3. the join node waits for both,
 *   4. selecting a branch prunes only that branch's exclusive subtree,
 *   5. a second run over unchanged inputs hits the cache everywhere.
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

/**
 * The five-node golden graph.
 *
 * Shape: shared blackboard → `brief` (fast) → `variant-a` / `variant-b` in parallel
 * → `pick` (the human `branch_select` checkpoint) → `final`.
 *
 * `variant-*` carry `data` edges into `pick`, so the fork waits for both candidates
 * to land — that is the fan-in the acceptance criteria describe. The `branch` edges
 * out of `pick` record *which* candidates the human may choose between; selecting one
 * cuts the other's edge and everything only it could reach.
 */
function goldenGraph(): GraphIR {
  return {
    graphId: 'graph-m1-golden',
    version: 1,
    nodes: [
      // 1. Fast node: control-plane model call, no sandbox.
      node('brief', { executionTier: 'fast', skillId: 'brief-writer' }),
      // 2 & 3. Two heavy branches dispatched in parallel to sandboxes.
      node('variant-a', { skillId: 'storyboard-writer', config: { style: 'warm' } }),
      node('variant-b', { skillId: 'storyboard-writer', config: { style: 'cool' } }),
      // 4. Human branch_select happens here, after both variants land.
      node('pick', { executionTier: 'fast', skillId: 'branch-picker', checkpointAfter: true }),
      // 5. Join node fed by the chosen branch.
      node('final', { skillId: 'storyboard-writer', config: { stage: 'final' } }),
    ],
    edges: [
      { id: 'e-brief-a', source: 'brief', target: 'variant-a', kind: 'data', inputSlot: 'brief' },
      { id: 'e-brief-b', source: 'brief', target: 'variant-b', kind: 'data', inputSlot: 'brief' },
      // Both candidates feed the fork; this is the fan-in that makes `pick` wait.
      { id: 'e-a-pick', source: 'variant-a', target: 'pick', kind: 'data', inputSlot: 'candidate' },
      { id: 'e-b-pick', source: 'variant-b', target: 'pick', kind: 'data', inputSlot: 'candidate' },
      // `branch` edges run from the fork point to each candidate it may select.
      { id: 'e-pick-a', source: 'pick', target: 'variant-a', kind: 'branch', inputSlot: 'choice' },
      { id: 'e-pick-b', source: 'pick', target: 'variant-b', kind: 'branch', inputSlot: 'choice' },
      { id: 'e-pick-final', source: 'pick', target: 'final', kind: 'data', inputSlot: 'selected' },
    ],
    entryNodeIds: ['brief'],
    blackboardSchemaVersion: 1,
  };
}

function blackboard(): BlackboardSnapshot {
  return {
    version: 1,
    contentHash: 'frozen-at-trigger',
    entries: { topic: 'how to make sourdough starter', tone: 'friendly', durationSec: 45 },
    assetUris: {},
  };
}

function artifact(nodeId: string, inputHash: string): ArtifactEnvelope {
  return {
    artifactId: `artifact-${nodeId}`,
    runId: 'run-golden',
    nodeId,
    attempt: 1,
    inputHash,
    type: 'markdown',
    summary: `${nodeId} output`,
    storageUri: `artifacts/${nodeId}.md`,
    sizeBytes: 512,
  };
}

function recordingEventBus(): EventBusPort & { events: CanvasStreamEvent[] } {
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

describe('M1 golden flow at the interpreter level', () => {
  it('is a valid graph with the documented five-node shape', () => {
    const g = goldenGraph();
    expect(validateGraph(g)).toEqual([]);
    expect(g.nodes).toHaveLength(5);
  });

  it('runs fast node, then both branches in parallel, then the join', async () => {
    const g = goldenGraph();
    const eventBus = recordingEventBus();
    const interpreter = new GraphInterpreter({
      sandbox: noopSandbox,
      eventBus,
      repository: cacheRepository(),
    });

    const timeline: string[] = [];
    let branchOverlap = false;
    let branchesInFlight = 0;

    const executeNode = async (context: NodeExecutionContext): Promise<NodeOutcome> => {
      const id = context.planned.node.id;
      timeline.push(`start:${id}`);

      if (id === 'variant-a' || id === 'variant-b') {
        branchesInFlight += 1;
        if (branchesInFlight === 2) branchOverlap = true;
        await new Promise<void>((resolve) => setTimeout(resolve, 15));
        branchesInFlight -= 1;
      }

      timeline.push(`end:${id}`);
      return {
        status: 'succeeded',
        artifact: artifact(id, context.planned.inputHash),
      };
    };

    const result = await interpreter.run({
      runId: 'run-golden',
      graph: g,
      blackboard: blackboard(),
      workspaceId: 'ws-golden',
      executeNode,
      requestApproval: async () => ({
        decision: 'branch_select',
        selectedBranchNodeId: 'variant-a',
        actorId: 'operator',
        idempotencyKey: 'idem-golden',
      }),
    });

    expect(result.status).toBe('succeeded');
    // 1. The fast node finishes before either branch starts.
    expect(timeline.indexOf('end:brief')).toBeLessThan(timeline.indexOf('start:variant-a'));
    // 2. The two branches overlap rather than serialize.
    expect(branchOverlap).toBe(true);
    // 3. The join waits for both branches.
    expect(timeline.indexOf('start:final')).toBeGreaterThan(timeline.indexOf('end:variant-a'));
    expect(timeline.indexOf('start:final')).toBeGreaterThan(timeline.indexOf('end:variant-b'));
    // The checkpoint node emitted its waiting event.
    expect(eventBus.events.some((event) => event.kind === 'checkpoint_waiting')).toBe(true);
  });

  it('runs both candidates before the fork, because the human needs both to choose', () => {
    // The whole point of a multi-branch comparison is that both variants exist when
    // the operator decides. Pruning must therefore not touch them.
    const g = goldenGraph();
    const plan = planExecution({
      graph: g,
      blackboardContentHash: 'bb',
      artifactsByNode: new Map(),
      selectedBranchNodeId: 'variant-a',
    });

    const planned = plan.waves.flatMap((wave) => wave.nodes.map((entry) => entry.node.id));
    expect(planned).toContain('variant-a');
    expect(planned).toContain('variant-b');
    expect(planned).toContain('pick');
    expect(planned).toContain('final');
    expect(plan.skipped).toEqual([]);
  });

  it('prunes an exclusive subtree that only the losing branch could reach', () => {
    // A losing branch with its own private downstream node must lose that node too.
    const g = goldenGraph();
    const withExclusive: GraphIR = {
      ...g,
      nodes: [...g.nodes, node('variant-b-only', { skillId: 'refine' })],
      edges: [
        ...g.edges,
        {
          id: 'e-b-only',
          source: 'variant-b',
          target: 'variant-b-only',
          kind: 'data',
          inputSlot: 'draft',
        },
      ],
    };

    const plan = planExecution({
      graph: withExclusive,
      blackboardContentHash: 'bb',
      artifactsByNode: new Map(),
      selectedBranchNodeId: 'variant-a',
    });

    const planned = plan.waves.flatMap((wave) => wave.nodes.map((entry) => entry.node.id));
    expect(planned).not.toContain('variant-b-only');
    expect(plan.skipped).toEqual([{ nodeId: 'variant-b-only', reason: 'branch_not_selected' }]);
  });

  it('hits the cache on every node when nothing changed between runs', async () => {
    const g = goldenGraph();
    const repository = cacheRepository();
    const interpreter = new GraphInterpreter({
      sandbox: noopSandbox,
      eventBus: recordingEventBus(),
      repository,
    });
    const executor = async (context: NodeExecutionContext): Promise<NodeOutcome> => ({
      status: 'succeeded',
      artifact: artifact(context.planned.node.id, context.planned.inputHash),
    });

    const first = await interpreter.run({
      runId: 'run-golden-1',
      graph: g,
      blackboard: blackboard(),
      workspaceId: 'ws-golden',
      executeNode: executor,
      requestApproval: async () => null,
    });
    for (const envelope of first.artifactsByNode.values()) {
      repository.cache.set(envelope.inputHash, envelope);
    }
    expect(first.executed).toHaveLength(5);

    let executions = 0;
    const second = await interpreter.run({
      runId: 'run-golden-2',
      graph: g,
      blackboard: blackboard(),
      workspaceId: 'ws-golden',
      executeNode: async (context) => {
        executions += 1;
        return { status: 'succeeded', artifact: artifact(context.planned.node.id, context.planned.inputHash) };
      },
      requestApproval: async () => null,
    });

    expect(executions).toBe(0);
    expect(second.cacheHits).toHaveLength(5);
  });

  it('recomputes the whole graph when the shared blackboard changes', async () => {
    // Every node reads the frozen blackboard, so a blackboard edit is the one change
    // that legitimately invalidates everything — this is the "modify a blackboard
    // entry" case from the acceptance criteria.
    const g = goldenGraph();
    const repository = cacheRepository();
    const interpreter = new GraphInterpreter({
      sandbox: noopSandbox,
      eventBus: recordingEventBus(),
      repository,
    });
    const executor = async (context: NodeExecutionContext): Promise<NodeOutcome> => ({
      status: 'succeeded',
      artifact: artifact(context.planned.node.id, context.planned.inputHash),
    });

    const first = await interpreter.run({
      runId: 'run-bb-1',
      graph: g,
      blackboard: blackboard(),
      workspaceId: 'ws-golden',
      executeNode: executor,
      requestApproval: async () => null,
    });
    for (const envelope of first.artifactsByNode.values()) {
      repository.cache.set(envelope.inputHash, envelope);
    }

    const edited = blackboard();
    edited.entries = { ...edited.entries, tone: 'formal' };

    const second = await interpreter.run({
      runId: 'run-bb-2',
      graph: g,
      blackboard: edited,
      workspaceId: 'ws-golden',
      executeNode: executor,
      requestApproval: async () => null,
    });

    expect(second.cacheHits).toEqual([]);
    expect(second.executed).toHaveLength(5);
  });
});
