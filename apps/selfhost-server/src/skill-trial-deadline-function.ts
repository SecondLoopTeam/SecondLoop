import type { Dependencies } from './deps.js';
import { defineDepsWorkflowFunction } from './factories/scheduler.js';
import {
  reconcileActiveTrials,
  reconcileTrialProgress,
} from './skill-version-trial.js';

/**
 * Issue #110 A3: background stop-loss for controlled Skill version trials.
 *
 * Invoked by the `secondloop/skill.trial.deadline` event and by a cron tick, so closing the
 * browser page never leaves a timed-out / over-budget / stale canary trial running. It only
 * finalizes (`timed_out` / `budget_exceeded` / `expired` / `failed` / `succeeded`) and
 * aborts in-flight trial runs; it never promotes a version.
 */
export const SKILL_TRIAL_DEADLINE_EVENT = 'secondloop/skill.trial.deadline';

export function createSkillTrialDeadlineFunction(deps: Dependencies) {
  return defineDepsWorkflowFunction(
    deps,
    {
      id: 'skill-trial-deadline',
      concurrency: { limit: 1, key: '"skill-trial-deadline"' },
      retries: 2,
      triggers: [
        { event: SKILL_TRIAL_DEADLINE_EVENT },
        { cron: '*/5 * * * *' },
      ],
    },
    async ({ event, step }: { event?: { data?: { trialId?: unknown } }; step?: { run: <T>(id: string, fn: () => Promise<T>) => Promise<T> } }) => {
      const runStep = async <T>(fn: () => Promise<T>): Promise<T> => {
        if (step !== undefined && typeof step.run === 'function') {
          return await step.run('skill-trial-deadline', fn);
        }
        return await fn();
      };
      try {
        return await runStep(async () => {
          const rawTrialId = event?.data?.trialId;
          const trialId =
            typeof rawTrialId === 'string' && rawTrialId !== '' ? rawTrialId : undefined;
          if (trialId !== undefined) {
            const result = await reconcileTrialProgress(deps, trialId);
            return {
              status: 'checked',
              trialId,
              changed: result.changed,
              trial: result.trial,
            };
          }
          const result = await reconcileActiveTrials(deps);
          return {
            status: 'checked',
            checked: result.checked,
            updated: result.updated,
          };
        });
      } catch (error) {
        console.error(
          `[skill-trial-deadline] failed: ${error instanceof Error ? error.message : String(error)}`,
        );
        return {
          status: 'failed',
          message: error instanceof Error ? error.message : String(error),
        };
      }
    },
  );
}
