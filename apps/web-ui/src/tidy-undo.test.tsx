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
  const emptyDiff = (): GraphDiff => ({
    addedNodes: [],
    removedNodeIds: [],
    modifiedNodes: [],
    addedEdges: [],
    removedEdgeIds: [],
    modifiedEdges: [],
    variants: [],
    promotedSkillIds: [],
    blackboardChanged: false,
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
    undoResult: null as {
      revision: number;
      graph: GraphIR;
      positions?: CanvasPositions;
      canUndo: boolean;
      canRedo: boolean;
    } | null,
    redoResult: null as {
      revision: number;
      graph: GraphIR;
      positions?: CanvasPositions;
      canUndo: boolean;
      canRedo: boolean;
    } | null,
  };
  return {
    server,
    makeGraph,
    emptyBoard,
    emptyDiff,
    canvasProps: { current: null as Record<string, unknown> | null },
    stepEditProps: { current: null as Record<string, unknown> | null },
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
    scenario: 'add' as 'add' | 'modify' | 'delete',
    saveCalls: [] as Array<Record<string, unknown>>,
    mutateCalls: [] as Array<Record<string, unknown>>,
    undoCalls: [] as Array<Record<string, unknown>>,
    redoCalls: [] as Array<Record<string, unknown>>,
    getWorkbench: vi.fn(async () => ({
      graph: server.current.graph,
      blackboard: server.current.blackboard,
      positions: server.current.positions,
      revision: server.current.revision,
      canUndo: server.current.canUndo,
      canRedo: server.current.canRedo,
    })),
    saveWorkbench: vi.fn(async (request: Record<string, unknown>) => {
      h.saveCalls.push(request);
      server.current.positions = request['positions'] as CanvasPositions;
      server.current.revision += 1;
      server.current.canUndo = true;
      return {
        revision: server.current.revision,
        blackboard: server.current.blackboard,
        canRedo: false,
      };
    }),
    mutateWorkbench: vi.fn(async (request: Record<string, unknown>) => {
      if (request['dryRun'] === true) {
        let diff = h.emptyDiff();
        if (h.scenario === 'add') {
          const addedEdge = edge('e-new', 'b', 's2', 'artifact_to_step');
          diff = {
            ...diff,
            addedNodes: [h.newStep],
            addedEdges: [addedEdge],
          };
        } else if (h.scenario === 'modify') {
          diff = {
            ...diff,
            modifiedNodes: [
              {
                nodeId: 's1',
                before: step('s1'),
                after: { ...step('s1'), label: 'renamed' },
              },
            ],
          };
        } else {
          diff = { ...diff, removedNodeIds: ['b'], removedEdgeIds: ['e2'] };
        }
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
      let graph = server.current.graph;
      let diff = h.emptyDiff();
      if (h.scenario === 'add') {
        const created = edge('e-new', 'b', 's2', 'artifact_to_step');
        graph = {
          ...graph,
          nodes: [...graph.nodes, h.newStep],
          edges: [...graph.edges, created],
        };
        diff = { ...diff, addedNodes: [h.newStep], addedEdges: [created] };
      } else if (h.scenario === 'modify') {
        graph = {
          ...graph,
          nodes: graph.nodes.map((node) =>
            node.id === 's1' ? { ...node, label: 'renamed' } : node,
          ),
        };
        diff = {
          ...diff,
          modifiedNodes: [
            { nodeId: 's1', before: step('s1'), after: { ...step('s1'), label: 'renamed' } },
          ],
        };
      } else {
        graph = {
          ...graph,
          nodes: graph.nodes.filter((node) => node.id !== 'b'),
          edges: graph.edges.filter((candidate) => candidate.id !== 'e2'),
        };
        diff = { ...diff, removedNodeIds: ['b'], removedEdgeIds: ['e2'] };
      }
      server.current.graph = graph;
      server.current.revision += 1;
      server.current.canUndo = true;
      server.current.canRedo = false;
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
    undoWorkbench: vi.fn(async (request: Record<string, unknown>) => {
      h.undoCalls.push(request);
      const preset = server.undoResult;
      const graph = preset?.graph ?? server.current.graph;
      const result: Record<string, unknown> = {
        revision: preset?.revision ?? server.current.revision + 1,
        graph,
        blackboard: server.current.blackboard,
        canUndo: preset?.canUndo ?? false,
        canRedo: preset?.canRedo ?? true,
        diff: h.emptyDiff(),
      };
      if (preset !== null && preset !== undefined && 'positions' in preset) {
        result['positions'] = preset.positions;
      }
      if (preset?.positions !== undefined) {
        server.current.positions = preset.positions;
      }
      return result;
    }),
    redoWorkbench: vi.fn(async (request: Record<string, unknown>) => {
      h.redoCalls.push(request);
      const preset = server.redoResult;
      const graph = preset?.graph ?? server.current.graph;
      const result: Record<string, unknown> = {
        revision: preset?.revision ?? server.current.revision + 1,
        graph,
        blackboard: server.current.blackboard,
        canUndo: preset?.canUndo ?? true,
        canRedo: preset?.canRedo ?? false,
        diff: h.emptyDiff(),
      };
      if (preset !== null && preset !== undefined && 'positions' in preset) {
        result['positions'] = preset.positions;
      }
      if (preset?.positions !== undefined) {
        server.current.positions = preset.positions;
      }
      return result;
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
    undoWorkbench: h.undoWorkbench,
    redoWorkbench: h.redoWorkbench,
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
  const Canvas = react.forwardRef((props: Record<string, unknown>, ref: unknown) => {
    h.canvasProps.current = props;
    react.useImperativeHandle(ref as never, () => ({
      zoomIn: () => undefined,
      zoomOut: () => undefined,
      getViewport: () => ({ x: 0, y: 0, zoom: 1 }),
      setViewport: () => undefined,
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
    );
  });
  return { ...actual, Canvas };
});

vi.mock('./shell/WorkflowAgentPanel.js', async () => {
  const react = await import('react');
  return {
    WorkflowAgentPanel: (props: Record<string, unknown>) => {
      return react.createElement(
        'div',
        { 'data-test-agent': 'true' },
        react.createElement(
          'button',
          {
            type: 'button',
            'data-test-propose': 'true',
            onClick: () =>
              (props['onPreviewProposal'] as (id: string, m: GraphMutation[], s: string, c: string[]) => void)?.(
                'proposal-1',
                [],
                '调整工作流',
                [],
              ),
          },
          'propose',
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

import { layoutGraph, relaxOverlaps, resolveNodeSizes } from '@secondloop/ui-canvas';
import { App } from './App.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const roots: Array<ReturnType<typeof createRoot>> = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await act(async () => root.unmount());
  document.body.innerHTML = '';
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
  h.server.undoResult = null;
  h.server.redoResult = null;
  h.scenario = 'add';
  h.canvasProps.current = null;
  h.stepEditProps.current = null;
  h.saveCalls = [];
  h.mutateCalls = [];
  h.undoCalls = [];
  h.redoCalls = [];
  h.getWorkbench.mockClear();
  h.saveWorkbench.mockClear().mockImplementation(async (request: Record<string, unknown>) => {
    h.saveCalls.push(request);
    h.server.current.positions = request['positions'] as CanvasPositions;
    h.server.current.revision += 1;
    h.server.current.canUndo = true;
    return {
      revision: h.server.current.revision,
      blackboard: h.server.current.blackboard,
      canRedo: false,
    };
  });
  h.mutateWorkbench.mockClear();
  h.undoWorkbench.mockClear();
  h.redoWorkbench.mockClear();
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

function buttonByTitle(container: HTMLElement, title: string): HTMLButtonElement | undefined {
  return container.querySelector(`button[title="${title}"]`) as HTMLButtonElement | undefined;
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

describe('undo/redo coordinates (Issue #120 §3)', () => {
  it('restores positions immediately on undo and redo', async () => {
    const container = await mountApp();
    const undonePositions = {
      a: { x: 11, y: 12 },
      s1: { x: 400, y: 12 },
      b: { x: 700, y: 12 },
    };
    const redonePositions = {
      a: { x: 0, y: 0 },
      s1: { x: 324, y: 0 },
      b: { x: 604, y: 0 },
    };
    h.server.undoResult = {
      revision: 2,
      graph: h.server.current.graph,
      positions: undonePositions,
      canUndo: false,
      canRedo: true,
    };
    h.server.redoResult = {
      revision: 3,
      graph: h.server.current.graph,
      positions: redonePositions,
      canUndo: true,
      canRedo: false,
    };

    await click(buttonByTitle(container, '撤销上一次修改工作流'));
    await flushTasks();
    expect(h.undoCalls).toHaveLength(1);
    expect(h.canvasProps.current!['positions']).toEqual(undonePositions);

    await click(buttonByTitle(container, '重做'));
    await flushTasks();
    expect(h.redoCalls).toHaveLength(1);
    expect(h.canvasProps.current!['positions']).toEqual(redonePositions);
  });

  it('degrades gracefully when an older undo response omits positions', async () => {
    const container = await mountApp();
    const basePositions = { ...h.server.current.positions };
    h.server.undoResult = {
      revision: 2,
      graph: h.server.current.graph,
      canUndo: false,
      canRedo: true,
    };
    await click(buttonByTitle(container, '撤销上一次修改工作流'));
    await flushTasks();
    expect(h.undoCalls).toHaveLength(1);
    expect(h.canvasProps.current!['positions']).toEqual(basePositions);
  });
});

describe('manual tidy (Issue #120 §3/§6)', () => {
  it('saves a manual tidy as one pushUndo:true step and adopts the layout', async () => {
    const container = await mountApp();
    const graph = h.server.current.graph;
    const nodeSizes = resolveNodeSizes(graph.nodes, new Map());
    const expected = relaxOverlaps(await layoutGraph(graph, { nodeSizes }), { nodeSizes });
    await click(buttonByText(container, '整理画布'));
    await flushTasks();
    expect(h.saveCalls).toHaveLength(1);
    expect(h.saveCalls[0]?.['pushUndo']).toBe(true);
    expect(h.saveCalls[0]?.['positions']).toEqual(expected);
    expect(h.canvasProps.current!['positions']).toEqual(expected);
  });

  it('skips saving for an empty graph, a single node, and a no-op tidy', async () => {
    // Single node
    h.server.current.graph = {
      ...h.makeGraph(),
      nodes: [artifact('only')],
      edges: [],
    };
    h.server.current.positions = { only: { x: 0, y: 0 } };
    const single = await mountApp();
    await click(buttonByText(single, '整理画布'));
    await flushTasks();
    expect(h.saveCalls).toHaveLength(0);

    // Empty graph
    h.server.current.graph = { ...h.makeGraph(), nodes: [], edges: [] };
    h.server.current.positions = {};
    const empty = await mountApp();
    await click(buttonByText(empty, '整理画布'));
    await flushTasks();
    expect(h.saveCalls).toHaveLength(0);

    // No-op: positions already equal the tidy result.
    const graph = h.makeGraph();
    const nodeSizes = resolveNodeSizes(graph.nodes, new Map());
    const laid = relaxOverlaps(await layoutGraph(graph, { nodeSizes }), { nodeSizes });
    h.server.current.graph = graph;
    h.server.current.positions = laid;
    const noop = await mountApp();
    await click(buttonByText(noop, '整理画布'));
    await flushTasks();
    expect(h.saveCalls).toHaveLength(0);
  });
});

describe('apply + incremental layout (Issue #120 §4)', () => {
  it('merges graph apply + incremental layout into one undo row and keeps old coordinates exact', async () => {
    const container = await mountApp();
    const basePositions = { ...h.server.current.positions };
    await enterPreview(container);
    await click(buttonByText(container, '应用到画布'));
    await flushTasks();

    expect(h.mutateCalls).toHaveLength(1);
    expect(h.saveCalls).toHaveLength(1);
    expect(h.saveCalls[0]?.['pushUndo']).toBe(false);
    const savedPositions = h.saveCalls[0]?.['positions'] as CanvasPositions;
    expect(savedPositions['a']).toEqual(basePositions['a']);
    expect(savedPositions['s1']).toEqual(basePositions['s1']);
    expect(savedPositions['b']).toEqual(basePositions['b']);
    expect(savedPositions['s2']).toBeDefined();
    expect(savedPositions['s2']!.x).toBeGreaterThan(basePositions['b']!.x);
    expect(h.canvasProps.current!['positions']).toEqual(savedPositions);

    // One undo restores both graph and coordinates.
    h.server.undoResult = {
      revision: h.server.current.revision + 1,
      graph: h.makeGraph(),
      positions: basePositions,
      canUndo: false,
      canRedo: true,
    };
    await click(buttonByTitle(container, '撤销上一次修改工作流'));
    await flushTasks();
    expect(h.canvasProps.current!['positions']).toEqual(basePositions);
  });

  it('leaves every coordinate untouched when a batch adds no nodes', async () => {
    h.scenario = 'modify';
    const container = await mountApp();
    const basePositions = { ...h.server.current.positions };
    await enterPreview(container);
    await click(buttonByText(container, '应用到画布'));
    await flushTasks();

    expect(h.mutateCalls).toHaveLength(1);
    expect(h.saveCalls).toHaveLength(0);
    expect(h.canvasProps.current!['positions']).toEqual(basePositions);
  });
});

describe('#82 hold apply (Issue #120 §2/§5)', () => {
  it('keeps held coordinates in memory and merges them into the same undo step on apply', async () => {
    const container = await mountApp();
    await click(container.querySelector<HTMLButtonElement>('[data-test-open-step-edit]') ?? undefined);
    await flushTasks();
    const drawerProps = h.stepEditProps.current!;

    await act(async () => {
      await (drawerProps['onBeforePreview'] as () => Promise<number>)();
      (drawerProps['onLayoutHoldChange'] as (held: boolean) => void)(true);
    });
    const heldPositions = {
      a: { x: 10, y: 20 },
      s1: { x: 350, y: 20 },
      b: { x: 640, y: 20 },
    };
    await act(async () => {
      (h.canvasProps.current!['onPositionsChange'] as (p: CanvasPositions) => void)(heldPositions);
    });
    expect(h.saveCalls).toHaveLength(0);
    expect(h.canvasProps.current!['positions']).toEqual(heldPositions);

    // The #82 hook's mutate already landed on the server (pushUndo:true); App then reloads
    // and writes held coordinates with pushUndo:false into that same undo row.
    const mutatedGraph = {
      ...h.server.current.graph,
      nodes: h.server.current.graph.nodes.map((node) =>
        node.id === 's1' ? { ...node, label: 'renamed' } : node,
      ),
    };
    h.server.current.graph = mutatedGraph;
    h.server.current.revision = 2;
    h.server.current.canUndo = true;
    await act(async () => {
      (drawerProps['onApplied'] as () => void)();
    });
    await flushTasks();

    expect(h.saveCalls).toHaveLength(1);
    expect(h.saveCalls[0]?.['pushUndo']).toBe(false);
    expect(h.saveCalls[0]?.['baseRevision']).toBe(2);
    expect(h.saveCalls[0]?.['positions']).toEqual(heldPositions);
    expect(h.canvasProps.current!['positions']).toEqual(heldPositions);

    // A single undo restores the pre-apply coordinates and graph.
    h.server.undoResult = {
      revision: 3,
      graph: h.makeGraph(),
      positions: { a: { x: 0, y: 0 }, s1: { x: 324, y: 0 }, b: { x: 604, y: 0 } },
      canUndo: false,
      canRedo: true,
    };
    await click(buttonByTitle(container, '撤销上一次修改工作流'));
    await flushTasks();
    expect(h.canvasProps.current!['positions']).toEqual({
      a: { x: 0, y: 0 },
      s1: { x: 324, y: 0 },
      b: { x: 604, y: 0 },
    });
  });
});

describe('hold lifecycle and legacy positions (Issue #120 P1-4/P2-3)', () => {
  it('undo releases an open #82 hold so the undone coordinates are visible', async () => {
    const container = await mountApp();
    await click(container.querySelector<HTMLButtonElement>('[data-test-open-step-edit]') ?? undefined);
    await flushTasks();
    const drawerProps = h.stepEditProps.current;
    expect(drawerProps).not.toBeNull();

    await act(async () => {
      await (drawerProps!['onBeforePreview'] as () => Promise<number>)();
      (drawerProps!['onLayoutHoldChange'] as (held: boolean) => void)(true);
    });
    const held = {
      a: { x: 10, y: 20 },
      s1: { x: 350, y: 20 },
      b: { x: 640, y: 20 },
    };
    await act(async () => {
      (h.canvasProps.current!['onPositionsChange'] as (p: CanvasPositions) => void)(held);
    });
    expect(h.canvasProps.current!['positions']).toEqual(held);
    expect(h.canvasProps.current!['suppressAutoRelax']).toBe(true);

    const undone = {
      a: { x: 1, y: 2 },
      s1: { x: 300, y: 2 },
      b: { x: 600, y: 2 },
    };
    h.server.undoResult = {
      revision: 2,
      graph: h.server.current.graph,
      positions: undone,
      canUndo: false,
      canRedo: true,
    };
    await click(buttonByTitle(container, '撤销上一次修改工作流'));
    await flushTasks();

    // Without releasing the hold the canvas would still render `heldPositions`.
    expect(h.canvasProps.current!['positions']).toEqual(undone);
    expect(h.canvasProps.current!['suppressAutoRelax']).toBe(false);
  });

  it('undo during the #82 opening await window does not let its late hold cover the undone layout (P2-2)', async () => {
    const container = await mountApp();
    await click(container.querySelector<HTMLButtonElement>('[data-test-open-step-edit]') ?? undefined);
    await flushTasks();
    const drawerProps = h.stepEditProps.current!;

    // Arm a drag so the #82 opening flush is a real PUT we can hold unresolved.
    const dragged = { a: { x: 10, y: 20 }, s1: { x: 350, y: 20 }, b: { x: 640, y: 20 } };
    await act(async () => {
      (h.canvasProps.current!['onPositionsChange'] as (p: CanvasPositions) => void)(dragged);
    });

    let releaseSave!: () => void;
    h.saveWorkbench.mockImplementationOnce(async (request: Record<string, unknown>) => {
      h.saveCalls.push(request);
      await new Promise<void>((resolve) => {
        releaseSave = resolve;
      });
      h.server.current.positions = request['positions'] as CanvasPositions;
      h.server.current.revision += 1;
      h.server.current.canUndo = true;
      return {
        revision: h.server.current.revision,
        blackboard: h.server.current.blackboard,
        canRedo: false,
      };
    });

    // Start the opening; it parks on the flush above.
    let previewPromise!: Promise<number>;
    await act(async () => {
      previewPromise = (drawerProps['onBeforePreview'] as () => Promise<number>)();
    });
    await flushTasks();

    // Undo while the opening await window is still open.
    const undone = { a: { x: 1, y: 2 }, s1: { x: 300, y: 2 }, b: { x: 600, y: 2 } };
    h.server.undoResult = {
      revision: 2,
      graph: h.server.current.graph,
      positions: undone,
      canUndo: false,
      canRedo: true,
    };
    await click(buttonByTitle(container, '撤销上一次修改工作流'));

    // Release the held flush; both the opening and the undo now continue.
    await act(async () => {
      releaseSave();
    });
    await act(async () => {
      await previewPromise;
    });
    await flushTasks();

    // The late hold must not exist: the undone coordinates stay visible.
    expect(h.canvasProps.current!['positions']).toEqual(undone);
    expect(h.canvasProps.current!['suppressAutoRelax']).toBe(false);
  });

  it('keeps the on-screen coordinates when a legacy undo returns an empty positions map', async () => {
    const container = await mountApp();
    const basePositions = { ...h.server.current.positions };
    h.server.undoResult = {
      revision: 2,
      graph: h.server.current.graph,
      positions: {},
      canUndo: false,
      canRedo: true,
    };
    await click(buttonByTitle(container, '撤销上一次修改工作流'));
    await flushTasks();
    expect(h.canvasProps.current!['positions']).toEqual(basePositions);
  });
});
