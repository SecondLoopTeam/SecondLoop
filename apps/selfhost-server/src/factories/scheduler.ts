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
  WorkflowServeRegistration,
} from '@secondloop/core';
import type { ServerConfig } from '../config.js';

/**
 * Scheduler runtime seam.
 *
 * Issue #181 replaces the Inngest default with the in-process local workflow runtime. The
 * control plane mounts scheduler routes and runs its lifecycle exclusively through this
 * interface; the default factory returns a runtime that is bound and owned by the same
 * scheduler lifecycle from construction.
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

export interface SchedulerFactoryContext {
  db?: RepositoryDb;
  runtime?: WorkflowRuntime;
  localOptions?: Omit<LocalWorkflowRuntimeOptions, 'db'>;
}

export type SchedulerFactory = (
  config: ServerConfig,
  context?: SchedulerFactoryContext,
) => SchedulerRuntime;

export const defaultSchedulerFactory: SchedulerFactory = (config, context) => {
  const adapter = config.modules?.scheduler?.adapter ?? 'local';
  if (adapter !== 'local') {
    throw new Error(
      `scheduler adapter ${JSON.stringify(adapter)} is not supported (supported: local)`,
    );
  }
  let runtime = context?.runtime;
  if (runtime === undefined) {
    if (context?.db === undefined) {
      throw new Error('default scheduler factory requires a database or an injected runtime');
    }
    runtime = createLocalWorkflowRuntime({
      db: context.db,
      ...(context.localOptions ?? {}),
    });
  }
  const boundRuntime = runtime;
  return {
    kind: 'local',
    client: boundRuntime,
    runtime: boundRuntime,
    mountRoutes(app, registration) {
      const path = registration.path ?? '/inngest';
      const handler = boundRuntime.registerServe({
        functions: registration.functions as WorkflowServeRegistration['functions'],
        serveOrigin: registration.serveOrigin,
        ...(registration.path === undefined ? {} : { path: registration.path }),
      });
      app.all(path, async (c) => await handler(c.req.raw));
    },
    start() {
      return boundRuntime.start();
    },
    stop() {
      return boundRuntime.stop();
    },
  };
};

/** Structural view of the dependency object needed by the workflow builder helpers. */
export interface WorkflowDepsLike {
  scheduler?: { runtime?: WorkflowRuntime };
}

function requireWorkflowRuntime(deps: WorkflowDepsLike): WorkflowRuntime {
  const runtime = deps.scheduler?.runtime;
  if (runtime === undefined) {
    throw new Error('workflow scheduler runtime is not configured');
  }
  return runtime;
}

/**
 * Define a workflow function on the scheduler runtime. A missing scheduler runtime is a wiring
 * error, not a signal to fall back to a legacy engine.
 */
export function defineDepsWorkflowFunction<TEventData = unknown, TOutput = unknown>(
  deps: WorkflowDepsLike,
  config: WorkflowFunctionConfig,
  handler: WorkflowFunctionHandler<TEventData, TOutput>,
): WorkflowFunctionHandle<TEventData, TOutput> {
  return requireWorkflowRuntime(deps).defineFunction(config, handler);
}

/** Send one event through the scheduler runtime. */
export async function sendDepsWorkflowEvent(
  deps: WorkflowDepsLike,
  event: WorkflowEvent,
): Promise<void> {
  await requireWorkflowRuntime(deps).send(event);
}

/** Resolve the event sender used by best-effort helpers. */
export function depsWorkflowSender(
  deps: WorkflowDepsLike,
): { send(event: WorkflowEvent): Promise<unknown> } {
  const runtime = requireWorkflowRuntime(deps);
  return { send: async (event) => await runtime.send(event) };
}
