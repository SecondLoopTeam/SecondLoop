// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NodeContextMenu } from './NodeContextMenu.js';
import type { NodeMenuNode } from './node-actions-types.js';

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const mounted: Array<{ unmount(): void }> = [];

afterEach(() => {
  for (const item of mounted.splice(0)) item.unmount();
  document.body.innerHTML = '';
});

async function mount(element: React.ReactElement): Promise<HTMLDivElement> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(element);
  });
  mounted.push({
    unmount: () => {
      act(() => root.unmount());
      container.remove();
    },
  });
  return container;
}

function labels(container: HTMLElement): string[] {
  return Array.from(container.querySelectorAll('button')).map((button) =>
    (button.textContent ?? '').trim(),
  );
}

/** Whether any row's visible text contains `label` (shortcut hints are appended inline). */
function has(rows: string[], label: string): boolean {
  return rows.some((row) => row.includes(label));
}

function menu(node: NodeMenuNode, onAction = vi.fn()): React.ReactElement {
  return React.createElement(NodeContextMenu, {
    x: 20,
    y: 20,
    node,
    onAction,
    onClose: vi.fn(),
  });
}

const stepNode: NodeMenuNode = { id: 's1', nodeType: 'step', label: '改写' };
const artifactNode: NodeMenuNode = {
  id: 'a1',
  nodeType: 'artifact',
  label: '配图',
  producerStepId: 's1',
  requiresApproval: false,
  deliverable: true,
};
const entryNode: NodeMenuNode = { id: 'a0', nodeType: 'artifact', label: '入口', isEntry: true };

describe('NodeContextMenu item sets', () => {
  it('gives a step the run/rename/copy/delete set and never approval or deliverable', async () => {
    const container = await mount(menu(stepNode));
    const text = labels(container);

    expect(has(text, '单步运行')).toBe(true);
    expect(has(text, '从此处重跑下游')).toBe(true);
    expect(has(text, '重命名')).toBe(true);
    expect(has(text, '复制一份')).toBe(true);
    expect(has(text, '删除节点')).toBe(true);
    expect(has(text, '设为审批点')).toBe(false);
    expect(has(text, '标为交付物')).toBe(false);
  });

  it('gives a fed artifact the run items plus approval and deliverable', async () => {
    const container = await mount(menu(artifactNode));
    const text = labels(container);

    expect(has(text, '单步运行')).toBe(true);
    expect(has(text, '从此处重跑下游')).toBe(true);
    expect(has(text, '设为审批点')).toBe(true);
    expect(has(text, '标为交付物')).toBe(true);
    expect(has(text, '删除节点')).toBe(true);
  });

  it('hides the run items on an entry artifact, keeping approval/deliverable', async () => {
    const container = await mount(menu(entryNode));
    const text = labels(container);

    expect(has(text, '单步运行')).toBe(false);
    expect(has(text, '从此处重跑下游')).toBe(false);
    expect(has(text, '设为审批点')).toBe(true);
    expect(has(text, '标为交付物')).toBe(true);
  });

  it('shows the current approval state inline', async () => {
    const container = await mount(
      menu({ ...artifactNode, requiresApproval: true, deliverable: false }),
    );
    // The approval row reports "已开启" and the deliverable row "已关闭".
    const rows = labels(container);
    expect(rows.some((row) => row.includes('设为审批点') && row.includes('已开启'))).toBe(true);
    expect(rows.some((row) => row.includes('标为交付物') && row.includes('已关闭'))).toBe(true);
  });

  it('emits a typed NodeAction when an item is clicked', async () => {
    const onAction = vi.fn();
    const container = await mount(menu(stepNode, onAction));
    const run = Array.from(container.querySelectorAll('button')).find(
      (button) => (button.textContent ?? '').trim().startsWith('单步运行'),
    );
    if (run === undefined) throw new Error('run item missing');
    act(() => {
      run.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(onAction).toHaveBeenCalledWith({ kind: 'runNode', nodeId: 's1' });
  });
});

describe('NodeContextMenu — single-step AI edit entry (Issue #82)', () => {
  it('offers 「用 AI 修改此步骤」 on a step and emits openAgent', async () => {
    const onAction = vi.fn();
    const container = await mount(menu(stepNode, onAction));
    const rows = labels(container);
    expect(has(rows, '用 AI 修改此步骤')).toBe(true);

    const ai = Array.from(container.querySelectorAll('button')).find((button) =>
      (button.textContent ?? '').includes('用 AI 修改此步骤'),
    );
    if (ai === undefined) throw new Error('AI edit item missing');
    act(() => {
      ai.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(onAction).toHaveBeenCalledWith({ kind: 'openAgent', nodeId: 's1' });
  });

  it('never offers the AI edit entry on an artifact', async () => {
    const container = await mount(menu(artifactNode));
    expect(has(labels(container), '用 AI 修改此步骤')).toBe(false);
  });
});
