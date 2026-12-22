/**
 * The control-plane egress relay (Issue #57 M3a, Technical Spec §1 §2 §3).
 *
 * Every browser session that uses a proxy gets one SOCKS5 server inside its container, bound to
 * `127.0.0.1` and holding no credential at all. Each CONNECT it accepts opens one plain TCP
 * connection here, writes `EGRESS <token> <host> <port>\n` (see `egress-protocol.ts`) and then
 * pipes bytes. This module is the single place that decides what happens next:
 *
 * 1. the token is checked against the per-session registration (constant-time) — an unknown or
 *    rotated token is refused before any policy is even looked at;
 * 2. the session's frozen policy snapshot is resolved per hostname with the same `selectEgress`
 *    the settings UI and the pre-run check use, so there is never a second routing engine;
 * 3. `direct` selections dial here (class D): the control plane resolves the name, refuses it if
 *    *any* record is internal, and connects to the checked IP so DNS cannot rebind between the
 *    check and the dial;
 * 4. `node` / `pool` selections go to the {@link EgressDialer} — the seam M3b fills with the six
 *    native protocols. Its default implementation refuses with a Chinese error, so a proxied
 *    session can never silently fall back to a direct dial (Spec §2 `fail_closed`).
 *
 * What is deliberately absent: no `0.0.0.0` bind (the listener is host loopback plus the host's
 * own interface addresses), no credential in any log line, and no PAC file — per-domain routing
 * happens here, per CONNECT, without restarting Chromium.
 */
import { timingSafeEqual } from 'node:crypto';
import net from 'node:net';
import type {
  ProxyEgressSelection,
  ProxyEgressSource,
  ProxyNodeCredential,
  ProxyProtocol,
  ProxyRuleView,
  SelectEgressInput,
} from '@secondloop/core';
import { isBlockedHostLikelyInternal, normalizeHostname, selectEgress } from '@secondloop/core';
import {
  EGRESS_DEFAULT_RELAY_PORT,
  EGRESS_HANDSHAKE_MAX_BYTES,
  parseEgressHandshake,
  type EgressHandshake,
} from './egress-protocol.js';
import {
  egressTierFor,
  egressWithinDomainScope,
  isMetadataLinkLocal,
  resolveAndCheckHost,
  type EgressAddressRecord,
  type EgressResolver,
  type EgressTier,
} from './egress-guard.js';

/**
 * The frozen policy one session's token is bound to.
 *
 * `routing` is the whole decision input (`defaultEgress` + site rules), not a pre-computed
 * choice, because the relay decides per CONNECT: the same Chromium session may load
 * `douyin.com` through a pool and a static asset host directly.
 */
export interface EgressSessionPolicy {
  sessionId: string;
  workspaceId: string;
  /** Site rules plus the session's own egress as the default. */
  routing: SelectEgressInput;
  /** Sticky subject (device-trust / account key) for a pool selection. */
  subjectKey?: string;
  /**
   * When non-empty, every CONNECT target must match this domain scope (`matchesAllowedDomain`
   * semantics). Empty / absent means public-open (the default; production profile allowlists
   * are carried here when a step has one).
   */
  allowedDomains?: readonly string[];
  /**
   * True when the selected destination resolves DNS at the remote proxy (class R).
   *
   * Per session in M3a (it is the claim's `remoteDns`); M3b narrows it to the node row that
   * `selectEgress` actually picked.
   */
  remoteDns: boolean;
  /**
   * Optional per-route remote-DNS resolver. When supplied, event `remoteDns`/`tier` are taken
   * from the node/pool member that `selectEgress` actually picked rather than the session flag.
   * Returning `undefined` falls back to {@link EgressSessionPolicy.remoteDns}.
   */
  remoteDnsFor?: (selection: ProxyEgressSelection) => boolean | undefined;
}

/** One upstream dial request handed to a protocol dialer (M3b). */
export interface EgressDialRequest {
  sessionId: string;
  /** The node / pool selection `selectEgress` produced for this hostname. */
  selection: ProxyEgressSelection;
  host: string;
  port: number;
  /** Sticky subject for a pool selection (device-trust / account key). */
  subjectKey?: string;
  /** True when the node resolves DNS remotely; the dialer must not pre-resolve (class R). */
  remoteDns: boolean;
  /** Aborted when the client goes away mid-handshake. */
  signal: AbortSignal;
}

export interface EgressDialResult {
  /** Connected upstream socket; the relay pipes it to the container from here. */
  socket: net.Socket;
  /** True when the concrete node the dialer used resolves DNS remotely (actual class). */
  remoteDns?: boolean;
  /**
   * IPs the dialer itself resolved (class L). The relay re-checks every one of them before it
   * pipes a byte, so a tunnel that resolves locally cannot smuggle the connection into the
   * host's own network. Absent for a class R (remote-DNS) node.
   */
  resolvedIps?: readonly string[];
}

/**
 * The closed set of stages a connectivity probe can settle on (mirrors the core
 * `ProxyTestResult.stage` contract from M1; kept here until `packages/core` exports the union).
 */
export type EgressProbeStage =
  | 'ok'
  | 'dns'
  | 'tcp_connect'
  | 'tls'
  | 'auth'
  | 'proxy_handshake'
  | 'probe_http'
  | 'timeout'
  | 'error';

/**
 * One connectivity probe through the same dial path a real CONNECT uses (Spec §1).
 *
 * Field-for-field the same shape as the proxy store's narrow `ProxyProbeRequest`, so the
 * control plane adapts the two with `probe: (request) => egressDialer.testNode(request)` and
 * there is exactly one protocol implementation in the tree.
 */
export interface EgressProbeRequest {
  /** The node being probed (for the result row / logs). */
  nodeId?: string;
  protocol: ProxyProtocol;
  host: string;
  port: number;
  /** Decrypted node material, in memory only; never logged, never returned. */
  credential?: ProxyNodeCredential;
  /** True when the node resolves DNS at the remote proxy (class R). */
  remoteDns: boolean;
  /** Probe URL; the store defaults it to `https://www.gstatic.com/generate_204`. */
  probeUrl?: string;
  /** Per-probe budget in ms. */
  timeoutMs?: number;
}

export interface EgressProbeResult {
  ok: boolean;
  latencyMs: number | null;
  stage: EgressProbeStage;
  /**
   * Operator-facing Chinese reason when `ok` is false. Must be mapped from an error code or
   * already scrubbed: a raw `user:pass@host` exception must never reach a stored row or the UI.
   */
  message?: string;
}

/**
 * The protocol dial seam M3b implements (HTTP/CONNECT, HTTPS, SOCKS5, SOCKS5+TLS, Trojan,
 * Shadowsocks-AEAD, plus the optional non-GPL sidecars).
 */
export interface EgressDialer {
  dial(request: EgressDialRequest): Promise<EgressDialResult>;
  /**
   * Probe one node through the same dial path (Spec §1 "连通性测试复用同一拨号通路").
   *
   * The single probe seam: the proxy store's `ProxyProbeDialer.probe` is adapted to this method
   * in `deps.ts`, so a second protocol implementation never appears.
   */
  testNode(request: EgressProbeRequest): Promise<EgressProbeResult>;
}

/** Operator-facing reason a proxied session cannot dial (never includes a credential). */
export const EGRESS_DIALER_UNIMPLEMENTED_MESSAGE =
  '代理协议拨号尚未实现（Issue #57 M3b），当前无法通过代理节点或代理池出网；如需本机直连请把出口改为「本机直连」';

/**
 * The default dialer: refuses every node / pool selection.
 *
 * Fail closed on purpose. Returning a direct socket here would make a proxied run leak the
 * machine's real egress IP, which the security red line forbids (Spec §2).
 */
export function createUnimplementedEgressDialer(): EgressDialer {
  return {
    async dial(): Promise<EgressDialResult> {
      throw new Error(EGRESS_DIALER_UNIMPLEMENTED_MESSAGE);
    },
    async testNode(): Promise<EgressProbeResult> {
      return {
        ok: false,
        latencyMs: null,
        stage: 'error',
        message: EGRESS_DIALER_UNIMPLEMENTED_MESSAGE,
      };
    },
  };
}

/** One relay decision, for logs / metrics / tests. Never carries a credential or a URL body. */
export interface EgressRelayEvent {
  type: 'authorized' | 'rejected' | 'direct' | 'dialed' | 'failed' | 'closed';
  sessionId?: string;
  host?: string;
  port?: number;
  /** `direct` | `node` | `pool`. */
  selection?: 'direct' | 'node' | 'pool';
  /**
   * Why `selectEgress` decided that (M1's `ProxyEgressSource`). `domain_rule` is the only value
   * that means "this site is explicitly bound to a proxy"; the remote-DNS disclosure and the
   * `proxy_identity_changed` event key off it, never off `ruleId !== null`.
   */
  source?: ProxyEgressSource;
  /** True when the routed node resolves DNS at the remote proxy (class R). */
  remoteDns?: boolean;
  /** Effective SSRF tier of this decision: `D` direct, `L` locally checked, `R` remote DNS. */
  tier?: EgressTier;
  reason?: string;
}

/**
 * Format one relay event as the single `[egress] …` log line.
 *
 * The line carries only non-secret routing facts: the decision, the session id, the host:port,
 * the chosen route (`via`), why it was chosen (`source`), the effective SSRF `tier`, whether the
 * node resolves DNS remotely (`remoteDns`), and a reason on rejection/failure. It never carries a
 * credential, a sticky subject key, or a vault pointer — those never live on `EgressRelayEvent`
 * in the first place, and this formatter prints only the fields enumerated here.
 *
 * Kept pure and exported so the log format is unit-testable without a socket or a browser, and so
 * the control plane (which owns the `console.log` sink) shares one definition with the tests.
 *
 * @param event - the relay decision to render.
 * @returns the `[egress] <type> …` line, fields in a stable order.
 */
export function formatEgressEventLine(event: EgressRelayEvent): string {
  let line = `[egress] ${event.type}`;
  if (event.sessionId !== undefined) line += ` session=${event.sessionId}`;
  if (event.host !== undefined) line += ` ${event.host}:${String(event.port ?? 0)}`;
  if (event.selection !== undefined) line += ` via=${event.selection}`;
  if (event.source !== undefined) line += ` source=${event.source}`;
  if (event.tier !== undefined) line += ` tier=${event.tier}`;
  if (event.remoteDns !== undefined) line += ` remoteDns=${String(event.remoteDns)}`;
  if (event.reason !== undefined) line += ` reason=${event.reason}`;
  return line;
}

export interface EgressRelayOptions {
  /** Port the container dials (`SECONDLOOP_EGRESS_RELAY_PORT`, default 3111). */
  port?: number;
  /**
   * Addresses to listen on. The caller passes loopback plus the host's own interface addresses;
   * `0.0.0.0` is never used, and an address that cannot be bound is skipped with a log line.
   */
  bindAddresses?: readonly string[];
  /** Injected resolver (tests). Defaults to `node:dns/promises` `lookup`. */
  resolve?: EgressResolver;
  /** Protocol dialer for node / pool selections. Defaults to the fail-closed stub. */
  dialer?: EgressDialer;
  /**
   * Infrastructure ports a relay CONNECT may never target (control-plane, relay itself, DB,
   * CDP …). Enforced for every selection kind, before `dialDirect` / `dialThroughNode`.
   */
  blockedPorts?: readonly number[];
  /**
   * Host's own non-loopback interface IPs. A CONNECT naming one of them is refused before any
   * dial, so a proxied session cannot probe services bound to the host's LAN/public address.
   */
  hostInterfaceIps?: readonly string[];
  /** First-line deadline, in ms (default 5000). */
  handshakeTimeoutMs?: number;
  /** Per-address connect budget for a class D dial (default 10 000 ms). */
  connectTimeoutMs?: number;
  /**
   * Connect implementation for a class D dial, given the address the SSRF check approved.
   *
   * Injectable only so the unit test can prove the pipe against a loopback echo server without
   * depending on outbound internet; production never sets it, so the dial always lands on a
   * checked address.
   */
  connect?: (address: string, port: number) => Promise<net.Socket>;
  /** Relay-side log sink; the control plane prints these. */
  onEvent?: (event: EgressRelayEvent) => void;
}

export interface EgressRelay {
  readonly port: number;
  /** Bind every configured address. Idempotent; callers may await it per session. */
  ensureListening(): Promise<void>;
  /**
   * Authorise one session token. The policy snapshot decides every CONNECT of that session.
   * Returns the unregister function so a teardown path reads like `revokeRelays`.
   */
  registerSession(params: {
    sessionId: string;
    token: string;
    policy: EgressSessionPolicy;
  }): () => void;
  unregisterSession(token: string): void;
  /** Number of sessions currently authorised (tests / diagnostics). */
  activeSessionCount(): number;
  /** Addresses actually bound (diagnostics / tests). */
  boundAddresses(): string[];
  /** The port actually listening (0 before `ensureListening`); `port` may have been `0`. */
  listeningPort(): number;
  close(): Promise<void>;
}

interface RegisteredSession {
  sessionId: string;
  token: string;
  policy: EgressSessionPolicy;
  tokenBytes: Buffer;
}

export function createEgressRelay(options: EgressRelayOptions = {}): EgressRelay {
  const port = options.port ?? EGRESS_DEFAULT_RELAY_PORT;
  const bindAddresses = [...new Set(options.bindAddresses ?? ['127.0.0.1'])].filter(
    (address) => address !== '',
  );
  for (const address of bindAddresses) {
    if (isWildcardBindAddress(address)) {
      throw new Error(`egress relay refuses wildcard bind address: ${address}`);
    }
  }
  const blockedPorts = new Set<number>(options.blockedPorts ?? []);
  const hostInterfaceIps = new Set<string>(
    (options.hostInterfaceIps ?? [])
      .map((entry) => normalizeHostname(entry))
      .filter((entry) => entry !== ''),
  );
  const handshakeTimeoutMs = options.handshakeTimeoutMs ?? 5_000;
  const connectTimeoutMs = options.connectTimeoutMs ?? 10_000;
  const dialer = options.dialer ?? createUnimplementedEgressDialer();
  const resolve = options.resolve;
  const emit = (event: EgressRelayEvent): void => {
    try {
      options.onEvent?.(event);
    } catch {
      // Observability must never break a connection.
    }
  };

  const sessions = new Map<string, RegisteredSession>();
  /** Active tunnel sockets per session token, so revoking a session cuts its live tunnels. */
  const sessionSockets = new Map<string, Set<net.Socket>>();
  const servers: net.Server[] = [];
  const sockets = new Set<net.Socket>();
  const bound: string[] = [];
  let boundPort = 0;
  let listening: Promise<void> | undefined;
  let closed = false;

  /**
   * Constant-time token lookup.
   *
   * Compares against every registered token instead of stopping at the first hit, so the reply
   * time does not reveal which session a guessed token belongs to. Length is not treated as
   * secret (the token is a fixed 32-char base64url value either way).
   */
  function matchSession(candidate: string): RegisteredSession | undefined {
    const given = Buffer.from(candidate, 'utf8');
    let found: RegisteredSession | undefined;
    for (const entry of sessions.values()) {
      const equal =
        given.length === entry.tokenBytes.length && timingSafeEqual(given, entry.tokenBytes);
      if (equal) found = entry;
    }
    return found;
  }

  function track(socket: net.Socket): void {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    socket.on('error', () => {
      try {
        socket.destroy();
      } catch {
        // already gone
      }
    });
  }

  function trackSessionSocket(token: string, socket: net.Socket): void {
    let set = sessionSockets.get(token);
    if (set === undefined) {
      set = new Set();
      sessionSockets.set(token, set);
    }
    set.add(socket);
    socket.once('close', () => {
      const current = sessionSockets.get(token);
      if (current === undefined) return;
      current.delete(socket);
      if (current.size === 0) sessionSockets.delete(token);
    });
  }

  function destroySessionSockets(token: string): void {
    const set = sessionSockets.get(token);
    if (set === undefined) return;
    sessionSockets.delete(token);
    for (const socket of set) {
      try {
        socket.destroy();
      } catch {
        // already gone
      }
    }
    set.clear();
  }

  /**
   * Lexical SSRF / port / domain gate for every CONNECT target, applied before either dial path.
   * `parseEgressHandshake` already rejected non-canonical IPv4 spellings; this closes the rest of
   * the bypass space (internal names, metadata, host NICs, infrastructure ports, domain scope).
   */
  /** SSRF tier + remote-DNS disclosure for this routed selection, stamped on relay events. */
  function routeFlagsFor(
    policy: EgressSessionPolicy,
    selection: ProxyEgressSelection,
    actualRemoteDns?: boolean,
  ): { remoteDns: boolean; tier: EgressTier; source: ProxyEgressSource } {
    if (selection.kind === 'direct') return { remoteDns: false, tier: 'D', source: selection.source };
    const remoteDns =
      actualRemoteDns ?? policy.remoteDnsFor?.(selection) ?? policy.remoteDns === true;
    return { remoteDns, tier: egressTierFor({ mode: 'relay', remoteDns }), source: selection.source };
  }

  function targetRejectionReason(
    policy: EgressSessionPolicy,
    host: string,
    targetPort: number,
  ): string | undefined {
    const normalized = normalizeHostname(host);
    const internalTarget =
      isBlockedHostLikelyInternal(host) ||
      isMetadataLinkLocal(host) ||
      hostInterfaceIps.has(normalized);
    // The infrastructure port blacklist is only meaningful for a target that reaches this host
    // (loopback/private/host NIC). A public site on :3000 stays reachable, matching the browser
    // navigation classifier (`classifyNavigationTarget`).
    if (internalTarget) {
      if (blockedPorts.has(targetPort)) return `port ${String(targetPort)} is blocked`;
      if (hostInterfaceIps.has(normalized)) return `host ${host} is a host interface address`;
      if (isMetadataLinkLocal(host)) return `host ${host} is metadata/link-local`;
      return `host ${host} is internal`;
    }
    const allowed = policy.allowedDomains;
    if (
      allowed !== undefined &&
      allowed.length > 0 &&
      !egressWithinDomainScope(normalized, allowed)
    ) {
      return `host ${host} is outside the allowed domain scope`;
    }
    return undefined;
  }

  function pipe(client: net.Socket, upstream: net.Socket): void {
    const closeBoth = (): void => {
      client.destroy();
      upstream.destroy();
    };
    // Half-close is forwarded, never turned into a reset: a client that writes a request and
    // shuts its write side down (curl -T, an HTTP/1.0-ish client) must still read the response.
    client.on('end', () => upstream.end());
    upstream.on('end', () => client.end());
    client.on('close', () => upstream.destroy());
    upstream.on('close', () => client.destroy());
    client.on('error', closeBoth);
    upstream.on('error', closeBoth);
    client.pipe(upstream);
    upstream.pipe(client);
  }

  /** Connect to the first address that answers, with one shared budget. */
  async function connectFirst(
    addresses: readonly string[],
    targetPort: number,
  ): Promise<net.Socket> {
    const deadline = Date.now() + connectTimeoutMs;
    let lastError: Error | undefined;
    for (const address of addresses) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      try {
        return await new Promise<net.Socket>((resolveConnect, rejectConnect) => {
          const socket = net.connect({ host: address, port: targetPort, allowHalfOpen: true });
          const timer = setTimeout(() => {
            socket.destroy();
            rejectConnect(new Error(`connect timed out to ${address}:${String(targetPort)}`));
          }, remaining);
          socket.once('connect', () => {
            clearTimeout(timer);
            resolveConnect(socket);
          });
          socket.once('error', (error) => {
            clearTimeout(timer);
            rejectConnect(error);
          });
        });
      } catch (error) {
        lastError = error instanceof Error ? error : new Error(String(error));
      }
    }
    throw lastError ?? new Error('no address to connect');
  }

  /**
   * Class D: dial the public internet from the control plane itself.
   *
   * The resolved IP is what gets connected, never the name, so the check and the dial see the
   * same address (a rebind between them would otherwise re-open the hole the check closes).
   */
  async function dialDirect(
    session: RegisteredSession,
    host: string,
    targetPort: number,
  ): Promise<net.Socket | undefined> {
    const resolved = await resolveAndCheckHost({
      host,
      ...(resolve === undefined ? {} : { resolve }),
    });
    if (!resolved.ok) {
      emit({
        type: 'failed',
        sessionId: session.sessionId,
        host,
        port: targetPort,
        selection: 'direct',
        remoteDns: false,
        tier: 'D',
        reason: resolved.detail,
      });
      return undefined;
    }
    const addresses = preferIpv4(resolved.addresses);
    for (const entry of addresses) {
      if (hostInterfaceIps.has(normalizeHostname(entry.address))) {
        emit({
          type: 'failed',
          sessionId: session.sessionId,
          host,
          port: targetPort,
          selection: 'direct',
          remoteDns: false,
          tier: 'D',
          reason: `resolves to a host interface address ${entry.address}`,
        });
        return undefined;
      }
    }
    let upstream: net.Socket;
    try {
      upstream =
        options.connect !== undefined
          ? await options.connect(addresses[0]?.address ?? host, targetPort)
          : await connectFirst(
              addresses.map((entry) => entry.address),
              targetPort,
            );
    } catch (error) {
      emit({
        type: 'failed',
        sessionId: session.sessionId,
        host,
        port: targetPort,
        selection: 'direct',
        remoteDns: false,
        tier: 'D',
        reason: error instanceof Error ? error.message : String(error),
      });
      return undefined;
    }
    track(upstream);
    trackSessionSocket(session.token, upstream);
    if (sessions.get(session.token) !== session) {
      // The session was unregistered while the lookup/dial was in flight; never leave its socket
      // untracked (a teardown would otherwise miss and leak it).
      upstream.destroy();
      return undefined;
    }
    emit({
      type: 'direct',
      sessionId: session.sessionId,
      host,
      port: targetPort,
      selection: 'direct',
      remoteDns: false,
      tier: 'D',
    });
    return upstream;
  }

  /** Node / pool: hand the dial to M3b's protocol implementation. */
  async function dialThroughNode(
    session: RegisteredSession,
    selection: ProxyEgressSelection,
    host: string,
    targetPort: number,
    client: net.Socket,
  ): Promise<net.Socket | undefined> {
    const controller = new AbortController();
    client.once('close', () => controller.abort());
    let result: EgressDialResult;
    try {
      result = await dialer.dial({
        sessionId: session.sessionId,
        selection,
        host,
        port: targetPort,
        ...(session.policy.subjectKey === undefined
          ? {}
          : { subjectKey: session.policy.subjectKey }),
        remoteDns: session.policy.remoteDns,
        signal: controller.signal,
      });
    } catch (error) {
      emit({
        type: 'failed',
        sessionId: session.sessionId,
        host,
        port: targetPort,
        selection: selection.kind,
        ...routeFlagsFor(session.policy, selection),
        reason: error instanceof Error ? error.message : String(error),
      });
      return undefined;
    }
    // Class L re-check: whatever the dialer resolved must still be a public address.
    for (const address of result.resolvedIps ?? []) {
      if (
        isBlockedHostLikelyInternal(address) ||
        isMetadataLinkLocal(address) ||
        hostInterfaceIps.has(normalizeHostname(address))
      ) {
        result.socket.destroy();
        emit({
          type: 'failed',
          sessionId: session.sessionId,
          host,
          port: targetPort,
          selection: selection.kind,
          ...routeFlagsFor(session.policy, selection),
          reason: `dialer resolved an internal address ${address}`,
        });
        return undefined;
      }
    }
    track(result.socket);
    trackSessionSocket(session.token, result.socket);
    if (sessions.get(session.token) !== session) {
      result.socket.destroy();
      return undefined;
    }
    emit({
      type: 'dialed',
      sessionId: session.sessionId,
      host,
      port: targetPort,
      selection: selection.kind,
      ...routeFlagsFor(session.policy, selection, result.remoteDns),
    });
    return result.socket;
  }

  async function handleLine(
    session: RegisteredSession,
    parsed: EgressHandshake,
    pending: Buffer,
    client: net.Socket,
  ): Promise<void> {
    const { host, port: targetPort } = parsed;
    const selection = selectEgress(session.policy.routing, { domain: host });
    const routeFlags = routeFlagsFor(session.policy, selection);
    const rejection = targetRejectionReason(session.policy, host, targetPort);
    if (rejection !== undefined) {
      emit({
        type: 'rejected',
        sessionId: session.sessionId,
        host,
        port: targetPort,
        selection: selection.kind,
        ...routeFlags,
        reason: rejection,
      });
      client.destroy();
      return;
    }
    emit({
      type: 'authorized',
      sessionId: session.sessionId,
      host,
      port: targetPort,
      selection: selection.kind,
      ...routeFlags,
    });
    const upstream =
      selection.kind === 'direct'
        ? await dialDirect(session, host, targetPort)
        : await dialThroughNode(session, selection, host, targetPort, client);
    if (upstream === undefined) {
      client.destroy();
      return;
    }
    // Bytes that arrived behind the handshake belong to the client->upstream direction (the TLS
    // ClientHello of an https:// CONNECT is the common case), so they are written to the
    // upstream before the pipe starts rather than unshifted back onto a paused socket.
    if (pending.length > 0) upstream.write(pending);
    pipe(client, upstream);
    client.resume();
  }

  function handleConnection(client: net.Socket): void {
    track(client);
    client.setNoDelay(true);
    if (closed) {
      client.destroy();
      return;
    }
    // `latin1` keeps one character per received byte, so the byte offset of the first `\n` is
    // also a valid offset into the pending buffer handed on to the pipe.
    let buffer = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      emit({ type: 'rejected', reason: 'handshake timeout' });
      client.destroy();
    }, handshakeTimeoutMs);
    timer.unref?.();

    const settle = (): void => {
      settled = true;
      clearTimeout(timer);
      client.removeListener('data', onData);
      // Pause before anyone awaits a DNS lookup, so bytes that arrive behind the handshake wait
      // in the socket's own queue instead of being dropped.
      client.pause();
    };

    const onData = (chunk: Buffer): void => {
      if (settled) return;
      buffer += chunk.toString('latin1');
      const newline = buffer.indexOf('\n');
      if (newline < 0) {
        if (buffer.length > EGRESS_HANDSHAKE_MAX_BYTES) {
          settle();
          emit({ type: 'rejected', reason: 'handshake line too long' });
          client.destroy();
        }
        return;
      }
      const line = buffer.slice(0, newline + 1);
      const pending = Buffer.from(buffer.slice(newline + 1), 'latin1');
      settle();
      // Parse first so "malformed line" and "unknown token" stay distinguishable in the log;
      // neither message ever echoes the line (it carries a token).
      const parsed = parseEgressHandshake(line);
      if (!parsed.ok) {
        emit({ type: 'rejected', reason: `malformed handshake (${parsed.reason})` });
        client.destroy();
        return;
      }
      const entry = matchSession(parsed.value.token);
      if (entry === undefined) {
        emit({ type: 'rejected', reason: 'unknown token' });
        client.destroy();
        return;
      }
      trackSessionSocket(entry.token, client);
      void handleLine(entry, parsed.value, pending, client).catch(() => client.destroy());
    };
    client.on('data', onData);
  }

  async function bindOne(address: string): Promise<void> {
    // `allowHalfOpen` so a forwarded FIN reaches the upstream instead of tearing it down.
    const server = net.createServer({ allowHalfOpen: true }, handleConnection);
    await new Promise<void>((resolveListen, rejectListen) => {
      const onError = (error: Error): void => {
        server.removeListener('listening', onListening);
        rejectListen(error);
      };
      const onListening = (): void => {
        server.removeListener('error', onError);
        resolveListen();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen({ host: address, port, exclusive: true });
    });
    server.on('error', (error) => emit({ type: 'failed', reason: `listener: ${error.message}` }));
    const actualPort = (server.address() as net.AddressInfo | null)?.port ?? port;
    if (bound.length === 0) boundPort = actualPort;
    servers.push(server);
    bound.push(address);
  }

  return {
    port,

    ensureListening(): Promise<void> {
      listening ??= (async () => {
        for (const address of bindAddresses) {
          try {
            await bindOne(address);
          } catch (error) {
            // A host interface address can disappear (VPN flap, DHCP lease) — that is one
            // address fewer, not a dead relay, and `127.0.0.1` still covers OrbStack/Desktop.
            emit({
              type: 'failed',
              reason: `cannot listen on ${address}:${String(port)} (${error instanceof Error ? error.message : String(error)})`,
            });
          }
        }
        if (bound.length === 0) {
          throw new Error(`egress relay could not listen on any of ${bindAddresses.join(', ')}`);
        }
      })();
      return listening;
    },

    registerSession({ sessionId, token, policy }): () => void {
      if (token === '') throw new Error('egress relay requires a non-empty session token');
      sessions.set(token, {
        sessionId,
        token,
        policy,
        tokenBytes: Buffer.from(token, 'utf8'),
      });
      return () => {
        sessions.delete(token);
        destroySessionSockets(token);
      };
    },

    unregisterSession(token: string): void {
      sessions.delete(token);
      destroySessionSockets(token);
    },

    activeSessionCount(): number {
      return sessions.size;
    },

    boundAddresses(): string[] {
      return [...bound];
    },

    listeningPort(): number {
      return boundPort;
    },

    async close(): Promise<void> {
      closed = true;
      sessions.clear();
      for (const token of [...sessionSockets.keys()]) destroySessionSockets(token);
      for (const socket of sockets) {
        try {
          socket.destroy();
        } catch {
          // already gone
        }
      }
      sockets.clear();
      await Promise.all(
        servers.map(
          (server) =>
            new Promise<void>((resolveClose) => {
              try {
                server.close(() => resolveClose());
              } catch {
                resolveClose();
              }
            }),
        ),
      );
      servers.length = 0;
      bound.length = 0;
      boundPort = 0;
      listening = undefined;
      emit({ type: 'closed' });
    },
  };
}

/** True for any wildcard bind address, including non-canonical IPv6 spellings. */
function isWildcardBindAddress(address: string): boolean {
  const bare = address.trim().toLowerCase().replace(/^\[/u, '').replace(/\]$/u, '');
  if (bare === '0.0.0.0') return true;
  if (!bare.includes(':') || !net.isIPv6(bare)) return false;
  const halves = bare.split('::');
  if (halves.length > 2) return false;
  const head = (halves[0] ?? '') === '' ? [] : (halves[0] as string).split(':');
  const tail = halves.length === 2 && (halves[1] ?? '') !== '' ? (halves[1] as string).split(':') : [];
  return [...head, ...tail].every((group) => /^0{1,4}$/u.test(group));
}

/** IPv4 first: a dead AAAA record must not cost the dial its whole budget. */
function preferIpv4(addresses: readonly EgressAddressRecord[]): EgressAddressRecord[] {
  return [...addresses.filter((entry) => entry.family === 4), ...addresses.filter((entry) => entry.family !== 4)];
}

/** The routing snapshot for one session, from the session's own egress plus the workspace rules. */
export function routingForSession(params: {
  egressKind: 'direct' | 'node' | 'pool';
  targetId?: string;
  rules?: readonly ProxyRuleView[];
}): SelectEgressInput {
  const rules = params.rules ?? [];
  const defaultEgress =
    params.egressKind === 'direct'
      ? { kind: 'direct' as const }
      : {
          kind: params.egressKind,
          ...(params.targetId === undefined ? {} : { targetId: params.targetId }),
        };
  return { defaultEgress, rules };
}