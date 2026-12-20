import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { SECRET_MASK_LABEL } from '@secondloop/core';
import { ReviewReferenceSidebar } from './ReviewReferenceSidebar.js';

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
