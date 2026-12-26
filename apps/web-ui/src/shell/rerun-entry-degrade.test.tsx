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
import { classifyRerunDownstreamFailure, rerunFailureBanner } from '../hooks/useRerunDownstream.js';
import { parseFailure, requestFailureCode } from '../api.js';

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

/** Build the real `ApiRequestError` the way the API layer does, from a raw backend response. */
async function rerunError(status: number, body: Record<string, unknown>) {
  return parseFailure(
    new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    }),
  );
}

describe('rerunFailureBanner — real parseFailure + real backend body', () => {
  it('preserves the stable error code while surfacing the Chinese message', async () => {
    const error = await rerunError(400, {
      error: 'step_ports_changed',
      message: '步骤端口已变化，请先保存并重跑整图',
    });
    // The regression: parseFailure used to overwrite the code with the Chinese message, so
    // `message === 'step_ports_changed'` never matched. Both must now survive.
    expect(requestFailureCode(error)).toBe('step_ports_changed');
    expect(error.message).toBe('步骤端口已变化，请先保存并重跑整图');
    expect(error.status).toBe(400);
  });

  it('classifies a real step_ports_changed response to the plain banner + from-scratch offer', async () => {
    const error = await rerunError(400, {
      error: 'step_ports_changed',
      message: '步骤端口已变化，请先保存并重跑整图',
    });
    expect(classifyRerunDownstreamFailure(error).kind).toBe('step_ports_changed');
    const banner = rerunFailureBanner('downstream', error);
    expect(banner).not.toBeNull();
    expect(banner!.message).toContain('本次修改调整了步骤的数据口结构');
    expect(banner!.message).toContain('需要从头完整运行一次才能生效');
    expect(banner!.message).not.toContain('step_ports_changed');
    expect(banner!.offerFullRun).toBe(true);
  });

  it('degrades not-found by code and by bare 404 status', async () => {
    const byCode = await rerunError(404, { error: 'not_found', message: '找不到这次运行' });
    expect(rerunFailureBanner('downstream', byCode)?.offerFullRun).toBe(true);
    const byStatus = await rerunError(404, { message: 'gone' });
    expect(rerunFailureBanner('downstream', byStatus)?.offerFullRun).toBe(true);
  });

  it('leaves single-scope and non-structural failures on the generic error surface', async () => {
    const stepErr = await rerunError(400, { error: 'step_ports_changed', message: 'x' });
    expect(rerunFailureBanner('single', stepErr)).toBeNull();
    const serverErr = await rerunError(500, { error: 'internal_error', message: '服务器错误' });
    expect(rerunFailureBanner('downstream', serverErr)).toBeNull();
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

function moreMenuItem(key: string): HTMLButtonElement | undefined {
  return (
    document.body.querySelector<HTMLButtonElement>(
      `[data-card-more-menu="true"] [data-more-item="${key}"]`,
    ) ?? undefined
  );
}

async function openMore(container: HTMLElement): Promise<void> {
  const trigger = container.querySelector<HTMLButtonElement>('[data-card-more-trigger]');
  if (trigger === null) throw new Error('missing more trigger');
  await act(async () => {
    trigger.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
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
    await openMore(container);
    const downstream = moreMenuItem('rerun-downstream');
    expect(downstream).toBeDefined();
    await act(async () => {
      downstream!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(onRerun).toHaveBeenCalledWith('s1', 'downstream');

    await openMore(container);
    const single = moreMenuItem('rerun-single');
    expect(single).toBeDefined();
    await act(async () => {
      single!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(onRerun).toHaveBeenCalledWith('s1', 'single');
    await act(async () => root.unmount());
  });
});
