import { describe, expect, it } from 'vitest';
import type { SkillRunOutcome, SkillRunSignals } from '../contracts/skill-evolution.js';
import {
  DEFAULT_EVOLUTION_POLICY,
  decideEvolution,
  type RollingStatsInput,
} from './skill-evolve-stats-gate.js';

function signals(overrides: Partial<SkillRunSignals> = {}): SkillRunSignals {
  return {
    outcome: 'failed',
    hasToolError: false,
    hasScriptErrorOrTimeout: false,
    hadStall: false,
    hadTakeoverOrHint: false,
    aborted: false,
    externalNoise: false,
    repeatedMechanicalOps: false,
    existingScriptCount: 0,
    ...overrides,
  };
}

function stats(overrides: Partial<RollingStatsInput> = {}): RollingStatsInput {
  return {
    sampleCount: 0,
    successCount: 0,
    successRate: 0,
    meanDurationMs: null,
    p50DurationMs: null,
    meanPromptTokens: null,
    meanCompletionTokens: null,
    meanModelCalls: null,
    consecutiveFailures: 0,
    failureCounts: {},
    repeatedMechanicalCount: 0,
    ...overrides,
  };
}

describe('EvolutionPolicy defaults', () => {
  it('pins the policy thresholds from Issue #108', () => {
    expect(DEFAULT_EVOLUTION_POLICY).toEqual({
      minSamples: 3,
      consecutiveFailures: 2,
      successRateRelDrop: 0.15,
      successRateAbsFloor: 0.5,
      durationRegressionRatio: 1.5,
      tokenRegressionRatio: 1.5,
      windowN: 10,
      repeatedMechanicalMinOccurrences: 2,
    });
  });
});

describe('decideEvolution: multi-round stats gate', () => {
  it('observes when effective samples are insufficient and no repeat evidence exists', () => {
    const singleFailure = decideEvolution({
      currentSignals: signals({ fatalToolError: true, hasToolError: true }),
      outcome: 'failed',
      stats: stats({ sampleCount: 1, consecutiveFailures: 1 }),
    });
    expect(singleFailure.action).toBe('observe');
    expect(singleFailure.reason).toBe('insufficient_samples');

    const successAfterSuccess = decideEvolution({
      currentSignals: signals({ outcome: 'succeeded' }),
      outcome: 'succeeded',
      stats: stats({ sampleCount: 2, successCount: 2, successRate: 1 }),
    });
    expect(successAfterSuccess.action).toBe('observe');
  });

  it('Case B: a single repeated-mechanical run observes, repeated occurrences propose', () => {
    const caseBSignals = signals({
      outcome: 'succeeded',
      repeatedMechanicalOps: true,
      existingScriptCount: 0,
    });
    const once = decideEvolution({
      currentSignals: caseBSignals,
      outcome: 'succeeded',
      stats: stats({
        sampleCount: 1,
        successCount: 1,
        successRate: 1,
        repeatedMechanicalCount: 1,
      }),
    });
    expect(once.action).toBe('observe');
    expect(once.reason).toBe('insufficient_samples');

    const repeated = decideEvolution({
      currentSignals: caseBSignals,
      outcome: 'succeeded',
      stats: stats({
        sampleCount: 2,
        successCount: 2,
        successRate: 1,
        repeatedMechanicalCount: 2,
      }),
    });
    expect(repeated.action).toBe('propose');
    expect(repeated.reason).toBe('repeated_mechanical_ops');
    expect(repeated.confidence).toBeGreaterThan(0);
  });

  it('triggers on consecutive non-noise failures (propose without baseline, rollback with baseline)', () => {
    const failed = signals({ fatalToolError: true, hasToolError: true });
    const withoutBaseline = decideEvolution({
      currentSignals: failed,
      outcome: 'failed',
      stats: stats({ sampleCount: 2, consecutiveFailures: 2 }),
    });
    expect(withoutBaseline.action).toBe('propose');
    expect(withoutBaseline.reason).toBe('consecutive_failures');

    const withBaseline = decideEvolution({
      currentSignals: failed,
      outcome: 'failed',
      stats: stats({ sampleCount: 2, consecutiveFailures: 2 }),
      baseline: { successRate: 0.9, sampleCount: 10 },
    });
    expect(withBaseline.action).toBe('rollback');
    expect(withBaseline.reason).toBe('consecutive_failures');
  });

  it('proposes a Case A failure once enough effective samples exist, even if not consecutive', () => {
    const decision = decideEvolution({
      currentSignals: signals({ hasScriptErrorOrTimeout: true }),
      outcome: 'failed',
      stats: stats({
        sampleCount: 3,
        successCount: 1,
        successRate: 1 / 3,
        consecutiveFailures: 1,
        failureCounts: { skill_internal: 2 },
      }),
    });
    expect(decision.action).toBe('propose');
    expect(decision.reason).toBe('script_error');
  });

  it('triggers on success-rate regression vs baseline only below the absolute floor', () => {
    const regressed = decideEvolution({
      currentSignals: signals({ outcome: 'succeeded' }),
      outcome: 'succeeded',
      stats: stats({
        sampleCount: 4,
        successCount: 1,
        successRate: 0.4,
        meanDurationMs: 1000,
        meanPromptTokens: 100,
        meanCompletionTokens: 100,
      }),
      baseline: {
        successRate: 0.9,
        sampleCount: 10,
        meanDurationMs: 1000,
        meanPromptTokens: 100,
        meanCompletionTokens: 100,
      },
    });
    expect(regressed.action).toBe('rollback');
    expect(regressed.reason).toContain('success_rate_regression');

    const aboveFloor = decideEvolution({
      currentSignals: signals({ outcome: 'succeeded' }),
      outcome: 'succeeded',
      stats: stats({
        sampleCount: 4,
        successCount: 2,
        successRate: 0.6,
        meanDurationMs: 1000,
        meanPromptTokens: 100,
        meanCompletionTokens: 100,
      }),
      baseline: { successRate: 0.9, sampleCount: 10, meanDurationMs: 1000 },
    });
    expect(aboveFloor.action).toBe('observe');

    const insufficient = decideEvolution({
      currentSignals: signals({ outcome: 'succeeded' }),
      outcome: 'succeeded',
      stats: stats({ sampleCount: 2, successCount: 0, successRate: 0 }),
      baseline: { successRate: 0.9, sampleCount: 10 },
    });
    expect(insufficient.action).toBe('observe');
  });

  it('triggers on duration regression >= 1.5x baseline', () => {
    const regressed = decideEvolution({
      currentSignals: signals({ outcome: 'succeeded' }),
      outcome: 'succeeded',
      stats: stats({
        sampleCount: 3,
        successCount: 3,
        successRate: 1,
        meanDurationMs: 1600,
        meanPromptTokens: 100,
        meanCompletionTokens: 100,
      }),
      baseline: {
        successRate: 1,
        sampleCount: 10,
        meanDurationMs: 1000,
        meanPromptTokens: 100,
        meanCompletionTokens: 100,
      },
    });
    expect(regressed.action).toBe('rollback');
    expect(regressed.reason).toContain('duration_regression');
  });

  it('triggers on token regression >= 1.5x baseline', () => {
    const regressed = decideEvolution({
      currentSignals: signals({ outcome: 'succeeded' }),
      outcome: 'succeeded',
      stats: stats({
        sampleCount: 3,
        successCount: 3,
        successRate: 1,
        meanDurationMs: 1000,
        meanPromptTokens: 220,
        meanCompletionTokens: 150,
      }),
      baseline: {
        successRate: 1,
        sampleCount: 10,
        meanDurationMs: 1000,
        meanPromptTokens: 100,
        meanCompletionTokens: 100,
      },
    });
    expect(regressed.action).toBe('rollback');
    expect(regressed.reason).toContain('token_regression');
  });

  it('short-circuits external noise, non-skill infra faults and aborts to observe', () => {
    const strongStats = stats({
      sampleCount: 5,
      successCount: 0,
      successRate: 0,
      consecutiveFailures: 5,
    });
    const noisy = decideEvolution({
      currentSignals: signals({ externalNoise: true, fatalToolError: true }),
      outcome: 'failed',
      stats: strongStats,
      baseline: { successRate: 0.9 },
    });
    expect(noisy.action).toBe('observe');
    expect(noisy.reason).toBe('external_noise');

    const infra = decideEvolution({
      currentSignals: signals({ nonSkillFailure: true, fatalToolError: true }),
      outcome: 'failed',
      stats: strongStats,
      baseline: { successRate: 0.9 },
    });
    expect(infra.action).toBe('observe');
    expect(infra.reason).toBe('non_skill_failure');

    const aborted = decideEvolution({
      currentSignals: signals({ aborted: true }),
      outcome: 'aborted',
      stats: strongStats,
    });
    expect(aborted.action).toBe('observe');
    expect(aborted.reason).toBe('aborted');
  });

  it('blocks everything while the node is frozen', () => {
    const decision = decideEvolution({
      currentSignals: signals({ fatalToolError: true }),
      outcome: 'failed',
      stats: stats({ sampleCount: 6, consecutiveFailures: 4 }),
      baseline: { successRate: 0.9 },
      frozen: true,
    });
    expect(decision.action).toBe('observe');
    expect(decision.reason).toBe('frozen');
    expect(decision.confidence).toBe(0);
  });

  it('proposes a clean success after a step-definition unlock', () => {
    const decision = decideEvolution({
      currentSignals: signals({
        outcome: 'succeeded',
        unlockedByDefinitionChange: true,
        existingScriptCount: 1,
      }),
      outcome: 'succeeded',
      stats: stats({ sampleCount: 1, successCount: 1, successRate: 1 }),
    });
    expect(decision.action).toBe('propose');
    expect(decision.reason).toBe('definition_changed');
  });

  it('does not let a single repeated-mechanical run shadow the definition-change unlock', () => {
    const decision = decideEvolution({
      currentSignals: signals({
        outcome: 'succeeded',
        unlockedByDefinitionChange: true,
        repeatedMechanicalOps: true,
        existingScriptCount: 1,
      }),
      outcome: 'succeeded',
      stats: stats({
        sampleCount: 1,
        successCount: 1,
        successRate: 1,
        repeatedMechanicalCount: 1,
      }),
    });
    expect(decision.action).toBe('propose');
    expect(decision.reason).toBe('definition_changed');
  });
});
