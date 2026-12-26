// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiRequestError } from '@secondloop/ui-canvas';
import { StepEditDrawer, StepEditDrawerView } from './StepEditDrawer.js';
import { initStepEditView } from './step-edit-types.js';

/**
 * The real-chain P1-1 regression (Issue #82): the drawer wrapper + SSE hook, driven end to end
 * against a mocked control plane. These pin the two things a crafted `conflict={true}` prop
 * cannot: (1) `setConflict(true)` is reachable from an actual 409 on the preview dry-run, and
 * (2) apply uses the revision the proposal was generated from (the task's `baseRevision`), not a
 * newer revision the drawer observed after the canvas changed — so a stale proposal 409s instead
 * of silently overwriting the operator's edits.
 *
 * No @testing-library/react in this repo: mount with `react-dom/client` + `act`, the same pattern
 * `build-workspace.test.tsx` uses.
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

const TASK_BASE = 3;
const DRAWER_REVISION = 5; // the canvas moved on after the task was generated at TASK_BASE
const NODE_ID = 'n';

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
let finalizeCalls = 0;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

const taskSummary = {
  id: 't1',
  graphId: 'g',
  nodeId: NODE_ID,
  status: 'ready',
  round: 1,
  baseRevision: TASK_BASE,
  instruction: '把价格字段统一转为人民币',
  errorCode: null,
  createdAt: 1000,
  updatedAt: 2000,
};

beforeEach(() => {
  FakeEventSource.instances = [];
  finalizeCalls = 0;
  (globalThis as { EventSource?: unknown }).EventSource = FakeEventSource;
  mocks.mutateWorkbench.mockReset();
  mocks.getWorkbench.mockReset();

  const fetchMock = vi.fn(async (input: unknown, init?: { method?: string }) => {
    const url = typeof input === 'string' ? input : String((input as { url?: string }).url ?? input);
    const method = (init?.method ?? 'GET').toUpperCase();
    if (method === 'GET' && url.includes('/step-edit-tasks?graphId=')) {
      return jsonResponse([taskSummary]);
    }
    if (method === 'POST' && /\/step-edit-tasks\/[^/]+\/finalize$/.test(url)) {
      finalizeCalls += 1;
      return jsonResponse({ ok: true });
    }
    throw new Error(`unexpected fetch ${method} ${url}`);
  });
  (globalThis as { fetch?: unknown }).fetch = fetchMock;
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

async function mountDrawer(): Promise<{
  container: HTMLDivElement;
  onApplied: ReturnType<typeof vi.fn>;
  onClose: ReturnType<typeof vi.fn>;
}> {
  const onApplied = vi.fn();
  const onClose = vi.fn();
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => {
    root.render(
      <StepEditDrawer
        graphId="g"
        nodeId={NODE_ID}
        nodeLabel="抓取商品详情"
        open
        baseRevision={DRAWER_REVISION}
        onClose={onClose}
        onOpenNodeDetail={() => undefined}
        onApplied={onApplied}
      />,
    );
  });
  await settle();
  return { container, onApplied, onClose };
}

const draftReady = {
  seq: 5,
  ts: 1500,
  taskId: 't1',
  kind: 'draft_ready',
  phase: 'ready',
  payload: { mutations: [{ kind: 'renameStep', nodeId: NODE_ID, label: '新名称' }], summary: '改名' },
};

const previewResponse = {
  graph: {},
  blackboard: {},
  diff: {},
  diagnostics: [],
  issues: [],
  fieldChanges: [{ scope: 'config', kind: 'modify', before: 1, after: 2, label: '参数 timeoutMs' }],
  modelNotices: ['步骤「抓取商品详情」的模型槽位 llm 已由用户手动指定，主 Agent 不能更改这个模型槽位'],
  canUndo: true,
  canRedo: false,
};

function buttonByText(container: HTMLElement, text: string): HTMLButtonElement {
  const match = Array.from(container.querySelectorAll('button')).find(
    (button) => button.textContent?.trim() === text,
  );
  if (match === undefined) throw new Error(`button not found: ${text}`);
  return match;
}

describe('StepEditDrawer — 409 keep-canvas chain (P1-1)', () => {
  it('sets the conflict state (not just an action error) when the preview dry-run 409s', async () => {
    mocks.mutateWorkbench.mockRejectedValue(new ApiRequestError(409, { error: 'revision_conflict' }));

    const { container, onApplied } = await mountDrawer();
    const source = FakeEventSource.instances.at(-1);
    expect(source).toBeDefined();

    await act(async () => {
      source?.onopen?.();
      source?.emit(draftReady);
    });
    await settle();

    // The dry-run used the task's own base revision (3), never the drawer's observed revision (5).
    expect(mocks.mutateWorkbench).toHaveBeenCalledWith(
      expect.objectContaining({ dryRun: true, baseRevision: TASK_BASE }),
    );
    // A 409 on preview reaches the real conflict recovery UI.
    expect(container.querySelector('[data-step-edit-state="conflict"]')).not.toBeNull();
    expect(container.querySelector('[data-step-recovery-banner="conflict"]')).not.toBeNull();
    // Nothing was applied.
    expect(onApplied).not.toHaveBeenCalled();
    expect(finalizeCalls).toBe(0);
  });

  it('applies against the task base revision, so a stale proposal 409s and is not applied', async () => {
    mocks.mutateWorkbench.mockImplementation(async (request: { dryRun?: boolean }) => {
      if (request.dryRun === true) return previewResponse;
      throw new ApiRequestError(409, { error: 'revision_conflict' });
    });

    const { container, onApplied } = await mountDrawer();
    const source = FakeEventSource.instances.at(-1);
    await act(async () => {
      source?.onopen?.();
      source?.emit(draftReady);
    });
    await settle();

    // The preview rendered, including the protected-model notice from the dry-run response (P2-1).
    expect(container.querySelector('[data-step-edit-state="preview"]')).not.toBeNull();
    expect(container.querySelector('[data-step-model-notices="true"]')).not.toBeNull();
    expect(container.textContent).toContain('已保护你的手动指定模型');

    await act(async () => {
      buttonByText(container, '应用本次修改').click();
    });
    await settle();

    // Apply used the task's generation revision (3) even though the drawer was told the current
    // draft is at 5 — that stale base is exactly what makes the server refuse with a 409.
    expect(mocks.mutateWorkbench).toHaveBeenCalledWith(
      expect.objectContaining({ dryRun: false, baseRevision: TASK_BASE }),
    );
    expect(container.querySelector('[data-step-edit-state="conflict"]')).not.toBeNull();
    expect(onApplied).not.toHaveBeenCalled();
    // A refused apply never finalizes the task as applied.
    expect(finalizeCalls).toBe(0);
  });
});

describe('StepEditDrawerView — paused repair continues via /continue (P2-4)', () => {
  it('calls onContinueWith with no new instruction from the 继续尝试修复 button', async () => {
    const onContinueWith = vi.fn();
    const onRetry = vi.fn();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => {
      root.render(
        <StepEditDrawerView
          view={{ ...initStepEditView('g', NODE_ID, '把超时调到 30 秒'), status: 'paused' }}
          nodeLabel="抓取商品详情"
          baseRevision={DRAWER_REVISION}
          onStart={() => undefined}
          onStop={() => undefined}
          onContinueWith={onContinueWith}
          onRetry={onRetry}
          onRegenerate={() => undefined}
          onDiscard={() => undefined}
          onApply={() => undefined}
          onClose={() => undefined}
          onOpenNodeDetail={() => undefined}
        />,
      );
    });

    await act(async () => {
      buttonByText(container, '继续尝试修复').click();
    });

    expect(onContinueWith).toHaveBeenCalledWith('');
    expect(onRetry).not.toHaveBeenCalled();
  });
});
