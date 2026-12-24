import type {
  ScriptsPatch,
  StepEditDiagnosisPlan,
  StepEditDraftSummary,
  StepEditEvent,
  StepEditStreamEvent,
  StepEditTask,
  StepEditTaskStatus,
} from '../contracts/step-edit.js';
import type { GraphMutation } from '../contracts/mutation.js';

/**
 * Agent 单步修改（Issue #82）的核心端口。
 *
 * 只放接口、不写实现：selfhost 适配器（WP1）用 Postgres（`step_edit_tasks` /
 * `step_edit_events`）落地；未来商业云版（#81）替换实现即可平滑演进，不影响 core 上层。
 * 与 #35 的 `BuildJobPort` / `BuildEventPort` 形状对齐，但表与实现彻底隔离，绝不复用其表。
 */

/** 创建一条单步修改任务所需的最小信息。 */
export interface CreateStepEditTaskParams {
  workspaceId: string;
  graphId: string;
  nodeId: string;
  /** 用户原始修改指令。 */
  instruction: string;
  /** 生成时对照的草稿 revision。 */
  baseRevision: number;
  /** Issue #83 1B: subtree linkage edit rooted at `nodeId` (default false = #82 single node). */
  syncDownstream?: boolean;
  /** Issue #83 1B: auto-apply a clean proposal as one undo batch (default false = #82 preview). */
  autoApply?: boolean;
  /** Issue #95: 'manual' (default) or 'failure_diagnosis'. */
  triggerKind?: 'manual' | 'failure_diagnosis';
  /** Issue #95: failure-diagnosis source run. */
  sourceRunId?: string | null;
  /** Issue #95: failure-diagnosis source attempt. */
  sourceAttempt?: number | null;
}

/**
 * 状态迁移时可一并 patch 的窄字段包。
 *
 * 收成一个包而不是每字段一个方法，让 store 能把「改状态 + 改轮次/草案/错误码/TTL」在
 * 一次原子写入里完成。
 */
export interface StepEditTaskPatch {
  round?: number;
  instruction?: string;
  /**
   * Issue #83 1B: on a CAS conflict the recoverable task records the current draft revision so
   * a later continue/retry regenerates against the latest canvas instead of the stale one.
   */
  baseRevision?: number;
  lastValidDraft?: GraphMutation[] | null;
  lastValidScriptsPatches?: ScriptsPatch[] | null;
  prevDraftSummary?: StepEditDraftSummary | null;
  /** Issue #95: triage verdict snapshot for failure-diagnosis tasks (`{ rootCause, summary, directions }`). */
  diagnosisPlan?: StepEditDiagnosisPlan | null;
  errorCode?: string | null;
  /** 终态 TTL（墙钟毫秒）；`null` 清除 TTL（任务仍活动）。 */
  expiresAt?: number | null;
}

/**
 * 单步修改任务的持久化端口。
 *
 * `claimForContinue` / `claimForRetry` 是带 CAS 语义的领取：只有在当前状态允许时才原子
 * 迁移到 running 并返回更新后的任务，否则返回 `null`（并发/状态不符时不误触发）。
 */
export interface StepEditTaskStore {
  create(params: CreateStepEditTaskParams): Promise<StepEditTask>;
  load(taskId: string): Promise<StepEditTask | null>;
  /** 该步骤当前的活动任务（单活语义，供入口幂等聚焦与徽章恢复）。按 workspace 隔离（#81 边界）。 */
  loadActiveByNode(workspaceId: string, graphId: string, nodeId: string): Promise<StepEditTask | null>;
  /**
   * 该图中所有活动任务（刷新恢复、徽章、迷你胶囊真源）。按 workspace 隔离（#81 边界）。
   * `includeApplied` 仅供抽屉重建已应用修复态时使用（徽章/胶囊查询不开启）。
   */
  listActiveByGraph(
    workspaceId: string,
    graphId: string,
    options?: { includeApplied?: boolean },
  ): Promise<StepEditTask[]>;
  /** `ready` / `paused_repair → running`：携新一轮指令原子领取（ready 时累加），返回更新后的任务或 `null`。 */
  claimForContinue(taskId: string, instruction?: string): Promise<StepEditTask | null>;
  /** `stopped/failed/paused_repair → running/queued`：原样或改指令重试，返回更新后的任务或 `null`。 */
  claimForRetry(taskId: string, instruction?: string): Promise<StepEditTask | null>;
  updateStatus(taskId: string, status: StepEditTaskStatus, patch?: StepEditTaskPatch): Promise<void>;
  /** 标记停止；进程内 runner 把它翻成真正的 `AbortController.abort()`。 */
  requestStop(taskId: string): Promise<void>;
  /** 删除超过 TTL 的终态任务；返回删除行数。 */
  prune(nowMs: number): Promise<number>;
}

/**
 * 单步修改任务的追加式、带序事件总线（对齐 #35 `BuildEventPort` 的形状）。
 *
 * `append` 分配 `seq` 并返回；`replayAfterSeq` 支撑 `afterSeq` 断点续看去重；`subscribe`
 * 在进程内把实时事件扇出给 SSE。实现与 #35 共享总线代码，但事件存独立的 `step_edit_events` 表。
 */
export interface AgentTaskEventBus {
  append(taskId: string, event: StepEditEvent): Promise<number>;
  replayAfterSeq(taskId: string, afterSeq: number): Promise<StepEditStreamEvent[]>;
  subscribe(taskId: string, onEvent: (event: StepEditStreamEvent) => void): () => void;
}

/** 文档对齐别名（与其它端口的 `I*` 别名一致）。 */
export type IStepEditTaskStore = StepEditTaskStore;
export type IAgentTaskEventBus = AgentTaskEventBus;
