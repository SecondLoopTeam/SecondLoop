import { and, asc, desc, eq, isNull, ne, or, sql } from 'drizzle-orm';
import type { RepositoryDb, WorkbenchStore } from '@secondloop/db';
import {
  runNodeVariantOverrides,
  skillEvolutionAbsorbPool,
  skillEvolutionAttempts,
  skillEvolutionClaims,
  skillEvolutionProposals,
  skillVersionEvents,
  skillVersionPointers,
} from '@secondloop/db/schema';
import {
  canonicalJson,
  sha256Hex,
  skillVariantHash,
  type RuntimeVariantOverride,
  type SkillEvolutionAttemptStatus,
  type SkillEvolutionAttemptView,
  type SkillEvolutionFrozenState,
  type SkillRunSignals,
  type SkillVariantOverride,
} from '@secondloop/core';

/**
 * Issue #52 stage B (WP-B4): the runtime side of Skill evolution hot inheritance.
 *
 * Three small pieces of state, all written with single idempotent statements (never a
 * transaction, matching the neon-http deployment):
 *
 * 1. **Variant override** — one row per `(run, node)` holding the newest applied variant. The
 *    run's frozen `graph_snapshot` is never rewritten; the scheduler reads this at the moment
 *    an item starts, so a queued item inherits the new version while a running one keeps the
 *    variant it locked. `applied_revision` orders the writes, so a replayed or out-of-order
 *    write is a no-op.
 * 2. **Claim** — the single-writer lease for one `(run, node)`. Two items finishing at almost
 *    the same moment ask for evolution once each; exactly one may execute and write.
 * 3. **Absorb pool** — the requests that lost the claim race. Drained in order after the
 *    active writer lands: an attempt matching an already-applied proposal's evidence
 *    fingerprint is deduplicated, everything else is evolved on top of the newest variant.
 */

/** The stored override, with the draft revision it was written at. */
export interface RunNodeVariantOverrideRecord {
  runId: string;
  nodeId: string;
  workspaceId: string;
  graphId: string;
  proposalId: string | null;
  variantHash: string;
  variant: SkillVariantOverride;
  appliedRevision: number;
  appliedAt: Date;
}

export interface RecordVariantOverrideInput {
  runId: string;
  nodeId: string;
  workspaceId: string;
  graphId: string;
  proposalId?: string;
  variant: SkillVariantOverride;
  /** Draft revision the variant was applied at; the upsert's order key. */
  appliedRevision: number;
}

/**
 * Write (or advance) one node's runtime variant override.
 *
 * A single `INSERT ... ON CONFLICT DO UPDATE ... WHERE` statement: the row only moves forward
 * when the incoming `applied_revision` is newer, so a replayed apply, a late delivery of an
 * older proposal and a duplicate trigger all converge on the newest variant without a
 * transaction or a read-modify-write race.
 */
export async function recordRunNodeVariantOverride(
  db: RepositoryDb,
  input: RecordVariantOverrideInput,
): Promise<void> {
  const variantHash = skillVariantHash(input.variant);
  await db
    .insert(runNodeVariantOverrides)
    .values({
      runId: input.runId,
      nodeId: input.nodeId,
      workspaceId: input.workspaceId,
      graphId: input.graphId,
      proposalId: input.proposalId ?? null,
      variantHash,
      variant: input.variant,
      appliedRevision: input.appliedRevision,
      appliedAt: new Date(),
    })
    .onConflictDoUpdate({
      target: [runNodeVariantOverrides.runId, runNodeVariantOverrides.nodeId],
      set: {
        workspaceId: input.workspaceId,
        graphId: input.graphId,
        proposalId: input.proposalId ?? null,
        variantHash,
        variant: input.variant,
        appliedRevision: input.appliedRevision,
        appliedAt: new Date(),
      },
      setWhere: sql`${runNodeVariantOverrides.appliedRevision} < ${input.appliedRevision}`,
    });
}

export async function loadRunNodeVariantOverride(
  db: RepositoryDb,
  runId: string,
  nodeId: string,
): Promise<RunNodeVariantOverrideRecord | null> {
  const rows = await db
    .select()
    .from(runNodeVariantOverrides)
    .where(
      and(eq(runNodeVariantOverrides.runId, runId), eq(runNodeVariantOverrides.nodeId, nodeId)),
    )
    .limit(1);
  const row = rows[0];
  if (row === undefined) return null;
  return {
    runId: row.runId,
    nodeId: row.nodeId,
    workspaceId: row.workspaceId,
    graphId: row.graphId,
    proposalId: row.proposalId,
    variantHash: row.variantHash,
    variant: row.variant,
    appliedRevision: row.appliedRevision,
    appliedAt: row.appliedAt,
  };
}

/**
 * The resolver the interpreter calls once per task start.
 *
 * Two reads on a hit (the override row, then the draft) and one on a miss. The draft check is
 * not an optimisation: the override may only be honoured while the draft still carries
 * exactly that variant. A rollback ("恢复上一版") or a manual edit moves the draft away from
 * it, and a queued item then correctly falls back to the run's frozen snapshot instead of
 * resurrecting a version the operator just reverted.
 */
export function createRunNodeVariantResolver(deps: {
  db: RepositoryDb;
  workbench: WorkbenchStore;
}): (runId: string, nodeId: string) => Promise<RuntimeVariantOverride | null> {
  return async (runId, nodeId) => {
    const override = await loadRunNodeVariantOverride(deps.db, runId, nodeId);
    if (override === null) return null;
    const draft = await deps.workbench.load(override.workspaceId, override.graphId);
    if (draft === null) return null;
    const node = draft.graph.nodes.find((candidate) => candidate.id === nodeId);
    if (node === undefined || node.nodeType !== 'step') return null;
    const current = node.skillRef?.variant;
    if (current === undefined) return null;
    if (skillVariantHash(current) !== override.variantHash) return null;
    return { variantHash: override.variantHash, variant: override.variant };
  };
}

// ---------------------------------------------------------------------------
// The single-writer claim
// ---------------------------------------------------------------------------

/** Ten minutes; one evolution run is a model call plus at most one container self-test. */
export const EVOLUTION_CLAIM_LEASE_MS = 10 * 60 * 1_000;

/** Minimum gap between two attempts of the same node (Case B success-class suppression). */
export const EVOLUTION_MIN_INTERVAL_MS = 5 * 60_000;

/** Consecutive failed attempts on the same insight fingerprint that trip the repair brake. */
export const EVOLUTION_BRAKE_FAILURE_THRESHOLD = 2;

/**
 * Try to become the one writer for this `(run, node)`.
 *
 * One statement: insert the lease row, or take it over only when it is free or expired. The
 * returned boolean is "the row now names my token", which is true exactly when this caller won
 * — a lost race updates nothing (the `WHERE` fails) and returns no row.
 */
export async function tryAcquireEvolutionClaim(
  db: RepositoryDb,
  params: { runId: string; nodeId: string; token: string; leaseMs?: number },
): Promise<boolean> {
  const now = new Date();
  const expiresAt = new Date(now.getTime() + (params.leaseMs ?? EVOLUTION_CLAIM_LEASE_MS));
  const rows = await db
    .insert(skillEvolutionClaims)
    .values({
      runId: params.runId,
      nodeId: params.nodeId,
      holder: params.token,
      acquiredAt: now,
      expiresAt,
    })
    .onConflictDoUpdate({
      target: [skillEvolutionClaims.runId, skillEvolutionClaims.nodeId],
      set: { holder: params.token, acquiredAt: now, expiresAt },
      setWhere: sql`${skillEvolutionClaims.holder} IS NULL OR ${skillEvolutionClaims.expiresAt} < now()`,
    })
    .returning({ holder: skillEvolutionClaims.holder });
  return rows[0]?.holder === params.token;
}

/** Whether an evolution for this `(run, node)` is executing right now (lease still live). */
export async function evolutionClaimHeld(
  db: RepositoryDb,
  runId: string,
  nodeId: string,
): Promise<boolean> {
  const rows = await db
    .select({ holder: skillEvolutionClaims.holder })
    .from(skillEvolutionClaims)
    .where(
      and(
        eq(skillEvolutionClaims.runId, runId),
        eq(skillEvolutionClaims.nodeId, nodeId),
        sql`${skillEvolutionClaims.holder} IS NOT NULL`,
        sql`${skillEvolutionClaims.expiresAt} > now()`,
      ),
    )
    .limit(1);
  return rows.length > 0;
}

/**
 * Extend the current holder's lease in place.
 *
 * Returns false when this caller no longer holds the claim (expired and taken over, or
 * released), so a long-running loop can stop before writing rather than racing a new holder.
 */
export async function renewEvolutionClaim(
  db: RepositoryDb,
  params: { runId: string; nodeId: string; token: string; leaseMs?: number },
): Promise<boolean> {
  const now = new Date();
  const expiresAt = new Date(now.getTime() + (params.leaseMs ?? EVOLUTION_CLAIM_LEASE_MS));
  const rows = await db
    .update(skillEvolutionClaims)
    .set({ expiresAt })
    .where(
      and(
        eq(skillEvolutionClaims.runId, params.runId),
        eq(skillEvolutionClaims.nodeId, params.nodeId),
        eq(skillEvolutionClaims.holder, params.token),
      ),
    )
    .returning({ holder: skillEvolutionClaims.holder });
  return rows.length > 0;
}

/** Release the lease, but only if this caller still holds it. */
export async function releaseEvolutionClaim(
  db: RepositoryDb,
  params: { runId: string; nodeId: string; token: string },
): Promise<void> {
  await db
    .update(skillEvolutionClaims)
    .set({ holder: null, expiresAt: null })
    .where(
      and(
        eq(skillEvolutionClaims.runId, params.runId),
        eq(skillEvolutionClaims.nodeId, params.nodeId),
        eq(skillEvolutionClaims.holder, params.token),
      ),
    );
}

// ---------------------------------------------------------------------------
// The absorb pool
// ---------------------------------------------------------------------------

export type AbsorbEntryStatus = 'pending' | 'absorbing' | 'absorbed' | 'deduped' | 'skipped';

export interface AbsorbEntry {
  runId: string;
  nodeId: string;
  /** Per-item identity (Issue #52 stage B review P0-3); `''` for a whole-step attempt. */
  itemKey: string;
  attempt: number;
  status: AbsorbEntryStatus;
  fingerprint: string;
  reason: string | null;
}

function toAbsorbEntry(row: typeof skillEvolutionAbsorbPool.$inferSelect): AbsorbEntry {
  return {
    runId: row.runId,
    nodeId: row.nodeId,
    itemKey: row.itemKey,
    attempt: row.attempt,
    status: row.status as AbsorbEntryStatus,
    fingerprint: row.fingerprint,
    reason: row.reason,
  };
}

/**
 * Park one evolution request that lost the claim race.
 *
 * Idempotent on `(run, node, item, attempt)`: a replayed Inngest delivery of the same attempt
 * cannot enqueue a second row, and a row already drained is not resurrected (`DO NOTHING`).
 * The item key is part of the key because two items of one node legitimately share an attempt
 * number, and without it the second item's request was silently swallowed.
 */
export async function enqueueAbsorbEntry(
  db: RepositoryDb,
  params: { runId: string; nodeId: string; itemKey?: string; attempt: number; fingerprint: string },
): Promise<void> {
  await db
    .insert(skillEvolutionAbsorbPool)
    .values({
      runId: params.runId,
      nodeId: params.nodeId,
      itemKey: params.itemKey ?? '',
      attempt: params.attempt,
      status: 'pending',
      fingerprint: params.fingerprint,
    })
    .onConflictDoNothing({
      target: [
        skillEvolutionAbsorbPool.runId,
        skillEvolutionAbsorbPool.nodeId,
        skillEvolutionAbsorbPool.itemKey,
        skillEvolutionAbsorbPool.attempt,
      ],
    });
}

/**
 * Claim the oldest pending entry, atomically.
 *
 * The inner `SELECT ... FOR UPDATE SKIP LOCKED` runs inside the `UPDATE`, so two drains (this
 * one and a second writer whose lease expired) cannot take the same row. The row is identified
 * by its full key `(run, node, item, attempt)`, so a sibling item's entry is never claimed and
 * never marked on its behalf.
 */
export async function claimNextAbsorbEntry(
  db: RepositoryDb,
  params: { runId: string; nodeId: string },
): Promise<AbsorbEntry | null> {
  const rows = await db
    .update(skillEvolutionAbsorbPool)
    .set({ status: 'absorbing', updatedAt: new Date() })
    .where(
      sql`${skillEvolutionAbsorbPool.runId} = ${params.runId} AND ${skillEvolutionAbsorbPool.nodeId} = ${params.nodeId} AND (${skillEvolutionAbsorbPool.itemKey}, ${skillEvolutionAbsorbPool.attempt}) = (SELECT p."item_key", p."attempt" FROM "skill_evolution_absorb_pool" p WHERE p."run_id" = ${params.runId} AND p."node_id" = ${params.nodeId} AND p."status" = 'pending' ORDER BY p."created_at", p."item_key", p."attempt" LIMIT 1 FOR UPDATE SKIP LOCKED)`,
    )
    .returning();
  const row = rows[0];
  return row === undefined ? null : toAbsorbEntry(row);
}

/**
 * The oldest entry still waiting in a node's pool, without claiming it.
 *
 * Used to send a deduplicated follow-up event when a drain hit its per-event entry cap and
 * left work behind: without it those rows sat `pending` with no writer left to pick them up.
 */
export async function oldestPendingAbsorbEntry(
  db: RepositoryDb,
  params: { runId: string; nodeId: string },
): Promise<{ itemKey: string; attempt: number } | null> {
  const rows = await db
    .select({
      itemKey: skillEvolutionAbsorbPool.itemKey,
      attempt: skillEvolutionAbsorbPool.attempt,
    })
    .from(skillEvolutionAbsorbPool)
    .where(
      and(
        eq(skillEvolutionAbsorbPool.runId, params.runId),
        eq(skillEvolutionAbsorbPool.nodeId, params.nodeId),
        eq(skillEvolutionAbsorbPool.status, 'pending'),
      ),
    )
    .orderBy(asc(skillEvolutionAbsorbPool.createdAt), asc(skillEvolutionAbsorbPool.itemKey), asc(skillEvolutionAbsorbPool.attempt))
    .limit(1);
  const row = rows[0];
  return row === undefined ? null : { itemKey: row.itemKey, attempt: row.attempt };
}

export async function markAbsorbEntry(
  db: RepositoryDb,
  params: {
    runId: string;
    nodeId: string;
    itemKey?: string;
    attempt: number;
    status: AbsorbEntryStatus;
    reason?: string | null;
  },
): Promise<void> {
  await db
    .update(skillEvolutionAbsorbPool)
    .set({
      status: params.status,
      reason: params.reason ?? null,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(skillEvolutionAbsorbPool.runId, params.runId),
        eq(skillEvolutionAbsorbPool.nodeId, params.nodeId),
        eq(skillEvolutionAbsorbPool.itemKey, params.itemKey ?? ''),
        eq(skillEvolutionAbsorbPool.attempt, params.attempt),
      ),
    );
}

/**
 * The recorded outcome of one attempt's parked request, when it has one.
 *
 * A durable replay of the same evolution event can arrive after the winner's drain already
 * settled this attempt. The status is then terminal (`absorbed`/`deduped`/`skipped`) and the
 * replay must not run a second evolution on the same evidence.
 */
export async function loadAbsorbEntryStatus(
  db: RepositoryDb,
  params: { runId: string; nodeId: string; itemKey?: string; attempt: number },
): Promise<AbsorbEntryStatus | null> {
  const rows = await db
    .select({ status: skillEvolutionAbsorbPool.status })
    .from(skillEvolutionAbsorbPool)
    .where(
      and(
        eq(skillEvolutionAbsorbPool.runId, params.runId),
        eq(skillEvolutionAbsorbPool.nodeId, params.nodeId),
        eq(skillEvolutionAbsorbPool.itemKey, params.itemKey ?? ''),
        eq(skillEvolutionAbsorbPool.attempt, params.attempt),
      ),
    )
    .limit(1);
  const status = rows[0]?.status;
  return status === undefined ? null : (status as AbsorbEntryStatus);
}

export async function countPendingAbsorbEntries(
  db: RepositoryDb,
  runId: string,
  nodeId: string,
): Promise<number> {
  const rows = await db
    .select({ attempt: skillEvolutionAbsorbPool.attempt })
    .from(skillEvolutionAbsorbPool)
    .where(
      and(
        eq(skillEvolutionAbsorbPool.runId, runId),
        eq(skillEvolutionAbsorbPool.nodeId, nodeId),
        eq(skillEvolutionAbsorbPool.status, 'pending'),
      ),
    )
    .orderBy(asc(skillEvolutionAbsorbPool.attempt));
  return rows.length;
}

// ---------------------------------------------------------------------------
// Evidence fingerprint and the single-pending rule
// ---------------------------------------------------------------------------

export interface InsightFingerprintInput {
  outcome: string;
  triggerReason: string | null;
  signals: SkillRunSignals;
  /** The recorded process summary; only the failed shapes contribute to the fingerprint. */
  summary: unknown;
}

function failedShapesOf(summary: unknown): string[] {
  const steps = (summary as { steps?: unknown } | null)?.steps;
  if (!Array.isArray(steps)) return [];
  const shapes: string[] = [];
  for (const entry of steps) {
    if (entry === null || typeof entry !== 'object') continue;
    const step = entry as { kind?: unknown; name?: unknown; ok?: unknown };
    if (step.ok !== false) continue;
    const name = typeof step.name === 'string' ? step.name : '';
    const kind = typeof step.kind === 'string' ? step.kind : '';
    shapes.push(`${kind}:${name}`);
  }
  return shapes.sort();
}

/**
 * A stable identity for "the problem this attempt ran into".
 *
 * Two attempts of the same node that hit the same failure shape (same outcome, same trigger
 * reason, same set of failing tool/script shapes) hash identically, which is what lets the
 * absorb queue answer "this old problem disappeared from the new version" instead of
 * producing a second, near-identical evolution for it. Signals are reduced to the boolean
 * flags that are true, so an unrelated count cannot split an otherwise identical fingerprint.
 */
export function insightFingerprint(insight: InsightFingerprintInput): string {
  const flags: string[] = [];
  for (const [key, value] of Object.entries(insight.signals ?? {})) {
    if (value === true) flags.push(key);
  }
  flags.sort();
  return sha256Hex(
    canonicalJson({
      outcome: insight.outcome,
      triggerReason: insight.triggerReason,
      flags,
      failed: failedShapesOf(insight.summary),
    }),
  );
}

/**
 * Reject the node's existing pending proposals in one statement (Issue #52 stage B).
 *
 * A node may only show one pending suggestion. Applying an evolution while an older staged
 * suggestion is still waiting would otherwise stack two pending rows that both claim to be
 * "the" suggestion, and accepting the older one would silently undo the newer variant. The
 * superseded row is recorded as `rejected` — it is no longer adopted, and the operator-facing
 * "为何没落地" story is the plain status they already understand.
 */
export async function supersedePendingProposals(
  db: RepositoryDb,
  params: { workspaceId: string; graphId: string; nodeId: string; expiredReason?: string },
): Promise<void> {
  await db
    .update(skillEvolutionProposals)
    .set({
      status: 'superseded',
      ...(params.expiredReason === undefined ? {} : { expiredReason: params.expiredReason }),
    })
    .where(
      and(
        eq(skillEvolutionProposals.workspaceId, params.workspaceId),
        eq(skillEvolutionProposals.graphId, params.graphId),
        eq(skillEvolutionProposals.nodeId, params.nodeId),
        eq(skillEvolutionProposals.status, 'pending'),
        // Issue #146: only automatic-evolution suggestions are superseded by a user edit;
        // a pending `step_fix` proposal is never silently retired by the auto surface.
        eq(skillEvolutionProposals.origin, 'auto_evolution'),
      ),
    );
}

/**
 * Supersede only pending proposals that were produced for a different step definition
 * (Issue #68). A pending suggestion whose fingerprint still equals the current node stays
 * pending and blocks the entry guard; one from an edited definition is stale.
 */
export async function supersedeStalePendingProposals(
  db: RepositoryDb,
  params: { workspaceId: string; graphId: string; nodeId: string; currentFingerprint: string },
): Promise<void> {
  await db
    .update(skillEvolutionProposals)
    .set({ status: 'superseded' })
    .where(
      and(
        eq(skillEvolutionProposals.workspaceId, params.workspaceId),
        eq(skillEvolutionProposals.graphId, params.graphId),
        eq(skillEvolutionProposals.nodeId, params.nodeId),
        eq(skillEvolutionProposals.status, 'pending'),
        or(
          isNull(skillEvolutionProposals.definitionFingerprint),
          ne(skillEvolutionProposals.definitionFingerprint, params.currentFingerprint),
        ),
      ),
    );
}

/** Whether an applied proposal already recorded this exact evidence fingerprint. */
export async function appliedProposalForFingerprint(
  db: RepositoryDb,
  params: { workspaceId: string; graphId: string; nodeId: string; fingerprint: string },
): Promise<boolean> {
  const rows = await db
    .select({ id: skillEvolutionProposals.id })
    .from(skillEvolutionProposals)
    .where(
      and(
        eq(skillEvolutionProposals.workspaceId, params.workspaceId),
        eq(skillEvolutionProposals.graphId, params.graphId),
        eq(skillEvolutionProposals.nodeId, params.nodeId),
        eq(skillEvolutionProposals.status, 'applied'),
        eq(skillEvolutionProposals.insightFingerprint, params.fingerprint),
      ),
    )
    .limit(1);
  return rows.length > 0;
}
// ---------------------------------------------------------------------------
// Execution attempts (Issue #68)
// ---------------------------------------------------------------------------

export type SkillEvolutionAttemptRow = typeof skillEvolutionAttempts.$inferSelect;

/** Deterministic attempt id for one `(run, node, item, attempt)` execution. */
export function skillEvolutionAttemptId(
  runId: string,
  nodeId: string,
  attempt: number,
  itemKey?: string,
): string {
  return `sea:${runId}:${nodeId}:${itemKey ?? ''}:${String(attempt)}`;
}

export interface StartSkillEvolutionAttemptInput {
  workspaceId: string;
  graphId: string;
  nodeId: string;
  runId: string;
  attempt: number;
  itemKey?: string;
  insightFingerprint?: string;
  startedAt?: Date;
}

export interface StartedSkillEvolutionAttempt {
  id: string;
  startedAt: Date;
}

/**
 * Insert the `running` attempt row as soon as the single-writer claim is held.
 *
 * The id is deterministic per `(run, node, item, attempt)`, so a replayed delivery resets
 * the same row to `running` instead of stacking duplicate attempts.
 */
export async function startSkillEvolutionAttempt(
  db: RepositoryDb,
  input: StartSkillEvolutionAttemptInput,
): Promise<StartedSkillEvolutionAttempt> {
  const startedAt = input.startedAt ?? new Date();
  const id = skillEvolutionAttemptId(input.runId, input.nodeId, input.attempt, input.itemKey);
  await db
    .insert(skillEvolutionAttempts)
    .values({
      id,
      workspaceId: input.workspaceId,
      graphId: input.graphId,
      nodeId: input.nodeId,
      runId: input.runId,
      attempt: input.attempt,
      itemKey: input.itemKey ?? '',
      status: 'running',
      insightFingerprint: input.insightFingerprint ?? null,
      createdAt: startedAt,
    })
    .onConflictDoUpdate({
      target: skillEvolutionAttempts.id,
      set: {
        workspaceId: input.workspaceId,
        graphId: input.graphId,
        nodeId: input.nodeId,
        runId: input.runId,
        attempt: input.attempt,
        itemKey: input.itemKey ?? '',
        status: 'running',
        reasonCode: null,
        reasonMessage: null,
        gateStatus: null,
        gateSummary: null,
        insightFingerprint: input.insightFingerprint ?? null,
        rounds: null,
        durationMs: null,
        createdAt: startedAt,
        finishedAt: null,
      },
    });
  return { id, startedAt };
}

export interface FinishSkillEvolutionAttemptInput {
  id: string;
  status: Exclude<SkillEvolutionAttemptStatus, 'running'>;
  reasonCode?: string;
  reasonMessage?: string;
  gateStatus?: string;
  gateSummary?: Record<string, unknown>;
  rounds?: number;
  durationMs?: number;
  finishedAt?: Date;
}

export async function finishSkillEvolutionAttempt(
  db: RepositoryDb,
  input: FinishSkillEvolutionAttemptInput,
): Promise<void> {
  await db
    .update(skillEvolutionAttempts)
    .set({
      status: input.status,
      reasonCode: input.reasonCode ?? null,
      reasonMessage: input.reasonMessage ?? null,
      gateStatus: input.gateStatus ?? null,
      gateSummary: input.gateSummary ?? null,
      rounds: input.rounds ?? null,
      durationMs: input.durationMs ?? null,
      finishedAt: input.finishedAt ?? new Date(),
    })
    .where(eq(skillEvolutionAttempts.id, input.id));
}

/** Map one attempts row to the locked HTTP view (absent optional fields omitted). */
export function toSkillEvolutionAttemptView(
  row: SkillEvolutionAttemptRow,
): SkillEvolutionAttemptView {
  return {
    id: row.id,
    nodeId: row.nodeId,
    runId: row.runId,
    attempt: row.attempt,
    ...(row.itemKey === '' ? {} : { itemKey: row.itemKey }),
    status: row.status,
    ...(row.reasonCode == null ? {} : { reasonCode: row.reasonCode }),
    ...(row.reasonMessage == null ? {} : { reasonMessage: row.reasonMessage }),
    ...(row.gateStatus == null ? {} : { gateStatus: row.gateStatus }),
    ...(row.gateSummary == null ? {} : { gateSummary: row.gateSummary }),
    ...(row.rounds == null ? {} : { rounds: row.rounds }),
    ...(row.durationMs == null ? {} : { durationMs: row.durationMs }),
    createdAt: (row.createdAt instanceof Date ? row.createdAt : new Date(row.createdAt)).toISOString(),
    ...(row.finishedAt == null
      ? {}
      : {
          finishedAt: (row.finishedAt instanceof Date
            ? row.finishedAt
            : new Date(row.finishedAt)
          ).toISOString(),
        }),
    ...(row.acknowledgedAt == null
      ? {}
      : {
          acknowledgedAt: (row.acknowledgedAt instanceof Date
            ? row.acknowledgedAt
            : new Date(row.acknowledgedAt)
          ).toISOString(),
        }),
  };
}

/** Latest attempts for one node, newest first (used by the repair brake and records). */
export async function listRecentSkillEvolutionAttempts(
  db: RepositoryDb,
  params: { workspaceId: string; graphId: string; nodeId: string; limit?: number },
): Promise<SkillEvolutionAttemptRow[]> {
  return await db
    .select()
    .from(skillEvolutionAttempts)
    .where(
      and(
        eq(skillEvolutionAttempts.workspaceId, params.workspaceId),
        eq(skillEvolutionAttempts.graphId, params.graphId),
        eq(skillEvolutionAttempts.nodeId, params.nodeId),
      ),
    )
    .orderBy(desc(skillEvolutionAttempts.createdAt), desc(skillEvolutionAttempts.id))
    .limit(params.limit ?? 20);
}

// ---------------------------------------------------------------------------
// Issue #108 L1/L5: node freeze state and version rollback events
// ---------------------------------------------------------------------------

export type SkillVersionPointerRow = typeof skillVersionPointers.$inferSelect;

export async function loadSkillVersionPointer(
  db: RepositoryDb,
  params: { workspaceId: string; graphId: string; nodeId: string },
): Promise<SkillVersionPointerRow | null> {
  const rows = await db
    .select()
    .from(skillVersionPointers)
    .where(
      and(
        eq(skillVersionPointers.workspaceId, params.workspaceId),
        eq(skillVersionPointers.graphId, params.graphId),
        eq(skillVersionPointers.nodeId, params.nodeId),
      ),
    )
    .limit(1);
  return rows[0] ?? null;
}

/**
 * Read one node's anti-oscillation freeze state. A freeze is active while
 * `evolution_frozen_at` is set and `evolution_frozen_until` is either absent (indefinite,
 * the auto-rollback default) or in the future.
 */
export async function loadNodeFrozenState(
  db: RepositoryDb,
  params: { workspaceId: string; graphId: string; nodeId: string },
  now: Date = new Date(),
): Promise<{ frozen: boolean; pointer: SkillVersionPointerRow | null; state?: SkillEvolutionFrozenState }> {
  const pointer = await loadSkillVersionPointer(db, params);
  if (pointer === null || pointer.evolutionFrozenAt === null) {
    return { frozen: false, pointer };
  }
  const untilRaw = pointer.evolutionFrozenUntil;
  const until =
    untilRaw === null || untilRaw === undefined
      ? null
      : untilRaw instanceof Date
        ? untilRaw
        : new Date(untilRaw);
  const active = until === null || until.getTime() > now.getTime();
  if (!active) return { frozen: false, pointer };
  const frozenAt =
    pointer.evolutionFrozenAt instanceof Date
      ? pointer.evolutionFrozenAt
      : new Date(pointer.evolutionFrozenAt);
  return {
    frozen: true,
    pointer,
    state: {
      frozenAt: frozenAt.toISOString(),
      ...(until === null ? {} : { frozenUntil: until.toISOString() }),
      ...(pointer.evolutionFrozenReason === null
        ? {}
        : { reason: pointer.evolutionFrozenReason }),
      epoch: pointer.epoch,
    },
  };
}

export async function isNodeEvolutionFrozen(
  db: RepositoryDb,
  params: { workspaceId: string; graphId: string; nodeId: string },
  now?: Date,
): Promise<boolean> {
  return (await loadNodeFrozenState(db, params, now)).frozen;
}

/** Deterministic idempotency key for one auto-rollback audit event. */
export function skillVersionRollbackEventId(params: {
  graphId: string;
  nodeId: string;
  versionId: string;
  baselineVersionId?: string;
}): string {
  return `sve:rolled_back:${params.graphId}:${params.nodeId}:${params.versionId}:${params.baselineVersionId ?? ''}`;
}

export interface RecordSkillVersionEventInput {
  id: string;
  workspaceId: string;
  graphId: string;
  nodeId: string;
  versionId?: string;
  baselineVersionId?: string;
  kind: typeof skillVersionEvents.$inferInsert['kind'];
  actor?: 'auto' | 'manual';
  detail?: Record<string, unknown>;
}

/** Insert one version audit event; a replay with the same deterministic id is a no-op. */
export async function recordSkillVersionEventIdempotent(
  db: RepositoryDb,
  input: RecordSkillVersionEventInput,
): Promise<void> {
  await db
    .insert(skillVersionEvents)
    .values({
      id: input.id,
      workspaceId: input.workspaceId,
      graphId: input.graphId,
      nodeId: input.nodeId,
      versionId: input.versionId ?? null,
      baselineVersionId: input.baselineVersionId ?? null,
      kind: input.kind,
      actor: input.actor ?? null,
      detail: input.detail ?? null,
    })
    .onConflictDoNothing({ target: skillVersionEvents.id });
}

/**
 * Move the node pointer to the restored stable version and record the anti-oscillation
 * freeze in the same row: `evolution_frozen_until = null` means the freeze is indefinite
 * until an operator manually unfreezes/re-enables evolution.
 */
export async function freezePointerAfterAutoRollback(
  db: RepositoryDb,
  params: {
    workspaceId: string;
    graphId: string;
    nodeId: string;
    targetVersionId: string;
    reason: string;
    now?: Date;
  },
): Promise<void> {
  const now = params.now ?? new Date();
  await db
    .insert(skillVersionPointers)
    .values({
      workspaceId: params.workspaceId,
      graphId: params.graphId,
      nodeId: params.nodeId,
      activeVersionId: params.targetVersionId,
      epoch: 1,
      evolutionFrozenAt: now,
      evolutionFrozenUntil: null,
      evolutionFrozenReason: params.reason,
      rolledBackToVersionId: params.targetVersionId,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: [
        skillVersionPointers.workspaceId,
        skillVersionPointers.graphId,
        skillVersionPointers.nodeId,
      ],
      set: {
        activeVersionId: params.targetVersionId,
        rolledBackToVersionId: params.targetVersionId,
        evolutionFrozenAt: now,
        evolutionFrozenUntil: null,
        evolutionFrozenReason: params.reason,
        epoch: sql`${skillVersionPointers.epoch} + 1`,
        updatedAt: now,
      },
    });
}
