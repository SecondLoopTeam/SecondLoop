// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  BlackboardSnapshot,
  GraphIR,
  ModelsResponse,
  ProviderView,
  SkillSummary,
} from '@secondloop/core';

const h = vi.hoisted(() => {
  const textType = { media: 'markdown' as const, cardinality: 'single' as const };
  const step = {
    id: 's1',
    nodeType: 'step' as const,
    label: '写文案',
    kind: 'skill' as const,
    executionTier: 'fast' as const,
    skillRef: { skillId: 'write', skillVersion: '1' },
    inputs: [{ slot: 'in', label: '输入', required: true, dataType: textType }],
    outputs: [{ slot: 'out', label: '输出', required: true, dataType: textType }],
    config: {},
    models: { llm: { modelId: 'dead-llm', source: 'user_selected' as const } },
  };
  const graph: GraphIR = {
    graphId: 'g1',
    version: 1,
    blackboardSchemaVersion: 1,
    nodes: [
      { id: 'a1', nodeType: 'artifact', label: '入口文案', dataType: textType },
      step,
      { id: 'a2', nodeType: 'artifact', label: '成稿', dataType: textType },
    ],
    edges: [
      { id: 'e1', source: 'a1', target: 's1', direction: 'artifact_to_step', kind: 'data', slot: 'in' },
      { id: 'e2', source: 's1', target: 'a2', direction: 'step_to_artifact', kind: 'data', slot: 'out' },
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
  const server: {
    current: {
      graph: GraphIR;
      blackboard: BlackboardSnapshot;
      positions: Record<string, { x: number; y: number }>;
      revision: number;
    };
  } = {
    current: { graph, blackboard: emptyBoard(), positions: {}, revision: 1 },
  };

  const model = (
    over: Partial<ModelsResponse['models'][number]> = {},
  ): ModelsResponse['models'][number] => ({
    id: 'dead-llm',
    providerId: 'p1',
    providerName: '渠道一',
    modelKey: 'dead',
    displayName: '旧语言模型',
    kind: 'llm',
    protocol: 'openai',
    protocolInherited: true,
    capabilities: {
      vision: 'unknown',
      toolCall: true,
      reasoning: { supported: false, tiers: [] },
      inputModalities: ['text'],
      outputModalities: ['text'],
    },
    defaults: {},
    visionState: 'unknown',
    enabled: false,
    sortOrder: 0,
    source: 'db',
    readiness: { ref: 'dead-llm', ok: false, reason: 'disabled', message: '模型已停用' },
    ...over,
  });

  const provider: ProviderView = {
    id: 'p1',
    name: '渠道一',
    protocol: 'openai',
    baseUrl: '',
    hasApiKey: true,
    enabled: true,
    sortOrder: 0,
    source: 'db',
    modelCounts: { llm: 2, image: 0, tts: 0, asr: 0, video: 0 },
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };

  const skill = (name: string): SkillSummary => ({
    uri: `skill://${name}`,
    name,
    description: '',
    role: 'business',
    allowedTools: [],
    executionTier: 'fast',
    inputs: [],
    outputs: [],
    configSchema: [],
  });

  const preflightSource = {
    models: [
      model(),
      model({
        id: 'alt-llm',
        modelKey: 'alt',
        displayName: '可用语言模型',
        enabled: true,
        readiness: { ref: 'alt-llm', ok: true },
      }),
    ],
    providers: [provider],
    defaults: { llmModelId: 'alt-llm' },
  };

  return {
    graph,
    emptyBoard,
    server,
    preflightSource,
    getWorkbench: vi.fn(async () => ({
      graph: server.current.graph,
      blackboard: server.current.blackboard,
      positions: server.current.positions,
      revision: server.current.revision,
      canUndo: false,
      canRedo: false,
    })),
    startRun: vi.fn(async () => ({ runId: 'r1', status: 'queued' as const })),
    listSkills: vi.fn(async () => [skill('write')]),
    loadModelCatalogAndPreflight: vi.fn(async () => ({
      modelCatalog: { byId: {}, byKey: {}, groups: [], defaults: {} },
      preflightSource,
    })),
  };
});

vi.mock('./api.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./api.js')>();
  return {
    ...actual,
    getWorkbench: h.getWorkbench,
    startRun: h.startRun,
    listSkills: h.listSkills,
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

vi.mock('./shell/model-replace-dialog/loader.js', () => ({
  loadModelCatalogAndPreflight: h.loadModelCatalogAndPreflight,
  loadLocalModelsForImport: vi.fn(async () => []),
}));

import { ApiRequestError } from '@secondloop/ui-canvas';
import { App } from './App.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const roots: Array<ReturnType<typeof createRoot>> = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await act(async () => root.unmount());
  document.body.innerHTML = '';
});

beforeEach(() => {
  h.server.current = {
    graph: h.graph,
    blackboard: h.emptyBoard(),
    positions: {},
    revision: 1,
  };
  h.getWorkbench.mockClear();
  h.startRun.mockReset();
  h.startRun.mockResolvedValue({ runId: 'r1', status: 'queued' });
  h.listSkills.mockClear();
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

describe('RunPreflightDialog 422 refresh (Issue #64 P2-7)', () => {
  it('reloads the catalogue, drops the stale alternative and shows the reason on a 422', async () => {
    const refreshedSource = {
      ...h.preflightSource,
      models: h.preflightSource.models.map((item) =>
        item.id === 'alt-llm'
          ? {
              ...item,
              enabled: false,
              readiness: {
                ref: 'alt-llm',
                ok: false,
                reason: 'disabled' as const,
                message: '模型已停用',
              },
            }
          : item,
      ),
    };
    h.loadModelCatalogAndPreflight
      .mockResolvedValueOnce({
        modelCatalog: { byId: {}, byKey: {}, groups: [], defaults: {} },
        preflightSource: h.preflightSource,
      })
      .mockResolvedValueOnce({
        modelCatalog: { byId: {}, byKey: {}, groups: [], defaults: {} },
        preflightSource: refreshedSource,
      });
    h.startRun.mockRejectedValueOnce(
      new ApiRequestError(422, { error: '替代模型刚被停用，请重新选择' }),
    );
    const container = await mountApp();

    expect(h.loadModelCatalogAndPreflight).toHaveBeenCalledTimes(1);

    await act(async () => {
      buttonByText(container, '运行').dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flushTasks();
    await flushTasks();

    expect(container.textContent).toContain('运行前检查');
    // Before the 422 the (still stale) alternative is offered.
    const firstSelect = container.querySelector<HTMLSelectElement>(
      '[data-model-replace-row="s1:llm"] select',
    );
    expect(Array.from(firstSelect?.options ?? []).map((option) => option.value)).toContain(
      'alt-llm',
    );
    await act(async () => {
      buttonByText(container, '替换并开始运行').dispatchEvent(
        new MouseEvent('click', { bubbles: true }),
      );
    });
    await flushTasks();
    await flushTasks();

    expect(h.startRun).toHaveBeenCalledTimes(1);
    expect(h.loadModelCatalogAndPreflight).toHaveBeenCalledTimes(2);
    expect(container.querySelector('[data-preflight-error="true"]')?.textContent).toContain(
      '替代模型刚被停用，请重新选择',
    );
    expect(container.textContent).toContain('运行前检查');

    // After the refresh the now-disabled alternative is gone, so the row offers no dead-end
    // select and the footer still routes the operator to the settings centre.
    const refreshedRow = container.querySelector('[data-model-replace-row="s1:llm"]');
    expect(refreshedRow?.querySelector('select')).toBeNull();
    expect(refreshedRow?.textContent).toContain('暂无可用语言模型');
    expect(container.textContent).toContain('前往设置中心管理模型');
    expect(buttonByText(container, '替换并开始运行').disabled).toBe(true);
  });
});
