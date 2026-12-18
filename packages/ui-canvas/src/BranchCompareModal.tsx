import { useEffect, useState } from 'react';
import { CardIcon } from './icons.js';

/**
 * One option in the side-by-side comparison.
 *
 * `url` is optional because a signed image link can be missing (a pruned row, a step that
 * never wrote bytes); the card then draws a labelled placeholder instead of a broken frame.
 */
export interface BranchCompareCandidate {
  nodeId: string;
  label: string;
  url?: string;
  /** Marks the option the operator is currently looking at, so the grid has a reference. */
  isCurrent?: boolean;
}

export interface BranchCompareModalProps {
  candidates: readonly BranchCompareCandidate[];
  /** Header title; defaults to naming the option count. */
  title?: string;
  onClose(): void;
  /**
   * Adopt a candidate as the run's choice. Optional: without it the modal is a pure
   * read-only comparison. The business meaning of "adopt" (which run/step writes it) is
   * the shell's to wire; the modal only surfaces the action.
   */
  onSelect?(candidate: BranchCompareCandidate): void;
  /** Replace the local candidate with this option. Optional, read-only without it. */
  onReplace?(candidate: BranchCompareCandidate): void;
}

/**
 * The whole-canvas side-by-side comparison of one step's image candidates.
 *
 * The design draws this as a wide wall of equal cards that scrolls horizontally rather than
 * shrinking each option to a thumbnail: the point is to judge image quality, and a 120px
 * thumbnail cannot be judged. Every card is the same width so a glance down the row reads as
 * "N equal options", and the current option is ringed in the accent colour.
 *
 * It is a pure display surface — no data fetching, no mutations — so the same markup serves
 * both themes from the semantic tokens and the integration layer only has to hand it a list.
 */
export function BranchCompareModal(props: BranchCompareModalProps) {
  const { candidates, onClose } = props;
  const title =
    props.title ?? `并排比稿（${String(candidates.length)} 个方案）`;

  // Escape and a backdrop press both dismiss, the same as every other modal surface.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        onClose();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  return (
    <div
      className="fixed inset-0 z-[65] flex items-center justify-center bg-text-primary/25 p-4 backdrop-blur-[3px]"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={title}
        className="relative flex max-h-[92vh] w-full max-w-[1400px] flex-col overflow-hidden rounded-[12px] border border-border bg-surface shadow-2xl"
      >
        <header className="flex h-14 shrink-0 items-center justify-between gap-3 border-b border-border bg-surface px-5">
          <div className="flex min-w-0 items-center gap-2">
            <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-[8px] bg-accent-soft/60 text-accent">
              <CardIcon name="call_split" size={16} />
            </span>
            <h2
              className="truncate font-title-md text-title-md text-text-primary"
              title={title}
            >
              {title}
            </h2>
            <span className="shrink-0 rounded-[4px] bg-surface-sunken px-2 py-0.5 font-label-sm text-label-sm text-text-secondary">
              共 {candidates.length} 个方案
            </span>
          </div>
          <button
            type="button"
            aria-label="关闭"
            onClick={onClose}
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-[8px] text-lg leading-none text-text-secondary transition-colors hover:bg-surface-sunken hover:text-text-primary"
          >
            <span aria-hidden="true">×</span>
          </button>
        </header>

        {/*
         * A single horizontal rail: `w-max` keeps every card at its full width and lets the
         * row overflow into a scroll instead of compressing. `items-stretch` makes every card
         * the same height even when only some images have loaded.
         */}
        <div className="min-h-0 flex-1 overflow-x-auto overflow-y-auto p-5" data-branch-grid="true">
          {candidates.length === 0 ? (
            <p className="py-10 text-center font-body-sm text-body-sm text-text-secondary">
              暂无可以对比的方案
            </p>
          ) : (
            <div className="flex w-max items-stretch gap-4">
              {candidates.map((candidate, index) => (
                <BranchCompareCard
                  key={candidate.nodeId}
                  candidate={candidate}
                  ordinal={index + 1}
                  {...(props.onSelect === undefined ? {} : { onSelect: props.onSelect })}
                  {...(props.onReplace === undefined ? {} : { onReplace: props.onReplace })}
                />
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

/**
 * One option's card inside the rail.
 *
 * The image is `object-contain` so a tall portrait is not cropped out of its own comparison,
 * and it loads lazily: a run can hand the rail a dozen full-size renders, and fetching them
 * all before the first paint is a download the operator never asked for.
 */
function BranchCompareCard(props: {
  candidate: BranchCompareCandidate;
  ordinal: number;
  onSelect?(candidate: BranchCompareCandidate): void;
  onReplace?(candidate: BranchCompareCandidate): void;
}) {
  const { candidate, ordinal, onSelect, onReplace } = props;
  const [failed, setFailed] = useState(false);

  // A new URL is a new chance to load: without this the failed placeholder stuck after a
  // URL that arrived later, hiding an image that had in fact become available.
  useEffect(() => {
    setFailed(false);
  }, [candidate.url]);

  return (
    <figure
      className={`flex w-[320px] shrink-0 flex-col overflow-hidden rounded-[10px] border bg-card-artifact ${
        candidate.isCurrent
          ? 'border-accent ring-2 ring-accent/25'
          : 'border-border-step'
      }`}
      data-current={candidate.isCurrent === true ? 'true' : undefined}
    >
      <div className="flex items-center justify-between gap-2 border-b border-border-footer bg-card-footer px-3 py-2">
        <span
          className="min-w-0 truncate font-label-md text-label-md text-text-primary"
          title={candidate.label}
        >
          {candidate.label}
        </span>
        {candidate.isCurrent === true ? (
          <span className="shrink-0 rounded-[4px] bg-accent-soft px-1.5 py-0.5 font-label-sm text-label-sm text-accent-ink">
            当前方案
          </span>
        ) : null}
      </div>
      <div className="flex aspect-[16/10] w-full items-center justify-center overflow-hidden bg-surface-sunken">
        {candidate.url === undefined || failed ? (
          <span className="px-3 text-center font-body-sm text-body-sm text-text-muted">
            {failed ? '图片加载失败' : '暂无预览'}
          </span>
        ) : (
          <img
            alt={candidate.label}
            src={candidate.url}
            loading="lazy"
            className="h-full w-full object-contain"
            onError={() => setFailed(true)}
          />
        )}
      </div>
      <figcaption className="flex items-center justify-between gap-2 px-3 pb-2 pt-1">
        <span className="truncate font-label-sm text-label-sm text-text-secondary">
          选项 {String(ordinal)}
        </span>
        {onSelect === undefined && onReplace === undefined ? null : (
          <span className="flex shrink-0 items-center gap-1">
            {onReplace === undefined ? null : (
              <button
                type="button"
                onClick={() => onReplace(candidate)}
                className="rounded-[4px] border border-border-step px-2 py-0.5 font-label-sm text-label-sm text-text-secondary hover:bg-surface-sunken hover:text-text-primary"
              >
                替换本地图
              </button>
            )}
            {onSelect === undefined ? null : (
              <button
                type="button"
                onClick={() => onSelect(candidate)}
                className="rounded-[4px] border border-accent/40 bg-accent-soft px-2 py-0.5 font-label-sm text-label-sm text-accent-ink hover:bg-accent-soft/80"
              >
                采纳放行
              </button>
            )}
          </span>
        )}
      </figcaption>
    </figure>
  );
}
