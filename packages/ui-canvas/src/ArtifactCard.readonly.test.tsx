// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { ReactFlowProvider } from '@xyflow/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ArtifactCard } from './ArtifactCard.js';
import { StepCard } from './StepCard.js';
import { CanvasRuntimeContext } from './canvas-context.js';
import type { CanvasRuntimeValue } from './canvas-context.js';
import type { ArtifactEnvelope, GraphIR } from '@secondloop/core';
import type { ArtifactFlowData, StepFlowData } from './graph-to-flow.js';
import type { LodTier } from './lod.js';
import { ConcurrencyBadgeContext, deriveNodeConcurrencyBadges } from './ConcurrencyOverlay.js';
import type { ConcurrencyBadgeContextValue } from './ConcurrencyOverlay.js';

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
  badgeContext?: ConcurrencyBadgeContextValue,
): Promise<HTMLDivElement> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  mountedRoots.push(root);
  const card =
    badgeContext === undefined ? (
      element
    ) : (
      <ConcurrencyBadgeContext.Provider value={badgeContext}>{element}</ConcurrencyBadgeContext.Provider>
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

function buttonByText(container: HTMLElement, text: string): HTMLButtonElement | undefined {
  return Array.from(container.querySelectorAll('button')).find(
    (button) => button.textContent?.trim() === text,
  );
}

async function openMore(container: HTMLElement): Promise<void> {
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
  it('offers no evolution mutation from the card — restoring lives in the records drawer', async () => {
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
            applied: { variantId: 'v1', proposalId: 'p1', origin: 'auto_evolution' },
          } as never,
        },
      }),
    );

    // Issue #68 F2 / design 409c: the applied footer keeps only 查看改动. The one-click
    // restore moved into the records drawer, so a card can never mutate a skill by accident.
    expect(container.querySelector('[data-evolution-action="restore"]')).toBeNull();
    expect(container.querySelector('[data-evolution-action="view-diff"]')).not.toBeNull();
  });
});

/**
 * Issue #67 AC-4 (card surface): the download button keys off `view.downloadUrl`, which now
 * carries a save-as URL for json/markdown/text as well as media. These drive the real button
 * with a click and assert the URL handed to `window.open`.
 */
describe('ArtifactCard downloads (Issue #67 AC-4)', () => {
  function nodeRuntime(over: {
    media: 'json' | 'markdown' | 'text';
    downloadUrl?: string;
    preview?: { text?: string; json?: unknown };
  }): Partial<CanvasRuntimeValue> {
    return {
      runtimes: {
        n1: {
          state: 'succeeded',
          attempt: 1,
          artifact: envelope({ type: over.media }),
          ...(over.downloadUrl === undefined ? {} : { downloadUrl: over.downloadUrl }),
          awaitingApproval: false,
          branchCandidates: [],
        },
      },
      previews: {
        n1: {
          artifactId: 'art-1',
          media: over.media,
          url: 'https://files.example/art-1',
          sizeBytes: 128,
          ...(over.preview?.text === undefined ? {} : { text: over.preview.text }),
          ...(over.preview?.json === undefined ? {} : { json: over.preview.json }),
        },
      } as never,
    };
  }

  it.each(['json', 'markdown', 'text'] as const)(
    'enables 下载 and opens view.downloadUrl on a %s card that has one',
    async (media) => {
      const openSpy = vi.fn();
      vi.stubGlobal('open', openSpy);
      try {
        const preview = media === 'json' ? { json: { a: 1 } } : { text: '一句话正文' };
        const container = await mount(
          React.createElement(ArtifactCard, {
            id: 'n1',
            data: artifactData({ media }),
            selected: false,
          } as never),
          runtime(nodeRuntime({ media, downloadUrl: '/artifacts/art-1', preview })),
        );
        await openMore(container);
        const download = buttonByText(document.body, '下载');
        expect(download).not.toBeUndefined();
        expect(download?.disabled).toBe(false);
        await act(async () => {
          download?.click();
        });
        expect(openSpy).toHaveBeenCalledWith('/artifacts/art-1', '_blank', 'noopener,noreferrer');
      } finally {
        vi.unstubAllGlobals();
      }
    },
  );

  it('disables 下载 when the node carries no downloadUrl', async () => {
    const container = await mount(
      React.createElement(ArtifactCard, {
        id: 'n1',
        data: artifactData({ media: 'json' }),
        selected: false,
      } as never),
      runtime(nodeRuntime({ media: 'json', preview: { json: { a: 1 } } })),
    );
    await openMore(container);
    const download = buttonByText(document.body, '下载');
    expect(download?.disabled).toBe(true);
  });
});

/**
 * Issue #67 F1 P2-2: a markdown link inside the card body navigates on its own and must not
 * also trigger the card's full-screen review handler.
 */
describe('ArtifactCard markdown link clicks', () => {
  it('stops a link click from opening the review, while a body click still opens it', async () => {
    const onOpenReview = vi.fn();
    const container = await mount(
      React.createElement(ArtifactCard, {
        id: 'n1',
        data: artifactData({ media: 'markdown' }),
        selected: false,
      } as never),
      runtime({
        onOpenReview,
        runtimes: {
          n1: {
            state: 'succeeded',
            attempt: 1,
            artifact: envelope({ type: 'markdown' }),
            awaitingApproval: false,
            branchCandidates: [],
          },
        },
        previews: {
          n1: {
            artifactId: 'art-1',
            media: 'markdown',
            text: '看[官网](https://example.com/report)正文',
            url: '/storage/art-1.md',
            sizeBytes: 128,
          } as never,
        },
      }),
    );

    const anchor = container.querySelector('a');
    expect(anchor).not.toBeNull();
    anchor?.addEventListener('click', (event) => event.preventDefault());
    await act(async () => {
      anchor?.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    });
    expect(onOpenReview).not.toHaveBeenCalled();

    const prose = container.querySelector('[data-artifact-prose="true"]');
    expect(prose).not.toBeNull();
    await act(async () => {
      prose?.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    });
    expect(onOpenReview).toHaveBeenCalledTimes(1);
  });
});

/**
 * Issue #126: the ×N / ×<count> badge is embedded in the artifact card's footer status slot
 * instead of a floating blob over the top-right corner. These drive the real card with the
 * concurrency badge context the canvas provides, asserting the DOM contract, the click and
 * hover wiring, the failure/takeover dots, and the read-only safety path.
 */
describe('ArtifactCard embedded concurrency badge (Issue #126)', () => {
  const graphArtifact = (id: string, label: string) => ({
    id,
    nodeType: 'artifact' as const,
    label,
    dataType: { media: 'video' as const, cardinality: 'list' as const },
  });
  const graphStep = (id: string, label: string) => ({
    id,
    nodeType: 'step' as const,
    label,
    kind: 'light' as const,
    executionTier: 'fast' as const,
    lightSpec: { mode: 'inline_prompt' as const, prompt: 'x' },
    inputs: [],
    outputs: [],
    config: {},
  });

  function concurrencyGraph(): GraphIR {
    return {
      graphId: 'g',
      version: 1,
      blackboardSchemaVersion: 1,
      nodes: [graphArtifact('src-list', '20个视频'), graphStep('s1', '抓评论'), graphArtifact('n1', '20份评论')],
      edges: [
        { id: 'e-fan', source: 'src-list', target: 's1', direction: 'artifact_to_step', slot: 'in', kind: 'data', fanout: 'element' },
        { id: 'e-out', source: 's1', target: 'n1', direction: 'step_to_artifact', slot: 'out', kind: 'data' },
      ],
    } as GraphIR;
  }

  function badgeContext(
    rt: CanvasRuntimeValue,
    callbacks: { onOpenConcurrency?: (stepId: string) => void; onHoverLane?: (laneId: string | null) => void } = {},
  ): ConcurrencyBadgeContextValue {
    return {
      badgesByNode: deriveNodeConcurrencyBadges(
        rt.graph ?? concurrencyGraph(),
        rt.nodeItems,
        undefined,
        rt.plannedTotalsByNode,
      ),
      readOnly: rt.readOnly === true,
      ...(callbacks.onOpenConcurrency === undefined
        ? {}
        : { onOpenConcurrency: callbacks.onOpenConcurrency }),
      ...(callbacks.onHoverLane === undefined ? {} : { onHoverLane: callbacks.onHoverLane }),
    };
  }

  it('renders a design-mode ×N badge in the footer status slot', async () => {
    const rt = runtime({ graph: concurrencyGraph() });
    const container = await mount(
      React.createElement(ArtifactCard, { id: 'n1', data: artifactData(), selected: false } as never),
      rt,
      badgeContext(rt),
    );
    const badge = container.querySelector<HTMLButtonElement>('[data-fanout-badge]');
    expect(badge).not.toBeNull();
    expect(badge?.getAttribute('data-fanout-badge')).toBe('×N');
    expect(badge?.getAttribute('data-fanout-badge-mode')).toBe('design');
    expect(badge?.getAttribute('data-fanout-badge-lane')).toBe('lane:e-fan');
    expect(badge?.getAttribute('data-fanout-badge-kind')).toBe('independent');
    expect(badge?.getAttribute('title')).toBe('打开批量审校台');
    expect(badge?.closest('footer')).not.toBeNull();
  });

  it('renders runtime ×<count> with a failure dot when items fail', async () => {
    const rt = runtime({
      graph: concurrencyGraph(),
      plannedTotalsByNode: { s1: 3 },
      nodeItems: { s1: [{ state: 'approved' }, { state: 'failed' }, { state: 'takeover' }] },
    });
    const container = await mount(
      React.createElement(ArtifactCard, { id: 'n1', data: artifactData(), selected: false } as never),
      rt,
      badgeContext(rt),
    );
    const badge = container.querySelector<HTMLButtonElement>('[data-fanout-badge]');
    expect(badge?.getAttribute('data-fanout-badge')).toBe('×3');
    expect(badge?.getAttribute('data-fanout-badge-mode')).toBe('runtime');
    expect(badge?.getAttribute('data-fanout-badge-alert')).toBe('failed');
    expect(container.querySelector('[data-fanout-badge-dot="failed"]')).not.toBeNull();
  });

  it('renders a takeover dot when a runtime item awaits the operator', async () => {
    const rt = runtime({
      graph: concurrencyGraph(),
      plannedTotalsByNode: { s1: 2 },
      nodeItems: { s1: [{ state: 'approved' }, { state: 'takeover' }] },
    });
    const container = await mount(
      React.createElement(ArtifactCard, { id: 'n1', data: artifactData(), selected: false } as never),
      rt,
      badgeContext(rt),
    );
    const badge = container.querySelector<HTMLButtonElement>('[data-fanout-badge]');
    expect(badge?.getAttribute('data-fanout-badge')).toBe('×2');
    expect(badge?.getAttribute('data-fanout-badge-alert')).toBe('takeover');
    expect(container.querySelector('[data-fanout-badge-dot="takeover"]')).not.toBeNull();
  });

  it('click opens the batch console without triggering the card click', async () => {
    const onOpenConcurrency = vi.fn();
    const onHoverLane = vi.fn();
    const onOpenReview = vi.fn();
    const outerClick = vi.fn();
    const rt = runtime({ graph: concurrencyGraph(), onOpenReview });
    const container = await mount(
      <div onClick={outerClick}>
        {React.createElement(ArtifactCard, { id: 'n1', data: artifactData(), selected: false } as never)}
      </div>,
      rt,
      badgeContext(rt, { onOpenConcurrency, onHoverLane }),
    );
    const badge = container.querySelector<HTMLButtonElement>('[data-fanout-badge]');
    expect(badge).not.toBeNull();
    await act(async () => {
      badge?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(onOpenConcurrency).toHaveBeenCalledWith('s1');
    expect(onOpenReview).not.toHaveBeenCalled();
    expect(outerClick).not.toHaveBeenCalled();
  });

  it('hovering the badge lights its lineage family through onHoverLane', async () => {
    const onHoverLane = vi.fn();
    const rt = runtime({ graph: concurrencyGraph() });
    const container = await mount(
      React.createElement(ArtifactCard, { id: 'n1', data: artifactData(), selected: false } as never),
      rt,
      badgeContext(rt, { onHoverLane }),
    );
    const badge = container.querySelector<HTMLButtonElement>('[data-fanout-badge]');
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

  it('keeps the badge readable and inspect-only in a read-only snapshot', async () => {
    const onOpenConcurrency = vi.fn();
    const onRerun = vi.fn();
    const rt = runtime({ graph: concurrencyGraph(), readOnly: true, onRerun });
    const container = await mount(
      React.createElement(ArtifactCard, { id: 'n1', data: artifactData(), selected: false } as never),
      rt,
      badgeContext(rt, { onOpenConcurrency }),
    );
    const badge = container.querySelector<HTMLButtonElement>('[data-fanout-badge]');
    expect(badge).not.toBeNull();
    expect(badge?.getAttribute('aria-label')).toContain('只读查看');
    expect(badge?.className).toContain('saturate-[0.75]');
    await act(async () => {
      badge?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    // Opening the review console is inspect-only; it never re-runs the step.
    expect(onOpenConcurrency).toHaveBeenCalledWith('s1');
    expect(onRerun).not.toHaveBeenCalled();
  });
});

/**
 * Issue #169: a read-only snapshot's floating tool bar must read 全屏查看 (inspect it), not
 * 全屏审校 (which implies the editable review flow). The editable card keeps 全屏审校.
 */
describe('ArtifactCard floating review label (Issue #169)', () => {
  function reviewActionText(container: HTMLElement): string {
    return (
      container.querySelector<HTMLButtonElement>('[data-toolbar-action="review"]')?.textContent ?? ''
    );
  }

  it('says 全屏查看 when read-only and 全屏审校 when editable', async () => {
    const readOnlyCard = await mount(
      React.createElement(
        ArtifactCard,
        { id: 'n1', data: artifactData({ entry: false }), selected: false } as never,
      ),
      runtime({ readOnly: true }),
    );
    expect(reviewActionText(readOnlyCard)).toContain('全屏查看');
    expect(reviewActionText(readOnlyCard)).not.toContain('全屏审校');

    const editableCard = await mount(
      React.createElement(
        ArtifactCard,
        { id: 'n1', data: artifactData({ entry: false }), selected: false } as never,
      ),
      runtime({}),
    );
    expect(reviewActionText(editableCard)).toContain('全屏审校');
    expect(reviewActionText(editableCard)).not.toContain('全屏查看');
  });
});
