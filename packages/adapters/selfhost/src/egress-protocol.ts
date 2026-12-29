import type { ProxyRuleView, SelectEgressInput } from '@secondloop/core';

/**
 * Shared egress policy vocabulary (Issue #57).
 *
 * Container-only SOCKS5 handshake framing and relay constants were removed with the Docker
 * browser runtime (#187); what remains is the policy snapshot carried in browser MCP token
 * claims plus the session policy shape the local browser rules guard still consumes.
 */

export type EgressMode = 'direct' | 'relay';

/**
 * The egress policy stamp one browser session is created with (Issue #57 M3a).
 *
 * Frozen at step dispatch, carried in the Browser MCP token claims, and handed to the provider
 * as the session's `egress`. It holds no credential: a node is named by id.
 */
export interface EgressPolicySnapshot {
  /** `direct` keeps today's behaviour; `relay` sends every HTTP(S) CONNECT through the relay. */
  mode: EgressMode;
  /** Relay port the browser would dial. `0` unless `mode` is `relay`. */
  relayPort: number;
  /** Version of the site-rule snapshot the policy was frozen from (audit / event payloads). */
  ruleSetVersion: string;
  /** Version of the workspace settings snapshot (audit / event payloads). */
  settingsVersion: string;
  /** The route `selectEgress` resolved for this session (the workspace default). */
  kind: 'direct' | 'node' | 'pool';
  /** Node / pool id when `kind` is `node` / `pool`. */
  targetId?: string;
  /** Sticky subject (device-trust / account key) for a pool selection. */
  subjectKey?: string;
  /** True when the selected node resolves DNS at the remote proxy (class R). */
  remoteDns?: boolean;
}

/**
 * The frozen policy one session is bound to.
 *
 * `routing` is the whole decision input (`defaultEgress` + site rules), not a pre-computed
 * choice: one browser session may hit different routes per hostname.
 */
export interface EgressSessionPolicy {
  sessionId: string;
  workspaceId: string;
  /** Site rules plus the session's own egress as the default. */
  routing: SelectEgressInput;
  /** Sticky subject (device-trust / account key) for a pool selection. */
  subjectKey?: string;
  /** When non-empty, every target must match this domain scope. */
  allowedDomains?: readonly string[];
  /** True when the selected destination resolves DNS at the remote proxy (class R). */
  remoteDns: boolean;
  /** Optional per-route remote-DNS resolver; absent falls back to `remoteDns`. */
  remoteDnsFor?: (selection: import('@secondloop/core').ProxyEgressSelection) => boolean | undefined;
}

/** The routing snapshot for one session, from the session's own egress plus workspace rules. */
export function routingForSession(params: {
  egressKind: 'direct' | 'node' | 'pool';
  targetId?: string;
  rules?: readonly ProxyRuleView[];
}): SelectEgressInput {
  const rules = params.rules ?? [];
  const defaultEgress =
    params.egressKind === 'direct'
      ? { kind: 'direct' as const }
      : {
          kind: params.egressKind,
          ...(params.targetId === undefined ? {} : { targetId: params.targetId }),
        };
  return { defaultEgress, rules };
}
