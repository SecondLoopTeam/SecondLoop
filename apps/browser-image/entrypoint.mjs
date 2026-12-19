#!/usr/bin/env node
/**
 * PID 1 for the browser container.
 *
 * Three jobs, all learned from the Phase 0 PoC and hardened for the zero-key boundary:
 *
 * 1. Launch a headless Chromium with a DevTools endpoint on 127.0.0.1:9222. Headless
 *    Chromium ignores `--remote-debugging-address=0.0.0.0` and only binds loopback.
 * 2. Bridge 0.0.0.0:9223 -> 127.0.0.1:9222 with a small HTTP/WebSocket forwarder.
 * 3. **Authenticate every forwarded request** with a per-session token (`BROWSER_CDP_TOKEN`)
 *    the control plane injects at container start. The token is never in the Skill sandbox
 *    environment or workspace. This is the hard stop on CDP reachability: a Skill container
 *    that guesses the mapped port still cannot read `/json/version` or open a DevTools
 *    WebSocket, so it cannot drive the browser. (On OrbStack a container can reach a
 *    host-loopback port via `host.docker.internal`, so loopback binding alone is not enough.)
 *
 * Signals are handled so `docker stop` reaps Chromium instead of leaving a zombie.
 */
import { spawn } from 'node:child_process';
import { timingSafeEqual } from 'node:crypto';
import http from 'node:http';
import net from 'node:net';
import { chromium } from 'playwright-core';

const CDP_PORT = Number(process.env.BROWSER_CDP_PORT ?? '9222');
const FORWARD_PORT = Number(process.env.BROWSER_FORWARD_PORT ?? '9223');
const WINDOW_SIZE = process.env.BROWSER_WINDOW_SIZE ?? '1280,800';
const USER_DATA_DIR = process.env.BROWSER_USER_DATA_DIR ?? '/tmp/chrome-profile';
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

const executablePath = chromium.executablePath();
log(`chromium executable: ${executablePath}`);

const args = [
  '--headless=new',
  `--remote-debugging-port=${CDP_PORT}`,
  '--remote-debugging-address=127.0.0.1',
  // Required under CapDrop ALL + no-new-privileges: the setuid sandbox cannot be set up.
  '--no-sandbox',
  '--disable-gpu',
  '--disable-dev-shm-usage',
  '--no-first-run',
  '--no-default-browser-check',
  '--disable-background-networking',
  '--remote-allow-origins=*',
  `--window-size=${WINDOW_SIZE}`,
  `--user-data-dir=${USER_DATA_DIR}`,
  'about:blank',
];

const chrome = spawn(executablePath, args, { stdio: ['ignore', 'inherit', 'inherit'] });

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
const RELAY_ALWAYS_BLOCKED = new Set([CDP_PORT, FORWARD_PORT]);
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
  try {
    proxy.close();
  } catch {
    // ignore
  }
  if (!chrome.killed) chrome.kill('SIGTERM');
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
