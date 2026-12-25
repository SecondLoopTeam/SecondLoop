import { randomUUID } from 'node:crypto';
import { and, asc, desc, eq, inArray, ne, sql } from 'drizzle-orm';
import {
  artifacts as artifactsTable,
  frozenLists,
  runItems,
  runNodeAutoRelease,
  runs,
  skillVersionSamples,
  skillVersionTrials,
  skillVersions,
} from '@secondloop/db/schema';
import {
  buildSkillVariantOverride,
} from './skill-evolve-guard.js';
import {
  RUN_ABORTED_EVENT,
} from '@secondloop/adapters-selfhost';
import type {
  ArtifactEnvelope,
  ArtifactItem,
  BlackboardSnapshot,
  GraphIR,
  SkillVariantPackage,
  SkillVersionTrialComparison,
  SkillVersionTrialMetrics,
  SkillVersionTrialMode,
  SkillVersionTrialStatus,
  SkillVersionTrialView,
  StepNode,
  TrialScope,
} from '@secondloop/core';
import type { Dependencies } from './deps.js';
import {
  evaluateTrialSafety,
} from './skill-trial-safety.js';
import {
  loadSkillVersionRow,
  toSkillVersionTrialView,
  TrialIneligibleError,
  TrialNotFoundError,
  TrialRequestError,
  type SkillVersionTrialRow,
} from './skill-version-state.js';
import { deriveRunModelStepNeeds } from './run-graph-helpers.js';
import { loadVersionStats } from './skill-run-insights.js';
import { recordSkillVersionEventIdempotent as recordEvent } from './skill-evolve-runtime.js';

export {
  TrialIneligibleError,
  TrialNotFoundError,
  TrialRequestError,
  toSkillVersionTrialView,
} from './skill-version-state.js';

/**
 * Issue #110 A3: controlled Skill version trials (`shadow` / `nextN`) with budget and
 * wall-clock stop-loss.
 *
 * Reconciliation is pull-based (`reconcileTrialProgress`) on top of the existing run/sample
 * tables: it never needs a hook in `run-function.ts`. The `skill-trial-deadline` Inngest
 * function and `GET .../trials` call it. A trial can only pass/fail/time-out; it never
 * auto-promotes a version (promotion stays an explicit operator action).
 */

export const TRIAL_DEFAULT_SAMPLE_N = 3;
export const TRIAL_MAX_SAMPLE_N = 10;
export const TRIAL_MAX_WALL_MS = 10 * 60 * 1000;
export const TRIAL_MAX_TOKENS_PER_RUN = 120_000;
export const TRIAL_MAX_MODEL_CALLS = 30;
export const TRIAL_MAX_SANDBOX_SECONDS = 300;
export const TRIAL_MAX_CONCURRENT_PER_NODE = 1;
export const TRIAL_MAX_CONCURRENT_PER_WORKSPACE = 2;
export const CANARY_NEXT_N_DEFAULT = 5;
export const CANARY_NEXT_N_MAX = 10;
export const CANARY_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/** Minimum candidate success rate required to pass a finished trial. */
export const TRIAL_PASS_MIN_SUCCESS_RATE = 0.5;

const SKILL_TRIAL_DEADLINE_EVENT_NAME = 'secondloop/skill.trial.deadline';
const TRIAL_NOISE_FAILURE_CATEGORIES = new Set([
  'upstream_noise',
  'infra',
  'aborted',
  'external_noise',
  'non_skill_failure',
]);

type TrialSampleRow = typeof skillVersionSamples.$inferSelect;

function isEffectiveTrialSample(sample: TrialSampleRow): boolean {
  return (
    sample.outcome !== 'aborted' &&
    !TRIAL_NOISE_FAILURE_CATEGORIES.has(sample.failureCategory ?? '')
  );
}

/**
 * Collapse retry attempts to one terminal row per `(runId, itemKey)` and drop noise/aborted
 * samples, matching `loadVersionStats`' SQL口径 so trial accounting and comparison agree.
 */
function dedupeEffectiveTrialSamples(rows: readonly TrialSampleRow[]): TrialSampleRow[] {
  const byKey = new Map<string, TrialSampleRow>();
  for (const row of rows) {
    if (!isEffectiveTrialSample(row)) continue;
    const key = `${row.runId}\u0000${row.itemKey ?? ''}`;
    const current = byKey.get(key);
    if (current === undefined) {
      byKey.set(key, row);
      continue;
    }
    const currentAt = asDate(current.createdAt).getTime();
    const nextAt = asDate(row.createdAt).getTime();
    if (row.attempt > current.attempt || (row.attempt === current.attempt && nextAt >= currentAt)) {
      byKey.set(key, row);
    }
  }
  return [...byKey.values()].sort(
    (left, right) => asDate(left.createdAt).getTime() - asDate(right.createdAt).getTime(),
  );
}

function average(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function summarizeTrialSamples(
  versionId: string,
  rows: readonly TrialSampleRow[],
): SkillVersionTrialMetricsWithConsumption {
  const durations: number[] = [];
  const promptTokens: number[] = [];
  const completionTokens: number[] = [];
  const modelCalls: number[] = [];
  const failureCounts: Record<string, number> = {};
  let successCount = 0;
  for (const row of rows) {
    if (row.outcome === 'succeeded') successCount += 1;
    else {
      const category = row.failureCategory ?? 'unknown';
      failureCounts[category] = (failureCounts[category] ?? 0) + 1;
    }
    if (row.durationMs !== null && row.durationMs !== undefined) durations.push(row.durationMs);
    if (row.promptTokens !== null && row.promptTokens !== undefined) {
      promptTokens.push(row.promptTokens);
    }
    if (row.completionTokens !== null && row.completionTokens !== undefined) {
      completionTokens.push(row.completionTokens);
    }
    if (row.modelCalls !== null && row.modelCalls !== undefined) modelCalls.push(row.modelCalls);
  }
  const sampleCount = rows.length;
  const avgPromptTokens = average(promptTokens);
  const avgCompletionTokens = average(completionTokens);
  const avgDurationMs = average(durations);
  const avgModelCalls = average(modelCalls);
  return {
    versionId,
    sampleCount,
    successCount,
    successRate: sampleCount === 0 ? 0 : successCount / sampleCount,
    ...(avgDurationMs === null ? {} : { avgDurationMs }),
    ...(avgModelCalls === null ? {} : { avgModelCalls }),
    ...(avgPromptTokens === null ? {} : { avgPromptTokens }),
    ...(avgCompletionTokens === null ? {} : { avgCompletionTokens }),
    ...(Object.keys(failureCounts).length === 0 ? {} : { failureCounts }),
  };
}

async function loadTrialEffectiveSamples(
  deps: Dependencies,
  row: SkillVersionTrialRow,
): Promise<TrialSampleRow[]> {
  const runIds = Array.isArray(row.runIds) ? row.runIds : [];
  if (runIds.length === 0) return [];
  const rawSamples = await deps.db
    .select()
    .from(skillVersionSamples)
    .where(
      and(
        eq(skillVersionSamples.workspaceId, row.workspaceId),
        eq(skillVersionSamples.graphId, row.graphId),
        eq(skillVersionSamples.nodeId, row.nodeId),
        eq(skillVersionSamples.versionId, row.candidateVersionId),
        inArray(skillVersionSamples.runId, runIds),
      ),
    );
  return dedupeEffectiveTrialSamples(rawSamples);
}

const TERMINAL_TRIAL_STATUSES: readonly SkillVersionTrialStatus[] = [
  'succeeded',
  'failed',
  'timed_out',
  'budget_exceeded',
  'cancelled',
  'expired',
];

function isTerminalTrialStatus(status: SkillVersionTrialStatus): boolean {
  return TERMINAL_TRIAL_STATUSES.includes(status);
}

function asDate(value: Date | string): Date {
  return value instanceof Date ? value : new Date(value);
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

function resolveSampleN(mode: SkillVersionTrialMode, raw: unknown): number {
  const max = mode === 'nextN' ? CANARY_NEXT_N_MAX : TRIAL_MAX_SAMPLE_N;
  const fallback = mode === 'nextN' ? CANARY_NEXT_N_DEFAULT : TRIAL_DEFAULT_SAMPLE_N;
  if (raw === undefined || raw === null) return fallback;
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1) {
    throw new TrialRequestError('invalid_sample_n', 'sampleN 必须是正整数');
  }
  if (raw > max) {
    throw new TrialRequestError('sample_n_out_of_range', `sampleN 不能超过上限 ${max}`);
  }
  return raw;
}

function buildTrialBudget(): Record<string, unknown> {
  return {
    maxWallMs: TRIAL_MAX_WALL_MS,
    maxTokensPerRun: TRIAL_MAX_TOKENS_PER_RUN,
    maxModelCalls: TRIAL_MAX_MODEL_CALLS,
    maxSandboxSeconds: TRIAL_MAX_SANDBOX_SECONDS,
  };
}

function artifactItemsInclude(items: readonly ArtifactItem[], itemKey: string): boolean {
  return items.some((item) => item.elementId === itemKey);
}

function artifactItemsOfRows(
  rows: ReadonlyArray<{
    itemKey?: string | null;
    items?: unknown;
    summary?: string | null;
    storageUri?: string | null;
  }>,
): ArtifactItem[] {
  const byId = new Map<string, ArtifactItem>();
  const ordered: ArtifactItem[] = [];
  const add = (item: ArtifactItem): void => {
    if (byId.has(item.elementId)) return;
    byId.set(item.elementId, item);
    ordered.push(item);
  };
  for (const row of rows) {
    if (!Array.isArray(row.items)) continue;
    for (const raw of row.items) {
      if (
        raw !== null &&
        typeof raw === 'object' &&
        typeof (raw as { elementId?: unknown }).elementId === 'string'
      ) {
        add(raw as ArtifactItem);
      }
    }
  }
  for (const row of rows) {
    const key = row.itemKey;
    if (typeof key !== 'string' || key === '' || byId.has(key)) continue;
    add({
      elementId: key,
      ...(typeof row.summary === 'string' && row.summary !== '' ? { title: row.summary } : {}),
      ...(typeof row.storageUri === 'string' && row.storageUri !== ''
        ? { payloadRef: row.storageUri }
        : {}),
    });
  }
  return ordered;
}

async function loadTrialRow(
  deps: Dependencies,
  workspaceId: string,
  trialId: string,
): Promise<SkillVersionTrialRow | null> {
  const rows = await deps.db
    .select()
    .from(skillVersionTrials)
    .where(
      and(
        eq(skillVersionTrials.workspaceId, workspaceId),
        eq(skillVersionTrials.id, trialId),
      ),
    )
    .limit(1);
  return rows[0] ?? null;
}

export async function listTrialRows(
  deps: Dependencies,
  params: { workspaceId?: string; graphId: string; nodeId?: string; limit?: number },
): Promise<SkillVersionTrialRow[]> {
  const workspaceId = params.workspaceId ?? deps.config.workspaceId;
  const scope = [
    eq(skillVersionTrials.workspaceId, workspaceId),
    eq(skillVersionTrials.graphId, params.graphId),
  ];
  if (params.nodeId !== undefined) scope.push(eq(skillVersionTrials.nodeId, params.nodeId));
  return await deps.db
    .select()
    .from(skillVersionTrials)
    .where(and(...scope))
    .orderBy(desc(skillVersionTrials.createdAt), desc(skillVersionTrials.id))
    .limit(params.limit ?? 50);
}

export async function listSkillVersionTrials(
  deps: Dependencies,
  params: { workspaceId?: string; graphId: string; nodeId?: string; limit?: number },
): Promise<SkillVersionTrialView[]> {
  const rows = await listTrialRows(deps, params);
  return rows.map(toSkillVersionTrialView);
}

async function abortTrialRuns(
  deps: Dependencies,
  runIds: readonly string[],
  now: Date,
): Promise<void> {
  if (runIds.length === 0) return;
  let abortedIds: string[] = [];
  try {
    const rows = await deps.db
      .update(runs)
      .set({ status: 'aborted', updatedAt: now })
      .where(and(inArray(runs.id, [...runIds]), inArray(runs.status, ['queued', 'running'])))
      .returning({ id: runs.id });
    abortedIds = rows.map((row) => row.id);
  } catch {
    abortedIds = [];
  }
  const ids = abortedIds.length > 0 ? abortedIds : [];
  if (ids.length === 0) return;
  const inngest = deps.inngest as unknown as
    | { send?: (event: { name: string; data: Record<string, unknown> }) => Promise<unknown> }
    | undefined;
  if (inngest === undefined || typeof inngest.send !== 'function') return;
  for (const runId of ids) {
    try {
      await inngest.send.call(inngest, { name: RUN_ABORTED_EVENT, data: { runId } });
    } catch {
      // Best-effort abort notification: the run row is already marked aborted.
    }
  }
}

/** Local extension of trial metrics with token consumption + failure attribution. */
export type SkillVersionTrialMetricsWithConsumption = SkillVersionTrialMetrics & {
  avgPromptTokens?: number;
  avgCompletionTokens?: number;
  failureCounts?: Record<string, number>;
};

export type SkillVersionTrialComparisonWithConsumption = Omit<
  SkillVersionTrialComparison,
  'candidate' | 'baseline'
> & {
  candidate: SkillVersionTrialMetricsWithConsumption;
  baseline?: SkillVersionTrialMetricsWithConsumption;
};

function toMetrics(
  versionId: string,
  stats: Awaited<ReturnType<typeof loadVersionStats>>,
): SkillVersionTrialMetricsWithConsumption {
  return {
    versionId,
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
  };
}

export async function computeTrialComparison(
  deps: Dependencies,
  row: SkillVersionTrialRow,
  windowN?: number,
): Promise<SkillVersionTrialComparisonWithConsumption> {
  const window = windowN ?? Math.max(1000, row.targetSamples + row.completedSamples + 10);
  const candidateSamples = await loadTrialEffectiveSamples(deps, row);
  // P1-6: candidate metrics are scoped to this trial's own run_ids. Historical samples for
  // the same version (e.g. 10 old successes) must never dilute a failing trial.
  const candidate = summarizeTrialSamples(row.candidateVersionId, candidateSamples);
  if (row.baselineVersionId === null || row.baselineVersionId === undefined) {
    return { mode: row.mode, candidate };
  }
  const baselineStats = await loadVersionStats(deps.db, {
    workspaceId: row.workspaceId,
    graphId: row.graphId,
    nodeId: row.nodeId,
    versionId: row.baselineVersionId,
    windowN: window,
  });
  const baseline = toMetrics(row.baselineVersionId, baselineStats);
  return {
    mode: row.mode,
    candidate,
    baseline,
    successRateDelta: candidate.successRate - baseline.successRate,
    ...(candidate.avgDurationMs === undefined ||
    candidate.avgDurationMs === null ||
    baseline.avgDurationMs === undefined ||
    baseline.avgDurationMs === null
      ? {}
      : { avgDurationMsDelta: candidate.avgDurationMs - baseline.avgDurationMs }),
  };
}

/** Backwards-friendly alias for callers naming the comparison helper explicitly. */
export const buildTrialComparison = computeTrialComparison;

async function finalizeTrial(
  deps: Dependencies,
  row: SkillVersionTrialRow,
  status: Exclude<SkillVersionTrialStatus, 'pending' | 'running'>,
  now: Date,
  reasonCode: string,
  comparison?: SkillVersionTrialComparisonWithConsumption,
): Promise<{
  row: SkillVersionTrialRow;
  comparison?: SkillVersionTrialComparisonWithConsumption;
}> {
  const updated = await deps.db
    .update(skillVersionTrials)
    .set({ status, finishedAt: now })
    .where(
      and(
        eq(skillVersionTrials.workspaceId, row.workspaceId),
        eq(skillVersionTrials.id, row.id),
        inArray(skillVersionTrials.status, ['pending', 'running']),
      ),
    )
    .returning();
  const finalRow = updated[0] ?? row;
  if (updated[0] === undefined) {
    return { row: finalRow, ...(comparison === undefined ? {} : { comparison }) };
  }
  if (status !== 'succeeded') {
    await abortTrialRuns(deps, Array.isArray(row.runIds) ? row.runIds : [], now);
  }
  const kind = status === 'succeeded' ? 'trial_passed' : 'trial_failed';
  await recordEvent(deps.db, {
    id: `sve:${kind}:${row.id}`,
    workspaceId: row.workspaceId,
    graphId: row.graphId,
    nodeId: row.nodeId,
    versionId: row.candidateVersionId,
    ...(row.baselineVersionId === null || row.baselineVersionId === undefined
      ? {}
      : { baselineVersionId: row.baselineVersionId }),
    kind,
    actor: 'auto',
    detail: {
      trialId: row.id,
      status,
      reasonCode,
      mode: row.mode,
      completedSamples: row.completedSamples,
      targetSamples: row.targetSamples,
      ...(comparison === undefined ? {} : { comparison }),
    },
  });
  return { row: finalRow, ...(comparison === undefined ? {} : { comparison }) };
}

export interface ReconcileTrialResult {
  trial: SkillVersionTrialView;
  changed: boolean;
  comparison?: SkillVersionTrialComparisonWithConsumption;
}

export interface ReconcileTrialOptions {
  now?: Date;
  workspaceId?: string;
}

/**
 * Reconcile one controlled trial from its runs + long-term samples.
 *
 * Updates `completed_samples`, enforces wall-clock / budget / 24h nextN expiry (aborting
 * in-flight runs and emitting `trial_failed`), and finalizes at `target_samples` with
 * `trial_passed`/`trial_failed` + candidate-vs-baseline comparison. Never promotes a version.
 */
export async function reconcileTrialProgress(
  deps: Dependencies,
  trialId: string,
  options?: Date | ReconcileTrialOptions,
): Promise<ReconcileTrialResult> {
  const opts: ReconcileTrialOptions =
    options instanceof Date ? { now: options } : (options ?? {});
  const now = opts.now ?? new Date();
  const workspaceId = opts.workspaceId ?? deps.config.workspaceId;
  const row = await loadTrialRow(deps, workspaceId, trialId);
  if (row === null) throw new TrialNotFoundError(trialId);

  if (isTerminalTrialStatus(row.status)) {
    const comparison = await computeTrialComparison(deps, row).catch(() => undefined);
    return {
      trial: toSkillVersionTrialView(row),
      changed: false,
      ...(comparison === undefined ? {} : { comparison }),
    };
  }

  // Refresh effective completed samples before any terminal/stop-loss audit event (P2-6).
  const samples = await loadTrialEffectiveSamples(deps, row);
  const completed = samples.length;
  let workingRow = row;
  if (completed !== row.completedSamples) {
    const updated = await deps.db
      .update(skillVersionTrials)
      .set({ completedSamples: completed })
      .where(eq(skillVersionTrials.id, row.id))
      .returning();
    workingRow = updated[0] ?? { ...row, completedSamples: completed };
  }

  if (workingRow.mode === 'nextN') {
    const age = now.getTime() - asDate(workingRow.createdAt).getTime();
    if (age > CANARY_MAX_AGE_MS) {
      const comparison = await computeTrialComparison(deps, workingRow).catch(() => undefined);
      const finalized = await finalizeTrial(
        deps,
        workingRow,
        'expired',
        now,
        'canary_max_age',
        comparison,
      );
      return {
        trial: toSkillVersionTrialView(finalized.row),
        changed: true,
        ...(comparison === undefined ? {} : { comparison }),
      };
    }
  }

  // P0-2: the 10-minute `maxWallMs` stop-loss only applies to a `shadow` trial's total
  // wall-clock. `nextN` canaries live until CANARY_MAX_AGE_MS (24h) so they can collect
  // real production runs instead of being killed after 10~15 minutes.
  const startedAt =
    workingRow.startedAt === null ? asDate(workingRow.createdAt) : asDate(workingRow.startedAt);
  const maxWallMs =
    typeof workingRow.budget?.['maxWallMs'] === 'number'
      ? (workingRow.budget['maxWallMs'] as number)
      : TRIAL_MAX_WALL_MS;
  if (
    workingRow.mode === 'shadow' &&
    now.getTime() - startedAt.getTime() > maxWallMs
  ) {
    const comparison = await computeTrialComparison(deps, workingRow).catch(() => undefined);
    const finalized = await finalizeTrial(
      deps,
      workingRow,
      'timed_out',
      now,
      'wall_timeout',
      comparison,
    );
    return {
      trial: toSkillVersionTrialView(finalized.row),
      changed: true,
      ...(comparison === undefined ? {} : { comparison }),
    };
  }

  const maxTokensPerRun =
    typeof workingRow.budget?.['maxTokensPerRun'] === 'number'
      ? (workingRow.budget['maxTokensPerRun'] as number)
      : TRIAL_MAX_TOKENS_PER_RUN;
  const maxModelCalls =
    typeof workingRow.budget?.['maxModelCalls'] === 'number'
      ? (workingRow.budget['maxModelCalls'] as number)
      : TRIAL_MAX_MODEL_CALLS;
  const maxSandboxSeconds =
    typeof workingRow.budget?.['maxSandboxSeconds'] === 'number'
      ? (workingRow.budget['maxSandboxSeconds'] as number)
      : TRIAL_MAX_SANDBOX_SECONDS;

  const usageByRun = new Map<
    string,
    { tokens: number; modelCalls: number; sandboxSeconds: number }
  >();
  for (const sample of samples) {
    const current = usageByRun.get(sample.runId) ?? {
      tokens: 0,
      modelCalls: 0,
      sandboxSeconds: 0,
    };
    current.tokens += (sample.promptTokens ?? 0) + (sample.completionTokens ?? 0);
    current.modelCalls += sample.modelCalls ?? 0;
    current.sandboxSeconds += sample.sandboxSeconds ?? 0;
    usageByRun.set(sample.runId, current);
  }
  let budgetReason: string | undefined;
  for (const usage of usageByRun.values()) {
    if (usage.tokens > maxTokensPerRun) budgetReason = 'max_tokens_per_run';
    if (usage.modelCalls > maxModelCalls) budgetReason = 'max_model_calls';
    if (usage.sandboxSeconds > maxSandboxSeconds) budgetReason = 'max_sandbox_seconds';
  }
  if (budgetReason !== undefined) {
    const comparison = await computeTrialComparison(deps, workingRow).catch(() => undefined);
    const finalized = await finalizeTrial(
      deps,
      workingRow,
      'budget_exceeded',
      now,
      budgetReason,
      comparison,
    );
    return {
      trial: toSkillVersionTrialView(finalized.row),
      changed: true,
      ...(comparison === undefined ? {} : { comparison }),
    };
  }

  if (completed >= workingRow.targetSamples) {
    const comparison = await computeTrialComparison(deps, workingRow);
    const candidate = comparison.candidate;
    const baseline = comparison.baseline;
    const passed =
      candidate.successRate >= TRIAL_PASS_MIN_SUCCESS_RATE &&
      (baseline === undefined || candidate.successRate >= baseline.successRate - 1e-9);
    const status = passed ? 'succeeded' : 'failed';
    const finalized = await finalizeTrial(
      deps,
      workingRow,
      status,
      now,
      passed ? 'trial_passed' : 'trial_failed',
      comparison,
    );
    return {
      trial: toSkillVersionTrialView(finalized.row),
      changed: true,
      comparison,
    };
  }

  return {
    trial: toSkillVersionTrialView(workingRow),
    changed: workingRow.completedSamples !== row.completedSamples,
  };
}

export interface ReconcileActiveTrialsResult {
  checked: number;
  updated: number;
  trials: SkillVersionTrialView[];
}

/** Reconcile every running/pending trial (optionally scoped), used by the deadline function. */
export async function reconcileActiveTrials(
  deps: Dependencies,
  params: {
    workspaceId?: string;
    graphId?: string;
    nodeId?: string;
    now?: Date;
    limit?: number;
  } = {},
): Promise<ReconcileActiveTrialsResult> {
  const workspaceId = params.workspaceId ?? deps.config.workspaceId;
  const scope = [
    eq(skillVersionTrials.workspaceId, workspaceId),
    inArray(skillVersionTrials.status, ['pending', 'running']),
  ];
  if (params.graphId !== undefined) scope.push(eq(skillVersionTrials.graphId, params.graphId));
  if (params.nodeId !== undefined) scope.push(eq(skillVersionTrials.nodeId, params.nodeId));
  const rows = await deps.db
    .select()
    .from(skillVersionTrials)
    .where(and(...scope))
    .orderBy(asc(skillVersionTrials.createdAt), asc(skillVersionTrials.id))
    .limit(params.limit ?? 50);
  let updated = 0;
  const trials: SkillVersionTrialView[] = [];
  for (const row of rows) {
    try {
      const result = await reconcileTrialProgress(deps, row.id, {
        workspaceId,
        ...(params.now === undefined ? {} : { now: params.now }),
      });
      if (result.changed) updated += 1;
      trials.push(result.trial);
    } catch {
      // One corrupt/zombie trial must not stop stop-loss for every other active trial.
    }
  }
  return { checked: rows.length, updated, trials };
}

// ---------------------------------------------------------------------------
// Start a trial (shadow dispatch or nextN plan)
// ---------------------------------------------------------------------------

export interface StartSkillVersionTrialInput {
  workspaceId?: string;
  graphId: string;
  nodeId: string;
  candidateVersionId: string;
  baselineVersionId?: string;
  mode: SkillVersionTrialMode;
  sampleN?: number;
  sourceRunId?: string;
  itemKey?: string;
  itemKeys?: string[];
  now?: Date;
}

export interface StartSkillVersionTrialResult {
  trial: SkillVersionTrialView;
  runId?: string;
}

async function resolveShadowFrozenRefs(
  deps: Dependencies,
  params: {
    workspaceId: string;
    runId: string;
    stepId: string;
    graph: GraphIR;
    itemKeys: readonly string[];
  },
): Promise<Record<string, string> | undefined> {
  const graph = params.graph;
  const coversAll = (items: readonly ArtifactItem[]): boolean =>
    params.itemKeys.every((itemKey) => artifactItemsInclude(items, itemKey));
  const elementEdge = graph.edges.find(
    (edge) =>
      edge.target === params.stepId &&
      edge.direction === 'artifact_to_step' &&
      edge.fanout === 'element',
  );
  if (elementEdge === undefined) return undefined;
  const sourceNodeId = elementEdge.source;
  const frozenRows = await deps.db
    .select()
    .from(frozenLists)
    .where(
      and(
        eq(frozenLists.workspaceId, params.workspaceId),
        eq(frozenLists.sourceNodeId, sourceNodeId),
      ),
    )
    .orderBy(desc(frozenLists.createdAt));
  const frozenMatch = frozenRows.find((row) =>
    coversAll(((row.artifact as ArtifactEnvelope | null)?.items ?? []) as ArtifactItem[]),
  );
  if (frozenMatch !== undefined) return { [sourceNodeId]: frozenMatch.id };

  const baseSourceRows = await deps.db
    .select()
    .from(artifactsTable)
    .where(
      and(
        eq(artifactsTable.runId, params.runId),
        eq(artifactsTable.nodeId, sourceNodeId),
      ),
    );
  let derivedRows: typeof baseSourceRows | undefined;
  let derivedItems = artifactItemsOfRows(baseSourceRows);
  if (coversAll(derivedItems)) {
    derivedRows = baseSourceRows;
  } else {
    const outputArtifactId = graph.edges.find(
      (edge) =>
        edge.source === params.stepId &&
        edge.direction === 'step_to_artifact' &&
        edge.kind === 'data',
    )?.target;
    if (outputArtifactId !== undefined) {
      const outRows = await deps.db
        .select()
        .from(artifactsTable)
        .where(
          and(
            eq(artifactsTable.runId, params.runId),
            eq(artifactsTable.nodeId, outputArtifactId),
          ),
        );
      const outItems = artifactItemsOfRows(outRows);
      if (coversAll(outItems)) {
        derivedRows = outRows;
        derivedItems = outItems;
      }
    }
    if (derivedRows === undefined) {
      const itemRows = await deps.db
        .select()
        .from(runItems)
        .where(
          and(
            eq(runItems.runId, params.runId),
            eq(runItems.nodeId, params.stepId),
            inArray(runItems.itemKey, [...params.itemKeys]),
          ),
        );
      const available = new Set(itemRows.map((row) => row.itemKey));
      if (params.itemKeys.every((itemKey) => available.has(itemKey))) {
        derivedRows = [];
        derivedItems = params.itemKeys.map((itemKey) => ({ elementId: itemKey }));
      }
    }
  }
  if (!coversAll(derivedItems)) {
    const missing = params.itemKeys.filter((itemKey) => !artifactItemsInclude(derivedItems, itemKey));
    throw new TrialRequestError(
      'upstream_item_unavailable',
      `受控试跑无法找到 ${params.stepId} 所需上游列表项 ${missing.join(', ')}`,
    );
  }
  if (derivedRows === undefined) return undefined;
  const sourceNode = graph.nodes.find((node) => node.id === sourceNodeId);
  const media = sourceNode?.nodeType === 'artifact' ? sourceNode.dataType.media : 'markdown';
  const baseRow = derivedRows.find((row) => row.itemKey === '') ?? derivedRows[0];
  const firstItem = params.itemKeys[0];
  const artifact: ArtifactEnvelope = {
    artifactId: `derived:${params.runId}:${sourceNodeId}`,
    runId: params.runId,
    nodeId: sourceNodeId,
    attempt: 1,
    inputHash: `derived:${params.runId}:${sourceNodeId}`,
    type: (baseRow?.type as ArtifactEnvelope['type'] | undefined) ?? media,
    summary:
      baseRow?.summary ??
      (firstItem === undefined
        ? `${String(derivedItems.length)} items`
        : derivedItems.find((item) => item.elementId === firstItem)?.title) ??
      `${String(derivedItems.length)} items`,
    storageUri:
      baseRow?.storageUri ?? `artifact://derived/${params.runId}/${sourceNodeId}`,
    sizeBytes: baseRow?.sizeBytes ?? 0,
    ...(baseRow?.previewMeta == null
      ? {}
      : { previewMeta: baseRow.previewMeta as Record<string, unknown> }),
    items: derivedItems,
    origin: 'run',
  };
  const frozenListId = randomUUID();
  await deps.db.insert(frozenLists).values({
    id: frozenListId,
    workspaceId: params.workspaceId,
    sourceRunId: params.runId,
    sourceNodeId,
    artifact,
    itemCount: derivedItems.length,
  });
  return { [sourceNodeId]: frozenListId };
}

async function markCandidateForTrial(
  deps: Dependencies,
  params: {
    workspaceId: string;
    row: SkillVersionRowForTrial;
    mode: SkillVersionTrialMode;
    trialId: string;
  },
): Promise<void> {
  const { workspaceId, row, mode, trialId } = params;
  if (mode === 'shadow') {
    await deps.db
      .update(skillVersions)
      .set({ status: 'trial' })
      .where(and(eq(skillVersions.id, row.candidateVersionId), eq(skillVersions.status, 'candidate')));
    await recordEvent(deps.db, {
      id: `sve:trial_started:${trialId}`,
      workspaceId,
      graphId: row.graphId,
      nodeId: row.nodeId,
      versionId: row.candidateVersionId,
      ...(row.baselineVersionId === null || row.baselineVersionId === undefined
        ? {}
        : { baselineVersionId: row.baselineVersionId }),
      kind: 'trial_started',
      actor: 'manual',
      detail: { trialId, mode },
    });
  } else {
    await deps.db
      .update(skillVersions)
      .set({ status: 'canary' })
      .where(
        and(
          eq(skillVersions.id, row.candidateVersionId),
          inArray(skillVersions.status, ['candidate', 'trial']),
        ),
      );
    await recordEvent(deps.db, {
      id: `sve:canary_started:${trialId}`,
      workspaceId,
      graphId: row.graphId,
      nodeId: row.nodeId,
      versionId: row.candidateVersionId,
      ...(row.baselineVersionId === null || row.baselineVersionId === undefined
        ? {}
        : { baselineVersionId: row.baselineVersionId }),
      kind: 'canary_started',
      actor: 'manual',
      detail: { trialId, mode },
    });
  }
}

type SkillVersionRowForTrial = {
  graphId: string;
  nodeId: string;
  candidateVersionId: string;
  baselineVersionId: string | null;
};

async function assertTrialConcurrencyBeforeStart(
  deps: Dependencies,
  workspaceId: string,
  nodeId: string,
): Promise<void> {
  const runningRows = await deps.db
    .select()
    .from(skillVersionTrials)
    .where(
      and(
        eq(skillVersionTrials.workspaceId, workspaceId),
        inArray(skillVersionTrials.status, ['pending', 'running']),
      ),
    );
  if (runningRows.filter((row) => row.nodeId === nodeId).length >= TRIAL_MAX_CONCURRENT_PER_NODE) {
    throw new TrialRequestError(
      'trial_concurrency_limit',
      `同一节点最多同时运行 ${TRIAL_MAX_CONCURRENT_PER_NODE} 个受控试跑`,
    );
  }
  if (runningRows.length >= TRIAL_MAX_CONCURRENT_PER_WORKSPACE) {
    throw new TrialRequestError(
      'trial_concurrency_limit',
      `同一工作区最多同时运行 ${TRIAL_MAX_CONCURRENT_PER_WORKSPACE} 个受控试跑`,
    );
  }
}

/**
 * After insert, rank by `(created_at, id)` and self-cancel when a concurrent insert pushed us
 * over the per-node/per-workspace cap. This gives convergence without a DB transaction.
 */
async function settleTrialConcurrencyAfterInsert(
  deps: Dependencies,
  workspaceId: string,
  trialId: string,
  nodeId: string,
  now: Date,
): Promise<boolean> {
  const runningRows = await deps.db
    .select()
    .from(skillVersionTrials)
    .where(
      and(
        eq(skillVersionTrials.workspaceId, workspaceId),
        inArray(skillVersionTrials.status, ['pending', 'running']),
      ),
    )
    .orderBy(asc(skillVersionTrials.createdAt), asc(skillVersionTrials.id));
  const nodeRank = runningRows.filter((row) => row.nodeId === nodeId).findIndex((row) => row.id === trialId);
  const workspaceRank = runningRows.findIndex((row) => row.id === trialId);
  const allowed =
    nodeRank >= 0 &&
    nodeRank < TRIAL_MAX_CONCURRENT_PER_NODE &&
    workspaceRank >= 0 &&
    workspaceRank < TRIAL_MAX_CONCURRENT_PER_WORKSPACE;
  if (!allowed) {
    await deps.db
      .update(skillVersionTrials)
      .set({ status: 'cancelled', finishedAt: now })
      .where(eq(skillVersionTrials.id, trialId));
  }
  return allowed;
}

async function scheduleTrialDeadline(
  deps: Dependencies,
  trialId: string,
  delayMs: number,
): Promise<void> {
  const inngest = deps.inngest as unknown as
    | {
        send?: (event: {
          name: string;
          data: Record<string, unknown>;
          ts?: number;
        }) => Promise<unknown>;
      }
    | undefined;
  if (inngest === undefined || typeof inngest.send !== 'function') return;
  try {
    await inngest.send.call(inngest, {
      name: SKILL_TRIAL_DEADLINE_EVENT_NAME,
      data: { trialId },
      ts: Date.now() + Math.max(0, delayMs),
    });
  } catch {
    // The 5-minute cron remains the fallback when the delayed event cannot be enqueued.
  }
}

async function loadShadowItemKeys(
  deps: Dependencies,
  params: {
    workspaceId: string;
    graphId: string;
    sourceRunRow: typeof runs.$inferSelect;
    stepId: string;
    limit: number;
    /** Only an implicit source-run choice may fall back to the node's latest run. */
    allowLatestRunFallback: boolean;
  },
): Promise<{ itemKeys: string[]; sourceRunRow: typeof runs.$inferSelect }> {
  const read = async (runId: string): Promise<string[]> => {
    const rows = await deps.db
      .select()
      .from(runItems)
      .where(
        and(
          eq(runItems.runId, runId),
          eq(runItems.nodeId, params.stepId),
          ne(runItems.itemKey, ''),
        ),
      )
      .orderBy(asc(runItems.createdAt), asc(runItems.itemKey), asc(runItems.attempt));
    // Dedupe retry attempts BEFORE applying the limit so one item cannot fill every slot.
    return [...new Set(rows.map((row) => row.itemKey))].slice(0, params.limit);
  };
  let sourceRunRow = params.sourceRunRow;
  let keys = await read(sourceRunRow.id);
  if (keys.length === 0 && params.allowLatestRunFallback) {
    const latestRun = await deps.db
      .select()
      .from(runs)
      .where(and(eq(runs.workspaceId, params.workspaceId), eq(runs.graphId, params.graphId)))
      .orderBy(desc(runs.createdAt), desc(runs.id))
      .limit(1);
    const latest = latestRun[0];
    if (latest !== undefined && latest.id !== sourceRunRow.id) {
      const latestKeys = await read(latest.id);
      if (latestKeys.length > 0) {
        sourceRunRow = latest;
        keys = latestKeys;
      }
    }
  }
  return { itemKeys: keys, sourceRunRow };
}

export async function startSkillVersionTrial(
  deps: Dependencies,
  input: StartSkillVersionTrialInput,
): Promise<StartSkillVersionTrialResult> {
  const workspaceId = input.workspaceId ?? deps.config.workspaceId;
  const now = input.now ?? new Date();
  if (input.mode !== 'shadow' && input.mode !== 'nextN') {
    throw new TrialRequestError('invalid_trial_mode', 'mode 必须是 shadow 或 nextN');
  }
  const candidate = await loadSkillVersionRow(deps.db, workspaceId, input.candidateVersionId);
  if (
    candidate === null ||
    candidate.graphId !== input.graphId ||
    candidate.nodeId !== input.nodeId
  ) {
    throw new TrialRequestError(
      'version_not_found',
      `候选版本 ${input.candidateVersionId} 不存在`,
      404,
    );
  }
  const candidateVariant = normalizePackage(candidate.variant);
  if (candidate.variant === null || candidate.variant === undefined) {
    throw new TrialRequestError('missing_version_variant', '候选版本没有可试跑的 variant 包');
  }

  const draft = await deps.workbench.load(workspaceId, input.graphId);
  if (draft === null) {
    throw new TrialRequestError('no_draft', '草稿不存在');
  }
  const draftNode = draft.graph.nodes.find((node) => node.id === input.nodeId);
  if (draftNode === undefined || draftNode.nodeType !== 'step') {
    throw new TrialRequestError('node_not_found', `步骤 ${input.nodeId} 不存在`);
  }
  const safety = evaluateTrialSafety(draftNode, candidateVariant);
  if (!safety.eligible) {
    throw new TrialIneligibleError(safety.reasons);
  }

  if (input.baselineVersionId !== undefined && input.baselineVersionId !== '') {
    const baseline = await loadSkillVersionRow(deps.db, workspaceId, input.baselineVersionId);
    if (
      baseline === null ||
      baseline.graphId !== input.graphId ||
      baseline.nodeId !== input.nodeId
    ) {
      throw new TrialRequestError('baseline_not_found', 'baselineVersionId 不存在', 404);
    }
  }

  if (
    candidate.status !== 'candidate' &&
    candidate.status !== 'trial' &&
    candidate.status !== 'canary'
  ) {
    throw new TrialRequestError(
      'version_not_triable',
      `版本状态 ${candidate.status} 不能发起受控试跑（仅 candidate/trial/canary）`,
    );
  }

  // Lightweight zombie cleanup before the cap check (P2-1): an expired-but-unsettled trial
  // must not permanently block a new trial, and the post-insert rank check converges races.
  await reconcileActiveTrials(deps, { workspaceId, graphId: input.graphId }).catch(() => undefined);
  await assertTrialConcurrencyBeforeStart(deps, workspaceId, input.nodeId);

  const trialId = `svt_${randomUUID()}`;
  const budget = buildTrialBudget();
  const safetySnapshot = { eligible: true, reasons: [] as string[] };

  if (input.mode === 'nextN') {
    const targetSamples = resolveSampleN('nextN', input.sampleN);
    const inserted = await deps.db
      .insert(skillVersionTrials)
      .values({
        id: trialId,
        workspaceId,
        graphId: input.graphId,
        nodeId: input.nodeId,
        candidateVersionId: candidate.id,
        baselineVersionId: input.baselineVersionId ?? null,
        sourceRunId: input.sourceRunId ?? null,
        mode: 'nextN',
        status: 'running',
        targetSamples,
        completedSamples: 0,
        runIds: [],
        budget,
        safety: safetySnapshot,
        createdAt: now,
        startedAt: now,
      })
      .returning();
    const row = inserted[0];
    if (row === undefined) throw new Error('failed to insert skill version trial');
    if (!(await settleTrialConcurrencyAfterInsert(deps, workspaceId, trialId, input.nodeId, now))) {
      throw new TrialRequestError(
        'trial_concurrency_limit',
        `同一节点最多同时运行 ${TRIAL_MAX_CONCURRENT_PER_NODE} 个受控试跑`,
      );
    }
    await markCandidateForTrial(deps, { workspaceId, row, mode: 'nextN', trialId });
    await scheduleTrialDeadline(deps, trialId, CANARY_MAX_AGE_MS);
    return { trial: toSkillVersionTrialView(row) };
  }

  // Shadow: reuse the sample-trial plumbing — one independent single-step child run on a
  // candidate-injected snapshot, without touching the draft or the active pointer.
  let sourceRunRow: typeof runs.$inferSelect | undefined;
  if (input.sourceRunId !== undefined && input.sourceRunId !== '') {
    const found = await deps.db
      .select()
      .from(runs)
      .where(
        and(
          eq(runs.id, input.sourceRunId),
          eq(runs.workspaceId, workspaceId),
          eq(runs.graphId, input.graphId),
        ),
      )
      .limit(1);
    sourceRunRow = found[0];
    if (sourceRunRow === undefined) {
      throw new TrialRequestError('source_run_not_found', 'sourceRunId 不存在或不属于当前图', 404);
    }
  } else {
    const found = await deps.db
      .select()
      .from(runs)
      .where(and(eq(runs.workspaceId, workspaceId), eq(runs.graphId, input.graphId)))
      .orderBy(desc(runs.createdAt), desc(runs.id))
      .limit(1);
    sourceRunRow = found[0];
    if (sourceRunRow === undefined) {
      throw new TrialRequestError('source_run_required', 'shadow 试跑需要 sourceRunId 或已有运行记录');
    }
  }
  const sourceGraph = sourceRunRow.graphSnapshot as GraphIR;
  const addressed = sourceGraph.nodes.find((node) => node.id === input.nodeId);
  if (addressed === undefined) {
    throw new TrialRequestError('node_not_found', `源运行快照中找不到节点 ${input.nodeId}`);
  }
  let stepId = addressed.id;
  if (addressed.nodeType === 'artifact') {
    const producer = sourceGraph.edges.find(
      (edge) =>
        edge.target === addressed.id &&
        edge.direction === 'step_to_artifact' &&
        edge.kind === 'data',
    )?.source;
    if (producer === undefined) {
      throw new TrialRequestError('artifact_has_no_producer', '目标 artifact 没有生产步骤');
    }
    stepId = producer;
  }
  const snapshotStep = sourceGraph.nodes.find(
    (node): node is StepNode => node.id === stepId && node.nodeType === 'step',
  );
  if (snapshotStep === undefined || snapshotStep.skillRef === undefined) {
    throw new TrialRequestError('node_not_skill', `步骤 ${stepId} 没有 skill 绑定`);
  }

  // A. Shadow item derivation: explicit itemKey/itemKeys wins; otherwise derive up to
  // `sampleN` item keys from the source run's run_items (fallback: the node's latest run).
  const suppliedKeys = (
    input.itemKeys !== undefined && input.itemKeys.length > 0
      ? input.itemKeys
      : input.itemKey !== undefined && input.itemKey !== ''
        ? [input.itemKey]
        : []
  ).filter((key): key is string => typeof key === 'string' && key !== '');
  let itemKeys: string[];
  if (suppliedKeys.length > 0) {
    const unique = [...new Set(suppliedKeys)];
    if (unique.length > TRIAL_MAX_SAMPLE_N) {
      throw new TrialRequestError(
        'sample_n_out_of_range',
        `shadow 试跑 itemKeys 数量 ${unique.length} 超过上限 ${TRIAL_MAX_SAMPLE_N}`,
      );
    }
    const requested = input.sampleN === undefined ? undefined : resolveSampleN('shadow', input.sampleN);
    if (requested !== undefined && requested > unique.length) {
      throw new TrialRequestError(
        'sample_n_exceeds_items',
        `shadow 试跑 sampleN=${requested} 超过可用 item 数 ${unique.length}，请减少 sampleN`,
      );
    }
    itemKeys = requested === undefined ? unique : unique.slice(0, requested);
  } else {
    const requested = resolveSampleN('shadow', input.sampleN);
    const resolved = await loadShadowItemKeys(deps, {
      workspaceId,
      graphId: input.graphId,
      sourceRunRow,
      stepId,
      limit: requested,
      allowLatestRunFallback: input.sourceRunId === undefined || input.sourceRunId === '',
    });
    sourceRunRow = resolved.sourceRunRow;
    itemKeys = resolved.itemKeys;
    if (itemKeys.length === 0) {
      throw new TrialRequestError(
        'shadow_item_required',
        `shadow 试跑无法从运行 ${sourceRunRow.id} 的 run_items 派生 itemKey，请显式传入 itemKey`,
      );
    }
    if (input.sampleN !== undefined && itemKeys.length < requested) {
      throw new TrialRequestError(
        'sample_n_exceeds_items',
        `shadow 试跑 sampleN=${requested} 超过可用 item 数 ${itemKeys.length}，请减少 sampleN`,
      );
    }
  }
  const targetSamples = itemKeys.length;
  const firstItemKey = itemKeys[0];
  if (firstItemKey === undefined) {
    throw new TrialRequestError('shadow_item_required', 'shadow 试跑需要至少一个 itemKey');
  }

  const patchedGraph: GraphIR = {
    ...sourceGraph,
    nodes: sourceGraph.nodes.map((node) => {
      if (node.id !== stepId || node.nodeType !== 'step') return node;
      return {
        ...node,
        skillRef: {
          ...node.skillRef!,
          variant: buildSkillVariantOverride(node, candidateVariant),
        },
      };
    }),
  };
  const frozenRefs = await resolveShadowFrozenRefs(deps, {
    workspaceId,
    runId: sourceRunRow.id,
    stepId,
    graph: sourceGraph,
    itemKeys,
  });

  const newRunId = randomUUID();
  await deps.db.insert(runNodeAutoRelease).values({
    runId: newRunId,
    nodeId: stepId,
    enabled: true,
    updatedAt: now,
  });
  const inserted = await deps.db
    .insert(skillVersionTrials)
    .values({
      id: trialId,
      workspaceId,
      graphId: input.graphId,
      nodeId: input.nodeId,
      candidateVersionId: candidate.id,
      baselineVersionId: input.baselineVersionId ?? null,
      sourceRunId: sourceRunRow.id,
      mode: 'shadow',
      status: 'running',
      targetSamples,
      completedSamples: 0,
      runIds: [newRunId],
      budget,
      safety: safetySnapshot,
      createdAt: now,
      startedAt: now,
    })
    .returning();
  const row = inserted[0];
  if (row === undefined) throw new Error('failed to insert skill version trial');
  if (!(await settleTrialConcurrencyAfterInsert(deps, workspaceId, trialId, input.nodeId, now))) {
    throw new TrialRequestError(
      'trial_concurrency_limit',
      `同一节点最多同时运行 ${TRIAL_MAX_CONCURRENT_PER_NODE} 个受控试跑`,
    );
  }
  await markCandidateForTrial(deps, { workspaceId, row, mode: 'shadow', trialId });

  const stepNeeds = await deriveRunModelStepNeeds(deps.config.skillsRoot, patchedGraph).catch(
    () => ({ imageStepIds: [] as string[], visionStepIds: [] as string[] }),
  );
  const trialScope: TrialScope = { mode: 'specific', itemKeys };
  try {
    await deps.durableRunner.runner.triggerRun({
      runId: newRunId,
      graphSnapshot: patchedGraph,
      blackboardSnapshot: sourceRunRow.blackboardSnapshot as BlackboardSnapshot,
      startNodeIds: [stepId],
      scope: 'single',
      baseRunId: sourceRunRow.id,
      trialScope,
      itemSeedKeys: itemKeys,
      ...(frozenRefs === undefined ? {} : { frozenLists: frozenRefs }),
      ...(stepNeeds.imageStepIds.length === 0 ? {} : { imageStepIds: stepNeeds.imageStepIds }),
    });
  } catch (error) {
    await deps.db
      .update(skillVersionTrials)
      .set({ status: 'failed', finishedAt: new Date() })
      .where(eq(skillVersionTrials.id, trialId));
    throw error;
  }
  await scheduleTrialDeadline(
    deps,
    trialId,
    typeof budget['maxWallMs'] === 'number' ? (budget['maxWallMs'] as number) : TRIAL_MAX_WALL_MS,
  );
  return { trial: toSkillVersionTrialView(row), runId: newRunId };
}

/** Alias for callers/tests naming the creation entry point `createSkillVersionTrial`. */
export const createSkillVersionTrial = startSkillVersionTrial;

// ---------------------------------------------------------------------------
// nextN canary slot claim + snapshot injection (only wired into POST /runs)
// ---------------------------------------------------------------------------

export interface InjectNextNCanaryParams {
  workspaceId?: string;
  graphId: string;
  runId: string;
  graph: GraphIR;
  /** Explicit local run starts: only nodes reachable from these may consume nextN slots. */
  startNodeIds?: string[];
  now?: Date;
}

export interface InjectNextNCanaryResult {
  graph: GraphIR;
  claimedTrialIds: string[];
}

/**
 * Atomically claim next-N slots for this new run and inject the candidate variant into its
 * snapshot. Only `POST /runs` calls this (reruns/sample-trials intentionally do not).
 *
 * Slot capacity is enforced in a single `UPDATE ... WHERE jsonb_array_length(run_ids) <
 * target_samples RETURNING *`; over-capacity runs leave the snapshot untouched. A nextN
 * trial older than `CANARY_MAX_AGE_MS` is marked `expired` and never injected.
 */
export async function injectNextNCanaryForRun(
  deps: Dependencies,
  params: InjectNextNCanaryParams,
): Promise<InjectNextNCanaryResult> {
  const workspaceId = params.workspaceId ?? deps.config.workspaceId;
  const now = params.now ?? new Date();
  let graph = params.graph;

  const runningRowsRaw: unknown = await deps.db
    .select()
    .from(skillVersionTrials)
    .where(
      and(
        eq(skillVersionTrials.workspaceId, workspaceId),
        eq(skillVersionTrials.graphId, params.graphId),
        eq(skillVersionTrials.mode, 'nextN'),
        eq(skillVersionTrials.status, 'running'),
      ),
    )
    .orderBy(asc(skillVersionTrials.createdAt), asc(skillVersionTrials.id));
  if (!Array.isArray(runningRowsRaw) || runningRowsRaw.length === 0) {
    return { graph, claimedTrialIds: [] };
  }
  const runningRows = runningRowsRaw as SkillVersionTrialRow[];

  const cutoffMs = now.getTime() - CANARY_MAX_AGE_MS;
  const freshRows: SkillVersionTrialRow[] = [];
  const staleRows: SkillVersionTrialRow[] = [];
  for (const row of runningRows) {
    if (asDate(row.createdAt).getTime() <= cutoffMs) staleRows.push(row);
    else freshRows.push(row);
  }
  for (const stale of staleRows) {
    try {
      await finalizeTrial(deps, stale, 'expired', now, 'canary_max_age');
    } catch {
      // An expiry bookkeeping failure must not block the operator's run.
    }
  }

  const reachable =
    params.startNodeIds === undefined || params.startNodeIds.length === 0
      ? null
      : (() => {
          const seen = new Set<string>(params.startNodeIds);
          const queue = [...params.startNodeIds];
          while (queue.length > 0) {
            const current = queue.shift()!;
            for (const edge of graph.edges) {
              if (edge.source !== current) continue;
              if (seen.has(edge.target)) continue;
              seen.add(edge.target);
              queue.push(edge.target);
            }
          }
          return seen;
        })();

  const claimedTrialIds: string[] = [];
  const injectedNodes = new Set<string>();
  for (const row of freshRows) {
    if (injectedNodes.has(row.nodeId)) continue;
    if (reachable !== null && !reachable.has(row.nodeId)) continue;
    const version = await loadSkillVersionRow(deps.db, workspaceId, row.candidateVersionId);
    if (version === null || version.variant === null || version.variant === undefined) continue;
    const targetNode = graph.nodes.find(
      (node): node is StepNode => node.id === row.nodeId && node.nodeType === 'step',
    );
    if (targetNode === undefined || targetNode.skillRef === undefined) continue;

    const claimed = await deps.db
      .update(skillVersionTrials)
      .set({
        runIds: sql`${skillVersionTrials.runIds} || jsonb_build_array(${params.runId}::text)`,
      })
      .where(
        and(
          eq(skillVersionTrials.workspaceId, workspaceId),
          eq(skillVersionTrials.id, row.id),
          eq(skillVersionTrials.status, 'running'),
          sql`jsonb_array_length(${skillVersionTrials.runIds}) < ${skillVersionTrials.targetSamples}`,
        ),
      )
      .returning();
    if (claimed[0] === undefined) continue;

    const candidateVariant = normalizePackage(version.variant);
    graph = {
      ...graph,
      nodes: graph.nodes.map((node) => {
        if (node.id !== row.nodeId || node.nodeType !== 'step') return node;
        return {
          ...node,
          skillRef: {
            ...node.skillRef!,
            variant: buildSkillVariantOverride(node, candidateVariant),
          },
        };
      }),
    };
    injectedNodes.add(row.nodeId);
    claimedTrialIds.push(row.id);
  }
  return { graph, claimedTrialIds };
}


/**
 * Best-effort slot recovery when `seedEntryArtifacts` / `triggerRun` fails after a run claimed
 * a nextN slot: remove that run id so the capacity is not permanently leaked.
 */
export async function releaseNextNCanaryRun(
  deps: Dependencies,
  params: { workspaceId?: string; graphId: string; runId: string },
): Promise<void> {
  const workspaceId = params.workspaceId ?? deps.config.workspaceId;
  try {
    await deps.db
      .update(skillVersionTrials)
      .set({ runIds: sql`${skillVersionTrials.runIds} - ${params.runId}::text` })
      .where(
        and(
          eq(skillVersionTrials.workspaceId, workspaceId),
          eq(skillVersionTrials.graphId, params.graphId),
          eq(skillVersionTrials.mode, 'nextN'),
          eq(skillVersionTrials.status, 'running'),
          sql`${skillVersionTrials.runIds} ? ${params.runId}::text`,
        ),
      );
  } catch {
    // Best-effort cleanup: a failed trigger still surfaces to the caller.
  }
}
