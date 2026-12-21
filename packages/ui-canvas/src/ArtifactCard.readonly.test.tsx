// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { ReactFlowProvider } from '@xyflow/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ArtifactCard } from './ArtifactCard.js';
import { StepCard } from './StepCard.js';
import { CanvasRuntimeContext } from './canvas-context.js';
import type { CanvasRuntimeValue } from './canvas-context.js';
import type { ArtifactEnvelope } from '@secondloop/core';
import type { ArtifactFlowData, StepFlowData } from './graph-to-flow.js';
import type { LodTier } from './lod.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/**
 * Behavioural lock for Issue #52 P1-4: a frozen history snapshot is inspect-only. These mount
 * the real cards with `readOnly` on the runtime context and drive their inline controls with
 * real clicks — asserting the write callback never fires — rather than grepping the source.
 */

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
    lod: 'detail' as LodTier,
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
    label: '文案',
    typeState: 'valid',
    media: 'image',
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
    type: 'image',
    summary: '图',
    storageUri: 'storage://art-1',
    sizeBytes: 128,
    ...over,
  };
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
  element: React.ReactElement,
  rt: CanvasRuntimeValue,
): Promise<HTMLDivElement> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  mountedRoots.push(root);
  await act(async () => {
    root.render(
      <ReactFlowProvider>
        <CanvasRuntimeContext.Provider value={rt}>{element}</CanvasRuntimeContext.Provider>
      </ReactFlowProvider>,
    );
  });
  return container;
}

function buttonByText(container: HTMLElement, text: string): HTMLButtonElement | undefined {
  return Array.from(container.querySelectorAll('button')).find(
    (button) => button.textContent?.trim() === text,
  );
}

describe('ArtifactCard in a read-only snapshot', () => {
  it('hides / disables the inline draft-write controls (replace image, restore, type switch)', async () => {
    const data = artifactData();
    const container = await mount(React.createElement(ArtifactCard, { id: 'n1', data, selected: false } as never), runtime({
      readOnly: true,
      runtimes: {
        n1: {
          state: 'succeeded',
          attempt: 1,
          artifact: envelope({ origin: 'manual' }),
          aiOriginalArtifactId: 'ai-orig-1',
          awaitingApproval: false,
          branchCandidates: [],
        },
      },
    }));

    // Write actions are not rendered at all in read-only mode.
    expect(buttonByText(container, '替换本地图')).toBeUndefined();
    expect(buttonByText(container, '恢复 AI 原稿')).toBeUndefined();
    expect(buttonByText(container, '切换类型')).toBeUndefined();

    // The footer type switcher is disabled, so clicking it opens no popover.
    const typeTrigger = container.querySelector<HTMLButtonElement>('[data-type-switcher-trigger]');
    expect(typeTrigger).not.toBeNull();
    expect(typeTrigger?.disabled).toBe(true);
  });

  it('never calls onEditArtifactType / onUploadSourceAsset when the inline controls are exercised', async () => {
    const onEditArtifactType = vi.fn();
    const onUploadSourceAsset = vi.fn(async () => undefined);
    const container = await mount(
      React.createElement(ArtifactCard, { id: 'n1', data: artifactData({ entry: true }), selected: false } as never),
      runtime({ readOnly: true, onEditArtifactType, onUploadSourceAsset }),
    );

    // Clicking the (disabled) format switcher must not open the type popover.
    const typeTrigger = container.querySelector<HTMLButtonElement>('[data-type-switcher-trigger]');
    await act(async () => {
      typeTrigger?.click();
    });
    expect(onEditArtifactType).not.toHaveBeenCalled();

    // The upload button next to the entry editor is disabled; clicking it must not open a
    // file picker nor upload anything.
    const uploadButton = buttonByText(container, '上传');
    expect(uploadButton).not.toBeUndefined();
    expect(uploadButton?.disabled).toBe(true);
    await act(async () => {
      uploadButton?.click();
    });
    expect(onUploadSourceAsset).not.toHaveBeenCalled();
  });
});

describe('StepCard in a read-only snapshot', () => {
  it('disables the evolution restore control', async () => {
    const data = {
      nodeType: 'step',
      label: '步骤',
      kind: 'skill',
      executionTier: 'fast',
      skillRef: { skillId: 's', skillVersion: '1' },
      inputs: [],
      outputs: [],
      config: {},
      budget: { maxTokens: 1 },
      branchOutputs: [],
    } as unknown as StepFlowData;

    const container = await mount(
      React.createElement(StepCard, { id: 'step-1', data, selected: false } as never),
      runtime({
        readOnly: true,
        evolution: {
          'step-1': {
            applied: { variantId: 'v1', proposalId: 'p1' },
          } as never,
        },
      }),
    );

    const restore = container.querySelector<HTMLButtonElement>('[data-evolution-action="restore"]');
    expect(restore).not.toBeNull();
    expect(restore?.disabled).toBe(true);
  });
});
