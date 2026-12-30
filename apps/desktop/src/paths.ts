import { readFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Env override for the desktop user-data directory (development / E2E isolation only). */
export const DESKTOP_USER_DATA_DIR_ENV = 'SECONDLOOP_DESKTOP_USER_DATA_DIR';

/** Dev-runner-only opt-in to quit when the last window closes (never honored when packaged). */
export const DESKTOP_QUIT_ON_WINDOW_CLOSE_ENV = 'SECONDLOOP_DESKTOP_QUIT_ON_WINDOW_CLOSE';

export const FALLBACK_DESKTOP_APP_VERSION = '0.0.0';

export interface ResolveDesktopAppVersionOptions {
  isPackaged: boolean;
  /** Electron `app.getVersion()`; in unpackaged dev this often equals Electron's version. */
  runtimeAppVersion?: string;
  /** `process.versions.electron`, used to reject the host Electron version as appVersion. */
  electronVersion?: string;
  /** Electron `app.getAppPath()`; locates the shipped/dev desktop package.json. */
  appPath?: string;
  /** Explicit manifest candidate paths (tests / non-standard bundled layouts). */
  packageJsonPaths?: readonly string[];
}

export interface DesktopRuntimePaths {
  isPackaged: boolean;
  /** Repository root in development; absent when packaged. */
  repoRoot?: string;
  /** Electron `app.getAppPath()` (directory containing the app/asar). */
  appPath: string;
  /** Electron `process.resourcesPath`. */
  resourcesPath: string;
  /** Directory used for every writable piece of desktop state. */
  dataDir: string;
  /** Base userData path before applying the development env override. */
  userDataDir: string;
  prefsPath: string;
  logsDir: string;
  migrationsDir: string;
  webRoot: string;
  runnerEntryPath: string;
  serverBundlePath: string;
  preloadPath: string;
}

export interface ResolveDesktopRuntimePathsInput {
  isPackaged: boolean;
  appPath: string;
  resourcesPath: string;
  /** Typically `app.getPath('userData')`. */
  userDataDir: string;
  env?: Record<string, string | undefined>;
  /** Explicit repository root for development (tests / unusual launch layouts). */
  repoRoot?: string;
}

function deriveDevRepoRoot(appPath: string): string {
  const normalized = appPath.replace(/[\\/]+$/u, '');
  if (/[\\/]apps[\\/]desktop[\\/]dist$/u.test(normalized)) {
    return resolve(normalized, '..', '..', '..');
  }
  if (/[\\/]apps[\\/]desktop$/u.test(normalized)) {
    return resolve(normalized, '..', '..');
  }
  return normalized;
}

/**
 * Resolve every explicit path the desktop shell hands to the embedded control plane.
 *
 * Development paths are anchored to the repository root; packaged paths point at
 * `process.resourcesPath` for bundled migrations / web assets / sandbox harness. All mutable
 * state lives under `dataDir`, which may be redirected with `SECONDLOOP_DESKTOP_USER_DATA_DIR`.
 *
 * Packaged layout (electron-builder `extraResources`): `<resourcesPath>/server.js` is the
 * bundled control-plane ESM entry, and its bare imports (`hono`, `@electric-sql/pglite`,
 * `drizzle-orm`, `@napi-rs/canvas`, ...) are resolved by Node from the sibling
 * `<resourcesPath>/node_modules/` directory by walking up from `server.js` — never from the
 * repository tree or the app.asar module graph. Read-only resource paths therefore never
 * depend on `dataDir`; only prefs/logs/data are mutable.
 */
export function resolveDesktopRuntimePaths(
  input: ResolveDesktopRuntimePathsInput,
): DesktopRuntimePaths {
  const env = input.env ?? {};
  const rawOverride = env[DESKTOP_USER_DATA_DIR_ENV];
  const override =
    rawOverride !== undefined && rawOverride.trim() !== '' ? resolve(rawOverride.trim()) : undefined;
  const baseUserDataDir = resolve(input.userDataDir);
  const dataDir = override ?? baseUserDataDir;
  const appPath = resolve(input.appPath);
  const resourcesPath = resolve(input.resourcesPath);
  const manifestPaths = {
    dataDir,
    userDataDir: baseUserDataDir,
    prefsPath: join(dataDir, 'desktop-prefs.json'),
    logsDir: join(dataDir, 'logs'),
  };

  if (input.isPackaged) {
    // `server.js` lives at the root of `resourcesPath` next to `node_modules/`, so Node's
    // standard ESM package resolution finds every external runtime dependency there without
    // needing a repo checkout or an asar-bundled dependency tree.
    return {
      isPackaged: true,
      appPath,
      resourcesPath,
      ...manifestPaths,
      migrationsDir: join(resourcesPath, 'migrations'),
      webRoot: join(resourcesPath, 'web'),
      runnerEntryPath: join(resourcesPath, 'skill-runner', 'harness.js'),
      serverBundlePath: join(resourcesPath, 'server.js'),
      preloadPath: join(appPath, 'dist', 'preload.cjs'),
    };
  }

  const repoRoot = resolve(input.repoRoot ?? deriveDevRepoRoot(appPath));
  return {
    isPackaged: false,
    repoRoot,
    appPath,
    resourcesPath,
    ...manifestPaths,
    migrationsDir: join(repoRoot, 'packages', 'db', 'migrations'),
    webRoot: join(repoRoot, 'apps', 'web-ui', 'dist'),
    runnerEntryPath: join(repoRoot, 'packages', 'skill-runner', 'dist', 'harness.js'),
    serverBundlePath: join(repoRoot, 'apps', 'selfhost-server', 'dist', 'server.js'),
    preloadPath: join(repoRoot, 'apps', 'desktop', 'dist', 'preload.cjs'),
  };
}

function normalizeVersion(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

function desktopPackageJsonCandidates(
  options: ResolveDesktopAppVersionOptions,
): readonly string[] {
  if (options.packageJsonPaths !== undefined) {
    return [...new Set(options.packageJsonPaths.map((candidate) => resolve(candidate)))];
  }
  const candidates: string[] = [];
  const appPath = options.appPath?.trim();
  if (appPath !== undefined && appPath !== '') {
    const resolvedAppPath = resolve(appPath);
    candidates.push(join(resolvedAppPath, 'package.json'));
    if (basename(resolvedAppPath).toLowerCase() === 'dist') {
      candidates.push(resolve(resolvedAppPath, '..', 'package.json'));
    }
  }
  try {
    // Development: dist/main.js -> ../package.json; packaged asar: dist/paths.js ->
    // ../package.json inside app.asar (also supports src/*.ts under Vitest).
    const moduleDir = dirname(fileURLToPath(import.meta.url));
    candidates.push(resolve(moduleDir, '..', 'package.json'));
  } catch {
    // import.meta.url can be unavailable only in unusual bundling layouts.
  }
  return [...new Set(candidates)];
}

function readDesktopPackageVersion(paths: readonly string[]): string | undefined {
  for (const manifestPath of paths) {
    try {
      const parsed: unknown = JSON.parse(readFileSync(manifestPath, 'utf8'));
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) continue;
      const version = normalizeVersion((parsed as { version?: unknown }).version);
      if (version !== undefined) return version;
    } catch {
      // Missing/unreadable/invalid manifests fall through to safer candidates/fallback.
    }
  }
  return undefined;
}

/**
 * Resolve the real SecondLoop app version instead of Electron's host version.
 *
 * Unpackaged Electron reports `app.getVersion() === process.versions.electron`
 * (e.g. 39.8.10), so development prefers the desktop package.json manifest.
 * Packaged builds use `app.getVersion()` when it differs from Electron's version,
 * otherwise the bundled package.json manifest. The Electron runtime version must never be
 * reported as the SecondLoop application version.
 */
export function resolveDesktopAppVersion(options: ResolveDesktopAppVersionOptions): string {
  const runtimeAppVersion = normalizeVersion(options.runtimeAppVersion);
  const electronVersion = normalizeVersion(options.electronVersion ?? process.versions.electron);
  const safeRuntimeVersion =
    runtimeAppVersion !== undefined &&
    (electronVersion === undefined || runtimeAppVersion !== electronVersion)
      ? runtimeAppVersion
      : undefined;
  const manifestVersion = readDesktopPackageVersion(desktopPackageJsonCandidates(options));

  if (!options.isPackaged) {
    return manifestVersion ?? FALLBACK_DESKTOP_APP_VERSION;
  }
  return safeRuntimeVersion ?? manifestVersion ?? FALLBACK_DESKTOP_APP_VERSION;
}

/**
 * Whether closing the last window should quit the app. Non-macOS platforms always quit as
 * before; macOS keeps its menu-bar/tray behavior in packaged builds even if the dev-runner
 * env var was inherited by the environment.
 */
export function shouldQuitOnWindowClose({
  platform = process.platform,
  isPackaged,
  env = process.env,
}: {
  platform?: NodeJS.Platform;
  isPackaged: boolean;
  env?: Record<string, string | undefined>;
}): boolean {
  if (platform !== 'darwin') return true;
  return !isPackaged && env[DESKTOP_QUIT_ON_WINDOW_CLOSE_ENV] === '1';
}

/** Human-friendly OS label used by support diagnostics and the management drawer. */
export function formatOsLabel(
  platform: string = process.platform,
  arch: string = process.arch,
): string {
  if (platform === 'darwin') {
    if (arch === 'arm64') return 'macOS Apple Silicon';
    if (arch === 'x64') return 'macOS Intel';
    return `macOS ${arch}`;
  }
  if (platform === 'win32') {
    const windowsArch = arch === 'ia32' ? 'x86' : arch;
    return `Windows ${windowsArch}`;
  }
  if (platform === 'linux') {
    return `Linux ${arch}`;
  }
  const pretty = platform.charAt(0).toUpperCase() + platform.slice(1);
  return `${pretty} ${arch}`;
}
