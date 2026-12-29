import {
  createLocalBrowserProvider,
  createSelfhostBrowserProvider,
  LocalBrowserRuntime,
  type SelfhostBrowserProvider,
  type SelfhostBrowserProviderOptions,
} from '@secondloop/adapters-selfhost';
import type { DesktopDownloadProgress } from '@secondloop/core';
import type { RepositoryDb } from '@secondloop/db';
import type { ServerConfig } from '../config.js';

/**
 * Browser provider factory. Default returns the existing Docker-backed browser provider with
 * the options assembled by `createDependencies` (zero behaviour change). Issue #183 adds an
 * `adapter: 'local'` branch that reuses the same provider through the local launcher seam, so a
 * desktop install runs an isolated headed local Chromium/Chrome/Edge instead of a container.
 * `docker` stays the default so `#187`'s existing container tests keep their behaviour.
 */
export interface BrowserFactoryContext {
  config: ServerConfig;
  db: RepositoryDb;
  options: SelfhostBrowserProviderOptions;
}

export type BrowserFactory = (context: BrowserFactoryContext) => SelfhostBrowserProvider;

/** Build the local runtime from config. Shared by the provider factory and the install seam. */
function buildLocalRuntime(config: ServerConfig): LocalBrowserRuntime {
  const dataDir = config.desktop?.dataDir;
  if (dataDir === undefined) {
    throw new Error('browser adapter "local" requires config.desktop.dataDir');
  }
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
  const adapter = config.modules?.browser?.adapter;
  if (adapter === 'local') {
    return createLocalBrowserProvider({ ...options, runtime: buildLocalRuntime(config) });
  }
  if (adapter !== undefined && adapter !== 'docker') {
    throw new Error(
      `browser adapter ${JSON.stringify(adapter)} is not available in Wave 1 (supported: docker, local)`,
    );
  }
  return createSelfhostBrowserProvider(options);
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
