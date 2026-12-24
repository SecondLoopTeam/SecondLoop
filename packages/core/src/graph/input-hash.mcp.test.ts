import { describe, expect, it } from 'vitest';
import type {
  ArtifactEnvelope,
  GraphIR,
  PortSpec,
  SkillVariantOverride,
  StepNode,
} from '../contracts/graph.js';
import { computeInputHash, stepSourceIdentity } from './input-hash.js';
import { planExecution } from './plan.js';

/**
 * Issue #89 WP2: `stepSourceIdentity` + `mcpBinding` cache-invalidation coverage, plus the
 * regression that a graph without MCP steps keeps a byte-identical hash.
 */

function mcpStep(id: string, overrides: Partial<StepNode> = {}, mcpBinding?: unknown): StepNode {
  const inputs: PortSpec[] = [
    { slot: 'in', label: 'In', required: true, dataType: { media: 'json', cardinality: 'single' } },
  ];
  const outputs: PortSpec[] = [
    { slot: 'out', label: 'Out', required: true, dataType: { media: 'json', cardinality: 'single' } },
  ];
  const step: StepNode = {
    id,
    nodeType: 'step',
    label: id,
    kind: 'mcp',
    executionTier: 'fast',
    inputs,
    outputs,
    config: {},
    mcp: { serverId: 'srv', toolName: 'list', arguments: { q: 'x' } },
    ...overrides,
  };
  if (mcpBinding !== undefined) {
    (step as StepNode & { mcpBinding?: unknown }).mcpBinding = mcpBinding;
  }
  return step;
}

function artifact(id: string) {
  return {
    id,
    nodeType: 'artifact' as const,
    label: id,
    dataType: { media: 'json' as const, cardinality: 'single' as const },
  };
}

function envelope(nodeId: string): ArtifactEnvelope {
  return {
    artifactId: `artifact-${nodeId}`,
    runId: 'run-1',
    nodeId,
    attempt: 1,
    inputHash: `up-${nodeId}`,
    type: 'json',
    summary: nodeId,
    storageUri: `sl://local/${nodeId}`,
    sizeBytes: 1,
  };
}

function graphWithStep(step: StepNode): GraphIR {
  return {
    graphId: 'g',
    version: 1,
    blackboardSchemaVersion: 2,
    nodes: [artifact('a1'), step, artifact('a2')],
    edges: [
      { id: 'e1', source: 'a1', target: step.id, direction: 'artifact_to_step', slot: 'in', kind: 'data' },
      { id: 'e2', source: step.id, target: 'a2', direction: 'step_to_artifact', slot: 'out', kind: 'data' },
    ],
  };
}

function hashOf(step: StepNode): string | undefined {
  const plan = planExecution({
    graph: graphWithStep(step),
    blackboardContentHash: 'bb',
    artifactsByNode: new Map([['a1', envelope('a1')]]),
  });
  return plan.waves.flatMap((wave) => wave.steps).find((planned) => planned.node.id === step.id)
    ?.inputHash;
}

describe('stepSourceIdentity — mcp branch', () => {
  it('folds server id, tool name and a stable hash of the arguments', () => {
    const base = stepSourceIdentity(mcpStep('s1'));
    expect(base.startsWith('mcp:srv:list:')).toBe(true);
    expect(stepSourceIdentity(mcpStep('s1'))).toBe(base);
    // a different tool, server or argument shape all change the identity
    expect(stepSourceIdentity(mcpStep('s1', { mcp: { serverId: 'srv', toolName: 'get', arguments: { q: 'x' } } }))).not.toBe(base);
    expect(stepSourceIdentity(mcpStep('s1', { mcp: { serverId: 'srv2', toolName: 'list', arguments: { q: 'x' } } }))).not.toBe(base);
    expect(stepSourceIdentity(mcpStep('s1', { mcp: { serverId: 'srv', toolName: 'list', arguments: { q: 'y' } } }))).not.toBe(base);
  });

  it('a step without a binding is a distinct identity (never collides with a real step)', () => {
    expect(stepSourceIdentity(mcpStep('s1', { mcp: undefined }))).toBe('mcp:missing');
  });
});

describe('computeInputHash — mcpBinding component', () => {
  const base = {
    upstreamArtifactHashes: ['u1'],
    sourceIdentity: 'src',
    nodeConfig: {},
    blackboardContentHash: 'bb',
    humanRevisionInstructions: [],
    loopIteration: 0,
  };

  it('a graph without mcp binding hashes byte-identically (mcpBinding omitted === undefined)', () => {
    expect(computeInputHash({ ...base, mcpBinding: undefined })).toBe(computeInputHash(base));
  });

  it('a distinct mcpBinding changes the hash', () => {
    const a = computeInputHash({ ...base, mcpBinding: { serverId: 'srv', configVersion: 1, toolSchemaHash: 'h1' } });
    const b = computeInputHash({ ...base, mcpBinding: { serverId: 'srv', configVersion: 2, toolSchemaHash: 'h1' } });
    const c = computeInputHash({ ...base, mcpBinding: { serverId: 'srv', configVersion: 1, toolSchemaHash: 'h2' } });
    expect(a).not.toBe(b);
    expect(a).not.toBe(c);
  });
});

describe('planExecution folds the frozen mcp binding into the hash', () => {
  it('a tool-schema upgrade on the frozen annotation invalidates the step cache', () => {
    const v1 = hashOf(mcpStep('s1', {}, { serverId: 'srv', toolName: 'list', configVersion: 1, toolSchemaHash: 'h1' }));
    const v2 = hashOf(mcpStep('s1', {}, { serverId: 'srv', toolName: 'list', configVersion: 1, toolSchemaHash: 'h2' }));
    expect(v1).toBeDefined();
    expect(v1).not.toBe(v2);
  });

  it('a server config-version bump invalidates the step cache', () => {
    const v1 = hashOf(mcpStep('s1', {}, { serverId: 'srv', toolName: 'list', configVersion: 1, toolSchemaHash: 'h1' }));
    const v2 = hashOf(mcpStep('s1', {}, { serverId: 'srv', toolName: 'list', configVersion: 2, toolSchemaHash: 'h1' }));
    expect(v1).not.toBe(v2);
  });

  it('arguments/no annotation still produce a stable hash', () => {
    expect(hashOf(mcpStep('s1'))).toBe(hashOf(mcpStep('s1')));
  });
});

describe('planExecution forced token (the noCache mechanism reuses #68 D1)', () => {
  function forcedHash(force: boolean, token: string): string | undefined {
    const plan = planExecution({
      graph: graphWithStep(mcpStep('s1')),
      blackboardContentHash: 'bb',
      artifactsByNode: new Map([['a1', envelope('a1')]]),
      ...(force ? { forceExecuteNodeIds: new Set(['s1']), forcedRerunToken: token } : {}),
    });
    return plan.waves.flatMap((wave) => wave.steps).find((step) => step.node.id === 's1')
      ?.inputHash;
  }

  it('a forced step folds a fresh per-run token, so noCache never hits an old cache row', () => {
    const noForce = forcedHash(false, '');
    const run1 = forcedHash(true, 'run-1');
    const run2 = forcedHash(true, 'run-2');
    expect(noForce).not.toBe(run1);
    expect(run1).not.toBe(run2);
  });
});

describe('stepSourceIdentity — skill mcpServers mount scope (Issue #93)', () => {
  function skillStep(overrides: Partial<StepNode> = {}): StepNode {
    const inputs: PortSpec[] = [];
    const outputs: PortSpec[] = [];
    return {
      id: 'sk1',
      nodeType: 'step',
      label: 'sk1',
      kind: 'skill',
      executionTier: 'agentic',
      skillRef: { skillId: 'writer', skillVersion: '1.0.0' },
      inputs,
      outputs,
      config: {},
      ...overrides,
    };
  }

  it('a skill step without mcpServers keeps the legacy identity byte-for-byte', () => {
    const legacy = 'skill:writer@1.0.0';
    expect(stepSourceIdentity(skillStep())).toBe(legacy);
    expect(stepSourceIdentity(skillStep({ mcpServers: [] }))).toBe(legacy);
  });

  it('mounting a server folds a #mcp suffix into the identity', () => {
    const none = stepSourceIdentity(skillStep());
    const one = stepSourceIdentity(skillStep({ mcpServers: [{ serverId: 'srv-a' }] }));
    expect(one.startsWith('skill:writer@1.0.0#mcp:')).toBe(true);
    expect(one).not.toBe(none);
  });

  it('changing the mount set or narrowing allowedTools changes the identity', () => {
    const a = stepSourceIdentity(skillStep({ mcpServers: [{ serverId: 'srv-a' }] }));
    const b = stepSourceIdentity(skillStep({ mcpServers: [{ serverId: 'srv-b' }] }));
    const narrow = stepSourceIdentity(
      skillStep({ mcpServers: [{ serverId: 'srv-a', allowedTools: ['read'] }] }),
    );
    const wide = stepSourceIdentity(skillStep({ mcpServers: [{ serverId: 'srv-a' }] }));
    expect(a).not.toBe(b);
    expect(narrow).not.toBe(wide);
  });

  it('mount order and allowedTools order are canonical (byte-identical)', () => {
    const ordered = stepSourceIdentity(
      skillStep({
        mcpServers: [
          { serverId: 'srv-a', allowedTools: ['x', 'y'] },
          { serverId: 'srv-b' },
        ],
      }),
    );
    const reordered = stepSourceIdentity(
      skillStep({
        mcpServers: [
          { serverId: 'srv-b' },
          { serverId: 'srv-a', allowedTools: ['y', 'x'] },
        ],
      }),
    );
    expect(ordered).toBe(reordered);
  });

  it('a variant skill also folds the mount scope', () => {
    const variant: SkillVariantOverride = {
      baseSkillId: 'writer',
      baseSkillVersion: '1.0.0',
      variantId: 'sk1-variant',
      skillMarkdown: '# Writer',
      inputs: [],
      outputs: [],
    };
    const bare = stepSourceIdentity(skillStep({ skillRef: { skillId: 'writer', skillVersion: '1.0.0', variant } }));
    const mounted = stepSourceIdentity(
      skillStep({
        skillRef: { skillId: 'writer', skillVersion: '1.0.0', variant },
        mcpServers: [{ serverId: 'srv-a' }],
      }),
    );
    expect(bare.startsWith('variant:writer@1.0.0:')).toBe(true);
    expect(mounted.startsWith('variant:writer@1.0.0:')).toBe(true);
    expect(mounted).not.toBe(bare);
  });

  it('a mounted skill hashes differently from an unmounted one', () => {
    const bare = skillStep();
    const mounted = skillStep({ mcpServers: [{ serverId: 'srv-a' }] });
    expect(hashOf(mounted)).not.toBe(hashOf(bare));
  });

  it('allowCache is an execution-time switch and never changes the inputHash', () => {
    const base = skillStep({ mcpServers: [{ serverId: 'srv-a' }] });
    expect(hashOf({ ...base, allowCache: true })).toBe(hashOf(base));
  });
});
