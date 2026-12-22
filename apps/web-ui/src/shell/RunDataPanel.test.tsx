// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ArtifactPreviewResponse, GraphIR, RunView } from '@secondloop/core';

// The panel resolves previews through the API client; stub it so the test does not reach the
// network and every preview resolves deterministically. Individual tests swap the
// implementation when they need to hold a response open (see the stale-preview case).
vi.mock('../api.js', () => ({ getArtifactPreview: vi.fn() }));

import { getArtifactPreview } from '../api.js';
import { RunDataPanel } from './RunDataPanel.js';

function preview(artifactId: string, text: string): ArtifactPreviewResponse {
  return { artifactId, media: 'markdown', text, url: '/storage/x.md', sizeBytes: text.length };
}

beforeEach(() => {
  vi.mocked(getArtifactPreview).mockReset();
  vi.mocked(getArtifactPreview).mockImplementation(async (artifactId: string) =>
    preview(artifactId, '产出内容示例'),
  );
});

function graph(): GraphIR {
  return {
    graphId: 'g-1',
    version: 1,
    blackboardSchemaVersion: 1,
    nodes: [
      { id: 'a-entry', nodeType: 'artifact', label: '需求入口', dataType: { media: 'text', cardinality: 'single' } },
      { id: 's-1', nodeType: 'step', label: '改写步骤', kind: 'skill', executionTier: 'fast', skillRef: { skillId: 'x', skillVersion: '1' }, inputs: [], outputs: [], config: {}, budget: { maxTokens: 1 } },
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
  const { container } = await mountControlled(element);
  return container;
}

/** A mount whose element can be re-rendered, so a test can collapse and re-expand the panel. */
async function mountControlled(
  element: React.ReactElement,
): Promise<{ container: HTMLDivElement; render(next: React.ReactElement): Promise<void> }> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  const render = async (next: React.ReactElement): Promise<void> => {
    await act(async () => {
      root.render(next);
      // Flush the preview fetch's resolved promise so the output pane settles before assertions.
      await Promise.resolve();
    });
  };
  await render(element);
  mounted.push({
    unmount: () => {
      act(() => root.unmount());
      container.remove();
    },
  });
  return { container, render };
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

describe('RunDataPanel preview loading', () => {
  interface PendingPreview {
    artifactId: string;
    resolve(value: ArtifactPreviewResponse): void;
  }

  /** Hold every preview response open, so a test decides when (and if) it lands. */
  function deferredPreviews(): PendingPreview[] {
    const pending: PendingPreview[] = [];
    vi.mocked(getArtifactPreview).mockImplementation(
      (artifactId) =>
        new Promise<ArtifactPreviewResponse>((resolve) => {
          pending.push({ artifactId, resolve });
        }),
    );
    return pending;
  }

  it('refetches a preview abandoned by a collapse instead of showing the body fetched under it', async () => {
    const pending = deferredPreviews();
    const { container, render } = await mountControlled(<RunDataPanel {...props()} />);
    expect(pending.map((item) => item.artifactId)).toEqual(['art-out']);

    await render(<RunDataPanel {...props({ expanded: false })} />);
    await act(async () => {
      pending[0]?.resolve(preview('art-out', '收起期间的产出'));
      await Promise.resolve();
    });
    expect(container.textContent).not.toContain('收起期间的产出');

    // Re-expanding has to ask again: the dropped request hands its id back to the guard.
    await render(<RunDataPanel {...props()} />);
    expect(pending.map((item) => item.artifactId)).toEqual(['art-out', 'art-out']);
    await act(async () => {
      pending[1]?.resolve(preview('art-out', '重新展开后的产出'));
      await Promise.resolve();
    });
    expect(container.textContent).toContain('重新展开后的产出');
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

  it('shows the persisted token total in the header for an aborted run', async () => {
    // The abort path persists usage onto the aborted step; the run-data panel must surface it
    // like any other terminal state, not only for a fully succeeded run.
    const abortedRun: RunView = {
      ...runView(),
      status: 'aborted',
      nodes: [
        {
          nodeId: 's-1',
          nodeType: 'step',
          state: 'aborted',
          attempt: 1,
          durationMs: 6000,
          usage: {
            promptTokens: 800,
            completionTokens: 220,
            sandboxSeconds: 0,
            modelCalls: 1,
            durationMs: 6000,
          },
          inputArtifactNodeIds: ['a-entry'],
        },
      ],
    };
    const container = await mount(<RunDataPanel {...props({ run: abortedRun })} />);
    expect(container.textContent).toContain('总耗时 6.0 秒');
    expect(container.textContent).toContain('已用 1,020 Token');
  });

  it('shows the fallback wall-clock span on a failed step row that reported no duration', async () => {
    // The header already falls back to `finishedAt - startedAt` for a failed step; the row
    // used to read `durationMs ?? usage.durationMs` on its own and print "0 毫秒", so the
    // same run claimed real seconds in one place and nothing in the other. Both now share
    // `stepDurationMs`.
    const failedRun: RunView = {
      ...runView(),
      status: 'failed',
      nodes: [
        {
          nodeId: 's-1',
          nodeType: 'step',
          state: 'failed',
          attempt: 1,
          startedAt: '2026-01-01T00:00:00.000Z',
          finishedAt: '2026-01-01T00:00:15.000Z',
          inputArtifactNodeIds: ['a-entry'],
        },
      ],
    };
    const container = await mount(<RunDataPanel {...props({ run: failedRun })} />);
    expect(container.textContent).toContain('总耗时 15.0 秒');
    const row = container.querySelector('[data-run-node="s-1"]');
    expect(row?.textContent).toContain('15.0 秒');
    expect(row?.textContent).not.toContain('0 毫秒');
  });

  it('shows a Chinese guide when there is no run', async () => {
    const container = await mount(<RunDataPanel {...props({ run: null })} />);
    expect(container.querySelector('[data-run-empty]')).not.toBeNull();
    expect(container.textContent).toContain('本次还没有运行数据');
  });

  it('paints the 缓存 and 待拍板 pills with the accessible ink tokens', async () => {
    // Both pills are 10px on a soft ground. `text-accent` measured 3.99:1 and
    // `text-warning` 4.02:1 there in the light theme, so each moved onto its `-ink` twin.
    const container = await mount(
      <RunDataPanel
        {...props({
          run: {
            ...runView(),
            nodes: [
              ...runView().nodes,
              { nodeId: 's-publish', nodeType: 'step', state: 'waiting_approval', attempt: 1 },
            ],
          },
        })}
      />,
    );
    const pill = (nodeId: string, text: string): Element | undefined =>
      [
        ...(container.querySelector(`[data-run-node="${nodeId}"]`)?.querySelectorAll('span') ??
          []),
      ].find((element) => element.textContent === text);

    const cache = pill('s-1', '已复用缓存结果（未重跑）');
    expect(cache?.className).toContain('text-accent-ink');
    expect(cache?.className).not.toMatch(/text-accent(?!-ink)/);

    const waiting = pill('s-publish', '待拍板');
    expect(waiting?.className).toContain('text-warning-ink');
    expect(waiting?.className).not.toMatch(/text-warning(?!-ink)/);
  });
});

/*
 * WP-B (Issue #67): the run-data panel uses the same shared `ArtifactPreview` at drawer
 * density instead of its own switch, so a JSON artifact is a real collapsible tree and a
 * markdown one is a real table here too.
 */
describe('RunDataPanel shared artifact preview (WP-B)', () => {
  it('renders a JSON artifact as the shared collapsible tree', async () => {
    vi.mocked(getArtifactPreview).mockImplementation(async (artifactId) => ({
      artifactId,
      media: 'json',
      json: { rows: [1, 2, 3] },
      url: '/storage/a.json',
      sizeBytes: 40,
    }));
    const base = runView();
    const jsonRun: RunView = {
      ...base,
      nodes: base.nodes.map((node) =>
        node.nodeId === 'a-out'
          ? {
              ...node,
              artifact: node.artifact === undefined ? undefined : { ...node.artifact, type: 'json' },
            }
          : node,
      ),
    };
    const container = await mount(<RunDataPanel {...props({ run: jsonRun })} />);
    expect(container.querySelector('[data-json-tree="drawer"]')).not.toBeNull();
    expect(container.textContent).toContain('列表 · 3 项');
  });

  it('typesets a markdown artifact into a real table, never raw pipe syntax', async () => {
    vi.mocked(getArtifactPreview).mockImplementation(async (artifactId) => ({
      artifactId,
      media: 'markdown',
      text: '| a | b |\n| --- | --- |\n| 1 | 2 |',
      url: '/storage/x.md',
      sizeBytes: 30,
    }));
    const container = await mount(<RunDataPanel {...props()} />);
    expect(container.querySelector('[data-markdown-prose="drawer"]')).not.toBeNull();
    expect(container.querySelector('table')).not.toBeNull();
    expect(container.textContent).not.toContain('|---|');
  });

  it('gives an image artifact a readable alt from its node label (P2-5)', async () => {
    vi.mocked(getArtifactPreview).mockImplementation(async (artifactId) => ({
      artifactId,
      media: 'image',
      url: '/storage/pic.png',
      sizeBytes: 120,
    }));
    const base = runView();
    const imageRun: RunView = {
      ...base,
      nodes: base.nodes.map((node) =>
        node.nodeId === 'a-out'
          ? {
              ...node,
              artifact:
                node.artifact === undefined ? undefined : { ...node.artifact, type: 'image' },
            }
          : node,
      ),
    };
    const container = await mount(<RunDataPanel {...props({ run: imageRun })} />);
    const img = container.querySelector('[data-media-frame="image"] img');
    expect(img).not.toBeNull();
    expect(img?.getAttribute('alt')).toBe('首图文案');
  });
});

describe('RunDataPanel model snapshot display (Issue #64)', () => {
  it('shows 本次使用 per step from node.modelSnapshot and — for old runs', async () => {
    const run = runView();
    run.nodes = run.nodes.map((node) =>
      node.nodeId === 's-1'
        ? {
            ...node,
            modelSnapshot: {
              llm: {
                modelId: 'm1',
                modelKey: 'gpt-4.1',
                displayName: 'GPT-4.1',
                providerId: 'p1',
                providerName: 'OpenAI 官方',
                protocol: 'openai',
                reasoningEffort: 'high',
                temperature: 0.7,
                capabilitiesFingerprint: 'fp',
              },
            },
          }
        : node,
    );
    const container = await mount(<RunDataPanel {...props({ run })} />);
    const stepRow = container.querySelector('[data-run-node="s-1"]');
    expect(stepRow?.textContent).toContain('本次使用：OpenAI 官方 · GPT-4.1（高）');
    // Artifact rows have no model slot; old-run step nodes show the — fallback.
    expect(container.querySelector('[data-run-node="a-out"]')?.textContent).not.toContain('本次使用');
    expect(container.querySelectorAll('[data-run-model-usage]').length).toBe(1);
  });

  it('renders — without throwing for a run created before model snapshots existed', async () => {
    const container = await mount(<RunDataPanel {...props()} />);
    expect(container.querySelector('[data-run-node="s-1"]')?.textContent).toContain('本次使用：—');
  });
});
