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
  NodeExecutor,
  PortSpec,
  RecordRunItemParams,
  RepositoryPort,
  RunItemRecord,
  SandboxPort,
  StepNode,
  TrialScope,
} from '../index.js';
import { GraphInterpreter, onceOnlyEventKey } from './interpreter.js';
import { itemArtifactKey, materializeListItems } from './item-dimension.js';
import { planExecution } from './plan.js';

/**
 * Issue #52 stage B: item dimension, pipelining scheduler, per-item cache, partial failure
 * policies, trial scope, frozen lists and lineage validation — exercised through the
 * in-memory repository seam so the interpreter's scheduling and cache rules are real.
 */

const JSON_SINGLE: DataTypeSpec = { media: 'json', cardinality: 'single' };
const JSON_LIST: DataTypeSpec = {
  media: 'json',
  cardinality: 'list',
  elementType: JSON_SINGLE,
};

function port(slot: string, dataType: DataTypeSpec): PortSpec {
  return { slot, label: slot, required: true, dataType };
}

function artifactNode(id: string, dataType: DataTypeSpec, extra: Partial<ArtifactNode> = {}): ArtifactNode {
  return { id, nodeType: 'artifact', label: id, dataType, ...extra };
}

function stepNode(
  id: string,
  params: {
    inputs?: PortSpec[];
    outputs?: PortSpec[];
    policy?: StepNode['partialFailurePolicy'];
  } = {},
): StepNode {
  return {
    id,
    nodeType: 'step',
    label: id,
    kind: 'skill',
    executionTier: 'fast',
    skillRef: { skillId: `skill-${id}`, skillVersion: '1.0.0' },
    inputs: params.inputs ?? [port('item', JSON_SINGLE)],
    outputs: params.outputs ?? [port('out', JSON_LIST)],
    config: {},
    ...(params.policy === undefined ? {} : { partialFailurePolicy: params.policy }),
  };
}

function listArtifact(nodeId: string, elementIds: string[], inputHash = 'src-hash'): ArtifactEnvelope {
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
    inputHash,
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
    runId: 'run-item',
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

/** Element chain: entry list -> A -> mid list -> B -> out list. */
function chainGraph(policy?: StepNode['partialFailurePolicy']): GraphIR {
  const nodes: GraphNode[] = [
    artifactNode('a-src', JSON_LIST),
    stepNode('s-a', { policy }),
    artifactNode('a-mid', JSON_LIST),
    stepNode('s-b'),
    artifactNode('a-out', JSON_LIST, { deliverable: true }),
  ];
  const edges: BipartiteEdge[] = [
    {
      id: 'e-src-a',
      source: 'a-src',
      target: 's-a',
      direction: 'artifact_to_step',
      slot: 'item',
      kind: 'data',
      fanout: 'element',
    },
    {
      id: 'e-a-mid',
      source: 's-a',
      target: 'a-mid',
      direction: 'step_to_artifact',
      slot: 'out',
      kind: 'data',
    },
    {
      id: 'e-mid-b',
      source: 'a-mid',
      target: 's-b',
      direction: 'artifact_to_step',
      slot: 'item',
      kind: 'data',
      fanout: 'element',
    },
    {
      id: 'e-b-out',
      source: 's-b',
      target: 'a-out',
      direction: 'step_to_artifact',
      slot: 'out',
      kind: 'data',
    },
  ];
  return { graphId: 'g-chain', version: 1, nodes, edges, blackboardSchemaVersion: 1 };
}

function singleStepGraph(policy?: StepNode['partialFailurePolicy']): GraphIR {
  const nodes: GraphNode[] = [
    artifactNode('a-src', JSON_LIST),
    stepNode('s-a', { policy }),
    artifactNode('a-mid', JSON_LIST),
  ];
  const edges: BipartiteEdge[] = [
    {
      id: 'e-src-a',
      source: 'a-src',
      target: 's-a',
      direction: 'artifact_to_step',
      slot: 'item',
      kind: 'data',
      fanout: 'element',
    },
    {
      id: 'e-a-mid',
      source: 's-a',
      target: 'a-mid',
      direction: 'step_to_artifact',
      slot: 'out',
      kind: 'data',
    },
  ];
  return { graphId: 'g-single', version: 1, nodes, edges, blackboardSchemaVersion: 1 };
}

function createItemRepo(): RepositoryPort & {
  cache: Map<string, ArtifactEnvelope>;
  items: Map<string, RunItemRecord>;
} {
  const cache = new Map<string, ArtifactEnvelope>();
  const items = new Map<string, RunItemRecord>();
  return {
    cache,
    items,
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
    async recordRunItem(params: RecordRunItemParams) {
      items.set(`${params.nodeId}#${params.itemKey}#${params.attempt}`, {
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
    async listRunItems(runId, nodeId) {
      return [...items.values()].filter(
        (entry) => entry.runId === runId && (nodeId === undefined || entry.nodeId === nodeId),
      );
    },
  };
}

function createEventBus(): EventBusPort & { events: CanvasStreamEvent[] } {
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

const noopSandbox: SandboxPort = {
  async dispatchSkillJob() {
    return { jobId: 'unused' };
  },
  async steerRunningJob() {},
  async abortJob() {},
  async killJob() {},
};

function harness() {
  const repository = createItemRepo();
  const eventBus = createEventBus();
  const interpreter = new GraphInterpreter({
    sandbox: noopSandbox,
    eventBus,
    repository,
    recordArtifact: async (artifact) => {
      repository.cache.set(artifact.inputHash, artifact);
    },
  });
  return { interpreter, repository, eventBus };
}

function seedCache(
  repository: { cache: Map<string, ArtifactEnvelope> },
  result: {
    artifactsByNode: Map<string, ArtifactEnvelope>;
    itemArtifacts?: Map<string, ArtifactEnvelope>;
  },
): void {
  for (const artifact of result.itemArtifacts?.values() ?? []) {
    repository.cache.set(artifact.inputHash, artifact);
  }
  for (const artifact of result.artifactsByNode.values()) {
    repository.cache.set(artifact.inputHash, artifact);
  }
}

const succeedItems =
  (counter?: { calls: string[] }): NodeExecutor =>
  async (context) => {
    const itemKey = context.itemKey ?? '';
    counter?.calls.push(`${context.planned.node.id}#${itemKey}`);
    return {
      status: 'succeeded',
      artifact: itemEnvelope(context.outputArtifact.id, itemKey, context.planned.inputHash),
    };
  };

describe('plan item expansion', () => {
  it('expands an element edge into N planned items with independent itemKey/lineage/hash', () => {
    const graph = singleStepGraph();
    const source = listArtifact('a-src', ['e1', 'e2', 'e3']);
    const plan = planExecution({
      graph,
      blackboardContentHash: 'bb',
      artifactsByNode: new Map([['a-src', source]]),
    });
    const steps = plan.waves.flatMap((wave) => wave.steps);
    expect(steps.map((step) => step.itemKey)).toEqual(['e1', 'e2', 'e3']);
    expect(steps.map((step) => step.virtualNodeId)).toEqual([
      's-a#e1',
      's-a#e2',
      's-a#e3',
    ]);
    expect(new Set(steps.map((step) => step.inputHash)).size).toBe(3);
    expect(new Set(steps.map((step) => step.lineageId)).size).toBe(1);
    expect(steps[0]?.lineageId).toBe('lineage:a-src');
  });

  it('does not collide cache keys for identical item content under different itemKeys', () => {
    const graph = singleStepGraph();
    const source = listArtifact('a-src', ['e1', 'e2']);
    source.items = source.items?.map((item) => ({
      elementId: item.elementId,
      title: 'same',
      inline: { content: 'same' },
    }));
    const plan = planExecution({
      graph,
      blackboardContentHash: 'bb',
      artifactsByNode: new Map([['a-src', source]]),
    });
    const hashes = plan.waves
      .flatMap((wave) => wave.steps)
      .map((step) => step.inputHash);
    expect(new Set(hashes).size).toBe(2);
  });
});

describe('item pipelining scheduler', () => {
  it('lets item #1 enter step B as soon as it finishes A without waiting for item #2', async () => {
    const { interpreter, repository } = harness();
    const graph = chainGraph();
    const source = listArtifact('a-src', ['e1', 'e2']);
    const timeline: string[] = [];

    const result = await interpreter.run({
      runId: 'run-pipeline',
      graph,
      blackboard: blackboard(),
      workspaceId: 'ws',
      seedArtifacts: new Map([['a-src', source]]),
      itemConcurrency: 4,
      executeNode: async (context) => {
        const itemKey = context.itemKey ?? '';
        const nodeId = context.planned.node.id;
        timeline.push(`start:${nodeId}#${itemKey}`);
        if (nodeId === 's-a' && itemKey === 'e2') {
          await new Promise((resolve) => setTimeout(resolve, 30));
        }
        timeline.push(`end:${nodeId}#${itemKey}`);
        return {
          status: 'succeeded',
          artifact: itemEnvelope(context.outputArtifact.id, itemKey, context.planned.inputHash),
        };
      },
    });

    expect(result.status).toBe('succeeded');
    // B#e1 starts before A#e2 finishes: real item-level pipelining, not a layer barrier.
    expect(timeline.indexOf('start:s-b#e1')).toBeLessThan(timeline.indexOf('end:s-a#e2'));
    expect(timeline.indexOf('end:s-a#e1')).toBeLessThan(timeline.indexOf('start:s-b#e1'));
    expect(result.executed).toEqual(
      expect.arrayContaining(['s-a#e1', 's-a#e2', 's-b#e1', 's-b#e2']),
    );
    // Per-item events carry itemKey so streams cannot cross-talk.
    expect(
      result.itemArtifacts?.get(itemArtifactKey('a-mid', 'e1'))?.itemKey,
    ).toBe('e1');
    const itemEvents = repository.items;
    expect(itemEvents.get('s-a#e1#1')?.state).toBe('succeeded');
    expect(itemEvents.get('s-b#e2#1')?.state).toBe('succeeded');
    expect(repository.items.size).toBe(4);
  });

  it('runs 18 cached items as hits and only executes the 2 changed items', async () => {
    const { interpreter, repository } = harness();
    const graph = singleStepGraph();
    const ids = Array.from({ length: 20 }, (_, index) => `e${String(index + 1)}`);
    const source = listArtifact('a-src', ids);

    const first = await interpreter.run({
      runId: 'run-cache-1',
      graph,
      blackboard: blackboard(),
      workspaceId: 'ws',
      seedArtifacts: new Map([['a-src', source]]),
      executeNode: succeedItems(),
    });
    seedCache(repository, first);
    expect(first.executed).toHaveLength(20);

    // Two items' content changed: their per-item hashes change, the other 18 stay hits.
    const changed = listArtifact('a-src', ids);
    changed.items = changed.items?.map((item) =>
      item.elementId === 'e3' || item.elementId === 'e17'
        ? { ...item, title: 'changed', inline: { changed: true } }
        : item,
    );
    const calls: string[] = [];
    const second = await interpreter.run({
      runId: 'run-cache-2',
      graph,
      blackboard: blackboard(),
      workspaceId: 'ws',
      seedArtifacts: new Map([['a-src', changed]]),
      executeNode: succeedItems({ calls }),
    });

    expect(calls.sort()).toEqual(['s-a#e17', 's-a#e3']);
    expect(second.executed.sort()).toEqual(['s-a#e17', 's-a#e3']);
    expect(second.cacheHits.filter((key) => key.startsWith('a-mid#'))).toHaveLength(18);
  });
});

describe('partialFailurePolicy', () => {
  const source = listArtifact('a-src', ['e1', 'e2', 'e3']);

  const failingExecutor = (): NodeExecutor => async (context) => {
    const itemKey = context.itemKey ?? '';
    if (itemKey === 'e2') {
      return { status: 'failed', error: 'boom e2' };
    }
    return {
      status: 'succeeded',
      artifact: itemEnvelope(context.outputArtifact.id, itemKey, context.planned.inputHash),
    };
  };

  it('skip_failed drops the failed item and marks the aggregate partial', async () => {
    const { interpreter } = harness();
    const result = await interpreter.run({
      runId: 'run-skip',
      graph: singleStepGraph('skip_failed'),
      blackboard: blackboard(),
      workspaceId: 'ws',
      seedArtifacts: new Map([['a-src', source]]),
      executeNode: failingExecutor(),
    });
    expect(result.status).toBe('succeeded');
    const aggregate = result.artifactsByNode.get('a-mid');
    expect(aggregate?.items?.map((item) => item.elementId)).toEqual(['e1', 'e3']);
    expect(aggregate?.partial).toBe(true);
    expect(result.runItems?.find((entry) => entry.itemKey === 'e2')?.state).toBe('failed');
  });

  it('keep_null keeps the failed slot with a null result', async () => {
    const { interpreter } = harness();
    const result = await interpreter.run({
      runId: 'run-keep',
      graph: singleStepGraph('keep_null'),
      blackboard: blackboard(),
      workspaceId: 'ws',
      seedArtifacts: new Map([['a-src', source]]),
      executeNode: failingExecutor(),
    });
    expect(result.status).toBe('succeeded');
    const aggregate = result.artifactsByNode.get('a-mid');
    expect(aggregate?.items?.map((item) => item.elementId)).toEqual(['e1', 'e2', 'e3']);
    expect(aggregate?.items?.[1]?.inline).toBeNull();
    expect(aggregate?.partial).toBe(true);
  });

  it('pause_for_retry parks without an aggregate so failed items can be retried', async () => {
    const { interpreter } = harness();
    const result = await interpreter.run({
      runId: 'run-pause',
      graph: singleStepGraph('pause_for_retry'),
      blackboard: blackboard(),
      workspaceId: 'ws',
      seedArtifacts: new Map([['a-src', source]]),
      executeNode: failingExecutor(),
    });
    expect(result.status).toBe('failed');
    expect(result.artifactsByNode.has('a-mid')).toBe(false);
    expect(result.errors.some((entry) => entry.error.includes('partial_failure_pause_for_retry'))).toBe(
      true,
    );
    const states = new Map(result.runItems?.map((entry) => [entry.itemKey, entry.state]));
    expect(states.get('e1')).toBe('succeeded');
    expect(states.get('e2')).toBe('failed');
  });
});

describe('retry only failed items', () => {
  it('seeds successful items from the base run and executes only the failed seed key', async () => {
    const { interpreter } = harness();
    const source = listArtifact('a-src', ['e1', 'e2', 'e3']);
    const first = await interpreter.run({
      runId: 'run-retry-1',
      graph: singleStepGraph('skip_failed'),
      blackboard: blackboard(),
      workspaceId: 'ws',
      seedArtifacts: new Map([['a-src', source]]),
      executeNode: async (context) => {
        const itemKey = context.itemKey ?? '';
        if (itemKey === 'e2') return { status: 'failed', error: 'boom e2' };
        return {
          status: 'succeeded',
          artifact: itemEnvelope(context.outputArtifact.id, itemKey, context.planned.inputHash),
        };
      },
    });
    expect(first.status).toBe('succeeded');

    const seed = new Map<string, ArtifactEnvelope>([['a-src', source]]);
    for (const [key, artifact] of first.itemArtifacts ?? []) seed.set(key, artifact);

    const calls: string[] = [];
    const retry = await interpreter.run({
      runId: 'run-retry-2',
      graph: singleStepGraph('skip_failed'),
      blackboard: blackboard(),
      workspaceId: 'ws',
      seedArtifacts: seed,
      itemSeedKeys: ['e2'],
      executeNode: succeedItems({ calls }),
    });

    expect(calls).toEqual(['s-a#e2']);
    const aggregate = retry.artifactsByNode.get('a-mid');
    expect(aggregate?.items?.map((item) => item.elementId)).toEqual(['e1', 'e2', 'e3']);
    expect(aggregate?.partial).toBeUndefined();
  });
});

describe('trial scope', () => {
  it('truncates at fan-out, marks the aggregate partial, keeps trial out of formal cache, and reuses item hits on full run', async () => {
    const { interpreter, repository } = harness();
    const graph = singleStepGraph();
    const source = listArtifact('a-src', ['e1', 'e2', 'e3', 'e4']);
    const trialScope: TrialScope = { mode: 'firstN', n: 2 };

    const calls: string[] = [];
    const trial = await interpreter.run({
      runId: 'run-trial',
      graph,
      blackboard: blackboard(),
      workspaceId: 'ws',
      seedArtifacts: new Map([['a-src', source]]),
      trialScope,
      executeNode: succeedItems({ calls }),
    });
    expect(calls).toEqual(['s-a#e1', 's-a#e2']);
    const trialAggregate = trial.artifactsByNode.get('a-mid');
    expect(trialAggregate?.partial).toBe(true);
    expect(trialAggregate?.items?.map((item) => item.elementId)).toEqual(['e1', 'e2']);
    // Only the two per-item artifacts are reused; the trial aggregate lives under the
    // independent trial namespace, so a formal full run can never reuse it.
    for (const artifact of trial.itemArtifacts?.values() ?? []) {
      repository.cache.set(artifact.inputHash, artifact);
    }

    // Switching to full: the two trial items hit their item cache; the other two run; the
    // full aggregate does not reuse the trial aggregate.
    const fullCalls: string[] = [];
    const full = await interpreter.run({
      runId: 'run-full',
      graph,
      blackboard: blackboard(),
      workspaceId: 'ws',
      seedArtifacts: new Map([['a-src', source]]),
      executeNode: succeedItems({ calls: fullCalls }),
    });
    expect(fullCalls.sort()).toEqual(['s-a#e3', 's-a#e4']);
    expect(full.cacheHits.filter((key) => key.startsWith('a-mid#'))).toHaveLength(2);
    const fullAggregate = full.artifactsByNode.get('a-mid');
    expect(fullAggregate?.partial).toBeUndefined();
    expect(fullAggregate?.inputHash).not.toBe(trialAggregate?.inputHash);
    expect(fullAggregate?.items?.map((item) => item.elementId)).toEqual([
      'e1',
      'e2',
      'e3',
      'e4',
    ]);
  });

  it('supports deterministic sample and specific selection', async () => {
    const { interpreter } = harness();
    const graph = singleStepGraph();
    const source = listArtifact('a-src', ['e1', 'e2', 'e3', 'e4', 'e5']);
    const calls: string[] = [];
    await interpreter.run({
      runId: 'run-sample',
      graph,
      blackboard: blackboard(),
      workspaceId: 'ws',
      seedArtifacts: new Map([['a-src', source]]),
      trialScope: { mode: 'sample', n: 2 },
      executeNode: succeedItems({ calls }),
    });
    expect(calls).toHaveLength(2);

    const specificCalls: string[] = [];
    await interpreter.run({
      runId: 'run-specific',
      graph,
      blackboard: blackboard(),
      workspaceId: 'ws',
      seedArtifacts: new Map([['a-src', source]]),
      trialScope: { mode: 'specific', itemKeys: ['e4', 'e2'] },
      executeNode: succeedItems({ calls: specificCalls }),
    });
    expect(specificCalls).toEqual(['s-a#e2', 's-a#e4']);
  });
});

describe('single-node sample trial assembly (R1 P1-3)', () => {
  it('executes exactly the selected item for a single-node child run and records a succeeded run_item', async () => {
    const { interpreter } = harness();
    const source = listArtifact('a-src', ['e1', 'e2', 'e3']);
    const calls: string[] = [];
    const result = await interpreter.run({
      runId: 'run-sample-single',
      graph: singleStepGraph(),
      blackboard: blackboard(),
      workspaceId: 'ws',
      seedArtifacts: new Map([['a-src', source]]),
      startNodeIds: ['s-a'],
      scope: 'single',
      trialScope: { mode: 'specific', itemKeys: ['e2'] },
      itemSeedKeys: ['e2'],
      executeNode: succeedItems({ calls }),
    });

    expect(result.status).toBe('succeeded');
    expect(calls).toEqual(['s-a#e2']);
    const items = result.runItems ?? [];
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ nodeId: 's-a', itemKey: 'e2', state: 'succeeded' });
    expect(result.skipped.some((entry) => entry.nodeId === 's-a')).toBe(false);
  });

  it('fails explicitly instead of succeeding empty when the upstream list artifact is unavailable', async () => {
    const { interpreter, eventBus } = harness();
    const calls: string[] = [];
    const result = await interpreter.run({
      runId: 'run-sample-missing-upstream',
      graph: singleStepGraph(),
      blackboard: blackboard(),
      workspaceId: 'ws',
      seedArtifacts: new Map(),
      startNodeIds: ['s-a'],
      scope: 'single',
      trialScope: { mode: 'specific', itemKeys: ['e2'] },
      itemSeedKeys: ['e2'],
      executeNode: succeedItems({ calls }),
    });

    expect(result.status).toBe('failed');
    expect(calls).toEqual([]);
    expect(result.errors[0]?.error).toContain('upstream list a-src is unavailable');
    expect(result.runItems?.find((entry) => entry.itemKey === 'e2')?.state).toBe('failed');
    expect(
      eventBus.events.some(
        (event) => event.nodeId === 's-a' && event.kind === 'node_failed',
      ),
    ).toBe(true);
  });

  it('fails explicitly when the selected itemKey is absent from the upstream list', async () => {
    const { interpreter } = harness();
    const source = listArtifact('a-src', ['e1', 'e2']);
    const calls: string[] = [];
    const result = await interpreter.run({
      runId: 'run-sample-missing-item',
      graph: singleStepGraph(),
      blackboard: blackboard(),
      workspaceId: 'ws',
      seedArtifacts: new Map([['a-src', source]]),
      startNodeIds: ['s-a'],
      scope: 'single',
      trialScope: { mode: 'specific', itemKeys: ['e9'] },
      itemSeedKeys: ['e9'],
      executeNode: succeedItems({ calls }),
    });

    expect(result.status).toBe('failed');
    expect(calls).toEqual([]);
    expect(result.errors[0]?.error).toContain('item e9 is not present in upstream list a-src');
  });
});

describe('frozen intermediate lists', () => {
  it('skips the frozen producer step and reuses the frozen list downstream', async () => {
    const { interpreter } = harness();
    const graph = chainGraph();
    const source = listArtifact('a-src', ['e1', 'e2']);
    const frozen = listArtifact('a-mid', ['e1', 'e2'], 'frozen-hash');
    const calls: string[] = [];

    const result = await interpreter.run({
      runId: 'run-frozen',
      graph,
      blackboard: blackboard(),
      workspaceId: 'ws',
      seedArtifacts: new Map([['a-src', source]]),
      frozenLists: new Map([['a-mid', frozen]]),
      executeNode: succeedItems({ calls }),
    });

    expect(result.status).toBe('succeeded');
    expect(calls.some((call) => call.startsWith('s-a#'))).toBe(false);
    expect(calls.sort()).toEqual(['s-b#e1', 's-b#e2']);
    expect(result.skipped).toEqual(
      expect.arrayContaining([expect.objectContaining({ nodeId: 's-a', reason: 'frozen' })]),
    );
  });
});

describe('same-source lineage validation', () => {
  function lineageGraph(): GraphIR {
    const nodes: GraphNode[] = [
      artifactNode('a-src', JSON_LIST),
      stepNode('s-main', {
        inputs: [port('list', JSON_LIST)],
        outputs: [port('out', JSON_LIST)],
      }),
      artifactNode('a-out', JSON_LIST),
    ];
    const edges: BipartiteEdge[] = [
      {
        id: 'e-src-main',
        source: 'a-src',
        target: 's-main',
        direction: 'artifact_to_step',
        slot: 'list',
        kind: 'data',
        lineageInherit: true,
      },
      {
        id: 'e-main-out',
        source: 's-main',
        target: 'a-out',
        direction: 'step_to_artifact',
        slot: 'out',
        kind: 'data',
      },
    ];
    return { graphId: 'g-lineage', version: 1, nodes, edges, blackboardSchemaVersion: 1 };
  }

  const source = listArtifact('a-src', ['e1', 'e2', 'e3']);

  it('injects sourceElementIds and accepts a reordered one-to-one output', async () => {
    const { interpreter } = harness();
    let injected: string[] | undefined;
    const result = await interpreter.run({
      runId: 'run-lineage-reorder',
      graph: lineageGraph(),
      blackboard: blackboard(),
      workspaceId: 'ws',
      seedArtifacts: new Map([['a-src', source]]),
      executeNode: async (context) => {
        injected = context.planned.sourceElementIds;
        return {
          status: 'succeeded',
          artifact: {
            ...itemEnvelope('a-out', 'all', context.planned.inputHash),
            items: [{ elementId: 'e3' }, { elementId: 'e1' }, { elementId: 'e2' }],
          },
        };
      },
    });
    expect(injected).toEqual(['e1', 'e2', 'e3']);
    expect(result.status).toBe('succeeded');
    expect(result.artifactsByNode.get('a-out')?.items?.map((item) => item.elementId)).toEqual([
      'e3',
      'e1',
      'e2',
    ]);
  });

  it('accepts a declared filtered subset and passes filteredCount/totalCount through', async () => {
    const { interpreter } = harness();
    const result = await interpreter.run({
      runId: 'run-lineage-subset',
      graph: lineageGraph(),
      blackboard: blackboard(),
      workspaceId: 'ws',
      seedArtifacts: new Map([['a-src', source]]),
      executeNode: async (context) => ({
        status: 'succeeded',
        artifact: {
          ...itemEnvelope('a-out', 'all', context.planned.inputHash),
          items: [{ elementId: 'e3' }, { elementId: 'e1' }],
          previewMeta: { lineageMode: 'subset', filteredCount: 2, totalCount: 3 },
        },
      }),
    });
    expect(result.status).toBe('succeeded');
    expect(result.artifactsByNode.get('a-out')?.items?.map((item) => item.elementId)).toEqual([
      'e3',
      'e1',
    ]);
  });

  it('fails closed on a hallucinated elementId', async () => {
    const { interpreter } = harness();
    const result = await interpreter.run({
      runId: 'run-lineage-hallucinated',
      graph: lineageGraph(),
      blackboard: blackboard(),
      workspaceId: 'ws',
      seedArtifacts: new Map([['a-src', source]]),
      executeNode: async (context) => ({
        status: 'succeeded',
        artifact: {
          ...itemEnvelope('a-out', 'all', context.planned.inputHash),
          items: [{ elementId: 'e1' }, { elementId: 'ghost' }, { elementId: 'e2' }],
        },
      }),
    });
    expect(result.status).toBe('failed');
    expect(result.artifactsByNode.has('a-out')).toBe(false);
    expect(result.errors.some((entry) => entry.error.includes('lineage validation failed'))).toBe(
      true,
    );
  });

  it('fails closed when a one-to-one output drops a source item', async () => {
    const { interpreter } = harness();
    const result = await interpreter.run({
      runId: 'run-lineage-missing',
      graph: lineageGraph(),
      blackboard: blackboard(),
      workspaceId: 'ws',
      seedArtifacts: new Map([['a-src', source]]),
      executeNode: async (context) => ({
        status: 'succeeded',
        artifact: {
          ...itemEnvelope('a-out', 'all', context.planned.inputHash),
          items: [{ elementId: 'e1' }, { elementId: 'e2' }],
        },
      }),
    });
    expect(result.status).toBe('failed');
    expect(result.artifactsByNode.has('a-out')).toBe(false);
  });
});

/**
 * Issue #52 stage B, WP-B3: concurrent per-item checkpoints.
 *
 * The item scheduler parks every item on its own checkpoint WITHOUT holding a compute slot,
 * releases exactly the item the operator answered, re-runs only a rejected item, and drops an
 * excluded item from the fan-in. These exercise the in-memory repository seam so the state
 * machine and release gating are the real ones.
 */

function withApprovalOn(graph: GraphIR, artifactId: string): GraphIR {
  return {
    ...graph,
    nodes: graph.nodes.map((node) =>
      node.id === artifactId ? { ...node, requiresApproval: true } : node,
    ),
  };
}

function approveDecision(itemKey: string) {
  return {
    decision: 'approve' as const,
    actorId: 'operator',
    idempotencyKey: `approve:${itemKey}`,
  };
}

async function waitFor(predicate: () => boolean, timeoutMs = 1000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor timed out');
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

describe('item checkpoints (WP-B3)', () => {
  it('keeps the manual adjustment artifact\'s own inputHash (review P2)', async () => {
    const { interpreter } = harness();
    const graph = withApprovalOn(singleStepGraph(), 'a-mid');
    const result = await interpreter.run({
      runId: 'run-adjust-hash',
      graph,
      blackboard: blackboard(),
      workspaceId: 'ws',
      seedArtifacts: new Map([['a-src', listArtifact('a-src', ['e1'])]]),
      executeNode: succeedItems(),
      // "Save edits and release": the manual row carries its own input hash.
      requestApproval: async () => ({
        decision: 'approve',
        actorId: 'operator',
        idempotencyKey: 'approve:e1',
        artifact: itemEnvelope('a-mid', 'e1', 'manual-hash'),
      }),
    });

    // Overwriting it with the planned hash would make the edit indistinguishable from the AI
    // draft it replaced, so a later cache lookup read the wrong identity.
    expect(result.itemArtifacts?.get('a-mid#e1')?.inputHash).toBe('manual-hash');
  });

  it('registers every item pending concurrently even when item concurrency is 1', async () => {
    const { interpreter } = harness();
    const graph = withApprovalOn(singleStepGraph(), 'a-mid');
    const source = listArtifact('a-src', ['e1', 'e2', 'e3']);
    const requested: string[] = [];
    const gates = new Map<string, () => void>();

    const runPromise = interpreter.run({
      runId: 'run-concurrent-pending',
      graph,
      blackboard: blackboard(),
      workspaceId: 'ws',
      seedArtifacts: new Map([['a-src', source]]),
      itemConcurrency: 1,
      executeNode: succeedItems(),
      requestApproval: async (request) => {
        const key = request.itemKey ?? '';
        requested.push(key);
        await new Promise<void>((resolve) => gates.set(key, resolve));
        return approveDecision(key);
      },
    });

    // With a compute slot of 1, a serialized checkpoint would only ever show e1 here.
    await waitFor(() => requested.length === 3);
    expect(new Set(requested)).toEqual(new Set(['e1', 'e2', 'e3']));
    for (const resolve of gates.values()) resolve();
    const result = await runPromise;
    expect(result.status).toBe('succeeded');
    expect(
      result.runItems
        ?.filter((entry) => entry.nodeId === 's-a')
        .every((entry) => entry.state === 'approved'),
    ).toBe(true);
  });

  it('releasing one item runs only that item\'s downstream, not its sibling', async () => {
    const { interpreter } = harness();
    const graph = withApprovalOn(chainGraph(), 'a-mid');
    const source = listArtifact('a-src', ['e1', 'e2']);
    const bStarted: string[] = [];
    let releaseE2: () => void = () => {};
    const e2Gate = new Promise<void>((resolve) => {
      releaseE2 = resolve;
    });

    const runPromise = interpreter.run({
      runId: 'run-single-release',
      graph,
      blackboard: blackboard(),
      workspaceId: 'ws',
      seedArtifacts: new Map([['a-src', source]]),
      itemConcurrency: 4,
      executeNode: async (context) => {
        const itemKey = context.itemKey ?? '';
        if (context.planned.node.id === 's-b') bStarted.push(itemKey);
        return {
          status: 'succeeded',
          artifact: itemEnvelope(context.outputArtifact.id, itemKey, context.planned.inputHash),
        };
      },
      requestApproval: async (request) => {
        if (request.itemKey === 'e2') await e2Gate;
        return approveDecision(request.itemKey ?? '');
      },
    });

    await waitFor(() => bStarted.includes('e1'));
    expect(bStarted).not.toContain('e2');
    releaseE2();
    const result = await runPromise;
    expect(result.status).toBe('succeeded');
    expect(bStarted.sort()).toEqual(['e1', 'e2']);
  });

  it('reject re-runs only the rejected item with the correction folded into its input hash', async () => {
    const { interpreter } = harness();
    const graph = withApprovalOn(singleStepGraph(), 'a-mid');
    const source = listArtifact('a-src', ['e1', 'e2']);
    const calls: Array<{ itemKey: string; attempt: number; hash: string; revision: string[] }> = [];
    const approvalCount = new Map<string, number>();

    const result = await interpreter.run({
      runId: 'run-reject-one',
      graph,
      blackboard: blackboard(),
      workspaceId: 'ws',
      seedArtifacts: new Map([['a-src', source]]),
      itemConcurrency: 4,
      executeNode: async (context) => {
        calls.push({
          itemKey: context.itemKey ?? '',
          attempt: context.attempt,
          hash: context.planned.inputHash,
          revision: [...context.revisionInstructions],
        });
        return {
          status: 'succeeded',
          artifact: itemEnvelope(context.outputArtifact.id, context.itemKey ?? '', context.planned.inputHash),
        };
      },
      requestApproval: async (request) => {
        const key = request.itemKey ?? '';
        const n = (approvalCount.get(key) ?? 0) + 1;
        approvalCount.set(key, n);
        if (key === 'e1' && n === 1) {
          return {
            decision: 'reject',
            actorId: 'operator',
            idempotencyKey: 'reject-e1',
            revisionInstruction: 'make it shorter',
          };
        }
        return approveDecision(key);
      },
    });

    const e1Calls = calls.filter((call) => call.itemKey === 'e1');
    const e2Calls = calls.filter((call) => call.itemKey === 'e2');
    expect(e1Calls.map((call) => call.attempt)).toEqual([1, 2]);
    expect(e2Calls.map((call) => call.attempt)).toEqual([1]);
    expect(e1Calls[1]?.revision).toEqual(['make it shorter']);
    expect(e1Calls[0]?.hash).not.toBe(e1Calls[1]?.hash);
    expect(result.status).toBe('succeeded');
  });

  it('excludes an item from the fan-in aggregate and downstream', async () => {
    const { interpreter } = harness();
    const graph = withApprovalOn(chainGraph(), 'a-mid');
    const source = listArtifact('a-src', ['e1', 'e2', 'e3']);
    const bStarted: string[] = [];

    const result = await interpreter.run({
      runId: 'run-exclude',
      graph,
      blackboard: blackboard(),
      workspaceId: 'ws',
      seedArtifacts: new Map([['a-src', source]]),
      itemConcurrency: 4,
      executeNode: async (context) => {
        if (context.planned.node.id === 's-b') bStarted.push(context.itemKey ?? '');
        return {
          status: 'succeeded',
          artifact: itemEnvelope(context.outputArtifact.id, context.itemKey ?? '', context.planned.inputHash),
        };
      },
      requestApproval: async (request) => {
        if (request.itemKey === 'e2') {
          return { decision: 'exclude', actorId: 'operator', idempotencyKey: 'exclude-e2' };
        }
        return approveDecision(request.itemKey ?? '');
      },
    });

    expect(result.status).toBe('succeeded');
    const aggregate = result.artifactsByNode.get('a-mid');
    expect(aggregate?.items?.map((item) => item.elementId)).toEqual(['e1', 'e3']);
    expect(bStarted.sort()).toEqual(['e1', 'e3']);
  });

  it('auto-release lets every item through without a checkpoint', async () => {
    const { interpreter } = harness();
    const graph = withApprovalOn(singleStepGraph(), 'a-mid');
    const source = listArtifact('a-src', ['e1', 'e2']);
    let approvals = 0;

    const result = await interpreter.run({
      runId: 'run-auto-release',
      graph,
      blackboard: blackboard(),
      workspaceId: 'ws',
      seedArtifacts: new Map([['a-src', source]]),
      itemConcurrency: 4,
      autoReleaseNodes: new Set(['s-a']),
      executeNode: succeedItems(),
      requestApproval: async () => {
        approvals += 1;
        return null;
      },
    });

    expect(approvals).toBe(0);
    expect(result.status).toBe('succeeded');
    expect(
      result.runItems
        ?.filter((entry) => entry.nodeId === 's-a')
        .every((entry) => entry.state === 'succeeded'),
    ).toBe(true);
  });
});

/**
 * Issue #52 stage B review P0-1: a rejection must survive a durable replay.
 *
 * The route used to write `rejected` into `run_items` before the durable scheduler saw the
 * decision, so a replay's guard treated the item as terminal and never ran the retry; and the
 * replay had no memory of which attempt it was on or of the operator's correction, so it
 * recomputed the pre-correction hash and released attempt 1's cached bytes as "attempt 2".
 */
describe('per-item rejection across a durable replay', () => {
  function seedRejectedItem(
    repository: ReturnType<typeof createItemRepo>,
    params: { itemKey: string; attempt: number },
  ): void {
    repository.items.set(`s-a#${params.itemKey}#${params.attempt}`, {
      runId: 'run-replay',
      nodeId: 's-a',
      itemKey: params.itemKey,
      lineageId: null,
      attempt: params.attempt,
      state: 'rejected',
      variantHash: null,
      inputHash: 'attempt-1-hash',
      error: 'rejected by operator',
    });
  }

  it('re-runs a rejected item as attempt+1 with the recovered correction', async () => {
    const { interpreter, repository } = harness();
    const graph = singleStepGraph();
    const source = listArtifact('a-src', ['e1', 'e2']);
    seedRejectedItem(repository, { itemKey: 'e1', attempt: 1 });
    // The rejected attempt's artifact is still in the cache under its own hash.
    repository.cache.set('attempt-1-hash', itemEnvelope('a-mid', 'e1', 'attempt-1-hash'));

    const calls: Array<{ itemKey: string; attempt: number; instructions: string[] }> = [];
    const result = await interpreter.run({
      runId: 'run-replay',
      graph,
      blackboard: blackboard(),
      workspaceId: 'ws',
      seedArtifacts: new Map([['a-src', source]]),
      itemRevisionInstructionsByItem: new Map([
        ['s-a#e1', [{ attempt: 1, instruction: 'make it shorter' }]],
      ]),
      itemConcurrency: 2,
      executeNode: async (context) => {
        calls.push({
          itemKey: context.itemKey ?? '',
          attempt: context.attempt,
          instructions: [...context.revisionInstructions],
        });
        return {
          status: 'succeeded',
          artifact: itemEnvelope(
            context.outputArtifact.id,
            context.itemKey ?? '',
            context.planned.inputHash,
          ),
        };
      },
    });

    expect(result.errors).toEqual([]);
    expect(result.status).toBe('succeeded');
    const retried = calls.find((call) => call.itemKey === 'e1');
    // The retry is attempt 2 and carries the recovered correction into the executor.
    expect(retried).toMatchObject({ attempt: 2, instructions: ['make it shorter'] });
    // It did not resume attempt 1's cached artifact.
    const finalItem = result.itemArtifacts?.get('a-mid#e1');
    expect(finalItem?.attempt).toBe(2);
    expect(finalItem?.inputHash).not.toBe('attempt-1-hash');
    // The sibling never re-ran: a rejection is item-scoped.
    expect(calls.filter((call) => call.itemKey === 'e2')).toHaveLength(1);
    expect(
      result.runItems
        ?.filter((entry) => entry.itemKey === 'e1')
        .map((entry) => `${entry.attempt}:${entry.state}`),
    ).toEqual(expect.arrayContaining(['2:succeeded']));
  });

  it('misses the rejected attempt cache even when no correction was given', async () => {
    const { interpreter, repository } = harness();
    const graph = singleStepGraph();
    const source = listArtifact('a-src', ['e1']);
    seedRejectedItem(repository, { itemKey: 'e1', attempt: 1 });
    repository.cache.set('attempt-1-hash', itemEnvelope('a-mid', 'e1', 'attempt-1-hash'));

    const attempts: number[] = [];
    const result = await interpreter.run({
      runId: 'run-replay',
      graph,
      blackboard: blackboard(),
      workspaceId: 'ws',
      seedArtifacts: new Map([['a-src', source]]),
      executeNode: async (context) => {
        attempts.push(context.attempt);
        return {
          status: 'succeeded',
          artifact: itemEnvelope(
            context.outputArtifact.id,
            context.itemKey ?? '',
            context.planned.inputHash,
          ),
        };
      },
    });

    // A rejection with no instruction produces the same inputs, but the attempt is folded into
    // the hash, so attempt 1's cached bytes can never be served as attempt 2.
    expect(attempts).toEqual([2]);
    expect(result.cacheHits).not.toContain('a-mid#e1');
    expect(result.itemArtifacts?.get('a-mid#e1')?.attempt).toBe(2);
  });
});

/**
 * Issue #52 stage B review P1-2: an excluded item leaves the fan-in, so it must leave the
 * aggregate's cache key and byte total too — otherwise the subset aggregate hashes identically
 * to the full one and a cache hit re-publishes the item the operator removed.
 */
describe('excluded items and the aggregate identity', () => {
  async function runWithExclude(
    repository: ReturnType<typeof createItemRepo>,
    excluded: string | null,
    runId: string,
  ) {
    const interpreter = new GraphInterpreter({
      sandbox: noopSandbox,
      eventBus: createEventBus(),
      repository,
      recordArtifact: async (artifact) => {
        repository.cache.set(artifact.inputHash, artifact);
      },
    });
    const graph = withApprovalOn(singleStepGraph(), 'a-mid');
    const source = listArtifact('a-src', ['e1', 'e2']);
    return await interpreter.run({
      runId,
      graph,
      blackboard: blackboard(),
      workspaceId: 'ws',
      seedArtifacts: new Map([['a-src', source]]),
      itemConcurrency: 2,
      executeNode: succeedItems(),
      requestApproval: async (request) => {
        if (excluded !== null && request.itemKey === excluded) {
          return { decision: 'exclude', actorId: 'operator', idempotencyKey: 'exclude' };
        }
        return approveDecision(request.itemKey ?? '');
      },
    });
  }

  it('leaves an excluded item out of the aggregate hash and sizeBytes', async () => {
    const { repository } = harness();
    const full = await runWithExclude(repository, null, 'run-full');
    const subset = await runWithExclude(repository, 'e2', 'run-subset');

    const fullAggregate = full.artifactsByNode.get('a-mid');
    const subsetAggregate = subset.artifactsByNode.get('a-mid');
    expect(fullAggregate).toBeDefined();
    expect(subsetAggregate).toBeDefined();
    // Two items' bytes vs one: the excluded item's parked artifact must not be summed in.
    expect(fullAggregate?.sizeBytes).toBeGreaterThan(subsetAggregate?.sizeBytes ?? 0);
    // And the subset must not be a cache hit of the full-list aggregate.
    expect(subsetAggregate?.inputHash).not.toBe(fullAggregate?.inputHash);
    expect(subset.cacheHits).not.toContain('a-mid');
    expect(subsetAggregate?.items?.map((item) => item.elementId)).toEqual(['e1']);
  });

  it('gives two different exclusion sets two different aggregate hashes', async () => {
    const { repository } = harness();
    const dropE1 = await runWithExclude(repository, 'e1', 'run-drop-e1');
    const dropE2 = await runWithExclude(repository, 'e2', 'run-drop-e2');
    expect(dropE1.artifactsByNode.get('a-mid')?.inputHash).not.toBe(
      dropE2.artifactsByNode.get('a-mid')?.inputHash,
    );
  });
});

/**
 * Issue #52 stage B review P0-5: an aborted approval wait must never be read as "approved".
 *
 * `null` means "no human is attached" and the interpreter releases the item; a run that was
 * aborted while its items were parked used to return `null` too, which approved every parked
 * item and started its downstream with unreviewed bytes.
 */
describe('aborted per-item approvals', () => {
  it('marks the item aborted, keeps it out of the fan-in and blocks its downstream', async () => {
    const { interpreter } = harness();
    // `skip_failed` keeps the aggregate so the fan-in membership is assertable: an aborted item
    // must be dropped exactly like a failed one, never carried in as approved.
    const graph = withApprovalOn(singleStepGraph('skip_failed'), 'a-mid');
    const source = listArtifact('a-src', ['e1', 'e2']);
    const started: string[] = [];

    const result = await interpreter.run({
      runId: 'run-aborted',
      graph,
      blackboard: blackboard(),
      workspaceId: 'ws',
      seedArtifacts: new Map([['a-src', source]]),
      itemConcurrency: 2,
      executeNode: async (context) => {
        started.push(`${context.planned.node.id}#${context.itemKey ?? ''}`);
        return {
          status: 'succeeded',
          artifact: itemEnvelope(
            context.outputArtifact.id,
            context.itemKey ?? '',
            context.planned.inputHash,
          ),
        };
      },
      requestApproval: async (request) => {
        if (request.itemKey === 'e2') {
          return {
            decision: 'approve',
            aborted: true,
            actorId: 'system',
            idempotencyKey: 'abort-e2',
          };
        }
        return approveDecision(request.itemKey ?? '');
      },
    });

    const itemStates = new Map(
      (result.runItems ?? [])
        .filter((entry) => entry.nodeId === 's-a')
        .map((entry) => [entry.itemKey, entry.state]),
    );
    expect(itemStates.get('e1')).toBe('approved');
    expect(itemStates.get('e2')).toBe('aborted');
    // An aborted item must never be fanned in as if it had been approved.
    expect(result.artifactsByNode.get('a-mid')?.items?.map((item) => item.elementId)).toEqual(['e1']);
    expect(started).toEqual(['s-a#e1', 's-a#e2']);
  });
});

/**
 * Issue #68 F1c rework (R1 P0-2 / P0-3): the item pipeline's seed preflight must block the
 * failed step from being scheduled, and a same-run relay must bypass the missing-upstream
 * failure so the relay guard can skip the step and let downstream proceed.
 */
describe('item pipeline seed preflight (F1c)', () => {
  it('does not schedule an element step whose required scalar entry artifact is missing', async () => {
    const graph: GraphIR = {
      graphId: 'g-item-missing-scalar',
      version: 1,
      nodes: [
        artifactNode('a-list', JSON_LIST),
        artifactNode('a-cfg', JSON_SINGLE),
        stepNode('s-elem', {
          inputs: [port('items', JSON_LIST), port('cfg', JSON_SINGLE)],
          outputs: [port('out', JSON_LIST)],
        }),
        artifactNode('a-out', JSON_LIST),
      ],
      edges: [
        {
          id: 'e-list',
          source: 'a-list',
          target: 's-elem',
          direction: 'artifact_to_step',
          slot: 'items',
          kind: 'data',
          fanout: 'element',
        },
        {
          id: 'e-cfg',
          source: 'a-cfg',
          target: 's-elem',
          direction: 'artifact_to_step',
          slot: 'cfg',
          kind: 'data',
        },
        {
          id: 'e-out',
          source: 's-elem',
          target: 'a-out',
          direction: 'step_to_artifact',
          slot: 'out',
          kind: 'data',
        },
      ],
      blackboardSchemaVersion: 1,
    };
    const { interpreter, eventBus } = harness();
    const executed: string[] = [];
    const result = await interpreter.run({
      runId: 'run-item-missing-scalar',
      graph,
      blackboard: blackboard(),
      workspaceId: 'ws',
      startNodeIds: ['s-elem'],
      scope: 'single',
      seedArtifacts: new Map([['a-list', listArtifact('a-list', ['e1'])]]),
      executeNode: async (context) => {
        executed.push(`${context.planned.node.id}#${context.itemKey ?? ''}`);
        return {
          status: 'succeeded',
          artifact: itemEnvelope(context.outputArtifact.id, context.itemKey ?? '', context.planned.inputHash),
        };
      },
    });

    expect(executed).toEqual([]);
    expect(result.status).toBe('failed');
    expect(result.errors.some((entry) => entry.nodeId === 's-elem')).toBe(true);
    const kinds = eventBus.events
      .filter((event) => event.nodeId === 's-elem')
      .map((event) => event.kind);
    expect(kinds).toContain('node_failed');
    expect(kinds).not.toContain('node_started');
  });

  it('lets a same-run relay bypass the item-pipeline missing-upstream preflight', async () => {
    // Whole-step chain executed by the item pipeline (itemSeedKeys forces the item-aware path).
    const graph: GraphIR = {
      graphId: 'g-item-relay',
      version: 1,
      nodes: [
        artifactNode('a-1', JSON_SINGLE),
        stepNode('s-2', { inputs: [port('in', JSON_SINGLE)], outputs: [port('out', JSON_SINGLE)] }),
        artifactNode('a-2', JSON_SINGLE),
        stepNode('s-3', { inputs: [port('in', JSON_SINGLE)], outputs: [port('out', JSON_SINGLE)] }),
        artifactNode('a-3', JSON_SINGLE),
      ],
      edges: [
        { id: 'e1', source: 'a-1', target: 's-2', direction: 'artifact_to_step', slot: 'in', kind: 'data' },
        { id: 'e2', source: 's-2', target: 'a-2', direction: 'step_to_artifact', slot: 'out', kind: 'data' },
        { id: 'e3', source: 'a-2', target: 's-3', direction: 'artifact_to_step', slot: 'in', kind: 'data' },
        { id: 'e4', source: 's-3', target: 'a-3', direction: 'step_to_artifact', slot: 'out', kind: 'data' },
      ],
      blackboardSchemaVersion: 1,
    };
    const relay: ArtifactEnvelope = {
      artifactId: 'art-relay',
      runId: 'run-item-relay',
      nodeId: 'a-2',
      attempt: 1,
      inputHash: 'relay:run-item-relay:a-2:1',
      type: 'markdown',
      summary: 'relayed',
      storageUri: 'artifact://relay',
      sizeBytes: 3,
      origin: 'human_relay',
    };
    const { interpreter, eventBus } = harness();
    const executed: string[] = [];
    const result = await interpreter.run({
      runId: 'run-item-relay',
      graph,
      blackboard: blackboard(),
      workspaceId: 'ws',
      startNodeIds: ['s-2'],
      scope: 'downstream',
      itemSeedKeys: ['unused'],
      seedArtifacts: new Map([['a-2', relay]]),
      executeNode: async (context) => {
        executed.push(context.planned.node.id);
        return {
          status: 'succeeded',
          artifact: {
            ...itemEnvelope(context.outputArtifact.id, '', context.planned.inputHash),
            runId: 'run-item-relay',
          },
        };
      },
    });

    expect(result.status).toBe('succeeded');
    expect(executed).toEqual(['s-3']);
    const kinds = eventBus.events.map((event) => `${event.nodeId}:${event.kind}`);
    expect(kinds).toContain('s-2:node_skipped');
    expect(kinds).not.toContain('s-2:node_failed');
  });
});

describe('materializeListItems (list body -> element rows)', () => {
  it('derives stable content-based elementIds that survive reordering', () => {
    const entries = [{ link: 'a' }, { link: 'b' }, { link: 'c' }];
    const forward = materializeListItems(entries);
    const reordered = materializeListItems([entries[2], entries[0], entries[1]]);
    const idByLink = new Map(
      forward.map((item) => [(item.inline as { link: string }).link, item.elementId]),
    );
    for (const item of reordered) {
      expect(idByLink.get((item.inline as { link: string }).link)).toBe(item.elementId);
    }
    // Same order, same run: reproducible.
    expect(materializeListItems(entries)).toEqual(forward);
  });

  it('keeps byte-identical duplicate rows distinct by occurrence', () => {
    const items = materializeListItems([{ link: 'x' }, { link: 'x' }, { link: 'x' }]);
    expect(new Set(items.map((item) => item.elementId)).size).toBe(3);
  });

  it('returns an empty list for an empty body', () => {
    expect(materializeListItems([])).toEqual([]);
  });
});

/** Entry single artifact -> collect step -> videos list -> fan-out element step -> out list. */
function cacheReuseGraph(): GraphIR {
  const nodes: GraphNode[] = [
    artifactNode('a-in', JSON_SINGLE),
    stepNode('s-collect', { inputs: [port('in', JSON_SINGLE)], outputs: [port('out', JSON_LIST)] }),
    artifactNode('a-videos', JSON_LIST),
    stepNode('s-fan'),
    artifactNode('a-out', JSON_LIST),
  ];
  const edges: BipartiteEdge[] = [
    {
      id: 'e-in-collect',
      source: 'a-in',
      target: 's-collect',
      direction: 'artifact_to_step',
      slot: 'in',
      kind: 'data',
    },
    {
      id: 'e-collect-videos',
      source: 's-collect',
      target: 'a-videos',
      direction: 'step_to_artifact',
      slot: 'out',
      kind: 'data',
    },
    {
      id: 'e-videos-fan',
      source: 'a-videos',
      target: 's-fan',
      direction: 'artifact_to_step',
      slot: 'item',
      kind: 'data',
      fanout: 'element',
    },
    {
      id: 'e-fan-out',
      source: 's-fan',
      target: 'a-out',
      direction: 'step_to_artifact',
      slot: 'out',
      kind: 'data',
    },
  ];
  return { graphId: 'g-reuse', version: 1, nodes, edges, blackboardSchemaVersion: 1 };
}

function singleArtifact(nodeId: string): ArtifactEnvelope {
  return {
    artifactId: `artifact-${nodeId}`,
    runId: 'seed-run',
    nodeId,
    attempt: 1,
    inputHash: `${nodeId}-hash`,
    type: 'json',
    summary: nodeId,
    storageUri: `artifacts/${nodeId}.json`,
    sizeBytes: 1,
  };
}

describe('cached list reuse (P0 backfill)', () => {
  it('backfills items on a cached list so a trial still fans out exactly one item', async () => {
    const repository = createItemRepo();
    const eventBus = createEventBus();
    const graph = cacheReuseGraph();
    const entry = singleArtifact('a-in');
    const rawBody = [{ link: 'u1' }, { link: 'u2' }, { link: 'u3' }];

    // First run: the collect step produces a list envelope with NO items (the shape a
    // pre-wiring build wrote). Its row is cached just as the host records it.
    const first = new GraphInterpreter({
      sandbox: noopSandbox,
      eventBus,
      repository,
      recordArtifact: async (artifact) => {
        repository.cache.set(artifact.inputHash, artifact);
      },
    });
    const firstRun = await first.run({
      runId: 'run-reuse-1',
      graph,
      blackboard: blackboard(),
      workspaceId: 'ws',
      seedArtifacts: new Map([['a-in', entry]]),
      executeNode: async (context) => {
        if (context.planned.node.id === 's-collect') {
          const artifact: ArtifactEnvelope = {
            artifactId: 'artifact-a-videos',
            runId: 'run-reuse-1',
            nodeId: 'a-videos',
            attempt: 1,
            inputHash: context.planned.inputHash,
            type: 'json',
            summary: 'videos',
            storageUri: 'sl://local/artifacts/videos.json',
            sizeBytes: 10,
          };
          repository.cache.set(context.planned.inputHash, artifact);
          return { status: 'succeeded', artifact };
        }
        return {
          status: 'succeeded',
          artifact: itemEnvelope(
            context.outputArtifact.id,
            context.itemKey ?? '',
            context.planned.inputHash,
          ),
        };
      },
    });
    // The cached list has no items, so the fan-out planned zero tasks.
    expect(firstRun.executed).toEqual(['s-collect']);

    // Second run (trial): the cache-hit list is backfilled by the hydrator, so one item runs.
    const calls: string[] = [];
    const second = new GraphInterpreter({
      sandbox: noopSandbox,
      eventBus,
      repository,
      recordArtifact: async (artifact) => {
        repository.cache.set(artifact.inputHash, artifact);
      },
      hydrateListArtifact: async (node, artifact) =>
        node.id === 'a-videos'
          ? { ...artifact, items: materializeListItems(rawBody) }
          : artifact,
    });
    const secondRun = await second.run({
      runId: 'run-reuse-2',
      graph,
      blackboard: blackboard(),
      workspaceId: 'ws',
      seedArtifacts: new Map([['a-in', entry]]),
      trialScope: { mode: 'firstN', n: 1 },
      executeNode: async (context) => {
        calls.push(`${context.planned.node.id}#${context.itemKey ?? ''}`);
        return {
          status: 'succeeded',
          artifact: itemEnvelope(
            context.outputArtifact.id,
            context.itemKey ?? '',
            context.planned.inputHash,
          ),
        };
      },
    });

    expect(secondRun.status).toBe('succeeded');
    expect(calls.filter((entry) => entry.startsWith('s-fan#'))).toHaveLength(1);
    expect(secondRun.runItems?.filter((row) => row.nodeId === 's-fan')).toHaveLength(1);
  });
});

describe('empty-list trial guard (P1)', () => {
  it('fails with a readable Chinese error instead of silently succeeding', async () => {
    const { interpreter, eventBus } = harness();
    const empty: ArtifactEnvelope = { ...listArtifact('a-src', []), items: [] };
    const calls: string[] = [];
    const result = await interpreter.run({
      runId: 'run-empty-trial',
      graph: singleStepGraph(),
      blackboard: blackboard(),
      workspaceId: 'ws',
      seedArtifacts: new Map([['a-src', empty]]),
      trialScope: { mode: 'firstN', n: 1 },
      executeNode: succeedItems({ calls }),
    });

    expect(result.status).toBe('failed');
    expect(calls).toEqual([]);
    expect(result.errors[0]?.error).toContain('暂无可执行条目');
    expect(
      eventBus.events.some((event) => event.nodeId === 's-a' && event.kind === 'node_failed'),
    ).toBe(true);
  });
});


/**
 * Issue #157: per-item execution mode (`serial`) and upstream-failure vs manual-exclusion
 * semantics. These drive the real scheduler through the in-memory repository seam.
 */
describe('itemExecutionMode serial scheduling (Issue #157)', () => {
  function withExecutionMode(graph: GraphIR, stepId: string, mode: 'parallel' | 'serial'): GraphIR {
    return {
      ...graph,
      nodes: graph.nodes.map((node) =>
        node.nodeType === 'step' && node.id === stepId ? { ...node, itemExecutionMode: mode } : node,
      ),
    };
  }

  function withIndependentStep(graph: GraphIR): GraphIR {
    return {
      ...graph,
      nodes: [
        ...graph.nodes,
        artifactNode('a-other', JSON_SINGLE),
        stepNode('s-other', {
          inputs: [port('in', JSON_SINGLE)],
          outputs: [port('out', JSON_SINGLE)],
        }),
        artifactNode('a-other-out', JSON_SINGLE),
      ],
      edges: [
        ...graph.edges,
        {
          id: 'e-other-in',
          source: 'a-other',
          target: 's-other',
          direction: 'artifact_to_step',
          slot: 'in',
          kind: 'data',
        },
        {
          id: 'e-other-out',
          source: 's-other',
          target: 'a-other-out',
          direction: 'step_to_artifact',
          slot: 'out',
          kind: 'data',
        },
      ],
    };
  }

  it('runs one item at a time in source order without blocking an independent node in the same wave', async () => {
    const { interpreter } = harness();
    const graph = withIndependentStep(withExecutionMode(singleStepGraph(), 's-a', 'serial'));
    const source = listArtifact('a-src', ['e1', 'e2', 'e3']);
    const other: ArtifactEnvelope = {
      artifactId: 'artifact-a-other',
      runId: 'seed-run',
      nodeId: 'a-other',
      attempt: 1,
      inputHash: 'other-hash',
      type: 'json',
      summary: 'other',
      storageUri: 'artifacts/other.json',
      sizeBytes: 1,
    };
    const durations: Record<string, number> = { e1: 45, e2: 5, e3: 10 };
    const activeByStep = new Map<string, number>();
    const maxByStep = new Map<string, number>();
    const timeline: string[] = [];
    const starts: string[] = [];

    const result = await interpreter.run({
      runId: 'run-serial-order',
      graph,
      blackboard: blackboard(),
      workspaceId: 'ws',
      seedArtifacts: new Map([
        ['a-src', source],
        ['a-other', other],
      ]),
      itemConcurrency: 4,
      executeNode: async (context) => {
        const stepId = context.planned.node.id;
        const itemKey = context.itemKey ?? '';
        const key = `${stepId}#${itemKey}`;
        starts.push(key);
        timeline.push(`start:${key}`);
        const active = (activeByStep.get(stepId) ?? 0) + 1;
        activeByStep.set(stepId, active);
        maxByStep.set(stepId, Math.max(maxByStep.get(stepId) ?? 0, active));
        await new Promise((resolve) =>
          setTimeout(resolve, stepId === 's-a' ? (durations[itemKey] ?? 0) : 20),
        );
        activeByStep.set(stepId, active - 1);
        timeline.push(`end:${key}`);
        return {
          status: 'succeeded',
          artifact: itemEnvelope(context.outputArtifact.id, itemKey, context.planned.inputHash),
        };
      },
    });

    expect(result.status).toBe('succeeded');
    expect(maxByStep.get('s-a')).toBe(1);
    expect(starts.filter((key) => key.startsWith('s-a#'))).toEqual([
      's-a#e1',
      's-a#e2',
      's-a#e3',
    ]);
    // Strict source order: each next item starts only after the previous one ended.
    expect(timeline.indexOf('end:s-a#e1')).toBeLessThan(timeline.indexOf('start:s-a#e2'));
    expect(timeline.indexOf('end:s-a#e2')).toBeLessThan(timeline.indexOf('start:s-a#e3'));
    // The independent whole step in the same wave is not held behind the serial chain.
    expect(timeline.indexOf('start:s-other#')).toBeLessThan(timeline.indexOf('end:s-a#e1'));
  });

  it('does not block the next item when an item is awaiting approval', async () => {
    const { interpreter } = harness();
    const graph = withApprovalOn(withExecutionMode(singleStepGraph(), 's-a', 'serial'), 'a-mid');
    const source = listArtifact('a-src', ['e1', 'e2']);
    let active = 0;
    let maxActive = 0;
    const timeline: string[] = [];
    let releaseApproval!: () => void;
    const approvalGate = new Promise<void>((resolve) => {
      releaseApproval = resolve;
    });
    let approvalStartedResolve!: () => void;
    const approvalStarted = new Promise<void>((resolve) => {
      approvalStartedResolve = resolve;
    });

    const running = interpreter.run({
      runId: 'run-serial-approval',
      graph,
      blackboard: blackboard(),
      workspaceId: 'ws',
      seedArtifacts: new Map([['a-src', source]]),
      itemConcurrency: 4,
      executeNode: async (context) => {
        const itemKey = context.itemKey ?? '';
        active += 1;
        maxActive = Math.max(maxActive, active);
        timeline.push(`start:${itemKey}`);
        await new Promise((resolve) => setTimeout(resolve, 5));
        timeline.push(`end:${itemKey}`);
        active -= 1;
        return {
          status: 'succeeded',
          artifact: itemEnvelope(context.outputArtifact.id, itemKey, context.planned.inputHash),
        };
      },
      requestApproval: async (request) => {
        if (request.itemKey === 'e1') {
          approvalStartedResolve();
          await approvalGate;
        }
        return approveDecision(request.itemKey ?? '');
      },
    });

    await approvalStarted;
    await waitFor(() => timeline.includes('start:e2'));
    expect(timeline).toEqual(['start:e1', 'end:e1', 'start:e2']);
    releaseApproval();
    const result = await running;

    expect(result.status).toBe('succeeded');
    expect(maxActive).toBe(1);
    expect(result.artifactsByNode.get('a-mid')?.items?.map((item) => item.elementId)).toEqual([
      'e1',
      'e2',
    ]);
  });

  it('keeps trialScope, retry-failed and reject flows working under serial', async () => {
    // Trial scope: only the first two items, still strictly one at a time.
    {
      const { interpreter } = harness();
      const graph = withExecutionMode(singleStepGraph(), 's-a', 'serial');
      const source = listArtifact('a-src', ['e1', 'e2', 'e3', 'e4']);
      const calls: string[] = [];
      let active = 0;
      let maxActive = 0;
      const result = await interpreter.run({
        runId: 'run-serial-trial',
        graph,
        blackboard: blackboard(),
        workspaceId: 'ws',
        seedArtifacts: new Map([['a-src', source]]),
        trialScope: { mode: 'firstN', n: 2 },
        itemConcurrency: 4,
        executeNode: async (context) => {
          const itemKey = context.itemKey ?? '';
          active += 1;
          maxActive = Math.max(maxActive, active);
          calls.push(itemKey);
          await new Promise((resolve) => setTimeout(resolve, 5));
          active -= 1;
          return {
            status: 'succeeded',
            artifact: itemEnvelope(context.outputArtifact.id, itemKey, context.planned.inputHash),
          };
        },
      });
      expect(calls).toEqual(['e1', 'e2']);
      expect(maxActive).toBe(1);
      expect(result.artifactsByNode.get('a-mid')?.partial).toBe(true);
      expect(result.artifactsByNode.get('a-mid')?.items?.map((item) => item.elementId)).toEqual([
        'e1',
        'e2',
      ]);
    }

    // Retry failed item only: the seeded retry executes just e2 and aggregates the full list.
    {
      const { interpreter } = harness();
      const graph = withExecutionMode(singleStepGraph('skip_failed'), 's-a', 'serial');
      const source = listArtifact('a-src', ['e1', 'e2', 'e3']);
      const first = await interpreter.run({
        runId: 'run-serial-retry-1',
        graph,
        blackboard: blackboard(),
        workspaceId: 'ws',
        seedArtifacts: new Map([['a-src', source]]),
        itemConcurrency: 4,
        executeNode: async (context) => {
          const itemKey = context.itemKey ?? '';
          if (itemKey === 'e2') return { status: 'failed', error: 'boom e2' };
          return {
            status: 'succeeded',
            artifact: itemEnvelope(context.outputArtifact.id, itemKey, context.planned.inputHash),
          };
        },
      });
      expect(first.status).toBe('succeeded');
      const seed = new Map<string, ArtifactEnvelope>([['a-src', source]]);
      for (const [key, artifact] of first.itemArtifacts ?? []) seed.set(key, artifact);
      const calls: string[] = [];
      const retry = await interpreter.run({
        runId: 'run-serial-retry-2',
        graph,
        blackboard: blackboard(),
        workspaceId: 'ws',
        seedArtifacts: seed,
        itemSeedKeys: ['e2'],
        itemConcurrency: 4,
        executeNode: succeedItems({ calls }),
      });
      expect(calls).toEqual(['s-a#e2']);
      expect(retry.artifactsByNode.get('a-mid')?.items?.map((item) => item.elementId)).toEqual([
        'e1',
        'e2',
        'e3',
      ]);
      expect(retry.artifactsByNode.get('a-mid')?.partial).toBeUndefined();
    }

    // Reject: the rejected item retries as attempt 2 and never overlaps its serial sibling.
    {
      const { interpreter } = harness();
      const graph = withApprovalOn(withExecutionMode(singleStepGraph(), 's-a', 'serial'), 'a-mid');
      const source = listArtifact('a-src', ['e1', 'e2']);
      const attempts = new Map<string, number>();
      const approvalCount = new Map<string, number>();
      let active = 0;
      let maxActive = 0;
      const result = await interpreter.run({
        runId: 'run-serial-reject',
        graph,
        blackboard: blackboard(),
        workspaceId: 'ws',
        seedArtifacts: new Map([['a-src', source]]),
        itemConcurrency: 4,
        executeNode: async (context) => {
          const itemKey = context.itemKey ?? '';
          active += 1;
          maxActive = Math.max(maxActive, active);
          attempts.set(itemKey, (attempts.get(itemKey) ?? 0) + 1);
          await new Promise((resolve) => setTimeout(resolve, itemKey === 'e2' ? 25 : 5));
          active -= 1;
          return {
            status: 'succeeded',
            artifact: itemEnvelope(context.outputArtifact.id, itemKey, context.planned.inputHash),
          };
        },
        requestApproval: async (request) => {
          const itemKey = request.itemKey ?? '';
          const count = (approvalCount.get(itemKey) ?? 0) + 1;
          approvalCount.set(itemKey, count);
          if (itemKey === 'e1' && count === 1) {
            return {
              decision: 'reject',
              actorId: 'operator',
              idempotencyKey: 'reject-e1',
              revisionInstruction: 'shorter',
            };
          }
          return approveDecision(itemKey);
        },
      });
      expect(result.status).toBe('succeeded');
      expect(attempts.get('e1')).toBe(2);
      expect(attempts.get('e2')).toBe(1);
      expect(maxActive).toBe(1);
      expect(result.artifactsByNode.get('a-mid')?.items?.map((item) => item.elementId)).toEqual([
        'e1',
        'e2',
      ]);
    }
  });
});

describe('upstream_failed vs manual exclusion (Issue #157)', () => {
  it('distinguishes a failed item from a manual exclusion at the aggregate and fails closed by default', async () => {
    const { interpreter } = harness();
    const graph = withApprovalOn(singleStepGraph(), 'a-mid');
    const source = listArtifact('a-src', ['e1', 'e2', 'e3', 'e4', 'e5']);
    const result = await interpreter.run({
      runId: 'run-failed-vs-excluded',
      graph,
      blackboard: blackboard(),
      workspaceId: 'ws',
      seedArtifacts: new Map([['a-src', source]]),
      itemConcurrency: 5,
      executeNode: async (context) => {
        const itemKey = context.itemKey ?? '';
        if (itemKey === 'e2') return { status: 'failed', error: 'boom e2' };
        return {
          status: 'succeeded',
          artifact: itemEnvelope(context.outputArtifact.id, itemKey, context.planned.inputHash),
        };
      },
      requestApproval: async (request) => {
        if (request.itemKey === 'e4') {
          return { decision: 'exclude', actorId: 'operator', idempotencyKey: 'exclude-e4' };
        }
        return approveDecision(request.itemKey ?? '');
      },
    });

    // Default policy is fail-closed: the aggregate is not silently published as a partial
    // subset, and the error names the failed item — not the operator's deliberate exclusion.
    expect(result.status).toBe('failed');
    expect(result.artifactsByNode.has('a-mid')).toBe(false);
    const error = result.errors.find((entry) => entry.nodeId === 's-a')?.error ?? '';
    expect(error).toContain('element items failed');
    expect(error).toContain('e2');
    expect(error).not.toContain('e4');
    const items = result.runItems ?? [];
    expect(items.find((entry) => entry.itemKey === 'e2')?.state).toBe('failed');
    expect(items.find((entry) => entry.itemKey === 'e4')).toMatchObject({
      state: 'excluded',
      error: null,
    });

    // Under explicit skip_failed the manual exclusion still leaves silently while the failed
    // item drives the partial flag; both are absent from the retained subset.
    const skip = await interpreter.run({
      runId: 'run-failed-vs-excluded-skip',
      graph: withApprovalOn(singleStepGraph('skip_failed'), 'a-mid'),
      blackboard: blackboard(),
      workspaceId: 'ws',
      seedArtifacts: new Map([['a-src', source]]),
      itemConcurrency: 5,
      executeNode: async (context) => {
        const itemKey = context.itemKey ?? '';
        if (itemKey === 'e2') return { status: 'failed', error: 'boom e2' };
        return {
          status: 'succeeded',
          artifact: itemEnvelope(context.outputArtifact.id, itemKey, context.planned.inputHash),
        };
      },
      requestApproval: async (request) => {
        if (request.itemKey === 'e4') {
          return { decision: 'exclude', actorId: 'operator', idempotencyKey: 'exclude-e4' };
        }
        return approveDecision(request.itemKey ?? '');
      },
    });
    expect(skip.status).toBe('succeeded');
    const mid = skip.artifactsByNode.get('a-mid');
    expect(mid?.items?.map((item) => item.elementId)).toEqual(['e1', 'e3', 'e5']);
    expect(mid?.partial).toBe(true);
  });

  it('propagates a failed upstream item as upstream_failed and fails closed downstream', async () => {
    const { interpreter, eventBus } = harness();
    // s-a keeps the failed slot as null (keep_null), so its aggregate still lists e2 and s-b
    // plans it; s-b then sees e2 was not released by its upstream producer.
    const graph = chainGraph('keep_null');
    const source = listArtifact('a-src', ['e1', 'e2', 'e3']);
    const result = await interpreter.run({
      runId: 'run-upstream-failed-downstream',
      graph,
      blackboard: blackboard(),
      workspaceId: 'ws',
      seedArtifacts: new Map([['a-src', source]]),
      itemConcurrency: 3,
      executeNode: async (context) => {
        const stepId = context.planned.node.id;
        const itemKey = context.itemKey ?? '';
        if (stepId === 's-a' && itemKey === 'e2') {
          return { status: 'failed', error: 'boom e2' };
        }
        return {
          status: 'succeeded',
          artifact: itemEnvelope(context.outputArtifact.id, itemKey, context.planned.inputHash),
        };
      },
    });

    const mid = result.artifactsByNode.get('a-mid');
    expect(mid?.items?.map((item) => item.elementId)).toEqual(['e1', 'e2', 'e3']);
    expect(mid?.items?.[1]?.inline).toBeNull();
    expect(mid?.partial).toBe(true);

    const bItems = (result.runItems ?? []).filter((entry) => entry.nodeId === 's-b');
    expect(bItems.find((entry) => entry.itemKey === 'e2')).toMatchObject({
      state: 'excluded',
      error: 'upstream_failed',
    });
    const skipped = eventBus.events.filter(
      (event) => event.kind === 'node_skipped' && event.nodeId === 's-b',
    );
    expect(skipped.find((event) => event.itemKey === 'e2')?.payload['reason']).toBe('upstream_failed');

    // Downstream aggregate fails closed with a message that names upstream_failed rather than
    // blaming s-b's own execution.
    expect(result.status).toBe('failed');
    expect(result.artifactsByNode.has('a-out')).toBe(false);
    const bError = result.errors.find((entry) => entry.nodeId === 's-b')?.error ?? '';
    expect(bError).toContain('upstream_failed');
    expect(bError).toContain('e2');
    expect(bError).not.toContain('element items failed');
  });

  it('applies explicit skip_failed / keep_null to upstream_failed items as partial', async () => {
    for (const policy of ['skip_failed', 'keep_null'] as const) {
      const { interpreter } = harness();
      const graph = chainGraph('keep_null');
      const downstream = {
        ...graph,
        nodes: graph.nodes.map((node) =>
          node.nodeType === 'step' && node.id === 's-b'
            ? { ...node, partialFailurePolicy: policy }
            : node,
        ),
      };
      const source = listArtifact('a-src', ['e1', 'e2', 'e3']);
      const result = await interpreter.run({
        runId: `run-upstream-${policy}`,
        graph: downstream,
        blackboard: blackboard(),
        workspaceId: 'ws',
        seedArtifacts: new Map([['a-src', source]]),
        itemConcurrency: 3,
        executeNode: async (context) => {
          const stepId = context.planned.node.id;
          const itemKey = context.itemKey ?? '';
          if (stepId === 's-a' && itemKey === 'e2') {
            return { status: 'failed', error: 'boom e2' };
          }
          return {
            status: 'succeeded',
            artifact: itemEnvelope(context.outputArtifact.id, itemKey, context.planned.inputHash),
          };
        },
      });
      expect(result.status).toBe('succeeded');
      const out = result.artifactsByNode.get('a-out');
      expect(out?.partial).toBe(true);
      expect(out?.items?.map((item) => item.elementId)).toEqual(
        policy === 'skip_failed' ? ['e1', 'e3'] : ['e1', 'e2', 'e3'],
      );
      if (policy === 'keep_null') {
        expect(out?.items?.[1]?.inline).toBeNull();
      }
    }
  });
});


describe('serial scheduling regression fixes (Issue #157 review)', () => {
  function withExecutionMode(graph: GraphIR, stepId: string, mode: 'parallel' | 'serial'): GraphIR {
    return {
      ...graph,
      nodes: graph.nodes.map((node) =>
        node.nodeType === 'step' && node.id === stepId ? { ...node, itemExecutionMode: mode } : node,
      ),
    };
  }

  it('serializes multiple simultaneous approval-reject retries so peak concurrency stays 1 (P0-1)', async () => {
    const { interpreter } = harness();
    const graph = withApprovalOn(withExecutionMode(singleStepGraph(), 's-a', 'serial'), 'a-mid');
    const source = listArtifact('a-src', ['e1', 'e2', 'e3']);
    const attempts = new Map<string, number>();
    const approvalAttempts = new Map<string, number>();
    const rejectResolvers: Array<() => void> = [];
    let active = 0;
    let maxActive = 0;

    const result = await interpreter.run({
      runId: 'run-serial-multi-reject',
      graph,
      blackboard: blackboard(),
      workspaceId: 'ws',
      seedArtifacts: new Map([['a-src', source]]),
      itemConcurrency: 4,
      executeNode: async (context) => {
        const itemKey = context.itemKey ?? '';
        active += 1;
        maxActive = Math.max(maxActive, active);
        attempts.set(itemKey, (attempts.get(itemKey) ?? 0) + 1);
        await new Promise((resolve) => setTimeout(resolve, 15));
        active -= 1;
        return {
          status: 'succeeded',
          artifact: itemEnvelope(context.outputArtifact.id, itemKey, context.planned.inputHash),
        };
      },
      requestApproval: async (request) => {
        const itemKey = request.itemKey ?? '';
        const count = (approvalAttempts.get(itemKey) ?? 0) + 1;
        approvalAttempts.set(itemKey, count);
        if (count === 1) {
          await new Promise<void>((resolve) => {
            rejectResolvers.push(resolve);
            if (rejectResolvers.length === 3) {
              for (const release of rejectResolvers) release();
            }
          });
          return {
            decision: 'reject',
            actorId: 'operator',
            idempotencyKey: `reject:${itemKey}`,
            revisionInstruction: 'redo',
          };
        }
        return approveDecision(itemKey);
      },
    });

    expect(result.status).toBe('succeeded');
    expect(maxActive).toBe(1);
    expect(attempts.get('e1')).toBe(2);
    expect(attempts.get('e2')).toBe(2);
    expect(attempts.get('e3')).toBe(2);
    expect(result.artifactsByNode.get('a-mid')?.items?.map((item) => item.elementId)).toEqual([
      'e1',
      'e2',
      'e3',
    ]);
  });

  it('starts a serial downstream in source order when upstream items finish in reverse (P0-2)', async () => {
    const { interpreter } = harness();
    const graph = withApprovalOn(withExecutionMode(chainGraph(), 's-b', 'serial'), 'a-out');
    const source = listArtifact('a-src', ['e1', 'e2', 'e3']);
    const upstreamDelays: Record<string, number> = { e1: 45, e2: 25, e3: 5 };
    const downstreamStarts: string[] = [];
    let activeDownstream = 0;
    let maxDownstream = 0;
    let releaseE1!: () => void;
    const e1ApprovalGate = new Promise<void>((resolve) => {
      releaseE1 = resolve;
    });
    let e1ApprovalStartedResolve!: () => void;
    const e1ApprovalStarted = new Promise<void>((resolve) => {
      e1ApprovalStartedResolve = resolve;
    });

    const running = interpreter.run({
      runId: 'run-serial-source-order',
      graph,
      blackboard: blackboard(),
      workspaceId: 'ws',
      seedArtifacts: new Map([['a-src', source]]),
      itemConcurrency: 4,
      executeNode: async (context) => {
        const stepId = context.planned.node.id;
        const itemKey = context.itemKey ?? '';
        if (stepId === 's-a') {
          await new Promise((resolve) => setTimeout(resolve, upstreamDelays[itemKey] ?? 0));
        } else {
          downstreamStarts.push(`s-b#${itemKey}`);
          activeDownstream += 1;
          maxDownstream = Math.max(maxDownstream, activeDownstream);
          await new Promise((resolve) => setTimeout(resolve, 5));
          activeDownstream -= 1;
        }
        return {
          status: 'succeeded',
          artifact: itemEnvelope(context.outputArtifact.id, itemKey, context.planned.inputHash),
        };
      },
      requestApproval: async (request) => {
        const itemKey = request.itemKey ?? '';
        if (itemKey === 'e1') {
          e1ApprovalStartedResolve();
          await e1ApprovalGate;
        }
        return approveDecision(itemKey);
      },
    });

    await e1ApprovalStarted;
    await waitFor(() => downstreamStarts.includes('s-b#e2'));
    // e1 is parked on its checkpoint and still releases e2; e3 can never jump ahead of e1/e2.
    expect(downstreamStarts.slice(0, 2)).toEqual(['s-b#e1', 's-b#e2']);
    releaseE1();
    const result = await running;

    expect(result.status).toBe('succeeded');
    expect(downstreamStarts).toEqual(['s-b#e1', 's-b#e2', 's-b#e3']);
    expect(maxDownstream).toBe(1);
  });

  it('waits for a persisted rejected upstream item to succeed on attempt 2 before running downstream (P1)', async () => {
    const { interpreter, repository } = harness();
    const graph = chainGraph();
    const runId = 'run-persisted-rejected-upstream';
    repository.items.set('s-a#e1#1', {
      runId,
      nodeId: 's-a',
      itemKey: 'e1',
      lineageId: null,
      attempt: 1,
      state: 'rejected',
      variantHash: null,
      inputHash: null,
      error: 'rejected by operator',
    });
    const source = listArtifact('a-src', ['e1', 'e2']);
    const calls: string[] = [];

    const result = await interpreter.run({
      runId,
      graph,
      blackboard: blackboard(),
      workspaceId: 'ws',
      seedArtifacts: new Map([['a-src', source]]),
      itemConcurrency: 2,
      executeNode: async (context) => {
        const stepId = context.planned.node.id;
        const itemKey = context.itemKey ?? '';
        calls.push(`${stepId}#${itemKey}#${context.attempt}`);
        if (stepId === 's-a' && itemKey === 'e1') {
          await new Promise((resolve) => setTimeout(resolve, 30));
        }
        return {
          status: 'succeeded',
          artifact: itemEnvelope(context.outputArtifact.id, itemKey, context.planned.inputHash),
        };
      },
    });

    expect(result.status).toBe('succeeded');
    expect(calls).toContain('s-a#e1#2');
    expect(calls).toContain('s-b#e1#1');
    const bItems = (result.runItems ?? []).filter((entry) => entry.nodeId === 's-b');
    expect(bItems.find((entry) => entry.itemKey === 'e1')?.state).toBe('succeeded');
    expect(
      bItems.some((entry) => entry.state === 'excluded' && entry.error === 'upstream_failed'),
    ).toBe(false);
    expect(result.artifactsByNode.get('a-out')?.items?.map((item) => item.elementId)).toEqual([
      'e1',
      'e2',
    ]);
  });

  it('keeps upstream_failed keys when a last-failing upstream item shrinks the list (P1)', async () => {
    const source = listArtifact('a-src', ['e1', 'e2', 'e3']);
    for (const policy of [undefined, 'pause_for_retry'] as const) {
      const { interpreter } = harness();
      const base = chainGraph('skip_failed');
      const graph: GraphIR = {
        ...base,
        nodes: base.nodes.map((node) =>
          node.nodeType === 'step' && node.id === 's-b' && policy !== undefined
            ? { ...node, partialFailurePolicy: policy }
            : node,
        ),
      };
      const result = await interpreter.run({
        runId: `run-skip-shrink-${policy ?? 'default'}`,
        graph,
        blackboard: blackboard(),
        workspaceId: 'ws',
        seedArtifacts: new Map([['a-src', source]]),
        itemConcurrency: 3,
        executeNode: async (context) => {
          const stepId = context.planned.node.id;
          const itemKey = context.itemKey ?? '';
          if (stepId === 's-a' && itemKey === 'e2') {
            // The failed item finishes LAST; B must still capture it even though the reduced
            // source list no longer contains e2 when B is replanned.
            await new Promise((resolve) => setTimeout(resolve, 20));
            return { status: 'failed', error: 'boom e2' };
          }
          return {
            status: 'succeeded',
            artifact: itemEnvelope(context.outputArtifact.id, itemKey, context.planned.inputHash),
          };
        },
      });

      expect(result.status).toBe('failed');
      expect(result.artifactsByNode.has('a-out')).toBe(false);
      const bError = result.errors.find((entry) => entry.nodeId === 's-b')?.error ?? '';
      expect(bError).toContain('upstream_failed');
      expect(bError).toContain('e2');
      const bItems = (result.runItems ?? []).filter((entry) => entry.nodeId === 's-b');
      expect(bItems.find((entry) => entry.itemKey === 'e2')).toMatchObject({
        state: 'excluded',
        error: 'upstream_failed',
      });
    }

    for (const policy of ['skip_failed', 'keep_null'] as const) {
      const { interpreter } = harness();
      const base = chainGraph('skip_failed');
      const graph: GraphIR = {
        ...base,
        nodes: base.nodes.map((node) =>
          node.nodeType === 'step' && node.id === 's-b'
            ? { ...node, partialFailurePolicy: policy }
            : node,
        ),
      };
      const result = await interpreter.run({
        runId: `run-skip-shrink-${policy}`,
        graph,
        blackboard: blackboard(),
        workspaceId: 'ws',
        seedArtifacts: new Map([['a-src', source]]),
        itemConcurrency: 3,
        executeNode: async (context) => {
          const stepId = context.planned.node.id;
          const itemKey = context.itemKey ?? '';
          if (stepId === 's-a' && itemKey === 'e2') {
            await new Promise((resolve) => setTimeout(resolve, 20));
            return { status: 'failed', error: 'boom e2' };
          }
          return {
            status: 'succeeded',
            artifact: itemEnvelope(context.outputArtifact.id, itemKey, context.planned.inputHash),
          };
        },
      });
      expect(result.status).toBe('succeeded');
      const out = result.artifactsByNode.get('a-out');
      expect(out?.partial).toBe(true);
      expect(out?.items?.map((item) => item.elementId)).toEqual(
        policy === 'skip_failed' ? ['e1', 'e3'] : ['e1', 'e2', 'e3'],
      );
      if (policy === 'keep_null') expect(out?.items?.[1]?.inline).toBeNull();
    }
  });


  it('validates lineageInherit against the original scope when skip_failed shrinks the list (P1)', async () => {
    const { interpreter } = harness();
    const base = chainGraph('skip_failed');
    const graph: GraphIR = {
      ...base,
      nodes: base.nodes.map((node) =>
        node.nodeType === 'step' && node.id === 's-b'
          ? { ...node, partialFailurePolicy: 'keep_null' }
          : node,
      ),
      edges: base.edges.map((edge) =>
        edge.id === 'e-mid-b' ? { ...edge, lineageInherit: true } : edge,
      ),
    };
    const source = listArtifact('a-src', ['e1', 'e2', 'e3']);
    const result = await interpreter.run({
      runId: 'run-skip-shrink-lineage',
      graph,
      blackboard: blackboard(),
      workspaceId: 'ws',
      seedArtifacts: new Map([['a-src', source]]),
      itemConcurrency: 3,
      executeNode: async (context) => {
        const stepId = context.planned.node.id;
        const itemKey = context.itemKey ?? '';
        if (stepId === 's-a' && itemKey === 'e2') {
          return { status: 'failed', error: 'boom e2' };
        }
        if (stepId === 's-a' && (itemKey === 'e1' || itemKey === 'e3')) {
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        return {
          status: 'succeeded',
          artifact: itemEnvelope(context.outputArtifact.id, itemKey, context.planned.inputHash),
        };
      },
    });

    expect(result.status).toBe('succeeded');
    expect(result.errors).toEqual([]);
    const out = result.artifactsByNode.get('a-out');
    expect(out?.partial).toBe(true);
    expect(out?.items?.map((item) => item.elementId)).toEqual(['e1', 'e2', 'e3']);
    expect(out?.items?.[1]?.inline).toBeNull();
  });

  it('contains a thrown retry error in attempt 2 without poisoning attempt 1 or stalling e3 (P1)', async () => {
    const { interpreter, repository } = harness();
    const graph = withApprovalOn(
      withExecutionMode(singleStepGraph('skip_failed'), 's-a', 'serial'),
      'a-mid',
    );
    const source = listArtifact('a-src', ['e1', 'e2', 'e3']);
    const approvalCount = new Map<string, number>();
    const calls: string[] = [];
    const observedHashes = new Map<string, string>();

    const result = await interpreter.run({
      runId: 'run-retry-throw',
      graph,
      blackboard: blackboard(),
      workspaceId: 'ws',
      seedArtifacts: new Map([['a-src', source]]),
      itemConcurrency: 4,
      executeNode: async (context) => {
        const itemKey = context.itemKey ?? '';
        const callKey = `${itemKey}#${context.attempt}`;
        observedHashes.set(callKey, context.planned.inputHash);
        calls.push(callKey);
        if (itemKey === 'e1' && context.attempt === 2) {
          throw new Error('boom retry e1');
        }
        return {
          status: 'succeeded',
          artifact: itemEnvelope(context.outputArtifact.id, itemKey, context.planned.inputHash),
        };
      },
      requestApproval: async (request) => {
        const itemKey = request.itemKey ?? '';
        const count = (approvalCount.get(itemKey) ?? 0) + 1;
        approvalCount.set(itemKey, count);
        if (itemKey === 'e1' && count === 1) {
          return {
            decision: 'reject',
            actorId: 'operator',
            idempotencyKey: 'reject-e1',
            revisionInstruction: 'redo',
          };
        }
        return approveDecision(itemKey);
      },
    });

    expect(calls).toContain('e3#1');
    expect(repository.items.get('s-a#e1#1')).toMatchObject({
      state: 'rejected',
      inputHash: observedHashes.get('e1#1'),
    });
    expect(repository.items.get('s-a#e1#2')).toMatchObject({
      state: 'failed',
      error: 'boom retry e1',
      inputHash: observedHashes.get('e1#2'),
    });
    expect(observedHashes.get('e1#2')).not.toBe(observedHashes.get('e1#1'));
    expect((result.runItems ?? []).some((entry) => entry.state === 'running')).toBe(false);
    expect(result.status).toBe('succeeded');
    expect(result.artifactsByNode.get('a-mid')?.partial).toBe(true);
    expect(result.artifactsByNode.get('a-mid')?.items?.map((item) => item.elementId)).toEqual([
      'e2',
      'e3',
    ]);
  });

  it('does not let serial-turn waiters occupy global slots and block an independent node (P1)', async () => {
    const { interpreter } = harness();
    const base = withApprovalOn(
      withExecutionMode(singleStepGraph(), 's-a', 'serial'),
      'a-mid',
    );
    const graph: GraphIR = {
      ...base,
      nodes: [
        ...base.nodes,
        artifactNode('a-z-in', JSON_SINGLE),
        stepNode('s-z', {
          inputs: [port('in', JSON_SINGLE)],
          outputs: [port('out', JSON_SINGLE)],
        }),
        artifactNode('a-z-out', JSON_SINGLE),
        stepNode('s-x', {
          inputs: [port('in', JSON_SINGLE)],
          outputs: [port('out', JSON_SINGLE)],
        }),
        artifactNode('a-x-out', JSON_SINGLE),
      ],
      edges: [
        ...base.edges,
        {
          id: 'e-z-in',
          source: 'a-z-in',
          target: 's-z',
          direction: 'artifact_to_step',
          slot: 'in',
          kind: 'data',
        },
        {
          id: 'e-z-out',
          source: 's-z',
          target: 'a-z-out',
          direction: 'step_to_artifact',
          slot: 'out',
          kind: 'data',
        },
        {
          id: 'e-x-in',
          source: 'a-z-out',
          target: 's-x',
          direction: 'artifact_to_step',
          slot: 'in',
          kind: 'data',
        },
        {
          id: 'e-x-out',
          source: 's-x',
          target: 'a-x-out',
          direction: 'step_to_artifact',
          slot: 'out',
          kind: 'data',
        },
      ],
    };
    const source = listArtifact('a-src', ['e1', 'e2', 'e3']);
    const zIn: ArtifactEnvelope = {
      artifactId: 'artifact-a-z-in',
      runId: 'seed-run',
      nodeId: 'a-z-in',
      attempt: 1,
      inputHash: 'z-in-hash',
      type: 'json',
      summary: 'z',
      storageUri: 'artifacts/z-in.json',
      sizeBytes: 1,
    };
    const rejectResolvers: Array<() => void> = [];
    const approvalCount = new Map<string, number>();
    const timeline: string[] = [];
    let activeSerial = 0;
    let maxSerial = 0;
    let releaseZ!: () => void;
    const zGate = new Promise<void>((resolve) => {
      releaseZ = resolve;
    });

    const running = interpreter.run({
      runId: 'run-serial-global-slot',
      graph,
      blackboard: blackboard(),
      workspaceId: 'ws',
      seedArtifacts: new Map([
        ['a-src', source],
        ['a-z-in', zIn],
      ]),
      itemConcurrency: 2,
      executeNode: async (context) => {
        const stepId = context.planned.node.id;
        const itemKey = context.itemKey ?? '';
        if (stepId === 's-a') {
          activeSerial += 1;
          maxSerial = Math.max(maxSerial, activeSerial);
          if (context.attempt === 2) {
            timeline.push(`start:${stepId}#${itemKey}#2`);
            await new Promise((resolve) => setTimeout(resolve, 25));
          } else {
            await new Promise((resolve) => setTimeout(resolve, 2));
          }
          activeSerial -= 1;
        } else if (stepId === 's-z') {
          await zGate;
        } else if (stepId === 's-x') {
          timeline.push('start:s-x');
        }
        return {
          status: 'succeeded',
          artifact: itemEnvelope(context.outputArtifact.id, itemKey, context.planned.inputHash),
        };
      },
      requestApproval: async (request) => {
        const itemKey = request.itemKey ?? '';
        const count = (approvalCount.get(itemKey) ?? 0) + 1;
        approvalCount.set(itemKey, count);
        if (count === 1) {
          await new Promise<void>((resolve) => {
            rejectResolvers.push(resolve);
            if (rejectResolvers.length === 3) {
              for (const release of rejectResolvers) release();
            }
          });
          return {
            decision: 'reject',
            actorId: 'operator',
            idempotencyKey: `reject:${itemKey}`,
            revisionInstruction: 'redo',
          };
        }
        return approveDecision(itemKey);
      },
    });

    await waitFor(() => rejectResolvers.length === 3);
    for (const release of rejectResolvers) release();
    await waitFor(() => timeline.includes('start:s-a#e1#2'));
    releaseZ();
    const result = await running;

    expect(result.status).toBe('succeeded');
    expect(maxSerial).toBe(1);
    expect(timeline).toContain('start:s-x');
    // X must take the free global slot while e1#2 is still executing, before e2#2 starts.
    expect(timeline.indexOf('start:s-x')).toBeLessThan(timeline.indexOf('start:s-a#e2#2'));
  });

  it('keeps downstream fail-closed when skip_failed shrinks an all-failed upstream list to empty (P1)', async () => {
    const scenarios: Array<{ ids: string[]; delay: (itemKey: string) => number }> = [
      { ids: ['only'], delay: () => 15 },
      {
        ids: ['e1', 'e2', 'e3'],
        delay: (itemKey) => (itemKey === 'e1' ? 0 : itemKey === 'e2' ? 5 : 10),
      },
    ];
    for (const scenario of scenarios) {
      for (const policy of [undefined, 'pause_for_retry', 'keep_null'] as const) {
        const { interpreter } = harness();
        const base = chainGraph('skip_failed');
        const graph: GraphIR = {
          ...base,
          nodes: base.nodes.map((node) =>
            node.id === 's-b' && node.nodeType === 'step' && policy !== undefined
              ? { ...node, partialFailurePolicy: policy }
              : node,
          ),
        };
        const source = listArtifact('a-src', scenario.ids);
        const bCalls: string[] = [];
        const result = await interpreter.run({
          runId: `run-all-failed-${scenario.ids.length}-${policy ?? 'default'}`,
          graph,
          blackboard: blackboard(),
          workspaceId: 'ws',
          seedArtifacts: new Map([['a-src', source]]),
          itemConcurrency: 4,
          executeNode: async (context) => {
            const stepId = context.planned.node.id;
            const itemKey = context.itemKey ?? '';
            if (stepId === 's-a') {
              await new Promise((resolve) => setTimeout(resolve, scenario.delay(itemKey)));
              return { status: 'failed', error: `boom ${itemKey}` };
            }
            bCalls.push(`${stepId}#${itemKey}`);
            return {
              status: 'succeeded',
              artifact: itemEnvelope(context.outputArtifact.id, itemKey, context.planned.inputHash),
            };
          },
        });

        const bItems = (result.runItems ?? []).filter((entry) => entry.nodeId === 's-b');
        expect(bItems).toHaveLength(scenario.ids.length);
        expect(
          bItems.every(
            (entry) => entry.state === 'excluded' && entry.error === 'upstream_failed',
          ),
        ).toBe(true);
        expect(bCalls).toEqual([]);

        if (policy === 'keep_null') {
          expect(result.status).toBe('succeeded');
          const out = result.artifactsByNode.get('a-out');
          expect(out?.partial).toBe(true);
          expect(out?.items?.map((item) => item.elementId)).toEqual(scenario.ids);
          expect(out?.items?.every((item) => item.inline === null)).toBe(true);
        } else {
          expect(result.status).toBe('failed');
          expect(result.artifactsByNode.has('a-out')).toBe(false);
          const bError = result.errors.find((entry) => entry.nodeId === 's-b')?.error ?? '';
          expect(bError).toContain('upstream_failed');
          for (const id of scenario.ids) expect(bError).toContain(id);
        }
      }
    }

    // A source that was genuinely empty from the start (no upstream failure) keeps the
    // original empty-output behavior and must not be misreported as upstream_failed.
    const { interpreter, eventBus } = harness();
    const emptyResult = await interpreter.run({
      runId: 'run-empty-normal',
      graph: chainGraph('skip_failed'),
      blackboard: blackboard(),
      workspaceId: 'ws',
      seedArtifacts: new Map([['a-src', listArtifact('a-src', [])]]),
      itemConcurrency: 4,
      executeNode: succeedItems(),
    });
    expect(emptyResult.status).toBe('succeeded');
    expect(emptyResult.errors).toEqual([]);
    expect((emptyResult.runItems ?? []).some((entry) => entry.error === 'upstream_failed')).toBe(false);
    expect(
      eventBus.events.some(
        (event) =>
          event.kind === 'node_skipped' && event.payload['reason'] === 'upstream_failed',
      ),
    ).toBe(false);
  });

  it('contains a thrown persisted rejected replay and preserves its own attempt inputHash (P1/P2)', async () => {
    const { interpreter, repository } = harness();
    const runId = 'run-persisted-rejected-throw';
    const graph = withExecutionMode(singleStepGraph('skip_failed'), 's-a', 'serial');
    const source = listArtifact('a-src', ['e1', 'e2', 'e3']);
    repository.items.set('s-a#e1#1', {
      runId,
      nodeId: 's-a',
      itemKey: 'e1',
      lineageId: null,
      attempt: 1,
      state: 'rejected',
      variantHash: null,
      inputHash: 'attempt-1-hash',
      error: 'rejected by operator',
    });
    const calls: string[] = [];
    let observedAttempt2Hash: string | undefined;

    const result = await interpreter.run({
      runId,
      graph,
      blackboard: blackboard(),
      workspaceId: 'ws',
      seedArtifacts: new Map([['a-src', source]]),
      itemConcurrency: 2,
      executeNode: async (context) => {
        const itemKey = context.itemKey ?? '';
        calls.push(`${itemKey}#${context.attempt}`);
        if (itemKey === 'e1' && context.attempt === 2) {
          observedAttempt2Hash = context.planned.inputHash;
          throw new Error('boom persisted replay');
        }
        return {
          status: 'succeeded',
          artifact: itemEnvelope(context.outputArtifact.id, itemKey, context.planned.inputHash),
        };
      },
    });

    expect(observedAttempt2Hash).toBeTruthy();
    expect(result.status).toBe('succeeded');
    expect(calls).toEqual(expect.arrayContaining(['e1#2', 'e2#1', 'e3#1']));
    expect(repository.items.get('s-a#e1#1')).toMatchObject({
      state: 'rejected',
      inputHash: 'attempt-1-hash',
    });
    expect(repository.items.get('s-a#e1#2')).toMatchObject({
      state: 'failed',
      error: 'boom persisted replay',
      inputHash: observedAttempt2Hash,
    });
    expect(repository.items.get('s-a#e1#2')?.inputHash).not.toBe('attempt-1-hash');
    expect((result.runItems ?? []).some((entry) => entry.state === 'running')).toBe(false);
    expect(result.artifactsByNode.get('a-mid')?.partial).toBe(true);
    expect(result.artifactsByNode.get('a-mid')?.items?.map((item) => item.elementId)).toEqual([
      'e2',
      'e3',
    ]);
  });

  it('enforces the global concurrency limit for live retries (pool=1 and pool=2) (P1)', async () => {
    for (const concurrency of [1, 2]) {
      const { interpreter } = harness();
      const base = withApprovalOn(
        withExecutionMode(singleStepGraph(), 's-a', 'serial'),
        'a-mid',
      );
      const graph: GraphIR = {
        ...base,
        nodes: [
          ...base.nodes,
          artifactNode('a-w-in', JSON_SINGLE),
          stepNode('s-w', {
            inputs: [port('in', JSON_SINGLE)],
            outputs: [port('out', JSON_SINGLE)],
          }),
          artifactNode('a-w-out', JSON_SINGLE),
          stepNode('s-z1', {
            inputs: [port('in', JSON_SINGLE)],
            outputs: [port('out', JSON_SINGLE)],
          }),
          artifactNode('a-z1-out', JSON_SINGLE),
          stepNode('s-z2', {
            inputs: [port('in', JSON_SINGLE)],
            outputs: [port('out', JSON_SINGLE)],
          }),
          artifactNode('a-z2-out', JSON_SINGLE),
        ],
        edges: [
          ...base.edges,
          {
            id: 'e-w-in',
            source: 'a-w-in',
            target: 's-w',
            direction: 'artifact_to_step',
            slot: 'in',
            kind: 'data',
          },
          {
            id: 'e-w-out',
            source: 's-w',
            target: 'a-w-out',
            direction: 'step_to_artifact',
            slot: 'out',
            kind: 'data',
          },
          {
            id: 'e-z1-in',
            source: 'a-w-out',
            target: 's-z1',
            direction: 'artifact_to_step',
            slot: 'in',
            kind: 'data',
          },
          {
            id: 'e-z1-out',
            source: 's-z1',
            target: 'a-z1-out',
            direction: 'step_to_artifact',
            slot: 'out',
            kind: 'data',
          },
          {
            id: 'e-z2-in',
            source: 'a-w-out',
            target: 's-z2',
            direction: 'artifact_to_step',
            slot: 'in',
            kind: 'data',
          },
          {
            id: 'e-z2-out',
            source: 's-z2',
            target: 'a-z2-out',
            direction: 'step_to_artifact',
            slot: 'out',
            kind: 'data',
          },
        ],
      };
      const runId = `run-global-pool-${concurrency}`;
      const source = listArtifact('a-src', ['e1', 'e2', 'e3']);
      const wIn: ArtifactEnvelope = {
        artifactId: 'artifact-a-w-in',
        runId: 'seed-run',
        nodeId: 'a-w-in',
        attempt: 1,
        inputHash: 'w-in-hash',
        type: 'json',
        summary: 'w',
        storageUri: 'artifacts/w-in.json',
        sizeBytes: 1,
      };
      let releaseW!: () => void;
      const wGate = new Promise<void>((resolve) => {
        releaseW = resolve;
      });
      let releaseZ!: () => void;
      const zGate = new Promise<void>((resolve) => {
        releaseZ = resolve;
      });
      const rejectResolvers: Array<() => void> = [];
      const approvalCount = new Map<string, number>();
      const calls: string[] = [];
      const retryStarts: string[] = [];
      let zStarted = 0;
      let activeGlobal = 0;
      let maxGlobal = 0;
      let activeSerial = 0;
      let maxSerial = 0;

      const running = interpreter.run({
        runId,
        graph,
        blackboard: blackboard(),
        workspaceId: 'ws',
        seedArtifacts: new Map([
          ['a-src', source],
          ['a-w-in', wIn],
        ]),
        itemConcurrency: concurrency,
        executeNode: async (context) => {
          const stepId = context.planned.node.id;
          const itemKey = context.itemKey ?? '';
          activeGlobal += 1;
          maxGlobal = Math.max(maxGlobal, activeGlobal);
          if (stepId === 's-a') {
            activeSerial += 1;
            maxSerial = Math.max(maxSerial, activeSerial);
          }
          try {
            if (stepId === 's-a') {
              calls.push(`${itemKey}#${context.attempt}`);
              if (context.attempt === 2) {
                retryStarts.push(itemKey);
                await new Promise((resolve) => setTimeout(resolve, 10));
              } else {
                await new Promise((resolve) => setTimeout(resolve, 1));
              }
              return {
                status: 'succeeded',
                artifact: itemEnvelope(
                  context.outputArtifact.id,
                  itemKey,
                  context.planned.inputHash,
                ),
              };
            }
            if (stepId === 's-w') await wGate;
            if (stepId === 's-z1' || stepId === 's-z2') {
              zStarted += 1;
              await zGate;
            }
            const outputId = context.outputArtifact.id;
            return {
              status: 'succeeded',
              artifact: {
                artifactId: `artifact-${outputId}`,
                runId,
                nodeId: outputId,
                attempt: context.attempt,
                inputHash: context.planned.inputHash,
                type: 'json',
                summary: outputId,
                storageUri: `artifacts/${outputId}.json`,
                sizeBytes: 1,
              },
            };
          } finally {
            if (stepId === 's-a') activeSerial -= 1;
            activeGlobal -= 1;
          }
        },
        requestApproval: async (request) => {
          const itemKey = request.itemKey ?? '';
          const count = (approvalCount.get(itemKey) ?? 0) + 1;
          approvalCount.set(itemKey, count);
          if (count === 1) {
            await new Promise<void>((resolve) => {
              rejectResolvers.push(resolve);
            });
            return {
              decision: 'reject',
              actorId: 'operator',
              idempotencyKey: `reject:${itemKey}`,
              revisionInstruction: 'redo',
            };
          }
          return approveDecision(itemKey);
        },
      });

      await waitFor(() => rejectResolvers.length === 3);
      releaseW();
      await waitFor(() => zStarted >= concurrency);
      for (const release of rejectResolvers) release();
      // Let rejection callbacks enqueue their retries while all global slots are occupied.
      await new Promise((resolve) => setTimeout(resolve, 25));
      releaseZ();
      const result = await running;

      expect(result.status).toBe('succeeded');
      expect(maxGlobal).toBeLessThanOrEqual(concurrency);
      expect(maxSerial).toBe(1);
      expect(retryStarts.slice().sort()).toEqual(['e1', 'e2', 'e3']);
      expect(calls.filter((call) => call.endsWith('#2')).sort()).toEqual([
        'e1#2',
        'e2#2',
        'e3#2',
      ]);
      expect(result.artifactsByNode.get('a-mid')?.items?.map((item) => item.elementId)).toEqual([
        'e1',
        'e2',
        'e3',
      ]);
    }
  });
});

describe('issue #167 plannedTotal on node_queued', () => {
  const twenty = Array.from({ length: 20 }, (_, i) => `e${String(i)}`);

  it('stamps every item node_queued with the deduped planned total (serial, 20 planned)', async () => {
    const { interpreter, eventBus } = harness();
    const graph = singleStepGraph();
    const serialGraph: GraphIR = {
      ...graph,
      nodes: graph.nodes.map((node) =>
        node.nodeType === 'step'
          ? { ...node, itemExecutionMode: 'serial' as const }
          : node,
      ),
    };
    const result = await interpreter.run({
      runId: 'run-167-serial',
      graph: serialGraph,
      blackboard: blackboard(),
      workspaceId: 'ws',
      seedArtifacts: new Map([['a-src', listArtifact('a-src', twenty)]]),
      executeNode: succeedItems(),
    });
    expect(result.status).toBe('succeeded');
    const queued = eventBus.events.filter(
      (event) => event.kind === 'node_queued' && event.nodeId === 's-a',
    );
    expect(queued).toHaveLength(20);
    expect(
      queued.every((event) => (event.payload as { plannedTotal?: number })?.plannedTotal === 20),
    ).toBe(true);
  });

  it('stamps the trial-scoped planned total (20 source, firstN=5, serial)', async () => {
    const { interpreter, eventBus } = harness();
    const graph = singleStepGraph();
    const serialGraph: GraphIR = {
      ...graph,
      nodes: graph.nodes.map((node) =>
        node.nodeType === 'step'
          ? { ...node, itemExecutionMode: 'serial' as const }
          : node,
      ),
    };
    const result = await interpreter.run({
      runId: 'run-167-trial5',
      graph: serialGraph,
      blackboard: blackboard(),
      workspaceId: 'ws',
      seedArtifacts: new Map([['a-src', listArtifact('a-src', twenty)]]),
      trialScope: { mode: 'firstN', n: 5 },
      executeNode: succeedItems(),
    });
    expect(result.status).toBe('succeeded');
    const queued = eventBus.events.filter(
      (event) => event.kind === 'node_queued' && event.nodeId === 's-a',
    );
    // Only the 5 in-scope items are planned, and each carries that deduped total.
    expect(queued).toHaveLength(5);
    expect(
      queued.every((event) => (event.payload as { plannedTotal?: number })?.plannedTotal === 5),
    ).toBe(true);
  });

  it('reports the deduped planned total of a retry-failed replan (only the seeded item)', async () => {
    const { interpreter, eventBus } = harness();
    const source = listArtifact('a-src', ['e1', 'e2', 'e3']);
    const first = await interpreter.run({
      runId: 'run-167-retry-1',
      graph: singleStepGraph('skip_failed'),
      blackboard: blackboard(),
      workspaceId: 'ws',
      seedArtifacts: new Map([['a-src', source]]),
      executeNode: async (context) => {
        const itemKey = context.itemKey ?? '';
        if (itemKey === 'e2') return { status: 'failed', error: 'boom e2' };
        return {
          status: 'succeeded',
          artifact: itemEnvelope(context.outputArtifact.id, itemKey, context.planned.inputHash),
        };
      },
    });
    expect(first.status).toBe('succeeded');
    const seed = new Map<string, ArtifactEnvelope>([['a-src', source]]);
    for (const [key, artifact] of first.itemArtifacts ?? []) seed.set(key, artifact);
    const before = eventBus.events.length;
    const retry = await interpreter.run({
      runId: 'run-167-retry-2',
      graph: singleStepGraph('skip_failed'),
      blackboard: blackboard(),
      workspaceId: 'ws',
      seedArtifacts: seed,
      itemSeedKeys: ['e2'],
      executeNode: succeedItems(),
    });
    expect(retry.status).toBe('succeeded');
    const retryQueued = eventBus.events
      .slice(before)
      .filter((event) => event.kind === 'node_queued' && event.nodeId === 's-a');
    // Only e2 re-executes in this retry run, so the authoritative planned total is 1.
    expect(retryQueued.length).toBeGreaterThan(0);
    expect(
      retryQueued.every(
        (event) => (event.payload as { plannedTotal?: number })?.plannedTotal === 1,
      ),
    ).toBe(true);
  });

  it('keeps the deduped planned total on a same-run partial replay', async () => {
    const { interpreter, eventBus } = harness();
    const source = listArtifact('a-src', ['e1', 'e2', 'e3']);
    const runId = 'run-167-replay';

    // First pass publishes all three per-item queued events under this run.
    const first = await interpreter.run({
      runId,
      graph: singleStepGraph(),
      blackboard: blackboard(),
      workspaceId: 'ws',
      seedArtifacts: new Map([['a-src', source]]),
      executeNode: succeedItems(),
    });
    expect(first.status).toBe('succeeded');
    const firstQueued = eventBus.events.filter(
      (event) => event.kind === 'node_queued' && event.nodeId === 's-a',
    );
    expect(firstQueued).toHaveLength(3);

    // A real partial replay of the SAME run: e1/e2 were already published before the crash,
    // so the caller hands back their once-only keys. e3 still has to be emitted.
    const alreadyEmitted = new Set<string>();
    for (const event of firstQueued) {
      if (event.itemKey === 'e1' || event.itemKey === 'e2') {
        const key = onceOnlyEventKey(event.nodeId, event.attempt, event.kind, event.itemKey);
        if (key !== undefined) alreadyEmitted.add(key);
      }
    }
    expect(alreadyEmitted.size).toBe(2);

    // A durable replay rehydrates the item artifacts already produced in the first pass, so the
    // emit path re-derives the planned total instead of replaying a stored payload.
    const replaySeed = new Map<string, ArtifactEnvelope>([['a-src', source]]);
    for (const [key, artifact] of first.itemArtifacts ?? []) replaySeed.set(key, artifact);
    const before = eventBus.events.length;
    const replay = await interpreter.run({
      runId,
      startSeq: 999,
      graph: singleStepGraph(),
      blackboard: blackboard(),
      workspaceId: 'ws',
      seedArtifacts: replaySeed,
      executeNode: succeedItems(),
      alreadyEmitted,
    });
    expect(replay.status).toBe('succeeded');

    const replayedQueued = eventBus.events
      .slice(before)
      .filter((event) => event.kind === 'node_queued' && event.nodeId === 's-a');
    // The two already-published items are suppressed, leaving exactly the one item (e3) that
    // still needed to be emitted — and it carries the full deduped total of 3, never shrinking
    // to the single item it happens to emit.
    expect(replayedQueued).toHaveLength(1);
    expect(replayedQueued[0]?.itemKey).toBe('e3');
    expect((replayedQueued[0]?.payload as { plannedTotal?: number })?.plannedTotal).toBe(3);
  });
});

/**
 * Issue #191 [P0] F02: an item cache hit for a requiresApproval node must NOT be recorded as
 * `succeeded` before the operator approves it — it must park on `awaiting_approval`.
 */
describe('Issue #191 F02: per-item cache hit re-enters approval', () => {
  function repoWithCache(cache: Map<string, ArtifactEnvelope>): ReturnType<typeof createItemRepo> {
    const repo = createItemRepo();
    for (const [key, value] of cache) repo.cache.set(key, value);
    return repo;
  }

  it('records awaiting_approval (never succeeded) when the cached item needs approval', async () => {
    const graph = withApprovalOn(singleStepGraph(), 'a-mid');
    const source = listArtifact('a-src', ['e1']);

    // First pass: produce + approve, capturing the per-item artifact into a cache.
    const repo1 = createItemRepo();
    const interpreter1 = new GraphInterpreter({
      sandbox: noopSandbox,
      eventBus: createEventBus(),
      repository: repo1,
      recordArtifact: async (artifact) => {
        repo1.cache.set(artifact.inputHash, artifact);
      },
    });
    const first = await interpreter1.run({
      runId: 'run-f02',
      graph,
      blackboard: blackboard(),
      workspaceId: 'ws',
      seedArtifacts: new Map([['a-src', source]]),
      executeNode: async (context) => ({
        status: 'succeeded',
        artifact: {
          ...itemEnvelope(context.outputArtifact.id, context.itemKey ?? '', context.planned.inputHash),
          runId: 'run-f02',
        },
      }),
      requestApproval: async () => approveDecision('e1'),
    });
    // Cache every produced artifact (the host records them through `recordArtifact`).
    for (const artifact of first.itemArtifacts?.values() ?? []) {
      repo1.cache.set(artifact.inputHash, artifact);
    }
    for (const artifact of first.artifactsByNode.values()) {
      repo1.cache.set(artifact.inputHash, artifact);
    }

    // Replay the SAME run from a fresh run_items table (crash before the awaiting row was
    // written) but with the produced artifact already cached.
    const repo2 = repoWithCache(repo1.cache);
    const interpreter2 = new GraphInterpreter({
      sandbox: noopSandbox,
      eventBus: createEventBus(),
      repository: repo2,
      recordArtifact: async (artifact) => {
        repo2.cache.set(artifact.inputHash, artifact);
      },
    });
    let approvals = 0;
    let executed = 0;
    const result = await interpreter2.run({
      runId: 'run-f02',
      graph,
      blackboard: blackboard(),
      workspaceId: 'ws',
      seedArtifacts: new Map([['a-src', source]]),
      pendingApprovalArtifactIds: new Set(['a-mid']),
      executeNode: async () => {
        executed += 1;
        throw new Error('must not execute during F02 cache-hit re-entry');
      },
      requestApproval: async () => {
        approvals += 1;
        return approveDecision('e1');
      },
    });

    expect(executed).toBe(0);
    expect(approvals).toBeGreaterThanOrEqual(1);
    const rows = result.runItems?.filter((row) => row.itemKey === 'e1') ?? [];
    // Never a bare `succeeded` before approval; the item passed through awaiting/approved.
    expect(rows.some((row) => row.state === 'succeeded')).toBe(false);
    expect(rows.some((row) => row.state === 'awaiting_approval' || row.state === 'approved')).toBe(
      true,
    );
  });

  it('recovers a higher-attempt awaiting row from the seeded envelope (INV-3)', async () => {
    const graph = withApprovalOn(singleStepGraph(), 'a-mid');
    const source = listArtifact('a-src', ['e1']);
    const repo = createItemRepo();
    // A higher attempt is already parked awaiting approval on this run.
    repo.items.set('s-a#e1#2', {
      runId: 'run-f02b',
      nodeId: 's-a',
      itemKey: 'e1',
      lineageId: null,
      attempt: 2,
      state: 'awaiting_approval',
      variantHash: null,
      inputHash: 'attempt-2-hash',
      error: null,
    });
    const interpreter = new GraphInterpreter({
      sandbox: noopSandbox,
      eventBus: createEventBus(),
      repository: repo,
      recordArtifact: async (artifact) => {
        repo.cache.set(artifact.inputHash, artifact);
      },
    });
    let approvals = 0;
    const result = await interpreter.run({
      runId: 'run-f02b',
      graph,
      blackboard: blackboard(),
      workspaceId: 'ws',
      seedArtifacts: new Map<string, ArtifactEnvelope>([
        ['a-src', source],
        ['a-mid#e1', itemEnvelope('a-mid', 'e1', 'attempt-2-hash')],
      ]),
      pendingApprovalArtifactIds: new Set(['a-mid']),
      executeNode: async () => {
        throw new Error('must not re-run a parked higher attempt');
      },
      requestApproval: async () => {
        approvals += 1;
        return approveDecision('e1');
      },
    });
    expect(approvals).toBeGreaterThanOrEqual(1);
    const rows = result.runItems?.filter((row) => row.itemKey === 'e1') ?? [];
    expect(rows.some((row) => row.attempt === 1 && row.state === 'succeeded')).toBe(false);
  });
});

/**
 * Issue #191 [P0] F03: a whole-step list requiring approval must keep its downstream element
 * fan-out strictly `waiting` until the operator approves — no fan-out task may execute first.
 */
describe('Issue #191 F03: mixed graph gates downstream fanout on whole-step approval', () => {
  function mixedGraph(): GraphIR {
    const nodes: GraphNode[] = [
      artifactNode('a-src', JSON_LIST),
      stepNode('s-collect'),
      { ...artifactNode('a-list', JSON_LIST), requiresApproval: true } as GraphNode,
      stepNode('s-fan'),
      artifactNode('a-out', JSON_LIST),
    ];
    const edges: BipartiteEdge[] = [
      {
        id: 'e-src-collect',
        source: 'a-src',
        target: 's-collect',
        direction: 'artifact_to_step',
        slot: 'src',
        kind: 'data',
      },
      {
        id: 'e-collect-list',
        source: 's-collect',
        target: 'a-list',
        direction: 'step_to_artifact',
        slot: 'list',
        kind: 'data',
      },
      {
        id: 'e-list-fan',
        source: 'a-list',
        target: 's-fan',
        direction: 'artifact_to_step',
        slot: 'item',
        kind: 'data',
        fanout: 'element',
      },
      {
        id: 'e-fan-out',
        source: 's-fan',
        target: 'a-out',
        direction: 'step_to_artifact',
        slot: 'out',
        kind: 'data',
      },
    ];
    return { graphId: 'g-f03', version: 1, nodes, edges, blackboardSchemaVersion: 1 };
  }

  it('does not run the downstream fanout until the whole-step list is approved', async () => {
    const repo = createItemRepo();
    const interpreter = new GraphInterpreter({
      sandbox: noopSandbox,
      eventBus: createEventBus(),
      repository: repo,
      recordArtifact: async (artifact) => {
        repo.cache.set(artifact.inputHash, artifact);
      },
    });
    const graph = mixedGraph();
    const src = listArtifact('a-src', ['e1', 'e2']);
    // The whole-step list was produced before the crash and reconstructed from storage.
    const list = listArtifact('a-list', ['e1', 'e2'], 'list-hash');
    let releaseApproval!: () => void;
    const approvalGate = new Promise<void>((resolve) => {
      releaseApproval = resolve;
    });
    let approvalStarted = false;
    const fanCalls: string[] = [];

    const runPromise = interpreter.run({
      runId: 'run-f03',
      graph,
      blackboard: blackboard(),
      workspaceId: 'ws',
      seedArtifacts: new Map<string, ArtifactEnvelope>([
        ['a-src', src],
        ['a-list', list],
      ]),
      pendingApprovalArtifactIds: new Set(['a-list']),
      itemConcurrency: 4,
      executeNode: async (context) => {
        if (context.planned.node.id === 's-fan') {
          fanCalls.push(context.itemKey ?? '');
          return {
            status: 'succeeded',
            artifact: itemEnvelope(
              context.outputArtifact.id,
              context.itemKey ?? '',
              context.planned.inputHash,
            ),
          };
        }
        // s-collect: re-produce the list.
        return {
          status: 'succeeded',
          artifact: {
            ...listArtifact('a-list', ['e1', 'e2'], context.planned.inputHash),
            runId: 'run-f03',
          },
        };
      },
      requestApproval: async (request) => {
        if (request.nodeId === 'a-list') {
          approvalStarted = true;
          await approvalGate;
        }
        return approveDecision(request.itemKey ?? '');
      },
    });

    await waitFor(() => approvalStarted);
    // Give the scheduler several turns; while gated the fan-out must never execute.
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(fanCalls).toHaveLength(0);

    releaseApproval();
    const result = await runPromise;
    expect(result.status).toBe('succeeded');
    expect(fanCalls.length).toBeGreaterThan(0);
  });
});

/**
 * Issue #191 [P0] S3: a live whole-step list whose `artifact_ready` publish is slow must not let
 * a concurrently-completing sibling release the downstream element fan-out before approval. This
 * reproduces the reviewer's measured 80ms-publish / 20ms-sibling race.
 */
describe('Issue #191 S3: live whole-step publish cannot let a sibling release downstream', () => {
  function liveGraph(): GraphIR {
    const nodes: GraphNode[] = [
      artifactNode('a-src', JSON_LIST),
      stepNode('s-collect', { inputs: [port('src', JSON_LIST)], outputs: [port('list', JSON_LIST)] }),
      { ...artifactNode('a-list', JSON_LIST), requiresApproval: true } as GraphNode,
      stepNode('s-other', { inputs: [port('src', JSON_LIST)], outputs: [port('out', JSON_LIST)] }),
      artifactNode('a-other', JSON_LIST),
      stepNode('s-fan', { inputs: [port('item', JSON_SINGLE)], outputs: [port('out', JSON_LIST)] }),
      artifactNode('a-out', JSON_LIST),
    ];
    const edges: BipartiteEdge[] = [
      { id: 'e-src-collect', source: 'a-src', target: 's-collect', direction: 'artifact_to_step', slot: 'src', kind: 'data' },
      { id: 'e-collect-list', source: 's-collect', target: 'a-list', direction: 'step_to_artifact', slot: 'list', kind: 'data' },
      { id: 'e-src-other', source: 'a-src', target: 's-other', direction: 'artifact_to_step', slot: 'src', kind: 'data' },
      { id: 'e-other-out', source: 's-other', target: 'a-other', direction: 'step_to_artifact', slot: 'out', kind: 'data' },
      { id: 'e-list-fan', source: 'a-list', target: 's-fan', direction: 'artifact_to_step', slot: 'item', kind: 'data', fanout: 'element' },
      { id: 'e-fan-out', source: 's-fan', target: 'a-out', direction: 'step_to_artifact', slot: 'out', kind: 'data' },
    ];
    return { graphId: 'g-s3', version: 1, nodes, edges, blackboardSchemaVersion: 1 };
  }

  it('keeps the fan-out at zero while the gated list is still publishing', async () => {
    const repo = createItemRepo();
    const baseBus = createEventBus();
    // Delay the gated list's `artifact_ready` publish to force a scheduler turn mid-publish.
    const slowBus: EventBusPort & { events: CanvasStreamEvent[] } = {
      events: baseBus.events,
      async publish(runId, event) {
        if (event.kind === 'artifact_ready' && event.nodeId === 'a-list') {
          await new Promise((resolve) => setTimeout(resolve, 80));
        }
        return baseBus.publish(runId, event);
      },
      replayAfterSeq: baseBus.replayAfterSeq,
      subscribe: baseBus.subscribe,
    };
    const interpreter = new GraphInterpreter({
      sandbox: noopSandbox,
      eventBus: slowBus,
      repository: repo,
      recordArtifact: async (artifact) => {
        repo.cache.set(artifact.inputHash, artifact);
      },
    });
    const graph = liveGraph();
    const src = listArtifact('a-src', ['e1', 'e2']);
    let releaseApproval!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseApproval = resolve;
    });
    let approvalStarted = false;
    const fanCalls: string[] = [];

    const runPromise = interpreter.run({
      runId: 'run-s3',
      graph,
      blackboard: blackboard(),
      workspaceId: 'ws',
      seedArtifacts: new Map<string, ArtifactEnvelope>([['a-src', src]]),
      itemConcurrency: 4,
      executeNode: async (context) => {
        const id = context.planned.node.id;
        if (id === 's-fan') {
          fanCalls.push(context.itemKey ?? '');
          return { status: 'succeeded', artifact: itemEnvelope('a-out', context.itemKey ?? '', context.planned.inputHash) };
        }
        if (id === 's-other') {
          // Independent sibling that finishes quickly, waking the scheduler mid-publish.
          await new Promise((resolve) => setTimeout(resolve, 20));
          return { status: 'succeeded', artifact: { ...listArtifact('a-other', ['x'], context.planned.inputHash) } };
        }
        // s-collect
        return { status: 'succeeded', artifact: { ...listArtifact('a-list', ['e1', 'e2'], context.planned.inputHash), runId: 'run-s3' } };
      },
      requestApproval: async (request) => {
        if (request.nodeId === 'a-list') {
          approvalStarted = true;
          await gate;
        }
        return { decision: 'approve', actorId: 'op', idempotencyKey: `approve:${request.nodeId}` };
      },
    });

    await waitFor(() => approvalStarted, 3000);
    // While the gated list is publishing/parked, give the scheduler several turns.
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(fanCalls).toHaveLength(0);

    releaseApproval();
    const result = await runPromise;
    expect(result.status).toBe('succeeded');
    expect(fanCalls.length).toBeGreaterThan(0);
  }, 10_000);
});

/**
 * Issue #191 [P1] S8: a per-item approval must NOT pollute the whole-step gate. After the items of
 * `a-mid` are approved, the downstream WHOLE-step `s-b` must run and produce `a-out` — not be
 * skipped with a false success.
 */
describe('Issue #191 S8: per-item approval does not gate the whole-step consumer', () => {
  function perItemToWholeGraph(): GraphIR {
    const nodes: GraphNode[] = [
      artifactNode('a-src', JSON_LIST),
      stepNode('s-a', { inputs: [port('item', JSON_SINGLE)], outputs: [port('out', JSON_LIST)] }),
      { ...artifactNode('a-mid', JSON_LIST), requiresApproval: true } as GraphNode,
      stepNode('s-b', { inputs: [port('src', JSON_LIST)], outputs: [port('out', JSON_LIST)] }),
      artifactNode('a-out', JSON_LIST),
    ];
    const edges: BipartiteEdge[] = [
      { id: 'e-src-a', source: 'a-src', target: 's-a', direction: 'artifact_to_step', slot: 'item', kind: 'data', fanout: 'element' },
      { id: 'e-a-mid', source: 's-a', target: 'a-mid', direction: 'step_to_artifact', slot: 'out', kind: 'data' },
      { id: 'e-mid-b', source: 'a-mid', target: 's-b', direction: 'artifact_to_step', slot: 'src', kind: 'data' },
      { id: 'e-b-out', source: 's-b', target: 'a-out', direction: 'step_to_artifact', slot: 'out', kind: 'data' },
    ];
    return { graphId: 'g-s8', version: 1, nodes, edges, blackboardSchemaVersion: 1 };
  }

  it('runs the whole-step consumer after the per-item producer is approved', async () => {
    const repo = createItemRepo();
    const interpreter = new GraphInterpreter({
      sandbox: noopSandbox,
      eventBus: createEventBus(),
      repository: repo,
      recordArtifact: async (artifact) => {
        repo.cache.set(artifact.inputHash, artifact);
      },
    });
    const graph = perItemToWholeGraph();
    const src = listArtifact('a-src', ['e1', 'e2']);
    const calls: string[] = [];
    const result = await interpreter.run({
      runId: 'run-s8',
      graph,
      blackboard: blackboard(),
      workspaceId: 'ws',
      seedArtifacts: new Map<string, ArtifactEnvelope>([['a-src', src]]),
      itemConcurrency: 2,
      executeNode: async (context) => {
        const id = context.planned.node.id;
        calls.push(`${id}#${context.itemKey ?? ''}`);
        if (id === 's-b') {
          return { status: 'succeeded', artifact: { ...listArtifact('a-out', ['e1', 'e2'], context.planned.inputHash) } };
        }
        return { status: 'succeeded', artifact: itemEnvelope('a-mid', context.itemKey ?? '', context.planned.inputHash) };
      },
      requestApproval: async (request) => ({
        decision: 'approve',
        actorId: 'op',
        idempotencyKey: `approve:${request.itemKey ?? ''}`,
      }),
    });
    expect(result.status).toBe('succeeded');
    expect(calls.some((c) => c === 's-b#')).toBe(true);
    expect(result.artifactsByNode.get('a-out')).toBeDefined();
  }, 10_000);
});

/**
 * Issue #191 [P1] S10: a per-item replay that crashed after recording `awaiting_approval` (or after
 * writing the artifact) but before publishing its events re-publishes the MISSING `artifact_ready`
 * and `checkpoint_waiting` idempotently, using THIS run's attempt.
 */
describe('Issue #191 S10: parked per-item replay heals missing ready/waiting events', () => {
  it('re-emits artifact_ready and checkpoint_waiting for a parked item', async () => {
    const graph = withApprovalOn(singleStepGraph(), 'a-mid');
    const source = listArtifact('a-src', ['e1']);
    const repo = createItemRepo();
    // Crash window: awaiting_approval recorded, but neither event reached the durable log
    // (alreadyEmitted is empty), and no run has re-run the item yet.
    repo.items.set('s-a#e1#1', {
      runId: 'run-s10',
      nodeId: 's-a',
      itemKey: 'e1',
      lineageId: null,
      attempt: 1,
      state: 'awaiting_approval',
      variantHash: null,
      inputHash: 'h-s10',
      error: null,
    });
    const bus = createEventBus();
    const interpreter = new GraphInterpreter({
      sandbox: noopSandbox,
      eventBus: bus,
      repository: repo,
      recordArtifact: async (artifact) => {
        repo.cache.set(artifact.inputHash, artifact);
      },
    });
    const result = await interpreter.run({
      runId: 'run-s10',
      graph,
      blackboard: blackboard(),
      workspaceId: 'ws',
      seedArtifacts: new Map<string, ArtifactEnvelope>([
        ['a-src', source],
        ['a-mid#e1', itemEnvelope('a-mid', 'e1', 'h-s10')],
      ]),
      alreadyEmitted: new Set<string>(),
      executeNode: async () => {
        throw new Error('a parked item must not re-execute');
      },
      requestApproval: async () => approveDecision('e1'),
    });
    expect(result.status).toBe('succeeded');
    const ready = bus.events.filter(
      (e) => e.kind === 'artifact_ready' && e.nodeId === 'a-mid' && e.itemKey === 'e1',
    );
    const waiting = bus.events.filter(
      (e) => e.kind === 'checkpoint_waiting' && e.nodeId === 'a-mid' && e.itemKey === 'e1',
    );
    expect(ready).toHaveLength(1);
    expect(waiting).toHaveLength(1);
    // Attempt is THIS run's (1), never a source row's.
    expect(ready[0]?.attempt).toBe(1);
  }, 10_000);
});

/**
 * Issue #191 [P0] S9: a MIXED graph (element fanout forces the item pipeline, plus a
 * whole-step branch selection handled by `runWholeTask`) hitting a cached `requiresApproval`
 * selection must fail closed on a corrupt `branch_select` (missing chosen branch) — never
 * silently succeed and feed the fanout both branches.
 */
describe('Issue #191 S9: mixed-graph cache hit with corrupt branch_select fails closed', () => {
  function mixedBranchGraph(): GraphIR {
    const nodes: GraphNode[] = [
      artifactNode('a-topic', JSON_SINGLE),
      stepNode('s-brief', {
        inputs: [port('topic', JSON_SINGLE)],
        outputs: [port('out', JSON_SINGLE)],
      }),
      artifactNode('a-brief', JSON_SINGLE),
      stepNode('s-va', {
        inputs: [port('brief', JSON_SINGLE)],
        outputs: [port('out', JSON_SINGLE)],
      }),
      stepNode('s-vb', {
        inputs: [port('brief', JSON_SINGLE)],
        outputs: [port('out', JSON_SINGLE)],
      }),
      artifactNode('a-va', JSON_SINGLE),
      artifactNode('a-vb', JSON_SINGLE),
      stepNode('s-pick', {
        inputs: [port('candidateA', JSON_SINGLE), port('candidateB', JSON_SINGLE)],
        outputs: [port('out', JSON_SINGLE)],
      }),
      { ...artifactNode('a-selection', JSON_SINGLE), requiresApproval: true } as GraphNode,
      stepNode('s-fan', {
        inputs: [port('item', JSON_SINGLE)],
        outputs: [port('out', JSON_LIST)],
      }),
      artifactNode('a-out', JSON_LIST),
    ];
    const edges: BipartiteEdge[] = [
      { id: 'e-topic', source: 'a-topic', target: 's-brief', direction: 'artifact_to_step', slot: 'topic', kind: 'data' },
      { id: 'e-brief', source: 's-brief', target: 'a-brief', direction: 'step_to_artifact', slot: 'out', kind: 'data' },
      { id: 'e-brief-va', source: 'a-brief', target: 's-va', direction: 'artifact_to_step', slot: 'brief', kind: 'data' },
      { id: 'e-brief-vb', source: 'a-brief', target: 's-vb', direction: 'artifact_to_step', slot: 'brief', kind: 'data' },
      { id: 'e-va', source: 's-va', target: 'a-va', direction: 'step_to_artifact', slot: 'out', kind: 'data' },
      { id: 'e-vb', source: 's-vb', target: 'a-vb', direction: 'step_to_artifact', slot: 'out', kind: 'data' },
      { id: 'e-pick-a', source: 'a-va', target: 's-pick', direction: 'artifact_to_step', slot: 'candidateA', kind: 'data' },
      { id: 'e-pick-b', source: 'a-vb', target: 's-pick', direction: 'artifact_to_step', slot: 'candidateB', kind: 'data' },
      { id: 'e-selection', source: 's-pick', target: 'a-selection', direction: 'step_to_artifact', slot: 'out', kind: 'data' },
      { id: 'e-branch-a', source: 's-pick', target: 'a-va', direction: 'step_to_artifact', slot: 'choice', kind: 'branch' },
      { id: 'e-branch-b', source: 's-pick', target: 'a-vb', direction: 'step_to_artifact', slot: 'choice', kind: 'branch' },
      { id: 'e-fan', source: 'a-selection', target: 's-fan', direction: 'artifact_to_step', slot: 'item', kind: 'data', fanout: 'element' },
      { id: 'e-out', source: 's-fan', target: 'a-out', direction: 'step_to_artifact', slot: 'out', kind: 'data' },
    ];
    return { graphId: 'g-s9-mixed', version: 1, blackboardSchemaVersion: 1, nodes, edges };
  }

  it('never runs the downstream fanout or reports success on a corrupt cached branch_select', async () => {
    const repo = createItemRepo();
    const interpreter = new GraphInterpreter({
      sandbox: noopSandbox,
      eventBus: createEventBus(),
      repository: repo,
      recordArtifact: async (artifact) => {
        repo.cache.set(artifact.inputHash, artifact);
      },
    });
    const graph = mixedBranchGraph();
    const topic: ArtifactEnvelope = {
      artifactId: 'entry-topic',
      runId: 'seed-run',
      nodeId: 'a-topic',
      attempt: 1,
      inputHash: 'topic-hash',
      type: 'json',
      summary: 'topic',
      storageUri: 'artifacts/topic.json',
      sizeBytes: 3,
    };
    const first = await interpreter.run({
      runId: 'run-s9-a',
      graph,
      blackboard: blackboard(),
      workspaceId: 'ws',
      seedArtifacts: new Map([['a-topic', topic]]),
      executeNode: async (context) => ({
        status: 'succeeded',
        artifact: {
          ...itemEnvelope(context.planned.node.id, context.itemKey ?? '', context.planned.inputHash),
          nodeId: context.planned.node.id,
          runId: 'run-s9-a',
        },
      }),
      requestApproval: async () => ({
        decision: 'branch_select',
        selectedBranchNodeId: 'a-va',
        actorId: 'operator',
        idempotencyKey: 'ik-s9-a',
      }),
    });
    for (const [nodeId, artifact] of first.artifactsByNode) {
      if (nodeId.includes('a-out')) continue; // keep the fanout output uncached
      repo.cache.set(artifact.inputHash, artifact);
    }

    const executed: string[] = [];
    const second = await interpreter.run({
      runId: 'run-s9-b',
      graph,
      blackboard: blackboard(),
      workspaceId: 'ws',
      seedArtifacts: new Map([['a-topic', topic]]),
      // Host gates the cached selection whose durable branch decision is corrupt.
      pendingApprovalArtifactIds: new Set(['a-selection']),
      executeNode: async (context) => {
        executed.push(context.planned.node.id);
        return {
          status: 'succeeded',
          artifact: {
            ...itemEnvelope(context.planned.node.id, context.itemKey ?? '', context.planned.inputHash),
            nodeId: context.planned.node.id,
            runId: 'run-s9-b',
          },
        };
      },
      // Corrupt historical decision: branch_select with no chosen branch.
      requestApproval: async () => ({
        decision: 'branch_select',
        actorId: 'operator',
        idempotencyKey: 'ik-s9-b-corrupt',
      }),
    });
    expect(second.status).toBe('failed');
    expect(second.errors.some((entry) => /branch_select/i.test(entry.error))).toBe(true);
    expect(executed).not.toContain('s-fan');
    expect(second.artifactsByNode.get('a-out')).toBeUndefined();
  }, 10_000);
});
