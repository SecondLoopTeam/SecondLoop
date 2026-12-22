import { createServer, Socket, type Server } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createEgressRelay,
  formatEgressEventLine,
  type EgressDialResult,
  type EgressDialer,
  type EgressRelay,
  type EgressRelayEvent,
  type EgressSessionPolicy,
} from '../src/egress-relay.js';
import {
  EGRESS_HANDSHAKE_MAX_BYTES,
  canonicalizeAndValidateHost,
  formatEgressHandshake,
  parseEgressHandshake,
} from '../src/egress-protocol.js';

/**
 * The egress relay's own contract, without Docker and without the internet.
 *
 * A real `net.Server` is started on an ephemeral loopback port and spoken to over a real
 * socket: the handshake line, the constant-time token lookup, the class D address check and
 * the half-close behaviour are all byte-level properties that a mock of `net` cannot prove.
 *
 * The one seam this file uses is `connect`: a class D dial is given the address the SSRF check
 * approved, and the test asserts that address while physically connecting to a loopback echo
 * server, so "checked the resolved IP, then dialled that IP" is an observation rather than a
 * claim about our own bookkeeping.
 */

const TOKEN = 'c2Vzc2lvbi10b2tlbi1hYmM';

/** A session policy whose default egress is `direct` (class D). */
function directPolicy(
  overrides: Partial<EgressSessionPolicy> = {},
): EgressSessionPolicy {
  return {
    sessionId: 'session-1',
    workspaceId: 'workspace-1',
    routing: { defaultEgress: { kind: 'direct' }, rules: [] },
    remoteDns: false,
    ...overrides,
  };
}

/** A session policy whose default egress is a node (class L, dialer-owned). */
function nodePolicy(targetId = 'node-1'): EgressSessionPolicy {
  return {
    sessionId: 'session-2',
    workspaceId: 'workspace-1',
    routing: { defaultEgress: { kind: 'node', targetId }, rules: [] },
    remoteDns: false,
  };
}

/** A dialer with only the dial behaviour a test cares about; probing is not under test here. */
function dialerWith(dial: EgressDialer['dial']): EgressDialer {
  return {
    dial,
    async testNode() {
      return { ok: false, latencyMs: null, stage: 'error', message: 'not under test' };
    },
  };
}

const servers: Server[] = [];
const relays: EgressRelay[] = [];
const sockets: Socket[] = [];

afterEach(async () => {
  for (const socket of sockets) socket.destroy();
  sockets.length = 0;
  for (const relay of relays) await relay.close();
  relays.length = 0;
  for (const server of servers) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  servers.length = 0;
});

/** An echo server: whatever arrives is written back, a half-close is answered with `done`. */
async function startEchoServer(): Promise<number> {
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    socket.on('data', (chunk) => socket.write(chunk));
    socket.on('end', () => socket.end('done'));
    socket.on('error', () => socket.destroy());
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  return typeof address === 'object' && address !== null ? address.port : 0;
}

async function startRelay(
  options: Parameters<typeof createEgressRelay>[0] = {},
  policy: EgressSessionPolicy = directPolicy(),
): Promise<{ relay: EgressRelay; port: number; events: EgressRelayEvent[] }> {
  const events: EgressRelayEvent[] = [];
  const relay = createEgressRelay({
    port: 0,
    bindAddresses: ['127.0.0.1'],
    handshakeTimeoutMs: 500,
    onEvent: (event) => events.push(event),
    ...options,
  });
  relays.push(relay);
  await relay.ensureListening();
  relay.registerSession({ sessionId: policy.sessionId, token: TOKEN, policy });
  return { relay, port: relay.listeningPort(), events };
}

function connect(port: number): Promise<Socket> {
  return new Promise((resolve, reject) => {
    // Default (auto-end on FIN): the client side is what observes the relay closing, and
    // `end()` still leaves the readable side open for the half-close test.
    const socket = new Socket();
    sockets.push(socket);
    const onError = (error: Error): void => reject(error);
    socket.once('error', onError);
    socket.connect(port, '127.0.0.1', () => {
      socket.removeListener('error', onError);
      resolve(socket);
    });
  });
}

/** A raw socket already connected to `port` on loopback (test-side upstream). */
function upstream(port: number): Promise<Socket> {
  const socket = new Socket({ allowHalfOpen: true });
  sockets.push(socket);
  return new Promise((resolve, reject) => {
    socket.once('error', reject);
    socket.connect(port, '127.0.0.1', () => {
      socket.removeListener('error', reject);
      resolve(socket);
    });
  });
}

/** Resolve with everything received until the socket closes (or `timeoutMs` passes). */
function drain(socket: Socket, timeoutMs = 2_000): Promise<{ text: string; closed: boolean }> {
  return new Promise((resolve) => {
    let text = '';
    let closed = false;
    const timer = setTimeout(() => finish(), timeoutMs);
    function finish(): void {
      clearTimeout(timer);
      socket.removeListener('data', onData);
      socket.removeListener('close', onClose);
      resolve({ text, closed });
    }
    function onData(chunk: Buffer): void {
      text += chunk.toString('utf8');
    }
    function onClose(): void {
      closed = true;
      finish();
    }
    socket.on('data', onData);
    socket.on('close', onClose);
    if (socket.readableEnded) onClose();
  });
}

function closed(socket: Socket, timeoutMs = 2_000): Promise<boolean> {
  return new Promise((resolve) => {
    if (socket.destroyed || socket.readableEnded) {
      resolve(true);
      return;
    }
    const timer = setTimeout(() => resolve(false), timeoutMs);
    socket.once('close', () => {
      clearTimeout(timer);
      resolve(true);
    });
  });
}

async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe('egress handshake line', () => {
  it('round-trips the exact bytes the container writes', () => {
    const line = formatEgressHandshake({ token: TOKEN, host: 'example.com', port: 443 });
    expect(line).toBe(`EGRESS ${TOKEN} example.com 443\n`);
    expect(parseEgressHandshake(line)).toEqual({
      ok: true,
      value: { token: TOKEN, host: 'example.com', port: 443 },
    });
  });

  it('refuses malformed lines, a bad port and a bad host before any lookup', () => {
    expect(parseEgressHandshake(`HELLO ${TOKEN} example.com 443\n`)).toEqual({
      ok: false,
      reason: 'malformed',
    });
    expect(parseEgressHandshake(`EGRESS ${TOKEN} example.com\n`)).toEqual({
      ok: false,
      reason: 'malformed',
    });
    expect(parseEgressHandshake(`EGRESS ${TOKEN} example.com 0\n`)).toEqual({
      ok: false,
      reason: 'bad_port',
    });
    expect(parseEgressHandshake(`EGRESS ${TOKEN} example.com 70000\n`)).toEqual({
      ok: false,
      reason: 'bad_port',
    });
    expect(parseEgressHandshake(`EGRESS ${TOKEN} exa mple.com 443\n`)).toEqual({
      ok: false,
      reason: 'malformed',
    });
    expect(parseEgressHandshake(`EGRESS ${TOKEN} ::1 443\n`)).toEqual({
      ok: false,
      reason: 'bad_host',
    });
  });

  it('rejects non-canonical IPv4 spellings and malformed hostnames', () => {
    for (const host of [
      '2130706433',
      '0x7f.1',
      '0177.0.0.1',
      '127.1',
      '127.0.0.01',
      '1.2.3.4.5',
      'example.com.',
      'a..b.example.com',
      'user@example.com',
    ]) {
      expect(canonicalizeAndValidateHost(host)).toBeNull();
      expect(parseEgressHandshake(`EGRESS ${TOKEN} ${host} 443\n`)).toEqual({
        ok: false,
        reason: 'bad_host',
      });
    }
    expect(canonicalizeAndValidateHost('Example.COM')).toBe('example.com');
    expect(canonicalizeAndValidateHost('127.0.0.1')).toBe('127.0.0.1');
    expect(canonicalizeAndValidateHost('93.184.216.34')).toBe('93.184.216.34');
  });
});

describe('egress relay handshake', () => {
  it('pipes a direct CONNECT to the address the SSRF check approved', async () => {
    const echoPort = await startEchoServer();
    /** Every address the class D dial was handed, so "dialled the checked IP" is observable. */
    const dialled: string[] = [];
    const { port, events } = await startRelay({
      resolve: async () => [{ address: '93.184.216.34', family: 4 }],
      connect: async (address) => {
        dialled.push(address);
        return upstream(echoPort);
      },
    });

    const client = await connect(port);
    const received = drain(client);
    client.write(formatEgressHandshake({ token: TOKEN, host: 'echo.example.test', port: 443 }));
    client.write('ping\n');

    const { text } = await received;
    expect(text).toBe('ping\n');
    expect(dialled).toEqual(['93.184.216.34']);
    expect(events.map((event) => event.type)).toEqual(['authorized', 'direct']);
    expect(events[0]?.selection).toBe('direct');
    expect(events[1]?.host).toBe('echo.example.test');
    expect(events[1]?.port).toBe(443);
  });

  it('forwards a half-close instead of resetting the tunnel', async () => {
    const echoPort = await startEchoServer();
    const { port } = await startRelay({
      resolve: async () => [{ address: '93.184.216.34', family: 4 }],
      connect: async () => upstream(echoPort),
    });

    const client = await connect(port);
    const received = drain(client);
    client.write(formatEgressHandshake({ token: TOKEN, host: 'echo.example.test', port: 80 }));
    client.write('tail');
    client.end();

    const { text, closed: wasClosed } = await received;
    expect(text).toBe('taildone');
    expect(wasClosed).toBe(true);
  });

  it('refuses an unknown token without piping anything', async () => {
    const { port, events } = await startRelay();
    const client = await connect(port);
    const received = drain(client);
    client.write(formatEgressHandshake({ token: 'not-my-token', host: 'example.com', port: 80 }));
    const { text, closed: wasClosed } = await received;
    expect(text).toBe('');
    expect(wasClosed).toBe(true);
    expect(events.at(-1)).toMatchObject({ type: 'rejected', reason: 'unknown token' });
  });

  it('refuses an overlong first line', async () => {
    const { port, events } = await startRelay();
    const client = await connect(port);
    const received = drain(client);
    client.write('A'.repeat(EGRESS_HANDSHAKE_MAX_BYTES + 1));
    expect((await received).closed).toBe(true);
    await waitFor(() => events.some((event) => event.reason === 'handshake line too long'));
    expect(events.some((event) => event.reason === 'handshake line too long')).toBe(true);
  });

  it('closes a silent client when the handshake does not arrive', async () => {
    const { port, events } = await startRelay({ handshakeTimeoutMs: 120 });
    const client = await connect(port);
    expect(await closed(client)).toBe(true);
    expect(events.some((event) => event.reason === 'handshake timeout')).toBe(true);
  });

  it('stops authorising a token as soon as the session is unregistered', async () => {
    const { relay, port } = await startRelay({
      resolve: async () => [{ address: '93.184.216.34', family: 4 }],
      connect: async () => {
        const socket = new Socket({ allowHalfOpen: true });
        sockets.push(socket);
        return socket;
      },
    });
    expect(relay.activeSessionCount()).toBe(1);
    relay.unregisterSession(TOKEN);
    expect(relay.activeSessionCount()).toBe(0);

    const client = await connect(port);
    const received = drain(client);
    client.write(formatEgressHandshake({ token: TOKEN, host: 'example.com', port: 80 }));
    expect((await received).closed).toBe(true);
  });
});

describe('egress relay class D target checks', () => {
  const cases: Array<{ name: string; address: string }> = [
    { name: 'loopback', address: '127.0.0.1' },
    { name: 'private 10/8', address: '10.1.2.3' },
    { name: 'private 192.168/16', address: '192.168.1.5' },
    { name: 'cloud metadata', address: '169.254.169.254' },
  ];

  for (const testCase of cases) {
    it(`refuses a direct CONNECT that resolves to ${testCase.name}`, async () => {
      let dialled = 0;
      const { port, events } = await startRelay({
        resolve: async () => [{ address: testCase.address, family: 4 }],
        connect: async () => {
          dialled += 1;
          throw new Error('must not dial');
        },
      });
      const client = await connect(port);
      const received = drain(client);
      client.write(formatEgressHandshake({ token: TOKEN, host: 'rebind.example.test', port: 80 }));
      expect((await received).closed).toBe(true);
      expect(dialled).toBe(0);
      await waitFor(() => events.some((event) => event.type === 'failed'));
      const failed = events.find((event) => event.type === 'failed');
      expect(failed?.reason).toContain(testCase.address);
    });
  }

  it('refuses a direct CONNECT whose name does not resolve (fail closed)', async () => {
    const { port, events } = await startRelay({
      resolve: async () => {
        throw new Error('ENOTFOUND');
      },
    });
    const client = await connect(port);
    const received = drain(client);
    client.write(formatEgressHandshake({ token: TOKEN, host: 'nowhere.example.test', port: 80 }));
    expect((await received).closed).toBe(true);
    await waitFor(() => events.some((event) => event.type === 'failed'));
    expect(events.find((event) => event.type === 'failed')?.reason).toContain('unresolved');
  });
});

describe('egress relay node selections', () => {
  it('refuses a node selection with the built-in dialer in Chinese', async () => {
    const { port, events } = await startRelay({}, nodePolicy());
    const client = await connect(port);
    const received = drain(client);
    client.write(formatEgressHandshake({ token: TOKEN, host: 'example.com', port: 443 }));
    expect((await received).closed).toBe(true);
    await waitFor(() => events.some((event) => event.type === 'failed'));
    const failed = events.find((event) => event.type === 'failed');
    expect(failed?.selection).toBe('node');
    expect(failed?.reason).toContain('M3b');
  });

  it('hands the dial to an injected dialer and pipes its socket', async () => {
    const echoPort = await startEchoServer();
    const requests: Array<{ host: string; port: number; sessionId: string }> = [];
    const dialer = dialerWith(async (request) => {
      requests.push({ host: request.host, port: request.port, sessionId: request.sessionId });
      return { socket: await upstream(echoPort) };
    });
    const { port, events } = await startRelay({ dialer }, nodePolicy('node-7'));

    const client = await connect(port);
    const received = drain(client);
    client.write(formatEgressHandshake({ token: TOKEN, host: 'site.example.test', port: 443 }));
    client.write('through-node');
    expect((await received).text).toBe('through-node');
    expect(requests).toEqual([
      { host: 'site.example.test', port: 443, sessionId: 'session-2' },
    ]);
    expect(events.map((event) => event.type)).toEqual(['authorized', 'dialed']);
    expect(events[1]?.selection).toBe('node');
    expect(events[0]).toMatchObject({ selection: 'node', remoteDns: false, tier: 'L' });
  });

  it('stamps authorized and rejected events with remoteDns and tier', async () => {
    const echoPort = await startEchoServer();
    const dialer = dialerWith(async () => ({ socket: await upstream(echoPort) }));
    const { port, events } = await startRelay(
      { dialer, blockedPorts: [3111] },
      { ...nodePolicy('node-1'), remoteDns: true },
    );
    const client = await connect(port);
    const received = drain(client);
    client.write(formatEgressHandshake({ token: TOKEN, host: 'site.example.test', port: 443 }));
    client.write('ok');
    expect((await received).text).toBe('ok');

    const rejectedClient = await connect(port);
    const rejectedReceived = drain(rejectedClient);
    rejectedClient.write(
      formatEgressHandshake({ token: TOKEN, host: '192.168.1.5', port: 3111 }),
    );
    expect((await rejectedReceived).closed).toBe(true);
    await waitFor(() => events.some((event) => event.type === 'rejected'));
    expect(events.find((event) => event.type === 'authorized')).toMatchObject({
      selection: 'node',
      remoteDns: true,
      tier: 'R',
    });
    expect(events.find((event) => event.type === 'rejected')).toMatchObject({
      selection: 'node',
      remoteDns: true,
      tier: 'R',
    });

    const direct = await startRelay({}, directPolicy());
    const directClient = await connect(direct.port);
    const directReceived = drain(directClient);
    directClient.write(formatEgressHandshake({ token: TOKEN, host: '127.0.0.1', port: 443 }));
    expect((await directReceived).closed).toBe(true);
    await waitFor(() => direct.events.some((event) => event.type === 'rejected'));
    expect(direct.events.find((event) => event.type === 'rejected')).toMatchObject({
      selection: 'direct',
      remoteDns: false,
      tier: 'D',
    });
  });

  it('re-checks the IPs a class L dialer resolved locally', async () => {
    const dialer = dialerWith(async () => {
      const socket = new Socket({ allowHalfOpen: true });
      sockets.push(socket);
      return { socket, resolvedIps: ['192.168.1.9'] };
    });
    const { port, events } = await startRelay({ dialer }, nodePolicy());
    const client = await connect(port);
    const received = drain(client);
    client.write(formatEgressHandshake({ token: TOKEN, host: 'site.example.test', port: 443 }));
    expect((await received).closed).toBe(true);
    await waitFor(() => events.some((event) => event.type === 'failed'));
    expect(events.find((event) => event.type === 'failed')?.reason).toContain('192.168.1.9');
  });

  it('refuses non-canonical IPv4 handshakes before any dialer call', async () => {
    let dialCalls = 0;
    const dialer = dialerWith(async () => {
      dialCalls += 1;
      throw new Error('must not dial');
    });
    const { port, events } = await startRelay({ dialer });
    for (const host of ['2130706433', '0x7f.1', '0177.0.0.1', '127.1']) {
      const client = await connect(port);
      const received = drain(client);
      client.write(`EGRESS ${TOKEN} ${host} 443\n`);
      expect((await received).closed).toBe(true);
    }
    expect(dialCalls).toBe(0);
    await waitFor(() =>
      events.filter((event) => event.type === 'rejected').length >= 4,
    );
    expect(
      events
        .filter((event) => event.type === 'rejected')
        .every((event) => event.reason === 'malformed handshake (bad_host)'),
    ).toBe(true);
  });

});

describe('egress relay SSRF gate (both dial paths)', () => {
  const blockedTargets: Array<{ name: string; host: string; port?: number }> = [
    { name: 'loopback name', host: 'localhost' },
    { name: 'loopback alias', host: 'localhost.localdomain' },
    { name: 'loopback suffix', host: 'anything.localhost' },
    { name: 'loopback ip', host: '127.0.0.1' },
    { name: 'cloud metadata', host: '169.254.169.254' },
    { name: 'metadata.goog', host: 'metadata.goog' },
    { name: 'metadata.goog subdomain', host: 'foo.metadata.goog' },
    { name: 'metadata.google.internal', host: 'metadata.google.internal' },
    { name: 'instance-data', host: 'instance-data' },
    { name: 'private 10/8', host: '10.1.2.3' },
    { name: 'private 192.168/16', host: '192.168.1.5' },
    { name: 'host docker internal', host: 'host.docker.internal' },
    { name: 'single-label service', host: 'postgres' },
    { name: 'host interface ip', host: '203.0.113.9' },
  ];

  for (const target of blockedTargets) {
    for (const mode of ['node', 'direct'] as const) {
      it(`refuses ${target.name} on the ${mode} path without dialling`, async () => {
        let dialCalls = 0;
        let connectCalls = 0;
        let resolveCalls = 0;
        const dialer = dialerWith(async () => {
          dialCalls += 1;
          throw new Error('must not dial');
        });
        const { port, events } = await startRelay(
          {
            dialer,
            blockedPorts: [3111],
            hostInterfaceIps: ['203.0.113.9'],
            resolve: async () => {
              resolveCalls += 1;
              return [{ address: '93.184.216.34', family: 4 }];
            },
            connect: async () => {
              connectCalls += 1;
              throw new Error('must not dial');
            },
          },
          mode === 'node' ? nodePolicy('node-1') : directPolicy(),
        );
        const client = await connect(port);
        const received = drain(client);
        client.write(
          formatEgressHandshake({ token: TOKEN, host: target.host, port: target.port ?? 443 }),
        );
        expect((await received).closed).toBe(true);
        expect(dialCalls).toBe(0);
        expect(connectCalls).toBe(0);
        expect(resolveCalls).toBe(0);
        await waitFor(() => events.some((event) => event.type === 'rejected'));
        expect(events.some((event) => event.type === 'authorized')).toBe(false);
        expect(events.find((event) => event.type === 'rejected')?.reason).toBeDefined();
      });
    }
  }

  it('allows a public non-standard port while blocking infrastructure ports only internally', async () => {
    const echoPort = await startEchoServer();
    const dialer = dialerWith(async () => ({ socket: await upstream(echoPort) }));
    const { port } = await startRelay({ dialer, blockedPorts: [3000, 3111] }, nodePolicy('node-1'));
    const client = await connect(port);
    const received = drain(client);
    client.write(formatEgressHandshake({ token: TOKEN, host: 'example.com', port: 3000 }));
    client.write('public-ok');
    expect((await received).text).toBe('public-ok');

    for (const [host, blockedPort] of [
      ['127.0.0.1', 3000],
      ['192.168.1.5', 3111],
    ] as const) {
      const blocked = await connect(port);
      const blockedReceived = drain(blocked);
      blocked.write(formatEgressHandshake({ token: TOKEN, host, port: blockedPort }));
      expect((await blockedReceived).closed).toBe(true);
    }
  });

  it('refuses a host outside the session allowedDomains scope without dialling', async () => {
    let dialCalls = 0;
    const dialer = dialerWith(async () => {
      dialCalls += 1;
      throw new Error('must not dial');
    });
    const { port, events } = await startRelay(
      { dialer },
      { ...nodePolicy('node-1'), allowedDomains: ['*.example.test'] },
    );
    const client = await connect(port);
    const received = drain(client);
    client.write(formatEgressHandshake({ token: TOKEN, host: 'evil.other.test', port: 443 }));
    expect((await received).closed).toBe(true);
    expect(dialCalls).toBe(0);
    await waitFor(() => events.some((event) => event.type === 'rejected'));
    expect(events.find((event) => event.type === 'rejected')?.reason).toContain('allowed domain');
  });

  it('allows a target inside the session allowedDomains scope', async () => {
    const echoPort = await startEchoServer();
    let dialCalls = 0;
    const dialer = dialerWith(async () => {
      dialCalls += 1;
      return { socket: await upstream(echoPort) };
    });
    const { port } = await startRelay(
      { dialer },
      { ...nodePolicy('node-1'), allowedDomains: ['*.example.test'] },
    );
    const client = await connect(port);
    const received = drain(client);
    client.write(formatEgressHandshake({ token: TOKEN, host: 'site.example.test', port: 443 }));
    client.write('ok');
    expect((await received).text).toBe('ok');
    expect(dialCalls).toBe(1);
  });
});

describe('egress relay session teardown and bind guard', () => {
  it('destroys live tunnels when the session is unregistered', async () => {
    const echoPort = await startEchoServer();
    const dialer = dialerWith(async () => ({ socket: await upstream(echoPort) }));
    const { relay, port } = await startRelay({ dialer }, nodePolicy('node-1'));
    const client = await connect(port);
    const received = drain(client);
    client.write(formatEgressHandshake({ token: TOKEN, host: 'site.example.test', port: 443 }));
    client.write('ping');
    expect((await received).text).toBe('ping');

    const closedPromise = closed(client);
    relay.unregisterSession(TOKEN);
    expect(await closedPromise).toBe(true);
  });

  it('destroys live tunnels when the unregister function returned by registerSession is called', async () => {
    const echoPort = await startEchoServer();
    const dialer = dialerWith(async () => ({ socket: await upstream(echoPort) }));
    const events: EgressRelayEvent[] = [];
    const relay = createEgressRelay({
      port: 0,
      bindAddresses: ['127.0.0.1'],
      dialer,
      onEvent: (event) => events.push(event),
    });
    relays.push(relay);
    await relay.ensureListening();
    const unregister = relay.registerSession({
      sessionId: 'session-x',
      token: TOKEN,
      policy: nodePolicy('node-1'),
    });
    const client = await connect(relay.listeningPort());
    const received = drain(client);
    client.write(formatEgressHandshake({ token: TOKEN, host: 'site.example.test', port: 443 }));
    client.write('ping');
    expect((await received).text).toBe('ping');
    const closedPromise = closed(client);
    unregister();
    expect(await closedPromise).toBe(true);
    expect(relay.activeSessionCount()).toBe(0);
  });

  it('refuses a wildcard bind address', () => {
    for (const address of [
      '0.0.0.0',
      '::',
      '[::]',
      '::0',
      '0:0:0:0:0:0:0:0',
      '[0:0:0:0:0:0:0:0]',
    ]) {
      expect(() => createEgressRelay({ port: 0, bindAddresses: [address] })).toThrow(/wildcard/u);
    }
    expect(() => createEgressRelay({ port: 0, bindAddresses: ['::1'] })).not.toThrow();
  });
});

describe('egress relay route through site rule', () => {
  it('routes per hostname through the site rule instead of the session default', async () => {
    const echoPort = await startEchoServer();
    const dialled: string[] = [];
    const { port } = await startRelay(
      {
        resolve: async () => [{ address: '93.184.216.34', family: 4 }],
        connect: async (address) => {
          dialled.push(address);
          return upstream(echoPort);
        },
      },
      {
        ...nodePolicy(),
        routing: {
          defaultEgress: { kind: 'node', targetId: 'node-1' },
          rules: [
            {
              id: 'rule-direct',
              workspaceId: 'workspace-1',
              scope: 'domain',
              pattern: 'example.com',
              targetKind: 'direct',
              targetId: null,
              humanizePacing: false,
              trustCookieDomains: [],
              enabled: true,
              position: 0,
            },
          ],
        },
      },
    );
    const client = await connect(port);
    const received = drain(client);
    client.write(formatEgressHandshake({ token: TOKEN, host: 'www.example.com', port: 443 }));
    client.write('route');
    expect((await received).text).toBe('route');
    expect(dialled).toEqual(['93.184.216.34']);
  });
});


describe('formatEgressEventLine', () => {
  it('renders source, tier and remoteDns alongside the routing decision', () => {
    const line = formatEgressEventLine({
      type: 'dialed',
      sessionId: 'sess-1',
      host: 'example.com',
      port: 443,
      selection: 'node',
      source: 'domain_rule',
      tier: 'L',
      remoteDns: false,
    });
    expect(line).toBe(
      '[egress] dialed session=sess-1 example.com:443 via=node source=domain_rule tier=L remoteDns=false',
    );
  });

  it('renders remoteDns=true and tier R for a remote-DNS node, and a reason on failure', () => {
    const line = formatEgressEventLine({
      type: 'failed',
      host: 'x.test',
      port: 80,
      selection: 'pool',
      source: 'global_default',
      tier: 'R',
      remoteDns: true,
      reason: '找不到指定的代理节点',
    });
    expect(line).toContain('via=pool');
    expect(line).toContain('source=global_default');
    expect(line).toContain('tier=R');
    expect(line).toContain('remoteDns=true');
    expect(line).toContain('reason=找不到指定的代理节点');
  });

  it('omits absent optional fields without printing empty placeholders', () => {
    expect(formatEgressEventLine({ type: 'closed' })).toBe('[egress] closed');
  });
});
