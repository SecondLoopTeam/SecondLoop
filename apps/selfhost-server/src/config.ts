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

export interface ServerConfig extends SelfhostConfig {
  /** Port the HTTP server listens on. */
  port: number;
  /** Directory holding `skill://<name>` packages. */
  skillsRoot: string;
  /** Built workbench assets to serve at `/`. */
  webRoot: string;
  /** Upstream key the image tool is allowed to reach through the proxy. */
  imageModel: string;
  /** Magpie image MCP URL; the only channel that actually draws for this deployment. */
  imageEndpoint: string;
  /** Docker network for sandbox jobs. Empty keeps the engine default (bridge). */
  sandboxNetwork: string;
  /** Docker Engine socket the sandbox adapter talks to. */
  dockerSocketPath: string;
  /** Lifetime of one sandbox job's model-proxy token. */
  proxyTokenTtlSec: number;
}

export function loadConfig(): ServerConfig {
  const publicBaseUrl = process.env.SECONDLOOP_PUBLIC_BASE_URL ?? 'http://host.docker.internal:3000';

  return {
    databaseUrl: required('SECONDLOOP_DATABASE_URL'),
    workspaceId: process.env.SECONDLOOP_WORKSPACE_ID ?? 'workspace-selfhost',
    actorId: process.env.SECONDLOOP_ACTOR_ID ?? 'local-operator',
    workdirRoot: resolve(REPO_ROOT, process.env.SECONDLOOP_WORKDIR_ROOT ?? '.secondloop/workdirs'),
    storageRoot: resolve(REPO_ROOT, process.env.SECONDLOOP_STORAGE_ROOT ?? '.secondloop/storage'),
    publicBaseUrl,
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
      baseUrl: required('SECONDLOOP_LLM_BASE_URL'),
      apiKey: required('SECONDLOOP_LLM_API_KEY'),
      defaultModel: process.env.SECONDLOOP_LLM_MODEL ?? 'gpt-4o-mini',
    },
    signedUrlTtlSec: optionalNumber('SECONDLOOP_SIGNED_URL_TTL_SEC', 3600),
    port: optionalNumber('SECONDLOOP_PORT', 3000),
    skillsRoot: resolve(REPO_ROOT, process.env.SECONDLOOP_SKILLS_ROOT ?? 'skills'),
    webRoot: resolve(REPO_ROOT, process.env.SECONDLOOP_WEB_ROOT ?? 'apps/web-ui/dist'),
    imageModel: process.env.SECONDLOOP_IMAGE_MODEL ?? 'gpt-image-2',
    imageEndpoint:
      process.env.SECONDLOOP_IMAGE_ENDPOINT ?? 'https://hub.logiconsole.com/mcp/magpie/image',
    sandboxNetwork: process.env.SECONDLOOP_SANDBOX_NETWORK ?? '',
    dockerSocketPath: process.env.SECONDLOOP_DOCKER_SOCKET ?? '/var/run/docker.sock',
    proxyTokenTtlSec: optionalNumber('SECONDLOOP_PROXY_TOKEN_TTL_SEC', 3600),
  };
}
