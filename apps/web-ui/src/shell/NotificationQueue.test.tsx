// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NotificationQueue, usePausableDismissTimer } from './NotificationQueue.js';
import { SkillEvolutionToast } from './SkillEvolutionToast.js';
import { FieldSyncToast, LinkedApplyToast } from './LinkedApplyToast.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => {
  vi.useRealTimers();
  document.body.innerHTML = '';
});

function ExternalPausedTimerHarness(props: { paused: boolean; onExpire(): void }) {
  usePausableDismissTimer({
    durationMs: 2600,
    restartKey: 'external-pause',
    enabled: true,
    paused: props.paused,
    onExpire: props.onExpire,
  });
  return null;
}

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

describe('NotificationQueue (Issue #136)', () => {
  it('stacks multiple toasts in one top-right vertical column', () => {
    const html = renderToStaticMarkup(
      <NotificationQueue>
        <SkillEvolutionToast
          stepName="清洗商品数据"
          variant="applied"
          onViewDiff={() => undefined}
          onClose={() => undefined}
        />
        <div data-second-toast="true">第二条通知</div>
      </NotificationQueue>,
    );
    expect(html).toContain('data-notification-queue="true"');
    expect(html).toContain('max-w-[min(320px,calc(100%-2rem))]');
    expect(html).toContain('ml-auto');
    expect(html).toContain('flex-col');
    expect(html).toContain('items-end');
    expect(html).toContain('pointer-events-none');
    expect(html).not.toContain('absolute right-4 top-4');
    expect(html).not.toContain('absolute right-3 top-3');
    expect(html.indexOf('data-evolution-toast="true"')).toBeLessThan(
      html.indexOf('data-second-toast="true"'),
    );
  });

  it('hides and pauses the queue while the run-history menu owns the corner', async () => {
    vi.useFakeTimers();
    const onClose = vi.fn();
    const toast = (
      <SkillEvolutionToast
        stepName="抓取视频点赞"
        variant="applied"
        onViewDiff={() => undefined}
        onClose={onClose}
      />
    );
    const { container, rerender, unmount } = await mount(
      <NotificationQueue paused={false}>{toast}</NotificationQueue>,
    );
    expect(container.querySelector('[data-notification-queue="true"]')?.className).not.toContain(
      'hidden',
    );
    await act(async () => {
      vi.advanceTimersByTime(2000);
    });
    await rerender(<NotificationQueue paused>{toast}</NotificationQueue>);
    const queue = container.querySelector('[data-notification-queue="true"]');
    expect(queue?.className).toContain('hidden');
    expect(queue?.getAttribute('data-notification-queue-paused')).toBe('true');
    expect(queue?.getAttribute('aria-hidden')).toBe('true');
    await act(async () => {
      vi.advanceTimersByTime(10_000);
    });
    expect(onClose).not.toHaveBeenCalled();

    await rerender(<NotificationQueue paused={false}>{toast}</NotificationQueue>);
    await act(async () => {
      vi.advanceTimersByTime(3999);
    });
    expect(onClose).not.toHaveBeenCalled();
    await act(async () => {
      vi.advanceTimersByTime(1);
    });
    expect(onClose).toHaveBeenCalledTimes(1);
    await unmount();
  });

  it('renders short summary toasts without concatenating field names', () => {
    const html = renderToStaticMarkup(
      <NotificationQueue>
        <LinkedApplyToast
          artifactCount={2}
          stepCount={3}
          hasScriptUpdates
          onViewChanges={() => undefined}
          onRerunDownstream={() => undefined}
          onUndo={() => undefined}
          onClose={() => undefined}
        />
        <FieldSyncToast
          artifactLabels={['点赞数报告', '评论内容']}
          onUndo={() => undefined}
          onClose={() => undefined}
        />
      </NotificationQueue>,
    );
    expect(html).toContain('已联动更新 2 个产物、3 个步骤（含脚本更新）');
    expect(html).toContain('已同步 2 个产物的字段声明');
    expect(html).not.toContain('点赞数报告');
    expect(html).not.toContain('评论内容');
    expect(html).toContain('data-linked-toast-action="view-changes"');
    expect(html).toContain('data-field-sync-toast-action="undo"');
  });

  it('restarts the countdown when a new sync event reuses the same label shape', async () => {
    vi.useFakeTimers();
    const onClose = vi.fn();
    const renderToast = (eventId: number, artifactLabels: string[]) => (
      <NotificationQueue>
        <FieldSyncToast
          eventId={eventId}
          artifactLabels={artifactLabels}
          autoDismissMs={5000}
          onUndo={() => undefined}
          onClose={onClose}
        />
      </NotificationQueue>
    );
    const { rerender, unmount } = await mount(renderToast(1, ['A', 'B', 'C']));
    await act(async () => {
      vi.advanceTimersByTime(3000);
    });
    await rerender(renderToast(2, ['A', 'D', 'C']));
    await act(async () => {
      vi.advanceTimersByTime(4999);
    });
    expect(onClose).not.toHaveBeenCalled();
    await act(async () => {
      vi.advanceTimersByTime(1);
    });
    expect(onClose).toHaveBeenCalledTimes(1);
    await unmount();
  });

  it('freezes and resumes an externally paused timer from its remaining time', async () => {
    vi.useFakeTimers();
    const onExpire = vi.fn();
    const { rerender, unmount } = await mount(
      <ExternalPausedTimerHarness paused={false} onExpire={onExpire} />,
    );
    await act(async () => {
      vi.advanceTimersByTime(1600);
    });
    await rerender(<ExternalPausedTimerHarness paused onExpire={onExpire} />);
    await act(async () => {
      vi.advanceTimersByTime(20_000);
    });
    expect(onExpire).not.toHaveBeenCalled();
    await rerender(<ExternalPausedTimerHarness paused={false} onExpire={onExpire} />);
    await act(async () => {
      vi.advanceTimersByTime(999);
    });
    expect(onExpire).not.toHaveBeenCalled();
    await act(async () => {
      vi.advanceTimersByTime(1);
    });
    expect(onExpire).toHaveBeenCalledTimes(1);
    await unmount();
  });

  it('pauses a short-summary toast timer while the run-history menu owns the corner', async () => {
    vi.useFakeTimers();
    const onClose = vi.fn();
    const toast = (
      <FieldSyncToast
        artifactLabels={['点赞数报告', '评论内容']}
        autoDismissMs={5000}
        onUndo={() => undefined}
        onClose={onClose}
      />
    );
    const { container, rerender, unmount } = await mount(
      <NotificationQueue paused={false}>{toast}</NotificationQueue>,
    );
    await act(async () => {
      vi.advanceTimersByTime(2000);
    });
    await rerender(<NotificationQueue paused>{toast}</NotificationQueue>);
    await act(async () => {
      vi.advanceTimersByTime(20_000);
    });
    expect(onClose).not.toHaveBeenCalled();
    await rerender(<NotificationQueue paused={false}>{toast}</NotificationQueue>);
    await act(async () => {
      vi.advanceTimersByTime(2999);
    });
    expect(onClose).not.toHaveBeenCalled();
    await act(async () => {
      vi.advanceTimersByTime(1);
    });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain('已同步 2 个产物的字段声明');
    await unmount();
  });

  it('routes a concise rollback alert through the queue and opens the reason drawer', async () => {
    const onViewReason = vi.fn();
    const { container, unmount } = await mount(
      <NotificationQueue>
        <SkillEvolutionToast
          stepName="清洗商品数据"
          variant="rolled_back"
          rollbackReason="连续失败 3 次"
          restoredVersionLabel="v1.4"
          onViewDiff={() => undefined}
          onViewReason={onViewReason}
          onClose={() => undefined}
        />
      </NotificationQueue>,
    );
    const alert = container.querySelector('[data-evolution-toast="true"]');
    expect(alert?.getAttribute('data-evolution-toast-variant')).toBe('rolled_back');
    expect(alert?.getAttribute('role')).toBe('alert');
    expect(alert?.textContent).toContain('已自动回滚：步骤「清洗商品数据」已恢复至稳定版 v1.4');
    expect(alert?.textContent).not.toContain('连续失败 3 次');
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-evolution-toast-action="view-reason"]')
        ?.click();
    });
    expect(onViewReason).toHaveBeenCalledTimes(1);
    await unmount();
  });
});
