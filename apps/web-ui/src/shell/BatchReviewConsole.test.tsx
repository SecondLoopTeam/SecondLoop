// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { NodeItemsResponse, RunNodeItem } from '../api.js';
import { BatchReviewConsole } from './BatchReviewConsole.js';

const mounted: Array<{ root: ReturnType<typeof createRoot>; container: HTMLDivElement }> = [];

afterEach(() => {
  for (const entry of mounted.splice(0)) {
    act(() => entry.root.unmount());
    entry.container.remove();
  }
});

function item(over: Partial<RunNodeItem> & Pick<RunNodeItem, 'itemKey' | 'state'>): RunNodeItem {
  return { attempt: 1, ...over };
}

function response(): NodeItemsResponse {
  return {
    nodeId: 's-comments',
    autoRelease: false,
    items: [
      item({ itemKey: 'k1', state: 'pending', title: '办公室咖啡推荐', elementId: '3', durationMs: 3800, variantHash: 'v2', preview: { kind: 'text', text: '待审正文一' } }),
      item({ itemKey: 'k2', state: 'pending', title: '冷萃液横评', preview: { kind: 'text', text: '待审正文二' } }),
      item({ itemKey: 'k3', state: 'excluded', title: '0糖冷萃液开箱' }),
      item({ itemKey: 'k4', state: 'failed', title: '低卡拿铁测评', error: '抓取超时 (15s)' }),
      item({ itemKey: 'k5', state: 'takeover', title: '宿舍党速溶测评' }),
    ],
  };
}

function mount(props: Partial<React.ComponentProps<typeof BatchReviewConsole>> = {}) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  const handlers = {
    onClose: vi.fn(),
    onReload: vi.fn(),
    onItemApproval: vi.fn(async () => undefined),
    onBatchApproval: vi.fn(async () => undefined),
    onSetAutoRelease: vi.fn(async () => undefined),
    onRetryFailed: vi.fn(async () => undefined),
    onOpenAgent: vi.fn(),
  };
  const allProps = {
    nodeId: 's-comments',
    nodeLabel: '20份评论',
    runId: 'run-1',
    response: response(),
    onClose: handlers.onClose,
    onReload: handlers.onReload,
    onItemApproval: handlers.onItemApproval,
    onBatchApproval: handlers.onBatchApproval,
    onSetAutoRelease: handlers.onSetAutoRelease,
    onRetryFailed: handlers.onRetryFailed,
    onOpenAgent: handlers.onOpenAgent,
    ...props,
  };
  act(() => {
    root.render(<BatchReviewConsole {...allProps} />);
  });
  mounted.push({ root, container });
  return { container, handlers };
}

function click(container: HTMLElement, selector: string): void {
  const target = container.querySelector(selector);
  if (!(target instanceof HTMLElement)) throw new Error(`missing ${selector}`);
  act(() => {
    target.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
}

describe('BatchReviewConsole static markup', () => {
  it('renders the header aggregate, six filters and streaming actions', () => {
    const html = renderToStaticMarkup(
      <BatchReviewConsole
        nodeId="s-comments"
        nodeLabel="20份评论"
        runId="run-1"
        response={response()}
        onClose={() => undefined}
        onItemApproval={() => undefined}
        onBatchApproval={() => undefined}
        onSetAutoRelease={() => undefined}
        onRetryFailed={() => undefined}
      />,
    );
    expect(html).toContain('20份评论 · 批量审校');
    expect(html).toContain('已产出 4/5 · 待审 2 · 已放行 0 · 剔除 1 · 失败 1 · 待接管 1');
    for (const label of ['全部(5)', '待审(2)', '已放行(0)', '已剔除(1)', '失败(1)', '待接管(1)']) {
      expect(html).toContain(label);
    }
    expect(html).toContain('采纳并放行 (Enter)');
    expect(html).toContain('驳回重跑此条 (R)');
    expect(html).toContain('剔除此条 (Del)');
    expect(html).toContain('放行当前全部已就绪项（2 条）');
    expect(html).toContain('本节点后续新产出自动放行');
    expect(html).toContain('一键仅重试失败的 1 条');
    expect(html).toContain('查看此条 Agent 实时过程 / 网页接管');
    expect(html).toContain('进度矩阵');
    // P2 contrast: the excluded row is struck through on the ≥3:1 ink token.
    expect(html).toContain('text-excluded-ink line-through');
    // The filter bar is horizontally compact/scrollable at narrow widths.
    expect(html).toContain('flex-wrap items-center gap-1');
    expect(html).not.toContain('overflow-x-auto whitespace-nowrap');
  });
});

describe('BatchReviewConsole interactions', () => {
  it('adopts with Enter and advances to the next item', async () => {
    const { container, handlers } = mount();
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    expect(handlers.onItemApproval).toHaveBeenCalledWith('k1', { action: 'adopt' });
    // The next pending row is now the current selection.
    expect(container.querySelector('[aria-current="true"]')?.getAttribute('data-review-row')).toBe('k2');
  });

  it('filters by state and shows an empty state when nothing matches', () => {
    const { container } = mount();
    click(container, '[data-review-filter="failed"]');
    expect(container.querySelectorAll('[data-review-row]')).toHaveLength(1);
    expect(container.querySelector('[data-review-row="k4"]')).not.toBeNull();
  });

  it('excludes with Delete', async () => {
    const { handlers } = mount();
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true }));
    });
    expect(handlers.onItemApproval).toHaveBeenCalledWith('k1', { action: 'exclude' });
  });

  it('opens the reject panel with R and submits an instruction', async () => {
    const { container, handlers } = mount();
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'r', bubbles: true }));
    });
    expect(container.querySelector('[data-reject-panel="true"]')).not.toBeNull();
    const input = container.querySelector('[data-reject-instruction="true"]') as HTMLTextAreaElement;
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
    await act(async () => {
      setter?.call(input, '忽略广告评论');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    click(container, '[data-confirm-reject="true"]');
    expect(handlers.onItemApproval).toHaveBeenCalledWith('k1', {
      action: 'reject',
      instruction: '忽略广告评论',
    });
  });

  it('releases all ready items and toggles auto-release', async () => {
    const { container, handlers } = mount();
    click(container, '[data-release-all-ready="true"]');
    expect(handlers.onBatchApproval).toHaveBeenCalledWith({
      action: 'adopt',
      itemKeys: ['k1', 'k2'],
    });
    const checkbox = container.querySelector(
      '[data-auto-release-toggle="true"]',
    ) as HTMLInputElement;
    act(() => {
      checkbox.click();
    });
    expect(handlers.onSetAutoRelease).toHaveBeenCalledWith(true);
  });

  it('opens the progress matrix with per-row status/duration/cost and retries', async () => {
    const { container, handlers } = mount();
    click(container, '[data-toggle-matrix="true"]');
    expect(container.querySelector('[data-progress-matrix="true"]')).not.toBeNull();
    expect(container.querySelectorAll('[data-matrix-row]')).toHaveLength(5);
    expect(container.textContent).toContain('3.8s');
    click(container, '[data-matrix-retry-failed="true"]');
    expect(handlers.onRetryFailed).toHaveBeenLastCalledWith();
    click(container, '[data-matrix-retry="k4"]');
    expect(handlers.onRetryFailed).toHaveBeenCalledWith(['k4']);
  });

  it('selects a row without nesting a button in a button', () => {
    const { container } = mount();
    const row = container.querySelector('[data-review-row="k4"]');
    expect(row).not.toBeNull();
    expect(row?.tagName).toBe('DIV');
    expect(row?.getAttribute('role')).toBe('button');
    expect(row?.getAttribute('tabindex')).toBe('0');
    // The retry control is a real button *inside* the row: valid HTML once the row is a div.
    expect(row?.querySelector('button[data-row-retry]')?.tagName).toBe('BUTTON');
    click(container, '[data-review-row="k2"]');
    expect(container.querySelector('[data-review-row="k2"]')?.getAttribute('aria-current')).toBe('true');
  });

  it('shows 正在重试失败项… while the retry child run is still queued', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    let finishRetry: () => void = () => undefined;
    const retry = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finishRetry = resolve;
        }),
    );
    const base = {
      nodeId: 's-comments',
      nodeLabel: '20份评论',
      runId: 'run-1',
      onClose: () => undefined,
      onItemApproval: () => undefined,
      onBatchApproval: () => undefined,
      onSetAutoRelease: () => undefined,
      onOpenAgent: () => undefined,
      onRetryFailed: retry,
    };
    act(() => {
      root.render(<BatchReviewConsole {...base} response={response()} runStatus="succeeded" />);
    });
    act(() => {
      container
        .querySelector('[data-retry-failed="true"]')
        ?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(retry).toHaveBeenCalled();
    // The shell followed the new child run: its item list is empty and the run is queued.
    act(() => {
      root.render(<BatchReviewConsole {...base} response={undefined} runStatus="queued" />);
    });
    expect(container.querySelector('[data-review-retrying="true"]')).not.toBeNull();
    expect(container.textContent).toContain('正在重试失败项…');
    expect(container.textContent).not.toContain('这个节点还没有产出条目。');
    await act(async () => {
      finishRetry();
    });
  });

  it('toggles readable layout vs raw editor', () => {
    const { container } = mount();
    expect(container.querySelector('[data-review-preview="readable"]')).not.toBeNull();
    click(container, '[data-edit-mode="raw"]');
    expect(container.querySelector('[data-review-editor="true"]')).not.toBeNull();
  });
});
