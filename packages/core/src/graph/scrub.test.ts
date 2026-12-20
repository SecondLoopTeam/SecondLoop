import { describe, expect, it } from 'vitest';
import { SCRUB_PLACEHOLDER, scrubKnownSecrets, scrubPatterns } from './scrub.js';

// Credential-shaped fixtures written as plain ASCII so the test source never stores anything
// that looks like a real secret.
const AKIA_KEY = 'AKIA' + '0123456789ABCDEF'; // AKIA + 16 uppercase/digits
const OPENAI_KEY = 'sk-' + 'abcdefghijklmnopqrstuvwx'; // sk- + 24 chars
const URL_WITH_PASSWORD = 'https://user:' + 'pw123' + '@example.com/path';

describe('scrubKnownSecrets', () => {
  it('replaces the raw secret value', () => {
    expect(scrubKnownSecrets('token is s3cr3t! ok', ['s3cr3t!'])).toBe('token is *** ok');
  });

  it('replaces the URL-encoded variant', () => {
    const value = 'a b/c';
    const encoded = encodeURIComponent(value); // a%20b%2Fc
    expect(scrubKnownSecrets(`q=${encoded}`, [value])).toBe('q=***');
  });

  it('replaces the Base64 variant', () => {
    const value = 'hello';
    const encoded = btoa(value);
    expect(scrubKnownSecrets(`payload: ${encoded} done`, [value])).toBe('payload: *** done');
  });

  it('replaces the JSON-string-escaped variant', () => {
    const value = 'a"b';
    const escaped = JSON.stringify(value).slice(1, -1); // a\"b
    expect(scrubKnownSecrets(`x ${escaped} y`, [value])).toBe('x *** y');
  });

  it('ignores empty values so it cannot blank out the text', () => {
    expect(scrubKnownSecrets('unchanged', ['', ''])).toBe('unchanged');
  });

  it('replaces the longest variant first (no partial leftovers)', () => {
    expect(scrubKnownSecrets('abcdef', ['abc', 'abcdef'])).toBe('***');
  });

  it('uses the standard placeholder', () => {
    expect(SCRUB_PLACEHOLDER).toBe('***');
  });
});

describe('scrubPatterns', () => {
  it('scrubs key = value credential assignments', () => {
    expect(scrubPatterns('api_key=abc123')).toBe('api_key=***');
    expect(scrubPatterns('secret: "hunter2"')).toBe('secret=***');
    expect(scrubPatterns('passwd: hunter2')).toBe('passwd=***');
  });

  it('scrubs bearer tokens, keeping the scheme word', () => {
    expect(scrubPatterns('Authorization: Bearer abc.def-ghi')).toBe('Authorization: Bearer ***');
  });

  it('scrubs well-known key prefixes', () => {
    expect(scrubPatterns(`key ${AKIA_KEY}`)).toBe('key ***');
    expect(scrubPatterns(`key ${OPENAI_KEY}`)).toBe('key ***');
  });

  it('scrubs userinfo credentials in URLs but keeps scheme and username', () => {
    expect(scrubPatterns(URL_WITH_PASSWORD)).toBe('https://user:***@example.com/path');
  });

  it('leaves harmless text untouched', () => {
    expect(scrubPatterns('the quick brown fox jumps')).toBe('the quick brown fox jumps');
  });
});
