// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SkillEvolutionProposalView } from '@secondloop/core';
import { SkillEvolutionRecordsDrawer } from './SkillEvolutionRecordsDrawer.js';
import type { SkillEvolutionRecordsDrawerProps } from './SkillEvolutionRecordsDrawer.js';
import type { EvolutionRecord } from '../lib/evolution-status.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => {
  document.body.innerHTML = '';
});

function makeRecord(over: Partial<EvolutionRecord> = {}): EvolutionRecord {
  const base: SkillEvolutionProposalView = {
    id: 'rec-1',
    workspaceId: 'ws',
    graphId: 'g1',
    nodeId: 'n1',
    baseRevision: 1,
    preChangeRevision: 1,
    previousVariant: { skillMarkdown: '# 旧规范', scripts: { 'a.mjs': 'old' } },
    proposedVariant: { skillMarkdown: '# 新规范', scripts: { 'a.mjs': 'new' } },
    skillPackageDiff: {
      skillMarkdownChanged: true,
      scripts: { added: [], updated: ['a.mjs'], removed: [] },
    },
    summary: '把抓取脚本沉淀为伴随脚本',
    status: 'applied',
    createdAt: '2026-01-01T00:00:00.000Z',
    acknowledgedAt: '2026-01-01T00:01:00.000Z',
  };
  return { ...base, ...over };
}

function baseProps(
  over: Partial<SkillEvolutionRecordsDrawerProps> = {},
): SkillEvolutionRecordsDrawerProps {
  return {
    records: [],
    unreadCount: 0,
    nodeLabel: (nodeId) => (nodeId === 'n1' ? '抓取视频点赞' : '导出结构化摘要'),
    runNumber: (runId) => (runId === 'run-12' ? 12 : undefined),
    onMarkAllRead: () => undefined,
    onAccept: () => undefined,
    onReject: () => undefined,
    onRestore: () => undefined,
    onClose: () => undefined,
    ...over,
  };
}

async function mount(props: SkillEvolutionRecordsDrawerProps): Promise<{
  container: HTMLDivElement;
  unmount(): Promise<void>;
}> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(<SkillEvolutionRecordsDrawer {...props} />);
  });
  return {
    container,
    unmount: async () => {
      await act(async () => root.unmount());
      container.remove();
    },
  };
}

describe('SkillEvolutionRecordsDrawer (Issue #68 E2)', () => {
  it('sorts records newest-first and shows status badges, run tag and unread dot', () => {
    const html = renderToStaticMarkup(
      <SkillEvolutionRecordsDrawer
        {...baseProps({
          unreadCount: 1,
          records: [
            makeRecord({
              id: 'older',
              createdAt: '2026-01-01T00:00:00.000Z',
              status: 'applied',
              sourceRunId: 'run-12',
            }),
            makeRecord({
              id: 'newer',
              createdAt: '2026-01-02T00:00:00.000Z',
              status: 'pending',
              sourceRunId: 'run-12',
              acknowledgedAt: undefined,
              summary: '待确认的优化建议',
            }),
            makeRecord({
              id: 'rolled',
              createdAt: '2025-12-31T00:00:00.000Z',
              status: 'rolled_back',
            }),
          ],
        })}
      />,
    );
    expect(html).toContain('data-skill-evolution-records-drawer="true"');
    expect(html).toContain('1 条未读');
    const newer = html.indexOf('data-evolution-record="newer"');
    const older = html.indexOf('data-evolution-record="older"');
    const rolled = html.indexOf('data-evolution-record="rolled"');
    expect(newer).toBeGreaterThan(-1);
    expect(newer).toBeLessThan(older);
    expect(older).toBeLessThan(rolled);
    expect(html).toContain('已自动优化');
    expect(html).toContain('待确认');
    expect(html).toContain('已回退');
    expect(html).toContain('第 12 次运行');
    expect(html).toContain('data-evolution-unread-dot="true"');
    // Summary is truncated with a title attribute.
    expect(html).toContain('title="待确认的优化建议"');
  });

  it('filters by status including 已回退', async () => {
    const { container, unmount } = await mount(
      baseProps({
        records: [
          makeRecord({ id: 'applied-rec', status: 'applied' }),
          makeRecord({ id: 'rolled-rec', status: 'rolled_back', createdAt: '2025-12-31T00:00:00.000Z' }),
        ],
      }),
    );
    const rolledFilter = container.querySelector<HTMLButtonElement>(
      '[data-evolution-filter="rolled_back"]',
    );
    expect(rolledFilter?.textContent).toBe('已回退');
    await act(async () => {
      rolledFilter?.click();
    });
    expect(container.querySelector('[data-evolution-record="rolled-rec"]')).not.toBeNull();
    expect(container.querySelector('[data-evolution-record="applied-rec"]')).toBeNull();
    await unmount();
  });

  it('marks a record read on click and marks all read from the header', async () => {
    const onMarkRecordRead = vi.fn(async () => undefined);
    const onMarkAllRead = vi.fn(async () => undefined);
    const { container, unmount } = await mount(
      baseProps({
        unreadCount: 1,
        onMarkRecordRead,
        onMarkAllRead,
        records: [
          makeRecord({ id: 'unread-1', status: 'pending', acknowledgedAt: undefined }),
        ],
      }),
    );
    const row = container.querySelector<HTMLButtonElement>('[data-evolution-record="unread-1"]');
    await act(async () => {
      row?.click();
    });
    expect(onMarkRecordRead).toHaveBeenCalledWith('unread-1');

    const markAll = container.querySelector<HTMLButtonElement>(
      '[data-evolution-action="mark-all-read"]',
    );
    await act(async () => {
      markAll?.click();
    });
    expect(onMarkAllRead).toHaveBeenCalledTimes(1);
    await unmount();
  });

  it('shows the pending accept/reject actions and invokes them', async () => {
    const onAccept = vi.fn(async () => undefined);
    const onReject = vi.fn(async () => undefined);
    const { container, unmount } = await mount(
      baseProps({
        onAccept,
        onReject,
        records: [makeRecord({ id: 'pend-1', status: 'pending' })],
      }),
    );
    const accept = container.querySelector<HTMLButtonElement>(
      '[data-evolution-action="accept"]',
    );
    const reject = container.querySelector<HTMLButtonElement>(
      '[data-evolution-action="reject"]',
    );
    expect(accept?.textContent).toContain('采纳');
    expect(reject?.textContent).toContain('忽略');
    await act(async () => {
      accept?.click();
    });
    await act(async () => {
      reject?.click();
    });
    expect(onAccept).toHaveBeenCalledWith('pend-1');
    expect(onReject).toHaveBeenCalledWith('pend-1');
    await unmount();
  });

  it('shows the one-click restore action for applied records', async () => {
    const onRestore = vi.fn(async () => undefined);
    const { container, unmount } = await mount(
      baseProps({
        onRestore,
        records: [makeRecord({ id: 'applied-1', status: 'applied', nodeId: 'n1' })],
      }),
    );
    const restore = container.querySelector<HTMLButtonElement>(
      '[data-evolution-action="restore"]',
    );
    expect(restore?.textContent).toContain('一键恢复上一版');
    await act(async () => {
      restore?.click();
    });
    expect(onRestore).toHaveBeenCalledWith('n1');
    await unmount();
  });

  it('renders a read-only bottom bar for rejected/superseded records', async () => {
    const { container, unmount } = await mount(
      baseProps({
        records: [makeRecord({ id: 'rejected-1', status: 'rejected' })],
      }),
    );
    expect(container.querySelector('[data-evolution-readonly="true"]')).not.toBeNull();
    expect(container.querySelector('[data-evolution-action="restore"]')).toBeNull();
    expect(container.querySelector('[data-evolution-action="accept"]')).toBeNull();
    await unmount();
  });

  it('shows the diff with previousVariant baseline, baseVariant note and degraded notice', async () => {
    const longBefore = 'a'.repeat(21_000);
    const longAfter = `${'a'.repeat(21_000)}\nb`;
    const { container, unmount } = await mount(
      baseProps({
        records: [
          makeRecord({
            id: 'long-1',
            status: 'applied',
            previousVariant: { skillMarkdown: longBefore, scripts: {} },
            proposedVariant: { skillMarkdown: longAfter, scripts: {} },
            skillPackageDiff: {
              skillMarkdownChanged: true,
              scripts: { added: [], updated: [], removed: [] },
            },
            baseVariant: { skillMarkdown: '# run snapshot', scripts: {} },
          }),
        ],
      }),
    );
    expect(container.querySelector('[data-skill-package-diff="true"]')).not.toBeNull();
    expect(container.textContent).toContain('本次运行实际版本');
    expect(container.querySelector('[data-skill-diff-degraded="true"]')?.textContent).toContain(
      '内容过长，已按行块展示',
    );
    // The code container scrolls horizontally.
    expect(container.innerHTML).toContain('overflow-x-auto');
    await unmount();
  });

  it('focuses a record by run id when opened from the run-history tag', async () => {
    const { container, unmount } = await mount(
      baseProps({
        focusRunId: 'run-12',
        records: [
          makeRecord({
            id: 'other-run',
            status: 'pending',
            createdAt: '2026-01-03T00:00:00.000Z',
            sourceRunId: 'run-99',
          }),
          makeRecord({
            id: 'run12-rec',
            status: 'applied',
            createdAt: '2026-01-01T00:00:00.000Z',
            sourceRunId: 'run-12',
          }),
        ],
      }),
    );
    expect(
      container.querySelector('[data-evolution-record="run12-rec"]')?.getAttribute('aria-current'),
    ).toBe('true');
    await unmount();
  });

  it('surfaces a 409/stale error message in the drawer', async () => {
    const onAccept = vi.fn(async () => {
      throw new Error('草稿已被更新（版本冲突），已同步最新草稿与优化状态，请重试。');
    });
    const { container, unmount } = await mount(
      baseProps({
        onAccept,
        records: [makeRecord({ id: 'pend-1', status: 'pending' })],
      }),
    );
    const accept = container.querySelector<HTMLButtonElement>('[data-evolution-action="accept"]');
    await act(async () => {
      accept?.click();
      await Promise.resolve();
    });
    expect(container.querySelector('[data-evolution-drawer-error="true"]')?.textContent).toContain(
      '版本冲突',
    );
    await unmount();
  });
});
