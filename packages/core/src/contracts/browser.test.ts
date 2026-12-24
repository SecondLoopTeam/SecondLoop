import { describe, expect, it } from 'vitest';
import {
  BROWSER_TOOL_NAMES,
  classifyNavigationTarget,
  evaluateBrowserNavigation,
  isBlockedHostLikelyInternal,
  isBlockedIpv4Literal,
  matchesAllowedDomain,
  normalizeHostname,
  sanitizeAuthWallEvidence,
  skillDeclaresBrowserTools,
  type BrowserPageSnapshot,
} from './browser.js';
import type { BrowserPointerPayload } from './graph.js';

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

  it('blocks multicast, reserved IPv4 and NAT64 / multicast IPv6 ranges (R4 P2-5)', () => {
    for (const host of [
      '224.0.0.1',
      '239.255.255.250',
      '240.0.0.1',
      '255.255.255.255',
      '64:ff9b::1',
      '64:ff9b::8.8.8.8',
      '64:ff9b:1::1',
      'ff02::1',
      'ff00::',
    ]) {
      expect(isBlockedHostLikelyInternal(host), host).toBe(true);
    }
    expect(isBlockedHostLikelyInternal('223.255.255.254')).toBe(false);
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
      'metadata.goog',
      'foo.metadata.goog',
      'a.b.metadata.goog',
      'instance-data',
      'localhost.localdomain',
      'printer.local',
      'host.docker.internal',
      'gateway.docker.internal',
      'anything.localhost',
      'nas.home.arpa',
    ]) {
      expect(isBlockedHostLikelyInternal(host), host).toBe(true);
    }
    expect(isBlockedHostLikelyInternal('example.com')).toBe(false);
    expect(isBlockedHostLikelyInternal('notmetadata.goog')).toBe(false);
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

describe('classifyNavigationTarget', () => {
  it('classifies public http(s) hosts as public', () => {
    expect(classifyNavigationTarget({ url: 'https://example.com/a' })).toBe('public');
    expect(classifyNavigationTarget({ url: 'https://shop.example.com:8443/a' })).toBe('public');
    expect(classifyNavigationTarget({ url: 'http://8.8.8.8/' })).toBe('public');
  });

  it('hard-blocks non-http(s) protocols and invalid URLs', () => {
    for (const url of [
      'file:///etc/passwd',
      'javascript:alert(1)',
      'data:text/html,<h1>hi</h1>',
      'chrome://settings',
      'blob:https://example.com/x',
      'about:blank',
      'not a url',
    ]) {
      expect(classifyNavigationTarget({ url }), url).toBe('hard_block');
    }
  });

  it('hard-blocks cloud metadata endpoints', () => {
    for (const url of [
      'http://169.254.169.254/latest/meta-data/',
      'http://169.254.1.1/',
      'http://metadata.google.internal/computeMetadata/v1/',
      'http://[::ffff:169.254.169.254]/',
    ]) {
      expect(classifyNavigationTarget({ url }), url).toBe('hard_block');
    }
  });

  it('hard-blocks internal infrastructure hostnames', () => {
    for (const host of ['host.docker.internal', 'gateway.docker.internal', 'app', 'postgres', 'inngest']) {
      expect(classifyNavigationTarget({ url: `http://${host}:8080/` }), host).toBe('hard_block');
    }
  });

  it('hard-blocks infrastructure ports only for targets that reach this host', () => {
    const portBlacklist = [3000, 3099, 3080, 5174, 5432, 8288, 9222, 9223];
    expect(
      classifyNavigationTarget({ url: 'http://localhost:3099/api', portBlacklist }),
    ).toBe('hard_block');
    expect(
      classifyNavigationTarget({ url: 'http://192.168.1.10:9222/json', portBlacklist }),
    ).toBe('hard_block');
    expect(
      classifyNavigationTarget({ url: 'http://127.0.0.1:5432/', portBlacklist }),
    ).toBe('hard_block');
    // A local port outside the blacklist still classifies as local_private.
    expect(classifyNavigationTarget({ url: 'http://localhost:3001/', portBlacklist })).toBe(
      'local_private',
    );
  });

  it('does not apply the port blacklist to public hosts on non-standard ports', () => {
    const portBlacklist = [3000, 3099, 3080, 5174, 5432, 8288, 9222, 9223];
    expect(
      classifyNavigationTarget({ url: 'https://example.com:3000/app', portBlacklist }),
    ).toBe('public');
    expect(
      classifyNavigationTarget({ url: 'http://8.8.8.8:9222/', portBlacklist }),
    ).toBe('public');
    expect(
      classifyNavigationTarget({ url: 'https://example.com:5432/', portBlacklist, mode: 'cloud' }),
    ).toBe('public');
  });

  it('treats the host non-loopback interface IPs as infrastructure for blacklisted ports and cloud mode', () => {
    const hostInterfaceIps = ['203.0.113.10', '192.168.1.50'];
    const portBlacklist = [3000, 3099, 5432, 9222];
    // Public NIC IP + blacklisted port -> hard_block (not public).
    expect(
      classifyNavigationTarget({
        url: 'http://203.0.113.10:3099/api',
        portBlacklist,
        hostInterfaceIps,
      }),
    ).toBe('hard_block');
    // Private NIC IP + blacklisted port -> hard_block.
    expect(
      classifyNavigationTarget({
        url: 'http://192.168.1.50:9222/json',
        portBlacklist,
        hostInterfaceIps,
      }),
    ).toBe('hard_block');
    // Same interface IPs on a non-infrastructure port keep their normal classification.
    expect(
      classifyNavigationTarget({
        url: 'http://203.0.113.10:8080/',
        portBlacklist,
        hostInterfaceIps,
      }),
    ).toBe('public');
    expect(
      classifyNavigationTarget({
        url: 'http://192.168.1.50:8080/',
        portBlacklist,
        hostInterfaceIps,
      }),
    ).toBe('local_private');
    // Cloud mode hard-blocks the host interface IPs regardless of port.
    expect(
      classifyNavigationTarget({
        url: 'http://203.0.113.10:8080/',
        hostInterfaceIps,
        mode: 'cloud',
      }),
    ).toBe('hard_block');
  });

  it('classifies loopback, private, local and single-label hosts as local_private', () => {
    for (const url of [
      'http://localhost:3000/',
      'http://127.0.0.1:8080/',
      'http://[::1]:3000/',
      'http://192.168.1.10:8080/',
      'http://10.0.0.5/',
      'http://172.16.0.1/',
      'http://printer.local/',
      'http://app.localhost/',
      'http://redis:6379/',
    ]) {
      expect(classifyNavigationTarget({ url }), url).toBe('local_private');
    }
  });

  it('promotes every local_private target to hard_block in cloud mode', () => {
    for (const url of [
      'http://localhost:3000/',
      'http://127.0.0.1:8080/',
      'http://192.168.1.10:8080/',
      'http://printer.local/',
      'http://redis:6379/',
    ]) {
      expect(classifyNavigationTarget({ url, mode: 'cloud' }), url).toBe('hard_block');
    }
    expect(classifyNavigationTarget({ url: 'https://example.com/', mode: 'cloud' })).toBe('public');
    expect(
      classifyNavigationTarget({ url: 'http://169.254.169.254/', mode: 'cloud' }),
    ).toBe('hard_block');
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
      'browser_scroll',
      'browser_press_key',
      'browser_wait',
      'browser_back',
      'browser_forward',
      'browser_hover',
      'browser_select',
      'browser_tabs',
      'browser_switch_tab',
      'browser_screenshot',
      'request_sensitive_action',
      'browser_click_at',
      'browser_file_upload',
    ]);
    expect(BROWSER_TOOL_NAMES).toHaveLength(19);
    expect(skillDeclaresBrowserTools(['browser_goto'])).toBe(true);
    expect(skillDeclaresBrowserTools(['browser_screenshot'])).toBe(true);
    expect(skillDeclaresBrowserTools(['browser_click_at'])).toBe(true);
    expect(skillDeclaresBrowserTools(['browser_file_upload'])).toBe(true);
    expect(skillDeclaresBrowserTools(['mcp__browser__goto'])).toBe(true);
    expect(skillDeclaresBrowserTools(['read_file', 'write_file'])).toBe(false);
  });
});

describe('Issue #26 shared contract shapes', () => {
  it('extends snapshot elements with optional geometry/diagnosis fields and snapshotId', () => {
    const snapshot = {
      url: 'https://example.com/',
      title: 'Example',
      accessibilityTree: 'Example',
      snapshotId: 'gen-1',
      elements: [
        {
          ref: 'e1',
          role: 'button',
          name: '关闭',
          tag: 'svg',
          rect: { x: 10, y: 20, width: 24, height: 24 },
          inViewport: true,
          visible: true,
          obscuredBy: 'div.login-modal',
          clickable: false,
          frame: 'iframe[0]',
        },
      ],
    } satisfies BrowserPageSnapshot;
    expect(snapshot.snapshotId).toBe('gen-1');
    expect(snapshot.elements[0]?.rect).toEqual({ x: 10, y: 20, width: 24, height: 24 });
  });

  it('defines the browser_pointer payload with normalized viewport coordinates', () => {
    const payload = {
      browserSessionId: 's1',
      tool: 'browser_click_at',
      nx: 0.5,
      ny: 0.25,
      vw: 1280,
      vh: 800,
      toolCallId: 'call-1',
    } satisfies BrowserPointerPayload;
    expect(payload.nx).toBeGreaterThanOrEqual(0);
    expect(payload.nx).toBeLessThanOrEqual(1);
    expect(payload.tool).toBe('browser_click_at');
  });
});


describe('Issue #112 sanitizer whitelist closure', () => {
  const base = {
    schemaVersion: 1,
    evaluatedAt: '2026-01-01T00:00:00.000Z',
    detector: 'rules+lazy',
    branch: 'login_modal',
    kind: 'login_modal',
    confidence: 'medium',
    signals: ['login'],
  } as const;

  it('passes the full dismiss.reasonCode enum including L3a codes', () => {
    const reasons = [
      'unsafe_real_wall',
      'no_same_layer_control',
      'already_attempted',
      'click_failed',
      'snapshot_failed',
      'still_present',
      'reappeared',
      'changed_kind',
      'not_allowed',
      'settle_timeout',
    ] as const;
    for (const reasonCode of reasons) {
      const out = sanitizeAuthWallEvidence({
        ...base,
        dismiss: { attempted: true, outcome: 'still_present', reasonCode },
      });
      expect(out?.dismiss?.reasonCode, reasonCode).toBe(reasonCode);
    }
    const bad = sanitizeAuthWallEvidence({
      ...base,
      dismiss: { attempted: true, outcome: 'still_present', reasonCode: 'leaked arbitrary text' },
    });
    expect(bad?.dismiss?.reasonCode).toBeUndefined();
  });

  it('keeps digit-free provider model ids such as deepseek-chat, deepseek-flash and o1', () => {
    for (const modelId of ['deepseek-chat', 'deepseek-flash', 'o1', 'claude-3-5-sonnet', 'gpt-4o-mini']) {
      const out = sanitizeAuthWallEvidence({ ...base, vision: { state: 'done', modelId } });
      expect(out?.vision?.modelId, modelId).toBe(modelId);
    }
    for (const bad of ['please-log-in', 'sign-in-to-your-account', 'hunter2', 'log in to view']) {
      const out = sanitizeAuthWallEvidence({ ...base, vision: { state: 'done', modelId: bad } });
      expect(out?.vision?.modelId, bad).toBeUndefined();
    }
  });

  it('requires screenshotHash to be strict hex and drops prose/base64url phrases', () => {
    const hex = 'a1b2c3d4e5f60718';
    const out = sanitizeAuthWallEvidence({ ...base, vision: { state: 'done', screenshotHash: hex } });
    expect(out?.vision?.screenshotHash).toBe(hex);
    for (const bad of [
      'please-log-in-to-your-account',
      'ZGVlcHNlZWstY2hhdC1zY3JlZW5zaG90',
      'g'.repeat(32),
      'a'.repeat(15),
    ]) {
      const dropped = sanitizeAuthWallEvidence({
        ...base,
        vision: { state: 'done', screenshotHash: bad },
      });
      expect(dropped?.vision?.screenshotHash, bad).toBeUndefined();
    }
  });

  it('keeps all L3a trigger cues in lazy.triggers including auth_copy', () => {
    const out = sanitizeAuthWallEvidence({
      ...base,
      lazy: {
        deferred: true,
        triggers: [
          'obscured_action',
          'obscured_snapshot',
          'repeated_action_failure',
          'extract_empty',
          'auth_copy',
          'not_a_closed_cue',
        ],
      },
    });
    expect(out?.lazy?.triggers).toEqual([
      'obscured_action',
      'obscured_snapshot',
      'repeated_action_failure',
      'extract_empty',
      'auth_copy',
    ]);
  });
});
