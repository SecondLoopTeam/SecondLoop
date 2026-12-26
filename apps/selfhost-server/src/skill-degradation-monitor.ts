import { and, desc, eq, inArray, ne } from 'drizzle-orm';
import type { RepositoryDb } from '@secondloop/db';
import { skillVersions } from '@secondloop/db/schema';
import {
  DEFAULT_EVOLUTION_POLICY,
  computeSkillVersionId,
  durationRegressed,
  skillVariantHash,
  successRateRegressed,
  tokenRegressed,
  type EvolutionBaseline,
  type EvolutionPolicy,
  type RollingStatsInput,
  type SkillVariantPackage,
  type StepNode,
} from '@secondloop/core';
import type { Dependencies } from './deps.js';
import {
  buildSkillVariantOverride,
  latestAppliedSkillEvolutionProposal,
} from './skill-evolve-guard.js';
import { loadNodeFrozenState, loadSkillVersionPointer, type SkillVersionPointerRow } from './skill-evolve-runtime.js';
import { loadVersionStats } from './skill-run-insights.js';
import {
  SkillVersionPointerConflictError,
  ensureStableVersionForRollback,
  loadSkillVersionRow,
  rollbackToVersion,
} from './skill-version-state.js';
import { RevisionConflict } from './workbench-routes.js';

/**
 * Issue #108 L5: degradation monitoring and automatic rollback after a node's real run.
 *
 * The monitor is intentionally decoupled from the evolution engine: it reads the long-term
 * samples, the version pointers/rows, and — on a Wave 1 database where nothing has promoted a
 * version row yet — the latest applied evolution proposal as the deployed baseline. A
 * successful rollback restores the previous package through the same CAS-guarded
 * `rollbackToVersion` the manual restore route uses, freezes the node
 * (`evolution_frozen_until = null`, indefinite) and writes an idempotent
 * `rolled_back(actor='auto')` event, preventing the "change → break → rollback → change
 * again" oscillation until an operator intervenes.
 */

export interface EvaluateDegradationInput {
  stats: RollingStatsInput;
  baseline?: EvolutionBaseline | null;
  policy?: EvolutionPolicy;
}

export interface DegradationAssessment {
  degraded: boolean;
  reasons: string[];
  evidence: Record<string, unknown>;
  confidence: number;
}

/** Pure degradation assessment over effective rolling stats + the previous stable baseline. */
export function evaluateDegradation(input: EvaluateDegradationInput): DegradationAssessment {
  const policy = input.policy ?? DEFAULT_EVOLUTION_POLICY;
  const stats = input.stats;
  const baseline = input.baseline ?? null;
  const sampleCount = stats.sampleCount;
  const successRate = stats.successRate ?? 0;
  const consecutiveFailures = stats.consecutiveFailures ?? 0;
  const reasons: string[] = [];
  if (sampleCount >= policy.consecutiveFailures && consecutiveFailures >= policy.consecutiveFailures) {
    reasons.push('consecutive_failures');
  }
  if (baseline !== null && sampleCount >= policy.minSamples) {
    if (successRateRegressed(successRate, baseline.successRate, policy)) {
      reasons.push('success_rate_regression');
    }
    if (durationRegressed(stats.meanDurationMs, baseline.meanDurationMs, policy)) {
      reasons.push('duration_regression');
    }
    if (
      tokenRegressed(
        stats.meanPromptTokens,
        stats.meanCompletionTokens,
        baseline.meanPromptTokens,
        baseline.meanCompletionTokens,
        policy,
      )
    ) {
      reasons.push('token_regression');
    }
  }
  const degraded = reasons.length > 0;
  return {
    degraded,
    reasons,
    evidence: {
      sampleCount,
      successRate,
      consecutiveFailures,
      meanDurationMs: stats.meanDurationMs ?? null,
      meanPromptTokens: stats.meanPromptTokens ?? null,
      meanCompletionTokens: stats.meanCompletionTokens ?? null,
      ...(baseline === null ? {} : { baseline }),
    },
    confidence: degraded ? 0.9 : 0,
  };
}

export type AutoRollbackAction =
  | 'none'
  | 'rolled_back'
  | 'skipped'
  | 'skipped_conflict';

export interface AutoRollbackInput {
  workspaceId: string;
  graphId: string;
  nodeId: string;
  policy?: EvolutionPolicy;
  now?: Date;
}

export interface AutoRollbackResult {
  action: AutoRollbackAction;
  reason?: string;
  fromVersionId?: string;
  toVersionId?: string;
  revision?: number;
  assessment?: DegradationAssessment;
}

type SkillVersionRow = typeof skillVersions.$inferSelect;

const STABLE_VERSION_STATUSES = ['active', 'retired'] as const;

function toPackage(row: SkillVersionRow): SkillVariantPackage | null {
  if (row.variant === null || row.variant === undefined) return null;
  return {
    skillMarkdown: row.variant.skillMarkdown,
    scripts: { ...(row.variant.scripts ?? {}) },
  };
}

function normalizePackage(pkg: SkillVariantPackage): SkillVariantPackage {
  return {
    skillMarkdown: pkg.skillMarkdown,
    scripts: { ...(pkg.scripts ?? {}) },
  };
}

async function resolveActiveVersion(
  db: RepositoryDb,
  params: { workspaceId: string; graphId: string; nodeId: string },
  pointer: SkillVersionPointerRow | null,
): Promise<SkillVersionRow | null> {
  if (pointer?.activeVersionId !== null && pointer?.activeVersionId !== undefined) {
    const rows = await db
      .select()
      .from(skillVersions)
      .where(
        and(
          eq(skillVersions.id, pointer.activeVersionId),
          eq(skillVersions.workspaceId, params.workspaceId),
          eq(skillVersions.graphId, params.graphId),
          eq(skillVersions.nodeId, params.nodeId),
        ),
      )
      .limit(1);
    if (rows[0] !== undefined) return rows[0];
  }
  const rows = await db
    .select()
    .from(skillVersions)
    .where(
      and(
        eq(skillVersions.workspaceId, params.workspaceId),
        eq(skillVersions.graphId, params.graphId),
        eq(skillVersions.nodeId, params.nodeId),
        inArray(skillVersions.status, ['active', 'canary']),
      ),
    )
    .orderBy(desc(skillVersions.createdAt), desc(skillVersions.id))
    .limit(1);
  return rows[0] ?? null;
}

async function resolvePreviousStableVersion(
  db: RepositoryDb,
  active: SkillVersionRow,
): Promise<SkillVersionRow | null> {
  if (active.parentVersionId !== null && active.parentVersionId !== undefined) {
    const rows = await db
      .select()
      .from(skillVersions)
      .where(
        and(
          eq(skillVersions.id, active.parentVersionId),
          eq(skillVersions.workspaceId, active.workspaceId),
          eq(skillVersions.graphId, active.graphId),
          eq(skillVersions.nodeId, active.nodeId),
        ),
      )
      .limit(1);
    const parent = rows[0];
    if (
      parent !== undefined &&
      (parent.status === 'active' || parent.status === 'retired') &&
      parent.contentHash !== active.contentHash
    ) {
      return parent;
    }
  }
  const rows = await db
    .select()
    .from(skillVersions)
    .where(
      and(
        eq(skillVersions.workspaceId, active.workspaceId),
        eq(skillVersions.graphId, active.graphId),
        eq(skillVersions.nodeId, active.nodeId),
        ne(skillVersions.id, active.id),
        ne(skillVersions.contentHash, active.contentHash),
        inArray(skillVersions.status, STABLE_VERSION_STATUSES),
      ),
    )
    .orderBy(desc(skillVersions.createdAt), desc(skillVersions.id))
    .limit(1);
  return rows[0] ?? null;
}

export interface EvolutionRollbackTarget {
  versionId: string;
  contentHash: string;
  variant: SkillVariantPackage;
}

export interface EvolutionRollbackContext {
  workspaceId: string;
  graphId: string;
  nodeId: string;
  /** Draft revision the restore CAS must be based on. */
  baseRevision: number;
  node: StepNode;
  currentContentHash: string;
  /** Version id reported in the rollback event (table row id or deterministic fallback id). */
  activeVersionId: string;
  activeContentHash: string;
  /** Version id whose long-term samples are the current rolling stats. */
  currentVersionId: string;
  sourceProposalId?: string;
  rollbackTarget?: EvolutionRollbackTarget;
}

export interface ResolveEvolutionRollbackContextResult {
  context: EvolutionRollbackContext | null;
  reason?: string;
}

/**
 * Read-only resolution of "what is currently live on this node and what stable version can it
 * roll back to".
 *
 * Resolution order:
 * 1. `skill_version_pointers.active_version_id` / latest `skill_versions` row in
 *    `active|canary` — only when its content hash matches the current draft node.
 * 2. Wave 1 runtime fallback: the latest applied evolution proposal. The draft must match the
 *    proposal's `proposedVariant` (via the same `buildSkillVariantOverride` hash used when the
 *    proposal was applied); the rollback target is `previousVariant` with its deterministic
 *    content-addressed version id. This is what makes auto-rollback live before A3 promotes
 *    explicit `skill_versions` rows.
 */
export async function resolveEvolutionRollbackContext(
  deps: Dependencies,
  params: {
    workspaceId: string;
    graphId: string;
    nodeId: string;
    pointer?: SkillVersionPointerRow | null;
  },
): Promise<ResolveEvolutionRollbackContextResult> {
  const { workspaceId, graphId, nodeId } = params;
  const draft = await deps.workbench.load(workspaceId, graphId);
  if (draft === null) return { context: null, reason: 'draft_missing' };
  const node = draft.graph.nodes.find(
    (candidate): candidate is StepNode =>
      candidate.id === nodeId && candidate.nodeType === 'step',
  );
  const currentVariant = node?.skillRef?.variant;
  if (node === undefined || currentVariant === undefined) {
    return { context: null, reason: 'no_variant' };
  }
  const currentContentHash = skillVariantHash(currentVariant);

  const active = await resolveActiveVersion(
    deps.db,
    { workspaceId, graphId, nodeId },
    params.pointer ?? null,
  );
  if (active !== null) {
    if (active.contentHash !== currentContentHash) {
      return { context: null, reason: 'draft_mismatch' };
    }
    const target = await resolvePreviousStableVersion(deps.db, active);
    if (target === null) {
      return { context: null, reason: 'no_previous_stable_version' };
    }
    const targetPackage = toPackage(target);
    if (targetPackage === null) {
      return { context: null, reason: 'missing_target_variant' };
    }
    return {
      context: {
        workspaceId,
        graphId,
        nodeId,
        baseRevision: draft.revision,
        node,
        currentContentHash,
        activeVersionId: active.id,
        activeContentHash: active.contentHash,
        currentVersionId: active.id,
        ...(active.sourceProposalId === null || active.sourceProposalId === undefined
          ? {}
          : { sourceProposalId: active.sourceProposalId }),
        rollbackTarget: {
          versionId: target.id,
          contentHash: target.contentHash,
          variant: targetPackage,
        },
      },
    };
  }

  const appliedProposal = await latestAppliedSkillEvolutionProposal(
    deps,
    workspaceId,
    graphId,
    nodeId,
    { origin: 'auto_evolution' },
  );
  if (appliedProposal === null) {
    return { context: null, reason: 'no_active_version' };
  }
  const proposedHash = skillVariantHash(
    buildSkillVariantOverride(node, appliedProposal.proposedVariant),
  );
  if (proposedHash !== currentContentHash) {
    return { context: null, reason: 'draft_mismatch' };
  }
  const previousHash = skillVariantHash(
    buildSkillVariantOverride(node, appliedProposal.previousVariant),
  );
  const previousVersionId = computeSkillVersionId(graphId, nodeId, previousHash);
  const currentVersionId = computeSkillVersionId(graphId, nodeId, currentContentHash);
  if (previousVersionId === currentVersionId) {
    return { context: null, reason: 'no_previous_stable_version' };
  }
  return {
    context: {
      workspaceId,
      graphId,
      nodeId,
      baseRevision: draft.revision,
      node,
      currentContentHash,
      activeVersionId: currentVersionId,
      activeContentHash: currentContentHash,
      currentVersionId,
      sourceProposalId: appliedProposal.id,
      rollbackTarget: {
        versionId: previousVersionId,
        contentHash: previousHash,
        variant: normalizePackage(appliedProposal.previousVariant),
      },
    },
  };
}

export interface EvolutionBaselineResolution {
  context: EvolutionRollbackContext;
  targetVersionId: string;
  baseline: EvolutionBaseline;
}

/**
 * Read-only baseline resolver shared by the L1 dispatch gate (`run-function.ts`) and L5.
 * Returns null unless the current draft matches the deployed version and a stable rollback
 * target exists, in which case the baseline is the rollback target's rolling statistics.
 */
export async function resolveEvolutionBaseline(
  deps: Dependencies,
  params: {
    workspaceId: string;
    graphId: string;
    nodeId: string;
    pointer?: SkillVersionPointerRow | null;
    policy?: EvolutionPolicy;
  },
): Promise<EvolutionBaselineResolution | null> {
  const policy = params.policy ?? DEFAULT_EVOLUTION_POLICY;
  const resolved = await resolveEvolutionRollbackContext(deps, params);
  const context = resolved.context;
  if (context === null || context.rollbackTarget === undefined) return null;
  const baselineStats = await loadVersionStats(deps.db, {
    workspaceId: params.workspaceId,
    graphId: params.graphId,
    nodeId: params.nodeId,
    versionId: context.rollbackTarget.versionId,
    windowN: policy.windowN,
  });
  return {
    context,
    targetVersionId: context.rollbackTarget.versionId,
    baseline: {
      successRate: baselineStats.successRate,
      sampleCount: baselineStats.sampleCount,
      meanDurationMs: baselineStats.meanDurationMs,
      meanPromptTokens: baselineStats.meanPromptTokens,
      meanCompletionTokens: baselineStats.meanCompletionTokens,
      meanModelCalls: baselineStats.meanModelCalls,
    },
  };
}

/**
 * Evaluate the node's current active version against its previous stable baseline and, when
 * degraded, restore the previous package through the CAS-guarded draft restore. A concurrent
 * manual edit (`RevisionConflict`) makes the monitor yield without touching the draft.
 */
export async function autoRollback(
  deps: Dependencies,
  input: AutoRollbackInput,
): Promise<AutoRollbackResult> {
  const policy = input.policy ?? DEFAULT_EVOLUTION_POLICY;
  const { workspaceId, graphId, nodeId } = input;
  const now = input.now ?? new Date();
  const frozen = await loadNodeFrozenState(deps.db, { workspaceId, graphId, nodeId }, now);
  if (frozen.frozen) {
    return { action: 'skipped', reason: 'frozen' };
  }

  const resolved = await resolveEvolutionRollbackContext(deps, {
    workspaceId,
    graphId,
    nodeId,
    pointer: frozen.pointer,
  });
  const context = resolved.context;
  if (context === null) {
    const reason = resolved.reason ?? 'no_active_version';
    return { action: reason === 'draft_mismatch' ? 'skipped' : 'none', reason };
  }
  // Issue #146: never auto-roll-back a baseline the operator applied themselves. Only an
  // `auto_evolution` origin is eligible for automatic degradation rollback; a `step_edit` /
  // `step_fix` / `manual_edit` (or an unattributed snapshot) is explicitly exempt. This applies
  // only when the live version is the pointer's active one (the A3 path); the Wave-1 fallback
  // (no pointer) is legacy auto-evolution and stays eligible.
  let activeOrigin: string = 'auto_evolution';
  const pointerRow =
    frozen.pointer ??
    (await loadSkillVersionPointer(deps.db, { workspaceId, graphId, nodeId }));
  if (
    pointerRow !== null &&
    pointerRow.activeVersionId !== null &&
    pointerRow.activeVersionId === context.activeVersionId
  ) {
    const activeRow = await loadSkillVersionRow(deps.db, workspaceId, context.activeVersionId);
    activeOrigin = activeRow?.origin ?? 'auto_evolution';
  }
  if (activeOrigin !== 'auto_evolution') {
    return {
      action: 'skipped',
      reason: 'manual_baseline_exempt',
      fromVersionId: context.activeVersionId,
    };
  }
  const target = context.rollbackTarget;
  if (target === undefined) {
    return {
      action: 'none',
      reason: 'no_previous_stable_version',
      fromVersionId: context.activeVersionId,
    };
  }

  const currentStats = await loadVersionStats(deps.db, {
    workspaceId,
    graphId,
    nodeId,
    versionId: context.currentVersionId,
    windowN: policy.windowN,
  });
  const baselineStats = await loadVersionStats(deps.db, {
    workspaceId,
    graphId,
    nodeId,
    versionId: target.versionId,
    windowN: policy.windowN,
  });
  const assessment = evaluateDegradation({
    stats: currentStats,
    baseline: {
      successRate: baselineStats.successRate,
      sampleCount: baselineStats.sampleCount,
      meanDurationMs: baselineStats.meanDurationMs,
      meanPromptTokens: baselineStats.meanPromptTokens,
      meanCompletionTokens: baselineStats.meanCompletionTokens,
      meanModelCalls: baselineStats.meanModelCalls,
    },
    policy,
  });
  if (!assessment.degraded) {
    return {
      action: 'none',
      reason: 'not_degraded',
      fromVersionId: context.activeVersionId,
      toVersionId: target.versionId,
      assessment,
    };
  }

  // The proposal to mark rolled_back must correspond to the deployed version. An explicit
  // sourceProposalId on a version row is authoritative; otherwise only accept the latest
  // applied proposal when its proposed package hashes to the active content hash.
  let proposalIdToRollBack = context.sourceProposalId;
  if (proposalIdToRollBack === undefined) {
    const appliedProposal = await latestAppliedSkillEvolutionProposal(
      deps,
      workspaceId,
      graphId,
      nodeId,
      { origin: 'auto_evolution' },
    );
    if (appliedProposal !== null) {
      const proposedHash = skillVariantHash(
        buildSkillVariantOverride(context.node, appliedProposal.proposedVariant),
      );
      if (proposedHash === context.activeContentHash) {
        proposalIdToRollBack = appliedProposal.id;
      }
    }
  }
  const reason = assessment.reasons.join(',') || 'degraded';
  // R6: delegate to the unified version rollback service (pointer CAS + draft restore +
  // rolled_back event + auto freeze). The target may predate A3 version registration (Wave 1
  // applied-proposal fallback), so ensure its stable row first.
  await ensureStableVersionForRollback(deps, {
    workspaceId,
    graphId,
    nodeId,
    variant: target.variant,
    contentHash: target.contentHash,
    node: context.node,
    now,
  });
  let appliedRevision: number;
  try {
    const rolledBack = await rollbackToVersion(deps, {
      workspaceId,
      graphId,
      nodeId,
      targetVersionId: target.versionId,
      actor: 'auto',
      reasonCode: reason,
      baseRevision: context.baseRevision,
      fromVersionId: context.activeVersionId,
      ...(proposalIdToRollBack === undefined ? {} : { proposalId: proposalIdToRollBack }),
      label: 'skill auto rollback',
      freeze: true,
      now,
      detail: {
        reasons: assessment.reasons,
        ...(assessment.evidence === undefined ? {} : { evidence: assessment.evidence }),
      },
    });
    if (!rolledBack.changed) {
      return {
        action: 'skipped',
        reason: 'already_rolled_back',
        fromVersionId: context.activeVersionId,
        toVersionId: target.versionId,
        assessment,
      };
    }
    if (rolledBack.revision === undefined) throw new Error('mutateDraft 未返回 revision');
    appliedRevision = rolledBack.revision;
  } catch (error) {
    if (error instanceof RevisionConflict) {
      return {
        action: 'skipped_conflict',
        reason: 'revision_conflict',
        fromVersionId: context.activeVersionId,
        toVersionId: target.versionId,
        assessment,
      };
    }
    if (error instanceof SkillVersionPointerConflictError) {
      return {
        action: 'skipped_conflict',
        reason: 'version_conflict',
        fromVersionId: context.activeVersionId,
        toVersionId: target.versionId,
        assessment,
      };
    }
    throw error;
  }
  return {
    action: 'rolled_back',
    reason,
    fromVersionId: context.activeVersionId,
    toVersionId: target.versionId,
    revision: appliedRevision,
    assessment,
  };
}
