#!/usr/bin/env node
/**
 * One command for a working local environment: databases, both dev servers, and the
 * browser-facing URL.
 *
 * What "reuse" means here, and why each service is handled differently:
 *
 * - Postgres and Inngest are containers that hold state and take seconds to start. If
 *   they are already up they are left alone; a stopped one is started, never recreated,
 *   because recreating would discard the run history the operator is in the middle of.
 * - The control plane and the SPA are the two things being edited. Restarting them is the
 *   whole point, so they are never "reused" across invocations — but within a session
 *   they are watched rather than rebuilt: esbuild re-bundles in under 100ms and `node
 *   --watch` reloads the process, and Vite serves modules with HMR. A full image rebuild
 *   is the slow path and is not used here at all.
 * - The sandbox image is built once and only rebuilt when its inputs change.
 *
 * Ports are configurable because 3080 is commonly taken by something else on a dev
 * machine; nothing here assumes it is free.
 */

import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { createConnection } from 'node:net';
import { promisify } from 'node:util';
import {
  BROWSER_IMAGE_INPUTS,
  browserImageTag,
  hashInputs,
  imageBuildArgs,
  imageProbeArgs,
  inputDigest,
  sandboxImageTag,
  serverImageEnv,
} from './dev-local-lib.mjs';

const run = promisify(execFile);
const ROOT = process.cwd();

/**
 * Where state that every worktree of this repository may share lives.
 *
 * A linked worktree gets its own working directory but shares the repository's `.git`
 * directory, so that is the one place both checkouts can agree on. Anything recorded
 * here is about the *inputs* (content hashes), never about a checkout, which is what
 * makes it safe to share: two worktrees at the same commit describe the same image.
 */
async function sharedStateDir() {
  const { stdout } = await run('git', ['rev-parse', '--git-common-dir'], { cwd: ROOT }).catch(() => ({ stdout: '' }));
  const common = stdout.trim();
  // A bare or unusual layout has no usable common directory; per-checkout state is still
  // correct, just not shared.
  if (common === '') return join(ROOT, '.secondloop');
  // `--git-common-dir` answers with an absolute path here and a path relative to the
  // checkout elsewhere; `join` does not discard its first argument for an absolute second
  // one, so resolving against ROOT unconditionally produced a nonsense nested path and the
  // shared record was never found.
  const base = isAbsolute(common) ? common : join(ROOT, common);
  return join(base, 'secondloop');
}
const COMPOSE = ['compose', '-f', join(ROOT, 'docker/docker-compose.yml')];
// Filled in by main() once the env file is located: `docker compose` looks for `.env`
// beside the compose file, which a worktree may not have.
let composeEnvFile = '';

const API_PORT = Number(process.env.SECONDLOOP_DEV_API_PORT ?? 3099);
const WEB_PORT = Number(process.env.SECONDLOOP_DEV_WEB_PORT ?? 5174);
const PG_PORT = Number(process.env.SECONDLOOP_DEV_PG_PORT ?? 55432);
const INNGEST_PORT = Number(process.env.SECONDLOOP_DEV_INNGEST_PORT ?? 8288);

const children = [];
let shuttingDown = false;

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

/** Compose arguments, plus `--env-file` when the file is not the one compose would find. */
function composeWithEnv() {
  if (composeEnvFile === '') return COMPOSE;
  return [...COMPOSE, '--env-file', composeEnvFile];
}

async function docker(args, options = {}) {
  return run('docker', args, { cwd: ROOT, maxBuffer: 8 * 1024 * 1024, ...options });
}

/**
 * Brings the stateful services up without touching ones already running.
 *
 * `up -d` is idempotent for a running service, but passing only the two service names
 * keeps `app` (which has its own profile) out of the picture: in dev the control plane
 * runs on the host so that `node --watch` can reload it.
 */
async function ensureContainers() {
  const { stdout } = await docker([...composeWithEnv(), 'ps', '--format', '{{.Service}} {{.State}}']);
  const states = new Map(
    stdout
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line !== '')
      .map((line) => line.split(/\s+/)),
  );

  const needed = ['postgres', 'inngest'].filter((name) => states.get(name) !== 'running');
  if (needed.length === 0) {
    log('postgres and inngest already running — reusing');
    return;
  }

  log(`starting ${needed.join(', ')}`);
  await docker([...composeWithEnv(), 'up', '-d', ...needed], { stdio: 'inherit' });

  // Postgres has a healthcheck; wait for it rather than for a fixed sleep, or the first
  // migration race shows up as a confusing connection error.
  for (let attempt = 0; attempt < 60; attempt += 1) {
    if (await portOpen(PG_PORT)) break;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

/**
 * Applies pending database migrations before the control plane boots.
 *
 * Local dev used to rely on the operator remembering `pnpm --filter @secondloop/db migrate`,
 * which meant a new migration (0007) could leave an existing dev database behind and make the
 * API fail on a missing table. `drizzle-kit migrate` is idempotent: on an up-to-date database
 * it applies nothing, and on an existing one it applies only the new files.
 */
async function applyMigrations(databaseUrl) {
  log('applying database migrations');
  await run('pnpm', ['--filter', '@secondloop/db', 'migrate'], {
    cwd: ROOT,
    env: { ...process.env, DATABASE_URL: databaseUrl },
    maxBuffer: 8 * 1024 * 1024,
  });
}

/** Builds the sandbox image only when it is missing or its inputs changed. */
async function ensureSandboxImage() {
  // The record is kept per input-content-hash under the shared state directory rather
  // than at a fixed path inside the checkout. Two reasons: a fresh worktree then sees the
  // image the main checkout already built instead of rebuilding it once for itself, and
  // two worktrees sitting on different commits cannot keep invalidating each other's
  // record and rebuilding on every alternating run.
  const stampDir = join(await sharedStateDir(), 'sandbox-image');
  await mkdir(stampDir, { recursive: true });
  // The harness source counts as an input: the image bakes the bundled harness in, so a
  // change there with an unchanged Dockerfile would otherwise keep a stale image forever.
  // The whole skill-runner package, not just its entry: the harness bundles every module it
  // imports, so a change to the manifest parser or the workspace contract has to count as an
  // input. Watching only `main.ts` left a stale image in place after the frontmatter parser
  // gained multi-line sequence support, and every agentic skill then failed on a SKILL.md
  // its own repository parsed fine.
  const inputs = [
    'apps/sandbox-image/Dockerfile',
    'apps/sandbox-image/package.json',
    'packages/skill-runner/src/main.ts',
    ...(await readdir(join(ROOT, 'packages/skill-runner/src')).catch(() => []))
      .filter((name) => name.endsWith('.ts') && !name.endsWith('.test.ts'))
      .sort()
      .map((name) => `packages/skill-runner/src/${name}`),
  ];
  // Content, not mtime: checking out the same commit into a second worktree rewrites the
  // file timestamps, so an mtime fingerprint reported "changed" for identical code and
  // rebuilt the image every time the worktree was used.
  const parts = [];
  for (const input of inputs) {
    const text = await readFile(join(ROOT, input), 'utf8').catch(() => null);
    parts.push(`${input}:${text === null ? 'missing' : createHash('sha256').update(text).digest('hex')}`);
  }
  const wanted = hashInputs(parts);
  const stampPath = join(stampDir, `${wanted}.ok`);
  const tag = sandboxImageTag(wanted);

  const image = await docker(imageProbeArgs(tag)).catch(() => ({ stdout: '' }));
  if ((await stat(stampPath).catch(() => null)) !== null && image.stdout.trim() !== '') {
    log('sandbox image is current');
    return tag;
  }

  log('bundling the harness');
  await run('pnpm', ['--filter', '@secondloop/sandbox-image', 'run', 'bundle'], {
    cwd: ROOT,
    stdio: 'inherit',
  });

  log('building sandbox image (first run, or Dockerfile/harness changed)');
  // The Dockerfile copies `apps/sandbox-image/...` by repository-relative path, so the
  // build context is the repository root, not the app directory. The tag is the content
  // address, so this checkout's rebuild cannot retag another worktree's image.
  await docker(imageBuildArgs(tag, 'apps/sandbox-image/Dockerfile'), { stdio: 'inherit' });
  await writeFile(stampPath, `${new Date().toISOString()}\n`, 'utf8');
  return tag;
}

/**
 * Builds the browser image only when it is missing or its inputs changed.
 *
 * Same content-hash record as the sandbox image, kept per input hash under the shared state
 * directory. `apps/browser-image` is not a workspace package (it is Docker-only), so its
 * inputs are the three files baked into the image, not a bundle output. On a second,
 * unchanged start this costs one `docker images` probe and a stamp check — it does not
 * rebuild, which is the whole point of the cache.
 */
async function ensureBrowserImage() {
  const stampDir = join(await sharedStateDir(), 'browser-image');
  await mkdir(stampDir, { recursive: true });
  const inputs = BROWSER_IMAGE_INPUTS;
  const parts = [];
  for (const input of inputs) {
    // Buffer, not `utf8`: the inputs are not all text, and a lossy decode would let an edit to
    // a binary/font input keep the same content hash and never rebuild the image.
    const bytes = await readFile(join(ROOT, input)).catch(() => null);
    parts.push(inputDigest(input, bytes));
  }
  const wanted = hashInputs(parts);
  const stampPath = join(stampDir, `${wanted}.ok`);
  const tag = browserImageTag(wanted);

  const image = await docker(imageProbeArgs(tag)).catch(() => ({ stdout: '' }));
  if ((await stat(stampPath).catch(() => null)) !== null && image.stdout.trim() !== '') {
    log('browser image is current');
    return tag;
  }

  log('building browser image (first run, or Dockerfile/entrypoint changed)');
  // The Dockerfile copies `apps/browser-image/...` by repository-relative path, so the build
  // context is the repository root, matching the documented manual `docker build` command.
  // The tag is the content address, so this checkout's rebuild cannot retag another worktree.
  await docker(imageBuildArgs(tag, 'apps/browser-image/Dockerfile'), { stdio: 'inherit' });
  await writeFile(stampPath, `${new Date().toISOString()}\n`, 'utf8');
  return tag;
}

/**
 * Locates `docker/.env`, which is the single source of the shared secrets.
 *
 * It is gitignored, so a linked worktree starts without one — but the secrets are
 * properties of the machine, not of the checkout, and the containers the worktree is
 * about to reuse were started from the main checkout's copy. So a worktree falls back to
 * the main worktree's file instead of making the operator copy it in by hand, which is
 * also the only way the two checkouts are guaranteed to agree on the signing key that the
 * already-running Inngest is validating against.
 *
 * Returns the path as well, because `docker compose` resolves `.env` relative to the
 * compose file's own directory: from a worktree without the file it would fail on the
 * `:?` required-variable checks unless it is told where the file is.
 */
async function resolveEnvFile() {
  const local = join(ROOT, 'docker/.env');
  if ((await stat(local).catch(() => null)) !== null) return local;

  const { stdout } = await run('git', ['worktree', 'list', '--porcelain'], { cwd: ROOT }).catch(() => ({ stdout: '' }));
  const first = /^worktree (.+)$/mu.exec(stdout);
  if (first !== null) {
    const candidate = join(first[1].trim(), 'docker/.env');
    if ((await stat(candidate).catch(() => null)) !== null) {
      log(`using the main checkout's docker/.env (${candidate})`);
      return candidate;
    }
  }

  warn('docker/.env is missing — copy docker/.env.example and fill in both secrets');
  process.exit(1);
}

async function readEnvFile(path) {
  const text = await readFile(path, 'utf8');
  const env = {};
  for (const line of text.split('\n')) {
    const match = /^([A-Z0-9_]+)=(.*)$/u.exec(line.trim());
    if (match !== null) env[match[1]] = match[2];
  }
  return env;
}

function spawnChild(name, command, args, env) {
  const child = spawn(command, args, {
    cwd: ROOT,
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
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

  child.on('exit', (code) => {
    if (shuttingDown) return;
    warn(`${name} exited with code ${String(code)}`);
  });

  children.push({ name, child });
  return child;
}

async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  log(`${signal} — stopping dev servers (containers keep running)`);
  for (const { child } of children) child.kill('SIGTERM');
  await new Promise((resolve) => setTimeout(resolve, 300));
  process.exit(0);
}

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));

async function main() {
  composeEnvFile = await resolveEnvFile();
  const env = await readEnvFile(composeEnvFile);

  // Re-running the command while an environment is up is the common case — the operator
  // forgets it is already running, or wants a second look. Reporting where it is beats
  // exiting with an error, and beats starting a second stack that would fight for the
  // database and the sandbox network.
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

  await ensureContainers();

  // The control plane talks to the same Postgres the containers expose, but from the
  // host, so it uses the published port rather than the compose service name.
  const databaseUrl = `postgresql://secondloop:secondloop@127.0.0.1:${String(PG_PORT)}/secondloop`;
  await applyMigrations(databaseUrl);

  const sandboxImageTagValue = await ensureSandboxImage();
  const browserImageTagValue = await ensureBrowserImage();

  const serverEnv = {
    ...serverImageEnv(sandboxImageTagValue, browserImageTagValue),
    SECONDLOOP_DATABASE_URL: databaseUrl,
    SECONDLOOP_INNGEST_BASE_URL: `http://127.0.0.1:${String(INNGEST_PORT)}`,
    // Inngest runs in a container and must reach this process on the host.
    SECONDLOOP_INNGEST_SERVE_URL: `http://host.docker.internal:${String(API_PORT)}/inngest`,
    // A sandbox container posts its result callback to this origin, so it has to be the
    // host address too — `127.0.0.1` inside a container is the container itself.
    SECONDLOOP_PUBLIC_BASE_URL: `http://host.docker.internal:${String(API_PORT)}`,
    SECONDLOOP_SIGNING_KEY: env.SECONDLOOP_SIGNING_KEY,
    SECONDLOOP_INNGEST_SIGNING_KEY: env.SECONDLOOP_SIGNING_KEY,
    SECONDLOOP_EVENT_KEY: env.SECONDLOOP_EVENT_KEY,
    SECONDLOOP_INNGEST_EVENT_KEY: env.SECONDLOOP_EVENT_KEY,
    SECONDLOOP_LLM_BASE_URL: env.SECONDLOOP_LLM_BASE_URL,
    SECONDLOOP_LLM_API_KEY: env.SECONDLOOP_LLM_API_KEY,
    SECONDLOOP_LLM_MODEL: env.SECONDLOOP_LLM_MODEL ?? 'group/deepseek-flash',
    SECONDLOOP_PORT: String(API_PORT),
    // The API only serves the SPA in production. In dev Vite does, and the built `dist/`
    // may not exist at all in a fresh worktree — which made `serveStatic` log a missing-root
    // warning on every boot. Pointing it at the SPA's source directory keeps the handler
    // quiet without affecting anything the browser actually requests.
    SECONDLOOP_WEB_ROOT: join(ROOT, 'apps/web-ui'),
    // Job containers must join the compose network to resolve `host.docker.internal`
    // reliably; the default bridge works on OrbStack but not on every runtime.
    SECONDLOOP_SANDBOX_NETWORK: 'secondloop_default',
    // No `webRoot` override: in dev the SPA is served by Vite, and the API's own static
    // handler is only a fallback for the built bundle.
  };

  log(`starting API on http://127.0.0.1:${String(API_PORT)} and web on http://127.0.0.1:${String(WEB_PORT)}`);

  // esbuild watch re-bundles on save (~90ms); `node --watch` then restarts the process.
  // Together they are far faster than rebuilding the container image.
  spawnChild(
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
      '--outfile=dist/server.js',
      '--external:hono',
      '--external:@hono/*',
      '--external:inngest',
      '--external:postgres',
      '--external:drizzle-orm',
      '--external:playwright-core',
      '--external:chromium-bidi',
      '--external:ws',
      // Native addon (skia `.node`) cannot be inlined by esbuild; keep it external and a
      // runtime dependency of the server (see package.json) so `node dist/server.js` resolves it.
      '--external:@napi-rs/canvas',
      // Some CJS-only transitive deps of `ai` (e.g. @vercel/oidc's token-util) call
      // `require('path')`. Left as-is, the ESM bundle crashes at boot with
      // `Dynamic require of "path" is not supported`. This banner gives the bundle a real
      // `require` via createRequire so those calls resolve. Keep it byte-identical to the
      // `bundle` script in apps/selfhost-server/package.json so Docker and dev agree.
      '--banner:js=import { createRequire as __secondloopCreateRequire } from \'node:module\'; const require = __secondloopCreateRequire(import.meta.url);',
      // Without this, esbuild stops watching as soon as its stdin closes — which happens
      // immediately under a spawned pipe — and edits silently stop rebuilding.
      '--watch=forever',
    ],
    {},
  );

  // `node --watch` on a file that does not exist yet exits immediately; a fresh worktree
  // has no dist/, so wait for esbuild's first build instead of racing it.
  const bundled = join(ROOT, 'apps/selfhost-server/dist/server.js');
  for (let attempt = 0; attempt < 120; attempt += 1) {
    if ((await stat(bundled).catch(() => null)) !== null) break;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }

  spawnChild('node', 'node', ['--watch', '--watch-preserve-output', bundled], serverEnv);

  spawnChild(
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
      // Without an explicit host, Vite binds `localhost`, which on this platform resolves
      // to ::1 only — so the 127.0.0.1 URL printed below would refuse the connection.
      '--host',
      '127.0.0.1',
    ],
    {
      // Vite proxies `/api` to the control plane so the browser sees one origin, which is
      // what the production build assumes and what keeps the injected token working.
      SECONDLOOP_DEV_API_ORIGIN: `http://127.0.0.1:${String(API_PORT)}`,
      // Vite serves the source index.html, so the token the control plane normally
      // rewrites in must be injected by the dev plugin instead.
      SECONDLOOP_DEV_OPERATOR_TOKEN: env.SECONDLOOP_SIGNING_KEY,
    },
  );

  // Wait for the API to answer before printing the URL, so the operator does not open a
  // page that will fail its first request.
  for (let attempt = 0; attempt < 120; attempt += 1) {
    if (await portOpen(API_PORT)) break;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  for (let attempt = 0; attempt < 120; attempt += 1) {
    if (await portOpen(WEB_PORT)) break;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }

  console.log('');
  log(`ready — open http://127.0.0.1:${String(WEB_PORT)}`);
  console.log('');
}

main().catch((error) => {
  console.error(`[dev] ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
