import type { GraphDiff, GraphIR, GraphIssue, TypeDiagnostic } from '@secondloop/core';
import { describeDiffDetail } from '@secondloop/ui-canvas';
import type { DiffDetailItem, DiffDetailTone } from '@secondloop/ui-canvas';
import { Icon } from '../icons/Icon.js';
import { diffPreviewFloorStyle } from './canvas-floor-layout.js';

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

export interface PreviewingNoticeProps {
  className?: string;
}

/**
 * The visible "checking" state between a change request and its dry-run answer.
 *
 * It has to appear the moment the request leaves, because the dry run is a real server round
 * trip and an idle canvas would read as "nothing happened".
 */
export function PreviewingNotice(props: PreviewingNoticeProps) {
  return (
    <div
      role="status"
      aria-live="polite"
      data-previewing-notice="true"
      className={`flex items-center gap-2 rounded-lg border border-accent/30 bg-accent-soft/40 px-space-md py-1.5 ${props.className ?? ''}`}
    >
      <Icon name="progress_activity" size={15} className="shrink-0 animate-spin text-accent motion-reduce:animate-none" />
      <span className="font-body-sm text-body-sm text-accent-ink">正在模拟检查改动…</span>
    </div>
  );
}

export interface PreviewPendingBannerProps {
  activeRunLabel?: string;
  onReturnToActiveRun?(): void;
}

/**
 * The lightweight strip under the top bar while a checked proposal is still unapplied.
 *
 * It sits alongside the draft-isolation banner without competing with it: this one reports
 * that a preview is waiting for a decision, and the other that a run froze an older draft.
 */
export function PreviewPendingBanner(props: PreviewPendingBannerProps) {
  const hasActiveRun = props.onReturnToActiveRun !== undefined;
  const returnLabel =
    props.activeRunLabel === undefined || props.activeRunLabel.trim() === ''
      ? '切回进行中的运行'
      : `切回进行中的运行（${props.activeRunLabel}）`;
  const message = hasActiveRun
    ? 'AI 改动预检完成 · 尚未应用（不影响正在进行的运行）'
    : 'AI 改动预检完成 · 尚未应用';
  return (
    <div
      data-preview-pending-banner="true"
      className="flex shrink-0 items-center justify-between gap-2 border-b border-accent/30 bg-accent-soft/40 px-space-lg py-1.5"
    >
      <div className="flex min-w-0 items-center gap-2">
        <Icon name="info" size={15} className="shrink-0 text-accent" />
        <span className="font-body-sm text-body-sm text-accent-ink">{message}</span>
      </div>
      {props.onReturnToActiveRun === undefined ? null : (
        <button
          type="button"
          onClick={props.onReturnToActiveRun}
          className="shrink-0 rounded-lg border border-border bg-surface-raised px-2.5 py-1 font-label-sm text-label-sm text-text-primary hover:bg-surface-sunken"
        >
          {returnLabel}
        </button>
      )}
    </div>
  );
}

export interface DiffPreviewPanelProps {
  diff: GraphDiff;
  diagnostics: readonly TypeDiagnostic[];
  /** Kept for callers that still pass the mutation label; never shown as the title. */
  label?: string;
  /** Optional short Chinese scope tag beside the fixed title. */
  scopeLabel?: string;
  /** The agent's own one-sentence explanation of the change. */
  summary?: string;
  issues?: readonly string[];
  graphIssues?: readonly GraphIssue[];
  conflicts?: readonly string[];
  /** The graph the preview was computed against, used to resolve labels. */
  graph?: GraphIR;
  onApply(): void;
  onDiscard(): void;
  /** Optional shortcut back to the agent conversation (used when the diff sheet would sit
   *  over the collapsed agent capsule on a phone). */
  onOpenConversation?(): void;
  busy: boolean;
  error: string | null;
}

const EMPTY_GRAPH: GraphIR = {
  graphId: '',
  version: 0,
  nodes: [],
  edges: [],
  blackboardSchemaVersion: 0,
};

function toneTextClass(tone: DiffDetailTone): string {
  if (tone === 'added') return 'text-success-ink';
  if (tone === 'removed') return 'text-danger-ink';
  return 'text-warning-ink';
}

function tonePillClass(tone: DiffDetailTone): string {
  if (tone === 'added') return 'bg-success-soft text-success-ink';
  if (tone === 'removed') return 'bg-danger-soft text-danger-ink';
  return 'bg-warning-soft text-warning-ink';
}

function toneIcon(tone: DiffDetailTone): 'add' | 'edit' | 'remove' {
  if (tone === 'added') return 'add';
  if (tone === 'removed') return 'remove';
  return 'edit';
}

function CountPill(props: { tone: DiffDetailTone; text: string }) {
  return (
    <span
      data-diff-count={props.tone}
      className={`inline-flex items-center rounded-full px-2 py-0.5 font-label-sm text-label-sm ${tonePillClass(props.tone)}`}
    >
      {props.text}
    </span>
  );
}

/**
 * A batch of proposed graph changes, before it lands.
 *
 * The order is fixed: the plain-Chinese summary and counts, then the itemised change list,
 * then everything that could go wrong (structural issues, conflicts, post-apply type
 * diagnostics). A diff shown without its diagnostics would let an operator apply a change
 * that immediately turns an edge incompatible, and the resulting red line would look like a
 * bug rather than a consequence.
 */
export function DiffPreviewPanel(props: DiffPreviewPanelProps) {
  const { diff, diagnostics } = props;
  const detail = describeDiffDetail(diff, props.graph ?? EMPTY_GRAPH, {
    issues: props.issues,
    graphIssues: props.graphIssues,
    conflicts: props.conflicts,
    diagnostics,
  });
  const { counts, items, issues, conflicts } = detail;
  const blackboardChanged = diff.blackboardChanged === true;
  const total =
    counts.addedNodes +
    counts.modifiedNodes +
    counts.removedNodes +
    counts.addedEdges +
    counts.modifiedEdges +
    counts.removedEdges +
    // A shared-settings change has no node or edge shape to count, but it is still a real
    // draft change: without this a pure blackboard edit read as "没有改动", disabled Apply,
    // and the change never reached the draft. Count it as one item.
    (blackboardChanged ? 1 : 0);
  const nothing = total === 0;
  const summary = props.summary?.trim() ?? '';

  return (
    // A centred 620px sheet overlaps both bottom clusters on a narrow desktop canvas (e.g.
    // 1280 with the agent panel open). It therefore has three placements by container width
    // (see canvas-floor-layout.ts): full-width phone sheet, lifted above the clusters on a
    // narrow canvas, or inset between them once there is room. The pointer-events-none
    // wrapper in App owns the container query so the Canvas section itself stays free of
    // layout containment (fixed node menus must remain viewport-anchored).
    <div
      data-diff-preview="true"
      style={diffPreviewFloorStyle()}
      className="pointer-events-auto absolute inset-x-0 bottom-0 z-40 mx-auto max-w-[var(--sl-diff-preview-max-width)] rounded-t-xl border border-b-0 border-border bg-surface floating-shadow @min-[36rem]:inset-x-[var(--sl-diff-preview-narrow-margin)] @min-[36rem]:bottom-[var(--sl-diff-preview-floor-lift)] @min-[52rem]:left-[var(--sl-diff-preview-left-clearance)] @min-[52rem]:right-[var(--sl-diff-preview-right-clearance)] @min-[52rem]:bottom-0"
    >
      <header className="flex items-center justify-between gap-2 border-b border-border/60 px-space-lg py-space-sm">
        <div className="flex min-w-0 items-center gap-1.5">
          <Icon name="compare" size={15} className="shrink-0 text-accent" />
          <span className="font-title-md text-title-md text-text-primary">AI 改动方案预览</span>
          {props.scopeLabel === undefined || props.scopeLabel.trim() === '' ? null : (
            <span className="rounded-full bg-accent-soft px-2 py-0.5 font-label-sm text-label-sm text-accent-ink">
              {props.scopeLabel}
            </span>
          )}
        </div>
        <span className="shrink-0 font-mono-sm text-mono-sm text-text-muted">
          {nothing ? '没有改动' : `${String(total)} 项改动`}
        </span>
      </header>

      <div className="max-h-[300px] space-y-space-sm overflow-y-auto px-space-lg py-space-sm">
        {summary === '' ? null : (
          <p
            data-diff-summary="true"
            className="rounded-lg bg-surface-sunken px-2.5 py-2 font-body-sm leading-relaxed text-body-sm text-text-primary"
          >
            {summary}
          </p>
        )}

        {nothing ? (
          <p className="font-body-sm text-body-sm text-text-muted">这次没有改动内容。</p>
        ) : (
          <>
            <div className="flex flex-wrap gap-1.5" data-diff-counts="true">
              {counts.addedNodes > 0 ? (
                <CountPill tone="added" text={`新增 ${String(counts.addedNodes)} 个节点`} />
              ) : null}
              {counts.modifiedNodes > 0 ? (
                <CountPill tone="modified" text={`修改 ${String(counts.modifiedNodes)} 个节点`} />
              ) : null}
              {counts.removedNodes > 0 ? (
                <CountPill tone="removed" text={`移除 ${String(counts.removedNodes)} 个节点`} />
              ) : null}
              {counts.addedEdges > 0 ? (
                <CountPill tone="added" text={`新增 ${String(counts.addedEdges)} 条连线`} />
              ) : null}
              {counts.modifiedEdges > 0 ? (
                <CountPill tone="modified" text={`修改 ${String(counts.modifiedEdges)} 条连线`} />
              ) : null}
              {counts.removedEdges > 0 ? (
                <CountPill tone="removed" text={`移除 ${String(counts.removedEdges)} 条连线`} />
              ) : null}
              {blackboardChanged ? (
                <span
                  data-diff-count="blackboard"
                  className="inline-flex items-center rounded-full bg-warning-soft px-2 py-0.5 font-label-sm text-label-sm text-warning-ink"
                >
                  更新共享设定（参数/素材）
                </span>
              ) : null}
            </div>

            <ul className="space-y-1" data-diff-items="true">
              {items.map((item) => (
                <DiffItemRow key={item.id} item={item} />
              ))}
            </ul>
          </>
        )}

        {issues.length === 0 ? null : (
          <div
            data-diff-issues="true"
            className="space-y-1 rounded-lg border border-warning/30 bg-warning-soft/40 px-2.5 py-1.5"
          >
            <div className="font-label-sm text-label-sm text-warning-ink">校验问题</div>
            {issues.map((issue, index) => (
              <p
                key={`${String(index)}-${issue}`}
                className="font-body-sm leading-snug text-body-sm text-warning-ink"
              >
                · {issue}
              </p>
            ))}
          </div>
        )}

        {conflicts.length === 0 ? null : (
          <div
            data-diff-conflicts="true"
            className="space-y-1 rounded-lg border border-danger/30 bg-danger-soft/40 px-2.5 py-1.5"
          >
            <div className="font-label-sm text-label-sm text-danger-ink">冲突提示</div>
            {conflicts.map((conflict, index) => (
              <p
                key={`${String(index)}-${conflict}`}
                className="font-body-sm leading-snug text-body-sm text-danger-ink"
              >
                · {conflict}
              </p>
            ))}
          </div>
        )}

        {detail.diagnostics.length === 0 ? null : (
          <div
            data-diff-diagnostics="true"
            className="space-y-1 rounded-lg border border-danger/30 bg-danger-soft/30 px-2.5 py-1.5"
          >
            <div className="font-label-sm text-label-sm text-danger-ink">应用后诊断</div>
            {detail.diagnostics.map((diagnostic, index) => (
              <p
                key={`${String(index)}-${diagnostic.message}`}
                data-diagnostic-state={diagnostic.state}
                className={`font-body-sm leading-snug text-body-sm ${
                  diagnostic.state === 'valid'
                    ? 'text-success-ink'
                    : diagnostic.state === 'warning'
                      ? 'text-warning-ink'
                      : 'text-danger-ink'
                }`}
              >
                · {diagnostic.message}
              </p>
            ))}
          </div>
        )}

        {props.error === null ? null : (
          <p className="rounded-lg bg-danger-soft/50 px-2.5 py-1.5 font-body-sm text-body-sm text-danger-ink">
            {props.error}
          </p>
        )}
      </div>

      <footer className="flex items-center justify-between gap-2 border-t border-border/60 px-space-lg py-space-sm">
        <div className="flex flex-wrap items-center gap-2">
          {props.onOpenConversation === undefined ? null : (
            <button
              type="button"
              onClick={props.onOpenConversation}
              className="h-7 rounded-lg border border-border bg-surface-raised px-2.5 font-label-md text-label-md text-text-primary hover:bg-surface-sunken"
            >
              回到对话继续调
            </button>
          )}
          <button
            type="button"
            onClick={props.onDiscard}
            disabled={props.busy}
            className="h-7 rounded-lg border border-border bg-surface-raised px-2.5 font-label-md text-label-md text-text-primary hover:bg-surface-sunken disabled:opacity-40"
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

function DiffItemRow(props: { item: DiffDetailItem }) {
  const tone = toneTextClass(props.item.tone);
  return (
    <li className="flex items-start gap-1.5" data-diff-item-tone={props.item.tone}>
      <Icon name={toneIcon(props.item.tone)} size={14} className={`mt-0.5 shrink-0 ${tone}`} />
      <span className={`min-w-0 break-words font-body-sm leading-snug text-body-sm ${tone}`}>
        {props.item.text}
      </span>
    </li>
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
