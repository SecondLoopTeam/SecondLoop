import { describe, expect, it } from 'vitest';
import type { DataTypeSpec, GraphIR, GraphNode, StepNode } from '../contracts/graph.js';
import type { TypeDiagnostic } from '../contracts/mutation.js';
import type { GraphIssue, GraphIssueCode } from './topology.js';
import {
  MEDIA_LABEL_ZH,
  describeGraphIssue,
  describeTypeDiagnostic,
  formatLabel,
} from './humanize.js';

const ENTRY_ID = 'art-secret-entry-id';
const STEP_ID = 'step-secret-cover-id';
const COVER_ID = 'art-secret-cover-id';
const EDGE_IN = 'edge-secret-in-id';
const EDGE_OUT = 'edge-secret-out-id';

function port(slot: string, media: DataTypeSpec['media']): StepNode['inputs'][number] {
  return { slot, label: slot, required: true, dataType: { media, cardinality: 'single' } };
}

function fixtureGraph(): GraphIR {
  const entry: GraphNode = {
    id: ENTRY_ID,
    nodeType: 'artifact',
    label: '原始素材',
    dataType: { media: 'markdown', cardinality: 'single' },
  };
  const step: GraphNode = {
    id: STEP_ID,
    nodeType: 'step',
    label: '生成封面配图',
    kind: 'skill',
    executionTier: 'agentic',
    skillRef: { skillId: 'cover-maker', skillVersion: '1.0.0' },
    inputs: [port('in', 'markdown')],
    outputs: [port('out', 'image')],
    config: {},
    budget: { maxTokens: 8192 },
  };
  const cover: GraphNode = {
    id: COVER_ID,
    nodeType: 'artifact',
    label: '封面图',
    dataType: { media: 'image', cardinality: 'single' },
  };
  return {
    graphId: 'graph-humanize',
    version: 1,
    blackboardSchemaVersion: 1,
    nodes: [entry, step, cover],
    edges: [
      {
        id: EDGE_IN,
        source: ENTRY_ID,
        target: STEP_ID,
        direction: 'artifact_to_step',
        slot: 'in',
        kind: 'data',
      },
      {
        id: EDGE_OUT,
        source: STEP_ID,
        target: COVER_ID,
        direction: 'step_to_artifact',
        slot: 'out',
        kind: 'data',
      },
    ],
  };
}

const ALL_CODES: GraphIssueCode[] = [
  'duplicate_node_id',
  'duplicate_edge_id',
  'unknown_node_reference',
  'self_loop_edge',
  'non_bipartite_edge',
  'unknown_slot',
  'direction_mismatch',
  'missing_entry_artifacts',
  'orphan_step',
  'duplicate_port_slot',
  'invalid_port_slot',
  'loop_edge_without_iteration_ceiling',
  'unbounded_cycle',
  'invalid_budget',
  'light_step_without_spec',
  'skill_step_without_ref',
  'step_without_output_contract',
];

function issueFor(code: GraphIssueCode): GraphIssue {
  const edgeCodes: GraphIssueCode[] = [
    'duplicate_edge_id',
    'unknown_node_reference',
    'self_loop_edge',
    'non_bipartite_edge',
    'unknown_slot',
    'direction_mismatch',
    'loop_edge_without_iteration_ceiling',
  ];
  const nodeCodes: GraphIssueCode[] = [
    'duplicate_node_id',
    'orphan_step',
    'duplicate_port_slot',
    'invalid_port_slot',
    'invalid_budget',
    'light_step_without_spec',
    'skill_step_without_ref',
    'step_without_output_contract',
  ];
  return {
    code,
    message: `raw english message for ${code} on ${STEP_ID}`,
    ...(edgeCodes.includes(code) ? { edgeId: EDGE_OUT } : {}),
    ...(nodeCodes.includes(code) ? { nodeId: STEP_ID } : {}),
  };
}

describe('humanize labels', () => {
  it('maps every media kind to a plain Chinese label', () => {
    expect(MEDIA_LABEL_ZH).toEqual({
      text: '纯文本',
      markdown: '文案',
      json: '结构化文案',
      image: '图片',
      audio: '音频',
      video: '视频',
      bundle: '文件包',
    });
  });

  it('appends the list suffix for list cardinality, worded per media kind', () => {
    // Structured and text collections are a 「列表」; media/file collections name the unit.
    expect(formatLabel({ media: 'markdown', cardinality: 'single' })).toBe('文案');
    expect(formatLabel({ media: 'text', cardinality: 'list' })).toBe('纯文本（列表）');
    expect(formatLabel({ media: 'markdown', cardinality: 'list' })).toBe('文案（列表）');
    expect(formatLabel({ media: 'json', cardinality: 'list' })).toBe('结构化文案（列表）');
    expect(formatLabel({ media: 'image', cardinality: 'list' })).toBe('图片（多张）');
    expect(formatLabel({ media: 'video', cardinality: 'list' })).toBe('视频（多段）');
    expect(formatLabel({ media: 'audio', cardinality: 'list' })).toBe('音频（多段）');
    expect(formatLabel({ media: 'bundle', cardinality: 'list' })).toBe('文件包（多份）');
  });

  it('never suffixes a single-cardinality label', () => {
    for (const media of ['text', 'markdown', 'json', 'image', 'video', 'audio', 'bundle'] as const) {
      expect(formatLabel({ media, cardinality: 'single' }), media).toBe(MEDIA_LABEL_ZH[media]);
    }
  });
});

describe('describeGraphIssue', () => {
  it('covers every structural issue code in plain Chinese without leaking ids or raw messages', () => {
    const graph = fixtureGraph();
    for (const code of ALL_CODES) {
      const message = describeGraphIssue(issueFor(code), graph);
      expect(message.length, code).toBeGreaterThan(0);
      expect(message, code).not.toContain(STEP_ID);
      expect(message, code).not.toContain(ENTRY_ID);
      expect(message, code).not.toContain(COVER_ID);
      expect(message, code).not.toContain(EDGE_IN);
      expect(message, code).not.toContain(EDGE_OUT);
      expect(message, code).not.toContain(code);
      expect(message, code).not.toContain('raw english message');
      expect(message, code).toMatch(/[\u4e00-\u9fff]/u);
    }
  });

  it('uses node labels in the human sentence', () => {
    const graph = fixtureGraph();
    expect(describeGraphIssue(issueFor('orphan_step'), graph)).toBe(
      '步骤「生成封面配图」没有连接到任何产物',
    );
    expect(describeGraphIssue(issueFor('unknown_slot'), graph)).toContain('生成封面配图');
    expect(describeGraphIssue(issueFor('step_without_output_contract'), graph)).toBe(
      '步骤「生成封面配图」没有声明输出产物',
    );
  });

  it('falls back to a neutral Chinese sentence for an unknown code', () => {
    const message = describeGraphIssue(
      { code: 'future_code' as GraphIssueCode, message: 'raw future message', nodeId: STEP_ID },
      fixtureGraph(),
    );
    expect(message).toMatch(/[\u4e00-\u9fff]/u);
    expect(message).not.toContain('future_code');
    expect(message).not.toContain(STEP_ID);
    expect(message).not.toContain('raw future message');
  });
});

describe('describeTypeDiagnostic', () => {
  const graph = fixtureGraph();

  const cases: Array<{ layer: TypeDiagnostic['layer']; expected: string }> = [
    { layer: 'media', expected: '「封面图」与「生成封面配图」内容格式不匹配' },
    { layer: 'cardinality', expected: '「封面图」的份数形式与「生成封面配图」需要的不一致' },
    {
      layer: 'fields',
      expected: '「封面图」缺少「生成封面配图」需要的部分字段，可能影响后续处理',
    },
    {
      layer: 'media_constraints',
      expected: '「封面图」的画幅或文件格式与「生成封面配图」的要求不一致',
    },
    { layer: 'slot', expected: '「生成封面配图」的连线接口不匹配' },
  ];

  it('translates each diagnostic layer without exposing field names or media enums', () => {
    for (const entry of cases) {
      const diagnostic: TypeDiagnostic = {
        edgeId: EDGE_OUT,
        nodeId: STEP_ID,
        state: 'warning',
        layer: entry.layer,
        message: 'upstream markdown missing coverPrompt in list',
        missingFields: ['coverPrompt'],
      };
      const message = describeTypeDiagnostic(diagnostic, graph);
      expect(message, entry.layer).toBe(entry.expected);
      expect(message, entry.layer).not.toMatch(/markdown|json|single|list|coverPrompt/i);
      expect(message, entry.layer).not.toContain(STEP_ID);
      expect(message, entry.layer).not.toContain(COVER_ID);
    }
  });

  it('falls back to neutral Chinese when the edge or node cannot be resolved', () => {
    const message = describeTypeDiagnostic(
      {
        edgeId: 'missing-edge-id',
        state: 'incompatible',
        layer: 'media',
        message: 'raw message',
      },
      graph,
    );
    expect(message).toBe('「该产物」与「该步骤」内容格式不匹配');
    expect(message).not.toContain('missing-edge-id');
    expect(message).not.toContain('raw message');
  });

  it('resolves the step label from nodeId when the edge is absent', () => {
    const message = describeTypeDiagnostic(
      {
        edgeId: null,
        nodeId: STEP_ID,
        state: 'incompatible',
        layer: 'cardinality',
        message: 'raw',
      },
      graph,
    );
    expect(message).toContain('生成封面配图');
    expect(message).not.toContain(STEP_ID);
  });
});
