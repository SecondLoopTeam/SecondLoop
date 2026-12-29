import {
  createSelfhostBrowserProvider,
  type SelfhostBrowserProvider,
  type SelfhostBrowserProviderOptions,
} from '@secondloop/adapters-selfhost';
import type { RepositoryDb } from '@secondloop/db';
import type { ServerConfig } from '../config.js';

/**
 * Browser provider factory. Default returns the existing Docker-backed browser provider with
 * the options assembled by `createDependencies` (zero behaviour change). The desktop shell can
 * inject a desktop-window provider in Wave 1 through `createDependencies(config, { browser })`.
 */
export interface BrowserFactoryContext {
  config: ServerConfig;
  db: RepositoryDb;
  options: SelfhostBrowserProviderOptions;
}

export type BrowserFactory = (context: BrowserFactoryContext) => SelfhostBrowserProvider;

export const defaultBrowserFactory: BrowserFactory = ({ config, options }) => {
  const adapter = config.modules?.browser?.adapter;
  if (adapter !== undefined && adapter !== 'docker') {
    throw new Error(
      `browser adapter ${JSON.stringify(adapter)} is not available in Wave 0 (supported: docker)`,
    );
  }
  return createSelfhostBrowserProvider(options);
};
