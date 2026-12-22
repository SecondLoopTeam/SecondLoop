import { getModelDefaults, listModels, listProviders } from '../model-center/api.js';
import { buildModelCatalog } from './catalog.js';
import type { ModelCatalog } from './types.js';

/**
 * Read the model catalogue the drawer and the canvas read.
 *
 * Three reads, in parallel, through the model-centre client — the shell never invents a route
 * and never duplicates the model-centre's error handling. `defaults` is best-effort: a channel
 * the deployment cannot answer (a read-only metadata-only deployment, say) must not hide the
 * model list, and without defaults the section simply says 「跟随默认」 with no model name.
 *
 * Throws only when the model list itself is unavailable; the caller degrades the model area
 * and leaves every other edit working.
 */
export async function loadModelCatalog(): Promise<ModelCatalog> {
  const [models, providers, defaults] = await Promise.all([
    listModels(),
    listProviders(),
    getModelDefaults().catch(() => ({ defaults: {} })),
  ]);
  return buildModelCatalog(models.models, providers.providers, defaults.defaults);
}