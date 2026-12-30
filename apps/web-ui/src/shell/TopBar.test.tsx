// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TopBar } from './TopBar.js';
import type { TopBarProps } from './TopBar.js';

/**
 * One 待确认 badge, not two.
 *
 * The bar used to render the step approvals (`3 处待确认`) and the batch-review aggregate
 * (`1 处待确认（待确认 3/20）`) as separate buttons, so the same decision was announced twice
 * — and the second copy is part of what pushed the bar into overflow at 1280.
 */

const noop = (): void => undefined;

function props(over: Partial<TopBarProps> = {}): TopBarProps {
  return {
    workflowName: 'P1 验收工作台',
    runLabel: '第 2 次',
    runTone: 'idle',
    warnings: 0,
    errors: 0,
    pendingApprovals: 0,
    pendingLogins: 0,
    deliverableCount: 0,
    canRun: true,
    isRunning: false,
    isDark: false,
    onOpenWorkflowMenu: noop,
    onOpenRunMenu: noop,
    onRun: noop,
    onStop: noop,
    onFocusApprovals: noop,
    onTidy: noop,
    onUndo: noop,
    onRedo: noop,
    canUndo: false,
    canRedo: false,
    onOpenDeliverables: noop,
    onToggleTheme: noop,
    onOpenSettings: noop,
    ...over,
  };
}

describe('TopBar merged pending entry', () => {
  it('shows one 待确认 badge when step approvals and a batch review are both waiting', () => {
    const html = renderToStaticMarkup(
      <TopBar {...props({ pendingApprovals: 3, pendingReview: { pending: 3, total: 20 } })} />,
    );
    // The batch review aggregate is the one entry; the plain 「3 处待确认」 copy is gone.
    // (The same one button carries a compact label for narrow bars, switched by CSS.)
    // The detail is a nested span (hidden below 1440); the concatenated text is one phrase.
    expect(html.replace(/<[^>]+>/g, '')).toContain('1 处待确认（待确认 3/20）');
    expect(html).not.toContain('3 处待确认');
    expect(html.split('data-pending-review-entry').length - 1).toBe(1);
  });

  it('prints the review aggregate alone when no step approval is open', () => {
    const html = renderToStaticMarkup(
      <TopBar {...props({ pendingReview: { pending: 3, total: 20 } })} />,
    );
    expect(html.replace(/<[^>]+>/g, '')).toContain('1 处待确认（待确认 3/20）');
    expect(html.split('data-pending-review-entry').length - 1).toBe(1);
  });

  it('falls back to the approval count when no review is waiting', () => {
    const html = renderToStaticMarkup(
      <TopBar {...props({ pendingApprovals: 1, pendingLogins: 2, pendingReview: null })} />,
    );
    // Other kinds sit in the detail span; the primary phrase stays a single badge.
    expect(html.replace(/<[^>]+>/g, '')).toContain('1 处待确认2 处待登录');
  });

  it('keeps other pending kinds beside the review entry', () => {
    const html = renderToStaticMarkup(
      <TopBar {...props({ pendingApprovals: 3, pendingLogins: 2, pendingReview: { pending: 3, total: 20 } })} />,
    );
    expect(html.replace(/<[^>]+>/g, '')).toContain('1 处待确认（待确认 3/20） · 2 处待登录');
    expect(html).not.toContain('3 处待确认');
  });

  it('renders no pending badge when nothing is pending', () => {
    const html = renderToStaticMarkup(<TopBar {...props()} />);
    expect(html).not.toContain('待确认');
    expect(html).not.toContain('data-pending-review-entry');
  });
});
describe('TopBar narrow-viewport avoidance (Issue #136)', () => {
  it('scrolls the secondary cluster horizontally instead of clipping the header', () => {
    const html = renderToStaticMarkup(
      <TopBar
        {...props({
          warnings: 2,
          errors: 1,
          deliverableCount: 3,
          evolutionPendingCount: 2,
          evolutionRunning: true,
        })}
      />,
    );
    expect(html).not.toContain('lg:overflow-hidden');
    expect(html).toContain('min-w-0 flex-wrap items-center justify-end gap-1.5 overflow-x-auto');
    expect(html).toContain('md:ml-auto md:w-auto md:flex-nowrap md:shrink');
  });

  it('collapses secondary action labels below 1440 while keeping the run label and aria labels', () => {
    const html = renderToStaticMarkup(
      <TopBar {...props({ deliverableCount: 4, evolutionPendingCount: 1 })} />,
    );
    expect(html).toMatch(/class="hidden min-\[1440px\]:inline">优化建议<\/span>/u);
    expect(html).toMatch(/class="hidden min-\[1440px\]:inline">整理画布<\/span>/u);
    expect(html).toMatch(/class="hidden min-\[1440px\]:inline">交付物 \(/u);
    expect(html).toContain('aria-label="交付物清单，共 4 个"');
    expect(html).toContain('第 2 次');
  });
});

describe('TopBar migration channel pill (Issue #206)', () => {
  const roots: Array<ReturnType<typeof createRoot>> = [];

  afterEach(async () => {
    for (const root of roots.splice(0)) {
      await act(async () => root.unmount());
    }
    document.body.innerHTML = '';
  });

  it('renders the light-green h-7 breathing pill between deliverables and desktop controls in desktop migration', () => {
    const html = renderToStaticMarkup(
      <TopBar
        {...props({
          deliverableCount: 2,
          showDesktopButton: true,
          desktopMigrationAvailable: true,
          migrationChannelActive: true,
          migrationDrawerOpen: false,
        })}
      />,
    );
    const parsed = new DOMParser().parseFromString(html, 'text/html');
    const pill = parsed.querySelector<HTMLElement>('[data-topbar-migration-pill="true"]');
    expect(pill).not.toBeNull();
    expect(pill?.textContent).toContain('迁移通道已开启');
    expect(pill?.getAttribute('title')).toBe(
      '点击查看导入指导或关闭通道，重启软件自动关闭',
    );
    expect(pill?.classList.contains('h-7')).toBe(true);
    expect(pill?.classList.contains('rounded-full')).toBe(true);
    expect(pill?.classList.contains('bg-success-soft')).toBe(true);
    expect(pill?.classList.contains('text-success-ink')).toBe(true);
    const dot = pill?.querySelector<HTMLElement>('.animate-pulse-dot');
    expect(dot).not.toBeNull();
    const deliverablesIndex = html.indexOf('aria-label="交付物清单，共 2 个"');
    const pillIndex = html.indexOf('data-topbar-migration-pill="true"');
    const desktopIndex = html.indexOf('data-topbar-desktop="true"');
    expect(deliverablesIndex).toBeGreaterThanOrEqual(0);
    expect(pillIndex).toBeGreaterThan(deliverablesIndex);
    expect(desktopIndex).toBeGreaterThan(pillIndex);
  });

  it('hides the pill for plain web, inactive channel or an already-open migration drawer', () => {
    const cases: Array<Partial<TopBarProps>> = [
      { desktopMigrationAvailable: false, migrationChannelActive: true, migrationDrawerOpen: false },
      { desktopMigrationAvailable: true, migrationChannelActive: false, migrationDrawerOpen: false },
      { desktopMigrationAvailable: true, migrationChannelActive: true, migrationDrawerOpen: true },
    ];
    for (const over of cases) {
      const html = renderToStaticMarkup(<TopBar {...props(over)} />);
      expect(html).not.toContain('data-topbar-migration-pill');
      expect(html).not.toContain('迁移通道已开启');
    }
  });

  it('clicking the pill re-opens the migration drawer', async () => {
    const onOpenMigrationDrawer = vi.fn();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => {
      root.render(
        <TopBar
          {...props({
            desktopMigrationAvailable: true,
            migrationChannelActive: true,
            migrationDrawerOpen: false,
            onOpenMigrationDrawer,
          })}
        />,
      );
    });
    const pill = container.querySelector<HTMLButtonElement>('[data-topbar-migration-pill="true"]');
    expect(pill).not.toBeNull();
    await act(async () => {
      pill?.click();
    });
    expect(onOpenMigrationDrawer).toHaveBeenCalledTimes(1);
  });
});
