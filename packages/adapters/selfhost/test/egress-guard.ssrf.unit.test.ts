import { describe, expect, it } from 'vitest';
import {
  guardEgressTarget,
  isMetadataLinkLocal,
  localHostResolvesToMetadata,
  resolveAndCheckHost,
  type EgressResolver,
} from '../src/egress-guard.js';

/**
 * The three-tier SSRF matrix (Issue #57 M3a, Technical Spec §3), restored as a pure,
 * Docker-free suite after the container images were removed (Issue #187).
 *
 * `guardEgressTarget` is the single gate both the navigation path and subresource interception
 * use, and `isMetadataLinkLocal` / `resolveAndCheckHost` / `localHostResolvesToMetadata` are
 * the lexical + DNS checks underneath it. Rows are the target families the spec names; columns
 * are the egress modes:
 *
 * - `direct` — direct dial, with tier D DNS verification;
 * - `relay` with a local tunnel / sidecar node — class L; the control plane still resolves and
 *   checks every IP;
 * - `relay` with a remote-DNS third-party proxy — class R; lexical + port + domain scope only.
 *
 * The two absolute bans are asserted explicitly: in relay mode `local_private` never reaches
 * the operator, and the loopback relay is refused in every relay variant.
 */
describe('three-tier SSRF matrix (direct / class L / class R)', () => {
  type Effective = 'allowed' | 'grant' | 'blocked';
  type Mode = 'direct' | 'relay-local' | 'relay-remote';

  /** Deterministic resolver: names the test cares about, IP literals echoed back. */
  const resolver = async (host: string) => {
    if (host === 'public.example.test') return [{ address: '93.184.216.34', family: 4 }];
    if (host === 'rebind.example.test') return [{ address: '10.1.2.3', family: 4 }];
    if (host === 'metadata.example.test') return [{ address: '169.254.169.254', family: 4 }];
    if (/^\d{1,3}(?:\.\d{1,3}){3}$/u.test(host)) return [{ address: host, family: 4 }];
    throw new Error('ENOTFOUND');
  };

  it('blocks invalid URLs and non-http protocols before any network or host check', async () => {
    const neverResolve: EgressResolver = async () => {
      throw new Error('resolver must not be called');
    };
    const invalid = await guardEgressTarget({
      url: 'not a url',
      mode: 'direct',
      localNetworkMode: 'selfhost',
      resolve: neverResolve,
    });
    expect(invalid).toMatchObject({
      allowed: false,
      reason: 'invalid_url',
      targetClass: 'hard_block',
      tier: 'D',
    });

    for (const url of ['file:///etc/passwd', 'data:text/html,hi', 'ftp://example.com/x']) {
      const verdict = await guardEgressTarget({
        url,
        mode: 'direct',
        localNetworkMode: 'selfhost',
        resolve: neverResolve,
      });
      expect(verdict, url).toMatchObject({
        allowed: false,
        reason: 'forbidden_protocol',
        targetClass: 'hard_block',
        tier: 'D',
      });
    }
  });

  const cases: Array<{
    kind: string;
    url: string;
    direct: Effective;
    relayLocal: Effective;
    relayRemote: Effective;
  }> = [
    // A public name and a public IP literal are the same case for the gate.
    { kind: 'public', url: 'http://public.example.test/search', direct: 'allowed', relayLocal: 'allowed', relayRemote: 'allowed' },
    { kind: 'ip-literal', url: 'http://93.184.216.34/search', direct: 'allowed', relayLocal: 'allowed', relayRemote: 'allowed' },
    // `local_private`: grantable only in direct mode.
    { kind: 'private', url: 'http://192.168.1.10:8081/x', direct: 'grant', relayLocal: 'blocked', relayRemote: 'blocked' },
    { kind: 'loopback', url: 'http://127.0.0.1:8081/x', direct: 'grant', relayLocal: 'blocked', relayRemote: 'blocked' },
    // A loopback target on an infrastructure port is a hard block in every mode.
    { kind: 'loopback-infra-port', url: 'http://127.0.0.1:3000/api/runs', direct: 'blocked', relayLocal: 'blocked', relayRemote: 'blocked' },
    // Cloud metadata is never reachable, lexically or by resolution.
    { kind: 'metadata', url: 'http://169.254.169.254/latest/meta-data/', direct: 'blocked', relayLocal: 'blocked', relayRemote: 'blocked' },
    // A public name that resolves into a private range: class D/L catch it, class R cannot.
    { kind: 'rebind-name', url: 'http://rebind.example.test/x', direct: 'blocked', relayLocal: 'blocked', relayRemote: 'allowed' },
    { kind: 'metadata-name', url: 'http://metadata.example.test/x', direct: 'blocked', relayLocal: 'blocked', relayRemote: 'allowed' },
  ];

  const modes: Array<{ mode: Mode; egress: 'direct' | 'relay'; remoteDns: boolean; tier: 'D' | 'L' | 'R' }> = [
    { mode: 'direct', egress: 'direct', remoteDns: false, tier: 'D' },
    { mode: 'relay-local', egress: 'relay', remoteDns: false, tier: 'L' },
    { mode: 'relay-remote', egress: 'relay', remoteDns: true, tier: 'R' },
  ];

  for (const row of cases) {
    for (const entry of modes) {
      const expected =
        entry.mode === 'direct' ? row.direct : entry.mode === 'relay-local' ? row.relayLocal : row.relayRemote;
      it(`${entry.mode} / ${row.kind} -> ${expected}`, async () => {
        const verdict = await guardEgressTarget({
          url: row.url,
          mode: entry.egress,
          ...(entry.remoteDns ? { remoteDns: true } : {}),
          localNetworkMode: 'selfhost',
          portBlacklist: [3000, 3111],
          hostInterfaceIps: [],
          resolve: resolver,
        });

        expect(verdict.tier, 'tier').toBe(entry.tier);
        if (!verdict.allowed) {
          expect(expected, 'denied when the row says allowed').toBe('blocked');
          // A denial is never grantable, in any mode.
          expect(verdict.reason).toBe('blocked_host');
          expect(verdict.targetClass).toBe('hard_block');
          if (entry.egress === 'relay') {
            // The relay-mode message names the ban so an operator cannot mistake it for a
            // prompt that will never come.
            expect(verdict.message).toMatch(/代理出口模式|云元数据|解析到内网|基础设施/);
          }
          return;
        }

        expect(expected, 'allowed when the row says blocked').not.toBe('blocked');
        expect(verdict.requestLocalAccess).toBe(expected === 'grant');
        // Ban 2: the in-container loopback relay is refused in every relay variant.
        expect(verdict.relayAllowed).toBe(entry.egress === 'direct');
        // A public target is resolved and checked under class D/L and left lexical under
        // class R; a granted local/private target already had its metadata check instead.
        expect(verdict.verifyDns).toBe(expected !== 'grant' && entry.tier !== 'R');
        expect(verdict.targetClass).toBe(expected === 'grant' ? 'local_private' : 'public');
        if (entry.egress === 'relay') {
          // Ban 1, the other half: a proxied session is never offered a local/private grant.
          expect(verdict.requestLocalAccess).toBe(false);
        }
      });
    }
  }

  it('rejects an unresolvable public host fail-closed under class D/L', async () => {
    for (const entry of [
      { mode: 'direct' as const, remoteDns: false },
      { mode: 'relay' as const, remoteDns: false },
    ]) {
      const verdict = await guardEgressTarget({
        url: 'http://missing.example.test/x',
        mode: entry.mode,
        ...(entry.remoteDns ? { remoteDns: true } : {}),
        localNetworkMode: 'selfhost',
        resolve: async () => {
          throw new Error('ENOTFOUND');
        },
      });
      expect(verdict.allowed).toBe(false);
      if (!verdict.allowed) {
        expect(verdict.reason).toBe('blocked_host');
        expect(verdict.targetClass).toBe('hard_block');
      }
    }
  });
});

describe('isMetadataLinkLocal', () => {
  it('detects the cloud metadata address in every spelling', () => {
    for (const address of [
      '169.254.169.254',
      '[::ffff:169.254.169.254]',
      '::ffff:169.254.169.254',
      '::ffff:a9fe:a9fe',
      '::a9fe:a9fe',
      'fd00:ec2::254',
    ]) {
      expect(isMetadataLinkLocal(address), address).toBe(true);
    }
  });

  it('blocks IPv4-mapped private/loopback space', () => {
    for (const address of [
      '::ffff:127.0.0.1',
      '::ffff:10.0.0.7',
      '::ffff:172.16.4.4',
      '::ffff:192.168.1.5',
      '::ffff:100.64.0.1',
      '::ffff:0.0.0.0',
    ]) {
      expect(isMetadataLinkLocal(address), address).toBe(true);
    }
  });

  it('leaves public addresses and unmapped private IPv4 literals grantable', () => {
    for (const address of [
      '93.184.216.34',
      '::ffff:93.184.216.34',
      '2606:2800:220:1:248:1893:25c8:1946',
      '192.168.1.5',
      '127.0.0.1',
      '10.0.0.7',
    ]) {
      expect(isMetadataLinkLocal(address), address).toBe(false);
    }
  });
});

describe('DNS rebinding and metadata resolution checks', () => {
  it('refuses a public name that resolves to a private or metadata address (fail closed)', async () => {
    await expect(
      resolveAndCheckHost({
        host: 'rebind.example.test',
        resolve: async () => [
          { address: '93.184.216.34', family: 4 },
          { address: '10.1.2.3', family: 4 },
        ],
      }),
    ).resolves.toEqual({ ok: false, detail: 'resolves to internal address 10.1.2.3' });
    await expect(
      resolveAndCheckHost({
        host: 'metadata.example.test',
        resolve: async () => [{ address: '169.254.169.254', family: 4 }],
      }),
    ).resolves.toMatchObject({ ok: false });
    await expect(
      resolveAndCheckHost({
        host: 'empty.example.test',
        resolve: async () => [],
      }),
    ).resolves.toEqual({ ok: false, detail: 'no addresses' });
    await expect(
      resolveAndCheckHost({
        host: 'missing.example.test',
        resolve: async () => {
          throw new Error('ENOTFOUND');
        },
      }),
    ).resolves.toEqual({ ok: false, detail: 'unresolved (ENOTFOUND)' });
  });

  it('accepts a public name whose every resolved IP is public', async () => {
    await expect(
      resolveAndCheckHost({
        host: 'public.example.test',
        resolve: async () => [
          { address: '93.184.216.34', family: 4 },
          { address: '2606:2800:220:1:248:1893:25c8:1946', family: 6 },
        ],
      }),
    ).resolves.toEqual({
      ok: true,
      addresses: [
        { address: '93.184.216.34', family: 4 },
        { address: '2606:2800:220:1:248:1893:25c8:1946', family: 6 },
      ],
    });
  });

  it('treats a domain resolving to cloud metadata as metadata, while localhost literals stay grantable', async () => {
    await expect(
      localHostResolvesToMetadata({
        host: 'evil.local',
        resolve: async () => [{ address: '169.254.169.254', family: 4 }],
      }),
    ).resolves.toBe(true);
    await expect(
      localHostResolvesToMetadata({
        host: 'mapped-metadata.local',
        resolve: async () => [{ address: '::ffff:169.254.169.254', family: 6 }],
      }),
    ).resolves.toBe(true);
    await expect(
      localHostResolvesToMetadata({
        host: 'metadata.google.internal',
        resolve: async () => [{ address: '93.184.216.34', family: 4 }],
      }),
    ).resolves.toBe(false);
    await expect(
      localHostResolvesToMetadata({ host: 'localhost', resolve: async () => [] }),
    ).resolves.toBe(false);
    await expect(
      localHostResolvesToMetadata({ host: '127.0.0.1', resolve: async () => [] }),
    ).resolves.toBe(false);
    await expect(
      localHostResolvesToMetadata({ host: '169.254.169.254', resolve: async () => [] }),
    ).resolves.toBe(true);
    await expect(
      localHostResolvesToMetadata({
        host: 'unresolved.local',
        resolve: async () => {
          throw new Error('ENOTFOUND');
        },
      }),
    ).resolves.toBe(false);
  });
});
