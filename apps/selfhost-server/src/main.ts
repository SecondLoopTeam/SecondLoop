import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import { readFile } from 'node:fs/promises';
import type { Server as HttpServer } from 'node:http';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { loadConfig, type ServerConfig } from './config.js';
import {
  createDependencies,
  type DependencyFactories,
  type Dependencies,
} from './deps.js';
import { abortRunById, createApiRoutes } from './routes.js';
import { createBuildRoutes } from './build-routes.js';
import { createStepEditRoutes } from './step-edit-routes.js';
import { createInteractionCardRoutes } from './interaction-card-routes.js';
import { recoverStaleStepEditTasks } from './step-edit-recovery.js';
import { createModelRoutes } from './model-routes.js';
import { registerMcpRoutes } from './mcp-routes.js';
import { registerMcpGatewayRoutes } from './mcp-gateway-routes.js';
import { createBrowserRoutes } from './browser-routes.js';
import { createDesktopRoutes } from './desktop-routes.js';
import type {
  MigrationChannelScope,
  MigrationChannelStatus,
  MigrationClipboardSecretImportRequest,
  MigrationClipboardSecretImportResult,
  MigrationEvent,
  MigrationStartResult,
} from '@secondloop/core';
import { SecretBlindImportError } from '@secondloop/adapters-selfhost';
import { importSecretFromClipboardText } from '@secondloop/adapters-selfhost';
import {
  MigrationChannelClosedError,
  createMigrationChannel,
  type MigrationChannel,
} from './migration-channel.js';
import { buildMigrationGuide } from './migration-guide.js';
import { createMigrationRoutes } from './migration-routes.js';
import { createRunFunction } from './run-function.js';
import { createSkillEvolveFunction } from './skill-evolve-function.js';
import { createSkillTrialDeadlineFunction } from './skill-trial-deadline-function.js';

const EXTENSION_KEYS = ['scheduler', 'sandbox', 'browser'] as const;

export interface ControlPlaneRouteContext {
  config: ServerConfig;
  deps: Dependencies;
  /** Actual bound port (resolved after `listen`, including when the requested port was 0). */
  getPort(): number;
  /** `http://<bound-host>:<actual-port>` convenience for extension routes/hooks. */
  getOrigin(): string;
}

export interface ControlPlaneExtensionGroup {
  startup?: ReadonlyArray<(context: ControlPlaneRouteContext) => void | Promise<void>>;
  shutdown?: ReadonlyArray<(context: ControlPlaneRouteContext) => void | Promise<void>>;
  mountRoutes?: ReadonlyArray<
    (app: Hono, context: ControlPlaneRouteContext) => void | Promise<void>
  >;
}

/**
 * Three independent extension groups reserved for Wave 1 (scheduler / sandbox / browser).
 * Every hook/mount point defaults to an empty list, so the Wave 0 control plane behaves
 * exactly as before.
 */
export interface ControlPlaneExtensions {
  scheduler?: ControlPlaneExtensionGroup;
  sandbox?: ControlPlaneExtensionGroup;
  browser?: ControlPlaneExtensionGroup;
}

export function isLoopbackBindHost(host: string | undefined): boolean {
  if (host === undefined || host.trim() === '') return false;
  const normalized = host.trim().toLowerCase();
  return (
    normalized === '127.0.0.1' ||
    normalized === 'localhost' ||
    normalized === '::1' ||
    normalized === '[::1]'
  );
}

/**
 * True only for an HTTP origin on a loopback hostname using the exact actual bound port.
 * Credentials are never paired with a reflected arbitrary Origin in desktop/loopback mode.
 */
export function isLoopbackOriginAllowed(origin: string, actualPort: number): boolean {
  if (!Number.isInteger(actualPort) || actualPort <= 0 || actualPort > 65535) return false;
  // Exact string match only: localhost, IPv6 loopback, https, trailing paths, `null` and any
  // other port are all distinct origins and must not inherit the desktop origin's trust.
  return origin === originForHostPort('127.0.0.1', actualPort);
}

function resolveListenHostname(config: ServerConfig, requested?: string): string | undefined {
  const desktop = config.desktop !== undefined;
  if (desktop) {
    if (config.host !== undefined && config.host !== '127.0.0.1') {
      throw new Error(`desktop mode must bind 127.0.0.1, got ${JSON.stringify(config.host)}`);
    }
    if (requested !== undefined && requested !== '127.0.0.1') {
      throw new Error(`desktop mode must bind 127.0.0.1, got ${JSON.stringify(requested)}`);
    }
    return '127.0.0.1';
  }
  return requested ?? config.host;
}

function originForHostPort(host: string, port: number): string {
  const bracketed = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  return `http://${bracketed}:${String(port)}`;
}

/**
 * Build the control-plane Hono app without binding a socket. Exposed so integration tests can
 * exercise CORS/extension mount points and `main` stays a thin lifecycle wrapper.
 */
export async function createControlPlaneApp(
  config: ServerConfig,
  deps: Dependencies,
  options: {
    extensions?: ControlPlaneExtensions;
    getActualPort?: () => number;
    /** Effective listen hostname resolved by `startControlPlaneServer` (desktop stays locked). */
    hostname?: string;
    onMigrationEvent?: (event: MigrationEvent) => void;
    migrationChannel?: MigrationChannel;
  } = {},
): Promise<{
  app: Hono;
  browserRoutes: ReturnType<typeof createBrowserRoutes>;
  migrationChannel: MigrationChannel;
}> {
  const extensions = options.extensions ?? {};
  const getActualPort = options.getActualPort ?? (() => config.port);
  const runFunction = createRunFunction(deps);

  const app = new Hono();
  const effectiveHostname =
    config.desktop !== undefined ? '127.0.0.1' : (options.hostname ?? config.host);
  const loopbackMode = config.desktop !== undefined || isLoopbackBindHost(effectiveHostname);
  const migrationChannel =
    options.migrationChannel ??
    createMigrationChannel({
      port: () => getActualPort(),
      ...(options.onMigrationEvent === undefined
        ? {}
        : { onEvent: options.onMigrationEvent }),
      abortRun: (runId) => abortRunById(deps, runId),
    });

  // Issue #204: the loopback-only migration channel API. Mounted before the global loopback
  //Host/Origin guards so wrong Host/Origin on `/api/migration/*` gets its own structured
  // JSON error shape; the migration router enforces the same exact-host/origin/token rules.
  if (loopbackMode) {
    app.route(
      '/api/migration',
      createMigrationRoutes(deps, migrationChannel, { getPort: () => getActualPort() }),
    );
  } else {
    app.all('/api/migration', (c) =>
      c.json({ code: 'not_found', error: 'not_found' }, 404),
    );
    app.all('/api/migration/*', (c) =>
      c.json({ code: 'not_found', error: 'not_found' }, 404),
    );
  }

  if (loopbackMode) {
    // DNS-rebinding guard: every route (HTML shell, token injection, storage and API) only
    // accepts the exact loopback Host header for the actual bound port. A false Host is
    // rejected before any handler can return HTML or API data.
    app.use('*', async (c, next) => {
      const expectedHost = `127.0.0.1:${String(getActualPort())}`;
      if (c.req.header('host') !== expectedHost) {
        return new Response(JSON.stringify({ error: 'forbidden_host' }), {
          status: 403,
          headers: { 'content-type': 'application/json; charset=UTF-8', vary: 'Origin' },
        });
      }
      await next();
    });
    // Desktop / loopback deployments only accept their own exact origin on the actual bound
    // port. This runs globally (`*`), not just under `/api/*`, so the SPA shell/token
    // injection, static assets and extension routes reject a foreign Origin before any
    // handler runs. Attach `Vary: Origin` to every response, including denials, so shared
    // caches cannot mix allowed and denied variants.
    app.use('*', async (c, next) => {
      const origin = c.req.header('origin');
      const expectedOrigin = originForHostPort('127.0.0.1', getActualPort());
      if (origin !== undefined && origin !== expectedOrigin) {
        return new Response(JSON.stringify({ error: 'forbidden_origin' }), {
          status: 403,
          headers: { 'content-type': 'application/json; charset=UTF-8', vary: 'Origin' },
        });
      }
      if (c.req.method === 'OPTIONS') {
        const headers = new Headers({ Vary: 'Origin' });
        if (origin === expectedOrigin) {
          headers.set('Access-Control-Allow-Origin', expectedOrigin);
          headers.set('Access-Control-Allow-Credentials', 'true');
          headers.set('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
          headers.set('Access-Control-Allow-Headers', 'authorization, content-type');
        }
        return new Response(null, { status: 204, headers });
      }
      await next();
      c.header('Vary', 'Origin', { append: true });
      if (origin === expectedOrigin) {
        c.header('Access-Control-Allow-Origin', expectedOrigin);
        c.header('Access-Control-Allow-Credentials', 'true');
      }
    });
  } else {
    // Local dev: lone `pnpm dev` Vite on 5173
    // needs the reflected origin, and self-hosted has no cookie/browser session to steal.
    // The canvas is served from this origin, so CORS is only for the `pnpm dev` case where
    // the browser runs on Vite's port. Credentials are allowed but no wildcard: the
    // operator token is a bearer header, and `*` with credentials is rejected by browsers.
    app.use(
      '/api/*',
      cors({
        origin: (origin) => origin ?? 'http://127.0.0.1:5173',
        credentials: true,
        allowHeaders: ['authorization', 'content-type'],
        allowMethods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
      }),
    );
  }

  /**
   * The model proxy. A sandbox presents its short-lived job token and the gateway
   * exchanges it for real upstream traffic, enforcing the node's token budget on the way
   * through. The real API key never enters a container.
   */
  app.post('/api/llm/proxy', async (c) =>
    (deps.llmGateway as unknown as { handleProxyRequest(request: Request): Promise<Response> })
      .handleProxyRequest(c.req.raw),
  );

  /** Image egress for the same job token; see `handleImageRequest`. */
  app.post('/api/llm/proxy/images', async (c) =>
    (deps.llmGateway as unknown as { handleImageRequest(request: Request): Promise<Response> })
      .handleImageRequest(c.req.raw),
  );

  app.route('/api', createApiRoutes(deps));
  app.route('/api', createBuildRoutes(deps));
  app.route('/api', createStepEditRoutes(deps));
  // Issue #95 WP1: interaction cards (chat + step-edit respond surface).
  app.route('/api', createInteractionCardRoutes(deps));
  // The provider/model centre (Issue #62) is its own module: one registration point here,
  // injected with the same catalogue `createDependencies` already built for the runtime.
  app.route('/api', createModelRoutes(deps));

  // Issue #89 MCP settings centre API (`/api/mcp/...`).
  const mcpApi = new Hono();
  registerMcpRoutes(mcpApi, deps);
  app.route('/api', mcpApi);

  // Issue #93 MCP runtime gateway (`POST /api/mcp/gateway`). Self-authenticating with a
  // job-scoped token, so — like `/api/browser/mcp` — it stays outside the operator guard.
  const mcpGatewayApi = new Hono();
  registerMcpGatewayRoutes(mcpGatewayApi, deps);
  app.route('/api', mcpGatewayApi);

  // Browser Use surface: profile CRUD, pre-login sessions, Live View embed + WebSocket, and
  // the zero-key MCP gateway. Mounted separately because its MCP endpoint authenticates with
  // a job-scoped token rather than the operator identity.
  const browserRoutes = createBrowserRoutes(deps);
  app.route('/api/browser', browserRoutes.api);

  // Desktop management surface: local browser status/detect/install/SSE/cache under `/api/desktop`.
  // Only mounted for the desktop product or loopback-bound deployments; never exposed on a
  // non-loopback server.
  if (loopbackMode) {
    app.route('/api/desktop', createDesktopRoutes(deps));
  } else {
    // Never let the SPA fallback answer desktop-management paths with HTML on a non-loopback
    // server: they are not mounted and must stay explicitly unreachable.
    app.all('/api/desktop/*', (c) => c.json({ error: 'not_found' }, 404));
  }

  const routeContext: ControlPlaneRouteContext = {
    config,
    deps,
    getPort: () => getActualPort(),
    getOrigin: () => originForHostPort(effectiveHostname ?? '127.0.0.1', getActualPort()),
  };
  // Reserved route mount points for the three independent Wave 1 extension groups; default
  // empty, and mounted before the SPA/static fallbacks so extension routes are reachable.
  for (const key of EXTENSION_KEYS) {
    for (const mount of extensions[key]?.mountRoutes ?? []) {
      await mount(app, routeContext);
    }
  }

  // Scheduler route mounting is supplied by the scheduler runtime seam; the default local
  // runtime mounts the workflow callback under `serveOrigin` derived from the control-plane
  // address.
  const workflowFunctions = [
    runFunction,
    createSkillEvolveFunction(deps),
    createSkillTrialDeadlineFunction(deps),
  ] as unknown as Parameters<NonNullable<typeof deps.scheduler>['runtime']['registerServe']>[0]['functions'];
  const schedulerRegistration = {
    functions: workflowFunctions,
    serveOrigin: new URL(deps.config.controlBaseUrl).origin,
  };
  if (deps.scheduler !== undefined) {
    await deps.scheduler.mountRoutes(app, schedulerRegistration as never);
  }

  // Signed storage URLs: the canvas loads artifacts straight from here, so this must be
  // served before the SPA fallback or every image would return index.html.
  //
  // `all`, not `get`: the same handler serves both the download path and the upload path,
  // and an upload is a PUT. Registering only `get` made every browser upload answer 404 —
  // the signed target was minted, the PUT reached the server, and nothing wrote the bytes.
  app.all('/storage/*', async (c) => deps.storage.handleHttpRequest(c.req.raw));

  app.get('/healthz', (c) => c.json({ ok: true }));

  /**
   * The SPA shell, with the operator token injected.
   *
   * Registered *before* `serveStatic`, because that middleware also matches `/` and
   * would otherwise serve the built `index.html` verbatim — leaving every API call
   * unauthorized with no way forward in the browser.
   *
   * Self-hosted has one operator and the token *is* the deployment secret, so the page
   * that the operator already loaded over their own origin is the right place to hand it
   * over: no login form, and nothing to paste.
   */
  app.get('*', async (c, next) => {
    // The shell only: a path with a file extension is a built asset and must be served by
    // `serveStatic` below, or the JS bundle would be answered with HTML. `next()` is
    // required here — returning a 404 ends the chain instead of falling through.
    if (c.req.path.includes('.')) {
      await next();
      return;
    }

    const shell = await readFile(join(config.webRoot, 'index.html'), 'utf8').catch(() => null);
    if (shell === null) {
      await next();
      return;
    }
    const injected = shell.replace(
      '</head>',
      `<script>globalThis.__SECONDLOOP_TOKEN__=${JSON.stringify(config.signingSecret)};</script></head>`,
    );
    return c.html(injected);
  });

  // Static assets last: `serveStatic` matches every path, so anything registered after it
  // is unreachable.
  app.use('/*', serveStatic({ root: config.webRoot }));

  return { app, browserRoutes, migrationChannel };
}

export interface StartControlPlaneOptions {
  config: ServerConfig;
  /** Pre-built dependencies (main) or let this helper create them (tests/desktop). */
  deps?: Dependencies;
  factories?: DependencyFactories;
  extensions?: ControlPlaneExtensions;
  /** Omit for the Node default bind. Desktop mode is locked to 127.0.0.1. */
  hostname?: string;
  /** Install SIGINT/SIGTERM graceful-shutdown handlers (main does; tests do not). */
  handleSignals?: boolean;
  /** Desktop shell clipboard reader for the internal blind clipboard import controller. */
  readClipboardText?: () => string;
  /** Live migration channel events forwarded to the desktop shell. */
  onMigrationEvent?: (event: MigrationEvent) => void;
}

export interface MigrationController {
  start(scope?: MigrationChannelScope): MigrationStartResult;
  stop(): Promise<MigrationChannelStatus>;
  getStatus(): MigrationChannelStatus;
  resetTrialCircuitBreaker(): MigrationChannelStatus;
  importSecretFromClipboard(
    request: MigrationClipboardSecretImportRequest,
  ): Promise<MigrationClipboardSecretImportResult>;
}

export interface StartedControlPlane {
  app: Hono;
  browserRoutes: ReturnType<typeof createBrowserRoutes>;
  server: HttpServer;
  host: string;
  /** Actual bound port, resolved from `server.address()` even when config.port was 0. */
  port: number;
  url: string;
  /** Internal migration channel controller (never exposed over HTTP). */
  migration: MigrationController;
  close(): Promise<void>;
}

export function createMigrationController(params: {
  channel: MigrationChannel;
  deps: Dependencies;
  getPort: () => number;
  readClipboardText?: () => string;
}): MigrationController {
  const { channel, deps, getPort, readClipboardText } = params;
  return {
    start(scope: MigrationChannelScope = { mode: 'create_only' }): MigrationStartResult {
      const started = channel.start(scope);
      const port = channel.getStatus().port ?? getPort();
      const guideText = buildMigrationGuide({
        port,
        baseUrl: `http://127.0.0.1:${String(port)}`,
        scope: started.status.scope,
      });
      return { status: started.status, token: started.token, guideText };
    },
    stop(): Promise<MigrationChannelStatus> {
      return channel.stop();
    },
    getStatus(): MigrationChannelStatus {
      return channel.getStatus();
    },
    resetTrialCircuitBreaker(): MigrationChannelStatus {
      return channel.resetTrialCircuitBreaker();
    },
    async importSecretFromClipboard(
      request: MigrationClipboardSecretImportRequest,
    ): Promise<MigrationClipboardSecretImportResult> {
      const requestGeneration = channel.generation;
      const targetKey =
        request !== null && typeof request === 'object' && typeof request.targetKey === 'string'
          ? request.targetKey.trim()
          : '';
      if (readClipboardText === undefined) {
        throw new SecretBlindImportError('clipboard_unavailable', targetKey);
      }
      if (deps.environment === undefined) {
        throw new SecretBlindImportError('environment_unavailable', targetKey);
      }
      let clipboardText: string;
      try {
        clipboardText = readClipboardText();
      } catch {
        throw new SecretBlindImportError('clipboard_unavailable', targetKey);
      }
      if (typeof clipboardText !== 'string') {
        throw new SecretBlindImportError('clipboard_unavailable', targetKey);
      }
      const graphId =
        typeof request.graphId === 'string' && request.graphId.trim() !== ''
          ? request.graphId.trim()
          : undefined;
      const result = await importSecretFromClipboardText({
        environment: deps.environment,
        targetKey,
        value: clipboardText,
        actorType: 'user',
        actorId: 'desktop-clipboard',
        ...(graphId === undefined ? {} : { graphId }),
        assertActive: () => {
          if (!channel.isGenerationActive(requestGeneration)) {
            throw new MigrationChannelClosedError();
          }
        },
      });
      if (!channel.isGenerationActive(requestGeneration)) {
        throw new MigrationChannelClosedError();
      }
      if (graphId === undefined || channel.allowsGraph(graphId)) {
        channel.recordSecretImported(result.targetKey, graphId, requestGeneration);
      }
      return result;
    },
  };
}

/** Replace a placeholder `:0` port in a URL with the listener's actual bound port. */
function rewriteUrlForActualPort(raw: string, actualPort: number): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return raw;
  }
  if (parsed.protocol !== 'http:' || parsed.port !== '0') return raw;
  const pathname = parsed.pathname === '/' ? '' : parsed.pathname;
  return `http://${parsed.hostname}:${String(actualPort)}${pathname}${parsed.search}${parsed.hash}`;
}

/**
 * Fill port-dependent desktop callback/CORS URLs from the listener's real port. Called only
 * after `serve()` has bound the socket while it is still held open, so there is no
 * probe-then-release TOCTOU window and dependencies are built against the final address.
 */
function applyActualPortToConfig(config: ServerConfig, actualPort: number): void {
  config.port = actualPort;
  config.publicBaseUrl = rewriteUrlForActualPort(config.publicBaseUrl, actualPort);
  config.controlBaseUrl = rewriteUrlForActualPort(config.controlBaseUrl, actualPort);
  if (config.desktop !== undefined) {
    config.desktop = { ...config.desktop, actualPort };
  }
}

/**
 * Bind the explicit hostname/port and manage lifecycle hooks.
 *
 * `serve` is passed an explicit `hostname` whenever one is resolved (always `127.0.0.1` for
 * desktop configs; optional for classic dev configs). Startup hooks run after the listener
 * is bound and the actual port is known; shutdown hooks run before the HTTP listener and
 * dependencies close. All three extension groups default to no-ops.
 */
export async function startControlPlaneServer(
  options: StartControlPlaneOptions,
): Promise<StartedControlPlane> {
  const config = options.config;
  const extensions = options.extensions ?? {};
  const hostname = resolveListenHostname(config, options.hostname);
  const requestedPort = config.port;

  let deps = options.deps;
  let ownsDeps = false;
  let actualPort = requestedPort;
  let server: ReturnType<typeof serve> | undefined;
  let app: Hono | undefined;
  let browserRoutes: ReturnType<typeof createBrowserRoutes> | undefined;
  let migrationChannel: MigrationChannel | undefined;
  let migration: MigrationController | undefined;
  let ready = false;

  // Every request accepts the listener only after dependencies, scheduler and all extension
  // startup hooks have completed. During initialization the socket stays bound (needed for
  // ephemeral port 0, where the actual port is known by listening) but answers 503 immediately
  // instead of either queueing forever or exposing a half-started app.
  const gatedFetch = async (request: Request): Promise<Response> => {
    const activeApp = app;
    if (!ready || activeApp === undefined) {
      return new Response(JSON.stringify({ error: 'starting' }), {
        status: 503,
        headers: {
          'content-type': 'application/json; charset=UTF-8',
          vary: 'Origin',
          'cache-control': 'no-store',
        },
      });
    }
    return await activeApp.fetch(request);
  };

  const routeContext = (): ControlPlaneRouteContext => {
    if (deps === undefined) throw new Error('control plane dependencies are not initialized');
    return {
      config,
      deps,
      getPort: () => actualPort,
      getOrigin: () => originForHostPort(hostname ?? config.host ?? '127.0.0.1', actualPort),
    };
  };

  let closing: Promise<void> | undefined;
  const close = (): Promise<void> => {
    if (closing !== undefined) return closing;
    closing = (async () => {
      if (migrationChannel !== undefined) {
        await migrationChannel.stop().catch((error: unknown) => {
          console.error(
            '[migration] channel stop failed',
            error instanceof Error ? error.message : String(error),
          );
        });
      }
      if (app !== undefined && deps !== undefined) {
        const context = routeContext();
        const shutdownHooks = [...EXTENSION_KEYS]
          .reverse()
          .flatMap((key) => extensions[key]?.shutdown ?? []);
        for (const hook of shutdownHooks) {
          try {
            await hook(context);
          } catch (error: unknown) {
            console.error(
              '[extensions] shutdown hook failed',
              error instanceof Error ? error.message : String(error),
            );
          }
        }
      }
      if (server !== undefined) {
        await new Promise<void>((resolveClose) => {
          const timer = setTimeout(() => resolveClose(), 2_000);
          timer.unref?.();
          server?.close(() => {
            clearTimeout(timer);
            resolveClose();
          });
          const withForce = server as unknown as { closeAllConnections?: () => void };
          withForce.closeAllConnections?.();
        });
      }
      if (deps !== undefined) {
        await deps.close().catch((error: unknown) => {
          console.error(
            '[shutdown] dependency close failed',
            error instanceof Error ? error.message : String(error),
          );
        });
      }
    })();
    return closing;
  };

  const listen = (fetchHandler: (request: Request) => Response | Promise<Response>): Promise<void> =>
    new Promise<void>((resolveListen, rejectListen) => {
      let settled = false;
      const fail = (error: unknown): void => {
        if (settled) return;
        settled = true;
        rejectListen(error);
      };
      try {
        server = serve(
          {
            fetch: fetchHandler,
            port: requestedPort,
            ...(hostname === undefined ? {} : { hostname }),
          },
          (info) => {
            if (settled) return;
            settled = true;
            actualPort = info.port;
            resolveListen();
          },
        );
        server.once('error', fail);
      } catch (error) {
        fail(error);
      }
    });

  try {
    if (requestedPort === 0) {
      // For an ephemeral port the listener is held continuously while we derive the real port
      // and build dependencies/app against it (no probe-then-release TOCTOU). Pre-built deps
      // (e.g. non-desktop SECONDLOOP_PORT=0 in main) remain supported and are reused here.
      await listen(gatedFetch);
      applyActualPortToConfig(config, actualPort);
      if (deps === undefined) {
        deps = await createDependencies(config, options.factories);
        ownsDeps = true;
      }
      const built = await createControlPlaneApp(config, deps, {
        extensions,
        getActualPort: () => actualPort,
        hostname,
        ...(options.onMigrationEvent === undefined
          ? {}
          : { onMigrationEvent: options.onMigrationEvent }),
      });
      app = built.app;
      browserRoutes = built.browserRoutes;
      migrationChannel = built.migrationChannel;
    } else {
      if (deps === undefined) {
        deps = await createDependencies(config, options.factories);
        ownsDeps = true;
      }
      const built = await createControlPlaneApp(config, deps, {
        extensions,
        getActualPort: () => actualPort,
        hostname,
        ...(options.onMigrationEvent === undefined
          ? {}
          : { onMigrationEvent: options.onMigrationEvent }),
      });
      app = built.app;
      browserRoutes = built.browserRoutes;
      migrationChannel = built.migrationChannel;
      await listen(gatedFetch);
      applyActualPortToConfig(config, actualPort);
    }

    if (
      deps === undefined ||
      app === undefined ||
      browserRoutes === undefined ||
      migrationChannel === undefined
    ) {
      throw new Error('control plane server did not initialize');
    }
    const activeDeps = deps;
    const activeBrowserRoutes = browserRoutes;
    const activeMigrationChannel = migrationChannel;
    const activeServer = server as unknown as HttpServer;
    migration = createMigrationController({
      channel: activeMigrationChannel,
      deps: activeDeps,
      getPort: () => actualPort,
      ...(options.readClipboardText === undefined
        ? {}
        : { readClipboardText: options.readClipboardText }),
    });

    await activeDeps.scheduler?.start();

    const context = routeContext();
    for (const key of EXTENSION_KEYS) {
      for (const hook of extensions[key]?.startup ?? []) {
        await hook(context);
      }
    }

    // The Live View WebSocket shares the HTTP listener: its upgrade is consumed here only for
    // `/api/browser/sessions/:id/cast`, everything else is left untouched. Attach it and open
    // the readiness gate only after every startup hook has completed.
    activeBrowserRoutes.attachWebSocket(activeServer);
    ready = true;

    const address = activeServer.address();
    const boundHost =
      hostname ??
      (typeof address === 'object' && address !== null && address.address !== '::'
        ? address.address
        : '127.0.0.1');
    const url = originForHostPort(boundHost, actualPort);

    if (options.handleSignals === true) {
      const shutdown = (signal: string): void => {
        console.log(`received ${signal}, shutting down`);
        void close()
          .then(() => process.exit(0))
          .catch((error: unknown) => {
            console.error(error);
            process.exit(1);
          });
      };
      process.once('SIGINT', () => shutdown('SIGINT'));
      process.once('SIGTERM', () => shutdown('SIGTERM'));
    }

    return {
      app,
      browserRoutes,
      server: activeServer,
      host: boundHost,
      port: actualPort,
      url,
      migration,
      close,
    };
  } catch (error) {
    if (ownsDeps || server !== undefined) {
      await close().catch(() => undefined);
    }
    throw error;
  }
}

async function main(): Promise<void> {
  const config = loadConfig();
  const deps = await createDependencies(config);

  // Issue #35 startup recovery: a process restart orphans any build job that was mid-flight.
  // Fail those (keeping their draft + timeline so the operator can retry), then reap expired
  // terminal jobs now and hourly. Best-effort: a DB hiccup must not keep the server from booting.
  try {
    const reason = '服务已重启，建流已中断，可一键重试';
    const recovered = await deps.buildJobs.recoverStale(reason, Date.now());
    // P0-2: each orphaned job gets a `failed` event in `build_events` too, so an open/reconnecting
    // SSE client learns it failed instead of spinning forever. The active list (Protocol #4)
    // keeps these recoverable-failed rows visible until their 24h TTL expires.
    for (const creationId of recovered) {
      await deps.buildEvents
        .append(creationId, { kind: 'failed', message: reason })
        .catch((error: unknown) => {
          console.error('[build] failed to append recovery event', {
            creationId,
            error: error instanceof Error ? error.message : String(error),
          });
        });
    }
    if (recovered.length > 0) {
      console.log(`[build] recovered ${recovered.length} interrupted build job(s)`);
    }
    await deps.buildJobs.prune(Date.now());
  } catch (error: unknown) {
    console.error(
      '[build] startup recovery failed',
      error instanceof Error ? error.message : String(error),
    );
  }
  const buildPruneTimer = setInterval(() => {
    void deps.buildJobs.prune(Date.now()).catch(() => undefined);
  }, 60 * 60 * 1000);
  buildPruneTimer.unref?.();

  // Issue #82 startup recovery: fail any single-step edit task a restart orphaned (keeping its
  // draft + timeline for retry), then reap expired terminal tasks now and hourly. Without this a
  // stranded `running` row would keep occupying its (graph, node) active slot forever.
  try {
    await recoverStaleStepEditTasks(
      deps,
      '服务已重启，本次 AI 修改已中断，可一键重试',
    );
  } catch (error: unknown) {
    console.error(
      '[step-edit] startup recovery failed',
      error instanceof Error ? error.message : String(error),
    );
  }
  const stepEditPruneTimer = setInterval(() => {
    void deps.stepEditTasks.prune(Date.now()).catch(() => undefined);
  }, 60 * 60 * 1000);
  stepEditPruneTimer.unref?.();

  // Issue #52 run retention: apply the retention policies now, then hourly. Best-effort like
  // the build sweep — a DB hiccup must not keep the server from booting, and the next tick
  // retries. `runMaintenance.prune` deletes expired runs (keeping favorite/locked) and reaps
  // aged-out temp workdirs.
  try {
    await deps.runMaintenance.prune(new Date());
  } catch (error: unknown) {
    console.error(
      '[retention] startup prune failed',
      error instanceof Error ? error.message : String(error),
    );
  }
  const retentionPruneTimer = setInterval(() => {
    void deps.runMaintenance.prune(new Date()).catch(() => undefined);
  }, 60 * 60 * 1000);
  retentionPruneTimer.unref?.();

  const started = await startControlPlaneServer({
    config,
    deps,
    handleSignals: true,
  });
  console.log(`secondloop control plane listening on ${started.url}`);
}

const isMainModule =
  process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMainModule) {
  main().catch((error: unknown) => {
    console.error(error);
    process.exit(1);
  });
}

export { createDesktopConfig } from './desktop-config.js';
export type { DesktopConfigOptions, DesktopServerConfig } from './desktop-config.js';
