/**
 * The model-credential port (Issue #47 §1).
 *
 * Abstracts the self-hosted `CredentialResolver` behind a core interface so the future
 * commercial-cloud adapter can swap in without copying self-host business code. Behaviour is
 * kept identical to the current resolver: resolution is read live (never cached at boot), the
 * dialog only ever sees whether a key exists and where it came from, and an omitted API key on
 * save preserves the stored ciphertext.
 *
 * Pure TypeScript only — the plaintext API key is an in-memory value that must never be
 * persisted by this layer (the adapter encrypts at rest).
 */
import type { ProviderProtocol, ProviderRole } from '../api/contract.js';

/**
 * Three-state vision verdict (Issue #25 Cap1).
 *
 * `unknown` is the absence of a verdict, not a negative one, so an unclassifiable probe
 * (timeout, 5xx, unrelated 400) is never mistaken for "no vision".
 */
export type SupportsVision = 'true' | 'false' | 'unknown';

/** An effective, fully-resolved model configuration for one role. */
export interface ResolvedModel {
  protocol: ProviderProtocol;
  baseUrl: string;
  apiKey: string;
  model: string;
  advancedParams: Record<string, unknown>;
  supportsVision: SupportsVision;
}

/**
 * What the settings dialog renders for one role — never the key itself.
 *
 * `hasApiKey` / `source` exist precisely so the plaintext never has to leave the control plane.
 */
export interface CredentialDescription {
  protocol: ProviderProtocol;
  baseUrl: string;
  defaultModel: string;
  hasApiKey: boolean;
  /** `env` = supplied by deployment env vars with no row; `ui` = operator-saved. */
  source: 'env' | 'ui';
  inheritAgent: boolean;
  supportsVision: SupportsVision;
  advancedParams: Record<string, unknown>;
}

/** Parameters for {@link CredentialPort.save}. */
export interface SaveCredentialParams {
  role: ProviderRole;
  protocol: ProviderProtocol;
  baseUrl: string;
  defaultModel: string;
  /** Omitted / empty means "keep the stored ciphertext" (do not wipe the key). */
  apiKey?: string;
  inheritAgent?: boolean;
  advancedParams?: Record<string, unknown>;
  supportsVision?: SupportsVision;
}

/** Whether each role the workbench needs is usable. `agent` is the only hard requirement. */
export interface CredentialReadiness {
  agent: boolean;
  fastText: boolean;
  image: boolean;
}

/**
 * The one place a model credential is resolved.
 *
 * `resolve` is the trusted runtime path; `describe` is the dialog path (never a key);
 * `save` / `setSupportsVision` persist changes; `ready` answers "can the workbench run".
 *
 * @deprecated Ticket 1 transition. Superseded by `ModelCatalogPort` + `ModelResolutionPort`
 * (`./catalog.ts`). Retained for one version so the legacy `/api/settings` read shim keeps
 * working until Ticket 3 switches per-step gating over; do not add new consumers.
 */
export interface CredentialPort {
  /** The effective configuration for a role, or `null` when the role has no usable key. */
  resolve(role: ProviderRole): Promise<ResolvedModel | null>;
  /** Redacted view for the settings dialog. */
  describe(role: ProviderRole): Promise<CredentialDescription>;
  /** Persist a configuration change and report whether the effective config actually changed. */
  save(params: SaveCredentialParams): Promise<{ configChanged: boolean }>;
  /** Persist only a freshly probed vision verdict for a role. */
  setSupportsVision(role: ProviderRole, supportsVision: SupportsVision): Promise<void>;
  /** Which roles are usable right now. */
  ready(): Promise<CredentialReadiness>;
}

/** Documentation-alignment alias (mirrors the `I*` aliases for the other ports). */
export type ICredential = CredentialPort;
