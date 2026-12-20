import type { SecretRef } from '../contracts/graph.js';

/**
 * The unified secret vault port (Issue #33 §2.2 / §2.1 of the reviewed spec).
 *
 * Shared sensitive parameters are never stored in the draft blackboard JSON. The snapshot
 * carries only a {@link SecretRef} (vault id + version + filled flag); the plaintext lives in
 * an encrypted vault behind this port. The self-hosted adapter encrypts it with AES-256-GCM
 * under a purpose-derived key bound to `(workspaceId, vaultId)`; the future commercial-cloud
 * (M2 / #34) adapter is expected to swap in KMS / tenant vault / proxy injection without the
 * upper-layer contract changing.
 *
 * Keep this pure TypeScript: `packages/core` must stay runnable on workerd, so no Node
 * builtins, no database, no crypto implementation may appear here — only the shape.
 */

/** Parameters for writing (or overwriting) one secret. */
export interface PutSecretParams {
  /** Tenant / workspace the secret belongs to; part of the encryption AAD. */
  workspaceId: string;
  /** Stable identity referenced from `secretRefs[key].vaultId`. */
  vaultId: string;
  /** Plaintext secret. Must never be persisted in plaintext or returned by `describe`. */
  value: string;
  /**
   * Optimistic-concurrency guard. When set, the write only lands if the currently stored
   * version equals this value; otherwise the adapter rejects (throws) rather than silently
   * clobbering a newer value. Omitted means "upsert unconditionally".
   */
  expectedVersion?: number;
}

/**
 * Redacted metadata for one stored secret.
 *
 * Deliberately has no `value` field: `describe` is the only read used on hot paths that must
 * never see plaintext, and its return type makes accidental leakage a compile error.
 */
export interface SecretVaultDescription {
  vaultId: string;
  /** Monotonic, starts at 1 on first write; bumps on every successful `put`. */
  version: number;
  /** Always true for a live row; kept explicit so a tombstoned/expired entry can read back. */
  filled: boolean;
  createdAt?: string;
  updatedAt?: string;
}

/**
 * Unified secret vault port.
 *
 * `put` returns the resulting {@link SecretRef} so a caller can immediately fold it into the
 * draft's `secretRefs`. `get` is the trusted control-plane decrypt path; `describe` is the
 * metadata-only read; `delete` is idempotent.
 */
export interface SecretVaultPort {
  put(params: PutSecretParams): Promise<SecretRef>;
  /** Decrypt and return the plaintext, or `null` when absent. Trusted-layer only. */
  get(workspaceId: string, vaultId: string): Promise<string | null>;
  /** Metadata only — never the plaintext. `null` when absent. */
  describe(workspaceId: string, vaultId: string): Promise<SecretVaultDescription | null>;
  /** Remove a secret. Deleting a missing row is a no-op, not an error. */
  delete(workspaceId: string, vaultId: string): Promise<void>;
}

/** Documentation-alignment alias (mirrors the `I*` aliases for the other ports). */
export type ISecretVault = SecretVaultPort;
