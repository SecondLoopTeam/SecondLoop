// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SkillVersionRestoreEvent, SkillVersionView } from '@secondloop/core';
import { SkillVersionActionsContext } from './SkillEvolutionPanel.js';
import type { SkillVersionActions } from './SkillEvolutionPanel.js';
import { StepModifyHistoryPanel } from './StepModifyHistoryPanel.js';
import type { StepModifyHistoryPanelProps } from './StepModifyHistoryPanel.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => {
  document.body.innerHTML = '';
});

function version(over: Partial<SkillVersionView> & Record<string, unknown>): SkillVersionView {
  return {
    id: 'skv-x',
    workspaceId: 'ws',
    graphId: 'g1',
    nodeId: 'n1',
    contentHash: 'h',
    status: 'retired',
    origin: 'manual_edit',
    createdAt: '2026-01-01T00:00:00.000Z',
    ...over,
  } as SkillVersionView;
}

const versions: SkillVersionView[] = [
  version({
    id: 'v1',
    versionNumber: 1,
    origin: 'observed_unattributed',
    status: 'retired',
    summary: '初始规范',
    variant: { skillMarkdown: '初始规则A', scripts: {} },
    createdAt: '2026-01-01T00:00:00.000Z',
  }),
  version({
    id: 'v2',
    versionNumber: 2,
    origin: 'step_edit',
    status: 'retired',
    summary: '',
    variant: {
      skillMarkdown: '---\nname: scrape\nversion: 2\n---\n规则A 已更新\n---\n附录分隔线',
      scripts: {},
    },
    stats: { sampleCount: 0 },
    createdAt: '2026-01-02T00:00:00.000Z',
  }),
  version({
    id: 'v3',
    versionNumber: 3,
    origin: 'auto_evolution',
    status: 'active',
    summary: '自动把脚本改稳了',
    variant: { skillMarkdown: '当前规则B', scripts: {} },
    stats: { sampleCount: 4, successRate: 0.5 },
    createdAt: '2026-01-03T00:00:00.000Z',
  }),
];

const events: SkillVersionRestoreEvent[] = [
  {
    id: 'evt-1',
    kind: 'rolled_back',
    createdAt: '2026-01-04T00:00:00.000Z',
    targetVersionId: 'v2',
    targetVersionNumber: 2,
    actor: 'manual',
  },
  {
    id: 'evt-2',
    kind: 'restored_base',
    createdAt: '2026-01-05T00:00:00.000Z',
  },
];

function panelProps(over: Partial<StepModifyHistoryPanelProps> = {}): StepModifyHistoryPanelProps {
  return {
    nodeId: 'n1',
    nodeLabel: '抓取点赞',
    versions,
    events,
    totalVersions: 60,
    activeVersion: versions[2],
    hasCustomVariant: true,
    ...over,
  };
}

function render(
  actions: SkillVersionActions = {},
  over: Partial<StepModifyHistoryPanelProps> = {},
): string {
  return renderToStaticMarkup(
    <SkillVersionActionsContext.Provider value={actions}>
      <StepModifyHistoryPanel {...panelProps(over)} />
    </SkillVersionActionsContext.Provider>,
  );
}

async function mount(
  actions: SkillVersionActions,
  over: Partial<StepModifyHistoryPanelProps> = {},
): Promise<{ container: HTMLDivElement; unmount(): Promise<void> }> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <SkillVersionActionsContext.Provider value={actions}>
        <StepModifyHistoryPanel {...panelProps(over)} />
      </SkillVersionActionsContext.Provider>,
    );
  });
  return {
    container,
    unmount: async () => {
      await act(async () => root.unmount());
      container.remove();
    },
  };
}

function click(el: Element | null | undefined): void {
  act(() => {
    el?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
}

describe('StepModifyHistoryPanel — 修改历史 plain language (Issue #153)', () => {
  it('shows real ascending 第 N 版 with an 初始版本 tag and a single 当前使用中 badge', () => {
    const html = render();
    expect(html).toContain('data-step-modify-history="true"');
    expect(html).toContain('第 1 版');
    expect(html).toContain('第 2 版');
    expect(html).toContain('第 3 版');
    expect(html).toContain('data-version-initial="true"');
    // Only the active version carries the green badge.
    expect(html.match(/data-version-current-badge="true"/gu)).toHaveLength(1);
    // No fake short labels leak into the timeline.
    expect(html).not.toContain('v1.4');
    expect(html).not.toContain('未归因历史');
  });

  it('uses the source-aware plain fallback when a version has no summary', () => {
    const html = render();
    // v2 is a step_edit with an empty summary → 「AI 修改了这一步」.
    expect(html).toContain('AI 修改了这一步');
    expect(html).toContain('自动把脚本改稳了');
  });

  it('mirrors origin labels and drops 已停用/候选/历史版本 status jargon', () => {
    const html = render();
    expect(html).toContain('AI 修改');
    expect(html).toContain('自动优化');
    expect(html).toContain('早期版本');
    expect(html).not.toContain('已停用');
    expect(html).not.toContain('候选');
    expect(html).not.toContain('历史版本<');
  });

  it('renders metrics only when sampleCount > 0', () => {
    const html = render();
    const metrics = [...html.matchAll(/data-version-metrics="true"[^>]*>([\s\S]*?)<\/p>/gu)].map(
      (m) => m[1],
    );
    expect(metrics).toHaveLength(1);
    expect(metrics[0]).toContain('已运行 4 次');
    expect(metrics[0]).toContain('成功率 50%');
    expect(html).not.toContain('已运行 0 次');
  });

  it('renders restore events in plain wording', () => {
    const html = render();
    expect(html).toContain('data-version-event="rolled_back"');
    expect(html).toContain('恢复自第 2 版');
    expect(html).toContain('data-version-event="restored_base"');
    expect(html).toContain('恢复为初始默认技能');
  });

  it('shows a light total-versions hint when the page is truncated', () => {
    const html = render();
    expect(html).toContain('data-modify-history-total-hint="true"');
    expect(html).toContain('共 60 个版本');
  });
});

describe('StepModifyHistoryPanel — clean diff and two-way toggle (Issue #153)', () => {
  it('defaults to 对比上一版 with YAML frontmatter stripped and body --- kept', async () => {
    const { container, unmount } = await mount({});
    const toggle = container.querySelector('[data-version-row-toggle="v2"]');
    click(toggle);
    const diff = container.querySelector('[data-skill-rule-diff="true"]');
    expect(diff).not.toBeNull();
    const text = diff?.textContent ?? '';
    expect(text).not.toContain('name: scrape');
    expect(text).not.toContain('version: 2');
    expect(text).toContain('规则A 已更新');
    // The body-level --- separator survives because only the leading block is stripped.
    expect(text).toContain('附录分隔线');
    // Default mode button is selected.
    expect(
      container.querySelector('[data-diff-mode="previous"]')?.getAttribute('aria-selected'),
    ).toBe('true');
    await unmount();
  });

  it('switches to 对比当前版 and shows the technical full text on demand', async () => {
    const { container, unmount } = await mount({});
    click(container.querySelector('[data-version-row-toggle="v2"]'));
    click(container.querySelector('[data-diff-mode="active"]'));
    expect(
      container.querySelector('[data-diff-mode="active"]')?.getAttribute('aria-selected'),
    ).toBe('true');
    const technical = container.querySelector('[data-version-technical="true"]');
    expect(technical).not.toBeNull();
    // The raw (frontmatter-bearing) source is preserved inside the technical detail.
    expect(technical?.textContent).toContain('name: scrape');
    await unmount();
  });
});

describe('StepModifyHistoryPanel — ConfirmDialog actions (Issue #153)', () => {
  it('restores a historical version through ConfirmDialog, idle until confirmed', async () => {
    const onRollbackVersion = vi.fn(() => new Promise<void>(() => undefined));
    const { container, unmount } = await mount({ onRollbackVersion });
    click(container.querySelector('[data-version-row-toggle="v2"]'));
    const restore = container.querySelector('[data-version-action="rollback"]');
    expect(restore?.textContent).toContain('恢复到此版本');
    click(restore);
    const dialog = container.querySelector('[role="alertdialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog?.textContent).toContain('恢复到此版本');
    // Idle until the operator confirms.
    expect(onRollbackVersion).not.toHaveBeenCalled();
    const confirm = [...(dialog?.querySelectorAll('button') ?? [])].find(
      (button) => button.textContent?.includes('恢复到此版本'),
    );
    click(confirm);
    expect(onRollbackVersion).toHaveBeenCalledWith('n1', 'v2');
    await unmount();
  });

  it('cancels the rollback dialog on Escape without calling the action', async () => {
    const onRollbackVersion = vi.fn(async () => undefined);
    const { container, unmount } = await mount({ onRollbackVersion });
    click(container.querySelector('[data-version-row-toggle="v2"]'));
    click(container.querySelector('[data-version-action="rollback"]'));
    expect(container.querySelector('[role="alertdialog"]')).not.toBeNull();
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(container.querySelector('[role="alertdialog"]')).toBeNull();
    expect(onRollbackVersion).not.toHaveBeenCalled();
    await unmount();
  });

  it('offers 恢复为初始默认技能 for a custom active version behind ConfirmDialog', async () => {
    const onRestoreBase = vi.fn(async () => undefined);
    const { container, unmount } = await mount({ onRestoreBase });
    const entry = container.querySelector('[data-version-action="restore-base"]');
    expect(entry?.textContent).toContain('恢复为初始默认技能');
    click(entry);
    const dialog = container.querySelector('[role="alertdialog"]');
    expect(dialog).not.toBeNull();
    const confirm = [...(dialog?.querySelectorAll('button') ?? [])].find(
      (button) => (button.textContent ?? '').trim() === '恢复',
    );
    await act(async () => {
      confirm?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(onRestoreBase).toHaveBeenCalledWith('n1', 'v3');
    await unmount();
  });

  it('P1-5: hides the restore-base entry when the node has no custom variant', () => {
    const html = render(
      { onRestoreBase: () => undefined },
      { hasCustomVariant: false },
    );
    expect(html).not.toContain('data-version-action="restore-base"');
  });

  it('P1-5: hides the restore-base entry when no active version exists', () => {
    const html = renderToStaticMarkup(
      <SkillVersionActionsContext.Provider value={{ onRestoreBase: () => undefined }}>
        <StepModifyHistoryPanel
          nodeId="n1"
          versions={[version({ id: 'only', versionNumber: 1, origin: 'observed_unattributed', status: 'retired', summary: '初始' })]}
          events={[]}
          hasCustomVariant
        />
      </SkillVersionActionsContext.Provider>,
    );
    expect(html).not.toContain('data-version-action="restore-base"');
  });
});

describe('StepModifyHistoryPanel — stable-only timeline and ordering (Issue #153 P1-3 / P2-1 / P2-2)', () => {
  it('P1-3: filters unactivated auto candidates and hides restore when the variant is missing', () => {
    const timeline = [
      ...versions,
      version({
        id: 'cand-1',
        versionNumber: 4,
        origin: 'auto_evolution',
        status: 'candidate',
        summary: '未生效候选',
        variant: { skillMarkdown: '候选', scripts: {} },
        createdAt: '2026-01-04T00:00:00.000Z',
      }),
      version({
        id: 'trial-1',
        versionNumber: 5,
        origin: 'auto_evolution',
        status: 'trial',
        summary: '试跑候选',
        createdAt: '2026-01-05T00:00:00.000Z',
      }),
      version({
        id: 'no-variant',
        origin: 'manual_edit',
        status: 'retired',
        summary: '无包记录',
        createdAt: '2026-01-06T00:00:00.000Z',
      }),
    ];
    const html = render(
      { onRollbackVersion: () => undefined },
      { versions: timeline, activeVersion: timeline[2], totalVersions: timeline.length },
    );
    expect(html).not.toContain('data-version-row="cand-1"');
    expect(html).not.toContain('data-version-row="trial-1"');
    expect(html).not.toContain('未生效候选');
    // The variant-less retired row is shown, but cannot be restored.
    expect(html).toContain('data-version-row="no-variant"');
    expect(html).not.toContain('data-version-ordinal="0"');
    expect(html).not.toContain('第 0 版');
    const noVariantRow = html.slice(html.indexOf('data-version-row="no-variant"'));
    expect(noVariantRow.slice(0, 800)).not.toContain('恢复到此版本');
  });

  it('P2-1: pins the live version to the top even when it is chronologically oldest', () => {
    const restored = versions.map((item) =>
      item.id === 'v1' ? { ...item, status: 'active' as const } : { ...item, status: 'retired' as const },
    );
    const html = render(
      {},
      { versions: restored, activeVersion: restored[0] },
    );
    const firstRow = /data-version-row="([^"]+)"/u.exec(html)?.[1];
    expect(firstRow).toBe('v1');
    expect(html.match(/data-version-current-badge="true"/gu)).toHaveLength(1);
  });

  it('P2-1: uses neutral wording when versionNumber is missing instead of fabricating 1..20', () => {
    const unnumbered = [
      version({ id: 'u1', status: 'retired', summary: '第一条', variant: { skillMarkdown: 'a', scripts: {} } }),
      version({ id: 'u2', status: 'active', summary: '第二条', variant: { skillMarkdown: 'b', scripts: {} } }),
    ];
    const html = render(
      {},
      { versions: unnumbered, activeVersion: unnumbered[1], totalVersions: 2, events: [] },
    );
    expect(html).toContain('较早版本');
    expect(html).not.toContain('第 1 版');
    expect(html).not.toContain('第 2 版');
    expect(html).not.toContain('data-version-initial="true"');
  });

  it('P2-1: judges truncation against the raw page length before candidate filtering', () => {
    const raw = [
      ...versions,
      version({
        id: 'cand-1',
        versionNumber: 4,
        origin: 'auto_evolution',
        status: 'candidate',
        summary: '候选',
        createdAt: '2026-01-04T00:00:00.000Z',
      }),
    ];
    const html = render({}, { versions: raw, activeVersion: raw[2], totalVersions: raw.length });
    expect(html).not.toContain('data-modify-history-total-hint="true"');
  });

  it('P2-2: compares against the real predecessor in the visible timeline and flags unloaded history', async () => {
    const late = [
      version({
        id: 'late-3',
        versionNumber: 3,
        status: 'active',
        origin: 'manual_edit',
        summary: '当前',
        variant: { skillMarkdown: '第三版', scripts: {} },
        createdAt: '2026-01-03T00:00:00.000Z',
      }),
      version({
        id: 'late-4',
        versionNumber: 4,
        status: 'retired',
        origin: 'manual_edit',
        summary: '第四版',
        variant: { skillMarkdown: '第四版', scripts: {} },
        createdAt: '2026-01-04T00:00:00.000Z',
      }),
    ];
    const { container, unmount } = await mount(
      { onRollbackVersion: () => undefined },
      { versions: late, activeVersion: late[0], totalVersions: late.length },
    );
    click(container.querySelector('[data-version-row-toggle="late-3"]'));
    expect(container.querySelector('[data-clean-rule-diff="no-baseline"]')?.textContent).toContain(
      '更早的版本尚未加载',
    );
    expect(container.textContent).not.toContain('这是初始版本');
    click(container.querySelector('[data-version-row-toggle="late-4"]'));
    expect(container.querySelector('[data-diff-mode="previous"]')?.getAttribute('aria-selected')).toBe(
      'true',
    );
    await unmount();
  });

  it('P2-2: shares the active comparison pair with the technical detail and resets mode on toggle', async () => {
    const withScripts = [
      version({
        id: 's1',
        versionNumber: 1,
        status: 'retired',
        origin: 'manual_edit',
        summary: '一',
        variant: { skillMarkdown: '规则一', scripts: { 'a.py': 'one()' } },
        createdAt: '2026-01-01T00:00:00.000Z',
      }),
      version({
        id: 's2',
        versionNumber: 2,
        status: 'retired',
        origin: 'manual_edit',
        summary: '二',
        variant: { skillMarkdown: '规则二', scripts: { 'a.py': 'two()' } },
        createdAt: '2026-01-02T00:00:00.000Z',
      }),
      version({
        id: 's3',
        versionNumber: 3,
        status: 'active',
        origin: 'manual_edit',
        summary: '三',
        variant: { skillMarkdown: '规则三', scripts: { 'a.py': 'three()' } },
        createdAt: '2026-01-03T00:00:00.000Z',
      }),
    ];
    const { container, unmount } = await mount(
      { onRollbackVersion: () => undefined },
      { versions: withScripts, activeVersion: withScripts[2], totalVersions: withScripts.length },
    );
    click(container.querySelector('[data-version-row-toggle="s2"]'));
    const technical = () => container.querySelector('[data-version-technical="true"]');
    const scriptTab = () => technical()?.querySelector('[data-diff-file="scripts/a.py"]');
    expect(scriptTab()).not.toBeNull();
    click(scriptTab());
    expect(technical()?.textContent).toContain('two()');
    expect(technical()?.textContent).not.toContain('three()');
    click(container.querySelector('[data-diff-mode="active"]'));
    click(technical()?.querySelector('[data-diff-file="scripts/a.py"]'));
    expect(technical()?.textContent).toContain('three()');
    expect(technical()?.textContent).not.toContain('one()');
    // Collapsing and re-opening resets to 对比上一版 (no self-compare carry-over).
    click(container.querySelector('[data-version-row-toggle="s2"]'));
    click(container.querySelector('[data-version-row-toggle="s2"]'));
    expect(container.querySelector('[data-diff-mode="previous"]')?.getAttribute('aria-selected')).toBe(
      'true',
    );
    await unmount();
  });
});
