// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { ArtifactPreview } from './ArtifactPreview.js';
import { describeNode } from './json-shape.js';
import type { ArtifactPreviewView } from './artifact-preview.js';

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
  });
  mounted.push({
    unmount: () => {
      act(() => root.unmount());
      container.remove();
    },
  });
  return container;
}

function view(over: Partial<ArtifactPreviewView> = {}): ArtifactPreviewView {
  return {
    kind: 'text',
    media: 'text',
    sizeLabel: '1.0 kB',
    loading: false,
    fromCache: false,
    ...over,
  };
}

describe('ArtifactPreview', () => {
  it('summarises JSON on a card and opens the full tree in the drawer', async () => {
    const value = { account: 'MS4w', videos: [1, 2] };
    const shape = describeNode(value);
    const card = await mount(
      <ArtifactPreview
        view={view({ kind: 'json', media: 'json', jsonShape: shape, jsonValue: value })}
        density="card"
      />,
    );
    expect(card.querySelector('[data-json-summary="card"]')).not.toBeNull();
    expect(card.textContent).toContain('{ } 2 字段');

    const drawer = await mount(
      <ArtifactPreview
        view={view({ kind: 'json', media: 'json', jsonShape: shape, jsonValue: value })}
        density="drawer"
      />,
    );
    expect(drawer.querySelector('[data-json-tree="drawer"]')).not.toBeNull();
    expect(drawer.querySelector('[data-json-path="$.account"]')).not.toBeNull();
  });

  it('typesets a markdown artifact and keeps a plain-text one verbatim', async () => {
    const markdown = await mount(
      <ArtifactPreview
        view={view({
          kind: 'text',
          media: 'markdown',
          content: '| a | b |\n| --- | --- |\n| 1 | 2 |',
        })}
        density="card"
      />,
    );
    expect(markdown.querySelector('[data-markdown-prose="card"]')).not.toBeNull();
    expect(markdown.querySelector('table')).not.toBeNull();
    expect(markdown.textContent).not.toContain('|---|');

    const text = await mount(
      <ArtifactPreview
        view={view({ kind: 'text', media: 'text', content: '第一行\n第二行', lines: ['第一行', '第二行'] })}
        density="drawer"
      />,
    );
    expect(text.querySelector('[data-artifact-text="true"]')).not.toBeNull();
    expect(text.textContent).toContain('第一行');
  });

  it('dispatches images and files to their shared rows', async () => {
    const image = await mount(
      <ArtifactPreview
        view={view({ kind: 'image', media: 'image', imageUrl: '/objects/cover.png' })}
        density="card"
      />,
    );
    expect(image.querySelector('[data-media-frame="image"]')).not.toBeNull();
    expect(image.querySelector('img')?.getAttribute('src')).toBe('/objects/cover.png');

    const video = await mount(
      <ArtifactPreview
        view={view({ kind: 'video', media: 'video', mediaUrl: '/objects/clip.mp4' })}
        density="card"
      />,
    );
    // The card is a still frame: no controls on the canvas.
    expect(video.querySelector('video')?.hasAttribute('controls')).toBe(false);

    const drawerVideo = await mount(
      <ArtifactPreview
        view={view({ kind: 'video', media: 'video', mediaUrl: '/objects/clip.mp4' })}
        density="drawer"
      />,
    );
    expect(drawerVideo.querySelector('video')?.hasAttribute('controls')).toBe(true);

    const file = await mount(
      <ArtifactPreview
        view={view({ kind: 'file', media: 'bundle', fileName: '报告.pdf', sizeLabel: '2.4 MB' })}
        density="card"
      />,
    );
    expect(file.querySelector('[data-file-row="true"]')).not.toBeNull();
    expect(file.textContent).toContain('报告.pdf');
    expect(file.textContent).toContain('2.4 MB');
  });

  it('shows the recorded failure instead of a body', async () => {
    const container = await mount(
      <ArtifactPreview
        view={view({ kind: 'json', media: 'json', error: '产物预览读取失败（HTTP 500），请重试' })}
        density="card"
      />,
    );
    const root = container.querySelector<HTMLElement>('[data-artifact-preview-error="true"]');
    expect(root).not.toBeNull();
    expect(container.textContent).toContain('HTTP 500');
    expect(root?.className).toContain('break-words');
    expect(root?.className).toContain('line-clamp-3');
  });

  it('shows a loading body while the preview is still arriving', async () => {
    const container = await mount(
      <ArtifactPreview view={view({ kind: 'text', media: 'text', loading: true })} density="card" />,
    );
    expect(container.querySelector('[data-artifact-preview-loading="true"]')).not.toBeNull();
    expect(container.textContent).toContain('读取中');
  });

  it('falls back to the muted empty state for a blank text body', async () => {
    const container = await mount(
      <ArtifactPreview view={view({ kind: 'text', media: 'text', lines: ['  '] })} density="reference" />,
    );
    expect(container.textContent).toContain('暂无内容');
  });

  it('degrades malformed JSON to monospace full text with a notice at every density', async () => {
    const raw = Array.from({ length: 8 }, (_, index) => `line-${String(index + 1)}: {broken: ${String(index)}}`).join('\n');
    for (const density of ['card', 'drawer', 'reference'] as const) {
      const container = await mount(
        <ArtifactPreview
          view={view({ kind: 'json', media: 'json', content: raw, jsonInvalid: true })}
          density={density}
        />,
      );
      expect(container.textContent).toContain('JSON 格式异常，已切换原文显示');
      const pre = container.querySelector('[data-artifact-json-invalid-text="true"]');
      expect(pre?.tagName).toBe('PRE');
      expect(pre?.className).toContain('whitespace-pre-wrap');
      expect(pre?.className).toContain('font-mono-sm');
      // Full body, never the three-line compatibility head.
      expect(pre?.textContent).toBe(raw);
      expect(container.textContent).toContain('line-8');
      expect(container.querySelector('[data-json-summary]')).toBeNull();
      expect(container.querySelector('[data-json-tree]')).toBeNull();
      const root = container.querySelector('[data-artifact-json-invalid="true"]');
      expect(root).not.toBeNull();
      if (density === 'drawer') {
        expect(root?.className).not.toContain('max-h-[156px]');
        expect(root?.className).not.toContain('max-h-[96px]');
      }
    }
  });

  it('treats JSON text with no parsed value as malformed even without the explicit flag', async () => {
    const container = await mount(
      <ArtifactPreview
        view={view({ kind: 'json', media: 'json', content: '{\n  "broken": \n}' })}
        density="drawer"
      />,
    );
    expect(container.textContent).toContain('JSON 格式异常，已切换原文显示');
    expect(container.querySelector('[data-artifact-json-invalid="true"]')).not.toBeNull();
  });

  it('renders the full plain-text content instead of the truncated lines head', async () => {
    const full = '第一行\n第二行\n第三行\n第四行\n第五行\n第六行';
    const drawer = await mount(
      <ArtifactPreview
        view={view({ kind: 'text', media: 'text', content: full, lines: ['第一行'] })}
        density="drawer"
      />,
    );
    expect(drawer.querySelector('[data-artifact-text="true"]')?.textContent).toBe(full);
    expect(drawer.textContent).toContain('第六行');
  });
});