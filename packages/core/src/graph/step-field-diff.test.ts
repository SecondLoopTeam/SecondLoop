import { describe, expect, it } from 'vitest';
import type {
  BipartiteEdge,
  GraphDiff,
  PortSpec,
  StepNode,
  TypeDiagnostic,
} from '../index.js';
import { projectStepFieldDiff } from './step-field-diff.js';

/**
 * Issue #82 WP0: `projectStepFieldDiff` projects one step's mutation diff into field-level
 * before/after changes. Every scope the drawer renders is covered by a fixture below, so the
 * projection cannot silently drop a field when the card is built in a later WP.
 */

const MD: PortSpec['dataType'] = { media: 'markdown', cardinality: 'single' };
const JSON_TYPE: PortSpec['dataType'] = { media: 'json', cardinality: 'single' };

function port(slot: string, dataType: PortSpec['dataType'] = MD): PortSpec {
  return { slot, label: slot, required: true, dataType };
}

function step(overrides: Partial<StepNode> = {}): StepNode {
  return {
    id: 'step-1',
    nodeType: 'step',
    label: '抓取商品详情',
    kind: 'skill',
    executionTier: 'agentic',
    skillRef: { skillId: 'xhs-scrape', skillVersion: '1.0.0' },
    inputs: [port('in')],
    outputs: [port('out')],
    config: {},
    ...overrides,
  };
}

function scopes(changes: ReturnType<typeof projectStepFieldDiff>): string[] {
  return changes.map((change) => change.scope);
}

function unrelatedEdge(id: string): BipartiteEdge {
  return { id, source: 'art-a', target: 'art-b', direction: 'artifact_to_step', slot: 'x', kind: 'data' };
}

function edge(id: string, source: string, target: string, slot: string): BipartiteEdge {
  return { id, source, target, direction: 'step_to_artifact', slot, kind: 'data' };
}

describe('projectStepFieldDiff', () => {
  it('returns no changes for an identical node', () => {
    expect(projectStepFieldDiff(step(), step())).toEqual([]);
  });

  it('projects a step rename', () => {
    const changes = projectStepFieldDiff(step(), step({ label: '抓取商品主图' }));
    expect(changes).toEqual([
      { scope: 'name', kind: 'modify', before: '抓取商品详情', after: '抓取商品主图', label: '步骤名称' },
    ]);
  });

  it('projects instruction body and dynamic-script add/remove/modify', () => {
    const before = step({
      skillRef: {
        skillId: 'xhs-scrape',
        skillVersion: '1.0.0',
        variant: {
          baseSkillId: 'xhs-scrape',
          baseSkillVersion: '1.0.0',
          variantId: 'v1',
          skillMarkdown: '# old body',
          scripts: { 'a.mjs': 'a-v1', 'b.mjs': 'b-v1' },
          inputs: [port('in')],
          outputs: [port('out')],
        },
      },
    });
    const after = step({
      skillRef: {
        skillId: 'xhs-scrape',
        skillVersion: '1.0.0',
        variant: {
          baseSkillId: 'xhs-scrape',
          baseSkillVersion: '1.0.0',
          variantId: 'v1',
          skillMarkdown: '# new body',
          scripts: { 'b.mjs': 'b-v2', 'c.mjs': 'c-v1' },
          inputs: [port('in')],
          outputs: [port('out')],
        },
      },
    });

    const changes = projectStepFieldDiff(before, after);
    expect(changes).toContainEqual({
      scope: 'instruction',
      kind: 'modify',
      before: '# old body',
      after: '# new body',
      label: '指令正文（SKILL.md）',
    });
    expect(changes).toContainEqual({
      scope: 'instruction',
      kind: 'remove',
      before: 'a-v1',
      after: null,
      label: '动态脚本 a.mjs',
    });
    expect(changes).toContainEqual({
      scope: 'instruction',
      kind: 'modify',
      before: 'b-v1',
      after: 'b-v2',
      label: '动态脚本 b.mjs',
    });
    expect(changes).toContainEqual({
      scope: 'instruction',
      kind: 'add',
      before: null,
      after: 'c-v1',
      label: '动态脚本 c.mjs',
    });
  });

  it('projects config-key add/remove/modify', () => {
    const before = step({ config: { objective: 'old', tone: 'x' } });
    const after = step({ config: { objective: 'new', extra: 1 } });
    const changes = projectStepFieldDiff(before, after);
    expect(changes).toContainEqual({
      scope: 'config',
      kind: 'modify',
      before: 'old',
      after: 'new',
      label: '参数 objective',
    });
    expect(changes).toContainEqual({
      scope: 'config',
      kind: 'remove',
      before: 'x',
      after: null,
      label: '参数 tone',
    });
    expect(changes).toContainEqual({
      scope: 'config',
      kind: 'add',
      before: null,
      after: 1,
      label: '参数 extra',
    });
  });

  it('projects light transform parameters through the config scope', () => {
    const before = step({
      kind: 'light',
      executionTier: 'fast',
      skillRef: undefined,
      lightSpec: { mode: 'builtin_transform', transformOp: 'merge_inputs', transformConfig: { a: 1 } },
    });
    const after = step({
      kind: 'light',
      executionTier: 'fast',
      skillRef: undefined,
      lightSpec: { mode: 'builtin_transform', transformOp: 'extract_fields', transformConfig: { a: 1 } },
    });
    const changes = projectStepFieldDiff(before, after);
    expect(changes).toContainEqual({
      scope: 'config',
      kind: 'modify',
      before: 'merge_inputs',
      after: 'extract_fields',
      label: '参数 transformOp',
    });
  });

  it('projects input/output port add/remove/type-change', () => {
    const before = step({ inputs: [port('in')], outputs: [port('out', MD)] });
    const after = step({
      inputs: [port('in', JSON_TYPE), port('extra')],
      outputs: [],
    });
    const changes = projectStepFieldDiff(before, after);
    expect(changes).toContainEqual({
      scope: 'ports',
      kind: 'modify',
      before: { slot: 'in', label: 'in', required: true, dataType: MD },
      after: { slot: 'in', label: 'in', required: true, dataType: JSON_TYPE },
      label: '输入端口 in',
    });
    expect(changes).toContainEqual({
      scope: 'ports',
      kind: 'add',
      before: null,
      after: { slot: 'extra', label: 'extra', required: true, dataType: MD },
      label: '输入端口 extra',
    });
    expect(changes).toContainEqual({
      scope: 'ports',
      kind: 'remove',
      before: { slot: 'out', label: 'out', required: true, dataType: MD },
      after: null,
      label: '输出端口 out',
    });
  });

  it('marks a preserved user-selected model slot', () => {
    const before = step({ models: { llm: { modelId: 'm1', source: 'user_selected' } } });
    const after = step({ models: { llm: { modelId: 'm2', source: 'user_selected' } } });
    const changes = projectStepFieldDiff(before, after);
    const modelChange = changes.find((change) => change.scope === 'models');
    expect(modelChange).toMatchObject({
      scope: 'models',
      kind: 'modify',
      before: { modelId: 'm1', source: 'user_selected', protected: true },
      after: { modelId: 'm2', source: 'user_selected', protected: true },
    });
    expect(modelChange?.label).toContain('保留你的手动指定模型');
  });

  it('flags a user-selected slot the change moved away from', () => {
    const before = step({ models: { llm: { modelId: 'm1', source: 'user_selected' } } });
    const after = step({ models: { llm: { modelId: 'm2', source: 'agent_recommended' } } });
    const modelChange = projectStepFieldDiff(before, after).find((change) => change.scope === 'models');
    expect(modelChange?.label).toContain('用户手选模型被改动');
  });

  it('projects a public step forking into a draft-private variant', () => {
    const before = step();
    const after = step({
      skillRef: {
        skillId: 'xhs-scrape',
        skillVersion: '1.0.0',
        variant: {
          baseSkillId: 'xhs-scrape',
          baseSkillVersion: '1.0.0',
          variantId: 'step-1-variant',
          skillMarkdown: '# forked body',
          inputs: [port('in')],
          outputs: [port('out')],
        },
      },
    });
    const changes = projectStepFieldDiff(before, after);
    expect(changes).toContainEqual({
      scope: 'variantSource',
      kind: 'add',
      before: { source: 'public', baseSkillId: 'xhs-scrape' },
      after: { source: 'variant', baseSkillId: 'xhs-scrape', variantId: 'step-1-variant' },
      label: '公共步骤已转为本流程私有定制',
    });
    // The body also appeared, which is a separate instruction change.
    expect(scopes(changes)).toContain('instruction');
  });

  it('projects a private variant reverting to its public step', () => {
    const before = step({
      skillRef: {
        skillId: 'xhs-scrape',
        skillVersion: '1.0.0',
        variant: {
          baseSkillId: 'xhs-scrape',
          baseSkillVersion: '1.0.0',
          variantId: 'v1',
          skillMarkdown: '# body',
          inputs: [port('in')],
          outputs: [port('out')],
        },
      },
    });
    const changes = projectStepFieldDiff(before, step());
    expect(changes).toContainEqual({
      scope: 'variantSource',
      kind: 'remove',
      before: { source: 'variant', baseSkillId: 'xhs-scrape', variantId: 'v1' },
      after: { source: 'public', baseSkillId: 'xhs-scrape' },
      label: '私有定制已还原为公共步骤',
    });
  });

  it('projects downstream edge changes and type diagnostics scoped to the node', () => {
    const added = edge('e1', 'step-1', 'art-x', 'out');
    const removed = edge('e2', 'art-y', 'step-1', 'in');
    const modifiedBefore = edge('e3', 'step-1', 'art-z', 'out');
    const modifiedAfter = { ...modifiedBefore, slot: 'out2' };
    const diagnostics: TypeDiagnostic[] = [
      {
        edgeId: 'e3',
        nodeId: 'step-1',
        state: 'incompatible',
        message: '输出字段与下游步骤不匹配',
        layer: 'fields',
        missingFields: ['title'],
      },
      {
        edgeId: 'e3',
        state: 'warning',
        message: '下游可能需要补字段映射',
        layer: 'fields',
      },
      {
        edgeId: 'e9',
        nodeId: 'other',
        state: 'incompatible',
        message: '无关节点的冲突',
        layer: 'media',
      },
      { edgeId: null, state: 'valid', message: 'ok', layer: 'media' },
    ];

    const changes = projectStepFieldDiff(step({ outputs: [port('out')] }), step({ outputs: [port('out')] }), {
      addedEdges: [added, unrelatedEdge('e-unrelated')],
      removedEdges: [removed],
      modifiedEdges: [{ edgeId: 'e3', before: modifiedBefore, after: modifiedAfter }],
      relatedEdgeIds: ['e3'],
      diagnostics,
    });

    expect(changes).toContainEqual({
      scope: 'edges',
      kind: 'add',
      before: null,
      after: added,
      label: '新增连线（out）',
    });
    expect(changes).toContainEqual({
      scope: 'edges',
      kind: 'remove',
      before: removed,
      after: null,
      label: '移除连线（in）',
    });
    expect(changes).toContainEqual({
      scope: 'edges',
      kind: 'modify',
      before: modifiedBefore,
      after: modifiedAfter,
      label: '连线调整（out2）',
    });
    // Two diagnostics are node/edge scoped; the unrelated node and the `valid` one are dropped.
    const diagnosticLabels = changes
      .filter((change) => change.scope === 'edges' && change.kind === 'modify')
      .map((change) => change.label);
    expect(diagnosticLabels).toContain('输出字段与下游步骤不匹配');
    expect(diagnosticLabels).toContain('下游可能需要补字段映射');
    expect(diagnosticLabels).not.toContain('无关节点的冲突');
  });

  it('uses variant package diff as the authoritative script change set when provided', () => {
    const diff: GraphDiff = {
      addedNodes: [],
      removedNodeIds: [],
      modifiedNodes: [],
      addedEdges: [],
      removedEdgeIds: [],
      modifiedEdges: [],
      variants: [],
      variantChanges: [
        {
          nodeId: 'step-1',
          variantId: 'v1',
          packageDiff: {
            skillMarkdownChanged: false,
            scripts: { added: ['new.mjs'], updated: [], removed: ['gone.mjs'] },
          },
        },
      ],
      promotedSkillIds: [],
      blackboardChanged: false,
    };
    const before = step({
      skillRef: {
        skillId: 'xhs-scrape',
        skillVersion: '1.0.0',
        variant: {
          baseSkillId: 'xhs-scrape',
          baseSkillVersion: '1.0.0',
          variantId: 'v1',
          skillMarkdown: '# body',
          scripts: { 'gone.mjs': 'x' },
          inputs: [port('in')],
          outputs: [port('out')],
        },
      },
    });
    const after = step({
      skillRef: {
        skillId: 'xhs-scrape',
        skillVersion: '1.0.0',
        variant: {
          baseSkillId: 'xhs-scrape',
          baseSkillVersion: '1.0.0',
          variantId: 'v1',
          skillMarkdown: '# body',
          scripts: { 'new.mjs': 'y' },
          inputs: [port('in')],
          outputs: [port('out')],
        },
      },
    });
    const changes = projectStepFieldDiff(before, after, { diff });
    expect(changes).toContainEqual({
      scope: 'instruction',
      kind: 'add',
      before: null,
      after: 'y',
      label: '动态脚本 new.mjs',
    });
    expect(changes).toContainEqual({
      scope: 'instruction',
      kind: 'remove',
      before: 'x',
      after: null,
      label: '动态脚本 gone.mjs',
    });
    // The SKILL.md body is unchanged, so no instruction-body change is emitted.
    expect(changes.some((change) => change.label === '指令正文（SKILL.md）')).toBe(false);
  });

  it('accepts a plain variantChanges array as the third argument', () => {
    const before = step();
    const after = step({
      skillRef: {
        skillId: 'xhs-scrape',
        skillVersion: '1.0.0',
        variant: {
          baseSkillId: 'xhs-scrape',
          baseSkillVersion: '1.0.0',
          variantId: 'v1',
          skillMarkdown: '# forked',
          inputs: [port('in')],
          outputs: [port('out')],
        },
      },
    });
    const diff: GraphDiff = {
      addedNodes: [],
      removedNodeIds: [],
      modifiedNodes: [],
      addedEdges: [],
      removedEdgeIds: [],
      modifiedEdges: [],
      variants: [],
      variantChanges: [
        {
          nodeId: 'step-1',
          variantId: 'v1',
          packageDiff: { skillMarkdownChanged: true, scripts: { added: [], updated: [], removed: [] } },
        },
      ],
      promotedSkillIds: [],
      blackboardChanged: false,
    };
    const viaArray = projectStepFieldDiff(before, after, diff.variantChanges);
    const viaContext = projectStepFieldDiff(before, after, { diff });
    expect(scopes(viaArray)).toContain('variantSource');
    expect(viaArray).toEqual(viaContext);
  });
});

/**
 * Issue #93: a skill step's dynamic `mcpServers` mounts and `allowCache` switch fold into the
 * config dimension, so the drawer / #83 change detection sees a mount or cache edit as a real
 * change — while a plain (non-mounted) skill step keeps a byte-identical config view.
 */
describe('projectStepFieldDiff — dynamic mcpServers / allowCache (Issue #93)', () => {
  it('projects an mcpServers mount edit as a config change (server-sorted)', () => {
    const before = step({ mcpServers: [{ serverId: 'srv-a' }] });
    const after = step({
      mcpServers: [
        { serverId: 'srv-b' },
        { serverId: 'srv-a', allowedTools: ['write', 'read'] },
      ],
    });
    const changes = projectStepFieldDiff(before, after);
    const mountChange = changes.find((change) => change.label === '参数 mcpServers');
    expect(mountChange).toBeDefined();
    expect(mountChange?.scope).toBe('config');
    expect(mountChange?.kind).toBe('modify');
    expect(mountChange?.before).toEqual([{ serverId: 'srv-a' }]);
    expect(mountChange?.after).toEqual([
      { serverId: 'srv-a', allowedTools: ['read', 'write'] },
      { serverId: 'srv-b' },
    ]);
  });

  it('projects adding a first mount as a config add', () => {
    const changes = projectStepFieldDiff(
      step(),
      step({ mcpServers: [{ serverId: 'srv-a' }] }),
    );
    expect(changes).toContainEqual({
      scope: 'config',
      kind: 'add',
      before: null,
      after: [{ serverId: 'srv-a' }],
      label: '参数 mcpServers',
    });
  });

  it('treats a pure mount reorder / allowedTools reorder as no change', () => {
    const a = step({
      mcpServers: [
        { serverId: 'srv-a', allowedTools: ['x', 'y'] },
        { serverId: 'srv-b' },
      ],
    });
    const b = step({
      mcpServers: [
        { serverId: 'srv-b' },
        { serverId: 'srv-a', allowedTools: ['y', 'x'] },
      ],
    });
    expect(projectStepFieldDiff(a, b)).toEqual([]);
  });

  it('projects an allowCache toggle both ways', () => {
    expect(projectStepFieldDiff(step(), step({ allowCache: true }))).toContainEqual({
      scope: 'config',
      kind: 'add',
      before: null,
      after: true,
      label: '参数 allowCache',
    });
    expect(projectStepFieldDiff(step({ allowCache: true }), step())).toContainEqual({
      scope: 'config',
      kind: 'remove',
      before: true,
      after: null,
      label: '参数 allowCache',
    });
  });

  it('keeps a plain skill step byte-identical (no mcpServers / allowCache keys)', () => {
    const changes = projectStepFieldDiff(step(), step({ config: { objective: 'x' } }));
    expect(changes.some((change) => change.label === '参数 mcpServers')).toBe(false);
    expect(changes.some((change) => change.label === '参数 allowCache')).toBe(false);
  });
});
