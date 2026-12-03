import type {
  ArtifactEnvelope,
  ArtifactPreviewResponse,
  MediaKind,
} from '@secondloop/core';

/**
 * What an artifact card shows of its own content.
 *
 * The card is artifact-first: the preview *is* the card, and the badges are annotations on
 * it. Which body each media kind shows is decided here rather than in the component, so the
 * rule "binary media shows metadata, never bytes" is one testable statement instead of four
 * branches in JSX.
 */

export type PreviewKind = 'image' | 'text' | 'json' | 'meta';

export function previewKindFor(media: MediaKind): PreviewKind {
  switch (media) {
    case 'image':
      return 'image';
    case 'markdown':
    case 'text':
      return 'text';
    case 'json':
      return 'json';
    case 'bundle':
    case 'audio':
    case 'video':
      return 'meta';
  }
}

export interface JsonField {
  key: string;
  /** A short rendering of the value, already truncated. */
  display: string;
  /** The value's JSON type, so a nested object reads differently from a string. */
  type: string;
}

const MAX_JSON_FIELDS = 6;
const MAX_JSON_VALUE_CHARS = 60;

/** The top-level keys of a JSON artifact, truncated for the card. */
export function jsonFields(value: unknown, limit = MAX_JSON_FIELDS): JsonField[] {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return [];
  return Object.entries(value as Record<string, unknown>)
    .slice(0, limit)
    .map(([key, entry]) => ({
      key,
      display: describeJsonValue(entry),
      type: jsonTypeOf(entry),
    }));
}

function jsonTypeOf(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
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
export function textHead(text: string, lines: number): string {
  const all = text.split('\n');
  return all.slice(0, lines).join('\n');
}

export interface FileMeta {
  sizeBytes: number;
  /** Human-readable, because "184320" tells an operator nothing. */
  sizeLabel: string;
  media: MediaKind;
}

export function fileMetaOf(media: MediaKind, sizeBytes: number): FileMeta {
  return { sizeBytes, sizeLabel: formatBytes(sizeBytes), media };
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
  /** Image sources, in the order the card may try them. */
  imageUrl?: string;
  text?: string;
  json?: JsonField[];
  meta?: FileMeta;
  /** Set when the preview request itself failed, so the card can say so instead of lying. */
  error?: string;
  loading: boolean;
}

export function artifactPreviewView(params: {
  media: MediaKind;
  sizeBytes: number;
  /** `RunNodeView.artifactUrl`, already a browser-fetchable path. */
  artifactUrl?: string;
  preview?: ArtifactPreviewResponse | null;
  previewError?: string | null;
  loading?: boolean;
  textLines?: number;
}): ArtifactPreviewView {
  const { media, sizeBytes, artifactUrl, preview, previewError, loading = false } = params;
  const kind = previewKindFor(media);

  if (kind === 'image') {
    const url = artifactUrl ?? preview?.url;
    return {
      kind,
      ...(url === undefined || url === '' ? {} : { imageUrl: url }),
      loading,
      ...(previewError == null ? {} : { error: previewError }),
    };
  }

  if (kind === 'text') {
    return {
      kind,
      ...(preview?.text === undefined
        ? {}
        : { text: textHead(preview.text, params.textLines ?? 5) }),
      loading,
      ...(previewError == null ? {} : { error: previewError }),
    };
  }

  if (kind === 'json') {
    const fields = preview?.json === undefined ? [] : jsonFields(preview.json);
    return {
      kind,
      ...(fields.length === 0 ? {} : { json: fields }),
      // A json artifact whose body did not parse still has text worth showing.
      ...(fields.length === 0 && preview?.text !== undefined
        ? { text: textHead(preview.text, 3) }
        : {}),
      loading,
      ...(previewError == null ? {} : { error: previewError }),
    };
  }

  return { kind, meta: fileMetaOf(media, sizeBytes), loading, ...(previewError == null ? {} : { error: previewError }) };
}

/**
 * Whether a `fromCache` badge applies.
 *
 * The flag rides on the `artifact_ready` event payload, not on the envelope: the same
 * artifact row can be reused by one run and produced by the next, so a persisted column
 * would be wrong half the time.
 */
export function cameFromCache(payload: Record<string, unknown> | undefined): boolean {
  return payload?.['fromCache'] === true;
}

/** The media/cardinality/tag line the type badge shows. */
export function typeBadgeLabel(media: MediaKind, cardinality: 'single' | 'list', semanticTag?: string): string {
  const cardinalityLabel = cardinality === 'list' ? 'list' : 'one';
  return semanticTag === undefined ? `${media} · ${cardinalityLabel}` : `${media} · ${cardinalityLabel} · ${semanticTag}`;
}

/** A manual artifact is one a human edited or adopted rather than one a step wrote. */
export function isManualArtifact(artifact: ArtifactEnvelope | undefined): boolean {
  return artifact?.origin === 'manual';
}
