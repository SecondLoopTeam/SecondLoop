// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { ReactFlowProvider } from '@xyflow/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CanvasRuntimeContext } from './canvas-context.js';
import type { CanvasRuntimeValue } from './canvas-context.js';
import { StepCard } from './StepCard.js';
import type { StepFlowData } from './graph-to-flow.js';
import type { NodeRuntime } from './run-state.js';

/**
 * Issue #95 WP5 · S7b — the failed-step card's diagnosis entry.
 *
 * The 「按本次报错 AI 诊断修复」 entry appears only on a `skill` step whose failure is not
 * `external`; an external failure shows a retry-only prompt with no AI entry; light/mcp steps
 * never show the entry. The `awaiting_input` badge renders amber「待你选择」.
 */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const noop = (): void => undefined;
const mounted: Array<{ unmount(): void }> = [];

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
    runStatus: 'failed',
    lod: 'standard',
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
    label: '抓取商品详情',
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

function failedNode(failureClass: NodeRuntime['failureClass']): NodeRuntime {
  return {
    state: 'failed',
    attempt: 1,
    error: '技能脚本语法错误：unexpected indentation',
    awaitingApproval: false,
    branchCandidates: [],
    ...(failureClass === undefined ? {} : { failureClass }),
  };
}

function mount(rt: CanvasRuntimeValue, data: StepFlowData = stepData()): HTMLDivElement {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(
      React.createElement(
        ReactFlowProvider,
        null,
        React.createElement(
          CanvasRuntimeContext.Provider,
          { value: rt },
          React.createElement(StepCard, { id: 's1', data, selected: false } as never),
        ),
      ),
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

function staticRender(rt: CanvasRuntimeValue, data: StepFlowData = stepData()): string {
  return renderToStaticMarkup(
    React.createElement(
      ReactFlowProvider,
      null,
      React.createElement(
        CanvasRuntimeContext.Provider,
        { value: rt },
        React.createElement(StepCard, { id: 's1', data, selected: false } as never),
      ),
    ),
  );
}

afterEach(() => {
  for (const item of mounted.splice(0)) item.unmount();
  document.body.innerHTML = '';
});

describe('StepCard — Issue #95 diagnose entry', () => {
  it('shows the AI diagnose entry on a skill failure and calls onDiagnoseFailure(nodeId)', () => {
    const onDiagnoseFailure = vi.fn();
    const container = mount(
      runtime({ onDiagnoseFailure, runtimes: { s1: failedNode('skill') } }),
    );
    const button = container.querySelector('[data-step-diagnose="true"]') as HTMLButtonElement | null;
    expect(button).not.toBeNull();
    expect(button?.textContent).toContain('按本次报错 AI 诊断修复');
    act(() => button?.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    expect(onDiagnoseFailure).toHaveBeenCalledWith('s1');
    // No external prompt on a skill failure.
    expect(container.querySelector('[data-step-external-failure="true"]')).toBeNull();
  });

  it('hides the AI diagnose entry for an external failure and shows a retry-only prompt', () => {
    const onDiagnoseFailure = vi.fn();
    const container = mount(
      runtime({ onDiagnoseFailure, runtimes: { s1: failedNode('external') } }),
    );
    expect(container.querySelector('[data-step-diagnose="true"]')).toBeNull();
    const external = container.querySelector('[data-step-external-failure="true"]');
    expect(external).not.toBeNull();
    expect(external?.textContent).toContain('外部故障');
    // Retry still available.
    expect(container.textContent).toContain('仅重试此步');
  });

  it('never shows the diagnose entry on a light step even when the failure is not external', () => {
    const onDiagnoseFailure = vi.fn();
    const html = staticRender(
      runtime({ onDiagnoseFailure, runtimes: { s1: failedNode('skill') } }),
      stepData({ kind: 'light' }),
    );
    expect(html).not.toContain('data-step-diagnose="true"');
    expect(html).not.toContain('按本次报错 AI 诊断修复');
  });

  it('hides the diagnose and rerun entries on a read-only snapshot (Issue #122 P0-1)', () => {
    const onDiagnoseFailure = vi.fn();
    const container = mount(
      runtime({ onDiagnoseFailure, readOnly: true, runtimes: { s1: failedNode('skill') } }),
    );
    expect(container.querySelector('[data-step-diagnose="true"]')).toBeNull();
    expect(container.textContent).not.toContain('按本次报错 AI 诊断修复');
    // The floating/detailed rerun actions are withheld while read-only.
    expect(container.textContent).not.toContain('仅重试此步');
    expect(container.textContent).not.toContain('重跑下游');
  });

  it('does not render the entry when the failure class is unknown but the kind is mcp', () => {
    const onDiagnoseFailure = vi.fn();
    const html = staticRender(
      runtime({ onDiagnoseFailure, runtimes: { s1: failedNode('unknown') } }),
      stepData({ kind: 'mcp' }),
    );
    expect(html).not.toContain('data-step-diagnose="true"');
  });
});

describe('StepCard — Issue #95 awaiting_input badge', () => {
  it('renders the amber「待你选择」 badge without touching the run-state ring/ground', () => {
    const html = staticRender(
      runtime({
        runtimes: { s1: failedNode('skill') },
        aiEditByNode: { s1: { state: 'awaiting', round: 1, taskId: 't1' } },
      }),
    );
    expect(html).toContain('data-ai-edit-badge="awaiting"');
    expect(html).toContain('待你选择');
    // Amber warning tone token, never a hard-coded hex.
    expect(html).toContain('bg-warning-soft');
  });
});
