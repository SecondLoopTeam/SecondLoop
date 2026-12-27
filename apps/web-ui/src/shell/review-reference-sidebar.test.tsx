import React from 'react';
import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { SECRET_MASK_LABEL } from '@secondloop/core';
import { ReviewReferenceSidebar } from './ReviewReferenceSidebar.js';

const source = readFileSync(new URL('./ReviewReferenceSidebar.tsx', import.meta.url), 'utf8');

describe('ReviewReferenceSidebar shared material (Issue #33)', () => {
  it('lists shared assets read-only and masks sensitive parameters', () => {
    const html = renderToStaticMarkup(
      <ReviewReferenceSidebar
        upstream={[]}
        sharedSettings={[
          { key: 'brandVoice', value: 'warm' },
          { key: 'accessToken', value: SECRET_MASK_LABEL },
        ]}
        sharedAssets={[
          {
            name: '品牌手册.md',
            mimeType: 'text/markdown',
            sizeBytes: 2048,
            purpose: '品牌参考',
            uploaded: true,
          },
          { name: '品牌 Logo', purpose: '角标', uploaded: false },
        ]}
      />,
    );

    // Shared settings: the secret is shown only as the mask, never a plaintext.
    expect(html).toContain('brandVoice');
    expect(html).toContain('accessToken');
    expect(html).toContain(SECRET_MASK_LABEL);

    // Shared assets: readable name / type / size / purpose + upload state.
    expect(html).toContain('共享素材');
    expect(html).toContain('品牌手册.md');
    expect(html).toContain('2.0 KB');
    expect(html).toContain('品牌参考');
    expect(html).toContain('已上传');
    expect(html).toContain('品牌 Logo');
    expect(html).toContain('待上传');
  });

  it('omits the shared-material section when there are no assets (backward compatible)', () => {
    const html = renderToStaticMarkup(
      <ReviewReferenceSidebar upstream={[]} sharedSettings={[{ key: 'k', value: 'v' }]} />,
    );
    expect(html).not.toContain('共享素材');
  });
});

describe('ReviewReferenceSidebar upstream bodies (WP-C2)', () => {
  it('typesets a markdown upstream instead of showing raw pipe rows', () => {
    const html = renderToStaticMarkup(
      <ReviewReferenceSidebar
        upstream={[
          {
            label: '竞品报告',
            media: 'markdown',
            value: '| 维度 | 结论 |\n| --- | --- |\n| 口感 | 顺滑 |',
          },
        ]}
        sharedSettings={[]}
      />,
    );
    expect(html).toContain('data-markdown-prose="reference"');
    expect(html).toContain('<table');
    expect(html).toContain('顺滑');
    expect(html).not.toContain('|---|');
  });

  it('summarises a JSON upstream from its complete value', () => {
    const json = {
      account: 'MS4w',
      videos: Array.from({ length: 20 }, (_, index) => ({ id: index + 1 })),
    };
    const html = renderToStaticMarkup(
      <ReviewReferenceSidebar
        upstream={[{ label: '原始 JSON', media: 'json', value: JSON.stringify(json), json }]}
        sharedSettings={[]}
      />,
    );
    expect(html).toContain('data-json-summary="reference"');
    expect(html).toContain('列表 · 20 项');
    expect(html).toContain('account');
    // The value itself is not dumped as a 240-char one-line fragment.
    expect(html).not.toContain('"account"');
  });

  it('degrades a malformed upstream JSON to monospace full text with the fixed notice', () => {
    const raw = '{"account": "MS4w", "videos": [';
    const html = renderToStaticMarkup(
      <ReviewReferenceSidebar
        upstream={[{ label: '原始 JSON', media: 'json', value: raw }]}
        sharedSettings={[]}
      />,
    );
    // The shared renderer's fixed notice and full monospace body, not an empty summary.
    expect(html).toContain('JSON 格式异常，已切换原文显示');
    expect(html).toContain('data-artifact-json-invalid="true"');
    expect(html).toContain('data-artifact-json-invalid-text="true"');
    expect(html).toContain('videos');
  });

  it('does not call a still-loading upstream JSON malformed (P2-1)', () => {
    const html = renderToStaticMarkup(
      <ReviewReferenceSidebar
        upstream={[{ label: '原始 JSON', media: 'json', value: '', loading: true }]}
        sharedSettings={[]}
      />,
    );
    expect(html).not.toContain('JSON 格式异常，已切换原文显示');
    expect(html).not.toContain('data-artifact-json-invalid="true"');
    expect(html).toContain('data-artifact-preview-loading="true"');
  });

  it('does not call a failed upstream JSON malformed; shows the error instead (P2-1)', () => {
    const html = renderToStaticMarkup(
      <ReviewReferenceSidebar
        upstream={[
          { label: '原始 JSON', media: 'json', value: '', error: '预览读取失败：500' },
        ]}
        sharedSettings={[]}
      />,
    );
    expect(html).not.toContain('JSON 格式异常，已切换原文显示');
    expect(html).not.toContain('data-artifact-json-invalid="true"');
    expect(html).toContain('data-artifact-preview-error="true"');
  });

  it('draws upstream bodies through the shared ArtifactPreview, not a bespoke switch', () => {
    expect(source).toContain('<ArtifactPreview');
    expect(source).not.toContain('function UpstreamBody');
  });
});

describe('共享设定长值折行可复制（Issue #168）', () => {
  it('douyinAccount 等长参数完整折行（min-w-0 break-all）并提供复制按钮', () => {
    const longAccount = `MS4wLjABAAAA_${'x'.repeat(120)}`;
    const html = renderToStaticMarkup(
      <ReviewReferenceSidebar
        upstream={[]}
        sharedSettings={[{ key: 'douyinAccount', value: longAccount }]}
      />,
    );
    // 完整值没有被 overflow-hidden 静默裁切：整串都出现在 HTML 中。
    expect(html).toContain(longAccount);
    // 长值折行而不溢出：min-w-0 + break-all 加在值容器上。
    expect(html).toContain('break-all');
    expect(html).toContain('min-w-0');
    // 一键复制按钮存在。
    expect(html).toContain('data-copy-shared-setting="true"');
  });
});
