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
import type { SelfhostConfig } from '@secondloop/adapters-selfhost';
import { DEFAULT_STEP_ACTIVE_WALLCLOCK_SEC, STEP_MAX_ACTIVE_WALLCLOCK_SEC_ENV } from '@secondloop/core';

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

function defaultActiveWallclockSec(): number {
  const raw = process.env[STEP_MAX_ACTIVE_WALLCLOCK_SEC_ENV];
  if (raw !== undefined && raw !== '') {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return DEFAULT_STEP_ACTIVE_WALLCLOCK_SEC;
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

export interface ServerConfig extends SelfhostConfig {
  /** Port the HTTP server listens on. */
  port: number;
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
  /** Global concurrent browser-session ceiling. */
  browserMaxConcurrency: number;
  /** Dedicated Docker network the browser container lives on (isolates it from Skill sandboxes). */
  browserNetwork: string;
  /** How long a `browser_login` checkpoint waits for a human before releasing the container. */
  browserHumanLoginWaitSec: number;
  /** Lifetime of one sandbox job's model-proxy token. */
  proxyTokenTtlSec: number;
  /** Fallback per-node timeout; a step's own budget wins when it declares one. */
  nodeTimeoutSec: number;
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

  return {
    databaseUrl: required('SECONDLOOP_DATABASE_URL'),
    workspaceId: process.env.SECONDLOOP_WORKSPACE_ID ?? 'workspace-selfhost',
    actorId: process.env.SECONDLOOP_ACTOR_ID ?? 'local-operator',
    workdirRoot: resolve(REPO_ROOT, process.env.SECONDLOOP_WORKDIR_ROOT ?? '.secondloop/workdirs'),
    storageRoot: resolve(REPO_ROOT, process.env.SECONDLOOP_STORAGE_ROOT ?? '.secondloop/storage'),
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
    browserMaxConcurrency: optionalNumber('SECONDLOOP_BROWSER_MAX_CONCURRENCY', 2),
    // A dedicated network keeps the browser off the Skill sandbox's network. Empty falls back
    // to the engine default (bridge), which is fine for a single-operator dev box but shared
    // with sandbox containers — production should leave this set so the two never touch.
    browserNetwork: process.env.SECONDLOOP_BROWSER_NETWORK ?? 'secondloop-browser-net',
    // The window a `browser_login` checkpoint waits for a person. Used as the gateway's wait
    // and echoed to the canvas as `waitTimeoutSec`/`deadlineAt` so the drawer's countdown
    // matches the backend's real deadline instead of a hard-coded guess.
    browserHumanLoginWaitSec: optionalNumber('SECONDLOOP_BROWSER_HUMAN_LOGIN_WAIT_SEC', 300),
    proxyTokenTtlSec: optionalNumber('SECONDLOOP_PROXY_TOKEN_TTL_SEC', 3600),
    // How long one node may run before it is treated as timed out. A step can override it
    // with its own budget; this is the fallback for steps that declare none (default 900s
    // active wall-clock, aligned with `DEFAULT_STEP_ACTIVE_WALLCLOCK_SEC`).
    nodeTimeoutSec: optionalNumber('SECONDLOOP_NODE_TIMEOUT_SEC', defaultActiveWallclockSec()),
  };
}
