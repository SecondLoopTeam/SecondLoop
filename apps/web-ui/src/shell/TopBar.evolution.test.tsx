// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TopBar } from './TopBar.js';
import type { TopBarProps } from './TopBar.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const noop = (): void => undefined;

function props(over: Partial<TopBarProps> = {}): TopBarProps {
  return {
    workflowName: '工作流',
    runLabel: '第 1 次',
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

describe('TopBar 技能优化 entry (Issue #68 C)', () => {
  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('always shows the entry and hides the unread badge at zero', () => {
    const html = renderToStaticMarkup(<TopBar {...props()} />);
    expect(html).toContain('data-evolution-entry="true"');
    expect(html).toContain('优化建议');
    expect(html).not.toContain('data-evolution-pending-badge');
    expect(html).not.toContain('data-evolution-running');
  });

  it('shows a solid accent unread badge and a running pulse dot', () => {
    const html = renderToStaticMarkup(
      <TopBar {...props({ evolutionPendingCount: 2, evolutionRunning: true })} />,
    );
    const badge = /<[^>]*data-evolution-pending-badge[^>]*>/u.exec(html)?.[0] ?? '';
    expect(badge).toContain('bg-accent-solid');
    expect(badge).toContain('text-white');
    expect(html.replace(/<[^>]+>/g, '')).toContain('2');
    expect(html).toContain('data-evolution-running="true"');
    expect(html).toContain('animate-pulse');
  });

  it('switches to the soft accent active state while the drawer is open', () => {
    const html = renderToStaticMarkup(<TopBar {...props({ evolutionDrawerOpen: true })} />);
    const entry = /<button[^>]*data-evolution-entry="true"[^>]*>/u.exec(html)?.[0] ?? '';
    expect(entry).toContain('bg-accent-soft');
    expect(entry).toContain('text-accent-ink');
  });

  it('opens the records drawer on click', async () => {
    const onOpenEvolutionRecords = vi.fn();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(
        <TopBar {...props({ evolutionPendingCount: 1, onOpenEvolutionRecords })} />,
      );
    });
    const entry = container.querySelector<HTMLButtonElement>('[data-evolution-entry="true"]');
    expect(entry).not.toBeNull();
    await act(async () => {
      entry?.click();
    });
    expect(onOpenEvolutionRecords).toHaveBeenCalledTimes(1);
    await act(async () => root.unmount());
  });
});
