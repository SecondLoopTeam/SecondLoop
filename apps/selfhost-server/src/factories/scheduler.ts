import type { Hono } from 'hono';
import {
  createLocalWorkflowRuntime,
  type LocalWorkflowRuntimeOptions,
} from '@secondloop/adapters-selfhost';
import type { RepositoryDb } from '@secondloop/db';
import type {
  WorkflowFunctionConfig,
  WorkflowFunctionHandle,
  WorkflowFunctionHandler,
  WorkflowEvent,
  WorkflowRuntime,
  WorkflowSendResult,
  WorkflowServeRegistration,
} from '@secondloop/core';
import type { ServerConfig } from '../config.js';

/**
 * Scheduler runtime seam.
 *
 * Issue #181 replaces the Inngest default with the in-process local workflow runtime. The
 * control plane mounts scheduler routes and runs its lifecycle exclusively through this
 * interface; the local runtime is bound to the database by `deps.ts`.
 */
export interface SchedulerRouteRegistration {
  /** Workflow function definitions to serve. */
  functions: readonly unknown[];
  /** Origin the engine uses to call this control plane back (e.g. `http://127.0.0.1:3099`). */
  serveOrigin: string;
  /** Route path, defaulting to `/inngest`. */
  path?: string;
}

export interface SchedulerRuntime {
  readonly kind: string;
  /** Engine-specific client retained for legacy callers; for local it is the WorkflowRuntime. */
  readonly client?: unknown;
  /** Issue #181: engine-agnostic workflow contract used by function builders and sends. */
  readonly runtime: WorkflowRuntime;
  mountRoutes(app: Hono, registration: SchedulerRouteRegistration): void | Promise<void>;
  start(): Promise<void> | void;
  stop(): Promise<void> | void;
}

export interface BindableLocalWorkflowRuntime extends WorkflowRuntime {
  /** Test-wiring seam: bind the deferred local runtime to a database-backed instance. */
  bindLocalRuntime(runtime?: WorkflowRuntime | null): void;
  isLocalRuntimeBound(): boolean;
}

export function isBindableLocalRuntime(value: unknown): value is BindableLocalWorkflowRuntime {
  return (
    value !== null &&
    typeof value === 'object' &&
    typeof (value as { bindLocalRuntime?: unknown }).bindLocalRuntime === 'function' &&
    typeof (value as { isLocalRuntimeBound?: unknown }).isLocalRuntimeBound === 'function'
  );
}

export interface SchedulerFactoryContext {
  db?: RepositoryDb;
  runtime?: WorkflowRuntime;
  localOptions?: Omit<LocalWorkflowRuntimeOptions, 'db'>;
  onCancel?: LocalWorkflowRuntimeOptions['onCancel'];
  onRecoverStuckState?: LocalWorkflowRuntimeOptions['onRecoverStuckState'];
  scrubError?: LocalWorkflowRuntimeOptions['scrubError'];
}

export type SchedulerFactory = (
  config: ServerConfig,
  context?: SchedulerFactoryContext,
) => SchedulerRuntime;

function unboundResponse(): Response {
  return new Response(JSON.stringify({ ok: true, kind: 'local' }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

/**
 * A proxy that keeps the same object identity when `deps.ts` later binds the database-backed
 * local runtime. Existing test factories that wrap the default scheduler and spread/override
 * `mountRoutes`/`start`/`stop` keep observing the bound instance.
 */
export function createBindableLocalRuntime(): BindableLocalWorkflowRuntime {
  let inner: WorkflowRuntime | undefined;
  const requireInner = (): WorkflowRuntime => {
    if (inner === undefined) {
      throw new Error('local workflow runtime is not bound to a database yet');
    }
    return inner;
  };
  return {
    kind: 'local',
    defineFunction<TEventData = unknown, TOutput = unknown>(
      config: WorkflowFunctionConfig,
      handler: WorkflowFunctionHandler<TEventData, TOutput>,
    ): WorkflowFunctionHandle<TEventData, TOutput> {
      return requireInner().defineFunction(config, handler);
    },
    send(events: WorkflowEvent | readonly WorkflowEvent[]): Promise<WorkflowSendResult | void> {
      return Promise.resolve(requireInner().send(events));
    },
    async start(): Promise<void> {
      if (inner !== undefined) await inner.start();
    },
    async stop(): Promise<void> {
      if (inner !== undefined) await inner.stop();
    },
    registerServe(registration: WorkflowServeRegistration): (request: Request) => Promise<Response> | Response {
      if (inner === undefined) return () => unboundResponse();
      return inner.registerServe(registration);
    },
    bindLocalRuntime(runtime?: WorkflowRuntime | null): void {
      inner = runtime ?? undefined;
    },
    isLocalRuntimeBound(): boolean {
      return inner !== undefined;
    },
  };
}

export function createDeferredSchedulerRuntime(): SchedulerRuntime {
  const runtime = createBindableLocalRuntime();
  return {
    kind: 'local',
    client: runtime,
    runtime,
    mountRoutes(app, registration) {
      const path = registration.path ?? '/inngest';
      const handler = runtime.registerServe({
        functions: registration.functions as WorkflowServeRegistration['functions'],
        serveOrigin: registration.serveOrigin,
        ...(registration.path === undefined ? {} : { path: registration.path }),
      });
      app.all(path, async (c) => await handler(c.req.raw));
    },
    start() {
      return runtime.start();
    },
    stop() {
      return runtime.stop();
    },
  };
}

export const defaultSchedulerFactory: SchedulerFactory = (config, context) => {
  const adapter = config.modules?.scheduler?.adapter ?? 'local';
  if (adapter !== 'local') {
    throw new Error(
      `scheduler adapter ${JSON.stringify(adapter)} is not supported (supported: local)`,
    );
  }
  const scheduler = createDeferredSchedulerRuntime();
  let boundRuntime = context?.runtime;
  if (boundRuntime === undefined && context?.db !== undefined) {
    const localOptions: Omit<LocalWorkflowRuntimeOptions, 'db'> = {
      ...(context.localOptions ?? {}),
      ...(context.onCancel === undefined ? {} : { onCancel: context.onCancel }),
      ...(context.onRecoverStuckState === undefined
        ? {}
        : { onRecoverStuckState: context.onRecoverStuckState }),
      ...(context.scrubError === undefined ? {} : { scrubError: context.scrubError }),
    };
    boundRuntime = createLocalWorkflowRuntime({ db: context.db, ...localOptions });
  }
  if (boundRuntime !== undefined && isBindableLocalRuntime(scheduler.runtime)) {
    scheduler.runtime.bindLocalRuntime(boundRuntime);
  }
  return scheduler;
};

/** Structural view of the dependency object needed by the workflow builder helpers. */
export interface WorkflowDepsLike {
  scheduler?: { runtime?: WorkflowRuntime };
  inngest?: unknown;
}

interface LegacyInngestLike {
  createFunction?: (config: WorkflowFunctionConfig, handler: unknown) => unknown;
  send?: (event: unknown) => Promise<unknown>;
}

/**
 * Define a workflow function on the scheduler runtime, falling back to a legacy Inngest
 * double only in historical unit harnesses that have not injected `deps.scheduler`.
 */
export function defineDepsWorkflowFunction<TEventData = unknown, TOutput = unknown>(
  deps: WorkflowDepsLike,
  config: WorkflowFunctionConfig,
  handler: WorkflowFunctionHandler<TEventData, TOutput>,
): WorkflowFunctionHandle<TEventData, TOutput> {
  const runtime = deps.scheduler?.runtime;
  if (runtime !== undefined) return runtime.defineFunction(config, handler);
  const legacy = deps.inngest as LegacyInngestLike | undefined;
  if (legacy !== undefined && typeof legacy.createFunction === 'function') {
    return legacy.createFunction.call(
      deps.inngest,
      config,
      handler,
    ) as WorkflowFunctionHandle<TEventData, TOutput>;
  }
  throw new Error(`no workflow scheduler runtime available for function ${config.id}`);
}

/** Send one event through the scheduler runtime (legacy Inngest fallback for old harnesses). */
export async function sendDepsWorkflowEvent(
  deps: WorkflowDepsLike,
  event: WorkflowEvent,
): Promise<boolean> {
  const runtime = deps.scheduler?.runtime;
  if (runtime !== undefined) {
    await runtime.send(event);
    return true;
  }
  const legacy = deps.inngest as LegacyInngestLike | undefined;
  if (legacy !== undefined && typeof legacy.send === 'function') {
    await legacy.send.call(deps.inngest, event);
    return true;
  }
  return false;
}

/** Resolve the event sender used by best-effort helpers; undefined when none is configured. */
export function depsWorkflowSender(
  deps: WorkflowDepsLike,
): { send(event: WorkflowEvent): Promise<unknown> } | undefined {
  const runtime = deps.scheduler?.runtime;
  if (runtime !== undefined) {
    return { send: async (event) => await runtime.send(event) };
  }
  const legacy = deps.inngest as LegacyInngestLike | undefined;
  if (legacy !== undefined && typeof legacy.send === 'function') {
    return { send: async (event) => await legacy.send!.call(deps.inngest, event) };
  }
  return undefined;
}
