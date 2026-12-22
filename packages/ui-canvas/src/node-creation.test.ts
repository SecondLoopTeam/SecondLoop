import { describe, expect, it } from 'vitest';
import type {
  ArtifactNode,
  BipartiteEdge,
  GraphIR,
  MediaKind,
  StepNode,
} from '@secondloop/core';
import { validateTypes } from '@secondloop/core';
import type { SkillOption } from './skill-variant.js';
import {
  MEDIA_OPTIONS,
  buildArtifactFromStep,
  buildStepFromSkill,
  directionFromSourceNodeType,
  dropNodePosition,
  filterSkills,
  groupSkillsForArtifact,
  orderMediaForStep,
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
    budget: { maxTokens: 8192 },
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

  it('treats a list upstream feeding a single input as a valid per-item match', () => {
    const ranked = rankSkillsForArtifact(
      {
        media: 'markdown',
        cardinality: 'list',
        elementType: { media: 'markdown', cardinality: 'single' },
      },
      [skill('renderer', { inputs: [port('source', 'markdown')] })],
    );
    expect(ranked[0]!.state).toBe('valid');
  });

  it('still marks an element match with mismatched media as incompatible', () => {
    const ranked = rankSkillsForArtifact({ media: 'image', cardinality: 'list' }, [
      skill('renderer', { inputs: [port('source', 'markdown')] }),
    ]);
    expect(ranked[0]!.state).toBe('incompatible');
  });
});

describe('filterSkills', () => {
  it('matches on name or description, case-insensitively', () => {
    const options = [
      skill('card-renderer'),
      { ...skill('note-writer'), description: 'Write a note for XHS' },
    ];
    expect(filterSkills(options, 'card').map((entry) => entry.skillId)).toEqual([
      'card-renderer',
    ]);
    expect(filterSkills(options, 'NOTE').map((entry) => entry.skillId)).toEqual([
      'note-writer',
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
    const mutations = buildStepFromSkill(choice, {
      stepId: 's-new',
      artifactNodeId: 'a-old',
      artifactType: { media: 'markdown', cardinality: 'single' },
    });
    expect(mutations).toHaveLength(2);

    const add = mutations[0]!;
    const connect = mutations[1]!;
    expect(add.kind).toBe('addStep');
    if (add.kind !== 'addStep') throw new Error('expected addStep');
    expect(add.node.id).toBe('s-new');
    expect(add.node.nodeType).toBe('step');
    expect(add.node.skillRef?.skillId).toBe('renderer');
    expect(add.node.inputs).toBe(choice.inputs);
    // Agent-limit removal: new nodes carry no token/step-count/wall-clock defaults.
    expect(add.node.budget).toEqual({});
    expect('maxTokens' in (add.node.budget ?? {})).toBe(false);
    expect('maxSteps' in (add.node.budget ?? {})).toBe(false);
    expect('timeoutSec' in (add.node.budget ?? {})).toBe(false);

    expect(connect.kind).toBe('connect');
    if (connect.kind !== 'connect') throw new Error('expected connect');
    // A whole (single -> single) wire carries no fan-out intent.
    expect(connect.edge).toEqual({ source: 'a-old', target: 's-new', slot: 'source' });
  });

  it('wires a list artifact to a single input as a per-item element edge', () => {
    const choice = skill('renderer', { inputs: [port('source', 'markdown')] });
    const mutations = buildStepFromSkill(choice, {
      stepId: 's-new',
      artifactNodeId: 'a-list',
      artifactType: {
        media: 'markdown',
        cardinality: 'list',
        elementType: { media: 'markdown', cardinality: 'single' },
      },
    });
    const connect = mutations[1]!;
    if (connect.kind !== 'connect') throw new Error('expected connect');
    expect(connect.edge).toEqual({
      source: 'a-list',
      target: 's-new',
      slot: 'source',
      fanout: 'element',
    });
  });

  it('builds an element edge core validateTypes accepts (drag list -> new step)', () => {
    const choice = skill('renderer', {
      inputs: [port('source', 'markdown')],
      outputs: [port('out', 'image')],
    });
    const artifact: ArtifactNode = {
      id: 'a-list',
      nodeType: 'artifact',
      label: 'a-list',
      dataType: {
        media: 'markdown',
        cardinality: 'list',
        elementType: { media: 'markdown', cardinality: 'single' },
      },
    };
    const mutations = buildStepFromSkill(choice, {
      stepId: 's-new',
      artifactNodeId: 'a-list',
      artifactType: artifact.dataType,
    });
    const add = mutations[0]!;
    if (add.kind !== 'addStep') throw new Error('expected addStep');
    const connect = mutations[1]!;
    if (connect.kind !== 'connect') throw new Error('expected connect');
    const edge: BipartiteEdge = {
      id: 'e-new',
      direction: 'artifact_to_step',
      kind: 'data',
      ...connect.edge,
    };
    const g: GraphIR = {
      graphId: 'g',
      version: 1,
      nodes: [artifact, add.node],
      edges: [edge],
      blackboardSchemaVersion: 1,
    };
    const diagnostics = validateTypes(g).filter((d) => d.edgeId === 'e-new');
    expect(diagnostics.some((d) => d.state === 'incompatible')).toBe(false);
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

describe('groupSkillsForArtifact', () => {
  const upstream = { media: 'markdown', cardinality: 'single' } as const;

  it('splits skills into compatible / needs-tweak / others by type state', () => {
    // Media is compared by identity, so a warning only comes from the second layer: a
    // matching markdown port that requires a field this upstream never declared. A text
    // input is a different media and is therefore incompatible, not a near miss.
    const compatible = skill('md-in', { inputs: [port('source', 'markdown')] });
    const needsTweak = skill('md-field-missing', {
      inputs: [
        {
          slot: 'source',
          label: 'source',
          required: true,
          dataType: {
            media: 'markdown',
            cardinality: 'single',
            requiredFields: { summary: 'string' },
          },
        },
      ],
    });
    const incompatible = skill('img-in', { inputs: [port('source', 'image')] });

    const groups = groupSkillsForArtifact(upstream, [incompatible, needsTweak, compatible]);

    expect(groups.compatible.map((entry) => entry.skill.skillId)).toEqual(['md-in']);
    expect(groups.needsTweak.map((entry) => entry.skill.skillId)).toEqual(['md-field-missing']);
    expect(groups.others.map((entry) => entry.skill.skillId)).toEqual(['img-in']);
    expect(groups.compatible[0]!.state).toBe('valid');
    expect(groups.needsTweak[0]!.state).toBe('warning');
    expect(groups.others[0]!.state).toBe('incompatible');
  });

  it('drops a skill with no input or output port from every group', () => {
    const pure = skill('pure', { inputs: [] });
    const groups = groupSkillsForArtifact(upstream, [pure, skill('ok')]);
    const all = [...groups.compatible, ...groups.needsTweak, ...groups.others];
    expect(all.map((entry) => entry.skill.skillId)).toEqual(['ok']);
    expect(all.some((entry) => entry.skill.skillId === 'pure')).toBe(false);
  });
});

describe('orderMediaForStep', () => {
  it('lifts the step output media to the front, keeping the rest in order', () => {
    expect(orderMediaForStep('image')).toEqual([
      'image',
      ...MEDIA_OPTIONS.filter((media) => media !== 'image'),
    ]);
    expect(orderMediaForStep('image')[0]).toBe('image');
    expect(orderMediaForStep('image')).toHaveLength(MEDIA_OPTIONS.length);
  });

  it('returns the design order untouched when there is no step output', () => {
    expect(orderMediaForStep(null)).toEqual(MEDIA_OPTIONS);
  });
});
