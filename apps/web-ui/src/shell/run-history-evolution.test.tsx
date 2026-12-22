// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RunHistoryEntry } from '@secondloop/core';
import { RunHistoryMenu } from './ShellMenus.js';
import type { RunHistoryMenuProps } from './ShellMenus.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => {
  document.body.innerHTML = '';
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
    runs: [],
    activeRunId: null,
    onSelect: () => undefined,
    onLoadMore: () => undefined,
    hasMore: false,
    onClose: () => undefined,
    ...over,
  };
}

describe('RunHistoryMenu evolution trigger tag (Issue #68 F1 / P2 ②)', () => {
  it('shows a light tag only for runs that triggered evolution', () => {
    const html = renderToStaticMarkup(
      <RunHistoryMenu
        {...props({
          runs: [
            run({ runId: 'r12', runNumber: 12, evolutionTriggers: 2 }),
            run({ runId: 'r11', runNumber: 11, evolutionTriggers: 0 }),
            run({ runId: 'r10', runNumber: 10 }),
          ],
        })}
      />,
    );
    expect(html).toContain('data-evolution-trigger-tag="r12"');
    expect(html).toContain('✨ 触发了 2 次技能优化');
    expect(html).not.toContain('data-evolution-trigger-tag="r11"');
    expect(html).not.toContain('data-evolution-trigger-tag="r10"');
  });

  it('opens the records drawer focused on the run when the tag is clicked', async () => {
    const onOpenEvolutionRun = vi.fn();
    const onSelect = vi.fn();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(
        <RunHistoryMenu
          {...props({
            runs: [run({ runId: 'r12', evolutionTriggers: 1 })],
            onOpenEvolutionRun,
            onSelect,
          })}
        />,
      );
    });
    const tag = container.querySelector<HTMLButtonElement>(
      '[data-evolution-trigger-tag="r12"]',
    );
    await act(async () => {
      tag?.click();
    });
    expect(onOpenEvolutionRun).toHaveBeenCalledWith('r12');
    expect(onSelect).not.toHaveBeenCalled();
    await act(async () => root.unmount());
  });

  it('anchors the menu left-aligned to the trigger button rect instead of a fixed left', () => {
    const html = renderToStaticMarkup(
      <RunHistoryMenu
        {...props({
          runs: [run()],
          anchor: { left: 120, bottom: 80 },
        })}
      />,
    );
    expect(html).toContain('position:fixed');
    expect(html).toContain('left:120px');
    expect(html).toContain('top:84px');
    expect(html).not.toContain('right-0');
  });

  it('falls back to right-0 instead of spilling off-screen when no anchor is available', () => {
    const html = renderToStaticMarkup(
      <RunHistoryMenu {...props({ runs: [run()], anchor: null })} />,
    );
    expect(html).toContain('right-0');
    expect(html).not.toContain('left-0');
  });
});
