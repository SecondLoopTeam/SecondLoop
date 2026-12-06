import { describe, expect, it } from 'vitest';
import type { MediaKind, StepNode } from '@secondloop/core';
import type { SkillOption } from './skill-variant.js';
import {
  MEDIA_OPTIONS,
  buildArtifactFromStep,
  buildStepFromSkill,
  directionFromSourceNodeType,
  dropNodePosition,
  filterSkills,
  rankSkillsForArtifact,
} from './node-creation.js';

function port(slot: string, media: MediaKind) {
  return { slot, label: slot, required: true, dataType: { media, cardinality: 'single' as const } };
}

function skill(id: string, overrides: Partial<SkillOption> = {}): SkillOption {
  return {
    skillId: id,
    name: id,
    executionTier: 'agentic',
    inputs: [port('source', 'markdown')],
    outputs: [port('out', 'image')],
    configSchema: [],
    ...overrides,
  };
}

function step(id: string, overrides: Partial<StepNode> = {}): StepNode {
  return {
    id,
    nodeType: 'step',
    label: id,
    kind: 'skill',
    executionTier: 'agentic',
    skillRef: { skillId: `skill-${id}`, skillVersion: '1.0.0' },
    inputs: [port('source', 'markdown')],
    outputs: [port('out', 'image')],
    config: {},
    budget: { maxSteps: 15, maxTokens: 8192, timeoutSec: 600 },
    ...overrides,
  };
}

describe('rankSkillsForArtifact', () => {
  it('puts type-compatible skills before incompatible ones', () => {
    const incompatible = skill('writer', { inputs: [port('source', 'image')] });
    const compatible = skill('renderer', { inputs: [port('source', 'markdown')] });
    const ranked = rankSkillsForArtifact({ media: 'markdown', cardinality: 'single' }, [
      incompatible,
      compatible,
    ]);
    expect(ranked.map((entry) => entry.skill.skillId)).toEqual(['renderer', 'writer']);
    expect(ranked[0]!.state).toBe('valid');
    expect(ranked[1]!.state).toBe('incompatible');
  });

  it('drops a skill that cannot be a downstream: no input or no output port', () => {
    const noInput = skill('pure', { inputs: [] });
    const noOutput = skill('sink', { outputs: [] });
    const usable = skill('ok');
    const ranked = rankSkillsForArtifact({ media: 'markdown', cardinality: 'single' }, [
      noInput,
      noOutput,
      usable,
    ]);
    expect(ranked.map((entry) => entry.skill.skillId)).toEqual(['ok']);
  });

  it('ranks by best input port, so a multi-input skill with one good port still leads', () => {
    const multi = skill('multi', {
      inputs: [port('a', 'image'), port('b', 'markdown')],
    });
    const single = skill('other', { inputs: [port('x', 'image')] });
    const ranked = rankSkillsForArtifact({ media: 'markdown', cardinality: 'single' }, [
      single,
      multi,
    ]);
    expect(ranked.map((entry) => entry.skill.skillId)).toEqual(['multi', 'other']);
    expect(ranked[0]!.state).toBe('valid');
  });
});

describe('filterSkills', () => {
  it('matches on name or description, case-insensitively', () => {
    const options = [
      skill('image-card-maker'),
      { ...skill('xhs-note-writer'), description: 'Write a note for XHS' },
    ];
    expect(filterSkills(options, 'card').map((entry) => entry.skillId)).toEqual([
      'image-card-maker',
    ]);
    expect(filterSkills(options, 'NOTE').map((entry) => entry.skillId)).toEqual([
      'xhs-note-writer',
    ]);
  });

  it('keeps everything for a blank query', () => {
    const options = [skill('a'), skill('b')];
    expect(filterSkills(options, '   ').map((entry) => entry.skillId)).toEqual(['a', 'b']);
  });
});

describe('directionFromSourceNodeType', () => {
  it('builds the opposite of the dragged card, and nothing for an unknown kind', () => {
    expect(directionFromSourceNodeType('artifact')).toBe('artifact_to_step');
    expect(directionFromSourceNodeType('step')).toBe('step_to_artifact');
    expect(directionFromSourceNodeType('ghost')).toBeNull();
  });
});

describe('dropNodePosition', () => {
  it('places the card so the drop point lands near its centre', () => {
    expect(dropNodePosition({ x: 400, y: 300 }, { width: 176, height: 96 })).toEqual({
      x: 312,
      y: 252,
    });
  });

  it('rounds to whole flow units', () => {
    expect(dropNodePosition({ x: 100, y: 100 }, { width: 200, height: 120 })).toEqual({
      x: 0,
      y: 40,
    });
  });
});

describe('buildStepFromSkill', () => {
  it('adds a step and connects the artifact to its first input slot', () => {
    const choice = skill('renderer', {
      inputs: [port('source', 'markdown'), port('extra', 'text')],
    });
    const mutations = buildStepFromSkill(choice, { stepId: 's-new', artifactNodeId: 'a-old' });
    expect(mutations).toHaveLength(2);

    const add = mutations[0]!;
    const connect = mutations[1]!;
    expect(add.kind).toBe('addStep');
    if (add.kind !== 'addStep') throw new Error('expected addStep');
    expect(add.node.id).toBe('s-new');
    expect(add.node.nodeType).toBe('step');
    expect(add.node.skillRef?.skillId).toBe('renderer');
    expect(add.node.inputs).toBe(choice.inputs);

    expect(connect.kind).toBe('connect');
    if (connect.kind !== 'connect') throw new Error('expected connect');
    expect(connect.edge).toEqual({ source: 'a-old', target: 's-new', slot: 'source' });
  });
});

describe('buildArtifactFromStep', () => {
  it('adds an artifact and connects the step from its first output slot', () => {
    const mutations = buildArtifactFromStep(step('s-old'), 'image', 'a-new');
    expect(mutations).toHaveLength(2);

    const add = mutations[0]!;
    const connect = mutations[1]!;
    expect(add.kind).toBe('addArtifact');
    if (add.kind !== 'addArtifact') throw new Error('expected addArtifact');
    expect(add.node.id).toBe('a-new');
    expect(add.node.dataType.media).toBe('image');
    expect(add.node.label).toBe('图片');

    expect(connect.kind).toBe('connect');
    if (connect.kind !== 'connect') throw new Error('expected connect');
    expect(connect.edge).toEqual({ source: 's-old', target: 'a-new', slot: 'out' });
  });

  it('covers every media kind the picker offers', () => {
    for (const media of MEDIA_OPTIONS) {
      const connect = buildArtifactFromStep(step('s'), media, `a-${media}`)[1]!;
      expect(connect.kind).toBe('connect');
    }
  });
});
