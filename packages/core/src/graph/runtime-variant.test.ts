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
  RuntimeVariantOverride,
  SandboxPort,
  SkillVariantOverride,
  StepNode,
} from '../index.js';
import { skillVariantHash } from './input-hash.js';
import { GraphInterpreter } from './interpreter.js';

/**
 * Issue #52 stage B (strategy B): a queued item inherits the newest applied variant at its own
 * start and an item already running keeps the variant it locked — exercised through the real
 * item pipeline so the claim is about the scheduler, not about a helper.
 */

const JSON_SINGLE: DataTypeSpec = { media: 'json', cardinality: 'single' };
const JSON_LIST: DataTypeSpec = { media: 'json', cardinality: 'list', elementType: JSON_SINGLE };

function port(slot: string, dataType: DataTypeSpec): PortSpec {
  return { slot, label: slot, required: true, dataType };
}

function artifactNode(id: string, dataType: DataTypeSpec): ArtifactNode {
  return { id, nodeType: 'artifact', label: id, dataType };
}

function stepNode(id: string): StepNode {
  return {
    id,
    nodeType: 'step',
    label: id,
    kind: 'skill',
    executionTier: 'fast',
    skillRef: { skillId: `skill-${id}`, skillVersion: '1.0.0' },
    inputs: [port('item', JSON_SINGLE)],
    outputs: [port('out', JSON_LIST)],
    config: {},
  };
}

function graph(): GraphIR {
  const nodes: GraphNode[] = [
    artifactNode('a-src', JSON_LIST),
    stepNode('s-a'),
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
  return { graphId: 'g-inherit', version: 1, nodes, edges, blackboardSchemaVersion: 1 };
}

function sourceList(elementIds: string[]): ArtifactEnvelope {
  const items: ArtifactItem[] = elementIds.map((elementId) => ({
    elementId,
    title: elementId,
    inline: { elementId, content: `content-${elementId}` },
  }));
  return {
    artifactId: 'artifact-a-src',
    runId: 'seed-run',
    nodeId: 'a-src',
    attempt: 1,
    inputHash: 'src-hash',
    type: 'json',
    summary: `${String(elementIds.length)} items`,
    storageUri: 'artifacts/a-src.json',
    sizeBytes: 10,
    items,
  };
}

function itemEnvelope(nodeId: string, itemKey: string, inputHash: string): ArtifactEnvelope {
  return {
    artifactId: `item-${nodeId}-${itemKey}`,
    runId: 'run-inherit',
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

function createRepo(): RepositoryPort & {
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
      items.set(`${params.nodeId}#${params.itemKey}#${String(params.attempt)}`, {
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

const noopSandbox: SandboxPort = {
  async dispatchSkillJob() {
    return { jobId: 'unused' };
  },
  async steerRunningJob() {},
  async abortJob() {},
  async killJob() {},
};

function createEventBus(): EventBusPort {
  const events: CanvasStreamEvent[] = [];
  return {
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

const VARIANT: SkillVariantOverride = {
  baseSkillId: 'skill-s-a',
  baseSkillVersion: '1.0.0',
  variantId: 's-a-variant',
  skillMarkdown: 'EVOLVED',
  scripts: { 'helper.mjs': "process.stdout.write('evolved');" },
  inputs: [port('item', JSON_SINGLE)],
  outputs: [port('out', JSON_LIST)],
};
const VARIANT_HASH = skillVariantHash(VARIANT);

function harness(repository: ReturnType<typeof createRepo>) {
  return new GraphInterpreter({
    sandbox: noopSandbox,
    eventBus: createEventBus(),
    repository,
    recordArtifact: async (artifact) => {
      repository.cache.set(artifact.inputHash, artifact);
    },
  });
}

describe('runtime hot inheritance', () => {
  it('gives a queued item the variant that landed while another item was running', async () => {
    const repository = createRepo();
    const interpreter = harness(repository);
    let overrideAvailable = false;
    const resolverCalls: string[] = [];
    const seen: string[] = [];

    const executeNode: NodeExecutor = async (context) => {
      const itemKey = context.itemKey ?? '';
      const markdown = context.planned.node.skillRef?.variant?.skillMarkdown ?? 'snapshot';
      seen.push(`${itemKey}:${markdown}`);
      // The first item is already running when the evolution lands; the remaining items are
      // still queued and must pick the new version up when their own turn starts.
      if (itemKey === 'e1') overrideAvailable = true;
      return {
        status: 'succeeded',
        artifact: itemEnvelope(context.outputArtifact.id, itemKey, context.planned.inputHash),
      };
    };

    const result = await interpreter.run({
      runId: 'run-inherit-1',
      graph: graph(),
      blackboard: blackboard(),
      workspaceId: 'ws',
      seedArtifacts: new Map([['a-src', sourceList(['e1', 'e2', 'e3'])]]),
      itemConcurrency: 1,
      executeNode,
      resolveVariantOverride: async (runId, nodeId) => {
        resolverCalls.push(`${runId}/${nodeId}`);
        if (!overrideAvailable || nodeId !== 's-a') return null;
        return { variantHash: VARIANT_HASH, variant: VARIANT } satisfies RuntimeVariantOverride;
      },
    });

    expect(result.status).toBe('succeeded');
    expect(seen).toEqual(['e1:snapshot', 'e2:EVOLVED', 'e3:EVOLVED']);
    // One resolver read per item start, and never a second read for a running item.
    expect(resolverCalls).toEqual(['run-inherit-1/s-a', 'run-inherit-1/s-a', 'run-inherit-1/s-a']);

    const e1 = repository.items.get('s-a#e1#1');
    const e2 = repository.items.get('s-a#e2#1');
    const e3 = repository.items.get('s-a#e3#1');
    // The in-flight item keeps the snapshot variant (it had none), the queued items record the
    // inherited variant hash — the same number a cache lookup and the drawer read.
    expect(e1?.variantHash).toBeNull();
    expect(e2?.variantHash).toBe(VARIANT_HASH);
    expect(e3?.variantHash).toBe(VARIANT_HASH);
    // Independent cache keys: the inherited body is not served the old version's bytes.
    expect(new Set([e1?.inputHash, e2?.inputHash, e3?.inputHash]).size).toBe(3);
  });

  it('hashes an inherited variant apart from the snapshot so the cache cannot cross', async () => {
    const runOnce = async (runId: string, withOverride: boolean) => {
      const repository = createRepo();
      const interpreter = harness(repository);
      const result = await interpreter.run({
        runId,
        graph: graph(),
        blackboard: blackboard(),
        workspaceId: 'ws',
        seedArtifacts: new Map([['a-src', sourceList(['e1'])]]),
        executeNode: async (context) => ({
          status: 'succeeded',
          artifact: itemEnvelope(
            context.outputArtifact.id,
            context.itemKey ?? '',
            context.planned.inputHash,
          ),
        }),
        ...(withOverride
          ? {
              resolveVariantOverride: async (): Promise<RuntimeVariantOverride> => ({
                variantHash: VARIANT_HASH,
                variant: VARIANT,
              }),
            }
          : {}),
      });
      return {
        inputHash: repository.items.get('s-a#e1#1')?.inputHash,
        executed: result.executed,
      };
    };

    const plain = await runOnce('run-inherit-snapshot', false);
    const inherited = await runOnce('run-inherit-variant', true);
    expect(plain.executed).toEqual(['s-a#e1']);
    expect(inherited.executed).toEqual(['s-a#e1']);
    expect(plain.inputHash).not.toBe(inherited.inputHash);
  });
});
