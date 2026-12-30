/**
 * Pure helpers for `dev-local.mjs`: env parsing, path derivation and server env assembly.
 * Kept side-effect free so the Docker-free dev runner stays easy to test and reason about.
 */

import { join, win32 } from 'node:path';

/** Env var holding the root signing secret (shared by the API, storage URLs and Vite token injection). */
export const SIGNING_SECRET_ENV = 'SECONDLOOP_SIGNING_KEY';

/** Isolates the Electron profile + desktop data directory from the packaged app's userData. */
export const DESKTOP_USER_DATA_DIR_ENV = 'SECONDLOOP_DESKTOP_USER_DATA_DIR';

/** Dev-only: make closing the last window quit the Electron app so the dev runner can clean up. */
export const DESKTOP_QUIT_ON_WINDOW_CLOSE_ENV = 'SECONDLOOP_DESKTOP_QUIT_ON_WINDOW_CLOSE';

/** Optional model settings forwarded from the shell or repo `.env` (shell wins). */
export const OPTIONAL_PASSTHROUGH_ENV_KEYS = [
  'SECONDLOOP_LLM_BASE_URL',
  'SECONDLOOP_LLM_API_KEY',
  'SECONDLOOP_LLM_MODEL',
  'SECONDLOOP_IMAGE_MODEL',
];

const DEFAULT_LLM_MODEL = 'group/deepseek-flash';
const WINDOWS_UNQUOTABLE_CHARS = /[\0\r\n"%]/u;
const WINDOWS_META_CHARS = /[\s&|<>^!(),;=]/u;

function quoteWindowsArg(arg) {
  if (WINDOWS_UNQUOTABLE_CHARS.test(arg)) {
    throw new Error(
      `Windows command-line argument cannot be quoted safely for cmd.exe: ${JSON.stringify(arg)}`,
    );
  }
  if (arg === '') return '""';
  if (!WINDOWS_META_CHARS.test(arg)) return arg;
  // cmd.exe does not treat backslash as an escape character; wrap metacharacter-bearing
  // arguments in one pair of double quotes and reject embedded quotes/percent expansion.
  return `"${arg}"`;
}

/**
 * Resolve a spawn command/argv without a shell on POSIX. On Windows `pnpm` is normally the
 * JS entry from `npm_execpath` (launched directly with Node). When that is unavailable, fall
 * back to `cmd.exe /d /s /c "<line>"` with `windowsVerbatimArguments` so libuv does not
 * re-escape the quotes on the way to cmd.exe (where pnpm is a `.cmd` shim).
 */
export function resolveSpawn(
  command,
  args,
  {
    platform = process.platform,
    comspec = process.env.ComSpec,
    processEnv = process.env,
    execPath = process.execPath,
  } = {},
) {
  if (platform !== 'win32' || command !== 'pnpm') return { command, args };
  const npmExecPath = processEnv?.npm_execpath;
  if (
    typeof npmExecPath === 'string' &&
    /^pnpm\.(?:js|cjs|mjs)$/iu.test(win32.basename(npmExecPath))
  ) {
    return {
      command: execPath,
      args: [npmExecPath, ...args],
      windowsVerbatimArguments: false,
    };
  }
  const shell = comspec === undefined || comspec === '' ? 'cmd.exe' : comspec;
  const line = [command, ...args].map(quoteWindowsArg).join(' ');
  return {
    command: shell,
    args: ['/d', '/s', '/c', `"${line}"`],
    windowsVerbatimArguments: true,
  };
}

/** Windows whole-process-tree kill invocation (mirrors local-process-tree.ts). */
export function taskkillInvocation(pid, environment = process.env) {
  const systemRoot = environment.SystemRoot ?? 'C:\\Windows';
  return {
    command: win32.join(systemRoot, 'System32', 'taskkill.exe'),
    args: ['/PID', String(pid), '/T', '/F'],
  };
}

/** Parse a dotenv-style file into key/value pairs; blank lines and `#` comments are ignored. */
export function parseEnvText(text) {
  const env = {};
  for (const rawLine of text.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (line === '' || line.startsWith('#')) continue;
    const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/u.exec(line);
    if (match === null) continue;
    let value = match[2].trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    env[match[1]] = value;
  }
  return env;
}

/** Validate a port override read from the environment. */
export function parsePort(name, raw, fallback) {
  if (raw === undefined || raw === '') return fallback;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`${name} must be an integer between 1 and 65535, got ${JSON.stringify(raw)}`);
  }
  return port;
}

/** All mutable state for a dev checkout lives under `.secondloop/dev`. */
export function devPaths(root) {
  const dataDir = join(root, '.secondloop', 'dev');
  return {
    dataDir,
    workdirRoot: join(dataDir, 'workdirs'),
    storageRoot: join(dataDir, 'storage'),
    databaseUrl: `pglite:${join(dataDir, 'pglite')}`,
    secretPath: join(dataDir, 'signing-secret'),
  };
}

/** Desktop dev state is nested under `.secondloop/dev/desktop` so it never shares PGlite with dev-web. */
export function devDesktopPaths(root) {
  const userDataDir = join(root, '.secondloop', 'dev', 'desktop');
  return { userDataDir };
}

/** Select `dev-local` (Electron desktop, default) or `dev-web` (pure browser) mode. */
export function parseDevMode(argv) {
  let mode = 'desktop';
  for (const arg of argv) {
    if (arg === '--') continue;
    if (arg === '--web') mode = 'web';
    else if (arg === '--desktop') mode = 'desktop';
    else throw new Error(`unknown dev-local argument: ${arg}`);
  }
  return mode;
}

/** Environment overlay for the Electron child: isolated userData + quit on window close. */
export function buildDesktopLaunchEnv({ userDataDir }) {
  return {
    [DESKTOP_USER_DATA_DIR_ENV]: userDataDir,
    [DESKTOP_QUIT_ON_WINDOW_CLOSE_ENV]: '1',
  };
}

/**
 * Env passed to the control plane; ambient `.env` settings are forwarded explicitly with
 * priority `processEnv.KEY ?? fileEnv.KEY ?? default` so the shell is never clobbered.
 */
export function buildServerEnv({
  root,
  apiPort,
  signingSecret,
  paths,
  fileEnv,
  processEnv = process.env,
}) {
  const env = {
    SECONDLOOP_DATABASE_URL: paths.databaseUrl,
    SECONDLOOP_DATA_DIR: paths.dataDir,
    SECONDLOOP_WORKDIR_ROOT: paths.workdirRoot,
    SECONDLOOP_STORAGE_ROOT: paths.storageRoot,
    SECONDLOOP_PUBLIC_BASE_URL: `http://127.0.0.1:${String(apiPort)}`,
    SECONDLOOP_CONTROL_BASE_URL: `http://127.0.0.1:${String(apiPort)}`,
    [SIGNING_SECRET_ENV]: signingSecret,
    SECONDLOOP_PORT: String(apiPort),
    // The API only serves the SPA in production. In dev Vite does, and the built `dist/` may
    // not exist in a fresh worktree; point static fallback at the SPA source directory.
    SECONDLOOP_WEB_ROOT: join(root, 'apps', 'web-ui'),
  };
  const managedKeys = new Set(Object.keys(env));
  // Forward every optional `.env` key, but never let the file override the developer's shell.
  for (const [key, value] of Object.entries(fileEnv)) {
    if (managedKeys.has(key)) continue;
    env[key] = processEnv[key] ?? value;
  }
  for (const key of OPTIONAL_PASSTHROUGH_ENV_KEYS) {
    if (Object.prototype.hasOwnProperty.call(env, key)) continue;
    const value = processEnv[key] ?? fileEnv[key];
    if (value !== undefined) env[key] = value;
  }
  if (!Object.prototype.hasOwnProperty.call(env, 'SECONDLOOP_LLM_BASE_URL')) {
    env.SECONDLOOP_LLM_BASE_URL = '';
  }
  if (!Object.prototype.hasOwnProperty.call(env, 'SECONDLOOP_LLM_API_KEY')) {
    env.SECONDLOOP_LLM_API_KEY = '';
  }
  if (!Object.prototype.hasOwnProperty.call(env, 'SECONDLOOP_LLM_MODEL')) {
    env.SECONDLOOP_LLM_MODEL = DEFAULT_LLM_MODEL;
  }
  return env;
}
