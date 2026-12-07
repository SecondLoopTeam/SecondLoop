/**
 * When the deliverables of the selected run need to be re-read.
 *
 * The stream refreshes the run view on structural node events, but the last artifact can
 * land before the run itself flips to its terminal status. Keying the deliverables fetch on
 * the terminal transition is what makes the badge and the drawer agree with the server at
 * the moment the run finishes, without polling the list while it is still running.
 */

const TERMINAL_RUN_STATUSES: ReadonlySet<string> = new Set([
  'succeeded',
  'failed',
  'aborted',
]);

export function isTerminalRunStatus(status: string | null | undefined): boolean {
  return status !== null && status !== undefined && TERMINAL_RUN_STATUSES.has(status);
}

/**
 * The status of the fetched run, but only when that run is still the selected one.
 *
 * Switching runs leaves the previous `RunView` in state until the next fetch resolves. Using
 * its status with the new run id would make the first frame look terminal, so a fast run
 * could land on the same key and never refetch its deliverables.
 */
export function alignedRunStatus(
  run: { readonly runId: string; readonly status: string } | null,
  selectedRunId: string | null,
): string | null {
  if (run === null || selectedRunId === null || run.runId !== selectedRunId) return null;
  return run.status;
}

/**
 * The dependency key for the deliverables fetch.
 *
 * Two live states share a key so a queued → running transition does not refetch, and two
 * terminal states share one for the same reason. A rerun moves back to a live key and then
 * to terminal again, which is exactly when the new deliverables appear.
 */
export function deliverablesRefreshKey(
  runId: string | null,
  status: string | null | undefined,
): string {
  if (runId === null) return 'none';
  return `${runId}:${isTerminalRunStatus(status) ? 'terminal' : 'live'}`;
}
