import { describe, expect, it } from 'vitest';
import type {
  ArtifactEnvelope,
  ArtifactNode,
  BlackboardSnapshot,
  BipartiteEdge,
  CanvasStreamEvent,
  DataTypeSpec,
  EdgeKind,
  EventBusPort,
  GraphIR,
  GraphNode,
  NodeExecutor,
  PortSpec,
  RepositoryPort,
  RunGraphResult,
  SandboxPort,
  StepNode,
  UsageReport,
} from '../index.js';
import { GraphInterpreter, onceOnlyEventKey } from './interpreter.js';
import { planExecution } from './plan.js';

/**
 * The four M1 acceptance behaviours, restated for the typed bipartite graph:
 * topological parallelism, bounded loops, precise cache invalidation, and
 * single-node / downstream re-runs — plus the checkpoint contract, where approval parks
 * on the *artifact* node and a rejection becomes the next attempt of its producer.
 *
 * Each test is written so that a regression produces a wrong count or a wrong node id
 * rather than a vague mismatch.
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
    budget: { maxTokens: 8192 },
  };
}

/** artifact -> step. */
function into(
  id: string,
  artifactId: string,
  stepId: string,
  slot: string,
  kind: EdgeKind = 'data',
): BipartiteEdge {
  return { id, source: artifactId, target: stepId, direction: 'artifact_to_step', slot, kind };
}

/** step -> artifact. */
function produced(
  id: string,
  stepId: string,
  artifactId: string,
  slot: string,
  extra: Partial<BipartiteEdge> = {},
): BipartiteEdge {
  return {
    id,
    source: stepId,
    target: artifactId,
    direction: 'step_to_artifact',
    slot,
    kind: 'data',
    ...extra,
  };
}

function graphOf(nodes: GraphNode[], edges: BipartiteEdge[], graphId: string): GraphIR {
  return { graphId, version: 1, nodes, edges, blackboardSchemaVersion: 1 };
}

/** topic -> draft -> final. */
function linearGraph(draftNeedsApproval = false): GraphIR {
  return graphOf(
    [
      artifactNode('a-topic'),
      stepNode('s-draft', { inputs: [port('topic')], outputs: [port('draft')] }),
      artifactNode('a-draft', draftNeedsApproval ? { requiresApproval: true } : {}),
      stepNode('s-final', { inputs: [port('draft')], outputs: [port('final')] }),
      artifactNode('a-final', { deliverable: true }),
    ],
    [
      into('e-topic', 'a-topic', 's-draft', 'topic'),
      produced('e-draft', 's-draft', 'a-draft', 'draft'),
      into('e-final-in', 'a-draft', 's-final', 'draft'),
      produced('e-final', 's-final', 'a-final', 'final'),
    ],
    'graph-linear',
  );
}

/** brief -> (left | right) -> join: the fan-out/fan-in shape. */
function fanOutGraph(leftConfig: Record<string, unknown> = {}): GraphIR {
  return graphOf(
    [
      artifactNode('a-topic'),
      stepNode('s-brief', { inputs: [port('topic')], outputs: [port('brief')] }),
      artifactNode('a-brief'),
      stepNode('s-left', { inputs: [port('brief')], outputs: [port('left')], config: leftConfig }),
      stepNode('s-right', { inputs: [port('brief')], outputs: [port('right')] }),
      artifactNode('a-left'),
      artifactNode('a-right'),
      stepNode('s-join', {
        inputs: [port('left'), port('right')],
        outputs: [port('join')],
      }),
      artifactNode('a-join'),
    ],
    [
      into('e-topic', 'a-topic', 's-brief', 'topic'),
      produced('e-brief', 's-brief', 'a-brief', 'brief'),
      into('e-brief-left', 'a-brief', 's-left', 'brief'),
      into('e-brief-right', 'a-brief', 's-right', 'brief'),
      produced('e-left', 's-left', 'a-left', 'left'),
      produced('e-right', 's-right', 'a-right', 'right'),
      into('e-left-join', 'a-left', 's-join', 'left'),
      into('e-right-join', 'a-right', 's-join', 'right'),
      produced('e-join', 's-join', 'a-join', 'join'),
    ],
    'graph-fan-out',
  );
}

/**
 * draft -> (qa | polish), with qa looping back onto the draft it judges.
 *
 * The loop edge is declared last because the interpreter reads a step's *first*
 * step->artifact edge as the artifact it fills, and a loop edge is control flow.
 */
function loopGraph(condition = 'always=true', maxIterations: number | null = 3): GraphIR {
  return graphOf(
    [
      artifactNode('a-topic'),
      stepNode('s-draft', { inputs: [port('topic')], outputs: [port('draft')] }),
      artifactNode('a-draft'),
      stepNode('s-qa', {
        inputs: [port('draft')],
        outputs: [port('verdict'), port('regenerate')],
      }),
      stepNode('s-polish', { inputs: [port('draft')], outputs: [port('polished')] }),
      artifactNode('a-verdict'),
      artifactNode('a-polished'),
    ],
    [
      into('e-topic', 'a-topic', 's-draft', 'topic'),
      produced('e-draft', 's-draft', 'a-draft', 'draft'),
      into('e-qa', 'a-draft', 's-qa', 'draft'),
      into('e-polish', 'a-draft', 's-polish', 'draft'),
      produced('e-verdict', 's-qa', 'a-verdict', 'verdict'),
      produced('e-polished', 's-polish', 'a-polished', 'polished'),
      produced('e-loop', 's-qa', 'a-draft', 'regenerate', {
        kind: 'loop',
        ...(maxIterations === null ? {} : { maxIterations }),
        condition,
      }),
    ],
    'graph-loop',
  );
}

function blackboard(entries: Record<string, unknown> = { topic: 'sourdough' }): BlackboardSnapshot {
  return { version: 1, contentHash: 'frozen-at-trigger', entries, assetUris: {} };
}

function envelope(nodeId: string, inputHash: string): ArtifactEnvelope {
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
function createCacheRepository(): RepositoryPort & { cache: Map<string, ArtifactEnvelope> } {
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
  const eventBus = createRecordingEventBus();
  const repository = createCacheRepository();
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
    usage: ZERO_USAGE,
  });
}

function seedCache(
  repository: { cache: Map<string, ArtifactEnvelope> },
  result: RunGraphResult,
): void {
  for (const artifact of result.artifactsByNode.values()) {
    repository.cache.set(artifact.inputHash, artifact);
  }
}

describe('GraphInterpreter topological parallelism', () => {
  it('keeps both branch steps in flight at once and joins only after both land', async () => {
    const { interpreter } = harness();
    const timeline: string[] = [];

    const result = await interpreter.run({
      runId: 'run-parallel',
      graph: fanOutGraph(),
      blackboard: blackboard(),
      workspaceId: 'ws-tests',
      executeNode: async (context) => {
        const id = context.planned.node.id;
        timeline.push(`start:${id}`);
        if (id === 's-left' || id === 's-right') {
          await new Promise<void>((resolve) => setTimeout(resolve, 20));
        }
        timeline.push(`end:${id}`);
        return {
          status: 'succeeded',
          artifact: envelope(id, context.planned.inputHash),
        };
      },
    });

    expect(result.status).toBe('succeeded');
    // The brief step gates the fork.
    expect(timeline.indexOf('start:s-brief')).toBeLessThan(timeline.indexOf('start:s-left'));

    // Both branch steps start before either one finishes: real overlap, not a fast sequence.
    const firstBranchEnd = Math.min(
      timeline.indexOf('end:s-left'),
      timeline.indexOf('end:s-right'),
    );
    expect(timeline.indexOf('start:s-left')).toBeLessThan(firstBranchEnd);
    expect(timeline.indexOf('start:s-right')).toBeLessThan(firstBranchEnd);

    // The join waits for both branches, so neither artifact can be missing at fan-in.
    expect(timeline.indexOf('start:s-join')).toBeGreaterThan(timeline.indexOf('end:s-left'));
    expect(timeline.indexOf('start:s-join')).toBeGreaterThan(timeline.indexOf('end:s-right'));
  });
});

describe('GraphInterpreter cache', () => {
  it('serves a second identical run entirely from cache', async () => {
    const { interpreter, repository } = harness();
    const g = fanOutGraph();

    const first = await interpreter.run({
      runId: 'run-cache-1',
      graph: g,
      blackboard: blackboard(),
      workspaceId: 'ws-tests',
      executeNode: succeed(),
    });
    expect([...first.executed].sort()).toEqual(['s-brief', 's-join', 's-left', 's-right']);
    seedCache(repository, first);

    let executions = 0;
    const second = await interpreter.run({
      runId: 'run-cache-2',
      graph: g,
      blackboard: blackboard(),
      workspaceId: 'ws-tests',
      executeNode: async (context) => {
        executions += 1;
        return {
          status: 'succeeded',
          artifact: envelope(context.planned.node.id, context.planned.inputHash),
        };
      },
    });

    expect(executions).toBe(0);
    expect(second.executed).toEqual([]);
    // Entry artifacts are supplied by the operator, so only produced ones can be hits.
    expect([...second.cacheHits].sort()).toEqual(['a-brief', 'a-join', 'a-left', 'a-right']);
  });

  it('recomputes every step when the shared blackboard changes', async () => {
    const { interpreter, repository } = harness();
    const g = linearGraph();

    const first = await interpreter.run({
      runId: 'run-bb-1',
      graph: g,
      blackboard: blackboard({ topic: 'v1' }),
      workspaceId: 'ws-tests',
      executeNode: succeed(),
    });
    seedCache(repository, first);

    const second = await interpreter.run({
      runId: 'run-bb-2',
      graph: g,
      blackboard: blackboard({ topic: 'v2' }),
      workspaceId: 'ws-tests',
      executeNode: succeed(),
    });

    expect(second.cacheHits).toEqual([]);
    expect([...second.executed].sort()).toEqual(['s-draft', 's-final']);
  });

  it('invalidates one branch and its downstream when only that branch config changes', async () => {
    const { interpreter, repository } = harness();

    const first = await interpreter.run({
      runId: 'run-config-1',
      graph: fanOutGraph({ tone: 'warm' }),
      blackboard: blackboard(),
      workspaceId: 'ws-tests',
      executeNode: succeed(),
    });
    seedCache(repository, first);

    const second = await interpreter.run({
      runId: 'run-config-2',
      graph: fanOutGraph({ tone: 'cool' }),
      blackboard: blackboard(),
      workspaceId: 'ws-tests',
      executeNode: succeed(),
    });

    // The untouched sibling stays cached; the join re-runs because its input hash changed.
    expect([...second.cacheHits].sort()).toEqual(['a-brief', 'a-right']);
    expect([...second.executed].sort()).toEqual(['s-join', 's-left']);
  });

  it('treats upstream fan-in order as insignificant', () => {
    const base = fanOutGraph();
    const reordered: GraphIR = {
      ...base,
      edges: base.edges.map((edge) => ({ ...edge })).reverse(),
    };
    const upstream = new Map([
      ['a-left', envelope('a-left', 'hash-left')],
      ['a-right', envelope('a-right', 'hash-right')],
    ]);

    const hashOf = (graph: GraphIR): string | undefined =>
      planExecution({ graph, blackboardContentHash: 'bb', artifactsByNode: upstream })
        .waves.flatMap((wave) => wave.steps)
        .find((planned) => planned.node.id === 's-join')?.inputHash;

    expect(hashOf(reordered)).toBe(hashOf(base));
    expect(hashOf(base)).toBeDefined();
  });

  it('forces the target step to execute while unrelated steps stay cached', async () => {
    const { interpreter, repository, eventBus } = harness();
    const g = fanOutGraph();

    const first = await interpreter.run({
      runId: 'run-force-1',
      graph: g,
      blackboard: blackboard(),
      workspaceId: 'ws-tests',
      executeNode: succeed(),
    });
    seedCache(repository, first);
    eventBus.events.length = 0;

    const executions: string[] = [];
    const second = await interpreter.run({
      runId: 'run-force-2',
      graph: g,
      blackboard: blackboard(),
      workspaceId: 'ws-tests',
      forceExecuteNodeIds: new Set(['s-left']),
      executeNode: async (context) => {
        executions.push(context.planned.node.id);
        return {
          status: 'succeeded',
          artifact: {
            ...envelope(context.planned.node.id, context.planned.inputHash),
            artifactId: `forced-${context.planned.node.id}`,
            runId: 'run-force-2',
          },
        };
      },
    });

    // The untouched sibling stays cached; the target and its downstream re-run because the
    // target's forced input hash changed.
    expect([...second.cacheHits].sort()).toEqual(['a-brief', 'a-right']);
    expect(executions).toEqual(['s-left', 's-join']);
    expect(second.executed).toEqual(['s-left', 's-join']);
    expect(second.artifactsByNode.get('a-brief')?.artifactId).toBe(
      first.artifactsByNode.get('a-brief')?.artifactId,
    );
    expect(second.artifactsByNode.get('a-left')?.inputHash).not.toBe(
      first.artifactsByNode.get('a-left')?.inputHash,
    );

    // Cache hits carry the run the cached bytes came from; fresh outputs do not.
    const briefHit = eventBus.events.find(
      (event) => event.nodeId === 'a-brief' && event.kind === 'artifact_ready',
    );
    expect(briefHit?.payload['sourceRunId']).toBe('run-tests');
    const leftReady = eventBus.events
      .filter((event) => event.nodeId === 'a-left' && event.kind === 'artifact_ready')
      .at(-1);
    expect(leftReady?.payload['fromCache']).toBe(false);
    expect(leftReady?.payload).not.toHaveProperty('sourceRunId');
  });

  it('forces element items, the whole-step path, and the aggregate lookup in an element graph', async () => {
    const { interpreter, repository, eventBus } = harness();
    const LIST: DataTypeSpec = {
      media: 'json',
      cardinality: 'list',
      elementType: { media: 'json', cardinality: 'single' },
    };
    const JSON_SINGLE: DataTypeSpec = { media: 'json', cardinality: 'single' };
    const g = graphOf(
      [
        artifactNode('a-src', { dataType: { ...LIST } }),
        stepNode('s-elem', {
          inputs: [{ slot: 'item', label: 'item', required: true, dataType: { ...JSON_SINGLE } }],
          outputs: [{ slot: 'out', label: 'out', required: true, dataType: { ...LIST } }],
        }),
        artifactNode('a-mid', { dataType: { ...LIST } }),
        stepNode('s-after', {
          inputs: [{ slot: 'items', label: 'items', required: true, dataType: { ...LIST } }],
          outputs: [{ slot: 'final', label: 'final', required: true, dataType: { ...MD } }],
        }),
        artifactNode('a-final'),
      ],
      [
        {
          ...into('e-src', 'a-src', 's-elem', 'item'),
          fanout: 'element' as const,
        },
        produced('e-mid', 's-elem', 'a-mid', 'out'),
        into('e-after', 'a-mid', 's-after', 'items'),
        produced('e-final', 's-after', 'a-final', 'final'),
      ],
      'graph-element-force',
    );
    const source: ArtifactEnvelope = {
      ...envelope('a-src', 'source-list-hash'),
      artifactId: 'artifact-src',
      type: 'json',
      items: [
        { elementId: 'e1', title: 'one' },
        { elementId: 'e2', title: 'two' },
      ],
    };
    const executeWith = (runId: string, calls: string[]): NodeExecutor => async (context) => {
      const step = context.planned.node.id;
      calls.push(`${step}${context.itemKey === undefined ? '' : `#${context.itemKey}`}`);
      return {
        status: 'succeeded',
        artifact: {
          ...envelope(step, context.planned.inputHash),
          artifactId: `${runId}:${step}:${context.itemKey ?? 'all'}:${context.planned.inputHash.slice(0, 6)}`,
          runId,
          nodeId: context.outputArtifact.id,
          ...(context.itemKey === undefined ? {} : { itemKey: context.itemKey }),
          type: context.outputArtifact.id === 'a-mid' ? 'json' : 'markdown',
        },
      };
    };

    const firstCalls: string[] = [];
    const first = await interpreter.run({
      runId: 'run-force-elem-1',
      graph: g,
      blackboard: blackboard(),
      workspaceId: 'ws-tests',
      seedArtifacts: new Map([['a-src', source]]),
      executeNode: executeWith('run-force-elem-1', firstCalls),
    });
    expect(first.status).toBe('succeeded');
    for (const artifact of first.artifactsByNode.values()) {
      repository.cache.set(artifact.inputHash, artifact);
    }
    for (const artifact of first.itemArtifacts?.values() ?? []) {
      repository.cache.set(artifact.inputHash, artifact);
    }
    eventBus.events.length = 0;

    // Forcing the whole step after the aggregate: item and aggregate cache hits still apply.
    const afterCalls: string[] = [];
    const wholeForced = await interpreter.run({
      runId: 'run-force-elem-2',
      graph: g,
      blackboard: blackboard(),
      workspaceId: 'ws-tests',
      seedArtifacts: new Map([['a-src', source]]),
      forceExecuteNodeIds: new Set(['s-after']),
      executeNode: executeWith('run-force-elem-2', afterCalls),
    });
    expect(afterCalls).toEqual(['s-after']);
    expect(wholeForced.executed).toEqual(['s-after']);
    expect(wholeForced.cacheHits).toEqual(
      expect.arrayContaining(['a-mid', 'a-mid#e1', 'a-mid#e2']),
    );

    // Forcing the element step bypasses both per-item lookups and the aggregate lookup.
    eventBus.events.length = 0;
    const elemCalls: string[] = [];
    const elemForced = await interpreter.run({
      runId: 'run-force-elem-3',
      graph: g,
      blackboard: blackboard(),
      workspaceId: 'ws-tests',
      seedArtifacts: new Map([['a-src', source]]),
      forceExecuteNodeIds: new Set(['s-elem']),
      executeNode: executeWith('run-force-elem-3', elemCalls),
    });
    // The forced items re-run (bypassing the item lookup), the aggregate is rebuilt (bypassing
    // the aggregate lookup), and its downstream step invalidates on the new aggregate hash.
    expect(elemCalls.sort()).toEqual(['s-after', 's-elem#e1', 's-elem#e2']);
    expect([...elemForced.executed].sort()).toEqual(
      expect.arrayContaining(['s-elem#e1', 's-elem#e2']),
    );
    const aggregateReady = eventBus.events
      .filter((event) => event.nodeId === 'a-mid' && event.kind === 'artifact_ready')
      .at(-1);
    expect(aggregateReady?.payload['fromCache']).toBe(false);
    expect(elemForced.artifactsByNode.get('a-mid')?.inputHash).not.toBe(
      first.artifactsByNode.get('a-mid')?.inputHash,
    );
  });
});

describe('GraphInterpreter missing required upstream', () => {
  it('fails the seeded step in Chinese naming the upstream step and slot', async () => {
    const { interpreter, eventBus } = harness();
    const base = linearGraph();
    const labelled: GraphIR = {
      ...base,
      nodes: base.nodes.map((node) =>
        node.id === 's-draft' ? { ...node, label: '写初稿' } : node,
      ),
    };

    const result = await interpreter.run({
      runId: 'run-missing-port',
      graph: labelled,
      blackboard: blackboard(),
      workspaceId: 'ws-tests',
      startNodeIds: ['s-final'],
      executeNode: succeed(),
    });

    const expected =
      '上游步骤「写初稿」的产物「draft」未产出，无法执行本步骤；请先重跑上游步骤或补齐入口参数。';
    expect(result.status).toBe('failed');
    expect(result.executed).toEqual([]);
    expect(result.errors).toEqual([{ nodeId: 's-final', error: expected }]);
    const failed = eventBus.events.find(
      (event) => event.nodeId === 's-final' && event.kind === 'node_failed',
    );
    expect(failed?.payload['error']).toBe(expected);
  });
});

describe('GraphInterpreter single-node and downstream re-runs', () => {
  it('runs only the requested artifact and its downstream subtree', async () => {
    const { interpreter } = harness();

    const result = await interpreter.run({
      runId: 'run-subtree',
      graph: fanOutGraph(),
      blackboard: blackboard(),
      workspaceId: 'ws-tests',
      startNodeIds: ['a-brief'],
      executeNode: succeed(),
    });

    expect([...result.executed].sort()).toEqual(['s-join', 's-left', 's-right']);
    expect(result.skipped.map((entry) => entry.nodeId).sort()).toEqual(['a-topic', 's-brief']);
    expect(result.skipped.every((entry) => entry.reason === 'not_reachable')).toBe(true);
  });

  it('runs a single producer step when seeded at a leaf', async () => {
    const { interpreter } = harness();

    const result = await interpreter.run({
      runId: 'run-leaf',
      graph: linearGraph(),
      blackboard: blackboard(),
      workspaceId: 'ws-tests',
      startNodeIds: ['s-final'],
      // Upstream of a partial re-run comes from the ancestor chain; a required input port
      // with no upstream artifact now fails the seed explicitly (Issue #68 D1).
      seedArtifacts: new Map([['a-draft', envelope('a-draft', 'base-draft')]]),
      executeNode: succeed(),
    });

    expect(result.executed).toEqual(['s-final']);
    expect(result.skipped.map((entry) => entry.nodeId).sort()).toEqual([
      'a-draft',
      'a-topic',
      's-draft',
    ]);
  });
});

describe('GraphInterpreter bounded loops', () => {
  it('re-runs the loop body exactly as often as the edge ceiling allows', async () => {
    const { interpreter } = harness();
    const counts = new Map<string, number>();

    const result = await interpreter.run({
      runId: 'run-loop-bound',
      graph: loopGraph(),
      blackboard: blackboard(),
      workspaceId: 'ws-tests',
      executeNode: async (context) => {
        const id = context.planned.node.id;
        counts.set(id, (counts.get(id) ?? 0) + 1);
        return { status: 'succeeded', artifact: envelope(id, context.planned.inputHash) };
      },
    });

    // The body is everything downstream of the artifact the loop edge names.
    expect(counts.get('s-draft')).toBe(1);
    expect(counts.get('s-qa')).toBe(4);
    expect(counts.get('s-polish')).toBe(4);
    // Every iteration is a distinct attempt, so the durable rows cannot collide.
    expect(result.attemptsByNode.get('a-verdict')).toBe(4);
    expect(result.status).toBe('succeeded');
  });

  it('runs past the old 20-iteration ceiling when the edge explicitly asks for more', async () => {
    const { interpreter } = harness();
    const counts = new Map<string, number>();

    const result = await interpreter.run({
      runId: 'run-loop-over-20',
      graph: loopGraph('always=true', 25),
      blackboard: blackboard(),
      workspaceId: 'ws-tests',
      executeNode: async (context) => {
        const id = context.planned.node.id;
        counts.set(id, (counts.get(id) ?? 0) + 1);
        return { status: 'succeeded', artifact: envelope(id, context.planned.inputHash) };
      },
    });

    expect(counts.get('s-qa')).toBe(26);
    expect(counts.get('s-polish')).toBe(26);
    expect(result.status).toBe('succeeded');
  });

  it('accepts a loop edge with no maxIterations and lets its condition decide', async () => {
    const { interpreter } = harness();
    const counts = new Map<string, number>();

    const result = await interpreter.run({
      runId: 'run-loop-condition-only',
      graph: loopGraph('artifact.media=image', null),
      blackboard: blackboard(),
      workspaceId: 'ws-tests',
      executeNode: async (context) => {
        const id = context.planned.node.id;
        counts.set(id, (counts.get(id) ?? 0) + 1);
        return { status: 'succeeded', artifact: envelope(id, context.planned.inputHash) };
      },
    });

    // The condition does not hold, so the body runs only its initial pass; no implicit
    // default ceiling is injected when maxIterations is omitted.
    expect(counts.get('s-draft')).toBe(1);
    expect(counts.get('s-qa')).toBe(1);
    expect(counts.get('s-polish')).toBe(1);
    expect(result.status).toBe('succeeded');
  });

  it('stops immediately when the loop condition does not hold', async () => {
    const { interpreter } = harness();
    const counts = new Map<string, number>();

    await interpreter.run({
      runId: 'run-loop-skip',
      graph: loopGraph('artifact.media=image'),
      blackboard: blackboard(),
      workspaceId: 'ws-tests',
      executeNode: async (context) => {
        const id = context.planned.node.id;
        counts.set(id, (counts.get(id) ?? 0) + 1);
        return { status: 'succeeded', artifact: envelope(id, context.planned.inputHash) };
      },
    });

    expect(counts.get('s-qa')).toBe(1);
    expect(counts.get('s-polish')).toBe(1);
  });

  it('folds loopIteration into the input hash of the looping step only', () => {
    const upstream = new Map([['a-draft', envelope('a-draft', 'hash-draft')]]);

    /**
     * Plan with a loop counter set for one node only.
     *
     * `s-polish` is never given a counter, which is the shape the interpreter produces: it
     * advances the counter of the step that is actually being re-run, and a sibling that is
     * not in the loop keeps iteration 0.
     */
    const hashAt = (nodeId: string, iteration: number): string | undefined =>
      planExecution({
        graph: loopGraph(),
        blackboardContentHash: 'bb',
        artifactsByNode: upstream,
        loopIterationsByNode: new Map([[nodeId, iteration]]),
      })
        .waves.flatMap((wave) => wave.steps)
        .find((planned) => planned.node.id === nodeId)?.inputHash;

    const noCounter = (nodeId: string): string | undefined =>
      planExecution({
        graph: loopGraph(),
        blackboardContentHash: 'bb',
        artifactsByNode: upstream,
      })
        .waves.flatMap((wave) => wave.steps)
        .find((planned) => planned.node.id === nodeId)?.inputHash;

    expect(hashAt('s-qa', 0)).not.toBe(hashAt('s-qa', 1));
    expect(hashAt('s-qa', 1)).not.toBe(hashAt('s-qa', 2));
    // The counter is per node: a step that is not being re-run keeps iteration 0's hash.
    expect(noCounter('s-polish')).toBe(noCounter('s-polish'));
    expect(hashAt('s-polish', 0)).toBe(noCounter('s-polish'));
  });

  it('misses the cache when the loop iteration advances', async () => {
    const { interpreter, repository } = harness();
    const g = loopGraph();

    const first = await interpreter.run({
      runId: 'run-loop-cache-1',
      graph: g,
      blackboard: blackboard(),
      workspaceId: 'ws-tests',
      executeNode: succeed(),
    });
    seedCache(repository, first);

    const second = await interpreter.run({
      runId: 'run-loop-cache-2',
      graph: g,
      blackboard: blackboard(),
      workspaceId: 'ws-tests',
      executeNode: succeed(),
      loopIterationsByNode: new Map([
        ['s-qa', 1],
        ['s-polish', 1],
      ]),
    });

    expect(second.cacheHits).toContain('a-draft');
    expect(second.cacheHits).not.toContain('a-verdict');
    expect(second.cacheHits).not.toContain('a-polished');
  });
});

describe('GraphInterpreter checkpoints', () => {
  it('parks on the artifact node and turns a rejection into the next attempt', async () => {
    const { interpreter, eventBus } = harness();
    const approvalNodeIds: string[] = [];
    const calls: Array<{
      stepId: string;
      attempt: number;
      revision: readonly string[];
      inputHash: string;
    }> = [];
    let approvals = 0;

    const result = await interpreter.run({
      runId: 'run-checkpoint-reject',
      graph: linearGraph(true),
      blackboard: blackboard(),
      workspaceId: 'ws-tests',
      executeNode: async (context) => {
        calls.push({
          stepId: context.planned.node.id,
          attempt: context.attempt,
          revision: context.revisionInstructions,
          inputHash: context.planned.inputHash,
        });
        return {
          status: 'succeeded',
          artifact: envelope(context.planned.node.id, context.planned.inputHash),
        };
      },
      requestApproval: async (request) => {
        approvalNodeIds.push(request.nodeId);
        approvals += 1;
        return approvals === 1
          ? {
              decision: 'reject',
              actorId: 'operator',
              idempotencyKey: 'idem-reject',
              revisionInstruction: 'cut it shorter',
            }
          : null;
      },
    });

    const draftCalls = calls.filter((call) => call.stepId === 's-draft');
    expect(draftCalls.map((call) => call.attempt)).toEqual([1, 2]);
    expect(draftCalls[0]?.revision).toEqual([]);
    expect(draftCalls[1]?.revision).toEqual(['cut it shorter']);
    // The instruction is folded into the hash, so the retry cannot be served from cache.
    expect(draftCalls[0]?.inputHash).not.toBe(draftCalls[1]?.inputHash);

    expect(result.attemptsByNode.get('a-draft')).toBe(2);
    // The checkpoint is the artifact, not the step that filled it.
    expect(approvalNodeIds).toEqual(['a-draft', 'a-draft']);
    expect(
      eventBus.events
        .filter((event) => event.kind === 'checkpoint_waiting')
        .map((event) => event.nodeId),
    ).toEqual(['a-draft', 'a-draft']);
    // The retry succeeded, so the run is not failed by the earlier rejection: a rejection is a
    // request to redo, and only the final outcome decides the run (review 复审 #4).
    expect(result.errors).toEqual([]);
    expect(result.status).toBe('succeeded');
    // The re-run replaced the rejected bytes; downstream read attempt 2's artifact.
    expect(result.artifactsByNode.get('a-draft')?.attempt).toBe(2);
  });

  it('drops the artifact of an aborted step so downstream cannot consume it', async () => {
    const { interpreter } = harness();

    const result = await interpreter.run({
      runId: 'run-abort-drop',
      graph: linearGraph(false),
      blackboard: blackboard(),
      workspaceId: 'ws-tests',
      executeNode: async (context) =>
        context.planned.node.id === 's-draft'
          ? { status: 'aborted', error: 'operator stopped the step' }
          : {
              status: 'succeeded',
              artifact: envelope(context.planned.node.id, context.planned.inputHash),
            },
    });

    expect(result.errors.map((entry) => entry.nodeId)).toEqual(['s-draft']);
    expect(result.status).toBe('failed');
    // No half-finished artifact is left behind for a fan-in to read (review 复审 #4).
    expect(result.artifactsByNode.has('a-draft')).toBe(false);
  });

  it('blocks downstream steps after a failure and emits node_skipped(upstream_failed)', async () => {
    const { interpreter, eventBus } = harness();
    const ran: string[] = [];

    const result = await interpreter.run({
      runId: 'run-failure-blocks-downstream',
      graph: linearGraph(false),
      blackboard: blackboard(),
      workspaceId: 'ws-tests',
      executeNode: async (context) => {
        const id = context.planned.node.id;
        ran.push(id);
        if (id === 's-draft') {
          return { status: 'failed', error: 'manifest rejected' };
        }
        return {
          status: 'succeeded',
          artifact: envelope(id, context.planned.inputHash),
        };
      },
    });

    expect(ran).toEqual(['s-draft']);
    expect(result.status).toBe('failed');
    expect(result.artifactsByNode.has('a-draft')).toBe(false);
    expect(result.artifactsByNode.has('a-final')).toBe(false);
    expect(result.errors.map((entry) => entry.nodeId)).toEqual(['s-draft']);
    const skipped = eventBus.events.filter((event) => event.kind === 'node_skipped');
    expect(skipped.map((event) => ({ nodeId: event.nodeId, reason: event.payload['reason'] }))).toEqual([
      { nodeId: 's-final', reason: 'upstream_failed' },
    ]);
    expect(eventBus.events.some((event) => event.nodeId === 's-final' && event.kind === 'node_started')).toBe(false);
  });

  it('does not wait when the artifact does not require approval', async () => {
    const { interpreter, eventBus } = harness();
    let approvals = 0;

    const result = await interpreter.run({
      runId: 'run-no-checkpoint',
      graph: linearGraph(false),
      blackboard: blackboard(),
      workspaceId: 'ws-tests',
      executeNode: succeed(),
      requestApproval: async () => {
        approvals += 1;
        return null;
      },
    });

    expect(approvals).toBe(0);
    expect(eventBus.events.some((event) => event.kind === 'checkpoint_waiting')).toBe(false);
    expect(result.status).toBe('succeeded');
  });

  it('proceeds without hanging when no approval handler is attached', async () => {
    const { interpreter } = harness();

    const result = await interpreter.run({
      runId: 'run-checkpoint-unattended',
      graph: linearGraph(true),
      blackboard: blackboard(),
      workspaceId: 'ws-tests',
      executeNode: succeed(),
    });

    expect(result.status).toBe('succeeded');
    expect(result.executed).toEqual(['s-draft', 's-final']);
  });

  it('consumes the manual version a save-and-release approval carries, not the AI draft', async () => {
    const { interpreter } = harness();
    const draftSeenByFinal: string[] = [];

    const result = await interpreter.run({
      runId: 'run-checkpoint-manual',
      graph: linearGraph(true),
      blackboard: blackboard(),
      workspaceId: 'ws-tests',
      executeNode: async (context) => {
        // The downstream step reads the draft through its input slot; recording it here is
        // what proves the edited row — not the AI draft the interpreter parked on — flows on.
        if (context.planned.node.id === 's-final') {
          for (const artifact of context.planned.upstreamBySlot.get('draft') ?? []) {
            draftSeenByFinal.push(artifact.artifactId);
          }
        }
        return {
          status: 'succeeded',
          artifact: envelope(context.planned.node.id, context.planned.inputHash),
        };
      },
      requestApproval: async () => ({
        decision: 'approve',
        actorId: 'operator',
        idempotencyKey: 'idem-manual',
        artifact: {
          artifactId: 'manual-draft',
          runId: 'run-tests',
          nodeId: 'a-draft',
          attempt: 1,
          inputHash: 'manual:ai:1',
          type: 'markdown',
          summary: 'edited by hand',
          storageUri: 'artifacts/a-draft.manual.md',
          sizeBytes: 200,
          origin: 'manual',
        },
      }),
    });

    expect(draftSeenByFinal).toEqual(['manual-draft']);
    // The map the run returns (and a resume reseeds from) must hold the manual row too.
    expect(result.artifactsByNode.get('a-draft')?.artifactId).toBe('manual-draft');
    expect(result.status).toBe('succeeded');
  });

  /**
   * The replay an approval actually triggers.
   *
   * Answering a checkpoint re-executes the whole run body. On that pass the checkpointed
   * step's input is unchanged, so its cache key hits — and the hit used to overwrite the
   * seeded manual row and return before the checkpoint block, which is the only code that
   * applies the operator's edit. The result was a run whose card showed the manual version
   * while its downstream step consumed the AI one, i.e. exactly the "card and downstream
   * disagree" failure the plan forbids.
   */
  it('keeps a seeded manual row when the checkpointed step is a cache hit on replay', async () => {
    const { interpreter, repository } = harness();
    const draftSeenByFinal: string[] = [];

    // The AI draft the step produced on the first pass, already cached under this run's
    // input hash — that is what makes the replay a cache hit.
    const first = await interpreter.run({
      runId: 'run-replay-manual-1',
      graph: linearGraph(true),
      blackboard: blackboard(),
      workspaceId: 'ws-tests',
      executeNode: succeed(),
      requestApproval: async () => ({
        decision: 'approve',
        actorId: 'operator',
        idempotencyKey: 'idem-first',
      }),
    });
    seedCache(repository, first);

    const manualDraft: ArtifactEnvelope = {
      ...envelope('a-draft', 'manual:ai:1'),
      artifactId: 'manual-draft',
      origin: 'manual',
      summary: 'edited by hand',
    };

    const result = await interpreter.run({
      runId: 'run-replay-manual',
      graph: linearGraph(true),
      blackboard: blackboard(),
      workspaceId: 'ws-tests',
      // What the resume seeds: the manual row the approval is about to carry.
      seedArtifacts: new Map([['a-draft', manualDraft]]),
      executeNode: async (context) => {
        if (context.planned.node.id === 's-final') {
          for (const artifact of context.planned.upstreamBySlot.get('draft') ?? []) {
            draftSeenByFinal.push(artifact.artifactId);
          }
        }
        return {
          status: 'succeeded',
          artifact: envelope(context.planned.node.id, context.planned.inputHash),
        };
      },
      requestApproval: async () => ({
        decision: 'approve',
        actorId: 'operator',
        idempotencyKey: 'idem-replay-manual',
      }),
    });

    expect(draftSeenByFinal).toEqual(['manual-draft']);
    expect(result.artifactsByNode.get('a-draft')?.artifactId).toBe('manual-draft');
    expect(result.status).toBe('succeeded');
  });
});

/**
 * P0-2b: a durable replay must not stack lifecycle events.
 *
 * Inngest re-runs the function body on every 15s `waitForEvent` slice. `interpreter.run`
 * is called fresh each time, so its `attempted` set starts empty and it would re-publish
 * each step's `node_queued`/`node_started` under a new seq — the "多组排队→开始" the issue
 * tracks. Handing it the keys of what the log already holds lets it suppress those pairs.
 */
describe('GraphInterpreter lifecycle idempotency', () => {
  it('does not republish node_queued or node_started a prior pass already emitted', async () => {
    const { interpreter, eventBus } = harness();

    const first = await interpreter.run({
      runId: 'run-idem',
      graph: linearGraph(),
      blackboard: blackboard(),
      workspaceId: 'ws-tests',
      executeNode: succeed(),
    });
    // What run-function.ts builds from `replayAfterSeq`: once-only keys per node:attempt:kind.
    const alreadyEmitted = new Set<string>();
    for (const event of eventBus.events) {
      const key = onceOnlyEventKey(event.nodeId, event.attempt, event.kind);
      if (key !== undefined) alreadyEmitted.add(key);
    }
    expect(alreadyEmitted.has('s-draft:1:node_queued')).toBe(true);
    expect(alreadyEmitted.has('s-draft:1:node_started')).toBe(true);

    // Simulate the replay: same run, same attempt, a cache that no longer hits (a fresh
    // interpreter process would find the recorded artifacts, but the emit path is what is
    // under test, so force the executor to run and re-emit its terminal event).
    eventBus.events.length = 0;
    let executions = 0;
    await interpreter.run({
      runId: 'run-idem',
      graph: linearGraph(),
      blackboard: blackboard(),
      workspaceId: 'ws-tests',
      startSeq: 999,
      alreadyEmitted,
      executeNode: async (context) => {
        executions += 1;
        return {
          status: 'succeeded',
          artifact: envelope(context.planned.node.id, context.planned.inputHash),
        };
      },
    });

    // The replay still did the work ...
    expect(executions).toBeGreaterThan(0);
    expect(first.executed.sort()).toEqual(['s-draft', 's-final']);
    // ... but re-emitted no queued/started pair.
    expect(eventBus.events.filter((event) => event.kind === 'node_queued')).toHaveLength(0);
    expect(eventBus.events.filter((event) => event.kind === 'node_started')).toHaveLength(0);
    // Issue #191 [P0] S10: `artifact_ready` is now once-only per (node, attempt) too — a replay
    // must not republish the terminal event the durable log already holds, so its identity stays
    // stable and a missing one can be re-sent idempotently. The terminal state is not lost: it is
    // still in the durable event log and in the first pass's result below.
    expect(eventBus.events.filter((event) => event.kind === 'artifact_ready')).toHaveLength(0);
    expect(first.artifactsByNode.size).toBeGreaterThan(0);
  });

  it('skips a duplicate emit without consuming a seq, so the log stays contiguous', async () => {
    const { interpreter, eventBus } = harness();
    const startSeq = 500;

    await interpreter.run({
      runId: 'run-idem-seq',
      graph: linearGraph(),
      blackboard: blackboard(),
      workspaceId: 'ws-tests',
      startSeq,
      // s-draft's pair is already published; s-final's is not.
      alreadyEmitted: new Set(['s-draft:1:node_queued', 's-draft:1:node_started']),
      executeNode: succeed(),
    });

    // No hole where the suppressed events would have been: every published event takes the
    // next integer. A gap would make an SSE client resume from a seq it never receives.
    const seqs = eventBus.events.map((event) => event.seq);
    expect(seqs).toEqual(seqs.map((_seq, index) => startSeq + 1 + index));
    // s-draft's queued/started were dropped; s-final's own pair survives.
    expect(eventBus.events.some((event) => event.nodeId === 's-draft' && event.kind === 'node_started')).toBe(false);
    expect(eventBus.events.some((event) => event.nodeId === 's-final' && event.kind === 'node_started')).toBe(true);
  });
});

/**
 * A human relay substitutes an artifact for a step that failed, so the step must not run.
 *
 * The relay row is seeded into `artifactsByNode` before the walk. `runOne` sees it and skips
 * the producer step, emitting `artifact_ready` for the substitute (so the card shows bytes)
 * and `node_skipped` reason `relayed` for the step (so it reads as a deliberate skip, not a
 * failure). Downstream waves then read the relay artifact. Nothing here re-executes the
 * failed step, which is the whole point: running it would overwrite the substitute.
 */
describe('GraphInterpreter human relay', () => {
  it('skips the failed producer, feeds the relay artifact downstream, and succeeds', async () => {
    const { interpreter, eventBus } = harness();
    const draftSeenByFinal: string[] = [];
    const executed: string[] = [];

    const relay: ArtifactEnvelope = {
      ...envelope('a-draft', 'relay:run-relay:a-draft:1'),
      artifactId: 'relay-draft',
      nodeId: 'a-draft',
      runId: 'run-relay',
      origin: 'human_relay',
      summary: 'operator supplied',
    };

    const result = await interpreter.run({
      runId: 'run-relay',
      graph: linearGraph(false),
      blackboard: blackboard(),
      workspaceId: 'ws-tests',
      // The relay continuation is seeded at the failed producer step and reaches downstream.
      startNodeIds: ['s-draft'],
      scope: 'downstream',
      // What `loadExistingArtifacts` seeds: the ancestor entry input and the relay row at the
      // target artifact node.
      seedArtifacts: new Map([
        ['a-topic', envelope('a-topic', 'entry-topic')],
        ['a-draft', relay],
      ]),
      executeNode: async (context) => {
        const id = context.planned.node.id;
        executed.push(id);
        if (id === 's-final') {
          for (const artifact of context.planned.upstreamBySlot.get('draft') ?? []) {
            draftSeenByFinal.push(artifact.artifactId);
          }
        }
        return {
          status: 'succeeded',
          artifact: envelope(id, context.planned.inputHash),
        };
      },
    });

    // The failed producer never runs; only the downstream step does.
    expect(executed).toEqual(['s-final']);
    expect(result.executed).toEqual(['s-final']);
    // Downstream consumed the relay bytes, not a re-produced AI row.
    expect(draftSeenByFinal).toEqual(['relay-draft']);
    expect(result.artifactsByNode.get('a-draft')?.artifactId).toBe('relay-draft');
    // A relay is a skip, not a failure: the run finishes cleanly.
    expect(result.status).toBe('succeeded');
    expect(result.errors).toEqual([]);

    // The canvas learns both halves: the substitute artifact, and the step being skipped.
    const kinds = eventBus.events.map((event) => `${event.nodeId}:${event.kind}`);
    expect(kinds).toContain('a-draft:artifact_ready');
    expect(kinds).toContain('s-draft:node_skipped');
    const skip = eventBus.events.find(
      (event) => event.nodeId === 's-draft' && event.kind === 'node_skipped',
    );
    expect(skip?.payload['reason']).toBe('relayed');
  });

  it('does not treat a manual row as a relay (a manual edit must still run its step)', async () => {
    const { interpreter } = harness();
    const executed: string[] = [];
    const manual: ArtifactEnvelope = {
      ...envelope('a-draft', 'manual:ai:1'),
      artifactId: 'manual-draft',
      origin: 'manual',
    };

    await interpreter.run({
      runId: 'run-manual-not-relay',
      graph: linearGraph(false),
      blackboard: blackboard(),
      workspaceId: 'ws-tests',
      startNodeIds: ['s-draft'],
      scope: 'downstream',
      seedArtifacts: new Map([
        ['a-topic', envelope('a-topic', 'entry-topic')],
        ['a-draft', manual],
      ]),
      executeNode: async (context) => {
        executed.push(context.planned.node.id);
        return {
          status: 'succeeded',
          artifact: envelope(context.planned.node.id, context.planned.inputHash),
        };
      },
    });

    // A manual row is a prior output, not a "skip this step" signal: the seeded step runs.
    expect(executed).toContain('s-draft');
  });

  it('re-executes a step whose relay came from the base run, instead of hijacking it', async () => {
    // The P0-1 hijack: a downstream re-run of an *upstream* step also seeds the base run's
    // relay row for the untouched downstream step. Without the `runId` guard the interpreter
    // skipped that step on the stale relay and the new upstream output never reached it.
    const { interpreter, eventBus } = harness();
    const executed: string[] = [];
    const consumed: string[] = [];
    const baseRelay: ArtifactEnvelope = {
      ...envelope('a-draft', 'relay:run-base:a-draft:1'),
      artifactId: 'relay-draft',
      nodeId: 'a-draft',
      runId: 'run-base',
      origin: 'human_relay',
    };

    const result = await interpreter.run({
      runId: 'run-next',
      graph: linearGraph(false),
      blackboard: blackboard(),
      workspaceId: 'ws-tests',
      startNodeIds: ['s-draft'],
      scope: 'downstream',
      seedArtifacts: new Map([
        ['a-topic', envelope('a-topic', 'entry-topic')],
        ['a-draft', baseRelay],
      ]),
      executeNode: async (context) => {
        const id = context.planned.node.id;
        executed.push(id);
        if (id === 's-final') {
          for (const artifact of context.planned.upstreamBySlot.get('draft') ?? []) {
            consumed.push(artifact.artifactId);
          }
        }
        return {
          status: 'succeeded',
          artifact: { ...envelope(id, context.planned.inputHash), runId: 'run-next' },
        };
      },
    });

    // Both steps re-ran: the relay from `run-base` did not suppress `s-draft`.
    expect(executed).toEqual(['s-draft', 's-final']);
    expect(result.artifactsByNode.get('a-draft')?.artifactId).not.toBe('relay-draft');
    // The downstream consumed the fresh AI row, never the stale relay bytes.
    expect(consumed).not.toContain('relay-draft');
    const kinds = eventBus.events.map((event) => `${event.nodeId}:${event.kind}`);
    expect(kinds).not.toContain('s-draft:node_skipped');
  });

  it('skips a multi-output step when its *second* product is the relayed one', async () => {
    // P0-3: the interpreter used to look only at a step's first `step_to_artifact` edge, so a
    // relay on the second product (`a-y`) was invisible and the failed step re-ran anyway.
    const { interpreter, eventBus } = harness();
    const executed: string[] = [];
    const consumed: string[] = [];
    const graph = graphOf(
      [
        artifactNode('a-topic'),
        stepNode('s-multi', { inputs: [port('topic')], outputs: [port('x'), port('y')] }),
        artifactNode('a-x'),
        artifactNode('a-y'),
        stepNode('s-final', { inputs: [port('y')], outputs: [port('final')] }),
        artifactNode('a-final'),
      ],
      [
        into('e-topic', 'a-topic', 's-multi', 'topic'),
        produced('e-x', 's-multi', 'a-x', 'x'),
        produced('e-y', 's-multi', 'a-y', 'y'),
        into('e-y-final', 'a-y', 's-final', 'y'),
        produced('e-final', 's-final', 'a-final', 'final'),
      ],
      'graph-multi-relay',
    );
    const relay: ArtifactEnvelope = {
      ...envelope('a-y', 'relay:run-multi:a-y:1'),
      artifactId: 'relay-y',
      nodeId: 'a-y',
      runId: 'run-multi',
      origin: 'human_relay',
    };

    const result = await interpreter.run({
      runId: 'run-multi',
      graph,
      blackboard: blackboard(),
      workspaceId: 'ws-tests',
      startNodeIds: ['s-multi'],
      scope: 'downstream',
      seedArtifacts: new Map([
        ['a-topic', envelope('a-topic', 'entry-topic')],
        ['a-y', relay],
      ]),
      executeNode: async (context) => {
        const id = context.planned.node.id;
        executed.push(id);
        if (id === 's-final') {
          for (const artifact of context.planned.upstreamBySlot.get('y') ?? []) {
            consumed.push(artifact.artifactId);
          }
        }
        return {
          status: 'succeeded',
          artifact: { ...envelope(id, context.planned.inputHash), runId: 'run-multi' },
        };
      },
    });

    // The multi-output step was skipped on its second product; only the downstream ran.
    expect(executed).toEqual(['s-final']);
    expect(consumed).toEqual(['relay-y']);
    const kinds = eventBus.events.map((event) => `${event.nodeId}:${event.kind}`);
    expect(kinds).toContain('a-y:artifact_ready');
    expect(kinds).toContain('s-multi:node_skipped');
    expect(result.status).toBe('succeeded');
  });
});

/**
 * Issue #68 F1c rework (R1 P0-3 / P0-4): missing-upstream preflight must not kill a step a
 * human relay already substituted, and a forced run's durable replay must hit its own row
 * instead of re-executing the step and emitting a second/dangling artifact id.
 */
describe('relay preflight and forced-run durable replay (F1c)', () => {
  function relayGraph(): GraphIR {
    return graphOf(
      [
        artifactNode('a-1'),
        stepNode('s-2', { inputs: [port('in')], outputs: [port('out')] }),
        artifactNode('a-2'),
        stepNode('s-3', { inputs: [port('in')], outputs: [port('out')] }),
        artifactNode('a-3'),
      ],
      [
        into('e1', 'a-1', 's-2', 'in'),
        produced('e2', 's-2', 'a-2', 'out'),
        into('e3', 'a-2', 's-3', 'in'),
        produced('e4', 's-3', 'a-3', 'out'),
      ],
      'graph-relay-missing-upstream',
    );
  }

  it('lets a same-run human_relay substitute a step whose upstream is missing, and runs downstream', async () => {
    const { interpreter, eventBus } = harness();
    const graph = relayGraph();

    // First pass: no upstream, no relay — the seed fails as designed.
    const failed = await interpreter.run({
      runId: 'run-relay-missing',
      graph,
      blackboard: blackboard(),
      workspaceId: 'ws-tests',
      startNodeIds: ['s-2'],
      scope: 'downstream',
      executeNode: succeed(),
    });
    expect(failed.status).toBe('failed');

    // Relay injects an output for s-2 in the replacement run; the preflight must defer to
    // the relay guard instead of failing s-2 before `runOne` can see it.
    eventBus.events.length = 0;
    const relay: ArtifactEnvelope = {
      ...envelope('a-2', 'relay:run-relay:1'),
      artifactId: 'art-relay',
      runId: 'run-relay',
      nodeId: 'a-2',
      origin: 'human_relay',
    };
    const executed: string[] = [];
    const result = await interpreter.run({
      runId: 'run-relay',
      graph,
      blackboard: blackboard(),
      workspaceId: 'ws-tests',
      startNodeIds: ['s-2'],
      scope: 'downstream',
      seedArtifacts: new Map([['a-2', relay]]),
      executeNode: async (context) => {
        executed.push(context.planned.node.id);
        return {
          status: 'succeeded',
          artifact: { ...envelope(context.planned.node.id, context.planned.inputHash), runId: 'run-relay' },
        };
      },
    });

    expect(result.status).toBe('succeeded');
    expect(executed).toEqual(['s-3']);
    const kinds = eventBus.events.map((event) => `${event.nodeId}:${event.kind}`);
    expect(kinds).toContain('s-2:node_skipped');
    expect(kinds).not.toContain('s-2:node_failed');
  });

  it('hits the same run row on durable replay instead of executing twice or emitting dangling artifact ids', async () => {
    const { interpreter, repository, eventBus } = harness();
    const graph = linearGraph();
    const executed: string[] = [];
    let executions = 0;
    const runOnce = () =>
      interpreter.run({
        runId: 'run-forced-replay',
        graph,
        blackboard: blackboard(),
        workspaceId: 'ws-tests',
        startNodeIds: ['s-draft'],
        scope: 'downstream',
        forceExecuteNodeIds: new Set(['s-draft']),
        seedArtifacts: new Map([['a-topic', envelope('a-topic', 'topic-hash')]]),
        executeNode: async (context) => {
          executed.push(context.planned.node.id);
          if (context.planned.node.id === 's-draft') {
            executions += 1;
            const artifact: ArtifactEnvelope = {
              ...envelope('a-draft', context.planned.inputHash),
              artifactId: `art-exec-${String(executions)}`,
              runId: 'run-forced-replay',
            };
            return { status: 'succeeded', artifact };
          }
          return {
            status: 'succeeded',
            artifact: {
              ...envelope(context.outputArtifact.id, context.planned.inputHash),
              runId: 'run-forced-replay',
            },
          };
        },
      });

    const first = await runOnce();
    // Persist this run's own rows, like the durable executor's record step does.
    for (const artifact of first.artifactsByNode.values()) {
      if (artifact.runId === 'run-forced-replay') {
        repository.cache.set(artifact.inputHash, artifact);
      }
    }
    const second = await runOnce();

    expect(executions).toBe(1);
    expect(executed.filter((id) => id === 's-draft')).toHaveLength(1);
    const ready = eventBus.events.filter(
      (event) => event.nodeId === 'a-draft' && event.kind === 'artifact_ready',
    );
    expect(new Set(ready.map((event) => event.payload['artifactId']))).toEqual(new Set(['art-exec-1']));
    expect(ready.every((event) => event.payload['fromCache'] !== true)).toBe(true);
    expect(second.cacheHits).not.toContain('a-draft');
  });

  it('does not report fromCache for a non-forced same-run durable replay hit', async () => {
    const { interpreter, repository, eventBus } = harness();
    const graph = linearGraph();
    let executions = 0;
    const runOnce = () =>
      interpreter.run({
        runId: 'run-plain-replay',
        graph,
        blackboard: blackboard(),
        workspaceId: 'ws-tests',
        seedArtifacts: new Map([['a-topic', envelope('a-topic', 'topic-hash')]]),
        executeNode: async (context) => {
          if (context.planned.node.id === 's-draft') {
            executions += 1;
            return {
              status: 'succeeded',
              artifact: {
                ...envelope('a-draft', context.planned.inputHash),
                artifactId: 'art-draft-1',
                runId: 'run-plain-replay',
              },
            };
          }
          return {
            status: 'succeeded',
            artifact: {
              ...envelope(context.outputArtifact.id, context.planned.inputHash),
              runId: 'run-plain-replay',
            },
          };
        },
      });

    const first = await runOnce();
    for (const artifact of first.artifactsByNode.values()) {
      if (artifact.runId === 'run-plain-replay') repository.cache.set(artifact.inputHash, artifact);
    }
    await runOnce();

    expect(executions).toBe(1);
    const draftReady = eventBus.events.filter(
      (event) => event.nodeId === 'a-draft' && event.kind === 'artifact_ready',
    );
    expect(draftReady.every((event) => event.payload['fromCache'] !== true)).toBe(true);
  });
});

/**
 * Issue #191 [P0] F07-B: the wave `runOne` cache-hit branch must reject a row whose `nodeId`
 * does not match the artifact being filled (cross-talk), so it re-executes instead of
 * registering the wrong node's bytes.
 */
describe('Issue #191 F07-B: wave cache hit validates node identity', () => {
  it('ignores a cache row produced for a different artifact node', async () => {
    const eventBus = createRecordingEventBus();
    const repository: RepositoryPort = {
      ...createCacheRepository(),
      async findCachedArtifactByInputHash(_workspaceId, inputHash) {
        // Every lookup returns a row for the WRONG node — a cross-talk cache hit.
        return envelope('a-other', inputHash);
      },
    };
    const interpreter = new GraphInterpreter({ sandbox: noopSandbox, eventBus, repository });
    const ran: string[] = [];
    const result = await interpreter.run({
      runId: 'run-f07b',
      graph: linearGraph(),
      blackboard: blackboard(),
      workspaceId: 'ws',
      seedArtifacts: new Map([['a-topic', envelope('a-topic', 'topic-hash')]]),
      executeNode: async (context) => {
        ran.push(context.planned.node.id);
        return {
          status: 'succeeded',
          artifact: envelope(context.planned.node.id, context.planned.inputHash),
        };
      },
      requestApproval: async () => null,
    });

    expect(ran).toContain('s-draft');
    expect(result.artifactsByNode.get('a-draft')?.nodeId).toBe('a-draft');
  });
});
