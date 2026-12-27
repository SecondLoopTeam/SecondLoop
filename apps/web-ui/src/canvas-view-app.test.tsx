// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { readFileSync } from 'node:fs';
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
  const saveWorkbench = vi.fn(async () => ({
    revision: 2,
    blackboard: emptyBoard(),
    canRedo: false,
  }));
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
  const getRun = vi.fn(async (_runId: string): Promise<unknown> => {
    throw new Error('no run in test');
  });
  const getNodeItems = vi.fn(async (_runId: string, nodeId: string) => ({
    nodeId,
    autoRelease: true,
    items: [] as Array<{ itemKey: string; state: string; attempt: number }>,
  }));
  const getNodeEvolutionStatus = vi.fn(async (runId: string, nodeId: string) => ({
    runId,
    nodeId,
    applied: null,
    pendingAbsorbCount: 0,
    running: false,
  }));
  const getSkillEvolutionState = vi.fn(async (_graphId: string) => ({
    nodes: {} as Record<string, unknown>,
  }));
  const listSkillEvolutionRecords = vi.fn(async () => ({
    records: [] as Array<Record<string, unknown>>,
  }));
  const listSkillVersions = vi.fn(async (_graphId: string, _nodeId: string) => ({
    versions: [] as Array<Record<string, unknown>>,
    totalVersions: 0,
    events: [] as Array<Record<string, unknown>>,
  }));
  const rollbackSkillVersion = vi.fn(async (_request: Record<string, unknown>) => ({}));
  const retireSkillVersion = vi.fn(async (_versionId: string, _request: Record<string, unknown>) => ({}));
  const submitItemApproval = vi.fn(async () => ({ ok: true }));
  const retryFailedItems = vi.fn(async () => ({ runId: '', itemKeys: [] }));
  const getRunGraph = vi.fn(async (_runId: string): Promise<unknown> => {
    throw new Error('no run graph in test');
  });
  const issueBrowserLiveViewTicket = vi.fn(async (sessionId: string) => ({
    sessionId,
    embedUrl: `/api/browser/sessions/${sessionId}/live-view?ticket=t1`,
    expiresAt: new Date(Date.now() + 300_000).toISOString(),
  }));
  const submitInterruptionDecision = vi.fn(async () => ({
    status: 'active',
    resolved: false,
    resumed: false,
  }));
  const resumeBrowserCheckpoint = vi.fn(async () => ({ ok: true, runId: 'run-new' }));
  const releaseBrowserSession = vi.fn(async () => undefined);
  const abortBrowserCheckpoint = vi.fn(async () => ({ ok: true }));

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
    getNodeItems,
    getNodeEvolutionStatus,
    getSkillEvolutionState,
    listSkillEvolutionRecords,
    listSkillVersions,
    rollbackSkillVersion,
    retireSkillVersion,
    submitItemApproval,
    retryFailedItems,
    issueBrowserLiveViewTicket,
    submitInterruptionDecision,
    resumeBrowserCheckpoint,
    releaseBrowserSession,
    abortBrowserCheckpoint,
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
    getNodeItems: h.getNodeItems,
    getNodeEvolutionStatus: h.getNodeEvolutionStatus,
    getSkillEvolutionState: h.getSkillEvolutionState,
    listSkillEvolutionRecords: h.listSkillEvolutionRecords,
    listSkillVersions: h.listSkillVersions,
    rollbackSkillVersion: h.rollbackSkillVersion,
    retireSkillVersion: h.retireSkillVersion,
    submitItemApproval: h.submitItemApproval,
    retryFailedItems: h.retryFailedItems,
    issueBrowserLiveViewTicket: h.issueBrowserLiveViewTicket,
    submitInterruptionDecision: h.submitInterruptionDecision,
    resumeBrowserCheckpoint: h.resumeBrowserCheckpoint,
    releaseBrowserSession: h.releaseBrowserSession,
    abortBrowserCheckpoint: h.abortBrowserCheckpoint,
    listBrowserProfiles: vi.fn(async () => ({ profiles: [] })),
    listDeliverables: vi.fn(async () => ({ deliverables: [] })),
    listActiveBuildJobs: vi.fn(async () => []),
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

vi.setConfig({ testTimeout: 20000 });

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

/**
 * Mount the real <App> over the same mocked API the new-draft scaffolding uses. These tests
 * drive real handlers / DOM (banner button, popstate, palette, undo) rather than pure helpers,
 * which is what the independent review asked for: the six wiring bugs slipped past the
 * pure-function tests precisely because nothing exercised the whole tree.
 */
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
  await flushTasks();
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

function buttonByTitle(container: HTMLElement, title: string): HTMLButtonElement | undefined {
  return container.querySelector(`button[title="${title}"]`) as HTMLButtonElement | undefined;
}

/**
 * Pull the React `onClick` prop off a rendered element. Used to keep a reference to a live
 * control's handler across a re-render, so a *stale* callback firing during a read-only
 * history snapshot can be exercised the way a late event would.
 */
function reactOnClick(node: Element): ((event: unknown) => void) | undefined {
  for (const key of Object.keys(node)) {
    if (!key.startsWith('__reactProps$')) continue;
    const props = (node as unknown as Record<string, { onClick?: unknown }>)[key];
    if (typeof props?.onClick === 'function') {
      return props.onClick as (event: unknown) => void;
    }
  }
  return undefined;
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

function makeRun(overrides: Record<string, unknown> = {}): unknown {
  return {
    runId: 'r1',
    workspaceId: 'ws',
    graphId: 'g1',
    graphVersion: 1,
    runNumber: 1,
    status: 'succeeded',
    createdAt: '',
    updatedAt: '',
    nodes: [],
    lastSeq: 0,
    ...overrides,
  };
}

function runSummary(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    runId: 'r1',
    graphId: 'g1',
    status: 'succeeded',
    runNumber: 1,
    createdAt: '2024-01-01',
    updatedAt: '',
    statusLabel: '成功',
    entrySummary: '',
    pendingApprovals: 0,
    ...overrides,
  };
}

function failedStepGraph(): GraphIR {
  return {
    graphId: 'g1',
    version: 1,
    blackboardSchemaVersion: 1,
    nodes: [
      {
        id: 's1',
        nodeType: 'step',
        label: '抓取商品详情',
        kind: 'skill',
        executionTier: 'fast',
        skillRef: { skillId: 'xhs', skillVersion: '1' },
        inputs: [],
        outputs: [],
        config: {},
        budget: { maxTokens: 1 },
      },
    ],
    edges: [],
  } as unknown as GraphIR;
}

function failedRun(): unknown {
  return makeRun({
    runId: 'r1',
    status: 'failed',
    graphVersion: 1,
    nodes: [
      { nodeId: 's1', state: 'failed', attempt: 1, error: '技能脚本语法错误：unexpected indentation', failureClass: 'skill' },
    ],
  });
}

beforeEach(() => {
  h.resetState();
  FakeEventSource.instances = [];
  globalThis.EventSource = FakeEventSource as unknown as typeof EventSource;
  window.history.replaceState(null, '', '/');
  h.getWorkbench.mockClear();
  h.startRun.mockReset().mockResolvedValue({ runId: 'run-1', status: 'queued' as const });
  h.saveWorkbench.mockReset().mockResolvedValue({ revision: 2, blackboard: h.emptyBoard(), canRedo: false });
  h.undoWorkbench.mockReset().mockResolvedValue({
    revision: 2,
    graph: h.graphs.get('g1') ?? h.makeGraph('g1'),
    blackboard: h.emptyBoard(),
    canUndo: false,
    canRedo: true,
    diff: h.emptyDiff(),
  });
  h.mutateWorkbench.mockClear();
  h.listRuns.mockReset().mockResolvedValue({ runs: [] });
  h.listPendingApprovals.mockReset().mockResolvedValue({ approvals: [] });
  h.listSkills.mockReset().mockResolvedValue([]);
  h.getRun.mockReset().mockRejectedValue(new Error('no run in test'));
  h.getRunGraph.mockReset().mockRejectedValue(new Error('no run graph in test'));
  h.getNodeItems.mockReset().mockResolvedValue({ nodeId: 's-elem', autoRelease: true, items: [] });
  h.getNodeEvolutionStatus
    .mockReset()
    .mockImplementation(async (runId: string, nodeId: string) => ({
      runId,
      nodeId,
      applied: null,
      pendingAbsorbCount: 0,
      running: false,
    }));
  h.getSkillEvolutionState.mockReset().mockResolvedValue({ nodes: {} });
  h.listSkillEvolutionRecords.mockReset().mockResolvedValue({ records: [] });
  h.listSkillVersions
    .mockReset()
    .mockResolvedValue({ versions: [], totalVersions: 0, events: [] });
  h.rollbackSkillVersion.mockReset().mockResolvedValue({});
  h.retireSkillVersion.mockReset().mockResolvedValue({});
  h.submitItemApproval.mockReset().mockResolvedValue({ ok: true });
  h.retryFailedItems.mockReset().mockResolvedValue({ runId: '', itemKeys: [] });
  h.revision.value = 1;
  h.flags.canUndo = false;
  h.flags.canRedo = false;
});

describe('Scenario A — a finished run does not lock the workbench into a snapshot', () => {
  it('a persisted draft write after the run un/overlays it while the URL stays run-free', async () => {
    h.graphs.set('g1', { ...starterGraph(), graphId: 'g1' });
    h.flags.canUndo = true;
    // The run list's newest is in flight once (so it is followed), but the run detail reports
    // it has already finished at the draft's current revision.
    h.listRuns
      .mockResolvedValueOnce({ runs: [runSummary({ runId: 'run-1', status: 'running', statusLabel: '运行中' })] })
      .mockResolvedValue({ runs: [] });
    h.getRun.mockResolvedValue(makeRun({ runId: 'run-1', status: 'succeeded', graphVersion: 1 }));
    const container = await mountApp();
    await flushTasks();

    // A persisted draft write (Undo) advances the revision past the frozen run — the same
    // unified unbind effect fires for an agent apply.
    await click(buttonByTitle(container, '撤销上一次修改工作流'));
    await flushTasks();

    expect(h.undoWorkbench).toHaveBeenCalledTimes(1);
    expect(new URLSearchParams(window.location.search).get('run')).toBeNull();
    expect(container.querySelector('[data-snapshot-banner]')).toBeNull();
    // It never fetched a frozen graph: a live run never becomes a read-only replay.
    expect(h.getRunGraph).not.toHaveBeenCalled();
  });
});

describe('Scenario B — history replay returns to the draft with the preview re-synced', () => {
  it('drops ?run=, reloads the newest draft, and seeds the preview so the next edit is not 409', async () => {
    h.graphs.set('g1', { ...starterGraph(), graphId: 'g1' });
    h.revision.value = 5;
    h.flags.canUndo = true;
    h.getRunGraph.mockResolvedValue({
      graph: { ...starterGraph(), graphId: 'g1' },
      graphVersion: 1,
      graphId: 'g1',
      runId: 'r1',
    });
    h.getRun.mockResolvedValue(makeRun({ runId: 'r1', status: 'succeeded', graphVersion: 1 }));
    window.history.replaceState(null, '', '/?graph=g1&run=r1');
    const container = await mountApp();
    await flushTasks();

    expect(container.querySelector('[data-snapshot-banner]')).not.toBeNull();
    expect(container.textContent).toContain('正在查看历史运行快照（只读）');

    // Another tab moved the draft on while we were looking at history.
    h.revision.value = 7;
    h.getWorkbench.mockClear();
    await click(buttonContaining(container, '返回编辑草稿'));
    await flushTasks();

    expect(new URLSearchParams(window.location.search).get('run')).toBeNull();
    expect(new URLSearchParams(window.location.search).get('graph')).toBe('g1');
    expect(h.getWorkbench).toHaveBeenCalled();

    // The next edit must build on the reloaded revision (7), not the stale one (5) → no 409.
    h.undoWorkbench.mockClear();
    await click(buttonByTitle(container, '撤销上一次修改工作流'));
    await flushTasks();
    expect(h.undoWorkbench).toHaveBeenCalledTimes(1);
    const undoCall = h.undoWorkbench.mock.calls[0] as unknown as [
      { baseRevision: number; graphId: string },
    ];
    expect(undoCall[0].baseRevision).toBe(7);
    expect(undoCall[0].graphId).toBe('g1');
  });
});

describe('Scenario E — a same-topology history run is fully read-only (failed step)', () => {
  it('hides/disables the #95 diagnose and every rerun/retry entry while a history run is shown', async () => {
    const graph = failedStepGraph();
    h.graphs.set('g1', graph);
    h.getRunGraph.mockResolvedValue({ graph, graphVersion: 1, graphId: 'g1', runId: 'r1' });
    h.getRun.mockResolvedValue(failedRun());
    window.history.replaceState(null, '', '/?graph=g1&run=r1');
    const container = await mountApp();
    await flushTasks();

    // 场景 E: topology identical to the draft, but ?run= still enters the read-only replay.
    expect(container.querySelector('[data-snapshot-banner]')).not.toBeNull();
    expect(container.textContent).toContain('正在查看历史运行快照（只读）');

    // Open the failed step's detail drawer the way an operator does: click the node card.
    // (A real canvas click keeps React Flow's own selection in sync; driving selection purely
    // through props triggers a React Flow controlled-selection echo that is unrelated to this
    // read-only behaviour and is out of scope here.)
    const flowNode = container.querySelector('.react-flow__node[data-id="s1"]');
    expect(flowNode).not.toBeNull();
    await act(async () => {
      flowNode!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flushTasks();

    // The drawer is read-only: no #95 diagnose, no "带修改意见重试", retry scopes disabled.
    expect(container.querySelector('[data-readonly-banner]')).not.toBeNull();
    expect(container.querySelector('[data-node-diagnose]')).toBeNull();
    expect(container.textContent).not.toContain('按本次报错 AI 诊断修复');
    expect(container.querySelector('[data-rerun-instruction]')).toBeNull();
    expect(buttonByText(container, '仅重试此步')?.disabled).toBe(true);
    expect(buttonByText(container, '单步重跑')?.disabled).toBe(true);
  });
});

describe('Scenario G — a cross-workflow / dead ?run= never paints over the draft', () => {
  it('shows a notice, clears the bad run with replaceState, and never streams the unverified run', async () => {
    h.addWorkflow('g2', 'B');
    h.getRunGraph.mockResolvedValue({
      graph: { ...h.makeGraph('g2') },
      graphVersion: 1,
      graphId: 'g2',
      runId: 'rb',
    });
    window.history.replaceState(null, '', '/?graph=g1&run=rb');
    const container = await mountApp();
    await flushTasks();

    expect(container.textContent).toContain('该历史运行不存在或不属于当前工作流');
    expect(new URLSearchParams(window.location.search).get('run')).toBeNull();
    expect(new URLSearchParams(window.location.search).get('graph')).toBe('g1');
    expect(container.querySelector('[data-snapshot-banner]')).toBeNull();
    // No run/stream request was made against the unverified cross-workflow id.
    expect(h.getRun).not.toHaveBeenCalled();
  });
});

describe('Scenario H — browser back/forward stays in sync', () => {
  it('back to the draft clears the overlay + reloads; forward re-enters the verified replay', async () => {
    h.graphs.set('g1', { ...starterGraph(), graphId: 'g1' });
    h.getRunGraph.mockResolvedValue({
      graph: { ...starterGraph(), graphId: 'g1' },
      graphVersion: 1,
      graphId: 'g1',
      runId: 'r1',
    });
    h.getRun.mockResolvedValue(makeRun({ runId: 'r1', status: 'succeeded', graphVersion: 1 }));
    window.history.replaceState(null, '', '/?graph=g1&run=r1');
    const container = await mountApp();
    await flushTasks();
    expect(container.querySelector('[data-snapshot-banner]')).not.toBeNull();

    h.getWorkbench.mockClear();
    await act(async () => {
      window.history.replaceState(null, '', '/?graph=g1');
      window.dispatchEvent(new window.PopStateEvent('popstate'));
    });
    await flushTasks();
    expect(container.querySelector('[data-snapshot-banner]')).toBeNull();
    expect(new URLSearchParams(window.location.search).get('run')).toBeNull();
    expect(h.getWorkbench).toHaveBeenCalled();

    await act(async () => {
      window.history.replaceState(null, '', '/?graph=g1&run=r1');
      window.dispatchEvent(new window.PopStateEvent('popstate'));
    });
    await flushTasks();
    await flushTasks();
    expect(container.querySelector('[data-snapshot-banner]')).not.toBeNull();
  });
});

describe('focusNextApproval — leaving history before selecting a live run (P1-2)', () => {
  it('returns to the draft and clears ?run= before selecting the next pending run', async () => {
    const graph = failedStepGraph();
    h.graphs.set('g1', graph);
    h.getRunGraph.mockResolvedValue({ graph, graphVersion: 1, graphId: 'g1', runId: 'r1' });
    h.getRun.mockResolvedValue(makeRun({ runId: 'r1', status: 'running', graphVersion: 1 }));
    // The pending approval targets a node that is not in this draft: we are asserting the
    // exit-history routing (URL/snapshot), and the target node's drawer is irrelevant here.
    // (Selecting an in-graph node purely through props triggers a React Flow controlled-
    // selection echo unrelated to this routing behaviour — see Scenario E's note.)
    h.listPendingApprovals.mockResolvedValue({
      approvals: [
        { runId: 'r2', nodeId: 'ghost-node', artifactNodeId: 'ghost-node', attempt: 1 },
      ],
    });
    window.history.replaceState(null, '', '/?graph=g1&run=r1');
    const container = await mountApp();
    await flushTasks();
    await flushTasks();
    expect(container.querySelector('[data-snapshot-banner]')).not.toBeNull();

    const pendingButton = buttonContaining(container, '待确认');
    expect(pendingButton).toBeTruthy();
    await click(pendingButton);
    await flushTasks();

    // Left history for the workbench; nothing stale remains in the URL.
    expect(new URLSearchParams(window.location.search).get('run')).toBeNull();
    expect(new URLSearchParams(window.location.search).get('graph')).toBe('g1');
    expect(container.querySelector('[data-snapshot-banner]')).toBeNull();
  });
});

describe('Command palette — selecting a history run enters the read-only replay', () => {
  it('routes a palette run: command through the shared history entry', async () => {
    h.graphs.set('g1', { ...starterGraph(), graphId: 'g1' });
    h.getRunGraph.mockResolvedValue({
      graph: { ...starterGraph(), graphId: 'g1' },
      graphVersion: 1,
      graphId: 'g1',
      runId: 'r1',
    });
    h.getRun.mockResolvedValue(makeRun({ runId: 'r1', status: 'succeeded', graphVersion: 1 }));
    h.listRuns.mockResolvedValue({ runs: [runSummary({ runId: 'r1', status: 'succeeded', statusLabel: '成功' })] });
    const container = await mountApp();
    await flushTasks();

    await act(async () => {
      window.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true }));
    });
    await flushTasks();

    const dialog = container.querySelector('[role="dialog"]');
    expect(dialog).not.toBeNull();
    const runButton = Array.from(dialog!.querySelectorAll('button')).find((candidate) =>
      (candidate.textContent ?? '').includes('第 1 次'),
    ) as HTMLButtonElement | undefined;
    expect(runButton).toBeTruthy();
    await click(runButton);
    await flushTasks();

    expect(new URLSearchParams(window.location.search).get('run')).toBe('r1');
    expect(container.querySelector('[data-snapshot-banner]')).not.toBeNull();
    expect(h.getRunGraph).toHaveBeenCalled();
  });
});

describe('Closing the node drawer — the canvas survives an external deselect', () => {
  // Regression: closing the drawer via its × (or any other shell path that clears the node
  // selection) used to flip `selectedNodeIds` and React Flow's own selection back and forth
  // forever. React bailed out with "Maximum update depth exceeded" and, in the browser (no
  // ErrorBoundary), the whole tree blanked out until a manual reload. The close must deselect
  // the card and leave the canvas mounted.
  it('closes via × for a step and an artifact node without crashing or leaving a selected card', async () => {
    h.graphs.set('g1', { ...starterGraph(), graphId: 'g1' });
    const container = await mountApp();
    await flushTasks();

    for (const nodeId of ['format', 'document']) {
      const flowNode = container.querySelector(`.react-flow__node[data-id="${nodeId}"]`);
      expect(flowNode).not.toBeNull();
      await act(async () => {
        flowNode!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      });
      await flushTasks();
      expect(container.querySelector('[data-node-drawer]')).not.toBeNull();

      const closeBtn = container.querySelector(
        'button[aria-label="关闭抽屉"]',
      ) as HTMLButtonElement | null;
      expect(closeBtn).not.toBeNull();
      await click(closeBtn!);
      await flushTasks();

      expect(container.querySelector('[data-node-drawer]')).toBeNull();
      expect(container.querySelector('.react-flow')).not.toBeNull();
      // The deselected card must not linger as a React Flow selection.
      expect(container.querySelector('.react-flow__node.selected')).toBeNull();
    }
  });

  it('closes via a canvas pane click and by switching nodes without crashing', async () => {
    h.graphs.set('g1', { ...starterGraph(), graphId: 'g1' });
    const container = await mountApp();
    await flushTasks();

    // Pane click.
    await act(async () => {
      container
        .querySelector('.react-flow__node[data-id="brief"]')!
        .dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flushTasks();
    expect(container.querySelector('[data-node-drawer]')).not.toBeNull();
    await act(async () => {
      (container.querySelector('.react-flow__pane') as HTMLElement).dispatchEvent(
        new MouseEvent('click', { bubbles: true }),
      );
    });
    await flushTasks();
    expect(container.querySelector('[data-node-drawer]')).toBeNull();
    expect(container.querySelector('.react-flow')).not.toBeNull();

    // Switching straight from one node to another must also settle.
    await act(async () => {
      container
        .querySelector('.react-flow__node[data-id="brief"]')!
        .dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flushTasks();
    await act(async () => {
      container
        .querySelector('.react-flow__node[data-id="format"]')!
        .dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flushTasks();
    expect(container.querySelector('[data-node-drawer]')?.getAttribute('data-node-id')).toBe('format');
    expect(container.querySelector('.react-flow')).not.toBeNull();
  });
});


describe('Issue #133 — concurrent item events refresh progress while the run stays running', () => {
  it('updates item counts on item events and keeps the stop button enabled', async () => {
    const concurrentGraph: GraphIR = {
      graphId: 'g1',
      version: 1,
      blackboardSchemaVersion: 1,
      nodes: [
        {
          id: 'a-src',
          nodeType: 'artifact',
          label: '源列表',
          dataType: {
            media: 'json',
            cardinality: 'list',
            elementType: { media: 'json', cardinality: 'single' },
          },
        },
        {
          id: 's-elem',
          nodeType: 'step',
          label: '并发处理',
          kind: 'skill',
          executionTier: 'fast',
          skillRef: { skillId: 'x', skillVersion: '1' },
          inputs: [],
          outputs: [],
          config: {},
          budget: { maxTokens: 1 },
        },
        {
          id: 'a-mid',
          nodeType: 'artifact',
          label: '结果',
          dataType: {
            media: 'json',
            cardinality: 'list',
            elementType: { media: 'json', cardinality: 'single' },
          },
        },
      ],
      edges: [
        {
          id: 'e-src',
          source: 'a-src',
          target: 's-elem',
          direction: 'artifact_to_step',
          slot: 'item',
          kind: 'data',
          fanout: 'element',
        },
        {
          id: 'e-mid',
          source: 's-elem',
          target: 'a-mid',
          direction: 'step_to_artifact',
          slot: 'out',
          kind: 'data',
        },
      ],
    } as unknown as GraphIR;
    h.graphs.set('g1', concurrentGraph);
    h.getRunGraph.mockResolvedValue({
      graph: concurrentGraph,
      graphVersion: 1,
      graphId: 'g1',
      runId: 'r1',
    });
    h.getRun.mockResolvedValue(
      makeRun({
        runId: 'r1',
        status: 'running',
        graphVersion: 1,
        nodes: [
          { nodeId: 's-elem', nodeType: 'step', state: 'running', attempt: 1 },
          { nodeId: 'a-mid', nodeType: 'artifact', state: 'running', attempt: 1 },
        ],
      }),
    );
    let itemTotal = 2;
    h.getNodeItems.mockImplementation(async (_runId: string, nodeId: string) => ({
      nodeId,
      autoRelease: true,
      items: Array.from({ length: itemTotal }, (_, index) => ({
        itemKey: `e${String(index + 1)}`,
        state: 'running',
        attempt: 1,
      })),
    }));

    window.history.replaceState(null, '', '/?graph=g1&run=r1');
    const container = await mountApp();
    await flushTasks();
    await flushTasks();

    expect(container.textContent).toContain('运行中 2 条');
    const stopButton = buttonByTitle(container, '停止正在进行的运行');
    expect(stopButton).toBeTruthy();
    expect(stopButton?.disabled).toBe(false);

    const source = FakeEventSource.instances.at(-1);
    expect(source).toBeTruthy();
    itemTotal = 3;
    await act(async () => {
      source!.emit({
        runId: 'r1',
        nodeId: 's-elem',
        attempt: 1,
        itemKey: 'e3',
        seq: 1,
        ts: 1,
        kind: 'node_started',
        payload: { itemKey: 'e3' },
      });
    });
    await flushTasks();
    await flushTasks();

    expect(h.getNodeItems.mock.calls.length).toBeGreaterThan(1);
    expect(container.textContent).toContain('运行中 3 条');
    expect(buttonByTitle(container, '停止正在进行的运行')?.disabled).toBe(false);
  });

  function concurrentLaneGraph(): GraphIR {
    return {
      graphId: 'g1',
      version: 1,
      blackboardSchemaVersion: 1,
      nodes: [
        {
          id: 'a-src',
          nodeType: 'artifact',
          label: '源列表',
          dataType: {
            media: 'json',
            cardinality: 'list',
            elementType: { media: 'json', cardinality: 'single' },
          },
        },
        {
          id: 's-elem',
          nodeType: 'step',
          label: '并发处理',
          kind: 'skill',
          executionTier: 'fast',
          skillRef: { skillId: 'x', skillVersion: '1' },
          inputs: [],
          outputs: [],
          config: {},
          budget: { maxTokens: 1 },
        },
        {
          id: 'a-mid',
          nodeType: 'artifact',
          label: '结果',
          dataType: {
            media: 'json',
            cardinality: 'list',
            elementType: { media: 'json', cardinality: 'single' },
          },
        },
      ],
      edges: [
        {
          id: 'e-src',
          source: 'a-src',
          target: 's-elem',
          direction: 'artifact_to_step',
          slot: 'item',
          kind: 'data',
          fanout: 'element',
        },
        {
          id: 'e-mid',
          source: 's-elem',
          target: 'a-mid',
          direction: 'step_to_artifact',
          slot: 'out',
          kind: 'data',
        },
      ],
    } as unknown as GraphIR;
  }

  function prepareRunningLane(items: () => Array<{ itemKey: string; state: string; attempt: number }>) {
    const laneGraph = concurrentLaneGraph();
    h.graphs.set('g1', laneGraph);
    h.getRunGraph.mockResolvedValue({
      graph: laneGraph,
      graphVersion: 1,
      graphId: 'g1',
      runId: 'r1',
    });
    h.getRun.mockResolvedValue(
      makeRun({
        runId: 'r1',
        status: 'running',
        graphVersion: 1,
        nodes: [
          { nodeId: 's-elem', nodeType: 'step', state: 'running', attempt: 1 },
          { nodeId: 'a-mid', nodeType: 'artifact', state: 'running', attempt: 1 },
        ],
      }),
    );
    h.getNodeItems.mockImplementation(async (_runId: string, nodeId: string) => ({
      nodeId,
      autoRelease: false,
      items: items(),
    }));
    window.history.replaceState(null, '', '/?graph=g1&run=r1');
  }

  it('refreshes items on node_skipped and when envelope itemKey is empty but payload has it', async () => {
    let itemTotal = 2;
    prepareRunningLane(() =>
      Array.from({ length: itemTotal }, (_, index) => ({
        itemKey: `e${String(index + 1)}`,
        state: 'running',
        attempt: 1,
      })),
    );
    const container = await mountApp();
    await flushTasks();
    await flushTasks();
    expect(container.textContent).toContain('运行中 2 条');

    const source = FakeEventSource.instances.at(-1)!;
    itemTotal = 3;
    await act(async () => {
      source.emit({
        runId: 'r1',
        nodeId: 's-elem',
        attempt: 1,
        itemKey: 'e3',
        seq: 1,
        ts: 1,
        kind: 'node_skipped',
        payload: { itemKey: 'e3', reason: 'upstream_failed' },
      });
    });
    await flushTasks();
    await flushTasks();
    expect(container.textContent).toContain('运行中 3 条');

    itemTotal = 4;
    await act(async () => {
      source.emit({
        runId: 'r1',
        nodeId: 's-elem',
        attempt: 1,
        itemKey: '',
        seq: 2,
        ts: 2,
        kind: 'node_started',
        payload: { itemKey: 'e4' },
      });
    });
    await flushTasks();
    await flushTasks();
    expect(container.textContent).toContain('运行中 4 条');
  });

  it('coalesces continuous item events into one trailing items refresh', async () => {
    prepareRunningLane(() => [{ itemKey: 'e1', state: 'running', attempt: 1 }]);
    const deferred = <T,>() => {
      let resolve!: (value: T) => void;
      const promise = new Promise<T>((res) => {
        resolve = res;
      });
      return { promise, resolve };
    };
    const pending: Array<ReturnType<typeof deferred<unknown>>> = [];
    h.getNodeItems.mockImplementation(() => {
      const response = deferred<unknown>();
      pending.push(response);
      return response.promise as Promise<{
        nodeId: string;
        autoRelease: boolean;
        items: Array<{ itemKey: string; state: string; attempt: number }>;
      }>;
    });
    const container = await mountApp();
    await flushTasks();
    await flushTasks();
    expect(pending).toHaveLength(1);

    const source = FakeEventSource.instances.at(-1)!;
    for (let index = 1; index <= 3; index += 1) {
      await act(async () => {
        source.emit({
          runId: 'r1',
          nodeId: 's-elem',
          attempt: 1,
          itemKey: `e${String(index)}`,
          seq: index,
          ts: index,
          kind: 'node_started',
          payload: { itemKey: `e${String(index)}` },
        });
      });
      await flushTasks();
    }
    expect(pending).toHaveLength(1);

    pending[0]!.resolve({
      nodeId: 's-elem',
      autoRelease: true,
      items: [{ itemKey: 'e1', state: 'running', attempt: 1 }],
    });
    await flushTasks();
    await flushTasks();
    expect(pending).toHaveLength(2);
    pending[1]!.resolve({
      nodeId: 's-elem',
      autoRelease: true,
      items: Array.from({ length: 3 }, (_, index) => ({
        itemKey: `e${String(index + 1)}`,
        state: 'running',
        attempt: 1,
      })),
    });
    await flushTasks();
    await flushTasks();
    expect(container.textContent).toContain('运行中 3 条');
  });

  it('starts the new run items refresh immediately while the old run request is still hanging', async () => {
    const laneGraph = concurrentLaneGraph();
    h.graphs.set('g1', laneGraph);
    h.getRunGraph.mockImplementation(async (runId: string) => ({
      graph: laneGraph,
      graphVersion: 1,
      graphId: 'g1',
      runId,
    }));
    h.getRun.mockImplementation(async (runId: string) =>
      makeRun({
        runId,
        status: 'running',
        graphVersion: 1,
        nodes: [
          { nodeId: 's-elem', nodeType: 'step', state: 'running', attempt: 1 },
          { nodeId: 'a-mid', nodeType: 'artifact', state: 'running', attempt: 1 },
        ],
      }),
    );
    const deferred = <T,>() => {
      let resolve!: (value: T) => void;
      const promise = new Promise<T>((res) => {
        resolve = res;
      });
      return { promise, resolve };
    };
    const r1Pending: Array<ReturnType<typeof deferred<unknown>>> = [];
    h.getNodeItems.mockImplementation((runId: string, nodeId: string) => {
      if (runId === 'r1') {
        const response = deferred<unknown>();
        r1Pending.push(response);
        return response.promise as Promise<{
          nodeId: string;
          autoRelease: boolean;
          items: Array<{ itemKey: string; state: string; attempt: number }>;
        }>;
      }
      return Promise.resolve({
        nodeId,
        autoRelease: false,
        items: [
          { itemKey: 'e1', state: 'running', attempt: 1 },
          { itemKey: 'e2', state: 'running', attempt: 1 },
        ],
      });
    });
    window.history.replaceState(null, '', '/?graph=g1&run=r1');
    const container = await mountApp();
    await flushTasks();
    await flushTasks();
    expect(r1Pending).toHaveLength(1);

    await act(async () => {
      window.history.replaceState(null, '', '/?graph=g1&run=r2');
      window.dispatchEvent(new window.PopStateEvent('popstate'));
    });
    await flushTasks();
    await flushTasks();
    await flushTasks();
    expect(h.getNodeItems.mock.calls.some((call) => call[0] === 'r2')).toBe(true);
    expect(container.textContent).toContain('运行中 2 条');

    r1Pending[0]!.resolve({
      nodeId: 's-elem',
      autoRelease: false,
      items: [{ itemKey: 'e1', state: 'awaiting_approval', attempt: 1 }],
    });
    await flushTasks();
    await flushTasks();
    expect(container.textContent).toContain('运行中 2 条');
  });

  it('self-heals an item success event that read the pre-write row via one short delayed refresh', async () => {
    prepareRunningLane(() => [
      { itemKey: 'e1', state: 'succeeded', attempt: 1 },
      { itemKey: 'e2', state: 'running', attempt: 1 },
      { itemKey: 'e3', state: 'running', attempt: 1 },
    ]);
    let fresh = false;
    h.getNodeItems.mockImplementation(async (_runId: string, nodeId: string) => ({
      nodeId,
      autoRelease: false,
      items: [
        { itemKey: 'e1', state: 'succeeded', attempt: 1 },
        { itemKey: 'e2', state: fresh ? 'succeeded' : 'running', attempt: 1 },
        { itemKey: 'e3', state: 'running', attempt: 1 },
      ],
    }));
    const container = await mountApp();
    await flushTasks();
    await flushTasks();
    expect(container.textContent).toContain('运行中 2 条');

    const callsBeforeEvent = h.getNodeItems.mock.calls.length;
    const source = FakeEventSource.instances.at(-1)!;
    vi.useFakeTimers();
    try {
      const flushFake = async (): Promise<void> => {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(0);
        });
        await act(async () => {
          await Promise.resolve();
        });
        await act(async () => {
          await Promise.resolve();
        });
      };

      await act(async () => {
        source.emit({
          runId: 'r1',
          nodeId: 's-elem',
          attempt: 1,
          itemKey: 'e2',
          seq: 1,
          ts: 1,
          kind: 'artifact_ready',
          payload: { itemKey: 'e2', fromCache: false, artifactId: 'a2' },
        });
      });
      await flushFake();
      const callsAfterEvent = h.getNodeItems.mock.calls.length;
      expect(callsAfterEvent).toBeGreaterThan(callsBeforeEvent);
      // The first read still sees the pre-write row: total is unchanged and e2 is running.
      expect(container.textContent).toContain('运行中 2 条');

      fresh = true;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(99);
      });
      await flushFake();
      expect(h.getNodeItems.mock.calls.length).toBe(callsAfterEvent);
      expect(container.textContent).toContain('运行中 2 条');

      await act(async () => {
        await vi.advanceTimersByTimeAsync(1);
      });
      await flushFake();
      expect(h.getNodeItems.mock.calls.length).toBe(callsAfterEvent + 1);
      expect(container.textContent).toContain('运行中 1 条');

      // Consecutive completion events share one debounced tail refresh.
      await act(async () => {
        source.emit({
          runId: 'r1',
          nodeId: 'a-mid',
          attempt: 1,
          itemKey: 'e3',
          seq: 2,
          ts: 2,
          kind: 'artifact_ready',
          payload: { itemKey: 'e3', fromCache: false, artifactId: 'a3' },
        });
      });
      await act(async () => {
        source.emit({
          runId: 'r1',
          nodeId: 'a-mid',
          attempt: 1,
          itemKey: 'e3',
          seq: 3,
          ts: 3,
          kind: 'checkpoint_resolved',
          payload: { itemKey: 'e3', checkpointKind: 'stalled', decision: 'allow_once' },
        });
      });
      await flushFake();
      const callsAfterBurst = h.getNodeItems.mock.calls.length;
      expect(callsAfterBurst).toBeGreaterThan(callsAfterEvent + 1);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(99);
      });
      await flushFake();
      expect(h.getNodeItems.mock.calls.length).toBe(callsAfterBurst);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(1);
      });
      await flushFake();
      expect(h.getNodeItems.mock.calls.length).toBe(callsAfterBurst + 1);

      const callsAfterHeal = h.getNodeItems.mock.calls.length;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(500);
      });
      await flushFake();
      expect(h.getNodeItems.mock.calls.length).toBe(callsAfterHeal);
    } finally {
      vi.useRealTimers();
    }
  });

  it('ignores an older single-node items response that resolves after a newer one', async () => {
    const laneGraph = concurrentLaneGraph();
    h.graphs.set('g1', laneGraph);
    h.listRuns.mockResolvedValue({
      runs: [runSummary({ runId: 'r1', status: 'running', statusLabel: '运行中' })],
    });
    h.getRun.mockResolvedValue(
      makeRun({
        runId: 'r1',
        status: 'running',
        graphVersion: 1,
        nodes: [
          { nodeId: 's-elem', nodeType: 'step', state: 'running', attempt: 1 },
          { nodeId: 'a-mid', nodeType: 'artifact', state: 'running', attempt: 1 },
        ],
      }),
    );
    h.getNodeItems.mockImplementation(async (_runId: string, nodeId: string) => ({
      nodeId,
      autoRelease: false,
      items: [
        { itemKey: 'e1', state: 'awaiting_approval', attempt: 1 },
        { itemKey: 'f1', state: 'failed', attempt: 1 },
        { itemKey: 'f2', state: 'failed', attempt: 1 },
      ],
    }));
    window.history.replaceState(null, '', '/?graph=g1');
    const container = await mountApp();
    await flushTasks();
    await flushTasks();
    await flushTasks();
    expect(container.querySelector('[data-snapshot-banner]')).toBeNull();
    expect(container.textContent).toContain('已完成 0 条');

    const flowNode = container.querySelector('.react-flow__node[data-id="s-elem"]');
    expect(flowNode).not.toBeNull();
    await act(async () => {
      flowNode!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flushTasks();
    const openConsole = buttonContaining(container, '查看全部条目');
    expect(openConsole).toBeTruthy();
    await click(openConsole!);
    await flushTasks();

    const deferred = <T,>() => {
      let resolve!: (value: T) => void;
      const promise = new Promise<T>((res) => {
        resolve = res;
      });
      return { promise, resolve };
    };
    const pendingResponses: Array<ReturnType<typeof deferred<unknown>>> = [];
    h.getNodeItems.mockImplementation((_runId: string, nodeId: string) => {
      const response = deferred<unknown>();
      pendingResponses.push(response);
      return response.promise as Promise<{
        nodeId: string;
        autoRelease: boolean;
        items: Array<{ itemKey: string; state: string; attempt: number }>;
      }>;
    });

    const retry1 = container.querySelector('[data-row-retry="f1"]') as HTMLButtonElement;
    const retry2 = container.querySelector('[data-row-retry="f2"]') as HTMLButtonElement;
    expect(retry1).toBeTruthy();
    expect(retry2).toBeTruthy();
    await act(async () => {
      retry1.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flushTasks();
    await act(async () => {
      retry2.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flushTasks();
    expect(h.retryFailedItems).toHaveBeenCalledTimes(2);
    expect(pendingResponses).toHaveLength(2);

    pendingResponses[1]!.resolve({
      nodeId: 's-elem',
      autoRelease: false,
      items: [
        { itemKey: 'e1', state: 'approved', attempt: 1 },
        { itemKey: 'e2', state: 'awaiting_approval', attempt: 1 },
      ],
    });
    await flushTasks();
    await flushTasks();
    expect(container.textContent).toContain('已完成 1 条');
    expect(container.textContent).toContain('待确认 1');

    pendingResponses[0]!.resolve({
      nodeId: 's-elem',
      autoRelease: false,
      items: [{ itemKey: 'e1', state: 'awaiting_approval', attempt: 1 }],
    });
    await flushTasks();
    await flushTasks();
    expect(container.textContent).toContain('已完成 1 条');
  });
});

describe('Issue #153 restore UX — manual restore toast, drawer tab and card badge', () => {
  const variantPackage = {
    baseSkillId: 'digest',
    baseSkillVersion: '1',
    variantId: 's1-v',
    skillMarkdown: '# 清洗规则\n\n过滤空标题商品。',
    scripts: {},
  };

  function versionedStepGraph(withVariant: boolean): GraphIR {
    return {
      graphId: 'g1',
      version: 1,
      blackboardSchemaVersion: 1,
      nodes: [
        {
          id: 's1',
          nodeType: 'step',
          label: '清洗商品数据',
          kind: 'skill',
          executionTier: 'fast',
          skillRef: {
            skillId: 'digest',
            skillVersion: '1',
            ...(withVariant ? { variant: variantPackage } : {}),
          },
          inputs: [],
          outputs: [],
          config: {},
          budget: { maxTokens: 1 },
        },
      ],
      edges: [],
    } as unknown as GraphIR;
  }

  function versionView(
    id: string,
    versionNumber: number,
    status: 'active' | 'retired',
  ): Record<string, unknown> {
    return {
      id,
      workspaceId: 'ws',
      graphId: 'g1',
      nodeId: 's1',
      contentHash: `hash-${id}`,
      status,
      origin: 'auto_evolution',
      versionNumber,
      summary: versionNumber === 2 ? '优化空标题过滤' : '合并重复商品条目',
      createdAt: `2026-01-0${String(versionNumber)}T00:00:00.000Z`,
      variant: {
        ...variantPackage,
        variantId: `${id}-variant`,
        skillMarkdown: `# 第 ${String(versionNumber)} 版规则`,
      },
    };
  }

  function manualRollbackEvent(baselineVersionId?: string): Record<string, unknown> {
    return {
      id: 'evt-manual-rollback',
      workspaceId: 'ws',
      graphId: 'g1',
      nodeId: 's1',
      kind: 'rolled_back',
      actor: 'manual',
      versionId: 'skv-5',
      ...(baselineVersionId === undefined ? {} : { baselineVersionId }),
      detail: { reason: 'manual_rollback' },
      createdAt: '2026-01-05T00:00:00.000Z',
    };
  }

  function delayNextWorkbenchReload(graph: GraphIR): void {
    h.getWorkbench.mockImplementationOnce(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      return {
        graph,
        blackboard: h.emptyBoard(),
        positions: {},
        revision: h.revision.value,
        canUndo: false,
        canRedo: false,
      };
    });
  }

  async function openHistoryTab(container: HTMLElement): Promise<void> {
    const flowNode = container.querySelector('.react-flow__node[data-id="s1"]');
    expect(flowNode).not.toBeNull();
    await act(async () => {
      flowNode!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flushTasks();
    const tab = container.querySelector<HTMLButtonElement>('[role="tab"][data-tab="versions"]');
    expect(tab).not.toBeNull();
    await click(tab!);
    await flushTasks();
    expect(container.querySelector('[data-step-modify-history]')).not.toBeNull();
  }

  it('keeps the 修改历史 tab and shows a light restored toast after 恢复到此版本', async () => {
    const v2 = versionView('skv-2', 2, 'retired');
    const v5 = versionView('skv-5', 5, 'active');
    let rolledBack = false;
    h.graphs.set('g1', versionedStepGraph(true));
    h.getSkillEvolutionState.mockImplementation(async () => ({
      nodes: {
        s1: {
          activeVersion: rolledBack ? v2 : v5,
          versions: [v2, v5],
          ...(rolledBack ? { lastRollback: manualRollbackEvent('skv-2') } : {}),
        },
      },
    }));
    h.listSkillVersions.mockImplementation(async () => ({
      versions: [v2, v5],
      totalVersions: 2,
      events: rolledBack ? [manualRollbackEvent('skv-2')] : [],
    }));
    h.rollbackSkillVersion.mockImplementation(async () => {
      rolledBack = true;
      return v2;
    });

    const container = await mountApp();
    await flushTasks();
    await openHistoryTab(container);

    await click(
      container.querySelector<HTMLButtonElement>('[data-version-row-toggle="skv-2"]') ?? undefined,
    );
    await flushTasks();
    await click(
      container.querySelector<HTMLButtonElement>(
        '[data-version-row="skv-2"] [data-version-action="rollback"]',
      ) ?? undefined,
    );
    await flushTasks();

    const dialog = container.querySelector<HTMLElement>('[role="alertdialog"]');
    expect(dialog).not.toBeNull();
    const confirm = Array.from(dialog!.querySelectorAll('button')).find(
      (candidate) => candidate.textContent?.trim() === '恢复到此版本',
    );
    expect(confirm).toBeDefined();
    delayNextWorkbenchReload(h.graphs.get('g1')!);
    await click(confirm);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    await flushTasks();

    expect(h.rollbackSkillVersion).toHaveBeenCalledTimes(1);
    expect(
      container.querySelector('[role="tab"][data-tab="versions"]')?.getAttribute('aria-selected'),
    ).toBe('true');
    expect(container.querySelector('[data-step-modify-history]')).not.toBeNull();
    expect(container.querySelector('[data-evolution-toast-variant="rolled_back"]')).toBeNull();
    const toast = container.querySelector('[data-evolution-toast-variant="restored"]');
    expect(toast?.textContent).toContain('已恢复至第 2 版');
  });

  it('keeps the 修改历史 tab and shows 已恢复为初始默认技能 after 恢复为初始默认技能', async () => {
    const v2 = versionView('skv-2', 2, 'retired');
    const v5 = versionView('skv-5', 5, 'active');
    let restoredBase = false;
    h.graphs.set('g1', versionedStepGraph(true));
    h.getSkillEvolutionState.mockImplementation(async () => ({
      nodes: {
        s1: {
          ...(restoredBase ? {} : { activeVersion: v5 }),
          versions: [v2, v5],
          ...(restoredBase ? { lastRollback: manualRollbackEvent() } : {}),
        },
      },
    }));
    h.listSkillVersions.mockImplementation(async () => ({
      versions: [v2, v5],
      totalVersions: 2,
      events: restoredBase ? [manualRollbackEvent()] : [],
    }));
    h.retireSkillVersion.mockImplementation(async () => {
      restoredBase = true;
      return v5;
    });

    const container = await mountApp();
    await flushTasks();
    await openHistoryTab(container);

    await click(
      container.querySelector<HTMLButtonElement>('[data-version-action="restore-base"]') ??
        undefined,
    );
    await flushTasks();
    const dialog = container.querySelector<HTMLElement>('[role="alertdialog"]');
    expect(dialog).not.toBeNull();
    const confirm = Array.from(dialog!.querySelectorAll('button')).find(
      (candidate) => candidate.textContent?.trim() === '恢复',
    );
    expect(confirm).toBeDefined();
    delayNextWorkbenchReload(versionedStepGraph(false));
    await click(confirm);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    await flushTasks();

    expect(h.retireSkillVersion).toHaveBeenCalledTimes(1);
    expect(
      container.querySelector('[role="tab"][data-tab="versions"]')?.getAttribute('aria-selected'),
    ).toBe('true');
    expect(container.querySelector('[data-step-modify-history]')).not.toBeNull();
    expect(container.querySelector('[data-evolution-toast-variant="rolled_back"]')).toBeNull();
    const toast = container.querySelector('[data-evolution-toast-variant="restored"]');
    expect(toast?.textContent).toContain('已恢复为初始默认技能');
  });

  it('hides the canvas applied badge when the step restored the public default skill', async () => {
    h.graphs.set('g1', versionedStepGraph(false));
    h.getSkillEvolutionState.mockResolvedValue({
      nodes: {
        s1: {
          applied: {
            proposalId: 'prop-1',
            variantId: 's1-v',
            summary: '自动优化摘要',
            previousVariant: { skillMarkdown: '', scripts: {} },
            createdAt: '2026-01-05T00:00:00.000Z',
            origin: 'auto_evolution',
          },
        },
      },
    });

    const container = await mountApp();
    await flushTasks();

    expect(container.querySelector('.react-flow__node[data-id="s1"]')).not.toBeNull();
    expect(container.querySelector('[data-evolution-badge="applied"]')).toBeNull();
  });
});

describe('Issue #170 — a history snapshot never posts a decision', () => {
  const app = readFileSync('src/App.tsx', 'utf8');

  function guardOpensBeforeBody(name: string): boolean {
    const start = app.indexOf(`const ${name} = useCallback(`);
    if (start < 0) return false;
    const guard = app.indexOf('if (viewingSnapshotRef.current) return;', start);
    return guard > start && guard - start < 400;
  }

  it('passes readOnly={viewingSnapshot} to the review modal', () => {
    const modal = app.indexOf('<ReviewModal');
    expect(modal).toBeGreaterThan(-1);
    const readonly = app.indexOf('readOnly={viewingSnapshot}', modal);
    // The flag lands inside the ReviewModal element, before its closing `/>`.
    expect(readonly).toBeGreaterThan(modal);
    expect(readonly - modal).toBeLessThan(2000);
  });

  it('guards sendDecision and handleCardDecision before any approval request', () => {
    // The early return sits at the top of both handlers, so a stale control firing while a
    // read-only snapshot is shown can never reach `submitApproval` / the network.
    expect(guardOpensBeforeBody('sendDecision')).toBe(true);
    expect(guardOpensBeforeBody('handleCardDecision')).toBe(true);
    const submit = app.indexOf('submitApproval({');
    const sendStart = app.indexOf('const sendDecision = useCallback(');
    const guard = app.indexOf('if (viewingSnapshotRef.current) return;', sendStart);
    expect(submit).toBeGreaterThan(guard);
  });

  it('a stale card approve fired after entering a history snapshot makes zero approval requests', async () => {
    // A real live run whose single artifact node is awaiting approval, so the card shows 采纳放行.
    const artifactGraph = {
      graphId: 'g1',
      version: 1,
      blackboardSchemaVersion: 1,
      nodes: [
        {
          id: 'a1',
          nodeType: 'artifact',
          label: '产物',
          dataType: { media: 'text', cardinality: 'single' },
          requiresApproval: true,
        },
      ],
      edges: [],
    } as unknown as GraphIR;
    h.graphs.set('g1', artifactGraph);
    h.listRuns.mockResolvedValue({
      runs: [runSummary({ runId: 'r1', status: 'running', statusLabel: '运行中' })],
    });
    h.getRun.mockResolvedValue(
      makeRun({
        runId: 'r1',
        status: 'running',
        graphVersion: 1,
        nodes: [
          {
            nodeId: 'a1',
            state: 'waiting_approval',
            attempt: 1,
            awaitingApproval: { attempt: 1, branchCandidates: [] },
            artifact: {
              artifactId: 'a1',
              runId: 'r1',
              nodeId: 'a1',
              attempt: 1,
              inputHash: 'h',
              type: 'text',
              summary: 's',
              storageUri: 'sl://x',
              sizeBytes: 10,
              origin: 'run',
            },
          },
        ],
      }),
    );
    // The real `send`/step-edit-task code paths go through global fetch. Answer the task-list
    // poll with an empty array and everything else (approvals) with an empty object.
    const jsonOk = (body: string): Response =>
      new Response(body, { status: 200, headers: { 'content-type': 'application/json' } });
    const fetchSpy = vi.fn(async (input: unknown) => {
      const url = String(input);
      if (url.includes('/step-edit-tasks')) return jsonOk('[]');
      return jsonOk('{}');
    });
    const originalFetch = globalThis.fetch;
    globalThis.fetch = fetchSpy as unknown as typeof fetch;
    const approvalCalls = (): number =>
      fetchSpy.mock.calls.filter(([input]) => String(input).includes('/approvals')).length;
    try {
      const container = await mountApp();
      await flushTasks();
      const card = container.querySelector('.react-flow__node[data-id="a1"]');
      expect(card).not.toBeNull();
      const approve = buttonByText(card as HTMLElement, '采纳放行');
      expect(approve).toBeDefined();
      const staleOnClick = reactOnClick(approve as HTMLElement);
      expect(staleOnClick).toBeDefined();

      // While live, the control posts a real approval decision (the network is reachable).
      await act(async () => {
        staleOnClick?.({});
      });
      await flushTasks();
      expect(approvalCalls()).toBe(1);

      // Enter a read-only history snapshot (?run= a frozen run).
      h.getRunGraph.mockResolvedValue({ graph: artifactGraph, graphVersion: 1, graphId: 'g1', runId: 'r2' });
      h.getRun.mockResolvedValue(makeRun({ runId: 'r2', status: 'succeeded', graphVersion: 1, nodes: [] }));
      window.history.replaceState(null, '', '/?graph=g1&run=r2');
      await act(async () => {
        window.dispatchEvent(new window.PopStateEvent('popstate'));
      });
      await flushTasks();
      expect(container.querySelector('[data-snapshot-banner]')).not.toBeNull();

      // The same (now stale) control fires again: the guard keeps it entirely off the network.
      await act(async () => {
        staleOnClick?.({});
      });
      await flushTasks();
      expect(approvalCalls()).toBe(1);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
