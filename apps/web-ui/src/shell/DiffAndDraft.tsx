import type { GraphDiff, TypeDiagnostic } from '@secondloop/core';
import { Icon } from '../icons/Icon.js';

/**
 * The diff preview, and the draft-isolation banner above it.
 *
 * Both exist for the same reason: the workbench saves the draft automatically, but a run
 * freezes its graph at trigger time. So there are two distinct truths on screen at once —
 * what the canvas now says, and what the running job is still using — and the interface has
 * to say which is which rather than let an operator assume.
 *
 * The banner is worded as a statement of fact ("本次运行仍在使用第 N 版快照"), not as a
 * warning: nothing is wrong, and a warning colour would train people to dismiss it.
 */

export interface DraftIsolationBannerProps {
  /** The revision the in-flight run froze. */
  frozenRevision: number;
  /** Whether the draft has moved past it. */
  drifted: boolean;
}

export function DraftIsolationBanner(props: DraftIsolationBannerProps) {
  if (!props.drifted) return null;
  return (
    <div className="flex shrink-0 items-center gap-2 border-b border-warning/30 bg-warning-soft/40 px-space-lg py-1.5">
      <Icon name="info" size={15} className="shrink-0 text-warning" />
      <span className="font-body-sm text-body-sm text-warning">
        画布已改动，但本次运行仍在使用第 {props.frozenRevision} 版快照；要让改动生效，请在本轮结束后重新运行。
      </span>
    </div>
  );
}

export interface DiffPreviewPanelProps {
  diff: GraphDiff;
  diagnostics: readonly TypeDiagnostic[];
  label: string;
  onApply(): void;
  onDiscard(): void;
  /** Optional shortcut back to the agent conversation (used when the diff sheet would sit
   *  over the collapsed agent capsule on a phone). */
  onOpenConversation?(): void;
  busy: boolean;
  error: string | null;
}

/**
 * A batch of proposed graph changes, before it lands.
 *
 * Two blocks, in this order: what changes, then what breaks. A diff shown without its
 * diagnostics would let an operator apply a change that immediately turns an edge
 * incompatible, and the resulting red line would look like a bug rather than a consequence.
 */
export function DiffPreviewPanel(props: DiffPreviewPanelProps) {
  const { diff, diagnostics } = props;
  const added = diff.addedNodes.length;
  const removed = diff.removedNodeIds.length;
  const modified = diff.modifiedNodes.length;
  const addedEdges = diff.addedEdges.length;
  const removedEdges = diff.removedEdgeIds.length;
  const changedEdges = diff.modifiedEdges.length;
  const nothing = added + removed + modified + addedEdges + removedEdges + changedEdges === 0;

  return (
    <div className="absolute inset-x-0 bottom-0 z-40 mx-auto max-w-[620px] rounded-t-xl border border-b-0 border-border bg-surface floating-shadow">
      <header className="flex items-center justify-between border-b border-border/60 px-space-lg py-space-sm">
        <div className="flex items-center gap-1.5">
          <Icon name="compare" size={15} className="text-accent" />
          <span className="font-title-md text-title-md text-text-primary">{props.label}</span>
        </div>
        <span className="font-mono-sm text-mono-sm text-text-muted">
          {nothing ? '没有改动' : `${String(added + modified + addedEdges)} 项改动`}
        </span>
      </header>

      <div className="max-h-[220px] space-y-space-sm overflow-y-auto px-space-lg py-space-sm">
        {added > 0 ? (
          <DiffRow tone="added" icon="add" text={`新增 ${String(added)} 个节点`} />
        ) : null}
        {removed > 0 ? (
          <DiffRow tone="removed" icon="remove" text={`删除 ${String(removed)} 个节点`} />
        ) : null}
        {modified > 0 ? (
          <DiffRow tone="modified" icon="edit" text={`修改 ${String(modified)} 个节点`} />
        ) : null}
        {addedEdges > 0 ? (
          <DiffRow tone="added" icon="add" text={`新增 ${String(addedEdges)} 条连线`} />
        ) : null}
        {removedEdges > 0 ? (
          <DiffRow tone="removed" icon="remove" text={`删除 ${String(removedEdges)} 条连线`} />
        ) : null}
        {changedEdges > 0 ? (
          <DiffRow tone="modified" icon="edit" text={`改动 ${String(changedEdges)} 条连线`} />
        ) : null}

        {diff.addedNodes.length === 0 ? null : (
          <div className="space-y-0.5 rounded-lg bg-surface-sunken px-2 py-1.5">
            {diff.addedNodes.map((node) => (
              <div key={node.id} className="truncate font-mono-sm text-mono-sm text-success">
                + {node.label}
              </div>
            ))}
          </div>
        )}

        {diagnostics.length === 0 ? null : (
          <div className="space-y-1 rounded-lg border border-danger/30 bg-danger-soft/30 px-2 py-1.5">
            <div className="font-label-sm text-label-sm text-danger">应用后将出现这些问题</div>
            {diagnostics.slice(0, 5).map((diagnostic, index) => (
              <div
                key={`${String(index)}-${diagnostic.message}`}
                className="font-body-sm leading-snug text-body-sm text-danger"
              >
                · {diagnostic.message}
              </div>
            ))}
            {diagnostics.length > 5 ? (
              <div className="font-label-sm text-label-sm text-danger">
                还有 {diagnostics.length - 5} 条…
              </div>
            ) : null}
          </div>
        )}

        {props.error === null ? null : (
          <p className="rounded-lg bg-danger-soft/50 px-2.5 py-1.5 font-body-sm text-body-sm text-danger">
            {props.error}
          </p>
        )}
      </div>

      <footer className="flex items-center justify-between border-t border-border/60 px-space-lg py-space-sm">
        <div className="flex items-center gap-2">
          {props.onOpenConversation === undefined ? null : (
            <button
              type="button"
              onClick={props.onOpenConversation}
              className="h-7 rounded-lg border border-border bg-surface-raised px-2.5 font-label-md text-label-md text-text-primary hover:bg-surface-sunken"
            >
              回到对话
            </button>
          )}
          <button
            type="button"
            onClick={props.onDiscard}
            className="h-7 rounded-lg border border-border bg-surface-raised px-2.5 font-label-md text-label-md text-text-primary hover:bg-surface-sunken"
          >
            放弃
          </button>
        </div>
        <button
          type="button"
          onClick={props.onApply}
          disabled={props.busy || nothing}
          className="h-7 rounded-lg bg-accent-solid px-3 font-label-md text-label-md text-white hover:bg-accent-solid-hover disabled:opacity-40"
        >
          {props.busy ? '应用中…' : '应用到画布'}
        </button>
      </footer>
    </div>
  );
}

function DiffRow(props: { tone: 'added' | 'modified' | 'removed'; icon: 'add' | 'edit' | 'remove'; text: string }) {
  const tone =
    props.tone === 'added'
      ? 'text-success'
      : props.tone === 'removed'
        ? 'text-danger'
        : 'text-warning';
  return (
    <div className={`flex items-center gap-1.5 font-body-sm text-body-sm ${tone}`}>
      <Icon name={props.icon} size={14} />
      <span>{props.text}</span>
    </div>
  );
}

export interface LinkingRepairOverlayProps {
  /** The diagnostics that make this connection unusable, verbatim from the type check. */
  message: string;
  onClose(): void;
}

/**
 * The repair popover for a rejected connection.
 *
 * It appears where the drop happened and says *why* — the two type layers that disagreed —
 * rather than silently refusing the edge. A canvas that just does nothing when a connection
 * is wrong teaches the operator that the canvas is unreliable.
 */
export function LinkingRepairOverlay(props: LinkingRepairOverlayProps) {
  return (
    <div className="absolute left-1/2 top-16 z-40 w-[360px] -translate-x-1/2 rounded-xl border border-danger/40 bg-surface p-space-md floating-shadow">
      <div className="mb-1.5 flex items-start justify-between gap-2">
        <div className="flex items-center gap-1.5">
          <Icon name="network_check" size={16} className="text-danger" />
          <span className="font-title-md text-title-md text-text-primary">这条连线接不上</span>
        </div>
        <button
          type="button"
          aria-label="关闭"
          onClick={props.onClose}
          className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-text-secondary hover:bg-surface-sunken"
        >
          <Icon name="close" size={14} />
        </button>
      </div>
      <p className="rounded-lg bg-danger-soft/40 px-2 py-1.5 font-body-sm leading-snug text-body-sm text-danger">
        {props.message}
      </p>
      <p className="mt-1.5 font-body-sm leading-snug text-body-sm text-text-secondary">
        可以改上游产物的格式、给步骤补一个输入槽，或换一条能对上的连线。
      </p>
    </div>
  );
}
