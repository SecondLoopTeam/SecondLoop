import { describe, expect, it } from 'vitest';
import type {
  ArtifactNode,
  BipartiteEdge,
  BlackboardSnapshot,
  DataTypeSpec,
  GraphIR,
  PortSpec,
  StepNode,
} from '../index.js';
import { planExecution } from './plan.js';

/**
 * `single` scope: recompute the seeded node and nothing else.
 *
 * The distinction the plan draws is between "this node did not run" and "this node is out
 * of date". Both leave the node unexecuted, but only the second is a consequence of the
 * re-run itself, and the canvas has to be able to say which one it is looking at.
 */

const MD: DataTypeSpec = { media: 'markdown', cardinality: 'single' };

function port(slot: string): PortSpec {
  return { slot, label: slot, required: true, dataType: { ...MD } };
}

function artifactNode(id: string): ArtifactNode {
  return { id, nodeType: 'artifact', label: id, dataType: { ...MD } };
}

function stepNode(id: string, inputs: string[], outputs: string[]): StepNode {
  return {
    id,
    nodeType: 'step',
    label: id,
    kind: 'skill',
    executionTier: 'fast',
    skillRef: { skillId: `skill-${id}`, skillVersion: '1.0.0' },
    inputs: inputs.map(port),
    outputs: outputs.map(port),
    config: {},
    budget: { maxTokens: 8192 },
  };
}

function into(id: string, artifactId: string, stepId: string, slot: string): BipartiteEdge {
  return { id, source: artifactId, target: stepId, direction: 'artifact_to_step', slot, kind: 'data' };
}

function produced(id: string, stepId: string, artifactId: string, slot: string): BipartiteEdge {
  return { id, source: stepId, target: artifactId, direction: 'step_to_artifact', slot, kind: 'data' };
}

/** entry → s-one → s-two → s-three, one straight line so "downstream" is unambiguous. */
function chain(): GraphIR {
  return {
    graphId: 'graph-chain',
    version: 1,
    nodes: [
      artifactNode('a-entry'),
      stepNode('s-one', ['entry'], ['one']),
      artifactNode('a-one'),
      stepNode('s-two', ['one'], ['two']),
      artifactNode('a-two'),
      stepNode('s-three', ['two'], ['three']),
      artifactNode('a-three'),
    ],
    edges: [
      into('e-entry', 'a-entry', 's-one', 'entry'),
      produced('e-one', 's-one', 'a-one', 'one'),
      into('e-one-2', 'a-one', 's-two', 'one'),
      produced('e-two', 's-two', 'a-two', 'two'),
      into('e-two-3', 'a-two', 's-three', 'two'),
      produced('e-three', 's-three', 'a-three', 'three'),
    ],
    blackboardSchemaVersion: 1,
  };
}

function plannedSteps(graph: GraphIR, options: { startNodeIds: string[]; scope?: 'single' | 'downstream' }) {
  const plan = planExecution({
    graph,
    blackboardContentHash: 'hash',
    artifactsByNode: new Map(),
    startNodeIds: options.startNodeIds,
    ...(options.scope === undefined ? {} : { scope: options.scope }),
  });
  return {
    steps: plan.waves.flatMap((wave) => wave.steps.map((step) => step.node.id)),
    skipped: plan.skipped,
  };
}

describe('planExecution scope', () => {
  it('runs the whole downstream subtree by default', () => {
    const { steps, skipped } = plannedSteps(chain(), { startNodeIds: ['s-one'] });

    expect(steps).toEqual(['s-one', 's-two', 's-three']);
    // `a-entry` is upstream of the seed, so it is genuinely out of scope rather than stale.
    // Nothing below the seed is stale here: it all ran.
    expect(skipped).toEqual([{ nodeId: 'a-entry', reason: 'not_reachable' }]);
  });

  it('runs only the seed under single, and marks its dependants stale', () => {
    const { steps, skipped } = plannedSteps(chain(), { startNodeIds: ['s-one'], scope: 'single' });

    expect(steps).toEqual(['s-one']);
    // The two downstream steps are the whole point: they did not run, and they are stale
    // rather than unreachable because the seed they read from is being recomputed.
    expect(skipped).toContainEqual({ nodeId: 's-two', reason: 'stale' });
    expect(skipped).toContainEqual({ nodeId: 's-three', reason: 'stale' });
    expect(skipped).toContainEqual({ nodeId: 'a-entry', reason: 'not_reachable' });
  });

  it('never reports a node as both planned and skipped', () => {
    const { steps, skipped } = plannedSteps(chain(), { startNodeIds: ['s-two'], scope: 'single' });

    const skippedIds = new Set(skipped.map((entry) => entry.nodeId));
    for (const stepId of steps) expect(skippedIds.has(stepId)).toBe(false);
  });

  it('treats a seed that is not in the graph as nothing to run', () => {
    const { steps } = plannedSteps(chain(), { startNodeIds: ['s-missing'], scope: 'single' });
    expect(steps).toEqual([]);
  });
});

/**
 * A revision instruction is folded into the seeded step's `inputHash`.
 *
 * That is the mechanism behind "re-run with corrections": changing the hash guarantees a
 * cache miss for that step (it must actually re-run), while leaving the instruction out of
 * the graph snapshot keeps the draft template untouched. A downstream step that only reads
 * the unchanged upstream artifact keeps its hash, so only the corrected step re-executes.
 */
describe('planExecution revision instructions', () => {
  function hashOfSteps(
    graph: GraphIR,
    revisionInstructionsByNode?: ReadonlyMap<string, readonly string[]>,
  ): Map<string, string> {
    const plan = planExecution({
      graph,
      blackboardContentHash: 'hash',
      artifactsByNode: new Map(),
      startNodeIds: ['s-two'],
      ...(revisionInstructionsByNode === undefined ? {} : { revisionInstructionsByNode }),
    });
    return new Map(plan.waves.flatMap((wave) => wave.steps.map((step) => [step.node.id, step.inputHash])));
  }

  it('changes the seeded step’s input hash, so the retry misses the cache', () => {
    const plain = hashOfSteps(chain());
    const steered = hashOfSteps(chain(), new Map([['s-two', ['make it warmer']]]));

    expect(steered.get('s-two')).not.toBe(plain.get('s-two'));
  });

  it('leaves an unrelated step’s hash unchanged', () => {
    const plain = hashOfSteps(chain());
    const steered = hashOfSteps(chain(), new Map([['s-two', ['make it warmer']]]));

    // `s-three` reads only `s-two`'s (not yet produced) artifact, so its own hash is stable.
    expect(steered.get('s-three')).toBe(plain.get('s-three'));
  });
});

/**
 * Issue #33 P1-4: the planner must scan the *merged* effective config, not just `node.config`.
 *
 * A skill-declared default that references a sensitive key has to invalidate the step when the
 * secret's version changes, or a re-filled secret silently reuses the cached artifact.
 */
describe('planExecution scans merged effectiveConfig for blackboard references', () => {
  function blackboard(version: number): BlackboardSnapshot {
    return {
      version: 2,
      contentHash: 'bb',
      entries: {},
      assetUris: {},
      params: [{ key: 'apiKey', secret: true }],
      secretRefs: { apiKey: { vaultId: 'v', version, filled: true } },
      assets: [],
    };
  }

  function hashes(version: number): { one: string; two: string } {
    const plan = planExecution({
      graph: chain(),
      blackboardContentHash: 'bb',
      blackboard: blackboard(version),
      artifactsByNode: new Map(),
      startNodeIds: ['s-one'],
      configDefaultsBySkill: new Map([['skill-s-two', { instruction: 'use {{param:apiKey}}' }]]),
    });
    const byNode = new Map(
      plan.waves.flatMap((wave) => wave.steps.map((step) => [step.node.id, step.inputHash])),
    );
    return { one: byNode.get('s-one') ?? '', two: byNode.get('s-two') ?? '' };
  }

  it('invalidates only the step whose skill default references the secret', () => {
    const v1 = hashes(1);
    const v2 = hashes(2);
    expect(v2.two).not.toBe(v1.two);
    expect(v2.one).toBe(v1.one);
  });
});
