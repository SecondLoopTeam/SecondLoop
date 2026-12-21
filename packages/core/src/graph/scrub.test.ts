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
    const value = 'ab"cd';
    const escaped = JSON.stringify(value).slice(1, -1); // ab\"cd
    expect(scrubKnownSecrets(`x ${escaped} y`, [value])).toBe('x *** y');
  });

  it('ignores very short values so a single character cannot blank out the text', () => {
    // A value of "a" or "ok" used to replace every occurrence across the whole string.
    expect(scrubKnownSecrets('a cat ok here', ['a', 'ok'])).toBe('a cat ok here');
    expect(scrubKnownSecrets('ok', ['ok'])).toBe('ok');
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

  it('scrubs the JSON object form of a credential while keeping valid JSON', () => {
    const out = scrubPatterns('{"token":"supersecret","ok":1}');
    expect(JSON.parse(out)).toEqual({ token: '***', ok: 1 });
    expect(out).not.toContain('supersecret');
  });

  it('keeps nested JSON valid and preserves an empty credential string', () => {
    const nested = scrubPatterns('{"auth":{"apiKey":"s3cr3t"},"items":[1,2]}');
    expect(JSON.parse(nested)).toEqual({ auth: { apiKey: '***' }, items: [1, 2] });
    expect(scrubPatterns('{"token":""}')).toBe('{"token":""}');
  });

  it('still scrubs non-JSON credential assignments compactly', () => {
    expect(scrubPatterns('token: abc123')).toBe('token=***');
    expect(scrubPatterns('token=abc123')).toBe('token=***');
  });

  it('does not mistake booleans, nulls or max_token for credentials', () => {
    expect(scrubPatterns('secret: true')).toBe('secret: true');
    expect(scrubPatterns('token: false')).toBe('token: false');
    expect(scrubPatterns('secret: null')).toBe('secret: null');
    expect(scrubPatterns('max_token: 4096')).toBe('max_token: 4096');
  });

  it('scrubs bearer tokens, keeping the scheme word', () => {
    expect(scrubPatterns('Authorization: Bearer abc.def-ghi')).toBe('Authorization: Bearer ***');
  });

  it('scrubs well-known key prefixes', () => {
    expect(scrubPatterns(`key ${AKIA_KEY}`)).toBe('key ***');
    expect(scrubPatterns(`key ${OPENAI_KEY}`)).toBe('key ***');
  });

  it('scrubs Cookie and Set-Cookie header values', () => {
    // Built from ASCII pieces so the source never stores a credential-shaped literal.
    const session = 'session=' + 'a'.repeat(20);
    const csrf = 'csrf=' + 'b'.repeat(20);
    expect(scrubPatterns(`Cookie: ${session}; ${csrf}`)).toBe('Cookie=***');
    expect(scrubPatterns(`Set-Cookie: ${session} HttpOnly`)).toBe(
      'Set-Cookie=*** HttpOnly',
    );
  });

  it('scrubs HTTP Basic credentials, keeping the scheme', () => {
    const basic = 'Basic ' + btoa('user:pass');
    expect(scrubPatterns(`Authorization: ${basic}`)).toBe('Authorization: Basic ***');
  });

  it('scrubs JSON-serialized Cookie / Set-Cookie values while keeping JSON valid', () => {
    const session = 'session=' + 'c'.repeat(20);
    const jsonCookie = scrubPatterns(`{"cookie":"${session}"}`);
    expect(JSON.parse(jsonCookie)).toEqual({ cookie: '***' });
    expect(jsonCookie).not.toContain(session);

    const setCookie = scrubPatterns(`{"Set-Cookie":"${session} HttpOnly"}`);
    expect(JSON.parse(setCookie)).toEqual({ 'Set-Cookie': '***' });
    expect(setCookie).not.toContain(session);
  });

  it('scrubs the JSON Authorization: Basic form, keeping the scheme and JSON valid', () => {
    const token = btoa('user:pass');
    const out = scrubPatterns(`{"Authorization":"Basic ${token}"}`);
    expect(JSON.parse(out)).toEqual({ Authorization: 'Basic ***' });
    expect(out).not.toContain(token);
  });

  it('scrubs escaped (JSON-in-string) cookie and Basic headers', () => {
    const session = 'session=' + 'd'.repeat(20);
    // Represents a log that JSON-encoded an object, so its quotes are backslash-escaped.
    const escapedCookie = `{\\"cookie\\":\\"${session}\\"}`;
    const outCookie = scrubPatterns(escapedCookie);
    expect(outCookie).not.toContain(session);
    expect(outCookie).toContain('\\"cookie\\":\\"***\\"');

    const token = btoa('user:pass');
    const escapedBasic = `{\\"Authorization\\":\\"Basic ${token}\\"}`;
    const outBasic = scrubPatterns(escapedBasic);
    expect(outBasic).not.toContain(token);
    expect(outBasic).toContain('Basic ***');
  });

  it('scrubs GitHub and Slack token prefixes', () => {
    const ghp = 'ghp_' + 'a'.repeat(36);
    const pat = 'github_pat_' + 'b'.repeat(30);
    expect(scrubPatterns(`x ${ghp} y`)).toBe('x *** y');
    expect(scrubPatterns(`x ${pat} y`)).toBe('x *** y');
    for (const prefix of ['xoxb', 'xoxp', 'xoxa', 'xoxr', 'xoxs', 'xoxo']) {
      const token = `${prefix}-` + '1'.repeat(12);
      expect(scrubPatterns(`x ${token} y`)).toBe('x *** y');
    }
  });

  it('scrubs userinfo credentials in URLs but keeps scheme and username', () => {
    expect(scrubPatterns(URL_WITH_PASSWORD)).toBe('https://user:***@example.com/path');
  });

  it('leaves harmless text untouched', () => {
    expect(scrubPatterns('the quick brown fox jumps')).toBe('the quick brown fox jumps');
  });
});
