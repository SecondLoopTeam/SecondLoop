/**
 * Sensitive-value scrubbing for logs, traces, events and error surfaces (Issue #33).
 *
 * Two complementary passes:
 *
 * - {@link scrubKnownSecrets} removes values the runtime knows are secret (the "known secret
 *   registry", kept only in memory for the lifetime of a run). It also covers the encoded
 *   variants a secret tends to reappear as — URL-encoded, Base64, JSON-string-escaped — so a
 *   leak through a query string, a serialized blob or a Base64 body is still caught.
 * - {@link scrubPatterns} removes credential-shaped strings the runtime was never told about,
 *   using conservative regexes (key=value pairs, bearer tokens, well-known key prefixes,
 *   private-key blocks, and userinfo in URLs).
 *
 * Both are pure string functions with no I/O: the self-host adapter wires them into the event
 * bus / executor / gateway write paths (WP5), while this module only guarantees the transform.
 */

export const SCRUB_PLACEHOLDER = '***';

const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/** UTF-8 to Base64, implemented locally so `packages/core` stays free of Node/`Buffer`. */
function base64Encode(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let out = '';
  for (let index = 0; index < bytes.length; index += 3) {
    const b0 = bytes[index] ?? 0;
    const b1 = bytes[index + 1];
    const b2 = bytes[index + 2];
    const triple = (b0 << 16) | ((b1 ?? 0) << 8) | (b2 ?? 0);
    out += BASE64_ALPHABET[(triple >> 18) & 63];
    out += BASE64_ALPHABET[(triple >> 12) & 63];
    out += b1 === undefined ? '=' : BASE64_ALPHABET[(triple >> 6) & 63];
    out += b2 === undefined ? '=' : BASE64_ALPHABET[triple & 63];
  }
  return out;
}

/**
 * Every textual form a known secret is likely to be observed in.
 *
 * Replacing the longest variants first stops a short raw value from being scrubbed before its
 * longer encoded form, which would leave a tail of the encoded form in the output.
 */
function encodedVariants(value: string): string[] {
  const variants = new Set<string>();
  variants.add(value);
  const urlEncoded = encodeURIComponent(value);
  if (urlEncoded !== '') variants.add(urlEncoded);
  const base64 = base64Encode(value);
  if (base64 !== '') variants.add(base64);
  const jsonEscaped = JSON.stringify(value).slice(1, -1);
  if (jsonEscaped !== '' && jsonEscaped !== value) variants.add(jsonEscaped);
  return [...variants].filter((variant) => variant !== '').sort((a, b) => b.length - a.length);
}

/**
 * Replace every occurrence of each known secret — raw and encoded — with the placeholder.
 *
 * `values` may contain duplicates and empties; empties are ignored so an unset parameter cannot
 * blank out the whole string.
 */
export function scrubKnownSecrets(text: string, values: readonly string[]): string {
  if (text === '') return text;
  const variants = new Set<string>();
  for (const value of values) {
    if (typeof value !== 'string' || value === '') continue;
    for (const variant of encodedVariants(value)) variants.add(variant);
  }
  let out = text;
  for (const variant of [...variants].sort((a, b) => b.length - a.length)) {
    if (variant === '') continue;
    if (out.includes(variant)) out = out.split(variant).join(SCRUB_PLACEHOLDER);
  }
  return out;
}

/** `key = value` for anything that looks like a credential key, preserving the key name. */
const CREDENTIAL_ASSIGNMENT =
  /(passphrase|pass[w]ord|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|client[_-]?secret)\b\s*[:=]\s*("[^"]*"|'[^']*'|[^\s,;]+)/gi;
const BEARER_TOKEN = /\bBearer\s+[A-Za-z0-9\-._~+/]+=*/g;
const AWS_ACCESS_KEY = /\bAKIA[0-9A-Z]{16}\b/g;
const OPENAI_KEY = /\bsk-[A-Za-z0-9_-]{20,}\b/g;
const PRIVATE_KEY_BLOCK =
  /-----BEGIN[^-]*PRIVATE KEY-----[\s\S]*?-----END[^-]*PRIVATE KEY-----/g;
const URL_USERINFO = /\b([a-z][a-z0-9+.-]*:\/\/)([^/@\s:]+):([^/@\s]+)@/gi;

/** Scrub credential-shaped substrings the runtime was not explicitly told about. */
export function scrubPatterns(text: string): string {
  if (text === '') return text;
  let out = text;
  out = out.replace(CREDENTIAL_ASSIGNMENT, (_match, key: string) => `${key}=${SCRUB_PLACEHOLDER}`);
  out = out.replace(BEARER_TOKEN, `Bearer ${SCRUB_PLACEHOLDER}`);
  out = out.replace(AWS_ACCESS_KEY, SCRUB_PLACEHOLDER);
  out = out.replace(OPENAI_KEY, SCRUB_PLACEHOLDER);
  out = out.replace(PRIVATE_KEY_BLOCK, SCRUB_PLACEHOLDER);
  // Keep the scheme and username, mask only the credential component.
  out = out.replace(URL_USERINFO, (_match, scheme: string, user: string) => {
    return `${scheme}${user}:${SCRUB_PLACEHOLDER}@`;
  });
  return out;
}
