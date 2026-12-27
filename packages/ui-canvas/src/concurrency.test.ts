import { describe, expect, it } from 'vitest';
import type { ArtifactNode, BipartiteEdge, GraphIR, PortSpec, StepNode } from '@secondloop/core';
import {
  ITEM_STATUS_LABEL,
  STACK_LAYERS,
  aggregateItemProgress,
  canonicalItemStatus,
  canonicalItemStatusLabel,
  compactProgressSummary,
  deriveConcurrencyLanes,
  isAwaitingApprovalState,
  isRuntimeCount,
  mergeItemProgress,
  itemCountBadge,
  laneBadgeLabel,
  laneConvergenceLabel,
  laneCounts,
  laneFanoutLabel,
  laneForStep,
  lineageFamilyKey,
  lineageFamilyLaneIds,
  lineageFamilySourceIds,
  lineageIdsOfItems,
  lineageRootOfSource,
  normalizeItemState,
  progressSegments,
  progressSummary,
  withPlannedTotal,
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
  it('uses the Issue #126 copy for both lane kinds and the edge micro-labels', () => {
    expect(laneBadgeLabel({ kind: 'same-source', sourceLabel: '20个视频' })).toBe(
      '同源续跑 · 沿用「20个视频」',
    );
    expect(laneBadgeLabel({ kind: 'independent', sourceLabel: '5个新选题' })).toBe(
      '按项并发 · 源自「5个新选题」',
    );
    expect(laneFanoutLabel({ kind: 'same-source' })).toBe('同源续跑');
    expect(laneFanoutLabel({ kind: 'independent' })).toBe('按项并发');
    expect(laneConvergenceLabel()).toBe('汇总');
  });
});

describe('paper stack layers', () => {
  it('keeps the two card-matched stack layers', () => {
    expect(STACK_LAYERS).toBe(2);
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
    expect(progressSummary(progress)).toBe('共20 · 等待中0 · 排队等浏览器0 · 运行中4 · 待确认1 · 已完成13 · 失败2 · 已跳过0');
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

  it('summarises active progress on one line and surfaces failure/takeover alerts only when non-zero', () => {
    const active = aggregateItemProgress([
      ...Array.from({ length: 13 }, () => ({ state: 'approved' })),
      ...Array.from({ length: 4 }, () => ({ state: 'running' })),
      ...Array.from({ length: 2 }, () => ({ state: 'failed' })),
      { state: 'takeover' },
    ]);
    const compact = compactProgressSummary(active);
    expect(compact.summary).toBe('完成 13/20 · 运行 4');
    expect(compact.alerts).toEqual([
      { kind: 'failed', label: '失败 2', count: 2 },
      { kind: 'takeover', label: '待确认 1', count: 1 },
    ]);
    expect(compact.detail).toBe('共20 · 等待中0 · 排队等浏览器0 · 运行中4 · 待确认1 · 已完成13 · 失败2 · 已跳过0');

    const done = compactProgressSummary(
      aggregateItemProgress([{ state: 'approved' }, { state: 'approved' }]),
    );
    expect(done.summary).toBe('已完成 2/2');
    const queued = compactProgressSummary(
      aggregateItemProgress([{ state: 'queued' }, { state: 'queued' }]),
    );
    expect(queued.summary).toBe('等待中 2/2');
    expect(done.alerts).toEqual([]);
    expect(done.detail).toBe('共2 · 等待中0 · 排队等浏览器0 · 运行中0 · 待确认0 · 已完成2 · 失败0 · 已跳过0');
  });

  it('shows ×N until the plan is known, then the planned total', () => {
    expect(itemCountBadge(undefined)).toBe('×N');
    expect(itemCountBadge([])).toBe('×N');
    expect(isRuntimeCount(undefined)).toBe(false);
    // Rows alone are a lower bound, never an authoritative total.
    expect(itemCountBadge([{ state: 'pending' }, { state: 'pending' }])).toBe('×N');
    expect(isRuntimeCount([{ state: 'pending' }])).toBe(true);
    expect(itemCountBadge([{ state: 'pending' }, { state: 'pending' }], 2)).toBe('×2');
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

/**
 * The v5 lineage fixture (graph-lineage-demo v5).
 *
 * 并发1 consumes 整理后清单 and 并发2 consumes 合并表 built from it; the run writes
 * `lineage:videos` for both. The immediate-source key is therefore wrong, and the family has
 * to come from the run's lineage, or failing that from the same-source chain to the entry
 * list. 独立新并发 carries `lineage:independent-1` and must stay dark.
 */
function lineageGraphV5(): GraphIR {
  return {
    graphId: 'graph-lineage-demo',
    version: 5,
    blackboardSchemaVersion: 1,
    nodes: [
      artifact('art-src', '入口清单（20 条）'),
      step('step-main1', '主线 1 · 整理清单'),
      artifact('art-main1', '整理后清单'),
      step('step-fan1', '并发 1 · 抓详情'),
      artifact('art-fan1', '详情（20 份）'),
      step('step-main2', '主线 2 · 合并去重'),
      artifact('art-main2', '合并表'),
      step('step-fan2', '并发 2 · 同源续跑（沿用原 ID）'),
      artifact('art-fan2', '摘要（20 份 · 同源）'),
      artifact('art-alt-src', '新选题清单（20 条）'),
      step('step-fanx', '独立新并发 · 独立摘要'),
      artifact('art-fanx', '独立摘要（20 份）'),
    ],
    edges: [
      edge({ id: 'e-src-main1', source: 'art-src', target: 'step-main1' }),
      edge({ id: 'e-main1-out', source: 'step-main1', target: 'art-main1', direction: 'step_to_artifact' }),
      edge({ id: 'e-main1-fan1', source: 'art-main1', target: 'step-fan1', fanout: 'element', lineageInherit: true }),
      edge({ id: 'e-fan1-out', source: 'step-fan1', target: 'art-fan1', direction: 'step_to_artifact' }),
      edge({ id: 'e-fan1-main2', source: 'art-fan1', target: 'step-main2' }),
      edge({ id: 'e-main2-out', source: 'step-main2', target: 'art-main2', direction: 'step_to_artifact' }),
      edge({ id: 'e-main2-fan2', source: 'art-main2', target: 'step-fan2', fanout: 'element', lineageInherit: true }),
      edge({ id: 'e-fan2-out', source: 'step-fan2', target: 'art-fan2', direction: 'step_to_artifact' }),
      edge({ id: 'e-alt-fanx', source: 'art-alt-src', target: 'step-fanx', fanout: 'element' }),
      edge({ id: 'e-fanx-out', source: 'step-fanx', target: 'art-fanx', direction: 'step_to_artifact' }),
    ],
  };
}

const V5_LINEAGE = {
  'step-fan1': 'lineage:videos',
  'step-fan2': 'lineage:videos',
  'step-fanx': 'lineage:independent-1',
};

describe('lineage families by runtime lineage and graph fallback', () => {
  it('traces a same-source lane back to the entry list it ultimately comes from', () => {
    const graph = lineageGraphV5();
    expect(lineageRootOfSource(graph, 'art-main1')).toBe('art-src');
    expect(lineageRootOfSource(graph, 'art-fan1')).toBe('art-src');
    expect(lineageRootOfSource(graph, 'art-main2')).toBe('art-src');
    expect(lineageRootOfSource(graph, 'art-alt-src')).toBe('art-alt-src');
  });

  it('folds 并发1 and 并发2 into one family when the run says both are lineage:videos', () => {
    const graph = lineageGraphV5();
    const family = lineageFamilyLaneIds(graph, 'lane:e-main2-fan2', V5_LINEAGE);
    expect([...family].sort()).toEqual(['lane:e-main1-fan1', 'lane:e-main2-fan2']);
    expect([...lineageFamilySourceIds(graph, 'lane:e-main2-fan2', V5_LINEAGE)].sort()).toEqual([
      'art-main1',
      'art-main2',
    ]);
  });

  it('uses the run lineage even when the graph chain alone would separate the lanes', () => {
    const graph = lineageGraphV5();
    const broken: GraphIR = {
      ...graph,
      edges: graph.edges.map((item) =>
        item.id === 'e-main1-fan1' ? { ...item, lineageInherit: false } : item,
      ),
    };
    // Without item data the graph fallback stops at the independent boundary.
    expect(lineageFamilyLaneIds(broken, 'lane:e-main2-fan2').has('lane:e-main1-fan1')).toBe(false);
    // The run's lineage is the authority and merges them again.
    expect(lineageFamilyLaneIds(broken, 'lane:e-main2-fan2', V5_LINEAGE).has('lane:e-main1-fan1')).toBe(true);
  });

  it('keeps the independent lineage:independent-1 lane out of the same-source family', () => {
    const graph = lineageGraphV5();
    expect(lineageFamilyLaneIds(graph, 'lane:e-main2-fan2', V5_LINEAGE).has('lane:e-alt-fanx')).toBe(false);
    expect(lineageFamilyLaneIds(graph, 'lane:e-alt-fanx', V5_LINEAGE)).toEqual(
      new Set(['lane:e-alt-fanx']),
    );
  });

  it('falls back to the graph when the run has no item data', () => {
    const graph = lineageGraphV5();
    expect([...lineageFamilyLaneIds(graph, 'lane:e-main2-fan2')].sort()).toEqual([
      'lane:e-main1-fan1',
      'lane:e-main2-fan2',
    ]);
    const lanes = deriveConcurrencyLanes(graph);
    const fan2 = lanes.find((lane) => lane.id === 'lane:e-main2-fan2');
    expect(fan2?.familyKey).toBe('same-source:art-src');
    expect(fan2?.lineageId).toBeUndefined();
  });

  it('attaches the runtime lineage to each lane and reads it off the item lists', () => {
    const graph = lineageGraphV5();
    const lanes = deriveConcurrencyLanes(graph, V5_LINEAGE);
    expect(lanes.find((lane) => lane.stepId === 'step-fan2')?.lineageId).toBe('lineage:videos');
    expect(lanes.find((lane) => lane.stepId === 'step-fan2')?.familyKey).toBe('runtime:lineage:videos');
    expect(lineageIdsOfItems({
      'step-fan1': [{ state: 'succeeded', lineageId: 'lineage:videos' }],
      'step-fan2': [{ state: 'queued', lineageId: 'lineage:videos' }],
      'step-fanx': [{ state: 'succeeded' }],
    })).toEqual({ 'step-fan1': 'lineage:videos', 'step-fan2': 'lineage:videos' });
  });

  it('keeps the plain helper coherent when no graph/run context is supplied', () => {
    const lane = deriveConcurrencyLanes(lineageGraphV5())[0]!;
    expect(lineageFamilyKey(lane)).toBe('same-source:art-main1');
  });
});


describe('canonical status words and browser queue (Issue #159)', () => {
  it('maps every raw item state to one of the seven operator-facing words', () => {
    expect(ITEM_STATUS_LABEL).toEqual({
      waiting: '等待中',
      browser_queue: '排队等浏览器',
      running: '运行中',
      awaiting_approval: '待确认',
      succeeded: '已完成',
      failed: '失败',
      skipped: '已跳过',
    });
    expect(canonicalItemStatus('queued')).toBe('waiting');
    expect(canonicalItemStatus('running')).toBe('running');
    expect(canonicalItemStatus('awaiting_approval')).toBe('awaiting_approval');
    expect(canonicalItemStatus('approved')).toBe('succeeded');
    expect(canonicalItemStatus('rejected')).toBe('skipped');
    expect(canonicalItemStatus('aborted')).toBe('failed');
    expect(canonicalItemStatusLabel('awaiting_approval')).toBe('待确认');
  });

  it('reports an item waiting for a browser slot as 排队等浏览器 instead of double-counting it', () => {
    expect(canonicalItemStatus('queued', true)).toBe('browser_queue');
    expect(canonicalItemStatus('running', true)).toBe('browser_queue');
    expect(canonicalItemStatusLabel('queued', true)).toBe('排队等浏览器');
    // Terminal rows never resurrect a queue state after replay.
    expect(canonicalItemStatus('failed', true)).toBe('failed');
    // A human checkpoint outranks a stale browser queue flag.
    expect(canonicalItemStatus('awaiting_approval', true)).toBe('awaiting_approval');
    expect(canonicalItemStatusLabel('awaiting_approval', true)).toBe('待确认');

    const progress = aggregateItemProgress([
      { state: 'queued', waitingForBrowser: true },
      { state: 'queued' },
      { state: 'awaiting_approval' },
      { state: 'running' },
      { state: 'succeeded' },
      { state: 'failed' },
      { state: 'excluded' },
    ]);
    expect(progress).toEqual({
      total: 7,
      pending: 1,
      running: 1,
      approved: 1,
      excluded: 1,
      failed: 1,
      takeover: 1,
      waitingBrowser: 1,
    });
    expect(progressSummary(progress)).toBe(
      '共7 · 等待中1 · 排队等浏览器1 · 运行中1 · 待确认1 · 已完成1 · 失败1 · 已跳过1',
    );
    expect(compactProgressSummary(progress).summary).toBe('排队等浏览器 1/7');
  });

  it('only treats the real awaiting_approval wire state as approvable', () => {
    expect(isAwaitingApprovalState('awaiting_approval')).toBe(true);
    expect(isAwaitingApprovalState(' Awaiting_Approval ')).toBe(true);
    expect(isAwaitingApprovalState('queued')).toBe(false);
    expect(isAwaitingApprovalState('pending')).toBe(false);
    expect(isAwaitingApprovalState('takeover')).toBe(false);
  });

  it('merges SSE item queue state over GET rows by itemKey before aggregating', () => {
    const merged = mergeItemProgress(
      [
        { itemKey: 'e1', state: 'running' },
        { itemKey: 'e2', state: 'queued', waitingForBrowser: false },
      ],
      { itemBrowserQueue: { e1: { waiting: true, waitingAhead: 1 }, e2: { waiting: false } } },
    );
    // e1 is counted once as waitingBrowser (not also running); e2 stays queued.
    expect(merged.progress).toMatchObject({
      total: 2,
      waitingBrowser: 1,
      running: 0,
      pending: 1,
    });
    expect(merged.totalKnown).toBe(false);
    expect(merged.browserQueueWaiting).toBe(true);
    expect(compactProgressSummary(merged.progress, merged.totalKnown).summary).toBe(
      '排队等浏览器 1 条',
    );
  });

  it('clears a stale GET waiting flag after an acquired event and keeps node-level status out of counts', () => {
    const merged = mergeItemProgress(
      [{ itemKey: 'e1', state: 'queued', waitingForBrowser: true }],
      { itemBrowserQueue: { e1: { waiting: false } }, browserWaiting: true },
    );
    expect(merged.progress.waitingBrowser).toBe(0);
    expect(merged.progress.pending).toBe(1);
    expect(merged.totalKnown).toBe(false);
    expect(merged.browserQueueWaiting).toBe(true);

    const nodeOnly = mergeItemProgress(undefined, { browserWaiting: true });
    expect(nodeOnly.progress.total).toBe(0);
    expect(nodeOnly.progress.waitingBrowser).toBe(0);
    expect(nodeOnly.browserQueueWaiting).toBe(true);
    expect(nodeOnly.totalKnown).toBe(false);
  });

  it('matches attempts so an old waiting event cannot override a newer row or awaiting_approval', () => {
    const stale = mergeItemProgress(
      [{ itemKey: 'e1', state: 'running', attempt: 2 }],
      { itemBrowserQueue: { e1: { waiting: true, attempt: 1 } } },
    );
    expect(stale.progress).toMatchObject({ running: 1, waitingBrowser: 0 });

    const fresh = mergeItemProgress(
      [{ itemKey: 'e1', state: 'running', attempt: 2 }],
      { itemBrowserQueue: { e1: { waiting: true, attempt: 2 } } },
    );
    expect(fresh.progress).toMatchObject({ running: 0, waitingBrowser: 1 });

    const approval = mergeItemProgress(
      [{ itemKey: 'e1', state: 'awaiting_approval', attempt: 1, waitingForBrowser: true }],
      { itemBrowserQueue: { e1: { waiting: true, attempt: 1 } } },
    );
    expect(approval.progress).toMatchObject({
      takeover: 1,
      waitingBrowser: 0,
      pending: 0,
    });
    expect(approval.browserQueueWaiting).toBe(false);
  });

  it('never renders a fraction when the total is unknown', () => {
    const sseOnly = mergeItemProgress([], {
      itemBrowserQueue: { e1: { waiting: true }, e2: { waiting: true } },
    });
    expect(sseOnly.totalKnown).toBe(false);
    expect(sseOnly.progress.waitingBrowser).toBe(2);
    expect(compactProgressSummary(sseOnly.progress, sseOnly.totalKnown).summary).toBe(
      '排队等浏览器 2 条',
    );

    const unmatched = mergeItemProgress([{ itemKey: 'e1', state: 'running' }], {
      itemBrowserQueue: { e2: { waiting: true } },
    });
    expect(unmatched.totalKnown).toBe(false);
    expect(compactProgressSummary(unmatched.progress, unmatched.totalKnown).summary).not.toContain(
      '/',
    );
  });
});


describe('plannedTotal (issue #167)', () => {
  const twoRunningRows = [
    { itemKey: 'e1', state: 'approved' },
    { itemKey: 'e2', state: 'running' },
  ];

  it('counts the not-yet-built remainder as waiting and uses plannedTotal as the denominator', () => {
    const merged = mergeItemProgress(twoRunningRows, undefined, 5);
    expect(merged.totalKnown).toBe(true);
    expect(merged.progress).toMatchObject({
      total: 5,
      approved: 1,
      running: 1,
      pending: 3,
    });
    const compact = compactProgressSummary(merged.progress, merged.totalKnown);
    expect(compact.summary).toBe('完成 1/5 · 运行 1');
    expect(compact.detail).toBe('共5 · 等待中3 · 排队等浏览器0 · 运行中1 · 待确认0 · 已完成1 · 失败0 · 已跳过0');
  });

  it('never invents a denominator when plannedTotal is unknown', () => {
    const merged = mergeItemProgress(twoRunningRows);
    // Two real rows but no planned total: totalKnown stays false — rows are a lower bound.
    expect(merged.totalKnown).toBe(false);
    expect(merged.progress.total).toBe(2);
    const unknownOnly = mergeItemProgress([], undefined);
    expect(unknownOnly.totalKnown).toBe(false);
    expect(compactProgressSummary(unknownOnly.progress, unknownOnly.totalKnown).summary).not.toContain('/');
  });

  it('withPlannedTotal grows the total without touching settled counts', () => {
    const base = aggregateItemProgress([{ state: 'approved' }, { state: 'running' }]);
    const grown = withPlannedTotal(base, 7);
    expect(grown.total).toBe(7);
    expect(grown.pending).toBe(5);
    expect(grown.approved).toBe(1);
    expect(grown.running).toBe(1);
    // An unknown/absent planned total leaves the aggregate as-is.
    expect(withPlannedTotal(base, undefined)).toBe(base);
    expect(withPlannedTotal(base, Number.NaN)).toBe(base);
  });

  it('counts SSE-only waiters once, not also as pending, when plannedTotal is known', () => {
    const merged = mergeItemProgress(
      [{ itemKey: 'e1', state: 'approved' }],
      { itemBrowserQueue: { e2: { waiting: true }, e3: { waiting: true } } },
      5,
    );
    expect(merged.totalKnown).toBe(true);
    expect(merged.progress.total).toBe(5);
    // e1 approved; e2/e3 are browser waiters; the remaining two planned slots are pending.
    expect(merged.progress.approved).toBe(1);
    expect(merged.progress.waitingBrowser).toBe(2);
    expect(merged.progress.pending).toBe(2);
  });

  it('clamps excess SSE waiters so buckets never exceed the authoritative planned total', () => {
    const queue = Object.fromEntries(
      Array.from({ length: 10 }, (_, i) => [`w${String(i)}`, { waiting: true }]),
    );
    const merged = mergeItemProgress(
      [{ itemKey: 'e1', state: 'approved' }],
      { itemBrowserQueue: queue },
      3,
    );
    expect(merged.totalKnown).toBe(true);
    const p = merged.progress;
    expect(p.total).toBe(3);
    const sum =
      p.approved + p.pending + p.running + p.failed + p.takeover + p.excluded + p.waitingBrowser;
    expect(sum).toBeLessThanOrEqual(3);
    // gap = 3 - 1 = 2, so only two waiters fit; the rest are clamped away.
    expect(p.waitingBrowser).toBe(2);
    expect(p.pending).toBe(0);
  });

  it('reports an absolute detail line (no 共) when the total is unknown', () => {
    const merged = mergeItemProgress([
      { itemKey: 'e1', state: 'approved' },
      { itemKey: 'e2', state: 'failed' },
    ]);
    expect(merged.totalKnown).toBe(false);
    const compact = compactProgressSummary(merged.progress, merged.totalKnown);
    expect(compact.detail).not.toContain('共');
    expect(compact.detail).toContain('已产出');
  });

  it('badges the planned total, not the row count', () => {
    expect(itemCountBadge([{ state: 'approved' }, { state: 'running' }], 5)).toBe('×5');
    expect(isRuntimeCount([{ state: 'approved' }], 5)).toBe(true);
    expect(itemCountBadge([{ state: 'approved' }], undefined)).toBe('×N');
    expect(itemCountBadge(undefined, undefined)).toBe('×N');
    expect(itemCountBadge(undefined, 0)).toBe('×0');
  });
});
