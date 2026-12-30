import {
  createLocalBrowserProvider,
  LocalBrowserRuntime,
  type SelfhostBrowserProvider,
  type SelfhostBrowserProviderOptions,
} from '@secondloop/adapters-selfhost';
import type { DesktopDownloadProgress } from '@secondloop/core';
import type { RepositoryDb } from '@secondloop/db';
import type { ServerConfig } from '../config.js';

/**
 * Browser provider factory. The only supported adapter is `local` (also the default): the
 * provider launches an isolated local Chromium/Chrome/Edge through the local launcher seam.
 */
export interface BrowserFactoryContext {
  config: ServerConfig;
  db: RepositoryDb;
  options: Omit<SelfhostBrowserProviderOptions, 'localLauncher'>;
}

export type BrowserFactory = (context: BrowserFactoryContext) => SelfhostBrowserProvider;

/** Build the local runtime from config. Shared by the provider factory and the install seam. */
function buildLocalRuntime(config: ServerConfig): LocalBrowserRuntime {
  const dataDir = config.desktop?.dataDir ?? config.browserDataDir ?? config.dataDir;
  return new LocalBrowserRuntime({
    dataDir,
    ...(config.browserExecutablePath === undefined
      ? {}
      : { executablePath: config.browserExecutablePath }),
    ...(config.preferBrowser === undefined ? {} : { preferChannel: config.preferBrowser }),
    autoDownloadFallback: config.browserAutoDownload === true,
    ...(config.browserCftVersion === undefined ? {} : { cftVersion: config.browserCftVersion }),
  });
}

export const defaultBrowserFactory: BrowserFactory = ({ config, options }) => {
  const adapter = config.modules?.browser?.adapter ?? 'local';
  if (adapter !== 'local') {
    throw new Error(
      `browser adapter ${JSON.stringify(adapter)} is not supported (supported: local)`,
    );
  }
  return createLocalBrowserProvider({ ...options, runtime: buildLocalRuntime(config) });
};

/**
 * Explicit, user-confirmed managed-browser install seam (Issue #183 R1 11). No UI is added in this
 * ticket: this is the backend entry a confirmed user action calls, wiring `signal`/`onProgress`
 * straight into the pinned, hash-verified CfT downloader. Returns the same structured result as
 * the downloader (a cache hit returns without touching the network).
 */
export type ManagedBrowserInstallResult = Awaited<
  ReturnType<LocalBrowserRuntime['installManagedBrowser']>
>;

export function installManagedBrowser(
  context: Pick<BrowserFactoryContext, 'config'>,
  options: { signal?: AbortSignal; onProgress?: (progress: DesktopDownloadProgress) => void } = {},
): Promise<ManagedBrowserInstallResult> {
  return buildLocalRuntime(context.config).installManagedBrowser(options);
}

/** Select an already-installed, marker-validated CfT executable (no network) or `null`. */
export function selectInstalledManagedBrowser(
  context: Pick<BrowserFactoryContext, 'config'>,
): Promise<string | null> {
  return buildLocalRuntime(context.config).selectInstalledManagedBrowser();
}


/** Force fresh system-browser discovery through the configured local runtime. */
export function detectBrowser(
  context: Pick<BrowserFactoryContext, 'config'>,
): Promise<ManagedBrowserDetection> {
  return buildLocalRuntime(context.config).detectBrowser();
}

/** Resolve the launchable system browser (same semantics as {@link detectBrowser}). */
export function resolveBrowser(
  context: Pick<BrowserFactoryContext, 'config'>,
): Promise<ManagedBrowserDetection> {
  return buildLocalRuntime(context.config).resolveBrowser();
}

/** Verify a resolved browser really exists and reports a supported version. */
export function verifyBrowser(
  context: Pick<BrowserFactoryContext, 'config'>,
  resolved: ManagedBrowserDetection,
): Promise<ManagedBrowserDetection> {
  return buildLocalRuntime(context.config).verifyBrowserResolution(resolved);
}

export type BrowserPreference = 'auto' | 'system' | 'managed';

export const BROWSER_PREFERENCES: readonly BrowserPreference[] = ['auto', 'system', 'managed'];

export function isBrowserPreference(value: unknown): value is BrowserPreference {
  return (
    typeof value === 'string' &&
    (BROWSER_PREFERENCES as readonly string[]).includes(value)
  );
}

/** Read the persisted system/managed/auto preference (`auto` when absent/corrupt). */
export function getBrowserPreference(
  context: Pick<BrowserFactoryContext, 'config'>,
): Promise<BrowserPreference> {
  return buildLocalRuntime(context.config).getBrowserPreference();
}

/** Persist the system/managed/auto engine preference atomically. */
export function setBrowserPreference(
  context: Pick<BrowserFactoryContext, 'config'>,
  preference: BrowserPreference,
): Promise<void> {
  return buildLocalRuntime(context.config).setBrowserPreference(preference);
}

/** Byte usage of the managed CfT cache and the download scratch directory. */
export function getManagedBrowserCacheUsage(
  context: Pick<BrowserFactoryContext, 'config'>,
): Promise<ManagedBrowserCacheUsage> {
  return buildLocalRuntime(context.config).cacheUsage();
}

/** Clear download leftovers (and optionally the managed CfT install tree). */
export function clearManagedBrowserCache(
  context: Pick<BrowserFactoryContext, 'config'>,
  options: Omit<ManagedBrowserCacheClearOptions, 'dataDir'> = {},
): Promise<ManagedBrowserCacheClearResult> {
  return buildLocalRuntime(context.config).clearManagedBrowserCache(options);
}

export type ManagedBrowserDetection = Awaited<
  ReturnType<LocalBrowserRuntime['resolveBrowser']>
>;
export type ManagedBrowserCacheUsage = Awaited<
  ReturnType<LocalBrowserRuntime['cacheUsage']>
>;
export type ManagedBrowserCacheClearOptions = Parameters<
  LocalBrowserRuntime['clearManagedBrowserCache']
>[0];
export type ManagedBrowserCacheClearResult = Awaited<
  ReturnType<LocalBrowserRuntime['clearManagedBrowserCache']>
>;
