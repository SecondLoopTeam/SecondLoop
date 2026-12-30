#!/usr/bin/env node
/**
 * Two Docker-free local development entrypoints:
 *
 * - default (`pixi run dev-local`): builds the desktop runtime pieces and launches the real
 *   SecondLoop Electron desktop window. Desktop state (Chromium profile, PGlite database,
 *   secret.key, logs, prefs) is isolated under this checkout's `.secondloop/dev/desktop/`,
 *   and the control plane binds an ephemeral loopback port so it never collides with dev-web
 *   or the packaged app. Closing the window or Ctrl-C stops every child process.
 * - `--web` (`pixi run dev-web`): embedded PGlite database, local process sandbox, local
 *   browser runtime, control plane and Vite dev server with HMR. State lives under this
 *   checkout's `.secondloop/dev/`.
 *
 * `.env` in the repository root is optional in web mode; process env wins over file values.
 */

import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import {
  DEV_KILL_WAIT_MS,
  DEV_STOP_GRACE_MS,
  SIGNING_SECRET_ENV,
  buildDesktopLaunchEnv,
  buildServerEnv,
  classifyTaskkillResult,
  devPaths,
  devWebServerBundlePath,
  exitCodeForChildExit,
  exitCodeForSignal,
  isProcessGroupAlive,
  parseDevMode,
  parseEnvText,
  parsePort,
  resolveElectronBinary,
  resolveSafeDevDesktopPaths,
  resolveSpawn,
  signalProcessTree,
  taskkillInvocation,
  waitForProcessTreesExit,
} from './dev-local-lib.mjs';

const run = promisify(execFile);
const ROOT = process.cwd();
const IS_WINDOWS = process.platform === 'win32';

const PROCESS_GROUP_PROBE_INTERVAL_MS = 150;
const children = [];
let shuttingDown = false;
let shutdownExitCode = 0;
let shutdownPromise;

function log(message) {
  console.log(`\u001b[36m[dev]\u001b[0m ${message}`);
}

function warn(message) {
  console.log(`\u001b[33m[dev]\u001b[0m ${message}`);
}

/** A TCP connect with a short timeout: enough to answer "is something listening". */
function portOpen(port, host = '127.0.0.1') {
  return new Promise((resolve) => {
    const socket = createConnection({ port, host });
    const done = (result) => {
      socket.destroy();
      resolve(result);
    };
    socket.setTimeout(400);
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
  });
}

async function readOptionalEnvFile() {
  const text = await readFile(join(ROOT, '.env'), 'utf8').catch(() => null);
  return text === null ? {} : parseEnvText(text);
}

async function ensureSigningSecret(paths, fileEnv) {
  const fromEnv = process.env[SIGNING_SECRET_ENV] ?? fileEnv[SIGNING_SECRET_ENV];
  if (fromEnv !== undefined && fromEnv.trim() !== '') return fromEnv.trim();
  await mkdir(paths.dataDir, { recursive: true, mode: 0o700 });
  try {
    const existing = (await readFile(paths.secretPath, 'utf8')).trim();
    if (existing !== '') return existing;
  } catch {
    // missing file: generate below
  }
  const generated = randomBytes(32).toString('hex');
  try {
    await writeFile(paths.secretPath, `${generated}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
  } catch (error) {
    if (error && typeof error === 'object' && error.code === 'EEXIST') {
      return (await readFile(paths.secretPath, 'utf8')).trim();
    }
    throw error;
  }
  await chmod(paths.secretPath, 0o600).catch(() => undefined);
  return generated;
}

function clearEntryProbe(entry) {
  if (entry.probeTimer !== null) {
    clearInterval(entry.probeTimer);
    entry.probeTimer = null;
  }
}

function clearAllProbeTimers() {
  for (const entry of children) clearEntryProbe(entry);
}

function unregisterChild(entry) {
  clearEntryProbe(entry);
  const index = children.indexOf(entry);
  if (index !== -1) children.splice(index, 1);
}

function processTreeAlive(entry) {
  if (entry.pid === undefined) return false;
  if (!IS_WINDOWS) return isProcessGroupAlive(entry.pid);
  return !entry.exited;
}

/** POSIX: after the direct child exits, keep probing its group until descendants are gone. */
function ensureGroupProbe(entry) {
  if (IS_WINDOWS || entry.probeTimer !== null) return;
  if (!entry.exited || entry.pid === undefined) return;
  if (!isProcessGroupAlive(entry.pid)) {
    unregisterChild(entry);
    return;
  }
  const timer = setInterval(() => {
    if (!children.includes(entry)) {
      clearEntryProbe(entry);
      return;
    }
    if (!isProcessGroupAlive(entry.pid)) unregisterChild(entry);
  }, PROCESS_GROUP_PROBE_INTERVAL_MS);
  timer.unref();
  entry.probeTimer = timer;
}

/** Drop finished entries/PGIDs as soon as their process tree is empty (POSIX) or root exited. */
function pruneChildren() {
  for (const entry of [...children]) {
    if (!processTreeAlive(entry)) unregisterChild(entry);
    else ensureGroupProbe(entry);
  }
}

/** Re-confirm an entry is still registered and its group still exists before signaling. */
function entryStillTracked(entry) {
  if (!children.includes(entry)) return false;
  if (!processTreeAlive(entry)) {
    unregisterChild(entry);
    return false;
  }
  return true;
}

function spawnChild(name, command, args, env = {}, onExit, options = {}) {
  if (shuttingDown) {
    const error = new Error(`refusing to spawn ${name}: dev runner is shutting down`);
    error.exitCode = shutdownExitCode;
    throw error;
  }
  pruneChildren();
  const spec = resolveSpawn(command, args);
  const child = spawn(spec.command, spec.args, {
    cwd: ROOT,
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: !IS_WINDOWS,
    windowsHide: true,
    windowsVerbatimArguments: spec.windowsVerbatimArguments ?? false,
  });
  const entry = {
    name,
    child,
    pid: child.pid,
    exited: false,
    exitCode: null,
    signal: null,
    error: null,
    signalMainOnly: options.signalMainOnly === true,
    probeTimer: null,
  };
  entry.exitPromise = new Promise((resolveExit) => {
    let settled = false;
    const settle = (result) => {
      if (settled) return;
      settled = true;
      resolveExit(result);
    };
    child.once('exit', (code, signal) => {
      entry.exited = true;
      entry.exitCode = code;
      entry.signal = signal;
      settle({ code, signal, error: null });
      pruneChildren();
    });
    child.once('error', (error) => {
      entry.exited = true;
      entry.error = error;
      settle({ code: null, signal: null, error });
      unregisterChild(entry);
    });
  });

  const prefix = name.padEnd(6);
  const forward = (stream, colour) => {
    stream.setEncoding('utf8');
    let buffer = '';
    stream.on('data', (chunk) => {
      buffer += chunk;
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) console.log(`${colour}${prefix}\u001b[0m ${line}`);
    });
  };
  forward(child.stdout, '\u001b[32m');
  forward(child.stderr, '\u001b[31m');

  child.on('error', (error) => {
    if (shuttingDown) return;
    warn(`${name} failed to start: ${error instanceof Error ? error.message : String(error)}`);
    void shutdown('spawn error', 1);
  });
  child.on('exit', (code, signal) => {
    if (shuttingDown) return;
    if (onExit !== undefined) {
      onExit(code, signal);
      return;
    }
    warn(`${name} exited with code ${String(code)}`);
  });

  children.push(entry);
  return entry;
}

async function runBuild(label, args) {
  log(label);
  const entry = spawnChild('build', 'pnpm', args, {}, () => {});
  const result = await entry.exitPromise;
  if (result.error !== null) {
    const error = new Error(`${label} failed: ${result.error.message}`);
    error.exitCode = 1;
    throw error;
  }
  if (result.code !== 0) {
    const exitCode = exitCodeForChildExit(result.code, result.signal);
    const reason =
      result.signal !== null
        ? `signal ${result.signal}`
        : `exit code ${String(result.code)}`;
    const error = new Error(`${label} failed (${reason})`);
    error.exitCode = exitCode;
    throw error;
  }
}

function signalChild(entry, signal) {
  if (entry.pid === undefined) return false;
  if (!entryStillTracked(entry)) return false;
  if (IS_WINDOWS) {
    if (entry.exited) {
      unregisterChild(entry);
      return false;
    }
    try {
      entry.child.kill(signal);
      return true;
    } catch (error) {
      if (error && typeof error === 'object' && error.code === 'ESRCH') {
        unregisterChild(entry);
        return false;
      }
      warn(
        `failed to signal ${entry.name} PID ${String(entry.pid)} with ${signal}: ${error instanceof Error ? error.message : String(error)}`,
      );
      return false;
    }
  }
  try {
    const sent = signalProcessTree(entry.pid, signal);
    if (!sent) unregisterChild(entry);
    return sent;
  } catch (error) {
    warn(
      `failed to signal ${entry.name} process group ${String(entry.pid)} with ${signal}: ${error instanceof Error ? error.message : String(error)}`,
    );
    return false;
  }
}

async function taskkillWindowsTree(entry) {
  if (entry.pid === undefined) return true;
  const invocation = taskkillInvocation(entry.pid);
  let outcome;
  try {
    const result = await run(invocation.command, invocation.args, {
      cwd: ROOT,
      timeout: 5_000,
      windowsHide: true,
    });
    outcome = classifyTaskkillResult({
      pid: entry.pid,
      exitCode: 0,
      stdout: typeof result.stdout === 'string' ? result.stdout : '',
      stderr: typeof result.stderr === 'string' ? result.stderr : '',
    });
  } catch (error) {
    const code = error && typeof error === 'object' ? error.code : undefined;
    outcome = classifyTaskkillResult({
      pid: entry.pid,
      exitCode: typeof code === 'number' ? code : null,
      signal:
        error && typeof error === 'object' && typeof error.signal === 'string'
          ? error.signal
          : null,
      spawnErrorCode: typeof code === 'string' ? code : null,
      spawnErrorMessage: error instanceof Error ? error.message : String(error),
      stdout:
        error && typeof error === 'object' && typeof error.stdout === 'string'
          ? error.stdout
          : '',
      stderr:
        error && typeof error === 'object' && typeof error.stderr === 'string'
          ? error.stderr
          : '',
    });
  }
  if (outcome.ok) {
    if (outcome.alreadyGone) unregisterChild(entry);
    return true;
  }
  warn(outcome.message ?? `taskkill failed for PID ${String(entry.pid)}`);
  return false;
}

async function waitForTrackedChildrenExit(entries, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    pruneChildren();
    if (
      !entries.some(
        (entry) => children.includes(entry) && processTreeAlive(entry),
      )
    ) {
      return true;
    }
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

// Platform boundary: POSIX children run in detached process groups; force-killing a wedged
// group after an extreme Electron SIGKILL is best-effort. Windows uses taskkill /T /F without
// a Job Object. Normal window close / SIGTERM relies on Electron's graceful lifecycle shutdown.
async function stopChildren() {
  try {
    pruneChildren();
    const active = [...children];
    if (active.length === 0) return true;
    const pids = active.map((entry) => entry.pid).filter((pid) => Number.isInteger(pid));
    if (IS_WINDOWS) {
      // Windows has no POSIX process groups; kill each spawned tree explicitly so
      // grandchildren (esbuild/node/vite/electron) cannot linger after shutdown or start failure.
      let clean = true;
      for (const entry of active) {
        if (entry.pid === undefined) continue;
        if (!(await taskkillWindowsTree(entry))) clean = false;
      }
      if (!(await waitForProcessTreesExit(pids, DEV_KILL_WAIT_MS))) {
        clean = false;
        for (const entry of active) {
          if (children.includes(entry) && processTreeAlive(entry)) {
            warn(
              `Windows process tree still alive after taskkill: ${entry.name} PID ${String(entry.pid)}`,
            );
          }
        }
      }
      pruneChildren();
      return clean;
    }
    for (const entry of active) {
      if (!entryStillTracked(entry)) continue;
      if (entry.signalMainOnly && !entry.exited && entry.pid !== undefined) {
        try {
          // Let Electron run its own graceful lifecycle shutdown before its helpers exit.
          process.kill(entry.pid, 'SIGTERM');
          continue;
        } catch {
          // fall through to the process-group signal below
        }
      }
      signalChild(entry, 'SIGTERM');
    }
    const stopped = await waitForTrackedChildrenExit(active, DEV_STOP_GRACE_MS);
    if (stopped) return true;
    warn(`graceful shutdown exceeded ${String(DEV_STOP_GRACE_MS)}ms — force-killing remaining dev processes`);
    for (const entry of active) {
      if (!entryStillTracked(entry)) continue;
      signalChild(entry, 'SIGKILL');
    }
    const killed = await waitForTrackedChildrenExit(active, DEV_KILL_WAIT_MS);
    if (!killed) {
      for (const entry of active) {
        if (children.includes(entry) && processTreeAlive(entry)) {
          warn(
            `process tree still alive after SIGKILL: ${entry.name} PGID ${String(entry.pid)}`,
          );
        }
      }
    }
    return killed;
  } finally {
    clearAllProbeTimers();
  }
}

async function shutdown(reason, exitCode = 0) {
  if (shutdownPromise !== undefined) return shutdownPromise;
  shuttingDown = true;
  shutdownExitCode = exitCode;
  log(`${reason} — stopping dev processes`);
  shutdownPromise = (async () => {
    const clean = await stopChildren();
    process.exit(exitCode === 0 && !clean ? 1 : exitCode);
  })();
  return shutdownPromise;
}

for (const signal of ['SIGHUP', 'SIGINT', 'SIGTERM']) {
  process.on(signal, () => void shutdown(signal, exitCodeForSignal(signal)));
}

async function waitForHealth(entry, port, attempts = 240) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (entry.exited) return false;
    try {
      const response = await fetch(`http://127.0.0.1:${String(port)}/healthz`, {
        signal: AbortSignal.timeout(800),
      });
      if (response.ok) return true;
    } catch {
      // not listening yet
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return false;
}

async function runDesktopMode() {
  const paths = resolveSafeDevDesktopPaths(ROOT);
  const electronBinary = resolveElectronBinary({ root: ROOT });
  await mkdir(paths.userDataDir, { recursive: true, mode: 0o700 });

  // The desktop shell imports the bundled control plane and serves the built SPA from the
  // same loopback origin, so it keeps the production token-injection/CSP/Host+Origin contract
  // without a Vite proxy. Build everything once at startup instead of inventing a dev proxy.
  await runBuild('building @secondloop/skill-runner harness', [
    '--filter',
    '@secondloop/skill-runner',
    'run',
    'build',
  ]);
  await runBuild('building control plane bundle', [
    '--filter',
    '@secondloop/selfhost-server',
    'run',
    'bundle',
  ]);
  await runBuild('building web UI', ['--filter', '@secondloop/web-ui', 'run', 'build']);
  await runBuild('building desktop shell', ['--filter', '@secondloop/desktop', 'run', 'build']);

  log(`starting SecondLoop desktop (isolated data: ${paths.userDataDir})`);
  spawnChild(
    'desktop',
    electronBinary,
    [join(ROOT, 'apps', 'desktop')],
    buildDesktopLaunchEnv({ userDataDir: paths.userDataDir }),
    (code, signal) => {
      const exitCode = exitCodeForChildExit(code, signal);
      if (exitCode !== 0) {
        warn(
          `desktop exited with ${signal !== null ? `signal ${signal}` : `code ${String(code)}`}`,
        );
      } else {
        log('desktop window closed');
      }
      void shutdown('desktop closed', exitCode);
    },
    { signalMainOnly: true },
  );

  console.log('');
  log('desktop window launching — close the window or press Ctrl-C to stop');
  console.log('');
}

async function runWebMode() {
  const API_PORT = parsePort('SECONDLOOP_DEV_API_PORT', process.env.SECONDLOOP_DEV_API_PORT, 3099);
  const WEB_PORT = parsePort('SECONDLOOP_DEV_WEB_PORT', process.env.SECONDLOOP_DEV_WEB_PORT, 5174);

  const apiUp = await portOpen(API_PORT);
  const webUp = await portOpen(WEB_PORT);
  if (apiUp && webUp) {
    log(`already running — http://127.0.0.1:${String(WEB_PORT)} (stop it with Ctrl-C in its terminal)`);
    return;
  }
  for (const [name, up, port] of [
    ['API', apiUp, API_PORT],
    ['web', webUp, WEB_PORT],
  ]) {
    if (up) {
      warn(`port ${String(port)} (${name}) is held by another process — set SECONDLOOP_DEV_${name.toUpperCase()}_PORT`);
      process.exit(1);
    }
  }

  const paths = devPaths(ROOT);
  await mkdir(paths.dataDir, { recursive: true, mode: 0o700 });
  await mkdir(paths.workdirRoot, { recursive: true });
  await mkdir(paths.storageRoot, { recursive: true });
  const fileEnv = await readOptionalEnvFile();
  const signingSecret = await ensureSigningSecret(paths, fileEnv);
  const serverEnv = buildServerEnv({ root: ROOT, apiPort: API_PORT, signingSecret, paths, fileEnv });

  await runBuild('building @secondloop/skill-runner harness', [
    '--filter',
    '@secondloop/skill-runner',
    'run',
    'build',
  ]);

  log(`starting API on http://127.0.0.1:${String(API_PORT)} and web on http://127.0.0.1:${String(WEB_PORT)}`);

  // dev-web writes its watch bundle beside `dist/server.js` so it never deletes or overwrites
  // the production/desktop default contract, while staying at the same directory depth.
  const bundled = devWebServerBundlePath(ROOT);
  await rm(bundled, { force: true });
  await mkdir(dirname(bundled), { recursive: true });

  // esbuild watch re-bundles on save; `node --watch` restarts the process.
  const api = spawnChild(
    'api',
    'pnpm',
    [
      '--filter',
      '@secondloop/selfhost-server',
      'exec',
      'esbuild',
      'src/main.ts',
      '--bundle',
      '--platform=node',
      '--format=esm',
      '--target=node22',
      '--outfile=dist/dev-web-server.js',
      '--external:hono',
      '--external:@hono/*',
      '--external:@electric-sql/pglite',
      '--external:drizzle-orm/pglite',
      '--external:drizzle-orm',
      '--external:playwright-core',
      '--external:chromium-bidi',
      '--external:ws',
      // Native addon (skia `.node`) cannot be inlined by esbuild; keep it external.
      '--external:@napi-rs/canvas',
      // CJS-only transitive deps call `require('path')`; this banner provides a real require.
      '--banner:js=import { createRequire as __secondloopCreateRequire } from \'node:module\'; const require = __secondloopCreateRequire(import.meta.url);',
      '--watch=forever',
    ],
    {},
  );

  // `node --watch` on a file that does not exist yet exits immediately; wait for the first build.
  let bundledReady = false;
  for (let attempt = 0; attempt < 240; attempt += 1) {
    if (api.exited) throw new Error('esbuild watcher exited before producing dist/dev-web-server.js');
    try {
      await readFile(bundled);
      bundledReady = true;
      break;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
  if (!bundledReady) {
    throw new Error(`timed out waiting for esbuild to produce ${bundled}`);
  }

  const node = spawnChild(
    'node',
    'node',
    ['--watch', '--watch-preserve-output', bundled],
    serverEnv,
  );

  const web = spawnChild(
    'web',
    'pnpm',
    [
      '--filter',
      '@secondloop/web-ui',
      'exec',
      'vite',
      '--port',
      String(WEB_PORT),
      '--strictPort',
      // Without an explicit host, Vite may bind ::1 only and 127.0.0.1 would refuse.
      '--host',
      '127.0.0.1',
    ],
    {
      SECONDLOOP_DEV_API_ORIGIN: `http://127.0.0.1:${String(API_PORT)}`,
      SECONDLOOP_DEV_OPERATOR_TOKEN: signingSecret,
    },
  );

  if (!(await waitForHealth(node, API_PORT))) {
    throw new Error(`API did not answer /healthz on 127.0.0.1:${String(API_PORT)}`);
  }
  let webReady = false;
  for (let attempt = 0; attempt < 240; attempt += 1) {
    if (web.exited) {
      throw new Error(`web server exited before listening on http://127.0.0.1:${String(WEB_PORT)}`);
    }
    if (await portOpen(WEB_PORT)) {
      webReady = true;
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  if (!webReady) {
    throw new Error(`web server did not listen on http://127.0.0.1:${String(WEB_PORT)} within timeout`);
  }

  console.log('');
  log(`ready — open http://127.0.0.1:${String(WEB_PORT)}`);
  console.log('');
}

async function main() {
  const mode = parseDevMode(process.argv.slice(2));
  if (mode === 'web') await runWebMode();
  else await runDesktopMode();
}

main().catch(async (error) => {
  if (shuttingDown) {
    await shutdownPromise;
    return;
  }
  console.error(`[dev] ${error instanceof Error ? error.message : String(error)}`);
  const exitCode =
    error !== null &&
    typeof error === 'object' &&
    Number.isInteger(error.exitCode)
      ? error.exitCode
      : 1;
  const clean = await stopChildren().catch((stopError) => {
    console.error(
      `[dev] failed to stop dev processes: ${stopError instanceof Error ? stopError.message : String(stopError)}`,
    );
    return false;
  });
  process.exit(exitCode === 0 && !clean ? 1 : exitCode);
});
