// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { StepEditMiniCapsule } from './CanvasFloating.js';
import type { StepEditCapsuleItem } from './CanvasFloating.js';

/** The single-step AI edit mini capsule (Issue #82 WP2B / 2A): open, expand-list and stop. */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mounted: Array<{ unmount(): void }> = [];
afterEach(() => {
  for (const item of mounted.splice(0)) item.unmount();
  document.body.innerHTML = '';
});

function mount(element: React.ReactElement): HTMLDivElement {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => root.render(element));
  mounted.push({
    unmount: () => {
      act(() => root.unmount());
      container.remove();
    },
  });
  return container;
}

function items(): StepEditCapsuleItem[] {
  return [
    {
      taskId: 't1',
      nodeId: 'step-1',
      nodeLabel: '抓取商品详情',
      stageLabel: 'AI 正在修改',
      status: 'running',
      startedAt: Date.now() - 18_000,
    },
    {
      taskId: 't2',
      nodeId: 'step-2',
      nodeLabel: '解析规格参数',
      stageLabel: '第 2 轮修复中',
      status: 'repairing',
      startedAt: Date.now() - 8_000,
    },
  ];
}

describe('StepEditMiniCapsule', () => {
  it('shows the latest step, mono timer and its stop, and opens that step on click', () => {
    const onOpenTask = vi.fn();
    const onStopTask = vi.fn();
    const container = mount(
      <StepEditMiniCapsule items={items()} onOpenTask={onOpenTask} onStopTask={onStopTask} />,
    );
    expect(container.textContent).toContain('抓取商品详情');
    expect(container.textContent).toContain('AI 正在修改');
    expect(container.textContent ?? '').toMatch(/\d\d:\d\d/);

    const capsule = container.querySelector('[data-build-capsule="true"]') as HTMLElement;
    act(() => capsule.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    expect(onOpenTask).toHaveBeenCalledWith('step-1');

    const stop = Array.from(container.querySelectorAll('button')).find((button) =>
      (button.textContent ?? '').includes('停止修改'),
    );
    expect(stop).toBeDefined();
    expect(stop?.getAttribute('aria-label')).toBe('停止修改');
    expect(container.textContent).not.toContain('停止生成');
    act(() => stop?.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    expect(onStopTask).toHaveBeenCalledWith('t1');
  });

  it('expands to a multi-task list so a background task stays reachable', () => {
    const onOpenTask = vi.fn();
    const container = mount(
      <StepEditMiniCapsule items={items()} onOpenTask={onOpenTask} onStopTask={() => undefined} />,
    );
    const expand = Array.from(container.querySelectorAll('button')).find(
      (button) => button.getAttribute('aria-label') === '展开进度浮窗',
    );
    expect(expand).toBeDefined();
    act(() => expand?.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    // The second task's label appears in the expanded list.
    expect(container.textContent).toContain('解析规格参数');
  });

  it('renders nothing with no active task', () => {
    const container = mount(
      <StepEditMiniCapsule items={[]} onOpenTask={() => undefined} onStopTask={() => undefined} />,
    );
    expect(container.innerHTML).toBe('');
  });
});
