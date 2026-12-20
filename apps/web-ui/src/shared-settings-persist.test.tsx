// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  BlackboardSnapshot,
  GraphIR,
  GraphMutation,
  SecretRef,
  SharedAssetMeta,
  SharedParamMeta,
} from '@secondloop/core';

/**
 * FIX-D (Issue #33 UX P0): a manual shared-settings edit must be *written to the draft*, not
 * dry-run into an AI preview sheet.
 *
 * The bug: `handleBlackboardChange` / `handleUploadSharedAssets` went through `propose()` →
 * `mutateWorkbench({ dryRun: true })`, and because a pure blackboard change touches no node or
 * edge the preview counted it as "nothing", disabled Apply, and the value was lost on refresh.
 * These tests mount the whole shell, drive the real shared-settings rail, and assert the
 * persisted call is a non-dry-run `mutateWorkbench` with a `setBlackboard` mutation, that no
 * preview sheet/banner appears, and that the value survives a reload.
 */

const h = vi.hoisted(() => {
  const graph: GraphIR = { graphId: 'g1', version: 1, blackboardSchemaVersion: 1, nodes: [], edges: [] };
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
  } = { current: { graph, blackboard: emptyBoard(), positions: {}, revision: 1 } };

  function mergeSetBlackboard(board: BlackboardSnapshot, mutations: GraphMutation[]): BlackboardSnapshot {
    const entries: Record<string, unknown> = { ...(board.entries ?? {}) };
    const assetUris: Record<string, string> = { ...(board.assetUris ?? {}) };
    const params: SharedParamMeta[] = [...(board.params ?? [])];
    const secretRefs: Record<string, SecretRef> = { ...(board.secretRefs ?? {}) };
    const assets: SharedAssetMeta[] = [...(board.assets ?? [])];
    for (const mutation of mutations) {
      if (mutation.kind !== 'setBlackboard') continue;
      Object.assign(entries, mutation.entries ?? {});
      Object.assign(assetUris, mutation.assetUris ?? {});
      for (const param of mutation.params ?? []) {
        const index = params.findIndex((candidate) => candidate.key === param.key);
        if (index >= 0) params[index] = { ...params[index], ...param };
        else params.push(param);
      }
      for (const asset of mutation.assets ?? []) {
        const index = assets.findIndex((candidate) => candidate.slotId === asset.slotId);
        if (index >= 0) assets[index] = asset;
        else assets.push(asset);
      }
      for (const key of mutation.removeKeys ?? []) {
        delete entries[key];
        delete secretRefs[key];
        for (let i = params.length - 1; i >= 0; i -= 1) if (params[i]?.key === key) params.splice(i, 1);
        for (let i = assets.length - 1; i >= 0; i -= 1) if (assets[i]?.slotId === key) assets.splice(i, 1);
      }
    }
    return { ...board, entries, assetUris, params, secretRefs, assets };
  }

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
        diff: { addedNodes: [], removedNodeIds: [], modifiedNodes: [], addedEdges: [], removedEdgeIds: [], modifiedEdges: [], variants: [], promotedSkillIds: [], blackboardChanged: true },
        diagnostics: [],
        issues: [],
        canUndo: false,
        canRedo: false,
      };
    }
    server.current.blackboard = mergeSetBlackboard(server.current.blackboard, request.mutations);
    server.current.revision += 1;
    return {
      revision: server.current.revision,
      graph: server.current.graph,
      blackboard: server.current.blackboard,
      diff: { addedNodes: [], removedNodeIds: [], modifiedNodes: [], addedEdges: [], removedEdgeIds: [], modifiedEdges: [], variants: [], promotedSkillIds: [], blackboardChanged: true },
      diagnostics: [],
      issues: [],
      canUndo: true,
      canRedo: false,
    };
  });

  return { graph, emptyBoard, server, getWorkbench, mutateWorkbench };
});

vi.mock('./api.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./api.js')>();
  return {
    ...actual,
    getWorkbench: h.getWorkbench,
    mutateWorkbench: h.mutateWorkbench,
    listWorkflows: vi.fn(async () => ({ workflows: [{ graphId: 'g1', name: 'W', createdAt: '', updatedAt: '', nodeCount: 0 }], activeGraphId: 'g1' })),
    listWorkflowTemplates: vi.fn(async () => ({ templates: [] })),
    listSkills: vi.fn(async () => []),
    listRuns: vi.fn(async () => ({ runs: [] })),
    listPendingApprovals: vi.fn(async () => ({ approvals: [] })),
    listBrowserProfiles: vi.fn(async () => ({ profiles: [] })),
    listDeliverables: vi.fn(async () => ({ deliverables: [] })),
    getSettings: vi.fn(async () => ({ agent: {}, fastText: {}, image: {}, ready: { agent: true, fastText: true, image: true } })),
  };
});

import { App } from './App.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const roots: Array<ReturnType<typeof createRoot>> = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await act(async () => root.unmount());
  document.body.innerHTML = '';
  vi.useRealTimers();
});

beforeEach(() => {
  h.server.current = { graph: h.graph, blackboard: h.emptyBoard(), positions: {}, revision: 1 };
  h.getWorkbench.mockClear();
  h.mutateWorkbench.mockClear();
});

async function mountApp(): Promise<HTMLDivElement> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => {
    root.render(<App />);
  });
  await act(async () => { await Promise.resolve(); });
  return container;
}

function buttonByAria(container: HTMLElement, label: string): HTMLButtonElement | undefined {
  return container.querySelector(`button[aria-label="${label}"]`) as HTMLButtonElement | undefined;
}

async function click(el: HTMLElement | undefined): Promise<void> {
  if (el === undefined) throw new Error('element not found');
  await act(async () => {
    el.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
}

function setInputValue(input: HTMLInputElement, value: string): void {
  const descriptor = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input) as object, 'value');
  descriptor?.set?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

/** Open the collapsed shared-settings rail. */
async function openRail(container: HTMLElement): Promise<void> {
  const trigger = Array.from(container.querySelectorAll('button')).find((candidate) =>
    (candidate.textContent ?? '').includes('共享设定'),
  );
  await click(trigger as HTMLButtonElement | undefined);
}

/** Flush the 600ms blackboard debounce and the async persist that follows it. */
async function flushDebouncedWrite(): Promise<void> {
  await act(async () => {
    vi.advanceTimersByTime(700);
  });
  await act(async () => { await Promise.resolve(); });
  await act(async () => { await Promise.resolve(); });
}

describe('manual shared-settings edits persist directly (non-dry-run)', () => {
  it('adds a normal parameter through a non-dry-run setBlackboard write, never a preview', async () => {
    vi.useFakeTimers();
    const container = await mountApp();
    await openRail(container);

    const keyInput = container.querySelector('input[aria-label="新参数名"]') as HTMLInputElement;
    const valueInput = container.querySelector('input[aria-label="新参数值"]') as HTMLInputElement;
    expect(keyInput).not.toBeNull();
    expect(valueInput).not.toBeNull();
    await act(async () => {
      setInputValue(keyInput, '报告语言');
      setInputValue(valueInput, '简体中文');
    });
    const form = keyInput.closest('form');
    if (form === null) throw new Error('new-param form missing');
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(container.textContent).toContain('报告语言');

    await flushDebouncedWrite();

    expect(h.mutateWorkbench).toHaveBeenCalledTimes(1);
    const request = h.mutateWorkbench.mock.calls[0]?.[0] as {
      mutations: GraphMutation[];
      dryRun?: boolean;
      label?: string;
    };
    expect(request.dryRun).toBeUndefined();
    expect(request.label).toBe('编辑共享设定');
    const setBlackboard = request.mutations.find((mutation) => mutation.kind === 'setBlackboard');
    if (setBlackboard?.kind !== 'setBlackboard') throw new Error('not a setBlackboard mutation');
    expect(setBlackboard.entries?.['报告语言']).toBe('简体中文');

    expect(container.querySelector('[data-diff-preview="true"]')).toBeNull();
    expect(container.querySelector('[data-preview-pending-banner="true"]')).toBeNull();
    expect(container.textContent).not.toContain('AI 改动方案预览');
    expect(container.textContent).not.toContain('AI 改动预检完成');
    expect(container.textContent).not.toContain('这次没有改动内容');

    expect(h.server.current.blackboard.entries['报告语言']).toBe('简体中文');
  });

  it('deletes a parameter with a non-dry-run write that names the removed key', async () => {
    h.server.current.blackboard = {
      ...h.emptyBoard(),
      entries: { brand: '科技极客' },
      params: [{ key: 'brand', secret: false }],
    };
    vi.useFakeTimers();
    const container = await mountApp();
    await openRail(container);

    await click(buttonByAria(container, '删除 brand'));
    await flushDebouncedWrite();

    expect(h.mutateWorkbench).toHaveBeenCalledTimes(1);
    const request = h.mutateWorkbench.mock.calls[0]?.[0] as { mutations: GraphMutation[]; dryRun?: boolean };
    expect(request.dryRun).toBeUndefined();
    const setBlackboard = request.mutations.find((mutation) => mutation.kind === 'setBlackboard');
    if (setBlackboard?.kind !== 'setBlackboard') throw new Error('not a setBlackboard mutation');
    expect(setBlackboard.removeKeys).toContain('brand');
    expect(h.server.current.blackboard.entries['brand']).toBeUndefined();
    expect(container.querySelector('[data-diff-preview="true"]')).toBeNull();
  });

  it('deletes a shared asset with a non-dry-run write that names the removed slot', async () => {
    h.server.current.blackboard = {
      ...h.emptyBoard(),
      assets: [
        { slotId: 'slot-1', name: '品牌手册.md', uploaded: true, uri: 'sl://x', mimeType: 'text/markdown', sizeBytes: 10 },
      ],
      assetUris: { '品牌手册.md': 'sl://x' },
    };
    vi.useFakeTimers();
    const container = await mountApp();
    await openRail(container);

    await click(buttonByAria(container, '删除素材 品牌手册.md'));
    await flushDebouncedWrite();

    expect(h.mutateWorkbench).toHaveBeenCalledTimes(1);
    const request = h.mutateWorkbench.mock.calls[0]?.[0] as { mutations: GraphMutation[]; dryRun?: boolean };
    expect(request.dryRun).toBeUndefined();
    const setBlackboard = request.mutations.find((mutation) => mutation.kind === 'setBlackboard');
    if (setBlackboard?.kind !== 'setBlackboard') throw new Error('not a setBlackboard mutation');
    expect(setBlackboard.removeKeys).toContain('slot-1');
    expect(h.server.current.blackboard.assets).toHaveLength(0);
    expect(container.querySelector('[data-diff-preview="true"]')).toBeNull();
  });

  it('shows the saved value after a fresh reload (persisted, not optimistic-only)', async () => {
    vi.useFakeTimers();
    let container = await mountApp();
    await openRail(container);
    const keyInput = container.querySelector('input[aria-label="新参数名"]') as HTMLInputElement;
    const valueInput = container.querySelector('input[aria-label="新参数值"]') as HTMLInputElement;
    await act(async () => {
      setInputValue(keyInput, '报告语言');
      setInputValue(valueInput, '简体中文');
    });
    const form = keyInput.closest('form');
    if (form === null) throw new Error('new-param form missing');
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    await flushDebouncedWrite();
    expect(h.mutateWorkbench).toHaveBeenCalledTimes(1);

    for (const root of roots.splice(0)) await act(async () => root.unmount());
    document.body.innerHTML = '';
    vi.useRealTimers();
    container = await mountApp();
    await openRail(container);
    expect(container.textContent).toContain('报告语言');
    expect(container.textContent).toContain('简体中文');
  });
});
