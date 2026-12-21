import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ReactFlowProvider } from '@xyflow/react';
import { describe, expect, it } from 'vitest';
import { StepCard } from './StepCard.js';
import { CanvasRuntimeContext } from './canvas-context.js';
import type { CanvasRuntimeValue } from './canvas-context.js';
import type { StepFlowData } from './graph-to-flow.js';
import { estimateNodeSize, STEP_NODE_SIZE } from './node-size.js';
import type { GraphNode } from '@secondloop/core';

/**
 * The per-item concurrency progress line lives inside the step card it belongs to.
 *
 * As a floating box under the card it was 190px+ wide and painted straight across the
 * artifact card beside it, which is what the audit caught. Contained here, the card grows —
 * and `estimateNodeSize` reserves the same growth so the layout does not place a neighbour
 * where the progress line will land.
 */

const noop = (): void => undefined;

function runtime(items?: CanvasRuntimeValue['nodeItems']): CanvasRuntimeValue {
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
    onSelectNode: noop,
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
    ...(items === undefined ? {} : { nodeItems: items }),
  } as unknown as CanvasRuntimeValue;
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

describe('StepCard in-card concurrency progress', () => {
  it('draws the aggregate progress bar and counts inside the card', () => {
    const html = render(
      runtime({
        n1: [
          ...Array.from({ length: 13 }, () => ({ state: 'approved' })),
          ...Array.from({ length: 4 }, () => ({ state: 'running' })),
          ...Array.from({ length: 2 }, () => ({ state: 'failed' })),
          { state: 'takeover' },
        ],
      }),
    );
    expect(html).toContain('data-concurrency-progress="n1"');
    expect(html).toContain('data-concurrency-progress-total="20"');
    expect(html).toContain('共20 · 进行中4 · 成功13 · 失败2 · 待接管1');
    // Segments are percentages of the total, drawn inside the card.
    expect(html).toContain('width:65%');
  });

  it('renders no progress line for a step without items', () => {
    const html = render(runtime());
    expect(html).not.toContain('data-concurrency-progress');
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