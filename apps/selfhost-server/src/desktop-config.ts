import { join, resolve } from 'node:path';
import {
  EGRESS_DEFAULT_RELAY_PORT,
  loadOrCreateSecretKey,
} from '@secondloop/adapters-selfhost';
import {
  BROWSER_SCREEN_MAX,
  BROWSER_SCREEN_MIN,
  DEFAULT_BROWSER_LOCALE,
  DEFAULT_BROWSER_TIMEZONE,
  DEFAULT_DEVICE_TRUST_TTL_DAYS,
  type BrowserLimits,
  type DeploymentModulesConfig,
  type DesktopRuntimeConfig,
  type ServerConfig,
} from './config.js';
import type { InngestConfig, LlmConfig } from '@secondloop/adapters-selfhost';

/**
 * Desktop-mode configuration builder (Wave 0).
 *
 * Unlike the Docker `loadConfig()`, this path never reads `process.env` and never resolves
 * assets relative to the repository. Every mutable location is explicit (or defaults under the
 * supplied `dataDir`), the root secret is loaded/created through `secret-key-store`, and the
 * listen host is locked to `127.0.0.1`. The server can therefore start from an Electron main
 * process with `app.getPath('userData')` and no `.env`, no `REPO_ROOT`, and no ambient
 * developer configuration.
 */

export interface DesktopConfigOptions {
  /** Writable user-data directory; holds the key, storage, workdirs and default DB. */
  dataDir: string;
  storageRoot?: string;
  workdirRoot?: string;
  skillsRoot?: string;
  webRoot?: string;
  /** Locked to loopback; any other value is rejected. Default `127.0.0.1`. */
  host?: '127.0.0.1';
  /** `0` (default) asks the OS for an ephemeral loopback port at listen time; positive used verbatim. */
  port?: number;
  /** Explicit migrations directory for bundled/desktop installs; defaults to the repo path. */
  migrationsDir?: string;
  workspaceId?: string;
  actorId?: string;
  /** Explicit legacy root secret to import into `<dataDir>/secret.key`. */
  importSecretKey?: string;
  /** Alias for `importSecretKey`; explicit legacy root secret. */
  signingSecret?: string;
  /** Reserved Wave 1 module sections (scheduler / sandbox / browser). */
  modules?: DeploymentModulesConfig;
  databaseUrl?: string;
  publicBaseUrl?: string;
  controlBaseUrl?: string;
  llm?: Partial<LlmConfig>;
  imageModel?: string;
  sandboxImage?: string;
  sandboxLimits?: Partial<{ memoryMb: number; cpus: number; pidsLimit: number }>;
  sandboxNetwork?: string;
  dockerSocketPath?: string;
  browserImage?: string;
  browserMaxConcurrency?: number;
  browserLimits?: Partial<BrowserLimits>;
  browserNetwork?: string;
  browserMode?: 'headless' | 'headful';
  /** Issue #183: local (no-Docker) browser selection. */
  browserExecutablePath?: string;
  preferBrowser?: 'chrome' | 'msedge' | 'auto';
  browserAutoDownload?: boolean;
  browserCftVersion?: string;
  browserScreen?: { width: number; height: number };
  browserLocale?: string;
  browserTimezone?: string;
  proxyTokenTtlSec?: number;
  signedUrlTtlSec?: number;
  egressRelayPort?: number;
  egressTunnelDir?: string;
  /** Defaults to `pglite:<dataDir>/database`; a `postgres://` URL is also accepted. */
  desktopAutoMigrate?: boolean;
  inngest?: Partial<InngestConfig>;
}

export interface DesktopServerConfig extends ServerConfig {
  host: '127.0.0.1';
  desktop: DesktopRuntimeConfig;
}

const LOOPBACK_HOST = '127.0.0.1' as const;
const DEFAULT_BROWSER_SCREEN_DESKTOP = { width: 1920, height: 1080 } as const;
const BROWSER_LOCALE_PATTERN = /^[a-z]{2}(-[A-Z]{2})?$/u;

function isAllowedBrowserScreen(screen: { width: number; height: number }): boolean {
  return (
    Number.isInteger(screen.width) &&
    Number.isInteger(screen.height) &&
    screen.width >= BROWSER_SCREEN_MIN.width &&
    screen.width <= BROWSER_SCREEN_MAX.width &&
    screen.height >= BROWSER_SCREEN_MIN.height &&
    screen.height <= BROWSER_SCREEN_MAX.height
  );
}

function requirePositiveInteger(value: number, label: string, min = 1, max = 65535): number {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${label} must be an integer between ${String(min)} and ${String(max)}`);
  }
  return value;
}

export async function createDesktopConfig(
  options: DesktopConfigOptions,
): Promise<DesktopServerConfig> {
  if (options.host !== undefined && options.host !== LOOPBACK_HOST) {
    throw new Error(`desktop mode must bind ${LOOPBACK_HOST}, got ${JSON.stringify(options.host)}`);
  }
  if (options.dataDir.trim() === '') {
    throw new Error('desktop dataDir must be a non-empty path');
  }
  const dataDir = resolve(options.dataDir);
  const storageRoot = resolve(options.storageRoot ?? join(dataDir, 'storage'));
  const workdirRoot = resolve(options.workdirRoot ?? join(dataDir, 'workdirs'));
  const skillsRoot = resolve(options.skillsRoot ?? join(dataDir, 'skills'));
  const webRoot = resolve(options.webRoot ?? join(dataDir, 'web'));

  const requestedPort = options.port ?? 0;
  if (!Number.isInteger(requestedPort) || requestedPort < 0 || requestedPort > 65535) {
    throw new Error(`desktop port must be an integer between 0 and 65535, got ${String(requestedPort)}`);
  }
  // Never probe-then-release a port here: the server binds 127.0.0.1:0 and rewrites the
  // `:0` URLs from the actual listener address before dependencies are constructed.
  const port = requestedPort;

  const browserMaxConcurrency = requirePositiveInteger(
    options.browserMaxConcurrency ?? 2,
    'browserMaxConcurrency',
    1,
    8,
  );
  const browserScreen = options.browserScreen ?? { ...DEFAULT_BROWSER_SCREEN_DESKTOP };
  if (!isAllowedBrowserScreen(browserScreen)) {
    throw new Error(`desktop browserScreen is out of range: ${JSON.stringify(browserScreen)}`);
  }
  const browserLocale = options.browserLocale ?? DEFAULT_BROWSER_LOCALE;
  if (!BROWSER_LOCALE_PATTERN.test(browserLocale)) {
    throw new Error(`desktop browserLocale is invalid: ${JSON.stringify(browserLocale)}`);
  }
  const browserTimezone = options.browserTimezone ?? DEFAULT_BROWSER_TIMEZONE;
  try {
    new Intl.DateTimeFormat(undefined, { timeZone: browserTimezone });
  } catch {
    throw new Error(`desktop browserTimezone is invalid: ${JSON.stringify(browserTimezone)}`);
  }

  const importKey = options.importSecretKey ?? options.signingSecret;
  const rootSecret = loadOrCreateSecretKey({
    dataDir,
    ...(importKey === undefined ? {} : { importKey }),
  });
  const signingSecret = rootSecret.secret;

  const modules: DeploymentModulesConfig = {
    scheduler: { adapter: 'local', ...options.modules?.scheduler },
    // Desktop runs skills as a child of the control plane: no Docker daemon is assumed.
    sandbox: { adapter: 'local-process', ...options.modules?.sandbox },
    browser: { adapter: 'docker', ...options.modules?.browser },
  };

  const databaseUrl = options.databaseUrl ?? `pglite:${join(dataDir, 'database')}`;
  const publicBaseUrl = options.publicBaseUrl ?? `http://${LOOPBACK_HOST}:${String(port)}`;
  const controlBaseUrl = options.controlBaseUrl ?? `http://${LOOPBACK_HOST}:${String(port)}`;
  const inngest: InngestConfig = {
    baseUrl: options.inngest?.baseUrl ?? 'http://127.0.0.1:8288',
    appId: options.inngest?.appId ?? 'secondloop',
    eventKey: options.inngest?.eventKey ?? 'desktop-local-event-key',
    signingKey: options.inngest?.signingKey ?? signingSecret,
    serveUrl: options.inngest?.serveUrl ?? `http://${LOOPBACK_HOST}:${String(port)}/inngest`,
  };

  const desktop: DesktopRuntimeConfig = {
    dataDir,
    requestedPort,
    secretKeyPath: rootSecret.keyPath,
    autoMigrate: options.desktopAutoMigrate ?? true,
    ...(options.migrationsDir === undefined
      ? {}
      : { migrationsDir: resolve(options.migrationsDir) }),
    modules,
  };

  return {
    host: LOOPBACK_HOST,
    port,
    desktop,
    modules,
    databaseUrl,
    workspaceId: options.workspaceId ?? 'workspace-selfhost',
    actorId: options.actorId ?? 'local-operator',
    workdirRoot,
    storageRoot,
    publicBaseUrl,
    controlBaseUrl,
    signingSecret,
    sandboxImage: options.sandboxImage ?? 'secondloop-sandbox:dev',
    sandboxLimits: {
      memoryMb: options.sandboxLimits?.memoryMb ?? 1024,
      cpus: options.sandboxLimits?.cpus ?? 1,
      pidsLimit: options.sandboxLimits?.pidsLimit ?? 256,
    },
    inngest,
    llm: {
      baseUrl: options.llm?.baseUrl ?? '',
      apiKey: options.llm?.apiKey ?? '',
      defaultModel: options.llm?.defaultModel ?? 'gpt-4o-mini',
    },
    signedUrlTtlSec: options.signedUrlTtlSec ?? 3600,
    skillsRoot,
    webRoot,
    imageModel: options.imageModel ?? 'gpt-image-2',
    sandboxNetwork: options.sandboxNetwork ?? '',
    // A desktop install must never discover a host daemon from ambient defaults; callers can
    // opt into Docker explicitly. Wave 1 swaps in the local sandbox/browser factories instead.
    dockerSocketPath: options.dockerSocketPath ?? join(dataDir, 'docker.sock'),
    browserImage: options.browserImage ?? 'secondloop-browser-image:dev',
    ...(options.browserExecutablePath === undefined
      ? {}
      : { browserExecutablePath: resolve(options.browserExecutablePath) }),
    ...(options.preferBrowser === undefined ? {} : { preferBrowser: options.preferBrowser }),
    ...(options.browserAutoDownload === undefined
      ? {}
      : { browserAutoDownload: options.browserAutoDownload }),
    ...(options.browserCftVersion === undefined
      ? {}
      : { browserCftVersion: options.browserCftVersion }),
    browserMaxConcurrency,
    browserLimits: {
      memoryMb: options.browserLimits?.memoryMb ?? 2048,
      cpus: options.browserLimits?.cpus ?? 1,
      pidsLimit: options.browserLimits?.pidsLimit ?? 1024,
      shmSizeMb: options.browserLimits?.shmSizeMb ?? 512,
    },
    browserNetwork: options.browserNetwork ?? 'secondloop-browser-net',
    proxyTokenTtlSec: options.proxyTokenTtlSec ?? 3600,
    browserDeviceTrustTtlSec: DEFAULT_DEVICE_TRUST_TTL_DAYS * 24 * 60 * 60,
    egressRelayPort: options.egressRelayPort ?? EGRESS_DEFAULT_RELAY_PORT,
    egressTunnelDir: resolve(options.egressTunnelDir ?? join(storageRoot, 'egress-tunnels')),
    browserMode: options.browserMode ?? 'headful',
    browserScreen: { ...browserScreen },
    browserLocale,
    browserTimezone,
  };
}
