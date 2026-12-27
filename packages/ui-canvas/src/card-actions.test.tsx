// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { ReactFlowProvider } from '@xyflow/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ArtifactCard } from './ArtifactCard.js';
import { StepCard } from './StepCard.js';
import { CanvasRuntimeContext } from './canvas-context.js';
import type { CanvasRuntimeValue } from './canvas-context.js';
import type { GraphIR } from '@secondloop/core';
import type { ArtifactFlowData, StepFlowData } from './graph-to-flow.js';
import type { LodTier } from './lod.js';

/**
 * Rendered with `renderToStaticMarkup` rather than asserted against the source: the rule
 * these guard — "the detail tier must not draw a second set of action buttons" — is about
 * what the card emits, and a source grep cannot tell a duplicated button from a conditional
 * one. There is no DOM here, so nothing is interactive; the markup is enough.
 */

const noop = (): void => undefined;

function runtime(lod: LodTier, over: Partial<CanvasRuntimeValue> = {}): CanvasRuntimeValue {
  return {
    onRerun: noop,
    onAbort: noop,
    onSteer: noop,
    onDecision: noop,
    onOpenTrace: noop,
    onOpenAgent: noop,
    onOpenReview: noop,
    onSelectNode: noop,
    onEditArtifactType: noop,
    onEditSourceInput: noop,
    onUploadSourceAsset: async () => undefined,
    onLoadPreview: noop,
    runId: 'run-1',
    lod,
    runtimes: {},
    streams: {},
    previews: {},
    previewErrors: {},
    selectedNodeId: null,
    highlight: {
      addedNodes: [],
      modifiedNodeIds: [],
      removedNodes: [],
      addedEdges: [],
      modifiedEdgeIds: [],
      removedEdges: [],
    },
    diagnostics: [],
    ...over,
  } as CanvasRuntimeValue;
}

function stepData(over: Partial<StepFlowData> = {}): StepFlowData {
  return {
    nodeType: 'step',
    label: '多模态视觉提示词精修与校验',
    typeState: 'valid',
    kind: 'skill',
    executionTier: 'fast',
    budget: { maxTokens: 1 },
    inputPorts: [],
    outputPorts: [],
    branchOutputs: [],
    ghost: false,
    ...over,
  };
}

function artifactData(over: Partial<ArtifactFlowData> = {}): ArtifactFlowData {
  return {
    nodeType: 'artifact',
    label: '冷萃咖啡夏季社交媒体推广策略与分镜大纲',
    typeState: 'valid',
    media: 'markdown',
    cardinality: 'single',
    deliverable: false,
    requiresApproval: false,
    entry: false,
    ghost: false,
    ...over,
  };
}

function graphWithProducer(): GraphIR {
  return {
    graphId: 'g',
    version: 1,
    blackboardSchemaVersion: 1,
    nodes: [
      {
        id: 'p1',
        nodeType: 'step',
        label: '生图步骤',
        kind: 'skill',
        executionTier: 'fast',
        skillRef: { skillId: 'image', skillVersion: '1.0.0' },
        inputs: [],
        outputs: [],
        config: {},
        budget: { maxTokens: 1 },
      },
      {
        id: 'n1',
        nodeType: 'artifact',
        label: '配图',
        dataType: { media: 'image', cardinality: 'single' },
      },
    ],
    edges: [
      {
        id: 'e1',
        source: 'p1',
        target: 'n1',
        slot: 'card',
        kind: 'data',
        direction: 'step_to_artifact',
      },
    ],
  } as GraphIR;
}

function render(node: React.ReactElement, rt: CanvasRuntimeValue): string {
  return renderToStaticMarkup(
    React.createElement(
      ReactFlowProvider,
      null,
      React.createElement(CanvasRuntimeContext.Provider, { value: rt }, node),
    ),
  );
}

const mountedRoots: Array<ReturnType<typeof createRoot>> = [];
afterEach(async () => {
  for (const root of mountedRoots.splice(0)) {
    await act(async () => {
      root.unmount();
    });
  }
  document.body.innerHTML = '';
});

async function mount(node: React.ReactElement, rt: CanvasRuntimeValue): Promise<HTMLDivElement> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  mountedRoots.push(root);
  await act(async () => {
    root.render(
      React.createElement(
        ReactFlowProvider,
        null,
        React.createElement(CanvasRuntimeContext.Provider, { value: rt }, node),
      ),
    );
  });
  return container;
}

function buttonByText(container: HTMLElement, text: string): HTMLButtonElement | undefined {
  return Array.from(container.querySelectorAll('button')).find(
    (button) => (button.textContent ?? '').trim() === text,
  );
}

function moreItem(key: string): HTMLButtonElement | null {
  return document.body.querySelector<HTMLButtonElement>(
    `[data-card-more-menu="true"] [data-more-item="${key}"]`,
  );
}

async function openMore(container: HTMLElement): Promise<void> {
  if (document.body.querySelector('[data-card-more-menu="true"]') !== null) {
    await act(async () => {
      document.body.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    });
  }
  const trigger = container.querySelector<HTMLButtonElement>('[data-card-more-trigger]');
  if (trigger === null) throw new Error('missing more trigger');
  await act(async () => {
    trigger.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
}

/** How many times a button's visible label appears in the markup. */
function labels(html: string, text: string): number {
  return html.split(`>${text}<`).length - 1;
}

const props = (data: unknown): never => ({ id: 'n1', data, selected: false }) as never;

describe('detail tier action buttons', () => {
  it('exposes only the ≤3 high-frequency step actions and never duplicates them', () => {
    const detail = render(React.createElement(StepCard, props(stepData())), runtime('detail'));
    const standard = render(React.createElement(StepCard, props(stepData())), runtime('standard'));

    expect(labels(detail, '查看详情')).toBe(1);
    expect(labels(detail, 'AI 修改')).toBe(1);
    expect(detail).toContain('data-card-more-trigger="n1"');
    // Rerun actions live in 更多 rather than as extra exposed buttons.
    expect(labels(detail, '仅重试此步')).toBe(0);
    expect(labels(detail, '重跑下游')).toBe(0);
    expect(labels(detail, '查看详情')).toBe(labels(standard, '查看详情'));
    expect(labels(detail, 'AI 修改')).toBe(labels(standard, 'AI 修改'));
  });

  it('exposes only the ≤3 high-frequency artifact actions and keeps 更多 as the single entry', () => {
    const detail = render(React.createElement(ArtifactCard, props(artifactData())), runtime('detail'));

    expect(labels(detail, '全屏审校')).toBe(1);
    expect(labels(detail, '复制文案')).toBe(1);
    expect(detail).toContain('data-card-more-trigger="n1"');
    // Download and type switching live inside 更多.
    expect(labels(detail, '下载')).toBe(0);
    expect(labels(detail, '切换类型')).toBe(0);
    expect(detail).not.toContain('aria-label="全屏审校"');
  });

  it('keeps the waiting card to one 审校 and one 全屏审校', () => {
    const waiting = render(
      React.createElement(
        ArtifactCard,
        props(artifactData({ requiresApproval: true, label: '主视觉封面候选图' })),
      ),
      runtime('detail', {
        runtimes: {
          n1: { state: 'waiting_approval', attempt: 0, awaitingApproval: true, branchCandidates: [] },
        },
      }),
    );

    expect(labels(waiting, '审校')).toBe(1);
    expect(labels(waiting, '全屏审校')).toBe(1);
    expect(labels(waiting, '采纳放行')).toBe(1);
    expect(labels(waiting, '驳回')).toBe(1);
  });

  it('hides 采纳放行/驳回 for a mere waiting_approval state without a real awaitingApproval', () => {
    const waitingStateOnly = render(
      React.createElement(
        ArtifactCard,
        props(artifactData({ requiresApproval: true, label: '主视觉封面候选图' })),
      ),
      runtime('detail', {
        runtimes: {
          n1: { state: 'waiting_approval', attempt: 0, awaitingApproval: false, branchCandidates: [] },
        },
      }),
    );
    // Inherited waiting visuals stay, but the adopt/reject action area collapses.
    expect(labels(waitingStateOnly, '采纳放行')).toBe(0);
    expect(labels(waitingStateOnly, '驳回')).toBe(0);
    expect(labels(waitingStateOnly, '审校')).toBe(0);
    // The independent review entry remains reachable from the floating bar.
    expect(labels(waitingStateOnly, '全屏审校')).toBe(1);
  });
});

describe('branch handles across zoom tiers', () => {
  const forked = stepData({
    branchOutputs: [
      { handleId: 'branch:e1', label: '审核通过', tone: 'success' },
      { handleId: 'branch:e2', label: '退回重写', tone: 'danger' },
    ],
  });

  it('keeps every branch handle mounted at overview zoom, with its label hidden', () => {
    const overview = render(React.createElement(StepCard, props(forked)), runtime('overview'));

    // React Flow resolves an edge's `sourceHandle` against the mounted handles, so an
    // unmounted pill would silently drop its edge (and warn `008`).
    expect(overview).toContain('data-handleid="branch:e1"');
    expect(overview).toContain('data-handleid="branch:e2"');
    expect(labels(overview, '审核通过')).toBe(0);
  });

  it('shows the branch labels again at the working zoom', () => {
    const standard = render(React.createElement(StepCard, props(forked)), runtime('standard'));

    expect(standard).toContain('data-handleid="branch:e1"');
    expect(labels(standard, '审核通过')).toBe(1);
    expect(labels(standard, '退回重写')).toBe(1);
  });
});

describe('direction A interaction regressions', () => {
  const failedRuntime = (
    lod: LodTier,
    error = 'fetch failed',
    extra: Partial<CanvasRuntimeValue> = {},
  ): CanvasRuntimeValue =>
    runtime(lod, {
      runtimes: {
        n1: { state: 'failed', attempt: 0, error, awaitingApproval: false, branchCandidates: [] },
      },
      ...extra,
    });

  it('hides the failed step recovery buttons at overview zoom', () => {
    const overview = render(React.createElement(StepCard, props(stepData())), failedRuntime('overview'));
    const standard = render(React.createElement(StepCard, props(stepData())), failedRuntime('standard'));

    expect(labels(overview, '仅重试此步')).toBe(0);
    expect(labels(overview, '重跑下游')).toBe(0);
    expect(labels(standard, '仅重试此步')).toBeGreaterThanOrEqual(1);
    expect(labels(standard, '重跑下游')).toBeGreaterThanOrEqual(1);
  });

  it('does not repeat the cache-hit lightning as a literal glyph, and tags the switch with the node id', () => {
    const cacheStream = {
      attempt: 0,
      text: '',
      tools: [],
      waiting: false,
      lastSeq: 0,
      fromCache: true,
      edited: false,
    };
    const cached = render(
      React.createElement(ArtifactCard, props(artifactData())),
      runtime('detail', { streams: { n1: cacheStream } }),
    );

    // The cache cue is the short 缓存 chip with the bolt icon; no literal ⚡ and no long copy.
    expect(cached).toContain('data-cache-badge="true"');
    expect(cached).toContain('title="已复用上次缓存结果，未重新计费"');
    expect(cached).toContain('>缓存<');
    expect(cached).not.toContain('已复用缓存结果（未重跑）');
    expect(cached).not.toContain('\u26a1');
    // Both the footer button and the floating bar trigger carry this card's id, so a press on
    // another card's trigger can be told apart and closes this switcher.
    expect(cached).toContain('data-type-switcher-trigger="n1"');
    expect(cached).not.toContain('data-type-switcher-trigger="true"');
  });
});


describe('failure recovery actions', () => {
  const failedRuntime = (
    state: { state: 'failed'; error: string },
    extra: Partial<CanvasRuntimeValue> = {},
  ): CanvasRuntimeValue =>
    runtime('detail', {
      runtimes: {
        n1: { ...state, attempt: 0, awaitingApproval: false, branchCandidates: [] },
      },
      ...extra,
    });

  it('offers both explicit rerun scopes on a failed artifact card', () => {
    const html = render(
      React.createElement(ArtifactCard, props(artifactData())),
      failedRuntime({ state: 'failed', error: 'fetch failed' }),
    );
    expect(labels(html, '仅重试此步')).toBe(1);
    expect(labels(html, '重跑下游')).toBe(1);
    // 更多 owns the settings shortcut, so the failure body does not duplicate it.
    expect(html).not.toContain('去检查模型设置');
    expect(html).toContain('连不上模型服务');
  });

  it('offers both explicit rerun scopes on a failed step card', () => {
    const html = render(
      React.createElement(StepCard, props(stepData())),
      failedRuntime({ state: 'failed', error: 'cannot read output manifest' }),
    );
    // 仅重试此步 is exposed in the toolbar and repeated in the failure block; 重跑下游
    // stays in the failure block while the toolbar menu keeps it reachable.
    expect(labels(html, '仅重试此步')).toBe(2);
    expect(labels(html, '重跑下游')).toBe(1);
    // A business failure (missing manifest) must not send the operator to credentials.
    expect(html).not.toContain('去检查模型设置');
    expect(html).toContain('没有产出约定的产物文件');
  });

  it('shows the settings shortcut only for model/credential-looking errors', () => {
    const model = render(
      React.createElement(StepCard, props(stepData())),
      failedRuntime({ state: 'failed', error: 'llm upstream responded 401' }),
    );
    const business = render(
      React.createElement(ArtifactCard, props(artifactData())),
      failedRuntime({ state: 'failed', error: 'node s1 timed out' }),
    );
    expect(model).toContain('去检查模型设置');
    expect(business).not.toContain('去检查模型设置');
  });

  it('shortens an upstream failure to 上游未成功 · 查看原因 and selects the producer', async () => {
    const onSelectNode = vi.fn();
    const rt = runtime('detail', {
      onSelectNode,
      graph: graphWithProducer(),
      runtimes: {
        n1: {
          state: 'failed',
          attempt: 0,
          awaitingApproval: false,
          branchCandidates: [],
        },
        p1: {
          state: 'failed',
          attempt: 0,
          error: 'fetch failed',
          awaitingApproval: false,
          branchCandidates: [],
        },
      },
    });
    const html = render(React.createElement(ArtifactCard, props(artifactData())), rt);
    expect(html).toContain('data-artifact-upstream-failure="true"');
    expect(html).toContain('上游未成功 · 查看原因');
    expect(html).not.toContain('上游「生图步骤」执行失败');
    expect(html).not.toContain('连不上模型服务');
    // The settings shortcut lives only in 更多 (asserted interactively below), never in the body.
    expect(html).not.toContain('去检查模型设置');

    const container = await mount(React.createElement(ArtifactCard, props(artifactData())), rt);
    const link = container.querySelector<HTMLButtonElement>('[data-artifact-upstream-failure="true"]');
    expect(link).not.toBeNull();
    await act(async () => {
      link?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(onSelectNode).toHaveBeenCalledWith('p1');
  });

  it('still offers the settings shortcut inside 更多 when only the artifact itself has the error', async () => {
    const onOpenSettings = vi.fn();
    const container = await mount(
      React.createElement(ArtifactCard, props(artifactData())),
      failedRuntime({ state: 'failed', error: 'fetch failed' }, { onOpenSettings }),
    );
    expect(container.textContent).toContain('连不上模型服务');
    expect(container.textContent).not.toContain('去检查模型设置');
    expect(container.querySelector('[data-artifact-upstream-failure]')).toBeNull();
    await openMore(container);
    const settings = moreItem('open-settings');
    expect(settings).not.toBeNull();
    await act(async () => {
      settings?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(onOpenSettings).toHaveBeenCalledTimes(1);
  });

  it('does not offer the settings menu item when a non-bad artifact carries a model-config error', async () => {
    const onOpenSettings = vi.fn();
    const container = await mount(
      React.createElement(ArtifactCard, props(artifactData())),
      runtime('detail', {
        onOpenSettings,
        runtimes: {
          n1: {
            state: 'aborted',
            attempt: 0,
            error: 'fetch failed',
            awaitingApproval: false,
            branchCandidates: [],
          },
        },
      }),
    );
    await openMore(container);
    expect(moreItem('open-settings')).toBeNull();
  });
});

describe('artifact busy state', () => {
  it('shows a visible busy indicator while running or queued', () => {
    const running = render(
      React.createElement(ArtifactCard, props(artifactData())),
      runtime('detail', {
        runtimes: {
          n1: { state: 'running', attempt: 0, awaitingApproval: false, branchCandidates: [] },
        },
      }),
    );
    expect(running).toContain('data-busy="true"');
    expect(running).toContain('运行中…');
    expect(running).toContain('animate-spin');

    const queued = render(
      React.createElement(ArtifactCard, props(artifactData())),
      runtime('detail', {
        runtimes: {
          n1: { state: 'queued', attempt: 0, awaitingApproval: false, branchCandidates: [] },
        },
      }),
    );
    expect(queued).toContain('data-busy="true"');
  });

  it('stays idle when there is no run at all', () => {
    const idle = render(React.createElement(ArtifactCard, props(artifactData())), runtime('detail'));
    expect(idle).not.toContain('data-busy="true"');
    expect(idle).not.toContain('运行中…');
  });
});

describe('pruned cards and diff badges', () => {
  it('marks skipped and rejected cards with the pruned class', () => {
    const skippedArtifact = render(
      React.createElement(ArtifactCard, props(artifactData())),
      runtime('detail', {
        runtimes: {
          n1: {
            state: 'skipped',
            attempt: 0,
            skipReason: 'stale',
            awaitingApproval: false,
            branchCandidates: [],
          },
        },
      }),
    );
    expect(skippedArtifact).toContain('slc-node--pruned');
    expect(skippedArtifact).toContain('已跳过');

    const rejectedStep = render(
      React.createElement(StepCard, props(stepData())),
      runtime('detail', {
        runtimes: {
          n1: {
            state: 'skipped',
            attempt: 0,
            branchOutcome: 'rejected',
            skipReason: 'branch_not_selected',
            awaitingApproval: false,
            branchCandidates: [],
          },
        },
      }),
    );
    expect(rejectedStep).toContain('slc-node--pruned');
  });

  it('shows added, modified and removed diff badges', () => {
    const added = render(
      React.createElement(ArtifactCard, props(artifactData())),
      runtime('detail', {
        highlight: {
          addedNodes: [{ id: 'n1' } as never],
          modifiedNodeIds: [],
          removedNodes: [],
          addedEdges: [],
          modifiedEdgeIds: [],
          removedEdges: [],
        },
      }),
    );
    expect(added).toContain('新增');

    const modified = render(
      React.createElement(StepCard, props(stepData())),
      runtime('detail', {
        highlight: {
          addedNodes: [],
          modifiedNodeIds: ['n1'],
          removedNodes: [],
          addedEdges: [],
          modifiedEdgeIds: [],
          removedEdges: [],
        },
      }),
    );
    expect(modified).toContain('已修改');

    const removed = render(
      React.createElement(ArtifactCard, props(artifactData({ ghost: true }))),
      runtime('detail'),
    );
    expect(removed).toContain('将移除');
    expect(removed).toContain('slc-node--ghost');
  });
});

describe('floating action bar layout', () => {
  it('lays the artifact floating bar out as a width-controlled, single-line capsule', () => {
    const html = render(React.createElement(ArtifactCard, props(artifactData())), runtime('detail'));

    expect(html).toContain('data-card-toolbar="true"');
    expect(html).toContain('bottom-full left-1/2 z-20');
    expect(html).toContain('max-w-[276px]');
    expect(html).toContain('-translate-x-1/2');
    // The button row must not wrap into stacked labels or stretch past its cap.
    expect(html).toContain('floating-shadow flex max-w-full flex-nowrap items-center');
    expect(html).toContain('overflow-hidden');
    expect(html).toContain('whitespace-nowrap');
    expect(html).toContain('shrink-0');
  });

  it('lays the step floating bar out as a width-controlled, single-line capsule', () => {
    const html = render(React.createElement(StepCard, props(stepData())), runtime('detail'));

    expect(html).toContain('data-card-toolbar="true"');
    expect(html).toContain('bottom-full left-1/2 z-20');
    expect(html).toContain('max-w-[232px]');
    expect(html).toContain('-translate-x-1/2');
    expect(html).toContain('floating-shadow flex max-w-full flex-nowrap items-center');
    expect(html).toContain('overflow-hidden');
    expect(html).toContain('whitespace-nowrap');
    expect(html).toContain('shrink-0');
  });
});

/**
 * Issue #67 AC-1/AC-2/AC-4 (card surface): the card body is now the shared `ArtifactPreview`
 * at `card` density, so markdown is typeset, JSON shows its shared counts, and a clamped text
 * body keeps its full source in a native `title`. The download button keys off
 * `view.downloadUrl`, which now carries a save-as URL for json/markdown/text so it is no
 * longer permanently disabled for those kinds.
 */
describe('card body delegation and download URL (Issue #67)', () => {
  function nodeRuntime(over: {
    media: 'json' | 'markdown' | 'text';
    downloadUrl?: string;
    preview?: { text?: string; json?: unknown };
  }): CanvasRuntimeValue {
    return runtime('detail', {
      runtimes: {
        n1: {
          state: 'succeeded',
          attempt: 1,
          artifact: {
            artifactId: 'art-1',
            runId: 'run-1',
            nodeId: 'n1',
            attempt: 1,
            inputHash: 'hash',
            type: over.media,
            summary: '产物',
            storageUri: 'storage://art-1',
            sizeBytes: 128,
          } as never,
          ...(over.downloadUrl === undefined ? {} : { downloadUrl: over.downloadUrl }),
          awaitingApproval: false,
          branchCandidates: [],
        },
      },
      previews: {
        n1: {
          artifactId: 'art-1',
          media: over.media,
          url: 'https://files.example/art-1',
          sizeBytes: 128,
          ...(over.preview?.text === undefined ? {} : { text: over.preview.text }),
          ...(over.preview?.json === undefined ? {} : { json: over.preview.json }),
        } as never,
      },
    });
  }

  /** The opening tag of the button whose only visible label is `text` (not its class). */
  function buttonOpenTag(html: string, text: string): string {
    const label = html.indexOf(`>${text}<`);
    const start = html.lastIndexOf('<button', label);
    return html.slice(start, label);
  }

  it('typesets a markdown card, so a GFM table renders as <table> and not raw pipes', () => {
    const html = render(
      React.createElement(ArtifactCard, props(artifactData({ media: 'markdown' }))),
      nodeRuntime({
        media: 'markdown',
        preview: { text: '| 指标 | 值 |\n| --- | --- |\n| 转化 | 12% |' },
      }),
    );
    expect(html).toContain('<table');
    expect(html).not.toContain('|---|');
  });

  it('summarises a JSON card with the shared counts badges', () => {
    const array = render(
      React.createElement(ArtifactCard, props(artifactData({ media: 'json' }))),
      nodeRuntime({ media: 'json', preview: { json: [1, 2, 3] } }),
    );
    expect(array).toContain('列表 · 3 项');

    const object = render(
      React.createElement(ArtifactCard, props(artifactData({ media: 'json' }))),
      nodeRuntime({ media: 'json', preview: { json: { name: 'x', age: 3, tags: ['a'] } } }),
    );
    expect(object).toContain('{ } 3 字段');
  });

  it('restores the full plain text in a native title on the clamped text body', () => {
    const full = '这是一段纯文本预览，卡片会按高度截断显示';
    const html = render(
      React.createElement(ArtifactCard, props(artifactData({ media: 'text' }))),
      nodeRuntime({ media: 'text', preview: { text: full } }),
    );
    expect(html).toContain('data-artifact-prose="true"');
    expect(html).toContain(`title="${full}"`);
  });

  it('keys the 下载 menu item off view.downloadUrl: enabled with one, disabled without', async () => {
    const withUrl = await mount(
      React.createElement(ArtifactCard, props(artifactData({ media: 'json' }))),
      nodeRuntime({ media: 'json', downloadUrl: '/artifacts/art-1.json', preview: { json: { a: 1 } } }),
    );
    await openMore(withUrl);
    const enabled = buttonByText(document.body, '下载');
    expect(enabled).toBeDefined();
    expect(enabled?.disabled).toBe(false);

    const withoutUrl = await mount(
      React.createElement(ArtifactCard, props(artifactData({ media: 'json' }))),
      nodeRuntime({ media: 'json', preview: { json: { a: 1 } } }),
    );
    await openMore(withoutUrl);
    const disabled = buttonByText(document.body, '下载');
    expect(disabled).toBeDefined();
    expect(disabled?.disabled).toBe(true);
  });
});


/**
 * Issue #134: the controlled 「更多 ⋯」 menu must keep every original action reachable,
 * dismiss on Escape / outside pointerdown, and stay mutually exclusive with the type switcher.
 */
describe('card toolbar 更多 menu', () => {
  it('keeps every step action reachable from 更多 on an active run', async () => {
    const onOpenAgent = vi.fn();
    const onRerun = vi.fn();
    const rt = runtime('detail', {
      onOpenAgent,
      onRerun,
      onRuntimeSteer: noop,
      runStatus: 'running',
    });
    const container = await mount(
      React.createElement(StepCard, props(stepData())),
      rt,
    );
    expect(buttonByText(container, '临时纠偏')).toBeDefined();
    expect(buttonByText(container, '查看详情')).toBeDefined();
    await openMore(container);
    const menu = document.body.querySelector('[data-card-more-menu="true"]');
    expect(menu).not.toBeNull();
    expect(container.querySelector('[data-card-more-menu="true"]')).toBeNull();
    expect(menu?.parentElement).toBe(document.body);
    for (const label of ['AI 修改', '仅重试此步', '重跑下游']) {
      expect(buttonByText(document.body, label)).toBeDefined();
    }
    await act(async () => {
      buttonByText(document.body, 'AI 修改')?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(onOpenAgent).toHaveBeenCalledWith('n1');
    await openMore(container);
    await act(async () => {
      buttonByText(document.body, '重跑下游')?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(onRerun).toHaveBeenCalledWith('n1', 'downstream');
  });

  it('keeps every artifact action reachable from 更多 and closes on Escape', async () => {
    const onOpenReview = vi.fn();
    const onCopyArtifactText = vi.fn();
    const onOpenCompareOriginal = vi.fn();
    const onRestoreOriginal = vi.fn();
    const onFreezeList = vi.fn();
    const onEditArtifactType = vi.fn();
    const rt = runtime('detail', {
      onOpenReview,
      onCopyArtifactText,
      onOpenCompareOriginal,
      onRestoreOriginal,
      onFreezeList,
      onEditArtifactType,
      runtimes: {
        n1: {
          state: 'succeeded',
          attempt: 1,
          artifact: { ...({
            artifactId: 'art-1',
            runId: 'run-1',
            nodeId: 'n1',
            attempt: 1,
            inputHash: 'hash',
            type: 'markdown',
            summary: '一段文案',
            storageUri: 'storage://art-1',
            sizeBytes: 128,
            origin: 'manual',
          }) },
          aiOriginalArtifactId: 'ai-orig-1',
          awaitingApproval: false,
          branchCandidates: [],
        },
      },
    });
    const container = await mount(
      React.createElement(ArtifactCard, props(artifactData({ cardinality: 'list' }))),
      rt,
    );
    expect(buttonByText(container, '全屏审校')).toBeDefined();
    expect(buttonByText(container, '复制文案')).toBeDefined();
    await openMore(container);
    const menu = document.body.querySelector('[data-card-more-menu="true"]');
    expect(menu).not.toBeNull();
    expect(menu?.parentElement).toBe(document.body);
    for (const label of ['下载', '对比 AI 原稿', '恢复 AI 原稿', '冻结为测试数据', '切换类型']) {
      expect(buttonByText(document.body, label)).toBeDefined();
    }
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    });
    expect(document.body.querySelector('[data-card-more-menu="true"]')).toBeNull();
  });

  it('closes the artifact 更多 menu on an outside pointerdown and keeps type switching exclusive', async () => {
    const container = await mount(
      React.createElement(ArtifactCard, props(artifactData())),
      runtime('detail'),
    );
    await openMore(container);
    expect(document.body.querySelector('[data-card-more-menu="true"]')).not.toBeNull();
    await act(async () => {
      document.body.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    });
    expect(document.body.querySelector('[data-card-more-menu="true"]')).toBeNull();

    await openMore(container);
    await act(async () => {
      buttonByText(document.body, '切换类型')?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(document.body.querySelector('[data-card-more-menu="true"]')).toBeNull();
    const switcher = container.querySelector<HTMLElement>('[role="group"][aria-label="产物类型"]');
    expect(switcher).not.toBeNull();
    // The type switcher is anchored `absolute` inside the card footer (not `fixed` inside
    // React Flow's transform), so it does not suffer the portal offset bug.
    expect(switcher?.className).toContain('absolute');
    expect(switcher?.className).not.toContain('fixed');

    // Opening 更多 while the type switcher is open closes the switcher instead of stacking.
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-card-more-trigger]')
        ?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(document.body.querySelector('[data-card-more-menu="true"]')).not.toBeNull();
    expect(container.querySelector('[role="group"][aria-label="产物类型"]')).toBeNull();
  });
});

describe('card toolbar portal placement and viewport guards (review fix)', () => {
  it('portals the menu to document.body and clamps its fixed coordinates to the viewport', async () => {
    const previousWidth = window.innerWidth;
    const previousHeight = window.innerHeight;
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 500 });
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 400 });
    try {
      const container = await mount(
        React.createElement(StepCard, props(stepData())),
        runtime('detail', { onRuntimeSteer: noop, runStatus: 'running' }),
      );
      const trigger = container.querySelector<HTMLButtonElement>('[data-card-more-trigger]');
      expect(trigger).not.toBeNull();
      if (trigger !== null) {
        trigger.getBoundingClientRect = () =>
          ({
            left: 450,
            top: 360,
            bottom: 380,
            right: 490,
            width: 40,
            height: 20,
            x: 450,
            y: 360,
            toJSON: () => ({}),
          }) as DOMRect;
      }
      await act(async () => {
        trigger?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      });
      const menu = document.body.querySelector<HTMLElement>('[data-card-more-menu="true"]');
      expect(menu).not.toBeNull();
      expect(menu?.parentElement).toBe(document.body);
      expect(container.querySelector('[data-card-more-menu="true"]')).toBeNull();
      // Step active menu has 3 items -> 3 * 32 + 8 = 104px tall.
      // left = 500 - 208 - 8 = 284, top = 400 - 104 - 8 = 288.
      expect(menu?.style.left).toBe('284px');
      expect(menu?.style.top).toBe('288px');
    } finally {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: previousWidth });
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: previousHeight });
    }
  });

  it('closes on window resize and captured scroll / wheel events', async () => {
    const container = await mount(
      React.createElement(StepCard, props(stepData())),
      runtime('detail', { onRuntimeSteer: noop, runStatus: 'running' }),
    );

    await openMore(container);
    expect(document.body.querySelector('[data-card-more-menu="true"]')).not.toBeNull();
    await act(async () => {
      window.dispatchEvent(new Event('resize'));
    });
    expect(document.body.querySelector('[data-card-more-menu="true"]')).toBeNull();

    await openMore(container);
    expect(document.body.querySelector('[data-card-more-menu="true"]')).not.toBeNull();
    await act(async () => {
      window.dispatchEvent(new Event('scroll'));
    });
    expect(document.body.querySelector('[data-card-more-menu="true"]')).toBeNull();

    await openMore(container);
    expect(document.body.querySelector('[data-card-more-menu="true"]')).not.toBeNull();
    await act(async () => {
      window.dispatchEvent(new Event('wheel'));
    });
    expect(document.body.querySelector('[data-card-more-menu="true"]')).toBeNull();
  });

  it('restores 去检查模型设置 inside 更多 for a model-config failure', async () => {
    const onOpenSettings = vi.fn();
    const failedRuntime = runtime('detail', {
      onOpenSettings,
      runtimes: {
        n1: {
          state: 'failed',
          attempt: 1,
          error: 'fetch failed',
          awaitingApproval: false,
          branchCandidates: [],
        },
      },
    });
    const editable = await mount(
      React.createElement(ArtifactCard, props(artifactData())),
      failedRuntime,
    );
    await openMore(editable);
    const settings = moreItem('open-settings');
    expect(settings).not.toBeNull();
    expect(settings?.textContent).toContain('去检查模型设置');
    expect(settings?.disabled).toBe(false);
    await act(async () => {
      settings?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(onOpenSettings).toHaveBeenCalledTimes(1);
  });

  it('hides 去检查模型设置 in read-only snapshots', async () => {
    const onOpenSettings = vi.fn();
    const readOnly = await mount(
      React.createElement(ArtifactCard, props(artifactData())),
      runtime('detail', {
        onOpenSettings,
        readOnly: true,
        runtimes: {
          n1: {
            state: 'failed',
            attempt: 1,
            error: 'fetch failed',
            awaitingApproval: false,
            branchCandidates: [],
          },
        },
      }),
    );
    await openMore(readOnly);
    expect(moreItem('open-settings')).toBeNull();
  });

  it('keeps 上游未成功 · 查看原因 when the producer failed without an error string', async () => {
    const onSelectNode = vi.fn();
    const rt = runtime('detail', {
      onSelectNode,
      graph: graphWithProducer(),
      runtimes: {
        n1: {
          state: 'failed',
          attempt: 0,
          awaitingApproval: false,
          branchCandidates: [],
        },
        p1: {
          state: 'failed',
          attempt: 0,
          awaitingApproval: false,
          branchCandidates: [],
        },
      },
    });
    const html = render(React.createElement(ArtifactCard, props(artifactData())), rt);
    expect(html).toContain('data-artifact-upstream-failure="true"');
    expect(html).toContain('上游未成功 · 查看原因');

    const container = await mount(React.createElement(ArtifactCard, props(artifactData())), rt);
    const link = container.querySelector<HTMLButtonElement>('[data-artifact-upstream-failure="true"]');
    expect(link).not.toBeNull();
    await act(async () => {
      link?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(onSelectNode).toHaveBeenCalledWith('p1');
  });

  it('offers 去检查模型设置 from 更多 on an upstream model-config failure too', async () => {
    const onOpenSettings = vi.fn();
    const rt = runtime('detail', {
      onOpenSettings,
      graph: graphWithProducer(),
      runtimes: {
        n1: {
          state: 'failed',
          attempt: 0,
          awaitingApproval: false,
          branchCandidates: [],
        },
        p1: {
          state: 'failed',
          attempt: 0,
          error: 'fetch failed',
          awaitingApproval: false,
          branchCandidates: [],
        },
      },
    });
    const container = await mount(React.createElement(ArtifactCard, props(artifactData())), rt);
    await openMore(container);
    const settings = moreItem('open-settings');
    expect(settings).not.toBeNull();
    expect(settings?.textContent).toContain('去检查模型设置');
    await act(async () => {
      settings?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(onOpenSettings).toHaveBeenCalledTimes(1);
  });
});

/**
 * Issue #169: a type switch must not silently drop the constraints the flow data cannot
 * carry (mediaConstraints / elementType). `applyType` reads the real ArtifactNode.dataType
 * off the graph, merges the patch, then keeps each optional field only while it still
 * applies: media-fixed only while the media is unchanged, element type only while a list.
 */
describe('artifact type switch preserves applicable constraints (Issue #169)', () => {
  function graphWithArtifactType(dataType: Record<string, unknown>): GraphIR {
    return {
      graphId: 'g',
      version: 1,
      blackboardSchemaVersion: 1,
      nodes: [
        {
          id: 'p1',
          nodeType: 'step',
          label: '生图步骤',
          kind: 'skill',
          executionTier: 'fast',
          skillRef: { skillId: 'image', skillVersion: '1.0.0' },
          inputs: [],
          outputs: [],
          config: {},
          budget: { maxTokens: 1 },
        },
        { id: 'n1', nodeType: 'artifact', label: '配图', dataType },
      ],
      edges: [
        {
          id: 'e1',
          source: 'p1',
          target: 'n1',
          slot: 'card',
          kind: 'data',
          direction: 'step_to_artifact',
        },
      ],
    } as unknown as GraphIR;
  }

  async function applyTypeOption(container: HTMLElement, optionLabel: string): Promise<void> {
    const trigger = container.querySelector<HTMLButtonElement>('[data-type-switcher-trigger]');
    await act(async () => {
      trigger?.click();
    });
    const option = buttonByText(container, optionLabel);
    expect(option, optionLabel).not.toBeUndefined();
    await act(async () => {
      option?.click();
    });
  }

  it('keeps mediaConstraints when only the cardinality changes (single → list)', async () => {
    const onEditArtifactType = vi.fn();
    const graph = graphWithArtifactType({
      media: 'image',
      cardinality: 'single',
      mediaConstraints: { aspectRatio: '4:3', mimeTypes: ['image/png'] },
    });
    const container = await mount(
      React.createElement(
        ArtifactCard,
        props(artifactData({ media: 'image', cardinality: 'single' })),
      ),
      runtime('detail', { graph, onEditArtifactType }),
    );

    await applyTypeOption(container, '多张');

    expect(onEditArtifactType).toHaveBeenCalledTimes(1);
    expect(onEditArtifactType.mock.calls[0]?.[1]).toEqual({
      media: 'image',
      cardinality: 'list',
      mediaConstraints: { aspectRatio: '4:3', mimeTypes: ['image/png'] },
    });
  });

  it('drops elementType when a list becomes single, keeping mediaConstraints', async () => {
    const onEditArtifactType = vi.fn();
    const graph = graphWithArtifactType({
      media: 'image',
      cardinality: 'list',
      mediaConstraints: { aspectRatio: '1:1' },
      elementType: { media: 'image', cardinality: 'single' },
    });
    const container = await mount(
      React.createElement(
        ArtifactCard,
        props(artifactData({ media: 'image', cardinality: 'list' })),
      ),
      runtime('detail', { graph, onEditArtifactType }),
    );

    await applyTypeOption(container, '单份');

    const next = onEditArtifactType.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(next).toEqual({ media: 'image', cardinality: 'single', mediaConstraints: { aspectRatio: '1:1' } });
    expect('elementType' in next).toBe(false);
  });

  it('drops mediaConstraints when the media changes, and keeps elementType while still a list', async () => {
    const onEditArtifactType = vi.fn();
    const graph = graphWithArtifactType({
      media: 'image',
      cardinality: 'list',
      mediaConstraints: { aspectRatio: '1:1' },
      elementType: { media: 'image', cardinality: 'single' },
    });
    const container = await mount(
      React.createElement(
        ArtifactCard,
        props(artifactData({ media: 'image', cardinality: 'list' })),
      ),
      runtime('detail', { graph, onEditArtifactType }),
    );

    await applyTypeOption(container, '视频');

    const next = onEditArtifactType.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(next['media']).toBe('video');
    expect(next['cardinality']).toBe('list');
    expect('mediaConstraints' in next).toBe(false);
    expect(next['elementType']).toEqual({ media: 'image', cardinality: 'single' });
  });
});
