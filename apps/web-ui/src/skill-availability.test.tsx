// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  BlackboardSnapshot,
  GraphIR,
  GraphMutation,
  MutateWorkbenchResponse,
  SkillSummary,
} from '@secondloop/core';

const h = vi.hoisted(() => {
  const graph: GraphIR = {
    graphId: 'g1',
    version: 1,
    blackboardSchemaVersion: 1,
    nodes: [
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
      },
    ],
    edges: [],
  };
  const emptyBoard = (): BlackboardSnapshot => ({
    version: 2,
    contentHash: '',
    entries: {},
    assetUris: {},
    params: [],
    secretRefs: {},
    assets: [],
  });
  const server: {
    current: { graph: GraphIR; blackboard: BlackboardSnapshot; positions: Record<string, { x: number; y: number }>; revision: number };
    promotedSkillIds: string[];
  } = {
    current: { graph, blackboard: emptyBoard(), positions: {}, revision: 1 },
    promotedSkillIds: [],
  };

  const getWorkbench = vi.fn(async () => ({
    graph: server.current.graph,
    blackboard: server.current.blackboard,
    positions: server.current.positions,
    revision: server.current.revision,
    canUndo: false,
    canRedo: false,
  }));

  const mutateWorkbench = vi.fn(async (request: { mutations: GraphMutation[]; dryRun?: boolean }) => {
    if (request.dryRun === true) {
      return {
        graph: server.current.graph,
        blackboard: server.current.blackboard,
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
    server.current.revision += 1;
    const result: MutateWorkbenchResponse = {
      revision: server.current.revision,
      graph: server.current.graph,
      blackboard: server.current.blackboard,
      diff: {
        addedNodes: [],
        removedNodeIds: [],
        modifiedNodes: [],
        addedEdges: [],
        removedEdgeIds: [],
        modifiedEdges: [],
        variants: [],
        promotedSkillIds: [...server.promotedSkillIds],
        blackboardChanged: true,
      },
      diagnostics: [],
      issues: [],
      canUndo: true,
      canRedo: false,
    };
    return result;
  });

  const listSkills = vi.fn(async (): Promise<SkillSummary[]> => []);
  const createWorkflow = vi.fn(async (request: { name: string }) => ({
    workflow: {
      graphId: 'g2',
      name: request.name,
      createdAt: '',
      updatedAt: '',
      nodeCount: 0,
    },
  }));
  const startRun = vi.fn(async () => ({ runId: 'r1', status: 'queued' as const }));

  return {
    graph,
    emptyBoard,
    server,
    getWorkbench,
    mutateWorkbench,
    listSkills,
    createWorkflow,
    startRun,
    stateUpdatesAfterUnmount: 0,
    trackStateUpdates: false,
  };
});

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  const useState = ((initial: unknown) => {
    const [value, setValue] = actual.useState(initial);
    return [
      value,
      (next: unknown) => {
        if (h.trackStateUpdates) h.stateUpdatesAfterUnmount += 1;
        return (setValue as (value: unknown) => void)(next);
      },
    ];
  }) as typeof actual.useState;
  return { ...actual, useState };
});

vi.mock('./api.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./api.js')>();
  return {
    ...actual,
    getWorkbench: h.getWorkbench,
    mutateWorkbench: h.mutateWorkbench,
    listSkills: h.listSkills,
    createWorkflow: h.createWorkflow,
    startRun: h.startRun,
    listWorkflows: vi.fn(async () => ({
      workflows: [{ graphId: 'g1', name: 'W', createdAt: '', updatedAt: '', nodeCount: 1 }],
      activeGraphId: 'g1',
    })),
    listWorkflowTemplates: vi.fn(async () => ({ templates: [] })),
    listRuns: vi.fn(async () => ({ runs: [] })),
    listPendingApprovals: vi.fn(async () => ({ approvals: [] })),
    listBrowserProfiles: vi.fn(async () => ({ profiles: [] })),
    listDeliverables: vi.fn(async () => ({ deliverables: [] })),
    listActiveBuildJobs: vi.fn(async () => []),
    getSkillEvolutionState: vi.fn(async () => ({ nodes: {} })),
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

import { ApiRequestError } from '@secondloop/ui-canvas';
import { App, deriveSkillAvailability } from './App.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const roots: Array<ReturnType<typeof createRoot>> = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await act(async () => root.unmount());
  document.body.innerHTML = '';
  vi.useRealTimers();
  window.history.replaceState(null, '', '/');
});

beforeEach(() => {
  window.history.replaceState(null, '', '/');
  h.server.current = {
    graph: h.graph,
    blackboard: h.emptyBoard(),
    positions: {},
    revision: 1,
  };
  h.server.promotedSkillIds = [];
  h.getWorkbench.mockClear();
  h.mutateWorkbench.mockClear();
  h.createWorkflow.mockClear();
  h.startRun.mockClear();
  h.listSkills.mockReset();
  h.listSkills.mockResolvedValue([]);
  h.stateUpdatesAfterUnmount = 0;
  h.trackStateUpdates = false;
});

function skill(name: string): SkillSummary {
  return {
    uri: `skill://${name}`,
    name,
    description: '',
    role: 'business',
    allowedTools: [],
    executionTier: 'fast',
    inputs: [],
    outputs: [],
    configSchema: [],
  };
}

async function mountApp(): Promise<HTMLDivElement> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => {
    root.render(<App />);
  });
  await act(async () => { await Promise.resolve(); });
  await act(async () => { await Promise.resolve(); });
  return container;
}

async function addSharedParam(container: HTMLElement): Promise<void> {
  const trigger = Array.from(container.querySelectorAll('button')).find((candidate) =>
    (candidate.textContent ?? '').includes('共享设定'),
  );
  await act(async () => {
    trigger?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
  const keyInput = container.querySelector('input[aria-label="新参数名"]') as HTMLInputElement;
  const valueInput = container.querySelector('input[aria-label="新参数值"]') as HTMLInputElement;
  const descriptor = Object.getOwnPropertyDescriptor(
    Object.getPrototypeOf(keyInput) as object,
    'value',
  );
  await act(async () => {
    descriptor?.set?.call(keyInput, '报告语言');
    keyInput.dispatchEvent(new Event('input', { bubbles: true }));
    descriptor?.set?.call(valueInput, '简体中文');
    valueInput.dispatchEvent(new Event('input', { bubbles: true }));
  });
  const form = keyInput.closest('form');
  if (form === null) throw new Error('new-param form missing');
  await act(async () => {
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  });
  await act(async () => {
    vi.advanceTimersByTime(700);
  });
  await act(async () => { await Promise.resolve(); });
  await act(async () => { await Promise.resolve(); });
  await act(async () => { await Promise.resolve(); });
}

function buttonByText(container: HTMLElement, text: string): HTMLButtonElement | undefined {
  return Array.from(container.querySelectorAll('button')).find(
    (candidate) => (candidate.textContent ?? '').trim() === text,
  ) as HTMLButtonElement | undefined;
}

async function clickButton(container: HTMLElement, text: string): Promise<void> {
  const button = buttonByText(container, text);
  if (button === undefined) throw new Error(`button not found: ${text}`);
  await act(async () => {
    button.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
}

async function flushTasks(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

describe('deriveSkillAvailability', () => {
  it('treats a successful loaded list as authoritative', () => {
    const availability = deriveSkillAvailability([skill('xhs')], true, null);
    expect(availability.loaded).toBe(true);
    expect(availability.knownSkillIds.has('xhs')).toBe(true);
    expect(availability.knownSkillIds.has('deleted-skill')).toBe(false);
  });

  it('never reports loaded while the list is still loading or the fetch failed', () => {
    expect(deriveSkillAvailability([], false, null).loaded).toBe(false);
    // A stale snapshot stays in knownSkillIds, but the failed read must not flag steps.
    const failed = deriveSkillAvailability([skill('xhs')], true, 'network down');
    expect(failed.loaded).toBe(false);
    expect(failed.knownSkillIds.has('xhs')).toBe(true);
  });

  it('flips loaded back to true once a retry succeeds', () => {
    expect(deriveSkillAvailability([], true, 'network down').loaded).toBe(false);
    expect(deriveSkillAvailability([skill('xhs')], true, null).loaded).toBe(true);
  });

  it('keeps optimistically promoted skills known before the refresh lands', () => {
    const availability = deriveSkillAvailability([], true, null, ['new-skill']);
    expect(availability.loaded).toBe(true);
    expect(availability.knownSkillIds.has('new-skill')).toBe(true);
  });
});

describe('App skill availability refresh (Issue #51 P1-1)', () => {
  it('refreshes the skill list once after a promoted batch and clears the false alarm', async () => {
    vi.useFakeTimers();
    h.server.promotedSkillIds = ['new-skill'];
    h.listSkills
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([skill('new-skill')]);
    const container = await mountApp();

    expect(container.querySelector('[data-skill-unavailable="true"]')).not.toBeNull();

    await addSharedParam(container);
    expect(h.mutateWorkbench).toHaveBeenCalledTimes(1);
    expect(h.listSkills).toHaveBeenCalledTimes(2);
    expect(container.querySelector('[data-skill-unavailable="true"]')).toBeNull();
  });

  it('does not refetch skills for an ordinary mutation', async () => {
    vi.useFakeTimers();
    h.server.promotedSkillIds = [];
    h.listSkills.mockResolvedValue([skill('new-skill')]);
    const container = await mountApp();
    expect(container.querySelector('[data-skill-unavailable="true"]')).toBeNull();

    await addSharedParam(container);
    expect(h.mutateWorkbench).toHaveBeenCalledTimes(1);
    expect(h.listSkills).toHaveBeenCalledTimes(1);
  });

  it('keeps a failed initial read from flagging steps, then recovers on a promoted refresh', async () => {
    vi.useFakeTimers();
    h.server.promotedSkillIds = ['new-skill'];
    h.listSkills
      .mockRejectedValueOnce(new Error('skills down'))
      .mockResolvedValueOnce([skill('new-skill')]);
    const container = await mountApp();

    expect(container.querySelector('[data-skill-unavailable="true"]')).toBeNull();

    await addSharedParam(container);
    expect(h.listSkills).toHaveBeenCalledTimes(2);
    expect(container.querySelector('[data-skill-unavailable="true"]')).toBeNull();
  });

  it('optimistically clears 技能不可用 for a promoted skill before the refresh resolves', async () => {
    vi.useFakeTimers();
    h.server.promotedSkillIds = ['new-skill'];
    let resolveRefresh!: (skills: SkillSummary[]) => void;
    h.listSkills
      .mockResolvedValueOnce([])
      .mockImplementationOnce(
        () =>
          new Promise<SkillSummary[]>((resolve) => {
            resolveRefresh = resolve;
          }),
      );
    const container = await mountApp();
    expect(container.querySelector('[data-skill-unavailable="true"]')).not.toBeNull();

    await addSharedParam(container);
    expect(h.mutateWorkbench).toHaveBeenCalledTimes(1);
    expect(h.listSkills).toHaveBeenCalledTimes(2);
    // The refresh is still pending, yet the just-published skill must not flash unavailable.
    expect(container.querySelector('[data-skill-unavailable="true"]')).toBeNull();

    await act(async () => {
      resolveRefresh([skill('new-skill')]);
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(container.querySelector('[data-skill-unavailable="true"]')).toBeNull();
  });

  it('keeps a newly promoted skill healthy when its refresh fails', async () => {
    vi.useFakeTimers();
    h.server.promotedSkillIds = ['new-skill'];
    h.listSkills
      .mockResolvedValueOnce([])
      .mockRejectedValueOnce(new Error('skills down'));
    const container = await mountApp();
    expect(container.querySelector('[data-skill-unavailable="true"]')).not.toBeNull();

    await addSharedParam(container);
    expect(h.listSkills).toHaveBeenCalledTimes(2);
    expect(container.querySelector('[data-skill-unavailable="true"]')).toBeNull();
  });

  it('refreshes skills after a 409 conflict reload so stale availability clears', async () => {
    vi.useFakeTimers();
    h.listSkills
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([skill('new-skill')]);
    h.mutateWorkbench.mockRejectedValueOnce(
      new ApiRequestError(409, { error: 'revision_conflict' }),
    );
    const container = await mountApp();
    expect(container.querySelector('[data-skill-unavailable="true"]')).not.toBeNull();
    h.getWorkbench.mockClear();

    await addSharedParam(container);
    expect(h.getWorkbench).toHaveBeenCalledTimes(1);
    expect(h.listSkills).toHaveBeenCalledTimes(2);
    expect(container.querySelector('[data-skill-unavailable="true"]')).toBeNull();
  });

  it('enters the new draft state without creating a workflow', async () => {
    const container = await mountApp();
    expect(container.querySelector('[data-skill-unavailable="true"]')).not.toBeNull();

    const workflowMenuButton = container.querySelector('header button');
    if (workflowMenuButton === null) throw new Error('workflow menu button missing');
    await act(async () => {
      workflowMenuButton.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await clickButton(container, '新建工作流');
    await flushTasks();

    expect(h.createWorkflow).not.toHaveBeenCalled();
    expect(h.listSkills).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain('描述你想自动完成的任务');
  });

  it('refreshes skills after the first blank-canvas node creates a workflow', async () => {
    h.listSkills
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([skill('new-skill')]);
    const container = await mountApp();
    expect(container.querySelector('[data-skill-unavailable="true"]')).not.toBeNull();

    const workflowMenuButton = container.querySelector('header button');
    if (workflowMenuButton === null) throw new Error('workflow menu button missing');
    await act(async () => {
      workflowMenuButton.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await clickButton(container, '新建工作流');
    await flushTasks();
    const startBlank = Array.from(container.querySelectorAll('button')).find((candidate) =>
      (candidate.textContent ?? '').includes('或从空白画布开始'),
    );
    if (startBlank === undefined) throw new Error('start blank button missing');
    await act(async () => {
      startBlank.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flushTasks();
    await flushTasks();

    expect(h.createWorkflow).toHaveBeenCalledTimes(1);
    expect(h.listSkills).toHaveBeenCalledTimes(2);
    expect(container.querySelector('[data-skill-unavailable="true"]')).toBeNull();
  });

  it('lets handleStartRun refresh supersede a stale initial skill read', async () => {
    let resolveInitial!: (skills: SkillSummary[]) => void;
    h.listSkills
      .mockImplementationOnce(
        () =>
          new Promise<SkillSummary[]>((resolve) => {
            resolveInitial = resolve;
          }),
      )
      .mockResolvedValueOnce([skill('new-skill')]);
    const container = await mountApp();

    await clickButton(container, '运行');
    await flushTasks();
    expect(h.listSkills).toHaveBeenCalledTimes(2);
    expect(container.querySelector('[data-skill-unavailable="true"]')).toBeNull();

    await act(async () => {
      resolveInitial([]);
    });
    await flushTasks();
    expect(container.querySelector('[data-skill-unavailable="true"]')).toBeNull();
  });

  it('refreshes skills from the preflight retry action', async () => {
    vi.useFakeTimers();
    h.listSkills
      .mockResolvedValueOnce([])
      .mockRejectedValueOnce(new Error('skills down'))
      .mockResolvedValueOnce([skill('new-skill')]);
    const container = await mountApp();
    expect(container.querySelector('[data-skill-unavailable="true"]')).not.toBeNull();

    await clickButton(container, '运行');
    await act(async () => {
      await Promise.resolve();
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(container.textContent).toContain('运行前检查');
    expect(h.listSkills).toHaveBeenCalledTimes(2);

    await clickButton(container, '重新检查');
    await act(async () => {
      await Promise.resolve();
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(h.listSkills).toHaveBeenCalledTimes(3);
    expect(container.textContent).not.toContain('技能列表暂时无法读取');
    expect(container.querySelector('[data-skill-unavailable="true"]')).toBeNull();
  });

  it('does not set state when an in-flight refresh resolves after unmount', async () => {
    let resolveRefresh!: (skills: SkillSummary[]) => void;
    h.listSkills.mockImplementationOnce(
      () =>
        new Promise<SkillSummary[]>((resolve) => {
          resolveRefresh = resolve;
        }),
    );
    await mountApp();
    await flushTasks();

    for (const root of roots.splice(0)) await act(async () => root.unmount());
    document.body.innerHTML = '';
    h.trackStateUpdates = true;
    await act(async () => {
      resolveRefresh([skill('new-skill')]);
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(h.stateUpdatesAfterUnmount).toBe(0);
  });
});
