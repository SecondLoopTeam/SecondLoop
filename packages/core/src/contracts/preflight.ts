import type { ProviderRole, SettingsResponse, SkillSummary } from '../api/contract.js';
import type { BrowserProfileSummary } from './browser.js';
import type { BlackboardSnapshot, GraphIR } from './graph.js';
import type { ModelAlternative, ModelPreflightAffectedStep } from './model-lifecycle.js';

/**
 * The pure contracts behind the pre-run check.
 *
 * The workbench runs this before starting a run: blocking items must be fixed first, while
 * suggestions are the operator's call. Every item carries an optional direct action so the
 * dialog can jump to the real node, edge, model setting or browser account.
 */

export type PreflightSeverity = 'block' | 'suggest';

export type PreflightCategory =
  | 'structure'
  | 'type'
  | 'model'
  | 'skill'
  | 'browser'
  | 'fields'
  | 'proxy'
  | 'mcp';

export type PreflightAction =
  | { kind: 'focus'; nodeId?: string; edgeIds: string[] }
  | { kind: 'open-models'; role?: ProviderRole }
  | { kind: 'open-accounts'; profileKey?: string }
  | { kind: 'open-proxy' }
  | { kind: 'retry-skills' }
  // Issue #89: jump to the MCP settings section / open the AI re-adapt flow for one MCP step.
  | { kind: 'open-mcp'; serverId?: string }
  | { kind: 'adapt-mcp-step'; nodeId: string };

export interface PreflightItem {
  id: string;
  severity: PreflightSeverity;
  category: PreflightCategory;
  title: string;
  message: string;
  action?: PreflightAction;
  /**
   * For an `account_ambiguous` block (3A): the candidate account aliases the operator must
   * choose between. Absent on every other item. Machine-readable so the dialog can offer an
   * in-place choice without re-parsing the message.
   */
  candidates?: readonly string[];
  /**
   * For a model preflight block (Issue #64): the affected steps with their Chinese reason and
   * same-kind ready replacements. Optional and additive so every older preflight caller keeps
   * compiling and existing item shapes are unchanged.
   */
  affectedSteps?: ModelPreflightAffectedStep[];
  alternatives?: ModelAlternative[];
}

/**
 * The subset of a browser account environment the pre-run check reasons about (3A).
 *
 * Structurally satisfied by `BrowserAccountEnvironment`, so callers pass that value directly
 * without this contract importing the port (which would invert the contracts → ports layering).
 */
export interface PreflightBrowserAccount {
  profileKey: string;
  alias: string;
  domainBindings: string[];
  status: 'active' | 'expired' | 'pending_login';
  legacyAuto: boolean;
}

export interface PreflightReport {
  blocks: PreflightItem[];
  suggestions: PreflightItem[];
  blockedEdgeIds: string[];
}

/** The three egress destinations a site rule or the global default can name. */
export type PreflightProxyEgressKind = 'direct' | 'node' | 'pool';

/**
 * The proxy/egress facts the pre-run check reasons about (Issue #57).
 *
 * `available` is whether the named egress can currently serve a connection: `direct` is always
 * available; a `node` / `pool` may be disabled, unhealthy or fully evicted. A site rule whose
 * egress is unavailable and explicitly bound blocks the run; an unavailable global default is
 * only a suggestion.
 */
export interface PreflightProxyInput {
  defaultEgress: { kind: PreflightProxyEgressKind; available: boolean };
  siteRules: Array<{ domain: string; egressKind: PreflightProxyEgressKind; available: boolean }>;
  /**
   * True when the active egress resolves DNS at a remote third-party proxy. Drives the
   * transparency suggestion: 「远端 DNS 代理，内网 IP 校验由代理侧承担」.
   */
  remoteDns?: boolean;
}

export interface PreflightInput {
  graph: GraphIR;
  settings: SettingsResponse | null;
  skills: readonly SkillSummary[];
  skillsUnavailable: boolean;
  browserProfiles: readonly BrowserProfileSummary[];
  /**
   * The draft's blackboard, when available.
   *
   * Optional so existing callers keep compiling; the empty-value / pending-asset checks (2A,
   * implemented in WP4) read this and emit `suggest`-level items rather than hard blocks.
   */
  blackboard?: BlackboardSnapshot;
  /**
   * The workspace's named browser account environments (Issue #47 3A), when available.
   *
   * Optional and additive: absent means the pre-run check keeps its legacy behaviour (only the
   * `browserProfiles` hints). When present it adds the `account_ambiguous` / `account_missing` /
   * `account_expired` / `account_pending_login` findings.
   */
  accounts?: readonly PreflightBrowserAccount[];
  /**
   * The workspace's proxy / egress state (Issue #57), when available.
   *
   * Optional and additive: absent means no proxy findings are emitted, so every existing
   * caller keeps its behaviour. When present it adds the `proxy-unavailable` suggestion and
   * the `proxy-required` block.
   */
  proxy?: PreflightProxyInput;
}
