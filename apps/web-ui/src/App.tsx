import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import type {
  AgentMutateResponse,
  AgentScope,
  ApprovalDecision,
  ArtifactPreviewResponse,
  BlackboardSnapshot,
  BrowserAccountEnvironment,
  BrowserProfileSummary,
  CanvasPositions,
  CanvasStreamEvent,
  DataTypeSpec,
  DeliverableEntry,
  EnvironmentVariableMeta,
  GraphDiff,
  GraphIR,
  GraphMutation,
  ImportWorkflowResult,
  MigrationChannelStatus,
  MigrationDeepLinkPayload,
  MigrationEvent,
  MigrationWorkflowSummary,
  MutateWorkbenchResponse,
  PendingApproval,
  PreflightAction,
  PreflightItem,
  PreflightReport,
  RunHistoryEntry,
  RunSummary,
  RunView,
  SettingsResponse,
  SharedAssetMeta,
  SharedParamMeta,
  SkillEvolutionNodeState,
  SkillEvolutionRecordView,
  SkillVariantApplySummary,
  SkillVersionRestoreEvent,
  SkillVersionView,
  SkillSummary,
  SourceAttachment,
  SourceInput,
  StepEditAppliedPayload,
  StepNode,
  WorkbenchState,
  WorkflowSummary,
  WorkflowTemplate,
} from '@secondloop/core';
import {
  SECRET_MASK_LABEL,
  evaluatePreflight,
  normalizeBlackboard,
  secretParamKeys,
  sourceInputAttachments,
  validateGraph,
  validateTypes,
} from '@secondloop/core';
import {
  ApiRequestError,
  BranchCompareModal,
  Canvas,
  deriveNodeStreams,
  formatRunLabel,
  highlightFromDiff,
  emptyHighlight,
  initialPreviewState,
  analyzeLinking,
  layoutGraph,
  layoutIncremental,
  layoutSelection,
  initPreviewLayout,
  positionsForApply,
  discardPositions,
  tidyPreviewLayout,
  linkingMutation,
  previewReducer,
  relaxOverlaps,
  resolveNodeSizes,
  branchCountByStep,
  browserWindowStateForSession,
  runtimesFromRunView,
  buildArtifactFromStep,
  buildStepFromSkill,
  buildApprovalToggleMutations,
  buildCopyMutations,
  buildDeleteMutations,
  buildDisconnectMutations,
  buildRenameMutations,
  useRunStream,
  useBuildJobStream,
  initBuildProgress,
  projectBuildEvent,
  useWorkbench,
  toolActionSummary,
  zoomReadout,
  deriveConcurrencyLanes,
} from '@secondloop/ui-canvas';
import type {
  AgentMode,
  ApprovalSubmission,
  BranchCompareCandidate,
  BrokenLink,
  BuildSettledSummary,
  CanvasHandle,
  DecisionOptions,
  FlowHighlight,
  LinkingAction,
  NodeAction,
  NodeCreationChoice,
  NodeCreationDirection,
  NodeSizeMap,
  NodeSizeRuntime,
  NodeStream,
  PendingPreview,
  PreviewLayout,
  PreviewViewport,
  SkillAvailability,
  SkillOption,
} from '@secondloop/ui-canvas';
import {
  abortNode,
  abortRun,
  acceptSkillEvolutionProposal,
  agentMutate,
  abandonBuildJob,
  continueBuildJob,
  createBuildJob,
  createUploadTarget,
  createWorkflow,
  deleteWorkflow,
  deleteRun,
  exportWorkflow,
  freezeList,
  getArtifactPreview,
  getNodeItems,
  getProxyOverview,
  getSettings,
  getSkillEvolutionState,
  getRun,
  getWorkflowFrozenLists,
  getWorkbench,
  getRunGraph,
  listActiveBuildJobs,
  listDeliverables,
  listBrowserAccounts,
  listBrowserProfiles,
  listEnvironmentVariables,
  listPendingApprovals,
  listRuns,
  listAllSkillEvolutionRecords,
  listSkills,
  listWorkflows,
  listWorkflowTemplates,
  markSkillEvolutionRecordsRead,
  mcpPreflightFailureItems,
  listSkillVersions,
  promoteSkillVersion,
  retireSkillVersion,
  rollbackSkillVersion,
  startSkillVersionTrial,
  isSkillVersionConflict,
  trialIneligibleReasons,
  SKILL_VERSION_CONFLICT_MESSAGE,
  modelPreflightFailureSteps,
  mutateWorkbench,
  operatorToken,
  renameWorkflow,
  redoWorkbench,
  rejectSkillEvolutionProposal,
  putAutoRelease,
  rerunNode,
  restoreArtifactVersion,
  restoreSkillEvolutionNode,
  retryBuildJob,
  revealSharedSecret,
  saveArtifactVersion,
  saveSharedSecret,
  saveWorkbench,
  retryFailedItems,
  sampleTrial,
  setRunFavorite,
  startRun,
  submitBatchApproval,
  submitItemApproval,
  steerNode,
  stopBuildJob,
  submitApproval,
  submitRelay,
  undoWorkbench,
} from './api.js';
import type {
  ActiveBuildJobSummary,
  ItemApprovalBody,
  NodeItemsResponse,
  RetryFailedItemsResponse,
  RunNodeItem,
  SampleTrialResponse,
  RetireSkillVersionClientRequest,
} from './api.js';
import {
  effectiveEvolutionNodes,
  formatSkillVersionLabel,
} from './lib/evolution-status.js';
import type { TrialBlockedReason } from './lib/evolution-status.js';
import type { RelayPayload } from './lib/useRelay.js';
import { groupForArtifact, groupImageCandidates } from './lib/branchGroups.js';
import { deriveWorkflowName } from './lib/workflowName.js';
import {
  DEFAULT_TRIAL_STATE,
  buildTrialScope,
  isTrialPreviewRun,
  trialToFullCacheHint,
} from './lib/trialScope.js';
import type { TrialState } from './lib/trialScope.js';
import { isAwaitingApproval, pendingReviewEntry, itemsOf, sampleLabel } from './lib/reviewItems.js';
import { frozenListIdsOf } from './lib/frozenLists.js';
import {
  SAMPLE_TRIAL_MAX_POLLS,
  SAMPLE_TRIAL_POLL_MS,
  sampleTrialOutcome,
} from './lib/sampleTrial.js';
import { TrialRunControls } from './shell/TrialRunControls.js';
import { BatchReviewConsole } from './shell/BatchReviewConsole.js';
import { TopBar } from './shell/TopBar.js';
import { EdgeWarningPanel } from './shell/EdgeWarningPanel.js';
import { CanvasTopRail } from './shell/CanvasTopRail.js';
import { NotificationQueue, usePausableDismissTimer } from './shell/NotificationQueue.js';
import {
  DiffPreviewPanel,
  LinkingRepairOverlay,
  PreviewPendingBanner,
  PreviewingNotice,
} from './shell/DiffAndDraft.js';
import { SharedSettingsRail, withRenamedSecret } from './shell/SharedSettingsRail.js';
import type { SharedAssetUploadOptions } from './shell/SharedSettingsRail.js';
import { ZoomCluster } from './shell/CanvasFloating.js';
import { StepEditMiniCapsule } from './shell/CanvasFloating.js';
import type { StepEditCapsuleItem } from './shell/CanvasFloating.js';
import { StepEditDrawer } from './shell/StepEditDrawer.js';
import { diagnoseStepFailure } from './shell/interaction-cards/api.js';
import { buildAlignmentItems, buildFieldSyncMutations } from './shell/step-edit-alignment.js';
import type { AlignmentItem } from './shell/step-edit-alignment.js';
import { LinkedApplyToast, FieldSyncToast } from './shell/LinkedApplyToast.js';
import { useRerunDownstream, rerunFailureBanner } from './hooks/useRerunDownstream.js';
import { definitionStaleArtifactIds as definitionStaleArtifactIdsOf } from './shell/definition-stale.js';
import {
  badgesFromTasks,
  capsuleStatus,
  capsuleStageLabel,
  useStepEditTasks,
  visibleCapsuleTasks,
} from './shell/useStepEditTasks.js';
import { WorkflowAgentPanel } from './shell/WorkflowAgentPanel.js';
import {
  loadProposalStatus,
  proposalStatusReducer,
  saveProposalStatus,
  type ProposalStatusAction,
  type ProposalStatusMap,
} from './shell/proposal-status.js';
import { NodeDetailDrawer } from './shell/NodeDetailDrawer.js';
import type { DrawerTab } from './shell/NodeDetailDrawer.js';
import { isApprovalPoint } from './shell/node-detail-helpers.js';
import { buildStepModelBadges } from './shell/model-badge/catalog.js';
import { loadModelCatalogAndPreflight } from './shell/model-replace-dialog/loader.js';
import type { RunModelPreflightSource } from './shell/model-replace-dialog/model-preflight.js';
import {
  buildRunModelPreflightInput,
  mergeModelPreflightFailure,
  planModelReplacements,
} from './shell/model-replace-dialog/model-preflight.js';
import type { ModelReplacementDecision } from './shell/model-replace-dialog/model-preflight.js';
import type { ModelCatalog } from './shell/model-badge/types.js';
import { SettingsCenter } from './shell/SettingsCenter.js';
import type { SettingsSection } from './shell/SettingsCenter.js';
import {
  BrowserLoginDrawer,
  type LoginHandbackPendingMarker,
} from './shell/BrowserLoginDrawer.js';
import { LiveWatchOverlay } from './shell/LiveWatchOverlay.js';
import {
  getMigrationChannelStatus,
  hasDesktopMigrationCapability,
  importMigrationSecretFromClipboard,
  isDesktopRuntime,
  resetMigrationTrialCircuit,
  startMigrationChannel,
  stopMigrationChannel,
  submitMigrationSecretValue,
  subscribeMigrationEvents,
  subscribeNotificationDeepLinks,
} from './desktop/bridge.js';
import type {
  MigrationSecretRow,
  MigrationSecretSubmitInput,
  MigrationSecretSubmitResult,
} from './desktop/bridge.js';
import { DesktopOnboardingScreen } from './desktop/DesktopOnboardingScreen.js';
import { DesktopManagerDrawer } from './desktop/DesktopManagerDrawer.js';
import { MigrationChannelDrawer } from './shell/MigrationChannelDrawer.js';
import {
  liveWatchCollapsedHeightForFloor,
  liveWatchRightClearanceForCanvas,
} from './shell/canvas-floor-layout.js';
import { latestPointerHighlight, liveWatchStepEnded, liveWatchSuppressed } from './shell/live-watch-helpers.js';
import { buildRunLog } from './shell/run-log.js';
import { StalledDecisionDialog } from './shell/StalledDecisionDialog.js';
import { LocalAccessDialog } from './shell/LocalAccessDialog.js';
import { SensitiveActionDialog } from './shell/SensitiveActionDialog.js';
import { ReviewModal } from './shell/ReviewModal.js';
import { DeliverablesOverlay } from './shell/DeliverablesOverlay.js';
import { RunPreflightDialog, mergeMcpPreflightFailure } from './shell/RunPreflightDialog.js';
import { listMcpServers } from './shell/mcp-api.js';
import { ImportWorkflowWizard } from './shell/ImportWorkflowWizard.js';
import { PreflightAccountDialog } from './shell/PreflightAccountDialog.js';
import { toPreflightProxyInput } from './shell/antibot-utils.js';
import type { AccountSelection, PreflightSettingsTarget } from './shell/PreflightAccountDialog.js';
import {
  buildAccountPreflight,
  isAccountAmbiguousBlock,
  planAccountSelections,
  toPreflightAccount,
} from './shell/preflight-account-issues.js';
import type { AccountPreflightModel } from './shell/preflight-account-issues.js';
import { EmptyWorkbench } from './shell/EmptyWorkbench.js';
import { BuildWorkspace } from './shell/BuildWorkspace.js';
import { BuildCompletionToast } from './shell/BuildCompletionToast.js';
import { SkillEvolutionToast } from './shell/SkillEvolutionToast.js';
import { evolutionEntryRoute } from './shell/evolution-entry-route.js';
import { collectEvolutionToastEntries } from './shell/evolution-toast-entries.js';
import { SkillEvolutionRecordsDrawer } from './shell/SkillEvolutionRecordsDrawer.js';
import {
  SkillVersionActionsContext,
} from './shell/SkillEvolutionPanel.js';
import type {
  SkillVersionActions,
  SkillVersionTrialSafety,
} from './shell/SkillEvolutionPanel.js';
import {
  SkillVersionTrialDialog,
} from './shell/SkillVersionTrialDialog.js';
import type {
  TrialStartRequest,
} from './shell/SkillVersionTrialDialog.js';
import {
  extractVersionScoreMetrics,
  formatScorePercent,
} from './shell/SkillVersionScoreTable.js';
import { BuildResumeBadge } from './shell/BuildResumeBadge.js';
import { BuildStatusPill } from './shell/BuildStatusPill.js';
import { approvalKey, nextApprovalTarget } from './shell/approval-cycle.js';
import { RunHistoryMenu, WorkflowMenu } from './shell/ShellMenus.js';
import { ConfirmDialog } from './shell/ConfirmDialog.js';
import { buildCommands } from './shell/command-registry.js';
import { CommandPalette } from './shell/CommandPalette.js';
import { RunDataPanel } from './shell/RunDataPanel.js';
import { useGlobalShortcuts } from './shell/useGlobalShortcuts.js';
import { useTheme } from './useTheme.js';
import { Icon } from './icons/Icon.js';
import { STARTER_POSITIONS, starterBlackboard, starterGraph } from './starter-graph.js';
import { useRunView } from './useRunView.js';
import { isRunLockedConflict } from './run-extras.js';
import { checkRunGraphOwnership } from './canvas-view/ownership.js';
import { decideLiveOverlay } from './canvas-view/overlay.js';
import { shouldAutoAdoptNewest } from './canvas-view/follow-newest.js';
import { useCanvasViewMode } from './canvas-view/useCanvasViewMode.js';
import { canvasModeOf, readCanvasLocation } from './canvas-view/url.js';
import { resetPreviewFromWorkbench, resolveInitialGraph } from './graph-request.js';
import {
  PROPOSAL_CONFLICT_MESSAGE,
  needsNodeLayout,
  proposalBaseRevision,
} from './apply-helpers.js';
import { alignedRunStatus, deliverablesRefreshKey, isTerminalRunStatus } from './run-refresh.js';
import {
  EVOLUTION_CONFLICT_MESSAGE,
  evolutionFollowAnchorMs,
  evolutionNodeActive,
  evolutionPollDelayMs,
  evolutionStateChanged,
  isEvolutionRevisionConflict,
} from './evolution-refresh.js';
import {
  emptyPreviewCache,
  previewCacheReducer,
  previewFailureMessage,
} from './preview-cache.js';

/**
 * PUT bytes to a signed upload target, failing loudly on a rejected upload.
 *
 * `fetch` only rejects on a transport failure; a 413 (too large), 415 (wrong type) or 403
 * (expired signature) resolves with `ok === false`. Without this check the caller went on to
 * persist a `storageUri` that was never written, leaving a broken artifact nobody could
 * preview or run. The error is mapped to a clear Chinese message so the operator knows what
 * to do rather than seeing a raw status code.
 */
async function uploadStorageBytes(
  target: string,
  body: BodyInit,
  contentType: string,
): Promise<void> {
  const response = await fetch(target, {
    method: 'PUT',
    headers: { 'content-type': contentType },
    body,
  });
  if (response.ok) return;
  const detail = await response.text().catch(() => '');
  if (response.status === 413) {
    throw new Error('文件过大，超过上传大小上限（最大 64MB），请压缩后重试');
  }
  if (response.status === 415) {
    throw new Error('文件类型不受支持（HTTP 415），请更换文件后重试');
  }
  if (response.status === 403) {
    throw new Error('上传凭证已过期或无效（HTTP 403），请重试');
  }
  throw new Error(
    `上传失败（HTTP ${String(response.status)}）${detail.trim() === '' ? '' : `：${detail.trim().slice(0, 120)}`}`,
  );
}

/**
 * The workbench shell.
 *
 * Every network call lives here, so the canvas package stays usable with a different
 * transport. The shell owns three things the canvas must not: the draft revision, the
 * preview-then-apply machine, and which panel is open.
 *
 * The revision rule is the one worth stating: it advances only from a server response
 * that wrote something. A preview is a dry run, so cancelling it leaves the draft
 * exactly where it was — which is what makes "preview, change your mind, try again"
 * cheap enough to be the default.
 */

/** Single-operator self-host has no accounts, so the actor is a fixed label. */
const ACTOR_ID = 'local-operator';

/** A run started from a script or another tab shows up here only by polling. */
const RUNS_POLL_MS = 5000;

/**
 * Issue #41 timing B: after a build settles, the server may finish naming the workflow a
 * moment later. Poll briefly and quietly for the AI name to replace the heuristic
 * placeholder — bounded so a failed naming never leaves a timer running forever.
 */
const NAME_BACKFILL_INTERVAL_MS = 1500;
const NAME_BACKFILL_MAX_MS = 12_000;

/**
 * Status words for the top bar's run badge, matching the design's `待拍板`.
 *
 * Duplicated from the run-history menu rather than exported from it: the menu's copy also
 * drives dot colours, and the two would drift together the moment one gained a status the
 * other does not show. A missing entry falls back to the raw status in `formatRunLabel`.
 */
const RUN_STATUS_LABELS: Record<string, string> = {
  succeeded: '已完成',
  failed: '失败',
  running: '运行中',
  queued: '等待中',
  aborted: '已中止',
  waiting_approval: '待确认',
};

/** Long enough to swallow a burst of keystrokes, short enough to feel saved. */
const BLACKBOARD_DEBOUNCE_MS = 600;

/**
 * Whether the skill list is authoritative enough to flag a deleted-skill step.
 *
 * A failed read leaves the old `skills` snapshot in place, but must never mark steps as
 * 技能不可用 — `loaded` is false until a read succeeds with no error. Skills promoted by the
 * current session stay known until a refresh corrects the list, so a fresh publish never
 * flashes 技能不可用 while its read is in flight.
 */
export function deriveSkillAvailability(
  skills: readonly SkillSummary[],
  skillsLoaded: boolean,
  skillsError: string | null,
  optimisticSkillIds: readonly string[] = [],
): SkillAvailability {
  const knownSkillIds = new Set(skills.map((skill) => skill.name));
  for (const skillId of optimisticSkillIds) knownSkillIds.add(skillId);
  return {
    knownSkillIds,
    loaded: skillsLoaded && skillsError === null,
  };
}

/**
 * The run the shell keeps selected after the canvas switches workflows.
 *
 * A run belongs to exactly one graph, so keeping `selectedRunId` across a switch left the top
 * bar showing the previous workflow's badge — the reported "第 1 次 · 00:23 · 失败" lingering
 * on a brand-new blank workflow. Clearing it on a real switch lets the follow-newest effect
 * adopt the new workflow's own newest run (if it has one); re-selecting the same graph keeps
 * the current selection.
 */
export function runIdAfterGraphSwitch(
  previousGraphId: string | null,
  nextGraphId: string | null,
  selectedRunId: string | null,
): string | null {
  return previousGraphId === nextGraphId ? selectedRunId : null;
}

/**
 * How long a card drag settles before its layout is written.
 *
 * Dragging emits a position on every pointer move; writing each one would be a request per
 * frame. The plan asks for exactly this: debounced, silent, and out of the undo stack.
 */
const POSITIONS_DEBOUNCE_MS = 500;

/**
 * Issue #120 §2: the #82 single-step preview hold.
 *
 * While a single-step AI preview is open the operator may still drag/tidy, but those
 * coordinates stay in memory until apply; discard restores the snapshot and viewport.
 */
interface LayoutHold {
  basePositions: CanvasPositions;
  baseViewport: PreviewViewport;
  heldPositions: CanvasPositions;
}

function cloneCanvasPositions(positions: CanvasPositions): CanvasPositions {
  const copy: CanvasPositions = {};
  for (const [id, point] of Object.entries(positions)) {
    copy[id] = { x: point.x, y: point.y };
  }
  return copy;
}

/** Coordinates restricted to the nodes the graph still contains (drops deleted-node ghosts). */
function positionsForGraphNodes(
  positions: CanvasPositions,
  graph: GraphIR,
): CanvasPositions {
  const keep = new Set(graph.nodes.map((node) => node.id));
  const picked: CanvasPositions = {};
  for (const [id, point] of Object.entries(positions)) {
    if (keep.has(id)) picked[id] = { x: point.x, y: point.y };
  }
  return picked;
}

/** A legacy undo/redo snapshot with no positions comes back as `{}`; keep the canvas as-is. */
function nonEmptyPositions(
  positions: CanvasPositions | undefined,
): CanvasPositions | undefined {
  return positions !== undefined && Object.keys(positions).length > 0 ? positions : undefined;
}

function isValidCanvasPoint(point: { x: number; y: number } | undefined): boolean {
  return point !== undefined && Number.isFinite(point.x) && Number.isFinite(point.y);
}

/** True when any node moved by more than half a pixel (or gained a position it lacked). */
function tidyMovedEnough(
  next: CanvasPositions,
  current: CanvasPositions,
  nodeIds: readonly string[],
): boolean {
  for (const id of nodeIds) {
    const before = current[id];
    const after = next[id];
    if (after === undefined) continue;
    if (!isValidCanvasPoint(before)) return true;
    if (
      Math.abs(before!.x - after.x) > 0.5 ||
      Math.abs(before!.y - after.y) > 0.5
    ) {
      return true;
    }
  }
  return false;
}

/** True when two position maps name the same nodes at the same coordinates (±0.5px). */
function positionsUnchanged(a: CanvasPositions, b: CanvasPositions): boolean {
  const aKeys = Object.keys(a);
  if (aKeys.length !== Object.keys(b).length) return false;
  for (const key of aKeys) {
    const pa = a[key];
    const pb = b[key];
    if (pa === undefined || pb === undefined) return false;
    if (Math.abs(pa.x - pb.x) > 0.5 || Math.abs(pa.y - pb.y) > 0.5) return false;
  }
  return true;
}

/** Flow-space bounding box for a set of positioned nodes (Issue #120 selection fitBounds). */
function boundsForPositions(
  positions: CanvasPositions,
  nodeIds: readonly string[],
  nodeSizes: ReadonlyMap<string, { width: number; height: number }>,
): { x: number; y: number; width: number; height: number } | null {
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  for (const id of nodeIds) {
    const point = positions[id];
    if (!isValidCanvasPoint(point)) continue;
    const size = nodeSizes.get(id) ?? { width: 232, height: 68 };
    minX = Math.min(minX, point!.x);
    minY = Math.min(minY, point!.y);
    maxX = Math.max(maxX, point!.x + size.width);
    maxY = Math.max(maxY, point!.y + size.height);
  }
  if (!Number.isFinite(minX) || !Number.isFinite(minY)) return null;
  return {
    x: minX,
    y: minY,
    width: Math.max(1, maxX - minX),
    height: Math.max(1, maxY - minY),
  };
}

/**
 * What the preview machine needs from an agent reply: the sentence to show above the diff and
 * the conflicts the agent was not allowed to fix. The full `AgentMutateResponse` satisfies it,
 * and so does the trimmed object the workflow-agent panel's proposal callback builds.
 */
type AgentReply = Pick<AgentMutateResponse, 'summary' | 'conflicts'> & {
  mutations?: GraphMutation[];
  /** The agent proposal (tool-call id) this reply previews, when it came from the panel. */
  proposalId?: string;
};

/**
 * Build the `setBlackboard` mutation carrying the shared parameters and assets.
 *
 * Only `entries / assetUris / params / assets` travel here: the server's `mergeSharedSettings`
 * fold owns those and persists them. A `secretRefs` pointer is deliberately **not** sent — the
 * mutation fold preserves existing refs but cannot introduce a new one, so secret pointers are
 * persisted through the whole-draft save (`PUT /workbench`) in `handleSaveSecret` instead.
 */
export function blackboardMutation(
  next: BlackboardSnapshot,
  current?: BlackboardSnapshot | null,
): GraphMutation {
  const snapshot = normalizeBlackboard(next);
  const mutation: Extract<GraphMutation, { kind: 'setBlackboard' }> = {
    kind: 'setBlackboard',
    entries: snapshot.entries,
    assetUris: snapshot.assetUris,
    params: snapshot.params,
    assets: snapshot.assets,
  };
  // The fold only merges/upserts, so a deletion has to be spelled out. Diff the current draft
  // against the next one and let `removeKeys` drop anything the operator removed (an entry, a
  // parameter metadata row, or an asset slot).
  if (current !== undefined && current !== null) {
    const before = normalizeBlackboard(current);
    const surviving = new Set<string>([
      ...Object.keys(snapshot.entries),
      ...snapshot.params.map((param) => param.key),
      ...snapshot.assets.map((asset) => asset.slotId),
    ]);
    const removed = new Set<string>();
    for (const key of [...Object.keys(before.entries), ...before.params.map((p) => p.key)]) {
      if (!surviving.has(key)) removed.add(key);
    }
    for (const asset of before.assets) {
      if (!surviving.has(asset.slotId)) removed.add(asset.slotId);
    }
    if (removed.size > 0) mutation.removeKeys = [...removed];
  }
  return mutation;
}

/**
 * Preserve the V2-only fields a control plane may not echo back yet.
 *
 * Until WP2's `mergeBlackboard` returns `params / assets / secretRefs`, the server response
 * carries only `entries / assetUris`; adopting it verbatim would erase the operator's secret
 * parameters and asset metadata on every save (the "保存后回弹" symptom). When a field is
 * absent from the raw server snapshot we keep the optimistic local copy, and defer to the
 * server the moment it does send it.
 */
function stableBlackboard(
  server: BlackboardSnapshot,
  local: BlackboardSnapshot | null,
): BlackboardSnapshot {
  const normalized = normalizeBlackboard(server);
  if (local === null) return normalized;
  const localSnapshot = normalizeBlackboard(local);
  return {
    ...normalized,
    params: server.params === undefined ? localSnapshot.params : normalized.params,
    assets: server.assets === undefined ? localSnapshot.assets : normalized.assets,
    secretRefs:
      server.secretRefs === undefined ? localSnapshot.secretRefs : normalized.secretRefs,
  };
}

/**
 * Overlay the "saved as secret" marker onto a parameter, preserving the label / type /
 * description the operator set (P1-8). Writing a bare `{ key, secret:true }` used to drop that
 * metadata every time a secret value was saved.
 */
export function withSavedSecretMeta(
  params: readonly SharedParamMeta[],
  key: string,
  previousKey?: string,
): SharedParamMeta[] {
  const existing = params.find((param) => param.key === key);
  const previous =
    previousKey !== undefined && previousKey !== key
      ? params.find((param) => param.key === previousKey)
      : undefined;
  const next = params.filter(
    (param) => param.key !== key && (previousKey === undefined || param.key !== previousKey),
  );
  next.push({ ...(previous ?? {}), ...(existing ?? {}), key, secret: true });
  return next;
}

/** SHA-256 of a file's bytes, hex-encoded; `undefined` when WebCrypto is unavailable. */
async function sha256Hex(file: File): Promise<string | undefined> {
  try {
    if (typeof crypto === 'undefined' || crypto.subtle === undefined) return undefined;
    const buffer = await file.arrayBuffer();
    const digest = await crypto.subtle.digest('SHA-256', buffer);
    return Array.from(new Uint8Array(digest))
      .map((byte) => byte.toString(16).padStart(2, '0'))
      .join('');
  } catch {
    return undefined;
  }
}

type SkillRefreshResult = { skills: SkillSummary[]; skillsUnavailable: boolean };

/** The graph and draft generation an async handler started against. */
type DraftScope = { epoch: number; graphId: string };

/** The last real committed draft state a failed workflow switch may roll back to (P1-B). */
type CommittedDraftRollback = {
  graphId: string | null;
  url: string;
  newDraft: boolean;
  state: WorkbenchState | null;
  dirty: boolean;
  runId: string | null;
  pause: { graphId: string; epoch: number } | null;
  notice: { graphId: string; title: string; collapsed: boolean } | null;
};

/**
 * A Chinese line for a `POST /api/runs` 422 that is not the model-preflight gate (for example
 * a replacement model disabled between the dialog opening and the click). The server usually
 * sends a Chinese message; fall back rather than showing an English `invalid_request` code.
 */
function modelRejectedMessage(error: unknown): string {
  const detail = error instanceof Error ? error.message.trim() : '';
  if (/[\u4e00-\u9fff]/u.test(detail)) return detail;
  return '所选模型当前不可用，请重新选择可用模型后再试';
}

function compactBlockedReasons(reasons: readonly TrialBlockedReason[]): string[] {
  return reasons.map((reason) =>
    reason.code !== undefined && reason.code.length > 0
      ? `${reason.message}：${reason.code.join('、')}`
      : reason.message,
  );
}

function trialSafetyFromBlockedReasons(
  reasons: readonly TrialBlockedReason[],
): SkillVersionTrialSafety {
  return { eligible: false, reasons: compactBlockedReasons(reasons) };
}

function findNodeSkillVersion(
  nodes: Readonly<Record<string, SkillEvolutionNodeState>>,
  versionsByNode: Readonly<Record<string, readonly SkillVersionView[]>>,
  nodeId: string,
  versionId: string,
): SkillVersionView | undefined {
  const node = nodes[nodeId];
  const pool: SkillVersionView[] = [
    ...(versionsByNode[nodeId] ?? []),
    ...(node?.versions ?? []),
    ...(node?.activeVersion === undefined ? [] : [node.activeVersion]),
  ];
  return pool.find((version) => version.id === versionId);
}

function skillVersionLabelFor(
  nodes: Readonly<Record<string, SkillEvolutionNodeState>>,
  versionsByNode: Readonly<Record<string, readonly SkillVersionView[]>>,
  nodeId: string,
  versionId: string | undefined,
): string | undefined {
  if (versionId === undefined || versionId === '') return undefined;
  const version = findNodeSkillVersion(nodes, versionsByNode, nodeId, versionId);
  if (version !== undefined) return formatSkillVersionLabel(version);
  return versionId.startsWith('skv_') ? `v${versionId.slice(4, 8)}` : versionId.slice(0, 8);
}

function hasActiveSkillVersionTrial(
  nodes: Readonly<Record<string, SkillEvolutionNodeState>>,
): boolean {
  return Object.values(nodes).some(
    (node) => node.trial?.status === 'pending' || node.trial?.status === 'running',
  );
}

/** Neutral canvas notices self-dismiss after this long unless the run-history menu pauses them. */
const TOAST_AUTO_DISMISS_MS = 2600;

/**
 * Issue #147 A3: one clear line when a user edit's apply expires stale auto-optimisation, or
 * lifts a freeze. Returns null when the apply had no automatic-evolution side effects, so the
 * caller can fall back to its normal toast.
 */
function applyLinkageToast(summary: SkillVariantApplySummary | undefined): string | null {
  if (summary === undefined) return null;
  const parts: string[] = [];
  if (summary.expiredProposalIds.length > 0) {
    parts.push(`已自动归档过期 ${String(summary.expiredProposalIds.length)} 条旧的自动优化建议`);
  }
  if (summary.cancelledTrialIds.length > 0) {
    parts.push(`已取消 ${String(summary.cancelledTrialIds.length)} 个在途试跑`);
  }
  if (summary.unfrozen) parts.push('已解除自动优化冻结');
  return parts.length === 0 ? null : `本次修改已生效：${parts.join('，')}`;
}

/**
 * Issue #147 P1-4: refresh evolution/version state after an apply, but never let a refresh
 * failure surface as an unhandled promise rejection — the applied draft is already durable, so
 * a refresh error is reported (not thrown) and the drawer stays usable.
 */
export async function refreshVersionStateGuarded(
  refresh: () => Promise<void>,
  onError: (cause: unknown) => void,
): Promise<void> {
  try {
    await refresh();
  } catch (cause) {
    onError(cause);
  }
}

function hydrateMigrationGuide(guideText: string, token: string): string {
  const trimmed = token.trim();
  if (trimmed === '') return guideText;
  // The guide template deliberately keeps the live bearer token out of #204's static text and
  // out of status snapshots. The trusted desktop start result carries both once; hydrate only
  // in renderer memory so the copied guide is usable without persisting the token anywhere.
  return guideText.split('<MIGRATION_TOKEN>').join(trimmed);
}

/** The channel identity used to invalidate late async results when a session starts/stops. */
function migrationChannelSessionKey(status: MigrationChannelStatus | null | undefined): string {
  if (status?.enabled !== true) return 'closed';
  return `enabled:${status.createdAt ?? 'unknown'}`;
}

/** Insert/replace one migrated workflow in a channel status without mutating the snapshot. */
function mergeMigrationWorkflowSummary(
  status: MigrationChannelStatus | null,
  workflow: MigrationWorkflowSummary,
): MigrationChannelStatus | null {
  if (status === null) return status;
  return {
    ...status,
    migratedWorkflows: [
      ...status.migratedWorkflows.filter(
        (candidate) => candidate.graphId !== workflow.graphId,
      ),
      workflow,
    ],
  };
}

/** How often an open, enabled migration drawer re-reads secret metadata (placeholders emit no event). */
const MIGRATION_SECRET_POLL_MS = 2000;

function pendingApprovalMatchesDeepLink(
  entry: PendingApproval,
  target: {
    runId: string;
    nodeId: string;
    kind?: NonNullable<MigrationDeepLinkPayload['checkpointKind']>;
    sessionId?: string;
  },
): boolean {
  if (entry.runId !== target.runId) return false;
  if (entry.nodeId !== target.nodeId && entry.artifactNodeId !== target.nodeId) return false;
  if (target.kind !== undefined && entry.checkpointKind !== target.kind) return false;
  if (
    target.sessionId !== undefined &&
    target.sessionId !== '' &&
    entry.browserSessionId !== target.sessionId
  ) {
    return false;
  }
  return true;
}

/** A notification deep link must not auto-open a suspended or expired checkpoint form. */
function pendingApprovalIsUnusableForNotification(
  entry: Pick<PendingApproval, 'suspended' | 'deadlineAt'>,
): boolean {
  if (entry.suspended === true) return true;
  const deadline = entry.deadlineAt;
  if (deadline === undefined || deadline === '') return false;
  const deadlineMs = Date.parse(deadline);
  return !Number.isNaN(deadlineMs) && deadlineMs <= Date.now();
}

function migrationScopeGraphIds(status: MigrationChannelStatus): Set<string> {
  const scopeGraphIds = new Set<string>();
  for (const graphId of status.allowedGraphIds ?? []) scopeGraphIds.add(graphId);
  for (const workflow of status.migratedWorkflows ?? []) scopeGraphIds.add(workflow.graphId);
  return scopeGraphIds;
}

/** The referenced workflow that actually belongs to this migration session, if any. */
function migrationMatchingWorkflowId(
  variable: EnvironmentVariableMeta,
  status: MigrationChannelStatus,
): string | undefined {
  const scopeGraphIds = migrationScopeGraphIds(status);
  for (const workflow of variable.referencedWorkflows ?? []) {
    if (workflow.id !== '' && scopeGraphIds.has(workflow.id)) return workflow.id;
  }
  return undefined;
}

/**
 * Keep only pending secret placeholders that belong to this migration session (R1 P1-4).
 *
 * Placeholders created by the loopback channel carry `updatedBy.actorId === 'migration-channel'`
 * and optionally a workflowId; workflow references narrow them further. Unrelated workspace
 * pending secrets must not leak into the migration drawer just because `/secrets/placeholders`
 * emits no event.
 */
function isMigrationRelevantPendingSecret(
  variable: EnvironmentVariableMeta,
  status: MigrationChannelStatus,
): boolean {
  if (variable.kind !== 'secret') return false;
  if (!(variable.status === 'pending' || !variable.filled)) return false;
  const scopeGraphIds = migrationScopeGraphIds(status);
  const refIds = (variable.referencedWorkflows ?? [])
    .map((workflow) => workflow.id)
    .filter((id) => id !== '');
  const actorId = variable.updatedBy?.actorId;
  const updatedWorkflow = variable.updatedBy?.workflowId;
  const migrationOrigin = actorId === 'migration-channel';
  if (refIds.length > 0) {
    if (!refIds.some((id) => scopeGraphIds.has(id))) return false;
  } else {
    if (!migrationOrigin) return false;
    if (
      updatedWorkflow !== undefined &&
      updatedWorkflow !== '' &&
      !scopeGraphIds.has(updatedWorkflow)
    ) {
      return false;
    }
  }
  const startedAt = status.createdAt;
  if (startedAt === null || startedAt === undefined || startedAt === '') return true;
  const startedMs = Date.parse(startedAt);
  const updatedMs = Date.parse(variable.updatedAt);
  if (Number.isNaN(startedMs) || Number.isNaN(updatedMs)) return true;
  return updatedMs >= startedMs;
}

export function App() {
  /**
   * The canvas view-mode router (Issue #122). The URL — specifically whether `?run=` names a
   * run — is the only truth for whether the canvas shows the editing workbench or a read-only
   * history replay. Instantiated before the run selection so both read the same location.
   */
  const viewMode = useCanvasViewMode();
  const historyMode = viewMode.mode === 'history';
  /** Latest parsed location, read by effects that must not refetch on a graph-only change. */
  const canvasLocationRef = useRef(viewMode.location);
  canvasLocationRef.current = viewMode.location;
  // The active workflow has to be part of the load call, not just of the mutations: a bare
  // `GET /workbench` answers about the *most recently updated* workflow, so switching to B
  // and calling `reload()` would re-read A and leave the canvas showing the wrong draft.
  // Held in a ref rather than in the memo's dependency list so a switch does not rebuild
  // `workbench` and re-run its mount-time load.
  /**
   * A purely local, not-yet-persisted new workflow (`?new=1`).
   *
   * Until the first real write (an AI build settling, a template instantiation or the first
   * starter node) the shell has no graphId at all. The server's `resolveGraphId` treats a
   * missing graphId as "the most recently updated workflow", so every graph-scoped request
   * has to be gated on {@link hasValidGraphId} instead of letting an absent id fall through.
   */
  const newDraftRef = useRef<boolean>(readNewDraftFromUrl());
  /**
   * Bumped whenever the shown draft changes (enter/exit new draft, switch graph).
   *
   * Async handlers capture this together with their graphId before awaiting and drop their
   * response if either moved: a slow undo/run/upload from the previous workflow must never
   * write into the local new draft or another workflow.
   */
  const draftEpochRef = useRef(0);
  /**
   * Local-edit generation for draft snapshots and delayed writers (Issue #206 R1 P1-1 /
   * Standards P1-1). Incremented on every local draft edit before a debounce/load; a silent
   * reload that started earlier must not replace the edited draft, and a delayed write bound
   * to an older graph/epoch/generation must never fire against the new one.
   */
  const draftEditEpochRef = useRef(0);
  const draftWriteGenerationRef = useRef(0);
  const [newDraft, setNewDraft] = useState<boolean>(() => newDraftRef.current);
  const activeGraphIdRef = useRef<string | null>(
    newDraftRef.current ? null : readGraphIdFromUrl(),
  );
  // Bumped when the canvas should re-frame: first load of a graph and after Tidy Up.
  const [fitViewKey, setFitViewKey] = useState(0);
  // Bumped after every programmatic layout change so the canvas briefly enables its
  // node transform transition (Issue #120 §5).
  const [layoutAnimationKey, setLayoutAnimationKey] = useState(0);
  const bumpLayoutAnimation = useCallback(() => setLayoutAnimationKey((value) => value + 1), []);
  /**
   * One mount-scoped list request shared by the initial shell resolution effect and the
   * bare-address workbench probe. Lazy (never in render) and only used by the first load, so
   * an empty/failed initial list is never cached as the answer for later reloads.
   */
  const initialWorkflowsPromiseRef = useRef<Promise<Awaited<ReturnType<typeof listWorkflows>>> | null>(
    null,
  );
  const loadInitialWorkflows = useCallback((): Promise<
    Awaited<ReturnType<typeof listWorkflows>>
  > => {
    if (initialWorkflowsPromiseRef.current === null) {
      initialWorkflowsPromiseRef.current = listWorkflows();
    }
    return initialWorkflowsPromiseRef.current;
  }, []);
  /** True while a bare-address initial list failure still needs the Retry button to re-list. */
  const initialWorkflowListFailedRef = useRef(false);
  /** One-shot local "no draft" answer for the next reload after an empty-list retry. */
  const forceLocalMissingReloadRef = useRef(false);
  const retryingInitialListRef = useRef(false);
  const workbenchLoadSeqRef = useRef(0);
  /**
   * Provenance of the hook's `loadedRevision`: the hook updates it only on load success, and a
   * direct `replace()` (switch/rollback/save) leaves it untouched. A revision is comparable to
   * the shown draft only when it was loaded for the same graph and draft epoch (Issue #206 R3
   * P1-1); otherwise the preview machine's current revision is the only authority.
   */
  const loadedRevisionScopeRef = useRef<{
    graphId: string | null;
    epoch: number;
    revision: number;
  } | null>(null);
  const loadedRevisionForCurrentDraft = (draft: {
    graph: GraphIR | null;
    loadedRevision: number;
  }): number | null => {
    const activeGraphId = activeGraphIdRef.current;
    const owner = loadedRevisionScopeRef.current;
    if (
      newDraftRef.current ||
      activeGraphId === null ||
      draft.graph === null ||
      draft.graph.graphId !== activeGraphId ||
      owner === null ||
      owner.graphId !== activeGraphId ||
      owner.epoch !== draftEpochRef.current ||
      owner.revision !== draft.loadedRevision
    ) {
      return null;
    }
    return draft.loadedRevision;
  };
  const currentDraftRevision = (draft: {
    graph: GraphIR | null;
    loadedRevision: number;
  }): number => {
    const loaded = loadedRevisionForCurrentDraft(draft);
    return loaded === null
      ? previewRevisionRef.current
      : Math.max(loaded, previewRevisionRef.current);
  };
  const revisionForRollbackSnapshot = (draft: {
    graph: GraphIR | null;
    loadedRevision: number;
  }): number => {
    // Once the preview machine has been seeded it owns the displayed draft's revision. Never
    // fold in a hook loadedRevision that may still belong to the previous graph.
    if (seeded.current) return previewRevisionRef.current;
    return currentDraftRevision(draft);
  };
  const draftSwitchScopeRef = useRef<(DraftScope & { token: number }) | null>(null);
  const draftSwitchSeqRef = useRef(0);
  const [draftSwitchScopeState, setDraftSwitchScopeState] = useState<DraftScope | null>(null);
  const beginDraftSwitch = useCallback((scope: DraftScope): number => {
    const token = ++draftSwitchSeqRef.current;
    draftSwitchScopeRef.current = { ...scope, token };
    setDraftSwitchScopeState(scope);
    return token;
  }, []);
  const endDraftSwitch = useCallback((scope: DraftScope, token: number): void => {
    const current = draftSwitchScopeRef.current;
    if (
      current === null ||
      current.graphId !== scope.graphId ||
      current.epoch !== scope.epoch ||
      current.token !== token
    ) {
      return;
    }
    draftSwitchScopeRef.current = null;
    setDraftSwitchScopeState(null);
  }, []);
  const isDraftSwitchLoading = useCallback((scope: DraftScope): boolean => {
    const loading = draftSwitchScopeRef.current;
    return (
      loading !== null && loading.graphId === scope.graphId && loading.epoch === scope.epoch
    );
  }, []);
  const latestWorkbenchLoadRef = useRef<{
    seq: number;
    promise: Promise<WorkbenchState>;
    startedInNewDraft: boolean;
    graphId: string | null;
    epoch: number;
    settled: boolean;
    rejected: boolean;
    resolvedState?: WorkbenchState;
  } | null>(null);
  const workbenchApi = useMemo(() => {
    let initialLoadSettled = false;
    return {
      load: (): Promise<WorkbenchState> => {
        const seq = ++workbenchLoadSeqRef.current;
        const startedInNewDraft = newDraftRef.current;
        const graphId = activeGraphIdRef.current;
        const epoch = draftEpochRef.current;
        const useInitialEmptyProbe =
          !initialLoadSettled && !startedInNewDraft && graphId === null;
        const forceLocalMissing =
          forceLocalMissingReloadRef.current && !startedInNewDraft && graphId === null;
        if (forceLocalMissing) forceLocalMissingReloadRef.current = false;
        const request = startedInNewDraft
          ? Promise.resolve(localNewDraftWorkbench())
          : graphId === null
            ? forceLocalMissing
              ? Promise.reject(new ApiRequestError(404, { error: 'no draft' }))
              : useInitialEmptyProbe
                ? loadInitialWorkflows().then(
                    (result) => {
                      // Only a list that explicitly says "no workflows and no default" is the
                      // expected empty workspace; answer from the shared list probe instead of
                      // firing a bare GET /workbench that is guaranteed to 404.
                      if (result.workflows.length === 0 && result.activeGraphId === null) {
                        throw new ApiRequestError(404, { error: 'no draft' });
                      }
                      return getWorkbench();
                    },
                    (cause: unknown) => {
                      // The hook reserves ApiRequestError 404 for "no draft"; a 404 from the
                      // workflow list itself is a real list failure, not an empty workspace.
                      if (cause instanceof ApiRequestError && cause.status === 404) {
                        throw new Error(`加载工作流列表失败：${messageOf(cause)}`);
                      }
                      throw cause;
                    },
                  )
                : getWorkbench()
            : getWorkbench(graphId);
        /** An empty state tagged with the active graph, never the graphId-less new-draft shape. */
        const emptyStateForGraph = (graphId: string): WorkbenchState => ({
          graph: emptyLocalGraph(graphId),
          blackboard: emptyLocalBlackboard(),
          positions: {},
          revision: 0,
          canUndo: false,
          canRedo: false,
        });
        // Keep the hook's current draft when a stale request lands after a local-only exit
        // (e.g. the first starter node replaced the hook state without issuing a reload).
        const currentHookState = (): WorkbenchState => {
          if (newDraftRef.current) return localNewDraftWorkbench();
          const activeGraphId = activeGraphIdRef.current;
          const current = workbenchRef.current;
          if (
            activeGraphId !== null &&
            current.graph !== null &&
            current.blackboard !== null &&
            current.graph.graphId === activeGraphId
          ) {
            return {
              graph: current.graph,
              blackboard: current.blackboard,
              positions: current.positions,
              revision: currentDraftRevision(current),
              canUndo: current.canUndo,
              canRedo: current.canRedo,
            };
          }
          if (activeGraphId !== null) {
            const settled = latestWorkbenchLoadRef.current?.resolvedState;
            if (settled !== undefined && settled.graph.graphId === activeGraphId) return settled;
            return emptyStateForGraph(activeGraphId);
          }
          return localNewDraftWorkbench();
        };
        /** Whether the hook holds committed local progress newer than a load result. */
        const hookHasLocalProgressBeyond = (resolved: WorkbenchState): boolean => {
          const current = workbenchRef.current;
          const activeGraphId = activeGraphIdRef.current;
          if (current.graph === null || current.blackboard === null) return false;
          // A graph mismatch means the hook has not rendered the load we are comparing with
          // (or the operator switched away); it is not local progress.
          if (activeGraphId === null || current.graph.graphId !== activeGraphId) return false;
          const currentRevision = currentDraftRevision(current);
          // An older committed revision cannot be progress beyond the incoming load.
          if (currentRevision < resolved.revision) return false;
          if (currentRevision > resolved.revision) return true;
          return current.graph !== resolved.graph || current.blackboard !== resolved.blackboard;
        };
        const ownStateMatchesCurrent = (state: WorkbenchState): boolean => {
          if (newDraftRef.current) return false;
          const activeGraphId = activeGraphIdRef.current;
          return activeGraphId !== null && state.graph.graphId === activeGraphId;
        };
        const resolveLoadedState = async (state: WorkbenchState): Promise<WorkbenchState> => {
          if (newDraftRef.current) return localNewDraftWorkbench();
          const superseded = latestWorkbenchLoadRef.current;
          if (superseded === null || superseded.seq === seq) {
            if (startedInNewDraft) return currentHookState();
            if (graphId !== null) {
              if (draftEpochRef.current !== epoch || activeGraphIdRef.current !== graphId) {
                return currentHookState();
              }
            }
            // The unscoped initial load (graphId === null) intentionally adopts the server's
            // default workflow; keep letting it settle while initial resolution picks that graph.
            return state;
          }
          if (!superseded.settled) {
            // A newer load owns the hook. Wait for it instead of briefly seeding the local
            // empty draft at revision 0, but after it lands keep any local edit made meanwhile.
            try {
              const newerState = await superseded.promise;
              if (newDraftRef.current) return localNewDraftWorkbench();
              if (hookHasLocalProgressBeyond(newerState)) {
                return currentHookState();
              }
              return newerState;
            } catch {
              return ownStateMatchesCurrent(state) ? state : currentHookState();
            }
          }
          if (superseded.rejected) {
            // Never replay a rejected request: use this request's valid state when it still
            // describes the active graph, otherwise preserve the hook's current draft.
            return ownStateMatchesCurrent(state) ? state : currentHookState();
          }
          const resolved = superseded.resolvedState;
          if (resolved !== undefined) {
            const scopeMatches = !superseded.startedInNewDraft &&
              (superseded.graphId === null
                ? activeGraphIdRef.current === null ||
                  activeGraphIdRef.current === resolved.graph.graphId
                : superseded.graphId === activeGraphIdRef.current &&
                  superseded.epoch === draftEpochRef.current);
            // Reuse the settled result only while the hook has not moved past it. A starter
            // node replace or an optimistic blackboard edit happened after the newer load
            // settled must never be overwritten by that older resolved state.
            if (scopeMatches && !hookHasLocalProgressBeyond(resolved)) return resolved;
          }
          return currentHookState();
        };
        const record = {
          seq,
          promise: Promise.resolve(localNewDraftWorkbench()),
          startedInNewDraft,
          graphId,
          epoch,
          settled: false,
          rejected: false,
          resolvedState: undefined as WorkbenchState | undefined,
        };
        latestWorkbenchLoadRef.current = record;
        const promise = (async (): Promise<WorkbenchState> => {
          try {
            const state = await request;
            const resolved = await resolveLoadedState(state);
            const activeGraphId = newDraftRef.current ? null : activeGraphIdRef.current;
            loadedRevisionScopeRef.current = {
              graphId: resolved.graph.graphId,
              epoch:
                !newDraftRef.current && resolved.graph.graphId === activeGraphId
                  ? draftEpochRef.current
                  : -1,
              revision: resolved.revision,
            };
            record.settled = true;
            record.resolvedState = resolved;
            return resolved;
          } catch (cause) {
            record.settled = true;
            record.rejected = true;
            throw cause;
          } finally {
            initialLoadSettled = true;
          }
        })();
        record.promise = promise;
        return promise;
      },
      save: saveWorkbench,
    };
  }, [loadInitialWorkflows]);
  /**
   * Whether a graph-scoped request may leave the shell.
   *
   * Both halves matter: `newDraftRef` is the local draft that has no row yet, and a null
   * `activeGraphIdRef` (before resolution, or after a delete) must never fall back to the
   * server's "latest workflow" answer.
   */
  const hasValidGraphId = useCallback(
    (): boolean => !newDraftRef.current && activeGraphIdRef.current !== null,
    [],
  );
  /** Capture the current graph + draft generation, or null when no request may leave. */
  const captureDraftScope = useCallback(
    (options?: { allowSwitching?: boolean }): DraftScope | null => {
      const graphId = activeGraphIdRef.current;
      if (newDraftRef.current || graphId === null) return null;
      const scope = { epoch: draftEpochRef.current, graphId };
      const loading = draftSwitchScopeRef.current;
      if (
        options?.allowSwitching !== true &&
        loading !== null &&
        loading.graphId === scope.graphId &&
        loading.epoch === scope.epoch
      ) {
        return null;
      }
      return scope;
    },
    [],
  );
  /** Whether the captured scope is still the draft on screen (no new-draft entry, no switch). */
  const isDraftScopeCurrent = useCallback(
    (scope: DraftScope): boolean =>
      !newDraftRef.current &&
      draftEpochRef.current === scope.epoch &&
      activeGraphIdRef.current === scope.graphId,
    [],
  );
  const workbench = useWorkbench(workbenchApi);
  const [preview, dispatch] = useReducer(previewReducer, initialPreviewState(0, false, false));
  /**
   * The latest revision and draft, read synchronously by the shared-settings writer.
   *
   * That writer runs off React's render cycle (a serial async queue), so it cannot rely on the
   * `preview.revision` / `workbench` captured in the render that enqueued it: a write queued
   * behind an in-flight one must build on the revision that write just committed, not the one
   * from before it. Updated every render; also bumped explicitly after each landed write.
   */
  const previewRevisionRef = useRef(preview.revision);
  previewRevisionRef.current = preview.revision;
  const previewRef = useRef(preview);
  previewRef.current = preview;
  // Set once `flushPendingPositions` is created (it is declared far below, after the layout
  // helpers). `handleProposalArrived` uses this ref so it can kick the debounce convergence
  // off without a temporal-dead-zone dependency on that later `const`.
  const flushPendingPositionsRef = useRef<
    (() => Promise<{ revision: number; conflict: boolean }>) | null
  >(null);
  const workbenchRef = useRef(workbench);
  workbenchRef.current = workbench;
  /**
   * Issue #206 R2 S1: adopt a validated server snapshot without going through the hook's
   * `load()`. Callers check graph scope, session, request sequence and edit generation after
   * the GET returns and before this runs, so a slow response cannot overwrite local edits.
   */
  const applyWorkbenchSnapshot = useCallback((state: WorkbenchState): void => {
    workbenchRef.current.replace(
      state.graph,
      state.blackboard,
      state.canUndo,
      state.canRedo,
      state.positions,
    );
    previewRevisionRef.current = state.revision;
  }, []);

  /**
   * Issue #120 §2: preview-only layout state and the #82 single-step hold.
   *
   * `previewLayout` owns the composite canvas coordinates while a proposal preview is open
   * (retained + added + deleted ghosts). `layoutHold` does the same for a #82 step-edit
   * preview that has no App-level diff preview. Neither ever writes to the server until apply.
   */
  const [previewLayout, setPreviewLayoutState] = useState<PreviewLayout | null>(null);
  const previewLayoutRef = useRef<PreviewLayout | null>(null);
  const updatePreviewLayout = useCallback((next: PreviewLayout | null) => {
    previewLayoutRef.current = next;
    setPreviewLayoutState(next);
  }, []);
  const [layoutHold, setLayoutHoldState] = useState<LayoutHold | null>(null);
  const layoutHoldRef = useRef<LayoutHold | null>(null);
  const updateLayoutHold = useCallback((next: LayoutHold | null) => {
    layoutHoldRef.current = next;
    setLayoutHoldState(next);
  }, []);
  /**
   * Synchronous "a preview is opening" flag, covering the window between an entry point
   * (`propose` / the #82 `handleStepEditPreviewBegin`) and the layout snapshot landing.
   *
   * Dragging, tidying or `autoRelax` in that window used to start the 500ms debounce (or a
   * direct tidy save) because `preview.preview`/`layoutHold` were still null, so a PUT fired
   * after the preview opened and bumped the revision into a 409 (Issue #120 P1-1). The flag
   * is set synchronously before the first await and folded into `previewActive`, so layout
   * edits stay in memory for the whole window.
   */
  const previewOpeningRef = useRef(false);
  const [previewOpening, setPreviewOpeningState] = useState(false);
  /**
   * P2-3: openings are counted, not a single boolean. `propose` and the #82 step-edit
   * opening can overlap; only the last one to finish may clear `previewOpening`, so one
   * early return cannot re-open the P1-1 409 window while another opening is still running.
   */
  const previewOpeningDepthRef = useRef(0);
  const computePreviewActive = useCallback(
    (): boolean =>
      previewRef.current.preview !== null ||
      layoutHoldRef.current !== null ||
      previewLayoutRef.current !== null ||
      previewOpeningRef.current,
    [],
  );
  const setPreviewOpening = useCallback(
    (open: boolean) => {
      previewOpeningDepthRef.current = open
        ? previewOpeningDepthRef.current + 1
        : Math.max(0, previewOpeningDepthRef.current - 1);
      const active = previewOpeningDepthRef.current > 0;
      previewOpeningRef.current = active;
      setPreviewOpeningState(active);
      previewActiveRef.current = computePreviewActive();
    },
    [computePreviewActive],
  );
  /**
   * P2-2: the #82 hold opening can outlive an undo/redo that replaced the draft while its
   * `beginPreviewHold` flush was still in flight. Bumping this epoch (and setting
   * `layoutHoldCancelRequestedRef`) voids the pending `handleStepEditPreviewBegin` so a late
   * hold cannot cover the undone coordinates. `layoutHoldOpeningRef` was write-only dead
   * code and is intentionally gone.
   */
  const layoutHoldCancelRequestedRef = useRef(false);
  const layoutHoldOpenEpochRef = useRef(0);
  /**
   * Invalidates an in-flight preview tidy whose result would otherwise land after the preview
   * was applied, discarded or undone — leaving the canvas stuck on stale composite coordinates
   * (Issue #120 P1-2). Bumped on every preview-session boundary.
   */
  const previewTidyGenerationRef = useRef(0);
  const bumpPreviewTidyGeneration = useCallback(() => {
    previewTidyGenerationRef.current += 1;
  }, []);
  const previewActive = preview.preview !== null || layoutHold !== null || previewOpening;
  const previewActiveRef = useRef(false);
  previewActiveRef.current =
    preview.preview !== null ||
    layoutHold !== null ||
    previewLayoutRef.current !== null ||
    previewOpeningRef.current;
  /** Fallback viewport when the canvas handle is unavailable (tests / first frame). */
  const lastViewportRef = useRef<PreviewViewport>({ x: 0, y: 0, zoom: 1 });

  // Whenever the pending preview closes by any path (applied, cancelled, undo/redo, reload,
  // conflict, supersede), drop the preview-only layout copy.
  useEffect(() => {
    if (preview.preview === null && previewLayoutRef.current !== null) {
      updatePreviewLayout(null);
    }
  }, [preview.preview, updatePreviewLayout]);

  /** Clear the canvas after a create/settle when the follow-up reload fails; the URL keeps
   * the new graphId so a refresh recovers, and a zero revision forces the next write to
   * reload instead of overwriting the server draft with an empty local graph. */
  const adoptUnloadedGraphFallback = useCallback((graphId: string, cause: unknown) => {
    workbenchRef.current.replace(
      emptyLocalGraph(graphId),
      emptyLocalBlackboard(),
      false,
      false,
      {},
    );
    dispatch(resetPreviewFromWorkbench({ revision: 0, canUndo: false, canRedo: false }));
    setShellError(`工作流已就绪，但草稿加载失败，请刷新页面重试：${messageOf(cause)}`);
  }, []);

  const [runs, setRuns] = useState<RunSummary[]>([]);
  // A URL run id always means a read-only history replay. The workbench starts with no
  // selection; a history deep link restores it only after the snapshot is fetched and its
  // graph ownership verified (see the snapshot effect). Kept `null` here so no stream/run
  // request fires against an unverified cross-workflow id (Issue #122 review P1-3).
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
  const [selectedNodeId, setSelectedNodeIdState] = useState<string | null>(null);
  /**
   * The canvas multi-selection (Issue #120 §5). A single click still mirrors into
   * `selectedNodeId` so the existing drawer/inspector semantics are unchanged; >=2 ids
   * clear `selectedNodeId` and only drive the tidy scope and highlight set.
   */
  const [selectedNodeIds, setSelectedNodeIds] = useState<string[]>([]);
  const setSelectedNodeId = useCallback((nodeId: string | null) => {
    setSelectedNodeIdState(nodeId);
    setSelectedNodeIds(nodeId === null ? [] : [nodeId]);
  }, []);
  const selectedNodeIdsRef = useRef<string[]>([]);
  selectedNodeIdsRef.current = selectedNodeIds;
  /** The selected connection, kept in sync from the canvas so ⌫ can break it (F3). */
  const [selectedEdgeId, setSelectedEdgeId] = useState<string | null>(null);
  /** Which tab a freshly mounted node drawer should open on; `null` means its default. */
  const [drawerTab, setDrawerTab] = useState<DrawerTab | null>(null);
  /** Re-requests `drawerTab` when a card asks for the same tab on an already-open drawer. */
  const [drawerTabNonce, setDrawerTabNonce] = useState(0);
  /**
   * A one-shot instruction to pre-fill the workflow agent's composer, used by the edge
   * warning's "交给助手修复". `nonce` forces a re-seed when the same text is sent twice.
   */
  const [agentSeed, setAgentSeed] = useState<{ text: string; nonce: number } | null>(null);
  const [previewCache, dispatchPreviewCache] = useReducer(
    previewCacheReducer,
    emptyPreviewCache,
  );
  const { artifactIds: previewArtifactIds, errors: cachedPreviewErrors } = previewCache;
  /*
   * A preview belongs to one run. Switching runs must drop both the bodies and their
   * errors, and a response that lands after the switch must not repopulate the new run's
   * cache with the old run's artifact.
   */
  const activeRunIdRef = useRef(selectedRunId);
  /**
   * The selected run, written synchronously alongside `activeRunIdRef`.
   *
   * A rerun switches the shell onto the run the server just created — but only if the
   * operator has not picked another run while the request was in flight. Reading state in
   * that async continuation would see the value from the render that started the click.
   */
  const selectedRunIdRef = useRef(selectedRunId);
  /** A ref so the popstate listener can switch workflows without depending on the callback. */
  const switchWorkflowRef = useRef<(graphId: string) => Promise<boolean>>(async () => false);
  const previewSeqRef = useRef(0);
  const previewReqSeqRef = useRef<Record<string, number>>({});
  const runArtifactIdsRef = useRef<Record<string, string>>({});
  useEffect(() => {
    activeRunIdRef.current = selectedRunId;
    selectedRunIdRef.current = selectedRunId;
    previewReqSeqRef.current = {};
    runArtifactIdsRef.current = {};
    dispatchPreviewCache({ type: 'runChanged' });
  }, [selectedRunId]);
  const [skills, setSkills] = useState<SkillSummary[]>([]);
  const [skillsError, setSkillsError] = useState<string | null>(null);
  // `skills` starts empty while the first fetch is in flight; only a completed read may
  // flag a step as 技能不可用, or every skill step would flash broken on load.
  const [skillsLoaded, setSkillsLoaded] = useState(false);
  // Skills published by the current session are known immediately, until the refresh that
  // follows the promoted batch replaces the list with the server's answer.
  const [optimisticSkillIds, setOptimisticSkillIds] = useState<readonly string[]>([]);
  const skillAvailability = useMemo(
    () => deriveSkillAvailability(skills, skillsLoaded, skillsError, optimisticSkillIds),
    [skills, skillsLoaded, skillsError, optimisticSkillIds],
  );
  // A skill-list refresh after a publish can outlive the component or race a newer refresh;
  // both are guarded so a stale response never overwrites newer skills or sets state on a
  // dead screen.
  const skillsMountedRef = useRef(true);
  const skillsRefreshSeqRef = useRef(0);
  useEffect(() => {
    skillsMountedRef.current = true;
    return () => {
      skillsMountedRef.current = false;
    };
  }, []);
  const refreshSkills = useCallback(async (): Promise<SkillRefreshResult | null> => {
    const seq = ++skillsRefreshSeqRef.current;
    try {
      const next = await listSkills();
      if (!skillsMountedRef.current || seq !== skillsRefreshSeqRef.current) return null;
      setSkills(next);
      setSkillsError(null);
      setSkillsLoaded(true);
      // The authoritative list replaces any optimistic placeholders from earlier publishes.
      setOptimisticSkillIds((prev) => (prev.length === 0 ? prev : []));
      return { skills: next, skillsUnavailable: false };
    } catch (cause) {
      if (!skillsMountedRef.current || seq !== skillsRefreshSeqRef.current) return null;
      // Keep the previous snapshot and `skillsLoaded` intact: a failed refresh must not
      // wipe the list or pretend the failed read is authoritative.
      setSkillsError(messageOf(cause));
      return { skills: [], skillsUnavailable: true };
    }
  }, []);
  /** Per-node evolution state for the draft on screen, tagged with the graph it belongs to. */
  const [evolution, setEvolution] = useState<{
    graphId: string;
    nodes: Record<string, SkillEvolutionNodeState>;
  } | null>(null);
  const evolutionRef = useRef(evolution);
  evolutionRef.current = evolution;
  const evolutionRecordsRef = useRef<{
    graphId: string;
    records: SkillEvolutionRecordView[];
    nextCursor?: string;
  } | null>(null);
  const evolutionGraphIdRef = useRef<string | null>(null);
  const evolutionRequestSeqRef = useRef(0);
  /** Evolution history records for the draft on screen, newest first (Issue #68 D6). */
  const [evolutionRecords, setEvolutionRecords] = useState<{
    graphId: string;
    records: SkillEvolutionRecordView[];
    nextCursor?: string;
  } | null>(null);
  /** Whether the right-hand 「技能优化记录」 drawer is open. */
  const [evolutionDrawerOpen, setEvolutionDrawerOpen] = useState(false);
  /** Focus target when the drawer opens from a toast / run-history tag. */
  const [evolutionDrawerFocus, setEvolutionDrawerFocus] = useState<{
    nodeId?: string;
    recordId?: string;
    runId?: string;
  } | null>(null);
  /** In-place toast for a newly settled evolution attempt or auto rollback. */
  const [evolutionToast, setEvolutionToast] = useState<{
    nodeId: string;
    kind: 'applied' | 'failed' | 'rolled_back' | 'restored';
    recordId?: string;
    rollbackReason?: string;
    restoredVersionLabel?: string;
  } | null>(null);
  /** Issue 110 / #153: per-node versions, restore events and true totals from the version route. */
  const [skillVersionDetails, setSkillVersionDetails] = useState<{
    graphId: string;
    versionsByNode: Record<string, SkillVersionView[]>;
    eventsByNode: Record<string, SkillVersionRestoreEvent[]>;
    totalByNode: Record<string, number>;
  } | null>(null);
  /** Issue 110: controlled-trial dialog state machine (normal or safety-blocked). */
  const [versionTrialDialog, setVersionTrialDialog] = useState<{
    nodeId: string;
    versionId: string;
    blockedReasons?: TrialBlockedReason[];
    error?: string | null;
    submitting?: boolean;
  } | null>(null);
  /** Issue 110: last fail-closed safety verdict per node, so the panel disables 发起试跑. */
  const [versionTrialSafety, setVersionTrialSafety] = useState<
    Record<string, SkillVersionTrialSafety>
  >({});
  /** Records already toasted / primed, so old records do not re-toast on load. */
  const evolutionNotifiedRef = useRef<Set<string>>(new Set());
  const evolutionPrimedGraphRef = useRef<string | null>(null);
  /** Issue #153 P2-6: monotonically increasing sequence for version-detail fetches. */
  const skillVersionDetailsSeqRef = useRef(0);
  /** Viewport anchor of the run-history trigger, for left-aligned menu placement (P2 ②). */
  const [runMenuAnchor, setRunMenuAnchor] = useState<{ left: number; bottom: number } | null>(null);
  evolutionRecordsRef.current = evolutionRecords;
  const [agentPending, setAgentPending] = useState(false);
  const [agentError, setAgentError] = useState<string | null>(null);
  /** A one-line success/explanation note from the last single-node turn, shown in the inspector. */
  const [agentNotice, setAgentNotice] = useState<string | null>(null);
  const [decisionError, setDecisionError] = useState<string | null>(null);
  const [decisionPending, setDecisionPending] = useState(false);
  const [shellError, setShellError] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const startingRef = useRef(false);
  const lastStartAtRef = useRef(0);
  /**
   * In-flight lock for `applyMutationsDirect`. A second gesture arriving while the first
   * write is still on the wire would carry the same `preview.revision` and collide on a 409;
   * dropping it keeps structural edits serialised (F1).
   */
  const directApplyingRef = useRef(false);
  /**
   * Whether the canvas is currently replaying a frozen history snapshot (Issue #52 P1-4).
   * Read synchronously by every draft-write handler so *any* path that survives the visual
   * disables — a shortcut, the command palette, a drawer button — cannot write the draft.
   * Updated every render right where `viewingSnapshot` is derived.
   */
  const viewingSnapshotRef = useRef(false);
  /** A neutral top-centre notice (e.g. a refused connection); clears itself after a beat. */
  const [toast, setToast] = useState<string | null>(null);
  /* ---- Issue #206: migrate from external assistant (desktop-only local channel) ---- */
  const [migrationDrawerOpen, setMigrationDrawerOpen] = useState(false);
  const [migrationStatus, setMigrationStatus] = useState<MigrationChannelStatus | null>(null);
  const [migrationGuideText, setMigrationGuideText] = useState<string | null>(null);
  const [migrationError, setMigrationError] = useState<string | null>(null);
  const [migrationBusy, setMigrationBusy] = useState(false);
  const [migrationPendingSecrets, setMigrationPendingSecrets] = useState<MigrationSecretRow[]>([]);
  const [migrationReadySecrets, setMigrationReadySecrets] = useState<MigrationSecretRow[]>([]);
  const [migrationSecretsWarning, setMigrationSecretsWarning] = useState<string | null>(null);
  const [migrationDraftNotice, setMigrationDraftNotice] = useState<{
    graphId: string;
    title: string;
    collapsed: boolean;
  } | null>(null);
  const migrationStatusRef = useRef<MigrationChannelStatus | null>(null);
  const migrationDrawerOpenRef = useRef(false);
  migrationDrawerOpenRef.current = migrationDrawerOpen;
  const importedMigrationKeysRef = useRef<Set<string>>(new Set());
  const appMountedRef = useRef(true);
  /** Channel-session identity and monotonic counters invalidate late async write-backs. */
  const migrationSessionEpochRef = useRef(0);
  const migrationSessionKeyRef = useRef('closed');
  const migrationStatusReqSeqRef = useRef(0);
  const migrationSecretsReqSeqRef = useRef(0);
  /** Counts in-flight secret metadata reads so the 2s poll skips while one is pending. */
  const migrationSecretsInFlightRef = useRef(0);
  const migrationRunsReqSeqRef = useRef(0);
  const migrationActionSeqRef = useRef(0);
  const migrationWorkflowEventSeqRef = useRef(0);
  const migrationDraftEventSeqRef = useRef<Record<string, number>>({});
  const migrationDeepLinkSeqRef = useRef(0);
  const pendingNotificationApprovalRef = useRef<{
    seq: number;
    graphId: string;
    graphEpoch: number;
    runId: string;
    nodeId: string;
    kind: NonNullable<MigrationDeepLinkPayload['checkpointKind']>;
    sessionId?: string;
  } | null>(null);
  /**
   * Set when an external `draft_updated` arrives for a dirty draft (Issue #206 R1 P1-1).
   * Delayed position/shared-setting writers bound to this graph+epoch are paused, and any
   * in-flight 409 for the paused draft is barred from reloading over the local edits.
   */
  const migrationDraftPauseRef = useRef<{ graphId: string; epoch: number } | null>(null);
  /**
   * Issue #206 R3 P1-2: a clean active draft's `draft_updated` handler is syncing an external
   * revision (workflow refresh, GET, layout save). Scoped by graph+epoch and released by token
   * so a late stale flow cannot clear a newer event's barrier.
   */
  const migrationExternalSyncRef = useRef<{
    graphId: string;
    epoch: number;
    token: number;
    title: string;
  } | null>(null);
  const migrationExternalSyncSeqRef = useRef(0);
  /** Last real committed snapshot for nested switch rollback; never holds a temp empty shell. */
  const lastCommittedRollbackRef = useRef<CommittedDraftRollback | null>(null);
  /** Latest `draft_updated` info per graph, kept even while that graph is mid-switch (P1-A). */
  const migrationDraftUpdateInfoRef = useRef<
    Record<string, { seq: number; title: string; updatedAt: string }>
  >({});
  /** Post-unlock merged reload fallback when a switch exhausts its in-lock refetch budget. */
  const pendingSwitchDraftReloadRef = useRef<{
    graphId: string;
    title: string;
    seq: number;
  } | null>(null);
  const migrationDraftReloadRef = useRef<
    | ((
        graphId: string,
        title: string,
        options?: { manual?: boolean; guard?: () => boolean },
      ) => Promise<boolean>)
    | null
  >(null);
  const isMigrationDraftWritePaused = useCallback((scope: DraftScope): boolean => {
    const pause = migrationDraftPauseRef.current;
    return pause !== null && pause.graphId === scope.graphId && pause.epoch === scope.epoch;
  }, []);
  const isMigrationExternalSyncInFlight = useCallback((scope: DraftScope): boolean => {
    const sync = migrationExternalSyncRef.current;
    return (
      sync !== null && sync.graphId === scope.graphId && sync.epoch === scope.epoch
    );
  }, []);
  const applyMigrationStatus = useCallback((status: MigrationChannelStatus | null): void => {
    const nextKey = migrationChannelSessionKey(status);
    if (nextKey !== migrationSessionKeyRef.current) {
      migrationSessionKeyRef.current = nextKey;
      migrationSessionEpochRef.current += 1;
      migrationSecretsReqSeqRef.current += 1;
      migrationRunsReqSeqRef.current += 1;
    }
    // Any status mutation invalidates older status/list readbacks (events can race each other).
    migrationStatusReqSeqRef.current += 1;
    migrationStatusRef.current = status;
    setMigrationStatus(status);
  }, []);
  /* ---- Issue #52 stage B: trial sampling, per-item lists, batch review console ---- */
  const [trialState, setTrialState] = useState<TrialState>(DEFAULT_TRIAL_STATE);
  /** Runs started with a narrowing trial scope, so their artifacts carry 「试跑预览」. */
  const [trialRunIds, setTrialRunIds] = useState<ReadonlySet<string>>(() => new Set());
  const [itemsByNode, setItemsByNode] = useState<Record<string, NodeItemsResponse>>({});
  const [itemsResponseRunId, setItemsResponseRunId] = useState<string | null>(null);
  const [itemsLoading, setItemsLoading] = useState<Record<string, boolean>>({});
  const [itemsError, setItemsError] = useState<Record<string, string | null>>({});
  const [reviewConsoleNodeId, setReviewConsoleNodeId] = useState<string | null>(null);
  /** Per-card freeze in flight, keyed by artifact node id, so only that card shows 冻结中. */
  const [freezingNodeId, setFreezingNodeId] = useState<string | null>(null);
  /** Frozen upstream lists (artifact node id -> frozenListId) reused by later trial runs. */
  const [frozenLists, setFrozenLists] = useState<Record<string, string>>({});
  /** Whether the bottom run-data panel is expanded. */
  const [dataPanelExpanded, setDataPanelExpanded] = useState(false);
  /**
   * The canvas bottom dock element the collapsed "修改工作流" capsule is portaled into, so it
   * shares one centred row with the run-data capsule and both are measured against the
   * visible canvas `<section>` rather than the whole row (which also holds the settings rail
   * and the right-hand drawers). Held in state, not a ref, because the portaling panel lives
   * outside the section and only learns the target once the dock has mounted.
   */
  const [agentTriggerTarget, setAgentTriggerTarget] = useState<HTMLDivElement | null>(null);
  /** Whether the ⌘K command palette is open. */
  const [paletteOpen, setPaletteOpen] = useState(false);
  /**
   * A one-shot request to open the in-place rename editor on the selected node. `nonce`
   * re-opens it when the same node is renamed twice in a row.
   */
  const [renameRequest, setRenameRequest] = useState<{ nodeId: string; nonce: number } | null>(
    null,
  );
  const renameNonceRef = useRef(0);
  const [tidying, setTidying] = useState(false);
  const tidyingRef = useRef(false);
  /** True while a first-screen/import auto-tidy is laying out and saving; suppresses the
   * Canvas `autoRelax` so the two never race a duplicate save (Issue #120 P2-9/P2-7). */
  const [autoTidying, setAutoTidyingState] = useState(false);
  const autoTidyingRef = useRef(false);
  /**
   * P2-7: set when an auto-tidy finishes, so the Canvas's one-shot `autoRelax` callback that
   * fires right after mount is swallowed instead of starting a redundant positions PUT. It is
   * cleared on the next positions report (an unchanged report is dropped; a real drag passes).
   */
  const autoRelaxGuardRef = useRef(false);
  const setAutoTidying = useCallback((active: boolean) => {
    autoTidyingRef.current = active;
    if (!active) autoRelaxGuardRef.current = true;
    setAutoTidyingState(active);
  }, []);
  const [bootstrapping, setBootstrapping] = useState(false);
  /**
   * POST created the example row but a follow-up draft read failed with a non-404 error.
   * Keeps the created UUID (never re-POST) and offers an explicit retry-read entry.
   */
  const [bootstrapRecovery, setBootstrapRecovery] = useState<{
    graphId: string;
    message: string;
  } | null>(null);
  /** Synchronous lock for the first-node write so a double click creates only one workflow. */
  const starterNodeBusyRef = useRef(false);
  /**
   * The live build job for the "one sentence → workflow" path (Issue #35).
   *
   * `null` means no build is in flight: the blank/template paths never set it, so they keep
   * the synchronous `bootstrapping` behaviour untouched. When set, the shell renders the
   * {@link BuildWorkspace} overlay and disables Run until the job settles.
   */
  const [buildJob, setBuildJob] = useState<{
    creationId: string;
    graphId: string;
    name: string;
    instruction: string;
  } | null>(null);
  const [buildStartedAt, setBuildStartedAt] = useState(0);
  /** A once-a-second clock so the elapsed timer ticks without re-reading Date.now per render. */
  const [buildClock, setBuildClock] = useState(0);
  const [completionToast, setCompletionToast] = useState<BuildSettledSummary | null>(null);
  /** Guards the settle→reload transition so a replayed `settled` cannot reload twice. */
  const settledHandledRef = useRef<string | null>(null);
  /** Set when a build settles so the freshly mounted Canvas gets one fitView with padding. */
  const fitAfterBuildRef = useRef(false);
  /** Active/recoverable jobs for the 2B top-bar badge, polled from `listActiveBuildJobs`. */
  const [activeBuilds, setActiveBuilds] = useState<ActiveBuildJobSummary[]>([]);
  /** Re-read the 2B badge list immediately (after an action, so it never waits for the poll). */
  const refreshActiveBuilds = useCallback(async (): Promise<void> => {
    try {
      const list = await listActiveBuildJobs();
      setActiveBuilds(list);
    } catch {
      // Badge only; keep the last known list on a transient failure.
    }
  }, []);
  /** Optimistically move one job's status so the badge updates before the refetch lands. */
  const patchActiveBuild = useCallback(
    (creationId: string, status: ActiveBuildJobSummary['status']): void => {
      setActiveBuilds((list) =>
        list.map((entry) =>
          entry.creationId === creationId ? { ...entry, status } : entry,
        ),
      );
    },
    [],
  );
  const buildStream = useBuildJobStream(buildJob?.creationId ?? null, { token: operatorToken() });
  const buildProgress = useMemo(
    () => buildStream.events.reduce(projectBuildEvent, initBuildProgress(buildJob?.graphId ?? '')),
    [buildStream.events, buildJob?.graphId],
  );
  /**
   * The pre-run check report, when something needs the operator's attention.
   *
   * A blocking item is not the operator's call — the dialog only points back at what to fix.
   * Suggestions are theirs to skip, so the dialog offers "忽略提醒，仍然运行" and the
   * acknowledgement travels with the start request.
   */
  const [preflight, setPreflight] = useState<PreflightReport | null>(null);
  /** A server rejection shown inside the preflight dialog (e.g. a 422 after a model was disabled). */
  const [preflightError, setPreflightError] = useState<string | null>(null);
  /**
   * The 3A environment confirmation (Issue #47): ambiguous accounts, missing env vars and
   * accounts still pending login. When set, it takes the place of the generic pre-run dialog
   * so the operator can pick an account in place instead of being told to run without one.
   */
  const [accountPreflight, setAccountPreflight] = useState<AccountPreflightModel | null>(null);
  /**
   * A one-shot request to bring a node or a set of edges into view. `nonce` makes the same
   * target focus again when the operator clicks twice.
   */
  const [focusRequest, setFocusRequest] = useState<{
    nodeId?: string;
    edgeIds?: readonly string[];
    nonce: number;
  } | null>(null);
  const focusNonceRef = useRef(0);
  const [focusBounds, setFocusBounds] = useState<{
    bounds: { x: number; y: number; width: number; height: number };
    padding?: number;
    duration?: number;
    nonce: number;
  } | null>(null);
  const focusBoundsNonceRef = useRef(0);
  const focusPositionsBounds = useCallback(
    (
      positions: CanvasPositions,
      nodeIds: readonly string[],
      nodeSizes: ReadonlyMap<string, { width: number; height: number }>,
    ) => {
      const bounds = boundsForPositions(positions, nodeIds, nodeSizes);
      if (bounds === null) return;
      focusBoundsNonceRef.current += 1;
      setFocusBounds({
        bounds,
        padding: 0.35,
        duration: 250,
        nonce: focusBoundsNonceRef.current,
      });
    },
    [],
  );
  /** The last pending approval the top-bar badge focused, so the next click advances. */
  const lastApprovalKeyRef = useRef<string | null>(null);

  /* ---- M1.6 shell state ---- */

  const theme = useTheme();

  /*
   * The card boxes React Flow last measured, reported up from the canvas.
   *
   * Held in a ref rather than state: it is read by Tidy Up and by the layout a batch apply
   * runs, neither of which should re-render the shell once per measurement.
   */
  const measuredNodeSizes = useRef<NodeSizeMap>(new Map());
  const handleNodeSizesChange = useCallback((sizes: NodeSizeMap) => {
    measuredNodeSizes.current = sizes;
  }, []);

  /** Which workflow the canvas is showing; `null` means "the newest", resolved by the server. */
  const [activeGraphId, setActiveGraphId] = useState<string | null>(() =>
    newDraftRef.current ? null : readGraphIdFromUrl(),
  );
  // P2-5: a pending focus-bounds request belongs to the graph it was computed for. Switching
  // workflows (and a reload that remounts the Canvas) clears it so stale coordinates never
  // override the new graph's fitView.
  useEffect(() => {
    setFocusBounds(null);
  }, [activeGraphId]);
  // P2-5: a non-silent reload flips `workbench.loading`, which unmounts and remounts the Canvas.
  // The remount resets the canvas's applied-nonce guard, so a stale `focusBounds` set before the
  // reload would re-fit the old box over the fresh canvas. Drop it whenever a load starts.
  useEffect(() => {
    if (workbench.loading === true) setFocusBounds(null);
  }, [workbench.loading]);
  /**
   * Single source of truth for agent-proposal outcomes on the active graph.
   *
   * Both the sidebar proposal card and the canvas diff preview read this map; the shell is
   * the only writer, so applying/discarding in one place removes the other's actions in the
   * same commit. Absent = still actionable; settled outcomes persist per graph in
   * sessionStorage so a refresh or workflow switch cannot resurrect old buttons.
   */
  const [proposalStatus, setProposalStatus] = useState<ProposalStatusMap>(() =>
    loadProposalStatus(newDraftRef.current ? null : readGraphIdFromUrl()),
  );
  const pendingSupersedeRef = useRef<{
    graphId: string | null;
    proposalId: string;
    supersededIds: readonly string[];
  } | null>(null);
  const updateProposalStatus = useCallback((action: ProposalStatusAction) => {
    setProposalStatus((current) => proposalStatusReducer(current, action));
  }, []);
  const flushPendingSupersedeToStorage = useCallback(() => {
    const pending = pendingSupersedeRef.current;
    if (pending === null) return;
    pendingSupersedeRef.current = null;
    const stored = loadProposalStatus(pending.graphId);
    saveProposalStatus(
      pending.graphId,
      proposalStatusReducer(stored, { type: 'superseded', ids: pending.supersededIds }),
    );
  }, []);
  const resetProposalStatuses = useCallback(() => {
    // A new conversation discards its pending supersede together with the transcript.
    pendingSupersedeRef.current = null;
    updateProposalStatus({ type: 'reset' });
  }, [updateProposalStatus]);
  /**
   * Clear the preview-only layout when a fresh proposal supersedes an open preview.
   *
   * Supersede is not a user-intent discard, so restore the pre-preview coordinates (the canvas
   * must not keep showing the abandoned preview layout) but leave the viewport where it is —
   * matching the #121 supersede behaviour, which only cancels the preview machine.
   */
  const restorePreviewLayoutForSupersede = useCallback(() => {
    const layout = previewLayoutRef.current;
    if (layout === null) return;
    // Any tidy still running against the superseded preview must not resurrect its layout.
    bumpPreviewTidyGeneration();
    const wb = workbenchRef.current;
    if (wb.graph !== null && wb.blackboard !== null) {
      wb.replace(
        wb.graph,
        wb.blackboard,
        previewRef.current.canUndo,
        previewRef.current.canRedo,
        discardPositions(layout).positions,
      );
    }
    updatePreviewLayout(null);
  }, [bumpPreviewTidyGeneration, updatePreviewLayout]);
  const handleProposalArrived = useCallback(
    (proposalId: string, supersededIds: readonly string[]) => {
      const currentPreview = previewRef.current;
      const openPreviewId = currentPreview.preview?.proposalId;
      if (
        currentPreview.status === 'applying' &&
        openPreviewId !== undefined &&
        openPreviewId !== proposalId &&
        supersededIds.includes(openPreviewId)
      ) {
        // An old proposal is mid-apply: keep the preview machine in 'applying' until it
        // settles, then supersede/cancel in the effect below. Bind it to the graph so a
        // workflow switch can never write the old graph's ids into the new graph.
        pendingSupersedeRef.current = {
          graphId: activeGraphIdRef.current,
          proposalId,
          supersededIds,
        };
        return;
      }
      pendingSupersedeRef.current = null;
      // Product revision 3 (Issue #120 §2): converge any in-flight 500ms layout debounce
      // before the panel opens this proposal's streaming auto-preview, so a PUT cannot fire
      // 500ms after the preview opens and bump the revision into a 409 (see the NOTE on
      // `beginPreviewHold`). The `propose` that actually opens the preview awaits the same
      // flush; this only kicks the convergence off one tick earlier.
      void flushPendingPositionsRef.current?.();
      updateProposalStatus({ type: 'superseded', ids: supersededIds });
      if (
        openPreviewId !== undefined &&
        openPreviewId !== proposalId &&
        supersededIds.includes(openPreviewId)
      ) {
        restorePreviewLayoutForSupersede();
        dispatch({ type: 'cancelled' });
      }
    },
    [restorePreviewLayoutForSupersede, updateProposalStatus],
  );
  useEffect(() => {
    const pending = pendingSupersedeRef.current;
    if (pending === null || preview.status === 'applying') return;
    pendingSupersedeRef.current = null;
    if (pending.graphId !== activeGraphIdRef.current) {
      // The active graph changed while this was deferred: settle against the original
      // graph's stored state instead of polluting the newly active graph.
      const stored = loadProposalStatus(pending.graphId);
      saveProposalStatus(
        pending.graphId,
        proposalStatusReducer(stored, { type: 'superseded', ids: pending.supersededIds }),
      );
      return;
    }
    updateProposalStatus({ type: 'superseded', ids: pending.supersededIds });
    const openPreviewId = preview.preview?.proposalId;
    if (
      openPreviewId !== undefined &&
      openPreviewId !== pending.proposalId &&
      pending.supersededIds.includes(openPreviewId)
    ) {
      restorePreviewLayoutForSupersede();
      dispatch({ type: 'cancelled' });
    }
  }, [preview, restorePreviewLayoutForSupersede, updateProposalStatus]);
  useEffect(() => {
    saveProposalStatus(activeGraphIdRef.current, proposalStatus);
  }, [proposalStatus]);
  /** Leave the local new-draft state and drop `?new=1`; idempotent. */
  const exitNewDraft = useCallback(() => {
    if (!newDraftRef.current) return;
    draftEpochRef.current += 1;
    newDraftRef.current = false;
    setNewDraft(false);
    const url = new URL(window.location.href);
    url.searchParams.delete('new');
    window.history.replaceState(null, '', url);
  }, []);
  /**
   * The same value, written synchronously.
   *
   * `workbenchApi.load` reads it at call time, and a handler calls `reload()` immediately
   * after choosing a workflow — before React has re-rendered. Going through the state alone
   * would therefore reload the *previous* workflow's draft.
   */
  const chooseGraphId = useCallback((graphId: string | null) => {
    const switching = activeGraphIdRef.current !== graphId;
    const leavingNewDraft = graphId !== null && newDraftRef.current;
    // Initial resolution re-affirms the graph already named by `?graph=`; that is not a
    // switch, so keep its epoch stable for the initial workbench load.
    if (switching || leavingNewDraft) draftEpochRef.current += 1;
    if (switching || leavingNewDraft) {
      // Invalidate delayed draft writers and any migration draft hold bound to the graph
      // being left (Issue #206 R1 Standards P1-1).
      draftWriteGenerationRef.current += 1;
      migrationDraftPauseRef.current = null;
      setMigrationDraftNotice(null);
    }
    if (leavingNewDraft) {
      newDraftRef.current = false;
      setNewDraft(false);
    }
    // Switching workflows must clear the previous workflow's run badge; a run only exists in
    // one graph, so the old selection cannot describe the newly shown canvas. Clearing the
    // runs list too stops the follow-newest effect from re-adopting the previous graph's
    // newest run before the scoped poll returns — the "第 1 次 · 00:23 · 失败" that lingered on
    // a freshly created blank workflow.
    //
    // The one exception is a link's `?run=`: it names a run explicitly, so the initial graph
    // resolution must not clear it (a link may even omit `?graph=`). Only a later, real
    // workflow switch drops the selection.
    const keepInitialRun = bootstrappingGraphRef.current && readRunIdFromUrl() !== null;
    if (!keepInitialRun) {
      setSelectedRunId(
        runIdAfterGraphSwitch(activeGraphIdRef.current, graphId, selectedRunIdRef.current),
      );
    }
    if (switching) setRuns([]);
    if (switching || leavingNewDraft) setTrialState(DEFAULT_TRIAL_STATE);
    activeGraphIdRef.current = graphId;
    setActiveGraphId(graphId);
    if (switching || leavingNewDraft) {
      // Any supersede deferred by an in-flight apply belongs to the graph we are leaving;
      // persist it there before loading the next graph's statuses.
      flushPendingSupersedeToStorage();
      setProposalStatus(loadProposalStatus(graphId));
    }
    // Measurements belong to the graph that produced them: node ids are only unique within
    // a graph, so a same-id card in the next workflow would inherit a size it never drew.
    measuredNodeSizes.current = new Map();
    // Keep the URL in step so a reload or a shared link opens the same workflow. `replace`
    // rather than `push`: switching workflows is not a navigation the back button should
    // walk back through one at a time. A real switch also leaves any history replay, dropping
    // the stale `?run=` (Issue #122) — the initial resolution keeps a link's run, above.
    const url = new URL(window.location.href);
    if (graphId === null) url.searchParams.delete('graph');
    else {
      url.searchParams.set('graph', graphId);
      url.searchParams.delete('new');
    }
    if (!keepInitialRun) url.searchParams.delete('run');
    window.history.replaceState(null, '', url);
    // The router caches the query string; a direct write above must be re-read so the derived
    // `historyMode` follows this switch (the router's own navigations update it themselves).
    viewMode.syncFromUrl();
  }, [flushPendingSupersedeToStorage, viewMode.syncFromUrl]);
  /** A ref so async effects can switch workflow without depending on this callback's identity. */
  const chooseGraphIdRef = useRef(chooseGraphId);
  chooseGraphIdRef.current = chooseGraphId;
  // A reload of `?new=1&graph=old` keeps the new draft (graphId is ignored); drop the stale
  // graph parameter so the URL cannot later be mistaken for a request for that workflow. A
  // stray `?run=` on a new-draft URL would otherwise put the blank draft into read-only history
  // (Issue #122 review P2-2), so it is dropped and the router re-reads.
  useEffect(() => {
    if (!newDraftRef.current) return;
    const url = new URL(window.location.href);
    if (url.searchParams.get('new') !== '1') return;
    if (!url.searchParams.has('graph') && !url.searchParams.has('run')) return;
    url.searchParams.delete('graph');
    url.searchParams.delete('run');
    url.searchParams.set('new', '1');
    window.history.replaceState(null, '', url);
    viewMode.syncFromUrl();
  }, [viewMode.syncFromUrl]);
  const [workflows, setWorkflows] = useState<WorkflowSummary[]>([]);
  const [defaultGraphId, setDefaultGraphId] = useState<string | null>(null);
  const [workflowTemplates, setWorkflowTemplates] = useState<WorkflowTemplate[]>([]);
  const [workflowMenuOpen, setWorkflowMenuOpen] = useState(false);
  const [runMenuOpen, setRunMenuOpen] = useState(false);
  const [runHistory, setRunHistory] = useState<RunHistoryEntry[]>([]);
  const [runCursor, setRunCursor] = useState<string | null>(null);
  /**
   * A run whose deletion was refused because it is locked (Issue #52). Set from the DELETE
   * 409 `run_locked` branch; the shell renders an unlock confirmation for it.
   */
  const [deleteBlockedRunId, setDeleteBlockedRunId] = useState<string | null>(null);

  /*
   * The frozen graph of the selected history run, for a read-only replay (Issue #122).
   *
   * `snapshotGraph` is fetched only while a history replay is on screen (`?run=`). The
   * editable workbench never renders it — it shows the live draft, with any in-flight run
   * overlaid — so the old "topology differs → snapshot" inference is gone.
   */
  const [snapshotGraph, setSnapshotGraph] = useState<GraphIR | null>(null);
  const [snapshotVersion, setSnapshotVersion] = useState<number | null>(null);
  const [snapshotLoading, setSnapshotLoading] = useState(false);
  /** Which run the current snapshot belongs to, so a stale one is never shown for another run. */
  const [snapshotRunId, setSnapshotRunId] = useState<string | null>(null);
  /** The history run whose snapshot has passed ownership verification for the current `?run=`. */
  const [verifiedHistoryRunId, setVerifiedHistoryRunId] = useState<string | null>(null);
  /** The verified history run, readable from the popstate listener's stable closure. */
  const verifiedHistoryRunIdRef = useRef<string | null>(null);
  verifiedHistoryRunIdRef.current = verifiedHistoryRunId;
  /** True only until the first workflow resolution, so a URL `?run=` survives it. */
  const bootstrappingGraphRef = useRef(true);

  const [pendingApprovals, setPendingApprovals] = useState<PendingApproval[]>([]);
  const [desktopManagerOpen, setDesktopManagerOpen] = useState(false);
  const [desktopOnboardingDismissed, setDesktopOnboardingDismissed] = useState(false);
  /** P1-12: suppress auto-closing the login drawer while its hand-back waits for a slot. */
  const [loginHandbackQueue, setLoginHandbackQueue] = useState<{
    sessionId: string;
    queuePosition: number;
  } | null>(null);
  const loginHandbackQueueRef = useRef<{
    sessionId: string;
    queuePosition: number;
  } | null>(null);
  /** P1-2 (R3): suppress auto-close from the moment the login hand-back submit starts. */
  const [loginHandbackPending, setLoginHandbackPending] =
    useState<LoginHandbackPendingMarker | null>(null);
  const loginHandbackPendingRef = useRef<LoginHandbackPendingMarker | null>(null);
  const setLoginHandbackPendingMarker = useCallback(
    (next: LoginHandbackPendingMarker | null): void => {
      loginHandbackPendingRef.current = next;
      setLoginHandbackPending(next);
    },
    [],
  );
  const setLoginHandbackQueued = useCallback((sessionId: string, queuePosition: number): void => {
    const next = { sessionId, queuePosition };
    loginHandbackQueueRef.current = next;
    setLoginHandbackQueue(next);
  }, []);
  const clearLoginHandbackQueued = useCallback((sessionId?: string): void => {
    const current = loginHandbackQueueRef.current;
    if (current === null) return;
    if (sessionId !== undefined && current.sessionId !== sessionId) return;
    loginHandbackQueueRef.current = null;
    setLoginHandbackQueue(null);
  }, []);
  const loginHandbackProtectsApproval = useCallback((entry: PendingApproval): boolean => {
    const pending = loginHandbackPendingRef.current;
    if (pending !== null && loginHandbackMarkerMatchesApproval(pending, entry)) return true;
    const queued = loginHandbackQueueRef.current;
    if (queued === null) return false;
    if (entry.browserSessionId !== undefined && entry.browserSessionId === queued.sessionId) {
      return true;
    }
    if (pending === null) return true;
    return loginHandbackMarkerMatchesApproval(pending, entry);
  }, []);
  const [liveWatchHandbackQueue, setLiveWatchHandbackQueue] = useState<{
    sessionId: string;
    queuePosition: number;
  } | null>(null);

  /** Browser login profiles, shared by the settings tab and the step's profile picker. */
  const [browserProfiles, setBrowserProfiles] = useState<BrowserProfileSummary[]>([]);
  /** The login drawer's target, when a `browser_login` checkpoint is being answered. */
  const [loginDrawer, setLoginDrawer] = useState<PendingApproval | null>(null);
  /** The local-origin grant dialog's target, for a `local_network_access` checkpoint. */
  const [localAccessDialog, setLocalAccessDialog] = useState<PendingApproval | null>(null);
  /** The high-risk action confirmation dialog's target, for a `sensitive_action` checkpoint. */
  const [sensitiveActionDialog, setSensitiveActionDialog] = useState<PendingApproval | null>(null);
  /** The read-only Live Watch panel's target, once `browser_session_started` gives a step a session. */
  const [liveWatch, setLiveWatch] = useState<{ nodeId: string; sessionId: string } | null>(null);
  /** Measured collapsed Live Watch height for the current session; null while expanded/closed. */
  const [liveWatchCollapsed, setLiveWatchCollapsed] = useState<{
    sessionId: string;
    left: number;
    width: number;
    height: number;
  } | null>(null);
  /** Measured canvas section box, used for real Live Watch overlap and sheet height caps. */
  const [canvasViewport, setCanvasViewport] = useState({
    width: 0,
    height: 0,
    right: 0,
  });
  const canvasMeasureCleanupRef = useRef<(() => void) | null>(null);
  const setCanvasSectionRef = useCallback((element: HTMLElement | null) => {
    canvasMeasureCleanupRef.current?.();
    canvasMeasureCleanupRef.current = null;
    if (element === null || typeof window === 'undefined') return;
    const measure = (): void => {
      const rect = element.getBoundingClientRect();
      const next = {
        width: Math.round(rect.width),
        height: Math.round(rect.height),
        right: Math.round(rect.right),
      };
      setCanvasViewport((current) =>
        current.width === next.width &&
        current.height === next.height &&
        current.right === next.right
          ? current
          : next,
      );
    };
    measure();
    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(measure);
      observer.observe(element);
    }
    window.addEventListener('resize', measure);
    canvasMeasureCleanupRef.current = () => {
      observer?.disconnect();
      window.removeEventListener('resize', measure);
    };
  }, []);
  useEffect(
    () => () => {
      canvasMeasureCleanupRef.current?.();
    },
    [],
  );
  /** The 2A decision window's target, for a `stalled` step checkpoint. */
  const [stalledDialog, setStalledDialog] = useState<{
    nodeId: string;
    checkpoint: NonNullable<NodeStream['checkpoint']>;
  } | null>(null);
  /** Stalled checkpoints the operator already closed, so auto-open never re-pops them. */
  const dismissedStalledRef = useRef<Set<string>>(new Set());
  /**
   * Checkpoint keys the operator manually closed (or answered), so the auto-open effect never
   * pops the same interruption back in their face. The pending badge and step cards can still
   * reopen it deliberately.
   */
  const dismissedCheckpointsRef = useRef<Set<string>>(new Set());
  /**
   * Checkpoint keys already resolved (SSE `checkpoint_resolved`, an in-place decision, or the
   * pending list dropping them). Kept apart from manual dismissals so a stale pending poll
   * cannot auto-pop an interruption the operator already answered.
   */
  const resolvedCheckpointsRef = useRef<Set<string>>(new Set());

  const [settings, setSettings] = useState<SettingsResponse | null>(null);
  /**
   * The model catalogue the node drawer's 「使用模型」 section and the canvas badge read
   * (Issue #63, T2-C).
   *
   * Read once when the workbench boots and again when the settings centre closes: a channel or
   * model saved there has to reach the next drawer without a page reload, and a poll would
   * spend a request a second keeping a list only the operator changes.
   */
  const [modelCatalog, setModelCatalog] = useState<ModelCatalog | null>(null);
  const [modelCatalogError, setModelCatalogError] = useState<string | null>(null);
  /**
   * MCP server display names by id (Issue #89). Canvas cards render the readable server name;
   * absent entries fall back to the raw server id. Names only — never a credential or URL.
   */
  const [mcpServerNames, setMcpServerNames] = useState<Readonly<Record<string, string>>>({});
  const mcpServerNamesRequestRef = useRef(0);
  const reloadMcpServerNames = useCallback((): Promise<void> => {
    const request = mcpServerNamesRequestRef.current + 1;
    mcpServerNamesRequestRef.current = request;
    return listMcpServers()
      .then(({ servers }) => {
        if (mcpServerNamesRequestRef.current !== request) return;
        const names: Record<string, string> = {};
        for (const server of servers) names[server.id] = server.name;
        setMcpServerNames(names);
      })
      .catch(() => {
        // Keep the last known names: a transient failure must not strip cards back to ids.
      });
  }, []);
  useEffect(() => {
    void reloadMcpServerNames();
  }, [reloadMcpServerNames]);
  /**
   * The same `/api/models` read in raw form (including per-model readiness) for the run
   * preflight; a ref keeps the click handler's dependency list stable while settings refresh.
   */
  const runModelPreflightSourceRef = useRef<RunModelPreflightSource | null>(null);
  const modelCatalogRequestRef = useRef(0);
  const reloadModelCatalog = useCallback((): Promise<void> => {
    const request = modelCatalogRequestRef.current + 1;
    modelCatalogRequestRef.current = request;
    return loadModelCatalogAndPreflight()
      .then(({ modelCatalog: catalog, preflightSource }) => {
        // A slower, older read must not overwrite the list a newer one already handed back.
        if (modelCatalogRequestRef.current !== request) return;
        runModelPreflightSourceRef.current = preflightSource;
        setModelCatalog(catalog);
        setModelCatalogError(null);
      })
      .catch(() => {
        if (modelCatalogRequestRef.current !== request) return;
        // Keep whatever was already loaded: a transient failure must not blank the list the
        // drawer is rendering. The message drives the section's retry line.
        setModelCatalogError('模型列表加载失败，可重试');
      });
  }, []);
  useEffect(() => {
    reloadModelCatalog();
  }, [reloadModelCatalog]);
  /** Which top-level surface is showing. The workbench stays mounted behind `settings`. */
  const [view, setView] = useState<'workbench' | 'settings'>('workbench');
  /** Which section of the settings centre is open. */
  const [settingsSection, setSettingsSection] = useState<SettingsSection>('models');
  /** A browser account for the settings centre to locate on the 网站账号 section. */
  const [settingsFocusProfileKey, setSettingsFocusProfileKey] = useState<string | undefined>(
    undefined,
  );
  /** An MCP server the pre-run check asked the settings centre to locate/highlight. */
  const [settingsFocusMcpServerId, setSettingsFocusMcpServerId] = useState<string | undefined>(
    undefined,
  );
  /**
   * The last egress snapshot the pre-run check reasoned about (Issue #57).
   *
   * Read on mount and re-read when the settings centre closes, rather than fetched inside the
   * click on 运行: a network round trip there would delay every run, and a failed read would have
   * to be reconciled in the middle of the check. Absent means "no proxy state known", which is
   * exactly the pre-Issue-#57 behaviour — no proxy findings, no blocking.
   */
  const proxyFactsRef = useRef<ReturnType<typeof toPreflightProxyInput> | undefined>(undefined);
  const refreshProxyFacts = useCallback(async () => {
    try {
      proxyFactsRef.current = toPreflightProxyInput(await getProxyOverview());
    } catch {
      // Keep the previous snapshot: a stale one can only mis-rank an advisory finding, and the
      // preflight action still leads to the settings section that shows the live state.
    }
  }, []);
  useEffect(() => {
    void refreshProxyFacts();
  }, [refreshProxyFacts]);

  /** The settings surface is open — kept as a name for the modal-open guards and source locks. */
  const settingsOpen = view === 'settings';

  /**
   * Open the settings centre, optionally on a given section and account.
   *
   * One entry point for every caller — the top bar, the empty workbench, the node drawer's
   * 「去检查模型设置」 and the pre-run check's 「去配模型 / 去登录 / 去补环境变量」 — so a section
   * request can never be left behind by whichever button opened the surface last.
   */
  const openSettings = useCallback(
    (section?: SettingsSection, focusProfileKey?: string, focusMcpServerId?: string) => {
      setSettingsSection(section ?? 'models');
      setSettingsFocusProfileKey(focusProfileKey);
      setSettingsFocusMcpServerId(focusMcpServerId);
      setView('settings');
    },
    [],
  );

  const [railOpen, setRailOpen] = useState(false);
  /**
   * A one-shot request for the shared-settings rail to open, scroll to and pulse a row.
   * `key` is a parameter key (`suggest:shared:param:<k>`) or asset slotId; `nonce` re-pulses
   * the same target when 「前往补齐」 is clicked twice (2A, Issue #33).
   */
  const [railHighlight, setRailHighlight] = useState<{ key: string; nonce: number } | null>(null);
  const railHighlightNonceRef = useRef(0);
  /**
   * Which card's connection warning is open.
   *
   * The warning belongs to an *edge*, but the operator reaches it from the card it lands
   * on, so the card id is the handle and the diagnostic is looked up from it.
   */
  const [edgeWarningNodeId, setEdgeWarningNodeId] = useState<string | null>(null);
  const [agentPanelOpen, setAgentPanelOpen] = useState(false);
  /**
   * The single-step AI edit / alignment drawer's target (Issue #82 WP2B, extended #83 §1).
   * Non-null means it is open and locked to that step; `mode` selects the #82 edit flow or the
   * unified 「上下游联动对齐」 flow. It is one of the four mutually-exclusive right-hand drawers.
   */
  const [stepEditTarget, setStepEditTarget] = useState<{
    nodeId: string;
    mode: 'edit' | 'alignment';
    /** In alignment mode, the card/edge node whose gap was clicked (if any). */
    focusNodeId?: string;
    /** Prefilled instruction for the single-step AI edit input (MCP drift re-adapt). */
    initialInstruction?: string;
  } | null>(null);
  /** Issue #83 1B: the top-right auto-apply toast payload (counts + root node). */
  const [linkedApplyToast, setLinkedApplyToast] = useState<{
    rootNodeId: string;
    artifactCount: number;
    stepCount: number;
    hasScripts: boolean;
    applied: StepEditAppliedPayload;
  } | null>(null);
  /** The applied snapshot re-opened by 「查看改动」 when the drawer is otherwise closed. */
  const [appliedSnapshot, setAppliedSnapshot] = useState<{
    nodeId: string;
    payload: StepEditAppliedPayload;
  } | null>(null);
  /** Issue #83 §2: the deterministic manual field-sync toast (artifact labels + undo). */
  const [fieldSyncToast, setFieldSyncToast] = useState<{
    eventId: number;
    artifactLabels: string[];
  } | null>(null);
  const fieldSyncToastSeqRef = useRef(0);
  /** Issue #83 3A: a plain-language rerun degradation with the 「从头完整运行」 offer. */
  const [rerunFallback, setRerunFallback] = useState<{
    message: string;
    offerFullRun: boolean;
  } | null>(null);
  /** A step just received an applied AI edit; it pulses briefly and a top toast announces it. */
  const [stepEditAppliedNode, setStepEditAppliedNode] = useState<string | null>(null);
  // The canvas is a flex sibling of the docked panel, so its width shrinks when the panel
  // opens and grows when it closes. Refit on the next frame so the graph is never left
  // clipped under the panel (a fix for the 1440px "apply with panel open" clipping).
  const panelOpenRef = useRef(agentPanelOpen);
  useEffect(() => {
    if (panelOpenRef.current === agentPanelOpen) return;
    panelOpenRef.current = agentPanelOpen;
    setFitViewKey((value) => value + 1);
  }, [agentPanelOpen]);
  // The real canvas viewport zoom, reported up by the canvas. It is the single source of
  // truth for the percentage shown in the zoom cluster and for the ± buttons' disabled
  // state; the local copy only mirrors it for rendering.
  const [canvasZoom, setCanvasZoom] = useState(1);
  const canvasRef = useRef<CanvasHandle>(null);
  useEffect(() => {
    lastViewportRef.current = { ...lastViewportRef.current, zoom: canvasZoom };
  }, [canvasZoom]);
  const [linkingIssue, setLinkingIssue] = useState<string | null>(null);
  const [reviewNodeId, setReviewNodeId] = useState<string | null>(null);
  /** 从画布直接打开「对比 AI 原稿」时定位到的审校弹窗页签。 */
  const [reviewInitialTab, setReviewInitialTab] = useState<
    'readable' | 'raw' | 'compare' | undefined
  >(undefined);
  /** 已拉取的 AI 原稿内容，供审校大弹窗的对比页签使用。 */
  const [aiOriginal, setAiOriginal] = useState<{ text?: string; json?: unknown } | null>(null);
  const [aiOriginalLoading, setAiOriginalLoading] = useState(false);
  /** 分支对比弹窗：要并排比较的一组图片候选与高亮的当前项。 */
  const [branchCompare, setBranchCompare] = useState<{
    nodeIds: string[];
    currentId: string;
  } | null>(null);
  /**
   * 「替换本地图」是选本地文件，不是拉候选图：卡片只负责报上被点的候选，隐藏的
   * file input 负责取文件，两者以 ref 记住目标节点。
   */
  const branchReplaceInputRef = useRef<HTMLInputElement | null>(null);
  const branchReplaceNodeIdRef = useRef<string | null>(null);
  const [deliverablesOpen, setDeliverablesOpen] = useState(false);
  const [importWizardOpen, setImportWizardOpen] = useState(false);
  const [deliverables, setDeliverables] = useState<DeliverableEntry[]>([]);

  /**
   * Blackboard edits arrive once per keystroke, so they are debounced into one proposal.
   */
  const blackboardTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  /**
   * The blackboard the server last acknowledged. `load` / `replace` / a confirmed `save` set
   * `workbench.dirty` false while an optimistic `setBlackboard` sets it true, so this ref never
   * advances on an in-flight local edit. It is the debounced diff baseline: without it a second
   * edit inside the window diffs against the already-stripped optimistic snapshot and loses the
   * earlier deletion's `removeKeys` (P1-8).
   */
  const lastSyncedBlackboardRef = useRef<BlackboardSnapshot | null>(null);
  useEffect(() => {
    if (!workbench.dirty) lastSyncedBlackboardRef.current = workbench.blackboard;
  }, [workbench.blackboard, workbench.dirty]);

  /** The layout-only flush: debounced, and never an undo step. */
  const positionsTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** The in-flight layout flush, awaited when a preview opens to converge the revision. */
  const positionsFlushInFlightRef = useRef<
    Promise<{ revision: number | null; conflict: boolean }> | null
  >(null);

  /*
   * The newest debounced snapshots, kept so a page teardown can flush them immediately
   * (Issue #52 §2). React state cannot be read synchronously from a `beforeunload` handler
   * reliably, and the pending timer would otherwise be cleared on unmount with the edit
   * unwritten.
   */
  const pendingBlackboardRef = useRef<{
    next: BlackboardSnapshot;
    scope: DraftScope;
    generation: number;
  } | null>(null);
  const pendingPositionsRef = useRef<{
    positions: CanvasPositions;
    scope: DraftScope;
    generation: number;
  } | null>(null);

  /*
   * Where a dropped-in card should land, held until its add+connect batch is applied.
   *
   * Positions live beside the graph while the mutation only carries nodes and edges, so the
   * drop point is stashed here keyed by the id the batch introduces; `applyPreview` folds it
   * into the position map the instant the graph actually contains that id. Keeping it out of
   * the position state until then avoids leaving a position for a node that was cancelled.
   */
  const pendingDropPositions = useRef<Record<string, { x: number; y: number }>>({});

  // The text review modal reports its draft on each save action rather than on every
  // keystroke. Holding it here lets the save handler upload exactly what was on screen.
  const textDrafts = useRef<Record<string, string>>({});
  /*
   * Artifact writes that a decision must not outrun.
   *
   * "保存修改并放行" and "使用替换图并放行" both release the node immediately while the
   * manual bytes are still uploading. The downstream step reads the artifact the instant it
   * is released, so approving first let it consume the AI version and the operator's edit
   * landed afterwards — the exact "card shows one version, downstream got the other" failure
   * the acceptance criteria call out. Decisions wait for any in-flight write for their node.
   */
  const pendingWrites = useRef<Record<string, Promise<void>>>({});

  // A neutral notice is transient: dismiss it on its own a beat after it appears so it never
  // lingers over the canvas once the operator has seen it. While the run-history menu hides
  // the rail, freeze the remaining time instead of letting the toast expire unseen.
  usePausableDismissTimer({
    durationMs: TOAST_AUTO_DISMISS_MS,
    restartKey: toast ?? '',
    enabled: toast !== null,
    paused: runMenuOpen,
    onExpire: () => setToast(null),
  });

  // A debounced write that fires after unmount would post a mutation for a screen the
  // operator has already left, and set state on a dead component doing it.
  useEffect(
    () => () => {
      if (blackboardTimer.current !== null) clearTimeout(blackboardTimer.current);
      if (positionsTimer.current !== null) clearTimeout(positionsTimer.current);
    },
    [],
  );

  const activeRunId = historyMode
    ? verifiedHistoryRunId !== null && verifiedHistoryRunId === viewMode.location.runId
      ? verifiedHistoryRunId
      : null
    : selectedRunId;
  const stream = useRunStream(activeRunId, { token: operatorToken() });
  const { run: fetchedRun, refresh: refreshRun } = useRunView(activeRunId, stream.events);
  // Defensive: legacy servers may still publish `suspended: true` for a non-login checkpoint.
  // Such a pause can no longer be answered (its container is gone and only login checkpoints
  // are resumable), so hide it from the canvas rather than showing dead buttons.
  const displayEvents = useMemo(() => sanitizeStreamEvents(stream.events), [stream.events]);

  // The draft's revision seeds the preview machine once, on load. Seeding it on every
  // render would reset an open preview the moment anything else changed.
  const seeded = useRef(false);
  useEffect(() => {
    if (seeded.current || workbench.loading) return;
    seeded.current = true;
    dispatch({
      type: 'reset',
      revision: workbench.loadedRevision,
      // A saved draft can already have undo history from an earlier session, so Undo has
      // to start out describing the server rather than assuming an empty stack.
      canUndo: workbench.canUndo,
      canRedo: workbench.canRedo,
    });
  }, [workbench.loading, workbench.loadedRevision, workbench.canUndo, workbench.canRedo]);

  /**
   * Let an undone diff fade out on its own.
   *
   * Applying already clears the highlight in the reducer; undo keeps `lastDiff` so the
   * operator can see what came back, and this is what stops it lingering forever.
   */
  useEffect(() => {
    if (preview.lastDiff === null) return;
    const timer = setTimeout(() => dispatch({ type: 'dismissDiff' }), 1200);
    return () => clearTimeout(timer);
  }, [preview.lastDiff]);

  useEffect(() => {
    let active = true;
    const poll = (): void => {
      if (!hasValidGraphId()) {
        if (active) setRuns([]);
        return;
      }
      // Scoped to the workflow on screen: an unscoped call answers for "the most recently
      // updated workflow", so opening an older graph showed another graph's runs and the
      // newest run was never auto-selected — which is why a failed run's reason vanished
      // after a refresh.
      const graphId = activeGraphIdRef.current;
      if (graphId === null) return;
      listRuns({ graphId })
        .then((next) => {
          if (active) setRuns(next.runs);
        })
        .catch((cause: unknown) => {
          if (active) setShellError(cause instanceof Error ? cause.message : String(cause));
        });
    };
    poll();
    const timer = setInterval(poll, RUNS_POLL_MS);
    return () => {
      active = false;
      clearInterval(timer);
    };
    // Re-poll as soon as the canvas switches workflows: without this the list stayed scoped to
    // the previous graph for up to one poll interval, and a cleared badge had nothing to fall
    // back to.
  }, [activeGraphId, hasValidGraphId]);

  useEffect(() => {
    void refreshSkills();
  }, [refreshSkills]);

  // Browser login profiles are small and shared by the settings tab and the step drawer's
  // profile picker, so they are loaded once and re-read after any create/login/delete.
  const reloadBrowserProfiles = useCallback(async () => {
    try {
      const result = await listBrowserProfiles();
      setBrowserProfiles(result.profiles);
    } catch {
      // A missing browser capability (503) or a transient failure just leaves the list empty;
      // the settings tab still explains what to do, and a run does not depend on this list.
      setBrowserProfiles([]);
    }
  }, []);
  useEffect(() => {
    void reloadBrowserProfiles();
  }, [reloadBrowserProfiles]);

  // Follow the newest run, but only while it is still in flight and nothing is selected — and
  // never while a history replay is on screen. A finished run must not be pulled onto an idle
  // workbench, which used to yank the canvas into a read-only snapshot (Issue #122 scenario F).
  useEffect(() => {
    if (!hasValidGraphId()) return;
    const newest = runs[0] ?? null;
    const adopt = shouldAutoAdoptNewest({
      historyMode,
      hasSelection: selectedRunId !== null,
      newest: newest === null ? null : { runId: newest.runId, status: newest.status },
      isTerminal: isTerminalRunStatus,
    });
    if (adopt !== null) setSelectedRunId(adopt);
  }, [runs, selectedRunId, historyMode, hasValidGraphId]);

  /* ---- M1.6 loading ---- */

  // Settings load first and gate everything else: on a fresh install there is no agent
  // credential, and the dialog has to open itself rather than let the operator discover the
  // problem by pressing Run and getting a 401.
  useEffect(() => {
    let active = true;
    getSettings()
      .then((next) => {
        if (!active) return;
        setSettings(next);
        if (!next.ready.agent) openSettings('models');
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    let active = true;
    const initialBareAddress = !newDraftRef.current && readGraphIdFromUrl() === null;
    loadInitialWorkflows()
      .then((result) => {
        if (!active) return;
        initialWorkflowListFailedRef.current = false;
        setWorkflows(result.workflows);
        setDefaultGraphId(result.activeGraphId);
        // A reload of `?new=1` stays on the local new draft; it must not adopt the default
        // workflow or write anything.
        if (newDraftRef.current) {
          bootstrappingGraphRef.current = false;
          return;
        }
        // The URL wins when it names a workflow that still exists: a deep link or a reload
        // is an explicit request for that draft. Falling back to the server's "most
        // recently updated" answer is right only when the URL says nothing.
        const requested = readGraphIdFromUrl();
        const resolution = resolveInitialGraph(
          requested,
          result.workflows,
          result.activeGraphId,
        );
        // A deleted id is not a request for "whatever is newest": keep it so the shell can
        // say the workflow is gone and offer the default/new actions explicitly.
        if (!resolution.requestedMissing) chooseGraphId(resolution.graphId);
        // The one-time resolution is done; later workflow switches behave normally and clear
        // the run selection.
        bootstrappingGraphRef.current = false;
      })
      .catch((cause: unknown) => {
        if (!active) return;
        if (initialBareAddress && !newDraftRef.current) {
          initialWorkflowListFailedRef.current = true;
        }
        setShellError(messageOf(cause));
      });
    // Templates are read alongside the workflow list so the empty canvas has its options
    // the first time it paints, not after a second round trip.
    listWorkflowTemplates()
      .then((result) => {
        if (active) setWorkflowTemplates(result.templates);
      })
      .catch(() => {
        if (active) setWorkflowTemplates([]);
      });
    return () => {
      active = false;
    };
  }, []);

  // The history list and the pending-approval badge poll together: both answer "what is
  // happening right now", and a badge that lags the list it sits next to reads as a bug.
  useEffect(() => {
    let active = true;
    const poll = (): void => {
      if (!hasValidGraphId()) {
        if (active) {
          setRunHistory([]);
          setRunCursor(null);
          setPendingApprovals([]);
        }
        return;
      }
      const graphId = activeGraphId ?? undefined;
      if (graphId === undefined) return;
      Promise.all([listRuns({ graphId }), listPendingApprovals(graphId)])
        .then(([page, pending]) => {
          if (!active) return;
          setRunHistory(page.runs);
          setRunCursor(page.nextCursor ?? null);
          setPendingApprovals(
            pending.approvals.filter((entry) => !isHiddenSuspendedInterruption(entry)),
          );
        })
        .catch((cause: unknown) => {
          if (active) setShellError(messageOf(cause));
        });
    };
    poll();
    const timer = setInterval(poll, RUNS_POLL_MS);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [activeGraphId, hasValidGraphId]);

  /*
   * The deliverables of the run on screen.
   *
   * Fetched when the selected run changes and again when that run reaches a terminal state,
   * not when the overlay opens: the top bar prints this count as a badge, so loading it
   * lazily left the button reading "交付物 (0)" on every run that had actually produced
   * something. The status passed here is aligned to `selectedRunId` so the previous run's
   * terminal state cannot suppress the refetch for a newly selected run.
   */
  const selectedRunStatus = alignedRunStatus(fetchedRun, activeRunId);
  const selectedRunTerminal = isTerminalRunStatus(selectedRunStatus);
  const deliverablesKey = deliverablesRefreshKey(activeRunId, selectedRunStatus);
  useEffect(() => {
    if (activeRunId === null) {
      setDeliverables([]);
      return;
    }
    let active = true;
    listDeliverables(activeRunId)
      .then((result) => {
        if (active) setDeliverables(result.deliverables);
      })
      .catch((cause: unknown) => {
        // A failed count is not worth an error banner: the overlay reports the same failure
        // with context, and a red bar over a badge is noise the operator cannot act on.
        if (active) setDeliverables([]);
        void cause;
      });
    return () => {
      active = false;
    };
  }, [deliverablesKey, activeRunId]);

  const graph = workbench.graph;
  const blackboard = workbench.blackboard;

  /*
   * Read the run's frozen graph so a history replay can paint its exact shape (Issue #122).
   * This only runs in history mode — a live run in the workbench overlays the current draft
   * and never becomes a read-only snapshot just because the draft moved on.
   *
   * Ownership is enforced here: a URL `run` that no longer exists, or that belongs to another
   * workflow, must not paint its snapshot over this graph. We surface a calm notice and fall
   * back to the workbench with `replaceState` (never `pushState`) so the bad link is corrected
   * without adding a back-button dead end.
   */
  useEffect(() => {
    if (!historyMode || viewMode.location.runId === null) {
      setSnapshotGraph(null);
      setSnapshotVersion(null);
      setSnapshotRunId(null);
      setVerifiedHistoryRunId(null);
      return;
    }
    const runId = viewMode.location.runId;
    const urlGraphId = canvasLocationRef.current.graphId;
    let active = true;
    // A new target: drop any previous run's verification at once so no stale snapshot or run
    // stream is painted for the wrong run while this fetch is in flight (review P1-3).
    setVerifiedHistoryRunId((current) => (current === runId ? current : null));
    setSnapshotLoading(true);
    getRunGraph(runId)
      .then((result) => {
        if (!active) return;
        const ownership = checkRunGraphOwnership({
          urlGraphId,
          fetchedGraphId: result.graphId,
          runExists: true,
        });
        if (!ownership.ok) {
          setSnapshotGraph(null);
          setSnapshotVersion(null);
          setSnapshotRunId(null);
          setVerifiedHistoryRunId(null);
          setSelectedRunId(null);
          setToast('该历史运行不存在或不属于当前工作流');
          viewMode.replaceInvalidRunFallback(urlGraphId ?? activeGraphIdRef.current);
          return;
        }
        // A `?run=`-only deep link: adopt the run's own graph so a reload can reopen it, and
        // switch the workbench onto that workflow when it differs from the current one.
        if (urlGraphId === null && result.graphId !== undefined) {
          if (activeGraphIdRef.current !== result.graphId) {
            chooseGraphIdRef.current(result.graphId);
            const switched = captureDraftScope();
            if (switched === null) {
              void workbenchRef.current.reload().catch(() => undefined);
            } else {
              void workbenchRef.current
                .reload()
                .then((state) => {
                  if (!isDraftScopeCurrent(switched)) return;
                  dispatch(resetPreviewFromWorkbench(state));
                })
                .catch(() => undefined);
            }
          }
          viewMode.normalizeDeepLinkRun(result.graphId, runId);
        }
        setSnapshotGraph(result.graph);
        setSnapshotVersion(result.graphVersion);
        setSnapshotRunId(runId);
        setVerifiedHistoryRunId(runId);
        setSelectedRunId(runId);
      })
      .catch(() => {
        if (!active) return;
        setSnapshotGraph(null);
        setSnapshotVersion(null);
        setSnapshotRunId(null);
        setVerifiedHistoryRunId(null);
        setSelectedRunId(null);
        setToast('该历史运行不存在或不属于当前工作流');
        viewMode.replaceInvalidRunFallback(urlGraphId ?? activeGraphIdRef.current);
      })
      .finally(() => {
        if (active) setSnapshotLoading(false);
      });
    return () => {
      active = false;
    };
    // Re-run only when the named run (or the mode) changes; the graph id is read from a ref so
    // a normalising `replaceState` does not retrigger the fetch.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [historyMode, viewMode.location.runId]);

  /*
   * Browser back/forward: the router re-reads `?run=`, and this reconciles the shell's
   * selection with it. Going back to the workbench clears the run overlay and reloads the
   * newest draft; going into history selects the named run (and collapses any open preview).
   */
  useEffect(() => {
    const onPopState = (): void => {
      const loc = readCanvasLocation(window.location.search);
      // Drop any stale node/edge/drawer binding from the view we are leaving (review P2-2).
      setSelectedNodeId(null);
      setSelectedEdgeId(null);
      setDrawerTab(null);
      if (canvasModeOf(loc) === 'history') {
        if (loc.runId !== null) {
          if (previewRef.current.preview !== null) dispatch({ type: 'cancelled' });
          // The snapshot effect verifies ownership and then sets the selection.
          setSnapshotGraph(null);
          setSnapshotVersion(null);
          setSnapshotRunId(null);
          setVerifiedHistoryRunId(null);
        }
      } else {
        const wasHistory =
          selectedRunIdRef.current !== null || verifiedHistoryRunIdRef.current !== null;
        setSelectedRunId(null);
        setSnapshotGraph(null);
        setSnapshotVersion(null);
        setSnapshotRunId(null);
        setVerifiedHistoryRunId(null);
        if (loc.graphId !== null && loc.graphId !== activeGraphIdRef.current) {
          // The back/forward target is another workflow: switch to it (this also reloads the
          // draft through the normal switch path).
          void switchWorkflowRef.current(loc.graphId);
        } else if (wasHistory) {
          const scope = captureDraftScope();
          if (scope === null) {
            void workbenchRef.current.reload().catch(() => undefined);
          } else {
            void workbenchRef.current
              .reload()
              .then((state) => {
                if (!isDraftScopeCurrent(scope)) return;
                dispatch(resetPreviewFromWorkbench(state));
              })
              .catch(() => undefined);
          }
        }
      }
    };
    window.addEventListener('popstate', onPopState);
    return () => {
      window.removeEventListener('popstate', onPopState);
    };
  }, []);

  // The two explicit modes. A run id in the URL is a read-only history replay; otherwise the
  // editable workbench shows the current draft (with any still-live run overlaid). A snapshot
  // only counts as displayed when it belongs to the run currently in the URL, so a previous
  // run's frozen graph can never leak into a just-entered one (review P1-3).
  const viewingSnapshot = historyMode;
  const draftSwitching =
    draftSwitchScopeState !== null &&
    !newDraft &&
    activeGraphId === draftSwitchScopeState.graphId;
  const effectiveSnapshotGraph =
    snapshotRunId !== null && snapshotRunId === viewMode.location.runId ? snapshotGraph : null;
  const effectiveSnapshotVersion =
    snapshotRunId !== null && snapshotRunId === viewMode.location.runId ? snapshotVersion : null;
  const displayGraph = historyMode ? (effectiveSnapshotGraph ?? graph) : graph;
  // Every draft-write handler consults this ref; keep it in lockstep with the derived flag.
  viewingSnapshotRef.current = viewingSnapshot;

  /**
   * Issue #120 §5: the one tidy source of truth every entry consumes — top bar, canvas
   * floating bar, command palette and Shift+Alt+F. `tidySelectionIds` drives both the scope
   * and the label, so what the button says is what the tidy does.
   */
  /**
   * P2-6: in a preview, only the selected nodes that survive the proposal are laid out; if
   * fewer than two survive the tidy falls back to the whole graph, so the label must say
   * 整理画布 rather than 整理所选.
   */
  const tidySelectionIds = (() => {
    const unique = [...new Set(selectedNodeIds)];
    if (preview.preview === null || graph === null) return unique;
    const removed = new Set(preview.preview.diff.removedNodeIds);
    const resultIds = new Set(
      graph.nodes.filter((node) => !removed.has(node.id)).map((node) => node.id),
    );
    for (const node of preview.preview.diff.addedNodes) resultIds.add(node.id);
    return unique.filter((id) => resultIds.has(id));
  })();
  const tidyScope: 'selection' | 'all' = tidySelectionIds.length >= 2 ? 'selection' : 'all';
  const tidyLabel = tidyScope === 'selection' ? '整理所选' : '整理画布';
  const tidyLabelEn = tidyScope === 'selection' ? 'Tidy selection' : 'Tidy canvas';
  const tidyTitle = `${tidyLabel} (${tidyLabelEn})`;
  const tidyDisabled = viewingSnapshot || newDraft || tidying || autoTidying;

  /**
   * The canvas selection seam (Issue #120 §5). React Flow reports Shift/Cmd/Ctrl click and
   * Shift box-select results here; exactly one selected node keeps the single-node drawer,
   * while >=2 closes it and leaves the selection highlighted for 整理所选.
   */
  const handleCanvasSelectionChange = useCallback((nodeIds: string[]) => {
    const unique = [...new Set(nodeIds)];
    setSelectedNodeIds(unique);
    if (unique.length === 1) {
      setSelectedNodeIdState(unique[0]!);
      setSelectedEdgeId(null);
      setDrawerTab(null);
      setAgentNotice(null);
      setAgentError(null);
      setAgentPanelOpen(false);
      setEvolutionDrawerOpen(false);
      setStepEditTarget(null);
      return;
    }
    setSelectedNodeIdState(null);
    if (unique.length > 0) setSelectedEdgeId(null);
  }, []);

  // A workflow switch / preview close can leave ids that no longer exist: drop them so the
  // tidy scope cannot stay stuck on 整理所选 for a graph that no longer has those nodes.
  useEffect(() => {
    if (selectedNodeIds.length === 0) return;
    const target = displayGraph ?? graph;
    const valid = new Set(target?.nodes.map((node) => node.id) ?? []);
    for (const node of preview.preview?.diff.addedNodes ?? []) valid.add(node.id);
    const next = selectedNodeIds.filter((id) => valid.has(id));
    if (next.length === selectedNodeIds.length) return;
    setSelectedNodeIds(next);
    setSelectedNodeIdState(next.length === 1 ? next[0]! : null);
  }, [displayGraph, graph, preview.preview, selectedNodeIds]);

  // --- Single-step AI edit tasks: badge / mini capsule / refresh recovery (Issue #82 WP2B) ---
  // The list is the single source of truth the canvas restores from after a reload; polling it
  // (instead of only reacting to drawer events) is what keeps a background task visible after
  // the drawer is closed. Disabled on a snapshot, where every 「AI 修改」 entry is hidden anyway.
  const stepEditTaskList = useStepEditTasks(graph?.graphId ?? null, graph !== null && !viewingSnapshot);
  const aiEditByNode = useMemo(() => badgesFromTasks(stepEditTaskList.tasks), [stepEditTaskList.tasks]);
  const stepEditCapsuleItems = useMemo<StepEditCapsuleItem[]>(() => {
    const running = visibleCapsuleTasks(
      stepEditTaskList.tasks.filter(
        (task) =>
          task.status === 'queued' ||
          task.status === 'running' ||
          task.status === 'stopping' ||
          task.status === 'paused_repair' ||
          task.status === 'awaiting_input',
      ),
      stepEditTarget?.nodeId ?? null,
    ).sort((a, b) => b.updatedAt - a.updatedAt);
    if (running.length === 0) return [];
    return running.map((task) => {
      const node = graph?.nodes.find((candidate) => candidate.id === task.nodeId);
      return {
        taskId: task.id,
        nodeId: task.nodeId,
        nodeLabel: node?.label ?? '步骤',
        stageLabel: capsuleStageLabel(task),
        status: capsuleStatus(task),
        startedAt: task.createdAt,
      };
    });
  }, [stepEditTaskList.tasks, graph, stepEditTarget?.nodeId]);

  /*
   * Skill evolution state for the draft on screen (Issue #42).
   *
   * Reloaded when the active graph changes and whenever the draft revision advances — which
   * covers every mutation apply (accept/restore included) and undo/redo. Reject does not move
   * the revision, so its handler reloads explicitly. A failed read leaves the canvas usable
   * with no badges rather than blocking the draft.
   */
  const evolutionGraphId = newDraft ? null : (graph?.graphId ?? null) || null;
  evolutionGraphIdRef.current = evolutionGraphId;
  const reloadEvolution = useCallback(async (graphId: string | null): Promise<void> => {
    const seq = ++evolutionRequestSeqRef.current;
    if (newDraftRef.current || graphId === null || graphId === '') {
      setEvolution(null);
      setEvolutionRecords(null);
      return;
    }
    try {
      const result = await getSkillEvolutionState(graphId);
      if (seq !== evolutionRequestSeqRef.current) return;
      setEvolution({ graphId, nodes: result.nodes ?? {} });
    } catch {
      if (seq !== evolutionRequestSeqRef.current) return;
      setEvolution((current) =>
        current?.graphId === graphId ? { graphId, nodes: {} } : current,
      );
    }
    // Records are a separate surface: a failure here must not blank the node badges.
    // Issue #68 F2c P1-4: walk every page so unread counts, focus-by-id and mark-read cover
    // the whole history rather than only the server's first 20 rows.
    try {
      const page = await listAllSkillEvolutionRecords({ graphId });
      if (seq !== evolutionRequestSeqRef.current) return;
      setEvolutionRecords({
        graphId,
        records: page.records ?? [],
      });
    } catch {
      if (seq !== evolutionRequestSeqRef.current) return;
      setEvolutionRecords((current) => (current?.graphId === graphId ? current : null));
    }
  }, []);
  useEffect(() => {
    void reloadEvolution(evolutionGraphId);
  }, [evolutionGraphId, preview.revision, reloadEvolution]);
  const reloadSkillVersionDetails = useCallback(async (graphId: string | null): Promise<void> => {
    if (graphId === null || graphId === '' || newDraftRef.current) return;
    const seq = skillVersionDetailsSeqRef.current + 1;
    skillVersionDetailsSeqRef.current = seq;
    const nodeIds =
      evolutionRef.current?.graphId === graphId ? Object.keys(evolutionRef.current.nodes) : [];
    if (nodeIds.length === 0) {
      setSkillVersionDetails((current) => (current?.graphId === graphId ? current : null));
      return;
    }
    const results = await Promise.all(
      nodeIds.map(async (nodeId) => {
        const versionsResult = await Promise.allSettled([listSkillVersions(graphId, nodeId)]);
        return {
          nodeId,
          detail: versionsResult[0]?.status === 'fulfilled' ? versionsResult[0].value : undefined,
        };
      }),
    );
    if (seq !== skillVersionDetailsSeqRef.current) return;
    if (evolutionGraphIdRef.current !== graphId) return;
    setSkillVersionDetails((current) => {
      const versionsByNode: Record<string, SkillVersionView[]> =
        current?.graphId === graphId ? { ...current.versionsByNode } : {};
      const eventsByNode: Record<string, SkillVersionRestoreEvent[]> =
        current?.graphId === graphId ? { ...current.eventsByNode } : {};
      const totalByNode: Record<string, number> =
        current?.graphId === graphId ? { ...current.totalByNode } : {};
      for (const result of results) {
        if (result.detail === undefined) continue;
        versionsByNode[result.nodeId] = result.detail.versions;
        eventsByNode[result.nodeId] = result.detail.events ?? [];
        if (result.detail.totalVersions !== undefined) {
          totalByNode[result.nodeId] = result.detail.totalVersions;
        }
      }
      return { graphId, versionsByNode, eventsByNode, totalByNode };
    });
  }, []);
  useEffect(() => {
    if (evolutionGraphId === null || evolution === null || evolution.graphId !== evolutionGraphId) {
      return;
    }
    void reloadSkillVersionDetails(evolutionGraphId);
  }, [evolution, evolutionGraphId, reloadSkillVersionDetails]);
  const rawEvolutionNodes = useMemo(
    () => (evolution !== null && evolution.graphId === evolutionGraphId ? evolution.nodes : {}),
    [evolution, evolutionGraphId],
  );
  // Issue #153 UX bug 3: never let a stale `applied` audit row paint the green card badge when
  // the step no longer carries a custom variant or its live version is not auto_evolution.
  const evolutionNodes = useMemo(
    () => effectiveEvolutionNodes(rawEvolutionNodes, displayGraph ?? graph),
    [displayGraph, graph, rawEvolutionNodes],
  );
  const evolutionRecordList = useMemo(
    () =>
      evolutionRecords !== null && evolutionRecords.graphId === evolutionGraphId
        ? evolutionRecords.records
        : [],
    [evolutionRecords, evolutionGraphId],
  );
  const skillVersionData = useMemo(() => {
    const details =
      skillVersionDetails !== null && skillVersionDetails.graphId === evolutionGraphId
        ? skillVersionDetails
        : null;
    const versionsByNode: Record<string, SkillVersionView[]> = {
      ...(details?.versionsByNode ?? {}),
    };
    for (const [nodeId, node] of Object.entries(evolutionNodes)) {
      const fromState: SkillVersionView[] =
        node.versions ?? (node.activeVersion === undefined ? [] : [node.activeVersion]);
      if ((versionsByNode[nodeId] ?? []).length === 0 && fromState.length > 0) {
        versionsByNode[nodeId] = fromState;
      }
    }
    return {
      versionsByNode,
      eventsByNode: details?.eventsByNode ?? {},
      totalByNode: details?.totalByNode ?? {},
    };
  }, [evolutionGraphId, evolutionNodes, skillVersionDetails]);
  /*
   * Issue #153: the top-bar 「优化建议」 badge counts ONLY live auto-originated pending
   * suggestions — never unread applied records, failed attempts, expired history or other
   * origins — so it is a true to-do count and stays quiet when there is nothing to decide.
   */
  const pendingAutoSuggestionCount = useMemo(
    () =>
      Object.values(evolutionNodes).filter(
        (node) =>
          node.pending !== undefined &&
          node.pending.origin === 'auto_evolution' &&
          node.pending.expiredReason === undefined,
      ).length,
    [evolutionNodes],
  );
  // An expired claim lease (`lastInterrupted`) is history, not activity: it must neither
  // pulse in the top bar nor keep the background poll alive.
  const evolutionRunning = useMemo(
    () => Object.values(evolutionNodes).some((node) => evolutionNodeActive(node)),
    [evolutionNodes],
  );

  const handleMarkEvolutionRecordsRead = useCallback(
    async (request: { ids?: string[]; graphId?: string }): Promise<void> => {
      await markSkillEvolutionRecordsRead(request);
      // Re-read the node state after the write instead of patching it locally: the server's
      // `unreadCount` covers proposals and failed attempts in one number, and the top-bar
      // badge, the drawer header and the card dots must move together (P2-7 ①).
      await reloadEvolution(evolutionGraphIdRef.current);
    },
    [reloadEvolution],
  );

  const openEvolutionRecords = useCallback(
    (focus?: { nodeId?: string; recordId?: string; runId?: string } | null) => {
      setEvolutionDrawerOpen(true);
      setEvolutionDrawerFocus(focus ?? null);
      // The node drawer and the records drawer share the right dock; close one for the other.
      setSelectedNodeId(null);
      setDrawerTab(null);
      setAgentPanelOpen(false);
      setStepEditTarget(null);
    },
    [],
  );

  /** Issue #153: every history entry opens the step drawer directly on its 修改历史 tab. */
  const openStepModifyHistory = useCallback(
    (nodeId: string) => {
      setSelectedNodeId(nodeId);
      setSelectedEdgeId(null);
      setDrawerTab('versions');
      setDrawerTabNonce((value) => value + 1);
      setEvolutionDrawerOpen(false);
      setAgentPanelOpen(false);
      setStepEditTarget(null);
    },
    [],
  );

  /*
   * In-place toast when a new evolution attempt settles (applied or failed) or a system
   * auto-rollback fires. Manual version restores show their own light toast in the write
   * handlers below; the first load of a graph primes the seen set so historical records do
   * not re-toast.
   */
  useEffect(() => {
    if (evolutionGraphId === null) {
      evolutionPrimedGraphRef.current = null;
      return;
    }
    if (evolution === null || evolution.graphId !== evolutionGraphId) return;
    const notified = evolutionNotifiedRef.current;
    const entries = collectEvolutionToastEntries({
      evolutionNodes,
      evolutionRecordList,
      versionsByNode: skillVersionData.versionsByNode,
    });
    if (evolutionPrimedGraphRef.current !== evolutionGraphId) {
      for (const entry of entries) notified.add(entry.key);
      evolutionPrimedGraphRef.current = evolutionGraphId;
      return;
    }
    for (const entry of entries) {
      if (notified.has(entry.key)) continue;
      notified.add(entry.key);
      setEvolutionToast({
        nodeId: entry.nodeId,
        kind: entry.kind,
        ...(entry.recordId === undefined ? {} : { recordId: entry.recordId }),
        ...(entry.rollbackReason === undefined ? {} : { rollbackReason: entry.rollbackReason }),
        ...(entry.restoredVersionLabel === undefined
          ? {}
          : { restoredVersionLabel: entry.restoredVersionLabel }),
      });
    }
  }, [evolution, evolutionGraphId, evolutionNodes, evolutionRecordList, skillVersionData.versionsByNode]);

  /*
   * Background evolution runs after the selected run reaches a terminal status and changes
   * the draft silently on the server. Poll with escalating backoff inside a 10-minute follow
   * window anchored at the later of node finish / run terminal (plus an immediate catch-up on
   * focus/visibility). A live `running` attempt keeps the poll going past the window edge
   * (Issue #68 D6).
   */
  useEffect(() => {
    if (selectedRunId === null || evolutionGraphId === null) return;
    const runningNow =
      evolutionRef.current?.graphId === evolutionGraphId &&
      (Object.values(evolutionRef.current.nodes).some((node) => evolutionNodeActive(node)) ||
        hasActiveSkillVersionTrial(evolutionRef.current.nodes));
    if (!selectedRunTerminal && !runningNow) return;
    const graphId = evolutionGraphId;
    const scope = captureDraftScope();
    if (scope === null || scope.graphId !== graphId) return;
    const activeScope = scope;
    let cancelled = false;
    let inFlight = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let attempt = 0;
    let active = runningNow;
    const runForAnchor = fetchedRun !== null && fetchedRun.runId === selectedRunId ? fetchedRun : null;
    const anchorMs =
      evolutionFollowAnchorMs({
        runTerminalAt:
          runForAnchor !== null && isTerminalRunStatus(runForAnchor.status)
            ? Date.parse(runForAnchor.updatedAt)
            : null,
        nodeFinishedAts: (runForAnchor?.nodes ?? []).map((node) =>
          node.finishedAt === undefined ? null : Date.parse(node.finishedAt),
        ),
      }) ?? Date.now();

    function schedule(): void {
      if (cancelled) return;
      const delay = evolutionPollDelayMs(Date.now() - anchorMs, attempt, { active });
      if (delay === null) return;
      attempt += 1;
      timer = setTimeout(() => {
        timer = undefined;
        void poll();
      }, delay);
    }

    async function poll(): Promise<void> {
      if (cancelled || inFlight) return;
      inFlight = true;
      const pollSeq = evolutionRequestSeqRef.current;
      let shouldRefreshEvolution = false;
      try {
        const [stateResult, draftResult, recordsResult] = await Promise.allSettled([
          getSkillEvolutionState(graphId),
          getWorkbench(graphId),
          listAllSkillEvolutionRecords({ graphId }),
        ]);
        if (cancelled || !isDraftScopeCurrent(activeScope)) return;
        if (stateResult.status === 'fulfilled') {
          const state = stateResult.value;
          active =
            Object.values(state.nodes ?? {}).some((node) => evolutionNodeActive(node)) ||
            hasActiveSkillVersionTrial(state.nodes ?? {});
          const currentNodes =
            evolutionRef.current?.graphId === graphId ? evolutionRef.current.nodes : {};
          const currentRecords =
            evolutionRecordsRef.current?.graphId === graphId
              ? evolutionRecordsRef.current.records
              : [];
          // P2-6: a mark-read reload bumps `evolutionRequestSeqRef`; do not let this older
          // poll response overwrite the fresher read-state payload with stale unread rows.
          const recordsFresh =
            recordsResult.status === 'fulfilled' && pollSeq === evolutionRequestSeqRef.current;
          const nextRecords = recordsFresh
            ? (recordsResult.value.records ?? [])
            : currentRecords;
          if (recordsFresh) {
            setEvolutionRecords({
              graphId,
              records: nextRecords,
            });
          }
          const changed = evolutionStateChanged(
            currentNodes,
            state.nodes ?? {},
            currentRecords,
            nextRecords,
          );
          if (changed) shouldRefreshEvolution = true;
        }
        if (draftResult.status === 'fulfilled') {
          const draft = draftResult.value;
          const revisionAdvanced = draft.revision > previewRevisionRef.current;
          if (revisionAdvanced) {
            const reloaded = await workbenchRef.current.reload();
            if (cancelled || !isDraftScopeCurrent(activeScope)) return;
            dispatch(resetPreviewFromWorkbench(reloaded));
            shouldRefreshEvolution = true;
          }
        }
      } catch {
        // Best-effort polling: a transient read failure must not disturb the canvas.
      } finally {
        inFlight = false;
      }
      if (cancelled || !isDraftScopeCurrent(activeScope)) return;
      if (shouldRefreshEvolution) await reloadEvolution(graphId);
      if (cancelled || !isDraftScopeCurrent(activeScope)) return;
      schedule();
    }

    const refreshNow = (): void => {
      if (cancelled) return;
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      void poll();
    };
    const onVisibilityChange = (): void => {
      if (document.visibilityState === 'visible') refreshNow();
    };
    const onFocus = (): void => refreshNow();

    schedule();
    document.addEventListener('visibilitychange', onVisibilityChange);
    window.addEventListener('focus', onFocus);
    return () => {
      cancelled = true;
      if (timer !== undefined) clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('focus', onFocus);
    };
  }, [
    captureDraftScope,
    isDraftScopeCurrent,
    selectedRunId,
    selectedRunTerminal,
    evolutionGraphId,
    reloadEvolution,
    fetchedRun,
  ]);

  // A `RunView` fetched for the previous selection stays in state until the next fetch
  // resolves. Acting on it would post decisions to the run the operator just left.
  const run = fetchedRun !== null && fetchedRun.runId === activeRunId ? fetchedRun : null;
  const runId = run?.runId ?? null;

  /*
   * The live-run overlay decision (Issue #122). In draft mode a live run's status is painted
   * only while it still describes the shown revision; once the workbench moves past the run,
   * its overlay is dropped and the selection released. In history mode the run *is* the
   * canvas, so it is always kept.
   */
  const overlay = decideLiveOverlay({
    mode: viewMode.mode,
    liveRun: run === null ? null : { runId: run.runId, graphVersion: run.graphVersion },
    draftRevision: preview.revision,
    isTerminal: selectedRunTerminal,
  });
  const canvasRun = historyMode ? run : overlay.keepOverlay ? run : null;
  const canvasEvents = canvasRun === null ? [] : displayEvents;
  // Node streams follow the gated events and the graph actually on screen, so a stale run's
  // streams never leak onto the draft or a history snapshot (Issue #122 review P2-3).
  const streams = useMemo(
    () => deriveNodeStreams(canvasEvents, (displayGraph ?? workbench.graph) ?? undefined),
    [canvasEvents, displayGraph, workbench.graph],
  );
  const desktopRuntime = isDesktopRuntime();
  const migrationCapable = hasDesktopMigrationCapability();
  const desktopOnboardingBlocked = desktopRuntime && !desktopOnboardingDismissed;
  const loginWindowStream =
    loginDrawer === null ? undefined : streams[loginDrawer.nodeId];
  const loginDrawerSessionId =
    loginDrawer === null
      ? undefined
      : (loginDrawer.browserSessionId ?? loginWindowStream?.browserSessionId);
  const loginDrawerWindowState =
    loginDrawerSessionId === undefined
      ? undefined
      : browserWindowStateForSession(loginWindowStream, loginDrawerSessionId);
  const loginDrawerQueued = loginWindowStream?.browserWaiting === true;
  const loginDrawerQueuePosition = loginDrawerQueued
    ? (loginWindowStream?.browserWaitingAhead ?? 0) + 1
    : null;

  /*
   * Unify run unbinding (Issue #122): any draft write that advances the revision past the
   * shown run drops the stale selection here, in one place — covering agent apply, manual
   * edits, undo/redo and single-step writes without touching each handler.
   */
  useEffect(() => {
    if (historyMode) return;
    if (selectedRunId === null) return;
    if (!overlay.clearSelection) return;
    setSelectedRunId(null);
  }, [historyMode, selectedRunId, overlay.clearSelection]);
  /** Per-node run state, shared by the drawer's status pills and the step overview. */
  const runtimes = useMemo(
    () => (canvasRun === null ? {} : runtimesFromRunView(canvasRun)),
    [canvasRun],
  );

  /** Issue #83 §1: every misaligned field group, folded from `validateTypes` (pure, memoised). */
  const alignmentItems = useMemo<AlignmentItem[]>(() => {
    if (graph === null) return [];
    return buildAlignmentItems(graph);
  }, [graph]);

  /** Issue #83 3A: artifact ids whose stored result predates the current definition. */
  const definitionStaleArtifactIds = useMemo<ReadonlySet<string>>(
    () => definitionStaleArtifactIdsOf(run),
    [run],
  );

  /** Node id → label / kind, used to group the applied-diff drawer without re-reading the graph. */
  const nodeLabelMap = useMemo<Record<string, string>>(() => {
    const map: Record<string, string> = {};
    for (const node of graph?.nodes ?? []) map[node.id] = node.label;
    return map;
  }, [graph]);
  const nodeKindMap = useMemo<Record<string, string>>(() => {
    const map: Record<string, string> = {};
    for (const node of graph?.nodes ?? []) map[node.id] = node.nodeType;
    return map;
  }, [graph]);

  /* ---- Issue #52 stage B: per-item concurrency data ---- */
  const concurrencyGraph = displayGraph ?? graph;
  /**
   * The canvas badges: one truncated model name per *pinned* step, keyed by node id.
   *
   * Derived here rather than inside the card so `packages/ui-canvas` stays free of both the
   * model catalogue and the API layer.
   */
  const stepModelBadges = useMemo(
    () => buildStepModelBadges(concurrencyGraph, modelCatalog),
    [concurrencyGraph, modelCatalog],
  );
  const concurrencyLanes = useMemo(
    () => (concurrencyGraph === null ? [] : deriveConcurrencyLanes(concurrencyGraph)),
    [concurrencyGraph],
  );
  const laneStepIds = useMemo(
    () => concurrencyLanes.map((lane) => lane.stepId),
    [concurrencyLanes],
  );
  const laneStepKey = laneStepIds.join('|');

  const itemsRequestSeqRef = useRef(0);
  const itemsSelectionGenRef = useRef(0);
  const itemsLatestRequestRef = useRef<Record<string, number>>({});
  const itemsBulkInFlightRef = useRef<Set<number>>(new Set());
  const itemsBulkPendingRef = useRef<Map<number, { targetRunId: string; ids: string[] }>>(new Map());
  const itemsDelayedRefreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const reloadNodeItems = useCallback(
    async (nodeId?: string): Promise<void> => {
      const targetRunId = selectedRunIdRef.current;
      if (targetRunId === null) return;
      const ids = nodeId === undefined ? laneStepIds : [nodeId];
      if (ids.length === 0) return;
      const generation = itemsSelectionGenRef.current;

      const loadIds = async (
        runIdForRequest: string,
        idsToLoad: readonly string[],
        requestGeneration: number,
      ): Promise<void> => {
        if (
          itemsSelectionGenRef.current !== requestGeneration ||
          selectedRunIdRef.current !== runIdForRequest
        ) {
          return;
        }
        setItemsLoading((current) => {
          const next = { ...current };
          for (const id of idsToLoad) next[id] = true;
          return next;
        });
        await Promise.all(
          idsToLoad.map(async (id) => {
            const key = `${runIdForRequest}\u0000${id}`;
            const seq = ++itemsRequestSeqRef.current;
            itemsLatestRequestRef.current[key] = seq;
            try {
              const result = await getNodeItems(runIdForRequest, id);
              if (itemsSelectionGenRef.current !== requestGeneration) return;
              if (selectedRunIdRef.current !== runIdForRequest) return;
              if (itemsLatestRequestRef.current[key] !== seq) return;
              setItemsByNode((current) => ({ ...current, [id]: result }));
              setItemsResponseRunId(runIdForRequest);
              setItemsError((current) => ({ ...current, [id]: null }));
            } catch (cause) {
              if (itemsSelectionGenRef.current !== requestGeneration) return;
              if (selectedRunIdRef.current !== runIdForRequest) return;
              if (itemsLatestRequestRef.current[key] !== seq) return;
              setItemsError((current) => ({
                ...current,
                [id]: cause instanceof Error ? cause.message : String(cause),
              }));
            } finally {
              if (
                itemsSelectionGenRef.current === requestGeneration &&
                selectedRunIdRef.current === runIdForRequest &&
                itemsLatestRequestRef.current[key] === seq
              ) {
                setItemsLoading((current) => ({ ...current, [id]: false }));
              }
            }
          }),
        );
      };

      if (nodeId !== undefined) {
        await loadIds(targetRunId, ids, generation);
        return;
      }
      if (itemsBulkInFlightRef.current.has(generation)) {
        // Coalesce the many item events of a concurrent step into one trailing refresh.
        itemsBulkPendingRef.current.set(generation, { targetRunId, ids });
        return;
      }
      itemsBulkInFlightRef.current.add(generation);
      try {
        await loadIds(targetRunId, ids, generation);
        while (itemsBulkPendingRef.current.has(generation)) {
          const next = itemsBulkPendingRef.current.get(generation)!;
          itemsBulkPendingRef.current.delete(generation);
          if (itemsSelectionGenRef.current !== generation) continue;
          if (selectedRunIdRef.current !== next.targetRunId) continue;
          await loadIds(next.targetRunId, next.ids, generation);
        }
      } finally {
        itemsBulkInFlightRef.current.delete(generation);
        itemsBulkPendingRef.current.delete(generation);
      }
    },
    // `laneStepKey` is the stable string form of `laneStepIds`; depending on the string keeps
    // the callback identity steady across renders that rebuild the same lane list.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [laneStepKey],
  );

  // Item-scoped structural events keep the concurrent progress counts live even when
  // `run.status` stays `running`. A selection/status change still clears the rows; an item
  // event only refreshes them so the counts never flicker back to empty.
  const itemsSelectionKey = `${selectedRunId ?? ''}|${laneStepKey}`;
  const itemsResetKey = `${itemsSelectionKey}|${run?.status ?? ''}`;
  const itemEventCounts = stream.events.reduce(
    (counts, event) => {
      const fromEvent = event.itemKey;
      const fromPayload = event.payload?.['itemKey'];
      const itemKey =
        typeof fromEvent === 'string' && fromEvent !== ''
          ? fromEvent
          : typeof fromPayload === 'string' && fromPayload !== ''
            ? fromPayload
            : undefined;
      if (itemKey === undefined) return counts;
      if (
        event.kind === 'node_queued' ||
        event.kind === 'node_started' ||
        event.kind === 'artifact_ready' ||
        event.kind === 'checkpoint_waiting' ||
        event.kind === 'checkpoint_resolved' ||
        event.kind === 'node_failed' ||
        event.kind === 'node_aborted' ||
        event.kind === 'node_skipped' ||
        event.kind === 'browser_queue_waiting' ||
        event.kind === 'browser_queue_acquired' ||
        event.kind === 'browser_queue_abandoned'
      ) {
        counts.structural += 1;
      }
      if (
        event.kind === 'artifact_ready' ||
        event.kind === 'checkpoint_resolved' ||
        event.kind === 'node_failed' ||
        event.kind === 'node_aborted' ||
        event.kind === 'node_skipped'
      ) {
        counts.completion += 1;
      }
      return counts;
    },
    { structural: 0, completion: 0 },
  );
  const lastItemsResetKey = useRef(itemsResetKey);
  const lastItemsSelectionKeyRef = useRef(itemsSelectionKey);
  const lastItemsCompletionCountRef = useRef(itemEventCounts.completion);
  useEffect(() => {
    const reset = lastItemsResetKey.current !== itemsResetKey;
    if (reset) {
      lastItemsResetKey.current = itemsResetKey;
      itemsLatestRequestRef.current = {};
      if (itemsDelayedRefreshTimerRef.current !== null) {
        clearTimeout(itemsDelayedRefreshTimerRef.current);
        itemsDelayedRefreshTimerRef.current = null;
      }
      setItemsByNode({});
      setItemsResponseRunId(null);
      setItemsError({});
    }
    if (lastItemsSelectionKeyRef.current !== itemsSelectionKey) {
      lastItemsSelectionKeyRef.current = itemsSelectionKey;
      itemsSelectionGenRef.current += 1;
      itemsBulkInFlightRef.current.clear();
      itemsBulkPendingRef.current.clear();
    }
    const previousCompletionCount = lastItemsCompletionCountRef.current;
    lastItemsCompletionCountRef.current = itemEventCounts.completion;
    if (selectedRunId === null || laneStepKey === '') {
      if (itemsDelayedRefreshTimerRef.current !== null) {
        clearTimeout(itemsDelayedRefreshTimerRef.current);
        itemsDelayedRefreshTimerRef.current = null;
      }
      return;
    }
    void reloadNodeItems();
    if (!reset && itemEventCounts.completion > previousCompletionCount) {
      // The interpreter emits item `artifact_ready` just before `recordItem` writes the
      // succeeded row. One short, cancellable tail refresh re-reads after that write; the
      // debounce keeps bursts of completions to a single bounded follow-up.
      if (itemsDelayedRefreshTimerRef.current !== null) {
        clearTimeout(itemsDelayedRefreshTimerRef.current);
      }
      const runIdForTimer = selectedRunId;
      itemsDelayedRefreshTimerRef.current = setTimeout(() => {
        itemsDelayedRefreshTimerRef.current = null;
        if (selectedRunIdRef.current !== runIdForTimer) return;
        void reloadNodeItems();
      }, 100);
    }
  }, [
    itemsResetKey,
    itemsSelectionKey,
    selectedRunId,
    laneStepKey,
    reloadNodeItems,
    itemEventCounts.structural,
    itemEventCounts.completion,
  ]);

  useEffect(
    () => () => {
      itemsSelectionGenRef.current += 1;
      itemsBulkInFlightRef.current.clear();
      itemsBulkPendingRef.current.clear();
      if (itemsDelayedRefreshTimerRef.current !== null) {
        clearTimeout(itemsDelayedRefreshTimerRef.current);
        itemsDelayedRefreshTimerRef.current = null;
      }
    },
    [],
  );

  /** The aggregate 「1 处待拍板（待审 12/20）」 entry, across every concurrent step. */
  const reviewItems = useMemo(() => {
    const all = laneStepIds.flatMap((id) => itemsOf(itemsByNode[id]));
    return all;
  }, [itemsByNode, laneStepIds]);
  const pendingReview = useMemo(() => pendingReviewEntry(reviewItems), [reviewItems]);
  const defaultReviewNodeId = useMemo(() => {
    const withAwaiting = laneStepIds.find((id) =>
      itemsOf(itemsByNode[id]).some(isAwaitingApproval),
    );
    const withFailed = laneStepIds.find((id) =>
      itemsOf(itemsByNode[id]).some((item) => item.state.toLowerCase() === 'failed'),
    );
    return withAwaiting ?? withFailed ?? laneStepIds[0] ?? null;
  }, [itemsByNode, laneStepIds]);

  /**
   * The list artifacts a freeze action can target, with their labels.
   *
   * Any list artifact qualifies — an intermediate list is exactly what a downstream trial
   * wants to pin — and the action now sits on each card rather than behind a top-bar
   * selector, so there is no "active" target to keep in state.
   */
  const freezeCandidates = useMemo(() => {
    if (concurrencyGraph === null) return [];
    return concurrencyGraph.nodes
      .filter((node) => node.nodeType === 'artifact' && node.dataType.cardinality === 'list')
      .map((node) => ({ id: node.id, label: node.label }));
  }, [concurrencyGraph]);

  /**
   * Re-echo the workflow's existing frozen lists on load (Issue #52 stage B).
   *
   * Freezing copies a list into an immutable row, so a reload used to lose the fact that a
   * usable test list already existed. The read is best-effort: a control plane that has not
   * shipped the route yet simply yields no badges, and the in-session map is untouched.
   */
  const frozenListsGraphId = newDraft ? null : (concurrencyGraph?.graphId ?? null) || null;
  useEffect(() => {
    if (frozenListsGraphId === null) return;
    let cancelled = false;
    void getWorkflowFrozenLists(frozenListsGraphId)
      .then((body) => {
        if (!cancelled) setFrozenLists(frozenListIdsOf(body));
      })
      .catch(() => {
        // Tolerated: no endpoint yet, or a transient read failure. Nothing to surface.
      });
    return () => {
      cancelled = true;
    };
  }, [frozenListsGraphId]);

  const trialRun = isTrialPreviewRun({
    selectedRunId,
    sessionTrialRunIds: trialRunIds,
    runTrialScope: run?.trialScope,
  });
  const trialItemCandidates = useMemo(
    () =>
      reviewItems.map((item, index) => ({
        key: item.itemKey,
        label: sampleLabel(item, index),
      })),
    [reviewItems],
  );
  const canvasNodeItems = useMemo(() => {
    const out: Record<string, readonly { state: string; lineageId?: string }[]> = {};
    for (const [nodeId, response] of Object.entries(itemsByNode)) {
      out[nodeId] = response.items;
    }
    return out;
  }, [itemsByNode]);
  const canvasPlannedTotals = useMemo(() => {
    const out: Record<string, number> = {};
    for (const [nodeId, response] of Object.entries(itemsByNode)) {
      if (typeof response.plannedTotal === 'number') out[nodeId] = response.plannedTotal;
    }
    return out;
  }, [itemsByNode]);

  /*
   * Reconcile the selected run's persisted bookmark/lock from its `RunView` (Issue #52).
   *
   * The history list carries favorite/lockedAt too, but a deep link (`?run=`) can load the run
   * before its list row is present, and a toggle elsewhere may have moved the state. Writing
   * the RunView's authoritative values into the matching row keeps the ⭐/🔒 badge correct on
   * load without waiting for the next poll. Only touched when the values actually differ.
   */
  useEffect(() => {
    if (run === null) return;
    const favorite = run.favorite ?? false;
    const lockedAt = run.lockedAt ?? null;
    setRunHistory((list) => {
      let changed = false;
      const next = list.map((entry) => {
        if (entry.runId !== run.runId) return entry;
        if ((entry.favorite ?? false) === favorite && (entry.lockedAt ?? null) === lockedAt) {
          return entry;
        }
        changed = true;
        return { ...entry, favorite, lockedAt } as RunHistoryEntry;
      });
      return changed ? next : list;
    });
  }, [run]);

  /**
   * The run state and fork counts the size estimate reads, keyed by node id.
   *
   * A step with named branch handles draws taller than its head, so its fork count has to
   * travel with its runtime state; a size computed without it reserved the head's height and
   * let the pills sit under the card below.
   */
  const sizeRuntimesFor = useCallback(
    (target: GraphIR): Record<string, NodeSizeRuntime> => {
      const merged: Record<string, NodeSizeRuntime> =
        run === null ? {} : { ...runtimesFromRunView(run) };
      for (const [nodeId, count] of branchCountByStep(target)) {
        merged[nodeId] = { ...merged[nodeId], branchCount: count };
      }
      return merged;
    },
    [run],
  );

  /*
   * A preview is only current for the artifact it was requested for. A same-run refresh can
   * replace an artifact id (single-node rerun, reject-and-rerun, manual save); the old body
   * and error must disappear with it rather than covering the new artifact.
   */
  const runArtifactIds = useMemo(() => {
    const ids: Record<string, string> = {};
    for (const node of run?.nodes ?? []) {
      if (node.artifact?.artifactId !== undefined) ids[node.nodeId] = node.artifact.artifactId;
    }
    return ids;
  }, [run]);
  useEffect(() => {
    runArtifactIdsRef.current = runArtifactIds;
  }, [runArtifactIds]);

  const previews = useMemo(() => {
    const current: Record<string, ArtifactPreviewResponse> = {};
    for (const [nodeId, body] of Object.entries(previewCache.previews)) {
      const artifactId = runArtifactIds[nodeId];
      if (artifactId !== undefined && previewArtifactIds[nodeId] === artifactId) {
        current[nodeId] = body;
      }
    }
    return current;
  }, [previewCache.previews, previewArtifactIds, runArtifactIds]);

  const previewErrors = useMemo(() => {
    const current: Record<string, string> = {};
    for (const [nodeId, message] of Object.entries(cachedPreviewErrors)) {
      const artifactId = runArtifactIds[nodeId];
      if (artifactId !== undefined && previewArtifactIds[nodeId] === artifactId) {
        current[nodeId] = message;
      }
    }
    return current;
  }, [cachedPreviewErrors, previewArtifactIds, runArtifactIds]);

  const reportError = useCallback((cause: unknown) => {
    setShellError(cause instanceof Error ? cause.message : String(cause));
  }, []);

  // ---- AI 原稿基线（审校弹窗的「对比 AI 原稿」） ----
  const reviewNode =
    reviewNodeId === null ? undefined : run?.nodes.find((node) => node.nodeId === reviewNodeId);
  const reviewAiOriginalArtifactId = reviewNode?.aiOriginalArtifactId;
  const reviewOrigin = reviewNode?.artifact?.origin;
  const reviewPreview = reviewNodeId === null ? undefined : previews[reviewNodeId];
  const reviewPreviewText = reviewPreview?.text;
  const reviewPreviewJson = reviewPreview?.json;
  const reviewHasAiOriginal = reviewAiOriginalArtifactId !== undefined;
  // 选中节点的「恢复 AI 原稿」入口也以同一个 hasAiOriginal 为守卫。
  const selectedHasAiOriginal =
    selectedNodeId === null
      ? false
      : run?.nodes.find((node) => node.nodeId === selectedNodeId)?.aiOriginalArtifactId !== undefined;

  /*
   * 一个 effect 统一负责当前审校节点的 AI 原稿基线，无论是常规打开还是直接落到对比页签。
   * 普通 AI 产出（origin === 'run'）没有单独的 AI 行，就用它自己的 preview 作为基线
   * （产品裁定 4），让未保存草稿能实时对比。`cancelled` 防止切换节点后慢请求回来污染状态。
   */
  useEffect(() => {
    if (reviewNodeId === null) {
      setAiOriginal(null);
      setAiOriginalLoading(false);
      return;
    }
    if (reviewAiOriginalArtifactId === undefined) {
      if (
        reviewOrigin === 'run' &&
        (reviewPreviewText !== undefined || reviewPreviewJson !== undefined)
      ) {
        setAiOriginal({
          ...(reviewPreviewText === undefined ? {} : { text: reviewPreviewText }),
          ...(reviewPreviewJson === undefined ? {} : { json: reviewPreviewJson }),
        });
      } else {
        setAiOriginal(null);
      }
      setAiOriginalLoading(false);
      return;
    }
    let cancelled = false;
    setAiOriginal(null);
    setAiOriginalLoading(true);
    getArtifactPreview(reviewAiOriginalArtifactId)
      .then((result) => {
        if (cancelled) return;
        setAiOriginal({
          ...(result.text === undefined ? {} : { text: result.text }),
          ...(result.json === undefined ? {} : { json: result.json }),
        });
      })
      .catch(() => {
        if (cancelled) return;
        setAiOriginal(null);
      })
      .finally(() => {
        if (cancelled) return;
        setAiOriginalLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [
    reviewNodeId,
    reviewAiOriginalArtifactId,
    selectedRunId,
    reviewOrigin,
    reviewPreviewText,
    reviewPreviewJson,
  ]);

  // 分支对比弹窗的 Escape 关闭由 BranchCompareModal 自己处理（P2-3：不在此重复监听）。

  /**
   * Re-sync after a refused undo/redo without crying conflict.
   *
   * A 409 from these two routes is one of two things. `revision_conflict` means another
   * writer moved first and the reload is the fix — that path shows the banner. The two
   * `nothing_to_*` codes
   * means the cursor is already at the end of its stack: nothing failed, the button was
   * simply one step behind. Reloading still corrects `canUndo`/`canRedo` so the button
   * disables itself, but reporting it as a conflict would tell the operator to worry about
   * a race that did not happen.
   */
  const resyncAfterExhausted = useCallback(async () => {
    const scope = captureDraftScope();
    if (scope === null) return;
    try {
      const state = await workbench.reload();
      if (!isDraftScopeCurrent(scope)) return;
      previewRevisionRef.current = state.revision;
      dispatch({
        type: 'reset',
        revision: state.revision,
        canUndo: state.canUndo,
        canRedo: state.canRedo,
      });
    } catch (cause) {
      if (!isDraftScopeCurrent(scope)) return;
      reportError(cause);
    }
  }, [captureDraftScope, isDraftScopeCurrent, reportError, workbench]);

  const reloadAfterConflict = useCallback(async () => {
    const scope = captureDraftScope();
    if (scope === null) return;
    // Issue #206 R2 S1 / R3 P1-2: fetch the server snapshot without side effects, then
    // re-check the paused/in-flight-sync/edited state that may have changed while the GET was
    // in flight before applying it. Paused conflicts still read (so the race where this GET
    // returns before the event's own sync GET is exercised), but never adopt the snapshot.
    const startedEditEpoch = draftEditEpochRef.current;
    try {
      const state = await getWorkbench(scope.graphId);
      if (!appMountedRef.current || !isDraftScopeCurrent(scope)) return;
      if (state.graph.graphId !== scope.graphId) return;
      if (
        isMigrationDraftWritePaused(scope) ||
        isMigrationExternalSyncInFlight(scope) ||
        draftEditEpochRef.current !== startedEditEpoch
      ) {
        const currentPreview = previewRef.current;
        dispatch({
          type: 'conflicted',
          revision: previewRevisionRef.current,
          canUndo: currentPreview.canUndo,
          canRedo: currentPreview.canRedo,
          error: 'revision_conflict',
        });
        return;
      }
      applyWorkbenchSnapshot(state);
      // The reloaded revision is the only one the client may build on now, so the preview
      // computed against the old one is dropped instead of being replayed. It is reported as
      // a conflict rather than an error: the operator's edit did not fail, it lost a race.
      dispatch({
        type: 'conflicted',
        revision: state.revision,
        canUndo: state.canUndo,
        canRedo: state.canRedo,
        error: 'revision_conflict',
      });
    } catch (cause) {
      if (!appMountedRef.current || !isDraftScopeCurrent(scope)) return;
      // Recovery is best-effort. The caller is already in a catch block for the original
      // 409, so letting this throw would replace "someone else saved first" with a raw
      // network error and hide what actually happened.
      dispatch({ type: 'conflicted', revision: previewRevisionRef.current, error: messageOf(cause) });
    }
    if (!appMountedRef.current || !isDraftScopeCurrent(scope)) return;
    // P2-5: the reload swapped the draft under a pending focus request; drop it so a stale
    // fitBounds cannot override the freshly loaded canvas.
    setFocusBounds(null);
    // The server draft moved under us; re-read the skill list too so a skill that changed
    // with the winning write does not stay flagged from a stale snapshot.
    void refreshSkills();
  }, [
    applyWorkbenchSnapshot,
    captureDraftScope,
    isDraftScopeCurrent,
    isMigrationDraftWritePaused,
    isMigrationExternalSyncInFlight,
    refreshSkills,
  ]);

  /**
   * The layout flush a card drag ends with.
   *
   * Positions used to live only in memory: `setPositions` marked the draft dirty and
   * nothing ever wrote it, so every drag was lost on refresh while the rest of the draft
   * survived. Writing it is not a graph edit, though — it must not enter the undo stack
   * (the plan is explicit that a drag must not cost a press of Undo), and it must not
   * touch the preview machine, because that machine's revision belongs to graph edits.
   *
   * So it posts `pushUndo: false` and adopts the revision the server hands back, keeping
   * the preview machine's number in step without opening or cancelling any preview. A 409
   * means a graph edit landed while the drag was settling; the reload that follows is the
   * correct response, and the drag itself is re-derivable by dragging again.
   *
   * Returns the revision the server assigned and whether a 409 conflict reloaded the draft
   * (in which case the caller about to open/apply a preview must abort rather than build on
   * a graph it never validated — Issue #120 P1-A).
   */
  const flushPositions = useCallback(
    async (
      positions: CanvasPositions,
      boundScope?: DraftScope,
      boundGeneration?: number,
    ): Promise<{ revision: number | null; conflict: boolean }> => {
      const scope = boundScope ?? captureDraftScope();
      if (scope === null) return { revision: null, conflict: false };
      const generation = boundGeneration ?? draftWriteGenerationRef.current;
      if (
        !isDraftScopeCurrent(scope) ||
        isDraftSwitchLoading(scope) ||
        generation !== draftWriteGenerationRef.current
      ) {
        return { revision: null, conflict: false };
      }
      if (isMigrationDraftWritePaused(scope)) return { revision: null, conflict: false };
      const workbenchNow = workbenchRef.current;
      const graph = workbenchNow.graph;
      const blackboard = workbenchNow.blackboard;
      if (
        graph === null ||
        blackboard === null ||
        graph.graphId !== scope.graphId
      ) {
        return { revision: null, conflict: false };
      }
      const task = (async (): Promise<{ revision: number | null; conflict: boolean }> => {
        try {
          const saved = await saveWorkbench({
            graph,
            blackboard,
            positions,
            baseRevision: previewRevisionRef.current,
            pushUndo: false,
            graphId: scope.graphId,
          });
          const currentPreview = previewRef.current;
          if (generation !== draftWriteGenerationRef.current) {
            return { revision: null, conflict: false };
          }
          if (!isDraftScopeCurrent(scope)) return { revision: null, conflict: false };
          dispatch({
            type: 'reset',
            revision: saved.revision,
            canUndo: currentPreview.canUndo,
            canRedo: saved.canRedo,
          });
          previewRevisionRef.current = saved.revision;
          return { revision: saved.revision, conflict: false };
        } catch (cause) {
          if (!isDraftScopeCurrent(scope)) return { revision: null, conflict: false };
          if (generation !== draftWriteGenerationRef.current) {
            return { revision: null, conflict: false };
          }
          if (cause instanceof ApiRequestError && cause.status === 409) {
            await reloadAfterConflict();
            return { revision: null, conflict: true };
          }
          // A failed layout flush is not worth an error banner: the card is still where the
          // operator dropped it, and the next drag retries.
          return { revision: null, conflict: false };
        }
      })();
      positionsFlushInFlightRef.current = task;
      try {
        return await task;
      } finally {
        if (positionsFlushInFlightRef.current === task) positionsFlushInFlightRef.current = null;
      }
    },
    [
      captureDraftScope,
      isDraftScopeCurrent,
      isDraftSwitchLoading,
      isMigrationDraftWritePaused,
      reloadAfterConflict,
    ],
  );

  /**
   * Converge every in-flight layout write and return the latest server revision plus whether
   * any of that convergence hit a 409 and reloaded the draft.
   *
   * Product revision 3 (Issue #120 §2): every preview entry point calls this before its
   * dry-run so the 500ms drag/tidy debounce can never fire after the preview opens and bump
   * the revision into a 409. Also awaits a flush that was already on the wire.
   */
  const flushPendingPositions = useCallback(
    async (): Promise<{ revision: number; conflict: boolean }> => {
      if (positionsTimer.current !== null) {
        clearTimeout(positionsTimer.current);
        positionsTimer.current = null;
      }
      let conflict = false;
      const pending = pendingPositionsRef.current;
      pendingPositionsRef.current = null;
      if (
        pending !== null &&
        pending.generation === draftWriteGenerationRef.current &&
        isDraftScopeCurrent(pending.scope) &&
        !isMigrationDraftWritePaused(pending.scope)
      ) {
        const result = await flushPositions(
          pending.positions,
          pending.scope,
          pending.generation,
        );
        conflict = conflict || result.conflict;
      }
      const inFlight = positionsFlushInFlightRef.current;
      if (inFlight !== null) {
        const result = await inFlight;
        conflict = conflict || result.conflict;
      }
      // Read the ref *after* the awaits: a 409 inside flushPositions reloads the draft and
      // advances previewRevisionRef, and callers about to open/apply a preview must base on
      // that newer revision rather than the stale one this call started with (Issue #120 P2-10).
      return { revision: previewRevisionRef.current, conflict };
    },
    [flushPositions, isDraftScopeCurrent, isMigrationDraftWritePaused],
  );
  // Expose the debounce-convergence helper to `handleProposalArrived` (declared above, before
  // this callback exists) through a ref so the streaming auto-preview entry can kick it off.
  flushPendingPositionsRef.current = flushPendingPositions;

  /**
   * Shared preview-entry snapshot (Issue #120 §2, product revision 3).
   *
   * NOTE (parallel branch `sl-agent-proposal-sync`): when `handleProposalArrived` is merged,
   * it must also call this helper before opening its preview so streaming auto-preview
   * converges the debounce exactly like `propose` and the #82 single-step entry.
   */
  const beginPreviewHold = useCallback(async () => {
    const { revision } = await flushPendingPositions();
    const basePositions = cloneCanvasPositions(workbenchRef.current.positions);
    const baseViewport: PreviewViewport =
      canvasRef.current?.getViewport() ?? { ...lastViewportRef.current };
    return { revision, basePositions, baseViewport };
  }, [flushPendingPositions]);

  /**
   * Dry-run a batch and open the preview.
   *
   * The dry run goes through the same endpoint the apply does, so the diff on screen is
   * produced by the code that will write it — a preview built by a second implementation
   * would be a second thing to keep correct.
   *
   * `conflicts` are carried through from an agent reply: they are damage the agent saw and
   * was not allowed to fix, and the panel offers exactly one response to them — widen the
   * scope. They are never auto-applied, because "the agent noticed it would break a
   * neighbour" is the one case where a silent repair is least acceptable.
   */
  const propose = useCallback(
    async (mutations: GraphMutation[], label: string, reply?: AgentReply) => {
      // A frozen history snapshot is inspect-only (Issue #52 P1-4): the proposal would be a
      // draft preview that can be applied, so refuse it before any request leaves.
      if (viewingSnapshotRef.current) return;
      const scope = captureDraftScope();
      if (scope === null) return;
      // P1-1: cover the whole dry-run + ELK window synchronously, so a drag/tidy/autoRelax
      // in it cannot start a debounce that later fires a PUT against the opened preview.
      setPreviewOpening(true);
      dispatch({ type: 'previewStarted' });
      try {
        // Product revision 3: converge any in-flight 500ms layout debounce *before* the dry
        // run, then base the preview on the revision that flush produced.
        const hold = await beginPreviewHold();
        if (!isDraftScopeCurrent(scope)) return;
        const result = await mutateWorkbench({
          mutations,
          baseRevision: hold.revision,
          dryRun: true,
          label,
          // The workflow this batch is about. Omitting it makes the server resolve "the
          // most recently updated workflow", so a preview could describe an edit to a
          // different draft than the one on screen.
          graphId: scope.graphId,
        });
        if (!isDraftScopeCurrent(scope)) return;
        const previewGraph = workbenchRef.current.graph ?? graph;
        let layout: PreviewLayout | null = null;
        if (previewGraph !== null) {
          const nodeSizes = resolveNodeSizes(
            previewGraph.nodes,
            measuredNodeSizes.current,
            sizeRuntimesFor(previewGraph),
          );
          layout = await initPreviewLayout({
            graph: previewGraph,
            mutations,
            basePositions: hold.basePositions,
            baseViewport: hold.baseViewport,
            nodeSizes,
          });
          if (!isDraftScopeCurrent(scope)) return;
        }
        // Defensive convergence: no debounce may be left armed as the preview becomes ready.
        if (positionsTimer.current !== null) {
          clearTimeout(positionsTimer.current);
          positionsTimer.current = null;
        }
        pendingPositionsRef.current = null;
        const pending: PendingPreview = {
          baseRevision: hold.revision,
          mutations,
          diff: result.diff,
          diagnostics: result.diagnostics,
          issues: result.issues,
          label,
          ...(result.graphIssues === undefined ? {} : { graphIssues: result.graphIssues }),
          ...(reply === undefined ? {} : { summary: reply.summary }),
          ...(reply?.proposalId === undefined ? {} : { proposalId: reply.proposalId }),
          conflicts: reply?.conflicts ?? [],
        };
        // A fresh preview is a new tidy session: any tidy in flight from a superseded one
        // must not land on top of it.
        bumpPreviewTidyGeneration();
        dispatch({ type: 'previewReady', preview: pending });
        updatePreviewLayout(layout);
      } catch (cause) {
        if (!isDraftScopeCurrent(scope)) return;
        updatePreviewLayout(null);
        if (cause instanceof ApiRequestError && cause.status === 409) {
          await reloadAfterConflict();
          return;
        }
        dispatch({ type: 'previewFailed', error: messageOf(cause) });
      } finally {
        setPreviewOpening(false);
      }
    },
    [
      beginPreviewHold,
      bumpPreviewTidyGeneration,
      captureDraftScope,
      graph,
      isDraftScopeCurrent,
      reloadAfterConflict,
      setPreviewOpening,
      sizeRuntimesFor,
      updatePreviewLayout,
    ],
  );

  /**
   * Layout + persist + adopt the graph a write committed.
   *
   * Shared by `applyPreview` (the bottom diff panel) and `applyProposalDirect` (a proposal
   * card's "直接应用到画布") so a freshly generated batch is laid out the same way from either
   * entry point instead of stacking new nodes at (0,0).
   *
   * Issue #120 §4 rules, in order:
   * 1. A preview whose layout was edited (tidy/drag) reuses those exact coordinates;
   * 2. Otherwise a batch with added nodes runs incremental layout — unchanged nodes keep
   *    their exact coordinates, only the added subgraph is placed (with a full-layout fallback
   *    when the canvas had no usable existing layout);
   * 3. A batch with no added nodes leaves every coordinate untouched (product revision 4).
   *
   * Coordinates ride a `pushUndo:false` save so they merge into the mutate's undo snapshot
   * (one Ctrl/Cmd+Z reverts both graph and layout).
   */
  const commitAppliedBatch = useCallback(
    async (
      result: MutateWorkbenchResponse,
      applyingPreview?: PendingPreview,
      options?: { flushPending?: boolean },
    ): Promise<boolean> => {
      const scope = captureDraftScope();
      if (scope === null) return false;
      if (result.revision === undefined) {
        // A dry run that came back without a revision means the batch did not land; the
        // preview stays open so the operator can retry rather than silently losing it.
        dispatch({ type: 'applyFailed', error: 'the server did not commit this batch' });
        return false;
      }
      // P1-3/P2-4: only the canvas apply paths drop an armed layout debounce here — they
      // already flushed it before the mutate and must not let a stale timer fire afterwards.
      // The shared settings/account/model writers pass `flushPending: false`; they flush a
      // pending drag explicitly before their mutate, so an unconditional clear here would
      // silently discard the operator's drag (Issue #120 P2-4).
      if (options?.flushPending ?? true) {
        if (positionsTimer.current !== null) {
          clearTimeout(positionsTimer.current);
          positionsTimer.current = null;
        }
        pendingPositionsRef.current = null;
      }
      // Any preview tidy still in flight is now stale: the batch replaced the preview layout.
      bumpPreviewTidyGeneration();
      // P2-8: only reuse the preview layout being applied — never an unrelated preview that
      // happens to be open while a direct apply runs.
      const layout =
        applyingPreview !== undefined && previewRef.current.preview === applyingPreview
          ? previewLayoutRef.current
          : null;
      const resultIds = new Set(result.graph.nodes.map((node) => node.id));
      // Tester P2: never persist ghost ids of nodes the result graph no longer contains.
      const dirtyPositions = layout === null ? null : positionsForApply(layout, resultIds);
      const dropped = pendingDropPositions.current;
      pendingDropPositions.current = {};
      const introduced: CanvasPositions = {};
      for (const [id, point] of Object.entries(dropped)) {
        if (result.graph.nodes.some((node) => node.id === id)) introduced[id] = point;
      }
      const known = workbenchRef.current.positions;
      const addedIds = result.diff.addedNodes.map((node) => node.id);
      // Keep V2-only fields (params/assets/secretRefs) the control plane may not echo yet, so
      // saving a shared setting never visually rebounds to an older snapshot.
      const appliedBlackboard = stableBlackboard(result.blackboard, workbenchRef.current.blackboard);
      const baseGraph = workbenchRef.current.graph;
      const sizeNodes = [
        ...result.graph.nodes,
        ...(baseGraph?.nodes ?? []).filter(
          (node) => !result.graph.nodes.some((candidate) => candidate.id === node.id),
        ),
      ];
      const nodeSizes = resolveNodeSizes(
        sizeNodes,
        measuredNodeSizes.current,
        sizeRuntimesFor(result.graph),
      );

      let positions: CanvasPositions | undefined;
      let shouldSave = false;
      let fullLayout = false;
      const dirtyPreview = dirtyPositions !== null;
      try {
        if (dirtyPositions !== null) {
          positions = { ...dirtyPositions, ...introduced };
          shouldSave = true;
        } else if (addedIds.length > 0) {
          const addedSet = new Set(addedIds);
          const hasExistingLayout = result.graph.nodes.some(
            (node) => !addedSet.has(node.id) && isValidCanvasPoint(known[node.id]),
          );
          const laid = await layoutIncremental({
            graph: result.graph,
            basePositions: known,
            addedNodeIds: addedIds,
            nodeSizes,
          });
          if (!isDraftScopeCurrent(scope)) return false;
          positions = { ...laid, ...introduced };
          shouldSave = true;
          fullLayout = !hasExistingLayout;
        }
        // No added nodes and no preview layout edit: leave every coordinate untouched.
      } catch {
        if (!isDraftScopeCurrent(scope)) return false;
        // Layout failure is best-effort: keep the applied graph and local coordinates.
        positions = { ...known, ...introduced };
        fullLayout = false;
      }

      let revision = result.revision;
      let layoutSaveFailed = false;
      if (shouldSave && positions !== undefined) {
        try {
          const saved = await saveWorkbench({
            graph: result.graph,
            blackboard: appliedBlackboard,
            positions,
            baseRevision: revision,
            pushUndo: false,
            graphId: scope.graphId,
          });
          if (!isDraftScopeCurrent(scope)) return false;
          revision = saved.revision;
          previewRevisionRef.current = revision;
        } catch {
          if (!isDraftScopeCurrent(scope)) return false;
          // The mutate already landed; keep the applied graph and local coordinates, tell the
          // operator to retry the layout, and never surface a 409 conflict for this save.
          layoutSaveFailed = true;
          setToast('布局保存失败，请重试整理画布');
        }
      }
      if (!isDraftScopeCurrent(scope)) return false;
      workbenchRef.current.replace(
        result.graph,
        appliedBlackboard,
        result.canUndo,
        result.canRedo,
        positions,
      );
      updatePreviewLayout(null);
      dispatch({
        type: 'applied',
        revision,
        canUndo: result.canUndo,
        canRedo: result.canRedo,
        diff: result.diff,
      });

      // Issue #120 §5: animate the programmatic move and give the added-node auto layout a
      // restrained hint. A failed save already shows its own retry toast, so skip both then.
      if (shouldSave && positions !== undefined && !layoutSaveFailed) {
        bumpLayoutAnimation();
        if (!dirtyPreview && addedIds.length > 0) setToast('已自动整理新增节点');
      }

      // Viewport: a preview layout the operator already arranged should not jump again; a
      // full layout/new canvas frames the whole graph; otherwise focus the changed area.
      if (!dirtyPreview) {
        if (fullLayout) {
          setFitViewKey((value) => value + 1);
        } else {
          const changedIds = [
            ...addedIds,
            ...result.diff.modifiedNodes.map((entry) => entry.nodeId),
            ...result.diff.removedNodeIds,
          ];
          let minX = Number.POSITIVE_INFINITY;
          let minY = Number.POSITIVE_INFINITY;
          let maxX = Number.NEGATIVE_INFINITY;
          let maxY = Number.NEGATIVE_INFINITY;
          for (const id of changedIds) {
            const point = positions?.[id] ?? layout?.positions[id] ?? known[id];
            if (!isValidCanvasPoint(point)) continue;
            const size = nodeSizes.get(id) ?? { width: 232, height: 68 };
            minX = Math.min(minX, point!.x);
            minY = Math.min(minY, point!.y);
            maxX = Math.max(maxX, point!.x + size.width);
            maxY = Math.max(maxY, point!.y + size.height);
          }
          if (Number.isFinite(minX)) {
            focusBoundsNonceRef.current += 1;
            setFocusBounds({
              bounds: {
                x: minX,
                y: minY,
                width: Math.max(1, maxX - minX),
                height: Math.max(1, maxY - minY),
              },
              padding: 0.35,
              duration: 250,
              nonce: focusBoundsNonceRef.current,
            });
          }
        }
      }

      // Issue #83 §2: a manual output-field save may have deterministically synced adjacent
      // artifacts' declarations. Surface the undoable field-sync toast (labels from the batch).
      if ((result.autoSynced?.length ?? 0) > 0) {
        const labels = result.autoSynced!.map(
          (entry) =>
            result.graph.nodes.find((node) => node.id === entry.artifactId)?.label ?? entry.artifactId,
        );
        fieldSyncToastSeqRef.current += 1;
        setFieldSyncToast({
          eventId: fieldSyncToastSeqRef.current,
          artifactLabels: labels,
        });
      }
      // Publishing a variant/light step creates a public skill on the server; refresh the
      // list so the new skill stops reading as 技能不可用. Both `applyPreview` and
      // `applyMutationsDirect` (and the shared-settings queue) land here, so this is the
      // one place a promoted batch is observed and ordinary mutations cost no extra read.
      // Mark the promoted ids known immediately so the card does not flash unavailable while
      // the refresh is still in flight; the refresh result replaces them once it lands.
      const promotedSkillIds = result.diff.promotedSkillIds ?? [];
      if (promotedSkillIds.length > 0) {
        setOptimisticSkillIds((prev) => {
          const merged = new Set(prev);
          for (const skillId of promotedSkillIds) merged.add(skillId);
          return merged.size === prev.length ? prev : [...merged];
        });
        void refreshSkills();
      }
      return true;
    },
    [
      bumpLayoutAnimation,
      bumpPreviewTidyGeneration,
      captureDraftScope,
      isDraftScopeCurrent,
      sizeRuntimesFor,
      refreshSkills,
      updatePreviewLayout,
    ],
  );
  // The queue reads the *latest* commit routine, so a write that was enqueued before a render
  // still adopts what the server returned with the current workbench closures.
  const commitAppliedBatchRef = useRef(commitAppliedBatch);
  commitAppliedBatchRef.current = commitAppliedBatch;

  const applyPreview = useCallback(async () => {
    if (preview.preview === null) return;
    // A frozen history snapshot is inspect-only (Issue #52 P1-4); a preview left open when
    // the operator switched to a past run must not be applicable to the current draft.
    if (viewingSnapshotRef.current) return;
    const scope = captureDraftScope();
    if (scope === null) return;
    const applyingPreview = preview.preview;
    const proposalId = applyingPreview.proposalId;
    // Invalidate any preview tidy still running: the apply owns the layout from here.
    bumpPreviewTidyGeneration();
    dispatch({ type: 'applyStarted' });
    try {
      const result = await mutateWorkbench({
        mutations: [...applyingPreview.mutations],
        baseRevision: applyingPreview.baseRevision,
        label: applyingPreview.label,
        graphId: scope.graphId,
      });
      if (!isDraftScopeCurrent(scope)) return;
      const committed = await commitAppliedBatch(result, applyingPreview);
      if (!committed) return;
      if (proposalId !== undefined) {
        updateProposalStatus({ type: 'applied', id: proposalId });
      }
    } catch (cause) {
      if (!isDraftScopeCurrent(scope)) return;
      if (cause instanceof ApiRequestError && cause.status === 409) {
        await reloadAfterConflict();
        return;
      }
      dispatch({ type: 'applyFailed', error: messageOf(cause) });
    }
  }, [
    bumpPreviewTidyGeneration,
    captureDraftScope,
    isDraftScopeCurrent,
    preview.preview,
    commitAppliedBatch,
    reloadAfterConflict,
    updateProposalStatus,
  ]);

  /**
   * Discard a pending proposal preview (Issue #120 §2): restore the pre-preview coordinates
   * and viewport locally, clear the preview-only layout, then dispatch `cancelled` so the
   * existing proposal lifecycle (and its dismissed semantics on the parallel branch) stays
   * intact. Zero network requests and no revision bump.
   */
  const handleDiscardPreview = useCallback(() => {
    if (preview.status === 'applying') return;
    // A tidy still running for this preview must not resurrect its layout after the discard.
    bumpPreviewTidyGeneration();
    const layout = previewLayoutRef.current;
    if (layout !== null) {
      const restored = discardPositions(layout);
      const wb = workbenchRef.current;
      if (wb.graph !== null && wb.blackboard !== null) {
        wb.replace(
          wb.graph,
          wb.blackboard,
          preview.canUndo,
          preview.canRedo,
          restored.positions,
        );
      }
      updatePreviewLayout(null);
      canvasRef.current?.setViewport(restored.viewport);
    }
    const proposalId = preview.preview?.proposalId;
    dispatch({ type: 'cancelled' });
    if (proposalId !== undefined) {
      updateProposalStatus({ type: 'dismissed', id: proposalId });
    }
  }, [bumpPreviewTidyGeneration, preview.canRedo, preview.canUndo, preview.preview, preview.status, updatePreviewLayout, updateProposalStatus]);

  /**
   * Apply a validated agent proposal straight to the canvas.
   *
   * Uses the proposal's own `baseRevision` — the revision the tool validated against — so a
   * manual edit made while the conversation was open is **not** silently overwritten: the
   * server rejects the now-stale base with a 409 and the operator is told to re-preview on
   * the latest draft (or ask the agent again). Falling back to `preview.revision` only
   * happens when the proposal carried none.
   */
  const applyProposalDirect = useCallback(
    async (
      proposalId: string,
      mutations: GraphMutation[],
      baseRevision: number,
    ): Promise<{ ok: boolean; message?: string }> => {
      if (viewingSnapshotRef.current) {
        return { ok: false, message: '历史回看为只读，无法修改草稿' };
      }
      const scope = captureDraftScope();
      if (scope === null) {
        return { ok: false, message: '新建工作流尚未保存，无法应用改动' };
      }
      // P1-3: converge any armed layout debounce before the batch lands, so a pending drag can
      // neither fire a late PUT over the applied layout nor corrupt the undo row's coordinates.
      const desiredBase = proposalBaseRevision(baseRevision, preview.revision);
      const beforeFlush = previewRevisionRef.current;
      const { revision: flushed, conflict } = await flushPendingPositions();
      if (!isDraftScopeCurrent(scope)) return { ok: false };
      // P1-A: a 409 inside the flush means a layout save hit a stale base and triggered a
      // reload that dropped the preview. The proposal was computed against a revision we no
      // longer have, so applying it now would silently write a stale edit onto a graph it was
      // never validated for. Abort before mutating, marking applied, or reporting success.
      if (conflict) {
        return { ok: false, message: PROPOSAL_CONFLICT_MESSAGE };
      }
      // A layout-only flush bumps the revision even though the graph is unchanged. If the
      // proposal was still current before that flush, apply against the flushed revision so
      // our own convergence cannot manufacture a 409; a proposal that was already stale keeps
      // its base and still 409s, preserving the stale-proposal guard.
      const applyBase = desiredBase === beforeFlush ? Math.max(flushed, desiredBase) : desiredBase;
      bumpPreviewTidyGeneration();
      dispatch({ type: 'applyStarted' });
      try {
        const result = await mutateWorkbench({
          mutations,
          baseRevision: applyBase,
          label: '应用 Agent 建议的修改',
          graphId: scope.graphId,
        });
        if (!isDraftScopeCurrent(scope)) return { ok: false };
        if (result.revision === undefined) {
          dispatch({ type: 'applyFailed', error: '服务器没有提交这次改动，请重试' });
          return { ok: false, message: '服务器没有提交这次改动，请重试。' };
        }
        const committed = await commitAppliedBatch(result);
        if (!committed) return { ok: false };
        updateProposalStatus({ type: 'applied', id: proposalId });
        return { ok: true };
      } catch (cause) {
        if (!isDraftScopeCurrent(scope)) return { ok: false };
        if (cause instanceof ApiRequestError && cause.status === 409) {
          await reloadAfterConflict();
          return {
            ok: false,
            message: PROPOSAL_CONFLICT_MESSAGE,
          };
        }
        dispatch({ type: 'applyFailed', error: messageOf(cause) });
        return { ok: false, message: messageOf(cause) };
      }
    },
    [
      bumpPreviewTidyGeneration,
      captureDraftScope,
      flushPendingPositions,
      isDraftScopeCurrent,
      preview.revision,
      commitAppliedBatch,
      reloadAfterConflict,
      updateProposalStatus,
    ],
  );

  /**
   * Apply a batch straight to the canvas, no dry-run and no preview sheet.
   *
   * This is the structural-gesture fast path (drop-in card, connect, node-menu actions): the
   * operator asked for a concrete change and the canvas already validated the gesture, so
   * the server write happens immediately. It targets `preview.revision` — the draft on screen
   * — rather than a proposal's own base, because there is no conversation that could have
   * gone stale. A 409 is the same lost-race the preview path handles: reload and let the
   * operator retry. Everything else is a real error worth the banner.
   */
  const applyMutationsDirect = useCallback(
    async (mutations: GraphMutation[], label: string): Promise<void> => {
      // A frozen history snapshot is inspect-only (Issue #52 P1-4).
      if (viewingSnapshotRef.current) return;
      // A new draft has no graphId yet; the server would resolve "latest" and edit another flow.
      const scope = captureDraftScope();
      if (scope === null) return;
      // Serialise structural gestures: overlapping writes carry the same `preview.revision`
      // and the second would race the first into a self-inflicted 409. A dropped gesture is
      // preferable to a stuck `applying` state.
      if (directApplyingRef.current) return;
      directApplyingRef.current = true;
      try {
        // P1-3: converge any armed layout debounce before the batch lands, so a pending drag
        // cannot fire a late PUT over this apply's layout/undo row.
        const { revision: baseRevision } = await flushPendingPositions();
        if (!isDraftScopeCurrent(scope)) return;
        bumpPreviewTidyGeneration();
        dispatch({ type: 'applyStarted' });
        const result = await mutateWorkbench({
          mutations,
          baseRevision,
          label,
          graphId: scope.graphId,
        });
        if (!isDraftScopeCurrent(scope)) return;
        await commitAppliedBatch(result);
      } catch (cause) {
        if (!isDraftScopeCurrent(scope)) return;
        if (cause instanceof ApiRequestError && cause.status === 409) {
          await reloadAfterConflict();
          return;
        }
        // A real error must clear `preview.status` off `'applying'`, or every busy/disabled
        // panel (`EdgeWarningPanel`, `WorkflowAgentPanel`) stays latched shut.
        dispatch({ type: 'applyFailed', error: messageOf(cause) });
        reportError(cause);
      } finally {
        directApplyingRef.current = false;
      }
    },
    [
      bumpPreviewTidyGeneration,
      captureDraftScope,
      flushPendingPositions,
      isDraftScopeCurrent,
      preview.revision,
      commitAppliedBatch,
      reloadAfterConflict,
      reportError,
    ],
  );

  /* ---- Issue #52 stage B: per-item approval / trial / freeze handlers ---- */

  const handleItemApproval = useCallback(
    async (nodeId: string, itemKey: string, body: ItemApprovalBody): Promise<void> => {
      if (viewingSnapshotRef.current) return;
      const targetRunId = selectedRunIdRef.current;
      if (targetRunId === null) return;
      await submitItemApproval(targetRunId, nodeId, itemKey, body);
      await reloadNodeItems(nodeId);
    },
    [reloadNodeItems],
  );

  const handleBatchApproval = useCallback(
    async (
      nodeId: string,
      body: { action: 'adopt' | 'exclude'; itemKeys?: string[] },
    ): Promise<void> => {
      if (viewingSnapshotRef.current) return;
      const targetRunId = selectedRunIdRef.current;
      if (targetRunId === null) return;
      await submitBatchApproval(targetRunId, nodeId, body);
      await reloadNodeItems(nodeId);
    },
    [reloadNodeItems],
  );

  const handleSetAutoRelease = useCallback(
    async (nodeId: string, enabled: boolean): Promise<void> => {
      if (viewingSnapshotRef.current) return;
      const targetRunId = selectedRunIdRef.current;
      if (targetRunId === null) return;
      await putAutoRelease(targetRunId, nodeId, enabled);
      await reloadNodeItems(nodeId);
    },
    [reloadNodeItems],
  );

  const handleRetryFailedItems = useCallback(
    async (
      nodeId: string,
      itemKeys?: string[],
    ): Promise<RetryFailedItemsResponse | null> => {
      if (viewingSnapshotRef.current) return null;
      const targetRunId = selectedRunIdRef.current;
      if (targetRunId === null) return null;
      const scope = captureDraftScope();
      const result = await retryFailedItems(targetRunId, nodeId, itemKeys);
      // Re-check after the await: switching workflow, switching runs or entering a history
      // snapshot must not jump back to a stale child run (Issue #159 R1).
      if (viewingSnapshotRef.current) return null;
      if (selectedRunIdRef.current !== targetRunId) return null;
      if (scope !== null && !isDraftScopeCurrent(scope)) return null;
      // B3 starts a fresh child run for the retried items; follow it so the operator sees
      // the retry progress. Its item effect re-reads the child's list on the new run id.
      // Validate the child run id before switching: an empty or whitespace id must not clear the
      // current selection (Issue #159 R2 P2-5).
      const childRunId = typeof result.runId === 'string' ? result.runId.trim() : '';
      if (childRunId !== '') setSelectedRunId(childRunId);
      else await reloadNodeItems(nodeId);
      return result;
    },
    [captureDraftScope, isDraftScopeCurrent, reloadNodeItems],
  );

  const handleSampleTrial = useCallback(
    async (
      nodeId: string,
      body: { itemKey?: string; elementId?: string; patch?: Partial<StepNode> },
    ): Promise<SampleTrialResponse | null> => {
      if (viewingSnapshotRef.current) return null;
      const targetRunId = selectedRunIdRef.current;
      if (targetRunId === null || body.itemKey === undefined) return null;
      const itemKey = body.itemKey;
      // The route starts a child run for one item and answers `{ runId }`. From here the child
      // run is followed to its real terminal status — the drawer stays on 试跑中… while it
      // runs, and shows the step's own error or the produced preview when it settles. There is
      // no "it was created, therefore it worked" shortcut and no fixed timeout that could
      // turn a still-running trial into a success.
      const started = await sampleTrial(targetRunId, nodeId, {
        itemKey,
        ...(body.patch === undefined ? {} : { patch: body.patch }),
      });
      if (started.after !== undefined || started.preview !== undefined) return started;
      if (started.runId === undefined) return started;
      const childRunId = started.runId;
      let lastPollError: unknown = null;
      for (let attempt = 0; attempt < SAMPLE_TRIAL_MAX_POLLS; attempt += 1) {
        if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, SAMPLE_TRIAL_POLL_MS));
        let view: RunView;
        try {
          view = await getRun(childRunId);
        } catch (cause) {
          lastPollError = cause;
          continue;
        }
        if (!isTerminalRunStatus(view.status)) continue;
        let items: readonly RunNodeItem[] = [];
        try {
          items = (await getNodeItems(childRunId, nodeId)).items;
        } catch {
          // A terminal run whose item read failed still tells us the status; the outcome below
          // reports the missing item honestly instead of claiming a preview.
        }
        const nodeError = view.nodes.find((node) => node.nodeId === nodeId)?.error;
        return sampleTrialOutcome(childRunId, itemKey, {
          status: view.status,
          items,
          ...(nodeError === undefined ? {} : { nodeError }),
        });
      }
      if (lastPollError !== null) {
        throw lastPollError instanceof Error
          ? lastPollError
          : new Error(String(lastPollError));
      }
      // The loop ran out while the child was still working: report that, never success.
      return { runId: childRunId, itemKey, state: 'running' };
    },
    [],
  );

  /**
   * Flip an element edge between 「独立新列表」 and 「与上游逐条对应（沿用原 ID）」.
   *
   * The mutation contract has no `updateEdge` kind, so the intent is expressed by replacing
   * the edge through `disconnect` + `connect` with the same endpoints/slot and the new
   * `lineageInherit` bit. That keeps the write on the ordinary undoable mutation path.
   */
  const handleSetLineage = useCallback(
    async (nodeId: string, edgeId: string, lineageInherit: boolean): Promise<void> => {
      if (viewingSnapshotRef.current) return;
      const current = workbenchRef.current.graph ?? graph;
      if (current === null) return;
      const edge = current.edges.find((candidate) => candidate.id === edgeId);
      if (edge === undefined) return;
      await applyMutationsDirect(
        [
          { kind: 'disconnect', edgeId: edge.id },
          {
            kind: 'connect',
            edge: {
              source: edge.source,
              target: edge.target,
              slot: edge.slot,
              kind: edge.kind,
              fanout: edge.fanout ?? 'element',
              lineageInherit,
              ...(edge.condition === undefined ? {} : { condition: edge.condition }),
              ...(edge.maxIterations === undefined ? {} : { maxIterations: edge.maxIterations }),
            },
          },
        ],
        lineageInherit ? '改为同源续跑（沿用原 ID）' : '改为独立新列表',
      );
      void nodeId;
    },
    [applyMutationsDirect, graph],
  );

  const handleFreezeList = useCallback(
    async (nodeId: string): Promise<void> => {
      if (viewingSnapshotRef.current) return;
      const targetRunId = selectedRunIdRef.current;
      if (targetRunId === null) return;
      const scope = captureDraftScope();
      if (scope === null) return;
      setFreezingNodeId(nodeId);
      try {
        const result = await freezeList(targetRunId, nodeId);
        if (!isDraftScopeCurrent(scope)) return;
        const count = result.count ?? result.frozenCount ?? result.itemKeys?.length;
        const frozenNodeId = result.nodeId ?? nodeId;
        if (result.frozenListId !== undefined) {
          setFrozenLists((current) => ({ ...current, [frozenNodeId]: result.frozenListId as string }));
        }
        const label =
          freezeCandidates.find((item) => item.id === frozenNodeId)?.label ?? '当前列表';
        setToast(
          count === undefined
            ? `已冻结「${label}」为测试数据`
            : `已冻结「${label}」${String(count)} 条为测试数据`,
        );
      } catch (cause) {
        if (!isDraftScopeCurrent(scope)) return;
        reportError(cause);
      } finally {
        setFreezingNodeId(null);
      }
    },
    [captureDraftScope, freezeCandidates, isDraftScopeCurrent, reportError],
  );

  const handleTrialToFull = useCallback(() => {
    setToast(trialToFullCacheHint());
  }, []);

  /**
   * Adopt the graph a skill-evolution accept/restore response returned.
   *
   * These routes already wrote one node's variant atomically on the server and pushed their
   * own undo entry; the client adopts the returned graph/revision exactly like any other
   * applied mutation. It never calls the global draft undo.
   */
  const adoptEvolutionWrite = useCallback(
    (result: {
      revision: number;
      graph: GraphIR;
      blackboard: BlackboardSnapshot;
      canUndo: boolean;
      canRedo: boolean;
      diff: GraphDiff;
    }): void => {
      if (!hasValidGraphId()) return;
      previewRevisionRef.current = result.revision;
      workbench.replace(
        result.graph,
        stableBlackboard(result.blackboard, workbench.blackboard),
        result.canUndo,
        result.canRedo,
      );
      dispatch({
        type: 'applied',
        revision: result.revision,
        canUndo: result.canUndo,
        canRedo: result.canRedo,
        diff: result.diff,
      });
    },
    [workbench, hasValidGraphId],
  );

  const applyEvolutionNode = useCallback((nodeId: string, node: SkillEvolutionNodeState): void => {
    setEvolution((current) => {
      const graphId = current?.graphId ?? evolutionGraphIdRef.current;
      if (graphId === null) return current;
      return {
        graphId,
        nodes: { ...(current?.graphId === graphId ? current.nodes : {}), [nodeId]: node },
      };
    });
  }, []);

  const handleAcceptEvolution = useCallback(
    async (proposalId: string): Promise<void> => {
      if (viewingSnapshotRef.current) return;
      const scope = captureDraftScope();
      if (scope === null) return;
      try {
        const result = await acceptSkillEvolutionProposal(proposalId, {
          baseRevision: previewRevisionRef.current,
        });
        if (!isDraftScopeCurrent(scope)) return;
        applyEvolutionNode(result.proposal.nodeId, result.node);
        adoptEvolutionWrite(result);
      } catch (cause) {
        if (!isDraftScopeCurrent(scope)) return;
        if (isEvolutionRevisionConflict(cause)) {
          await reloadAfterConflict();
          if (!isDraftScopeCurrent(scope)) return;
          await reloadEvolution(evolutionGraphIdRef.current);
          throw new Error(EVOLUTION_CONFLICT_MESSAGE);
        }
        throw cause;
      }
    },
    [adoptEvolutionWrite, applyEvolutionNode, captureDraftScope, isDraftScopeCurrent, reloadAfterConflict, reloadEvolution],
  );

  const handleRejectEvolution = useCallback(
    async (proposalId: string): Promise<void> => {
      if (viewingSnapshotRef.current) return;
      const scope = captureDraftScope();
      if (scope === null) return;
      const result = await rejectSkillEvolutionProposal(proposalId);
      if (!isDraftScopeCurrent(scope)) return;
      applyEvolutionNode(result.proposal.nodeId, result.node);
      await reloadEvolution(result.proposal.graphId);
    },
    [applyEvolutionNode, captureDraftScope, isDraftScopeCurrent, reloadEvolution],
  );

  const handleRestoreEvolution = useCallback(
    async (nodeId: string): Promise<void> => {
      if (viewingSnapshotRef.current) return;
      const scope = captureDraftScope();
      if (scope === null) return;
      const graphId = evolutionGraphIdRef.current;
      if (graphId === null) return;
      try {
        const result = await restoreSkillEvolutionNode({
          graphId,
          nodeId,
          baseRevision: previewRevisionRef.current,
        });
        if (!isDraftScopeCurrent(scope)) return;
        applyEvolutionNode(nodeId, result.node);
        adoptEvolutionWrite(result);
      } catch (cause) {
        if (!isDraftScopeCurrent(scope)) return;
        if (isEvolutionRevisionConflict(cause)) {
          await reloadAfterConflict();
          if (!isDraftScopeCurrent(scope)) return;
          await reloadEvolution(evolutionGraphIdRef.current);
          throw new Error(EVOLUTION_CONFLICT_MESSAGE);
        }
        throw cause;
      }
    },
    [adoptEvolutionWrite, applyEvolutionNode, captureDraftScope, isDraftScopeCurrent, reloadAfterConflict, reloadEvolution],
  );

  /** Issue 110: re-read evolution state plus the dedicated versions/trials lists. */
  const refreshVersionState = useCallback(
    async (graphId: string): Promise<void> => {
      await reloadEvolution(graphId);
      await reloadSkillVersionDetails(graphId);
    },
    [reloadEvolution, reloadSkillVersionDetails],
  );

  /** Re-read the draft after a version write mutated the node's active variant. */
  const reloadDraftAfterVersionWrite = useCallback(
    async (scope: DraftScope): Promise<void> => {
      try {
        // Silent so the shell (and the open 修改历史 tab) stays mounted through the reload.
        const state = await workbenchRef.current.reload({ silent: true });
        if (!isDraftScopeCurrent(scope)) return;
        dispatch(resetPreviewFromWorkbench(state));
      } catch {
        // Best-effort: the version write itself already succeeded.
      }
    },
    [isDraftScopeCurrent],
  );

  const handlePromoteVersion = useCallback(
    async (nodeId: string, versionId: string): Promise<void> => {
      if (viewingSnapshotRef.current) return;
      const scope = captureDraftScope();
      if (scope === null) return;
      const graphId = evolutionGraphIdRef.current;
      if (graphId === null) return;
      try {
        await promoteSkillVersion(versionId, { graphId, nodeId });
        if (!isDraftScopeCurrent(scope)) return;
        await reloadDraftAfterVersionWrite(scope);
        if (!isDraftScopeCurrent(scope)) return;
        await refreshVersionState(graphId);
      } catch (cause) {
        if (!isDraftScopeCurrent(scope)) return;
        if (isSkillVersionConflict(cause) || isEvolutionRevisionConflict(cause)) {
          await refreshVersionState(graphId);
          throw new Error(SKILL_VERSION_CONFLICT_MESSAGE);
        }
        throw cause;
      }
    },
    [captureDraftScope, isDraftScopeCurrent, refreshVersionState, reloadDraftAfterVersionWrite],
  );

  const performRollbackVersion = useCallback(
    async (nodeId: string, versionId: string): Promise<void> => {
      if (viewingSnapshotRef.current) return;
      const scope = captureDraftScope();
      if (scope === null) return;
      const graphId = evolutionGraphIdRef.current;
      if (graphId === null) return;
      try {
        await rollbackSkillVersion({ graphId, nodeId, targetVersionId: versionId });
        if (!isDraftScopeCurrent(scope)) return;
        await reloadDraftAfterVersionWrite(scope);
        if (!isDraftScopeCurrent(scope)) return;
        await refreshVersionState(graphId);
        if (!isDraftScopeCurrent(scope)) return;
        const restored = findNodeSkillVersion(
          evolutionNodes,
          skillVersionData.versionsByNode,
          nodeId,
          versionId,
        );
        setEvolutionToast({
          nodeId,
          kind: 'restored',
          restoredVersionLabel:
            restored === undefined ? '该版本' : formatSkillVersionLabel(restored),
        });
      } catch (cause) {
        if (!isDraftScopeCurrent(scope)) return;
        if (isSkillVersionConflict(cause) || isEvolutionRevisionConflict(cause)) {
          await refreshVersionState(graphId);
          throw new Error(SKILL_VERSION_CONFLICT_MESSAGE);
        }
        throw cause;
      }
    },
    [captureDraftScope, evolutionNodes, isDraftScopeCurrent, refreshVersionState, reloadDraftAfterVersionWrite, skillVersionData.versionsByNode],
  );

  const handleRetireVersion = useCallback(
    async (nodeId: string, versionId: string, restoreBase?: boolean): Promise<void> => {
      if (viewingSnapshotRef.current) return;
      const scope = captureDraftScope();
      if (scope === null) return;
      const graphId = evolutionGraphIdRef.current;
      if (graphId === null) return;
      const request: RetireSkillVersionClientRequest = { graphId, nodeId };
      if (restoreBase === true) request.restoreBase = true;
      try {
        await retireSkillVersion(versionId, request);
        if (!isDraftScopeCurrent(scope)) return;
        await reloadDraftAfterVersionWrite(scope);
        if (!isDraftScopeCurrent(scope)) return;
        await refreshVersionState(graphId);
        if (restoreBase === true && isDraftScopeCurrent(scope)) {
          setEvolutionToast({
            nodeId,
            kind: 'restored',
            restoredVersionLabel: '初始默认技能',
          });
        }
      } catch (cause) {
        if (!isDraftScopeCurrent(scope)) return;
        if (isSkillVersionConflict(cause) || isEvolutionRevisionConflict(cause)) {
          await refreshVersionState(graphId);
          throw new Error(SKILL_VERSION_CONFLICT_MESSAGE);
        }
        throw cause;
      }
    },
    [captureDraftScope, isDraftScopeCurrent, refreshVersionState, reloadDraftAfterVersionWrite],
  );

  /** Issue #153: 「恢复为初始默认技能」 — retire the active custom version back to the base. */
  const handleRestoreBase = useCallback(
    async (nodeId: string, activeVersionId: string): Promise<void> => {
      await handleRetireVersion(nodeId, activeVersionId, true);
    },
    [handleRetireVersion],
  );

  const promptStartVersionTrial = useCallback(
    (nodeId: string, versionId: string): void => {
      if (viewingSnapshotRef.current) return;
      const safety = versionTrialSafety[nodeId];
      const blockedReasons: TrialBlockedReason[] | undefined =
        safety?.eligible === false
          ? [
              {
                message:
                  safety.reasons !== undefined && safety.reasons.length > 0
                    ? safety.reasons.join('；')
                    : '当前步骤存在外部副作用或不支持的脚本原语，不支持自动试跑',
              },
            ]
          : undefined;
      setVersionTrialDialog({
        nodeId,
        versionId,
        error: null,
        submitting: false,
        ...(blockedReasons === undefined ? {} : { blockedReasons }),
      });
    },
    [versionTrialSafety],
  );

  const handleStartVersionTrial = useCallback(
    async (request: TrialStartRequest): Promise<void> => {
      const dialog = versionTrialDialog;
      if (dialog === null || viewingSnapshotRef.current) return;
      const scope = captureDraftScope();
      if (scope === null) return;
      const graphId = evolutionGraphIdRef.current;
      if (graphId === null) return;
      const nodeState = evolutionNodes[dialog.nodeId];
      const baselineVersionId = nodeState?.activeVersion?.id;
      setVersionTrialDialog((current) =>
        current === null ? current : { ...current, submitting: true, error: null },
      );
      try {
        await startSkillVersionTrial({
          graphId,
          nodeId: dialog.nodeId,
          candidateVersionId: dialog.versionId,
          ...(baselineVersionId === undefined ? {} : { baselineVersionId }),
          mode: request.mode,
          sampleN: request.sampleCount,
          ...(request.itemKeys === undefined ? {} : { itemKeys: request.itemKeys }),
        });
        if (!isDraftScopeCurrent(scope)) return;
        setVersionTrialDialog(null);
        setVersionTrialSafety((current) => {
          if (!(dialog.nodeId in current)) return current;
          const next = { ...current };
          delete next[dialog.nodeId];
          return next;
        });
        await refreshVersionState(graphId);
      } catch (cause) {
        if (!isDraftScopeCurrent(scope)) return;
        const reasons = trialIneligibleReasons(cause);
        if (reasons !== null) {
          setVersionTrialSafety((current) => ({
            ...current,
            [dialog.nodeId]: trialSafetyFromBlockedReasons(reasons),
          }));
          setVersionTrialDialog((current) =>
            current === null
              ? current
              : { ...current, submitting: false, error: null, blockedReasons: reasons },
          );
          return;
        }
        setVersionTrialDialog((current) =>
          current === null
            ? current
            : {
                ...current,
                submitting: false,
                error: cause instanceof Error ? cause.message : String(cause),
              },
        );
      }
    },
    [
      captureDraftScope,
      evolutionNodes,
      isDraftScopeCurrent,
      refreshVersionState,
      versionTrialDialog,
    ],
  );

  const handleManualPromoteFromTrial = useCallback(async (): Promise<void> => {
    const dialog = versionTrialDialog;
    if (dialog === null) return;
    setVersionTrialDialog((current) =>
      current === null ? current : { ...current, submitting: true, error: null },
    );
    try {
      await handlePromoteVersion(dialog.nodeId, dialog.versionId);
      setVersionTrialDialog(null);
    } catch (cause) {
      setVersionTrialDialog((current) =>
        current === null
          ? current
          : {
              ...current,
              submitting: false,
              error: cause instanceof Error ? cause.message : String(cause),
            },
      );
    }
  }, [handlePromoteVersion, versionTrialDialog]);

  const skillVersionActions = useMemo<SkillVersionActions>(
    () => ({
      onRollbackVersion: (nodeId, versionId) => performRollbackVersion(nodeId, versionId),
      onRestoreBase: (nodeId, activeVersionId) => handleRestoreBase(nodeId, activeVersionId),
    }),
    [handleRestoreBase, performRollbackVersion],
  );

  /**
   * Serial queue for manual shared-settings writes.
   *
   * Manual edits to the shared settings (parameters, sensitive placeholders, assets, pending
   * slots) are concrete operator actions, not proposals: they are written straight through a
   * non-dry-run `mutateWorkbench` + `commitAppliedBatch`, never the dry-run preview sheet. Two
   * such writes can still overlap — the debounced blackboard flush and an asset upload, or a
   * fresh keystroke burst while a write is on the wire. `applyMutationsDirect` *drops* an
   * overlapping structural gesture to avoid a self-inflicted 409; for shared settings a drop
   * would silently lose a manual edit, so this path queues instead: the newest pending
   * snapshot is written once the current write lands, each time rebuilt against the revision
   * and baseline that write just committed.
   */
  const sharedPersistPendingRef = useRef<{
    next: BlackboardSnapshot;
    label: string;
    scope: DraftScope;
    generation: number;
  } | null>(null);
  const sharedPersistRunningRef = useRef(false);
  /** Synchronously drop queued/delayed draft writers and invalidate in-flight ones. */
  const discardPendingDraftWrites = useCallback((): void => {
    if (positionsTimer.current !== null) {
      clearTimeout(positionsTimer.current);
      positionsTimer.current = null;
    }
    pendingPositionsRef.current = null;
    if (blackboardTimer.current !== null) {
      clearTimeout(blackboardTimer.current);
      blackboardTimer.current = null;
    }
    pendingBlackboardRef.current = null;
    sharedPersistPendingRef.current = null;
    draftWriteGenerationRef.current += 1;
  }, []);

  /**
   * Pause writes for a dirty draft that an external `draft_updated` just superseded on the
   * server. Local values stay on screen, the notice remains until a successful manual refresh,
   * and queued/in-flight writes are invalidated (Issue #206 R1 P1-1).
   */
  const pauseMigrationDraftWrites = useCallback(
    (scope: DraftScope, title: string): void => {
      setMigrationDraftNotice((current) =>
        current !== null && current.graphId === scope.graphId
          ? { ...current, title }
          : { graphId: scope.graphId, title, collapsed: false },
      );
      const previous = migrationDraftPauseRef.current;
      const newlyPaused =
        previous === null ||
        previous.graphId !== scope.graphId ||
        previous.epoch !== scope.epoch;
      if (newlyPaused) {
        migrationDraftPauseRef.current = { graphId: scope.graphId, epoch: scope.epoch };
        draftWriteGenerationRef.current += 1;
      }
      if (positionsTimer.current !== null) {
        clearTimeout(positionsTimer.current);
        positionsTimer.current = null;
      }
      pendingPositionsRef.current = null;
      if (blackboardTimer.current !== null) {
        clearTimeout(blackboardTimer.current);
        blackboardTimer.current = null;
      }
      pendingBlackboardRef.current = null;
      sharedPersistPendingRef.current = null;
      const externalSync = migrationExternalSyncRef.current;
      if (
        externalSync !== null &&
        externalSync.graphId === scope.graphId &&
        externalSync.epoch === scope.epoch
      ) {
        migrationExternalSyncRef.current = null;
      }
    },
    [],
  );

  /**
   * Issue #206 R3 P1-2: while a clean `draft_updated` sync is in flight, the first local edit
   * immediately becomes a persistent paused conflict so no 409 reload (or the original slow
   * GET) can overwrite it. Returns true when the caller should stop arming a write.
   */
  const pauseMigrationDraftForExternalSync = useCallback(
    (scope: DraftScope): boolean => {
      const sync = migrationExternalSyncRef.current;
      if (
        sync === null ||
        sync.graphId !== scope.graphId ||
        sync.epoch !== scope.epoch
      ) {
        return false;
      }
      pauseMigrationDraftWrites(scope, sync.title);
      return true;
    },
    [pauseMigrationDraftWrites],
  );


  const flushSharedPersist = useCallback(async (): Promise<void> => {
    // A frozen history snapshot must never write the draft (Issue #52 P1-2).
    if (viewingSnapshotRef.current) return;
    // A new draft has no graph row; writing would fall through to the server's latest workflow.
    if (!hasValidGraphId()) return;
    if (captureDraftScope() === null) return;
    if (sharedPersistRunningRef.current) return;
    sharedPersistRunningRef.current = true;
    try {
      while (sharedPersistPendingRef.current !== null) {
        const pending = sharedPersistPendingRef.current;
        sharedPersistPendingRef.current = null;
        const scope = pending.scope;
        if (
          pending.generation !== draftWriteGenerationRef.current ||
          !isDraftScopeCurrent(scope) ||
          isMigrationDraftWritePaused(scope)
        ) {
          break;
        }
        // P2-4: converge a pending drag before this shared write so commitAppliedBatch's
        // `flushPending: false` (below) does not discard it.
        await flushPendingPositions();
        if (
          pending.generation !== draftWriteGenerationRef.current ||
          !isDraftScopeCurrent(scope) ||
          isMigrationDraftWritePaused(scope)
        ) {
          break;
        }
        // Diff against the last server-acknowledged board (not the optimistic one) so a
        // deletion made inside the queue window still names its `removeKeys` (P1-8).
        const mutation = blackboardMutation(pending.next, lastSyncedBlackboardRef.current);
        dispatch({ type: 'applyStarted' });
        try {
          const result = await mutateWorkbench({
            mutations: [mutation],
            baseRevision: previewRevisionRef.current,
            label: pending.label,
            graphId: scope.graphId,
          });
          if (
            pending.generation !== draftWriteGenerationRef.current ||
            !isDraftScopeCurrent(scope)
          ) {
            break;
          }
          if (result.revision !== undefined) previewRevisionRef.current = result.revision;
          await commitAppliedBatchRef.current(result, undefined, { flushPending: false });
          if (
            pending.generation !== draftWriteGenerationRef.current ||
            !isDraftScopeCurrent(scope)
          ) {
            break;
          }
        } catch (cause) {
          if (
            pending.generation !== draftWriteGenerationRef.current ||
            !isDraftScopeCurrent(scope)
          ) {
            break;
          }
          if (cause instanceof ApiRequestError && cause.status === 409) {
            // Another writer moved the revision. Reload to adopt it and drop the stale
            // snapshot rather than replaying it onto a base it was not computed against.
            // A paused migration draft keeps its local edits instead (reloadAfterConflict).
            await reloadAfterConflict();
            break;
          }
          dispatch({ type: 'applyFailed', error: messageOf(cause) });
          reportError(cause);
          break;
        }
        // A newer edit arrived mid-write: the commit adopted the server's snapshot, which
        // predates it. Re-assert the newest optimistic value so the rail keeps showing it
        // until the next queued write lands.
        type SharedPersistPending = {
          next: BlackboardSnapshot;
          label: string;
          scope: DraftScope;
          generation: number;
        };
        const newer = sharedPersistPendingRef.current as unknown as SharedPersistPending | null;
        if (
          newer !== null &&
          newer.generation === draftWriteGenerationRef.current &&
          isDraftScopeCurrent(newer.scope) &&
          workbenchRef.current.blackboard !== null
        ) {
          workbenchRef.current.setBlackboard(newer.next);
        }
      }
    } finally {
      sharedPersistRunningRef.current = false;
    }
  }, [
    captureDraftScope,
    flushPendingPositions,
    hasValidGraphId,
    isDraftScopeCurrent,
    isMigrationDraftWritePaused,
    reloadAfterConflict,
    reportError,
  ]);

  /**
   * Persist one manual shared-settings snapshot immediately (non-dry-run). Coalesces with any
   * write still in flight via {@link flushSharedPersist}; never opens the AI preview sheet.
   *
   * R1 Standards P1-1: a debounced caller passes the graph+epoch+generation captured when the
   * edit happened, so a switch or discarded queue turns the late flush into a no-op.
   */
  const persistSharedSettings = useCallback(
    (
      next: BlackboardSnapshot,
      label: string,
      boundScope?: DraftScope,
      boundGeneration?: number,
    ): void => {
      if (viewingSnapshotRef.current) return;
      if (!hasValidGraphId()) return;
      const scope = boundScope ?? captureDraftScope();
      if (scope === null) return;
      const generation = boundGeneration ?? draftWriteGenerationRef.current;
      if (
        generation !== draftWriteGenerationRef.current ||
        !isDraftScopeCurrent(scope) ||
        isDraftSwitchLoading(scope) ||
        isMigrationDraftWritePaused(scope)
      ) {
        return;
      }
      sharedPersistPendingRef.current = { next, label, scope, generation };
      void flushSharedPersist();
    },
    [
      captureDraftScope,
      flushSharedPersist,
      hasValidGraphId,
      isDraftScopeCurrent,
      isDraftSwitchLoading,
      isMigrationDraftWritePaused,
    ],
  );

  const handleUndo = useCallback(async () => {
    if (viewingSnapshotRef.current) return;
    // P2-2: void any #82 hold opening still awaiting its flush, so its late hold cannot land
    // on top of the undone (draft-replacing) result.
    layoutHoldCancelRequestedRef.current = true;
    layoutHoldOpenEpochRef.current += 1;
    const scope = captureDraftScope();
    if (scope === null) return;
    dispatch({ type: 'applyStarted' });
    try {
      const { revision: baseRevision } = await flushPendingPositions();
      if (!isDraftScopeCurrent(scope)) return;
      const result = await undoWorkbench({
        baseRevision,
        graphId: scope.graphId,
      });
      // P2-3: a legacy snapshot without positions comes back as `{}`; an empty/missing map must
      // keep the coordinates on screen rather than snap every card onto the fallback grid.
      if (!isDraftScopeCurrent(scope)) return;
      workbench.replace(
        result.graph,
        result.blackboard,
        result.canUndo,
        result.canRedo,
        nonEmptyPositions((result as { positions?: CanvasPositions }).positions),
      );
      updatePreviewLayout(null);
      bumpPreviewTidyGeneration();
      dispatch({
        type: 'undone',
        revision: result.revision,
        canUndo: result.canUndo,
        canRedo: result.canRedo,
        diff: result.diff,
      });
      // Undo restores coordinates, so animate the move just like a tidy (Issue #120 §5).
      bumpLayoutAnimation();
    } catch (cause) {
      if (!isDraftScopeCurrent(scope)) return;
      if (cause instanceof ApiRequestError && cause.status === 409) {
        if (cause.message === 'nothing_to_undo' || cause.message === 'nothing_to_redo') {
          await resyncAfterExhausted();
          return;
        }
        await reloadAfterConflict();
        return;
      }
      dispatch({ type: 'applyFailed', error: messageOf(cause) });
    } finally {
      // An undo reloads the whole draft, so any #82 hold is meaningless — release it so the
      // canvas is not left permanently "preview-suspended" (Issue #120 P1-4).
      updateLayoutHold(null);
    }
  }, [
    bumpLayoutAnimation,
    bumpPreviewTidyGeneration,
    captureDraftScope,
    isDraftScopeCurrent,
    flushPendingPositions,
    workbench,
    reloadAfterConflict,
    resyncAfterExhausted,
    updateLayoutHold,
    updatePreviewLayout,
  ]);

  // Frame a graph once, when it first arrives. React Flow's `fitView` prop only runs on
  // mount, so a graph loaded after the canvas mounted could otherwise stay off-screen.
  const fittedGraphRef = useRef<string | null>(null);
  useEffect(() => {
    if (graph === null) return;
    const key = activeGraphIdRef.current ?? 'default';
    if (fittedGraphRef.current === key) return;
    fittedGraphRef.current = key;
    setFitViewKey((value) => value + 1);
  }, [graph]);

  /**
   * Merge a server-side 409 `model_preflight_failed` into the same preflight dialog.
   *
   * Returns false for every other failure so callers keep their normal error handling; a
   * model rejection opens/updates the dialog with the authoritative affected steps instead
   * of silently doing nothing or dumping a bare error banner.
   */
  const handleModelPreflightFailure = useCallback((cause: unknown): boolean => {
    const steps = modelPreflightFailureSteps(cause);
    if (steps === null) return false;
    setPreflightError(null);
    setPreflight((current) => mergeModelPreflightFailure(current, steps));
    return true;
  }, []);

  /**
   * Merge a server-side 409 `mcp_preflight_failed` into the same preflight dialog.
   *
   * Runs before the model handler at every run start point so an MCP 409 never gets mistaken
   * for a model rejection; returning true tells the caller to stop its normal error path.
   */
  const handleMcpPreflightFailure = useCallback((cause: unknown): boolean => {
    const items = mcpPreflightFailureItems(cause);
    if (items === null) return false;
    setPreflightError(null);
    setPreflight((current) => mergeMcpPreflightFailure(current, items));
    return true;
  }, []);

  /** Shared catch chain for every `startRun` caller: MCP gate first, then the model gate. */
  const handleRunPreflightFailure = useCallback(
    (cause: unknown): boolean => {
      if (handleMcpPreflightFailure(cause)) return true;
      return handleModelPreflightFailure(cause);
    },
    [handleMcpPreflightFailure, handleModelPreflightFailure],
  );

  /**
   * Start a run, after the pre-run check.
   *
   * Clicking 运行 is what triggers the check: when everything passes the run starts straight
   * away without a dialog, and only blocks or reminders interrupt. The skill list is
   * re-read on every click so a skill that changed on disk is judged on its current state
   * rather than whatever was loaded at mount.
   */
  const handleStartRun = useCallback(
    async (acknowledgeWarnings: boolean) => {
      // P0-01 (R2): never run preflight or startRun while the desktop first-run trust gate
      // is loading/downloading/unconfirmed; keyboard shortcuts also stay disabled below.
      if (desktopOnboardingBlocked) return;
      if (graph === null) return;
      // Starting a run is a draft action; a read-only history replay must not launch one.
      if (viewingSnapshotRef.current) return;
      // Capture the draft generation and graph id before any await: entering the local new
      // draft (or switching workflows) while skills/accounts/startRun are in flight must stop
      // this handler from posting to "latest" or writing old-graph run state.
      const scope = captureDraftScope();
      if (scope === null) return;
      const { graphId } = scope;
      // Ten clicks on 运行 used to start seven runs, one of them still queued: the button
      // never disabled and `starting` is state, so every click in the same frame passed.
      // The ref stops overlapping starts; the cooldown also swallows a burst of clicks that
      // arrives after a fast run has already finished and re-enabled the button.
      if (startingRef.current) return;
      if (Date.now() - lastStartAtRef.current < 1500) return;
      // Held for the whole check too, not just the start: two clicks arriving while the
      // skill refresh is in flight would otherwise both pass the guard above and start two
      // runs, since `starting` only flips after the check returns.
      startingRef.current = true;
      setPreflightError(null);
      try {
        let latestSkills = skills;
        let skillsUnavailable = false;
        const refreshed = await refreshSkills();
        if (!isDraftScopeCurrent(scope)) return;
        if (refreshed !== null) {
          if (refreshed.skillsUnavailable) skillsUnavailable = true;
          else latestSkills = refreshed.skills;
        }
        // Named accounts + env rows drive the 3A environment confirmation (Issue #47). A
        // failed read must not block a run that would otherwise pass: on error we fall back
        // to "no extra metadata" and the legacy browser-profile hints stay in force.
        let accounts: BrowserAccountEnvironment[] = [];
        let variables: EnvironmentVariableMeta[] = [];
        try {
          const [accountPage, envPage] = await Promise.all([
            listBrowserAccounts(),
            listEnvironmentVariables(),
          ]);
          accounts = accountPage.accounts;
          variables = envPage.variables;
        } catch {
          accounts = [];
          variables = [];
        }
        if (!isDraftScopeCurrent(scope)) return;
        // Issue #57: the egress snapshot feeds the pre-run check's proxy findings; absent means
        // the check adds no proxy items at all.
        const proxy = proxyFactsRef.current;
        const modelSource = runModelPreflightSourceRef.current;
        const modelPreflight =
          modelSource === null
            ? null
            : buildRunModelPreflightInput({ source: modelSource, graph, skills: latestSkills });
        const report = evaluatePreflight({
          graph,
          settings,
          skills: latestSkills,
          skillsUnavailable,
          browserProfiles,
          ...(blackboard === null ? {} : { blackboard }),
          ...(accounts.length === 0 ? {} : { accounts: accounts.map(toPreflightAccount) }),
          ...(proxy === undefined ? {} : { proxy }),
          ...(modelPreflight === null
            ? {}
            : {
                modelCatalog: modelPreflight.modelCatalog,
                modelReadySet: modelPreflight.modelReadySet,
              }),
        });
        const envModel = buildAccountPreflight({ report, graph, accounts, variables });
        const hasAccountFindings =
          envModel.groups.length > 0 ||
          envModel.envIssues.length > 0 ||
          envModel.loginIssues.length > 0;
        const nonAccountBlocks = report.blocks.filter((item) => !isAccountAmbiguousBlock(item));
        // A hard, non-account block (structure / type / model / skill) still belongs in the
        // generic dialog: choosing an account cannot resolve it, so let the operator fix it
        // first and meet the account question on the next run.
        if (nonAccountBlocks.length > 0) {
          setAccountPreflight(null);
          setPreflight(report);
          return;
        }
        if (hasAccountFindings) {
          setPreflight(null);
          setAccountPreflight(envModel);
          return;
        }
        if (report.suggestions.length > 0 && !acknowledgeWarnings) {
          setPreflight(report);
          return;
        }

        const trialScope = buildTrialScope(trialState);
        if (trialState.mode === 'selected' && trialState.itemKeys.length === 0) {
          setToast('请先手选要试跑的条目');
          return;
        }
        lastStartAtRef.current = Date.now();
        setStarting(true);
        setShellError(null);
        try {
          const started = await startRun({
            ...(acknowledgeWarnings ? { acknowledgeWarnings: true } : {}),
            ...(trialScope === undefined ? {} : { trialScope }),
            ...(trialScope === undefined || Object.keys(frozenLists).length === 0
              ? {}
              : { frozenLists }),
            graphId,
          });
          if (!isDraftScopeCurrent(scope)) return;
          if (trialScope !== undefined) {
            setTrialRunIds((current) => new Set(current).add(started.runId));
          }
          setPreflight(null);
          setAccountPreflight(null);
          setSelectedRunId(started.runId);
          const page = await listRuns({ graphId });
          if (!isDraftScopeCurrent(scope)) return;
          setRuns(page.runs);
        } catch (cause) {
          if (!isDraftScopeCurrent(scope)) return;
          if (handleRunPreflightFailure(cause)) return;
          reportError(cause);
        } finally {
          setStarting(false);
        }
      } finally {
        startingRef.current = false;
      }
    },
    [
      blackboard,
      browserProfiles,
      captureDraftScope,
      desktopOnboardingBlocked,
      frozenLists,
      graph,
      handleRunPreflightFailure,
      isDraftScopeCurrent,
      refreshSkills,
      reportError,
      settings,
      skills,
      trialState,
    ],
  );

  /** Close the 3A environment dialog without starting. */
  const handleAccountPreflightCancel = useCallback(() => {
    setAccountPreflight(null);
  }, []);

  /** Jump from the environment dialog to the matching settings-centre row. */
  const handleAccountPreflightSettings = useCallback(
    (target: PreflightSettingsTarget) => {
      setAccountPreflight(null);
      openSettings(target.section, target.profileKey);
    },
    [openSettings],
  );

  /**
   * Confirm the 3A environment choices and start the run.
   *
   * Choices marked 「同时保存为本工作流的默认账号」 are written back to the draft as the step's
   * `config.browserProfileKey` (the durable default). Unchecked choices apply to this run only:
   * they ride on `StartRunRequest.accountSelections` and are folded into the run's frozen
   * snapshot, so the draft is never touched. `planAccountSelections` splits the two.
   */
  const handleAccountPreflightConfirm = useCallback(
    async (selections: AccountSelection[]) => {
      if (startingRef.current) return;
      const scope = captureDraftScope();
      if (scope === null) return;
      const { graphId } = scope;
      const currentGraph = workbenchRef.current.graph;
      if (currentGraph === null) return;
      if (Date.now() - lastStartAtRef.current < 1500) return;
      startingRef.current = true;
      try {
        const { mutations, overrides } = planAccountSelections(currentGraph, selections);
        if (mutations.length > 0) {
          // P2-4: persist a pending drag before this write; commit below must not drop it.
          await flushPendingPositions();
          if (!isDraftScopeCurrent(scope)) return;
          const result = await mutateWorkbench({
            mutations,
            baseRevision: previewRevisionRef.current,
            label: '确认运行的网站账号',
            graphId,
          });
          if (!isDraftScopeCurrent(scope)) return;
          await commitAppliedBatchRef.current(result, undefined, { flushPending: false });
          if (!isDraftScopeCurrent(scope)) return;
        }
        setAccountPreflight(null);
        lastStartAtRef.current = Date.now();
        setStarting(true);
        setShellError(null);
        const trialScope = buildTrialScope(trialState);
        try {
          const started = await startRun({
            acknowledgeWarnings: true,
            ...(trialScope === undefined ? {} : { trialScope }),
            ...(trialScope === undefined || Object.keys(frozenLists).length === 0
              ? {}
              : { frozenLists }),
            ...(Object.keys(overrides).length === 0 ? {} : { accountSelections: overrides }),
            graphId,
          });
          if (!isDraftScopeCurrent(scope)) return;
          if (trialScope !== undefined) {
            setTrialRunIds((current) => new Set(current).add(started.runId));
          }
          setPreflight(null);
          setSelectedRunId(started.runId);
          const page = await listRuns({ graphId });
          if (!isDraftScopeCurrent(scope)) return;
          setRuns(page.runs);
        } catch (cause) {
          if (!isDraftScopeCurrent(scope)) return;
          if (handleRunPreflightFailure(cause)) {
            setAccountPreflight(null);
            return;
          }
          reportError(cause);
        } finally {
          setStarting(false);
        }
      } catch (cause) {
        if (!isDraftScopeCurrent(scope)) return;
        reportError(cause);
      } finally {
        startingRef.current = false;
      }
    },
    [
      captureDraftScope,
      flushPendingPositions,
      frozenLists,
      handleRunPreflightFailure,
      isDraftScopeCurrent,
      reportError,
      trialState,
    ],
  );

  /**
   * Confirm the model replacement choices from the S3A preflight dialog.
   *
   * Unchecked (the default) writes `modelOverrides` onto this one `POST /api/runs` and never
   * touches the draft. Checked writes a batched `updateStep` per affected step first (so the
   * change lands in the undo stack), clears the overrides and starts with the saved models.
   */
  const handleConfirmModelReplacements = useCallback(
    async (decision: ModelReplacementDecision) => {
      if (startingRef.current) return;
      const scope = captureDraftScope();
      if (scope === null) return;
      const currentGraph = workbenchRef.current.graph;
      if (currentGraph === null) return;
      const { graphId } = scope;
      const plan = planModelReplacements({
        graph: currentGraph,
        steps: decision.steps,
        selectedModelIds: decision.selectedModelIds,
        saveAsDefault: decision.saveAsDefault,
      });
      if (!plan.ok) {
        setToast(plan.message ?? '模型替换方案无效，请重新选择');
        return;
      }
      startingRef.current = true;
      setPreflightError(null);
      try {
        if (decision.saveAsDefault && plan.mutations.length > 0) {
          // P2-4: converge a pending drag before this write so commit does not discard it.
          await flushPendingPositions();
          if (!isDraftScopeCurrent(scope)) return;
          const result = await mutateWorkbench({
            mutations: plan.mutations,
            baseRevision: previewRevisionRef.current,
            label: '替换运行模型',
            graphId,
          });
          if (!isDraftScopeCurrent(scope)) return;
          await commitAppliedBatchRef.current(result, undefined, { flushPending: false });
          if (!isDraftScopeCurrent(scope)) return;
        }
        lastStartAtRef.current = Date.now();
        setStarting(true);
        setShellError(null);
        const trialScope = buildTrialScope(trialState);
        try {
          const started = await startRun({
            acknowledgeWarnings: true,
            ...(trialScope === undefined ? {} : { trialScope }),
            ...(trialScope === undefined || Object.keys(frozenLists).length === 0
              ? {}
              : { frozenLists }),
            ...(decision.saveAsDefault || Object.keys(plan.overrides).length === 0
              ? {}
              : { modelOverrides: plan.overrides }),
            graphId,
          });
          if (!isDraftScopeCurrent(scope)) return;
          if (trialScope !== undefined) {
            setTrialRunIds((current) => new Set(current).add(started.runId));
          }
          setPreflight(null);
          setAccountPreflight(null);
          setSelectedRunId(started.runId);
          const page = await listRuns({ graphId });
          if (!isDraftScopeCurrent(scope)) return;
          setRuns(page.runs);
          setRunHistory(page.runs);
        } catch (cause) {
          if (!isDraftScopeCurrent(scope)) return;
          if (handleRunPreflightFailure(cause)) return;
          if (cause instanceof ApiRequestError && cause.status === 422) {
            // A replacement model can be disabled after the dialog opened. Refresh the list
            // and rebuild the check so the stale alternative disappears, and show the
            // server's Chinese reason in the dialog instead of leaving it stuck.
            setPreflightError(modelRejectedMessage(cause));
            await reloadModelCatalog();
            if (!isDraftScopeCurrent(scope)) return;
            const freshGraph = workbenchRef.current.graph;
            if (freshGraph !== null) {
              const source = runModelPreflightSourceRef.current;
              const modelPreflight =
                source === null
                  ? null
                  : buildRunModelPreflightInput({ source, graph: freshGraph, skills });
              const proxy = proxyFactsRef.current;
              const report = evaluatePreflight({
                graph: freshGraph,
                settings,
                skills,
                skillsUnavailable: false,
                browserProfiles,
                ...(blackboard === null ? {} : { blackboard }),
                ...(proxy === undefined ? {} : { proxy }),
                ...(modelPreflight === null
                  ? {}
                  : {
                      modelCatalog: modelPreflight.modelCatalog,
                      modelReadySet: modelPreflight.modelReadySet,
                    }),
              });
              setPreflight((current) =>
                report.blocks.length === 0 && report.suggestions.length === 0
                  ? current
                  : report,
              );
            }
            return;
          }
          reportError(cause);
        } finally {
          setStarting(false);
        }
      } catch (cause) {
        if (!isDraftScopeCurrent(scope)) return;
        reportError(cause);
      } finally {
        startingRef.current = false;
      }
    },
    [
      blackboard,
      browserProfiles,
      captureDraftScope,
      flushPendingPositions,
      frozenLists,
      handleRunPreflightFailure,
      isDraftScopeCurrent,
      reloadModelCatalog,
      reportError,
      settings,
      skills,
      trialState,
    ],
  );

  /**
   * Replay a run's entry inputs into a fresh run without rewriting history.
   *
   * Only inputs that still belong to an *entry* artifact in the current graph are reusable:
   * a workflow edited since the old run may have promoted an artifact to an intermediate one
   * (so its input means nothing now) or removed it entirely. Those dropped inputs are counted
   * and the operator is told, rather than silently starting a run with a partial seed.
   */
  const handleReplay = useCallback(async () => {
    if (run === null || graph === null) return;
    // A read-only history replay is not a place to start a fresh run from.
    if (viewingSnapshotRef.current) return;
    const scope = captureDraftScope();
    if (scope === null) return;
    const { graphId } = scope;
    // Reentrancy guard: `starting` is state and flips a frame late, so a burst of clicks on
    // 「用这次的输入再跑一遍」 would each slip past it and fire several `startRun` calls. The
    // ref holds the lock across the whole async start (F6).
    if (startingRef.current) return;
    startingRef.current = true;
    try {
      // Entry artifacts are the ones nothing produces: an artifact with no `step_to_artifact`
      // incoming edge. Same derivation the server uses when no `startNodeIds` are named.
      const entryIds = new Set(
        graph.nodes
          .filter((node) => node.nodeType === 'artifact')
          .filter(
            (node) =>
              !graph.edges.some(
                (edge) => edge.target === node.id && edge.direction === 'step_to_artifact',
              ),
          )
          .map((node) => node.id),
      );
      const entryInputs: Record<string, SourceInput> = {};
      let ignored = 0;
      for (const node of run.nodes) {
        if (node.entrySourceInput === undefined) continue;
        if (entryIds.has(node.nodeId)) entryInputs[node.nodeId] = node.entrySourceInput;
        else ignored += 1;
      }
      if (Object.keys(entryInputs).length === 0) {
        setToast('这次运行没有可复用的入口输入');
        return;
      }
      setStarting(true);
      setShellError(null);
      try {
        const started = await startRun({ graphId, entryInputs });
        if (!isDraftScopeCurrent(scope)) return;
        setSelectedRunId(started.runId);
        const page = await listRuns({ graphId });
        if (!isDraftScopeCurrent(scope)) return;
        setRuns(page.runs);
        if (ignored > 0) {
          setToast('部分历史输入因流程已调整未带入，已按当前流程启动新运行');
        }
      } catch (cause) {
        if (!isDraftScopeCurrent(scope)) return;
        if (handleRunPreflightFailure(cause)) return;
        reportError(cause);
      } finally {
        setStarting(false);
      }
    } finally {
      startingRef.current = false;
    }
  }, [
    captureDraftScope,
    graph,
    handleRunPreflightFailure,
    isDraftScopeCurrent,
    reportError,
    run,
  ]);

  /** Run the action a pre-flight item offers: locate on canvas, open settings, or retry skills. */
  const handlePreflightAction = useCallback(
    (_item: PreflightItem, action: PreflightAction) => {
      setPreflightError(null);
      // Issue #89: MCP availability → the MCP settings section; a destructive drift block locates
      // the step drawer (the AI re-adapt path passes its own `onAdaptMcpStep` callback).
      if (action.kind === 'open-mcp') {
        setPreflight(null);
        openSettings('mcp', undefined, action.serverId);
        return;
      }
      if (action.kind === 'adapt-mcp-step') {
        setPreflight(null);
        setSelectedNodeId(action.nodeId);
        setDrawerTab('settings');
        setDrawerTabNonce((value) => value + 1);
        return;
      }
      if (action.kind === 'focus') {
        setPreflight(null);
        focusNonceRef.current += 1;
        setFocusRequest({
          ...(action.nodeId === undefined ? {} : { nodeId: action.nodeId }),
          edgeIds: action.edgeIds,
          nonce: focusNonceRef.current,
        });
        return;
      }
      if (action.kind === 'open-models') {
        setPreflight(null);
        openSettings('models');
        return;
      }
      if (action.kind === 'open-accounts') {
        setPreflight(null);
        openSettings('accounts', action.profileKey);
        return;
      }
      if (action.kind === 'open-proxy') {
        setPreflight(null);
        openSettings('proxy');
        return;
      }
      // `retry-skills`: re-read the list and judge the draft again. A clean report closes
      // the dialog; anything still outstanding stays on screen.
      void (async () => {
        if (graph === null) return;
        const scope = captureDraftScope();
        if (scope === null) return;
        let latestSkills = skills;
        let skillsUnavailable = false;
        const refreshed = await refreshSkills();
        if (!isDraftScopeCurrent(scope)) return;
        if (refreshed !== null) {
          if (refreshed.skillsUnavailable) skillsUnavailable = true;
          else latestSkills = refreshed.skills;
        }
        const proxy = proxyFactsRef.current;
        const modelSource = runModelPreflightSourceRef.current;
        const modelPreflight =
          modelSource === null
            ? null
            : buildRunModelPreflightInput({ source: modelSource, graph, skills: latestSkills });
        const next = evaluatePreflight({
          graph,
          settings,
          skills: latestSkills,
          skillsUnavailable,
          browserProfiles,
          ...(blackboard === null ? {} : { blackboard }),
          ...(proxy === undefined ? {} : { proxy }),
          ...(modelPreflight === null
            ? {}
            : {
                modelCatalog: modelPreflight.modelCatalog,
                modelReadySet: modelPreflight.modelReadySet,
              }),
        });
        if (!isDraftScopeCurrent(scope)) return;
        setPreflight(next.blocks.length === 0 && next.suggestions.length === 0 ? null : next);
      })();
    },
    [
      blackboard,
      browserProfiles,
      captureDraftScope,
      graph,
      isDraftScopeCurrent,
      openSettings,
      refreshSkills,
      settings,
      skills,
    ],
  );

  /**
   * 「前往补齐」: close the pre-flight dialog, expand the rail and pulse the first missing row.
   *
   * The missing target's identity rides in the suggestion id (`suggest:shared:param:<key>` /
   * `suggest:shared:asset:<slotId>`); we hand its bare key/slotId to the rail, which scrolls
   * to and outlines the matching card for three seconds.
   */
  const handlePreflightGoFill = useCallback(() => {
    setPreflightError(null);
    const first = preflight?.suggestions.find((item) => item.id.startsWith('suggest:shared:'));
    setPreflight(null);
    setRailOpen(true);
    if (first === undefined) return;
    let target: string | undefined;
    if (first.id.startsWith('suggest:shared:param:')) {
      target = first.id.slice('suggest:shared:param:'.length);
    } else if (first.id.startsWith('suggest:shared:asset:')) {
      target = first.id.slice('suggest:shared:asset:'.length);
    }
    if (target === undefined || target === '') return;
    railHighlightNonceRef.current += 1;
    setRailHighlight({ key: target, nonce: railHighlightNonceRef.current });
  }, [preflight]);

  const handlePositionsChange = useCallback(
    (positions: CanvasPositions) => {
      if (viewingSnapshotRef.current) return;
      if (!hasValidGraphId()) return;
      const scope = captureDraftScope();
      if (scope === null) return;
      // P2-7: an auto-tidy owns the layout until it settles; ignore the Canvas's initial
      // reports (including the post-mount `autoRelax`) rather than start a redundant PUT.
      if (autoTidyingRef.current) return;
      // P2-7: immediately after an auto-tidy, swallow an unchanged `autoRelax` report. A real
      // drag (different coordinates) falls through to the normal debounce below.
      if (autoRelaxGuardRef.current) {
        autoRelaxGuardRef.current = false;
        if (positionsUnchanged(positions, workbenchRef.current.positions)) return;
      }
      const pauseExternalSync = pauseMigrationDraftForExternalSync(scope);
      draftEditEpochRef.current += 1;
      // Issue #120 §2: while a preview or #82 hold is active, layout edits stay in memory.
      // Never touch workbench positions, never start the 500ms debounce, never PUT.
      if (previewActiveRef.current) {
        if (previewLayoutRef.current !== null) {
          const layout = previewLayoutRef.current;
          updatePreviewLayout({ ...layout, positions, layoutDirty: true });
        } else if (layoutHoldRef.current !== null) {
          updateLayoutHold({ ...layoutHoldRef.current, heldPositions: positions });
        } else {
          // Opening window (P1-1): keep the drag visible in local memory but never arm the
          // debounce or touch the server; the preview will base its layout on the flushed
          // snapshot when it is ready.
          workbench.setPositions(positions);
        }
        return;
      }
      workbench.setPositions(positions);
      // R1 P1-1 / R3 P1-2: while an external draft update owns this dirty draft, keep the
      // local drag in memory but do not arm a write against the now-stale server revision.
      if (pauseExternalSync || isMigrationDraftWritePaused(scope)) return;
      // Standards P1-1: bind the delayed writer to the graph+epoch+write generation active
      // when the drag happened; switching graph or discarding the queue makes it a no-op.
      const entry = {
        positions,
        scope,
        generation: draftWriteGenerationRef.current,
      };
      pendingPositionsRef.current = entry;
      if (positionsTimer.current !== null) clearTimeout(positionsTimer.current);
      positionsTimer.current = setTimeout(() => {
        positionsTimer.current = null;
        if (pendingPositionsRef.current !== entry) return;
        pendingPositionsRef.current = null;
        void flushPositions(entry.positions, entry.scope, entry.generation);
      }, POSITIONS_DEBOUNCE_MS);
    },
    [
      captureDraftScope,
      flushPositions,
      hasValidGraphId,
      isMigrationDraftWritePaused,
      pauseMigrationDraftForExternalSync,
      updateLayoutHold,
      updatePreviewLayout,
      workbench,
    ],
  );

  /*
   * Flush the debounced draft writes when the page is hidden or torn down (Issue #52 §2).
   *
   * The debounce exists to coalesce keystrokes/drag frames, but a refresh, tab close or app
   * switch inside that window would otherwise drop the edit entirely. Firing the existing
   * flush immediately narrows the window to the time it takes the request to leave; the
   * IndexedDB draft in the review modals covers the remaining gap for unsaved rewrites.
   */
  useEffect(() => {
    const flushPending = (): void => {
      if (!hasValidGraphId()) return;
      if (blackboardTimer.current !== null) {
        clearTimeout(blackboardTimer.current);
        blackboardTimer.current = null;
      }
      const pendingBlackboard = pendingBlackboardRef.current;
      pendingBlackboardRef.current = null;
      if (pendingBlackboard !== null) {
        persistSharedSettings(
          pendingBlackboard.next,
          '编辑共享设定',
          pendingBlackboard.scope,
          pendingBlackboard.generation,
        );
      }
      if (positionsTimer.current !== null) {
        clearTimeout(positionsTimer.current);
        positionsTimer.current = null;
      }
      const pendingPositions = pendingPositionsRef.current;
      pendingPositionsRef.current = null;
      if (pendingPositions !== null) {
        void flushPositions(
          pendingPositions.positions,
          pendingPositions.scope,
          pendingPositions.generation,
        );
      }
    };
    const onVisibility = (): void => {
      if (document.visibilityState === 'hidden') flushPending();
    };
    window.addEventListener('beforeunload', flushPending);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('beforeunload', flushPending);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [flushPositions, persistSharedSettings, hasValidGraphId]);

  /**
   * Persist a manual tidy as one undoable step (Issue #120 §3/§6).
   *
   * Clears any in-flight drag debounce first, skips empty/one-node/no-op layouts (so they
   * never pollute the undo stack), then saves with `pushUndo:true` and adopts the new
   * revision locally. WP3 adds the selection branch on top of this same helper.
   */
  const commitTidyPositions = useCallback(
    async (next: CanvasPositions): Promise<boolean> => {
      const scope = captureDraftScope();
      if (scope === null) return false;
      // P2-1: converge an in-flight drag flush before we pushUndo, so a stale PUT cannot race
      // this tidy into a 409. This also satisfies P2-2: a no-op/single-node tidy must not
      // swallow a pending drag — flushing first persists it instead of dropping the timer.
      await flushPendingPositions();
      if (!isDraftScopeCurrent(scope)) return false;
      const wb = workbenchRef.current;
      const graph = wb.graph;
      const blackboard = wb.blackboard;
      if (graph === null || blackboard === null) return false;
      if (graph.nodes.length <= 1) return false;
      if (!tidyMovedEnough(next, wb.positions, graph.nodes.map((node) => node.id))) {
        return false;
      }
      try {
        const saved = await saveWorkbench({
          graph,
          blackboard,
          positions: next,
          baseRevision: previewRevisionRef.current,
          pushUndo: true,
          graphId: scope.graphId,
        });
        if (!isDraftScopeCurrent(scope)) return false;
        previewRevisionRef.current = saved.revision;
        wb.replace(graph, blackboard, true, saved.canRedo, next);
        dispatch({
          type: 'reset',
          revision: saved.revision,
          canUndo: true,
          canRedo: saved.canRedo,
        });
        return true;
      } catch (cause) {
        if (!isDraftScopeCurrent(scope)) return false;
        if (cause instanceof ApiRequestError && cause.status === 409) {
          await reloadAfterConflict();
          return false;
        }
        reportError(cause);
        return false;
      }
    },
    [captureDraftScope, flushPendingPositions, isDraftScopeCurrent, reloadAfterConflict, reportError],
  );

  const handleTidy = useCallback(async () => {
    // `tidyingRef` is the synchronous re-entry lock: the state `tidying` disables the buttons
    // but a burst of clicks/shortcut can arrive before React re-renders. Issue #120 §5.
    if (tidyingRef.current) return;
    if (viewingSnapshotRef.current || newDraftRef.current) return;
    if (graph === null || graph.nodes.length === 0) return;
    // P1-1: while a preview is opening (status previewing, or the synchronous opening marker
    // is set — a layout flush inside `beginPreviewHold` resets the machine to idle) or applying,
    // a tidy must not run: there is no settled snapshot to tidy and a direct tidy would race
    // the open preview and persist to the server.
    if (previewRef.current.status !== 'idle' || previewOpeningRef.current) return;
    const scope = captureDraftScope();
    if (scope === null) return;
    tidyingRef.current = true;
    setTidying(true);
    setShellError(null);
    const selectedIds = selectedNodeIdsRef.current;
    const selectionIds = selectedIds.length >= 2 ? [...new Set(selectedIds)] : undefined;
    try {
      // ELK lays out the *whole* graph, so overlaps are relaxed after it, not before: the
      // relaxation pass exists for cards whose real height exceeds the box ELK was given.
      const nodeSizes = resolveNodeSizes(
        graph.nodes,
        measuredNodeSizes.current,
        sizeRuntimesFor(graph),
      );
      // #82 single-step hold: tidy only the in-memory hold; apply merges it into the same
      // undo row, discard restores the snapshot.
      if (layoutHoldRef.current !== null) {
        const hold = layoutHoldRef.current;
        const laid =
          selectionIds === undefined
            ? relaxOverlaps(await layoutGraph(graph, { nodeSizes }), { nodeSizes })
            : await layoutSelection({
                graph,
                selectedNodeIds: selectionIds,
                positions: hold.heldPositions,
                nodeSizes,
              });
        if (!isDraftScopeCurrent(scope)) return;
        const currentHold = layoutHoldRef.current;
        // P2-12: if the hold was released while the layout was computing (e.g. the #82
        // drawer closed), there is nothing to update — bail before any viewport/toast/animation
        // side effect fires against a preview the operator already left.
        if (currentHold === null) return;
        updateLayoutHold({ ...currentHold, heldPositions: laid });
        if (selectionIds === undefined) {
          setFitViewKey((value) => value + 1);
        } else {
          focusPositionsBounds(laid, selectionIds, nodeSizes);
          setToast('已整理所选节点');
        }
        bumpLayoutAnimation();
        return;
      }
      // Pending proposal preview: tidy the composite result graph in memory only. No save,
      // no undo entry; a subsequent apply reuses these exact coordinates.
      const currentPreview = previewRef.current.preview;
      if (currentPreview !== null) {
        // P1-2: capture the generation this tidy runs under; a discard/apply/undo during the
        // awaits bumps it and voids this result.
        const tidyGeneration = previewTidyGenerationRef.current;
        let layout = previewLayoutRef.current;
        if (layout === null) {
          const basePositions = cloneCanvasPositions(workbenchRef.current.positions);
          const baseViewport: PreviewViewport =
            canvasRef.current?.getViewport() ?? { ...lastViewportRef.current };
          layout = await initPreviewLayout({
            graph,
            mutations: currentPreview.mutations,
            basePositions,
            baseViewport,
            nodeSizes,
          });
          if (!isDraftScopeCurrent(scope)) return;
          // P2-1: the preview may have been discarded or superseded during the awaited layout
          // init. `handleDiscardPreview` bumps the generation and clears the layout, so landing
          // it unconditionally would resurrect a stale preview. Same guard as the tidy result
          // below, checked before the very first write of this branch.
          const afterInit = previewRef.current;
          if (
            previewTidyGenerationRef.current !== tidyGeneration ||
            afterInit.status !== 'idle' ||
            afterInit.preview === null ||
            previewLayoutRef.current !== null
          ) {
            return;
          }
          updatePreviewLayout(layout);
        }
        // P2-7: only count selection ids that still exist in the result graph, so a selection
        // whose members the proposal deleted does not read as 「整理所选」 but move the whole graph.
        const removed = new Set(currentPreview.diff.removedNodeIds);
        const resultIds = new Set(
          graph.nodes.filter((node) => !removed.has(node.id)).map((node) => node.id),
        );
        for (const node of currentPreview.diff.addedNodes) resultIds.add(node.id);
        const previewSelection =
          selectionIds === undefined
            ? undefined
            : selectionIds.filter((id) => resultIds.has(id));
        const effectiveSelection =
          previewSelection !== undefined && previewSelection.length >= 2
            ? previewSelection
            : undefined;
        const tidied = await tidyPreviewLayout({
          layout,
          graph,
          mutations: currentPreview.mutations,
          nodeSizes,
          ...(effectiveSelection === undefined ? {} : { selectedNodeIds: effectiveSelection }),
        });
        if (!isDraftScopeCurrent(scope)) return;
        // Stale tidy guard: the preview may have been applied, discarded, undone, superseded
        // or replaced while ELK ran. Only land the result on the exact layout it started from.
        const after = previewRef.current;
        if (
          previewTidyGenerationRef.current !== tidyGeneration ||
          after.status !== 'idle' ||
          after.preview === null ||
          previewLayoutRef.current !== layout
        ) {
          return;
        }
        updatePreviewLayout(tidied);
        if (effectiveSelection === undefined) {
          setFitViewKey((value) => value + 1);
        } else {
          focusPositionsBounds(tidied.positions, effectiveSelection, nodeSizes);
          setToast('已整理所选节点');
        }
        bumpLayoutAnimation();
        return;
      }
      const laid =
        selectionIds === undefined
          ? relaxOverlaps(await layoutGraph(graph, { nodeSizes }), { nodeSizes })
          : await layoutSelection({
              graph,
              selectedNodeIds: selectionIds,
              positions: positionsForGraphNodes(workbenchRef.current.positions, graph),
              nodeSizes,
            });
      if (!isDraftScopeCurrent(scope)) return;
      const changed = await commitTidyPositions(laid);
      if (!isDraftScopeCurrent(scope)) return;
      // The whole point of Tidy Up is to see the new layout; without this the cards that
      // moved right simply leave the viewport (selection focuses its own bbox instead).
      if (selectionIds === undefined) {
        setFitViewKey((value) => value + 1);
      } else {
        focusPositionsBounds(laid, selectionIds, nodeSizes);
        if (changed) setToast('已整理所选节点');
      }
      if (changed) bumpLayoutAnimation();
    } catch (cause) {
      if (!isDraftScopeCurrent(scope)) return;
      reportError(cause);
    } finally {
      tidyingRef.current = false;
      setTidying(false);
    }
  }, [
    bumpLayoutAnimation,
    captureDraftScope,
    commitTidyPositions,
    focusPositionsBounds,
    graph,
    isDraftScopeCurrent,
    reportError,
    sizeRuntimesFor,
    updateLayoutHold,
    updatePreviewLayout,
  ]);

  /**
   * Issue #120 §4: first-screen / import auto tidy.
   *
   * When a freshly loaded draft has any node without valid coordinates (AI build from zero,
   * or an import without positions), lay out the whole graph, persist it as a non-undo save,
   * and adopt the result. A draft that already carries every coordinate is returned as-is.
   */
  const autoTidyMissingPositions = useCallback(
    async (
      state: WorkbenchState,
      scope: DraftScope,
      guard?: () => boolean,
    ): Promise<WorkbenchState | null> => {
      const canApply = (): boolean =>
        isDraftScopeCurrent(scope) && (guard === undefined || guard());
      const targetGraph = state.graph;
      if (targetGraph.nodes.length === 0) return state;
      const missing = targetGraph.nodes.some(
        (node) => !isValidCanvasPoint(state.positions[node.id]),
      );
      if (!missing) return state;
      try {
        const nodeSizes = resolveNodeSizes(
          targetGraph.nodes,
          measuredNodeSizes.current,
          sizeRuntimesFor(targetGraph),
        );
        const laid = relaxOverlaps(await layoutGraph(targetGraph, { nodeSizes }), { nodeSizes });
        if (!canApply()) return null;
        const saved = await saveWorkbench({
          graph: targetGraph,
          blackboard: state.blackboard,
          positions: laid,
          baseRevision: state.revision,
          pushUndo: false,
          graphId: scope.graphId,
        });
        if (!canApply()) return null;
        previewRevisionRef.current = saved.revision;
        workbenchRef.current.replace(
          targetGraph,
          state.blackboard,
          state.canUndo,
          saved.canRedo,
          laid,
        );
        // A freshly built/imported graph just moved from the fallback grid into its real
        // layout: animate it in and leave a restrained hint (Issue #120 §5).
        bumpLayoutAnimation();
        setToast('已自动整理画布布局');
        return {
          ...state,
          positions: laid,
          revision: saved.revision,
          canRedo: saved.canRedo,
        };
      } catch {
        if (!canApply()) return null;
        // Best-effort: keep the loaded draft usable even if the layout write failed.
        return state;
      }
    },
    [bumpLayoutAnimation, isDraftScopeCurrent, sizeRuntimesFor],
  );

  const withNode = useCallback(
    async (nodeId: string, action: (targetRunId: string, targetNodeId: string) => Promise<void>) => {
      if (runId === null) return;
      setShellError(null);
      try {
        await action(runId, nodeId);
      } catch (cause) {
        reportError(cause);
      }
    },
    [runId, reportError],
  );

  const sendDecision = useCallback(
    async (submission: ApprovalSubmission) => {
      // Issue #170: a history snapshot is inspect-only. Refuse to post any decision even if a
      // stale live control (card / modal) somehow fires while the snapshot is on screen.
      if (viewingSnapshotRef.current) return;
      if (runId === null) return;
      setDecisionPending(true);
      setDecisionError(null);
      try {
        await submitApproval({
          runId,
          nodeId: submission.nodeId,
          attempt: submission.attempt,
          decision: submission.decision,
          actorId: ACTOR_ID,
          idempotencyKey: submission.idempotencyKey,
          ...(submission.selectedBranchNodeId === undefined
            ? {}
            : { selectedBranchNodeId: submission.selectedBranchNodeId }),
          ...(submission.revisionInstruction === undefined
            ? {}
            : { revisionInstruction: submission.revisionInstruction }),
        });
        // The decision changes the run's own view — the checkpoint stops waiting, the
        // rejected candidate gains its pruned reason — so the cards must re-read it. Without
        // this the card kept saying "待拍板" for a decision the server had already applied.
        refreshRun();
      } catch (cause) {
        setDecisionError(messageOf(cause));
      } finally {
        setDecisionPending(false);
      }
    },
    [runId, refreshRun],
  );

  const handleCardDecision = useCallback(
    (nodeId: string, decision: ApprovalDecision, options: DecisionOptions) => {
      // Issue #170: never act on a card while a read-only history snapshot is shown.
      if (viewingSnapshotRef.current) return;
      const attempt = run?.nodes.find((node) => node.nodeId === nodeId)?.attempt ?? 0;
      // Approval releases the node to its downstream consumer, so it must not overtake a
      // manual version still being written for that same node.
      const pending = pendingWrites.current[nodeId];
      void (async () => {
        if (pending !== undefined) await pending;
        await sendDecision({
          nodeId,
          attempt,
          decision,
          idempotencyKey: options.idempotencyKey,
          ...(options.selectedBranchNodeId === undefined
            ? {}
            : { selectedBranchNodeId: options.selectedBranchNodeId }),
          ...(options.revisionInstruction === undefined
            ? {}
            : { revisionInstruction: options.revisionInstruction }),
        });
      })();
    },
    [run, sendDecision],
  );

  const handleConnectEdge = useCallback(
    (source: string, target: string, slot: string, fanout: 'element' | 'whole') => {
      // The canvas already refused an incompatible drop, so this is the accepted path: it
      // lands straight through the server, which is the only authority on the edge id and on
      // whether the slot is still free. No preview sheet — a drawn connection is a
      // structural gesture, not an AI proposal.
      //
      // A per-item drop (list -> single) carries its `element` intent, or the server would
      // store a `whole` edge that then fails the strict cardinality check on the next render.
      void applyMutationsDirect(
        [
          {
            kind: 'connect',
            edge: { source, target, slot, ...(fanout === 'element' ? { fanout: 'element' as const } : {}) },
          },
        ],
        '连接节点',
      );
    },
    [applyMutationsDirect],
  );

  /**
   * A drag off a card onto empty canvas: build the opposite card and wire it.
   *
   * The add and the connect go in one batch because either alone leaves an illegal graph —
   * a step with no upstream, or an edge to a node the server has never seen — and the batch
   * is validated as a whole.
   *
   * The drop point is held in a ref rather than written now: no node exists until the
   * batch lands, so recording a position up front would leave a stray entry behind if the
   * write is refused. `commitAppliedBatch` writes it once the graph actually contains the
   * node, which is the first moment a position can mean anything.
   */
  const handleCreateNodeFromDrop = useCallback(
    (
      sourceNodeId: string,
      direction: NodeCreationDirection,
      dropPosition: { x: number; y: number },
      choice: NodeCreationChoice,
    ) => {
      const current = workbench.graph;
      if (current === null) return;
      const newId =
        direction === 'artifact_to_step'
          ? `step-${crypto.randomUUID()}`
          : `artifact-${crypto.randomUUID()}`;
      let mutations: GraphMutation[];
      if (choice.kind === 'skill') {
        // The upstream artifact decides whether the new step's first input is a whole-list
        // wire or a per-item (element) one, so its declared type has to reach the builder.
        const source = current.nodes.find((node) => node.id === sourceNodeId);
        if (source === undefined || source.nodeType !== 'artifact') return;
        mutations = buildStepFromSkill(choice.skill, {
          stepId: newId,
          artifactNodeId: sourceNodeId,
          artifactType: source.dataType,
        });
      } else {
        const source = current.nodes.find((node) => node.id === sourceNodeId);
        if (source === undefined || source.nodeType !== 'step') return;
        mutations = buildArtifactFromStep(source, choice.media, newId);
      }
      pendingDropPositions.current[newId] = dropPosition;
      void applyMutationsDirect(mutations, '添加节点');
    },
    [applyMutationsDirect, workbench.graph],
  );

  const handleLoadPreview = useCallback(
    (nodeId: string, artifactIdOverride?: string) => {
      const artifactId =
        artifactIdOverride ??
        run?.nodes.find((node) => node.nodeId === nodeId)?.artifact?.artifactId;
      if (artifactId === undefined) return;
      const requestRunId = activeRunIdRef.current;
      const seq = ++previewSeqRef.current;
      previewReqSeqRef.current[nodeId] = seq;
      runArtifactIdsRef.current = { ...runArtifactIdsRef.current, [nodeId]: artifactId };
      // A retry starts from a clean error slot, so the card can leave its failed body and
      // show the loading state again. The card's request guard prevents a duplicate fetch.
      dispatchPreviewCache({ type: 'loadStarted', nodeId, artifactId, seq });
      getArtifactPreview(artifactId)
        .then((result) => {
          if (activeRunIdRef.current !== requestRunId) return;
          if (previewReqSeqRef.current[nodeId] !== seq) return;
          if (runArtifactIdsRef.current[nodeId] !== artifactId) return;
          dispatchPreviewCache({ type: 'loaded', nodeId, artifactId, seq, preview: result });
        })
        .catch((cause: unknown) => {
          if (activeRunIdRef.current !== requestRunId) return;
          if (previewReqSeqRef.current[nodeId] !== seq) return;
          if (runArtifactIdsRef.current[nodeId] !== artifactId) return;
          dispatchPreviewCache({
            type: 'failed',
            nodeId,
            artifactId,
            seq,
            message: previewFailureMessage(cause),
          });
        });
    },
    [run],
  );

  /**
   * Open the single-step AI edit drawer (Issue #82 WP2B).
   *
   * Rewrites the old `onOpenAgent` semantics: it no longer opens the whole-graph agent panel or
   * clears the selection; it locks the drawer to one step. It is the shared entry for the card
   * floating bar, the context menu, the drawer header and a card badge click. The four right-
   * hand drawers are mutually exclusive, so the other three are closed here.
   */
  const handleOpenStepEdit = useCallback((nodeId: string, initialInstruction?: string) => {
    // A history replay is read-only: never open a draft-writing single-step editor.
    if (viewingSnapshotRef.current) return;
    setSelectedNodeId(null);
    setDrawerTab(null);
    setAgentPanelOpen(false);
    setEvolutionDrawerOpen(false);
    setAppliedSnapshot(null);
    setStepEditTarget({
      nodeId,
      mode: 'edit',
      ...(initialInstruction === undefined ? {} : { initialInstruction }),
    });
  }, []);

  /**
   * Issue #95: 「按本次报错 AI 诊断并修复」 — start a failure-diagnosis single-step task from the
   * currently selected failed run and open its drawer. The task itself is created on the server;
   * the drawer resumes it (and restores the pending direction card via GET).
   */
  const handleDiagnoseFailure = useCallback(
    (nodeId: string) => {
      if (viewingSnapshotRef.current) return;
      if (graph === null || selectedRunId === null) return;
      setSelectedNodeId(null);
      setDrawerTab(null);
      setAgentPanelOpen(false);
      setEvolutionDrawerOpen(false);
      setAppliedSnapshot(null);
      void (async () => {
        try {
          await diagnoseStepFailure({
            graphId: graph.graphId,
            nodeId,
            baseRevision: preview.revision,
            runId: selectedRunId,
          });
          setStepEditTarget({ nodeId, mode: 'edit' });
          void stepEditTaskList.refresh();
        } catch (cause) {
          reportError(cause);
        }
      })();
    },
    [graph, selectedRunId, preview.revision, stepEditTaskList, reportError],
  );

  /**
   * Open the unified 「上下游联动对齐」 drawer (Issue #83 §1).
   *
   * Every warning entry — the top-bar capsule, a step's gap strip, an artifact's 「告警」 badge
   * or a canvas edge — routes here. With no specific node (the top-bar capsule) it anchors on
   * the first misaligned upstream step so the AI action has a real subtree root; the list still
   * shows every gap in the graph.
   */
  const handleOpenAlignment = useCallback(
    (nodeId?: string) => {
      if (viewingSnapshotRef.current) return;
      // R2b P2-9: never open an empty alignment drawer. If there is no fields-layer gap to
      // align (e.g. only an incompatible/media warning), say so gently instead.
      if (alignmentItems.length === 0) {
        setToast('当前没有需要同步的上下游字段对齐项');
        return;
      }
      const focusedItem =
        nodeId === undefined ? undefined : alignmentItems.find((item) => item.focusNodeId === nodeId);
      const focusedStep =
        nodeId !== undefined && graph?.nodes.some((node) => node.id === nodeId && node.nodeType === 'step')
          ? nodeId
          : undefined;
      const target =
        focusedItem?.upstreamStepId ??
        focusedStep ??
        alignmentItems[0]?.upstreamStepId ??
        graph?.nodes.find((node) => node.nodeType === 'step')?.id;
      if (target === undefined) return;
      setSelectedNodeId(null);
      setDrawerTab(null);
      setAgentPanelOpen(false);
      setEvolutionDrawerOpen(false);
      setAppliedSnapshot(null);
      setStepEditTarget({
        nodeId: target,
        mode: 'alignment',
        ...(nodeId === undefined ? {} : { focusNodeId: nodeId }),
      });
    },
    [alignmentItems, graph],
  );

  /**
   * Re-run one node, at the scope the operator asked for.
   *
   * `single` and `downstream` are separate intents, so they are separate calls: the card's
   * "单跑" recomputes only that node and leaves its dependants showing stale results (which
   * the canvas marks), while "重跑下游" continues through them.
   */
  const handleRerun = useCallback(
    async (nodeId: string, runScope: 'single' | 'downstream', revisionInstruction?: string) => {
      // Read-only history replay must not re-run a node on the draft.
      if (viewingSnapshotRef.current) return;
      if (runId === null) return;
      const scope = captureDraftScope();
      if (scope === null) return;
      const sourceRunId = runId;
      try {
        const result = await rerunNode(
          sourceRunId,
          nodeId,
          revisionInstruction === undefined || revisionInstruction.trim() === ''
            ? { scope: runScope }
            : { scope: runScope, revisionInstruction: revisionInstruction.trim() },
        );
        if (result.runId === undefined || result.runId === '') return;
        if (!isDraftScopeCurrent(scope)) return;
        // A rerun creates a fresh run record. Follow it — but only if the operator has not
        // picked another run in the meantime, and without dropping the node selection so the
        // drawer keeps describing the step they just retried.
        if (selectedRunIdRef.current !== sourceRunId) return;
        setSelectedRunId(result.runId);
        const page = await listRuns({ graphId: scope.graphId });
        if (!isDraftScopeCurrent(scope)) return;
        setRuns(page.runs);
        setRunHistory(page.runs);
        setRunCursor(page.nextCursor ?? null);
      } catch (cause) {
        if (!isDraftScopeCurrent(scope)) return;
        // Issue #83 UX R1 P1: a downstream rerun that hits a structural change
        // (`step_ports_changed`) or a missing run degrades to the same plain-language banner +
        // 「从头完整运行」 offer the applied drawer uses — not a bare red error. This is the
        // shared path for the canvas step-card bar and the node-detail 底栏 (both go through
        // here with runScope==='downstream'). Normal reruns are unchanged: no auto full-run.
        const banner = rerunFailureBanner(runScope, cause);
        if (banner !== null) {
          setRerunFallback(banner);
          return;
        }
        reportError(cause);
      }
    },
    [captureDraftScope, isDraftScopeCurrent, reportError, runId, setRerunFallback],
  );

  /**
   * Turn a canvas node-menu intent into the frozen mutation builders and land it directly.
   *
   * The canvas expresses *what* the operator asked for (`NodeAction`); the shell decides
   * *how* — which is why the mutation shape lives in `node-actions.ts`, not in the menu. The
   * run/rerun intents re-target the step behind the card (a step is its own id; an artifact's
   * producer step is the source of its incoming `step_to_artifact` edge) and fall back to a
   * fresh whole-graph run when no run is on screen to re-run.
   */
  const handleNodeAction = useCallback(
    (action: NodeAction) => {
      if (graph === null) return;
      const node = graph.nodes.find((candidate) => candidate.id === action.nodeId);
      if (node === undefined) return;
      switch (action.kind) {
        case 'openAgent':
          handleOpenStepEdit(action.nodeId);
          return;
        case 'runNode':
        case 'rerunDownstream': {
          const stepId =
            node.nodeType === 'step'
              ? node.id
              : graph.edges.find(
                  (edge) => edge.target === node.id && edge.direction === 'step_to_artifact',
                )?.source;
          if (stepId === undefined) return;
          if (selectedRunId === null) {
            void handleStartRun(false);
            return;
          }
          void handleRerun(stepId, action.kind === 'runNode' ? 'single' : 'downstream');
          return;
        }
        case 'rename':
          void applyMutationsDirect(buildRenameMutations(node, action.label), '重命名节点');
          return;
        case 'copy': {
          const newId = `${node.nodeType}-${crypto.randomUUID()}`;
          // Offset the copy from the original so it does not land exactly on top of it; the
          // position rides `pendingDropPositions` so `commitAppliedBatch` folds it into the
          // position map the instant the graph contains the new id.
          const pos = workbench.positions[node.id];
          if (pos !== undefined) {
            pendingDropPositions.current[newId] = { x: pos.x + 40, y: pos.y + 40 };
          }
          void applyMutationsDirect(buildCopyMutations(node, newId), '复制节点');
          return;
        }
        case 'delete':
          void applyMutationsDirect(buildDeleteMutations(action.nodeId), '删除节点');
          return;
        case 'toggleApproval':
          if (node.nodeType !== 'artifact') return;
          void applyMutationsDirect(
            buildApprovalToggleMutations(node, 'requiresApproval', action.next),
            '切换审批点',
          );
          return;
        case 'toggleDeliverable':
          if (node.nodeType !== 'artifact') return;
          void applyMutationsDirect(
            buildApprovalToggleMutations(node, 'deliverable', action.next),
            '切换交付物',
          );
          return;
      }
    },
    [graph, selectedRunId, handleStartRun, handleRerun, applyMutationsDirect, workbench.positions, handleOpenStepEdit],
  );

  /** Break one edge; the canvas reports the edge id from a selected connection. */
  const handleDisconnectEdge = useCallback(
    (edgeId: string) => {
      // The connection is gone, so the selection that armed it is gone too: leaving it set
      // would let a later ⌫ try to disconnect an edge that no longer exists.
      setSelectedEdgeId(null);
      void applyMutationsDirect(buildDisconnectMutations(edgeId), '断开连线');
    },
    [applyMutationsDirect],
  );

  /** Stop the whole run: every live job, plus the orchestration itself. */
  const handleStopRun = useCallback(async () => {
    if (runId === null) return;
    try {
      await abortRun(runId);
    } catch (cause) {
      reportError(cause);
    }
  }, [reportError, runId]);

  /**
   * Redo the batch the server just undid.
   *
   * The undo stack is a cursor on the server (`undo_seq`), so redo is its own call rather
   * than a client-side replay: the client never held the undone state to begin with.
   */
  const handleRedo = useCallback(async () => {
    if (viewingSnapshotRef.current) return;
    // P2-2: same opening cancellation as undo — a late #82 hold would cover the redone layout.
    layoutHoldCancelRequestedRef.current = true;
    layoutHoldOpenEpochRef.current += 1;
    const scope = captureDraftScope();
    if (scope === null) return;
    try {
      const { revision: baseRevision } = await flushPendingPositions();
      if (!isDraftScopeCurrent(scope)) return;
      const state = await redoWorkbench({
        baseRevision,
        graphId: scope.graphId,
      });
      // P2-3: an empty/missing legacy positions map must keep the canvas as-is.
      if (!isDraftScopeCurrent(scope)) return;
      workbench.replace(
        state.graph,
        state.blackboard,
        state.canUndo,
        state.canRedo,
        nonEmptyPositions((state as { positions?: CanvasPositions }).positions),
      );
      updatePreviewLayout(null);
      bumpPreviewTidyGeneration();
      dispatch({
        type: 'reset',
        revision: state.revision,
        canUndo: state.canUndo,
        canRedo: state.canRedo,
      });
      // Redo restores coordinates too; animate it with the same short window (Issue #120 §5).
      bumpLayoutAnimation();
    } catch (cause) {
      if (!isDraftScopeCurrent(scope)) return;
      if (cause instanceof ApiRequestError && cause.status === 409) {
        if (cause.message === 'nothing_to_undo' || cause.message === 'nothing_to_redo') {
          await resyncAfterExhausted();
          return;
        }
        await reloadAfterConflict();
        return;
      }
      reportError(cause);
    } finally {
      // Redo reloads the whole draft: release any #82 hold so the canvas is not frozen
      // (Issue #120 P1-4).
      updateLayoutHold(null);
    }
  }, [
    bumpLayoutAnimation,
    bumpPreviewTidyGeneration,
    captureDraftScope,
    isDraftScopeCurrent,
    flushPendingPositions,
    reloadAfterConflict,
    reportError,
    resyncAfterExhausted,
    updateLayoutHold,
    workbench,
    updatePreviewLayout,
  ]);

  /** Capture the current real committed draft for a switch rollback (never a temp empty shell). */
  const captureCommittedRollback = useCallback((): CommittedDraftRollback => {
    const draft = workbenchRef.current;
    const state: WorkbenchState | null =
      draft.graph !== null && draft.blackboard !== null
        ? {
            graph: draft.graph,
            blackboard: draft.blackboard,
            positions: draft.positions,
            revision: revisionForRollbackSnapshot(draft),
            canUndo: draft.canUndo,
            canRedo: draft.canRedo,
          }
        : null;
    return {
      graphId: activeGraphIdRef.current,
      url: window.location.href,
      newDraft: newDraftRef.current,
      state,
      dirty: draft.dirty,
      runId: selectedRunIdRef.current,
      pause:
        migrationDraftPauseRef.current === null ? null : { ...migrationDraftPauseRef.current },
      notice: migrationDraftNotice === null ? null : { ...migrationDraftNotice },
    };
  }, [migrationDraftNotice]);

  /** Consume a switch-exhausted update after unlock through the normal guarded draft reload. */
  const consumePendingSwitchDraftReload = useCallback((): void => {
    const pending = pendingSwitchDraftReloadRef.current;
    if (pending === null) return;
    // A stale finally must never clear a newer switch's pending record, and a locked shell is
    // not ready to reload; wait for the owner unlock before consuming (R5 P1-A).
    if (!appMountedRef.current || draftSwitchScopeRef.current !== null) return;
    if (activeGraphIdRef.current !== pending.graphId) return;
    const scope = captureDraftScope();
    if (scope === null || scope.graphId !== pending.graphId) return;
    const latestSeq = migrationDraftEventSeqRef.current[scope.graphId] ?? pending.seq;
    if (latestSeq < pending.seq) return;
    const title = pending.title;
    pendingSwitchDraftReloadRef.current = null;
    const sessionEpoch = migrationSessionEpochRef.current;
    const sessionKey = migrationSessionKeyRef.current;
    // Reuse the exact external-sync token barrier as draft_updated: the first local edit while
    // this post-unlock reload is in flight immediately pauses writes and keeps the local value.
    const token = ++migrationExternalSyncSeqRef.current;
    migrationExternalSyncRef.current = {
      graphId: scope.graphId,
      epoch: scope.epoch,
      token,
      title,
    };
    const guard = (): boolean =>
      appMountedRef.current &&
      draftSwitchScopeRef.current === null &&
      isDraftScopeCurrent(scope) &&
      sessionEpoch === migrationSessionEpochRef.current &&
      sessionKey === migrationSessionKeyRef.current &&
      (migrationDraftEventSeqRef.current[scope.graphId] ?? pending.seq) === latestSeq;
    const release = (): void => {
      const currentSync = migrationExternalSyncRef.current;
      if (currentSync?.token === token) migrationExternalSyncRef.current = null;
    };
    void (async () => {
      try {
        await migrationDraftReloadRef.current?.(scope.graphId, title, { guard });
      } catch {
        // migrationDraftReload renders its own error; this helper only owns the barrier token.
      } finally {
        release();
      }
    })();
  }, [captureDraftScope, isDraftScopeCurrent]);

  /** Switch the canvas to another workflow, reloading draft, runs and approvals together. */
  const switchWorkflow = useCallback(
    async (graphId: string) => {
      // Close the build overlay but let the background job keep running: switching away is how
      // the operator inspects another workflow while the 2B badge tracks the build.
      setBuildJob(null);
      const switchingFromTempShell = draftSwitchScopeRef.current !== null;
      const committedRollback =
        switchingFromTempShell && lastCommittedRollbackRef.current !== null
          ? lastCommittedRollbackRef.current
          : captureCommittedRollback();
      if (!switchingFromTempShell) lastCommittedRollbackRef.current = committedRollback;
      const {
        graphId: previousGraphId,
        url: previousUrl,
        newDraft: previousNewDraft,
        state: previousState,
        dirty: previousDirty,
        runId: previousRunId,
        pause: previousPause,
        notice: previousNotice,
      } = committedRollback;
      exitNewDraft();
      chooseGraphId(graphId);
      setSelectedRunId(null);
      selectedRunIdRef.current = null;
      setSelectedNodeId(null);
      setSelectedEdgeId(null);
      setDrawerTab(null);
      const scope = captureDraftScope({ allowSwitching: true });
      if (scope === null) return false;
      const switchToken = beginDraftSwitch(scope);
      const isSwitchOwner = (): boolean =>
        appMountedRef.current &&
        draftSwitchScopeRef.current?.token === switchToken &&
        isDraftScopeCurrent(scope);
      // Do not leave B's URL/write scope editing A's previous draft while the GET is in flight.
      workbenchRef.current.replace(
        emptyLocalGraph(graphId),
        emptyLocalBlackboard(),
        false,
        false,
        {},
      );
      previewRevisionRef.current = 0;
      dispatch(resetPreviewFromWorkbench({ revision: 0, canUndo: false, canRedo: false }));
      const restorePrevious = (): void => {
        if (!isSwitchOwner()) return;
        if (previousNewDraft) {
          draftEpochRef.current += 1;
          newDraftRef.current = true;
          setNewDraft(true);
          activeGraphIdRef.current = null;
          setActiveGraphId(null);
        } else if (previousGraphId !== null) {
          chooseGraphId(previousGraphId);
        } else {
          activeGraphIdRef.current = null;
          setActiveGraphId(null);
        }
        window.history.replaceState(null, '', previousUrl);
        viewMode.syncFromUrl();
        setSelectedRunId(previousRunId);
        selectedRunIdRef.current = previousRunId;
        if (previousState !== null) {
          applyWorkbenchSnapshot(previousState);
          if (previousDirty) workbenchRef.current.setPositions(previousState.positions);
          dispatch(resetPreviewFromWorkbench(previousState));
        }
        if (previousPause !== null && previousGraphId !== null) {
          migrationDraftPauseRef.current = {
            graphId: previousGraphId,
            epoch: draftEpochRef.current,
          };
          if (previousNotice !== null) setMigrationDraftNotice(previousNotice);
        }
        lastCommittedRollbackRef.current = null;
      };
      try {
        let seqAtReadStart = migrationDraftEventSeqRef.current[graphId] ?? 0;
        let refetchCount = 0;
        let state: WorkbenchState;
        while (true) {
          state = await getWorkbench(graphId);
          if (!isSwitchOwner()) return false;
          if (state.graph.graphId !== graphId) {
            const owned = isSwitchOwner();
            if (!owned) return false;
            restorePrevious();
            if (owned && appMountedRef.current && draftSwitchScopeRef.current?.token === switchToken) {
              reportError(new Error('工作流草稿与请求的工作流不匹配'));
            }
            return false;
          }
          const currentSeq = migrationDraftEventSeqRef.current[graphId] ?? 0;
          if (currentSeq > seqAtReadStart && refetchCount < 2) {
            refetchCount += 1;
            seqAtReadStart = currentSeq;
            continue;
          }
          if (currentSeq > seqAtReadStart) {
            const update = migrationDraftUpdateInfoRef.current[graphId];
            pendingSwitchDraftReloadRef.current = {
              graphId,
              title: update?.title ?? graphId,
              seq: currentSeq,
            };
          }
          break;
        }
        if (!isSwitchOwner()) return false;
        applyWorkbenchSnapshot(state);
        // Reset the preview machine to the freshly loaded draft. Without this, switching to
        // another workflow left `preview.revision` at the old graph's number, so the next
        // agent turn or edit carried a stale base and the server answered 409.
        dispatch(resetPreviewFromWorkbench(state));
        lastCommittedRollbackRef.current = null;
        migrationDraftPauseRef.current = null;
        setMigrationDraftNotice(null);
        return true;
      } catch (cause) {
        const owned = isSwitchOwner();
        if (!owned) return false;
        restorePrevious();
        if (owned && appMountedRef.current && draftSwitchScopeRef.current?.token === switchToken) {
          reportError(cause);
        }
        return false;
      } finally {
        endDraftSwitch(scope, switchToken);
        consumePendingSwitchDraftReload();
      }
    },
    [
      applyWorkbenchSnapshot,
      beginDraftSwitch,
      captureCommittedRollback,
      captureDraftScope,
      chooseGraphId,
      consumePendingSwitchDraftReload,
      endDraftSwitch,
      exitNewDraft,
      isDraftScopeCurrent,
      migrationDraftNotice,
      reportError,
      viewMode,
    ],
  );
  switchWorkflowRef.current = switchWorkflow;

  const adoptRecoveredWorkbench = useCallback(
    (state: { revision: number; canUndo: boolean; canRedo: boolean }) => {
      dispatch(resetPreviewFromWorkbench(state));
      setShellError(null);
      setSelectedRunId(null);
      setSelectedNodeId(null);
      setSelectedEdgeId(null);
      setDrawerTab(null);
      setSnapshotGraph(null);
      setSnapshotVersion(null);
      setSnapshotRunId(null);
      setVerifiedHistoryRunId(null);
      // Leaving any history replay: clear `?run=` so a reload cannot reopen the snapshot
      // (Issue #122 review P2-2).
      viewMode.setDraftGraph(activeGraphIdRef.current);
      // Adopting a server graph after a create/default switch may bring a skill the local
      // list has not seen yet; refresh it alongside the adopted draft.
      void refreshSkills();
    },
    [refreshSkills, viewMode.setDraftGraph],
  );

  /**
   * Leave the read-only history replay and return to the editable workbench (Issue #122).
   *
   * Atomic by design: the URL drops `?run=` (pushing a real history entry so back returns to
   * the replay), the run overlay and any snapshot/detail binding are cleared, and the newest
   * draft is reloaded — so a refresh after this lands on the workbench, never the snapshot.
   */
  const handleReturnToDraft = useCallback(() => {
    viewMode.returnToDraft(activeGraphIdRef.current);
    setSelectedRunId(null);
    setSelectedNodeId(null);
    setSelectedEdgeId(null);
    setDrawerTab(null);
    setSnapshotGraph(null);
    setSnapshotVersion(null);
    setSnapshotRunId(null);
    setVerifiedHistoryRunId(null);
    if (previewRef.current.preview !== null) dispatch({ type: 'cancelled' });
    // Reload the newest draft AND reseed the preview machine to its revision in the same tick,
    // so the first edit after returning does not send a stale `baseRevision` and 409 (P1-1).
    const scope = captureDraftScope();
    if (scope === null) {
      void workbench.reload().catch((cause: unknown) => reportError(cause));
      return;
    }
    void workbench
      .reload()
      .then((state) => {
        if (!isDraftScopeCurrent(scope)) return;
        dispatch(resetPreviewFromWorkbench(state));
      })
      .catch((cause: unknown) => {
        if (isDraftScopeCurrent(scope)) reportError(cause);
      });
  }, [viewMode.returnToDraft, workbench, captureDraftScope, isDraftScopeCurrent, reportError]);

  /**
   * Enter (or switch within) the read-only history replay for a run (Issue #122 review P1-2).
   *
   * One shared entry so the run-history menu and the command palette cannot diverge: it
   * collapses any unapplied preview that belongs to the draft, routes `?run=` with a real
   * `pushState`, and clears the node/edge/drawer selection. The actual run/snapshot is only
   * painted once the snapshot effect has verified ownership (P1-3).
   */
  const enterHistoryRun = useCallback(
    (runId: string) => {
      if (previewRef.current.preview !== null) dispatch({ type: 'cancelled' });
      if (viewMode.location.runId !== null) viewMode.switchHistoryRun(runId);
      else viewMode.enterHistory(activeGraphIdRef.current, runId);
      setSelectedRunId(runId);
      setSelectedNodeId(null);
      setSelectedEdgeId(null);
      setDrawerTab(null);
    },
    [viewMode.enterHistory, viewMode.switchHistoryRun, viewMode.location.runId],
  );

  const handleOpenDefaultGraph = useCallback(async () => {
    if (defaultGraphId === null) return;
    exitNewDraft();
    chooseGraphId(defaultGraphId);
    const scope = captureDraftScope();
    if (scope === null) return;
    try {
      const state = await workbench.reload();
      if (!isDraftScopeCurrent(scope)) return;
      adoptRecoveredWorkbench(state);
    } catch (cause) {
      if (!isDraftScopeCurrent(scope)) return;
      reportError(cause);
    }
  }, [adoptRecoveredWorkbench, captureDraftScope, chooseGraphId, defaultGraphId, exitNewDraft, isDraftScopeCurrent, reportError, workbench]);

  const refreshWorkflows = useCallback(async (guard?: () => boolean) => {
    const result = await listWorkflows();
    if (!appMountedRef.current) return result;
    if (guard !== undefined && !guard()) return result;
    setWorkflows(result.workflows);
    return result;
  }, []);

  const handleBootstrap = useCallback(async () => {
    const epoch = draftEpochRef.current;
    const startedInNewDraft = newDraftRef.current;
    const startGraphId = activeGraphIdRef.current;
    const stillCurrent = (): boolean =>
      startedInNewDraft
        ? newDraftRef.current && draftEpochRef.current === epoch
        : !newDraftRef.current &&
          draftEpochRef.current === epoch &&
          activeGraphIdRef.current === startGraphId;
    setBootstrapping(true);
    setShellError(null);
    setBootstrapRecovery(null);
    try {
      let created: Awaited<ReturnType<typeof createWorkflow>>;
      try {
        created = await createWorkflow({ name: '示例工作流', seed: 'blank' });
      } catch (cause) {
        if (stillCurrent()) reportError(cause);
        return;
      }
      if (!stillCurrent()) {
        // The operator switched away while the workflow row was being created; keep the row
        // in the list but never hijack the canvas they moved to.
        void refreshWorkflows().catch(() => undefined);
        return;
      }
      const graphId = created.workflow.graphId;
      chooseGraphId(graphId);
      const scope = captureDraftScope();
      if (scope === null) {
        void refreshWorkflows().catch(() => undefined);
        return;
      }
      let reloadAttempted = false;
      try {
        // The new workflow starts with a server-created blank draft (revision 1); read the
        // real revision instead of assuming 0, then write the starter pipeline into it.
        const initial = await getWorkbench(graphId);
        if (!isDraftScopeCurrent(scope)) return;
        const starter = starterGraph();
        await saveWorkbench({
          graphId,
          graph: { ...starter, graphId },
          blackboard: starterBlackboard(),
          positions: STARTER_POSITIONS,
          baseRevision: initial.revision,
        });
        if (!isDraftScopeCurrent(scope)) return;
        try {
          await refreshWorkflows();
        } catch (cause) {
          if (isDraftScopeCurrent(scope)) reportError(cause);
        }
        if (!isDraftScopeCurrent(scope)) return;
        // Reloading makes the server copy authoritative (ids/defaults/normalisation) and
        // resets the preview revision to the saved draft.
        reloadAttempted = true;
        const state = await workbench.reload();
        if (!isDraftScopeCurrent(scope)) return;
        dispatch(resetPreviewFromWorkbench(state));
      } catch (cause) {
        if (!isDraftScopeCurrent(scope)) return;
        // POST already created the row and chooseGraphId already selected it in URL/ref;
        // refresh the switcher and try to read that UUID's draft before surfacing an error.
        try {
          await refreshWorkflows();
        } catch {
          // Keep the original failure; the list refresh is only best effort.
        }
        if (!isDraftScopeCurrent(scope)) return;
        const originalMessage = messageOf(cause);
        if (reloadAttempted) {
          reportError(cause);
          if (!(cause instanceof ApiRequestError && cause.status === 404)) {
            setBootstrapRecovery({ graphId: scope.graphId, message: originalMessage });
          }
          return;
        }
        try {
          const recovered = await workbench.reload();
          if (!isDraftScopeCurrent(scope)) return;
          dispatch(resetPreviewFromWorkbench(recovered));
          // Keep the real save/read error visible on the recovered blank canvas.
          reportError(cause);
          return;
        } catch (reloadCause) {
          if (!isDraftScopeCurrent(scope)) return;
          reportError(cause);
          if (!(reloadCause instanceof ApiRequestError && reloadCause.status === 404)) {
            setBootstrapRecovery({ graphId: scope.graphId, message: originalMessage });
          }
        }
      }
    } finally {
      setBootstrapping(false);
    }
  }, [
    captureDraftScope,
    chooseGraphId,
    isDraftScopeCurrent,
    refreshWorkflows,
    reportError,
    workbench,
  ]);

  const handleRetryBootstrapRead = useCallback(
    async (graphId: string) => {
      if (newDraftRef.current || activeGraphIdRef.current !== graphId) return;
      const scope = captureDraftScope();
      if (scope === null || scope.graphId !== graphId) return;
      setBootstrapping(true);
      try {
        const state = await workbench.reload();
        if (!isDraftScopeCurrent(scope)) return;
        dispatch(resetPreviewFromWorkbench(state));
        setBootstrapRecovery(null);
      } catch (cause) {
        if (!isDraftScopeCurrent(scope)) return;
        if (cause instanceof ApiRequestError && cause.status === 404) {
          setBootstrapRecovery(null);
          reportError(cause);
        }
        // Other read failures keep the recovery surface and the original error for retry.
      } finally {
        setBootstrapping(false);
      }
    },
    [captureDraftScope, isDraftScopeCurrent, reportError, workbench],
  );

  const handleRetryLoad = useCallback(async () => {
    const shouldRetryInitialList =
      initialWorkflowListFailedRef.current &&
      !newDraftRef.current &&
      activeGraphIdRef.current === null &&
      readGraphIdFromUrl() === null;
    if (!shouldRetryInitialList) {
      try {
        const state = await workbench.reload();
        dispatch(resetPreviewFromWorkbench(state));
        setShellError(null);
      } catch (cause) {
        if (!(cause instanceof ApiRequestError && cause.status === 404)) {
          reportError(cause);
        }
      }
      return;
    }
    if (retryingInitialListRef.current) return;
    retryingInitialListRef.current = true;
    try {
      // Retry must re-list rather than fall through to a bare GET /workbench (which would
      // pretend the workspace is empty and leave workflows/URL/draft scope unresolved).
      const result = await listWorkflows();
      setWorkflows(result.workflows);
      setDefaultGraphId(result.activeGraphId);
      setShellError(null);
      initialWorkflowListFailedRef.current = false;
      bootstrappingGraphRef.current = false;
      if (result.workflows.length === 0 && result.activeGraphId === null) {
        forceLocalMissingReloadRef.current = true;
        try {
          await workbench.reload();
        } catch (cause) {
          if (!(cause instanceof ApiRequestError && cause.status === 404)) {
            reportError(cause);
          }
        }
        return;
      }
      const requested = readGraphIdFromUrl();
      const resolution = resolveInitialGraph(requested, result.workflows, result.activeGraphId);
      if (!resolution.requestedMissing) chooseGraphId(resolution.graphId);
      const scope = captureDraftScope();
      try {
        const state = await workbench.reload();
        if (scope !== null && !isDraftScopeCurrent(scope)) return;
        dispatch(resetPreviewFromWorkbench(state));
        setShellError(null);
      } catch (cause) {
        if (scope !== null && !isDraftScopeCurrent(scope)) return;
        if (!(cause instanceof ApiRequestError && cause.status === 404)) {
          reportError(cause);
        }
      }
    } catch (cause) {
      initialWorkflowListFailedRef.current = true;
      setShellError(messageOf(cause));
    } finally {
      retryingInitialListRef.current = false;
    }
  }, [captureDraftScope, chooseGraphId, isDraftScopeCurrent, reportError, workbench]);

  /** The bounded name-backfill poll currently running, if any (Issue #41 timing B). */
  const nameBackfillRef = useRef<{
    graphId: string;
    cancelled: boolean;
    interval: ReturnType<typeof setInterval> | null;
    deadline: ReturnType<typeof setTimeout> | null;
  } | null>(null);
  /** Graphs the operator renamed by hand, so the backfill never overwrites their edit. */
  const manuallyRenamedGraphIdsRef = useRef<Set<string>>(new Set());

  const stopNameBackfill = useCallback(() => {
    const active = nameBackfillRef.current;
    if (active === null) return;
    active.cancelled = true;
    if (active.interval !== null) clearInterval(active.interval);
    if (active.deadline !== null) clearTimeout(active.deadline);
    nameBackfillRef.current = null;
  }, []);

  const startNameBackfill = useCallback(
    (settledGraphId: string, placeholderName: string) => {
      stopNameBackfill();
      const state: {
        graphId: string;
        cancelled: boolean;
        interval: ReturnType<typeof setInterval> | null;
        deadline: ReturnType<typeof setTimeout> | null;
      } = { graphId: settledGraphId, cancelled: false, interval: null, deadline: null };
      const tick = async (): Promise<void> => {
        if (state.cancelled || manuallyRenamedGraphIdsRef.current.has(settledGraphId)) return;
        try {
          const result = await listWorkflows();
          if (
            state.cancelled ||
            nameBackfillRef.current !== state ||
            manuallyRenamedGraphIdsRef.current.has(settledGraphId)
          ) {
            return;
          }
          const found = result.workflows.find((workflow) => workflow.graphId === settledGraphId);
          if (found === undefined) return;
          const newName = found.name;
          if (newName === placeholderName) return;
          // Second check inside the updater: never overwrite a name the operator changed.
          setWorkflows((prev) =>
            prev.map((workflow) =>
              workflow.graphId === settledGraphId && workflow.name === placeholderName
                ? { ...workflow, name: newName }
                : workflow,
            ),
          );
          stopNameBackfill();
        } catch {
          // Best effort: a transient poll failure waits for the next tick or the deadline.
        }
      };
      nameBackfillRef.current = state;
      state.interval = setInterval(() => void tick(), NAME_BACKFILL_INTERVAL_MS);
      state.deadline = setTimeout(() => stopNameBackfill(), NAME_BACKFILL_MAX_MS);
    },
    [stopNameBackfill],
  );

  useEffect(() => () => stopNameBackfill(), [stopNameBackfill]);

  /**
   * Enter the local, not-yet-persisted new workflow state.
   *
   * No `POST /api/workflows` happens here: the row is only created by the first real write
   * (AI build settle, template instantiation or starter node). Everything scoped to the
   * previous workflow is cleared synchronously so a poll or auto-popup can never bleed into
   * the new draft, and the URL carries `?new=1` so a reload lands back here.
   */
  const enterNewDraft = useCallback(() => {
    // A brand-new blank workflow replaces the build view; the build keeps running in the
    // background and reappears through the 2B badge.
    setBuildJob(null);
    if (newDraftRef.current) return;
    if (blackboardTimer.current !== null) {
      clearTimeout(blackboardTimer.current);
      blackboardTimer.current = null;
    }
    if (positionsTimer.current !== null) {
      clearTimeout(positionsTimer.current);
      positionsTimer.current = null;
    }
    pendingBlackboardRef.current = null;
    pendingPositionsRef.current = null;
    sharedPersistPendingRef.current = null;
    setShellError(null);
    setTrialState(DEFAULT_TRIAL_STATE);
    setAgentNotice(null);
    draftEpochRef.current += 1;
    newDraftRef.current = true;
    setNewDraft(true);
    setSelectedRunId(null);
    setRuns([]);
    setRunHistory([]);
    setRunCursor(null);
    setPendingApprovals([]);
    setDeliverables([]);
    setSelectedNodeId(null);
    setSelectedEdgeId(null);
    setDrawerTab(null);
    setSnapshotGraph(null);
    setSnapshotVersion(null);
    setFrozenLists({});
    setItemsByNode({});
    setItemsResponseRunId(null);
    setItemsLoading({});
    setItemsError({});
    setCompletionToast(null);
    setPreflight(null);
    setAccountPreflight(null);
    setLoginDrawer(null);
    setLocalAccessDialog(null);
    setSensitiveActionDialog(null);
    setLiveWatch(null);
    setStalledDialog(null);
    setAgentSeed(null);
    setAgentPanelOpen(false);
    setRailOpen(false);
    setWorkflowMenuOpen(false);
    setRunMenuOpen(false);
    setDataPanelExpanded(false);
    chooseGraphId(null);
    const url = new URL(window.location.href);
    url.searchParams.delete('graph');
    url.searchParams.set('new', '1');
    window.history.replaceState(null, '', url);
    viewMode.syncFromUrl();
    dispatch(resetPreviewFromWorkbench({ revision: 0, canUndo: false, canRedo: false }));
    // The load seam answers the local empty draft while `newDraftRef` is true, so this makes
    // the canvas paint EmptyWorkbench with no network request.
    void workbench.reload().catch((cause: unknown) => reportError(cause));
  }, [chooseGraphId, reportError, viewMode.syncFromUrl, workbench]);

  const handleCreateWorkflow = useCallback(async () => {
    // A brand-new blank workflow replaces the build view; the build keeps running in the
    // background and reappears through the 2B badge.
    setBuildJob(null);
    enterNewDraft();
  }, [enterNewDraft]);

  const handleRenameWorkflow = useCallback(
    async (graphId: string, name: string) => {
      try {
        const result = await renameWorkflow(graphId, name);
        manuallyRenamedGraphIdsRef.current.add(graphId);
        if (nameBackfillRef.current?.graphId === graphId) stopNameBackfill();
        setWorkflows(result.workflows);
      } catch (cause) {
        reportError(cause);
      }
    },
    [reportError, stopNameBackfill],
  );

  const handleDeleteWorkflow = useCallback(
    async (graphId: string) => {
      try {
        const result = await deleteWorkflow(graphId);
        if (nameBackfillRef.current?.graphId === graphId) stopNameBackfill();
        setWorkflows(result.workflows);
        // Deleting another workflow from the switcher must not pull the operator out of the
        // local new draft (there is no active row to replace).
        if (newDraftRef.current) return;
        if (result.activeGraphId !== null && result.activeGraphId !== activeGraphId) {
          chooseGraphId(result.activeGraphId);
          const scope = captureDraftScope();
          if (scope === null) return;
          try {
            const state = await workbench.reload();
            if (!isDraftScopeCurrent(scope)) return;
            dispatch(resetPreviewFromWorkbench(state));
          } catch (cause) {
            if (!isDraftScopeCurrent(scope)) return;
            reportError(cause);
          }
        }
      } catch (cause) {
        reportError(cause);
      }
    },
    [activeGraphId, captureDraftScope, isDraftScopeCurrent, reportError, stopNameBackfill, workbench],
  );

  /**
   * Start a build job from a sentence, then drive the canvas from its SSE stream.
   *
   * Unlike the blank/template paths this does not wait for a finished graph: it POSTs the job,
   * stores the ids, and returns. `useBuildJobStream` then feeds `projectBuildEvent`, and the
   * shell renders {@link BuildWorkspace} until the job settles (which reloads the persisted
   * graph and lets the real `Canvas` take over).
   */
  const handleCreateFromPrompt = useCallback(
    async (instruction: string, attachments?: SourceAttachment[]) => {
      setShellError(null);
      const name = deriveWorkflowName(instruction);
      try {
        const created = await createBuildJob({
          name,
          instruction,
          ...(attachments !== undefined && attachments.length > 0 ? { attachments } : {}),
        });
        settledHandledRef.current = null;
        setBuildStartedAt(Date.now());
        setBuildClock(Date.now());
        setBuildJob({
          creationId: created.creationId,
          graphId: created.graphId,
          name,
          instruction,
        });
        // Pull the new job into the badge list now so switching away shows it without waiting
        // for the poll (the badge itself hides the foreground job by creationId).
        void refreshActiveBuilds();
      } catch (cause) {
        reportError(cause);
      }
    },
    [refreshActiveBuilds, reportError],
  );

  const handleStopBuild = useCallback(async () => {
    if (buildJob === null) return;
    const id = buildJob.creationId;
    // Optimistic badge update; the refetch after the call corrects any drift.
    patchActiveBuild(id, 'stopped');
    try {
      await stopBuildJob(id);
    } catch (cause) {
      reportError(cause);
    } finally {
      void refreshActiveBuilds();
    }
  }, [buildJob, patchActiveBuild, refreshActiveBuilds, reportError]);

  const handleContinueBuild = useCallback(async () => {
    if (buildJob === null) return;
    const id = buildJob.creationId;
    patchActiveBuild(id, 'running');
    try {
      await continueBuildJob(id);
    } catch (cause) {
      reportError(cause);
    } finally {
      void refreshActiveBuilds();
    }
  }, [buildJob, patchActiveBuild, refreshActiveBuilds, reportError]);

  const handleRetryBuild = useCallback(async () => {
    if (buildJob === null) return;
    const id = buildJob.creationId;
    patchActiveBuild(id, 'running');
    try {
      await retryBuildJob(id);
    } catch (cause) {
      reportError(cause);
    } finally {
      void refreshActiveBuilds();
    }
  }, [buildJob, patchActiveBuild, refreshActiveBuilds, reportError]);

  const handleRegenerateBuild = useCallback(
    async (instruction: string) => {
      if (buildJob === null) return;
      const trimmed = instruction.trim();
      // Never send the empty string: it would blank the stored request on retry.
      if (trimmed === '') return;
      const name = deriveWorkflowName(trimmed);
      const id = buildJob.creationId;
      patchActiveBuild(id, 'running');
      try {
        await retryBuildJob(id, trimmed, name);
        setBuildJob((current) =>
          current === null ? current : { ...current, instruction: trimmed, name },
        );
      } catch (cause) {
        reportError(cause);
      } finally {
        void refreshActiveBuilds();
      }
    },
    [buildJob, patchActiveBuild, refreshActiveBuilds, reportError],
  );

  const handleAbandonBuild = useCallback(async () => {
    if (buildJob === null) return;
    const id = buildJob.creationId;
    // Optimistically drop it from the badge list; refetch confirms.
    setActiveBuilds((list) => list.filter((entry) => entry.creationId !== id));
    try {
      await abandonBuildJob(id);
    } catch (cause) {
      reportError(cause);
    } finally {
      // Abandon never writes a workflow, so returning to the empty workbench is just clearing
      // the overlay: the blank state underneath was never replaced.
      settledHandledRef.current = id;
      setBuildJob(null);
      void refreshActiveBuilds();
    }
  }, [buildJob, refreshActiveBuilds, reportError]);

  const handleResumeBuild = useCallback(() => {
    const target = activeBuilds.find((entry) => entry.creationId !== buildJob?.creationId);
    if (target === undefined) return;
    settledHandledRef.current = null;
    setBuildStartedAt(Date.now());
    setBuildClock(Date.now());
    setBuildJob({
      creationId: target.creationId,
      graphId: target.graphId,
      name: deriveWorkflowName(target.instruction),
      instruction: target.instruction,
    });
  }, [activeBuilds, buildJob?.creationId]);

  // Tick the elapsed timer once a second while a build is in flight.
  useEffect(() => {
    if (buildJob === null) return;
    setBuildClock(Date.now());
    const timer = setInterval(() => setBuildClock(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [buildJob]);

  // Poll listActiveBuildJobs so the 2B resume badge reflects background jobs (best effort:
  // a failed poll must never raise a canvas error the operator cannot act on). The actions
  // above also refetch immediately, so an operator never waits out the 5s interval.
  useEffect(() => {
    void refreshActiveBuilds();
    const timer = setInterval(() => void refreshActiveBuilds(), 5000);
    return () => clearInterval(timer);
  }, [refreshActiveBuilds]);

  // When the job settles, load the persisted graph (its positions already written) and let
  // the real Canvas take over, then show the 6-second completion toast.
  useEffect(() => {
    if (buildJob === null) return;
    if (buildProgress.status !== 'settled') return;
    if (settledHandledRef.current === buildJob.creationId) return;
    settledHandledRef.current = buildJob.creationId;
    const summary = buildProgress.settled;
    const settledGraphId = summary?.graphId ?? buildJob.graphId;
    const placeholderName = buildJob?.name ?? '';
    void (async () => {
      try {
        // A build started from the local new draft persists its workflow only now; leave the
        // new-draft flag before choosing the settled graph so the reload reads the real row.
        exitNewDraft();
        chooseGraphId(settledGraphId);
        const scope = captureDraftScope();
        let refreshed: Awaited<ReturnType<typeof refreshWorkflows>> | null = null;
        try {
          refreshed = await refreshWorkflows();
        } catch (cause) {
          if (scope !== null && isDraftScopeCurrent(scope)) reportError(cause);
        }
        if (scope === null || !isDraftScopeCurrent(scope)) return;
        // P2-9: keep the Canvas `autoRelax` suppressed while we lay out and save the settled
        // graph, so it cannot fire its own PUT against the auto-tidy save.
        setAutoTidying(true);
        try {
          const state = await workbench.reload();
          if (!isDraftScopeCurrent(scope)) return;
          const prepared = await autoTidyMissingPositions(state, scope);
          if (prepared === null || !isDraftScopeCurrent(scope)) return;
          dispatch(resetPreviewFromWorkbench(prepared));
          // Fit once the Canvas actually mounts with the persisted graph (see the effect below).
          fitAfterBuildRef.current = true;
          if (summary !== null) {
            setCompletionToast(summary);
            const currentName = refreshed?.workflows.find(
              (workflow) => workflow.graphId === settledGraphId,
            )?.name;
            if (refreshed !== null && currentName === placeholderName) {
              startNameBackfill(settledGraphId, placeholderName);
            }
          }
        } catch (cause) {
          if (!isDraftScopeCurrent(scope)) return;
          adoptUnloadedGraphFallback(scope.graphId, cause);
        } finally {
          setAutoTidying(false);
        }
      } finally {
        setBuildJob(null);
        void refreshActiveBuilds();
      }
    })();
  }, [
    adoptUnloadedGraphFallback,
    autoTidyMissingPositions,
    buildProgress.status,
    buildProgress.settled,
    buildJob,
    refreshActiveBuilds,
    refreshWorkflows,
    chooseGraphId,
    workbench,
    dispatch,
    reportError,
    startNameBackfill,
    exitNewDraft,
    captureDraftScope,
    isDraftScopeCurrent,
  ]);

  // After a settled build hands the canvas back, trigger exactly one fitView once the real
  // Canvas is mounted with the persisted graph, so the first frame is not clipped left/right.
  useEffect(() => {
    if (!fitAfterBuildRef.current) return;
    if (buildJob !== null) return;
    if (graph === null || graph.nodes.length === 0) return;
    fitAfterBuildRef.current = false;
    setFitViewKey((value) => value + 1);
  }, [buildJob, graph]);

  /**
   * Give an empty graph its first node.
   *
   * "从空白开始" used to be a dead end: the blank workflow has no nodes, and every way of
   * creating one in this canvas starts from an existing card's handle. The entry artifact
   * is the one node that needs no upstream, so seeding it here is what makes the blank path
   * usable at all.
   */
  const handleAddStarterNode = useCallback(async () => {
    if (starterNodeBusyRef.current) return;
    starterNodeBusyRef.current = true;
    try {
      setShellError(null);
      let targetGraphId = activeGraphIdRef.current;
      let baseRevision = preview.revision;
      let scope: DraftScope | null = null;
      if (newDraftRef.current) {
        // The first real write on a local draft is the moment it earns a row: create the blank
        // workflow (the same POST the old eager button made), then write the entry node against
        // the fresh draft's initial revision (packages/db/src/workbench.ts starts at 1).
        const createEpoch = draftEpochRef.current;
        const stillOwnNewDraft = (): boolean =>
          newDraftRef.current && draftEpochRef.current === createEpoch;
        setBootstrapping(true);
        let created: Awaited<ReturnType<typeof createWorkflow>>;
        try {
          created = await createWorkflow({ name: '未命名工作流', seed: 'blank' });
        } catch (cause) {
          if (stillOwnNewDraft()) reportError(cause);
          return;
        }
        if (!stillOwnNewDraft()) {
          // The operator switched workflows while the row was being created; leave them where
          // they are and let the new row show up in the switcher on the next list refresh.
          void refreshWorkflows().catch(() => undefined);
          return;
        }
        targetGraphId = created.workflow.graphId;
        exitNewDraft();
        chooseGraphId(targetGraphId);
        workbench.replace(
          emptyLocalGraph(targetGraphId),
          emptyLocalBlackboard(),
          false,
          false,
          {},
        );
        dispatch(resetPreviewFromWorkbench({ revision: 1, canUndo: false, canRedo: false }));
        baseRevision = 1;
        scope = captureDraftScope();
        if (scope === null) return;
        // Adopting a newly created workflow used to refresh the skill list; keep that.
        void refreshSkills();
        // Listing the workflows is best-effort: the draft row already exists, and a failed
        // switcher refresh must not abort writing the first node.
        try {
          await refreshWorkflows();
        } catch (cause) {
          if (isDraftScopeCurrent(scope)) reportError(cause);
        }
        if (!isDraftScopeCurrent(scope)) return;
      } else {
        scope = captureDraftScope();
        if (scope === null || targetGraphId === null) return;
      }
      if (scope === null) return;
      const activeScope = scope;
      try {
        const result = await mutateWorkbench({
          mutations: [
            {
              kind: 'addArtifact',
              node: {
                id: `entry-${Math.random().toString(36).slice(2, 8)}`,
                label: '入口',
                nodeType: 'artifact',
                deliverable: false,
                requiresApproval: false,
                dataType: { media: 'markdown', cardinality: 'single' },
                sourceInput: { value: '' },
              },
            },
          ],
          baseRevision,
          label: '添加入口节点',
          ...(targetGraphId === null ? {} : { graphId: targetGraphId }),
        });
        if (!isDraftScopeCurrent(activeScope)) return;
        if (result.revision === undefined) {
          setShellError('服务器没有提交这次改动，请重试');
          return;
        }
        workbench.replace(result.graph, result.blackboard, result.canUndo, result.canRedo);
        // Keep `preview.revision` in step with what the server just wrote. Without this the
        // next agent turn (or any edit) still carried the pre-insert revision and 409'd.
        dispatch({
          type: 'applied',
          revision: result.revision,
          canUndo: result.canUndo,
          canRedo: result.canRedo,
          diff: result.diff,
        });
      } catch (cause) {
        if (!isDraftScopeCurrent(activeScope)) return;
        if (cause instanceof ApiRequestError && cause.status === 409) {
          await reloadAfterConflict();
          return;
        }
        reportError(cause);
      }
    } finally {
      setBootstrapping(false);
      starterNodeBusyRef.current = false;
    }
  }, [
    captureDraftScope,
    chooseGraphId,
    exitNewDraft,
    isDraftScopeCurrent,
    preview.revision,
    refreshSkills,
    refreshWorkflows,
    reloadAfterConflict,
    reportError,
    workbench,
  ]);

  const handleCreateBlank = useCallback(async () => {
    await handleCreateWorkflow();
  }, [handleCreateWorkflow]);

  /** Instantiate a ready-made pipeline, then land on it. */
  const handleCreateFromTemplate = useCallback(
    async (templateId: string, name: string) => {
      setBuildJob(null);
      setBootstrapping(true);
      const startEpoch = draftEpochRef.current;
      const startedInNewDraft = newDraftRef.current;
      const startGraphId = activeGraphIdRef.current;
      const stillCurrent = (): boolean =>
        startedInNewDraft
          ? newDraftRef.current && draftEpochRef.current === startEpoch
          : !newDraftRef.current &&
            draftEpochRef.current === startEpoch &&
            activeGraphIdRef.current === startGraphId;
      try {
        let created: Awaited<ReturnType<typeof createWorkflow>>;
        try {
          created = await createWorkflow({ name, seed: 'template', templateId });
        } catch (cause) {
          if (stillCurrent()) reportError(cause);
          return;
        }
        if (!stillCurrent()) {
          // The operator switched away while the template row was being created; keep the row
          // in the list but do not hijack their canvas.
          void refreshWorkflows().catch(() => undefined);
          return;
        }
        exitNewDraft();
        chooseGraphId(created.workflow.graphId);
        const scope = captureDraftScope();
        try {
          await refreshWorkflows();
        } catch (cause) {
          if (scope !== null && isDraftScopeCurrent(scope)) reportError(cause);
        }
        if (scope === null || !isDraftScopeCurrent(scope)) return;
        try {
          const state = await workbench.reload();
          if (!isDraftScopeCurrent(scope)) return;
          dispatch(resetPreviewFromWorkbench(state));
        } catch (cause) {
          if (!isDraftScopeCurrent(scope)) return;
          adoptUnloadedGraphFallback(scope.graphId, cause);
        }
      } finally {
        setBootstrapping(false);
      }
    },
    [
      adoptUnloadedGraphFallback,
      captureDraftScope,
      chooseGraphId,
      exitNewDraft,
      isDraftScopeCurrent,
      refreshWorkflows,
      reportError,
      workbench,
    ],
  );

  /** Download the current workflow's credential-free v2 export as a JSON file. */
  const handleExportWorkflow = useCallback(async () => {
    const graphId = activeGraphIdRef.current;
    if (graphId === null || newDraftRef.current) {
      setToast('请先保存当前工作流再导出');
      return;
    }
    try {
      const exported = await exportWorkflow(graphId);
      const name = workflows.find((workflow) => workflow.graphId === graphId)?.name ?? 'workflow';
      if (typeof URL.createObjectURL === 'function') {
        const blob = new Blob([JSON.stringify(exported, null, 2)], {
          type: 'application/json',
        });
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = `${name}.json`;
        document.body.appendChild(link);
        link.click();
        link.remove();
        URL.revokeObjectURL(url);
      }
      setToast(`已导出工作流「${name}」`);
    } catch (cause) {
      reportError(cause);
    }
  }, [reportError, workflows]);

  /** Open a workflow just created by the import wizard (list + draft + URL all move). */
  const handleWorkflowImported = useCallback(
    async (imported: ImportWorkflowResult) => {
      setImportWizardOpen(false);
      setBuildJob(null);
      exitNewDraft();
      chooseGraphId(imported.graphId);
      const scope = captureDraftScope();
      if (scope === null) return;
      try {
        await refreshWorkflows();
      } catch (cause) {
        if (scope !== null && isDraftScopeCurrent(scope)) reportError(cause);
      }
      if (!isDraftScopeCurrent(scope)) return;
      // P2-9: suppress Canvas `autoRelax` for the import auto-tidy so the two writes cannot race.
      setAutoTidying(true);
      try {
        const state = await workbench.reload();
        if (!isDraftScopeCurrent(scope)) return;
        const prepared = await autoTidyMissingPositions(state, scope);
        if (prepared === null || !isDraftScopeCurrent(scope)) return;
        dispatch(resetPreviewFromWorkbench(prepared));
        // Fit the freshly imported graph; a draft that came with complete coordinates keeps
        // them and only frames the canvas.
        setFitViewKey((value) => value + 1);
        setToast(`已导入工作流「${imported.name}」`);
      } catch (cause) {
        if (!isDraftScopeCurrent(scope)) return;
        adoptUnloadedGraphFallback(scope.graphId, cause);
      } finally {
        setAutoTidying(false);
      }
    },
    [
      adoptUnloadedGraphFallback,
      autoTidyMissingPositions,
      captureDraftScope,
      chooseGraphId,
      exitNewDraft,
      isDraftScopeCurrent,
      refreshWorkflows,
      reportError,
      workbench,
    ],
  );

  /**
   * Upload one or more shared material files.
   *
   * Bytes go to the signed target and only the readable metadata plus the resulting URI are
   * recorded, so the blackboard stays a small JSON document no matter how large the file is.
   * `options.replaceSlotId` replaces an existing slot's file in place (same name, new URI +
   * sha256 so downstream caches recompute); `options.slotId` fills a pending slot.
   */
  const handleUploadSharedAssets = useCallback(
    async (files: File[], options: SharedAssetUploadOptions = {}) => {
      if (viewingSnapshotRef.current) return;
      const scope = captureDraftScope();
      if (scope === null) return;
      if (files.length === 0) return;
      // An upload is its own proposal; cancel a pending debounced blackboard edit so the two
      // snapshots cannot race and overwrite each other (Issue #33 P2-3).
      if (blackboardTimer.current !== null) {
        clearTimeout(blackboardTimer.current);
        blackboardTimer.current = null;
      }
      try {
        let next = normalizeBlackboard(
          blackboard ?? { version: 0, contentHash: '', entries: {}, assetUris: {} },
        );
        for (let index = 0; index < files.length; index += 1) {
          const file = files[index];
          if (file === undefined) continue;
          const contentType = file.type === '' ? 'application/octet-stream' : file.type;
          const target = await createUploadTarget({ fileName: file.name, contentType });
          if (!isDraftScopeCurrent(scope)) return;
          await uploadStorageBytes(target.uploadUrl, file, contentType);
          if (!isDraftScopeCurrent(scope)) return;
          const contentSha256 = await sha256Hex(file);
          if (!isDraftScopeCurrent(scope)) return;

          // Only the first file targets a specific/replacement slot; the rest become new slots.
          const first = index === 0;
          const current = normalizeBlackboard(next);
          const targetedId = first ? (options.replaceSlotId ?? options.slotId) : undefined;
          const targeted =
            targetedId === undefined
              ? undefined
              : current.assets.find((asset) => asset.slotId === targetedId);
          const slotId =
            targetedId ??
            `slot-${typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function' ? crypto.randomUUID() : String(Date.now())}`;
          const name = targeted?.name ?? (first ? options.name ?? file.name : file.name);
          const purpose = targeted?.purpose ?? (first ? options.purpose : undefined);
          const asset: SharedAssetMeta = {
            slotId,
            name,
            uploaded: true,
            uri: target.storageUri,
            mimeType: contentType,
            sizeBytes: file.size,
            ...(purpose === undefined || purpose === '' ? {} : { purpose }),
            ...(contentSha256 === undefined ? {} : { contentSha256 }),
          };
          const assets = [...current.assets.filter((entry) => entry.slotId !== slotId), asset];
          next = {
            ...current,
            assets,
            assetUris: { ...current.assetUris, [name]: target.storageUri },
          };
        }
        if (!isDraftScopeCurrent(scope)) return;
        const pauseExternalSync = pauseMigrationDraftForExternalSync(scope);
        draftEditEpochRef.current += 1;
        workbench.setBlackboard(next);
        if (pauseExternalSync) return;
        // A manual upload is a real write, not an AI proposal: persist it immediately so it
        // survives a refresh instead of waiting on a preview sheet the operator must apply.
        persistSharedSettings(next, '上传共享素材');
      } catch (cause) {
        if (!isDraftScopeCurrent(scope)) return;
        reportError(cause);
      }
    },
    [
      blackboard,
      captureDraftScope,
      isDraftScopeCurrent,
      pauseMigrationDraftForExternalSync,
      persistSharedSettings,
      reportError,
      workbench,
    ],
  );

  /** Reveal one sensitive parameter's plaintext for the transient eye toggle (never cached). */
  const handleRevealSecret = useCallback(
    async (key: string): Promise<string> => {
      const scope = captureDraftScope();
      if (scope === null) return '';
      const revealed = await revealSharedSecret(key, scope.graphId);
      if (!isDraftScopeCurrent(scope)) return '';
      return revealed.value ?? '';
    },
    [captureDraftScope, isDraftScopeCurrent],
  );

  /**
   * Save a sensitive value to the vault, then point `secretRefs` at the bumped version.
   *
   * The plaintext only ever travels inside this call; the blackboard JSON receives the vault
   * pointer (`{vaultId, version, filled:true}`) and never the value itself.
   */
  const handleSaveSecret = useCallback(
    async (key: string, value: string, previousKey?: string): Promise<void> => {
      if (viewingSnapshotRef.current) return;
      const scope = captureDraftScope();
      if (scope === null) return;
      if (graph === null) return;
      const prev = previousKey ?? key;
      const base = normalizeBlackboard(
        blackboard ?? { version: 0, contentHash: '', entries: {}, assetUris: {} },
      );
      const vaultId =
        base.secretRefs[prev]?.vaultId ??
        (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
          ? crypto.randomUUID()
          : `vault-${String(Date.now())}`);
      try {
        const saved = await saveSharedSecret(vaultId, value);
        if (!isDraftScopeCurrent(scope)) return;
        const current = normalizeBlackboard(workbench.blackboard ?? base);
        const entries = { ...current.entries };
        const secretRefs = { ...current.secretRefs };
        let params = [...current.params];
        if (prev !== key) {
          delete entries[prev];
          delete secretRefs[prev];
        }
        delete entries[key];
        params = withSavedSecretMeta(params, key, prev);
        secretRefs[key] = {
          vaultId: saved.vaultId,
          version: saved.version,
          filled: saved.filled,
        };
        const next: BlackboardSnapshot = { ...current, entries, params, secretRefs };
        const pauseExternalSync = pauseMigrationDraftForExternalSync(scope);
        draftEditEpochRef.current += 1;
        workbench.setBlackboard(next);
        if (pauseExternalSync) return;
        // The `secretRefs` pointer rides the whole-draft save, not a `setBlackboard` mutation:
        // the mutation fold preserves existing refs but cannot introduce a new/renamed one, so
        // `PUT /workbench` is the path that persists the vault pointer alongside the metadata.
        await saveWorkbench({
          graph,
          blackboard: next,
          positions: workbench.positions,
          baseRevision: preview.revision,
          graphId: scope.graphId,
        });
        if (!isDraftScopeCurrent(scope)) return;
        const state = await workbench.reload();
        if (!isDraftScopeCurrent(scope)) return;
        dispatch({
          type: 'reset',
          revision: state.revision,
          canUndo: state.canUndo,
          canRedo: state.canRedo,
        });
      } catch (cause) {
        if (!isDraftScopeCurrent(scope)) return;
        if (cause instanceof ApiRequestError && cause.status === 409) {
          await reloadAfterConflict();
          return;
        }
        reportError(cause);
      }
    },
    [
      blackboard,
      captureDraftScope,
      graph,
      isDraftScopeCurrent,
      pauseMigrationDraftForExternalSync,
      preview.revision,
      reloadAfterConflict,
      reportError,
      workbench,
    ],
  );

  /**
   * Rename a sensitive parameter without re-entering its value (Issue #33 P1-1).
   *
   * `withRenamedSecret` migrates the original `{vaultId, version, filled}` pointer and the
   * parameter metadata to the new key. No vault write happens; the pointer move is persisted
   * through `PUT /workbench`, the whole-draft save that carries `secretRefs`.
   */
  const handleRenameSecret = useCallback(
    async (oldKey: string, newKey: string): Promise<void> => {
      if (viewingSnapshotRef.current) return;
      const scope = captureDraftScope();
      if (scope === null) return;
      if (graph === null || oldKey === newKey) return;
      const base = normalizeBlackboard(
        blackboard ?? { version: 0, contentHash: '', entries: {}, assetUris: {} },
      );
      const vaultId =
        base.secretRefs[oldKey]?.vaultId ??
        (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
          ? crypto.randomUUID()
          : `vault-${String(Date.now())}`);
      try {
        const current = normalizeBlackboard(workbench.blackboard ?? base);
        const next = withRenamedSecret(current, { oldKey, newKey, vaultId });
        const pauseExternalSync = pauseMigrationDraftForExternalSync(scope);
        draftEditEpochRef.current += 1;
        workbench.setBlackboard(next);
        if (pauseExternalSync) return;
        await saveWorkbench({
          graph,
          blackboard: next,
          positions: workbench.positions,
          baseRevision: preview.revision,
          graphId: scope.graphId,
        });
        if (!isDraftScopeCurrent(scope)) return;
        const state = await workbench.reload();
        if (!isDraftScopeCurrent(scope)) return;
        dispatch({
          type: 'reset',
          revision: state.revision,
          canUndo: state.canUndo,
          canRedo: state.canRedo,
        });
      } catch (cause) {
        if (!isDraftScopeCurrent(scope)) return;
        if (cause instanceof ApiRequestError && cause.status === 409) {
          await reloadAfterConflict();
          return;
        }
        reportError(cause);
      }
    },
    [
      blackboard,
      captureDraftScope,
      graph,
      isDraftScopeCurrent,
      pauseMigrationDraftForExternalSync,
      preview.revision,
      reloadAfterConflict,
      reportError,
      workbench,
    ],
  );

  /**
   * Replace an artifact with a local file.
   *
   * Upload first, then name the URI: the control plane never buffers an image inside a JSON
   * request, and the artifact row keeps pointing at storage rather than at a blob.
   */
  const handleReplaceArtifact = useCallback(
    (nodeId: string, file: File): Promise<void> => {
      if (viewingSnapshotRef.current) return Promise.resolve();
      const write = (async () => {
      const artifact = run?.nodes.find((node) => node.nodeId === nodeId)?.artifact;
      const artifactId = artifact?.artifactId;
      if (artifactId === undefined) return;
      try {
        const contentType = file.type === '' ? 'application/octet-stream' : file.type;
        const target = await createUploadTarget({ fileName: file.name, contentType });
        await uploadStorageBytes(target.uploadUrl, file, contentType);
        await saveArtifactVersion(artifactId, {
          storageUri: target.storageUri,
          // Preserve the artifact's media kind: replacing a PDF must not turn it into an
          // image row, or the card and downstream step read the wrong type.
          type: artifact?.type ?? 'image',
          summary: file.name,
          sizeBytes: file.size,
          mimeType: file.type === '' ? 'application/octet-stream' : file.type,
        });
        delete previewReqSeqRef.current[nodeId];
        dispatchPreviewCache({ type: 'forget', nodeId });
        // The replacement changes which row the node resolves to, and that row is what both
        // the preview and the review modal read from. Previewing with the id this closure
        // still holds asks for the row that was just superseded, so the view is fetched first
        // and the preview follows the row it now names.
        const refreshed = await refreshRun();
        const savedId = refreshed?.nodes.find((node) => node.nodeId === nodeId)?.artifact
          ?.artifactId;
        if (savedId !== undefined) handleLoadPreview(nodeId, savedId);
      } catch (cause) {
        reportError(cause);
      }
      })();
      pendingWrites.current[nodeId] = write;
      void write.finally(() => {
        if (pendingWrites.current[nodeId] === write) delete pendingWrites.current[nodeId];
      });
      return write;
    },
    [handleLoadPreview, refreshRun, reportError, run],
  );

  /**
   * Drop the manual row so the AI original is what downstream sees again.
   *
   * Tracked like the other two writes: "恢复 AI 原图" is often followed at once by an
   * approval, and releasing the node before the manual row is gone would hand downstream the
   * very version the operator just discarded.
   */
  const handleRestoreArtifact = useCallback(
    (nodeId: string): Promise<void> => {
      if (viewingSnapshotRef.current) return Promise.resolve();
      const artifactId = run?.nodes.find((node) => node.nodeId === nodeId)?.artifact?.artifactId;
      if (artifactId === undefined) return Promise.resolve();
      const write = (async () => {
      try {
        await restoreArtifactVersion(artifactId);
        delete previewReqSeqRef.current[nodeId];
        dispatchPreviewCache({ type: 'forget', nodeId });
        // Same reason as the replace path: restoring deletes the manual row, and both the
        // modal's "manual" flag and the artifact id to preview live in the refreshed view.
        const refreshed = await refreshRun();
        const restoredId = refreshed?.nodes.find((node) => node.nodeId === nodeId)?.artifact
          ?.artifactId;
        if (restoredId !== undefined) handleLoadPreview(nodeId, restoredId);
      } catch (cause) {
        reportError(cause);
      }
      })();
      pendingWrites.current[nodeId] = write;
      void write.finally(() => {
        if (pendingWrites.current[nodeId] === write) delete pendingWrites.current[nodeId];
      });
      return write;
    },
    [handleLoadPreview, refreshRun, reportError, run],
  );

  /**
   * Persist the text review's edited body as this artifact's manual version.
   *
   * Same three steps as `handleReplaceArtifact` — upload the bytes, name the URI, then
   * re-read the preview — because a text body is still bytes and the control plane must not
   * buffer it inside JSON. The body saved is the one the modal last reported through
   * `onChange`; a save that fires without any edit has nothing to write and returns.
   */
  const handleSaveArtifactText = useCallback(
    (nodeId: string): Promise<void> => {
      if (viewingSnapshotRef.current) return Promise.resolve();
      const text = textDrafts.current[nodeId];
      if (text === undefined) return Promise.resolve();
      const artifactId = run?.nodes.find((node) => node.nodeId === nodeId)?.artifact?.artifactId;
      if (artifactId === undefined) return Promise.resolve();
      // Save in the artifact's own media kind: a JSON body must go back as `json`/`.json`, a
      // plain text body as `text`/`.txt`, and only markdown as `markdown`/`.md`. Hardcoding
      // markdown turned every edited JSON or text artifact into a markdown row.
      const foundNode = graph?.nodes.find((candidate) => candidate.id === nodeId);
      const media = foundNode !== undefined && foundNode.nodeType === 'artifact' ? foundNode.dataType.media : undefined;
      const spec =
        media === 'json'
          ? { fileName: `${nodeId}.json`, contentType: 'application/json', type: 'json' as const }
          : media === 'text'
            ? { fileName: `${nodeId}.txt`, contentType: 'text/plain', type: 'text' as const }
            : { fileName: `${nodeId}.md`, contentType: 'text/markdown', type: 'markdown' as const };
      const write = (async () => {
      try {
        const bytes = new TextEncoder().encode(text);
        const target = await createUploadTarget({
          fileName: spec.fileName,
          contentType: spec.contentType,
        });
        await uploadStorageBytes(target.uploadUrl, bytes, spec.contentType);
        await saveArtifactVersion(artifactId, {
          storageUri: target.storageUri,
          type: spec.type,
          summary: text.split('\n')[0]?.slice(0, 80) ?? '',
          sizeBytes: bytes.byteLength,
          mimeType: spec.contentType,
        });
        delete textDrafts.current[nodeId];
        delete previewReqSeqRef.current[nodeId];
        dispatchPreviewCache({ type: 'forget', nodeId });
        handleLoadPreview(nodeId);
      } catch (cause) {
        reportError(cause);
      }
      })();
      pendingWrites.current[nodeId] = write;
      void write.finally(() => {
        if (pendingWrites.current[nodeId] === write) delete pendingWrites.current[nodeId];
      });
      return write;
    },
    [graph, handleLoadPreview, reportError, run],
  );

  const openReview = useCallback(
    (nodeId: string) => {
      // A per-item concurrency output opens the batch review console for its consumer step,
      // not the single-artifact modal: the operator's job there is to work through the list.
      const lane = concurrencyLanes.find((candidate) =>
        candidate.outputArtifactIds.includes(nodeId),
      );
      if (lane !== undefined) {
        setReviewConsoleNodeId(lane.stepId);
        return;
      }
      setReviewInitialTab(undefined);
      setReviewNodeId(nodeId);
      handleLoadPreview(nodeId);
    },
    [concurrencyLanes, handleLoadPreview],
  );

  /** 复制产物的可读内容（文本或 JSON 序列化）到剪贴板。 */
  const handleCopyArtifactText = useCallback(
    (nodeId: string) => {
      const preview = previews[nodeId];
      const artifact = run?.nodes.find((node) => node.nodeId === nodeId)?.artifact;
      const value =
        preview?.text ??
        (preview?.json === undefined ? undefined : JSON.stringify(preview.json, null, 2)) ??
        artifact?.summary;
      if (value === undefined || value === '') return;
      void navigator.clipboard?.writeText(value).then(() => setToast('已复制文案')).catch(() => {});
    },
    [previews, run],
  );

  /**
   * 打开审校大弹窗的「对比 AI 原稿」页签。AI 原稿基线由统一的 `useEffect`（依赖
   * reviewNodeId / aiOriginalArtifactId / activeRunId）拉取，这里只负责定位页签。
   */
  const handleOpenCompareOriginal = useCallback(
    (nodeId: string) => {
      setReviewNodeId(nodeId);
      setReviewInitialTab('compare');
      handleLoadPreview(nodeId);
    },
    [handleLoadPreview],
  );

  /** 打开分支对比弹窗：取该产物所在图片组，并预取各候选的预览图。 */
  const handleOpenBranchCompare = useCallback(
    (nodeId: string) => {
      if (graph === null) return;
      const branchCandidatesByNode: Record<string, string[]> = {};
      for (const node of run?.nodes ?? []) {
        const candidates = node.awaitingApproval?.branchCandidates;
        if (candidates !== undefined && candidates.length > 0) {
          branchCandidatesByNode[node.nodeId] = candidates;
        }
      }
      const group = groupForArtifact(
        groupImageCandidates(graph.nodes, graph.edges, branchCandidatesByNode),
        nodeId,
      );
      if (group === undefined) return;
      setBranchCompare({ nodeIds: group.nodeIds, currentId: nodeId });
      for (const id of group.nodeIds) {
        if (previews[id]?.url === undefined && previewErrors[id] === undefined) {
          handleLoadPreview(id);
        }
      }
    },
    [graph, run, previews, previewErrors, handleLoadPreview],
  );

  /** 人工接力：用人工产物替代失败步骤产出，成功后跟随新 Run。 */
  const handleRelayStep = useCallback(
    async (nodeId: string, payload: RelayPayload) => {
      if (viewingSnapshotRef.current) return;
      const sourceRunId = runId;
      if (sourceRunId === null) return;
      const scope = captureDraftScope();
      if (scope === null) return;
      try {
        const result = await submitRelay(sourceRunId, nodeId, payload);
        if (result.runId === undefined || result.runId === '') return;
        if (!isDraftScopeCurrent(scope)) return;
        if (selectedRunIdRef.current !== sourceRunId) return;
        setSelectedRunId(result.runId);
        const page = await listRuns({ graphId: scope.graphId });
        if (!isDraftScopeCurrent(scope)) return;
        setRuns(page.runs);
        setRunHistory(page.runs);
        setRunCursor(page.nextCursor ?? null);
      } catch (cause) {
        if (!isDraftScopeCurrent(scope)) return;
        reportError(cause);
        // 上抛，让 useRelay 判定失败（返回 false）并保留用户手填内容。
        throw cause;
      }
    },
    [captureDraftScope, isDraftScopeCurrent, reportError, runId],
  );

  const handleDownloadZip = useCallback(async () => {
    if (runId === null) return;
    // Fetched with the operator token and saved from a blob. A plain `open(url)` would be a
    // fresh top-level navigation, which carries no `Authorization` header — the route would
    // answer 401 and the operator would get an error page instead of a file.
    try {
      const response = await fetch(`/api/runs/${encodeURIComponent(runId)}/deliverables.zip`, {
        headers: { authorization: `Bearer ${operatorToken()}` },
      });
      if (!response.ok) throw new Error(`下载失败（HTTP ${String(response.status)}）`);
      const blob = await response.blob();
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = `deliverables-${runId.slice(0, 8)}.zip`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
    } catch (error) {
      setShellError(error instanceof Error ? error.message : String(error));
    }
  }, [runId]);

  const focusNextApproval = useCallback(() => {
    // Cycle through the pending list: the badge is a tour, not a jump back to the first item.
    const next = nextApprovalTarget(pendingApprovals, lastApprovalKeyRef.current);
    if (next === null) return;
    lastApprovalKeyRef.current = approvalKey(next);
    // A pending approval belongs to a live run. If the operator is in a read-only history
    // replay of a different run, leave it first (returning to the editable workbench) before
    // selecting the live run (Issue #122 review P1-2).
    if (historyMode && next.runId !== viewMode.location.runId) {
      viewMode.returnToDraft(activeGraphIdRef.current);
      setSnapshotGraph(null);
      setSnapshotVersion(null);
      setSnapshotRunId(null);
      setVerifiedHistoryRunId(null);
    }
    if (next.runId !== selectedRunId) setSelectedRunId(next.runId);
    setSelectedNodeId(next.artifactNodeId);
    // Browser interruptions open their own layer instead of the artifact review modal.
    if (next.checkpointKind === 'browser_login') setLoginDrawer(next);
    else if (next.checkpointKind === 'local_network_access') setLocalAccessDialog(next);
    else if (next.checkpointKind === 'sensitive_action') setSensitiveActionDialog(next);
    // The drawer and the agent panel share the right edge; keep only the drawer.
    setAgentPanelOpen(false);
    // The card the drawer describes is the artifact node; a decision checkpoint that has no
    // artifact card yet falls back to the step that is waiting on it.
    const targetNodeId =
      graph !== null && graph.nodes.some((node) => node.id === next.artifactNodeId)
        ? next.artifactNodeId
        : next.nodeId;
    focusNonceRef.current += 1;
    setFocusRequest({ nodeId: targetNodeId, nonce: focusNonceRef.current });
  }, [graph, pendingApprovals, selectedRunId, historyMode, viewMode.returnToDraft, viewMode.location.runId]);

  // Once nothing is pending the cycle starts over from the first item next time.
  useEffect(() => {
    if (pendingApprovals.length === 0) lastApprovalKeyRef.current = null;
  }, [pendingApprovals.length]);

  /** Open the login drawer for a step card that shows the "需要登录验证" prompt. */
  /**
   * Stable `onClose` callbacks for the dialogs that register an Escape scope.
   *
   * Passing an inline arrow made the reference change on every parent render — and this
   * component re-renders every five seconds while a run is open (the runs poll). A dialog whose
   * Escape effect depended on `onClose` re-ran, popped and re-pushed its scope, and ended up
   * above the Live View modal nested inside it; one Escape then closed the whole settings
   * dialog instead of just the login window. The callbacks are therefore memoised, and the
   * dialogs also pin their effect to mount-only, so either fix alone would be enough.
   */
  const closeSettings = useCallback(() => {
    setView('workbench');
    setSettingsSection('models');
    setSettingsFocusProfileKey(undefined);
    // Best-effort refresh: the pre-run check reads these two, and a credential or account
    // saved in the dialog must be visible to the next click on 运行 without a page reload.
    void getSettings()
      .then((next) => setSettings(next))
      .catch(() => undefined);
    void reloadBrowserProfiles();
    // Same contract for the model catalogue: a channel or model saved in the centre must be
    // what the next drawer open offers, not the list the workbench read at boot.
    reloadModelCatalog();
    // Same best-effort contract for the egress snapshot: a proxy node or rule saved in the
    // settings centre has to reach the next click on 运行.
    void refreshProxyFacts();
    // Server names edited in the MCP section must reach the canvas cards without a reload.
    void reloadMcpServerNames();
  }, [reloadBrowserProfiles, refreshProxyFacts, reloadModelCatalog, reloadMcpServerNames]);

  const closeLoginDrawer = useCallback(() => {
    setLoginHandbackPendingMarker(null);
    clearLoginHandbackQueued();
    setLoginDrawer((current) => {
      if (current !== null) dismissedCheckpointsRef.current.add(pendingCheckpointKey(current));
      return null;
    });
  }, [clearLoginHandbackQueued, setLoginHandbackPendingMarker]);

  const closeLocalAccessDialog = useCallback(() => {
    setLocalAccessDialog((current) => {
      if (current !== null) dismissedCheckpointsRef.current.add(pendingCheckpointKey(current));
      return null;
    });
  }, []);

  const closeSensitiveActionDialog = useCallback(() => {
    setSensitiveActionDialog((current) => {
      if (current !== null) dismissedCheckpointsRef.current.add(pendingCheckpointKey(current));
      return null;
    });
  }, []);

  const openLoginForNode = useCallback(
    (nodeId: string) => {
      const candidates = pendingApprovals.filter(
        (entry) => entry.nodeId === nodeId && entry.checkpointKind === 'browser_login',
      );
      // The same step can be parked in several runs at once; the card the operator clicked
      // belongs to the run on screen, so prefer that one instead of an arbitrary older run.
      const match =
        candidates.find((entry) => entry.runId === selectedRunId) ?? candidates[0];
      if (match !== undefined) {
        setLoginDrawer(match);
        return;
      }
      // The SSE stream can deliver `checkpoint_waiting` before the 5s pending poll lands.
      // Build the drawer payload straight from the live stream so the card is never a dead end.
      const live = streams[nodeId];
      const checkpoint = live?.checkpoint;
      if (checkpoint?.checkpointKind === 'browser_login') {
        setLoginDrawer(
          approvalFromCheckpoint(nodeId, checkpoint, selectedRunId, live?.attempt ?? 1),
        );
        return;
      }
      setShellError('该登录断点已结束或尚未同步，请稍后在待办中重试');
    },
    [pendingApprovals, selectedRunId, streams],
  );

  /** Open the dialog for a non-login browser interruption triggered from a step card. */
  const openInterruptionForNode = useCallback(
    (nodeId: string, checkpoint: NonNullable<NodeStream['checkpoint']>) => {
      const kind = checkpoint.checkpointKind;
      if (kind === 'browser_login') {
        openLoginForNode(nodeId);
        return;
      }
      // A non-login checkpoint that timed out and was suspended has no live container to
      // answer; do not open a dialog whose buttons can only 404.
      if (checkpoint.suspended === true) return;
      const candidates = pendingApprovals.filter(
        (entry) => entry.nodeId === nodeId && entry.checkpointKind === kind,
      );
      const match = candidates.find((entry) => entry.runId === selectedRunId) ?? candidates[0];
      // Same SSE-vs-poll race as login: use the live checkpoint when pending has not synced.
      const approval =
        match ?? approvalFromCheckpoint(nodeId, checkpoint, selectedRunId, streams[nodeId]?.attempt ?? 1);
      if (kind === 'local_network_access') setLocalAccessDialog(approval);
      else if (kind === 'sensitive_action') setSensitiveActionDialog(approval);
    },
    [pendingApprovals, openLoginForNode, selectedRunId, streams],
  );

  /** Open the read-only Live Watch for a running browser step (Issue #23 WP3). */
  const openLiveWatchForNode = useCallback(
    (nodeId: string, sessionId?: string) => {
      const sid = sessionId ?? streams[nodeId]?.browserSessionId;
      if (sid === undefined) return;
      setLiveWatch({ nodeId, sessionId: sid });
    },
    [streams],
  );

  /**
   * Open the window for a stalled / operator_takeover checkpoint (Issue #23 WP2/WP4).
   * An operator takeover is an interactive Live Watch; a stalled step gets the 2A decision window.
   */
  const openStalledForNode = useCallback(
    (nodeId: string, checkpoint: NonNullable<NodeStream['checkpoint']>) => {
      if (checkpoint.checkpointKind === 'operator_takeover') {
        const sid = checkpoint.browserSessionId ?? streams[nodeId]?.browserSessionId;
        if (sid !== undefined) setLiveWatch({ nodeId, sessionId: sid });
        return;
      }
      setStalledDialog({ nodeId, checkpoint });
    },
    [streams],
  );

  /** Re-read the pending-approval badge after a checkpoint is resolved elsewhere (abort/login). */
  const refreshPendingApprovals = useCallback(async () => {
    const scope = captureDraftScope();
    if (scope === null) return;
    try {
      const pending = await listPendingApprovals(scope.graphId);
      if (!isDraftScopeCurrent(scope)) return;
      setPendingApprovals(
        pending.approvals.filter((entry) => !isHiddenSuspendedInterruption(entry)),
      );
    } catch {
      // A transient poll failure is not worth a toast; the poll retries on its own.
    }
  }, [captureDraftScope, isDraftScopeCurrent]);

  /* ------------------------------------------------------------------ *
   * Issue #206: migrate from external assistant (desktop local channel)
   * ------------------------------------------------------------------ */

  const streamsRef = useRef(streams);
  streamsRef.current = streams;
  /** Which run produced `streams`, so a notification never reads another run's checkpoint. */
  const streamsRunIdRef = useRef<string | null>(null);
  streamsRunIdRef.current = canvasRun?.runId ?? null;
  const pendingApprovalsRef = useRef(pendingApprovals);
  pendingApprovalsRef.current = pendingApprovals;

  /** Refresh pending/ready secret rows from the existing operator environment API. */
  const refreshMigrationSecretsNow = useCallback(async (): Promise<void> => {
    const status = migrationStatusRef.current;
    if (status?.enabled !== true) return;
    const sessionEpoch = migrationSessionEpochRef.current;
    const sessionKey = migrationSessionKeyRef.current;
    const seq = ++migrationSecretsReqSeqRef.current;
    const isCurrent = (): boolean =>
      appMountedRef.current &&
      seq === migrationSecretsReqSeqRef.current &&
      sessionEpoch === migrationSessionEpochRef.current &&
      sessionKey === migrationSessionKeyRef.current &&
      migrationStatusRef.current?.enabled === true;
    let variables: EnvironmentVariableMeta[];
    try {
      const response = await listEnvironmentVariables();
      variables = response.variables;
    } catch {
      if (!isCurrent()) return;
      // Keep the last rows on screen; a gentle inline notice tells the operator to retry.
      setMigrationSecretsWarning('密钥列表刷新失败，当前显示上次结果，请稍后重试。');
      return;
    }
    if (!isCurrent()) return;
    const currentStatus = migrationStatusRef.current;
    if (currentStatus?.enabled !== true) return;
    const importedKeys = new Set(importedMigrationKeysRef.current);
    for (const item of currentStatus.recentActivities ?? []) {
      if (item.kind !== 'secret_imported') continue;
      const match = /^已盲导入敏感变量\s+(.+)$/u.exec(item.message);
      if (match?.[1] !== undefined) importedKeys.add(match[1].trim());
    }
    const byKey = new Map(variables.map((variable) => [variable.key, variable]));
    // The latest metadata is authoritative: a key whose placeholder is still pending or
    // unfilled must surface as pending even if an older import activity marked it ready.
    for (const key of Array.from(importedKeys)) {
      const variable = byKey.get(key);
      if (variable === undefined) {
        // A full successful list no longer contains this key: it was deleted server-side, so
        // do not keep claiming it is ready (activity timeline history remains untouched).
        importedKeys.delete(key);
        importedMigrationKeysRef.current.delete(key);
      } else if (variable.status === 'pending' || !variable.filled) {
        importedKeys.delete(key);
        importedMigrationKeysRef.current.delete(key);
      }
    }
    const pending: MigrationSecretRow[] = variables
      .filter(
        (variable) =>
          !importedKeys.has(variable.key) &&
          isMigrationRelevantPendingSecret(variable, currentStatus),
      )
      .map((variable) => {
        const graphId = migrationMatchingWorkflowId(variable, currentStatus);
        return {
          key: variable.key,
          status: 'pending',
          ...(variable.description === undefined ? {} : { description: variable.description }),
          version: variable.version,
          ...(graphId === undefined ? {} : { graphId }),
        };
      });
    const ready: MigrationSecretRow[] = Array.from(importedKeys).flatMap((key) => {
      const variable = byKey.get(key);
      if (variable === undefined) return [];
      const graphId = migrationMatchingWorkflowId(variable, currentStatus);
      return [
        {
          key,
          status: 'ready' as const,
          ...(variable.description === undefined ? {} : { description: variable.description }),
          version: variable.version,
          ...(graphId === undefined ? {} : { graphId }),
        },
      ];
    });
    setMigrationPendingSecrets(pending);
    setMigrationReadySecrets(ready);
    setMigrationSecretsWarning(null);
  }, []);

  const refreshMigrationSecrets = useCallback(async (): Promise<void> => {
    if (migrationStatusRef.current?.enabled !== true) return;
    migrationSecretsInFlightRef.current += 1;
    try {
      await refreshMigrationSecretsNow();
    } finally {
      migrationSecretsInFlightRef.current -= 1;
    }
  }, [refreshMigrationSecretsNow]);

  const refreshMigrationStatus = useCallback(async (): Promise<MigrationChannelStatus | null> => {
    if (!migrationCapable) return null;
    const epoch = migrationSessionEpochRef.current;
    const seq = ++migrationStatusReqSeqRef.current;
    try {
      const status = await getMigrationChannelStatus();
      if (
        !appMountedRef.current ||
        seq !== migrationStatusReqSeqRef.current ||
        epoch !== migrationSessionEpochRef.current
      ) {
        return null;
      }
      if (status !== null && status !== undefined) {
        applyMigrationStatus(status);
        return status;
      }
      return null;
    } catch {
      return null;
    }
  }, [applyMigrationStatus, migrationCapable]);

  const refreshMigrationRuns = useCallback(async (): Promise<void> => {
    const graphId = activeGraphIdRef.current;
    if (graphId === null) return;
    const scope = captureDraftScope();
    const sessionEpoch = migrationSessionEpochRef.current;
    const sessionKey = migrationSessionKeyRef.current;
    const seq = ++migrationRunsReqSeqRef.current;
    const isCurrent = (): boolean =>
      appMountedRef.current &&
      seq === migrationRunsReqSeqRef.current &&
      sessionEpoch === migrationSessionEpochRef.current &&
      sessionKey === migrationSessionKeyRef.current &&
      (scope === null || isDraftScopeCurrent(scope));
    try {
      const page = await listRuns({ graphId });
      if (!isCurrent()) return;
      setRuns(page.runs);
      setRunHistory(page.runs);
      setRunCursor(page.nextCursor ?? null);
    } catch {
      if (!isCurrent()) return;
      // A transient run-list refresh failure must not disrupt the canvas.
    }
    if (!isCurrent()) return;
    void refreshRun();
    void refreshPendingApprovals();
  }, [captureDraftScope, isDraftScopeCurrent, refreshPendingApprovals, refreshRun]);

  const migrationDraftReload = useCallback(
    async (
      graphId: string,
      title: string,
      options?: { manual?: boolean; guard?: () => boolean },
    ): Promise<boolean> => {
      const scope = captureDraftScope();
      if (scope === null || scope.graphId !== graphId) return false;
      const manual = options?.manual === true;
      const guard = options?.guard;
      const startedEditEpoch = draftEditEpochRef.current;
      const sessionEpoch = migrationSessionEpochRef.current;
      const sessionKey = migrationSessionKeyRef.current;
      if (!manual && isMigrationDraftWritePaused(scope)) return false;
      const isCurrent = (): boolean =>
        appMountedRef.current &&
        isDraftScopeCurrent(scope) &&
        sessionEpoch === migrationSessionEpochRef.current &&
        sessionKey === migrationSessionKeyRef.current &&
        (guard === undefined || guard());
      setAutoTidying(true);
      try {
        const state = await getWorkbench(graphId);
        if (!isCurrent()) return false;
        if (state.graph.graphId !== graphId) return false;
        if (!manual && isMigrationDraftWritePaused(scope)) return false;
        const currentDraft = workbenchRef.current;
        if (currentDraft.graph?.graphId !== graphId || currentDraft.blackboard === null) {
          return false;
        }
        const editChanged = draftEditEpochRef.current !== startedEditEpoch;
        if (editChanged || (!manual && currentDraft.dirty)) {
          pauseMigrationDraftWrites(scope, title);
          return false;
        }
        const layoutGuard = (): boolean =>
          isCurrent() &&
          draftEditEpochRef.current === startedEditEpoch &&
          (manual || !isMigrationDraftWritePaused(scope));
        const prepared = await autoTidyMissingPositions(state, scope, layoutGuard);
        if (prepared === null) {
          if (
            isCurrent() &&
            (draftEditEpochRef.current !== startedEditEpoch || workbenchRef.current.dirty)
          ) {
            pauseMigrationDraftWrites(scope, title);
          }
          return false;
        }
        if (!isCurrent() || draftEditEpochRef.current !== startedEditEpoch) {
          if (isCurrent() && workbenchRef.current.dirty) {
            pauseMigrationDraftWrites(scope, title);
          }
          return false;
        }
        applyWorkbenchSnapshot(prepared);
        dispatch(resetPreviewFromWorkbench(prepared));
        setMigrationDraftNotice(null);
        migrationDraftPauseRef.current = null;
        setToast(`已同步外部助手更新的工作流「${title}」`);
        return true;
      } catch (cause) {
        if (!isCurrent()) return false;
        reportError(cause);
        return false;
      } finally {
        if (appMountedRef.current) setAutoTidying(false);
      }
    },
    [
      applyWorkbenchSnapshot,
      autoTidyMissingPositions,
      captureDraftScope,
      dispatch,
      isDraftScopeCurrent,
      isMigrationDraftWritePaused,
      pauseMigrationDraftWrites,
      reportError,
    ],
  );

  migrationDraftReloadRef.current = migrationDraftReload;

  const migrationSwitchWorkflow = useCallback(
    async (graphId: string, title: string, guard?: () => boolean): Promise<boolean> => {
      if (guard !== undefined && !guard()) return false;
      const switchingFromTempShell = draftSwitchScopeRef.current !== null;
      const committedRollback =
        switchingFromTempShell && lastCommittedRollbackRef.current !== null
          ? lastCommittedRollbackRef.current
          : captureCommittedRollback();
      if (!switchingFromTempShell) lastCommittedRollbackRef.current = committedRollback;
      const {
        graphId: previousGraphId,
        url: previousUrl,
        newDraft: previousNewDraft,
        state: previousState,
        dirty: previousDirty,
        runId: previousRunId,
        pause: previousPause,
        notice: previousNotice,
      } = committedRollback;
      setBuildJob(null);
      exitNewDraft();
      chooseGraphId(graphId);
      setSelectedRunId(null);
      selectedRunIdRef.current = null;
      setSelectedNodeId(null);
      setSelectedEdgeId(null);
      setDrawerTab(null);
      setAgentPanelOpen(false);
      setReviewConsoleNodeId(null);
      setLoginDrawer(null);
      setLocalAccessDialog(null);
      setSensitiveActionDialog(null);
      setLiveWatch(null);
      setPendingApprovals([]);
      setSnapshotGraph(null);
      setSnapshotVersion(null);
      setSnapshotRunId(null);
      setVerifiedHistoryRunId(null);
      const scope = captureDraftScope({ allowSwitching: true });
      if (scope === null) return false;
      const switchToken = beginDraftSwitch(scope);
      const sessionEpoch = migrationSessionEpochRef.current;
      const sessionKey = migrationSessionKeyRef.current;
      const ownsTempShell = (): boolean =>
        appMountedRef.current &&
        draftSwitchScopeRef.current?.token === switchToken &&
        isDraftScopeCurrent(scope);
      const canAdoptMigrationResult = (): boolean =>
        ownsTempShell() &&
        sessionEpoch === migrationSessionEpochRef.current &&
        sessionKey === migrationSessionKeyRef.current &&
        (guard === undefined || guard());
      // P2-6: keep the shell and migration drawer mounted during the fetch, but swap the
      // canvas to an empty local shell first so the previous graph cannot be edited while
      // the next workflow is loading.
      workbenchRef.current.replace(
        emptyLocalGraph(graphId),
        emptyLocalBlackboard(),
        false,
        false,
        {},
      );
      previewRevisionRef.current = 0;
      dispatch(resetPreviewFromWorkbench({ revision: 0, canUndo: false, canRedo: false }));
      const startedEditEpoch = draftEditEpochRef.current;
      const restorePrevious = (): void => {
        // Never touch the URL or draft after unmount, and never roll back a newer choice:
        // only the switch token/scope still owning the temporary shell is required. Session or
        // event-guard loss must still roll back silently before unlock (R5 P1-B).
        if (!ownsTempShell()) return;
        if (previousNewDraft) {
          draftEpochRef.current += 1;
          newDraftRef.current = true;
          setNewDraft(true);
          activeGraphIdRef.current = null;
          setActiveGraphId(null);
        } else if (previousGraphId !== null) {
          chooseGraphId(previousGraphId);
        } else {
          activeGraphIdRef.current = null;
          setActiveGraphId(null);
        }
        window.history.replaceState(null, '', previousUrl);
        viewMode.syncFromUrl();
        setSelectedRunId(previousRunId);
        selectedRunIdRef.current = previousRunId;
        setSelectedNodeId(null);
        setSelectedEdgeId(null);
        setDrawerTab(null);
        if (previousState !== null) {
          applyWorkbenchSnapshot(previousState);
          if (previousDirty) workbenchRef.current.setPositions(previousState.positions);
          dispatch(resetPreviewFromWorkbench(previousState));
        }
        if (previousPause !== null && previousGraphId !== null) {
          migrationDraftPauseRef.current = {
            graphId: previousGraphId,
            epoch: draftEpochRef.current,
          };
          if (previousNotice !== null) setMigrationDraftNotice(previousNotice);
        }
        lastCommittedRollbackRef.current = null;
        setFitViewKey((value) => value + 1);
      };
      setAutoTidying(true);
      try {
        let seqAtReadStart = migrationDraftEventSeqRef.current[graphId] ?? 0;
        let refetchCount = 0;
        while (true) {
          const state = await getWorkbench(graphId);
          if (!canAdoptMigrationResult()) return false;
          if (state.graph.graphId !== graphId) {
            restorePrevious();
            return false;
          }
          const afterGetSeq = migrationDraftEventSeqRef.current[graphId] ?? 0;
          if (afterGetSeq > seqAtReadStart && refetchCount < 2) {
            refetchCount += 1;
            seqAtReadStart = afterGetSeq;
            continue;
          }
          if (afterGetSeq > seqAtReadStart) {
            const update = migrationDraftUpdateInfoRef.current[graphId];
            pendingSwitchDraftReloadRef.current = {
              graphId,
              title: update?.title ?? title,
              seq: afterGetSeq,
            };
          }
          const layoutGuard = (): boolean =>
            canAdoptMigrationResult() &&
            draftEditEpochRef.current === startedEditEpoch &&
            !isMigrationDraftWritePaused(scope);
          const prepared = await autoTidyMissingPositions(state, scope, layoutGuard);
          if (!canAdoptMigrationResult()) return false;
          if (prepared === null || draftEditEpochRef.current !== startedEditEpoch) {
            if (!canAdoptMigrationResult()) return false;
            restorePrevious();
            return false;
          }
          const afterLayoutSeq = migrationDraftEventSeqRef.current[graphId] ?? 0;
          if (afterLayoutSeq > seqAtReadStart && refetchCount < 2) {
            refetchCount += 1;
            seqAtReadStart = afterLayoutSeq;
            continue;
          }
          if (afterLayoutSeq > seqAtReadStart) {
            const update = migrationDraftUpdateInfoRef.current[graphId];
            pendingSwitchDraftReloadRef.current = {
              graphId,
              title: update?.title ?? title,
              seq: afterLayoutSeq,
            };
          }
          if (!canAdoptMigrationResult()) return false;
          applyWorkbenchSnapshot(prepared);
          dispatch(resetPreviewFromWorkbench(prepared));
          lastCommittedRollbackRef.current = null;
          migrationDraftPauseRef.current = null;
          setMigrationDraftNotice(null);
          setFitViewKey((value) => value + 1);
          setToast(`已切换到外部助手迁移的工作流「${title}」`);
          return true;
        }
      } catch (cause) {
        const owned = canAdoptMigrationResult();
        if (!owned) return false;
        restorePrevious();
        if (
          owned &&
          appMountedRef.current &&
          draftSwitchScopeRef.current?.token === switchToken &&
          sessionEpoch === migrationSessionEpochRef.current &&
          sessionKey === migrationSessionKeyRef.current &&
          (guard === undefined || guard())
        ) {
          reportError(cause);
        }
        return false;
      } finally {
        // Losing the migration session/event guard still owns the temporary shell: roll back to
        // the last real committed snapshot silently before releasing the lock (R5 P1-B).
        if (ownsTempShell() && !canAdoptMigrationResult()) {
          restorePrevious();
        }
        endDraftSwitch(scope, switchToken);
        if (appMountedRef.current) setAutoTidying(false);
        consumePendingSwitchDraftReload();
      }
    },
    [
      applyWorkbenchSnapshot,
      autoTidyMissingPositions,
      beginDraftSwitch,
      captureCommittedRollback,
      captureDraftScope,
      chooseGraphId,
      consumePendingSwitchDraftReload,
      dispatch,
      endDraftSwitch,
      exitNewDraft,
      isDraftScopeCurrent,
      isMigrationDraftWritePaused,
      pauseMigrationDraftWrites,
      reportError,
      viewMode,
    ],
  );

  const handleStartMigrationChannel = useCallback(async (): Promise<void> => {
    if (!migrationCapable) {
      const message = '当前环境不支持本机迁移通道，请使用桌面端。';
      setMigrationError(message);
      throw new Error(message);
    }
    const actionSeq = ++migrationActionSeqRef.current;
    setMigrationBusy(true);
    setMigrationError(null);
    try {
      const result = await startMigrationChannel({ mode: 'create_only' });
      if (!appMountedRef.current || actionSeq !== migrationActionSeqRef.current) return;
      if (result === null || result === undefined) {
        const message = '当前环境不支持本机迁移通道，请使用桌面端。';
        setMigrationError(message);
        throw new Error(message);
      }
      importedMigrationKeysRef.current = new Set();
      applyMigrationStatus(result.status);
      setMigrationGuideText(hydrateMigrationGuide(result.guideText, result.token));
      setMigrationPendingSecrets([]);
      setMigrationReadySecrets([]);
      setMigrationSecretsWarning(null);
      void refreshMigrationSecrets();
    } catch (cause) {
      if (appMountedRef.current && actionSeq === migrationActionSeqRef.current) {
        const message = messageOf(cause);
        setMigrationError(message);
      }
      throw cause instanceof Error ? cause : new Error(messageOf(cause));
    } finally {
      if (appMountedRef.current && actionSeq === migrationActionSeqRef.current) {
        setMigrationBusy(false);
      }
    }
  }, [applyMigrationStatus, migrationCapable, refreshMigrationSecrets]);

  const handleStopMigrationChannel = useCallback(async (): Promise<void> => {
    const actionSeq = ++migrationActionSeqRef.current;
    setMigrationBusy(true);
    setMigrationError(null);
    try {
      const status = await stopMigrationChannel();
      if (!appMountedRef.current || actionSeq !== migrationActionSeqRef.current) return;
      if (status === null || status === undefined) {
        throw new Error('当前环境不支持关闭迁移通道。');
      }
      applyMigrationStatus(status);
      setMigrationGuideText(null);
      importedMigrationKeysRef.current = new Set();
      setMigrationPendingSecrets([]);
      setMigrationReadySecrets([]);
      setMigrationSecretsWarning(null);
      // Do not clear an unresolved dirty-draft conflict: the operator must still see the
      // notice and choose refresh before local writes resume.
      migrationSecretsReqSeqRef.current += 1;
      migrationRunsReqSeqRef.current += 1;
      pendingNotificationApprovalRef.current = null;
    } catch (cause) {
      if (appMountedRef.current && actionSeq === migrationActionSeqRef.current) {
        setMigrationError(messageOf(cause));
      }
      throw cause;
    } finally {
      if (appMountedRef.current && actionSeq === migrationActionSeqRef.current) {
        setMigrationBusy(false);
      }
    }
  }, [applyMigrationStatus]);

  const handleResetMigrationCircuit = useCallback(async (): Promise<void> => {
    const actionSeq = ++migrationActionSeqRef.current;
    const sessionEpoch = migrationSessionEpochRef.current;
    setMigrationError(null);
    try {
      const status = await resetMigrationTrialCircuit();
      if (
        !appMountedRef.current ||
        actionSeq !== migrationActionSeqRef.current ||
        sessionEpoch !== migrationSessionEpochRef.current
      ) {
        return;
      }
      if (status === null || status === undefined) {
        throw new Error('当前环境不支持重置试跑熔断。');
      }
      applyMigrationStatus(status);
      void refreshMigrationSecrets();
    } catch (cause) {
      if (
        appMountedRef.current &&
        actionSeq === migrationActionSeqRef.current &&
        sessionEpoch === migrationSessionEpochRef.current
      ) {
        setMigrationError(messageOf(cause));
      }
      throw cause;
    }
  }, [applyMigrationStatus, refreshMigrationSecrets]);

  const handleMigrationClipboardImport = useCallback(
    async (targetKey: string, graphId?: string) => {
      const sessionEpoch = migrationSessionEpochRef.current;
      const sessionKey = migrationSessionKeyRef.current;
      const result = await importMigrationSecretFromClipboard({
        targetKey,
        ...(graphId === undefined ? {} : { graphId }),
      });
      if (result === null || result === undefined) {
        throw new Error('当前环境不支持从剪贴板安全导入密钥。');
      }
      if (
        !appMountedRef.current ||
        sessionEpoch !== migrationSessionEpochRef.current ||
        sessionKey !== migrationSessionKeyRef.current
      ) {
        return result;
      }
      importedMigrationKeysRef.current.add(result.targetKey);
      void refreshMigrationStatus();
      void refreshMigrationSecrets();
      return result;
    },
    [refreshMigrationSecrets, refreshMigrationStatus],
  );

  const handleMigrationSecretSubmit = useCallback(
    async (input: MigrationSecretSubmitInput): Promise<MigrationSecretSubmitResult> => {
      const sessionEpoch = migrationSessionEpochRef.current;
      const sessionKey = migrationSessionKeyRef.current;
      const result = await submitMigrationSecretValue(input);
      if (!result.ok) return result;
      if (
        !appMountedRef.current ||
        sessionEpoch !== migrationSessionEpochRef.current ||
        sessionKey !== migrationSessionKeyRef.current
      ) {
        return result;
      }
      importedMigrationKeysRef.current.add(result.variable.key);
      void refreshMigrationSecrets();
      return result;
    },
    [refreshMigrationSecrets],
  );

  const handleOpenMigration = useCallback(async (): Promise<void> => {
    if (!migrationCapable) return;
    setWorkflowMenuOpen(false);
    setMigrationDrawerOpen(true);
    setMigrationError(null);
    let current = migrationStatusRef.current;
    if (current === null) {
      const epoch = migrationSessionEpochRef.current;
      try {
        const fetched = await getMigrationChannelStatus();
        if (!appMountedRef.current || epoch !== migrationSessionEpochRef.current) return;
        if (fetched !== null && fetched !== undefined) {
          current = fetched;
          applyMigrationStatus(fetched);
        }
      } catch (cause) {
        if (appMountedRef.current) setMigrationError(messageOf(cause));
        return;
      }
    }
    if (current?.enabled === true) {
      void refreshMigrationSecrets();
      return;
    }
    try {
      await handleStartMigrationChannel();
    } catch {
      // The drawer renders the error banner and offers retry.
    }
  }, [applyMigrationStatus, handleStartMigrationChannel, migrationCapable, refreshMigrationSecrets]);

  const handleMigrationEvent = useCallback(
    async (event: MigrationEvent): Promise<void> => {
      if (event.kind === 'channel_changed') {
        const previousKey = migrationSessionKeyRef.current;
        applyMigrationStatus(event.status);
        if (previousKey !== migrationSessionKeyRef.current || event.status.enabled !== true) {
          setMigrationGuideText(null);
          importedMigrationKeysRef.current = new Set();
          setMigrationPendingSecrets([]);
          setMigrationReadySecrets([]);
          setMigrationSecretsWarning(null);
          // Closing/changing the channel leaves any unresolved dirty-draft conflict visible.
          migrationSecretsReqSeqRef.current += 1;
          migrationRunsReqSeqRef.current += 1;
          pendingNotificationApprovalRef.current = null;
        }
        if (event.status.enabled === true) void refreshMigrationSecrets();
        return;
      }
      const eventEpoch = migrationSessionEpochRef.current;
      const eventKey = migrationSessionKeyRef.current;
      const isEventCurrent = (): boolean =>
        appMountedRef.current &&
        eventEpoch === migrationSessionEpochRef.current &&
        eventKey === migrationSessionKeyRef.current;
      if (migrationStatusRef.current?.enabled !== true || !isEventCurrent()) return;
      switch (event.kind) {
        case 'workflow_created': {
          const updated = mergeMigrationWorkflowSummary(
            migrationStatusRef.current,
            event.workflow,
          );
          if (updated !== null) applyMigrationStatus(updated);
          const eventSeq = ++migrationWorkflowEventSeqRef.current;
          const guard = (): boolean =>
            isEventCurrent() && eventSeq === migrationWorkflowEventSeqRef.current;
          try {
            await refreshWorkflows(guard);
          } catch {
            if (!guard()) return;
            // The root draft reload below still works from the event graph id.
          }
          if (!guard()) return;
          void refreshMigrationStatus();
          const statusNow = migrationStatusRef.current;
          if (
            statusNow?.enabled !== true ||
            statusNow.scope.mode !== 'create_only'
          ) {
            return;
          }
          if (workbenchRef.current.dirty) {
            setToast(
              `外部助手已新建工作流「${event.workflow.title}」，请先保存或放弃当前修改后再切换`,
            );
            return;
          }
          if (!guard()) return;
          await migrationSwitchWorkflow(event.graphId, event.workflow.title, guard);
          return;
        }
        case 'draft_updated': {
          const updated = mergeMigrationWorkflowSummary(
            migrationStatusRef.current,
            event.workflow,
          );
          if (updated !== null) applyMigrationStatus(updated);
          const draftEventSeqByGraph = migrationDraftEventSeqRef.current;
          const eventSeq = (draftEventSeqByGraph[event.graphId] ?? 0) + 1;
          draftEventSeqByGraph[event.graphId] = eventSeq;
          migrationDraftUpdateInfoRef.current[event.graphId] = {
            seq: eventSeq,
            title: event.workflow.title,
            updatedAt: event.workflow.updatedAt,
          };
          const guard = (): boolean =>
            isEventCurrent() && draftEventSeqByGraph[event.graphId] === eventSeq;
          let externalSyncToken: number | null = null;
          // Only a dirty active draft enters the persistent paused-conflict state; pause
          // synchronously before any await so a 500ms writer cannot race the stale revision.
          // A clean active draft marks an in-flight external sync barrier for the same scope:
          // its first local edit immediately becomes a persistent paused conflict (R3 P1-2).
          if (activeGraphIdRef.current === event.graphId) {
            const activeScope = captureDraftScope();
            if (activeScope !== null && activeScope.graphId === event.graphId) {
              if (workbenchRef.current.dirty) {
                pauseMigrationDraftWrites(activeScope, event.workflow.title);
              } else {
                const token = ++migrationExternalSyncSeqRef.current;
                migrationExternalSyncRef.current = {
                  graphId: event.graphId,
                  epoch: activeScope.epoch,
                  token,
                  title: event.workflow.title,
                };
                externalSyncToken = token;
              }
            }
          }
          try {
            try {
              await refreshWorkflows(guard);
            } catch {
              if (!guard()) return;
              // Non-fatal: the active draft reload below is independent of the list.
            }
            if (!guard()) return;
            void refreshMigrationStatus();
            void refreshMigrationSecrets();
            if (!guard()) return;
            if (activeGraphIdRef.current !== event.graphId) return;
            const scope = captureDraftScope();
            if (scope === null || scope.graphId !== event.graphId) {
              // Ready captureDraftScope rejects mid-switch writes; the active switch loop
              // observes migrationDraftEventSeqRef/migrationDraftUpdateInfoRef before it
              // unlocks and refetches the latest draft (Issue #206 R4 P1-A).
              return;
            }
            if (workbenchRef.current.dirty) {
              pauseMigrationDraftWrites(scope, event.workflow.title);
              return;
            }
            await migrationDraftReload(event.graphId, event.workflow.title, { guard });
            return;
          } finally {
            if (externalSyncToken !== null) {
              const currentSync = migrationExternalSyncRef.current;
              if (currentSync?.token === externalSyncToken) {
                migrationExternalSyncRef.current = null;
              }
            }
          }
        }
        case 'secret_imported': {
          importedMigrationKeysRef.current.add(event.targetKey);
          void refreshMigrationStatus();
          void refreshMigrationSecrets();
          void refreshMigrationRuns();
          return;
        }
        case 'trial_started':
        case 'trial_updated': {
          void refreshMigrationStatus();
          void refreshMigrationRuns();
          return;
        }
        case 'trial_blocked': {
          void refreshMigrationStatus();
          void refreshMigrationRuns();
          if (event.reason.trim() !== '') setToast(`外部试跑已暂停：${event.reason}`);
          return;
        }
      }
    },
    [
      applyMigrationStatus,
      captureDraftScope,
      migrationDraftReload,
      migrationSwitchWorkflow,
      pauseMigrationDraftWrites,
      refreshMigrationRuns,
      refreshMigrationSecrets,
      refreshMigrationStatus,
      refreshWorkflows,
    ],
  );

  const migrationEventHandlerRef = useRef<(event: MigrationEvent) => void>(() => undefined);
  migrationEventHandlerRef.current = (event) => {
    void handleMigrationEvent(event);
  };

  const openMigrationApprovalDialog = useCallback(
    (approval: PendingApproval): void => {
      const kind = approval.checkpointKind;
      if (kind === 'browser_login') setLoginDrawer(approval);
      else if (kind === 'local_network_access') setLocalAccessDialog(approval);
      else if (kind === 'sensitive_action') setSensitiveActionDialog(approval);
      else if (kind === 'challenge' || kind === 'operator_takeover') {
        const sessionId = approval.browserSessionId;
        if (sessionId !== undefined && sessionId !== '') {
          setLiveWatch({ nodeId: approval.nodeId, sessionId });
        } else {
          setToast('该通知对应的浏览器窗口尚未同步，请稍后在待办或画布中查看');
        }
      }
    },
    [setLocalAccessDialog, setLoginDrawer, setLiveWatch, setSensitiveActionDialog],
  );

  const handleNotificationDeepLink = useCallback(
    async (payload: MigrationDeepLinkPayload): Promise<void> => {
      const seq = ++migrationDeepLinkSeqRef.current;
      pendingNotificationApprovalRef.current = null;
      let expectedGraphId = activeGraphIdRef.current;
      let expectedGraphEpoch = draftEpochRef.current;
      let expectedRunId = selectedRunIdRef.current;
      const isLatest = (): boolean =>
        appMountedRef.current &&
        seq === migrationDeepLinkSeqRef.current &&
        activeGraphIdRef.current === expectedGraphId &&
        draftEpochRef.current === expectedGraphEpoch &&
        selectedRunIdRef.current === expectedRunId;
      const graphId = payload.graphId?.trim();
      const runId = payload.runId?.trim();
      const nodeId = payload.nodeId?.trim();
      const sessionId = payload.browserSessionId?.trim();
      const kind = payload.checkpointKind;
      let targetGraphId =
        graphId !== undefined && graphId !== '' ? graphId : null;
      if (
        targetGraphId === null &&
        runId !== undefined &&
        runId !== ''
      ) {
        try {
          const runView = await getRun(runId);
          if (!isLatest()) return;
          targetGraphId = runView.graphId;
        } catch {
          if (isLatest()) {
            setToast('无法定位通知对应的运行记录，请稍后在运行历史中查看');
          }
          return;
        }
      }
      if (!isLatest()) return;
      if (
        targetGraphId !== null &&
        targetGraphId !== activeGraphIdRef.current
      ) {
        if (workbenchRef.current.dirty) {
          setToast('当前工作流有未保存修改，未切换到通知对应的工作流');
          return;
        }
        const switched = await switchWorkflowRef.current(targetGraphId);
        if (!switched) {
          if (appMountedRef.current && seq === migrationDeepLinkSeqRef.current) {
            if (
              activeGraphIdRef.current === expectedGraphId &&
              draftEpochRef.current === expectedGraphEpoch
            ) {
              setToast('无法切换到通知对应的工作流，请稍后重试');
            }
          }
          return;
        }
        if (!appMountedRef.current || seq !== migrationDeepLinkSeqRef.current) return;
        if (activeGraphIdRef.current !== targetGraphId) return;
        expectedGraphId = targetGraphId;
        expectedGraphEpoch = draftEpochRef.current;
        expectedRunId = selectedRunIdRef.current;
      }
      if (runId !== undefined && runId !== '') {
        setSelectedRunId(runId);
        selectedRunIdRef.current = runId;
        expectedRunId = runId;
      }
      if (nodeId !== undefined && nodeId !== '') {
        setSelectedNodeId(nodeId);
        focusNonceRef.current += 1;
        setFocusRequest({ nodeId, nonce: focusNonceRef.current });
        setAgentPanelOpen(false);
        setReviewConsoleNodeId(null);
      }
      if (
        runId === undefined ||
        runId === '' ||
        nodeId === undefined ||
        nodeId === '' ||
        kind === undefined
      ) {
        return;
      }
      const target = { runId, nodeId, kind, ...(sessionId ? { sessionId } : {}) };
      let pendingRaw: PendingApproval[] = [];
      let pendingFetchFailed = false;
      const graphForPending = targetGraphId ?? activeGraphIdRef.current;
      if (graphForPending !== null) {
        try {
          const pending = await listPendingApprovals(graphForPending);
          if (!isLatest()) return;
          pendingRaw = pending.approvals;
          setPendingApprovals(
            pendingRaw.filter((entry) => !isHiddenSuspendedInterruption(entry)),
          );
        } catch {
          if (!isLatest()) return;
          pendingFetchFailed = true;
          pendingRaw = pendingApprovalsRef.current;
        }
      }
      if (!isLatest()) return;
      const matches = pendingRaw.filter((entry) =>
        pendingApprovalMatchesDeepLink(entry, target),
      );
      // Keep the global pending list intact for manual recovery, but prevent an expired or
      // suspended deep-link target from being auto-opened by the normal candidate effect.
      for (const entry of matches) {
        if (pendingApprovalIsUnusableForNotification(entry)) {
          dismissedCheckpointsRef.current.add(pendingCheckpointKey(entry));
        }
      }
      const liveMatch = matches.find((entry) => !pendingApprovalIsUnusableForNotification(entry));
      if (liveMatch !== undefined) {
        openMigrationApprovalDialog(liveMatch);
        return;
      }
      if (matches.some((entry) => pendingApprovalIsUnusableForNotification(entry))) {
        setToast('该通知对应的待处理项已失效，请到待办或画布中查看');
        return;
      }
      const streamState = streamsRunIdRef.current === runId ? streamsRef.current[nodeId] : undefined;
      const checkpoint = streamState?.checkpoint;
      const streamAttempt = streamState?.attempt ?? 0;
      const checkpointMatches =
        checkpoint !== undefined &&
        checkpoint.checkpointKind === kind &&
        (sessionId === undefined ||
          sessionId === '' ||
          checkpoint.browserSessionId === sessionId);
      if (checkpointMatches && checkpoint !== undefined) {
        if (
          checkpoint.suspended === true ||
          pendingApprovalIsUnusableForNotification({
            suspended: checkpoint.suspended,
            deadlineAt: checkpoint.deadlineAt,
          })
        ) {
          setToast('该通知对应的待处理项已失效，请到待办或画布中查看');
          return;
        }
        if (
          checkpoint.checkpointId !== undefined &&
          checkpoint.checkpointId !== '' &&
          streamAttempt > 0
        ) {
          openMigrationApprovalDialog(
            approvalFromCheckpoint(nodeId, checkpoint, runId, streamAttempt),
          );
          return;
        }
      }
      if (kind === 'challenge' || kind === 'operator_takeover') {
        const sid = sessionId ?? checkpoint?.browserSessionId;
        if (sid !== undefined && sid !== '') {
          setLiveWatch({ nodeId, sessionId: sid });
          return;
        }
        setToast('该通知对应的浏览器窗口尚未同步，请稍后在待办或画布中查看');
        return;
      }
      if (pendingFetchFailed) {
        setToast('无法读取待处理项，请稍后在待办或画布中重试');
        return;
      }
      // Real records have not synced yet: remember the target so the first real pending or
      // SSE checkpoint can take over, but never fabricate a submittable form.
      pendingNotificationApprovalRef.current = {
        seq,
        graphId: graphForPending ?? '',
        graphEpoch: draftEpochRef.current,
        ...target,
      };
      setToast('该待处理项尚未同步到本机，请稍候在画布或待办中查看');
    },
    [
      openMigrationApprovalDialog,
      setAgentPanelOpen,
      setReviewConsoleNodeId,
      setSelectedNodeId,
      setSelectedRunId,
    ],
  );

  const notificationDeepLinkHandlerRef = useRef<(payload: MigrationDeepLinkPayload) => void>(
    () => undefined,
  );
  notificationDeepLinkHandlerRef.current = (payload) => {
    void handleNotificationDeepLink(payload);
  };

  useEffect(() => {
    const target = pendingNotificationApprovalRef.current;
    if (target === null || !appMountedRef.current) return;
    if (migrationDeepLinkSeqRef.current !== target.seq) {
      pendingNotificationApprovalRef.current = null;
      return;
    }
    if (
      draftEpochRef.current !== target.graphEpoch ||
      activeGraphIdRef.current !== target.graphId ||
      selectedRunIdRef.current !== target.runId
    ) {
      pendingNotificationApprovalRef.current = null;
      return;
    }
    const matches = pendingApprovals.filter((entry) =>
      pendingApprovalMatchesDeepLink(entry, target),
    );
    const liveMatch = matches.find((entry) => !pendingApprovalIsUnusableForNotification(entry));
    if (liveMatch !== undefined) {
      pendingNotificationApprovalRef.current = null;
      openMigrationApprovalDialog(liveMatch);
      return;
    }
    if (matches.some((entry) => pendingApprovalIsUnusableForNotification(entry))) {
      pendingNotificationApprovalRef.current = null;
      setToast('该通知对应的待处理项已失效，请到待办或画布中查看');
      return;
    }
    const streamState =
      streamsRunIdRef.current === target.runId ? streams[target.nodeId] : undefined;
    const checkpoint = streamState?.checkpoint;
    const streamAttempt = streamState?.attempt ?? 0;
    if (
      checkpoint !== undefined &&
      checkpoint.checkpointKind === target.kind &&
      (target.sessionId === undefined ||
        checkpoint.browserSessionId === target.sessionId)
    ) {
      if (
        checkpoint.suspended === true ||
        pendingApprovalIsUnusableForNotification({
          suspended: checkpoint.suspended,
          deadlineAt: checkpoint.deadlineAt,
        })
      ) {
        pendingNotificationApprovalRef.current = null;
        setToast('该通知对应的待处理项已失效，请到待办或画布中查看');
        return;
      }
      if (
        checkpoint.checkpointId !== undefined &&
        checkpoint.checkpointId !== '' &&
        streamAttempt > 0
      ) {
        pendingNotificationApprovalRef.current = null;
        openMigrationApprovalDialog(
          approvalFromCheckpoint(
            target.nodeId,
            checkpoint,
            target.runId,
            streamAttempt,
          ),
        );
      }
    }
  }, [activeGraphId, openMigrationApprovalDialog, pendingApprovals, selectedRunId, streams]);

  const handleMigrationManualRefresh = useCallback(async (): Promise<void> => {
    const notice = migrationDraftNotice;
    if (notice === null) return;
    if (notice.graphId !== activeGraphIdRef.current) {
      setMigrationDraftNotice(null);
      return;
    }
    const scope = captureDraftScope();
    if (scope === null || scope.graphId !== notice.graphId) {
      setMigrationDraftNotice(null);
      return;
    }
    // Discard the stale queued/in-flight writers first; the notice clears only after the
    // manual reload succeeds so a failed refresh keeps telling the operator local edits differ.
    discardPendingDraftWrites();
    await migrationDraftReload(notice.graphId, notice.title, { manual: true });
  }, [captureDraftScope, discardPendingDraftWrites, migrationDraftNotice, migrationDraftReload]);

  useEffect(() => {
    if (!migrationCapable) return;
    let active = true;
    const epoch = migrationSessionEpochRef.current;
    const seq = ++migrationStatusReqSeqRef.current;
    void (async () => {
      try {
        const status = await getMigrationChannelStatus();
        if (
          !active ||
          !appMountedRef.current ||
          seq !== migrationStatusReqSeqRef.current ||
          epoch !== migrationSessionEpochRef.current ||
          status === null ||
          status === undefined
        ) {
          return;
        }
        applyMigrationStatus(status);
        if (status.enabled) void refreshMigrationSecrets();
      } catch (cause) {
        if (
          active &&
          appMountedRef.current &&
          seq === migrationStatusReqSeqRef.current
        ) {
          setMigrationError(messageOf(cause));
        }
      }
    })();
    const unsubscribeEvents = subscribeMigrationEvents((event) =>
      migrationEventHandlerRef.current(event),
    );
    return () => {
      active = false;
      unsubscribeEvents();
    };
  }, [applyMigrationStatus, migrationCapable, refreshMigrationSecrets]);

  useEffect(() => {
    const unsubscribeDeepLink = subscribeNotificationDeepLinks((payload) =>
      notificationDeepLinkHandlerRef.current(payload),
    );
    return () => unsubscribeDeepLink();
  }, []);

  // `/secrets/placeholders` emits no channel event: poll lightweight metadata only while the
  // drawer is open and the channel is enabled, and stop on close/disable/unmount (R1 P1-4).
  useEffect(() => {
    if (
      !migrationCapable ||
      !migrationDrawerOpen ||
      migrationStatus?.enabled !== true
    ) {
      return;
    }
    const epoch = migrationSessionEpochRef.current;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let inFlight = false;
    const schedule = (): void => {
      if (cancelled) return;
      timer = setTimeout(() => {
        void tick();
      }, MIGRATION_SECRET_POLL_MS);
    };
    const tick = async (): Promise<void> => {
      timer = null;
      if (
        cancelled ||
        !appMountedRef.current ||
        !migrationDrawerOpenRef.current ||
        epoch !== migrationSessionEpochRef.current ||
        migrationStatusRef.current?.enabled !== true
      ) {
        return;
      }
      // Serial polling: never start a second request while a slow one (including an
      // event/manual refresh) is still in flight, otherwise the next timer tick would
      // invalidate the previous response by seq.
      if (inFlight || migrationSecretsInFlightRef.current > 0) {
        schedule();
        return;
      }
      inFlight = true;
      try {
        await refreshMigrationSecrets();
      } finally {
        inFlight = false;
        schedule();
      }
    };
    schedule();
    return () => {
      cancelled = true;
      if (timer !== null) clearTimeout(timer);
    };
  }, [
    migrationCapable,
    migrationDrawerOpen,
    migrationStatus?.createdAt,
    migrationStatus?.enabled,
    refreshMigrationSecrets,
  ]);

  // Invalidate every late migration async write-back on unmount (R1 P1-7).
  useEffect(() => {
    appMountedRef.current = true;
    return () => {
      appMountedRef.current = false;
      migrationSessionEpochRef.current += 1;
      migrationStatusReqSeqRef.current += 1;
      migrationSecretsReqSeqRef.current += 1;
      migrationRunsReqSeqRef.current += 1;
      migrationActionSeqRef.current += 1;
      migrationWorkflowEventSeqRef.current += 1;
      migrationDraftEventSeqRef.current = {};
      migrationDeepLinkSeqRef.current += 1;
      pendingNotificationApprovalRef.current = null;
    };
  }, []);

  /** Record one checkpoint as resolved: remember it, drop it locally, refresh run + pending. */
  const markCheckpointResolved = useCallback(
    (entry: PendingApproval) => {
      resolvedCheckpointsRef.current.add(pendingCheckpointKey(entry));
      setPendingApprovals((current) => current.filter((item) => !sameApprovalEntry(item, entry)));
      void refreshRun();
      void refreshPendingApprovals();
    },
    [refreshPendingApprovals, refreshRun],
  );

  /**
   * React to the run's SSE stream immediately instead of waiting for the 5s poll:
   * - `checkpoint_waiting` triggers an instant pending-approvals refresh (P1-4 auto-open);
   * - `checkpoint_resolved` closes the matching dialog, removes the pending entry, records it
   *   as resolved so a stale poll cannot re-pop it, and refreshes the canvas (P0-5).
   */
  const streamCursorRef = useRef<{ runId: string | null; seq: number }>({ runId: null, seq: 0 });
  useEffect(() => {
    if (selectedRunId === null) {
      streamCursorRef.current = { runId: null, seq: 0 };
      return;
    }
    if (streamCursorRef.current.runId !== selectedRunId) {
      streamCursorRef.current = { runId: selectedRunId, seq: 0 };
    }
    const since = streamCursorRef.current.seq;
    const fresh = stream.events.filter(
      (event) => event.runId === selectedRunId && event.seq > since,
    );
    if (fresh.length === 0) return;
    const nextSeq = fresh.reduce((max, event) => Math.max(max, event.seq), since);
    streamCursorRef.current = { runId: selectedRunId, seq: nextSeq };

    const hasWaiting = fresh.some((event) => event.kind === 'checkpoint_waiting');
    const resolutions = fresh
      .filter((event) => event.kind === 'checkpoint_resolved')
      .map((event) => {
        const payload = event.payload ?? {};
        return {
          checkpointId:
            typeof payload['checkpointId'] === 'string' ? payload['checkpointId'] : undefined,
          checkpointKind:
            typeof payload['checkpointKind'] === 'string' ? payload['checkpointKind'] : undefined,
          nodeId: typeof payload['nodeId'] === 'string' ? payload['nodeId'] : event.nodeId,
          attempt: typeof payload['attempt'] === 'number' ? payload['attempt'] : event.attempt,
          itemKey:
            typeof event.itemKey === 'string' && event.itemKey !== ''
              ? event.itemKey
              : typeof payload['itemKey'] === 'string' && payload['itemKey'] !== ''
                ? payload['itemKey']
                : undefined,
        };
      });

    if (hasWaiting || resolutions.length > 0) void refreshPendingApprovals();
    if (resolutions.length === 0) return;
    const watcher = pendingNotificationApprovalRef.current;
    if (watcher !== null && watcher.runId === selectedRunId) {
      const watcherResolved = fresh.some((event) => {
        if (event.kind !== 'checkpoint_resolved') return false;
        const payload = event.payload ?? {};
        const eventNodeId =
          typeof payload['nodeId'] === 'string' ? payload['nodeId'] : event.nodeId;
        if (eventNodeId !== watcher.nodeId) return false;
        const eventKind =
          typeof payload['checkpointKind'] === 'string'
            ? payload['checkpointKind']
            : undefined;
        if (eventKind !== undefined && eventKind !== watcher.kind) return false;
        const eventSession =
          typeof payload['browserSessionId'] === 'string'
            ? payload['browserSessionId']
            : undefined;
        if (
          watcher.sessionId !== undefined &&
          eventSession !== undefined &&
          eventSession !== watcher.sessionId
        ) {
          return false;
        }
        return true;
      });
      if (watcherResolved) {
        pendingNotificationApprovalRef.current = null;
        setToast('该通知对应的待处理项已结束或已失效，请到待办或画布中查看');
      }
    }

    const matchesResolved = (entry: PendingApproval): boolean =>
      resolutions.some((resolution) => approvalMatchesResolution(entry, resolution));
    for (const resolution of resolutions) {
      if (resolution.itemKey !== undefined) continue;
      if (resolution.checkpointId !== undefined) {
        resolvedCheckpointsRef.current.add(resolution.checkpointId);
      }
      resolvedCheckpointsRef.current.add(
        `${selectedRunId}:${resolution.nodeId}:${String(resolution.attempt)}:${
          resolution.checkpointKind ?? 'artifact'
        }`,
      );
    }
    setPendingApprovals((current) => current.filter((entry) => !matchesResolved(entry)));
    setLoginDrawer((current) => {
      if (current === null || !matchesResolved(current)) return current;
      if (loginHandbackProtectsApproval(current)) return current;
      resolvedCheckpointsRef.current.add(pendingCheckpointKey(current));
      return null;
    });
    setLocalAccessDialog((current) => {
      if (current === null || !matchesResolved(current)) return current;
      resolvedCheckpointsRef.current.add(pendingCheckpointKey(current));
      return null;
    });
    setSensitiveActionDialog((current) => {
      if (current === null || !matchesResolved(current)) return current;
      resolvedCheckpointsRef.current.add(pendingCheckpointKey(current));
      return null;
    });
    void refreshRun();
  }, [
    stream.events,
    selectedRunId,
    refreshPendingApprovals,
    refreshRun,
    loginHandbackProtectsApproval,
  ]);

  /**
   * Close the login drawer once its checkpoint leaves the pending list.
   *
   * The checkpoint can be resolved elsewhere: the operator finishes the login, the wait times
   * out, or the whole run ends. The drawer must not linger over a step that no longer needs a
   * login. The `seen` ref keeps it from closing during the gap before the first pending poll
   * for a drawer that was just opened lands.
   */
  const loginDrawerSeenRef = useRef(false);
  useEffect(() => {
    if (loginDrawer === null) {
      loginDrawerSeenRef.current = false;
      return;
    }
    const present = pendingApprovals.some(
      (entry) =>
        entry.runId === loginDrawer.runId &&
        entry.nodeId === loginDrawer.nodeId &&
        entry.checkpointKind === 'browser_login',
    );
    if (present) {
      loginDrawerSeenRef.current = true;
      return;
    }
    if (loginHandbackProtectsApproval(loginDrawer)) {
      // P1-2/P1-12: while the hand-back submit is in flight or queued, keep the panel open
      // until an explicit slot acquisition, manual close, or submit failure clears the guard.
      return;
    }
    if (loginDrawerSeenRef.current) {
      resolvedCheckpointsRef.current.add(pendingCheckpointKey(loginDrawer));
      setLoginDrawer(null);
      void refreshRun();
    }
  }, [
    pendingApprovals,
    loginDrawer,
    refreshRun,
    loginHandbackQueue,
    loginDrawerSessionId,
    loginHandbackPending,
    loginHandbackProtectsApproval,
  ]);

  useEffect(() => {
    if (loginDrawer === null) {
      setLoginHandbackPendingMarker(null);
      clearLoginHandbackQueued();
    }
  }, [loginDrawer, clearLoginHandbackQueued, setLoginHandbackPendingMarker]);

  useEffect(() => {
    if (liveWatch === null) setLiveWatchHandbackQueue(null);
  }, [liveWatch]);

  // Forget dismissals for checkpoints that left the pending list so the set stays bounded.
  useEffect(() => {
    if (pendingApprovals.length === 0) return;
    const live = new Set(pendingApprovals.map(pendingCheckpointKey));
    for (const key of dismissedCheckpointsRef.current) {
      if (!live.has(key)) dismissedCheckpointsRef.current.delete(key);
    }
  }, [pendingApprovals]);

  /**
   * Auto-open the matching window when a new browser interruption arrives while the operator
   * is on the workbench. A checkpoint the operator already closed is skipped so it never
   * fights them; the pending badge and step card remain the deliberate way to reopen it.
   */
  useEffect(() => {
    if (!hasValidGraphId()) return;
    const modalBusy =
      settingsOpen ||
      preflight !== null ||
      importWizardOpen ||
      reviewNodeId !== null ||
      branchCompare !== null ||
      deliverablesOpen;
    if (modalBusy) return;
    if (loginDrawer !== null || localAccessDialog !== null || sensitiveActionDialog !== null) {
      return;
    }
    const candidate = pendingApprovals.find((entry) => {
      const kind = entry.checkpointKind;
      if (kind !== 'browser_login' && kind !== 'local_network_access' && kind !== 'sensitive_action') {
        return false;
      }
      const key = pendingCheckpointKey(entry);
      return (
        !dismissedCheckpointsRef.current.has(key) && !resolvedCheckpointsRef.current.has(key)
      );
    });
    if (candidate === undefined) return;
    if (candidate.checkpointKind === 'browser_login') setLoginDrawer(candidate);
    else if (candidate.checkpointKind === 'local_network_access') setLocalAccessDialog(candidate);
    else if (candidate.checkpointKind === 'sensitive_action') setSensitiveActionDialog(candidate);
  }, [
    pendingApprovals,
    settingsOpen,
    preflight,
    reviewNodeId,
    branchCompare,
    deliverablesOpen,
    loginDrawer,
    localAccessDialog,
    sensitiveActionDialog,
    hasValidGraphId,
  ]);

  /**
   * Issue #57 M5: auto-open the Live Watch takeover when a slider/captcha `challenge`
   * checkpoint (or a fresh `challenge_detected` event) lands while the operator is on the
   * workbench. Driven by the live stream (the challenge checkpoint is parked on the step).
   *
   * Each challenge it auto-opens is recorded so closing the panel is respected (it never
   * fights the operator by re-opening the same challenge), and it never force-closes a panel
   * the operator opened manually once the challenge resolves.
   */
  const autoOpenedChallengeRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    const active = new Map<string, { nodeId: string; sessionId: string }>();
    for (const [nodeId, nodeStream] of Object.entries(streams)) {
      const checkpoint = nodeStream.checkpoint;
      if (checkpoint?.checkpointKind !== 'challenge') continue;
      const sessionId = checkpoint.browserSessionId ?? nodeStream.browserSessionId;
      if (sessionId === undefined) continue;
      active.set(`${nodeId}:${sessionId}:${checkpoint.checkpointId ?? ''}`, {
        nodeId,
        sessionId,
      });
    }
    // Fallback: the `challenge_detected` event can arrive before the wait is published.
    if (active.size === 0) {
      const resolvedSessions = new Set<string>();
      for (const event of displayEvents) {
        if (event.kind !== 'challenge_resolution') continue;
        const sid = event.payload['sessionId'];
        if (typeof sid === 'string') resolvedSessions.add(sid);
      }
      for (let index = displayEvents.length - 1; index >= 0; index -= 1) {
        const event = displayEvents[index];
        if (event === undefined || event.kind !== 'challenge_detected') continue;
        const sid = event.payload['sessionId'];
        if (typeof sid !== 'string' || sid === '' || resolvedSessions.has(sid)) continue;
        active.set(`${event.nodeId}:${sid}:detected`, { nodeId: event.nodeId, sessionId: sid });
        break;
      }
    }
    // Forget resolved challenges so a later one on the same node can auto-open again.
    for (const key of [...autoOpenedChallengeRef.current]) {
      if (!active.has(key)) autoOpenedChallengeRef.current.delete(key);
    }
    if (active.size === 0) return;
    if (liveWatch !== null) return;
    const modalBusy =
      settingsOpen ||
      preflight !== null ||
      importWizardOpen ||
      reviewNodeId !== null ||
      branchCompare !== null ||
      deliverablesOpen;
    if (modalBusy) return;
    if (loginDrawer !== null || localAccessDialog !== null || sensitiveActionDialog !== null) {
      return;
    }
    for (const [key, target] of active) {
      if (autoOpenedChallengeRef.current.has(key)) continue;
      autoOpenedChallengeRef.current.add(key);
      setLiveWatch({ nodeId: target.nodeId, sessionId: target.sessionId });
      return;
    }
  }, [
    streams,
    displayEvents,
    liveWatch,
    settingsOpen,
    preflight,
    importWizardOpen,
    reviewNodeId,
    branchCompare,
    deliverablesOpen,
    loginDrawer,
    localAccessDialog,
    sensitiveActionDialog,
  ]);

  /**
   * Auto-open the 2A decision window when a `stalled` checkpoint arrives while the operator is
   * on the workbench. Driven by the live stream (step checkpoints are not pending approvals).
   * A window the operator already closed stays closed; the card/drawer remain the way back in.
   */
  useEffect(() => {
    if (stalledDialog !== null) return;
    if (liveWatch !== null) return;
    for (const [nodeId, stream] of Object.entries(streams)) {
      const checkpoint = stream.checkpoint;
      if (checkpoint?.checkpointKind !== 'stalled') continue;
      const key = checkpoint.checkpointId ?? `${nodeId}:${String(stream.attempt)}`;
      if (dismissedStalledRef.current.has(key)) continue;
      setStalledDialog({ nodeId, checkpoint });
      return;
    }
  }, [streams, stalledDialog, liveWatch]);

  // Close the 2A window when its checkpoint leaves the stream (resolved, taken over, or the
  // backend's unattended timeout auto-stopped the step) so it never lingers over a dead step.
  useEffect(() => {
    if (stalledDialog === null) return;
    const checkpoint = streams[stalledDialog.nodeId]?.checkpoint;
    if (checkpoint?.checkpointKind === 'stalled') return;
    setStalledDialog(null);
  }, [streams, stalledDialog]);

  // Local-access / sensitive-action dialogs can be opened from a live SSE checkpoint before
  // the pending poll lands, so — like the login drawer — only close on absence after we have
  // actually seen the entry in the pending list (an explicit resolve closes them immediately).
  const localAccessSeenRef = useRef(false);
  useEffect(() => {
    if (localAccessDialog === null) {
      localAccessSeenRef.current = false;
      return;
    }
    const present = pendingApprovals.some(
      (entry) =>
        entry.runId === localAccessDialog.runId &&
        entry.nodeId === localAccessDialog.nodeId &&
        entry.checkpointKind === 'local_network_access',
    );
    if (present) {
      localAccessSeenRef.current = true;
      return;
    }
    if (localAccessSeenRef.current) {
      resolvedCheckpointsRef.current.add(pendingCheckpointKey(localAccessDialog));
      setLocalAccessDialog(null);
      void refreshRun();
    }
  }, [pendingApprovals, localAccessDialog, refreshRun]);

  const sensitiveActionSeenRef = useRef(false);
  useEffect(() => {
    if (sensitiveActionDialog === null) {
      sensitiveActionSeenRef.current = false;
      return;
    }
    const present = pendingApprovals.some(
      (entry) =>
        entry.runId === sensitiveActionDialog.runId &&
        entry.nodeId === sensitiveActionDialog.nodeId &&
        entry.checkpointKind === 'sensitive_action',
    );
    if (present) {
      sensitiveActionSeenRef.current = true;
      return;
    }
    if (sensitiveActionSeenRef.current) {
      resolvedCheckpointsRef.current.add(pendingCheckpointKey(sensitiveActionDialog));
      setSensitiveActionDialog(null);
      void refreshRun();
    }
  }, [pendingApprovals, sensitiveActionDialog, refreshRun]);

  const loadMoreRuns = useCallback(async () => {
    if (!hasValidGraphId()) return;
    if (runCursor === null) return;
    try {
      const page = await listRuns({
        ...(activeGraphId === null ? {} : { graphId: activeGraphId }),
        cursor: runCursor,
      });
      setRunHistory((current) => [...current, ...page.runs]);
      setRunCursor(page.nextCursor ?? null);
    } catch (cause) {
      reportError(cause);
    }
  }, [activeGraphId, reportError, runCursor, hasValidGraphId]);

  /**
   * Toggle 「收藏锁定」 and persist it (`PUT /runs/:runId/favorite`).
   *
   * The design treats a starred run as locked: starring sets both `favorite` and `locked`, so
   * the run is exempt from pruning and DELETE refuses it until unlocked. The row flips
   * optimistically, then reconciles to the server's returned `{favorite, lockedAt}`; a failure
   * reverts to the previous state so the badge never lies.
   */
  const handleToggleRunFavorite = useCallback(
    (runId: string, favorite: boolean) => {
      let previous: { favorite?: boolean; lockedAt?: string | null } | undefined;
      setRunHistory((list) =>
        list.map((entry) => {
          if (entry.runId !== runId) return entry;
          previous = { favorite: entry.favorite ?? false, lockedAt: entry.lockedAt ?? null };
          return {
            ...entry,
            favorite,
            lockedAt: favorite ? new Date().toISOString() : null,
          } as RunHistoryEntry;
        }),
      );
      void setRunFavorite(runId, { favorite, locked: favorite })
        .then((saved) => {
          setRunHistory((list) =>
            list.map((entry) =>
              entry.runId === runId
                ? ({ ...entry, favorite: saved.favorite, lockedAt: saved.lockedAt } as RunHistoryEntry)
                : entry,
            ),
          );
        })
        .catch((cause: unknown) => {
          setRunHistory((list) =>
            list.map((entry) =>
              entry.runId === runId && previous !== undefined
                ? ({ ...entry, ...previous } as RunHistoryEntry)
                : entry,
            ),
          );
          reportError(cause);
        });
    },
    [reportError],
  );

  /** Delete one run and drop it from the list; the selection follows the newest on its own. */
  const deleteRunNow = useCallback(async (runId: string): Promise<void> => {
    await deleteRun(runId);
    setRunHistory((list) => list.filter((entry) => entry.runId !== runId));
    if (selectedRunIdRef.current === runId) {
      setSelectedRunId(null);
      // If the deleted run was the one being replayed, drop `?run=` so a reload does not open
      // a dead history link (Issue #122 scenario F).
      viewMode.setDraftGraph(activeGraphIdRef.current);
    }
  }, [viewMode.setDraftGraph]);

  /**
   * Delete one run after confirmation. A locked run answers 409 `run_locked`; that is not a
   * generic failure, so it opens an unlock prompt instead of a red error banner.
   */
  const handleDeleteRun = useCallback(
    (runId: string) => {
      void deleteRunNow(runId).catch((cause: unknown) => {
        if (isRunLockedConflict(cause)) {
          setDeleteBlockedRunId(runId);
          return;
        }
        reportError(cause);
      });
    },
    [deleteRunNow, reportError],
  );

  /** From the locked-delete prompt: clear the lock, then retry the delete. */
  const handleUnlockAndDelete = useCallback(
    (runId: string) => {
      setDeleteBlockedRunId(null);
      void (async () => {
        try {
          const saved = await setRunFavorite(runId, { favorite: false, locked: false });
          setRunHistory((list) =>
            list.map((entry) =>
              entry.runId === runId
                ? ({ ...entry, favorite: saved.favorite, lockedAt: saved.lockedAt } as RunHistoryEntry)
                : entry,
            ),
          );
          await deleteRunNow(runId);
        } catch (cause) {
          reportError(cause);
        }
      })();
    },
    [deleteRunNow, reportError],
  );

  const handleEditSourceInput = useCallback(
    (nodeId: string, input: { value?: unknown; attachments?: { assetUri: string; name?: string; mimeType?: string; sizeBytes?: number }[] }) => {
      void propose([{ kind: 'setSourceInput', nodeId, ...input }], `entry ${nodeId}`);
    },
    [propose],
  );

  /**
   * Upload one or more files and add them to an entry in a single graph edit.
   *
   * A multi-select or multi-file drop used to call `propose` once per file, each with the
   * same stale `baseRevision` — every save after the first lost the 409 race. Upload every
   * byte first, collect the full metadata (name, MIME, size) so the drawer lists real file
   * names, then merge all of them into one `setSourceInput` submit. Bytes still never enter
   * the graph: only the resulting `sl://` URIs are recorded.
   */
  const handleUploadSourceAsset = useCallback(
    async (nodeId: string, files: File[]) => {
      // A frozen snapshot is inspect-only: do not even upload bytes that the (guarded)
      // proposal would never attach, which would leave orphaned storage objects.
      if (viewingSnapshotRef.current) return;
      try {
        const uploaded: { assetUri: string; name: string; mimeType: string; sizeBytes: number }[] = [];
        for (const file of files) {
          const contentType = file.type === '' ? 'application/octet-stream' : file.type;
          const target = await createUploadTarget({ fileName: file.name, contentType });
          await uploadStorageBytes(target.uploadUrl, file, contentType);
          uploaded.push({
            assetUri: target.storageUri,
            name: file.name,
            mimeType: contentType,
            sizeBytes: file.size,
          });
        }
        if (uploaded.length === 0) return;
        const node = graph?.nodes.find((candidate) => candidate.id === nodeId);
        const existing =
          node !== undefined && node.nodeType === 'artifact'
            ? sourceInputAttachments(node.sourceInput)
            : [];
        const byUri = new Map(existing.map((attachment) => [attachment.assetUri, attachment]));
        for (const attachment of uploaded) byUri.set(attachment.assetUri, attachment);
        await propose(
          [{ kind: 'setSourceInput', nodeId, attachments: [...byUri.values()] }],
          `entry ${nodeId}`,
        );
      } catch (cause) {
        reportError(cause);
      }
    },
    [graph, propose, reportError],
  );

  const handleEditArtifactType = useCallback(
    (nodeId: string, dataType: DataTypeSpec) => {
      void propose([{ kind: 'updateArtifactType', nodeId, dataType }], `retype ${nodeId}`);
    },
    [propose],
  );

  const handleLinkingAction = useCallback(
    (action: LinkingAction) => {
      const mutation = linkingMutation(action);
      if (mutation === null) return;
      void propose([mutation], action.label);
    },
    [propose],
  );

  /**
   * Hand a broken edge to the workflow agent as a pre-filled repair instruction.
   *
   * This replaces the four dead "repair" buttons that only closed the panel: the operator
   * lands in the conversation with a concrete Chinese sentence to send, and every visible
   * button on the warning now does something.
   */
  const handleAskAgent = useCallback((instruction: string) => {
    setSelectedNodeId(null);
    setAgentPanelOpen(true);
    setStepEditTarget(null);
    setAgentSeed({ text: instruction, nonce: Date.now() });
  }, []);

  const submitAgent = useCallback(
    async (
      scope: AgentScope,
      instruction: string,
      mode: AgentMode,
    ) => {
      if (!hasValidGraphId()) return;
      setAgentPending(true);
      setAgentError(null);
      setAgentNotice(null);
      try {
        const reply = await agentMutate({
          scope,
          instruction,
          baseRevision: preview.revision,
          ...(runId === null ? {} : { runId }),
          // The agent reads the draft it is proposing changes to, so it has to know which
          // workflow that is. Without it the proposal describes another graph.
          ...(activeGraphIdRef.current === null ? {} : { graphId: activeGraphIdRef.current }),
        });
        // A runtime reply is a steering instruction, not a draft edit: it must never be
        // routed into the preview machine, or Apply would write an empty batch. Show the
        // confirmation in the inspector instead of silently dropping it.
        if (reply.steering !== undefined) {
          setAgentNotice(`已向节点「${reply.steering.nodeId}」发送本次运行的纠偏指令。`);
          return;
        }
        if (reply.mutations.length > 0) {
          const label =
            scope.kind === 'graph'
              ? '调整工作流'
              : mode === 'runtime'
                ? '只改本次结果'
                : '修改流程模板';
          await propose(reply.mutations, label, reply);
        } else {
          // The agent answered with an explanation rather than a change (e.g. "nothing to
          // fix"). Surface it so the turn does not look like it did nothing.
          setAgentNotice(reply.summary);
        }
      } catch (cause) {
        if (cause instanceof ApiRequestError && cause.status === 409) {
          await reloadAfterConflict();
          return;
        }
        setAgentError(messageOf(cause));
      } finally {
        setAgentPending(false);
      }
    },
    [preview.revision, propose, reloadAfterConflict, runId, hasValidGraphId],
  );

  /**
   * 「只改本次结果」— send a run-scoped temporary correction through `/workbench/agent`.
   *
   * Unlike `onSteer` (which needs an active job), this works while the run is `queued` or
   * `waiting_approval`. `submitAgent` already routes a runtime-scope reply into the steering
   * confirmation; for `waiting_approval` the copy is made honest — the correction takes effect
   * only when that step continues.
   */
  const handleRuntimeSteer = useCallback(
    async (nodeId: string, instruction: string) => {
      if (selectedRunId === null) return;
      const waiting = run?.status === 'waiting_approval';
      await submitAgent(
        { kind: 'node', nodeId, mode: 'runtime', runId: selectedRunId },
        instruction,
        'runtime',
      );
      if (waiting) setAgentNotice('已发送临时纠偏，将在该步骤继续执行时生效');
    },
    [submitAgent, selectedRunId, run?.status],
  );

  /**
   * Issue #120 §2: before the #82 single-step preview dry-run, converge the layout debounce
   * and snapshot the canvas into `layoutHold`. Returns the converged revision so the task
   * previews/applies against the same base.
   */
  const handleStepEditPreviewBegin = useCallback(async (): Promise<number> => {
    // P1-4: establish the opening marker synchronously before the await, so (a) a drag during
    // the flush stays in memory (P1-1) and (b) a cleanup/unmount can still release the hold
    // even while `beginPreviewHold` is still in flight.
    layoutHoldCancelRequestedRef.current = false;
    const openEpoch = layoutHoldOpenEpochRef.current;
    setPreviewOpening(true);
    const snapshot = await beginPreviewHold();
    // P2-2: an undo/redo during the flush bumps the epoch (and sets the cancel flag); the late
    // hold must not land or it would cover the undone coordinates.
    if (
      layoutHoldCancelRequestedRef.current ||
      layoutHoldOpenEpochRef.current !== openEpoch
    ) {
      setPreviewOpening(false);
      return snapshot.revision;
    }
    updateLayoutHold({
      basePositions: snapshot.basePositions,
      baseViewport: snapshot.baseViewport,
      heldPositions: cloneCanvasPositions(snapshot.basePositions),
    });
    setPreviewOpening(false);
    return snapshot.revision;
  }, [beginPreviewHold, setPreviewOpening, updateLayoutHold]);

  /**
   * Release the #82 preview hold without applying: restore the pre-preview coordinates and
   * viewport locally (no PUT, no revision bump).
   *
   * The opening marker is owned by `handleStepEditPreviewBegin` (begin/end are balanced
   * there); this handler only flags a cancellation so a still-in-flight opening does not land
   * a late hold. Decrementing the opening depth here would unbalanced the counter (P2-3).
   */
  const handleStepEditLayoutHoldChange = useCallback(
    (held: boolean) => {
      if (held) return;
      layoutHoldCancelRequestedRef.current = true;
      const hold = layoutHoldRef.current;
      if (hold === null) {
        return;
      }
      const wb = workbenchRef.current;
      if (wb.graph !== null && wb.blackboard !== null) {
        wb.replace(
          wb.graph,
          wb.blackboard,
          preview.canUndo,
          preview.canRedo,
          hold.basePositions,
        );
      }
      updateLayoutHold(null);
      canvasRef.current?.setViewport(hold.baseViewport);
    },
    [preview.canRedo, preview.canUndo, setPreviewOpening, updateLayoutHold],
  );

  /**
   * After a step edit is applied to the canvas: reload the draft so the write is visible,
   * pulse the target node and show a light top toast. The apply already went through
   * `/workbench/mutations`, so it is on the server undo stack and `⌘Z` reverts it.
   *
   * Issue #120 §2/§3: if a #82 preview hold was active, persist its held coordinates with a
   * `pushUndo:false` save against the reloaded revision so they merge into that same undo row.
   */
  const handleStepEditApplied = useCallback(
    async (nodeId: string, applySummary?: SkillVariantApplySummary) => {
      const scope = captureDraftScope();
      const hold = layoutHoldRef.current;
      let layoutSaveFailed = false;
      try {
        // Keep the shell mounted: a non-silent reload flips `workbench.loading` and early-returns
        // the loading screen, unmounting an open StepEditDrawer (WP6 D1). The applied/restored
        // panel must stay on screen through the reload.
        const state = await workbench.reload({ silent: true });
        if (scope !== null && !isDraftScopeCurrent(scope)) {
          updateLayoutHold(null);
          return;
        }
        let revision = state.revision;
        let canRedo = state.canRedo;
        if (hold !== null) {
          const heldPositions = hold.heldPositions;
          try {
            const saved = await saveWorkbench({
              graph: state.graph,
              blackboard: state.blackboard,
              positions: heldPositions,
              baseRevision: revision,
              pushUndo: false,
              ...(scope === null ? {} : { graphId: scope.graphId }),
            });
            if (scope !== null && !isDraftScopeCurrent(scope)) {
              updateLayoutHold(null);
              return;
            }
            revision = saved.revision;
            canRedo = saved.canRedo;
            previewRevisionRef.current = revision;
          } catch {
            if (scope !== null && !isDraftScopeCurrent(scope)) {
              updateLayoutHold(null);
              return;
            }
            layoutSaveFailed = true;
            setToast('布局保存失败，请重试整理画布');
          }
          workbench.replace(
            state.graph,
            state.blackboard,
            state.canUndo,
            canRedo,
            heldPositions,
          );
        }
        previewRevisionRef.current = revision;
        updateLayoutHold(null);
        dispatch({
          type: 'reset',
          revision,
          canUndo: state.canUndo,
          canRedo,
        });
        if (hold !== null) bumpLayoutAnimation();
      } catch (cause) {
        updateLayoutHold(null);
        reportError(cause);
      }
      setStepEditAppliedNode(nodeId);
      // P2-6: a failed layout save already showed its retry hint; do not clobber it with the
      // success toast. Issue #147 A3: when the apply expired stale auto-optimisation
      // suggestions / cancelled a trial / lifted a freeze, say so in one clear line.
      if (!layoutSaveFailed) setToast(applyLinkageToast(applySummary) ?? '已应用到画布，可用 ⌘Z 撤销');
      // Issue #147 P1-4: refresh evolution state / records / versions on *every* apply (B1 and
      // B2) so expired suggestions leave the todo and badges update even when the backend sent
      // no applySummary. `refreshVersionState` = reloadEvolution + reloadSkillVersionDetails.
      const evolutionGraphId = scope?.graphId ?? evolutionGraphIdRef.current;
      if (evolutionGraphId !== null && evolutionGraphId !== '') {
        // Never let a refresh failure surface as an unhandled promise rejection; report it.
        await refreshVersionStateGuarded(() => refreshVersionState(evolutionGraphId), reportError);
      }
      void stepEditTaskList.refresh();
    },
    [
      bumpLayoutAnimation,
      captureDraftScope,
      isDraftScopeCurrent,
      workbench,
      reportError,
      refreshVersionState,
      stepEditTaskList,
      updateLayoutHold,
    ],
  );

  /**
   * Issue #83 1B: an auto-applied linkage batch just landed. Reload the draft so the change is
   * visible, refresh `canUndo`, pulse the root step and raise the actionable LinkedApplyToast.
   */
  const handleLinkedApplied = useCallback(
    async (rootNodeId: string, payload: StepEditAppliedPayload) => {
      const scope = captureDraftScope();
      try {
        const state = await workbench.reload();
        if (scope !== null && !isDraftScopeCurrent(scope)) return;
        dispatch({
          type: 'reset',
          revision: state.revision,
          canUndo: state.canUndo,
          canRedo: state.canRedo,
        });
      } catch (cause) {
        reportError(cause);
      }
      setStepEditAppliedNode(rootNodeId);
      void stepEditTaskList.refresh();
      // Issue #83 3A/R2b P1-1: the draft just moved, but `definitionStale` is computed by the
      // read-only run view from the run snapshot vs the *current* draft. Draft changes fire no
      // run-stream event, so re-fetch the run or the stale mark never appears until something
      // else refreshes it.
      void refreshRun();
      let artifactCount = 0;
      let stepCount = 0;
      for (const id of payload.affectedNodeIds ?? []) {
        const kind = nodeKindMap[id];
        if (kind === 'artifact') artifactCount += 1;
        else if (kind === 'step' && id !== rootNodeId) stepCount += 1;
      }
      setLinkedApplyToast({
        rootNodeId,
        artifactCount,
        stepCount,
        hasScripts: (payload.scriptsPatches?.length ?? 0) > 0,
        applied: payload,
      });
    },
    [captureDraftScope, isDraftScopeCurrent, workbench, dispatch, reportError, stepEditTaskList, nodeKindMap, refreshRun],
  );

  /** Issue #83 §1: 「仅同步字段声明」 — the deterministic 0-LLM declaration completion. */
  const handleFieldSync = useCallback(
    (items: AlignmentItem[]) => {
      if (graph === null) return;
      const { mutations, syncedArtifactIds } = buildFieldSyncMutations(graph, items);
      if (mutations.length === 0) {
        setToast('没有可安全自动补齐的字段声明，请用「AI 自动对齐下游」');
        return;
      }
      void (async () => {
        await applyMutationsDirect(mutations, '同步字段声明');
        // R2b P1-1: re-pull the run view so the 3A stale mark reflects the just-synced fields.
        void refreshRun();
        const labels = syncedArtifactIds.map((id) => nodeLabelMap[id] ?? id);
        fieldSyncToastSeqRef.current += 1;
        setFieldSyncToast({
          eventId: fieldSyncToastSeqRef.current,
          artifactLabels: labels,
        });
      })();
    },
    [graph, applyMutationsDirect, nodeLabelMap, refreshRun],
  );

  /** Issue #83 1B: 「一键撤销本组联动」 — one undo snapshot already backs the whole batch. */
  const handleUndoLinked = useCallback(() => {
    setLinkedApplyToast(null);
    void handleUndo();
  }, [handleUndo]);

  /** Issue #83 4: 「查看改动」 re-opens the drawer on the applied diff. */
  const handleViewLinkedChanges = useCallback(() => {
    if (linkedApplyToast === null) return;
    setSelectedNodeId(null);
    setDrawerTab(null);
    setAgentPanelOpen(false);
    setEvolutionDrawerOpen(false);
    setAppliedSnapshot({ nodeId: linkedApplyToast.rootNodeId, payload: linkedApplyToast.applied });
    setStepEditTarget({ nodeId: linkedApplyToast.rootNodeId, mode: 'edit' });
    setLinkedApplyToast(null);
  }, [linkedApplyToast]);

  /**
   * Issue #83 3A: 「重跑下游刷新产物」 from the applied footer / toast. On a structural change or
   * a missing run the hook degrades to a plain sentence plus 「从头完整运行」, never a raw code.
   */
  const handleRerunDownstream = useRerunDownstream({
    sourceRunId: runId,
    ensureDefinitionApplied: async () => {
      if (preview.preview !== null) await applyPreview();
      return true;
    },
    rerun: (sourceRunId: string, nodeId: string) =>
      rerunNode(sourceRunId, nodeId, { scope: 'downstream' }),
    onRerunStarted: async (newRunId: string) => {
      setSelectedRunId(newRunId);
      const activeGraph = activeGraphIdRef.current;
      if (activeGraph !== null) {
        const page = await listRuns({ graphId: activeGraph });
        setRuns(page.runs);
        setRunHistory(page.runs);
        setRunCursor(page.nextCursor ?? null);
      }
    },
    notify: (message: string, options: { offerFullRun: boolean }) =>
      setRerunFallback({ message, offerFullRun: options.offerFullRun }),
  });

  /**
   * Blackboard edits arrive once per keystroke, so they are debounced into one save.
   *
   * These are manual shared-settings edits, not AI proposals: they are written straight
   * through `persistSharedSettings` (non-dry-run + undo stack) rather than the preview
   * machine. A dry-run proposal would leave a pure blackboard change looking like "没有任何改动"
   * — the preview sheet could never apply it — so the value was lost on refresh. Writing
   * directly keeps the on-screen value and the persisted value identical, and still debounces
   * a burst of keystrokes into a single write.
   */
  const handleBlackboardChange = useCallback(
    (next: BlackboardSnapshot) => {
      if (viewingSnapshotRef.current) return;
      if (!hasValidGraphId()) return;
      const scope = captureDraftScope();
      if (scope === null) return;
      const pauseExternalSync = pauseMigrationDraftForExternalSync(scope);
      draftEditEpochRef.current += 1;
      workbench.setBlackboard(next);
      // R1 P1-1 / R3 P1-2: keep the optimistic value on screen while an external draft update
      // pauses this dirty draft, but never arm a delayed write against the stale revision.
      if (pauseExternalSync || isMigrationDraftWritePaused(scope)) return;
      const entry = {
        next,
        scope,
        generation: draftWriteGenerationRef.current,
      };
      pendingBlackboardRef.current = entry;
      if (blackboardTimer.current !== null) clearTimeout(blackboardTimer.current);
      blackboardTimer.current = setTimeout(() => {
        blackboardTimer.current = null;
        if (pendingBlackboardRef.current !== entry) return;
        // Diff against what the server last acknowledged (inside the queue) so a deletion made
        // inside the debounce window still names its `removeKeys` (P1-8).
        pendingBlackboardRef.current = null;
        if (
          entry.generation !== draftWriteGenerationRef.current ||
          !isDraftScopeCurrent(entry.scope) ||
          isMigrationDraftWritePaused(entry.scope)
        ) {
          return;
        }
        persistSharedSettings(next, '编辑共享设定');
      }, BLACKBOARD_DEBOUNCE_MS);
    },
    [
      captureDraftScope,
      isDraftScopeCurrent,
      isMigrationDraftWritePaused,
      pauseMigrationDraftForExternalSync,
      persistSharedSettings,
      workbench,
      hasValidGraphId,
    ],
  );

  const highlight: FlowHighlight = useMemo(() => {
    // After an apply the diff stays highlighted so the operator can see what landed, but a
    // new proposal replaces it: two diffs on screen at once would describe states that never
    // coexisted.
    const diff = preview.preview?.diff ?? preview.lastDiff;
    const base = diff === null || graph === null ? emptyHighlight() : highlightFromDiff(diff, graph);
    // A just-applied single-step AI edit pulses its node for a beat, independent of any diff.
    if (stepEditAppliedNode === null) return base;
    return {
      ...base,
      modifiedNodeIds: [...new Set([...base.modifiedNodeIds, stepEditAppliedNode])],
    };
  }, [preview.preview, preview.lastDiff, graph, stepEditAppliedNode]);

  // Clear the applied-node pulse after a short beat so it never lingers as a selection.
  useEffect(() => {
    if (stepEditAppliedNode === null) return;
    const timer = setTimeout(() => setStepEditAppliedNode(null), 2600);
    return () => clearTimeout(timer);
  }, [stepEditAppliedNode]);

  const previewDiagnostics = preview.preview?.diagnostics ?? [];

  /**
   * The node the unified right-hand drawer describes.
   *
   * Any selected node — a step, an intermediate artifact, a decision point, a deliverable or
   * an entry — is described by the same 400px drawer. `key={node.id}` at the call site makes
   * every local form state reset when the selection changes.
   */
  const selectedNode =
    (displayGraph ?? graph) === null || selectedNodeId === null
      ? undefined
      : (displayGraph ?? graph)!.nodes.find((node) => node.id === selectedNodeId);

  /** The step the single-step AI edit drawer is locked to (Issue #82 WP2B). */
  const stepEditNode =
    stepEditTarget === null || graph === null
      ? undefined
      : graph.nodes.find((node) => node.id === stepEditTarget.nodeId);

  /* ---- derived values the shell's chrome reads ---- */

  /*
   * The validation split the top bar's summary badge counts.
   *
   * `validateTypes` answers one list; the split by `state` is the *presentation* of it, and
   * it lives here so the badge, the run gate and the diff preview all count the same way.
   * `incompatible` is the run-blocking state; `warning` is advisory.
   */
  const diagnostics = useMemo(() => (graph === null ? [] : validateTypes(graph)), [graph]);
  const errors = useMemo(
    () => diagnostics.filter((entry) => entry.state === 'incompatible'),
    [diagnostics],
  );
  const warnings = useMemo(
    () => diagnostics.filter((entry) => entry.state === 'warning'),
    [diagnostics],
  );
  /**
   * The edges the pre-run check is blocking on, derived live from the draft.
   *
   * Two sources, because structure and content are validated separately: `validateTypes`
   * flags an incompatible connection, while `validateGraph` flags structural breakage such
   * as an unknown slot or a wrong direction. Both carry the offending edge id, so merging
   * them means 「画布定位」 actually pulses the line the operator must fix. Derived rather
   * than stored: fixing the connection changes the graph and the highlight clears by
   * itself, and nothing about it can block an edit.
   */
  const blockedEdgeIds = useMemo(() => {
    if (graph === null) return [];
    const ids = new Set<string>();
    for (const entry of errors) {
      if (entry.edgeId !== null) ids.add(entry.edgeId);
    }
    for (const issue of validateGraph(graph)) {
      if (issue.edgeId !== undefined) ids.add(issue.edgeId);
    }
    return Array.from(ids);
  }, [errors, graph]);

  /**
   * The broken edge the warning overlay is describing.
   *
   * `analyzeLinking` is keyed by the node the operator touched, and a card can sit on
   * several edges, so the panel shows the first broken link whose node is this card. The
   * repairs it carries are the same objects `linkingMutation` consumes, which is what keeps
   * the button and the mutation from drifting apart.
   */
  const openEdgeWarning: BrokenLink | null = useMemo(() => {
    if (graph === null || edgeWarningNodeId === null) return null;
    const report = analyzeLinking(graph, edgeWarningNodeId);
    return (
      report.broken.find(
        (link) =>
          link.artifactNodeId === edgeWarningNodeId || link.stepNodeId === edgeWarningNodeId,
      ) ?? null
    );
  }, [graph, edgeWarningNodeId]);

  const workflowName =
    buildJob !== null
      ? `${buildJob.name === '' ? '新建工作流' : buildJob.name}（草稿）`
      : (workflows.find((workflow) => workflow.graphId === activeGraphId)?.name ??
        '未命名工作流');
  const lockedMigrationScope =
    migrationStatus !== null && migrationStatus.scope.mode === 'locked_workflow'
      ? migrationStatus.scope
      : null;
  const migrationScopeWorkflowName =
    lockedMigrationScope === null
      ? workflowName
      : (workflows.find((workflow) => workflow.graphId === lockedMigrationScope.graphId)?.name ??
        workflowName);

  /** Real elapsed for the build UI: measured from the first event, or from submit before it. */
  const buildElapsedMs =
    buildJob === null
      ? 0
      : Math.max(0, (buildClock === 0 ? Date.now() : buildClock) - (buildProgress.startedAt ?? buildStartedAt));

  /**
   * Background/recoverable jobs for the 2B badge. Protocol #4: the list endpoint already
   * returns every recoverable job (running, paused, failed, stopped). The job currently open
   * foreground is excluded so the same task never renders both the status pill and a resume
   * badge (and never overflows the 1280/1440 top bar); it only reappears after switching away.
   */
  const resumableBuilds = activeBuilds.filter(
    (entry) => entry.creationId !== buildJob?.creationId,
  );

  /** A graph with no nodes is the empty state, not a canvas with nothing on it. */
  const isBlankGraph = graph !== null && graph.nodes.length === 0;

  const { zoomPercent, canZoomIn, canZoomOut } = zoomReadout(canvasZoom);

  /** Open the in-place rename editor on the selected node (F2 / the palette's rename). */
  const requestRename = useCallback(() => {
    if (selectedNodeId === null) return;
    renameNonceRef.current += 1;
    setRenameRequest({ nodeId: selectedNodeId, nonce: renameNonceRef.current });
  }, [selectedNodeId]);

  /** Route a command-palette id back to exactly one shell handler. */
  const handlePaletteExecute = useCallback(
    (id: string) => {
      setPaletteOpen(false);
      if (id === 'action:run') {
        void handleStartRun(false);
        return;
      }
      if (id === 'action:stop') {
        void handleStopRun();
        return;
      }
      if (id === 'action:tidy') {
        // The palette is one of the four tidy entries; it consumes the same unified guard.
        if (!tidyDisabled) void handleTidy();
        return;
      }
      if (id === 'action:undo') {
        void handleUndo();
        return;
      }
      if (id === 'action:redo') {
        void handleRedo();
        return;
      }
      if (id === 'action:next-pending') {
        focusNextApproval();
        return;
      }
      if (id === 'action:toggle-data-panel') {
        setDataPanelExpanded((value) => !value);
        return;
      }
      if (id === 'action:export-deliverables') {
        setDeliverablesOpen(true);
        return;
      }
      if (id === 'action:open-settings') {
        openSettings();
        return;
      }
      if (id.startsWith('node:')) {
        const nodeId = id.slice('node:'.length);
        // Switching to a node drops any connection selection, or a later ⌫ would cut the edge
        // the operator left behind instead of the node they are now looking at.
        setSelectedEdgeId(null);
        setSelectedNodeId(nodeId);
        focusNonceRef.current += 1;
        setFocusRequest({ nodeId, nonce: focusNonceRef.current });
        return;
      }
      if (id.startsWith('workflow:')) {
        void switchWorkflow(id.slice('workflow:'.length));
        return;
      }
      if (id.startsWith('run:')) {
        // Same routed history entry the run-history menu uses (review P1-2).
        enterHistoryRun(id.slice('run:'.length));
        return;
      }
    },
    [
      handleStartRun,
      handleStopRun,
      handleTidy,
      handleUndo,
      handleRedo,
      focusNextApproval,
      openSettings,
      switchWorkflow,
      tidyDisabled,
      enterHistoryRun,
    ],
  );

  // The palette's contents, rebuilt only when the snapshot it reads changes.
  const commands = useMemo(
    () =>
      buildCommands({
        nodes: (graph?.nodes ?? []).map((node) => ({
          id: node.id,
          label: node.label,
          nodeType: node.nodeType,
        })),
        workflows: workflows.map((workflow) => ({
          graphId: workflow.graphId,
          name: workflow.name,
          nodeCount: workflow.nodeCount,
        })),
        runs: runHistory.map((entry) => ({
          runId: entry.runId,
          runNumber: entry.runNumber,
          createdAt: entry.createdAt,
          statusLabel: RUN_STATUS_LABELS[entry.status] ?? entry.status,
        })),
        dataPanelExpanded,
        tidyLabel,
        tidyDisabled,
        tidying,
      }),
    [graph, workflows, runHistory, dataPanelExpanded, tidyLabel, tidyDisabled, tidying],
  );

  // Global keybindings (⌘K, ⌘⏎, undo/redo, F2/⌘D/⌫ …). Disabled until a graph is loaded;
  // a centred modal owns the keyboard so the palette never stacks over a dialog.
  useGlobalShortcuts(
    {
      onTogglePalette: () => setPaletteOpen((value) => !value),
      onRun: () => void handleStartRun(false),
      onUndo: () => void handleUndo(),
      onRedo: () => void handleRedo(),
      onTidy: () => void handleTidy(),
      onFocusNextPending: focusNextApproval,
      onRenameSelected: requestRename,
      onCopySelected: () => {
        if (selectedNodeId !== null) handleNodeAction({ kind: 'copy', nodeId: selectedNodeId });
      },
      onDeleteSelected: () => {
        // A selected connection wins over a selected node: the canvas syncs `selectedEdgeId`
        // up, and deleting the edge must go through the same server mutation so it stays
        // undoable (F3).
        if (selectedEdgeId !== null) {
          handleDisconnectEdge(selectedEdgeId);
          setSelectedEdgeId(null);
          return;
        }
        if (selectedNodeId !== null) handleNodeAction({ kind: 'delete', nodeId: selectedNodeId });
      },
    },
    {
      enabled: graph !== null && !desktopOnboardingBlocked,
      paletteOpen,
      tidyDisabled,
      // Every centred modal / dimming overlay owns the keyboard, Cmd+K included; otherwise
      // Delete/Backspace would edit the canvas behind it (F4).
      modalOpen:
        settingsOpen ||
        preflight !== null ||
        importWizardOpen ||
        reviewNodeId !== null ||
        branchCompare !== null ||
        deliverablesOpen ||
        loginDrawer !== null ||
        localAccessDialog !== null ||
        sensitiveActionDialog !== null ||
        buildJob !== null,
    },
  );

  const evolutionNodeLabel = useCallback(
    (nodeId: string): string => {
      const target = displayGraph ?? graph;
      const node = target?.nodes.find((candidate) => candidate.id === nodeId);
      if (node !== undefined && node.label.trim() !== '') return node.label;
      return nodeId;
    },
    [displayGraph, graph],
  );
  const evolutionRunNumber = useCallback(
    (targetRunId: string): number | undefined => {
      if (run?.runId === targetRunId) return run.runNumber;
      return runHistory.find((entry) => entry.runId === targetRunId)?.runNumber;
    },
    [run, runHistory],
  );

  // P0 (UX R1): the desktop first-run gate must run BEFORE every workbench early return
  // (loading, missing empty workspace, missing/deleted workflow, null graph) so a fresh
  // userData opening `/` can never skip the onboarding trust / download surface. All hooks
  // above have already run, so moving this early return does not change hook order.
  if (desktopOnboardingBlocked) {
    return (
      <main className="relative flex h-full w-full flex-col overflow-hidden bg-canvas-bg">
        <DesktopOnboardingScreen
          onDone={() => setDesktopOnboardingDismissed(true)}
          onSkip={() => setDesktopOnboardingDismissed(true)}
        />
      </main>
    );
  }

  if (bootstrapRecovery !== null) {
    return (
      <main className="sl-titlebar-safe-top dot-grid-canvas flex h-full w-full items-center justify-center bg-canvas-bg p-space-xl">
        <div data-desktop-titlebar-drag-region="true" aria-hidden="true" className="sl-titlebar-drag-strip" />
        <div
          className="w-full max-w-[440px] rounded-xl border border-border bg-surface p-space-lg floating-shadow"
          data-bootstrap-recovery="true"
          data-bootstrap-recovery-graph-id={bootstrapRecovery.graphId}
        >
          <h1 className="font-headline-sm text-headline-sm text-text-primary">
            工作流已创建，画布暂时无法读取
          </h1>
          <p className="mt-1.5 font-body-md text-body-md leading-relaxed text-text-secondary">
            已保留工作流 ID：{bootstrapRecovery.graphId}。不会重复创建工作流，可以重试读取画布。
          </p>
          <p
            data-bootstrap-recovery-error="true"
            className="mt-space-sm rounded-lg bg-danger-soft/50 px-2.5 py-1.5 font-body-sm text-body-sm text-danger-ink"
          >
            {bootstrapRecovery.message}
          </p>
          <button
            type="button"
            onClick={() => void handleRetryBootstrapRead(bootstrapRecovery.graphId)}
            disabled={bootstrapping}
            className="mt-space-md flex h-8 items-center gap-1.5 rounded-lg bg-accent-solid px-3.5 font-label-md text-label-md text-white hover:bg-accent-solid-hover disabled:opacity-40"
          >
            {bootstrapping ? '读取中…' : '重试读取'}
          </button>
        </div>
      </main>
    );
  }

  if (bootstrapping && activeGraphId !== null && workbench.missing) {
    return (
      <main
        className="sl-titlebar-safe-top flex h-full w-full items-center justify-center bg-canvas-bg"
        data-bootstrap-progress="true"
      >
        <div data-desktop-titlebar-drag-region="true" aria-hidden="true" className="sl-titlebar-drag-strip" />
        <div className="flex flex-col items-center gap-2">
          <span className="h-5 w-5 animate-spin rounded-full border-2 border-border border-t-accent" />
          <span className="font-body-sm text-body-sm text-text-secondary">正在创建示例工作流…</span>
          <span
            className="font-body-sm text-body-sm text-text-secondary"
            data-bootstrap-progress-label="true"
          >
            创建中…
          </span>
        </div>
      </main>
    );
  }

  if (workbench.loading) {
    return (
      <main className="sl-titlebar-safe-top flex h-full w-full items-center justify-center bg-canvas-bg">
        <div data-desktop-titlebar-drag-region="true" aria-hidden="true" className="sl-titlebar-drag-strip" />
        <div className="flex flex-col items-center gap-2">
          <span className="h-5 w-5 animate-spin rounded-full border-2 border-border border-t-accent" />
          <span className="font-body-sm text-body-sm text-text-secondary">正在读取画布…</span>
        </div>
      </main>
    );
  }

  /*
   * A workspace with no draft at all.
   *
   * Distinct from the empty canvas below: this one has no graph document to edit, so there
   * is nothing to draw and no shared material to name. The single action seeds the starter
   * pipeline, because an operator who has never used this needs an example more than a
   * blank grid.
   */
  if (workbench.missing && activeGraphId !== null) {
    return (
      <main className="sl-titlebar-safe-top dot-grid-canvas flex h-full w-full items-center justify-center bg-canvas-bg p-space-xl">
        <div data-desktop-titlebar-drag-region="true" aria-hidden="true" className="sl-titlebar-drag-strip" />
        <div className="w-full max-w-[440px] rounded-xl border border-border bg-surface p-space-lg floating-shadow">
          <h1 className="font-headline-sm text-headline-sm text-text-primary">
            该工作流不存在或已被删除
          </h1>
          <p className="mt-1.5 font-body-md text-body-md leading-relaxed text-text-secondary">
            链接里的工作流可能已被删除，或地址已经过期。可以回到默认工作流，或新建一个。
          </p>
          <div className="mt-space-md flex flex-wrap items-center gap-2">
            {defaultGraphId === null ? null : (
              <button
                type="button"
                className="flex h-11 items-center gap-1.5 rounded-lg bg-accent-solid px-3.5 font-label-md text-label-md text-white hover:bg-accent-solid-hover disabled:opacity-40 md:h-8"
                onClick={() => void handleOpenDefaultGraph()}
              >
                返回默认工作流
              </button>
            )}
            <button
              type="button"
              className="flex h-11 items-center gap-1.5 rounded-lg border border-border bg-surface-raised px-3.5 font-label-md text-label-md text-text-primary hover:bg-surface-sunken disabled:opacity-40 md:h-8"
              onClick={() => void handleCreateWorkflow()}
              disabled={bootstrapping}
            >
              {bootstrapping ? '创建中…' : '新建工作流'}
            </button>
          </div>
          {shellError === null ? null : (
            <p className="mt-space-sm rounded-lg bg-danger-soft/50 px-2.5 py-1.5 font-body-sm text-body-sm text-danger-ink">
              {shellError}
            </p>
          )}
        </div>
      </main>
    );
  }

  if (workbench.missing) {
    return (
      <main className="sl-titlebar-safe-top dot-grid-canvas flex h-full w-full items-center justify-center bg-canvas-bg p-space-xl">
        <div data-desktop-titlebar-drag-region="true" aria-hidden="true" className="sl-titlebar-drag-strip" />
        <div className="w-full max-w-[440px] rounded-xl border border-border bg-surface p-space-lg floating-shadow">
          <h1 className="font-headline-sm text-headline-sm text-text-primary">还没有任何工作流</h1>
          <p className="mt-1.5 font-body-md text-body-md leading-relaxed text-text-secondary">
            这个工作区还没保存过草稿。可以从一条小红书图文流水线开始——选题、正文、封面——再在上面改。
          </p>
          <button
            type="button"
            className="mt-space-md flex h-8 items-center gap-1.5 rounded-lg bg-accent-solid px-3.5 font-label-md text-label-md text-white hover:bg-accent-solid-hover disabled:opacity-40"
            onClick={() => void handleBootstrap()}
            disabled={bootstrapping}
          >
            <Icon name="auto_awesome" size={15} />
            <span>{bootstrapping ? '创建中…' : '创建示例工作流'}</span>
          </button>
          {shellError === null ? null : (
            <p className="mt-space-sm rounded-lg bg-danger-soft/50 px-2.5 py-1.5 font-body-sm text-body-sm text-danger-ink">
              {shellError}
            </p>
          )}
        </div>
      </main>
    );
  }

  if (graph === null || blackboard === null) {
    return (
      <main className="sl-titlebar-safe-top flex h-full w-full items-center justify-center bg-canvas-bg p-space-xl">
        <div data-desktop-titlebar-drag-region="true" aria-hidden="true" className="sl-titlebar-drag-strip" />
        <div className="w-full max-w-[440px] rounded-xl border border-border bg-surface p-space-lg floating-shadow">
          <div className="flex items-center gap-1.5">
            <Icon name="error" size={18} className="text-danger-ink" />
            <h1 className="font-title-md text-title-md text-text-primary">画布打不开</h1>
          </div>
          <p className="mt-1.5 font-body-sm text-body-sm leading-relaxed text-text-secondary">
            {shellError ?? workbench.error ?? '服务端没有返回工作台状态。'}
          </p>
          <button
            type="button"
            onClick={() => void handleRetryLoad()}
            className="mt-space-md h-8 rounded-lg border border-border bg-surface-raised px-3 font-label-md text-label-md text-text-primary hover:bg-surface-sunken"
          >
            重试
          </button>
        </div>
      </main>
    );
  }

  // The design's badge reads `Run #14 · 10:28 · 待拍板`; a truncated UUID is the debugging
  // token the plan bars from the top bar. Both call sites share one formatter so the top
  // bar and the deliverables overlay can never disagree about which run is on screen.
  const runLabel = (value: RunView | null): string =>
    value === null ? '未运行' : formatRunLabel(value, RUN_STATUS_LABELS);

  /*
   * The V2 shared-settings view the review sidebar and step drawer render.
   *
   * A sensitive parameter is always reduced to `••••••••（敏感已隐藏）` here — its plaintext is
   * never read into this value, so the review column cannot leak one by construction. The
   * secret-key list drives the step drawer's reference hint.
   */
  const reviewBlackboard = normalizeBlackboard(blackboard);
  const reviewSharedSettings = reviewBlackboard.params.map((param) => {
    const secret =
      param.secret || reviewBlackboard.secretRefs[param.key] !== undefined;
    if (secret) return { key: param.key, value: SECRET_MASK_LABEL };
    const value = reviewBlackboard.entries[param.key];
    return {
      key: param.key,
      value:
        value === undefined || value === ''
          ? '待填写'
          : typeof value === 'string'
            ? value
            : JSON.stringify(value),
    };
  });
  const reviewSharedAssets = reviewBlackboard.assets.map((asset) => ({
    name: asset.name,
    uploaded: asset.uploaded,
    ...(asset.mimeType === undefined ? {} : { mimeType: asset.mimeType }),
    ...(asset.sizeBytes === undefined ? {} : { sizeBytes: asset.sizeBytes }),
    ...(asset.purpose === undefined ? {} : { purpose: asset.purpose }),
  }));
  const secretParamKeyList = [...secretParamKeys(reviewBlackboard)];

  /*
   * The run-data panel in whichever of its two placements is live: the collapsed capsule on
   * the canvas floor, or the expanded dock under the canvas row. They never coexist, so one
   * helper keeps the prop list in a single place — the two placements can then never drift
   * apart on the run they show, the node they focus or the replay they start.
   */
  const renderRunDataPanel = (expanded: boolean) => (
    <RunDataPanel
      run={canvasRun}
      graph={displayGraph ?? graph}
      readOnly={viewingSnapshot}
      expanded={expanded}
      onToggleExpanded={() => setDataPanelExpanded((value) => !value)}
      onFocusNode={(id) => {
        setSelectedNodeId(id);
        focusNonceRef.current += 1;
        setFocusRequest({ nodeId: id, nonce: focusNonceRef.current });
      }}
      onReplay={() => void handleReplay()}
      replayBusy={starting}
    />
  );

  const liveWatchVisible =
    liveWatch !== null &&
    !liveWatchSuppressed(liveWatch, {
      loginSessionId: loginDrawer?.browserSessionId,
      stalledSessionId:
        stalledDialog === null
          ? undefined
          : (stalledDialog.checkpoint.browserSessionId ??
            streams[stalledDialog.nodeId]?.browserSessionId),
    });
  // Only a mounted, visible, collapsed overlay owns floor space; expanded full-screen or a
  // closed overlay reports no occupancy and must not push the diff preview upward.
  const liveWatchCollapsedHeight = liveWatchCollapsedHeightForFloor(
    liveWatch,
    liveWatchVisible,
    liveWatchCollapsed,
  );
  const liveWatchCollapsedOpen = liveWatchCollapsedHeight !== null;
  const liveWatchRightClearance =
    liveWatchCollapsedOpen && liveWatchCollapsed !== null && canvasViewport.width > 0
      ? liveWatchRightClearanceForCanvas(canvasViewport.right, liveWatchCollapsed.left)
      : null;

  const busy = preview.status !== 'idle';
  /*
   * The in-flight run, if any: the newest queued/running/waiting run. The unapplied-preview
   * banner offers a shortcut back to it because a draft edit never touches a frozen run.
   */
  const activeRun =
    runs.find(
      (entry) =>
        entry.status === 'queued' ||
        entry.status === 'running' ||
        entry.status === 'waiting_approval',
    ) ?? null;

  /*
   * The checkpoint an image comparison may answer: a branch group is actionable only when one
   * of its nodes is awaiting a decision. Without such a node there is no run to write the
   * pick back to, so the modal stays read-only and 「采纳放行」 is not surfaced (P1-3).
   */
  const branchCompareApprovalNodeId =
    branchCompare === null
      ? undefined
      : run?.nodes.find(
          (node) =>
            node.awaitingApproval !== undefined &&
            (branchCompare.nodeIds.includes(node.nodeId) ||
              node.awaitingApproval.branchCandidates.some((id) =>
                branchCompare.nodeIds.includes(id),
              )),
        )?.nodeId;

  const versionTrialDialogCandidate =
    versionTrialDialog === null
      ? undefined
      : findNodeSkillVersion(
          evolutionNodes,
          skillVersionData.versionsByNode,
          versionTrialDialog.nodeId,
          versionTrialDialog.versionId,
        );
  const versionTrialDialogBaseline =
    versionTrialDialog === null
      ? undefined
      : evolutionNodes[versionTrialDialog.nodeId]?.activeVersion;
  const versionTrialCandidateLabel =
    versionTrialDialog === null
      ? ''
      : skillVersionLabelFor(
          evolutionNodes,
          skillVersionData.versionsByNode,
          versionTrialDialog.nodeId,
          versionTrialDialog.versionId,
        ) ?? formatSkillVersionLabel(versionTrialDialogCandidate ?? { id: versionTrialDialog.versionId });
  const versionTrialBaselineLabel =
    versionTrialDialogBaseline === undefined
      ? undefined
      : (skillVersionLabelFor(
          evolutionNodes,
          skillVersionData.versionsByNode,
          versionTrialDialog?.nodeId ?? '',
          versionTrialDialogBaseline.id,
        ) ?? formatSkillVersionLabel(versionTrialDialogBaseline));
  return (
    // `relative` is load-bearing: the step drawer and the trace panel anchor to this box,
    // and without it they resolve against the window and slide up under the top bar.
    <main className="relative flex h-full w-full flex-col overflow-hidden bg-canvas-bg">
      <TopBar
        workflowName={workflowName}
        runLabel={runLabel(run)}
        runTone={
          run === null
            ? 'idle'
            : run.status === 'failed'
              ? 'failed'
              : run.status === 'waiting_approval'
                ? 'waiting'
                : run.status === 'running'
                  ? 'busy'
                  : 'idle'
        }
        warnings={warnings.length}
        onOpenAlignment={() => handleOpenAlignment()}
        errors={errors.length}
        pendingApprovals={
          pendingApprovals.filter((entry) => entry.checkpointKind === undefined).length
        }
        pendingLogins={
          pendingApprovals.filter((entry) => entry.checkpointKind === 'browser_login').length
        }
        pendingLocalAccess={
          pendingApprovals.filter((entry) => entry.checkpointKind === 'local_network_access').length
        }
        pendingSensitiveActions={
          pendingApprovals.filter((entry) => entry.checkpointKind === 'sensitive_action').length
        }
        deliverableCount={deliverables.length}
        canRun={graph !== null && buildJob === null && !newDraft && !viewingSnapshot}
        runDisabledTitle={
          newDraft
            ? '新建工作流草稿尚未保存，暂不能运行'
            : viewingSnapshot
              ? '正在查看历史运行快照，返回编辑草稿后可运行'
              : undefined
        }
        isRunning={run?.status === 'running' || starting}
        isDark={theme.isDark}
        showDesktopButton={desktopRuntime}
        onOpenDesktopManager={() => setDesktopManagerOpen(true)}
        desktopMigrationAvailable={migrationCapable}
        migrationChannelActive={migrationStatus?.enabled === true}
        migrationDrawerOpen={migrationDrawerOpen}
        onOpenMigrationDrawer={() => {
          setMigrationDrawerOpen(true);
          void refreshMigrationStatus();
          void refreshMigrationSecrets();
        }}
        tidyLabel={tidyLabel}
        tidyTitle={tidyTitle}
        tidyDisabled={tidyDisabled}
        tidying={tidying}
        trialSlot={
          newDraft ? null : (
            <TrialRunControls
              state={trialState}
              onChange={setTrialState}
              onSwitchToFull={handleTrialToFull}
              itemCandidates={trialItemCandidates}
              disabled={viewingSnapshot}
            />
          )
        }
        pendingReview={pendingReview}
        onOpenPendingReview={
          defaultReviewNodeId === null
            ? undefined
            : () => setReviewConsoleNodeId(defaultReviewNodeId)
        }
        buildSlot={
          <div className="flex min-w-0 items-center gap-1.5">
            {buildJob !== null && buildProgress.status !== 'settled' ? (
              <BuildStatusPill status={buildProgress.status} />
            ) : null}
            <BuildResumeBadge jobs={resumableBuilds} onResume={handleResumeBuild} />
          </div>
        }
        onOpenWorkflowMenu={() => {
          // On a phone the agent drawer and this dropdown can both sit at the bottom edge;
          // close the drawer so "新建工作流" is never intercepted by it.
          setAgentPanelOpen(false);
          setWorkflowMenuOpen((open) => !open);
        }}
        onOpenRunMenu={() => {
          setAgentPanelOpen(false);
          setEdgeWarningNodeId(null);
          const trigger = document.querySelector<HTMLElement>('[data-run-menu-trigger="true"]');
          if (trigger !== null) {
            const rect = trigger.getBoundingClientRect();
            setRunMenuAnchor({ left: rect.left, bottom: rect.bottom });
          } else {
            // P2-10: never reuse a previous run's anchor when the trigger cannot be measured.
            setRunMenuAnchor(null);
          }
          setRunMenuOpen((open) => !open);
        }}
        onRun={() => void handleStartRun(false)}
        onStop={() => void handleStopRun()}
        onFocusApprovals={focusNextApproval}
        onTidy={() => void handleTidy()}
        onUndo={() => void handleUndo()}
        onRedo={() => void handleRedo()}
        canUndo={!newDraft && preview.canUndo && !viewingSnapshot}
        canRedo={!newDraft && preview.canRedo && !viewingSnapshot}
        onOpenDeliverables={() => setDeliverablesOpen(true)}
        onToggleTheme={theme.toggle}
        onOpenSettings={() => openSettings()}
        evolutionPendingCount={pendingAutoSuggestionCount}
        evolutionRunning={evolutionRunning}
        evolutionDrawerOpen={evolutionDrawerOpen}
        onOpenEvolutionRecords={() => {
          if (evolutionDrawerOpen) setEvolutionDrawerOpen(false);
          else openEvolutionRecords(null);
        }}
      />

      <div className="relative flex min-h-0 flex-1">
        {newDraft ? null : (
          <SharedSettingsRail
            blackboard={blackboard}
            readOnly={viewingSnapshot || draftSwitching}
            onChange={handleBlackboardChange}
            count={
              normalizeBlackboard(blackboard).params.length +
              normalizeBlackboard(blackboard).assets.length
            }
            expanded={railOpen}
            onToggle={() => setRailOpen((open) => !open)}
            onUploadAssets={(files, options) => void handleUploadSharedAssets(files, options)}
            onRevealSecret={handleRevealSecret}
            onSaveSecret={handleSaveSecret}
            onRenameSecret={handleRenameSecret}
            highlightKey={railHighlight?.key}
            highlightNonce={railHighlight?.nonce}
          />
        )}

        <section
          ref={setCanvasSectionRef}
          className="relative min-w-0 flex-1 bg-canvas-bg"
          aria-label="工作流画布"
        >
          {/* The live build surface (Issue #35). It fills the canvas as an overlay so the top
              bar, menus and toasts keep working and the blank/template content underneath is
              untouched; it unmounts itself the moment the job settles. */}
          {buildJob !== null ? (
            <div className="absolute inset-0 z-30">
              <BuildWorkspace
                key={`${buildJob.creationId}:${buildJob.instruction}`}
                progress={buildProgress}
                instruction={buildJob.instruction}
                elapsedMs={buildElapsedMs}
                onStop={() => void handleStopBuild()}
                onContinue={() => void handleContinueBuild()}
                onRetry={() => void handleRetryBuild()}
                onRegenerate={(next) => void handleRegenerateBuild(next)}
                onAbandon={() => void handleAbandonBuild()}
              />
            </div>
          ) : null}

          <div
            data-canvas-top-chrome="true"
            className="pointer-events-none absolute inset-x-0 top-0 z-50 @container"
          >
            <div
              data-canvas-top-chrome-layout="true"
              className="pointer-events-none flex max-h-[calc(100vh-3rem)] flex-col gap-2 overflow-y-auto overscroll-contain px-4 pt-3 @min-[79rem]:grid @min-[79rem]:grid-cols-[minmax(0,1fr)_minmax(0,560px)_minmax(0,1fr)] @min-[79rem]:items-start @min-[79rem]:gap-4"
            >
              <div className="hidden @min-[79rem]:block" aria-hidden="true" />
          <CanvasTopRail
            viewingSnapshot={viewingSnapshot}
            trialRun={trialRun}
            snapshotVersion={effectiveSnapshotVersion}
            runMeta={run === null ? null : runLabel(run)}
            hidden={runMenuOpen}
            onReturnToDraft={() => handleReturnToDraft()}
          >
            {migrationDraftNotice !== null &&
            migrationDraftNotice.graphId === activeGraphId ? (
              <div
                data-migration-draft-notice="true"
                data-collapsed={migrationDraftNotice.collapsed ? 'true' : 'false'}
                className="flex max-w-full items-start gap-2 rounded-lg border border-accent/40 bg-accent-soft/95 px-3 py-2 font-body-sm text-body-sm text-accent-ink shadow-lg"
              >
                <Icon name="info" size={15} className="mt-0.5 shrink-0" />
                <span className="min-w-0 break-words">
                  {migrationDraftNotice.collapsed
                    ? '本地改动已暂停自动保存，请刷新查看服务器最新版本。'
                    : '外部助手已更新工作流草稿。你本地有未保存的修改，已保留本地内容。'}
                </span>
                <div className="flex shrink-0 items-center gap-1.5">
                  <button
                    type="button"
                    data-migration-refresh-draft="true"
                    onClick={() => void handleMigrationManualRefresh()}
                    className="h-7 whitespace-nowrap rounded-lg bg-accent-solid px-2.5 font-label-sm text-label-sm text-white transition-colors hover:bg-accent-solid-hover"
                  >
                    刷新查看最新
                  </button>
                  {migrationDraftNotice.collapsed ? null : (
                    <button
                      type="button"
                      onClick={() =>
                        setMigrationDraftNotice((current) =>
                          current === null ? null : { ...current, collapsed: true },
                        )
                      }
                      className="flex h-7 w-7 items-center justify-center rounded-lg text-accent-ink transition-colors hover:bg-accent-soft"
                      aria-label="关闭"
                    >
                      <Icon name="close" size={14} />
                    </button>
                  )}
                </div>
              </div>
            ) : null}
            {rerunFallback === null ? null : (
              <div className="flex max-w-full items-start gap-2 rounded-lg border border-warning/40 bg-warning-soft/95 px-3 py-2 font-body-sm text-body-sm text-warning-ink shadow-lg">
                <Icon name="info" size={15} className="mt-0.5 shrink-0" />
                <span className="min-w-0 break-words">{rerunFallback.message}</span>
                <div className="flex shrink-0 items-center gap-1.5">
                  {rerunFallback.offerFullRun ? (
                    <button
                      type="button"
                      data-rerun-fallback-action="full-run"
                      onClick={() => {
                        setRerunFallback(null);
                        void handleStartRun(false);
                      }}
                      className="h-7 whitespace-nowrap rounded-lg bg-accent-solid px-2.5 font-label-sm text-label-sm text-white transition-colors hover:bg-accent-solid-hover"
                    >
                      从头完整运行
                    </button>
                  ) : null}
                  <button
                    type="button"
                    onClick={() => setRerunFallback(null)}
                    className="flex h-7 w-7 items-center justify-center rounded-lg text-warning-ink transition-colors hover:bg-warning-soft"
                    aria-label="关闭"
                  >
                    <Icon name="close" size={14} />
                  </button>
                </div>
              </div>
            )}

            {/* While a run is in flight and the draft has moved past it, say so plainly: the run
                keeps its own frozen version, the edits land on the next run, and nothing locks
                the canvas. */}
            {overlay.showRunningNotice ? (
              <div
                data-running-notice="true"
                className="flex max-w-full items-center gap-2 rounded-lg border border-warning/30 bg-warning-soft/90 px-3 py-1.5 font-body-sm text-body-sm text-warning-ink shadow-lg"
              >
                <Icon name="info" size={15} className="shrink-0 text-warning-ink" />
                <span className="min-w-0 break-words">
                  当前运行使用的是修改前版本，新修改将在下次运行生效。
                </span>
              </div>
            ) : null}

            {preview.preview === null ? null : (
              <PreviewPendingBanner
                {...(activeRun !== null && activeRun.runId === selectedRunId && run !== null
                  ? { activeRunLabel: runLabel(run) }
                  : {})}
                {...(activeRun === null
                  ? {}
                  : {
                      onReturnToActiveRun: () => {
                        setSelectedRunId(activeRun.runId);
                        setSelectedNodeId(null);
                        setDrawerTab(null);
                        setAgentPanelOpen(false);
                      },
                    })}
              />
            )}

            {/* The check is a real server round trip; an idle canvas would read as "nothing
                happened", so the notice shows the moment the request leaves — from the bottom
                agent panel or from the node drawer alike. */}
            {preview.status === 'previewing' ? <PreviewingNotice /> : null}

            {/* On the blank workspace the inline `EmptyWorkbench` error already carries the
                message, so this canvas-level banner stands down for that state — one error,
                not two stacked at the same perch. */}
            {shellError === null || isBlankGraph ? null : (
              <div className="flex max-w-full items-start gap-2 rounded-lg border border-danger/30 bg-danger-soft/70 px-3 py-2 font-body-sm text-body-sm text-danger-ink shadow-lg">
                <span className="min-w-0 break-words">{shellError}</span>
                <button
                  type="button"
                  className="shrink-0 underline"
                  onClick={() => setShellError(null)}
                >
                  关闭
                </button>
              </div>
            )}

            {/* A neutral, transient notice (a refused connection, a replay with no reusable
                inputs). Calm colours: these are hints, not failures, and they dismiss themselves. */}
            {toast === null ? null : (
              <div className="flex max-w-full items-start gap-2 rounded-lg border border-border bg-surface px-3 py-2 font-body-sm text-body-sm text-text-primary shadow-lg">
                <Icon name="info" size={15} className="mt-0.5 shrink-0 text-text-secondary" />
                <span className="min-w-0 break-words">{toast}</span>
              </div>
            )}

            {/* A version conflict is not a failure: the shell already reloaded the newer
                draft, so it is reported as "someone else moved first, try again" rather than
                as an error the operator has to diagnose. */}
            {preview.conflict === null ? null : (
              <div className="flex max-w-full items-start gap-2 rounded-lg border border-warning/40 bg-warning-soft/70 px-3 py-2 font-body-sm text-body-sm text-warning-ink shadow-lg">
                <Icon name="info" size={15} className="mt-0.5 shrink-0" />
                <span className="min-w-0 break-words">
                  工作流已被更新（版本冲突），已自动刷新到最新草稿，请直接重试。
                </span>
                <button
                  type="button"
                  className="shrink-0 underline"
                  onClick={() => dispatch({ type: 'clearConflict' })}
                >
                  关闭
                </button>
              </div>
            )}

            {/* `previewFailed` clears the preview, so the error cannot live inside the
                (now unmounted) diff panel — it would never be seen. Surface it here. */}
            {preview.error !== null && preview.preview === null ? (
              <div className="flex max-w-full items-start gap-2 rounded-lg border border-danger/30 bg-danger-soft/70 px-3 py-2 font-body-sm text-body-sm text-danger-ink shadow-lg">
                <Icon name="error" size={15} className="mt-0.5 shrink-0" />
                <span className="min-w-0 break-words">本次改动没有成功：{preview.error}</span>
                <button
                  type="button"
                  className="shrink-0 underline"
                  onClick={() => dispatch({ type: 'cancelled' })}
                >
                  关闭
                </button>
              </div>
            ) : null}

            {linkingIssue === null ? null : (
              <LinkingRepairOverlay message={linkingIssue} onClose={() => setLinkingIssue(null)} />
            )}

            {/* The completion summary toast (micro-state ①), shown over the freshly settled
                canvas for six seconds. */}
          {completionToast !== null ? (
            <BuildCompletionToast
              summary={completionToast}
              workflowName={
                workflows.find((workflow) => workflow.graphId === completionToast.graphId)?.name
              }
              paused={runMenuOpen}
              onClose={() => setCompletionToast(null)}
            />
          ) : null}

          </CanvasTopRail>

          <div
            data-canvas-top-right-slot="true"
            className="pointer-events-none flex w-full min-w-0 flex-col items-end gap-2"
          >
          <NotificationQueue paused={runMenuOpen || openEdgeWarning !== null}>
          {evolutionToast === null ? null : (
            <SkillEvolutionToast
              key={`${evolutionToast.kind}:${evolutionToast.nodeId}:${evolutionToast.recordId ?? ''}`}
              stepName={evolutionNodeLabel(evolutionToast.nodeId)}
              variant={evolutionToast.kind}
              readOnly={viewingSnapshot}
              {...(evolutionToast.rollbackReason === undefined
                ? {}
                : { rollbackReason: evolutionToast.rollbackReason })}
              {...(evolutionToast.restoredVersionLabel === undefined
                ? {}
                : { restoredVersionLabel: evolutionToast.restoredVersionLabel })}
              onViewBaseline={() => {
                const nodeId = evolutionToast.nodeId;
                setEvolutionToast(null);
                openStepModifyHistory(nodeId);
              }}
              onViewVersionRecords={() => {
                const nodeId = evolutionToast.nodeId;
                setEvolutionToast(null);
                openStepModifyHistory(nodeId);
              }}
              onViewDiff={() => {
                const nodeId = evolutionToast.nodeId;
                const recordId = evolutionToast.recordId;
                setEvolutionToast(null);
                openEvolutionRecords({
                  nodeId,
                  ...(recordId === undefined ? {} : { recordId }),
                });
              }}
              onRestore={() => {
                const nodeId = evolutionToast.nodeId;
                setEvolutionToast(null);
                void handleRestoreEvolution(nodeId).catch((cause: unknown) => reportError(cause));
              }}
              onViewReason={() => {
                const nodeId = evolutionToast.nodeId;
                const recordId = evolutionToast.recordId;
                setEvolutionToast(null);
                if (evolutionToast.kind === 'rolled_back') {
                  openStepModifyHistory(nodeId);
                  return;
                }
                openEvolutionRecords({
                  nodeId,
                  ...(recordId === undefined ? {} : { recordId }),
                });
              }}
              onClose={() => setEvolutionToast(null)}
            />
          )}

          {linkedApplyToast === null ? null : (
            <LinkedApplyToast
              key={`linked:${linkedApplyToast.rootNodeId}:${String(linkedApplyToast.applied.revision ?? '')}`}
              artifactCount={linkedApplyToast.artifactCount}
              stepCount={linkedApplyToast.stepCount}
              hasScriptUpdates={linkedApplyToast.hasScripts}
              onViewChanges={handleViewLinkedChanges}
              onRerunDownstream={() => {
                const rootNodeId = linkedApplyToast.rootNodeId;
                setLinkedApplyToast(null);
                void handleRerunDownstream(rootNodeId);
              }}
              onUndo={handleUndoLinked}
              onClose={() => setLinkedApplyToast(null)}
            />
          )}

          {fieldSyncToast === null ? null : (
            <FieldSyncToast
              key={`field-sync:${String(fieldSyncToast.eventId)}`}
              eventId={fieldSyncToast.eventId}
              artifactLabels={fieldSyncToast.artifactLabels}
              onUndo={handleUndoLinked}
              onClose={() => setFieldSyncToast(null)}
            />
          )}

          </NotificationQueue>
          {openEdgeWarning === null ? null : (
            <div className="pointer-events-auto w-full max-w-[300px]">
              <EdgeWarningPanel
                link={openEdgeWarning}
                busy={preview.status !== 'idle'}
                onAction={(action) => {
                  handleLinkingAction(action);
                  // The panel closes on any choice: a hand-built mutation reloads the
                  // graph (so the warning is gone) and an agent handoff opens the
                  // node panel, which the overlay would otherwise cover.
                  setEdgeWarningNodeId(null);
                }}
                onAskAgent={(instruction) => {
                  handleAskAgent(instruction);
                  setEdgeWarningNodeId(null);
                }}
                onOpenAlignment={() => {
                  const target = edgeWarningNodeId ?? undefined;
                  setEdgeWarningNodeId(null);
                  handleOpenAlignment(target);
                }}
                onClose={() => setEdgeWarningNodeId(null)}
              />
            </div>
          )}
          </div>
            </div>
          </div>

          {workflowMenuOpen ? (
            <div className="absolute left-3 top-14 z-[60]">
              <WorkflowMenu
                workflows={workflows}
                activeGraphId={activeGraphId}
                onSelect={(graphId) => {
                  setWorkflowMenuOpen(false);
                  void switchWorkflow(graphId);
                }}
                onCreate={() => {
                  setWorkflowMenuOpen(false);
                  void handleCreateWorkflow();
                }}
                onRename={(graphId, name) => void handleRenameWorkflow(graphId, name)}
                onDelete={(graphId) => void handleDeleteWorkflow(graphId)}
                onExport={() => {
                  setWorkflowMenuOpen(false);
                  void handleExportWorkflow();
                }}
                onImport={() => {
                  setWorkflowMenuOpen(false);
                  setImportWizardOpen(true);
                }}
                onMigrate={
                  migrationCapable ? () => void handleOpenMigration() : undefined
                }
                onClose={() => setWorkflowMenuOpen(false)}
              />
            </div>
          ) : null}
          {runMenuOpen ? (
            <div className="absolute right-3 top-3 z-[60]">
              <RunHistoryMenu
                runs={runHistory}
                activeRunId={selectedRunId}
                anchor={runMenuAnchor}
                onOpenEvolutionRun={(runId) => {
                  setRunMenuOpen(false);
                  openEvolutionRecords({ runId });
                }}
                onSelect={(runId) => {
                  setRunMenuOpen(false);
                  enterHistoryRun(runId);
                }}
                onLoadMore={() => void loadMoreRuns()}
                hasMore={runCursor !== null}
                onToggleFavorite={handleToggleRunFavorite}
                onDeleteRun={handleDeleteRun}
                onClose={() => setRunMenuOpen(false)}
              />
            </div>
          ) : null}

          {isBlankGraph ? (
            <EmptyWorkbench
              onCreateFromPrompt={(instruction, attachments) =>
                void handleCreateFromPrompt(instruction, attachments)
              }
              onStartBlank={() => void handleAddStarterNode()}
              onOpenSettings={() => openSettings()}
              templates={workflowTemplates}
              onCreateFromTemplate={(templateId, name) =>
                void handleCreateFromTemplate(templateId, name)
              }
              busy={bootstrapping}
              blocked={!(settings?.ready.agent ?? false)}
              error={shellError}
              settings={settings}
              skills={skills}
              skillsUnavailable={skillsError !== null}
            />
          ) : (
            <>
              <Canvas
                ref={canvasRef}
                fitViewKey={fitViewKey}
                focusBounds={focusBounds ?? undefined}
                suppressAutoRelax={previewActive || autoTidying}
                onViewportChange={setCanvasZoom}
                graph={displayGraph ?? graph}
                positions={
                  previewLayout?.positions ??
                  layoutHold?.heldPositions ??
                  workbench.positions
                }
                run={canvasRun}
                readOnly={viewingSnapshot}
                trialRun={trialRun}
                nodeItems={canvasNodeItems}
                plannedTotalsByNode={canvasPlannedTotals}
                onOpenConcurrency={(nodeId) => setReviewConsoleNodeId(nodeId)}
                onFreezeList={(nodeId) => {
                  void handleFreezeList(nodeId);
                }}
                frozenListIds={frozenLists}
                events={canvasEvents}
                previews={previews}
                previewErrors={previewErrors}
                selectedNodeId={selectedNodeId}
                selectedNodeIds={selectedNodeIds}
                onNodeSelectionChange={handleCanvasSelectionChange}
                layoutAnimationKey={layoutAnimationKey}
                highlight={highlight}
                diagnostics={previewDiagnostics}
                onPositionsChange={handlePositionsChange}
                onConnectEdge={handleConnectEdge}
                onCreateNode={handleCreateNodeFromDrop}
                skills={skillOptions(skills)}
                skillAvailability={skillAvailability}
                stepModelBadges={stepModelBadges}
                aiEditByNode={aiEditByNode}
                definitionStaleArtifactIds={definitionStaleArtifactIds}
                mcpServerNames={mcpServerNames}
                onSelectNode={(nodeId) => {
                  setSelectedNodeId(nodeId);
                  // Selecting a node clears any connection selection: one gesture, one target.
                  setSelectedEdgeId(null);
                  setDrawerTab(null);
                  // A single-node notice belongs to the node it was produced for.
                  setAgentNotice(null);
                  setAgentError(null);
                  // The node drawer docks on the same right edge as the agent panel and the
                  // evolution records drawer; opening one must not leave the others showing.
                  if (nodeId !== null) setAgentPanelOpen(false);
                  if (nodeId !== null) setEvolutionDrawerOpen(false);
                  if (nodeId !== null) setStepEditTarget(null);
                }}
                onRerun={(nodeId, scope) => void handleRerun(nodeId, scope)}
                onAbort={(nodeId) => void withNode(nodeId, abortNode)}
                onSteer={(nodeId, instruction) =>
                  void withNode(nodeId, (targetRunId, targetNodeId) =>
                    steerNode(targetRunId, targetNodeId, { instruction }),
                  )
                }
                onRuntimeSteer={(nodeId, instruction) => void handleRuntimeSteer(nodeId, instruction)}
                onDecision={handleCardDecision}
                onOpenTrace={(nodeId) => {
                  // The trace now lives in the step drawer's "执行记录" tab.
                  setSelectedNodeId(nodeId);
                  setDrawerTab('history');
                  setDrawerTabNonce((value) => value + 1);
                  setAgentPanelOpen(false);
                  setStepEditTarget(null);
                }}
                onOpenAgent={(nodeId) => handleOpenStepEdit(nodeId)}
                onDiagnoseFailure={viewingSnapshot ? undefined : handleDiagnoseFailure}
                onOpenReview={openReview}
                onOpenLogin={openLoginForNode}
                onOpenLiveWatch={openLiveWatchForNode}
                onOpenStalled={openStalledForNode}
                onOpenInterruption={openInterruptionForNode}
                onEditArtifactType={handleEditArtifactType}
                onEditSourceInput={handleEditSourceInput}
                onUploadSourceAsset={handleUploadSourceAsset}
                onLoadPreview={handleLoadPreview}
                onCopyArtifactText={handleCopyArtifactText}
                onOpenCompareOriginal={handleOpenCompareOriginal}
                onRestoreOriginal={(nodeId) => void handleRestoreArtifact(nodeId)}
                onOpenBranchCompare={handleOpenBranchCompare}
                onReplaceArtifact={(nodeId, file) => void handleReplaceArtifact(nodeId, file)}
                onNodeSizesChange={handleNodeSizesChange}
                onOpenEdgeWarning={(nodeId) => {
                  setEdgeWarningNodeId(nodeId);
                  if (nodeId !== null) setRunMenuOpen(false);
                }}
                onOpenAlignment={(nodeId) => handleOpenAlignment(nodeId)}
                onOpenSettings={() => openSettings('models')}
                evolution={evolutionNodes}
                onOpenEvolution={(nodeId) => {
                  openStepModifyHistory(nodeId);
                }}
                onOpenEvolutionRecord={(focus) => {
                  const route = evolutionEntryRoute(focus, evolutionNodes[focus.nodeId]);
                  if (route.kind === 'history') {
                    openStepModifyHistory(route.nodeId);
                    return;
                  }
                  openEvolutionRecords(route.focus);
                }}
                onRestoreEvolution={(nodeId) => {
                  void handleRestoreEvolution(nodeId).catch((cause: unknown) => reportError(cause));
                }}
                blockedEdgeIds={blockedEdgeIds}
                focusRequest={focusRequest ?? undefined}
                onNodeAction={handleNodeAction}
                onDisconnectEdge={handleDisconnectEdge}
                onEdgeSelectionChange={(edgeId) => {
                  // Selected connection is mirrored up; picking one drops the node selection
                  // so Delete has a single, unambiguous target (F2/F3).
                  setSelectedEdgeId(edgeId);
                  if (edgeId !== null) setSelectedNodeId(null);
                }}
                onRejectConnection={(message) => setToast(message)}
                renameRequest={renameRequest ?? undefined}
                onError={(error) => {
                  // React Flow reports a zero-sized parent once on the first paint, before
                  // the flex container has been measured; the graph renders a frame later.
                  // Surfacing that as a run error is noise the operator cannot act on.
                  if (error.message.startsWith('004:')) return;
                  setShellError(error.message);
                }}
              />

              {/* The build overlay owns the canvas: zoom controls and the run-data capsule
                  belong to the settled canvas, not to a draft in progress. */}
              {buildJob === null ? (
              <ZoomCluster
                zoomPercent={zoomPercent}
                zoomOutDisabled={!canZoomOut}
                zoomInDisabled={!canZoomIn}
                tidyLabel={tidyLabel}
                tidyTitle={tidyTitle}
                tidyDisabled={tidyDisabled}
                tidying={tidying}
                onZoomIn={() => canvasRef.current?.zoomIn()}
                onZoomOut={() => canvasRef.current?.zoomOut()}
                onFitView={() => setFitViewKey((value) => value + 1)}
                onTidy={() => void handleTidy()}
              />
              ) : null}

              {/* Single-step AI edit mini capsule (Issue #82 WP2B): bottom-left, above the
                  zoom cluster, shown only while a task is genuinely running. */}
              {buildJob === null && stepEditCapsuleItems.length > 0 ? (
                <div className="absolute bottom-16 left-3 z-30">
                  <StepEditMiniCapsule
                    items={stepEditCapsuleItems}
                    onOpenTask={(nodeId) => handleOpenStepEdit(nodeId)}
                    onStopTask={(taskId) => void stepEditTaskList.stop(taskId)}
                  />
                </div>
              ) : null}

              {/* The collapsed run-data capsule and the "修改工作流" trigger share one bottom
                  dock inside the canvas. It is centred on the visible canvas `<section>` —
                  not on the whole row — so it stays centred whether the settings rail is
                  open, a node drawer or the agent panel is docked on the right, or either is
                  closed. A container query widens it to a single centred row once the visible
                  canvas is wide enough, and otherwise stacks the two capsules centred and
                  lifted above the bottom-left zoom cluster so nothing overlaps. The outer
                  layer is `pointer-events-none` so it never eats canvas drags; only the two
                  capsules opt back in. Expanded, the panel is not drawn here at all — the
                  shell renders it as the flex-none block below the row (see the dock after
                  the row), so the canvas gives up its height instead of being covered.
                  While a build foreground owns the canvas, the whole dock (run data and the
                  agent trigger) is hidden with the rest of the floor chrome. */}
              {buildJob !== null ? null : (
              <div
                data-canvas-bottom-dock=""
                className="pointer-events-none absolute inset-0 z-30 @container flex items-end justify-center"
              >
                <div className="flex flex-col items-center gap-2 px-3 pb-16 @min-[48rem]:flex-row @min-[48rem]:justify-center @min-[48rem]:pb-3">
                  {dataPanelExpanded ? null : (
                    <div className="pointer-events-auto">{renderRunDataPanel(false)}</div>
                  )}
                  <div
                    ref={setAgentTriggerTarget}
                    data-canvas-dock-trigger=""
                    className="pointer-events-auto empty:hidden"
                  />
                </div>
              </div>
              )}
            </>
          )}

          {preview.preview === null ? null : (
            // Only the diff sheet lives in this container: it must be a container query
            // scope for the sheet's own width rules, while the Canvas section above must NOT
            // get `container-type` because that would become the containing block for its
            // `position: fixed` node menus/popovers and shift them away from the viewport.
            <div
              data-diff-preview-layer=""
              className="pointer-events-none absolute inset-0 z-40 @container"
            >
              <DiffPreviewPanel
                label={preview.preview.label}
                // The scope tag is only shown for an AI proposal, whose label is already a
                // plain-Chinese phrase. A manual edit's label ("connect step-<uuid> → …")
                // must not leak onto the sheet.
                scopeLabel={preview.preview.summary === undefined ? undefined : preview.preview.label}
                graph={graph}
                summary={preview.preview.summary}
                issues={preview.preview.issues}
                graphIssues={preview.preview.graphIssues}
                conflicts={preview.preview.conflicts}
                diff={preview.preview.diff}
                diagnostics={preview.preview.diagnostics}
                busy={busy}
                error={preview.error}
                liveWatchOpen={liveWatchCollapsedOpen}
                {...(liveWatchCollapsedHeight === null
                  ? {}
                  : { liveWatchHeight: liveWatchCollapsedHeight })}
                {...(liveWatchRightClearance === null
                  ? {}
                  : { liveWatchRightClearance })}
                {...(canvasViewport.width > 0 ? { canvasWidth: canvasViewport.width } : {})}
                {...(canvasViewport.height > 0 ? { canvasHeight: canvasViewport.height } : {})}
                onApply={() => void applyPreview()}
                onDiscard={handleDiscardPreview}
                onOpenConversation={() => {
                  // A second way back to the conversation when the diff sheet would otherwise
                  // sit on top of the collapsed agent capsule on a phone.
                  setSelectedNodeId(null);
                  setAgentPanelOpen(true);
                  setStepEditTarget(null);
                }}
              />
            </div>
          )}

        </section>

        {/* The "修改工作流" capsule hides while a build foreground owns the canvas, so the
            draft preview / recovery card is never sharing the floor with unrelated chrome. */}
        {buildJob === null && !newDraft ? (
        <WorkflowAgentPanel
          key={activeGraphId ?? 'default'}
          activeGraphId={activeGraphId}
          open={agentPanelOpen}
          onOpen={() => {
            setSelectedNodeId(null);
            setAgentPanelOpen(true);
            setStepEditTarget(null);
          }}
          onClose={() => setAgentPanelOpen(false)}
          settingsReady={settings?.ready.agent ?? false}
          onOpenSettings={() => openSettings()}
          busyCanvas={preview.status !== 'idle'}
          hasOpenPreview={preview.preview !== null}
          openPreviewProposalId={preview.preview?.proposalId ?? null}
          proposalStatus={proposalStatus}
          onProposalArrived={handleProposalArrived}
          onResetProposals={resetProposalStatuses}
          suppressed={dataPanelExpanded}
          triggerPortalTarget={agentTriggerTarget}
          onPreviewProposal={(proposalId, mutations, summary, conflicts) =>
            void propose(mutations, '调整工作流', {
              mutations,
              summary,
              conflicts: conflicts ?? [],
              proposalId,
            })
          }
          onApplyProposal={applyProposalDirect}
          seedInstruction={agentSeed?.text}
          seedNonce={agentSeed?.nonce}
        />
        ) : null}

        {evolutionDrawerOpen && !newDraft ? (
          <SkillEvolutionRecordsDrawer
            records={evolutionRecordList}
            nodeStates={evolutionNodes}
            nodeLabel={evolutionNodeLabel}
            runNumber={evolutionRunNumber}
            focusNodeId={evolutionDrawerFocus?.nodeId ?? null}
            focusRecordId={evolutionDrawerFocus?.recordId ?? null}
            focusRunId={evolutionDrawerFocus?.runId ?? null}
            versionsByNode={skillVersionData.versionsByNode}
            trialSafety={(nodeId) => versionTrialSafety[nodeId]}
            readOnly={viewingSnapshot}
            onStartTrial={promptStartVersionTrial}
            onOpenModifyHistory={openStepModifyHistory}
            onMarkRecordRead={(recordId) => handleMarkEvolutionRecordsRead({ ids: [recordId] })}
            onAccept={handleAcceptEvolution}
            onReject={handleRejectEvolution}
            onClose={() => setEvolutionDrawerOpen(false)}
          />
        ) : null}

        {versionTrialDialog === null ? null : (
          <SkillVersionTrialDialog
            key={`${versionTrialDialog.nodeId}:${versionTrialDialog.versionId}:${versionTrialDialog.blockedReasons === undefined ? 'normal' : 'blocked'}`}
            stepName={evolutionNodeLabel(versionTrialDialog.nodeId)}
            candidateLabel={versionTrialCandidateLabel}
            baselineLabel={versionTrialBaselineLabel}
            {...(versionTrialDialog.blockedReasons === undefined
              ? {}
              : { blockedReasons: versionTrialDialog.blockedReasons })}
            submitting={versionTrialDialog.submitting === true}
            error={versionTrialDialog.error ?? null}
            onStart={handleStartVersionTrial}
            onManualPromote={handleManualPromoteFromTrial}
            onClose={() => setVersionTrialDialog(null)}
          />
        )}

        {selectedNode === undefined ? null : (
          <SkillVersionActionsContext.Provider value={skillVersionActions}>
          <NodeDetailDrawer
            key={selectedNode.id}
            node={selectedNode}
            graph={displayGraph ?? graph}
            run={canvasRun}
            events={canvasEvents}
            runtimes={runtimes}
            streams={streams}
            skills={skills}
            skillOptions={skillOptions(skills)}
            skillAvailability={skillAvailability}
            browserProfiles={browserProfiles}
            modelCatalog={modelCatalog}
            modelCatalogError={modelCatalogError}
            onReloadModelCatalog={reloadModelCatalog}
            previews={previews}
            previewErrors={previewErrors}
            initialTab={drawerTab ?? undefined}
            initialTabNonce={drawerTabNonce}
            readOnly={viewingSnapshot}
            onExitSnapshot={() => handleReturnToDraft()}
            itemsByNode={itemsByNode}
            itemsLoading={itemsLoading}
            itemsError={itemsError}
            onItemApproval={handleItemApproval}
            onSampleTrial={handleSampleTrial}
            onSetLineage={handleSetLineage}
            onRetryFailedItems={handleRetryFailedItems}
            onOpenBatchReview={(nodeId) => setReviewConsoleNodeId(nodeId)}
            onReloadItems={(nodeId) => void reloadNodeItems(nodeId)}
            busy={agentPending}
            hasAiOriginal={selectedHasAiOriginal}
            evolutionState={evolutionNodes[selectedNode.id]}
            skillVersions={skillVersionData.versionsByNode[selectedNode.id]}
            skillVersionEvents={skillVersionData.eventsByNode[selectedNode.id] ?? []}
            {...(skillVersionData.totalByNode[selectedNode.id] === undefined
              ? {}
              : { skillVersionTotal: skillVersionData.totalByNode[selectedNode.id] })}
            onAcceptEvolution={handleAcceptEvolution}
            onRejectEvolution={handleRejectEvolution}
            onRestoreEvolution={handleRestoreEvolution}
            error={agentError}
            notice={agentNotice}
            secretParamKeys={secretParamKeyList}
            onClose={() => setSelectedNodeId(null)}
            onSelectNode={(nodeId, tab) => {
              setSelectedNodeId(nodeId);
              setDrawerTab(tab ?? null);
              if (tab !== undefined) setDrawerTabNonce((value) => value + 1);
              setAgentPanelOpen(false);
              setStepEditTarget(null);
            }}
            onPropose={(mutations, label) => void propose(mutations, label)}
            onApplyDirect={(mutations, label) => void applyMutationsDirect(mutations, label)}
            onOpenSettings={() => openSettings('models')}
            onOpenAgent={(nodeId) => handleOpenStepEdit(nodeId)}
            onDiagnoseFailure={viewingSnapshot ? undefined : handleDiagnoseFailure}
            onRuntimeSteer={(nodeId, instruction) => void handleRuntimeSteer(nodeId, instruction)}
            onOpenReview={openReview}
            onOpenLogin={openLoginForNode}
            onOpenLiveWatch={openLiveWatchForNode}
            onOpenStalled={openStalledForNode}
            onOpenAlignment={(nodeId) => handleOpenAlignment(nodeId)}
            onOpenInterruption={openInterruptionForNode}
            onCreateProfile={() => {
              // 「+ 新建连接」 is about browser accounts, so open the dialog on that tab.
              openSettings('accounts');
            }}
            onRerun={(nodeId, scope, revisionInstruction) =>
              void handleRerun(nodeId, scope, revisionInstruction)
            }
            onRelay={handleRelayStep}
            onAbort={(nodeId) => void withNode(nodeId, abortNode)}
            onLoadPreview={(nodeId) => handleLoadPreview(nodeId)}
            onReplaceArtifact={(nodeId, file) => void handleReplaceArtifact(nodeId, file)}
            onRestoreArtifact={(nodeId) => void handleRestoreArtifact(nodeId)}
            onUploadSourceAsset={handleUploadSourceAsset}
          />
          </SkillVersionActionsContext.Provider>
        )}

        {stepEditTarget === null ||
        stepEditNode === undefined ||
        (viewingSnapshot && stepEditAppliedNode !== stepEditNode.id) ? null : (
          <StepEditDrawer
            key={stepEditNode.id}
            graphId={graph?.graphId ?? ''}
            nodeId={stepEditNode.id}
            nodeLabel={stepEditNode.label}
            mode={stepEditTarget.mode}
            open
            {...(stepEditTarget.initialInstruction === undefined
              ? {}
              : { initialInstruction: stepEditTarget.initialInstruction })}
            alignmentItems={alignmentItems}
            {...(stepEditTarget.mode === 'alignment'
              ? {
                  focusAlignmentNodeId: stepEditTarget.focusNodeId ?? stepEditTarget.nodeId,
                }
              : {})}
            nodeLabels={nodeLabelMap}
            nodeKinds={nodeKindMap}
            nodeInputs={stepEditNode.nodeType === 'step' ? stepEditNode.inputs : []}
            nodeOutputs={stepEditNode.nodeType === 'step' ? stepEditNode.outputs : []}
            {...(appliedSnapshot !== null && appliedSnapshot.nodeId === stepEditNode.id
              ? { appliedSnapshot: appliedSnapshot.payload }
              : {})}
            onClose={() => {
              setStepEditTarget(null);
              setAppliedSnapshot(null);
            }}
            onOpenNodeDetail={() => {
              const nodeId = stepEditNode.id;
              setStepEditTarget(null);
              setSelectedNodeId(nodeId);
            }}
            onBeforePreview={handleStepEditPreviewBegin}
            onLayoutHoldChange={handleStepEditLayoutHoldChange}
            onApplied={(applySummary) => void handleStepEditApplied(stepEditNode.id, applySummary)}
            onAutoApplied={(payload) => {
              setAppliedSnapshot(null);
              void handleLinkedApplied(stepEditNode.id, payload);
            }}
            onFieldSync={(items) => handleFieldSync(items)}
            onRerunDownstream={() => void handleRerunDownstream(stepEditNode.id)}
            onUndoLinked={handleUndoLinked}
            onFixApplied={(result) => {
              // WP6 D1: keep the drawer mounted while the applied draft reloads (the pulse flag
              // also exempts the transient snapshot-viewing guard) and only switch to the new run
              // AFTER the draft reload lands. Switching first used to make `viewingSnapshot`
              // briefly true, unmount the drawer, and lose the applied panel / restore button.
              setStepEditAppliedNode(stepEditNode.id);
              void (async () => {
                await handleStepEditApplied(stepEditNode.id, result.applySummary);
                if (result.runId !== undefined && result.runId !== '') {
                  const newRunId = result.runId;
                  const graphId = graph?.graphId ?? '';
                  setSelectedRunId(newRunId);
                  if (graphId !== '') {
                    try {
                      const page = await listRuns({ graphId });
                      setRuns(page.runs);
                      setRunHistory(page.runs);
                      setRunCursor(page.nextCursor ?? null);
                    } catch (cause) {
                      reportError(cause);
                    }
                  }
                }
              })();
            }}
            onRestored={() => void handleStepEditApplied(stepEditNode.id)}
            onTaskStateChange={() => void stepEditTaskList.refresh()}
          />
        )}
      </div>

      {/* The expanded run-data panel is a flex-none block at the bottom of the shell column
          (`main` above is that column: the canvas row is its flex-1 child, this block is
          what is left). Sitting in the flow rather than absolutely over the canvas is the
          whole point: the canvas row loses exactly the panel's height, so the zoom cluster,
          the minimap and the "修改工作流" capsule stay on the canvas floor, above the
          panel, with no overlap in either theme. */}
      {buildJob === null && !isBlankGraph && dataPanelExpanded ? (
        <div data-run-data-dock="" className="flex-none border-t border-border bg-surface">
          {renderRunDataPanel(true)}
        </div>
      ) : null}

      {view === 'settings' ? (
        <SettingsCenter
          section={settingsSection}
          onSectionChange={setSettingsSection}
          theme={theme.preference}
          onThemeChange={theme.choose}
          onClose={closeSettings}
          browserProfiles={browserProfiles}
          onReloadBrowserProfiles={reloadBrowserProfiles}
          {...(settingsFocusProfileKey === undefined
            ? {}
            : { focusProfileKey: settingsFocusProfileKey })}
          {...(settingsFocusMcpServerId === undefined
            ? {}
            : { focusMcpServerId: settingsFocusMcpServerId })}
        />
      ) : null}

      {reviewConsoleNodeId === null
        ? null
        : (() => {
            const consoleGraph = displayGraph ?? graph;
            const consoleNode = consoleGraph?.nodes.find(
              (candidate) => candidate.id === reviewConsoleNodeId,
            );
            const consoleApprovalPoint =
              consoleGraph === null || consoleGraph === undefined
                ? false
                : isApprovalPoint(consoleGraph, reviewConsoleNodeId);
            return (
              <BatchReviewConsole
                nodeId={reviewConsoleNodeId}
                nodeLabel={consoleNode?.label ?? '并发步骤'}
                runId={selectedRunId}
                response={
                  itemsResponseRunId === selectedRunId
                    ? itemsByNode[reviewConsoleNodeId]
                    : undefined
                }
                responseRunId={itemsResponseRunId}
                loading={itemsLoading[reviewConsoleNodeId] === true}
                error={itemsError[reviewConsoleNodeId] ?? null}
                runStatus={run?.status ?? null}
                readOnly={viewingSnapshot}
                approvalPoint={consoleApprovalPoint}
                onClose={() => setReviewConsoleNodeId(null)}
                onReload={() => void reloadNodeItems(reviewConsoleNodeId)}
                onItemApproval={(itemKey, body) =>
                  handleItemApproval(reviewConsoleNodeId, itemKey, body)
                }
                onBatchApproval={(body) => handleBatchApproval(reviewConsoleNodeId, body)}
                onSetAutoRelease={(enabled) =>
                  handleSetAutoRelease(reviewConsoleNodeId, enabled)
                }
                onRetryFailed={(itemKeys) =>
                  handleRetryFailedItems(reviewConsoleNodeId, itemKeys)
                }
                onOpenAgent={() => {
                  setSelectedNodeId(reviewConsoleNodeId);
                  setDrawerTab('history');
                  setDrawerTabNonce((value) => value + 1);
                  setReviewConsoleNodeId(null);
                }}
              />
            );
          })()}

      {migrationCapable && migrationDrawerOpen ? (
        <MigrationChannelDrawer
          status={migrationStatus}
          guideText={migrationGuideText}
          loading={migrationStatus === null && migrationBusy}
          error={migrationError}
          busy={migrationBusy}
          pendingSecrets={migrationPendingSecrets}
          readySecrets={migrationReadySecrets}
          secretsWarning={migrationSecretsWarning}
          scopeWorkflowName={migrationScopeWorkflowName}
          onClose={() => {
            setMigrationDrawerOpen(false);
          }}
          onStartChannel={handleStartMigrationChannel}
          onStopChannel={handleStopMigrationChannel}
          onResetCircuit={handleResetMigrationCircuit}
          onImportFromClipboard={handleMigrationClipboardImport}
          onSubmitSecret={handleMigrationSecretSubmit}
          onOpenWorkflow={(graphId) => {
            if (graphId === activeGraphIdRef.current) {
              setMigrationDrawerOpen(false);
              return;
            }
            if (workbenchRef.current.dirty) {
              setToast('当前工作流有未保存修改，请先保存或放弃后再切换');
              return;
            }
            const title =
              migrationStatus?.migratedWorkflows.find(
                (workflow) => workflow.graphId === graphId,
              )?.title ??
              workflows.find((workflow) => workflow.graphId === graphId)?.name ??
              '外部助手迁移的工作流';
            setMigrationDrawerOpen(false);
            void migrationSwitchWorkflow(graphId, title);
          }}
          onRefreshSecrets={() => {
            void refreshMigrationStatus();
            void refreshMigrationSecrets();
          }}
        />
      ) : null}

      {loginDrawer === null ? null : (
        <BrowserLoginDrawer
          runId={loginDrawer.runId}
          nodeId={loginDrawer.nodeId}
          attempt={loginDrawer.attempt}
          {...(loginDrawer.browserSessionId === undefined
            ? {}
            : { browserSessionId: loginDrawer.browserSessionId })}
          {...(loginDrawer.profileKey === undefined ? {} : { profileKey: loginDrawer.profileKey })}
          {...(loginDrawer.checkpointId === undefined
            ? {}
            : { checkpointId: loginDrawer.checkpointId })}
          {...(loginDrawer.reason === undefined ? {} : { reason: loginDrawer.reason })}
          {...(loginDrawer.loginUrl === undefined ? {} : { loginUrl: loginDrawer.loginUrl })}
          {...(loginDrawer.currentUrl === undefined ? {} : { currentUrl: loginDrawer.currentUrl })}
          {...(loginDrawer.siteDomain === undefined ? {} : { siteDomain: loginDrawer.siteDomain })}
          {...(loginDrawer.hint === undefined ? {} : { hint: loginDrawer.hint })}
          {...(loginDrawer.authWallEvidence === undefined
            ? {}
            : { authWallEvidence: loginDrawer.authWallEvidence })}
          {...(loginDrawer.stepLabel === undefined ? {} : { stepLabel: loginDrawer.stepLabel })}
          {...(loginDrawer.profileDisplayName === undefined
            ? {}
            : { profileDisplayName: loginDrawer.profileDisplayName })}
          {...(loginDrawer.waitTimeoutSec === undefined
            ? {}
            : { waitTimeoutSec: loginDrawer.waitTimeoutSec })}
          {...(loginDrawer.deadlineAt === undefined ? {} : { deadlineAt: loginDrawer.deadlineAt })}
          {...(loginDrawer.suspended === true ? { suspended: true } : {})}
          {...(loginDrawerWindowState === undefined
            ? {}
            : { windowState: loginDrawerWindowState })}
          queued={loginDrawerQueued}
          queuePosition={loginDrawerQueuePosition}
          onHandbackPendingChange={setLoginHandbackPendingMarker}
          onHandbackQueued={setLoginHandbackQueued}
          onHandbackSettled={clearLoginHandbackQueued}
          onClose={closeLoginDrawer}
          onInPlaceResumed={() => {
            markCheckpointResolved(loginDrawer);
            void reloadBrowserProfiles();
          }}
          onAborted={() => {
            markCheckpointResolved(loginDrawer);
            if (!hasValidGraphId()) return;
            void listRuns(activeGraphId === null ? {} : { graphId: activeGraphId })
              .then((page) => setRuns(page.runs))
              .catch(() => undefined);
          }}
          onResumed={(newRunId) => {
            // Path B re-ran the step into a *new* run; jump the shell onto it so the operator
            // sees the rerun progress instead of being left on the finished old run. Leave the
            // new draft / switched workflow untouched if the drawer resumed after the operator
            // moved on.
            markCheckpointResolved(loginDrawer);
            if (!hasValidGraphId()) return;
            const graphId = activeGraphIdRef.current;
            if (graphId === null) return;
            setSelectedRunId(newRunId);
            void reloadBrowserProfiles();
            void listRuns({ graphId })
              .then((page) => setRuns(page.runs))
              .catch(() => undefined);
          }}
        />
      )}

      {desktopManagerOpen && desktopRuntime ? (
        <DesktopManagerDrawer onClose={() => setDesktopManagerOpen(false)} />
      ) : null}

      {liveWatch === null
        ? null
        : (() => {
            const target = liveWatch;
            // Dual-stream dedup (P1-3): when a full-screen login viewer or the 2A decision
            // window is showing the *same* browser session, hide the floating read-only
            // overlay so the page is screencast once. The `liveWatch` state is kept, so it
            // resumes cleanly when the big window closes and the step is still running.
            const stalledSessionId =
              stalledDialog === null
                ? undefined
                : (stalledDialog.checkpoint.browserSessionId ??
                  streams[stalledDialog.nodeId]?.browserSessionId);
            if (
              liveWatchSuppressed(target, {
                loginSessionId: loginDrawer?.browserSessionId,
                stalledSessionId,
              })
            ) {
              return null;
            }
            const node = graph?.nodes.find((candidate) => candidate.id === target.nodeId);
            const stream = streams[target.nodeId];
            const lastTool = stream?.tools.at(-1);
            const currentUrl = stream?.checkpoint?.currentUrl ?? stream?.browserCurrentUrl;
            const actionSummary =
              lastTool === undefined
                ? undefined
                : toolActionSummary(lastTool.name, lastTool.detail);
            // W0 wiring stub (Issue #25 Cap4): P4 renders `log`; the projection is already live.
            const liveWatchLog = buildRunLog(displayEvents, target.nodeId);
            // Layer 3: the run view is the authority on node state. Once the step is terminal the
            // browser session is released and the socket closes normally; flip the overlay to its
            // ended panel here so it never relies on the cross-frame postMessage arriving.
            const stepEnded = liveWatchStepEnded(runtimes[target.nodeId]?.state);
            // Issue #26: light the click landing spot. Pick the newest `browser_pointer` for
            // this session inside a 1.5s fresh window — an SSE replay of historical events is
            // far older than that, so a reconnect never re-lights an old click.
            const pointerHighlight = latestPointerHighlight(
              displayEvents,
              target.sessionId,
              Date.now(),
            );
            const watchWindowState = browserWindowStateForSession(stream, target.sessionId);
            const watchQueued = stream?.browserWaiting === true;
            const watchQueuePosition = watchQueued
              ? (stream?.browserWaitingAhead ?? 0) + 1
              : null;
            const watchQueuePositionForOverlay =
              liveWatchHandbackQueue !== null &&
              liveWatchHandbackQueue.sessionId === target.sessionId
                ? liveWatchHandbackQueue.queuePosition
                : watchQueuePosition;
            return (
              <LiveWatchOverlay
                key={target.sessionId}
                sessionId={target.sessionId}
                stepLabel={node?.label ?? '浏览器步骤'}
                {...(watchWindowState === undefined ? {} : { windowState: watchWindowState })}
                queued={watchQueued}
                queuePosition={watchQueuePositionForOverlay}
                onHandbackQueued={(sessionId, queuePosition) =>
                  setLiveWatchHandbackQueue({ sessionId, queuePosition })
                }
                onHandbackSettled={(sessionId) =>
                  setLiveWatchHandbackQueue((current) =>
                    current !== null && current.sessionId === sessionId ? null : current,
                  )
                }
                {...(currentUrl === undefined ? {} : { currentUrl })}
                {...(actionSummary === undefined ? {} : { actionSummary })}
                {...(pointerHighlight === undefined ? {} : { pointerHighlight })}
                log={liveWatchLog}
                stepEnded={stepEnded}
                {...(stream?.checkpoint?.checkpointKind === undefined
                  ? {}
                  : { checkpointKind: stream.checkpoint.checkpointKind })}
                {...(stream?.checkpoint?.checkpointId === undefined
                  ? {}
                  : { checkpointId: stream.checkpoint.checkpointId })}
                onOpenLogin={() => openLoginForNode(target.nodeId)}
                onCollapsedMetricsChange={(metrics) => {
                  setLiveWatchCollapsed((current) => {
                    if (!metrics.collapsed) return null;
                    const next = {
                      sessionId: target.sessionId,
                      left: metrics.left,
                      width: metrics.width,
                      height: metrics.height,
                    };
                    if (
                      current !== null &&
                      current.sessionId === next.sessionId &&
                      current.left === next.left &&
                      current.width === next.width &&
                      current.height === next.height
                    ) {
                      return current;
                    }
                    return next;
                  });
                }}
                onClose={() => {
                  setLiveWatch(null);
                  setLiveWatchCollapsed(null);
                }}
              />
            );
          })()}

      {stalledDialog === null
        ? null
        : (() => {
            const target = stalledDialog;
            const stream = streams[target.nodeId];
            const node = graph?.nodes.find((candidate) => candidate.id === target.nodeId);
            const checkpoint = target.checkpoint;
            const browserSessionId = checkpoint.browserSessionId ?? stream?.browserSessionId;
            const currentUrl = checkpoint.currentUrl ?? stream?.browserCurrentUrl;
            const key = checkpoint.checkpointId ?? `${target.nodeId}:${String(stream?.attempt ?? 1)}`;
            return (
              <StalledDecisionDialog
                runId={selectedRunId ?? ''}
                nodeId={target.nodeId}
                attempt={stream?.attempt ?? 1}
                stepLabel={node?.label ?? '当前步骤'}
                stallReason={checkpoint.stallReason ?? '这一步可能卡住了，需要你来决定怎么继续。'}
                recentActions={checkpoint.recentActions ?? []}
                {...(currentUrl === undefined ? {} : { currentUrl })}
                {...(browserSessionId === undefined ? {} : { browserSessionId })}
                {...(checkpoint.deadlineAtMs === undefined
                  ? {}
                  : { deadlineAtMs: checkpoint.deadlineAtMs })}
                onTakeover={() => {
                  setStalledDialog(null);
                  openLiveWatchForNode(target.nodeId, browserSessionId);
                }}
                onResolved={() => {
                  dismissedStalledRef.current.add(key);
                  setStalledDialog(null);
                  void refreshRun();
                }}
                onDismiss={() => {
                  dismissedStalledRef.current.add(key);
                  setStalledDialog(null);
                }}
              />
            );
          })()}

      {localAccessDialog === null ? null : (
        <LocalAccessDialog
          runId={localAccessDialog.runId}
          nodeId={localAccessDialog.nodeId}
          attempt={localAccessDialog.attempt}
          {...(localAccessDialog.browserSessionId === undefined
            ? {}
            : { browserSessionId: localAccessDialog.browserSessionId })}
          {...(localAccessDialog.checkpointId === undefined
            ? {}
            : { checkpointId: localAccessDialog.checkpointId })}
          {...(localAccessDialog.origin === undefined ? {} : { origin: localAccessDialog.origin })}
          {...(localAccessDialog.host === undefined ? {} : { host: localAccessDialog.host })}
          {...(localAccessDialog.port === undefined ? {} : { port: localAccessDialog.port })}
          {...(localAccessDialog.protocol === undefined
            ? {}
            : { protocol: localAccessDialog.protocol })}
          {...(localAccessDialog.stepLabel === undefined
            ? {}
            : { stepLabel: localAccessDialog.stepLabel })}
          {...(localAccessDialog.reason === undefined ? {} : { reason: localAccessDialog.reason })}
          {...(localAccessDialog.deadlineAt === undefined
            ? {}
            : { deadlineAt: localAccessDialog.deadlineAt })}
          {...(localAccessDialog.suspended === true ? { suspended: true } : {})}
          onClose={closeLocalAccessDialog}
          onResolved={() => markCheckpointResolved(localAccessDialog)}
        />
      )}

      {sensitiveActionDialog === null ? null : (
        <SensitiveActionDialog
          runId={sensitiveActionDialog.runId}
          nodeId={sensitiveActionDialog.nodeId}
          attempt={sensitiveActionDialog.attempt}
          {...(sensitiveActionDialog.browserSessionId === undefined
            ? {}
            : { browserSessionId: sensitiveActionDialog.browserSessionId })}
          {...(sensitiveActionDialog.checkpointId === undefined
            ? {}
            : { checkpointId: sensitiveActionDialog.checkpointId })}
          {...(sensitiveActionDialog.action === undefined
            ? {}
            : { action: sensitiveActionDialog.action })}
          {...(sensitiveActionDialog.targetSite === undefined
            ? {}
            : { targetSite: sensitiveActionDialog.targetSite })}
          {...(sensitiveActionDialog.intent === undefined
            ? {}
            : { intent: sensitiveActionDialog.intent })}
          {...(sensitiveActionDialog.elementSummary === undefined
            ? {}
            : { elementSummary: sensitiveActionDialog.elementSummary })}
          {...(sensitiveActionDialog.siteDomain === undefined
            ? {}
            : { siteDomain: sensitiveActionDialog.siteDomain })}
          {...(sensitiveActionDialog.stepLabel === undefined
            ? {}
            : { stepLabel: sensitiveActionDialog.stepLabel })}
          {...(sensitiveActionDialog.reason === undefined
            ? {}
            : { reason: sensitiveActionDialog.reason })}
          {...(sensitiveActionDialog.deadlineAt === undefined
            ? {}
            : { deadlineAt: sensitiveActionDialog.deadlineAt })}
          {...(sensitiveActionDialog.suspended === true ? { suspended: true } : {})}
          onClose={closeSensitiveActionDialog}
          onResolved={() => markCheckpointResolved(sensitiveActionDialog)}
        />
      )}

      {reviewNodeId === null ? null : (
        <ReviewModal
          nodeId={reviewNodeId}
          run={run}
          graph={graph}
          draftKey={`${run?.runId ?? 'draft'}:${reviewNodeId}`}
          previews={previews}
          previewErrors={previewErrors}
          onLoadPreview={handleLoadPreview}
          onRetryPreview={(nodeId) => handleLoadPreview(nodeId)}
          onDecision={handleCardDecision}
          onReplace={(nodeId, file) => void handleReplaceArtifact(nodeId, file)}
          onRestore={(nodeId) => void handleRestoreArtifact(nodeId)}
          onChange={(nodeId, text) => {
            // "保存并放行" and "仅保存暂不放行" both call this just before `onSaveOnly`; the
            // draft is stashed here so that handler has the exact bytes to upload.
            textDrafts.current[nodeId] = text;
          }}
          onSaveOnly={(nodeId) => void handleSaveArtifactText(nodeId)}
          initialTab={reviewInitialTab}
          aiOriginal={aiOriginal}
          aiOriginalLoading={aiOriginalLoading}
          hasAiOriginal={reviewHasAiOriginal}
          onClose={() => {
            setReviewNodeId(null);
            setReviewInitialTab(undefined);
            setAiOriginal(null);
            setAiOriginalLoading(false);
          }}
          busy={decisionPending}
          sharedSettings={reviewSharedSettings}
          sharedAssets={reviewSharedAssets}
          readOnly={viewingSnapshot}
        />
      )}

      {deleteBlockedRunId === null ? null : (
        <ConfirmDialog
          title="该运行已锁定"
          message="该运行已收藏锁定，无法删除。是否先解除锁定并重新删除？"
          confirmLabel="解除锁定并删除"
          cancelLabel="取消"
          tone="danger"
          onConfirm={() => handleUnlockAndDelete(deleteBlockedRunId)}
          onCancel={() => setDeleteBlockedRunId(null)}
        />
      )}

      {branchCompare === null ? null : (
        <>
          <input
            ref={branchReplaceInputRef}
            type="file"
            accept="image/*"
            className="hidden"
            data-branch-replace-input="true"
            onChange={(event) => {
              const file = event.target.files?.[0];
              const nodeId = branchReplaceNodeIdRef.current;
              branchReplaceNodeIdRef.current = null;
              event.target.value = '';
              if (file === undefined || nodeId === null) return;
              void handleReplaceArtifact(nodeId, file);
              setBranchCompare(null);
            }}
          />
          <BranchCompareModal
            candidates={branchCompare.nodeIds.map((id) => {
              const graphNode = graph?.nodes.find((candidate) => candidate.id === id);
              const runNode = run?.nodes.find((candidate) => candidate.nodeId === id);
              const url = previews[id]?.url ?? runNode?.artifactUrl;
              return {
                nodeId: id,
                label: graphNode?.label ?? id,
                ...(url === undefined ? {} : { url }),
                isCurrent: id === branchCompare.currentId,
              };
            })}
            onClose={() => setBranchCompare(null)}
            {...(branchCompareApprovalNodeId === undefined
              ? {}
              : {
                  // 「采纳放行」：仅当组内存在待拍板审批节点时才出现，点击向该审批节点
                  // 提交 branch_select（selectedBranchNodeId 为被采纳的候选）(P1-3)。
                  onSelect: (candidate: BranchCompareCandidate) => {
                    handleCardDecision(branchCompareApprovalNodeId, 'branch_select', {
                      idempotencyKey: `branch-compare-select-${candidate.nodeId}-${String(Date.now())}`,
                      selectedBranchNodeId: candidate.nodeId,
                    });
                    setBranchCompare(null);
                  },
                })}
            onReplace={(candidate: BranchCompareCandidate) => {
              // 「替换本地图」：弹本地图片文件选择器，而不是拉候选图覆盖 (P1-3)。
              branchReplaceNodeIdRef.current = candidate.nodeId;
              branchReplaceInputRef.current?.click();
            }}
          />
        </>
      )}

      {deliverablesOpen ? (
        <DeliverablesOverlay
          runLabel={runLabel(run)}
          deliverables={deliverables}
          onDownloadOne={(entry) => globalThis.open(entry.url, '_blank')}
          onPreviewOne={(entry) => globalThis.open(entry.url, '_blank')}
          onCopyOne={(entry) => {
            // Fetch rather than read from memory: the body is a stored object, and the
            // overlay has no reason to have loaded every deliverable it lists.
            void fetch(entry.url)
              .then((response) => response.text())
              .then((text) => navigator.clipboard.writeText(text))
              .catch((cause: unknown) => reportError(cause));
          }}
          onDownloadZip={() => void handleDownloadZip()}
          onClose={() => setDeliverablesOpen(false)}
        />
      ) : null}

      {preflight === null ? null : (
        <RunPreflightDialog
          report={preflight}
          starting={starting}
          error={preflightError}
          onClose={() => {
            setPreflight(null);
            setPreflightError(null);
          }}
          onRunAnyway={() => void handleStartRun(true)}
          onAction={handlePreflightAction}
          onGoFill={handlePreflightGoFill}
          onOpenMcp={(_item, serverId) => {
            setPreflight(null);
            openSettings('mcp', undefined, serverId);
          }}
          onManualFixMcp={(_item, nodeId) => {
            setPreflight(null);
            setSelectedNodeId(nodeId);
            setDrawerTab('settings');
            setDrawerTabNonce((value) => value + 1);
          }}
          onAdaptMcpStep={(_item, nodeId, prefill) => {
            // Issue #89: reuse the #82 single-step AI edit flow for a drift re-adapt. The drawer
            // opens with the drift already known and the prefill surfaced in the operator's
            // instruction box (StepEditDrawer owns that input).
            setPreflight(null);
            handleOpenStepEdit(nodeId, prefill);
          }}
          onConfirmModelReplacements={(decision) =>
            void handleConfirmModelReplacements(decision)
          }
        />
      )}

      <ImportWorkflowWizard
        open={importWizardOpen}
        onClose={() => setImportWizardOpen(false)}
        onImported={(imported) => void handleWorkflowImported(imported)}
      />

      {accountPreflight === null ? null : (
        <PreflightAccountDialog
          model={accountPreflight}
          starting={starting}
          onCancel={handleAccountPreflightCancel}
          onConfirm={(selections) => void handleAccountPreflightConfirm(selections)}
          onOpenSettings={handleAccountPreflightSettings}
        />
      )}

      <CommandPalette
        open={paletteOpen}
        commands={commands}
        onClose={() => setPaletteOpen(false)}
        onExecute={handlePaletteExecute}
      />
    </main>
  );
}

/**
 * The workflow named in the URL, if any.
 *
 * The canvas has to know this *before* its first load: `GET /workbench` without a graph id
 * answers about the most recently updated workflow, so a shared or reloaded link would
 * otherwise open a different draft than the one it names.
 */
function readGraphIdFromUrl(): string | null {
  const value = new URLSearchParams(window.location.search).get('graph');
  return value === null || value === '' ? null : value;
}

/** Whether the URL asks for the purely local new-workflow draft (`?new=1`). */
function readNewDraftFromUrl(): boolean {
  return new URLSearchParams(window.location.search).get('new') === '1';
}

function emptyLocalGraph(graphId: string): GraphIR {
  return { graphId, version: 1, nodes: [], edges: [], blackboardSchemaVersion: 1 };
}

function emptyLocalBlackboard(): BlackboardSnapshot {
  return normalizeBlackboard({
    version: 2,
    contentHash: '',
    entries: {},
    assetUris: {},
    params: [],
    secretRefs: {},
    assets: [],
  });
}

/** The local empty draft a new workflow renders until its first real write. */
function localNewDraftWorkbench() {
  return {
    graph: emptyLocalGraph(''),
    blackboard: emptyLocalBlackboard(),
    positions: {},
    revision: 0,
    canUndo: false,
    canRedo: false,
  };
}

/**
 * The run named in the URL, if any.
 *
 * A reload or a shared link that names `?run=` is an explicit request for that run: the shell
 * restores it on entry and suppresses follow-newest until the operator picks another. Empty
 * means "follow the newest", exactly like a bare canvas.
 */
function readRunIdFromUrl(): string | null {
  const value = new URLSearchParams(window.location.search).get('run');
  return value === null || value === '' ? null : value;
}

function loginHandbackMarkerMatchesApproval(
  marker: LoginHandbackPendingMarker,
  entry: PendingApproval,
): boolean {
  if (marker.checkpointId !== undefined && entry.checkpointId !== undefined) {
    return marker.checkpointId === entry.checkpointId;
  }
  return (
    marker.runId === entry.runId &&
    marker.nodeId === entry.nodeId &&
    marker.attempt === entry.attempt
  );
}

function pendingCheckpointKey(entry: PendingApproval): string {
  return (
    entry.checkpointId ??
    `${entry.runId}:${entry.nodeId}:${String(entry.attempt)}:${entry.checkpointKind ?? 'artifact'}`
  );
}

/** Non-login checkpoints cannot be resumed after a timeout; hide legacy suspended entries. */
function isHiddenSuspendedInterruption(entry: {
  checkpointKind?: string;
  suspended?: boolean;
}): boolean {
  return (
    entry.suspended === true &&
    entry.checkpointKind !== undefined &&
    entry.checkpointKind !== 'browser_login'
  );
}

/** Drop legacy non-login `suspended` checkpoint events before they reach the canvas. */
function sanitizeStreamEvents(events: readonly CanvasStreamEvent[]): CanvasStreamEvent[] {
  return events.filter((event) => {
    if (event.kind !== 'checkpoint_waiting') return true;
    const payload = event.payload ?? {};
    const kind = payload['checkpointKind'];
    return !(payload['suspended'] === true && typeof kind === 'string' && kind !== 'browser_login');
  });
}

function sameApprovalEntry(a: PendingApproval, b: PendingApproval): boolean {
  if (a.checkpointId !== undefined && b.checkpointId !== undefined) {
    return a.checkpointId === b.checkpointId;
  }
  return (
    a.runId === b.runId &&
    a.nodeId === b.nodeId &&
    a.attempt === b.attempt &&
    a.checkpointKind === b.checkpointKind
  );
}

interface CheckpointResolution {
  checkpointId?: string;
  checkpointKind?: string;
  nodeId: string;
  attempt: number;
  itemKey?: string;
}

function approvalMatchesResolution(
  entry: PendingApproval,
  resolution: CheckpointResolution,
): boolean {
  // An item-scoped resolve belongs to one concurrent item and must never close the parent
  // step-level approval dialog (Issue #159).
  if (resolution.itemKey !== undefined) return false;
  if (resolution.checkpointId !== undefined && entry.checkpointId !== undefined) {
    return entry.checkpointId === resolution.checkpointId;
  }
  if (entry.nodeId !== resolution.nodeId) return false;
  if (
    resolution.checkpointKind !== undefined &&
    entry.checkpointKind !== resolution.checkpointKind
  ) {
    return false;
  }
  return resolution.checkpointId === undefined || entry.checkpointId === undefined;
}

/** Build a dialog payload from a live stream checkpoint before pending-approvals syncs. */
function approvalFromCheckpoint(
  nodeId: string,
  checkpoint: NonNullable<NodeStream['checkpoint']>,
  runId: string | null,
  attempt: number,
): PendingApproval {
  const kind = checkpoint.checkpointKind as PendingApproval['checkpointKind'] | undefined;
  return {
    runId: runId ?? '',
    nodeId,
    attempt,
    artifactNodeId: nodeId,
    ...(kind === undefined ? {} : { checkpointKind: kind }),
    ...(checkpoint.checkpointId === undefined ? {} : { checkpointId: checkpoint.checkpointId }),
    ...(checkpoint.browserSessionId === undefined
      ? {}
      : { browserSessionId: checkpoint.browserSessionId }),
    ...(checkpoint.profileKey === undefined ? {} : { profileKey: checkpoint.profileKey }),
    ...(checkpoint.reason === undefined ? {} : { reason: checkpoint.reason }),
    ...(checkpoint.loginUrl === undefined ? {} : { loginUrl: checkpoint.loginUrl }),
    ...(checkpoint.currentUrl === undefined ? {} : { currentUrl: checkpoint.currentUrl }),
    ...(checkpoint.stepLabel === undefined ? {} : { stepLabel: checkpoint.stepLabel }),
    ...(checkpoint.profileDisplayName === undefined
      ? {}
      : { profileDisplayName: checkpoint.profileDisplayName }),
    ...(checkpoint.hint === undefined ? {} : { hint: checkpoint.hint }),
    ...(checkpoint.siteDomain === undefined ? {} : { siteDomain: checkpoint.siteDomain }),
    ...(checkpoint.origin === undefined ? {} : { origin: checkpoint.origin }),
    ...(checkpoint.host === undefined ? {} : { host: checkpoint.host }),
    ...(checkpoint.port === undefined ? {} : { port: checkpoint.port }),
    ...(checkpoint.protocol === undefined ? {} : { protocol: checkpoint.protocol }),
    ...(checkpoint.action === undefined ? {} : { action: checkpoint.action }),
    ...(checkpoint.targetSite === undefined ? {} : { targetSite: checkpoint.targetSite }),
    ...(checkpoint.intent === undefined ? {} : { intent: checkpoint.intent }),
    ...(checkpoint.elementSummary === undefined
      ? {}
      : { elementSummary: checkpoint.elementSummary }),
    ...(checkpoint.waitTimeoutSec === undefined
      ? {}
      : { waitTimeoutSec: checkpoint.waitTimeoutSec }),
    ...(checkpoint.deadlineAt === undefined ? {} : { deadlineAt: checkpoint.deadlineAt }),
    ...(checkpoint.suspended === true ? { suspended: true } : {}),
  };
}

function messageOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

/**
 * The canvas's view of a skill.
 *
 * `SkillOption` and `SkillSummary` carry the same facts under different keys — the canvas
 * keys steps by `skillId` while the API calls it `name` — so this is a rename, not a
 * projection, and it exists only to keep that one difference in one place.
 */
function skillOptions(skills: readonly SkillSummary[]): SkillOption[] {
  return skills.map((skill) => ({
    skillId: skill.name,
    name: skill.name,
    description: skill.description,
    role: skill.role,
    executionTier: skill.executionTier,
    inputs: skill.inputs,
    outputs: skill.outputs,
    configSchema: skill.configSchema,
  }));
}

export default App;
