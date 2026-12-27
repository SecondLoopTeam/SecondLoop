// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { ReactFlowProvider } from '@xyflow/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ArtifactCard } from './ArtifactCard.js';
import { CanvasRuntimeContext } from './canvas-context.js';
import type { CanvasRuntimeValue } from './canvas-context.js';
import type { ArtifactEnvelope, GraphIR } from '@secondloop/core';
import type { ArtifactFlowData } from './graph-to-flow.js';
import type { LodTier } from './lod.js';
import {
  ConcurrencyBadgeContext,
  deriveNodeConcurrencyBadges,
} from './ConcurrencyOverlay.js';
import type { ConcurrencyBadgeContextValue } from './ConcurrencyOverlay.js';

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

const mountedRoots: Array<ReturnType<typeof createRoot>> = [];
afterEach(async () => {
  for (const root of mountedRoots.splice(0)) {
    await act(async () => {
      root.unmount();
    });
  }
  document.body.innerHTML = '';
});

async function mount(
  node: React.ReactElement,
  rt: CanvasRuntimeValue,
  badgeContext?: ConcurrencyBadgeContextValue,
): Promise<HTMLDivElement> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  mountedRoots.push(root);
  const content =
    badgeContext === undefined ? (
      node
    ) : (
      <ConcurrencyBadgeContext.Provider value={badgeContext}>{node}</ConcurrencyBadgeContext.Provider>
    );
  await act(async () => {
    root.render(
      React.createElement(
        ReactFlowProvider,
        null,
        React.createElement(CanvasRuntimeContext.Provider, { value: rt }, content),
      ),
    );
  });
  return container;
}

async function openMore(container: HTMLElement): Promise<void> {
  // Menus are portalled to body and stay open until dismissed; close any previous test menu
  // before opening this card's menu so the query below is unambiguous.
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

function menuLabels(): string[] {
  const menu = document.body.querySelector('[data-card-more-menu="true"]');
  if (menu === null) return [];
  return Array.from(menu.querySelectorAll('button')).map((button) =>
    (button.textContent ?? '').trim(),
  );
}

function hasLabel(labels: string[], text: string): boolean {
  return labels.some((label) => label === text);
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
    // Media cards expose 下载 directly instead.
    expect(labels(image, '下载')).toBe(1);
  });

  it('shows 对比 AI 原稿 / 恢复 AI 原稿 only for a manual artifact with an AI original', async () => {
    const manual = await mount(
      React.createElement(ArtifactCard, props(artifactData())),
      runtimeWithArtifact('manual', 'ai-orig-1'),
    );
    await openMore(manual);
    expect(hasLabel(menuLabels(), '对比 AI 原稿')).toBe(true);
    expect(hasLabel(menuLabels(), '恢复 AI 原稿')).toBe(true);

    // A manual row without an AI original to fall back to has nothing to compare or restore.
    const manualNoOriginal = await mount(
      React.createElement(ArtifactCard, props(artifactData())),
      runtimeWithArtifact('manual'),
    );
    await openMore(manualNoOriginal);
    expect(hasLabel(menuLabels(), '对比 AI 原稿')).toBe(false);
    expect(hasLabel(menuLabels(), '恢复 AI 原稿')).toBe(false);

    // A plain run output is the AI original — there is nothing to compare or restore.
    const run = await mount(
      React.createElement(ArtifactCard, props(artifactData())),
      runtimeWithArtifact('run'),
    );
    await openMore(run);
    expect(hasLabel(menuLabels(), '对比 AI 原稿')).toBe(false);
    expect(hasLabel(menuLabels(), '恢复 AI 原稿')).toBe(false);

    // A human relay is a replacement, not an edit of the AI draft: it keeps its own badge and
    // must not borrow the manual-edit vocabulary.
    const relay = await mount(
      React.createElement(ArtifactCard, props(artifactData())),
      runtimeWithArtifact('human_relay'),
    );
    await openMore(relay);
    expect(hasLabel(menuLabels(), '对比 AI 原稿')).toBe(false);
    expect(hasLabel(menuLabels(), '恢复 AI 原稿')).toBe(false);
  });

  it('hides 对比 AI 原稿 on cards with no comparison surface, but keeps 恢复 AI 原稿', async () => {
    // Image/audio/video/bundle cards have no compare tab, so only restore is meaningful.
    const image = await mount(
      React.createElement(ArtifactCard, props(artifactData({ media: 'image' }))),
      runtimeWithArtifact('manual', 'ai-orig-1'),
    );
    await openMore(image);
    expect(hasLabel(menuLabels(), '对比 AI 原稿')).toBe(false);
    expect(hasLabel(menuLabels(), '恢复 AI 原稿')).toBe(true);

    const json = await mount(
      React.createElement(ArtifactCard, props(artifactData({ media: 'json' }))),
      runtimeWithArtifact('manual', 'ai-orig-1'),
    );
    await openMore(json);
    expect(hasLabel(menuLabels(), '对比 AI 原稿')).toBe(true);
    expect(hasLabel(menuLabels(), '恢复 AI 原稿')).toBe(true);
  });

  it('offers 替换本地图 on an image card only', async () => {
    const image = await mount(
      React.createElement(ArtifactCard, props(artifactData({ media: 'image' }))),
      runtime('detail'),
    );
    await openMore(image);
    expect(hasLabel(menuLabels(), '替换本地图')).toBe(true);

    const prose = await mount(
      React.createElement(ArtifactCard, props(artifactData())),
      runtime('detail'),
    );
    await openMore(prose);
    expect(hasLabel(menuLabels(), '替换本地图')).toBe(false);
  });
});

describe('artifact footer single-line contract', () => {
  it('keeps the format label on one line and pairs the short cache chip with ×N', () => {
    const html = render(
      React.createElement(ArtifactCard, props(artifactData({ media: 'json', cardinality: 'list' }))),
      runtime('detail', {
        streams: {
          n1: {
            attempt: 0,
            text: '',
            tools: [],
            waiting: false,
            lastSeq: 0,
            fromCache: true,
            edited: false,
          },
        },
      }),
    );
    expect(html).toContain('whitespace-nowrap shrink-0 font-mono-sm');
    expect(html).toContain('JSON · 列表');
    expect(html).toContain('data-cache-badge="true"');
    expect(html).toContain('title="已复用上次缓存结果，未重新计费"');
    expect(html).toContain('>缓存<');
    expect(html).not.toContain('已复用缓存结果（未重跑）');
    const footer = /<footer[^>]*>([\s\S]*?)<\/footer>/u.exec(html)?.[0] ?? '';
    expect(footer).toContain('whitespace-nowrap');
    expect(footer).toContain('shrink-0');
  });

  it('keeps JSON · 列表, the short cache chip and a real ×7 badge on one non-wrapping footer line', async () => {
    const graph = {
      graphId: 'g',
      version: 1,
      blackboardSchemaVersion: 1,
      nodes: [
        { id: 'src-list', nodeType: 'artifact', label: '20个视频', dataType: { media: 'video', cardinality: 'list' } },
        {
          id: 's1',
          nodeType: 'step',
          label: '抓评论',
          kind: 'light',
          executionTier: 'fast',
          lightSpec: { mode: 'inline_prompt', prompt: 'x' },
          inputs: [],
          outputs: [],
          config: {},
        },
        { id: 'n1', nodeType: 'artifact', label: '20份评论', dataType: { media: 'json', cardinality: 'list' } },
      ],
      edges: [
        { id: 'e-fan', source: 'src-list', target: 's1', direction: 'artifact_to_step', slot: 'in', kind: 'data', fanout: 'element' },
        { id: 'e-out', source: 's1', target: 'n1', direction: 'step_to_artifact', slot: 'out', kind: 'data' },
      ],
    } as GraphIR;
    const rt = runtime('detail', {
      graph,
      nodeItems: { s1: Array.from({ length: 7 }, () => ({ state: 'approved' })) },
      runtimes: {
        n1: {
          state: 'succeeded',
          attempt: 1,
          artifact: envelope({ type: 'json' }),
          awaitingApproval: false,
          branchCandidates: [],
        },
      },
      streams: {
        n1: {
          attempt: 1,
          text: '',
          tools: [],
          waiting: false,
          lastSeq: 1,
          fromCache: true,
          edited: false,
        },
      },
      previews: {
        n1: {
          artifactId: 'art-1',
          media: 'json',
          url: 'https://files.example/art-1',
          sizeBytes: 128,
          json: { a: 1 },
        } as never,
      },
    });
    const badgeContext: ConcurrencyBadgeContextValue = {
      badgesByNode: deriveNodeConcurrencyBadges(graph, rt.nodeItems, undefined, { s1: 7 }),
      readOnly: false,
    };
    const container = await mount(
      React.createElement(
        ArtifactCard,
        props(artifactData({ media: 'json', cardinality: 'list' })),
      ),
      rt,
      badgeContext,
    );
    const footer = container.querySelector('footer');
    expect(footer).not.toBeNull();
    if (footer === null) return;
    expect(footer.className).toContain('min-w-0');
    expect(footer.className).not.toContain('flex-wrap');
    expect(footer.textContent).toContain('JSON · 列表');
    const formatButton = footer.querySelector<HTMLButtonElement>('[data-type-switcher-trigger]');
    expect(formatButton?.textContent).toBe('JSON · 列表');
    expect(formatButton?.className).toContain('whitespace-nowrap shrink-0');
    const cache = footer.querySelector<HTMLElement>('[data-cache-badge="true"]');
    expect(cache).not.toBeNull();
    expect(cache?.getAttribute('title')).toBe('已复用上次缓存结果，未重新计费');
    expect(cache?.textContent).toContain('缓存');
    expect(cache?.className).toContain('whitespace-nowrap');
    expect(cache?.className).toContain('shrink-0');
    const badge = footer.querySelector<HTMLButtonElement>('[data-fanout-badge]');
    expect(badge).not.toBeNull();
    expect(badge?.getAttribute('data-fanout-badge')).toBe('×7');
    const right = footer.lastElementChild;
    expect(right?.className).toContain('shrink-0');
    expect(right?.className).toContain('whitespace-nowrap');
    expect(right?.className).not.toContain('flex-wrap');
  });

  it('never paints the old orange 试跑预览 badge even when runtime.trialRun is true', () => {
    const html = render(
      React.createElement(ArtifactCard, props(artifactData())),
      runtime('detail', { trialRun: true }),
    );
    expect(html).not.toContain('试跑预览');
    expect(html).not.toContain('data-trial-preview-badge');
  });
});

describe('list label and true media count (Issue #169)', () => {
  const FORMAT: Record<string, string> = { json: 'JSON', text: '文本', markdown: 'Markdown' };
  const MEDIA: Array<{ media: ArtifactFlowData['media']; name: string; multi: string; unit: string }> =
    [
      { media: 'image', name: '图片', multi: '多张', unit: '张' },
      { media: 'video', name: '视频', multi: '多段', unit: '段' },
      { media: 'audio', name: '音频', multi: '多段', unit: '段' },
      { media: 'bundle', name: '文件包', multi: '多份', unit: '份' },
    ];

  function runtimeWithCount(count: number): CanvasRuntimeValue {
    return runtime('detail', {
      runtimes: {
        n1: {
          state: 'succeeded',
          attempt: 1,
          awaitingApproval: false,
          branchCandidates: [],
          ...(count === 0
            ? {}
            : {
                items: Array.from({ length: count }, (_, index) => ({
                  url: `/f/${String(index)}.png`,
                })),
              }),
        },
      },
    });
  }

  function triggerText(html: string): string {
    return /data-type-switcher-trigger="n1"[^>]*>([^<]*)</u.exec(html)?.[1] ?? '';
  }

  function cardHtml(
    media: ArtifactFlowData['media'],
    cardinality: ArtifactFlowData['cardinality'],
    count: number,
    data: Partial<ArtifactFlowData> = {},
  ): string {
    return render(
      React.createElement(ArtifactCard, props(artifactData({ media, cardinality, ...data }))),
      runtimeWithCount(count),
    );
  }

  it('keeps structured and text collections labelled 列表 at every produced count', () => {
    for (const media of ['json', 'text', 'markdown'] as const) {
      for (const count of [0, 1, 20]) {
        expect(triggerText(cardHtml(media, 'list', count)), `${media}/${String(count)}`).toBe(
          `${FORMAT[media] ?? ''} · 列表`,
        );
      }
      expect(triggerText(cardHtml(media, 'single', 0))).toBe(FORMAT[media]);
    }
  });

  it('labels a media list by its real produced count, never a blanket 多份', () => {
    for (const { media, name, multi, unit } of MEDIA) {
      expect(triggerText(cardHtml(media, 'list', 0)), `${media} draft`).toBe(`${name} · ${multi}`);
      expect(triggerText(cardHtml(media, 'list', 1)), `${media} one`).toBe(name);
      expect(triggerText(cardHtml(media, 'list', 3)), `${media} three`).toBe(
        `${name} · 3 ${unit}`,
      );
      expect(triggerText(cardHtml(media, 'single', 0)), `${media} single`).toBe(name);
    }
  });

  it('mirrors the true count in the media corner badge (image)', () => {
    // The frame needs an image URL to render its badge; use the preview URL so a draft
    // (no produced artifact yet) still mounts the frame while the count stays 0.
    const imageHtml = (count: number): string =>
      render(
        React.createElement(
          ArtifactCard,
          props(artifactData({ media: 'image', cardinality: 'list', aspectRatio: '4:3' })),
        ),
        runtime('detail', {
          runtimes: {
            n1: {
              state: 'succeeded',
              attempt: 1,
              awaitingApproval: false,
              branchCandidates: [],
              ...(count === 0
                ? {}
                : {
                    items: Array.from({ length: count }, (_, index) => ({
                      url: `/f/${String(index)}.png`,
                    })),
                  }),
            },
          },
          previews: {
            n1: { artifactId: 'art-1', media: 'image', url: '/a.png', sizeBytes: 0 } as never,
          },
        }),
      );
    expect(imageHtml(0)).toContain('原图 4:3 · 多张');
    const one = imageHtml(1);
    expect(one).toContain('原图 4:3');
    expect(one).not.toContain('多张');
    expect(imageHtml(3)).toContain('原图 4:3 · 3 张');
  });

  it('renders the real-count corner badge on audio and bundle lists', async () => {
    async function badgeText(media: 'audio' | 'bundle', count: number): Promise<string | null> {
      const container = await mount(
        React.createElement(
          ArtifactCard,
          props(artifactData({ media, cardinality: 'list' })),
        ),
        runtime('detail', {
          runtimes: {
            n1: {
              state: 'succeeded',
              attempt: 1,
              awaitingApproval: false,
              branchCandidates: [],
              ...(count === 0
                ? {}
                : {
                    items: Array.from({ length: count }, (_, index) => ({
                      url: `/f/${String(index)}.bin`,
                    })),
                  }),
            },
          },
          previews: {
            n1: { artifactId: 'art-1', media, url: `/a.${media}`, sizeBytes: 0 } as never,
          },
        }),
      );
      const badge = container.querySelector<HTMLElement>('[data-media-badge="true"]');
      return badge === null ? null : badge.textContent;
    }

    // audio: 0 → 多段, 1 → no badge (no “多”), 2+ → N 段
    expect(await badgeText('audio', 0)).toBe('多段');
    expect(await badgeText('audio', 1)).toBeNull();
    expect(await badgeText('audio', 2)).toBe('2 段');
    expect(await badgeText('audio', 5)).toBe('5 段');

    // bundle: 0 → 多份, 1 → no badge (no “多”), 2+ → N 份
    expect(await badgeText('bundle', 0)).toBe('多份');
    expect(await badgeText('bundle', 1)).toBeNull();
    expect(await badgeText('bundle', 2)).toBe('2 份');
    expect(await badgeText('bundle', 5)).toBe('5 份');
  });

  it('falls back through items, mediaUrls, a single artifact, then zero', () => {
    const footerForNode = (node: Record<string, unknown>): string =>
      triggerText(
        render(
          React.createElement(
            ArtifactCard,
            props(artifactData({ media: 'image', cardinality: 'list' })),
          ),
          runtime('detail', {
            runtimes: {
              n1: {
                state: 'succeeded',
                attempt: 1,
                awaitingApproval: false,
                branchCandidates: [],
                ...node,
              },
            },
          }),
        ),
      );

    // items empty → falls back to a non-empty mediaUrls list
    expect(footerForNode({ items: [], mediaUrls: ['/a', '/b', '/c'] })).toBe('图片 · 3 张');
    // items and mediaUrls empty → falls back to an existing artifact (one copy)
    expect(
      footerForNode({ items: [], mediaUrls: [], artifact: envelope({ type: 'image' }) }),
    ).toBe('图片');
    // items and mediaUrls empty → falls back to artifactUrl (one copy)
    expect(footerForNode({ items: [], mediaUrls: [], artifactUrl: '/a.png' })).toBe('图片');
    // nothing produced at all → zero
    expect(footerForNode({ items: [], mediaUrls: [] })).toBe('图片 · 多张');
  });

  it('prefers a non-empty items list over mediaUrls', () => {
    const html = render(
      React.createElement(ArtifactCard, props(artifactData({ media: 'image', cardinality: 'list' }))),
      runtime('detail', {
        runtimes: {
          n1: {
            state: 'succeeded',
            attempt: 1,
            awaitingApproval: false,
            branchCandidates: [],
            items: [{ url: '/1' }, { url: '/2' }],
            mediaUrls: ['/a', '/b', '/c', '/d', '/e'],
          },
        },
      }),
    );
    expect(triggerText(html)).toBe('图片 · 2 张');
  });

  it('words the type switch options for the current media', async () => {
    const cases: Array<[ArtifactFlowData['media'], string]> = [
      ['json', '列表'],
      ['text', '列表'],
      ['markdown', '列表'],
      ['image', '多张'],
      ['video', '多段'],
      ['audio', '多段'],
      ['bundle', '多份'],
    ];
    for (const [media, second] of cases) {
      const container = await mount(
        React.createElement(ArtifactCard, props(artifactData({ media, cardinality: 'single' }))),
        runtime('detail'),
      );
      const trigger = container.querySelector<HTMLButtonElement>('[data-type-switcher-trigger]');
      await act(async () => {
        trigger?.click();
      });
      const group = container.querySelector('[role="group"][aria-label="产物类型"]');
      const texts = Array.from(group?.querySelectorAll('button') ?? []).map((button) =>
        (button.textContent ?? '').trim(),
      );
      expect(texts, media).toContain('单份');
      expect(texts, media).toContain(second);
    }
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
      expect(html).not.toContain('等待中…');
      expect(html).not.toContain('运行中…');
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
    expect(html).toContain('等待中…');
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
