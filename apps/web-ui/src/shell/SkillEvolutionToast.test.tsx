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
  rerender(next: React.ReactElement): Promise<void>;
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
    rerender: async (next: React.ReactElement) => {
      await act(async () => {
        root.render(next);
      });
    },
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
    expect(html).toContain('步骤「导出结构化摘要」自动优化失败');
    expect(html).not.toContain('自动优化失败 · 查看原因');
    expect(html).toContain('data-evolution-toast-action="view-reason"');
    expect(html).not.toContain('一键恢复');
  });

  it('uses a solid light-blue capsule for 查看改动 and an outlined button for 一键恢复', () => {
    const html = renderToStaticMarkup(
      <SkillEvolutionToast
        stepName="抓取视频点赞"
        variant="applied"
        onViewDiff={() => undefined}
        onRestore={() => undefined}
        onClose={() => undefined}
      />,
    );
    expect(html).toMatch(/data-evolution-toast-action="view-diff"[^>]*bg-accent-soft/gu);
    expect(html).toMatch(
      /data-evolution-toast-action="restore"[^>]*rounded-full border border-border bg-surface/gu,
    );
  });

  it('gives a replacement toast a full 6 seconds from its arrival (P2-2)', async () => {
    vi.useFakeTimers();
    const onClose = vi.fn();
    const first = (
      <SkillEvolutionToast
        stepName="抓取视频点赞"
        variant="applied"
        onViewDiff={() => undefined}
        onClose={onClose}
      />
    );
    const { rerender, unmount } = await mount(first);
    await act(async () => {
      vi.advanceTimersByTime(5000);
    });
    await rerender(
      <SkillEvolutionToast
        stepName="导出结构化摘要"
        variant="failed"
        onViewDiff={() => undefined}
        onViewReason={() => undefined}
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
    await unmount();
  });

  it('disables 一键恢复 with an explanation while replaying a snapshot', () => {
    const html = renderToStaticMarkup(
      <SkillEvolutionToast
        stepName="抓取视频点赞"
        variant="applied"
        readOnly
        onViewDiff={() => undefined}
        onRestore={() => undefined}
        onClose={() => undefined}
      />,
    );
    const restoreTag = /<button[^>]*data-evolution-toast-action="restore"[^>]*>/u.exec(html)?.[0] ?? '';
    expect(restoreTag).toContain('disabled');
    expect(restoreTag).toContain('历史回看为只读');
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


describe('SkillEvolutionToast rolled_back variant (Issue 110)', () => {
  it('renders a persistent role=alert with red accent, concise rollback sentence and one reason action', () => {
    const html = renderToStaticMarkup(
      <SkillEvolutionToast
        stepName="清洗商品数据"
        variant="rolled_back"
        rollbackReason="连续失败 3 次"
        restoredVersionLabel="v1.4"
        onViewDiff={() => undefined}
        onViewBaseline={() => undefined}
        onViewVersionRecords={() => undefined}
        onClose={() => undefined}
      />,
    );
    expect(html).toContain('role="alert"');
    expect(html).toContain('data-evolution-toast-variant="rolled_back"');
    expect(html).toContain('自动回滚 · 需确认');
    expect(html).toContain('已自动回滚：步骤「清洗商品数据」已恢复至稳定版 v1.4');
    expect(html).not.toContain('连续失败 3 次');
    expect(html).toContain('border-danger/40');
    expect(html).not.toContain('border-l-danger');
    expect(html).toContain('data-evolution-toast-action="view-reason"');
    expect(html).toContain('查看原因');
    expect(html).not.toContain('查看基线对比');
    expect(html).not.toContain('查看版本记录');
    expect(html).not.toContain('一键恢复');
  });

  it('never auto-dismisses and waits for the close/action buttons', async () => {
    vi.useFakeTimers();
    const onClose = vi.fn();
    const onViewReason = vi.fn();
    const { container, unmount } = await mount(
      <SkillEvolutionToast
        stepName="清洗商品数据"
        variant="rolled_back"
        restoredVersionLabel="v1.4"
        onViewDiff={() => undefined}
        onViewReason={onViewReason}
        onClose={onClose}
      />,
    );
    await act(async () => {
      vi.advanceTimersByTime(60_000);
    });
    expect(onClose).not.toHaveBeenCalled();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-evolution-toast-action="view-reason"]')
        ?.click();
    });
    expect(onViewReason).toHaveBeenCalledTimes(1);

    await act(async () => {
      container.querySelector<HTMLButtonElement>('button[aria-label="关闭自动回滚提醒"]')?.click();
    });
    expect(onClose).toHaveBeenCalledTimes(1);
    await unmount();
  });

  it('switching from an auto-dismissing toast to rolled_back cancels its countdown', async () => {
    vi.useFakeTimers();
    const onClose = vi.fn();
    const { rerender, unmount } = await mount(
      <SkillEvolutionToast
        stepName="清洗商品数据"
        variant="applied"
        onViewDiff={() => undefined}
        onClose={onClose}
      />,
    );
    await act(async () => {
      vi.advanceTimersByTime(2000);
    });
    await rerender(
      <SkillEvolutionToast
        stepName="清洗商品数据"
        variant="rolled_back"
        restoredVersionLabel="v1.4"
        onViewDiff={() => undefined}
        onClose={onClose}
      />,
    );
    await act(async () => {
      vi.advanceTimersByTime(60_000);
    });
    expect(onClose).not.toHaveBeenCalled();
    await unmount();
  });
});

describe('SkillEvolutionToast restored variant (Issue #153 UX bug 1)', () => {
  it('shows a normal auto-dismissing success toast for a manual version restore', async () => {
    vi.useFakeTimers();
    const onClose = vi.fn();
    const { container, unmount } = await mount(
      <SkillEvolutionToast
        stepName="清洗商品数据"
        variant="restored"
        restoredVersionLabel="第 2 版"
        onViewDiff={() => undefined}
        onClose={onClose}
      />,
    );
    expect(container.querySelector('[data-evolution-toast-variant="restored"]')).not.toBeNull();
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(container.textContent).toContain('已恢复至第 2 版');
    expect(container.textContent).not.toContain('自动回滚');
    expect(container.textContent).not.toContain('需确认');
    expect(container.querySelector('[data-evolution-toast-action]')).toBeNull();

    await act(async () => {
      vi.advanceTimersByTime(EVOLUTION_TOAST_AUTO_DISMISS_MS);
    });
    expect(onClose).toHaveBeenCalledTimes(1);
    await unmount();
  });

  it('names the shared default skill when restoring the base skill', () => {
    const html = renderToStaticMarkup(
      <SkillEvolutionToast
        stepName="清洗商品数据"
        variant="restored"
        restoredVersionLabel="初始默认技能"
        onViewDiff={() => undefined}
        onClose={() => undefined}
      />,
    );
    expect(html).toContain('已恢复为初始默认技能');
    expect(html).not.toContain('自动回滚');
    expect(html).not.toContain('需确认');
  });
});
