import type { RunStepModelSnapshot, StepModelSnapshot } from '@secondloop/core';

/**
 * Format one run step's frozen model usage for run details and history lists.
 *
 * Only the whitelisted display fields (`providerName`, `displayName`, `reasoningEffort`)
 * are read — never a spread of the snapshot — so a credential-like field can never leak
 * even if an older server or a test fixture put one on the object.
 */

const REASONING_LABEL: Record<string, string> = {
  default: '默认',
  off: '关闭',
  low: '低',
  medium: '中',
  high: '高',
};

function reasoningSuffix(effort: string | undefined): string {
  if (effort === undefined || effort.trim() === '') return '';
  const label = REASONING_LABEL[effort] ?? effort;
  return `（${label}）`;
}

/** One slot's `<渠道名> · <模型显示名>（思考档）`. */
export function formatStepModelSlot(slot: StepModelSnapshot | undefined | null): string | undefined {
  if (slot == null) return undefined;
  const provider = typeof slot.providerName === 'string' ? slot.providerName.trim() : '';
  const model = typeof slot.displayName === 'string' ? slot.displayName.trim() : '';
  if (provider === '' && model === '') return undefined;
  const identity = [provider, model].filter((part) => part !== '').join(' · ');
  const effort = typeof slot.reasoningEffort === 'string' ? slot.reasoningEffort : undefined;
  return `${identity}${reasoningSuffix(effort)}`;
}

/** `本次使用：<llm> · 生图模型：<image>` or `本次使用：—` for pre-snapshot runs. */
export function formatStepModelUsage(snapshot: RunStepModelSnapshot | null | undefined): string {
  const llm = formatStepModelSlot(snapshot?.llm);
  const image = formatStepModelSlot(snapshot?.image);
  const parts: string[] = [];
  if (llm !== undefined) parts.push(llm);
  if (image !== undefined) parts.push(`生图模型：${image}`);
  if (parts.length === 0) return '本次使用：—';
  return `本次使用：${parts.join(' · ')}`;
}
