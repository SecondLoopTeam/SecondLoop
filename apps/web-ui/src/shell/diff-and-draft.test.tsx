// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  ArtifactNode,
  BipartiteEdge,
  GraphDiff,
  GraphIR,
  GraphIssue,
  StepNode,
  TypeDiagnostic,
} from '@secondloop/core';
import {
  DiffPreviewPanel,
  PreviewPendingBanner,
  PreviewingNotice,
} from './DiffAndDraft.js';
import type { DiffPreviewPanelProps } from './DiffAndDraft.js';
import {
  DIFF_PREVIEW_FLOOR_LIFT_PX,
  DIFF_PREVIEW_LEFT_CLEARANCE_PX,
  DIFF_PREVIEW_MAX_WIDTH_PX,
  DIFF_PREVIEW_NARROW_MARGIN_PX,
  DIFF_PREVIEW_RIGHT_CLEARANCE_PX,
  LIVE_WATCH_FLOOR_LIFT_PX,
  LIVE_WATCH_RIGHT_CLEARANCE_PX,
} from './canvas-floor-layout.js';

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

function click(container: HTMLElement, text: string): void {
  const button = Array.from(container.querySelectorAll('button')).find(
    (candidate) => (candidate.textContent ?? '').trim() === text,
  );
  if (button === undefined) throw new Error(`button not found: ${text}`);
  act(() => {
    button.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
}

function artifact(id: string, label: string, media: ArtifactNode['dataType']['media'] = 'markdown'): ArtifactNode {
  return { id, nodeType: 'artifact', label, dataType: { media, cardinality: 'single' } };
}

function step(id: string, label: string): StepNode {
  return {
    id,
    nodeType: 'step',
    label,
    kind: 'skill',
    executionTier: 'fast',
    skillRef: { skillId: 'writer', skillVersion: '1' },
    inputs: [],
    outputs: [],
    config: {},
    budget: { maxTokens: 8192 },
  };
}

function edge(id: string, source: string, target: string, slot = 'in'): BipartiteEdge {
  return { id, source, target, direction: 'artifact_to_step', slot, kind: 'data' };
}

function graph(): GraphIR {
  return {
    graphId: 'g-1',
    version: 3,
    blackboardSchemaVersion: 1,
    nodes: [
      artifact('art-old', '待删产物', 'text'),
      artifact('art-1', '封面图'),
      step('step-1', '写作步骤'),
    ],
    edges: [
      edge('e-old', 'art-old', 'step-1'),
      edge('e-mod', 'art-1', 'step-1'),
    ],
  };
}

function diff(): GraphDiff {
  const added = artifact('art-new', '新产物', 'image');
  return {
    addedNodes: [added],
    removedNodeIds: ['art-old'],
    modifiedNodes: [
      {
        nodeId: 'art-1',
        before: artifact('art-1', '封面图'),
        after: artifact('art-1', '封面成图', 'text'),
      },
    ],
    addedEdges: [edge('e-new', 'art-new', 'step-1')],
    removedEdgeIds: ['e-old'],
    modifiedEdges: [
      {
        edgeId: 'e-mod',
        before: edge('e-mod', 'art-1', 'step-1', 'in'),
        after: edge('e-mod', 'art-1', 'step-1', 'in-2'),
      },
    ],
    variants: [],
    promotedSkillIds: [],
    blackboardChanged: false,
  };
}

const diagnostics: TypeDiagnostic[] = [
  {
    edgeId: 'e-mod',
    state: 'incompatible',
    layer: 'media',
    message: 'raw english media mismatch',
  },
  {
    edgeId: 'e-mod',
    state: 'warning',
    layer: 'fields',
    message: 'raw english fields warning',
  },
];

const graphIssues: GraphIssue[] = [
  { code: 'unbounded_cycle', message: 'raw english cycle issue' },
];

function props(overrides: Partial<DiffPreviewPanelProps> = {}): DiffPreviewPanelProps {
  return {
    label: 'design agent edit',
    diff: diff(),
    diagnostics,
    graph: graph(),
    graphIssues,
    conflicts: ['这段改动会影响相邻节点的格式'],
    summary: '把封面图改成纯文本并新增一个产物',
    busy: false,
    error: null,
    onApply: () => undefined,
    onDiscard: () => undefined,
    onOpenConversation: () => undefined,
    ...overrides,
  };
}

function textOf(markup: string): string {
  return markup.replace(/<[^>]+>/gu, ' ').replace(/\s+/gu, ' ');
}

describe('DiffPreviewPanel', () => {
  it('renders the fixed Chinese title, summary, counts and itemised detail', () => {
    const markup = renderToStaticMarkup(<DiffPreviewPanel {...props()} />);
    const text = textOf(markup);
    expect(text).toContain('AI 改动方案预览');
    expect(text).toContain('把封面图改成纯文本并新增一个产物');
    expect(text).toContain('新增 1 个节点');
    expect(text).toContain('修改 1 个节点');
    expect(text).toContain('移除 1 个节点');
    expect(text).toContain('新增 1 条连线');
    expect(text).toContain('修改 1 条连线');
    expect(text).toContain('移除 1 条连线');
    expect(text).toContain('新增产物「新产物」');
    expect(text).toContain('修改产物「封面成图」');
    expect(text).toContain('内容格式由「文案」改为「纯文本」');
    expect(text).toContain('移除产物「待删产物」');
    expect(text).toContain('新增连线：新产物 → 写作步骤');
    expect(text).toContain('修改连线：封面成图 → 写作步骤（调整连线接口）');
    expect(text).toContain('删除连线：待删产物 → 写作步骤');
    expect(markup).toContain('data-diff-item-tone="added"');
    expect(markup).toContain('data-diff-item-tone="modified"');
    expect(markup).toContain('data-diff-item-tone="removed"');
  });

  it('uses the shared canvas-floor variables for every responsive placement', () => {
    const markup = renderToStaticMarkup(<DiffPreviewPanel {...props()} />);
    expect(markup).toContain('pointer-events-auto absolute inset-x-0 bottom-0');
    expect(markup).toContain('max-w-[var(--sl-diff-preview-max-width)]');
    expect(markup).toContain('@min-[36rem]:inset-x-[var(--sl-diff-preview-narrow-margin)]');
    expect(markup).toContain('@min-[36rem]:bottom-[var(--sl-diff-preview-floor-lift)]');
    expect(markup).toContain('@min-[52rem]:left-[var(--sl-diff-preview-left-clearance)]');
    expect(markup).toContain('@min-[52rem]:right-[var(--sl-diff-preview-right-clearance)]');
    expect(markup).toContain('@min-[52rem]:bottom-0');
    // The numeric geometry lives in one module and is injected as CSS variables.
    expect(markup).toContain(`--sl-diff-preview-left-clearance:${DIFF_PREVIEW_LEFT_CLEARANCE_PX}px`);
    expect(markup).toContain(`--sl-diff-preview-right-clearance:${DIFF_PREVIEW_RIGHT_CLEARANCE_PX}px`);
    expect(markup).toContain(`--sl-diff-preview-floor-lift:${DIFF_PREVIEW_FLOOR_LIFT_PX}px`);
    expect(markup).toContain(`--sl-diff-preview-max-width:${DIFF_PREVIEW_MAX_WIDTH_PX}px`);
    expect(markup).toContain(`--sl-diff-preview-narrow-margin:${DIFF_PREVIEW_NARROW_MARGIN_PX}px`);
  });

  it('shows issues, conflicts and post-apply diagnostics in Chinese with distinct states', () => {
    const markup = renderToStaticMarkup(<DiffPreviewPanel {...props()} />);
    const text = textOf(markup);
    expect(text).toContain('校验问题');
    expect(text).toContain('流程中存在无法终止的循环');
    expect(text).toContain('冲突提示');
    expect(text).toContain('这段改动会影响相邻节点的格式');
    expect(text).toContain('应用后诊断');
    expect(text).toContain('「封面成图」与「写作步骤」内容格式不匹配');
    expect(text).toContain('「封面成图」缺少「写作步骤」需要的部分字段');
    expect(markup).toContain('data-diagnostic-state="incompatible"');
    expect(markup).toContain('data-diagnostic-state="warning"');
  });

  it('never leaks the old English label or engineering terms into user-facing copy', () => {
    const markup = renderToStaticMarkup(<DiffPreviewPanel {...props()} />);
    const text = textOf(markup);
    for (const forbidden of [
      'design agent edit',
      'runtime agent edit',
      'GraphDiff',
      'dryRun',
      'markdown',
      'json',
    ]) {
      expect(text).not.toContain(forbidden);
    }
  });

  it('offers the three footer actions and calls their callbacks', async () => {
    const onApply = vi.fn();
    const onDiscard = vi.fn();
    const onOpenConversation = vi.fn();
    const container = await mount(
      <DiffPreviewPanel {...props({ onApply, onDiscard, onOpenConversation })} />,
    );
    const text = textOf(container.innerHTML);
    expect(text).toContain('回到对话继续调');
    expect(text).toContain('放弃');
    expect(text).toContain('应用到画布');
    click(container, '回到对话继续调');
    click(container, '放弃');
    click(container, '应用到画布');
    expect(onOpenConversation).toHaveBeenCalledTimes(1);
    expect(onDiscard).toHaveBeenCalledTimes(1);
    expect(onApply).toHaveBeenCalledTimes(1);
  });

  it('hides the conversation shortcut when no handler is provided', () => {
    const markup = renderToStaticMarkup(
      <DiffPreviewPanel {...props({ onOpenConversation: undefined })} />,
    );
    expect(textOf(markup)).not.toContain('回到对话继续调');
  });

  it('disables apply while busy or when there is nothing to apply', async () => {
    const emptyDiff: GraphDiff = {
      addedNodes: [],
      removedNodeIds: [],
      modifiedNodes: [],
      addedEdges: [],
      removedEdgeIds: [],
      modifiedEdges: [],
      variants: [],
      promotedSkillIds: [],
      blackboardChanged: false,
    };
    const busy = await mount(<DiffPreviewPanel {...props({ busy: true })} />);
    const busyButton = Array.from(busy.querySelectorAll('button')).find(
      (candidate) => (candidate.textContent ?? '').trim() === '应用中…',
    ) as HTMLButtonElement | undefined;
    expect(busyButton?.disabled).toBe(true);

    const empty = await mount(<DiffPreviewPanel {...props({ diff: emptyDiff })} />);
    const emptyButton = Array.from(empty.querySelectorAll('button')).find(
      (candidate) => (candidate.textContent ?? '').trim() === '应用到画布',
    ) as HTMLButtonElement | undefined;
    expect(emptyButton?.disabled).toBe(true);
    expect(textOf(empty.innerHTML)).toContain('没有改动');
  });
  it('treats a pure shared-settings change as a real change, not "没有改动"', async () => {
    // Issue #33 FIX-D: a setBlackboard batch changes neither nodes nor edges, but it IS a
    // draft change. Counting `diff.blackboardChanged` keeps the Apply button enabled and the
    // summary honest instead of leaving the change unapplied (and lost on refresh).
    const blackboardOnly: GraphDiff = {
      addedNodes: [],
      removedNodeIds: [],
      modifiedNodes: [],
      addedEdges: [],
      removedEdgeIds: [],
      modifiedEdges: [],
      variants: [],
      promotedSkillIds: [],
      blackboardChanged: true,
    };
    const onApply = vi.fn();
    const container = await mount(
      <DiffPreviewPanel {...props({ diff: blackboardOnly, graph: undefined, onApply })} />,
    );
    const text = textOf(container.innerHTML);
    expect(text).toContain('更新共享设定（参数/素材）');
    expect(text).not.toContain('没有改动');
    expect(text).not.toContain('这次没有改动内容');
    expect(container.querySelector('[data-diff-count="blackboard"]')).not.toBeNull();
    // The header count reflects the one blackboard item.
    expect(text).toContain('1 项改动');
    const applyButton = Array.from(container.querySelectorAll('button')).find(
      (candidate) => (candidate.textContent ?? '').trim() === '应用到画布',
    ) as HTMLButtonElement | undefined;
    expect(applyButton?.disabled).toBe(false);
    if (applyButton === undefined) throw new Error('apply button missing');
    act(() => {
      applyButton.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(onApply).toHaveBeenCalledTimes(1);
  });

  it('still reads "没有改动" when nothing changed and the blackboard is untouched', () => {
    const emptyDiff: GraphDiff = {
      addedNodes: [],
      removedNodeIds: [],
      modifiedNodes: [],
      addedEdges: [],
      removedEdgeIds: [],
      modifiedEdges: [],
      variants: [],
      promotedSkillIds: [],
      blackboardChanged: false,
    };
    const markup = renderToStaticMarkup(
      <DiffPreviewPanel {...props({ diff: emptyDiff, graph: undefined })} />,
    );
    expect(textOf(markup)).toContain('没有改动');
    expect(markup).not.toContain('更新共享设定（参数/素材）');
  });
});

describe('PreviewingNotice', () => {
  it('announces the simulated check with a spinner and live status role', () => {
    const markup = renderToStaticMarkup(<PreviewingNotice />);
    expect(markup).toContain('role="status"');
    expect(markup).toContain('aria-live="polite"');
    expect(markup).toContain('animate-spin');
    expect(markup).toContain('motion-reduce:animate-none');
    expect(textOf(markup)).toContain('正在模拟检查改动…');
  });
});

describe('PreviewPendingBanner', () => {
  it('renders the unapplied status without the active-run clause or button when no handler is given', () => {
    const markup = renderToStaticMarkup(<PreviewPendingBanner />);
    const text = textOf(markup);
    expect(text).toContain('AI 改动预检完成 · 尚未应用');
    expect(text).not.toContain('不影响正在进行的运行');
    expect(text).not.toContain('切回进行中的运行');
  });

  it('offers the return shortcut with the active run label and invokes it', async () => {
    const onReturnToActiveRun = vi.fn();
    const container = await mount(
      <PreviewPendingBanner
        activeRunLabel="第 3 次运行"
        onReturnToActiveRun={onReturnToActiveRun}
      />,
    );
    expect(textOf(container.innerHTML)).toContain(
      'AI 改动预检完成 · 尚未应用（不影响正在进行的运行）',
    );
    const button = Array.from(container.querySelectorAll('button')).find((candidate) =>
      (candidate.textContent ?? '').includes('切回进行中的运行'),
    );
    expect(button?.textContent).toContain('第 3 次运行');
    if (button === undefined) throw new Error('return button missing');
    act(() => {
      button.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(onReturnToActiveRun).toHaveBeenCalledTimes(1);
  });
});

describe('DiffPreviewPanel Live Watch avoidance and wrapping (Issue #136)', () => {
  it('uses right clearance on wide canvases and measured height on narrow ones', () => {
    const markup = renderToStaticMarkup(<DiffPreviewPanel {...props()} liveWatchOpen />);
    expect(markup).toContain('data-diff-live-watch-open="true"');
    expect(markup).toContain(
      'absolute inset-x-[var(--sl-diff-preview-narrow-margin)] bottom-[var(--sl-diff-preview-floor-lift)]',
    );
    // Wide canvases move the sheet to the bottom between the clusters and Live Watch.
    expect(markup).toContain('@min-[68rem]:left-[var(--sl-diff-preview-left-clearance)]');
    expect(markup).toContain('@min-[68rem]:right-[var(--sl-diff-preview-live-watch-right-clearance)]');
    expect(markup).toContain('@min-[68rem]:bottom-0');
    expect(markup).toContain('@min-[68rem]:max-h-[calc(100%-12px)]');
    expect(markup).toContain('max-h-[calc(100%-var(--sl-diff-preview-floor-lift)-12px)]');
    expect(markup).toContain(
      `--sl-diff-preview-floor-lift:${Math.max(DIFF_PREVIEW_FLOOR_LIFT_PX, LIVE_WATCH_FLOOR_LIFT_PX)}px`,
    );
    expect(markup).toContain(
      `--sl-diff-preview-right-clearance:${Math.max(DIFF_PREVIEW_RIGHT_CLEARANCE_PX, LIVE_WATCH_RIGHT_CLEARANCE_PX)}px`,
    );
    expect(markup).toContain(`--sl-diff-preview-live-watch-right-clearance:${LIVE_WATCH_RIGHT_CLEARANCE_PX}px`);

    // A measured 620px collapsed overlay (log panel open) lifts by 656px, not hard-coded 456.
    const measured = renderToStaticMarkup(
      <DiffPreviewPanel {...props()} liveWatchOpen liveWatchHeight={620} />,
    );
    expect(measured).toContain('data-diff-live-watch-height="620"');
    expect(measured).toContain('--sl-diff-preview-floor-lift:656px');
    expect(measured).not.toContain('--sl-diff-preview-floor-lift:456px');
  });

  it('caps the sheet height by available canvas height and scrolls the body internally', () => {
    const markup = renderToStaticMarkup(<DiffPreviewPanel {...props()} />);
    expect(markup).toContain('flex min-w-0 max-w-[var(--sl-diff-preview-max-width)] flex-col overflow-hidden');
    expect(markup).toContain('max-h-[calc(100%-12px)]');
    expect(markup).toContain('@min-[36rem]:max-h-[calc(100%-var(--sl-diff-preview-floor-lift)-12px)]');
    expect(markup).toContain('@min-[52rem]:max-h-[calc(100%-12px)]');
    expect(markup).toContain('min-h-0 max-h-[300px] flex-1 space-y-space-sm overflow-y-auto');
  });

  it('places side-by-side with the real right clearance when a right drawer hides Live Watch', () => {
    const markup = renderToStaticMarkup(
      <DiffPreviewPanel
        {...props()}
        liveWatchOpen
        canvasWidth={860}
        canvasHeight={752}
        liveWatchHeight={420}
        liveWatchRightClearance={76}
      />,
    );
    expect(markup).toContain('data-diff-live-watch-placement="between"');
    expect(markup).toContain('data-diff-live-watch-right-clearance="76"');
    expect(markup).toContain('--sl-diff-preview-live-watch-right-clearance:76px');
    expect(markup).toContain('--sl-diff-preview-right-clearance:76px');
    expect(markup).toContain(
      'absolute bottom-0 left-[var(--sl-diff-preview-left-clearance)] right-[var(--sl-diff-preview-live-watch-right-clearance)]',
    );
    expect(markup).not.toContain('bottom-[var(--sl-diff-preview-floor-lift)]');
    expect(markup).toContain('max-h-[calc(100%-12px)]');
  });

  it('clamps the lifted sheet so an 800px viewport with a tall log keeps a visible body', () => {
    const markup = renderToStaticMarkup(
      <DiffPreviewPanel
        {...props()}
        liveWatchOpen
        canvasWidth={1020}
        canvasHeight={752}
        liveWatchHeight={620}
        liveWatchRightClearance={496}
      />,
    );
    expect(markup).toContain('data-diff-live-watch-placement="lifted"');
    expect(markup).toContain('max-h-[calc(100%-var(--sl-diff-preview-floor-lift)-12px)]');
    // 752 - min sheet height 195 - 12px top margin = 545px, not the unclamped 656px lift.
    expect(markup).toContain('--sl-diff-preview-floor-lift:545px');
  });

  it('wraps long summary and notice copy instead of overflowing', () => {
    const longSummary = '把封面图改成纯文本并新增一个产物'.repeat(12);
    const markup = renderToStaticMarkup(
      <DiffPreviewPanel {...props({ summary: longSummary })} />,
    );
    expect(markup).toContain('break-words rounded-lg bg-surface-sunken');
    const notice = renderToStaticMarkup(
      <PreviewingNotice className="pointer-events-none absolute left-1/2 top-16 z-30 -translate-x-1/2" />,
    );
    expect(notice).toContain('break-words font-body-sm');
    const pending = renderToStaticMarkup(
      <PreviewPendingBanner activeRunLabel={'第 2 次 · 10:28 · 运行中'} />,
    );
    expect(pending).toContain('break-words font-body-sm');
  });
});
