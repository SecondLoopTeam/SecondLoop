// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  SkillEvolutionNodeState,
  SkillEvolutionRecordView,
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

function makeProposal(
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
    status: 'pending',
    origin: 'auto_evolution',
    createdAt: '2026-01-01T00:00:00.000Z',
    acknowledgedAt: undefined,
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

function makeCandidate(over: Partial<SkillVersionView> & Record<string, unknown> = {}): SkillVersionView {
  return {
    id: 'skv-cand',
    workspaceId: 'ws',
    graphId: 'g1',
    nodeId: 'n1',
    contentHash: 'h',
    status: 'candidate',
    origin: 'auto_evolution',
    createdAt: '2026-01-01T00:00:00.000Z',
    stats: { sampleCount: 5, successRate: 1 },
    ...over,
  } as SkillVersionView;
}

function baseProps(
  over: Partial<SkillEvolutionRecordsDrawerProps> = {},
): SkillEvolutionRecordsDrawerProps {
  return {
    records: [],
    nodeLabel: (nodeId) => (nodeId === 'n1' ? '抓取视频点赞' : '导出结构化摘要'),
    runNumber: (runId) => (runId === 'run-12' ? 12 : undefined),
    onAccept: () => undefined,
    onReject: () => undefined,
    onOpenModifyHistory: () => undefined,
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

async function setArchiveOpen(container: HTMLElement, open: boolean): Promise<void> {
  const details = container.querySelector<HTMLDetailsElement>(
    '[data-evolution-processed-section="true"]',
  );
  if (details === null) throw new Error('archive details not found');
  await act(async () => {
    details.open = open;
    details.dispatchEvent(new Event('toggle'));
  });
}

describe('SkillEvolutionRecordsDrawer — 优化建议 inbox (Issue #153)', () => {
  it('titles the drawer 优化建议 and drops the 版本/未读 tabs and unread badge', () => {
    const html = renderToStaticMarkup(<SkillEvolutionRecordsDrawer {...baseProps()} />);
    expect(html).toContain('data-skill-evolution-records-drawer="true"');
    expect(html).toContain('优化建议');
    expect(html).not.toContain('条未读');
    expect(html).not.toContain('技能优化记录');
    // No leftover filter tabs, in particular 版本 / 未读.
    expect(html).not.toContain('data-evolution-filter');
    expect(html).not.toContain('data-evolution-version-timeline');
    expect(html).not.toContain('data-evolution-unread-count');
  });

  it('lists only live auto pending suggestions and keeps the archive collapsed', async () => {
    const { container, unmount } = await mount(
      baseProps({
        records: [
          makeProposal({ id: 'pend-auto', status: 'pending' }),
          makeProposal({ id: 'applied-auto', status: 'applied' }),
          makeProposal({ id: 'rejected-auto', status: 'rejected' }),
        ],
      }),
    );
    expect(container.querySelector('[data-evolution-record="pend-auto"]')).not.toBeNull();
    const pendingList = container.querySelector('[data-evolution-pending-list="true"]');
    const archive = container.querySelector('[data-evolution-processed-section="true"]');
    expect(pendingList).not.toBeNull();
    expect(archive).not.toBeNull();
    expect(archive?.textContent).toContain('已处理记录（2）');
    // Collapsed archive rows are not rendered.
    expect(container.querySelector('[data-evolution-record="applied-auto"]')).toBeNull();
    expect(container.querySelector('[data-evolution-record="rejected-auto"]')).toBeNull();
    await setArchiveOpen(container, true);
    expect(container.querySelector('[data-evolution-record="applied-auto"]')).not.toBeNull();
    expect(container.querySelector('[data-evolution-record="rejected-auto"]')).not.toBeNull();
    await unmount();
  });

  it('shows a clean rule diff with frontmatter and @@ hunk headers stripped', async () => {
    const before = '---\nname: scrape-rule\nversion: 1\n---\n\n先收集，再总结。\n---\n附录：保留这段分隔线';
    const after = '---\nname: scrape-rule\nversion: 2\n---\n\n先校验，再总结。\n---\n附录：保留这段分隔线';
    const { container, unmount } = await mount(
      baseProps({
        records: [
          makeProposal({
            id: 'pend-diff',
            previousVariant: { skillMarkdown: before, scripts: {} },
            proposedVariant: { skillMarkdown: after, scripts: {} },
          }),
        ],
      }),
    );
    const diff = container.querySelector('[data-skill-rule-diff="true"]');
    expect(diff).not.toBeNull();
    const text = diff?.textContent ?? '';
    // Config header is stripped …
    expect(text).not.toContain('name: scrape-rule');
    expect(text).not.toContain('version:');
    // … and the changed rule lines are shown.
    expect(text).toContain('先校验，再总结。');
    expect(text).toContain('先收集，再总结。');
    await unmount();
  });

  it('shows the measured effect only when the candidate has samples', async () => {
    const state: SkillEvolutionNodeState = {
      versions: [
        makeCandidate({
          id: 'skv-cand',
          sourceProposalId: 'p1',
          stats: { sampleCount: 5, successRate: 1 },
        }),
      ],
    };
    const withSamples = await mount(
      baseProps({ records: [makeProposal({ id: 'p1' })], nodeStates: { n1: state } }),
    );
    expect(withSamples.container.textContent).toContain('已运行 5 次');
    expect(withSamples.container.textContent).toContain('成功率 100%');
    await withSamples.unmount();

    const none = await mount(
      baseProps({
        records: [makeProposal({ id: 'p2' })],
        nodeStates: {
          n1: {
            versions: [makeCandidate({ sourceProposalId: 'p2', stats: { sampleCount: 0 } })],
          },
        },
      }),
    );
    expect(none.container.querySelector('[data-evolution-metrics="true"]')).toBeNull();
    await none.unmount();
  });

  it('invokes 采纳建议 / 忽略 on the pending suggestion', async () => {
    const onAccept = vi.fn(async () => undefined);
    const onReject = vi.fn(async () => undefined);
    const { container, unmount } = await mount(
      baseProps({ records: [makeProposal({ id: 'pend-1' })], onAccept, onReject }),
    );
    const accept = container.querySelector<HTMLButtonElement>('[data-evolution-action="accept"]');
    const reject = container.querySelector<HTMLButtonElement>('[data-evolution-action="reject"]');
    expect(accept?.textContent).toContain('采纳建议');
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

  it('offers an on-demand trial compare when a trial-able candidate exists', async () => {
    const onStartTrial = vi.fn(async () => undefined);
    const { container, unmount } = await mount(
      baseProps({
        records: [makeProposal({ id: 'pend-1' })],
        nodeStates: {
          n1: { versions: [makeCandidate({ id: 'skv-cand', sourceProposalId: 'pend-1' })] },
        },
        onStartTrial,
      }),
    );
    const trial = container.querySelector<HTMLButtonElement>(
      '[data-evolution-action="start-trial"]',
    );
    expect(trial?.textContent).toContain('试跑对比');
    await act(async () => {
      trial?.click();
    });
    expect(onStartTrial).toHaveBeenCalledWith('n1', 'skv-cand');
    await unmount();
  });

  it('shows a focused failed attempt independently without opening the archive', async () => {
    const onMarkRecordRead = vi.fn(async () => undefined);
    const { container, unmount } = await mount(
      baseProps({
        records: [makeAttempt()],
        focusRecordId: 'sea:run-12:n1::1',
        onMarkRecordRead,
      }),
    );
    // Failed attempts are not part of the terminal archive, so no archive section exists.
    expect(container.querySelector('[data-evolution-processed-section="true"]')).toBeNull();
    expect(container.querySelector('[data-evolution-record="sea:run-12:n1::1"]')).toBeNull();
    expect(container.querySelector('[data-evolution-detail-summary="true"]')?.textContent).toContain(
      '连续自动修复未解决，请人工介入检查',
    );
    expect(container.querySelector('[data-evolution-attempt-detail="true"]')).not.toBeNull();
    expect(onMarkRecordRead).toHaveBeenCalledWith('sea:run-12:n1::1');
    await unmount();
  });

  it('shows a dedicated expired reason and no accept button for a superseded record', async () => {
    const { container, unmount } = await mount(
      baseProps({
        records: [
          makeProposal({
            id: 'exp-1',
            status: 'pending',
            expiredReason: 'superseded_by_user_edit',
          }),
        ],
        onAccept: vi.fn(),
      }),
    );
    // It is not a live todo, so it sits in the archive.
    expect(container.textContent).toContain('已处理记录（1）');
    await setArchiveOpen(container, true);
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-evolution-record="exp-1"]')?.click();
      await Promise.resolve();
    });
    expect(container.textContent).toContain('已过期 · 因人工修改取代');
    expect(container.querySelector('[data-evolution-expired-reason="true"]')).not.toBeNull();
    expect(container.querySelector('[data-evolution-action="accept"]')).toBeNull();
    await unmount();
  });

  it('renders the gate status in Chinese instead of the raw enum', async () => {
    expect(formatGateStatus('passed')).toBe('通过');
    expect(formatGateStatus('failed')).toBe('未通过');
    expect(formatGateStatus('degraded')).toBe('已降级');
    const { container, unmount } = await mount(
      baseProps({ records: [makeAttempt({ gateStatus: 'failed' })], focusRecordId: 'sea:run-12:n1::1' }),
    );
    const gate = container.querySelector('[data-evolution-gate-status="failed"]');
    expect(gate?.textContent).toBe('自测门禁：未通过');
    await unmount();
  });

  it('disables decision buttons with an explanation while replaying a snapshot', async () => {
    const { container, unmount } = await mount(
      baseProps({ readOnly: true, records: [makeProposal({ id: 'pend-1' })] }),
    );
    const accept = container.querySelector<HTMLButtonElement>('[data-evolution-action="accept"]');
    const reject = container.querySelector<HTMLButtonElement>('[data-evolution-action="reject"]');
    expect(accept?.disabled).toBe(true);
    expect(reject?.disabled).toBe(true);
    expect(container.textContent).toContain('历史回看为只读');
    await unmount();
  });
  it('P1-2: only matches the proposal’s own candidate by sourceProposalId and never falls back', async () => {
    const onStartTrial = vi.fn(async () => undefined);
    const mismatch = await mount(
      baseProps({
        records: [makeProposal({ id: 'pend-1' })],
        nodeStates: {
          n1: {
            versions: [
              makeCandidate({ id: 'skv-other', sourceProposalId: 'other-proposal' }),
            ],
          },
        },
        onStartTrial,
      }),
    );
    expect(mismatch.container.querySelector('[data-evolution-action="start-trial"]')).toBeNull();
    await mismatch.unmount();

    const matched = await mount(
      baseProps({
        records: [makeProposal({ id: 'pend-1' })],
        versionsByNode: {
          n1: [
            makeCandidate({
              id: 'skv-right',
              sourceProposalId: 'pend-1',
              stats: { sampleCount: 3, successRate: 0.5 },
            }),
          ],
        },
        onStartTrial,
      }),
    );
    expect(matched.container.textContent).toContain('已运行 3 次');
    const trial = matched.container.querySelector<HTMLButtonElement>(
      '[data-evolution-action="start-trial"]',
    );
    expect(trial).not.toBeNull();
    await act(async () => {
      trial?.click();
    });
    expect(onStartTrial).toHaveBeenCalledWith('n1', 'skv-right');
    await matched.unmount();
  });

  it('P1-2: disables 试跑对比 when the trial safety verdict is ineligible', async () => {
    const { container, unmount } = await mount(
      baseProps({
        records: [makeProposal({ id: 'pend-1' })],
        versionsByNode: {
          n1: [makeCandidate({ id: 'skv-right', sourceProposalId: 'pend-1' })],
        },
        trialSafety: () => ({ eligible: false, reasons: ['含外网脚本'] }),
        onStartTrial: vi.fn(),
      }),
    );
    const trial = container.querySelector<HTMLButtonElement>(
      '[data-evolution-action="start-trial"]',
    );
    expect(trial?.disabled).toBe(true);
    expect(trial?.title).toContain('含外网脚本');
    await unmount();
  });

  it('P1-4: applied records navigate to 修改历史 instead of restoring directly', async () => {
    const onOpenModifyHistory = vi.fn();
    const { container, unmount } = await mount(
      baseProps({
        records: [makeProposal({ id: 'applied-1', status: 'applied' })],
        focusRecordId: 'applied-1',
        onOpenModifyHistory,
      }),
    );
    expect(container.querySelector('[data-evolution-action="restore"]')).toBeNull();
    const open = container.querySelector<HTMLButtonElement>(
      '[data-evolution-action="open-modify-history"]',
    );
    expect(open).not.toBeNull();
    await act(async () => {
      open?.click();
    });
    expect(onOpenModifyHistory).toHaveBeenCalledWith('n1');
    await unmount();
  });

  it('P2-3: archive is terminal-only, hidden while collapsed and never auto-selected', async () => {
    const { container, unmount } = await mount(
      baseProps({
        records: [
          makeProposal({ id: 'applied-1', status: 'applied' }),
          makeProposal({ id: 'rejected-1', status: 'rejected' }),
          makeAttempt({ id: 'failed-attempt', status: 'failed' }),
          makeAttempt({ id: 'running-attempt', status: 'running' }),
        ],
      }),
    );
    // Failed and running attempts stay out of the archive count.
    expect(container.textContent).toContain('已处理记录（2）');
    expect(container.querySelector('[data-evolution-record="applied-1"]')).toBeNull();
    expect(container.querySelector('[data-evolution-detail-summary="true"]')).toBeNull();
    expect(container.textContent).toContain('选择一条建议查看改动对比。');
    await setArchiveOpen(container, true);
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-evolution-record="applied-1"]')?.click();
      await Promise.resolve();
    });
    expect(container.querySelector('[data-evolution-detail-summary="true"]')).not.toBeNull();
    await setArchiveOpen(container, false);
    expect(container.querySelector('[data-evolution-detail-summary="true"]')).toBeNull();
    await unmount();
  });

  it('P2-7: a script-only suggestion names the changed script instead of saying 规则没有变化', async () => {
    const { container, unmount } = await mount(
      baseProps({
        records: [
          makeProposal({
            id: 'script-only',
            previousVariant: { skillMarkdown: '# 相同规范', scripts: { 'a.mjs': 'old()' } },
            proposedVariant: { skillMarkdown: '# 相同规范', scripts: { 'a.mjs': 'new()' } },
            skillPackageDiff: {
              skillMarkdownChanged: false,
              scripts: { added: [], updated: ['a.mjs'], removed: [] },
            },
          }),
        ],
      }),
    );
    expect(container.textContent).not.toContain('规则没有变化');
    const notice = container.querySelector('[data-skill-script-only-notice="true"]');
    expect(notice?.textContent).toContain('a.mjs');
    expect(container.querySelector('[data-skill-script-diff-details="true"]')).not.toBeNull();
    expect(container.querySelector('[data-skill-package-diff="true"]')).not.toBeNull();
    await unmount();
  });

});
