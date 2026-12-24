import type {
  InteractionCardScope,
  InteractionCardStatus,
  InteractionCardView,
  InteractionCardsResponse,
  RespondInteractionCardRequest,
  RespondInteractionCardResponse,
  RestoreSkillEvolutionRequest,
  RestoreSkillEvolutionResponse,
} from '@secondloop/core';
import { SKILL_EVOLUTION_ROUTES } from '@secondloop/core';
import { operatorToken, parseFailure } from '../../api.js';

/**
 * Issue #95 WP4 · 交互卡片相关的全部新端点封装。
 *
 * 后端由 WP1（对话出卡/续跑）与 WP2（单步诊断/应用/恢复）实现；本文件只按 core 契约类型
 * 收口请求/响应，前端测试用 mock fetch 驱动，联调时无需改调用方。
 *
 * 与 `api.ts` 相同：所有 URL 均为相对路径（控制面同源提供），并带 operator Bearer token。
 */

const DEFAULT_BASE_PATH = '/api';

function authHeaders(json: boolean, token: string): HeadersInit {
  return {
    ...(json ? { 'content-type': 'application/json' } : {}),
    ...(token.length === 0 ? {} : { authorization: `Bearer ${token}` }),
  };
}

async function requestJson<T>(
  basePath: string,
  token: string,
  path: string,
  method: string,
  body?: unknown,
): Promise<T> {
  const response = await fetch(`${basePath}${path}`, {
    method,
    headers: authHeaders(body !== undefined, token),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!response.ok) throw await parseFailure(response);
  return (await response.json()) as T;
}

/** `GET /workbench/interaction-cards` 的查询参数（对应 Spec §3.5）。 */
export interface ListInteractionCardsParams {
  graphId?: string;
  conversationKey?: string;
  scope?: InteractionCardScope;
  taskId?: string;
  /** 精确状态（如 `pending`），或 `status=all` 含终态。 */
  status?: InteractionCardStatus | 'all';
  limit?: number;
}

/**
 * 列出某对话/任务下的交互卡片。挂载恢复对话流待答卡用
 * `{ graphId, scope: 'chat', status: 'pending' }`；单步抽屉恢复用 `{ taskId }`。
 */
export async function listInteractionCards(
  params: ListInteractionCardsParams,
  basePath = DEFAULT_BASE_PATH,
  token = operatorToken(),
): Promise<InteractionCardView[]> {
  const query = new URLSearchParams();
  if (params.graphId !== undefined) query.set('graphId', params.graphId);
  if (params.conversationKey !== undefined) query.set('conversationKey', params.conversationKey);
  if (params.scope !== undefined) query.set('scope', params.scope);
  if (params.taskId !== undefined) query.set('taskId', params.taskId);
  if (params.status !== undefined) query.set('status', params.status);
  if (params.limit !== undefined) query.set('limit', String(params.limit));
  const suffix = query.toString();
  const body = await requestJson<InteractionCardsResponse>(
    basePath,
    token,
    `/workbench/interaction-cards${suffix === '' ? '' : `?${suffix}`}`,
    'GET',
  );
  return body.cards;
}

/**
 * 提交一张卡片的作答（或统一跳过）。
 *
 * 成功后返回归档视图 + 续跑提示；`replayed` 表示幂等重放（客户端不必重复续跑），
 * 重复提交不同答案 / 已结算的卡会以 409 抛出，由调用方给温和提示。
 */
export function respondInteractionCard(
  cardId: string,
  request: RespondInteractionCardRequest,
  basePath = DEFAULT_BASE_PATH,
  token = operatorToken(),
): Promise<RespondInteractionCardResponse> {
  return requestJson<RespondInteractionCardResponse>(
    basePath,
    token,
    `/workbench/interaction-cards/${encodeURIComponent(cardId)}/respond`,
    'POST',
    request,
  );
}

/** `POST /step-edit-tasks` 的失败诊断入口请求体（携带触发诊断的失败 runId）。 */
export interface DiagnoseStepFailureParams {
  graphId: string;
  nodeId: string;
  baseRevision: number;
  runId: string;
}

/**
 * 「按本次报错 AI 诊断并修复」入口：创建一次失败诊断的单步任务。
 * 与手工修改走同一 `POST /step-edit-tasks`，仅多带 `diagnose.runId`（Spec §3.5）。
 */
export function diagnoseStepFailure(
  params: DiagnoseStepFailureParams,
  basePath = DEFAULT_BASE_PATH,
  token = operatorToken(),
): Promise<{ taskId: string }> {
  return requestJson<{ taskId: string }>(basePath, token, '/step-edit-tasks', 'POST', {
    graphId: params.graphId,
    nodeId: params.nodeId,
    baseRevision: params.baseRevision,
    diagnose: { runId: params.runId },
  });
}

/**
 * 「恢复上一版」：应用 `skill_diff_confirm` 后回滚到本次修复前的单节点版本。
 * 复用既有 `POST /workbench/evolution/restore`（单节点原子恢复，不影响其他节点）。
 */
export function restorePreviousSkill(
  request: RestoreSkillEvolutionRequest,
  basePath = DEFAULT_BASE_PATH,
  token = operatorToken(),
): Promise<RestoreSkillEvolutionResponse> {
  return requestJson<RestoreSkillEvolutionResponse>(
    basePath,
    token,
    SKILL_EVOLUTION_ROUTES.restore,
    'POST',
    request,
  );
}
