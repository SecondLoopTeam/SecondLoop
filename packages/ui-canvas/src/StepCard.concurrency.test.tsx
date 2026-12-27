// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { ReactFlowProvider } from '@xyflow/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ArtifactNode, BipartiteEdge, GraphIR, StepNode } from '@secondloop/core';
import { StepCard } from './StepCard.js';
import { CanvasRuntimeContext } from './canvas-context.js';
import type { CanvasRuntimeValue } from './canvas-context.js';
import {
  ConcurrencyBadgeContext,
  deriveNodeConcurrencyBadges,
} from './ConcurrencyOverlay.js';
import type { ConcurrencyBadgeContextValue } from './ConcurrencyOverlay.js';
import type { StepFlowData } from './graph-to-flow.js';
import { estimateNodeSize, STEP_NODE_SIZE } from './node-size.js';
import type { GraphNode } from '@secondloop/core';

/**
 * The per-item concurrency progress line and the embedded ×N badge live inside the step
 * card they belong to (Issue #126).
 *
 * As a floating box / corner blob they collided with the floating hover toolbar and the
 * card's y=24 ports. Contained here, the card grows — and `estimateNodeSize` reserves the
 * same growth so the layout does not place a neighbour where the progress line will land.
 */

const noop = (): void => undefined;

interface RuntimeOptions {
  nodeItems?: CanvasRuntimeValue['nodeItems'];
  plannedTotalsByNode?: CanvasRuntimeValue['plannedTotalsByNode'];
  graph?: GraphIR;
  readOnly?: boolean;
  onSelectNode?: (nodeId: string | null) => void;
}

function runtime(options: RuntimeOptions = {}): CanvasRuntimeValue {
  return {
    onRerun: noop,
    onAbort: noop,
    onSteer: noop,
    onDecision: noop,
    onOpenTrace: noop,
    onOpenAgent: noop,
    onOpenReview: noop,
    onOpenLogin: noop,
    onOpenLiveWatch: noop,
    onOpenStalled: noop,
    onSelectNode: options.onSelectNode ?? noop,
    onEditArtifactType: noop,
    onEditSourceInput: noop,
    onUploadSourceAsset: async () => undefined,
    onLoadPreview: noop,
    runId: 'run-1',
    lod: 'detail',
    runtimes: { n1: { state: 'succeeded', attempt: 1, branchCandidates: [] } },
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
    ...(options.graph === undefined ? {} : { graph: options.graph }),
    ...(options.nodeItems === undefined ? {} : { nodeItems: options.nodeItems }),
    ...(options.plannedTotalsByNode === undefined
      ? {}
      : { plannedTotalsByNode: options.plannedTotalsByNode }),
    ...(options.readOnly === undefined ? {} : { readOnly: options.readOnly }),
  } as unknown as CanvasRuntimeValue;
}

const artifactNode = (id: string, label: string): ArtifactNode => ({
  id,
  nodeType: 'artifact',
  label,
  dataType: { media: 'video', cardinality: 'list' },
});

const stepNode = (id: string, label: string): StepNode => ({
  id,
  nodeType: 'step',
  label,
  kind: 'light',
  executionTier: 'fast',
  lightSpec: { mode: 'inline_prompt', prompt: 'x' },
  inputs: [],
  outputs: [],
  config: {},
});

const edgeOf = (
  over: Partial<BipartiteEdge> & Pick<BipartiteEdge, 'id' | 'source' | 'target'>,
): BipartiteEdge => ({ direction: 'artifact_to_step', slot: 'in', kind: 'data', ...over });

function concurrencyGraph(lineageInherit = false): GraphIR {
  return {
    graphId: 'g',
    version: 1,
    blackboardSchemaVersion: 1,
    nodes: [artifactNode('src-list', '20个视频'), stepNode('n1', '抓评论'), artifactNode('out-1', '20份评论')],
    edges: [
      edgeOf({ id: 'e-fan', source: 'src-list', target: 'n1', fanout: 'element', lineageInherit }),
      edgeOf({ id: 'e-out', source: 'n1', target: 'out-1', direction: 'step_to_artifact', slot: 'out' }),
    ],
  };
}

function stepData(): StepFlowData {
  return {
    nodeType: 'step',
    label: '抓评论',
    typeState: 'valid',
    kind: 'skill',
    executionTier: 'agentic',
    budget: { maxTokens: 1 },
    inputPorts: [],
    outputPorts: [],
    branchOutputs: [],
    ghost: false,
  };
}

function render(rt: CanvasRuntimeValue): string {
  const data = stepData();
  return renderToStaticMarkup(
    React.createElement(
      ReactFlowProvider,
      null,
      React.createElement(
        CanvasRuntimeContext.Provider,
        { value: rt },
        React.createElement(StepCard, { id: 'n1', data, selected: false } as never),
      ),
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

function badgeContext(
  rt: CanvasRuntimeValue,
  callbacks: { onOpenConcurrency?: (stepId: string) => void; onHoverLane?: (laneId: string | null) => void } = {},
): ConcurrencyBadgeContextValue {
  return {
    badgesByNode: deriveNodeConcurrencyBadges(rt.graph ?? concurrencyGraph(), rt.nodeItems),
    readOnly: rt.readOnly === true,
    ...(callbacks.onOpenConcurrency === undefined
      ? {}
      : { onOpenConcurrency: callbacks.onOpenConcurrency }),
    ...(callbacks.onHoverLane === undefined ? {} : { onHoverLane: callbacks.onHoverLane }),
  };
}

async function mount(
  element: React.ReactElement,
  rt: CanvasRuntimeValue,
  context?: ConcurrencyBadgeContextValue,
): Promise<HTMLDivElement> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  mountedRoots.push(root);
  const card = context === undefined ? element : (
    <ConcurrencyBadgeContext.Provider value={context}>{element}</ConcurrencyBadgeContext.Provider>
  );
  await act(async () => {
    root.render(
      <ReactFlowProvider>
        <CanvasRuntimeContext.Provider value={rt}>{card}</CanvasRuntimeContext.Provider>
      </ReactFlowProvider>,
    );
  });
  return container;
}

describe('StepCard in-card concurrency progress', () => {
  it('draws the aggregate progress bar, embedded ×count badge and counts inside the card', () => {
    const html = render(
      runtime({
        graph: concurrencyGraph(),
        plannedTotalsByNode: { n1: 20 },
        nodeItems: {
          n1: [
            ...Array.from({ length: 13 }, () => ({ state: 'approved' })),
            ...Array.from({ length: 4 }, () => ({ state: 'running' })),
            ...Array.from({ length: 2 }, () => ({ state: 'failed' })),
            { state: 'takeover' },
          ],
        },
      }),
    );
    expect(html).toContain('data-concurrency-progress="n1"');
    expect(html).toContain('data-concurrency-progress-total="20"');
    // The visible row is a compact single-line summary; the full five-count breakdown lives
    // in its hover title.
    expect(html).toContain('data-concurrency-summary="true"');
    expect(html).toContain('>完成 13/20 · 运行 4<');
    expect(html).toContain('title="共20 · 等待中0 · 排队等浏览器0 · 运行中4 · 待确认1 · 已完成13 · 失败2 · 已跳过0"');
    // Exception chips appear only when there is something to act on.
    expect(html).toContain('data-concurrency-alert="failed"');
    expect(html).toContain('>失败 2<');
    expect(html).toContain('data-concurrency-alert="takeover"');
    expect(html).toContain('>待确认 1<');
    // Segments are percentages of the total, drawn inside the card.
    expect(html).toContain('width:65%');
    // The ×<count> badge now rides the progress summary row, with failure/takeover dots.
    expect(html).toMatch(/data-concurrency-progress="n1"[\s\S]*?data-fanout-badge="×20"/u);
    expect(html).toContain('data-fanout-badge-mode="runtime"');
    expect(html).toContain('data-fanout-badge-alert="failed"');
    expect(html).toContain('data-fanout-badge-dot="failed"');
  });

  it('keeps the main summary shrink-0 and moves double alerts to their own micro-row beside ×20', () => {
    const html = render(
      runtime({
        graph: concurrencyGraph(),
        plannedTotalsByNode: { n1: 20 },
        nodeItems: {
          n1: [
            ...Array.from({ length: 13 }, () => ({ state: 'approved' })),
            ...Array.from({ length: 4 }, () => ({ state: 'running' })),
            ...Array.from({ length: 2 }, () => ({ state: 'failed' })),
            { state: 'takeover' },
          ],
        },
      }),
    );
    const summaryTag = /<p[^>]*data-concurrency-summary="true"[^>]*>/u.exec(html)?.[0] ?? '';
    expect(summaryTag).toContain('shrink-0');
    expect(summaryTag).toContain('whitespace-nowrap');
    expect(summaryTag).not.toContain('truncate');
    expect(html).toContain('>完成 13/20 · 运行 4<');

    // Summary + ×20 stay together in the primary row; the two exception chips occupy their
    // own row so they can never squeeze the summary below readability.
    const summaryRow =
      /data-concurrency-summary-row="true"[\s\S]*?data-concurrency-alerts="true"/u.exec(html)?.[0] ??
      '';
    expect(summaryRow).toContain('data-concurrency-summary="true"');
    expect(summaryRow).toContain('data-fanout-badge="×20"');
    expect(summaryRow).not.toContain('data-concurrency-alert=');

    const alertsRow =
      /data-concurrency-alerts="true"[\s\S]*?<\/div>/u.exec(html)?.[0] ?? '';
    expect(alertsRow).toContain('>失败 2<');
    expect(alertsRow).toContain('>待确认 1<');
  });

  it('shows a completed compact summary and zero failure/takeover noise when all items passed', () => {
    const html = render(
      runtime({
        graph: concurrencyGraph(),
        plannedTotalsByNode: { n1: 1 },
        nodeItems: { n1: [{ state: 'approved' }] },
      }),
    );
    expect(html).toContain('>已完成 1/1<');
    expect(html).toContain('title="共1 · 等待中0 · 排队等浏览器0 · 运行中0 · 待确认0 · 已完成1 · 失败0 · 已跳过0"');
    expect(html).not.toContain('data-concurrency-alert');
    expect(html).not.toContain('>失败 0<');
    expect(html).not.toContain('>待确认 0<');
  });

  it('renders no progress line for a step without items', () => {
    const html = render(runtime({ graph: concurrencyGraph() }));
    expect(html).not.toContain('data-concurrency-progress');
  });

  it('hides the percentage bar and shows absolute counts when the plan is unknown', () => {
    const html = render(
      runtime({
        graph: concurrencyGraph(),
        nodeItems: { n1: [{ state: 'approved' }, { state: 'running' }] },
      }),
    );
    // No plan => uncertain strip, never a row-derived percentage bar.
    expect(html).toContain('data-concurrency-progress-uncertain="true"');
    expect(html).not.toContain('h-full bg-success');
    expect(html).not.toContain('h-full bg-accent-solid');
    expect(html).toContain('运行中 1 条');
  });
});

describe('StepCard embedded concurrency badge', () => {
  it('renders a design-mode ×N badge in the status row, never the source list', () => {
    const html = render(runtime({ graph: concurrencyGraph() }));
    expect(html).toMatch(/data-step-status-line="true"[\s\S]*?data-fanout-badge="×N"/u);
    expect(html).toContain('data-fanout-badge-mode="design"');
    expect(html).toContain('data-fanout-badge-lane="lane:e-fan"');
    expect(html).toContain('data-fanout-badge-kind="independent"');
    expect(html).toContain('title="打开批量审校台"');
    expect(html).not.toContain('data-fanout-badge-alert');
    expect(html).not.toContain('data-fanout-badge-dot');
  });

  it('uses the same-source kind when the fan-out inherits lineage', () => {
    const html = render(runtime({ graph: concurrencyGraph(true) }));
    expect(html).toContain('data-fanout-badge-kind="same-source"');
  });

  it('surfaces a takeover dot when a runtime item is waiting for the operator', () => {
    const html = render(
      runtime({
        graph: concurrencyGraph(),
        plannedTotalsByNode: { n1: 3 },
        nodeItems: {
          n1: [
            { state: 'approved' },
            { state: 'takeover' },
            { state: 'takeover' },
          ],
        },
      }),
    );
    expect(html).toContain('data-fanout-badge="×3"');
    expect(html).toContain('data-fanout-badge-mode="runtime"');
    expect(html).toContain('data-fanout-badge-alert="takeover"');
    expect(html).toContain('data-fanout-badge-dot="takeover"');
  });

  it('click opens the concurrency console without selecting the card', async () => {
    const onOpenConcurrency = vi.fn();
    const onHoverLane = vi.fn();
    const onSelectNode = vi.fn();
    const outerClick = vi.fn();
    const rt = runtime({ graph: concurrencyGraph(), onSelectNode });
    const container = await mount(
      <div onClick={outerClick}>
        {React.createElement(StepCard, { id: 'n1', data: stepData(), selected: false } as never)}
      </div>,
      rt,
      badgeContext(rt, { onOpenConcurrency, onHoverLane }),
    );
    const badge = container.querySelector<HTMLButtonElement>('[data-fanout-badge]');
    expect(badge).not.toBeNull();
    await act(async () => {
      badge?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(onOpenConcurrency).toHaveBeenCalledWith('n1');
    expect(onSelectNode).not.toHaveBeenCalled();
    // The badge stops the bubble so the card's selection click never fires.
    expect(outerClick).not.toHaveBeenCalled();
  });

  it('hovering the badge lights its lineage family through onHoverLane', async () => {
    const onOpenConcurrency = vi.fn();
    const onHoverLane = vi.fn();
    const rt = runtime({ graph: concurrencyGraph() });
    const container = await mount(
      React.createElement(StepCard, { id: 'n1', data: stepData(), selected: false } as never),
      rt,
      badgeContext(rt, { onOpenConcurrency, onHoverLane }),
    );
    const badge = container.querySelector<HTMLButtonElement>('[data-fanout-badge]');
    expect(badge).not.toBeNull();
    await act(async () => {
      badge?.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    });
    expect(onHoverLane).toHaveBeenCalledWith('lane:e-fan');
    onHoverLane.mockClear();
    await act(async () => {
      badge?.dispatchEvent(new MouseEvent('mouseout', { bubbles: true }));
    });
    expect(onHoverLane).toHaveBeenCalledWith(null);
  });
});

describe('node size reserves the in-card progress line', () => {
  const node = {
    id: 'n1',
    nodeType: 'step',
    label: '抓评论',
    kind: 'light',
    executionTier: 'fast',
    lightSpec: { mode: 'inline_prompt', prompt: 'x' },
    inputs: [],
    outputs: [],
    config: {},
  } as unknown as GraphNode;

  it('adds the progress line height to the idle estimate', () => {
    const idle = estimateNodeSize(node, { state: 'succeeded' });
    const withProgress = estimateNodeSize(node, { state: 'succeeded', itemProgress: true });
    expect(idle.width).toBe(STEP_NODE_SIZE.width);
    expect(withProgress.height).toBeGreaterThan(idle.height);
  });

  it('adds it on top of the running box as well', () => {
    const running = estimateNodeSize(node, { state: 'running' });
    const runningWithProgress = estimateNodeSize(node, { state: 'running', itemProgress: true });
    expect(runningWithProgress.height - running.height).toBeGreaterThan(0);
  });
});


describe('StepCard browser queue merge by itemKey (Issue #159 R1)', () => {
  it('merges SSE waiting over GET running without double-counting, and acquired clears stale GET wait', () => {
    const base = runtime({
      graph: concurrencyGraph(),
      plannedTotalsByNode: { n1: 2 },
      nodeItems: {
        n1: [
          { itemKey: 'e1', state: 'running' },
          { itemKey: 'e2', state: 'queued' },
        ],
      } as never,
    });
    const rt = {
      ...base,
      runtimes: { n1: { state: 'running', attempt: 1, branchCandidates: [] } },
      streams: {
        n1: {
          attempt: 1,
          text: '',
          tools: [],
          waiting: false,
          lastSeq: 0,
          fromCache: false,
          edited: false,
          itemBrowserQueue: { e1: { waiting: true, waitingAhead: 1 }, e2: { waiting: false } },
        },
      },
    } as unknown as CanvasRuntimeValue;
    const html = render(rt);
    expect(html).toContain('data-concurrency-summary="true"');
    expect(html).toContain('>排队等浏览器 1/2<');
    expect(html).not.toContain('>运行中 1/2<');

    const acquired = {
      ...rt,
      streams: {
        n1: {
          ...rt.streams.n1!,
          itemBrowserQueue: { e1: { waiting: false }, e2: { waiting: false } },
        },
      },
    } as unknown as CanvasRuntimeValue;
    const acquiredHtml = render(acquired);
    expect(acquiredHtml).toContain('>运行中 1/2<');
    expect(acquiredHtml).toContain('title="共2 · 等待中1 · 排队等浏览器0 · 运行中1 · 待确认0 · 已完成0 · 失败0 · 已跳过0"');
  });

  it('shows node-level queue as status only and never renders a 1/0 fraction when total is unknown', () => {
    const base = runtime({ graph: concurrencyGraph(), nodeItems: {} });
    const nodeOnly = {
      ...base,
      runtimes: { n1: { state: 'running', attempt: 1, branchCandidates: [] } },
      streams: {
        n1: {
          attempt: 1,
          text: '',
          tools: [],
          waiting: false,
          lastSeq: 0,
          fromCache: false,
          edited: false,
          browserWaiting: true,
        },
      },
    } as unknown as CanvasRuntimeValue;
    const nodeHtml = render(nodeOnly);
    expect(nodeHtml).not.toContain('1/0');
    expect(nodeHtml).not.toContain('data-concurrency-progress="n1"');
    expect(nodeHtml).toContain('排队等浏览器');

    const itemOnly = {
      ...base,
      runtimes: { n1: { state: 'running', attempt: 1, branchCandidates: [] } },
      streams: {
        n1: {
          attempt: 1,
          text: '',
          tools: [],
          waiting: false,
          lastSeq: 0,
          fromCache: false,
          edited: false,
          itemBrowserQueue: { e1: { waiting: true } },
        },
      },
    } as unknown as CanvasRuntimeValue;
    const itemHtml = render(itemOnly);
    expect(itemHtml).not.toContain('1/0');
    expect(itemHtml).toContain('>排队等浏览器<');
  });
});


describe('plannedTotal in the step card (issue #167)', () => {
  it('uses the planned total for the summary, bar total and ×N badge when rows lag behind', () => {
    const html = render(
      runtime({
        graph: concurrencyGraph(),
        nodeItems: {
          n1: [
            { state: 'approved' },
            { state: 'running' },
          ],
        },
        plannedTotalsByNode: { n1: 5 },
      }),
    );
    expect(html).toContain('data-concurrency-progress-total="5"');
    expect(html).toContain('>完成 1/5 · 运行 1<');
    expect(html).toContain('data-fanout-badge="×5"');
    // The waiting remainder is counted from plannedTotal - rows.
    expect(html).toContain('title="共5 · 等待中3 · 排队等浏览器0 · 运行中1 · 待确认0 · 已完成1 · 失败0 · 已跳过0"');
  });
});
