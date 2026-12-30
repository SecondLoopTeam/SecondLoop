// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  BlackboardSnapshot,
  GraphIR,
  GraphMutation,
  MutateWorkbenchResponse,
  WorkflowSummary,
  WorkflowTemplate,
} from '@secondloop/core';

const h = vi.hoisted(() => {
  const workflows: { list: WorkflowSummary[]; activeGraphId: string | null } = {
    list: [],
    activeGraphId: 'g1',
  };
  const graphs = new Map<string, GraphIR>();
  const templates: { list: WorkflowTemplate[] } = { list: [] };
  const revision = { value: 1 };
  const flags = { canUndo: false, canRedo: false };

  const makeGraph = (graphId: string, nodes: GraphIR['nodes'] = []): GraphIR => ({
    graphId,
    version: 1,
    blackboardSchemaVersion: 1,
    nodes,
    edges: [],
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
  const workflow = (graphId: string, name: string, nodeCount = 0): WorkflowSummary => ({
    graphId,
    name,
    createdAt: '',
    updatedAt: '',
    nodeCount,
  });

  const resetState = (): void => {
    workflows.list = [workflow('g1', 'W')];
    workflows.activeGraphId = 'g1';
    graphs.clear();
    graphs.set('g1', makeGraph('g1'));
    templates.list = [];
    revision.value = 1;
    flags.canUndo = false;
    flags.canRedo = false;
  };

  const emptyDiff = () => ({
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

  const getWorkbench = vi.fn(async (graphId?: string) => {
    const id = graphId ?? workflows.activeGraphId ?? 'g1';
    if (id === 'gone') {
      const { ApiRequestError } = await import('@secondloop/ui-canvas');
      throw new ApiRequestError(404, { error: 'draft_missing' });
    }
    return {
      graph: graphs.get(id) ?? makeGraph(id),
      blackboard: emptyBoard(),
      positions: {},
      revision: id === 'g1' ? revision.value : 1,
      canUndo: flags.canUndo,
      canRedo: flags.canRedo,
    };
  });

  const createWorkflow = vi.fn(
    async (request: { name: string; seed?: string; templateId?: string }) => {
      const graphId = request.seed === 'template' ? `g-tpl-${request.templateId ?? 'x'}` : 'g-new';
      const created = workflow(graphId, request.name);
      workflows.list = [...workflows.list, created];
      graphs.set(graphId, makeGraph(graphId));
      return { workflow: created };
    },
  );

  const mutateWorkbench = vi.fn(
    async (request: {
      graphId?: string;
      baseRevision?: number;
      mutations: GraphMutation[];
      dryRun?: boolean;
    }) => {
      const graphId = request.graphId ?? workflows.activeGraphId ?? 'g1';
      const base = graphs.get(graphId) ?? makeGraph(graphId);
      if (request.dryRun === true) {
        return {
          graph: base,
          blackboard: emptyBoard(),
          diff: {
            addedNodes: [],
            removedNodeIds: [],
            modifiedNodes: [],
            addedEdges: [],
            removedEdgeIds: [],
            modifiedEdges: [],
            variants: [],
            promotedSkillIds: [],
            blackboardChanged: false,
          },
          diagnostics: [],
          issues: [],
          canUndo: false,
          canRedo: false,
        };
      }
      let nodes = [...base.nodes];
      const added: string[] = [];
      for (const mutation of request.mutations) {
        if (mutation.kind === 'addArtifact' || mutation.kind === 'addStep') {
          nodes = [...nodes, mutation.node];
          added.push(mutation.node.id);
        }
      }
      const graph = { ...base, nodes };
      graphs.set(graphId, graph);
      revision.value += 1;
      const result: MutateWorkbenchResponse = {
        revision: revision.value,
        graph,
        blackboard: emptyBoard(),
        diff: {
          addedNodes: added.map((id) => ({ id }) as never),
          removedNodeIds: [],
          modifiedNodes: [],
          addedEdges: [],
          removedEdgeIds: [],
          modifiedEdges: [],
          variants: [],
          promotedSkillIds: [],
          blackboardChanged: false,
        },
        diagnostics: [],
        issues: [],
        canUndo: true,
        canRedo: false,
      };
      return result;
    },
  );

  const deleteWorkflow = vi.fn(async (graphId: string) => {
    workflows.list = workflows.list.filter((entry) => entry.graphId !== graphId);
    workflows.activeGraphId = workflows.list[0]?.graphId ?? null;
    return { workflows: workflows.list, activeGraphId: workflows.activeGraphId };
  });

  const createBuildJob = vi.fn(async (request: { name: string; instruction: string }) => {
    void request;
    return { creationId: 'job-1', graphId: 'g-ai' };
  });

  const listWorkflows = vi.fn(async () => ({
    workflows: workflows.list,
    activeGraphId: workflows.activeGraphId,
  }));

  const listRuns = vi.fn(async (): Promise<{ runs: unknown[]; nextCursor?: string }> => ({
    runs: [],
  }));
  const listPendingApprovals = vi.fn(async (): Promise<{ approvals: unknown[] }> => ({
    approvals: [],
  }));
  const listSkills = vi.fn(async (): Promise<unknown[]> => []);
  const startRun = vi.fn(
    async (_request: { graphId?: string; acknowledgeWarnings?: boolean } = {}) => ({
      runId: 'run-1',
      status: 'queued' as const,
    }),
  );
  const saveWorkbench = vi.fn(
    async (_request?: {
      graphId?: string;
      graph: GraphIR;
      blackboard: BlackboardSnapshot;
      positions?: Record<string, { x: number; y: number }>;
      baseRevision?: number;
    }) => ({
      revision: 2,
      blackboard: emptyBoard(),
      canRedo: false,
    }),
  );
  const undoWorkbench = vi.fn(async () => ({
    revision: 2,
    graph: graphs.get('g1') ?? makeGraph('g1'),
    blackboard: emptyBoard(),
    canUndo: false,
    canRedo: true,
    diff: emptyDiff(),
  }));
  const redoWorkbench = vi.fn(async () => ({
    revision: 3,
    graph: graphs.get('g1') ?? makeGraph('g1'),
    blackboard: emptyBoard(),
    canUndo: true,
    canRedo: false,
    diff: emptyDiff(),
  }));
  const getRun = vi.fn(async (): Promise<unknown> => {
    throw new Error('no run in test');
  });
  const getRunGraph = vi.fn(async (): Promise<unknown> => {
    throw new Error('no run graph in test');
  });
  const issueBrowserLiveViewTicket = vi.fn(async (sessionId: string) => ({
    sessionId,
    embedUrl: `/api/browser/sessions/${sessionId}/live-view?ticket=t1`,
    expiresAt: new Date(Date.now() + 300_000).toISOString(),
  }));
  const submitInterruptionDecision = vi.fn(
    async (): Promise<{
      status: string;
      resolved: boolean;
      resumed: boolean;
      queuePosition?: number;
      waitingAhead?: number;
    }> => ({
      status: 'active',
      resolved: false,
      resumed: false,
    }),
  );
  const resumeBrowserCheckpoint = vi.fn(async () => ({ ok: true, runId: 'run-new' }));
  const releaseBrowserSession = vi.fn(async () => undefined);
  const abortBrowserCheckpoint = vi.fn(async () => ({ ok: true }));
  const getDesktopBrowserStatus = vi.fn();
  const getBrowserSessionWindow = vi.fn();

  const addWorkflow = (graphId: string, name: string, nodeCount = 0): void => {
    workflows.list = [...workflows.list, workflow(graphId, name, nodeCount)];
    graphs.set(graphId, makeGraph(graphId));
  };

  return {
    workflows,
    graphs,
    templates,
    revision,
    flags,
    makeGraph,
    emptyBoard,
    emptyDiff,
    workflow,
    resetState,
    addWorkflow,
    getWorkbench,
    createWorkflow,
    mutateWorkbench,
    deleteWorkflow,
    createBuildJob,
    listWorkflows,
    listRuns,
    listPendingApprovals,
    listSkills,
    startRun,
    saveWorkbench,
    undoWorkbench,
    redoWorkbench,
    getRun,
    getRunGraph,
    issueBrowserLiveViewTicket,
    submitInterruptionDecision,
    resumeBrowserCheckpoint,
    releaseBrowserSession,
    abortBrowserCheckpoint,
    getDesktopBrowserStatus,
    getBrowserSessionWindow,
  };
});

vi.mock('./api.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./api.js')>();
  return {
    ...actual,
    getWorkbench: h.getWorkbench,
    createWorkflow: h.createWorkflow,
    mutateWorkbench: h.mutateWorkbench,
    deleteWorkflow: h.deleteWorkflow,
    createBuildJob: h.createBuildJob,
    listWorkflows: h.listWorkflows,
    listWorkflowTemplates: vi.fn(async () => ({ templates: h.templates.list })),
    listSkills: h.listSkills,
    listRuns: h.listRuns,
    listPendingApprovals: h.listPendingApprovals,
    startRun: h.startRun,
    saveWorkbench: h.saveWorkbench,
    undoWorkbench: h.undoWorkbench,
    redoWorkbench: h.redoWorkbench,
    getRun: h.getRun,
    getRunGraph: h.getRunGraph,
    issueBrowserLiveViewTicket: h.issueBrowserLiveViewTicket,
    getDesktopBrowserStatus: h.getDesktopBrowserStatus,
    submitInterruptionDecision: h.submitInterruptionDecision,
    resumeBrowserCheckpoint: h.resumeBrowserCheckpoint,
    releaseBrowserSession: h.releaseBrowserSession,
    abortBrowserCheckpoint: h.abortBrowserCheckpoint,
    getBrowserSessionWindow: h.getBrowserSessionWindow,
    listBrowserProfiles: vi.fn(async () => ({ profiles: [] })),
    listDeliverables: vi.fn(async () => ({ deliverables: [] })),
    listActiveBuildJobs: vi.fn(async () => []),
    getSkillEvolutionState: vi.fn(async () => ({ nodes: {} })),
    getWorkflowFrozenLists: vi.fn(async () => ({ lists: [] })),
    listBrowserAccounts: vi.fn(async () => ({ accounts: [] })),
    listEnvironmentVariables: vi.fn(async () => ({ variables: [] })),
    getProxyOverview: vi.fn(async () => {
      throw new Error('proxy overview skipped in test');
    }),
    abandonBuildJob: vi.fn(async () => undefined),
    getSettings: vi.fn(async () => ({
      agent: {},
      fastText: {},
      image: {},
      ready: { agent: true, fastText: true, image: true },
    })),
  };
});

import { App } from './App.js';
import { starterGraph } from './starter-graph.js';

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
  Reflect.deleteProperty(window, 'secondloopDesktop');
});

beforeEach(() => {
  h.resetState();
  FakeEventSource.instances = [];
  globalThis.EventSource = FakeEventSource as unknown as typeof EventSource;
  window.history.replaceState(null, '', '/');
  h.getWorkbench.mockClear();
  h.createWorkflow.mockClear();
  h.mutateWorkbench.mockClear();
  h.deleteWorkflow.mockClear();
  h.createBuildJob.mockClear();
  h.listWorkflows.mockClear();
  h.listRuns.mockReset().mockResolvedValue({ runs: [] });
  h.listPendingApprovals.mockReset().mockResolvedValue({ approvals: [] });
  h.listSkills.mockReset().mockResolvedValue([]);
  h.startRun.mockReset().mockResolvedValue({ runId: 'run-1', status: 'queued' as const });
  h.saveWorkbench.mockReset().mockResolvedValue({
    revision: 2,
    blackboard: h.emptyBoard(),
    canRedo: false,
  });
  h.undoWorkbench.mockReset().mockResolvedValue({
    revision: 2,
    graph: h.graphs.get('g1') ?? h.makeGraph('g1'),
    blackboard: h.emptyBoard(),
    canUndo: false,
    canRedo: true,
    diff: h.emptyDiff(),
  });
  h.redoWorkbench.mockReset().mockResolvedValue({
    revision: 3,
    graph: h.graphs.get('g1') ?? h.makeGraph('g1'),
    blackboard: h.emptyBoard(),
    canUndo: true,
    canRedo: false,
    diff: h.emptyDiff(),
  });
  h.getRun.mockReset().mockRejectedValue(new Error('no run in test'));
  h.getRunGraph.mockReset().mockRejectedValue(new Error('no run graph in test'));
  h.issueBrowserLiveViewTicket.mockReset().mockImplementation(async (sessionId: string) => ({
    sessionId,
    embedUrl: `/api/browser/sessions/${sessionId}/live-view?ticket=t1`,
    expiresAt: new Date(Date.now() + 300_000).toISOString(),
  }));
  h.submitInterruptionDecision.mockReset().mockResolvedValue({
    status: 'active',
    resolved: false,
    resumed: false,
  });
  h.resumeBrowserCheckpoint.mockReset().mockResolvedValue({ ok: true, runId: 'run-new' });
  h.releaseBrowserSession.mockReset().mockResolvedValue(undefined);
  h.abortBrowserCheckpoint.mockReset().mockResolvedValue({ ok: true });
  h.getBrowserSessionWindow.mockReset().mockResolvedValue({
    window: {
      sessionId: 'sess-1',
      available: true,
      visible: false,
      state: 'hidden',
      queued: true,
      queuePosition: 2,
    },
  });
  h.getDesktopBrowserStatus.mockReset().mockResolvedValue({
    available: true,
    channel: 'cft',
    source: 'managed',
    version: '131',
    detectedVersion: '131',
    minSupportedVersion: 120,
    executablePath: '/managed/chrome',
    code: null,
    reason: null,
    canDownloadCfT: true,
    managedInstalled: true,
    managedExecutablePath: '/managed/chrome',
    managedVersion: '131',
    cacheBytes: 0,
    downloadDirBytes: 0,
    install: {
      active: false,
      progress: null,
      speedBytesPerSec: null,
      etaSeconds: null,
      mirrorLabel: null,
      logs: [],
      resumable: true,
      errorCode: null,
      errorMessage: null,
    },
  });
});

async function mountApp(): Promise<HTMLDivElement> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => {
    root.render(<App />);
  });
  await act(async () => {
    await Promise.resolve();
  });
  await act(async () => {
    await Promise.resolve();
  });
  await act(async () => {
    await Promise.resolve();
  });
  return container;
}

async function mountAppStrict(): Promise<HTMLDivElement> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => {
    root.render(
      <React.StrictMode>
        <App />
      </React.StrictMode>,
    );
  });
  await act(async () => {
    await Promise.resolve();
  });
  await act(async () => {
    await Promise.resolve();
  });
  await act(async () => {
    await Promise.resolve();
  });
  return container;
}

function buttonByText(container: HTMLElement, text: string): HTMLButtonElement | undefined {
  return Array.from(container.querySelectorAll('button')).find(
    (candidate) => (candidate.textContent ?? '').trim() === text,
  ) as HTMLButtonElement | undefined;
}

function buttonContaining(container: HTMLElement, text: string): HTMLButtonElement | undefined {
  return Array.from(container.querySelectorAll('button')).find((candidate) =>
    (candidate.textContent ?? '').includes(text),
  ) as HTMLButtonElement | undefined;
}

async function click(el: HTMLElement | undefined): Promise<void> {
  if (el === undefined) throw new Error('element not found');
  await act(async () => {
    el.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
}

async function flushTasks(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await act(async () => {
    await Promise.resolve();
  });
  await act(async () => {
    await Promise.resolve();
  });
  await act(async () => {
    await Promise.resolve();
  });
}

async function openWorkflowMenu(container: HTMLElement): Promise<void> {
  const trigger = container.querySelector('header button');
  if (trigger === null) throw new Error('workflow menu trigger missing');
  await click(trigger as HTMLButtonElement);
}

async function enterNewDraft(container: HTMLElement): Promise<void> {
  if (buttonByText(container, '新建工作流') === undefined) {
    await openWorkflowMenu(container);
  }
  await click(buttonByText(container, '新建工作流'));
  await flushTasks();
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function buttonByTitle(container: HTMLElement, title: string): HTMLButtonElement | undefined {
  return container.querySelector(`button[title="${title}"]`) as HTMLButtonElement | undefined;
}

function setTextarea(input: HTMLTextAreaElement, value: string): void {
  const descriptor = Object.getOwnPropertyDescriptor(
    Object.getPrototypeOf(input) as object,
    'value',
  );
  descriptor?.set?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

describe('new workflow draft state (no server row)', () => {
  it('enters a purely local new draft without POST /api/workflows and hides workflow-scoped chrome', async () => {
    const container = await mountApp();
    await openWorkflowMenu(container);
    h.createWorkflow.mockClear();
    h.getWorkbench.mockClear();
    await click(buttonByText(container, '新建工作流'));
    await flushTasks();

    expect(h.createWorkflow).not.toHaveBeenCalled();
    expect(window.location.search).toContain('new=1');
    expect(new URLSearchParams(window.location.search).get('graph')).toBeNull();
    expect(container.textContent).toContain('描述你想自动完成的任务');
    expect(container.querySelector('header')?.textContent).toContain('未命名工作流');
    expect(buttonByText(container, '运行')?.disabled).toBe(true);
    expect(container.querySelector('[data-trial-controls="true"]')).toBeNull();
    expect(buttonByText(container, '整理画布')?.disabled).toBe(true);
    expect(buttonByTitle(container, '撤销上一次修改工作流')?.disabled).toBe(true);
    expect(buttonByTitle(container, '重做')?.disabled).toBe(true);
    expect(buttonByText(container, '运行')?.title).toBe('新建工作流草稿尚未保存，暂不能运行');
    expect(buttonContaining(container, '共享设定')).toBeUndefined();
    expect(container.querySelector('[aria-label="修改工作流"]')).toBeNull();
  });

  it('refreshes straight into the same local new draft from ?new=1 without loading or writing a workflow', async () => {
    window.history.replaceState(null, '', '/?new=1');
    const container = await mountApp();

    expect(h.getWorkbench).not.toHaveBeenCalled();
    expect(h.createWorkflow).not.toHaveBeenCalled();
    expect(container.textContent).toContain('描述你想自动完成的任务');
    expect(container.querySelector('header')?.textContent).toContain('未命名工作流');
    expect(window.location.search).toBe('?new=1');
  });

  it('cleans a stale ?graph from ?new=1&graph=old so the new draft wins cleanly', async () => {
    window.history.replaceState(null, '', '/?new=1&graph=g1');
    const container = await mountApp();

    expect(h.getWorkbench).not.toHaveBeenCalled();
    expect(h.createWorkflow).not.toHaveBeenCalled();
    expect(new URLSearchParams(window.location.search).get('graph')).toBeNull();
    expect(new URLSearchParams(window.location.search).get('new')).toBe('1');
    expect(container.textContent).toContain('描述你想自动完成的任务');
  });

  it('suppresses pending-approval auto-open dialogs when entering the new draft', async () => {
    h.listPendingApprovals.mockResolvedValue({
      approvals: [
        {
          runId: 'run-old',
          nodeId: 'node-old',
          attempt: 1,
          artifactNodeId: 'node-old',
          checkpointKind: 'local_network_access',
          checkpointId: 'cp-old',
          origin: 'http://127.0.0.1:8080',
          host: '127.0.0.1',
          port: 8080,
          protocol: 'http:',
        },
      ],
    });
    const container = await mountApp();
    await flushTasks();
    expect(container.querySelector('[aria-label="本地地址访问授权"]')).not.toBeNull();

    h.listPendingApprovals.mockClear();
    await enterNewDraft(container);

    expect(container.querySelector('[aria-label="本地地址访问授权"]')).toBeNull();
    expect(h.listPendingApprovals).not.toHaveBeenCalled();
    expect(window.location.search).toContain('new=1');
  });

  it('clears a stale shell error when entering the new draft', async () => {
    h.workflows.list = [h.workflow('g1', 'W'), h.workflow('g2', 'W2')];
    h.graphs.set('g2', h.makeGraph('g2'));
    h.deleteWorkflow.mockRejectedValueOnce(new Error('删除失败'));
    const container = await mountApp();
    await openWorkflowMenu(container);
    await click(container.querySelector<HTMLButtonElement>('button[aria-label="删除 W2"]') ?? undefined);
    await click(buttonByText(container, '删除'));
    await flushTasks();
    expect(container.textContent).toContain('删除失败');

    await enterNewDraft(container);
    expect(container.textContent).not.toContain('删除失败');
  });

  it('does not poll or read workflow-scoped resources while in the new draft state', async () => {
    const api = await import('./api.js');
    const container = await mountApp();
    await enterNewDraft(container);

    const listRuns = vi.mocked(api.listRuns);
    const listPendingApprovals = vi.mocked(api.listPendingApprovals);
    const getSkillEvolutionState = vi.mocked(api.getSkillEvolutionState);
    const getWorkflowFrozenLists = vi.mocked(api.getWorkflowFrozenLists);
    listRuns.mockClear();
    listPendingApprovals.mockClear();
    getSkillEvolutionState.mockClear();
    getWorkflowFrozenLists.mockClear();
    h.getWorkbench.mockClear();
    h.mutateWorkbench.mockClear();

    // Trigger the hide flush path a tab close/switch would take.
    await act(async () => {
      window.dispatchEvent(new Event('beforeunload'));
      Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        value: 'hidden',
      });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await flushTasks();

    expect(listRuns).not.toHaveBeenCalled();
    expect(listPendingApprovals).not.toHaveBeenCalled();
    expect(getSkillEvolutionState).not.toHaveBeenCalled();
    expect(getWorkflowFrozenLists).not.toHaveBeenCalled();
    expect(h.getWorkbench).not.toHaveBeenCalled();
    expect(h.mutateWorkbench).not.toHaveBeenCalled();
  });

  it('keeps repeated 新建工作流 clicks idempotent with zero duplicate requests', async () => {
    const container = await mountApp();
    await enterNewDraft(container);
    h.createWorkflow.mockClear();
    h.getWorkbench.mockClear();
    h.listWorkflows.mockClear();

    await enterNewDraft(container);
    await enterNewDraft(container);

    expect(h.createWorkflow).not.toHaveBeenCalled();
    expect(h.getWorkbench).not.toHaveBeenCalled();
    expect(window.location.search).toContain('new=1');
    expect(container.textContent).toContain('描述你想自动完成的任务');
  });

  it('stays in the new draft when deleting another workflow from the switcher', async () => {
    h.workflows.list = [h.workflow('g1', 'W'), h.workflow('g2', 'W2')];
    h.graphs.set('g2', h.makeGraph('g2'));
    const container = await mountApp();
    await enterNewDraft(container);
    h.getWorkbench.mockClear();

    await openWorkflowMenu(container);
    const deleteButton = container.querySelector<HTMLButtonElement>('button[aria-label="删除 W2"]');
    await click(deleteButton ?? undefined);
    await click(buttonByText(container, '删除'));
    await flushTasks();

    expect(h.deleteWorkflow).toHaveBeenCalledWith('g2');
    expect(h.getWorkbench).not.toHaveBeenCalled();
    expect(window.location.search).toContain('new=1');
    expect(new URLSearchParams(window.location.search).get('graph')).toBeNull();
    expect(container.textContent).toContain('描述你想自动完成的任务');
  });

  it('exits the new draft cleanly when switching to an existing workflow', async () => {
    const container = await mountApp();
    await enterNewDraft(container);
    h.createWorkflow.mockClear();
    h.getWorkbench.mockClear();

    await openWorkflowMenu(container);
    await click(buttonContaining(container, 'W'));
    await flushTasks();

    expect(h.createWorkflow).not.toHaveBeenCalled();
    expect(h.getWorkbench).toHaveBeenCalledWith('g1');
    expect(new URLSearchParams(window.location.search).get('graph')).toBe('g1');
    expect(new URLSearchParams(window.location.search).get('new')).toBeNull();
  });

  it('enters the new draft from the missing-workflow page and clears ?graph', async () => {
    window.history.replaceState(null, '', '/?graph=gone');
    const container = await mountApp();
    expect(container.textContent).toContain('该工作流不存在或已被删除');

    await click(buttonByText(container, '新建工作流'));
    await flushTasks();

    expect(h.createWorkflow).not.toHaveBeenCalled();
    expect(new URLSearchParams(window.location.search).get('graph')).toBeNull();
    expect(new URLSearchParams(window.location.search).get('new')).toBe('1');
    expect(container.textContent).toContain('描述你想自动完成的任务');
  });
});

describe('new draft persistence exits', () => {
  it('creates a blank workflow on the first starter node, then writes the node against revision 1', async () => {
    const container = await mountApp();
    await enterNewDraft(container);
    h.createWorkflow.mockClear();
    h.mutateWorkbench.mockClear();

    await click(buttonContaining(container, '或从空白画布开始'));
    await flushTasks();

    expect(h.createWorkflow).toHaveBeenCalledTimes(1);
    expect(h.createWorkflow).toHaveBeenCalledWith({ name: '未命名工作流', seed: 'blank' });
    expect(h.mutateWorkbench).toHaveBeenCalledTimes(1);
    const request = h.mutateWorkbench.mock.calls[0]?.[0] as {
      graphId?: string;
      baseRevision?: number;
      mutations: GraphMutation[];
    };
    expect(request.graphId).toBe('g-new');
    expect(request.baseRevision).toBe(1);
    expect(request.mutations.some((mutation) => mutation.kind === 'addArtifact')).toBe(true);
    expect(new URLSearchParams(window.location.search).get('graph')).toBe('g-new');
    expect(new URLSearchParams(window.location.search).get('new')).toBeNull();
  });

  it('keeps the new draft when template creation fails, and still exits when only refresh fails', async () => {
    h.templates.list = [
      {
        id: 'tpl1',
        name: '小红书图文',
        description: '模板',
        skills: [],
        stepCount: 1,
        artifactCount: 1,
        requirements: { roles: [], browser: false, skills: [] },
      },
    ];
    const container = await mountApp();
    await enterNewDraft(container);
    const tplButton = Array.from(container.querySelectorAll('button')).find((candidate) =>
      (candidate.textContent ?? '').trim().startsWith('小红书图文'),
    );
    h.createWorkflow.mockRejectedValueOnce(new Error('模板创建失败'));
    await click(tplButton);
    await flushTasks();
    expect(window.location.search).toContain('new=1');
    expect(new URLSearchParams(window.location.search).get('graph')).toBeNull();
    expect(container.textContent).toContain('模板创建失败');

    h.listWorkflows.mockRejectedValueOnce(new Error('刷新列表失败'));
    await click(tplButton);
    await flushTasks();
    expect(h.createWorkflow).toHaveBeenCalledTimes(2);
    expect(new URLSearchParams(window.location.search).get('graph')).toBe('g-tpl-tpl1');
    expect(new URLSearchParams(window.location.search).get('new')).toBeNull();
    expect(container.textContent).not.toContain('模板创建失败');
  });

  it('only creates one blank workflow on rapid starter-node clicks', async () => {
    const container = await mountApp();
    await enterNewDraft(container);
    const pending = deferred<{ workflow: WorkflowSummary }>();
    h.createWorkflow.mockReset();
    h.createWorkflow.mockImplementationOnce(() => pending.promise);
    h.mutateWorkbench.mockClear();

    const startBlank = buttonContaining(container, '或从空白画布开始');
    if (startBlank === undefined) throw new Error('start blank button missing');
    await act(async () => {
      startBlank.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      startBlank.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flushTasks();
    expect(h.createWorkflow).toHaveBeenCalledTimes(1);

    const created = h.workflow('g-new', '未命名工作流');
    h.workflows.list = [...h.workflows.list, created];
    h.graphs.set('g-new', h.makeGraph('g-new'));
    await act(async () => {
      pending.resolve({ workflow: created });
    });
    await flushTasks();

    expect(h.createWorkflow).toHaveBeenCalledTimes(1);
    expect(h.mutateWorkbench).toHaveBeenCalledTimes(1);
  });

  it('keeps the created graph recoverable when the starter-node mutation fails and retries without re-creating', async () => {
    const container = await mountApp();
    await enterNewDraft(container);
    h.createWorkflow.mockClear();
    h.mutateWorkbench.mockRejectedValueOnce(new Error('写入首节点失败'));
    const startBlank = buttonContaining(container, '或从空白画布开始');

    await click(startBlank);
    await flushTasks();
    expect(h.createWorkflow).toHaveBeenCalledTimes(1);
    expect(new URLSearchParams(window.location.search).get('graph')).toBe('g-new');
    expect(new URLSearchParams(window.location.search).get('new')).toBeNull();
    expect(container.textContent).toContain('写入首节点失败');

    await click(buttonContaining(container, '或从空白画布开始'));
    await flushTasks();
    expect(h.createWorkflow).toHaveBeenCalledTimes(1);
    expect(h.mutateWorkbench).toHaveBeenCalledTimes(2);
    const second = h.mutateWorkbench.mock.calls[1]?.[0] as { graphId?: string; baseRevision?: number };
    expect(second.graphId).toBe('g-new');
    expect(second.baseRevision).toBe(1);
  });

  it('keeps the new draft when creating the blank workflow fails', async () => {
    const container = await mountApp();
    await enterNewDraft(container);
    h.createWorkflow.mockClear();
    h.mutateWorkbench.mockClear();
    h.createWorkflow.mockRejectedValueOnce(new Error('空白创建失败'));

    await click(buttonContaining(container, '或从空白画布开始'));
    await flushTasks();

    expect(h.createWorkflow).toHaveBeenCalledTimes(1);
    expect(h.mutateWorkbench).not.toHaveBeenCalled();
    expect(window.location.search).toContain('new=1');
    expect(new URLSearchParams(window.location.search).get('graph')).toBeNull();
    expect(container.textContent).toContain('空白创建失败');
  });

  it('creates a template workflow and exits the new draft on success', async () => {
    h.templates.list = [
      {
        id: 'tpl1',
        name: '小红书图文',
        description: '模板',
        skills: [],
        stepCount: 1,
        artifactCount: 1,
        requirements: { roles: [], browser: false, skills: [] },
      },
    ];
    const container = await mountApp();
    await enterNewDraft(container);
    h.createWorkflow.mockClear();

    const tplButton = Array.from(container.querySelectorAll('button')).find((candidate) =>
      (candidate.textContent ?? '').trim().startsWith('小红书图文'),
    );
    await click(tplButton);
    await flushTasks();

    expect(h.createWorkflow).toHaveBeenCalledWith({
      name: '小红书图文',
      seed: 'template',
      templateId: 'tpl1',
    });
    expect(new URLSearchParams(window.location.search).get('graph')).toBe('g-tpl-tpl1');
    expect(new URLSearchParams(window.location.search).get('new')).toBeNull();
    expect(h.workflows.list.some((entry) => entry.name === '小红书图文')).toBe(true);
  });

  it('clears the new draft when an AI build settles and lands on the generated workflow', async () => {
    const container = await mountApp();
    await enterNewDraft(container);
    h.createWorkflow.mockClear();

    const textarea = container.querySelector('textarea');
    if (textarea === null) throw new Error('prompt textarea missing');
    await act(async () => {
      setTextarea(textarea, '写一份周报');
    });
    await click(buttonByText(container, '生成工作流'));
    await flushTasks();

    expect(h.createBuildJob).toHaveBeenCalledWith({ name: '写一份周报', instruction: '写一份周报' });
    expect(h.createWorkflow).not.toHaveBeenCalled();
    const source = FakeEventSource.instances.at(-1);
    if (source === undefined) throw new Error('build stream not opened');
    h.addWorkflow('g-ai', '写一份周报');
    await act(async () => {
      source.emit({
        kind: 'settled',
        seq: 1,
        ts: Date.now(),
        creationId: 'job-1',
        graphId: 'g-ai',
        stepCount: 1,
        edgeCount: 0,
        repairRounds: 0,
        durationMs: 100,
      });
    });
    await flushTasks();

    expect(h.createWorkflow).not.toHaveBeenCalled();
    expect(new URLSearchParams(window.location.search).get('graph')).toBe('g-ai');
    expect(new URLSearchParams(window.location.search).get('new')).toBeNull();
    expect(container.querySelector('header')?.textContent).toContain('写一份周报');
    expect(h.workflows.list.filter((entry) => entry.name === '未命名工作流')).toEqual([]);
  });

  it('returns to the empty new-draft workbench after abandoning a failed AI build with zero rows written', async () => {
    const container = await mountApp();
    await enterNewDraft(container);
    h.createWorkflow.mockClear();

    const textarea = container.querySelector('textarea');
    if (textarea === null) throw new Error('prompt textarea missing');
    await act(async () => {
      setTextarea(textarea, '写一份周报');
    });
    await click(buttonByText(container, '生成工作流'));
    await flushTasks();
    const source = FakeEventSource.instances.at(-1);
    if (source === undefined) throw new Error('build stream not opened');
    await act(async () => {
      source.emit({
        kind: 'failed',
        seq: 1,
        ts: Date.now(),
        creationId: 'job-1',
        message: '生成失败',
      });
    });
    await flushTasks();
    await click(buttonContaining(container, '放弃草稿并返回空工作台'));
    await flushTasks();

    expect(h.createWorkflow).not.toHaveBeenCalled();
    expect(window.location.search).toContain('new=1');
    expect(new URLSearchParams(window.location.search).get('graph')).toBeNull();
    expect(container.textContent).toContain('描述你想自动完成的任务');
    expect(h.workflows.list.filter((entry) => entry.name === '未命名工作流')).toEqual([]);
  });

  it('returns to the empty new-draft workbench after stopping and abandoning an AI build', async () => {
    const container = await mountApp();
    await enterNewDraft(container);
    h.createWorkflow.mockClear();

    const textarea = container.querySelector('textarea');
    if (textarea === null) throw new Error('prompt textarea missing');
    await act(async () => {
      setTextarea(textarea, '写一份周报');
    });
    await click(buttonByText(container, '生成工作流'));
    await flushTasks();
    const source = FakeEventSource.instances.at(-1);
    if (source === undefined) throw new Error('build stream not opened');
    await act(async () => {
      source.emit({
        kind: 'stopped',
        seq: 1,
        ts: Date.now(),
        creationId: 'job-1',
      });
    });
    await flushTasks();
    await click(buttonContaining(container, '放弃草稿并返回空工作台'));
    await flushTasks();

    expect(h.createWorkflow).not.toHaveBeenCalled();
    expect(window.location.search).toContain('new=1');
    expect(new URLSearchParams(window.location.search).get('graph')).toBeNull();
    expect(container.textContent).toContain('描述你想自动完成的任务');
  });

  it('moves a running AI build to the background when 新建工作流 is clicked again', async () => {
    const container = await mountApp();
    await enterNewDraft(container);
    const textarea = container.querySelector('textarea');
    if (textarea === null) throw new Error('prompt textarea missing');
    await act(async () => {
      setTextarea(textarea, '写一份周报');
    });
    await click(buttonByText(container, '生成工作流'));
    await flushTasks();
    expect(container.querySelector('[data-build-workspace]')).not.toBeNull();
    const source = FakeEventSource.instances.at(-1);

    await enterNewDraft(container);
    expect(container.querySelector('[data-build-workspace]')).toBeNull();
    expect(window.location.search).toContain('new=1');
    expect(h.createWorkflow).not.toHaveBeenCalled();
    expect(source?.closed).toBe(true);
  });
});

describe('new draft reload and persistence recovery', () => {
  it('loads the real workbench when listWorkflows resolves before the initial getWorkbench', async () => {
    window.history.replaceState(null, '', '/?graph=g1');
    const realGraph = h.makeGraph('g1', [
      {
        id: 'g1-node',
        nodeType: 'artifact',
        label: '真实节点',
        dataType: { media: 'markdown', cardinality: 'single' },
      } as never,
    ]);
    const pending = deferred<{
      graph: GraphIR;
      blackboard: BlackboardSnapshot;
      positions: Record<string, never>;
      revision: number;
      canUndo: boolean;
      canRedo: boolean;
    }>();
    h.getWorkbench.mockImplementationOnce(() => pending.promise);
    const container = await mountApp();
    expect(h.listWorkflows).toHaveBeenCalledTimes(1);
    expect(h.getWorkbench).toHaveBeenCalledWith('g1');

    await act(async () => {
      pending.resolve({
        graph: realGraph,
        blackboard: h.emptyBoard(),
        positions: {},
        revision: 3,
        canUndo: false,
        canRedo: false,
      });
    });
    await flushTasks();

    expect(container.textContent).toContain('真实节点');
    expect(container.textContent).not.toContain('描述你想自动完成的任务');
    expect(new URLSearchParams(window.location.search).get('graph')).toBe('g1');
  });

  it('keeps the starter node when a strict-mode older initial load resolves after it', async () => {
    h.revision.value = 1;
    const late = deferred<{
      graph: GraphIR;
      blackboard: BlackboardSnapshot;
      positions: Record<string, never>;
      revision: number;
      canUndo: boolean;
      canRedo: boolean;
    }>();
    h.getWorkbench.mockImplementationOnce(() => late.promise);
    const container = await mountAppStrict();
    expect(container.textContent).toContain('描述你想自动完成的任务');

    await click(buttonContaining(container, '或从空白画布开始'));
    await flushTasks();
    expect(h.mutateWorkbench).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain('入口');
    expect(buttonContaining(container, '或从空白画布开始')).toBeUndefined();

    await act(async () => {
      late.resolve({
        graph: h.makeGraph('g1'),
        blackboard: h.emptyBoard(),
        positions: {},
        revision: 1,
        canUndo: false,
        canRedo: false,
      });
    });
    await flushTasks();

    expect(h.mutateWorkbench).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain('入口');
    expect(container.textContent).not.toContain('描述你想自动完成的任务');
    expect(buttonContaining(container, '或从空白画布开始')).toBeUndefined();
    expect(new URLSearchParams(window.location.search).get('graph')).toBe('g1');
  });

  it('writes the first starter node against the default graph real revision from bare /', async () => {
    h.revision.value = 7;
    const initial = deferred<{
      graph: GraphIR;
      blackboard: BlackboardSnapshot;
      positions: Record<string, never>;
      revision: number;
      canUndo: boolean;
      canRedo: boolean;
    }>();
    h.getWorkbench.mockImplementationOnce(() => initial.promise);
    const container = await mountApp();
    expect(h.getWorkbench).toHaveBeenCalledWith();
    await act(async () => {
      initial.resolve({
        graph: h.makeGraph('g1'),
        blackboard: h.emptyBoard(),
        positions: {},
        revision: 7,
        canUndo: false,
        canRedo: false,
      });
    });
    await flushTasks();

    await click(buttonContaining(container, '或从空白画布开始'));
    await flushTasks();

    expect(h.createWorkflow).not.toHaveBeenCalled();
    expect(h.mutateWorkbench).toHaveBeenCalledTimes(1);
    const request = h.mutateWorkbench.mock.calls[0]?.[0] as {
      graphId?: string;
      baseRevision?: number;
    };
    expect(request.graphId).toBe('g1');
    expect(request.baseRevision).toBe(7);
  });

  it('keeps the starter-node draft when an older reload resolves after the first node is written', async () => {
    h.addWorkflow('g2', 'W2');
    const oldGraph = h.makeGraph('g2', [
      {
        id: 'g2-old',
        nodeType: 'artifact',
        label: '旧流节点',
        dataType: { media: 'markdown', cardinality: 'single' },
      } as never,
    ]);
    const pendingG2 = deferred<{
      graph: GraphIR;
      blackboard: BlackboardSnapshot;
      positions: Record<string, never>;
      revision: number;
      canUndo: boolean;
      canRedo: boolean;
    }>();
    const container = await mountApp();
    h.getWorkbench.mockImplementationOnce(() => pendingG2.promise);
    await openWorkflowMenu(container);
    await act(async () => {
      buttonContaining(container, 'W2')?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      buttonByText(container, '新建工作流')?.dispatchEvent(
        new MouseEvent('click', { bubbles: true }),
      );
    });
    await flushTasks();
    expect(window.location.search).toContain('new=1');

    await click(buttonContaining(container, '或从空白画布开始'));
    await flushTasks();
    expect(h.createWorkflow).toHaveBeenCalledTimes(1);
    expect(new URLSearchParams(window.location.search).get('graph')).toBe('g-new');
    expect(container.textContent).toContain('入口');

    await act(async () => {
      pendingG2.resolve({
        graph: oldGraph,
        blackboard: h.emptyBoard(),
        positions: {},
        revision: 4,
        canUndo: false,
        canRedo: false,
      });
    });
    await flushTasks();

    expect(container.textContent).toContain('入口');
    expect(container.textContent).not.toContain('旧流节点');
    expect(container.textContent).not.toContain('描述你想自动完成的任务');
    expect(new URLSearchParams(window.location.search).get('graph')).toBe('g-new');
  });

  it('does not let an in-flight reload overwrite the hook with the old graph after entering the new draft', async () => {
    h.addWorkflow('g2', 'W2');
    const oldGraph = h.makeGraph('g2', [
      {
        id: 'g2-old',
        nodeType: 'artifact',
        label: '旧流节点',
        dataType: { media: 'markdown', cardinality: 'single' },
      } as never,
    ]);
    const pending = deferred<{
      graph: GraphIR;
      blackboard: BlackboardSnapshot;
      positions: Record<string, never>;
      revision: number;
      canUndo: boolean;
      canRedo: boolean;
    }>();
    const container = await mountApp();
    h.getWorkbench.mockImplementationOnce(() => pending.promise);
    await openWorkflowMenu(container);
    // Dispatch both clicks before React commits the loading screen: switching starts an
    // in-flight reload, then the operator enters the new draft while it is still on the wire.
    await act(async () => {
      buttonContaining(container, 'W2')?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      buttonByText(container, '新建工作流')?.dispatchEvent(
        new MouseEvent('click', { bubbles: true }),
      );
    });
    await flushTasks();
    expect(h.getWorkbench).toHaveBeenLastCalledWith('g2');
    expect(window.location.search).toContain('new=1');

    await act(async () => {
      pending.resolve({
        graph: oldGraph,
        blackboard: h.emptyBoard(),
        positions: {},
        revision: 4,
        canUndo: false,
        canRedo: false,
      });
    });
    await flushTasks();

    expect(container.textContent).not.toContain('旧流节点');
    expect(container.textContent).toContain('描述你想自动完成的任务');
    expect(window.location.search).toContain('new=1');
  });

  it('keeps the final g3 state when g2 resolves before g3 during a rapid double switch', async () => {
    h.addWorkflow('g2', 'W2');
    h.addWorkflow('g3', 'W3');
    const g2Graph = h.makeGraph('g2', [
      {
        id: 'g2-node',
        nodeType: 'artifact',
        label: 'W2节点',
        dataType: { media: 'markdown', cardinality: 'single' },
      } as never,
    ]);
    const g3Graph = h.makeGraph('g3', [
      {
        id: 'g3-node',
        nodeType: 'artifact',
        label: 'W3节点',
        dataType: { media: 'markdown', cardinality: 'single' },
      } as never,
    ]);
    h.graphs.set('g2', g2Graph);
    h.graphs.set('g3', g3Graph);
    const pendingG2 = deferred<{
      graph: GraphIR;
      blackboard: BlackboardSnapshot;
      positions: Record<string, never>;
      revision: number;
      canUndo: boolean;
      canRedo: boolean;
    }>();
    const pendingG3 = deferred<{
      graph: GraphIR;
      blackboard: BlackboardSnapshot;
      positions: Record<string, never>;
      revision: number;
      canUndo: boolean;
      canRedo: boolean;
    }>();
    const container = await mountApp();
    h.getWorkbench
      .mockImplementationOnce(() => pendingG2.promise)
      .mockImplementationOnce(() => pendingG3.promise);
    await openWorkflowMenu(container);
    await act(async () => {
      buttonContaining(container, 'W2')?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      buttonContaining(container, 'W3')?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flushTasks();
    expect(h.getWorkbench).toHaveBeenLastCalledWith('g3');

    await act(async () => {
      pendingG2.resolve({
        graph: g2Graph,
        blackboard: h.emptyBoard(),
        positions: {},
        revision: 4,
        canUndo: false,
        canRedo: false,
      });
    });
    await flushTasks();
    await act(async () => {
      pendingG3.resolve({
        graph: g3Graph,
        blackboard: h.emptyBoard(),
        positions: {},
        revision: 5,
        canUndo: true,
        canRedo: false,
      });
    });
    await flushTasks();

    expect(container.textContent).toContain('W3节点');
    expect(container.textContent).not.toContain('W2节点');
    expect(container.textContent).not.toContain('描述你想自动完成的任务');
    expect(new URLSearchParams(window.location.search).get('graph')).toBe('g3');

    h.undoWorkbench.mockClear();
    await click(buttonByTitle(container, '撤销上一次修改工作流'));
    await flushTasks();
    expect(h.undoWorkbench).toHaveBeenCalledWith(
      expect.objectContaining({ baseRevision: 5, graphId: 'g3' }),
    );
  });

  it('keeps the newly switched workflow when an older reload resolves after it', async () => {
    h.addWorkflow('g2', 'W2');
    h.addWorkflow('g3', 'W3');
    const g2Graph = h.makeGraph('g2', [
      {
        id: 'g2-node',
        nodeType: 'artifact',
        label: 'W2节点',
        dataType: { media: 'markdown', cardinality: 'single' },
      } as never,
    ]);
    const g3Graph = h.makeGraph('g3', [
      {
        id: 'g3-node',
        nodeType: 'artifact',
        label: 'W3节点',
        dataType: { media: 'markdown', cardinality: 'single' },
      } as never,
    ]);
    h.graphs.set('g2', g2Graph);
    h.graphs.set('g3', g3Graph);
    const pendingG2 = deferred<{
      graph: GraphIR;
      blackboard: BlackboardSnapshot;
      positions: Record<string, never>;
      revision: number;
      canUndo: boolean;
      canRedo: boolean;
    }>();
    const container = await mountApp();
    h.getWorkbench.mockImplementationOnce(() => pendingG2.promise);
    await openWorkflowMenu(container);
    await act(async () => {
      buttonContaining(container, 'W2')?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      buttonContaining(container, 'W3')?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flushTasks();
    expect(h.getWorkbench).toHaveBeenLastCalledWith('g3');
    expect(container.textContent).toContain('W3节点');

    await act(async () => {
      pendingG2.resolve({
        graph: g2Graph,
        blackboard: h.emptyBoard(),
        positions: {},
        revision: 4,
        canUndo: false,
        canRedo: false,
      });
    });
    await flushTasks();

    expect(container.textContent).toContain('W3节点');
    expect(container.textContent).not.toContain('W2节点');
    expect(new URLSearchParams(window.location.search).get('graph')).toBe('g3');
  });

  it('falls back to a refreshable empty draft when the template reload fails', async () => {
    h.templates.list = [
      {
        id: 'tpl1',
        name: '小红书图文',
        description: '模板',
        skills: [],
        stepCount: 1,
        artifactCount: 1,
        requirements: { roles: [], browser: false, skills: [] },
      },
    ];
    const container = await mountApp();
    await enterNewDraft(container);
    const tplButton = Array.from(container.querySelectorAll('button')).find((candidate) =>
      (candidate.textContent ?? '').trim().startsWith('小红书图文'),
    );
    h.getWorkbench.mockRejectedValueOnce(new Error('加载模板草稿失败'));
    await click(tplButton);
    await flushTasks();

    expect(new URLSearchParams(window.location.search).get('graph')).toBe('g-tpl-tpl1');
    expect(new URLSearchParams(window.location.search).get('new')).toBeNull();
    expect(container.textContent).toContain('请刷新页面重试');
    expect(container.textContent).toContain('加载模板草稿失败');
    expect(container.textContent).toContain('描述你想自动完成的任务');

    h.mutateWorkbench.mockClear();
    await click(buttonContaining(container, '或从空白画布开始'));
    await flushTasks();
    const request = h.mutateWorkbench.mock.calls[0]?.[0] as {
      graphId?: string;
      baseRevision?: number;
    };
    expect(request.graphId).toBe('g-tpl-tpl1');
    expect(request.baseRevision).toBe(0);
  });

  it('falls back to a refreshable empty draft when the settled AI graph fails to reload', async () => {
    const container = await mountApp();
    await enterNewDraft(container);
    const textarea = container.querySelector('textarea');
    if (textarea === null) throw new Error('prompt textarea missing');
    await act(async () => {
      setTextarea(textarea, '写一份周报');
    });
    await click(buttonByText(container, '生成工作流'));
    await flushTasks();
    const source = FakeEventSource.instances.at(-1);
    if (source === undefined) throw new Error('build stream not opened');
    h.addWorkflow('g-ai', '写一份周报');
    h.getWorkbench.mockRejectedValueOnce(new Error('加载AI草稿失败'));
    await act(async () => {
      source.emit({
        kind: 'settled',
        seq: 1,
        ts: Date.now(),
        creationId: 'job-1',
        graphId: 'g-ai',
        stepCount: 1,
        edgeCount: 0,
        repairRounds: 0,
        durationMs: 100,
      });
    });
    await flushTasks();

    expect(new URLSearchParams(window.location.search).get('graph')).toBe('g-ai');
    expect(new URLSearchParams(window.location.search).get('new')).toBeNull();
    expect(container.textContent).toContain('请刷新页面重试');
    expect(container.textContent).toContain('加载AI草稿失败');
    expect(container.textContent).toContain('描述你想自动完成的任务');
  });

  it('recovers from a starter-node 409 by reloading and retrying against the new revision', async () => {
    const container = await mountApp();
    await enterNewDraft(container);
    h.createWorkflow.mockClear();
    h.mutateWorkbench.mockClear();
    h.mutateWorkbench.mockRejectedValueOnce(
      new (await import('@secondloop/ui-canvas')).ApiRequestError(409, {
        error: 'revision_conflict',
      }),
    );
    h.getWorkbench.mockResolvedValueOnce({
      graph: h.makeGraph('g-new'),
      blackboard: h.emptyBoard(),
      positions: {},
      revision: 7,
      canUndo: false,
      canRedo: false,
    });

    await click(buttonContaining(container, '或从空白画布开始'));
    await flushTasks();
    expect(h.createWorkflow).toHaveBeenCalledTimes(1);
    expect(h.mutateWorkbench).toHaveBeenCalledTimes(1);
    expect(h.getWorkbench).toHaveBeenLastCalledWith('g-new');
    expect(new URLSearchParams(window.location.search).get('graph')).toBe('g-new');

    await click(buttonContaining(container, '或从空白画布开始'));
    await flushTasks();
    expect(h.createWorkflow).toHaveBeenCalledTimes(1);
    expect(h.mutateWorkbench).toHaveBeenCalledTimes(2);
    const second = h.mutateWorkbench.mock.calls[1]?.[0] as {
      graphId?: string;
      baseRevision?: number;
    };
    expect(second.graphId).toBe('g-new');
    expect(second.baseRevision).toBe(7);
  });

  it('does not hijack a workflow switch when template creation resolves later', async () => {
    h.templates.list = [
      {
        id: 'tpl1',
        name: '小红书图文',
        description: '模板',
        skills: [],
        stepCount: 1,
        artifactCount: 1,
        requirements: { roles: [], browser: false, skills: [] },
      },
    ];
    h.addWorkflow('g2', 'W2');
    const pending = deferred<{ workflow: WorkflowSummary }>();
    const container = await mountApp();
    await enterNewDraft(container);
    const tplButton = Array.from(container.querySelectorAll('button')).find((candidate) =>
      (candidate.textContent ?? '').trim().startsWith('小红书图文'),
    );
    h.createWorkflow.mockImplementationOnce(() => pending.promise);
    await click(tplButton);
    await flushTasks();
    expect(h.createWorkflow).toHaveBeenCalledTimes(1);

    await openWorkflowMenu(container);
    await click(buttonContaining(container, 'W2'));
    await flushTasks();
    expect(new URLSearchParams(window.location.search).get('graph')).toBe('g2');

    const created = h.workflow('g-tpl-tpl1', '小红书图文');
    h.workflows.list = [...h.workflows.list, created];
    h.graphs.set('g-tpl-tpl1', h.makeGraph('g-tpl-tpl1'));
    await act(async () => {
      pending.resolve({ workflow: created });
    });
    await flushTasks();

    expect(new URLSearchParams(window.location.search).get('graph')).toBe('g2');
    expect(new URLSearchParams(window.location.search).get('new')).toBeNull();
    expect(container.querySelector('header')?.textContent).toContain('W2');
    expect(container.querySelector('header')?.textContent).not.toContain('小红书图文');
  });

  it('does not hijack a workflow switch when blank-workflow creation resolves later', async () => {
    h.addWorkflow('g2', 'W2');
    const pending = deferred<{ workflow: WorkflowSummary }>();
    const container = await mountApp();
    await enterNewDraft(container);
    h.createWorkflow.mockImplementationOnce(() => pending.promise);
    h.mutateWorkbench.mockClear();
    await click(buttonContaining(container, '或从空白画布开始'));
    await flushTasks();
    expect(h.createWorkflow).toHaveBeenCalledTimes(1);

    await openWorkflowMenu(container);
    await click(buttonContaining(container, 'W2'));
    await flushTasks();
    expect(new URLSearchParams(window.location.search).get('graph')).toBe('g2');

    const created = h.workflow('g-new', '未命名工作流');
    h.workflows.list = [...h.workflows.list, created];
    h.graphs.set('g-new', h.makeGraph('g-new'));
    await act(async () => {
      pending.resolve({ workflow: created });
    });
    await flushTasks();

    expect(h.mutateWorkbench).not.toHaveBeenCalled();
    expect(new URLSearchParams(window.location.search).get('graph')).toBe('g2');
    expect(new URLSearchParams(window.location.search).get('new')).toBeNull();
    expect(container.querySelector('header')?.textContent).toContain('W2');
  });

  it('ignores the login drawer resume callback once the new draft is active', async () => {
    h.listPendingApprovals.mockResolvedValue({
      approvals: [
        {
          runId: 'run-old',
          nodeId: 'step-login',
          attempt: 1,
          artifactNodeId: 'node-login',
          checkpointKind: 'browser_login',
          checkpointId: 'cp-login',
          browserSessionId: 'sess-1',
          profileKey: 'github',
          profileDisplayName: 'GitHub 账号',
          loginUrl: 'https://example.com/login',
          currentUrl: 'https://example.com/login',
          stepLabel: '登录后抓取',
        },
      ],
    });
    const pending = deferred<{
      status: string;
      resolved: boolean;
      resumed: boolean;
    }>();
    h.submitInterruptionDecision.mockImplementationOnce(() => pending.promise);
    const container = await mountApp();
    await flushTasks();
    expect(container.textContent).toContain('我已完成登录，继续运行');

    await click(buttonContaining(container, '我已完成登录，继续运行'));
    await flushTasks();
    expect(h.submitInterruptionDecision).toHaveBeenCalledTimes(1);

    await enterNewDraft(container);
    h.listRuns.mockClear();
    h.getRun.mockClear();
    await act(async () => {
      pending.resolve({ status: 'active', resolved: false, resumed: false });
    });
    await flushTasks();

    expect(h.resumeBrowserCheckpoint).toHaveBeenCalledTimes(1);
    expect(h.getRun).not.toHaveBeenCalled();
    expect(h.listRuns).not.toHaveBeenCalled();
    expect(new URLSearchParams(window.location.search).get('new')).toBe('1');
    expect(new URLSearchParams(window.location.search).get('run')).toBeNull();
  });
});

describe('new draft async race guards', () => {
  it('drops the preflight retry action result after entering the new draft', async () => {
    h.graphs.set('g1', h.makeGraph('g1', [
      {
        id: 's1',
        nodeType: 'step',
        label: '生成文案',
        kind: 'skill',
        executionTier: 'fast',
        skillRef: { skillId: 'new-skill', skillVersion: '1' },
        inputs: [],
        outputs: [],
        config: {},
        budget: { maxTokens: 1000 },
      } as never,
    ]));
    h.listSkills
      .mockResolvedValueOnce([])
      .mockRejectedValueOnce(new Error('skills down'));
    const pending = deferred<unknown[]>();
    const container = await mountApp();
    await click(buttonByText(container, '运行'));
    await flushTasks();
    expect(container.textContent).toContain('运行前检查');

    h.listSkills.mockImplementationOnce(() => pending.promise);
    await click(buttonByText(container, '重新检查'));
    await flushTasks();
    expect(h.listSkills).toHaveBeenCalledTimes(3);

    await enterNewDraft(container);
    await act(async () => {
      pending.resolve([]);
    });
    await flushTasks();

    expect(container.textContent).not.toContain('运行前检查');
    expect(container.textContent).toContain('描述你想自动完成的任务');
    expect(window.location.search).toContain('new=1');
  });

  it('does not start a run when the new draft is entered while the skill refresh is pending', async () => {
    h.graphs.set('g1', { ...starterGraph(), graphId: 'g1' });
    const pendingSkills = deferred<unknown[]>();
    const container = await mountApp();
    h.listSkills.mockImplementationOnce(() => pendingSkills.promise);
    await click(buttonByText(container, '运行'));
    await flushTasks();
    expect(h.listSkills).toHaveBeenCalledTimes(2);

    await enterNewDraft(container);
    await act(async () => {
      pendingSkills.resolve([]);
    });
    await flushTasks();

    expect(h.startRun).not.toHaveBeenCalled();
    expect(new URLSearchParams(window.location.search).get('run')).toBeNull();
    expect(window.location.search).toContain('new=1');
  });

  it('drops an in-flight startRun when the operator enters the new draft', async () => {
    h.graphs.set('g1', { ...starterGraph(), graphId: 'g1' });
    const pending = deferred<{ runId: string; status: 'queued' }>();
    h.startRun.mockImplementationOnce(() => pending.promise);
    const container = await mountApp();
    h.listRuns.mockClear();

    await click(buttonByText(container, '运行'));
    await flushTasks();
    await flushTasks();
    expect(h.startRun).toHaveBeenCalledTimes(1);
    expect(h.startRun.mock.calls[0]?.[0]).toMatchObject({ graphId: 'g1' });

    await enterNewDraft(container);
    h.listRuns.mockClear();
    await act(async () => {
      pending.resolve({ runId: 'run-old', status: 'queued' });
    });
    await flushTasks();

    expect(h.listRuns).not.toHaveBeenCalled();
    expect(new URLSearchParams(window.location.search).get('run')).toBeNull();
    expect(new URLSearchParams(window.location.search).get('new')).toBe('1');
    expect(container.textContent).toContain('描述你想自动完成的任务');
  });

  it('drops an in-flight replay when the operator enters the new draft', async () => {
    const entryNode = {
      id: 'entry1',
      nodeType: 'artifact',
      label: '入口',
      dataType: { media: 'markdown', cardinality: 'single' },
      sourceInput: { value: '历史输入' },
    };
    const graph = h.makeGraph('g1', [entryNode as never]);
    h.graphs.set('g1', graph);
    h.listRuns.mockResolvedValue({
      runs: [
        {
          runId: 'run-old',
          graphId: 'g1',
          status: 'running',
          createdAt: '',
          updatedAt: '',
          runNumber: 1,
          entrySummary: '',
          pendingApprovals: 0,
        },
      ],
    } as never);
    h.getRun.mockResolvedValue({
      runId: 'run-old',
      workspaceId: 'ws',
      graphId: 'g1',
      graphVersion: 1,
      runNumber: 1,
      status: 'running',
      createdAt: '',
      updatedAt: '',
      nodes: [
        {
          nodeId: 'entry1',
          nodeType: 'artifact',
          state: 'succeeded',
          attempt: 1,
          entrySourceInput: { value: '历史输入' },
        },
      ],
      lastSeq: 0,
    } as never);
    h.getRunGraph.mockResolvedValue({ graph, graphVersion: 1 });
    const pending = deferred<{ runId: string; status: 'queued' }>();
    h.startRun.mockImplementationOnce(() => pending.promise);

    const container = await mountApp();
    await flushTasks();
    await flushTasks();
    const expand = buttonContaining(container, '运行数据');
    await click(expand);
    await flushTasks();
    await click(buttonContaining(container, '用这次的输入再跑一遍'));
    await flushTasks();
    expect(h.startRun).toHaveBeenCalledTimes(1);

    await enterNewDraft(container);
    h.listRuns.mockClear();
    await act(async () => {
      pending.resolve({ runId: 'run-replayed', status: 'queued' });
    });
    await flushTasks();

    expect(h.listRuns).not.toHaveBeenCalled();
    expect(new URLSearchParams(window.location.search).get('run')).toBeNull();
    expect(new URLSearchParams(window.location.search).get('new')).toBe('1');
  });

  it('drops an in-flight undo/redo response after entering the new draft', async () => {
    h.flags.canUndo = true;
    const undoPending = deferred<{
      revision: number;
      graph: GraphIR;
      blackboard: BlackboardSnapshot;
      canUndo: boolean;
      canRedo: boolean;
      diff: ReturnType<typeof h.emptyDiff>;
    }>();
    h.undoWorkbench.mockImplementationOnce(() => undoPending.promise);
    const container = await mountApp();
    const undoButton = buttonByTitle(container, '撤销上一次修改工作流');
    await click(undoButton);
    await flushTasks();
    expect(h.undoWorkbench).toHaveBeenCalledTimes(1);

    await enterNewDraft(container);
    const oldGraph: GraphIR = {
      ...h.makeGraph('g1'),
      nodes: [
        {
          id: 'old-node',
          nodeType: 'artifact',
          label: '旧图节点',
          dataType: { media: 'markdown', cardinality: 'single' },
        } as never,
      ],
    };
    await act(async () => {
      undoPending.resolve({
        revision: 9,
        graph: oldGraph,
        blackboard: h.emptyBoard(),
        canUndo: false,
        canRedo: true,
        diff: h.emptyDiff(),
      });
    });
    await flushTasks();
    expect(container.textContent).not.toContain('旧图节点');
    expect(container.textContent).toContain('描述你想自动完成的任务');
    expect(window.location.search).toContain('new=1');
  });

  it('drops an in-flight redo response after entering the new draft', async () => {
    h.flags.canRedo = true;
    const redoPending = deferred<{
      revision: number;
      graph: GraphIR;
      blackboard: BlackboardSnapshot;
      canUndo: boolean;
      canRedo: boolean;
      diff: ReturnType<typeof h.emptyDiff>;
    }>();
    h.redoWorkbench.mockImplementationOnce(() => redoPending.promise);
    const container = await mountApp();
    const redoButton = buttonByTitle(container, '重做');
    await click(redoButton);
    await flushTasks();
    expect(h.redoWorkbench).toHaveBeenCalledTimes(1);

    await enterNewDraft(container);
    const oldGraph: GraphIR = {
      ...h.makeGraph('g1'),
      nodes: [
        {
          id: 'old-node',
          nodeType: 'artifact',
          label: '旧图节点',
          dataType: { media: 'markdown', cardinality: 'single' },
        } as never,
      ],
    };
    await act(async () => {
      redoPending.resolve({
        revision: 9,
        graph: oldGraph,
        blackboard: h.emptyBoard(),
        canUndo: true,
        canRedo: false,
        diff: h.emptyDiff(),
      });
    });
    await flushTasks();
    expect(container.textContent).not.toContain('旧图节点');
    expect(container.textContent).toContain('描述你想自动完成的任务');
    expect(window.location.search).toContain('new=1');
  });
});


describe('empty workspace bootstrap (UX R1)', () => {
  it('empty list loads the empty state from the shared list call without a bare GET /workbench', async () => {
    h.workflows.list = [];
    h.workflows.activeGraphId = null;
    const container = await mountApp();
    await flushTasks();

    expect(h.listWorkflows).toHaveBeenCalledTimes(1);
    expect(h.getWorkbench).not.toHaveBeenCalled();
    expect(container.textContent).toContain('还没有任何工作流');
    expect(container.textContent).toContain('创建示例工作流');
  });

  it('non-empty list at bare / still loads the default workflow with a no-arg getWorkbench()', async () => {
    const container = await mountApp();
    await flushTasks();

    expect(h.listWorkflows).toHaveBeenCalledTimes(1);
    expect(h.getWorkbench).toHaveBeenCalledWith();
    expect(container.textContent).not.toContain('还没有任何工作流');
  });

  it('list failure surfaces the real error instead of treating a list 404 as an empty workspace', async () => {
    h.workflows.list = [];
    h.workflows.activeGraphId = null;
    const { ApiRequestError } = await import('@secondloop/ui-canvas');
    h.listWorkflows.mockRejectedValueOnce(
      new ApiRequestError(404, { error: 'workflow_list_missing' }),
    );
    const container = await mountApp();
    await flushTasks();

    expect(h.listWorkflows).toHaveBeenCalledTimes(1);
    expect(h.getWorkbench).not.toHaveBeenCalled();
    expect(container.textContent).toContain('workflow_list_missing');
    expect(container.textContent).not.toContain('还没有任何工作流');
  });

  it('creating the example workflow POSTs a new UUID row, reads revision 1, PUTs the 3-node starter and reloads it', async () => {
    h.workflows.list = [];
    h.workflows.activeGraphId = null;
    const uuid = '11111111-2222-4333-8444-555555555555';
    h.createWorkflow.mockImplementationOnce(async () => {
      const created = h.workflow(uuid, '示例工作流', 0);
      h.workflows.list = [...h.workflows.list, created];
      h.workflows.activeGraphId = uuid;
      h.graphs.set(uuid, h.makeGraph(uuid));
      return { workflow: created };
    });
    h.getWorkbench
      .mockImplementationOnce(async (graphId?: string) => ({
        graph: h.graphs.get(graphId ?? uuid) ?? h.makeGraph(graphId ?? uuid),
        blackboard: h.emptyBoard(),
        positions: {},
        revision: 1,
        canUndo: false,
        canRedo: false,
      }))
      .mockImplementationOnce(async (graphId?: string) => ({
        graph: h.graphs.get(graphId ?? uuid) ?? h.makeGraph(graphId ?? uuid),
        blackboard: h.emptyBoard(),
        positions: {},
        revision: 2,
        canUndo: false,
        canRedo: false,
      }));
    h.saveWorkbench.mockImplementationOnce(async (request) => {
      if (request === undefined) throw new Error('saveWorkbench request missing');
      const savedGraph = { ...request.graph };
      if (request.graphId !== undefined) h.graphs.set(request.graphId, savedGraph);
      return {
        revision: 2,
        blackboard: request.blackboard,
        canRedo: false,
      };
    });
    const container = await mountApp();
    expect(h.getWorkbench).not.toHaveBeenCalled();
    expect(buttonByText(container, '创建示例工作流')).toBeDefined();

    await click(buttonByText(container, '创建示例工作流'));
    await flushTasks();
    await flushTasks();

    expect(h.createWorkflow).toHaveBeenCalledTimes(1);
    expect(h.createWorkflow).toHaveBeenCalledWith({ name: '示例工作流', seed: 'blank' });
    expect(h.getWorkbench).toHaveBeenCalledTimes(2);
    expect(h.getWorkbench).toHaveBeenNthCalledWith(1, uuid);
    expect(h.getWorkbench).toHaveBeenNthCalledWith(2, uuid);
    expect(h.saveWorkbench).toHaveBeenCalledTimes(1);
    const saveRequest = h.saveWorkbench.mock.calls[0]?.[0];
    expect(saveRequest?.graphId).toBe(uuid);
    expect(saveRequest?.graph.graphId).toBe(uuid);
    expect(saveRequest?.graph.nodes.map((node) => node.label)).toEqual([
      'Topic brief',
      'Format the brief',
      'Document',
    ]);
    expect(saveRequest?.baseRevision).toBe(1);
    expect(Object.keys(saveRequest?.positions ?? {}).sort()).toEqual([
      'brief',
      'document',
      'format',
    ]);
    expect(h.listWorkflows).toHaveBeenCalledTimes(2);

    const createOrder = h.createWorkflow.mock.invocationCallOrder[0] ?? 0;
    const firstReadOrder = h.getWorkbench.mock.invocationCallOrder[0] ?? 0;
    const saveOrder = h.saveWorkbench.mock.invocationCallOrder[0] ?? 0;
    const reloadOrder = h.getWorkbench.mock.invocationCallOrder[1] ?? 0;
    const refreshOrder = h.listWorkflows.mock.invocationCallOrder[1] ?? 0;
    expect(createOrder).toBeLessThan(firstReadOrder);
    expect(firstReadOrder).toBeLessThan(saveOrder);
    expect(saveOrder).toBeLessThan(refreshOrder);
    expect(refreshOrder).toBeLessThan(reloadOrder);

    expect(new URLSearchParams(window.location.search).get('graph')).toBe(uuid);
    expect(container.textContent).toContain('Topic brief');
    expect(container.textContent).toContain('Format the brief');
    expect(container.textContent).toContain('Document');
    expect(container.textContent).not.toContain('还没有任何工作流');
    expect(container.textContent).not.toContain('no draft');
  });

  it('retrying after an initial list failure re-lists, selects the default graph, clears the error and restores run scope', async () => {
    h.listWorkflows.mockRejectedValueOnce(new Error('首次列表失败'));
    h.graphs.set('g1', { ...starterGraph(), graphId: 'g1' });
    h.revision.value = 7;
    const container = await mountApp();
    await flushTasks();

    expect(h.listWorkflows).toHaveBeenCalledTimes(1);
    expect(h.getWorkbench).not.toHaveBeenCalled();
    expect(container.textContent).toContain('首次列表失败');

    await click(buttonByText(container, '重试'));
    await flushTasks();
    await flushTasks();

    expect(h.listWorkflows).toHaveBeenCalledTimes(2);
    expect(h.getWorkbench).toHaveBeenCalledTimes(1);
    expect(h.getWorkbench).toHaveBeenCalledWith('g1');
    expect(new URLSearchParams(window.location.search).get('graph')).toBe('g1');
    expect(container.querySelector('header')?.textContent).toContain('W');
    expect(container.textContent).not.toContain('首次列表失败');

    await click(buttonByText(container, '运行'));
    await flushTasks();
    await flushTasks();
    expect(h.startRun).toHaveBeenCalledTimes(1);
    expect(h.startRun.mock.calls[0]?.[0]).toMatchObject({ graphId: 'g1' });
  });

  it('retrying after an initial list failure enters the empty state directly when the retry list is empty', async () => {
    h.workflows.list = [];
    h.workflows.activeGraphId = null;
    h.listWorkflows.mockRejectedValueOnce(new Error('首次列表失败'));
    const container = await mountApp();
    await flushTasks();

    expect(container.textContent).toContain('首次列表失败');
    await click(buttonByText(container, '重试'));
    await flushTasks();
    await flushTasks();

    expect(h.listWorkflows).toHaveBeenCalledTimes(2);
    expect(h.getWorkbench).not.toHaveBeenCalled();
    expect(container.textContent).toContain('还没有任何工作流');
    expect(container.textContent).not.toContain('首次列表失败');
    expect(new URLSearchParams(window.location.search).get('graph')).toBeNull();
  });

  it('shows creation progress instead of the missing-workflow prompt while the post-POST draft is loading', async () => {
    h.workflows.list = [];
    h.workflows.activeGraphId = null;
    const uuid = '44444444-5555-4666-8777-888888888888';
    h.createWorkflow.mockImplementationOnce(async () => {
      const created = h.workflow(uuid, '示例工作流', 0);
      h.workflows.list = [...h.workflows.list, created];
      h.workflows.activeGraphId = uuid;
      h.graphs.set(uuid, h.makeGraph(uuid));
      return { workflow: created };
    });
    const pendingRead = deferred<{
      graph: GraphIR;
      blackboard: BlackboardSnapshot;
      positions: Record<string, never>;
      revision: number;
      canUndo: boolean;
      canRedo: boolean;
    }>();
    h.getWorkbench
      .mockImplementationOnce(() => pendingRead.promise)
      .mockResolvedValueOnce({
        graph: h.makeGraph(uuid),
        blackboard: h.emptyBoard(),
        positions: {},
        revision: 1,
        canUndo: false,
        canRedo: false,
      });
    const container = await mountApp();

    await click(buttonByText(container, '创建示例工作流'));
    await flushTasks();

    expect(container.querySelector('[data-bootstrap-progress="true"]')).not.toBeNull();
    expect(container.textContent).toContain('创建中…');
    expect(container.textContent).not.toContain('该工作流不存在或已被删除');
    expect(new URLSearchParams(window.location.search).get('graph')).toBe(uuid);

    await act(async () => {
      pendingRead.resolve({
        graph: h.makeGraph(uuid),
        blackboard: h.emptyBoard(),
        positions: {},
        revision: 1,
        canUndo: false,
        canRedo: false,
      });
    });
    await flushTasks();
    await flushTasks();

    expect(container.querySelector('[data-bootstrap-progress="true"]')).toBeNull();
    expect(container.textContent).not.toContain('该工作流不存在或已被删除');
    expect(h.createWorkflow).toHaveBeenCalledTimes(1);
  });

  it('recovers the created UUID blank draft after a starter PUT failure and keeps the real error', async () => {
    h.workflows.list = [];
    h.workflows.activeGraphId = null;
    const uuid = '22222222-3333-4444-8555-666666666666';
    h.createWorkflow.mockImplementationOnce(async () => {
      const created = h.workflow(uuid, '示例工作流', 0);
      h.workflows.list = [...h.workflows.list, created];
      h.workflows.activeGraphId = uuid;
      h.graphs.set(uuid, h.makeGraph(uuid));
      return { workflow: created };
    });
    h.saveWorkbench.mockRejectedValueOnce(new Error('写入示例失败'));
    const container = await mountApp();
    expect(h.getWorkbench).not.toHaveBeenCalled();

    await click(buttonByText(container, '创建示例工作流'));
    await flushTasks();
    await flushTasks();

    expect(h.createWorkflow).toHaveBeenCalledTimes(1);
    expect(h.getWorkbench).toHaveBeenCalledTimes(2);
    expect(h.getWorkbench).toHaveBeenNthCalledWith(1, uuid);
    expect(h.getWorkbench).toHaveBeenNthCalledWith(2, uuid);
    expect(h.saveWorkbench).toHaveBeenCalledTimes(1);
    expect(new URLSearchParams(window.location.search).get('graph')).toBe(uuid);
    expect(h.listWorkflows).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain('写入示例失败');
    expect(container.textContent).not.toContain('该工作流不存在或已被删除');
    expect(buttonByText(container, '创建示例工作流')).toBeUndefined();
    expect(container.querySelector('[data-bootstrap-recovery="true"]')).toBeNull();
    expect(h.createWorkflow).toHaveBeenCalledTimes(1);
  });

  it('offers retry-read by the original UUID when the post-PUT reload still fails (no second POST)', async () => {
    h.workflows.list = [];
    h.workflows.activeGraphId = null;
    const uuid = '33333333-4444-4555-8666-777777777777';
    h.createWorkflow.mockImplementationOnce(async () => {
      const created = h.workflow(uuid, '示例工作流', 0);
      h.workflows.list = [...h.workflows.list, created];
      h.workflows.activeGraphId = uuid;
      h.graphs.set(uuid, h.makeGraph(uuid));
      return { workflow: created };
    });
    const state = (revision: number) => ({
      graph: h.graphs.get(uuid) ?? h.makeGraph(uuid),
      blackboard: h.emptyBoard(),
      positions: {},
      revision,
      canUndo: false,
      canRedo: false,
    });
    h.getWorkbench
      .mockResolvedValueOnce(state(1))
      .mockRejectedValueOnce(new Error('读取草稿失败'))
      .mockResolvedValueOnce(state(1));
    h.saveWorkbench.mockRejectedValueOnce(new Error('写入示例失败'));
    const container = await mountApp();

    await click(buttonByText(container, '创建示例工作流'));
    await flushTasks();
    await flushTasks();

    expect(h.createWorkflow).toHaveBeenCalledTimes(1);
    expect(h.getWorkbench).toHaveBeenCalledTimes(2);
    expect(h.getWorkbench).toHaveBeenNthCalledWith(1, uuid);
    expect(h.getWorkbench).toHaveBeenNthCalledWith(2, uuid);
    expect(new URLSearchParams(window.location.search).get('graph')).toBe(uuid);
    expect(container.textContent).not.toContain('该工作流不存在或已被删除');
    expect(container.textContent).toContain('写入示例失败');
    expect(container.textContent).toContain(uuid);
    const recovery = container.querySelector<HTMLElement>('[data-bootstrap-recovery="true"]');
    expect(recovery?.getAttribute('data-bootstrap-recovery-graph-id')).toBe(uuid);
    expect(buttonByText(container, '重试读取')).toBeDefined();
    expect(h.listWorkflows).toHaveBeenCalledTimes(2);

    await click(buttonByText(container, '重试读取'));
    await flushTasks();
    await flushTasks();

    expect(h.createWorkflow).toHaveBeenCalledTimes(1);
    expect(h.getWorkbench).toHaveBeenCalledTimes(3);
    expect(h.getWorkbench).toHaveBeenNthCalledWith(3, uuid);
    expect(new URLSearchParams(window.location.search).get('graph')).toBe(uuid);
    expect(container.querySelector('[data-bootstrap-recovery="true"]')).toBeNull();
    expect(container.textContent).not.toContain('该工作流不存在或已被删除');
    expect(container.textContent).toContain('写入示例失败');
    expect(container.textContent).toContain('描述你想自动完成的任务');
  });
});

describe('desktop first-run trust gate blocks global run shortcuts (R2 P0-01)', () => {
  it('does not trigger preflight or startRun with Cmd/Ctrl+Enter while onboarding is loading', async () => {
    let resolvePrefs: ((value: unknown) => void) | null = null;
    Object.defineProperty(window, 'secondloopDesktop', {
      configurable: true,
      value: {
        getPrefs: vi.fn(
          () =>
            new Promise((resolve) => {
              resolvePrefs = resolve;
            }),
        ),
        updatePrefs: vi.fn(async () => ({})),
      },
    });
    const container = await mountApp();
    await flushTasks();
    expect(container.querySelector('[data-onboarding-loading="true"]')).not.toBeNull();
    expect(h.getWorkbench).toHaveBeenCalled();

    h.listSkills.mockClear();
    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Enter',
          ctrlKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    await flushTasks();
    expect(h.startRun).not.toHaveBeenCalled();
    expect(h.listSkills).not.toHaveBeenCalled();
    void resolvePrefs;
  });

  it('renders the onboarding trust gate before the missing empty-workspace branch, then enters the empty workspace', async () => {
    h.workflows.list = [];
    h.workflows.activeGraphId = null;
    const { ApiRequestError } = await import('@secondloop/ui-canvas');
    h.getWorkbench.mockImplementationOnce(async () => {
      throw new ApiRequestError(404, { error: 'draft_missing' });
    });
    let prefs = {
      trustedLocalScriptsAccepted: false,
      trustedAcceptedAt: null as string | null,
      autoCheckUpdates: true,
      lastUpdateCheckAt: null as string | null,
      lastUpdateStatus: null as string | null,
      lastUpdateMessage: null as string | null,
    };
    Object.defineProperty(window, 'secondloopDesktop', {
      configurable: true,
      value: {
        getPrefs: vi.fn(async () => prefs),
        updatePrefs: vi.fn(async (patch: Record<string, unknown>) => {
          prefs = { ...prefs, ...patch };
          return prefs;
        }),
        copyDiagnostics: vi.fn(async () => ({ ok: true, text: 'diag' })),
      },
    });
    window.history.replaceState(null, '', '/');
    const container = await mountApp();
    await flushTasks();
    await flushTasks();

    expect(h.getWorkbench).not.toHaveBeenCalled();
    expect(container.querySelector('[data-onboarding-trust-card="true"]')).not.toBeNull();
    expect(container.textContent).not.toContain('还没有任何工作流');

    const checkbox = container.querySelector<HTMLInputElement>(
      '[data-onboarding-trust-checkbox="true"]',
    );
    const start = container.querySelector<HTMLButtonElement>('[data-onboarding-start="true"]');
    expect(start?.disabled).toBe(true);
    await act(async () => {
      checkbox?.click();
    });
    await act(async () => {
      start?.click();
    });
    await flushTasks();
    await flushTasks();

    expect(prefs.trustedLocalScriptsAccepted).toBe(true);
    expect(container.querySelector('[data-desktop-onboarding="true"]')).toBeNull();
    expect(container.textContent).toContain('还没有任何工作流');
  });

  it('does not trigger preflight or startRun with Cmd/Ctrl+Enter while trust is unchecked', async () => {
    Object.defineProperty(window, 'secondloopDesktop', {
      configurable: true,
      value: {
        getPrefs: vi.fn(async () => ({
          trustedLocalScriptsAccepted: false,
          trustedAcceptedAt: null,
          autoCheckUpdates: true,
          lastUpdateCheckAt: null,
          lastUpdateStatus: null,
          lastUpdateMessage: null,
        })),
        updatePrefs: vi.fn(async (patch: Record<string, unknown>) => ({
          trustedLocalScriptsAccepted: false,
          autoCheckUpdates: true,
          ...patch,
        })),
      },
    });
    const container = await mountApp();
    await flushTasks();
    expect(container.querySelector('[data-onboarding-trust-card="true"]')).not.toBeNull();
    const checkbox = container.querySelector<HTMLInputElement>(
      '[data-onboarding-trust-checkbox="true"]',
    );
    expect(checkbox?.checked).toBe(false);
    expect(h.getWorkbench).toHaveBeenCalled();

    h.listSkills.mockClear();
    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Enter',
          ctrlKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    await flushTasks();
    expect(h.startRun).not.toHaveBeenCalled();
    expect(h.listSkills).not.toHaveBeenCalled();
  });
});

describe('desktop login hand-back early SSE guard (R3 P1-2)', () => {
  const loginApproval = {
    runId: 'run-1',
    nodeId: 'step-login',
    attempt: 1,
    artifactNodeId: 'node-login',
    checkpointKind: 'browser_login' as const,
    checkpointId: 'cp-login',
    browserSessionId: 'sess-1',
    profileKey: 'github',
    profileDisplayName: 'GitHub 账号',
    loginUrl: 'https://example.com/login',
    currentUrl: 'https://example.com/login',
    stepLabel: '登录后抓取',
  };

  async function mountWithLoginApproval(
    approvals: unknown[] = [loginApproval],
  ): Promise<{ container: HTMLDivElement; source: FakeEventSource }> {
    h.listPendingApprovals.mockResolvedValue({ approvals });
    h.getRun.mockResolvedValue({
      runId: 'run-1',
      workspaceId: 'ws',
      graphId: 'g1',
      graphVersion: 1,
      runNumber: 1,
      status: 'running',
      createdAt: '',
      updatedAt: '',
      nodes: [],
      lastSeq: 0,
    });
    h.getRunGraph.mockResolvedValue({
      graph: h.makeGraph('g1'),
      graphVersion: 1,
      graphId: 'g1',
      runId: 'run-1',
    });
    window.history.replaceState(null, '', '/?graph=g1&run=run-1');
    const container = await mountApp();
    await flushTasks();
    await flushTasks();
    const source = FakeEventSource.instances.find((instance) =>
      instance.url.includes('/runs/run-1/stream'),
    );
    if (source === undefined) throw new Error('run stream not opened');
    expect(container.textContent).toContain('我已完成登录，继续运行');
    return { container, source };
  }

  function emitCheckpointResolved(
    source: FakeEventSource,
    over: { nodeId?: string; checkpointId?: string } = {},
  ): void {
    source.emit({
      runId: 'run-1',
      nodeId: over.nodeId ?? 'step-login',
      attempt: 1,
      seq: 1,
      ts: 1,
      kind: 'checkpoint_resolved',
      payload: {
        checkpointId: over.checkpointId ?? 'cp-login',
        checkpointKind: 'browser_login',
        decision: 'login_completed',
        nodeId: over.nodeId ?? 'step-login',
        attempt: 1,
      },
    });
  }

  it('keeps the drawer open and shows queue position when SSE resolves before HTTP queued', async () => {
    h.getBrowserSessionWindow.mockResolvedValue({
      window: {
        sessionId: 'sess-1',
        available: true,
        visible: false,
        state: 'hidden',
        queued: true,
        queuePosition: 3,
      },
    });
    const { container, source } = await mountWithLoginApproval();
    h.listPendingApprovals.mockResolvedValue({ approvals: [] });
    const pending = deferred<{
      status: string;
      resolved: boolean;
      resumed: boolean;
      queuePosition: number;
    }>();
    h.submitInterruptionDecision.mockImplementationOnce(() => pending.promise);

    await click(buttonByText(container, '我已完成登录，继续运行'));
    await flushTasks();
    expect(h.submitInterruptionDecision).toHaveBeenCalledTimes(1);

    await act(async () => {
      emitCheckpointResolved(source);
    });
    await flushTasks();
    expect(container.querySelector('[data-login-handback-queue="true"]')).toBeNull();
    expect(container.querySelector('iframe')?.getAttribute('src')).toContain('/sessions/sess-1/');
    expect(container.textContent).toContain('请登录目标网站以继续运行');

    await act(async () => {
      pending.resolve({
        status: 'queued',
        resolved: true,
        resumed: true,
        queuePosition: 3,
      });
    });
    await flushTasks();
    await flushTasks();
    expect(container.querySelector('[data-login-handback-queue="true"]')).not.toBeNull();
    expect(
      container.querySelector('[data-login-handback-queue-position="true"]')?.textContent,
    ).toContain('当前排队第 3 位');
  });

  it('keeps the drawer open when HTTP queued arrives before the matching SSE resolution', async () => {
    const { container, source } = await mountWithLoginApproval();
    h.listPendingApprovals.mockResolvedValue({ approvals: [] });
    h.submitInterruptionDecision.mockResolvedValueOnce({
      status: 'queued',
      resolved: true,
      resumed: true,
      queuePosition: 2,
    });
    await click(buttonByText(container, '我已完成登录，继续运行'));
    await flushTasks();
    await flushTasks();
    expect(container.querySelector('[data-login-handback-queue="true"]')).not.toBeNull();
    expect(
      container.querySelector('[data-login-handback-queue-position="true"]')?.textContent,
    ).toContain('当前排队第 2 位');

    await act(async () => {
      emitCheckpointResolved(source);
    });
    await flushTasks();
    await flushTasks();
    expect(container.querySelector('[data-login-handback-queue="true"]')).not.toBeNull();
    expect(
      container.querySelector('[data-login-handback-queue-position="true"]')?.textContent,
    ).toContain('当前排队第 2 位');
  });

  it('does not let another session checkpoint_resolved close the current login drawer', async () => {
    const otherApproval = {
      ...loginApproval,
      checkpointId: 'cp-other',
      browserSessionId: 'sess-other',
      profileKey: 'other',
      profileDisplayName: '其他账号',
    };
    const { container, source } = await mountWithLoginApproval([
      loginApproval,
      otherApproval,
    ]);
    h.listPendingApprovals.mockResolvedValue({ approvals: [loginApproval] });
    await act(async () => {
      emitCheckpointResolved(source, { checkpointId: 'cp-other' });
    });
    await flushTasks();
    await flushTasks();
    expect(buttonByText(container, '我已完成登录，继续运行')).toBeTruthy();
    expect(container.querySelector('[data-login-handback-queue="true"]')).toBeNull();
  });
});
