/**
 * The one place that decides whether a signed artifact URL may be opened or framed.
 *
 * Storage URLs are relative to the control plane (same origin as the SPA), and a preview may
 * hand back an absolute http(s) URL. Anything else — `javascript:`, `data:`, a protocol-relative
 * `//evil` — must never reach `globalThis.open` or an `<iframe src>`, because a stored-object
 * URL is attacker-influenced (any uploaded file) and same-origin.
 */
export function isSafeArtifactUrl(url: string | undefined): url is string {
  if (url === undefined || url === '') return false;
  // A root-relative path, but not the protocol-relative `//host` form.
  if (/^\/(?![/\\])/u.test(url)) return true;
  if (/^https?:\/\//iu.test(url)) return true;
  return false;
}

/** Open a vetted artifact URL in a new tab; a rejected URL is a silent no-op. */
export function openSafeUrl(url: string | undefined): void {
  if (!isSafeArtifactUrl(url)) return;
  globalThis.open(url, '_blank', 'noopener,noreferrer');
}

/**
 * True when a file may be rendered inline in a same-origin `<iframe>`.
 *
 * Only PDFs qualify: the browser's PDF viewer does not execute script, so a PDF is safe to
 * frame. Every other type — an HTML page, an SVG, an unknown upload — is shown as a file card
 * with an explicit download instead.
 */
export function isInlineRenderableFile(mimeType: string | undefined, fileName: string | undefined): boolean {
  const bare = (mimeType ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
  if (bare === 'application/pdf') return true;
  return (fileName ?? '').trim().toLowerCase().endsWith('.pdf');
}
