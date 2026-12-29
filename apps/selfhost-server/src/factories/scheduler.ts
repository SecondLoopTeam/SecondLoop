import type { Hono } from 'hono';
import type { Inngest } from 'inngest';
import { serve as inngestServe } from 'inngest/hono';
import { createInngestClient } from '@secondloop/adapters-selfhost';
import type { ServerConfig } from '../config.js';

/**
 * Scheduler runtime seam.
 *
 * Wave 0's default implementation is the existing Inngest HTTP callback runtime. The control
 * plane mounts scheduler routes and runs its lifecycle exclusively through this interface, so
 * Wave 1 can inject an in-process scheduler without touching `main.ts`. The raw client remains
 * exposed for the Wave 0 workflow-function builders; the default factory still returns Inngest
 * so Docker deployments keep byte-for-byte behaviour.
 */
export interface SchedulerRouteRegistration {
  /** Workflow function definitions to serve (Wave 0: Inngest functions). */
  functions: readonly unknown[];
  /** Origin the engine uses to call this control plane back (e.g. `http://127.0.0.1:3099`). */
  serveOrigin: string;
  /** Route path, defaulting to `/inngest`. */
  path?: string;
}

export interface SchedulerRuntime<TClient = unknown> {
  readonly kind: string;
  /** Engine-specific client used by Wave 0 workflow builders (Inngest by default). */
  readonly client: TClient;
  mountRoutes(app: Hono, registration: SchedulerRouteRegistration): void | Promise<void>;
  start(): Promise<void> | void;
  stop(): Promise<void> | void;
}

export type SchedulerFactory = (config: ServerConfig) => SchedulerRuntime;

export const defaultSchedulerFactory: SchedulerFactory = (config) => {
  const adapter = config.modules?.scheduler?.adapter;
  if (adapter !== undefined && adapter !== 'inngest') {
    throw new Error(
      `scheduler adapter ${JSON.stringify(adapter)} is not available in Wave 0 (supported: inngest)`,
    );
  }
  const client = createInngestClient(config.inngest);
  return {
    kind: 'inngest',
    client,
    mountRoutes(app, registration) {
      const path = registration.path ?? '/inngest';
      app.use(
        path,
        inngestServe({
          client,
          functions: registration.functions as Parameters<typeof inngestServe>[0]['functions'],
          serveOrigin: registration.serveOrigin,
        }),
      );
      app.get(path, (c) => c.text('secondloop inngest endpoint'));
    },
    // Inngest is served over HTTP callbacks; no background worker runs in this process.
    start() {},
    stop() {},
  };
};
