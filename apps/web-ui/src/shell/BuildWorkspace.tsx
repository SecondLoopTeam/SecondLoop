import { useEffect, useState } from 'react';
import type { BuildProgressState } from '@secondloop/ui-canvas';
import { Icon } from '../icons/Icon.js';
import { BuildProgressCard } from './BuildProgressCard.js';
import { BuildProgressDock } from './BuildProgressDock.js';
import { BuildRecoveryCard } from './BuildRecoveryCard.js';
import { DraftGraphOverlay } from './DraftGraphOverlay.js';

/**
 * The whole build surface, chosen from the projected state.
 *
 * Three views, one source of truth:
 * - running/repairing, no draft yet → the centred card (stages 1–2);
 * - running/repairing, draft ready   → the dashed-overlay preview + docked panel (stage 3);
 * - paused/stopped/failed            → the dashed preview (amber on conflict) + recovery card.
 *
 * It fills the canvas area as an overlay so the shell (top bar, toasts) keeps working and the
 * blank/template path underneath is never touched.
 */

const RECOVERY_STATUSES = new Set(['paused', 'stopped', 'failed']);

/**
 * The changes a round produced but did not apply, told apart from a failed round (Issue #63).
 *
 * The emitter publishes an `ok: true` validation whose `conflicts` carry the drop notices — a
 * `user_selected` model slot the agent was not allowed to rewrite, or a mutation outside the
 * batch's scope. The round's own `ok: true` validation arrives right after with an empty list,
 * so reading the latest event alone would flash the line for one frame and lose it; the last
 * non-empty list is therefore kept for the life of the job. That is information, not an error:
 * the rest of the batch stands, so it is drawn in the accent tint, never in danger/amber.
 */
function UnappliedNotice(props: { round: number; lines: readonly string[] }) {
  return (
    <div
      data-build-unapplied="true"
      className="absolute left-1/2 top-16 z-30 w-[min(560px,calc(100%-2rem))] -translate-x-1/2"
    >
      <div className="flex items-start gap-2 rounded-lg border border-accent/30 bg-accent-soft px-3 py-2 shadow-sm">
        <Icon name="info" size={15} className="mt-0.5 shrink-0 text-accent-ink" />
        <div className="min-w-0 space-y-0.5">
          <p className="font-label-md text-label-md text-accent-ink">
            {`以下改动未应用（第 ${String(props.round)} 轮）`}
          </p>
          {props.lines.map((line, index) => (
            <p
              key={`${String(index)}-${line}`}
              className="break-words font-body-sm leading-snug text-body-sm text-accent-ink"
            >
              · {line}
            </p>
          ))}
        </div>
      </div>
    </div>
  );
}

export function BuildWorkspace(props: {
  progress: BuildProgressState;
  instruction: string;
  elapsedMs: number;
  onStop(): void;
  onContinue: () => void;
  onRetry(): void;
  onRegenerate(instruction: string): void;
  onAbandon(): void;
}) {
  const [dockCollapsed, setDockCollapsed] = useState(false);
  const { progress } = props;
  // A failed validation keeps its amber node tint (the round is being repaired). Only an
  // `ok: true` round with conflicts is a notice: the batch stands, some of it was dropped.
  const conflicts =
    progress.validation !== null && !progress.validation.ok ? progress.validation.conflicts : [];
  const validation = progress.validation;
  const noticeKey =
    validation !== null && validation.ok ? validation.conflicts.join('\u0000') : '';
  const [unapplied, setUnapplied] = useState<{ round: number; lines: readonly string[] } | null>(
    null,
  );
  useEffect(() => {
    if (validation === null || !validation.ok || validation.conflicts.length === 0) return;
    setUnapplied({ round: validation.round, lines: [...validation.conflicts] });
    // Keyed on the lines rather than the state object: every event rebuilds the object, and
    // an empty `ok: true` validation must not clear what the round announced.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [noticeKey, validation?.round]);
  const notice =
    unapplied === null ? null : <UnappliedNotice round={unapplied.round} lines={unapplied.lines} />;
  const hasDraft = (progress.draftGraph?.nodes.length ?? 0) > 0;
  const isRecovery = RECOVERY_STATUSES.has(progress.status);

  if (progress.status === 'settled') {
    // The job has settled but the shell is finishing its reload→Canvas hand-off; show a calm
    // placeholder on the dot grid instead of flashing the empty workbench underneath.
    return (
      <div
        className="dot-grid-canvas absolute inset-0 flex items-center justify-center"
        data-build-workspace="settling"
      >
        <div className="flex items-center gap-2 rounded-lg border border-border bg-surface px-3 py-2 font-body-sm text-body-sm text-text-secondary shadow-sm">
          <span className="h-4 w-4 animate-spin rounded-full border-2 border-border border-t-accent" />
          <span>正在定型，马上为您打开画布…</span>
        </div>
      </div>
    );
  }

  if (isRecovery) {
    return (
      <div className="dot-grid-canvas absolute inset-0 overflow-hidden" data-build-workspace="recovery">
        {notice}
        <DraftGraphOverlay
          graph={progress.draftGraph}
          conflicts={conflicts}
          round={progress.round}
          paused
        />
        <div className="absolute inset-0 z-20 flex items-center justify-center p-4">
          <BuildRecoveryCard
            status={progress.status}
            pauseType={progress.pauseType}
            instruction={props.instruction}
            failedMessage={progress.failed?.message ?? null}
            progress={progress}
            {...(progress.status === 'paused' ? { onContinue: props.onContinue } : {})}
            onRetry={props.onRetry}
            onRegenerate={props.onRegenerate}
            onAbandon={props.onAbandon}
          />
        </div>
      </div>
    );
  }

  if (hasDraft) {
    return (
      <div className="dot-grid-canvas absolute inset-0 overflow-hidden" data-build-workspace="draft">
        {notice}
        <DraftGraphOverlay
          graph={progress.draftGraph}
          conflicts={conflicts}
          round={progress.round}
        />
        <div className="absolute bottom-4 left-4 z-30">
          <BuildProgressDock
            progress={progress}
            elapsedMs={props.elapsedMs}
            collapsed={dockCollapsed}
            onToggleCollapse={() => setDockCollapsed((value) => !value)}
            onStop={props.onStop}
          />
        </div>
      </div>
    );
  }

  return (
    <div
      className="dot-grid-canvas absolute inset-0 flex items-center justify-center overflow-hidden p-space-xl"
      data-build-workspace="card"
    >
      {notice}
      <BuildProgressCard
        instruction={props.instruction}
        elapsedMs={props.elapsedMs}
        progress={progress}
        onStop={props.onStop}
      />
    </div>
  );
}
