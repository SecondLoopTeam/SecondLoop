// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { GraphIR, RunView } from '@secondloop/core';

// The panel resolves previews through the API client; stub it so the test does not reach the
// network and every preview resolves deterministically.
vi.mock('../api.js', () => ({
  getArtifactPreview: vi.fn(async (artifactId: string) => ({
    artifactId,
    media: 'markdown',
    text: '产出内容示例',
    url: '/storage/x.md',
    sizeBytes: 128,
  })),
}));

import { RunDataPanel } from './RunDataPanel.js';

function graph(): GraphIR {
  return {
    graphId: 'g-1',
    version: 1,
    blackboardSchemaVersion: 1,
    nodes: [
      { id: 'a-entry', nodeType: 'artifact', label: '需求入口', dataType: { media: 'text', cardinality: 'single' } },
      { id: 's-1', nodeType: 'step', label: '改写步骤', kind: 'skill', executionTier: 'fast', skillRef: { skillId: 'x', skillVersion: '1' }, inputs: [], outputs: [], config: {}, budget: { maxSteps: 1, maxTokens: 1, timeoutSec: 1 } },
      { id: 'a-out', nodeType: 'artifact', label: '首图文案', dataType: { media: 'markdown', cardinality: 'single' } },
    ],
    edges: [],
  };
}

function runView(): RunView {
  return {
    runId: 'run-1',
    workspaceId: 'ws',
    graphId: 'g-1',
    graphVersion: 1,
    runNumber: 3,
    status: 'succeeded',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    lastSeq: 10,
    nodes: [
      {
        nodeId: 's-1',
        nodeType: 'step',
        state: 'succeeded',
        attempt: 1,
        durationMs: 12_400,
        fromCache: true,
        inputArtifactNodeIds: ['a-entry'],
      },
      {
        nodeId: 'a-entry',
        nodeType: 'artifact',
        state: 'succeeded',
        attempt: 1,
        entrySourceInput: { value: '写一篇冷萃咖啡种草文案' },
      },
      {
        nodeId: 'a-out',
        nodeType: 'artifact',
        state: 'succeeded',
        attempt: 1,
        // The artifact repeats its step's duration and cache flag; the panel must not
        // count either a second time. This is the exact shape `buildRunView` emits.
        durationMs: 12_400,
        fromCache: true,
        producerStepId: 's-1',
        artifact: {
          artifactId: 'art-out',
          runId: 'run-1',
          nodeId: 'a-out',
          attempt: 1,
          inputHash: 'h',
          type: 'markdown',
          summary: '种草木兰',
          storageUri: 'sl://x',
          sizeBytes: 128,
          origin: 'run',
        },
      },
    ],
  };
}

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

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
    // Flush the preview fetch's resolved promise so the output pane settles before assertions.
    await Promise.resolve();
  });
  mounted.push({
    unmount: () => {
      act(() => root.unmount());
      container.remove();
    },
  });
  return container;
}

const noop = (): void => undefined;

function props(overrides: Partial<React.ComponentProps<typeof RunDataPanel>> = {}) {
  return {
    run: runView(),
    expanded: true,
    onToggleExpanded: noop,
    onFocusNode: noop,
    onReplay: noop,
    graph: graph(),
    ...overrides,
  };
}

describe('RunDataPanel collapsed', () => {
  it('renders the compact 运行数据 capsule', async () => {
    const container = await mount(<RunDataPanel {...props({ expanded: false })} />);
    expect(container.textContent).toContain('运行数据');
    expect(container.querySelector('[data-run-data-panel]')).toBeNull();
  });
});

describe('RunDataPanel expanded', () => {
  it('shows the run header, both column titles and the replay button', async () => {
    const container = await mount(<RunDataPanel {...props()} />);
    const panel = container.querySelector('[data-run-data-panel]');
    expect(panel).not.toBeNull();
    expect(container.textContent).toContain('第 3 次运行');
    expect(container.querySelector('[data-panel-left]')?.textContent).toContain('改写步骤');
    expect(container.textContent).toContain('输入内容');
    expect(container.textContent).toContain('产出内容');
    expect(container.textContent).toContain('用这次的输入再跑一遍');
    // One copy button per pane.
    expect(container.querySelectorAll('[data-copy-button]').length).toBe(2);
  });

  it('renders the selected step’s input value and its produced output', async () => {
    const container = await mount(<RunDataPanel {...props()} />);
    // The step is selected by default and its entry input shows the source value.
    expect(container.textContent).toContain('写一篇冷萃咖啡种草文案');
    // Its produced artifact preview resolves from the stubbed API.
    expect(container.textContent).toContain('产出内容示例');
  });

  it('double-clicking a left row calls onFocusNode with that node id', async () => {
    const onFocusNode = vi.fn();
    const container = await mount(<RunDataPanel {...props({ onFocusNode })} />);
    const row = container.querySelector('[data-run-node="a-out"]');
    expect(row).not.toBeNull();
    act(() => {
      row?.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    });
    expect(onFocusNode).toHaveBeenCalledWith('a-out');
  });

  it('counts only step nodes for total time and cache hits, and hides artifact durations', async () => {
    const container = await mount(<RunDataPanel {...props()} />);
    // Header: the step alone, not the artifact that repeats its 12.4 s / cache flag.
    expect(container.textContent).toContain('总耗时 12.4 秒');
    expect(container.textContent).toContain('缓存命中 1 处');
    // The step row shows its duration; the artifact row does not print the same value twice.
    const stepRow = container.querySelector('[data-run-node="s-1"]');
    const artifactRow = container.querySelector('[data-run-node="a-out"]');
    expect(stepRow?.textContent).toContain('12.4 秒');
    expect(artifactRow?.textContent).not.toContain('12.4');
  });

  it('shows a Chinese guide when there is no run', async () => {
    const container = await mount(<RunDataPanel {...props({ run: null })} />);
    expect(container.querySelector('[data-run-empty]')).not.toBeNull();
    expect(container.textContent).toContain('本次还没有运行数据');
  });
});
