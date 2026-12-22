import type {
  ApprovalPayload,
  ArtifactEnvelope,
  ArtifactNode,
  BipartiteEdge,
  BlackboardSnapshot,
  CanvasStreamEvent,
  DispatchSkillJobParams,
  GraphIR,
  NodeBudget,
  SendSandboxResultParams,
  StepNode,
  TriggerRunParams,
  UsageReport,
} from '@secondloop/core';

/**
 * A plainly synthetic credential the suite injects into the adapter under test.
 * The gateway must never copy it into a sandbox proxy token, so the suite asserts
 * on this exact substring. It is assembled at runtime so no secret scanner (or
 * placeholder interpolator) mistakes the fixture for a real key.
 */
export const FAKE_UPSTREAM_API_KEY = [
  'sk',
  'fixture',
  'adapter',
  'contracts',
  'not',
  'a',
  'real',
  'key',
].join('-');

/** Deterministic 64-hex digest so fixtures look like real content hashes. */
export function contentDigest(seed: string): string {
  const lanes = [
    0x811c9dc5, 0x01000193, 0x9e3779b9, 0x85ebca6b, 0xc2b2ae35, 0x27d4eb2f, 0x165667b1, 0x9e3779b1,
  ];
  const parts: string[] = [];
  for (let lane = 0; lane < lanes.length; lane += 1) {
    let hash = lanes[lane] ?? 0;
    for (let index = 0; index < seed.length; index += 1) {
      hash = Math.imul(hash ^ seed.charCodeAt(index), 0x01000193) >>> 0;
    }
    hash = Math.imul(hash ^ lane, 0x85ebca6b) >>> 0;
    parts.push(hash.toString(16).padStart(8, '0'));
  }
  return parts.join('');
}

export function makeNodeBudget(overrides: Partial<NodeBudget> = {}): NodeBudget {
  return { maxTokens: 8192, ...overrides };
}

export function makeStepNode(id: string, overrides: Partial<StepNode> = {}): StepNode {
  return {
    id,
    nodeType: 'step',
    label: `Step ${id}`,
    kind: 'skill',
    executionTier: 'agentic',
    skillRef: { skillId: `skill-${id}`, skillVersion: '1.0.0' },
    inputs: [{ slot: 'in', label: 'In', required: true, dataType: { media: 'markdown', cardinality: 'single' } }],
    outputs: [{ slot: 'out', label: 'Out', required: true, dataType: { media: 'markdown', cardinality: 'single' } }],
    config: {},
    budget: makeNodeBudget(),
    ...overrides,
  };
}

export function makeArtifactNode(id: string, overrides: Partial<ArtifactNode> = {}): ArtifactNode {
  return {
    id,
    nodeType: 'artifact',
    label: `Artifact ${id}`,
    dataType: { media: 'markdown', cardinality: 'single' },
    ...overrides,
  };
}

export function makeBipartiteEdge(
  id: string,
  source: string,
  target: string,
  overrides: Partial<BipartiteEdge> = {},
): BipartiteEdge {
  const direction = overrides.direction ?? 'artifact_to_step';
  return {
    id,
    source,
    target,
    direction,
    slot: direction === 'artifact_to_step' ? 'in' : 'out',
    kind: 'data',
    ...overrides,
  };
}

/**
 * The smallest well-formed bipartite graph: entry artifact -> step -> produced artifact.
 *
 * A single-node graph cannot satisfy the contract (`validateGraph` requires at least one
 * entry artifact and no orphan step), so the fixture is the minimal three-node shape.
 */
export function makeGraphIR(overrides: Partial<GraphIR> = {}): GraphIR {
  return {
    graphId: 'graph-adapter-tests',
    version: 1,
    nodes: [makeArtifactNode('artifact-a'), makeStepNode('step-1'), makeArtifactNode('artifact-b')],
    edges: [
      makeBipartiteEdge('edge-a-1', 'artifact-a', 'step-1'),
      makeBipartiteEdge('edge-1-b', 'step-1', 'artifact-b', { direction: 'step_to_artifact' }),
    ],
    blackboardSchemaVersion: 1,
    ...overrides,
  };
}

export function makeBlackboardSnapshot(
  overrides: Partial<BlackboardSnapshot> = {},
): BlackboardSnapshot {
  return {
    version: 1,
    contentHash: contentDigest('blackboard-adapter-tests'),
    entries: { topic: 'adapter contract', tone: 'neutral' },
    assetUris: {},
    ...overrides,
  };
}

export function makeArtifactEnvelope(overrides: Partial<ArtifactEnvelope> = {}): ArtifactEnvelope {
  const artifactId = overrides.artifactId ?? 'artifact-adapter-tests';
  return {
    artifactId,
    runId: 'run-adapter-tests',
    nodeId: 'node-a',
    attempt: 1,
    inputHash: contentDigest(artifactId),
    type: 'markdown',
    summary: `summary for ${artifactId}`,
    storageUri: `artifacts/${artifactId}.md`,
    sizeBytes: 128,
    ...overrides,
  };
}

export function makeApprovalPayload(overrides: Partial<ApprovalPayload> = {}): ApprovalPayload {
  return {
    decision: 'approve',
    actorId: 'actor-adapter-tests',
    idempotencyKey: 'idem-approval-adapter-tests',
    ...overrides,
  };
}

export function makeUsageReport(overrides: Partial<UsageReport> = {}): UsageReport {
  return {
    promptTokens: 120,
    completionTokens: 48,
    sandboxSeconds: 0,
    modelCalls: 1,
    estimatedCostUsdMicros: 1500,
    ...overrides,
  };
}

export function makeCanvasStreamEvent(
  overrides: Partial<CanvasStreamEvent> = {},
): CanvasStreamEvent {
  return {
    runId: 'run-adapter-tests',
    nodeId: 'node-a',
    attempt: 1,
    seq: 1,
    ts: 1767225600000,
    kind: 'assistant_delta',
    payload: { delta: 'hello' },
    ...overrides,
  };
}

/**
 * Event-only trigger fields (`scope`, `revisionInstruction`, `forceExecuteNodeIds`, ...)
 * default to absent; pass them via `overrides` when a test exercises their passthrough.
 */
export function makeTriggerRunParams(overrides: Partial<TriggerRunParams> = {}): TriggerRunParams {
  return {
    runId: 'run-adapter-tests',
    graphSnapshot: makeGraphIR(),
    blackboardSnapshot: makeBlackboardSnapshot(),
    startNodeIds: ['node-a'],
    ...overrides,
  };
}

export function makeSendSandboxResultParams(
  overrides: Partial<SendSandboxResultParams> = {},
): SendSandboxResultParams {
  return {
    runId: 'run-adapter-tests',
    nodeId: 'node-a',
    attempt: 1,
    idempotencyKey: 'idem-sandbox-result-adapter-tests',
    status: 'succeeded',
    artifacts: [makeArtifactEnvelope()],
    usage: makeUsageReport({ sandboxSeconds: 12 }),
    ...overrides,
  };
}

export function makeDispatchSkillJobParams(
  overrides: Partial<DispatchSkillJobParams> = {},
): DispatchSkillJobParams {
  return {
    runId: 'run-adapter-tests',
    nodeId: 'node-a',
    attempt: 1,
    skillUri: 'skill://adapter-tests/echo',
    upstream: [{ slot: 'in', artifact: makeArtifactEnvelope() }],
    blackboardSnapshot: makeBlackboardSnapshot(),
    budget: makeNodeBudget(),
    // Synthetic stand-ins: never real credentials, assembled to dodge secret scanners.
    llmProxyToken: ['fixture', 'proxy', 'handle'].join('-'),
    callbackUrl: 'http://127.0.0.1:9/adapter-tests/callback',
    callbackSecret: ['fixture', 'callback', 'signing'].join('-'),
    lifecycleMode: 'ephemeral',
    ...overrides,
  };
}
