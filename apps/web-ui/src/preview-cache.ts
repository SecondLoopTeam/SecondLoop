import type { ArtifactPreviewResponse } from '@secondloop/core';
import { ApiRequestError } from '@secondloop/ui-canvas';

/**
 * Preview bodies and their failures, kept together so one action can never clear half the
 * pair. A failure is keyed by artifact node id, which is also what the card renders.
 */
export interface PreviewCache {
  previews: Readonly<Record<string, ArtifactPreviewResponse>>;
  errors: Readonly<Record<string, string>>;
  /** The artifact each cached body or error belongs to. */
  artifactIds: Readonly<Record<string, string>>;
  /** The newest request generation per node; older responses are ignored. */
  seqs: Readonly<Record<string, number>>;
}

export const emptyPreviewCache: PreviewCache = {
  previews: {},
  errors: {},
  artifactIds: {},
  seqs: {},
};

export type PreviewCacheAction =
  | { type: 'runChanged' }
  | { type: 'loadStarted'; nodeId: string; artifactId: string; seq: number }
  | {
      type: 'loaded';
      nodeId: string;
      artifactId: string;
      seq: number;
      preview: ArtifactPreviewResponse;
    }
  | { type: 'failed'; nodeId: string; artifactId: string; seq: number; message: string }
  | { type: 'forget'; nodeId: string };

export function previewCacheReducer(
  state: PreviewCache,
  action: PreviewCacheAction,
): PreviewCache {
  switch (action.type) {
    case 'runChanged':
      return emptyPreviewCache;
    case 'loadStarted': {
      const previews = { ...state.previews };
      if (state.artifactIds[action.nodeId] !== action.artifactId) delete previews[action.nodeId];
      const errors = { ...state.errors };
      delete errors[action.nodeId];
      return {
        previews,
        errors,
        artifactIds: { ...state.artifactIds, [action.nodeId]: action.artifactId },
        seqs: { ...state.seqs, [action.nodeId]: action.seq },
      };
    }
    case 'loaded': {
      if (!isCurrent(state, action.nodeId, action.artifactId, action.seq)) return state;
      const errors = { ...state.errors };
      delete errors[action.nodeId];
      return {
        ...state,
        previews: { ...state.previews, [action.nodeId]: action.preview },
        errors,
      };
    }
    case 'failed': {
      if (!isCurrent(state, action.nodeId, action.artifactId, action.seq)) return state;
      return {
        ...state,
        errors: { ...state.errors, [action.nodeId]: action.message },
      };
    }
    case 'forget': {
      const previews = { ...state.previews };
      const errors = { ...state.errors };
      const artifactIds = { ...state.artifactIds };
      const seqs = { ...state.seqs };
      delete previews[action.nodeId];
      delete errors[action.nodeId];
      delete artifactIds[action.nodeId];
      delete seqs[action.nodeId];
      return { previews, errors, artifactIds, seqs };
    }
  }
}

function isCurrent(
  state: PreviewCache,
  nodeId: string,
  artifactId: string,
  seq: number,
): boolean {
  return state.artifactIds[nodeId] === artifactId && state.seqs[nodeId] === seq;
}

/** A preview failure is about the artifact request, not the model that produced it. */
export function previewFailureMessage(cause: unknown): string {
  const status = cause instanceof ApiRequestError ? `（HTTP ${cause.status}）` : '';
  return `产物预览读取失败${status}，请重试`;
}
