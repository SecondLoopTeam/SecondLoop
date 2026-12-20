/**
 * The named browser-account environment port (Issue #47 §1, reviewed & merged).
 *
 * One row per named account environment a website can be logged into (e.g. 「抖音主号」 /
 * 「抖音测试号」). Kept strictly separate from {@link BrowserProfileStorePort}: that port owns
 * the encrypted login-state blob, while this one owns the *metadata* the settings centre and
 * the workflow builder see. The split is deliberate — an account environment must never expose
 * a getter for cookies / storage / tokens.
 *
 * Login state is produced **only** by a real interactive login (live-view popup or a runtime
 * login-wall takeover) followed by the system's automatic encrypted write-back through
 * `persistLoginState`. There is intentionally **no** `getState` / `setState` / `export` method
 * here: an agent cannot read, print, forge or bypass login state through this contract.
 *
 * Pure TypeScript only: no Node builtins, no database. The one cross-module type it borrows,
 * {@link BrowserLiveViewTicket}, is itself pure.
 */
import type { BrowserLiveViewTicket } from '../contracts/browser.js';

/** Account lifecycle. `pending_login` = created but not yet logged in. */
export type BrowserAccountStatus = 'active' | 'expired' | 'pending_login';

/**
 * How an account's login state is obtained.
 *
 * `interactive_local` is the only mode selfhost implements (a managed local Chromium window).
 * `cloud_handoff` is reserved for the M2 managed-cloud edition.
 */
export type BrowserAccountLoginMethod = 'interactive_local' | 'cloud_handoff';

/** A workflow / node that references an account environment, for delete confirmation. */
export interface BrowserAccountReferencedWorkflow {
  id: string;
  name: string;
}

/**
 * The metadata for one named browser account environment.
 *
 * `profileKey` is **permanent and immutable** — it participates in the ciphertext AAD, so
 * changing it would orphan the encrypted login state. Renaming only touches `alias`.
 */
export interface BrowserAccountEnvironment {
  /** Immutable identity. Bound into the login-state ciphertext AAD; never editable. */
  profileKey: string;
  /** Human-readable name the operator can rename, e.g. 「抖音主号」. */
  alias: string;
  /** Optional purpose note. Editable, never part of the login state. */
  description?: string;
  workspaceId: string;
  ownerActorId: string;
  /**
   * The site domains this account is logged into (bare hostnames or registrable domains).
   * Used to answer "which accounts belong to this site" (the 3A multi-account check).
   */
  domainBindings: string[];
  status: BrowserAccountStatus;
  /** Last successful active probe. */
  lastVerifiedAt?: string;
  /** Optional soft expiry; an expired account prompts re-login rather than failing the run. */
  expiresAt?: string;
  loginMethod: BrowserAccountLoginMethod;
  /** Managed-cloud profile id (M2). Never login material. */
  remoteProfileRef?: string;
  /** True for a row migrated from a legacy `auto.<domain>` session (not operator-named). */
  legacyAuto: boolean;
  /** Monotonic CAS token for the login-state blob; mirrors the store's `stateVersion`. */
  stateVersion: number;
  /** Workflows that reference this account; drives the reference count and delete warning. */
  referencedWorkflows?: BrowserAccountReferencedWorkflow[];
  createdAt: string;
  updatedAt: string;
}

/**
 * Result of an active status probe.
 *
 * `busy` is a *gentle* retryable hint: the probe hit the concurrent-browser limit and did not
 * change the stored status. `status` is the freshly observed verdict otherwise.
 */
export interface BrowserAccountVerifyResult {
  status: 'active' | 'expired';
  checkedAt: string;
  /** Optional human-readable reason, e.g. which login wall was hit. */
  reason?: string;
  /** True when the probe could not run because of a concurrency cap; retry later. */
  busy?: boolean;
}

/** Parameters for {@link BrowserAccountEnvironmentPort.createPending}. */
export interface CreatePendingBrowserAccountParams {
  alias: string;
  description?: string;
  domainBindings: string[];
  /** Only interactive login can create a real account; cloud handoff is an M2 addition. */
  loginMethod: 'interactive_local';
}

/**
 * The editable subset of an account environment.
 *
 * `profileKey` is deliberately absent: it is immutable after creation.
 */
export interface UpdateBrowserAccountMetadataParams {
  alias?: string;
  description?: string;
  domainBindings?: string[];
}

/**
 * The named browser-account environment store.
 *
 * Note what is missing on purpose: no `getState`, `setState` or `export`. The only write path
 * to login state is the interactive login flow followed by the system's automatic encrypted
 * write-back; this contract only manages the surrounding metadata and lifecycle.
 */
export interface BrowserAccountEnvironmentPort {
  list(): Promise<BrowserAccountEnvironment[]>;
  describe(profileKey: string): Promise<BrowserAccountEnvironment | null>;
  /** Create a `pending_login` placeholder the operator later completes via interactive login. */
  createPending(params: CreatePendingBrowserAccountParams): Promise<BrowserAccountEnvironment>;
  /** Edit alias / description / domain bindings. `profileKey` can never be changed. */
  updateMetadata(
    profileKey: string,
    params: UpdateBrowserAccountMetadataParams,
  ): Promise<BrowserAccountEnvironment>;
  /**
   * Actively probe whether the stored login state still works (read-only navigation).
   *
   * Never returns login material, and never flips a stored status on a `busy` concurrency hit.
   */
  verify(
    profileKey: string,
    actor?: BrowserAccountAuditActor,
  ): Promise<BrowserAccountVerifyResult>;
  /** Issue an interactive live-view / login-wall takeover ticket for a re-login. */
  requestLogin(
    profileKey: string,
    actor?: BrowserAccountAuditActor,
  ): Promise<{ ticket: BrowserLiveViewTicket }>;
  /** Invalidate the account's login state without deleting the row (forces re-login). */
  revoke(profileKey: string, actor?: BrowserAccountAuditActor): Promise<void>;
  /** Delete the account environment and, immediately, its underlying encrypted login state. */
  remove(profileKey: string, actor?: BrowserAccountAuditActor): Promise<void>;
}

/**
 * The real caller identity threaded into a mutating account action so the audit trail records
 * the true actor (Issue #47 P1-1) instead of always claiming the fixed owner. Optional: absent
 * means the store's bound owner acting as a user (hand-built test deps and legacy callers).
 */
export interface BrowserAccountAuditActor {
  actorType: 'user' | 'agent';
  actorId: string;
}

/** Documentation-alignment alias (mirrors the `I*` aliases for the other ports). */
export type IBrowserAccountEnvironment = BrowserAccountEnvironmentPort;
