import { describe, expect, it } from 'vitest';
import {
  BROWSER_TOOL_NAMES,
  evaluateBrowserNavigation,
  isBlockedHostLikelyInternal,
  isBlockedIpv4Literal,
  matchesAllowedDomain,
  normalizeHostname,
  skillDeclaresBrowserTools,
} from './browser.js';

/**
 * The lexical half of the SSRF defence.
 *
 * These checks run before any socket exists, so a hole here is a hole the DNS check cannot
 * repair (an IPv4-mapped literal never resolves). The cases below are the ones that were
 * actually open: `[::ffff:169.254.169.254]` was reported as public, and a bare container name
 * such as `redis` was not in the six-entry deny list.
 */
describe('internal host detection', () => {
  it('blocks IPv4 loopback, private, link-local and metadata ranges', () => {
    for (const host of [
      '127.0.0.1',
      '0.0.0.0',
      '10.1.2.3',
      '172.16.0.1',
      '172.31.255.255',
      '192.168.1.1',
      '169.254.169.254',
      '100.64.0.1',
    ]) {
      expect(isBlockedIpv4Literal(host), host).toBe(true);
    }
    expect(isBlockedIpv4Literal('8.8.8.8')).toBe(false);
    expect(isBlockedIpv4Literal('172.32.0.1')).toBe(false);
  });

  it('blocks IPv4-mapped and IPv4-compatible IPv6 literals', () => {
    // `new URL('http://[::ffff:169.254.169.254]/').hostname` is `[::ffff:a9fe:a9fe]`, so the
    // check has to understand the mapped form rather than compare prefixes.
    for (const host of [
      '::ffff:169.254.169.254',
      '::ffff:a9fe:a9fe',
      '::ffff:127.0.0.1',
      '::ffff:7f00:1',
      '::ffff:10.0.0.1',
      '::127.0.0.1',
      '::7f00:1',
      '[::ffff:169.254.169.254]',
    ]) {
      expect(isBlockedHostLikelyInternal(host), host).toBe(true);
    }
    // A mapped *public* address stays reachable.
    expect(isBlockedHostLikelyInternal('::ffff:8.8.8.8')).toBe(false);
  });

  it('blocks zero-expanded and compressed loopback forms', () => {
    for (const host of ['::1', '0:0:0:0:0:0:0:1', '[::1]', '::', '0:0:0:0:0:0:0:0']) {
      expect(isBlockedHostLikelyInternal(host), host).toBe(true);
    }
  });

  it('blocks unique-local and link-local IPv6', () => {
    for (const host of ['fc00::1', 'fd12:3456::1', 'fe80::1', 'febf::1']) {
      expect(isBlockedHostLikelyInternal(host), host).toBe(true);
    }
    expect(isBlockedHostLikelyInternal('2001:4860:4860::8888')).toBe(false);
  });

  it('blocks every single-label hostname, not just a hard-coded list', () => {
    for (const host of ['localhost', 'redis', 'secondloop-postgres-1', 'app', 'inngest', 'chrome']) {
      expect(isBlockedHostLikelyInternal(host), host).toBe(true);
    }
    expect(isBlockedHostLikelyInternal('example.com')).toBe(false);
    expect(isBlockedHostLikelyInternal('app.example.com')).toBe(false);
  });

  it('blocks .internal, .local, .localhost and .home.arpa suffixes', () => {
    for (const host of [
      'metadata.google.internal',
      'printer.local',
      'host.docker.internal',
      'gateway.docker.internal',
      'anything.localhost',
      'nas.home.arpa',
    ]) {
      expect(isBlockedHostLikelyInternal(host), host).toBe(true);
    }
  });
});

describe('evaluateBrowserNavigation', () => {
  const allowed = ['example.com', '*.example.com'];

  it('refuses non-http protocols before any host logic', () => {
    for (const url of [
      'data:text/html,<h1>hi</h1>',
      'file:///etc/passwd',
      'javascript:alert(1)',
      'blob:https://example.com/x',
      'about:blank',
    ]) {
      const decision = evaluateBrowserNavigation(url, allowed);
      expect(decision.allowed, url).toBe(false);
      if (!decision.allowed) expect(decision.reason).toBe('forbidden_protocol');
    }
  });

  it('refuses internal hosts and off-allowlist hosts', () => {
    expect(evaluateBrowserNavigation('http://169.254.169.254/latest', allowed)).toMatchObject({
      allowed: false,
      reason: 'blocked_host',
    });
    expect(evaluateBrowserNavigation('http://[::ffff:169.254.169.254]/', allowed)).toMatchObject({
      allowed: false,
      reason: 'blocked_host',
    });
    expect(evaluateBrowserNavigation('http://redis:6379/', allowed)).toMatchObject({
      allowed: false,
      reason: 'blocked_host',
    });
    expect(evaluateBrowserNavigation('https://evil.test/', allowed)).toMatchObject({
      allowed: false,
      reason: 'domain_not_allowed',
    });
  });

  it('allows an allowlisted public host', () => {
    expect(evaluateBrowserNavigation('https://example.com/a', allowed)).toMatchObject({
      allowed: true,
      host: 'example.com',
    });
  });
});

describe('hostname normalisation and allowlist matching', () => {
  it('strips brackets, ports and a trailing root dot', () => {
    expect(normalizeHostname('[::1]:9222')).toBe('::1');
    expect(normalizeHostname('App.Example.com.')).toBe('app.example.com');
    expect(normalizeHostname('example.com:8443')).toBe('example.com');
  });

  it('treats a wildcard entry as subdomains only', () => {
    expect(matchesAllowedDomain('a.example.com', ['*.example.com'])).toBe(true);
    expect(matchesAllowedDomain('example.com', ['*.example.com'])).toBe(false);
    expect(matchesAllowedDomain('example.com', ['example.com'])).toBe(true);
  });
});

describe('browser tool capability predicate', () => {
  it('is the single list both the control plane and the canvas use', () => {
    expect([...BROWSER_TOOL_NAMES]).toEqual([
      'browser_goto',
      'browser_snapshot',
      'browser_click',
      'browser_fill',
      'browser_extract',
      'request_human_login',
    ]);
    expect(skillDeclaresBrowserTools(['browser_goto'])).toBe(true);
    expect(skillDeclaresBrowserTools(['mcp__browser__goto'])).toBe(true);
    expect(skillDeclaresBrowserTools(['read_file', 'write_file'])).toBe(false);
  });
});
