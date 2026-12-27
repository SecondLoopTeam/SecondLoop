/**
 * Dedicated embedding safety for the artifact-review bodies (Issue #168, Standards P1).
 *
 * `safe-url.ts` is the shared "may I open this URL" gate; it is used by many call sites and
 * must not grow review-specific rules. But an *embedded* body is a stricter case than an
 * opened tab: an `<iframe>` runs in the SPA's own origin, so a same-origin upload of `text/html`
 * would be a storage-XSS hole. And a `<img src>`/`<video src>` must never accept a `data:` /
 * `javascript:` / `vbscript:` scheme. Those review-only decisions live here, applied by both
 * `ArtifactContentPanel` and the single-artifact file/media modals.
 */

/**
 * Whether a URL may be used as a passive media source (`<img>` / `<video>` / `<audio>`).
 *
 * Allowed: a same-origin root-relative path, a `blob:` object URL, or an absolute `http(s)` URL.
 * Rejected: everything else — `javascript:`, `vbscript:`, `data:`, `file:`, protocol-relative
 * `//host`, and empty/undefined. A rejected URL must render a download card / placeholder,
 * never reach a `src` attribute.
 */
export function isSafeMediaUrl(url: string | undefined): url is string {
  if (url === undefined || url === '') return false;
  // Reject ASCII control characters and backslashes outright: browsers normalise `\` to `/`
  // and can strip/straddle control chars, so `/<TAB>/evil.example` is not a trustworthy
  // same-origin relative path.
  if (/[\u0000-\u001f\u007f\\]/u.test(url)) return false;
  // A root-relative path, but not the protocol-relative `//host` form.
  if (/^\/(?![/\\])/u.test(url)) return true;
  if (/^blob:/iu.test(url)) return true;
  if (/^https?:\/\//iu.test(url)) return true;
  return false;
}

/** The origin every relative URL must resolve against. Fixed placeholder under SSR. */
function baseUrl(): URL {
  const href =
    typeof window !== 'undefined' &&
    typeof window.location !== 'undefined' &&
    window.location.origin !== '' &&
    window.location.origin !== 'null'
      ? window.location.origin
      : 'https://artifact-review.invalid';
  return new URL(href);
}

/**
 * Whether a URL points at the SPA's own origin. This is the bar an inline `<iframe>` must clear.
 *
 * The check is canonical, not textual: any ASCII control character or backslash is rejected,
 * then the URL is resolved with `new URL(url, base)` and its `.origin` must equal the base
 * origin (and use `http:`/`https:`). This defeats textual bypasses like `/\t/evil.example`
 * (which `new URL` resolves to an external host) and protocol-relative `//evil.example`.
 * In SSR an absolute URL resolves against a fixed placeholder origin, so only root-relative
 * paths pass — which is correct because there is one origin they can resolve to.
 */
export function isSameOriginUrl(url: string | undefined): url is string {
  if (url === undefined || url === '') return false;
  if (/[\u0000-\u001f\u007f\\]/u.test(url)) return false;
  const base = baseUrl();
  let parsed: URL;
  try {
    parsed = new URL(url.trim(), base.origin);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  return parsed.origin === base.origin;
}

/**
 * Whether a file may be rendered inline in a same-origin `<iframe>`.
 *
 * Two gates must both pass:
 * 1. The URL is same-origin (relative path or same origin), so framing it cannot cross origins.
 * 2. The MIME is *explicitly* `application/pdf`. Only when the MIME is missing/empty do we
 *    fall back to the `.pdf` file-name suffix — an explicit `text/html` upload named `a.pdf`
 *    is still HTML and must never be framed.
 */
export function isInlinePdf(input: {
  url?: string;
  mimeType?: string;
  fileName?: string;
}): boolean {
  if (!isSameOriginUrl(input.url)) return false;
  const bare = (input.mimeType ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
  if (bare !== '') return bare === 'application/pdf';
  // MIME missing/empty: only then trust the suffix.
  return (input.fileName ?? '').trim().toLowerCase().endsWith('.pdf');
}
