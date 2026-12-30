/**
 * Pure helpers for `dev-local.mjs`: env parsing, path derivation and server env assembly.
 * Kept side-effect free so the Docker-free dev runner stays easy to test and reason about.
 */

import {
  accessSync,
  constants as fsConstants,
  existsSync,
  lstatSync,
  readFileSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { constants as osConstants } from 'node:os';
import { isAbsolute, join, relative, resolve, sep, win32 } from 'node:path';

/** Env var holding the root signing secret (shared by the API, storage URLs and Vite token injection). */
export const SIGNING_SECRET_ENV = 'SECONDLOOP_SIGNING_KEY';

/** Isolates the Electron profile + desktop data directory from the packaged app's userData. */
export const DESKTOP_USER_DATA_DIR_ENV = 'SECONDLOOP_DESKTOP_USER_DATA_DIR';

/** Dev-only: make closing the last window quit the Electron app so the dev runner can clean up. */
export const DESKTOP_QUIT_ON_WINDOW_CLOSE_ENV = 'SECONDLOOP_DESKTOP_QUIT_ON_WINDOW_CLOSE';

/** Mirrors DesktopLifecycle defaults: 8s graceful cleanup + 3s bounded forced cleanup. */
export const DESKTOP_GRACEFUL_SHUTDOWN_MS = 8_000;
export const DESKTOP_FORCE_SHUTDOWN_MS = 3_000;

/** Dev runner grace window: leaves margin over the 8s + 3s desktop lifecycle budget. */
export const DEV_STOP_GRACE_MS = 15_000;
export const DEV_KILL_WAIT_MS = 2_000;

/** Conventional shell exit codes for terminating signals (never collapse to 0). */
export const DEV_SIGNAL_EXIT_CODES = Object.freeze({
  SIGHUP: 129,
  SIGINT: 130,
  SIGTERM: 143,
});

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

function isPathStrictlyInside(parentReal, candidateReal) {
  const rel = relative(parentReal, candidateReal);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/**
 * Resolve the desktop dev data directory after verifying that every existing component of
 * `.secondloop` -> `.secondloop/dev` -> `.secondloop/dev/desktop` stays inside the checkout's
 * real path. A symlink escaping to the packaged app's global userData is rejected before any
 * directory is created or any process is launched.
 */
export function resolveSafeDevDesktopPaths(root) {
  const rootReal = realpathSync(root);
  const segments = ['.secondloop', 'dev', 'desktop'];
  let current = rootReal;
  for (const segment of segments) {
    current = join(current, segment);
    let stat;
    try {
      stat = lstatSync(current);
    } catch (error) {
      if (error && typeof error === 'object' && error.code === 'ENOENT') break;
      throw error;
    }
    let real;
    try {
      real = realpathSync(current);
    } catch (error) {
      throw new Error(
        `无法解析开发态桌面数据目录路径 ${current}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (!isPathStrictlyInside(rootReal, real)) {
      throw new Error(
        `拒绝启动：开发态桌面数据目录路径越界。${current} 的真实路径是 ${real}，不在当前 checkout 真实路径 ${rootReal} 之下；请移除或修正该软链后重试。`,
      );
    }
    if (!stat.isSymbolicLink() && !stat.isDirectory()) {
      throw new Error(`拒绝启动：开发态桌面数据目录路径不是目录：${current}`);
    }
  }
  return { userDataDir: join(rootReal, ...segments) };
}

/** Production/dev-desktop control plane bundle remains the default `dist/server.js` contract. */
export function desktopServerBundlePath(root) {
  return join(root, 'apps', 'selfhost-server', 'dist', 'server.js');
}

/** dev-web writes its watch bundle beside (never over) desktop's dist/server.js; same depth keeps relative migration lookup intact. */
export function devWebServerBundlePath(root) {
  return join(root, 'apps', 'selfhost-server', 'dist', 'dev-web-server.js');
}

/** Resolve the Electron executable directly (mirrors electron/index.js without a pnpm wrapper). */
export function resolveElectronBinary({
  root,
  platform = process.platform,
  env = process.env,
} = {}) {
  const electronDir = join(root, 'apps', 'desktop', 'node_modules', 'electron');
  const pathFile = join(electronDir, 'path.txt');
  let executablePath;
  try {
    executablePath = readFileSync(pathFile, 'utf8').trim();
  } catch (error) {
    if (!error || typeof error !== 'object' || error.code !== 'ENOENT') throw error;
  }
  const overrideRaw = env.ELECTRON_OVERRIDE_DIST_PATH;
  const override =
    typeof overrideRaw === 'string' && overrideRaw.trim() !== ''
      ? resolve(overrideRaw.trim())
      : undefined;
  let binaryPath;
  if (override !== undefined) {
    binaryPath = join(
      override,
      executablePath !== undefined && executablePath !== '' ? executablePath : 'electron',
    );
  } else if (executablePath !== undefined && executablePath !== '') {
    binaryPath = join(electronDir, 'dist', executablePath);
  } else {
    throw electronBinaryError(join(electronDir, 'dist'), pathFile);
  }
  let isFile = false;
  try {
    isFile = existsSync(binaryPath) && statSync(binaryPath).isFile();
  } catch {
    isFile = false;
  }
  if (!isFile) throw electronBinaryError(binaryPath, pathFile);
  if (platform !== 'win32') {
    try {
      accessSync(binaryPath, fsConstants.X_OK);
    } catch {
      throw electronBinaryError(binaryPath, pathFile, '不可执行');
    }
  }
  return binaryPath;
}

function electronBinaryError(binaryPath, pathFile, detail = '缺失或不可执行') {
  return new Error(
    `Electron 二进制${detail}：${binaryPath}。请在本 checkout 修复依赖后重试（例如运行 \`pnpm install --frozen-lockfile --prefer-offline\`，或重新安装 apps/desktop 依赖以恢复 node_modules/electron/path.txt 与 dist/ 下的可执行文件；不会自动改全局环境）。检查文件：${pathFile}`,
  );
}

/** Map a terminating signal to its conventional non-zero shell exit code. */
export function exitCodeForSignal(signal) {
  if (typeof signal !== 'string' || signal === '') return 1;
  const fixed = DEV_SIGNAL_EXIT_CODES[signal];
  if (fixed !== undefined) return fixed;
  const signalNumber = osConstants.signals[signal];
  if (Number.isInteger(signalNumber) && signalNumber > 0) return 128 + signalNumber;
  return 1;
}

/** Preserve explicit exit codes and signal terminations; never turn a signal death into 0. */
export function exitCodeForChildExit(code, signal) {
  if (Number.isInteger(code)) return code;
  if (typeof signal === 'string' && signal !== '') return exitCodeForSignal(signal);
  return 1;
}

/** True while any process remains in the POSIX process group led by `pid`. */
export function isProcessGroupAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    return Boolean(error && typeof error === 'object' && error.code === 'EPERM');
  }
}

export function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return Boolean(error && typeof error === 'object' && error.code === 'EPERM');
  }
}

export function signalProcessTree(pid, signal, { platform = process.platform } = {}) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (platform !== 'win32') {
    try {
      process.kill(-pid, signal);
      return true;
    } catch {
      // fall through to the direct pid (e.g. child already left its process group)
    }
  }
  try {
    process.kill(pid, signal);
    return true;
  } catch {
    return false;
  }
}

/** Poll actual process-tree liveness until all trees exit or the timeout elapses. */
export async function waitForProcessTreesExit(
  pids,
  timeoutMs,
  { platform = process.platform, intervalMs = 100 } = {},
) {
  const validPids = pids.filter((pid) => Number.isInteger(pid) && pid > 0);
  if (validPids.length === 0) return true;
  const anyAlive = () =>
    validPids.some((pid) =>
      platform === 'win32' ? isProcessAlive(pid) : isProcessGroupAlive(pid),
    );
  const deadline = Date.now() + Math.max(0, timeoutMs);
  while (anyAlive()) {
    if (Date.now() >= deadline) return false;
    const remaining = Math.max(1, deadline - Date.now());
    await new Promise((resolveDelay) =>
      setTimeout(resolveDelay, Math.min(Math.max(1, intervalMs), remaining)),
    );
  }
  return true;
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
