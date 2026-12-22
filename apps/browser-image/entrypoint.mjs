#!/usr/bin/env node
/**
 * PID 1 for the browser container.
 *
 * Three jobs, all learned from the Phase 0 PoC and hardened for the zero-key boundary:
 *
 * 1. Launch Chrome with a DevTools endpoint on 127.0.0.1:9222 (headless by default, a real
 *    window on Xvfb when `BROWSER_MODE=headful`). Headless Chrome ignores
 *    `--remote-debugging-address=0.0.0.0` and only binds loopback.
 * 2. Bridge 0.0.0.0:9223 -> 127.0.0.1:9222 with a small HTTP/WebSocket forwarder.
 * 3. **Authenticate every forwarded request** with a per-session token (`BROWSER_CDP_TOKEN`)
 *    the control plane injects at container start. The token is never in the Skill sandbox
 *    environment or workspace. This is the hard stop on CDP reachability: a Skill container
 *    that guesses the mapped port still cannot read `/json/version` or open a DevTools
 *    WebSocket, so it cannot drive the browser. (On OrbStack a container can reach a
 *    host-loopback port via `host.docker.internal`, so loopback binding alone is not enough.)
 *
 * Signals are handled so `docker stop` reaps Chromium instead of leaving a zombie.
 *
 * The browser is the Chrome for Testing binary baked into this image at
 * `SECONDLOOP_CHROME_PATH` (real Chrome, proprietary H.264/AAC decoders included), not a
 * Playwright-downloaded Chromium, so the executable is resolved from that path rather than
 * from `chromium.executablePath()`.
 *
 * `BROWSER_MODE` selects how it is presented:
 *
 * - `headless` (default): `--headless=new`, no display, exactly today's behaviour.
 * - `headful`: a real window on an in-container Xvfb `:99` at the same 1280x800 geometry, and
 *   `--headless=new` is dropped, so the `HeadlessChrome` UA marker and the headless render
 *   path disappear.
 *
 * Both modes keep the explicit Playwright viewport on the context side, so the page's
 * viewport (and therefore every SoM label coordinate and Live Watch click point) is the same
 * 1280x800 rectangle in either mode — the window chrome in headful mode cannot shift it.
 */
import { spawn } from 'node:child_process';
import { timingSafeEqual } from 'node:crypto';
import { existsSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import {
  EGRESS_HANDSHAKE_MAX_BYTES,
  SOCKS_ATYP_IPV4,
  SOCKS_VERSION,
  parseSocks5Handshake,
} from './egress-socks5.mjs';

const CDP_PORT = Number(process.env.BROWSER_CDP_PORT ?? '9222');
const FORWARD_PORT = Number(process.env.BROWSER_FORWARD_PORT ?? '9223');
const WINDOW_SIZE = process.env.BROWSER_WINDOW_SIZE ?? '1280,800';
const USER_DATA_DIR = process.env.BROWSER_USER_DATA_DIR ?? '/tmp/chrome-profile';
/** The pinned Chrome for Testing binary installed by the Dockerfile. */
const CHROME_PATH = process.env.SECONDLOOP_CHROME_PATH ?? '/opt/chrome/chrome';
/** `headless` keeps today's behaviour; `headful` puts the same browser on an Xvfb window. */
const BROWSER_MODE = (process.env.BROWSER_MODE ?? 'headless').trim().toLowerCase();
/** Xvfb display for headful mode (the Dockerfile installs Xvfb). */
const DISPLAY_NUMBER = process.env.BROWSER_DISPLAY ?? ':99';
/**
 * Egress relay entry (Issue #57 M3a).
 *
 * When the control plane decided this session must leave through a proxy, it starts the relay
 * and tells this container where to find it by setting `BROWSER_EGRESS_RELAY_PORT`. That single
 * variable is the switch: without it nothing below runs, no SOCKS5 listener exists and Chromium
 * gets exactly the argument list it had before this milestone (zero regression).
 *
 * The browser cannot present proxy credentials, and the hard rule is that no credential may
 * ever be in this container, so the SOCKS5 server here is deliberately *unauthenticated* and
 * bound to `127.0.0.1` inside this container only. Each CONNECT becomes one TCP connection to
 * the control-plane relay, prefixed with one handshake line carrying `BROWSER_CDP_TOKEN` — the
 * token this container already has — so the relay knows which session's policy to apply.
 * Everything after that line is a byte pipe; the relay owns authentication, routing and SSRF.
 */
const EGRESS_RELAY_PORT = parsePortEnv(process.env.BROWSER_EGRESS_RELAY_PORT);
const EGRESS_ENABLED = EGRESS_RELAY_PORT !== null;
const EGRESS_PORT = parsePortEnv(process.env.BROWSER_EGRESS_PORT) ?? 1080;
const EGRESS_RELAY_HOST =
  (process.env.BROWSER_EGRESS_HOST ?? 'host.docker.internal').trim() || 'host.docker.internal';

function parsePortEnv(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') return null;
  const port = Number(raw.trim());
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : null;
}
if (BROWSER_MODE !== 'headless' && BROWSER_MODE !== 'headful') {
  process.stderr.write(
    `[browser-image] BROWSER_MODE must be 'headless' or 'headful' (got ${JSON.stringify(BROWSER_MODE)})\n`,
  );
  process.exit(1);
}
const HEADFUL = BROWSER_MODE === 'headful';
/** Per-session secret. Every proxied request must present it. */
const CDP_TOKEN = process.env.BROWSER_CDP_TOKEN ?? '';
/**
 * Escape hatch for a throwaway local run. Without it an empty token is a hard refusal rather
 * than an open CDP port: a missing environment variable must fail closed, not silently publish
 * DevTools to whatever can reach the mapped port.
 */
const ALLOW_INSECURE_NO_TOKEN = process.env.BROWSER_ALLOW_INSECURE_NO_TOKEN === '1';
if (CDP_TOKEN === '' && !ALLOW_INSECURE_NO_TOKEN) {
  process.stderr.write(
    '[browser-image] BROWSER_CDP_TOKEN is required (set BROWSER_ALLOW_INSECURE_NO_TOKEN=1 only for a throwaway local run)\n',
  );
  process.exit(1);
}
/** Header first: a header never lands in a URL, a proxy access log or a stack trace. */
const TOKEN_HEADER = 'x-secondloop-cdp-token';
const TOKEN_BYTES = Buffer.from(CDP_TOKEN, 'utf8');

function log(message) {
  process.stdout.write(`[browser-image] ${message}\n`);
}

/**
 * Fail with a sentence instead of a bare `spawn ENOENT` (`docker` would only show the latter
 * as `node: internal/child_process` noise). A missing binary means the image is broken or an
 * operator pointed `SECONDLOOP_CHROME_PATH` elsewhere.
 */
if (!existsSync(CHROME_PATH)) {
  process.stderr.write(`[browser-image] Chrome binary not found at ${CHROME_PATH}\n`);
  process.exit(1);
}
log(`chrome executable: ${CHROME_PATH} (mode: ${BROWSER_MODE})`);

/**
 * Xvfb in headful mode. It is started by this process, as the same non-root user, and the
 * socket it creates under `/tmp/.X11-unix` is what Chrome waits for.
 * `-nolisten tcp` keeps the display on the container's unix socket only — nothing may attach
 * to it from another container over the network.
 */
let xvfb;
if (HEADFUL) {
  const [width = '1280', height = '800'] = WINDOW_SIZE.split(',');
  const screen = `${width}x${height}x24`;
  xvfb = spawn('Xvfb', [DISPLAY_NUMBER, '-screen', '0', screen, '-nolisten', 'tcp'], {
    stdio: ['ignore', 'inherit', 'inherit'],
  });
  // Chrome connects immediately at launch and aborts if the display is not accepting yet, so
  // the socket has to exist first. Bounded wait: an Xvfb that never comes up is a hard error.
  const deadline = Date.now() + 10_000;
  while (!existsSync(`/tmp/.X11-unix/X${DISPLAY_NUMBER.replace(/^:/, '')}`)) {
    if (Date.now() > deadline) {
      process.stderr.write(`[browser-image] Xvfb did not create display ${DISPLAY_NUMBER}\n`);
      process.exit(1);
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  log(`xvfb display ${DISPLAY_NUMBER} ready (${screen})`);
}

/**
 * Container-local SOCKS5 entry for the egress relay (Issue #57 M3a).
 *
 * Minimal on purpose — CONNECT only, no authentication, loopback only. Anything else (BIND, UDP
 * ASSOCIATE, IPv6 address type) is answered with the matching SOCKS5 error so Chromium fails the
 * request instead of silently falling back to a direct dial, which would leak the host's real
 * egress IP.
 */
/** SOCKS5 reply codes (RFC 1928 §6) used below. */
const SOCKS_REP_SERVER_FAILURE = 0x01;
const SOCKS_REP_CMD_NOT_SUPPORTED = 0x07;
const SOCKS_REP_ATYP_NOT_SUPPORTED = 0x08;
/** Per-socket deadline for the two SOCKS5 handshake messages (not for the tunnel itself). */
const EGRESS_HANDSHAKE_TIMEOUT_MS = 10_000;
/** Deadline for the control-plane relay TCP connect. */
const EGRESS_RELAY_CONNECT_TIMEOUT_MS = 10_000;
/** Maximum concurrent in-container SOCKS5 connections. */
const EGRESS_MAX_CONNECTIONS = 256;

let egressServer;
const egressSockets = new Set();

function socksReply(client, code) {
  // BND.ADDR/BND.PORT are all zero: this server never binds a listening endpoint for the client.
  try {
    client.write(Buffer.from([SOCKS_VERSION, code, 0x00, SOCKS_ATYP_IPV4, 0, 0, 0, 0, 0, 0]));
  } catch {
    // socket already gone
  }
}

function egressPipe(client, relay) {
  const closeBoth = () => {
    client.destroy();
    relay.destroy();
  };
  client.on('error', closeBoth);
  relay.on('error', closeBoth);
  client.on('close', () => relay.destroy());
  relay.on('close', () => client.destroy());
  // Forward half-close in both directions (the relay keeps the tunnel open until FIN).
  client.on('end', () => {
    try {
      relay.end();
    } catch {
      // already gone
    }
  });
  relay.on('end', () => {
    try {
      client.end();
    } catch {
      // already gone
    }
  });
  client.pipe(relay);
  relay.pipe(client);
}

function handleEgressConnection(client) {
  egressSockets.add(client);
  client.once('close', () => egressSockets.delete(client));
  client.on('error', () => client.destroy());
  client.setNoDelay(true);
  let buffer = Buffer.alloc(0);
  let greetingAckSent = false;
  const timer = setTimeout(() => client.destroy(), EGRESS_HANDSHAKE_TIMEOUT_MS);
  timer.unref?.();

  const finishHandshake = () => {
    clearTimeout(timer);
    client.removeListener('data', onData);
    // Bytes that arrive while the relay connects wait in the socket queue instead of being lost;
    // the pipe resumes flow once it is set up.
    client.pause();
  };

  const onData = (chunk) => {
    // Check the total length BEFORE concatenating, so a hostile stream cannot grow the buffer
    // past the handshake cap; the pure parser repeats the check for direct callers.
    if (buffer.length + chunk.length > EGRESS_HANDSHAKE_MAX_BYTES) {
      finishHandshake();
      client.destroy();
      return;
    }
    buffer = Buffer.concat([buffer, chunk]);
    const parsed = parseSocks5Handshake(buffer, EGRESS_HANDSHAKE_MAX_BYTES);
    if (parsed.greetingAccepted === true && !greetingAckSent) {
      greetingAckSent = true;
      try {
        client.write(Buffer.from([SOCKS_VERSION, 0x00]));
      } catch {
        client.destroy();
        return;
      }
    }
    if (parsed.status === 'need_more') return;
    if (parsed.status === 'too_long') {
      finishHandshake();
      client.destroy();
      return;
    }
    if (parsed.status === 'error') {
      finishHandshake();
      if (parsed.action === 'reject_method') {
        try {
          client.end(Buffer.from([SOCKS_VERSION, 0xff]));
        } catch {
          client.destroy();
        }
        return;
      }
      if (parsed.action === 'cmd_unsupported') {
        socksReply(client, SOCKS_REP_CMD_NOT_SUPPORTED);
        client.end();
        return;
      }
      if (parsed.action === 'atyp_unsupported') {
        socksReply(client, SOCKS_REP_ATYP_NOT_SUPPORTED);
        client.end();
        return;
      }
      if (parsed.action === 'server_failure') {
        socksReply(client, SOCKS_REP_SERVER_FAILURE);
        client.end();
        return;
      }
      client.destroy();
      return;
    }
    finishHandshake();
    const { host, port: targetPort, pending } = parsed;

    const relay = net.connect({
      host: EGRESS_RELAY_HOST,
      port: EGRESS_RELAY_PORT,
      allowHalfOpen: true,
    });
    egressSockets.add(relay);
    relay.once('close', () => egressSockets.delete(relay));
    let connected = false;
    const connectTimer = setTimeout(() => {
      if (connected) return;
      log('egress relay connect timeout');
      relay.destroy();
      socksReply(client, SOCKS_REP_SERVER_FAILURE);
      client.end();
    }, EGRESS_RELAY_CONNECT_TIMEOUT_MS);
    connectTimer.unref?.();
    client.once('close', () => {
      clearTimeout(connectTimer);
      if (!connected) relay.destroy();
    });
    relay.once('connect', () => {
      if (client.destroyed) {
        relay.destroy();
        return;
      }
      connected = true;
      clearTimeout(connectTimer);
      // The one line the relay believes: which session (token), and where to.
      relay.write(`EGRESS ${CDP_TOKEN} ${host} ${targetPort}\n`);
      socksReply(client, 0x00);
      if (pending.length > 0) relay.write(pending);
      client.resume();
      egressPipe(client, relay);
      log(`egress connect ${host}:${targetPort} -> relay ${EGRESS_RELAY_HOST}:${EGRESS_RELAY_PORT}`);
    });
    relay.once('error', (error) => {
      clearTimeout(connectTimer);
      if (connected) return;
      log(`egress relay unavailable (${error.code ?? error.message})`);
      socksReply(client, SOCKS_REP_SERVER_FAILURE);
      client.end();
    });
  };
  client.on('data', onData);
}

async function startEgressServer() {
  const server = net.createServer({ allowHalfOpen: true }, handleEgressConnection);
  server.maxConnections = EGRESS_MAX_CONNECTIONS;
  await listenRelayServer(server, '127.0.0.1', EGRESS_PORT);
  egressServer = server;
  log(
    `egress socks5 127.0.0.1:${EGRESS_PORT} -> ${EGRESS_RELAY_HOST}:${EGRESS_RELAY_PORT}` +
      ' (proxy credential stays in the control plane)',
  );
}

if (EGRESS_ENABLED) {
  try {
    await startEgressServer();
  } catch (error) {
    // Without the entry Chromium would be pointed at a dead proxy: fail the container instead of
    // silently browsing without the egress the control plane asked for.
    process.stderr.write(
      `[browser-image] cannot listen on 127.0.0.1:${EGRESS_PORT} for the egress relay: ${error?.code ?? error?.message ?? 'unknown'}\n`,
    );
    process.exit(1);
  }
}

const args = [
  ...(HEADFUL ? [] : ['--headless=new']),
  `--remote-debugging-port=${CDP_PORT}`,
  '--remote-debugging-address=127.0.0.1',
  // Required under CapDrop ALL + no-new-privileges: the setuid sandbox cannot be set up.
  '--no-sandbox',
  '--disable-gpu',
  // Issue #57 M6: without this Chrome 131+ hands a page no WebGL context at all. The container has
  // no GPU and `--disable-gpu` is deliberate (software compositing keeps screenshots deterministic),
  // so the only renderer available is SwiftShader — and since 131 upstream refuses to fall back to
  // software WebGL unless the embedder explicitly opts in. Measured on Chrome 159: `webgl`/`webgl2`
  // go from absent to present with this flag alone; adding `--use-gl=angle --use-angle=swiftshader`
  // changes nothing (same renderer string), and dropping `--disable-gpu` does not help either, so the
  // one flag is the whole delta. The cost is that the renderer string names SwiftShader
  // (`ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (LLVM 10.0.0)…), SwiftShader driver)`), which is
  // itself a detectable signal; that is still closer to a real desktop than a browser with no WebGL.
  '--enable-unsafe-swiftshader',
  '--disable-dev-shm-usage',
  '--no-first-run',
  '--no-default-browser-check',
  '--disable-background-networking',
  // Issue #57 M3a: only a relay session gets a proxy. There is no `--proxy-bypass-list`: Chromium's
  // implicit loopback bypass is exactly what is wanted (a page asking for 127.0.0.1 dials the
  // container's own loopback and is stopped by the page-level SSRF gate, while every public
  // request goes through the SOCKS5 entry above).
  ...(EGRESS_ENABLED ? [`--proxy-server=socks5://127.0.0.1:${EGRESS_PORT}`] : []),
  '--remote-allow-origins=*',
  `--window-size=${WINDOW_SIZE}`,
  `--user-data-dir=${USER_DATA_DIR}`,
  'about:blank',
];

const chrome = spawn(CHROME_PATH, args, {
  stdio: ['ignore', 'inherit', 'inherit'],
  // Only headful needs a display; setting it in headless mode would be a lie about how the
  // browser was started.
  env: HEADFUL ? { ...process.env, DISPLAY: DISPLAY_NUMBER } : process.env,
});

let shuttingDown = false;

/**
 * Constant-time token check.
 *
 * `===` on the token leaks its length and prefix through timing, which is enough to recover a
 * short secret one byte at a time over a local socket. `timingSafeEqual` needs equal-length
 * buffers, so a length mismatch is refused before the comparison (length is not secret here).
 */
function sameToken(candidate) {
  if (typeof candidate !== 'string' || candidate === '') return false;
  const given = Buffer.from(candidate, 'utf8');
  if (given.length !== TOKEN_BYTES.length) return false;
  return timingSafeEqual(given, TOKEN_BYTES);
}

function tokenOk(req) {
  if (CDP_TOKEN === '') return ALLOW_INSECURE_NO_TOKEN;
  const header = req.headers?.[TOKEN_HEADER];
  const fromHeader = Array.isArray(header) ? header[0] : header;
  if (sameToken(fromHeader)) return true;
  // The query fallback exists only because Playwright's CDP URL carries it; the header is
  // preferred and is what the control plane actually sends.
  try {
    return sameToken(new URL(req.url ?? '/', 'http://x').searchParams.get('token'));
  } catch {
    return false;
  }
}

/** Never echo a URL (which may carry `?token=`) into a log line. */
function redactUrl(rawUrl) {
  try {
    const url = new URL(rawUrl ?? '/', 'http://x');
    if (url.searchParams.has('token')) url.searchParams.set('token', '[redacted]');
    return `${url.pathname}${url.search}`;
  } catch {
    return '[unparsable-url]';
  }
}

/** Strip the token (and only the token) from the path the upstream CDP actually sees. */
function upstreamPath(rawUrl) {
  const url = new URL(rawUrl ?? '/', 'http://x');
  url.searchParams.delete('token');
  return `${url.pathname}${url.search}`;
}

/**
 * On-demand loopback TCP relays (`POST /local-relay`, `DELETE /local-relay/:port`).
 *
 * The browser container lives on its own Docker network, so a page that asks for
 * `http://localhost:3000` would dial the container's own loopback instead of the host. Rewriting
 * the URL to `host.docker.internal` would change Origin/Host/Cookie/sessionStorage/TLS, so the
 * control plane instead asks this forwarder to listen on the container's loopback and pipe raw
 * TCP to the host port. The page keeps its original URL and origin.
 */
const RELAY_TARGET_HOSTS = new Set(
  (process.env.BROWSER_RELAY_TARGET_HOSTS ?? 'host.docker.internal')
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry !== ''),
);
/** Container-internal ports a relay may never occupy or dial. */
const RELAY_ALWAYS_BLOCKED = new Set([
  CDP_PORT,
  FORWARD_PORT,
  ...(EGRESS_ENABLED ? [EGRESS_PORT] : []),
]);
/** listenPort -> { servers, sockets, targetHost, targetPort } */
const relays = new Map();
/** listenPort -> { targetHost, targetPort, promise } while a relay is being set up. */
const pendingRelays = new Map();

function parsePort(value) {
  const port = typeof value === 'number' ? value : Number(value);
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : null;
}

function readBody(req, limitBytes = 65_536) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limitBytes) {
        reject(new Error('body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
  res.end(body);
}

function listenRelayServer(server, host, port) {
  return new Promise((resolve, reject) => {
    const onError = (error) => {
      server.removeListener('listening', onListening);
      reject(error);
    };
    const onListening = () => {
      server.removeListener('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen({ host, port, exclusive: true });
  });
}

function startRelayConnectionPump(relay, client, targetHost, targetPort) {
  const upstream = net.connect({ host: targetHost, port: targetPort });
  relay.sockets.add(client);
  relay.sockets.add(upstream);
  const closeBoth = () => {
    client.destroy();
    upstream.destroy();
  };
  client.on('error', closeBoth);
  upstream.on('error', closeBoth);
  client.on('close', () => {
    relay.sockets.delete(client);
    upstream.destroy();
  });
  upstream.on('close', () => {
    relay.sockets.delete(upstream);
    client.destroy();
  });
  client.pipe(upstream);
  upstream.pipe(client);
}

async function handleLocalRelayCreate(req, res) {
  let body;
  try {
    body = JSON.parse((await readBody(req)) || '{}');
  } catch {
    sendJson(res, 400, { error: 'invalid JSON body' });
    return;
  }
  const listenPort = parsePort(body.listenPort);
  const targetPort = parsePort(body.targetPort ?? body.listenPort);
  const targetHost = typeof body.targetHost === 'string' && body.targetHost !== '' ? body.targetHost : 'host.docker.internal';
  if (!RELAY_TARGET_HOSTS.has(targetHost)) {
    sendJson(res, 400, { error: 'targetHost is not in the relay allowlist' });
    return;
  }
  if (listenPort === null || targetPort === null) {
    sendJson(res, 400, { error: 'listenPort and targetPort must be integers between 1 and 65535' });
    return;
  }
  const blocked = new Set(RELAY_ALWAYS_BLOCKED);
  if (Array.isArray(body.blockedPorts)) {
    for (const entry of body.blockedPorts) {
      const port = parsePort(entry);
      if (port !== null) blocked.add(port);
    }
  }
  if (blocked.has(listenPort) || blocked.has(targetPort)) {
    sendJson(res, 403, { error: 'port is blocked by the infrastructure port policy' });
    return;
  }
  const sameTarget = (entry) => entry.targetHost === targetHost && entry.targetPort === targetPort;
  const existing = relays.get(listenPort);
  if (existing !== undefined) {
    if (sameTarget(existing)) {
      // Idempotent: a concurrent or retried setup for the same target reuses the live relay.
      sendJson(res, 200, { ok: true, listenPort, targetHost, targetPort, existing: true });
    } else {
      sendJson(res, 409, { error: 'a relay already listens on this port for a different target' });
    }
    return;
  }
  const pending = pendingRelays.get(listenPort);
  if (pending !== undefined) {
    if (!sameTarget(pending)) {
      sendJson(res, 409, { error: 'a relay is already being set up on this port for a different target' });
      return;
    }
    try {
      await pending.promise;
      sendJson(res, 200, { ok: true, listenPort, targetHost, targetPort, existing: true });
    } catch (error) {
      sendJson(res, 409, { error: `cannot listen on 127.0.0.1:${listenPort}: ${error?.code ?? error?.message ?? 'unknown'}` });
    }
    return;
  }

  const relay = { servers: [], sockets: new Set(), targetHost, targetPort };
  const creation = (async () => {
    const onConnection = (client) => startRelayConnectionPump(relay, client, targetHost, targetPort);
    const v4 = net.createServer(onConnection);
    await listenRelayServer(v4, '127.0.0.1', listenPort);
    relay.servers.push(v4);
    // `[::1]` is best-effort: a runtime without IPv6 loopback still gets the v4 relay.
    const v6 = net.createServer(onConnection);
    try {
      await listenRelayServer(v6, '::1', listenPort);
      relay.servers.push(v6);
    } catch {
      // IPv6 loopback unavailable; keep the v4 listener.
    }
    relays.set(listenPort, relay);
    log(`local relay 127.0.0.1:${listenPort} -> ${targetHost}:${targetPort}`);
  })();
  pendingRelays.set(listenPort, { targetHost, targetPort, promise: creation });
  try {
    await creation;
    sendJson(res, 200, { ok: true, listenPort, targetHost, targetPort });
  } catch (error) {
    closeRelay(relay);
    sendJson(res, 409, { error: `cannot listen on 127.0.0.1:${listenPort}: ${error?.code ?? error?.message ?? 'unknown'}` });
  } finally {
    pendingRelays.delete(listenPort);
  }
}

function closeRelay(relay) {
  for (const server of relay.servers) {
    try {
      server.close();
    } catch {
      // already closed
    }
  }
  for (const socket of relay.sockets) {
    try {
      socket.destroy();
    } catch {
      // already gone
    }
  }
  relay.sockets.clear();
}

function handleLocalRelayDelete(rawUrl, res) {
  const pathname = new URL(rawUrl ?? '/', 'http://x').pathname;
  const port = parsePort(pathname.slice('/local-relay/'.length));
  if (port === null) {
    sendJson(res, 400, { error: 'invalid port' });
    return;
  }
  const relay = relays.get(port);
  if (relay === undefined) {
    sendJson(res, 404, { error: 'no relay on this port' });
    return;
  }
  relays.delete(port);
  closeRelay(relay);
  log(`local relay on port ${port} closed`);
  sendJson(res, 200, { ok: true, listenPort: port });
}

const proxy = http.createServer((req, res) => {
  if (!tokenOk(req)) {
    log(`rejected ${req.method ?? 'GET'} ${redactUrl(req.url)} (bad token)`);
    res.writeHead(401, { 'content-type': 'text/plain' });
    res.end('unauthorized');
    return;
  }
  let pathname = '';
  try {
    pathname = new URL(req.url ?? '/', 'http://x').pathname;
  } catch {
    pathname = '';
  }
  if (pathname === '/local-relay' && req.method === 'POST') {
    void handleLocalRelayCreate(req, res).catch(() => {
      try {
        sendJson(res, 500, { error: 'relay setup failed' });
      } catch {
        // response already finished
      }
    });
    return;
  }
  if (pathname.startsWith('/local-relay/') && req.method === 'DELETE') {
    handleLocalRelayDelete(req.url, res);
    return;
  }
  if (pathname === '/egress-status' && req.method === 'GET') {
    // Authenticated health metadata: lets the control plane verify the container really enabled
    // its SOCKS5 entry (an old image without it would silently browse with the host's real IP).
    sendJson(res, 200, {
      enabled: EGRESS_ENABLED,
      port: EGRESS_ENABLED ? EGRESS_PORT : 0,
    });
    return;
  }
  const upstream = http.request(
    {
      host: '127.0.0.1',
      port: CDP_PORT,
      path: upstreamPath(req.url),
      method: req.method,
      headers: { ...req.headers, host: `127.0.0.1:${CDP_PORT}` },
    },
    (upstreamRes) => {
      res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
      upstreamRes.pipe(res);
    },
  );
  upstream.on('error', () => {
    try {
      res.writeHead(502, { 'content-type': 'text/plain' });
      res.end('bad gateway');
    } catch {
      // response already finished
    }
  });
  req.pipe(upstream);
});

proxy.on('upgrade', (req, clientSocket, head) => {
  if (!tokenOk(req)) {
    try {
      clientSocket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
    } catch {
      // ignore
    }
    clientSocket.destroy();
    return;
  }
  const path = upstreamPath(req.url);
  const upstreamSocket = net.connect(CDP_PORT, '127.0.0.1', () => {
    let raw = `${req.method} ${path} HTTP/1.1\r\n`;
    for (const [key, value] of Object.entries(req.headers)) {
      if (value === undefined) continue;
      if (key.toLowerCase() === 'host') raw += `host: 127.0.0.1:${CDP_PORT}\r\n`;
      else if (Array.isArray(value)) raw += `${key}: ${value.join(', ')}\r\n`;
      else raw += `${key}: ${value}\r\n`;
    }
    raw += '\r\n';
    upstreamSocket.write(raw);
    if (head && head.length > 0) upstreamSocket.write(head);
    clientSocket.pipe(upstreamSocket);
    upstreamSocket.pipe(clientSocket);
  });
  upstreamSocket.on('error', () => {
    try {
      clientSocket.destroy();
    } catch {
      // ignore
    }
  });
  clientSocket.on('error', () => upstreamSocket.destroy());
});

proxy.on('error', (error) => {
  log(`cdp proxy error: ${error.message}`);
  shutdown('proxy-error', 1);
});
proxy.listen(FORWARD_PORT, '0.0.0.0', () => {
  log(
    `forwarding 0.0.0.0:${FORWARD_PORT} -> 127.0.0.1:${CDP_PORT}` +
      (CDP_TOKEN === '' ? ' (INSECURE: no token required)' : ' (token required)'),
  );
});

/**
 * Stop Chromium first, then exit. A hard deadline guarantees the container always dies even
 * if Chromium ignores SIGTERM.
 */
function shutdown(reason, code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  log(`${reason}; shutting down`);
  for (const relay of relays.values()) closeRelay(relay);
  relays.clear();
  for (const socket of egressSockets) {
    try {
      socket.destroy();
    } catch {
      // already gone
    }
  }
  egressSockets.clear();
  try {
    egressServer?.close();
  } catch {
    // ignore
  }
  try {
    proxy.close();
  } catch {
    // ignore
  }
  if (!chrome.killed) chrome.kill('SIGTERM');
  // Chrome first (it owns the connection), then the display it was drawing on.
  if (xvfb !== undefined && !xvfb.killed) xvfb.kill('SIGTERM');
  const deadline = setTimeout(() => {
    try {
      chrome.kill('SIGKILL');
    } catch {
      // already gone
    }
    process.exit(code);
  }, 3000);
  chrome.once('exit', () => {
    clearTimeout(deadline);
    process.exit(code);
  });
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

chrome.on('exit', (code, signal) => {
  if (shuttingDown) return;
  log(`chromium exited (code=${code}, signal=${signal})`);
  shutdown('chromium-exit', code ?? 1);
});

xvfb?.on('exit', (code, signal) => {
  if (shuttingDown) return;
  log(`xvfb exited (code=${code}, signal=${signal})`);
  shutdown('xvfb-exit', code ?? 1);
});
