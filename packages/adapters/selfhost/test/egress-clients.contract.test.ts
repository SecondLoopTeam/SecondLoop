/**
 * Symmetric contract tests for the six built-in egress protocol clients (Issue #57 M3b-1).
 *
 * Every protocol gets a minimal local stub server speaking the other side of the wire, so the
 * handshake bytes (CONNECT header, SOCKS5 auth/connect, Trojan SHA224 request, Shadowsocks AEAD
 * salt + chunks) are checked end to end without the internet or any third-party dependency.
 * Each protocol covers a successful echo tunnel, an auth failure, a timeout where the protocol
 * has a server wait, half-close forwarding, and a "no credential in any error message" negative.
 */
import crypto from 'node:crypto';
import { createServer, type Server, type Socket } from 'node:net';
import { createServer as createTlsServer, type Server as TlsServer, type TLSSocket } from 'node:tls';
import { afterEach, describe, expect, it } from 'vitest';
import {
  EgressClientError,
  encodeSocksAddress,
  redactProxyError,
  type EgressClientConfig,
} from '../src/egress-client-http.js';
import {
  dialThroughHttp as rawDialThroughHttp,
  dialThroughHttps as rawDialThroughHttps,
} from '../src/egress-client-http.js';
import {
  dialThroughSocks5 as rawDialThroughSocks5,
  dialThroughSocks5Tls as rawDialThroughSocks5Tls,
} from '../src/egress-client-socks5.js';
import { dialThroughTrojan as rawDialThroughTrojan } from '../src/egress-client-trojan.js';
import {
  dialThroughSs as rawDialThroughSs,
  isDecBufferOverLimit,
  MAX_DEC_BUFFER_BYTES,
} from '../src/egress-client-ss.js';

// A throwaway self-signed localhost cert/key, used only so the TLS stubs can run offline.
const TLS_CERT = `-----BEGIN CERTIFICATE-----
MIIDJTCCAg2gAwIBAgIUOspxNhXWJaSQ+04hxti+51CQV2kwDQYJKoZIhvcNAQEL
BQAwFDESMBAGA1UEAwwJbG9jYWxob3N0MB4XDTI2MTIyMTE2MjMwNloXDTM2MTIx
ODE2MjMwNlowFDESMBAGA1UEAwwJbG9jYWxob3N0MIIBIjANBgkqhkiG9w0BAQEF
AAOCAQ8AMIIBCgKCAQEAnyl0s8pV3GdKuDwjbKMAOFmbjYpeAsBaxng8vMBiJn35
PFPKifkjBP5LrgaQEoZ/1CFefiamGDhJqOi0/SHI5L1kNBvYIQ6/MC3dTifubx+0
l7iGtrgswI5rk1xFISLkuit9PMiGRMDs7mbTly//eMSYzwzJ7XOGlalj7F/J0hWr
MqcDF2yZB4h8aO3i++Od/wC+bCkSNVDacznQ/1GpEo6tLdxy8GIdE+FskymYXYcF
FtyFy2NTG+lNauBT2VIv5mSjttUuOqudTIK6mLTpB9RlrsVUY3wG1HCNbceK1VTN
yqE9x7JkKL26yj3i+LC4o/RQPL+zYLzlJ4TDNgMSPwIDAQABo28wbTAdBgNVHQ4E
FgQUCbqXZ8t/zJwKHt5Vjcq2DS0Aj0IwHwYDVR0jBBgwFoAUCbqXZ8t/zJwKHt5V
jcq2DS0Aj0IwDwYDVR0TAQH/BAUwAwEB/zAaBgNVHREEEzARgglsb2NhbGhvc3SH
BH8AAAEwDQYJKoZIhvcNAQELBQADggEBADbP1d3DfdED6jFAlgthKfJ1NNfzcpmq
XDVyUGPSZEIJ9e+8Wy7AD0zAwJ8bAa9BT3ReLo2F3dWvs1N0V2nNAoulHnXBHpkw
htUMtJ+s1vu2NW1M5yyKCEm+B17IYjP0gD8jdDtsugbz8p0n4uoG7m7d5GiLdL3K
JftFngRjaxkZ+qYm/WQWwLtJQxeeWakVjZixrm2FmCAistH4zpPQt1ZdCLHX5Wb8
Bu3SalHo1h6lvBuyDEcXcjvuqCPxBRjLzKkjREqTumE3jTWhQHICRktwHSg6hlag
Qa17NLD5rWTKUVhdZN6sDGSXzDuphLLRlSjlnvUqJsylmGQh0oiSFIE=
-----END CERTIFICATE-----`;
const TLS_KEY = `-----BEGIN PRIVATE KEY-----
MIIEvgIBADANBgkqhkiG9w0BAQEFAASCBKgwggSkAgEAAoIBAQCfKXSzylXcZ0q4
PCNsowA4WZuNil4CwFrGeDy8wGImffk8U8qJ+SME/kuuBpAShn/UIV5+JqYYOEmo
6LT9IcjkvWQ0G9ghDr8wLd1OJ+5vH7SXuIa2uCzAjmuTXEUhIuS6K308yIZEwOzu
ZtOXL/94xJjPDMntc4aVqWPsX8nSFasypwMXbJkHiHxo7eL7453/AL5sKRI1UNpz
OdD/UakSjq0t3HLwYh0T4WyTKZhdhwUW3IXLY1Mb6U1q4FPZUi/mZKO21S46q51M
grqYtOkH1GWuxVRjfAbUcI1tx4rVVM3KoT3HsmQovbrKPeL4sLij9FA8v7NgvOUn
hMM2AxI/AgMBAAECggEAQQWJGSgYYpXKFzDuUePXY63r1+uGk34st3cIbR31Gv+M
0gHzNOGUVmZi2YHx2reawjktpsC4Sx23rer/gYgLT7M1m/oiFgM1xQN/rP2wMTKV
LwRh+ISON84XEZj43twn8AxzOeE7xRvBz3UvjMy9hANg3/k8BycSfNK6MSdCxnGR
p7XFPWqVZMnNfQzE9I7QQ+3ov4TDb9uJScEtRjY5i9w8xCYBNN34H5Xx4ZMOqeei
gwUCyARxwAnlaVkEImdsDJOqmIWcHD2jZdNcZ+GAbkjpsMS2qGPEA1AyiqOr1O4l
2z5b8jqnbjQMq/IvJ4TZ59FSGD3lliP87ZfeT5brXQKBgQDTaQnUizRRjK8D3R1Y
leoTH6GvS+U/cN/1c0GBY8h+chpC/9rLQAAjUz4tLxTd1rCNGR8SmS759mqBRFio
L0fCLb39tLicy4OWmOvZET2VvcJqs7yX6PkIb9uzNeLjUm/e8U8WXPKu9BQB46t8
W5nniamfxipfgI42dwtCDWcIFQKBgQDAu00EXouaBIRSRG8hfTUFzg7m1qnnhRSo
AMh1jeB+6sUyDbzpoeeWBMrz70Vo4nIMPmaZJqbcfacYf5B6IDfLZHaF10XzKTIi
53HbGy5KR4wlRme0JQHJmOVwk9iQWN201tLAjSuE6TUCNwoo+1a0OFFuX0gTWSf7
14WRSOqSAwKBgQCBJUJ3D46nXpyvbIz3x6TVh9Y6gs+JgMefZogWpcEd1VBLq4aZ
8P/klH6AFanWlscFetorf15eHnUTgI/0NeXNLipI6PR5/Czne4Vf9hM7/U7d5eyI
lC5FRCffA0UV/w8ODzV0ANXToJD0UoM4lbCf682uJ91Mt/ioNvKuqAdPvQKBgERu
vOv+PgdT7z/euK7lbDxBbB0ev3lLUYhNrt++nqWx6o7ZPeie6kHkNcPjg3u4W9Jp
Hbjndnv3yarzMHOMmQMJCuR/CYFLcVffYhfwUMFjIiniE9RtB3NzbJRKiqzGQQKC
/JYOChPJUl8U9/CRPboD/TX5cvgbwgyz++MYRuHNAoGBAINwcxWh60rJKK+x5ig4
lYYVg9ibw8e+0nBDGtATZPk+tGzL7zbdp+EYcoz25qGk1s2CUVWBqtPUmXA78wrL
XbsFkXPmxPwYMU+Ml280nq09jEjuWWXopepiFtTr48y0rcUReFjugiSHD7ChczTp
NSVrnrmGJrtrvpoyN9Ky040i
-----END PRIVATE KEY-----`;

const servers: Array<Server | TlsServer> = [];
const openSockets = new Set<Socket>();

function trackSocket(socket: Socket | TLSSocket): void {
  openSockets.add(socket as Socket);
  socket.once('close', () => openSockets.delete(socket as Socket));
}

/** Attach an error handler + teardown tracking so a test failure never leaks an unhandled socket. */
function own<T extends { socket: Socket }>(result: T): T {
  result.socket.on('error', () => {});
  trackSocket(result.socket);
  return result;
}

async function dialThroughHttp(...args: Parameters<typeof rawDialThroughHttp>) {
  return own(await rawDialThroughHttp(...args));
}
async function dialThroughHttps(...args: Parameters<typeof rawDialThroughHttps>) {
  return own(await rawDialThroughHttps(...args));
}
async function dialThroughSocks5(...args: Parameters<typeof rawDialThroughSocks5>) {
  return own(await rawDialThroughSocks5(...args));
}
async function dialThroughSocks5Tls(...args: Parameters<typeof rawDialThroughSocks5Tls>) {
  return own(await rawDialThroughSocks5Tls(...args));
}
async function dialThroughTrojan(...args: Parameters<typeof rawDialThroughTrojan>) {
  return own(await rawDialThroughTrojan(...args));
}
async function dialThroughSs(...args: Parameters<typeof rawDialThroughSs>) {
  return own(await rawDialThroughSs(...args));
}

afterEach(async () => {
  for (const socket of openSockets) {
    try {
      socket.destroy();
    } catch {
      // already gone
    }
  }
  openSockets.clear();
  await Promise.all(
    servers.map(
      (server) =>
        new Promise<void>((resolve) => {
          (server as unknown as { closeAllConnections?: () => void }).closeAllConnections?.();
          server.close(() => resolve());
        }),
    ),
  );
  servers.length = 0;
});

async function listen(server: Server | TlsServer): Promise<number> {
  servers.push(server);
  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error): void => reject(error);
    server.once('error', onError);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', onError);
      resolve();
    });
  });
  const address = server.address();
  if (typeof address !== 'object' || address === null) throw new Error('no listen address');
  return address.port;
}

/** Read exactly `count` bytes from a test client socket. */
function readExactly(socket: Socket, count: number, timeoutMs = 3000): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    let buffer = Buffer.alloc(0);
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`readExactly timeout ${String(buffer.length)}/${String(count)}`));
    }, timeoutMs);
    const cleanup = (): void => {
      clearTimeout(timer);
      socket.off('data', onData);
      socket.off('end', onEnd);
      socket.off('close', onEnd);
      socket.off('error', onEnd);
    };
    const onEnd = (): void => {
      cleanup();
      reject(new Error('socket closed before expected bytes'));
    };
    const onData = (chunk: Buffer): void => {
      buffer = Buffer.concat([buffer, Buffer.from(chunk)]);
      if (buffer.length >= count) {
        cleanup();
        resolve(Buffer.from(buffer.subarray(0, count)));
      }
    };
    socket.on('data', onData);
    socket.on('end', onEnd);
    socket.on('close', onEnd);
    socket.on('error', onEnd);
    socket.resume();
  });
}

/** Collect bytes until the server ends its write side. */
function readUntilEnd(socket: Socket, timeoutMs = 3000): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('readUntilEnd timeout'));
    }, timeoutMs);
    const cleanup = (): void => {
      clearTimeout(timer);
      socket.off('data', onData);
      socket.off('end', onEnd);
      socket.off('error', onError);
    };
    const onData = (chunk: Buffer): void => { chunks.push(chunk); };
    const onEnd = (): void => {
      cleanup();
      resolve(Buffer.concat(chunks).toString('utf8'));
    };
    const onError = (): void => {
      cleanup();
      reject(new Error('socket error'));
    };
    socket.on('data', onData);
    socket.on('end', onEnd);
    socket.on('error', onError);
    socket.resume();
  });
}

/** Resolve true when the socket closes/errors/ends within the window. */
function closesWithin(socket: Socket, timeoutMs = 1500): Promise<boolean> {
  return new Promise((resolve) => {
    let done = false;
    let timer: NodeJS.Timeout | undefined;
    const finish = (value: boolean): void => {
      if (done) return;
      done = true;
      if (timer !== undefined) clearTimeout(timer);
      socket.off('close', onClose);
      socket.off('error', onClose);
      socket.off('end', onClose);
      resolve(value);
    };
    const onClose = (): void => finish(true);
    socket.once('close', onClose);
    socket.once('error', onClose);
    socket.once('end', onClose);
    timer = setTimeout(() => finish(false), timeoutMs);
    socket.resume();
  });
}

/** Sends a valid length frame followed by a payload whose AEAD tag is corrupted. */
async function startSsTamperProxy(cipherName: string, pass: string): Promise<number> {
  const keyLen = 32;
  const nodeCipher = cipherName === 'chacha20-ietf-poly1305' ? 'chacha20-poly1305' : cipherName;
  const masterKey = ssMasterKey(pass, keyLen);
  const server = createServer((socket) => {
    trackSocket(socket);
    let buffer = Buffer.alloc(0);
    let sent = false;
    const sendTampered = (): void => {
      if (sent) return;
      sent = true;
      const salt = crypto.randomBytes(keyLen);
      const encSubkey = ssSubkey(masterKey, salt, keyLen);
      const encNonce = Buffer.alloc(12);
      const lenBlock = Buffer.alloc(2);
      lenBlock.writeUInt16BE(4, 0);
      socket.write(
        Buffer.concat([
          salt,
          ssSeal(nodeCipher, encSubkey, encNonce, lenBlock),
          Buffer.alloc(4 + 16, 0x41),
        ]),
      );
    };
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, Buffer.from(chunk)]);
      if (!sent && buffer.length >= keyLen) sendTampered();
    });
    socket.on('error', () => {});
  });
  return listen(server);
}

/**
 * Sends `initial` encrypted frames immediately, then one tail frame after `tailDelayMs`.
 * Used to reproduce the last-frame push(false) + empty decBuffer backpressure edge.
 */
async function startSsChunkSequenceProxy(
  cipherName: string,
  pass: string,
  initial: readonly Buffer[],
  tailDelayMs: number,
  tail: Buffer,
): Promise<number> {
  const keyLen = 32;
  const nodeCipher = cipherName === 'chacha20-ietf-poly1305' ? 'chacha20-poly1305' : cipherName;
  const masterKey = ssMasterKey(pass, keyLen);
  const server = createServer((socket) => {
    trackSocket(socket);
    let buffer = Buffer.alloc(0);
    let started = false;
    const sendFrame = (encSubkey: Buffer, encNonce: Buffer, plaintext: Buffer): void => {
      const lenBlock = Buffer.alloc(2);
      lenBlock.writeUInt16BE(plaintext.length, 0);
      socket.write(
        Buffer.concat([
          ssSeal(nodeCipher, encSubkey, encNonce, lenBlock),
          ssSeal(nodeCipher, encSubkey, encNonce, plaintext),
        ]),
      );
    };
    socket.on('data', (chunk) => {
      if (started) return;
      buffer = Buffer.concat([buffer, Buffer.from(chunk)]);
      if (buffer.length < keyLen) return;
      started = true;
      const salt = crypto.randomBytes(keyLen);
      const encSubkey = ssSubkey(masterKey, salt, keyLen);
      const encNonce = Buffer.alloc(12);
      socket.write(salt);
      for (const plaintext of initial) sendFrame(encSubkey, encNonce, plaintext);
      const delay = setTimeout(() => {
        if (!socket.destroyed) sendFrame(encSubkey, encNonce, tail);
      }, tailDelayMs);
      delay.unref?.();
    });
    socket.on('error', () => {});
  });
  return listen(server);
}

// ---------------------------------------------------------------------------
// HTTP / HTTPS CONNECT stub
// ---------------------------------------------------------------------------

interface HttpProxyBehavior {
  mode?: 'ok' | 'hang' | 'auth';
  requiredAuthHeader?: string;
  failStatus?: number;
  failBody?: string;
}

interface HttpRecord {
  requestLine: string;
  headers: Record<string, string>;
}

async function startHttpProxy(behavior: HttpProxyBehavior = {}): Promise<{
  port: number;
  records: HttpRecord[];
}> {
  const records: HttpRecord[] = [];
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    trackSocket(socket);
    let buffer = Buffer.alloc(0);
    let tunnel = false;
    socket.on('data', (chunk) => {
      if (tunnel) {
        socket.write(chunk);
        return;
      }
      buffer = Buffer.concat([buffer, Buffer.from(chunk)]);
      const index = buffer.indexOf('\r\n\r\n');
      if (index < 0) return;
      const head = buffer.subarray(0, index).toString('latin1');
      const rest = buffer.subarray(index + 4);
      buffer = Buffer.alloc(0);
      const lines = head.split('\r\n');
      const requestLine = lines[0] ?? '';
      const headers: Record<string, string> = {};
      for (const line of lines.slice(1)) {
        const colon = line.indexOf(':');
        if (colon > 0) headers[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim();
      }
      records.push({ requestLine, headers });
      if (behavior.mode === 'hang') return;
      if (behavior.mode === 'auth' && headers['proxy-authorization'] !== behavior.requiredAuthHeader) {
        socket.write('HTTP/1.1 407 Proxy Authentication Required\r\nContent-Length: 0\r\n\r\n');
        socket.end();
        return;
      }
      if (behavior.failStatus !== undefined) {
        const body = behavior.failBody ?? '';
        socket.write(
          `HTTP/1.1 ${String(behavior.failStatus)} Error\r\nContent-Length: ${String(Buffer.byteLength(body))}\r\n\r\n${body}`,
        );
        socket.end();
        return;
      }
      tunnel = true;
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (rest.length > 0) socket.write(rest);
    });
    socket.on('end', () => {
      if (tunnel) socket.end('done');
    });
    socket.on('error', () => {});
  });
  return { port: await listen(server), records };
}

async function startHttpsProxy(behavior: HttpProxyBehavior = {}): Promise<{
  port: number;
  records: HttpRecord[];
}> {
  const records: HttpRecord[] = [];
  const server = createTlsServer({ key: TLS_KEY, cert: TLS_CERT, allowHalfOpen: true }, (socket) => {
    trackSocket(socket);
    let buffer = Buffer.alloc(0);
    let tunnel = false;
    socket.on('data', (chunk) => {
      if (tunnel) {
        socket.write(chunk);
        return;
      }
      buffer = Buffer.concat([buffer, Buffer.from(chunk)]);
      const index = buffer.indexOf('\r\n\r\n');
      if (index < 0) return;
      const head = buffer.subarray(0, index).toString('latin1');
      const rest = buffer.subarray(index + 4);
      buffer = Buffer.alloc(0);
      const lines = head.split('\r\n');
      const requestLine = lines[0] ?? '';
      const headers: Record<string, string> = {};
      for (const line of lines.slice(1)) {
        const colon = line.indexOf(':');
        if (colon > 0) headers[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim();
      }
      records.push({ requestLine, headers });
      if (behavior.mode === 'hang') return;
      if (behavior.mode === 'auth' && headers['proxy-authorization'] !== behavior.requiredAuthHeader) {
        socket.write('HTTP/1.1 407 Proxy Authentication Required\r\nContent-Length: 0\r\n\r\n');
        socket.end();
        return;
      }
      tunnel = true;
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (rest.length > 0) socket.write(rest);
    });
    socket.on('end', () => {
      if (tunnel) socket.end('done');
    });
    socket.on('error', () => {});
  });
  server.on('tlsClientError', () => {});
  server.on('connection', (socket) => trackSocket(socket as Socket));
  return { port: await listen(server), records };
}

// ---------------------------------------------------------------------------
// SOCKS5 stub (plain and over TLS)
// ---------------------------------------------------------------------------

interface SocksAuth {
  username: string;
  password: string;
}

interface SocksBehavior {
  requireAuth?: SocksAuth;
  methodOverride?: number;
  replyCode?: number;
  hang?: boolean;
  /** RFC 1929 reply VER override (must be 0x01). */
  authReplyVersion?: number;
  /** RFC 1928 reply RSV override (must be 0x00). */
  headerRsv?: number;
}

interface SocksRecord {
  atyp: number;
  host: string;
  port: number;
  method: number;
}

function handleSocks(socket: Socket, behavior: SocksBehavior, records: SocksRecord[]): void {
  trackSocket(socket);
  let buffer = Buffer.alloc(0);
  let stage: 'greeting' | 'auth' | 'request' | 'tunnel' = 'greeting';
  let method = 0;
  socket.on('data', (chunk) => {
    if (stage === 'tunnel') {
      socket.write(chunk);
      return;
    }
    buffer = Buffer.concat([buffer, Buffer.from(chunk)]);
    for (;;) {
      if (stage === 'greeting') {
        if (buffer.length < 2) return;
        const ver = buffer[0] ?? 0;
        const count = buffer[1] ?? 0;
        if (ver !== 5) {
          socket.destroy();
          return;
        }
        if (buffer.length < 2 + count) return;
        const methods = Array.from(buffer.subarray(2, 2 + count));
        buffer = buffer.subarray(2 + count);
        if (behavior.hang) return;
        let chosen: number;
        if (behavior.methodOverride !== undefined) chosen = behavior.methodOverride;
        else if (behavior.requireAuth !== undefined) chosen = methods.includes(2) ? 2 : 0xff;
        else chosen = methods.includes(0) ? 0 : 0xff;
        method = chosen;
        socket.write(Buffer.from([5, chosen]));
        if (chosen === 0xff) {
          socket.end();
          return;
        }
        stage = chosen === 2 ? 'auth' : 'request';
        continue;
      }
      if (stage === 'auth') {
        if (buffer.length < 2) return;
        const ver = buffer[0] ?? 0;
        const ulen = buffer[1] ?? 0;
        if (buffer.length < 2 + ulen + 1) return;
        const user = buffer.subarray(2, 2 + ulen).toString('utf8');
        const plen = buffer[2 + ulen] ?? 0;
        if (buffer.length < 3 + ulen + plen) return;
        const pass = buffer.subarray(3 + ulen, 3 + ulen + plen).toString('utf8');
        buffer = buffer.subarray(3 + ulen + plen);
        const ok =
          ver === 1 &&
          behavior.requireAuth !== undefined &&
          user === behavior.requireAuth.username &&
          pass === behavior.requireAuth.password;
        socket.write(Buffer.from([behavior.authReplyVersion ?? 1, ok ? 0 : 1]));
        if (!ok) {
          socket.end();
          return;
        }
        stage = 'request';
        continue;
      }
      if (stage === 'request') {
        if (buffer.length < 4) return;
        const atyp = buffer[3] ?? 0;
        let addrLen: number;
        if (atyp === 1) addrLen = 4;
        else if (atyp === 4) addrLen = 16;
        else if (atyp === 3) {
          if (buffer.length < 5) return;
          addrLen = 1 + (buffer[4] ?? 0);
        } else {
          socket.destroy();
          return;
        }
        const total = 4 + addrLen + 2;
        if (buffer.length < total) return;
        let host: string;
        if (atyp === 3) host = buffer.subarray(5, 5 + addrLen - 1).toString('utf8');
        else if (atyp === 1) host = Array.from(buffer.subarray(4, 8)).join('.');
        else host = 'ipv6';
        const port = buffer.readUInt16BE(4 + addrLen);
        buffer = buffer.subarray(total);
        records.push({ atyp, host, port, method });
        const code = behavior.replyCode ?? 0;
        if (code !== 0) {
          socket.write(Buffer.from([5, code, behavior.headerRsv ?? 0, 1, 0, 0, 0, 0, 0, 0]));
          socket.end();
          return;
        }
        socket.write(Buffer.from([5, 0, behavior.headerRsv ?? 0, 1, 0, 0, 0, 0, 0, 0]));
        stage = 'tunnel';
        if (buffer.length > 0) socket.write(buffer);
        return;
      }
    }
  });
  socket.on('end', () => {
    if (stage === 'tunnel') socket.end('done');
  });
  socket.on('error', () => {});
}

async function startSocksProxy(behavior: SocksBehavior = {}): Promise<{
  port: number;
  records: SocksRecord[];
}> {
  const records: SocksRecord[] = [];
  const server = createServer({ allowHalfOpen: true }, (socket) => handleSocks(socket, behavior, records));
  return { port: await listen(server), records };
}

async function startSocksTlsProxy(behavior: SocksBehavior = {}): Promise<{
  port: number;
  records: SocksRecord[];
}> {
  const records: SocksRecord[] = [];
  const server = createTlsServer({ key: TLS_KEY, cert: TLS_CERT, allowHalfOpen: true }, (socket) =>
    handleSocks(socket, behavior, records),
  );
  server.on('tlsClientError', () => {});
  server.on('connection', (socket) => trackSocket(socket as Socket));
  return { port: await listen(server), records };
}

// ---------------------------------------------------------------------------
// Trojan stub
// ---------------------------------------------------------------------------

interface TrojanRecord {
  hash: string;
  cmd: number;
  atyp: number;
  host: string;
  port: number;
}

async function startTrojanProxy(expectedPass: string): Promise<{
  port: number;
  records: TrojanRecord[];
}> {
  const records: TrojanRecord[] = [];
  const expectedHash = crypto.createHash('sha224').update(expectedPass, 'utf8').digest('hex');
  const server = createTlsServer({ key: TLS_KEY, cert: TLS_CERT, allowHalfOpen: true }, (socket) => {
    trackSocket(socket);
    let buffer = Buffer.alloc(0);
    let stage: 'hash' | 'request' | 'tunnel' = 'hash';
    let hash = '';
    socket.on('data', (chunk) => {
      if (stage === 'tunnel') {
        socket.write(chunk);
        return;
      }
      buffer = Buffer.concat([buffer, Buffer.from(chunk)]);
      for (;;) {
        if (stage === 'hash') {
          const index = buffer.indexOf('\r\n');
          if (index < 0) return;
          hash = buffer.subarray(0, index).toString('latin1');
          buffer = buffer.subarray(index + 2);
          stage = 'request';
        }
        if (stage === 'request') {
          if (buffer.length < 2) return;
          const cmd = buffer[0] ?? 0;
          const atyp = buffer[1] ?? 0;
          let addrLen: number;
          if (atyp === 1) addrLen = 4;
          else if (atyp === 4) addrLen = 16;
          else if (atyp === 3) {
            if (buffer.length < 3) return;
            addrLen = 1 + (buffer[2] ?? 0);
          } else {
            socket.destroy();
            return;
          }
          const total = 2 + addrLen + 2 + 2;
          if (buffer.length < total) return;
          let host: string;
          if (atyp === 3) host = buffer.subarray(3, 3 + addrLen - 1).toString('utf8');
          else if (atyp === 1) host = Array.from(buffer.subarray(2, 6)).join('.');
          else host = 'ipv6';
          const port = buffer.readUInt16BE(2 + addrLen);
          const trailer = buffer.subarray(2 + addrLen + 2, total).toString('latin1');
          buffer = buffer.subarray(total);
          records.push({ hash, cmd, atyp, host, port });
          if (hash !== expectedHash || trailer !== '\r\n') {
            socket.destroy();
            return;
          }
          stage = 'tunnel';
          if (buffer.length > 0) socket.write(buffer);
          return;
        }
      }
    });
    socket.on('end', () => {
      if (stage === 'tunnel') socket.end('done');
    });
    socket.on('error', () => {});
  });
  server.on('tlsClientError', () => {});
  server.on('connection', (socket) => trackSocket(socket as Socket));
  return { port: await listen(server), records };
}

// ---------------------------------------------------------------------------
// Shadowsocks AEAD stub (independent server-side implementation)
// ---------------------------------------------------------------------------

function ssMasterKey(pass: string, keyLen: number): Buffer {
  const passBytes = Buffer.from(pass, 'utf8');
  const parts: Buffer[] = [];
  let prev = Buffer.alloc(0);
  let total = 0;
  while (total < keyLen) {
    prev = crypto.createHash('md5').update(Buffer.concat([prev, passBytes])).digest();
    parts.push(prev);
    total += prev.length;
  }
  return Buffer.concat(parts).subarray(0, keyLen);
}

function ssSubkey(masterKey: Buffer, salt: Buffer, keyLen: number): Buffer {
  return Buffer.from(
    crypto.hkdfSync('sha1', masterKey, salt, Buffer.from('ss-subkey', 'utf8'), keyLen),
  );
}

function ssIncrement(nonce: Buffer): void {
  for (let i = 0; i < nonce.length; i += 1) {
    nonce[i] = ((nonce[i] ?? 0) + 1) & 0xff;
    if (nonce[i] !== 0) break;
  }
}

interface AeadCipher {
  getAuthTag(): Buffer;
}
interface AeadDecipher {
  setAuthTag(tag: Buffer): void;
}

function ssSeal(nodeCipher: string, subkey: Buffer, nonce: Buffer, plaintext: Buffer): Buffer {
  const cipher = crypto.createCipheriv(nodeCipher, subkey, nonce) as crypto.Cipheriv & AeadCipher;
  const body = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  ssIncrement(nonce);
  return Buffer.concat([body, tag]);
}

function ssOpen(nodeCipher: string, subkey: Buffer, nonce: Buffer, sealed: Buffer): Buffer {
  const tag = sealed.subarray(sealed.length - 16);
  const body = sealed.subarray(0, sealed.length - 16);
  const decipher = crypto.createDecipheriv(nodeCipher, subkey, nonce) as crypto.Decipheriv & AeadDecipher;
  decipher.setAuthTag(tag);
  const out = Buffer.concat([decipher.update(body), decipher.final()]);
  ssIncrement(nonce);
  return out;
}

interface SsRecord {
  atyp: number;
  host: string;
  port: number;
}

function parseSocksAddr(block: Buffer): SsRecord {
  const atyp = block[0] ?? 0;
  if (atyp === 3) {
    const len = block[1] ?? 0;
    const host = block.subarray(2, 2 + len).toString('utf8');
    return { atyp, host, port: block.readUInt16BE(2 + len) };
  }
  if (atyp === 1) {
    return { atyp, host: Array.from(block.subarray(1, 5)).join('.'), port: block.readUInt16BE(5) };
  }
  throw new Error('unexpected atyp');
}

const SS_MAX_CHUNK_LEN = 0x3fff;

async function startSsProxy(
  cipherName: string,
  pass: string,
): Promise<{ port: number; records: SsRecord[] }> {
  const records: SsRecord[] = [];
  const keyLen = 32;
  const nodeCipher = cipherName === 'chacha20-ietf-poly1305' ? 'chacha20-poly1305' : cipherName;
  const masterKey = ssMasterKey(pass, keyLen);
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    trackSocket(socket);
    let buffer = Buffer.alloc(0);
    let decSubkey: Buffer | null = null;
    const decNonce = Buffer.alloc(12);
    let encSubkey: Buffer | null = null;
    const encNonce = Buffer.alloc(12);
    let addressParsed = false;
    let decState: 'length' | 'payload' = 'length';
    let decPayloadLen = 0;
    /** Standard SIP004: AEAD(2B length) then AEAD(payload), nonce++ twice per frame. */
    const sendData = (plaintext: Buffer): void => {
      if (encSubkey === null) {
        const salt = crypto.randomBytes(keyLen);
        encSubkey = ssSubkey(masterKey, salt, keyLen);
        socket.write(salt);
      }
      for (let offset = 0; offset < plaintext.length; offset += SS_MAX_CHUNK_LEN) {
        const slice = plaintext.subarray(offset, offset + SS_MAX_CHUNK_LEN);
        const lenBlock = Buffer.alloc(2);
        lenBlock.writeUInt16BE(slice.length, 0);
        socket.write(
          Buffer.concat([
            ssSeal(nodeCipher, encSubkey, encNonce, lenBlock),
            ssSeal(nodeCipher, encSubkey, encNonce, slice),
          ]),
        );
      }
    };
    const fail = (): void => {
      socket.destroy();
    };
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, Buffer.from(chunk)]);
      for (;;) {
        if (decSubkey === null) {
          if (buffer.length < keyLen) return;
          const salt = buffer.subarray(0, keyLen);
          buffer = buffer.subarray(keyLen);
          decSubkey = ssSubkey(masterKey, salt, keyLen);
        }
        if (decState === 'length') {
          if (buffer.length < 2 + 16) return;
          const sealed = buffer.subarray(0, 2 + 16);
          buffer = buffer.subarray(2 + 16);
          let lenBuf: Buffer;
          try {
            lenBuf = ssOpen(nodeCipher, decSubkey, decNonce, sealed);
          } catch {
            fail();
            return;
          }
          const len = lenBuf.length === 2 ? lenBuf.readUInt16BE(0) : 0;
          if (len < 1 || len > SS_MAX_CHUNK_LEN) {
            fail();
            return;
          }
          decPayloadLen = len;
          decState = 'payload';
        }
        if (decState === 'payload') {
          const total = decPayloadLen + 16;
          if (buffer.length < total) return;
          const sealed = buffer.subarray(0, total);
          buffer = buffer.subarray(total);
          let plaintext: Buffer;
          try {
            plaintext = ssOpen(nodeCipher, decSubkey, decNonce, sealed);
          } catch {
            fail();
            return;
          }
          decState = 'length';
          decPayloadLen = 0;
          if (!addressParsed) {
            try {
              records.push(parseSocksAddr(plaintext));
            } catch {
              fail();
              return;
            }
            addressParsed = true;
            continue;
          }
          sendData(plaintext);
        }
      }
    });
    socket.on('end', () => {
      if (addressParsed) {
        try {
          sendData(Buffer.from('done'));
        } catch {
          // ignore
        }
      }
      socket.end();
    });
    socket.on('error', () => {});
  });
  return { port: await listen(server), records };
}

/**
 * A rogue Shadowsocks server that completes the salt exchange and then sends one crafted
 * length frame (zero or > 0x3FFF) so the client's SIP004 validation is exercised directly.
 */
async function startRogueSsProxy(
  cipherName: string,
  pass: string,
  length: number,
): Promise<number> {
  const keyLen = 32;
  const nodeCipher = cipherName === 'chacha20-ietf-poly1305' ? 'chacha20-poly1305' : cipherName;
  const masterKey = ssMasterKey(pass, keyLen);
  const server = createServer((socket) => {
    trackSocket(socket);
    let buffer = Buffer.alloc(0);
    let sent = false;
    const sendBadFrame = (): void => {
      if (sent) return;
      sent = true;
      const salt = crypto.randomBytes(keyLen);
      const encSubkey = ssSubkey(masterKey, salt, keyLen);
      const encNonce = Buffer.alloc(12);
      const lenBlock = Buffer.alloc(2);
      lenBlock.writeUInt16BE(length, 0);
      socket.write(
        Buffer.concat([salt, ssSeal(nodeCipher, encSubkey, encNonce, lenBlock)]),
      );
    };
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, Buffer.from(chunk)]);
      if (!sent && buffer.length >= keyLen) sendBadFrame();
    });
    socket.on('error', () => {});
  });
  return listen(server);
}

// ---------------------------------------------------------------------------
// HTTP / HTTPS
// ---------------------------------------------------------------------------

const TARGET = { host: 'example.test', port: 443 };

function baseConfig(port: number, overrides: Partial<EgressClientConfig> = {}): EgressClientConfig {
  return { host: '127.0.0.1', port, username: 'user', password: 'secret-pass', ...overrides };
}

describe('http CONNECT client', () => {
  it('sends CONNECT + Basic auth, tunnels an echo and forwards half-close', async () => {
    const proxy = await startHttpProxy();
    const result = await dialThroughHttp(baseConfig(proxy.port), TARGET);
    expect(result.remoteDns).toBe(true);
    expect(proxy.records[0]?.requestLine).toBe('CONNECT example.test:443 HTTP/1.1');
    expect(proxy.records[0]?.headers['proxy-authorization']).toBe(
      `Basic ${Buffer.from('user:secret-pass').toString('base64')}`,
    );

    result.socket.write('ping');
    expect((await readExactly(result.socket, 4)).toString('utf8')).toBe('ping');
    result.socket.destroy();

    const half = await dialThroughHttp(baseConfig(proxy.port), TARGET);
    half.socket.write('hi');
    half.socket.end();
    expect(await readUntilEnd(half.socket)).toBe('hidone');
    half.socket.destroy();
  });

  it('omits Proxy-Authorization when there is no credential', async () => {
    const proxy = await startHttpProxy();
    const result = await dialThroughHttp(baseConfig(proxy.port, { username: undefined, password: undefined }), TARGET);
    expect(proxy.records[0]?.headers['proxy-authorization']).toBeUndefined();
    result.socket.destroy();
  });

  it('maps 407 to auth, 500 to proxy_handshake, and never leaks a credential', async () => {
    const authProxy = await startHttpProxy({
      mode: 'auth',
      requiredAuthHeader: 'Basic wrong',
    });
    await expect(dialThroughHttp(baseConfig(authProxy.port), TARGET)).rejects.toMatchObject({
      code: 'auth',
    });

    const failProxy = await startHttpProxy({ failStatus: 500, failBody: 'user:secret-pass leaked' });
    const error = await dialThroughHttp(baseConfig(failProxy.port), TARGET).catch((caught) => caught);
    expect(error).toBeInstanceOf(EgressClientError);
    expect((error as EgressClientError).code).toBe('proxy_handshake');
    expect((error as EgressClientError).message).not.toContain('secret-pass');
    expect((error as EgressClientError).message).not.toContain('user');
  });

  it('times out a stalled proxy handshake', async () => {
    const proxy = await startHttpProxy({ mode: 'hang' });
    await expect(
      dialThroughHttp(baseConfig(proxy.port), TARGET, { timeoutMs: 80 }),
    ).rejects.toMatchObject({ code: 'timeout' });
  });

  it('refuses an overlong response header without buffering it unboundedly', async () => {
    const server = createServer((socket) => {
      trackSocket(socket);
      socket.on('error', () => {});
      socket.write('HTTP/1.1 200 OK\r\nX-Pad: ');
      socket.write('A'.repeat(40_000));
    });
    const port = await listen(server);
    const error = await dialThroughHttp(baseConfig(port), TARGET, { timeoutMs: 2000 }).catch(
      (caught) => caught,
    );
    expect(error).toBeInstanceOf(EgressClientError);
    expect((error as EgressClientError).code).toBe('proxy_handshake');
    expect((error as EgressClientError).message).toContain('上限');
  });

  it('applies a hard deadline even when the proxy drips bytes slowly', async () => {
    const server = createServer((socket) => {
      trackSocket(socket);
      socket.on('error', () => {});
      socket.write('HTTP/1.1 200 OK\r\n');
      const drip = setInterval(() => {
        if (socket.destroyed) {
          clearInterval(drip);
          return;
        }
        socket.write('X');
      }, 15);
      socket.once('close', () => clearInterval(drip));
    });
    const port = await listen(server);
    const startedAt = Date.now();
    const error = await dialThroughHttp(baseConfig(port), TARGET, { timeoutMs: 120 }).catch(
      (caught) => caught,
    );
    expect(error).toBeInstanceOf(EgressClientError);
    expect((error as EgressClientError).code).toBe('timeout');
    expect(Date.now() - startedAt).toBeLessThan(1500);
  });

  it('rejects CRLF injection in target.host and out-of-range ports locally', async () => {
    const proxy = await startHttpProxy();
    await expect(
      dialThroughHttp(baseConfig(proxy.port), { host: 'evil.test\r\nX: 1', port: 443 }),
    ).rejects.toMatchObject({ code: 'error', message: '目标地址无效' });
    await expect(
      dialThroughHttp(baseConfig(proxy.port), { host: 'evil.test', port: 70000 }),
    ).rejects.toMatchObject({ code: 'error', message: '目标端口无效' });
    await expect(
      dialThroughHttp(baseConfig(proxy.port), { host: 'evil.test', port: 0 }),
    ).rejects.toMatchObject({ code: 'error', message: '目标端口无效' });
    await expect(
      dialThroughHttp(baseConfig(proxy.port), { host: 'bad host', port: 443 }),
    ).rejects.toMatchObject({ code: 'error', message: '目标地址无效' });
    expect(proxy.records).toHaveLength(0);
    expect(() => encodeSocksAddress('example.test', 0)).toThrow();
    expect(() => encodeSocksAddress('example.test', 65536)).toThrow();
    expect(() => encodeSocksAddress('', 443)).toThrow();
  });
});

describe('https CONNECT client', () => {
  it('wraps CONNECT in TLS, tunnels an echo and half-close', async () => {
    const proxy = await startHttpsProxy();
    const result = await dialThroughHttps(baseConfig(proxy.port), TARGET, { rejectUnauthorized: false });
    expect(result.remoteDns).toBe(true);
    expect(proxy.records[0]?.requestLine).toBe('CONNECT example.test:443 HTTP/1.1');
    result.socket.write('ping');
    expect((await readExactly(result.socket, 4)).toString('utf8')).toBe('ping');
    result.socket.destroy();

    const half = await dialThroughHttps(baseConfig(proxy.port), TARGET, { rejectUnauthorized: false });
    half.socket.write('hi');
    half.socket.end();
    expect(await readUntilEnd(half.socket)).toBe('hidone');
    half.socket.destroy();
  });

  it('maps 407 to auth and never leaks a credential', async () => {
    const proxy = await startHttpsProxy({ mode: 'auth', requiredAuthHeader: 'Basic wrong' });
    const error = await dialThroughHttps(baseConfig(proxy.port), TARGET, { rejectUnauthorized: false }).catch(
      (caught) => caught,
    );
    expect((error as EgressClientError).code).toBe('auth');
    expect((error as EgressClientError).message).not.toContain('secret-pass');
  });

  it('times out a stalled TLS proxy handshake', async () => {
    const proxy = await startHttpsProxy({ mode: 'hang' });
    await expect(
      dialThroughHttps(baseConfig(proxy.port), TARGET, { rejectUnauthorized: false, timeoutMs: 80 }),
    ).rejects.toMatchObject({ code: 'timeout' });
  });

  it('rejects a self-signed proxy certificate under the production default', async () => {
    const proxy = await startHttpsProxy();
    const error = await dialThroughHttps(baseConfig(proxy.port), TARGET).catch((caught) => caught);
    expect(error).toBeInstanceOf(EgressClientError);
    expect((error as EgressClientError).code).toBe('tls');
  });
});

// ---------------------------------------------------------------------------
// SOCKS5 / SOCKS5+TLS
// ---------------------------------------------------------------------------

describe('socks5 client', () => {
  it('sends a domain unchanged (socks5h), tunnels echo and half-close', async () => {
    const proxy = await startSocksProxy();
    const result = await dialThroughSocks5(baseConfig(proxy.port), TARGET);
    expect(result.remoteDns).toBe(true);
    expect(proxy.records[0]).toMatchObject({ atyp: 3, host: 'example.test', port: 443, method: 0 });

    result.socket.write('ping');
    expect((await readExactly(result.socket, 4)).toString('utf8')).toBe('ping');
    result.socket.destroy();

    const half = await dialThroughSocks5(baseConfig(proxy.port), TARGET);
    half.socket.write('hi');
    half.socket.end();
    expect(await readUntilEnd(half.socket)).toBe('hidone');
    half.socket.destroy();
  });

  it('authenticates with username and password', async () => {
    const proxy = await startSocksProxy({ requireAuth: { username: 'user', password: 'secret-pass' } });
    const result = await dialThroughSocks5(baseConfig(proxy.port), TARGET);
    expect(proxy.records[0]).toMatchObject({ method: 2, host: 'example.test' });
    result.socket.destroy();
  });

  it('maps auth failure and missing credentials to auth, without leaking', async () => {
    const wrong = await startSocksProxy({ requireAuth: { username: 'user', password: 'other' } });
    const error = await dialThroughSocks5(baseConfig(wrong.port), TARGET).catch((caught) => caught);
    expect((error as EgressClientError).code).toBe('auth');
    expect((error as EgressClientError).message).not.toContain('secret-pass');

    const needsAuth = await startSocksProxy({ requireAuth: { username: 'user', password: 'secret-pass' } });
    const error2 = await dialThroughSocks5(
      baseConfig(needsAuth.port, { username: undefined, password: undefined }),
      TARGET,
    ).catch((caught) => caught);
    expect((error2 as EgressClientError).code).toBe('auth');
  });

  it('maps REP 0x02 and 0x05 to proxy_handshake', async () => {
    for (const code of [2, 5]) {
      const proxy = await startSocksProxy({ replyCode: code });
      const error = await dialThroughSocks5(baseConfig(proxy.port), TARGET).catch((caught) => caught);
      expect((error as EgressClientError).code).toBe('proxy_handshake');
      expect((error as EgressClientError).message).not.toContain('secret-pass');
    }
  });

  it('times out a stalled handshake', async () => {
    const proxy = await startSocksProxy({ hang: true });
    await expect(
      dialThroughSocks5(baseConfig(proxy.port), TARGET, { timeoutMs: 80 }),
    ).rejects.toMatchObject({ code: 'timeout' });
  });

  it('validates RFC 1929 auth reply VER and RFC 1928 reply RSV', async () => {
    const badAuthVer = await startSocksProxy({
      requireAuth: { username: 'user', password: 'secret-pass' },
      authReplyVersion: 0x02,
    });
    await expect(
      dialThroughSocks5(baseConfig(badAuthVer.port), TARGET),
    ).rejects.toMatchObject({ code: 'proxy_handshake', message: '代理认证响应版本无效' });

    const badRsv = await startSocksProxy({ headerRsv: 0x01 });
    await expect(
      dialThroughSocks5(baseConfig(badRsv.port), TARGET),
    ).rejects.toMatchObject({ code: 'proxy_handshake', message: '代理响应保留字段无效' });
  });
});

describe('socks5+tls client', () => {
  it('runs SOCKS5 over TLS, tunnels echo and half-close', async () => {
    const proxy = await startSocksTlsProxy();
    const result = await dialThroughSocks5Tls(baseConfig(proxy.port), TARGET, { rejectUnauthorized: false });
    expect(result.remoteDns).toBe(true);
    expect(proxy.records[0]).toMatchObject({ atyp: 3, host: 'example.test', port: 443 });
    result.socket.write('ping');
    expect((await readExactly(result.socket, 4)).toString('utf8')).toBe('ping');
    result.socket.destroy();

    const half = await dialThroughSocks5Tls(baseConfig(proxy.port), TARGET, { rejectUnauthorized: false });
    half.socket.write('hi');
    half.socket.end();
    expect(await readUntilEnd(half.socket)).toBe('hidone');
    half.socket.destroy();
  });

  it('maps auth failure to auth and times out a stalled handshake', async () => {
    const authProxy = await startSocksTlsProxy({ requireAuth: { username: 'user', password: 'other' } });
    const error = await dialThroughSocks5Tls(baseConfig(authProxy.port), TARGET, {
      rejectUnauthorized: false,
    }).catch((caught) => caught);
    expect((error as EgressClientError).code).toBe('auth');

    const hangProxy = await startSocksTlsProxy({ hang: true });
    await expect(
      dialThroughSocks5Tls(baseConfig(hangProxy.port), TARGET, {
        rejectUnauthorized: false,
        timeoutMs: 80,
      }),
    ).rejects.toMatchObject({ code: 'timeout' });
  });
});

// ---------------------------------------------------------------------------
// Trojan
// ---------------------------------------------------------------------------

describe('trojan client', () => {
  it('writes the SHA224 header and address block, tunnels echo and half-close', async () => {
    const proxy = await startTrojanProxy('secret-pass');
    const result = await dialThroughTrojan(baseConfig(proxy.port), TARGET, { rejectUnauthorized: false });
    expect(result.remoteDns).toBe(true);
    result.socket.write('ping');
    expect((await readExactly(result.socket, 4)).toString('utf8')).toBe('ping');
    result.socket.destroy();
    const expectedHash = crypto.createHash('sha224').update('secret-pass', 'utf8').digest('hex');
    expect(proxy.records[0]).toEqual({
      hash: expectedHash,
      cmd: 1,
      atyp: 3,
      host: 'example.test',
      port: 443,
    });

    const half = await dialThroughTrojan(baseConfig(proxy.port), TARGET, { rejectUnauthorized: false });
    half.socket.write('hi');
    half.socket.end();
    expect(await readUntilEnd(half.socket)).toBe('hidone');
    half.socket.destroy();
  });

  it('surfaces a wrong credential as a connection close (no leak)', async () => {
    const proxy = await startTrojanProxy('correct-pass');
    const result = await dialThroughTrojan(baseConfig(proxy.port), TARGET, { rejectUnauthorized: false });
    const closed = closesWithin(result.socket);
    result.socket.write('probe');
    expect(await closed).toBe(true);
    expect(proxy.records[0]?.hash).not.toBe(
      crypto.createHash('sha224').update('correct-pass', 'utf8').digest('hex'),
    );
    expect(proxy.records[0]?.hash).not.toContain('secret-pass');
  });

  it('times out a TLS handshake that never completes', async () => {
    const silent = createServer((socket) => {
      trackSocket(socket);
    });
    const port = await listen(silent);
    await expect(
      dialThroughTrojan(baseConfig(port), TARGET, { rejectUnauthorized: false, timeoutMs: 80 }),
    ).rejects.toMatchObject({ code: 'timeout' });
  });
});

// ---------------------------------------------------------------------------
// Shadowsocks AEAD
// ---------------------------------------------------------------------------

describe.each(['aes-256-gcm', 'chacha20-ietf-poly1305'])('shadowsocks AEAD (%s)', (cipherName) => {
  it('encrypts chunks and the first-block address, tunnels echo and half-close', async () => {
    const proxy = await startSsProxy(cipherName, 'secret-pass');
    const config = baseConfig(proxy.port, {
      username: undefined,
      extra: { cipher: cipherName },
    });
    const result = await dialThroughSs(config, TARGET);
    expect(result.remoteDns).toBe(true);
    result.socket.write('ping');
    expect((await readExactly(result.socket, 4)).toString('utf8')).toBe('ping');
    result.socket.destroy();
    expect(proxy.records[0]).toEqual({ atyp: 3, host: 'example.test', port: 443 });

    const half = await dialThroughSs(config, TARGET);
    half.socket.write('hi');
    half.socket.end();
    expect(await readUntilEnd(half.socket)).toBe('hidone');
    half.socket.destroy();
  });

  it('closes on a wrong credential without leaking it', async () => {
    const proxy = await startSsProxy(cipherName, 'correct-pass');
    const config = baseConfig(proxy.port, {
      username: undefined,
      password: 'wrong-pass',
      extra: { cipher: cipherName },
    });
    const result = await dialThroughSs(config, TARGET);
    const closed = closesWithin(result.socket);
    result.socket.write('ping');
    expect(await closed).toBe(true);
  });

  it('splits > 16383B and > 65535B writes into SIP004 frames and reassembles them', async () => {
    const proxy = await startSsProxy(cipherName, 'secret-pass');
    const config = baseConfig(proxy.port, {
      username: undefined,
      extra: { cipher: cipherName },
    });
    for (const size of [20_000, 70_000]) {
      const result = await dialThroughSs(config, TARGET);
      const payload = Buffer.alloc(size, 0x61);
      result.socket.write(payload);
      const echoed = await readExactly(result.socket, size, 5000);
      expect(echoed.equals(payload)).toBe(true);
      result.socket.destroy();
    }
  });

  it('rejects a zero-length or overlong SIP004 length frame', async () => {
    for (const badLength of [0, 0x4000]) {
      const port = await startRogueSsProxy(cipherName, 'secret-pass', badLength);
      const result = await dialThroughSs(
        baseConfig(port, { username: undefined, extra: { cipher: cipherName } }),
        TARGET,
      );
      expect(await closesWithin(result.socket)).toBe(true);
      result.socket.destroy();
    }
  });

  it('rejects a tampered payload AEAD tag', async () => {
    const port = await startSsTamperProxy(cipherName, 'secret-pass');
    const result = await dialThroughSs(
      baseConfig(port, { username: undefined, extra: { cipher: cipherName } }),
      TARGET,
    );
    expect(await closesWithin(result.socket)).toBe(true);
    result.socket.destroy();
  });

  it('resumes the raw socket when the push(false) frame leaves decBuffer empty', async () => {
    const initial = [Buffer.alloc(0x3fff, 0x31), Buffer.alloc(0x3fff, 0x32)];
    const port = await startSsChunkSequenceProxy(
      cipherName,
      'secret-pass',
      initial,
      40,
      Buffer.from('tail'),
    );
    const result = await dialThroughSs(
      baseConfig(port, { username: undefined, extra: { cipher: cipherName } }),
      TARGET,
    );
    const expected = initial.reduce((sum, chunk) => sum + chunk.length, 0) + 4;
    const received = await readExactly(result.socket, expected, 5000);
    expect(received.length).toBe(expected);
    expect(received.subarray(0, initial[0]?.length ?? 0).equals(initial[0] ?? Buffer.alloc(0))).toBe(
      true,
    );
    expect(received.subarray(-4).toString('utf8')).toBe('tail');
    result.socket.destroy();
  });

  it('round-trips a >1MiB payload with write/read backpressure', async () => {
    const proxy = await startSsProxy(cipherName, 'secret-pass');
    const config = baseConfig(proxy.port, {
      username: undefined,
      extra: { cipher: cipherName },
    });
    const result = await dialThroughSs(config, TARGET);
    const payload = Buffer.alloc(1024 * 1024 + 4096, 0x7a);
    result.socket.write(payload);
    const echoed = await readExactly(result.socket, payload.length, 15_000);
    expect(echoed.equals(payload)).toBe(true);
    result.socket.destroy();
  });
});

describe('shadowsocks decrypted buffer guard', () => {
  it('flags the next chunk when it would exceed MAX_DEC_BUFFER_BYTES', () => {
    expect(isDecBufferOverLimit(MAX_DEC_BUFFER_BYTES, 1)).toBe(true);
    expect(isDecBufferOverLimit(MAX_DEC_BUFFER_BYTES - 1, 1)).toBe(false);
    expect(isDecBufferOverLimit(0, MAX_DEC_BUFFER_BYTES + 1)).toBe(true);
  });
});

describe('shadowsocks local DNS (class L)', () => {
  it('resolves and checks locally, sends IPv4 and reports resolvedIps', async () => {
    const proxy = await startSsProxy('aes-256-gcm', 'secret-pass');
    const result = await dialThroughSs(
      baseConfig(proxy.port, { username: undefined, extra: { cipher: 'aes-256-gcm', dns: 'local' } }),
      TARGET,
      {
        resolveAndCheckHost: async () => ({
          ok: true,
          addresses: [{ address: '203.0.113.5', family: 4 }],
        }),
      },
    );
    expect(result.remoteDns).toBe(false);
    expect(result.resolvedIps).toEqual(['203.0.113.5']);
    result.socket.write('ping');
    expect((await readExactly(result.socket, 4)).toString('utf8')).toBe('ping');
    expect(proxy.records[0]).toEqual({ atyp: 1, host: '203.0.113.5', port: 443 });
    result.socket.destroy();
  });

  it('fails closed with dns stage when the local check rejects the host', async () => {
    const error = await dialThroughSs(
      baseConfig(1, { username: undefined, extra: { cipher: 'aes-256-gcm', dns: 'local' } }),
      TARGET,
      {
        resolveAndCheckHost: async () => ({ ok: false, detail: 'resolves to internal address' }),
      },
    ).catch((caught) => caught);
    expect((error as EgressClientError).code).toBe('dns');
    expect((error as EgressClientError).message).not.toContain('secret-pass');
  });
});

describe('redactProxyError', () => {
  it('strips a password and any URL credentials from an error message', () => {
    const text = redactProxyError(
      new Error('upstream refused http://user:secret-pass@proxy.test:8080 with secret-pass'),
      ['secret-pass', 'user'],
    );
    expect(text).not.toContain('secret-pass');
    expect(text).not.toContain('user');
    expect(text).toContain('***');
  });

  it('scrubs longest-first, nested causes, AggregateError, URL-encoded and Basic base64 forms', () => {
    const username = 'superb';
    const password = 'superb pass@word/1';
    const combined = `${username}:${password}`;
    const basic = Buffer.from(combined, 'utf8').toString('base64');
    const encoded = encodeURIComponent(password);
    const top = new Error(`Basic ${basic} leaked`, {
      cause: new Error(`encoded=${encoded}`, {
        cause: new Error(`raw ${password}`),
      }),
    });
    const aggregate = new AggregateError(
      [new Error(`agg ${username}`), new Error(`agg2 ${encoded}`)],
      'multi',
    );
    const text = redactProxyError(top, [username, password, combined]);
    expect(text).not.toContain(password);
    expect(text).not.toContain(username);
    expect(text).not.toContain(basic);
    expect(text).not.toContain(encoded);
    expect(text).toContain('***');

    const aggregateText = redactProxyError(aggregate, [username, password, combined]);
    expect(aggregateText).not.toContain(username);
    expect(aggregateText).not.toContain(encoded);
    expect(aggregateText).not.toContain(password);
  });

  it('stops walking a cause chain beyond 5 levels', () => {
    const secret = 'deep-secret';
    let nested: Error = new Error(`deep ${secret}`);
    for (let index = 0; index < 6; index += 1) {
      nested = new Error(`level ${String(index)}`, { cause: nested });
    }
    const text = redactProxyError(nested, [secret]);
    expect(text).toContain('层级过深');
    expect(text).not.toContain(secret);
  });
});
