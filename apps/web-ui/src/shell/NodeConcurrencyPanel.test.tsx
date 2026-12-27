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
    onApplyDirect: vi.fn(),
    onItemApproval: vi.fn(async () => undefined),
    onSampleTrial: vi.fn(
      async (_body: { itemKey?: string; elementId?: string; patch?: Partial<StepNode> }) => ({
        after: { kind: 'text' as const, text: '已抓取 48 条高赞评论' },
      }),
    ),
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
        onPropose={handlers.onPropose}
        onApplyDirect={handlers.onApplyDirect}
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
  it('renders only the slimmed overview: source + summary, pace, approval note and sample trial', () => {
    const html = renderToStaticMarkup(
      <ConcurrencyStepPanel
        graph={graph}
        node={node}
        lane={lane}
        runId="run-1"
        items={items}
        onOpenBatchReview={() => undefined}
        onViewVersions={() => undefined}
      />,
    );
    expect(html).not.toContain('data-concurrency-intro');
    expect(html).toContain('按上游列表「20个视频」逐条处理');
    expect(html).toContain('data-batch-progress-summary="true"');
    expect(html).toContain('查看全部条目');
    expect(html).toContain('仅重跑失败的 1 条');
    expect(html).toContain('同时运行（更快）');
    expect(html).toContain('依次逐条（更稳、防风控）');
    expect(html).toContain('每条跑完自动继续');
    expect(html).toContain('挑 1 条试跑这一步');
    expect(html).toContain('用此条试跑这一步');
    expect(html).toContain('第 2 条 · 冰拿铁测评');
    expect(html).toContain('优先推荐：第 2 条 · 冰拿铁测评');
    // The removed developer controls must stay gone.
    for (const removed of [
      '修改全体模板',
      '仅调单条',
      '并发血统对齐',
      '独立新列表',
      '与上游「20个视频」逐条对应',
      '热继承进化',
      '串行合并队列',
      '保存模板',
      '保存并仅重跑失败的',
      '单条微调放行',
    ]) {
      expect(html).not.toContain(removed);
    }
    expect(html).not.toContain('data-hot-inherit-bar');
  });

  it('shows the restrained auto-optimized line only after a real AI auto evolution', () => {
    const html = renderToStaticMarkup(
      <ConcurrencyStepPanel
        graph={graph}
        node={node}
        lane={lane}
        runId="run-1"
        items={items}
        evolutionState={{
          applied: {
            proposalId: 'p1',
            variantId: 'v2',
            summary: 's',
            origin: 'auto_evolution',
            previousVariant: {} as never,
            createdAt: '',
          },
        }}
        onViewVersions={() => undefined}
      />,
    );
    expect(html).toContain('data-hot-inherit-bar="true"');
    expect(html).toContain('已自动优化');
    expect(html).toContain('查看改动');
    expect(html).not.toContain('热继承进化');
    expect(html).not.toContain('串行合并队列');
  });

  it('uses ×N in design mode and explains which upstream list will be processed', () => {
    const html = renderToStaticMarkup(
      <ConcurrencyStepPanel graph={graph} node={node} lane={lane} runId={null} items={[]} />,
    );
    expect(html).toContain('×N');
    expect(html).toContain('按上游列表「20个视频」逐条处理');
    expect(html).not.toContain('data-sample-trial="true"');
  });

  it('shows absolute counts and ×N, never a 共 denominator, when the plan is unknown', () => {
    const html = renderToStaticMarkup(
      <ConcurrencyStepPanel graph={graph} node={node} lane={lane} runId="run-1" items={items} />,
    );
    expect(html).toContain('data-batch-progress-summary="true"');
    expect(html).toMatch(/已产出1条/);
    expect(html).toMatch(/失败1条/);
    // No `共 N` / `N/M` denominator inferred from the two known rows.
    expect(html).not.toMatch(/共\s*\d/);
    expect(html).not.toMatch(/\d+\/\d+/);
    expect(html).toContain('×N');
  });

  it('never leaks a raw lineage id or itemKey into the visible copy', () => {
    const html = renderToStaticMarkup(
      <ConcurrencyStepPanel graph={graph} node={node} lane={lane} runId="run-1" items={items} />,
    );
    expect(html).not.toContain('edge-raw-id-xyz');
    expect(html).not.toContain('lineageId');
  });

  it('derives the default approval note from graph config when no response exists yet', () => {
    const approvalGraph: GraphIR = {
      ...graph,
      nodes: graph.nodes.map((entry) =>
        entry.id === 'out-comments' && entry.nodeType === 'artifact'
          ? { ...entry, requiresApproval: true }
          : entry,
      ),
    };
    const approvalLane = deriveConcurrencyLanes(approvalGraph)[0]!;
    const html = renderToStaticMarkup(
      <ConcurrencyStepPanel
        graph={approvalGraph}
        node={node}
        lane={approvalLane}
        runId={null}
        items={[]}
      />,
    );
    expect(html).toContain('每条跑完需我确认');
    const responseHtml = renderToStaticMarkup(
      <ConcurrencyStepPanel
        graph={approvalGraph}
        node={node}
        lane={approvalLane}
        runId="run-1"
        items={items}
        autoRelease
      />,
    );
    expect(responseHtml).toContain('每条跑完自动继续');
  });
});

describe('ConcurrencyStepPanel interactions', () => {
  it('writes the execution pace through onApplyDirect or onPropose', () => {
    const { container, handlers } = mount();
    click(container, '[data-execution-mode="serial"]');
    expect(handlers.onApplyDirect).toHaveBeenCalledWith(
      [{ kind: 'updateStep', nodeId: 's-comments', patch: { itemExecutionMode: 'serial' } }],
      '调整执行节奏',
    );
    expect(handlers.onPropose).not.toHaveBeenCalled();
  });

  it('runs the sample trial with the latest draft patch and shows the before/after card', async () => {
    const { container, handlers } = mount();
    await act(async () => {
      container
        .querySelector('[data-run-sample-trial="true"]')
        ?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(handlers.onSampleTrial).toHaveBeenCalledWith({
      itemKey: 'k7',
      elementId: '7',
      patch: expect.objectContaining({
        kind: 'light',
        lightSpec: { mode: 'inline_prompt', prompt: '进入详情页抓评论' },
      }),
    });
    const patch = handlers.onSampleTrial.mock.calls[0]?.[0]?.patch as Record<string, unknown>;
    expect(patch).not.toHaveProperty('lightPrompt');
    expect(patch).not.toHaveProperty('variant');
    expect(container.querySelector('[data-trial-compare="true"]')).not.toBeNull();
    expect(container.textContent).toContain('改前（失败）');
    expect(container.textContent).toContain('改后（本次试跑 · 成功）');
    expect(container.textContent).toContain('已抓取 48 条高赞评论');
  });

  it('sends the complete skillRef variant and can restore the public skill version', async () => {
    const variant = {
      baseSkillId: 'browser',
      baseSkillVersion: '1',
      variantId: 'v2',
      skillMarkdown: '改后指令',
      scripts: { 'run.sh': 'echo hi' },
      inputs: node.inputs,
      outputs: node.outputs,
    };
    const skillNode = {
      ...node,
      kind: 'skill',
      lightSpec: undefined,
      skillRef: { skillId: 'browser', skillVersion: '1', variant },
    } as StepNode;
    const first = mount({ node: skillNode });
    await act(async () => {
      first.container
        .querySelector('[data-run-sample-trial="true"]')
        ?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    const variantPatch = first.handlers.onSampleTrial.mock.calls[0]?.[0]?.patch as Partial<StepNode>;
    expect(variantPatch.skillRef).toEqual({
      skillId: 'browser',
      skillVersion: '1',
      variant,
    });

    const publicNode = {
      ...node,
      kind: 'skill',
      lightSpec: undefined,
      skillRef: { skillId: 'browser', skillVersion: '1' },
    } as StepNode;
    const second = mount({ node: publicNode });
    await act(async () => {
      second.container
        .querySelector('[data-run-sample-trial="true"]')
        ?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    const publicPatch = second.handlers.onSampleTrial.mock.calls[0]?.[0]?.patch as Partial<StepNode>;
    expect(publicPatch.skillRef).toEqual({ skillId: 'browser', skillVersion: '1' });
    expect(publicPatch.skillRef).not.toHaveProperty('variant');
  });

  it('sends explicit clearing values for browserProfileKey and models in the trial patch', async () => {
    const configured = {
      ...node,
      config: { browserProfileKey: 'acct-main', objective: '抓评论', model: 'legacy-model' },
      models: { llm: { modelId: 'model-1', source: 'user_selected' as const } },
    } as StepNode;
    const configuredMount = mount({ node: configured });
    await act(async () => {
      configuredMount.container
        .querySelector('[data-run-sample-trial="true"]')
        ?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    const configuredPatch = configuredMount.handlers.onSampleTrial.mock.calls[0]?.[0]
      ?.patch as Partial<StepNode>;
    expect(configuredPatch.config).toEqual({
      browserProfileKey: 'acct-main',
      objective: '抓评论',
      model: 'legacy-model',
    });
    expect(configuredPatch.models).toEqual({
      llm: { modelId: 'model-1', source: 'user_selected' },
    });

    // Draft cleared back to auto-match / workspace default: shallow merge in applyStepPatch
    // needs an explicit empty string / empty binding to overwrite the frozen snapshot's old
    // account and model pins.
    const cleared = {
      ...node,
      config: { objective: '抓评论' },
      models: undefined,
    } as StepNode;
    const clearedMount = mount({ node: cleared });
    await act(async () => {
      clearedMount.container
        .querySelector('[data-run-sample-trial="true"]')
        ?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    const clearedPatch = clearedMount.handlers.onSampleTrial.mock.calls[0]?.[0]
      ?.patch as Partial<StepNode>;
    expect(clearedPatch.config).toEqual({
      browserProfileKey: '',
      objective: '抓评论',
      model: '',
    });
    expect(clearedPatch.models).toEqual({});

    // A blank legacy model string is normalized to the explicit clearing value too.
    const blankModel = {
      ...node,
      config: { objective: '抓评论', model: '   ' },
    } as StepNode;
    const blankMount = mount({ node: blankModel });
    await act(async () => {
      blankMount.container
        .querySelector('[data-run-sample-trial="true"]')
        ?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    const blankPatch = blankMount.handlers.onSampleTrial.mock.calls[0]?.[0]
      ?.patch as Partial<StepNode>;
    expect(blankPatch.config).toMatchObject({ model: '' });
  });

  it('derives approval state only from the first data output, not extra outputs or non-data edges', () => {
    const multiGraph: GraphIR = {
      ...graph,
      nodes: [
        ...graph.nodes,
        { id: 'out-secondary', nodeType: 'artifact', label: '附加输出', dataType: { media: 'text', cardinality: 'single' }, requiresApproval: true },
        { id: 'out-branch', nodeType: 'artifact', label: '分支输出', dataType: { media: 'text', cardinality: 'single' }, requiresApproval: true },
      ],
      edges: [
        ...graph.edges,
        { id: 'e-out-2', source: 's-comments', target: 'out-secondary', direction: 'step_to_artifact', slot: 'out2', kind: 'data' },
        { id: 'e-branch', source: 's-comments', target: 'out-branch', direction: 'step_to_artifact', slot: 'branch', kind: 'branch' },
      ],
    };
    const multiLane = deriveConcurrencyLanes(multiGraph)[0]!;
    const html = renderToStaticMarkup(
      <ConcurrencyStepPanel graph={multiGraph} node={node} lane={multiLane} runId={null} items={[]} />,
    );
    expect(html).toContain('每条跑完自动继续');
    expect(html).not.toContain('每条跑完需我确认');
  });

  it('calls retry-failed with explicit failed keys and never stays stuck in the busy label', async () => {
    const withRejected = [
      ...items,
      item({ itemKey: 'k8', state: 'rejected', title: '被剔除的条目' }),
    ];
    const { container, handlers } = mount({ items: withRejected });
    expect(container.textContent).toContain('仅重跑失败的 1 条');
    await act(async () => {
      container
        .querySelector('[data-retry-failed-items="true"]')
        ?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(handlers.onRetryFailed).toHaveBeenCalledWith(['k7']);
    expect(container.textContent).toContain('仅重跑失败的 1 条');
    expect(container.textContent).not.toContain('重试中…');
  });

  it('opens the batch review console and modify history through their callbacks', () => {
    const { container, handlers } = mount();
    click(container, '[data-open-batch-review="true"]');
    expect(handlers.onOpenBatchReview).toHaveBeenCalled();
    const auto = mount({
      evolutionState: {
        applied: {
          proposalId: 'p1',
          variantId: 'v2',
          summary: 's',
          origin: 'auto_evolution',
          previousVariant: {} as never,
          createdAt: '',
        },
      },
    });
    click(auto.container, '[data-view-versions="true"]');
    expect(auto.handlers.onViewVersions).toHaveBeenCalled();
  });

  it('disables pace, retry and sample trial controls in a read-only snapshot', () => {
    const { container, handlers } = mount({ readOnly: true });
    const pace = container.querySelector('[data-execution-mode="serial"]') as HTMLButtonElement;
    const retry = container.querySelector('[data-retry-failed-items="true"]') as HTMLButtonElement;
    const trial = container.querySelector('[data-run-sample-trial="true"]') as HTMLButtonElement;
    const picker = container.querySelector('[data-sample-picker="true"]') as HTMLSelectElement;
    expect(pace.disabled).toBe(true);
    expect(retry.disabled).toBe(true);
    expect(trial.disabled).toBe(true);
    expect(picker.disabled).toBe(true);
    click(container, '[data-execution-mode="serial"]');
    click(container, '[data-retry-failed-items="true"]');
    expect(handlers.onApplyDirect).not.toHaveBeenCalled();
    expect(handlers.onRetryFailed).not.toHaveBeenCalled();
  });
});

describe('ConcurrencyStepPanel plannedTotal (issue #167)', () => {
  it('shows the planned denominator and ×N badge when rows lag behind the plan', () => {
    const { container } = mount({
      items: [item({ itemKey: 'k1', state: 'approved' }), item({ itemKey: 'k2', state: 'running' })],
      plannedTotal: 5,
    });
    expect(container.querySelector('[data-concurrency-count]')?.textContent).toBe('×5');
    expect(container.querySelector('[data-batch-progress-summary]')?.textContent).toBe(
      '共5 · 等待中3 · 排队等浏览器0 · 运行中1 · 待确认0 · 已完成1 · 失败0 · 已跳过0',
    );
  });
});
