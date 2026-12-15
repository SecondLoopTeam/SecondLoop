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

const proxy = http.createServer((req, res) => {
  if (!tokenOk(req)) {
    log(`rejected ${req.method ?? 'GET'} ${redactUrl(req.url)} (bad token)`);
    res.writeHead(401, { 'content-type': 'text/plain' });
    res.end('unauthorized');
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
