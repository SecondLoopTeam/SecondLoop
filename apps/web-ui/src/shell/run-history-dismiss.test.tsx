// @vitest-environment happy-dom
import { readFileSync } from 'node:fs';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RunHistoryEntry } from '@secondloop/core';
import { RunHistoryMenu } from './ShellMenus.js';
import type { RunHistoryMenuProps } from './ShellMenus.js';
import { TopBar } from './TopBar.js';
import type { TopBarProps } from './TopBar.js';
import { CommandPalette } from './CommandPalette.js';
import { CanvasTopRail } from './CanvasTopRail.js';
import { NotificationQueue, usePausableDismissTimer } from './NotificationQueue.js';
import { escapeScopeDepth, pushEscapeScope } from './modal-escape-scope.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const app = readFileSync('src/App.tsx', 'utf8');

const roots: Array<ReturnType<typeof createRoot>> = [];

afterEach(async () => {
  for (const root of roots.splice(0)) {
    await act(async () => {
      root.unmount();
    });
  }
  document.body.innerHTML = '';
  vi.useRealTimers();
});

function run(over: Partial<RunHistoryEntry> = {}): RunHistoryEntry {
  return {
    runId: 'run-12',
    graphId: 'g1',
    status: 'succeeded',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    runNumber: 12,
    entrySummary: '抓取 20 个视频',
    pendingApprovals: 0,
    ...over,
  };
}

function props(over: Partial<RunHistoryMenuProps> = {}): RunHistoryMenuProps {
  return {
    runs: [run()],
    activeRunId: null,
    onSelect: () => undefined,
    onLoadMore: () => undefined,
    hasMore: false,
    onClose: () => undefined,
    ...over,
  };
}

function topBarProps(over: Partial<TopBarProps> = {}): TopBarProps {
  return {
    workflowName: '验收工作台',
    runLabel: '第 3 次',
    runTone: 'idle',
    warnings: 0,
    errors: 0,
    pendingApprovals: 0,
    pendingLogins: 0,
    deliverableCount: 0,
    canRun: true,
    isRunning: false,
    isDark: false,
    onOpenWorkflowMenu: () => undefined,
    onOpenRunMenu: () => undefined,
    onRun: () => undefined,
    onStop: () => undefined,
    onFocusApprovals: () => undefined,
    onTidy: () => undefined,
    onUndo: () => undefined,
    onRedo: () => undefined,
    canUndo: false,
    canRedo: false,
    onOpenDeliverables: () => undefined,
    onToggleTheme: () => undefined,
    onOpenSettings: () => undefined,
    ...over,
  };
}

function mountMenu(over: Partial<RunHistoryMenuProps> = {}): {
  container: HTMLDivElement;
  onClose: ReturnType<typeof vi.fn>;
} {
  const onClose = vi.fn();
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  act(() => {
    root.render(<RunHistoryMenu {...props({ onClose, ...over })} />);
  });
  return { container, onClose };
}

function menuPresent(container: ParentNode): boolean {
  return container.querySelector('.floating-shadow') !== null;
}

function addTrigger(): HTMLButtonElement {
  const trigger = document.createElement('button');
  trigger.setAttribute('data-run-menu-trigger', 'true');
  document.body.appendChild(trigger);
  return trigger;
}

describe('RunHistoryMenu · dismiss on blank click / Escape', () => {
  it('closes when a pointerdown lands on blank page area outside the menu', () => {
    const { onClose } = mountMenu();
    act(() => {
      document.body.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('does not close on a pointerdown inside the menu — including its scroll area', () => {
    const { container, onClose } = mountMenu();
    const scroller = container.querySelector<HTMLElement>('[class*="overflow-y-auto"]');
    expect(scroller).not.toBeNull();
    act(() => {
      scroller!.dispatchEvent(new Event('pointerdown', { bubbles: true }));
      // …and on the menu's own padding/empty area.
      container.querySelector<HTMLElement>('.floating-shadow')!.dispatchEvent(
        new Event('pointerdown', { bubbles: true }),
      );
    });
    expect(onClose).not.toHaveBeenCalled();
  });

  it('does not close on a pointerdown on the run-history trigger (so its click toggle owns that path)', () => {
    const trigger = addTrigger();
    const { onClose } = mountMenu();
    act(() => {
      trigger.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    });
    expect(onClose).not.toHaveBeenCalled();
  });

  it('closes on Escape, prevents default, stops propagation and returns focus to the trigger', () => {
    const trigger = addTrigger();
    const { container, onClose } = mountMenu();
    const windowListener = vi.fn();
    window.addEventListener('keydown', windowListener);

    const event = new KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      // Dispatch on a node INSIDE the menu so the event would bubble out to `window` too.
      container.querySelector<HTMLElement>('[class*="overflow-y-auto"]')!.dispatchEvent(event);
    });

    expect(onClose).toHaveBeenCalledTimes(1);
    expect(event.defaultPrevented).toBe(true);
    // The menu took Escape before it reached window-level handlers (drawers behind it).
    expect(windowListener).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(trigger);

    window.removeEventListener('keydown', windowListener);
  });

  it('leaves Escape to an inner layer (delete confirmation) on top of the menu', () => {
    const onDeleteRun = vi.fn();
    const { container, onClose } = mountMenu({ onDeleteRun });

    const deleteButton = container.querySelector<HTMLButtonElement>('[aria-label^="删除第"]');
    expect(deleteButton).not.toBeNull();
    act(() => {
      deleteButton!.click();
    });
    expect(container.querySelector('[role="alertdialog"]')).not.toBeNull();

    // Escape closes only the confirmation, not the whole menu (LIFO scope).
    act(() => {
      document.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
      );
    });
    expect(container.querySelector('[role="alertdialog"]')).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    expect(onDeleteRun).not.toHaveBeenCalled();

    // With the confirmation gone, the next Escape closes the menu.
    act(() => {
      document.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
      );
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('keeps the menu open while interacting inside it (favourite, delete entry)', () => {
    const onToggleFavorite = vi.fn();
    const { container, onClose } = mountMenu({
      onToggleFavorite,
      onDeleteRun: () => undefined,
    });

    act(() => {
      container.querySelector<HTMLButtonElement>('[aria-label="收藏锁定"]')!.click();
    });
    expect(onToggleFavorite).toHaveBeenCalledWith('run-12', true);
    expect(onClose).not.toHaveBeenCalled();

    act(() => {
      container.querySelector<HTMLButtonElement>('[aria-label^="删除第"]')!.click();
    });
    // Deleting opens a confirmation without tearing the menu down.
    expect(container.querySelector('[role="alertdialog"]')).not.toBeNull();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('toggles closed from the real TopBar trigger without a pointerdown→click reopen flicker', async () => {
    function TopBarTriggerHarness(): React.JSX.Element {
      const [open, setOpen] = React.useState(true);
      return (
        <>
          <TopBar {...topBarProps({ onOpenRunMenu: () => setOpen((value) => !value) })} />
          {open ? <RunHistoryMenu {...props({ onClose: () => setOpen(false) })} /> : null}
        </>
      );
    }

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => {
      root.render(<TopBarTriggerHarness />);
    });
    expect(menuPresent(container)).toBe(true);

    // Use the REAL trigger button rendered by TopBar, and click one of its nested spans as a
    // browser would (the pointerdown target is the child, not the button itself).
    const trigger = container.querySelector<HTMLButtonElement>('[data-run-menu-trigger="true"]');
    expect(trigger).not.toBeNull();
    const child = trigger!.querySelector<HTMLElement>('span') ?? trigger!;
    await act(async () => {
      child.dispatchEvent(new Event('pointerdown', { bubbles: true }));
      trigger!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    // Closed and NOT reopened: a pointerdown close would have let the click re-open it.
    expect(menuPresent(container)).toBe(false);
  });

  it('does not let one Escape also close the run menu behind an open CommandPalette (P1)', async () => {
    // The palette's own Escape handler calls preventDefault() but keeps bubbling, so without a
    // `defaultPrevented` guard a single Escape would close BOTH surfaces. Mount the real
    // CommandPalette and a real RunHistoryMenu together, palette opened on top.
    function PaletteOverMenuHarness(): React.JSX.Element {
      const [paletteOpen, setPaletteOpen] = React.useState(true);
      const [runMenuOpen, setRunMenuOpen] = React.useState(true);
      return (
        <>
          <button data-run-menu-trigger="true" onClick={() => setRunMenuOpen((value) => !value)}>
            第 3 次
          </button>
          <CommandPalette
            open={paletteOpen}
            commands={[{ id: 'run', group: 'action', title: '运行整图', keywords: [] }]}
            onClose={() => setPaletteOpen(false)}
            onExecute={() => undefined}
          />
          {runMenuOpen ? (
            <RunHistoryMenu {...props({ onClose: () => setRunMenuOpen(false) })} />
          ) : null}
        </>
      );
    }

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => {
      root.render(<PaletteOverMenuHarness />);
    });

    const search = container.querySelector<HTMLInputElement>('[aria-label="搜索命令"]');
    expect(search).not.toBeNull();
    expect(menuPresent(container)).toBe(true);

    // First Escape: closes only the palette, the run menu stays open.
    await act(async () => {
      search!.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
      );
    });
    expect(container.querySelector('[aria-label="搜索命令"]')).toBeNull();
    expect(menuPresent(container)).toBe(true);

    // Second Escape: now the run menu closes and focus returns to its trigger.
    await act(async () => {
      document.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
      );
    });
    expect(menuPresent(container)).toBe(false);
    expect(document.activeElement).toBe(
      container.querySelector('[data-run-menu-trigger="true"]'),
    );
  });
});

function ExpiringToast(props: { onExpire(): void }): React.JSX.Element {
  usePausableDismissTimer({
    durationMs: 1000,
    restartKey: 'toast-1',
    enabled: true,
    onExpire: props.onExpire,
  });
  return <div data-toast="true">已同步</div>;
}

describe('run-history menu ↔ top rail / notification queue linkage', () => {
  it('restores the rail and queue, resuming the dismiss timer, once the menu closes', async () => {
    vi.useFakeTimers();
    let expired = false;

    function LinkageHarness(): React.JSX.Element {
      const [runMenuOpen, setRunMenuOpen] = React.useState(true);
      return (
        <>
          <CanvasTopRail
            viewingSnapshot
            hidden={runMenuOpen}
            onReturnToDraft={() => undefined}
          >
            <div data-snapshot-banner="true">历史快照横幅</div>
          </CanvasTopRail>
          <NotificationQueue paused={runMenuOpen}>
            <ExpiringToast
              onExpire={() => {
                expired = true;
              }}
            />
          </NotificationQueue>
          {runMenuOpen ? (
            <RunHistoryMenu {...props({ onClose: () => setRunMenuOpen(false) })} />
          ) : null}
        </>
      );
    }

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => {
      root.render(<LinkageHarness />);
    });

    // While the menu owns the corner: rail hidden, queue paused, toast clock frozen.
    expect(container.querySelector('[data-rail-hidden-by-menu="true"]')).not.toBeNull();
    expect(container.querySelector('[data-notification-queue-paused="true"]')).not.toBeNull();
    await act(async () => {
      vi.advanceTimersByTime(5000);
    });
    expect(expired).toBe(false);

    // A blank-page click closes the menu through the same onClose → setRunMenuOpen(false) path.
    await act(async () => {
      document.body.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    });
    expect(container.querySelector('[data-rail-hidden-by-menu]')).toBeNull();
    expect(container.querySelector('[data-notification-queue-paused="true"]')).toBeNull();

    // The paused clock resumes and the toast now expires.
    await act(async () => {
      vi.advanceTimersByTime(1000);
    });
    expect(expired).toBe(true);
  });

  it('wires App to derive the rail/queue from runMenuOpen and close it via setRunMenuOpen(false)', () => {
    expect(app).toContain('hidden={runMenuOpen}');
    // Target the NotificationQueue's own prop (the `paused={runMenuOpen}` at App.tsx around
    // the BuildCompletionToast is a different surface), so this pins the queue's real input.
    const queue = app.match(/<NotificationQueue paused=\{([^}]+)\}>/u);
    expect(queue).not.toBeNull();
    expect(queue![1]).toContain('runMenuOpen');
    expect(app).toMatch(/<RunHistoryMenu[\s\S]*?onClose=\{\(\) => setRunMenuOpen\(false\)\}/u);
  });
});

describe('RunHistoryMenu · escape scope hygiene', () => {
  it('releases its escape scope and listener when unmounted', async () => {
    const onClose = vi.fn();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    addTrigger();
    act(() => {
      root.render(<RunHistoryMenu {...props({ onClose })} />);
    });
    // The menu owns exactly one LIFO escape scope while open.
    expect(escapeScopeDepth()).toBe(1);

    await act(async () => {
      root.unmount();
    });
    // Unmount pops the scope AND removes the keydown listener.
    expect(escapeScopeDepth()).toBe(0);
    act(() => {
      document.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
      );
    });
    expect(onClose).not.toHaveBeenCalled();
  });

  it('only reacts to Escape while it is the innermost scope', () => {
    const { onClose } = mountMenu();
    const releaseInner = pushEscapeScope('inner-dialog');
    act(() => {
      document.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
      );
    });
    expect(onClose).not.toHaveBeenCalled();
    releaseInner();
    act(() => {
      document.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
      );
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
