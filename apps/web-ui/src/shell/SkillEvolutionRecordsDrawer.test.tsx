// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SkillEvolutionNodeState, SkillEvolutionRecordView } from '@secondloop/core';
import { SkillEvolutionRecordsDrawer } from './SkillEvolutionRecordsDrawer.js';
import type { SkillEvolutionRecordsDrawerProps } from './SkillEvolutionRecordsDrawer.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => {
  document.body.innerHTML = '';
});

function makeRecord(
  over: Partial<Extract<SkillEvolutionRecordView, { kind: 'proposal' }>> = {},
): SkillEvolutionRecordView {
  return {
    kind: 'proposal',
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
    ...over,
  };
}

function makeAttempt(
  over: Partial<Extract<SkillEvolutionRecordView, { kind: 'attempt' }>> = {},
): SkillEvolutionRecordView {
  return {
    kind: 'attempt',
    id: 'sea:run-12:n1::1',
    nodeId: 'n1',
    runId: 'run-12',
    attempt: 1,
    status: 'failed',
    reasonMessage: '连续自动修复未解决，请人工介入检查',
    createdAt: '2026-01-02T00:00:00.000Z',
    finishedAt: '2026-01-02T00:01:00.000Z',
    durationMs: 42_000,
    ...over,
  };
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
  it('sorts records newest-first and shows status badges, Run #N tag and unread dot', () => {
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
    expect(html).toContain('Run #12');
    // Only the unread applied/pending row keeps a dot; 已回退 never does (P2-7 ②).
    expect(html.match(/data-evolution-unread-dot="true"/gu)).toHaveLength(1);
    // Summary is truncated with a title attribute.
    expect(html).toContain('title="待确认的优化建议"');
  });

  it('uses the design filter pills and groups ignored/expired/reverted under the last one', async () => {
    const { container, unmount } = await mount(
      baseProps({
        records: [
          makeRecord({ id: 'applied-rec', status: 'applied' }),
          makeRecord({
            id: 'rolled-rec',
            status: 'rolled_back',
            createdAt: '2025-12-31T00:00:00.000Z',
          }),
          makeRecord({
            id: 'superseded-rec',
            status: 'superseded',
            createdAt: '2025-12-30T00:00:00.000Z',
          }),
        ],
      }),
    );
    const pills = [
      ...container.querySelectorAll<HTMLButtonElement>('[data-evolution-filter]'),
    ].map((pill) => [pill.getAttribute('data-evolution-filter'), pill.textContent]);
    expect(pills).toEqual([
      ['all', '全部'],
      ['unread', '未读'],
      ['pending', '待确认'],
      ['history', '已忽略·已过期'],
    ]);
    const history = container.querySelector<HTMLButtonElement>(
      '[data-evolution-filter="history"]',
    );
    await act(async () => {
      history?.click();
    });
    expect(container.querySelector('[data-evolution-record="rolled-rec"]')).not.toBeNull();
    expect(container.querySelector('[data-evolution-record="superseded-rec"]')).not.toBeNull();
    expect(container.querySelector('[data-evolution-record="applied-rec"]')).toBeNull();
    await unmount();
  });

  it('filters to unread records only', async () => {
    const { container, unmount } = await mount(
      baseProps({
        unreadCount: 1,
        records: [
          makeRecord({ id: 'read-rec', status: 'applied' }),
          makeRecord({ id: 'unread-rec', status: 'pending', acknowledgedAt: undefined }),
        ],
      }),
    );
    const unread = container.querySelector<HTMLButtonElement>('[data-evolution-filter="unread"]');
    await act(async () => {
      unread?.click();
    });
    expect(container.querySelector('[data-evolution-record="unread-rec"]')).not.toBeNull();
    expect(container.querySelector('[data-evolution-record="read-rec"]')).toBeNull();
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

  it('does not mark an already-read record read again', async () => {
    const onMarkRecordRead = vi.fn(async () => undefined);
    const { container, unmount } = await mount(
      baseProps({
        onMarkRecordRead,
        records: [makeRecord({ id: 'read-1', status: 'applied' })],
      }),
    );
    const row = container.querySelector<HTMLButtonElement>('[data-evolution-record="read-1"]');
    await act(async () => {
      row?.click();
    });
    expect(onMarkRecordRead).not.toHaveBeenCalled();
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

  it('renders a failed attempt row with its reason and no proposal actions', async () => {
    const onAccept = vi.fn(async () => undefined);
    const { container, unmount } = await mount(
      baseProps({
        unreadCount: 1,
        onAccept,
        records: [makeAttempt()],
      }),
    );
    const row = container.querySelector('[data-evolution-record="sea:run-12:n1::1"]');
    expect(row?.getAttribute('data-evolution-record-kind')).toBe('attempt');
    expect(row?.getAttribute('data-evolution-record-status')).toBe('failed');
    expect(row?.textContent).toContain('优化失败');
    expect(row?.textContent).toContain('连续自动修复未解决，请人工介入检查');
    expect(row?.textContent).toContain('Run #12');
    expect(container.querySelector('[data-evolution-unread-dot="true"]')).not.toBeNull();
    expect(container.querySelector('[data-evolution-attempt-detail="true"]')).not.toBeNull();
    expect(container.querySelector('[data-evolution-action="accept"]')).toBeNull();
    expect(container.querySelector('[data-evolution-action="reject"]')).toBeNull();
    expect(container.querySelector('[data-evolution-action="restore"]')).toBeNull();
    expect(container.querySelector('[data-evolution-readonly="true"]')).not.toBeNull();
    await unmount();
  });

  it('shows the interrupted lease on a running attempt instead of 优化中', async () => {
    const record = makeAttempt({ status: 'running', reasonMessage: undefined });
    const nodeStates: Record<string, SkillEvolutionNodeState> = {
      n1: {
        running: {
          attemptId: record.id,
          startedAt: '2026-01-02T00:00:00.000Z',
          lastInterrupted: {
            acquiredAt: '2026-01-02T00:00:00.000Z',
            expiredAt: '2026-01-02T00:10:00.000Z',
          },
        },
      },
    };
    const { container, unmount } = await mount(
      baseProps({ records: [record], nodeStates }),
    );
    expect(
      container.querySelector('[data-evolution-record="sea:run-12:n1::1"]')?.getAttribute(
        'data-evolution-record-status',
      ),
    ).toBe('interrupted');
    expect(container.querySelector('[data-evolution-status-badge="interrupted"]')).not.toBeNull();
    const interrupted = container.querySelector('[data-evolution-interrupted="true"]');
    expect(interrupted?.textContent).toContain('上次优化已中断（2026-01-02');
    expect(container.textContent).not.toContain('优化中');
    await unmount();
  });

  it('shows the diff with previousVariant baseline, file tabs, line numbers and degraded notice', async () => {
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
    // File tab + line-number gutter + horizontal scroll are part of the design contract.
    expect(container.querySelector('[data-diff-file="SKILL.md"]')).not.toBeNull();
    expect(container.querySelector('[data-diff-line-number="true"]')).not.toBeNull();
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

  it('focuses a failed attempt by its runId when the run produced no proposal', async () => {
    const { container, unmount } = await mount(
      baseProps({
        focusRunId: 'run-12',
        records: [
          makeRecord({
            id: 'other-run',
            status: 'applied',
            createdAt: '2026-01-03T00:00:00.000Z',
            sourceRunId: 'run-99',
          }),
          makeAttempt({
            id: 'sea:run-12:n1::1',
            runId: 'run-12',
            createdAt: '2026-01-01T00:00:00.000Z',
          }),
        ],
      }),
    );
    const attemptRow = container.querySelector('[data-evolution-record="sea:run-12:n1::1"]');
    expect(attemptRow?.getAttribute('aria-current')).toBe('true');
    expect(
      container.querySelector('[data-evolution-record="other-run"]')?.getAttribute('aria-current'),
    ).toBeNull();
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