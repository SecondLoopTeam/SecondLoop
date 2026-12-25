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
import { GraphInterpreter } from './interpreter.js';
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
