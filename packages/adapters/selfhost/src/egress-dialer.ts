/**
 * The self-hosted egress dialer that fills M3a's `EgressDialer` seam (Issue #57 M3b-1).
 *
 * It maps one relay dial (or one connectivity probe) onto the six native protocol clients
 * (`http`, `https`, `socks5`, `socks5+tls`, `trojan`, `ss`). Two integration facts shape its
 * dependency shape:
 *
 * - M3a's `EgressDialRequest` carries only a `selection` (kind + targetId), not the node row
 *   itself, so the dialer takes a {@link SelfhostEgressDialerOptions.resolveNode} resolver that
 *   returns the node's protocol/host/port plus its already-decrypted credential. The probe seam
 *   (`testNode` / `probe`) receives the node and credential inline, matching M3a's
 *   `EgressProbeRequest`, so it needs no resolver.
 * - A pool selection (`selection.kind === 'pool'`) is resolved by an optional `resolvePool`
 *   sticky picker into a node id plus an optional dynamic-template username override.
 *
 * `vless` / `vmess` / `ss2022` / `hysteria2` are not native: they are served by the optional
 * non-GPL sidecar manager (M3b-2). When no manager is configured, or the sidecar is unavailable,
 * the dial fails closed with the fixed Chinese prefix `外置隧道核心未就绪：` so the relay never
 * silently dials direct.
 */
import { registrableDomain, type ProxyNodeCredential, type ProxyProtocol, type ProxyEgressSelection } from '@secondloop/core';
import {
  EgressClientError,
  dialThroughHttp,
  dialThroughHttps,
  redactProxyError,
  type EgressClientConfig,
  type EgressClientOptions,
  type EgressClientResult,
} from './egress-client-http.js';
import { dialThroughSocks5, dialThroughSocks5Tls } from './egress-client-socks5.js';
import { dialThroughTrojan } from './egress-client-trojan.js';
import { dialThroughSs } from './egress-client-ss.js';
import {
  resolveAndCheckHost as defaultResolveAndCheckHost,
  type EgressHostCheck,
  type EgressResolver,
} from './egress-guard.js';
import type { ProxyProbeDialer, ProxyProbeRequest, ProxyProbeResult } from './proxy-store.js';
import {
  EGRESS_TUNNEL_NOT_READY_PREFIX,
  type EgressSidecarTunnelManager,
} from './egress-tunnel-manager.js';

import type net from 'node:net';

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
  /** Connected upstream socket. */
  socket: net.Socket;
  /** True when the concrete node the dialer used resolves DNS remotely (actual class). */
  remoteDns?: boolean;
  /** IPs the dialer itself resolved (class L), re-checked before piping any byte. */
  resolvedIps?: readonly string[];
}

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

export interface EgressProbeRequest {
  /** The node being probed (for the result row / logs). */
  nodeId?: string;
  protocol: ProxyProtocol;
  host: string;
  port: number;
  /** Decrypted node material, in memory only; never logged. */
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
  /** Operator-facing Chinese reason when `ok` is false. */
  message?: string;
}

/** The protocol dial seam M3b implements. */
export interface EgressDialer {
  dial(request: EgressDialRequest): Promise<EgressDialResult>;
  testNode(request: EgressProbeRequest): Promise<EgressProbeResult>;
}

/** Fixed Chinese prefix for any sidecar unavailability (never includes a credential). */
export const SIDECAR_NOT_READY_PREFIX = EGRESS_TUNNEL_NOT_READY_PREFIX;

/**
 * Operator-facing reason a sidecar-only protocol cannot dial: no tunnel manager was wired at all.
 * Any other sidecar failure carries its own `外置隧道核心未就绪：<原因>` reason from the manager.
 */
export const SIDECAR_PROTOCOL_MESSAGE = `${SIDECAR_NOT_READY_PREFIX}尚未配置外置隧道核心管理器`;

/** Fixed Chinese reason a pool resolved to no healthy node (fail closed, never direct). */
export const POOL_NO_HEALTHY_NODE_MESSAGE =
  '代理池内没有可用节点，已按 fail-closed 中断，不会回退本机直连';

/** The default probe destination when a request does not carry one. */
const DEFAULT_PROBE_TARGET = { host: 'www.gstatic.com', port: 443 };

/** One node's dial material, with the credential already decrypted (in memory only). */
export interface DialerNodeConfig {
  protocol: ProxyProtocol;
  host: string;
  port: number;
  credential: ProxyNodeCredential | null;
}

/** The result of resolving a `pool` selection to a concrete node. */
export interface DialerPoolResolution {
  nodeId: string;
  /** Dynamic-template pool username override (already formatted with `{session}`). */
  username?: string;
  /** Dynamic-template pool credential override. */
  password?: string;
}

/**
 * The dependencies `createSelfhostEgressDialer` needs. Named explicitly because M3a's current
 * `EgressDialRequest` has no node view / credential resolver field.
 */
export interface SelfhostEgressDialerOptions {
  /** Resolve a node id (from `selection.targetId` or a probe `nodeId`) to its dial config. */
  resolveNode(nodeId: string): Promise<DialerNodeConfig | null>;
  /** Optional sticky pool resolver; without it a `pool` selection fails closed. */
  resolvePool?(params: {
    poolId: string;
    subjectKey?: string;
    domain?: string;
    now: number;
  }): Promise<DialerPoolResolution | null>;
  /**
   * Optional external non-GPL sidecar manager for `vless` / `vmess` / `ss2022` / `hysteria2`.
   * Without it those protocols fail closed with {@link SIDECAR_PROTOCOL_MESSAGE}.
   */
  tunnelManager?: EgressSidecarTunnelManager;
  /** Optional pool health accounting callback (`createEgressPoolResolver`'s `reportDialOutcome`). */
  reportDialOutcome?: (params: { nodeId: string; ok: boolean; now: number }) => void | Promise<void>;
  /** Injected SSRF resolver for a class L local resolve (Shadowsocks `dns: 'local'`). */
  resolveAndCheckHost?: (params: {
    host: string;
    resolve?: EgressResolver;
  }) => Promise<EgressHostCheck>;
  /** Test-controllable clock (latency + sticky window). */
  now?: () => number;
  /** Default connect + handshake budget in ms (default 10 000). */
  defaultTimeoutMs?: number;
  /** How long a probe waits for an unsolicited close on an ack-less protocol (default 250 ms). */
  probeGraceMs?: number;
  /**
   * Liveness window before an ack-less tunnel (Trojan / Shadowsocks) is reported healthy on a
   * real dial. Defaults to `probeGraceMs`.
   */
  livenessGraceMs?: number;
  /** TLS verification / CA for TLS-based protocols (tests inject a CA or disable verification). */
  tls?: {
    rejectUnauthorized?: boolean;
    ca?: string | Buffer | Array<string | Buffer>;
  };
}

/** Alias matching the task's "DialerDeps" wording. */
export type DialerDeps = SelfhostEgressDialerOptions;

/** The concrete dialer: the relay seam plus the probe seam. */
export interface SelfhostEgressDialer extends EgressDialer, ProxyProbeDialer {
  dial(request: EgressDialRequest): Promise<EgressDialResult>;
  /** M3a probe seam. */
  testNode(request: EgressProbeRequest): Promise<EgressProbeResult>;
  /** M4a `ProxyProbeDialer` seam (credential passed inline). */
  probe(request: ProxyProbeRequest): Promise<ProxyProbeResult>;
}

function collectSecrets(node: DialerNodeConfig): string[] {
  const secrets: string[] = [];
  const credential = node.credential;
  if (credential === null) return secrets;
  if (credential.username !== undefined && credential.username !== '') {
    secrets.push(credential.username);
  }
  if (credential.password !== undefined && credential.password !== '') {
    secrets.push(credential.password);
    if (credential.username !== undefined && credential.username !== '') {
      // The combined `user:pass` form yields the exact Basic base64 token once redacted.
      secrets.push(`${credential.username}:${credential.password}`);
    }
  }
  if (credential.extra !== undefined) {
    for (const value of Object.values(credential.extra)) {
      if (value !== '') secrets.push(value);
    }
  }
  return secrets;
}

function toClientConfig(node: DialerNodeConfig): EgressClientConfig {
  const credential = node.credential;
  return {
    host: node.host,
    port: node.port,
    ...(credential?.username === undefined ? {} : { username: credential.username }),
    ...(credential?.password === undefined ? {} : { password: credential.password }),
    ...(credential?.extra === undefined ? {} : { extra: credential.extra }),
  };
}

function buildClientOptions(
  deps: SelfhostEgressDialerOptions,
  timeoutMs: number,
  signal?: AbortSignal,
): EgressClientOptions {
  return {
    timeoutMs,
    ...(signal === undefined ? {} : { signal }),
    ...(deps.tls?.rejectUnauthorized === undefined
      ? {}
      : { rejectUnauthorized: deps.tls.rejectUnauthorized }),
    ...(deps.tls?.ca === undefined ? {} : { ca: deps.tls.ca }),
    resolveAndCheckHost: deps.resolveAndCheckHost ?? defaultResolveAndCheckHost,
    now: deps.now ?? Date.now,
  };
}

function sidecarFailureMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : '外置隧道核心启动失败';
  if (raw.startsWith(SIDECAR_NOT_READY_PREFIX)) return raw;
  return `${SIDECAR_NOT_READY_PREFIX}${raw}`;
}

/** Dial one already-resolved node toward `target` through its native protocol client. */
async function dialThroughNode(
  node: DialerNodeConfig,
  target: { host: string; port: number },
  options: EgressClientOptions,
  deps: SelfhostEgressDialerOptions,
  nodeId?: string,
): Promise<EgressClientResult> {
  const config = toClientConfig(node);
  switch (node.protocol) {
    case 'http':
      return dialThroughHttp(config, target, options);
    case 'https':
      return dialThroughHttps(config, target, options);
    case 'socks5':
      return dialThroughSocks5(config, target, options);
    case 'socks5+tls':
      return dialThroughSocks5Tls(config, target, options);
    case 'trojan':
      return dialThroughTrojan(config, target, options);
    case 'ss':
      return dialThroughSs(config, target, options);
    case 'vless':
    case 'vmess':
    case 'ss2022':
    case 'hysteria2': {
      if (deps.tunnelManager === undefined) {
        throw new EgressClientError('error', SIDECAR_PROTOCOL_MESSAGE);
      }
      let port: number;
      try {
        const tunnel = await deps.tunnelManager.ensureTunnel({
          ...(nodeId === undefined || nodeId === '' ? {} : { nodeId }),
          protocol: node.protocol,
          host: node.host,
          port: node.port,
          credential: node.credential,
        });
        port = tunnel.port;
      } catch (error) {
        // Never fall back to a direct dial: a sidecar protocol must fail closed.
        throw new EgressClientError('error', sidecarFailureMessage(error));
      }
      return dialThroughSocks5({ host: '127.0.0.1', port }, target, options);
    }
    default:
      throw new EgressClientError('error', SIDECAR_PROTOCOL_MESSAGE);
  }
}

/** Protocols without a server acknowledgement need a short liveness grace on probe. */
function needsLivenessGrace(protocol: ProxyProtocol): boolean {
  return protocol === 'trojan' || protocol === 'ss';
}

function waitForStableConnection(socket: import('node:net').Socket, graceMs: number): Promise<boolean> {
  return new Promise((resolveStable) => {
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const finish = (stable: boolean): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      socket.off('close', onClose);
      socket.off('error', onError);
      socket.off('end', onEnd);
      resolveStable(stable);
    };
    const onClose = (): void => finish(false);
    const onError = (): void => finish(false);
    const onEnd = (): void => finish(false);
    socket.once('close', onClose);
    socket.once('error', onError);
    socket.once('end', onEnd);
    if (graceMs <= 0) {
      finish(true);
      return;
    }
    timer = setTimeout(() => finish(true), graceMs);
    // Flow the readable side so an upstream half-close is observed as `end`.
    socket.resume();
  });
}

function proxySideFailure(error: unknown): boolean {
  if (!(error instanceof EgressClientError)) return false;
  if (error.proxyFault !== undefined) return error.proxyFault;
  return (
    error.code === 'tcp_connect' ||
    error.code === 'tls' ||
    error.code === 'auth' ||
    error.code === 'timeout'
  );
}

/**
 * Observe an ack-less tunnel (Trojan / Shadowsocks) asynchronously, without delaying the dial.
 *
 * First readable bytes => healthy; closed/error inside the grace window => unhealthy; the grace
 * timer only settles health, it never blocks returning the socket to the relay. Listeners never
 * consume data, so the first upstream bytes stay buffered for the caller's pipe.
 */
function observeAcklessHealth(
  socket: import('node:net').Socket,
  graceMs: number,
  report: (ok: boolean) => void,
): void {
  let settled = false;
  let timer: NodeJS.Timeout | undefined;
  const cleanup = (): void => {
    if (timer !== undefined) clearTimeout(timer);
    socket.off('readable', onReadable);
    socket.off('end', onClosed);
    socket.off('close', onClosed);
    socket.off('error', onClosed);
  };
  const finish = (ok: boolean): void => {
    if (settled) return;
    settled = true;
    cleanup();
    report(ok);
  };
  // `readable` also fires on EOF with an empty buffer; only buffered bytes prove data is flowing.
  const onReadable = (): void => {
    if (socket.readableLength > 0) finish(true);
  };
  const onClosed = (): void => finish(false);
  if (socket.readableLength > 0) {
    finish(true);
    return;
  }
  if (socket.readableEnded || socket.destroyed) {
    finish(false);
    return;
  }
  if (graceMs <= 0) {
    finish(true);
    return;
  }
  socket.on('readable', onReadable);
  socket.once('end', onClosed);
  socket.once('close', onClosed);
  socket.once('error', onClosed);
  timer = setTimeout(() => finish(true), graceMs);
  timer.unref?.();
}

function parseProbeTarget(probeUrl: string | undefined): { host: string; port: number } {
  if (probeUrl === undefined || probeUrl === '') return DEFAULT_PROBE_TARGET;
  try {
    const url = new URL(probeUrl);
    const host = url.hostname;
    if (host === '') return DEFAULT_PROBE_TARGET;
    const port =
      url.port === '' ? (url.protocol === 'https:' ? 443 : 80) : Number.parseInt(url.port, 10);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return DEFAULT_PROBE_TARGET;
    return { host, port };
  } catch {
    return DEFAULT_PROBE_TARGET;
  }
}

function mapProbeStage(error: unknown): EgressProbeStage {
  if (error instanceof EgressClientError) return error.code;
  return 'error';
}

export function createSelfhostEgressDialer(
  deps: SelfhostEgressDialerOptions,
): SelfhostEgressDialer {
  const defaultTimeoutMs = deps.defaultTimeoutMs ?? 10_000;
  const probeGraceMs = deps.probeGraceMs ?? 250;
  const livenessGraceMs = deps.livenessGraceMs ?? probeGraceMs;
  const now = deps.now ?? Date.now;

  async function resolveSelectionNode(
    request: EgressDialRequest,
  ): Promise<{ node: DialerNodeConfig; nodeId: string }> {
    const selection = request.selection;
    if (selection.kind === 'direct') {
      throw new EgressClientError('error', '直连目标不经过代理拨号器');
    }
    if (selection.targetId === undefined || selection.targetId === '') {
      throw new EgressClientError('error', '代理选路缺少目标节点标识');
    }
    if (selection.kind === 'node') {
      const node = await deps.resolveNode(selection.targetId);
      if (node === null) throw new EgressClientError('error', '找不到指定的代理节点');
      return { node, nodeId: selection.targetId };
    }
    if (deps.resolvePool === undefined) {
      throw new EgressClientError('error', '代理池选路尚未接线');
    }
    const domain = registrableDomain(request.host) ?? undefined;
    const subjectKey =
      request.subjectKey ?? (domain === undefined ? undefined : `device.${domain}`);
    const resolved = await deps.resolvePool({
      poolId: selection.targetId,
      ...(subjectKey === undefined ? {} : { subjectKey }),
      ...(domain === undefined ? {} : { domain }),
      now: now(),
    });
    if (resolved === null) throw new EgressClientError('error', POOL_NO_HEALTHY_NODE_MESSAGE);
    const node = await deps.resolveNode(resolved.nodeId);
    if (node === null) throw new EgressClientError('error', '找不到代理池选出的节点');
    const credential: ProxyNodeCredential = { ...(node.credential ?? {}) };
    if (resolved.username !== undefined) credential.username = resolved.username;
    if (resolved.password !== undefined) credential.password = resolved.password;
    return { node: { ...node, credential }, nodeId: resolved.nodeId };
  }

  async function probeThrough(
    node: DialerNodeConfig,
    target: { host: string; port: number },
    timeoutMs: number,
    nodeId?: string,
  ): Promise<EgressProbeResult> {
    const start = now();
    const secrets = collectSecrets(node);
    try {
      const result = await dialThroughNode(
        node,
        target,
        buildClientOptions(deps, timeoutMs),
        deps,
        nodeId,
      );
      if (needsLivenessGrace(node.protocol)) {
        const stable = await waitForStableConnection(result.socket, probeGraceMs);
        if (!stable) {
          destroySocket(result.socket);
          return {
            ok: false,
            latencyMs: null,
            stage: 'proxy_handshake',
            message: '代理握手后连接随即断开',
          };
        }
      }
      const latencyMs = Math.max(0, now() - start);
      destroySocket(result.socket);
      return { ok: true, latencyMs, stage: 'ok' };
    } catch (error) {
      return {
        ok: false,
        latencyMs: null,
        stage: mapProbeStage(error),
        message: redactProxyError(error, secrets),
      };
    }
  }

  async function reportOutcome(nodeId: string, ok: boolean): Promise<void> {
    if (deps.reportDialOutcome === undefined) return;
    try {
      await deps.reportDialOutcome({ nodeId, ok, now: now() });
    } catch {
      // Health accounting must never mask the dial result.
    }
  }

  return {
    async dial(request: EgressDialRequest): Promise<EgressDialResult> {
      let secrets: string[] = [];
      try {
        const { node, nodeId } = await resolveSelectionNode(request);
        secrets = collectSecrets(node);
        let result: EgressClientResult;
        try {
          result = await dialThroughNode(
            node,
            { host: request.host, port: request.port },
            buildClientOptions(deps, defaultTimeoutMs, request.signal),
            deps,
            nodeId,
          );
        } catch (error) {
          // Only a proxy-side failure counts against node health: an AbortSignal cancellation or
          // a target-side refusal must not let a hostile page evict a healthy node.
          if (!request.signal.aborted && proxySideFailure(error)) {
            await reportOutcome(nodeId, false);
          }
          throw error;
        }
        if (request.signal.aborted) {
          destroySocket(result.socket);
          throw new EgressClientError('error', '连接已取消');
        }
        if (needsLivenessGrace(node.protocol)) {
          // Ack-less protocol: do not wait before returning the socket. Health is settled by
          // first data / early close / the grace timer running in the background.
          observeAcklessHealth(result.socket, livenessGraceMs, (ok) => {
            void reportOutcome(nodeId, ok);
          });
        } else {
          await reportOutcome(nodeId, true);
        }
        return {
          socket: result.socket,
          remoteDns: result.remoteDns,
          ...(result.resolvedIps === undefined ? {} : { resolvedIps: result.resolvedIps }),
        };
      } catch (error) {
        // `resolveSelectionNode` (DB / vault) is inside this try so its error is redacted too.
        throw new EgressClientError(
          error instanceof EgressClientError ? error.code : 'error',
          redactProxyError(error, secrets),
        );
      }
    },

    async testNode(request: EgressProbeRequest): Promise<EgressProbeResult> {
      const node: DialerNodeConfig = {
        protocol: request.protocol,
        host: request.host,
        port: request.port,
        credential: request.credential ?? null,
      };
      const target = parseProbeTarget(request.probeUrl);
      const timeoutMs = request.timeoutMs ?? defaultTimeoutMs;
      return probeThrough(node, target, timeoutMs, request.nodeId);
    },

    async probe(request: ProxyProbeRequest): Promise<ProxyProbeResult> {
      return this.testNode({
        protocol: request.protocol,
        host: request.host,
        port: request.port,
        ...(request.probeUrl === undefined ? {} : { probeUrl: request.probeUrl }),
        ...(request.credential === null ? {} : { credential: request.credential }),
        remoteDns: request.remoteDns,
      });
    },
  };
}

function destroySocket(socket: import('node:net').Socket): void {
  try {
    socket.destroy();
  } catch {
    // already gone
  }
}
