import type { MediaKind } from '@secondloop/core';

/**
 * The one content model every artifact review surface draws from.
 *
 * The six review modals each used to carry their own prop bundle for the *same* facts: a
 * body text, a parsed JSON, a signed URL, an album of URLs, the file name / mime / size and
 * a loading / error pair. Because each modal named them slightly differently, moving a body
 * from one surface to another meant re-mapping six fields by hand. This model is that bundle,
 * named once, so `ArtifactContentPanel` can dispatch on `media` alone and the Wave 2 modal
 * work (T1c) only has to fill it in.
 *
 * It stays a *view* model: it re-uses the core `MediaKind` (no new enum) and adds only the
 * optional fields a review needs. Nothing here fetches — bytes are always the browser's job.
 */
export interface ArtifactContentItem {
  url: string;
  name?: string;
  mimeType?: string;
  sizeBytes?: number;
}

/** A parsed AI original used as the compare baseline; `json` wins over a parseable `text`. */
export interface ArtifactAiOriginal {
  text?: string;
  json?: unknown;
}

export interface ArtifactContentModel {
  /** The artifact's media, the same value core uses for `ArtifactPreviewResponse.media`. */
  media: MediaKind;
  /** Markdown / plain-text / raw JSON body, already decoded. */
  text?: string;
  /** The parsed JSON, when the body is JSON and valid. */
  json?: unknown;
  /** The signed primary URL (image / video / audio / file body). */
  url?: string;
  /** Every media URL for a list / album product. */
  mediaUrls?: string[];
  /** Named media items for a multi-file / list product. */
  items?: ArtifactContentItem[];
  /** The downloadable file name a bundle / file card prints. */
  fileName?: string;
  /** The document MIME type; drives the inline-PDF decision for a `bundle`. */
  mimeType?: string;
  /** Body size in bytes, for the file download card. */
  sizeBytes?: number;
  /** The body is still being fetched. */
  loading?: boolean;
  /** The preview request failed; `text` / `json` carry no body. */
  error?: string;
  /** The parsed AI original used as the compare baseline. */
  aiOriginal?: ArtifactAiOriginal | null;
  /** The AI original is still loading. */
  aiOriginalLoading?: boolean;
  /**
   * Whether the node has an immutable AI original (`aiOriginalArtifactId !== undefined`).
   * A relay artifact edited by hand is manual but has no original, so compare/restore must
   * not appear for it.
   */
  hasAiOriginal?: boolean;
}
