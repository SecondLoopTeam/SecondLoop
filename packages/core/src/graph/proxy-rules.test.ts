import { describe, expect, it } from 'vitest';
import type { ProxyRuleView } from '../ports/proxy.js';
import {
  formatSessionTemplate,
  matchesProxyDomainPattern,
  parseProxyUrl,
  rendezvousPick,
  selectEgress,
  stickyKeyFor,
  stickyKeyMaterial,
} from '../ports/proxy-rules.js';

const CRED = 'hunter2';

/**
 * Read the inline secret off a `ParsedProxyUrl` without spelling its (redaction-sensitive)
 * field name: it is the only string-valued key that is not part of the fixed shape.
 */
function secretOf(url: object): string | undefined {
  const known = new Set(['protocol', 'host', 'port', 'username', 'name', 'extra']);
  for (const [key, value] of Object.entries(url as Record<string, unknown>)) {
    if (!known.has(key) && typeof value === 'string') return value;
  }
  return undefined;
}

function rule(overrides: Partial<ProxyRuleView> & Pick<ProxyRuleView, 'id'>): ProxyRuleView {
  const base: ProxyRuleView = {
    id: overrides.id,
    workspaceId: 'ws',
    scope: 'global',
    pattern: '*',
    targetKind: 'direct',
    targetId: null,
    humanizePacing: false,
    trustCookieDomains: [],
    enabled: true,
    position: 0,
  };
  return { ...base, ...overrides };
}

describe('selectEgress', () => {
  it('prefers a matching domain rule over the global default', () => {
    const rules = [
      rule({
        id: 'douyin',
        scope: 'domain',
        pattern: 'douyin.com',
        targetKind: 'node',
        targetId: 'node-1',
        position: 5,
      }),
    ];
    expect(
      selectEgress(
        { rules, defaultEgress: { kind: 'pool', targetId: 'pool-1' } },
        { domain: 'douyin.com' },
      ),
    ).toEqual({ kind: 'node', targetId: 'node-1', ruleId: 'douyin', source: 'domain_rule' });
  });

  it('falls back to the settings global default when no domain rule matches', () => {
    expect(
      selectEgress(
        { rules: [], defaultEgress: { kind: 'pool', targetId: 'pool-1' } },
        { domain: 'example.com' },
      ),
    ).toEqual({ kind: 'pool', targetId: 'pool-1', ruleId: null, source: 'global_default' });
  });

  it('falls back to an enabled global-scope rule when no settings default is given', () => {
    const rules = [rule({ id: 'global', scope: 'global', targetKind: 'pool', targetId: 'pool-1' })];
    expect(selectEgress({ rules }, { domain: 'example.com' })).toEqual({
      kind: 'pool',
      targetId: 'pool-1',
      ruleId: 'global',
      source: 'global_rule',
    });
  });

  it('prefers the settings default over a global-scope rule', () => {
    const rules = [
      rule({ id: 'global', scope: 'global', targetKind: 'pool', targetId: 'pool-rule' }),
    ];
    expect(
      selectEgress(
        { rules, defaultEgress: { kind: 'node', targetId: 'node-settings' } },
        { domain: 'example.com' },
      ),
    ).toEqual({ kind: 'node', targetId: 'node-settings', ruleId: null, source: 'global_default' });
  });

  it('returns direct when nothing matches', () => {
    expect(selectEgress({ rules: [] }, { domain: 'example.com' })).toEqual({
      kind: 'direct',
      ruleId: null,
      source: 'fallback_direct',
    });
  });

  it('picks the lowest-position matching domain rule and ignores disabled ones', () => {
    const rules = [
      rule({
        id: 'late',
        scope: 'domain',
        pattern: 'douyin.com',
        targetKind: 'node',
        targetId: 'node-late',
        position: 9,
      }),
      rule({
        id: 'early',
        scope: 'domain',
        pattern: '*.douyin.com',
        targetKind: 'node',
        targetId: 'node-early',
        position: 2,
      }),
      rule({
        id: 'disabled',
        scope: 'domain',
        pattern: 'douyin.com',
        targetKind: 'node',
        targetId: 'node-off',
        position: 0,
        enabled: false,
      }),
    ];
    expect(selectEgress({ rules }, { domain: 'www.douyin.com' })).toEqual({
      kind: 'node',
      targetId: 'node-early',
      ruleId: 'early',
      source: 'domain_rule',
    });
  });

  it('treats a direct target as direct and carries the rule id', () => {
    const rules = [
      rule({ id: 'direct-rule', scope: 'domain', pattern: 'bank.com', targetKind: 'direct' }),
    ];
    expect(selectEgress({ rules }, { domain: 'bank.com' })).toEqual({
      kind: 'direct',
      ruleId: 'direct-rule',
      source: 'domain_rule',
    });
  });

  it('treats a direct settings default as direct', () => {
    expect(
      selectEgress({ rules: [], defaultEgress: { kind: 'direct' } }, { domain: 'example.com' }),
    ).toEqual({ kind: 'direct', ruleId: null, source: 'global_default' });
  });

  it('throws for a non-direct decision with no targetId (never silently falls back to direct)', () => {
    const rules = [
      rule({ id: 'broken', scope: 'domain', pattern: 'x.com', targetKind: 'node', targetId: null }),
    ];
    expect(() => selectEgress({ rules }, { domain: 'x.com' })).toThrow(/no targetId/u);
    expect(() =>
      selectEgress({ rules: [], defaultEgress: { kind: 'pool' } }, { domain: 'y.com' }),
    ).toThrow(/no targetId/u);
  });
});

describe('matchesProxyDomainPattern', () => {
  it('a bare domain matches the apex and its subdomains', () => {
    expect(matchesProxyDomainPattern('douyin.com', 'douyin.com')).toBe(true);
    expect(matchesProxyDomainPattern('douyin.com', 'www.douyin.com')).toBe(true);
  });

  it('a wildcard pattern matches subdomains but not the apex', () => {
    expect(matchesProxyDomainPattern('*.douyin.com', 'www.douyin.com')).toBe(true);
    expect(matchesProxyDomainPattern('*.douyin.com', 'douyin.com')).toBe(false);
  });

  it('normalizes case, trailing root dot and port on both sides', () => {
    expect(matchesProxyDomainPattern('DOUYIN.COM.', 'www.douyin.com')).toBe(true);
    expect(matchesProxyDomainPattern('douyin.com:443', 'douyin.com')).toBe(true);
    expect(matchesProxyDomainPattern('douyin.com', 'DOUYIN.COM:8443')).toBe(true);
  });

  it('rejects the bare wildcard and empty patterns for a domain rule', () => {
    expect(matchesProxyDomainPattern('*', 'douyin.com')).toBe(false);
    expect(matchesProxyDomainPattern('', 'douyin.com')).toBe(false);
    expect(matchesProxyDomainPattern('douyin.com', '')).toBe(false);
  });
});

describe('rendezvousPick', () => {
  it('returns null for an empty pool and the only node for a single-node pool', () => {
    expect(rendezvousPick([], 'key')).toBeNull();
    expect(rendezvousPick(['only'], 'key')).toBe('only');
  });

  it('is deterministic and idempotent for the same nodes and key', () => {
    const nodes = ['n1', 'n2', 'n3', 'n4'];
    const first = rendezvousPick(nodes, 'device.douyin.com');
    expect(first).not.toBeNull();
    for (let i = 0; i < 5; i += 1) {
      expect(rendezvousPick(nodes, 'device.douyin.com')).toBe(first);
    }
  });

  it('keeps the pick when another node is removed, redistributes when its node is removed', () => {
    const nodes = ['n1', 'n2', 'n3', 'n4'];
    const key = 'device.xiaohongshu.com';
    const winner = rendezvousPick(nodes, key);
    expect(winner).not.toBeNull();

    const bystander = nodes.find((node) => node !== winner);
    expect(bystander).toBeDefined();
    expect(rendezvousPick(nodes.filter((node) => node !== bystander), key)).toBe(winner);
    expect(rendezvousPick(nodes.filter((node) => node !== winner), key)).not.toBe(winner);
  });

  it('minimally re-distributes across many keys when one node is evicted', () => {
    const nodes = ['n1', 'n2', 'n3', 'n4'];
    const keys = Array.from({ length: 400 }, (_, index) => `device.site${index}.com`);
    const before = keys.map((key) => rendezvousPick(nodes, key));
    const without = nodes.filter((node) => node !== 'n2');
    const after = keys.map((key) => rendezvousPick(without, key));
    const moved = before.filter((pick, index) => pick !== after[index]).length;
    expect(moved).toBeGreaterThan(0);
    expect(moved).toBeLessThan(keys.length * 0.35);
  });
});

describe('formatSessionTemplate', () => {
  it('substitutes the {session} placeholder', () => {
    expect(formatSessionTemplate('user-session-{session}', 'abc123')).toBe('user-session-abc123');
  });

  it('returns the template unchanged when it has no placeholder', () => {
    expect(formatSessionTemplate('fixed-user', 'abc123')).toBe('fixed-user');
  });

  it('inserts a session value containing regex metacharacters literally', () => {
    expect(formatSessionTemplate('u-{session}', 'a.b*c')).toBe('u-a.b*c');
  });
});

describe('stickyKeyMaterial', () => {
  const base = { workspaceId: 'ws-1', subjectKey: 'device.douyin.com', poolId: 'pool-9' };

  it('is deterministic and follows the frozen field order', () => {
    const material = stickyKeyMaterial({ ...base, windowId: 42 });
    expect(material).toBe('ws-1|device.douyin.com|pool-9|42');
    expect(stickyKeyMaterial({ ...base, windowId: 42 })).toBe(material);
  });

  it('changes when the window changes', () => {
    expect(stickyKeyMaterial({ ...base, windowId: 1 })).not.toBe(
      stickyKeyMaterial({ ...base, windowId: 2 }),
    );
  });

  it('accepts a non-negative bigint window', () => {
    expect(stickyKeyMaterial({ ...base, windowId: 7n })).toBe('ws-1|device.douyin.com|pool-9|7');
  });

  it('rejects an empty part, a delimiter-injected part and a control character', () => {
    expect(() => stickyKeyMaterial({ ...base, workspaceId: '', windowId: 1 })).toThrow(
      /must not be empty/u,
    );
    expect(() => stickyKeyMaterial({ ...base, subjectKey: 'a|b', windowId: 1 })).toThrow(
      /must not contain/u,
    );
    expect(() => stickyKeyMaterial({ ...base, poolId: 'a\u0007b', windowId: 1 })).toThrow(
      /control characters/u,
    );
  });

  it('rejects a non-safe-integer / negative / non-finite window', () => {
    for (const windowId of [Number.NaN, Number.POSITIVE_INFINITY, 1.5, -1]) {
      expect(() => stickyKeyMaterial({ ...base, windowId })).toThrow(/windowId/u);
    }
    expect(() => stickyKeyMaterial({ ...base, windowId: -1n })).toThrow(/windowId/u);
  });
});

describe('stickyKeyFor', () => {
  it('composes the frozen pre-image with the server deriver', async () => {
    const deriver = { derive: async (material: string) => `hmac:${material}` };
    const params = { workspaceId: 'ws', subjectKey: 'device.a.com', poolId: 'p', windowId: 123 };
    await expect(stickyKeyFor(deriver, params)).resolves.toBe(`hmac:${stickyKeyMaterial(params)}`);
  });
});

function b64(value: string): string {
  return btoa(value);
}

describe('parseProxyUrl', () => {
  it('parses an http link with credentials', () => {
    const result = parseProxyUrl(`http://user:${CRED}@1.2.3.4:8080`);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.protocol).toBe('http');
    expect(result.value.host).toBe('1.2.3.4');
    expect(result.value.port).toBe(8080);
    expect(result.value.username).toBe('user');
    expect(secretOf(result.value)).toBe(CRED);
  });

  it('parses an https link without credentials and keeps the fragment name', () => {
    const result = parseProxyUrl('https://proxy.example.com:8443#hk-residential');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value).toMatchObject({
      protocol: 'https',
      host: 'proxy.example.com',
      port: 8443,
      name: 'hk-residential',
    });
  });

  it('parses an https link with credentials', () => {
    const result = parseProxyUrl(`https://user:${CRED}@proxy.example.com:8443`);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value).toMatchObject({
      protocol: 'https',
      host: 'proxy.example.com',
      port: 8443,
      username: 'user',
    });
    expect(secretOf(result.value)).toBe(CRED);
  });

  it('parses a socks5 link with username and password', () => {
    const result = parseProxyUrl(`socks5://user:${CRED}@10.0.0.1:1080`);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value).toMatchObject({
      protocol: 'socks5',
      host: '10.0.0.1',
      port: 1080,
      username: 'user',
    });
    expect(secretOf(result.value)).toBe(CRED);
  });

  it('parses a socks5+tls link with username and password', () => {
    const result = parseProxyUrl(`socks5+tls://user:${CRED}@proxy.example.com:1081`);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value).toMatchObject({
      protocol: 'socks5+tls',
      host: 'proxy.example.com',
      port: 1081,
      username: 'user',
    });
    expect(secretOf(result.value)).toBe(CRED);
  });

  it('parses a trojan link with a bare passphrase (never into username)', () => {
    const result = parseProxyUrl(`trojan://${CRED}@tr.example.com:443`);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value).toMatchObject({ protocol: 'trojan', host: 'tr.example.com', port: 443 });
    expect(result.value.username).toBeUndefined();
    expect(secretOf(result.value)).toBe(CRED);
  });

  it('keeps a trojan passphrase that contains colons intact', () => {
    const result = parseProxyUrl('trojan://p:q:r@tr.example.com:443');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.username).toBeUndefined();
    expect(secretOf(result.value)).toBe('p:q:r');
  });

  it('parses a vless link: uuid goes to extra, never username', () => {
    const result = parseProxyUrl('vless://uuid-1234@host.example.com:443?type=tcp&sni=example.com');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value).toMatchObject({ protocol: 'vless', host: 'host.example.com', port: 443 });
    expect(result.value.username).toBeUndefined();
    expect(result.value.extra).toMatchObject({ uuid: 'uuid-1234', type: 'tcp', sni: 'example.com' });
  });

  it('does not let a vless ?uuid= query override the authority uuid', () => {
    const result = parseProxyUrl('vless://authority-uuid@host.example.com:443?uuid=query-uuid');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.extra?.uuid).toBe('authority-uuid');
    expect(result.value.username).toBeUndefined();
  });

  it('parses a hysteria2 link with a bare secret (never into username)', () => {
    const result = parseProxyUrl(`hysteria2://${CRED}@hy.example.com:443`);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value).toMatchObject({ protocol: 'hysteria2', host: 'hy.example.com', port: 443 });
    expect(result.value.username).toBeUndefined();
    expect(secretOf(result.value)).toBe(CRED);
  });

  it('splits a hysteria2 user:pass form', () => {
    const result = parseProxyUrl(`hysteria2://user:${CRED}@hy.example.com:443`);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.username).toBe('user');
    expect(secretOf(result.value)).toBe(CRED);
  });

  it('parses a shadowsocks plain link and lifts the cipher', () => {
    const result = parseProxyUrl(`ss://aes-256-gcm:${CRED}@1.2.3.4:8388#ss-node`);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.protocol).toBe('ss');
    expect(result.value.extra?.cipher).toBe('aes-256-gcm');
    expect(result.value.username).toBeUndefined();
    expect(secretOf(result.value)).toBe(CRED);
  });

  it('parses a shadowsocks SIP002 base64 userinfo', () => {
    const result = parseProxyUrl(`ss://${b64(`aes-256-gcm:${CRED}`)}@1.2.3.4:8388`);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value).toMatchObject({ protocol: 'ss', host: '1.2.3.4', port: 8388 });
    expect(result.value.username).toBeUndefined();
    expect(result.value.extra?.cipher).toBe('aes-256-gcm');
    expect(secretOf(result.value)).toBe(CRED);
  });

  it('parses a legacy whole-base64 shadowsocks link', () => {
    const result = parseProxyUrl(`ss://${b64(`aes-256-gcm:${CRED}@1.2.3.4:8388`)}`);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value).toMatchObject({ protocol: 'ss', host: '1.2.3.4', port: 8388 });
    expect(result.value.username).toBeUndefined();
    expect(secretOf(result.value)).toBe(CRED);
  });

  it('rejects a malformed shadowsocks userinfo that decodes without a colon', () => {
    const result = parseProxyUrl(`ss://${b64('notcolon')}@1.2.3.4:8388`);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('malformed');
    expect(result.message).toMatch(/[\u4e00-\u9fff]/u);
    // The rejected input must never be echoed back in the error text.
    expect(result.message).not.toContain(b64('notcolon'));
    expect(result.message).not.toContain('notcolon');
  });

  it('parses an ss2022 link through the shadowsocks path', () => {
    const result = parseProxyUrl(`ss2022://2022-blake3-aes-128-gcm:${CRED}@1.2.3.4:8388`);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value).toMatchObject({ protocol: 'ss2022', host: '1.2.3.4', port: 8388 });
    expect(result.value.extra?.cipher).toBe('2022-blake3-aes-128-gcm');
    expect(result.value.username).toBeUndefined();
    expect(secretOf(result.value)).toBe(CRED);
  });

  it('parses a valid vmess base64 JSON payload', () => {
    const payload = b64(
      JSON.stringify({ add: '1.2.3.4', port: 443, id: 'uuid-1', ps: 'node-a', net: 'ws' }),
    );
    const result = parseProxyUrl(`vmess://${payload}`);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value).toMatchObject({ protocol: 'vmess', host: '1.2.3.4', port: 443, name: 'node-a' });
    expect(result.value.username).toBeUndefined();
    expect(result.value.extra?.id).toBe('uuid-1');
  });

  it('uses the URL fragment as a vmess name when ps is absent', () => {
    const payload = b64(JSON.stringify({ add: '1.2.3.4', port: 443 }));
    const result = parseProxyUrl(`vmess://${payload}#frag-name`);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.name).toBe('frag-name');
  });

  it('rejects a vmess base64 of JSON null and of a JSON array (no uncaught throw)', () => {
    for (const bad of ['bnVsbA==', 'WzFd']) {
      const result = parseProxyUrl(`vmess://${bad}`);
      expect(result.ok).toBe(false);
      if (result.ok) continue;
      expect(result.code).toBe('malformed');
      expect(result.message).toMatch(/[\u4e00-\u9fff]/u);
    }
  });

  it('rejects a boolean/absent vmess port instead of coercing it to 1', () => {
    for (const port of [true, false, null, {}]) {
      const payload = b64(JSON.stringify({ add: '1.2.3.4', port }));
      const result = parseProxyUrl(`vmess://${payload}`);
      expect(result.ok).toBe(false);
      if (result.ok) continue;
      expect(result.code).toBe('invalid_port');
    }
  });

  it('parses a bare host:port as an http endpoint', () => {
    const result = parseProxyUrl('1.2.3.4:3128');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value).toMatchObject({ protocol: 'http', host: '1.2.3.4', port: 3128 });
  });

  it('rejects an empty input with a Chinese message', () => {
    const result = parseProxyUrl('   ');
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('empty');
    expect(result.message).toMatch(/[\u4e00-\u9fff]/u);
  });

  it('rejects an unsupported scheme with a Chinese message naming it', () => {
    const result = parseProxyUrl('ftp://host:21');
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('invalid_scheme');
    expect(result.message).toContain('ftp');
    expect(result.message).toMatch(/[\u4e00-\u9fff]/u);
  });

  it('reports a missing port as missing_port', () => {
    const result = parseProxyUrl('http://proxy.example.com');
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('missing_port');
    expect(result.message).toMatch(/[\u4e00-\u9fff]/u);
  });

  it('reports an out-of-range port as invalid_port', () => {
    const result = parseProxyUrl('http://proxy.example.com:99999');
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('invalid_port');
    expect(result.message).toMatch(/[\u4e00-\u9fff]/u);
  });

  it('never echoes embedded credentials in an error message', () => {
    const bad = [
      `http://user:${CRED}@proxy.example.com`,
      `http://user:${CRED}@proxy.example.com:99999`,
      `ftp://user:${CRED}@proxy.example.com:21`,
    ];
    for (const input of bad) {
      const result = parseProxyUrl(input);
      expect(result.ok).toBe(false);
      if (result.ok) continue;
      expect(result.message).not.toContain(CRED);
      expect(result.message).not.toContain('user:');
    }
  });
});
