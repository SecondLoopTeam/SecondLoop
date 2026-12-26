// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { ReactFlowProvider } from '@xyflow/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FieldFocus } from '@secondloop/core';
import { ArtifactCard } from './ArtifactCard.js';
import { StepCard } from './StepCard.js';
import { CanvasRuntimeContext } from './canvas-context.js';
import type { CanvasRuntimeValue } from './canvas-context.js';
import type { ArtifactFlowData, StepFlowData } from './graph-to-flow.js';

/**
 * Issue #83 §1/§3/§5 canvas entries:
 * - a step's field-gap strip and an artifact's 「告警」 badge both route to `onOpenAlignment`,
 *   with the old callbacks kept as a fallback for shells that have not wired the drawer yet;
 * - the field-gap copy names every missing field, never truncated;
 * - a stale artifact shows the gentle 3A mark on the indigo stale token.
 */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const noop = (): void => undefined;

const focusArtifact: FieldFocus = {
  focusNodeId: 'n1',
  focusKind: 'artifact',
  upstreamStepId: 's-scrape',
  upstreamLabel: '抓取主页视频点赞数',
  downstreamNodeId: 'n1',
  downstreamLabel: '点赞数报告',
  missingFields: ['videos[].link', 'videos[].likes', 'videos[].title'],
};

const focusStep: FieldFocus = {
  focusNodeId: 's1',
  focusKind: 'step',
  upstreamStepId: 'p',
  upstreamLabel: '抓取主页',
  downstreamNodeId: 's1',
  downstreamLabel: '生成 Markdown',
  missingFields: ['videos[].link'],
};

function runtime(over: Partial<CanvasRuntimeValue> = {}): CanvasRuntimeValue {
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
    lod: 'detail',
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
    label: '生成 Markdown',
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
    label: '点赞数报告',
    typeState: 'valid',
    media: 'json',
    cardinality: 'single',
    deliverable: false,
    requiresApproval: false,
    entry: false,
    ghost: false,
    ...over,
  };
}

const mounted: Array<{ unmount(): void }> = [];
afterEach(() => {
  for (const item of mounted.splice(0)) item.unmount();
  document.body.innerHTML = '';
});

function mount(rt: CanvasRuntimeValue, element: React.ReactElement): HTMLDivElement {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(
      React.createElement(ReactFlowProvider, null, React.createElement(
        CanvasRuntimeContext.Provider,
        { value: rt },
        element,
      )),
    );
  });
  mounted.push({
    unmount: () => {
      act(() => root.unmount());
      container.remove();
    },
  });
  return container;
}

function renderStatic(rt: CanvasRuntimeValue, element: React.ReactElement): string {
  return renderToStaticMarkup(
    React.createElement(ReactFlowProvider, null, React.createElement(
      CanvasRuntimeContext.Provider,
      { value: rt },
      element,
    )),
  );
}

function buttonByText(container: HTMLElement, text: string): HTMLButtonElement | undefined {
  return Array.from(container.querySelectorAll('button')).find(
    (candidate) => (candidate.textContent ?? '').trim() === text,
  );
}

const stepEl = (data: StepFlowData): React.ReactElement =>
  React.createElement(StepCard, { id: 's1', data, selected: false } as never);
const artifactEl = (data: ArtifactFlowData): React.ReactElement =>
  React.createElement(ArtifactCard, { id: 'n1', data, selected: false } as never);

describe('step card field-gap entry → onOpenAlignment', () => {
  it('routes the click to onOpenAlignment with the node id, naming every missing field', () => {
    const onOpenAlignment = vi.fn();
    const container = mount(
      runtime({ onOpenAlignment }),
      stepEl(stepData({ typeState: 'warning', fieldFocus: focusStep })),
    );
    const bar = container.querySelector('[data-field-gap-warning="true"]') as HTMLButtonElement;
    expect(bar).not.toBeNull();
    expect(bar.textContent ?? '').toContain('videos[].link');
    expect(bar.textContent ?? '').toContain('下游「生成 Markdown」需要');
    expect(bar.textContent ?? '').toContain('上游「抓取主页」的产物未声明');
    act(() => bar.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    expect(onOpenAlignment).toHaveBeenCalledWith('s1');
  });

  it('falls back to onSelectNode when the shell has no alignment drawer', () => {
    const onSelectNode = vi.fn();
    const container = mount(
      runtime({ onSelectNode }),
      stepEl(stepData({ typeState: 'warning', fieldFocus: focusStep })),
    );
    const bar = container.querySelector('[data-field-gap-warning="true"]') as HTMLButtonElement;
    act(() => bar.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    expect(onSelectNode).toHaveBeenCalledWith('s1');
  });

  it('renders an idle/completed step with a field gap as a stacked vertical card (Issue #83 regression)', () => {
    // Idle/completed + no item progress used to keep the horizontal `items-center` row, so the
    // field-gap button became a one-character-wide column and blew the card height past 700px.
    const container = mount(
      runtime(),
      stepEl(stepData({ typeState: 'warning', fieldFocus: focusStep })),
    );
    const article = container.querySelector('article') as HTMLElement;
    expect(article).not.toBeNull();
    // Vertical stacked layout, still 232px wide, no horizontal min-height capsule.
    expect(article.className).toContain('flex-col');
    expect(article.className).toContain('w-[232px]');
    expect(article.className).not.toContain('min-h-[68px]');
    // The warning bar is its own full-width row beneath the head, not a squeezed flex sibling.
    const bar = article.querySelector('[data-field-gap-warning="true"]') as HTMLButtonElement;
    expect(bar).not.toBeNull();
    expect(bar.className).toContain('w-full');
    expect(bar.className).toContain('bg-warning-soft');
    expect(bar.className).toContain('text-warning-ink');
    // Theme tokens only — no hardcoded colour literals that would break light/dark parity.
    expect(article.outerHTML).not.toMatch(/#[0-9a-fA-F]{3,8}\b/u);
  });
});

describe('artifact card warning entries → onOpenAlignment', () => {
  it('routes the 「告警」 badge to onOpenAlignment with the node id', () => {
    const onOpenAlignment = vi.fn();
    const container = mount(
      runtime({ onOpenAlignment }),
      artifactEl(artifactData({ typeState: 'warning' })),
    );
    const button = buttonByText(container, '告警');
    expect(button).toBeDefined();
    act(() => button?.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    expect(onOpenAlignment).toHaveBeenCalledWith('n1');
  });

  it('keeps onOpenEdgeWarning as the fallback', () => {
    const onOpenEdgeWarning = vi.fn();
    const container = mount(
      runtime({ onOpenEdgeWarning }),
      artifactEl(artifactData({ typeState: 'warning' })),
    );
    const button = buttonByText(container, '告警');
    act(() => button?.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    expect(onOpenEdgeWarning).toHaveBeenCalledWith('n1');
  });

  it('renders a full plain-language field-gap bar on the focused artifact', () => {
    const onOpenAlignment = vi.fn();
    const container = mount(
      runtime({ onOpenAlignment }),
      artifactEl(artifactData({ typeState: 'warning', fieldFocus: focusArtifact })),
    );
    const bar = container.querySelector('[data-field-gap-warning="true"]') as HTMLButtonElement;
    expect(bar).not.toBeNull();
    const text = bar.textContent ?? '';
    expect(text).toContain('上游「抓取主页视频点赞数」新增了 videos[].link、videos[].likes 等 3 个字段');
    expect(text).toContain('产物「点赞数报告」尚未同步');
    // The card summary is clamped to two lines; the full list lives in the drawer.
    const summary = bar.querySelector('span.line-clamp-2');
    expect(summary).not.toBeNull();
    expect(summary?.className).toContain('break-words');
    act(() => bar.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    expect(onOpenAlignment).toHaveBeenCalledWith('n1');
  });
});

describe('artifact card 3A definition-stale mark', () => {
  it('renders the gentle mark on the indigo stale token only when stale', () => {
    const stale = renderStatic(runtime(), artifactEl(artifactData({ definitionStale: true })));
    expect(stale).toContain('data-definition-stale="true"');
    expect(stale).toContain('定义已更新 · 结果待刷新');
    // Issue #83 3A: indigo `--sl-stale-*`, kept distinct from the accent primary action.
    expect(stale).toContain('bg-stale-soft');
    expect(stale).toContain('text-stale-ink');
    // It is not a type warning, so the card stays valid and draws no warning badge.
    expect(stale).not.toContain('>告警<');

    const fresh = renderStatic(runtime(), artifactEl(artifactData()));
    expect(fresh).not.toContain('data-definition-stale');
    expect(fresh).not.toContain('定义已更新 · 结果待刷新');
  });
});
