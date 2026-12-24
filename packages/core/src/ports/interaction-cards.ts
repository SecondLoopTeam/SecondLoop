/**
 * Issue #95 WP0: 内置标准交互卡片的持久化端口（纯接口，无实现）。
 *
 * 只为把「服务端如何创建/领取/结算一张卡」的契约钉死在 core，供：
 * - selfhost 适配器（WP1/WP2）用 Postgres（`agent_interaction_cards`）落地；
 * - 未来商业云版（#94）替换为无状态跨副本实现时平滑演进。
 *
 * 与 `ports/step-edit.ts` 同风格：只放接口，绝不依赖 DB/Node/外部包（core-purity 强制）。
 */

import type {
  InteractionAnswerV1,
  InteractionCardKind,
  InteractionCardScope,
  InteractionCardStatus,
  InteractionCardV1,
} from '../contracts/interaction-cards.js';

/** 一张已落库的交互卡片（`agent_interaction_cards` 的投影）。 */
export interface InteractionCardRecord {
  id: string;
  workspaceId: string;
  graphId: string;
  scope: InteractionCardScope;
  kind: InteractionCardKind;
  version: number;
  status: InteractionCardStatus;
  conversationKey: string;
  nodeId: string | null;
  taskId: string | null;
  runId: string | null;
  toolCallId: string | null;
  /** 已通过 `validateInteractionCard` 的清洗后卡片（不含任何 server 字段）。 */
  payload: InteractionCardV1;
  response: InteractionAnswerV1 | null;
  answerSummary: string | null;
  proposalId: string | null;
  appliedRevision: number | null;
  rerunId: string | null;
  /** 最近一次动作失败的人话原因（绝不存原始 JSON/堆栈/密钥）。 */
  errorMessage: string | null;
  /** `submitting` 租约时间戳；超过 60s 视为陈旧可回退。 */
  submittingAt: number | null;
  /** `chat`：续跑请求已消费该作答的标记（防重复续跑）。 */
  consumedAt: number | null;
  createdAt: number;
  updatedAt: number;
  expiresAt: number | null;
}

/** 创建一张新 `pending` 卡所需的最小信息（事务内会先 supersede 同 key 的旧 pending 卡）。 */
export interface CreatePendingInteractionCardParams {
  workspaceId: string;
  /** 空画布对话为 `''`。 */
  graphId?: string;
  scope: InteractionCardScope;
  /** `chat`：graphId（空画布用 `'draft'`）；`step_edit`：task_id。 */
  conversationKey: string;
  nodeId?: string | null;
  taskId?: string | null;
  runId?: string | null;
  toolCallId?: string | null;
  payload: InteractionCardV1;
}

/** 结算（作答/应用/跳过）时可一并写入的窄字段包。 */
export interface InteractionCardSettlePatch {
  response?: InteractionAnswerV1 | null;
  answerSummary?: string | null;
  proposalId?: string | null;
  appliedRevision?: number | null;
  rerunId?: string | null;
  errorMessage?: string | null;
}

export interface ListInteractionCardsQuery {
  workspaceId: string;
  graphId?: string;
  scope?: InteractionCardScope;
  conversationKey?: string;
  taskId?: string;
  /** 默认只返回 `pending/submitting/answered` 且未过期的卡；`'all'` 可含终态。 */
  status?: InteractionCardStatus | 'active' | 'all';
  limit?: number;
}

/**
 * 交互卡片持久化端口。
 *
 * CAS 语义：`claimForSubmit` 只在 `pending` 时迁移到 `submitting` 并返回记录，否则 `null`；
 * 结算类方法只在 `submitting`（或调用方指定的前置状态）时生效，避免并发双击重复结算。
 */
export interface InteractionCardStore {
  /** 事务内先把同 `(workspace, graph, scope, conversationKey, nodeId)` 的旧 `pending/submitting` 卡置 `superseded`，再插入新卡。 */
  createPending(params: CreatePendingInteractionCardParams): Promise<InteractionCardRecord>;
  load(workspaceId: string, id: string): Promise<InteractionCardRecord | null>;
  /** 某对话当前唯一活卡（`pending/submitting`），无则 null。 */
  findLiveForConversation(
    workspaceId: string,
    graphId: string,
    scope: InteractionCardScope,
    conversationKey: string,
    nodeId?: string | null,
  ): Promise<InteractionCardRecord | null>;
  list(query: ListInteractionCardsQuery): Promise<InteractionCardRecord[]>;
  /** `pending → submitting`（写 `submitting_at`），返回领取到的记录或 null。 */
  claimForSubmit(id: string, nowMs: number): Promise<InteractionCardRecord | null>;
  /** `submitting → answered`，写入规范化作答与摘要。 */
  settleAnswer(id: string, patch: InteractionCardSettlePatch, nowMs: number): Promise<InteractionCardRecord | null>;
  /** `submitting → applied`（`skill_diff_confirm` 应用成功），写入 `proposal_id/applied_revision/rerun_id`。 */
  markApplied(id: string, patch: InteractionCardSettlePatch, nowMs: number): Promise<InteractionCardRecord | null>;
  /** `pending|submitting → skipped`。 */
  skip(id: string, nowMs: number): Promise<InteractionCardRecord | null>;
  /** `submitting → pending`（动作失败回退，写人话 `error_message`）。 */
  revertToPending(id: string, errorMessage: string, nowMs: number): Promise<InteractionCardRecord | null>;
  /** 自由文本打断 / 新卡替旧：同 key 的 `pending/submitting` 卡置 `superseded`，返回受影响数。 */
  supersedePendingForConversation(
    workspaceId: string,
    graphId: string,
    scope: InteractionCardScope,
    conversationKey: string,
    nowMs: number,
  ): Promise<number>;
  /** 任务终结时把该 `task_id` 的 `pending/submitting` 卡置 `expired`，返回受影响数。 */
  expireCardsForTask(taskId: string, nowMs: number): Promise<number>;
  /** 删除超过终态 TTL 的卡，返回删除行数。 */
  prune(nowMs: number): Promise<number>;
}

/** 文档对齐别名（与其它端口的 `I*` 别名一致）。 */
export type IInteractionCardStore = InteractionCardStore;
