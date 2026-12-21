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
 * Shortest known value that is scrubbed verbatim.
 *
 * A one- or two-character "secret" replaced across a whole log destroys every occurrence of
 * that character in unrelated text (a value of `"a"` would turn the entire message into `***`).
 * Values below this length are left alone: the false-negative is the safer failure mode than
 * corrupting every log line, event and artifact that happens to contain the character.
 */
export const MIN_KNOWN_SECRET_LENGTH = 4;

/**
 * Replace every occurrence of each known secret — raw and encoded — with the placeholder.
 *
 * `values` may contain duplicates and empties; empties and very short values are ignored so an
 * unset or trivially short parameter cannot blank out the whole string.
 */
export function scrubKnownSecrets(text: string, values: readonly string[]): string {
  if (text === '') return text;
  const variants = new Set<string>();
  for (const value of values) {
    if (typeof value !== 'string' || value === '') continue;
    if (value.length < MIN_KNOWN_SECRET_LENGTH) continue;
    for (const variant of encodedVariants(value)) variants.add(variant);
  }
  let out = text;
  for (const variant of [...variants].sort((a, b) => b.length - a.length)) {
    if (variant === '') continue;
    if (out.includes(variant)) out = out.split(variant).join(SCRUB_PLACEHOLDER);
  }
  return out;
}

/**
 * `key = value` for anything that looks like a credential key, preserving the key name.
 *
 * The leading `\b` stops `max_token`, `access_token`-style compounds that are not in the list,
 * and identifier suffixes from being read as a bare `token`. The optional opening quote is
 * captured and required to close after the key so the JSON form `{"token":"xyz"}` matches
 * without swallowing the key's closing quote (which used to turn valid JSON into broken text).
 * `true`/`false`/`null` and empty values are left untouched by the replacer below.
 */
const CREDENTIAL_ASSIGNMENT =
  /("?)\b(passphrase|password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|access[_-]?token|client[_-]?secret|refresh[_-]?token|auth[_-]?token)\1(\s*[:=]\s*)("(?:[^"\\]|\\.)*"|'[^']*'|[^\s,;}]+)/gi;
const BEARER_TOKEN = /\bBearer\s+[A-Za-z0-9\-._~+/]+=*/g;
const BASIC_AUTH = /\b(Authorization\s*:\s*Basic)\s+[A-Za-z0-9+/=]+/gi;
const COOKIE_HEADER = /\b((?:set-)?cookie)\s*[:=]\s*[^\s;]+(?:\s*;\s*[^\s=;]+=[^\s;]+)*/gi;
// JSON serialized headers wrap key and value in quotes (`{"cookie":"..."}`), and a log that
// is itself JSON-encoded doubles the quotes (`\"cookie\":\"...\"`). The plaintext patterns
// above require the key to be followed directly by `:`, so a quoted key bypasses them. These
// variants match the JSON / JSON-in-string forms, masking the value while keeping the document
// parseable.
const JSON_COOKIE_HEADER =
  /(\\?")((?:set[-_]?)?cookie)(\\?")(\s*:\s*)(\\?")((?:[^"\\]|\\.)*)(\\?")/gi;
const JSON_BASIC_AUTH =
  /(\\?")(authorization)(\\?")(\s*:\s*)(\\?")(basic)\s+([A-Za-z0-9+/=]+)(\\?")/gi;
const AWS_ACCESS_KEY = /\bAKIA[0-9A-Z]{16}\b/g;
const OPENAI_KEY = /\bsk-[A-Za-z0-9_-]{20,}\b/g;
const GITHUB_TOKEN = /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g;
const SLACK_TOKEN = /\bxox[abposr]-[A-Za-z0-9-]{10,}\b/g;
const PRIVATE_KEY_BLOCK =
  /-----BEGIN[^-]*PRIVATE KEY-----[\s\S]*?-----END[^-]*PRIVATE KEY-----/g;
const URL_USERINFO = /\b([a-z][a-z0-9+.-]*:\/\/)([^/@\s:]+):([^/@\s]+)@/gi;

/** Scrub credential-shaped substrings the runtime was not explicitly told about. */
export function scrubPatterns(text: string): string {
  if (text === '') return text;
  let out = text;
  out = out.replace(
    CREDENTIAL_ASSIGNMENT,
    (match, quote: string, key: string, separator: string, rawValue: string) => {
      // A boolean/null marker or an empty value is configuration, not a credential.
      const bare = rawValue.replace(/^["']|["']$/g, '').trim();
      if (bare === '' || /^(true|false|null)$/iu.test(bare)) return match;
      // A quoted key followed by `:` is JSON: keep the quotes and separator so the scrubbed
      // document still parses. Non-JSON `key: value` / `key=value` keeps the compact form.
      if (quote === '"' && separator.trim() === ':') {
        return `"${key}": "${SCRUB_PLACEHOLDER}"`;
      }
      return `${key}=${SCRUB_PLACEHOLDER}`;
    },
  );
  out = out.replace(BEARER_TOKEN, `Bearer ${SCRUB_PLACEHOLDER}`);
  out = out.replace(
    JSON_BASIC_AUTH,
    (
      _match,
      keyOpen: string,
      name: string,
      keyClose: string,
      separator: string,
      valueOpen: string,
      scheme: string,
      _token: string,
      valueClose: string,
    ) =>
      `${keyOpen}${name}${keyClose}${separator}${valueOpen}${scheme} ${SCRUB_PLACEHOLDER}${valueClose}`,
  );
  out = out.replace(BASIC_AUTH, (_match, scheme: string) => `${scheme} ${SCRUB_PLACEHOLDER}`);
  out = out.replace(
    JSON_COOKIE_HEADER,
    (
      _match,
      keyOpen: string,
      name: string,
      keyClose: string,
      separator: string,
      valueOpen: string,
      _value: string,
      valueClose: string,
    ) =>
      `${keyOpen}${name}${keyClose}${separator}${valueOpen}${SCRUB_PLACEHOLDER}${valueClose}`,
  );
  out = out.replace(COOKIE_HEADER, (_match, name: string) => `${name}=${SCRUB_PLACEHOLDER}`);
  out = out.replace(AWS_ACCESS_KEY, SCRUB_PLACEHOLDER);
  out = out.replace(OPENAI_KEY, SCRUB_PLACEHOLDER);
  out = out.replace(GITHUB_TOKEN, SCRUB_PLACEHOLDER);
  out = out.replace(SLACK_TOKEN, SCRUB_PLACEHOLDER);
  out = out.replace(PRIVATE_KEY_BLOCK, SCRUB_PLACEHOLDER);
  // Keep the scheme and username, mask only the credential component.
  out = out.replace(URL_USERINFO, (_match, scheme: string, user: string) => {
    return `${scheme}${user}:${SCRUB_PLACEHOLDER}@`;
  });
  return out;
}
