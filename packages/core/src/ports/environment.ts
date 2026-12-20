/**
 * The environment-variable store port (Issue #47 §1, reviewed & merged).
 *
 * Freezes the contract the self-hosted adapter (WP1) implements and the runtime / agent
 * layers (WP2 / WP3) consume, while leaving room for the future commercial-cloud adapter
 * (M2 / #46) without an upper-layer rewrite. The same shape covers three delivery concerns:
 *
 * - `EnvKind` separates plain values (returned to the UI so "what you see is what you get")
 *   from secrets (never returned in the clear by `list` / `describe`).
 * - `EnvScope` is fixed to `'workspace'` on the local deployment today; `personal` / `team`
 *   are reserved for the multi-tenant cloud edition.
 * - `EnvDeliveryMode` is `'sandbox_env'` on selfhost; `'proxy_injection'` is the M2 envelope
 *   slot where a value is injected by a domain-whitelisted proxy instead of being materialised
 *   inside the sandbox.
 *
 * Secret storage deliberately reuses {@link SecretVaultPort}: an env row stores only a
 * pointer (`vaultId`, shaped `env.<uuid>`) — never the ciphertext, never the plaintext. The
 * vault owns AES-256-GCM today and the KMS / envelope-encryption extension point for M2.
 *
 * Pure TypeScript only: no Node builtins, no database and no crypto implementation may appear
 * here, so `packages/core` stays runnable on workerd.
 */
import type { SecretRef } from '../contracts/graph.js';

/** Where a variable is scoped. The local deployment only ever produces `'workspace'`. */
export type EnvScope = 'workspace' | 'personal' | 'team';

/** Plain (visible / editable) versus secret (masked, vault-backed, never returned). */
export type EnvKind = 'plain' | 'secret';

/** `pending` is a placeholder the agent may create before the operator fills a value. */
export type EnvStatus = 'ready' | 'pending';

/** How the resolved value reaches a running step. Selfhost implements only `sandbox_env`. */
export type EnvDeliveryMode = 'sandbox_env' | 'proxy_injection';

/** Who produced the current value. `agent` writes are always recorded in history. */
export interface EnvironmentUpdatedBy {
  type: 'user' | 'agent';
  actorId: string;
  /** The building / running workflow that wrote the value, for "modified by workflow X". */
  workflowId?: string;
}

/** A workflow that references an environment variable, for the delete-confirmation list. */
export interface EnvironmentReferencedWorkflow {
  id: string;
  name: string;
}

/**
 * The redacted metadata for one environment variable.
 *
 * `plainValue` is populated **only** when `kind === 'plain'`, so the list view can render the
 * value inline. For `kind === 'secret'` it is always omitted — a secret value is reachable
 * only through {@link EnvironmentStorePort.revealSecretForUser} (user-initiated, audited) or
 * {@link EnvironmentStorePort.resolveForRun} (trusted control plane, for a bound step).
 */
export interface EnvironmentVariableMeta {
  key: string;
  scope: EnvScope;
  ownerActorId?: string;
  kind: EnvKind;
  status: EnvStatus;
  description?: string;
  /** Whether a usable value exists. A `pending` placeholder has `filled === false`. */
  filled: boolean;
  /** Only present for `kind === 'plain'`. A `secret` never carries a readable value here. */
  plainValue?: string;
  deliveryMode: EnvDeliveryMode;
  version: number;
  updatedAt: string;
  updatedBy: EnvironmentUpdatedBy;
  /** Workflows that reference this key; drives the reference count and delete confirmation. */
  referencedWorkflows?: EnvironmentReferencedWorkflow[];
}

/**
 * One change-history entry.
 *
 * `beforeValue` / `afterValue` are recorded **only for `plain`** variables. A `secret` is
 * tracked as "when and by whom it changed" with both values always `undefined` — history
 * must never become a plaintext backdoor around the vault.
 */
export interface EnvironmentVariableHistoryEntry {
  change: 'created' | 'updated' | 'rolled_back';
  /** Previous plain value. Always `undefined` for a secret. */
  beforeValue?: string;
  /** New plain value. Always `undefined` for a secret. */
  afterValue?: string;
  source: EnvironmentUpdatedBy;
  at: string;
  version: number;
}

/** Context a run passes when asking the control plane to decrypt values for injection. */
export interface EnvironmentResolveContext {
  runId: string;
  workspaceId: string;
  actorId: string;
  stepNodeId?: string;
}

/** One resolved value handed to a step. `value` is plaintext — callers must scrub it. */
export interface ResolvedEnvironmentValue {
  key: string;
  kind: EnvKind;
  value: string;
}

/** The authenticated user asking to reveal a secret (the "eye" action only). */
export interface EnvironmentRevealActorContext {
  workspaceId: string;
  actorId: string;
  role: string;
}

/** The origin of a write/delete/rollback, for audit and history. */
export interface EnvironmentMutationSource {
  type: 'user' | 'agent';
  actorId: string;
  workflowId?: string;
}

/** Parameters for {@link EnvironmentStorePort.put}. */
export interface PutEnvironmentVariableParams {
  key: string;
  kind: EnvKind;
  /** The value to store. A `secret` value is encrypted through the vault, never persisted raw. */
  value?: string;
  description?: string;
  status?: EnvStatus;
  /** Optimistic-concurrency guard; a stale value is rejected rather than silently clobbered. */
  expectedVersion?: number;
  source: EnvironmentMutationSource;
}

/** Parameters for {@link EnvironmentStorePort.remove}. */
export interface RemoveEnvironmentVariableOptions {
  expectedVersion?: number;
  source: EnvironmentMutationSource;
}

/** Origin of a rollback. */
export interface EnvironmentRollbackSource {
  type: 'user' | 'agent';
  actorId: string;
}

/**
 * The environment-variable store.
 *
 * All value-bearing reads are explicit: `list` / `describe` never leak a secret, `history`
 * never records a secret value, and `revealSecretForUser` is the only user-facing plaintext
 * path (audited, and forbidden to agents — enforced in WP1 with a 403).
 */
export interface EnvironmentStorePort {
  /** All variables in the workspace (optionally one scope). Never contains secret values. */
  list(scope?: EnvScope): Promise<EnvironmentVariableMeta[]>;
  /** Metadata for one key, or `null`. Never contains a secret value. */
  describe(key: string): Promise<EnvironmentVariableMeta | null>;
  /**
   * Decrypt and return the values a step asked for, at the trusted control-plane boundary.
   *
   * A `secret` is only included here when the step explicitly resolved it (the caller passes
   * exactly the bound `keys`); plain values ride along so the executor has one call site.
   */
  resolveForRun(
    keys: string[],
    ctx: EnvironmentResolveContext,
  ): Promise<ResolvedEnvironmentValue[]>;
  /**
   * Reveal one secret's plaintext to a user who clicked the eye icon.
   *
   * Agents must never call this — WP1 rejects an agent actor with `403` and records an
   * `env.reveal` audit event.
   */
  revealSecretForUser(
    key: string,
    actorCtx: EnvironmentRevealActorContext,
  ): Promise<{ key: string; value: string }>;
  /** Create or update a variable. Secret values go to the vault; the row keeps a pointer. */
  put(params: PutEnvironmentVariableParams): Promise<EnvironmentVariableMeta>;
  /** Delete a variable (and, for a secret, its vault entry). */
  remove(key: string, opts: RemoveEnvironmentVariableOptions): Promise<void>;
  /** Roll a plain variable back to a previous version; secrets are not value-rollback-able. */
  rollback(
    key: string,
    version: number,
    source: EnvironmentRollbackSource,
  ): Promise<EnvironmentVariableMeta>;
  /** Change history for a key, newest first. */
  history(key: string): Promise<EnvironmentVariableHistoryEntry[]>;
}

/**
 * The vault pointer a `secret` row stores (`vaultId` shaped `env.<uuid>`).
 *
 * Re-exported as a named alias so adapter code can talk about the pointer without importing
 * the whole graph contract.
 */
export type EnvironmentSecretRef = SecretRef;

/** Documentation-alignment alias (mirrors the `I*` aliases for the other ports). */
export type IEnvironmentStore = EnvironmentStorePort;
