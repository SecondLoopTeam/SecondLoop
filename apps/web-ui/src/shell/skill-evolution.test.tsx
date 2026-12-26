// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  GraphIR,
  SkillEvolutionNodeState,
  SkillEvolutionProposalView,
  SkillVariantPackage,
  SkillVersionView,
  StepNode,
} from '@secondloop/core';
import { NodeDetailDrawer } from './NodeDetailDrawer.js';
import type { NodeDetailDrawerProps } from './NodeDetailDrawer.js';
import { SkillEvolutionPanel, SkillPackageDiffView, scriptDiffRows } from './SkillEvolutionPanel.js';
import { diffSkillVariants } from '@secondloop/core';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mounted: Array<{ unmount(): void }> = [];

afterEach(() => {
  for (const item of mounted.splice(0)) item.unmount();
  document.body.innerHTML = '';
});

async function mount(element: React.ReactElement): Promise<HTMLDivElement> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(element);
  });
  mounted.push({
    unmount: () => {
      act(() => root.unmount());
      container.remove();
    },
  });
  return container;
}

function buttonByText(container: HTMLElement, text: string): HTMLButtonElement | undefined {
  return Array.from(container.querySelectorAll('button')).find(
    (candidate) => (candidate.textContent ?? '').trim() === text,
  );
}

async function click(el: Element | undefined | null): Promise<void> {
  if (el === undefined || el === null) throw new Error('element not found');
  await act(async () => {
    el.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await Promise.resolve();
  });
}

function setTextareaValue(textarea: HTMLTextAreaElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')?.set;
  act(() => {
    setter?.call(textarea, value);
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

function setInputValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
  act(() => {
    setter?.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

const previousVariant: SkillVariantPackage = {
  skillMarkdown: '# 旧规范\n\n先收集，再总结。',
  scripts: {
    'collect.py': 'print("old")',
    'helper.py': 'print("helper")',
  },
};

const proposedVariant: SkillVariantPackage = {
  skillMarkdown: '# 新规范\n\n先校验，再总结。',
  scripts: {
    'collect.py': 'print("new")',
    'extra.py': 'print("extra")',
  },
};

function pendingProposal(): SkillEvolutionProposalView {
  return {
    id: 'prop-1',
    workspaceId: 'ws',
    graphId: 'g1',
    nodeId: 'step-1',
    baseRevision: 3,
    preChangeRevision: 3,
    previousVariant,
    proposedVariant,
    skillPackageDiff: diffSkillVariants(previousVariant, proposedVariant),
    summary: '把收集脚本改得更稳，并补充一段规范校验。',
    status: 'pending',
    origin: 'auto_evolution',
    createdAt: '2026-01-01T00:00:00.000Z',
  };
}

const appliedState: SkillEvolutionNodeState = {
  applied: {
    proposalId: 'prop-0',
    variantId: 'step-1-variant',
    summary: '补充了输出校验',
    previousVariant: { skillMarkdown: '# 旧规范', scripts: { 'collect.py': 'v1' } },
    createdAt: '2026-01-01T00:00:00.000Z',
    origin: 'auto_evolution',
  },
};

const appliedCurrent: SkillVariantPackage = {
  skillMarkdown: '# 新规范',
  scripts: { 'collect.py': 'v2', 'extra.py': 'new' },
};

describe('SkillPackageDiffView', () => {
  it('renders the design file tabs with per-file change badges', () => {
    const html = renderToStaticMarkup(
      <SkillPackageDiffView before={previousVariant} after={proposedVariant} />,
    );
    expect(html).toContain('data-skill-markdown-diff="changed"');
    expect(html).toContain('data-skill-script-diff="true"');
    expect(html).toContain('data-diff-file="SKILL.md"');
    expect(html).toContain('data-script-change="updated"');
    expect(html).toContain('data-script-change="added"');
    expect(html).toContain('data-script-change="removed"');
    expect(html).toContain('data-script-name="collect.py"');
    expect(html).toContain('data-script-name="extra.py"');
    expect(html).toContain('data-script-name="helper.py"');
    expect(html).toContain('新增');
    expect(html).toContain('修改');
    expect(html).toContain('删除');
  });

  it('shows the selected file as a line-numbered hunk with horizontal scrolling', () => {
    const html = renderToStaticMarkup(
      <SkillPackageDiffView before={previousVariant} after={proposedVariant} />,
    );
    expect(html).toContain('data-skill-diff-hunk="true"');
    expect(html).toContain('@@ -');
    expect(html).toContain('data-diff-line-number="true"');
    expect(html).toContain('data-diff-line="del"');
    expect(html).toContain('data-diff-line="ins"');
    expect(html).toContain('overflow-x-auto');
    expect(html).toContain('MD · UTF-8');
  });

  it('switches a script file into the code view', async () => {
    const container = await mount(
      <SkillPackageDiffView before={previousVariant} after={proposedVariant} />,
    );
    const tab = container.querySelector<HTMLButtonElement>('[data-diff-file="scripts/extra.py"]');
    expect(tab).not.toBeNull();
    await act(async () => {
      tab?.click();
    });
    expect(container.textContent).toContain('print("extra")');
    expect(container.textContent).toContain('UTF-8');
  });

  it('reports no changes clearly when both sides match', () => {
    const html = renderToStaticMarkup(
      <SkillPackageDiffView before={previousVariant} after={previousVariant} />,
    );
    expect(html).toContain('data-skill-markdown-diff="unchanged"');
    expect(html).toContain('data-skill-diff-empty="true"');
    expect(html).not.toContain('data-skill-script-diff');
  });

  it('orders script diff rows added, updated, removed', () => {
    const rows = scriptDiffRows(
      previousVariant,
      proposedVariant,
      diffSkillVariants(previousVariant, proposedVariant),
    );
    expect(rows.map((row) => [row.change, row.name])).toEqual([
      ['added', 'extra.py'],
      ['updated', 'collect.py'],
      ['removed', 'helper.py'],
    ]);
  });
});

describe('SkillEvolutionPanel', () => {
  it('renders the pending suggestion summary, diff and accept/reject actions', () => {
    const html = renderToStaticMarkup(
      <SkillEvolutionPanel nodeId="step-1" state={{ pending: pendingProposal() }} />,
    );
    expect(html).toContain('data-evolution-panel="pending"');
    expect(html).toContain('待查看优化建议');
    expect(html).toContain('把收集脚本改得更稳');
    expect(html).toContain('data-evolution-action="accept"');
    expect(html).toContain('data-evolution-action="reject"');
    expect(html).toContain('采纳');
    expect(html).toContain('忽略');
    expect(html).toContain('data-skill-package-diff="true"');
  });

  it('renders the applied summary, comparison and one-click restore', () => {
    const html = renderToStaticMarkup(
      <SkillEvolutionPanel
        nodeId="step-1"
        state={appliedState}
        currentVariant={appliedCurrent}
      />,
    );
    expect(html).toContain('data-evolution-panel="applied"');
    expect(html).toContain('已自动优化');
    expect(html).toContain('补充了输出校验');
    expect(html).toContain('data-evolution-action="restore"');
    expect(html).toContain('撤回本次自动优化');
    expect(html).toContain('data-skill-package-diff="true"');
    expect(html).toContain('data-script-name="collect.py"');
    // P2-3: applied uses the same success semantics as the card and drawer badges.
    const root = /<section[^>]*data-evolution-panel="applied"[^>]*>/u.exec(html)?.[0] ?? '';
    expect(root).toContain('bg-success-soft');
    expect(root).toContain('border-success');
    expect(root).not.toContain('bg-accent-soft');
    expect(html).toContain('text-success-ink');
    const restore = /<button[^>]*data-evolution-action="restore"[^>]*>/u.exec(html)?.[0] ?? '';
    expect(restore).toContain('border-success/40');
    expect(restore).toContain('text-success-ink');
    expect(restore).not.toContain('text-accent-ink');
  });

  it('disables panel decisions with an explanation while replaying a snapshot', () => {
    const html = renderToStaticMarkup(
      <SkillEvolutionPanel
        nodeId="step-1"
        state={{ pending: pendingProposal() }}
        onAccept={() => undefined}
        onReject={() => undefined}
        readOnly
      />,
    );
    const accept = /<button[^>]*data-evolution-action="accept"[^>]*>/u.exec(html)?.[0] ?? '';
    const reject = /<button[^>]*data-evolution-action="reject"[^>]*>/u.exec(html)?.[0] ?? '';
    expect(accept).toContain('disabled');
    expect(reject).toContain('disabled');
    expect(accept).toContain('历史回看为只读');
  });

  it('renders nothing when the node has no evolution state', () => {
    expect(
      renderToStaticMarkup(<SkillEvolutionPanel nodeId="step-1" state={undefined} />),
    ).toBe('');
  });

  it('invokes accept, reject and restore with the right identifiers', async () => {
    const onAccept = vi.fn(async () => undefined);
    const onReject = vi.fn(async () => undefined);
    const container = await mount(
      <SkillEvolutionPanel
        nodeId="step-1"
        state={{ pending: pendingProposal() }}
        onAccept={onAccept}
        onReject={onReject}
      />,
    );
    await click(buttonByText(container, '采纳自动优化'));
    expect(onAccept).toHaveBeenCalledWith('prop-1');
    await click(buttonByText(container, '忽略建议'));
    expect(onReject).toHaveBeenCalledWith('prop-1');

    const onRestore = vi.fn(async () => undefined);
    const appliedContainer = await mount(
      <SkillEvolutionPanel
        nodeId="step-1"
        state={appliedState}
        currentVariant={appliedCurrent}
        onRestore={onRestore}
      />,
    );
    await click(buttonByText(appliedContainer, '撤回本次自动优化'));
    expect(onRestore).toHaveBeenCalledWith('step-1');
  });
});

const variantStep: StepNode = {
  id: 'step-1',
  nodeType: 'step',
  label: '研究笔记整理',
  kind: 'skill',
  executionTier: 'fast',
  skillRef: {
    skillId: 'research',
    skillVersion: '1',
    variant: {
      baseSkillId: 'research',
      baseSkillVersion: '1',
      variantId: 'step-1-variant',
      skillMarkdown: '# 原规范',
      scripts: {
        'collect.py': 'print("one")',
        'helper.py': 'print("two")',
      },
      inputs: [
        { slot: 'source', label: 'Source', required: true, dataType: { media: 'markdown', cardinality: 'single' } },
      ],
      outputs: [
        { slot: 'notes', label: 'Notes', required: true, dataType: { media: 'markdown', cardinality: 'single' } },
      ],
    },
  },
  inputs: [],
  outputs: [],
  config: {},
  budget: { maxTokens: 8192 },
};

const graph: GraphIR = {
  graphId: 'g1',
  version: 1,
  blackboardSchemaVersion: 1,
  nodes: [variantStep],
  edges: [],
};

const noop = (): void => undefined;

function drawerProps(overrides: Partial<NodeDetailDrawerProps> = {}): NodeDetailDrawerProps {
  return {
    node: variantStep,
    graph,
    run: null,
    events: [],
    runtimes: {},
    streams: {},
    skills: [],
    skillOptions: [],
    browserProfiles: [],
    previews: {},
    previewErrors: {},
    initialTab: 'settings',
    onClose: noop,
    onSelectNode: noop,
    onPropose: noop,
    onOpenReview: noop,
    onOpenLogin: noop,
    onCreateProfile: noop,
    onRerun: noop,
    onAbort: noop,
    onLoadPreview: noop,
    onReplaceArtifact: noop,
    onRestoreArtifact: noop,
    onUploadSourceAsset: async () => undefined,
    ...overrides,
  };
}

describe('SkillSettings script list and save', () => {
  it('lists companion scripts and submits the complete variant when saving edits', async () => {
    const onPropose = vi.fn();
    const container = await mount(<NodeDetailDrawer {...drawerProps({ onPropose })} />);
    expect(container.textContent).toContain('随附脚本');
    expect(container.textContent).toContain('collect.py');
    expect(container.textContent).toContain('helper.py');

    const bodyEditor = container.querySelector(
      'textarea[data-skill-markdown-editor="true"]',
    ) as HTMLTextAreaElement;
    setTextareaValue(bodyEditor, '# 新规范');

    const collectEditor = container.querySelector(
      'textarea[aria-label="脚本正文 collect.py"]',
    ) as HTMLTextAreaElement;
    expect(collectEditor).toBeTruthy();
    expect(collectEditor.value).toBe('print("one")');
    setTextareaValue(collectEditor, 'print("one-updated")');

    const nameInput = container.querySelector(
      'input[aria-label="新脚本文件名"]',
    ) as HTMLInputElement;
    setInputValue(nameInput, 'new.py');
    await click(buttonByText(container, '新增脚本'));
    const newEditor = container.querySelector(
      'textarea[aria-label="脚本正文 new.py"]',
    ) as HTMLTextAreaElement;
    expect(newEditor).toBeTruthy();
    setTextareaValue(newEditor, 'print("new")');

    await click(container.querySelector('button[data-script-delete="helper.py"]'));

    await click(buttonByText(container, '保存为本图定制指令'));
    expect(onPropose).toHaveBeenCalledTimes(1);
    const [mutations, label] = onPropose.mock.calls[0] as [
      Array<{ kind: string; nodeId: string; patch?: { variant?: Record<string, unknown> } }>,
      string,
    ];
    expect(label).toBe('保存为本图定制指令');
    expect(mutations).toEqual([
      {
        kind: 'updateStep',
        nodeId: 'step-1',
        patch: {
          variant: {
            baseSkillId: 'research',
            baseSkillVersion: '1',
            variantId: 'step-1-variant',
            skillMarkdown: '# 新规范',
            scripts: {
              'collect.py': 'print("one-updated")',
              'new.py': 'print("new")',
            },
            inputs: variantStep.skillRef?.variant?.inputs,
            outputs: variantStep.skillRef?.variant?.outputs,
          },
        },
      },
    ]);
  });

  it('keeps existing scripts when only the markdown body is edited', async () => {
    const onPropose = vi.fn();
    const container = await mount(<NodeDetailDrawer {...drawerProps({ onPropose })} />);
    const bodyEditor = container.querySelector(
      'textarea[data-skill-markdown-editor="true"]',
    ) as HTMLTextAreaElement;
    setTextareaValue(bodyEditor, '# 只改正文');
    await click(buttonByText(container, '保存为本图定制指令'));
    const variant = (onPropose.mock.calls[0]?.[0] as Array<{ patch?: { variant?: { scripts?: Record<string, string> } } }>)[0]
      ?.patch?.variant;
    expect(variant?.scripts).toEqual({
      'collect.py': 'print("one")',
      'helper.py': 'print("two")',
    });
  });

  it('renders pending evolution controls inside the settings drawer', async () => {
    const onAcceptEvolution = vi.fn(async () => undefined);
    const container = await mount(
      <NodeDetailDrawer
        {...drawerProps({
          evolutionState: { pending: pendingProposal() },
          onAcceptEvolution,
        })}
      />,
    );
    expect(container.textContent).toContain('待查看优化建议');
    await click(buttonByText(container, '采纳自动优化'));
    expect(onAcceptEvolution).toHaveBeenCalledWith('prop-1');
  });
});


function makeVersion(over: Partial<SkillVersionView> = {}): SkillVersionView {
  return {
    id: 'skv-1',
    workspaceId: 'ws',
    graphId: 'g1',
    nodeId: 'step-1',
    contentHash: 'hash-1',
    baseSkillVersion: '1.4',
    status: 'active',
    summary: '稳定基线版本',
    origin: 'auto_evolution',
    createdAt: '2026-12-25T03:00:00.000Z',
    ...over,
  };
}

describe('SkillEvolutionPanel version section (Issue 110)', () => {
  it('renders all six version status badges with semantic tones and the score table', () => {
    const active = makeVersion({ id: 'skv-active', status: 'active', baseSkillVersion: '1.4' });
    const versions: SkillVersionView[] = [
      makeVersion({ id: 'skv-cand', status: 'candidate', baseSkillVersion: '1.5' }),
      makeVersion({ id: 'skv-trial', status: 'trial', baseSkillVersion: '1.6' }),
      makeVersion({ id: 'skv-canary', status: 'canary', baseSkillVersion: '1.7' }),
      active,
      makeVersion({ id: 'skv-retired', status: 'retired', baseSkillVersion: '1.3' }),
      makeVersion({ id: 'skv-rolled', status: 'rolled_back', baseSkillVersion: '1.2' }),
    ];
    const html = renderToStaticMarkup(
      <SkillEvolutionPanel
        nodeId="step-1"
        state={{ activeVersion: active, versions }}
      />,
    );
    expect(html).toContain('data-evolution-panel="versions"');
    expect(html).toContain('技能版本');
    for (const label of ['候选', '试跑中', '灰度抽样', '当前生效', '已停用', '已回滚']) {
      expect(html).toContain(label);
    }
    expect(html).toContain('bg-accent-soft text-accent-ink');
    expect(html).toContain('bg-warning-soft text-warning-ink');
    expect(html).toContain('bg-success-soft text-success-ink');
    expect(html).toContain('bg-surface-sunken text-text-secondary');
    expect(html).toContain('bg-danger-soft text-danger-ink');
    expect(html).toContain('data-skill-version-score-table="true"');
    expect(html).toContain('样本不足（需 ≥3 次有效运行才评估）');
    expect(html).toContain('发起试跑');
    expect(html).toContain('晋升生效');
    expect(html).toContain('停用');
    expect(html).toContain('恢复到此版本');
  });

  it('invokes version actions and shows the submitting promote label', async () => {
    let resolvePromote: (() => void) | undefined;
    const onPromoteVersion = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolvePromote = resolve;
        }),
    );
    const onStartTrial = vi.fn(async () => undefined);
    const active = makeVersion({ id: 'skv-active', status: 'active' });
    const candidate = makeVersion({ id: 'skv-cand', status: 'candidate', baseSkillVersion: '1.5' });
    const container = await mount(
      <SkillEvolutionPanel
        nodeId="step-1"
        state={{ activeVersion: active, versions: [candidate, active] }}
        onStartTrial={onStartTrial}
        onPromoteVersion={onPromoteVersion}
      />,
    );
    const activePromote = container.querySelector<HTMLButtonElement>(
      '[data-version-id="skv-active"][data-version-action="promote"]',
    );
    expect(activePromote).toBeNull();
    const activeRollback = container.querySelector<HTMLButtonElement>(
      '[data-version-id="skv-active"][data-version-action="rollback-to"]',
    );
    expect(activeRollback).toBeNull();
    const activeRetire = container.querySelector<HTMLButtonElement>(
      '[data-version-id="skv-active"][data-version-action="retire"]',
    );
    expect(activeRetire?.textContent).toContain('停用当前生效版本');

    const promote = container.querySelector<HTMLButtonElement>(
      '[data-version-id="skv-cand"][data-version-action="promote"]',
    );
    await act(async () => {
      promote?.click();
    });
    expect(onPromoteVersion).toHaveBeenCalledWith('step-1', 'skv-cand');
    expect(promote?.textContent).toContain('晋升中…');
    expect(promote?.disabled).toBe(true);
    await act(async () => {
      resolvePromote?.();
      await Promise.resolve();
    });
    expect(promote?.textContent).toContain('晋升生效');

    const trial = container.querySelector<HTMLButtonElement>(
      '[data-version-id="skv-cand"][data-version-action="start-trial"]',
    );
    await click(trial);
    expect(onStartTrial).toHaveBeenCalledWith('step-1', 'skv-cand');
  });

  it('disables every version action in read-only replay and explains why', () => {
    const html = renderToStaticMarkup(
      <SkillEvolutionPanel
        nodeId="step-1"
        state={{
          activeVersion: makeVersion({ id: 'skv-active', status: 'active' }),
          versions: [makeVersion({ id: 'skv-cand', status: 'candidate' })],
        }}
        onStartTrial={() => undefined}
        onPromoteVersion={() => undefined}
        onRetireVersion={() => undefined}
        onRollbackVersion={() => undefined}
        readOnly
      />,
    );
    expect(html).toContain('data-version-readonly="true"');
    expect(html).toContain('只读态（历史回看不可修改）');
    expect(html).toContain('历史回看为只读，无法修改草稿');
    const buttons = html.match(/<button[^>]*data-version-action="(start-trial|promote|retire|rollback-to)"[^>]*>/gu) ?? [];
    expect(buttons.length).toBeGreaterThan(0);
    for (const tag of buttons) {
      expect(tag).toContain('disabled');
      expect(tag).toContain('disabled:opacity-40');
    }
  });

  it('shows the side-effect warning and disables 发起试跑 when trial safety is blocked', () => {
    const html = renderToStaticMarkup(
      <SkillEvolutionPanel
        nodeId="step-1"
        state={{
          activeVersion: makeVersion({ id: 'skv-active', status: 'active' }),
          versions: [makeVersion({ id: 'skv-cand', status: 'candidate' })],
        }}
        trialSafety={{ eligible: false }}
        onStartTrial={() => undefined}
      />,
    );
    expect(html).toContain('data-version-trial-blocked="true"');
    expect(html).toContain('步骤含浏览器/MCP/外网脚本，不支持自动试跑，请人工审核后晋升');
    expect(html).toContain('bg-warning-soft');
    expect(html).toContain('text-warning-ink');
    const trial =
      [...html.matchAll(/<button[^>]*>/gu)]
        .map((match) => match[0])
        .find(
          (tag) =>
            tag.includes('data-version-action="start-trial"') &&
            tag.includes('data-version-id="skv-cand"'),
        ) ?? '';
    expect(trial).toContain('disabled');
  });

  it('shows the single-line CAS conflict with a neutral 刷新状态 button and recovers on refresh', async () => {
    const onPromoteVersion = vi.fn(async () => {
      throw new Error('版本已被其他操作更新，请刷新后重试');
    });
    let resolveRefresh: (() => void) | undefined;
    const onRefreshVersions = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveRefresh = resolve;
        }),
    );
    const active = makeVersion({ id: 'skv-active', status: 'active' });
    const candidate = makeVersion({ id: 'skv-cand', status: 'candidate' });
    const container = await mount(
      <SkillEvolutionPanel
        nodeId="step-1"
        state={{ activeVersion: active, versions: [candidate, active] }}
        onPromoteVersion={onPromoteVersion}
        onRefreshVersions={onRefreshVersions}
      />,
    );
    const promote = container.querySelector<HTMLButtonElement>(
      '[data-version-id="skv-cand"][data-version-action="promote"]',
    );
    await click(promote);
    await act(async () => {
      await Promise.resolve();
    });
    const conflict = container.querySelector<HTMLElement>('[data-version-conflict="true"]');
    expect(conflict?.textContent).toContain('版本已被其他操作更新，请刷新后重试');
    expect(conflict?.className).toContain('bg-danger-soft');
    expect(conflict?.className).toContain('text-danger-ink');
    const refresh = container.querySelector<HTMLButtonElement>('[data-version-action="refresh"]');
    expect(refresh?.className).toContain('border-border');
    expect(refresh?.className).toContain('bg-surface-raised');
    expect(refresh?.className).not.toContain('bg-danger-solid');
    await click(refresh);
    expect(onRefreshVersions).toHaveBeenCalledWith('step-1');
    await act(async () => {
      resolveRefresh?.();
      await Promise.resolve();
    });
    expect(container.querySelector('[data-version-conflict="true"]')).toBeNull();
  });
});

describe('SkillEvolutionPanel — Issue #147 source isolation', () => {
  it('does not render the auto-applied panel when the active version is human', () => {
    const html = renderToStaticMarkup(
      <SkillEvolutionPanel
        nodeId="step-1"
        state={{
          ...appliedState,
          activeVersion: makeVersion({ id: 'skv-active', status: 'active', origin: 'manual_edit' }),
        }}
      />,
    );
    expect(html).not.toContain('data-evolution-panel="applied"');
    expect(html).toContain('data-evolution-applied-hidden="human_active"');
  });

  it('fails closed when the applied state has no origin', () => {
    const { origin: _origin, ...appliedNoOrigin } = appliedState.applied!;
    const html = renderToStaticMarkup(
      <SkillEvolutionPanel nodeId="step-1" state={{ applied: appliedNoOrigin }} />,
    );
    expect(html).not.toContain('data-evolution-panel="applied"');
    expect(html).toContain('data-evolution-applied-hidden="unknown_origin"');
    expect(html).toContain('当前版本来源未确认');
  });

  it('fails closed when the applied origin is a non-auto origin', () => {
    const html = renderToStaticMarkup(
      <SkillEvolutionPanel
        nodeId="step-1"
        state={{ applied: { ...appliedState.applied!, origin: 'step_fix' } }}
      />,
    );
    expect(html).not.toContain('data-evolution-panel="applied"');
    expect(html).toContain('data-evolution-applied-hidden="non_auto_applied"');
  });

  it('renders the auto-applied panel when both applied and active are auto', () => {
    const html = renderToStaticMarkup(
      <SkillEvolutionPanel
        nodeId="step-1"
        state={{
          ...appliedState,
          activeVersion: makeVersion({ id: 'skv-active', status: 'active', origin: 'auto_evolution' }),
        }}
      />,
    );
    expect(html).toContain('data-evolution-panel="applied"');
  });

  it('shows the 50-version limit hint when the list is capped', () => {
    const versions = Array.from({ length: 50 }, (_, index) =>
      makeVersion({ id: `skv-${index}`, status: index === 0 ? 'active' : 'retired' }),
    );
    const html = renderToStaticMarkup(
      <SkillEvolutionPanel nodeId="step-1" state={{ versions }} />,
    );
    expect(html).toContain('data-version-limit-hint="true"');
    expect(html).toContain('当前最多显示最近 50 条版本记录');
  });

  it('omits the 50-version limit hint below the cap', () => {
    const html = renderToStaticMarkup(
      <SkillEvolutionPanel nodeId="step-1" state={{ versions: [makeVersion()] }} />,
    );
    expect(html).not.toContain('data-version-limit-hint');
  });

  it('does not render the score table when the active baseline is human', () => {
    const active = makeVersion({ id: 'skv-active', status: 'active', origin: 'manual_edit' });
    const candidate = makeVersion({
      id: 'skv-cand',
      status: 'candidate',
      origin: 'auto_evolution',
      baseSkillVersion: '1.6',
    });
    const html = renderToStaticMarkup(
      <SkillEvolutionPanel
        nodeId="step-1"
        state={{ activeVersion: active, versions: [candidate, active] }}
      />,
    );
    expect(html).not.toContain('data-skill-version-score-table="true"');
  });

  it('does not render the score table when an explicit trial baseline is human', () => {
    const active = makeVersion({ id: 'skv-active', status: 'active', origin: 'auto_evolution' });
    const candidate = makeVersion({
      id: 'skv-cand',
      status: 'trial',
      origin: 'auto_evolution',
      baseSkillVersion: '1.6',
    });
    const humanBaseline = makeVersion({
      id: 'skv-hb',
      status: 'retired',
      origin: 'manual_edit',
      baseSkillVersion: '1.2',
    });
    const html = renderToStaticMarkup(
      <SkillEvolutionPanel
        nodeId="step-1"
        state={{
          activeVersion: active,
          versions: [candidate, active, humanBaseline],
          trial: {
            id: 't1',
            workspaceId: 'ws',
            graphId: 'g1',
            nodeId: 'step-1',
            candidateVersionId: 'skv-cand',
            baselineVersionId: 'skv-hb',
            mode: 'shadow',
            status: 'running',
            targetSamples: 5,
            completedSamples: 2,
            runIds: [],
            createdAt: '2026-12-25T04:00:00.000Z',
          },
        }}
      />,
    );
    expect(html).not.toContain('data-skill-version-score-table="true"');
  });

  it('hides trial/promote/retire for a non-auto history version, keeping only compare + restore', async () => {
    const active = makeVersion({ id: 'skv-active', status: 'active', origin: 'auto_evolution' });
    const human = makeVersion({ id: 'skv-human', status: 'retired', origin: 'manual_edit' });
    const container = await mount(
      <SkillEvolutionPanel
        nodeId="step-1"
        state={{ activeVersion: active, versions: [human, active] }}
        onStartTrial={() => undefined}
        onPromoteVersion={() => undefined}
        onRetireVersion={() => undefined}
        onRollbackVersion={() => undefined}
      />,
    );
    const pick = (action: string) =>
      container.querySelector(`[data-version-id="skv-human"][data-version-action="${action}"]`);
    expect(pick('start-trial')).toBeNull();
    expect(pick('promote')).toBeNull();
    expect(pick('retire')).toBeNull();
    expect(pick('toggle-diff')).not.toBeNull();
    expect(pick('rollback-to')).not.toBeNull();
    expect(pick('rollback-to')?.textContent).toContain('恢复到此版本');
  });

  it('does not render the compare-to-active toggle or self diff on the active version', async () => {
    const active = makeVersion({
      id: 'skv-active',
      status: 'active',
      origin: 'auto_evolution',
      variant: { skillMarkdown: '# active', scripts: {} },
    });
    const container = await mount(
      <SkillEvolutionPanel nodeId="step-1" state={{ activeVersion: active, versions: [active] }} />,
    );
    expect(
      container.querySelector('[data-version-id="skv-active"][data-version-action="toggle-diff"]'),
    ).toBeNull();
    expect(container.querySelector('[data-version-diff="true"]')).toBeNull();
    expect(container.textContent).toContain('当前生效版本');
  });

  it('keeps auto lifecycle actions for auto-origin versions', async () => {
    const active = makeVersion({ id: 'skv-active', status: 'active', origin: 'auto_evolution' });
    const cand = makeVersion({ id: 'skv-cand', status: 'candidate', origin: 'auto_evolution' });
    const retired = makeVersion({ id: 'skv-retired', status: 'retired', origin: 'auto_evolution' });
    const container = await mount(
      <SkillEvolutionPanel
        nodeId="step-1"
        state={{ activeVersion: active, versions: [cand, retired, active] }}
        onStartTrial={() => undefined}
        onPromoteVersion={() => undefined}
        onRetireVersion={() => undefined}
        onRollbackVersion={() => undefined}
      />,
    );
    const pick = (id: string, action: string) =>
      container.querySelector(`[data-version-id="${id}"][data-version-action="${action}"]`);
    expect(pick('skv-cand', 'start-trial')).not.toBeNull();
    expect(pick('skv-cand', 'promote')).not.toBeNull();
    expect(pick('skv-cand', 'retire')).not.toBeNull();
    expect(pick('skv-retired', 'retire')).not.toBeNull();
    expect(pick('skv-retired', 'rollback-to')).not.toBeNull();
    expect(pick('skv-retired', 'promote')).toBeNull();
  });

  it('does not enter a submit state on the background card while the rollback dialog is open', async () => {
    // The App opens the confirm dialog and returns immediately; even a never-resolving rollback
    // callback must leave the card button idle (the dialog owns the submit state).
    const onRollbackVersion = vi.fn(() => new Promise<void>(() => undefined));
    const active = makeVersion({ id: 'skv-active', status: 'active', origin: 'auto_evolution' });
    const human = makeVersion({ id: 'skv-human', status: 'retired', origin: 'manual_edit' });
    const container = await mount(
      <SkillEvolutionPanel
        nodeId="step-1"
        state={{ activeVersion: active, versions: [human, active] }}
        onRollbackVersion={onRollbackVersion}
      />,
    );
    const button = container.querySelector<HTMLButtonElement>(
      '[data-version-id="skv-human"][data-version-action="rollback-to"]',
    );
    await act(async () => {
      button?.click();
      await Promise.resolve();
    });
    expect(onRollbackVersion).toHaveBeenCalledWith('step-1', 'skv-human');
    expect(button?.textContent).toContain('恢复到此版本');
    expect(button?.textContent).not.toContain('恢复中');
    expect(button?.disabled).toBe(false);
  });

  it('resets the source filter to 全部 when the node changes', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const active = makeVersion({ id: 'skv-active', status: 'active', origin: 'auto_evolution' });
    const human = makeVersion({ id: 'skv-human', status: 'retired', origin: 'manual_edit' });
    await act(async () => {
      root.render(
        <SkillEvolutionPanel
          nodeId="node-a"
          state={{ activeVersion: active, versions: [human, active] }}
        />,
      );
    });
    await click(
      container.querySelector<HTMLButtonElement>('[data-version-origin-filter="auto"]') ?? undefined,
    );
    expect(
      container
        .querySelector('[data-version-origin-filter="auto"]')
        ?.getAttribute('aria-selected'),
    ).toBe('true');
    await act(async () => {
      root.render(
        <SkillEvolutionPanel
          nodeId="node-b"
          state={{ activeVersion: active, versions: [human, active] }}
        />,
      );
    });
    expect(
      container
        .querySelector('[data-version-origin-filter="all"]')
        ?.getAttribute('aria-selected'),
    ).toBe('true');
    act(() => root.unmount());
    container.remove();
  });
});
