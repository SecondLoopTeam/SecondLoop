import { createInngestClient } from '@secondloop/adapters-selfhost';
import type { ServerConfig } from '../config.js';

/**
 * Scheduler factory. Wave 0 default returns the existing Inngest client unchanged so
 * `createDependencies` behaves exactly as before; tests / Wave 1 can inject another
 * implementation through `createDependencies(config, { scheduler })`.
 */
export type SchedulerRuntime = ReturnType<typeof createInngestClient>;
export type SchedulerFactory = (config: ServerConfig) => SchedulerRuntime;

export const defaultSchedulerFactory: SchedulerFactory = (config) => {
  const adapter = config.modules?.scheduler?.adapter;
  if (adapter !== undefined && adapter !== 'inngest') {
    throw new Error(
      `scheduler adapter ${JSON.stringify(adapter)} is not available in Wave 0 (supported: inngest)`,
    );
  }
  return createInngestClient(config.inngest);
};
