import type { Dependencies } from './deps.js';

/**
 * Startup recovery for single-step edit tasks (Issue #82).
 *
 * A process restart orphans any task that was mid-flight. Fail each one (keeping its draft +
 * timeline so the operator can retry) and publish a `failed` event so an open SSE client switches
 * off the stale "drafting" state. The event carries `phase: 'failed'` to match every other
 * terminal `failed` event — a `ready` phase here would render a failure as "已就绪". Then reap
 * expired terminal tasks.
 *
 * Extracted from `main()` so it can be exercised directly by a test.
 */
export async function recoverStaleStepEditTasks(
  deps: Dependencies,
  reason: string,
): Promise<string[]> {
  const recovered = await deps.stepEditTasks.recoverStale(reason, Date.now());
  for (const taskId of recovered) {
    await deps.stepEditEvents
      .append(taskId, {
        kind: 'failed',
        phase: 'failed',
        payload: { code: 'interrupted', message: reason },
      })
      .catch(() => undefined);
  }
  await deps.stepEditTasks.prune(Date.now());
  return recovered;
}
