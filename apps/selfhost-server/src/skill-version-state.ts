import { and, desc, eq, getTableColumns, inArray, ne, or, sql } from 'drizzle-orm';
import { scrubAnyRunText } from '@secondloop/adapters-selfhost';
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
  type SkillVariantApplySummary,
  type SkillVersionEvent,
  type SkillVersionOrigin,
  type SkillVersionPointer,
  type SkillVersionRestoreEvent,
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
// Issue #152: human-readable version summaries
// ---------------------------------------------------------------------------

/** Hard cap on a stored `skill_versions.summary`, in Unicode code points. */
export const SKILL_VERSION_SUMMARY_MAX_CHARS = 300;

/**
 * Clean and safely truncate an operator/model-supplied change summary for
 * `skill_versions.summary` (Issue #152).
 *
 * - Scrubs credentials first with the cross-run scrubber `scrubAnyRunText` (credential-shaped
 *   patterns plus every active run's registered plaintext secrets). Scrubbing unconditionally
 *   *before* truncation is load-bearing: a 20-char non-pattern secret sitting near the 300-char
 *   boundary must be redacted whole, otherwise truncation would leave a 19-char prefix that no
 *   later scrub can match. This is the single choke point that also covers the manual
 *   `POST /workbench/mutations` `changeSummary` path, so no un-scrubbed text ever reaches the DB.
 * - Collapses every run of whitespace (newlines, tabs, NBSP, ...) to one space and drops C0/C1
 *   control characters, so a multi-line AI blurb becomes a single readable line.
 * - Truncates to ≤ {@link SKILL_VERSION_SUMMARY_MAX_CHARS} code points (never splitting a
 *   surrogate pair, unlike `String#slice`) instead of bytes, matching the ≤ 300 「字」 budget.
 * - Returns `undefined` for an empty/whitespace-only input so the column keeps its `null`
 *   fallback rather than storing an empty string.
 */
export function sanitizeSkillVersionSummary(
  input: string | null | undefined,
): string | undefined {
  if (input === null || input === undefined) return undefined;
  if (typeof input !== 'string') return undefined;
  // Scrub first, then normalise whitespace / truncate, so the redaction marker cannot be split.
  const scrubbed = scrubAnyRunText(input);
  const cleaned = scrubbed
    .replace(/[\u0000-\u001F\u007F-\u009F]/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
  if (cleaned === '') return undefined;
  const codePoints = Array.from(cleaned);
  return codePoints.length > SKILL_VERSION_SUMMARY_MAX_CHARS
    ? codePoints.slice(0, SKILL_VERSION_SUMMARY_MAX_CHARS).join('')
    : cleaned;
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
    origin: row.origin,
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

export type SkillVersionRowWithSeq = SkillVersionRow & {
  /** Node-local, immutable 1-based ordinal in `(created_at asc, id asc)` order. */
  versionNumber: number;
  /** The node's true total version count, independent of `limit`/`origin`. */
  totalVersions: number;
};

export async function listSkillVersionRows(
  db: RepositoryDb,
  params: {
    workspaceId: string;
    graphId: string;
    nodeId: string;
    limit?: number;
    /** Issue #146: optional source filter for `GET /workbench/evolution/versions`. */
    origin?: SkillVersionOrigin;
  },
): Promise<SkillVersionRowWithSeq[]> {
  // Issue #152: compute the immutable node-local ordinal `versionNumber` and the node total
  // `totalVersions` with a window function OVER THE WHOLE NODE HISTORY — before `limit` and the
  // `origin` filter are applied — and never keyed on the mutable `status`, so a version keeps its
  // ordinal forever as it moves candidate → active → retired. Same-millisecond rows are broken
  // deterministically by `id asc`. The outer query then applies the `origin` filter and `limit`.
  const ranked = db
    .select({
      ...getTableColumns(skillVersions),
      versionNumber: sql<number>`(row_number() over (partition by ${skillVersions.nodeId} order by ${skillVersions.createdAt} asc, ${skillVersions.id} asc))::int`.as(
        'version_number',
      ),
      totalVersions: sql<number>`(count(*) over (partition by ${skillVersions.nodeId}))::int`.as(
        'total_versions',
      ),
    })
    .from(skillVersions)
    .where(
      and(
        eq(skillVersions.workspaceId, params.workspaceId),
        eq(skillVersions.graphId, params.graphId),
        eq(skillVersions.nodeId, params.nodeId),
      ),
    )
    .as('ranked_skill_versions');

  const filtered =
    params.origin === undefined
      ? db.select().from(ranked)
      : db.select().from(ranked).where(eq(ranked.origin, params.origin));

  return await filtered
    .orderBy(desc(ranked.createdAt), desc(ranked.id))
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

export interface SkillVersionsWithStatsResult {
  versions: SkillVersionViewWithStats[];
  /** The node's true total version count, independent of `limit`/`origin`. */
  totalVersions: number;
  /** Bounded recent restore events, newest first (Issue #152). */
  events: SkillVersionRestoreEvent[];
}

/** Bound on the restore-event timeline returned with the versions list (Issue #152). */
const SKILL_VERSION_RESTORE_EVENT_LIMIT = 20;

async function countNodeVersions(
  db: RepositoryDb,
  params: { workspaceId: string; graphId: string; nodeId: string },
): Promise<number> {
  const rows = await db
    .select({ count: sql<number>`(count(*))::int` })
    .from(skillVersions)
    .where(
      and(
        eq(skillVersions.workspaceId, params.workspaceId),
        eq(skillVersions.graphId, params.graphId),
        eq(skillVersions.nodeId, params.nodeId),
      ),
    );
  return rows[0]?.count ?? 0;
}

/**
 * Map the requested versions of a node to their immutable `(created_at asc, id asc)` ordinal.
 *
 * The window function still computes over the WHOLE node history (so an ordinal never depends on
 * which rows we look up), but the outer `WHERE id = ANY(...)` only returns the handful of versions
 * the restore timeline actually references instead of every version on the node (Issue #152).
 */
async function loadNodeVersionOrdinals(
  db: RepositoryDb,
  params: { workspaceId: string; graphId: string; nodeId: string },
  versionIds: readonly string[],
): Promise<Map<string, number>> {
  if (versionIds.length === 0) return new Map();
  const ranked = db
    .select({
      id: skillVersions.id,
      versionNumber:
        sql<number>`(row_number() over (partition by ${skillVersions.nodeId} order by ${skillVersions.createdAt} asc, ${skillVersions.id} asc))::int`.as(
          'version_number',
        ),
    })
    .from(skillVersions)
    .where(
      and(
        eq(skillVersions.workspaceId, params.workspaceId),
        eq(skillVersions.graphId, params.graphId),
        eq(skillVersions.nodeId, params.nodeId),
      ),
    )
    .as('ranked_node_versions');
  const rows = await db
    .select()
    .from(ranked)
    .where(inArray(ranked.id, [...versionIds]));
  return new Map(rows.map((row) => [row.id, row.versionNumber]));
}

/**
 * Build the node's bounded restore timeline (Issue #152) from the append-only
 * `skill_version_events`: `rolled_back` events map to `rolled_back`, and `retired` events whose
 * `detail.restoreBase === true` map to `restored_base`. Newest first, capped at
 * {@link SKILL_VERSION_RESTORE_EVENT_LIMIT}.
 */
async function listSkillVersionRestoreEvents(
  deps: Dependencies,
  params: { workspaceId: string; graphId: string; nodeId: string },
): Promise<SkillVersionRestoreEvent[]> {
  const eventRows = await deps.db
    .select()
    .from(skillVersionEvents)
    .where(
      and(
        eq(skillVersionEvents.workspaceId, params.workspaceId),
        eq(skillVersionEvents.graphId, params.graphId),
        eq(skillVersionEvents.nodeId, params.nodeId),
        or(
          eq(skillVersionEvents.kind, 'rolled_back'),
          and(
            eq(skillVersionEvents.kind, 'retired'),
            sql`${skillVersionEvents.detail} ->> 'restoreBase' = 'true'`,
          ),
        ),
      ),
    )
    .orderBy(desc(skillVersionEvents.createdAt), desc(skillVersionEvents.id))
    .limit(SKILL_VERSION_RESTORE_EVENT_LIMIT);
  if (eventRows.length === 0) return [];
  // Collect only the version ids the timeline references, then map their full-history ordinals.
  const referencedIds = new Set<string>();
  for (const event of eventRows) {
    if (event.versionId !== null && event.versionId !== undefined) referencedIds.add(event.versionId);
    if (event.kind !== 'retired' && event.baselineVersionId !== null && event.baselineVersionId !== undefined) {
      referencedIds.add(event.baselineVersionId);
    }
  }
  const ordinalById = await loadNodeVersionOrdinals(deps.db, params, [...referencedIds]);
  return eventRows.map((event) => {
    const detail = (event.detail ?? {}) as Record<string, unknown>;
    const reason = typeof detail['reason'] === 'string' ? detail['reason'] : undefined;
    const restoreBase = event.kind === 'retired';
    const targetVersionId = restoreBase ? undefined : (event.baselineVersionId ?? undefined);
    let sourceVersionId = event.versionId ?? undefined;
    // Issue #152 review: restoring from the initial default (no previous active version) records
    // the target as the event's `versionId`, which would surface as a misleading V2 → V2. When the
    // source equals the target there is no distinct source, so omit both source fields.
    if (
      sourceVersionId !== undefined &&
      targetVersionId !== undefined &&
      sourceVersionId === targetVersionId
    ) {
      sourceVersionId = undefined;
    }
    const targetVersionNumber =
      targetVersionId === undefined ? undefined : ordinalById.get(targetVersionId);
    const sourceVersionNumber =
      sourceVersionId === undefined ? undefined : ordinalById.get(sourceVersionId);
    return {
      id: event.id,
      kind: restoreBase ? 'restored_base' : 'rolled_back',
      createdAt: isoString(event.createdAt),
      ...(targetVersionId === undefined ? {} : { targetVersionId }),
      ...(targetVersionNumber === undefined ? {} : { targetVersionNumber }),
      ...(sourceVersionId === undefined ? {} : { sourceVersionId }),
      ...(sourceVersionNumber === undefined ? {} : { sourceVersionNumber }),
      ...(event.actor === null || event.actor === undefined
        ? {}
        : { actor: event.actor === 'auto' ? ('auto' as const) : ('manual' as const) }),
      ...(reason === undefined ? {} : { reason }),
    };
  });
}

export async function listSkillVersionsWithStats(
  deps: Dependencies,
  params: {
    workspaceId?: string;
    graphId: string;
    nodeId: string;
    limit?: number;
    /** Issue #146: filter by source origin. */
    origin?: SkillVersionOrigin;
  },
): Promise<SkillVersionsWithStatsResult> {
  const workspaceId = params.workspaceId ?? deps.config.workspaceId;
  const rows = await listSkillVersionRows(deps.db, {
    workspaceId,
    graphId: params.graphId,
    nodeId: params.nodeId,
    ...(params.limit === undefined ? {} : { limit: params.limit }),
    ...(params.origin === undefined ? {} : { origin: params.origin }),
  });
  // The window count on each row already reflects the whole node; fall back to a count query when
  // `origin` filtering left the page empty so `totalVersions` stays accurate.
  const totalVersions =
    rows.length > 0
      ? rows[0]!.totalVersions
      : await countNodeVersions(deps.db, {
          workspaceId,
          graphId: params.graphId,
          nodeId: params.nodeId,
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
      versionNumber: row.versionNumber,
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
  const events = await listSkillVersionRestoreEvents(deps, {
    workspaceId,
    graphId: params.graphId,
    nodeId: params.nodeId,
  });
  return { versions: out, totalVersions, events };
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
  options: { throwOnError?: boolean } = {},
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
  } catch (error) {
    // Best-effort by default (old callers still get the original conflict). Callers that must
    // surface a freeze/pointer rollback failure (restoreLinkage / compensateAll / sync) pass
    // `throwOnError: true` so the failure is collected into an AggregateError upstream.
    if (options.throwOnError === true) throw error;
  }
}

/**
 * Guard a `skill_versions.status` write so a reservation that has already been superseded by
 * a newer pointer epoch cannot overwrite the newer winner's status row.
 */
export function pointerEpochCondition(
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
 * Issue #146: post-activation linkage for a *manual* baseline landing (accept / promote / restore).
 * Same-node `auto_evolution` pending proposals expire, in-flight trials are cancelled and any
 * auto-rollback freeze is lifted, so a manual baseline is never left frozen or shadowed by stale
 * automation. Idempotent; returns the ids it changed for {@link SkillVariantApplySummary}.
 */
async function applyManualActivationLinkage(
  deps: Dependencies,
  params: {
    workspaceId: string;
    graphId: string;
    nodeId: string;
    versionId: string;
    now: Date;
    supersedeProposals?: boolean;
    cancelTrials?: boolean;
    liftFreeze?: boolean;
    /** Reason stamped on superseded pending proposals (default `superseded_by_user_edit`). */
    expiredReason?: string;
    /** Do not cancel the trial whose `candidate_version_id` is this version (accept keeps its own). */
    excludeTrialVersionId?: string;
  },
): Promise<{
  expiredProposalIds: string[];
  cancelledTrialIds: string[];
  unfrozen: boolean;
}> {
  const { workspaceId, graphId, nodeId, versionId, now } = params;
  const supersedeProposals = params.supersedeProposals ?? true;
  const cancelTrials = params.cancelTrials ?? true;
  const liftFreeze = params.liftFreeze ?? true;
  const expiredReason = params.expiredReason ?? 'superseded_by_user_edit';
  const excludeTrialVersionId = params.excludeTrialVersionId;
  const expiredProposalIds: string[] = [];
  const cancelledTrialIds: string[] = [];
  let unfrozen = false;
  if (supersedeProposals) {
    const pendingAuto = await deps.db
      .select({ id: skillEvolutionProposals.id })
      .from(skillEvolutionProposals)
      .where(
        and(
          eq(skillEvolutionProposals.workspaceId, workspaceId),
          eq(skillEvolutionProposals.graphId, graphId),
          eq(skillEvolutionProposals.nodeId, nodeId),
          eq(skillEvolutionProposals.status, 'pending'),
          eq(skillEvolutionProposals.origin, 'auto_evolution'),
        ),
      );
    if (pendingAuto.length > 0) {
      await deps.db
        .update(skillEvolutionProposals)
        .set({ status: 'superseded', expiredReason })
        .where(
          and(
            eq(skillEvolutionProposals.workspaceId, workspaceId),
            eq(skillEvolutionProposals.graphId, graphId),
            eq(skillEvolutionProposals.nodeId, nodeId),
            eq(skillEvolutionProposals.status, 'pending'),
            eq(skillEvolutionProposals.origin, 'auto_evolution'),
          ),
        );
      for (const row of pendingAuto) expiredProposalIds.push(row.id);
    }
  }
  if (cancelTrials) {
    const trialScope = [
      eq(skillVersionTrials.workspaceId, workspaceId),
      eq(skillVersionTrials.graphId, graphId),
      eq(skillVersionTrials.nodeId, nodeId),
      inArray(skillVersionTrials.status, ['pending', 'running']),
      ...(excludeTrialVersionId === undefined
        ? []
        : [ne(skillVersionTrials.candidateVersionId, excludeTrialVersionId)]),
    ];
    const runningTrials = await deps.db
      .select({ id: skillVersionTrials.id })
      .from(skillVersionTrials)
      .where(and(...trialScope));
    if (runningTrials.length > 0) {
      await deps.db
        .update(skillVersionTrials)
        .set({ status: 'cancelled', finishedAt: now })
        .where(and(...trialScope));
      for (const row of runningTrials) cancelledTrialIds.push(row.id);
    }
  }
  if (liftFreeze) {
    // Only a pointer that actually carries a freeze should report `unfrozen`.
    const pointer = await loadSkillVersionPointer(deps.db, {
      workspaceId,
      graphId,
      nodeId,
    });
    const hasFreeze =
      pointer !== null &&
      ((pointer.evolutionFrozenAt !== null && pointer.evolutionFrozenAt !== undefined) ||
        (pointer.evolutionFrozenReason !== null && pointer.evolutionFrozenReason !== undefined));
    if (hasFreeze) {
      const cleared = await deps.db
        .update(skillVersionPointers)
        .set({
          evolutionFrozenAt: null,
          evolutionFrozenUntil: null,
          evolutionFrozenReason: null,
          updatedAt: now,
        })
        .where(
          and(
            eq(skillVersionPointers.workspaceId, workspaceId),
            eq(skillVersionPointers.graphId, graphId),
            eq(skillVersionPointers.nodeId, nodeId),
            eq(skillVersionPointers.activeVersionId, versionId),
          ),
        )
        .returning({ nodeId: skillVersionPointers.nodeId });
      if (cleared.length > 0) unfrozen = true;
    }
  }
  return { expiredProposalIds, cancelledTrialIds, unfrozen };
}

export interface VersionStatusSnapshot {
  id: string;
  nodeId: string;
  status: SkillVersionStatus;
  origin: SkillVersionOrigin;
  activatedAt: Date | null;
  retiredAt: Date | null;
}

async function snapshotNodeVersionRows(
  deps: Dependencies,
  workspaceId: string,
  graphId: string,
  nodeId: string,
): Promise<VersionStatusSnapshot[]> {
  const rows = await deps.db
    .select()
    .from(skillVersions)
    .where(
      and(
        eq(skillVersions.workspaceId, workspaceId),
        eq(skillVersions.graphId, graphId),
        eq(skillVersions.nodeId, nodeId),
      ),
    );
  return rows.map((row) => ({
    id: row.id,
    nodeId,
    status: row.status,
    origin: row.origin,
    activatedAt: row.activatedAt ?? null,
    retiredAt: row.retiredAt ?? null,
  }));
}

/**
 * Restore version rows to snapshots without tripping the single-active partial unique index: per
 * node, first demote every snapshot-non-active row, then activate AT MOST ONE snapshot-active row
 * (preferring `preferredActiveId` when it belongs to that node), downgrading any other snapshot-
 * active rows to `retired`. Per-step failures are collected and re-thrown as an `AggregateError`
 * (never silently swallowed).
 */
export async function restoreVersionSnapshots(
  deps: Dependencies,
  snapshots: VersionStatusSnapshot[],
  preferredActiveId: string | null,
  context: string,
): Promise<void> {
  const errors: unknown[] = [];
  const groups = new Map<string, VersionStatusSnapshot[]>();
  for (const snapshot of snapshots) {
    const group = groups.get(snapshot.nodeId);
    if (group === undefined) groups.set(snapshot.nodeId, [snapshot]);
    else group.push(snapshot);
  }
  try {
    for (const group of groups.values()) {
      const activeSnapshots = group.filter((snapshot) => snapshot.status === 'active');
      const chosenActiveId =
        preferredActiveId !== null && activeSnapshots.some((snapshot) => snapshot.id === preferredActiveId)
          ? preferredActiveId
          : (activeSnapshots[0]?.id ?? null);
      for (const snapshot of group) {
        if (snapshot.status === 'active') continue;
        try {
          await deps.db
            .update(skillVersions)
            .set({
              status: snapshot.status,
              origin: snapshot.origin,
              activatedAt: snapshot.activatedAt,
              retiredAt: snapshot.retiredAt,
            })
            .where(eq(skillVersions.id, snapshot.id));
        } catch (error) {
          errors.push(error);
        }
      }
      for (const snapshot of activeSnapshots) {
        const status: SkillVersionStatus = snapshot.id === chosenActiveId ? 'active' : 'retired';
        try {
          await deps.db
            .update(skillVersions)
            .set({
              status,
              origin: snapshot.origin,
              activatedAt: snapshot.activatedAt,
              retiredAt: snapshot.retiredAt,
            })
            .where(eq(skillVersions.id, snapshot.id));
        } catch (error) {
          errors.push(error);
        }
      }
    }
  } catch (error) {
    errors.push(error);
  }
  if (errors.length > 0) {
    throw new AggregateError(errors, `restoreVersionSnapshots failed (${context})`);
  }
}

/**
 * Issue #146 R2: single-point guarded active switch shared by promote / rollback / sync / heal.
 *
 * Snapshots the node's version rows, then (1) demotes the previous active, (2) retires any other
 * active row, (3) activates the target requiring an exact `returning` hit, (4) re-checks exactly one
 * `active` row equals the target. On any failure it restores the snapshot (two-pass, guarded) and
 * re-throws; the caller is responsible for compensating the pointer. Returns a `revert()` closure
 * so a LATER failure (e.g. the draft save) can restore the same snapshot.
 */
export async function switchActiveVersionGuarded(
  deps: Dependencies,
  params: {
    workspaceId: string;
    graphId: string;
    nodeId: string;
    targetVersionId: string;
    demotePreviousTo: 'retired' | 'rolled_back';
    previousActiveId?: string | null;
    epochGuard: ReturnType<typeof pointerEpochCondition>;
    now: Date;
  },
): Promise<{ revert: () => Promise<void>; row: SkillVersionRow }> {
  const { workspaceId, graphId, nodeId, targetVersionId, now } = params;
  const snapshots = await snapshotNodeVersionRows(deps, workspaceId, graphId, nodeId);
  const revert = (): Promise<void> =>
    restoreVersionSnapshots(deps, snapshots, params.previousActiveId ?? null, `switch:${nodeId}`);
  try {
    if (params.previousActiveId && params.previousActiveId !== targetVersionId) {
      await deps.db
        .update(skillVersions)
        .set(
          params.demotePreviousTo === 'rolled_back'
            ? { status: 'rolled_back' }
            : { status: 'retired', retiredAt: now },
        )
        .where(
          and(eq(skillVersions.id, params.previousActiveId), params.epochGuard),
        );
    }
    await deps.db
      .update(skillVersions)
      .set({ status: 'retired', retiredAt: now })
      .where(
        and(
          eq(skillVersions.workspaceId, workspaceId),
          eq(skillVersions.graphId, graphId),
          eq(skillVersions.nodeId, nodeId),
          eq(skillVersions.status, 'active'),
          ne(skillVersions.id, targetVersionId),
          params.epochGuard,
        ),
      );
    const activated = await deps.db
      .update(skillVersions)
      .set({ status: 'active', activatedAt: now, retiredAt: null })
      .where(and(eq(skillVersions.id, targetVersionId), params.epochGuard))
      .returning({ id: skillVersions.id });
    if (activated.length !== 1) {
      throw new SkillVersionPointerConflictError('版本激活写回未命中目标行（并发指针冲突）');
    }
    const actives = await deps.db
      .select({ id: skillVersions.id })
      .from(skillVersions)
      .where(
        and(
          eq(skillVersions.workspaceId, workspaceId),
          eq(skillVersions.graphId, graphId),
          eq(skillVersions.nodeId, nodeId),
          eq(skillVersions.status, 'active'),
        ),
      );
    if (actives.length !== 1 || actives[0]?.id !== targetVersionId) {
      throw new SkillVersionPointerConflictError('版本激活后唯一 active 校验失败');
    }
    const row = await loadSkillVersionRow(deps.db, workspaceId, targetVersionId);
    if (row === null) {
      throw new SkillVersionPointerConflictError('版本激活后读取目标行失败');
    }
    return { revert, row };
  } catch (error) {
    try {
      await revert();
    } catch (revertError) {
      throw new AggregateError([error, revertError], '版本切换失败且回滚快照也失败');
    }
    throw error;
  }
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
  /** Where this version came from (Issue #146). Defaults to `auto_evolution`. */
  origin?: SkillVersionOrigin;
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
  // Issue #152: always store a cleaned, ≤ 300 code point human summary (credentials scrubbed).
  const summary = sanitizeSkillVersionSummary(input.summary);
  const inserted = await deps.db
    .insert(skillVersions)
    .values({
      id: versionId,
      workspaceId,
      graphId: input.graphId,
      nodeId: input.nodeId,
      contentHash,
      status: input.status ?? 'candidate',
      origin: input.origin ?? 'auto_evolution',
      skillId: input.skillId ?? node?.skillRef?.skillId ?? null,
      baseSkillVersion: input.baseSkillVersion ?? node?.skillRef?.skillVersion ?? null,
      variant,
      summary: summary ?? null,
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
        ...(summary === undefined ? {} : { summary }),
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
  // Issue #146 P1: reconcile the source `origin` when a content-addressed row is reused.
  // A user explicitly re-applying content identical to an existing auto/observed version must
  // promote that row to a manual baseline (otherwise auto-rollback could revert the user's own
  // action); conversely an `auto_evolution` reuse must never downgrade a user baseline.
  const requestedOrigin = input.origin ?? 'auto_evolution';
  const USER_ORIGINS: ReadonlySet<SkillVersionOrigin> = new Set([
    'step_edit',
    'step_fix',
    'manual_edit',
  ]);
  let finalRow = row;
  const setOrigin = USER_ORIGINS.has(requestedOrigin) &&
    (row.origin === 'auto_evolution' || row.origin === 'observed_unattributed')
    ? requestedOrigin
    : undefined;
  // Issue #152: a content-addressed reuse of a row whose summary is still empty adopts the newly
  // supplied human summary (same content hash ⇒ the description still holds). The fill is done
  // with an atomic SQL CASE so two concurrent reuses cannot race: only the request that finds the
  // column still NULL/blank writes it, and a row that already carries a real summary keeps it. The
  // origin reconcile stays an independent `set` field so the summary condition never gates it.
  if (setOrigin !== undefined || summary !== undefined) {
    const updated = await deps.db
      .update(skillVersions)
      .set({
        ...(setOrigin === undefined ? {} : { origin: setOrigin }),
        ...(summary === undefined
          ? {}
          : {
              summary: sql`CASE WHEN ${skillVersions.summary} IS NULL OR btrim(${skillVersions.summary}) = '' THEN ${summary} ELSE ${skillVersions.summary} END`,
            }),
      })
      .where(eq(skillVersions.id, row.id))
      .returning();
    finalRow = updated[0] ?? row;
  }
  return { version: finalRow, inserted: false };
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
  /**
   * Issue #146 R2: tune the post-promotion linkage. `accept` (adopting another auto candidate)
   * must not cancel the adopted version's OWN trial nor mark others `superseded_by_user_edit`, so
   * it passes `excludeTrialVersionId` + a neutral `expiredReason`.
   */
  landingLinkage?: {
    supersedeProposals?: boolean;
    cancelTrials?: boolean;
    liftFreeze?: boolean;
    expiredReason?: string;
    excludeTrialVersionId?: string;
  };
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
  /** Issue #146: linkage summary when a manual promotion lands a new active baseline. */
  applySummary?: SkillVariantApplySummary;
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

  const now2 = new Date();
  const epochGuard = pointerEpochCondition(
    workspaceId,
    row.graphId,
    row.nodeId,
    cas.row.epoch,
    row.id,
  );
  // Issue #146 R2 P0: switch the active row BEFORE persisting the draft, with `returning` + exact
  // snapshot compensation. A status-write failure here reverts pointer+statuses to the pre-call
  // state (no fork, no pointer→non-active, no missing/double active); the draft is only written
  // once the version state is consistent.
  let switched: { revert: () => Promise<void>; row: SkillVersionRow };
  try {
    switched = await switchActiveVersionGuarded(deps, {
      workspaceId,
      graphId: row.graphId,
      nodeId: row.nodeId,
      targetVersionId: row.id,
      demotePreviousTo: 'retired',
      previousActiveId: cas.previousActiveVersionId,
      epochGuard,
      now: now2,
    });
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
      skipVariantSync: true,
    });
    if (result.revision === undefined) {
      throw new Error('mutateDraft did not return a revision');
    }
    applied = { ...result, revision: result.revision };
  } catch (error) {
    const cleanupErrors: unknown[] = [];
    try {
      await switched.revert();
    } catch (revertError) {
      cleanupErrors.push(revertError);
    }
    await compensatePointer(deps.db, {
      workspaceId,
      graphId: row.graphId,
      nodeId: row.nodeId,
      reservedActiveVersionId: row.id,
      reservedEpoch: cas.row.epoch,
      previousPointer: cas.previousPointer,
      now: new Date(),
    });
    if (cleanupErrors.length > 0) {
      throw new AggregateError([error, ...cleanupErrors], 'promote: 草案保存失败且状态回滚不完整');
    }
    throw error;
  }

  const updatedRow = switched.row;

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

  // Issue #146: a manual promotion lands a fresh baseline → expire stale auto proposals, cancel
  // in-flight trials and lift any auto-rollback freeze, reporting the ids for the response.
  const manualLanding = (params.actor ?? 'manual') !== 'auto';
  const landing = params.landingLinkage ?? {};
  const linkage = manualLanding
    ? await applyManualActivationLinkage(deps, {
        workspaceId,
        graphId: row.graphId,
        nodeId: row.nodeId,
        versionId: row.id,
        now: now2,
        ...(landing.supersedeProposals === undefined
          ? {}
          : { supersedeProposals: landing.supersedeProposals }),
        ...(landing.cancelTrials === undefined ? {} : { cancelTrials: landing.cancelTrials }),
        ...(landing.liftFreeze === undefined ? {} : { liftFreeze: landing.liftFreeze }),
        ...(landing.expiredReason === undefined
          ? {}
          : { expiredReason: landing.expiredReason }),
        ...(landing.excludeTrialVersionId === undefined
          ? {}
          : { excludeTrialVersionId: landing.excludeTrialVersionId }),
      })
    : { expiredProposalIds: [], cancelledTrialIds: [], unfrozen: false };

  return {
    changed: true,
    version: toSkillVersionView(updatedRow),
    mutate: applied,
    revision: applied.revision,
    pointer: cas.row,
    fromVersionId: cas.previousActiveVersionId,
    toVersionId: row.id,
    epoch: cas.row.epoch,
    applySummary: {
      newActiveVersionId: row.id,
      expiredProposalIds: linkage.expiredProposalIds,
      cancelledTrialIds: linkage.cancelledTrialIds,
      unfrozen: linkage.unfrozen,
    },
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
      skipVariantSync: true,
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
    // Issue #152 review: include the pointer CAS epoch so a later `V2 → 默认 → V2 → 默认` writes a
    // distinct `restored_base` event each time, while a retry of the SAME retire (same epoch, same
    // resulting pointer) stays idempotent via `onConflictDoNothing`.
    id: `sve:retired:${row.graphId}:${row.nodeId}:${row.id}:${fallbackRow?.id ?? 'base'}:epoch${cas.row.epoch}`,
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
  /** Issue #146 R2: keep the adopted version's own trial alive when accepting a candidate. */
  excludeTrialVersionId?: string;
  /** Issue #146 R2: reason stamped on superseded pending proposals (default `superseded_by_user_edit`). */
  expiredReason?: string;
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
  /** Issue #146: linkage summary when a manual rollback lands a new active baseline. */
  applySummary?: SkillVariantApplySummary;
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

  const now2 = params.now ?? new Date();
  const previousActive = cas.previousActiveVersionId ?? params.fromVersionId ?? null;
  const epochGuard = pointerEpochCondition(
    workspaceId,
    params.graphId,
    params.nodeId,
    cas.row.epoch,
    row.id,
  );
  // Issue #146 R2 P0: switch the active row BEFORE persisting the draft, with `returning` + exact
  // snapshot compensation, so a status-write failure reverts pointer+statuses to the pre-call
  // state rather than leaving the pointer on a non-active row or a missing/double active row.
  let switched: { revert: () => Promise<void>; row: SkillVersionRow };
  try {
    switched = await switchActiveVersionGuarded(deps, {
      workspaceId,
      graphId: params.graphId,
      nodeId: params.nodeId,
      targetVersionId: row.id,
      demotePreviousTo: 'rolled_back',
      previousActiveId: previousActive,
      epochGuard,
      now: now2,
    });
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
      skipVariantSync: true,
    });
    if (result.revision === undefined) throw new Error('mutateDraft did not return a revision');
    applied = { ...result, revision: result.revision };
  } catch (error) {
    const cleanupErrors: unknown[] = [];
    try {
      await switched.revert();
    } catch (revertError) {
      cleanupErrors.push(revertError);
    }
    await compensatePointer(deps.db, {
      workspaceId,
      graphId: params.graphId,
      nodeId: params.nodeId,
      reservedActiveVersionId: row.id,
      reservedEpoch: cas.row.epoch,
      previousPointer: cas.previousPointer,
      now: new Date(),
    });
    if (cleanupErrors.length > 0) {
      throw new AggregateError([error, ...cleanupErrors], 'rollback: 草案保存失败且状态回滚不完整');
    }
    throw error;
  }

  const updatedRow = switched.row;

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

  // Issue #146: a manual rollback lands a fresh baseline → expire stale auto proposals, cancel
  // in-flight trials and lift any freeze. Auto rollback keeps its freeze and touches none.
  const manualLanding = params.actor === 'manual' && freeze !== true;
  const linkage = manualLanding
    ? await applyManualActivationLinkage(deps, {
        workspaceId,
        graphId: params.graphId,
        nodeId: params.nodeId,
        versionId: row.id,
        now: now2,
        ...(params.excludeTrialVersionId === undefined
          ? {}
          : { excludeTrialVersionId: params.excludeTrialVersionId }),
        ...(params.expiredReason === undefined ? {} : { expiredReason: params.expiredReason }),
      })
    : { expiredProposalIds: [], cancelledTrialIds: [], unfrozen: false };

  return {
    changed: true,
    version: toSkillVersionView(updatedRow),
    mutate: applied,
    revision: applied.revision,
    pointer: cas.row,
    fromVersionId: previousActive,
    toVersionId: row.id,
    epoch: cas.row.epoch,
    applySummary: {
      newActiveVersionId: row.id,
      expiredProposalIds: linkage.expiredProposalIds,
      cancelledTrialIds: linkage.cancelledTrialIds,
      unfrozen: linkage.unfrozen,
    },
  };
}

// ---------------------------------------------------------------------------
// Issue #146 unified "apply skill variant" domain service
// ---------------------------------------------------------------------------

export interface VariantApplyTarget {
  nodeId: string;
  /** The variant package the node body should hold after the apply. */
  variant: SkillVariantPackage;
  /** Precomputed override hash, when the caller already has it. */
  contentHash?: string;
  /** The pre-apply draft node (used to derive the override hash). */
  node?: StepNode;
  summary?: string;
  sourceProposalId?: string;
}

export interface ApplyVariantsWithPointerParams {
  workspaceId?: string;
  graphId: string;
  /** Explicit source origin for every registered version. */
  origin: SkillVersionOrigin;
  targets: VariantApplyTarget[];
  label?: string;
  actor?: 'auto' | 'manual';
  detail?: Record<string, unknown>;
  now?: Date;
  /** Performs the actual draft save (and any post-save promotions). Throw to trigger compensation. */
  saveDraft: () => Promise<void>;
}

export interface ApplyVariantsWithPointerResult {
  applySummary?: SkillVariantApplySummary;
}

/**
 * The unified two-phase "apply a skill variant to active" protocol (Issue #146).
 *
 * For every target: register/reuse the immutable content-addressed version with the explicit
 * origin and `parent=prevActiveId`, reserve the pointer CAS (epoch + prevActiveId), then run
 * the caller's draft save. On any failure the exact reservation (`epoch + prevActiveId`) is
 * compensated — never a double `active` nor a dirty pointer is left behind. On success it
 * batch-links the node: old `active→retired`, same-node pending `auto_evolution` proposals
 * → `superseded` (reason `superseded_by_user_edit`), in-flight trials → `cancelled`, stale
 * `trial`/`canary` versions retired, and any auto-rollback freeze atomically lifted — returning
 * a {@link SkillVariantApplySummary}.
 */
export async function applyVariantsWithPointer(
  deps: Dependencies,
  params: ApplyVariantsWithPointerParams,
): Promise<ApplyVariantsWithPointerResult> {
  const workspaceId = params.workspaceId ?? deps.config.workspaceId;
  const now = params.now ?? new Date();
  if (params.targets.length === 0) {
    await params.saveDraft();
    return {};
  }

  interface Prepared {
    target: VariantApplyTarget;
    node: StepNode;
    versionId: string;
    contentHash: string;
    prevActiveId: string | null;
    pointerBefore: SkillVersionPointerRow | null;
    alreadyActive: boolean;
  }
  interface Reservation extends Prepared {
    reservedEpoch: number;
    previousPointer: SkillVersionPointerRow | null;
  }

  // Phase 1 — prepare only: register/reuse the immutable row (reconciling its `origin`) and read
  // the current pointer. NO row status and NO pointer is touched here, so an early failure
  // leaves absolutely nothing behind.
  const prepared: Prepared[] = [];
  // `registerVersionCandidate` may reconcile a reused row's `origin` (auto/observed → manual). If
  // any later phase fails, restore the pre-registration origin so a rejected apply does not
  // permanently relabel the existing row (P1-1).
  const originReverts: Array<{ id: string; origin: SkillVersionOrigin }> = [];
  const restoreOrigins = async (): Promise<void> => {
    const errors: unknown[] = [];
    for (const revert of originReverts) {
      try {
        await deps.db
          .update(skillVersions)
          .set({ origin: revert.origin })
          .where(eq(skillVersions.id, revert.id));
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length > 0) {
      throw new AggregateError(errors, 'restoreOrigins incomplete');
    }
  };
  // P1-1 (R3): the prepare loop can partially reconcile a reused row's `origin` before a later
  // target throws (missing node / hash / register failure). Wrap it so any error first restores
  // the origins already mutated, aggregating a restore failure with the original error.
  try {
  for (const target of params.targets) {
    const node =
      target.node ??
      requireStepNode(
        (await deps.workbench.load(workspaceId, params.graphId))!.graph,
        target.nodeId,
      );
    let contentHash = target.contentHash;
    if (contentHash === undefined) {
      if (node.skillRef === undefined) {
        throw new Error(`cannot derive content hash for variant on node "${target.nodeId}"`);
      }
      contentHash = skillVariantHash(buildSkillVariantOverride(node, target.variant));
    }
    const pointerBefore = await loadSkillVersionPointer(deps.db, {
      workspaceId,
      graphId: params.graphId,
      nodeId: target.nodeId,
    });
    const prevActiveId = pointerBefore?.activeVersionId ?? null;
    const existingBefore = await loadSkillVersionRow(
      deps.db,
      workspaceId,
      computeSkillVersionId(params.graphId, target.nodeId, contentHash),
    );
    // Register/reuse with the explicit origin. Even when the pointer already targets this row
    // (alreadyActive), registering reconciles `origin` (auto/observed → manual) without moving it.
    const registered = await registerVersionCandidate(deps, {
      workspaceId,
      graphId: params.graphId,
      nodeId: target.nodeId,
      variant: target.variant,
      contentHash,
      node,
      origin: params.origin,
      status: 'candidate',
      ...(prevActiveId === null ? {} : { parentVersionId: prevActiveId }),
      ...(target.summary === undefined ? {} : { summary: target.summary }),
      ...(target.sourceProposalId === undefined
        ? {}
        : { sourceProposalId: target.sourceProposalId }),
      now,
    });
    const versionId = registered.version.id;
    if (existingBefore !== null && existingBefore.origin !== registered.version.origin) {
      originReverts.push({ id: versionId, origin: existingBefore.origin });
    }
    prepared.push({
      target: { ...target, node, contentHash },
      node,
      versionId,
      contentHash,
      prevActiveId,
      pointerBefore,
      alreadyActive: prevActiveId === versionId,
    });
  }
  } catch (error) {
    try {
      await restoreOrigins();
    } catch (restoreError) {
      throw new AggregateError([error, restoreError], 'apply prepare failed and origin restore failed');
    }
    throw error;
  }

  // Phase 2 — reserve the pointer CAS for every target that is not already the active row.
  const reservations: Reservation[] = [];
  const compensateAll = async (): Promise<void> => {
    const errors: unknown[] = [];
    for (const reservation of reservations) {
      try {
        await compensatePointer(
          deps.db,
          {
            workspaceId,
            graphId: params.graphId,
            nodeId: reservation.target.nodeId,
            reservedActiveVersionId: reservation.versionId,
            reservedEpoch: reservation.reservedEpoch,
            previousPointer: reservation.previousPointer,
            now: new Date(),
          },
          { throwOnError: true },
        );
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length > 0) {
      throw new AggregateError(errors, 'compensateAll incomplete');
    }
  };
  for (const item of prepared) {
    if (item.alreadyActive) continue;
    const cas = await casPointer(deps.db, {
      workspaceId,
      graphId: params.graphId,
      nodeId: item.target.nodeId,
      newActiveVersionId: item.versionId,
      expectedEpoch: item.pointerBefore?.epoch ?? 0,
      expectedActiveVersionId: item.prevActiveId,
      now,
    });
    if (cas === null) {
      const cleanupErrors: unknown[] = [];
      try {
        await compensateAll();
      } catch (compensateError) {
        cleanupErrors.push(compensateError);
      }
      try {
        await restoreOrigins();
      } catch (originError) {
        cleanupErrors.push(originError);
      }
      const latest = await loadSkillVersionPointer(deps.db, {
        workspaceId,
        graphId: params.graphId,
        nodeId: item.target.nodeId,
      });
      const conflict = new SkillVersionPointerConflictError(
        '技能变体应用时指针 CAS 失败（epoch 或 active 已变化）',
        {
          ...(latest === null
            ? {}
            : { actualEpoch: latest.epoch, actualActiveVersionId: latest.activeVersionId ?? null }),
        },
      );
      if (cleanupErrors.length > 0) {
        throw new AggregateError([conflict, ...cleanupErrors], 'apply CAS failed and rollback incomplete');
      }
      throw conflict;
    }
    reservations.push({
      ...item,
      reservedEpoch: cas.row.epoch,
      previousPointer: cas.previousPointer,
    });
  }

  // Phase 3 — linkage. Every row/proposal/trial/freeze we mutate is snapshotted first, so a
  // failure here rewinds every changed status exactly (no half-linked state) and then
  // compensates the reserved pointers. Retire-before-activate respects the single-active
  // partial unique index (`skill_versions_active_node_idx`), so "two active rows" never commits.
  type VersionStatus = (typeof skillVersions.$inferSelect)['status'];
  type TrialStatus = (typeof skillVersionTrials.$inferSelect)['status'];
  const versionReverts: Array<{
    id: string;
    nodeId: string;
    status: VersionStatus;
    origin: SkillVersionOrigin;
    activatedAt: Date | null;
    retiredAt: Date | null;
  }> = [];
  const proposalReverts: string[] = [];
  const trialReverts: Array<{ id: string; status: TrialStatus; finishedAt: Date | null }> = [];
  const expiredProposalIds: string[] = [];
  const cancelledTrialIds: string[] = [];
  let unfrozen = false;
  let newActiveVersionId: string | undefined;

  const restoreLinkage = async (): Promise<void> => {
    // Restore every mutated row through the shared, per-node, single-active-safe snapshot restore,
    // then rewind proposals/trials. Each part is attempted even if an earlier one fails, and any
    // failure is aggregated and re-thrown (never silently swallowed). Freeze restoration is left
    // to `compensatePointer`, which reverts the reserved pointer epoch/active together with its
    // freeze fields — so it never blindly overwrites a concurrent writer.
    const errors: unknown[] = [];
    try {
      await restoreVersionSnapshots(
        deps,
        versionReverts.map((row) => ({
          id: row.id,
          nodeId: row.nodeId,
          status: row.status,
          origin: row.origin,
          activatedAt: row.activatedAt,
          retiredAt: row.retiredAt,
        })),
        null,
        `apply:${params.graphId}`,
      );
    } catch (error) {
      errors.push(error);
    }
    for (const id of proposalReverts) {
      try {
        await deps.db
          .update(skillEvolutionProposals)
          .set({ status: 'pending', expiredReason: null })
          .where(eq(skillEvolutionProposals.id, id));
      } catch (error) {
        errors.push(error);
      }
    }
    for (const row of trialReverts) {
      try {
        await deps.db
          .update(skillVersionTrials)
          .set({ status: row.status, finishedAt: row.finishedAt })
          .where(eq(skillVersionTrials.id, row.id));
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length > 0) {
      throw new AggregateError(errors, 'restoreLinkage incomplete');
    }
  };

  const snapshotNodes = new Set<string>();
  try {
    for (const reservation of reservations) {
      const { target, versionId, prevActiveId, reservedEpoch } = reservation;
      newActiveVersionId = newActiveVersionId ?? versionId;
      // Fail closed if a concurrent writer already moved the pointer away from our reservation.
      const pointerNow = await loadSkillVersionPointer(deps.db, {
        workspaceId,
        graphId: params.graphId,
        nodeId: target.nodeId,
      });
      if (
        pointerNow === null ||
        pointerNow.epoch !== reservedEpoch ||
        (pointerNow.activeVersionId ?? null) !== versionId
      ) {
        throw new SkillVersionPointerConflictError('技能变体联动前指针已被并发改写');
      }
      const epochGuard = pointerEpochCondition(
        workspaceId,
        params.graphId,
        target.nodeId,
        reservedEpoch,
        versionId,
      );

      if (!snapshotNodes.has(target.nodeId)) {
        snapshotNodes.add(target.nodeId);
        const rows = await deps.db
          .select()
          .from(skillVersions)
          .where(
            and(
              eq(skillVersions.workspaceId, workspaceId),
              eq(skillVersions.graphId, params.graphId),
              eq(skillVersions.nodeId, target.nodeId),
            ),
          );
        for (const row of rows) {
          versionReverts.push({
            id: row.id,
            nodeId: target.nodeId,
            status: row.status,
            origin: row.origin,
            activatedAt: row.activatedAt ?? null,
            retiredAt: row.retiredAt ?? null,
          });
        }
      }

      const pendingAuto = await deps.db
        .select({ id: skillEvolutionProposals.id })
        .from(skillEvolutionProposals)
        .where(
          and(
            eq(skillEvolutionProposals.workspaceId, workspaceId),
            eq(skillEvolutionProposals.graphId, params.graphId),
            eq(skillEvolutionProposals.nodeId, target.nodeId),
            eq(skillEvolutionProposals.status, 'pending'),
            eq(skillEvolutionProposals.origin, 'auto_evolution'),
          ),
        );
      const runningTrials = await deps.db
        .select({
          id: skillVersionTrials.id,
          status: skillVersionTrials.status,
          finishedAt: skillVersionTrials.finishedAt,
        })
        .from(skillVersionTrials)
        .where(
          and(
            eq(skillVersionTrials.workspaceId, workspaceId),
            eq(skillVersionTrials.graphId, params.graphId),
            eq(skillVersionTrials.nodeId, target.nodeId),
            inArray(skillVersionTrials.status, ['pending', 'running']),
          ),
        );
      const hasFreeze =
        (pointerNow.evolutionFrozenAt !== null && pointerNow.evolutionFrozenAt !== undefined) ||
        (pointerNow.evolutionFrozenReason !== null &&
          pointerNow.evolutionFrozenReason !== undefined);

      // 1) Retire the previous active row first (explicit, whatever its legacy status was).
      if (prevActiveId !== null && prevActiveId !== versionId) {
        await deps.db
          .update(skillVersions)
          .set({ status: 'retired', retiredAt: now })
          .where(and(eq(skillVersions.id, prevActiveId), epochGuard));
      }
      // 2) Retire any other still-active row (defensive against pre-existing duplicates).
      await deps.db
        .update(skillVersions)
        .set({ status: 'retired', retiredAt: now })
        .where(
          and(
            eq(skillVersions.workspaceId, workspaceId),
            eq(skillVersions.graphId, params.graphId),
            eq(skillVersions.nodeId, target.nodeId),
            eq(skillVersions.status, 'active'),
            ne(skillVersions.id, versionId),
            epochGuard,
          ),
        );
      // 3) Retire stale in-flight trial/canary version rows (the new baseline supersedes them).
      await deps.db
        .update(skillVersions)
        .set({ status: 'retired', retiredAt: now })
        .where(
          and(
            eq(skillVersions.workspaceId, workspaceId),
            eq(skillVersions.graphId, params.graphId),
            eq(skillVersions.nodeId, target.nodeId),
            inArray(skillVersions.status, ['trial', 'canary']),
          ),
        );
      // 4) NOW activate the target: no other `active` row remains on the node, so the partial
      //    unique index cannot trip. A zero-row update means our reservation was superseded.
      const activated = await deps.db
        .update(skillVersions)
        .set({ status: 'active', activatedAt: now, retiredAt: null })
        .where(and(eq(skillVersions.id, versionId), epochGuard))
        .returning({ id: skillVersions.id });
      if (activated.length === 0) {
        throw new SkillVersionPointerConflictError(
          '技能变体激活状态写回失败（并发指针冲突）',
        );
      }
      // 5) Expire same-node pending `auto_evolution` proposals (superseded by a user edit).
      if (pendingAuto.length > 0) {
        await deps.db
          .update(skillEvolutionProposals)
          .set({ status: 'superseded', expiredReason: 'superseded_by_user_edit' })
          .where(
            and(
              eq(skillEvolutionProposals.workspaceId, workspaceId),
              eq(skillEvolutionProposals.graphId, params.graphId),
              eq(skillEvolutionProposals.nodeId, target.nodeId),
              eq(skillEvolutionProposals.status, 'pending'),
              eq(skillEvolutionProposals.origin, 'auto_evolution'),
            ),
          );
        for (const row of pendingAuto) {
          expiredProposalIds.push(row.id);
          proposalReverts.push(row.id);
        }
      }
      // 6) Cancel in-flight trials (their candidate baseline is stale).
      if (runningTrials.length > 0) {
        await deps.db
          .update(skillVersionTrials)
          .set({ status: 'cancelled', finishedAt: now })
          .where(
            and(
              eq(skillVersionTrials.workspaceId, workspaceId),
              eq(skillVersionTrials.graphId, params.graphId),
              eq(skillVersionTrials.nodeId, target.nodeId),
              inArray(skillVersionTrials.status, ['pending', 'running']),
            ),
          );
        for (const row of runningTrials) {
          cancelledTrialIds.push(row.id);
          trialReverts.push({
            id: row.id,
            status: row.status,
            finishedAt: row.finishedAt ?? null,
          });
        }
      }
      // 7) Atomically lift any auto-rollback freeze so a fresh baseline is not stuck frozen.
      if (hasFreeze) {
        const cleared = await deps.db
          .update(skillVersionPointers)
          .set({
            evolutionFrozenAt: null,
            evolutionFrozenUntil: null,
            evolutionFrozenReason: null,
            updatedAt: now,
          })
          .where(
            and(
              eq(skillVersionPointers.workspaceId, workspaceId),
              eq(skillVersionPointers.graphId, params.graphId),
              eq(skillVersionPointers.nodeId, target.nodeId),
              eq(skillVersionPointers.activeVersionId, versionId),
            ),
          )
          .returning({ nodeId: skillVersionPointers.nodeId });
        if (cleared.length > 0) unfrozen = true;
      }
    }
  } catch (error) {
    const cleanupErrors: unknown[] = [];
    try {
      await restoreLinkage();
    } catch (restoreError) {
      cleanupErrors.push(restoreError);
    }
    try {
      await compensateAll();
    } catch (compensateError) {
      cleanupErrors.push(compensateError);
    }
    try {
      await restoreOrigins();
    } catch (originError) {
      cleanupErrors.push(originError);
    }
    if (cleanupErrors.length > 0) {
      throw new AggregateError([error, ...cleanupErrors], 'apply linkage failed and rollback was incomplete');
    }
    throw error;
  }

  // Phase 4 — persist the draft LAST. The draft write is the real commit point: if it fails,
  // rewind every status/linkage change and the reserved pointers, leaving no fork behind
  // (the graph on disk is still the pre-apply baseline). Doing this before linkage would let a
  // later linkage failure leave "draft saved but pointer/proposal/trial/freeze not updated".
  try {
    await params.saveDraft();
  } catch (error) {
    const cleanupErrors: unknown[] = [];
    try {
      await restoreLinkage();
    } catch (restoreError) {
      cleanupErrors.push(restoreError);
    }
    try {
      await compensateAll();
    } catch (compensateError) {
      cleanupErrors.push(compensateError);
    }
    try {
      await restoreOrigins();
    } catch (originError) {
      cleanupErrors.push(originError);
    }
    if (cleanupErrors.length > 0) {
      throw new AggregateError([error, ...cleanupErrors], 'apply draft save failed and rollback was incomplete');
    }
    throw error;
  }

  // Phase 5 — terminal audit events, only once every status write and the draft are durable.
  for (const reservation of reservations) {
    await recordSkillVersionEventIdempotent(deps.db, {
      id: `sve:promoted:${params.graphId}:${reservation.target.nodeId}:${reservation.versionId}:${reservation.prevActiveId ?? ''}`,
      workspaceId,
      graphId: params.graphId,
      nodeId: reservation.target.nodeId,
      versionId: reservation.versionId,
      ...(reservation.prevActiveId === null
        ? {}
        : { baselineVersionId: reservation.prevActiveId }),
      kind: 'promoted',
      actor: params.actor ?? 'manual',
      detail: { ...(params.detail ?? {}), origin: params.origin },
    });
  }

  if (newActiveVersionId === undefined) return {};
  return {
    applySummary: {
      newActiveVersionId,
      expiredProposalIds,
      cancelledTrialIds,
      unfrozen,
    },
  };
}

/**
 * Issue #146: reconcile `skill_version_pointers` to a draft snapshot that was already restored
 * (canvas undo/redo). For every step node whose variant differs between `beforeGraph` and
 * `afterGraph`, register a `manual_edit` version and advance the pointer to it, running the same
 * supersede-trial / unfreeze linkage. Best effort: a lost pointer CAS leaves the prior pointer
 * rather than corrupting it, and missing version tables degrade to a no-op.
 */
export async function syncPointersToDraft(
  deps: Dependencies,
  params: {
    workspaceId?: string;
    graphId: string;
    beforeGraph: GraphIR;
    afterGraph: GraphIR;
    origin?: SkillVersionOrigin;
    now?: Date;
    /** Issue #152: short human summary for any version this sync registers (undo/redo). */
    summary?: string;
  },
): Promise<SkillVariantApplySummary[]> {
  const workspaceId = params.workspaceId ?? deps.config.workspaceId;
  const origin = params.origin ?? 'manual_edit';
  const now = params.now ?? new Date();
  const summary = params.summary ?? '同步草稿指令';
  const summaries: SkillVariantApplySummary[] = [];
  const targets: Array<{ nodeId: string; contentHash: string; variant: SkillVariantPackage; node: StepNode }> = [];
  for (const afterNode of params.afterGraph.nodes) {
    if (afterNode.nodeType !== 'step' || afterNode.skillRef?.variant === undefined) continue;
    const beforeNode = params.beforeGraph.nodes.find((node) => node.id === afterNode.id);
    if (beforeNode === undefined || beforeNode.nodeType !== 'step') continue;
    const afterHash = skillVariantHash(afterNode.skillRef.variant);
    const beforeHash =
      beforeNode.skillRef?.variant === undefined ? undefined : skillVariantHash(beforeNode.skillRef.variant);
    if (beforeHash === afterHash) continue;
    targets.push({
      nodeId: afterNode.id,
      contentHash: afterHash,
      variant: {
        skillMarkdown: afterNode.skillRef.variant.skillMarkdown ?? '',
        scripts: { ...(afterNode.skillRef.variant.scripts ?? {}) },
      },
      node: beforeNode,
    });
  }
  for (const target of targets) {
    const versionId = computeSkillVersionId(params.graphId, target.nodeId, target.contentHash);
    const pointerBefore = await loadSkillVersionPointer(deps.db, {
      workspaceId,
      graphId: params.graphId,
      nodeId: target.nodeId,
    });
    const prevActiveId = pointerBefore?.activeVersionId ?? null;
    if (prevActiveId === versionId) continue;
    // P1 (R5): registering with a user origin can promote a reused auto/observed row's origin.
    // Snapshot it first and provide a restore closure used on every non-success exit path.
    const existingBefore = await loadSkillVersionRow(deps.db, workspaceId, versionId);
    const prevOrigin = existingBefore?.origin ?? null;
    const registered = await registerVersionCandidate(deps, {
      workspaceId,
      graphId: params.graphId,
      nodeId: target.nodeId,
      variant: target.variant,
      contentHash: target.contentHash,
      node: target.node,
      origin,
      status: 'candidate',
      summary,
      ...(prevActiveId === null ? {} : { parentVersionId: prevActiveId }),
      now,
    });
    const restoreOrigin = async (): Promise<void> => {
      if (prevOrigin !== null && registered.version.origin !== prevOrigin) {
        await deps.db
          .update(skillVersions)
          .set({ origin: prevOrigin })
          .where(eq(skillVersions.id, versionId));
      }
    };
    const cas = await casPointer(deps.db, {
      workspaceId,
      graphId: params.graphId,
      nodeId: target.nodeId,
      newActiveVersionId: versionId,
      expectedEpoch: pointerBefore?.epoch ?? 0,
      expectedActiveVersionId: prevActiveId,
      now,
    });
    if (cas === null) {
      try {
        await restoreOrigin();
      } catch (originError) {
        throw new AggregateError([originError], 'sync origin restore failed after CAS miss');
      }
      continue;
    }
    const epochGuard = pointerEpochCondition(
      workspaceId,
      params.graphId,
      target.nodeId,
      cas.row.epoch,
      versionId,
    );
    let switched: { revert: () => Promise<void>; row: SkillVersionRow };
    const compensateSync = async (): Promise<void> => {
      await compensatePointer(
        deps.db,
        {
          workspaceId,
          graphId: params.graphId,
          nodeId: target.nodeId,
          reservedActiveVersionId: versionId,
          reservedEpoch: cas.row.epoch,
          previousPointer: cas.previousPointer,
          now: new Date(),
        },
        { throwOnError: true },
      );
    };
    try {
      switched = await switchActiveVersionGuarded(deps, {
        workspaceId,
        graphId: params.graphId,
        nodeId: target.nodeId,
        targetVersionId: versionId,
        demotePreviousTo: 'retired',
        previousActiveId: prevActiveId,
        epochGuard,
        now,
      });
    } catch (error) {
      const cleanupErrors: unknown[] = [];
      try {
        await compensateSync();
      } catch (compensateError) {
        cleanupErrors.push(compensateError);
      }
      try {
        await restoreOrigin();
      } catch (originError) {
        cleanupErrors.push(originError);
      }
      if (cleanupErrors.length > 0) {
        throw new AggregateError([error, ...cleanupErrors], 'sync switch failed and rollback incomplete');
      }
      throw error;
    }
    // P1-2 (R3/R4): linkage (proposal/trial/freeze) is guarded. Snapshot the proposal/trial rows
    // we may change FIRST, then on any failure restore their exact prior state, rewind the version
    // snapshot via `switched.revert()`, and compensate the pointer — aggregating any rollback
    // failure with the original error so we never leave proposal=superseded / trial=cancelled while
    // versions/pointer rolled back.
    type ProposalStatus = (typeof skillEvolutionProposals.$inferSelect)['status'];
    type SyncTrialStatus = (typeof skillVersionTrials.$inferSelect)['status'];
    const proposalReverts: Array<{
      id: string;
      status: ProposalStatus;
      expiredReason: string | null;
    }> = [];
    const trialReverts: Array<{ id: string; status: SyncTrialStatus; finishedAt: Date | null }> = [];
    let expiredProposalIds: string[] = [];
    let cancelledTrialIds: string[] = [];
    let unfrozen = false;
    try {
      const pendingAuto = await deps.db
        .select({
          id: skillEvolutionProposals.id,
          status: skillEvolutionProposals.status,
          expiredReason: skillEvolutionProposals.expiredReason,
        })
        .from(skillEvolutionProposals)
        .where(
          and(
            eq(skillEvolutionProposals.workspaceId, workspaceId),
            eq(skillEvolutionProposals.graphId, params.graphId),
            eq(skillEvolutionProposals.nodeId, target.nodeId),
            eq(skillEvolutionProposals.status, 'pending'),
            eq(skillEvolutionProposals.origin, 'auto_evolution'),
          ),
        );
      if (pendingAuto.length > 0) {
        for (const row of pendingAuto) {
          proposalReverts.push({ id: row.id, status: row.status, expiredReason: row.expiredReason ?? null });
        }
        await deps.db
          .update(skillEvolutionProposals)
          .set({ status: 'superseded', expiredReason: 'superseded_by_user_edit' })
          .where(
            and(
              eq(skillEvolutionProposals.workspaceId, workspaceId),
              eq(skillEvolutionProposals.graphId, params.graphId),
              eq(skillEvolutionProposals.nodeId, target.nodeId),
              eq(skillEvolutionProposals.status, 'pending'),
              eq(skillEvolutionProposals.origin, 'auto_evolution'),
            ),
          );
        expiredProposalIds = pendingAuto.map((row) => row.id);
      }
      const runningTrials = await deps.db
        .select({
          id: skillVersionTrials.id,
          status: skillVersionTrials.status,
          finishedAt: skillVersionTrials.finishedAt,
        })
        .from(skillVersionTrials)
        .where(
          and(
            eq(skillVersionTrials.workspaceId, workspaceId),
            eq(skillVersionTrials.graphId, params.graphId),
            eq(skillVersionTrials.nodeId, target.nodeId),
            inArray(skillVersionTrials.status, ['pending', 'running']),
          ),
        );
      if (runningTrials.length > 0) {
        for (const row of runningTrials) {
          trialReverts.push({ id: row.id, status: row.status, finishedAt: row.finishedAt ?? null });
        }
        await deps.db
          .update(skillVersionTrials)
          .set({ status: 'cancelled', finishedAt: now })
          .where(
            and(
              eq(skillVersionTrials.workspaceId, workspaceId),
              eq(skillVersionTrials.graphId, params.graphId),
              eq(skillVersionTrials.nodeId, target.nodeId),
              inArray(skillVersionTrials.status, ['pending', 'running']),
            ),
          );
        cancelledTrialIds = runningTrials.map((row) => row.id);
      }
      // A manual baseline landing (undo/redo back to a non-auto version) must also lift any
      // auto-rollback freeze, reusing the shared unfreeze logic.
      if (origin !== 'auto_evolution') {
        const linkage = await applyManualActivationLinkage(deps, {
          workspaceId,
          graphId: params.graphId,
          nodeId: target.nodeId,
          versionId,
          now,
          supersedeProposals: false,
          cancelTrials: false,
          liftFreeze: true,
        });
        unfrozen = linkage.unfrozen;
      }
    } catch (error) {
      const cleanupErrors: unknown[] = [];
      for (const row of proposalReverts) {
        try {
          await deps.db
            .update(skillEvolutionProposals)
            .set({ status: row.status, expiredReason: row.expiredReason })
            .where(eq(skillEvolutionProposals.id, row.id));
        } catch (proposalError) {
          cleanupErrors.push(proposalError);
        }
      }
      for (const row of trialReverts) {
        try {
          await deps.db
            .update(skillVersionTrials)
            .set({ status: row.status, finishedAt: row.finishedAt })
            .where(eq(skillVersionTrials.id, row.id));
        } catch (trialError) {
          cleanupErrors.push(trialError);
        }
      }
      try {
        await switched.revert();
      } catch (revertError) {
        cleanupErrors.push(revertError);
      }
      try {
        await compensateSync();
      } catch (compensateError) {
        cleanupErrors.push(compensateError);
      }
      try {
        await restoreOrigin();
      } catch (originError) {
        cleanupErrors.push(originError);
      }
      if (cleanupErrors.length > 0) {
        throw new AggregateError([error, ...cleanupErrors], 'sync linkage failed and rollback incomplete');
      }
      throw error;
    }
    summaries.push({
      newActiveVersionId: versionId,
      expiredProposalIds,
      cancelledTrialIds,
      unfrozen,
    });
  }
  return summaries;
}

/**
 * Issue #146 historical self-heal: repair only nodes whose pointer's `active` content hash no
 * longer matches the current draft variant (a historical fork). The draft baseline wins; it is
 * registered as a `manual_edit` version and the pointer advanced to it, retiring the old active.
 * Nodes whose pointer already matches are untouched, so repeated runs are idempotent.
 */
export async function healDivergedPointers(
  deps: Dependencies,
  params: { workspaceId?: string; graphId: string; nodeId?: string; graph?: GraphIR; now?: Date },
): Promise<{ changed: boolean; healedNodeIds: string[] }> {
  const workspaceId = params.workspaceId ?? deps.config.workspaceId;
  const now = params.now ?? new Date();
  let graph = params.graph;
  if (graph === undefined) {
    const draft = await deps.workbench.load(workspaceId, params.graphId);
    graph = draft?.graph;
  }
  if (graph === undefined) return { changed: false, healedNodeIds: [] };
  const healedNodeIds: string[] = [];
  for (const node of graph.nodes) {
    if (node.nodeType !== 'step' || node.skillRef?.variant === undefined) continue;
    if (params.nodeId !== undefined && node.id !== params.nodeId) continue;
    const pointer = await loadSkillVersionPointer(deps.db, {
      workspaceId,
      graphId: params.graphId,
      nodeId: node.id,
    });
    if (pointer === null || pointer.activeVersionId === null) continue;
    const activeRow = await loadSkillVersionRow(deps.db, workspaceId, pointer.activeVersionId);
    if (activeRow === null) continue;
    const draftHash = skillVariantHash(node.skillRef.variant);
    if (activeRow.contentHash === draftHash) continue;
    const versionId = computeSkillVersionId(params.graphId, node.id, draftHash);
    if (versionId === pointer.activeVersionId) continue;
    // P1 (R5): same origin-restore guard as sync — registering with `manual_edit` may promote a
    // reused auto/observed row's origin; every non-success exit must restore it.
    const existingBefore = await loadSkillVersionRow(deps.db, workspaceId, versionId);
    const prevOrigin = existingBefore?.origin ?? null;
    const registered = await registerVersionCandidate(deps, {
      workspaceId,
      graphId: params.graphId,
      nodeId: node.id,
      variant: {
        skillMarkdown: node.skillRef.variant.skillMarkdown ?? '',
        scripts: { ...(node.skillRef.variant.scripts ?? {}) },
      },
      contentHash: draftHash,
      node,
      origin: 'manual_edit',
      status: 'candidate',
      summary: '同步草稿指令',
      parentVersionId: pointer.activeVersionId,
      now,
    });
    const restoreOrigin = async (): Promise<void> => {
      if (prevOrigin !== null && registered.version.origin !== prevOrigin) {
        await deps.db
          .update(skillVersions)
          .set({ origin: prevOrigin })
          .where(eq(skillVersions.id, versionId));
      }
    };
    const cas = await casPointer(deps.db, {
      workspaceId,
      graphId: params.graphId,
      nodeId: node.id,
      newActiveVersionId: versionId,
      expectedEpoch: pointer.epoch,
      expectedActiveVersionId: pointer.activeVersionId,
      now,
    });
    if (cas === null) {
      await restoreOrigin();
      continue;
    }
    const epochGuard = pointerEpochCondition(
      workspaceId,
      params.graphId,
      node.id,
      cas.row.epoch,
      versionId,
    );
    try {
      await switchActiveVersionGuarded(deps, {
        workspaceId,
        graphId: params.graphId,
        nodeId: node.id,
        targetVersionId: versionId,
        demotePreviousTo: 'retired',
        previousActiveId: pointer.activeVersionId,
        epochGuard,
        now,
      });
    } catch {
      // Read-path best effort: compensate the pointer so it never points at a non-active row, then
      // skip this node (a later GET retries the heal) rather than failing the whole state read.
      await compensatePointer(deps.db, {
        workspaceId,
        graphId: params.graphId,
        nodeId: node.id,
        reservedActiveVersionId: versionId,
        reservedEpoch: cas.row.epoch,
        previousPointer: cas.previousPointer,
        now: new Date(),
      });
      await restoreOrigin();
      continue;
    }
    healedNodeIds.push(node.id);
  }
  return { changed: healedNodeIds.length > 0, healedNodeIds };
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
