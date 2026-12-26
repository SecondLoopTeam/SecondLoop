// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BuildSettledSummary } from '@secondloop/ui-canvas';
import { BuildCompletionToast } from './BuildCompletionToast.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mountedRoots: Array<ReturnType<typeof createRoot>> = [];

const summary: BuildSettledSummary = {
  graphId: 'g1',
  stepCount: 4,
  edgeCount: 3,
  repairRounds: 1,
  durationMs: 65000,
};

beforeEach(() => {
  document.body.innerHTML = '';
});

afterEach(async () => {
  for (const root of mountedRoots.splice(0)) {
    await act(async () => {
      root.unmount();
    });
  }
  document.body.innerHTML = '';
  vi.restoreAllMocks();
  vi.useRealTimers();
});

async function mount(workflowName?: string) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  mountedRoots.push(root);
  await act(async () => {
    root.render(
      <BuildCompletionToast
        summary={summary}
        {...(workflowName === undefined ? {} : { workflowName })}
        onClose={() => undefined}
      />,
    );
  });
  return container;
}

describe('BuildCompletionToast menu pause (Issue #136 acceptance round 1)', () => {
  it('pauses while the run-history menu hides the rail and resumes from the remaining time', async () => {
    vi.useFakeTimers();
    const onClose = vi.fn();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mountedRoots.push(root);
    const renderToast = async (paused: boolean): Promise<void> => {
      await act(async () => {
        root.render(
          <BuildCompletionToast summary={summary} paused={paused} onClose={onClose} />,
        );
      });
    };
    await renderToast(false);
    await act(async () => {
      vi.advanceTimersByTime(2000);
    });
    await renderToast(true);
    await act(async () => {
      vi.advanceTimersByTime(20_000);
    });
    expect(onClose).not.toHaveBeenCalled();
    await renderToast(false);
    await act(async () => {
      vi.advanceTimersByTime(3999);
    });
    expect(onClose).not.toHaveBeenCalled();
    await act(async () => {
      vi.advanceTimersByTime(1);
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe('BuildCompletionToast workflow name (Issue #41 timing A)', () => {
  it('shows the formal workflow name without changing the counts', async () => {
    const container = await mount('抖音主页抓取最新视频点赞数');
    expect(container.textContent).toContain('工作流「抖音主页抓取最新视频点赞数」已生成并就绪');
    expect(container.textContent).toContain('4 个步骤 · 3 条连线 · 自动修复 1 轮 · 用时 01:05');
  });

  it('falls back to the original wording when no name is available', async () => {
    const container = await mount();
    expect(container.textContent).toContain('工作流已生成并就绪');
    expect(container.textContent).not.toContain('工作流「');
    expect(container.textContent).toContain('4 个步骤 · 3 条连线 · 自动修复 1 轮 · 用时 01:05');
  });
});
