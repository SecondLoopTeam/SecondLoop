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
  itemStatusLabel,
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
  item({ itemKey: 'k2', state: 'awaiting_approval', title: '冷萃液横评' }),
  item({ itemKey: 'k3', state: 'queued', title: '宿舍党速溶测评' }),
  item({ itemKey: 'k4', state: 'excluded', title: '0糖冷萃液开箱' }),
  item({ itemKey: 'k5', state: 'failed', title: '低卡拿铁测评', error: '抓取超时 (15s)' }),
  item({ itemKey: 'k6', state: 'awaiting_approval', title: '挂耳咖啡冲泡指南' }),
];

describe('review filters + counts', () => {
  it('exposes the six design filters in order', () => {
    expect(REVIEW_FILTERS.map((def) => def.label)).toEqual([
      '全部',
      '等待中',
      '已完成',
      '已跳过',
      '失败',
      '待确认',
    ]);
  });

  it('counts each state and filters the list', () => {
    expect(reviewFilterCounts(items)).toEqual({
      all: 6,
      pending: 1,
      approved: 1,
      excluded: 1,
      failed: 1,
      takeover: 2,
    });
    expect(filterReviewItems(items, 'pending').map((row) => row.itemKey)).toEqual(['k3']);
    expect(filterReviewItems(items, 'all')).toHaveLength(6);
    expect(filterLabel({ id: 'all', label: '全部' }, 6)).toBe('全部(6)');
  });

  it('builds the aggregate line', () => {
    const aggregate = reviewAggregate(items);
    // No plannedTotal: absolute counts only, never `共 rows` masquerading as the denominator.
    expect(aggregate.text).toBe('已产出 4 条 · 等待中 1 条 · 排队等浏览器 0 条 · 运行中 0 条 · 待确认 2 条 · 已完成 1 条 · 失败 1 条 · 已跳过 1 条');
    expect(aggregate.total).toBe(6);
    expect(aggregate.pending).toBe(1);
  });

  it('uses plannedTotal as the denominator and never counts un-enqueued queued rows as produced', () => {
    const rows: RunNodeItem[] = [
      item({ itemKey: 'a', state: 'approved' }),
      item({ itemKey: 'b', state: 'running' }),
      item({ itemKey: 'c', state: 'queued' }),
    ];
    const aggregate = reviewAggregate(rows, 5);
    expect(aggregate.text).toBe(
      '共 5 · 等待中 3 · 排队等浏览器 0 · 运行中 1 · 待确认 0 · 已完成 1 · 失败 0 · 已跳过 0',
    );
    expect(aggregate.total).toBe(5);
    expect(aggregate.pending).toBe(3);
    // Only the one really produced item counts; the queued row and the 2 not-yet-built must not.
    expect(aggregate.produced).toBe(1);
  });

  it('builds the top-bar pending entry only when something is really awaiting approval', () => {
    expect(pendingReviewEntryText(items)).toBe('1 处待确认（待确认 2/6）');
    expect(pendingReviewEntryText([item({ itemKey: 'a', state: 'approved' })])).toBeNull();
    // Pure queued rows are not approvable on the backend, so they must not open the entry.
    expect(pendingReviewEntryText([item({ itemKey: 'q', state: 'queued' })])).toBeNull();
    expect(pendingReviewEntryText([item({ itemKey: 'a', state: 'awaiting_approval' })])).toBe(
      '1 处待确认（待确认 1/1）',
    );
  });
});

describe('item labels + helpers', () => {
  it('labels real backend item states with the canonical words', () => {
    expect(itemStatusLabel(item({ itemKey: 'a', state: 'queued' }))).toBe('等待中');
    expect(itemStatusLabel(item({ itemKey: 'a', state: 'queued', waitingForBrowser: true }))).toBe('排队等浏览器');
    expect(itemStatusLabel(item({ itemKey: 'a', state: 'running' }))).toBe('运行中');
    expect(itemStatusLabel(item({ itemKey: 'a', state: 'awaiting_approval' }))).toBe('待确认');
    expect(itemStatusLabel(item({ itemKey: 'a', state: 'approved' }))).toBe('已完成');
    expect(itemStatusLabel(item({ itemKey: 'a', state: 'failed' }))).toBe('失败');
    expect(itemStatusLabel(item({ itemKey: 'a', state: 'rejected' }))).toBe('已跳过');
    const aggregate = reviewAggregate([
      item({ itemKey: 'a', state: 'queued', waitingForBrowser: true }),
      item({ itemKey: 'b', state: 'awaiting_approval' }),
    ]);
    expect(aggregate.text).toContain('排队等浏览器 1');
    expect(aggregate.text).toContain('待确认 1');
    expect(aggregate.waitingBrowser).toBe(1);
  });

  it('labels rows, titles and meta lines', () => {
    expect(itemStateLabel('takeover')).toBe('待确认');
    expect(itemTitle(items[0]!, 0)).toBe('早八冰拿铁实测');
    expect(itemTitle(item({ itemKey: 'x', state: 'pending', elementId: 'e7' }), 2)).toBe('第 3 条');
    expect(itemMetaLine(items[0]!)).toBe('v2 · 4.1s');
    expect(itemPreviewText(items[4]!)).toBe('抓取超时 (15s)');
  });

  it('prefers the failed item for the drawer sample trial', () => {
    expect(pickTrialSample(items)?.itemKey).toBe('k5');
    expect(sampleLabel(items[4]!, 4)).toBe('第 5 条 · 低卡拿铁测评');
    expect(sampleLabel(items[4]!, 4)).not.toContain('上次超时失败');
  });

  it('does not repeat the item id when it is also the whole title', () => {
    const untitled = item({ itemKey: 'v17', elementId: 'v17', title: '#v17', state: 'failed' });
    const label = sampleLabel(untitled, 0);
    expect(label).toBe('第 1 条 · #v17');
    expect(label).not.toContain('视频');
  });

  it('keeps a real title after the id', () => {
    expect(sampleLabel(items[0]!, 0)).toBe('第 1 条 · 早八冰拿铁实测');
  });

  it('clips a long content summary instead of leaking a hash or filename', () => {
    const long = item({
      itemKey: 'abcdef0123456789',
      state: 'failed',
      elementId: 'abcdef0123456789',
      title: '这是一个特别特别特别特别特别特别特别特别长的内容摘要用来验证截断逻辑',
    });
    const label = sampleLabel(long, 0);
    expect(label.startsWith('第 1 条 · ')).toBe(true);
    expect(label.endsWith('…')).toBe(true);
    expect(label.length).toBeLessThanOrEqual(35);
    expect(label).not.toContain('abcdef0123456789');
  });

  it('lists only really awaiting-approval and failed keys', () => {
    expect(readyItemKeys(items)).toEqual(['k2', 'k6']);
    expect(failedItemKeys(items)).toEqual(['k5']);
    // queued and rejected rows are never part of the release / retry-failed sets.
    expect(readyItemKeys([item({ itemKey: 'q', state: 'queued' })])).toEqual([]);
    expect(failedItemKeys([item({ itemKey: 'r', state: 'rejected' })])).toEqual([]);
  });

  it('hides machine identifiers, filenames and raw English errors from titles and previews', () => {
    const machine = item({
      itemKey: 'abcdef0123456789',
      state: 'failed',
      title: 'clip_abcdef0123456789.mp4',
      error: 'item is not awaiting approval',
    });
    expect(itemTitle(machine, 2)).toBe('第 3 条');
    expect(itemPreviewText(machine)).toBe('这一条已经不在待确认状态，请刷新后查看最新结果');
    expect(sampleLabel(machine, 2)).toBe(
      '第 3 条 · 这一条已经不在待确认状态，请刷新后查看最新结果',
    );
    expect(sampleLabel(machine, 2)).not.toContain('abcdef0123456789');
    expect(sampleLabel(machine, 2)).not.toContain('.mp4');
    const withFilename = item({
      itemKey: 'x',
      state: 'failed',
      title: 'report_abcdef0123456789.json',
      preview: { kind: 'text', text: '结果见 clip_abcdef0123456789.mp4' },
    });
    expect(itemTitle(withFilename, 0)).toBe('第 1 条');
    // Previews are operator prose: never rewritten just because a filename appears in them.
    expect(itemPreviewText(withFilename)).toBe('结果见 clip_abcdef0123456789.mp4');
    const noSummary = item({ itemKey: 'y', state: 'failed', title: 'abcdef0123456789' });
    expect(sampleLabel(noSummary, 0)).toBe('第 1 条 · 失败');
  });

  it('strips whole Chinese filenames from titles without damaging Chinese prose', () => {
    for (const filename of ['年度报告.pdf', '报告2025.pdf', 'report.v2.pdf']) {
      const filenameItem = item({
        itemKey: 'cn-file',
        state: 'failed',
        title: filename,
      });
      expect(itemTitle(filenameItem, 0), filename).toBe('第 1 条');
    }

    const prose = '第2期：活动总结，附件report.pdf 请查阅';
    const withProse = item({
      itemKey: 'cn-prose',
      state: 'failed',
      title: '第2期：活动总结，附件report.pdf 请查阅',
      preview: { kind: 'text', text: prose },
    });
    expect(itemTitle(withProse, 0)).toBe(prose);
    expect(itemPreviewText(withProse)).toBe(prose);
    const summary = sampleLabel(withProse, 0);
    expect(summary).toContain('附件report.pdf');
    expect(summary).not.toBe('第 1 条 · 第 请查阅');

    const compare = trialCompare(withProse, {
      after: { kind: 'text', text: prose },
    });
    expect(compare?.beforeText).toBe(prose);
    expect(compare?.afterText).toBe(prose);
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
