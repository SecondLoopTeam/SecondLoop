import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ArtifactContentPanel, aiBaselineForMedia, aiBaselinePresent } from './ArtifactContentPanel.js';
import type { ArtifactContentModel } from './model.js';

/**
 * The unified body dispatcher's contracts (Issue #168): it renders each of the six media kinds
 * through the shared renderers, and the 「对比 AI 原稿」 tab appears only when a real baseline
 * exists — an empty compare tab is exactly what the spec forbids.
 */

const noop = (): void => undefined;

function render(model: ArtifactContentModel, over: Partial<React.ComponentProps<typeof ArtifactContentPanel>> = {}) {
  return renderToStaticMarkup(<ArtifactContentPanel model={model} {...over} />);
}

describe('ArtifactContentPanel 按 media 分发', () => {
  it('json 走共享 JsonContentPanel', () => {
    const html = render({ media: 'json', json: { items: [{ a: 1 }] } });
    expect(html).toContain('data-artifact-content-panel="json"');
    expect(html).toContain('data-json-content-panel="true"');
  });

  it('markdown 走共享 MarkdownProse，typeset 成文档', () => {
    const html = render({ media: 'markdown', text: '| a | b |\n| - | - |\n| 1 | 2 |' });
    expect(html).toContain('data-markdown-prose="drawer"');
    expect(html).toContain('<table');
  });

  it('text 走 pre-wrap 纯文本而不是 markdown 排版', () => {
    const html = render({ media: 'text', text: '# 不是标题\n第一行\n第二行' });
    expect(html).toContain('data-plain-text="true"');
    expect(html).toContain('第一行\n第二行');
    expect(html).not.toContain('data-markdown-prose');
  });

  it('image 走高清画布（可缩放）', () => {
    const html = render({ media: 'image', url: '/storage/x.png', mediaUrls: ['/storage/x.png', '/storage/y.png'] });
    expect(html).toContain('data-artifact-body="image"');
    expect(html).toContain('type="range"');
    expect(html).toContain('data-image-album="true"');
  });

  it('video / audio 走原生播放器', () => {
    expect(render({ media: 'video', url: '/storage/v.mp4' })).toContain('<video');
    expect(render({ media: 'audio', url: '/storage/a.mp3' })).toContain('<audio');
  });

  it('非 PDF 的 bundle 只给下载卡、绝不 iframe', () => {
    const html = render({ media: 'bundle', url: '/storage/a.html', fileName: 'a.html', mimeType: 'text/html', sizeBytes: 12 });
    expect(html).toContain('data-artifact-body="file"');
    expect(html).toContain('仅供下载查看');
    expect(html).not.toContain('<iframe');
  });
});

describe('安全嵌入边界（P1.1）', () => {
  it('text/html 类型即使文件名叫 a.pdf 也绝不内嵌 iframe', () => {
    const html = render({ media: 'bundle', url: '/storage/a.pdf', fileName: 'a.pdf', mimeType: 'text/html' });
    expect(html).not.toContain('<iframe');
    expect(html).toContain('仅供下载查看');
  });

  it('外域 HTTPS 的 PDF 也不内嵌（只允许同源）', () => {
    const html = render({ media: 'bundle', url: 'https://evil.example.com/a.pdf', fileName: 'a.pdf', mimeType: 'application/pdf' });
    expect(html).not.toContain('<iframe');
    expect(html).toContain('下载文件');
  });

  it('斜杠后夹制表符的协议相对绕过（/\t/evil.example）不内嵌', () => {
    // `new URL('/\t/evil.example/a.pdf', origin)` resolves to the external host `evil.example`.
    const html = render({ media: 'bundle', url: '/\t/evil.example/a.pdf', fileName: 'a.pdf', mimeType: 'application/pdf' });
    expect(html).not.toContain('<iframe');
    expect(html).toContain('仅供下载查看');
  });

  it('反斜杠协议相对绕过（/\\evil.example）不内嵌', () => {
    const html = render({ media: 'bundle', url: '/\\evil.example/a.pdf', fileName: 'a.pdf', mimeType: 'application/pdf' });
    expect(html).not.toContain('<iframe');
  });

  it('协议相对 //evil.example 不内嵌', () => {
    const html = render({ media: 'bundle', url: '//evil.example/a.pdf', fileName: 'a.pdf', mimeType: 'application/pdf' });
    expect(html).not.toContain('<iframe');
  });

  it('bundle 只有 items 时用首项 URL 生成下载卡（P2.5）', () => {
    const html = render({ media: 'bundle', items: [{ url: '/storage/a.zip', name: 'a.zip', mimeType: 'application/zip', sizeBytes: 10 }] });
    expect(html).toContain('data-artifact-body="file"');
    expect(html).toContain('下载文件');
    expect(html).toContain('a.zip');
  });

  it('同源相对路径的 PDF 才内嵌', () => {
    const html = render({ media: 'bundle', url: '/storage/a.pdf', fileName: 'a.pdf', mimeType: 'application/pdf' });
    expect(html).toContain('<iframe');
  });

  it('data: 图片不进入 <img src>，退回占位提示', () => {
    const html = render({ media: 'image', url: 'data:image/png;base64,AAAA' });
    expect(html).not.toContain('src="data:');
    expect(html).toContain('暂无图片');
  });

  it('javascript: 视频源不进入 <video src>', () => {
    const html = render({ media: 'video', url: 'javascript:alert(1)' });
    expect(html).not.toContain('javascript:alert(1)');
  });
});

describe('有效基线按媒体判定（P1.3）', () => {
  it('JSON 原稿文本非法时不认作基线（不出对比页签）', () => {
    const html = render({ media: 'json', json: { a: 1 }, aiOriginal: { text: 'no' } });
    expect(html).not.toContain('data-artifact-tab="compare"');
  });

  it('JSON 原稿合法（含 null）时出现对比页签', () => {
    expect(render({ media: 'json', json: { a: 1 }, aiOriginal: { text: 'null' } })).toContain('data-artifact-tab="compare"');
    expect(render({ media: 'json', json: { a: 1 }, aiOriginal: { json: null } })).toContain('data-artifact-tab="compare"');
  });

  it('文本无基线不出对比页签', () => {
    const html = render({ media: 'markdown', text: '正文' });
    expect(html).not.toContain('data-artifact-tab="compare"');
  });

  it('aiBaselineForMedia：JSON 非法文本 false，合法文本/null true', () => {
    expect(aiBaselineForMedia('json', { text: 'no' })).toBe(false);
    expect(aiBaselineForMedia('json', { text: '{"a":1}' })).toBe(true);
    expect(aiBaselineForMedia('json', { json: null })).toBe(true);
    expect(aiBaselineForMedia('markdown', { text: '   ' })).toBe(false);
    expect(aiBaselineForMedia('markdown', { text: '原稿' })).toBe(true);
  });
});

describe('对比 AI 原稿页签只在有基线时渲染', () => {
  it('无 aiOriginal 时不出现对比页签', () => {
    const html = render({ media: 'json', json: { a: 1 } });
    expect(html).not.toContain('data-artifact-tab="compare"');
    expect(html).toContain('data-artifact-tab="readable"');
    expect(html).toContain('data-artifact-tab="raw"');
  });

  it('有 aiOriginal 基线时出现对比页签', () => {
    const html = render({ media: 'json', json: { a: 1 }, aiOriginal: { json: { a: 2 } } });
    expect(html).toContain('data-artifact-tab="compare"');
  });

  it('aiBaselinePresent 只认有效基线', () => {
    expect(aiBaselinePresent(null)).toBe(false);
    expect(aiBaselinePresent(undefined)).toBe(false);
    expect(aiBaselinePresent({})).toBe(false);
    expect(aiBaselinePresent({ text: '   ' })).toBe(false);
    expect(aiBaselinePresent({ json: null })).toBe(true);
    expect(aiBaselinePresent({ text: '{"a":1}' })).toBe(true);
  });
});

describe('readOnly 横幅', () => {
  it('readOnly 时展示统一只读横幅', () => {
    const html = render({ media: 'json', json: { a: 1 } }, { readOnly: true });
    expect(html).toContain('data-read-only-notice="true"');
  });
});
