// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ArtifactNode,
  BipartiteEdge,
  BlackboardSnapshot,
  CanvasPositions,
  GraphDiff,
  GraphIR,
  GraphMutation,
  PortSpec,
  StepNode,
} from '@secondloop/core';

const markdown: PortSpec = {
  slot: 'source',
  label: 'source',
  required: true,
  dataType: { media: 'markdown', cardinality: 'single' },
};

function artifact(id: string): ArtifactNode {
  return {
    id,
    nodeType: 'artifact',
    label: id,
    dataType: { media: 'markdown', cardinality: 'single' },
  };
}

function step(id: string): StepNode {
  return {
    id,
    nodeType: 'step',
    label: id,
    kind: 'skill',
    skillRef: { skillId: 'skill-test', skillVersion: '1.0.0' },
    executionTier: 'fast',
    inputs: [markdown],
    outputs: [markdown],
    config: {},
    budget: { maxTokens: 100_000 },
  };
}

function edge(
  id: string,
  source: string,
  target: string,
  direction: BipartiteEdge['direction'],
): BipartiteEdge {
  return { id, source, target, slot: 'source', kind: 'data', direction };
}

const h = vi.hoisted(() => {
  const makeGraph = (): GraphIR => ({
    graphId: 'g1',
    version: 1,
    blackboardSchemaVersion: 1,
    nodes: [
      {
        id: 'a',
        nodeType: 'artifact',
        label: 'a',
        dataType: { media: 'markdown', cardinality: 'single' },
      },
      {
        id: 's1',
        nodeType: 'step',
        label: 's1',
        kind: 'skill',
        skillRef: { skillId: 'skill-test', skillVersion: '1.0.0' },
        executionTier: 'fast',
        inputs: [
          { slot: 'source', label: 'source', required: true, dataType: { media: 'markdown', cardinality: 'single' } },
        ],
        outputs: [
          { slot: 'source', label: 'source', required: true, dataType: { media: 'markdown', cardinality: 'single' } },
        ],
        config: {},
        budget: { maxTokens: 100_000 },
      },
      {
        id: 'b',
        nodeType: 'artifact',
        label: 'b',
        dataType: { media: 'markdown', cardinality: 'single' },
      },
    ],
    edges: [
      { id: 'e1', source: 'a', target: 's1', slot: 'source', kind: 'data', direction: 'artifact_to_step' },
      { id: 'e2', source: 's1', target: 'b', slot: 'source', kind: 'data', direction: 'step_to_artifact' },
    ],
  });
  const emptyBoard = (): BlackboardSnapshot => ({
    version: 2,
    contentHash: '',
    entries: {},
    assetUris: {},
    params: [],
    secretRefs: {},
    assets: [],
  });
  const server = {
    current: {
      graph: makeGraph(),
      blackboard: emptyBoard(),
      positions: {
        a: { x: 0, y: 0 },
        s1: { x: 324, y: 0 },
        b: { x: 604, y: 0 },
      } as CanvasPositions,
      revision: 1,
      canUndo: true,
      canRedo: false,
    },
  };
  const viewport = { x: 12, y: 34, zoom: 1.25 };
  return {
    server,
    makeGraph,
    emptyBoard,
    viewport,
    setViewportCalls: [] as Array<{ x: number; y: number; zoom: number }>,
    canvasProps: { current: null as Record<string, unknown> | null },
    stepEditProps: { current: null as Record<string, unknown> | null },
    agentProps: { current: null as Record<string, unknown> | null },
    newStep: {
      id: 's2',
      nodeType: 'step' as const,
      label: 's2',
      kind: 'skill' as const,
      skillRef: { skillId: 'skill-test', skillVersion: '1.0.0' },
      executionTier: 'fast' as const,
      inputs: [
        { slot: 'source', label: 'source', required: true, dataType: { media: 'markdown' as const, cardinality: 'single' as const } },
      ],
      outputs: [
        { slot: 'source', label: 'source', required: true, dataType: { media: 'markdown' as const, cardinality: 'single' as const } },
      ],
      config: {},
      budget: { maxTokens: 100_000 },
    },
    proposeMutations: [] as GraphMutation[],
    dryRunCalls: [] as Array<Record<string, unknown>>,
    mutateCalls: [] as Array<Record<string, unknown>>,
    saveCalls: [] as Array<Record<string, unknown>>,
    applyProposalResult: null as { ok: boolean; message?: string } | null,
    actualTidyPreview: null as unknown as (
      arg: Parameters<typeof import('@secondloop/ui-canvas').tidyPreviewLayout>[0],
    ) => Promise<import('@secondloop/ui-canvas').PreviewLayout>,
    tidyPreview: vi.fn(),
    actualInitPreviewLayout: null as unknown as (
      arg: Parameters<typeof import('@secondloop/ui-canvas').initPreviewLayout>[0],
    ) => Promise<import('@secondloop/ui-canvas').PreviewLayout>,
    initPreviewLayout: vi.fn(),
    getWorkbench: vi.fn(async () => ({
      graph: server.current.graph,
      blackboard: server.current.blackboard,
      positions: server.current.positions,
      revision: server.current.revision,
      canUndo: server.current.canUndo,
      canRedo: server.current.canRedo,
    })),
    saveWorkbench: vi.fn(async (request: Record<string, unknown>) => {
      server.current.positions = request['positions'] as CanvasPositions;
      server.current.revision += 1;
      return {
        revision: server.current.revision,
        blackboard: server.current.blackboard,
        canRedo: false,
      };
    }),
    mutateWorkbench: vi.fn(async (request: Record<string, unknown>) => {
      if (request['dryRun'] === true) {
        h.dryRunCalls.push(request);
        const addedEdge = edge('e-new', 'b', 's2', 'artifact_to_step');
        const diff: GraphDiff = {
          addedNodes: [h.newStep],
          removedNodeIds: [],
          modifiedNodes: [],
          addedEdges: [addedEdge],
          removedEdgeIds: [],
          modifiedEdges: [],
          variants: [],
          promotedSkillIds: [],
          blackboardChanged: false,
        };
        return {
          graph: server.current.graph,
          blackboard: server.current.blackboard,
          diff,
          diagnostics: [],
          issues: [],
          canUndo: false,
          canRedo: false,
        };
      }
      h.mutateCalls.push(request);
      const mutations = request['mutations'] as GraphMutation[];
      let nodes = [...server.current.graph.nodes];
      let edges = [...server.current.graph.edges];
      const addedNodes: GraphIR['nodes'] = [];
      const addedEdges: BipartiteEdge[] = [];
      for (const mutation of mutations) {
        if (mutation.kind === 'addStep' || mutation.kind === 'addArtifact') {
          nodes = [...nodes, mutation.node];
          addedNodes.push(mutation.node);
        }
        if (mutation.kind === 'connect') {
          const created = edge('e-new', mutation.edge.source, mutation.edge.target, 'artifact_to_step');
          edges = [...edges, created];
          addedEdges.push(created);
        }
      }
      const graph: GraphIR = { ...server.current.graph, nodes, edges };
      server.current.graph = graph;
      server.current.revision += 1;
      const diff: GraphDiff = {
        addedNodes,
        removedNodeIds: [],
        modifiedNodes: [],
        addedEdges,
        removedEdgeIds: [],
        modifiedEdges: [],
        variants: [],
        promotedSkillIds: [],
        blackboardChanged: false,
      };
      return {
        revision: server.current.revision,
        graph,
        blackboard: server.current.blackboard,
        diff,
        diagnostics: [],
        issues: [],
        canUndo: true,
        canRedo: false,
      };
    }),
  };
});

vi.mock('./api.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./api.js')>();
  return {
    ...actual,
    getWorkbench: h.getWorkbench,
    saveWorkbench: h.saveWorkbench,
    mutateWorkbench: h.mutateWorkbench,
    listWorkflows: vi.fn(async () => ({
      workflows: [{ graphId: 'g1', name: 'W', createdAt: '', updatedAt: '', nodeCount: 3 }],
      activeGraphId: 'g1',
    })),
    listWorkflowTemplates: vi.fn(async () => ({ templates: [] })),
    listSkills: vi.fn(async () => []),
    listRuns: vi.fn(async () => ({ runs: [] })),
    listPendingApprovals: vi.fn(async () => ({ approvals: [] })),
    listBrowserProfiles: vi.fn(async () => ({ profiles: [] })),
    listDeliverables: vi.fn(async () => ({ deliverables: [] })),
    listActiveBuildJobs: vi.fn(async () => []),
    getSkillEvolutionState: vi.fn(async () => ({ nodes: {} })),
    getWorkflowFrozenLists: vi.fn(async () => ({ lists: [] })),
    listBrowserAccounts: vi.fn(async () => ({ accounts: [] })),
    listEnvironmentVariables: vi.fn(async () => ({ variables: [] })),
    getSettings: vi.fn(async () => ({
      agent: {},
      fastText: {},
      image: {},
      ready: { agent: true, fastText: true, image: true },
    })),
  };
});

vi.mock('@secondloop/ui-canvas', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@secondloop/ui-canvas')>();
  const react = await import('react');
  h.actualTidyPreview = actual.tidyPreviewLayout;
  h.tidyPreview.mockImplementation((arg: Parameters<typeof actual.tidyPreviewLayout>[0]) =>
    h.actualTidyPreview(arg),
  );
  h.actualInitPreviewLayout = actual.initPreviewLayout;
  h.initPreviewLayout.mockImplementation((arg: Parameters<typeof actual.initPreviewLayout>[0]) =>
    h.actualInitPreviewLayout(arg),
  );
  const Canvas = react.forwardRef((props: Record<string, unknown>, ref: unknown) => {
    h.canvasProps.current = props;
    react.useImperativeHandle(ref as never, () => ({
      zoomIn: () => undefined,
      zoomOut: () => undefined,
      getViewport: () => h.viewport,
      setViewport: (next: { x: number; y: number; zoom: number }) => {
        h.viewport = next;
        h.setViewportCalls.push(next);
      },
    }));
    return react.createElement(
      'div',
      { 'data-test-canvas': 'true' },
      react.createElement(
        'button',
        {
          type: 'button',
          'data-test-open-step-edit': 'true',
          onClick: () => (props['onOpenAgent'] as (id: string) => void)?.('s1'),
        },
        'open-step-edit',
      ),
      react.createElement(
        'button',
        {
          type: 'button',
          'data-test-connect': 'true',
          onClick: () =>
            (props['onConnectEdge'] as
              | ((source: string, target: string, slot: string, fanout: 'element' | 'whole') => void)
              | undefined)?.('a', 's1', 'source', 'whole'),
        },
        'connect',
      ),
    );
  });
  return {
    ...actual,
    Canvas,
    tidyPreviewLayout: (
      arg: Parameters<typeof actual.tidyPreviewLayout>[0],
    ): Promise<import('@secondloop/ui-canvas').PreviewLayout> => h.tidyPreview(arg),
    initPreviewLayout: (
      arg: Parameters<typeof actual.initPreviewLayout>[0],
    ): Promise<import('@secondloop/ui-canvas').PreviewLayout> => h.initPreviewLayout(arg),
  };
});

vi.mock('./shell/WorkflowAgentPanel.js', async () => {
  const react = await import('react');
  return {
    WorkflowAgentPanel: (props: Record<string, unknown>) => {
      h.agentProps.current = props;
      return react.createElement(
        'div',
        { 'data-test-agent': 'true' },
        react.createElement(
          'button',
          {
            type: 'button',
            'data-test-propose': 'true',
            onClick: () =>
              (props['onPreviewProposal'] as
                | ((id: string, m: GraphMutation[], s: string, c: string[]) => void)
                | undefined)?.('proposal-1', h.proposeMutations, '调整工作流', []),
          },
          'propose',
        ),
        react.createElement(
          'button',
          {
            type: 'button',
            'data-test-proposal-arrived': 'true',
            onClick: () =>
              (props['onProposalArrived'] as
                | ((id: string, superseded: readonly string[]) => void)
                | undefined)?.('proposal-2', ['proposal-1']),
          },
          'proposal-arrived',
        ),
        react.createElement(
          'button',
          {
            type: 'button',
            'data-test-apply-proposal': 'true',
            onClick: () => {
              const apply = props['onApplyProposal'] as
                | ((
                    id: string,
                    m: GraphMutation[],
                    baseRevision: number,
                  ) => Promise<{ ok: boolean; message?: string }>)
                | undefined;
              void apply?.('proposal-1', h.proposeMutations, h.server.current.revision).then(
                (result) => {
                  h.applyProposalResult = result;
                },
              );
            },
          },
          'apply-proposal',
        ),
      );
    },
  };
});

vi.mock('./shell/StepEditDrawer.js', async () => {
  const react = await import('react');
  return {
    StepEditDrawer: (props: Record<string, unknown>) => {
      h.stepEditProps.current = props;
      return react.createElement('div', { 'data-test-step-edit': String(props['nodeId'] ?? '') });
    },
  };
});

import { App } from './App.js';
import { ApiRequestError } from '@secondloop/ui-canvas';
import { PROPOSAL_CONFLICT_MESSAGE } from './apply-helpers.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const roots: Array<ReturnType<typeof createRoot>> = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await act(async () => root.unmount());
  document.body.innerHTML = '';
  vi.useRealTimers();
  window.history.replaceState(null, '', '/');
});

beforeEach(() => {
  h.server.current = {
    graph: h.makeGraph(),
    blackboard: h.emptyBoard(),
    positions: { a: { x: 0, y: 0 }, s1: { x: 324, y: 0 }, b: { x: 604, y: 0 } },
    revision: 1,
    canUndo: true,
    canRedo: false,
  };
  h.viewport = { ...h.viewport };
  h.viewport = { x: 12, y: 34, zoom: 1.25 };
  h.setViewportCalls = [];
  h.canvasProps.current = null;
  h.stepEditProps.current = null;
  h.agentProps.current = null;
  h.dryRunCalls = [];
  h.mutateCalls = [];
  h.saveCalls = [];
  h.applyProposalResult = null;
  h.proposeMutations = [
    { kind: 'addStep', node: h.newStep },
    { kind: 'connect', edge: { source: 'b', target: 's2', slot: 'source', kind: 'data' } },
  ];
  h.getWorkbench.mockClear();
  h.saveWorkbench.mockClear().mockImplementation(async (request: Record<string, unknown>) => {
    h.saveCalls.push(request);
    h.server.current.positions = request['positions'] as CanvasPositions;
    h.server.current.revision += 1;
    return {
      revision: h.server.current.revision,
      blackboard: h.server.current.blackboard,
      canRedo: false,
    };
  });
  h.mutateWorkbench.mockClear();
  h.tidyPreview.mockReset();
  h.tidyPreview.mockImplementation((arg: Parameters<typeof h.actualTidyPreview>[0]) =>
    h.actualTidyPreview(arg),
  );
  h.initPreviewLayout.mockReset();
  h.initPreviewLayout.mockImplementation(
    (arg: Parameters<typeof h.actualInitPreviewLayout>[0]) => h.actualInitPreviewLayout(arg),
  );
});

async function flushTasks(): Promise<void> {
  for (let i = 0; i < 6; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

async function mountApp(): Promise<HTMLDivElement> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => {
    root.render(<App />);
  });
  await flushTasks();
  return container;
}

function buttonByText(container: HTMLElement, text: string): HTMLButtonElement | undefined {
  return Array.from(container.querySelectorAll('button')).find(
    (candidate) => (candidate.textContent ?? '').trim() === text,
  ) as HTMLButtonElement | undefined;
}

async function click(el: HTMLElement | undefined): Promise<void> {
  if (el === undefined) throw new Error('element not found');
  await act(async () => {
    el.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
}

async function enterPreview(container: HTMLElement): Promise<void> {
  await click(container.querySelector<HTMLButtonElement>('[data-test-propose]') ?? undefined);
  await flushTasks();
}

describe('preview layout isolation (Issue #120 §2)', () => {
  it('converges an in-flight debounce before propose, lays out added nodes incrementally and never re-PUTs', async () => {
    const container = await mountApp();
    const props = h.canvasProps.current!;
    const dragged = {
      a: { x: 10, y: 20 },
      s1: { x: 350, y: 20 },
      b: { x: 640, y: 20 },
    };
    await act(async () => {
      (props['onPositionsChange'] as (p: CanvasPositions) => void)(dragged);
    });
    // Immediately enter preview while the 500ms debounce is still pending.
    await enterPreview(container);

    expect(h.saveCalls).toHaveLength(1);
    expect(h.saveCalls[0]?.['pushUndo']).toBe(false);
    expect(h.saveCalls[0]?.['positions']).toEqual(dragged);
    expect(h.dryRunCalls).toHaveLength(1);
    expect(h.dryRunCalls[0]?.['baseRevision']).toBe(2);

    const previewPositions = h.canvasProps.current!['positions'] as CanvasPositions;
    expect(previewPositions['a']).toEqual(dragged.a);
    expect(previewPositions['s1']).toEqual(dragged.s1);
    expect(previewPositions['b']).toEqual(dragged.b);
    expect(previewPositions['s2']).toBeDefined();
    expect(previewPositions['s2']!.x).toBeGreaterThan(dragged.b.x);
    expect(h.canvasProps.current!['suppressAutoRelax']).toBe(true);

    // The old debounce must not fire after preview opened.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 550));
    });
    expect(h.saveCalls).toHaveLength(1);
  });

  it('keeps drag/tidy/autoRelax in memory during preview and applies the preview coordinates once', async () => {
    const container = await mountApp();
    await enterPreview(container);
    expect(container.textContent).toContain('应用到画布');
    expect(h.saveCalls).toHaveLength(0);

    const previewPositions = h.canvasProps.current!['positions'] as CanvasPositions;
    const highlightBefore = h.canvasProps.current!['highlight'];
    const dragged: CanvasPositions = {
      ...previewPositions,
      s1: { x: 999, y: 222 },
    };
    // Drives the same App entry the real Canvas uses for both a drag stop and its post-mount
    // `autoRelax` callback — this is the isolation seam we care about (P1-1).
    await act(async () => {
      (h.canvasProps.current!['onPositionsChange'] as (p: CanvasPositions) => void)(dragged);
    });
    expect(h.saveCalls).toHaveLength(0);
    expect(container.textContent).toContain('应用到画布');
    expect((h.canvasProps.current!['positions'] as CanvasPositions)['s1']).toEqual({ x: 999, y: 222 });
    // The preview's diff highlight survives the in-memory layout change (only coordinates moved).
    expect(h.canvasProps.current!['highlight']).toEqual(highlightBefore);

    // Tidy inside the preview: zero PUT, preview/diff retained.
    await click(buttonByText(container, '整理画布'));
    await flushTasks();
    expect(h.saveCalls).toHaveLength(0);
    expect(container.textContent).toContain('应用到画布');
    expect(container.textContent).not.toContain('版本冲突');
    const tidiedPositions = h.canvasProps.current!['positions'] as CanvasPositions;
    expect(tidiedPositions['s2']).toBeDefined();

    // Apply immediately after (inside 500ms): one mutate + one pushUndo:false save with the
    // preview layout, and the preview closes.
    await click(buttonByText(container, '应用到画布'));
    await flushTasks();
    expect(h.mutateCalls).toHaveLength(1);
    expect(h.saveCalls).toHaveLength(1);
    expect(h.saveCalls[0]?.['pushUndo']).toBe(false);
    expect(h.saveCalls[0]?.['positions']).toEqual(tidiedPositions);
    expect(container.textContent).not.toContain('应用到画布');
    expect(h.canvasProps.current!['suppressAutoRelax']).toBe(false);
  });

  it('discard restores base positions and viewport with zero PUTs', async () => {
    const container = await mountApp();
    const basePositions = { ...h.server.current.positions };
    const baseViewport = { ...h.viewport };
    await enterPreview(container);

    const previewPositions = h.canvasProps.current!['positions'] as CanvasPositions;
    await act(async () => {
      (h.canvasProps.current!['onPositionsChange'] as (p: CanvasPositions) => void)({
        ...previewPositions,
        a: { x: 777, y: 888 },
      });
    });
    await click(buttonByText(container, '整理画布'));
    await flushTasks();
    expect(h.saveCalls).toHaveLength(0);

    await click(buttonByText(container, '放弃'));
    await flushTasks();
    expect(h.saveCalls).toHaveLength(0);
    expect(h.mutateCalls).toHaveLength(0);
    expect(h.canvasProps.current!['positions']).toEqual(basePositions);
    expect(h.setViewportCalls.at(-1)).toEqual(baseViewport);
    expect(container.textContent).not.toContain('应用到画布');
  });

  it('#82 hold converges debounce, keeps drag/tidy in memory and restores snapshot on cancel', async () => {
    const container = await mountApp();
    await click(container.querySelector<HTMLButtonElement>('[data-test-open-step-edit]') ?? undefined);
    await flushTasks();
    const drawerProps = h.stepEditProps.current;
    expect(drawerProps).not.toBeNull();
    expect(typeof drawerProps?.['onBeforePreview']).toBe('function');
    expect(typeof drawerProps?.['onLayoutHoldChange']).toBe('function');

    // A drag is still debouncing when the #82 preview opens.
    const preHold = { a: { x: 5, y: 6 }, s1: { x: 330, y: 6 }, b: { x: 610, y: 6 } };
    await act(async () => {
      (h.canvasProps.current!['onPositionsChange'] as (p: CanvasPositions) => void)(preHold);
    });
    const baseViewport = { ...h.viewport };
    let revision: number | undefined;
    await act(async () => {
      revision = await (drawerProps!['onBeforePreview'] as () => Promise<number>)();
      (drawerProps!['onLayoutHoldChange'] as (held: boolean) => void)(true);
    });
    expect(revision).toBe(2);
    expect(h.saveCalls).toHaveLength(1);
    expect(h.saveCalls[0]?.['positions']).toEqual(preHold);

    // Drag while held: in memory only, zero PUT.
    const held = { ...preHold, s1: { x: 400, y: 120 } };
    await act(async () => {
      (h.canvasProps.current!['onPositionsChange'] as (p: CanvasPositions) => void)(held);
    });
    expect(h.saveCalls).toHaveLength(1);
    expect(h.canvasProps.current!['positions']).toEqual(held);
    expect(h.canvasProps.current!['suppressAutoRelax']).toBe(true);

    // Cancel the hold: restore the pre-hold snapshot + viewport, still zero new PUTs.
    await act(async () => {
      (drawerProps!['onLayoutHoldChange'] as (held: boolean) => void)(false);
    });
    expect(h.saveCalls).toHaveLength(1);
    expect(h.canvasProps.current!['positions']).toEqual(preHold);
    expect(h.setViewportCalls.at(-1)).toEqual(baseViewport);
    expect(h.canvasProps.current!['suppressAutoRelax']).toBe(false);
  });
});

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

describe('preview opening window and stale tidy guards (Issue #120 P1-1/P1-2)', () => {
  it('keeps drag/tidy inside the opening window in memory with zero PUT and no 409 (P1-1)', async () => {
    const container = await mountApp();
    const dragged = {
      a: { x: 10, y: 20 },
      s1: { x: 350, y: 20 },
      b: { x: 640, y: 20 },
    };
    // A drag is still debouncing when the preview starts opening.
    await act(async () => {
      (h.canvasProps.current!['onPositionsChange'] as (p: CanvasPositions) => void)(dragged);
    });
    // Hold the dry-run so the machine stays in `previewing` for the window.
    const gate = deferred<void>();
    const originalDry = h.mutateWorkbench.getMockImplementation()!;
    h.mutateWorkbench.mockImplementationOnce(async (request: Record<string, unknown>) => {
      if (request['dryRun'] === true) await gate.promise;
      return originalDry(request);
    });

    await click(container.querySelector<HTMLButtonElement>('[data-test-propose]') ?? undefined);
    await flushTasks();
    // beginPreviewHold flushed the pre-preview drag exactly once.
    expect(h.saveCalls).toHaveLength(1);
    expect(h.saveCalls[0]?.['pushUndo']).toBe(false);
    expect(h.saveCalls[0]?.['positions']).toEqual(dragged);
    expect(h.dryRunCalls).toHaveLength(0);

    // Opening window: drag again and run tidy; neither may start a debounce or PUT.
    await act(async () => {
      (h.canvasProps.current!['onPositionsChange'] as (p: CanvasPositions) => void)({
        ...dragged,
        a: { x: 55, y: 66 },
      });
    });
    await click(buttonByText(container, '整理画布'));
    expect(h.saveCalls).toHaveLength(1);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 550));
    });
    expect(h.saveCalls).toHaveLength(1);

    await act(async () => {
      gate.resolve();
    });
    await flushTasks();
    expect(h.dryRunCalls).toHaveLength(1);
    expect(container.textContent).toContain('应用到画布');
    // The old debounce still must not fire after the preview opened.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 550));
    });
    expect(h.saveCalls).toHaveLength(1);
    expect(container.textContent).not.toContain('版本冲突');
  });

  it('discard during an in-flight preview tidy is not overwritten by the late result (P1-2)', async () => {
    const container = await mountApp();
    const basePositions = { ...h.server.current.positions };
    await enterPreview(container);
    expect(container.textContent).toContain('应用到画布');

    const gate = deferred<void>();
    h.tidyPreview.mockImplementationOnce(async (arg) => {
      await gate.promise;
      return h.actualTidyPreview(arg);
    });
    await click(buttonByText(container, '整理画布'));
    await flushTasks();
    expect(container.textContent).toContain('应用到画布');

    // Discard before the slow tidy returns.
    await click(buttonByText(container, '放弃'));
    await flushTasks();
    expect(container.textContent).not.toContain('应用到画布');
    expect(h.canvasProps.current!['positions']).toEqual(basePositions);

    // Late tidy must not resurrect the preview layout over the discard.
    await act(async () => {
      gate.resolve();
    });
    await flushTasks();
    expect(container.textContent).not.toContain('应用到画布');
    expect(h.canvasProps.current!['positions']).toEqual(basePositions);
    expect(h.saveCalls).toHaveLength(0);
  });

  it('apply during an in-flight preview tidy keeps the applied canvas (P1-2)', async () => {
    const container = await mountApp();
    await enterPreview(container);

    const gate = deferred<void>();
    h.tidyPreview.mockImplementationOnce(async (arg) => {
      await gate.promise;
      return h.actualTidyPreview(arg);
    });
    await click(buttonByText(container, '整理画布'));
    await flushTasks();

    // Apply before the slow tidy returns.
    await click(buttonByText(container, '应用到画布'));
    await flushTasks();
    expect(h.mutateCalls).toHaveLength(1);
    expect(container.textContent).not.toContain('应用到画布');
    const appliedPositions = h.canvasProps.current!['positions'] as CanvasPositions;
    expect(appliedPositions['s2']).toBeDefined();

    const savesAfterApply = h.saveCalls.length;
    await act(async () => {
      gate.resolve();
    });
    await flushTasks();
    // The late tidy result is discarded; the applied layout stays put.
    expect(h.canvasProps.current!['positions']).toEqual(appliedPositions);
    expect(h.saveCalls).toHaveLength(savesAfterApply);
  });

  it('a drag inside the debounce window cannot overwrite a direct apply (P1-3)', async () => {
    const container = await mountApp();
    const dragged = {
      a: { x: 15, y: 25 },
      s1: { x: 360, y: 25 },
      b: { x: 650, y: 25 },
    };
    await act(async () => {
      (h.canvasProps.current!['onPositionsChange'] as (p: CanvasPositions) => void)(dragged);
    });
    // Structural gesture (connect) within the 500ms debounce: applyMutationsDirect.
    await click(container.querySelector<HTMLButtonElement>('[data-test-connect]') ?? undefined);
    await flushTasks();
    expect(h.mutateCalls.length).toBeGreaterThanOrEqual(1);
    const afterApply = h.canvasProps.current!['positions'] as CanvasPositions;
    expect(afterApply['a']).toEqual(dragged.a);

    // The old debounce was dropped; nothing fires 500ms later to overwrite the apply.
    const savesAfterApply = h.saveCalls.length;
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 550));
    });
    expect(h.saveCalls).toHaveLength(savesAfterApply);
    expect((h.canvasProps.current!['positions'] as CanvasPositions)['a']).toEqual(dragged.a);
  });
});

describe('handleProposalArrived convergence and supersede (Tester P1)', () => {
  it('converges an in-flight debounce when a streaming proposal arrives', async () => {
    const container = await mountApp();
    const dragged = {
      a: { x: 7, y: 8 },
      s1: { x: 330, y: 8 },
      b: { x: 610, y: 8 },
    };
    await act(async () => {
      (h.canvasProps.current!['onPositionsChange'] as (p: CanvasPositions) => void)(dragged);
    });
    await click(
      container.querySelector<HTMLButtonElement>('[data-test-proposal-arrived]') ?? undefined,
    );
    await flushTasks();
    expect(h.saveCalls).toHaveLength(1);
    expect(h.saveCalls[0]?.['pushUndo']).toBe(false);
    expect(h.saveCalls[0]?.['positions']).toEqual(dragged);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 550));
    });
    expect(h.saveCalls).toHaveLength(1);
  });

  it('restores the base layout when a newer proposal supersedes the open preview', async () => {
    const container = await mountApp();
    const basePositions = { ...h.server.current.positions };
    await enterPreview(container);
    const previewPositions = h.canvasProps.current!['positions'] as CanvasPositions;
    await act(async () => {
      (h.canvasProps.current!['onPositionsChange'] as (p: CanvasPositions) => void)({
        ...previewPositions,
        a: { x: 900, y: 900 },
      });
    });
    expect((h.canvasProps.current!['positions'] as CanvasPositions)['a']).toEqual({
      x: 900,
      y: 900,
    });

    await click(
      container.querySelector<HTMLButtonElement>('[data-test-proposal-arrived]') ?? undefined,
    );
    await flushTasks();
    // The superseded preview is cancelled and the pre-preview coordinates come back.
    expect(container.textContent).not.toContain('应用到画布');
    expect(h.canvasProps.current!['positions']).toEqual(basePositions);
    expect(h.saveCalls).toHaveLength(0);
  });
});

describe('direct apply abort on an internal flush 409 (Issue #120 P1-A)', () => {
  it('does not mutate, mark applied, or report success when the pre-apply flush reloads on 409', async () => {
    const container = await mountApp();
    const dragged = {
      a: { x: 10, y: 20 },
      s1: { x: 350, y: 20 },
      b: { x: 640, y: 20 },
    };
    // Arm the 500ms layout debounce with a real drag.
    await act(async () => {
      (h.canvasProps.current!['onPositionsChange'] as (p: CanvasPositions) => void)(dragged);
    });
    // The pre-apply flush loses the revision race: the layout PUT returns 409, which reloads
    // the draft and drops the proposal preview.
    h.saveWorkbench.mockImplementationOnce(async () => {
      throw new ApiRequestError(409, { error: 'revision_conflict' } as never);
    });

    await click(container.querySelector<HTMLButtonElement>('[data-test-apply-proposal]') ?? undefined);
    await flushTasks();

    // The stale proposal must never be written, marked applied, or announced as success.
    expect(h.mutateCalls).toHaveLength(0);
    expect(h.applyProposalResult).not.toBeNull();
    expect(h.applyProposalResult!.ok).toBe(false);
    expect(h.applyProposalResult!.message).toBe(PROPOSAL_CONFLICT_MESSAGE);
    expect(container.textContent).not.toContain('已应用到画布');
  });
});

describe('preview layout init guard during discard (Issue #120 P2-1)', () => {
  it('does not resurrect a stale preview layout when a discard lands during initPreviewLayout', async () => {
    const container = await mountApp();
    const basePositions = { ...h.server.current.positions };
    // Force the preview to open with no layout, so the next tidy must initialise one.
    h.initPreviewLayout.mockImplementationOnce(async () => null as never);
    await enterPreview(container);
    expect(container.textContent).toContain('应用到画布');
    expect(h.saveCalls).toHaveLength(0);

    // Defer the tidy's initPreviewLayout so a discard can land mid-await.
    const gate = deferred<void>();
    h.initPreviewLayout.mockImplementationOnce(async (arg) => {
      await gate.promise;
      return h.actualInitPreviewLayout(arg);
    });
    await click(buttonByText(container, '整理画布'));
    await flushTasks();

    // Discard while the init is still pending.
    await click(buttonByText(container, '放弃'));
    await flushTasks();
    expect(container.textContent).not.toContain('应用到画布');
    expect(h.canvasProps.current!['positions']).toEqual(basePositions);

    // The late init result must not re-create the stale preview layout.
    await act(async () => {
      gate.resolve();
    });
    await flushTasks();
    expect(container.textContent).not.toContain('应用到画布');
    expect(h.canvasProps.current!['positions']).toEqual(basePositions);
    expect(h.saveCalls).toHaveLength(0);
  });
});
