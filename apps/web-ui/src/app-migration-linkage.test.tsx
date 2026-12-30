// @vitest-environment happy-dom
// @vitest-environment-options {"settings":{"disableIframePageLoading":true}}
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  BlackboardSnapshot,
  EnvironmentVariableMeta,
  GraphIR,
  GraphMutation,
  MigrationChannelStatus,
  MigrationDeepLinkPayload,
  MigrationEvent,
  MigrationWorkflowSummary,
  WorkflowSummary,
} from '@secondloop/core';

const h = vi.hoisted(() => {
  const workflows: { list: WorkflowSummary[]; activeGraphId: string | null } = {
    list: [],
    activeGraphId: 'g1',
  };
  type Draft = {
    graph: GraphIR;
    blackboard: BlackboardSnapshot;
    positions: Record<string, { x: number; y: number }>;
    revision: number;
  };
  const drafts = new Map<string, Draft>();
  const saveCalls: Array<Record<string, unknown>> = [];
  const mutateCalls: Array<Record<string, unknown>> = [];
  const sharedSettingsProps = { current: null as Record<string, unknown> | null };
  const env: { variables: EnvironmentVariableMeta[] } = { variables: [] };
  const migration = {
    status: null as MigrationChannelStatus | null,
    eventListeners: [] as Array<(event: MigrationEvent) => void>,
    deepLinkListeners: [] as Array<(payload: MigrationDeepLinkPayload) => void>,
  };
  const canvasProps = { current: null as Record<string, unknown> | null };
  const browserLoginProps = { current: null as Record<string, unknown> | null };
  const liveWatchProps = { current: null as Record<string, unknown> | null };

  const emptyBoard = (): BlackboardSnapshot => ({
    version: 2,
    contentHash: '',
    entries: {},
    assetUris: {},
    params: [],
    secretRefs: {},
    assets: [],
  });
  const emptyGraph = (graphId: string): GraphIR => ({
    graphId,
    version: 1,
    blackboardSchemaVersion: 1,
    nodes: [],
    edges: [],
  });
  const workflow = (graphId: string, name: string, nodeCount = 3): WorkflowSummary => ({
    graphId,
    name,
    createdAt: '',
    updatedAt: '',
    nodeCount,
  });
  const nowIso = (): string => '2026-01-01T12:00:00.000Z';
  const status = (over: Partial<MigrationChannelStatus> = {}): MigrationChannelStatus => ({
    enabled: true,
    port: 54321,
    baseUrl: 'http://127.0.0.1:54321',
    scope: { mode: 'create_only' },
    allowedGraphIds: [],
    connected: true,
    activeTrialCount: 0,
    trialAttempts: 0,
    consecutiveFailures: 0,
    trialCircuitOpen: false,
    recentActivities: [],
    migratedWorkflows: [],
    createdAt: '2026-01-01T00:00:00.000Z',
    ...over,
  });

  const getWorkbench = vi.fn(async (graphId?: string) => {
    const id = graphId ?? workflows.activeGraphId ?? 'g1';
    const draft = drafts.get(id) ?? {
      graph: emptyGraph(id),
      blackboard: emptyBoard(),
      positions: {},
      revision: 1,
    };
    return {
      graph: draft.graph,
      blackboard: draft.blackboard,
      positions: draft.positions,
      revision: draft.revision,
      canUndo: false,
      canRedo: false,
    };
  });
  const saveWorkbench = vi.fn(async (request: Record<string, unknown>) => {
    saveCalls.push(request);
    const id =
      typeof request['graphId'] === 'string'
        ? request['graphId']
        : workflows.activeGraphId ?? 'g1';
    const current = drafts.get(id) ?? {
      graph: emptyGraph(id),
      blackboard: emptyBoard(),
      positions: {},
      revision: 1,
    };
    const revision = current.revision + 1;
    drafts.set(id, {
      graph: (request['graph'] as GraphIR | undefined) ?? current.graph,
      blackboard: (request['blackboard'] as BlackboardSnapshot | undefined) ?? current.blackboard,
      positions:
        (request['positions'] as Record<string, { x: number; y: number }> | undefined) ??
        current.positions,
      revision,
    });
    return {
      revision,
      blackboard: current.blackboard,
      canRedo: false,
    };
  });
  const mutateWorkbench = vi.fn(async (request: Record<string, unknown>) => {
    mutateCalls.push(request);
    const id =
      typeof request['graphId'] === 'string'
        ? request['graphId']
        : workflows.activeGraphId ?? 'g1';
    const current = drafts.get(id) ?? {
      graph: emptyGraph(id),
      blackboard: emptyBoard(),
      positions: {},
      revision: 1,
    };
    const entries: Record<string, unknown> = { ...current.blackboard.entries };
    for (const mutation of (request['mutations'] as GraphMutation[] | undefined) ?? []) {
      if (mutation.kind === 'setBlackboard' && mutation.entries !== undefined) {
        Object.assign(entries, mutation.entries);
      }
    }
    const nextBoard: BlackboardSnapshot = {
      ...current.blackboard,
      entries,
      contentHash: `mutated-${current.revision + 1}`,
    };
    const revision = current.revision + 1;
    drafts.set(id, { ...current, blackboard: nextBoard, revision });
    return {
      revision,
      graph: current.graph,
      blackboard: nextBoard,
      diff: {
        addedNodes: [],
        removedNodeIds: [],
        modifiedNodes: [],
        addedEdges: [],
        removedEdgeIds: [],
        modifiedEdges: [],
        variants: [],
        promotedSkillIds: [],
        blackboardChanged: true,
      },
      diagnostics: [],
      issues: [],
      canUndo: true,
      canRedo: false,
    };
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
  const listEnvironmentVariables = vi.fn(async () => ({
    variables: env.variables.slice(),
  }));
  const getEnvironmentVariable = vi.fn(async (key: string) => {
    const found = env.variables.find((variable) => variable.key === key);
    if (found === undefined) throw new Error(`missing variable ${key}`);
    return { variable: { ...found } };
  });
  const createEnvironmentVariable = vi.fn(
    async (_request: Record<string, unknown>): Promise<{ variable: EnvironmentVariableMeta }> => {
      throw new Error('createEnvironmentVariable not stubbed');
    },
  );
  const updateEnvironmentVariable = vi.fn(
    async (
      _key: string,
      _request: Record<string, unknown>,
    ): Promise<{ variable: EnvironmentVariableMeta }> => {
      throw new Error('updateEnvironmentVariable not stubbed');
    },
  );
  const getRun = vi.fn(async (_runId: string): Promise<unknown> => {
    throw new Error('run fetch skipped in test');
  });
  const getRunGraph = vi.fn(async (_runId: string): Promise<unknown> => {
    throw new Error('run graph fetch skipped in test');
  });
  const resetDraftCalls = vi.fn();
  void resetDraftCalls;
  const issueBrowserLiveViewTicket = vi.fn(async (sessionId: string) => ({
    sessionId,
    embedUrl: `/api/browser/sessions/${sessionId}/live-view?ticket=t1`,
    expiresAt: new Date(Date.now() + 300_000).toISOString(),
  }));
  const getBrowserSessionWindow = vi.fn(async (sessionId?: string) => ({
    window: {
      sessionId: sessionId ?? 'sess-77',
      available: true,
      visible: true,
      state: 'normal',
    },
  }));
  const postBrowserSessionWindow = vi.fn(async () => ({
    window: { available: true, visible: true, state: 'normal' },
  }));

  const initialMockImplementations: Array<[unknown, unknown]> = [
    [getWorkbench, getWorkbench.getMockImplementation()],
    [saveWorkbench, saveWorkbench.getMockImplementation()],
    [mutateWorkbench, mutateWorkbench.getMockImplementation()],
    [listWorkflows, listWorkflows.getMockImplementation()],
    [listRuns, listRuns.getMockImplementation()],
    [listPendingApprovals, listPendingApprovals.getMockImplementation()],
    [listEnvironmentVariables, listEnvironmentVariables.getMockImplementation()],
    [getRun, getRun.getMockImplementation()],
    [getRunGraph, getRunGraph.getMockImplementation()],
    [issueBrowserLiveViewTicket, issueBrowserLiveViewTicket.getMockImplementation()],
    [getBrowserSessionWindow, getBrowserSessionWindow.getMockImplementation()],
    [postBrowserSessionWindow, postBrowserSessionWindow.getMockImplementation()],
  ];

  const resetState = (): void => {
    workflows.list = [workflow('g1', '主工作流', 3)];
    workflows.activeGraphId = 'g1';
    drafts.clear();
    saveCalls.length = 0;
    mutateCalls.length = 0;
    sharedSettingsProps.current = null;
    env.variables = [];
    migration.status = status({ enabled: false, createdAt: null, connected: false });
    migration.eventListeners = [];
    migration.deepLinkListeners = [];
    canvasProps.current = null;
    browserLoginProps.current = null;
    liveWatchProps.current = null;
  };

  const resetMocks = (): void => {
    for (const [mock, implementation] of initialMockImplementations) {
      const fn = mock as {
        mockReset(): void;
        mockImplementation(next: unknown): void;
      };
      fn.mockReset();
      if (implementation !== undefined) fn.mockImplementation(implementation);
    }
    getEnvironmentVariable.mockClear();
    createEnvironmentVariable.mockClear();
    updateEnvironmentVariable.mockClear();
  };

  return {
    workflows,
    drafts,
    saveCalls,
    mutateCalls,
    sharedSettingsProps,
    env,
    migration,
    canvasProps,
    browserLoginProps,
    liveWatchProps,
    emptyBoard,
    emptyGraph,
    workflow,
    nowIso,
    status,
    getWorkbench,
    saveWorkbench,
    mutateWorkbench,
    listWorkflows,
    listRuns,
    listPendingApprovals,
    listEnvironmentVariables,
    getEnvironmentVariable,
    createEnvironmentVariable,
    updateEnvironmentVariable,
    getRun,
    getRunGraph,
    issueBrowserLiveViewTicket,
    getBrowserSessionWindow,
    postBrowserSessionWindow,
    resetState,
    resetMocks,
  };
});

vi.mock('./api.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./api.js')>();
  return {
    ...actual,
    getWorkbench: h.getWorkbench,
    saveWorkbench: h.saveWorkbench,
    mutateWorkbench: h.mutateWorkbench,
    listWorkflows: h.listWorkflows,
    listWorkflowTemplates: vi.fn(async () => ({ templates: [] })),
    listSkills: vi.fn(async () => []),
    listRuns: h.listRuns,
    listPendingApprovals: h.listPendingApprovals,
    listEnvironmentVariables: h.listEnvironmentVariables,
    getEnvironmentVariable: h.getEnvironmentVariable,
    createEnvironmentVariable: h.createEnvironmentVariable,
    updateEnvironmentVariable: h.updateEnvironmentVariable,
    listBrowserProfiles: vi.fn(async () => ({ profiles: [] })),
    listDeliverables: vi.fn(async () => ({ deliverables: [] })),
    listActiveBuildJobs: vi.fn(async () => []),
    getSkillEvolutionState: vi.fn(async () => ({ nodes: {} })),
    getWorkflowFrozenLists: vi.fn(async () => ({ lists: [] })),
    listBrowserAccounts: vi.fn(async () => ({ accounts: [] })),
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
    issueBrowserLiveViewTicket: h.issueBrowserLiveViewTicket,
    getBrowserSessionWindow: h.getBrowserSessionWindow,
    postBrowserSessionWindow: h.postBrowserSessionWindow,
    releaseBrowserSession: vi.fn(async () => undefined),
    abortBrowserCheckpoint: vi.fn(async () => ({ ok: true })),
    submitInterruptionDecision: vi.fn(async () => ({
      status: 'active',
      resolved: false,
      resumed: false,
    })),
    resumeBrowserCheckpoint: vi.fn(async () => ({ ok: true, runId: 'run-new' })),
    getRun: h.getRun,
    getRunGraph: h.getRunGraph,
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
    return react.createElement('div', { 'data-test-canvas': 'true' });
  });
  return { ...actual, Canvas };
});

vi.mock('./shell/SharedSettingsRail.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./shell/SharedSettingsRail.js')>();
  const react = await import('react');
  return {
    ...actual,
    SharedSettingsRail: (props: Record<string, unknown>) => {
      h.sharedSettingsProps.current = props;
      return react.createElement('div', { 'data-test-shared-rail': 'true' });
    },
  };
});

vi.mock('./shell/mcp-api.js', () => ({
  listMcpServers: vi.fn(async () => ({ servers: [] })),
}));

vi.mock('./shell/model-replace-dialog/loader.js', () => ({
  loadModelCatalogAndPreflight: vi.fn(async () => ({
    modelCatalog: { providers: [], models: [] },
    preflightSource: { models: [], providers: [], defaults: {} },
  })),
  loadLocalModelsForImport: vi.fn(async () => []),
}));

vi.mock('./shell/BrowserLoginDrawer.js', async () => {
  const react = await import('react');
  return {
    BrowserLoginDrawer: (props: Record<string, unknown>) => {
      h.browserLoginProps.current = props;
      return react.createElement('div', {
        'data-test-browser-login': String(props['browserSessionId'] ?? ''),
      });
    },
  };
});

vi.mock('./shell/LiveWatchOverlay.js', async () => {
  const react = await import('react');
  return {
    LiveWatchOverlay: (props: Record<string, unknown>) => {
      h.liveWatchProps.current = props;
      return react.createElement('div', { 'data-live-watch': 'true' });
    },
  };
});

vi.mock('./desktop/DesktopOnboardingScreen.js', async () => {
  const react = await import('react');
  return {
    DesktopOnboardingScreen: (props: { onDone?: () => void }) => {
      react.useEffect(() => {
        props.onDone?.();
      }, [props]);
      return null;
    },
  };
});

import { App } from './App.js';
import { starterGraph, STARTER_POSITIONS } from './starter-graph.js';
import { ApiRequestError } from '@secondloop/ui-canvas';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const roots: Array<ReturnType<typeof createRoot>> = [];
const originalEventSource = globalThis.EventSource;

type DraftPayload = {
  graph: GraphIR;
  blackboard: BlackboardSnapshot;
  positions: Record<string, { x: number; y: number }>;
  revision: number;
  canUndo: boolean;
  canRedo: boolean;
};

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

function installDesktopBridge(): void {
  const bridge = {
    getMigrationStatus: vi.fn(async () => h.migration.status),
    startMigrationChannel: vi.fn(async () => {
      h.migration.status = h.status({
        enabled: true,
        createdAt: '2026-01-01T00:00:00.000Z',
      });
      return {
        status: h.migration.status,
        token: 'token-for-test-only',
        guideText:
          '# SecondLoop 迁移导入指导\nAuthorization: Bearer <MIGRATION_TOKEN>\n将本指导交给外部助手',
      };
    }),
    stopMigrationChannel: vi.fn(async () => {
      h.migration.status = h.status({
        enabled: false,
        createdAt: null,
        connected: false,
      });
      return h.migration.status;
    }),
    resetMigrationTrialCircuit: vi.fn(async () => h.migration.status),
    importMigrationSecretFromClipboard: vi.fn(async (request: { targetKey: string }) => ({
      targetKey: request.targetKey,
      kind: 'secret' as const,
      status: 'ready' as const,
      filled: true as const,
      clipboardStillContainsSecret: true as const,
    })),
    onMigrationEvent: vi.fn((listener: (event: MigrationEvent) => void) => {
      h.migration.eventListeners.push(listener);
      return () => {
        h.migration.eventListeners = h.migration.eventListeners.filter(
          (candidate) => candidate !== listener,
        );
      };
    }),
    onNotificationDeepLink: vi.fn((listener: (payload: MigrationDeepLinkPayload) => void) => {
      h.migration.deepLinkListeners.push(listener);
      return () => {
        h.migration.deepLinkListeners = h.migration.deepLinkListeners.filter(
          (candidate) => candidate !== listener,
        );
      };
    }),
  };
  Object.defineProperty(window, 'secondloopDesktop', { configurable: true, value: bridge });
}

function setDraft(
  graphId: string,
  options: { name?: string; withPositions?: boolean } = {},
): void {
  const graph: GraphIR = {
    ...starterGraph(),
    graphId,
    nodes: starterGraph().nodes.map((node) =>
      graphId === 'g1' && node.id === 'document'
        ? { ...node, label: options.name ?? node.label }
        : graphId !== 'g1' && node.id === 'format'
          ? { ...node, label: options.name ?? node.label }
          : node,
    ),
  };
  h.drafts.set(graphId, {
    graph,
    blackboard: h.emptyBoard(),
    positions: options.withPositions === false ? {} : { ...STARTER_POSITIONS },
    revision: 1,
  });
}

afterEach(async () => {
  for (const root of roots.splice(0)) await act(async () => root.unmount());
  vi.restoreAllMocks();
  document.body.innerHTML = '';
  vi.useRealTimers();
  globalThis.EventSource = originalEventSource;
  window.history.replaceState(null, '', '/');
  Reflect.deleteProperty(window, 'secondloopDesktop');
});

beforeEach(() => {
  h.resetState();
  h.resetMocks();
  FakeEventSource.instances = [];
  globalThis.EventSource = FakeEventSource as unknown as typeof EventSource;
  window.history.replaceState(null, '', '/');
  vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('network disabled in test'));
  h.getEnvironmentVariable.mockImplementation(async (key: string) => {
    const found = h.env.variables.find((variable) => variable.key === key);
    if (found === undefined) {
      throw new ApiRequestError(404, { error: '密钥不存在' });
    }
    return { variable: { ...found } };
  });
  h.updateEnvironmentVariable.mockImplementation(
    async (key: string, request: Record<string, unknown>) => {
      const index = h.env.variables.findIndex((variable) => variable.key === key);
      if (index === -1) throw new ApiRequestError(404, { error: '密钥不存在' });
      const found = h.env.variables[index]!;
      if (
        typeof request['expectedVersion'] === 'number' &&
        request['expectedVersion'] !== found.version
      ) {
        const error = new ApiRequestError(409, { error: '版本冲突' });
        Object.assign(error, { code: 'environment_version_conflict' });
        throw error;
      }
      const next: EnvironmentVariableMeta = {
        ...found,
        status: 'ready',
        filled: true,
        version: found.version + 1,
        updatedAt: h.nowIso(),
        ...(typeof request['description'] === 'string'
          ? { description: request['description'] }
          : {}),
        ...(typeof request['workflowId'] === 'string'
          ? {
              referencedWorkflows: [
                { id: request['workflowId'], name: request['workflowId'] },
              ],
            }
          : {}),
      };
      h.env.variables = [
        ...h.env.variables.slice(0, index),
        next,
        ...h.env.variables.slice(index + 1),
      ];
      return { variable: next };
    },
  );
  h.createEnvironmentVariable.mockImplementation(async () => {
    const error = new ApiRequestError(409, { error: '密钥已存在' });
    Object.assign(error, { code: 'environment_exists' });
    throw error;
  });
  setDraft('g1');
});

async function flush(times = 10): Promise<void> {
  for (let index = 0; index < times; index += 1) {
    await act(async () => {
      if (vi.isFakeTimers()) {
        await vi.advanceTimersByTimeAsync(0);
      } else {
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
    });
    await act(async () => {
      await Promise.resolve();
    });
  }
}

function migrationSecretMeta(
  over: Partial<EnvironmentVariableMeta> = {},
): EnvironmentVariableMeta {
  return {
    key: 'XHS_API_TOKEN',
    scope: 'workspace',
    kind: 'secret',
    status: 'pending',
    description: '用于调用小红书接口',
    filled: false,
    deliveryMode: 'sandbox_env',
    version: 1,
    updatedAt: h.nowIso(),
    updatedBy: { type: 'agent', actorId: 'migration-channel', workflowId: 'g1' },
    referencedWorkflows: [{ id: 'g1', name: '主工作流' }],
    ...over,
  };
}

async function openMigrationDrawer(container: HTMLElement): Promise<void> {
  const pill = container.querySelector<HTMLButtonElement>('[data-topbar-migration-pill="true"]');
  await click(pill);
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

async function click(element: HTMLElement | null | undefined): Promise<void> {
  if (element === null || element === undefined) throw new Error('element not found');
  await act(async () => {
    element.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
  await flush(4);
}

function buttonByText(container: ParentNode, text: string): HTMLButtonElement | undefined {
  return Array.from(container.querySelectorAll('button')).find(
    (button) => (button.textContent ?? '').trim() === text,
  ) as HTMLButtonElement | undefined;
}

async function openWorkflowMenu(container: HTMLElement): Promise<void> {
  const trigger = container.querySelector<HTMLButtonElement>('header button');
  if (trigger === null) throw new Error('workflow menu trigger missing');
  await click(trigger);
}

async function emitMigrationEvent(event: MigrationEvent): Promise<void> {
  await act(async () => {
    h.migration.status =
      event.kind === 'channel_changed' ? event.status : h.migration.status;
    for (const listener of [...h.migration.eventListeners]) listener(event);
  });
  await flush(12);
}

async function emitDeepLink(payload: MigrationDeepLinkPayload): Promise<void> {
  await act(async () => {
    for (const listener of [...h.migration.deepLinkListeners]) listener(payload);
  });
  await flush(12);
}

async function editSharedSettings(next: BlackboardSnapshot): Promise<void> {
  const onChange = h.sharedSettingsProps.current?.['onChange'];
  expect(typeof onChange).toBe('function');
  await act(async () => {
    (onChange as (value: BlackboardSnapshot) => void)(next);
  });
  await flush(4);
}

function summary(
  graphId: string,
  title: string,
  stepCount = 3,
): MigrationWorkflowSummary {
  return {
    graphId,
    title,
    stepCount,
    updatedAt: h.nowIso(),
  };
}

describe('App migration linkage (Issue #206)', () => {
  it('desktop workbench menu starts the channel on click, opens the drawer, hides the pill while open and reopens from the pill', async () => {
    installDesktopBridge();
    const container = await mountApp();

    expect(container.querySelector('[data-topbar-migration-pill]')).toBeNull();
    await openWorkflowMenu(container);
    const entry = container.querySelector<HTMLButtonElement>('[data-migration-entry="true"]');
    expect(entry?.textContent).toContain('从外部助手迁移…');
    expect(entry?.textContent).toContain('让 AI 助手直接把旧流程搬进来');
    await click(entry);

    const bridge = window.secondloopDesktop as unknown as {
      startMigrationChannel: ReturnType<typeof vi.fn>;
    };
    expect(bridge.startMigrationChannel).toHaveBeenCalledWith({ mode: 'create_only' });
    expect(container.textContent).toContain('从外部助手迁移');
    expect(container.querySelector('[data-migration-guidance="full"]')).not.toBeNull();
    expect(container.querySelector('[data-topbar-migration-pill]')).toBeNull();

    const writeText = vi.fn(async (_text: string) => undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });
    await click(container.querySelector<HTMLButtonElement>('[data-migration-toggle-preview="true"]'));
    const preview = container.querySelector('[data-migration-guide-preview="true"]');
    expect(preview?.textContent).toContain('Authorization: Bearer token-for-test-only');
    expect(preview?.textContent).not.toContain('<MIGRATION_TOKEN>');
    await click(container.querySelector<HTMLButtonElement>('[data-migration-copy-guide="primary"]'));
    expect(writeText).toHaveBeenCalledTimes(1);
    expect(writeText.mock.calls[0]?.[0]).toContain('Authorization: Bearer token-for-test-only');
    expect(window.sessionStorage.length).toBe(0);
    expect(window.localStorage.length).toBe(0);

    const closeButton = buttonByText(container, '关闭');
    expect(closeButton).toBeDefined();
    await click(closeButton);
    expect(container.querySelector('[data-migration-guidance]')).toBeNull();

    const pill = container.querySelector<HTMLButtonElement>('[data-topbar-migration-pill="true"]');
    expect(pill?.textContent).toContain('迁移通道已开启');
    await click(pill);
    expect(container.querySelector('[data-migration-guidance="full"]')).not.toBeNull();
  });

  it('workflow_created refreshes workflows, switches cleanly, auto-tidies missing positions and shows a gentle top-rail toast', async () => {
    installDesktopBridge();
    h.migration.status = h.status({ enabled: true });
    const container = await mountApp();
    h.resetMocks();

    setDraft('g-mig', { name: '外部助手迁移流程', withPositions: false });
    h.workflows.list = [...h.workflows.list, h.workflow('g-mig', '外部助手迁移流程', 3)];
    await emitMigrationEvent({
      kind: 'workflow_created',
      graphId: 'g-mig',
      workflow: summary('g-mig', '外部助手迁移流程'),
    });

    expect(h.listWorkflows).toHaveBeenCalled();
    expect(h.getWorkbench).toHaveBeenCalledWith('g-mig');
    expect(h.saveCalls.some((call) => call['graphId'] === 'g-mig')).toBe(true);
    const saved = h.saveCalls.find((call) => call['graphId'] === 'g-mig');
    const positions = saved?.['positions'] as Record<string, unknown>;
    expect(Object.keys(positions).sort()).toEqual(['brief', 'document', 'format']);
    expect(saved?.['pushUndo']).toBe(false);
    expect(new URLSearchParams(window.location.search).get('graph')).toBe('g-mig');
    expect((h.canvasProps.current?.['graph'] as GraphIR).graphId).toBe('g-mig');
    expect(container.textContent).toContain('已切换到外部助手迁移的工作流「外部助手迁移流程」');
  });

  it('switching to a new migrated workflow keeps the drawer shell, input, copy feedback and blocks editing the old graph while loading', async () => {
    installDesktopBridge();
    h.env.variables = [
      migrationSecretMeta({
        updatedBy: { type: 'agent', actorId: 'migration-channel' },
        referencedWorkflows: [],
      }),
    ];
    const container = await mountApp();
    await openWorkflowMenu(container);
    await click(container.querySelector<HTMLButtonElement>('[data-migration-entry="true"]'));
    const input = container.querySelector<HTMLInputElement>('input[type="password"]')!;
    expect(input).not.toBeNull();
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      setter?.call(input, 'sk-keep-me');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    await click(container.querySelector<HTMLButtonElement>('[data-migration-copy-guide="primary"]'));
    expect(container.querySelector('[data-migration-copy-guide="primary"]')?.textContent).toContain(
      '✓ 已复制导入指导',
    );
    h.migration.status = h.status({
      enabled: true,
      allowedGraphIds: ['g1'],
      migratedWorkflows: [summary('g1', '主工作流'), summary('g-mig2', '新迁移流程')],
    });

    const defaultGetWorkbench = h.getWorkbench.getMockImplementation();
    let resolveNew!: (value: DraftPayload) => void;
    setDraft('g-mig2', { name: '新迁移流程', withPositions: true });
    h.workflows.list = [...h.workflows.list, h.workflow('g-mig2', '新迁移流程', 3)];
    h.getWorkbench.mockImplementationOnce(
      () =>
        new Promise<DraftPayload>((resolve) => {
          resolveNew = resolve;
        }),
    );
    try {
      await act(async () => {
        for (const listener of [...h.migration.eventListeners]) {
          listener({
            kind: 'workflow_created',
            graphId: 'g-mig2',
            workflow: summary('g-mig2', '新迁移流程'),
          });
        }
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      await flush(4);
      expect(h.getWorkbench).toHaveBeenCalledWith('g-mig2');
      expect(container.textContent).not.toContain('正在加载工作流');
      expect(container.querySelector<HTMLInputElement>('input[type="password"]')?.value).toBe(
        'sk-keep-me',
      );
      expect(
        container.querySelector('[data-migration-copy-guide="compact"]')?.textContent,
      ).toContain('✓ 已复制导入指导');
      expect(container.querySelector('[data-test-canvas="true"]')).toBeNull();
      expect(container.textContent).not.toContain('Document');

      const draft = h.drafts.get('g-mig2')!;
      await act(async () => {
        resolveNew({
          graph: draft.graph,
          blackboard: draft.blackboard,
          positions: draft.positions,
          revision: draft.revision,
          canUndo: false,
          canRedo: false,
        });
      });
      await flush();
      expect((h.canvasProps.current?.['graph'] as GraphIR).graphId).toBe('g-mig2');
      expect((h.canvasProps.current?.['graph'] as GraphIR).nodes).toHaveLength(3);
      expect(h.canvasProps.current?.['selectedNodeId']).toBeNull();
      expect(h.canvasProps.current?.['selectedNodeIds']).toEqual([]);
      expect(container.querySelector<HTMLInputElement>('input[type="password"]')?.value).toBe(
        'sk-keep-me',
      );
      expect(
        container.querySelector('[data-migration-copy-guide="compact"]')?.textContent,
      ).toContain('✓ 已复制导入指导');
    } finally {
      if (defaultGetWorkbench !== undefined) h.getWorkbench.mockImplementation(defaultGetWorkbench);
    }
  });

  it('draft_updated reloads a clean active draft and auto-tidies when the external draft has missing positions', async () => {
    installDesktopBridge();
    h.migration.status = h.status({ enabled: true });
    const container = await mountApp();
    h.resetMocks();

    setDraft('g1', { name: '外部助手更新后的流程', withPositions: false });
    await emitMigrationEvent({
      kind: 'draft_updated',
      graphId: 'g1',
      workflow: summary('g1', '外部助手更新后的流程'),
    });

    expect(h.getWorkbench).toHaveBeenCalledWith('g1');
    expect(h.saveCalls.some((call) => call['graphId'] === 'g1')).toBe(true);
    expect((h.canvasProps.current?.['graph'] as GraphIR).nodes.find((n) => n.id === 'document')?.label).toBe(
      '外部助手更新后的流程',
    );
    expect(container.querySelector('[data-migration-draft-notice]')).toBeNull();
    expect(container.textContent).toContain('已同步外部助手更新的工作流「外部助手更新后的流程」');
  });

  it('draft_updated with a dirty draft pauses the debounced position/blackboard writes and keeps local values until a successful manual refresh', async () => {
    installDesktopBridge();
    h.migration.status = h.status({ enabled: true });
    const container = await mountApp();
    h.resetMocks();
    vi.useFakeTimers();

    const onPositionsChange = h.canvasProps.current?.['onPositionsChange'] as
      | ((positions: Record<string, { x: number; y: number }>) => void)
      | undefined;
    expect(onPositionsChange).toBeDefined();
    await act(async () => {
      onPositionsChange?.({
        ...STARTER_POSITIONS,
        brief: { x: 60, y: 180 },
      });
    });
    expect(h.canvasProps.current?.['onBlackboardChange']).toBeUndefined();
    await editSharedSettings({
      ...h.emptyBoard(),
      contentHash: 'local-draft',
      entries: { note: 'local-value' },
    });
    expect(h.sharedSettingsProps.current?.['blackboard']).toMatchObject({
      entries: { note: 'local-value' },
    });
    expect((h.sharedSettingsProps.current?.['onChange'] as unknown) !== undefined).toBe(true);

    setDraft('g1', { name: '外部助手覆盖后的流程' });
    await emitMigrationEvent({
      kind: 'draft_updated',
      graphId: 'g1',
      workflow: summary('g1', '外部助手覆盖后的流程'),
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1200);
    });
    await flush(4);

    expect(h.getWorkbench).not.toHaveBeenCalled();
    expect(h.saveWorkbench).not.toHaveBeenCalled();
    expect(h.mutateWorkbench).not.toHaveBeenCalled();
    const notice = container.querySelector<HTMLElement>('[data-migration-draft-notice="true"]');
    expect(notice).not.toBeNull();
    expect(notice?.textContent).toContain('已保留本地内容');
    expect(notice?.textContent).toContain('刷新查看最新');
    expect((h.canvasProps.current?.['graph'] as GraphIR).nodes.find((n) => n.id === 'document')?.label).toBe(
      'Document',
    );
    const positions = h.canvasProps.current?.['positions'] as Record<string, { x: number; y: number }> | undefined;
    if (positions !== undefined) expect(positions.brief?.x).toBe(60);

    await click(container.querySelector<HTMLButtonElement>('[data-migration-refresh-draft="true"]')!);
    expect(h.getWorkbench).toHaveBeenCalledWith('g1');
    expect(container.querySelector('[data-migration-draft-notice="true"]')).toBeNull();
    expect((h.canvasProps.current?.['graph'] as GraphIR).nodes.find((n) => n.id === 'document')?.label).toBe(
      '外部助手覆盖后的流程',
    );
    expect(container.textContent).toContain('已同步外部助手更新的工作流「外部助手覆盖后的流程」');
    expect(h.saveWorkbench).not.toHaveBeenCalled();
  });

  it('a real 409 from an in-flight writer while the dirty draft is paused does not auto-reload over local edits', async () => {
    installDesktopBridge();
    h.migration.status = h.status({ enabled: true });
    const container = await mountApp();
    h.resetMocks();
    vi.useFakeTimers();

    let rejectSave!: (cause: unknown) => void;
    h.saveWorkbench.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectSave = reject;
        }),
    );
    const onPositionsChange = h.canvasProps.current?.['onPositionsChange'] as
      | ((positions: Record<string, { x: number; y: number }>) => void)
      | undefined;
    await act(async () => {
      onPositionsChange?.({
        ...STARTER_POSITIONS,
        brief: { x: 75, y: 190 },
      });
      await vi.advanceTimersByTimeAsync(520);
    });
    await flush(4);
    expect(h.saveWorkbench).toHaveBeenCalledTimes(1);

    setDraft('g1', { name: '外部助手覆盖后的流程' });
    await emitMigrationEvent({
      kind: 'draft_updated',
      graphId: 'g1',
      workflow: summary('g1', '外部助手覆盖后的流程'),
    });
    await act(async () => {
      rejectSave(new ApiRequestError(409, { error: '版本冲突' }));
    });
    await flush();

    expect(h.getWorkbench).not.toHaveBeenCalled();
    expect(container.querySelector('[data-migration-draft-notice="true"]')).not.toBeNull();
    expect((h.canvasProps.current?.['graph'] as GraphIR).nodes.find((n) => n.id === 'document')?.label).toBe(
      'Document',
    );
  });

  it('notification deep link without graphId resolves it via getRun, switches, and opens the real pending approval', async () => {
    installDesktopBridge();
    h.migration.status = h.status({ enabled: true });
    const container = await mountApp();
    h.resetMocks();

    setDraft('g2');
    h.workflows.list = [...h.workflows.list, h.workflow('g2', '第二工作流', 3)];
    h.getRun.mockResolvedValueOnce({ runId: 'run-77', graphId: 'g2' } as never);
    h.listPendingApprovals.mockResolvedValue({
      approvals: [
        {
          runId: 'run-77',
          nodeId: 'document',
          artifactNodeId: 'document',
          attempt: 2,
          checkpointKind: 'browser_login',
          checkpointId: 'cp-real-2',
          browserSessionId: 'sess-77',
          profileKey: 'profile-real',
          profileDisplayName: '运营账号',
          loginUrl: 'https://login.example.test',
          deadlineAt: new Date(Date.now() + 60_000).toISOString(),
        },
      ],
    });
    await emitDeepLink({
      runId: 'run-77',
      nodeId: 'document',
      checkpointKind: 'browser_login',
      browserSessionId: 'sess-77',
    });

    expect(h.getRun).toHaveBeenCalledWith('run-77');
    expect(h.getWorkbench).toHaveBeenCalledWith('g2');
    expect(new URLSearchParams(window.location.search).get('graph')).toBe('g2');
    expect((h.canvasProps.current?.['graph'] as GraphIR).graphId).toBe('g2');
    expect(h.browserLoginProps.current?.['browserSessionId']).toBe('sess-77');
    expect(h.browserLoginProps.current?.['runId']).toBe('run-77');
    expect(h.browserLoginProps.current?.['nodeId']).toBe('document');
    expect(h.browserLoginProps.current?.['attempt']).toBe(2);
    expect(h.browserLoginProps.current?.['checkpointId']).toBe('cp-real-2');
    expect(h.browserLoginProps.current?.['profileKey']).toBe('profile-real');
    expect(container.querySelector('[data-test-browser-login="sess-77"]')).not.toBeNull();
    h.listPendingApprovals.mockImplementation(async () => ({ approvals: [] }));
  });

  it('notification deep link with an expired real pending approval stops with a notice instead of opening a submittable form', async () => {
    installDesktopBridge();
    h.migration.status = h.status({ enabled: true });
    const container = await mountApp();
    h.resetMocks();

    h.listPendingApprovals.mockResolvedValue({
      approvals: [
        {
          runId: 'run-old',
          nodeId: 'document',
          artifactNodeId: 'document',
          attempt: 1,
          checkpointKind: 'browser_login',
          checkpointId: 'cp-old',
          browserSessionId: 'sess-old',
          deadlineAt: '2020-01-01T00:00:00.000Z',
        },
      ],
    });
    await emitDeepLink({
      graphId: 'g1',
      runId: 'run-old',
      nodeId: 'document',
      checkpointKind: 'browser_login',
      browserSessionId: 'sess-old',
    });

    expect(h.browserLoginProps.current).toBeNull();
    expect(container.textContent).toContain('该通知对应的待处理项已失效');
    h.listPendingApprovals.mockImplementation(async () => ({ approvals: [] }));
  });

  it('notification deep link takes over a later real SSE checkpoint without fabricating attempt or checkpointId', async () => {
    installDesktopBridge();
    h.migration.status = h.status({ enabled: true });
    const container = await mountApp();
    h.resetMocks();

    setDraft('g2');
    h.workflows.list = [...h.workflows.list, h.workflow('g2', '第二工作流', 3)];
    h.getRun.mockResolvedValue({
      runId: 'run-78',
      workspaceId: 'ws',
      graphId: 'g2',
      graphVersion: 1,
      runNumber: 1,
      status: 'running',
      createdAt: h.nowIso(),
      updatedAt: h.nowIso(),
      nodes: [],
      lastSeq: 0,
    } as never);
    h.listPendingApprovals.mockResolvedValue({ approvals: [] });
    await emitDeepLink({
      graphId: 'g2',
      runId: 'run-78',
      nodeId: 'document',
      checkpointKind: 'browser_login',
      browserSessionId: 'sess-78',
    });
    expect(h.browserLoginProps.current).toBeNull();
    expect(container.textContent).toContain('该待处理项尚未同步到本机');
    const source = FakeEventSource.instances.find((candidate) =>
      candidate.url.includes('/runs/run-78/stream'),
    );
    expect(source).toBeDefined();
    await act(async () => {
      source!.emit({
        runId: 'run-78',
        nodeId: 'document',
        attempt: 3,
        seq: 1,
        ts: 1,
        kind: 'checkpoint_waiting',
        payload: {
          checkpointKind: 'browser_login',
          checkpointId: 'cp-sse-3',
          browserSessionId: 'sess-78',
          profileKey: 'profile-sse',
          profileDisplayName: '运营账号',
          loginUrl: 'https://login.example.test/sse',
        },
      });
    });
    await flush();

    expect(h.browserLoginProps.current?.['checkpointId']).toBe('cp-sse-3');
    expect(h.browserLoginProps.current?.['attempt']).toBe(3);
    expect(h.browserLoginProps.current?.['browserSessionId']).toBe('sess-78');
    expect(h.browserLoginProps.current?.['runId']).toBe('run-78');
    expect(h.browserLoginProps.current?.['profileKey']).toBe('profile-sse');
    h.listPendingApprovals.mockImplementation(async () => ({ approvals: [] }));
    h.getRun.mockImplementation(async () => {
      throw new Error('getRun not stubbed');
    });
  });

  it('a slow earlier notification cannot overwrite a newer deep link target after getRun resolves', async () => {
    installDesktopBridge();
    h.migration.status = h.status({ enabled: true });
    await mountApp();
    h.resetMocks();

    let resolveRunA!: (value: unknown) => void;
    h.getRun.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveRunA = resolve;
        }),
    );
    await act(async () => {
      for (const listener of [...h.migration.deepLinkListeners]) {
        listener({
          runId: 'run-a',
          nodeId: 'node-a',
          checkpointKind: 'operator_takeover',
          browserSessionId: 'sess-a',
        });
      }
    });
    await emitDeepLink({
      graphId: 'g1',
      runId: 'run-b',
      nodeId: 'format',
      checkpointKind: 'operator_takeover',
      browserSessionId: 'sess-b',
    });
    await act(async () => {
      resolveRunA({ runId: 'run-a', graphId: 'g2' });
    });
    await flush();

    expect(new URLSearchParams(window.location.search).get('graph')).toBe('g1');
    expect(h.canvasProps.current?.['selectedNodeId']).toBe('format');
    expect(h.liveWatchProps.current?.['sessionId']).toBe('sess-b');
  });

  it('a dirty draft blocks a cross-graph notification deep link before switching workflows', async () => {
    installDesktopBridge();
    h.migration.status = h.status({ enabled: true });
    const container = await mountApp();
    h.resetMocks();

    setDraft('g2');
    h.workflows.list = [...h.workflows.list, h.workflow('g2', '第二工作流', 3)];
    const onPositionsChange = h.canvasProps.current?.['onPositionsChange'] as
      | ((positions: Record<string, { x: number; y: number }>) => void)
      | undefined;
    await act(async () => {
      onPositionsChange?.({ ...STARTER_POSITIONS, brief: { x: 80, y: 200 } });
    });
    await emitDeepLink({
      graphId: 'g2',
      runId: 'run-dirty',
      nodeId: 'document',
      checkpointKind: 'browser_login',
      browserSessionId: 'sess-dirty',
    });

    expect(h.getWorkbench).not.toHaveBeenCalledWith('g2');
    expect(new URLSearchParams(window.location.search).get('graph')).toBe('g1');
    expect(container.textContent).toContain('当前工作流有未保存修改');
    expect(h.browserLoginProps.current).toBeNull();
  });

  it('direct card for the already-open graph only closes the drawer without reloading', async () => {
    installDesktopBridge();
    h.migration.status = h.status({
      enabled: true,
      migratedWorkflows: [summary('g1', '主工作流')],
    });
    const container = await mountApp();
    await openMigrationDrawer(container);
    h.resetMocks();
    const card = container.querySelector<HTMLButtonElement>(
      '[data-migration-open-workflow="g1"]',
    );
    expect(card).not.toBeNull();
    await click(card);
    expect(container.querySelector('[data-migration-activity-card="true"]')).toBeNull();
    expect(h.getWorkbench).not.toHaveBeenCalled();
  });

  it('direct card to another graph blocks switching while the draft is dirty', async () => {
    installDesktopBridge();
    h.migration.status = h.status({
      enabled: true,
      migratedWorkflows: [summary('g1', '主工作流'), summary('g2', '第二工作流')],
    });
    const container = await mountApp();
    await openMigrationDrawer(container);
    h.resetMocks();
    const onPositionsChange = h.canvasProps.current?.['onPositionsChange'] as
      | ((positions: Record<string, { x: number; y: number }>) => void)
      | undefined;
    await act(async () => {
      onPositionsChange?.({ ...STARTER_POSITIONS, brief: { x: 85, y: 205 } });
    });
    const card = container.querySelector<HTMLButtonElement>(
      '[data-migration-open-workflow="g2"]',
    );
    await click(card);
    expect(container.querySelector('[data-migration-activity-card="true"]')).not.toBeNull();
    expect(h.getWorkbench).not.toHaveBeenCalledWith('g2');
    expect(container.textContent).toContain('当前工作流有未保存修改');
  });

  it('challenge / operator takeover deep links open LiveWatchOverlay for the target node session', async () => {
    installDesktopBridge();
    h.migration.status = h.status({ enabled: true });
    const container = await mountApp();
    h.resetMocks();

    await emitDeepLink({
      graphId: 'g1',
      runId: 'run-88',
      nodeId: 'document',
      checkpointKind: 'operator_takeover',
      browserSessionId: 'sess-88',
    });

    expect(container.querySelector('[data-live-watch="true"]')).not.toBeNull();
    expect(h.liveWatchProps.current?.['sessionId']).toBe('sess-88');
    expect(h.canvasProps.current?.['selectedNodeId']).toBe('document');
  });

  it('a channel closed into M4 ignores late workflow_created events, and an in-flight one is invalidated by close', async () => {
    installDesktopBridge();
    h.migration.status = h.status({ enabled: true });
    const container = await mountApp();
    await openMigrationDrawer(container);
    await emitMigrationEvent({
      kind: 'channel_changed',
      status: h.status({ enabled: false, createdAt: null, connected: false }),
    });
    expect(container.textContent).toContain('本机迁移通道已关闭');
    h.resetMocks();

    setDraft('g-late');
    h.workflows.list = [...h.workflows.list, h.workflow('g-late', '迟到流程', 3)];
    await emitMigrationEvent({
      kind: 'workflow_created',
      graphId: 'g-late',
      workflow: summary('g-late', '迟到流程'),
    });
    expect(h.getWorkbench).not.toHaveBeenCalledWith('g-late');
    expect(new URLSearchParams(window.location.search).get('graph')).toBe('g1');

    // Re-enable, then hold listWorkflows pending while the channel closes.
    h.migration.status = h.status({ enabled: true });
    await emitMigrationEvent({ kind: 'channel_changed', status: h.migration.status });
    setDraft('g-late2');
    h.workflows.list = [...h.workflows.list, h.workflow('g-late2', '迟到流程2', 3)];
    let resolveWorkflows!: (value: { workflows: WorkflowSummary[]; activeGraphId: string }) => void;
    h.listWorkflows.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveWorkflows = resolve;
        }),
    );
    await act(async () => {
      for (const listener of [...h.migration.eventListeners]) {
        listener({
          kind: 'workflow_created',
          graphId: 'g-late2',
          workflow: summary('g-late2', '迟到流程2'),
        });
      }
    });
    await flush(4);
    await emitMigrationEvent({
      kind: 'channel_changed',
      status: h.status({ enabled: false, createdAt: null, connected: false }),
    });
    await act(async () => {
      resolveWorkflows({ workflows: h.workflows.list, activeGraphId: 'g1' });
    });
    await flush();

    expect(h.getWorkbench).not.toHaveBeenCalledWith('g-late2');
    expect(new URLSearchParams(window.location.search).get('graph')).toBe('g1');
  });

  it('slow workflow_created A cannot switch back after faster workflow_created B wins', async () => {
    installDesktopBridge();
    h.migration.status = h.status({ enabled: true });
    await mountApp();
    h.resetMocks();

    setDraft('g-a', { name: '慢流程', withPositions: true });
    setDraft('g-b', { name: '快流程', withPositions: true });
    h.workflows.list = [
      ...h.workflows.list,
      h.workflow('g-a', '慢流程', 3),
      h.workflow('g-b', '快流程', 3),
    ];
    const defaultGetWorkbench = h.getWorkbench.getMockImplementation();
    let resolveA!: (value: DraftPayload) => void;
    h.getWorkbench.mockImplementation((graphId?: string) => {
      if (graphId === 'g-a') {
        return new Promise<DraftPayload>((resolve) => {
          resolveA = resolve;
        });
      }
      return defaultGetWorkbench!(graphId);
    });
    try {
      await act(async () => {
        for (const listener of [...h.migration.eventListeners]) {
          listener({
            kind: 'workflow_created',
            graphId: 'g-a',
            workflow: summary('g-a', '慢流程'),
          });
        }
      });
      await flush(4);
      await emitMigrationEvent({
        kind: 'workflow_created',
        graphId: 'g-b',
        workflow: summary('g-b', '快流程'),
      });
      expect(new URLSearchParams(window.location.search).get('graph')).toBe('g-b');
      expect((h.canvasProps.current?.['graph'] as GraphIR).graphId).toBe('g-b');

      const draftA = h.drafts.get('g-a')!;
      await act(async () => {
        resolveA({
          graph: draftA.graph,
          blackboard: draftA.blackboard,
          positions: draftA.positions,
          revision: draftA.revision,
          canUndo: false,
          canRedo: false,
        });
      });
      await flush();
      expect(new URLSearchParams(window.location.search).get('graph')).toBe('g-b');
      expect((h.canvasProps.current?.['graph'] as GraphIR).graphId).toBe('g-b');
    } finally {
      if (defaultGetWorkbench !== undefined) h.getWorkbench.mockImplementation(defaultGetWorkbench);
    }
  });

  it('only polls secret metadata while the drawer is open and channel enabled, filters unrelated pending rows, retains rows on failure, and stops on close', async () => {
    installDesktopBridge();
    h.migration.status = h.status({
      enabled: true,
      allowedGraphIds: ['g1'],
      migratedWorkflows: [summary('g1', '主工作流')],
    });
    const container = await mountApp();
    vi.useFakeTimers();
    await openMigrationDrawer(container);
    expect(container.querySelector('[data-migration-secret-row="XHS_API_TOKEN"]')).toBeNull();
    h.listEnvironmentVariables.mockClear();

    h.env.variables = [
      migrationSecretMeta({ key: 'UNRELATED_KEY', updatedBy: { type: 'user', actorId: 'operator' }, referencedWorkflows: [{ id: 'g-other', name: '别的流程' }] }),
      migrationSecretMeta(),
    ];
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    await flush();
    expect(container.querySelector('[data-migration-secret-row="XHS_API_TOKEN"]')).not.toBeNull();
    expect(container.querySelector('[data-migration-secret-row="UNRELATED_KEY"]')).toBeNull();

    h.listEnvironmentVariables.mockRejectedValueOnce(new Error('metadata offline'));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    await flush();
    expect(container.querySelector('[data-migration-secret-row="XHS_API_TOKEN"]')).not.toBeNull();
    expect(container.querySelector('[data-migration-secrets-warning="true"]')?.textContent).toContain(
      '密钥列表刷新失败',
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    await flush();
    expect(container.querySelector('[data-migration-secrets-warning="true"]')).toBeNull();

    const closeButton = buttonByText(container, '关闭');
    await click(closeButton);
    h.listEnvironmentVariables.mockClear();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(6000);
    });
    await flush();
    expect(h.listEnvironmentVariables).not.toHaveBeenCalled();
  });

  it('manual secret entry uses the real bridge GET/PUT to fill a pending secret', async () => {
    installDesktopBridge();
    h.migration.status = h.status({
      enabled: true,
      allowedGraphIds: ['g1'],
      migratedWorkflows: [summary('g1', '主工作流')],
    });
    h.env.variables = [migrationSecretMeta({ version: 1 })];
    const container = await mountApp();
    await openMigrationDrawer(container);
    const input = container.querySelector<HTMLInputElement>('input[type="password"]')!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      setter?.call(input, 'sk-real-bridge');
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
      );
    });
    await flush();
    expect(h.getEnvironmentVariable).toHaveBeenCalledWith('XHS_API_TOKEN');
    expect(h.updateEnvironmentVariable).toHaveBeenCalledWith('XHS_API_TOKEN', {
      value: 'sk-real-bridge',
      status: 'ready',
      expectedVersion: 1,
      description: '用于调用小红书接口',
      workflowId: 'g1',
    });
    expect(h.env.variables[0]?.status).toBe('ready');
    expect(h.env.variables[0]?.version).toBe(2);
    expect(
      container.querySelector('[data-migration-secret-ready="XHS_API_TOKEN"]')?.textContent,
    ).toContain('✓ 已就绪');
  });

  it('overwrite confirmation uses the real bridge GET/PUT and reports a version conflict without overwriting', async () => {
    installDesktopBridge();
    h.migration.status = h.status({
      enabled: true,
      allowedGraphIds: ['g1'],
      migratedWorkflows: [summary('g1', '主工作流')],
    });
    h.env.variables = [migrationSecretMeta({ version: 1 })];
    const container = await mountApp();
    await openMigrationDrawer(container);
    const input = container.querySelector<HTMLInputElement>('input[type="password"]')!;
    h.env.variables = [
      migrationSecretMeta({ status: 'ready', filled: true, version: 5 }),
    ];
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      setter?.call(input, 'sk-overwrite-real');
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
      );
    });
    await flush();
    expect(container.textContent).toContain('覆盖已有密钥');
    expect(container.textContent).toContain('密钥「XHS_API_TOKEN」已存在');
    expect(h.updateEnvironmentVariable).not.toHaveBeenCalled();

    h.env.variables = [
      migrationSecretMeta({ status: 'ready', filled: true, version: 6 }),
    ];
    await click(buttonByText(container, '覆盖密钥')!);
    await flush();
    expect(h.updateEnvironmentVariable).toHaveBeenCalledWith('XHS_API_TOKEN', {
      value: 'sk-overwrite-real',
      status: 'ready',
      expectedVersion: 5,
      description: '用于调用小红书接口',
      workflowId: 'g1',
    });
    expect(container.textContent).toContain('版本冲突');
    expect(container.textContent).toContain('覆盖已有密钥');
    expect(h.env.variables[0]?.version).toBe(6);
  });

  it('overwrite confirmation succeeds after the fresh version is confirmed', async () => {
    installDesktopBridge();
    h.migration.status = h.status({
      enabled: true,
      allowedGraphIds: ['g1'],
      migratedWorkflows: [summary('g1', '主工作流')],
    });
    h.env.variables = [migrationSecretMeta({ version: 1 })];
    const container = await mountApp();
    await openMigrationDrawer(container);
    const input = container.querySelector<HTMLInputElement>('input[type="password"]')!;
    h.env.variables = [
      migrationSecretMeta({ status: 'ready', filled: true, version: 5 }),
    ];
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      setter?.call(input, 'sk-overwrite-ok');
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
      );
    });
    await flush();
    expect(container.textContent).toContain('覆盖已有密钥');
    await click(buttonByText(container, '覆盖密钥')!);
    await flush();
    expect(h.updateEnvironmentVariable).toHaveBeenCalledWith('XHS_API_TOKEN', {
      value: 'sk-overwrite-ok',
      status: 'ready',
      expectedVersion: 5,
      description: '用于调用小红书接口',
      workflowId: 'g1',
    });
    expect(h.env.variables[0]?.version).toBe(6);
    expect(
      container.querySelector('[data-migration-secret-ready="XHS_API_TOKEN"]')?.textContent,
    ).toContain('✓ 已就绪');
  });

  it('secret_imported independently refreshes secret rows from the environment API', async () => {
    installDesktopBridge();
    h.migration.status = h.status({
      enabled: true,
      allowedGraphIds: ['g1'],
      migratedWorkflows: [summary('g1', '主工作流')],
    });
    h.env.variables = [migrationSecretMeta()];
    const container = await mountApp();
    await openMigrationDrawer(container);
    expect(container.querySelector('[data-migration-secret-row="XHS_API_TOKEN"]')).not.toBeNull();
    h.listEnvironmentVariables.mockClear();
    const bridge = window.secondloopDesktop as unknown as {
      getMigrationStatus: ReturnType<typeof vi.fn>;
    };
    bridge.getMigrationStatus.mockClear();
    h.env.variables = [
      migrationSecretMeta({ status: 'ready', filled: true, version: 2 }),
    ];
    await emitMigrationEvent({
      kind: 'secret_imported',
      targetKey: 'XHS_API_TOKEN',
      graphId: 'g1',
    });
    expect(h.listEnvironmentVariables).toHaveBeenCalled();
    expect(bridge.getMigrationStatus).toHaveBeenCalled();
    expect(
      container.querySelector('[data-migration-secret-ready="XHS_API_TOKEN"]')?.textContent,
    ).toContain('✓ 已就绪');
  });

  it('trial_started independently refreshes the active graph run list', async () => {
    installDesktopBridge();
    h.migration.status = h.status({ enabled: true });
    await mountApp();
    h.resetMocks();
    await emitMigrationEvent({ kind: 'trial_started', graphId: 'g1', runId: 'run-9' });
    expect(h.listRuns).toHaveBeenCalledWith({ graphId: 'g1' });
  });

  it('trial_updated independently refreshes the active graph run list', async () => {
    installDesktopBridge();
    h.migration.status = h.status({ enabled: true });
    await mountApp();
    h.resetMocks();
    await emitMigrationEvent({
      kind: 'trial_updated',
      graphId: 'g1',
      runId: 'run-10',
      status: 'running',
    });
    expect(h.listRuns).toHaveBeenCalledWith({ graphId: 'g1' });
  });

  it('trial_blocked independently refreshes the run list and shows the block reason', async () => {
    installDesktopBridge();
    h.migration.status = h.status({ enabled: true });
    const container = await mountApp();
    h.resetMocks();
    await emitMigrationEvent({
      kind: 'trial_blocked',
      graphId: 'g1',
      runId: 'run-11',
      reason: '试跑连续失败已达 3 次上限',
    });
    expect(h.listRuns).toHaveBeenCalledWith({ graphId: 'g1' });
    expect(container.textContent).toContain('外部试跑已暂停：试跑连续失败已达 3 次上限');
  });

  it('delayed listRuns from another graph cannot overwrite state after a switch, and delayed secrets are dropped on close/unmount', async () => {
    installDesktopBridge();
    h.migration.status = h.status({ enabled: true });
    const container = await mountApp();
    h.resetMocks();

    setDraft('g2');
    h.workflows.list = [...h.workflows.list, h.workflow('g2', '第二工作流', 3)];
    let resolveRuns!: (value: { runs: unknown[]; nextCursor?: string }) => void;
    h.listRuns.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveRuns = resolve;
        }),
    );
    await act(async () => {
      for (const listener of [...h.migration.eventListeners]) {
        listener({ kind: 'trial_started', graphId: 'g1', runId: 'run-g1' });
      }
    });
    await flush(4);
    await emitDeepLink({
      graphId: 'g2',
      runId: 'run-g2',
      nodeId: 'document',
      checkpointKind: 'operator_takeover',
      browserSessionId: 'sess-g2',
    });
    expect(new URLSearchParams(window.location.search).get('graph')).toBe('g2');
    h.listPendingApprovals.mockClear();
    await act(async () => {
      resolveRuns({ runs: [{ runId: 'old-run', graphId: 'g1' }], nextCursor: 'c1' });
    });
    await flush();
    expect(h.listPendingApprovals).not.toHaveBeenCalled();

    // Delayed secrets response after channel close is ignored.
    h.migration.status = h.status({
      enabled: true,
      allowedGraphIds: ['g2'],
      migratedWorkflows: [summary('g2', '第二工作流')],
    });
    await emitMigrationEvent({ kind: 'channel_changed', status: h.migration.status });
    await openMigrationDrawer(container);
    let rejectEnv!: (cause: unknown) => void;
    h.listEnvironmentVariables.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectEnv = reject;
        }),
    );
    await emitMigrationEvent({
      kind: 'secret_imported',
      targetKey: 'LATE_KEY',
      graphId: 'g2',
    });
    await emitMigrationEvent({
      kind: 'channel_changed',
      status: h.status({ enabled: false, createdAt: null, connected: false }),
    });
    await act(async () => {
      rejectEnv(new Error('late failure'));
    });
    await flush();
    expect(container.querySelector('[data-migration-secrets-warning="true"]')).toBeNull();

    // Unmount while a metadata call is still pending is also inert.
    let resolveEnvOnUnmount!: (value: { variables: EnvironmentVariableMeta[] }) => void;
    h.listEnvironmentVariables.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveEnvOnUnmount = resolve;
        }),
    );
    await emitMigrationEvent({
      kind: 'channel_changed',
      status: h.status({
        enabled: true,
        allowedGraphIds: ['g2'],
        migratedWorkflows: [summary('g2', '第二工作流')],
      }),
    });
    expect(typeof resolveEnvOnUnmount).toBe('function');
    const listenersBefore = h.migration.eventListeners.length;
    expect(listenersBefore).toBe(1);
    const root = roots.pop()!;
    await act(async () => {
      root.unmount();
    });
    expect(h.migration.eventListeners).toHaveLength(0);
    expect(h.migration.deepLinkListeners).toHaveLength(0);
    await act(async () => {
      resolveEnvOnUnmount({ variables: [migrationSecretMeta({ key: 'AFTER_UNMOUNT' })] });
    });
    await flush();
  });

  it('reopening an already-enabled channel without the in-memory guide prompts to restart and never persists the token', async () => {
    installDesktopBridge();
    h.migration.status = h.status({ enabled: true });
    const container = await mountApp();
    await openMigrationDrawer(container);
    const copyButton = container.querySelector<HTMLButtonElement>(
      '[data-migration-copy-guide="primary"]',
    );
    expect(copyButton).not.toBeNull();
    await click(copyButton);
    expect(container.textContent).toContain('暂无导入指导可复制');
    expect(window.sessionStorage.length).toBe(0);
    expect(window.localStorage.length).toBe(0);
  });

  it('a delayed draft_updated GET does not overwrite a shared-settings edit made while it is in flight', async () => {
    installDesktopBridge();
    h.migration.status = h.status({ enabled: true });
    const container = await mountApp();
    h.resetMocks();
    vi.useFakeTimers();

    let resolveGet!: (value: DraftPayload) => void;
    h.getWorkbench.mockImplementationOnce(
      () =>
        new Promise<DraftPayload>((resolve) => {
          resolveGet = resolve;
        }),
    );
    setDraft('g1', { name: '外部助手新版本', withPositions: true });
    await emitMigrationEvent({
      kind: 'draft_updated',
      graphId: 'g1',
      workflow: summary('g1', '外部助手新版本'),
    });
    await flush(20);
    expect(h.getWorkbench).toHaveBeenCalledWith('g1');
    expect(typeof resolveGet).toBe('function');

    await editSharedSettings({
      ...h.emptyBoard(),
      contentHash: 'local-during-get',
      entries: { note: 'keep-local' },
    });
    expect(
      (h.sharedSettingsProps.current?.['blackboard'] as BlackboardSnapshot).entries,
    ).toMatchObject({ note: 'keep-local' });

    const remote = h.drafts.get('g1')!;
    await act(async () => {
      resolveGet({
        graph: remote.graph,
        blackboard: remote.blackboard,
        positions: remote.positions,
        revision: remote.revision,
        canUndo: false,
        canRedo: false,
      });
    });
    await flush();
    expect(
      (h.canvasProps.current?.['graph'] as GraphIR).nodes.find((n) => n.id === 'document')?.label,
    ).not.toBe('外部助手新版本');
    expect(
      (h.sharedSettingsProps.current?.['blackboard'] as BlackboardSnapshot).entries,
    ).toMatchObject({ note: 'keep-local' });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(900);
    });
    expect(h.mutateWorkbench).not.toHaveBeenCalled();
    expect(h.saveWorkbench).not.toHaveBeenCalled();
    expect(container.querySelector('[data-migration-draft-notice="true"]')).not.toBeNull();
  });

  it('a delayed auto-tidy save does not replace a local shared-settings edit made while the save is in flight', async () => {
    installDesktopBridge();
    h.migration.status = h.status({ enabled: true });
    const container = await mountApp();
    h.resetMocks();

    let resolveSave!: (value: { revision: number; blackboard: BlackboardSnapshot; canRedo: boolean }) => void;
    h.saveWorkbench.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveSave = resolve;
        }),
    );
    setDraft('g1', { name: '外部助手新版本', withPositions: false });
    await emitMigrationEvent({
      kind: 'draft_updated',
      graphId: 'g1',
      workflow: summary('g1', '外部助手新版本'),
    });
    await flush(30);
    expect(h.saveWorkbench).toHaveBeenCalledTimes(1);
    expect(typeof resolveSave).toBe('function');

    await editSharedSettings({
      ...h.emptyBoard(),
      contentHash: 'local-during-save',
      entries: { note: 'keep-during-save' },
    });
    const remote = h.drafts.get('g1')!;
    await act(async () => {
      resolveSave({
        revision: remote.revision + 1,
        blackboard: remote.blackboard,
        canRedo: false,
      });
    });
    await flush();
    expect(
      (h.canvasProps.current?.['graph'] as GraphIR).nodes.find((n) => n.id === 'document')?.label,
    ).not.toBe('外部助手新版本');
    expect(
      (h.sharedSettingsProps.current?.['blackboard'] as BlackboardSnapshot).entries,
    ).toMatchObject({ note: 'keep-during-save' });
    expect(container.querySelector('[data-migration-draft-notice="true"]')).not.toBeNull();
  });

  it('a 409 reload started before a draft_updated event does not overwrite the paused local draft', async () => {
    installDesktopBridge();
    h.migration.status = h.status({ enabled: true });
    const container = await mountApp();
    h.resetMocks();
    vi.useFakeTimers();

    let rejectSave!: (cause: unknown) => void;
    h.saveWorkbench.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectSave = reject;
        }),
    );
    let resolveGet!: (value: DraftPayload) => void;
    h.getWorkbench.mockImplementationOnce(
      () =>
        new Promise<DraftPayload>((resolve) => {
          resolveGet = resolve;
        }),
    );
    const onPositionsChange = h.canvasProps.current?.['onPositionsChange'] as
      | ((positions: Record<string, { x: number; y: number }>) => void)
      | undefined;
    await act(async () => {
      onPositionsChange?.({ ...STARTER_POSITIONS, brief: { x: 75, y: 190 } });
      await vi.advanceTimersByTimeAsync(520);
    });
    await flush(4);
    expect(h.saveWorkbench).toHaveBeenCalledTimes(1);

    await act(async () => {
      rejectSave(new ApiRequestError(409, { error: '版本冲突' }));
    });
    await flush();
    expect(h.getWorkbench).toHaveBeenCalledWith('g1');
    expect(typeof resolveGet).toBe('function');

    setDraft('g1', { name: '外部助手事件覆盖', withPositions: true });
    await emitMigrationEvent({
      kind: 'draft_updated',
      graphId: 'g1',
      workflow: summary('g1', '外部助手事件覆盖'),
    });
    const remote = h.drafts.get('g1')!;
    await act(async () => {
      resolveGet({
        graph: remote.graph,
        blackboard: remote.blackboard,
        positions: remote.positions,
        revision: remote.revision,
        canUndo: false,
        canRedo: false,
      });
    });
    await flush();

    expect(
      (h.canvasProps.current?.['graph'] as GraphIR).nodes.find((n) => n.id === 'document')?.label,
    ).not.toBe('外部助手事件覆盖');
    const positions = h.canvasProps.current?.['positions'] as
      | Record<string, { x: number; y: number }>
      | undefined;
    expect(positions?.brief?.x).toBe(75);
    expect(container.querySelector('[data-migration-draft-notice="true"]')).not.toBeNull();
  });

  it('closing the conflict notice keeps a persistent compact pause/refresh entry, and editing resumes after refresh', async () => {
    installDesktopBridge();
    h.migration.status = h.status({ enabled: true });
    const container = await mountApp();
    h.resetMocks();
    vi.useFakeTimers();

    await editSharedSettings({
      ...h.emptyBoard(),
      contentHash: 'local-before',
      entries: { note: 'before' },
    });
    setDraft('g1', { name: '外部助手刷新后', withPositions: true });
    await emitMigrationEvent({
      kind: 'draft_updated',
      graphId: 'g1',
      workflow: summary('g1', '外部助手刷新后'),
    });
    const notice = container.querySelector<HTMLElement>('[data-migration-draft-notice="true"]');
    expect(notice).not.toBeNull();
    await click(notice!.querySelector<HTMLButtonElement>('button[aria-label="关闭"]'));
    const compact = container.querySelector<HTMLElement>('[data-migration-draft-notice="true"]');
    expect(compact).not.toBeNull();
    expect(compact?.dataset['collapsed']).toBe('true');
    expect(compact?.textContent).toContain('本地改动已暂停自动保存');
    expect(compact?.querySelector('[data-migration-refresh-draft="true"]')).not.toBeNull();

    await editSharedSettings({
      ...h.emptyBoard(),
      contentHash: 'local-after-close',
      entries: { note: 'after-close' },
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(900);
    });
    expect(h.mutateWorkbench).not.toHaveBeenCalled();
    expect(h.saveWorkbench).not.toHaveBeenCalled();
    expect(container.querySelector('[data-migration-draft-notice="true"]')).not.toBeNull();

    await click(compact!.querySelector<HTMLButtonElement>('[data-migration-refresh-draft="true"]'));
    expect(container.querySelector('[data-migration-draft-notice="true"]')).toBeNull();
    expect(
      (h.canvasProps.current?.['graph'] as GraphIR).nodes.find((n) => n.id === 'document')?.label,
    ).toBe('外部助手刷新后');
    await editSharedSettings({
      ...h.emptyBoard(),
      contentHash: 'local-after-refresh',
      entries: { note: 'after-refresh' },
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(900);
    });
    expect(h.mutateWorkbench).toHaveBeenCalledTimes(1);
  });

  it('interleaved draft_updated events for another graph do not cancel the active graph reload', async () => {
    installDesktopBridge();
    h.migration.status = h.status({
      enabled: true,
      allowedGraphIds: ['g1', 'g2'],
      migratedWorkflows: [summary('g1', '主工作流'), summary('g2', '第二工作流')],
    });
    h.workflows.list = [h.workflow('g1', '主工作流'), h.workflow('g2', '第二工作流')];
    const container = await mountApp();
    h.resetMocks();

    setDraft('g2', { name: '外部助手更新 g2', withPositions: true });
    setDraft('g1', { name: '外部助手更新 g1', withPositions: true });
    let resolveWorkflows!: (value: { workflows: WorkflowSummary[]; activeGraphId: string }) => void;
    h.listWorkflows.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveWorkflows = resolve;
        }),
    );
    await emitMigrationEvent({
      kind: 'draft_updated',
      graphId: 'g2',
      workflow: summary('g2', '第二工作流'),
    });
    await emitMigrationEvent({
      kind: 'draft_updated',
      graphId: 'g1',
      workflow: summary('g1', '主工作流'),
    });
    expect(
      (h.canvasProps.current?.['graph'] as GraphIR).nodes.find((n) => n.id === 'document')?.label,
    ).toBe('外部助手更新 g1');
    expect(h.getWorkbench).toHaveBeenCalledWith('g1');
    expect(h.getWorkbench).not.toHaveBeenCalledWith('g2');

    await act(async () => {
      resolveWorkflows({ workflows: h.workflows.list, activeGraphId: 'g1' });
    });
    await flush();
    expect(new URLSearchParams(window.location.search).get('graph')).toBe('g1');
    expect(
      (h.canvasProps.current?.['graph'] as GraphIR).nodes.find((n) => n.id === 'document')?.label,
    ).toBe('外部助手更新 g1');
  });

  it('closing the channel during an unresolved dirty conflict keeps the notice, pause, and manual refresh', async () => {
    installDesktopBridge();
    h.migration.status = h.status({ enabled: true });
    const container = await mountApp();
    h.resetMocks();
    vi.useFakeTimers();

    await editSharedSettings({
      ...h.emptyBoard(),
      contentHash: 'local-channel-close',
      entries: { note: 'local' },
    });
    setDraft('g1', { name: '外部助手最新版本', withPositions: true });
    await emitMigrationEvent({
      kind: 'draft_updated',
      graphId: 'g1',
      workflow: summary('g1', '外部助手最新版本'),
    });
    expect(container.querySelector('[data-migration-draft-notice="true"]')).not.toBeNull();
    await emitMigrationEvent({
      kind: 'channel_changed',
      status: h.status({ enabled: false, createdAt: null, connected: false }),
    });
    expect(container.querySelector('[data-migration-draft-notice="true"]')).not.toBeNull();
    expect(
      (h.sharedSettingsProps.current?.['blackboard'] as BlackboardSnapshot).entries,
    ).toMatchObject({ note: 'local' });
    await editSharedSettings({
      ...h.emptyBoard(),
      contentHash: 'local-while-disabled',
      entries: { note: 'still-local' },
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(900);
    });
    expect(h.mutateWorkbench).not.toHaveBeenCalled();
    expect(h.saveWorkbench).not.toHaveBeenCalled();

    await click(container.querySelector<HTMLButtonElement>('[data-migration-refresh-draft="true"]'));
    expect(container.querySelector('[data-migration-draft-notice="true"]')).toBeNull();
    expect(
      (h.canvasProps.current?.['graph'] as GraphIR).nodes.find((n) => n.id === 'document')?.label,
    ).toBe('外部助手最新版本');
  });

  it('stopping the channel from the drawer keeps an unresolved dirty conflict notice and refresh entry', async () => {
    installDesktopBridge();
    h.migration.status = h.status({
      enabled: true,
      allowedGraphIds: ['g1'],
      migratedWorkflows: [summary('g1', '主工作流')],
    });
    const container = await mountApp();
    await openMigrationDrawer(container);
    h.resetMocks();
    vi.useFakeTimers();

    await editSharedSettings({
      ...h.emptyBoard(),
      contentHash: 'local-before-stop',
      entries: { note: 'before-stop' },
    });
    setDraft('g1', { name: '外部助手停通道后', withPositions: true });
    await emitMigrationEvent({
      kind: 'draft_updated',
      graphId: 'g1',
      workflow: summary('g1', '外部助手停通道后'),
    });
    expect(container.querySelector('[data-migration-draft-notice="true"]')).not.toBeNull();
    await click(container.querySelector<HTMLButtonElement>('[data-migration-stop-channel="true"]'));
    expect(container.querySelector('[data-migration-draft-notice="true"]')).not.toBeNull();
    expect(
      (h.sharedSettingsProps.current?.['blackboard'] as BlackboardSnapshot).entries,
    ).toMatchObject({ note: 'before-stop' });
    await click(container.querySelector<HTMLButtonElement>('[data-migration-refresh-draft="true"]'));
    expect(container.querySelector('[data-migration-draft-notice="true"]')).toBeNull();
    expect(
      (h.canvasProps.current?.['graph'] as GraphIR).nodes.find((n) => n.id === 'document')?.label,
    ).toBe('外部助手停通道后');
  });

  it('keeps a suspended browser_login pending approval on plain Web too', async () => {
    Reflect.deleteProperty(window, 'secondloopDesktop');
    h.listPendingApprovals.mockResolvedValue({
      approvals: [
        {
          runId: 'run-web-login',
          nodeId: 'document',
          artifactNodeId: 'document',
          attempt: 1,
          checkpointKind: 'browser_login',
          checkpointId: 'cp-web-login',
          browserSessionId: 'sess-web-login',
          suspended: true,
        },
      ],
    });
    await mountApp();
    await flush();
    expect(h.browserLoginProps.current?.['suspended']).toBe(true);
    expect(h.browserLoginProps.current?.['runId']).toBe('run-web-login');
    h.listPendingApprovals.mockImplementation(async () => ({ approvals: [] }));
  });

  it('rejecting getWorkbench restores the previous graph and URL for migration and normal switches', async () => {
    installDesktopBridge();
    h.migration.status = h.status({
      enabled: true,
      allowedGraphIds: ['g1', 'g2'],
      migratedWorkflows: [summary('g1', '主工作流'), summary('g2', '第二工作流')],
    });
    h.workflows.list = [h.workflow('g1', '主工作流'), h.workflow('g2', '第二工作流')];
    const container = await mountApp();
    const beforeUrl = window.location.href;
    h.resetMocks();
    setDraft('g2', { name: '第二工作流内容', withPositions: true });

    h.getWorkbench.mockImplementationOnce(async () => {
      throw new Error('offline g2');
    });
    await emitMigrationEvent({
      kind: 'workflow_created',
      graphId: 'g2',
      workflow: summary('g2', '第二工作流'),
    });
    expect(window.location.href).toBe(beforeUrl);
    expect((h.canvasProps.current?.['graph'] as GraphIR).graphId).toBe('g1');
    expect(h.saveWorkbench).not.toHaveBeenCalled();
    expect(h.mutateWorkbench).not.toHaveBeenCalled();

    h.getWorkbench.mockImplementationOnce(async () => {
      throw new Error('offline menu');
    });
    await openWorkflowMenu(container);
    const item = Array.from(container.querySelectorAll('button')).find((button) =>
      (button.textContent ?? '').includes('第二工作流'),
    );
    await click(item);
    expect(window.location.href).toBe(beforeUrl);
    expect((h.canvasProps.current?.['graph'] as GraphIR).graphId).toBe('g1');
    expect(h.saveWorkbench).not.toHaveBeenCalled();
    expect(h.mutateWorkbench).not.toHaveBeenCalled();
  });

  it('manual graph switch invalidates a notification whose pending fetch is still in flight', async () => {
    installDesktopBridge();
    h.migration.status = h.status({
      enabled: true,
      allowedGraphIds: ['g1', 'g2'],
      migratedWorkflows: [summary('g1', '主工作流'), summary('g2', '第二工作流')],
    });
    h.workflows.list = [h.workflow('g1', '主工作流'), h.workflow('g2', '第二工作流')];
    const container = await mountApp();
    h.resetMocks();

    setDraft('g2', { withPositions: true });
    let resolvePendingGraph!: (value: { approvals: unknown[] }) => void;
    h.listPendingApprovals.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolvePendingGraph = resolve;
        }),
    );
    await emitDeepLink({
      graphId: 'g1',
      runId: 'run-77',
      nodeId: 'document',
      checkpointKind: 'browser_login',
      browserSessionId: 'sess-77',
    });
    expect(typeof resolvePendingGraph).toBe('function');
    await openWorkflowMenu(container);
    const g2Item = Array.from(container.querySelectorAll('button')).find((button) =>
      (button.textContent ?? '').includes('第二工作流'),
    );
    await click(g2Item);
    expect(new URLSearchParams(window.location.search).get('graph')).toBe('g2');
    await act(async () => {
      resolvePendingGraph({
        approvals: [
          {
            runId: 'run-77',
            nodeId: 'document',
            artifactNodeId: 'document',
            attempt: 1,
            checkpointKind: 'browser_login',
            checkpointId: 'cp-77',
            browserSessionId: 'sess-77',
          },
        ],
      });
    });
    await flush();
    expect(h.browserLoginProps.current).toBeNull();
    expect(new URLSearchParams(window.location.search).get('graph')).toBe('g2');
    h.listPendingApprovals.mockImplementation(async () => ({ approvals: [] }));
  });

  it('manual run switch invalidates a notification whose pending fetch is still in flight', async () => {
    installDesktopBridge();
    h.migration.status = h.status({ enabled: true });
    h.listRuns.mockResolvedValue({
      runs: [
        {
          runId: 'run-88',
          graphId: 'g1',
          status: 'succeeded',
          runNumber: 1,
          createdAt: h.nowIso(),
          updatedAt: h.nowIso(),
          statusLabel: '成功',
          entrySummary: '',
          pendingApprovals: 0,
        },
      ],
    } as never);
    const container = await mountApp();
    h.resetMocks();
    h.getRun.mockImplementation(async (runId: string) => {
      if (runId === 'run-88') {
        return {
          runId: 'run-88',
          workspaceId: 'ws',
          graphId: 'g1',
          graphVersion: 1,
          runNumber: 1,
          status: 'succeeded',
          createdAt: h.nowIso(),
          updatedAt: h.nowIso(),
          nodes: [],
          lastSeq: 0,
        } as never;
      }
      throw new Error('run skipped');
    });
    h.getRunGraph.mockImplementation(async (runId: string) => {
      if (runId === 'run-88') {
        return { graphId: 'g1', graphVersion: 1, graph: h.emptyGraph('g1') } as never;
      }
      throw new Error('run graph skipped');
    });
    let resolvePendingRun!: (value: { approvals: unknown[] }) => void;
    h.listPendingApprovals.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolvePendingRun = resolve;
        }),
    );
    await emitDeepLink({
      graphId: 'g1',
      runId: 'run-78',
      nodeId: 'document',
      checkpointKind: 'browser_login',
      browserSessionId: 'sess-78',
    });
    expect(typeof resolvePendingRun).toBe('function');
    const runTrigger = container.querySelector<HTMLButtonElement>('[data-run-menu-trigger="true"]');
    await click(runTrigger);
    const runButton = Array.from(container.querySelectorAll('button')).find((button) =>
      (button.textContent ?? '').includes('第 1 次'),
    );
    await click(runButton);
    await flush();
    expect(new URLSearchParams(window.location.search).get('run')).toBe('run-88');
    await act(async () => {
      resolvePendingRun({
        approvals: [
          {
            runId: 'run-78',
            nodeId: 'document',
            artifactNodeId: 'document',
            attempt: 1,
            checkpointKind: 'browser_login',
            checkpointId: 'cp-78',
            browserSessionId: 'sess-78',
          },
        ],
      });
    });
    await flush();
    expect(h.browserLoginProps.current).toBeNull();
    h.listPendingApprovals.mockImplementation(async () => ({ approvals: [] }));
  });

  it('keeps a legitimate suspended browser_login todo while hiding suspended non-login interruptions', async () => {
    installDesktopBridge();
    h.migration.status = h.status({ enabled: true });
    h.listPendingApprovals.mockResolvedValue({
      approvals: [
        {
          runId: 'run-login',
          nodeId: 'document',
          artifactNodeId: 'document',
          attempt: 1,
          checkpointKind: 'browser_login',
          checkpointId: 'cp-login',
          browserSessionId: 'sess-login',
          profileKey: 'profile-login',
          suspended: true,
        },
        {
          runId: 'run-net',
          nodeId: 'format',
          artifactNodeId: 'format',
          attempt: 1,
          checkpointKind: 'local_network_access',
          checkpointId: 'cp-net',
          suspended: true,
        },
      ],
    });
    await mountApp();
    await flush();
    expect(h.browserLoginProps.current?.['suspended']).toBe(true);
    expect(h.browserLoginProps.current?.['runId']).toBe('run-login');
    h.listPendingApprovals.mockImplementation(async () => ({ approvals: [] }));
  });

  it('excludes historical or externally referenced pending secrets without a matching session graph', async () => {
    installDesktopBridge();
    h.migration.status = h.status({
      enabled: true,
      createdAt: '2026-01-01T00:00:00.000Z',
      allowedGraphIds: ['g1'],
      migratedWorkflows: [summary('g1', '主工作流')],
    });
    h.env.variables = [
      migrationSecretMeta({
        key: 'OLD_NO_GRAPH',
        updatedBy: { type: 'agent', actorId: 'migration-channel' },
        updatedAt: '2025-12-31T00:00:00.000Z',
        referencedWorkflows: [],
      }),
      migrationSecretMeta({
        key: 'OLD_EXTERNAL_REF',
        updatedBy: { type: 'agent', actorId: 'migration-channel' },
        updatedAt: h.nowIso(),
        referencedWorkflows: [{ id: 'g-other', name: '别的流程' }],
      }),
      migrationSecretMeta({
        key: 'CURRENT_NO_GRAPH',
        updatedBy: { type: 'agent', actorId: 'migration-channel' },
        updatedAt: h.nowIso(),
        referencedWorkflows: [],
      }),
    ];
    const container = await mountApp();
    await openMigrationDrawer(container);
    expect(container.querySelector('[data-migration-secret-row="OLD_NO_GRAPH"]')).toBeNull();
    expect(container.querySelector('[data-migration-secret-row="OLD_EXTERNAL_REF"]')).toBeNull();
    expect(container.querySelector('[data-migration-secret-row="CURRENT_NO_GRAPH"]')).not.toBeNull();
  });

  it('submits the matching graphId for multi-reference secrets and lets fresh pending metadata override importedKeys', async () => {
    installDesktopBridge();
    h.migration.status = h.status({
      enabled: true,
      allowedGraphIds: ['g1'],
      migratedWorkflows: [summary('g1', '主工作流')],
    });
    h.env.variables = [
      migrationSecretMeta({
        key: 'MULTI_REF',
        referencedWorkflows: [
          { id: 'g-other', name: '别的流程' },
          { id: 'g1', name: '主工作流' },
        ],
      }),
    ];
    const container = await mountApp();
    await openMigrationDrawer(container);
    const input = container.querySelector<HTMLInputElement>('input[type="password"]')!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      setter?.call(input, 'sk-multi-ref');
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
      );
    });
    await flush();
    expect(h.updateEnvironmentVariable).toHaveBeenCalledWith('MULTI_REF', {
      value: 'sk-multi-ref',
      status: 'ready',
      expectedVersion: 1,
      description: '用于调用小红书接口',
      workflowId: 'g1',
    });

    h.env.variables = [
      migrationSecretMeta({ key: 'LATE_KEY', status: 'pending', filled: false, version: 1 }),
    ];
    h.listRuns.mockClear();
    await emitMigrationEvent({
      kind: 'secret_imported',
      targetKey: 'LATE_KEY',
      graphId: 'g1',
    });
    await flush();
    expect(container.querySelector('[data-migration-secret-row="LATE_KEY"]')).not.toBeNull();
    expect(container.querySelector('[data-migration-secret-ready="LATE_KEY"]')).toBeNull();
    expect(h.listRuns).toHaveBeenCalledWith({ graphId: 'g1' });
  });

  it('serializes the 2s secret poll so a slow 2.5s response is applied instead of invalidated', async () => {
    installDesktopBridge();
    h.migration.status = h.status({
      enabled: true,
      allowedGraphIds: ['g1'],
      migratedWorkflows: [summary('g1', '主工作流')],
    });
    const container = await mountApp();
    vi.useFakeTimers();
    await openMigrationDrawer(container);
    h.resetMocks();
    h.env.variables = [migrationSecretMeta()];

    let resolveEnv!: (value: { variables: EnvironmentVariableMeta[] }) => void;
    h.listEnvironmentVariables.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveEnv = resolve;
        }),
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    await flush();
    expect(h.listEnvironmentVariables).toHaveBeenCalledTimes(1);
    expect(typeof resolveEnv).toBe('function');

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    await flush();
    expect(h.listEnvironmentVariables).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveEnv({ variables: [migrationSecretMeta()] });
    });
    await flush();
    expect(container.querySelector('[data-migration-secret-row="XHS_API_TOKEN"]')).not.toBeNull();
    expect(h.listEnvironmentVariables).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    await flush();
    expect(h.listEnvironmentVariables).toHaveBeenCalledTimes(2);
  });

  it('opens Live Watch for a challenge deep link with a browser session', async () => {
    installDesktopBridge();
    h.migration.status = h.status({ enabled: true });
    const container = await mountApp();
    h.resetMocks();
    h.listPendingApprovals.mockResolvedValue({ approvals: [] });
    await emitDeepLink({
      graphId: 'g1',
      runId: 'run-challenge',
      nodeId: 'document',
      checkpointKind: 'challenge',
      browserSessionId: 'sess-challenge',
    });
    expect(container.querySelector('[data-live-watch="true"]')).not.toBeNull();
    expect(h.liveWatchProps.current?.['sessionId']).toBe('sess-challenge');
  });

  it('unmounting during a pending migration switch prevents stale layout writes and URL rollback', async () => {
    installDesktopBridge();
    h.migration.status = h.status({
      enabled: true,
      allowedGraphIds: ['g1', 'g2'],
      migratedWorkflows: [summary('g1', '主工作流'), summary('g2', '第二工作流')],
    });
    h.workflows.list = [h.workflow('g1', '主工作流'), h.workflow('g2', '第二工作流')];
    await mountApp();
    h.resetMocks();
    setDraft('g2', { name: '过期布局', withPositions: false });

    let resolveGet!: (value: DraftPayload) => void;
    h.getWorkbench.mockImplementationOnce(
      () =>
        new Promise<DraftPayload>((resolve) => {
          resolveGet = resolve;
        }),
    );
    await act(async () => {
      for (const listener of [...h.migration.eventListeners]) {
        listener({
          kind: 'workflow_created',
          graphId: 'g2',
          workflow: summary('g2', '第二工作流'),
        });
      }
    });
    await flush(20);
    expect(h.getWorkbench).toHaveBeenCalledWith('g2');
    expect(typeof resolveGet).toBe('function');
    const root = roots.pop()!;
    await act(async () => {
      root.unmount();
    });
    const urlAfterUnmount = window.location.href;
    const remote = h.drafts.get('g2')!;
    await act(async () => {
      resolveGet({
        graph: remote.graph,
        blackboard: remote.blackboard,
        positions: remote.positions,
        revision: remote.revision,
        canUndo: false,
        canRedo: false,
      });
    });
    await flush();
    expect(window.location.href).toBe(urlAfterUnmount);
    expect(h.saveWorkbench).not.toHaveBeenCalled();
    expect(h.mutateWorkbench).not.toHaveBeenCalled();
  });

  it('rejecting a pending migration switch after unmount does not roll the URL back', async () => {
    installDesktopBridge();
    h.migration.status = h.status({
      enabled: true,
      allowedGraphIds: ['g1', 'g2'],
      migratedWorkflows: [summary('g1', '主工作流'), summary('g2', '第二工作流')],
    });
    h.workflows.list = [h.workflow('g1', '主工作流'), h.workflow('g2', '第二工作流')];
    await mountApp();
    h.resetMocks();

    let rejectGet!: (cause: unknown) => void;
    h.getWorkbench.mockImplementationOnce(
      () =>
        new Promise<DraftPayload>((_resolve, reject) => {
          rejectGet = reject;
        }),
    );
    await act(async () => {
      for (const listener of [...h.migration.eventListeners]) {
        listener({
          kind: 'workflow_created',
          graphId: 'g2',
          workflow: summary('g2', '第二工作流'),
        });
      }
    });
    await flush(20);
    expect(h.getWorkbench).toHaveBeenCalledWith('g2');
    expect(typeof rejectGet).toBe('function');
    const root = roots.pop()!;
    await act(async () => {
      root.unmount();
    });
    const urlAfterUnmount = window.location.href;
    await act(async () => {
      rejectGet(new Error('offline after unmount'));
    });
    await flush();
    expect(window.location.href).toBe(urlAfterUnmount);
    expect(h.saveWorkbench).not.toHaveBeenCalled();
  });

  it('normal switch rollback keeps the current graph revision instead of an older hook loadedRevision', async () => {
    installDesktopBridge();
    h.migration.status = h.status({ enabled: false, createdAt: null, connected: false });
    h.workflows.list = [
      h.workflow('g1', '阶段 A', 3),
      h.workflow('g2', '阶段 B', 3),
      h.workflow('g3', '阶段 C', 3),
    ];
    setDraft('g1', { name: '阶段 A', withPositions: true });
    h.drafts.get('g1')!.revision = 40;
    setDraft('g2', { name: '阶段 B', withPositions: true });
    h.drafts.get('g2')!.revision = 3;
    setDraft('g3', { name: '阶段 C', withPositions: true });
    const container = await mountApp();
    h.resetMocks();

    await openWorkflowMenu(container);
    await click(
      Array.from(container.querySelectorAll('button')).find((button) =>
        (button.textContent ?? '').includes('阶段 B'),
      ),
    );
    expect((h.canvasProps.current?.['graph'] as GraphIR).graphId).toBe('g2');

    h.getWorkbench.mockImplementationOnce(async () => {
      throw new Error('offline C');
    });
    await openWorkflowMenu(container);
    await click(
      Array.from(container.querySelectorAll('button')).find((button) =>
        (button.textContent ?? '').includes('阶段 C'),
      ),
    );
    expect((h.canvasProps.current?.['graph'] as GraphIR).graphId).toBe('g2');
    expect(new URLSearchParams(window.location.search).get('graph')).toBe('g2');
    expect(h.saveWorkbench).not.toHaveBeenCalled();

    vi.useFakeTimers();
    const onPositionsChange = h.canvasProps.current?.['onPositionsChange'] as
      | ((positions: Record<string, { x: number; y: number }>) => void)
      | undefined;
    await act(async () => {
      onPositionsChange?.({ ...STARTER_POSITIONS, brief: { x: 88, y: 190 } });
      await vi.advanceTimersByTimeAsync(520);
    });
    await flush(4);
    expect(h.saveWorkbench).toHaveBeenCalledTimes(1);
    expect(h.saveWorkbench.mock.calls[0]?.[0]?.['baseRevision']).toBe(3);
    expect(h.saveWorkbench.mock.calls[0]?.[0]?.['graphId']).toBe('g2');
  });

  it('migration switch rollback keeps graph revision 3, reports the failure, and writes with revision 3', async () => {
    installDesktopBridge();
    h.migration.status = h.status({
      enabled: true,
      allowedGraphIds: ['g2', 'g3'],
      migratedWorkflows: [summary('g2', '阶段 B'), summary('g3', '阶段 C')],
    });
    h.workflows.list = [
      h.workflow('g1', '阶段 A', 3),
      h.workflow('g2', '阶段 B', 3),
      h.workflow('g3', '阶段 C', 3),
    ];
    setDraft('g1', { name: '阶段 A', withPositions: true });
    h.drafts.get('g1')!.revision = 40;
    setDraft('g2', { name: '阶段 B', withPositions: true });
    h.drafts.get('g2')!.revision = 3;
    setDraft('g3', { name: '阶段 C', withPositions: true });
    const container = await mountApp();
    h.resetMocks();

    await emitMigrationEvent({
      kind: 'workflow_created',
      graphId: 'g2',
      workflow: summary('g2', '阶段 B'),
    });
    expect((h.canvasProps.current?.['graph'] as GraphIR).graphId).toBe('g2');

    h.getWorkbench.mockImplementationOnce(async () => {
      throw new Error('offline migration C');
    });
    await emitMigrationEvent({
      kind: 'workflow_created',
      graphId: 'g3',
      workflow: summary('g3', '阶段 C'),
    });
    expect((h.canvasProps.current?.['graph'] as GraphIR).graphId).toBe('g2');
    expect(new URLSearchParams(window.location.search).get('graph')).toBe('g2');
    expect(container.textContent).toContain('offline migration C');

    vi.useFakeTimers();
    await editSharedSettings({
      ...h.emptyBoard(),
      contentHash: 'local-after-rollback',
      entries: { note: 'keep-revision-3' },
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(900);
    });
    expect(h.mutateWorkbench).toHaveBeenCalledTimes(1);
    expect(h.mutateWorkbench.mock.calls[0]?.[0]?.['baseRevision']).toBe(3);
    expect(h.mutateWorkbench.mock.calls[0]?.[0]?.['graphId']).toBe('g2');
  });

  it('a draft_updated sync in flight pauses on first local edit and a competing 409 reload cannot overwrite it', async () => {
    installDesktopBridge();
    h.migration.status = h.status({ enabled: true });
    const container = await mountApp();
    h.resetMocks();
    vi.useFakeTimers();

    // An already-in-flight structural write started while the draft was clean will later 409.
    h.mutateWorkbench.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          setTimeout(() => reject(new ApiRequestError(409, { error: '版本冲突' })), 650);
        }),
    );
    const onConnectEdge = h.canvasProps.current?.['onConnectEdge'] as
      | ((source: string, target: string, slot: string, fanout: string) => void)
      | undefined;
    await act(async () => {
      onConnectEdge?.('document', 'brief', 'document', 'whole');
    });
    await flush(4);
    expect(h.mutateWorkbench).toHaveBeenCalledTimes(1);

    let resolveSync!: (value: DraftPayload) => void;
    let resolveConflict!: (value: DraftPayload) => void;
    setDraft('g1', { name: '外部助手新版本', withPositions: true });
    const remote = h.drafts.get('g1')!;
    h.getWorkbench.mockImplementationOnce(
      () =>
        new Promise<DraftPayload>((resolve) => {
          resolveSync = resolve;
        }),
    );
    await emitMigrationEvent({
      kind: 'draft_updated',
      graphId: 'g1',
      workflow: summary('g1', '外部助手新版本'),
    });
    expect(h.getWorkbench).toHaveBeenCalledWith('g1');
    expect(typeof resolveSync).toBe('function');

    await editSharedSettings({
      ...h.emptyBoard(),
      contentHash: 'local-during-sync',
      entries: { note: 'keep-local' },
    });
    expect(
      (h.sharedSettingsProps.current?.['blackboard'] as BlackboardSnapshot).entries,
    ).toMatchObject({ note: 'keep-local' });
    expect(container.querySelector('[data-migration-draft-notice="true"]')).not.toBeNull();

    h.getWorkbench.mockImplementationOnce(
      () =>
        new Promise<DraftPayload>((resolve) => {
          resolveConflict = resolve;
        }),
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(700);
    });
    await flush(4);
    expect(h.getWorkbench).toHaveBeenCalledTimes(2);
    expect(typeof resolveConflict).toBe('function');

    const remotePayload = (revision: number): DraftPayload => ({
      graph: remote.graph,
      blackboard: remote.blackboard,
      positions: remote.positions,
      revision,
      canUndo: false,
      canRedo: false,
    });
    await act(async () => {
      resolveConflict(remotePayload(2));
    });
    await flush();
    expect(
      (h.sharedSettingsProps.current?.['blackboard'] as BlackboardSnapshot).entries,
    ).toMatchObject({ note: 'keep-local' });
    expect(container.querySelector('[data-migration-draft-notice="true"]')).not.toBeNull();

    await act(async () => {
      resolveSync(remotePayload(2));
    });
    await flush();
    expect(
      (h.sharedSettingsProps.current?.['blackboard'] as BlackboardSnapshot).entries,
    ).toMatchObject({ note: 'keep-local' });
    expect(container.querySelector('[data-migration-draft-notice="true"]')).not.toBeNull();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(900);
    });
    expect(h.mutateWorkbench).toHaveBeenCalledTimes(1);
    expect(h.saveWorkbench).not.toHaveBeenCalled();
  });

  it('normal switch loading makes shared settings read-only, rejects writes, and restores editability after rollback', async () => {
    installDesktopBridge();
    h.workflows.list = [h.workflow('g1', '阶段 A', 3), h.workflow('g2', '阶段 B', 3)];
    const container = await mountApp();
    h.resetMocks();
    vi.useFakeTimers();
    setDraft('g2', { name: '阶段 B', withPositions: true });

    let rejectSwitch!: (cause: unknown) => void;
    h.getWorkbench.mockImplementationOnce(
      () =>
        new Promise<DraftPayload>((_resolve, reject) => {
          rejectSwitch = reject;
        }),
    );
    await openWorkflowMenu(container);
    await click(
      Array.from(container.querySelectorAll('button')).find((button) =>
        (button.textContent ?? '').includes('阶段 B'),
      ),
    );
    expect(h.getWorkbench).toHaveBeenCalledWith('g2');
    expect(h.sharedSettingsProps.current?.['readOnly']).toBe(true);

    await editSharedSettings({
      ...h.emptyBoard(),
      contentHash: 'blocked-during-switch',
      entries: { note: 'blocked' },
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(900);
    });
    expect(h.mutateWorkbench).not.toHaveBeenCalled();
    expect(h.saveWorkbench).not.toHaveBeenCalled();

    await act(async () => {
      rejectSwitch(new Error('offline menu g2'));
    });
    await flush();
    expect(new URLSearchParams(window.location.search).get('graph')).toBe('g1');
    expect((h.canvasProps.current?.['graph'] as GraphIR).graphId).toBe('g1');
    expect(h.sharedSettingsProps.current?.['readOnly']).toBe(false);
    await editSharedSettings({
      ...h.emptyBoard(),
      contentHash: 'after-rollback',
      entries: { note: 'ok' },
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(900);
    });
    expect(h.mutateWorkbench).toHaveBeenCalledTimes(1);
  });

  it('migration switch loading keeps shared settings read-only and drawer input enabled, then restores editability on success', async () => {
    installDesktopBridge();
    h.migration.status = h.status({
      enabled: true,
      allowedGraphIds: ['g1', 'g2'],
      migratedWorkflows: [summary('g1', '阶段 A'), summary('g2', '阶段 B')],
    });
    h.workflows.list = [h.workflow('g1', '阶段 A', 3), h.workflow('g2', '阶段 B', 3)];
    h.env.variables = [migrationSecretMeta()];
    const container = await mountApp();
    h.resetMocks();
    await openMigrationDrawer(container);
    await flush();
    const drawerInput = container.querySelector<HTMLInputElement>('input[type="password"]')!;
    expect(drawerInput).not.toBeNull();
    vi.useFakeTimers();

    setDraft('g2', { name: '阶段 B', withPositions: true });
    h.drafts.get('g2')!.revision = 3;
    const target = h.drafts.get('g2')!;
    let resolveSwitch!: (value: DraftPayload) => void;
    h.getWorkbench.mockImplementationOnce(
      () =>
        new Promise<DraftPayload>((resolve) => {
          resolveSwitch = resolve;
        }),
    );
    await act(async () => {
      for (const listener of [...h.migration.eventListeners]) {
        listener({
          kind: 'workflow_created',
          graphId: 'g2',
          workflow: summary('g2', '阶段 B'),
        });
      }
      await Promise.resolve();
    });
    await flush(4);
    expect(h.getWorkbench).toHaveBeenCalledWith('g2');
    expect(h.sharedSettingsProps.current?.['readOnly']).toBe(true);
    expect(container.querySelector<HTMLInputElement>('input[type="password"]')?.disabled).toBe(
      false,
    );

    await editSharedSettings({
      ...h.emptyBoard(),
      contentHash: 'blocked-during-migration-switch',
      entries: { note: 'blocked' },
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(900);
    });
    expect(h.mutateWorkbench).not.toHaveBeenCalled();
    expect(h.saveWorkbench).not.toHaveBeenCalled();

    await act(async () => {
      resolveSwitch({
        graph: target.graph,
        blackboard: target.blackboard,
        positions: target.positions,
        revision: target.revision,
        canUndo: false,
        canRedo: false,
      });
    });
    await flush();
    expect((h.canvasProps.current?.['graph'] as GraphIR).graphId).toBe('g2');
    expect(h.sharedSettingsProps.current?.['readOnly']).toBe(false);
    await editSharedSettings({
      ...h.emptyBoard(),
      contentHash: 'after-success',
      entries: { note: 'ok' },
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(900);
    });
    expect(h.mutateWorkbench).toHaveBeenCalledTimes(1);
    expect(h.mutateWorkbench.mock.calls[0]?.[0]?.['baseRevision']).toBe(3);
  });

  it('a ready secret deleted from the full environment list is no longer shown as ready', async () => {
    installDesktopBridge();
    h.migration.status = h.status({
      enabled: true,
      allowedGraphIds: ['g1'],
      migratedWorkflows: [summary('g1', '主工作流')],
      recentActivities: [
        {
          id: 'activity-import',
          kind: 'secret_imported',
          message: '已盲导入敏感变量 XHS_API_TOKEN',
          timestamp: h.nowIso(),
        },
      ],
    });
    h.env.variables = [
      migrationSecretMeta({ status: 'ready', filled: true, version: 2, updatedAt: h.nowIso() }),
    ];
    const container = await mountApp();
    await openMigrationDrawer(container);
    expect(
      container.querySelector('[data-migration-secret-ready="XHS_API_TOKEN"]'),
    ).not.toBeNull();

    h.env.variables = [];
    await emitMigrationEvent({
      kind: 'secret_imported',
      targetKey: 'XHS_API_TOKEN',
      graphId: 'g1',
    });
    await flush();
    expect(
      container.querySelector('[data-migration-secret-ready="XHS_API_TOKEN"]'),
    ).toBeNull();
    expect(container.querySelector('[data-migration-secret-row="XHS_API_TOKEN"]')).toBeNull();
    expect(container.textContent).toContain('已盲导入敏感变量 XHS_API_TOKEN');
  });

  it('migration switch failure from local new-draft restores the new-draft mode, URL and reports the error', async () => {
    window.history.replaceState(null, '', '/?new=1');
    installDesktopBridge();
    h.migration.status = h.status({ enabled: true });
    const container = await mountApp();
    h.resetMocks();
    const beforeUrl = window.location.href;
    h.getWorkbench.mockImplementationOnce(async () => {
      throw new Error('offline new draft target');
    });
    await emitMigrationEvent({
      kind: 'workflow_created',
      graphId: 'g2',
      workflow: summary('g2', '失败的新流程'),
    });
    expect(window.location.href).toBe(beforeUrl);
    const params = new URLSearchParams(window.location.search);
    expect(params.get('new')).toBe('1');
    expect(params.get('graph')).toBeNull();
    expect(container.textContent).toContain('offline new draft target');
  });

  it('a draft_updated during a target switch refetches the latest draft before unlocking (P1-A)', async () => {
    installDesktopBridge();
    h.migration.status = h.status({
      enabled: true,
      allowedGraphIds: ['g1', 'g2'],
      migratedWorkflows: [summary('g1', '主工作流'), summary('g2', '阶段 B')],
    });
    h.workflows.list = [h.workflow('g1', '主工作流', 3), h.workflow('g2', '阶段 B', 3)];
    h.env.variables = [migrationSecretMeta()];
    const container = await mountApp();
    h.resetMocks();
    await openMigrationDrawer(container);
    await flush();
    expect(container.querySelector<HTMLInputElement>('input[type="password"]')).not.toBeNull();

    setDraft('g2', { name: '过期 B@1 节点', withPositions: true });
    const staleB1 = h.drafts.get('g2')!;
    const staleB1Payload: DraftPayload = {
      graph: staleB1.graph,
      blackboard: staleB1.blackboard,
      positions: staleB1.positions,
      revision: 1,
      canUndo: false,
      canRedo: false,
    };
    let resolveStaleB1!: (value: DraftPayload) => void;
    h.getWorkbench.mockImplementationOnce(
      () =>
        new Promise<DraftPayload>((resolve) => {
          resolveStaleB1 = resolve;
        }),
    );
    await act(async () => {
      for (const listener of [...h.migration.eventListeners]) {
        listener({
          kind: 'workflow_created',
          graphId: 'g2',
          workflow: summary('g2', '阶段 B'),
        });
      }
      await Promise.resolve();
    });
    await flush(4);
    expect(h.getWorkbench).toHaveBeenCalledTimes(1);
    expect(h.getWorkbench).toHaveBeenCalledWith('g2');
    expect(typeof resolveStaleB1).toBe('function');
    expect(container.querySelector<HTMLInputElement>('input[type="password"]')?.disabled).toBe(
      false,
    );
    expect(h.sharedSettingsProps.current?.['readOnly']).toBe(true);

    setDraft('g2', { name: '最新 B@2 节点', withPositions: true });
    h.drafts.get('g2')!.revision = 2;
    await emitMigrationEvent({
      kind: 'draft_updated',
      graphId: 'g2',
      workflow: summary('g2', '最新 B@2 节点'),
    });
    expect(h.getWorkbench).toHaveBeenCalledTimes(1);
    expect(container.querySelector<HTMLInputElement>('input[type="password"]')?.disabled).toBe(
      false,
    );

    await act(async () => {
      resolveStaleB1(staleB1Payload);
    });
    await flush();
    expect(h.getWorkbench).toHaveBeenCalledTimes(2);
    expect(h.getWorkbench).toHaveBeenLastCalledWith('g2');
    const applied = h.canvasProps.current?.['graph'] as GraphIR;
    expect(applied.graphId).toBe('g2');
    expect(applied.nodes.find((node) => node.id === 'format')?.label).toBe('最新 B@2 节点');
    expect(h.sharedSettingsProps.current?.['readOnly']).toBe(false);

    vi.useFakeTimers();
    await editSharedSettings({
      ...h.emptyBoard(),
      contentHash: 'after-b2',
      entries: { note: 'b2-local' },
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(900);
    });
    expect(h.mutateWorkbench).toHaveBeenCalledTimes(1);
    expect(h.mutateWorkbench.mock.calls[0]?.[0]?.['baseRevision']).toBe(2);
    expect(h.mutateWorkbench.mock.calls[0]?.[0]?.['graphId']).toBe('g2');
  });

  it('an older same-graph switch resolving after a newer success and local edit is silently dropped (P1-B success)', async () => {
    installDesktopBridge();
    h.migration.status = h.status({ enabled: false, createdAt: null, connected: false });
    h.workflows.list = [h.workflow('g1', '阶段 A', 3), h.workflow('g2', '阶段 B', 3)];
    setDraft('g1', { name: '阶段 A', withPositions: true });
    h.drafts.get('g1')!.revision = 40;
    setDraft('g2', { name: '阶段 B5', withPositions: true });
    const b5 = h.drafts.get('g2')!;
    b5.revision = 5;
    const b5Payload: DraftPayload = {
      graph: b5.graph,
      blackboard: b5.blackboard,
      positions: b5.positions,
      revision: 5,
      canUndo: false,
      canRedo: false,
    };
    setDraft('g2', { name: '阶段 B6', withPositions: true });
    const b6 = h.drafts.get('g2')!;
    b6.revision = 6;
    const b6Payload: DraftPayload = {
      graph: b6.graph,
      blackboard: b6.blackboard,
      positions: b6.positions,
      revision: 6,
      canUndo: false,
      canRedo: false,
    };
    const container = await mountApp();
    h.resetMocks();

    let resolveOld!: (value: DraftPayload) => void;
    let resolveNew!: (value: DraftPayload) => void;
    h.getWorkbench
      .mockImplementationOnce(
        () =>
          new Promise<DraftPayload>((resolve) => {
            resolveOld = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<DraftPayload>((resolve) => {
            resolveNew = resolve;
          }),
      );
    await openWorkflowMenu(container);
    const item = Array.from(container.querySelectorAll('button')).find((button) =>
      (button.textContent ?? '').includes('阶段 B'),
    );
    if (item === undefined) throw new Error('阶段 B menu item missing');
    await act(async () => {
      item.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      item.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush(4);
    expect(h.getWorkbench).toHaveBeenCalledTimes(2);
    expect(typeof resolveOld).toBe('function');
    expect(typeof resolveNew).toBe('function');

    await act(async () => {
      resolveNew(b6Payload);
    });
    await flush();
    expect((h.canvasProps.current?.['graph'] as GraphIR).nodes.find((node) => node.id === 'format')?.label).toBe(
      '阶段 B6',
    );
    expect(h.sharedSettingsProps.current?.['readOnly']).toBe(false);

    vi.useFakeTimers();
    await editSharedSettings({
      ...h.emptyBoard(),
      contentHash: 'local-after-b6',
      entries: { note: 'keep-local-b6' },
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(900);
    });
    expect(h.mutateWorkbench).toHaveBeenCalledTimes(1);
    expect(h.mutateWorkbench.mock.calls[0]?.[0]?.['baseRevision']).toBe(6);

    await act(async () => {
      resolveOld(b5Payload);
    });
    await flush();
    const graph = h.canvasProps.current?.['graph'] as GraphIR;
    expect(graph.graphId).toBe('g2');
    expect(graph.nodes.find((node) => node.id === 'format')?.label).toBe('阶段 B6');
    expect(
      (h.sharedSettingsProps.current?.['blackboard'] as BlackboardSnapshot).entries,
    ).toMatchObject({ note: 'keep-local-b6' });
    expect(new URLSearchParams(window.location.search).get('graph')).toBe('g2');
    expect(container.textContent).not.toContain('阶段 A');
  });

  it('an older same-graph switch rejecting after a newer success and local edit is silently dropped (P1-B failure)', async () => {
    installDesktopBridge();
    h.migration.status = h.status({ enabled: false, createdAt: null, connected: false });
    h.workflows.list = [h.workflow('g1', '阶段 A', 3), h.workflow('g2', '阶段 B', 3)];
    setDraft('g1', { name: '阶段 A', withPositions: true });
    h.drafts.get('g1')!.revision = 40;
    setDraft('g2', { name: '阶段 B6', withPositions: true });
    const b6 = h.drafts.get('g2')!;
    b6.revision = 6;
    const b6Payload: DraftPayload = {
      graph: b6.graph,
      blackboard: b6.blackboard,
      positions: b6.positions,
      revision: 6,
      canUndo: false,
      canRedo: false,
    };
    const container = await mountApp();
    h.resetMocks();

    let rejectOld!: (cause: unknown) => void;
    let resolveNew!: (value: DraftPayload) => void;
    h.getWorkbench
      .mockImplementationOnce(
        () =>
          new Promise<DraftPayload>((_resolve, reject) => {
            rejectOld = reject;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<DraftPayload>((resolve) => {
            resolveNew = resolve;
          }),
      );
    await openWorkflowMenu(container);
    const item = Array.from(container.querySelectorAll('button')).find((button) =>
      (button.textContent ?? '').includes('阶段 B'),
    );
    if (item === undefined) throw new Error('阶段 B menu item missing');
    await act(async () => {
      item.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      item.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush(4);
    expect(h.getWorkbench).toHaveBeenCalledTimes(2);
    expect(typeof rejectOld).toBe('function');
    expect(typeof resolveNew).toBe('function');

    await act(async () => {
      resolveNew(b6Payload);
    });
    await flush();
    expect(h.sharedSettingsProps.current?.['readOnly']).toBe(false);

    vi.useFakeTimers();
    await editSharedSettings({
      ...h.emptyBoard(),
      contentHash: 'local-after-b6-reject',
      entries: { note: 'keep-local-after-reject' },
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(900);
    });
    expect(h.mutateWorkbench).toHaveBeenCalledTimes(1);

    await act(async () => {
      rejectOld(new Error('stale B5 rejected'));
    });
    await flush();
    const graph = h.canvasProps.current?.['graph'] as GraphIR;
    expect(graph.graphId).toBe('g2');
    expect(graph.nodes.find((node) => node.id === 'format')?.label).toBe('阶段 B6');
    expect(
      (h.sharedSettingsProps.current?.['blackboard'] as BlackboardSnapshot).entries,
    ).toMatchObject({ note: 'keep-local-after-reject' });
    expect(new URLSearchParams(window.location.search).get('graph')).toBe('g2');
    expect(h.sharedSettingsProps.current?.['readOnly']).toBe(false);
    expect(container.textContent).not.toContain('stale B5 rejected');
  });

  it('nested switches roll back to the last committed graph instead of the temporary empty shell (P1-B)', async () => {
    installDesktopBridge();
    h.migration.status = h.status({ enabled: false, createdAt: null, connected: false });
    h.workflows.list = [
      h.workflow('g1', '阶段 A', 3),
      h.workflow('g2', '阶段 B', 3),
      h.workflow('g3', '阶段 C', 3),
    ];
    setDraft('g1', { name: '真实 A', withPositions: true });
    h.drafts.get('g1')!.revision = 11;
    setDraft('g2', { name: '阶段 B', withPositions: true });
    h.drafts.get('g2')!.revision = 2;
    const bPayload: DraftPayload = {
      graph: h.drafts.get('g2')!.graph,
      blackboard: h.drafts.get('g2')!.blackboard,
      positions: h.drafts.get('g2')!.positions,
      revision: 2,
      canUndo: false,
      canRedo: false,
    };
    setDraft('g3', { name: '阶段 C', withPositions: true });
    h.drafts.get('g3')!.revision = 3;
    const container = await mountApp();
    h.resetMocks();

    let resolveB!: (value: DraftPayload) => void;
    let rejectC!: (cause: unknown) => void;
    h.getWorkbench
      .mockImplementationOnce(
        () =>
          new Promise<DraftPayload>((resolve) => {
            resolveB = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<DraftPayload>((_resolve, reject) => {
            rejectC = reject;
          }),
      );
    await openWorkflowMenu(container);
    await click(
      Array.from(container.querySelectorAll('button')).find((button) =>
        (button.textContent ?? '').includes('阶段 B'),
      ),
    );
    expect(h.getWorkbench).toHaveBeenCalledWith('g2');
    expect(h.sharedSettingsProps.current?.['readOnly']).toBe(true);

    await openWorkflowMenu(container);
    await click(
      Array.from(container.querySelectorAll('button')).find((button) =>
        (button.textContent ?? '').includes('阶段 C'),
      ),
    );
    expect(h.getWorkbench).toHaveBeenCalledWith('g3');
    expect(typeof resolveB).toBe('function');
    expect(typeof rejectC).toBe('function');

    await act(async () => {
      rejectC(new Error('offline nested C'));
    });
    await flush();
    const rolledBack = h.canvasProps.current?.['graph'] as GraphIR;
    expect(rolledBack.graphId).toBe('g1');
    expect(rolledBack.nodes.find((node) => node.id === 'document')?.label).toBe('真实 A');
    expect(new URLSearchParams(window.location.search).get('graph')).toBe('g1');
    expect(h.sharedSettingsProps.current?.['readOnly']).toBe(false);

    vi.useFakeTimers();
    await editSharedSettings({
      ...h.emptyBoard(),
      contentHash: 'after-nested-rollback',
      entries: { note: 'keep-a' },
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(900);
    });
    expect(h.mutateWorkbench).toHaveBeenCalledTimes(1);
    expect(h.mutateWorkbench.mock.calls[0]?.[0]?.['graphId']).toBe('g1');
    expect(h.mutateWorkbench.mock.calls[0]?.[0]?.['baseRevision']).toBe(11);

    await act(async () => {
      resolveB(bPayload);
    });
    await flush();
    const finalGraph = h.canvasProps.current?.['graph'] as GraphIR;
    expect(finalGraph.graphId).toBe('g1');
    expect(finalGraph.nodes.find((node) => node.id === 'document')?.label).toBe('真实 A');
    expect(new URLSearchParams(window.location.search).get('graph')).toBe('g1');
    expect(
      (h.sharedSettingsProps.current?.['blackboard'] as BlackboardSnapshot).entries,
    ).toMatchObject({ note: 'keep-a' });
    expect(h.mutateWorkbench).toHaveBeenCalledTimes(1);
    expect(h.saveWorkbench).not.toHaveBeenCalled();
  });

  it('post-unlock fallback reload reuses the external sync barrier so an edit pauses without overwriting (P1-A)', async () => {
    installDesktopBridge();
    h.migration.status = h.status({
      enabled: true,
      allowedGraphIds: ['g1', 'g2'],
      migratedWorkflows: [summary('g1', '主工作流'), summary('g2', '阶段 B')],
    });
    h.workflows.list = [h.workflow('g1', '主工作流', 3), h.workflow('g2', '阶段 B', 3)];
    setDraft('g1', { name: '阶段 A', withPositions: true });
    h.drafts.get('g1')!.revision = 40;
    setDraft('g2', { name: '阶段 B', withPositions: true });
    const base = h.drafts.get('g2')!;
    const makePayload = (label: string, revision: number): DraftPayload => ({
      graph: {
        ...base.graph,
        nodes: base.graph.nodes.map((node) =>
          node.id === 'format' ? { ...node, label } : node,
        ),
      },
      blackboard: h.emptyBoard(),
      positions: { ...base.positions },
      revision,
      canUndo: false,
      canRedo: false,
    });
    const container = await mountApp();
    h.resetMocks();
    vi.useFakeTimers();

    const deferreds = Array.from({ length: 4 }, () => {
      let resolve!: (value: DraftPayload) => void;
      const promise = new Promise<DraftPayload>((next) => {
        resolve = next;
      });
      return { promise, resolve };
    });
    for (const deferred of deferreds) {
      h.getWorkbench.mockImplementationOnce(() => deferred.promise);
    }
    await openWorkflowMenu(container);
    const item = Array.from(container.querySelectorAll('button')).find((button) =>
      (button.textContent ?? '').includes('阶段 B'),
    );
    if (item === undefined) throw new Error('阶段 B menu item missing');
    await click(item);
    expect(h.getWorkbench).toHaveBeenCalledTimes(1);

    for (let round = 0; round < 3; round += 1) {
      await emitMigrationEvent({
        kind: 'draft_updated',
        graphId: 'g2',
        workflow: summary('g2', `更新 B@${round + 1}`),
      });
      expect(h.getWorkbench).toHaveBeenCalledTimes(round + 1);
      await act(async () => {
        deferreds[round]!.resolve(makePayload(`陈旧 B@${round + 1}`, round + 1));
      });
      await flush();
      expect(h.getWorkbench).toHaveBeenCalledTimes(round + 2);
    }
    expect(h.getWorkbench).toHaveBeenCalledTimes(4);
    expect(h.sharedSettingsProps.current?.['readOnly']).toBe(false);

    await editSharedSettings({
      ...h.emptyBoard(),
      contentHash: 'local-during-fourth-get',
      entries: { note: 'keep-during-fourth' },
    });
    expect(container.querySelector('[data-migration-draft-notice="true"]')).not.toBeNull();
    expect(
      (h.sharedSettingsProps.current?.['blackboard'] as BlackboardSnapshot).entries,
    ).toMatchObject({ note: 'keep-during-fourth' });
    expect(h.mutateWorkbench).not.toHaveBeenCalled();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(900);
    });
    expect(h.mutateWorkbench).not.toHaveBeenCalled();
    expect(h.saveWorkbench).not.toHaveBeenCalled();

    await act(async () => {
      deferreds[3]!.resolve(makePayload('陈旧 B@4', 4));
    });
    await flush();
    expect(
      (h.sharedSettingsProps.current?.['blackboard'] as BlackboardSnapshot).entries,
    ).toMatchObject({ note: 'keep-during-fourth' });
    expect(container.querySelector('[data-migration-draft-notice="true"]')).not.toBeNull();
    expect((h.canvasProps.current?.['graph'] as GraphIR).nodes.find((node) => node.id === 'format')?.label).toBe(
      '陈旧 B@3',
    );
    expect(h.mutateWorkbench).not.toHaveBeenCalled();
  });

  it('a newer draft_updated completing during the fallback reload prevents the old response from overwriting it (P1-A)', async () => {
    installDesktopBridge();
    h.migration.status = h.status({
      enabled: true,
      allowedGraphIds: ['g1', 'g2'],
      migratedWorkflows: [summary('g1', '主工作流'), summary('g2', '阶段 B')],
    });
    h.workflows.list = [h.workflow('g1', '主工作流', 3), h.workflow('g2', '阶段 B', 3)];
    setDraft('g1', { name: '阶段 A', withPositions: true });
    h.drafts.get('g1')!.revision = 40;
    setDraft('g2', { name: '阶段 B', withPositions: true });
    const base = h.drafts.get('g2')!;
    const makePayload = (label: string, revision: number): DraftPayload => ({
      graph: {
        ...base.graph,
        nodes: base.graph.nodes.map((node) =>
          node.id === 'format' ? { ...node, label } : node,
        ),
      },
      blackboard: h.emptyBoard(),
      positions: { ...base.positions },
      revision,
      canUndo: false,
      canRedo: false,
    });
    const container = await mountApp();
    h.resetMocks();
    vi.useFakeTimers();

    const deferreds = Array.from({ length: 4 }, () => {
      let resolve!: (value: DraftPayload) => void;
      const promise = new Promise<DraftPayload>((next) => {
        resolve = next;
      });
      return { promise, resolve };
    });
    for (const deferred of deferreds) {
      h.getWorkbench.mockImplementationOnce(() => deferred.promise);
    }
    h.getWorkbench.mockImplementationOnce(async () => makePayload('最新 B@5 节点', 5));
    await openWorkflowMenu(container);
    const item = Array.from(container.querySelectorAll('button')).find((button) =>
      (button.textContent ?? '').includes('阶段 B'),
    );
    if (item === undefined) throw new Error('阶段 B menu item missing');
    await click(item);
    for (let round = 0; round < 3; round += 1) {
      await emitMigrationEvent({
        kind: 'draft_updated',
        graphId: 'g2',
        workflow: summary('g2', `旧更新 B@${round + 1}`),
      });
      await act(async () => {
        deferreds[round]!.resolve(makePayload(`陈旧 B@${round + 1}`, round + 1));
      });
      await flush();
    }
    expect(h.getWorkbench).toHaveBeenCalledTimes(4);

    await emitMigrationEvent({
      kind: 'draft_updated',
      graphId: 'g2',
      workflow: summary('g2', '最新事件 B@5'),
    });
    expect(h.getWorkbench).toHaveBeenCalledTimes(5);
    expect((h.canvasProps.current?.['graph'] as GraphIR).nodes.find((node) => node.id === 'format')?.label).toBe(
      '最新 B@5 节点',
    );

    await act(async () => {
      deferreds[3]!.resolve(makePayload('过期第四 B@4', 4));
    });
    await flush();
    expect((h.canvasProps.current?.['graph'] as GraphIR).nodes.find((node) => node.id === 'format')?.label).toBe(
      '最新 B@5 节点',
    );
  });

  it('closing the channel during migration switch GET resolves back to the real previous draft (P1-B)', async () => {
    installDesktopBridge();
    h.migration.status = h.status({
      enabled: true,
      allowedGraphIds: ['g1', 'g2'],
      migratedWorkflows: [summary('g1', '主工作流'), summary('g2', '阶段 B')],
    });
    h.workflows.list = [h.workflow('g1', '主工作流', 3), h.workflow('g2', '阶段 B', 3)];
    setDraft('g1', { name: '真实 A', withPositions: true });
    h.drafts.get('g1')!.revision = 40;
    setDraft('g2', { name: '阶段 B', withPositions: true });
    const b = h.drafts.get('g2')!;
    const bPayload: DraftPayload = {
      graph: b.graph,
      blackboard: b.blackboard,
      positions: b.positions,
      revision: 5,
      canUndo: false,
      canRedo: false,
    };
    const container = await mountApp();
    h.resetMocks();

    let resolveB!: (value: DraftPayload) => void;
    h.getWorkbench.mockImplementationOnce(
      () =>
        new Promise<DraftPayload>((resolve) => {
          resolveB = resolve;
        }),
    );
    await act(async () => {
      for (const listener of [...h.migration.eventListeners]) {
        listener({
          kind: 'workflow_created',
          graphId: 'g2',
          workflow: summary('g2', '阶段 B'),
        });
      }
      await Promise.resolve();
    });
    await flush(6);
    expect(h.getWorkbench).toHaveBeenCalledWith('g2');
    expect(h.sharedSettingsProps.current?.['readOnly']).toBe(true);

    const closed = h.status({ enabled: false, createdAt: null, connected: false });
    await emitMigrationEvent({ kind: 'channel_changed', status: closed });
    await act(async () => {
      resolveB(bPayload);
    });
    await flush();
    const graph = h.canvasProps.current?.['graph'] as GraphIR;
    expect(graph.graphId).toBe('g1');
    expect(graph.nodes.find((node) => node.id === 'document')?.label).toBe('真实 A');
    expect(graph.nodes.length).toBeGreaterThan(0);
    expect(new URLSearchParams(window.location.search).get('graph')).toBe('g1');
    expect(h.sharedSettingsProps.current?.['readOnly']).toBe(false);

    vi.useFakeTimers();
    await editSharedSettings({
      ...h.emptyBoard(),
      contentHash: 'after-close-resolve',
      entries: { note: 'a-after-resolve' },
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(900);
    });
    expect(h.mutateWorkbench).toHaveBeenCalledTimes(1);
    expect(h.mutateWorkbench.mock.calls[0]?.[0]?.['graphId']).toBe('g1');
    expect(h.mutateWorkbench.mock.calls[0]?.[0]?.['baseRevision']).toBe(40);
  });

  it('closing the channel during migration switch GET rejects back to the real previous draft silently (P1-B)', async () => {
    installDesktopBridge();
    h.migration.status = h.status({
      enabled: true,
      allowedGraphIds: ['g1', 'g2'],
      migratedWorkflows: [summary('g1', '主工作流'), summary('g2', '阶段 B')],
    });
    h.workflows.list = [h.workflow('g1', '主工作流', 3), h.workflow('g2', '阶段 B', 3)];
    setDraft('g1', { name: '真实 A', withPositions: true });
    h.drafts.get('g1')!.revision = 40;
    setDraft('g2', { name: '阶段 B', withPositions: true });
    const container = await mountApp();
    h.resetMocks();

    let rejectB!: (cause: unknown) => void;
    h.getWorkbench.mockImplementationOnce(
      () =>
        new Promise<DraftPayload>((_resolve, reject) => {
          rejectB = reject;
        }),
    );
    await act(async () => {
      for (const listener of [...h.migration.eventListeners]) {
        listener({
          kind: 'workflow_created',
          graphId: 'g2',
          workflow: summary('g2', '阶段 B'),
        });
      }
      await Promise.resolve();
    });
    await flush(6);
    expect(h.getWorkbench).toHaveBeenCalledWith('g2');
    expect(h.sharedSettingsProps.current?.['readOnly']).toBe(true);

    const closed = h.status({ enabled: false, createdAt: null, connected: false });
    await emitMigrationEvent({ kind: 'channel_changed', status: closed });
    await act(async () => {
      rejectB(new Error('offline after channel close'));
    });
    await flush();
    const graph = h.canvasProps.current?.['graph'] as GraphIR;
    expect(graph.graphId).toBe('g1');
    expect(graph.nodes.find((node) => node.id === 'document')?.label).toBe('真实 A');
    expect(graph.nodes.length).toBeGreaterThan(0);
    expect(new URLSearchParams(window.location.search).get('graph')).toBe('g1');
    expect(h.sharedSettingsProps.current?.['readOnly']).toBe(false);
    expect(container.textContent).not.toContain('offline after channel close');

    vi.useFakeTimers();
    await editSharedSettings({
      ...h.emptyBoard(),
      contentHash: 'after-close-reject',
      entries: { note: 'a-after-reject' },
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(900);
    });
    expect(h.mutateWorkbench).toHaveBeenCalledTimes(1);
    expect(h.mutateWorkbench.mock.calls[0]?.[0]?.['graphId']).toBe('g1');
    expect(h.mutateWorkbench.mock.calls[0]?.[0]?.['baseRevision']).toBe(40);
  });

  it('plain Web without window.secondloopDesktop hides the migration entry and renders no pill or errors', async () => {
    Reflect.deleteProperty(window, 'secondloopDesktop');
    const unhandled: unknown[] = [];
    const onUnhandled = (event: PromiseRejectionEvent): void => {
      unhandled.push(event.reason);
      event.preventDefault();
    };
    window.addEventListener('unhandledrejection', onUnhandled);
    try {
      const container = await mountApp();
      await openWorkflowMenu(container);
      expect(container.querySelector('[data-migration-entry]')).toBeNull();
      expect(container.textContent).not.toContain('从外部助手迁移');
      expect(container.querySelector('[data-topbar-migration-pill]')).toBeNull();
      await flush();
      expect(unhandled).toEqual([]);
    } finally {
      window.removeEventListener('unhandledrejection', onUnhandled);
    }
  });
});
