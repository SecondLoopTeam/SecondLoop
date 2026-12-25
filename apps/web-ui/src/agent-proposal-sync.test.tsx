// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { UIMessage } from 'ai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  BlackboardSnapshot,
  GraphIR,
  GraphMutation,
  MutateWorkbenchResponse,
} from '@secondloop/core';
import { ApiRequestError } from '@secondloop/ui-canvas';

const h = vi.hoisted(() => {
  const makeGraph = (graphId: string): GraphIR => ({
    graphId,
    version: 1,
    blackboardSchemaVersion: 1,
    nodes: [
      {
        id: 'n1',
        nodeType: 'artifact',
        label: '原稿',
        dataType: { media: 'markdown', cardinality: 'single' },
      },
    ],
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
  const server = {
    graphs: new Map<string, GraphIR>(),
    revisions: new Map<string, number>(),
  };
  const resetServer = (): void => {
    server.graphs.clear();
    server.revisions.clear();
    server.graphs.set('g1', makeGraph('g1'));
    server.revisions.set('g1', 1);
    server.graphs.set('g2', makeGraph('g2'));
    server.revisions.set('g2', 1);
  };
  resetServer();

  const chat = {
    messages: [] as UIMessage[],
    status: 'ready' as string,
    version: 0,
    listeners: new Set<() => void>(),
    sendMessage: vi.fn(async () => undefined),
    stop: vi.fn(async () => undefined),
    setMessages: vi.fn(),
    regenerate: vi.fn(async () => undefined),
    clearError: vi.fn(async () => undefined),
  };
  const setChatMessages = (messages: UIMessage[]): void => {
    chat.messages = messages;
    chat.version += 1;
    for (const listener of [...chat.listeners]) listener();
  };

  const getWorkbench = vi.fn(async (graphId?: string) => {
    const id = graphId ?? 'g1';
    return {
      graph: server.graphs.get(id) ?? makeGraph(id),
      blackboard: emptyBoard(),
      positions: {},
      revision: server.revisions.get(id) ?? 1,
      canUndo: false,
      canRedo: false,
    };
  });

  const mutateWorkbench = vi.fn(
    async (request: {
      graphId?: string;
      baseRevision?: number;
      mutations: GraphMutation[];
      dryRun?: boolean;
    }): Promise<MutateWorkbenchResponse> => {
      const id = request.graphId ?? 'g1';
      const base = server.graphs.get(id) ?? makeGraph(id);
      const before = base.nodes[0]!;
      const after = { ...before, label: '改稿' };
      const diff = {
        ...emptyDiff(),
        modifiedNodes: [{ nodeId: 'n1', before, after }],
      };
      if (request.dryRun === true) {
        return {
          graph: base,
          blackboard: emptyBoard(),
          diff,
          diagnostics: [],
          issues: [],
          canUndo: false,
          canRedo: false,
        };
      }
      const graph = { ...base, nodes: [after, ...base.nodes.slice(1)] };
      server.graphs.set(id, graph);
      const revision = (server.revisions.get(id) ?? 1) + 1;
      server.revisions.set(id, revision);
      return {
        revision,
        graph,
        blackboard: emptyBoard(),
        diff,
        diagnostics: [],
        issues: [],
        canUndo: true,
        canRedo: false,
      };
    },
  );

  return {
    makeGraph,
    emptyBoard,
    emptyDiff,
    server,
    resetServer,
    chat,
    setChatMessages,
    getWorkbench,
    mutateWorkbench,
  };
});

vi.mock('./api.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./api.js')>();
  return {
    ...actual,
    getWorkbench: h.getWorkbench,
    mutateWorkbench: h.mutateWorkbench,
    listWorkflows: vi.fn(async () => ({
      workflows: [
        { graphId: 'g1', name: 'W1', createdAt: '', updatedAt: '', nodeCount: 1 },
        { graphId: 'g2', name: 'W2', createdAt: '', updatedAt: '', nodeCount: 1 },
      ],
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
    getProxyOverview: vi.fn(async () => ({ providers: [], profiles: [], defaultProfileKey: null })),
    saveWorkbench: vi.fn(async () => ({ revision: 2, blackboard: h.emptyBoard(), canRedo: false })),
    undoWorkbench: vi.fn(async () => ({
      revision: 2,
      graph: h.server.graphs.get('g1')!,
      blackboard: h.emptyBoard(),
      canUndo: false,
      canRedo: true,
      diff: h.emptyDiff(),
    })),
    redoWorkbench: vi.fn(async () => ({
      revision: 3,
      graph: h.server.graphs.get('g1')!,
      blackboard: h.emptyBoard(),
      canUndo: true,
      canRedo: false,
      diff: h.emptyDiff(),
    })),
    getSettings: vi.fn(async () => ({
      agent: {},
      fastText: {},
      image: {},
      ready: { agent: true, fastText: true, image: true },
    })),
  };
});

vi.mock('./shell/interaction-cards/api.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./shell/interaction-cards/api.js')>();
  return {
    ...actual,
    listInteractionCards: vi.fn(async () => []),
  };
});

vi.mock('./shell/mcp-api.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./shell/mcp-api.js')>();
  return {
    ...actual,
    listMcpServers: vi.fn(async () => ({ servers: [] })),
  };
});

vi.mock('./shell/model-center/api.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./shell/model-center/api.js')>();
  return {
    ...actual,
    listModels: vi.fn(async () => ({ models: [] })),
    listProviders: vi.fn(async () => ({ providers: [], writable: false })),
    getModelDefaults: vi.fn(async () => ({ defaults: {} })),
  };
});

vi.mock('@ai-sdk/react', async () => {
  const React = await import('react');
  const subscribe = (listener: () => void): (() => void) => {
    h.chat.listeners.add(listener);
    return () => {
      h.chat.listeners.delete(listener);
    };
  };
  const getSnapshot = (): number => h.chat.version;
  return {
    useChat: () => {
      React.useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
      return {
        messages: h.chat.messages,
        status: h.chat.status,
        error: undefined,
        sendMessage: h.chat.sendMessage,
        stop: h.chat.stop,
        setMessages: h.chat.setMessages,
        regenerate: h.chat.regenerate,
        clearError: h.chat.clearError,
      };
    },
  };
});

import { App } from './App.js';
import { loadProposalStatus } from './shell/proposal-status.js';
import { saveSession } from './shell/workflow-agent-shared.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const roots: Array<ReturnType<typeof createRoot>> = [];

afterEach(async () => {
  for (const root of roots.splice(0)) await act(async () => root.unmount());
  document.body.innerHTML = '';
  window.sessionStorage.clear();
  window.history.replaceState(null, '', '/');
  vi.unstubAllGlobals();
});

beforeEach(() => {
  h.resetServer();
  h.chat.messages = [];
  h.chat.status = 'ready';
  h.chat.version = 0;
  h.chat.listeners.clear();
  h.getWorkbench.mockClear();
  h.mutateWorkbench.mockClear();
  window.sessionStorage.clear();
  window.history.replaceState(null, '', '/');
  vi.stubGlobal('fetch', vi.fn(async () => {
    throw new Error('network disabled in test');
  }));
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: () => undefined,
      removeListener: () => undefined,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      dispatchEvent: () => false,
    })),
  });
});

function proposalOutputPart(toolCallId: string, summary: string): Record<string, unknown> {
  return {
    type: 'tool-propose_workflow_changes',
    toolCallId,
    state: 'output-available',
    output: {
      ok: true,
      summary,
      mutations: [{ kind: 'updateArtifactType', nodeId: 'n1', dataType: { media: 'text', cardinality: 'single' } }],
      addedNodes: [],
      removedNodes: [],
      updatedNodes: ['n1'],
      addedEdges: [],
      removedEdges: [],
      conflicts: [],
      diagnostics: [],
      issues: [],
      baseRevision: 1,
    },
  };
}

function proposalMessage(id: string, toolCallId: string, summary: string): UIMessage {
  return {
    id,
    role: 'assistant',
    parts: [
      { type: 'text', text: `修改说明：${summary}` },
      proposalOutputPart(toolCallId, summary),
    ],
  } as unknown as UIMessage;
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

async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  for (let i = 0; i < 4; i += 1) {
    await act(async () => {
      await Promise.resolve();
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
  await flush();
  return container;
}

function buttonByText(container: HTMLElement, text: string): HTMLButtonElement | undefined {
  return Array.from(container.querySelectorAll('button')).find(
    (candidate) => (candidate.textContent ?? '').trim() === text,
  ) as HTMLButtonElement | undefined;
}

function buttonsByText(container: HTMLElement, text: string): HTMLButtonElement[] {
  return Array.from(container.querySelectorAll('button')).filter(
    (candidate) => (candidate.textContent ?? '').trim() === text,
  ) as HTMLButtonElement[];
}

async function click(el: HTMLElement | undefined): Promise<void> {
  if (el === undefined) throw new Error('element not found');
  await act(async () => {
    el.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
}

async function waitFor(check: () => boolean): Promise<void> {
  for (let i = 0; i < 50; i += 1) {
    if (check()) return;
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
  }
  throw new Error('timed out waiting for UI');
}

async function openAgentPanel(container: HTMLElement): Promise<void> {
  const trigger = Array.from(container.querySelectorAll('button')).find((candidate) =>
    (candidate.textContent ?? '').includes('修改工作流'),
  );
  await click(trigger);
  await waitFor(() => container.querySelector('textarea') !== null);
}

async function switchWorkflow(container: HTMLElement, name: string): Promise<void> {
  const header = container.querySelector('header button');
  await click(header as HTMLButtonElement | undefined);
  const item = Array.from(container.querySelectorAll('button')).find(
    (candidate) =>
      (candidate.textContent ?? '').trim() === name && candidate.closest('header') === null,
  );
  await click(item);
  await waitFor(() => (container.textContent ?? '').includes(name));
  await flush();
}

describe('agent proposal sync between sidebar and canvas', () => {
  it('sidebar direct apply clears the canvas preview and removes both sidebar actions', async () => {
    const container = await mountApp();
    await openAgentPanel(container);
    h.setChatMessages([proposalMessage('a1', 'tc1', '把封面改成暖色调')]);
    await flush();

    expect(buttonByText(container, '预览差异')).toBeDefined();
    expect(buttonByText(container, '直接应用到画布')).toBeDefined();
    expect(container.querySelector('[data-diff-preview="true"]')).not.toBeNull();

    await click(buttonByText(container, '直接应用到画布'));
    await flush();

    expect(container.querySelector('[data-diff-preview="true"]')).toBeNull();
    expect(container.querySelector('[data-preview-pending-banner="true"]')).toBeNull();
    expect(buttonByText(container, '预览差异')).toBeUndefined();
    expect(buttonByText(container, '直接应用到画布')).toBeUndefined();
    expect(container.textContent).toContain('把封面改成暖色调');
    expect(container.textContent).toContain('已应用');
  });

  it('canvas apply removes the sidebar preview/apply buttons but keeps the explanation', async () => {
    const container = await mountApp();
    await openAgentPanel(container);
    h.setChatMessages([proposalMessage('a1', 'tc1', '把封面改成暖色调')]);
    await flush();

    expect(container.querySelector('[data-diff-preview="true"]')).not.toBeNull();
    expect(buttonByText(container, '预览差异')).toBeDefined();
    expect(buttonByText(container, '直接应用到画布')).toBeDefined();

    await click(buttonByText(container, '应用到画布'));
    await flush();

    expect(container.querySelector('[data-diff-preview="true"]')).toBeNull();
    expect(container.querySelector('[data-preview-pending-banner="true"]')).toBeNull();
    expect(buttonByText(container, '预览差异')).toBeUndefined();
    expect(buttonByText(container, '直接应用到画布')).toBeUndefined();
    expect(container.textContent).toContain('修改说明：把封面改成暖色调');
    expect(container.textContent).toContain('把封面改成暖色调');
    expect(container.textContent).toContain('已应用');
  });

  it('preview-diff entry then applying inside the diff clears both surfaces', async () => {
    const message = proposalMessage('a1', 'tc1', '把封面改成暖色调');
    h.chat.messages = [message];
    saveSession('g1', [message]);
    const container = await mountApp();
    await openAgentPanel(container);
    await flush();

    // Historical proposal: no auto-preview storm, but its actions are still available.
    expect(container.querySelector('[data-diff-preview="true"]')).toBeNull();
    expect(buttonByText(container, '预览差异')).toBeDefined();
    expect(buttonByText(container, '直接应用到画布')).toBeDefined();

    await click(buttonByText(container, '预览差异'));
    await waitFor(() => container.querySelector('[data-diff-preview="true"]') !== null);

    await click(buttonByText(container, '应用到画布'));
    await flush();

    expect(container.querySelector('[data-diff-preview="true"]')).toBeNull();
    expect(container.querySelector('[data-preview-pending-banner="true"]')).toBeNull();
    expect(buttonByText(container, '预览差异')).toBeUndefined();
    expect(buttonByText(container, '直接应用到画布')).toBeUndefined();
    expect(container.textContent).toContain('修改说明：把封面改成暖色调');
  });

  it('discarding the canvas preview also removes the sidebar pending actions', async () => {
    const container = await mountApp();
    await openAgentPanel(container);
    h.setChatMessages([proposalMessage('a1', 'tc1', '把封面改成暖色调')]);
    await flush();

    expect(container.querySelector('[data-diff-preview="true"]')).not.toBeNull();
    await click(buttonByText(container, '放弃'));
    await flush();

    expect(container.querySelector('[data-diff-preview="true"]')).toBeNull();
    expect(container.querySelector('[data-preview-pending-banner="true"]')).toBeNull();
    expect(buttonByText(container, '预览差异')).toBeUndefined();
    expect(buttonByText(container, '直接应用到画布')).toBeUndefined();
    expect(container.textContent).toContain('修改说明：把封面改成暖色调');
    expect(container.textContent).not.toContain('已应用');
    expect(container.querySelector('[data-proposal-status="dismissed"]')?.textContent).toBe(
      '已放弃',
    );
    expect(container.querySelector('[data-proposal-status="applied"]')).toBeNull();
  });

  it('a newer proposal supersedes the older one in both surfaces', async () => {
    const container = await mountApp();
    await openAgentPanel(container);
    const oldMessage = proposalMessage('a1', 'tc1', '旧方案');
    const newMessage = proposalMessage('a2', 'tc2', '新方案');
    h.setChatMessages([oldMessage]);
    await flush();

    expect(buttonByText(container, '预览差异')).toBeDefined();
    expect(container.querySelector('[data-diff-summary="true"]')?.textContent).toContain('旧方案');

    h.setChatMessages([oldMessage, newMessage]);
    await flush();

    expect(container.textContent).toContain('修改说明：旧方案');
    expect(container.textContent).toContain('修改说明：新方案');
    expect(buttonsByText(container, '预览差异')).toHaveLength(1);
    expect(buttonsByText(container, '直接应用到画布')).toHaveLength(1);
    expect(container.querySelector('[data-diff-summary="true"]')?.textContent).toContain('新方案');
  });

  it('an applied proposal stays settled after switching workflows and after a refresh', async () => {
    const message = proposalMessage('a1', 'tc1', '把封面改成暖色调');
    const container = await mountApp();
    await openAgentPanel(container);
    h.setChatMessages([message]);
    await flush();
    await click(buttonByText(container, '直接应用到画布'));
    await flush();
    expect(buttonByText(container, '预览差异')).toBeUndefined();

    await switchWorkflow(container, 'W2');
    h.setChatMessages([]);
    await flush();
    h.setChatMessages([message]);
    await switchWorkflow(container, 'W1');
    await openAgentPanel(container);

    expect(buttonByText(container, '预览差异')).toBeUndefined();
    expect(buttonByText(container, '直接应用到画布')).toBeUndefined();
    expect(container.querySelector('[data-diff-preview="true"]')).toBeNull();
    expect(container.textContent).toContain('修改说明：把封面改成暖色调');

    // Refresh: same sessionStorage, fresh shell.
    for (const root of roots.splice(0)) await act(async () => root.unmount());
    document.body.innerHTML = '';
    const refreshed = await mountApp();
    await openAgentPanel(refreshed);
    await flush();

    expect(buttonByText(refreshed, '预览差异')).toBeUndefined();
    expect(buttonByText(refreshed, '直接应用到画布')).toBeUndefined();
    expect(refreshed.querySelector('[data-diff-preview="true"]')).toBeNull();
    expect(refreshed.textContent).toContain('已应用');
  });

  it('keeps the same toolCallId actionable in another workflow', async () => {
    const message = proposalMessage('a1', 'tc1', '跨工作流方案');
    const container = await mountApp();
    await openAgentPanel(container);
    h.setChatMessages([message]);
    await flush();
    await click(buttonByText(container, '直接应用到画布'));
    await flush();
    expect(buttonByText(container, '预览差异')).toBeUndefined();

    await switchWorkflow(container, 'W2');
    if (container.querySelector('textarea') === null) await openAgentPanel(container);
    await flush();

    expect(buttonByText(container, '预览差异')).toBeDefined();
    expect(buttonByText(container, '直接应用到画布')).toBeDefined();
    expect(buttonByText(container, '直接应用到画布')?.disabled).toBe(false);
    expect(container.querySelector('[data-diff-summary="true"]')?.textContent).toContain('跨工作流方案');
  });

  it('keeps the proposal retryable after a failed direct apply', async () => {
    const container = await mountApp();
    await openAgentPanel(container);
    h.setChatMessages([proposalMessage('a1', 'tc1', '失败重试方案')]);
    await flush();

    h.mutateWorkbench.mockImplementationOnce(async () => {
      throw new Error('network down');
    });
    await click(buttonByText(container, '直接应用到画布'));
    await flush();

    expect(buttonByText(container, '预览差异')).toBeDefined();
    expect(buttonByText(container, '直接应用到画布')).toBeDefined();
    expect(buttonByText(container, '直接应用到画布')?.disabled).toBe(false);

    await click(buttonByText(container, '直接应用到画布'));
    await flush();
    expect(buttonByText(container, '预览差异')).toBeUndefined();
    expect(container.textContent).toContain('已应用');
  });

  it('keeps the proposal retryable after a 409 conflict and can re-preview it', async () => {
    const container = await mountApp();
    await openAgentPanel(container);
    h.setChatMessages([proposalMessage('a1', 'tc1', '冲突重试方案')]);
    await flush();

    h.mutateWorkbench.mockImplementationOnce(async () => {
      throw new ApiRequestError(409, { error: 'revision_conflict' });
    });
    await click(buttonByText(container, '直接应用到画布'));
    await flush();

    expect(buttonByText(container, '预览差异')).toBeDefined();
    expect(buttonByText(container, '直接应用到画布')).toBeDefined();
    expect(buttonByText(container, '直接应用到画布')?.disabled).toBe(false);
    expect(container.querySelector('[data-diff-preview="true"]')).toBeNull();

    await click(buttonByText(container, '预览差异'));
    await waitFor(() => container.querySelector('[data-diff-preview="true"]') !== null);
    expect(buttonByText(container, '应用到画布')).toBeDefined();
  });

  it('does not mark a still-streaming parallel proposal as superseded before its output arrives', async () => {
    const container = await mountApp();
    await openAgentPanel(container);
    const withStreaming = {
      id: 'a1',
      role: 'assistant',
      parts: [
        { type: 'text', text: '修改说明：旧方案' },
        proposalOutputPart('tc1', '旧方案'),
        { type: 'tool-propose_workflow_changes', toolCallId: 'tc2', state: 'input-available' },
      ],
    } as unknown as UIMessage;
    h.setChatMessages([withStreaming]);
    await flush();

    expect(buttonsByText(container, '直接应用到画布')).toHaveLength(1);

    const withBothOutputs = {
      id: 'a1',
      role: 'assistant',
      parts: [
        { type: 'text', text: '修改说明：旧方案' },
        proposalOutputPart('tc1', '旧方案'),
        proposalOutputPart('tc2', '新方案'),
      ],
    } as unknown as UIMessage;
    h.setChatMessages([withBothOutputs]);
    await flush();

    expect(container.querySelector('[data-diff-summary="true"]')?.textContent).toContain('新方案');
    expect(buttonsByText(container, '直接应用到画布')).toHaveLength(1);
    expect(buttonsByText(container, '直接应用到画布')[0]?.disabled).toBe(false);
    expect(buttonsByText(container, '预览差异')).toHaveLength(1);
  });

  it('a new proposal arriving during an in-flight apply waits for it and keeps the new preview', async () => {
    const container = await mountApp();
    await openAgentPanel(container);
    const oldMessage = proposalMessage('a1', 'tc1', '旧方案');
    const newMessage = proposalMessage('a2', 'tc2', '新方案');
    h.setChatMessages([oldMessage]);
    await flush();

    const gate = deferred<void>();
    const original = h.mutateWorkbench.getMockImplementation();
    h.mutateWorkbench.mockImplementationOnce(async (request) => {
      await gate.promise;
      if (original === undefined) throw new Error('missing mutateWorkbench implementation');
      return original(request);
    });

    await click(buttonByText(container, '应用到画布'));
    await waitFor(() => buttonByText(container, '应用中…') !== undefined);

    // Discarding is disabled/blocked while the apply is in flight.
    const discard = buttonByText(container, '放弃');
    expect(discard?.disabled).toBe(true);
    await click(discard);
    await flush();
    expect(container.querySelector('[data-diff-preview="true"]')).not.toBeNull();
    expect(buttonByText(container, '应用中…')).toBeDefined();

    h.setChatMessages([oldMessage, newMessage]);
    await flush();
    expect(container.querySelector('[data-diff-preview="true"]')).not.toBeNull();
    expect(buttonByText(container, '应用中…')).toBeDefined();

    await act(async () => {
      gate.resolve();
    });
    await flush();

    expect(container.querySelector('[data-diff-summary="true"]')?.textContent).toContain('新方案');
    expect(buttonsByText(container, '预览差异')).toHaveLength(1);
    expect(buttonsByText(container, '直接应用到画布')).toHaveLength(1);
    expect(buttonByText(container, '直接应用到画布')?.disabled).toBe(false);
    expect(container.textContent).toContain('已应用');
  });

  it('dismissed and superseded proposals stay settled after a refresh', async () => {
    const dismissed = proposalMessage('a1', 'tc1', '放弃方案');
    const superseded = proposalMessage('a2', 'tc2', '被覆盖方案');
    const latest = proposalMessage('a3', 'tc3', '最新方案');
    const container = await mountApp();
    await openAgentPanel(container);
    h.setChatMessages([dismissed]);
    await flush();
    await click(buttonByText(container, '放弃'));
    await flush();

    h.setChatMessages([dismissed, superseded]);
    await flush();
    h.setChatMessages([dismissed, superseded, latest]);
    await flush();
    expect(buttonsByText(container, '预览差异')).toHaveLength(1);
    expect(container.querySelector('[data-proposal-status="dismissed"]')?.textContent).toBe(
      '已放弃',
    );
    expect(container.querySelector('[data-proposal-status="superseded"]')?.textContent).toBe(
      '已覆盖',
    );
    expect(container.querySelector('[data-proposal-status="applied"]')).toBeNull();

    for (const root of roots.splice(0)) await act(async () => root.unmount());
    document.body.innerHTML = '';
    const refreshed = await mountApp();
    await openAgentPanel(refreshed);
    await flush();

    expect(buttonsByText(refreshed, '预览差异')).toHaveLength(1);
    expect(buttonsByText(refreshed, '直接应用到画布')).toHaveLength(1);
    expect(refreshed.querySelector('[data-diff-preview="true"]')).toBeNull();
    expect(refreshed.querySelector('[data-proposal-status="dismissed"]')?.textContent).toBe(
      '已放弃',
    );
    expect(refreshed.querySelector('[data-proposal-status="superseded"]')?.textContent).toBe(
      '已覆盖',
    );
    expect(refreshed.querySelector('[data-proposal-status="applied"]')).toBeNull();

    await click(buttonByText(refreshed, '直接应用到画布'));
    await flush();
    expect(buttonByText(refreshed, '预览差异')).toBeUndefined();
    expect(refreshed.querySelector('[data-proposal-status="applied"]')?.textContent).toBe(
      '已应用',
    );
    expect(refreshed.querySelector('[data-proposal-status="dismissed"]')?.textContent).toBe(
      '已放弃',
    );
    expect(refreshed.querySelector('[data-proposal-status="superseded"]')?.textContent).toBe(
      '已覆盖',
    );
  });

  it('restores 已放弃 and 已覆盖 badges after switching workflows away and back', async () => {
    const dismissed = proposalMessage('a1', 'tc1', '放弃方案');
    const superseded = proposalMessage('a2', 'tc2', '被覆盖方案');
    const latest = proposalMessage('a3', 'tc3', '最新方案');
    const container = await mountApp();
    await openAgentPanel(container);
    h.setChatMessages([dismissed]);
    await flush();
    await click(buttonByText(container, '放弃'));
    await flush();
    h.setChatMessages([dismissed, superseded]);
    await flush();
    h.setChatMessages([dismissed, superseded, latest]);
    await flush();

    await switchWorkflow(container, 'W2');
    h.setChatMessages([]);
    await flush();
    await switchWorkflow(container, 'W1');
    h.setChatMessages([dismissed, superseded, latest]);
    if (container.querySelector('textarea') === null) await openAgentPanel(container);
    await flush();

    expect(container.querySelector('[data-proposal-status="dismissed"]')?.textContent).toBe(
      '已放弃',
    );
    expect(container.querySelector('[data-proposal-status="superseded"]')?.textContent).toBe(
      '已覆盖',
    );
    expect(container.querySelector('[data-proposal-status="applied"]')).toBeNull();
    expect(buttonsByText(container, '预览差异')).toHaveLength(1);
  });

  it('keeps a deferred supersede on its original graph when switching workflows mid-apply', async () => {
    const container = await mountApp();
    await openAgentPanel(container);
    const oldMessage = proposalMessage('a1', 'tc1', '旧图旧方案');
    const newMessage = proposalMessage('a2', 'tc2', '旧图新方案');
    h.setChatMessages([oldMessage]);
    await flush();

    const gate = deferred<void>();
    const original = h.mutateWorkbench.getMockImplementation();
    h.mutateWorkbench.mockImplementationOnce(async (request) => {
      await gate.promise;
      if (original === undefined) throw new Error('missing mutateWorkbench implementation');
      return original(request);
    });
    await click(buttonByText(container, '应用到画布'));
    await waitFor(() => buttonByText(container, '应用中…') !== undefined);

    h.setChatMessages([oldMessage, newMessage]);
    await flush();
    expect(loadProposalStatus('g1')).toEqual({});

    h.setChatMessages([]);
    await flush();
    await switchWorkflow(container, 'W2');

    expect(loadProposalStatus('g2')).toEqual({});
    expect(loadProposalStatus('g1')).toEqual({ tc1: 'superseded' });

    await act(async () => {
      gate.resolve();
    });
    await flush();
    expect(loadProposalStatus('g2')).toEqual({});
    expect(loadProposalStatus('g1')).toEqual({ tc1: 'superseded' });
  });

  it('keeps an earlier valid proposal actionable when a later failed proposal has no mutations', async () => {
    const container = await mountApp();
    await openAgentPanel(container);
    h.setChatMessages([
      {
        id: 'a1',
        role: 'assistant',
        parts: [
          { type: 'text', text: '修改说明：有效方案' },
          proposalOutputPart('tc1', '有效方案'),
          {
            type: 'tool-propose_workflow_changes',
            toolCallId: 'tc2',
            state: 'output-available',
            output: { ok: false, error: '校验失败' },
          },
          {
            type: 'tool-propose_workflow_changes',
            toolCallId: 'tc3',
            state: 'output-available',
            output: { ok: true, summary: '缺 mutations' },
          },
        ],
      } as unknown as UIMessage,
    ]);
    await flush();

    expect(container.querySelector('[data-diff-summary="true"]')?.textContent).toContain('有效方案');
    expect(buttonByText(container, '预览差异')).toBeDefined();
    expect(buttonByText(container, '直接应用到画布')?.disabled).toBe(false);
  });

  it('keeps supersede direction by transcript order when parallel proposals finish out of order', async () => {
    const container = await mountApp();
    await openAgentPanel(container);
    const intro = { type: 'text', text: '修改说明：并行提案' };
    const streaming1 = {
      type: 'tool-propose_workflow_changes',
      toolCallId: 'tc1',
      state: 'input-available',
    };
    const streaming2 = {
      type: 'tool-propose_workflow_changes',
      toolCallId: 'tc2',
      state: 'input-available',
    };
    h.setChatMessages([
      { id: 'a1', role: 'assistant', parts: [intro, streaming1, streaming2] } as unknown as UIMessage,
    ]);
    await flush();

    // The later-generated proposal (tc2) finishes first.
    h.setChatMessages([
      {
        id: 'a1',
        role: 'assistant',
        parts: [intro, streaming1, proposalOutputPart('tc2', '后生成方案')],
      } as unknown as UIMessage,
    ]);
    await flush();
    expect(container.querySelector('[data-diff-summary="true"]')?.textContent).toContain('后生成方案');
    expect(buttonsByText(container, '直接应用到画布')).toHaveLength(1);

    // The earlier proposal (tc1) finishes late; tc2 must stay the newest.
    h.setChatMessages([
      {
        id: 'a1',
        role: 'assistant',
        parts: [
          intro,
          proposalOutputPart('tc1', '先生成方案'),
          proposalOutputPart('tc2', '后生成方案'),
        ],
      } as unknown as UIMessage,
    ]);
    await flush();

    expect(container.querySelector('[data-diff-summary="true"]')?.textContent).toContain('后生成方案');
    expect(buttonsByText(container, '直接应用到画布')).toHaveLength(1);
    expect(buttonsByText(container, '直接应用到画布')[0]?.disabled).toBe(false);
    expect(buttonsByText(container, '预览差异')).toHaveLength(1);
  });
});
