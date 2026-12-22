/**
 * The handshake and policy vocabulary shared by the browser container's SOCKS5 entry and the
 * control-plane egress relay (Issue #57 M3a, Technical Spec §1).
 *
 * One line, then a raw TCP pipe:
 *
 * ```
 * EGRESS <token> <host> <port>\n
 * ```
 *
 * - The container runs an unauthenticated SOCKS5 server on `127.0.0.1` only (Chromium cannot
 *   present credentials), and this line is the *only* thing it says that the relay believes.
 *   The token is the per-session `BROWSER_CDP_TOKEN`, so no second secret exists and no proxy
 *   credential is ever in the container.
 * - The relay answers by authorising the token against a frozen policy snapshot and then
 *   either dialling directly (class D) or through a protocol dialer (class L/R, M3b).
 *
 * No reply line: after the handshake both sides are a byte pipe, so an unsuccessful upstream
 * simply closes and the browser sees the request fail (Spec §1 topology).
 *
 * This module is the single place the byte format and the policy stamp are defined, so the
 * `.mjs` entrypoint (which repeats the format by hand; it cannot import TypeScript) and the
 * relay can be checked against one table-driven test.
 */

/** The handshake magic; anything else on the first line is refused. */
export const EGRESS_HANDSHAKE_MAGIC = 'EGRESS';

/** Longest first line the relay will buffer before refusing the connection. */
export const EGRESS_HANDSHAKE_MAX_BYTES = 512;

/** Default relay port on the control plane (`SECONDLOOP_EGRESS_RELAY_PORT`). */
export const EGRESS_DEFAULT_RELAY_PORT = 3111;

/** Default in-container SOCKS5 port (`BROWSER_EGRESS_PORT`). */
export const EGRESS_DEFAULT_CONTAINER_PORT = 1080;

/**
 * Default name the container dials to reach the control plane.
 *
 * `host.docker.internal` is Docker Desktop / OrbStack built in; on native Linux Docker it
 * only resolves once the container carries `ExtraHosts: ['host.docker.internal:host-gateway']`,
 * which the provider injects whenever a session uses the relay.
 */
export const EGRESS_DEFAULT_RELAY_HOST = 'host.docker.internal';

/** The `ExtraHosts` entry that makes `host.docker.internal` resolve on native Linux Docker. */
export const EGRESS_HOST_GATEWAY_ENTRY = 'host.docker.internal:host-gateway';

export type EgressMode = 'direct' | 'relay';

/** One parsed `EGRESS <token> <host> <port>` line. */
export interface EgressHandshake {
  token: string;
  host: string;
  port: number;
}

export type EgressHandshakeParse =
  | { ok: true; value: EgressHandshake }
  | { ok: false; reason: 'malformed' | 'too_long' | 'bad_port' | 'bad_host' };

/** Hostname / IPv4 literal a CONNECT may name; no port, no whitespace, no IPv6 (Spec §1). */
const HOST_PATTERN = /^[A-Za-z0-9._-]{1,253}$/u;

/**
 * Validate and canonicalize a CONNECT host before it can reach any policy or dialer.
 *
 * Rejects everything a browser or OS would resolve to an IPv4 literal that is not a canonical
 * dotted quad: decimal integers (`2130706433`), hex (`0x7f.1`), octal (`0177.0.0.1`), short
 * forms (`127.1`), leading-zero octets (`127.0.0.01`), out-of-range octets and 5-part forms.
 * Also rejects `@`, whitespace, empty labels (`a..b`, leading/trailing dot) and non-canonical
 * names that `URL` would rewrite. Returns the lowercased canonical host, or `null`.
 */
export function canonicalizeAndValidateHost(rawHost: string): string | null {
  if (typeof rawHost !== 'string') return null;
  const host = rawHost;
  if (host.length === 0 || host.length > 253) return null;
  if (!HOST_PATTERN.test(host)) return null;
  if (host.includes('@')) return null;
  const labels = host.split('.');
  if (labels.some((label) => label === '')) return null;
  const lower = host.toLowerCase();
  const last = labels[labels.length - 1] ?? '';
  // An all-numeric / hex-numeric final label means the OS resolver may treat the whole host as
  // an IPv4 literal; only a canonical dotted quad (`a.b.c.d`, no leading zeros) is accepted.
  const looksNumeric = /^(?:\d+|0x[0-9a-f]+)$/iu.test(last);
  if (looksNumeric) {
    if (!/^(?:\d{1,3}\.){3}\d{1,3}$/u.test(lower)) return null;
    if (labels.some((label) => Number(label) > 255)) return null;
    if (labels.some((label) => label.length > 1 && label.startsWith('0'))) return null;
    return lower;
  }
  let canonical: string;
  try {
    canonical = new URL(`http://${lower}/`).hostname;
  } catch {
    return null;
  }
  if (canonical !== lower) return null;
  return lower;
}

/** `EGRESS <token> <host> <port>\n` — the exact bytes the container writes. */
export function formatEgressHandshake(handshake: EgressHandshake): string {
  return `${EGRESS_HANDSHAKE_MAGIC} ${handshake.token} ${handshake.host} ${String(handshake.port)}\n`;
}

/**
 * Parse the first line the container sends.
 *
 * Strict by design: exactly four space-separated fields, a bounded line length, a numeric port
 * in 1..65535 and a host that is a bare name / IPv4 literal. A malformed line is refused before
 * it can reach the policy lookup, so a hostile client cannot use the parser as an oracle.
 */
export function parseEgressHandshake(line: string): EgressHandshakeParse {
  if (Buffer.byteLength(line, 'utf8') > EGRESS_HANDSHAKE_MAX_BYTES) {
    return { ok: false, reason: 'too_long' };
  }
  const trimmed = line.replace(/\r?\n$/u, '');
  const parts = trimmed.split(' ');
  if (parts.length !== 4 || parts[0] !== EGRESS_HANDSHAKE_MAGIC) {
    return { ok: false, reason: 'malformed' };
  }
  const token = parts[1] ?? '';
  const host = parts[2] ?? '';
  const rawPort = parts[3] ?? '';
  if (token === '') return { ok: false, reason: 'malformed' };
  const canonicalHost = canonicalizeAndValidateHost(host);
  if (canonicalHost === null) return { ok: false, reason: 'bad_host' };
  if (!/^\d{1,5}$/u.test(rawPort)) return { ok: false, reason: 'bad_port' };
  const port = Number(rawPort);
  if (port < 1 || port > 65535) return { ok: false, reason: 'bad_port' };
  return { ok: true, value: { token, host: canonicalHost, port } };
}

/**
 * The egress policy stamp one browser session is created with (Issue #57 M3a).
 *
 * Frozen at step dispatch, carried in the Browser MCP token claims, and handed to the provider
 * as the session's `egress` plus its relay registration. It holds no credential: a node is
 * named by id and the relay resolves it through the vault.
 */
export interface EgressPolicySnapshot {
  /** `direct` keeps today's behaviour; `relay` sends every HTTP(S) CONNECT through the relay. */
  mode: EgressMode;
  /** Relay port the container dials. `0` unless `mode` is `relay`. */
  relayPort: number;
  /** Version of the site-rule snapshot the policy was frozen from (audit / event payloads). */
  ruleSetVersion: string;
  /** Version of the workspace settings snapshot (audit / event payloads). */
  settingsVersion: string;
  /** The route `selectEgress` resolved for this session (the workspace default). */
  kind: 'direct' | 'node' | 'pool';
  /** Node / pool id when `kind` is `node` / `pool`. */
  targetId?: string;
  /** Sticky subject (device-trust / account key) for a pool selection. */
  subjectKey?: string;
  /** True when the selected node resolves DNS at the remote proxy (class R). */
  remoteDns?: boolean;
}