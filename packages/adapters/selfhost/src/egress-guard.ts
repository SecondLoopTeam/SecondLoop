/**
 * The three-tier SSRF guard for browser egress (Issue #57 M3a, Technical Spec §3).
 *
 * | tier | what it is                                   | what the control plane can see |
 * | :--- | :------------------------------------------- | :----------------------------- |
 * | `D`  | direct dial (no proxy)                       | local DNS, every IP verified   |
 * | `L`  | a native tunnel / sidecar we run ourselves   | local DNS, every IP verified   |
 * | `R`  | a remote third-party HTTP/SOCKS5 proxy       | lexical + port + domain only   |
 *
 * Matrix:
 *
 * | target                    | `direct`                                    | `relay`                          |
 * | :------------------------ | :------------------------------------------ | :------------------------------- |
 * | public                    | allow; tier D resolves and checks every IP   | allow; tier L checks, tier R is lexical only |
 * | `local_private` (LAN, host NIC) | operator grant (selfhost) / hard block (cloud) | **hard block, no grant** |
 * | loopback / container loopback   | operator grant + in-container TCP relay (direct only) | **hard block, relay disabled** |
 * | cloud metadata (169.254.169.254, fd00:ec2::254) | hard block              | hard block                       |
 * | blocked infrastructure port on an internal target | hard block                | hard block (relay port included) |
 *
 * Two absolute bans from the spec are encoded here, not in prose:
 *
 * 1. in relay mode every `local_private` target is upgraded to a hard block — an operator can
 *    never grant it, so a proxied session cannot be used to probe the host or the LAN, and the
 *    real egress IP can never leak through a fallback;
 * 2. in relay mode the in-container loopback TCP relay is not merely unused, it is refused
 *    (`relayAllowed === false`), and `ensureRelay` asserts on it in the provider.
 *
 * `extraAllowedInternalHosts` is deliberately NOT a way to whitelist the relay host: it exists
 * for controlled test/deploy hosts and production leaves it empty, so the relay's own hostname
 * stays a hard block for a proxied page.
 */
import { isBlockedHostLikelyInternal, matchesAllowedDomain, normalizeHostname } from '@secondloop/core';
import type { BrowserLocalNetworkMode } from '@secondloop/core';
import { lookup } from 'node:dns/promises';
import { classifyBrowserTarget } from './browser-local-access.js';
import type { EgressMode } from './egress-protocol.js';

/** One resolved address, in the shape `node:dns` and every provider stub already use. */
export interface EgressAddressRecord {
  address: string;
  family: number;
}

/** Injected resolver; the default is `node:dns/promises` `lookup`. */
export type EgressResolver = (host: string) => Promise<readonly EgressAddressRecord[]>;

/** Dotted IPv4 form of an IPv4-mapped IPv6 literal (`::ffff:169.254.169.254` / `::ffff:a9fe:a9fe`). */
function ipv4MappedDotted(host: string): string | null {
  const match = /^(?:::ffff:|0:0:0:0:0:ffff:)(.+)$/u.exec(host);
  if (match === null) return null;
  const tail = match[1] ?? '';
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/u.test(tail)) return tail;
  const hex = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/u.exec(tail);
  if (hex === null) return null;
  const high = Number.parseInt(hex[1] ?? '0', 16);
  const low = Number.parseInt(hex[2] ?? '0', 16);
  return `${String(high >> 8)}.${String(high & 0xff)}.${String(low >> 8)}.${String(low & 0xff)}`;
}

/** Private, loopback, link-local, CGNAT or unspecified IPv4 space. */
function isPrivateOrMetadataIpv4(address: string): boolean {
  const parts = address.split('.').map((part) => Number(part));
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) {
    return false;
  }
  const a = parts[0] ?? -1;
  const b = parts[1] ?? -1;
  if (a === 0) return true; // 0.0.0.0/8 "this network"
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 127) return true; // loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local + cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  return false;
}

/**
 * True when an address is cloud metadata / link-local (and, for IPv4-mapped IPv6 literals,
 * any mapped private space). Used to refuse a `.local`/`.internal` host or IP literal before
 * the operator is prompted, so a domain resolving to `169.254.169.254` — in dotted, compressed
 * hex, or `::ffff:` mapped form — is hard-blocked instead of being grantable.
 */
export function isMetadataLinkLocal(address: string): boolean {
  const host = normalizeHostname(address);
  if (host === '') return false;
  if (host === 'fd00:ec2::254') return true;
  const mapped = ipv4MappedDotted(host);
  if (mapped !== null) return isPrivateOrMetadataIpv4(mapped);
  const parts = host.split('.');
  if (parts.length === 4 && parts.every((part) => /^\d{1,3}$/u.test(part))) {
    // Plain IPv4 literals keep the narrow metadata-only rule so LAN/loopback literals remain
    // grantable through the local-access flow rather than being mislabelled metadata.
    return Number(parts[0]) === 169 && Number(parts[1]) === 254;
  }
  if (host.includes(':')) {
    // Legacy IPv4-compatible forms (`::a9fe:a9fe`) that the strict mapped parser above rejects.
    const match = /([0-9a-f]{1,4}):([0-9a-f]{1,4})$/u.exec(host);
    if (match !== null && (host.includes('::ffff:') || host.startsWith('::'))) {
      const high = Number.parseInt(match[1] ?? '0', 16);
      return ((high >> 8) & 0xff) === 169 && (high & 0xff) === 254;
    }
  }
  return false;
}

/** True for an IPv4 / IPv6 literal, false for a name. */
export function isIpLiteralHost(host: string): boolean {
  const normalized = normalizeHostname(host);
  if (normalized.includes(':')) return true;
  const parts = normalized.split('.');
  return parts.length === 4 && parts.every((part) => /^\d{1,3}$/u.test(part));
}

export type EgressHostCheck =
  | { ok: true; addresses: readonly EgressAddressRecord[] }
  | { ok: false; detail: string };

/**
 * Resolve a host and refuse it if *any* record is internal.
 *
 * The lexical check alone cannot see a public name pointing at `127.0.0.1` (DNS rebinding) or
 * at `169.254.169.254` (`*.nip.io`). Every intercepted request, every navigation and every
 * class D relay dial runs through here, so the answer comes from the resolver rather than the
 * string. Unresolvable hosts fail closed: a proxied session must never fall back to a direct
 * dial because the name did not answer.
 */
export async function resolveAndCheckHost(params: {
  host: string;
  resolve?: EgressResolver;
}): Promise<EgressHostCheck> {
  let addresses: readonly EgressAddressRecord[];
  try {
    addresses = await (params.resolve?.(params.host) ??
      lookup(params.host, { all: true, verbatim: true }));
  } catch (error) {
    return {
      ok: false,
      detail: `unresolved (${error instanceof Error ? error.message : String(error)})`,
    };
  }
  if (addresses.length === 0) return { ok: false, detail: 'no addresses' };
  for (const entry of addresses) {
    if (isBlockedHostLikelyInternal(entry.address)) {
      return { ok: false, detail: `resolves to internal address ${entry.address}` };
    }
  }
  return { ok: true, addresses };
}

/** A domain-form local/private host must never be grantable if it resolves to cloud metadata. */
export async function localHostResolvesToMetadata(params: {
  host: string;
  resolve?: EgressResolver;
}): Promise<boolean> {
  if (params.host === 'localhost' || params.host.endsWith('.localhost')) return false;
  if (isIpLiteralHost(params.host)) return isMetadataLinkLocal(params.host);
  let addresses: readonly EgressAddressRecord[];
  try {
    addresses = await (params.resolve?.(params.host) ??
      lookup(params.host, { all: true, verbatim: true }));
  } catch {
    return false;
  }
  return addresses.some((entry) => isMetadataLinkLocal(entry.address));
}

/** The three protection tiers of the SSRF matrix (Spec §3). */
export type EgressTier = 'D' | 'L' | 'R';

/** The protection tier an egress mode gets (Spec §3). */
export function egressTierFor(params: { mode: EgressMode; remoteDns?: boolean }): EgressTier {
  if (params.mode === 'direct') return 'D';
  return params.remoteDns === true ? 'R' : 'L';
}

export interface EgressGuardParams {
  /** The URL about to be navigated / requested. */
  url: string;
  /** Session egress mode; `direct` is today's behaviour. */
  mode: EgressMode;
  /** True when the resolved node is a remote-DNS third-party proxy (tier R). */
  remoteDns?: boolean;
  /** `selfhost` allows an operator grant for local targets; `cloud` never does. */
  localNetworkMode: BrowserLocalNetworkMode;
  /** Host-side infrastructure ports hard-blocked for internal / host-interface targets. */
  portBlacklist?: readonly number[];
  /** Non-loopback host interface addresses (`os.networkInterfaces()`). */
  hostInterfaceIps?: readonly string[];
  resolve?: EgressResolver;
}

/**
 * A denial. `targetClass` is the *effective* class after the relay-mode upgrade, so a caller
 * (or the SSRF matrix test) can assert "local_private became a hard block" directly.
 */
export interface EgressDenied {
  allowed: false;
  reason: 'invalid_url' | 'forbidden_protocol' | 'blocked_host';
  targetClass: 'public' | 'local_private' | 'hard_block';
  tier: EgressTier;
  message: string;
}

export interface EgressAllowed {
  allowed: true;
  tier: EgressTier;
  /** `local_private` here means a grant is still needed in `selfhost` direct mode. */
  targetClass: 'public' | 'local_private';
  host: string;
  port: number;
  /** True when the control plane must resolve and check every IP before dialling. */
  verifyDns: boolean;
  /** True when the caller should run the operator-grant flow (never in relay mode). */
  requestLocalAccess: boolean;
  /** True when the in-container loopback TCP relay may be used (direct mode only). */
  relayAllowed: boolean;
}

export type EgressGuardVerdict = EgressDenied | EgressAllowed;

/**
 * The single classification entry point for one URL, ordered exactly as the provider has always
 * ordered it so `direct` mode stays byte-compatible with the pre-Issue-57 behaviour:
 *
 * 1. URL validity         -> `invalid_url`
 * 2. protocol             -> `forbidden_protocol` (http/https only)
 * 3. hard blocks          -> `blocked_host` (metadata, internal service name, infrastructure port)
 * 4. local_private        -> relay: `blocked_host` upgrade; direct: hand back for the grant flow
 * 5. public               -> tier D/L: resolve and verify every IP; tier R: lexical only
 *
 * The per-step domain scope is enforced by the caller after this returns, because a subresource
 * and a document are scoped differently (only a document navigates to a new origin).
 */
export async function guardEgressTarget(params: EgressGuardParams): Promise<EgressGuardVerdict> {
  const tier = egressTierFor({ mode: params.mode, ...(params.remoteDns === undefined ? {} : { remoteDns: params.remoteDns }) });
  let parsed: URL;
  try {
    parsed = new URL(params.url);
  } catch {
    return {
      allowed: false,
      reason: 'invalid_url',
      targetClass: 'hard_block',
      tier,
      message: `无法解析网址：${params.url}`,
    };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return {
      allowed: false,
      reason: 'forbidden_protocol',
      targetClass: 'hard_block',
      tier,
      message: `禁止访问该协议（仅允许 http/https）：${params.url}`,
    };
  }
  const host = normalizeHostname(parsed.hostname);
  const port = parsed.port === '' ? (parsed.protocol === 'https:' ? 443 : 80) : Number(parsed.port);

  const preClass = classifyBrowserTarget({
    url: params.url,
    mode: params.localNetworkMode,
    ...(params.portBlacklist === undefined ? {} : { portBlacklist: params.portBlacklist }),
    ...(params.hostInterfaceIps === undefined ? {} : { hostInterfaceIps: params.hostInterfaceIps }),
  });
  if (preClass === 'hard_block') {
    return {
      allowed: false,
      reason: 'blocked_host',
      targetClass: 'hard_block',
      tier,
      message: `禁止访问该地址：${params.url}（属于禁止访问的协议、云元数据、内部服务名或本机基础设施端口，不可放行）`,
    };
  }

  if (preClass === 'local_private') {
    if (params.mode !== 'direct') {
      // Spec §3 ban 1: a proxied session may never reach the host, the LAN or container
      // loopback, and no operator grant can override it.
      return {
        allowed: false,
        reason: 'blocked_host',
        targetClass: 'hard_block',
        tier,
        message: `禁止访问本机或局域网地址：${params.url}（代理出口模式下本机/内网目标一律硬拦截，不可放行）`,
      };
    }
    if (params.localNetworkMode === 'cloud') {
      return {
        allowed: false,
        reason: 'blocked_host',
        targetClass: 'hard_block',
        tier,
        message: `禁止访问本机或局域网地址：${params.url}（云模式下本机/内网目标一律硬拦截，不可放行）`,
      };
    }
    if (await localHostResolvesToMetadata({ host, ...(params.resolve === undefined ? {} : { resolve: params.resolve }) })) {
      return {
        allowed: false,
        reason: 'blocked_host',
        targetClass: 'hard_block',
        tier,
        message: `禁止访问该地址：${host}（解析到云元数据地址，安全策略硬阻断）`,
      };
    }
    return {
      allowed: true,
      tier,
      targetClass: 'local_private',
      host,
      port,
      verifyDns: false,
      requestLocalAccess: true,
      // Spec §3 ban 2: the loopback relay exists only for `direct` sessions.
      relayAllowed: params.mode === 'direct',
    };
  }

  // The DNS rebinding check runs here so a public name that resolves into a private range is
  // always reported as blocked_host before the caller considers an operator scope. Tier R
  // deliberately skips it: a remote-DNS proxy resolves the name itself, which is exactly the
  // state the UI and the pre-run check disclose to the operator.
  const verifyDns = tier !== 'R';
  if (verifyDns) {
    const resolved = await resolveAndCheckHost({
      host,
      ...(params.resolve === undefined ? {} : { resolve: params.resolve }),
    });
    if (!resolved.ok) {
      return {
        allowed: false,
        reason: 'blocked_host',
        targetClass: 'hard_block',
        tier,
        message: `禁止访问该地址：${host}（解析到内网地址，${resolved.detail}）`,
      };
    }
  }
  return {
    allowed: true,
    tier,
    targetClass: 'public',
    host,
    port,
    verifyDns,
    requestLocalAccess: false,
    relayAllowed: params.mode === 'direct',
  };
}

/**
 * Enforce the per-step domain scope (the provider's existing `allowedDomains` rule).
 *
 * Kept separate from {@link guardEgressTarget} because a document and a subresource are scoped
 * differently: only a document navigates to a new origin. The guard's ordering still holds —
 * this runs after the hard block / DNS check, exactly as before Issue #57.
 */
export function egressWithinDomainScope(
  host: string,
  allowedDomains: readonly string[],
): boolean {
  if (allowedDomains.length === 0) return true;
  return matchesAllowedDomain(host, allowedDomains);
}