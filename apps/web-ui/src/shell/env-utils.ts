import type {
  EnvironmentUpdatedBy,
  EnvironmentVariableMeta,
} from '@secondloop/core';
import { ApiRequestError } from '@secondloop/ui-canvas';

/** `YYYY-MM-DD HH:mm:ss` for a tooltip where relative time would be ambiguous. */
export function formatFullTime(iso: string): string {
  const at = Date.parse(iso);
  if (Number.isNaN(at)) return iso;
  return new Date(at).toLocaleString('zh-CN', { hour12: false });
}

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

/** Calendar-day difference (local time) between `at` and `now`. */
function dayOffset(at: Date, now: Date): number {
  const startAt = new Date(at.getFullYear(), at.getMonth(), at.getDate()).getTime();
  const startNow = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  return Math.round((startNow - startAt) / 86_400_000);
}

/**
 * Human-friendly Chinese relative time matching the design copy ("2 分钟前", "昨天 14:20",
 * "3 天前"). Older rows fall back to a concrete date instead of an unbounded "N 天前".
 */
export function formatRelativeTime(iso: string, now: number = Date.now()): string {
  const atMs = Date.parse(iso);
  if (Number.isNaN(atMs)) return iso;
  const at = new Date(atMs);
  const current = new Date(now);
  const diffMs = now - atMs;
  if (diffMs < 60_000) return '刚刚';
  const offset = dayOffset(at, current);
  if (offset === 0) {
    const minutes = Math.floor(diffMs / 60_000);
    if (minutes < 60) return `${String(minutes)} 分钟前`;
    return `${String(Math.floor(minutes / 60))} 小时前`;
  }
  if (offset === 1) {
    return `昨天 ${pad2(at.getHours())}:${pad2(at.getMinutes())}`;
  }
  if (offset > 1 && offset < 7) {
    return `${String(offset)} 天前`;
  }
  return `${String(at.getFullYear())}-${pad2(at.getMonth() + 1)}-${pad2(at.getDate())} ${pad2(
    at.getHours(),
  )}:${pad2(at.getMinutes())}`;
}

/** The explicit source marker required by the #33 boundary. */
export function scopeSourceLabel(scope: EnvironmentVariableMeta['scope']): string {
  if (scope === 'personal') return '来自个人';
  if (scope === 'team') return '来自团队';
  return '来自全局';
}

/** Resolve a workflow id to its human name when the variable carries the reference list. */
export function resolveWorkflowName(
  variable: EnvironmentVariableMeta | undefined,
  workflowId: string | undefined,
): string | undefined {
  if (workflowId === undefined || workflowId === '') return undefined;
  const matched = variable?.referencedWorkflows?.find((workflow) => workflow.id === workflowId);
  return matched?.name ?? workflowId;
}

/** Visible label for the modifier of a variable / history entry. */
export function sourceActorLabel(
  source: EnvironmentUpdatedBy,
  variable?: EnvironmentVariableMeta,
): string {
  if (source.type !== 'agent') return '用户';
  const workflow = resolveWorkflowName(variable, source.workflowId);
  return workflow === undefined ? 'Agent' : `Agent · ${workflow}`;
}

/** A gentle, actionable sentence for any environment-route failure. */
export function describeEnvError(error: unknown): string {
  if (error instanceof ApiRequestError) {
    if (error.status === 409) {
      return '该环境变量已被其他操作修改，请刷新后重试';
    }
    if (error.status === 403) {
      return '没有权限执行此操作，请确认登录身份后重试';
    }
    if (error.status === 404) {
      return '环境变量不存在，可能已被删除，请刷新后重试';
    }
    if (error.status === 400 || error.status === 413) {
      return error.message === '' ? '提交内容不合法，请检查后重试' : error.message;
    }
    if (error.status === 401) {
      return '登录身份已失效，请重新进入设置中心后重试';
    }
    if (error.status === 429) {
      return '操作过于频繁，请稍后重试';
    }
    if (error.status >= 500) {
      return '服务暂时不可用，请稍后重试';
    }
    return error.message === '' ? '操作失败，请重试' : error.message;
  }
  if (error instanceof Error && error.message !== '') {
    return error.message;
  }
  return '操作失败，请重试';
}
