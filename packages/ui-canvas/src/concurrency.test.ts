import { describe, expect, it } from 'vitest';
import type { ArtifactNode, BipartiteEdge, GraphIR, PortSpec, StepNode } from '@secondloop/core';
import {
  STACK_LAYERS,
  aggregateItemProgress,
  convergenceStrandPaths,
  deriveConcurrencyLanes,
  fanoutStrandPaths,
  isRuntimeCount,
  itemCountBadge,
  laneBadgeLabel,
  laneConvergenceLabel,
  laneCounts,
  laneFanoutLabel,
  laneForStep,
  lineageFamilyKey,
  lineageFamilyLaneIds,
  lineageFamilySourceIds,
  normalizeItemState,
  parallelTrackLines,
  progressSegments,
  progressSummary,
  stackOffset,
} from './concurrency.js';

function artifact(id: string, label: string, cardinality: 'single' | 'list' = 'list'): ArtifactNode {
  return {
    id,
    nodeType: 'artifact',
    label,
    dataType: { media: 'video', cardinality },
  };
}

function port(slot: string): PortSpec {
  return { slot, label: slot, required: true, dataType: { media: 'video', cardinality: 'single' } };
}

function step(id: string, label: string): StepNode {
  return {
    id,
    nodeType: 'step',
    label,
    kind: 'light',
    executionTier: 'fast',
    lightSpec: { mode: 'inline_prompt', prompt: 'x' },
    inputs: [port('in')],
    outputs: [port('out')],
    config: {},
  };
}

function edge(over: Partial<BipartiteEdge> & Pick<BipartiteEdge, 'id' | 'source' | 'target'>): BipartiteEdge {
  return {
    direction: 'artifact_to_step',
    slot: 'in',
    kind: 'data',
    ...over,
  };
}

function graph(): GraphIR {
  return {
    graphId: 'g',
    version: 1,
    blackboardSchemaVersion: 1,
    nodes: [
      artifact('list-videos', '20个视频'),
      artifact('list-topics', '5个新选题'),
      step('s-comments', '进详情页抓评论'),
      step('s-scripts', '并发写脚本'),
      step('s-outline', '生成选题大纲'),
      step('s-report', '汇总报告'),
      artifact('out-comments', '20份评论', 'single'),
      artifact('out-scripts', '15份定制脚本', 'single'),
      artifact('out-outline', '新选题草稿', 'single'),
      artifact('out-report', '最终洞察报告', 'single'),
    ],
    edges: [
      edge({ id: 'e-same', source: 'list-videos', target: 's-comments', fanout: 'element', lineageInherit: true }),
      edge({ id: 'e-indep', source: 'list-topics', target: 's-outline', fanout: 'element' }),
      edge({ id: 'e-out1', source: 's-comments', target: 'out-comments', direction: 'step_to_artifact', slot: 'out' }),
      edge({ id: 'e-out2', source: 's-outline', target: 'out-outline', direction: 'step_to_artifact', slot: 'out' }),
      edge({ id: 'e-conv', source: 'out-comments', target: 's-report' }),
    ],
  };
}

describe('deriveConcurrencyLanes', () => {
  it('derives one lane per element fan-out edge with its source, step and outputs', () => {
    const lanes = deriveConcurrencyLanes(graph());
    expect(lanes.map((lane) => lane.stepId)).toEqual(['s-comments', 's-outline']);
    const same = lanes.find((lane) => lane.stepId === 's-comments');
    expect(same?.kind).toBe('same-source');
    expect(same?.lineageInherit).toBe(true);
    expect(same?.sourceLabel).toBe('20个视频');
    expect(same?.outputArtifactIds).toEqual(['out-comments']);
    expect(same?.convergenceTargetIds).toEqual(['s-report']);
  });

  it('classifies an element edge without lineageInherit as independent', () => {
    const lanes = deriveConcurrencyLanes(graph());
    const indep = lanes.find((lane) => lane.stepId === 's-outline');
    expect(indep?.kind).toBe('independent');
    expect(indep?.lineageInherit).toBe(false);
    expect(indep?.sourceLabel).toBe('5个新选题');
    expect(laneForStep(graph(), 's-outline')?.id).toBe(indep?.id);
    expect(laneForStep(graph(), 's-report')).toBeUndefined();
  });

  it('ignores whole (omitted fanout) edges', () => {
    const g = graph();
    const noFanout: GraphIR = {
      ...g,
      edges: g.edges.map((item) =>
        item.id === 'e-same' ? { ...item, fanout: undefined } : item,
      ),
    };
    expect(deriveConcurrencyLanes(noFanout).some((lane) => lane.stepId === 's-comments')).toBe(false);
  });

  it('counts lanes by kind', () => {
    expect(laneCounts(graph())).toEqual({ sameSource: 1, independent: 1 });
  });
});

describe('lane labels', () => {
  it('uses the design copy for both lane kinds', () => {
    expect(laneBadgeLabel({ kind: 'same-source', sourceLabel: '20个视频' })).toBe(
      '🔗 同源续跑 · 沿用「20个视频」ID',
    );
    expect(laneBadgeLabel({ kind: 'independent', sourceLabel: '5个新选题' })).toBe(
      '◆ 独立并发 · 源自「5个新选题」',
    );
    expect(laneFanoutLabel({ kind: 'same-source' })).toBe('🔗 按原条目并发');
    expect(laneFanoutLabel({ kind: 'independent' })).toBe('按项并发');
    expect(laneConvergenceLabel()).toBe('整表汇总');
  });
});

describe('stack offsets and connectors', () => {
  it('offsets stacked cards 4px per layer and caps at the design layer count', () => {
    expect(stackOffset(0)).toEqual({ x: 0, y: 0 });
    expect(stackOffset(1)).toEqual({ x: 4, y: 4 });
    expect(stackOffset(2)).toEqual({ x: 8, y: 8 });
    expect(STACK_LAYERS).toBe(2);
  });

  it('draws a strand per branch for fan-out, convergence and parallel tracks', () => {
    expect(fanoutStrandPaths(4, 56, 88)).toHaveLength(4);
    expect(fanoutStrandPaths(4, 56, 88)[0]).toMatch(/^M0 44 C/u);
    expect(convergenceStrandPaths(3, 60, 96)).toHaveLength(3);
    expect(parallelTrackLines(4, 24, 56)).toHaveLength(4);
    expect(parallelTrackLines(4, 24, 56)[1]?.y1).toBeCloseTo(56 * (0.18 + (1 / 3) * 0.64));
  });
});

describe('item state normalisation + aggregate progress', () => {
  it('normalises the six review states from backend spellings', () => {
    expect(normalizeItemState('pending')).toBe('pending');
    expect(normalizeItemState('awaiting_review')).toBe('pending');
    expect(normalizeItemState('running')).toBe('running');
    expect(normalizeItemState('succeeded')).toBe('approved');
    expect(normalizeItemState('adopted')).toBe('approved');
    expect(normalizeItemState('auto_released')).toBe('approved');
    expect(normalizeItemState('rejected')).toBe('excluded');
    expect(normalizeItemState('failed')).toBe('failed');
    expect(normalizeItemState('waiting_takeover')).toBe('takeover');
  });

  it('aggregates the design example counts and prints the exact summary line', () => {
    const items = [
      ...Array.from({ length: 13 }, () => ({ state: 'approved' })),
      ...Array.from({ length: 4 }, () => ({ state: 'running' })),
      ...Array.from({ length: 2 }, () => ({ state: 'failed' })),
      { state: 'takeover' },
    ];
    const progress = aggregateItemProgress(items);
    expect(progress.total).toBe(20);
    expect(progressSummary(progress)).toBe('共20 · 进行中4 · 成功13 · 失败2 · 待接管1');
    const segments = progressSegments(progress);
    expect(segments.approved).toBeCloseTo(65);
    expect(segments.running).toBeCloseTo(20);
    expect(segments.failed).toBeCloseTo(10);
    expect(segments.takeover).toBeCloseTo(5);
  });

  it('handles an empty item list without dividing by zero', () => {
    const progress = aggregateItemProgress(undefined);
    expect(progress.total).toBe(0);
    expect(progressSegments(progress).approved).toBe(0);
  });

  it('shows ×N in design mode and the true count at runtime', () => {
    expect(itemCountBadge(undefined)).toBe('×N');
    expect(itemCountBadge([])).toBe('×N');
    expect(isRuntimeCount(undefined)).toBe(false);
    expect(itemCountBadge([{ state: 'pending' }, { state: 'pending' }])).toBe('×2');
    expect(isRuntimeCount([{ state: 'pending' }])).toBe(true);
  });
});

describe('lineage families', () => {
  function familyGraph(): GraphIR {
    const base = graph();
    return {
      ...base,
      edges: [
        ...base.edges,
        // A second independent lane over a *different* source: not the same family.
        edge({
          id: 'e-indep-2',
          source: 'out-outline',
          target: 's-scripts',
          fanout: 'element',
        }),
      ],
    };
  }

  it('groups every lane that resumes the same source list the same way', () => {
    const g = familyGraph();
    const family = lineageFamilyLaneIds(g, 'lane:e-same');
    expect([...family]).toEqual(['lane:e-same']);
    expect(lineageFamilyKey(deriveConcurrencyLanes(g)[0]!)).toBe('same-source:list-videos');
    expect([...lineageFamilySourceIds(g, 'lane:e-same')]).toEqual(['list-videos']);
  });

  it('does not light an independent lane when a same-source lane is hovered', () => {
    const g = familyGraph();
    expect(lineageFamilyLaneIds(g, 'lane:e-same').has('lane:e-indep')).toBe(false);
    expect(lineageFamilyLaneIds(g, 'lane:e-indep').has('lane:e-indep-2')).toBe(false);
    expect(lineageFamilyLaneIds(g, null).size).toBe(0);
  });
});
