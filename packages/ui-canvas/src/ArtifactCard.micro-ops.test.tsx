import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ReactFlowProvider } from '@xyflow/react';
import { describe, expect, it } from 'vitest';
import { ArtifactCard } from './ArtifactCard.js';
import { CanvasRuntimeContext } from './canvas-context.js';
import type { CanvasRuntimeValue } from './canvas-context.js';
import type { ArtifactEnvelope, GraphIR } from '@secondloop/core';
import type { ArtifactFlowData } from './graph-to-flow.js';
import type { LodTier } from './lod.js';

/**
 * The card's micro-ops are "what buttons does this artifact show, and when", which is a
 * property of the emitted markup rather than of any interactive state — so these render to
 * static markup and count the labels. A source grep could not tell a conditional button from
 * a duplicated one.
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

function envelope(over: Partial<ArtifactEnvelope> = {}): ArtifactEnvelope {
  return {
    artifactId: 'art-1',
    runId: 'run-1',
    nodeId: 'n1',
    attempt: 1,
    inputHash: 'hash',
    type: 'markdown',
    summary: '一段文案',
    storageUri: 'storage://art-1',
    sizeBytes: 128,
    ...over,
  };
}

/** A graph where step `p1` writes the given image artifacts. */
function imageGraph(ids: readonly string[]): GraphIR {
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
      ...ids.map((id) => ({
        id,
        nodeType: 'artifact' as const,
        label: id,
        dataType: { media: 'image' as const, cardinality: 'single' as const },
      })),
    ],
    edges: ids.map((id, index) => ({
      id: `e${String(index)}`,
      source: 'p1',
      target: id,
      slot: 'card',
      kind: 'data' as const,
      direction: 'step_to_artifact' as const,
    })),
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

const runtimeWithArtifact = (
  origin: 'run' | 'manual' | 'human_relay',
  aiOriginalArtifactId?: string,
): CanvasRuntimeValue =>
  runtime('detail', {
    runtimes: {
      n1: {
        state: 'succeeded',
        attempt: 1,
        artifact: envelope({ origin }),
        ...(aiOriginalArtifactId === undefined ? {} : { aiOriginalArtifactId }),
        awaitingApproval: false,
        branchCandidates: [],
      },
    },
  });

describe('floating bar micro-ops', () => {
  it('offers 复制文案 on text, markdown and JSON cards, not on an image card', () => {
    const markdown = render(React.createElement(ArtifactCard, props(artifactData())), runtime('detail'));
    expect(labels(markdown, '复制文案')).toBe(1);

    const text = render(
      React.createElement(ArtifactCard, props(artifactData({ media: 'text' }))),
      runtime('detail'),
    );
    expect(labels(text, '复制文案')).toBe(1);

    const json = render(
      React.createElement(ArtifactCard, props(artifactData({ media: 'json' }))),
      runtime('detail'),
    );
    expect(labels(json, '复制文案')).toBe(1);

    const image = render(
      React.createElement(ArtifactCard, props(artifactData({ media: 'image' }))),
      runtime('detail'),
    );
    expect(labels(image, '复制文案')).toBe(0);
  });

  it('shows 对比 AI 原稿 / 恢复 AI 原稿 only for a manual artifact with an AI original', () => {
    const manual = render(
      React.createElement(ArtifactCard, props(artifactData())),
      runtimeWithArtifact('manual', 'ai-orig-1'),
    );
    expect(labels(manual, '对比 AI 原稿')).toBe(1);
    expect(labels(manual, '恢复 AI 原稿')).toBe(1);

    // A manual row without an AI original to fall back to has nothing to compare or restore.
    const manualNoOriginal = render(
      React.createElement(ArtifactCard, props(artifactData())),
      runtimeWithArtifact('manual'),
    );
    expect(labels(manualNoOriginal, '对比 AI 原稿')).toBe(0);
    expect(labels(manualNoOriginal, '恢复 AI 原稿')).toBe(0);

    // A plain run output is the AI original — there is nothing to compare or restore.
    const run = render(React.createElement(ArtifactCard, props(artifactData())), runtimeWithArtifact('run'));
    expect(labels(run, '对比 AI 原稿')).toBe(0);
    expect(labels(run, '恢复 AI 原稿')).toBe(0);

    // A human relay is a replacement, not an edit of the AI draft: it keeps its own badge and
    // must not borrow the manual-edit vocabulary.
    const relay = render(React.createElement(ArtifactCard, props(artifactData())), runtimeWithArtifact('human_relay'));
    expect(labels(relay, '对比 AI 原稿')).toBe(0);
    expect(labels(relay, '恢复 AI 原稿')).toBe(0);
  });

  it('hides 对比 AI 原稿 on cards with no comparison surface, but keeps 恢复 AI 原稿', () => {
    // Image/audio/video/bundle cards have no compare tab, so only restore is meaningful.
    const image = render(
      React.createElement(ArtifactCard, props(artifactData({ media: 'image' }))),
      runtimeWithArtifact('manual', 'ai-orig-1'),
    );
    expect(labels(image, '对比 AI 原稿')).toBe(0);
    expect(labels(image, '恢复 AI 原稿')).toBe(1);

    const json = render(
      React.createElement(ArtifactCard, props(artifactData({ media: 'json' }))),
      runtimeWithArtifact('manual', 'ai-orig-1'),
    );
    expect(labels(json, '对比 AI 原稿')).toBe(1);
    expect(labels(json, '恢复 AI 原稿')).toBe(1);
  });

  it('offers 替换本地图 on an image card only', () => {
    const image = render(
      React.createElement(ArtifactCard, props(artifactData({ media: 'image' }))),
      runtime('detail'),
    );
    expect(labels(image, '替换本地图')).toBeGreaterThanOrEqual(1);

    const prose = render(React.createElement(ArtifactCard, props(artifactData())), runtime('detail'));
    expect(labels(prose, '替换本地图')).toBe(0);
  });
});

describe('origin badges', () => {
  it('keeps 已手动改稿 to one badge for a manual artifact', () => {
    const manual = render(React.createElement(ArtifactCard, props(artifactData())), runtimeWithArtifact('manual'));
    expect(labels(manual, '已手动改稿')).toBe(1);
  });

  it('shows 已人工接力 — and not 已手动改稿 — for a relayed artifact', () => {
    const relay = render(React.createElement(ArtifactCard, props(artifactData())), runtimeWithArtifact('human_relay'));
    expect(labels(relay, '已人工接力')).toBe(1);
    expect(labels(relay, '已手动改稿')).toBe(0);
  });

  it('shows neither badge for a plain run output', () => {
    const run = render(React.createElement(ArtifactCard, props(artifactData())), runtimeWithArtifact('run'));
    expect(labels(run, '已手动改稿')).toBe(0);
    expect(labels(run, '已人工接力')).toBe(0);
  });
});

describe('multi-candidate branch comparison', () => {
  it('offers 并排比稿 (N 方案) when a step produced several images', () => {
    const html = render(
      React.createElement(ArtifactCard, props(artifactData({ media: 'image' }))),
      runtime('detail', { graph: imageGraph(['n1', 'n2', 'n3']) }),
    );
    expect(html).toContain('并排比稿 (3 方案)');
    expect(html).toContain('data-branch-compare="true"');
  });

  it('does not offer the comparison for a lone image', () => {
    const html = render(
      React.createElement(ArtifactCard, props(artifactData({ media: 'image' }))),
      runtime('detail', { graph: imageGraph(['n1']) }),
    );
    expect(html).not.toContain('并排比稿');
  });

  it('does not offer the comparison on a non-image card even with image siblings', () => {
    const html = render(
      React.createElement(ArtifactCard, props(artifactData())),
      runtime('detail', { graph: imageGraph(['n1', 'n2']) }),
    );
    expect(html).not.toContain('并排比稿');
  });

  it('counts branch candidates a pending checkpoint lists', () => {
    const html = render(
      React.createElement(ArtifactCard, props(artifactData({ media: 'image' }))),
      runtime('detail', {
        graph: imageGraph(['n1']),
        runtimes: {
          n1: { state: 'waiting_approval', attempt: 0, awaitingApproval: true, branchCandidates: ['n2'] },
        },
      }),
    );
    expect(html).toContain('并排比稿 (2 方案)');
  });
});

/**
 * An entry card is the run's input, not a generated product. It must never paint the busy
 * banner or its spinner, even if the backend hands it a `queued`/`running` state — the card
 * stays quiet and shows only the 入口 label plus the input/material (Route A hardening).
 */
describe('entry card never renders the busy banner', () => {
  const withState = (state: 'queued' | 'running'): CanvasRuntimeValue =>
    runtime('detail', {
      runtimes: {
        n1: { state, attempt: 1, awaitingApproval: false, branchCandidates: [] },
      },
    });

  it('never spins for an entry card, whatever state it receives', () => {
    for (const state of ['queued', 'running'] as const) {
      const html = render(
        React.createElement(ArtifactCard, props(artifactData({ entry: true }))),
        withState(state),
      );
      expect(html).not.toContain('data-busy="true"');
      expect(html).not.toContain('等待生成…');
      expect(html).not.toContain('生成中…');
      expect(html).not.toContain('animate-spin');
    }
  });

  it('keeps the 入口 label and input field on the quiet entry card', () => {
    const html = render(
      React.createElement(ArtifactCard, props(artifactData({ entry: true }))),
      withState('queued'),
    );
    expect(html).toContain('入口');
    expect(html).toContain('data-source-input="true"');
  });

  it('still shows the busy banner on a non-entry product card', () => {
    const html = render(
      React.createElement(ArtifactCard, props(artifactData({ entry: false }))),
      withState('queued'),
    );
    expect(html).toContain('data-busy="true"');
    expect(html).toContain('等待生成…');
  });
});

/**
 * Aborted is not failed. An operator stop must read as a gentle amber state — the same
 * vocabulary the StepCard uses — never the red failure box or its red solid rerun button.
 */
describe('aborted product card uses the gentle amber stop', () => {
  const aborted = (): string =>
    render(
      React.createElement(ArtifactCard, props(artifactData())),
      runtime('detail', {
        runtimes: {
          n1: { state: 'aborted', attempt: 1, awaitingApproval: false, branchCandidates: [] },
        },
      }),
    );

  it('renders an amber aborted block, not the red failure state', () => {
    const html = aborted();
    expect(html).toContain('data-artifact-aborted="true"');
    expect(html).toContain('已中止');
    expect(html).toContain('bg-warning-soft');
    // Never the failure vocabulary or the red solid rerun button.
    expect(html).not.toContain('这个产物没有生成成功');
    expect(html).not.toContain('bg-danger-solid');
    expect(html).not.toContain('bg-danger-soft');
  });

  it('offers the same soft retry scopes as the step card', () => {
    const html = aborted();
    expect(labels(html, '仅重试此步')).toBe(1);
    expect(labels(html, '重跑下游')).toBe(1);
  });
});

/**
 * A failed/aborted/skipped product has no artifact, so the prose placeholder would render as
 * an empty grey strip between the title and the status box. It must be suppressed there, while
 * a real preview still renders.
 */
describe('empty preview strip is suppressed on terminal products', () => {
  const withState = (over: {
    state: 'failed' | 'aborted' | 'skipped' | 'succeeded';
    error?: string;
    skipReason?: string;
    artifact?: ReturnType<typeof envelope>;
    previews?: CanvasRuntimeValue['previews'];
  }): string =>
    render(
      React.createElement(ArtifactCard, props(artifactData())),
      runtime('detail', {
        runtimes: {
          n1: {
            state: over.state,
            attempt: 1,
            awaitingApproval: false,
            branchCandidates: [],
            ...(over.error === undefined ? {} : { error: over.error }),
            ...(over.skipReason === undefined ? {} : { skipReason: over.skipReason }),
            ...(over.artifact === undefined ? {} : { artifact: over.artifact }),
          },
        },
        ...(over.previews === undefined ? {} : { previews: over.previews }),
      }),
    );

  it('does not render the empty prose container on a failed product with no content', () => {
    const html = withState({ state: 'failed', error: 'fetch failed' });
    expect(html).not.toContain('data-artifact-prose');
    // The failure box still shows.
    expect(html).toContain('bg-danger-soft');
  });

  it('does not render the empty prose container on an aborted product', () => {
    expect(withState({ state: 'aborted' })).not.toContain('data-artifact-prose');
  });

  it('does not render the empty prose container on a skipped product, and stays neutral', () => {
    const html = withState({ state: 'skipped', skipReason: 'stale' });
    expect(html).not.toContain('data-artifact-prose');
    expect(html).toContain('已跳过');
    expect(html).not.toContain('bg-danger-soft');
  });

  it('still renders prose for a succeeded product with real content', () => {
    const html = withState({
      state: 'succeeded',
      artifact: envelope(),
      previews: {
        n1: { artifactId: 'art-1', media: 'markdown', text: '第一行\n第二行', url: 'http://x', sizeBytes: 128 },
      },
    });
    expect(html).toContain('data-artifact-prose');
    expect(html).toContain('第一行');
  });
});

/**
 * Issue #67 F1 fixes: a malformed JSON preview degrades to monospace full text with a
 * warning notice, a markdown card is labelled `Markdown` (not 「文档」), and overview zoom
 * draws the compact reference density rather than the full detail card body.
 */
describe('artifact preview F1 fixes (Issue #67)', () => {
  const previewRuntime = (
    media: 'json' | 'markdown' | 'text',
    previews: CanvasRuntimeValue['previews'],
    lod: LodTier = 'detail',
  ): CanvasRuntimeValue =>
    runtime(lod, {
      runtimes: {
        n1: {
          state: 'succeeded',
          attempt: 1,
          artifact: envelope({ type: media }),
          awaitingApproval: false,
          branchCandidates: [],
        },
      },
      previews,
    });

  it('labels a markdown card Markdown in the footer, not 文档', () => {
    const html = render(
      React.createElement(ArtifactCard, props(artifactData({ media: 'markdown' }))),
      runtime('detail'),
    );
    expect(html).toContain('>Markdown<');
    expect(html).not.toContain('文档');
  });

  it('degrades malformed JSON to monospace full text with the fallback notice', () => {
    const raw = Array.from(
      { length: 8 },
      (_, index) => `line-${String(index + 1)}: {broken: ${String(index)}}`,
    ).join('\n');
    const html = render(
      React.createElement(ArtifactCard, props(artifactData({ media: 'json' }))),
      previewRuntime('json', {
        n1: {
          artifactId: 'art-1',
          media: 'json',
          text: raw,
          url: '/storage/art-1.json',
          sizeBytes: 120,
        },
      }),
    );
    expect(html).toContain('JSON 格式异常，已切换原文显示');
    expect(html).toContain('data-artifact-json-invalid="true"');
    expect(html).toContain('data-artifact-json-invalid-text="true"');
    expect(html).toContain('whitespace-pre-wrap');
    expect(html).toContain('line-8');
    expect(html).not.toContain('data-json-summary');
  });

  it('draws the compact reference density at overview zoom', () => {
    const html = render(
      React.createElement(ArtifactCard, props(artifactData({ media: 'markdown' }))),
      previewRuntime(
        'markdown',
        {
          n1: {
            artifactId: 'art-1',
            media: 'markdown',
            text: '# 标题\n\n正文',
            url: '/storage/art-1.md',
            sizeBytes: 30,
          },
        },
        'overview',
      ),
    );
    expect(html).toContain('data-lod="overview"');
    expect(html).toContain('data-markdown-prose="reference"');
  });
});
