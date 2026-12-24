import type {
  SkillRunOutcome,
  SkillRunSignals,
} from '../contracts/skill-evolution.js';

/**
 * Issue #108 Wave 1 A1: the multi-round statistics gate for skill evolution.
 *
 * `shouldEvolve` (Issue #42) answers "is this single attempt evidence something could be
 * improved?" from one attempt's signals. This gate sits above it and answers "has this
 * version accumulated enough repeated, non-noise evidence to justify a rewrite?" — so a
 * single flaky run no longer triggers a rewrite. It is pure (no clock, DB or model) and
 * table-testable; the server loads the rolling stats + freeze state and calls it at the
 * dispatch boundary in `run-function.ts`.
 */

export interface EvolutionPolicy {
  /** Minimum effective (non-noise) samples before a non-consecutive pattern may propose. */
  minSamples: number;
  /** Consecutive non-noise failures that count as immediate evidence. */
  consecutiveFailures: number;
  /** Relative success-rate drop vs baseline that counts as regression (0.15 = 15%). */
  successRateRelDrop: number;
  /** Regression only counts while the current success rate is below this absolute floor. */
  successRateAbsFloor: number;
  /** Duration regression ratio vs baseline (1.5 = 50% slower). */
  durationRegressionRatio: number;
  /** Token regression ratio vs baseline (1.5 = 50% more tokens). */
  tokenRegressionRatio: number;
  /** Rolling window size of effective samples considered. */
  windowN: number;
  /** Repeated mechanical occurrences in the window required for Case B. */
  repeatedMechanicalMinOccurrences: number;
}

export const MIN_SAMPLES = 3;
export const CONSECUTIVE_FAILURES = 2;
export const SUCCESS_RATE_REL_DROP = 0.15;
export const SUCCESS_RATE_ABS_FLOOR = 0.5;
export const DURATION_REGRESSION_RATIO = 1.5;
export const TOKEN_REGRESSION_RATIO = 1.5;
export const WINDOW_N = 10;
export const REPEATED_MECHANICAL_MIN_OCCURRENCES = 2;

export const DEFAULT_EVOLUTION_POLICY: EvolutionPolicy = {
  minSamples: MIN_SAMPLES,
  consecutiveFailures: CONSECUTIVE_FAILURES,
  successRateRelDrop: SUCCESS_RATE_REL_DROP,
  successRateAbsFloor: SUCCESS_RATE_ABS_FLOOR,
  durationRegressionRatio: DURATION_REGRESSION_RATIO,
  tokenRegressionRatio: TOKEN_REGRESSION_RATIO,
  windowN: WINDOW_N,
  repeatedMechanicalMinOccurrences: REPEATED_MECHANICAL_MIN_OCCURRENCES,
};

/** One version's rolling statistics over effective (non-noise) samples. */
export interface VersionRollingStats {
  sampleCount: number;
  successCount: number;
  successRate: number;
  meanDurationMs: number | null;
  p50DurationMs: number | null;
  meanPromptTokens: number | null;
  meanCompletionTokens: number | null;
  meanModelCalls: number | null;
  consecutiveFailures: number;
  failureCounts: Record<string, number>;
  repeatedMechanicalCount: number;
}

/** Tolerant input shape for the pure gate (missing numeric fields default to zero). */
export type RollingStatsInput = Partial<VersionRollingStats> & { sampleCount: number };

/** The stable baseline a candidate/active version is compared against. */
export interface EvolutionBaseline {
  successRate: number;
  sampleCount?: number;
  meanDurationMs?: number | null;
  meanPromptTokens?: number | null;
  meanCompletionTokens?: number | null;
  meanModelCalls?: number | null;
}

export type EvolutionAction = 'observe' | 'propose' | 'rollback';

export interface EvolutionDecision {
  action: EvolutionAction;
  reason: string;
  evidence: Record<string, unknown>;
  confidence: number;
}

export interface DecideEvolutionInput {
  currentSignals: SkillRunSignals;
  outcome: SkillRunOutcome;
  stats: RollingStatsInput;
  baseline?: EvolutionBaseline | null;
  frozen?: boolean;
  policy?: EvolutionPolicy;
}

function totalTokens(
  promptTokens: number | null | undefined,
  completionTokens: number | null | undefined,
): number | null {
  if (promptTokens == null && completionTokens == null) return null;
  return (promptTokens ?? 0) + (completionTokens ?? 0);
}

export function successRateRegressed(
  currentRate: number,
  baselineRate: number | null | undefined,
  policy: EvolutionPolicy,
): boolean {
  if (baselineRate == null || !Number.isFinite(baselineRate) || baselineRate <= 0) return false;
  if (currentRate >= policy.successRateAbsFloor) return false;
  return (baselineRate - currentRate) / baselineRate >= policy.successRateRelDrop;
}

export function durationRegressed(
  currentMs: number | null | undefined,
  baselineMs: number | null | undefined,
  policy: EvolutionPolicy,
): boolean {
  if (currentMs == null || baselineMs == null) return false;
  if (!Number.isFinite(currentMs) || !Number.isFinite(baselineMs) || baselineMs <= 0) return false;
  return currentMs / baselineMs >= policy.durationRegressionRatio;
}

export function tokenRegressed(
  currentPrompt: number | null | undefined,
  currentCompletion: number | null | undefined,
  baselinePrompt: number | null | undefined,
  baselineCompletion: number | null | undefined,
  policy: EvolutionPolicy,
): boolean {
  const current = totalTokens(currentPrompt, currentCompletion);
  const baseline = totalTokens(baselinePrompt, baselineCompletion);
  if (current == null || baseline == null || baseline <= 0) return false;
  return current / baseline >= policy.tokenRegressionRatio;
}

function failureReason(signals: SkillRunSignals, outcome: SkillRunOutcome): string {
  if (signals.fatalToolError === true) return 'tool_error';
  if (signals.hasScriptErrorOrTimeout) return 'script_error';
  if (signals.hadStall || outcome === 'stalled_resumed') return 'stalled';
  if (signals.hadTakeoverOrHint || outcome === 'takeover_resumed') return 'takeover_or_hint';
  if (outcome === 'timed_out') return 'timed_out';
  return 'failed';
}

/**
 * Decide whether one finished attempt should trigger evolution, be observed only, or be
 * rolled back (when a stable baseline exists and the version regressed).
 */
export function decideEvolution(input: DecideEvolutionInput): EvolutionDecision {
  const policy = input.policy ?? DEFAULT_EVOLUTION_POLICY;
  const signals = input.currentSignals;
  const outcome = input.outcome;
  const stats = input.stats;
  const baseline = input.baseline ?? null;
  const sampleCount = stats.sampleCount;
  const successRate = stats.successRate ?? 0;
  const consecutiveFailures = stats.consecutiveFailures ?? 0;
  const repeatedMechanicalCount = stats.repeatedMechanicalCount ?? 0;

  const evidence: Record<string, unknown> = {
    sampleCount,
    successRate,
    consecutiveFailures,
    repeatedMechanicalCount,
    ...(stats.failureCounts === undefined ? {} : { failureCounts: stats.failureCounts }),
    ...(baseline === null ? {} : { baseline }),
  };

  if (input.frozen === true) {
    return { action: 'observe', reason: 'frozen', evidence, confidence: 0 };
  }

  // Aborted runs and external/infrastructure noise are never evidence about the skill.
  if (signals.aborted || outcome === 'aborted' || signals.outcome === 'aborted') {
    return { action: 'observe', reason: 'aborted', evidence, confidence: 0 };
  }
  if (signals.nonSkillFailure === true) {
    return { action: 'observe', reason: 'non_skill_failure', evidence, confidence: 0 };
  }
  if (signals.externalNoise === true) {
    return { action: 'observe', reason: 'external_noise', evidence, confidence: 0 };
  }

  // Repeated consecutive failures are strong evidence even before minSamples (default 2):
  // with a baseline this is a rollback candidate, without one it justifies a proposal.
  if (consecutiveFailures >= policy.consecutiveFailures) {
    return {
      action: baseline === null ? 'propose' : 'rollback',
      reason: 'consecutive_failures',
      evidence,
      confidence: 0.9,
    };
  }

  // Regression against a known stable baseline only counts once there are enough samples.
  if (baseline !== null && sampleCount >= policy.minSamples) {
    const reasons: string[] = [];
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
    if (reasons.length > 0) {
      return {
        action: 'rollback',
        reason: reasons.join(','),
        evidence,
        confidence: 0.9,
      };
    }
  }

  // A clean success right after the operator edited the step definition is a deliberate
  // one-shot unlock (Issue #68), not an accidental single-run fluctuation. Checked before
  // Case B so an unlocked run that also looks mechanical is not shadowed into observe.
  if (signals.unlockedByDefinitionChange === true && outcome === 'succeeded') {
    return { action: 'propose', reason: 'definition_changed', evidence, confidence: 0.8 };
  }

  // Case B (first-time script consolidation): requires repeated mechanical evidence in the
  // window OR enough effective samples — one single repeated-looking run observes only.
  const caseBCandidate =
    outcome === 'succeeded' &&
    signals.repeatedMechanicalOps === true &&
    (signals.existingScriptCount === 0 || signals.unlockedByDefinitionChange === true);
  if (caseBCandidate) {
    if (
      repeatedMechanicalCount >= policy.repeatedMechanicalMinOccurrences ||
      sampleCount >= policy.minSamples
    ) {
      return {
        action: 'propose',
        reason: 'repeated_mechanical_ops',
        evidence: { ...evidence, occurrences: repeatedMechanicalCount },
        confidence: Math.min(
          0.95,
          0.5 +
            0.15 * Math.max(1, repeatedMechanicalCount) +
            (sampleCount >= policy.minSamples ? 0.1 : 0),
        ),
      };
    }
    return { action: 'observe', reason: 'insufficient_samples', evidence, confidence: 0 };
  }

  const internalFailure =
    outcome === 'failed' ||
    outcome === 'timed_out' ||
    outcome === 'stalled_resumed' ||
    outcome === 'takeover_resumed' ||
    signals.fatalToolError === true ||
    signals.hasScriptErrorOrTimeout ||
    signals.hadStall ||
    signals.hadTakeoverOrHint;
  if (internalFailure) {
    if (sampleCount >= policy.minSamples) {
      return {
        action: 'propose',
        reason: failureReason(signals, outcome),
        evidence,
        confidence: 0.8,
      };
    }
    return { action: 'observe', reason: 'insufficient_samples', evidence, confidence: 0 };
  }

  return {
    action: 'observe',
    reason: sampleCount < policy.minSamples ? 'insufficient_samples' : 'healthy',
    evidence,
    confidence: 0,
  };
}
