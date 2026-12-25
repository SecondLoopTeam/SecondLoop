import type {
  SkillEvolutionNodeState,
  SkillEvolutionRecordView,
  SkillVersionEventKind,
  SkillVersionStatus,
} from '@secondloop/core';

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
  rolled_back: (stepName: string) => `步骤「${stepName}」连续失败触发自动回滚`,
} as const;

/**
 * Issue #110: the six immutable version lifecycle badges, drawn from existing semantic tokens.
 * Both surfaces (the step drawer's version block and the records drawer's version timeline)
 * read this one table so a lifecycle state cannot drift between them.
 */
export const SKILL_VERSION_STATUS_LABEL: Record<SkillVersionStatus, string> = {
  candidate: '候选',
  trial: '试跑中',
  canary: '灰度抽样',
  active: '当前生效',
  retired: '已停用',
  rolled_back: '已回滚',
};

export const SKILL_VERSION_STATUS_TONE: Record<SkillVersionStatus, string> = {
  candidate: 'bg-accent-soft text-accent-ink',
  trial: 'bg-accent-soft text-accent-ink',
  canary: 'bg-warning-soft text-warning-ink',
  active: 'bg-success-soft text-success-ink',
  retired: 'bg-surface-sunken text-text-secondary',
  rolled_back: 'bg-danger-soft text-danger-ink',
};

/** Timeline wording for the append-only version audit events. */
export const SKILL_VERSION_EVENT_LABEL: Record<SkillVersionEventKind, string> = {
  registered: '登记版本',
  trial_started: '发起试跑',
  trial_passed: '试跑通过',
  trial_failed: '试跑未通过',
  promoted: '晋升生效',
  canary_started: '开始灰度抽样',
  degraded: '检测到退化',
  rolled_back: '已回滚',
  retired: '已停用',
};

/** Issue #110: rollback actors are shown with an explicit badge, never inferred from status. */
export const SKILL_VERSION_ROLLBACK_ACTOR_LABEL = {
  auto: '系统自动回滚',
  manual: '人工手动回滚',
} as const;

export const EVOLUTION_ROLLBACK_BADGE = '自动回滚 · 需确认';

/** One safety-block reason shown by the controlled-trial dialog (Issue #110). */
export interface TrialBlockedReason {
  /** Plain-language explanation (中文). */
  message: string;
  /** Concrete blocked tool / script primitives rendered as code chips. */
  code?: readonly string[];
}


/** Stable short label (v1.4 / v1a2b3c) for a version row in both themes. */
/**
 * Issue 110 P2-1: the rollback actor the version row carries from the server
 * (`SkillVersionView.rollbackActor`). Absent means the version was not rolled back, so the
 * timeline must NOT fall back to a node-level lastRollback event.
 */
export function skillVersionRollbackActor(version: object): 'auto' | 'manual' | undefined {
  const actor = (version as { rollbackActor?: unknown }).rollbackActor;
  return actor === 'auto' || actor === 'manual' ? actor : undefined;
}

export function formatSkillVersionLabel(version: {
  baseSkillVersion?: string;
  contentHash?: string;
  id: string;
}): string {
  const base = version.baseSkillVersion?.trim();
  if (base !== undefined && base !== '') return base.startsWith('v') ? base : `v${base}`;
  const digest = version.contentHash ?? version.id;
  return `v${digest.slice(0, 6)}`;
}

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