import { and, desc, eq, inArray, ne, sql } from 'drizzle-orm';
import type { RepositoryDb } from '@secondloop/db';
import {
  skillEvolutionProposals,
  skillVersionEvents,
  skillVersionPointers,
  skillVersionTrials,
  skillVersions,
} from '@secondloop/db/schema';
import {
  computeSkillVersionId,
  skillVariantHash,
  type GraphIR,
  type MutateWorkbenchResponse,
  type SkillEvolutionFrozenState,
  type SkillEvolutionNodeState,
  type SkillVariantPackage,
  type SkillVersionEvent,
  type SkillVersionPointer,
  type SkillVersionScoreSummary,
  type SkillVersionStatus,
  type SkillVersionTrialView,
  type SkillVersionView,
  type StepNode,
} from '@secondloop/core';
import type { Dependencies } from './deps.js';
import { buildSkillVariantOverride } from './skill-evolve-guard.js';
import {
  loadNodeFrozenState,
  loadSkillVersionPointer,
  recordSkillVersionEventIdempotent,
  skillVersionRollbackEventId,
  type SkillVersionPointerRow,
} from './skill-evolve-runtime.js';
import { loadVersionStats } from './skill-run-insights.js';
import { DraftMissing, RevisionConflict, mutateDraft } from './workbench-routes.js';

/**
 * Issue #110 A3: immutable Skill version lifecycle state machine.
 *
 * Authority for "which version is active" is the single `skill_version_pointers` row per
 * `(workspace, graph, node)` arbitrated by `active_version_id` + `epoch` CAS. Every write
 * uses single idempotent statements (no transaction, neon-http compatible) and every draft
 * change goes through `mutateDraft` so the normal revision CAS + undo stack stay intact.
 */

export type SkillVersionRow = typeof skillVersions.$inferSelect;
export type SkillVersionEventRow = typeof skillVersionEvents.$inferSelect;
export type SkillVersionTrialRow = typeof skillVersionTrials.$inferSelect;

export class SkillVersionNotFoundError extends Error {
  readonly code = 'version_not_found';
  constructor(versionId: string) {
    super(`skill version "${versionId}" not found`);
    this.name = 'SkillVersionNotFoundError';
  }
}

export class SkillVersionTransitionError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'SkillVersionTransitionError';
    this.code = code;
  }
}

export class SkillVersionPointerConflictError extends Error {
  readonly code = 'version_conflict';
  readonly expectedEpoch?: number;
  readonly actualEpoch?: number;
  readonly actualActiveVersionId?: string | null;
  constructor(
    message = '技能版本指针已被并发修改，请刷新后重试',
    details: {
      expectedEpoch?: number;
      actualEpoch?: number;
      actualActiveVersionId?: string | null;
    } = {},
  ) {
    super(message);
    this.name = 'SkillVersionPointerConflictError';
    this.expectedEpoch = details.expectedEpoch;
    this.actualEpoch = details.actualEpoch;
    this.actualActiveVersionId = details.actualActiveVersionId;
  }
}

export class ActiveFallbackRequiredError extends Error {
  readonly code = 'active_fallback_required';
  constructor() {
    super('retiring the active version requires fallbackVersionId or restoreBase:true');
    this.name = 'ActiveFallbackRequiredError';
  }
}

export class TrialNotFoundError extends Error {
  readonly code = 'trial_not_found';
  constructor(trialId: string) {
    super(`skill version trial "${trialId}" not found`);
    this.name = 'TrialNotFoundError';
  }
}

export class TrialIneligibleError extends Error {
  readonly code = 'trial_ineligible';
  readonly reasons: string[];
  constructor(reasons: string[]) {
    super(`候选版本未通过受控试跑安全边界：${reasons.join('；')}`);
    this.name = 'TrialIneligibleError';
    this.reasons = [...reasons];
  }
}

export class TrialRequestError extends Error {
  readonly code: string;
  readonly status: 400 | 404;
  constructor(code: string, message: string, status: 400 | 404 = 400) {
    super(message);
    this.name = 'TrialRequestError';
    this.code = code;
    this.status = status;
  }
}

function isoString(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function toOptionalIso(value: Date | string | null | undefined): string | undefined {
  return value === null || value === undefined ? undefined : isoString(value);
}

function clonePackage(pkg: SkillVariantPackage): SkillVariantPackage {
  return {
    skillMarkdown: pkg.skillMarkdown,
    scripts: { ...(pkg.scripts ?? {}) },
  };
}

function normalizePackage(pkg: unknown): SkillVariantPackage {
  const value = (pkg ?? {}) as Partial<SkillVariantPackage>;
  return {
    skillMarkdown: typeof value.skillMarkdown === 'string' ? value.skillMarkdown : '',
    scripts:
      value.scripts !== null && typeof value.scripts === 'object'
        ? { ...(value.scripts as Record<string, string>) }
        : {},
  };
}

function requireStepNode(graph: GraphIR, nodeId: string): StepNode {
  const found = graph.nodes.find((node) => node.id === nodeId);
  if (found === undefined || found.nodeType !== 'step') {
    throw new Error(`step node "${nodeId}" does not exist in graph "${graph.graphId}"`);
  }
  if (found.skillRef === undefined) {
    throw new Error(`step node "${nodeId}" has no skill binding`);
  }
  return found;
}

/** True for an error caused by an unmigrated / minimal test schema lacking the #107 tables. */
export function isOptionalVersionSchemaError(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current !== null && current !== undefined; depth += 1) {
    const candidate = current as {
      code?: unknown;
      message?: unknown;
      cause?: unknown;
    };
    if (candidate.code === '42P01' || candidate.code === '42703') return true;
    const message = typeof candidate.message === 'string' ? candidate.message : '';
    if (
      /relation "(?:skill_version|skill_version_pointers|skill_version_trials|skill_version_samples)" does not exist/iu.test(
        message,
      ) ||
      /table "(?:skill_version|skill_version_pointers|skill_version_trials|skill_version_samples)" does not exist/iu.test(
        message,
      ) ||
      /column .* does not exist/iu.test(message)
    ) {
      return true;
    }
    current = candidate.cause;
  }
  return false;
}

// ---------------------------------------------------------------------------
// View converters
// ---------------------------------------------------------------------------

export function toSkillVersionView(row: SkillVersionRow): SkillVersionView {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    graphId: row.graphId,
    nodeId: row.nodeId,
    contentHash: row.contentHash,
    status: row.status,
    createdAt: isoString(row.createdAt),
    ...(row.parentVersionId === null || row.parentVersionId === undefined
      ? {}
      : { parentVersionId: row.parentVersionId }),
    ...(row.skillId === null || row.skillId === undefined ? {} : { skillId: row.skillId }),
    ...(row.baseSkillVersion === null || row.baseSkillVersion === undefined
      ? {}
      : { baseSkillVersion: row.baseSkillVersion }),
    ...(row.variant === null || row.variant === undefined
      ? {}
      : { variant: clonePackage(row.variant) }),
    ...(row.summary === null || row.summary === undefined ? {} : { summary: row.summary }),
    ...(row.sourceProposalId === null || row.sourceProposalId === undefined
      ? {}
      : { sourceProposalId: row.sourceProposalId }),
    ...(row.activatedAt === null || row.activatedAt === undefined
      ? {}
      : { activatedAt: isoString(row.activatedAt) }),
    ...(row.retiredAt === null || row.retiredAt === undefined
      ? {}
      : { retiredAt: isoString(row.retiredAt) }),
  };
}

export function toSkillVersionEventView(row: SkillVersionEventRow): SkillVersionEvent {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    graphId: row.graphId,
    nodeId: row.nodeId,
    kind: row.kind,
    createdAt: isoString(row.createdAt),
    ...(row.versionId === null || row.versionId === undefined ? {} : { versionId: row.versionId }),
    ...(row.baselineVersionId === null || row.baselineVersionId === undefined
      ? {}
      : { baselineVersionId: row.baselineVersionId }),
    ...(row.actor === null || row.actor === undefined ? {} : { actor: row.actor }),
    ...(row.detail === null || row.detail === undefined ? {} : { detail: row.detail }),
  };
}

export function toSkillVersionTrialView(row: SkillVersionTrialRow): SkillVersionTrialView {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    graphId: row.graphId,
    nodeId: row.nodeId,
    candidateVersionId: row.candidateVersionId,
    mode: row.mode,
    status: row.status,
    targetSamples: row.targetSamples,
    completedSamples: row.completedSamples,
    runIds: Array.isArray(row.runIds) ? [...row.runIds] : [],
    createdAt: isoString(row.createdAt),
    ...(row.baselineVersionId === null || row.baselineVersionId === undefined
      ? {}
      : { baselineVersionId: row.baselineVersionId }),
    ...(row.sourceRunId === null || row.sourceRunId === undefined
      ? {}
      : { sourceRunId: row.sourceRunId }),
    ...(row.budget === null || row.budget === undefined ? {} : { budget: row.budget }),
    ...(row.safety === null || row.safety === undefined ? {} : { safety: row.safety }),
    ...(toOptionalIso(row.startedAt) === undefined
      ? {}
      : { startedAt: toOptionalIso(row.startedAt) }),
    ...(toOptionalIso(row.finishedAt) === undefined
      ? {}
      : { finishedAt: toOptionalIso(row.finishedAt) }),
  };
}

// ---------------------------------------------------------------------------
// Row loaders
// ---------------------------------------------------------------------------

export async function loadSkillVersionRow(
  db: RepositoryDb,
  workspaceId: string,
  versionId: string,
): Promise<SkillVersionRow | null> {
  const rows = await db
    .select()
    .from(skillVersions)
    .where(and(eq(skillVersions.workspaceId, workspaceId), eq(skillVersions.id, versionId)))
    .limit(1);
  return rows[0] ?? null;
}

export async function listSkillVersionRows(
  db: RepositoryDb,
  params: {
    workspaceId: string;
    graphId: string;
    nodeId: string;
    limit?: number;
  },
): Promise<SkillVersionRow[]> {
  return await db
    .select()
    .from(skillVersions)
    .where(
      and(
        eq(skillVersions.workspaceId, params.workspaceId),
        eq(skillVersions.graphId, params.graphId),
        eq(skillVersions.nodeId, params.nodeId),
      ),
    )
    .orderBy(desc(skillVersions.createdAt), desc(skillVersions.id))
    .limit(params.limit ?? 50);
}

export const listSkillVersions = listSkillVersionRows;

/**
 * Local extension of the frozen core score summary carrying the two extra consumption
 * dimensions the version table needs without changing `packages/core` contracts.
 */
export type SkillVersionStatsWithConsumption = SkillVersionScoreSummary & {
  avgPromptTokens?: number;
  avgCompletionTokens?: number;
  failureCounts?: Record<string, number>;
};

export type SkillVersionViewWithStats = SkillVersionView & {
  stats: SkillVersionStatsWithConsumption;
  rollbackActor: 'auto' | 'manual' | null;
};

export async function listSkillVersionsWithStats(
  deps: Dependencies,
  params: {
    workspaceId?: string;
    graphId: string;
    nodeId: string;
    limit?: number;
  },
): Promise<SkillVersionViewWithStats[]> {
  const workspaceId = params.workspaceId ?? deps.config.workspaceId;
  const rows = await listSkillVersionRows(deps.db, {
    workspaceId,
    graphId: params.graphId,
    nodeId: params.nodeId,
    ...(params.limit === undefined ? {} : { limit: params.limit }),
  });
  const versionIds = rows.map((row) => row.id);
  const rollbackActorByVersion = new Map<string, 'auto' | 'manual'>();
  if (versionIds.length > 0) {
    const rollbackEvents = await deps.db
      .select()
      .from(skillVersionEvents)
      .where(
        and(
          eq(skillVersionEvents.workspaceId, workspaceId),
          eq(skillVersionEvents.graphId, params.graphId),
          eq(skillVersionEvents.nodeId, params.nodeId),
          eq(skillVersionEvents.kind, 'rolled_back'),
          inArray(skillVersionEvents.versionId, versionIds),
        ),
      )
      .orderBy(desc(skillVersionEvents.createdAt), desc(skillVersionEvents.id));
    for (const event of rollbackEvents) {
      if (event.versionId === null || event.versionId === undefined) continue;
      if (rollbackActorByVersion.has(event.versionId)) continue;
      rollbackActorByVersion.set(
        event.versionId,
        event.actor === 'auto' ? 'auto' : 'manual',
      );
    }
  }
  const out: SkillVersionViewWithStats[] = [];
  for (const row of rows) {
    const stats = await loadVersionStats(deps.db, {
      workspaceId,
      graphId: params.graphId,
      nodeId: params.nodeId,
      versionId: row.id,
      windowN: 100,
    });
    out.push({
      ...toSkillVersionView(row),
      rollbackActor:
        row.status === 'rolled_back' ? (rollbackActorByVersion.get(row.id) ?? null) : null,
      stats: {
        versionId: row.id,
        sampleCount: stats.sampleCount,
        successCount: stats.successCount,
        successRate: stats.successRate,
        ...(stats.meanDurationMs === undefined || stats.meanDurationMs === null
          ? {}
          : { avgDurationMs: stats.meanDurationMs }),
        ...(stats.meanModelCalls === undefined || stats.meanModelCalls === null
          ? {}
          : { avgModelCalls: stats.meanModelCalls }),
        ...(stats.meanPromptTokens === undefined || stats.meanPromptTokens === null
          ? {}
          : { avgPromptTokens: stats.meanPromptTokens }),
        ...(stats.meanCompletionTokens === undefined || stats.meanCompletionTokens === null
          ? {}
          : { avgCompletionTokens: stats.meanCompletionTokens }),
        ...(stats.failureCounts === undefined || stats.failureCounts === null
          ? {}
          : { failureCounts: { ...stats.failureCounts } }),
      },
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Pointer CAS
// ---------------------------------------------------------------------------

interface PointerCasParams {
  workspaceId: string;
  graphId: string;
  nodeId: string;
  newActiveVersionId: string | null;
  expectedEpoch?: number;
  expectedActiveVersionId?: string | null;
  now: Date;
  freeze?: boolean;
  freezeReason?: string;
  rolledBackToVersionId?: string | null;
}

interface PointerCasResult {
  row: SkillVersionPointerRow;
  previousActiveVersionId: string | null;
  previousEpoch: number;
  /** Full pointer snapshot before the CAS, used to undo a reserved pointer on draft failure. */
  previousPointer: SkillVersionPointerRow | null;
}

async function casPointer(
  db: RepositoryDb,
  params: PointerCasParams,
): Promise<PointerCasResult | null> {
  const current = await loadSkillVersionPointer(db, params);
  if (current === null) {
    if (params.expectedEpoch !== undefined && params.expectedEpoch !== 0) return null;
    if (
      params.expectedActiveVersionId !== undefined &&
      params.expectedActiveVersionId !== null
    ) {
      return null;
    }
    const inserted = await db
      .insert(skillVersionPointers)
      .values({
        workspaceId: params.workspaceId,
        graphId: params.graphId,
        nodeId: params.nodeId,
        activeVersionId: params.newActiveVersionId,
        epoch: 1,
        updatedAt: params.now,
        ...(params.freeze
          ? {
              evolutionFrozenAt: params.now,
              evolutionFrozenUntil: null,
              evolutionFrozenReason: params.freezeReason ?? null,
            }
          : {}),
        ...(params.rolledBackToVersionId === undefined
          ? {}
          : { rolledBackToVersionId: params.rolledBackToVersionId }),
      })
      .onConflictDoNothing({
        target: [
          skillVersionPointers.workspaceId,
          skillVersionPointers.graphId,
          skillVersionPointers.nodeId,
        ],
      })
      .returning();
    const row = inserted[0];
    if (row === undefined) return null;
    return {
      row,
      previousActiveVersionId: null,
      previousEpoch: 0,
      previousPointer: null,
    };
  }

  if (params.expectedEpoch !== undefined && current.epoch !== params.expectedEpoch) {
    return null;
  }
  if (
    params.expectedActiveVersionId !== undefined &&
    (current.activeVersionId ?? null) !== params.expectedActiveVersionId
  ) {
    return null;
  }

  const previousActiveVersionId = current.activeVersionId ?? null;
  const updated = await db
    .update(skillVersionPointers)
    .set({
      activeVersionId: params.newActiveVersionId,
      epoch: sql`${skillVersionPointers.epoch} + 1`,
      updatedAt: params.now,
      ...(params.freeze
        ? {
            evolutionFrozenAt: params.now,
            evolutionFrozenUntil: null,
            evolutionFrozenReason: params.freezeReason ?? null,
          }
        : {}),
      ...(params.rolledBackToVersionId === undefined
        ? {}
        : { rolledBackToVersionId: params.rolledBackToVersionId }),
    })
    .where(
      and(
        eq(skillVersionPointers.workspaceId, params.workspaceId),
        eq(skillVersionPointers.graphId, params.graphId),
        eq(skillVersionPointers.nodeId, params.nodeId),
        eq(skillVersionPointers.epoch, current.epoch),
        sql`${skillVersionPointers.activeVersionId} IS NOT DISTINCT FROM ${current.activeVersionId}`,
      ),
    )
    .returning();
  const row = updated[0];
  if (row === undefined) return null;
  return {
    row,
    previousActiveVersionId,
    previousEpoch: current.epoch,
    previousPointer: current,
  };
}

async function compensatePointer(
  db: RepositoryDb,
  params: {
    workspaceId: string;
    graphId: string;
    nodeId: string;
    /** The exact pointer value reserved by the losing CAS (`null` = restoreBase). */
    reservedActiveVersionId: string | null;
    /** The epoch the losing CAS won; only that reservation may be compensated. */
    reservedEpoch: number;
    /** Snapshot before the reservation; `null` means no pointer row existed. */
    previousPointer: SkillVersionPointerRow | null;
    now: Date;
  },
): Promise<void> {
  try {
    if (params.previousPointer === null) {
      await db
        .delete(skillVersionPointers)
        .where(
          and(
            eq(skillVersionPointers.workspaceId, params.workspaceId),
            eq(skillVersionPointers.graphId, params.graphId),
            eq(skillVersionPointers.nodeId, params.nodeId),
            eq(skillVersionPointers.epoch, params.reservedEpoch),
            sql`${skillVersionPointers.activeVersionId} IS NOT DISTINCT FROM ${params.reservedActiveVersionId}`,
          ),
        );
      return;
    }
    const previous = params.previousPointer;
    await db
      .update(skillVersionPointers)
      .set({
        activeVersionId: previous.activeVersionId,
        epoch: sql`${skillVersionPointers.epoch} + 1`,
        updatedAt: params.now,
        evolutionFrozenAt: previous.evolutionFrozenAt,
        evolutionFrozenUntil: previous.evolutionFrozenUntil,
        evolutionFrozenReason: previous.evolutionFrozenReason,
        rolledBackToVersionId: previous.rolledBackToVersionId,
      })
      .where(
        and(
          eq(skillVersionPointers.workspaceId, params.workspaceId),
          eq(skillVersionPointers.graphId, params.graphId),
          eq(skillVersionPointers.nodeId, params.nodeId),
          eq(skillVersionPointers.epoch, params.reservedEpoch),
          sql`${skillVersionPointers.activeVersionId} IS NOT DISTINCT FROM ${params.reservedActiveVersionId}`,
        ),
      );
  } catch {
    // Best-effort compensation: the original conflict is still reported to the caller.
  }
}

/**
 * Guard a `skill_versions.status` write so a reservation that has already been superseded by
 * a newer pointer epoch cannot overwrite the newer winner's status row.
 */
function pointerEpochCondition(
  workspaceId: string,
  graphId: string,
  nodeId: string,
  minEpoch: number,
  expectedActiveVersionId: string | null,
) {
  // `>=` lets a winner whose reservation was advanced by a later compensating CAS still write
  // its status row, while the active-id check keeps a genuinely superseded reservation out.
  return sql`EXISTS (
    SELECT 1 FROM "skill_version_pointers" p
    WHERE p."workspace_id" = ${workspaceId}
      AND p."graph_id" = ${graphId}
      AND p."node_id" = ${nodeId}
      AND p."epoch" >= ${minEpoch}
      AND p."active_version_id" IS NOT DISTINCT FROM ${expectedActiveVersionId}
  )`;
}

/**
 * P1-B: a non-null pointer active id is authoritative. If the draft no longer carries that
 * version package (or the row is not visibly `active` yet), another request holds an
 * uncommitted CAS reservation; fail closed instead of adopting/overwriting it.
 */
async function assertPointerMatchesDraft(
  deps: Dependencies,
  params: {
    workspaceId: string;
    graphId: string;
    nodeId: string;
    pointerBefore: SkillVersionPointerRow | null;
  },
): Promise<void> {
  if (params.pointerBefore === null) return;
  const activeVersionId = params.pointerBefore.activeVersionId ?? null;
  if (activeVersionId !== null) {
    const version = await loadSkillVersionRow(deps.db, params.workspaceId, activeVersionId);
    if (version === null || version.status !== 'active') {
      throw new SkillVersionPointerConflictError('检测到未提交的版本指针预留，请刷新后重试', {
        actualEpoch: params.pointerBefore.epoch,
        actualActiveVersionId: activeVersionId,
      });
    }
    return;
  }
  // A restoreBase reservation writes `active_version_id = null` before the draft loses its
  // variant. Any still-active row means that reservation has not committed yet.
  const activeRows = await deps.db
    .select({ id: skillVersions.id })
    .from(skillVersions)
    .where(
      and(
        eq(skillVersions.workspaceId, params.workspaceId),
        eq(skillVersions.graphId, params.graphId),
        eq(skillVersions.nodeId, params.nodeId),
        eq(skillVersions.status, 'active'),
      ),
    )
    .limit(1);
  if (activeRows.length > 0) {
    throw new SkillVersionPointerConflictError('检测到未提交的 restoreBase 指针预留，请刷新后重试', {
      actualEpoch: params.pointerBefore.epoch,
      actualActiveVersionId: null,
    });
  }
}

// ---------------------------------------------------------------------------
// Registration + lazy historical backfill
// ---------------------------------------------------------------------------

export interface RegisterVersionCandidateInput {
  workspaceId?: string;
  graphId: string;
  nodeId: string;
  variant: SkillVariantPackage;
  /** Precomputed `skillVariantHash(override)` when the caller already has it. */
  contentHash?: string;
  summary?: string;
  sourceProposalId?: string;
  parentVersionId?: string;
  skillId?: string;
  baseSkillVersion?: string;
  /** Draft node used to derive the exact variant override identity without an extra load. */
  node?: StepNode;
  /** Internal callers (restore/rollback preparation) may register a historical stable row. */
  status?: SkillVersionStatus;
  /** Internal preparation rows (pre-A3 historical targets) do not emit a registered event. */
  silent?: boolean;
  now?: Date;
}

export interface RegisterVersionCandidateResult {
  version: SkillVersionRow;
  inserted: boolean;
}

/**
 * Register an immutable content-addressed version row if absent (idempotent by
 * `(graph_id, node_id, content_hash)`), writing a `registered` audit event only on insert.
 */
export async function registerVersionCandidate(
  deps: Dependencies,
  input: RegisterVersionCandidateInput,
): Promise<RegisterVersionCandidateResult> {
  const workspaceId = input.workspaceId ?? deps.config.workspaceId;
  const variant = clonePackage(input.variant);
  let node = input.node;
  let contentHash = input.contentHash;
  if (contentHash === undefined) {
    if (node === undefined) {
      const draft = await deps.workbench.load(workspaceId, input.graphId);
      if (draft !== null) {
        const found = draft.graph.nodes.find((candidate) => candidate.id === input.nodeId);
        if (found !== undefined && found.nodeType === 'step') node = found;
      }
    }
    if (node === undefined || node.skillRef === undefined) {
      throw new Error(
        `cannot derive content hash for version on node "${input.nodeId}": step node / contentHash required`,
      );
    }
    contentHash = skillVariantHash(buildSkillVariantOverride(node, variant));
  }
  const versionId = computeSkillVersionId(input.graphId, input.nodeId, contentHash);
  const now = input.now ?? new Date();
  const inserted = await deps.db
    .insert(skillVersions)
    .values({
      id: versionId,
      workspaceId,
      graphId: input.graphId,
      nodeId: input.nodeId,
      contentHash,
      status: input.status ?? 'candidate',
      skillId: input.skillId ?? node?.skillRef?.skillId ?? null,
      baseSkillVersion: input.baseSkillVersion ?? node?.skillRef?.skillVersion ?? null,
      variant,
      summary: input.summary ?? null,
      sourceProposalId: input.sourceProposalId ?? null,
      parentVersionId: input.parentVersionId ?? null,
      createdAt: now,
    })
    .onConflictDoNothing({
      target: [skillVersions.graphId, skillVersions.nodeId, skillVersions.contentHash],
    })
    .returning();
  const insertedRow = inserted[0];
  if (insertedRow !== undefined) {
    if (input.silent === true) return { version: insertedRow, inserted: true };
    await recordSkillVersionEventIdempotent(deps.db, {
      id: `sve:registered:${input.graphId}:${input.nodeId}:${versionId}`,
      workspaceId,
      graphId: input.graphId,
      nodeId: input.nodeId,
      versionId,
      kind: 'registered',
      detail: {
        contentHash,
        ...(input.summary === undefined ? {} : { summary: input.summary }),
        ...(input.sourceProposalId === undefined
          ? {}
          : { sourceProposalId: input.sourceProposalId }),
      },
    });
    return { version: insertedRow, inserted: true };
  }
  const existing = await deps.db
    .select()
    .from(skillVersions)
    .where(
      and(
        eq(skillVersions.workspaceId, workspaceId),
        eq(skillVersions.graphId, input.graphId),
        eq(skillVersions.nodeId, input.nodeId),
        eq(skillVersions.contentHash, contentHash),
      ),
    )
    .limit(1);
  const row = existing[0];
  if (row === undefined) {
    throw new Error(`failed to load existing skill version for content hash ${contentHash}`);
  }
  return { version: row, inserted: false };
}

/**
 * Ensure a rollback target row exists and is a stable status (`retired`/`active`/`rolled_back`).
 *
 * Used by `restoreSkillEvolution` (historical `previousVariant`) and the L5 auto rollback's
 * applied-proposal fallback: the target content may predate A3 version registration.
 */
export async function ensureStableVersionForRollback(
  deps: Dependencies,
  params: {
    workspaceId?: string;
    graphId: string;
    nodeId: string;
    variant: SkillVariantPackage;
    contentHash?: string;
    node?: StepNode;
    now?: Date;
  },
): Promise<SkillVersionRow> {
  const workspaceId = params.workspaceId ?? deps.config.workspaceId;
  let node = params.node;
  let contentHash = params.contentHash;
  if (contentHash === undefined) {
    if (node === undefined) {
      const draft = await deps.workbench.load(workspaceId, params.graphId);
      if (draft !== null) {
        const found = draft.graph.nodes.find((candidate) => candidate.id === params.nodeId);
        if (found !== undefined && found.nodeType === 'step') node = found;
      }
    }
    if (node === undefined || node.skillRef === undefined) {
      throw new Error(`cannot derive content hash for rollback target on node "${params.nodeId}"`);
    }
    contentHash = skillVariantHash(buildSkillVariantOverride(node, params.variant));
  }
  const versionId = computeSkillVersionId(params.graphId, params.nodeId, contentHash);
  const existing = await loadSkillVersionRow(deps.db, workspaceId, versionId);
  if (existing !== null) {
    if (
      existing.status === 'active' ||
      existing.status === 'retired' ||
      existing.status === 'rolled_back'
    ) {
      return existing;
    }
    const now = params.now ?? new Date();
    const updated = await deps.db
      .update(skillVersions)
      .set({ status: 'retired', retiredAt: now })
      .where(eq(skillVersions.id, versionId))
      .returning();
    return updated[0] ?? { ...existing, status: 'retired', retiredAt: now };
  }
  const registered = await registerVersionCandidate(deps, {
    workspaceId,
    graphId: params.graphId,
    nodeId: params.nodeId,
    variant: params.variant,
    contentHash,
    node,
    status: 'retired',
    silent: true,
    ...(params.now === undefined ? {} : { now: params.now }),
  });
  return registered.version;
}

export interface BackfillHistoricalVersionsResult {
  changed: boolean;
  activeVersionId?: string;
  versionIds: string[];
}

/**
 * Lazy backfill for a node that has applied proposals but no pointer row yet (Wave 1 data
 * from before A3). Registers every applied proposal's proposed variant, makes the newest
 * `active` and the rest `retired`, and creates the pointer row. Never runs when any pointer
 * row already exists (explicit promote/retire/rollback decisions win).
 */
export async function backfillHistoricalAppliedProposals(
  deps: Dependencies,
  params: {
    workspaceId?: string;
    graphId: string;
    nodeId?: string;
    graph?: GraphIR;
    now?: Date;
  },
): Promise<BackfillHistoricalVersionsResult> {
  const workspaceId = params.workspaceId ?? deps.config.workspaceId;
  const now = params.now ?? new Date();
  if (params.nodeId !== undefined) {
    const pointer = await loadSkillVersionPointer(deps.db, {
      workspaceId,
      graphId: params.graphId,
      nodeId: params.nodeId,
    });
    if (pointer !== null) return { changed: false, versionIds: [] };
  }

  const scope = [
    eq(skillEvolutionProposals.workspaceId, workspaceId),
    eq(skillEvolutionProposals.graphId, params.graphId),
    eq(skillEvolutionProposals.status, 'applied'),
  ];
  if (params.nodeId !== undefined) scope.push(eq(skillEvolutionProposals.nodeId, params.nodeId));
  const proposals = await deps.db
    .select()
    .from(skillEvolutionProposals)
    .where(and(...scope))
    .orderBy(desc(skillEvolutionProposals.createdAt), desc(skillEvolutionProposals.id));
  if (proposals.length === 0) return { changed: false, versionIds: [] };

  let graph = params.graph;
  if (graph === undefined) {
    const draft = await deps.workbench.load(workspaceId, params.graphId);
    graph = draft?.graph;
  }
  if (graph === undefined) return { changed: false, versionIds: [] };

  const byNode = new Map<string, typeof proposals>();
  for (const proposal of proposals) {
    const list = byNode.get(proposal.nodeId) ?? [];
    list.push(proposal);
    byNode.set(proposal.nodeId, list);
  }

  let anyChanged = false;
  const allIds: string[] = [];
  let lastActiveId: string | undefined;

  for (const [nodeId, rows] of byNode) {
    const pointer = await loadSkillVersionPointer(deps.db, {
      workspaceId,
      graphId: params.graphId,
      nodeId,
    });
    if (pointer !== null) continue;
    const node = graph.nodes.find(
      (candidate): candidate is StepNode =>
        candidate.id === nodeId && candidate.nodeType === 'step',
    );
    if (node === undefined || node.skillRef === undefined) continue;
    const ids: string[] = [];
    for (const proposal of rows) {
      const variant = normalizePackage(proposal.proposedVariant);
      const registered = await registerVersionCandidate(deps, {
        workspaceId,
        graphId: params.graphId,
        nodeId,
        variant,
        node,
        summary: proposal.summary,
        sourceProposalId: proposal.id,
        now,
      });
      ids.push(registered.version.id);
      allIds.push(registered.version.id);
    }
    if (ids.length === 0) continue;
    const [activeId, ...retiredIdsRaw] = ids;
    if (activeId === undefined) continue;
    const retiredIds = [...new Set(retiredIdsRaw)].filter((id) => id !== activeId);
    const cas = await casPointer(deps.db, {
      workspaceId,
      graphId: params.graphId,
      nodeId,
      newActiveVersionId: activeId,
      expectedEpoch: 0,
      expectedActiveVersionId: null,
      now,
    });
    if (cas === null) continue;
    const epochGuard = pointerEpochCondition(
      workspaceId,
      params.graphId,
      nodeId,
      cas.row.epoch,
      activeId,
    );
    await deps.db
      .update(skillVersions)
      .set({ status: 'active', activatedAt: now, retiredAt: null })
      .where(and(eq(skillVersions.id, activeId), epochGuard));
    if (retiredIds.length > 0) {
      await deps.db
        .update(skillVersions)
        .set({ status: 'retired', retiredAt: now })
        .where(and(inArray(skillVersions.id, retiredIds), epochGuard));
    }
    lastActiveId = activeId;
    anyChanged = true;
  }

  return {
    changed: anyChanged,
    ...(lastActiveId === undefined ? {} : { activeVersionId: lastActiveId }),
    versionIds: allIds,
  };
}

// ---------------------------------------------------------------------------
// Promote / retire / rollback
// ---------------------------------------------------------------------------

export interface PromoteVersionParams {
  versionId: string;
  workspaceId?: string;
  graphId?: string;
  nodeId?: string;
  expectedEpoch?: number;
  expectedActiveVersionId?: string | null;
  baseRevision?: number;
  label?: string;
  actor?: 'auto' | 'manual';
  detail?: Record<string, unknown>;
  /** Preloaded draft node + revision (used by accept to keep its load/CAS sequence). */
  node?: StepNode;
  draftRevision?: number;
}

export interface VersionStateMutationResult {
  changed: boolean;
  version: SkillVersionView;
  mutate?: MutateWorkbenchResponse & { revision: number };
  revision?: number;
  pointer?: SkillVersionPointerRow;
  fromVersionId?: string | null;
  toVersionId?: string;
  epoch?: number;
}

export async function promoteVersion(
  deps: Dependencies,
  paramsOrVersionId: string | PromoteVersionParams,
  extra?: Partial<PromoteVersionParams>,
): Promise<VersionStateMutationResult> {
  const params: PromoteVersionParams =
    typeof paramsOrVersionId === 'string'
      ? { versionId: paramsOrVersionId, ...(extra ?? {}) }
      : paramsOrVersionId;
  const workspaceId = params.workspaceId ?? deps.config.workspaceId;
  const row = await loadSkillVersionRow(deps.db, workspaceId, params.versionId);
  if (
    row === null ||
    (params.graphId !== undefined && row.graphId !== params.graphId) ||
    (params.nodeId !== undefined && row.nodeId !== params.nodeId)
  ) {
    throw new SkillVersionNotFoundError(params.versionId);
  }

  const pointerBefore = await loadSkillVersionPointer(deps.db, {
    workspaceId,
    graphId: row.graphId,
    nodeId: row.nodeId,
  });
  if (
    params.expectedEpoch !== undefined &&
    (pointerBefore?.epoch ?? 0) !== params.expectedEpoch
  ) {
    throw new SkillVersionPointerConflictError('晋升版本前指针 epoch 已变化', {
      expectedEpoch: params.expectedEpoch,
      ...(pointerBefore === null
        ? {}
        : {
            actualEpoch: pointerBefore.epoch,
            actualActiveVersionId: pointerBefore.activeVersionId ?? null,
          }),
    });
  }
  if (
    params.expectedActiveVersionId !== undefined &&
    (pointerBefore?.activeVersionId ?? null) !== params.expectedActiveVersionId
  ) {
    throw new SkillVersionPointerConflictError('晋升版本前指针 active 已变化', {
      ...(pointerBefore === null
        ? {}
        : {
            actualEpoch: pointerBefore.epoch,
            actualActiveVersionId: pointerBefore.activeVersionId ?? null,
          }),
    });
  }
  if (row.status === 'active') {
    const pointer = pointerBefore;
    if (
      params.expectedEpoch !== undefined &&
      (pointer?.epoch ?? 0) !== params.expectedEpoch
    ) {
      throw new SkillVersionPointerConflictError('晋升已 active 版本时指针 epoch 已变化', {
        expectedEpoch: params.expectedEpoch,
        ...(pointer === null
          ? {}
          : {
              actualEpoch: pointer.epoch,
              actualActiveVersionId: pointer.activeVersionId ?? null,
            }),
      });
    }
    if (
      params.expectedActiveVersionId !== undefined &&
      (pointer?.activeVersionId ?? null) !== params.expectedActiveVersionId
    ) {
      throw new SkillVersionPointerConflictError('晋升已 active 版本时指针 active 已变化', {
        ...(pointer === null
          ? {}
          : {
              actualEpoch: pointer.epoch,
              actualActiveVersionId: pointer.activeVersionId ?? null,
            }),
      });
    }
    return {
      changed: false,
      version: toSkillVersionView(row),
      ...(pointer === null ? {} : { pointer, epoch: pointer.epoch }),
    };
  }
  if (row.status !== 'candidate' && row.status !== 'trial' && row.status !== 'canary') {
    throw new SkillVersionTransitionError(
      'invalid_version_transition',
      `版本状态 ${row.status} 不能 promote 为 active（retired/rolled_back 请使用 rollback）`,
    );
  }
  if (row.variant === null || row.variant === undefined) {
    throw new SkillVersionTransitionError(
      'missing_version_variant',
      `版本 ${row.id} 没有可应用的 variant 包`,
    );
  }

  let node = params.node;
  let draftRevision = params.draftRevision;
  if (node === undefined || draftRevision === undefined) {
    const draft = await deps.workbench.load(workspaceId, row.graphId);
    if (draft === null) throw new DraftMissing();
    if (params.baseRevision !== undefined && draft.revision !== params.baseRevision) {
      throw new RevisionConflict(draft.revision);
    }
    draftRevision = draft.revision;
    node = requireStepNode(draft.graph, row.nodeId);
  }
  await assertPointerMatchesDraft(deps, {
    workspaceId,
    graphId: row.graphId,
    nodeId: row.nodeId,
    pointerBefore,
  });

  const now = new Date();
  const cas = await casPointer(deps.db, {
    workspaceId,
    graphId: row.graphId,
    nodeId: row.nodeId,
    newActiveVersionId: row.id,
    expectedEpoch: pointerBefore?.epoch ?? 0,
    expectedActiveVersionId: pointerBefore?.activeVersionId ?? null,
    now,
  });
  if (cas === null) {
    const latest = await loadSkillVersionPointer(deps.db, {
      workspaceId,
      graphId: row.graphId,
      nodeId: row.nodeId,
    });
    throw new SkillVersionPointerConflictError('技能版本指针 CAS 失败（epoch 或 active 已变化）', {
      ...(params.expectedEpoch === undefined ? {} : { expectedEpoch: params.expectedEpoch }),
      ...(latest === null
        ? {}
        : {
            actualEpoch: latest.epoch,
            actualActiveVersionId: latest.activeVersionId ?? null,
          }),
    });
  }

  let applied: MutateWorkbenchResponse & { revision: number };
  try {
    const result = await mutateDraft(deps, {
      graphId: row.graphId,
      baseRevision: draftRevision,
      mutations: [
        {
          kind: 'updateStep',
          nodeId: row.nodeId,
          patch: {
            variant: buildSkillVariantOverride(node, normalizePackage(row.variant)),
          },
        },
      ],
      label: params.label ?? 'skill version promote',
    });
    if (result.revision === undefined) {
      throw new Error('mutateDraft did not return a revision');
    }
    applied = { ...result, revision: result.revision };
  } catch (error) {
    await compensatePointer(deps.db, {
      workspaceId,
      graphId: row.graphId,
      nodeId: row.nodeId,
      reservedActiveVersionId: row.id,
      reservedEpoch: cas.row.epoch,
      previousPointer: cas.previousPointer,
      now: new Date(),
    });
    throw error;
  }

  const now2 = new Date();
  const epochGuard = pointerEpochCondition(
    workspaceId,
    row.graphId,
    row.nodeId,
    cas.row.epoch,
    row.id,
  );
  const updated = await deps.db
    .update(skillVersions)
    .set({ status: 'active', activatedAt: now2, retiredAt: null })
    .where(and(eq(skillVersions.id, row.id), epochGuard))
    .returning();
  let updatedRow = updated[0];
  if (updatedRow === undefined) {
    const latest = await loadSkillVersionRow(deps.db, workspaceId, row.id);
    if (latest === null || latest.status !== 'active') {
      throw new SkillVersionPointerConflictError('版本晋升状态写回未生效（并发指针冲突）');
    }
    updatedRow = latest;
  }
  await deps.db
    .update(skillVersions)
    .set({ status: 'retired', retiredAt: now2 })
    .where(
      and(
        eq(skillVersions.workspaceId, workspaceId),
        eq(skillVersions.graphId, row.graphId),
        eq(skillVersions.nodeId, row.nodeId),
        eq(skillVersions.status, 'active'),
        ne(skillVersions.id, row.id),
        epochGuard,
      ),
    );

  await recordSkillVersionEventIdempotent(deps.db, {
    id: `sve:promoted:${row.graphId}:${row.nodeId}:${row.id}:${cas.previousActiveVersionId ?? ''}`,
    workspaceId,
    graphId: row.graphId,
    nodeId: row.nodeId,
    versionId: row.id,
    ...(cas.previousActiveVersionId === null
      ? {}
      : { baselineVersionId: cas.previousActiveVersionId }),
    kind: 'promoted',
    actor: params.actor ?? 'manual',
    detail: { ...(params.detail ?? {}) },
  });

  return {
    changed: true,
    version: toSkillVersionView(updatedRow),
    mutate: applied,
    revision: applied.revision,
    pointer: cas.row,
    fromVersionId: cas.previousActiveVersionId,
    toVersionId: row.id,
    epoch: cas.row.epoch,
  };
}

export interface RetireVersionParams {
  versionId: string;
  workspaceId?: string;
  graphId?: string;
  nodeId?: string;
  reason?: string;
  fallbackVersionId?: string;
  restoreBase?: boolean;
  expectedEpoch?: number;
  baseRevision?: number;
  actor?: 'auto' | 'manual';
  label?: string;
}

export async function retireVersion(
  deps: Dependencies,
  paramsOrVersionId: string | RetireVersionParams,
  extra?: Partial<RetireVersionParams>,
): Promise<VersionStateMutationResult> {
  const params: RetireVersionParams =
    typeof paramsOrVersionId === 'string'
      ? { versionId: paramsOrVersionId, ...(extra ?? {}) }
      : paramsOrVersionId;
  const workspaceId = params.workspaceId ?? deps.config.workspaceId;
  const row = await loadSkillVersionRow(deps.db, workspaceId, params.versionId);
  if (
    row === null ||
    (params.graphId !== undefined && row.graphId !== params.graphId) ||
    (params.nodeId !== undefined && row.nodeId !== params.nodeId)
  ) {
    throw new SkillVersionNotFoundError(params.versionId);
  }

  const now = new Date();
  if (row.status === 'retired') {
    return { changed: false, version: toSkillVersionView(row) };
  }
  if (row.status !== 'active') {
    // TOCTOU guard (P1-3): a concurrent promote may flip this row to `active` after the read
    // above. Never let the non-active retirement overwrite an active row without a fallback.
    const updated = await deps.db
      .update(skillVersions)
      .set({ status: 'retired', retiredAt: now })
      .where(
        and(
          eq(skillVersions.id, row.id),
          eq(skillVersions.workspaceId, workspaceId),
          ne(skillVersions.status, 'active'),
        ),
      )
      .returning();
    const updatedRow = updated[0];
    if (updatedRow === undefined) {
      const latest = await loadSkillVersionRow(deps.db, workspaceId, row.id);
      if (latest === null) throw new SkillVersionNotFoundError(row.id);
      if (latest.status === 'active') throw new ActiveFallbackRequiredError();
      if (latest.status === 'retired') {
        return { changed: false, version: toSkillVersionView(latest) };
      }
      throw new SkillVersionPointerConflictError('并发修改导致版本状态不再是可退休状态');
    }
    await recordSkillVersionEventIdempotent(deps.db, {
      id: `sve:retired:${row.graphId}:${row.nodeId}:${row.id}`,
      workspaceId,
      graphId: row.graphId,
      nodeId: row.nodeId,
      versionId: row.id,
      kind: 'retired',
      actor: params.actor ?? 'manual',
      detail: {
        ...(params.reason === undefined ? {} : { reason: params.reason }),
      },
    });
    return { changed: true, version: toSkillVersionView(updatedRow) };
  }

  if (
    (params.fallbackVersionId === undefined || params.fallbackVersionId === '') &&
    params.restoreBase !== true
  ) {
    throw new ActiveFallbackRequiredError();
  }
  if (params.fallbackVersionId !== undefined && params.fallbackVersionId !== '') {
    if (params.fallbackVersionId === row.id) {
      throw new SkillVersionTransitionError(
        'invalid_fallback_version',
        'fallbackVersionId 不能指向正在退休的 active 版本本身',
      );
    }
  }

  let fallbackRow: SkillVersionRow | null = null;
  if (params.fallbackVersionId !== undefined && params.fallbackVersionId !== '') {
    fallbackRow = await loadSkillVersionRow(deps.db, workspaceId, params.fallbackVersionId);
    if (
      fallbackRow === null ||
      fallbackRow.graphId !== row.graphId ||
      fallbackRow.nodeId !== row.nodeId
    ) {
      throw new SkillVersionNotFoundError(params.fallbackVersionId);
    }
    if (
      fallbackRow.status !== 'active' &&
      fallbackRow.status !== 'retired' &&
      fallbackRow.status !== 'rolled_back'
    ) {
      throw new SkillVersionTransitionError(
        'invalid_fallback_version',
        `fallbackVersionId 状态 ${fallbackRow.status} 不是稳定版本`,
      );
    }
    if (fallbackRow.variant === null || fallbackRow.variant === undefined) {
      throw new SkillVersionTransitionError(
        'missing_version_variant',
        `回退目标版本 ${fallbackRow.id} 没有可应用的 variant 包`,
      );
    }
  }

  // Block 3: read the pointer before the draft and refuse to retire a version that is no
  // longer the pointer's active one (a concurrent promote may have won since our row read).
  const pointerBefore = await loadSkillVersionPointer(deps.db, {
    workspaceId,
    graphId: row.graphId,
    nodeId: row.nodeId,
  });
  if (
    pointerBefore !== null &&
    (pointerBefore.activeVersionId ?? null) !== row.id
  ) {
    throw new SkillVersionPointerConflictError('退休版本已不是当前指针 active，拒绝误退休', {
      actualEpoch: pointerBefore.epoch,
      actualActiveVersionId: pointerBefore.activeVersionId ?? null,
    });
  }
  if (
    params.expectedEpoch !== undefined &&
    (pointerBefore?.epoch ?? 0) !== params.expectedEpoch
  ) {
    throw new SkillVersionPointerConflictError('退休 active 版本前指针 epoch 已变化', {
      expectedEpoch: params.expectedEpoch,
      ...(pointerBefore === null
        ? {}
        : {
            actualEpoch: pointerBefore.epoch,
            actualActiveVersionId: pointerBefore.activeVersionId ?? null,
          }),
    });
  }
  const draft = await deps.workbench.load(workspaceId, row.graphId);
  if (draft === null) throw new DraftMissing();
  if (params.baseRevision !== undefined && draft.revision !== params.baseRevision) {
    throw new RevisionConflict(draft.revision);
  }
  const node = requireStepNode(draft.graph, row.nodeId);
  await assertPointerMatchesDraft(deps, {
    workspaceId,
    graphId: row.graphId,
    nodeId: row.nodeId,
    pointerBefore,
  });
  // Two-phase protocol (P0-1): reserve the pointer FIRST, then touch the draft. A lost draft
  // write only compensates the exact reservation we own; we never overwrite a concurrent winner.
  const cas = await casPointer(deps.db, {
    workspaceId,
    graphId: row.graphId,
    nodeId: row.nodeId,
    newActiveVersionId: fallbackRow?.id ?? null,
    expectedEpoch: pointerBefore?.epoch ?? 0,
    expectedActiveVersionId: pointerBefore?.activeVersionId ?? null,
    now: new Date(),
    rolledBackToVersionId: fallbackRow?.id ?? null,
  });
  if (cas === null) {
    throw new SkillVersionPointerConflictError('退休 active 版本时指针 CAS 失败');
  }
  const mutation =
    fallbackRow === null
      ? { kind: 'updateStep' as const, nodeId: row.nodeId, patch: { variant: null } }
      : {
          kind: 'updateStep' as const,
          nodeId: row.nodeId,
          patch: {
            variant: buildSkillVariantOverride(
              node,
              normalizePackage(fallbackRow.variant ?? { skillMarkdown: '', scripts: {} }),
            ),
          },
        };
  let applied: MutateWorkbenchResponse & { revision: number };
  try {
    const result = await mutateDraft(deps, {
      graphId: row.graphId,
      baseRevision: draft.revision,
      mutations: [mutation],
      label: params.label ?? 'skill version retire',
    });
    if (result.revision === undefined) throw new Error('mutateDraft did not return a revision');
    applied = { ...result, revision: result.revision };
  } catch (error) {
    await compensatePointer(deps.db, {
      workspaceId,
      graphId: row.graphId,
      nodeId: row.nodeId,
      reservedActiveVersionId: fallbackRow?.id ?? null,
      reservedEpoch: cas.row.epoch,
      previousPointer: cas.previousPointer,
      now: new Date(),
    });
    throw error;
  }

  const now2 = new Date();
  const epochGuard = pointerEpochCondition(
    workspaceId,
    row.graphId,
    row.nodeId,
    cas.row.epoch,
    fallbackRow?.id ?? null,
  );
  const retiredUpdated = await deps.db
    .update(skillVersions)
    .set({ status: 'retired', retiredAt: now2 })
    .where(and(eq(skillVersions.id, row.id), epochGuard))
    .returning();
  let retiredRow = retiredUpdated[0];
  if (retiredRow === undefined) {
    const latest = await loadSkillVersionRow(deps.db, workspaceId, row.id);
    if (latest === null || latest.status !== 'retired') {
      throw new SkillVersionPointerConflictError('退休状态写回未生效（并发指针冲突）');
    }
    retiredRow = latest;
  }
  if (fallbackRow !== null) {
    await deps.db
      .update(skillVersions)
      .set({ status: 'active', activatedAt: now2, retiredAt: null })
      .where(and(eq(skillVersions.id, fallbackRow.id), epochGuard));
    // At most one active row per node, even after a concurrent compensation writes statuses.
    await deps.db
      .update(skillVersions)
      .set({ status: 'retired', retiredAt: now2 })
      .where(
        and(
          eq(skillVersions.workspaceId, workspaceId),
          eq(skillVersions.graphId, row.graphId),
          eq(skillVersions.nodeId, row.nodeId),
          eq(skillVersions.status, 'active'),
          ne(skillVersions.id, fallbackRow.id),
          epochGuard,
        ),
      );
  } else {
    // restoreBase/no-fallback retirement must not leave an orphan active row behind.
    await deps.db
      .update(skillVersions)
      .set({ status: 'retired', retiredAt: now2 })
      .where(
        and(
          eq(skillVersions.workspaceId, workspaceId),
          eq(skillVersions.graphId, row.graphId),
          eq(skillVersions.nodeId, row.nodeId),
          eq(skillVersions.status, 'active'),
          epochGuard,
        ),
      );
  }
  await recordSkillVersionEventIdempotent(deps.db, {
    id: `sve:retired:${row.graphId}:${row.nodeId}:${row.id}:${fallbackRow?.id ?? 'base'}`,
    workspaceId,
    graphId: row.graphId,
    nodeId: row.nodeId,
    versionId: row.id,
    ...(fallbackRow === null ? {} : { baselineVersionId: fallbackRow.id }),
    kind: 'retired',
    actor: params.actor ?? 'manual',
    detail: {
      ...(params.reason === undefined ? {} : { reason: params.reason }),
      ...(fallbackRow === null ? { restoreBase: true } : {}),
    },
  });

  return {
    changed: true,
    version: toSkillVersionView(retiredRow),
    mutate: applied,
    revision: applied.revision,
    pointer: cas.row,
    fromVersionId: row.id,
    ...(fallbackRow === null ? {} : { toVersionId: fallbackRow.id }),
    epoch: cas.row.epoch,
  };
}

export interface RollbackToVersionParams {
  workspaceId?: string;
  graphId: string;
  nodeId: string;
  targetVersionId: string;
  actor: 'manual' | 'auto';
  reasonCode: string;
  baseRevision?: number;
  expectedEpoch?: number;
  proposalId?: string;
  label?: string;
  freeze?: boolean;
  now?: Date;
  detail?: Record<string, unknown>;
  /** The active version known to the caller when no pointer row exists yet (Wave 1 fallback). */
  fromVersionId?: string | null;
}

export interface RollbackToVersionResult {
  changed: boolean;
  version: SkillVersionView;
  mutate?: MutateWorkbenchResponse & { revision: number };
  revision?: number;
  pointer?: SkillVersionPointerRow;
  fromVersionId?: string | null;
  toVersionId?: string;
  epoch?: number;
}

export async function rollbackToVersion(
  deps: Dependencies,
  params: RollbackToVersionParams,
): Promise<RollbackToVersionResult> {
  const workspaceId = params.workspaceId ?? deps.config.workspaceId;
  const row = await loadSkillVersionRow(deps.db, workspaceId, params.targetVersionId);
  if (
    row === null ||
    row.graphId !== params.graphId ||
    row.nodeId !== params.nodeId
  ) {
    throw new SkillVersionNotFoundError(params.targetVersionId);
  }
  if (row.status !== 'active' && row.status !== 'retired' && row.status !== 'rolled_back') {
    throw new SkillVersionTransitionError(
      'invalid_rollback_target',
      `只能回滚到 active/retired/rolled_back 版本，目标版本状态为 ${row.status}（未验证候选禁止回滚）`,
    );
  }
  if (row.variant === null || row.variant === undefined) {
    throw new SkillVersionTransitionError(
      'missing_version_variant',
      `回滚目标版本 ${row.id} 没有可应用的 variant 包`,
    );
  }

  const pointerBefore = await loadSkillVersionPointer(deps.db, {
    workspaceId,
    graphId: params.graphId,
    nodeId: params.nodeId,
  });
  if (
    params.expectedEpoch !== undefined &&
    (pointerBefore?.epoch ?? 0) !== params.expectedEpoch
  ) {
    throw new SkillVersionPointerConflictError('版本回滚前指针 epoch 已变化', {
      expectedEpoch: params.expectedEpoch,
      ...(pointerBefore === null
        ? {}
        : {
            actualEpoch: pointerBefore.epoch,
            actualActiveVersionId: pointerBefore.activeVersionId ?? null,
          }),
    });
  }
  if (pointerBefore?.activeVersionId === row.id) {
    return {
      changed: false,
      version: toSkillVersionView(row),
      pointer: pointerBefore,
      fromVersionId: row.id,
      toVersionId: row.id,
      epoch: pointerBefore.epoch,
    };
  }

  const draft = await deps.workbench.load(workspaceId, params.graphId);
  if (draft === null) throw new DraftMissing();
  if (params.baseRevision !== undefined && draft.revision !== params.baseRevision) {
    throw new RevisionConflict(draft.revision);
  }
  const node = requireStepNode(draft.graph, params.nodeId);
  await assertPointerMatchesDraft(deps, {
    workspaceId,
    graphId: params.graphId,
    nodeId: params.nodeId,
    pointerBefore,
  });

  // Two-phase protocol (P0-1): reserve the pointer before touching the draft. Losing the
  // draft CAS only compensates the exact epoch/active we reserved, never a concurrent winner.
  const now = params.now ?? new Date();
  const freeze = params.freeze ?? params.actor === 'auto';
  const cas = await casPointer(deps.db, {
    workspaceId,
    graphId: params.graphId,
    nodeId: params.nodeId,
    newActiveVersionId: row.id,
    expectedEpoch: pointerBefore?.epoch ?? 0,
    expectedActiveVersionId: pointerBefore?.activeVersionId ?? null,
    now,
    freeze,
    freezeReason: params.reasonCode,
    rolledBackToVersionId: row.id,
  });
  if (cas === null) {
    throw new SkillVersionPointerConflictError('版本回滚指针 CAS 失败');
  }

  let applied: MutateWorkbenchResponse & { revision: number };
  try {
    const result = await mutateDraft(deps, {
      graphId: params.graphId,
      baseRevision: draft.revision,
      mutations: [
        {
          kind: 'updateStep',
          nodeId: params.nodeId,
          patch: {
            variant: buildSkillVariantOverride(node, normalizePackage(row.variant)),
          },
        },
      ],
      label:
        params.label ??
        (params.actor === 'auto' ? 'skill auto rollback' : 'skill version rollback'),
    });
    if (result.revision === undefined) throw new Error('mutateDraft did not return a revision');
    applied = { ...result, revision: result.revision };
  } catch (error) {
    await compensatePointer(deps.db, {
      workspaceId,
      graphId: params.graphId,
      nodeId: params.nodeId,
      reservedActiveVersionId: row.id,
      reservedEpoch: cas.row.epoch,
      previousPointer: cas.previousPointer,
      now: new Date(),
    });
    throw error;
  }

  const now2 = params.now ?? new Date();
  const previousActive = cas.previousActiveVersionId ?? params.fromVersionId ?? null;
  const epochGuard = pointerEpochCondition(
    workspaceId,
    params.graphId,
    params.nodeId,
    cas.row.epoch,
    row.id,
  );
  if (previousActive !== null && previousActive !== row.id) {
    await deps.db
      .update(skillVersions)
      .set({ status: 'rolled_back' })
      .where(
        and(
          eq(skillVersions.workspaceId, workspaceId),
          eq(skillVersions.graphId, params.graphId),
          eq(skillVersions.nodeId, params.nodeId),
          eq(skillVersions.id, previousActive),
          epochGuard,
        ),
      );
  }
  const updated = await deps.db
    .update(skillVersions)
    .set({ status: 'active', activatedAt: now2, retiredAt: null })
    .where(and(eq(skillVersions.id, row.id), epochGuard))
    .returning();
  let updatedRow = updated[0];
  if (updatedRow === undefined) {
    const latest = await loadSkillVersionRow(deps.db, workspaceId, row.id);
    if (latest === null || latest.status !== 'active') {
      throw new SkillVersionPointerConflictError('版本回滚状态写回未生效（并发指针冲突）');
    }
    updatedRow = latest;
  }
  // At most one active row per node: a compensation may have resurrected an older active row.
  await deps.db
    .update(skillVersions)
    .set({ status: 'retired', retiredAt: now2 })
    .where(
      and(
        eq(skillVersions.workspaceId, workspaceId),
        eq(skillVersions.graphId, params.graphId),
        eq(skillVersions.nodeId, params.nodeId),
        eq(skillVersions.status, 'active'),
        ne(skillVersions.id, row.id),
        epochGuard,
      ),
    );

  const eventVersionId = previousActive ?? row.id;
  const baseRollbackEventId = skillVersionRollbackEventId({
    graphId: params.graphId,
    nodeId: params.nodeId,
    versionId: eventVersionId,
    baselineVersionId: row.id,
  });
  await recordSkillVersionEventIdempotent(deps.db, {
    id:
      params.actor === 'manual'
        ? `${baseRollbackEventId}:epoch${cas.row.epoch}`
        : baseRollbackEventId,
    workspaceId,
    graphId: params.graphId,
    nodeId: params.nodeId,
    versionId: eventVersionId,
    baselineVersionId: row.id,
    kind: 'rolled_back',
    actor: params.actor,
    detail: {
      reason: params.reasonCode,
      ...(params.detail ?? {}),
      restoredContentHash: row.contentHash,
      ...(freeze ? { frozen: true } : {}),
    },
  });

  if (params.proposalId !== undefined && params.proposalId !== '') {
    await deps.db
      .update(skillEvolutionProposals)
      .set({ status: 'rolled_back' })
      .where(
        and(
          eq(skillEvolutionProposals.workspaceId, workspaceId),
          eq(skillEvolutionProposals.id, params.proposalId),
        ),
      );
  }

  return {
    changed: true,
    version: toSkillVersionView(updatedRow),
    mutate: applied,
    revision: applied.revision,
    pointer: cas.row,
    fromVersionId: previousActive,
    toVersionId: row.id,
    epoch: cas.row.epoch,
  };
}

// ---------------------------------------------------------------------------
// Version read-model decoration for GET /workbench/evolution state
// ---------------------------------------------------------------------------

function frozenStateFromPointer(
  pointer: SkillVersionPointerRow | null,
  now: Date,
): SkillEvolutionFrozenState | undefined {
  if (pointer === null || pointer.evolutionFrozenAt === null || pointer.evolutionFrozenAt === undefined) {
    return undefined;
  }
  const untilRaw = pointer.evolutionFrozenUntil;
  const until =
    untilRaw === null || untilRaw === undefined
      ? null
      : untilRaw instanceof Date
        ? untilRaw
        : new Date(untilRaw);
  if (until !== null && until.getTime() <= now.getTime()) return undefined;
  const frozenAt =
    pointer.evolutionFrozenAt instanceof Date
      ? pointer.evolutionFrozenAt
      : new Date(pointer.evolutionFrozenAt);
  return {
    frozenAt: frozenAt.toISOString(),
    ...(until === null ? {} : { frozenUntil: until.toISOString() }),
    ...(pointer.evolutionFrozenReason === null || pointer.evolutionFrozenReason === undefined
      ? {}
      : { reason: pointer.evolutionFrozenReason }),
    epoch: pointer.epoch,
  };
}

/**
 * Fill `activeVersion / versions / trial / lastRollback / frozen` onto node states for the
 * canvas read model without touching `skill-evolve-guard.ts`. Missing #107 tables (minimal
 * test fixture schemas) degrade to the original states untouched.
 */
export async function decorateVersionNodeStates(
  deps: Dependencies,
  graph: GraphIR,
  states: Record<string, SkillEvolutionNodeState>,
): Promise<Record<string, SkillEvolutionNodeState>> {
  const workspaceId = deps.config.workspaceId;
  const graphId = graph.graphId;
  const now = new Date();
  let versionRows: SkillVersionRow[];
  let pointerRows: SkillVersionPointerRow[];
  let trialRows: SkillVersionTrialRow[];
  let rollbackRows: SkillVersionEventRow[];
  try {
    [versionRows, pointerRows, trialRows, rollbackRows] = await Promise.all([
      deps.db
        .select()
        .from(skillVersions)
        .where(
          and(eq(skillVersions.workspaceId, workspaceId), eq(skillVersions.graphId, graphId)),
        )
        .orderBy(desc(skillVersions.createdAt), desc(skillVersions.id)),
      deps.db
        .select()
        .from(skillVersionPointers)
        .where(
          and(
            eq(skillVersionPointers.workspaceId, workspaceId),
            eq(skillVersionPointers.graphId, graphId),
          ),
        ),
      deps.db
        .select()
        .from(skillVersionTrials)
        .where(
          and(
            eq(skillVersionTrials.workspaceId, workspaceId),
            eq(skillVersionTrials.graphId, graphId),
          ),
        )
        .orderBy(desc(skillVersionTrials.createdAt), desc(skillVersionTrials.id)),
      deps.db
        .select()
        .from(skillVersionEvents)
        .where(
          and(
            eq(skillVersionEvents.workspaceId, workspaceId),
            eq(skillVersionEvents.graphId, graphId),
            eq(skillVersionEvents.kind, 'rolled_back'),
          ),
        )
        .orderBy(desc(skillVersionEvents.createdAt), desc(skillVersionEvents.id)),
    ]);
  } catch (error) {
    if (isOptionalVersionSchemaError(error)) return states;
    throw error;
  }

  const versionsByNode = new Map<string, SkillVersionRow[]>();
  for (const row of versionRows) {
    const list = versionsByNode.get(row.nodeId) ?? [];
    list.push(row);
    versionsByNode.set(row.nodeId, list);
  }
  const pointerByNode = new Map<string, SkillVersionPointerRow>();
  for (const row of pointerRows) pointerByNode.set(row.nodeId, row);
  const newestTrialByNode = new Map<string, SkillVersionTrialRow>();
  for (const row of trialRows) {
    if (!newestTrialByNode.has(row.nodeId)) newestTrialByNode.set(row.nodeId, row);
  }
  const lastRollbackByNode = new Map<string, SkillVersionEventRow>();
  for (const row of rollbackRows) {
    if (!lastRollbackByNode.has(row.nodeId)) lastRollbackByNode.set(row.nodeId, row);
  }

  const stepNodeIds = new Set(
    graph.nodes.filter((node) => node.nodeType === 'step').map((node) => node.id),
  );
  const candidates = new Set<string>([
    ...stepNodeIds,
    ...versionsByNode.keys(),
    ...pointerByNode.keys(),
    ...newestTrialByNode.keys(),
    ...lastRollbackByNode.keys(),
  ]);

  for (const nodeId of candidates) {
    const nodeVersions = versionsByNode.get(nodeId) ?? [];
    const pointer = pointerByNode.get(nodeId) ?? null;
    const trial = newestTrialByNode.get(nodeId);
    const rollback = lastRollbackByNode.get(nodeId);
    const frozen = frozenStateFromPointer(pointer, now);
    const activeRow =
      pointer?.activeVersionId === null || pointer?.activeVersionId === undefined
        ? undefined
        : nodeVersions.find((row) => row.id === pointer.activeVersionId);
    if (
      activeRow === undefined &&
      nodeVersions.length === 0 &&
      trial === undefined &&
      rollback === undefined &&
      frozen === undefined
    ) {
      continue;
    }
    const state = states[nodeId] ?? { unreadCount: 0 };
    if (activeRow !== undefined) state.activeVersion = toSkillVersionView(activeRow);
    if (nodeVersions.length > 0) {
      state.versions = nodeVersions.slice(0, 20).map(toSkillVersionView);
    }
    if (trial !== undefined) state.trial = toSkillVersionTrialView(trial);
    if (rollback !== undefined) state.lastRollback = toSkillVersionEventView(rollback);
    if (frozen !== undefined) state.frozen = frozen;
    if (
      state.applied !== undefined ||
      state.pending !== undefined ||
      state.running !== undefined ||
      state.latestAttempt !== undefined ||
      state.attempts !== undefined ||
      (state.unreadCount ?? 0) > 0 ||
      state.activeVersion !== undefined ||
      state.versions !== undefined ||
      state.trial !== undefined ||
      state.lastRollback !== undefined ||
      state.frozen !== undefined
    ) {
      states[nodeId] = state;
    }
  }
  return states;
}

// Keep TypeScript happy about the imported contract types re-used by converters/typing.
export type {
  SkillEvolutionFrozenState,
  SkillVersionPointer,
  SkillVersionTrialView,
  SkillVersionView,
};
