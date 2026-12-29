/**
 * Unit tests for `createSelfhostEgressDialer` (Issue #57 M3b-1): selection → node resolution,
 * protocol dispatch, the sidecar fail-closed placeholder, probe stage classification, liveness
 * grace for ack-less tunnels, and credential redaction. No Docker, no DB, no internet.
 */
import crypto from 'node:crypto';
import { createServer, type Server, type Socket } from 'node:net';
import { createServer as createTlsServer } from 'node:tls';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createSelfhostEgressDialer,
  SIDECAR_PROTOCOL_MESSAGE,
  type DialerNodeConfig,
} from '../src/egress-dialer.js';
import type { EgressDialRequest } from '../src/egress-dialer.js';
import { createEgressPoolResolver } from '../src/egress-pool.js';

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

const servers: Server[] = [];
const sockets = new Set<Socket>();

afterEach(async () => {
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
        new Promise<void>((resolve) => {
          (server as unknown as { closeAllConnections?: () => void }).closeAllConnections?.();
          server.close(() => resolve());
        }),
    ),
  );
  servers.length = 0;
});

async function listen(server: Server): Promise<number> {
  servers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  if (typeof address !== 'object' || address === null) throw new Error('no address');
  return address.port;
}

function track(socket: Socket): void {
  sockets.add(socket);
  socket.once('close', () => sockets.delete(socket));
}

function readExactly(socket: Socket, count: number, timeoutMs = 2000): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    let buffer = Buffer.alloc(0);
    const timer = setTimeout(() => reject(new Error('read timeout')), timeoutMs);
    const onData = (chunk: Buffer): void => {
      buffer = Buffer.concat([buffer, chunk]);
      if (buffer.length >= count) {
        clearTimeout(timer);
        socket.off('data', onData);
        resolve(Buffer.from(buffer.subarray(0, count)));
      }
    };
    socket.on('data', onData);
    socket.resume();
  });
}

interface HttpProxy {
  port: number;
  records: Array<{ requestLine: string; headers: Record<string, string> }>;
}

async function startHttpProxy(
  behavior: { mode?: 'ok' | 'hang' | 'auth'; failStatus?: number; failBody?: string } = {},
): Promise<HttpProxy> {
  const records: HttpProxy['records'] = [];
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    track(socket);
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
      const lines = head.split('\r\n');
      const headers: Record<string, string> = {};
      for (const line of lines.slice(1)) {
        const colon = line.indexOf(':');
        if (colon > 0) headers[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim();
      }
      records.push({ requestLine: lines[0] ?? '', headers });
      if (behavior.mode === 'hang') return;
      if (behavior.mode === 'auth') {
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

async function closedPort(): Promise<number> {
  const server = createServer();
  const port = await listen(server);
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

function httpNode(port: number, overrides: Partial<DialerNodeConfig> = {}): DialerNodeConfig {
  return {
    protocol: 'http',
    host: '127.0.0.1',
    port,
    credential: { username: 'user', password: 'secret-pass' },
    ...overrides,
  };
}

/** Minimal SOCKS5 server that replies with a fixed REP code after the greeting. */
async function startSocksReplyProxy(replyCode: number): Promise<number> {
  const server = createServer((socket) => {
    track(socket);
    let greeted = false;
    socket.on('error', () => {});
    socket.on('data', (chunk: Buffer) => {
      if (greeted) return;
      if (chunk.length < 2) return;
      const count = chunk[1] ?? 0;
      if (chunk.length < 2 + count) return;
      greeted = true;
      socket.write(Buffer.from([5, 0]));
      socket.write(Buffer.from([5, replyCode, 0, 1, 0, 0, 0, 0, 0, 0]));
      if (replyCode !== 0) socket.end();
    });
  });
  return listen(server);
}

/** TLS Trojan stub that drops the connection when the request hash does not match. */
async function startTrojanRejectProxy(correctPass: string): Promise<number> {
  const expected = crypto.createHash('sha224').update(correctPass, 'utf8').digest('hex');
  const server = createTlsServer({ key: TLS_KEY, cert: TLS_CERT, allowHalfOpen: true }, (socket) => {
    track(socket);
    let buffer = Buffer.alloc(0);
    let checked = false;
    socket.on('error', () => {});
    socket.on('data', (chunk) => {
      if (checked) return;
      buffer = Buffer.concat([buffer, Buffer.from(chunk)]);
      const index = buffer.indexOf('\r\n');
      if (index < 0) return;
      checked = true;
      const hash = buffer.subarray(0, index).toString('latin1');
      if (hash !== expected) {
        socket.destroy();
      }
    });
    socket.on('end', () => {
      socket.destroy();
    });
  });
  server.on('tlsClientError', () => {});
  return listen(server as unknown as Server);
}

function singleNodePool(nodeId: string) {
  const node = { id: nodeId, enabled: true, health: 'unknown' as const };
  return createEgressPoolResolver({
    workspaceId: 'ws-1',
    rootSecret: 'root-secret-xyz',
    loadPool: async (poolId) =>
      poolId === 'pool-1'
        ? {
            id: 'pool-1',
            workspaceId: 'ws-1',
            mode: 'static_nodes',
            templateNodeId: null,
            sessionUsernameTemplate: null,
            strategy: 'rendezvous',
            stickyWindowSec: 3600,
            onNodeFailure: 'switch_with_trust_invalidation',
            enabled: true,
            members: [{ nodeId, weight: 1, position: 0 }],
          }
        : null,
    loadNodes: async () => [node],
    loadLatestBinding: async () => null,
    upsertBinding: async () => undefined,
    now: () => 1_700_000_000_000,
  });
}

function dialRequest(
  overrides: Partial<EgressDialRequest> = {},
): EgressDialRequest {
  return {
    sessionId: 'session-1',
    selection: { kind: 'node', targetId: 'node-1', ruleId: null, source: 'global_default' },
    host: 'example.test',
    port: 443,
    remoteDns: true,
    signal: new AbortController().signal,
    ...overrides,
  };
}

describe('createSelfhostEgressDialer dial', () => {
  it('resolves a node selection and tunnels through it', async () => {
    const proxy = await startHttpProxy();
    const dialer = createSelfhostEgressDialer({
      resolveNode: async (id) => (id === 'node-1' ? httpNode(proxy.port) : null),
    });
    const result = await dialer.dial(dialRequest());
    result.socket.on('error', () => {});
    track(result.socket);
    result.socket.write('ping');
    expect((await readExactly(result.socket, 4)).toString('utf8')).toBe('ping');
    expect(proxy.records[0]?.headers['proxy-authorization']).toBe(
      `Basic ${Buffer.from('user:secret-pass').toString('base64')}`,
    );
    result.socket.destroy();
  });

  it('resolves a pool selection through resolvePool and applies a username override', async () => {
    const proxy = await startHttpProxy();
    let poolArgs:
      | { poolId: string; subjectKey?: string; domain?: string; now: number }
      | undefined;
    const dialer = createSelfhostEgressDialer({
      resolveNode: async () => httpNode(proxy.port),
      resolvePool: async (params) => {
        poolArgs = params;
        return { nodeId: 'member-1', username: 'session-user' };
      },
      now: () => 123456,
    });
    const result = await dialer.dial(
      dialRequest({
        selection: { kind: 'pool', targetId: 'pool-1', ruleId: null, source: 'global_default' },
        subjectKey: 'device.example.test',
      }),
    );
    result.socket.on('error', () => {});
    track(result.socket);
    result.socket.write('ping');
    await readExactly(result.socket, 4);
    expect(poolArgs).toEqual({
      poolId: 'pool-1',
      subjectKey: 'device.example.test',
      domain: 'example.test',
      now: 123456,
    });
    expect(proxy.records[0]?.headers['proxy-authorization']).toBe(
      `Basic ${Buffer.from('session-user:secret-pass').toString('base64')}`,
    );
    result.socket.destroy();
  });

  it('fails closed for the sidecar protocols with the Chinese placeholder message', async () => {
    for (const protocol of ['vless', 'vmess', 'ss2022', 'hysteria2'] as const) {
      const dialer = createSelfhostEgressDialer({
        resolveNode: async () => httpNode(1, { protocol }),
      });
      await expect(dialer.dial(dialRequest())).rejects.toMatchObject({
        code: 'error',
        message: SIDECAR_PROTOCOL_MESSAGE,
      });
    }
  });

  it('fails closed for a direct selection, a missing node and an unwired pool', async () => {
    const dialer = createSelfhostEgressDialer({
      resolveNode: async () => null,
    });
    await expect(
      dialer.dial(
        dialRequest({
          selection: { kind: 'direct', ruleId: null, source: 'fallback_direct' },
        }),
      ),
    ).rejects.toThrow();
    await expect(dialer.dial(dialRequest())).rejects.toMatchObject({
      message: '找不到指定的代理节点',
    });
    await expect(
      dialer.dial(
        dialRequest({
          selection: { kind: 'pool', targetId: 'pool-1', ruleId: null, source: 'global_default' },
        }),
      ),
    ).rejects.toMatchObject({ message: '代理池选路尚未接线' });
  });

  it('redacts a credential that an upstream error echoes back', async () => {
    const proxy = await startHttpProxy({ failStatus: 500, failBody: 'user:secret-pass leaked' });
    const dialer = createSelfhostEgressDialer({
      resolveNode: async () => httpNode(proxy.port),
    });
    const error = await dialer.dial(dialRequest()).catch((caught) => caught);
    expect(error).toBeInstanceOf(Error);
    const message = (error as Error).message;
    expect(message).not.toContain('secret-pass');
    expect(message).not.toContain('user');
    expect(message).not.toContain('user:secret-pass');
  });

  it('derives device.<domain> and passes domain when a pool dial has no subjectKey', async () => {
    const proxy = await startHttpProxy();
    let poolArgs:
      | { poolId: string; subjectKey?: string; domain?: string; now: number }
      | undefined;
    const dialer = createSelfhostEgressDialer({
      resolveNode: async () => httpNode(proxy.port),
      resolvePool: async (params) => {
        poolArgs = params;
        return { nodeId: 'member-1' };
      },
      now: () => 42,
    });
    const result = await dialer.dial(
      dialRequest({
        selection: { kind: 'pool', targetId: 'pool-1', ruleId: null, source: 'global_default' },
        host: 'www.Douyin.com',
      }),
    );
    result.socket.on('error', () => {});
    track(result.socket);
    result.socket.destroy();
    expect(poolArgs).toEqual({
      poolId: 'pool-1',
      subjectKey: 'device.douyin.com',
      domain: 'douyin.com',
      now: 42,
    });
  });

  it('redacts a resolveSelectionNode failure too', async () => {
    const dialer = createSelfhostEgressDialer({
      resolveNode: async () => {
        throw new Error('vault failure http://alice:secret-pass@db.internal');
      },
    });
    const error = await dialer.dial(dialRequest()).catch((caught) => caught);
    expect(error).toBeInstanceOf(Error);
    const message = (error as Error).message;
    expect(message).not.toContain('secret-pass');
    expect(message).toContain('//***@');
  });
});

describe('createSelfhostEgressDialer health accounting', () => {
  it('does not count AbortSignal cancellation or target-side SOCKS refusals as node failures', async () => {
    const hanging = await startHttpProxy({ mode: 'hang' });
    const refused = await startSocksReplyProxy(0x05);
    const outcomes: Array<{ nodeId: string; ok: boolean }> = [];
    const dialer = createSelfhostEgressDialer({
      resolveNode: async (id) =>
        id === 'node-1'
          ? httpNode(hanging.port)
          : { ...httpNode(refused), protocol: 'socks5', credential: null },
      reportDialOutcome: (params) => {
        outcomes.push({ nodeId: params.nodeId, ok: params.ok });
      },
      defaultTimeoutMs: 5000,
    });

    for (let attempt = 0; attempt < 3; attempt += 1) {
      const controller = new AbortController();
      setTimeout(() => controller.abort(), 20);
      await expect(
        dialer.dial(dialRequest({ signal: controller.signal })),
      ).rejects.toMatchObject({ code: 'error', message: '连接已取消' });
    }
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await expect(
        dialer.dial(
          dialRequest({
            selection: { kind: 'node', targetId: 'socks-node', ruleId: null, source: 'global_default' },
          }),
        ),
      ).rejects.toMatchObject({ code: 'proxy_handshake' });
    }
    expect(outcomes).toEqual([]);
  });

  it('counts SOCKS REP 0x01 as a proxy-side failure', async () => {
    const port = await startSocksReplyProxy(0x01);
    const outcomes: Array<{ nodeId: string; ok: boolean }> = [];
    const dialer = createSelfhostEgressDialer({
      resolveNode: async () => ({ ...httpNode(port), protocol: 'socks5', credential: null }),
      reportDialOutcome: (params) => {
        outcomes.push({ nodeId: params.nodeId, ok: params.ok });
      },
    });
    await expect(dialer.dial(dialRequest())).rejects.toMatchObject({ code: 'error' });
    expect(outcomes).toEqual([{ nodeId: 'node-1', ok: false }]);
  });

  it('evicts a Trojan node whose password is wrong after 3 immediate disconnects', async () => {
    const port = await startTrojanRejectProxy('correct-password');
    const pool = singleNodePool('trojan-1');
    const badNode: DialerNodeConfig = {
      protocol: 'trojan',
      host: '127.0.0.1',
      port,
      credential: { password: 'wrong-pass' },
    };
    const dialer = createSelfhostEgressDialer({
      resolveNode: async () => badNode,
      reportDialOutcome: (params) => pool.reportDialOutcome(params),
      livenessGraceMs: 100,
      defaultTimeoutMs: 2000,
      tls: { rejectUnauthorized: false },
    });
    expect(await pool.resolvePool({ poolId: 'pool-1', subjectKey: 'device.example.test' })).not.toBeNull();
    const request = dialRequest({
      selection: { kind: 'node', targetId: 'trojan-1', ruleId: null, source: 'global_default' },
    });
    for (let attempt = 0; attempt < 3; attempt += 1) {
      // The dial no longer blocks on the grace window: it returns the socket, and the async
      // observer records the early close as a failure.
      const result = await dialer.dial(request);
      result.socket.on('error', () => {});
      track(result.socket);
      await new Promise((resolve) => setTimeout(resolve, 60));
      result.socket.destroy();
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(await pool.resolvePool({ poolId: 'pool-1', subjectKey: 'device.example.test' })).toBeNull();
  });

  it('returns an ack-less dial immediately without waiting for the grace window', async () => {
    const port = await startTrojanRejectProxy('same-pass');
    const node: DialerNodeConfig = {
      protocol: 'trojan',
      host: '127.0.0.1',
      port,
      credential: { password: 'same-pass' },
    };
    const dialer = createSelfhostEgressDialer({
      resolveNode: async () => node,
      livenessGraceMs: 300,
      defaultTimeoutMs: 2000,
      tls: { rejectUnauthorized: false },
    });
    const startedAt = Date.now();
    const result = await dialer.dial(dialRequest());
    const elapsed = Date.now() - startedAt;
    result.socket.on('error', () => {});
    track(result.socket);
    expect(elapsed).toBeLessThan(150);
    result.socket.destroy();
  });
});

describe('createSelfhostEgressDialer probe', () => {
  it('reports ok with a deterministic latency from the injected clock', async () => {
    const proxy = await startHttpProxy();
    let clock = 1000;
    const dialer = createSelfhostEgressDialer({
      resolveNode: async () => httpNode(proxy.port),
      now: () => {
        const value = clock;
        clock += 42;
        return value;
      },
    });
    const result = await dialer.testNode({
      protocol: 'http',
      host: '127.0.0.1',
      port: proxy.port,
      credential: { username: 'user', password: 'secret-pass' },
      remoteDns: true,
      probeUrl: 'https://www.gstatic.com/generate_204',
    });
    expect(result).toEqual({ ok: true, latencyMs: 42, stage: 'ok' });
  });

  it('classifies auth, tcp_connect, timeout, tls and dns failures', async () => {
    const authProxy = await startHttpProxy({ mode: 'auth' });
    const timeoutProxy = await startHttpProxy({ mode: 'hang' });
    const closed = await closedPort();
    const tlsTrap = createServer((socket) => {
      track(socket);
      socket.destroy();
    });
    const tlsPort = await listen(tlsTrap);

    const dialer = createSelfhostEgressDialer({
      resolveNode: async () => null,
      resolveAndCheckHost: async () => ({ ok: false, detail: 'resolves to internal address' }),
      defaultTimeoutMs: 80,
    });
    const base = {
      nodeId: 'n',
      remoteDns: true,
      credential: { username: 'user', password: 'secret-pass' },
    };

    const auth = await dialer.testNode({
      ...base,
      protocol: 'http',
      host: '127.0.0.1',
      port: authProxy.port,
      probeUrl: 'https://www.gstatic.com/generate_204',
    });
    expect(auth).toMatchObject({ ok: false, stage: 'auth' });
    expect(auth.message).not.toContain('secret-pass');

    const refused = await dialer.testNode({
      ...base,
      protocol: 'http',
      host: '127.0.0.1',
      port: closed,
      probeUrl: 'https://www.gstatic.com/generate_204',
    });
    expect(refused).toMatchObject({ ok: false, stage: 'tcp_connect' });

    const timeout = await dialer.testNode({
      ...base,
      protocol: 'http',
      host: '127.0.0.1',
      port: timeoutProxy.port,
      probeUrl: 'https://www.gstatic.com/generate_204',
      timeoutMs: 60,
    });
    expect(timeout).toMatchObject({ ok: false, stage: 'timeout' });

    const tls = await dialer.testNode({
      ...base,
      protocol: 'https',
      host: '127.0.0.1',
      port: tlsPort,
      probeUrl: 'https://www.gstatic.com/generate_204',
    });
    expect(tls).toMatchObject({ ok: false, stage: 'tls' });

    const dns = await dialer.testNode({
      ...base,
      protocol: 'ss',
      host: '127.0.0.1',
      port: 1,
      credential: { password: 'secret-pass', extra: { cipher: 'aes-256-gcm', dns: 'local' } },
      probeUrl: 'https://www.gstatic.com/generate_204',
    });
    expect(dns).toMatchObject({ ok: false, stage: 'dns' });
    expect(dns.message).not.toContain('secret-pass');
  });

  it('returns the sidecar placeholder as an error stage', async () => {
    const dialer = createSelfhostEgressDialer({ resolveNode: async () => null });
    const result = await dialer.testNode({
      protocol: 'vless',
      host: '127.0.0.1',
      port: 443,
      credential: { extra: { uuid: 'secret-uuid' } },
      remoteDns: true,
      probeUrl: 'https://www.gstatic.com/generate_204',
    });
    expect(result.ok).toBe(false);
    expect(result.stage).toBe('error');
    expect(result.message).toBe(SIDECAR_PROTOCOL_MESSAGE);
    expect(result.message).not.toContain('secret-uuid');
  });

  it('enforces the liveness grace for ack-less Shadowsocks tunnels', async () => {
    const holding = createServer((socket) => {
      track(socket);
    });
    const holdingPort = await listen(holding);
    const dropping = createServer((socket) => {
      track(socket);
      setTimeout(() => socket.destroy(), 10);
    });
    const droppingPort = await listen(dropping);

    let clock = 2000;
    const dialer = createSelfhostEgressDialer({
      resolveNode: async () => null,
      probeGraceMs: 80,
      now: () => {
        const value = clock;
        clock += 15;
        return value;
      },
    });
    const credential = {
      password: 'secret-pass',
      extra: { cipher: 'aes-256-gcm' },
    };

    const stable = await dialer.testNode({
      protocol: 'ss',
      host: '127.0.0.1',
      port: holdingPort,
      credential,
      remoteDns: true,
      probeUrl: 'https://www.gstatic.com/generate_204',
    });
    expect(stable).toMatchObject({ ok: true, stage: 'ok', latencyMs: 15 });

    const dropped = await dialer.testNode({
      protocol: 'ss',
      host: '127.0.0.1',
      port: droppingPort,
      credential,
      remoteDns: true,
      probeUrl: 'https://www.gstatic.com/generate_204',
    });
    expect(dropped).toMatchObject({ ok: false, stage: 'proxy_handshake' });
  });

  it('exposes the proxy-store probe shape with an inline credential', async () => {
    const proxy = await startHttpProxy();
    const dialer = createSelfhostEgressDialer({ resolveNode: async () => null });
    const result = await dialer.probe({
      protocol: 'http',
      host: '127.0.0.1',
      port: proxy.port,
      credential: null,
      remoteDns: true,
      probeUrl: 'https://www.gstatic.com/generate_204',
    });
    expect(result).toMatchObject({ ok: true, stage: 'ok' });
  });
});
