/**
 * The shared kernel of the six built-in egress protocol clients (Issue #57 M3b-1), and the
 * native HTTP / HTTPS `CONNECT` implementations on top of it.
 *
 * Each protocol module exposes one `dialThroughXxx(config, target, opts)` that returns a
 * connected {@link EgressClientResult}: a `net.Socket` already authenticated to the proxy and
 * ready to be piped, plus the `remoteDns` flag (class R / L marker) and, for a class L dial that
 * resolved locally, the `resolvedIps` the relay must re-check before it pipes a byte.
 *
 * Two invariants run through every line here:
 *
 * 1. **A credential never reaches a message.** Every failure is a fixed Chinese reason string;
 *    {@link redactProxyError} is the single scrubbing exit for the few places an upstream `Error`
 *    slips through. No error path interpolates `username`, `password` or a proxy URL.
 * 2. **The caller gets the raw socket back with its stream position intact.** Handshake framing is
 *    read through {@link SocketReader}, which on success pushes any bytes that arrived beyond the
 *    handshake back onto the socket before handing it over, so a TLS ClientHello the client sent
 *    early is never lost.
 *
 * Kept dependency-free (only `node:net` / `node:tls` / `node:crypto`), per Spec §1.3.
 */
import net from 'node:net';
import tls from 'node:tls';
import type { EgressHostCheck, EgressResolver } from './egress-guard.js';

/** Decrypted node material for one dial (in memory only; never logged, never returned). */
export interface EgressClientConfig {
  host: string;
  port: number;
  username?: string;
  password?: string;
  /** Protocol-specific extras (SOCKS5 no-schema options, Shadowsocks `cipher` / `dns`, …). */
  extra?: Record<string, string>;
}

/** The upstream destination a tunnel is opened toward. */
export interface EgressClientTarget {
  host: string;
  port: number;
}

export interface EgressClientOptions {
  /** Connect + handshake budget in ms; 0 / undefined means no explicit budget. */
  timeoutMs?: number;
  /** Aborted when the client goes away mid-handshake. */
  signal?: AbortSignal;
  /** TLS peer verification for `https` / `socks5+tls` / `trojan` (default true). */
  rejectUnauthorized?: boolean;
  /** Extra CA(s) for a self-signed proxy in tests. */
  ca?: string | Buffer | Array<string | Buffer>;
  /** Override the TLS SNI (defaults to the proxy host). */
  serverName?: string;
  /** Injected for a class L local-resolve check (Shadowsocks `dns: 'local'`). */
  resolveAndCheckHost?: (params: {
    host: string;
    resolve?: EgressResolver;
  }) => Promise<EgressHostCheck>;
  /** Test-controllable clock. */
  now?: () => number;
}

export interface EgressClientResult {
  socket: net.Socket;
  /** True when the proxy / tunnel resolves DNS remotely (class R). */
  remoteDns: boolean;
  /** IPs a class L dial resolved locally, for the relay's re-check. */
  resolvedIps?: string[];
}

/** The closed set of failure reasons shared by every protocol client. */
export type EgressClientErrorCode =
  | 'dns'
  | 'tcp_connect'
  | 'tls'
  | 'auth'
  | 'proxy_handshake'
  | 'timeout'
  | 'error';

/** A protocol-client failure carrying a fixed Chinese reason and a machine code. */
export class EgressClientError extends Error {
  readonly code: EgressClientErrorCode;
  /**
   * Explicit proxy-side fault flag for health accounting (e.g. SOCKS REP 0x01). When absent the
   * dialer classifies by `code`; `false` suppresses a failure report even for a listed code.
   */
  readonly proxyFault?: boolean;
  constructor(
    code: EgressClientErrorCode,
    message: string,
    options: { proxyFault?: boolean } = {},
  ) {
    super(message);
    this.name = 'EgressClientError';
    this.code = code;
    if (options.proxyFault !== undefined) this.proxyFault = options.proxyFault;
  }
}

const MAX_CAUSE_DEPTH = 5;

function collectErrorTexts(value: unknown, depth: number, out: string[]): void {
  if (value === null || value === undefined) return;
  if (typeof value === 'string') {
    out.push(value);
    return;
  }
  if (typeof value !== 'object') {
    out.push(String(value));
    return;
  }
  if (depth > MAX_CAUSE_DEPTH) {
    out.push('[cause 层级过深]');
    return;
  }
  const record = value as { message?: unknown; cause?: unknown; errors?: unknown };
  if (typeof record.message === 'string' && record.message !== '') out.push(record.message);
  if (Array.isArray(record.errors)) {
    for (const nested of record.errors) collectErrorTexts(nested, depth + 1, out);
  }
  if (record.cause !== undefined && record.cause !== value) {
    collectErrorTexts(record.cause, depth + 1, out);
  }
}

/**
 * The single scrubbing exit for a proxy error.
 *
 * Protocol code already emits fixed Chinese strings, so this is defence in depth: if an upstream
 * `Error` ever leaks a value, replacing every known secret and any `user:pass@` URL body here is
 * the last line before a `message` reaches a stored probe row or the UI. The replacement set
 * includes each secret's raw value, URL-encoded form and Basic-Auth base64 form, applied
 * longest-first so a short username that is a substring of a long password (or of a combined
 * `user:pass` token) can never break the longer match and leak a fragment. Nested `cause`
 * chains (up to 5 levels) and `AggregateError.errors` are scrubbed too.
 */
export function redactProxyError(error: unknown, secrets: readonly string[] = []): string {
  const variants = new Set<string>();
  for (const secret of secrets) {
    if (typeof secret !== 'string' || secret.length === 0) continue;
    variants.add(secret);
    try {
      variants.add(encodeURIComponent(secret));
    } catch {
      // lone surrogate: skip its encoded form
    }
    variants.add(Buffer.from(secret, 'utf8').toString('base64'));
  }
  const ordered = [...variants].filter((entry) => entry !== '').sort((a, b) => b.length - a.length);
  const texts: string[] = [];
  collectErrorTexts(error, 0, texts);
  let text = texts.length > 0 ? texts.join(' | ') : String(error);
  for (const secret of ordered) {
    text = text.split(secret).join('***');
  }
  text = text.replace(/\/\/[^/@\s]+@/gu, '//***@');
  return text;
}

/** `host:port` with IPv6 bracketed, so a `CONNECT` authority is unambiguous. */
export function formatAuthority(host: string, port: number): string {
  const bracketed = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  return `${bracketed}:${port}`;
}

export function isIpv4Host(host: string): boolean {
  const parts = host.split('.');
  return (
    parts.length === 4 &&
    parts.every((part) => /^\d{1,3}$/u.test(part) && Number(part) <= 255)
  );
}

export function isIpv6Host(host: string): boolean {
  return host.includes(':');
}

/** Encode a 16-byte IPv6 address (with `::` compression and an optional embedded IPv4 tail). */
export function ipv6ToBuffer(address: string): Buffer {
  let addr = address;
  const zone = addr.indexOf('%');
  if (zone >= 0) addr = addr.slice(0, zone);
  const halves = addr.split('::');
  if (halves.length > 2) throw new EgressClientError('error', '目标地址无效');
  const parseGroups = (segment: string): number[] => {
    if (segment === '') return [];
    const groups: number[] = [];
    for (const group of segment.split(':')) {
      if (/^\d{1,3}(?:\.\d{1,3}){3}$/u.test(group)) {
        const [a = 0, b = 0, c = 0, d = 0] = group.split('.').map(Number);
        groups.push((a << 8) | b, (c << 8) | d);
      } else if (/^[0-9a-fA-F]{1,4}$/u.test(group)) {
        groups.push(Number.parseInt(group, 16));
      } else {
        throw new EgressClientError('error', '目标地址无效');
      }
    }
    return groups;
  };
  const head = parseGroups(halves[0] ?? '');
  const tail = halves.length === 2 ? parseGroups(halves[1] ?? '') : [];
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 && head.length !== 8) throw new EgressClientError('error', '目标地址无效');
  if (halves.length === 2 && missing < 0) throw new EgressClientError('error', '目标地址无效');
  const groups = [...head, ...new Array<number>(Math.max(missing, 0)).fill(0), ...tail];
  if (groups.length !== 8) throw new EgressClientError('error', '目标地址无效');
  const buffer = Buffer.alloc(16);
  groups.forEach((value, index) => buffer.writeUInt16BE(value & 0xffff, index * 2));
  return buffer;
}

/**
 * Validate a target before it is embedded in a protocol frame or a `CONNECT` request line.
 *
 * A raw `target.host` must never carry CR/LF, whitespace or `@`/`/` control characters: in an
 * HTTP `CONNECT` authority those would inject extra header lines. Port must be an integer in
 * `1..65535` rather than silently masked by `& 0xffff`.
 */
export function assertValidTarget(target: EgressClientTarget): void {
  const host = target?.host;
  if (typeof host !== 'string' || host.length === 0 || host.length > 253) {
    throw new EgressClientError('error', '目标地址无效');
  }
  if (/[\s\u0000-\u001f\u007f@/?#\\]/u.test(host)) {
    throw new EgressClientError('error', '目标地址无效');
  }
  if (!/^[A-Za-z0-9._:-]+$/u.test(host)) {
    throw new EgressClientError('error', '目标地址无效');
  }
  const port = target.port;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new EgressClientError('error', '目标端口无效');
  }
}

/** Big-endian 2-byte port; rejects out-of-range values instead of silently wrapping. */
export function encodePort(port: number): Buffer {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new EgressClientError('error', '目标端口无效');
  }
  const buffer = Buffer.alloc(2);
  buffer.writeUInt16BE(port, 0);
  return buffer;
}

/** The SOCKS5-style `ATYP + ADDR + PORT` block shared by SOCKS5, Trojan and Shadowsocks. */
export function encodeSocksAddress(host: string, port: number): Buffer {
  assertValidTarget({ host, port });
  if (isIpv4Host(host)) {
    return Buffer.concat([Buffer.from([0x01]), Buffer.from(host.split('.').map(Number)), encodePort(port)]);
  }
  if (isIpv6Host(host)) {
    return Buffer.concat([Buffer.from([0x04]), ipv6ToBuffer(host), encodePort(port)]);
  }
  const name = Buffer.from(host, 'utf8');
  if (name.length > 255) throw new EgressClientError('error', '目标域名过长');
  return Buffer.concat([Buffer.from([0x03, name.length]), name, encodePort(port)]);
}

/**
 * A non-flowing reader over a socket that can pull an exact byte count or read up to a delimiter,
 * leaving every byte beyond the handshake in the socket's own buffer for the caller.
 */
export class SocketReader {
  private buffered: Buffer = Buffer.alloc(0);
  private ended = false;
  private errored: Error | null = null;
  private waiting: Array<() => void> = [];
  private readonly maxBufferBytes: number;

  private readonly onData = (chunk: Buffer): void => {
    if (this.buffered.length + chunk.length > this.maxBufferBytes) {
      this.errored = new EgressClientError('proxy_handshake', '代理响应超出大小上限');
      this.buffered = Buffer.alloc(0);
      this.socket.destroy();
      this.wake();
      return;
    }
    this.buffered = this.buffered.length === 0 ? chunk : Buffer.concat([this.buffered, chunk]);
    this.wake();
  };
  private readonly onEnd = (): void => {
    this.ended = true;
    this.wake();
  };
  private readonly onClose = (): void => {
    this.ended = true;
    this.wake();
  };
  private readonly onError = (error: Error): void => {
    this.errored = error;
    this.wake();
  };

  constructor(private readonly socket: net.Socket, maxBufferBytes = 16384) {
    this.maxBufferBytes = maxBufferBytes;
    socket.on('data', this.onData);
    socket.on('end', this.onEnd);
    socket.on('close', this.onClose);
    socket.on('error', this.onError);
  }

  private wake(): void {
    const waiters = this.waiting;
    this.waiting = [];
    for (const resume of waiters) resume();
  }

  private wait(): Promise<void> {
    return new Promise((resolve) => this.waiting.push(resolve));
  }

  private toError(): Error {
    if (this.errored instanceof EgressClientError) return this.errored;
    if (this.errored !== null) return new EgressClientError('error', '代理连接异常');
    return new EgressClientError('error', '代理连接已关闭');
  }

  async readExact(count: number): Promise<Buffer> {
    while (this.buffered.length < count) {
      if (this.errored !== null || this.ended) throw this.toError();
      await this.wait();
    }
    const head = this.buffered.subarray(0, count);
    this.buffered = this.buffered.subarray(count);
    return Buffer.from(head);
  }

  async readUntil(delimiter: Buffer): Promise<Buffer> {
    for (;;) {
      const index = this.buffered.indexOf(delimiter);
      if (index >= 0) {
        const end = index + delimiter.length;
        const head = this.buffered.subarray(0, end);
        this.buffered = this.buffered.subarray(end);
        return Buffer.from(head);
      }
      if (this.errored !== null || this.ended) throw this.toError();
      await this.wait();
    }
  }

  /**
   * Hand the socket back: pause, drop the reader listeners, and push any leftover bytes back into
   * the socket so the relay sees them when it starts piping.
   */
  release(): void {
    this.socket.pause();
    this.socket.off('data', this.onData);
    this.socket.off('end', this.onEnd);
    this.socket.off('close', this.onClose);
    this.socket.off('error', this.onError);
    if (this.buffered.length > 0) this.socket.unshift(this.buffered);
    this.buffered = Buffer.alloc(0);
  }
}

/** Map a raw socket error to a fixed Chinese reason code (never forwards the raw text). */
export function mapSocketError(error: unknown, code: EgressClientErrorCode, message: string): EgressClientError {
  if (error instanceof EgressClientError) return error;
  return new EgressClientError(code, message);
}

/** Wrap any thrown value as an `EgressClientError` without leaking its raw text. */
export function toClientError(error: unknown): EgressClientError {
  if (error instanceof EgressClientError) return error;
  return new EgressClientError('error', '代理连接异常');
}

export function destroyQuietly(socket: net.Socket): void {
  try {
    socket.destroy();
  } catch {
    // already gone
  }
}

/**
 * Arm a hard deadline for the handshake so a stalled or slow-drip proxy fails as `timeout`.
 *
 * Deliberately a wall-clock `setTimeout` rather than `socket.setTimeout`: the idle timer resets
 * on every received byte, so a malicious proxy dripping one byte per interval could hold the
 * control plane's handshake open forever.
 */
export function beginIdleTimeout(
  socket: net.Socket,
  timeoutMs: number | undefined,
  message: string,
): () => void {
  if (timeoutMs === undefined || timeoutMs <= 0) return () => {};
  const timer = setTimeout(() => {
    socket.destroy(new EgressClientError('timeout', message));
  }, timeoutMs);
  timer.unref?.();
  return () => {
    clearTimeout(timer);
  };
}

export function attachAbort(socket: net.Socket, options: EgressClientOptions): () => void {
  const signal = options.signal;
  if (signal === undefined) return () => {};
  const onAbort = (): void => {
    socket.destroy(new EgressClientError('error', '连接已取消'));
  };
  if (signal.aborted) {
    onAbort();
    return () => {};
  }
  signal.addEventListener('abort', onAbort, { once: true });
  return () => signal.removeEventListener('abort', onAbort);
}

/** Open a plain TCP connection to the proxy. */
export function openTcpSocket(
  host: string,
  port: number,
  options: EgressClientOptions = {},
): Promise<net.Socket> {
  return new Promise<net.Socket>((resolve, reject) => {
    const socket = net.connect({ host, port, allowHalfOpen: true });
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    let detachAbort = (): void => {};
    const cleanup = (): void => {
      if (timer !== undefined) clearTimeout(timer);
      detachAbort();
    };
    const finish = (error: EgressClientError | null): void => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error !== null) {
        destroyQuietly(socket);
        reject(error);
      } else {
        resolve(socket);
      }
    };
    socket.once('error', (error) => finish(mapSocketError(error, 'tcp_connect', '连接代理服务器失败')));
    socket.once('connect', () => {
      socket.setNoDelay(true);
      finish(null);
    });
    detachAbort = attachAbort(socket, options);
    if (options.signal?.aborted === true) {
      finish(new EgressClientError('error', '连接已取消'));
      return;
    }
    if (options.timeoutMs !== undefined && options.timeoutMs > 0) {
      timer = setTimeout(
        () => finish(new EgressClientError('timeout', '连接代理服务器超时')),
        options.timeoutMs,
      );
    }
  });
}

/** Open a TLS connection to the proxy (SNI defaults to the proxy host). */
export function openTlsSocket(
  host: string,
  port: number,
  options: EgressClientOptions = {},
): Promise<tls.TLSSocket> {
  return new Promise<tls.TLSSocket>((resolve, reject) => {
    const requested = options.serverName ?? host;
    const sni = isIpv4Host(requested) || isIpv6Host(requested) ? undefined : requested;
    const socket = tls.connect({
      host,
      port,
      ...(sni === undefined ? {} : { servername: sni }),
      rejectUnauthorized: options.rejectUnauthorized ?? true,
      ...(options.ca === undefined ? {} : { ca: options.ca }),
      allowHalfOpen: true,
    } as tls.ConnectionOptions);
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    let detachAbort = (): void => {};
    const cleanup = (): void => {
      if (timer !== undefined) clearTimeout(timer);
      detachAbort();
    };
    const finish = (error: EgressClientError | null): void => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error !== null) {
        destroyQuietly(socket);
        reject(error);
      } else {
        resolve(socket);
      }
    };
    socket.once('error', (error) => finish(mapSocketError(error, 'tls', '与代理建立 TLS 连接失败')));
    socket.once('secureConnect', () => {
      socket.setNoDelay(true);
      finish(null);
    });
    detachAbort = attachAbort(socket, options);
    if (options.signal?.aborted === true) {
      finish(new EgressClientError('error', '连接已取消'));
      return;
    }
    if (options.timeoutMs !== undefined && options.timeoutMs > 0) {
      timer = setTimeout(
        () => finish(new EgressClientError('timeout', '与代理建立 TLS 连接超时')),
        options.timeoutMs,
      );
    }
  });
}

function buildConnectRequest(
  config: EgressClientConfig,
  target: EgressClientTarget,
): Buffer {
  assertValidTarget(target);
  const authority = formatAuthority(target.host, target.port);
  let head = `CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\nProxy-Connection: keep-alive\r\n`;
  if (config.username !== undefined || config.password !== undefined) {
    const raw = `${config.username ?? ''}:${config.password ?? ''}`;
    const token = Buffer.from(raw, 'utf8').toString('base64');
    head += `Proxy-Authorization: Basic ${token}\r\n`;
  }
  head += '\r\n';
  return Buffer.from(head, 'latin1');
}

/** Speak `CONNECT` over an already-open (TCP or TLS) socket and validate the reply. */
async function performHttpConnect(
  socket: net.Socket,
  config: EgressClientConfig,
  target: EgressClientTarget,
  options: EgressClientOptions,
): Promise<void> {
  const reader = new SocketReader(socket);
  const stopIdle = beginIdleTimeout(socket, options.timeoutMs, '代理握手超时');
  const detachAbort = attachAbort(socket, options);
  try {
    socket.write(buildConnectRequest(config, target));
    const head = await reader.readUntil(Buffer.from('\r\n\r\n', 'latin1'));
    const statusLine = head.toString('latin1').split('\r\n')[0] ?? '';
    const match = /^HTTP\/1\.[01]\s+(\d{3})/u.exec(statusLine);
    if (match === null || match[1] === undefined) {
      throw new EgressClientError('proxy_handshake', '代理响应格式无效');
    }
    const status = Number(match[1]);
    if (status === 200) {
      reader.release();
      return;
    }
    if (status === 407) {
      throw new EgressClientError('auth', '代理要求身份认证，认证失败或凭据缺失');
    }
    throw new EgressClientError('proxy_handshake', `代理拒绝建立隧道（HTTP ${status}）`);
  } finally {
    detachAbort();
    stopIdle();
  }
}

/** HTTP (plaintext) `CONNECT` proxy. `remoteDns: true` — the proxy resolves the target name. */
export async function dialThroughHttp(
  config: EgressClientConfig,
  target: EgressClientTarget,
  options: EgressClientOptions = {},
): Promise<EgressClientResult> {
  const socket = await openTcpSocket(config.host, config.port, options);
  try {
    await performHttpConnect(socket, config, target, options);
    return { socket, remoteDns: true };
  } catch (error) {
    destroyQuietly(socket);
    throw toClientError(error);
  }
}

/** HTTPS (TLS to the proxy, then `CONNECT`) proxy. `remoteDns: true`. */
export async function dialThroughHttps(
  config: EgressClientConfig,
  target: EgressClientTarget,
  options: EgressClientOptions = {},
): Promise<EgressClientResult> {
  const socket = await openTlsSocket(config.host, config.port, {
    ...options,
    serverName: options.serverName ?? config.host,
  });
  try {
    await performHttpConnect(socket, config, target, options);
    return { socket, remoteDns: true };
  } catch (error) {
    destroyQuietly(socket);
    throw toClientError(error);
  }
}
