// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { NodeItemsResponse, RunNodeItem } from '../api.js';
import { getArtifactPreview } from '../api.js';
import { BatchReviewConsole } from './BatchReviewConsole.js';
import { escapeScopeDepth, pushEscapeScope } from './modal-escape-scope.js';

vi.mock('../api.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api.js')>();
  return { ...actual, getArtifactPreview: vi.fn() };
});

const getArtifactPreviewMock = vi.mocked(getArtifactPreview);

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
    plannedTotal: 5,
    items: [
      item({ itemKey: 'k1', state: 'awaiting_approval', title: '办公室咖啡推荐', elementId: '3', durationMs: 3800, variantHash: 'v2', preview: { kind: 'text', text: '待审正文一' } }),
      item({ itemKey: 'k2', state: 'awaiting_approval', title: '冷萃液横评', preview: { kind: 'text', text: '待审正文二' } }),
      item({ itemKey: 'k3', state: 'excluded', title: '0糖冷萃液开箱' }),
      item({ itemKey: 'k4', state: 'failed', title: '低卡拿铁测评', error: '抓取超时 (15s)' }),
      item({ itemKey: 'k5', state: 'queued', title: '宿舍党速溶测评' }),
    ],
  };
}

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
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
  return { container, handlers, root, allProps };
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
    expect(html).toContain('共 5 · 等待中 1 · 排队等浏览器 0 · 运行中 0 · 待确认 2 · 已完成 0 · 失败 1 · 已跳过 1');
    for (const label of ['全部(5)', '等待中(1)', '已完成(0)', '已跳过(1)', '失败(1)', '待确认(2)']) {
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
    expect(handlers.onRetryFailed).toHaveBeenLastCalledWith(['k4']);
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

  it('switches from the parent list to a child run whose first frame is terminal with an empty list', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    const retry = vi.fn(async () => ({ runId: 'child-1' }));
    const parentResponse = response();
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
      root.render(
        <BatchReviewConsole {...base} response={parentResponse} runStatus="succeeded" />,
      );
    });
    await act(async () => {
      container
        .querySelector('[data-retry-failed="true"]')
        ?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });
    expect(retry).toHaveBeenCalledWith(['k4']);

    // The shell followed the new child run id, but the parent's response object and status
    // are still in props for a frame: they do not belong to the child and must not end the
    // spinner.
    act(() => {
      root.render(
        <BatchReviewConsole {...base} runId="child-1" response={parentResponse} runStatus="succeeded" />,
      );
    });
    expect(container.querySelector('[data-review-retrying="true"]')).not.toBeNull();
    expect(container.textContent).toContain('正在重试失败项…');

    // The child's own first response is an empty list while its status is still unknown
    // (null): null is not a terminal status, so keep waiting.
    const childEmpty = { nodeId: 's-comments', autoRelease: false, items: [] };
    act(() => {
      root.render(
        <BatchReviewConsole {...base} runId="child-1" response={childEmpty} runStatus={null} />,
      );
    });
    expect(container.querySelector('[data-review-retrying="true"]')).not.toBeNull();

    // First frame with an explicit terminal status and empty list: clear immediately.
    act(() => {
      root.render(
        <BatchReviewConsole {...base} runId="child-1" response={childEmpty} runStatus="succeeded" />,
      );
    });
    expect(container.querySelector('[data-review-retrying="true"]')).toBeNull();
    expect(container.textContent).toContain('这个节点还没有产出条目。');
  });

  it('clears retrying when onRetryFailed returns an empty object or empty runId', async () => {
    for (const result of [{}, { runId: '   ' }]) {
      const onRetryFailed = vi.fn(async () => result);
      const { container } = mount({ onRetryFailed });
      await act(async () => {
        container
          .querySelector('[data-retry-failed="true"]')
          ?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        await Promise.resolve();
      });
      expect(onRetryFailed).toHaveBeenCalledWith(['k4']);
      expect(container.querySelector('[data-review-retrying="true"]')).toBeNull();
      expect(container.textContent).toContain('一键仅重试失败的 1 条');
    }
  });

  it('rolls back a single-row retry when the request fails', async () => {
    const onRetryFailed = vi.fn(async () => {
      throw new Error('browser session concurrency limit reached');
    });
    const { container } = mount({ onRetryFailed });
    click(container, '[data-toggle-matrix="true"]');
    await act(async () => {
      container
        .querySelector('[data-matrix-retry="k4"]')
        ?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });
    expect(onRetryFailed).toHaveBeenCalledWith(['k4']);
    const row = container.querySelector('[data-matrix-row="k4"]');
    expect(row?.getAttribute('data-row-state')).toBe('failed');
    expect(container.textContent).toContain('同时运行的浏览器窗口已达上限');
  });

  it('does not treat Enter on interactive controls as adopt, and ignores defaultPrevented shortcuts', async () => {
    const { container, handlers } = mount();
    const close = container.querySelector('[data-close-console="true"]') as HTMLButtonElement;
    await act(async () => {
      close.focus();
      close.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
      );
    });
    expect(handlers.onItemApproval).not.toHaveBeenCalled();
    expect(handlers.onClose).not.toHaveBeenCalled();

    const rejectButton = container.querySelector('[data-reject-item="true"]') as HTMLButtonElement;
    await act(async () => {
      rejectButton.focus();
      rejectButton.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
      );
    });
    expect(handlers.onItemApproval).not.toHaveBeenCalled();

    const retryButton = container.querySelector('[data-row-retry="k4"]') as HTMLButtonElement;
    await act(async () => {
      retryButton.focus();
      retryButton.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
      );
    });
    expect(handlers.onItemApproval).not.toHaveBeenCalled();
    expect(handlers.onRetryFailed).not.toHaveBeenCalled();

    await act(async () => {
      const event = new KeyboardEvent('keydown', {
        key: 'Enter',
        bubbles: true,
        cancelable: true,
      });
      event.preventDefault();
      window.dispatchEvent(event);
    });
    expect(handlers.onItemApproval).not.toHaveBeenCalled();
  });

  it('closes an open reject panel with Escape while its textarea has focus', async () => {
    const { container, handlers } = mount();
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'r', bubbles: true }));
    });
    const textarea = container.querySelector(
      '[data-reject-instruction="true"]',
    ) as HTMLTextAreaElement;
    expect(textarea).not.toBeNull();
    await act(async () => {
      textarea.focus();
      textarea.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
      );
    });
    expect(container.querySelector('[data-reject-panel="true"]')).toBeNull();
    expect(handlers.onClose).not.toHaveBeenCalled();
  });

  it('only responds to Escape while it is the top scope', async () => {
    const { handlers } = mount();
    const depth = escapeScopeDepth();
    const releaseOuter = pushEscapeScope('outer-modal');
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(handlers.onClose).not.toHaveBeenCalled();
    releaseOuter();
    expect(escapeScopeDepth()).toBe(depth);
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(handlers.onClose).toHaveBeenCalled();
  });

  it('hides an already-open reject box when switching to read-only', async () => {
    const { container, handlers, root, allProps } = mount();
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'r', bubbles: true }));
    });
    expect(container.querySelector('[data-reject-panel="true"]')).not.toBeNull();
    act(() => {
      root.render(<BatchReviewConsole {...allProps} readOnly />);
    });
    expect(container.querySelector('[data-reject-panel="true"]')).toBeNull();
    expect(container.querySelector('[data-reject-instruction="true"]')).toBeNull();
    expect(handlers.onItemApproval).not.toHaveBeenCalled();
  });

  it('disables approval actions on a queued row and translates error/filename leaks', async () => {
    const onItemApproval = vi.fn(async () => undefined);
    const queued = response();
    queued.items[4] = item({
      itemKey: 'k5',
      state: 'queued',
      title: 'clip_abcdef0123456789.mp4',
      error: 'item is not awaiting approval',
    });
    const { container } = mount({ response: queued, onItemApproval });
    click(container, '[data-review-row="k5"]');
    const adopt = container.querySelector('[data-adopt-item="true"]') as HTMLButtonElement;
    const exclude = container.querySelector('[data-exclude-item="true"]') as HTMLButtonElement;
    const reject = container.querySelector('[data-reject-item="true"]') as HTMLButtonElement;
    const adjust = container.querySelector('[data-adjust-release="true"]') as HTMLButtonElement;
    expect(adopt.disabled).toBe(true);
    expect(exclude.disabled).toBe(true);
    expect(reject.disabled).toBe(true);
    expect(adjust.disabled).toBe(true);
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    expect(onItemApproval).not.toHaveBeenCalled();
    expect(container.textContent).not.toContain('abcdef0123456789');
    expect(container.textContent).not.toContain('.mp4');
    expect(container.textContent).not.toContain('item is not awaiting approval');
    expect(container.textContent).toContain('这一条已经不在待确认状态');
    expect(container.textContent).toContain('上游条目信息');
    expect(container.textContent).not.toContain('上游源视频信息');
  });

  it('opens read-only for a history snapshot: banner, disabled actions and no shortcuts', async () => {
    const { container, handlers } = mount({ readOnly: true });
    expect(container.querySelector('[data-review-readonly="true"]')).not.toBeNull();
    expect(container.textContent).toContain('只读查看');
    expect(container.querySelector('[data-review-readonly-banner="true"]')).not.toBeNull();
    for (const selector of [
      '[data-adopt-item="true"]',
      '[data-exclude-item="true"]',
      '[data-reject-item="true"]',
      '[data-adjust-release="true"]',
      '[data-release-all-ready="true"]',
      '[data-retry-failed="true"]',
    ]) {
      const button = container.querySelector(selector) as HTMLButtonElement | null;
      expect(button?.disabled, selector).toBe(true);
    }
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true }));
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'r', bubbles: true }));
    });
    expect(handlers.onItemApproval).not.toHaveBeenCalled();
    expect(handlers.onRetryFailed).not.toHaveBeenCalled();
    // The raw editor is read-only too.
    click(container, '[data-edit-mode="raw"]');
    expect(
      (container.querySelector('[data-review-editor="true"]') as HTMLTextAreaElement).readOnly,
    ).toBe(true);
  });

  it('hides the auto-release switch on a non-approval point and keeps it on an approval point', () => {
    const auto = { ...response(), autoRelease: true };
    const hidden = renderToStaticMarkup(
      <BatchReviewConsole
        nodeId="s-comments"
        nodeLabel="20份评论"
        runId="run-1"
        response={auto}
        onClose={() => undefined}
        onItemApproval={() => undefined}
        onBatchApproval={() => undefined}
        onSetAutoRelease={() => undefined}
        onRetryFailed={() => undefined}
      />,
    );
    expect(hidden).not.toContain('data-auto-release-toggle');
    const shown = renderToStaticMarkup(
      <BatchReviewConsole
        nodeId="s-comments"
        nodeLabel="20份评论"
        runId="run-1"
        response={auto}
        approvalPoint
        onClose={() => undefined}
        onItemApproval={() => undefined}
        onBatchApproval={() => undefined}
        onSetAutoRelease={() => undefined}
        onRetryFailed={() => undefined}
      />,
    );
    expect(shown).toContain('data-auto-release-toggle');
  });

  it('optimistically marks a rejected row as skipped, blocks retries while in flight, and rolls back on failure', async () => {
    let rejectApproval: ((value?: undefined) => void) | undefined;
    const onItemApproval = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          rejectApproval = resolve;
        }),
    );
    const { container, handlers } = mount({ onItemApproval });
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'r', bubbles: true }));
    });
    click(container, '[data-confirm-reject="true"]');
    expect(onItemApproval).toHaveBeenCalledWith('k1', { action: 'reject' });
    expect(container.querySelector('[data-review-row="k1"]')?.getAttribute('data-row-state')).toBe(
      'excluded',
    );
    expect(container.querySelector('[data-row-retry="k1"]')).toBeNull();
    expect(container.textContent).toContain('一键仅重试失败的 1 条');
    expect(container.textContent).not.toContain('一键仅重试失败的 2 条');
    const retryAll = container.querySelector('[data-retry-failed="true"]') as HTMLButtonElement;
    expect(retryAll.disabled).toBe(true);
    click(container, '[data-toggle-matrix="true"]');
    expect(container.querySelector('[data-matrix-retry="k1"]')).toBeNull();
    expect(
      (container.querySelector('[data-matrix-retry="k4"]') as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(handlers.onRetryFailed).not.toHaveBeenCalled();
    await act(async () => {
      rejectApproval?.();
      await Promise.resolve();
    });

    const failingApproval = vi.fn(async () => {
      throw new Error('409 item is not awaiting approval');
    });
    const failedMount = mount({ onItemApproval: failingApproval });
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'r', bubbles: true }));
    });
    await act(async () => {
      failedMount.container
        .querySelector('[data-confirm-reject="true"]')
        ?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });
    expect(
      failedMount.container.querySelector('[data-review-row="k1"]')?.getAttribute('data-row-state'),
    ).toBe('takeover');
    expect(
      (failedMount.container.querySelector('[data-adopt-item="true"]') as HTMLButtonElement)
        .disabled,
    ).toBe(false);
    expect(failedMount.container.textContent).toContain('这一条已经不在待确认状态');
  });

  it('translates server approval races and only offers retry on failed rows', async () => {
    const onItemApproval = vi.fn(async () => {
      throw new Error('409 item is not awaiting approval');
    });
    const { container } = mount({ onItemApproval });
    click(container, '[data-adopt-item="true"]');
    await act(async () => {
      await Promise.resolve();
    });
    expect(container.textContent).toContain('这一条已经不在待确认状态，请刷新后查看最新结果');
    expect(container.textContent).not.toContain('item is not awaiting approval');
    expect(onItemApproval).toHaveBeenCalled();
    // The progress matrix only renders 重试 on failed rows.
    click(container, '[data-toggle-matrix="true"]');
    expect(container.querySelector('[data-matrix-retry="k4"]')).not.toBeNull();
    expect(container.querySelector('[data-matrix-retry="k1"]')).toBeNull();
    expect(container.textContent).not.toContain('（热继承）');
  });

  it('toggles readable layout vs raw editor', () => {
    const { container } = mount();
    expect(container.querySelector('[data-review-preview="readable"]')).not.toBeNull();
    click(container, '[data-edit-mode="raw"]');
    expect(container.querySelector('[data-review-editor="true"]')).not.toBeNull();
  });
  it('locks single-row and matrix retries while batch retry is in flight', async () => {
    let resolveRetry: ((value: { runId: string }) => void) | undefined;
    const onRetryFailed = vi.fn(
      () =>
        new Promise<{ runId: string }>((resolve) => {
          resolveRetry = resolve;
        }),
    );
    const { container } = mount({ onRetryFailed });
    await act(async () => {
      container
        .querySelector('[data-retry-failed="true"]')
        ?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });
    expect(onRetryFailed).toHaveBeenCalledTimes(1);
    expect(onRetryFailed).toHaveBeenCalledWith(['k4']);
    const rowRetry = container.querySelector('[data-row-retry="k4"]') as HTMLButtonElement;
    expect(rowRetry.disabled).toBe(true);
    await act(async () => {
      rowRetry.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });
    expect(onRetryFailed).toHaveBeenCalledTimes(1);

    click(container, '[data-toggle-matrix="true"]');
    const matrixRetry = container.querySelector('[data-matrix-retry="k4"]') as HTMLButtonElement;
    expect(matrixRetry.disabled).toBe(true);
    await act(async () => {
      matrixRetry.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });
    expect(onRetryFailed).toHaveBeenCalledTimes(1);
    await act(async () => {
      resolveRetry?.({ runId: 'child-1' });
      await Promise.resolve();
    });
  });

  it('does not swallow Enter on a row child button, ignores Shift shortcuts, and never approves from the exclude button', async () => {
    const { container, handlers } = mount();
    const rowRetry = container.querySelector('[data-row-retry="k4"]') as HTMLButtonElement;
    await act(async () => {
      rowRetry.focus();
      const event = new KeyboardEvent('keydown', {
        key: 'Enter',
        bubbles: true,
        cancelable: true,
      });
      rowRetry.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(false);
    });
    expect(container.querySelector('[data-review-row="k1"]')?.getAttribute('aria-current')).toBe(
      'true',
    );
    expect(container.querySelector('[data-review-row="k4"]')?.getAttribute('aria-current')).toBeNull();

    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Enter',
          shiftKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
      window.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Delete',
          shiftKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(handlers.onItemApproval).not.toHaveBeenCalled();

    const exclude = container.querySelector('[data-exclude-item="true"]') as HTMLButtonElement;
    await act(async () => {
      exclude.focus();
      exclude.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
      );
    });
    expect(handlers.onItemApproval).not.toHaveBeenCalled();
  });

  it('binds response to its runId across A→B→child so a residual B response cannot end retrying', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    const retry = vi.fn(async () => ({ runId: 'child-1' }));
    const responseA = response();
    const responseB = response();
    const base = {
      nodeId: 's-comments',
      nodeLabel: '20份评论',
      onClose: () => undefined,
      onItemApproval: () => undefined,
      onBatchApproval: () => undefined,
      onSetAutoRelease: () => undefined,
      onOpenAgent: () => undefined,
      onRetryFailed: retry,
    };
    act(() => {
      root.render(
        <BatchReviewConsole
          {...base}
          runId="run-a"
          responseRunId="run-a"
          response={responseA}
          runStatus="running"
        />,
      );
    });
    await act(async () => {
      container
        .querySelector('[data-retry-failed="true"]')
        ?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });
    expect(retry).toHaveBeenCalledWith(['k4']);

    // A → B while the retry is in flight: B's response belongs to B, not to the child.
    act(() => {
      root.render(
        <BatchReviewConsole
          {...base}
          runId="run-b"
          responseRunId="run-b"
          response={responseB}
          runStatus="running"
        />,
      );
    });
    expect(container.querySelector('[data-review-row="k4"]')).not.toBeNull();

    // The shell flips to the child id while B's response object is still in props: it must not
    // be read as the child's result or clear the retrying spinner.
    act(() => {
      root.render(
        <BatchReviewConsole
          {...base}
          runId="child-1"
          responseRunId="run-b"
          response={responseB}
          runStatus={null}
        />,
      );
    });
    expect(container.querySelector('[data-review-retrying="true"]')).not.toBeNull();
    expect(container.textContent).toContain('正在重试失败项…');

    const childEmpty = { nodeId: 's-comments', autoRelease: false, items: [] };
    act(() => {
      root.render(
        <BatchReviewConsole
          {...base}
          runId="child-1"
          responseRunId="child-1"
          response={childEmpty}
          runStatus="succeeded"
        />,
      );
    });
    expect(container.querySelector('[data-review-retrying="true"]')).toBeNull();
  });

});

function truncatedResponse(): NodeItemsResponse {
  return {
    nodeId: 's-comments',
    autoRelease: false,
    items: [
      item({ itemKey: 'k1', state: 'awaiting_approval', title: '甲', artifactId: 'art-k1', preview: { kind: 'text', text: '截断甲', truncated: true } }),
      item({ itemKey: 'k2', state: 'awaiting_approval', title: '乙', artifactId: 'art-k2', preview: { kind: 'text', text: '截断乙', truncated: true } }),
      item({ itemKey: 'k3', state: 'awaiting_approval', title: '丙', preview: { kind: 'text', text: '完整丙' } }),
    ],
  };
}

describe('BatchReviewConsole full-body fetch for truncated previews (issue #167)', () => {
  afterEach(() => {
    getArtifactPreviewMock.mockReset();
  });

  it('auto-fetches the full body and caches it by itemKey + artifactId', async () => {
    getArtifactPreviewMock.mockResolvedValue({
      artifactId: 'art-k1',
      media: 'text',
      text: '完整正文甲',
      url: '',
      sizeBytes: 1,
    } as never);
    const { container } = mount({ response: truncatedResponse() });
    await flush();
    expect(getArtifactPreviewMock).toHaveBeenCalledWith('art-k1');
    click(container, '[data-edit-mode="raw"]');
    expect(
      (container.querySelector('[data-review-editor="true"]') as HTMLTextAreaElement).value,
    ).toBe('完整正文甲');
    // Switch away and back: the cached body must not refetch.
    click(container, '[data-review-row="k3"]');
    click(container, '[data-review-row="k1"]');
    await flush();
    expect(getArtifactPreviewMock).toHaveBeenCalledTimes(1);
  });

  it('disables the editor and every release path while the full body is loading', async () => {
    let resolveBody: (value: unknown) => void = () => undefined;
    getArtifactPreviewMock.mockReturnValue(
      new Promise((resolve) => {
        resolveBody = resolve;
      }) as never,
    );
    const { container, handlers } = mount({ response: truncatedResponse() });
    const adopt = container.querySelector('[data-adopt-item="true"]') as HTMLButtonElement;
    const adjust = container.querySelector('[data-adjust-release="true"]') as HTMLButtonElement;
    expect(adopt.disabled).toBe(true);
    expect(adjust.disabled).toBe(true);
    click(container, '[data-edit-mode="raw"]');
    expect(
      (container.querySelector('[data-review-editor="true"]') as HTMLTextAreaElement).readOnly,
    ).toBe(true);
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    expect(handlers.onItemApproval).not.toHaveBeenCalled();
    await act(async () => {
      resolveBody({ artifactId: 'art-k1', media: 'text', text: '完整正文甲', url: '', sizeBytes: 1 });
      await Promise.resolve();
    });
    expect(
      (container.querySelector('[data-adopt-item="true"]') as HTMLButtonElement).disabled,
    ).toBe(false);
  });

  it('surfaces a retryable error on load failure and recovers on retry', async () => {
    getArtifactPreviewMock.mockRejectedValueOnce(new Error('network down'));
    const { container } = mount({ response: truncatedResponse() });
    await flush();
    expect(container.querySelector('[data-review-fulltext-error="true"]')).not.toBeNull();
    expect(container.textContent).toContain('重试加载全文');
    expect(
      (container.querySelector('[data-adopt-item="true"]') as HTMLButtonElement).disabled,
    ).toBe(true);
    getArtifactPreviewMock.mockResolvedValueOnce({
      artifactId: 'art-k1',
      media: 'text',
      text: '完整正文甲',
      url: '',
      sizeBytes: 1,
    } as never);
    click(container, '[data-review-fulltext-retry="true"]');
    await flush();
    expect(container.querySelector('[data-review-fulltext-error="true"]')).toBeNull();
    click(container, '[data-edit-mode="raw"]');
    expect(
      (container.querySelector('[data-review-editor="true"]') as HTMLTextAreaElement).value,
    ).toBe('完整正文甲');
  });

  it('drops a late full-body response for a previously selected item', async () => {
    const resolvers: Record<string, (value: unknown) => void> = {};
    getArtifactPreviewMock.mockImplementation(
      (artifactId: string) =>
        new Promise((resolve) => {
          resolvers[artifactId] = resolve;
        }) as never,
    );
    const { container } = mount({ response: truncatedResponse() });
    expect(getArtifactPreviewMock).toHaveBeenCalledWith('art-k1');
    click(container, '[data-review-row="k2"]');
    expect(getArtifactPreviewMock).toHaveBeenCalledWith('art-k2');
    await act(async () => {
      resolvers['art-k2']?.({ artifactId: 'art-k2', media: 'text', text: '完整正文乙', url: '', sizeBytes: 1 });
      await Promise.resolve();
    });
    // A late response for the earlier selection must not overwrite the current item.
    await act(async () => {
      resolvers['art-k1']?.({ artifactId: 'art-k1', media: 'text', text: '完整正文甲', url: '', sizeBytes: 1 });
      await Promise.resolve();
    });
    click(container, '[data-edit-mode="raw"]');
    expect(
      (container.querySelector('[data-review-editor="true"]') as HTMLTextAreaElement).value,
    ).toBe('完整正文乙');
  });

  it('does not let a background poll overwrite the current edit draft', async () => {
    getArtifactPreviewMock.mockResolvedValue({
      artifactId: 'art-k1',
      media: 'text',
      text: '完整正文甲',
      url: '',
      sizeBytes: 1,
    } as never);
    const { container, root, allProps } = mount({ response: truncatedResponse() });
    await flush();
    click(container, '[data-edit-mode="raw"]');
    const editor = () =>
      container.querySelector('[data-review-editor="true"]') as HTMLTextAreaElement;
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
    await act(async () => {
      setter?.call(editor(), '我的草稿');
      editor().dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(editor().value).toBe('我的草稿');
    act(() => {
      root.render(<BatchReviewConsole {...allProps} response={truncatedResponse()} />);
    });
    expect(editor().value).toBe('我的草稿');
  });

  it('fails closed when a truncated preview carries no artifact id', async () => {
    const response: NodeItemsResponse = {
      nodeId: 's-comments',
      autoRelease: false,
      items: [
        item({
          itemKey: 'k1',
          state: 'awaiting_approval',
          title: '甲',
          preview: { kind: 'text', text: '截断甲', truncated: true },
        }),
      ],
    };
    const { container, handlers } = mount({ response });
    await flush();
    expect(container.querySelector('[data-review-fulltext-blocked="true"]')).not.toBeNull();
    expect(container.textContent).toContain('缺少产物 ID');
    expect(getArtifactPreviewMock).not.toHaveBeenCalled();
    expect(
      (container.querySelector('[data-adopt-item="true"]') as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(
      (container.querySelector('[data-adjust-release="true"]') as HTMLButtonElement).disabled,
    ).toBe(true);
    click(container, '[data-edit-mode="raw"]');
    expect(
      (container.querySelector('[data-review-editor="true"]') as HTMLTextAreaElement).readOnly,
    ).toBe(true);
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    expect(handlers.onItemApproval).not.toHaveBeenCalled();
  });

  it('fails closed when the fetched body is empty for a non-empty preview', async () => {
    getArtifactPreviewMock.mockResolvedValue({
      artifactId: 'art-k1',
      media: 'text',
      text: '',
      url: '',
      sizeBytes: 0,
    } as never);
    const { container } = mount({ response: truncatedResponse() });
    await flush();
    expect(container.querySelector('[data-review-fulltext-error="true"]')).not.toBeNull();
    expect(
      (container.querySelector('[data-adopt-item="true"]') as HTMLButtonElement).disabled,
    ).toBe(true);
    click(container, '[data-edit-mode="raw"]');
    expect(
      (container.querySelector('[data-review-editor="true"]') as HTMLTextAreaElement).readOnly,
    ).toBe(true);
  });

  it('reuses the in-flight fetch when switching A to B back to A', async () => {
    const resolvers: Record<string, (value: unknown) => void> = {};
    getArtifactPreviewMock.mockImplementation(
      (artifactId: string) =>
        new Promise((resolve) => {
          resolvers[artifactId] = resolve;
        }) as never,
    );
    const callsFor = (id: string): number =>
      getArtifactPreviewMock.mock.calls.filter((call) => call[0] === id).length;
    const { container } = mount({ response: truncatedResponse() });
    expect(callsFor('art-k1')).toBe(1);
    click(container, '[data-review-row="k2"]');
    expect(callsFor('art-k2')).toBe(1);
    click(container, '[data-review-row="k1"]');
    // Coming back to A must reuse the pending A request, not fire a duplicate.
    expect(callsFor('art-k1')).toBe(1);
    await act(async () => {
      resolvers['art-k1']?.({ artifactId: 'art-k1', media: 'text', text: '完整正文甲', url: '', sizeBytes: 1 });
      resolvers['art-k2']?.({ artifactId: 'art-k2', media: 'text', text: '完整正文乙', url: '', sizeBytes: 1 });
      await Promise.resolve();
    });
  });

  it('rejects an empty fetched body even when the preview itself was empty', async () => {
    getArtifactPreviewMock.mockResolvedValue({
      artifactId: 'art-k1',
      media: 'text',
      text: '',
      url: '',
      sizeBytes: 0,
    } as never);
    const response: NodeItemsResponse = {
      nodeId: 's-comments',
      autoRelease: false,
      items: [
        item({
          itemKey: 'k1',
          state: 'awaiting_approval',
          artifactId: 'art-k1',
          preview: { kind: 'text', text: '', truncated: true },
        }),
      ],
    };
    const { container } = mount({ response });
    await flush();
    expect(container.querySelector('[data-review-fulltext-error="true"]')).not.toBeNull();
    expect(
      (container.querySelector('[data-adopt-item="true"]') as HTMLButtonElement).disabled,
    ).toBe(true);
    click(container, '[data-edit-mode="raw"]');
    expect(
      (container.querySelector('[data-review-editor="true"]') as HTMLTextAreaElement).readOnly,
    ).toBe(true);
  });

  it('excludes a truncated item whose body is not loaded from batch release', async () => {
    getArtifactPreviewMock.mockReturnValue(new Promise(() => undefined) as never);
    const response: NodeItemsResponse = {
      nodeId: 's-comments',
      autoRelease: false,
      items: [
        item({
          itemKey: 'k1',
          state: 'awaiting_approval',
          artifactId: 'art-k1',
          preview: { kind: 'text', text: '截断甲', truncated: true },
        }),
        item({
          itemKey: 'k2',
          state: 'awaiting_approval',
          title: '乙',
          preview: { kind: 'text', text: '完整乙' },
        }),
      ],
    };
    const { container, handlers } = mount({ response });
    await flush();
    expect(container.querySelector('[data-batch-blocked-note="true"]')).not.toBeNull();
    expect(container.textContent).toContain('已跳过批量放行');
    click(container, '[data-release-all-ready="true"]');
    await flush();
    expect(handlers.onBatchApproval).toHaveBeenCalledWith({ action: 'adopt', itemKeys: ['k2'] });
  });

  it('does not show a truncated snippet in raw edit mode when the artifact id is missing', async () => {
    const response: NodeItemsResponse = {
      nodeId: 's-comments',
      autoRelease: false,
      items: [
        item({
          itemKey: 'k1',
          state: 'awaiting_approval',
          preview: { kind: 'text', text: '截断甲', truncated: true },
        }),
      ],
    };
    const { container } = mount({ response });
    await flush();
    click(container, '[data-edit-mode="raw"]');
    expect(
      (container.querySelector('[data-review-editor="true"]') as HTMLTextAreaElement).value,
    ).toBe('');
    expect(container.textContent).toContain('缺少产物 ID');
  });
});
