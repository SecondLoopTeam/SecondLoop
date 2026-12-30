import type {
  ApprovalPayload,
  ArtifactEnvelope,
  BlackboardSnapshot,
  CanvasStreamEvent,
  ExecutionTier,
  GraphIR,
  MediaKind,
  PortSpec,
  RerunScope,
  RunItemState,
  SourceAttachment,
  SourceInput,
  StepNode,
  TrialScope,
  UsageReport,
} from '../contracts/graph.js';
import type {
  AccountSelectionCandidate,
  AuthWallEvidence,
} from '../contracts/browser.js';
import type { PendingCheckpointKind } from '../contracts/step-control.js';
export type { PendingCheckpointKind } from '../contracts/step-control.js';
import type { GraphDiff, GraphMutation, TypeDiagnostic } from '../contracts/mutation.js';
import type { SkillRole } from '../contracts/skill-role.js';
import type { GraphIssue } from '../graph/topology.js';
import type { FieldChange } from '../graph/step-field-diff.js';
import type { ScriptsPatch } from '../contracts/step-edit.js';
import type { SkillVariantApplySummary } from '../contracts/skill-evolution.js';
import type {
  InteractionAnswerV1,
  InteractionCardKind,
  InteractionCardScope,
  InteractionCardStatus,
  InteractionCardV1,
} from '../contracts/interaction-cards.js';
import type {
  ModelCapabilities,
  ModelKind,
  ProviderProtocol,
  ReasoningEffort,
  VisionState,
} from '../models/types.js';
import type {
  ModelDefaultsView,
  ModelReadiness,
  ModelView,
  ProbeResult,
  ProviderView,
} from '../ports/catalog.js';
import type {
  ModelLifecycleErrorCode,
  RunModelSnapshotV1,
  RunStepModelSnapshot,
  StartRunModelOverrides,
} from '../contracts/model-lifecycle.js';

/**
 * The wire protocol lives in `models/types.ts` now that the model centre owns it; re-exported
 * here so the existing `import { ProviderProtocol } from '.../api/contract'` call sites keep
 * working through the Ticket 1 transition.
 */
export type { ProviderProtocol };

/**
 * The HTTP surface the workbench and the control plane agree on.
 *
 * These are types only, and they live in `packages/core` on purpose: the browser bundle
 * and the Node control plane import the same declarations, so a renamed field breaks
 * `tsc` on both sides instead of silently returning `undefined` at runtime.
 */

/** Node lifecycle as the canvas renders it. */
export type RunNodeState =
  | 'queued'
  | 'running'
  | 'waiting_approval'
  | 'succeeded'
  | 'failed'
  | 'aborted'
  | 'skipped';

export interface RunNodeView {
  /** The *artifact* node id for a produced artifact; the step id for a step event. */
  nodeId: string;
  /**
   * 节点类型，供面板区分步骤/产物，避免重复统计：一个步骤和它产出的产物会携带同一份
   * `usage.durationMs`／`fromCache`，只有步骤应计入总耗时与缓存命中。
   */
  nodeType?: 'artifact' | 'step';
  state: RunNodeState;
  attempt: number;
  /** Present once the node produced (or reused) an artifact. */
  artifact?: ArtifactEnvelope;
  /** Short-lived URL the canvas can load directly for an image artifact. */
  artifactUrl?: string;
  /**
   * Save-as URL for any artifact kind, carrying `attachment` semantics (`download=1`).
   *
   * `artifactUrl` stays the inline-render field and is only minted for browser-fetchable
   * media; a json/markdown/text product has no inline URL, so a card download button keyed
   * on `artifactUrl` was permanently disabled. This separate field is minted for every
   * primary artifact kind so a deliverable can always be saved. Absent when the node has no
   * primary artifact.
   */
  downloadUrl?: string;
  /**
   * Every media URL for this node's artifact, so a multi-image (list/bundle) product can be
   * shown as an album. A single-media artifact has exactly one entry, equal to `artifactUrl`;
   * `artifactUrl` is kept as the compatibility field a single-image card still reads.
   */
  mediaUrls?: string[];
  /**
   * Named media items when the artifact is a multi-file/list product.
   *
   * Carries what a plain URL cannot — a human file name, MIME type and size — which the Wave
   * 2B album needs to label each image without a second round trip. Absent for single media.
   */
  items?: { url: string; name?: string; mimeType?: string; sizeBytes?: number }[];
  /**
   * Whether this node's artifact was served from the cache instead of recomputed.
   *
   * This cannot be inferred from `state` (a cache hit still ends `succeeded`), so it has to
   * be read off the event stream; without it the "缓存命中" badge vanished after a refresh
   * even though the run had clearly not re-executed the step.
   */
  fromCache?: boolean;
  /**
   * 命中缓存时，该产物原本所属的 run id（仅 `fromCache` 为 true 且可追溯时存在）。
   * 供 UI 标注「复用第 N 次运行的结果」。
   */
  cacheSourceRunId?: string;
  /** Why the node did not run, when `state === 'skipped'`. */
  skipReason?: string;
  error?: string;
  /**
   * Issue #95: 失败步骤节点的归因分类（只读派生，走 core `classifyStepFailure`）。
   * `external` 为模型/网络/容器等外部故障（UI 不显示「AI 诊断并修复」入口）；
   * `skill` / `unknown` 允许进入诊断；无失败或未计算时缺省。
   */
  failureClass?: 'skill' | 'external' | 'unknown';
  /**
   * What the node cost, read back from its `node_succeeded` event.
   *
   * Carried on the view rather than only in the live stream so a page refresh still shows
   * the duration and tokens: the event log is durable, the client's stream buffer is not.
   */
  usage?: UsageReport;
  /** Set when the node is waiting for a human, so the panel can key its decision. */
  awaitingApproval?: {
    attempt: number;
    /** Candidate node ids the operator may pick, for a `branch_select` checkpoint. */
    branchCandidates: string[];
  };
  /**
   * Set on a candidate artifact once the operator has chosen at its checkpoint.
   *
   * A losing candidate is not deleted — it had to be produced for the human to compare —
   * so the canvas needs this to fold it into a "已剪枝" card with an "展开找回" action
   * instead of leaving it looking like live work.
   */
  branchOutcome?: 'selected' | 'rejected';
  startedAt?: string;
  finishedAt?: string;
  durationMs?: number;
  /** step 节点：快照中 artifact_to_step 入边的源产物节点 id 列表；artifact 节点缺省。 */
  inputArtifactNodeIds?: string[];
  /** artifact 节点：其上游步骤 id（用于展示「由…生成」）；入口产物缺省。 */
  producerStepId?: string;
  /**
   * artifact 节点：Issue #83 3A 过期轻标。当本次运行快照中该产物上游生产链的某个 step
   * 定义指纹与当前草稿同 step 不同时为 true，表示「定义已更新，结果待刷新」。
   * 纯只读派生，绝不写草稿；未过期或非产物节点缺省。
   */
  definitionStale?: boolean;
  /** 入口产物节点：运行快照里的 sourceInput（用于历史重放取样）。 */
  entrySourceInput?: SourceInput;
  /** 该节点若当前生效行是 manual，指向其不可变 AI 原稿行的 artifactId。 */
  aiOriginalArtifactId?: string;
  /** 与 aiOriginalArtifactId 对应的签名下载 URL。 */
  aiOriginalArtifactUrl?: string;
  /**
   * 该节点最近一次尝试的脱敏截断容器日志（Issue #52），取自 `sandbox_results.logs`。
   * 供节点抽屉 / Trace 展示历史运行当时的输出；无日志的回调缺省。
   */
  logs?: string;
  /**
   * 从事件日志还原的截断工具结果摘要（Issue #52）。取该节点最新的工具结束事件的摘要，
   * 供节点抽屉 / Trace 汇总展示。无工具事件的节点缺省。
   */
  toolResultSummary?: string;
  /**
   * 浏览器步骤的关键节点截图（Issue #52 A-3）。登录墙/验证码命中、步骤完成、步骤失败/超时
   * 时的页面帧，基准地址来自对象存储的签名下载 URL。非浏览器步骤或未截到图时缺省。
   */
  screenshots?: { kind: 'login_wall' | 'final' | 'failure'; label: string; url: string }[];
  /**
   * 关键截图的单图兼容字段：取最便于排障的一张（失败 > 登录墙 > 完成）的 URL，供节点抽屉
   * 现有单图展示直接读取；无截图时缺省。
   */
  screenshotUrl?: string;
  /**
   * 该步骤在本次运行启动时冻结的模型快照（Issue #64）。只含模型与渠道元数据，绝不含
   * API Key 或接口地址；历史运行（0022 之前）缺省或为 null。
   */
  modelSnapshot?: RunStepModelSnapshot | null;
}

export interface RunView {
  runId: string;
  workspaceId: string;
  graphId: string;
  graphVersion: number;
  /**
   * This run's ordinal within its workflow, 1-based, oldest first.
   *
   * The top bar names a run the way the design does — `Run #14 · 10:28` — and an ordinal
   * is the only part of that a UUID cannot supply. It is derived on read rather than
   * stored: a counter column would need backfilling and would drift the moment a run row
   * was written outside the route.
   */
  runNumber: number;
  status: 'queued' | 'running' | 'waiting_approval' | 'succeeded' | 'failed' | 'aborted';
  createdAt: string;
  updatedAt: string;
  nodes: RunNodeView[];
  /** Highest `seq` published so far; the SSE client resumes from here. */
  lastSeq: number;
  /**
   * Operator bookmark (Issue #52). Shown on a reload so the ⭐ toggle reflects the stored
   * `runs.favorite` rather than resetting to off.
   */
  favorite?: boolean;
  /**
   * When the run was locked (Issue #52), or `null` when unlocked. A locked run refuses
   * `DELETE /runs/:runId` (409 `run_locked`) until it is cleared.
   */
  lockedAt?: string | null;
  /**
   * The trial-run scope frozen on `runs.trial_scope` when this run was started (Issue #52
   * stage B), or absent for a formal full run. Returned on read so the 「试跑预览」 badge
   * survives a refresh and shows on a historical run, not only on the in-session POST
   * response. Same shape as the stored scope: `{ mode, n?, itemKeys? }`.
   */
  trialScope?: TrialScope;
  /**
   * 本次运行启动时冻结的全步骤模型决策（Issue #64，`runs.model_snapshot`）。展示运行历史里
   * 每步「本次使用」的渠道名与模型显示名；旧运行缺省或为 null。
   */
  modelSnapshot?: RunModelSnapshotV1 | null;
  /**
   * 本次运行续接的上一段运行 id（例如 `resume` 或重跑产生的子 Run）。供下游沿 `baseRunId`
   * 链追踪完整运行链路；普通根运行缺省。
   */
  baseRunId?: string;
}

export interface RunSummary {
  runId: string;
  graphId: string;
  status: RunView['status'];
  createdAt: string;
  updatedAt: string;
}

/**
 * Canvas positions live beside the graph, never inside it: `GraphIR` is the frozen
 * orchestration contract shared with the cloud build, and where a card sits on screen
 * is not part of it.
 */
export type CanvasPositions = Record<string, { x: number; y: number }>;

/** The editable draft. Never the in-flight run: a run is frozen at trigger time. */
export interface WorkbenchState {
  graph: GraphIR;
  blackboard: BlackboardSnapshot;
  positions: CanvasPositions;
  /** Bumped on every save; a stale client save is rejected with 409. */
  revision: number;
  /** Whether the draft has an undo step available. */
  canUndo: boolean;
  /** Whether the draft has a redo step available. */
  canRedo: boolean;
}

export interface SaveWorkbenchRequest {
  graph: GraphIR;
  blackboard: BlackboardSnapshot;
  positions: CanvasPositions;
  /** Revision the client edited from. Omitted means "overwrite unconditionally". */
  baseRevision?: number;
  /**
   * Whether this save is an undoable edit. Defaults to `true`.
   *
   * A card drag saves layout only, and the plan is explicit that positions "落盘不污染撤销
   * 栈": without this flag every debounced drag flush would push an undo step, so a single
   * card nudge would cost the operator a press of Undo and push their last real edit
   * further down the stack.
   */
  pushUndo?: boolean;
  /**
   * Which workflow this save belongs to.
   *
   * The route defaults to "the most recently updated workflow" for old bookmarks, which is
   * exactly wrong for a background flush: it would write this canvas's layout onto whichever
   * workflow happened to be touched last.
   */
  graphId?: string;
}

export interface SaveWorkbenchResponse {
  revision: number;
  blackboard: BlackboardSnapshot;
  canRedo: boolean;
}

/**
 * A batch of graph changes.
 *
 * `dryRun` is the whole reason this endpoint exists rather than a `PUT /workbench`: the
 * canvas must show a highlighted diff of what an agent *would* do, with the type
 * diagnostics that would result, before anything is written.
 */
export interface MutateWorkbenchRequest {
  mutations: GraphMutation[];
  /** The revision the client edited from. A stale value is a 409, never a silent overwrite. */
  baseRevision: number;
  /**
   * The workflow being edited. Optional so an old client keeps working, but the canvas
   * always sends it: without it the server resolves "the most recently updated workflow",
   * and an edit would land on a workflow the operator is not looking at.
   */
  graphId?: string;
  /** Apply nothing; return the diff and the diagnostics that would result. */
  dryRun?: boolean;
  /** Shown in the undo stack so an operator can tell an agent's edit from their own. */
  label?: string;
  /**
   * Who is asking for this batch (Issue #82 §2).
   *
   * `'user'` (the default, and what every pre-#82 client sends) is the operator's own canvas
   * edit. `'agent'` marks a single-step AI proposal, so the apply path can enforce the same
   * `user_selected` model protection / public-step provenance gate that the agent's own
   * proposal path runs — otherwise a client could bypass it by posting the mutations directly.
   * Optional so existing callers keep compiling and behave exactly as before.
   */
  origin?: 'agent' | 'user';
  /**
   * Issue #83 2A: filename-scoped script patches, merged into this batch's variant writes.
   * Kept alongside `mutations` (not inside them) so a script edit is not a graph mutation.
   */
  scriptsPatches?: ScriptsPatch[];
  /**
   * Issue #152: an optional human-readable summary of what this batch changes.
   *
   * When present it is sanitised (whitespace/control chars collapsed) and truncated to ≤ 300
   * chars, then written to `skill_versions.summary` for every skill variant this batch registers
   * — so the manual 「应用本次修改」 path (`auto_apply=false` via `/workbench/mutations`) records
   * the same real AI summary as the automatic-apply path. Optional and backward compatible.
   */
  changeSummary?: string;
}

export interface MutateWorkbenchResponse {
  /** Present only when `dryRun` was false and the batch landed. */
  revision?: number;
  graph: GraphIR;
  blackboard: BlackboardSnapshot;
  diff: GraphDiff;
  /** Type diagnostics of the *resulting* graph, so a warning can be shown before applying. */
  diagnostics: TypeDiagnostic[];
  /** Structural problems that would block a run. Empty for a clean batch. */
  issues: string[];
  /** Structured form of `issues`, so the client can render plain Chinese instead of raw messages. */
  graphIssues?: GraphIssue[];
  /**
   * Field-level before/after projection of the changed step (Issue #82). Present only when the
   * batch was applied with `origin: 'agent'` — the single-step AI preview/applies render this
   * instead of a raw mutation list. Optional so every pre-#82 client keeps compiling.
   */
  fieldChanges?: FieldChange[];
  /**
   * Human-readable notices for model slots that were protected (P1-4). Present when an
   * `origin: 'agent'` batch tried to change a slot the operator had marked `user_selected`: the
   * slot was left untouched and each notice explains which one, so the drawer can render
   * 「已保护你的手动指定模型」 instead of showing nothing changed.
   */
  modelNotices?: string[];
  canUndo: boolean;
  canRedo: boolean;
  /**
   * Issue #83 WP-DETERM: artifacts whose `requiredFields` were filled in deterministically
   * from a step's newly added output fields in this same batch (one undo restores them).
   * Only present when at least one artifact was auto-aligned.
   */
  autoSynced?: Array<{ artifactId: string; fields: string[] }>;
}

export interface UndoWorkbenchRequest {
  baseRevision: number;
  /** The workflow whose undo cursor moves; same reason as `MutateWorkbenchRequest.graphId`. */
  graphId?: string;
}

export interface UndoWorkbenchResponse {
  revision: number;
  graph: GraphIR;
  blackboard: BlackboardSnapshot;
  /**
   * 撤销/重做恢复后的画布坐标快照（undo 与 redo 都返回）。
   *
   * Positions live beside the graph, so undoing a tidy or a merged apply+tidy step has to
   * restore the canvas layout together with the graph instead of leaving cards at the
   * coordinates that belonged to the newer state. Optional: a legacy snapshot may have no
   * positions at all, and the client must keep its current coordinates rather than reset to
   * the fallback grid (Issue #120 P2-3).
   */
  positions?: CanvasPositions;
  /** What the undone batch changed, so the canvas can re-highlight it. */
  diff: GraphDiff;
  canUndo: boolean;
  canRedo: boolean;
}

/**
 * A natural-language edit request.
 *
 * Three scopes, deliberately separated: `node` edits one node's definition and is told it may
 * not touch its neighbours; `subtree` edits one node plus every downstream step/artifact
 * reachable through data edges (used by #83's linkage runner) and must never touch upstream
 * nodes or unrelated branches; `graph` edits the whole draft. None of them can touch an
 * in-flight run — those read a frozen snapshot.
 *
 * For `subtree`, only `rootNodeId` is trusted: the server recomputes the editable set with
 * `affectedSubtree(graph, [rootNodeId])`. The client's `editableNodeIds` is advisory only and
 * is ignored (or intersected) server-side, so a caller cannot widen its own authority.
 */
export type AgentScope =
  | { kind: 'node'; nodeId: string; mode: 'design' }
  | { kind: 'node'; nodeId: string; mode: 'runtime'; runId: string }
  | { kind: 'subtree'; rootNodeId: string; editableNodeIds: string[] }
  | { kind: 'graph' };

export interface AgentMutateRequest {
  scope: AgentScope;
  instruction: string;
  baseRevision: number;
  /**
   * The workflow the instruction is about. The agent reads the draft it is editing, so
   * without this it would propose changes against the wrong workflow's graph.
   */
  graphId?: string;
  /** The run an operator is looking at, so runtime steering has somewhere to go. */
  runId?: string;
}

export interface AgentMutateResponse {
  /** What the agent proposed; the client previews it and posts it to `/mutations`. */
  mutations: GraphMutation[];
  /** The agent's own words about the change, shown above the diff. */
  summary: string;
  /** Conflicts it found but was not allowed to fix, e.g. a neighbour's contract. */
  conflicts: string[];
  /** A runtime-scope reply carries no mutations; it carries the steer text instead. */
  steering?: { runId: string; nodeId: string; instruction: string };
}

export interface StartRunRequest {
  /**
   * Which workflow to run.
   *
   * Omitted means the workspace's most recently updated one, which is what keeps a client
   * from before multi-workflow able to start a run at all.
   */
  graphId?: string;
  /** Omitted means every entry artifact. */
  startNodeIds?: string[];
  /** Re-run one node and everything downstream of it. */
  fromNodeId?: string;
  /**
   * Acknowledge yellow type diagnostics and run anyway. Without it a warning blocks the
   * run, which is what makes "force run after confirming the risk" an explicit act.
   */
  acknowledgeWarnings?: boolean;
  /**
   * Values for this run's entry artifacts, keyed by artifact-node id.
   *
   * Entry material is per-run data, not part of the workflow definition: the same pipeline
   * runs on a different topic every time, and folding the topic into the saved graph would
   * make every run overwrite the last one's input in the draft's undo history. The value is
   * merged into the frozen snapshot for this run only.
   */
  entryInputs?: Record<
    string,
    { value?: unknown; assetUri?: string; attachments?: SourceAttachment[] }
  >;
  /**
   * Browser-account overrides for this run only, keyed by step node id.
   *
   * This is the pre-run 3A dialog's "do not save as default" path: the operator picked an
   * account for this one run, so the choice must influence the run without touching the
   * draft. Each entry overrides the step's `config.browserProfileKey` inside the run's frozen
   * graph snapshot (and therefore resumes / reruns of the same run keep it), never in the
   * saved workflow. The control plane validates every key before starting: it must belong to
   * the current workspace and be a live, non-expired account, otherwise the run is refused
   * with a readable 400 rather than failing later inside the browser step.
   */
  accountSelections?: Record<string, string>;
  /**
   * Trial-run scope (Issue #52 stage B). Frozen onto `runs.trial_scope` and applied when an
   * element edge fans a list out; absent means a formal full run.
   */
  trialScope?: TrialScope;
  /**
   * 仅本次运行的步骤模型替换（Issue #64）：key 为 stepNodeId，只影响本次运行的模型门禁与
   * 冻结快照，不改写工作流草稿。缺省时按草稿及工作区默认模型解析。
   */
  modelOverrides?: StartRunModelOverrides;
  /**
   * Frozen intermediate lists to reuse (Issue #52 stage B), keyed by artifact node id ->
   * frozen list id. Downstream trial runs skip the frozen producer and consume these bytes.
   */
  frozenLists?: Record<string, string>;
}

export interface StartRunResponse {
  runId: string;
  status: RunView['status'];
}

/** Freeze one node's produced list as immutable test data (Issue #52 stage B). */
export interface FreezeListRequest {
  /** Step or produced artifact node id; resolved to the artifact node it produces. */
  nodeId: string;
}

export interface FreezeListResponse {
  frozenListId: string;
  /** The resolved artifact node whose list was frozen. */
  nodeId: string;
  count: number;
}

/** Single-step sample trial for one item (Issue #52 stage B). */
export interface SampleTrialRequest {
  itemKey: string;
  /** Optional partial StepNode patch applied only to this trial's frozen snapshot. */
  patch?: Partial<StepNode>;
}

export interface SampleTrialResponse {
  runId: string;
}

/** One row of the per-node item progress matrix (Issue #52 stage B). */
export interface RunNodeItemView {
  itemKey: string;
  elementId?: string;
  title?: string;
  state: RunItemState;
  attempt: number;
  /**
   * The run's lineage grouping for this item (`run_items.lineage_id`), e.g. `lineage:videos`.
   *
   * Per-item concurrency lanes that resume the same source share it even when their
   * immediate source lists differ, so the canvas can light one lineage family on hover.
   */
  lineageId?: string;
  durationMs?: number;
  tokens?: number;
  variantHash?: string;
  error?: string;
  preview?: {
    kind: MediaKind;
    url?: string;
    text?: string;
    /**
     * True when `preview.text` was cut to the per-item preview cap (Issue #167).
     * The full body is available through `artifactId`.
     */
    truncated?: boolean;
  };
  /**
   * The artifact row this item produced, so a consumer can fetch the full body when the
   * inline preview was truncated (Issue #167).
   */
  artifactId?: string;
  /** True while this item is genuinely waiting in the shared browser queue (Issue #158). */
  waitingForBrowser?: boolean;
  /** How many items were ahead of it when it entered the browser queue. */
  waitingAhead?: number;
}

export interface NodeItemsResponse {
  nodeId: string;
  /** True when the node's items release without a per-item human checkpoint. */
  autoRelease: boolean;
  items: RunNodeItemView[];
  /**
   * The authoritative number of items this step planned to run (Issue #167). Present only
   * when it can be stated without guessing: the primary source is the interpreter's
   * `node_queued` payload, and a historical run may have it back-computed from an unambiguously
   * resolved upstream list. Absent (undefined) means unknown — never substitute `items.length`.
   */
  plannedTotal?: number;
}

/**
 * Hot-inheritance status of one node in a live run (Issue #52 stage B, WP-B4).
 *
 * `applied` is the newest variant this run's queued items will inherit — the run's frozen
 * `graphSnapshot` is never rewritten, so a node that has not evolved during this run reports
 * `null` and keeps running its snapshot variant. `pendingAbsorbCount` is how many evolution
 * requests are parked in the absorb queue for this node, and `running` says whether one holds
 * the single-writer claim right now.
 */
export interface RunNodeEvolutionStatusResponse {
  runId: string;
  nodeId: string;
  applied: {
    proposalId: string | null;
    variantHash: string;
    appliedRevision: number;
    appliedAt: string;
  } | null;
  pendingAbsorbCount: number;
  running: boolean;
}

/** One per-item review action (Issue #52 stage B, WP-B3). */
export type ItemApprovalAction = 'adopt' | 'adjust' | 'reject' | 'exclude';

export interface ItemApprovalRequest {
  action: ItemApprovalAction;
  /** `reject`: the correction instruction folded into that item's retry. */
  instruction?: string;
  /** `adjust`: the operator's edited content written as a manual version before releasing. */
  editedContent?: string;
}

export interface BatchItemApprovalRequest {
  action: 'adopt' | 'exclude';
  /** Absent means every item currently awaiting approval on the node. */
  itemKeys?: string[];
}

export interface AutoReleaseRequest {
  enabled: boolean;
}

export interface RetryFailedItemsRequest {
  /** Absent means every failed item of the node. */
  itemKeys?: string[];
}

export interface RetryFailedItemsResponse {
  runId: string;
  itemKeys: string[];
}

/** The new run a single-node rerun started. */
export interface RerunNodeResponse {
  runId: string;
  status: RunView['status'];
}

/**
 * A re-run of one node.
 *
 * `scope` is explicit rather than inferred from which control was clicked, because the two
 * answers cost very different amounts: `downstream` recomputes every step that consumes
 * this node, `single` recomputes only the node itself and leaves its dependants marked
 * stale. Absent means `downstream` — the behaviour before this field existed.
 */
export interface RerunNodeRequest {
  scope?: RerunScope;
  /** 带修改意见重试，注入该步运行期上下文，不改草稿模板。 */
  revisionInstruction?: string;
}

export interface RelayStepRequest {
  storageUri: string;
  type: MediaKind;
  summary: string;
  sizeBytes: number;
  mimeType: string;
  /** 多输出步骤可显式指定失败产出产物节点；缺省取该失败步的产出产物节点。 */
  artifactNodeId?: string;
}

export interface RelayStepResponse {
  runId: string;
  status: RunView['status'];
}

export interface SubmitApprovalRequest extends ApprovalPayload {}

export interface SteerRequest {
  instruction: string;
  mode?: 'soft' | 'hard';
}

/** One skill's declaration, parsed from its `SKILL.md`. */
export interface SkillSummary {
  /** `skill://<name>` target a step's `skillRef` points at. */
  uri: string;
  name: string;
  description: string;
  /** Public-step role; `business` when the SKILL.md omits the optional field. */
  role: SkillRole;
  allowedTools: string[];
  /** Derived from the skill's declaration; the canvas shows it and never edits it. */
  executionTier: ExecutionTier;
  inputs: PortSpec[];
  outputs: PortSpec[];
  /** Declared config fields, with defaults, so the step drawer can render a real form. */
  configSchema: Array<{
    key: string;
    label: string;
    type: 'string' | 'number' | 'boolean' | 'array' | 'object';
    required: boolean;
    default?: unknown;
    description?: string;
  }>;
}

export interface ApiError {
  error: string;
}

/** One node's event log, for the expert drill-down view. */
export interface NodeTraceResponse {
  nodeId: string;
  events: CanvasStreamEvent[];
}

/** A rendered preview of one artifact, for the artifact card's real content view. */
export interface ArtifactPreviewResponse {
  artifactId: string;
  media: MediaKind;
  /** Markdown/plain text body, already decoded. Absent for binary media. */
  text?: string;
  /** Parsed JSON, for the key-fields view. Absent when the body is not JSON. */
  json?: unknown;
  /** Signed download URL, always present. */
  url: string;
  sizeBytes: number;
  /**
   * Every media URL for this artifact, for a multi-file/list product.
   *
   * A single-media artifact has exactly one entry equal to `url`; `url` is kept as the
   * compatibility field so a single-image card is unaffected. The Wave 2B album reads this
   * to render every image rather than only the first.
   */
  mediaUrls?: string[];
  /** Named media items when the artifact is a multi-file/list product. */
  items?: { url: string; name?: string; mimeType?: string; sizeBytes?: number }[];
}

/** A new node a canvas gesture or an agent asked for. */
export interface CreateNodeRequest {
  nodeType: StepNode['nodeType'];
  /** Which side of the bipartite graph to create; the canvas knows its own gesture. */
  media?: MediaKind;
  label: string;
  skillId?: string;
  nearNodeId?: string;
}

/* ------------------------------------------------------------------------- *
 * M1.6 additions
 * ------------------------------------------------------------------------- */

/** The three model roles the settings dialog configures. */
export type ProviderRole = 'agent' | 'fast_text' | 'image';

/** The folded advanced block. Every field is optional; an empty field is not sent upstream. */
export interface AdvancedParams {
  reasoningEffort?: ReasoningEffort;
  temperature?: number;
}

/**
 * One role's stored configuration, as the browser sees it.
 *
 * There is no `apiKey` field, and there never will be: the ciphertext never leaves the
 * control plane. What the dialog needs to render is *whether* a key is configured and
 * where the effective value came from, so `hasApiKey` and `source` carry that instead.
 */
export interface ProviderSettingsView {
  protocol: ProviderProtocol;
  baseUrl: string;
  defaultModel: string;
  /** Whether a key is stored. The value itself is never returned. */
  hasApiKey: boolean;
  /**
   * Where the effective configuration came from. `env` means the deployment's environment
   * variables supplied it and the database has no row; `ui` means the operator saved it.
   */
  source: 'env' | 'ui';
  /** Only meaningful for `fast_text` and `image`: reuse the agent role's endpoint and key. */
  inheritAgent: boolean;
  /**
   * Whether the model behind this configuration can read images (Issue #25 Cap1).
   *
   * Three-state so a probe that could not classify (timeout, 5xx, an unrelated 400) is never
   * mistaken for "no vision". Omitted means `unknown`. Only the agent role is ever probed;
   * the other roles keep it `unknown`. Never blocks saving or running a text-only model.
   */
  supportsVision?: 'true' | 'false' | 'unknown';
  advancedParams: AdvancedParams;
}

export interface SettingsResponse {
  agent: ProviderSettingsView;
  fastText: ProviderSettingsView;
  image: ProviderSettingsView;
  /**
   * Which roles are usable right now. The workbench blocks a run until `agent` is true,
   * and the settings dialog opens itself on first load when it is not.
   */
  ready: { agent: boolean; fastText: boolean; image: boolean };
}

/**
 * A settings save.
 *
 * `apiKey` omitted or empty means "keep the stored ciphertext". That is the difference
 * between an operator changing the model name and an operator wiping their key by saving a
 * form they did not retype.
 */
export interface SaveSettingsRequest {
  role: ProviderRole;
  protocol: ProviderProtocol;
  baseUrl: string;
  defaultModel: string;
  apiKey?: string;
  inheritAgent?: boolean;
  advancedParams?: AdvancedParams;
}

export interface SaveSettingsResponse {
  settings: SettingsResponse;
}

export interface TestSettingsRequest {
  role: ProviderRole;
  /**
   * Test what is in the dialog right now instead of what was last saved.
   *
   * The button sits in the same form as the fields, so the operator's mental model is
   * "does what I typed work". Probing the saved row instead answered a different question:
   * a freshly typed wrong key came back "successful" because the *previous* key was still
   * stored, and the operator only found out on the first real run. A test that can only
   * confirm the old configuration is worse than no test.
   *
   * Omitted means "probe the saved configuration", which is what the first-run flow and
   * any caller outside the dialog still want.
   */
  draft?: {
    protocol: ProviderProtocol;
    baseUrl: string;
    defaultModel: string;
    /** Empty means "reuse the stored key", mirroring `PUT /api/settings`. */
    apiKey?: string;
    advancedParams?: AdvancedParams;
  };
}

export interface TestSettingsResponse {
  ok: boolean;
  /** A human-readable outcome, always present — including for the unsupported protocols. */
  message: string;
  /**
   * The vision-probe verdict from this same test (Issue #25 Cap1). Three-state like
   * {@link ProviderSettingsView.supportsVision}; omitted when the protocol or role is not
   * probed. `unknown` never blocks the operator from saving or running.
   */
  supportsVision?: 'true' | 'false' | 'unknown';
}

/* ------------------------------------------------------------------------- *
 * Issue #62 — provider / model centre HTTP contract (T1-C implements the routes).
 * ------------------------------------------------------------------------- */

/**
 * The stable error codes the model-centre routes may return.
 *
 * The user-facing message is supplied by the route layer in Chinese; this union is the machine
 * contract the UI switches on.
 */
export type ApiErrorCode =
  | 'provider_in_use'
  | 'model_kind_unsupported'
  | 'default_llm_required'
  /** The chosen image/tts/... default is of the wrong kind; distinct from a missing llm. */
  | 'default_kind_mismatch'
  | 'duplicate_name'
  | 'duplicate_model'
  | 'not_found'
  | 'read_only'
  | 'invalid_request'
  | 'conflict'
  | 'internal_error'
  | 'gone'
  /**
   * Not emitted by the model-centre routes (the catalogue reports an unsupported protocol as
   * `model_kind_unsupported`). Kept in the union only because the current model-centre UI still
   * carries a switch arm for it; remove together with that arm.
   */
  | 'protocol_unsupported'
  | ModelLifecycleErrorCode;

/** `GET /api/providers` — the channels plus whether this deployment lets the UI edit them. */
export interface ProvidersResponse {
  providers: ProviderView[];
  writable: boolean;
}

export interface CreateProviderRequest {
  name: string;
  protocol: ProviderProtocol;
  baseUrl: string;
  /** Omitted/empty means "no key yet". */
  apiKey?: string;
  enabled?: boolean;
  sortOrder?: number;
}

export interface UpdateProviderRequest {
  name?: string;
  protocol?: ProviderProtocol;
  baseUrl?: string;
  /** Omitted/empty means "keep the stored key". */
  apiKey?: string;
  enabled?: boolean;
  sortOrder?: number;
}

/** One model's workflow-reference summary (Issue #64 T3-A). */
export interface ModelReferencesView {
  count: number;
  workflowNames: string[];
  isDefault: boolean;
  defaultRoles: ('llm' | 'image')[];
}

/**
 * `GET /api/models` — the model library.
 *
 * `references` and `readiness` are additive (Issue #64): the settings list shows the reference
 * badge and the workbench preflight needs a per-model runnability verdict without a second call.
 */
export interface ModelsResponse {
  models: (ModelView & {
    references?: ModelReferencesView;
    readiness?: ModelReadiness;
  })[];
}

export interface CreateModelRequest {
  providerId: string;
  modelKey: string;
  displayName: string;
  kind: ModelKind;
  /** `undefined`/`null` = inherit the provider protocol; a value overrides it. */
  protocolOverride?: ProviderProtocol | null;
  capabilities: ModelCapabilities;
  defaults?: { reasoningEffort?: ReasoningEffort; temperature?: number };
  purposeNote?: string;
  visionState?: VisionState;
  enabled?: boolean;
  sortOrder?: number;
}

export interface UpdateModelRequest {
  providerId?: string;
  modelKey?: string;
  displayName?: string;
  kind?: ModelKind;
  protocolOverride?: ProviderProtocol | null;
  capabilities?: ModelCapabilities;
  defaults?: { reasoningEffort?: ReasoningEffort; temperature?: number };
  purposeNote?: string | null;
  visionState?: VisionState;
  enabled?: boolean;
  sortOrder?: number;
}

/** `POST /api/providers/probe` / `POST /api/models/probe`. */
export interface ProbeRequest {
  scope: 'provider' | 'model';
  providerId: string;
  modelId?: string;
  /**
   * Provider-scope only: only list the channel's models (no chat liveness probe). Optional so
   * existing callers keep the full probe behaviour unchanged.
   */
  listOnly?: boolean;
  draft?: {
    protocol: ProviderProtocol;
    baseUrl: string;
    apiKey?: string;
    /** The model key for a model that has not been saved yet ("does this draft model work"). */
    modelKey?: string;
    /**
     * The kind of a not-yet-saved model, so an image draft is probed by generating an image
     * instead of a chat call. Defaults to the scope/target when omitted.
     */
    kind?: ModelKind;
  };
}

export type ProbeResponse = ProbeResult;

/** `GET /api/models/defaults` — the workspace's default-model assignment. */
export interface ModelDefaultsResponse {
  defaults: ModelDefaultsView;
}

/**
 * `PUT /api/models/defaults`. Each slot is optional; an explicit `null` means "clear this
 * default" (send `undefined`/omit to leave it unchanged). This mirrors the nullable
 * `ModelDefaultsView` the catalogue port accepts.
 */
export type SaveModelDefaultsRequest = {
  [K in keyof ModelDefaultsView]?: ModelDefaultsView[K] | null;
};

/** One workflow the workbench can switch between. */
export interface WorkflowSummary {
  graphId: string;
  name: string;
  createdAt: string;
  updatedAt: string;
  nodeCount: number;
}

export interface ListWorkflowsResponse {
  workflows: WorkflowSummary[];
  /** The workflow a request without a `graphId` resolves to: the most recently updated. */
  activeGraphId: string | null;
}

/** One ready-made starting pipeline an empty workspace can be created from. */
export interface WorkflowTemplate {
  id: string;
  name: string;
  description: string;
  /** The `skills/` directory names this template chains, in order. */
  skills: string[];
  /** How many processing steps the template graph contains. */
  stepCount: number;
  /** How many artifact nodes the template graph contains. */
  artifactCount: number;
  /** What the template depends on, so the card can show live readiness badges. */
  requirements: { roles: ProviderRole[]; browser: boolean; skills: string[] };
}

export interface ListWorkflowTemplatesResponse {
  templates: WorkflowTemplate[];
}

/** One frozen intermediate list that belongs to a workflow (Issue #52 stage B R1). */
export interface FrozenListSummary {
  id: string;
  /** Alias of `id`, kept for callers that read the freeze response's field name. */
  frozenListId: string;
  graphId: string;
  /** The artifact node whose produced list was frozen. */
  nodeId: string;
  count: number;
  sourceRunId: string;
  createdAt: string;
}

export interface ListFrozenListsResponse {
  lists: FrozenListSummary[];
}

export interface CreateWorkflowRequest {
  name: string;
  /**
   * How the empty canvas is filled. `blank` writes an empty graph; `agent` asks the
   * workbench agent for a starting flow from `instruction`; `template` instantiates one of
   * the ready-made pipelines named by `templateId`.
   */
  seed?: 'blank' | 'agent' | 'template';
  instruction?: string;
  /** Which `GET /api/workflow-templates` entry to instantiate, when `seed: 'template'`. */
  templateId?: string;
  /**
   * Reference material for a one-sentence generated workflow. Only takes effect for
   * `seed: 'agent'`; the server folds these into the blackboard `assetUris`.
   */
  attachments?: SourceAttachment[];
}

export interface CreateWorkflowResponse {
  workflow: WorkflowSummary;
  /** Present when `seed: 'agent'` produced a starting graph. */
  graph?: GraphIR;
}

export interface RenameWorkflowRequest {
  name: string;
}

/** A run in the history switcher. */
export interface RunHistoryEntry extends RunSummary {
  /** 该工作流内 1-based 序号，最旧的为 1。 */
  runNumber: number;
  /** A short, human-readable digest of the entry material this run started from. */
  entrySummary: string;
  /** How many nodes in this run are parked on a checkpoint right now. */
  pendingApprovals: number;
  /** Operator bookmark (Issue #52) so the history list's ⭐ survives a reload. */
  favorite?: boolean;
  /** When the run was locked (Issue #52), or null. Locked runs refuse DELETE (409). */
  lockedAt?: string | null;
  /**
   * 本 run 请求过技能优化的次数（口径：`skill_run_insights` 中该 run 带的触发请求数，
   * 不是已生效提案数）。缺省/0 表示本 run 没有触发过优化。
   */
  evolutionTriggers?: number;
}

export interface ListRunsResponse {
  runs: RunHistoryEntry[];
  /** Opaque cursor for the next page; absent when this is the last page. */
  nextCursor?: string;
}

/** One node waiting for a human decision, for the top bar's badge and focus jump. */
export interface PendingApproval {
  runId: string;
  nodeId: string;
  attempt: number;
  /** Per-item identity (Issue #52 stage B); absent for a whole-step checkpoint. */
  itemKey?: string;
  /** The artifact node whose card the operator should be looking at. */
  artifactNodeId: string;
  /**
   * Discriminates a workflow approval from a human intervention checkpoint. Absent means
   * the ordinary artifact checkpoint. Browser kinds (`'browser_login'`, `'local_network_access'`,
   * `'sensitive_action'`, `'account_selection'`, `'challenge'`) open their dedicated drawers/dialogs;
   * step-level kinds (`'stalled'`, `'operator_takeover'`) belong to the step-control protocol.
   */
  checkpointKind?: PendingCheckpointKind;
  /** Unique id of the pending browser checkpoint, used to route a decision back to it. */
  checkpointId?: string;
  /** Everything the login drawer needs; present only when `checkpointKind === 'browser_login'`. */
  browserSessionId?: string;
  profileKey?: string;
  reason?: string;
  loginUrl?: string;
  currentUrl?: string;
  /** Human-friendly name of the step the checkpoint belongs to. */
  stepLabel?: string;
  /** The profile's display name, so the operator knows which account to log into. */
  profileDisplayName?: string;
  /** Operator-facing hint for the browser intervention, in plain Chinese. */
  hint?: string;
  /** Registrable site domain the browser checkpoint concerns, when known. */
  siteDomain?: string;
  /** Exact origin requested by a `local_network_access` checkpoint. */
  origin?: string;
  /** Host requested by a `local_network_access` checkpoint. */
  host?: string;
  /** Port requested by a `local_network_access` checkpoint. */
  port?: number;
  /** Protocol requested by a `local_network_access` checkpoint (`http:` / `https:`). */
  protocol?: string;
  /** Action summary for a `sensitive_action` checkpoint. */
  action?: string;
  /** Target site for a `sensitive_action` checkpoint. */
  targetSite?: string;
  /** Operator-facing intent for a `sensitive_action` checkpoint. */
  intent?: string;
  /** Element label / selector summary for a `sensitive_action` checkpoint. */
  elementSummary?: string;
  /** Real account candidates for an `account_selection` checkpoint, metadata only. */
  candidates?: AccountSelectionCandidate[];
  /**
   * Issue #107 Wave 0: desensitised auth-wall evidence for a `browser_login`/`challenge`
   * checkpoint. Additive; only present when the checkpoint carried evidence, and always the
   * output of `sanitizeAuthWallEvidence`.
   */
  authWallEvidence?: AuthWallEvidence;
  /** How long the backend will wait for a human login before releasing the container, in seconds. */
  waitTimeoutSec?: number;
  /** ISO timestamp of when that wait window closes, for a precise countdown. */
  deadlineAt?: string;
  /** `true` when the online wait elapsed and the container was released (path B). */
  suspended?: boolean;
}

export interface ListPendingApprovalsResponse {
  approvals: PendingApproval[];
}

export interface AbortRunResponse {
  ok: boolean;
  /**
   * The status the run holds *after* the request.
   *
   * Present when the abort was a no-op because the run had already ended: the caller asked
   * to stop something that was already stopped, which is a success, but the run keeps the
   * status it earned. Without it the client would flip its own badge to `aborted` and
   * disagree with the server until the next poll.
   */
  status?: 'queued' | 'running' | 'waiting_approval' | 'succeeded' | 'failed' | 'aborted';
}

/** One deliverable, for the summary overlay and the ZIP assembly. */
export interface DeliverableEntry {
  artifactId: string;
  nodeId: string;
  name: string;
  url: string;
  mimeType: string;
  sizeBytes: number;
}

export interface ListDeliverablesResponse {
  deliverables: DeliverableEntry[];
}

/**
 * A manual artifact version.
 *
 * Metadata only — never bytes. The browser uploads through the signed target first and
 * then names the resulting storage URI here, so the control plane never buffers an image or
 * a text body inside a JSON request.
 */
export interface SaveArtifactVersionRequest {
  storageUri: string;
  type: MediaKind;
  summary: string;
  sizeBytes: number;
  mimeType: string;
}

export interface SaveArtifactVersionResponse {
  artifact: ArtifactEnvelope;
}

/** A skill's real body, for the second-level drawer and for public-skill prefill. */
export interface SkillDetailResponse {
  uri: string;
  name: string;
  /** The `SKILL.md` body without its frontmatter. */
  body: string;
  frontmatter: Record<string, unknown>;
  allowedTools: string[];
}

/**
 * Issue #95: 交互卡片的对外视图。`id/status/时间戳/归属字段` 均由服务端在持久化时派生，
 * 模型工具入参只给 `InteractionCardV1` 的字段。
 */
export interface InteractionCardView {
  id: string;
  graphId: string;
  scope: InteractionCardScope;
  kind: InteractionCardKind;
  version: number;
  status: InteractionCardStatus;
  /** 已通过出口二次校验的卡片载荷；校验失败的旧卡不下发（只回温和提示文本，前端永不白屏）。 */
  card?: InteractionCardV1;
  response?: InteractionAnswerV1 | null;
  answerSummary?: string | null;
  nodeId?: string | null;
  taskId?: string | null;
  runId?: string | null;
  /** 最近一次动作失败的人话原因（绝不含原始 JSON/堆栈/密钥）。 */
  errorMessage?: string | null;
  /**
   * P2-9: `chat` 续跑消费标记（`answered && !consumedAt` 时前端应自动重试续跑，Spec §3.3(b)/§3.6）。
   * `null` 表示尚未消费；终态卡非 chat 场景缺省。
   */
  consumedAt?: number | null;
  /** P2-9: `submitting` 提交租约时间戳；前端据此展示「提交中」或判定陈旧可重试（>60s）。 */
  submittingAt?: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface InteractionCardsResponse {
  cards: InteractionCardView[];
}

export interface RespondInteractionCardRequest {
  /** 规范化作答；与 `skip` 二选一。 */
  answer?: InteractionAnswerV1;
  /** 统一跳过：对任意卡合法，落 `status='skipped'`。 */
  skip?: boolean;
}

export interface RespondInteractionCardResponse {
  ok: true;
  /** 重复提交相同答案时为 true（幂等重放）。 */
  replayed?: boolean;
  card: InteractionCardView;
  continuation?:
    | { kind: 'chat_resume'; interactionId: string }
    | { kind: 'step_edit_resume'; taskId: string };
  result?: {
    revision?: number;
    proposalId?: string;
    runId?: string;
    /** `apply_and_rerun` 时重跑启动失败的人话原因（草稿已应用，不回滚）。 */
    rerunError?: { message: string };
    /** Issue #147 P1-4: 应用联动摘要（旧自动优化过期 / 试跑取消 / 冻结解除），透传自 apply。 */
    applySummary?: SkillVariantApplySummary;
  };
}

/**
 * Issue #95: `POST /api/step-edit-tasks` 的请求体契约。
 * `diagnose` 与 `instruction` 可互斥：诊断任务无需用户输入 instruction，服务端生成固定中文指令。
 *
 * P2-8: WP2 应让 `apps/selfhost-server/src/step-edit-routes.ts` 改为
 * `import type { CreateStepEditTaskBody } from '@secondloop/core'`，消除本地同名接口双源漂移。
 */
export interface CreateStepEditTaskBody {
  graphId: string;
  nodeId: string;
  instruction?: string;
  baseRevision: number;
  syncDownstream?: boolean;
  autoApply?: boolean;
  /** Issue #95: 失败诊断入口——携带触发诊断的失败 runId。 */
  diagnose?: { runId: string };
}

/** 兼容别名（协调任务书中以 `CreateStepEditBody` 指代同一请求体契约）。 */
export type CreateStepEditBody = CreateStepEditTaskBody;
