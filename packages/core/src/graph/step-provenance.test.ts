import { describe, expect, it } from 'vitest';
import type {
  GraphIR,
  GraphMutation,
  PortSpec,
  StepNode,
} from '../contracts/index.js';
import { applyMutations, newLightStep, newStepNode } from './mutations.js';
import { validateGraph } from './topology.js';
import type { ProvenanceSkill } from './step-provenance.js';
import { ProvenanceError, enforceStepProvenance } from './step-provenance.js';

const BASE_MARKDOWN = `---
name: browser-agent
description: A general autonomous browser agent.
role: base
prefetchInputs: false
allowedTools:
  - read_file
  - write_file
  - browser_goto
  - browser_snapshot
  - browser_click
  - browser_extract
  - browser_screenshot
executionTier: agentic
inputs: []
outputs:
  - slot: report
    label: Report
    required: true
    dataType:
      media: json
      cardinality: single
      semanticTag: web-research
      requiredFields:
        target: string
        summary: string
configSchema:
  - key: objective
    label: Objective
    type: string
    required: false
    default: Complete the operator's web task.
    description: What the operator wants to accomplish.
---

# Role

You are a general-purpose autonomous browser agent.
`;

const BUSINESS_MARKDOWN = `---
name: xhs-note-writer
description: Write a Xiaohongshu note.
role: business
executionTier: fast
inputs: []
outputs: []
configSchema: []
---

# 写作规范

按小红书风格写文案。
`;

const SKILLS: readonly ProvenanceSkill[] = [
  { name: 'xhs-note-writer', role: 'business', skillMarkdown: BUSINESS_MARKDOWN },
  { name: 'browser-agent', role: 'base', skillMarkdown: BASE_MARKDOWN },
  { name: 'skill-creator', role: 'meta', skillMarkdown: '---\nname: skill-creator\n---\n\n# meta\n' },
];

function port(slot: string): PortSpec {
  return { slot, label: slot, required: true, dataType: { media: 'markdown', cardinality: 'single' } };
}

const EMPTY_GRAPH: GraphIR = {
  graphId: 'g',
  version: 0,
  nodes: [],
  edges: [],
  blackboardSchemaVersion: 1,
};

function applyAll(mutations: readonly GraphMutation[]): StepNode {
  const result = applyMutations(EMPTY_GRAPH, mutations, { validate: false });
  const step = result.graph.nodes.find((node): node is StepNode => node.nodeType === 'step');
  if (step === undefined) throw new Error('expected a step node');
  return step;
}

describe('enforceStepProvenance', () => {
  it('keeps an exact business skill step public without adding a variant', () => {
    const mutations: GraphMutation[] = [
      {
        kind: 'addStep',
        node: newStepNode({
          id: 's-write',
          label: '写小红书文案',
          skillId: 'xhs-note-writer',
          skillVersion: '1',
          inputs: [port('brief')],
          outputs: [port('note')],
        }),
      },
    ];

    const result = enforceStepProvenance(mutations, { skills: SKILLS, allowMeta: false });

    expect(result.derived).toEqual([]);
    expect(result.mutations).toHaveLength(1);
    const node = applyAll(result.mutations);
    expect(node.skillRef?.variant).toBeUndefined();
  });

  it('deterministically derives a private variant for a base skill without a variant', () => {
    const mutations: GraphMutation[] = [
      {
        kind: 'addStep',
        node: newStepNode({
          id: 's-browser',
          label: '采集主页最近20条视频点赞数',
          skillId: 'browser-agent',
          skillVersion: '1',
          inputs: [port('account')],
          outputs: [port('report')],
          config: { objective: '采集抖音主页最近 20 条视频的点赞数' },
          executionTier: 'agentic',
        }),
      },
    ];

    const result = enforceStepProvenance(mutations, { skills: SKILLS, allowMeta: false });

    expect(result.derived).toEqual([{ nodeId: 's-browser', baseSkillId: 'browser-agent' }]);
    expect(result.mutations).toHaveLength(2);
    const fork = result.mutations[1];
    expect(fork?.kind).toBe('forkSkillVariant');
    if (fork?.kind !== 'forkSkillVariant') throw new Error('expected fork');
    expect(fork.nodeId).toBe('s-browser');
    expect(fork.inputs).toEqual([port('account')]);
    expect(fork.outputs).toEqual([port('report')]);
    expect(fork.skillMarkdown).toContain('allowedTools:');
    expect(fork.skillMarkdown).toContain('browser_goto');
    expect(fork.skillMarkdown).toContain('executionTier: agentic');
    expect(fork.skillMarkdown).toContain('## 本工作流任务指令');
    expect(fork.skillMarkdown).toContain('采集抖音主页最近 20 条视频的点赞数');
    expect(new TextEncoder().encode(fork.skillMarkdown).length).toBeLessThan(512 * 1024);

    const node = applyAll(result.mutations);
    expect(node.skillRef?.variant?.baseSkillId).toBe('browser-agent');
    expect(node.skillRef?.variant?.baseSkillVersion).toBe('1');
    expect(node.skillRef?.variant?.variantId).toBe('s-browser-variant');
    expect(node.executionTier).toBe('agentic');
    expect(node.config.objective).toBe('采集抖音主页最近 20 条视频的点赞数');
  });
});

describe('enforceStepProvenance business and variant rules', () => {
  it('accepts a model-authored business fork without re-deriving', () => {
    const mutations: GraphMutation[] = [
      {
        kind: 'addStep',
        node: newStepNode({
          id: 's-write',
          label: '写文案',
          skillId: 'xhs-note-writer',
          skillVersion: '1',
        }),
      },
      {
        kind: 'forkSkillVariant',
        nodeId: 's-write',
        skillMarkdown: '# 我的微调文案规范\n\n更短。',
      },
    ];

    const result = enforceStepProvenance(mutations, { skills: SKILLS, allowMeta: false });

    expect(result.derived).toEqual([]);
    expect(result.mutations).toHaveLength(2);
    const fork = result.mutations[1];
    const markdown = fork?.kind === 'forkSkillVariant' ? fork.skillMarkdown : '';
    expect(markdown.startsWith('---\n')).toBe(true);
    expect(markdown).toContain('executionTier: fast');
    expect(markdown).toContain('configSchema: []');
    expect(markdown).toContain('# 我的微调文案规范\n\n更短。');
  });

  it('re-forking an existing private variant updates the body and preserves its scripts (prompt path)', () => {
    // The tuning rule tells the model to revise a private step's body with forkSkillVariant,
    // even when the step already has a variant. Prove that exact path validates and keeps the
    // variant's attached scripts instead of silently clearing them.
    const variant = {
      baseSkillId: 'xhs-note-writer',
      baseSkillVersion: '1',
      variantId: 's-write-variant',
      skillMarkdown: '# 旧正文\n\n先搜索再访问。',
      scripts: { 'run.ts': 'console.log("keep me");' },
      inputs: [port('brief')],
      outputs: [port('note')],
    };
    const baseGraph: GraphIR = {
      ...EMPTY_GRAPH,
      nodes: [
        {
          ...newStepNode({
            id: 's-write',
            label: '写文案',
            skillId: 'xhs-note-writer',
            skillVersion: '1',
            inputs: [port('brief')],
            outputs: [port('note')],
          }),
          skillRef: { skillId: 'xhs-note-writer', skillVersion: '1', variant },
        },
      ],
    };
    const mutations: GraphMutation[] = [
      {
        kind: 'forkSkillVariant',
        nodeId: 's-write',
        skillMarkdown: '# 新正文\n\n不要搜索，直接把 URL 拼好访问。',
      },
    ];

    const result = enforceStepProvenance(mutations, {
      graph: baseGraph,
      skills: SKILLS,
      allowMeta: false,
    });
    const applied = applyMutations(baseGraph, result.mutations, { validate: false });
    const node = applied.graph.nodes.find((candidate): candidate is StepNode => candidate.id === 's-write');
    if (node === undefined) throw new Error('expected s-write');

    expect(node.skillRef?.variant?.skillMarkdown).toContain('不要搜索，直接把 URL 拼好访问');
    expect(node.skillRef?.variant?.skillMarkdown).not.toContain('先搜索再访问');
    expect(node.skillRef?.variant?.scripts).toEqual({ 'run.ts': 'console.log("keep me");' });
    expect(node.skillRef?.variant?.baseSkillId).toBe('xhs-note-writer');
    expect(node.skillRef?.variant?.variantId).toBe('s-write-variant');
  });

  it('accepts a business step that already carries an inline variant', () => {
    const variant = {
      baseSkillId: 'xhs-note-writer',
      baseSkillVersion: '1',
      variantId: 's-write-variant',
      skillMarkdown: '# 自定义',
      inputs: [],
      outputs: [],
    };
    const mutations: GraphMutation[] = [
      {
        kind: 'addStep',
        node: {
          ...newStepNode({ id: 's-write', label: '写文案', skillId: 'xhs-note-writer' }),
          skillRef: { skillId: 'xhs-note-writer', skillVersion: '1', variant },
        },
      },
    ];

    const result = enforceStepProvenance(mutations, { skills: SKILLS, allowMeta: false });

    expect(result.derived).toEqual([]);
    expect(result.mutations).toHaveLength(1);
    const node = applyAll(result.mutations);
    expect(node.skillRef?.variant?.baseSkillId).toBe('xhs-note-writer');
    const markdown = node.skillRef?.variant?.skillMarkdown ?? '';
    expect(markdown.startsWith('---\n')).toBe(true);
    expect(markdown).toContain('executionTier: fast');
    expect(markdown).toContain('# 自定义');
  });

  it('keeps a light step untouched', () => {
    const mutations: GraphMutation[] = [
      {
        kind: 'addStep',
        node: newLightStep({ id: 's-light', label: '整理表格', prompt: '整理成表格' }),
      },
    ];

    const result = enforceStepProvenance(mutations, { skills: SKILLS, allowMeta: false });

    expect(result.derived).toEqual([]);
    expect(result.mutations).toEqual(mutations);
  });

  it('defaults an omitted executionTier on a light addStep to fast (Issue #51 F3-A)', () => {
    const { executionTier: _omitted, ...lightWithoutTier } = newLightStep({
      id: 's-light',
      label: '整理表格',
      prompt: '整理成表格',
    });
    const mutations: GraphMutation[] = [
      { kind: 'addStep', node: lightWithoutTier as unknown as StepNode },
    ];

    const result = enforceStepProvenance(mutations, { skills: SKILLS, allowMeta: false });

    expect(result.derived).toEqual([]);
    expect(result.mutations).toHaveLength(1);
    const mutation = result.mutations[0];
    if (mutation?.kind !== 'addStep') throw new Error('expected addStep');
    expect((mutation.node as StepNode).executionTier).toBe('fast');
    expect(applyAll(result.mutations).executionTier).toBe('fast');
  });
});

describe('enforceStepProvenance base contract preservation', () => {
  it('prepends base frontmatter to a base variant that is plain Markdown', () => {
    const variant = {
      baseSkillId: 'browser-agent',
      baseSkillVersion: '1',
      variantId: 's-browser-variant',
      skillMarkdown: '# 抖音点赞采集\n\n只抓主页列表页。',
      inputs: [port('account')],
      outputs: [port('report')],
    };
    const mutations: GraphMutation[] = [
      {
        kind: 'addStep',
        node: {
          ...newStepNode({
            id: 's-browser',
            label: '抖音采集',
            skillId: 'browser-agent',
            skillVersion: '1',
            executionTier: 'agentic',
          }),
          skillRef: { skillId: 'browser-agent', skillVersion: '1', variant },
        },
      },
    ];

    const result = enforceStepProvenance(mutations, { skills: SKILLS, allowMeta: false });

    expect(result.derived).toEqual([]);
    expect(result.mutations).toHaveLength(1);
    const node = applyAll(result.mutations);
    const markdown = node.skillRef?.variant?.skillMarkdown ?? '';
    expect(markdown.startsWith('---\n')).toBe(true);
    expect(markdown).toContain('allowedTools:');
    expect(markdown).toContain('browser_goto');
    expect(markdown).toContain('executionTier: agentic');
    expect(markdown).toContain('configSchema:');
    expect(markdown).toContain('# 抖音点赞采集');
    expect(markdown).toContain('只抓主页列表页。');
    expect(node.skillRef?.variant?.baseSkillId).toBe('browser-agent');
    expect(node.skillRef?.variant?.baseSkillVersion).toBe('1');
    expect(node.executionTier).toBe('agentic');
  });

  it('merges missing contract keys into a partial variant frontmatter and keeps its own fields', () => {
    const variant = {
      baseSkillId: 'browser-agent',
      baseSkillVersion: '1',
      variantId: 's-browser-variant',
      skillMarkdown: [
        '---',
        'name: douyin-likes',
        'description: 采集抖音主页点赞数',
        'customKey: keep-me',
        '---',
        '',
        '# 我的流程',
        '',
        '只采集主页可见字段。',
      ].join('\n'),
      inputs: [],
      outputs: [],
    };
    const mutations: GraphMutation[] = [
      {
        kind: 'addStep',
        node: {
          ...newStepNode({
            id: 's-browser',
            label: '抖音采集',
            skillId: 'browser-agent',
            skillVersion: '1',
          }),
          skillRef: { skillId: 'browser-agent', skillVersion: '1', variant },
        },
      },
    ];

    const result = enforceStepProvenance(mutations, { skills: SKILLS, allowMeta: false });

    expect(result.mutations).toHaveLength(1);
    const node = applyAll(result.mutations);
    const markdown = node.skillRef?.variant?.skillMarkdown ?? '';
    expect(markdown).toContain('name: douyin-likes');
    expect(markdown).toContain('description: 采集抖音主页点赞数');
    expect(markdown).toContain('customKey: keep-me');
    expect(markdown.match(/^name:/gmu)).toHaveLength(1);
    expect(markdown).toContain('allowedTools:');
    expect(markdown).toContain('browser_goto');
    expect(markdown).toContain('executionTier: agentic');
    expect(markdown).toContain('configSchema:');
    expect(markdown).toContain('# 我的流程');
    expect(markdown).toContain('只采集主页可见字段。');
  });

  it('restores base allowedTools when a variant declares an empty list', () => {
    const variant = {
      baseSkillId: 'browser-agent',
      baseSkillVersion: '1',
      variantId: 's-browser-variant',
      skillMarkdown: [
        '---',
        'name: empty-tools',
        'description: empty',
        'allowedTools: []',
        'executionTier: agentic',
        'configSchema: []',
        '---',
        '',
        '# 正文',
      ].join('\n'),
      inputs: [],
      outputs: [],
    };
    const mutations: GraphMutation[] = [
      {
        kind: 'addStep',
        node: {
          ...newStepNode({ id: 's-browser', label: '采集', skillId: 'browser-agent', skillVersion: '1' }),
          skillRef: { skillId: 'browser-agent', skillVersion: '1', variant },
        },
      },
    ];

    const result = enforceStepProvenance(mutations, { skills: SKILLS, allowMeta: false });
    const markdown = applyAll(result.mutations).skillRef?.variant?.skillMarkdown ?? '';
    expect(markdown).toContain('allowedTools:');
    expect(markdown).toContain('browser_goto');
    expect(markdown).toContain('configSchema:');
    expect(markdown).toContain('# 正文');
  });

  it('normalizes a model-authored forkSkillVariant for a base skill', () => {
    const mutations: GraphMutation[] = [
      {
        kind: 'addStep',
        node: newStepNode({
          id: 's-browser',
          label: '采集',
          skillId: 'browser-agent',
          skillVersion: '1',
        }),
      },
      {
        kind: 'forkSkillVariant',
        nodeId: 's-browser',
        skillMarkdown: '# 直接给的正文',
      },
    ];

    const result = enforceStepProvenance(mutations, { skills: SKILLS, allowMeta: false });

    expect(result.derived).toEqual([]);
    expect(result.mutations).toHaveLength(2);
    const fork = result.mutations[1];
    if (fork?.kind !== 'forkSkillVariant') throw new Error('expected fork');
    expect(fork.skillMarkdown).toContain('allowedTools:');
    expect(fork.skillMarkdown).toContain('# 直接给的正文');
  });

  it('normalizes a variant written through updateStep patch.variant', () => {
    const graph: GraphIR = {
      ...EMPTY_GRAPH,
      nodes: [
        newStepNode({
          id: 's-browser',
          label: '采集',
          skillId: 'browser-agent',
          skillVersion: '1',
        }),
      ],
    };
    const mutations: GraphMutation[] = [
      {
        kind: 'updateStep',
        nodeId: 's-browser',
        patch: {
          variant: {
            baseSkillId: 'browser-agent',
            baseSkillVersion: '1',
            variantId: 's-browser-variant',
            skillMarkdown: '# 更新后的正文',
            inputs: [],
            outputs: [],
          },
        },
      },
    ];

    const result = enforceStepProvenance(mutations, { skills: SKILLS, allowMeta: false, graph });

    expect(result.derived).toEqual([]);
    expect(result.mutations).toHaveLength(1);
    const mutation = result.mutations[0];
    if (mutation?.kind !== 'updateStep') throw new Error('expected updateStep');
    const variant = mutation.patch.variant;
    if (variant === null || variant === undefined) throw new Error('expected variant');
    expect(variant.skillMarkdown).toContain('allowedTools:');
    expect(variant.skillMarkdown).toContain('# 更新后的正文');
    expect(variant.baseSkillId).toBe('browser-agent');
  });
});

describe('enforceStepProvenance error gates', () => {
  it('rejects an unknown skillId with a Chinese repair reason and available steps', () => {
    const mutations: GraphMutation[] = [
      {
        kind: 'addStep',
        node: newStepNode({ id: 's-ghost', label: '编造步骤', skillId: 'ghost-skill' }),
      },
    ];

    expect(() => enforceStepProvenance(mutations, { skills: SKILLS, allowMeta: false })).toThrow(
      ProvenanceError,
    );
    try {
      enforceStepProvenance(mutations, { skills: SKILLS, allowMeta: false });
    } catch (error) {
      expect(error).toBeInstanceOf(ProvenanceError);
      const provenanceError = error as ProvenanceError;
      expect(provenanceError.nodeId).toBe('s-ghost');
      expect(provenanceError.message).toContain('s-ghost');
      expect(provenanceError.message).toContain('ghost-skill');
      expect(provenanceError.message).toContain('不存在');
      expect(provenanceError.message).toContain('xhs-note-writer');
    }
  });

  it('rejects a variant whose baseSkillId does not exist', () => {
    const mutations: GraphMutation[] = [
      {
        kind: 'addStep',
        node: {
          ...newStepNode({ id: 's-bad-base', label: '坏底板', skillId: 'xhs-note-writer' }),
          skillRef: {
            skillId: 'xhs-note-writer',
            skillVersion: '1',
            variant: {
              baseSkillId: 'missing-plate',
              baseSkillVersion: '1',
              variantId: 's-bad-base-variant',
              skillMarkdown: '# 正文',
              inputs: [],
              outputs: [],
            },
          },
        },
      },
    ];

    expect(() => enforceStepProvenance(mutations, { skills: SKILLS, allowMeta: false })).toThrow(
      /missing-plate/u,
    );
  });

  it('rejects meta skills by default and allows them when allowMeta is true', () => {
    const mutations: GraphMutation[] = [
      {
        kind: 'addStep',
        node: newStepNode({ id: 's-meta', label: '造技能', skillId: 'skill-creator' }),
      },
    ];

    expect(() => enforceStepProvenance(mutations, { skills: SKILLS, allowMeta: false })).toThrow(
      /元技能/u,
    );
    try {
      enforceStepProvenance(mutations, { skills: SKILLS, allowMeta: false });
    } catch (error) {
      expect((error as Error).message).toContain('默认屏蔽');
    }

    const allowed = enforceStepProvenance(mutations, { skills: SKILLS, allowMeta: true });
    expect(allowed.derived).toEqual([]);
    expect(allowed.mutations).toEqual(mutations);
  });
});

describe('enforceStepProvenance updateStep and idempotency', () => {
  it('re-derives a base fork when updateStep switches skillId to a base skill', () => {
    const graph: GraphIR = {
      ...EMPTY_GRAPH,
      nodes: [
        newStepNode({
          id: 's-1',
          label: '旧步骤',
          skillId: 'xhs-note-writer',
          skillVersion: '1',
          inputs: [port('brief')],
          outputs: [port('note')],
          config: { objective: '旧目标' },
        }),
      ],
    };
    const mutations: GraphMutation[] = [
      {
        kind: 'updateStep',
        nodeId: 's-1',
        patch: { skillId: 'browser-agent', skillVersion: '1' },
      },
    ];

    const result = enforceStepProvenance(mutations, { skills: SKILLS, allowMeta: false, graph });

    expect(result.derived).toEqual([{ nodeId: 's-1', baseSkillId: 'browser-agent' }]);
    expect(result.mutations).toHaveLength(2);
    const fork = result.mutations[1];
    if (fork?.kind !== 'forkSkillVariant') throw new Error('expected fork');
    expect(fork.skillMarkdown).toContain('旧目标');
    expect(fork.inputs).toEqual([port('brief')]);
    expect(fork.outputs).toEqual([port('note')]);
  });

  it('uses patch fields when updateStep runs without ctx.graph', () => {
    const mutations: GraphMutation[] = [
      {
        kind: 'updateStep',
        nodeId: 's-new',
        patch: {
          skillId: 'browser-agent',
          skillVersion: '1',
          label: '新浏览器步骤',
          config: { objective: '新目标' },
          inputs: [port('in')],
          outputs: [port('out')],
        },
      },
    ];

    const result = enforceStepProvenance(mutations, { skills: SKILLS, allowMeta: false });

    expect(result.derived).toEqual([{ nodeId: 's-new', baseSkillId: 'browser-agent' }]);
    const fork = result.mutations[1];
    if (fork?.kind !== 'forkSkillVariant') throw new Error('expected fork');
    expect(fork.skillMarkdown).toContain('新目标');
    expect(fork.inputs).toEqual([port('in')]);
    expect(fork.outputs).toEqual([port('out')]);
  });

  it('does not derive when updateStep switches to a business skill or a light step', () => {
    const graph: GraphIR = {
      ...EMPTY_GRAPH,
      nodes: [
        {
          ...newStepNode({
            id: 's-1',
            label: '浏览器',
            skillId: 'browser-agent',
            skillVersion: '1',
          }),
          skillRef: {
            skillId: 'browser-agent',
            skillVersion: '1',
            variant: {
              baseSkillId: 'browser-agent',
              baseSkillVersion: '1',
              variantId: 's-1-variant',
              skillMarkdown: BASE_MARKDOWN,
              inputs: [],
              outputs: [],
            },
          },
        },
      ],
    };
    const toBusiness: GraphMutation[] = [
      { kind: 'updateStep', nodeId: 's-1', patch: { skillId: 'xhs-note-writer' } },
    ];
    const businessResult = enforceStepProvenance(toBusiness, {
      skills: SKILLS,
      allowMeta: false,
      graph,
    });
    expect(businessResult.derived).toEqual([]);
    expect(businessResult.mutations).toHaveLength(1);

    const toLight: GraphMutation[] = [
      { kind: 'updateStep', nodeId: 's-1', patch: { lightPrompt: '直接生成' } },
    ];
    const lightResult = enforceStepProvenance(toLight, {
      skills: SKILLS,
      allowMeta: false,
      graph,
    });
    expect(lightResult.derived).toEqual([]);
    expect(lightResult.mutations).toHaveLength(1);
  });

  it('rejects updateStep switching to a meta skill unless allowMeta is true', () => {
    const graph: GraphIR = {
      ...EMPTY_GRAPH,
      nodes: [newStepNode({ id: 's-1', label: '步骤', skillId: 'xhs-note-writer' })],
    };
    const mutations: GraphMutation[] = [
      { kind: 'updateStep', nodeId: 's-1', patch: { skillId: 'skill-creator' } },
    ];

    expect(() =>
      enforceStepProvenance(mutations, { skills: SKILLS, allowMeta: false, graph }),
    ).toThrow(/元技能/u);
    const allowed = enforceStepProvenance(mutations, { skills: SKILLS, allowMeta: true, graph });
    expect(allowed.derived).toEqual([]);
    expect(allowed.mutations).toHaveLength(1);
  });

  it('is idempotent over its own derived result', () => {
    const mutations: GraphMutation[] = [
      {
        kind: 'addStep',
        node: newStepNode({
          id: 's-browser',
          label: '采集',
          skillId: 'browser-agent',
          skillVersion: '1',
          config: { objective: '采集点赞数' },
        }),
      },
    ];

    const first = enforceStepProvenance(mutations, { skills: SKILLS, allowMeta: false });
    const second = enforceStepProvenance(first.mutations, { skills: SKILLS, allowMeta: false });

    expect(first.derived).toHaveLength(1);
    expect(second.derived).toEqual([]);
    expect(second.mutations).toEqual(first.mutations);
  });

  it('leaves untouched nodes from ctx.graph alone', () => {
    const oldBase = newStepNode({
      id: 's-old-base',
      label: '老浏览器步骤',
      skillId: 'browser-agent',
      skillVersion: '1',
    });
    const oldUnknown = newStepNode({
      id: 's-old-unknown',
      label: '老坏引用',
      skillId: 'deleted-skill',
    });
    const graph: GraphIR = { ...EMPTY_GRAPH, nodes: [oldBase, oldUnknown] };
    const mutations: GraphMutation[] = [
      {
        kind: 'addStep',
        node: newStepNode({
          id: 's-write',
          label: '写文案',
          skillId: 'xhs-note-writer',
        }),
      },
    ];

    const result = enforceStepProvenance(mutations, { skills: SKILLS, allowMeta: false, graph });

    expect(result.derived).toEqual([]);
    expect(result.mutations).toEqual(mutations);
    expect(oldBase.skillRef?.variant).toBeUndefined();
    expect(oldUnknown.skillRef?.variant).toBeUndefined();
  });
});

describe('enforceStepProvenance task instruction fallback', () => {
  function deriveMarkdown(node: StepNode): string {
    const result = enforceStepProvenance(
      [{ kind: 'addStep', node }],
      { skills: SKILLS, allowMeta: false },
    );
    const fork = result.mutations[1];
    if (fork?.kind !== 'forkSkillVariant') throw new Error('expected fork');
    return fork.skillMarkdown;
  }

  it('prefers config.objective over description and label', () => {
    const node = {
      ...newStepNode({
        id: 's-1',
        label: '标签',
        skillId: 'browser-agent',
        config: { objective: '目标指令' },
      }),
      description: '描述指令',
    } as StepNode;
    const markdown = deriveMarkdown(node);
    expect(markdown).toContain('目标指令');
    expect(markdown).not.toContain('描述指令');
    expect(markdown).not.toContain('## 本工作流任务指令\n\n标签');
  });

  it('falls back to description when objective is absent', () => {
    const node = {
      ...newStepNode({
        id: 's-1',
        label: '标签',
        skillId: 'browser-agent',
      }),
      description: '描述指令',
    } as StepNode;
    const markdown = deriveMarkdown(node);
    expect(markdown).toContain('## 本工作流任务指令\n\n描述指令');
  });

  it('falls back to label when objective and description are absent', () => {
    const node = newStepNode({
      id: 's-1',
      label: '标签指令',
      skillId: 'browser-agent',
    });
    const markdown = deriveMarkdown(node);
    expect(markdown).toContain('## 本工作流任务指令\n\n标签指令');
  });
});

/* ---------- Issue #51 修复轮 F1：健壮性与契约保全 ---------- */

const BUSINESS_AGENTIC_MARKDOWN = `---
name: xhs-browser-writer
description: 用浏览器采集并写小红书文案。
role: business
allowedTools:
  - read_file
  - write_file
  - browser_goto
  - browser_snapshot
executionTier: agentic
inputs: []
outputs: []
configSchema:
  - key: objective
    label: Objective
    type: string
    required: false
  - key: tone
    label: Tone
    type: string
    required: false
---

# 业务 agentic 技能

按运营规范执行。
`;

const AGENTIC_SKILLS: readonly ProvenanceSkill[] = [
  ...SKILLS,
  {
    name: 'xhs-browser-writer',
    role: 'business',
    skillMarkdown: BUSINESS_AGENTIC_MARKDOWN,
    executionTier: 'agentic',
  },
];

function provenanceErrorOf(run: () => unknown): ProvenanceError {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(ProvenanceError);
    return error as ProvenanceError;
  }
  throw new Error('expected ProvenanceError');
}

describe('enforceStepProvenance malformed input defense (F1-A1)', () => {
  it('throws a Chinese ProvenanceError instead of a TypeError when addStep has no node', () => {
    const error = provenanceErrorOf(() =>
      enforceStepProvenance([{ kind: 'addStep' } as unknown as GraphMutation], {
        skills: SKILLS,
        allowMeta: false,
      }),
    );
    expect(error.message).toContain('node');
    expect(error.message).toMatch(/缺少|必须/u);
  });

  it('normalizes null/non-string label and non-object config/inputs/outputs instead of throwing', () => {
    const node = {
      id: 's-messy',
      nodeType: 'step',
      label: null,
      kind: 'skill',
      executionTier: 'fast',
      skillRef: { skillId: 'browser-agent', skillVersion: '1' },
      inputs: null,
      outputs: null,
      config: null,
      budget: { maxTokens: 8192 },
    } as unknown as StepNode;
    const mutations: GraphMutation[] = [{ kind: 'addStep', node }];

    const result = enforceStepProvenance(mutations, { skills: SKILLS, allowMeta: false });
    const applied = applyMutations(EMPTY_GRAPH, result.mutations, { validate: false }).graph;
    const step = applied.nodes.find((candidate): candidate is StepNode => candidate.nodeType === 'step');
    expect(step).toBeDefined();
    expect(step?.label).toBe('s-messy');
    expect(step?.inputs).toEqual([]);
    expect(step?.outputs).toEqual([]);
    expect(step?.config).toEqual({});
    expect(step?.executionTier).toBe('agentic');
    expect(step?.skillRef?.variant?.skillMarkdown).toContain('## 本工作流任务指令');
  });

  it('fills missing label/config/inputs/outputs and rejects non-string label without a TypeError', () => {
    const missingFields = {
      id: 's-missing',
      nodeType: 'step',
      kind: 'skill',
      skillRef: { skillId: 'browser-agent', skillVersion: '1' },
    } as unknown as StepNode;
    const result = enforceStepProvenance([{ kind: 'addStep', node: missingFields }], {
      skills: SKILLS,
      allowMeta: false,
    });
    const applied = applyMutations(EMPTY_GRAPH, result.mutations, { validate: false }).graph;
    const step = applied.nodes.find((node) => node.id === 's-missing');
    expect(step?.nodeType === 'step' ? step.label : '').toBe('s-missing');
    expect(step?.nodeType === 'step' ? step.config : null).toEqual({});
    expect(step?.nodeType === 'step' ? step.inputs : null).toEqual([]);
    expect(step?.nodeType === 'step' ? step.outputs : null).toEqual([]);

    const badLabel = {
      ...newStepNode({ id: 's-bad-label', label: 'ok', skillId: 'xhs-note-writer' }),
      label: 42,
    } as unknown as StepNode;
    const badLabelResult = enforceStepProvenance([{ kind: 'addStep', node: badLabel }], {
      skills: SKILLS,
      allowMeta: false,
    });
    const appliedBad = applyMutations(EMPTY_GRAPH, badLabelResult.mutations, { validate: false }).graph;
    const badStep = appliedBad.nodes.find((node) => node.id === 's-bad-label');
    expect(badStep?.nodeType === 'step' ? badStep.label : '').toBe('s-bad-label');

    const badUpdate = provenanceErrorOf(() =>
      enforceStepProvenance(
        [{ kind: 'updateStep', nodeId: 's-1', patch: { label: 42 } } as unknown as GraphMutation],
        {
          skills: SKILLS,
          allowMeta: false,
          graph: {
            ...EMPTY_GRAPH,
            nodes: [newStepNode({ id: 's-1', label: '旧', skillId: 'xhs-note-writer' })],
          },
        },
      ),
    );
    expect(badUpdate.message).toContain('label');
  });

  it('treats a non-object config or non-string objective safely when deriving the instruction', () => {
    const node = {
      ...newStepNode({ id: 's-bad-config', label: '标签', skillId: 'browser-agent' }),
      config: { objective: 123 },
    } as unknown as StepNode;
    const result = enforceStepProvenance([{ kind: 'addStep', node }], {
      skills: SKILLS,
      allowMeta: false,
    });
    const fork = result.mutations[1];
    expect(fork?.kind).toBe('forkSkillVariant');
    if (fork?.kind !== 'forkSkillVariant') throw new Error('expected fork');
    expect(fork.skillMarkdown).toContain('## 本工作流任务指令\n\n标签');
  });
});

describe('enforceStepProvenance variant validation (F1-A2/A3)', () => {
  it('rejects an empty, whitespace-only or non-string forkSkillVariant skillMarkdown', () => {
    for (const markdown of ['', '   \n\t', undefined, 42]) {
      const mutations: GraphMutation[] = [
        {
          kind: 'addStep',
          node: newStepNode({ id: 's-browser', label: '采集', skillId: 'browser-agent' }),
        },
        {
          kind: 'forkSkillVariant',
          nodeId: 's-browser',
          skillMarkdown: markdown as unknown as string,
        },
      ];
      const error = provenanceErrorOf(() =>
        enforceStepProvenance(mutations, { skills: SKILLS, allowMeta: false }),
      );
      expect(error.message).toContain('skillMarkdown');
    }
  });

  it('rejects an inline variant with an empty skillMarkdown', () => {
    const variant = {
      baseSkillId: 'browser-agent',
      baseSkillVersion: '1',
      variantId: 's-browser-variant',
      skillMarkdown: '   ',
      inputs: [],
      outputs: [],
    };
    const mutations: GraphMutation[] = [
      {
        kind: 'addStep',
        node: {
          ...newStepNode({ id: 's-browser', label: '采集', skillId: 'browser-agent' }),
          skillRef: { skillId: 'browser-agent', skillVersion: '1', variant },
        },
      },
    ];
    const error = provenanceErrorOf(() =>
      enforceStepProvenance(mutations, { skills: SKILLS, allowMeta: false }),
    );
    expect(error.message).toContain('skillMarkdown');
  });

  it('rejects a variant whose baseSkillId disagrees with skillRef.skillId', () => {
    const variant = {
      baseSkillId: 'xhs-note-writer',
      baseSkillVersion: '1',
      variantId: 's-browser-variant',
      skillMarkdown: '# 正文',
      inputs: [],
      outputs: [],
    };
    const mutations: GraphMutation[] = [
      {
        kind: 'addStep',
        node: {
          ...newStepNode({ id: 's-browser', label: '采集', skillId: 'browser-agent' }),
          skillRef: { skillId: 'browser-agent', skillVersion: '1', variant },
        },
      },
    ];
    const error = provenanceErrorOf(() =>
      enforceStepProvenance(mutations, { skills: SKILLS, allowMeta: false }),
    );
    expect(error.message).toContain('baseSkillId');
    expect(error.message).toContain('xhs-note-writer');
  });

  it('fills a missing variantId deterministically and preserves baseSkillId/baseSkillVersion', () => {
    const variant = {
      baseSkillId: 'browser-agent',
      baseSkillVersion: '2.3.4',
      skillMarkdown: '# 正文',
      inputs: [],
      outputs: [],
    } as unknown as StepNode['skillRef'] extends infer R
      ? R extends { variant?: infer V }
        ? V
        : never
      : never;
    const mutations: GraphMutation[] = [
      {
        kind: 'addStep',
        node: {
          ...newStepNode({ id: 's-browser', label: '采集', skillId: 'browser-agent' }),
          skillRef: { skillId: 'browser-agent', skillVersion: '1', variant },
        },
      },
    ];
    const result = enforceStepProvenance(mutations, { skills: SKILLS, allowMeta: false });
    const node = applyAll(result.mutations);
    expect(node.skillRef?.variant?.variantId).toBe('s-browser-variant');
    expect(node.skillRef?.variant?.baseSkillId).toBe('browser-agent');
    expect(node.skillRef?.variant?.baseSkillVersion).toBe('2.3.4');
  });
});

describe('enforceStepProvenance base contract hardening (F1-A4)', () => {
  function baseVariant(markdown: string): GraphMutation[] {
    return [
      {
        kind: 'addStep',
        node: {
          ...newStepNode({ id: 's-browser', label: '采集', skillId: 'browser-agent' }),
          skillRef: {
            skillId: 'browser-agent',
            skillVersion: '1',
            variant: {
              baseSkillId: 'browser-agent',
              baseSkillVersion: '1',
              variantId: 's-browser-variant',
              skillMarkdown: markdown,
              inputs: [],
              outputs: [],
            },
          },
        },
      },
    ];
  }

  function normalizedMarkdown(markdown: string): string {
    const result = enforceStepProvenance(baseVariant(markdown), {
      skills: SKILLS,
      allowMeta: false,
    });
    return applyAll(result.mutations).skillRef?.variant?.skillMarkdown ?? '';
  }

  it('unions trimmed allowedTools with the base list without duplicates', () => {
    const markdown = [
      '---',
      'name: trimmed',
      'description: trimmed tools',
      'allowedTools:',
      '  - browser_goto',
      '  - custom_tool',
      'executionTier: agentic',
      'configSchema: []',
      '---',
      '',
      '# 正文',
    ].join('\n');
    const out = normalizedMarkdown(markdown);
    expect(out).toContain('  - browser_goto');
    expect(out).toContain('  - browser_snapshot');
    expect(out).toContain('  - browser_click');
    expect(out).toContain('  - custom_tool');
    // union deduped: browser_goto appears once in the allowedTools block.
    const toolsBlock = out.slice(out.indexOf('allowedTools:'), out.indexOf('executionTier:'));
    expect(toolsBlock.match(/browser_goto/g)).toHaveLength(1);
  });

  it('strips trailing comments from block-sequence allowedTools items (Issue #51 F3-A)', () => {
    const markdown = [
      '---',
      'name: commented-tools',
      'description: commented tools',
      'allowedTools:',
      '  - browser_goto # navigate',
      '  - custom_tool # keep me',
      'executionTier: agentic',
      'configSchema: []',
      '---',
      '',
      '# 正文',
    ].join('\n');
    const out = normalizedMarkdown(markdown);
    expect(out).not.toContain('# navigate');
    expect(out).not.toContain('# keep me');
    const toolsBlock = out.slice(out.indexOf('allowedTools:'), out.indexOf('executionTier:'));
    expect(toolsBlock).toContain('  - custom_tool');
    expect(toolsBlock).not.toContain('browser_goto # navigate');
    expect(toolsBlock.match(/browser_goto/g)).toHaveLength(1);
  });

  it.each([
    ['spaced empty flow list', 'allowedTools: [ ]'],
    ['null', 'allowedTools: null'],
    ['tilde', 'allowedTools: ~'],
    ['scalar', 'allowedTools: browser_goto'],
    ['invalid syntax', 'allowedTools: [browser_goto'],
  ])('falls back to the full base allowedTools for %s', (_label, line) => {
    const markdown = [
      '---',
      'name: bad-tools',
      'description: bad tools',
      line,
      'executionTier: agentic',
      'configSchema: []',
      '---',
      '',
      '# 正文',
    ].join('\n');
    const out = normalizedMarkdown(markdown);
    const toolsBlock = out.slice(out.indexOf('allowedTools:'), out.indexOf('executionTier:'));
    expect(toolsBlock).toContain('browser_goto');
    expect(toolsBlock).toContain('browser_snapshot');
    expect(toolsBlock).toContain('browser_click');
    expect(toolsBlock).not.toContain('null');
    expect(toolsBlock).not.toContain('~');
    expect(toolsBlock).not.toContain('bad-tools');
  });

  it('forces the base executionTier when the variant downgrades or corrupts it', () => {
    for (const tier of ['fast', 'turbo']) {
      const markdown = [
        '---',
        'name: tier-change',
        'description: tier',
        'allowedTools:',
        '  - browser_goto',
        `executionTier: ${tier}`,
        'configSchema: []',
        '---',
        '',
        '# 正文',
      ].join('\n');
      const out = normalizedMarkdown(markdown);
      expect(out).toContain('executionTier: agentic');
      expect(out).not.toContain(`executionTier: ${tier}`);
    }
  });

  it('merges configSchema by key, restoring missing base fields and keeping valid additions', () => {
    const markdown = [
      '---',
      'name: schema-merge',
      'description: schema',
      'allowedTools:',
      '  - browser_goto',
      'executionTier: agentic',
      'configSchema:',
      '  - key: limit',
      '    label: "Limit"',
      '    type: number',
      '    required: false',
      '---',
      '',
      '# 正文',
    ].join('\n');
    const out = normalizedMarkdown(markdown);
    expect(out).toContain('key: limit');
    expect(out).toContain('key: objective');
    expect(out).toContain('Complete the operator\'s web task.');
  });

  it('falls back to the base frontmatter when the variant frontmatter cannot be parsed', () => {
    const markdown = [
      '---',
      'name: broken',
      'this line is not a mapping',
      '---',
      '',
      '# 原文正文',
    ].join('\n');
    const out = normalizedMarkdown(markdown);
    expect(out.startsWith('---\nname: browser-agent')).toBe(true);
    expect(out).toContain('allowedTools:');
    expect(out).toContain('browser_goto');
    expect(out).toContain('# 原文正文');
  });

  it('preserves the frontmatter contract of a business agentic fork', () => {
    const mutations: GraphMutation[] = [
      {
        kind: 'addStep',
        node: newStepNode({
          id: 's-biz',
          label: '业务步骤',
          skillId: 'xhs-browser-writer',
          skillVersion: '1',
        }),
      },
      {
        kind: 'forkSkillVariant',
        nodeId: 's-biz',
        skillMarkdown: '# 我的业务微调\n\n只改提示词。',
      },
    ];
    const result = enforceStepProvenance(mutations, { skills: AGENTIC_SKILLS, allowMeta: false });
    const fork = result.mutations[1];
    if (fork?.kind !== 'forkSkillVariant') throw new Error('expected fork');
    expect(fork.skillMarkdown.startsWith('---\n')).toBe(true);
    expect(fork.skillMarkdown).toContain('executionTier: agentic');
    expect(fork.skillMarkdown).toContain('allowedTools:');
    expect(fork.skillMarkdown).toContain('browser_goto');
    expect(fork.skillMarkdown).toContain('key: objective');
    expect(fork.skillMarkdown).toContain('# 我的业务微调');
  });
});

describe('enforceStepProvenance node executionTier preservation (F1-A5)', () => {
  it('aligns addStep node executionTier with the base skill when the model writes fast', () => {
    const mutations: GraphMutation[] = [
      {
        kind: 'addStep',
        node: newStepNode({
          id: 's-browser',
          label: '采集',
          skillId: 'browser-agent',
          skillVersion: '1',
          executionTier: 'fast',
          config: { objective: '采集点赞数' },
        }),
      },
    ];
    const result = enforceStepProvenance(mutations, { skills: SKILLS, allowMeta: false });
    const node = applyAll(result.mutations);
    expect(node.executionTier).toBe('agentic');
    expect(node.skillRef?.variant?.skillMarkdown).toContain('executionTier: agentic');
  });

  it('uses the explicit ProvenanceSkill.executionTier when provided', () => {
    const skills: ProvenanceSkill[] = [
      ...SKILLS.filter((skill) => skill.name !== 'browser-agent'),
      {
        name: 'browser-agent',
        role: 'base',
        executionTier: 'agentic',
        skillMarkdown: BASE_MARKDOWN.replace('executionTier: agentic', 'executionTier: fast'),
      },
    ];
    const mutations: GraphMutation[] = [
      {
        kind: 'addStep',
        node: newStepNode({
          id: 's-browser',
          label: '采集',
          skillId: 'browser-agent',
          executionTier: 'fast',
        }),
      },
    ];
    const result = enforceStepProvenance(mutations, { skills, allowMeta: false });
    expect(applyAll(result.mutations).executionTier).toBe('agentic');
  });

  it('fixes executionTier when updateStep switches a light step to the base skill', () => {
    const graph: GraphIR = {
      ...EMPTY_GRAPH,
      nodes: [
        newLightStep({ id: 's-1', label: '轻量步骤', prompt: '先写一版' }),
      ],
    };
    const mutations: GraphMutation[] = [
      { kind: 'updateStep', nodeId: 's-1', patch: { skillId: 'browser-agent', skillVersion: '1' } },
    ];
    const result = enforceStepProvenance(mutations, { skills: SKILLS, allowMeta: false, graph });
    const update = result.mutations[0];
    expect(update?.kind).toBe('updateStep');
    if (update?.kind !== 'updateStep') throw new Error('expected updateStep');
    expect(update.patch.executionTier).toBe('agentic');
    const applied = applyMutations(graph, result.mutations, { validate: false }).graph;
    const node = applied.nodes.find((candidate) => candidate.id === 's-1');
    expect(node?.nodeType === 'step' ? node.executionTier : undefined).toBe('agentic');
    expect(node?.nodeType === 'step' ? node.skillRef?.variant?.baseSkillId : undefined).toBe('browser-agent');
  });

  it('does not force executionTier when updateStep switches to a business skill unless patched', () => {
    const graph: GraphIR = {
      ...EMPTY_GRAPH,
      nodes: [
        newStepNode({
          id: 's-1',
          label: '浏览器',
          skillId: 'browser-agent',
          skillVersion: '1',
          executionTier: 'agentic',
        }),
      ],
    };
    const mutations: GraphMutation[] = [
      { kind: 'updateStep', nodeId: 's-1', patch: { skillId: 'xhs-note-writer' } },
    ];
    const result = enforceStepProvenance(mutations, { skills: SKILLS, allowMeta: false, graph });
    const update = result.mutations[0];
    if (update?.kind !== 'updateStep') throw new Error('expected updateStep');
    expect(update.patch.executionTier).toBeUndefined();
    const applied = applyMutations(graph, result.mutations, { validate: false }).graph;
    const step = applied.nodes.find((node) => node.id === 's-1');
    expect(step?.nodeType === 'step' ? step.executionTier : undefined).toBe('agentic');
  });

  it('applies an explicit patch.executionTier when switching to a business skill', () => {
    const graph: GraphIR = {
      ...EMPTY_GRAPH,
      nodes: [
        newStepNode({
          id: 's-1',
          label: '浏览器',
          skillId: 'browser-agent',
          skillVersion: '1',
          executionTier: 'agentic',
        }),
      ],
    };
    const mutations: GraphMutation[] = [
      {
        kind: 'updateStep',
        nodeId: 's-1',
        patch: { skillId: 'xhs-note-writer', executionTier: 'fast' },
      },
    ];
    const result = enforceStepProvenance(mutations, { skills: SKILLS, allowMeta: false, graph });
    const update = result.mutations[0];
    if (update?.kind !== 'updateStep') throw new Error('expected updateStep');
    expect(update.patch.executionTier).toBe('fast');
    const applied = applyMutations(graph, result.mutations, { validate: false }).graph;
    const step = applied.nodes.find((node) => node.id === 's-1');
    expect(step?.nodeType === 'step' ? step.executionTier : undefined).toBe('fast');
  });
});

describe('enforceStepProvenance two-step Douyin workflow (F1-C3)', () => {
  it('derives only the base browser step and keeps the light step untouched in one batch', () => {
    const mutations: GraphMutation[] = [
      {
        kind: 'addArtifact',
        node: {
          id: 'account',
          nodeType: 'artifact',
          label: '账号',
          dataType: { media: 'text', cardinality: 'single' },
          sourceInput: { value: 'douyin-test' },
        },
      },
      {
        kind: 'addStep',
        node: newStepNode({
          id: 's-browser',
          label: '采集点赞数',
          skillId: 'browser-agent',
          skillVersion: '1',
          inputs: [port('account')],
          outputs: [port('raw')],
          config: { objective: '采集抖音主页最近 20 条视频点赞数' },
        }),
      },
      {
        kind: 'addArtifact',
        node: {
          id: 'raw',
          nodeType: 'artifact',
          label: '原始数据',
          dataType: { media: 'markdown', cardinality: 'single' },
        },
      },
      {
        kind: 'addStep',
        node: newLightStep({
          id: 's-format',
          label: '整理表格',
          prompt: '把原始数据整理成表格',
          inputs: [port('raw')],
          outputs: [port('table')],
        }),
      },
      {
        kind: 'addArtifact',
        node: {
          id: 'table',
          nodeType: 'artifact',
          label: '表格',
          dataType: { media: 'markdown', cardinality: 'single' },
        },
      },
      { kind: 'connect', edge: { source: 'account', target: 's-browser', slot: 'account' } },
      { kind: 'connect', edge: { source: 's-browser', target: 'raw', slot: 'raw' } },
      { kind: 'connect', edge: { source: 'raw', target: 's-format', slot: 'raw' } },
      { kind: 'connect', edge: { source: 's-format', target: 'table', slot: 'table' } },
    ];

    const result = enforceStepProvenance(mutations, { skills: SKILLS, allowMeta: false });
    expect(result.derived).toEqual([{ nodeId: 's-browser', baseSkillId: 'browser-agent' }]);
    const applied = applyMutations(EMPTY_GRAPH, result.mutations).graph;
    expect(validateGraph(applied)).toEqual([]);
    const browser = applied.nodes.find((node) => node.id === 's-browser');
    const light = applied.nodes.find((node) => node.id === 's-format');
    expect(browser?.nodeType === 'step' ? browser.skillRef?.variant?.baseSkillId : undefined).toBe(
      'browser-agent',
    );
    expect(light?.nodeType === 'step' ? light.skillRef : 'not-step').toBeUndefined();
  });
});
