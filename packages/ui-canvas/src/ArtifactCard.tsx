import { Handle, Position } from '@xyflow/react';
import type { NodeProps } from '@xyflow/react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ApprovalDecision, DataTypeSpec, MediaKind } from '@secondloop/core';
import { checkpointScope, useDecisionKeys } from './approval-key.js';
import {
  artifactPreviewView,
  isManualArtifact,
  isPreviewLoading,
  withRetryParam,
} from './artifact-preview.js';
import type { ArtifactPreviewView } from './artifact-preview.js';
import { describeSkipReason } from './run-state.js';
import { useCanvasRuntime } from './canvas-context.js';
import type { ArtifactFlowData, ArtifactFlowNode } from './graph-to-flow.js';
import type { CanvasActions } from './canvas-context.js';
import { MEDIA_LABEL, MEDIA_OPTIONS } from './node-creation.js';
import { describeRunError } from './error-text.js';

/**
 * An artifact, drawn as a card whose body *is* the artifact.
 *
 * Two things the design fixes and this component must not drift from:
 *
 * 1. The card is the *white* half of the bipartite pair — a plain surface with a hairline
 *    border and a 4px radius, against the step card's grey badge shape with an 8px radius.
 *    That contrast is the whole visual grammar of "data versus work".
 * 2. The role label in the head is Chinese and carries no English technical shorthand. The
 *    format and the provenance ("cache hit", "hand-edited") sit below the body, where they
 *    read as annotations on the content rather than as status of the node.
 */

function statusOf(state: string): 'idle' | 'busy' | 'waiting' | 'ok' | 'bad' {
  switch (state) {
    case 'running':
      return 'busy';
    case 'waiting_approval':
      return 'waiting';
    case 'succeeded':
      return 'ok';
    case 'failed':
    case 'aborted':
      return 'bad';
    default:
      return 'idle';
  }
}

/** Status dot, as the design draws it: one dot, four meanings, never a word. */
const DOT_CLASS: Record<ReturnType<typeof statusOf>, string> = {
  idle: 'bg-text-muted',
  busy: 'bg-accent animate-pulse',
  waiting: 'bg-warning animate-pulse',
  ok: 'bg-success',
  bad: 'bg-danger',
};

export function ArtifactCard(props: NodeProps<ArtifactFlowNode>) {
  const { id, data } = props;
  const runtime = useCanvasRuntime();
  const { runId, lod, runtimes, previews, previewErrors, onLoadPreview } = runtime;
  const node = runtimes[id];
  const preview = previews[id];
  const [editingType, setEditingType] = useState(false);

  const state = node?.state ?? 'queued';
  const status = statusOf(state);
  const attempt = node?.attempt ?? 0;
  /*
   * A *branch loser* is folded away, as the design draws it: a muted card whose header
   * still names it ("方案 B · 已剪枝") and whose one action is "展开找回".
   *
   * Only a rejected candidate folds. The other two skip reasons must not: `not_reachable`
   * means "outside this run's scope" (a single-node re-run leaves every other card there),
   * and `stale` means "upstream changed, not recomputed". Folding either of those hid a
   * card that still stands for a real artifact — a deliverable vanished from the canvas
   * because someone re-ran one step. They keep the inline note instead.
   *
   * The loser is folded rather than deleted because of the operator's own question after a
   * `branch_select`: "where did the option I did not pick go?". Deleting it made the graph
   * look like the branch never existed.
   */
  // A rejected branch candidate keeps its artifact — it had to exist for the operator to
  // compare — so unlike a pruned node it is not `skipped`. It still has to fold away, or
  // the canvas keeps showing two "live" covers when only one was chosen.
  const foldedReason =
    node?.branchOutcome === 'rejected' ||
    (state === 'skipped' &&
      (node?.skipReason === 'pruned' || node?.skipReason === 'branch_not_selected'));
  const [expandedPruned, setExpandedPruned] = useState(false);
  const keyFor = useDecisionKeys(checkpointScope(runId ?? '', id, attempt));

  // Only the media kinds whose body is worth fetching are fetched: a bundle's card shows
  // metadata, and asking the server for its bytes would be a large download to display a
  // file size the envelope already carries.
  const wantsPreview = data.media === 'markdown' || data.media === 'text' || data.media === 'json';
  const artifactId = node?.artifact?.artifactId;
  const requestedPreview = useRef<string | null>(null);
  useEffect(() => {
    requestedPreview.current = null;
  }, [runId]);
  useEffect(() => {
    if (!wantsPreview) return;
    if (artifactId === undefined) return;
    const key = `${runId ?? ''}:${artifactId}`;
    if (requestedPreview.current === key) return;
    if (preview !== undefined || previewErrors[id] !== undefined) return;
    requestedPreview.current = key;
    onLoadPreview(id);
  }, [wantsPreview, artifactId, preview, previewErrors, id, onLoadPreview, runId]);

  const view = useMemo(
    () =>
      artifactPreviewView({
        media: data.media,
        sizeBytes: node?.artifact?.sizeBytes ?? 0,
        ...(node?.artifactUrl === undefined ? {} : { artifactUrl: node.artifactUrl }),
        ...(node?.artifact?.summary === undefined ? {} : { summary: node.artifact.summary }),
        preview: preview ?? null,
        previewError: previewErrors[id] ?? null,
        loading: isPreviewLoading({
          wantsPreview,
          hasArtifact: node?.artifact !== undefined,
          preview,
          previewError: previewErrors[id],
        }),
        textLines: lod === 'detail' ? 12 : lod === 'standard' ? 5 : 2,
      }),
    [data.media, node?.artifact, node?.artifactUrl, preview, previewErrors, id, wantsPreview, lod],
  );

  const decide = useCallback(
    (decision: ApprovalDecision, selectedBranchNodeId?: string, revision?: string) => {
      runtime.onDecision(id, decision, {
        idempotencyKey: keyFor(decision, selectedBranchNodeId),
        ...(selectedBranchNodeId === undefined ? {} : { selectedBranchNodeId }),
        ...(revision === undefined || revision.trim().length === 0
          ? {}
          : { revisionInstruction: revision.trim() }),
      });
    },
    [id, keyFor, runtime],
  );

  const applyType = useCallback(
    (patch: Partial<DataTypeSpec>) => {
      const next: DataTypeSpec = {
        media: data.media,
        cardinality: data.cardinality,
        ...(data.semanticTag === undefined ? {} : { semanticTag: data.semanticTag }),
        ...(data.requiredFields === undefined ? {} : { requiredFields: data.requiredFields }),
        ...patch,
      };
      runtime.onEditArtifactType(id, next);
      setEditingType(false);
    },
    [data, id, runtime],
  );

  const role = data.entry
    ? '入口'
    : data.deliverable
      ? '交付物'
      : data.requiresApproval
        ? '待拍板'
        : null;
  const isWaiting = node?.awaitingApproval === true || state === 'waiting_approval';
  const manual = isManualArtifact(node?.artifact);

  /*
   * The border carries the run state, and only one thing at a time: a card that is both
   * failed and type-incompatible must not paint two outlines. State wins, because it is what
   * the operator can act on right now; the type problem is already drawn on the edge.
   */
  const borderClass =
    status === 'bad'
      ? 'border-danger'
      : status === 'waiting'
        ? 'border-2 border-warning ring-2 ring-warning/15'
        : status === 'busy'
          ? 'border-2 border-accent ring-2 ring-accent/15'
          : data.typeState === 'incompatible'
            ? 'border-danger'
            : data.typeState === 'warning'
              ? 'border-warning'
              : 'border-border';

  if (foldedReason && !expandedPruned) {
    return (
      <article
        className="relative w-[200px] rounded-lg border border-dashed border-text-muted bg-surface-sunken/60 opacity-70"
        data-node-id={id}
        data-node-kind="artifact"
        data-lod={lod}
        data-pruned="true"
        aria-label={`${data.label} — 已剪枝`}
      >
        <Handle
          type="target"
          position={Position.Left}
          className="!h-3 !w-3 !rounded-full !border-2 !border-outline !bg-surface"
        />
        <Handle
          type="source"
          position={Position.Right}
          className="!h-3 !w-3 !rounded-full !border-2 !border-outline !bg-surface"
        />
        <div className="flex items-center justify-between gap-space-sm p-space-sm">
          <div className="min-w-0">
            <div className="truncate font-title-md text-title-md text-text-secondary" title={data.label}>
              {data.label} · 已剪枝
            </div>
            <div className="truncate font-body-sm text-body-sm text-text-muted">
              {node?.skipReason === undefined ? '已剪枝 · 落选分支' : describeSkipReason(node.skipReason)}
            </div>
          </div>
          <button
            type="button"
            className="nodrag nopan h-6 shrink-0 rounded border border-border bg-surface px-2 font-label-sm text-label-sm text-text-primary hover:bg-surface-sunken"
            onClick={() => setExpandedPruned(true)}
          >
            展开找回
          </button>
        </div>
      </article>
    );
  }

  return (
    <article
      className={[
        'relative w-[200px] rounded-lg border bg-card-artifact floating-shadow',
        borderClass,
        data.ghost ? 'border-dashed opacity-40' : '',
      ]
        .filter((name) => name.length > 0)
        .join(' ')}
      data-node-id={id}
      data-node-kind="artifact"
      data-lod={lod}
      data-type-state={data.typeState}
      aria-label={`${data.label} — ${MEDIA_LABEL[data.media]}`}
    >
      <Handle
        type="target"
        position={Position.Left}
        className="!h-3 !w-3 !rounded-full !border-2 !border-success !bg-surface"
      />
      <Handle
        type="source"
        position={Position.Right}
        className="!h-3 !w-3 !rounded-full !border-2 !border-success !bg-surface"
      />

      <header className="flex h-8 items-center justify-between gap-1 rounded-t-lg border-b border-border/60 bg-surface-sunken/40 px-space-sm">
        <div className="flex min-w-0 items-center gap-1.5">
          <span className={`h-2 w-2 shrink-0 rounded-full ${DOT_CLASS[status]}`} aria-hidden="true" />
          <span className="line-clamp-2 break-words font-title-md text-title-md text-text-primary" title={data.label}>
            {data.label}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {data.typeState === 'warning' || data.typeState === 'incompatible' ? (
            <button
              type="button"
              className="nodrag nopan flex h-5 items-center gap-0.5 rounded border border-warning/50 bg-warning/10 px-1 font-label-sm text-label-sm text-warning"
              title={data.typeState === 'incompatible' ? '类型不匹配' : '字段需核对'}
              onClick={() => runtime.onOpenEdgeWarning?.(id)}
            >
              <svg viewBox="0 -960 960 960" width={11} height={11} aria-hidden="true" className="fill-current">
                <path d="M480-280q17 0 28.5-11.5T520-320q0-17-11.5-28.5T480-360q-17 0-28.5 11.5T440-320q0 17 11.5 28.5T480-280Zm-40-160h80v-240h-80v240Zm40 360q-83 0-156-31.5T197-197q-54-54-85.5-127T80-480q0-83 31.5-156T197-763q54-54 127-85.5T480-880q83 0 156 31.5T763-763q54 54 85.5 127T880-480q0 83-31.5 156T763-197q-54 54-127 85.5T480-80Zm0-80q134 0 227-93t93-227q0-134-93-227t-227-93q-134 0-227 93t-93 227q0 134 93 227t227 93Zm0-320Z" />
              </svg>
              <span>{data.typeState === 'incompatible' ? '不匹配' : '告警'}</span>
            </button>
          ) : null}
          {role === null ? null : (
            <span className="rounded bg-accent-soft px-1.5 py-0.5 font-mono-sm text-mono-sm text-accent-ink">
              {role}
            </span>
          )}
        </div>
      </header>

      <div className="flex flex-wrap items-center gap-1 px-space-sm pt-space-sm">
        <button
          type="button"
          className="nodrag nopan cursor-pointer text-body-sm font-body-sm text-text-secondary hover:text-accent"
          onClick={() => setEditingType((open) => !open)}
          title="修改产物类型（写时派生）"
        >
          {MEDIA_LABEL[data.media]}
          {data.cardinality === 'list' ? ' · 多份' : ''}
        </button>
        {editingType ? (
          <span className="nodrag nopan flex items-center gap-1">
            <select
              aria-label="产物格式"
              className="h-6 rounded border border-border bg-surface-raised px-1 text-label-sm"
              value={data.media}
              onChange={(event) => applyType({ media: event.target.value as MediaKind })}
            >
              {MEDIA_OPTIONS.map((media) => (
                <option key={media} value={media}>
                  {MEDIA_LABEL[media]}
                </option>
              ))}
            </select>
            <select
              aria-label="产物数量"
              className="h-6 rounded border border-border bg-surface-raised px-1 text-label-sm"
              value={data.cardinality}
              onChange={(event) =>
                applyType({ cardinality: event.target.value as DataTypeSpec['cardinality'] })
              }
            >
              <option value="single">单份</option>
              <option value="list">多份</option>
            </select>
          </span>
        ) : null}
      </div>

      <div className="space-y-space-sm p-space-sm">
        {data.entry ? (
          <SourceInputField id={id} data={data} runtime={runtime} />
        ) : (
          <ArtifactBody view={view} label={data.label} onRetry={() => onLoadPreview(id)} />
        )}

        {isWaiting ? (
          <div className="nodrag nopan space-y-1.5">
            {node?.branchCandidates !== undefined && node.branchCandidates.length > 0 ? (
              <div className="flex flex-wrap gap-1">
                {node.branchCandidates.map((candidate) => (
                  <button
                    key={candidate}
                    type="button"
                    className="h-6 flex-1 rounded border border-border bg-surface-raised text-label-sm text-text-primary hover:bg-surface-sunken"
                    onClick={() => decide('branch_select', candidate)}
                  >
                    选此方案
                  </button>
                ))}
              </div>
            ) : null}
            <div className="grid grid-cols-2 gap-1">
              <button
                type="button"
                className="h-6 rounded bg-accent-solid text-label-sm text-white hover:bg-accent-solid-hover"
                onClick={() => decide('approve')}
              >
                采纳放行
              </button>
              <button
                type="button"
                className="h-6 rounded border border-border bg-surface-raised text-label-sm text-text-primary hover:bg-surface-sunken"
                onClick={() => runtime.onOpenReview(id)}
              >
                全屏审校
              </button>
              <button
                type="button"
                className="h-6 rounded border border-border bg-surface-raised text-label-sm text-text-primary hover:bg-surface-sunken"
                onClick={() => decide('reject', undefined, '请重做这一版')}
              >
                驳回重跑
              </button>
              <button
                type="button"
                className="h-6 rounded border border-border bg-surface-raised text-label-sm text-text-primary hover:bg-surface-sunken disabled:opacity-40"
                disabled={view.downloadUrl === undefined}
                onClick={() => {
                  if (view.downloadUrl !== undefined) globalThis.open(view.downloadUrl, '_blank');
                }}
              >
                下载
              </button>
            </div>
          </div>
        ) : null}

        {!isWaiting && status === 'ok' ? (
          <div className="nodrag nopan">
            <button
              type="button"
              className="h-6 w-full rounded border border-border bg-surface-raised text-label-sm text-text-primary hover:bg-surface-sunken"
              onClick={() => runtime.onOpenReview(id)}
            >
              审校
            </button>
          </div>
        ) : null}

        {status === 'bad' && node?.error !== undefined ? (
          <div className="rounded bg-danger-soft/60 px-1.5 py-1 font-body-sm text-body-sm leading-snug text-danger">
            {describeRunError(node.error)}
          </div>
        ) : null}

        {status === 'bad' ? (
          <button
            type="button"
            className="nodrag nopan flex h-6 w-full items-center justify-center gap-1 rounded bg-danger text-label-sm text-white hover:opacity-90"
            onClick={() => runtime.onRerun(id, 'single')}
          >
            重试
          </button>
        ) : null}

        {foldedReason ? (
          <div className="nodrag nopan rounded border border-dashed border-text-muted px-1.5 py-1 font-body-sm text-body-sm text-text-muted">
            <div className="flex items-center justify-between gap-1">
              <span>已剪枝{node?.skipReason === undefined ? '' : `：${describeSkipReason(node.skipReason)}`}</span>
              <button
                type="button"
                className="shrink-0 rounded border border-border bg-surface px-1.5 py-0.5 font-label-sm text-label-sm text-text-primary hover:bg-surface-sunken"
                onClick={() => setExpandedPruned(false)}
              >
                收起
              </button>
            </div>
          </div>
        ) : null}

        {manual ? (
          <div className="flex items-center justify-end">
            <span className="rounded bg-accent-soft px-1.5 py-0.5 font-label-sm text-label-sm text-accent-ink">
              手动改稿
            </span>
          </div>
        ) : view.fromCache ? (
          <div className="flex items-center justify-end">
            <span className="rounded border border-dashed border-text-muted px-1.5 py-0.5 font-label-sm text-label-sm text-text-secondary">
              缓存命中
            </span>
          </div>
        ) : null}
      </div>
    </article>
  );
}

/**
 * The body of a card, per media kind.
 *
 * Every branch is a *reading* of the artifact, not a placeholder: markdown renders its text,
 * JSON shows its keys, an image is the image, a video is its first frame with a play badge,
 * audio is a player, and a PDF is an attachment row with its size. The design draws each of
 * these, so an unrendered kind would be a visible gap rather than a graceful degradation.
 */
function ArtifactBody(props: {
  view: ArtifactPreviewView;
  label: string;
  onRetry(): void;
}) {
  const { view, label, onRetry } = props;

  if (view.loading) {
    return (
      <div className="flex h-10 items-center justify-center rounded-lg border border-border/60 bg-surface-sunken/70 font-body-sm text-body-sm text-text-secondary">
        读取中…
      </div>
    );
  }

  if (view.error !== undefined) {
    return (
      <div className="rounded-lg border border-danger/40 bg-danger-soft/50 px-2 py-1.5 font-body-sm text-body-sm leading-snug text-danger">
        <p>{describeRunError(view.error)}</p>
        <button
          type="button"
          className="nodrag nopan mt-1 h-6 rounded border border-danger/40 bg-surface px-2 font-label-sm text-label-sm text-danger hover:bg-danger-soft"
          onClick={onRetry}
        >
          重试
        </button>
      </div>
    );
  }

  switch (view.kind) {
    case 'image':
      return <ImageArtifactBody view={view} label={label} />;
    case 'video':
      return (
        <div className="relative aspect-video w-full overflow-hidden rounded-lg border border-border bg-surface-sunken">
          {view.mediaUrl === undefined ? null : (
            <video className="h-full w-full object-cover" src={view.mediaUrl} muted playsInline />
          )}
          <span className="absolute inset-0 flex items-center justify-center text-2xl text-white/80">
            ▶
          </span>
        </div>
      );
    case 'audio':
      return (
        <div className="rounded-lg border border-border bg-surface-sunken px-2 py-1.5">
          {view.mediaUrl === undefined ? null : (
            <audio className="w-full" src={view.mediaUrl} controls />
          )}
        </div>
      );
    case 'file':
      return (
        <div className="flex items-center gap-1.5 rounded-lg border border-border/60 bg-surface-sunken/60 px-2 py-1 font-label-sm text-label-sm text-text-primary">
          <span className="shrink-0 font-mono-sm text-mono-sm text-danger">PDF</span>
          <span className="truncate">{view.fileName ?? label}</span>
          <span className="shrink-0 text-text-secondary">{view.sizeLabel}</span>
        </div>
      );
    case 'json':
      return (
        <div className="space-y-0.5 rounded-lg border border-border/50 bg-surface-sunken/70 p-space-sm font-body-sm text-body-sm">
          {(view.jsonFields ?? []).map((field) => (
            <div key={field.key} className="flex gap-1">
              <span className="shrink-0 text-text-secondary">{field.key}：</span>
              <span className="truncate text-text-primary">{field.value}</span>
            </div>
          ))}
          {(view.lines ?? []).map((line, index) => (
            <p key={`${String(index)}-${line}`} className="truncate">
              {line}
            </p>
          ))}
        </div>
      );
    default:
      return (
        <div className="rounded-lg border border-border/60 bg-surface-sunken/40 p-space-sm font-body-sm leading-relaxed text-text-primary">
          {(view.lines ?? []).map((line, index) => (
            <p key={`${String(index)}-${line}`} className="truncate">
              {line}
            </p>
          ))}
        </div>
      );
  }
}

/**
 * An image that can say it failed.
 *
 * A signed storage URL can answer 404 or 500 long after the card first rendered (the row
 * behind it was replaced or deleted), and an `<img>` with no `onError` just stays broken.
 * The retry reuses the same URL plus a cache-busting parameter so the browser asks again.
 */
function ImageArtifactBody(props: { view: ArtifactPreviewView; label: string }) {
  const { view, label } = props;
  const [imageFailed, setImageFailed] = useState(false);
  const [retryNonce, setRetryNonce] = useState(0);

  useEffect(() => {
    setImageFailed(false);
    setRetryNonce(0);
  }, [view.imageUrl]);

  if (view.imageUrl === undefined) {
    return (
      <div className="aspect-[3/4] w-full overflow-hidden rounded-lg border border-border bg-surface-sunken" />
    );
  }

  if (imageFailed) {
    return (
      <div className="flex aspect-[3/4] w-full flex-col items-center justify-center gap-1.5 overflow-hidden rounded-lg border border-danger/40 bg-danger-soft/50 px-2 text-center">
        <p className="font-body-sm text-body-sm leading-snug text-danger">图片加载失败，请重试</p>
        <button
          type="button"
          className="nodrag nopan h-6 rounded border border-danger/40 bg-surface px-2 font-label-sm text-label-sm text-danger hover:bg-danger-soft"
          onClick={() => {
            setImageFailed(false);
            setRetryNonce((value) => value + 1);
          }}
        >
          重试
        </button>
      </div>
    );
  }

  return (
    <div className="aspect-[3/4] w-full overflow-hidden rounded-lg border border-border bg-surface-sunken">
      <img
        alt={label}
        className="h-full w-full object-cover"
        src={withRetryParam(view.imageUrl, retryNonce)}
        onError={() => setImageFailed(true)}
      />
    </div>
  );
}

/**
 * The value an entry artifact starts a run with.
 *
 * An entry is the one card whose content comes from the operator rather than from a step, so
 * it needs an editor of its own. Without it the entry held nothing, every downstream step
 * ran on an empty brief, and the model answered `{"error": "no topic"}` while the canvas
 * showed a perfectly wired graph.
 *
 * Editing is committed on blur and on Enter rather than on each keystroke: every commit is a
 * graph mutation with its own revision and undo entry, so per-keystroke writes would bury
 * the undo stack under one entry per character.
 */
function SourceInputField(props: {
  id: string;
  data: ArtifactFlowData;
  runtime: CanvasActions;
}) {
  const { id, data, runtime } = props;
  const stored = typeof data.sourceInput?.value === 'string' ? data.sourceInput.value : '';
  const [draft, setDraft] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  // The stored reference is a URI, so the card can only name the file. Showing it matters:
  // without it an operator who uploaded a file sees an empty textarea and uploads again.
  const attachedName =
    data.sourceInput?.assetUri === undefined
      ? undefined
      : (data.sourceInput.assetUri.split('/').pop() ?? data.sourceInput.assetUri);

  const commit = (next: string): void => {
    setDraft(null);
    if (next === stored) return;
    runtime.onEditSourceInput(id, { value: next });
  };

  return (
    <div
      className={`nodrag nopan rounded-lg border ${
        dragging ? 'border-accent bg-accent-soft/40' : 'border-border/60 bg-surface-sunken/50'
      } px-2 py-1.5`}
      onDragOver={(event) => {
        event.preventDefault();
        setDragging(true);
      }}
      onDragLeave={() => setDragging(false)}
      onDrop={(event) => {
        event.preventDefault();
        setDragging(false);
        const file = event.dataTransfer.files[0];
        if (file === undefined) return;
        // A file entry is stored as an asset reference; the bytes go through the signed
        // upload target first, exactly like a replaced artifact.
        void runtime.onUploadSourceAsset?.(id, file);
      }}
      data-source-input="true"
    >
      <textarea
        className="h-14 w-full resize-none bg-transparent font-body-sm text-body-sm leading-snug text-text-primary outline-none placeholder:text-text-muted"
        placeholder="写一句话，或把文件拖进来"
        value={draft ?? stored}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={(event) => commit(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && !event.shiftKey) {
            event.preventDefault();
            commit(event.currentTarget.value);
          }
          if (event.key === 'Escape') setDraft(null);
        }}
      />

      <div className="mt-1 flex items-center justify-between gap-1 border-t border-border/40 pt-1">
        <span className="truncate font-label-sm text-label-sm text-text-muted">
          {attachedName === undefined ? '拖拽或点击上传参考文件' : attachedName}
        </span>
        <input
          ref={fileInput}
          type="file"
          className="hidden"
          onChange={(event) => {
            const file = event.target.files?.[0];
            if (file !== undefined) void runtime.onUploadSourceAsset?.(id, file);
            event.target.value = '';
          }}
        />
        <button
          type="button"
          onClick={() => fileInput.current?.click()}
          className="nodrag nopan flex h-5 shrink-0 items-center gap-1 rounded border border-border bg-surface px-1.5 font-label-sm text-label-sm text-text-secondary hover:bg-surface-sunken"
        >
          <svg viewBox="0 -960 960 960" width={12} height={12} aria-hidden="true" className="fill-current">
            <path d="M440-200h80v-167l64 64 56-57-160-160-160 160 57 57 63-64v167ZM240-80q-33 0-56.5-23.5T160-160v-640q0-33 23.5-56.5T240-880h320l240 240v480q0 33-23.5 56.5T720-80H240Zm280-520v-200H240v640h480v-440H520ZM240-800v200-200 640-640Z" />
          </svg>
          <span>上传</span>
        </button>
      </div>
    </div>
  );
}
