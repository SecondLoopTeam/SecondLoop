// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  EVOLUTION_TOAST_AUTO_DISMISS_MS,
  SkillEvolutionToast,
} from './SkillEvolutionToast.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => {
  vi.useRealTimers();
  document.body.innerHTML = '';
});

async function mount(element: React.ReactElement): Promise<{
  container: HTMLDivElement;
  unmount(): Promise<void>;
}> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(element);
  });
  return {
    container,
    unmount: async () => {
      await act(async () => root.unmount());
      container.remove();
    },
  };
}

describe('SkillEvolutionToast (Issue #68 E1)', () => {
  it('renders the applied copy with 查看改动 and 一键恢复', () => {
    const html = renderToStaticMarkup(
      <SkillEvolutionToast
        stepName="抓取视频点赞"
        variant="applied"
        onViewDiff={() => undefined}
        onRestore={() => undefined}
        onClose={() => undefined}
      />,
    );
    expect(html).toContain('data-evolution-toast="true"');
    expect(html).toContain('步骤「抓取视频点赞」已完成自动优化');
    expect(html).toContain('查看改动');
    expect(html).toContain('一键恢复');
    expect(html).toContain('pointer-events-none');
  });

  it('renders the failed copy with 查看原因', () => {
    const html = renderToStaticMarkup(
      <SkillEvolutionToast
        stepName="导出结构化摘要"
        variant="failed"
        onViewDiff={() => undefined}
        onViewReason={() => undefined}
        onClose={() => undefined}
      />,
    );
    expect(html).toContain('步骤「导出结构化摘要」自动优化失败 · 查看原因');
    expect(html).toContain('data-evolution-toast-action="view-reason"');
    expect(html).not.toContain('一键恢复');
  });

  it('auto-dismisses after 6 seconds', async () => {
    vi.useFakeTimers();
    const onClose = vi.fn();
    await mount(
      <SkillEvolutionToast
        stepName="抓取视频点赞"
        variant="applied"
        onViewDiff={() => undefined}
        onClose={onClose}
      />,
    );
    await act(async () => {
      vi.advanceTimersByTime(EVOLUTION_TOAST_AUTO_DISMISS_MS - 1);
    });
    expect(onClose).not.toHaveBeenCalled();
    await act(async () => {
      vi.advanceTimersByTime(1);
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('pauses the countdown while hovered and resumes on leave', async () => {
    vi.useFakeTimers();
    const onClose = vi.fn();
    const { container } = await mount(
      <SkillEvolutionToast
        stepName="抓取视频点赞"
        variant="applied"
        onViewDiff={() => undefined}
        onClose={onClose}
      />,
    );
    const card = container.querySelector('[data-evolution-toast="true"] > div');
    expect(card).not.toBeNull();
    await act(async () => {
      vi.advanceTimersByTime(2000);
      card?.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    });
    await act(async () => {
      vi.advanceTimersByTime(10_000);
    });
    expect(onClose).not.toHaveBeenCalled();
    await act(async () => {
      card?.dispatchEvent(new MouseEvent('mouseout', { bubbles: true }));
    });
    await act(async () => {
      vi.advanceTimersByTime(4000);
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('invokes 查看改动 and 一键恢复 actions', async () => {
    const onViewDiff = vi.fn();
    const onRestore = vi.fn();
    const { container, unmount } = await mount(
      <SkillEvolutionToast
        stepName="抓取视频点赞"
        variant="applied"
        onViewDiff={onViewDiff}
        onRestore={onRestore}
        onClose={() => undefined}
      />,
    );
    const view = container.querySelector<HTMLButtonElement>(
      '[data-evolution-toast-action="view-diff"]',
    );
    const restore = container.querySelector<HTMLButtonElement>(
      '[data-evolution-toast-action="restore"]',
    );
    await act(async () => {
      view?.click();
      restore?.click();
    });
    expect(onViewDiff).toHaveBeenCalledTimes(1);
    expect(onRestore).toHaveBeenCalledTimes(1);
    await unmount();
  });
});
