// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import type { ArtifactPreviewResponse, GraphIR, MediaKind, RunView } from '@secondloop/core';
import { TextReviewModal } from './TextReviewModal.js';
import { ReviewModal } from './ReviewModal.js';

/**
 * WP-C2: the review screens must read a markdown / JSON artifact as a document, not as its
 * first raw characters.
 *
 * Two regressions are pinned here. The text modal used to split the markdown source into
 * `标题：…` fields, which left tables as a row of `|---|`; it now typesets GFM. And the upstream
 * reference column used to receive an upstream body cut to 240 characters *before* any JSON
 * parse, so a legal upstream JSON arrived malformed; the column now renders a structure
 * summary (`列表 · 20 项`) from the complete value.
 */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const noop = (): void => undefined;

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

const MARKDOWN = [
  '# 冷萃液测评报告',
  '',
  '| 维度 | 结论 |',
  '| --- | --- |',
  '| 口感 | 顺滑 |',
  '| 回甘 | 明显 |',
  '',
  '- 12 小时低温慢萃',
  '- 0 糖 0 脂',
  '',
  '- [x] 已校对',
  '',
  '> 结论来自 20 条竞品笔记',
  '',
  '```',
  'const ratio = 1 / 12;',
  '```',
  '',
  '[资料来源](https://example.com/report)',
].join('\n');

function textModalProps(over: Partial<React.ComponentProps<typeof TextReviewModal>> = {}) {
  return {
    label: '文案',
    text: MARKDOWN,
    manual: false,
    waitingApproval: false,
    upstream: [],
    sharedSettings: [],
    onChange: noop,
    onApprove: noop,
    onReject: noop,
    onSaveOnly: noop,
    onRestore: noop,
    onClose: noop,
    busy: false,
    ...over,
  };
}

describe('TextReviewModal 可读排版 typesets the markdown source', () => {
  it('renders a real GFM table and keeps the three tabs', () => {
    const markup = renderToStaticMarkup(
      <TextReviewModal {...textModalProps({ aiOriginal: { text: '原稿示例' } })} />,
    );

    expect(markup).toContain('data-markdown-prose="drawer"');
    expect(markup).toContain('<table');
    expect(markup).toContain('<th');
    // The raw pipe row is consumed by the table, never printed as text.
    expect(markup).not.toContain('|---|');
    expect(markup).not.toContain('| 维度 | 结论 |');
    // Headings, task lists, quotes, code and safe links all come through.
    expect(markup).toContain('冷萃液测评报告');
    expect(markup).toContain('已校对');
    expect(markup).toContain('结论来自 20 条竞品笔记');
    expect(markup).toContain('const ratio = 1 / 12;');
    expect(markup).toContain('href="https://example.com/report"');
    expect(markup).toContain('rel="noopener noreferrer"');

    expect(markup).toContain('可读排版');
    expect(markup).toContain('原文编辑');
    expect(markup).toContain('对比 AI 原稿');
  });

  it('keeps 原文编辑 as an editable markdown source', async () => {
    const container = await mount(<TextReviewModal {...textModalProps()} />);
    const rawTab = Array.from(container.querySelectorAll('button')).find((button) =>
      (button.textContent ?? '').includes('原文编辑'),
    );
    expect(rawTab).toBeDefined();
    act(() => {
      rawTab?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    const textarea = container.querySelector('textarea');
    expect(textarea).not.toBeNull();
    expect(textarea?.value).toContain('| 维度 | 结论 |');
    expect(textarea?.value).toContain('# 冷萃液测评报告');
  });
});

function upstreamGraph(upstreamMedia: MediaKind = 'json'): GraphIR {
  return {
    graphId: 'g-1',
    version: 1,
    blackboardSchemaVersion: 1,
    nodes: [
      {
        id: 'step-up',
        nodeType: 'step',
        label: '抓取竞品',
        kind: 'skill',
        executionTier: 'fast',
        skillRef: { skillId: 'x', skillVersion: '1' },
        inputs: [],
        outputs: [],
        config: {},
        budget: { maxTokens: 100 },
      },
      {
        id: 'up-json',
        nodeType: 'artifact',
        label: '竞品原始资料',
        dataType: { media: upstreamMedia, cardinality: 'single' },
      },
      {
        id: 'step-1',
        nodeType: 'step',
        label: '改写文案',
        kind: 'skill',
        executionTier: 'fast',
        skillRef: { skillId: 'x', skillVersion: '1' },
        inputs: [],
        outputs: [],
        config: {},
        budget: { maxTokens: 100 },
      },
      {
        id: 'art-1',
        nodeType: 'artifact',
        label: '文案',
        dataType: { media: 'markdown', cardinality: 'single' },
      },
    ],
    edges: [
      { id: 'e1', source: 'up-json', target: 'step-1', direction: 'artifact_to_step', slot: 'in', kind: 'data' },
      { id: 'e2', source: 'step-1', target: 'art-1', direction: 'step_to_artifact', slot: 'out', kind: 'data' },
    ],
  };
}

function upstreamRun(): RunView {
  const artifact = (nodeId: string, artifactId: string, type: 'json' | 'markdown') => ({
    nodeId,
    state: 'succeeded' as const,
    attempt: 1,
    artifact: {
      artifactId,
      runId: 'run-1',
      nodeId,
      attempt: 1,
      inputHash: 'h',
      type,
      summary: 's',
      storageUri: `sl://${artifactId}`,
      sizeBytes: 10,
      origin: 'run' as const,
    },
  });
  return {
    runId: 'run-1',
    workspaceId: 'ws',
    graphId: 'g-1',
    graphVersion: 1,
    runNumber: 1,
    status: 'running',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    lastSeq: 1,
    nodes: [artifact('up-json', 'u1', 'json'), artifact('art-1', 'a1', 'markdown')],
  };
}

/** A legal upstream payload whose 240th character falls in the middle of the videos array. */
const FULL_UPSTREAM_JSON = {
  account: 'MS4wLjABAAAA_very_long_open_id',
  videos: Array.from({ length: 20 }, (_, index) => ({
    id: index + 1,
    title: `竞品笔记标题 #${String(index + 1)}`,
    likes: 100 + index,
  })),
};

function previews(upstream: ArtifactPreviewResponse): Record<string, ArtifactPreviewResponse> {
  return {
    'art-1': {
      artifactId: 'a1',
      media: 'markdown',
      url: '/storage/a1',
      sizeBytes: 10,
      text: MARKDOWN,
    },
    'up-json': upstream,
  };
}

function reviewModal(
  upstream: ArtifactPreviewResponse,
  overrides: Partial<React.ComponentProps<typeof ReviewModal>> = {},
) {
  const props: React.ComponentProps<typeof ReviewModal> = {
    nodeId: 'art-1',
    run: upstreamRun(),
    graph: upstreamGraph(upstream.media),
    previews: previews(upstream),
    previewErrors: {},
    onLoadPreview: noop,
    onRetryPreview: noop,
    onDecision: noop,
    onReplace: noop,
    onRestore: noop,
    onChange: noop,
    onSaveOnly: noop,
    onClose: noop,
    busy: false,
    sharedSettings: [],
    ...overrides,
  };
  return <ReviewModal {...props} />;
}

describe('ReviewModal 上游参考资料 renders the complete upstream body', () => {
  it('summarises a 20-item JSON upstream instead of a 240-char fragment', () => {
    const json = FULL_UPSTREAM_JSON;
    const fullText = JSON.stringify(json);
    expect(fullText.length).toBeGreaterThan(240);
    const markup = renderToStaticMarkup(
      reviewModal({
        artifactId: 'u1',
        media: 'json',
        url: '/storage/u1',
        sizeBytes: 10,
        json,
        text: fullText,
      }),
    );

    expect(markup).toContain('竞品原始资料');
    expect(markup).toContain('data-json-summary="reference"');
    // The entry count is only knowable from the complete array, so this is the proof the
    // body was not cut before parsing.
    expect(markup).toContain('列表 · 20 项');
    expect(markup).toContain('>account<');
    expect(markup).toContain('very_long_open_id');
    // No raw JSON prefix is drawn as if it were prose.
    expect(markup).not.toContain('{"account"');
  });

  it('typesets a markdown upstream as a real table', () => {
    const markup = renderToStaticMarkup(
      reviewModal({
        artifactId: 'u1',
        media: 'markdown',
        url: '/storage/u1',
        sizeBytes: 10,
        text: MARKDOWN,
      }),
    );

    expect(markup).toContain('上游参考资料');
    expect(markup).toContain('data-markdown-prose="reference"');
    // The typeset table is the sidebar's, not the target body the modal already draws.
    const sidebar = markup.slice(markup.indexOf('上游参考资料'));
    expect(sidebar).toContain('<table');
    expect(markup).not.toContain('|---|');
  });
});

describe('ReviewModal 上游 JSON 三态：pending / error 不误报畸形 (P2-1)', () => {
  const targetPreview = {
    artifactId: 'a1',
    media: 'markdown' as const,
    url: '/storage/a1',
    sizeBytes: 10,
    text: MARKDOWN,
  };

  it('a still-loading upstream JSON shows loading, never the malformed notice', () => {
    const markup = renderToStaticMarkup(
      reviewModal(
        { artifactId: 'u1', media: 'json', url: '/storage/u1', sizeBytes: 10 },
        { previews: { 'art-1': targetPreview } },
      ),
    );
    expect(markup).not.toContain('JSON 格式异常，已切换原文显示');
    expect(markup).not.toContain('data-artifact-json-invalid="true"');
    expect(markup).toContain('data-artifact-preview-loading="true"');
  });

  it('a failed upstream JSON shows the error, never the malformed notice', () => {
    const markup = renderToStaticMarkup(
      reviewModal(
        { artifactId: 'u1', media: 'json', url: '/storage/u1', sizeBytes: 10, text: '{"videos": [' },
        { previewErrors: { 'up-json': '预览服务不可用' } },
      ),
    );
    expect(markup).not.toContain('JSON 格式异常，已切换原文显示');
    expect(markup).not.toContain('data-artifact-json-invalid="true"');
    expect(markup).toContain('data-artifact-preview-error="true"');
  });

  it('an actually malformed upstream body still shows the malformed notice', () => {
    const markup = renderToStaticMarkup(
      reviewModal({
        artifactId: 'u1',
        media: 'json',
        url: '/storage/u1',
        sizeBytes: 10,
        text: '{"videos": [',
      }),
    );
    expect(markup).toContain('JSON 格式异常，已切换原文显示');
    expect(markup).toContain('data-artifact-json-invalid="true"');
  });
});

describe('TextReviewModal 按 media 分派 (P2-3)', () => {
  it('draws plain text pre-wrapped and literal: no heading, no emphasis, line breaks kept', () => {
    const plain = '# 不是标题\n*不是强调* _也不是_\n第一行\n第二行';
    const markup = renderToStaticMarkup(
      <TextReviewModal {...textModalProps({ media: 'text', text: plain })} />,
    );
    expect(markup).toContain('data-plain-text="true"');
    expect(markup).toContain('whitespace-pre-wrap');
    expect(markup).toContain('第一行\n第二行');
    expect(markup).not.toContain('data-markdown-prose');
    // The `#` line is literal text, not rendered as a heading (the modal title is an `<h1>`).
    expect(markup).not.toContain('不是标题</h1>');
    expect(markup).not.toContain('<em');
    expect(markup).not.toContain('<strong');
  });

  it('still typesets markdown media as real GFM', () => {
    const markup = renderToStaticMarkup(
      <TextReviewModal {...textModalProps({ media: 'markdown' })} />,
    );
    expect(markup).toContain('data-markdown-prose="drawer"');
    expect(markup).not.toContain('data-plain-text="true"');
    expect(markup).toContain('<table');
  });
});