// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BlackboardSnapshot, GraphIR } from '@secondloop/core';
import type { McpServerView } from './shell/mcp-api.js';

/**
 * Issue #89 R1 · P1-1: a real `POST /api/runs` 409 `mcp_preflight_failed` must open the centred
 * RunPreflightDialog with the MCP group (not just a canvas error banner), and both actions —
 * `open-mcp` (focused settings section) and `adapt-mcp-step` (single-step AI edit with prefill)
 * — must be clickable through the App wiring.
 */

const h = vi.hoisted(() => {
  const textType = { media: 'markdown' as const, cardinality: 'single' as const };
  const jsonType = { media: 'json' as const, cardinality: 'list' as const };
  const graph: GraphIR = {
    graphId: 'g1',
    version: 1,
    blackboardSchemaVersion: 1,
    nodes: [
      { id: 'a1', nodeType: 'artifact', label: '入口素材', dataType: textType },
      {
        id: 's-mcp',
        nodeType: 'step',
        label: '检索知识库（MCP）',
        kind: 'mcp',
        executionTier: 'fast',
        inputs: [{ slot: 'in', label: 'in', required: true, dataType: textType }],
        outputs: [{ slot: 'out', label: 'out', required: true, dataType: jsonType }],
        config: {},
        mcp: { serverId: 'srv-1', toolName: 'search_docs', arguments: { query: 'issue89' } },
      },
      { id: 'a2', nodeType: 'artifact', label: '检索结果', dataType: jsonType },
    ],
    edges: [
      { id: 'e1', source: 'a1', target: 's-mcp', direction: 'artifact_to_step', kind: 'data', slot: 'in' },
      { id: 'e2', source: 's-mcp', target: 'a2', direction: 'step_to_artifact', kind: 'data', slot: 'out' },
    ],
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
  const serverView: McpServerView = {
    id: 'srv-1',
    workspaceId: 'workspace-selfhost',
    scope: 'workspace',
    name: '验证示例 MCP',
    description: '示例',
    transport: 'streamable_http',
    config: { transport: 'streamable_http', url: 'https://mcp.example.com/mcp', enabled: true },
    credentialRefs: [],
    enabled: true,
    version: 1,
    toolCount: { total: 2, enabled: 2 },
    authorization: null,
    status: 'ready',
  };
  return {
    graph,
    emptyBoard,
    serverView,
    stepEditProps: [] as Array<Record<string, unknown>>,
    getWorkbench: vi.fn(async () => ({
      graph,
      blackboard: emptyBoard(),
      positions: {},
      revision: 1,
      canUndo: false,
      canRedo: false,
    })),
    startRun: vi.fn(async () => ({ runId: 'r1', status: 'queued' as const })),
    listMcpServers: vi.fn(async () => ({ servers: [serverView] })),
    listMcpTools: vi.fn(async () => ({ tools: [] })),
    loadModelCatalogAndPreflight: vi.fn(async () => ({
      modelCatalog: { byId: {}, byKey: {}, groups: [], defaults: {} },
      preflightSource: { models: [], providers: [], defaults: {} },
    })),
  };
});

vi.mock('./api.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./api.js')>();
  return {
    ...actual,
    getWorkbench: h.getWorkbench,
    startRun: h.startRun,
    listSkills: vi.fn(async () => []),
    listWorkflows: vi.fn(async () => ({
      workflows: [{ graphId: 'g1', name: 'W', createdAt: '', updatedAt: '', nodeCount: 3 }],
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

vi.mock('./shell/mcp-api.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./shell/mcp-api.js')>();
  return {
    ...actual,
    listMcpServers: h.listMcpServers,
    listMcpTools: h.listMcpTools,
  };
});

vi.mock('./shell/model-replace-dialog/loader.js', () => ({
  loadModelCatalogAndPreflight: h.loadModelCatalogAndPreflight,
  loadLocalModelsForImport: vi.fn(async () => []),
}));

vi.mock('./shell/StepEditDrawer.js', async () => {
  const react = await import('react');
  return {
    StepEditDrawer: (props: Record<string, unknown>) => {
      h.stepEditProps.push(props);
      return react.createElement(
        'div',
        { 'data-test-step-edit-drawer': String(props['nodeId'] ?? '') },
        String(props['initialInstruction'] ?? ''),
      );
    },
  };
});

import { ApiRequestError } from '@secondloop/ui-canvas';
import { App } from './App.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const roots: Array<ReturnType<typeof createRoot>> = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await act(async () => root.unmount());
  document.body.innerHTML = '';
  delete (globalThis as { EventSource?: unknown }).EventSource;
});

function failureWith(
  body: { message: string; code: string; details: unknown },
): ApiRequestError {
  const error = new ApiRequestError(409, { error: body.message }) as ApiRequestError & {
    code?: string;
    details?: unknown;
  };
  error.code = body.code;
  error.details = body.details;
  return error;
}

const mcpItems = [
  {
    id: 'block:mcp:s-mcp:server-unreachable',
    severity: 'block',
    category: 'mcp',
    title: 'MCP 服务器不可达',
    message: '步骤「检索知识库（MCP）」的 MCP 服务器「验证示例 MCP」不可达：连接超时，请检查网络或服务器状态',
    action: { kind: 'open-mcp', serverId: 'srv-1' },
  },
  {
    id: 'block:mcp:s-mcp:drift-broken',
    severity: 'block',
    category: 'mcp',
    title: 'MCP 工具结构已变化 · 破坏性变更',
    message: '步骤「检索知识库（MCP）」：已映射参数「query」已被删除',
    action: { kind: 'adapt-mcp-step', nodeId: 's-mcp' },
  },
];

function mcpFailure(): ApiRequestError {
  return failureWith({
    code: 'mcp_preflight_failed',
    message: '运行前 MCP 体检未通过',
    details: { items: mcpItems },
  });
}

beforeEach(() => {
  h.stepEditProps.length = 0;
  h.startRun.mockReset();
  h.startRun.mockRejectedValue(mcpFailure());
  h.listMcpServers.mockClear();
  h.listMcpTools.mockClear();
  h.getWorkbench.mockClear();
  h.loadModelCatalogAndPreflight.mockClear();
});

async function flushTasks(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function buttonByText(container: HTMLElement, text: string): HTMLButtonElement {
  const match = Array.from(container.querySelectorAll('button')).find(
    (button) => (button.textContent ?? '').trim() === text,
  );
  if (match === undefined) throw new Error(`button not found: ${text}`);
  return match;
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
  await flushTasks();
  return container;
}

async function openRunPreflight(container: HTMLElement): Promise<void> {
  await act(async () => {
    buttonByText(container, '运行').dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
  await flushTasks();
  await flushTasks();
  await flushTasks();
}

function click(container: HTMLElement, selector: string): void {
  const el = container.querySelector<HTMLElement>(selector);
  if (el === null) throw new Error(`missing ${selector}`);
  act(() => {
    el.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
}

describe('App · 409 mcp_preflight_failed opens RunPreflightDialog (Issue #89 R1 P1-1)', () => {
  it('renders the MCP group and the open-mcp action lands on the focused MCP server', async () => {
    const container = await mountApp();
    await openRunPreflight(container);

    expect(h.startRun).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain('运行前检查');
    expect(container.querySelector('[role="alertdialog"]')).not.toBeNull();
    expect(container.querySelector('[data-preflight-group="mcp"]')).not.toBeNull();
    expect(container.textContent).toContain('MCP 服务器（阻断运行）');
    expect(container.textContent).toContain('MCP 服务器不可达');
    expect(container.textContent).toContain('MCP 工具结构已变化 · 破坏性变更');
    // It must not be mistaken for a model replacement dialog.
    expect(container.querySelector('[data-model-replace-row]')).toBeNull();

    click(container, '[data-mcp-preflight-open]');
    await flushTasks();
    await flushTasks();

    expect(container.querySelector('[role="alertdialog"][aria-labelledby="run-preflight-title"]')).toBeNull();
    expect(container.querySelector('#mcp-servers-title')?.textContent).toContain('MCP 服务器');
    const focused = container.querySelector('[data-mcp-server-id="srv-1"]');
    expect(focused).not.toBeNull();
    expect(focused?.getAttribute('data-mcp-focused')).toBe('true');
    expect(focused?.textContent).toContain('验证示例 MCP');
  });

  it('renders the adapt-mcp-step action and opens the single-step edit drawer with the drift prefill', async () => {
    const container = await mountApp();
    await openRunPreflight(container);

    expect(container.querySelector('[data-mcp-preflight-adapt]')).not.toBeNull();
    click(container, '[data-mcp-preflight-adapt]');
    await flushTasks();
    await flushTasks();

    expect(container.querySelector('[role="alertdialog"][aria-labelledby="run-preflight-title"]')).toBeNull();
    expect(h.stepEditProps.length).toBeGreaterThan(0);
    const props = h.stepEditProps.at(-1);
    expect(props?.['open']).toBe(true);
    expect(props?.['nodeId']).toBe('s-mcp');
    const prefill = String(props?.['initialInstruction'] ?? '');
    expect(prefill).toContain('外部 MCP 工具结构已变化');
    expect(prefill).toContain('已映射参数「query」已被删除');
    expect(prefill).toContain('重新适配参数映射');
    expect(
      container.querySelector('[data-test-step-edit-drawer="s-mcp"]')?.textContent,
    ).toContain('已映射参数「query」已被删除');
  });
});
