import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ReactFlowProvider } from '@xyflow/react';
import { describe, expect, it } from 'vitest';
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

/** How many times a button's visible label appears in the markup. */
function labels(html: string, text: string): number {
  return html.split(`>${text}<`).length - 1;
}

const props = (data: unknown): never => ({ id: 'n1', data, selected: false }) as never;

describe('detail tier action buttons', () => {
  it('draws each step action once, not a second set under the card', () => {
    const detail = render(React.createElement(StepCard, props(stepData())), runtime('detail'));
    const standard = render(React.createElement(StepCard, props(stepData())), runtime('standard'));

    expect(labels(detail, '仅重试此步')).toBe(1);
    expect(labels(detail, '重跑下游')).toBe(1);
    expect(labels(detail, '查看详情')).toBe(1);
    // The detail tier is not allowed to grow a second row of the same actions.
    expect(labels(detail, '仅重试此步')).toBe(labels(standard, '仅重试此步'));
    expect(labels(detail, '重跑下游')).toBe(labels(standard, '重跑下游'));
  });

  it('draws each artifact action once, and never two controls named 全屏审校', () => {
    const detail = render(React.createElement(ArtifactCard, props(artifactData())), runtime('detail'));

    expect(labels(detail, '全屏审校')).toBe(1);
    expect(labels(detail, '下载')).toBe(1);
    expect(labels(detail, '切换类型')).toBe(1);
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

    // The bolt is drawn as <CardIcon name="bolt" />; a second literal ⚡ would double it.
    expect(cached).toContain('已复用缓存结果（未重跑）');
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
    expect(html).toContain('去检查模型设置');
    expect(html).toContain('连不上模型服务');
  });

  it('offers both explicit rerun scopes on a failed step card', () => {
    const html = render(
      React.createElement(StepCard, props(stepData())),
      failedRuntime({ state: 'failed', error: 'cannot read output manifest' }),
    );
    // One pair in the floating bar and one pair in the failure block.
    expect(labels(html, '仅重试此步')).toBe(2);
    expect(labels(html, '重跑下游')).toBe(2);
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

  it('attributes a failed artifact with no own error to its producing step', () => {
    const html = render(
      React.createElement(ArtifactCard, props(artifactData())),
      runtime('detail', {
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
      }),
    );
    expect(html).toContain('上游「生图步骤」执行失败');
    expect(html).toContain('连不上模型服务');
    expect(html).toContain('去检查模型设置');
  });

  it('still shows the settings shortcut when only the artifact itself has the error', () => {
    const html = render(
      React.createElement(ArtifactCard, props(artifactData())),
      failedRuntime({ state: 'failed', error: 'fetch failed' }),
    );
    expect(html).toContain('连不上模型服务');
    expect(html).toContain('去检查模型设置');
    expect(html).not.toContain('上游「');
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
    expect(running).toContain('生成中…');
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
    expect(idle).not.toContain('生成中…');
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
  // The bar floats above the card and used to be pinned to the card's left edge, so a wide
  // set of actions wrapped into a vertical brick that covered the connection pill below. The
  // contract now is a single horizontal capsule, centred over the card, that never wraps.
  const containerClass =
    'bottom-full left-1/2 z-20 w-max max-w-none -translate-x-1/2 whitespace-nowrap pb-2';

  it('lays the artifact floating bar out as a centred, single-line capsule', () => {
    const html = render(React.createElement(ArtifactCard, props(artifactData())), runtime('detail'));

    expect(html).toContain(containerClass);
    // The button row must not wrap into stacked labels.
    expect(html).toContain('floating-shadow flex flex-nowrap items-center gap-1');
    // Each action keeps its label on one line.
    expect(html).toContain('whitespace-nowrap shrink-0');
  });

  it('lays the step floating bar out as a centred, single-line capsule', () => {
    const html = render(React.createElement(StepCard, props(stepData())), runtime('detail'));

    expect(html).toContain(containerClass);
    expect(html).toContain('floating-shadow flex flex-nowrap items-center gap-1');
    expect(html).toContain('whitespace-nowrap shrink-0');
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

  it('keys the 下载 button off view.downloadUrl: enabled with one, disabled without', () => {
    const withUrl = render(
      React.createElement(ArtifactCard, props(artifactData({ media: 'json' }))),
      nodeRuntime({ media: 'json', downloadUrl: '/artifacts/art-1.json', preview: { json: { a: 1 } } }),
    );
    expect(buttonOpenTag(withUrl, '下载')).not.toMatch(/\bdisabled(?!:)/u);

    const withoutUrl = render(
      React.createElement(ArtifactCard, props(artifactData({ media: 'json' }))),
      nodeRuntime({ media: 'json', preview: { json: { a: 1 } } }),
    );
    expect(buttonOpenTag(withoutUrl, '下载')).toMatch(/\bdisabled(?!:)/u);
  });
});
