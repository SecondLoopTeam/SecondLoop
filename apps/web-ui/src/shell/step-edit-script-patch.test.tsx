// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StepEditDrawer } from './StepEditDrawer.js';

/**
 * R2a P1-2 regression: an `autoApply=false` preview that carries companion-script patches must
 * forward `scriptsPatches` to BOTH the dry-run preview and the real apply — otherwise clicking
 * 「应用到画布」 would silently drop every script change. Also pins that a scripts-only batch is
 * NOT treated as "no change" (empty card), because it does change the draft.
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

const NODE_ID = 'scrape';
const TASK_BASE = 3;
const SCRIPTS_PATCH = { nodeId: NODE_ID, upsert: { 'build_report.mjs': 'console.log(1)' } };

interface FakeStreamInstance {
  url: string;
  onopen: (() => void) | null;
  onmessage: ((message: { data: string }) => void) | null;
  onerror: (() => void) | null;
  emit(event: unknown): void;
  close(): void;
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
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

let taskInstruction = '要求输出每个视频的链接';

function taskSummary() {
  return {
    id: 't1',
    graphId: 'g',
    nodeId: NODE_ID,
    status: 'ready',
    round: 1,
    baseRevision: TASK_BASE,
    instruction: taskInstruction,
    errorCode: null,
    createdAt: 1000,
    updatedAt: 2000,
  };
}

beforeEach(() => {
  taskInstruction = '要求输出每个视频的链接';
  FakeEventSource.instances = [];
  (globalThis as { EventSource?: unknown }).EventSource = FakeEventSource;
  mocks.mutateWorkbench.mockReset();
  mocks.getWorkbench.mockReset();
  mocks.mutateWorkbench.mockResolvedValue({
    graph: {},
    blackboard: {},
    diff: {},
    diagnostics: [],
    issues: [],
    fieldChanges: [],
    modelNotices: [],
    canUndo: true,
    canRedo: false,
  });
  const fetchMock = vi.fn(async (input: unknown, init?: { method?: string }) => {
    const url = typeof input === 'string' ? input : String((input as { url?: string }).url ?? input);
    const method = (init?.method ?? 'GET').toUpperCase();
    if (method === 'GET' && url.includes('/step-edit-tasks?graphId=')) return jsonResponse([taskSummary()]);
    if (method === 'POST' && /\/step-edit-tasks\/[^/]+\/finalize$/.test(url)) return jsonResponse({ ok: true });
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

describe('useStepEditTaskStream — scriptsPatches pass-through (R2a P1-2)', () => {
  it('forwards scriptsPatches on the dry-run preview and the real apply, and treats it as a real change', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);
    const onApplied = vi.fn();
    await act(async () => {
      root.render(
        <StepEditDrawer
          graphId="g"
          nodeId={NODE_ID}
          nodeLabel="抓取主页视频点赞数"
          open
          baseRevision={TASK_BASE}
          onClose={() => undefined}
          onOpenNodeDetail={() => undefined}
          onApplied={onApplied}
        />,
      );
    });
    await settle();

    const source = FakeEventSource.instances.at(-1);
    expect(source).toBeDefined();
    await act(async () => {
      source?.onopen?.();
      source?.emit({
        seq: 5,
        ts: 1500,
        taskId: 't1',
        kind: 'draft_ready',
        phase: 'ready',
        payload: { mutations: [], summary: '仅更新伴随脚本', scriptsPatches: [SCRIPTS_PATCH] },
      });
    });
    await settle();

    // Preview: the dry-run carries the script patches (mutations are empty).
    const previewCall = mocks.mutateWorkbench.mock.calls.find(
      (call) => (call[0] as { dryRun?: boolean }).dryRun === true,
    );
    expect(previewCall).toBeDefined();
    const previewArgs = previewCall?.[0] as { dryRun: boolean; scriptsPatches?: unknown; mutations?: unknown };
    expect(previewArgs.scriptsPatches).toEqual([SCRIPTS_PATCH]);
    expect(previewArgs.mutations).toEqual([]);

    // A scripts-only batch is substantive: the drawer shows the preview, not the empty card.
    expect(container.querySelector('[data-step-edit-state="preview"]')).not.toBeNull();
    expect(container.querySelector('[data-step-empty="true"]')).toBeNull();

    // Apply: the real write also carries the script patches.
    const applyButton = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === '应用本次修改',
    ) as HTMLButtonElement | undefined;
    expect(applyButton).toBeDefined();
    await act(async () => {
      applyButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await settle();

    const applyCall = mocks.mutateWorkbench.mock.calls.find(
      (call) => (call[0] as { dryRun?: boolean }).dryRun === false,
    );
    expect(applyCall).toBeDefined();
    const applyArgs = applyCall?.[0] as { dryRun: boolean; scriptsPatches?: unknown; mutations?: unknown };
    expect(applyArgs.scriptsPatches).toEqual([SCRIPTS_PATCH]);
    expect(applyArgs.mutations).toEqual([]);
    expect(onApplied).toHaveBeenCalledTimes(1);
  });
  async function applyWithDraftSummary(summary: string): Promise<unknown> {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => {
      root.render(
        <StepEditDrawer
          graphId="g"
          nodeId={NODE_ID}
          nodeLabel="抓取主页视频点赞数"
          open
          baseRevision={TASK_BASE}
          onClose={() => undefined}
          onOpenNodeDetail={() => undefined}
          onApplied={() => undefined}
        />,
      );
    });
    await settle();
    const source = FakeEventSource.instances.at(-1);
    await act(async () => {
      source?.onopen?.();
      source?.emit({
        seq: 5,
        ts: 1500,
        taskId: 't1',
        kind: 'draft_ready',
        phase: 'ready',
        payload: { mutations: [], summary, scriptsPatches: [SCRIPTS_PATCH] },
      });
    });
    await settle();
    const applyButton = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === '应用本次修改',
    ) as HTMLButtonElement | undefined;
    expect(applyButton).toBeDefined();
    await act(async () => {
      applyButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await settle();
    const applyCall = mocks.mutateWorkbench.mock.calls.find(
      (call) => (call[0] as { dryRun?: boolean }).dryRun === false,
    );
    expect(applyCall).toBeDefined();
    return applyCall?.[0];
  }

  it('P1-6: prefers the AI summary as changeSummary when present', async () => {
    const args = (await applyWithDraftSummary('调整了翻页兜底')) as { changeSummary?: string };
    expect(args.changeSummary).toBe('调整了翻页兜底');
  });

  it('P1-6: falls back to the operator instructionText when the draft has no summary', async () => {
    taskInstruction = '改用翻页兜底策略再试一次';
    const args = (await applyWithDraftSummary('')) as { changeSummary?: string };
    expect(args.changeSummary).toBe('改用翻页兜底策略再试一次');
  });

  it('P1-6: omits changeSummary when both summary and instructionText are empty', async () => {
    taskInstruction = '';
    const args = (await applyWithDraftSummary('')) as Record<string, unknown>;
    expect('changeSummary' in args).toBe(false);
  });

});
