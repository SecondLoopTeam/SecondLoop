// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CanvasRuntimeContext,
  ReactFlowProvider,
  StepCard,
  type CanvasRuntimeValue,
  type StepFlowData,
} from '@secondloop/ui-canvas';
import { rerunFailureBanner } from '../hooks/useRerunDownstream.js';

/**
 * Issue #83 UX R1 P1: both 「重跑下游」 entries funnel into the same degradation.
 *
 * The degradation *decision* is `rerunFailureBanner` (shared by App `handleRerun`, which backs
 * the canvas step-card floating bar AND the node-detail 底栏). Here we pin:
 *  - the decision maps a `step_ports_changed` downstream failure to the plain-language banner with
 *    the 「从头完整运行」 offer, while single-scope / non-structural failures stay generic;
 *  - the canvas floating-bar 「重跑下游」 button really dispatches `onRerun(id, 'downstream')`
 *    (the entry that now reaches `handleRerun` and therefore the shared banner).
 * The node-detail 底栏 entry is covered in `node-drawer.test.tsx`.
 */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => {
  document.body.innerHTML = '';
});

const noop = (): void => undefined;

class RerunApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

describe('rerunFailureBanner — shared downstream degradation', () => {
  it('degrades a downstream step_ports_changed to the plain banner + from-scratch offer', () => {
    const banner = rerunFailureBanner('downstream', new RerunApiError('step_ports_changed', 400));
    expect(banner).not.toBeNull();
    expect(banner!.message).toContain('本次修改调整了步骤的数据口结构');
    expect(banner!.message).toContain('需要从头完整运行一次才能生效');
    expect(banner!.message).not.toContain('step_ports_changed');
    expect(banner!.offerFullRun).toBe(true);
  });

  it('degrades a downstream not-found to the from-scratch offer', () => {
    const banner = rerunFailureBanner('downstream', new RerunApiError('not found', 404));
    expect(banner).not.toBeNull();
    expect(banner!.offerFullRun).toBe(true);
  });

  it('leaves single-scope and non-structural failures on the generic error surface', () => {
    expect(rerunFailureBanner('single', new RerunApiError('step_ports_changed', 400))).toBeNull();
    expect(rerunFailureBanner('downstream', new RerunApiError('internal error', 500))).toBeNull();
  });
});

function stepData(over: Partial<StepFlowData> = {}): StepFlowData {
  return {
    nodeType: 'step',
    label: '抓取主页视频点赞数',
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

function floatingButton(container: HTMLElement, text: string): HTMLButtonElement | undefined {
  const bars = Array.from(container.querySelectorAll('.floating-shadow'));
  for (const bar of bars) {
    const found = Array.from(bar.querySelectorAll('button')).find(
      (candidate) => (candidate.textContent ?? '').trim() === text,
    );
    if (found !== undefined) return found as HTMLButtonElement;
  }
  return undefined;
}

describe('canvas step-card floating bar → onRerun downstream', () => {
  it('dispatches 重跑下游 as downstream and 仅重试此步 as single', async () => {
    const onRerun = vi.fn();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(
        <ReactFlowProvider>
          <CanvasRuntimeContext.Provider value={runtime({ onRerun })}>
            {React.createElement(StepCard, { id: 's1', data: stepData(), selected: false } as never)}
          </CanvasRuntimeContext.Provider>
        </ReactFlowProvider>,
      );
    });
    const downstream = floatingButton(container, '重跑下游');
    const single = floatingButton(container, '仅重试此步');
    expect(downstream).toBeDefined();
    expect(single).toBeDefined();
    await act(async () => {
      downstream!.click();
      single!.click();
    });
    expect(onRerun).toHaveBeenCalledWith('s1', 'downstream');
    expect(onRerun).toHaveBeenCalledWith('s1', 'single');
    await act(async () => root.unmount());
  });
});
