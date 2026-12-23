import { describe, expect, it } from 'vitest';
import type { ArtifactNode, FieldKind, GraphIR, GraphMutation, StepNode } from '@secondloop/core';
import {
  planDeterministicFieldSync,
  planDeterministicFieldSyncDetailed,
} from './linkage-sync.js';

const JSON_OUT = (requiredFields?: Record<string, FieldKind>) => ({
  slot: 'out',
  label: 'Out',
  required: true,
  dataType: { media: 'json' as const, cardinality: 'single' as const, ...(requiredFields === undefined ? {} : { requiredFields }) },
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

function variantStep(
  outputs: StepNode['outputs'],
  variantOutputs: StepNode['outputs'] = outputs,
): StepNode {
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
        scripts: { 'keep.mjs': 'export {};' },
        inputs: [{ slot: 'in', label: 'In', required: true, dataType: { media: 'markdown', cardinality: 'single' } }],
        outputs: variantOutputs,
      },
    },
    inputs: [{ slot: 'in', label: 'In', required: true, dataType: { media: 'markdown', cardinality: 'single' } }],
    outputs,
    config: {},
  };
}

function artifact(requiredFields?: Record<string, FieldKind>): ArtifactNode {
  return {
    id: 'a',
    nodeType: 'artifact',
    label: '产物',
    dataType: { media: 'json', cardinality: 'single', ...(requiredFields === undefined ? {} : { requiredFields }) },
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
    const step = lightStep([JSON_OUT({ title: 'string', videos: 'array', 'videos[].link': 'string' })]);
    const out = artifact({ title: 'string', videos: 'array' });
    const mutation: GraphMutation = {
      kind: 'updateStep',
      nodeId: 's',
      patch: { outputs: [JSON_OUT({ title: 'string', videos: 'array', 'videos[].link': 'string' })] },
    };
    const result = planDeterministicFieldSyncDetailed(graph(step, out), [mutation]);
    expect(result.mutations.map((m) => m.kind)).toEqual(['updateArtifactType']);
    const update = result.mutations[0] as Extract<GraphMutation, { kind: 'updateArtifactType' }>;
    expect(update.dataType.requiredFields).toEqual({ title: 'string', videos: 'array', 'videos[].link': 'string' });
    expect(result.autoSynced).toEqual([{ artifactId: 'a', fields: ['videos[].link'] }]);
  });

  it('repairs a variant step whose variant.outputs drifted from its node.outputs, without touching scripts', () => {
    const step = variantStep(
      [JSON_OUT({ title: 'string', videos: 'array', 'videos[].link': 'string' })],
      [JSON_OUT({ title: 'string', videos: 'array' })],
    );
    const out = artifact({ title: 'string' });
    const mutation: GraphMutation = {
      kind: 'updateStep',
      nodeId: 's',
      patch: { outputs: [JSON_OUT({ title: 'string', videos: 'array', 'videos[].link': 'string' })] },
    };
    const result = planDeterministicFieldSync(graph(step, out), [mutation]);
    const kinds = result.map((m) => m.kind);
    expect(kinds).toContain('forkSkillVariant');
    expect(kinds).toContain('updateArtifactType');
    const fork = result.find((m) => m.kind === 'forkSkillVariant') as Extract<GraphMutation, { kind: 'forkSkillVariant' }>;
    // scripts omitted => inherit the current map rather than clearing it.
    expect(fork.scripts).toBeUndefined();
    expect(fork.outputs?.[0]?.dataType.requiredFields).toEqual({
      title: 'string',
      videos: 'array',
      'videos[].link': 'string',
    });
  });

  it('does not touch a step whose output port changed media/cardinality', () => {
    const step = lightStep([
      { slot: 'out', label: 'Out', required: true, dataType: { media: 'markdown', cardinality: 'single' } },
    ]);
    const out = artifact();
    const mutation: GraphMutation = {
      kind: 'updateStep',
      nodeId: 's',
      patch: {
        outputs: [{ slot: 'out', label: 'Out', required: true, dataType: { media: 'markdown', cardinality: 'single' } }],
      },
    };
    expect(planDeterministicFieldSync(graph(step, out), [mutation])).toEqual([]);
  });

  it('does not auto-patch when the edit removed a field the artifact still depends on', () => {
    const step = lightStep([JSON_OUT({ title: 'string' })]);
    const out = artifact({ title: 'string', videos: 'array' });
    const mutation: GraphMutation = {
      kind: 'updateStep',
      nodeId: 's',
      patch: { outputs: [JSON_OUT({ title: 'string' })] },
    };
    expect(planDeterministicFieldSync(graph(step, out), [mutation])).toEqual([]);
  });

  it('does not fabricate a nested field whose parent is not declared', () => {
    const step = lightStep([JSON_OUT({ 'videos[].link': 'string' })]);
    const out = artifact();
    const mutation: GraphMutation = {
      kind: 'updateStep',
      nodeId: 's',
      patch: { outputs: [JSON_OUT({ 'videos[].link': 'string' })] },
    };
    expect(planDeterministicFieldSync(graph(step, out), [mutation])).toEqual([]);
  });

  it('ignores a batch that does not touch a step output', () => {
    const step = lightStep([JSON_OUT()]);
    const out = artifact();
    const mutation: GraphMutation = { kind: 'updateStep', nodeId: 's', patch: { label: 'rename only' } };
    expect(planDeterministicFieldSync(graph(step, out), [mutation])).toEqual([]);
  });
});
