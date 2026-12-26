// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StepEditDrawer, StepEditDrawerView } from './StepEditDrawer.js';
import { initStepEditView } from './step-edit-types.js';
import type { StepEditView } from './step-edit-types.js';

/**
 * UX-R1-FIX regressions (Issue #82):
 * - the canvas badge/capsule projection is refreshed immediately on action success and on
 *   every stream status transition (no 3s poll latency);
 * - the instruction summary only offers 展开/收起 when it actually overflows two lines.
 */

const mocks = vi.hoisted(() => ({
  mutateWorkbench: vi.fn(),
  getWorkbench: vi.fn(),
}));

vi.mock('../api.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api.js')>();
  return {
    ...actual,
    mutateWorkbench: mocks.mutateWorkbench,
    getWorkbench: mocks.getWorkbench,
    operatorToken: () => '',
  };
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

interface FakeStreamInstance {
  url: string;
  onopen: (() => void) | null;
  onmessage: ((message: { data: string }) => void) | null;
  onerror: (() => void) | null;
  closed: boolean;
  emit(event: unknown): void;
}

class FakeEventSource implements FakeStreamInstance {
  static instances: FakeEventSource[] = [];
  url: string;
  onopen: (() => void) | null = null;
  onmessage: ((message: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  closed = false;
  constructor(url: string) {
    this.url = url;
    FakeEventSource.instances.push(this);
  }
  emit(event: unknown): void {
    this.onmessage?.({ data: JSON.stringify(event) });
  }
  close(): void {
    this.closed = true;
  }
}

const roots: Array<ReturnType<typeof createRoot>> = [];

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function summary(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 't1',
    graphId: 'g',
    nodeId: 'n',
    status: 'running',
    round: 1,
    baseRevision: 2,
    instruction: '把价格字段统一转为人民币',
    errorCode: null,
    createdAt: 1000,
    updatedAt: 2000,
    ...over,
  };
}

beforeEach(() => {
  FakeEventSource.instances = [];
  (globalThis as { EventSource?: unknown }).EventSource = FakeEventSource;
  mocks.mutateWorkbench.mockReset();
  mocks.getWorkbench.mockReset();
});

afterEach(async () => {
  for (const root of roots.splice(0)) {
    await act(async () => {
      root.unmount();
    });
  }
  document.body.innerHTML = '';
  delete (globalThis as { EventSource?: unknown }).EventSource;
});

async function settle(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function buttonByText(container: HTMLElement, text: string): HTMLButtonElement | undefined {
  return Array.from(container.querySelectorAll('button')).find(
    (button) => (button.textContent ?? '').trim() === text,
  );
}

function setTextareaValue(textarea: HTMLTextAreaElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
  setter?.call(textarea, value);
  textarea.dispatchEvent(new Event('input', { bubbles: true }));
}

const runningView = (instruction: string): StepEditView => ({
  ...initStepEditView('g', 'n', instruction),
  status: 'running',
  startedAt: 1000,
});

describe('StepEditDrawerView — instruction summary overflow (P2)', () => {
  it('shows 展开/收起 only when the summary actually overflows two lines', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);
    const renderView = async (instruction: string): Promise<void> => {
      await act(async () => {
        root.render(
          <StepEditDrawerView
            view={runningView(instruction)}
            nodeLabel="抓取商品详情"
            baseRevision={2}
            onStart={() => undefined}
            onStop={() => undefined}
            onContinueWith={() => undefined}
            onRetry={() => undefined}
            onRegenerate={() => undefined}
            onDiscard={() => undefined}
            onApply={() => undefined}
            onClose={() => undefined}
            onOpenNodeDetail={() => undefined}
          />,
        );
      });
    };

    await renderView('短指令');
    expect(buttonByText(container, '展开')).toBeUndefined();
    expect(buttonByText(container, '收起')).toBeUndefined();

    const paragraph = container.querySelector('[data-step-instruction-summary="true"]') as HTMLElement;
    Object.defineProperty(paragraph, 'scrollHeight', { configurable: true, value: 80 });
    Object.defineProperty(paragraph, 'clientHeight', { configurable: true, value: 40 });
    // Re-render with a new instruction so the measuring effect runs against the real overflow.
    await renderView('一条很长很长的修改指令');
    const expand = buttonByText(container, '展开');
    expect(expand).toBeDefined();

    await act(async () => {
      expand?.click();
    });
    expect(buttonByText(container, '收起')).toBeDefined();
    expect(paragraph.className).not.toContain('line-clamp-2');

    await act(async () => {
      buttonByText(container, '收起')?.click();
    });
    expect(buttonByText(container, '展开')).toBeDefined();
  });
});

describe('StepEditDrawer — immediate badge/capsule sync (P1)', () => {
  function installFetch(
    initial: Array<Record<string, unknown>>,
    failFinalizeTimes = 0,
  ): {
    tasks: Array<Record<string, unknown>>;
    calls: string[];
  } {
    const state = { tasks: [...initial], calls: [] as string[] };
    let finalizeFailuresLeft = failFinalizeTimes;
    (globalThis as { fetch?: unknown }).fetch = vi.fn(
      async (input: unknown, init?: { method?: string; body?: string }) => {
        const url = typeof input === 'string' ? input : String((input as { url?: string }).url ?? input);
        const method = (init?.method ?? 'GET').toUpperCase();
        state.calls.push(`${method} ${url}`);
        if (method === 'GET' && url.includes('/step-edit-tasks?graphId=')) {
          return jsonResponse(state.tasks);
        }
        if (method === 'POST' && /\/step-edit-tasks$/.test(url)) {
          const created = summary({ id: 't-new', status: 'queued', round: 0 });
          state.tasks = [created];
          return jsonResponse({ taskId: 't-new' }, 202);
        }
        if (method === 'POST' && /\/step-edit-tasks\/[^/]+\/stop$/.test(url)) {
          state.tasks = state.tasks.map((task) => ({ ...task, status: 'stopped' }));
          return jsonResponse({ ok: true });
        }
        if (method === 'POST' && /\/step-edit-tasks\/[^/]+\/finalize$/.test(url)) {
          if (finalizeFailuresLeft > 0) {
            finalizeFailuresLeft -= 1;
            return jsonResponse({ error: '结算服务暂时不可用' }, 500);
          }
          const body = JSON.parse(init?.body ?? '{}') as { outcome?: string };
          state.tasks = body.outcome === 'applied' ? [] : [];
          return jsonResponse({ ok: true, status: body.outcome === 'applied' ? 'applied' : 'abandoned' });
        }
        if (method === 'POST' && /\/step-edit-tasks\/[^/]+\/(continue|retry)$/.test(url)) {
          state.tasks = state.tasks.map((task) => ({ ...task, status: 'running' }));
          return jsonResponse({ ok: true });
        }
        throw new Error(`unexpected fetch ${method} ${url}`);
      },
    );
    return state;
  }

  async function mount(
    onTaskStateChange: () => void,
    onApplied: () => void = () => undefined,
    onClose: () => void = () => undefined,
  ): Promise<HTMLDivElement> {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => {
      root.render(
        <StepEditDrawer
          graphId="g"
          nodeId="n"
          nodeLabel="抓取商品详情"
          open
          baseRevision={2}
          onClose={onClose}
          onOpenNodeDetail={() => undefined}
          onApplied={onApplied}
          onTaskStateChange={onTaskStateChange}
        />,
      );
    });
    await settle();
    return container;
  }

  it('notifies immediately on start success and on a stream status transition', async () => {
    installFetch([]);
    const onTaskStateChange = vi.fn();
    const container = await mount(onTaskStateChange);

    const textarea = container.querySelector('textarea') as HTMLTextAreaElement;
    await act(async () => {
      setTextareaValue(textarea, '把超时调到 30 秒');
    });
    await act(async () => {
      buttonByText(container, '开始 AI 修改')?.click();
    });
    await settle();
    expect(onTaskStateChange).toHaveBeenCalledTimes(1);

    const source = FakeEventSource.instances.at(-1);
    expect(source).toBeDefined();
    const before = onTaskStateChange.mock.calls.length;
    await act(async () => {
      source?.emit({
        seq: 1,
        ts: 1000,
        taskId: 't-new',
        kind: 'stage',
        phase: 'loading_capabilities',
        payload: { status: 'started' },
      });
    });
    expect(onTaskStateChange.mock.calls.length).toBeGreaterThan(before);

    const afterRunning = onTaskStateChange.mock.calls.length;
    await act(async () => {
      source?.emit({
        seq: 2,
        ts: 1200,
        taskId: 't-new',
        kind: 'stopped',
        phase: 'stopped',
        payload: {},
      });
    });
    expect(onTaskStateChange.mock.calls.length).toBeGreaterThan(afterRunning);
  });

  it('notifies immediately when 停止修改 succeeds, without waiting for the stream or poll', async () => {
    const fetchState = installFetch([summary({ id: 't1', status: 'running' })]);
    const onTaskStateChange = vi.fn();
    const container = await mount(onTaskStateChange);
    const source = FakeEventSource.instances.at(-1);
    await act(async () => {
      source?.emit({
        seq: 1,
        ts: 1000,
        taskId: 't1',
        kind: 'stage',
        phase: 'loading_capabilities',
        payload: { status: 'started' },
      });
    });
    const before = onTaskStateChange.mock.calls.length;
    await act(async () => {
      buttonByText(container, '停止修改')?.click();
    });
    await settle();
    expect(fetchState.calls.some((call) => call.includes('/step-edit-tasks/t1/stop'))).toBe(true);
    expect(onTaskStateChange.mock.calls.length).toBeGreaterThan(before);
  });

  it('notifies immediately when discard finalizes the task as abandoned', async () => {
    const fetchState = installFetch([summary({ id: 't1', status: 'ready' })]);
    mocks.mutateWorkbench.mockResolvedValue({
      graph: {},
      blackboard: {},
      diff: {},
      diagnostics: [],
      issues: [],
      fieldChanges: [{ scope: 'config', kind: 'modify', before: 1, after: 2, label: '参数 timeoutMs' }],
      modelNotices: [],
      canUndo: true,
      canRedo: false,
    });
    const onTaskStateChange = vi.fn();
    const container = await mount(onTaskStateChange);
    const source = FakeEventSource.instances.at(-1);
    await act(async () => {
      source?.emit({
        seq: 5,
        ts: 1500,
        taskId: 't1',
        kind: 'draft_ready',
        phase: 'ready',
        payload: {
          mutations: [{ kind: 'renameStep', nodeId: 'n', label: '新名称' }],
          summary: '改名',
        },
      });
    });
    await settle();
    const before = onTaskStateChange.mock.calls.length;
    await act(async () => {
      buttonByText(container, '放弃本次修改')?.click();
    });
    await settle();
    expect(fetchState.calls.some((call) => call.includes('/finalize'))).toBe(true);
    expect(onTaskStateChange.mock.calls.length).toBeGreaterThan(before);
  });

  it('notifies immediately when apply finalizes the task as applied', async () => {
    const fetchState = installFetch([summary({ id: 't1', status: 'ready' })]);
    mocks.mutateWorkbench.mockResolvedValue({
      graph: {},
      blackboard: {},
      diff: {},
      diagnostics: [],
      issues: [],
      fieldChanges: [{ scope: 'config', kind: 'modify', before: 1, after: 2, label: '参数 timeoutMs' }],
      modelNotices: [],
      canUndo: true,
      canRedo: false,
    });
    const onTaskStateChange = vi.fn();
    const onApplied = vi.fn();
    const container = await mount(onTaskStateChange, onApplied);
    const source = FakeEventSource.instances.at(-1);
    await act(async () => {
      source?.emit({
        seq: 5,
        ts: 1500,
        taskId: 't1',
        kind: 'draft_ready',
        phase: 'ready',
        payload: {
          mutations: [{ kind: 'renameStep', nodeId: 'n', label: '新名称' }],
          summary: '改名',
        },
      });
    });
    await settle();
    const before = onTaskStateChange.mock.calls.length;
    await act(async () => {
      buttonByText(container, '应用本次修改')?.click();
    });
    await settle();
    expect(fetchState.calls.some((call) => call.includes('/finalize'))).toBe(true);
    expect(onTaskStateChange.mock.calls.length).toBeGreaterThan(before);
    expect(onApplied).toHaveBeenCalled();
  });

  // Issue #147 P1-4/finalize: retry settles without re-applying.
  function appliedPreview() {
    return {
      graph: {},
      blackboard: {},
      diff: {},
      diagnostics: [],
      issues: [],
      fieldChanges: [
        { scope: 'config', kind: 'modify', before: 1, after: 2, label: '参数 timeoutMs' },
      ],
      modelNotices: [],
      canUndo: true,
      canRedo: false,
    };
  }

  it('retries finalize without re-applying and stays re-enterable on repeated failure', async () => {
    const fetchState = installFetch([summary({ id: 't1', status: 'ready' })], 2);
    mocks.mutateWorkbench.mockResolvedValue(appliedPreview());
    const onApplied = vi.fn();
    const container = await mount(() => undefined, onApplied);
    const source = FakeEventSource.instances.at(-1);
    await act(async () => {
      source?.emit({
        seq: 5,
        ts: 1500,
        taskId: 't1',
        kind: 'draft_ready',
        phase: 'ready',
        payload: {
          mutations: [{ kind: 'renameStep', nodeId: 'n', label: '新名称' }],
          summary: '改名',
        },
      });
    });
    await settle();
    await act(async () => {
      buttonByText(container, '应用本次修改')?.click();
    });
    await settle();
    expect(container.querySelector('[data-step-finalize-error="true"]')).not.toBeNull();
    expect(onApplied).toHaveBeenCalledTimes(1);
    const applyCallsAfterFirst = mocks.mutateWorkbench.mock.calls.length;

    // First retry also fails: the banner stays and the button remains re-enterable.
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-step-finalize-retry="true"]')?.click();
    });
    await settle();
    expect(container.querySelector('[data-step-finalize-error="true"]')).not.toBeNull();
    expect(mocks.mutateWorkbench.mock.calls.length).toBe(applyCallsAfterFirst);

    // Second retry succeeds; workbench apply is never re-invoked.
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-step-finalize-retry="true"]')?.click();
    });
    await settle();
    expect(container.querySelector('[data-step-finalize-error="true"]')).toBeNull();
    expect(mocks.mutateWorkbench.mock.calls.length).toBe(applyCallsAfterFirst);
    expect(fetchState.calls.filter((call) => call.includes('/finalize')).length).toBe(3);
    expect(onApplied).toHaveBeenCalledTimes(1);
  });
});
