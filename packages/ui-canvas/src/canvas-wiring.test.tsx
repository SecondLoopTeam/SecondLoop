// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { GraphIR } from '@secondloop/core';
import { Canvas } from './Canvas.js';
import { routeEdgeWarning } from './RuntimeEdge.js';

/**
 * R2b P1-2 / P2-8: these render the REAL `<Canvas>` (not a card with a hand-built
 * `CanvasRuntimeContext`), so they guard the exact bug WP-INT fixed — `onOpenAlignment` being
 * dropped while assembling `CanvasSurface`'s `runtimeValue`. They also pin that the fourth
 * entry (a type-warning *edge* label) is clickable and routes correctly, and that a non-field
 * incompatibility keeps the `onOpenEdgeWarning` repair path instead of opening an empty drawer.
 */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
if (typeof globalThis.ResizeObserver === 'undefined') {
  globalThis.ResizeObserver = class {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  };
}

const noop = (): void => undefined;

function fieldGraph(): GraphIR {
  return {
    graphId: 'g',
    version: 1,
    blackboardSchemaVersion: 1,
    nodes: [
      {
        id: 'scrape',
        nodeType: 'step',
        label: '抓取',
        kind: 'skill',
        executionTier: 'fast',
        skillRef: { skillId: 'x', skillVersion: '1' },
        inputs: [],
        outputs: [
          {
            slot: 'out',
            label: 'o',
            required: true,
            dataType: { media: 'json', cardinality: 'single', requiredFields: { 'videos[].link': 'string' } },
          },
        ],
        config: {},
      },
      {
        id: 'report',
        nodeType: 'artifact',
        label: '报告',
        dataType: { media: 'json', cardinality: 'single', requiredFields: {} },
      },
    ],
    edges: [{ id: 'e', source: 'scrape', target: 'report', direction: 'step_to_artifact', slot: 'out', kind: 'data' }],
  } as GraphIR;
}

function incompatibleGraph(): GraphIR {
  const graph = fieldGraph();
  // The artifact's media disagrees with the step's output → incompatible, no fieldFocus.
  (graph.nodes[1] as { dataType: { media: string } }).dataType = {
    media: 'image',
    cardinality: 'single',
  } as never;
  (graph.nodes[0] as { outputs: Array<{ dataType: { requiredFields?: Record<string, string> } }> }).outputs[0]!.dataType.requiredFields = {};
  return graph;
}

const roots: Array<ReturnType<typeof createRoot>> = [];

async function mountCanvas(
  graph: GraphIR,
  handlers: { onOpenAlignment?: (nodeId?: string) => void; onOpenEdgeWarning?: (nodeId: string) => void },
  extra: {
    layoutAnimationKey?: number;
    selectedNodeIds?: string[];
    onNodeSelectionChange?: (nodeIds: string[]) => void;
  } = {},
): Promise<HTMLDivElement> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => {
    root.render(
      <Canvas
        graph={graph}
        positions={{}}
        run={null}
        events={[]}
        onPositionsChange={noop}
        onConnectEdge={noop}
        onCreateNode={noop}
        skills={[]}
        previews={{}}
        previewErrors={{}}
        selectedNodeId={null}
        onRerun={noop}
        onAbort={noop}
        onSteer={noop}
        onDecision={noop}
        onOpenTrace={noop}
        onOpenAgent={noop}
        onOpenReview={noop}
        onOpenLogin={noop}
        onSelectNode={noop}
        onEditArtifactType={noop}
        onEditSourceInput={noop}
        onUploadSourceAsset={async () => undefined}
        onLoadPreview={noop}
        {...handlers}
        {...extra}
      />,
    );
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 40));
  });
  return container;
}

afterEach(async () => {
  for (const root of roots.splice(0)) {
    await act(async () => {
      root.unmount();
    });
  }
  document.body.innerHTML = '';
});

function click(el: Element | null): void {
  expect(el).not.toBeNull();
  act(() => {
    el!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
}

describe('Canvas — onOpenAlignment reaches cards through runtimeValue (R2b P1-2 / P2-8)', () => {
  it('routes an artifact field-gap click to onOpenAlignment with the node id', async () => {
    const onOpenAlignment = vi.fn();
    const onOpenEdgeWarning = vi.fn();
    const container = await mountCanvas(fieldGraph(), { onOpenAlignment, onOpenEdgeWarning });
    const strip = container.querySelector('[data-node-id="report"] [data-field-gap-warning="true"]');
    expect(strip).not.toBeNull();
    click(strip);
    expect(onOpenAlignment).toHaveBeenCalledWith('report');
    expect(onOpenEdgeWarning).not.toHaveBeenCalled();
  });

  it('keeps an incompatible/media problem on the onOpenEdgeWarning repair path', async () => {
    const onOpenAlignment = vi.fn();
    const onOpenEdgeWarning = vi.fn();
    const container = await mountCanvas(incompatibleGraph(), { onOpenAlignment, onOpenEdgeWarning });
    const warnButton = Array.from(container.querySelectorAll('[data-node-id="report"] button')).find(
      (button) => (button.textContent ?? '').includes('不匹配'),
    );
    expect(warnButton).toBeDefined();
    click(warnButton ?? null);
    expect(onOpenEdgeWarning).toHaveBeenCalledWith('report');
    expect(onOpenAlignment).not.toHaveBeenCalled();
  });

  it('routes a type-warning edge label: fields→onOpenAlignment, incompatible→onOpenEdgeWarning', () => {
    const onOpenAlignment = vi.fn();
    const onOpenEdgeWarning = vi.fn();
    // happy-dom does not mount React Flow edges (edge paths are 0), so the fourth-entry routing
    // is pinned on the pure router the RuntimeEdge label calls — the label itself is a thin
    // onClick={() => routeEdgeWarning(...)}. The Canvas→runtimeValue path for onOpenAlignment
    // is already proven by the two real-Canvas tests above.
    routeEdgeWarning('warning', 'report', { onOpenAlignment, onOpenEdgeWarning });
    expect(onOpenAlignment).toHaveBeenCalledWith('report');
    expect(onOpenEdgeWarning).not.toHaveBeenCalled();

    onOpenAlignment.mockClear();
    routeEdgeWarning('incompatible', 'report', { onOpenAlignment, onOpenEdgeWarning });
    expect(onOpenEdgeWarning).toHaveBeenCalledWith('report');
    expect(onOpenAlignment).not.toHaveBeenCalled();

    // Fallbacks keep the entry reachable even when only one handler is wired.
    const onlyAlignment = vi.fn();
    routeEdgeWarning('incompatible', 'x', { onOpenAlignment: onlyAlignment });
    expect(onlyAlignment).toHaveBeenCalledWith('x');
    const onlyEdge = vi.fn();
    routeEdgeWarning('warning', 'y', { onOpenEdgeWarning: onlyEdge });
    expect(onlyEdge).toHaveBeenCalledWith('y');
    routeEdgeWarning('valid', 'z', { onOpenAlignment, onOpenEdgeWarning });
  });
});


describe('Canvas multi-selection (Issue #120 §5)', () => {
  it('reports a modifier-clicked node through onNodeSelectionChange', async () => {
    const onNodeSelectionChange = vi.fn();
    const container = await mountCanvas(
      fieldGraph(),
      {},
      { selectedNodeIds: [], onNodeSelectionChange },
    );
    const node = container.querySelector('.react-flow__node[data-id="scrape"]');
    expect(node).not.toBeNull();
    await act(async () => {
      node!.dispatchEvent(new MouseEvent('click', { bubbles: true, shiftKey: true }));
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(onNodeSelectionChange).toHaveBeenCalled();
    expect(onNodeSelectionChange.mock.calls.at(-1)?.[0]).toContain('scrape');
  });
});

describe('Canvas layout transition (Issue #120 §5)', () => {
  it('briefly enables the transform transition and clears it after the window', async () => {
    const container = await mountCanvas(fieldGraph(), {}, { layoutAnimationKey: 1 });
    const wrapper = container.querySelector('.slc-canvas');
    expect(wrapper).not.toBeNull();
    expect(wrapper!.classList.contains('slc-canvas--animating')).toBe(true);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 320));
    });
    expect(wrapper!.classList.contains('slc-canvas--animating')).toBe(false);
  });

  it('removes the transition the moment a node drag starts', async () => {
    const container = await mountCanvas(fieldGraph(), {}, { layoutAnimationKey: 1 });
    const wrapper = container.querySelector('.slc-canvas');
    expect(wrapper!.classList.contains('slc-canvas--animating')).toBe(true);
    const node = container.querySelector('.react-flow__node');
    expect(node).not.toBeNull();
    await act(async () => {
      const down = new MouseEvent('mousedown', {
        bubbles: true,
        clientX: 20,
        clientY: 20,
        buttons: 1,
      });
      Object.defineProperty(down, 'view', { value: window });
      node!.dispatchEvent(down);
      const move = new MouseEvent('mousemove', {
        bubbles: true,
        clientX: 60,
        clientY: 60,
        buttons: 1,
      });
      Object.defineProperty(move, 'view', { value: window });
      window.dispatchEvent(move);
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(wrapper!.classList.contains('slc-canvas--animating')).toBe(false);
  });
});
