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
  GraphNode,
  NodeExecutor,
  PortSpec,
  RepositoryPort,
  SandboxPort,
  StepNode,
} from '../index.js';
import { GraphInterpreter } from './interpreter.js';
import { planExecution } from './plan.js';
import { validateGraph } from './topology.js';

/**
 * The M1 golden flow as a typed bipartite graph.
 *
 * The acceptance criteria name one shape: entry material → fast step → two parallel heavy
 * sandbox branches → human `branch_select` → downstream join → deliverable. It is encoded
 * as a graph rather than as prose so that a regression in any of the five properties it
 * depends on fails a named assertion:
 *
 *   1. the fast step runs before either branch starts,
 *   2. the two branches genuinely overlap in time,
 *   3. the join waits for both,
 *   4. a `branch_select` prunes only the losing candidate's exclusive subtree,
 *   5. a second run over unchanged inputs hits the cache everywhere.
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
    config?: Record<string, unknown>;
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
    config: params.config ?? {},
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

/**
 * The golden graph.
 *
 * `a-selection` is the human decision point: the run parks on the *artifact*, and the
 * `branch` edges out of its producer name the candidate artifacts the operator may pick
 * between. Those edges are `step_to_artifact` because a branch condition is attached to a
 * step's output port, and their targets are artifacts, not steps.
 *
 * The `data` edge that fills `a-selection` is declared before the `branch` edges: a step's
 * first `step_to_artifact` edge is the artifact it writes, so declaration order is the
 * contract here, not a style choice.
 */
function goldenGraph(): GraphIR {
  return {
    graphId: 'graph-m1-golden',
    version: 1,
    nodes: [
      artifactNode('a-topic'),
      // 1. Fast step: control-plane model call, no sandbox.
      stepNode('s-brief', {
        executionTier: 'fast',
        inputs: [port('topic')],
        outputs: [port('brief')],
      }),
      artifactNode('a-brief'),
      // 2 & 3. Two heavy branches dispatched to sandboxes in parallel.
      stepNode('s-variant-a', {
        inputs: [port('brief')],
        outputs: [port('variant')],
        config: { style: 'warm' },
      }),
      stepNode('s-variant-b', {
        inputs: [port('brief')],
        outputs: [port('variant')],
        config: { style: 'cool' },
      }),
      artifactNode('a-variant-a'),
      artifactNode('a-variant-b'),
      // 4. The human branch_select happens once this step has filled `a-selection`.
      stepNode('s-pick', {
        executionTier: 'fast',
        inputs: [port('candidateA'), port('candidateB')],
        outputs: [port('choice')],
      }),
      artifactNode('a-selection', { requiresApproval: true }),
      // 5. Join, fed by the selection and by whichever candidate survived it.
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
      // Both candidates feed the picker: the human needs both before choosing.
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

/** The golden graph plus a node only the losing branch can reach. */
function graphWithExclusiveSubtree(): GraphIR {
  const base = goldenGraph();
  return {
    ...base,
    nodes: [
      ...base.nodes,
      stepNode('s-refine-b', { inputs: [port('variant')], outputs: [port('refined')] }),
      artifactNode('a-refined-b'),
    ],
    edges: [
      ...base.edges,
      into('e-refine-b', 'a-variant-b', 's-refine-b', 'variant'),
      produced('e-refined-b', 's-refine-b', 'a-refined-b', 'refined'),
    ],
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

function envelope(nodeId: string, inputHash: string): ArtifactEnvelope {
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

function harness(): {
  interpreter: GraphInterpreter;
  eventBus: EventBusPort & { events: CanvasStreamEvent[] };
  repository: RepositoryPort & { cache: Map<string, ArtifactEnvelope> };
} {
  const eventBus = recordingEventBus();
  const repository = cacheRepository();
  return {
    interpreter: new GraphInterpreter({ sandbox: noopSandbox, eventBus, repository }),
    eventBus,
    repository,
  };
}

function succeed(): NodeExecutor {
  return async (context) => ({
    status: 'succeeded',
    artifact: envelope(context.planned.node.id, context.planned.inputHash),
  });
}

function plannedNodeIds(plan: ReturnType<typeof planExecution>): string[] {
  return plan.waves.flatMap((wave) => [
    ...wave.artifacts.map((planned) => planned.node.id),
    ...wave.steps.map((planned) => planned.node.id),
  ]);
}

describe('M1 golden flow on the bipartite graph', () => {
  it('is a valid eleven-node graph with the documented shape', () => {
    const g = goldenGraph();
    expect(validateGraph(g)).toEqual([]);
    expect(g.nodes.filter((node: GraphNode) => node.nodeType === 'artifact')).toHaveLength(6);
    expect(g.nodes.filter((node: GraphNode) => node.nodeType === 'step')).toHaveLength(5);
  });

  it('runs the fast step, then both branches in parallel, then the join', async () => {
    const { interpreter, eventBus } = harness();
    const timeline: string[] = [];
    let branchesInFlight = 0;
    let branchOverlap = false;

    const result = await interpreter.run({
      runId: 'run-golden',
      graph: goldenGraph(),
      blackboard: blackboard(),
      workspaceId: 'ws-golden',
      executeNode: async (context) => {
        const id = context.planned.node.id;
        timeline.push(`start:${id}`);
        if (id === 's-variant-a' || id === 's-variant-b') {
          branchesInFlight += 1;
          if (branchesInFlight === 2) branchOverlap = true;
          await new Promise<void>((resolve) => setTimeout(resolve, 15));
          branchesInFlight -= 1;
        }
        timeline.push(`end:${id}`);
        return {
          status: 'succeeded',
          artifact: envelope(id, context.planned.inputHash),
        };
      },
      requestApproval: async () => ({
        decision: 'branch_select',
        selectedBranchNodeId: 'a-variant-a',
        actorId: 'operator',
        idempotencyKey: 'idem-golden',
      }),
    });

    expect(result.status).toBe('succeeded');
    // 1. The fast step finishes before either branch starts.
    expect(timeline.indexOf('end:s-brief')).toBeLessThan(timeline.indexOf('start:s-variant-a'));
    // 2. The two branches overlap rather than serialize.
    expect(branchOverlap).toBe(true);
    // 3. The join waits for both branches.
    expect(timeline.indexOf('start:s-join')).toBeGreaterThan(timeline.indexOf('end:s-variant-a'));
    expect(timeline.indexOf('start:s-join')).toBeGreaterThan(timeline.indexOf('end:s-variant-b'));
    // The checkpoint is the artifact, and it really waited.
    expect(
      eventBus.events
        .filter((event) => event.kind === 'checkpoint_waiting')
        .map((event) => event.nodeId),
    ).toEqual(['a-selection']);
  });

  it('runs both candidates before the fork, because the human needs both to choose', () => {
    const plan = planExecution({
      graph: goldenGraph(),
      blackboardContentHash: 'bb',
      artifactsByNode: new Map(),
      selectedBranchNodeId: 'a-variant-a',
    });

    const planned = plannedNodeIds(plan);
    expect(planned).toContain('a-variant-a');
    expect(planned).toContain('a-variant-b');
    expect(planned).toContain('a-selection');
    expect(planned).toContain('s-join');
    expect(plan.skipped).toEqual([]);
  });

  it('prunes an exclusive subtree that only the losing branch could reach', () => {
    const plan = planExecution({
      graph: graphWithExclusiveSubtree(),
      blackboardContentHash: 'bb',
      artifactsByNode: new Map(),
      selectedBranchNodeId: 'a-variant-a',
    });

    const planned = plannedNodeIds(plan);
    expect(planned).not.toContain('s-refine-b');
    expect(planned).not.toContain('a-refined-b');
    expect(plan.skipped).toEqual([
      { nodeId: 's-refine-b', reason: 'branch_not_selected' },
      { nodeId: 'a-refined-b', reason: 'branch_not_selected' },
    ]);
  });

  it('feeds the join the selection and the winning candidate, never the rejected one', async () => {
    // A decision cuts what the losing candidate feeds, not the candidate itself: the
    // operator picked between two artifacts that both had to exist first.
    const { interpreter } = harness();
    const joinUpstream = new Map<string, string[]>();

    const result = await interpreter.run({
      runId: 'run-golden-upstream',
      graph: goldenGraph(),
      blackboard: blackboard(),
      workspaceId: 'ws-golden',
      executeNode: async (context) => {
        joinUpstream.set(
          context.planned.node.id,
          context.planned.upstreamArtifacts.map((artifact) => artifact.nodeId),
        );
        return {
          status: 'succeeded',
          artifact: envelope(context.planned.node.id, context.planned.inputHash),
        };
      },
      requestApproval: async () => ({
        decision: 'branch_select',
        selectedBranchNodeId: 'a-variant-a',
        actorId: 'operator',
        idempotencyKey: 'idem-upstream',
      }),
    });

    expect(result.status).toBe('succeeded');
    expect(joinUpstream.get('s-join')).toContain('a-selection');
    expect(joinUpstream.get('s-join')).toContain('a-variant-a');
    // Cutting the loser's outgoing edges is what keeps its artifact out of the join.
    expect(joinUpstream.get('s-join')).not.toContain('a-variant-b');
  });

  it('hits the cache on every artifact when nothing changed between runs', async () => {
    const { interpreter, repository } = harness();
    const g = goldenGraph();

    const first = await interpreter.run({
      runId: 'run-golden-1',
      graph: g,
      blackboard: blackboard(),
      workspaceId: 'ws-golden',
      executeNode: succeed(),
      requestApproval: async () => ({
        decision: 'branch_select',
        selectedBranchNodeId: 'a-variant-a',
        actorId: 'operator',
        idempotencyKey: 'idem-cache',
      }),
    });
    expect([...first.executed].sort()).toEqual([
      's-brief',
      's-join',
      's-pick',
      's-variant-a',
      's-variant-b',
    ]);
    for (const artifact of first.artifactsByNode.values()) {
      repository.cache.set(artifact.inputHash, artifact);
    }

    let executions = 0;
    const second = await interpreter.run({
      runId: 'run-golden-2',
      graph: g,
      blackboard: blackboard(),
      workspaceId: 'ws-golden',
      executeNode: async (context) => {
        executions += 1;
        return {
          status: 'succeeded',
          artifact: envelope(context.planned.node.id, context.planned.inputHash),
        };
      },
      // The decision is carried across the restart rather than re-asked, which is what a
      // resumed run does once the checkpoint artifact is already filled.
      selectedBranchNodeId: 'a-variant-a',
    });

    expect(executions).toBe(0);
    expect(second.executed).toEqual([]);
    expect([...second.cacheHits].sort()).toEqual([
      'a-brief',
      'a-final',
      'a-selection',
      'a-variant-a',
      'a-variant-b',
    ]);
  });

  it('recomputes every step when the shared blackboard changes', async () => {
    // Every step reads the frozen blackboard, so a blackboard edit is the one change that
    // legitimately invalidates everything — the "modify a blackboard entry" case.
    const { interpreter, repository } = harness();
    const g = goldenGraph();
    const approveEverything = async () => ({
      decision: 'approve' as const,
      actorId: 'operator',
      idempotencyKey: 'idem-bb',
    });

    const first = await interpreter.run({
      runId: 'run-bb-1',
      graph: g,
      blackboard: blackboard(),
      workspaceId: 'ws-golden',
      executeNode: succeed(),
      requestApproval: approveEverything,
    });
    for (const artifact of first.artifactsByNode.values()) {
      repository.cache.set(artifact.inputHash, artifact);
    }

    const edited = blackboard();
    edited.entries = { ...edited.entries, tone: 'formal' };

    const second = await interpreter.run({
      runId: 'run-bb-2',
      graph: g,
      blackboard: edited,
      workspaceId: 'ws-golden',
      executeNode: succeed(),
      requestApproval: approveEverything,
    });

    expect(second.cacheHits).toEqual([]);
    expect(second.executed).toHaveLength(5);
  });
});
