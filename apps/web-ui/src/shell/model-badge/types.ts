import {
  REASONING_TIER_LABEL,
  type ModelKind,
  type ProviderProtocol,
  type ReasoningEffort,
  type StepModelSource,
  type VisionState,
} from '@secondloop/core';

/**
 * The model catalogue the node drawer's 「使用模型」 section and the canvas badge read
 * (Issue #63, T2-C).
 *
 * Deliberately a projection, not the model-centre's `ModelView`: the drawer needs a display
 * name, a channel to group by, the two capability facts its hint/`多模态` chip show, and
 * nothing else — no protocol, no credentials, no probe state. It is built once per settings
 * change from `GET /api/models` + `GET /api/providers` + `GET /api/models/defaults`.
 */
export interface ModelCatalogEntry {
  /** `models.id` — what a step's slot stores. */
  modelId: string;
  displayName: string;
  /** The wire name; how a legacy `config.model` is matched to a managed model. */
  modelKey: string;
  providerId: string;
  providerName: string;
  kind: ModelKind;
  /** The resolved wire protocol, needed to resolve this model's reasoning spec. */
  protocol: ProviderProtocol;
  enabled: boolean;
  /** The operator's/probe's verdict. `unknown` is the absence of one, never a negative. */
  visionState: VisionState;
  /** The capability block's own verdict; a `false` here also means "cannot see images". */
  capabilitiesVision: VisionState;
  contextWindow?: number;
  purposeNote?: string;
  inputModalities: readonly string[];
}

/** The enabled models of one channel, in the order the settings centre lists them. */
export interface ModelProviderGroup {
  providerId: string;
  providerName: string;
  models: readonly ModelCatalogEntry[];
}

export interface ModelCatalog {
  /** Every model, enabled or not: a step pinned to a since-disabled model still names it. */
  byId: Readonly<Record<string, ModelCatalogEntry>>;
  /** Keyed by `modelKey`, for resolving the pre-model-centre `config.model` field. */
  byKey: Readonly<Record<string, ModelCatalogEntry>>;
  /** Enabled models grouped by channel — the only set the selects may offer. */
  groups: readonly ModelProviderGroup[];
  defaults: {
    llmModelId?: string;
    imageModelId?: string;
  };
}

/** The source badge's words. `default` is the absence of a pin, not a third kind of pin. */
export const MODEL_SOURCE_LABEL: Record<StepModelSource, string> = {
  default: '跟随默认',
  agent_recommended: '主 Agent 推荐',
  user_selected: '手动指定',
};

/** The single-step thinking override, in the order the segmented control draws it. */
export const EFFORT_LABEL: Record<ReasoningEffort, string> = {
  default: '继承模型默认',
  ...REASONING_TIER_LABEL,
};