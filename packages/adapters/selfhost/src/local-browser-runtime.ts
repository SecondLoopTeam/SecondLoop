import { createHash, timingSafeEqual } from 'node:crypto';
import { execFile } from 'node:child_process';
import { createWriteStream, statSync } from 'node:fs';
import {
  link,
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  readlink,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { homedir, platform as osPlatform } from 'node:os';
import { basename, dirname, isAbsolute, join, posix as pathPosix, win32 as pathWin32 } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import {
  chromium,
  type Browser,
  type BrowserContext,
  type CDPSession,
  type Page,
} from 'playwright-core';
import {
  matchesAllowedDomain,
  normalizeHostname,
  type BrowserWindowLifecycleState,
  type BrowserWindowState,
  type DesktopBrowserWindowPort,
  type DesktopDownloadProgress,
  type DeviceProfileParams,
  type SerializedBrowserState,
  type ShowBrowserWindowOptions,
} from '@secondloop/core';
import {
  buildContextOptions,
  createSelfhostBrowserProvider,
  type LocalBrowserLauncherSeam,
  type LocalBrowserLaunchRequest,
  type LocalBrowserLaunchResult,
  type SelfhostBrowserProvider,
  type SelfhostBrowserProviderOptions,
} from './browser-provider.js';

/* -------------------------------------------------------------------------- */
/* System browser discovery                                                    */
/* -------------------------------------------------------------------------- */

/** Oldest Chromium major the Playwright 1.55 protocol is expected to drive reliably. */
export const MIN_SUPPORTED_BROWSER_MAJOR = 120;

export type LocalBrowserChannel = 'chrome' | 'msedge';

export interface SystemBrowserCandidate {
  path: string;
  channel: LocalBrowserChannel;
}

export interface BrowserDiscoveryOptions {
  platform?: NodeJS.Platform;
  /** Environment map (defaults to `process.env`); Windows paths derive from it. */
  env?: Record<string, string | undefined>;
  homeDir?: string;
  /** File existence probe (injectable so tests never touch the real FS). */
  exists?: (path: string) => boolean | Promise<boolean>;
  /**
   * Read-only probe of the Windows `App Paths` registry key
   * (`HKLM`/`HKCU\SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\chrome.exe|msedge.exe`).
   * Injectable so tests never touch the registry; the default is a harmless no-op off Windows and
   * swallows every failure (missing key, `reg` unavailable) as `null` — never throws.
   */
  readAppPath?: (app: 'chrome.exe' | 'msedge.exe') => Promise<string | null>;
}

export interface BrowserDiscoveryResult {
  available: boolean;
  executablePath?: string;
  channel?: LocalBrowserChannel;
  candidatesChecked: string[];
  reason?: string;
}

function defaultExists(path: string): boolean {
  try {
    return statSyncIsFile(path);
  } catch {
    return false;
  }
}

function statSyncIsFile(path: string): boolean {
  try {
    const s = statSync(path);
    return s.isFile();
  } catch {
    return false;
  }
}

/**
 * Default Windows `App Paths` reader. Read-only and failure-tolerant: off Windows it resolves
 * `null`, and on Windows any `reg` error (key absent, command missing) resolves `null` rather
 * than throwing, so discovery never crashes on a locked-down host.
 */
function defaultReadWindowsAppPath(app: 'chrome.exe' | 'msedge.exe'): Promise<string | null> {
  if (osPlatform() !== 'win32') return Promise.resolve(null);
  const keys = [
    `HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\${app}`,
    `HKCU\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\${app}`,
  ];
  return new Promise<string | null>((resolvePromise) => {
    const tryKey = (index: number): void => {
      const key = keys[index];
      if (key === undefined) {
        resolvePromise(null);
        return;
      }
      execFile('reg', ['query', key, '/ve'], { timeout: 5_000 }, (error, stdout) => {
        if (error) {
          tryKey(index + 1);
          return;
        }
        // `    (Default)    REG_SZ    C:\path\chrome.exe`
        const match = /REG_SZ\s+(.+?)\s*$/imu.exec(stdout);
        const value = match?.[1]?.trim();
        if (value !== undefined && value !== '') resolvePromise(value);
        else tryKey(index + 1);
      });
    };
    tryKey(0);
  });
}

/**
 * The ordered standard install paths for the current platform.
 *
 * Order is Chrome then Edge (both per-user then global where relevant). These are only the
 * *standard* locations — an explicit configured path always wins downstream, and Playwright's
 * `channel` fallback is only used when no executable is found here.
 */
export function getSystemBrowserCandidates(
  options: BrowserDiscoveryOptions = {},
): SystemBrowserCandidate[] {
  const platform = options.platform ?? osPlatform();
  const env = options.env ?? process.env;
  const home = options.homeDir ?? homedir();
  const candidates: SystemBrowserCandidate[] = [];
  if (platform === 'darwin') {
    candidates.push(
      { path: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', channel: 'chrome' },
      {
        path: pathPosix.join(home, 'Applications/Google Chrome.app/Contents/MacOS/Google Chrome'),
        channel: 'chrome',
      },
      {
        path: '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
        channel: 'msedge',
      },
      {
        path: pathPosix.join(home, 'Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'),
        channel: 'msedge',
      },
    );
    return candidates;
  }
  if (platform === 'win32') {
    const programFiles = env['PROGRAMFILES'];
    const programFilesX86 = env['PROGRAMFILES(X86)'];
    const localAppData = env['LOCALAPPDATA'];
    const roots = [programFiles, programFilesX86, localAppData].filter(
      (root): root is string => typeof root === 'string' && root.trim() !== '',
    );
    for (const root of roots) {
      candidates.push({
        path: pathWin32.join(root, 'Google', 'Chrome', 'Application', 'chrome.exe'),
        channel: 'chrome',
      });
      candidates.push({
        path: pathWin32.join(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
        channel: 'msedge',
      });
    }
    return candidates;
  }
  return candidates;
}

/**
 * Discover an installed system browser by probing the standard paths in order.
 *
 * A `channel` result (`source: 'channel'`) means no executable was found on a standard path,
 * but Playwright's own `channel` resolution should be tried; the caller must NOT
 * `connectOverCDP` a user's everyday browser.
 */
export async function discoverSystemBrowser(
  options: BrowserDiscoveryOptions = {},
): Promise<BrowserDiscoveryResult> {
  const exists = options.exists ?? defaultExists;
  const platform = options.platform ?? osPlatform();
  const candidates = getSystemBrowserCandidates(options);
  const candidatesChecked: string[] = [];
  for (const candidate of candidates) {
    candidatesChecked.push(candidate.path);
    // eslint-disable-next-line no-await-in-loop
    if (await exists(candidate.path)) {
      return {
        available: true,
        executablePath: candidate.path,
        channel: candidate.channel,
        candidatesChecked,
      };
    }
  }
  // Windows installs frequently live outside the standard Program Files roots; the per-machine
  // (HKLM) then per-user (HKCU) `App Paths` registry key is the authoritative location. Read-only
  // and failure-tolerant (Issue #183 R1 11).
  if (platform === 'win32') {
    const readAppPath = options.readAppPath ?? defaultReadWindowsAppPath;
    const appOrder: Array<{ app: 'chrome.exe' | 'msedge.exe'; channel: LocalBrowserChannel }> = [
      { app: 'chrome.exe', channel: 'chrome' },
      { app: 'msedge.exe', channel: 'msedge' },
    ];
    for (const { app, channel } of appOrder) {
      let appPath: string | null = null;
      try {
        // eslint-disable-next-line no-await-in-loop
        appPath = await readAppPath(app);
      } catch {
        appPath = null;
      }
      if (appPath === null || appPath.trim() === '') continue;
      const normalized = appPath.trim();
      candidatesChecked.push(normalized);
      // eslint-disable-next-line no-await-in-loop
      if (await exists(normalized)) {
        return { available: true, executablePath: normalized, channel, candidatesChecked };
      }
    }
  }
  return {
    available: false,
    candidatesChecked,
    reason:
      candidates.length === 0 && candidatesChecked.length === 0
        ? '当前平台没有可探测的系统浏览器安装路径'
        : '未在标准安装路径或 App Paths 下找到 Chrome 或 Edge',
  };
}

/** Parse a `--version` string like `Google Chrome 159.0.8154.112` into a semantic version. */
export function parseBrowserVersion(output: string | null | undefined): string | null {
  if (typeof output !== 'string') return null;
  const match = /(\d+)\.(\d+)\.(\d+)(?:\.(\d+))?/u.exec(output);
  return match === null ? null : match[0];
}

export interface ResolveBrowserOptions extends BrowserDiscoveryOptions {
  explicitPath?: string;
  preferChannel?: LocalBrowserChannel | 'auto';
  /** Runs `<exe> --version` (POSIX); defaults to a real child process. Inject in tests. */
  probeVersion?: (executablePath: string) => Promise<string | null>;
  /**
   * Read-only file-version probe used on Windows (GUI `exe --version` is unreliable there: it
   * may print nothing or spawn the default browser). Defaults to a safe PowerShell
   * `ProductVersion` read passed via an env var; injectable in tests. `null` must NEVER be
   * treated as "compatible" (Issue #183 R1 11).
   */
  readFileVersion?: (executablePath: string) => Promise<string | null>;
  minMajor?: number;
}

export type BrowserDiagnosticCode = 'browser_missing' | 'browser_outdated';

export interface ResolvedBrowser {
  available: boolean;
  executablePath?: string;
  channel?: LocalBrowserChannel;
  source: 'explicit' | 'standard-path' | 'app-path' | 'channel' | 'none';
  version?: string;
  reason?: string;
  /** Structured, downloadable diagnostic the caller can surface without guessing (Issue #183 R1 11). */
  code?: BrowserDiagnosticCode;
  /** True when a standalone CfT download (explicit user consent) is a valid remedy. */
  canDownloadCfT?: boolean;
  detectedVersion?: string;
  minSupportedVersion: number;
  /** True when a clear "download a standalone CfT" affordance should be offered. */
  downloadAvailable?: boolean;
  /** Set when the resolved browser is too old to drive reliably. */
  tooOld?: boolean;
  /** Set when a Windows file-version probe returned null: compatibility is unconfirmed, not assumed. */
  versionUnknown?: boolean;
}

interface LaunchCandidate {
  source: 'explicit' | 'standard-path' | 'app-path' | 'channel';
  channel: LocalBrowserChannel;
  executablePath?: string;
  version?: string;
  tooOld: boolean;
  versionUnknown: boolean;
}

interface LaunchTarget extends Omit<LaunchCandidate, 'source'> {
  source: LaunchCandidate['source'] | 'managed-cft';
}

function defaultProbeVersion(executablePath: string): Promise<string | null> {
  return new Promise((resolvePromise) => {
    execFile(executablePath, ['--version'], { timeout: 8_000 }, (error, stdout, stderr) => {
      if (error) {
        resolvePromise(parseBrowserVersion(`${stdout}${stderr}`));
        return;
      }
      resolvePromise(parseBrowserVersion(`${stdout}${stderr}`));
    });
  });
}

/** Safe, read-only Windows file-version probe (never launches the GUI browser). */
function defaultReadWindowsFileVersion(executablePath: string): Promise<string | null> {
  if (osPlatform() !== 'win32') return Promise.resolve(null);
  return new Promise((resolvePromise) => {
    // Pass the exe via an env var so a path containing quotes cannot break or inject into the
    // PowerShell command (Issue #183 R1 11/16). Any failure/null leaves compatibility unconfirmed.
    execFile(
      'powershell',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        '(Get-Item -LiteralPath $env:SL_EXE).VersionInfo.ProductVersion',
      ],
      { timeout: 8_000, env: { ...process.env, SL_EXE: executablePath } },
      (error, stdout) => {
        if (error) {
          resolvePromise(null);
          return;
        }
        resolvePromise(parseBrowserVersion(stdout));
      },
    );
  });
}

/**
 * Every installed browser path we can find (standard paths, then Windows App Paths), ordered by
 * `preferChannel`, each already version-probed. A too-old or version-unknown entry is kept so the
 * caller can distinguish "outdated" from "missing" and never silently shadows a good Edge.
 */
async function collectInstalledCandidates(
  options: ResolveBrowserOptions,
  getVersion: (executablePath: string) => Promise<string | null>,
  minMajor: number,
): Promise<LaunchCandidate[]> {
  const platform = options.platform ?? osPlatform();
  const exists = options.exists ?? defaultExists;
  const preferChannel = options.preferChannel ?? 'auto';
  const standard = getSystemBrowserCandidates({
    platform,
    env: options.env,
    homeDir: options.homeDir,
  });
  const ordered =
    preferChannel === 'auto'
      ? standard
      : [
          ...standard.filter((candidate) => candidate.channel === preferChannel),
          ...standard.filter((candidate) => candidate.channel !== preferChannel),
        ];
  const pathCandidates: Array<{
    path: string;
    channel: LocalBrowserChannel;
    source: 'standard-path' | 'app-path';
  }> = ordered.map((candidate) => ({
    path: candidate.path,
    channel: candidate.channel,
    source: 'standard-path' as const,
  }));
  if (platform === 'win32') {
    const readAppPath = options.readAppPath ?? defaultReadWindowsAppPath;
    const appOrder: Array<{ app: 'chrome.exe' | 'msedge.exe'; channel: LocalBrowserChannel }> =
      preferChannel === 'msedge'
        ? [
            { app: 'msedge.exe', channel: 'msedge' },
            { app: 'chrome.exe', channel: 'chrome' },
          ]
        : [
            { app: 'chrome.exe', channel: 'chrome' },
            { app: 'msedge.exe', channel: 'msedge' },
          ];
    for (const { app, channel } of appOrder) {
      let appPath: string | null = null;
      try {
        // eslint-disable-next-line no-await-in-loop
        appPath = await readAppPath(app);
      } catch {
        appPath = null;
      }
      if (appPath !== null && appPath.trim() !== '') {
        pathCandidates.push({ path: appPath.trim(), channel, source: 'app-path' });
      }
    }
  }
  const result: LaunchCandidate[] = [];
  for (const candidate of pathCandidates) {
    // eslint-disable-next-line no-await-in-loop
    if (!(await exists(candidate.path))) continue;
    // eslint-disable-next-line no-await-in-loop
    const version = await getVersion(candidate.path);
    const major = version === null ? null : Number(version.split('.')[0]);
    const tooOld = major !== null && Number.isInteger(major) && major < minMajor;
    result.push({
      source: candidate.source,
      channel: candidate.channel,
      executablePath: candidate.path,
      ...(version === null ? {} : { version }),
      tooOld,
      versionUnknown: version === null,
    });
  }
  return result;
}

/**
 * Resolve the browser to launch: explicit path > standard install path > App Paths > Playwright
 * channel. A too-old or version-unconfirmed browser is reported as `available:false` with a
 * structured, downloadable diagnostic (`code`, `canDownloadCfT`, `detectedVersion`,
 * `minSupportedVersion`) so the caller can offer a CFT download instead of launching blindly
 * (product ruling 3 / Issue #183 R1 11).
 */
export async function resolveBrowserLaunch(
  options: ResolveBrowserOptions = {},
): Promise<ResolvedBrowser> {
  const minMajor = options.minMajor ?? MIN_SUPPORTED_BROWSER_MAJOR;
  const probeVersion = options.probeVersion ?? defaultProbeVersion;
  const readFileVersion = options.readFileVersion ?? defaultReadWindowsFileVersion;
  const exists = options.exists ?? defaultExists;
  const platform = options.platform ?? osPlatform();
  const isWindows = platform === 'win32';
  const preferChannel = options.preferChannel ?? 'auto';

  // On Windows GUI `--version` is unreliable; use the read-only file-version probe instead.
  const getVersion = (executablePath: string): Promise<string | null> =>
    isWindows ? readFileVersion(executablePath).catch(() => null) : probeVersion(executablePath).catch(() => null);

  const describe = (candidate: LaunchCandidate): ResolvedBrowser => {
    const base = {
      ...(candidate.executablePath === undefined ? {} : { executablePath: candidate.executablePath }),
      channel: candidate.channel,
      source: candidate.source,
      minSupportedVersion: minMajor,
    };
    if (candidate.tooOld) {
      return {
        available: false,
        ...base,
        ...(candidate.version === undefined ? {} : { version: candidate.version, detectedVersion: candidate.version }),
        tooOld: true,
        downloadAvailable: true,
        code: 'browser_outdated',
        canDownloadCfT: true,
        reason: `系统浏览器版本过旧（${candidate.version ?? '未知'}，需要 Chrome/Edge ${String(minMajor)}+），无法可靠地由自动化协议驱动`,
      };
    }
    if (candidate.versionUnknown) {
      return {
        available: false,
        ...base,
        versionUnknown: true,
        downloadAvailable: true,
        code: 'browser_missing',
        canDownloadCfT: true,
        reason: `无法读取 ${candidate.executablePath ?? candidate.channel} 的版本信息，无法确认其兼容性（需要 ${String(minMajor)}+）`,
      };
    }
    return {
      available: true,
      ...base,
      ...(candidate.version === undefined ? {} : { version: candidate.version, detectedVersion: candidate.version }),
    };
  };

  if (options.explicitPath !== undefined && options.explicitPath.trim() !== '') {
    const explicit = options.explicitPath.trim();
    if (!(await exists(explicit))) {
      return {
        available: false,
        source: 'none',
        minSupportedVersion: minMajor,
        code: 'browser_missing',
        canDownloadCfT: true,
        downloadAvailable: true,
        reason: `指定的浏览器路径不存在：${explicit}`,
      };
    }
    const version = await getVersion(explicit);
    const major = version === null ? null : Number(version.split('.')[0]);
    return describe({
      source: 'explicit',
      channel: channelForPath(explicit),
      executablePath: explicit,
      ...(version === null ? {} : { version }),
      tooOld: major !== null && Number.isInteger(major) && major < minMajor,
      versionUnknown: version === null,
    });
  }

  // Try every path candidate (not just the first hit): a too-old Chrome must not shadow a
  // supported Edge, and `preferChannel` is honoured during the standard-path stage.
  const candidates = await collectInstalledCandidates(options, getVersion, minMajor);
  let firstTooOld: ResolvedBrowser | null = null;
  let firstUnknown: ResolvedBrowser | null = null;
  for (const candidate of candidates) {
    const described = describe(candidate);
    if (described.available) return described;
    if (described.tooOld === true && firstTooOld === null) firstTooOld = described;
    if (described.versionUnknown === true && firstUnknown === null) firstUnknown = described;
  }
  if (firstTooOld !== null) return firstTooOld;
  if (firstUnknown !== null) return firstUnknown;

  // Channel fallback: Playwright locates the installed browser itself. Do not probe here (we
  // have no executable path); the launcher will surface a launch failure as a Chinese error.
  const channelOrder: LocalBrowserChannel[] =
    preferChannel === 'auto' ? ['chrome', 'msedge'] : [preferChannel];
  const channel = channelOrder[0];
  if (channel === undefined) {
    return {
      available: false,
      source: 'none',
      minSupportedVersion: minMajor,
      code: 'browser_missing',
      canDownloadCfT: true,
      downloadAvailable: true,
      reason: '未找到可用的系统浏览器（Chrome / Edge）',
    };
  }
  return { available: true, channel, source: 'channel', minSupportedVersion: minMajor };
}

/**
 * Thrown when no local browser candidate could be launched. Carries the structured, downloadable
 * diagnostic so the caller can offer an explicit CfT install instead of a bare message.
 */
export class BrowserUnavailableError extends Error {
  readonly diagnostic: ResolvedBrowser;

  constructor(diagnostic: ResolvedBrowser, cause?: unknown) {
    super(diagnostic.reason ?? '未找到可用的系统浏览器');
    this.name = 'BrowserUnavailableError';
    this.diagnostic = diagnostic;
    if (cause !== undefined) {
      this.cause = cause instanceof Error ? cause : new Error(String(cause));
    }
  }
}

function channelForPath(path: string): LocalBrowserChannel {
  return /msedge/iu.test(path) ? 'msedge' : 'chrome';
}

/* -------------------------------------------------------------------------- */
/* Isolated user-data directories + locks                                      */
/* -------------------------------------------------------------------------- */

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means the process exists but is owned by another user: still alive.
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export interface UserDataLock {
  sessionId: string;
  dir: string;
  release(): Promise<void>;
}

/**
 * Manages per-session `browser-user-data/<sessionId>` directories (mode 0700) with an
 * in-process lock map plus a filesystem O_EXCL PID lock, and sweeps orphaned directories on
 * startup. A Chromium profile holds cookies/localStorage in the clear, so every directory is
 * removed the moment its session is released; the encrypted `browser_profiles` row is the only
 * durable store.
 */
export class BrowserUserDataManager {
  private readonly root: string;
  private readonly locks = new Map<string, UserDataLock>();
  private readonly reserving = new Set<string>();

  constructor(options: { dataDir: string }) {
    this.root = join(options.dataDir, 'browser-user-data');
  }

  get rootDir(): string {
    return this.root;
  }

  sessionDir(sessionId: string): string {
    return join(this.root, sanitizeSessionId(sessionId));
  }

  private lockPath(sessionId: string): string {
    return join(this.root, '.locks', `${sanitizeSessionId(sessionId)}.lock`);
  }

  /** Acquire the per-session directory + lock. Throws when already locked (in-process). */
  async acquire(sessionId: string): Promise<UserDataLock> {
    const safe = sanitizeSessionId(sessionId);
    // Reserve synchronously before any await so two concurrent acquires cannot both pass.
    if (this.locks.has(safe) || this.reserving.has(safe)) {
      throw new Error(`浏览器用户目录已被占用：${safe}`);
    }
    this.reserving.add(safe);
    try {
      await mkdir(this.root, { recursive: true, mode: 0o700 });
      await mkdir(join(this.root, '.locks'), { recursive: true, mode: 0o700 });
      const lockPath = this.lockPath(safe);
      await this.acquireFileLock(lockPath);
      const dir = this.sessionDir(safe);
      await mkdir(dir, { recursive: true, mode: 0o700 }).catch(async (error) => {
        await this.releaseFileLock(lockPath);
        throw error;
      });
      let released = false;
      const lock: UserDataLock = {
        sessionId: safe,
        dir,
        release: async () => {
          // Idempotent: a second release must not delete a directory another owner re-acquired.
          if (released) return;
          released = true;
          this.locks.delete(safe);
          // Coordinate with orphan sweeps via the same per-session guard, and remove the
          // directory BEFORE the lock so a new owner can never publish a lock into a half-deleted
          // directory (Issue #183 R1 13).
          const releaseGuard = await acquireReclaimGuardWithRetry(lockPath).catch(() => null);
          try {
            await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(
              () => undefined,
            );
            await this.releaseFileLock(lockPath);
          } finally {
            if (releaseGuard !== null) await releaseGuard();
          }
        },
      };
      this.locks.set(safe, lock);
      return lock;
    } finally {
      this.reserving.delete(safe);
    }
  }

  private async acquireFileLock(lockPath: string): Promise<void> {
    for (let attempt = 0; attempt < 4; attempt += 1) {
      // EVERY publish/takeover of the main lock happens under the same exclusive guard the orphan
      // sweep holds, so a sweep can never observe a missing/dead lock and then `rm` a directory a
      // concurrent acquire just created (Issue #183 R1 13).
      const releaseGuard = await acquireReclaimGuardWithRetry(lockPath);
      try {
        // Publish the full-PID lock atomically (temp file + `link`, fails EEXIST when held): a crash
        // can never leave an empty lock, and a concurrent takeover cannot observe a half-written lock.
        if (await publishPidLock(lockPath)) return;
        const read = await readLockPid(lockPath);
        if (read.state === 'missing') continue; // vanished between link and read: retry.
        if (read.state === 'unreadable') {
          // Another process is writing the lock: treat as occupied, never steal.
          throw new Error(`浏览器用户目录锁正被其他进程使用（内容不可读）：${lockPath}`);
        }
        if (isProcessAlive(read.pid)) {
          throw new Error(`浏览器用户目录锁已被进程 ${String(read.pid)} 持有：${lockPath}`);
        }
        // Stale lock naming a dead process: reclaim ONLY under the exclusive guard and after proving
        // the on-disk identity is unchanged (Issue #183 R1 13) — never an unconditional `rm`.
        await reclaimStaleLockLocked(lockPath);
      } finally {
        await releaseGuard();
      }
    }
    throw new Error(`无法获取浏览器用户目录锁：${lockPath}`);
  }

  private async releaseFileLock(lockPath: string): Promise<void> {
    await rm(lockPath, { force: true, maxRetries: 5, retryDelay: 50 }).catch(() => undefined);
  }

  /**
   * Sweep orphaned session directories left behind by a crash. A directory is kept only when an
   * in-process reservation exists or its on-disk PID lock names a live process; everything else
   * is deleted under the same per-entry reservation so a concurrent acquire cannot race it.
   * Returns the removed directory names.
   */
  async cleanupOrphans(): Promise<string[]> {
    const removed: string[] = [];
    const failures: string[] = [];
    let entries: string[];
    try {
      entries = await readdir(this.root);
    } catch {
      return removed;
    }
    // The per-entry reclaim guard lives here; make sure it exists so a sweep never fails to take it.
    await mkdir(join(this.root, '.locks'), { recursive: true, mode: 0o700 }).catch(() => undefined);
    for (const entry of entries) {
      if (entry === '.locks') continue;
      if (this.locks.has(entry) || this.reserving.has(entry)) continue;
      const lockPath = join(this.root, '.locks', `${entry}.lock`);
      this.reserving.add(entry);
      let releaseGuard: (() => Promise<void>) | null = null;
      try {
        // Orphan recycling MUST take the SAME exclusive reclaim guard `acquire` uses, so a
        // stale-takeover and this sweep can never race on the same directory (Issue #183 R1 13).
        releaseGuard = await acquireReclaimGuard(lockPath);
      } catch {
        // Another process is reclaiming/holding this entry: leave the directory untouched.
        this.reserving.delete(entry);
        continue;
      }
      try {
        const read = await readLockPid(lockPath);
        // A live owner keeps its directory. An unreadable lock is content-anomalous: keep it and
        // NEVER delete the directory (Issue #183 R1 13).
        if (read.state === 'ok' && isProcessAlive(read.pid)) continue;
        if (read.state === 'unreadable') continue;
        try {
          if (read.state === 'ok') {
            // Dead lock: verify its identity is unchanged and remove it while still holding the
            // shared guard.
            await reclaimStaleLockLocked(lockPath);
          }
          // Take the MAIN lock with our own pid for the duration of the deletion. A concurrent
          // acquire must also take the shared guard, so it either publishes before us (we see a
          // live pid and skip) or waits until the sweep is complete — never a lock + live dir
          // deleted out from under it (Issue #183 R1 13).
          const acquired = await publishPidLock(lockPath);
          if (!acquired) continue;
          try {
            await rm(join(this.root, entry), {
              recursive: true,
              force: true,
              maxRetries: 3,
              retryDelay: 50,
            });
            removed.push(entry);
          } catch (error) {
            // Report deletion failures upward instead of silently swallowing them.
            failures.push(`${entry}: ${error instanceof Error ? error.message : String(error)}`);
          } finally {
            await rm(lockPath, { force: true, maxRetries: 3, retryDelay: 50 }).catch(() => undefined);
          }
        } catch (error) {
          // The lock changed under us (e.g. became a live owner): never delete the directory.
          const reread = await readLockPid(lockPath);
          if (reread.state === 'ok' && isProcessAlive(reread.pid)) continue;
          if (reread.state === 'unreadable') continue;
          failures.push(`${entry}: ${error instanceof Error ? error.message : String(error)}`);
        }
      } finally {
        if (releaseGuard !== null) await releaseGuard();
        this.reserving.delete(entry);
      }
    }
    if (failures.length > 0) {
      throw new Error(`清理孤儿浏览器用户目录失败：${failures.join('; ')}`);
    }
    return removed;
  }
}

/** Read a lock file's PID: distinguishes missing (retry), unreadable (occupied), and a parsed pid. */
async function readLockPid(
  lockPath: string,
): Promise<{ state: 'missing' } | { state: 'unreadable' } | { state: 'ok'; pid: number }> {
  let raw: string;
  try {
    raw = await readFile(lockPath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { state: 'missing' };
    return { state: 'unreadable' };
  }
  const trimmed = raw.trim();
  if (!/^\d+$/u.test(trimmed)) return { state: 'unreadable' };
  const pid = Number(trimmed);
  return pid > 0 ? { state: 'ok', pid } : { state: 'unreadable' };
}

/**
 * Publish a full-PID lock atomically: write a complete temp file first, then `link` it into place
 * (fails EEXIST when a live lock exists). A crash therefore never leaves an empty lock file.
 * Returns `true` when created, `false` when a lock already exists.
 */
async function publishPidLock(lockPath: string): Promise<boolean> {
  const tmp = `${lockPath}.${String(process.pid)}.${String(Math.random()).slice(2)}.tmp`;
  try {
    const handle = await open(tmp, 'wx', 0o600);
    try {
      await handle.writeFile(String(process.pid), 'utf8');
    } finally {
      await handle.close();
    }
    try {
      await link(tmp, lockPath);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
      throw error;
    }
  } finally {
    await rm(tmp, { force: true }).catch(() => undefined);
  }
}

/**
 * Acquire the auxiliary `<lock>.reclaim` guard with an O_EXCL create. This serializes stale-lock
 * takeover and orphan sweeps for one session, so a verifier never deletes a lock another process
 * just re-acquired (Issue #183 R1 13). Returns an idempotent release function.
 */
async function acquireReclaimGuard(lockPath: string): Promise<() => Promise<void>> {
  const reclaimPath = `${lockPath}.reclaim`;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    // Publish the guard with the same atomic full-PID link as the main lock, so a crash never
    // leaves an empty guard and a stale takeover can verify identity before deleting it.
    if (await publishPidLock(reclaimPath)) {
      let released = false;
      return async () => {
        if (released) return;
        released = true;
        await rm(reclaimPath, { force: true }).catch(() => undefined);
      };
    }
    const read = await readLockPid(reclaimPath);
    if (read.state === 'missing') continue;
    if (read.state === 'ok' && !isProcessAlive(read.pid)) {
      try {
        await reclaimStaleLockLocked(reclaimPath);
      } catch {
        throw new Error(`浏览器用户目录锁正在被回收（其他进程持有回收锁）：${lockPath}`);
      }
      continue;
    }
    throw new Error(`浏览器用户目录锁正在被回收（其他进程持有回收锁）：${lockPath}`);
  }
  throw new Error(`无法获取浏览器用户目录回收锁：${lockPath}`);
}

/**
 * Acquire the reclaim guard, briefly retrying when another in-flight acquire/release/sweep holds it.
 * Callers that must never wait (the orphan sweep) use `acquireReclaimGuard` directly and skip.
 */
async function acquireReclaimGuardWithRetry(lockPath: string): Promise<() => Promise<void>> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      return await acquireReclaimGuard(lockPath);
    } catch (error) {
      lastError = error;
      const message = error instanceof Error ? error.message : String(error);
      if (!message.includes('正在被回收')) throw error;
      // Another holder is mid-operation; yield briefly before retrying.
      // eslint-disable-next-line no-await-in-loop
      await new Promise<void>((resolveSleep) => setTimeout(resolveSleep, 5));
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

/** Reclaim a dead-process lock while the caller already holds the exclusive guard. */
async function reclaimStaleLockLocked(lockPath: string): Promise<void> {
  const before = await stat(lockPath).catch(() => null);
  if (before === null) return; // vanished while waiting for the guard
  const read = await readLockPid(lockPath);
  if (read.state === 'missing') return;
  if (read.state === 'unreadable') {
    throw new Error(`浏览器用户目录锁内容不可读，拒绝接管：${lockPath}`);
  }
  if (isProcessAlive(read.pid)) {
    throw new Error(`浏览器用户目录锁已被进程 ${String(read.pid)} 持有：${lockPath}`);
  }
  const after = await stat(lockPath).catch(() => null);
  if (after === null) return;
  if (before.ino !== after.ino || before.size !== after.size || before.mtimeMs !== after.mtimeMs) {
    throw new Error(`浏览器用户目录锁在接管期间身份发生变化，拒绝删除：${lockPath}`);
  }
  const content = await readFile(lockPath, 'utf8').catch(() => null);
  if (content === null || content.trim() !== String(read.pid)) {
    throw new Error(`浏览器用户目录锁内容在接管期间发生变化，拒绝删除：${lockPath}`);
  }
  await rm(lockPath, { force: true });
}

/**
 * Reclaim a lock that names a dead process, but ONLY after taking the reclaim guard and proving the
 * on-disk lock is UNCHANGED (same inode/size/mtime/content) — never an unconditional `rm`, which
 * could delete a lock another process just re-acquired between the read and the delete (R1 13).
 */
async function reclaimStaleLockIfDead(lockPath: string): Promise<void> {
  const release = await acquireReclaimGuard(lockPath);
  try {
    await reclaimStaleLockLocked(lockPath);
  } finally {
    await release();
  }
}

/** Reject anything but a single safe path segment so a bad id can never widen the sweep. */
function sanitizeSessionId(sessionId: string): string {
  if (
    sessionId === '' ||
    sessionId === '.' ||
    sessionId === '..' ||
    sessionId === '.locks' ||
    /[/\\\u0000]/u.test(sessionId)
  ) {
    throw new Error(`非法的浏览器会话 ID（必须为单一安全路径段）：${JSON.stringify(sessionId)}`);
  }
  return sessionId;
}

/* -------------------------------------------------------------------------- */
/* Desktop window controller (CDP Browser.getWindowForTarget/Browser.setWindowBounds) */
/* -------------------------------------------------------------------------- */

export interface WindowCdpTransport {
  send(method: string, params?: Record<string, unknown>): Promise<unknown>;
}

interface WindowBoundsResult {
  windowId: number;
  bounds: { windowState?: string };
}

export interface WindowControllerOptions {
  bringToFront?: () => Promise<void>;
  platform?: string;
  /** Called right before minimizing so the caller can record the real foreground page. */
  beforeHide?: () => Promise<void> | void;
}

/** Read the CDP window state; returns `null` when CDP is unavailable. */
async function readWindowLayout(
  transport: WindowCdpTransport,
): Promise<WindowBoundsResult | null> {
  try {
    const result = (await transport.send('Browser.getWindowForTarget')) as
      | { windowId?: unknown; bounds?: { windowState?: unknown } }
      | undefined;
    if (
      result === undefined ||
      typeof result.windowId !== 'number' ||
      typeof result.bounds !== 'object' ||
      result.bounds === null
    ) {
      return null;
    }
    return {
      windowId: result.windowId,
      bounds: {
        ...(typeof result.bounds.windowState === 'string'
          ? { windowState: result.bounds.windowState }
          : {}),
      },
    };
  } catch {
    return null;
  }
}

/** Map a CDP `windowState` to the desktop lifecycle state (maximized/fullscreen are visible). */
export function mapCdpWindowState(windowState: string | undefined): BrowserWindowLifecycleState {
  if (windowState === 'minimized') return 'minimized';
  return 'normal';
}

/**
 * A {@link DesktopBrowserWindowPort} backed by a CDP transport.
 *
 * `visible` is true ONLY for `state === 'normal'` (product ruling 1). `show` sets the window to
 * `normal` and (unless `focus === false`) brings the page to front; `hide` minimizes it. Any CDP
 * failure degrades to a graceful `unavailable` result — never throws, never uses AppleScript or
 * accessibility hacks.
 */
export function createWindowControllerFromCdp(
  transport: WindowCdpTransport,
  options: WindowControllerOptions = {},
): DesktopBrowserWindowPort {
  const platform = options.platform ?? osPlatform();
  const bringToFront = options.bringToFront ?? (async () => undefined);

  const unavailable = (reason: string): BrowserWindowState => ({
    available: false,
    visible: false,
    state: 'unavailable',
    reason,
  });

  async function current(): Promise<BrowserWindowState> {
    const layout = await readWindowLayout(transport);
    if (layout === null) return unavailable('cdp_window_control_unavailable');
    const state = mapCdpWindowState(layout.bounds.windowState);
    return {
      available: true,
      visible: state === 'normal',
      state,
      platform,
    };
  }

  async function setWindowState(
    next: 'normal' | 'minimized',
    opts: { focus?: boolean } = {},
  ): Promise<BrowserWindowState> {
    if (next === 'minimized') {
      try {
        await options.beforeHide?.();
      } catch {
        // Recording the foreground page is best-effort; never block minimizing.
      }
    }
    const layout = await readWindowLayout(transport);
    if (layout === null) return unavailable('cdp_window_control_unavailable');
    try {
      await transport.send('Browser.setWindowBounds', {
        windowId: layout.windowId,
        bounds: { windowState: next },
      });
    } catch {
      return unavailable('cdp_set_window_bounds_failed');
    }
    // Only steal focus when the caller did not explicitly opt out (focus === false).
    if (next === 'normal' && opts.focus !== false) {
      await bringToFront().catch(() => undefined);
    }
    return {
      available: true,
      visible: next === 'normal',
      state: next === 'normal' ? 'normal' : 'minimized',
      platform,
    };
  }

  return {
    getWindowState: async () => current(),
    show: async (showOptions?: ShowBrowserWindowOptions) => {
      // focus !== false means "bring it forward"; focus === false only restores without stealing focus.
      return setWindowState('normal', { ...(showOptions?.focus === undefined ? {} : { focus: showOptions.focus }) });
    },
    hide: async () => setWindowState('minimized'),
  };
}

/**
 * Build a real window controller for a live Playwright page, opening one cached CDP session.
 *
 * The page actually in front is preferred over the initial (possibly background) tab: the runtime
 * records the visible/last-foreground page before hiding, and also accepts an optional
 * `getActivePage()` resolver plus an `onActivePageChange` notification so the caller and the
 * controller agree on which tab is current (Issue #183 R3 09).
 */
export async function createLocalWindowController(params: {
  context: BrowserContext;
  page: Page;
  platform?: string;
  /** Optional resolver for the page the caller considers active (e.g. provider-tracked page). */
  getActivePage?: () => Page | null | undefined;
  /** Optional notification when this controller observes a new foreground page. */
  onActivePageChange?: (page: Page) => void;
  /** Alias for {@link onActivePageChange}. */
  updateActivePage?: (page: Page) => void;
}): Promise<DesktopBrowserWindowPort> {
  let session: CDPSession | null = null;
  let sessionPage: Page | null = null;
  let activePage: Page | null = null;

  const isLive = (candidate: Page | null | undefined): candidate is Page =>
    candidate !== null && candidate !== undefined && !candidate.isClosed();

  const noteActivePage = (page: Page | null): void => {
    if (page === null || !isLive(page)) return;
    if (activePage === page) return;
    activePage = page;
    try {
      params.onActivePageChange?.(page);
    } catch {
      // A listener must never break window control.
    }
    try {
      params.updateActivePage?.(page);
    } catch {
      // A listener must never break window control.
    }
  };

  const pageVisible = async (page: Page): Promise<boolean> => {
    try {
      const candidate = page as unknown as {
        evaluate?: (fn: () => string) => Promise<unknown>;
      };
      if (typeof candidate.evaluate !== 'function') return false;
      const state = await candidate.evaluate(
        () =>
          (globalThis as unknown as { document?: { visibilityState?: string } }).document
            ?.visibilityState ?? '',
      );
      return state === 'visible';
    } catch {
      return false;
    }
  };

  const scanForegroundPage = async (): Promise<Page | null> => {
    const pages = params.context.pages().filter((candidate) => isLive(candidate));
    for (const candidate of pages) {
      // eslint-disable-next-line no-await-in-loop
      if (await pageVisible(candidate)) return candidate;
    }
    return null;
  };

  const captureForegroundPage = async (): Promise<void> => {
    // Called before minimizing, while the user's selected tab is still the visible document.
    const visible = await scanForegroundPage();
    if (visible !== null) {
      noteActivePage(visible);
      return;
    }
    const provided = params.getActivePage?.();
    if (isLive(provided)) {
      noteActivePage(provided);
      return;
    }
    if (isLive(activePage)) return;
    if (isLive(params.page)) {
      noteActivePage(params.page);
      return;
    }
    noteActivePage(params.context.pages().find((candidate) => isLive(candidate)) ?? null);
  };

  // Follow the current live foreground page: never blindly prefer the initial/unclosed first tab,
  // because the user may have switched to another tab before hiding the window (Issue #183 R3 09).
  const resolvePage = async (): Promise<Page> => {
    const visible = await scanForegroundPage();
    if (visible !== null) {
      noteActivePage(visible);
      return visible;
    }
    const provided = params.getActivePage?.();
    if (isLive(provided)) {
      noteActivePage(provided);
      return provided;
    }
    if (isLive(activePage)) return activePage;
    if (isLive(params.page)) {
      noteActivePage(params.page);
      return params.page;
    }
    const open = params.context.pages().find((candidate) => isLive(candidate));
    if (open !== undefined) {
      noteActivePage(open);
      return open;
    }
    throw new Error('没有可用的活动页面');
  };
  const ensureSession = async (): Promise<CDPSession> => {
    const page = await resolvePage();
    if (session !== null && sessionPage === page) return session;
    if (session !== null) await session.detach().catch(() => undefined);
    session = await params.context.newCDPSession(page);
    sessionPage = page;
    return session;
  };
  const transport: WindowCdpTransport = {
    send: async (method, payload) => {
      const active = await ensureSession();
      return active.send(method as never, payload as never);
    },
  };
  const controller = createWindowControllerFromCdp(transport, {
    ...(params.platform === undefined ? {} : { platform: params.platform }),
    beforeHide: captureForegroundPage,
    bringToFront: async () => {
      await (await resolvePage()).bringToFront();
    },
  });
  return controller;
}

/* -------------------------------------------------------------------------- */
/* Chrome for Testing downloader (fail-closed, pinned SHA-256)                 */
/* -------------------------------------------------------------------------- */

export type CftPlatform = 'mac-arm64' | 'mac-x64' | 'win64';

/** CfT version this repo pins for managed local browser downloads. */
export const CFT_VERSION = '159.0.8154.112';

/**
 * Pinned SHA-256 of the official Chrome for Testing zips for {@link CFT_VERSION}.
 *
 * Source: the official CfT build, mirrored byte-for-byte by
 * `https://cdn.npmmirror.com/binaries/chrome-for-testing/<version>/<platform>/…`. Each mirror
 * object's `content-md5` equals Google's `x-goog-hash` md5, and the hashes below were measured by
 * downloading the zips and running `shasum -a 256`. The online CfT metadata does NOT publish
 * SHA-256, so this table — not the network — is the trust anchor. A `null` entry means "not
 * pinned", which the downloader treats as a hard `UNPINNED` fail-closed error.
 */
export const CFT_SHA256: Record<CftPlatform, string | null> = {
  'mac-arm64': '5e17989f49537c43cc79c976d395f59fdae24d3e5c819922fd7ead662d9ad743',
  'mac-x64': '01d22a50096e9d46979845ec0b71ae54c2bc13334a474575ef7c7bd3f6c3a2dd',
  win64: '15213afbf51b58d415731ad42d53fac7e2151b534c4325c2b14c5899e9ca9f31',
};

/**
 * Pinned hashes keyed by `(version, platform)`. Only {@link CFT_VERSION} is pinned; any other
 * version resolves to no entry and the downloader fails closed with `UNPINNED` BEFORE any
 * network access (Issue #183 R1 16). Callers that pin a new version pass `expectedSha256`.
 */
export const CFT_SHA256_BY_VERSION: Record<string, Partial<Record<CftPlatform, string | null>>> = {
  [CFT_VERSION]: CFT_SHA256,
};

const DEFAULT_CFT_MAX_BYTES = 400 * 1024 * 1024;
const DEFAULT_CFT_TIMEOUT_MS = 10 * 60 * 1000;

export function cftPlatformFor(platform: NodeJS.Platform, arch: NodeJS.Architecture): CftPlatform | null {
  if (platform === 'darwin') return arch === 'arm64' ? 'mac-arm64' : 'mac-x64';
  if (platform === 'win32') return 'win64';
  return null;
}

export function defaultCftMirrors(version: string, platform: CftPlatform): string[] {
  return [
    `https://cdn.npmmirror.com/binaries/chrome-for-testing/${version}/${platform}/chrome-${platform}.zip`,
    `https://storage.googleapis.com/chrome-for-testing-public/${version}/${platform}/chrome-${platform}.zip`,
  ];
}

/** Expected executable path (relative to the extraction root) for a platform. */
export function cftExecutableRelPath(platform: CftPlatform): string[] {
  if (platform.startsWith('mac')) {
    return [
      `chrome-${platform}`,
      'Google Chrome for Testing.app',
      'Contents',
      'MacOS',
      'Google Chrome for Testing',
    ];
  }
  return ['chrome-win64', 'chrome.exe'];
}

/**
 * Return the executable path of an already-installed, marker-validated CfT build, or `null`
 * without touching the network. Used by the explicit "select installed CfT" seam (Issue #183 R1 11).
 */
export async function findInstalledCftExecutable(options: {
  dataDir: string;
  platform: CftPlatform;
  version?: string;
  expectedSha256?: string | null;
}): Promise<string | null> {
  const version = options.version ?? CFT_VERSION;
  const expectedSha =
    options.expectedSha256 !== undefined
      ? options.expectedSha256
      : (CFT_SHA256_BY_VERSION[version]?.[options.platform] ?? null);
  if (expectedSha === null) return null;
  const targetDir = join(options.dataDir, 'browser', 'chrome-for-testing', version, options.platform);
  return validateInstalledCft({
    targetDir,
    rel: cftExecutableRelPath(options.platform),
    platform: options.platform,
    version,
    expectedSha,
  });
}

/** Reject a zip entry name that would escape the extraction directory. */
export function assertSafeZipEntry(name: string): void {
  if (name === '' || name.includes('\u0000')) {
    throw new Error(`不安全的压缩包条目（空或含空字节）：${JSON.stringify(name)}`);
  }
  const normalized = name.replaceAll('\\', '/');
  if (normalized.startsWith('/')) {
    throw new Error(`不安全的压缩包条目（绝对路径）：${name}`);
  }
  if (/^[a-zA-Z]:/u.test(normalized)) {
    throw new Error(`不安全的压缩包条目（Windows 绝对路径）：${name}`);
  }
  const segments = normalized.split('/');
  if (segments.some((segment) => segment === '..')) {
    throw new Error(`不安全的压缩包条目（路径穿越）：${name}`);
  }
}

/**
 * Read the entry names of a zip from its central directory. Used to validate every entry
 * (zip-slip / absolute path) BEFORE extraction. Supports non-ZIP64 archives (CfT zips qualify).
 */
export function readZipEntryNames(buffer: Buffer): string[] {
  const EOCD_SIG = 0x06054b50;
  const CEN_SIG = 0x02014b50;
  let eocd = -1;
  for (let i = buffer.length - 22; i >= 0 && i >= buffer.length - 22 - 65_535; i -= 1) {
    if (buffer.readUInt32LE(i) === EOCD_SIG) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('不是有效的 zip 文件（找不到中央目录结束记录）');
  const entryCount = buffer.readUInt16LE(eocd + 10);
  const centralOffset = buffer.readUInt32LE(eocd + 16);
  const names: string[] = [];
  let offset = centralOffset;
  for (let index = 0; index < entryCount; index += 1) {
    if (buffer.readUInt32LE(offset) !== CEN_SIG) {
      throw new Error('zip 中央目录损坏');
    }
    const nameLen = buffer.readUInt16LE(offset + 28);
    const extraLen = buffer.readUInt16LE(offset + 30);
    const commentLen = buffer.readUInt16LE(offset + 32);
    const name = buffer.toString('utf8', offset + 46, offset + 46 + nameLen);
    names.push(name);
    offset += 46 + nameLen + extraLen + commentLen;
  }
  return names;
}

/** Constant-time hex digest comparison (avoids a length side channel). */
export function constantTimeHexEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  try {
    return timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
  } catch {
    return false;
  }
}

export type CftDownloadCode =
  | 'OK'
  | 'UNPINNED'
  | 'SHA_MISMATCH'
  | 'CANCELLED'
  | 'DOWNLOAD_FAILED'
  | 'EXTRACT_FAILED'
  | 'UNSUPPORTED_PLATFORM';

export interface CftDownloadResult {
  ok: boolean;
  code: CftDownloadCode;
  platform?: CftPlatform;
  version: string;
  executablePath?: string;
  reason?: string;
  /** True when only a network interruption stopped us and the `.part` was kept for resume. */
  resumable?: boolean;
}

export interface CftDownloadOptions {
  version?: string;
  platform: CftPlatform;
  dataDir: string;
  /** Ordered mirror URLs; defaults to npmmirror then googleapis. */
  mirrors?: string[];
  /** Override the pinned hash (defaults to {@link CFT_SHA256}[platform]). */
  expectedSha256?: string | null;
  fetchImpl?: typeof fetch;
  /** Permit plain http(s) loopback (test servers only). */
  allowInsecureLoopback?: boolean;
  maxBytes?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  onProgress?: (progress: DesktopDownloadProgress) => void;
  now?: () => number;
  /** Extract a verified zip to a directory; injectable so unit tests skip real unzip. */
  extractArchive?: (zipPath: string, destDir: string, signal?: AbortSignal) => Promise<void>;
  log?: (message: string) => void;
}

function isLoopbackHost(hostname: string): boolean {
  return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '::1' || hostname === '[::1]';
}

function assertHttpsOrLoopback(url: URL, allowInsecureLoopback: boolean): void {
  if (url.protocol === 'https:') return;
  if (allowInsecureLoopback && url.protocol === 'http:' && isLoopbackHost(url.hostname)) return;
  throw new Error(`Chrome for Testing 下载仅允许 HTTPS（当前 ${url.protocol}）：${url.toString()}`);
}

/** Follow redirects manually (≤5 hops), verifying HTTPS at every hop, keeping the final body. */
async function fetchFollowingRedirects(
  startUrl: string,
  init: { headers: Record<string, string>; signal: AbortSignal },
  fetchImpl: typeof fetch,
  allowInsecureLoopback: boolean,
): Promise<Response> {
  let current = new URL(startUrl);
  for (let hop = 0; hop <= 5; hop += 1) {
    assertHttpsOrLoopback(current, allowInsecureLoopback);
    // Single GET per hop. A redirect hop's body is drained; the FINAL response body is returned
    // for the caller to stream — never a second probe GET (which would 503 the mirror and break
    // fallback). Issue #183 R1 15.
    const response = await fetchImpl(current.toString(), {
      method: 'GET',
      redirect: 'manual',
      headers: init.headers,
      signal: init.signal,
    });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      await response.body?.cancel().catch(() => undefined);
      if (location === null) throw new Error('重定向响应缺少 Location');
      current = new URL(location, current);
      continue;
    }
    return response;
  }
  throw new Error('重定向次数超过 5 跳');
}

interface PartMeta {
  etag: string;
  totalBytes?: number;
}

/**
 * RFC 9110 strong entity-tag check: an opaque-tag wrapped in double quotes, with no weak `W/`
 * prefix and no CR/LF. A plain unquoted token (`abc`, `W/"x"` is weak, `"x"junk`) is NOT a
 * strong ETag and must never drive If-Range, meta persistence or `resumable` (Issue #183 R4 15).
 */
export function isStrongETag(value: unknown): value is string {
  return typeof value === 'string' && /^"[^"\r\n]*"$/u.test(value.trim());
}

async function readPartMeta(metaPath: string): Promise<PartMeta | null> {
  try {
    const raw = await readFile(metaPath, 'utf8');
    const parsed = JSON.parse(raw) as { etag?: unknown; totalBytes?: unknown };
    if (!isStrongETag(parsed.etag)) return null;
    return {
      etag: parsed.etag.trim(),
      ...(typeof parsed.totalBytes === 'number' && Number.isFinite(parsed.totalBytes)
        ? { totalBytes: parsed.totalBytes }
        : {}),
    };
  } catch {
    return null;
  }
}

async function writePartMeta(metaPath: string, meta: PartMeta): Promise<void> {
  // Never persist an id that could later be replayed as If-Range: only a quoted strong ETag.
  if (!isStrongETag(meta.etag)) {
    throw new Error('拒绝写入不合规的 ETag（必须是带双引号的强实体标签）');
  }
  await writeFile(metaPath, JSON.stringify({ ...meta, etag: meta.etag.trim() }), { mode: 0o600 });
}

/**
 * A partial is resumable ONLY when it has real non-zero bytes on disk AND a re-readable `.part.meta.json`
 * carrying a strong ETag (and, when known, a `totalBytes` that is not smaller than the prefix).
 * A 0-byte `.part` left by an interruption before the first chunk must never be advertised as resumable
 * (Issue #183 R3 15).
 */
async function hasResumablePartial(
  partPath: string,
  metaPath: string,
  expectedStrongEtag?: string,
): Promise<boolean> {
  let size: number;
  try {
    const info = await stat(partPath);
    if (!info.isFile()) return false;
    size = info.size;
  } catch {
    return false;
  }
  if (size <= 0) return false;
  const meta = await readPartMeta(metaPath);
  if (meta === null) return false;
  if (expectedStrongEtag !== undefined) {
    if (!isStrongETag(expectedStrongEtag)) return false;
    if (meta.etag !== expectedStrongEtag.trim()) return false;
  }
  if (meta.totalBytes !== undefined && meta.totalBytes < size) return false;
  return true;
}

function parseContentRange(
  header: string | null,
): { start: number; end: number; total: number | null } | null {
  if (header === null) return null;
  const match = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/iu.exec(header.trim());
  if (match === null) return null;
  return {
    start: Number(match[1]),
    end: Number(match[2]),
    total: match[3] === '*' ? null : Number(match[3]),
  };
}

/** Read the abort flag through a call boundary so TS does not (incorrectly) narrow it to a constant. */
function isSignalAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

class DownloadHardError extends Error {}

const FS_WRITE_ERROR_CODES = new Set([
  'ENOSPC',
  'EACCES',
  'EPERM',
  'EIO',
  'EROFS',
  'EDQUOT',
  'EMFILE',
  'ENFILE',
  'ENOENT',
]);

function isWriteError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === 'string' && FS_WRITE_ERROR_CODES.has(code);
}

const cftInstallLocks = new Map<string, Promise<unknown>>();

/**
 * Serialize an install of a given `(version, platform)` with BOTH an in-process promise chain and
 * a filesystem `O_EXCL` lock file, so two concurrent installs never contend for the same `.part`
 * or extracting directory (Issue #183 R1 16).
 */
async function withInstallLock<T>(
  downloadDir: string,
  key: string,
  fn: () => Promise<T>,
): Promise<T> {
  const previous = cftInstallLocks.get(key) ?? Promise.resolve();
  const run = previous.catch(() => undefined).then(async () => {
    await mkdir(downloadDir, { recursive: true, mode: 0o700 });
    const lockPath = join(downloadDir, `.install-${key.replace(/[^a-zA-Z0-9._-]/gu, '_')}.lock`);
    await acquireFileLock(lockPath);
    try {
      return await fn();
    } finally {
      await rm(lockPath, { force: true, maxRetries: 5, retryDelay: 50 }).catch(() => undefined);
    }
  });
  cftInstallLocks.set(key, run);
  try {
    return await run;
  } finally {
    if (cftInstallLocks.get(key) === run) cftInstallLocks.delete(key);
  }
}

async function acquireFileLock(lockPath: string): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    // Publish a full-PID lock atomically (temp file + `link`) so a crash can never leave an empty
    // lock file, and a concurrent takeover cannot observe a half-written lock (Issue #183 R1 16).
    if (await publishPidLock(lockPath)) return;
    await new Promise<void>((resolveSleep) => setTimeout(resolveSleep, 50));
    const read = await readLockPid(lockPath);
    if (read.state === 'missing') continue;
    if (read.state === 'unreadable') continue; // retry until timeout
    if (!isProcessAlive(read.pid)) {
      // Reclaim a dead lock under the SAME exclusive guard used by the user-data locks, proving its
      // identity is unchanged before deleting it (Issue #183 R1 13/16).
      await reclaimStaleLockIfDead(lockPath).catch(() => undefined);
    }
  }
  throw new Error(`无法获取 Chrome for Testing 安装锁：${lockPath}`);
}

/**
 * Download, verify (pinned SHA-256) and install Chrome for Testing into
 * `<dataDir>/browser/chrome-for-testing/<version>/<platform>`.
 *
 * Fail-closed: an unpinned platform, a hash mismatch, a cancellation, an illegal Range response
 * or an extraction failure all delete the `.part` and any temp dir. Only a network interruption
 * keeps the `.part` for an explicit resume. Progress is throttled and reported through
 * {@link DesktopDownloadProgress}; never written to `canvas_events`.
 */
export async function downloadChromeForTesting(
  options: CftDownloadOptions,
): Promise<CftDownloadResult> {
  const version = options.version ?? CFT_VERSION;
  const platform = options.platform;
  // Distinguish "not provided" (undefined → use the pinned table) from an explicit `null`
  // (unpinned → fail closed), so `expectedSha256: null` cannot silently fall back to the table.
  const expectedSha =
    options.expectedSha256 !== undefined
      ? options.expectedSha256
      : (CFT_SHA256_BY_VERSION[version]?.[platform] ?? null);
  const now = options.now ?? Date.now;
  const log = options.log ?? (() => undefined);
  if (expectedSha === null) {
    return {
      ok: false,
      code: 'UNPINNED',
      platform,
      version,
      reason: `平台 ${platform} 的 Chrome for Testing ${version} 没有钉死的 SHA-256，拒绝安装未校验的二进制（fail-closed）`,
    };
  }

  const downloadDir = join(options.dataDir, 'browser', 'downloads');
  const targetDir = join(options.dataDir, 'browser', 'chrome-for-testing', version, platform);
  const markerPath = join(targetDir, '.ready');
  const rel = cftExecutableRelPath(platform);
  const executablePath = join(targetDir, ...rel);

  const report = (
    status: DesktopDownloadProgress['status'],
    receivedBytes: number,
    totalBytes: number | undefined,
    extra?: { error?: string },
  ): void => {
    if (options.onProgress === undefined) return;
    try {
      options.onProgress({
        id: `chrome-for-testing:${version}:${platform}`,
        kind: 'browser-binary',
        label: `Chrome for Testing ${version} (${platform})`,
        status,
        receivedBytes,
        ...(totalBytes === undefined ? {} : { totalBytes }),
        ...(totalBytes === undefined || totalBytes <= 0
          ? {}
          : { fraction: Math.min(1, receivedBytes / totalBytes) }),
        ...(extra?.error === undefined ? {} : { error: extra.error }),
        updatedAt: new Date(now()).toISOString(),
      });
    } catch {
      // progress reporting must never break the download
    }
  };

  // A unified outer try/catch guarantees that ANY throwing exit path (lock failure, mkdir failure,
  // unexpected error) emits EXACTLY ONE matching terminal progress event (Issue #183 R1 22).
  let terminalEmitted = false;
  const finish = (
    status: 'failed' | 'cancelled' | 'completed',
    receivedBytes: number,
    totalBytes: number | undefined,
    extra?: { error?: string },
  ): void => {
    if (terminalEmitted) return;
    terminalEmitted = true;
    report(status, receivedBytes, totalBytes, extra);
  };

  try {
    return await withInstallLock(downloadDir, `${version}-${platform}`, async (): Promise<CftDownloadResult> => {
      // A crash between old -> `.bak.<nonce>` and staging -> target leaves the real install only in
      // the backup. Under the same-version install lock, restore a complete leftover backup BEFORE
      // consulting the cache (Issue #183 R3 16).
      await recoverBackupInstall({ targetDir, rel, platform, version });
      // Cache hit only when the `.ready` marker JSON binds THIS (version, platform, sha256) AND the
      // executable still passes realpath/isFile/exec-bit checks (Issue #183 R1 16).
      const cached = await validateInstalledCft({ targetDir, rel, platform, version, expectedSha });
      if (cached !== null) {
        finish('completed', 0, undefined);
        return { ok: true, code: 'OK', platform, version, executablePath: cached };
      }

      const partPath = join(downloadDir, `chrome-${version}-${platform}.zip.part`);
      const metaPath = `${partPath}.meta.json`;
      const fetchImpl = options.fetchImpl ?? fetch;
      const maxBytes = options.maxBytes ?? DEFAULT_CFT_MAX_BYTES;
      const timeoutMs = options.timeoutMs ?? DEFAULT_CFT_TIMEOUT_MS;
      const mirrors = options.mirrors ?? defaultCftMirrors(version, platform);

      const cleanupPartial = async (): Promise<void> => {
        await rm(partPath, { force: true }).catch(() => undefined);
        await rm(metaPath, { force: true }).catch(() => undefined);
      };

      let lastError: string | undefined;
      let sawResumable = false;
      for (const mirror of mirrors) {
        let result: MirrorDownloadResult;
        try {
          result = await downloadFromMirror({
            mirror,
            partPath,
            metaPath,
            expectedSha,
            fetchImpl,
            allowInsecureLoopback: options.allowInsecureLoopback === true,
            maxBytes,
            timeoutMs,
            signal: options.signal,
            now,
            report,
          });
        } catch (error) {
          lastError = error instanceof Error ? error.message : String(error);
          log(`[cft] mirror failed ${mirror}: ${lastError}`);
          await cleanupPartial();
          continue;
        }

        if (result.ok) {
          // Recheck cancellation BEFORE extracting/publishing so a cancel during download never
          // installs anything (Issue #183 R1 22).
          if (options.signal?.aborted === true) {
            await cleanupPartial();
            finish('cancelled', result.bytes, result.totalBytes);
            return { ok: false, code: 'CANCELLED', platform, version, reason: '下载已取消（发布前复检）' };
          }
          const published = await publishVerifiedInstall({
            downloadDir,
            targetDir,
            markerPath,
            rel,
            platform,
            version,
            expectedSha,
            now,
            report,
            bytes: result.bytes,
            ...(result.totalBytes === undefined ? {} : { totalBytes: result.totalBytes }),
            ...(options.signal === undefined ? {} : { signal: options.signal }),
            extractArchive: options.extractArchive ?? defaultExtractArchive,
          });
          if (published.ok) {
            await cleanupPartial();
            finish('completed', result.bytes, result.totalBytes);
            return { ok: true, code: 'OK', platform, version, executablePath };
          }
          await cleanupPartial();
          if (published.cancelled === true) {
            // Cancelled during extraction / before the atomic directory swap: old install kept,
            // staging/zip/part/meta cleaned, exactly ONE `cancelled` terminal (Issue #183 R3 22).
            finish('cancelled', result.bytes, result.totalBytes);
            return { ok: false, code: 'CANCELLED', platform, version, reason: published.reason };
          }
          finish('failed', result.bytes, result.totalBytes, { error: published.reason });
          return { ok: false, code: 'EXTRACT_FAILED', platform, version, reason: published.reason };
        }

        if (result.code === 'CANCELLED') {
          await cleanupPartial();
          // Exactly one matching terminal notification per exit path (Issue #183 R1 15/22).
          finish('cancelled', result.bytes, result.totalBytes);
          return { ok: false, code: 'CANCELLED', platform, version, reason: result.reason };
        }
        if (result.code === 'SHA_MISMATCH') {
          await cleanupPartial();
          finish('failed', result.bytes, result.totalBytes, {
            ...(result.reason === undefined ? {} : { error: result.reason }),
          });
          return { ok: false, code: 'SHA_MISMATCH', platform, version, reason: result.reason };
        }
        if (result.code === 'DOWNLOAD_FAILED' && result.hardFailure === true) {
          // Oversize / empty body / disk-write error: a terminal `failed`, never a mirror fallback.
          await cleanupPartial();
          finish('failed', result.bytes, result.totalBytes, {
            ...(result.reason === undefined ? {} : { error: result.reason }),
          });
          return { ok: false, code: 'DOWNLOAD_FAILED', platform, version, reason: result.reason };
        }
        if (result.code === 'DOWNLOAD_FAILED' && result.resumable === true) {
          // A genuine network interruption with a strong-ETag-verified prefix is the only case that
          // keeps the `.part` + `.meta.json` for an explicit resume; try the next mirror meanwhile.
          sawResumable = true;
          lastError = result.reason;
          continue;
        }
        // Non-resumable mirror failure (HTTP 4xx/5xx, bad range already reset, …): drop the partial
        // and fall through to the next mirror (a 503 on npmmirror must reach the official source).
        await cleanupPartial();
        lastError = result.reason;
      }

      const keepPart = sawResumable && (await hasResumablePartial(partPath, metaPath));
      if (!keepPart) await cleanupPartial();
      finish('failed', 0, undefined, { error: lastError });
      return {
        ok: false,
        code: 'DOWNLOAD_FAILED',
        platform,
        version,
        reason: `所有镜像下载均失败：${lastError ?? 'unknown'}`,
        ...(keepPart ? { resumable: true } : {}),
      };
    });
  } catch (error) {
    // Any throw path (lock acquisition, mkdir, unexpected) still emits exactly one terminal event.
    if (options.signal?.aborted === true) {
      finish('cancelled', 0, undefined);
      return { ok: false, code: 'CANCELLED', platform, version, reason: '下载已取消' };
    }
    const message = error instanceof Error ? error.message : String(error);
    finish('failed', 0, undefined, { error: message });
    return {
      ok: false,
      code: 'DOWNLOAD_FAILED',
      platform,
      version,
      reason: `Chrome for Testing 安装失败：${message}`,
    };
  }
}

interface PublishParams {
  downloadDir: string;
  targetDir: string;
  markerPath: string;
  rel: string[];
  platform: CftPlatform;
  version: string;
  expectedSha: string;
  now: () => number;
  report: (
    status: DesktopDownloadProgress['status'],
    receivedBytes: number,
    totalBytes: number | undefined,
    extra?: { error?: string },
  ) => void;
  bytes: number;
  totalBytes?: number;
  signal?: AbortSignal;
  extractArchive: (zipPath: string, destDir: string, signal?: AbortSignal) => Promise<void>;
}

function isWithinDir(root: string, target: string): boolean {
  if (target === root) return true;
  return (
    target.startsWith(root + pathPosix.sep) || target.startsWith(root + pathWin32.sep)
  );
}

function assertExecutableBits(platform: CftPlatform, mode: number): void {
  // Windows has no POSIX mode bits, and a Windows host cannot set them on files it extracts.
  if (platform === 'win64' || process.platform === 'win32') return;
  if ((mode & 0o111) === 0) throw new Error('可执行文件缺少可执行位（0o111）');
}

/** Verify the executable is a real file inside `root` (following an in-tree symlink) and is executable. */
async function validateExecutableInTree(params: {
  root: string;
  executablePath: string;
  platform: CftPlatform;
}): Promise<void> {
  const realRoot = await realpath(params.root);
  const entry = await lstat(params.executablePath);
  if (entry.isSymbolicLink()) {
    const resolved = await realpath(params.executablePath);
    if (!isWithinDir(realRoot, resolved)) throw new Error('可执行文件软链解析后逃逸目标目录');
    const targetStat = await stat(params.executablePath);
    if (!targetStat.isFile()) throw new Error('可执行文件软链目标不是普通文件');
    assertExecutableBits(params.platform, targetStat.mode);
    return;
  }
  const resolved = await realpath(params.executablePath);
  if (!isWithinDir(realRoot, resolved)) throw new Error('可执行文件 realpath 逃逸目标目录');
  if (!entry.isFile()) throw new Error('可执行文件不是普通文件');
  assertExecutableBits(params.platform, entry.mode);
}

/**
 * Recursively audit every symlink in an extracted tree: absolute targets and targets whose realpath
 * escapes the extraction root are rejected fail-closed; legitimate in-tree relative symlinks (the
 * macOS arm64 Framework bundle relinks) are kept (Issue #183 R1 16).
 */
async function auditExtractedTree(root: string): Promise<void> {
  const realRoot = await realpath(root);
  const walk = async (dir: string): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const full = join(dir, entry.name);
      const stats = await lstat(full);
      if (stats.isSymbolicLink()) {
        const target = await readlink(full);
        if (isAbsolute(target) || pathWin32.isAbsolute(target) || pathPosix.isAbsolute(target)) {
          throw new Error(`压缩包内软链使用绝对路径，已拒绝：${full} -> ${target}`);
        }
        let resolved: string;
        try {
          resolved = await realpath(full);
        } catch {
          throw new Error(`压缩包内软链目标不可解析，已拒绝：${full} -> ${target}`);
        }
        if (!isWithinDir(realRoot, resolved)) {
          throw new Error(`压缩包内软链解析后逃逸解压根目录，已拒绝：${full} -> ${target}`);
        }
      } else if (stats.isDirectory()) {
        await walk(full);
      }
    }
  };
  await walk(realRoot);
}

/** Validate a cache hit against its `.ready` marker JSON plus the on-disk executable safety checks. */
async function validateInstalledCft(params: {
  targetDir: string;
  rel: string[];
  platform: CftPlatform;
  version: string;
  expectedSha: string;
}): Promise<string | null> {
  const markerPath = join(params.targetDir, '.ready');
  let marker: unknown;
  try {
    marker = JSON.parse(await readFile(markerPath, 'utf8'));
  } catch {
    return null;
  }
  if (typeof marker !== 'object' || marker === null) return null;
  const bound = marker as { version?: unknown; platform?: unknown; sha256?: unknown };
  if (
    bound.version !== params.version ||
    bound.platform !== params.platform ||
    bound.sha256 !== params.expectedSha
  ) {
    return null;
  }
  const executablePath = join(params.targetDir, ...params.rel);
  try {
    await validateExecutableInTree({ root: params.targetDir, executablePath, platform: params.platform });
  } catch {
    return null;
  }
  return executablePath;
}

type PublishResult =
  | { ok: true }
  | { ok: false; reason: string; cancelled?: true };

async function readReadyMarker(
  dir: string,
): Promise<{ version: string; platform: string; sha256: string } | null> {
  try {
    const raw = await readFile(join(dir, '.ready'), 'utf8');
    const parsed = JSON.parse(raw) as { version?: unknown; platform?: unknown; sha256?: unknown };
    if (
      typeof parsed.version !== 'string' ||
      typeof parsed.platform !== 'string' ||
      typeof parsed.sha256 !== 'string' ||
      parsed.sha256 === ''
    ) {
      return null;
    }
    return { version: parsed.version, platform: parsed.platform, sha256: parsed.sha256 };
  } catch {
    return null;
  }
}

/**
 * Recover a leftover `<target>.bak.<nonce>` when `targetDir` is missing (crash between the two
 * renames of an atomic swap). Must run while holding the same-version install lock. Only a backup
 * whose marker matches this version/platform AND whose executable is a valid in-tree executable is
 * restored; restore failures are surfaced, never silently ignored (Issue #183 R3 16).
 */
async function recoverBackupInstall(params: {
  targetDir: string;
  rel: string[];
  platform: CftPlatform;
  version: string;
}): Promise<void> {
  const targetExists = await stat(params.targetDir).then(
    () => true,
    () => false,
  );
  if (targetExists) return;
  const versionDir = dirname(params.targetDir);
  const prefix = `${basename(params.targetDir)}.bak.`;
  let entries: string[];
  try {
    entries = await readdir(versionDir);
  } catch {
    return;
  }
  const backups = entries.filter((name) => name.startsWith(prefix)).sort();
  for (const name of backups) {
    const backupDir = join(versionDir, name);
    // eslint-disable-next-line no-await-in-loop
    const marker = await readReadyMarker(backupDir);
    if (
      marker === null ||
      marker.version !== params.version ||
      marker.platform !== params.platform
    ) {
      continue;
    }
    try {
      // eslint-disable-next-line no-await-in-loop
      await validateExecutableInTree({
        root: backupDir,
        executablePath: join(backupDir, ...params.rel),
        platform: params.platform,
      });
    } catch {
      continue;
    }
    try {
      // eslint-disable-next-line no-await-in-loop
      await rename(backupDir, params.targetDir);
      return;
    } catch (error) {
      throw new Error(
        `恢复残留的浏览器安装备份失败（${backupDir}）：${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}

async function rollbackBackupOrAggregate(params: {
  backupDir: string;
  targetDir: string;
  primaryError: unknown;
  context: string;
}): Promise<never> {
  const primary =
    params.primaryError instanceof Error
      ? params.primaryError
      : new Error(String(params.primaryError));
  try {
    await rename(params.backupDir, params.targetDir);
  } catch (rollbackError) {
    const rollback =
      rollbackError instanceof Error ? rollbackError : new Error(String(rollbackError));
    throw new AggregateError(
      [primary, rollback],
      `${params.context}：${primary.message}；还原旧安装失败（备份保留在 ${params.backupDir}）：${rollback.message}`,
    );
  }
  throw primary;
}

/**
 * Extract into a staging dir, audit symlinks / executable, bind the `.ready` marker and publish the
 * whole directory with a single same-volume `rename`. Always cleans staging + the verified `.zip`.
 */
async function publishVerifiedInstall(
  params: PublishParams,
): Promise<PublishResult> {
  const verifiedZip = join(params.downloadDir, `chrome-${params.version}-${params.platform}.zip`);
  // Staging is a sibling of `targetDir` (both under `<...>/<version>/`) so the final publish is a
  // single rename on the same filesystem.
  const staging = join(
    dirname(params.targetDir),
    `.extracting-${String(params.now())}-${String(process.pid)}`,
  );
  // The previous install is moved — never deleted — to `<target>.bak.<nonce>` on the same volume.
  const backup = `${params.targetDir}.bak.${String(params.now())}-${String(process.pid)}`;
  try {
    if (isSignalAborted(params.signal)) {
      return { ok: false, cancelled: true, reason: '安装已取消（发布前复检）' };
    }
    // The zip rename + staging mkdir live INSIDE the try so a failure still cleans staging/zip and
    // never leaves an orphaned temp entry (Issue #183 R1 16: unified try/finally).
    // Windows PowerShell 5.1's Expand-Archive requires a `.zip` extension (Issue #183 R1 16).
    await rm(verifiedZip, { force: true }).catch(() => undefined);
    await rename(
      join(params.downloadDir, `chrome-${params.version}-${params.platform}.zip.part`),
      verifiedZip,
    );
    params.report('extracting', params.bytes, params.totalBytes);
    await rm(staging, { recursive: true, force: true }).catch(() => undefined);
    await mkdir(staging, { recursive: true, mode: 0o700 });
    const zipBytes = await readFile(verifiedZip);
    const names = readZipEntryNames(zipBytes);
    for (const name of names) assertSafeZipEntry(name);
    // NOTE: the system extractor must handle macOS Framework *relative* symlinks, so symlink entries
    // cannot be safely rejected from the zip names alone without a new dependency. Instead we extract
    // into an ISOLATED staging dir, audit every entry (lstat + readlink + realpath, rejecting absolute
    // or escaping links) and only then atomically `rename` the audited tree into place (Issue #183 R1 16).
    await params.extractArchive(verifiedZip, staging, params.signal);
    if (isSignalAborted(params.signal)) {
      // Cancelled during extraction: BEFORE the directory rename swap, keep the old install intact.
      // finally() cleans staging + verified `.zip`; the caller cleans `.part` + `.meta` (R3 22).
      return { ok: false, cancelled: true, reason: '安装已取消（解压完成、目录切换前复检）' };
    }
    await auditExtractedTree(staging);
    await validateExecutableInTree({
      root: staging,
      executablePath: join(staging, ...params.rel),
      platform: params.platform,
    });
    await writeFile(
      join(staging, '.ready'),
      JSON.stringify({
        version: params.version,
        platform: params.platform,
        sha256: params.expectedSha,
        executable: params.rel.join('/'),
        createdAt: new Date(params.now()).toISOString(),
      }),
      { mode: 0o600 },
    );
    if (isSignalAborted(params.signal)) {
      return { ok: false, cancelled: true, reason: '安装已取消（目录切换前复检）' };
    }
    // Atomic swap that NEVER deletes the previous install first: old -> .bak, staging -> target.
    const targetExists = await stat(params.targetDir).then(
      () => true,
      () => false,
    );
    let hadBackup = false;
    if (!targetExists) {
      await rename(staging, params.targetDir);
    } else {
      await rm(backup, { recursive: true, force: true }).catch(() => undefined);
      await rename(params.targetDir, backup);
      hadBackup = true;
      try {
        await rename(staging, params.targetDir);
      } catch (error) {
        // Second rename failed: restore the previous install. A rollback failure is aggregated and
        // surfaced explicitly — never swallowed (Issue #183 R3 16).
        await rollbackBackupOrAggregate({
          backupDir: backup,
          targetDir: params.targetDir,
          primaryError: error,
          context: '切换新安装目录失败',
        });
      }
    }
    // Only after the new target exists AND its `.ready` marker + executable validate may the old
    // backup be deleted (Issue #183 R3 16).
    const verifiedExecutable = await validateInstalledCft({
      targetDir: params.targetDir,
      rel: params.rel,
      platform: params.platform,
      version: params.version,
      expectedSha: params.expectedSha,
    });
    if (verifiedExecutable === null) {
      if (hadBackup) {
        const rollbackErrors: unknown[] = [];
        try {
          await rm(params.targetDir, { recursive: true, force: true });
        } catch (error) {
          rollbackErrors.push(error);
        }
        try {
          await rename(backup, params.targetDir);
        } catch (error) {
          rollbackErrors.push(error);
        }
        if (rollbackErrors.length > 0) {
          const details = rollbackErrors
            .map((error) => (error instanceof Error ? error.message : String(error)))
            .join('; ');
          throw new AggregateError(
            [
              new Error('新安装 .ready 标记校验失败'),
              ...rollbackErrors.map((error) =>
                error instanceof Error ? error : new Error(String(error)),
              ),
            ],
            `新安装 .ready 标记校验失败；还原旧安装也失败（备份保留在 ${backup}）：${details}`,
          );
        }
      }
      throw new Error('新安装目录未通过 .ready 标记与可执行文件校验');
    }
    if (hadBackup) {
      await rm(backup, { recursive: true, force: true }).catch(() => undefined);
    }
    return { ok: true };
  } catch (error) {
    if (isSignalAborted(params.signal)) {
      return {
        ok: false,
        cancelled: true,
        reason: `Chrome for Testing 解压已取消：${error instanceof Error ? error.message : String(error)}`,
      };
    }
    return {
      ok: false,
      reason: `Chrome for Testing 解压/校验失败：${error instanceof Error ? error.message : String(error)}`,
    };
  } finally {
    // Success renames staging away; failure leaves it behind — remove either way so no empty
    // staging directory is ever left on disk (Issue #183 R1 16).
    await rm(staging, { recursive: true, force: true }).catch(() => undefined);
    await rm(verifiedZip, { force: true }).catch(() => undefined);
  }
}
interface MirrorDownloadResult {
  ok: boolean;
  code: CftDownloadCode;
  bytes: number;
  totalBytes?: number;
  reason?: string;
  resumable?: boolean;
  /** A local/terminal failure (oversize, empty body, disk write error) that must NOT fall through
   * to another mirror — it emits a single `failed` terminal immediately (Issue #183 R1 15). */
  hardFailure?: boolean;
}

async function downloadFromMirror(params: {
  mirror: string;
  partPath: string;
  metaPath: string;
  expectedSha: string;
  fetchImpl: typeof fetch;
  allowInsecureLoopback: boolean;
  maxBytes: number;
  timeoutMs: number;
  signal: AbortSignal | undefined;
  now: () => number;
  report: (
    status: DesktopDownloadProgress['status'],
    receivedBytes: number,
    totalBytes: number | undefined,
    extra?: { error?: string },
  ) => void;
}): Promise<MirrorDownloadResult> {
  const { partPath, metaPath, fetchImpl, signal } = params;
  const timeout = AbortSignal.timeout(params.timeoutMs);
  const combined = signal === undefined ? timeout : AbortSignal.any([signal, timeout]);

  // Pre-cancel: nothing was requested, nothing to keep.
  if (signal?.aborted === true) {
    return { ok: false, code: 'CANCELLED', bytes: 0, reason: '下载已取消（预取消）' };
  }

  let offset = 0;
  try {
    offset = (await stat(partPath)).size;
  } catch {
    offset = 0;
  }
  let meta = offset > 0 ? await readPartMeta(metaPath) : null;
  if (offset > 0 && meta === null) {
    // No strong ETag sidecar: never splice an unverifiable prefix — restart from 0 (R1 15).
    await rm(partPath, { force: true }).catch(() => undefined);
    await rm(metaPath, { force: true }).catch(() => undefined);
    offset = 0;
  }
  if (offset === 0) {
    // No verified prefix: drop any stale sidecar (e.g. a 0-byte `.part` + meta from an interrupted
    // first chunk) so it can never be mistaken for a resumable partial (Issue #183 R3 15).
    await rm(metaPath, { force: true }).catch(() => undefined);
  }

  params.report('downloading', offset, undefined);

  const buildHeaders = (): Record<string, string> => {
    const headers: Record<string, string> = {};
    if (offset > 0) {
      headers['Range'] = `bytes=${String(offset)}-`;
      // Only a re-readable strong (quoted) ETag may be replayed; a malformed sidecar never sends
      // If-Range (Issue #183 R4 15).
      if (meta !== null && isStrongETag(meta.etag)) headers['If-Range'] = meta.etag;
    }
    return headers;
  };

  let restarted = false;
  // At most one restart-from-zero per mirror (Range ignored / 416 / bad Content-Range).
  for (;;) {
    let response: Response;
    try {
      response = await fetchFollowingRedirects(
        params.mirror,
        { headers: buildHeaders(), signal: combined },
        fetchImpl,
        params.allowInsecureLoopback,
      );
    } catch (error) {
      // Cancellation while awaiting the response discards the partial; a timeout/network drop with
      // an existing prefix is resumable (Issue #183 R1 15).
      if (Boolean(signal?.aborted)) {
        await rm(partPath, { force: true }).catch(() => undefined);
        await rm(metaPath, { force: true }).catch(() => undefined);
        return { ok: false, code: 'CANCELLED', bytes: offset, reason: '下载已取消（等待响应中取消）' };
      }
      const resumable =
        offset > 0 &&
        meta !== null &&
        (await hasResumablePartial(partPath, metaPath, meta.etag));
      if (!resumable) {
        await rm(partPath, { force: true }).catch(() => undefined);
        await rm(metaPath, { force: true }).catch(() => undefined);
      }
      return {
        ok: false,
        code: 'DOWNLOAD_FAILED',
        bytes: offset,
        reason: error instanceof Error ? error.message : String(error),
        // Only a strong-ETag-verified prefix we actually still hold on disk is resumable; a fresh
        // request that dropped before any response (or left 0 bytes) has nothing to keep (R1 15).
        ...(resumable ? { resumable: true } : {}),
      };
    }

    const contentRange = parseContentRange(response.headers.get('content-range'));
    const contentLengthHeader = response.headers.get('content-length');
    const contentLength = contentLengthHeader === null ? undefined : Number(contentLengthHeader);
    const responseEtag = response.headers.get('etag');
    const strongResponseEtag = isStrongETag(responseEtag) ? responseEtag.trim() : undefined;

    if (response.status === 416) {
      await response.body?.cancel().catch(() => undefined);
      await rm(partPath, { force: true }).catch(() => undefined);
      await rm(metaPath, { force: true }).catch(() => undefined);
      offset = 0;
      meta = null;
      if (!restarted) {
        restarted = true;
        continue;
      }
      return { ok: false, code: 'DOWNLOAD_FAILED', bytes: 0, reason: 'Range 416，已丢弃 .part 重新下载仍失败' };
    }

    if (response.status === 206 && offset > 0) {
      // Strict resume integrity (Issue #183 R1 15): a 206 may only be appended when the response
      // carries a COMPLETE Content-Range (`bytes start-end/total`, total matching the saved meta)
      // AND a STRONG ETag byte-identical to the one stored in `.part.meta.json`. Any mismatch, a
      // weak ETag, or a missing strong ETag means we cannot prove the prefix belongs to this body,
      // so we discard `.part` + meta and re-download from 0 — never splice then rewrite the meta.
      const hasFullRange =
        contentRange !== null &&
        contentRange.total !== null &&
        contentRange.end >= contentRange.start &&
        // A resumed response must cover through the final byte of the expected total, not merely
        // a sub-range, or the suffix check would silently validate an incomplete splice.
        contentRange.end === contentRange.total - 1;
      const startMatches = contentRange !== null && contentRange.start === offset;
      const lengthMatches =
        contentRange !== null &&
        (contentLength === undefined ||
          !Number.isFinite(contentLength) ||
          contentLength === contentRange.end - contentRange.start + 1);
      const totalMatches =
        contentRange !== null &&
        contentRange.total !== null &&
        (meta?.totalBytes === undefined || meta.totalBytes === contentRange.total) &&
        (contentLength === undefined ||
          !Number.isFinite(contentLength) ||
          offset + contentLength === contentRange.total);
      const etagMatches =
        strongResponseEtag !== undefined && meta !== null && meta.etag === strongResponseEtag;
      if (!startMatches || !hasFullRange || !lengthMatches || !totalMatches || !etagMatches) {
        // Illegal / mismatched range or ETag: discard the partial and never splice bytes.
        await response.body?.cancel().catch(() => undefined);
        await rm(partPath, { force: true }).catch(() => undefined);
        await rm(metaPath, { force: true }).catch(() => undefined);
        offset = 0;
        meta = null;
        if (!restarted) {
          restarted = true;
          continue;
        }
        return {
          ok: false,
          code: 'DOWNLOAD_FAILED',
          bytes: 0,
          reason: '响应 ETag 或 Content-Range 与已保存的 .part 元数据不符，已丢弃 .part 从 0 重下仍失败',
        };
      }
    } else if (response.status === 200 && offset > 0) {
      // Server ignored Range or the ETag changed: discard the old partial and rewrite from 0.
      await rm(partPath, { force: true }).catch(() => undefined);
      await rm(metaPath, { force: true }).catch(() => undefined);
      offset = 0;
      meta = null;
    } else if (response.status !== 200 && response.status !== 206) {
      await response.body?.cancel().catch(() => undefined);
      // A mirror HTTP error (4xx/5xx) is a mirror failure, not a resumable interruption, so the
      // outer loop falls through to the next mirror (a 503 on npmmirror must reach Google).
      return {
        ok: false,
        code: 'DOWNLOAD_FAILED',
        bytes: offset,
        reason: `HTTP ${String(response.status)}`,
      };
    }

    const startAt = response.status === 206 ? offset : 0;
    const totalBytes =
      contentRange !== null && contentRange.total !== null
        ? contentRange.total
        : contentLength !== undefined && Number.isFinite(contentLength)
          ? startAt + contentLength
          : undefined;

    // Persist a STRONG ETag before streaming so an interruption leaves a resumable sidecar. Weak
    // (`W/`) ETags are not persisted and, without a strong identifier, an interruption is NOT
    // resumable (Issue #183 R1 15).
    let metaPersisted = false;
    if (strongResponseEtag !== undefined) {
      meta = { etag: strongResponseEtag, ...(totalBytes === undefined ? {} : { totalBytes }) };
      metaPersisted = await writePartMeta(metaPath, meta).then(
        () => true,
        () => false,
      );
    } else {
      await rm(metaPath, { force: true }).catch(() => undefined);
      meta = null;
    }

    const body = response.body;
    if (body === null) {
      await rm(partPath, { force: true }).catch(() => undefined);
      await rm(metaPath, { force: true }).catch(() => undefined);
      return { ok: false, code: 'DOWNLOAD_FAILED', bytes: 0, reason: '响应没有 body（空响应）', hardFailure: true };
    }

    let received = startAt;
    let lastReportAt = params.now();
    let overflow = false;
    const meter = new Transform({
      transform(chunk: Buffer, _enc, cb): void {
        received += chunk.byteLength;
        if (received > params.maxBytes) {
          overflow = true;
          cb(new DownloadHardError(`下载超过大小上限 ${String(params.maxBytes)} 字节`));
          return;
        }
        const elapsed = params.now() - lastReportAt;
        if (elapsed >= 100) {
          lastReportAt = params.now();
          params.report('downloading', received, totalBytes);
        }
        cb(null, chunk);
      },
    });

    try {
      // `pipeline` ties the write stream's `error` event into the promise, so a disk failure can
      // never become an unhandled error nor leave the loop stuck on `drain` (Issue #183 R1 15).
      await pipeline(
        Readable.from(body as unknown as AsyncIterable<Uint8Array>),
        meter,
        createWriteStream(partPath, { flags: startAt > 0 ? 'a' : 'w', mode: 0o600 }),
      );
    } catch (error) {
      const aborted = Boolean(signal?.aborted);
      if (aborted) {
        await rm(partPath, { force: true }).catch(() => undefined);
        await rm(metaPath, { force: true }).catch(() => undefined);
        return { ok: false, code: 'CANCELLED', bytes: received, reason: '下载已取消（传输中取消）' };
      }
      if (overflow || error instanceof DownloadHardError) {
        await rm(partPath, { force: true }).catch(() => undefined);
        await rm(metaPath, { force: true }).catch(() => undefined);
        return {
          ok: false,
          code: 'DOWNLOAD_FAILED',
          bytes: received,
          reason: error instanceof Error ? error.message : String(error),
          hardFailure: true,
        };
      }
      if (isWriteError(error)) {
        // A local disk-write failure is a hard failure, never a resumable partial.
        await rm(partPath, { force: true }).catch(() => undefined);
        await rm(metaPath, { force: true }).catch(() => undefined);
        return {
          ok: false,
          code: 'DOWNLOAD_FAILED',
          bytes: received,
          reason: `写盘失败：${error instanceof Error ? error.message : String(error)}`,
          hardFailure: true,
        };
      }
      // Otherwise a transient network/timeout interruption. Keep `.part` + `.meta.json` ONLY when a
      // strong ETag was persisted AND the partial actually holds > 0 bytes AND the sidecar is
      // re-readable and matches; otherwise drop it and never claim `resumable` (Issue #183 R1/R3 15).
      const resumable =
        metaPersisted && (await hasResumablePartial(partPath, metaPath, strongResponseEtag));
      if (!resumable) {
        await rm(partPath, { force: true }).catch(() => undefined);
        await rm(metaPath, { force: true }).catch(() => undefined);
        return {
          ok: false,
          code: 'DOWNLOAD_FAILED',
          bytes: received,
          reason: error instanceof Error ? error.message : String(error),
        };
      }
      return {
        ok: false,
        code: 'DOWNLOAD_FAILED',
        bytes: received,
        ...(totalBytes === undefined ? {} : { totalBytes }),
        reason: error instanceof Error ? error.message : String(error),
        resumable: true,
      };
    }

    // A body longer than the declared range/total is an illegal/mismatched response: never write
    // past the expected interval (Issue #183 R3 15).
    if (totalBytes !== undefined && received > totalBytes) {
      await rm(partPath, { force: true }).catch(() => undefined);
      await rm(metaPath, { force: true }).catch(() => undefined);
      return {
        ok: false,
        code: 'DOWNLOAD_FAILED',
        bytes: received,
        totalBytes,
        reason: `响应字节数超过预期（${String(received)}/${String(totalBytes)} 字节）`,
        hardFailure: true,
      };
    }
    // Empty body (no bytes at all) is a hard failure, not a resumable partial.
    if (received === startAt && (contentLength === 0 || contentLength === undefined)) {
      await rm(partPath, { force: true }).catch(() => undefined);
      await rm(metaPath, { force: true }).catch(() => undefined);
      return { ok: false, code: 'DOWNLOAD_FAILED', bytes: received, reason: '空 body（未收到任何数据）', hardFailure: true };
    }
    // Truncated body: only a strong-ETag-verified prefix with real bytes on disk stays resumable;
    // otherwise drop it (a 0-byte partial is never resumable) (Issue #183 R3 15).
    if (totalBytes !== undefined && received < totalBytes) {
      const resumable =
        metaPersisted && (await hasResumablePartial(partPath, metaPath, strongResponseEtag));
      if (!resumable) {
        await rm(partPath, { force: true }).catch(() => undefined);
        await rm(metaPath, { force: true }).catch(() => undefined);
        return {
          ok: false,
          code: 'DOWNLOAD_FAILED',
          bytes: received,
          totalBytes,
          reason: `传输中断（${String(received)}/${String(totalBytes)} 字节）`,
        };
      }
      return {
        ok: false,
        code: 'DOWNLOAD_FAILED',
        bytes: received,
        totalBytes,
        reason: `传输中断（${String(received)}/${String(totalBytes)} 字节）`,
        resumable: true,
      };
    }

    // Recheck cancellation BEFORE the SHA-256 verification: a cancel during the download must not
    // verify or install anything (Issue #183 R1 22).
    if (isSignalAborted(signal)) {
      await rm(partPath, { force: true }).catch(() => undefined);
      await rm(metaPath, { force: true }).catch(() => undefined);
      return { ok: false, code: 'CANCELLED', bytes: received, reason: '下载已取消（校验前复检）' };
    }

    params.report('verifying', received, totalBytes);
    const hash = createHash('sha256');
    hash.update(await readFile(partPath));
    const digest = hash.digest('hex');
    if (!constantTimeHexEqual(digest, params.expectedSha)) {
      return {
        ok: false,
        code: 'SHA_MISMATCH',
        bytes: received,
        ...(totalBytes === undefined ? {} : { totalBytes }),
        reason: `SHA-256 校验不匹配（期望 ${params.expectedSha}，实际 ${digest}）`,
      };
    }
    return { ok: true, code: 'OK', bytes: received, ...(totalBytes === undefined ? {} : { totalBytes }) };
  }
}

/**
 * Extract a zip using the platform's built-in tool (macOS/Linux `unzip`, Windows
 * `Expand-Archive`). Entry names are validated by the caller before this runs.
 */
export function defaultExtractArchive(
  zipPath: string,
  destDir: string,
  signal?: AbortSignal,
): Promise<void> {
  return new Promise((resolveExtract, rejectExtract) => {
    if (process.platform === 'win32') {
      // Pass paths via env vars, never by interpolating into the -Command string, so a directory
      // containing single quotes cannot break or inject into the PowerShell command.
      execFile(
        'powershell',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          'Expand-Archive -LiteralPath $env:SL183_ZIP -DestinationPath $env:SL183_DEST -Force',
        ],
        {
          timeout: 5 * 60_000,
          env: { ...process.env, SL183_ZIP: zipPath, SL183_DEST: destDir },
          ...(signal === undefined ? {} : { signal }),
        },
        (error) => (error ? rejectExtract(error) : resolveExtract()),
      );
      return;
    }
    execFile(
      'unzip',
      ['-q', zipPath, '-d', destDir],
      { timeout: 5 * 60_000, ...(signal === undefined ? {} : { signal }) },
      (error) => (error ? rejectExtract(error) : resolveExtract()),
    );
  });
}

/* -------------------------------------------------------------------------- */
/* Runtime: launch seam + provider factory                                     */
/* -------------------------------------------------------------------------- */

/** Seed sessionStorage from a captured state, scoped to the allowed domains (mirrors provider). */
async function seedSessionStorage(
  context: BrowserContext,
  initialState: SerializedBrowserState | undefined,
  allowedDomains: readonly string[],
): Promise<void> {
  if (initialState === undefined) return;
  const restorable: Record<string, Record<string, string>> = {};
  for (const [origin, items] of Object.entries(initialState.sessionStorageByOrigin ?? {})) {
    let originUrl: URL;
    try {
      originUrl = new URL(origin);
    } catch {
      continue;
    }
    const host = normalizeHostname(originUrl.hostname);
    if (allowedDomains.length > 0 && !matchesAllowedDomain(host, allowedDomains)) continue;
    restorable[origin] = items;
  }
  if (Object.keys(restorable).length === 0) return;
  await context.addInitScript((byOrigin: Record<string, Record<string, string>>) => {
    try {
      const g = globalThis as unknown as {
        location: { origin: string };
        sessionStorage: { getItem(k: string): string | null; setItem(k: string, v: string): void };
      };
      const items = byOrigin[g.location.origin];
      if (items === undefined) return;
      for (const [key, value] of Object.entries(items)) {
        if (g.sessionStorage.getItem(key) === null) g.sessionStorage.setItem(key, value);
      }
    } catch {
      // sessionStorage can be blocked; ignore.
    }
  }, restorable);
}

export type LaunchPersistentContextFn = (
  userDataDir: string,
  options: Parameters<typeof chromium.launchPersistentContext>[1],
) => Promise<BrowserContext>;

export interface LocalBrowserRuntimeOptions {
  dataDir: string;
  /** Explicit configured browser path (highest priority). */
  executablePath?: string;
  preferChannel?: LocalBrowserChannel | 'auto';
  /** When true, an unavailable/too-old system browser triggers a CfT download (default false). */
  autoDownloadFallback?: boolean;
  cftVersion?: string;
  /** Override pinned hash for the download (tests). */
  cftSha256?: string | null;
  /** Injectable discovery/resolve overrides (tests). */
  discovery?: Omit<ResolveBrowserOptions, 'explicitPath' | 'preferChannel'>;
  launchPersistentContext?: LaunchPersistentContextFn;
  platform?: NodeJS.Platform;
  userDataManager?: BrowserUserDataManager;
  download?: Pick<CftDownloadOptions, 'fetchImpl' | 'mirrors' | 'extractArchive' | 'allowInsecureLoopback'>;
  log?: (message: string) => void;
}

/**
 * Raised when a Playwright `channel` launch succeeded but the real browser version is too old or
 * cannot be read. The launcher closes that browser and tries the next candidate (Issue #183 R1 11).
 */
class ChannelBrowserRejectedError extends Error {
  constructor(
    readonly channel: LocalBrowserChannel,
    readonly kind: 'outdated' | 'unverified',
    readonly version: string | null,
  ) {
    super(
      kind === 'outdated'
        ? `Playwright channel ${channel} 实际版本过旧（${version ?? '未知'}）`
        : `无法核实 Playwright channel ${channel} 的浏览器版本`,
    );
    this.name = 'ChannelBrowserRejectedError';
  }
}

/**
 * Wrap a real window controller with a launch-time minimize verifier. macOS ignores
 * `--start-minimized` (and may ignore the first `hide`), so we `hide()` then READ BACK the actual
 * window state and retry once. If it still is not minimized we never falsely report `minimized`:
 * the window-control state degrades to an explicit `unavailable/minimize_unsupported` instead of
 * silently delivering a foreground window (Issue #183 R1 12).
 */
type MinimizeGuardedWindow = DesktopBrowserWindowPort & {
  ensureMinimized: () => Promise<BrowserWindowState>;
};

function createMinimizeGuardedWindow(
  real: DesktopBrowserWindowPort,
  log?: (message: string) => void,
): { window: MinimizeGuardedWindow; ensureMinimized: () => Promise<BrowserWindowState> } {
  const degraded = (): BrowserWindowState => ({
    available: false,
    visible: false,
    state: 'unavailable',
    reason: 'minimize_unsupported',
  });
  let degradedActive = false;

  const attemptHide = async (): Promise<BrowserWindowState | null> => {
    try {
      await real.hide();
    } catch (error) {
      // Never swallow silently: log, then read back the real state to decide.
      log?.(`[local-browser] hide() 失败：${error instanceof Error ? error.message : String(error)}`);
    }
    try {
      return await real.getWindowState();
    } catch (error) {
      log?.(`[local-browser] 读取窗口状态失败：${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
  };

  const ensureMinimized = async (): Promise<BrowserWindowState> => {
    if (degradedActive) return degraded();
    let state = await attemptHide();
    if (state === null || state.available === false || state.state !== 'minimized') {
      // The system may ignore `--start-minimized` / the first `hide`; retry exactly once.
      state = await attemptHide();
    }
    if (state === null || state.available === false || state.state !== 'minimized') {
      degradedActive = true;
      return degraded();
    }
    return state;
  };

  const window: MinimizeGuardedWindow = {
    getWindowState: async () => (degradedActive ? degraded() : real.getWindowState()),
    show: async (showOptions) => (degradedActive ? degraded() : real.show(showOptions)),
    hide: async () => (degradedActive ? degraded() : real.hide()),
    // Mounted on the window controller itself because the provider reads it from
    // `record.windowController.ensureMinimized` (Issue #183 R3 12).
    ensureMinimized,
  };
  return { window, ensureMinimized };
}

export interface ClearManagedBrowserCacheOptions {
  dataDir: string;
  /** Also remove the managed Chrome for Testing installation tree. */
  removeManaged?: boolean;
  /** Absolute paths that must be preserved (e.g. an executable of an in-use version). */
  preservePaths?: readonly string[];
}

export interface BrowserCacheClearFailure {
  path: string;
  error: string;
}

export interface ClearManagedBrowserCacheResult {
  clearedBytes: number;
  /** Entries whose removal failed; clearedBytes only counts confirmed removals. */
  failures?: BrowserCacheClearFailure[];
}

export class UnsafeBrowserCachePathError extends Error {
  readonly code = 'unsafe_browser_cache_path';
  constructor(message: string) {
    super(message);
    this.name = 'UnsafeBrowserCachePathError';
  }
}

export class BrowserCacheClearError extends Error {
  readonly code = 'browser_cache_clear_failed';
  readonly failures: BrowserCacheClearFailure[];
  constructor(message: string, failures: BrowserCacheClearFailure[]) {
    super(message);
    this.name = 'BrowserCacheClearError';
    this.failures = failures;
  }
}

export type BrowserPreference = 'auto' | 'system' | 'managed';

const BROWSER_PREFERENCES: readonly BrowserPreference[] = ['auto', 'system', 'managed'];

function isMissingPathError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === 'ENOENT'
  );
}

function isWithinOrSamePath(root: string, target: string): boolean {
  if (root === target) return true;
  return (
    target.startsWith(root + pathPosix.sep) ||
    target.startsWith(root + pathWin32.sep) ||
    target.startsWith(root + '/')
  );
}

function isStrictlyWithinPath(root: string, target: string): boolean {
  return target !== root && isWithinOrSamePath(root, target);
}

function pathsOverlap(a: string, b: string): boolean {
  if (process.platform === 'win32') {
    const lowerA = a.toLowerCase();
    const lowerB = b.toLowerCase();
    return isWithinOrSamePath(lowerA, lowerB) || isWithinOrSamePath(lowerB, lowerA);
  }
  return isWithinOrSamePath(a, b) || isWithinOrSamePath(b, a);
}

/**
 * Resolve the longest existing prefix with `realpath` so aliases such as macOS `/var` vs
 * `/private/var` or Windows 8.3 short temp paths compare equal to canonical cache entry paths.
 */
async function canonicalizePreservePath(target: string): Promise<string> {
  const tail: string[] = [];
  let current = target;
  for (;;) {
    try {
      // eslint-disable-next-line no-await-in-loop
      const real = await realpath(current);
      return tail.length === 0 ? real : join(real, ...tail.reverse());
    } catch {
      const parent = dirname(current);
      if (parent === current) return target;
      tail.push(basename(current));
      current = parent;
    }
  }
}

/**
 * Walk from a trusted `dataDir` down through `segments`, rejecting symlink/reparse points at
 * every level and requiring each realpath to stay strictly inside `realpath(dataDir)`. Missing
 * components return `null`; an unsafe component throws.
 */
async function resolveSafeDirectoryPath(
  dataDir: string,
  segments: readonly string[],
): Promise<string | null> {
  let baseInfo;
  try {
    baseInfo = await lstat(dataDir);
  } catch (error) {
    if (isMissingPathError(error)) return null;
    throw error;
  }
  if (baseInfo.isSymbolicLink()) {
    throw new UnsafeBrowserCachePathError(`拒绝符号链接/重解析点：${dataDir}`);
  }
  if (!baseInfo.isDirectory()) {
    throw new UnsafeBrowserCachePathError(`浏览器数据目录不是目录：${dataDir}`);
  }
  const baseReal = await realpath(dataDir);
  let current = baseReal;
  for (const segment of segments) {
    const next = join(current, segment);
    let info;
    try {
      info = await lstat(next);
    } catch (error) {
      if (isMissingPathError(error)) return null;
      throw error;
    }
    if (info.isSymbolicLink()) {
      throw new UnsafeBrowserCachePathError(`拒绝符号链接/重解析点：${next}`);
    }
    if (!info.isDirectory()) {
      throw new UnsafeBrowserCachePathError(`缓存路径不是目录：${next}`);
    }
    const real = await realpath(next);
    if (!isStrictlyWithinPath(baseReal, real)) {
      throw new UnsafeBrowserCachePathError(`缓存路径越出数据目录边界：${next}`);
    }
    current = real;
  }
  return current;
}

async function measureDirectoryBytes(dir: string): Promise<number> {
  let total = 0;
  const stack = [dir];
  while (stack.length > 0) {
    const current = stack.pop();
    if (current === undefined) break;
    const entries = await readdir(current, { withFileTypes: true });
    for (const entry of entries) {
      const full = join(current, entry.name);
      // eslint-disable-next-line no-await-in-loop
      const info = await lstat(full).catch((error: unknown) => {
        if (isMissingPathError(error)) return null;
        throw error;
      });
      if (info === null || info.isSymbolicLink()) continue;
      if (info.isDirectory()) stack.push(full);
      else if (info.isFile()) total += info.size;
    }
  }
  return total;
}

/**
 * Recursively measure a directory without following symlinks. A missing path reports `0`; a
 * symlink at the root or a symlinked cache ancestor is rejected so scanning can never escape
 * the browser data directory or inflate its accounting.
 */
export async function dirSizeBytes(root: string, boundaryRoot?: string): Promise<number> {
  if (boundaryRoot !== undefined) {
    const normalizedRoot = root.replace(/\\/gu, '/');
    const normalizedBase = boundaryRoot.replace(/\\/gu, '/').replace(/\/$/u, '');
    if (!normalizedRoot.startsWith(`${normalizedBase}/`)) {
      throw new UnsafeBrowserCachePathError(`缓存路径越出数据目录边界：${root}`);
    }
    const segments = normalizedRoot.slice(normalizedBase.length + 1).split('/').filter(Boolean);
    const safe = await resolveSafeDirectoryPath(boundaryRoot, segments);
    if (safe === null) return 0;
    return measureDirectoryBytes(safe);
  }
  const rootInfo = await lstat(root).catch((error: unknown) => {
    if (isMissingPathError(error)) return null;
    throw error;
  });
  if (rootInfo === null) return 0;
  if (rootInfo.isSymbolicLink()) {
    throw new UnsafeBrowserCachePathError(`拒绝符号链接/重解析点：${root}`);
  }
  if (rootInfo.isFile()) return rootInfo.size;
  if (!rootInfo.isDirectory()) return 0;
  // Defense for direct callers measuring a cache path: reject a symlinked literal `browser`
  // component even when they did not pass the `dataDir` boundary explicitly.
  const normalized = root.replace(/\\/gu, '/');
  const browserMarker = '/browser/';
  const markerIndex = normalized.lastIndexOf(browserMarker);
  if (markerIndex > 0) {
    const browserPath = normalized.slice(0, markerIndex + '/browser'.length);
    const browserInfo = await lstat(browserPath).catch(() => null);
    if (browserInfo?.isSymbolicLink() === true) {
      throw new UnsafeBrowserCachePathError(`拒绝符号链接/重解析点：${browserPath}`);
    }
  }
  return measureDirectoryBytes(root);
}

async function removeEntrySafely(
  target: string,
  failures: BrowserCacheClearFailure[],
): Promise<{ clearedBytes: number; removed: boolean }> {
  let info;
  try {
    info = await lstat(target);
  } catch (error) {
    if (isMissingPathError(error)) return { clearedBytes: 0, removed: false };
    failures.push({ path: target, error: error instanceof Error ? error.message : String(error) });
    return { clearedBytes: 0, removed: false };
  }
  if (info.isSymbolicLink()) {
    try {
      // Remove the symlink itself, never follow it to a target outside the browser data tree.
      await rm(target, { force: true });
    } catch (error) {
      failures.push({ path: target, error: error instanceof Error ? error.message : String(error) });
      return { clearedBytes: 0, removed: false };
    }
    return { clearedBytes: 0, removed: true };
  }
  if (info.isDirectory()) {
    let bytes = 0;
    try {
      bytes = await measureDirectoryBytes(target);
      await rm(target, { recursive: true, force: true });
    } catch (error) {
      failures.push({ path: target, error: error instanceof Error ? error.message : String(error) });
      return { clearedBytes: 0, removed: false };
    }
    return { clearedBytes: bytes, removed: true };
  }
  try {
    await rm(target, { force: true });
  } catch (error) {
    failures.push({ path: target, error: error instanceof Error ? error.message : String(error) });
    return { clearedBytes: 0, removed: false };
  }
  return { clearedBytes: info.isFile() ? info.size : 0, removed: true };
}

async function clearDirectoryContents(
  dir: string | null,
  shouldPreserve: (fullPath: string) => boolean,
  failures: BrowserCacheClearFailure[],
): Promise<{ clearedBytes: number; removedCount: number; attemptedCount: number }> {
  if (dir === null) return { clearedBytes: 0, removedCount: 0, attemptedCount: 0 };
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (error) {
    failures.push({ path: dir, error: error instanceof Error ? error.message : String(error) });
    return { clearedBytes: 0, removedCount: 0, attemptedCount: 1 };
  }
  let clearedBytes = 0;
  let removedCount = 0;
  let attemptedCount = 0;
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (shouldPreserve(full)) continue;
    attemptedCount += 1;
    // eslint-disable-next-line no-await-in-loop
    const result = await removeEntrySafely(full, failures);
    if (result.removed) removedCount += 1;
    clearedBytes += result.clearedBytes;
  }
  return { clearedBytes, removedCount, attemptedCount };
}

/**
 * Remove interrupted download leftovers under `<dataDir>/browser/downloads`, and optionally the
 * managed CfT install tree. Every path component is guarded against symlinks and escapes;
 * `clearedBytes` only includes entries actually removed, and failures are returned (or thrown
 * when no attempted entry could be removed).
 */
export async function clearManagedBrowserCache(
  options: ClearManagedBrowserCacheOptions,
): Promise<ClearManagedBrowserCacheResult> {
  const preserve = await Promise.all((options.preservePaths ?? []).map(canonicalizePreservePath));
  const failures: BrowserCacheClearFailure[] = [];
  let clearedBytes = 0;
  let removedCount = 0;
  let attemptedCount = 0;
  const downloadsDir = await resolveSafeDirectoryPath(options.dataDir, ['browser', 'downloads']);
  const downloads = await clearDirectoryContents(downloadsDir, () => false, failures);
  clearedBytes += downloads.clearedBytes;
  removedCount += downloads.removedCount;
  attemptedCount += downloads.attemptedCount;
  if (options.removeManaged === true) {
    const managedDir = await resolveSafeDirectoryPath(options.dataDir, [
      'browser',
      'chrome-for-testing',
    ]);
    const managed = await clearDirectoryContents(
      managedDir,
      (full) => preserve.some((path) => pathsOverlap(full, path)),
      failures,
    );
    clearedBytes += managed.clearedBytes;
    removedCount += managed.removedCount;
    attemptedCount += managed.attemptedCount;
  }
  if (failures.length > 0 && attemptedCount > 0 && removedCount === 0) {
    throw new BrowserCacheClearError(
      `清理浏览器缓存失败：${failures.length} 个条目均未能删除（${failures[0]?.error ?? '未知错误'}）`,
      failures,
    );
  }
  return failures.length > 0 ? { clearedBytes, failures } : { clearedBytes };
}

export function isBrowserPreference(value: unknown): value is BrowserPreference {
  return typeof value === 'string' && (BROWSER_PREFERENCES as readonly string[]).includes(value);
}

export function normalizeBrowserPreference(value: unknown): BrowserPreference {
  return isBrowserPreference(value) ? value : 'auto';
}

/** Read `<dataDir>/browser/preference.json`; missing/corrupt files default to `auto`. */
export async function readBrowserPreference(dataDir: string): Promise<BrowserPreference> {
  const browserDir = await resolveSafeDirectoryPath(dataDir, ['browser']);
  if (browserDir === null) return 'auto';
  const target = join(browserDir, 'preference.json');
  let info;
  try {
    info = await lstat(target);
  } catch (error) {
    if (isMissingPathError(error)) return 'auto';
    throw error;
  }
  if (info.isSymbolicLink() || !info.isFile()) {
    throw new UnsafeBrowserCachePathError(`浏览器偏好配置不是普通文件：${target}`);
  }
  const real = await realpath(target);
  if (!isStrictlyWithinPath(browserDir, real)) {
    throw new UnsafeBrowserCachePathError(`浏览器偏好配置越出数据目录边界：${target}`);
  }
  try {
    const parsed = JSON.parse(await readFile(target, 'utf8')) as { preference?: unknown };
    return normalizeBrowserPreference(parsed?.preference);
  } catch {
    return 'auto';
  }
}

/** Atomically write `<dataDir>/browser/preference.json` with the selected engine preference. */
export async function writeBrowserPreference(
  dataDir: string,
  preference: BrowserPreference,
): Promise<void> {
  if (!isBrowserPreference(preference)) {
    throw new Error(`无效的浏览器偏好：${String(preference)}`);
  }
  let browserDir = await resolveSafeDirectoryPath(dataDir, ['browser']);
  if (browserDir === null) {
    const dataInfo = await lstat(dataDir).catch((error: unknown) => {
      if (isMissingPathError(error)) return null;
      throw error;
    });
    if (dataInfo === null) {
      await mkdir(dataDir, { recursive: true, mode: 0o700 });
    }
    const baseInfo = await lstat(dataDir);
    if (baseInfo.isSymbolicLink() || !baseInfo.isDirectory()) {
      throw new UnsafeBrowserCachePathError(`浏览器数据目录不安全：${dataDir}`);
    }
    await mkdir(join(await realpath(dataDir), 'browser'), { recursive: true, mode: 0o700 });
    browserDir = await resolveSafeDirectoryPath(dataDir, ['browser']);
    if (browserDir === null) {
      throw new UnsafeBrowserCachePathError(`无法创建浏览器数据目录：${dataDir}`);
    }
  }
  const target = join(browserDir, 'preference.json');
  const existing = await lstat(target).catch((error: unknown) => {
    if (isMissingPathError(error)) return null;
    throw error;
  });
  if (existing !== null && (existing.isSymbolicLink() || !existing.isFile())) {
    throw new UnsafeBrowserCachePathError(`浏览器偏好配置不是普通文件：${target}`);
  }
  const temp = join(
    browserDir,
    `.preference-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.tmp`,
  );
  try {
    await writeFile(temp, `${JSON.stringify({ preference })}\n`, { mode: 0o600, flag: 'wx' });
    await rename(temp, target);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
}

/**
 * The local (no-Docker) browser runtime: discovery, isolated user-data dirs, the launch seam and
 * the desktop window controller. All the non-Docker concerns (tools, auth-wall, storage state,
 * Live View, route guard) stay in the reused provider.
 */
export class LocalBrowserRuntime {
  private readonly options: LocalBrowserRuntimeOptions;
  private readonly userData: BrowserUserDataManager;
  private readonly launchPersistent: LaunchPersistentContextFn;

  constructor(options: LocalBrowserRuntimeOptions) {
    this.options = options;
    this.userData = options.userDataManager ?? new BrowserUserDataManager({ dataDir: options.dataDir });
    this.launchPersistent =
      options.launchPersistentContext ??
      ((userDataDir, launchOptions) => chromium.launchPersistentContext(userDataDir, launchOptions));
  }

  private resolveOptions(): ResolveBrowserOptions {
    return {
      ...this.options.discovery,
      ...(this.options.executablePath === undefined ? {} : { explicitPath: this.options.executablePath }),
      ...(this.options.preferChannel === undefined ? {} : { preferChannel: this.options.preferChannel }),
      ...(this.options.platform === undefined ? {} : { platform: this.options.platform }),
    };
  }

  /** Resolve which browser to launch: explicit path > App Paths > standard paths > channel. */
  async resolveBrowser(): Promise<ResolvedBrowser> {
    return resolveBrowserLaunch(this.resolveOptions());
  }

  private getVersionProbe(): (executablePath: string) => Promise<string | null> {
    const options = this.resolveOptions();
    const platform = this.options.platform ?? osPlatform();
    if (platform === 'win32') {
      const readFileVersion = options.readFileVersion ?? defaultReadWindowsFileVersion;
      return (executablePath) => readFileVersion(executablePath).catch(() => null);
    }
    const probeVersion = options.probeVersion ?? defaultProbeVersion;
    return (executablePath) => probeVersion(executablePath).catch(() => null);
  }

  /**
   * Ordered launch targets: explicit path, then every installed candidate (standard paths +
   * Windows App Paths), then Playwright channel targets (preferred first, then the other) so a
   * failed Chrome launch still tries Edge. CfT is appended only by `autoDownloadFallback`.
   */
  private async launchTargets(
    getVersion: (executablePath: string) => Promise<string | null>,
  ): Promise<LaunchTarget[]> {
    const options = this.resolveOptions();
    const minMajor = options.minMajor ?? MIN_SUPPORTED_BROWSER_MAJOR;
    const exists = options.exists ?? defaultExists;
    const targets: LaunchTarget[] = [];
    const explicit = options.explicitPath?.trim();
    if (explicit !== undefined && explicit !== '') {
      // An explicit path is authoritative: do not silently substitute another browser.
      if (await exists(explicit)) {
        const version = await getVersion(explicit);
        const major = version === null ? null : Number(version.split('.')[0]);
        targets.push({
          source: 'explicit',
          channel: channelForPath(explicit),
          executablePath: explicit,
          ...(version === null ? {} : { version }),
          tooOld: major !== null && Number.isInteger(major) && major < minMajor,
          versionUnknown: version === null,
        });
      }
      return targets;
    }
    const systemTargets = await collectInstalledCandidates(options, getVersion, minMajor);
    const preference = await this.getBrowserPreference().catch(() => 'auto' as const);
    const managedExecutable = await this.selectInstalledManagedBrowser().catch(() => null);
    const managedTarget: LaunchTarget | null =
      managedExecutable === null
        ? null
        : {
            source: 'managed-cft',
            channel: channelForPath(managedExecutable),
            executablePath: managedExecutable,
            tooOld: false,
            versionUnknown: false,
          };
    if (preference === 'managed') {
      if (managedTarget !== null) targets.push(managedTarget);
      targets.push(...systemTargets);
    } else {
      // `auto` and `system` both prefer the system browser first, then fall back to the
      // verified installed managed CfT when the system browser is missing or fails to launch.
      targets.push(...systemTargets);
      if (managedTarget !== null) targets.push(managedTarget);
    }
    const preferChannel = this.options.preferChannel ?? 'auto';
    const channels: LocalBrowserChannel[] =
      preferChannel === 'msedge' ? ['msedge', 'chrome'] : ['chrome', 'msedge'];
    for (const channel of channels) {
      targets.push({ source: 'channel', channel, tooOld: false, versionUnknown: false });
    }
    return targets;
  }

  /**
   * Explicit user-confirmed managed-browser install (backend seam only, no UI). Downloads — or
   * returns an already-installed, hash-verified — pinned CfT with cancellation and progress; it is
   * never auto-invoked (Issue #183 R1 11/15/16).
   */
  async installManagedBrowser(
    options: { signal?: AbortSignal; onProgress?: (progress: DesktopDownloadProgress) => void } = {},
  ): Promise<CftDownloadResult> {
    const platform = cftPlatformFor(this.options.platform ?? process.platform, process.arch);
    const version = this.options.cftVersion ?? CFT_VERSION;
    if (platform === null) {
      return {
        ok: false,
        code: 'UNSUPPORTED_PLATFORM',
        version,
        reason: '当前平台不支持自动下载 Chrome for Testing',
      };
    }
    return downloadChromeForTesting({
      version,
      platform,
      dataDir: this.options.dataDir,
      ...(this.options.cftSha256 === undefined ? {} : { expectedSha256: this.options.cftSha256 }),
      ...(this.options.download ?? {}),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      ...(options.onProgress === undefined ? {} : { onProgress: options.onProgress }),
      ...(this.options.log === undefined ? {} : { log: this.options.log }),
    });
  }

  /**
   * Verify a resolved browser really exists and has a probed version >= the supported minimum.
   * In particular an unverified Playwright `channel` candidate never reports available.
   */
  async verifyBrowserResolution(resolved: ResolvedBrowser): Promise<ResolvedBrowser> {
    if (!resolved.available) return resolved;
    const minMajor = resolved.minSupportedVersion ?? MIN_SUPPORTED_BROWSER_MAJOR;
    const executable = resolved.executablePath?.trim();
    if (resolved.source === 'channel' || executable === undefined || executable === '') {
      return {
        available: false,
        ...(resolved.channel === undefined ? {} : { channel: resolved.channel }),
        source: resolved.source,
        code: 'browser_missing',
        canDownloadCfT: true,
        downloadAvailable: true,
        minSupportedVersion: minMajor,
        reason: '未检测到可验证的系统浏览器（Chrome / Edge），请安装或下载托管组件',
      };
    }
    const exists = this.resolveOptions().exists ?? defaultExists;
    let fileExists = false;
    try {
      fileExists = await exists(executable);
    } catch {
      fileExists = false;
    }
    if (!fileExists) {
      return {
        available: false,
        ...(resolved.channel === undefined ? {} : { channel: resolved.channel }),
        source: resolved.source,
        executablePath: executable,
        code: 'browser_missing',
        canDownloadCfT: true,
        downloadAvailable: true,
        minSupportedVersion: minMajor,
        reason: '浏览器可执行文件不存在，无法验证可用性',
      };
    }
    const version = await this.getVersionProbe()(executable);
    if (version === null) {
      return {
        available: false,
        ...(resolved.channel === undefined ? {} : { channel: resolved.channel }),
        source: resolved.source,
        executablePath: executable,
        code: 'browser_missing',
        canDownloadCfT: true,
        downloadAvailable: true,
        minSupportedVersion: minMajor,
        versionUnknown: true,
        reason: '无法验证浏览器版本，未将其视为可用',
      };
    }
    const major = Number(version.split('.')[0]);
    if (Number.isInteger(major) && major < minMajor) {
      return {
        available: false,
        ...(resolved.channel === undefined ? {} : { channel: resolved.channel }),
        source: resolved.source,
        executablePath: executable,
        version,
        detectedVersion: version,
        minSupportedVersion: minMajor,
        code: 'browser_outdated',
        canDownloadCfT: true,
        downloadAvailable: true,
        tooOld: true,
        reason: `当前浏览器版本过低（${version}），至少需要 ${minMajor}`,
      };
    }
    return {
      ...resolved,
      available: true,
      version,
      detectedVersion: resolved.detectedVersion ?? version,
      executablePath: executable,
      minSupportedVersion: minMajor,
    };
  }

  /** Force a fresh, verified system-browser discovery (no cache). */
  async detectBrowser(): Promise<ResolvedBrowser> {
    const resolved = await this.resolveBrowser();
    return this.verifyBrowserResolution(resolved);
  }

  async getBrowserPreference(): Promise<BrowserPreference> {
    return readBrowserPreference(this.options.dataDir);
  }

  async setBrowserPreference(preference: BrowserPreference): Promise<void> {
    await writeBrowserPreference(this.options.dataDir, preference);
  }

  /** Byte usage of the managed CfT cache and the downloads scratch directory. */
  async cacheUsage(): Promise<{ cacheBytes: number; downloadDirBytes: number }> {
    const [cacheDir, downloadsDir] = await Promise.all([
      resolveSafeDirectoryPath(this.options.dataDir, ['browser', 'chrome-for-testing']),
      resolveSafeDirectoryPath(this.options.dataDir, ['browser', 'downloads']),
    ]);
    const [cacheBytes, downloadDirBytes] = await Promise.all([
      cacheDir === null ? Promise.resolve(0) : measureDirectoryBytes(cacheDir),
      downloadsDir === null ? Promise.resolve(0) : measureDirectoryBytes(downloadsDir),
    ]);
    return { cacheBytes, downloadDirBytes };
  }

  /** Clear downloads scratch (and optionally the managed CfT tree). */
  async clearManagedBrowserCache(
    options: Omit<ClearManagedBrowserCacheOptions, 'dataDir'> = {},
  ): Promise<ClearManagedBrowserCacheResult> {
    return clearManagedBrowserCache({
      dataDir: this.options.dataDir,
      ...options,
    });
  }

  /** Return an already-installed, marker-validated CfT executable (no network), or `null`. */
  async selectInstalledManagedBrowser(): Promise<string | null> {
    const platform = cftPlatformFor(this.options.platform ?? process.platform, process.arch);
    if (platform === null) return null;
    return findInstalledCftExecutable({
      dataDir: this.options.dataDir,
      platform,
      ...(this.options.cftVersion === undefined ? {} : { version: this.options.cftVersion }),
      ...(this.options.cftSha256 === undefined ? {} : { expectedSha256: this.options.cftSha256 }),
    });
  }

  private async launchTarget(
    request: LocalBrowserLaunchRequest,
    target: LaunchTarget,
  ): Promise<LocalBrowserLaunchResult> {
    const minMajor = this.options.discovery?.minMajor ?? MIN_SUPPORTED_BROWSER_MAJOR;
    const lock = await this.userData.acquire(request.sessionId);
    // `launchPersistentContext` does NOT accept `storageState` (Playwright 1.55 silently drops
    // it), so do not pass it here — the four channels are restored into the persistent context
    // after launch by the provider before the first navigation (Issue #183 R1 03).
    const baseOptions = buildContextOptions(request.viewport, undefined, request.deviceProfile);
    const launchOptions = {
      ...baseOptions,
      headless: false,
      args: ['--start-minimized', '--no-first-run', '--no-default-browser-check'],
      ...(target.executablePath === undefined
        ? { channel: target.channel }
        : { executablePath: target.executablePath }),
    } as Parameters<typeof chromium.launchPersistentContext>[1];
    let context: BrowserContext;
    try {
      context = await this.launchPersistent(lock.dir, launchOptions);
    } catch (error) {
      // Release the isolated dir so the next candidate launches with a clean profile.
      await lock.release();
      throw error;
    }
    try {
      await seedSessionStorage(context, request.initialState, request.allowedDomains);
      const browser = context.browser();
      if (browser === null) throw new Error('启动的浏览器上下文没有关联 Browser 实例');
      // A version-less Playwright `channel` launch is the only path whose major we never saw during
      // discovery. Read the REAL `browser.version()` before delivery and reject if too old or
      // unverifiable; the outer loop then closes it and continues to the next candidate (R1 11).
      if (target.source === 'channel') {
        let versionText: string | null = null;
        try {
          versionText = browser.version();
        } catch {
          versionText = null;
        }
        const major = versionText === null ? null : Number(versionText.split('.')[0]);
        const known = versionText !== null && versionText !== '' && Number.isInteger(major);
        if (!known || (major !== null && major < minMajor)) {
          // Close the just-launched browser immediately before trying the next candidate.
          await browser.close().catch(() => undefined);
          throw new ChannelBrowserRejectedError(
            target.channel,
            known && major !== null && major < minMajor ? 'outdated' : 'unverified',
            versionText,
          );
        }
      }
      const page = context.pages()[0] ?? (await context.newPage());
      // Pass the provider's foreground-page resolver and change callback straight through so the
      // window controller can return to the operator's real tab and report tab switches
      // (Issue #183 R4 09). Dropping them here breaks both directions of the contract.
      const realWindow = await createLocalWindowController({
        context,
        page,
        ...(request.getActivePage === undefined ? {} : { getActivePage: request.getActivePage }),
        ...(request.onActivePageChange === undefined
          ? {}
          : { onActivePageChange: request.onActivePageChange }),
      });
      // macOS ignores --start-minimized; enforce it via CDP, READ BACK the real state (retry once)
      // and degrade window control to `unavailable/minimize_unsupported` if it cannot be minimized
      // — never falsely report `minimized` nor silently deliver a foreground window (R1 12).
      const guarded = createMinimizeGuardedWindow(realWindow, this.options.log);
      const minimized = await guarded.ensureMinimized();
      if (minimized.available === false) {
        this.options.log?.(
          `[local-browser] 无法最小化窗口，窗口控制已降级：${minimized.reason ?? 'unknown'}`,
        );
      }
      const launchResult: LocalBrowserLaunchResult & {
        ensureMinimized: () => Promise<BrowserWindowState>;
      } = {
        browser,
        context,
        page,
        providerSessionRef: lock.dir,
        window: guarded.window,
        // Exposed so the first-navigation confirmation hook can re-check/retry minimization.
        ensureMinimized: guarded.ensureMinimized,
        cleanup: async () => {
          await browser.close().catch(() => undefined);
          await lock.release();
        },
      };
      return launchResult;
    } catch (error) {
      await context.close().catch(() => undefined);
      await lock.release();
      throw error;
    }
  }

  /** Build the `LocalBrowserLauncherSeam` consumed by the provider. */
  createLauncher(): LocalBrowserLauncherSeam {
    return {
      launch: async (request: LocalBrowserLaunchRequest): Promise<LocalBrowserLaunchResult> => {
        const getVersion = this.getVersionProbe();
        const targets = await this.launchTargets(getVersion);
        let lastError: unknown;
        let channelRejection: ChannelBrowserRejectedError | null = null;
        const minMajor = this.options.discovery?.minMajor ?? MIN_SUPPORTED_BROWSER_MAJOR;
        for (const target of targets) {
          // Skip BOTH a confirmed-outdated AND a version-unknown executable candidate: a version we
          // cannot read is not assumed compatible, exactly like `tooOld` (Issue #183 R1 11). Channel
          // targets have no pre-launch version and are still attempted; their REAL version is checked
          // after launch in `launchTarget`.
          if (target.tooOld || target.versionUnknown) continue;
          try {
            return await this.launchTarget(request, target);
          } catch (error) {
            lastError = error;
            if (error instanceof ChannelBrowserRejectedError) channelRejection = error;
            this.options.log?.(
              `[local-browser] 候选启动失败 ${target.executablePath ?? target.channel}: ${
                error instanceof Error ? error.message : String(error)
              }`,
            );
          }
        }
        // Only an explicit opt-in reaches CfT; the launcher never silently downloads.
        if (this.options.autoDownloadFallback === true) {
          const download = await this.installManagedBrowser();
          if (download.ok && download.executablePath !== undefined) {
            return await this.launchTarget(request, {
              source: 'channel',
              channel: 'chrome',
              executablePath: download.executablePath,
              tooOld: false,
              versionUnknown: false,
            });
          }
          lastError = new Error(`独立浏览器下载失败：${download.reason ?? download.code}`);
        }
        const diagnostic = await this.resolveBrowser();
        // Prefer the structured diagnostic from a rejected channel launch (outdated/unverifiable),
        // otherwise fall back to the resolver, otherwise turn an "available" channel into a
        // downloadable diagnostic (Issue #183 R1 11).
        let structured: ResolvedBrowser;
        if (channelRejection !== null) {
          const outdated = channelRejection.kind === 'outdated';
          structured = {
            available: false,
            channel: channelRejection.channel,
            source: 'channel',
            minSupportedVersion: minMajor,
            ...(channelRejection.version === null
              ? {}
              : { version: channelRejection.version, detectedVersion: channelRejection.version }),
            ...(outdated ? { tooOld: true } : { versionUnknown: true }),
            code: outdated ? 'browser_outdated' : 'browser_missing',
            canDownloadCfT: true,
            downloadAvailable: true,
            reason: outdated
              ? `系统浏览器版本过旧（Playwright channel ${channelRejection.channel} 实际 ${channelRejection.version ?? '未知'}，需要 Chrome/Edge ${String(minMajor)}+），无法可靠地由自动化协议驱动`
              : `无法核实 Playwright channel ${channelRejection.channel} 的版本信息，无法确认其兼容性（需要 ${String(minMajor)}+）`,
          };
        } else if (diagnostic.available === false) {
          structured = diagnostic;
        } else {
          structured = {
            ...diagnostic,
            available: false,
            code: 'browser_missing',
            canDownloadCfT: true,
            downloadAvailable: true,
            reason: diagnostic.reason ?? '未找到可启动的本地浏览器（Chrome / Edge）',
          };
        }
        throw new BrowserUnavailableError(structured, lastError);
      },
      // Only reclaim orphaned local user-data dirs; never touch Docker (Issue #183 R1 01).
      reapOrphans: async () => (await this.userData.cleanupOrphans()).length,
    };
  }
}

export interface CreateLocalBrowserProviderOptions extends Omit<SelfhostBrowserProviderOptions, 'localLauncher'> {
  runtime: LocalBrowserRuntime;
}

/**
 * Build a self-hosted browser provider backed by a local, isolated, headed browser instead of a
 * Docker container (Issue #183). Reuses every provider concern; only the launch/transport differs.
 */
export function createLocalBrowserProvider(
  options: CreateLocalBrowserProviderOptions,
): SelfhostBrowserProvider {
  const { runtime, ...providerOptions } = options;
  return createSelfhostBrowserProvider({
    ...providerOptions,
    localLauncher: runtime.createLauncher(),
  });
}
