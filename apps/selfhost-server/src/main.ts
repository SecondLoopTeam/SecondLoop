import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import { readFile } from 'node:fs/promises';
import type { Server as HttpServer } from 'node:http';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { serve as inngestServe } from 'inngest/hono';
import { loadConfig, type ServerConfig } from './config.js';
import {
  createDependencies,
  type DependencyFactories,
  type Dependencies,
} from './deps.js';
import { createApiRoutes } from './routes.js';
import { createBuildRoutes } from './build-routes.js';
import { createStepEditRoutes } from './step-edit-routes.js';
import { createInteractionCardRoutes } from './interaction-card-routes.js';
import { recoverStaleStepEditTasks } from './step-edit-recovery.js';
import { createModelRoutes } from './model-routes.js';
import { registerMcpRoutes } from './mcp-routes.js';
import { registerMcpGatewayRoutes } from './mcp-gateway-routes.js';
import { createBrowserRoutes } from './browser-routes.js';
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
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:') return false;
  if (parsed.username !== '' || parsed.password !== '') return false;
  if (parsed.origin !== origin) return false;
  const hostname = parsed.hostname.toLowerCase();
  if (hostname !== '127.0.0.1' && hostname !== 'localhost' && hostname !== '[::1]') {
    return false;
  }
  return parsed.port === String(actualPort);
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
  } = {},
): Promise<{
  app: Hono;
  browserRoutes: ReturnType<typeof createBrowserRoutes>;
}> {
  const extensions = options.extensions ?? {};
  const getActualPort = options.getActualPort ?? (() => config.port);
  const runFunction = createRunFunction(deps);

  const app = new Hono();
  const loopbackMode = config.desktop !== undefined || isLoopbackBindHost(config.host);

  if (loopbackMode) {
    // Desktop / loopback deployments only accept their own origin on the actual bound port.
    // Reject an arbitrary Origin before the route handler (a credentialed cross-origin write
    // must not even run), while same-origin and non-browser (no Origin) requests keep working.
    app.use('/api/*', async (c, next) => {
      const origin = c.req.header('origin');
      if (
        origin !== undefined &&
        origin !== '' &&
        !isLoopbackOriginAllowed(origin, getActualPort())
      ) {
        return c.json({ error: 'forbidden_origin' }, 403);
      }
      await next();
    });
    app.use(
      '/api/*',
      cors({
        origin: (origin) =>
          origin !== '' && isLoopbackOriginAllowed(origin, getActualPort())
            ? origin
            : undefined,
        credentials: true,
        allowHeaders: ['authorization', 'content-type'],
        allowMethods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
      }),
    );
  } else {
    // Existing Docker behavior is byte-for-byte unchanged: lone `pnpm dev` Vite on 5173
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

  const routeContext: ControlPlaneRouteContext = {
    config,
    deps,
    getPort: () => getActualPort(),
    getOrigin: () => originForHostPort(config.host ?? '127.0.0.1', getActualPort()),
  };
  // Reserved route mount points for the three independent Wave 1 extension groups; default
  // empty, and mounted before the SPA/static fallbacks so extension routes are reachable.
  for (const key of EXTENSION_KEYS) {
    for (const mount of extensions[key]?.mountRoutes ?? []) {
      await mount(app, routeContext);
    }
  }

  // `serveOrigin` is what inngest stores as this app's callback base. Without it the SDK
  // derives the origin from the incoming register request's Host header, which in a
  // containerised stack is `localhost:3080` from inngest's own point of view — every
  // step then fails with "connection refused" while the event still looks delivered.
  app.use(
    '/inngest',
    inngestServe({
      client: deps.inngest,
      functions: [runFunction, createSkillEvolveFunction(deps)].concat(
        createSkillTrialDeadlineFunction(deps) as unknown as ReturnType<
          typeof createSkillEvolveFunction
        >,
      ),
      serveOrigin: new URL(deps.config.inngest.serveUrl).origin,
    }),
  );
  app.get('/inngest', (c) => c.text('secondloop inngest endpoint'));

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

  return { app, browserRoutes };
}

export interface StartControlPlaneOptions {
  config: ServerConfig;
  /** Pre-built dependencies (main) or let this helper create them (tests/desktop). */
  deps?: Dependencies;
  factories?: DependencyFactories;
  extensions?: ControlPlaneExtensions;
  /** Docker default: omit to preserve the existing Node bind. Desktop mode is locked to 127.0.0.1. */
  hostname?: string;
  /** Install SIGINT/SIGTERM graceful-shutdown handlers (main does; tests do not). */
  handleSignals?: boolean;
}

export interface StartedControlPlane {
  app: Hono;
  browserRoutes: ReturnType<typeof createBrowserRoutes>;
  server: HttpServer;
  host: string;
  /** Actual bound port, resolved from `server.address()` even when config.port was 0. */
  port: number;
  url: string;
  close(): Promise<void>;
}

/**
 * Bind the explicit hostname/port and manage lifecycle hooks.
 *
 * `serve` is passed an explicit `hostname` whenever one is resolved (always `127.0.0.1` for
 * desktop configs; optional for legacy Docker configs). Startup hooks run after the listener
 * is bound and the actual port is known; shutdown hooks run before the HTTP listener and
 * dependencies close. All three extension groups default to no-ops.
 */
export async function startControlPlaneServer(
  options: StartControlPlaneOptions,
): Promise<StartedControlPlane> {
  const config = options.config;
  const extensions = options.extensions ?? {};
  const hostname = resolveListenHostname(config, options.hostname);
  let deps = options.deps;
  let ownsDeps = false;
  if (deps === undefined) {
    deps = await createDependencies(config, options.factories);
    ownsDeps = true;
  }
  const activeDeps = deps;

  let actualPort = config.port;
  let server: ReturnType<typeof serve> | undefined;
  let app: Hono | undefined;
  let browserRoutes: ReturnType<typeof createBrowserRoutes> | undefined;
  const routeContext = (): ControlPlaneRouteContext => ({
    config,
    deps: activeDeps,
    getPort: () => actualPort,
    getOrigin: () => originForHostPort(config.host ?? '127.0.0.1', actualPort),
  });

  let closing: Promise<void> | undefined;
  const close = (): Promise<void> => {
    if (closing !== undefined) return closing;
    closing = (async () => {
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
      await activeDeps.close().catch((error: unknown) => {
        console.error(
          '[shutdown] dependency close failed',
          error instanceof Error ? error.message : String(error),
        );
      });
    })();
    return closing;
  };

  try {
    const built = await createControlPlaneApp(config, activeDeps, {
      extensions,
      getActualPort: () => actualPort,
    });
    app = built.app;
    browserRoutes = built.browserRoutes;

    await new Promise<void>((resolveListen, rejectListen) => {
      const listenOptions = {
        fetch: app!.fetch,
        port: config.port,
        ...(hostname === undefined ? {} : { hostname }),
      };
      let settled = false;
      const fail = (error: unknown): void => {
        if (settled) return;
        settled = true;
        rejectListen(error);
      };
      try {
        server = serve(listenOptions, (info) => {
          if (settled) return;
          settled = true;
          actualPort = info.port;
          resolveListen();
        });
        server.once('error', fail);
      } catch (error) {
        fail(error);
      }
    });

    // The Live View WebSocket shares the HTTP listener: its upgrade is consumed here only for
    // `/api/browser/sessions/:id/cast`, everything else is left untouched.
    browserRoutes.attachWebSocket(server as unknown as HttpServer);

    const context = routeContext();
    for (const key of EXTENSION_KEYS) {
      for (const hook of extensions[key]?.startup ?? []) {
        await hook(context);
      }
    }

    const address = (server as unknown as HttpServer).address();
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
      app: app!,
      browserRoutes: browserRoutes!,
      server: server as unknown as HttpServer,
      host: boundHost,
      port: actualPort,
      url,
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
