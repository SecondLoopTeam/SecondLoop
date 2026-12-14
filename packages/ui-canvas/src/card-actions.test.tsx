import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ReactFlowProvider } from '@xyflow/react';
import { describe, expect, it } from 'vitest';
import { ArtifactCard } from './ArtifactCard.js';
import { StepCard } from './StepCard.js';
import { CanvasRuntimeContext } from './canvas-context.js';
import type { CanvasRuntimeValue } from './canvas-context.js';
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
    budget: { maxSteps: 1, maxTokens: 1, timeoutSec: 1 },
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

    expect(labels(detail, '单跑')).toBe(1);
    expect(labels(detail, '重跑下游')).toBe(1);
    expect(labels(detail, '查看详情')).toBe(1);
    // The detail tier is not allowed to grow a second row of the same actions.
    expect(labels(detail, '单跑')).toBe(labels(standard, '单跑'));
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
  // `fetch failed` renders copy without the word 重试, so a `>重试<` count isolates the button.
  const failedRuntime = (lod: LodTier): CanvasRuntimeValue =>
    runtime(lod, {
      runtimes: {
        n1: { state: 'failed', attempt: 0, error: 'fetch failed', awaitingApproval: false, branchCandidates: [] },
      },
    });

  it('hides the failed step retry button at overview zoom', () => {
    const overview = render(React.createElement(StepCard, props(stepData())), failedRuntime('overview'));
    const standard = render(React.createElement(StepCard, props(stepData())), failedRuntime('standard'));

    expect(labels(overview, '重试')).toBe(0);
    expect(labels(standard, '重试')).toBe(1);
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
    expect(cached).toContain('缓存命中');
    expect(cached).not.toContain('\u26a1');
    // Both the footer button and the floating bar trigger carry this card's id, so a press on
    // another card's trigger can be told apart and closes this switcher.
    expect(cached).toContain('data-type-switcher-trigger="n1"');
    expect(cached).not.toContain('data-type-switcher-trigger="true"');
  });
});
