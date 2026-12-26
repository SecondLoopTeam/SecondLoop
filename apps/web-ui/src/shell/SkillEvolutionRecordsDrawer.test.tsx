// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  SkillEvolutionNodeState,
  SkillEvolutionRecordView,
  SkillVersionEvent,
  SkillVersionView,
} from '@secondloop/core';
import {
  SkillEvolutionRecordsDrawer,
  formatGateStatus,
} from './SkillEvolutionRecordsDrawer.js';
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
    origin: 'auto_evolution',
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
  rerender(next: SkillEvolutionRecordsDrawerProps): Promise<void>;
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
    rerender: async (next: SkillEvolutionRecordsDrawerProps) => {
      await act(async () => {
        root.render(<SkillEvolutionRecordsDrawer {...next} />);
      });
    },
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
      ['versions', '版本'],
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
    expect(restore?.textContent).toContain('撤回本次自动优化');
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

  it('keeps focus consumed once so records refreshes do not steal a manually selected row', async () => {
    const records = [
      makeRecord({
        id: 'other-run',
        status: 'pending',
        createdAt: '2026-01-03T00:00:00.000Z',
        sourceRunId: 'run-99',
        acknowledgedAt: undefined,
      }),
      makeRecord({
        id: 'run12-rec',
        status: 'applied',
        createdAt: '2026-01-01T00:00:00.000Z',
        sourceRunId: 'run-12',
      }),
    ];
    const props = baseProps({
      focusRunId: 'run-12',
      records,
      unreadCount: 1,
    });
    const { container, rerender, unmount } = await mount(props);
    expect(
      container.querySelector('[data-evolution-record="run12-rec"]')?.getAttribute('aria-current'),
    ).toBe('true');
    const otherRow = container.querySelector<HTMLButtonElement>(
      '[data-evolution-record="other-run"]',
    );
    await act(async () => {
      otherRow?.click();
    });
    expect(
      container.querySelector('[data-evolution-record="other-run"]')?.getAttribute('aria-current'),
    ).toBe('true');

    // Poll / mark-read refresh delivers a new array with the same content + updated read flag.
    await rerender({
      ...props,
      records: records.map((record) =>
        record.id === 'other-run'
          ? { ...record, acknowledgedAt: '2026-01-04T00:00:00.000Z' }
          : record,
      ),
      unreadCount: 0,
    });
    expect(
      container.querySelector('[data-evolution-record="other-run"]')?.getAttribute('aria-current'),
    ).toBe('true');
    expect(
      container.querySelector('[data-evolution-record="run12-rec"]')?.getAttribute('aria-current'),
    ).toBeNull();

    // A changed focus key is applied again.
    await rerender({
      ...props,
      records,
      focusRunId: null,
      focusRecordId: 'run12-rec',
    });
    expect(
      container.querySelector('[data-evolution-record="run12-rec"]')?.getAttribute('aria-current'),
    ).toBe('true');
    await unmount();
  });

  it('selects and marks read the focused failed attempt while showing its reason', async () => {
    const onMarkRecordRead = vi.fn(async () => undefined);
    const attemptRecord = makeAttempt({
      id: 'sea:run-12:n1::1',
      runId: 'run-12',
      reasonMessage: '连续自动修复未解决，请人工介入检查',
    });
    const props = baseProps({
      focusRecordId: 'sea:run-12:n1::1',
      records: [attemptRecord],
      unreadCount: 1,
      onMarkRecordRead,
    });
    const { container, rerender, unmount } = await mount(props);
    expect(
      container
        .querySelector('[data-evolution-record="sea:run-12:n1::1"]')
        ?.getAttribute('aria-current'),
    ).toBe('true');
    expect(container.querySelector('[data-evolution-detail-summary="true"]')?.textContent).toContain(
      '连续自动修复未解决，请人工介入检查',
    );
    expect(onMarkRecordRead).toHaveBeenCalledTimes(1);
    expect(onMarkRecordRead).toHaveBeenCalledWith('sea:run-12:n1::1');

    await rerender({
      ...props,
      records: [{ ...attemptRecord, acknowledgedAt: '2026-01-05T00:00:00.000Z' }],
      unreadCount: 0,
    });
    expect(onMarkRecordRead).toHaveBeenCalledTimes(1);
    await unmount();
  });

  it('shows every record beyond the first page and can focus the 21st+ record', async () => {
    const records = Array.from({ length: 25 }, (_, index) =>
      makeRecord({
        id: `rec-${String(index + 1)}`,
        status: index % 2 === 0 ? 'applied' : 'pending',
        createdAt: new Date(Date.UTC(2026, 0, 25 - index)).toISOString(),
        acknowledgedAt: index < 5 ? '2026-02-01T00:00:00.000Z' : undefined,
      }),
    );
    const expectedUnread = 20;
    const { container, unmount } = await mount(
      baseProps({
        records,
        unreadCount: expectedUnread,
        focusRecordId: 'rec-21',
      }),
    );
    expect(container.querySelectorAll('[data-evolution-record]')).toHaveLength(25);
    expect(container.querySelector('[data-evolution-record="rec-21"]')).not.toBeNull();
    expect(container.querySelector('[data-evolution-unread-count="true"]')?.textContent).toBe(
      `${String(expectedUnread)} 条未读`,
    );
    expect(container.querySelectorAll('[data-evolution-unread-dot="true"]')).toHaveLength(
      expectedUnread,
    );
    expect(
      container.querySelector('[data-evolution-record="rec-21"]')?.getAttribute('aria-current'),
    ).toBe('true');
    await unmount();
  });

  it('renders the gate status in Chinese instead of the raw enum', async () => {
    expect(formatGateStatus('passed')).toBe('通过');
    expect(formatGateStatus('failed')).toBe('未通过');
    expect(formatGateStatus('degraded')).toBe('已降级');
    const { container, unmount } = await mount(
      baseProps({
        records: [makeAttempt({ gateStatus: 'failed' })],
      }),
    );
    const gate = container.querySelector('[data-evolution-gate-status="failed"]');
    expect(gate?.textContent).toBe('自测门禁：未通过');
    expect(container.textContent).not.toContain('自测门禁：failed');
    await unmount();
  });

  it('disables decision buttons with an explanation while replaying a snapshot', async () => {
    const { container, unmount } = await mount(
      baseProps({
        readOnly: true,
        records: [makeRecord({ id: 'pend-1', status: 'pending', acknowledgedAt: undefined })],
      }),
    );
    const accept = container.querySelector<HTMLButtonElement>(
      '[data-evolution-action="accept"]',
    );
    const reject = container.querySelector<HTMLButtonElement>(
      '[data-evolution-action="reject"]',
    );
    expect(accept?.disabled).toBe(true);
    expect(reject?.disabled).toBe(true);
    expect(accept?.getAttribute('title')).toContain('只读');
    expect(container.textContent).toContain('历史回看为只读');
    await unmount();

    const applied = await mount(
      baseProps({
        readOnly: true,
        records: [makeRecord({ id: 'applied-1', status: 'applied' })],
      }),
    );
    const restore = applied.container.querySelector<HTMLButtonElement>(
      '[data-evolution-action="restore"]',
    );
    expect(restore?.disabled).toBe(true);
    expect(restore?.getAttribute('title')).toContain('只读');
    await applied.unmount();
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

function makeVersion(
  over: Partial<SkillVersionView> & { rollbackActor?: 'auto' | 'manual' | null } = {},
): SkillVersionView {
  return ({
    id: 'skv-1',
    workspaceId: 'ws',
    graphId: 'g1',
    nodeId: 'n1',
    contentHash: 'hash-1',
    baseSkillVersion: '1.4',
    status: 'active',
    // Issue #147: default fixtures are auto-originated so legacy lifecycle tests keep their
    // trial/promote affordances; human-origin cases override this explicitly.
    origin: 'auto_evolution',
    summary: '稳定基线版',
    createdAt: '2026-12-25T03:42:00.000Z',
    ...over,
  } as SkillVersionView);
}

function makeVersionEvent(over: Partial<SkillVersionEvent> = {}): SkillVersionEvent {
  return {
    id: 'evt-1',
    workspaceId: 'ws',
    graphId: 'g1',
    nodeId: 'n1',
    kind: 'rolled_back',
    actor: 'auto',
    createdAt: '2026-12-25T03:42:00.000Z',
    ...over,
  };
}

describe('SkillEvolutionRecordsDrawer version timeline (Issue 110)', () => {
  it('renders the 版本 tab timeline with auto vs manual rollback distinctions and unread dots', () => {
    const versions: SkillVersionView[] = [
      makeVersion({
        id: 'skv-1.5',
        baseSkillVersion: '1.5',
        status: 'rolled_back',
        rollbackActor: 'auto',
        summary: '连续失败 3 次触发自动回滚，已自动恢复至稳定版 v1.4',
        createdAt: '2026-12-25T03:42:00.000Z',
      }),
      makeVersion({
        id: 'skv-1.4',
        baseSkillVersion: '1.4',
        status: 'active',
        summary: '稳定基线版 · 成功率 96% · 样本 12 次',
        createdAt: '2026-12-25T03:40:00.000Z',
      }),
      makeVersion({
        id: 'skv-1.3',
        baseSkillVersion: '1.3',
        status: 'rolled_back',
        rollbackActor: 'manual',
        summary: '由操作员手动回退至 v1.2',
        createdAt: '2026-12-24T19:15:00.000Z',
      }),
      makeVersion({
        id: 'skv-1.2',
        baseSkillVersion: '1.2',
        status: 'retired',
        summary: '被 v1.4 取代后自动停用',
        createdAt: '2026-12-24T14:10:00.000Z',
      }),
    ];
    const html = renderToStaticMarkup(
      <SkillEvolutionRecordsDrawer
        {...baseProps({
          unreadCount: 2,
          versions,
          initialFilter: 'versions',
        })}
      />,
    );
    expect(html).toContain('data-evolution-filter="versions"');
    expect(html).toContain('版本');
    expect(html).toContain('2 条未读');
    expect(html).toContain('data-evolution-version-timeline="true"');
    expect(html).toContain('系统自动回滚');
    expect(html).toContain('人工手动回滚');
    expect(html).toMatch(/data-version-rollback-actor="auto"[^>]*text-danger-ink/u);
    expect(html).toMatch(/data-version-rollback-actor="manual"[^>]*text-warning-ink/u);
    // Header count and timeline dots agree (the first two rows are unread).
    expect(html.match(/data-version-unread-dot="true"/gu)).toHaveLength(2);
    expect(html).toContain('data-version-status="rolled_back"');
    expect(html).toContain('data-version-status="active"');
    expect(html).toContain('data-version-status="retired"');
  });

  it('switches the 48px action bar by selected version status and invokes version actions', async () => {
    const onStartTrial = vi.fn(async () => undefined);
    const onPromoteVersion = vi.fn(async () => undefined);
    const onRetireVersion = vi.fn(async () => undefined);
    const onRollbackVersion = vi.fn(async () => undefined);

    const candidate = await mount(
      baseProps({
        versions: [
          makeVersion({
            id: 'skv-cand',
            baseSkillVersion: '1.6',
            status: 'candidate',
            createdAt: '2026-12-25T04:00:00.000Z',
          }),
        ],
        initialFilter: 'versions',
        onStartTrial,
        onPromoteVersion,
      }),
    );
    expect(candidate.container.textContent).toContain('候选版本可发起试跑或直接晋升');
    expect(candidate.container.textContent).toContain('发起试跑');
    expect(candidate.container.textContent).toContain('晋升生效');
    await act(async () => {
      candidate.container
        .querySelector<HTMLButtonElement>('[data-version-action="promote"]')
        ?.click();
    });
    expect(onPromoteVersion).toHaveBeenCalledWith('n1', 'skv-cand');
    await act(async () => {
      candidate.container
        .querySelector<HTMLButtonElement>('[data-version-action="start-trial"]')
        ?.click();
    });
    expect(onStartTrial).toHaveBeenCalledWith('n1', 'skv-cand');
    await candidate.unmount();

    const active = await mount(
      baseProps({
        versions: [makeVersion({ id: 'skv-active', status: 'active' })],
        initialFilter: 'versions',
        onRetireVersion,
      }),
    );
    expect(active.container.textContent).toContain('停用当前生效版本');
    await act(async () => {
      active.container
        .querySelector<HTMLButtonElement>('[data-version-action="retire"]')
        ?.click();
    });
    expect(onRetireVersion).toHaveBeenCalledWith('n1', 'skv-active');
    await active.unmount();

    const retired = await mount(
      baseProps({
        versions: [
          makeVersion({
            id: 'skv-retired',
            baseSkillVersion: '1.2',
            status: 'retired',
            createdAt: '2026-12-24T14:10:00.000Z',
          }),
        ],
        initialFilter: 'versions',
        onStartTrial,
        onRollbackVersion,
      }),
    );
    expect(retired.container.textContent).toContain('历史回滚版本可重新试跑或恢复到此版本');
    expect(retired.container.textContent).toContain('恢复到此版本');
    await act(async () => {
      retired.container
        .querySelector<HTMLButtonElement>('[data-version-action="rollback-to"]')
        ?.click();
    });
    expect(onRollbackVersion).toHaveBeenCalledWith('n1', 'skv-retired');
    await retired.unmount();
  });

  it('keeps the rollback button idle while the confirm dialog is open', async () => {
    const onRollbackVersion = vi.fn(() => new Promise<void>(() => undefined));
    const retired = await mount(
      baseProps({
        versions: [
          makeVersion({ id: 'skv-retired', status: 'retired', origin: 'auto_evolution' }),
        ],
        initialFilter: 'versions',
        onRollbackVersion,
      }),
    );
    const button = retired.container.querySelector<HTMLButtonElement>(
      '[data-version-action="rollback-to"]',
    );
    await act(async () => {
      button?.click();
      await Promise.resolve();
    });
    expect(onRollbackVersion).toHaveBeenCalledWith('n1', 'skv-retired');
    expect(button?.textContent).toContain('恢复到此版本');
    expect(button?.textContent).not.toContain('恢复中');
    await retired.unmount();
  });
});


describe('SkillEvolutionRecordsDrawer version rollback actor and conflicts (Issue 110)', () => {
  it('uses each version rollbackActor and never falls back to node lastRollback', () => {
    const html = renderToStaticMarkup(
      <SkillEvolutionRecordsDrawer
        {...baseProps({
          unreadCount: 0,
          initialFilter: 'versions',
          nodeStates: {
            n1: {
              lastRollback: {
                id: 'evt-new-auto',
                workspaceId: 'ws',
                graphId: 'g1',
                nodeId: 'n1',
                kind: 'rolled_back',
                actor: 'auto',
                createdAt: '2026-12-25T04:00:00.000Z',
              },
            },
          },
          versions: [
            makeVersion({
              id: 'skv-auto-new',
              baseSkillVersion: '1.6',
              status: 'rolled_back',
              rollbackActor: 'auto',
              createdAt: '2026-12-25T04:00:00.000Z',
            }),
            makeVersion({
              id: 'skv-old-manual',
              baseSkillVersion: '1.3',
              status: 'rolled_back',
              rollbackActor: 'manual',
              createdAt: '2026-12-24T19:15:00.000Z',
            }),
          ],
        })}
      />,
    );
    expect(html).toContain('data-version-rollback-actor="auto"');
    expect(html).toContain('data-version-rollback-actor="manual"');
    expect(html).toMatch(/data-evolution-version-row="skv-old-manual"[\s\S]*?data-version-actor="manual"/u);
  });

  it('shows a neutral 刷新状态 action when a version action hits a 409 conflict', async () => {
    const onPromoteVersion = vi.fn(async () => {
      throw new Error('版本已被其他操作更新，请刷新后重试');
    });
    const onRefreshVersions = vi.fn(async () => undefined);
    const { container, unmount } = await mount(
      baseProps({
        initialFilter: 'versions',
        versions: [
          makeVersion({
            id: 'skv-cand',
            baseSkillVersion: '1.6',
            status: 'candidate',
            createdAt: '2026-12-25T04:00:00.000Z',
          }),
        ],
        onPromoteVersion,
        onRefreshVersions,
      }),
    );
    const promote = container.querySelector<HTMLButtonElement>(
      '[data-version-action="promote"]',
    );
    await act(async () => {
      promote?.click();
      await Promise.resolve();
    });
    const conflict = container.querySelector<HTMLElement>(
      '[data-evolution-version-conflict="true"]',
    );
    expect(conflict?.textContent).toContain('版本已被其他操作更新，请刷新后重试');
    const refresh = container.querySelector<HTMLButtonElement>(
      '[data-version-action="refresh"]',
    );
    expect(refresh?.className).toContain('border-border');
    expect(refresh?.className).toContain('bg-surface-raised');
    expect(refresh?.className).not.toContain('bg-danger-solid');
    await act(async () => {
      refresh?.click();
      await Promise.resolve();
    });
    expect(onRefreshVersions).toHaveBeenCalledWith('n1');
    await unmount();
  });
});

describe('SkillEvolutionRecordsDrawer version origin filter (Issue #147 C)', () => {
  it('renders origin badges and filters history by source', async () => {
    const versions = [
      makeVersion({
        id: 'auto-1',
        status: 'retired',
        origin: 'auto_evolution',
        createdAt: '2026-12-25T04:00:00.000Z',
      }),
      makeVersion({
        id: 'human-1',
        status: 'retired',
        origin: 'step_edit',
        createdAt: '2026-12-24T04:00:00.000Z',
      }),
    ];
    const { container, unmount } = await mount(
      baseProps({ versions, initialFilter: 'versions' }),
    );
    expect(container.querySelector('[data-version-origin-filter="all"]')).not.toBeNull();
    expect(container.querySelector('[data-version-origin-filter="human"]')).not.toBeNull();
    expect(container.querySelector('[data-version-origin-filter="auto"]')).not.toBeNull();
    expect(container.querySelector('[data-evolution-version-row="auto-1"]')).not.toBeNull();
    expect(container.querySelector('[data-evolution-version-row="human-1"]')).not.toBeNull();
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-version-origin-filter="auto"]')?.click();
    });
    expect(container.querySelector('[data-evolution-version-row="auto-1"]')).not.toBeNull();
    expect(container.querySelector('[data-evolution-version-row="human-1"]')).toBeNull();
    await unmount();
  });
});

describe('SkillEvolutionRecordsDrawer — Issue #147 source & lifecycle guards', () => {
  it('never offers trial/promote on a human-origin candidate/trial/canary', () => {
    for (const status of ['candidate', 'trial', 'canary'] as const) {
      const html = renderToStaticMarkup(
        <SkillEvolutionRecordsDrawer
          {...baseProps({
            initialFilter: 'versions',
            versions: [makeVersion({ id: 'v-human', status, origin: 'manual_edit' })],
            onStartTrial: () => undefined,
            onPromoteVersion: () => undefined,
            onRollbackVersion: () => undefined,
          })}
        />,
      );
      expect(html).not.toContain('data-version-action="start-trial"');
      expect(html).not.toContain('data-version-action="promote"');
      expect(html).toContain('data-version-action="rollback-to"');
    }
  });

  it('shows a dedicated expired reason and no accept button for superseded_by_user_edit', async () => {
    const { container, unmount } = await mount(
      baseProps({
        initialFilter: 'history',
        records: [
          makeRecord({
            id: 'exp-1',
            status: 'pending',
            expiredReason: 'superseded_by_user_edit',
          }),
        ],
        onAccept: vi.fn(),
      }),
    );
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-evolution-record="exp-1"]')?.click();
      await Promise.resolve();
    });
    expect(container.textContent).toContain('已过期 · 因人工修改取代');
    expect(container.querySelector('[data-evolution-expired-reason="true"]')).not.toBeNull();
    expect(container.querySelector('[data-evolution-action="accept"]')).toBeNull();
    await unmount();
  });

  it('does not render the self-comparison diff block for the active version', () => {
    const active = makeVersion({
      id: 'v-active',
      status: 'active',
      origin: 'auto_evolution',
      variant: { skillMarkdown: '# active skill', scripts: {} },
    });
    const html = renderToStaticMarkup(
      <SkillEvolutionRecordsDrawer
        {...baseProps({ initialFilter: 'versions', versions: [active] })}
      />,
    );
    expect(html).not.toContain('data-version-diff="true"');
    // the full SKILL.md snapshot remains available for the active version
    expect(html).toContain('SKILL.md');
    expect(html).toContain('# active skill');
  });

  it('flags 当前暂无正式生效版本 when there is no active version', () => {
    const html = renderToStaticMarkup(
      <SkillEvolutionRecordsDrawer
        {...baseProps({
          initialFilter: 'versions',
          versions: [makeVersion({ id: 'v-only', status: 'retired', origin: 'auto_evolution' })],
        })}
      />,
    );
    expect(html).toContain('当前暂无正式生效版本');
    expect(html).toContain('data-version-diff-no-active="true"');
  });

  it('shows the 50-version limit hint when the version list is capped', () => {
    const versions = Array.from({ length: 50 }, (_, index) =>
      makeVersion({ id: `v-${index}`, status: index === 0 ? 'active' : 'retired' }),
    );
    const html = renderToStaticMarkup(
      <SkillEvolutionRecordsDrawer
        {...baseProps({ initialFilter: 'versions', versions })}
      />,
    );
    expect(html).toContain('data-version-limit-hint="true"');
    expect(html).toContain('当前最多显示最近 50 条版本记录');
  });

  it('omits the 50-version limit hint below the cap', () => {
    const html = renderToStaticMarkup(
      <SkillEvolutionRecordsDrawer
        {...baseProps({
          initialFilter: 'versions',
          versions: [makeVersion({ id: 'v-only', status: 'active', origin: 'auto_evolution' })],
        })}
      />,
    );
    expect(html).not.toContain('data-version-limit-hint');
  });

  it('resets the source filter when the drawer open target changes', async () => {
    const versions = [
      makeVersion({ id: 'v-auto', status: 'retired', origin: 'auto_evolution' }),
      makeVersion({ id: 'v-human', status: 'retired', origin: 'manual_edit' }),
    ];
    const { container, rerender, unmount } = await mount(
      baseProps({ initialFilter: 'versions', versions, focusRecordId: null }),
    );
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-version-origin-filter="auto"]')?.click();
      await Promise.resolve();
    });
    expect(
      container.querySelector('[data-version-origin-filter="auto"]')?.getAttribute('aria-selected'),
    ).toBe('true');
    await rerender(baseProps({ initialFilter: 'versions', versions, focusRecordId: 'focus-x' }));
    expect(
      container.querySelector('[data-version-origin-filter="all"]')?.getAttribute('aria-selected'),
    ).toBe('true');
    await unmount();
  });
});
