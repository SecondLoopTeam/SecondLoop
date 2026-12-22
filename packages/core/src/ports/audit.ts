/**
 * The access-audit port (Issue #47 §1).
 *
 * Records who touched which environment variable / browser account and what they did, so the
 * settings centre can show an audit trail and the security review has evidence. The one hard
 * rule it documents is that an event carries **no value** — never a plaintext, never a
 * ciphertext, never cookie / storage material. `targetKey` names the variable or account, and
 * `meta` holds only non-sensitive context (e.g. a reason code).
 *
 * Pure TypeScript only: no Node builtins, no database.
 */

/** The auditable actions across environment variables and browser accounts. */
export type AccessAuditAction =
  | 'env.list'
  | 'env.read'
  | 'env.create'
  | 'env.update'
  | 'env.rollback'
  | 'env.delete'
  | 'env.reveal'
  | 'account.list'
  | 'account.read'
  | 'account.verify'
  | 'account.login'
  | 'account.delete'
  | 'browser.trust.save'
  | 'proxy.list'
  | 'proxy.create'
  | 'proxy.update'
  | 'proxy.delete'
  | 'proxy.test'
  | 'proxy.trust.invalidate';

/** Which kind of target an event is about. */
export type AccessAuditTargetKind = 'env_var' | 'browser_account' | 'proxy';

/** A recorded audit event. Deliberately has no value-bearing field. */
export interface AccessAuditEvent {
  id: string;
  workspaceId: string;
  actorType: 'user' | 'agent';
  actorId: string;
  action: AccessAuditAction;
  targetKind: AccessAuditTargetKind;
  /** The variable key or account profileKey. Never a value. */
  targetKey: string;
  runId?: string;
  workflowId?: string;
  /** Non-sensitive context only (reason codes, counts). Must never carry a value. */
  meta?: Record<string, unknown>;
  createdAt: string;
}

/** Parameters for {@link AccessAuditPort.record}. */
export interface AccessAuditRecordParams {
  workspaceId: string;
  actorType: 'user' | 'agent';
  actorId: string;
  action: AccessAuditAction;
  targetKind: AccessAuditTargetKind;
  targetKey: string;
  runId?: string;
  workflowId?: string;
  meta?: Record<string, unknown>;
}

/** Parameters for {@link AccessAuditPort.list}. */
export interface AccessAuditListParams {
  workspaceId: string;
  targetKind?: AccessAuditTargetKind;
  /** Filter to one variable / account. */
  targetKey?: string;
  /** Newest-first cap. */
  limit?: number;
}

/** The access-audit store. Never stores or returns a value — only what happened to what. */
export interface AccessAuditPort {
  record(params: AccessAuditRecordParams): Promise<AccessAuditEvent>;
  list(params: AccessAuditListParams): Promise<AccessAuditEvent[]>;
}

/** Documentation-alignment alias (mirrors the `I*` aliases for the other ports). */
export type IAccessAudit = AccessAuditPort;
