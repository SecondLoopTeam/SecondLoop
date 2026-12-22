import type {
  ArtifactEnvelope,
  ArtifactPreviewResponse,
  MediaKind,
} from '@secondloop/core';
import { describeNode } from './json-shape.js';
import type { JsonShape } from './json-shape.js';

/**
 * What an artifact card shows of its own content.
 *
 * The card is artifact-first: the preview *is* the card, and the role label is an annotation
 * on it. Which body each media kind shows is decided here rather than in the component, so
 * the rule "binary media shows metadata, never bytes" is one testable statement instead of
 * four branches in JSX.
 *
 * The kinds are the seven the design draws, one per card body shape: an image, a video's
 * first frame, an audio bar, a PDF attachment row, readable JSON fields, and markdown text.
 */

export type PreviewKind = 'image' | 'video' | 'audio' | 'file' | 'json' | 'text';

/**
 * How much room a shared preview component has to draw in.
 *
 * The card, the inspector drawer and the upstream reference card all show the same artifact
 * at different sizes. The size is the only thing that differs, so it is one prop rather than
 * three components; `reference` is the compact upstream card, which is even tighter than the
 * canvas card.
 */
export type PreviewDensity = 'card' | 'drawer' | 'reference';

export function previewKindFor(media: MediaKind): PreviewKind {
  switch (media) {
    case 'image':
      return 'image';
    case 'video':
      return 'video';
    case 'audio':
      return 'audio';
    case 'bundle':
      return 'file';
    case 'json':
      return 'json';
    case 'markdown':
    case 'text':
      return 'text';
  }
}

export interface JsonField {
  key: string;
  /** A short rendering of the value, already truncated. */
  value: string;
}

const MAX_JSON_FIELDS = 6;
const MAX_JSON_VALUE_CHARS = 60;

/**
 * The top-level keys of a JSON artifact, truncated for legacy callers.
 *
 * Kept exported for backwards compatibility (`index.ts` re-exports it); the card's JSON
 * body now reads the complete value through `JsonSummary` instead of this pre-flattened
 * field list.
 */
export function jsonFields(value: unknown, limit = MAX_JSON_FIELDS): JsonField[] {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return [];
  return Object.entries(value as Record<string, unknown>)
    .slice(0, limit)
    .map(([key, entry]) => ({ key, value: describeJsonValue(entry) }));
}

function describeJsonValue(value: unknown): string {
  if (typeof value === 'string') {
    const flat = value.replace(/\s+/g, ' ').trim();
    return flat.length > MAX_JSON_VALUE_CHARS ? `${flat.slice(0, MAX_JSON_VALUE_CHARS)}…` : flat;
  }
  if (value === null || value === undefined) return '—';
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  const encoded: string | undefined = JSON.stringify(value);
  if (encoded === undefined) return String(value);
  return encoded.length > MAX_JSON_VALUE_CHARS ? `${encoded.slice(0, MAX_JSON_VALUE_CHARS)}…` : encoded;
}

/** The first few lines of a text body, collapsed so a card stays one card tall. */
export function textHead(text: string, lines: number): string[] {
  return text.split('\n').slice(0, lines);
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '—';
  if (bytes < 1024) return `${String(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} kB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** What the card body should be, given the envelope and whatever preview has arrived. */
export interface ArtifactPreviewView {
  kind: PreviewKind;
  /**
   * The source media kind. `kind` collapses markdown and text into one body; the four views
   * need the distinction back so a markdown artifact is typeset and a plain-text one is not,
   * and so the footer badge can say `Markdown` rather than `文本`.
   */
  media?: MediaKind;
  /** Structure and counts of the previewed JSON, for the card, tree and review views. */
  jsonShape?: JsonShape;
  imageUrl?: string;
  /** Video and audio sources. */
  mediaUrl?: string;
  /** The signed URL with an attachment disposition, for the card's download button. */
  downloadUrl?: string;
  /** The readable file name a `bundle` card prints, from the envelope's summary. */
  fileName?: string;
  sizeLabel: string;
  jsonFields?: JsonField[];
  /**
   * The complete parsed JSON, so the drawer's tree can walk all of it. `jsonShape` alone is
   * structure without values, which is enough for a card's counts but not for a tree.
   */
  jsonValue?: unknown;
  /**
   * The full body text, so a markdown artifact can be typeset rather than shown as a head of
   * lines. `lines` stays as the truncated compatibility form for existing callers.
   */
  content?: string;
  lines?: string[];
  /**
   * The preview carried raw JSON text but no parsed value (malformed JSON), so the body must
   * degrade to the raw text with a warning instead of an empty JSON summary.
   */
  jsonInvalid?: boolean;
  /** Set when the preview request itself failed, so the card can say so instead of lying. */
  error?: string;
  loading: boolean;
  /** Whether this artifact was reused from a previous run's cache. */
  fromCache: boolean;
}

export function artifactPreviewView(params: {
  media: MediaKind;
  sizeBytes: number;
  /** `RunNodeView.artifactUrl`, already a browser-fetchable path. */
  artifactUrl?: string;
  /** A signed URL with an attachment disposition; wins over `artifactUrl` when present. */
  downloadUrl?: string;
  summary?: string;
  preview?: ArtifactPreviewResponse | null;
  previewError?: string | null;
  loading?: boolean;
  textLines?: number;
  fromCache?: boolean;
}): ArtifactPreviewView {
  const {
    media,
    sizeBytes,
    artifactUrl,
    summary,
    preview,
    previewError,
    loading = false,
    fromCache = false,
  } = params;
  const kind = previewKindFor(media);
  const downloadUrl = params.downloadUrl ?? artifactUrl;
  const base: ArtifactPreviewView = {
    kind,
    media,
    sizeLabel: formatBytes(sizeBytes),
    loading: previewError == null && loading,
    fromCache,
    ...(downloadUrl === undefined || downloadUrl === '' ? {} : { downloadUrl }),
    ...(previewError == null ? {} : { error: previewError }),
  };

  switch (kind) {
    case 'image': {
      const url = artifactUrl ?? preview?.url;
      return { ...base, ...(url === undefined || url === '' ? {} : { imageUrl: url }) };
    }
    case 'video':
    case 'audio': {
      const url = artifactUrl ?? preview?.url;
      return { ...base, ...(url === undefined || url === '' ? {} : { mediaUrl: url }) };
    }
    case 'file':
      return { ...base, ...(summary === undefined ? {} : { fileName: summary }) };
    case 'json': {
      const shape = preview?.json === undefined ? undefined : describeNode(preview.json);
      const valuePart = preview?.json === undefined ? {} : { jsonValue: preview.json };
      const fields = preview?.json === undefined ? [] : jsonFields(preview.json);
      const shapePart = shape === undefined ? {} : { jsonShape: shape };
      if (fields.length > 0) return { ...base, ...shapePart, ...valuePart, jsonFields: fields };
      if (preview?.json === undefined) {
        if (preview?.text === undefined) return { ...base, ...shapePart, ...valuePart };
        // A json artifact whose body did not parse still has its raw text worth showing in
        // full. Flag it so the renderer degrades to monospace prose with a notice instead of
        // silently drawing an empty summary from the three-line compatibility head.
        return {
          ...base,
          jsonInvalid: true,
          content: preview.text,
          lines: textHead(preview.text, 3),
        };
      }
      // Valid JSON with no top-level object fields (e.g. an empty object/array) still keeps
      // the complete body text when the preview carries it, never only a 3-line head.
      return {
        ...base,
        ...shapePart,
        ...valuePart,
        ...(preview.text === undefined
          ? {}
          : { content: preview.text, lines: textHead(preview.text, 3) }),
      };
    }
    case 'text':
      return {
        ...base,
        ...(preview?.text === undefined
          ? {}
          : /*
             * `content` is the full body and `lines` the compatibility head: a card clamps
             * its own height, so it needs the whole text to decide whether it overflows.
             */
            { content: preview.text, lines: textHead(preview.text, params.textLines ?? 5) }),
      };
  }
}

/**
 * Whether a card is still waiting for a preview that may arrive.
 *
 * A recorded failure is terminal for that request: the card must show the error and its
 * retry action, not keep the "读取中…" body forever.
 */
export function isPreviewLoading(params: {
  wantsPreview: boolean;
  hasArtifact: boolean;
  preview: ArtifactPreviewResponse | null | undefined;
  previewError: string | null | undefined;
}): boolean {
  return (
    params.wantsPreview &&
    params.hasArtifact &&
    params.preview == null &&
    params.previewError == null
  );
}

/**
 * Bypass the browser's image cache on a retry.
 *
 * The signed URL only signs `key` and `expires`, so an extra query parameter keeps the HMAC
 * valid while giving `<img>` a source it has not already failed to decode.
 */
export function withRetryParam(
  url: string | undefined,
  retryNonce: number,
): string | undefined {
  if (url === undefined || retryNonce === 0) return url;
  return `${url}${url.includes('?') ? '&' : '?'}retry=${String(retryNonce)}`;
}

/** A manual artifact is one a human edited or adopted rather than one a step wrote. */
export function isManualArtifact(artifact: ArtifactEnvelope | null | undefined): boolean {
  return artifact?.origin === 'manual';
}
