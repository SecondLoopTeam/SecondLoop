import { describe, expect, it } from 'vitest';
import type { ArtifactPreviewResponse } from '@secondloop/core';
import { ApiRequestError } from '@secondloop/ui-canvas';
import {
  emptyPreviewCache,
  previewCacheReducer,
  previewFailureMessage,
} from './preview-cache.js';

function previewFor(artifactId: string): ArtifactPreviewResponse {
  return {
    artifactId,
    media: 'json',
    json: { title: 'A note' },
    url: `/api/artifacts/${artifactId}`,
    sizeBytes: 18,
  };
}

const oldArtifact = 'artifact-note-old';
const newArtifact = 'artifact-note-new';

describe('preview cache', () => {
  it('records a failed preview', () => {
    const started = previewCacheReducer(emptyPreviewCache, {
      type: 'loadStarted',
      nodeId: 'note',
      artifactId: oldArtifact,
      seq: 1,
    });
    const state = previewCacheReducer(started, {
      type: 'failed',
      nodeId: 'note',
      artifactId: oldArtifact,
      seq: 1,
      message: '产物预览读取失败（HTTP 500），请重试',
    });
    expect(state.errors.note).toBe('产物预览读取失败（HTTP 500），请重试');
    expect(state.previews.note).toBeUndefined();
  });

  it('clears the error when a retry starts', () => {
    const failed = previewCacheReducer(
      previewCacheReducer(emptyPreviewCache, {
        type: 'loadStarted',
        nodeId: 'note',
        artifactId: oldArtifact,
        seq: 1,
      }),
      {
        type: 'failed',
        nodeId: 'note',
        artifactId: oldArtifact,
        seq: 1,
        message: '产物预览读取失败（HTTP 500），请重试',
      },
    );
    const retrying = previewCacheReducer(failed, {
      type: 'loadStarted',
      nodeId: 'note',
      artifactId: oldArtifact,
      seq: 2,
    });
    expect(retrying.errors.note).toBeUndefined();
  });

  it('stores the preview and clears the error when loading succeeds', () => {
    const failed = previewCacheReducer(
      previewCacheReducer(emptyPreviewCache, {
        type: 'loadStarted',
        nodeId: 'note',
        artifactId: oldArtifact,
        seq: 1,
      }),
      {
        type: 'failed',
        nodeId: 'note',
        artifactId: oldArtifact,
        seq: 1,
        message: '产物预览读取失败（HTTP 500），请重试',
      },
    );
    const loaded = previewCacheReducer(failed, {
      type: 'loaded',
      nodeId: 'note',
      artifactId: oldArtifact,
      seq: 1,
      preview: previewFor(oldArtifact),
    });
    expect(loaded.previews.note?.artifactId).toBe(oldArtifact);
    expect(loaded.errors.note).toBeUndefined();
  });

  it('drops every preview and error when the run changes', () => {
    const loaded = previewCacheReducer(
      previewCacheReducer(emptyPreviewCache, {
        type: 'loadStarted',
        nodeId: 'note',
        artifactId: oldArtifact,
        seq: 1,
      }),
      {
        type: 'loaded',
        nodeId: 'note',
        artifactId: oldArtifact,
        seq: 1,
        preview: previewFor(oldArtifact),
      },
    );
    const coverStarted = previewCacheReducer(loaded, {
      type: 'loadStarted',
      nodeId: 'cover',
      artifactId: 'artifact-cover',
      seq: 1,
    });
    const failed = previewCacheReducer(coverStarted, {
      type: 'failed',
      nodeId: 'cover',
      artifactId: 'artifact-cover',
      seq: 1,
      message: '产物预览读取失败（HTTP 500），请重试',
    });
    const switched = previewCacheReducer(failed, { type: 'runChanged' });
    expect(switched.previews).toEqual({});
    expect(switched.errors).toEqual({});
    expect(switched.artifactIds).toEqual({});
  });

  it('forgets only the node whose artifact was rewritten', () => {
    const loaded = previewCacheReducer(
      previewCacheReducer(emptyPreviewCache, {
        type: 'loadStarted',
        nodeId: 'note',
        artifactId: oldArtifact,
        seq: 1,
      }),
      {
        type: 'loaded',
        nodeId: 'note',
        artifactId: oldArtifact,
        seq: 1,
        preview: previewFor(oldArtifact),
      },
    );
    const coverStarted = previewCacheReducer(loaded, {
      type: 'loadStarted',
      nodeId: 'cover',
      artifactId: 'artifact-cover',
      seq: 1,
    });
    const failed = previewCacheReducer(coverStarted, {
      type: 'failed',
      nodeId: 'cover',
      artifactId: 'artifact-cover',
      seq: 1,
      message: '产物预览读取失败（HTTP 500），请重试',
    });
    const forgotten = previewCacheReducer(failed, { type: 'forget', nodeId: 'note' });
    expect(forgotten.previews.note).toBeUndefined();
    expect(forgotten.artifactIds.note).toBeUndefined();
    expect(forgotten.errors.cover).toBe('产物预览读取失败（HTTP 500），请重试');
  });

  it('ignores an older request generation that resolves after a newer one started', () => {
    const first = previewCacheReducer(emptyPreviewCache, {
      type: 'loadStarted',
      nodeId: 'note',
      artifactId: oldArtifact,
      seq: 1,
    });
    const second = previewCacheReducer(first, {
      type: 'loadStarted',
      nodeId: 'note',
      artifactId: oldArtifact,
      seq: 2,
    });
    const stale = previewCacheReducer(second, {
      type: 'loaded',
      nodeId: 'note',
      artifactId: oldArtifact,
      seq: 1,
      preview: previewFor(oldArtifact),
    });
    expect(stale.previews.note).toBeUndefined();

    const current = previewCacheReducer(stale, {
      type: 'loaded',
      nodeId: 'note',
      artifactId: oldArtifact,
      seq: 2,
      preview: previewFor(oldArtifact),
    });
    expect(current.previews.note?.artifactId).toBe(oldArtifact);
  });

  it('ignores a response that lands after the run was replaced', () => {
    const started = previewCacheReducer(emptyPreviewCache, {
      type: 'loadStarted',
      nodeId: 'note',
      artifactId: oldArtifact,
      seq: 1,
    });
    const switched = previewCacheReducer(started, { type: 'runChanged' });
    const late = previewCacheReducer(switched, {
      type: 'loaded',
      nodeId: 'note',
      artifactId: oldArtifact,
      seq: 1,
      preview: previewFor(oldArtifact),
    });
    expect(late.previews.note).toBeUndefined();
    expect(late.errors.note).toBeUndefined();
  });

  it('clears the old artifact and ignores its late failure when a new artifact loads', () => {
    const oldStarted = previewCacheReducer(emptyPreviewCache, {
      type: 'loadStarted',
      nodeId: 'note',
      artifactId: oldArtifact,
      seq: 1,
    });
    const oldFailed = previewCacheReducer(oldStarted, {
      type: 'failed',
      nodeId: 'note',
      artifactId: oldArtifact,
      seq: 1,
      message: '产物预览读取失败（HTTP 500），请重试',
    });
    const newStarted = previewCacheReducer(oldFailed, {
      type: 'loadStarted',
      nodeId: 'note',
      artifactId: newArtifact,
      seq: 2,
    });
    expect(newStarted.errors.note).toBeUndefined();
    expect(newStarted.previews.note).toBeUndefined();
    expect(newStarted.artifactIds.note).toBe(newArtifact);

    const newLoaded = previewCacheReducer(newStarted, {
      type: 'loaded',
      nodeId: 'note',
      artifactId: newArtifact,
      seq: 2,
      preview: previewFor(newArtifact),
    });
    expect(newLoaded.previews.note?.artifactId).toBe(newArtifact);

    const lateOldFailure = previewCacheReducer(newLoaded, {
      type: 'failed',
      nodeId: 'note',
      artifactId: oldArtifact,
      seq: 1,
      message: '产物预览读取失败（HTTP 500），请重试',
    });
    expect(lateOldFailure.errors.note).toBeUndefined();
    expect(lateOldFailure.previews.note?.artifactId).toBe(newArtifact);
  });
});

describe('preview failure message', () => {
  it('names the HTTP status and offers a retry', () => {
    const message = previewFailureMessage(new ApiRequestError(500, { error: 'internal server error' }));
    expect(message).toContain('HTTP 500');
    expect(message).toContain('重试');
  });

  it('covers 404 and network failures with the same actionable wording', () => {
    expect(previewFailureMessage(new ApiRequestError(404, { error: 'not found' }))).toContain(
      'HTTP 404',
    );
    expect(previewFailureMessage(new Error('fetch failed'))).toContain('重试');
  });
});
