import {
  classifyNavigationTarget,
  isBlockedHostLikelyInternal,
  normalizeHostname,
  type BrowserLocalNetworkMode,
  type BrowserNavigationTargetClass,
} from '@secondloop/core';

/**
 * Local/private network access policy for the self-hosted browser provider.
 *
 * The core `classifyNavigationTarget` pure function owns the classification rules; this module
 * adds the per-session grant bookkeeping and the operator prompt plumbing around it:
 *
 * - `public`: allowed freely (an explicit operator scope is enforced by the provider separately).
 * - `hard_block`: never allowed, never offered to the operator (protocol, cloud metadata,
 *   infrastructure service names and host-side infrastructure ports).
 * - `local_private`: allowed only after an explicit grant — a persisted "allow and remember"
 *   grant, an in-memory session grant for the exact origin, or an operator decision delivered
 *   through the injected `requestAccess` callback.
 *
 * The callback is what the MCP gateway wires to its unified `awaitInterruption` channel; the
 * provider itself has no idea what a checkpoint is.
 */

export interface LocalAccessRequest {
  sessionId: string;
  workspaceId: string;
  ownerActorId: string;
  /** The full URL being requested, for the operator's dialog. */
  url: string;
  /** Normalized origin (`scheme://host[:port]`). */
  origin: string;
  host: string;
  port: number;
  protocol: string;
  /**
   * Present when the request happens during session creation (before the gateway registered it).
   *
   * `itemKey` names the element item, so the gateway matches the *creating* claim of this item
   * instead of denying while a sibling item's session is being created (review 复审 #1).
   */
  runContext?: { runId: string; nodeId: string; attempt: number; itemKey?: string };
  /**
   * Aborted when the navigation that triggered this prompt has already ended (timeout /
   * failure), so the gateway can drop the dangling checkpoint instead of leaving it pending.
   */
  signal?: AbortSignal;
}

export type LocalAccessDecision = 'allow_once' | 'allow_remember' | 'deny';

export type LocalAccessDenyReason = 'invalid_url' | 'hard_block' | 'local_access_denied';

export interface LocalAccessCheckResult {
  allowed: boolean;
  reason?: LocalAccessDenyReason;
  /** Chinese, operator/model-facing explanation; absent when allowed. */
  message?: string;
  targetClass?: BrowserNavigationTargetClass;
  origin?: string;
  host?: string;
  port?: number;
  protocol?: string;
  /** True when the target is container loopback and needs a local TCP relay. */
  needsRelay?: boolean;
}

export interface BrowserTargetClassificationParams {
  url: string;
  mode?: BrowserLocalNetworkMode;
  /** Host-side infrastructure ports hard-blocked for internal / host-interface targets. */
  portBlacklist?: readonly number[] | ReadonlySet<number>;
  /** Non-loopback host interface addresses (os.networkInterfaces()); their blacklisted ports
   * are infrastructure ports too, and their other ports are local_private. */
  hostInterfaceIps?: readonly string[] | ReadonlySet<string>;
}

function toHostSet(
  values: readonly string[] | ReadonlySet<string> | undefined,
): Set<string> {
  const set = new Set<string>();
  if (values === undefined) return set;
  for (const value of values) {
    const normalized = normalizeHostname(value);
    if (normalized !== '') set.add(normalized);
  }
  return set;
}

/**
 * Single classification entry point used by both the provider and this controller.
 *
 * WP0 is moving `portBlacklist` semantics into `classifyNavigationTarget` so it only applies
 * to internal / host-interface hosts (a public site on port 3000 is not infrastructure).
 * Until that lands, calling with the blacklist only for internal / host-interface hosts keeps
 * the behaviour correct against either version of core, with a single call per request.
 */
export function classifyBrowserTarget(
  params: BrowserTargetClassificationParams,
): BrowserNavigationTargetClass {
  const mode = params.mode ?? 'selfhost';
  let host = '';
  try {
    host = normalizeHostname(new URL(params.url).hostname);
  } catch {
    return 'hard_block';
  }
  if (host === '') return 'hard_block';
  const interfaceSet = toHostSet(params.hostInterfaceIps);
  const isHostInterface = interfaceSet.has(host);
  const isInternal = isBlockedHostLikelyInternal(host);
  const base = {
    url: params.url,
    mode,
    ...(params.hostInterfaceIps === undefined ? {} : { hostInterfaceIps: params.hostInterfaceIps }),
  };
  const coreParams = isInternal || isHostInterface
    ? {
        ...base,
        ...(params.portBlacklist === undefined ? {} : { portBlacklist: params.portBlacklist }),
      }
    : base;
  const result = classifyNavigationTarget(
    coreParams as unknown as Parameters<typeof classifyNavigationTarget>[0],
  );
  if (result === 'hard_block') return 'hard_block';
  // The host's own non-loopback interface is local to this machine: a grantable local target
  // (or a hard block in cloud mode) even when its IP is not in an RFC1918 range.
  if (isHostInterface) return mode === 'cloud' ? 'hard_block' : 'local_private';
  return result;
}

export interface LocalAccessControllerOptions {
  mode: BrowserLocalNetworkMode;
  /** Host-side infrastructure ports hard-blocked for every local/private target. */
  blockedPorts: readonly number[] | (() => readonly number[]);
  /** Host non-loopback interface addresses (defaults to none). */
  hostInterfaceIps?: readonly string[] | (() => readonly string[]);
  requestAccess?: (request: LocalAccessRequest) => Promise<LocalAccessDecision>;
  rememberGrant?: (workspaceId: string, ownerActorId: string, origin: string) => Promise<void> | void;
  hasGrant?: (workspaceId: string, ownerActorId: string, origin: string) => Promise<boolean> | boolean;
}

export interface LocalAccessController {
  readonly mode: BrowserLocalNetworkMode;
  setRequestHandler(
    handler: ((request: LocalAccessRequest) => Promise<LocalAccessDecision>) | undefined,
  ): void;
  ensureAccess(params: {
    sessionId: string;
    workspaceId: string;
    ownerActorId: string;
    url: string;
    /** `false` refuses local targets without prompting (used for non-document subresources). */
    allowPrompt?: boolean;
    runContext?: LocalAccessRequest['runContext'];
    /** Aborted when the triggering navigation ends, cancelling the operator prompt. */
    signal?: AbortSignal;
  }): Promise<LocalAccessCheckResult>;
  hasGrant(sessionId: string, origin: string): boolean;
  forgetSession(sessionId: string): void;
}

/** True for container loopback hosts that need the in-container TCP relay to reach the host. */
export function isLoopbackHost(host: string): boolean {
  const normalized = normalizeHostname(host);
  if (normalized === 'localhost' || normalized.endsWith('.localhost')) return true;
  if (normalized === '::1') return true;
  if (/^127\./u.test(normalized)) return true;
  return false;
}

function effectivePort(parsed: URL): number {
  if (parsed.port !== '') return Number(parsed.port);
  return parsed.protocol === 'https:' ? 443 : 80;
}

export function createLocalAccessController(
  options: LocalAccessControllerOptions,
): LocalAccessController {
  /** sessionId -> granted origins for the lifetime of that session. */
  const sessionGrants = new Map<string, Set<string>>();
  let requestHandler = options.requestAccess;

  function blockedPorts(): readonly number[] {
    return typeof options.blockedPorts === 'function'
      ? options.blockedPorts()
      : options.blockedPorts;
  }

  function hostInterfaceIps(): readonly string[] {
    if (options.hostInterfaceIps === undefined) return [];
    return typeof options.hostInterfaceIps === 'function'
      ? options.hostInterfaceIps()
      : options.hostInterfaceIps;
  }

  function addSessionGrant(sessionId: string, origin: string): void {
    let set = sessionGrants.get(sessionId);
    if (set === undefined) {
      set = new Set<string>();
      sessionGrants.set(sessionId, set);
    }
    set.add(origin);
  }

  return {
    mode: options.mode,

    setRequestHandler(handler) {
      requestHandler = handler;
    },

    hasGrant(sessionId, origin) {
      return sessionGrants.get(sessionId)?.has(origin) ?? false;
    },

    forgetSession(sessionId) {
      sessionGrants.delete(sessionId);
    },

    async ensureAccess(params): Promise<LocalAccessCheckResult> {
      let parsed: URL;
      try {
        parsed = new URL(params.url);
      } catch {
        return {
          allowed: false,
          reason: 'invalid_url',
          message: `无法解析网址：${params.url}`,
        };
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return {
          allowed: false,
          reason: 'hard_block',
          message: `禁止访问该协议（仅允许 http/https）：${params.url}`,
        };
      }
      const host = normalizeHostname(parsed.hostname);
      const origin = parsed.origin;
      const port = effectivePort(parsed);
      const protocol = parsed.protocol;

      const targetClass = classifyBrowserTarget({
        url: params.url,
        mode: options.mode,
        portBlacklist: blockedPorts(),
        hostInterfaceIps: hostInterfaceIps(),
      });
      if (targetClass === 'hard_block') {
        return {
          allowed: false,
          reason: 'hard_block',
          targetClass,
          origin,
          host,
          port,
          protocol,
          message: `禁止访问该地址：${origin}（属于禁止访问的内部地址、元数据地址或本机基础设施端口，不可放行）`,
        };
      }
      if (targetClass === 'public') {
        return {
          allowed: true,
          targetClass,
          origin,
          host,
          port,
          protocol,
          needsRelay: false,
        };
      }

      // local_private
      const needsRelay = isLoopbackHost(host);
      const allowedResult: LocalAccessCheckResult = {
        allowed: true,
        targetClass,
        origin,
        host,
        port,
        protocol,
        needsRelay,
      };
      if (sessionGrants.get(params.sessionId)?.has(origin) === true) return allowedResult;

      if (options.hasGrant !== undefined) {
        let persisted = false;
        try {
          persisted = await options.hasGrant(params.workspaceId, params.ownerActorId, origin);
        } catch {
          persisted = false;
        }
        if (persisted) {
          addSessionGrant(params.sessionId, origin);
          return allowedResult;
        }
      }

      const signal = params.signal;
      const aborted = (): boolean => signal !== undefined && signal.aborted === true;
      if (aborted()) {
        return {
          allowed: false,
          reason: 'local_access_denied',
          targetClass,
          origin,
          host,
          port,
          protocol,
          message: `导航已结束，已取消对本地地址 ${origin} 的授权等待`,
        };
      }
      if (params.allowPrompt === false || requestHandler === undefined) {
        return {
          allowed: false,
          reason: 'local_access_denied',
          targetClass,
          origin,
          host,
          port,
          protocol,
          message: `已拒绝访问本地地址 ${origin}（未获得授权）`,
        };
      }

      let decision: LocalAccessDecision;
      try {
        decision = await requestHandler({
          sessionId: params.sessionId,
          workspaceId: params.workspaceId,
          ownerActorId: params.ownerActorId,
          url: params.url,
          origin,
          host,
          port,
          protocol,
          ...(params.runContext === undefined ? {} : { runContext: params.runContext }),
          ...(params.signal === undefined ? {} : { signal: params.signal }),
        });
      } catch {
        decision = 'deny';
      }
      if (aborted()) decision = 'deny';
      if (decision === 'allow_once' || decision === 'allow_remember') {
        addSessionGrant(params.sessionId, origin);
        if (decision === 'allow_remember' && options.rememberGrant !== undefined) {
          try {
            await options.rememberGrant(params.workspaceId, params.ownerActorId, origin);
          } catch {
            // Persisting the grant is best-effort: the session grant still lets this run proceed.
          }
        }
        return allowedResult;
      }
      return {
        allowed: false,
        reason: 'local_access_denied',
        targetClass,
        origin,
        host,
        port,
        protocol,
        message: `用户拒绝了访问本地地址 ${origin}`,
      };
    },
  };
}
