import type { SkillEvolutionProposalStatus, SkillEvolutionProposalView } from '@secondloop/core';

/**
 * The single source of truth for Skill evolution wording in the web shell (Issue #68 P2 ①).
 *
 * The card footer, the records drawer badges and the in-place toast all read from here so
 * 「已自动优化」 / 「待确认」 / 「优化失败」 cannot drift between surfaces.
 */
export type EvolutionDisplayStatus =
  | 'running'
  | 'applied'
  | 'pending'
  | 'failed'
  | 'rolled_back'
  | 'rejected'
  | 'superseded';

export const EVOLUTION_STATUS_LABEL: Record<EvolutionDisplayStatus, string> = {
  running: '优化中',
  applied: '已自动优化',
  pending: '待确认',
  failed: '优化失败',
  rolled_back: '已回退',
  rejected: '已忽略',
  superseded: '已过期',
};

/** Semantic badge classes; every pair is an existing theme token. */
export const EVOLUTION_STATUS_TONE: Record<EvolutionDisplayStatus, string> = {
  running: 'bg-accent-soft text-accent-ink',
  applied: 'bg-success-soft text-success-ink',
  pending: 'bg-warning-soft text-warning-ink',
  failed: 'bg-danger-soft text-danger-ink',
  rolled_back: 'bg-surface-sunken text-text-secondary',
  rejected: 'bg-surface-sunken text-text-secondary',
  superseded: 'bg-surface-sunken text-text-muted',
};

export const EVOLUTION_CARD_LABEL = {
  evolving: '正在后台优化技能…',
  applied: '✨ 已自动优化',
  pending: '⚠ 待确认优化',
  failed: '优化失败',
} as const;

export const EVOLUTION_TOAST_TEXT = {
  applied: (stepName: string) => `步骤「${stepName}」已完成自动优化`,
  failed: (stepName: string) => `步骤「${stepName}」自动优化失败 · 查看原因`,
} as const;

/** A record as the shell consumes it; the base contract plus optional attempt-derived cues. */
export type EvolutionRecord = SkillEvolutionProposalView & {
  attemptStatus?: string;
  running?: boolean;
  failed?: boolean;
  reasonMessage?: string;
  failureReason?: string;
};

const KNOWN_PROPOSAL_STATUSES: readonly SkillEvolutionProposalStatus[] = [
  'pending',
  'applied',
  'rejected',
  'superseded',
  'rolled_back',
];

/**
 * Resolve the status shown for one record.
 *
 * Proposal rows only carry `pending|applied|rejected|superseded|rolled_back`; a running or
 * failed attempt may be merged onto the record by the server. When those cues are absent the
 * proposal status is authoritative.
 */
export function evolutionRecordStatus(record: EvolutionRecord): EvolutionDisplayStatus {
  const raw = String(record.status);
  if (record.running === true || record.attemptStatus === 'running' || raw === 'running') {
    return 'running';
  }
  if (record.attemptStatus === 'failed' || record.failed === true || raw === 'failed') {
    return 'failed';
  }
  if (KNOWN_PROPOSAL_STATUSES.includes(record.status)) return record.status;
  return 'superseded';
}

/** The one-line summary / plain-language failure reason shown in the records list. */
export function evolutionRecordSummary(record: EvolutionRecord): string {
  const status = evolutionRecordStatus(record);
  if (status === 'failed') {
    const reason = record.reasonMessage ?? record.failureReason;
    if (reason !== undefined && reason.trim() !== '') return reason;
    return record.summary !== '' ? record.summary : '自动优化未能完成';
  }
  if (status === 'running') {
    return record.summary !== '' ? record.summary : '正在后台优化技能…';
  }
  return record.summary !== '' ? record.summary : '（无摘要）';
}
