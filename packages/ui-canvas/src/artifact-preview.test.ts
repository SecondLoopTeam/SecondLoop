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

describe('malformed JSON preview view', () => {
  const preview = (over: { text?: string; json?: unknown }) => ({
    artifactId: 'a1',
    media: 'json' as const,
    url: '/storage/a.json',
    sizeBytes: 20,
    ...over,
  });

  it('keeps the complete raw text and flags the fallback when JSON did not parse', () => {
    const raw = '{\n  "broken": \n  "line 4"\n}';
    const view = artifactPreviewView({
      media: 'json',
      sizeBytes: 20,
      preview: preview({ text: raw }),
    });
    expect(view.jsonInvalid).toBe(true);
    expect(view.content).toBe(raw);
    expect(view.jsonValue).toBeUndefined();
    expect(view.jsonShape).toBeUndefined();
    expect(view.lines).toEqual(raw.split('\n').slice(0, 3));
  });

  it('does not flag valid JSON, and always fills content for a text body', () => {
    const valid = artifactPreviewView({
      media: 'json',
      sizeBytes: 10,
      preview: preview({ json: { ok: true }, text: '{"ok":true}' }),
    });
    expect(valid.jsonInvalid).toBeUndefined();
    expect(valid.jsonValue).toEqual({ ok: true });
    expect(valid.jsonShape).toEqual({ kind: 'object', fieldCount: 1, keys: ['ok'] });

    const text = artifactPreviewView({
      media: 'text',
      sizeBytes: 10,
      preview: { artifactId: 'a1', media: 'text', text: '一\n二\n三\n四', url: '/a.txt', sizeBytes: 10 },
    });
    expect(text.content).toBe('一\n二\n三\n四');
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

