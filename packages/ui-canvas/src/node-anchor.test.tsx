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
import { NODE_ANCHOR_Y } from './node-size.js';
import type { NodeRuntime } from './run-state.js';

/**
 * Connection anchors are fixed pixel offsets from a card's top edge, never a percentage of
 * its height: a run changes a card's height (a step opens its stream/actions, an artifact
 * gains its busy banner, preview or error block) and a centred handle would move with it,
 * tilting every line a tidy-up had made straight. These render the real cards in every state
 * and zoom tier and read the handle offsets out of the emitted markup.
 */

const noop = (): void => undefined;

function runtime(
  lod: LodTier,
  runtimes: Record<string, NodeRuntime> = {},
  over: Partial<CanvasRuntimeValue> = {},
): CanvasRuntimeValue {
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
    onOpenInterruption: noop,
    onOpenSettings: noop,
    onOpenEvolution: noop,
    onRestoreEvolution: noop,
    onSelectNode: noop,
    onEditArtifactType: noop,
    onEditSourceInput: noop,
    onUploadSourceAsset: async () => undefined,
    onLoadPreview: noop,
    onOpenEdgeWarning: noop,
    onCopyArtifactText: noop,
    onOpenCompareOriginal: noop,
    onRestoreOriginal: noop,
    onOpenBranchCompare: noop,
    onReplaceArtifact: noop,
    runId: 'run-1',
    lod,
    runtimes,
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
    label: '写小红书文案',
    typeState: 'valid',
    kind: 'light',
    executionTier: 'fast',
    lightMode: 'inline_prompt',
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
    label: '冷萃咖啡夏季推广文案',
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

function nodeState(state: NodeRuntime['state']): NodeRuntime {
  return {
    state,
    attempt: 1,
    awaitingApproval: state === 'waiting_approval',
    branchCandidates: [],
  };
}

function render(
  card: React.ReactElement,
  rt: CanvasRuntimeValue,
): string {
  return renderToStaticMarkup(
    React.createElement(
      ReactFlowProvider,
      null,
      React.createElement(CanvasRuntimeContext.Provider, { value: rt }, card),
    ),
  );
}

interface HandleTag {
  tag: string;
  handleId: string | null;
  top: string | null;
}

function handleTags(markup: string): HandleTag[] {
  const tags = markup.match(/<div[^>]*react-flow__handle[^>]*>/gu) ?? [];
  return tags.map((tag) => {
    const style = /style="([^"]*)"/u.exec(tag)?.[1] ?? '';
    const top = /(?:^|;)top:([^;]+)/u.exec(style)?.[1];
    return {
      tag,
      handleId: /data-handleid="([^"]*)"/u.exec(tag)?.[1] ?? null,
      top: top === undefined ? null : `top:${top}`,
    };
  });
}

function mainHandles(markup: string): HandleTag[] {
  return handleTags(markup).filter((handle) => handle.handleId === null);
}

function expectMainHandlesAnchored(markup: string): void {
  const handles = mainHandles(markup);
  expect(handles.length).toBeGreaterThanOrEqual(2);
  for (const handle of handles) {
    expect(handle.top).toBe(`top:${String(NODE_ANCHOR_Y)}px`);
    expect(handle.tag).not.toContain('top:50%');
  }
}

describe('fixed card anchors', () => {
  it('pins the step card main handles across idle, running, done, failed, aborted and approval', () => {
    const states: NodeRuntime['state'][] = [
      'queued',
      'running',
      'succeeded',
      'failed',
      'aborted',
      'waiting_approval',
    ];
    for (const state of states) {
      for (const lod of ['overview', 'standard', 'detail'] as const) {
        const markup = render(
          React.createElement(StepCard, {
            id: 's1',
            type: 'step',
            data: stepData(),
            selected: false,
            draggable: true,
            dragging: false,
            zIndex: 0,
            isConnectable: true,
            positionAbsoluteX: 0,
            positionAbsoluteY: 0,
          } as never),
          runtime(lod, { s1: nodeState(state) }),
        );
        expectMainHandlesAnchored(markup);
      }
    }
  });

  it('pins the artifact card main handles in expanded, folded, busy, failed, approval and entry forms', () => {
    const cases: Array<{ data: Partial<ArtifactFlowData>; node: NodeRuntime | undefined }> = [
      { data: {}, node: undefined },
      { data: {}, node: nodeState('running') },
      { data: {}, node: nodeState('succeeded') },
      { data: {}, node: nodeState('failed') },
      { data: {}, node: nodeState('aborted') },
      { data: { requiresApproval: true }, node: nodeState('waiting_approval') },
      { data: { entry: true }, node: undefined },
      { data: {}, node: { ...nodeState('skipped'), skipReason: 'pruned' } },
    ];
    for (const entry of cases) {
      for (const lod of ['overview', 'standard', 'detail'] as const) {
        const markup = render(
          React.createElement(ArtifactCard, {
            id: 'a1',
            type: 'artifact',
            data: artifactData(entry.data),
            selected: false,
            draggable: true,
            dragging: false,
            zIndex: 0,
            isConnectable: true,
            positionAbsoluteX: 0,
            positionAbsoluteY: 0,
          } as never),
          runtime(lod, entry.node === undefined ? {} : { a1: entry.node }),
        );
        expectMainHandlesAnchored(markup);
      }
    }
  });

  it('steps fork handles down from fixed top offsets regardless of run state or zoom tier', () => {
    const forked = stepData({
      branchOutputs: [
        { handleId: 'branch:e1', label: '审核通过', tone: 'success' },
        { handleId: 'branch:e2', label: '退回重写', tone: 'danger' },
      ],
    });
    const idle = render(
      React.createElement(StepCard, {
        id: 's1',
        type: 'step',
        data: forked,
        selected: false,
        draggable: true,
        dragging: false,
        zIndex: 0,
        isConnectable: true,
        positionAbsoluteX: 0,
        positionAbsoluteY: 0,
      } as never),
      runtime('standard'),
    );
    const running = render(
      React.createElement(StepCard, {
        id: 's1',
        type: 'step',
        data: forked,
        selected: false,
        draggable: true,
        dragging: false,
        zIndex: 0,
        isConnectable: true,
        positionAbsoluteX: 0,
        positionAbsoluteY: 0,
      } as never),
      runtime('standard', { s1: nodeState('running') }),
    );
    const overview = render(
      React.createElement(StepCard, {
        id: 's1',
        type: 'step',
        data: forked,
        selected: false,
        draggable: true,
        dragging: false,
        zIndex: 0,
        isConnectable: true,
        positionAbsoluteX: 0,
        positionAbsoluteY: 0,
      } as never),
      runtime('overview'),
    );

    for (const markup of [idle, running, overview]) {
      expectMainHandlesAnchored(markup);
      const branchHandles = handleTags(markup).filter((handle) => handle.handleId !== null);
      expect(branchHandles.map((handle) => handle.handleId)).toEqual(['branch:e1', 'branch:e2']);
      for (const handle of branchHandles) {
        expect(handle.top).toBe('top:auto');
        expect(handle.tag).not.toContain('top:50%');
      }
      // Issue #134: branch pills are in-flow rows below the header instead of absolutely
      // positioned overlays pinned to fixed top offsets.
      expect(markup).not.toContain('data-fork-handles');
      expect(markup).not.toContain('style="top:115px"');
      expect(markup).toContain('data-branch-rail="true"');
      const railStart = markup.indexOf('data-branch-rail="true"');
      const railEnd = markup.indexOf('</article>', railStart);
      const rail = markup.slice(railStart, railEnd);
      expect(rail).not.toContain('absolute');
      expect(rail).not.toMatch(/style="top:\d+px"/u);
      expect(rail.match(/h-\[26px\]/gu)?.length).toBe(2);
      // Both LOD tiers reserve the same right padding for the handle, so its x anchor
      // cannot drift when the zoom crosses the overview threshold.
      expect(markup).toContain('pr-2.5');
    }
  });

  it('reserves the tallest header (two-line title + diff badge) above the fork rail', () => {
    const branches = Array.from({ length: 4 }, (_, index) => ({
      handleId: `branch:e${String(index + 1)}`,
      label: `很长的分支条件标签第 ${String(index + 1)} 项`,
      tone: (index === 0 ? 'success' : index === 1 ? 'danger' : 'neutral') as
        | 'success'
        | 'danger'
        | 'neutral',
    }));
    const markup = render(
      React.createElement(StepCard, {
        id: 's1',
        type: 'step',
        data: stepData({
          label: '这是一个非常非常长的步骤标题用来测试两行标题与分叉分支锚点重叠问题',
          branchOutputs: branches,
        }),
        selected: false,
        draggable: true,
        dragging: false,
        zIndex: 0,
        isConnectable: true,
        positionAbsoluteX: 0,
        positionAbsoluteY: 0,
      } as never),
      runtime('standard', {}, { highlight: { ...runtime('standard').highlight, modifiedNodeIds: ['s1'] } }),
    );

    // Issue #134: the branch rail is a normal flow child after the header, so a two-line
    // title + status + diff badge can never be covered by branch pills.
    expect(markup).not.toContain('data-fork-band-spacer');
    expect(markup).not.toContain('min-height:80px');
    expect(markup).toContain('已修改');
    const statusIndex = markup.indexOf('data-step-status-line="true"');
    const diffIndex = markup.indexOf('已修改');
    const railIndex = markup.indexOf('data-branch-rail="true"');
    expect(statusIndex).toBeGreaterThan(-1);
    expect(diffIndex).toBeGreaterThan(statusIndex);
    expect(railIndex).toBeGreaterThan(diffIndex);
    const rail = markup.slice(railIndex, markup.indexOf('</article>', railIndex));
    expect(rail).not.toContain('absolute');
    expect(rail).not.toMatch(/style="top:\d+px"/u);
    // Long branch labels stay one line inside the 26px row and truncate instead of widening
    // the card or pushing the handle outside the rail.
    expect(rail.match(/h-\[26px\]/gu)?.length).toBe(branches.length);
    expect(rail).toContain('max-w-full');
    expect(rail).toContain('whitespace-nowrap');
    expect(rail).toContain('truncate');
    expect(rail).toContain('min-w-0');
  });

  it('keeps main handles in a borderless wrapper outside the bordered article', () => {
    const step = render(
      React.createElement(StepCard, {
        id: 's1',
        type: 'step',
        data: stepData(),
        selected: true,
        draggable: true,
        dragging: false,
        zIndex: 0,
        isConnectable: true,
        positionAbsoluteX: 0,
        positionAbsoluteY: 0,
      } as never),
      runtime('standard'),
    );
    const artifact = render(
      React.createElement(ArtifactCard, {
        id: 'a1',
        type: 'artifact',
        data: artifactData(),
        selected: true,
        draggable: true,
        dragging: false,
        zIndex: 0,
        isConnectable: true,
        positionAbsoluteX: 0,
        positionAbsoluteY: 0,
      } as never),
      runtime('standard'),
    );
    const folded = render(
      React.createElement(ArtifactCard, {
        id: 'a1',
        type: 'artifact',
        data: artifactData(),
        selected: false,
        draggable: true,
        dragging: false,
        zIndex: 0,
        isConnectable: true,
        positionAbsoluteX: 0,
        positionAbsoluteY: 0,
      } as never),
      runtime('standard', { a1: { ...nodeState('skipped'), skipReason: 'pruned' } }),
    );

    for (const markup of [step, artifact, folded]) {
      expect(markup.startsWith('<div class="relative">')).toBe(true);
      const articleEnd = markup.lastIndexOf('</article>');
      expect(articleEnd).toBeGreaterThan(0);
      for (const handle of mainHandles(markup)) {
        expect(markup.indexOf(handle.tag)).toBeGreaterThan(articleEnd);
        expect(handle.top).toBe(`top:${String(NODE_ANCHOR_Y)}px`);
      }
    }
  });

  it('keeps the fixed top anchor when a port hint adds the connection box shadow', () => {
    const step = render(
      React.createElement(StepCard, {
        id: 's1',
        type: 'step',
        data: stepData({ portHint: 'valid' }),
        selected: false,
        draggable: true,
        dragging: false,
        zIndex: 0,
        isConnectable: true,
        positionAbsoluteX: 0,
        positionAbsoluteY: 0,
      } as never),
      runtime('standard'),
    );
    const artifact = render(
      React.createElement(ArtifactCard, {
        id: 'a1',
        type: 'artifact',
        data: artifactData({ portHint: 'warning' }),
        selected: false,
        draggable: true,
        dragging: false,
        zIndex: 0,
        isConnectable: true,
        positionAbsoluteX: 0,
        positionAbsoluteY: 0,
      } as never),
      runtime('standard'),
    );
    for (const markup of [step, artifact]) {
      expectMainHandlesAnchored(markup);
      expect(markup).toContain('box-shadow:0 0 0 3px var(--sl-success-soft)');
    }
  });
});
