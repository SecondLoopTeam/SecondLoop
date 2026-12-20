import { useState } from 'react';
import type { BuildProgressState } from '@secondloop/ui-canvas';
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
  const conflicts =
    progress.validation !== null && !progress.validation.ok ? progress.validation.conflicts : [];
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
      <BuildProgressCard
        instruction={props.instruction}
        elapsedMs={props.elapsedMs}
        progress={progress}
        onStop={props.onStop}
      />
    </div>
  );
}
