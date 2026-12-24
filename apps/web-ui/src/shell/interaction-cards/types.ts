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
 * - `busy` 为外部（父级）正在处理的额外禁用信号。
 * - `onRespond` 只回传通过本地校验的规范化作答；`onSkip` 走统一跳过入口。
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
