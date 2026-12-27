import { createContext, useContext } from 'react';
import type {
  ApprovalDecision,
  ArtifactPreviewResponse,
  DataTypeSpec,
  GraphIR,
  MediaKind,
  ProviderRole,
  RunView,
  SkillEvolutionNodeState,
  TypeDiagnostic,
} from '@secondloop/core';
import type { FlowHighlight } from './graph-to-flow.js';
import type { LodTier } from './lod.js';
import type { NodeRuntime, NodeStream } from './run-state.js';

/**
 * The canvas supplies per-node runtime state to cards through context rather than
 * through `node.data`.
 *
 * React Flow memoises nodes by data identity, so folding a live stream into `data`
 * would rebuild every node on every delta. Context lets one card re-render while the
 * rest of the graph stays untouched, and it keeps `node.data` limited to what came out
 * of the saved graph.
 */

export interface DecisionOptions {
  /**
   * Minted by the card that produced the decision. Required, not optional: a decision
   * without one is indistinguishable from a new decision when the request is retried.
   */
  idempotencyKey: string;
  revisionInstruction?: string;
  selectedBranchNodeId?: string;
}

/** How much of the graph a re-run covers. */
export type RerunScope = 'single' | 'downstream';

/**
 * The four AI single-step edit badge states (Issue #82 WP2B / 2A).
 *
 * Kept separate from the run status: a card can be running a step *and* carrying an AI edit
 * task, and the two must never be rendered through the same slot (the badge never touches the
 * card's ring/border/ground, which stay the run state's). `ready` is the clickable「修改待确认」
 * state; the rest are informational.
 */
export type AiEditBadgeState = 'editing' | 'repairing' | 'ready' | 'incomplete' | 'awaiting';

export interface AiEditBadge {
  state: AiEditBadgeState;
  /** Repair round, only meaningful for `repairing` (第 N 轮). */
  round: number;
  /** The task this badge points at, so a click can focus the exact task. */
  taskId: string;
}

export interface CanvasActions {
  /**
   * Re-run one node. `single` recomputes just that node and marks downstream dirty without
   * continuing; `downstream` continues. They are different operator intents — "redo this"
   * versus "redo this and everything that depended on it" — so neither is a default.
   */
  onRerun(nodeId: string, scope: RerunScope): void;
  onAbort(nodeId: string): void;
  onSteer(nodeId: string, instruction: string): void;
  onDecision(nodeId: string, decision: ApprovalDecision, options: DecisionOptions): void;
  onOpenTrace(nodeId: string): void;
  /** Opens the step's config drawer. */
  /** Opens the node-scoped agent panel. */
  onOpenAgent(nodeId: string): void;
  /**
   * Issue #95: 「按本次报错 AI 诊断并修复」 — start a failure-diagnosis single-step task from the
   * failed run and open its 「AI 修复步骤」 drawer. Optional so a shell that has not wired the
   * diagnosis entry still renders the card (the entry simply does not appear).
   */
  onDiagnoseFailure?(nodeId: string): void;
  /**
   * Send a temporary, run-scoped correction to one node (「只改本次结果」).
   *
   * Distinct from `onSteer`: this rides the `/workbench/agent` runtime short route, which does
   * not require an active job, so it works while the run is `queued` or `waiting_approval` too.
   * Optional so a shell that has not wired it still renders the entry as unavailable.
   */
  onRuntimeSteer?(nodeId: string, instruction: string): void;
  /** Opens the full-screen review modal for an artifact awaiting a decision. */
  onOpenReview(nodeId: string): void;
  /** Opens the Live View login drawer for a step parked on a `browser_login` checkpoint. */
  onOpenLogin(nodeId: string): void;
  /**
   * Opens the read-only Live Watch for a running browser step (Issue #23 WP3).
   *
   * Called from the step card / drawer once `browser_session_started` has given the step a
   * live browser session. Optional so a shell that has not wired the overlay yet still renders
   * (the watch entry simply does not appear).
   */
  onOpenLiveWatch?(nodeId: string, sessionId: string): void;
  /**
   * Opens the 2A decision window for a step parked on a `stalled` / `operator_takeover`
   * checkpoint (Issue #23 WP2/WP4). Optional for the same reason as `onOpenLiveWatch`.
   */
  onOpenStalled?(nodeId: string, checkpoint: NonNullable<NodeStream['checkpoint']>): void;
  /**
   * Opens the dialog for a non-login browser interruption: the local-network access grant
   * dialog (`local_network_access`) or the high-risk action confirmation dialog
   * (`sensitive_action`).
   *
   * Optional so a shell that has not wired the dedicated dialogs yet still renders; the card
   * falls back to `onOpenLogin` so the action is never a dead end.
   */
  onOpenInterruption?(nodeId: string, checkpoint: NonNullable<NodeStream['checkpoint']>): void;
  onSelectNode(nodeId: string | null): void;
  /**
   * Open the unified right-hand 「上下游联动对齐」 drawer (Issue #83 §1/§3).
   *
   * Every warning entry — the top-bar capsule, a step's field-gap strip, an artifact's
   * 「告警」 badge or a canvas edge — routes here with the node it concerns (or no id for the
   * whole graph). Optional so a shell that has not wired the drawer yet still renders; the
   * cards fall back to their older callbacks.
   */
  onOpenAlignment?(nodeId?: string): void;
  /**
   * A type edit is a server round-trip, never a local `graph` write: the resulting
   * diagnostics are what tells the operator their change rippled downstream.
   */
  onEditArtifactType(nodeId: string, dataType: DataTypeSpec): void;
  /**
   * Set what an entry artifact starts a run with.
   *
   * A separate action from `onEditArtifactType` because it is a different kind of edit: the
   * type is structure, the value is content, and only the value has to reach the trigger
   * before the run begins.
   */
  onEditSourceInput(nodeId: string, input: { value?: unknown; assetUri?: string }): void;
  /**
   * Upload a file for an entry artifact and store it as that entry's `assetUri`.
   *
   * Separate from `onEditSourceInput` because it has to talk to the upload target before the
   * mutation can be written: the node only ever carries a storage URI, never bytes.
   */
  onUploadSourceAsset(nodeId: string, files: File[]): Promise<void>;
  /** Fetches the artifact body the card previews; the shell caches it. */
  onLoadPreview(nodeId: string): void;
  /**
   * Opens the connection-warning overlay for the edge that lands on this node.
   *
   * A warning is not a refusal — the edge exists — so the card cannot fix it locally. The
   * overlay offers the four repairs the design draws.
   */
  onOpenEdgeWarning?(nodeId: string): void;
  /** Opens the model/provider settings dialog, optionally on a specific role's section. */
  onOpenSettings?(role?: ProviderRole): void;
  /** 复制产物文本到剪贴板（人工接力/编辑用）。 */
  onCopyArtifactText?(nodeId: string): void;
  /** 打开「与 AI 原稿对比」视图。 */
  onOpenCompareOriginal?(nodeId: string): void;
  /** 恢复为 AI 原稿（丢弃 manual 版本）。 */
  onRestoreOriginal?(nodeId: string): void;
  /** 打开分支对比视图。 */
  onOpenBranchCompare?(nodeId: string): void;
  /** 用本地文件替换产物（走详情抽屉同样的上传 + 版本写入流程）。 */
  onReplaceArtifact?(nodeId: string, file: File): void;
  /** 人工接力：用人工产物替代某失败步骤的产出产物。 */
  onRelayStep?(
    nodeId: string,
    payload: {
      storageUri: string;
      type: MediaKind;
      summary: string;
      sizeBytes: number;
      mimeType: string;
      artifactNodeId?: string;
    },
  ): Promise<void> | void;
  /** Open the node drawer on the Skill evolution comparison for this node. */
  onOpenEvolution?(nodeId: string): void;
  /**
   * Open the 「技能优化记录」 drawer focused on one record/run (Issue #68 F2c P1-2).
   * The four-state card footer calls this instead of the node-settings drawer so a failed
   * attempt's plain-language reason is shown before its unread dot is cleared.
   */
  onOpenEvolutionRecord?(focus: { nodeId: string; recordId?: string; runId?: string }): void;
  /** Restore this node to the variant snapshot before its applied evolution proposal. */
  onRestoreEvolution?(nodeId: string): void;
  /**
   * Freeze this list artifact's produced items as immutable test data (Issue #52 stage B).
   * Offered from the artifact card: the top bar no longer carries a permanent freeze button.
   */
  onFreezeList?(nodeId: string): void;
}

export interface CanvasRuntimeValue extends CanvasActions {
  /** Which run the runtime state belongs to; part of a decision's identity. */
  runId: string | null;
  /**
   * The saved graph, so a card can attribute a failure to the step that produced its
   * artifact when the artifact node has no error of its own. Optional for compatibility.
   */
  graph?: GraphIR;
  /** The selected run's status, when a run is selected. */
  runStatus?: RunView['status'];
  lod: LodTier;
  runtimes: Readonly<Record<string, NodeRuntime>>;
  streams: Readonly<Record<string, NodeStream>>;
  /** Per-node Skill evolution state for the draft on screen (Issue #42). */
  evolution?: Readonly<Record<string, SkillEvolutionNodeState>>;
  /** Keyed by artifact node id. */
  previews: Readonly<Record<string, ArtifactPreviewResponse>>;
  previewErrors: Readonly<Record<string, string>>;
  selectedNodeId: string | null;
  highlight: FlowHighlight;
  /**
   * The canvas is replaying a frozen historical snapshot, not the live draft (Issue #52 §3).
   * Cards use this to disable every inline control that would write the draft — the shell
   * already no-ops the underlying mutations, but the controls must also read as read-only.
   */
  readOnly?: boolean;
  /** True while the selected run was started with a trial scope (Issue #52 stage B). */
  trialRun?: boolean;
  /**
   * Per-node item lists for the concurrent steps, so a step card can carry its own aggregate
   * progress line instead of having a separate floating box straddle the neighbouring card.
   */
  nodeItems?: Readonly<Record<string, readonly { state: string; lineageId?: string }[]>>;
  /**
   * Authoritative planned item count per step node id (Issue #167). When known, the step
   * card's progress line, `×N` badge and waiting count use it as the denominator instead of
   * the number of `run_items` rows already built.
   */
  plannedTotalsByNode?: Readonly<Record<string, number>>;
  /** Frozen list ids by artifact node id, for the 「已冻结」 card badge. */
  frozenListIds?: Readonly<Record<string, string>>;
  /**
   * Per-node AI single-step edit badge state (Issue #82 WP2B), keyed by step node id. Only the
   * running/ready AI tasks appear here; a card draws the badge in its subtitle/corner without
   * ever touching the run-state ring/border/ground.
   */
  aiEditByNode?: Readonly<Record<string, AiEditBadge>>;
  /** Diagnostics of the last applied mutation batch, shown under the canvas. */
  diagnostics: readonly TypeDiagnostic[];
}

export const CanvasRuntimeContext = createContext<CanvasRuntimeValue | null>(null);

export function useCanvasRuntime(): CanvasRuntimeValue {
  const value = useContext(CanvasRuntimeContext);
  if (value === null) {
    throw new Error('canvas components must be rendered inside <CanvasRuntimeContext.Provider>');
  }
  return value;
}
