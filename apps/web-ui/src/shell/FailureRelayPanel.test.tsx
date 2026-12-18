// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GraphIR, MediaKind, StepNode } from '@secondloop/core';

const apiMocks = vi.hoisted(() => ({ createUploadTarget: vi.fn(), submitRelay: vi.fn() }));
vi.mock('../api.js', () => ({
  createUploadTarget: apiMocks.createUploadTarget,
  submitRelay: apiMocks.submitRelay,
}));

import { FailureRelayPanel } from './FailureRelayPanel.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mounted: Array<{ unmount(): void }> = [];

afterEach(() => {
  for (const item of mounted.splice(0)) item.unmount();
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

beforeEach(() => {
  apiMocks.createUploadTarget.mockReset();
  apiMocks.submitRelay.mockReset();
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

function setTextareaValue(textarea: HTMLTextAreaElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(
    window.HTMLTextAreaElement.prototype,
    'value',
  )?.set;
  act(() => {
    setter?.call(textarea, value);
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

function submitButton(container: HTMLElement): HTMLButtonElement {
  const button = container.querySelector('button[data-relay-submit="true"]');
  if (button === null) throw new Error('relay submit button missing');
  return button as HTMLButtonElement;
}

function graph(media: MediaKind): GraphIR {
  return {
    graphId: 'g',
    version: 1,
    blackboardSchemaVersion: 1,
    nodes: [
      {
        id: 'step-1',
        nodeType: 'step',
        label: '生成图文',
        kind: 'skill',
        executionTier: 'fast',
        skillRef: { skillId: 'xhs', skillVersion: '1' },
        inputs: [],
        outputs: [],
        config: {},
        budget: { maxSteps: 1, maxTokens: 1, timeoutSec: 1 },
      },
      {
        id: 'art-1',
        nodeType: 'artifact',
        label: '产出产物',
        dataType: { media, cardinality: 'single' },
      },
    ],
    edges: [
      { id: 'e1', source: 'step-1', target: 'art-1', direction: 'step_to_artifact', slot: 'out', kind: 'data' },
    ],
  };
}

/** A step with two outputs, to exercise the explicit `artifactNodeId` picker. */
function multiGraph(): GraphIR {
  const base = graph('text');
  return {
    ...base,
    nodes: [
      ...base.nodes,
      {
        id: 'art-2',
        nodeType: 'artifact',
        label: '第二产出',
        dataType: { media: 'image', cardinality: 'single' },
      },
    ],
    edges: [
      ...base.edges,
      { id: 'e2', source: 'step-1', target: 'art-2', direction: 'step_to_artifact', slot: 'out2', kind: 'data' },
    ],
  };
}

function stepOf(g: GraphIR): StepNode {
  return g.nodes.find((node) => node.id === 'step-1') as StepNode;
}

describe('FailureRelayPanel media branches', () => {
  it('shows a textarea, keeps submit disabled until text is typed, and dims the button', async () => {
    const g = graph('text');
    const onRelay = vi.fn().mockResolvedValue(undefined);
    const container = await mount(
      <FailureRelayPanel graph={g} step={stepOf(g)} onRelay={onRelay} />,
    );
    expect(container.querySelector('textarea[data-relay-text-input="true"]')).not.toBeNull();
    expect(container.querySelector('[data-relay-upload="true"]')).toBeNull();

    const button = submitButton(container);
    expect(button.disabled).toBe(true);
    expect(button.className).toContain('opacity-50');

    const textarea = container.querySelector('textarea[data-relay-text-input="true"]') as HTMLTextAreaElement;
    setTextareaValue(textarea, '手写的替代文案');
    expect(submitButton(container).disabled).toBe(false);
  });

  it('shows a file drop (no textarea) for a binary target and unlocks after a file is chosen', async () => {
    const g = graph('image');
    const onRelay = vi.fn().mockResolvedValue(undefined);
    const container = await mount(
      <FailureRelayPanel graph={g} step={stepOf(g)} onRelay={onRelay} />,
    );
    expect(container.querySelector('[data-relay-upload="true"]')).not.toBeNull();
    expect(container.querySelector('textarea[data-relay-text-input="true"]')).toBeNull();

    const button = submitButton(container);
    expect(button.disabled).toBe(true);

    const input = container.querySelector('input[data-relay-file-input="true"]') as HTMLInputElement;
    const file = new File(['fake-bytes'], 'cover.png', { type: 'image/png' });
    Object.defineProperty(input, 'files', { value: [file], configurable: true });
    await act(async () => {
      input.dispatchEvent(new Event('change', { bubbles: true }));
    });

    expect(container.querySelector('[data-relay-file-preview="true"]')?.textContent).toContain('cover.png');
    expect(submitButton(container).disabled).toBe(false);
  });

  it('offers an explicit target picker for a multi-output step and passes artifactNodeId', async () => {
    const g = multiGraph();
    apiMocks.createUploadTarget.mockResolvedValue({
      uploadUrl: 'http://storage.test/put',
      storageUri: 'sl://bucket/multi.txt',
      key: 'multi',
    });
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    const onRelay = vi.fn().mockResolvedValue(undefined);
    const container = await mount(
      <FailureRelayPanel graph={g} step={stepOf(g)} onRelay={onRelay} />,
    );
    const select = container.querySelector('select[data-relay-artifact-select="true"]') as HTMLSelectElement;
    expect(select).not.toBeNull();
    expect(select.options.length).toBe(2);

    const textarea = container.querySelector('textarea[data-relay-text-input="true"]') as HTMLTextAreaElement;
    setTextareaValue(textarea, '多产出的替代内容');
    await act(async () => {
      submitButton(container).dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    const [, payload] = onRelay.mock.calls[0] as [string, Record<string, unknown>];
    expect(payload.artifactNodeId).toBe('art-1');
  });

  it('keeps the selected target when switching to a differently-typed output (P1-1)', async () => {
    const g = multiGraph();
    const onRelay = vi.fn().mockResolvedValue(undefined);
    const container = await mount(
      <FailureRelayPanel graph={g} step={stepOf(g)} onRelay={onRelay} />,
    );
    // 首项目产为 text：显示文本域。
    expect(container.querySelector('textarea[data-relay-text-input="true"]')).not.toBeNull();
    const select = container.querySelector('select[data-relay-artifact-select="true"]') as HTMLSelectElement;

    // 选第 2 项（image）：targetId 不应被弹回首项，且显示文件上传区。
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(
        window.HTMLSelectElement.prototype,
        'value',
      )?.set;
      setter?.call(select, 'art-2');
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });

    const after = container.querySelector('select[data-relay-artifact-select="true"]') as HTMLSelectElement;
    expect(after.value).toBe('art-2');
    expect(container.querySelector('[data-relay-upload="true"]')).not.toBeNull();
    expect(container.querySelector('textarea[data-relay-text-input="true"]')).toBeNull();
  });
});

describe('FailureRelayPanel submit', () => {
  it('uploads text bytes then hands the payload to onRelay', async () => {
    const g = graph('markdown');
    apiMocks.createUploadTarget.mockResolvedValue({
      uploadUrl: 'http://storage.test/put',
      storageUri: 'sl://bucket/relay.md',
      key: 'relay',
    });
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    const onRelay = vi.fn().mockResolvedValue(undefined);
    const container = await mount(
      <FailureRelayPanel graph={g} step={stepOf(g)} onRelay={onRelay} />,
    );
    const textarea = container.querySelector('textarea[data-relay-text-input="true"]') as HTMLTextAreaElement;
    setTextareaValue(textarea, '第一行替代内容\n第二行');
    await act(async () => {
      submitButton(container).dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(onRelay).toHaveBeenCalledTimes(1);
    const [nodeId, payload] = onRelay.mock.calls[0] as [string, Record<string, unknown>];
    expect(nodeId).toBe('step-1');
    expect(payload.type).toBe('markdown');
    expect(payload.storageUri).toBe('sl://bucket/relay.md');
    expect(payload.mimeType).toBe('text/markdown');
    expect(payload.summary).toBe('第一行替代内容');
  });

  it('submits the relay directly when no handler is wired', async () => {
    const g = graph('text');
    apiMocks.createUploadTarget.mockResolvedValue({
      uploadUrl: 'http://storage.test/put',
      storageUri: 'sl://bucket/relay.txt',
      key: 'relay',
    });
    apiMocks.submitRelay.mockResolvedValue({ runId: 'run-1', status: 'running' });
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    const container = await mount(
      <FailureRelayPanel graph={g} step={stepOf(g)} runId="run-1" />,
    );
    const textarea = container.querySelector('textarea[data-relay-text-input="true"]') as HTMLTextAreaElement;
    setTextareaValue(textarea, '直接提交的替代内容');
    await act(async () => {
      submitButton(container).dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    expect(apiMocks.submitRelay).toHaveBeenCalledTimes(1);
    const [runId, nodeId] = apiMocks.submitRelay.mock.calls[0] as [string, string, Record<string, unknown>];
    expect(runId).toBe('run-1');
    expect(nodeId).toBe('step-1');
  });

  it('rejects a file larger than 64MB with a Chinese size message before uploading', async () => {
    const g = graph('image');
    apiMocks.createUploadTarget.mockResolvedValue({
      uploadUrl: 'http://storage.test/put',
      storageUri: 'sl://bucket/x.png',
      key: 'x',
    });
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    const onRelay = vi.fn();
    const container = await mount(
      <FailureRelayPanel graph={g} step={stepOf(g)} onRelay={onRelay} />,
    );
    const input = container.querySelector('input[data-relay-file-input="true"]') as HTMLInputElement;
    const bigFile = new File(['x'], 'huge.png', { type: 'image/png' });
    Object.defineProperty(bigFile, 'size', { value: 65 * 1024 * 1024, configurable: true });
    Object.defineProperty(input, 'files', { value: [bigFile], configurable: true });
    await act(async () => {
      input.dispatchEvent(new Event('change', { bubbles: true }));
    });

    expect(container.textContent).toContain('64MB');
    expect(container.textContent).toContain('上限');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(onRelay).not.toHaveBeenCalled();
    expect(submitButton(container).disabled).toBe(true);
  });
});

describe('FailureRelayPanel 失败态与草稿隔离（P1-8）', () => {
  it('失败时保留手填文本并显示 relay 错误，不清空草稿', async () => {
    const g = graph('text');
    apiMocks.createUploadTarget.mockResolvedValue({
      uploadUrl: 'http://storage.test/put',
      storageUri: 'sl://bucket/fail.txt',
      key: 'fail',
    });
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    const onRelay = vi.fn().mockRejectedValue(new Error('后端接力失败'));
    const container = await mount(
      <FailureRelayPanel graph={g} step={stepOf(g)} onRelay={onRelay} />,
    );
    const textarea = container.querySelector('textarea[data-relay-text-input="true"]') as HTMLTextAreaElement;
    setTextareaValue(textarea, '别把我清掉');
    await act(async () => {
      submitButton(container).dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    // 草稿仍在，且错误信息上屏。
    expect(
      (container.querySelector('textarea[data-relay-text-input="true"]') as HTMLTextAreaElement).value,
    ).toBe('别把我清掉');
    expect(container.textContent).toContain('后端接力失败');
  });

  it('切到另一个失败步骤（同为文本）时清空上一份草稿，不串台', async () => {
    const g = graph('text');
    // 再造一个独立的失败步骤及其产出，媒体同为 text。
    const graph2: GraphIR = {
      ...g,
      nodes: [
        ...g.nodes,
        {
          id: 'step-2',
          nodeType: 'step',
          label: '第二步',
          kind: 'skill',
          executionTier: 'fast',
          skillRef: { skillId: 'y', skillVersion: '1' },
          inputs: [],
          outputs: [],
          config: {},
          budget: { maxSteps: 1, maxTokens: 1, timeoutSec: 1 },
        },
        {
          id: 'art-2',
          nodeType: 'artifact',
          label: '第二步产出',
          dataType: { media: 'text', cardinality: 'single' },
        },
      ],
      edges: [
        ...g.edges,
        { id: 'e2', source: 'step-2', target: 'art-2', direction: 'step_to_artifact', slot: 'out', kind: 'data' },
      ],
    };
    const step1 = graph2.nodes.find((n) => n.id === 'step-1') as StepNode;
    const step2 = graph2.nodes.find((n) => n.id === 'step-2') as StepNode;

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(<FailureRelayPanel graph={graph2} step={step1} onRelay={vi.fn()} />);
    });
    mounted.push({ unmount: () => { act(() => root.unmount()); container.remove(); } });

    const textarea = container.querySelector('textarea[data-relay-text-input="true"]') as HTMLTextAreaElement;
    setTextareaValue(textarea, '第一步的草稿');

    await act(async () => {
      root.render(<FailureRelayPanel graph={graph2} step={step2} onRelay={vi.fn()} />);
    });
    const next = container.querySelector('textarea[data-relay-text-input="true"]') as HTMLTextAreaElement;
    expect(next.value).toBe('');
  });
});
