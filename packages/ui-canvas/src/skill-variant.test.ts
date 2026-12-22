import { describe, expect, it } from 'vitest';
import type { StepNode } from '@secondloop/core';
import {
  SOURCE_BADGE,
  SOURCE_LABEL,
  canPublish,
  configFields,
  isSkillUnavailable,
  parseConfigValue,
  planPublish,
  planStepEdit,
  portsChanged,
  sourceOf,
  stepSource,
} from './skill-variant.js';
import type { SkillAvailability } from './skill-variant.js';

function step(overrides: Partial<StepNode> = {}): StepNode {
  return {
    id: 'writer',
    nodeType: 'step',
    label: 'writer',
    kind: 'skill',
    executionTier: 'agentic',
    skillRef: { skillId: 'note-writer', skillVersion: '1.0.0' },
    inputs: [
      {
        slot: 'upstream',
        label: 'Upstream',
        required: true,
        dataType: { media: 'markdown', cardinality: 'single' },
      },
    ],
    outputs: [
      {
        slot: 'note',
        label: 'Note',
        required: true,
        dataType: { media: 'json', cardinality: 'single' },
      },
    ],
    config: { tone: 'friendly' },
    budget: { maxTokens: 100_000 },
    ...overrides,
  };
}

describe('stepSource', () => {
  it('classifies a light step, a variant and a public skill apart', () => {
    expect(stepSource(step({ kind: 'light', lightSpec: { mode: 'inline_prompt', prompt: 'x' } }))).toBe(
      'light',
    );
    expect(
      stepSource(
        step({
          skillRef: {
            skillId: 'note-writer',
            skillVersion: '1.0.0',
            variant: {
              baseSkillId: 'note-writer',
              baseSkillVersion: '1.0.0',
              variantId: 'writer-variant',
              skillMarkdown: '# derived',
              inputs: [],
              outputs: [],
            },
          },
        }),
      ),
    ).toBe('variant');
    expect(stepSource(step())).toBe('public');
  });

  it('agrees with the card-side classification', () => {
    expect(sourceOf('skill', false)).toBe('public');
    expect(sourceOf('skill', true)).toBe('variant');
    expect(sourceOf('light', false)).toBe('light');
  });

  it('classifies a missing public skill as unavailable only once the list is loaded', () => {
    const availability: SkillAvailability = {
      knownSkillIds: new Set(['note-writer']),
      loaded: true,
    };
    expect(stepSource(step(), availability)).toBe('public');
    expect(stepSource(step({ skillRef: { skillId: 'deleted-skill', skillVersion: '1' } }), availability)).toBe(
      'unavailable',
    );
    // Loading or failed list must never flag a step as broken.
    expect(
      stepSource(step({ skillRef: { skillId: 'deleted-skill', skillVersion: '1' } }), {
        knownSkillIds: new Set(['note-writer']),
        loaded: false,
      }),
    ).toBe('public');
    expect(stepSource(step({ skillRef: { skillId: 'deleted-skill', skillVersion: '1' } }))).toBe(
      'public',
    );
  });

  it('leaves variants and light steps untouched by availability', () => {
    const missing: SkillAvailability = { knownSkillIds: new Set(), loaded: true };
    expect(
      stepSource(
        step({
          skillRef: {
            skillId: 'deleted-skill',
            skillVersion: '1',
            variant: {
              baseSkillId: 'deleted-skill',
              baseSkillVersion: '1',
              variantId: 'writer-variant',
              skillMarkdown: '# derived',
              inputs: [],
              outputs: [],
            },
          },
        }),
        missing,
      ),
    ).toBe('variant');
    expect(
      stepSource(step({ kind: 'light', lightSpec: { mode: 'inline_prompt', prompt: 'x' } }), missing),
    ).toBe('light');
  });

  it('classifies the card-side source as unavailable when the skill is missing', () => {
    expect(sourceOf('skill', false, true)).toBe('unavailable');
    expect(sourceOf('skill', false, false)).toBe('public');
    expect(sourceOf('skill', true, true)).toBe('variant');
    expect(sourceOf('light', false, true)).toBe('light');
    expect(SOURCE_BADGE.unavailable).toBe('技能不可用');
    expect(SOURCE_LABEL.unavailable).toBe('技能不可用');
  });
});

describe('isSkillUnavailable', () => {
  const loaded = (ids: string[]): SkillAvailability => ({ knownSkillIds: new Set(ids), loaded: true });

  it('is true only for an unknown public skill while the list is loaded', () => {
    const missing = step({ skillRef: { skillId: 'deleted-skill', skillVersion: '1' } });
    expect(isSkillUnavailable(missing, loaded(['note-writer']))).toBe(true);
    expect(isSkillUnavailable(step(), loaded(['note-writer']))).toBe(false);
  });

  it('does not report when the list is not loaded or absent', () => {
    const missing = step({ skillRef: { skillId: 'deleted-skill', skillVersion: '1' } });
    expect(isSkillUnavailable(missing, { knownSkillIds: new Set(), loaded: false })).toBe(false);
    expect(isSkillUnavailable(missing)).toBe(false);
  });

  it('ignores variants and light steps', () => {
    const variant = step({
      skillRef: {
        skillId: 'deleted-skill',
        skillVersion: '1',
        variant: {
          baseSkillId: 'deleted-skill',
          baseSkillVersion: '1',
          variantId: 'writer-variant',
          skillMarkdown: '# derived',
          inputs: [],
          outputs: [],
        },
      },
    });
    expect(isSkillUnavailable(variant, loaded([]))).toBe(false);
    expect(
      isSkillUnavailable(step({ kind: 'light', lightSpec: { mode: 'inline_prompt', prompt: 'x' } }), loaded([])),
    ).toBe(false);
  });
});

describe('planStepEdit', () => {
  it('writes a declared config key as an override and creates no variant', () => {
    const plan = planStepEdit({
      node: step(),
      draft: { config: { tone: 'dry' } },
      declaredKeys: ['tone', 'hashtagCount'],
    });
    expect(plan.route).toBe('config');
    expect(plan.mutations).toEqual([
      { kind: 'updateStep', nodeId: 'writer', patch: { config: { tone: 'dry' } } },
    ]);
  });

  it('forks a variant when the instructions change, never a config write', () => {
    const plan = planStepEdit({
      node: step(),
      draft: { skillMarkdown: '# rewritten' },
      declaredKeys: ['tone'],
    });
    expect(plan.route).toBe('fork');
    expect(plan.mutations).toHaveLength(1);
    expect(plan.mutations[0]?.kind).toBe('forkSkillVariant');
    expect(plan.note).toContain('public skill package is not touched');
  });

  it('forks a variant when a port changes, even though the drawer is the config form', () => {
    const plan = planStepEdit({
      node: step(),
      draft: {
        outputs: [
          {
            slot: 'note',
            label: 'Note',
            required: true,
            dataType: { media: 'markdown', cardinality: 'single' },
          },
        ],
      },
      declaredKeys: ['tone'],
    });
    expect(plan.route).toBe('fork');
    const mutation = plan.mutations[0];
    expect(mutation?.kind).toBe('forkSkillVariant');
  });

  it('carries the previous variant body into a re-fork instead of emptying it', () => {
    const body = '# the original derived body';
    const plan = planStepEdit({
      node: step({
        skillRef: {
          skillId: 'note-writer',
          skillVersion: '1.0.0',
          variant: {
            baseSkillId: 'note-writer',
            baseSkillVersion: '1.0.0',
            variantId: 'writer-variant',
            skillMarkdown: body,
            inputs: [],
            outputs: [],
          },
        },
      }),
      draft: { inputs: [] },
      declaredKeys: [],
    });
    const mutation = plan.mutations[0];
    expect(mutation?.kind === 'forkSkillVariant' ? mutation.skillMarkdown : null).toBe(body);
  });

  it('lists an undeclared key rather than dropping it silently', () => {
    const plan = planStepEdit({
      node: step(),
      draft: { config: { madeUp: 1 } },
      declaredKeys: ['tone'],
    });
    expect(plan.undeclaredKeys).toEqual(['madeUp']);
    expect(plan.mutations).toEqual([]);
  });

  it('edits a light step in place: no package exists to fork', () => {
    const plan = planStepEdit({
      node: step({
        kind: 'light',
        lightSpec: { mode: 'inline_prompt', prompt: 'old' },
      }),
      draft: { lightPrompt: 'new' },
      declaredKeys: [],
    });
    expect(plan.route).toBe('light');
    expect(plan.mutations).toEqual([
      { kind: 'updateStep', nodeId: 'writer', patch: { lightPrompt: 'new' } },
    ]);
  });

  it('produces no mutation when nothing changed', () => {
    const plan = planStepEdit({
      node: step(),
      draft: { config: { tone: 'friendly' }, label: 'writer' },
      declaredKeys: ['tone'],
    });
    expect(plan.mutations).toEqual([]);
  });
});

describe('portsChanged', () => {
  it('sees a semantic tag change that a shallow slot comparison would miss', () => {
    const before = [
      {
        slot: 'note',
        label: 'Note',
        required: true,
        dataType: { media: 'json' as const, cardinality: 'single' as const, semanticTag: 'a' },
      },
    ];
    const after = [
      {
        slot: 'note',
        label: 'Note',
        required: true,
        dataType: { media: 'json' as const, cardinality: 'single' as const, semanticTag: 'b' },
      },
    ];
    expect(portsChanged(before, after)).toBe(true);
  });
});

describe('planPublish', () => {
  it('promotes a variant and exports a light step, by the node kind', () => {
    expect(planPublish(step(), ' public-writer ')).toEqual({
      kind: 'promoteVariantToSkill',
      nodeId: 'writer',
      targetSkillId: 'public-writer',
    });
    expect(planPublish(step({ kind: 'light', lightSpec: { mode: 'inline_prompt', prompt: 'x' } }), 'exported')).toEqual({
      kind: 'exportLightToSkill',
      nodeId: 'writer',
      targetSkillId: 'exported',
    });
  });

  it('refuses an empty target rather than writing an unnamed package', () => {
    expect(() => planPublish(step(), '   ')).toThrow(/target skill id/);
  });

  it('only offers publishing for a variant or a light step', () => {
    expect(canPublish(step())).toBe(false);
    expect(canPublish(step({ kind: 'light', lightSpec: { mode: 'inline_prompt', prompt: 'x' } }))).toBe(true);
  });
});

describe('configFields', () => {
  it('shows a declared key with its schema and an undeclared one as JSON text', () => {
    const fields = configFields(step({ config: { tone: 'dry', extra: { a: 1 } } }), [
      { key: 'tone', label: 'Tone', type: 'string', required: false },
    ]);
    expect(fields.find((field) => field.key === 'tone')?.declared).toBe(true);
    expect(fields.find((field) => field.key === 'extra')?.declared).toBe(false);
    // The undeclared value keeps its shape: re-typing an object as a string would
    // change what the step receives.
    expect(fields.find((field) => field.key === 'extra')?.type).toBe('object');
  });

  it('never surfaces a dedicated-control key as a bare 技能参数 field', () => {
    // `browserProfileKey` is owned by the 「网站账号连接」 dropdown, so the generic config
    // form must not also render it as a JSON text field.
    const fields = configFields(step({ config: { browserProfileKey: 'xhs-account' } }), []);
    expect(fields.find((field) => field.key === 'browserProfileKey')).toBeUndefined();
  });

  it('reads a missing or non-object config as empty instead of throwing', () => {
    // Issue #63 R2 P0: a node whose jsonb `config` never arrived used to crash the drawer.
    const noConfig = { ...step() } as Record<string, unknown>;
    delete noConfig['config'];
    const declared = configFields(noConfig as unknown as ReturnType<typeof step>, [
      { key: 'tone', label: 'Tone', type: 'string', required: false },
    ]);
    // The schema still renders its declared field, with no value to prefill…
    expect(declared.map((field) => field.key)).toEqual(['tone']);
    expect(declared[0]?.value).toBeUndefined();
    // …and there are no undeclared leftovers to iterate.
    expect(configFields(step({ config: null } as never), [])).toEqual([]);
    expect(configFields(step({ config: 'oops' } as never), [])).toEqual([]);
  });

  it('hides a reserved key even when a skill schema declares it', () => {
    const fields = configFields(step({ config: { browserProfileKey: 'xhs-account' } }), [
      { key: 'browserProfileKey', label: '账号', type: 'string', required: false },
    ]);
    expect(fields).toHaveLength(0);
  });

  it('hides legacy browser config keys so old workflows show only objective', () => {
    // Pre-Issue-#30 graphs still carry targetUrl/maxPages/natural-language scope in jsonb.
    // The runtime projects them into objective; the drawer must not render them as JSON
    // fields (which also triggered array parse errors on a natural-language scope).
    const fields = configFields(
      step({
        config: {
          objective: '抓取最近 20 个视频点赞数',
          targetUrl: 'https://www.douyin.com/user/example',
          maxPages: 25,
          scope: '仅抓取公开视频，不登录',
        },
      }),
      [
        {
          key: 'objective',
          label: 'Objective',
          type: 'string',
          required: false,
          description: 'What the operator wants to accomplish on the web.',
        },
      ],
    );
    expect(fields.map((field) => field.key)).toEqual(['objective']);
    expect(fields[0]?.description).toBe('What the operator wants to accomplish on the web.');
  });

  it('hides legacy browser config keys even when an old skill schema declares them', () => {
    const fields = configFields(
      step({ config: { objective: 'x', targetUrl: 'https://example.com', maxPages: 3 } }),
      [
        { key: 'targetUrl', label: 'Target URL', type: 'string', required: false },
        { key: 'maxPages', label: 'Max pages', type: 'number', required: false },
        { key: 'scope', label: 'Scope', type: 'array', required: false },
        { key: 'objective', label: 'Objective', type: 'string', required: false },
      ],
    );
    expect(fields.map((field) => field.key)).toEqual(['objective']);
  });
});

describe('parseConfigValue', () => {
  it('parses by the declared type and reports the field that failed', () => {
    expect(parseConfigValue('42', 'number')).toEqual({ ok: true, value: 42 });
    expect(parseConfigValue('true', 'boolean')).toEqual({ ok: true, value: true });
    expect(parseConfigValue('hello', 'string')).toEqual({ ok: true, value: 'hello' });
    expect(parseConfigValue('[1,2]', 'array')).toEqual({ ok: true, value: [1, 2] });
    const failed = parseConfigValue('nope', 'number');
    expect(failed.ok).toBe(false);
  });
});
