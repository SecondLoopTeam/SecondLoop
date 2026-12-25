import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { serve as inngestServe } from 'inngest/hono';
import { loadConfig } from './config.js';
import { createDependencies } from './deps.js';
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

/**
 * The self-hosted control plane: one Node process serving the workbench, the API, the
 * model proxy and the Inngest endpoint.
 *
 * They live in one process because they share the same secrets and the same database
 * handle, and splitting them would mean three deployments to keep in step for no
 * isolation the single-operator case needs.
 */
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

  const runFunction = createRunFunction(deps);

  const app = new Hono();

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

  const server = serve({ fetch: app.fetch, port: config.port }, (info) => {
    console.log(`secondloop control plane listening on http://127.0.0.1:${info.port}`);
  });

  // The Live View WebSocket shares the HTTP listener: its upgrade is consumed here only for
  // `/api/browser/sessions/:id/cast`, everything else is left untouched.
  browserRoutes.attachWebSocket(server as unknown as import('node:http').Server);

  const shutdown = async (signal: string): Promise<void> => {
    console.log(`received ${signal}, shutting down`);
    server.close();
    await deps.close();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
