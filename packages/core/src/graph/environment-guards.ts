/**
 * Code-level hard safety guards for environment variables and browser accounts (Issue #47 §4).
 *
 * These are the "must be enforced in code, not in a prompt" red lines. WP2 (runtime) and WP3
 * (builder / runtime agent tools) call them at every trust boundary; a violation throws an
 * {@link EnvironmentForbiddenError} carrying `statusCode = 403`, which the caller catches and
 * records through {@link AccessAuditPort}. None of these functions reads or writes a value —
 * they only assert that the caller may proceed.
 *
 * Pure TypeScript only: no Node builtins, no database.
 */
import type { AccessAuditAction, AccessAuditTargetKind } from '../ports/audit.js';

/** The actor shape these guards reason about. Agents may never reveal or overwrite secrets. */
export interface EnvironmentGuardActor {
  type: 'user' | 'agent';
  actorId: string;
}

/**
 * The 403 thrown by every guard below.
 *
 * `auditAction` / `auditTargetKind` are an optional hint so the caller can record the matching
 * {@link AccessAuditPort} event without re-deriving what was attempted.
 */
export class EnvironmentForbiddenError extends Error {
  readonly statusCode = 403 as const;
  readonly code = 'environment_forbidden' as const;
  readonly auditAction?: AccessAuditAction;
  readonly auditTargetKind?: AccessAuditTargetKind;

  constructor(
    reason: string,
    audit?: { action?: AccessAuditAction; targetKind?: AccessAuditTargetKind },
  ) {
    super(reason);
    this.name = 'EnvironmentForbiddenError';
    this.auditAction = audit?.action;
    this.auditTargetKind = audit?.targetKind;
  }
}

/**
 * Host process-environment names that must never ride into a sandbox as a raw passthrough.
 *
 * This is defence in depth: the sandbox env is already a fixed allowlist, but a future caller
 * that spreads `process.env` would be caught here. The list is intentionally the well-known
 * host-owned / secret-bearing names, not an exhaustive copy of the environment.
 */
const HOST_PROCESS_ENV_NAMES: ReadonlySet<string> = new Set([
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'PWD',
  'OLDPWD',
  'SHLVL',
  'TMPDIR',
  'TEMP',
  'TMP',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TERM',
  'HOSTNAME',
  'NODE_ENV',
  'NODE_OPTIONS',
  'NODE_PATH',
  'DATABASE_URL',
  'SECONDLOOP_SECRET_KEY',
  'SECONDLOOP_LLM_API_KEY',
]);

/** Prefixes whose presence indicates raw host secrets, never a whitelisted env variable. */
const HOST_PROCESS_ENV_PREFIXES = ['AWS_', 'SECRET_', 'ANTHROPIC_', 'OPENAI_'] as const;

/** An agent may not read a secret value. Only a user-initiated reveal (audited) may. */
export function assertAgentMayNotReadSecret(actor: EnvironmentGuardActor): void {
  if (actor.type === 'agent') {
    throw new EnvironmentForbiddenError('Agent 不得读取敏感环境变量明文', {
      action: 'env.read',
      targetKind: 'env_var',
    });
  }
}

/**
 * An agent may never write a secret *value*.
 *
 * Reached only on the agent write path when a secret would carry a value; an agent may at most
 * create a `pending` placeholder for the operator to fill in the settings centre.
 */
export function assertAgentMayNotWriteSecretValue(): never {
  throw new EnvironmentForbiddenError('Agent 不得写入敏感环境变量的值，只能创建待填写占位', {
    action: 'env.update',
    targetKind: 'env_var',
  });
}

/** An agent may not overwrite an existing secret. */
export function assertAgentMayNotOverwriteSecret(
  actor: EnvironmentGuardActor,
  hasExistingSecret: boolean,
): void {
  if (actor.type === 'agent' && hasExistingSecret) {
    throw new EnvironmentForbiddenError('Agent 不得覆写已有敏感环境变量', {
      action: 'env.update',
      targetKind: 'env_var',
    });
  }
}

/** An agent may not delete any existing environment variable or account environment. */
export function assertAgentMayNotDeleteExisting(actor: EnvironmentGuardActor): void {
  if (actor.type === 'agent') {
    throw new EnvironmentForbiddenError('Agent 不得删除已有环境变量或网站账号环境', {
      action: 'env.delete',
      targetKind: 'env_var',
    });
  }
}

/** An agent may never write or forge browser login state (cookies / storage / token). */
export function assertAgentMayNotWriteLoginState(): never {
  throw new EnvironmentForbiddenError('Agent 不得写入或伪造网站登录态，只能经交互式登录回写', {
    action: 'account.login',
    targetKind: 'browser_account',
  });
}

/** An account environment's `profileKey` participates in the ciphertext AAD and is immutable. */
export function assertProfileKeyImmutable(oldKey: string, newKey: string): void {
  if (oldKey !== newKey) {
    throw new EnvironmentForbiddenError('网站账号环境的 profileKey 创建后永久不可变', {
      targetKind: 'browser_account',
    });
  }
}

/**
 * Business variable key check (Issue #47 P2-5).
 *
 * A user/agent may legitimately name a business secret `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`,
 * `AWS_REGION` or `SECRET_TOKEN`; the container's env is built from the `SECONDLOOP_ENV_*` /
 * `SECRET_PARAM_*` allowlist, so the host `process.env` is already fully isolated. This guard
 * therefore only rejects the literal `process.env` and the exact host-owned names — never the
 * broad host-secret prefixes used by the raw passthrough gate below.
 */
export function assertBusinessEnvKey(key: string): void {
  if (key === 'process.env') {
    throw new EnvironmentForbiddenError('不得将宿主机 process.env 透传给沙盒', {
      action: 'env.read',
      targetKind: 'env_var',
    });
  }
  if (HOST_PROCESS_ENV_NAMES.has(key)) {
    throw new EnvironmentForbiddenError(`不得使用宿主机进程环境变量名 ${key}`, {
      action: 'env.read',
      targetKind: 'env_var',
    });
  }
}

/** The host process `process.env` must never be forwarded wholesale into a sandbox. */
export function assertNoProcessEnvPassthrough(envKeys: readonly string[]): void {
  for (const key of envKeys) {
    if (key === 'process.env') {
      throw new EnvironmentForbiddenError('不得将宿主机 process.env 透传给沙盒', {
        action: 'env.read',
        targetKind: 'env_var',
      });
    }
    if (HOST_PROCESS_ENV_NAMES.has(key)) {
      throw new EnvironmentForbiddenError(
        `不得将宿主机进程环境变量 ${key} 透传给沙盒`,
        { action: 'env.read', targetKind: 'env_var' },
      );
    }
    if (HOST_PROCESS_ENV_PREFIXES.some((prefix) => key.startsWith(prefix))) {
      throw new EnvironmentForbiddenError(
        `不得透传疑似宿主机密钥的环境变量 ${key} 到沙盒`,
        { action: 'env.read', targetKind: 'env_var' },
      );
    }
  }
}

/**
 * Revealing a secret (the eye icon) is a user-only action.
 *
 * Self-hosted operators carry the `owner` role, cloud users `user`; both are human. Anything
 * else (notably an internal agent) is rejected. Extending this set is a deliberate, reviewed
 * change — it is not a place to add a new automated caller.
 */
const HUMAN_REVEAL_ROLES: ReadonlySet<string> = new Set([
  'owner',
  'user',
  'admin',
  'operator',
]);

export function assertUserOnlyReveal(role: string): void {
  if (!HUMAN_REVEAL_ROLES.has(role)) {
    throw new EnvironmentForbiddenError('仅用户可查看敏感环境变量明文', {
      action: 'env.reveal',
      targetKind: 'env_var',
    });
  }
}
