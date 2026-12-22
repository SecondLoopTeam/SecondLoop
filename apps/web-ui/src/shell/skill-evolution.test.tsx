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
    expect(html).toContain('一键恢复上一版');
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
    await click(buttonByText(container, '采纳'));
    expect(onAccept).toHaveBeenCalledWith('prop-1');
    await click(buttonByText(container, '忽略'));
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
    await click(buttonByText(appliedContainer, '一键恢复上一版'));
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
    onConverse: noop,
    onOpenReview: noop,
    onOpenLogin: noop,
    onCreateProfile: noop,
    onRerun: noop,
    onSteer: noop,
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
    await click(buttonByText(container, '采纳'));
    expect(onAcceptEvolution).toHaveBeenCalledWith('prop-1');
  });
});
