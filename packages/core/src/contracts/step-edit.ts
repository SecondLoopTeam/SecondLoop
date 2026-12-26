import type { GraphDiff, GraphMutation } from './mutation.js';
import type { FieldChange } from '../graph/step-field-diff.js';

/**
 * Issue #83 2A: a filename-scoped patch of one step's companion scripts.
 *
 * Scripts travel as a whole map on the graph, which risks deleting a file the caller forgot
 * to echo back. A patch names only the files to create/overwrite and delete; the server merges
 * it onto the node's current variant map, so an unmentioned file is preserved.
 */
export interface ScriptsPatch {
  /** The step node whose variant scripts are being patched. */
  nodeId: string;
  /** Files to create or overwrite, keyed by filename. */
  upsert?: Record<string, string>;
  /** Filenames to remove explicitly. */
  delete?: string[];
}

/**
 * Agent 单步修改（Issue #82）的纯类型契约。
 *
 * 与 Issue #35 的 `build.ts` 同构：一次单步修改是一个请求无关、可持久化、可断点续看
 * 的后台任务，拥有自己的阶段/事件流/任务状态机。这里只有类型，没有任何 DB 依赖 ——
 * 实现（持久化、事件总线、runner）属于 selfhost 适配器（WP1），未来的商业云版（#81）
 * 替换实现即可平滑演进。
 *
 * 与 `build.ts` 的关键差异（都是 Issue #82 的产品语义，不是随手加的字段）：
 * - 终态包含 `applied`：应用成功后释放活动槽，防止刷新复活旧预览；
 * - `draft_ready.mutations` 允许为空数组（= 无实质改动），前端据此展示温和信息卡而非空预览；
 * - `ability_loaded` 额外带 `stepCount` / `neighborCount`，因为单步修改读取的是「当前步骤
 *   + 相邻节点」这一小范围上下文，而不是整张图。
 */

/**
 * 单步修改任务的整体阶段（只反映真实后端事件，绝不伪造百分比/ETA）。
 *
 * 除了进行中的阶段，`failed` / `stopped` / `paused_repair` 也是真实存在的阶段：终态事件必须
 * 带上准确阶段，而不是统统一律发 `ready`，否则前端的阶段条会把「已失败/已停止/已暂停」渲染成
 * 「已就绪」，误导操作者。
 */
export type StepEditPhase =
  | 'loading_capabilities'
  /** Issue #95: 失败诊断分诊中（复用 stage/reasoning_delta，绝不伪造百分比）。 */
  | 'diagnosing'
  | 'drafting'
  | 'validating'
  | 'repairing'
  | 'finalizing'
  | 'ready'
  /** Issue #95: 等待用户在方向卡上作答（无进程内 runner，可刷新恢复 / 可停止）。 */
  | 'awaiting_input'
  | 'failed'
  | 'stopped'
  | 'paused_repair';

/**
 * 单步修改事件种类，对齐 #35 `BuildEvent` 的取词，并补充 `model_notice`。
 *
 * `payload` 的具体形状见下方各 `StepEdit*Payload` 接口；`StepEditStreamEvent.payload`
 * 本身是 `unknown`，消费方按 `kind` 收窄。
 */
export type StepEditEventKind =
  | 'stage'
  | 'ability_loaded'
  | 'round_started'
  | 'reasoning_delta'
  | 'content_delta'
  | 'heartbeat'
  | 'draft_ready'
  | 'validation'
  | 'repair_round'
  | 'model_notice'
  | 'stopped'
  | 'failed'
  | 'paused'
  | 'applied'
  /** Issue #95: 服务端落库一张待答卡、任务进入 awaiting_input。 */
  | 'interaction_requested'
  /** Issue #95: 用户已作答、任务恢复 running。 */
  | 'interaction_answered'
  | 'settled';

/** `stage`：一个粗阶段开始/结束/出错，`durationMs` 只在结束时诚实上报。 */
export interface StepEditStagePayload {
  status: 'started' | 'done' | 'error';
  detail?: string;
  durationMs?: number;
}

/** `ability_loaded`：读取上下文与可用能力完成后，上报真实计数与耗时。 */
export interface StepEditAbilityLoadedPayload {
  /** 当前步骤本身（恒为 1，显式留出字段方便前端统一渲染 `当前步骤 + N 个相邻节点`）。 */
  stepCount: number;
  /** 相邻节点（上下游直接相连的步骤/产物）数量。 */
  neighborCount: number;
  skillCount: number;
  accountCount: number;
  durationMs: number;
}

export interface StepEditRoundStartedPayload {
  round: number;
}

/** `reasoning_delta`：模型真实流出的思考文本（不输出思考的模型不发此事件）。 */
export interface StepEditReasoningDeltaPayload {
  text: string;
}

/** `content_delta`：模型真实流出的正文增量（以字符数计，供心跳累计）。 */
export interface StepEditContentDeltaPayload {
  chars: number;
}

/** `heartbeat`：真实接收活性心跳，供非思考模型诚实回退展示（严禁百分比/ETA）。 */
export interface StepEditHeartbeatPayload {
  elapsedMs: number;
  contentChars: number;
  reasoningChars: number;
  idleMs: number;
}

/**
 * `draft_ready`：一个校验通过的方案就绪。
 *
 * `mutations` 允许为空数组，表示「无实质改动」——前端必须以温和信息卡展示 `summary` 并
 * 保留原输入，而不能误入空预览或报错态（Seam 4 断言）。
 */
export interface StepEditDraftReadyPayload {
  mutations: GraphMutation[];
  summary: string;
  /**
   * Issue #83 2A: filename-scoped companion script patches for this candidate. Optional and
   * only present when the model touched scripts, so every #82 payload shape stays valid.
   */
  scriptsPatches?: ScriptsPatch[];
}

/** Issue #83 2A: one static-gate failure, shaped for the drawer's plain-language reason. */
export interface StepEditScriptGateFailure {
  gate: string;
  script?: string;
  message: string;
}

export interface StepEditGateSummary {
  failures: StepEditScriptGateFailure[];
}

export interface StepEditValidationPayload {
  ok: boolean;
  issues: string[];
  /** 本轮为零基/一基轮次计数（runner 实际发出，供前端对齐轮次条）。 */
  round?: number;
  /** 本轮失败的具体原因（人话），通过时为 `undefined`。 */
  reason?: string;
  /** Issue #83 2A: structured script-gate failures when the failure came from the static gate. */
  gateSummary?: StepEditGateSummary;
}

export interface StepEditRepairRoundPayload {
  round: number;
  reason: string;
}

/** `model_notice`：模型侧的诚实提示（如思考能力回退、模型不可用改走默认）。 */
export interface StepEditModelNoticePayload {
  message: string;
  slot?: string;
  modelId?: string;
}

/** `stopped`：用户主动停止或服务端真中止。 */
export interface StepEditStoppedPayload {}

/** `failed`：执行失败，`code` 供前端分流文案，`message` 已是人话。 */
export interface StepEditFailedPayload {
  code?: string;
  message: string;
  /** Issue #83 2A: present when a script-gate failure ended the task as failed. */
  gateSummary?: StepEditGateSummary;
}

/** `paused`：自动修复超限或重复无进展而暂停（保留 `lastValidDraft`）。 */
export interface StepEditPausedPayload {
  round: number;
  /**
   * Why the task paused. `script_gate` / `revision_conflict` / `alignment_gate` are Issue #83
   * 2A/1B additions: all preserve the operator's original instruction and stay
   * retryable/continuable. `alignment_gate` means the deterministic field-alignment gate
   * rejected the proposal (a new field gap appeared, a target gap was not reduced, or an
   * existing `requiredFields` declaration was deleted).
   */
  reasonType: 'duplicate' | 'max_rounds' | 'script_gate' | 'revision_conflict' | 'alignment_gate';
  reason: string;
  /** Issue #83 2A: exact failures when `reasonType === 'script_gate'`. */
  gateSummary?: StepEditGateSummary;
}

/** Issue #83 1B: terminal event for an auto-applied linkage batch. */
export interface StepEditAppliedPayload {
  summary: string;
  mutations: GraphMutation[];
  scriptsPatches?: ScriptsPatch[];
  /** Applied graph diff, so the drawer can render before/after without another request. */
  diff?: GraphDiff;
  fieldChanges?: FieldChange[];
  revision?: number;
  /** Every node touched by the batch (mutations + script patches + auto-synced artifacts). */
  affectedNodeIds: string[];
  autoSynced?: Array<{ artifactId: string; fields: string[] }>;
  /** True when the whole batch landed as exactly one undo snapshot. */
  singleUndo: boolean;
  undoLabel?: string;
  modelNotices?: string[];
}

/** `interaction_requested`：落库一张待答卡（payload `{ cardId, kind }`）。 */
export interface StepEditInteractionRequestedPayload {
  cardId: string;
  kind: string;
}

/** `interaction_answered`：用户已作答（payload `{ cardId, summary }`）。 */
export interface StepEditInteractionAnsweredPayload {
  cardId: string;
  summary: string;
}

/** 失败诊断的分诊方向（`step_edit_tasks.diagnosis_plan.directions[]`）。 */
export interface StepEditDiagnosisDirection {
  id: string;
  label: string;
  /** 给修复 Agent 的可执行中文指令（≤300 字）。 */
  instruction: string;
}

/**
 * Issue #95: 失败诊断任务的分诊结论快照（`step_edit_tasks.diagnosis_plan`）。
 *
 * 卡片作答只存规范化的 `optionId`/`other`，Phase C 由所选 `optionId` 回查本表的
 * `direction.instruction`（或直接用 `other` 文本）。
 */
export interface StepEditDiagnosisPlan {
  rootCause: string;
  summary: string;
  directions: StepEditDiagnosisDirection[];
}

/** `POST /api/step-edit-tasks` 的失败诊断入参（可选；与 `instruction` 互斥）。 */
export interface StepEditDiagnosisRequest {
  /** 触发诊断的失败 run。 */
  runId: string;
}

/** `settled`：任务收尾（成功/失败/停止后的汇总），不会再追加事件。 */
export interface StepEditSettledPayload {
  durationMs?: number;
  repairRounds?: number;
  /** 收尾原因（如 `applied`），让前端区分「成功应用」与普通结束。 */
  reason?: string;
}

/**
 * 单步修改事件在 SSE 与 `step_edit_events` 中的传输形态。
 *
 * 单调 `seq`（每 `taskId` 递增）供 `afterSeq` 断点续看去重；`ts` 为墙钟毫秒；`taskId`
 * 是归属任务。扁平结构让消费方可以直接 `switch (event.kind)`，无需拆嵌套字段。
 */
export interface StepEditStreamEvent {
  seq: number;
  ts: number;
  taskId: string;
  kind: StepEditEventKind;
  phase: StepEditPhase;
  payload: unknown;
}

/**
 * 未编号的事件体：`AgentTaskEventBus.append` 拿它，由总线分配 `seq`/`ts`。
 *
 * 与 `build.ts` 里 `BuildEvent` 相对 `BuildStreamEvent` 的关系一致（刻意 `Omit` 而不是另起
 * 一份形状，避免两处漂移）。
 */
export type StepEditEvent = Omit<StepEditStreamEvent, 'seq' | 'ts' | 'taskId'>;

/**
 * 单步修改任务的持久化状态机。
 *
 * `queued → running(loading_capabilities → drafting → validating ⇄ repairing) → ready`；
 * `ready --continue--> running(round+1)`；任意活动态 `--stop--> stopping → stopped`；
 * 异常 `→ failed`；修复超限 `→ paused_repair`；应用成功 `→ applied`（终态，释放活动槽）；
 * 丢弃/过期 `→ abandoned / expired`。
 *
 * `applied` 是本 Issue 新增的终态：应用成功后任务不再可续看/复活，否则刷新会再次弹出旧预览。
 */
export type StepEditTaskStatus =
  | 'queued'
  | 'running'
  | 'ready'
  | 'stopping'
  | 'stopped'
  | 'failed'
  | 'paused_repair'
  /** Issue #95: 活动态（占单活槽，无进程内 runner），等待方向卡作答后可续跑。 */
  | 'awaiting_input'
  | 'applied'
  | 'abandoned'
  | 'expired';

/**
 * 上一轮草案的一句话摘要（`prev_draft_summary` 持久化）。
 *
 * 「继续微调」采用单轮重提示：携带 `prevDraftSummary` + 累计 `instruction` 重跑四阶段，
 * 而不是把整段对话历史塞进模型上下文（1A 拍板）。
 */
export interface StepEditDraftSummary {
  round: number;
  /** AI 上一次给出的一句话人话摘要。 */
  summary: string;
  /** 到上一轮为止累计的修改指令。 */
  instruction: string;
}

/** `POST /step-edit-tasks/:id/retry` / `continue` payload legend is above. */

/**
 * `POST /step-edit-tasks/:id/finalize` request (Issue #82, Issue #146 idempotency).
 *
 * `outcome='applied'` finalises a `ready` preview; repeating it on an already-`applied` task is
 * idempotent (200 with the current settled state) instead of a 409 conflict. `outcome='discard'`
 * abandons the task.
 */
export interface StepEditFinalizeRequest {
  outcome: 'applied' | 'discard';
}

/**
 * `POST /step-edit-tasks/:id/finalize` response (Issue #146).
 *
 * `applySummary` only carries the fields the finalize path can actually verify at hand-off. The
 * linkage counters (expired proposals / cancelled trials / unfreeze) happen at apply time inside
 * the runner and are NOT re-observable here, so they are deliberately omitted rather than faked as
 * `[]` / `false`.
 */
export interface StepEditFinalizeApplySummary {
  /** The active skill version after landing the applied variant (read from the live pointer). */
  newActiveVersionId: string;
}

export interface StepEditFinalizeResponse {
  ok: true;
  status: string;
  /** True when the request was a repeat of an already-`applied` finalize (idempotent 200). */
  alreadyApplied?: boolean;
  /** Only the verifiable fields from landing the applied variant — never synthesized counters. */
  applySummary?: StepEditFinalizeApplySummary;
}

/**
 * 一条单步修改任务（`step_edit_tasks` 的行）。
 *
 * `lastValidDraft` 存最近一次校验通过的候选 mutations（GraphMutation[]，空数组=空变更），
 * 供 `paused_repair`/`retry`/`continue` 复原；`prevDraftSummary` 供「继续微调」续写。
 * 时间戳均为墙钟毫秒。
 */
export interface StepEditTask {
  id: string;
  workspaceId: string;
  graphId: string;
  nodeId: string;
  status: StepEditTaskStatus;
  /**
   * Issue #95: 任务来源（默认 `'manual'`）。`failure_diagnosis` 为「按本次报错 AI 诊断并修复」
   * 创建的诊断任务。新增字段全部可选，保持 #82/#83 既有 `StepEditTask` 字面量向后兼容（P2-7）。
   */
  triggerKind?: 'manual' | 'failure_diagnosis';
  /** Issue #95: 失败诊断来源 run（`manual` 任务为 null）。 */
  sourceRunId?: string | null;
  /** Issue #95: 失败诊断来源 attempt（`manual` 任务为 null）。 */
  sourceAttempt?: number | null;
  /** Issue #95: 分诊结论快照（仅失败诊断任务在进入 awaiting_input 后写入，其余为 null）。 */
  diagnosisPlan?: StepEditDiagnosisPlan | null;
  /** 零基修复轮次计数。 */
  round: number;
  /** 生成时对照的草稿 revision，用于应用期 CAS 冲突检测（409）。 */
  baseRevision: number;
  instruction: string;
  /** Issue #83 1B: when true the runner edits the root + downstream subtree (server-computed). */
  syncDownstream: boolean;
  /** Issue #83 1B: when true a validated batch is applied automatically (single undo). */
  autoApply: boolean;
  lastValidDraft: GraphMutation[] | null;
  /** Issue #83 2A: filename-scoped script patches accompanying `lastValidDraft`. */
  lastValidScriptsPatches: ScriptsPatch[] | null;
  prevDraftSummary: StepEditDraftSummary | null;
  errorCode: string | null;
  /** 终态 TTL（墙钟毫秒）；活动态为 `null`。 */
  expiresAt: number | null;
  createdAt: number;
  updatedAt: number;
}
