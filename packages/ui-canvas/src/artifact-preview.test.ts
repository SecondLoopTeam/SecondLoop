import { describe, expect, it } from 'vitest';
import { artifactPreviewView, isPreviewLoading, withRetryParam } from './artifact-preview.js';

describe('preview loading state', () => {
  it('is loading while an artifact exists and its preview has not arrived', () => {
    expect(
      isPreviewLoading({
        wantsPreview: true,
        hasArtifact: true,
        preview: undefined,
        previewError: undefined,
      }),
    ).toBe(true);
    expect(
      isPreviewLoading({
        wantsPreview: true,
        hasArtifact: true,
        preview: null,
        previewError: undefined,
      }),
    ).toBe(true);
  });

  it('leaves the loading state as soon as the request fails', () => {
    expect(
      isPreviewLoading({
        wantsPreview: true,
        hasArtifact: true,
        preview: undefined,
        previewError: '产物预览读取失败（HTTP 500），请重试',
      }),
    ).toBe(false);
  });

  it('is not loading when the artifact, the request, or the preview is absent', () => {
    expect(
      isPreviewLoading({
        wantsPreview: false,
        hasArtifact: true,
        preview: undefined,
        previewError: undefined,
      }),
    ).toBe(false);
    expect(
      isPreviewLoading({
        wantsPreview: true,
        hasArtifact: false,
        preview: undefined,
        previewError: undefined,
      }),
    ).toBe(false);
    expect(
      isPreviewLoading({
        wantsPreview: true,
        hasArtifact: true,
        preview: { artifactId: 'a', media: 'json', url: '/a', sizeBytes: 1 },
        previewError: undefined,
      }),
    ).toBe(false);
  });
});

describe('failed preview view', () => {
  it('carries the failure instead of a loading body', () => {
    const view = artifactPreviewView({
      media: 'json',
      sizeBytes: 18,
      preview: null,
      previewError: '产物预览读取失败（HTTP 500），请重试',
      loading: true,
    });
    expect(view.error).toBe('产物预览读取失败（HTTP 500），请重试');
    expect(view.loading).toBe(false);
  });
});

describe('image retry URL', () => {
  it('adds a retry parameter without disturbing the signed query', () => {
    expect(withRetryParam('/objects?a=1', 1)).toBe('/objects?a=1&retry=1');
    expect(withRetryParam('/image', 2)).toBe('/image?retry=2');
    expect(withRetryParam(undefined, 3)).toBeUndefined();
  });

  it('keeps the original URL for the initial load', () => {
    expect(withRetryParam('/objects?a=1', 0)).toBe('/objects?a=1');
  });
});

