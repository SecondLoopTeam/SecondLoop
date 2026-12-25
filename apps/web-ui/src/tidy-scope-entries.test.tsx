// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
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
  const makeGraph = (graphId = 'g1'): GraphIR => ({
    graphId,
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
  interface GraphState {
    graph: GraphIR;
    blackboard: BlackboardSnapshot;
    positions: CanvasPositions;
    revision: number;
    canUndo: boolean;
    canRedo: boolean;
  }
  const defaultState = (graphId = 'g1'): GraphState => ({
    graph: makeGraph(graphId),
    blackboard: emptyBoard(),
    positions: { a: { x: 0, y: 0 }, s1: { x: 324, y: 0 }, b: { x: 604, y: 0 } },
    revision: 1,
    canUndo: true,
    canRedo: false,
  });
  const server = {
    graphs: new Map<string, GraphState>([['g1', defaultState()]]),
    revisions: new Map<string, number>([['g1', 1]]),
    undoResult: null as Record<string, unknown> | null,
    redoResult: null as Record<string, unknown> | null,
  };
  const newStep = {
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
  };
  return {
    makeGraph,
    emptyBoard,
    emptyDiff,
    defaultState,
    server,
    newStep,
    canvasProps: { current: null as Record<string, unknown> | null },
    drawerProps: { current: null as Record<string, unknown> | null },
    agentProps: { current: null as Record<string, unknown> | null },
    importGraphId: 'g-import',
    proposeMutations: [] as GraphMutation[],
    previewRemovedIds: [] as string[],
    saveCalls: [] as Array<Record<string, unknown>>,
    mutateCalls: [] as Array<Record<string, unknown>>,
    dryRunCalls: [] as Array<Record<string, unknown>>,
    undoCalls: [] as Array<Record<string, unknown>>,
    redoCalls: [] as Array<Record<string, unknown>>,
    createBuildJob: vi.fn(async () => ({ creationId: 'job-1', graphId: 'g-ai' })),
    getWorkbench: vi.fn(async (graphId?: string) => {
      const id = graphId ?? 'g1';
      const state = server.graphs.get(id) ?? defaultState(id);
      return {
        graph: state.graph,
        blackboard: state.blackboard,
        positions: state.positions,
        revision: state.revision,
        canUndo: state.canUndo,
        canRedo: state.canRedo,
      };
    }),
    saveWorkbench: vi.fn(async (request: Record<string, unknown>) => {
      h.saveCalls.push(request);
      const graphId = (request['graphId'] as string | undefined) ?? 'g1';
      const current = server.graphs.get(graphId) ?? defaultState(graphId);
      const nextRevision = current.revision + 1;
      server.graphs.set(graphId, {
        ...current,
        positions: request['positions'] as CanvasPositions,
        revision: nextRevision,
        canUndo: true,
      });
      return {
        revision: nextRevision,
        blackboard: current.blackboard,
        canRedo: false,
      };
    }),
    mutateWorkbench: vi.fn(async (request: Record<string, unknown>) => {
      if (request['dryRun'] === true) {
        h.dryRunCalls.push(request);
        const addedEdge = edge('e-new', 'b', 's2', 'artifact_to_step');
        const diff: GraphDiff = {
          ...emptyDiff(),
          addedNodes: [h.newStep],
          addedEdges: [addedEdge],
          removedNodeIds: [...h.previewRemovedIds],
        };
        const id = (request['graphId'] as string | undefined) ?? 'g1';
        const state = server.graphs.get(id) ?? defaultState(id);
        return {
          graph: state.graph,
          blackboard: state.blackboard,
          diff,
          diagnostics: [],
          issues: [],
          canUndo: false,
          canRedo: false,
        };
      }
      h.mutateCalls.push(request);
      const id = (request['graphId'] as string | undefined) ?? 'g1';
      const state = server.graphs.get(id) ?? defaultState(id);
      const nextRevision = state.revision + 1;
      server.graphs.set(id, { ...state, revision: nextRevision, canUndo: true });
      return {
        revision: nextRevision,
        graph: state.graph,
        blackboard: state.blackboard,
        diff: emptyDiff(),
        diagnostics: [],
        issues: [],
        canUndo: true,
        canRedo: false,
      };
    }),
    undoWorkbench: vi.fn(async (request: Record<string, unknown>) => {
      h.undoCalls.push(request);
      const preset = server.undoResult;
      const graphId = (request['graphId'] as string | undefined) ?? 'g1';
      const state = server.graphs.get(graphId) ?? defaultState(graphId);
      const result: Record<string, unknown> = {
        revision: (preset?.['revision'] as number | undefined) ?? state.revision + 1,
        graph: (preset?.['graph'] as GraphIR | undefined) ?? state.graph,
        blackboard: state.blackboard,
        canUndo: (preset?.['canUndo'] as boolean | undefined) ?? false,
        canRedo: (preset?.['canRedo'] as boolean | undefined) ?? true,
        diff: emptyDiff(),
      };
      if (preset !== null && 'positions' in preset) result['positions'] = preset['positions'];
      if (preset?.['positions'] !== undefined) {
        server.graphs.set(graphId, { ...state, positions: preset['positions'] as CanvasPositions });
      }
      return result;
    }),
    redoWorkbench: vi.fn(async (request: Record<string, unknown>) => {
      h.redoCalls.push(request);
      const preset = server.redoResult;
      const graphId = (request['graphId'] as string | undefined) ?? 'g1';
      const state = server.graphs.get(graphId) ?? defaultState(graphId);
      const result: Record<string, unknown> = {
        revision: (preset?.['revision'] as number | undefined) ?? state.revision + 1,
        graph: (preset?.['graph'] as GraphIR | undefined) ?? state.graph,
        blackboard: state.blackboard,
        canUndo: (preset?.['canUndo'] as boolean | undefined) ?? true,
        canRedo: (preset?.['canRedo'] as boolean | undefined) ?? false,
        diff: emptyDiff(),
      };
      if (preset !== null && 'positions' in preset) result['positions'] = preset['positions'];
      if (preset?.['positions'] !== undefined) {
        server.graphs.set(graphId, { ...state, positions: preset['positions'] as CanvasPositions });
      }
      return result;
    }),
    listWorkflows: vi.fn(async () => ({
      workflows: [{ graphId: 'g1', name: 'W', createdAt: '', updatedAt: '', nodeCount: 3 }],
      activeGraphId: 'g1',
    })),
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
    createBuildJob: h.createBuildJob,
    listWorkflows: h.listWorkflows,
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
    abandonBuildJob: vi.fn(async () => undefined),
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
        'span',
        { 'data-test-selected-ids': 'true' },
        JSON.stringify(props['selectedNodeIds'] ?? []),
      ),
      react.createElement(
        'button',
        {
          type: 'button',
          'data-test-select-nodes': 'true',
          onClick: () =>
            (props['onNodeSelectionChange'] as ((ids: string[]) => void) | undefined)?.(['a', 's1']),
        },
        'select-a-s1',
      ),
      react.createElement(
        'button',
        {
          type: 'button',
          'data-test-select-one': 'true',
          onClick: () =>
            (props['onNodeSelectionChange'] as ((ids: string[]) => void) | undefined)?.(['a']),
        },
        'select-a',
      ),
      react.createElement(
        'button',
        {
          type: 'button',
          'data-test-clear-selection': 'true',
          onClick: () =>
            (props['onNodeSelectionChange'] as ((ids: string[]) => void) | undefined)?.([]),
        },
        'clear',
      ),
    );
  });
  return { ...actual, Canvas };
});

vi.mock('./shell/NodeDetailDrawer.js', async () => {
  const react = await import('react');
  return {
    NodeDetailDrawer: (props: Record<string, unknown>) => {
      h.drawerProps.current = props;
      const node = props['node'] as { id?: string } | undefined;
      return react.createElement('div', { 'data-test-node-drawer': String(node?.id ?? '') });
    },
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
      );
    },
  };
});

vi.mock('./shell/StepEditDrawer.js', async () => {
  const react = await import('react');
  return {
    StepEditDrawer: (props: Record<string, unknown>) =>
      react.createElement('div', { 'data-test-step-edit': String(props['nodeId'] ?? '') }),
  };
});

vi.mock('./shell/ImportWorkflowWizard.js', async () => {
  const react = await import('react');
  return {
    ImportWorkflowWizard: (props: Record<string, unknown>) =>
      react.createElement(
        'button',
        {
          type: 'button',
          'data-test-import': 'true',
          onClick: () =>
            (props['onImported'] as ((r: { graphId: string; name: string }) => void) | undefined)?.({
              graphId: h.importGraphId,
              name: '导入流程',
            }),
        },
        'import',
      ),
  };
});

import { App } from './App.js';
import { layoutSelection, resolveNodeSizes } from '@secondloop/ui-canvas';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const roots: Array<ReturnType<typeof createRoot>> = [];
const originalEventSource = globalThis.EventSource;

class FakeEventSource {
  static instances: FakeEventSource[] = [];
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent<string>) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  closed = false;
  constructor(readonly url: string) {
    FakeEventSource.instances.push(this);
  }
  close(): void {
    this.closed = true;
  }
  emit(payload: unknown): void {
    this.onmessage?.({ data: JSON.stringify(payload) } as MessageEvent<string>);
  }
}

afterEach(async () => {
  for (const root of roots.splice(0)) await act(async () => root.unmount());
  document.body.innerHTML = '';
  vi.useRealTimers();
  globalThis.EventSource = originalEventSource;
  window.history.replaceState(null, '', '/');
});

beforeEach(() => {
  FakeEventSource.instances = [];
  globalThis.EventSource = FakeEventSource as unknown as typeof EventSource;
  h.server.graphs = new Map([['g1', h.defaultState()]]);
  h.server.undoResult = null;
  h.server.redoResult = null;
  h.canvasProps.current = null;
  h.drawerProps.current = null;
  h.agentProps.current = null;
  h.importGraphId = 'g-import';
  h.proposeMutations = [
    { kind: 'addStep', node: h.newStep },
    { kind: 'connect', edge: { source: 'b', target: 's2', slot: 'source', kind: 'data' } },
  ];
  h.previewRemovedIds = [];
  h.saveCalls = [];
  h.mutateCalls = [];
  h.dryRunCalls = [];
  h.undoCalls = [];
  h.redoCalls = [];
  h.getWorkbench.mockClear();
  h.saveWorkbench.mockClear();
  h.mutateWorkbench.mockClear();
  h.undoWorkbench.mockClear();
  h.redoWorkbench.mockClear();
  h.createBuildJob.mockClear();
  h.listWorkflows.mockClear();
  window.history.replaceState(null, '', '/');
});

async function flushTasks(): Promise<void> {
  for (let i = 0; i < 8; i += 1) {
    await act(async () => {
      // Under fake timers a real `setTimeout(0)` never resolves; advance the fake clock
      // instead so the promise chain still drains between React commits.
      if (vi.isFakeTimers()) {
        await vi.advanceTimersByTimeAsync(0);
      } else {
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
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

function tidyTopBar(container: HTMLElement): HTMLButtonElement | undefined {
  return buttonByText(container, '整理画布') ?? buttonByText(container, '整理所选');
}

function floatingTidy(container: HTMLElement): HTMLButtonElement | undefined {
  return container.querySelector('button[data-tidy-entry="floating"]') as HTMLButtonElement | undefined;
}

async function click(el: HTMLElement | undefined): Promise<void> {
  if (el === undefined) throw new Error('element not found');
  await act(async () => {
    el.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
}

async function pressShortcut(init: KeyboardEventInit): Promise<void> {
  await act(async () => {
    window.dispatchEvent(new KeyboardEvent('keydown', init));
  });
}

async function selectNodes(container: HTMLElement): Promise<void> {
  await click(container.querySelector<HTMLButtonElement>('[data-test-select-nodes]') ?? undefined);
}

async function selectOne(container: HTMLElement): Promise<void> {
  await click(container.querySelector<HTMLButtonElement>('[data-test-select-one]') ?? undefined);
}

async function enterPreview(container: HTMLElement): Promise<void> {
  await click(container.querySelector<HTMLButtonElement>('[data-test-propose]') ?? undefined);
  await flushTasks();
}

/** Open the collapsed shared-settings rail. */
async function openRail(container: HTMLElement): Promise<void> {
  const trigger = Array.from(container.querySelectorAll('button')).find((candidate) =>
    (candidate.textContent ?? '').includes('共享设定'),
  );
  await click(trigger as HTMLButtonElement | undefined);
}

function setInputValue(input: HTMLInputElement, value: string): void {
  const descriptor = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input) as object, 'value');
  descriptor?.set?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

describe('tidy scope and four entries (Issue #120 §5)', () => {
  it('derives 整理所选 vs 整理画布 and closes the single-node drawer at >=2 selected', async () => {
    const container = await mountApp();
    expect(tidyTopBar(container)?.textContent).toContain('整理画布');
    expect(floatingTidy(container)?.getAttribute('aria-label')).toBe('整理画布 (Tidy canvas)');

    await selectOne(container);
    expect(container.querySelector('[data-test-node-drawer="a"]')).not.toBeNull();
    expect(tidyTopBar(container)?.textContent).toContain('整理画布');

    await selectNodes(container);
    expect(container.querySelector('[data-test-node-drawer]')).toBeNull();
    expect(tidyTopBar(container)?.textContent).toContain('整理所选');
    expect(floatingTidy(container)?.getAttribute('aria-label')).toBe('整理所选 (Tidy selection)');
    expect(h.canvasProps.current?.['selectedNodeIds']).toEqual(['a', 's1']);

    await pressShortcut({ key: 'k', metaKey: true });
    const paletteTidy = container.querySelector('[data-command-id="action:tidy"]');
    expect(paletteTidy?.textContent).toContain('整理所选');
    await pressShortcut({ key: 'Escape' });
  });

  it('uses one guard for snapshot, new draft and in-flight tidy', () => {
    const app = readFileSync('src/App.tsx', 'utf8');
    expect(app).toContain('const tidyDisabled = viewingSnapshot || newDraft || tidying || autoTidying;');
    expect(app).toContain('tidyDisabled={tidyDisabled}');
  });

  it('keeps blank left-drag panning and enables Shift/Cmd/Ctrl click plus Shift box-select', () => {
    const canvas = readFileSync('../../packages/ui-canvas/src/Canvas.tsx', 'utf8');
    expect(canvas).toContain('panOnDrag');
    // Opening the drag-select prop would hijack the default blank-canvas pan.
    expect(canvas).not.toMatch(/selectionOnDrag\s*=/u);
    expect(canvas).toContain('selectionKeyCode="Shift"');
    expect(canvas).toContain('multiSelectionKeyCode={MULTI_SELECTION_KEYS}');
    expect(canvas).toContain("const MULTI_SELECTION_KEYS = ['Shift', 'Meta', 'Control'];");
    expect(canvas).toContain('onSelectionChange={handleSelectionChange}');
    expect(canvas).toContain('onNodeDragStart={readOnly === true ? undefined : handleDragStart}');
    expect(canvas).toMatch(
      /const handleDragStart = useCallback\(\(\) => \{\s*draggingRef\.current = true;\s*clearLayoutAnimation\(\);/u,
    );
  });

  it('selection tidy moves only selected nodes, saves one pushUndo step and fitBounds the selection', async () => {
    const container = await mountApp();
    const before = { ...(h.server.graphs.get('g1')!.positions) };
    await selectNodes(container);
    const fitViewBefore = h.canvasProps.current?.['fitViewKey'];
    const layoutBefore = h.canvasProps.current?.['layoutAnimationKey'];

    await click(buttonByText(container, '整理所选'));
    await flushTasks();

    expect(h.saveCalls).toHaveLength(1);
    expect(h.saveCalls[0]?.['pushUndo']).toBe(true);
    const graph = h.makeGraph();
    const expected = await layoutSelection({
      graph,
      selectedNodeIds: ['a', 's1'],
      positions: before,
      nodeSizes: resolveNodeSizes(graph.nodes, new Map()),
    });
    expect(h.saveCalls[0]?.['positions']).toEqual(expected);
    expect(expected['b']).toEqual(before['b']);
    expect(h.canvasProps.current?.['fitViewKey']).toBe(fitViewBefore);
    expect(h.canvasProps.current?.['focusBounds']).not.toBeNull();
    expect((h.canvasProps.current?.['layoutAnimationKey'] as number)).toBeGreaterThan(
      layoutBefore as number,
    );
    expect(container.textContent).toContain('已整理所选节点');
  });

  it('full tidy from the Shift+Alt+F shortcut uses fitView and one undo step', async () => {
    const container = await mountApp();
    const fitViewBefore = h.canvasProps.current?.['fitViewKey'];
    await pressShortcut({ key: 'f', shiftKey: true, altKey: true });
    await flushTasks();

    expect(h.saveCalls).toHaveLength(1);
    expect(h.saveCalls[0]?.['pushUndo']).toBe(true);
    expect(h.canvasProps.current?.['fitViewKey']).toBeGreaterThan(fitViewBefore as number);
    expect(h.canvasProps.current?.['focusBounds'] ?? null).toBeNull();
  });

  it('command-palette and floating entries execute the same selection scope', async () => {
    const container = await mountApp();
    await selectNodes(container);
    const before = { ...(h.server.graphs.get('g1')!.positions) };
    const graph = h.makeGraph();
    const expected = await layoutSelection({
      graph,
      selectedNodeIds: ['a', 's1'],
      positions: before,
      nodeSizes: resolveNodeSizes(graph.nodes, new Map()),
    });

    await pressShortcut({ key: 'k', metaKey: true });
    await click(container.querySelector<HTMLButtonElement>('[data-command-id="action:tidy"]') ?? undefined);
    await flushTasks();
    expect(h.saveCalls).toHaveLength(1);
    expect(h.saveCalls[0]?.['positions']).toEqual(expected);

    // Reset state and try the floating bar entry.
    h.saveCalls = [];
    h.server.graphs = new Map([['g1', h.defaultState()]]);
    const second = await mountApp();
    await selectNodes(second);
    await click(floatingTidy(second));
    await flushTasks();
    expect(h.saveCalls).toHaveLength(1);
    expect(h.saveCalls[0]?.['pushUndo']).toBe(true);
  });

  it('disables every entry while tidying and protects against re-entry', async () => {
    const container = await mountApp();
    let resolveSave!: (value: {
      revision: number;
      blackboard: BlackboardSnapshot;
      canRedo: boolean;
    }) => void;
    const pending = new Promise<{
      revision: number;
      blackboard: BlackboardSnapshot;
      canRedo: boolean;
    }>((resolve) => {
      resolveSave = resolve;
    });
    h.saveWorkbench.mockImplementationOnce(async (request: Record<string, unknown>) => {
      h.saveCalls.push(request);
      return pending;
    });

    await click(tidyTopBar(container));
    // A second click and the shortcut arrive before the first async save settles.
    await click(tidyTopBar(container));
    await pressShortcut({ key: 'f', shiftKey: true, altKey: true });
    await flushTasks();

    expect(h.saveCalls).toHaveLength(1);
    expect(tidyTopBar(container)?.disabled).toBe(true);
    expect(floatingTidy(container)?.disabled).toBe(true);
    expect(tidyTopBar(container)?.getAttribute('aria-busy')).toBe('true');
    expect(floatingTidy(container)?.getAttribute('aria-busy')).toBe('true');

    await act(async () => {
      resolveSave({ revision: 2, blackboard: h.emptyBoard(), canRedo: false });
    });
    await flushTasks();
    expect(tidyTopBar(container)?.disabled).toBe(false);
  });

  it('keeps every tidy entry disabled in the local new draft', async () => {
    const container = await mountApp();
    const trigger = container.querySelector('header button');
    await click(trigger as HTMLButtonElement);
    await click(buttonByText(container, '新建工作流'));
    await flushTasks();

    expect(tidyTopBar(container)?.disabled).toBe(true);
    // The floating cluster lives over a real canvas, so the empty-draft screen omits it.
    expect(floatingTidy(container)?.disabled ?? true).toBe(true);
    await pressShortcut({ key: 'f', shiftKey: true, altKey: true });
    await flushTasks();
    expect(h.saveCalls).toHaveLength(0);
  });
});

describe('preview selection tidy (Issue #120 §5)', () => {
  it('only updates previewLayout in memory, leaves unselected preview nodes put and fitBounds selection', async () => {
    const container = await mountApp();
    await enterPreview(container);
    expect(container.textContent).toContain('应用到画布');
    const before = { ...(h.canvasProps.current?.['positions'] as CanvasPositions) };
    await selectNodes(container);
    const layoutBefore = h.canvasProps.current?.['layoutAnimationKey'];

    await click(buttonByText(container, '整理所选'));
    await flushTasks();

    expect(h.saveCalls).toHaveLength(0);
    expect(container.textContent).toContain('应用到画布');
    const after = h.canvasProps.current?.['positions'] as CanvasPositions;
    expect(after['b']).toEqual(before['b']);
    expect(after['s2']).toEqual(before['s2']);
    expect(h.canvasProps.current?.['focusBounds']).not.toBeNull();
    expect((h.canvasProps.current?.['layoutAnimationKey'] as number)).toBeGreaterThan(
      layoutBefore as number,
    );
  });

  it('labels a preview tidy by the selection that survives the proposal, never 整理所选 over a full-graph tidy (P2-6)', async () => {
    const container = await mountApp();
    await selectNodes(container);
    // The proposal deletes one of the two selected nodes: only one survives → the tidy must
    // fall back to the whole graph, so the label must say 整理画布, not 整理所选.
    h.previewRemovedIds = ['a'];
    await enterPreview(container);

    expect(tidyTopBar(container)?.textContent).toContain('整理画布');
    expect(tidyTopBar(container)?.textContent).not.toContain('整理所选');
    expect(floatingTidy(container)?.getAttribute('aria-label')).toBe('整理画布 (Tidy canvas)');

    // And the action matches the label: it runs a full-graph preview tidy (in memory only).
    await click(buttonByText(container, '整理画布'));
    await flushTasks();
    expect(h.saveCalls).toHaveLength(0);
    expect(container.textContent).toContain('应用到画布');
  });
});

describe('layout animation wiring (Issue #120 §5)', () => {
  it('bumps the animation key on tidy, undo and redo coordinate restoration', async () => {
    const container = await mountApp();
    const initial = h.canvasProps.current?.['layoutAnimationKey'] as number;
    await click(tidyTopBar(container));
    await flushTasks();
    const afterTidy = h.canvasProps.current?.['layoutAnimationKey'] as number;
    expect(afterTidy).toBeGreaterThan(initial);

    h.server.undoResult = {
      revision: 2,
      graph: h.makeGraph(),
      positions: { a: { x: 5, y: 6 }, s1: { x: 400, y: 6 }, b: { x: 700, y: 6 } },
      canUndo: false,
      canRedo: true,
    };
    h.server.redoResult = {
      revision: 3,
      graph: h.makeGraph(),
      positions: { a: { x: 0, y: 0 }, s1: { x: 324, y: 0 }, b: { x: 604, y: 0 } },
      canUndo: true,
      canRedo: false,
    };
    await click(buttonByTitle(container, '撤销上一次修改工作流'));
    await flushTasks();
    const afterUndo = h.canvasProps.current?.['layoutAnimationKey'] as number;
    expect(afterUndo).toBeGreaterThan(afterTidy);
    await click(buttonByTitle(container, '重做'));
    await flushTasks();
    expect(h.canvasProps.current?.['layoutAnimationKey'] as number).toBeGreaterThan(afterUndo);
  });

  it('pins the animation CSS and its reduced-motion off switch', () => {
    const css = readFileSync('src/styles.css', 'utf8');
    expect(css).toContain('.slc-canvas--animating .react-flow__node');
    expect(css).toContain('transition: transform 220ms cubic-bezier(0.22, 1, 0.36, 1);');
    expect(css).toMatch(
      /@media \(prefers-reduced-motion: reduce\) \{[\s\S]*?\.slc-canvas--animating \.react-flow__node \{\s*transition: none;/u,
    );
  });
});

describe('first-screen / import auto tidy (Issue #120 §4)', () => {
  it('auto-tidies an imported graph with missing coordinates, saves without undo and fits', async () => {
    const container = await mountApp();
    const fitViewBefore = h.canvasProps.current?.['fitViewKey'] as number;
    const animationBefore = h.canvasProps.current?.['layoutAnimationKey'] as number;
    h.server.graphs.set('g-import', {
      graph: h.makeGraph('g-import'),
      blackboard: h.emptyBoard(),
      positions: {},
      revision: 5,
      canUndo: false,
      canRedo: false,
    });

    await click(container.querySelector<HTMLButtonElement>('[data-test-import]') ?? undefined);
    await flushTasks();

    expect(h.saveCalls).toHaveLength(1);
    expect(h.saveCalls[0]?.['pushUndo']).toBe(false);
    const savedPositions = h.saveCalls[0]?.['positions'] as CanvasPositions;
    expect(savedPositions['a']).toBeDefined();
    expect(savedPositions['s1']).toBeDefined();
    expect(savedPositions['b']).toBeDefined();
    expect(h.canvasProps.current?.['fitViewKey'] as number).toBeGreaterThan(fitViewBefore);
    expect(h.canvasProps.current?.['layoutAnimationKey'] as number).toBeGreaterThan(
      animationBefore,
    );
  });

  it('keeps an import that already has complete coordinates exactly as-is', async () => {
    const container = await mountApp();
    const complete = { a: { x: 10, y: 20 }, s1: { x: 330, y: 20 }, b: { x: 610, y: 20 } };
    h.importGraphId = 'g-complete';
    h.server.graphs.set('g-complete', {
      graph: h.makeGraph('g-complete'),
      blackboard: h.emptyBoard(),
      positions: complete,
      revision: 7,
      canUndo: false,
      canRedo: false,
    });
    const fitViewBefore = h.canvasProps.current?.['fitViewKey'] as number;

    await click(container.querySelector<HTMLButtonElement>('[data-test-import]') ?? undefined);
    await flushTasks();

    expect(h.saveCalls).toHaveLength(0);
    expect(h.canvasProps.current?.['positions']).toEqual(complete);
    expect(h.canvasProps.current?.['fitViewKey'] as number).toBeGreaterThan(fitViewBefore);
  });

  it('auto-tidies an AI build that settles with missing coordinates', async () => {
    h.server.graphs.set('g1', {
      graph: { ...h.makeGraph('g1'), nodes: [], edges: [] },
      blackboard: h.emptyBoard(),
      positions: {},
      revision: 1,
      canUndo: false,
      canRedo: false,
    });
    const container = await mountApp();
    const fitViewBefore = (h.canvasProps.current?.['fitViewKey'] as number | undefined) ?? 0;
    const layoutBefore = (h.canvasProps.current?.['layoutAnimationKey'] as number | undefined) ?? 0;
    const textarea = container.querySelector('textarea');
    if (textarea === null) throw new Error('prompt textarea missing');
    await act(async () => {
      const descriptor = Object.getOwnPropertyDescriptor(
        Object.getPrototypeOf(textarea) as object,
        'value',
      );
      descriptor?.set?.call(textarea, '写一份周报');
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await click(buttonByText(container, '生成工作流'));
    await flushTasks();

    h.server.graphs.set('g-ai', {
      graph: h.makeGraph('g-ai'),
      blackboard: h.emptyBoard(),
      positions: {},
      revision: 1,
      canUndo: false,
      canRedo: false,
    });
    const source = FakeEventSource.instances.at(-1);
    if (source === undefined) throw new Error('build stream not opened');
    await act(async () => {
      source.emit({
        kind: 'settled',
        seq: 1,
        ts: Date.now(),
        creationId: 'job-1',
        graphId: 'g-ai',
        stepCount: 3,
        edgeCount: 2,
        repairRounds: 0,
        durationMs: 100,
      });
    });
    await flushTasks();

    expect(h.saveCalls).toHaveLength(1);
    expect(h.saveCalls[0]?.['pushUndo']).toBe(false);
    const savedPositions = h.saveCalls[0]?.['positions'] as CanvasPositions;
    expect(savedPositions['a']).toBeDefined();
    // Distinguish a real post-settle fit from the initial mount fit: the key must advance
    // beyond whatever the first mount already set (> 0 alone is satisfied by mount).
    expect(h.canvasProps.current?.['fitViewKey'] as number).toBeGreaterThan(fitViewBefore);
    expect(h.canvasProps.current?.['layoutAnimationKey'] as number).toBeGreaterThan(layoutBefore);
  });
});

describe('selection tidy ignores deleted-node residue (Issue #120 P2-4)', () => {
  it('drops ghost ids from the saved positions and does not treat them as obstacles', async () => {
    const graph = h.makeGraph();
    const before = { a: { x: 0, y: 0 }, s1: { x: 324, y: 0 }, b: { x: 604, y: 0 } };
    h.server.graphs.set('g1', {
      graph,
      blackboard: h.emptyBoard(),
      positions: { ...before, ghost: { x: 900, y: 900 } },
      revision: 1,
      canUndo: true,
      canRedo: false,
    });
    const container = await mountApp();
    await selectNodes(container);
    await click(buttonByText(container, '整理所选'));
    await flushTasks();

    expect(h.saveCalls).toHaveLength(1);
    const saved = h.saveCalls[0]?.['positions'] as CanvasPositions;
    expect(saved['ghost']).toBeUndefined();
    const expected = await layoutSelection({
      graph,
      selectedNodeIds: ['a', 's1'],
      positions: before,
      nodeSizes: resolveNodeSizes(graph.nodes, new Map()),
    });
    expect(saved).toEqual(expected);
  });
});

describe('shared-settings write preserves a pending drag (Issue #120 P2-4)', () => {
  it('flushes the pending drag before the shared commit instead of dropping it', async () => {
    const container = await mountApp();
    // Drive the two debounces (blackboard 600ms, drag 500ms) with fake timers so their
    // interleaving is exact instead of depending on CI scheduling latency. With real timers a
    // slow `setTimeout(550)` could overshoot the 600ms blackboard debounce, letting the shared
    // commit fire before the drag was even registered (a pure test-timing flake, not a bug).
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
    });
    await openRail(container);
    const keyInput = container.querySelector('input[aria-label="新参数名"]') as HTMLInputElement;
    const valueInput = container.querySelector('input[aria-label="新参数值"]') as HTMLInputElement;
    expect(keyInput).not.toBeNull();
    await act(async () => {
      setInputValue(keyInput, '报告语言');
      setInputValue(valueInput, '简体中文');
    });
    const form = keyInput.closest('form');
    if (form === null) throw new Error('new-param form missing');
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });

    // Advance to 550ms: the 600ms blackboard commit has not fired yet. Register a drag now,
    // inside its own 500ms debounce, so it stays pending at the shared commit.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(550);
    });
    const dragged = { a: { x: 11, y: 22 }, s1: { x: 355, y: 22 }, b: { x: 645, y: 22 } };
    await act(async () => {
      (h.canvasProps.current!['onPositionsChange'] as (p: CanvasPositions) => void)(dragged);
    });

    // Cross the 600ms mark: the blackboard timer fires while the drag's 500ms timer is still
    // pending (it would not fire until ~1050ms), so the shared commit must flush it first.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    await flushTasks();

    // The drag must be persisted (pushUndo:false) before the shared write commits.
    expect(h.saveCalls).toHaveLength(1);
    expect(h.saveCalls[0]?.['pushUndo']).toBe(false);
    expect(h.saveCalls[0]?.['positions']).toEqual(dragged);
    expect(h.mutateCalls).toHaveLength(1);
  });
});
