/**
 * The one rule for auto-following the newest run (Issue #122 scenario F).
 *
 * A bare canvas used to grab the most recent run so a just-started run showed its status. That
 * is fine while the run is live — but pulling a *finished* run onto an untouched canvas is how
 * an idle editing session got yanked into a read-only history replay. So auto-adopt only a run
 * that is still in flight, only when the operator has not selected anything, and never while a
 * history replay is on screen.
 */

export interface AutoAdoptRunLike {
  runId: string;
  status: string;
}

export interface ShouldAutoAdoptNewestInput {
  historyMode: boolean;
  hasSelection: boolean;
  newest: AutoAdoptRunLike | null | undefined;
  isTerminal: (status: string) => boolean;
}

/**
 * The run id to adopt, or `null` to leave the selection alone.
 *
 * Only `!historyMode && !hasSelection && newest && !isTerminal(newest.status)` adopts.
 */
export function shouldAutoAdoptNewest({
  historyMode,
  hasSelection,
  newest,
  isTerminal,
}: ShouldAutoAdoptNewestInput): string | null {
  if (historyMode) return null;
  if (hasSelection) return null;
  if (newest === null || newest === undefined) return null;
  if (isTerminal(newest.status)) return null;
  return newest.runId;
}
