import { describe, expect, it } from 'vitest';
import type {
  ArtifactNode,
  BipartiteEdge,
  DataTypeSpec,
  GraphDiff,
  GraphIR,
  GraphNode,
  PortSpec,
  StepNode,
} from '@secondloop/core';
import { describeDiffDetail } from './diff-detail.js';

const MD: DataTypeSpec = { media: 'markdown', cardinality: 'single' };
const TEXT: DataTypeSpec = { media: 'text', cardinality: 'single' };
const JSON_TYPE: DataTypeSpec = { media: 'json', cardinality: 'single' };
const IMG_LIST: DataTypeSpec = { media: 'image', cardinality: 'list' };

function port(slot: string): PortSpec {
  return {
    slot,
    label: slot,
    required: true,
    dataType: { media: 'markdown', cardinality: 'single' },
  };
}

function artifact(id: string, label: string, dataType: DataTypeSpec = MD): ArtifactNode {
  return { id, nodeType: 'artifact', label, dataType };
}

function skillStep(
  id: string,
  label: string,
  overrides: Partial<StepNode> = {},
): StepNode {
  return {
    id,
    nodeType: 'step',
    label,
    kind: 'skill',
    executionTier: 'agentic',
    skillRef: { skillId: 'writer', skillVersion: '1.0.0' },
    inputs: [port('in')],
    outputs: [port('out')],
    config: { tone: 'warm' },
    budget: { maxTokens: 8192 },
    ...overrides,
  };
}

function lightStep(id: string, label: string, prompt: string): StepNode {
  return {
    id,
    nodeType: 'step',
    label,
    kind: 'light',
    executionTier: 'fast',
    lightSpec: { mode: 'inline_prompt', prompt },
    inputs: [port('in')],
    outputs: [port('out')],
    config: {},
    budget: { maxTokens: 8192 },
  };
}

const aOld = artifact('node-old', '旧产物', MD);
const aMod = artifact('node-mod', '封面图', MD);
const aRem = artifact('node-rem', '待删产物', TEXT);
const sMod = skillStep('node-step', '写作步骤');
const sLight = lightStep('node-light', '指令步骤', '旧指令');

const eMod: BipartiteEdge = {
  id: 'edge-mod',
  source: 'node-old',
  target: 'node-step',
  direction: 'artifact_to_step',
  slot: 'in',
  kind: 'data',
};
const eKeep: BipartiteEdge = {
  id: 'edge-keep',
  source: 'node-step',
  target: 'node-mod',
  direction: 'step_to_artifact',
  slot: 'out',
  kind: 'data',
};
const eRem: BipartiteEdge = {
  id: 'edge-rem',
  source: 'node-step',
  target: 'node-rem',
  direction: 'step_to_artifact',
  slot: 'out',
  kind: 'data',
};

function currentGraph(): GraphIR {
  return {
    graphId: 'graph-diff',
    version: 1,
    blackboardSchemaVersion: 1,
    nodes: [aOld, aMod, aRem, sMod, sLight],
    edges: [eMod, eKeep, eRem],
  };
}

function fixtureDiff(): GraphDiff {
  return {
    addedNodes: [
      artifact('node-added', '新增素材', JSON_TYPE),
      lightStep('node-added-step', '新增步骤', '写一段话'),
    ],
    removedNodeIds: ['node-rem'],
    modifiedNodes: [
      {
        nodeId: 'node-mod',
        before: aMod,
        after: { ...aMod, label: '封面成图', dataType: IMG_LIST },
      },
      {
        nodeId: 'node-step',
        before: sMod,
        after: {
          ...sMod,
          label: '润色步骤',
          skillRef: { skillId: 'writer-v2', skillVersion: '2.0.0' },
          config: { tone: 'cool' },
          inputs: [port('in2')],
          outputs: [port('out2')],
          budget: { maxTokens: 4096 },
        },
      },
      {
        nodeId: 'node-light',
        before: sLight,
        after: { ...sLight, lightSpec: { mode: 'inline_prompt', prompt: '新指令' } },
      },
    ],
    addedEdges: [
      {
        id: 'edge-added',
        source: 'node-added',
        target: 'node-added-step',
        direction: 'artifact_to_step',
        slot: 'in',
        kind: 'data',
      },
    ],
    removedEdgeIds: ['edge-rem'],
    modifiedEdges: [
      {
        edgeId: 'edge-mod',
        before: eMod,
        after: { ...eMod, slot: 'in2', kind: 'branch', condition: 'ok' },
      },
      {
        edgeId: 'edge-keep',
        before: eKeep,
        after: { ...eKeep, slot: 'out2' },
      },
    ],
    variants: [],
    promotedSkillIds: [],
    blackboardChanged: false,
  };
}

describe('describeDiffDetail items and counts', () => {
  it('counts every added, modified and removed node and edge', () => {
    const detail = describeDiffDetail(fixtureDiff(), currentGraph());
    expect(detail.counts).toEqual({
      addedNodes: 2,
      modifiedNodes: 3,
      removedNodes: 1,
      addedEdges: 1,
      modifiedEdges: 2,
      removedEdges: 1,
    });
  });

  it('describes added, modified and removed nodes in plain Chinese', () => {
    const detail = describeDiffDetail(fixtureDiff(), currentGraph());
    const texts = detail.items.filter((item) => item.kind === 'node').map((item) => item.text);

    expect(texts).toContain('新增产物「新增素材」');
    expect(texts).toContain('新增步骤「新增步骤」');
    expect(texts).toContain(
      '修改产物「封面成图」：名称改为「封面成图」；内容格式由「文案」改为「图片（多张）」',
    );
    expect(texts).toContain(
      '修改步骤「润色步骤」：名称改为「润色步骤」；技能选择已调整；步骤配置已调整；输入端口已调整；输出端口已调整；运行预算已调整',
    );
    expect(texts).toContain('修改步骤「指令步骤」：指令内容已调整');
    expect(texts).toContain('移除产物「待删产物」');
  });

  it('describes added, modified and removed edges using diff labels before current graph labels', () => {
    const detail = describeDiffDetail(fixtureDiff(), currentGraph());
    const texts = detail.items.filter((item) => item.kind === 'edge').map((item) => item.text);

    expect(texts).toContain('新增连线：新增素材 → 新增步骤');
    expect(texts).toContain(
      '修改连线：旧产物 → 润色步骤（调整连线接口、调整连线类型、调整连线条件）',
    );
    expect(texts).toContain('修改连线：润色步骤 → 封面成图（调整连线接口）');
    expect(texts).toContain('删除连线：润色步骤 → 待删产物');
    for (const text of texts) {
      if (text.startsWith('修改连线')) expect(text).toContain('调整连线');
    }
  });

  it('adds exactly one format item for a modified artifact data type', () => {
    const detail = describeDiffDetail(fixtureDiff(), currentGraph());
    const formats = detail.items.filter((item) => item.kind === 'format');
    expect(formats).toHaveLength(1);
    expect(formats[0]).toMatchObject({
      kind: 'format',
      tone: 'modified',
      text: '内容格式变更：文案 → 图片（多张）',
    });
  });

  it('never exposes internal ids or English engineering words in item text', () => {
    const detail = describeDiffDetail(fixtureDiff(), currentGraph());
    const text = detail.items.map((item) => item.text).join('\n');
    expect(text).not.toMatch(/markdown|json|single|list|design|runtime|agent edit/i);
    for (const id of [
      'node-old',
      'node-mod',
      'node-step',
      'node-light',
      'node-rem',
      'node-added',
      'edge-mod',
      'edge-keep',
      'edge-rem',
      'edge-added',
      'writer-v2',
    ]) {
      expect(text).not.toContain(id);
    }
  });
});

describe('describeDiffDetail issues, conflicts and diagnostics', () => {
  it('prefers localized graphIssues over raw issues and keeps conflicts intact', () => {
    const detail = describeDiffDetail(fixtureDiff(), currentGraph(), {
      graphIssues: [
        { code: 'orphan_step', message: 'raw english message', nodeId: 'node-step' },
      ],
      issues: ['raw english issue string'],
      conflicts: ['保留已有冲突说明'],
      diagnostics: [
        {
          edgeId: 'edge-keep',
          nodeId: 'node-step',
          state: 'warning',
          layer: 'fields',
          message: 'upstream markdown missing coverPrompt',
          missingFields: ['coverPrompt'],
        },
      ],
    });

    expect(detail.issues).toEqual(['步骤「润色步骤」没有连接到任何产物']);
    expect(detail.conflicts).toEqual(['保留已有冲突说明']);
    expect(detail.diagnostics).toEqual([
      {
        edgeId: 'edge-keep',
        nodeId: 'node-step',
        state: 'warning',
        message: '「封面成图」缺少「润色步骤」需要的部分字段，可能影响后续处理',
      },
    ]);
    expect(detail.diagnostics[0]?.message).not.toContain('coverPrompt');
    expect(detail.diagnostics[0]?.message).not.toMatch(/markdown|json|single|list/i);
  });

  it('falls back to a deduped Chinese sentence when only raw issues are provided', () => {
    const detail = describeDiffDetail(fixtureDiff(), currentGraph(), {
      issues: ['node "x" has no output port', 'another raw english issue'],
    });
    expect(detail.issues).toEqual(['存在结构性问题，请先修复后再应用']);
    expect(detail.issues.join('')).not.toMatch(/node|another|output/i);
  });

  it('treats an empty graphIssues list as absent and falls back', () => {
    const detail = describeDiffDetail(fixtureDiff(), currentGraph(), {
      graphIssues: [],
      issues: ['raw issue'],
    });
    expect(detail.issues).toEqual(['存在结构性问题，请先修复后再应用']);
  });

  it('omits an absent edgeId on a diagnostic and defaults extras to empty', () => {
    const detail = describeDiffDetail(fixtureDiff(), currentGraph(), {
      diagnostics: [
        {
          edgeId: null,
          state: 'incompatible',
          layer: 'media',
          message: 'raw',
        },
      ],
    });
    expect(detail.diagnostics).toHaveLength(1);
    expect('edgeId' in detail.diagnostics[0]!).toBe(false);
    expect(detail.diagnostics[0]?.message).toBe('「该产物」与「该步骤」内容格式不匹配');

    const empty = describeDiffDetail(fixtureDiff(), currentGraph());
    expect(empty.issues).toEqual([]);
    expect(empty.conflicts).toEqual([]);
    expect(empty.diagnostics).toEqual([]);
  });
});

describe('describeDiffDetail — itemExecutionMode (Issue #159)', () => {
  it('explains a rhythm change in plain Chinese', () => {
    const before = skillStep('node-step', '写作步骤', { itemExecutionMode: 'parallel' });
    const after = skillStep('node-step', '写作步骤', { itemExecutionMode: 'serial' });
    const detail = describeDiffDetail(
      {
        addedNodes: [],
        removedNodeIds: [],
        addedEdges: [],
        removedEdgeIds: [],
        modifiedNodes: [{ nodeId: 'node-step', before, after }],
        modifiedEdges: [],
        variants: [],
        promotedSkillIds: [],
        blackboardChanged: false,
      },
      {
        graphId: 'graph-diff',
        version: 2,
        blackboardSchemaVersion: 1,
        nodes: [after],
        edges: [],
      },
    );
    expect(detail.items.map((item) => item.text)).toEqual([
      '修改步骤「写作步骤」：执行节奏已调整',
    ]);
  });
});
