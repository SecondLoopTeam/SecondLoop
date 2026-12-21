import { describe, expect, it } from 'vitest';
import type { NodeItemsResponse, RunNodeItem, SampleTrialResponse } from '../api.js';
import {
  autoReleaseOf,
  failedItemKeys,
  filterLabel,
  filterReviewItems,
  itemMetaLine,
  itemPreviewText,
  itemStateLabel,
  itemTitle,
  itemsOf,
  pendingReviewEntryText,
  pickTrialSample,
  readyItemKeys,
  reviewAggregate,
  reviewFilterCounts,
  REVIEW_FILTERS,
  sampleLabel,
  trialCompare,
} from './reviewItems.js';
import {
  DEFAULT_TRIAL_STATE,
  buildTrialScope,
  isTrialNarrowed,
  normalizeTrialN,
  trialScopeSummary,
  trialToFullCacheHint,
} from './trialScope.js';

function item(over: Partial<RunNodeItem> & Pick<RunNodeItem, 'itemKey' | 'state'>): RunNodeItem {
  return { attempt: 1, ...over };
}

const items: RunNodeItem[] = [
  item({ itemKey: 'k1', state: 'approved', title: '早八冰拿铁实测', variantHash: 'v2', durationMs: 4100 }),
  item({ itemKey: 'k2', state: 'pending', title: '冷萃液横评' }),
  item({ itemKey: 'k3', state: 'takeover', title: '宿舍党速溶测评' }),
  item({ itemKey: 'k4', state: 'excluded', title: '0糖冷萃液开箱' }),
  item({ itemKey: 'k5', state: 'failed', title: '低卡拿铁测评', error: '抓取超时 (15s)' }),
  item({ itemKey: 'k6', state: 'pending', title: '挂耳咖啡冲泡指南' }),
];

describe('review filters + counts', () => {
  it('exposes the six design filters in order', () => {
    expect(REVIEW_FILTERS.map((def) => def.label)).toEqual([
      '全部',
      '待审',
      '已放行',
      '已剔除',
      '失败',
      '待接管',
    ]);
  });

  it('counts each state and filters the list', () => {
    expect(reviewFilterCounts(items)).toEqual({
      all: 6,
      pending: 2,
      approved: 1,
      excluded: 1,
      failed: 1,
      takeover: 1,
    });
    expect(filterReviewItems(items, 'pending').map((row) => row.itemKey)).toEqual(['k2', 'k6']);
    expect(filterReviewItems(items, 'all')).toHaveLength(6);
    expect(filterLabel({ id: 'all', label: '全部' }, 6)).toBe('全部(6)');
  });

  it('builds the aggregate line', () => {
    const aggregate = reviewAggregate(items);
    expect(aggregate.text).toBe('已产出 5/6 · 待审 2 · 已放行 1 · 剔除 1 · 失败 1 · 待接管 1');
    expect(aggregate.total).toBe(6);
    expect(aggregate.pending).toBe(2);
  });

  it('builds the top-bar pending entry only when something is pending', () => {
    expect(pendingReviewEntryText(items)).toBe('1 处待拍板（待审 2/6）');
    expect(pendingReviewEntryText([item({ itemKey: 'a', state: 'approved' })])).toBeNull();
  });
});

describe('item labels + helpers', () => {
  it('labels rows, titles and meta lines', () => {
    expect(itemStateLabel('takeover')).toBe('待接管');
    expect(itemTitle(items[0]!, 0)).toBe('早八冰拿铁实测');
    expect(itemTitle(item({ itemKey: 'x', state: 'pending', elementId: 'e7' }), 2)).toBe('#e7');
    expect(itemMetaLine(items[0]!)).toBe('v2 · 4.1s');
    expect(itemPreviewText(items[4]!)).toBe('抓取超时 (15s)');
  });

  it('prefers the failed item for the drawer sample trial', () => {
    expect(pickTrialSample(items)?.itemKey).toBe('k5');
    expect(sampleLabel(items[4]!, 4)).toContain('⚠');
    expect(sampleLabel(items[4]!, 4)).toContain('上次超时失败');
  });

  it('does not repeat the item id when it is also the whole title', () => {
    const untitled = item({ itemKey: 'v17', elementId: 'v17', title: '#v17', state: 'failed' });
    const label = sampleLabel(untitled, 0);
    expect(label).toBe('⚠ 视频 #v17（上次超时失败）');
    expect(label).not.toContain('#v17 · #v17');
  });

  it('keeps a real title after the id', () => {
    expect(sampleLabel(items[0]!, 0)).toBe('视频 #1 · 早八冰拿铁实测（已成功）');
  });

  it('lists ready and failed keys', () => {
    expect(readyItemKeys(items)).toEqual(['k2', 'k6']);
    expect(failedItemKeys(items)).toEqual(['k5']);
  });

  it('defensively reads responses', () => {
    const response: NodeItemsResponse = { nodeId: 'n1', autoRelease: true, items };
    expect(itemsOf(response)).toHaveLength(6);
    expect(autoReleaseOf(response)).toBe(true);
    expect(itemsOf(undefined)).toEqual([]);
    expect(autoReleaseOf(undefined)).toBe(false);
  });
});

describe('trialCompare', () => {
  it('projects a successful trial onto the 改前/改后 card', () => {
    const result: SampleTrialResponse = {
      after: { kind: 'text', text: '已抓取 48 条高赞评论' },
    };
    const compare = trialCompare(items[4], result);
    expect(compare?.beforeLabel).toBe('改前（失败）');
    expect(compare?.beforeText).toBe('抓取超时 (15s)');
    expect(compare?.afterLabel).toBe('改后（本次试跑 · 成功）');
    expect(compare?.afterText).toBe('已抓取 48 条高赞评论');
    expect(compare?.ok).toBe(true);
    expect(trialCompare(items[4], null)).toBeNull();
  });

  it('marks a failed trial as failed', () => {
    const compare = trialCompare(items[4], { error: '仍超时' });
    expect(compare?.ok).toBe(false);
    expect(compare?.afterLabel).toBe('改后（本次试跑 · 失败）');
  });

  it('shows no 改后 card while the tuned child run is still working', () => {
    expect(trialCompare(items[4], { runId: 'child-1', state: 'running' })).toBeNull();
  });
});

describe('trialScope helpers', () => {
  it('omits the payload for a full run', () => {
    expect(buildTrialScope(DEFAULT_TRIAL_STATE)).toBeUndefined();
    expect(isTrialNarrowed(DEFAULT_TRIAL_STATE)).toBe(false);
  });

  it('builds the narrowing payloads', () => {
    expect(buildTrialScope({ mode: 'single', n: 5, itemKeys: [] })).toEqual({ mode: 'firstN', n: 1 });
    expect(buildTrialScope({ mode: 'first_n', n: 3.9, itemKeys: [] })).toEqual({
      mode: 'firstN',
      n: 3,
    });
    expect(buildTrialScope({ mode: 'selected', n: 5, itemKeys: ['k1', 'k2'] })).toEqual({
      mode: 'specific',
      itemKeys: ['k1', 'k2'],
    });
  });

  it('normalises N and prints summaries', () => {
    expect(normalizeTrialN('0')).toBe(1);
    expect(normalizeTrialN('abc')).toBe(1);
    expect(normalizeTrialN('8')).toBe(8);
    expect(trialScopeSummary({ mode: 'first_n', n: 4, itemKeys: [] })).toBe('试跑前 4 条');
    expect(trialToFullCacheHint()).toContain('复用缓存');
  });
});
