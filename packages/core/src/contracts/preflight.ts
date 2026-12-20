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
}
