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
import type { LodTier } from './lod.js';

/**
 * The WP2B canvas entries on a step card (Issue #82):
 * - the floating bar 「AI 修改」 opens the step-edit drawer;
 * - the four-state badge renders in subtitle/corner without touching the run-state ring;
 * - 「只改本次结果」 appears for queued/running/waiting_approval and rides onRuntimeSteer;
 * - a read-only snapshot hides the AI-edit entries.
 */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const noop = (): void => undefined;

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
    runStatus: 'succeeded',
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

const mounted: Array<{ unmount(): void }> = [];
afterEach(() => {
  for (const item of mounted.splice(0)) item.unmount();
  document.body.innerHTML = '';
});

function mount(rt: CanvasRuntimeValue): HTMLDivElement {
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
          React.createElement(StepCard, { id: 's1', data: stepData(), selected: false } as never),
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

function staticRender(rt: CanvasRuntimeValue): string {
  return renderToStaticMarkup(
    React.createElement(
      ReactFlowProvider,
      null,
      React.createElement(
        CanvasRuntimeContext.Provider,
        { value: rt },
        React.createElement(StepCard, { id: 's1', data: stepData(), selected: false } as never),
      ),
    ),
  );
}

function buttonByText(container: HTMLElement, text: string): HTMLButtonElement | undefined {
  return Array.from(container.querySelectorAll('button')).find(
    (candidate) => (candidate.textContent ?? '').trim() === text,
  );
}

describe('step card AI-edit floating entry', () => {
  it('draws 「AI 修改」 in the floating bar and opens the step edit drawer on click', () => {
    const onOpenAgent = vi.fn();
    const container = mount(runtime({ onOpenAgent }));
    const button = buttonByText(container, 'AI 修改');
    expect(button).toBeDefined();
    act(() => button?.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    expect(onOpenAgent).toHaveBeenCalledWith('s1');
  });

  it('hides the AI-edit floating button on a read-only snapshot', () => {
    const html = staticRender(runtime({ readOnly: true }));
    expect(html).not.toContain('>AI 修改<');
  });
});

describe('step card AI-edit badge (four states)', () => {
  it('renders each state with its own tone and never a percentage', () => {
    const editing = staticRender(
      runtime({ aiEditByNode: { s1: { state: 'editing', round: 1, taskId: 't1' } } }),
    );
    expect(editing).toContain('data-ai-edit-badge="editing"');
    expect(editing).toContain('AI 修改中');

    const repairing = staticRender(
      runtime({ aiEditByNode: { s1: { state: 'repairing', round: 2, taskId: 't1' } } }),
    );
    expect(repairing).toContain('data-ai-edit-badge="repairing"');
    expect(repairing).toContain('修复中 · 第 2 轮');

    const ready = staticRender(
      runtime({ aiEditByNode: { s1: { state: 'ready', round: 1, taskId: 't1' } } }),
    );
    expect(ready).toContain('data-ai-edit-badge="ready"');
    expect(ready).toContain('修改待确认');
    // Highlighted state uses the accessible solid accent, not a literal grey.
    expect(ready).toContain('bg-accent-solid');

    const incomplete = staticRender(
      runtime({ aiEditByNode: { s1: { state: 'incomplete', round: 1, taskId: 't1' } } }),
    );
    expect(incomplete).toContain('data-ai-edit-badge="incomplete"');
    expect(incomplete).toContain('修改未完成');
  });

  it('coexists with a running state without repainting the run-state ring', () => {
    const html = staticRender(
      runtime({
        runStatus: 'running',
        runtimes: { s1: { state: 'running', attempt: 1, awaitingApproval: false, branchCandidates: [] } },
        aiEditByNode: { s1: { state: 'editing', round: 1, taskId: 't1' } },
      }),
    );
    // Run state keeps its ring; the AI badge is a chip beside it.
    expect(html).toContain('ring-2 ring-accent');
    expect(html).toContain('运行中');
    expect(html).toContain('AI 修改中');
  });

  it('clicking a badge opens the step edit drawer', () => {
    const onOpenAgent = vi.fn();
    const container = mount(
      runtime({ onOpenAgent, aiEditByNode: { s1: { state: 'ready', round: 1, taskId: 't1' } } }),
    );
    const badge = container.querySelector('[data-ai-edit-badge="ready"]') as HTMLButtonElement;
    expect(badge).not.toBeNull();
    act(() => badge.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    expect(onOpenAgent).toHaveBeenCalledWith('s1');
  });
});

describe('step card 临时纠偏 (runtime steering)', () => {
  it('is absent from the card body and toolbar when no run is active', () => {
    const html = staticRender(runtime({ onRuntimeSteer: noop, runStatus: 'succeeded' }));
    expect(html).not.toContain('data-runtime-steer="true"');
    expect(html).not.toContain('>临时纠偏<');
    expect(html).not.toContain('只改本次结果（临时纠偏）');
  });

  it('exposes 临时纠偏 in the floating toolbar for queued / running / waiting_approval', () => {
    for (const status of ['queued', 'running', 'waiting_approval'] as const) {
      const html = staticRender(runtime({ onRuntimeSteer: noop, runStatus: status }));
      expect(html).toContain('data-toolbar-action="steer"');
      expect(html).toContain('>临时纠偏<');
      expect(html).toContain('title="仅影响本次运行，不修改流程模板"');
      // The long inline explanation and form are gone from the card body until clicked.
      expect(html).not.toContain('data-runtime-steer="true"');
      expect(html).not.toContain('只改本次结果（临时纠偏）');
      expect(html).not.toContain('仅影响本次运行，不修改流程模板</p>');
      if (status === 'waiting_approval') {
        expect(html).toContain('该步骤待审批，纠偏将在其继续执行时生效');
      } else {
        expect(html).not.toContain('该步骤待审批，纠偏将在其继续执行时生效');
      }
    }
  });

  it('shows the approval-state hint inside the opened steering panel', async () => {
    const onRuntimeSteer = vi.fn();
    const container = mount(runtime({ onRuntimeSteer, runStatus: 'waiting_approval' }));
    const open = buttonByText(container, '临时纠偏');
    expect(open).toBeDefined();
    act(() => open?.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    const panel = container.querySelector('[data-runtime-steer="true"]');
    expect(panel).not.toBeNull();
    expect(panel?.textContent).toContain('该步骤待审批，纠偏将在其继续执行时生效');
  });

  it('lets the steering panel close via toggle, close button and Escape, and keeps hint text wrapping', () => {
    const onRuntimeSteer = vi.fn();
    const container = mount(runtime({ onRuntimeSteer, runStatus: 'running' }));
    const open = buttonByText(container, '临时纠偏');
    expect(open).toBeDefined();

    // Toggle open, then toggle closed from the same toolbar button.
    act(() => open?.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    const panel = container.querySelector<HTMLElement>('[data-runtime-steer="true"]');
    expect(panel).not.toBeNull();
    expect(panel?.className).toContain('whitespace-normal');
    const hint = panel?.querySelector<HTMLElement>('[data-runtime-steer-hint="true"]');
    expect(hint?.className).toContain('whitespace-normal');
    expect(hint?.className).toContain('break-words');
    expect(hint?.textContent).toContain('仅影响本次运行，不修改流程模板');
    act(() => open?.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    expect(container.querySelector('[data-runtime-steer="true"]')).toBeNull();

    // Explicit 关闭 button exits the panel.
    act(() => open?.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    expect(container.querySelector('[data-runtime-steer="true"]')).not.toBeNull();
    const close = container.querySelector<HTMLButtonElement>('button[aria-label="关闭临时纠偏"]');
    expect(close).not.toBeNull();
    act(() => close?.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    expect(container.querySelector('[data-runtime-steer="true"]')).toBeNull();

    // Escape exits the panel too.
    act(() => open?.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    expect(container.querySelector('[data-runtime-steer="true"]')).not.toBeNull();
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    });
    expect(container.querySelector('[data-runtime-steer="true"]')).toBeNull();
  });

  it('keeps the active-run toolbar to three buttons with AI 修改 inside 更多', () => {
    const html = staticRender(runtime({ onRuntimeSteer: noop, runStatus: 'running' }));
    expect(html).toContain('data-toolbar-action="steer"');
    expect(html).toContain('data-toolbar-action="details"');
    expect(html).toContain('data-card-more-trigger="s1"');
    expect(html).not.toContain('>AI 修改<');
  });

  it('sends the typed correction through onRuntimeSteer from the floating toolbar', () => {
    const onRuntimeSteer = vi.fn();
    const container = mount(runtime({ onRuntimeSteer, runStatus: 'running' }));
    const open = buttonByText(container, '临时纠偏');
    expect(open).toBeDefined();
    expect(open?.getAttribute('title')).toBe('仅影响本次运行，不修改流程模板');
    act(() => open?.dispatchEvent(new MouseEvent('click', { bubbles: true })));

    const panel = container.querySelector('[data-runtime-steer="true"]');
    expect(panel).not.toBeNull();
    const textarea = container.querySelector(
      'textarea[aria-label="临时纠偏指令"]',
    ) as HTMLTextAreaElement;
    expect(textarea).not.toBeNull();
    const setter = Object.getOwnPropertyDescriptor(
      window.HTMLTextAreaElement.prototype,
      'value',
    )?.set;
    act(() => {
      setter?.call(textarea, '这次只把语气调轻松');
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const send = buttonByText(container, '发送纠偏');
    expect(send).toBeDefined();
    act(() => send?.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    expect(onRuntimeSteer).toHaveBeenCalledWith('s1', '这次只把语气调轻松');
  });
});
