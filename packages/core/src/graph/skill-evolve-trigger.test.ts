import { describe, expect, it } from 'vitest';
import { shouldEvolve } from './skill-evolve-trigger.js';
import type { SkillRunOutcome, SkillRunSignals } from '../contracts/skill-evolution.js';

function signals(overrides: Partial<SkillRunSignals> = {}): SkillRunSignals {
  return {
    outcome: 'succeeded',
    hasToolError: false,
    fatalToolError: false,
    recoverableProbeErrors: 0,
    hasScriptErrorOrTimeout: false,
    hadStall: false,
    hadTakeoverOrHint: false,
    aborted: false,
    externalNoise: false,
    repeatedMechanicalOps: false,
    existingScriptCount: 0,
    snapshotScriptCount: 0,
    unlockedByDefinitionChange: false,
    ...overrides,
  };
}

function decide(
  outcome: SkillRunOutcome,
  overrides: Partial<SkillRunSignals> = {},
): boolean {
  const s = signals({ outcome, ...overrides });
  return shouldEvolve({ outcome, signals: s });
}

/**
 * Table-driven pin of the Issue #42 evolution decision. The rows below are the whole
 * contract WP4 owns: abort, pure external noise, Case A (internal defect/interruption),
 * Case B (first-time mechanical consolidation) and the stable-script no-op.
 */
describe('shouldEvolve', () => {
  const table: Array<{
    name: string;
    outcome: SkillRunOutcome;
    overrides?: Partial<SkillRunSignals>;
    expected: boolean;
  }> = [
    // Hard stop / abort always wins, even with every internal error flag set.
    { name: 'aborted outcome', outcome: 'aborted', expected: false },
    { name: 'signals.aborted flag', outcome: 'failed', overrides: { aborted: true }, expected: false },
    {
      name: 'aborted beats tool error',
      outcome: 'aborted',
      overrides: { aborted: true, hasToolError: true },
      expected: false,
    },

    // Pure external noise is silent, whatever the outcome label says.
    {
      name: 'external noise only, failed outcome',
      outcome: 'failed',
      overrides: { externalNoise: true },
      expected: false,
    },
    {
      name: 'external noise with stall but no tool/script error',
      outcome: 'stalled_resumed',
      overrides: { externalNoise: true, hadStall: true },
      expected: false,
    },
    // External noise no longer suppresses once a real internal error is present.
    {
      name: 'external noise plus tool error still evolves',
      outcome: 'failed',
      overrides: { externalNoise: true, hasToolError: true, fatalToolError: true },
      expected: true,
    },
    {
      name: 'external noise plus script error still evolves',
      outcome: 'succeeded',
      overrides: { externalNoise: true, hasScriptErrorOrTimeout: true },
      expected: true,
    },

    // Case A: internal defect or interruption.
    {
      name: 'Case A: fatal tool error',
      outcome: 'succeeded',
      overrides: { hasToolError: true, fatalToolError: true },
      expected: true,
    },
    {
      name: 'Case A: script error or timeout',
      outcome: 'succeeded',
      overrides: { hasScriptErrorOrTimeout: true },
      expected: true,
    },
    { name: 'Case A: stall', outcome: 'succeeded', overrides: { hadStall: true }, expected: true },
    {
      name: 'Case A: takeover or hint',
      outcome: 'succeeded',
      overrides: { hadTakeoverOrHint: true },
      expected: true,
    },
    { name: 'Case A: failed outcome', outcome: 'failed', expected: true },
    { name: 'Case A: timed_out outcome', outcome: 'timed_out', expected: true },
    {
      name: 'Case A: stalled_resumed with stall flag',
      outcome: 'stalled_resumed',
      overrides: { hadStall: true },
      expected: true,
    },
    {
      name: 'Case A: takeover_resumed with takeover flag',
      outcome: 'takeover_resumed',
      overrides: { hadTakeoverOrHint: true },
      expected: true,
    },

    // Case B: first-time mechanical consolidation.
    {
      name: 'Case B: succeeded, no scripts, repeated mechanical ops',
      outcome: 'succeeded',
      overrides: { repeatedMechanicalOps: true, existingScriptCount: 0 },
      expected: true,
    },
    {
      name: 'Case B is off once a script already exists',
      outcome: 'succeeded',
      overrides: { repeatedMechanicalOps: true, existingScriptCount: 1 },
      expected: false,
    },
    {
      name: 'Case B is off without the repeated-ops hint',
      outcome: 'succeeded',
      overrides: { repeatedMechanicalOps: false, existingScriptCount: 0 },
      expected: false,
    },
    {
      name: 'Case B is off when noise is present',
      outcome: 'succeeded',
      overrides: { repeatedMechanicalOps: true, existingScriptCount: 0, externalNoise: true },
      expected: false,
    },
    {
      name: 'recoverable hasToolError no longer triggers Case A (Issue #68)',
      outcome: 'succeeded',
      overrides: { hasToolError: true, fatalToolError: false },
      expected: false,
    },
    {
      name: 'Case B unlocks once after a step-definition change even with scripts',
      outcome: 'succeeded',
      overrides: {
        repeatedMechanicalOps: true,
        existingScriptCount: 2,
        unlockedByDefinitionChange: true,
      },
      expected: true,
    },
    // Issue #68 P1-1: the unlock is independent of the mechanical-repeat heuristic, which is
    // intentionally quiet once a script exists (a run that just executed the old script).
    {
      name: 'step-definition unlock triggers on a clean success without the repeated-ops hint',
      outcome: 'succeeded',
      overrides: {
        repeatedMechanicalOps: false,
        existingScriptCount: 1,
        unlockedByDefinitionChange: true,
      },
      expected: true,
    },
    {
      name: 'step-definition unlock stays silent when external noise is present',
      outcome: 'succeeded',
      overrides: { existingScriptCount: 1, unlockedByDefinitionChange: true, externalNoise: true },
      expected: false,
    },
    {
      name: 'step-definition unlock does not revive an aborted run',
      outcome: 'aborted',
      overrides: { existingScriptCount: 1, unlockedByDefinitionChange: true, aborted: true },
      expected: false,
    },
    {
      name: 'external noise plus recoverable probe error stays silent',
      outcome: 'succeeded',
      overrides: { externalNoise: true, hasToolError: true, fatalToolError: false },
      expected: false,
    },

    // Non-skill infrastructure faults (provider/runtime model unavailable, container OOM,
    // browser/CDP crash) are never evidence about the skill, even when the node failed or a
    // tool call surfaced the error.
    {
      name: 'non-skill failure suppresses a failed outcome',
      outcome: 'failed',
      overrides: { nonSkillFailure: true, hasToolError: true, fatalToolError: true },
      expected: false,
    },
    {
      name: 'non-skill failure suppresses timed_out outcome',
      outcome: 'timed_out',
      overrides: { nonSkillFailure: true, hasScriptErrorOrTimeout: true },
      expected: false,
    },
    {
      name: 'non-skill failure suppresses a success-class mechanical hint',
      outcome: 'succeeded',
      overrides: {
        nonSkillFailure: true,
        repeatedMechanicalOps: true,
        existingScriptCount: 0,
      },
      expected: false,
    },

    // Stable script, smooth success, zero errors: nothing to fix.
    {
      name: 'stable script success with no errors',
      outcome: 'succeeded',
      overrides: {
        existingScriptCount: 2,
        hasToolError: false,
        hasScriptErrorOrTimeout: false,
        repeatedMechanicalOps: false,
      },
      expected: false,
    },
    {
      name: 'plain success with no signals',
      outcome: 'succeeded',
      expected: false,
    },
  ];

  for (const row of table) {
    it(row.name, () => {
      expect(decide(row.outcome, row.overrides)).toBe(row.expected);
    });
  }
});
