import type { SkillRunInsights } from '../contracts/skill-evolution.js';

export type {
  SkillRunInsights,
  SkillRunOutcome,
  SkillRunSignals,
} from '../contracts/skill-evolution.js';

/**
 * The evolution trigger decision (Issue #42).
 *
 * The signature is the frozen contract shared by WP4 (the decision table that implements it)
 * and every caller that asks "should this finished attempt be proposed for evolution?".
 * It takes only the recorded facts — the run's `outcome` and its `signals` jsonb — so the
 * decision stays pure, deterministic and table-testable: no clock, no repository, no model.
 *
 * Decision table:
 *
 * 1. An explicit abort never asks for evolution: the operator or a budget stopped the run,
 *    not the skill.
 * 2. Pure external noise (network blip, transient 5xx, login wall, captcha, unfilled shared
 *    parameter) with no internal tool/script error is silently "no change needed".
 * 3. Case A — something inside the skill's own execution went wrong or needed a human:
 *    a tool error, a script error/timeout, a stall, an operator takeover/hint, or a
 *    `failed`/`timed_out` outcome.
 * 4. Case B — first-time efficiency consolidation: the attempt succeeded, the variant has
 *    no scripts yet, and the process summary shows repeated mechanical work a script could
 *    replace. Once a script exists this branch stops firing, so a stable script that keeps
 *    succeeding without errors is left alone.
 * 5. Step-definition unlock: the step was edited after the last applied evolution, so the
 *    next clean success may be evaluated once more even though scripts already exist. This
 *    is an independent branch, not a relaxation of Case B — a run whose script merely ran
 *    (mechanical-repeat heuristics go quiet once a script exists) still unlocks.
 * 6. Everything else: no evolution.
 */
export function shouldEvolve(
  insights: Pick<SkillRunInsights, 'outcome' | 'signals'>,
): boolean {
  const { signals } = insights;
  const outcome = insights.outcome;

  // 1. An abort is a human/control decision, not evidence about the skill.
  if (signals.aborted || outcome === 'aborted' || signals.outcome === 'aborted') {
    return false;
  }

  // 1b. A non-skill infrastructure fault (provider/runtime model unavailable, container OOM
  // or start failure, browser/CDP crash) is never fixed by editing the skill, even when the
  // node ended `failed`/`timed_out` or the failing tool call surfaced it.
  if (signals.nonSkillFailure === true) {
    return false;
  }

  // Issue #68: only a fatal tool error counts as an internal defect; recoverable probe
  // errors (e.g. a bypassed `read_file ENOENT` in a succeeded run) stay in `hasToolError`
  // for diagnostics but no longer trigger Case A.
  const hasInternalError = signals.fatalToolError === true || signals.hasScriptErrorOrTimeout;

  // 2. External noise with no internal error is silent: the skill itself did nothing wrong.
  if (signals.externalNoise && !hasInternalError) {
    return false;
  }

  // 3. Case A: an internal defect, interruption or unfinished outcome.
  if (
    signals.fatalToolError === true ||
    signals.hasScriptErrorOrTimeout ||
    signals.hadStall ||
    signals.hadTakeoverOrHint ||
    outcome === 'failed' ||
    outcome === 'timed_out'
  ) {
    return true;
  }

  // 4. Case B: first-time script consolidation for repeated mechanical work. A step whose
  // definition changed after the last applied evolution unlocks one more pass even when the
  // draft already carries scripts (Issue #68).
  if (
    outcome === 'succeeded' &&
    (signals.existingScriptCount === 0 || signals.unlockedByDefinitionChange === true) &&
    signals.repeatedMechanicalOps &&
    !signals.externalNoise
  ) {
    return true;
  }

  // 5. Step-definition unlock (Issue #68 P1-1): a clean success after the operator edited the
  // step definition asks for one more pass regardless of the mechanical-repeat heuristic.
  // That heuristic intentionally goes quiet once a script exists, so Case B alone could never
  // fire for "success while the old companion script ran".
  if (
    signals.unlockedByDefinitionChange === true &&
    outcome === 'succeeded' &&
    !signals.externalNoise
  ) {
    return true;
  }

  return false;
}
