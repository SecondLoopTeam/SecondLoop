import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Repository root, derived from this file's location.
 *
 * The server is started both from the repo root (dev) and from inside a container
 * (prod), so any default path resolved against `process.cwd()` would point somewhere
 * different in each. Two levels up from `src/` is the app directory, three is the repo.
 */
const APP_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const REPO_ROOT = resolve(APP_DIR, '../..');
import { EGRESS_DEFAULT_RELAY_PORT } from '@secondloop/adapters-selfhost';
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

export interface BrowserLimits {
  memoryMb: number;
  cpus: number;
  pidsLimit: number;
  /** `/dev/shm` size in MiB for the browser container. */
  shmSizeMb: number;
}

/**
 * Reserved Wave 1 module sections. Wave 0 only carries them through config and factories; the
 * default factories still build the existing Inngest / Docker / Docker-browser implementations.
 */
export interface SchedulerModuleConfig {
  /** `inngest` (default). A local scheduler adapter is reserved for Wave 1. */
  adapter?: string;
  options?: Record<string, unknown>;
}

export interface SandboxModuleConfig {
  /** `docker` (default). A local-process sandbox adapter is reserved for Wave 1. */
  adapter?: string;
  options?: Record<string, unknown>;
}

export interface BrowserModuleConfig {
  /** `docker` (default). A desktop-window browser adapter is reserved for Wave 1. */
  adapter?: string;
  options?: Record<string, unknown>;
}

export interface DeploymentModulesConfig {
  scheduler?: SchedulerModuleConfig;
  sandbox?: SandboxModuleConfig;
  browser?: BrowserModuleConfig;
}

/** Desktop-only runtime metadata. Docker `loadConfig()` leaves this undefined. */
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
  /**
   * Explicit listen host. Docker `loadConfig()` leaves this undefined so the existing Node
   * default bind is unchanged; desktop configs set `127.0.0.1`.
   */
  host?: string;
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
  /** Docker network for sandbox jobs. Empty keeps the engine default (bridge). */
  sandboxNetwork: string;
  /** Docker Engine socket the sandbox adapter talks to. */
  dockerSocketPath: string;
  /** Browser runtime image tag (built from apps/browser-image). */
  browserImage: string;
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
  /** Browser container resource limits (env-configurable; defaults unchanged). */
  browserLimits: BrowserLimits;
  /** Dedicated Docker network the browser container lives on (isolates it from Skill sandboxes). */
  browserNetwork: string;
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
   * Port the control-plane egress relay listens on (Issue #57 M3a).
   *
   * The browser container dials it at `host.docker.internal:<port>`; nothing else does. Kept
   * off the default set of infrastructure ports so a deployment can move it.
   */
  egressRelayPort: number;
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
  /**
   * Browser container presentation mode (`SECONDLOOP_BROWSER_MODE`: `headless` | `headful`).
   *
   * `headful` (default, Issue #57 UX R1 P1-3) presents the window on the image's Xvfb display;
   * `headless` runs Chrome with `--headless=new`. The workspace setting
   * `headfulModeAck` overrides this per new session. Only these two closed values are accepted —
   * the value is projected into the container env and must never be an arbitrary flag carrier.
   */
  browserMode: 'headless' | 'headful';
  /**
   * Extra addresses the egress relay may bind (`SECONDLOOP_EGRESS_RELAY_BIND`, comma-separated).
   * Undefined keeps the default: loopback (plus the Linux Docker bridge on Linux). The wildcard
   * `0.0.0.0` / `::` is refused at load time.
   */
  egressRelayBind?: string[];
}

export function loadConfig(): ServerConfig {
  const publicBaseUrl = process.env.SECONDLOOP_PUBLIC_BASE_URL ?? 'http://host.docker.internal:3000';
  // Where *this process* reaches itself. Distinct from `publicBaseUrl` on purpose: that one is
  // the address a sandbox container uses, and `host.docker.internal` resolves only inside a
  // container. Reusing it for calls the control plane makes to itself sent every sandbox
  // callback to an unresolvable name, so the callback silently never arrived and its node
  // reported `running` until the budget ran out.
  //
  // The port is taken from `publicBaseUrl` so the two can never drift apart when the dev
  // runner moves the stack off its default port: the container address and the loopback
  // address must reach the same listener.
  // Defaults to loopback on the same port the server listens on; `SECONDLOOP_CONTROL_BASE_URL`
  // overrides it for a deployment that reaches itself through a proxy.
  const port = optionalNumber('SECONDLOOP_PORT', 3000);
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
  const egressTunnelDirRaw = optionalString('SECONDLOOP_EGRESS_TUNNEL_DIR');
  const egressTunnelBinXray = optionalString('SECONDLOOP_EGRESS_TUNNEL_BIN_XRAY');
  const egressTunnelBinHysteria = optionalString('SECONDLOOP_EGRESS_TUNNEL_BIN_HYSTERIA');
  const rawBrowserMode = (process.env.SECONDLOOP_BROWSER_MODE ?? 'headful').trim().toLowerCase();
  if (rawBrowserMode !== 'headless' && rawBrowserMode !== 'headful') {
    throw new Error(
      `SECONDLOOP_BROWSER_MODE 只能是 headless 或 headful，当前为 ${JSON.stringify(process.env.SECONDLOOP_BROWSER_MODE)}`,
    );
  }
  const rawEgressRelayBind = (process.env.SECONDLOOP_EGRESS_RELAY_BIND ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry !== '');
  for (const address of rawEgressRelayBind) {
    if (address === '0.0.0.0' || address === '::' || address === '::0' || address === '*') {
      throw new Error(
        `SECONDLOOP_EGRESS_RELAY_BIND 不允许绑定通配地址 ${JSON.stringify(address)}`,
      );
    }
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
    publicBaseUrl,
    controlBaseUrl,
    signingSecret: required('SECONDLOOP_SIGNING_KEY'),
    sandboxImage: process.env.SECONDLOOP_SANDBOX_IMAGE ?? 'secondloop-sandbox:dev',
    sandboxLimits: {
      memoryMb: optionalNumber('SECONDLOOP_SANDBOX_MEMORY_MB', 1024),
      cpus: optionalNumber('SECONDLOOP_SANDBOX_CPUS', 1),
      pidsLimit: optionalNumber('SECONDLOOP_SANDBOX_PIDS_LIMIT', 256),
    },
    inngest: {
      baseUrl: process.env.SECONDLOOP_INNGEST_BASE_URL ?? 'http://127.0.0.1:8288',
      appId: process.env.SECONDLOOP_INNGEST_APP_ID ?? 'secondloop',
      eventKey: required('SECONDLOOP_EVENT_KEY'),
      signingKey: required('SECONDLOOP_SIGNING_KEY'),
      // Where Inngest reaches this app's function endpoint.
      //
      // Not `publicBaseUrl`: that one is the origin a *sandbox container* uses, and the
      // two are not the same address. Inngest runs in its own container, so a
      // `localhost` value makes it call itself ("connection refused" against its own
      // 127.0.0.1) while the event still looks delivered.
      serveUrl:
        process.env.SECONDLOOP_INNGEST_SERVE_URL ?? new URL('/inngest', publicBaseUrl).href,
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
    sandboxNetwork: process.env.SECONDLOOP_SANDBOX_NETWORK ?? '',
    dockerSocketPath: process.env.SECONDLOOP_DOCKER_SOCKET ?? '/var/run/docker.sock',
    browserImage: process.env.SECONDLOOP_BROWSER_IMAGE ?? 'secondloop-browser-image:dev',
    browserMaxConcurrency,
    browserLimits: {
      // Headful Chrome 159 + Xvfb + SwiftShader on a heavy SPA (douyin home -> /jingxuan
      // redirect, account profile, video detail, back) peaked at the old 1 GiB cap and the
      // kernel OOM-killed the renderer (`container oom`, `memory.peak=1073741824`), which
      // Playwright then reported as `Target crashed`. 2048 leaves headroom for that flow.
      memoryMb: optionalNumber('SECONDLOOP_BROWSER_MEMORY_MB', 2048),
      cpus: optionalNumber('SECONDLOOP_BROWSER_CPUS', 1),
      // Issue #57 switched the browser image to Chrome for Testing 159 in headful mode
      // (Xvfb + crashpad + GPU/SwiftShader + network/storage/audio services). That baseline
      // is ~185 tasks before any page loads and ~260-280 with a heavy page (douyin) plus a
      // second tab/screenshot; 256 left no headroom, so renderer forks failed with EAGAIN
      // (`Zygote could not fork`) and Playwright reported `Target crashed`. 1024 restores
      // the headroom Chromium needs without changing any product capability.
      pidsLimit: optionalNumber('SECONDLOOP_BROWSER_PIDS_LIMIT', 1024),
      shmSizeMb: optionalNumber('SECONDLOOP_BROWSER_SHM_SIZE_MB', 512),
    },
    // A dedicated network keeps the browser off the Skill sandbox's network. Empty falls back
    // to the engine default (bridge), which is fine for a single-operator dev box but shared
    // with sandbox containers — production should leave this set so the two never touch.
    browserNetwork: process.env.SECONDLOOP_BROWSER_NETWORK ?? 'secondloop-browser-net',
    proxyTokenTtlSec: optionalNumber('SECONDLOOP_PROXY_TOKEN_TTL_SEC', 3600),
    egressRelayPort: optionalNumber('SECONDLOOP_EGRESS_RELAY_PORT', EGRESS_DEFAULT_RELAY_PORT),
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
    ...(rawEgressRelayBind.length === 0 ? {} : { egressRelayBind: rawEgressRelayBind }),
  };
}
