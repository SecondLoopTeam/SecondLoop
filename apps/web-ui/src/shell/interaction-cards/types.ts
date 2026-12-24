import type {
  InteractionAnswerV1,
  InteractionCardStatus,
  InteractionCardView,
} from '@secondloop/core';

/**
 * Issue #95 WP4 · 交互卡片的渲染状态（props 契约的一部分，WP5 复用，勿随意改）。
 *
 * 与 core `InteractionCardStatus` 的完整状态机对齐，但组件只区分四类视觉：
 * - `pending`   待答（可交互）
 * - `submitting` 提交中（禁用交互，显示「提交中…」）
 * - `answered` / `applied` 已选归档（紧凑单行，可展开回看）
 * - `skipped` / `superseded` / `expired` 已跳过态（温和淡化紧凑条，可展开回看原题）
 */
export type InteractionCardDisplayStatus = Extract<
  InteractionCardStatus,
  'pending' | 'submitting' | 'answered' | 'applied' | 'skipped' | 'superseded' | 'expired'
>;

/**
 * WP4 冻结的组件 props 契约。
 *
 * - `card` 为服务端视图（`id/status/归属` 已派生）；渲染前组件会用 core `validateInteractionCard`
 *   对 `card.card` 载荷做二次校验，不合法则降级为温和纯文本提示，绝不白屏/渲染破损卡片。
 * - `status` 由调用方持有（提交中/已答/已跳过等乐观态），优先级高于 `card.status`。
 * - `response` / `answerSummary` 用于归档态回看与摘要展示。
 * - `error` 为服务端返回的**人话**错误（绝不透传原始 JSON/堆栈）。
 * - `busy` 是父级额外禁用的瞬时信号（如 `status` 尚未切到 `submitting` 时的异步动作）。
 *   组件在 `status === 'submitting' || busy === true` 时都禁用交互并显示「提交中…」；
 *   若仅想禁用而不显示提交中，请仍传 `status` 控制视觉。
 * - `onRespond` 只回传通过本地校验的规范化作答；`onSkip` 走统一跳过入口。
 * - 归档态没有「恢复上一版」动作槽位（Issue #95 §4.7 由 WP5 在卡外/浮条提供）。
 */
export interface InteractionCardProps {
  card: InteractionCardView;
  status: InteractionCardDisplayStatus;
  response?: InteractionAnswerV1 | null;
  answerSummary?: string | null;
  error?: string | null;
  busy?: boolean;
  onRespond(answer: InteractionAnswerV1): void | Promise<void>;
  onSkip(): void | Promise<void>;
}
