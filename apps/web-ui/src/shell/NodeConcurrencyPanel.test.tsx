// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { GraphIR, StepNode } from '@secondloop/core';
import { deriveConcurrencyLanes } from '@secondloop/ui-canvas';
import type { RunNodeItem } from '../api.js';
import { ConcurrencyStepPanel } from './NodeConcurrencyPanel.js';

const mounted: Array<{ root: ReturnType<typeof createRoot>; container: HTMLDivElement }> = [];
afterEach(() => {
  for (const entry of mounted.splice(0)) {
    act(() => entry.root.unmount());
    entry.container.remove();
  }
});

const graph: GraphIR = {
  graphId: 'g',
  version: 1,
  blackboardSchemaVersion: 1,
  nodes: [
    { id: 'list-videos', nodeType: 'artifact', label: '20个视频', dataType: { media: 'video', cardinality: 'list' } },
    {
      id: 's-comments',
      nodeType: 'step',
      label: '进详情页抓评论',
      kind: 'light',
      executionTier: 'fast',
      lightSpec: { mode: 'inline_prompt', prompt: '进入详情页抓评论' },
      inputs: [{ slot: 'in', label: 'in', required: true, dataType: { media: 'video', cardinality: 'single' } }],
      outputs: [{ slot: 'out', label: 'out', required: true, dataType: { media: 'text', cardinality: 'single' } }],
      config: {},
    },
    { id: 'out-comments', nodeType: 'artifact', label: '20份评论', dataType: { media: 'text', cardinality: 'single' } },
  ],
  edges: [
    {
      id: 'edge-raw-id-xyz',
      source: 'list-videos',
      target: 's-comments',
      direction: 'artifact_to_step',
      slot: 'in',
      kind: 'data',
      fanout: 'element',
      lineageInherit: true,
    },
    {
      id: 'e-out',
      source: 's-comments',
      target: 'out-comments',
      direction: 'step_to_artifact',
      slot: 'out',
      kind: 'data',
    },
  ],
};

const node = graph.nodes[1] as StepNode;
const lane = deriveConcurrencyLanes(graph)[0]!;

function item(over: Partial<RunNodeItem> & Pick<RunNodeItem, 'itemKey' | 'state'>): RunNodeItem {
  return { attempt: 1, ...over };
}

const items: RunNodeItem[] = [
  item({ itemKey: 'k1', state: 'approved', elementId: '3', title: '挂耳咖啡开箱' }),
  item({ itemKey: 'k7', state: 'failed', elementId: '7', title: '冰拿铁测评', error: '请求详情页超时（15s）' }),
];

function mount(overrides: Partial<React.ComponentProps<typeof ConcurrencyStepPanel>> = {}) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  const handlers = {
    onPropose: vi.fn(),
    onItemApproval: vi.fn(async () => undefined),
    onSampleTrial: vi.fn(async () => ({
      after: { kind: 'text', text: '已抓取 48 条高赞评论' },
    })),
    onSetLineage: vi.fn(async () => undefined),
    onRetryFailed: vi.fn(async () => undefined),
    onOpenBatchReview: vi.fn(),
    onReload: vi.fn(),
    onViewVersions: vi.fn(),
  };
  act(() => {
    root.render(
      <ConcurrencyStepPanel
        graph={graph}
        node={node}
        lane={lane}
        runId="run-1"
        items={items}
        evolutionState={{ applied: { proposalId: 'p1', variantId: 'v2', summary: 's', previousVariant: {} as never, createdAt: '' } }}
        hotInherit={{ appliedVersion: 'v2', pendingCount: 1, runningOldCount: 3, queuedCount: 12 }}
        onPropose={handlers.onPropose}
        onItemApproval={handlers.onItemApproval}
        onSampleTrial={handlers.onSampleTrial}
        onSetLineage={handlers.onSetLineage}
        onRetryFailed={handlers.onRetryFailed}
        onOpenBatchReview={handlers.onOpenBatchReview}
        onReload={handlers.onReload}
        onViewVersions={handlers.onViewVersions}
        {...overrides}
      />,
    );
  });
  mounted.push({ root, container });
  return { container, handlers };
}

function click(container: HTMLElement, selector: string): void {
  const target = container.querySelector(selector);
  if (!(target instanceof HTMLElement)) throw new Error(`missing ${selector}`);
  act(() => {
    target.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
}

describe('ConcurrencyStepPanel static markup', () => {
  it('renders the dual-mode switch, lineage switch, trial picker and hot-inherit bar', () => {
    const html = renderToStaticMarkup(
      <ConcurrencyStepPanel
        graph={graph}
        node={node}
        lane={lane}
        runId="run-1"
        items={items}
        evolutionState={{ applied: { proposalId: 'p1', variantId: 'v2', summary: 's', previousVariant: {} as never, createdAt: '' } }}
        hotInherit={{ appliedVersion: 'v2', pendingCount: 1, runningOldCount: 3, queuedCount: 12 }}
      />,
    );
    expect(html).toContain('修改全体模板 (×2)');
    expect(html).toContain('仅调单条 (#2 本次)');
    expect(html).toContain('当前修改将同步作用于全部 ×2 并发线');
    expect(html).toContain('并发血统对齐');
    expect(html).toContain('独立新列表');
    expect(html).toContain('与上游「20个视频」逐条对应（沿用原 ID）');
    expect(html).toContain('单条失败或剔除不发生错位');
    expect(html).toContain('挑 1 条样本单步试跑');
    expect(html).toContain('用此条试跑这一步');
    expect(html).toContain('热继承进化：已应用 v2');
    expect(html).toContain('串行合并队列 1 条待吸收');
    expect(html).toContain('查看版本');
    expect(html).toContain('保存并仅重跑失败的 1 条');
    // The failed item is the preferred sample and the picker label marks it.
    expect(html).toContain('优先推荐：⚠ 视频 #7 · 冰拿铁测评（上次超时失败）');
  });

  it('uses ×N in design mode when no items exist yet', () => {
    const html = renderToStaticMarkup(
      <ConcurrencyStepPanel graph={graph} node={node} lane={lane} runId={null} items={[]} />,
    );
    expect(html).toContain('修改全体模板 (×N)');
    expect(html).toContain('这个并发步骤还没有产出条目');
  });

  it('never leaks a raw lineage id or itemKey into the visible copy', () => {
    const html = renderToStaticMarkup(
      <ConcurrencyStepPanel graph={graph} node={node} lane={lane} runId="run-1" items={items} />,
    );
    expect(html).not.toContain('edge-raw-id-xyz');
    expect(html).not.toContain('lineageId');
  });
});

describe('ConcurrencyStepPanel interactions', () => {
  it('switches to single-item mode and saves an adjusted item', async () => {
    const { container, handlers } = mount();
    click(container, '[data-edit-scope="single"]');
    expect(container.querySelector('[data-single-editor="true"]')).not.toBeNull();
    expect(container.textContent).toContain('单条微调放行');
    click(container, '[data-adjust-single="true"]');
    expect(handlers.onItemApproval).toHaveBeenCalledWith('k7', {
      action: 'adjust',
      editedContent: '',
    });
  });

  it('switches the lineage option through the callback', () => {
    const { container, handlers } = mount();
    click(container, '[data-lineage-option="independent"]');
    expect(handlers.onSetLineage).toHaveBeenCalledWith('edge-raw-id-xyz', false);
  });

  it('runs the sample trial and shows the before/after compare card', async () => {
    const { container, handlers } = mount();
    await act(async () => {
      container
        .querySelector('[data-run-sample-trial="true"]')
        ?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(handlers.onSampleTrial).toHaveBeenCalledWith({
      itemKey: 'k7',
      elementId: '7',
    });
    expect(container.querySelector('[data-trial-compare="true"]')).not.toBeNull();
    expect(container.textContent).toContain('改前（失败）');
    expect(container.textContent).toContain('改后（本次试跑 · 成功）');
    expect(container.textContent).toContain('已抓取 48 条高赞评论');
  });

  it('saves the template and calls retry-failed from the drawer', async () => {
    const { container, handlers } = mount();
    click(container, '[data-save-template="true"]');
    expect(handlers.onPropose).toHaveBeenCalledWith(
      [{ kind: 'updateStep', nodeId: 's-comments', patch: { lightPrompt: '进入详情页抓评论' } }],
      '保存并发步骤模板',
    );
    await act(async () => {
      container
        .querySelector('[data-save-retry-failed="true"]')
        ?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(handlers.onRetryFailed).toHaveBeenCalled();
  });
});
