import { useState, type ReactNode } from 'react';
import { Icon } from '../icons/Icon.js';
import { openSafeUrl } from './safe-url.js';

/**
 * The single sticky footer every media review modal reuses.
 *
 * The Stitch screens put one approval bar under all six media kinds: a single-line revision
 * box on the left and the decision buttons on the right. Keeping it in one component is what
 * makes "打回重做" mean the same thing whether the artifact is a paragraph, a JSON document,
 * a picture, a PDF, an audio clip or a video — the operator's revision instruction is a
 * first-class output of every one of them, not a text-only affordance.
 *
 * Two states, because a node is either awaiting a decision or already resolved:
 *
 * - Waiting: revision box + 「打回重做」 + (when there is a draft worth saving) 「保存修改并
 *   放行」 + 「采纳放行」. The revision the operator typed is passed verbatim to the reject
 *   path; an empty box falls back to a friendly Chinese instruction rather than sending an
 *   empty string upstream.
 * - Resolved: only the quiet set — 「恢复 AI 原稿」 (manual rows only) plus 「保存修改」 when
 *   the media is editable, else 「下载」 / 「关闭」.
 */
export interface ReviewModalFooterProps {
  /** `runtime.state === 'waiting_approval' || runtime.awaitingApproval`. */
  waitingApproval: boolean;
  busy: boolean;
  /** The artifact is currently a human-edited version. */
  manual: boolean;
  /**
   * Whether the artifact actually has an immutable AI original to go back to
   * (`aiOriginalArtifactId !== undefined`). Restoring is gated on this, not on `manual`
   * alone — a relay artifact edited by hand has no AI row to restore.
   */
  hasAiOriginal?: boolean;
  /** The media can be edited and persisted from this modal (text / JSON). */
  canSave: boolean;
  /** There is an uncommitted local draft. */
  changed: boolean;
  /** The draft cannot be persisted (e.g. malformed JSON): block save and approve. */
  invalid?: boolean;
  /** A signed download URL, shown in the resolved state when the media is not editable. */
  downloadUrl?: string;
  onApprove(): void;
  onReject(instruction: string): void;
  /** Persist the draft and approve in one action (editable media only). */
  onSaveAndApprove?(): void;
  /** Persist the draft without releasing the checkpoint (resolved media only). */
  onSaveOnly?(): void;
  onRestore?(): void;
  onClose(): void;
  /**
   * View-only mode. When `true`, every write / review action (reject, save-and-approve,
   * approve, save, restore) is dropped and the footer keeps only a read-only hint and
   * 「关闭」 — none of the decision callbacks can fire. `undefined` / `false` leaves the
   * footer byte-for-byte identical to the editable behaviour.
   */
  readOnly?: boolean;
}

const DEFAULT_REJECT = '请按上面的修改意见调整后重做这一版';

export function ReviewModalFooter(props: ReviewModalFooterProps) {
  const [revision, setRevision] = useState('');

  // Read-only is checked before either decision branch: a viewer must never be offered a
  // reject / save / approve / restore control, whatever the waiting state.
  if (props.readOnly === true) {
    return (
      <footer className="flex h-16 shrink-0 items-center justify-end gap-2.5 border-t border-border bg-surface px-space-xl">
        <span data-readonly-footer="true" className="mr-auto font-body-sm text-body-sm text-text-muted">
          只读查看：当前产物不可编辑或审校。
        </span>
        <button
          type="button"
          onClick={props.onClose}
          className="h-8 rounded-lg border border-border bg-surface px-3.5 font-label-md text-label-md text-text-primary hover:bg-surface-sunken"
        >
          关闭
        </button>
      </footer>
    );
  }

  if (props.waitingApproval) {
    return (
      <footer className="flex h-16 shrink-0 items-center justify-between gap-space-lg border-t border-border bg-surface px-space-xl">
        <div className="min-w-0 flex-1 max-w-[540px]">
          <input
            type="text"
            value={revision}
            onChange={(event) => setRevision(event.target.value)}
            aria-label="修改意见"
            placeholder="写下需要调整的地方，打回重做时将传给上游…"
            className="h-9 w-full rounded-lg border border-border bg-surface px-3 font-body-sm text-body-sm text-text-primary placeholder:text-text-muted focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent/15"
          />
        </div>
        <div className="flex shrink-0 items-center gap-2.5">
          <button
            type="button"
            disabled={props.busy}
            onClick={() => props.onReject(revision.trim() === '' ? DEFAULT_REJECT : revision.trim())}
            className="h-9 rounded-lg border border-danger/40 bg-surface px-3.5 font-label-md text-label-md text-danger-ink transition-colors hover:bg-danger-soft/40 disabled:opacity-40"
          >
            打回重做
          </button>
          {props.canSave ? (
            <button
              type="button"
              disabled={props.busy || props.invalid === true || !props.changed}
              onClick={() => props.onSaveAndApprove?.()}
              className={`h-9 rounded-lg border px-3.5 font-label-md text-label-md transition-colors disabled:opacity-40 ${
                props.changed
                  ? 'border-accent/40 bg-accent-soft/40 text-accent-ink hover:bg-accent-soft/70'
                  : 'border-border bg-surface text-text-secondary'
              }`}
            >
              保存修改并放行
            </button>
          ) : null}
          <button
            type="button"
            disabled={props.busy || props.invalid === true}
            onClick={props.onApprove}
            className="h-9 rounded-lg bg-accent-solid px-4 font-label-md text-label-md text-white transition-colors hover:bg-accent-solid-hover disabled:opacity-40"
          >
            采纳放行
          </button>
        </div>
      </footer>
    );
  }

  const quietButtons: ReactNode[] = [];
  // `manual` alone is not enough: a hand-edited relay artifact is manual but has no AI row.
  // Only an explicit `true` (the node has an immutable AI original) surfaces restore; a
  // caller that omits the flag is treated as "no original", matching the P1-2 requirement.
  if (props.manual && props.hasAiOriginal === true) {
    quietButtons.push(
      <button
        key="restore"
        type="button"
        onClick={props.onRestore}
        className="h-8 rounded-lg border border-border bg-surface px-3 font-label-md text-label-md text-text-secondary hover:bg-surface-sunken"
      >
        恢复 AI 原稿
      </button>,
    );
  }
  if (props.canSave) {
    quietButtons.push(
      <button
        key="save"
        type="button"
        disabled={props.busy || props.invalid === true || !props.changed}
        onClick={() => props.onSaveOnly?.()}
        className="h-8 rounded-lg bg-accent-solid px-3 font-label-md text-label-md text-white hover:bg-accent-solid-hover disabled:opacity-40"
      >
        保存修改
      </button>,
    );
  }
  if (!props.canSave && props.downloadUrl !== undefined) {
    quietButtons.push(
      <button
        key="download"
        type="button"
        onClick={() => openSafeUrl(props.downloadUrl)}
        className="flex h-8 items-center gap-1 rounded-lg border border-border bg-surface px-3 font-label-md text-label-md text-text-primary hover:bg-surface-sunken"
      >
        <Icon name="download" size={15} />
        下载
      </button>,
    );
  }
  quietButtons.push(
    <button
      key="close"
      type="button"
      onClick={props.onClose}
      className="h-8 rounded-lg border border-border bg-surface px-3.5 font-label-md text-label-md text-text-primary hover:bg-surface-sunken"
    >
      关闭
    </button>,
  );

  return (
    <footer className="flex h-16 shrink-0 items-center justify-end gap-2.5 border-t border-border bg-surface px-space-xl">
      {quietButtons}
    </footer>
  );
}
