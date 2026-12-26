import type {
  SkillEvolutionNodeState,
  SkillEvolutionRecordView,
  SkillVersionEventKind,
  SkillVersionOrigin,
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
 * Issue #147 P2-2: why an expired proposal was retired, in operator-facing wording. Keyed by the
 * server's `expiredReason` enum; unknown codes still surface the raw code with a 已过期 prefix.
 */
export const EVOLUTION_EXPIRED_REASON_LABEL: Record<string, string> = {
  superseded_by_user_edit: '已过期 · 因人工修改取代',
  superseded_by_accept: '已过期 · 因采纳其他版本取代',
};

/** The human-readable expired reason for a proposal, or null when it is not expired. */
export function evolutionExpiredReason(record: SkillEvolutionRecordView): string | null {
  if (record.kind !== 'proposal') return null;
  const reason = record.expiredReason;
  if (reason === undefined || reason === '') return null;
  return EVOLUTION_EXPIRED_REASON_LABEL[reason] ?? `已过期 · ${reason}`;
}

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

/**
 * Issue #147: the five source origins, in the operator-facing wording the version timeline
 * shows. Both the step drawer's version block and the records drawer read this one table so
 * the label cannot drift between surfaces.
 */
export const SKILL_VERSION_ORIGIN_LABEL: Record<SkillVersionOrigin, string> = {
  auto_evolution: '系统自动优化',
  step_edit: 'AI 指令修改',
  step_fix: '按报错修复',
  manual_edit: '手动编辑',
  observed_unattributed: '未归因历史',
};

/**
 * Source badge tones, all drawn from existing semantic tokens (Issue #147 D): AI-driven edits
 * reuse `accent-soft/accent-ink`; manual / unattributed history recede to
 * `surface-sunken/text-text-secondary`. No new token, no hardcoded hex.
 */
export const SKILL_VERSION_ORIGIN_TONE: Record<SkillVersionOrigin, string> = {
  auto_evolution: 'bg-accent-soft text-accent-ink',
  step_edit: 'bg-accent-soft text-accent-ink',
  step_fix: 'bg-accent-soft text-accent-ink',
  manual_edit: 'bg-surface-sunken text-text-secondary',
  observed_unattributed: 'bg-surface-sunken text-text-secondary',
};

/** A version belongs to the human-edit group unless it is the system's own optimisation. */
export function skillVersionOriginGroup(origin: SkillVersionOrigin): 'human' | 'auto' {
  return origin === 'auto_evolution' ? 'auto' : 'human';
}

/** The records/version source filter. `human` covers every non-auto origin. */
export type SkillVersionOriginFilter = 'all' | 'human' | 'auto';

export const SKILL_VERSION_ORIGIN_FILTER_LABEL: Record<SkillVersionOriginFilter, string> = {
  all: '全部',
  human: 'AI 与人工修改',
  auto: '系统自动优化',
};

/** Whether a version passes the chosen source filter. */
export function skillVersionMatchesOriginFilter(
  origin: SkillVersionOrigin,
  filter: SkillVersionOriginFilter,
): boolean {
  if (filter === 'all') return true;
  return skillVersionOriginGroup(origin) === filter;
}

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
  // Issue #147 P2-2: an expired proposal is history even if a stale row still says `pending`.
  if (record.expiredReason !== undefined && record.expiredReason !== '') return 'superseded';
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
  if (record.expiredReason !== undefined && record.expiredReason !== '') return false;
  return record.status === 'applied' || record.status === 'pending';
}

/** The plain-language line shown in the records list and detail. */
export function evolutionRecordSummary(record: SkillEvolutionRecordView): string {
  if (record.kind === 'attempt') {
    const reason = record.reasonMessage?.trim() ?? '';
    if (reason !== '') return reason;
    return record.status === 'running' ? EVOLUTION_CARD_LABEL.evolving : '自动优化未能完成';
  }
  const expired = evolutionExpiredReason(record);
  if (expired !== null) return expired;
  if (record.summary.trim() !== '') return record.summary;
  return evolutionRecordStatus(record) === 'running' ? EVOLUTION_CARD_LABEL.evolving : '（无摘要）';
}