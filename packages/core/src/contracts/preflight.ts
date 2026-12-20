import type { ProviderRole, SettingsResponse, SkillSummary } from '../api/contract.js';
import type { BrowserProfileSummary } from './browser.js';
import type { BlackboardSnapshot, GraphIR } from './graph.js';

/**
 * The pure contracts behind the pre-run check.
 *
 * The workbench runs this before starting a run: blocking items must be fixed first, while
 * suggestions are the operator's call. Every item carries an optional direct action so the
 * dialog can jump to the real node, edge, model setting or browser account.
 */

export type PreflightSeverity = 'block' | 'suggest';

export type PreflightCategory = 'structure' | 'type' | 'model' | 'skill' | 'browser' | 'fields';

export type PreflightAction =
  | { kind: 'focus'; nodeId?: string; edgeIds: string[] }
  | { kind: 'open-models'; role?: ProviderRole }
  | { kind: 'open-accounts'; profileKey?: string }
  | { kind: 'retry-skills' };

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
}
