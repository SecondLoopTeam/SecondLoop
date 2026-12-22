import type { SkillEvolutionNodeState, SkillEvolutionRecordView } from '@secondloop/core';

/**
 * The single source of truth for Skill evolution wording in the web shell (Issue #68 P2 ①).
 *
 * The card footer, the records drawer badges and the in-place toast all read from here so
 * 「已自动优化」 / 「待确认」 / 「优化失败」 cannot drift between surfaces.
 *
 * Issue #68 F2: the records surface is the contract's merged union
 * (`SkillEvolutionRecordView` = proposal | attempt), so every helper below narrows on
 * `kind` instead of guessing at proposal-only fields. `interrupted` is the display state of
 * a `running` attempt whose claim lease expired (`running.lastInterrupted` on the node
 * state): it is NOT active, so it must never read as 「优化中」.
 */
export type EvolutionDisplayStatus =
  | 'running'
  | 'interrupted'
  | 'applied'
  | 'pending'
  | 'failed'
  | 'rolled_back'
  | 'rejected'
  | 'superseded';

export const EVOLUTION_STATUS_LABEL: Record<EvolutionDisplayStatus, string> = {
  running: '优化中',
  interrupted: '上次优化已中断',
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
  interrupted: 'bg-surface-sunken text-text-secondary',
  applied: 'bg-success-soft text-success-ink',
  pending: 'bg-warning-soft text-warning-ink',
  failed: 'bg-danger-soft text-danger-ink',
  rolled_back: 'bg-surface-sunken text-text-secondary',
  rejected: 'bg-surface-sunken text-text-secondary',
  superseded: 'bg-surface-sunken text-text-muted',
};

export const EVOLUTION_CARD_LABEL = {
  evolving: '正在后台优化技能…',
  interrupted: '上次优化已中断',
  applied: '✨ 已自动优化',
  pending: '⚠ 待确认优化',
  failed: '优化失败',
} as const;

export const EVOLUTION_TOAST_TEXT = {
  applied: (stepName: string) => `步骤「${stepName}」已完成自动优化`,
  failed: (stepName: string) => `步骤「${stepName}」自动优化失败`,
} as const;

const KNOWN_PROPOSAL_STATUSES: readonly string[] = [
  'pending',
  'applied',
  'rejected',
  'superseded',
  'rolled_back',
];

/**
 * The node's interruption lease, when the record is the attempt it belongs to.
 *
 * The server puts an expired-claim lease on `running.lastInterrupted`; the run is no longer
 * active, but the attempt row still says `running`. Matching on the attempt id keeps an old
 * interruption from decorating a newer record of the same node (an empty id means the claim
 * expired with no running row at all, which is exactly the interrupted case).
 */
export function evolutionAttemptInterrupted(
  nodeState: SkillEvolutionNodeState | undefined,
  record: SkillEvolutionRecordView,
): { acquiredAt: string; expiredAt: string } | undefined {
  if (nodeState?.running?.lastInterrupted === undefined) return undefined;
  if (record.kind !== 'attempt' || record.status !== 'running') return undefined;
  const attemptId = nodeState.running.attemptId;
  if (attemptId !== '' && attemptId !== record.id) return undefined;
  return nodeState.running.lastInterrupted;
}

/** Resolve the status shown for one merged record. */
export function evolutionRecordStatus(
  record: SkillEvolutionRecordView,
  nodeState?: SkillEvolutionNodeState,
): EvolutionDisplayStatus {
  if (record.kind === 'attempt') {
    if (record.status === 'running') {
      return evolutionAttemptInterrupted(nodeState, record) === undefined
        ? 'running'
        : 'interrupted';
    }
    // The backend converges an expired-claim `running` attempt to `failed` with
    // reasonCode `interrupted` (Issue #68 F1c); show the interruption wording rather than a
    // generic failure while keeping its unread count (evolutionRecordUnread reads status).
    if (record.status === 'failed' && record.reasonCode === 'interrupted') return 'interrupted';
    // Attempt statuses are a wider closed set than the display badges: a `skipped` attempt
    // never reaches the records list (only `latestAttempt` can carry it), and it is history
    // rather than a live state, so it reads as expired.
    if (record.status === 'skipped') return 'superseded';
    return record.status;
  }
  if (KNOWN_PROPOSAL_STATUSES.includes(record.status)) {
    return record.status as EvolutionDisplayStatus;
  }
  return 'superseded';
}

/**
 * Whether the record still shows an unread dot (Issue #68 P2-7 ②).
 *
 * The server counts `unreadCount` as unread applied/pending proposals plus unread failed
 * attempts; the dot follows the same rule, so 已忽略/已过期/已回退 records never keep a dot.
 */
export function evolutionRecordUnread(record: SkillEvolutionRecordView): boolean {
  if (record.acknowledgedAt !== undefined) return false;
  if (record.kind === 'attempt') return record.status === 'failed';
  return record.status === 'applied' || record.status === 'pending';
}

/** The plain-language line shown in the records list and detail. */
export function evolutionRecordSummary(record: SkillEvolutionRecordView): string {
  if (record.kind === 'attempt') {
    const reason = record.reasonMessage?.trim() ?? '';
    if (reason !== '') return reason;
    return record.status === 'running' ? EVOLUTION_CARD_LABEL.evolving : '自动优化未能完成';
  }
  if (record.summary.trim() !== '') return record.summary;
  return evolutionRecordStatus(record) === 'running' ? EVOLUTION_CARD_LABEL.evolving : '（无摘要）';
}