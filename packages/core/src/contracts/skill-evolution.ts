/**
 * Shared contracts for Issue #42: self-hosted, non-public Skill evolution after a run.
 *
 * The paradigm: a non-public Skill is a `SKILL.md` body plus companion scripts under
 * `scripts/`, always driven by a live agent. After a run the control plane aggregates a
 * compact, container-level process summary into `skill_run_insights`; a pure decision
 * (`shouldEvolve`, WP4) selects the runs worth evolving; the engine (WP5) self-tests a
 * candidate package in a throwaway container and records a proposal; the operator accepts,
 * rejects, or later restores the node's previous variant (WP6 routes, WP7 canvas).
 *
 * Everything that crosses a work-package boundary lives here so WP1–WP7 cannot drift: the
 * constants the container harness, the control plane and the canvas all read; the
 * {@link SkillVariantPackage} a proposal proposes and restores; the process-summary payload
 * the container emits ({@link SkillProcessSummary}); the insights row shape; and the locked
 * HTTP surface for the evolution panel. WP6 only implements the route handlers and WP7 only
 * consumes them — neither redefines a shape declared here.
 */
import type { BlackboardSnapshot, GraphIR } from './graph.js';
import type { GraphDiff } from './mutation.js';
import { canonicalJson, sha256Hex } from '../crypto/index.js';

/**
 * The single tool a Skill script is run through.
 *
 * Gate rule (enforced at run time by WP2/WP3, never here): a non-public variant that carries
 * a non-empty `scripts` map is **automatically granted** this tool for its step, even when
 * the skill's `allowedTools` does not list it — the scripts ARE the skill's companion files,
 * so demanding a redundant opt-in would only let the model write dead code. `allowedTools`
 * remains the explicit gate for every other tool. `skill-creator` and the evolution engine
 * (WP5) also write this name into `allowedTools` when they author a script, so the rendered
 * skill declaration is honest on its own.
 */
export const SKILL_EVOLVE_TOOL_NAME = 'run_skill_script';

/** Hard byte budget (UTF-8) for one script file in a variant package. */
export const SKILL_SCRIPT_MAX_BYTES = 128 * 1024;

/** Hard byte budget (UTF-8) for the whole variant package: every script plus the body. */
export const SKILL_VARIANT_MAX_BYTES = 512 * 1024;

/** Default wall-clock limit for one `run_skill_script` invocation. */
export const SKILL_SCRIPT_TIMEOUT_MS = 30_000;

/** The most stdout one script run may return to the model (excess is truncated). */
export const SKILL_SCRIPT_STDOUT_MAX_BYTES = 16 * 1024;

/** The most stderr one script run may return to the model (excess is truncated). */
export const SKILL_SCRIPT_STDERR_MAX_BYTES = 16 * 1024;

/**
 * Wall-clock budget of the throwaway container that self-tests a candidate variant (WP5)
 * before the proposal is shown to the operator. Longer than a script run on purpose: it
 * covers the harness boot, seeding the real upstream input and running the candidate.
 */
export const SKILL_EVOLVE_SELF_TEST_TIMEOUT_MS = 60_000;

/** Inngest event that asks the evolution engine to inspect a finished run. */
export const SKILL_EVOLVE_REQUESTED_EVENT = 'secondloop/skill.evolve.requested';

/**
 * One self-contained variant of a non-public Skill: the `SKILL.md` body and its companion
 * scripts.
 *
 * `scripts` is keyed by the file name inside the variant's `scripts/` directory (e.g.
 * `normalize-likes.mjs`) and maps to the full UTF-8 source. It is the **authoritative whole set** for
 * the variant — never overlaid on a public base directory and never a delta — so a key that
 * disappears from the map is a deleted script. The same shape is the grantable unit of the
 * proposal table's `previousVariant`/`proposedVariant` jsonb columns and the payload the
 * accept/restore routes write onto the step node.
 */
export interface SkillVariantPackage {
  skillMarkdown: string;
  scripts: Record<string, string>;
}

/** The fields of a variant package a diff needs; either side may be absent. */
export interface SkillVariantSnapshot {
  skillMarkdown?: string;
  scripts?: Record<string, string>;
}

/**
 * File-level difference between two variant packages.
 *
 * Script names are sorted so the mutation diff (WP0) and the proposal view (WP6) produce the
 * same value for the same pair. `skillMarkdownChanged` is true only when the `SKILL.md` body
 * text actually differs.
 */
export interface SkillPackageDiff {
  skillMarkdownChanged: boolean;
  scripts: {
    added: string[];
    updated: string[];
    removed: string[];
  };
}

/**
 * Compare two variant snapshots, treating `scripts` as the authoritative whole set.
 *
 * Pure and deterministic. A missing side diffs as an empty package (no body, no scripts),
 * which is what makes the first fork report every script as `added` and dropping a variant
 * report every script as `removed`.
 */
export function diffSkillVariants(
  before: SkillVariantSnapshot | undefined,
  after: SkillVariantSnapshot | undefined,
): SkillPackageDiff {
  const beforeScripts = before?.scripts ?? {};
  const afterScripts = after?.scripts ?? {};
  const added: string[] = [];
  const updated: string[] = [];
  const removed: string[] = [];
  for (const name of Object.keys(afterScripts).sort()) {
    if (!Object.hasOwn(beforeScripts, name)) added.push(name);
    else if (beforeScripts[name] !== afterScripts[name]) updated.push(name);
  }
  for (const name of Object.keys(beforeScripts).sort()) {
    if (!Object.hasOwn(afterScripts, name)) removed.push(name);
  }
  return {
    skillMarkdownChanged: (before?.skillMarkdown ?? '') !== (after?.skillMarkdown ?? ''),
    scripts: { added, updated, removed },
  };
}

/**
 * How a recorded Skill run ended.
 *
 * `stalled_resumed` and `takeover_resumed` are distinct from plain `succeeded` because a
 * run that only finished after a human unblocked it is evidence the skill's own instructions
 * or scripts were insufficient — exactly the signal evolution should learn from.
 */
export type SkillRunOutcome =
  | 'succeeded'
  | 'failed'
  | 'timed_out'
  | 'aborted'
  | 'stalled_resumed'
  | 'takeover_resumed';

/** The kind of one step in a container-level process summary. */
export type SkillProcessStepKind = 'tool' | 'script' | 'assistant';

/**
 * One compact step of what the container actually did.
 *
 * `inputShape`/`resultShape` are shapes, not payloads (e.g. `"{url:string,tags:string[]}"`),
 * and `error` is already scrubbed. There is deliberately no field for a raw tool result, a
 * binary body or a secret plaintext: this is a structure digest, not a log.
 */
export interface SkillProcessSummaryStep {
  kind: SkillProcessStepKind;
  /** Tool name, script file name, or assistant phase label. */
  name: string;
  ok?: boolean;
  error?: string;
  inputShape?: string;
  resultShape?: string;
}

/**
 * The container-level compact step-level process summary (Issue #42, "2A desensitised
 * process summary", not a 2B coarse log).
 *
 * Emitted by `skill-runner` on finish as the job result's `processSummary` payload, carried
 * verbatim through the sandbox callback (`SandboxJobCallbackBody.processSummary`) into
 * `sandbox_results.process_summary` (WP2/WP4), and aggregated into
 * `skill_run_insights.summary` (WP4). It records the order of key tool/script calls, the
 * compact shapes of their inputs and results, errors and retries, and the structure of the
 * produced JSON — with no secret plaintext and no binary originals.
 */
export interface SkillProcessSummary {
  version: 1;
  steps: SkillProcessSummaryStep[];
  /** How many times a step was retried (script re-run or self-test fix round). */
  retries?: number;
  /** Shape of the JSON the step finally produced, when applicable (keys/types, no values). */
  outputStructure?: unknown;
  /** True when the steps read like a repeated mechanical sequence a script could replace. */
  repeatedMechanicalOpsHint?: boolean;
}

/**
 * The `signals` jsonb of one `skill_run_insights` row.
 *
 * Plain booleans and counts so {@link shouldEvolve} (WP4) is a pure, table-testable decision
 * over recorded facts: no re-parsing of `summary` and no second read of the container log.
 */
export interface SkillRunSignals {
  outcome: SkillRunOutcome;
  /** A tool call in the run returned an error. */
  hasToolError: boolean;
  /** A companion script failed or timed out. */
  hasScriptErrorOrTimeout: boolean;
  /** The step parked on a `stalled` checkpoint at least once. */
  hadStall: boolean;
  /** An operator takeover or hint was applied to resume the step. */
  hadTakeoverOrHint: boolean;
  /** The run was aborted (operator stop, budget, or kill). */
  aborted: boolean;
  /** The failure looks like upstream/external noise (network 5xx, rate limit) rather than the skill. */
  externalNoise: boolean;
  /**
   * The failure is a non-skill infrastructure fault (model provider/runtime unavailable,
   * container OOM/start failure, browser/CDP crash). Unlike recoverable upstream noise, this
   * is never evidence about the skill even when a tool call surfaced it.
   */
  nonSkillFailure?: boolean;
  /** The summary carried `repeatedMechanicalOpsHint`. */
  repeatedMechanicalOps: boolean;
  /**
   * How many scripts the latest draft variant already has (0 = none to reuse).
   * `snapshotScriptCount` keeps the frozen run snapshot's count for diagnosis.
   */
  existingScriptCount: number;
  /**
   * A tool error that actually hurt this attempt (Issue #68): the node's final outcome was not
   * `succeeded`, no successful tool call followed the error on the same node (not self-healed),
   * or the error belongs to a script/stall/takeover. Recovers-only probe errors such as a
   * bypassed `read_file ENOENT` in a succeeded run stay `false`; `hasToolError` still records
   * that some tool call failed for display.
   */
  fatalToolError?: boolean;
  /** Count of failed tool calls that were later recovered by a successful tool call in a succeeded run. */
  recoverableProbeErrors?: number;
  /** Script count in the frozen run snapshot (diagnostic companion to `existingScriptCount`). */
  snapshotScriptCount?: number;
  /**
   * True when the step definition changed after the last applied evolution, allowing Case B to
   * fire once even when `existingScriptCount > 0` (Issue #68 definition fingerprint unlock).
   */
  unlockedByDefinitionChange?: boolean;
}

/**
 * One row of `skill_run_insights`, the per-attempt evidence table (Issue #42).
 *
 * Unique on `(runId, nodeId, attempt)`: one attempt is recorded once, so a replayed callback
 * cannot double-count evidence.
 */
export interface SkillRunInsights {
  id: string;
  workspaceId: string;
  runId: string;
  nodeId: string;
  attempt: number;
  skillId: string;
  skillVersion: string;
  /** The draft-private variant that ran, or `null` when a public skill ran directly. */
  variantId: string | null;
  outcome: SkillRunOutcome;
  /** Why this attempt was recorded/considered for evolution; `null` when nothing triggered it. */
  triggerReason: string | null;
  /**
   * The aggregated container-level process summary for this attempt (WP4 folds the run's
   * `sandbox_results.process_summary` payloads into one value of this shape). Compact and
   * desensitised — never a raw container log.
   */
  summary: SkillProcessSummary;
  signals: SkillRunSignals;
  /** Drizzle timestamps are `Date`; the HTTP views below serialise it as an ISO string. */
  createdAt: Date;
}

/** Lifecycle of one `skill_evolution_proposals` row. Closed set. */
export type SkillEvolutionProposalStatus =
  | 'pending'
  | 'applied'
  | 'rejected'
  | 'superseded'
  | 'rolled_back';

/**
 * Where one `skill_evolution_proposals` row came from (closed set, Issue #146).
 *
 * `auto_evolution` is the system's own optimisation suggestion. `step_fix` is a fix the
 * operator produced from a failure diagnosis. The two never share a view: the automatic
 * evolution surface filters strictly to `auto_evolution`, so a user fix never masquerades as
 * an automatic optimisation.
 */
export const SKILL_PROPOSAL_ORIGINS = ['auto_evolution', 'step_fix'] as const;
export type SkillProposalOrigin = (typeof SKILL_PROPOSAL_ORIGINS)[number];

/**
 * Lifecycle of one `skill_evolution_attempts` row. Closed set.
 *
 * Execution states (`running`, `failed`, `skipped`) live on attempts, not on proposals:
 * a proposal is a user-visible suggestion/decision, while an attempt records what the
 * evolution engine actually did for one `(run, node, attempt, itemKey)`.
 */
export type SkillEvolutionAttemptStatus =
  | 'running'
  | 'applied'
  | 'pending'
  | 'failed'
  | 'skipped';

/** One execution attempt of the evolution engine, as the HTTP records surface returns it. */
export interface SkillEvolutionAttemptView {
  id: string;
  nodeId: string;
  runId: string;
  attempt: number;
  /** Per-item identity (Issue #52 stage B); absent for a whole-step attempt. */
  itemKey?: string;
  status: SkillEvolutionAttemptStatus;
  /** Machine-readable reason code (e.g. `pending_unreviewed`, `repair_brake`). */
  reasonCode?: string;
  /** Operator-facing Chinese explanation of the reason/skip/failure. */
  reasonMessage?: string;
  gateStatus?: string;
  /** Structured gate outcome (failures, degraded replay flag, manifest check, ...). */
  gateSummary?: Record<string, unknown>;
  rounds?: number;
  durationMs?: number;
  createdAt: string;
  finishedAt?: string;
  /** ISO timestamp the operator acknowledged (read) this record; absent while unread. */
  acknowledgedAt?: string;
}

/**
 * One row of `skill_evolution_proposals`: a single node's proposed variant change.
 *
 * `previousVariant` is a complete snapshot of the node's package before the change — the
 * exact `{ skillMarkdown, scripts }` pair. That is what makes "restore previous version" a
 * single-node atomic mutation of THIS node's snapshot (which itself pushes an undo entry)
 * rather than a global draft undo that would also revert later edits the operator made to
 * other nodes.
 *
 * `baseRevision` is the draft revision the proposal was computed against; `preChangeRevision`
 * is the revision captured immediately before the apply landed (the undo row's revision).
 */
export interface SkillEvolutionProposal {
  id: string;
  workspaceId: string;
  graphId: string;
  nodeId: string;
  baseRevision: number;
  preChangeRevision: number;
  previousVariant: SkillVariantPackage;
  proposedVariant: SkillVariantPackage;
  summary: string;
  status: SkillEvolutionProposalStatus;
  /** Where this proposal came from (Issue #146). */
  origin: SkillProposalOrigin;
  /** Why an expired proposal was retired (`superseded_by_user_edit`, ...), when applicable. */
  expiredReason?: string;
  createdAt: Date;
}

/** One proposal as the HTTP surface returns it (timestamps ISO strings, diff precomputed). */
export interface SkillEvolutionProposalView {
  id: string;
  workspaceId: string;
  graphId: string;
  nodeId: string;
  baseRevision: number;
  preChangeRevision: number;
  previousVariant: SkillVariantPackage;
  proposedVariant: SkillVariantPackage;
  /** File-level change between `previousVariant` and `proposedVariant` (same function as the mutation diff). */
  skillPackageDiff: SkillPackageDiff;
  /** Operator-facing one-line Chinese explanation of the proposal. */
  summary: string;
  status: SkillEvolutionProposalStatus;
  /** Where this proposal came from (Issue #146): `auto_evolution` or `step_fix`. */
  origin: SkillProposalOrigin;
  /** Why an expired proposal was retired (`superseded_by_user_edit`, ...), when applicable. */
  expiredReason?: string;
  createdAt: string;
  /** ISO timestamp the operator acknowledged (read) this record; absent while unread. */
  acknowledgedAt?: string;
  /** The run whose insight asked for this evolution (joined from the source attempt). */
  sourceRunId?: string;
  /** The execution attempt that produced this proposal, pointing at `skill_evolution_attempts.id`. */
  sourceAttemptId?: string;
  /** Step-definition fingerprint when the proposal was generated (Issue #68). */
  definitionFingerprint?: string;
  /**
   * The variant baseline frozen in the run snapshot this proposal was computed from.
   * `previousVariant` remains the real pre-apply draft package, so a diff can tell
   * "what the run used" apart from "what the draft held when apply landed".
   */
  baseVariant?: SkillVariantPackage;
}

/**
 * One row of the merged records surface (Issue #68): a proposal or an attempt.
 *
 * The records list merges "every proposal, in any status" with "the attempts that have no
 * proposal of their own" (`failed` and `running`), because those are the execution states
 * the operator needs to see in the drawer. Applied/pending/skipped attempts are left out so
 * they never duplicate the proposal row they produced; the detail route accepts either an
 * `sep-…` proposal id or a `sea:…` attempt id.
 */
export type SkillEvolutionRecordView =
  | ({ kind: 'proposal' } & SkillEvolutionProposalView)
  | ({ kind: 'attempt' } & SkillEvolutionAttemptView);

/**
 * The applied state of one node, as `GET /workbench/evolution` reports it.
 *
 * Carries the `previousVariant` snapshot so the canvas can show what "一键恢复上一版" would
 * restore without a second request.
 */
export interface SkillEvolutionAppliedState {
  proposalId: string;
  /** The variant id the apply wrote on the node (by convention `${nodeId}-variant`). */
  variantId: string;
  /** One-line Chinese summary of what the applied variant changed. */
  summary: string;
  /** The pre-change snapshot; the exact package `POST /workbench/evolution/restore` puts back. */
  previousVariant: SkillVariantPackage;
  /** ISO timestamp the applied proposal was created (the proposal row's `createdAt`). */
  createdAt: string;
  /**
   * The applied proposal's source origin (Issue #147 P1-1). Optional to stay compatible with
   * older fixtures/serialization; consumers must fail closed (only `auto_evolution` may be
   * presented as an automatic optimisation) when it is absent.
   */
  origin?: SkillProposalOrigin;
}

/**
 * One node's evolution state.
 *
 * `pending` is the single undecided proposal for the node; `applied` is the last proposal the
 * operator accepted and that is still in effect. `POST /workbench/evolution/restore` applies
 * `applied.previousVariant` to the node and marks that proposal `rolled_back` (no longer in
 * effect), so both fields can be absent afterwards.
 */
export interface SkillEvolutionNodeState {
  applied?: SkillEvolutionAppliedState;
  pending?: SkillEvolutionProposalView;
  /** In-flight evolution for this node (claim held and a `running` attempt exists). */
  running?: {
    attemptId: string;
    startedAt: string;
    /**
     * Last lease that expired without releasing (previous attempt was interrupted). When
     * present the run is no longer active; `latestAttempt` still names the newest record.
     */
    lastInterrupted?: { acquiredAt: string; expiredAt: string };
  };
  /**
   * The node's newest non-`skipped` execution attempt (newest by `createdAt` desc). `skipped`
   * rows are guard footprints (e.g. `min_interval`), not outcomes, so they never become
   * `latestAttempt`; absent when the node has no non-skipped attempt. Lets the canvas card
   * show the four states (`running` / `applied` / `pending` / `failed`) without a second
   * request.
   */
  latestAttempt?: SkillEvolutionAttemptView;
  /**
   * The node's most recent attempts (newest first, at most 20), including `skipped` rows for
   * history/debugging (`latestAttempt` is the newest non-skipped one).
   */
  attempts?: SkillEvolutionAttemptView[];
  /**
   * Records the operator has not read yet: `applied`/`pending` proposals with no
   * `acknowledgedAt`, plus `failed` attempts with no `acknowledgedAt`.
   */
  unreadCount?: number;
  /**
   * Issue #107 Wave 0: the node's current immutable active version (from the pointer table).
   * Present only when a `skill_version_pointers` row names an `active_version_id`.
   */
  activeVersion?: SkillVersionView;
  /**
   * Issue #107 Wave 0: the node's registered immutable versions, newest first. Bounded by the
   * route, absent when the node has none.
   */
  versions?: SkillVersionView[];
  /** Issue #107 Wave 0: the node's newest controlled trial, when one exists. */
  trial?: SkillVersionTrialView;
  /** Issue #107 Wave 0: the node's most recent rollback event, when one exists. */
  lastRollback?: SkillVersionEvent;
  /** Issue #107 Wave 0: the evolution anti-oscillation freeze window, when currently frozen. */
  frozen?: SkillEvolutionFrozenState;
}

/**
 * The locked evolution HTTP surface (paths are server-relative; the web client prefixes its
 * `/api` base like every other route).
 *
 * - `GET /workbench/evolution?graphId=...` → {@link GetSkillEvolutionStateResponse}
 * - `POST /workbench/evolution/proposals/:id/accept` → {@link AcceptSkillEvolutionProposalResponse}
 * - `POST /workbench/evolution/proposals/:id/reject` → {@link RejectSkillEvolutionProposalResponse}
 * - `POST /workbench/evolution/restore` → {@link RestoreSkillEvolutionResponse}
 * - `GET /workbench/evolution/records` → {@link ListSkillEvolutionRecordsResponse}
 * - `GET /workbench/evolution/records/proposal?id=...` → {@link GetSkillEvolutionRecordResponse}
 * - `POST /workbench/evolution/records/read` → {@link MarkSkillEvolutionRecordsReadResponse}
 *
 * WP6 implements these handlers; WP7 consumes them.
 */
export const SKILL_EVOLUTION_ROUTES = {
  /** `GET`, query `graphId`. */
  state: '/workbench/evolution',
  /** `POST`, `:id` is the pending proposal id. */
  accept: '/workbench/evolution/proposals/:id/accept',
  /** `POST`, `:id` is the pending proposal id. */
  reject: '/workbench/evolution/proposals/:id/reject',
  /** `POST`, body {@link RestoreSkillEvolutionRequest}. */
  restore: '/workbench/evolution/restore',
  /** `GET`, query {@link ListSkillEvolutionRecordsRequest}; history records, newest first. */
  records: '/workbench/evolution/records',
  /**
   * `GET`, query {@link GetSkillEvolutionRecordRequest}; one merged record (`sep-…` proposal
   * or `sea:…` attempt).
   */
  record: '/workbench/evolution/records/proposal',
  /** `POST`, body {@link MarkSkillEvolutionRecordsReadRequest}; batch mark-as-read. */
  markRecordsRead: '/workbench/evolution/records/read',
  /** Issue #107 Wave 0: `GET`, query `graphId` + node; list a node's immutable versions. */
  versions: '/workbench/evolution/versions',
  /** Issue #107 Wave 0: `POST`, `:id` is the version id to promote to active. */
  promote: '/workbench/evolution/versions/:id/promote',
  /** Issue #107 Wave 0: `POST`, `:id` is the version id to retire. */
  retire: '/workbench/evolution/versions/:id/retire',
  /** Issue #107 Wave 0: `POST`, body names the node + target version id to roll back to. */
  rollbackTo: '/workbench/evolution/versions/rollback-to',
  /** Issue #107 Wave 0: `GET`, `:id` is the trial id; one controlled trial view. */
  trial: '/workbench/evolution/trials/:id',
  /** Issue #107 Wave 0: `GET`, query `graphId` + node; list a node's trials. */
  trials: '/workbench/evolution/trials',
} as const;

/** `GET /workbench/evolution?graphId=<graphId>`. */
export interface GetSkillEvolutionStateRequest {
  graphId: string;
}

export interface GetSkillEvolutionStateResponse {
  /** Keyed by step node id; a node with no evolution activity is absent. */
  nodes: Record<string, SkillEvolutionNodeState>;
}

/** `GET /workbench/evolution/records?graphId=<graphId>&cursor=<cursor>&unreadOnly=true`。 */
export interface ListSkillEvolutionRecordsRequest {
  graphId: string;
  /** Opaque cursor returned as `nextCursor` by the previous page. */
  cursor?: string;
  /** When true, only unread (`acknowledgedAt` absent) records are returned. */
  unreadOnly?: boolean;
}

export interface ListSkillEvolutionRecordsResponse {
  /**
   * Merged newest-first (`createdAt` desc) rows: every proposal in any status, plus the
   * attempts whose status is `failed` or `running`. `unreadOnly=true` keeps only
   * proposals in `applied`/`pending` without `acknowledgedAt` and `failed` attempts without
   * `acknowledgedAt`.
   */
  records: SkillEvolutionRecordView[];
  /** Opaque cursor for the next page; absent when this is the last page. */
  nextCursor?: string;
}

/** `GET /workbench/evolution/records/proposal?id=<id>`（query 形式避免与列表路径歧义）。 */
export interface GetSkillEvolutionRecordRequest {
  id: string;
}

export interface GetSkillEvolutionRecordResponse {
  /** A proposal (`sep-…`) or an attempt (`sea:…`) record. */
  record: SkillEvolutionRecordView;
}

/**
 * `POST /workbench/evolution/records/read`。
 *
 * `ids` marks just those records read; when omitted, every unread record in `graphId`
 * is marked read ("全部标为已读").
 */
export interface MarkSkillEvolutionRecordsReadRequest {
  ids?: string[];
  graphId?: string;
}

export interface MarkSkillEvolutionRecordsReadResponse {
  updated: number;
}

/** `POST /workbench/evolution/proposals/:id/accept`. */
export interface AcceptSkillEvolutionProposalRequest {
  /**
   * The draft revision the operator was looking at. When supplied and stale the route
   * answers 409 instead of silently overwriting an edit that landed in another tab; the
   * route also refuses when the draft no longer matches the proposal's `baseRevision`.
   */
  baseRevision?: number;
}

/**
 * Accepting a pending proposal writes the proposed variant onto the node through the normal
 * single-node mutation path, which pushes an ordinary undo entry — never a global draft
 * restore.
 */
export interface AcceptSkillEvolutionProposalResponse {
  revision: number;
  graph: GraphIR;
  blackboard: BlackboardSnapshot;
  diff: GraphDiff;
  canUndo: boolean;
  canRedo: boolean;
  /** The proposal after the apply (`status: 'applied'`). */
  proposal: SkillEvolutionProposalView;
  /** The node's evolution state after the apply, so the canvas need not re-fetch. */
  node: SkillEvolutionNodeState;
  /** Issue #146: linkage summary when this accept promoted a new active baseline. */
  applySummary?: SkillVariantApplySummary;
}

/** `POST /workbench/evolution/proposals/:id/reject`. */
export interface RejectSkillEvolutionProposalResponse {
  /** The proposal after the reject (`status: 'rejected'`). */
  proposal: SkillEvolutionProposalView;
  /** The node state now that the pending proposal is gone. */
  node: SkillEvolutionNodeState;
}

/** `POST /workbench/evolution/restore` — one-click restore of the node's applied variant. */
export interface RestoreSkillEvolutionRequest {
  graphId: string;
  nodeId: string;
  /** Optional CAS guard, same meaning as on accept. */
  baseRevision?: number;
}

/**
 * Restoring applies `applied.previousVariant` to that one node atomically and pushes its own
 * undo entry; the applied proposal row is marked `rolled_back` because it is no longer in
 * effect. It never touches another node and never invokes the global draft undo.
 */
export interface RestoreSkillEvolutionResponse {
  revision: number;
  graph: GraphIR;
  blackboard: BlackboardSnapshot;
  diff: GraphDiff;
  canUndo: boolean;
  canRedo: boolean;
  /** The node's evolution state after the restore. */
  node: SkillEvolutionNodeState;
  /** Issue #146: linkage summary when this restore landed a new active baseline. */
  applySummary?: SkillVariantApplySummary;
}

// ---------------------------------------------------------------------------
// Issue #107 Wave 0 — immutable skill versions, long-term samples, pointers and trials
// ---------------------------------------------------------------------------

/**
 * Lifecycle of one immutable `skill_versions` row (closed set).
 *
 * A version is content-addressed and never mutated; only its `status` moves through this
 * machine as it is trialled, promoted, canaried, retired or rolled back.
 */
export const SKILL_VERSION_STATUSES = [
  'candidate',
  'trial',
  'canary',
  'active',
  'retired',
  'rolled_back',
] as const;
export type SkillVersionStatus = (typeof SKILL_VERSION_STATUSES)[number];

/**
 * Where one immutable `skill_versions` row came from (closed set, Issue #146).
 *
 * - `auto_evolution`: the system's own optimisation engine promoted it.
 * - `step_edit`: an operator's manual AI single-step edit.
 * - `step_fix`: an operator's failure-diagnosis fix.
 * - `manual_edit`: a manual canvas edit / undo-restored baseline.
 * - `observed_unattributed`: a run snapshot we could not attribute to a known baseline;
 *   excluded from automatic evolution candidates and degradation alerts.
 */
export const SKILL_VERSION_ORIGINS = [
  'auto_evolution',
  'step_edit',
  'step_fix',
  'manual_edit',
  'observed_unattributed',
] as const;
export type SkillVersionOrigin = (typeof SKILL_VERSION_ORIGINS)[number];

/**
 * The structured linkage summary returned when a user edit / version apply promotes a new
 * active baseline (Issue #146).
 *
 * - `newActiveVersionId`: the version that is now live.
 * - `expiredProposalIds`: same-node `auto_evolution` pending proposals superseded by this edit.
 * - `cancelledTrialIds`: in-flight trials/canaries expired because their candidate is stale.
 * - `unfrozen`: whether an auto-rollback freeze was lifted by landing this edit.
 */
export interface SkillVariantApplySummary {
  newActiveVersionId: string;
  expiredProposalIds: string[];
  cancelledTrialIds: string[];
  unfrozen: boolean;
}

/** Why one long-term sample attempt failed (closed set). */
export const SKILL_SAMPLE_FAILURE_CATEGORIES = [
  'upstream_noise',
  'tool_error',
  'script_error',
  'timeout',
  'stalled',
  'takeover',
  'aborted',
  'validation',
  'budget',
  'infra',
  'other',
] as const;
export type SkillSampleFailureCategory = (typeof SKILL_SAMPLE_FAILURE_CATEGORIES)[number];

/** One audit event on a node's version timeline (closed set). */
export const SKILL_VERSION_EVENT_KINDS = [
  'registered',
  'trial_started',
  'trial_passed',
  'trial_failed',
  'promoted',
  'canary_started',
  'degraded',
  'rolled_back',
  'retired',
] as const;
export type SkillVersionEventKind = (typeof SKILL_VERSION_EVENT_KINDS)[number];

/** Which kind of artifact a version candidate changes (closed set). */
export const SKILL_EVOLUTION_CANDIDATE_KINDS = ['prompt', 'script', 'both'] as const;
export type SkillEvolutionCandidateKind = (typeof SKILL_EVOLUTION_CANDIDATE_KINDS)[number];

/** How a controlled trial runs candidate work against the live graph (closed set). */
export const SKILL_VERSION_TRIAL_MODES = ['shadow', 'nextN'] as const;
export type SkillVersionTrialMode = (typeof SKILL_VERSION_TRIAL_MODES)[number];

/** Lifecycle of one `skill_version_trials` row (closed set). */
export const SKILL_VERSION_TRIAL_STATUSES = [
  'pending',
  'running',
  'succeeded',
  'failed',
  'timed_out',
  'budget_exceeded',
  'cancelled',
  'expired',
] as const;
export type SkillVersionTrialStatus = (typeof SKILL_VERSION_TRIAL_STATUSES)[number];

/**
 * Compute the deterministic id of one immutable skill version.
 *
 * Content-addressed: the same `(graphId, nodeId, contentHash)` always produces the same id,
 * so re-registering an identical variant is an idempotent upsert, and two different bodies
 * never collide. `contentHash` is `skillVariantHash(variant)` — the same digest the cache and
 * `run_items.variant_hash` already record — so a version id names exactly the body that ran.
 */
export function computeSkillVersionId(
  graphId: string,
  nodeId: string,
  contentHash: string,
): string {
  return `skv_${sha256Hex(canonicalJson({ graphId, nodeId, contentHash })).slice(0, 32)}`;
}

/** One immutable `skill_versions` row (DB shape; timestamps are `Date`). */
export interface SkillVersionRecord {
  id: string;
  workspaceId: string;
  graphId: string;
  nodeId: string;
  contentHash: string;
  parentVersionId?: string;
  status: SkillVersionStatus;
  /** Where this version came from (Issue #146). */
  origin: SkillVersionOrigin;
  skillId?: string;
  baseSkillVersion?: string;
  variant?: SkillVariantPackage;
  summary?: string;
  sourceProposalId?: string;
  createdAt: Date;
  activatedAt?: Date;
  retiredAt?: Date;
}

/** One immutable version as the HTTP surface returns it (timestamps ISO strings). */
export interface SkillVersionView {
  id: string;
  workspaceId: string;
  graphId: string;
  nodeId: string;
  contentHash: string;
  parentVersionId?: string;
  status: SkillVersionStatus;
  /** Where this version came from (Issue #146). */
  origin: SkillVersionOrigin;
  skillId?: string;
  baseSkillVersion?: string;
  variant?: SkillVariantPackage;
  summary?: string;
  sourceProposalId?: string;
  createdAt: string;
  activatedAt?: string;
  retiredAt?: string;
  /**
   * Issue #152: the immutable node-local ordinal of this version (1-based), computed over the
   * whole node history in `(created_at asc, id asc)` order BEFORE any `limit`/`origin` filtering
   * and independent of the mutable `status`, so it never drifts as a version is
   * `candidate → active → retired`. Optional for backward compatibility with older fixtures.
   */
  versionNumber?: number;
}

/**
 * Issue #152: one lightweight restore event surfaced on the node's version timeline.
 *
 * `rolled_back` means the node was restored to a historical version; `restored_base` means it
 * fell back to the initial default public skill (`retireVersion(restoreBase: true)`). Both are
 * zero-migration reuses of the append-only `skill_version_events` audit rows.
 */
export type SkillVersionRestoreEventKind = 'rolled_back' | 'restored_base';

export interface SkillVersionRestoreEvent {
  /** The underlying `skill_version_events.id` (stable, idempotent). */
  id: string;
  kind: SkillVersionRestoreEventKind;
  /** When the restore was recorded (ISO timestamp). */
  createdAt: string;
  /** The version the node was restored TO (a historical version); absent for `restored_base`. */
  targetVersionId?: string;
  /** The full-history `(created_at asc, id asc)` ordinal of `targetVersionId`. */
  targetVersionNumber?: number;
  /** The version that was active before the restore (rolled back from / retired). */
  sourceVersionId?: string;
  /** The full-history ordinal of `sourceVersionId`. */
  sourceVersionNumber?: number;
  /** Who performed the restore, when recorded. */
  actor?: 'auto' | 'manual';
  /** The reason code recorded on the underlying event, when present. */
  reason?: string;
}

/** `GET /workbench/evolution/versions?graphId=...&nodeId=...` response (Issue #152 additions). */
export interface ListSkillVersionsResponse {
  versions: SkillVersionView[];
  /**
   * The node's true total version count across its whole history, independent of `limit` and the
   * optional `origin` filter. Accurate even when `origin` filtering leaves `versions` empty.
   */
  totalVersions?: number;
  /** Bounded recent restore events (`rolled_back` / `restored_base`), newest first. */
  events?: SkillVersionRestoreEvent[];
}

/**
 * The single-active pointer for one `(workspace, graph, node)`.
 *
 * `activeVersionId` is the one authority on "which version is live"; `epoch` is the CAS token
 * that makes a pointer advance atomic without a transaction. The anti-oscillation freeze
 * fields and `rolledBackToVersionId` let the runtime stop evolving a node that keeps
 * regressing, all in the same row.
 */
export interface SkillVersionPointer {
  workspaceId: string;
  graphId: string;
  nodeId: string;
  activeVersionId?: string;
  epoch: number;
  evolutionFrozenAt?: Date;
  evolutionFrozenUntil?: Date;
  evolutionFrozenReason?: string;
  rolledBackToVersionId?: string;
  updatedAt: Date;
}

/** The freeze window of a node, as the canvas shows it. */
export interface SkillEvolutionFrozenState {
  /** ISO timestamp the freeze began. */
  frozenAt: string;
  /** ISO timestamp the freeze lifts; absent for an indefinite freeze. */
  frozenUntil?: string;
  reason?: string;
  /** Pointer epoch at the moment the freeze was observed. */
  epoch: number;
}

/**
 * One long-term `skill_version_samples` row: an attempt-level outcome kept independently of
 * `run-cleanup`. `contentHash`/`versionId` and the usage metrics are nullable so a public skill
 * that ran directly (no private variant, older run) still records.
 */
export interface SkillVersionSample {
  id: string;
  workspaceId: string;
  graphId: string;
  nodeId: string;
  contentHash?: string;
  versionId?: string;
  /** Provenance only — never a deletion key (samples outlive run cleanup). */
  runId: string;
  itemKey: string;
  attempt: number;
  skillId: string;
  skillVersion: string;
  outcome: SkillRunOutcome;
  failureCategory?: SkillSampleFailureCategory;
  durationMs?: number;
  promptTokens?: number;
  completionTokens?: number;
  sandboxSeconds?: number;
  modelCalls?: number;
  stepCount?: number;
  retries?: number;
  signals?: SkillRunSignals;
  createdAt: Date;
}

/** One row of the read-only `skill_version_stats` view (aggregated per version). */
export interface SkillVersionStats {
  versionId: string;
  graphId: string;
  nodeId: string;
  contentHash?: string;
  sampleCount: number;
  successCount: number;
  /** `successCount / sampleCount`, 0 when there are no samples (view excludes null versions). */
  successRate: number;
  avgDurationMs?: number;
  avgPromptTokens?: number;
  avgCompletionTokens?: number;
  avgModelCalls?: number;
  avgStepCount?: number;
  lastSampleAt?: Date;
}

/** A compact scoring summary of one version, for candidate-vs-baseline comparison. */
export interface SkillVersionScoreSummary {
  versionId: string;
  sampleCount: number;
  successCount: number;
  successRate: number;
  avgDurationMs?: number;
  avgModelCalls?: number;
}

/** One `skill_version_trials` row as the HTTP surface returns it (timestamps ISO strings). */
export interface SkillVersionTrialView {
  id: string;
  workspaceId: string;
  graphId: string;
  nodeId: string;
  candidateVersionId: string;
  baselineVersionId?: string;
  sourceRunId?: string;
  mode: SkillVersionTrialMode;
  status: SkillVersionTrialStatus;
  targetSamples: number;
  completedSamples: number;
  runIds: string[];
  budget?: Record<string, unknown>;
  safety?: Record<string, unknown>;
  createdAt: string;
  startedAt?: string;
  finishedAt?: string;
}

/** Aggregated metrics for one side of a controlled trial. */
export interface SkillVersionTrialMetrics {
  versionId: string;
  sampleCount: number;
  successCount: number;
  successRate: number;
  avgDurationMs?: number;
  avgModelCalls?: number;
}

/** Candidate-vs-baseline comparison produced for a controlled trial. */
export interface SkillVersionTrialComparison {
  mode: SkillVersionTrialMode;
  candidate: SkillVersionTrialMetrics;
  baseline?: SkillVersionTrialMetrics;
  /** `candidate.successRate - baseline.successRate`; absent when there is no baseline. */
  successRateDelta?: number;
  /** `candidate.avgDurationMs - baseline.avgDurationMs`; absent without a baseline or metric. */
  avgDurationMsDelta?: number;
}

/** One `skill_version_events` row: the append-only version audit timeline. */
export interface SkillVersionEvent {
  id: string;
  workspaceId: string;
  graphId: string;
  nodeId: string;
  versionId?: string;
  baselineVersionId?: string;
  kind: SkillVersionEventKind;
  actor?: 'auto' | 'manual';
  detail?: Record<string, unknown>;
  createdAt: string;
}

/** `POST /workbench/evolution/versions/:id/promote` (optional CAS on the pointer epoch). */
export interface PromoteSkillVersionRequest {
  graphId: string;
  nodeId: string;
  /** Expected pointer epoch; a stale value answers 409 instead of advancing the pointer. */
  epoch?: number;
}

/** `POST /workbench/evolution/versions/:id/retire`. */
export interface RetireSkillVersionRequest {
  graphId: string;
  nodeId: string;
  reason?: string;
}

/** `POST /workbench/evolution/versions/rollback-to`. */
export interface RollbackSkillVersionRequest {
  graphId: string;
  nodeId: string;
  targetVersionId: string;
  reason?: string;
}
