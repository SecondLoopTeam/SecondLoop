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
import { dirname, join, resolve, win32 } from 'node:path';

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

/**
 * Resolve the desktop dev data directory after verifying every existing level of
 * `.secondloop` -> `.secondloop/dev` -> `.secondloop/dev/desktop` is a real directory (no
 * symlinks at any level, including aliases inside the same checkout) and that each realpath
 * is a direct child of its parent's realpath. Rejects before creating directories or spawning.
 */
export function resolveSafeDevDesktopPaths(root) {
  const rootReal = realpathSync(root);
  const segments = ['.secondloop', 'dev', 'desktop'];
  let parentReal = rootReal;
  for (const segment of segments) {
    const current = join(parentReal, segment);
    let stat;
    try {
      stat = lstatSync(current);
    } catch (error) {
      if (error && typeof error === 'object' && error.code === 'ENOENT') {
        parentReal = current;
        continue;
      }
      throw error;
    }
    if (stat.isSymbolicLink()) {
      throw new Error(
        `拒绝启动：开发态桌面数据目录路径越界或为软链：${current}；.secondloop / dev / desktop 任意层级都不允许软链（包括指向当前 checkout 内的别名），请移除该软链后重试。`,
      );
    }
    if (!stat.isDirectory()) {
      throw new Error(`拒绝启动：开发态桌面数据目录路径不是目录：${current}`);
    }
    let real;
    try {
      real = realpathSync(current);
    } catch (error) {
      throw new Error(
        `无法解析开发态桌面数据目录路径 ${current}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (dirname(real) !== parentReal) {
      throw new Error(
        `拒绝启动：开发态桌面数据目录路径层级异常：${current} 的真实路径 ${real} 的父目录不是 ${parentReal}；请移除软链或异常挂载后重试。`,
      );
    }
    parentReal = real;
  }
  return { userDataDir: parentReal };
}

/** Production/dev-desktop control plane bundle remains the default `dist/server.js` contract. */
export function desktopServerBundlePath(root) {
  return join(root, 'apps', 'selfhost-server', 'dist', 'server.js');
}

/** dev-web writes its watch bundle beside (never over) desktop's dist/server.js; same depth keeps relative migration lookup intact. */
export function devWebServerBundlePath(root) {
  return join(root, 'apps', 'selfhost-server', 'dist', 'dev-web-server.js');
}

function electronExecutableCandidates(platform) {
  if (platform === 'darwin') return ['Electron.app/Contents/MacOS/Electron', 'electron'];
  if (platform === 'win32') return ['electron.exe'];
  return ['electron'];
}

function electronBinaryState(candidate, platform) {
  try {
    if (!existsSync(candidate) || !statSync(candidate).isFile()) return 'missing';
  } catch {
    return 'missing';
  }
  if (platform !== 'win32') {
    try {
      accessSync(candidate, fsConstants.X_OK);
    } catch {
      return 'not-executable';
    }
  }
  return 'executable';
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
  const candidates = [];
  if (override !== undefined) {
    const names =
      executablePath !== undefined && executablePath !== ''
        ? [executablePath]
        : electronExecutableCandidates(platform);
    for (const name of names) candidates.push(join(override, name));
  } else if (executablePath !== undefined && executablePath !== '') {
    candidates.push(join(electronDir, 'dist', executablePath));
  } else {
    throw electronBinaryError(join(electronDir, 'dist'), pathFile);
  }
  let nonExecutable;
  for (const candidate of candidates) {
    const state = electronBinaryState(candidate, platform);
    if (state === 'executable') return candidate;
    if (state === 'not-executable' && nonExecutable === undefined) nonExecutable = candidate;
  }
  if (nonExecutable !== undefined) throw electronBinaryError(nonExecutable, pathFile, '不可执行');
  throw electronBinaryError(candidates[0], pathFile);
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

/**
 * Signal a spawned tree. On POSIX this targets only the process group (-pid); ESRCH means
 * the group is already gone (false), while real failures such as EPERM are thrown instead of
 * blindly falling back to the bare root PID (which may have been reused by another task).
 */
export function signalProcessTree(
  pid,
  signal,
  { platform = process.platform, kill = process.kill } = {},
) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  const target = platform === 'win32' ? pid : -pid;
  try {
    kill(target, signal);
    return true;
  } catch (error) {
    if (error && typeof error === 'object' && error.code === 'ESRCH') return false;
    throw error;
  }
}

const TASKKILL_ACCESS_DENIED_RE = /access is denied|拒绝访问|权限不足|permission denied/iu;
const TASKKILL_OTHER_FAILURE_RE = /could not be terminated|cannot be terminated|无法终止|未能终止/iu;

function summarizeTaskkillOutput(text, maxLength = 240) {
  const compact = text.replace(/\s+/gu, ' ').trim();
  if (compact === '') return '';
  return compact.length > maxLength ? `${compact.slice(0, maxLength)}…` : compact;
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

function taskkillOutputLines(stdout, stderr) {
  return [stdout, stderr]
    .flatMap((text) => String(text).split(/\r?\n/u))
    .map((line) => line.trim())
    .filter((line) => line !== '');
}

/**
 * Classify a Windows `taskkill /T /F` attempt. Only a zero exit or a single-line English
 * taskkill message that explicitly names THIS target PID as not found is clean; localized,
 * garbled, empty, mixed or otherwise ambiguous failures stay ok=false with PID/exit/stderr
 * diagnostics.
 */
export function classifyTaskkillResult({
  pid,
  exitCode = 0,
  signal = null,
  spawnErrorCode = null,
  spawnErrorMessage = '',
  stdout = '',
  stderr = '',
}) {
  if (spawnErrorCode !== null && spawnErrorCode !== undefined && spawnErrorCode !== '') {
    const detail = summarizeTaskkillOutput(spawnErrorMessage || stderr || stdout);
    return {
      ok: false,
      alreadyGone: false,
      message: `taskkill failed to start for PID ${String(pid)} (spawn error ${String(spawnErrorCode)})${detail === '' ? '' : `: ${detail}`}`,
    };
  }
  if (exitCode === 0) {
    return { ok: true, alreadyGone: false, message: null };
  }
  const lines = taskkillOutputLines(stdout, stderr);
  const targetPid = pid === null || pid === undefined ? '' : String(pid).trim();
  const targetNotFound =
    targetPid !== '' &&
    lines.length === 1 &&
    new RegExp(
      `^ERROR:\\s+The process\\s+"?${escapeRegExp(targetPid)}"?\\s+not found\\.?$`,
      'iu',
    ).test(lines[0]);
  if (
    targetNotFound &&
    !TASKKILL_ACCESS_DENIED_RE.test(lines[0]) &&
    !TASKKILL_OTHER_FAILURE_RE.test(lines[0])
  ) {
    return { ok: true, alreadyGone: true, message: null };
  }
  const status = [
    `exit code ${exitCode === null || exitCode === undefined ? 'none' : String(exitCode)}`,
    ...(signal === null || signal === undefined || signal === '' ? [] : [`signal ${String(signal)}`]),
  ].join(', ');
  const detail = summarizeTaskkillOutput(stderr || stdout || spawnErrorMessage) || '(no stderr)';
  return {
    ok: false,
    alreadyGone: false,
    message: `taskkill failed for PID ${String(pid)} (${status}): ${detail}`,
  };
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
