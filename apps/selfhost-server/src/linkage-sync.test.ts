import { describe, expect, it } from 'vitest';
import type { ArtifactNode, FieldKind, GraphIR, GraphMutation, StepNode } from '@secondloop/core';
import {
  planDeterministicFieldSync,
  planDeterministicFieldSyncDetailed,
  planStepOutputSync,
} from './linkage-sync.js';

const OUT = (requiredFields?: Record<string, FieldKind>, media: 'json' | 'markdown' = 'json') => ({
  slot: 'out',
  label: 'Out',
  required: true,
  dataType: { media, cardinality: 'single' as const, ...(requiredFields === undefined ? {} : { requiredFields }) },
});

function lightStep(outputs: StepNode['outputs']): StepNode {
  return {
    id: 's',
    nodeType: 'step',
    label: '抓取',
    kind: 'light',
    executionTier: 'fast',
    lightSpec: { mode: 'inline_prompt', prompt: 'x' },
    inputs: [{ slot: 'in', label: 'In', required: true, dataType: { media: 'markdown', cardinality: 'single' } }],
    outputs,
    config: {},
  };
}

function variantStep(outputs: StepNode['outputs'], scripts: Record<string, string>): StepNode {
  return {
    id: 's',
    nodeType: 'step',
    label: '抓取',
    kind: 'skill',
    executionTier: 'agentic',
    skillRef: {
      skillId: 'scraper',
      skillVersion: '1.0.0',
      variant: {
        baseSkillId: 'scraper',
        baseSkillVersion: '1.0.0',
        variantId: 's-variant',
        skillMarkdown: '# body',
        scripts,
        inputs: [{ slot: 'in', label: 'In', required: true, dataType: { media: 'markdown', cardinality: 'single' } }],
        outputs,
      },
    },
    inputs: [{ slot: 'in', label: 'In', required: true, dataType: { media: 'markdown', cardinality: 'single' } }],
    outputs,
    config: {},
  };
}

function artifact(requiredFields?: Record<string, FieldKind>, media: 'json' | 'markdown' = 'json'): ArtifactNode {
  return {
    id: 'a',
    nodeType: 'artifact',
    label: '产物',
    dataType: { media, cardinality: 'single', ...(requiredFields === undefined ? {} : { requiredFields }) },
  };
}

function graph(step: StepNode, out: ArtifactNode): GraphIR {
  return {
    graphId: 'g',
    version: 1,
    blackboardSchemaVersion: 1,
    nodes: [
      { id: 'entry', nodeType: 'artifact', label: '入口', dataType: { media: 'markdown', cardinality: 'single' }, sourceInput: { value: 'x' } },
      step,
      out,
    ],
    edges: [
      { id: 'e1', source: 'entry', target: 's', direction: 'artifact_to_step', slot: 'in', kind: 'data' },
      { id: 'e2', source: 's', target: 'a', direction: 'step_to_artifact', slot: 'out', kind: 'data' },
    ],
  };
}

describe('planDeterministicFieldSync', () => {
  it('adds a newly declared output field to the adjacent artifact only (purely additive)', () => {
    const before = graph(lightStep([OUT({ title: 'string', videos: 'array' })]), artifact({ title: 'string' }));
    const after = graph(lightStep([OUT({ title: 'string', videos: 'array', 'videos[].link': 'string' })]), artifact({ title: 'string' }));
    const mutation: GraphMutation = {
      kind: 'updateStep',
      nodeId: 's',
      patch: { outputs: [OUT({ title: 'string', videos: 'array', 'videos[].link': 'string' })] },
    };
    const result = planDeterministicFieldSyncDetailed(before, after, [mutation]);
    expect(result.mutations.map((m) => m.kind)).toEqual(['updateArtifactType']);
    const update = result.mutations[0] as Extract<GraphMutation, { kind: 'updateArtifactType' }>;
    expect(update.dataType.requiredFields).toEqual({ title: 'string', 'videos[].link': 'string' });
    expect(result.autoSynced).toEqual([{ artifactId: 'a', fields: ['videos[].link'] }]);
  });

  it('does NOT auto-sync when the step has companion scripts the batch did not rewrite (no fake green)', () => {
    const scripts = { 'keep.mjs': 'export {};' };
    const before = graph(variantStep([OUT({ title: 'string', videos: 'array' })], scripts), artifact({ title: 'string' }));
    const after = graph(
      variantStep([OUT({ title: 'string', videos: 'array', 'videos[].link': 'string' })], scripts),
      artifact({ title: 'string' }),
    );
    // A plain outputs patch does not touch scripts, so syncing the artifact would be fake green.
    const mutation: GraphMutation = {
      kind: 'updateStep',
      nodeId: 's',
      patch: { outputs: [OUT({ title: 'string', videos: 'array', 'videos[].link': 'string' })] },
    };
    expect(planDeterministicFieldSync(before, after, [mutation])).toEqual([]);
  });

  it('auto-syncs a step with scripts when the batch rewrote their content', () => {
    const before = graph(variantStep([OUT({ title: 'string' })], { 'keep.mjs': 'export {};' }), artifact({ title: 'string' }));
    const after = graph(
      variantStep([OUT({ title: 'string', videos: 'array', 'videos[].link': 'string' })], { 'keep.mjs': 'export const changed = 1;' }),
      artifact({ title: 'string' }),
    );
    const mutation: GraphMutation = {
      kind: 'forkSkillVariant',
      nodeId: 's',
      skillMarkdown: '# new body',
      scripts: { 'keep.mjs': 'export const changed = 1;' },
      outputs: [OUT({ title: 'string', videos: 'array', 'videos[].link': 'string' })],
    };
    expect(planDeterministicFieldSync(before, after, [mutation]).map((m) => m.kind)).toEqual([
      'updateArtifactType',
    ]);
  });

  it('does not auto-patch a rename/removal of an output field', () => {
    const before = graph(lightStep([OUT({ title: 'string', likes: 'number' })]), artifact({ title: 'string' }));
    const after = graph(lightStep([OUT({ title: 'string', likeCount: 'number' })]), artifact({ title: 'string' }));
    const mutation: GraphMutation = {
      kind: 'updateStep',
      nodeId: 's',
      patch: { outputs: [OUT({ title: 'string', likeCount: 'number' })] },
    };
    expect(planDeterministicFieldSync(before, after, [mutation])).toEqual([]);
  });

  it('does not auto-patch when a shared field changes its FieldKind', () => {
    const before = graph(lightStep([OUT({ likes: 'number' })]), artifact());
    const after = graph(lightStep([OUT({ likes: 'string', extra: 'string' })]), artifact());
    const mutation: GraphMutation = {
      kind: 'updateStep',
      nodeId: 's',
      patch: { outputs: [OUT({ likes: 'string', extra: 'string' })] },
    };
    expect(planDeterministicFieldSync(before, after, [mutation])).toEqual([]);
  });

  it('does not fabricate a nested field whose parent is not declared before or added exactly now', () => {
    const before = graph(lightStep([OUT({ title: 'string' })]), artifact({ title: 'string' }));
    const after = graph(lightStep([OUT({ title: 'string', 'videos[].link': 'string' })]), artifact({ title: 'string' }));
    const mutation: GraphMutation = {
      kind: 'updateStep',
      nodeId: 's',
      patch: { outputs: [OUT({ title: 'string', 'videos[].link': 'string' })] },
    };
    expect(planDeterministicFieldSync(before, after, [mutation])).toEqual([]);
  });

  it('does not touch a step whose output port changed media/cardinality', () => {
    const before = graph(lightStep([OUT({ title: 'string' }, 'json')]), artifact({ title: 'string' }, 'json'));
    const after = graph(lightStep([OUT({ title: 'string', extra: 'string' }, 'markdown')]), artifact({ title: 'string' }, 'json'));
    const mutation: GraphMutation = {
      kind: 'updateStep',
      nodeId: 's',
      patch: { outputs: [OUT({ title: 'string', extra: 'string' }, 'markdown')] },
    };
    expect(planDeterministicFieldSyncDetailed(before, after, [mutation]).mutations).toEqual([]);
  });

  it('ignores a batch that does not touch a step output', () => {
    const g = graph(lightStep([OUT()]), artifact());
    const mutation: GraphMutation = { kind: 'updateStep', nodeId: 's', patch: { label: 'rename only' } };
    expect(planDeterministicFieldSync(g, g, [mutation])).toEqual([]);
  });

  it('preserves the original camelCase spelling when writing the product field (P2-R2 #1)', () => {
    const before = graph(lightStep([OUT({ title: 'string' })]), artifact({ title: 'string' }));
    const after = graph(
      lightStep([OUT({ title: 'string', likeCount: 'number' })]),
      artifact({ title: 'string' }),
    );
    const mutation: GraphMutation = {
      kind: 'updateStep',
      nodeId: 's',
      patch: { outputs: [OUT({ title: 'string', likeCount: 'number' })] },
    };
    const result = planDeterministicFieldSyncDetailed(before, after, [mutation]);
    const update = result.mutations[0] as Extract<GraphMutation, { kind: 'updateArtifactType' }>;
    // The comparison key is lowercased, but the stored/returned name keeps `likeCount`.
    expect(update.dataType.requiredFields).toEqual({ title: 'string', likeCount: 'number' });
    expect(Object.keys(update.dataType.requiredFields ?? {})).toContain('likeCount');
    expect(result.autoSynced).toEqual([{ artifactId: 'a', fields: ['likeCount'] }]);
  });

  it('does not treat an unchanged echoed-back scripts map as a rewrite (P2-R2 #2 fake green)', () => {
    const scripts = { 'keep.mjs': 'export {};' };
    const before = graph(variantStep([OUT({ title: 'string' })], scripts), artifact({ title: 'string' }));
    const after = graph(
      variantStep([OUT({ title: 'string', extra: 'string' })], scripts),
      artifact({ title: 'string' }),
    );
    // Stage-2 style: caller sends `patch.variant` with the SAME scripts (to avoid clearing them)
    // while adding a field. Content is unchanged, so syncing the product would be fake green.
    const mutation: GraphMutation = {
      kind: 'updateStep',
      nodeId: 's',
      patch: {
        variant: {
          baseSkillId: 'scraper',
          baseSkillVersion: '1.0.0',
          variantId: 's-variant',
          skillMarkdown: '# body',
          scripts,
          inputs: [{ slot: 'in', label: 'In', required: true, dataType: { media: 'markdown', cardinality: 'single' } }],
          outputs: [OUT({ title: 'string', extra: 'string' })],
        },
      },
    };
    expect(planDeterministicFieldSync(before, after, [mutation])).toEqual([]);
  });

  it('appends updateStep.patch.outputs when only patch.variant changed the ports (P2-R2 #3)', () => {
    const newOutputs = [OUT({ title: 'string', extra: 'string' })];
    const oldOutputs = [OUT({ title: 'string' })];
    const afterStep = variantStep(newOutputs, {});
    // Simulate drift: the variant carries new ports but `step.outputs` was left on the old ones.
    afterStep.outputs = oldOutputs;
    const after = graph(afterStep, artifact({ title: 'string' }));
    const mutation: GraphMutation = {
      kind: 'updateStep',
      nodeId: 's',
      patch: {
        variant: {
          baseSkillId: 'scraper',
          baseSkillVersion: '1.0.0',
          variantId: 's-variant',
          skillMarkdown: '# body',
          inputs: [{ slot: 'in', label: 'In', required: true, dataType: { media: 'markdown', cardinality: 'single' } }],
          outputs: newOutputs,
        },
      },
    };
    const corrections = planStepOutputSync(after, [mutation]);
    expect(corrections).toHaveLength(1);
    const correction = corrections[0] as Extract<GraphMutation, { kind: 'updateStep' }>;
    expect(correction.nodeId).toBe('s');
    expect(correction.patch?.outputs).toEqual(newOutputs);
  });
});
