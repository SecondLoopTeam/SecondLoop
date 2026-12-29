import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Repository root, derived from this file's location.
 *
 * The server is started both from the repo root (dev) and from a bundled dist layout, so
 * any default path resolved against `process.cwd()` would point somewhere different in each.
 * Two levels up from `src/` is the app directory, three is the repo.
 */
const APP_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const REPO_ROOT = resolve(APP_DIR, '../..');
import type { SelfhostConfig } from '@secondloop/adapters-selfhost';

/**
 * How long a run may sit `queued` before the history endpoint closes it out as failed.
 *
 * Independent of any step execution ceiling (Issue #30 removed the active wall-clock): this
 * only cleans up a trigger that never reached the executor, so a run cannot stay "queued"
 * forever.
 */
export const STALLED_QUEUED_RUN_TIMEOUT_SEC = 3600;

/**
 * Default lifetime of a stored site device-trust state, in days (Issue #57 M5).
 *
 * Seven days balances "the site's slider stops appearing" against "a stale device fingerprint is
 * still presented". A workspace may override it with `SECONDLOOP_BROWSER_DEVICE_TRUST_TTL_DAYS`.
 */
export const DEFAULT_DEVICE_TRUST_TTL_DAYS = 7;

/**
 * Environment resolution, done once at startup.
 *
 * Every adapter takes a config slice rather than reading `process.env` itself, so a
 * misconfigured deployment fails here with a named variable instead of mid-run with a
 * 401 that looks like a bug in the workflow engine.
 */

function required(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === '') {
    throw new Error(`missing required environment variable ${name}`);
  }
  return value;
}

function optionalNumber(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) {
    throw new Error(`environment variable ${name} must be a number, got ${JSON.stringify(raw)}`);
  }
  return parsed;
}

function optionalString(name: string): string | undefined {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return undefined;
  return raw.trim();
}

/** Default emulated desktop screen when `SECONDLOOP_BROWSER_SCREEN` is unset (Issue #57 M6B). */
export const DEFAULT_BROWSER_SCREEN = { width: 1920, height: 1080 } as const;
/** Default emulated locale when `SECONDLOOP_BROWSER_LOCALE` is unset. */
export const DEFAULT_BROWSER_LOCALE = 'zh-CN';
/** Default emulated IANA timezone when `SECONDLOOP_BROWSER_TIMEZONE` is unset. */
export const DEFAULT_BROWSER_TIMEZONE = 'Asia/Shanghai';
/** Inclusive screen bounds accepted from `SECONDLOOP_BROWSER_SCREEN`. */
export const BROWSER_SCREEN_MIN = { width: 800, height: 600 } as const;
export const BROWSER_SCREEN_MAX = { width: 4096, height: 2160 } as const;
const BROWSER_LOCALE_PATTERN = /^[a-z]{2}(-[A-Z]{2})?$/u;

function parseBrowserScreen(raw: string | undefined): { width: number; height: number } {
  if (raw === undefined || raw.trim() === '') return { ...DEFAULT_BROWSER_SCREEN };
  const match = /^(\d{1,4})[xX](\d{1,4})$/u.exec(raw.trim());
  if (match === null) {
    throw new Error(
      `SECONDLOOP_BROWSER_SCREEN 必须是「宽x高」格式（如 1920x1080），当前为 ${JSON.stringify(raw)}`,
    );
  }
  const width = Number(match[1]);
  const height = Number(match[2]);
  if (
    width < BROWSER_SCREEN_MIN.width ||
    width > BROWSER_SCREEN_MAX.width ||
    height < BROWSER_SCREEN_MIN.height ||
    height > BROWSER_SCREEN_MAX.height
  ) {
    throw new Error(
      `SECONDLOOP_BROWSER_SCREEN 超出允许范围 800x600 ~ 4096x2160，当前为 ${JSON.stringify(raw)}`,
    );
  }
  return { width, height };
}

function parseBrowserLocale(raw: string | undefined): string {
  const value = raw === undefined ? DEFAULT_BROWSER_LOCALE : raw.trim();
  if (!BROWSER_LOCALE_PATTERN.test(value)) {
    throw new Error(
      `SECONDLOOP_BROWSER_LOCALE 必须是形如 zh-CN 的语言标签（两位小写语言 + 可选两位大写地区），当前为 ${JSON.stringify(raw)}`,
    );
  }
  return value;
}

function parseBrowserTimezone(raw: string | undefined): string {
  const value = raw === undefined || raw.trim() === '' ? DEFAULT_BROWSER_TIMEZONE : raw.trim();
  try {
    new Intl.DateTimeFormat(undefined, { timeZone: value });
  } catch {
    throw new Error(
      `SECONDLOOP_BROWSER_TIMEZONE 不是有效的 IANA 时区，当前为 ${JSON.stringify(raw)}`,
    );
  }
  return value;
}

/** Reserved module sections (scheduler / sandbox / browser). */
export interface SchedulerModuleConfig {
  /** Defaults to `local` (in-process durable runtime). */
  adapter?: string;
  options?: Record<string, unknown>;
}

export interface SandboxModuleConfig {
  /** Defaults to `local-process`. */
  adapter?: string;
  options?: Record<string, unknown>;
}

export interface BrowserModuleConfig {
  /** Defaults to `local`. */
  adapter?: string;
  options?: Record<string, unknown>;
}

export interface DeploymentModulesConfig {
  scheduler?: SchedulerModuleConfig;
  sandbox?: SandboxModuleConfig;
  browser?: BrowserModuleConfig;
}

/** Desktop-only runtime metadata. Plain `loadConfig()` leaves this undefined. */
export interface DesktopRuntimeConfig {
  dataDir: string;
  /** Requested port from the desktop config builder (0 means an ephemeral OS-assigned bind). */
  requestedPort: number;
  /** Actual port assigned after the HTTP server binds (filled in by the server bootstrap). */
  actualPort?: number;
  /** Absolute path of the persisted root key (`<dataDir>/secret.key`). */
  secretKeyPath: string;
  /** Apply pending SQL migrations when `createDependencies` opens the embedded database. */
  autoMigrate: boolean;
  /** Optional explicit migration directory (needed when the server runs from a bundle). */
  migrationsDir?: string;
  /** Reserved module sections (scheduler / sandbox / browser). */
  modules: DeploymentModulesConfig;
}

export interface ServerConfig extends SelfhostConfig {
  /** Port the HTTP server listens on. */
  port: number;
  /** Explicit listen host; desktop configs set `127.0.0.1`. */
  host?: string;
  /**
   * Writable application data directory, independent of the Electron desktop runtime.
   * `loadConfig()` always supplies a controlled default; desktop configs set it explicitly.
   */
  dataDir: string;
  /** Writable directory reserved for local browser runtime state (profiles/user-data). */
  browserDataDir: string;
  /** Optional reserved module sections (scheduler / sandbox / browser). */
  modules?: DeploymentModulesConfig;
  /** Present only for desktop configs; used by CORS tightening and embedded-DB auto-migrate. */
  desktop?: DesktopRuntimeConfig;
  /** Origin this process uses to reach *itself*; never a sandbox-facing address. */
  controlBaseUrl: string;
  /** Directory holding `skill://<name>` packages. */
  skillsRoot: string;
  /** Built workbench assets to serve at `/`. */
  webRoot: string;
  /** Model the image channel sends; its endpoint and key are the `llm` slice's. */
  imageModel: string;
  /**
   * Issue #183: desktop local browser (no Docker). When `modules.browser.adapter === 'local'`
   * these select the system browser; an unavailable/too-old browser offers a CfT download
   * rather than silently downloading it (`browserAutoDownload` defaults to false).
   */
  browserExecutablePath?: string;
  preferBrowser?: 'chrome' | 'msedge' | 'auto';
  browserAutoDownload?: boolean;
  browserCftVersion?: string;
  /** Global concurrent browser-session ceiling (1..8). */
  browserMaxConcurrency: number;
  /** Lifetime of one sandbox job's model-proxy token (fallback when no active job is found). */
  proxyTokenTtlSec: number;
  /**
   * Device-trust state lifetime for `device.<domain>` profiles (Issue #57 M5).
   *
   * Derived from `SECONDLOOP_BROWSER_DEVICE_TRUST_TTL_DAYS` (default 7). It is the freshness
   * bound on a remembered site trust: a stale credential is re-earned rather than reused, which
   * is the difference between "the slider stopped appearing" and "we keep presenting a fingerprint
   * the site may already distrust".
   */
  browserDeviceTrustTtlSec: number;
  /**
   * Directory the optional non-GPL sidecar binaries live under (Issue #57 M3b-2).
   *
   * Defaults to `<storageRoot>/egress-tunnels`; `SECONDLOOP_EGRESS_TUNNEL_DIR` overrides it.
   * Nothing is bundled in the repo or the image: a binary arrives either from the operator
   * (`egressTunnelBinXray` / `egressTunnelBinHysteria`) or as a SHA-256-pinned download.
   */
  egressTunnelDir: string;
  /** `SECONDLOOP_EGRESS_TUNNEL_BIN_XRAY`: operator-supplied xray binary (vless/vmess/ss2022). */
  egressTunnelBinXray?: string;
  /** `SECONDLOOP_EGRESS_TUNNEL_BIN_HYSTERIA`: operator-supplied hysteria binary (hysteria2). */
  egressTunnelBinHysteria?: string;
  /** Emulated desktop screen (`SECONDLOOP_BROWSER_SCREEN`, default 1920x1080). */
  browserScreen: { width: number; height: number };
  /** Emulated browser locale (`SECONDLOOP_BROWSER_LOCALE`, default zh-CN). */
  browserLocale: string;
  /** Emulated IANA timezone (`SECONDLOOP_BROWSER_TIMEZONE`, default Asia/Shanghai). */
  browserTimezone: string;
  /** Browser presentation mode (`SECONDLOOP_BROWSER_MODE`: `headless` | `headful`). */
  browserMode: 'headless' | 'headful';
}

export function loadConfig(): ServerConfig {
  const port = optionalNumber('SECONDLOOP_PORT', 3000);
  const publicBaseUrl =
    process.env.SECONDLOOP_PUBLIC_BASE_URL ?? `http://127.0.0.1:${String(port)}`;
  // Where *this process* reaches itself; overridable for a deployment that reaches itself
  // through a proxy. The dev runner rewrites both URLs when the port is overridden.
  const controlBaseUrl =
    process.env.SECONDLOOP_CONTROL_BASE_URL ?? `http://127.0.0.1:${String(port)}`;
  const browserMaxConcurrency = optionalNumber('SECONDLOOP_BROWSER_MAX_CONCURRENCY', 2);
  if (
    !Number.isInteger(browserMaxConcurrency) ||
    browserMaxConcurrency < 1 ||
    browserMaxConcurrency > 8
  ) {
    throw new Error(
      `environment variable SECONDLOOP_BROWSER_MAX_CONCURRENCY must be an integer between 1 and 8, got ${JSON.stringify(process.env['SECONDLOOP_BROWSER_MAX_CONCURRENCY'])}`,
    );
  }
  const storageRoot = resolve(REPO_ROOT, process.env.SECONDLOOP_STORAGE_ROOT ?? '.secondloop/storage');
  const dataDirRaw = optionalString('SECONDLOOP_DATA_DIR');
  // P0-1: a data directory is just a writable path. It must NEVER imply Electron desktop
  // semantics (`config.desktop` / single-port loopback locking); only createDesktopConfig()
  // constructs `desktop`. Relative values resolve against the repo root like storageRoot.
  const explicitDataDir = dataDirRaw === undefined ? undefined : resolve(REPO_ROOT, dataDirRaw);
  const dataDir = explicitDataDir ?? join(storageRoot, 'local-runtime');
  const browserDataDir = explicitDataDir ?? join(storageRoot, 'browser-runtime');
  const egressTunnelDirRaw = optionalString('SECONDLOOP_EGRESS_TUNNEL_DIR');
  const egressTunnelBinXray = optionalString('SECONDLOOP_EGRESS_TUNNEL_BIN_XRAY');
  const egressTunnelBinHysteria = optionalString('SECONDLOOP_EGRESS_TUNNEL_BIN_HYSTERIA');
  const rawBrowserMode = (process.env.SECONDLOOP_BROWSER_MODE ?? 'headful').trim().toLowerCase();
  if (rawBrowserMode !== 'headless' && rawBrowserMode !== 'headful') {
    throw new Error(
      `SECONDLOOP_BROWSER_MODE 只能是 headless 或 headful，当前为 ${JSON.stringify(process.env.SECONDLOOP_BROWSER_MODE)}`,
    );
  }
  const browserMode: 'headless' | 'headful' = rawBrowserMode;
  const browserScreen = parseBrowserScreen(optionalString('SECONDLOOP_BROWSER_SCREEN'));
  const browserLocale = parseBrowserLocale(optionalString('SECONDLOOP_BROWSER_LOCALE'));
  const browserTimezone = parseBrowserTimezone(optionalString('SECONDLOOP_BROWSER_TIMEZONE'));
  return {
    databaseUrl: required('SECONDLOOP_DATABASE_URL'),
    workspaceId: process.env.SECONDLOOP_WORKSPACE_ID ?? 'workspace-selfhost',
    actorId: process.env.SECONDLOOP_ACTOR_ID ?? 'local-operator',
    workdirRoot: resolve(REPO_ROOT, process.env.SECONDLOOP_WORKDIR_ROOT ?? '.secondloop/workdirs'),
    storageRoot,
    dataDir,
    browserDataDir,
    publicBaseUrl,
    controlBaseUrl,
    signingSecret: required('SECONDLOOP_SIGNING_KEY'),
    sandboxLimits: {
      memoryMb: optionalNumber('SECONDLOOP_SANDBOX_MEMORY_MB', 1024),
      cpus: optionalNumber('SECONDLOOP_SANDBOX_CPUS', 1),
      pidsLimit: optionalNumber('SECONDLOOP_SANDBOX_PIDS_LIMIT', 256),
    },
    llm: {
      baseUrl: process.env.SECONDLOOP_LLM_BASE_URL ?? '',
      apiKey: process.env.SECONDLOOP_LLM_API_KEY ?? '',
      defaultModel: process.env.SECONDLOOP_LLM_MODEL ?? 'gpt-4o-mini',
    },
    signedUrlTtlSec: optionalNumber('SECONDLOOP_SIGNED_URL_TTL_SEC', 3600),
    port,
    skillsRoot: resolve(REPO_ROOT, process.env.SECONDLOOP_SKILLS_ROOT ?? 'skills'),
    webRoot: resolve(REPO_ROOT, process.env.SECONDLOOP_WEB_ROOT ?? 'apps/web-ui/dist'),
    imageModel: process.env.SECONDLOOP_IMAGE_MODEL ?? 'gpt-image-2',
    browserMaxConcurrency,
    proxyTokenTtlSec: optionalNumber('SECONDLOOP_PROXY_TOKEN_TTL_SEC', 3600),
    browserDeviceTrustTtlSec:
      optionalNumber('SECONDLOOP_BROWSER_DEVICE_TRUST_TTL_DAYS', DEFAULT_DEVICE_TRUST_TTL_DAYS) *
      24 *
      60 *
      60,
    egressTunnelDir:
      egressTunnelDirRaw === undefined ? resolve(storageRoot, 'egress-tunnels') : resolve(egressTunnelDirRaw),
    ...(egressTunnelBinXray === undefined ? {} : { egressTunnelBinXray }),
    ...(egressTunnelBinHysteria === undefined ? {} : { egressTunnelBinHysteria }),
    browserMode,
    browserScreen,
    browserLocale,
    browserTimezone,
  };
}
