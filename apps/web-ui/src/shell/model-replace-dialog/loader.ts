import type { ModelDefaultsView, ModelView, ProviderView } from '@secondloop/core';
import { getModelDefaults, listModels, listProviders } from '../model-center/api.js';
import { buildModelCatalog } from '../model-badge/catalog.js';
import type { ModelCatalog } from '../model-badge/types.js';
import type { RunModelPreflightSource } from './model-preflight.js';

/**
 * One read of the model centre that feeds both the drawer catalogue and run preflight.
 *
 * `/api/models` already carries each model's readiness, so preflight needs no per-model call;
 * providers and defaults come from the same parallel stop so the two consumers never see
 * different catalogues. Kept in this feature folder so the existing model-centre client stays
 * untouched (FE-1 owns it).
 */
export interface LoadedModelCatalog {
  modelCatalog: ModelCatalog;
  preflightSource: RunModelPreflightSource;
}

export async function loadModelCatalogAndPreflight(): Promise<LoadedModelCatalog> {
  const [models, providers, defaults] = await Promise.all([
    listModels(),
    listProviders().catch(() => ({ providers: [] as ProviderView[], writable: false })),
    getModelDefaults().catch(() => ({ defaults: {} as ModelDefaultsView })),
  ]);
  const preflightSource: RunModelPreflightSource = {
    models: models.models,
    providers: providers.providers,
    defaults: defaults.defaults,
  };
  return {
    modelCatalog: buildModelCatalog(models.models, providers.providers, defaults.defaults),
    preflightSource,
  };
}

/** Load just the local model list for the import wizard's remap selects. */
export async function loadLocalModelsForImport(): Promise<readonly ModelView[]> {
  const response = await listModels();
  return response.models;
}

/** Provider list is re-exported for callers that need channel names without a second shape. */
export type { ProviderView };
