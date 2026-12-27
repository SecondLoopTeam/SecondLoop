import { Handle, Position } from '@xyflow/react';
import type { NodeProps } from '@xyflow/react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { MouseEvent as ReactMouseEvent } from 'react';
import type { ApprovalDecision, ArtifactNode, DataTypeSpec, GraphIR, MediaKind } from '@secondloop/core';
import { sourceInputAttachments } from '@secondloop/core';
import { checkpointScope, useDecisionKeys } from './approval-key.js';
import {
  artifactPreviewView,
  isManualArtifact,
  isPreviewLoading,
  withRetryParam,
} from './artifact-preview.js';
import type { ArtifactPreviewView, PreviewDensity } from './artifact-preview.js';
import { describeSkipReason } from './run-state.js';
import { useCanvasRuntime } from './canvas-context.js';
import type { ArtifactFlowData, ArtifactFlowNode } from './graph-to-flow.js';
import type { NodeRuntime } from './run-state.js';
import type { LodTier } from './lod.js';
import type { CanvasActions } from './canvas-context.js';
import { MEDIA_LABEL, MEDIA_OPTIONS } from './node-creation.js';
import { describeRunError, errorLooksLikeModelConfig } from './error-text.js';
import { fieldGapMessage } from './field-focus-copy.js';
import { stopControlClick } from './card-events.js';
import { ArtifactPreview } from './ArtifactPreview.js';
import { CardToolbar } from './card-toolbar.js';
import type { CardToolbarAction } from './card-toolbar.js';
import type { CardMoreMenuItem } from './card-more-menu.js';
import { CardIcon } from './icons.js';
import { NODE_ANCHOR_Y } from './node-size.js';
import type { CardIconName } from './icons.js';
import { ConcurrencyBadge, useNodeConcurrencyBadge } from './ConcurrencyOverlay.js';

/**
 * The clamp class per preview height. Literal class names, because Tailwind only emits the
 * utilities it can see in the source — a template like `line-clamp-${n}` produces nothing.
 */
const TEXT_CLAMP: Record<number, string> = {
  2: 'line-clamp-2',
  3: 'line-clamp-3',
  4: 'line-clamp-4',
  6: 'line-clamp-6',
};

/**
 * How much text the preview request keeps. The card lets `ArtifactPreview` clamp the rendered
 * body with CSS, so a head that was already cut to the clamp could never report that it
 * overflowed.
 */
const PREVIEW_TEXT_LINES = 12;

/** Overview zoom draws the compact body so a bird's-eye canvas stays one card tall. */
const OVERVIEW_TEXT_LINES = 3;

/**
 * How the card's format chip names each kind: what the artifact *reads like*, not the
 * internal media kind. Markdown keeps its own name so it is never confused with plain text
 * («文本»), matching Issue #67 §2.1.
 */
const FORMAT_LABEL: Record<MediaKind, string> = {
  markdown: 'Markdown',
  text: '文本',
  json: 'JSON',
  image: '图片',
  audio: '音频',
  video: '视频',
  bundle: '文件包',
};

/** The counting unit a real multi-item media list reads in: 「N 张」「N 段」「N 份」. */
const MEDIA_COUNT_UNIT: Partial<Record<MediaKind, string>> = {
  image: '张',
  video: '段',
  audio: '段',
  bundle: '份',
};

/** The generic word for a media list whose count is not known yet (nothing produced). */
const MEDIA_MULTI_WORD: Partial<Record<MediaKind, string>> = {
  image: '多张',
  video: '多段',
  audio: '多段',
  bundle: '多份',
};

/**
 * What a list artifact's footer/badge adds after its media name.
 *
 * Structured and text collections are always a 「列表」: their item count is carried by the
 * corner `×N` badge, so the label must not repeat a runtime total (which is what made a
 * single-file artifact read as 「多份」). Media and file collections name the true count
 * instead — nothing produced yet says 「多张/多段/多份」, exactly one file says nothing (just
 * the media name), and two or more spell out the real number.
 */
function listSuffix(media: MediaKind, count: number): string | null {
  if (media === 'json' || media === 'text' || media === 'markdown') return '列表';
  const unit = MEDIA_COUNT_UNIT[media];
  const multi = MEDIA_MULTI_WORD[media];
  if (unit === undefined || multi === undefined) return null;
  if (count === 0) return multi;
  if (count === 1) return null;
  return `${count} ${unit}`;
}

/** The 「单份 / ?」second option in the type switcher, worded for the current media. */
function listOptionLabel(media: MediaKind): string {
  if (media === 'json' || media === 'text' || media === 'markdown') return '列表';
  return MEDIA_MULTI_WORD[media] ?? '多份';
}

/**
 * How many media files the artifact really produced.
 *
 * A declared `list` cardinality is not a count: a card can hold one file today (a partial
 * run) or twenty. Read the run view's per-file collections first (`items`, then
 * `mediaUrls`), fall back to “one exists” when only the single-file carrier is present, and
 * 0 while nothing has been produced.
 */
function artifactMediaCount(node: NodeRuntime | undefined): number {
  if (node === undefined) return 0;
  const itemsCount = node.items?.length ?? 0;
  if (itemsCount > 0) return itemsCount;
  const mediaUrlsCount = node.mediaUrls?.length ?? 0;
  if (mediaUrlsCount > 0) return mediaUrlsCount;
  return node.artifact !== undefined || node.artifactUrl !== undefined ? 1 : 0;
}

/**
 * Whether a click target sits inside a link.
 *
 * A markdown anchor navigates on its own; the card wrapper must not also select the node or
 * open the full-screen review from the same click.
 */
function isLinkClick(target: EventTarget | null): boolean {
  return (
    typeof Element !== 'undefined' && target instanceof Element && target.closest('a') !== null
  );
}

/** The card's own click rule: links are left to the anchor, controls stop the bubble. */
function handleCardClick(event: ReactMouseEvent<HTMLElement>): void {
  if (isLinkClick(event.target)) {
    event.stopPropagation();
    return;
  }
  stopControlClick(event);
}

/**
 * An artifact, drawn as a card whose body *is* the artifact.
 *
 * Two things the design fixes and this component must not drift from:
 *
 * 1. The card is the *white* half of the bipartite pair — a plain sheet with a hairline
 *    border and a sharp 6px radius plus a 2px role-coloured top edge, against the step
 *    card's soft 24/20px blue capsule. That contrast is the whole visual grammar of
 *    "data versus work".
 * 2. The role label is Chinese, and only a *special* role gets one. A middle artifact of a
 *    pipeline is just an artifact; stamping every card with a role badge turned the canvas
 *    into a wall of pills that all said nothing.
 *
 * The body is a reading of the artifact — three wrapped lines of prose, three JSON keys, a
 * 16:10 frame — never a one-line truncation: a truncated Chinese sentence tells the
 * operator nothing about whether the step produced what they asked for.
 */

/**
 * The runtime the canvas hands a card, widened with the artifact-replacement handler.
 *
 * `onReplaceArtifact` is wired by the shell (it already backs the detail drawer's 替换文件)
 * and is part of the shared `CanvasActions` surface, so it is read off the runtime directly.
 */
type ArtifactRuntime = CanvasActions;

/**
 * Image artifact ids that share `id`'s producing step, plus any checkpoint candidates the
 * run view lists for it, deduped and including `id` itself.
 *
 * NOTE (P2-16): `apps/web-ui/src/lib/branchGroups.ts` derives the same producer-based
 * grouping for the shell's own comparison surface. That copy lives outside this package's
 * write boundary, so it cannot be folded in here; this named function removes the inline
 * duplicate that used to sit in the component and keeps one canvas-side definition of the
 * rule (producer siblings + checkpoint candidates, deduped by id).
 */
function imageCandidateIdsFor(
  graph: GraphIR | undefined,
  id: string,
  media: MediaKind,
  branchCandidates: readonly string[] | undefined,
): string[] {
  if (media !== 'image') return [];
  const ids = new Set<string>([id]);
  const producerId = graph?.edges.find(
    (edge) => edge.direction === 'step_to_artifact' && edge.target === id,
  )?.source;
  if (graph !== undefined && producerId !== undefined) {
    const imageArtifactIds = new Set(
      graph.nodes
        .filter(
          (candidate) =>
            candidate.nodeType === 'artifact' && candidate.dataType.media === 'image',
        )
        .map((candidate) => candidate.id),
    );
    for (const edge of graph.edges) {
      if (
        edge.direction === 'step_to_artifact' &&
        edge.source === producerId &&
        imageArtifactIds.has(edge.target)
      ) {
        ids.add(edge.target);
      }
    }
  }
  for (const candidate of branchCandidates ?? []) ids.add(candidate);
  return [...ids];
}

type Status = 'idle' | 'busy' | 'waiting' | 'ok' | 'bad' | 'aborted';

function statusOf(state: string): Status {
  switch (state) {
    case 'running':
    case 'queued':
      return 'busy';
    case 'waiting_approval':
      return 'waiting';
    case 'succeeded':
      return 'ok';
    case 'failed':
      return 'bad';
    case 'aborted':
      // An operator stop is not a failure. Mirrors StepCard (Issue #25 UX R1): the card takes
      // a gentle amber state, never the red "failed" box, so a deliberate abort does not
      // read as a crash.
      return 'aborted';
    default:
      return 'idle';
  }
}

export function ArtifactCard(props: NodeProps<ArtifactFlowNode>) {
  const { id, data, selected } = props;
  // While a connection is dragged from another card, this node reports how well it would
  // receive it. A valid/warning hint lights the input port; an incompatible one dims the
  // whole card, so a refusal is visible before the drop.
  const portHint = data.portHint;
  const receivesConnection = portHint === 'valid' || portHint === 'warning';
  const runtime = useCanvasRuntime();
  const {
    runId,
    lod,
    runtimes,
    previews,
    previewErrors,
    streams,
    onLoadPreview,
    highlight,
    graph,
  } = runtime;
  const node = runtimes[id];
  const stream = streams[id];
  const preview = previews[id];
  const [switchingType, setSwitchingType] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const replaceInput = useRef<HTMLInputElement>(null);
  const replaceArtifact = (runtime as ArtifactRuntime).onReplaceArtifact;
  // A frozen history snapshot is inspect-only: every inline control that would write the
  // draft is disabled here so a click cannot reach the (also no-op'd) mutation path.
  const readOnly = runtime.readOnly === true;
  const concurrency = useNodeConcurrencyBadge(
    id,
    graph,
    runtime.nodeItems,
    readOnly,
    runtime.plannedTotalsByNode,
  );
  const concurrencyBadge = data.ghost ? null : concurrency.badge;

  const state = node?.state ?? 'queued';
  const status = node === undefined ? 'idle' : statusOf(state);
  const attempt = node?.attempt ?? 0;
  const pruned = node?.state === 'skipped' || node?.branchOutcome === 'rejected';
  const diffBadge: 'added' | 'modified' | 'removed' | null = data.ghost
    ? 'removed'
    : highlight.addedNodes.some((candidate) => candidate.id === id)
      ? 'added'
      : highlight.modifiedNodeIds.includes(id)
        ? 'modified'
        : null;
  /*
   * A failed artifact often has no error of its own: the producing step is what failed,
   * and only the step node carries the message. Fall back to the graph's producing step so
   * the card can name it in plain Chinese instead of claiming the artifact mysteriously
   * failed.
   */
  const producerEdge = graph?.edges.find(
    (edge) => edge.direction === 'step_to_artifact' && edge.target === id,
  );
  const producerId = producerEdge?.source;
  const producerRuntime = producerId === undefined ? undefined : runtimes[producerId];
  const producerError = producerRuntime?.error;
  const rawError = node?.error ?? producerError;
  // A producer can fail without carrying an error string. The short entry still has to lead
  // to the producer so the operator can inspect why it failed.
  const upstreamFailure =
    node?.error === undefined &&
    producerId !== undefined &&
    (producerRuntime?.state === 'failed' || producerError !== undefined);
  const failureMessage =
    node?.error !== undefined ? describeRunError(node.error) : '这个产物没有生成成功';
  /*
   * A *branch loser* is folded away, as the design draws it: a muted capsule whose title
   * still names it ("备选视觉方案 B") and whose one action is "展开".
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
  const foldedReason =
    node?.branchOutcome === 'rejected' ||
    (state === 'skipped' &&
      (node?.skipReason === 'pruned' || node?.skipReason === 'branch_not_selected'));
  const [expandedPruned, setExpandedPruned] = useState(false);
  const keyFor = useDecisionKeys(checkpointScope(runId ?? '', id, attempt));
  /** The frozen-list id this list artifact is already stored under, if any (Issue #52 B). */
  const frozenListId = runtime.frozenListIds?.[id];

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
        ...(node?.downloadUrl === undefined ? {} : { downloadUrl: node.downloadUrl }),
        ...(node?.artifact?.summary === undefined ? {} : { summary: node.artifact.summary }),
        preview: preview ?? null,
        previewError: previewErrors[id] ?? null,
        loading: isPreviewLoading({
          wantsPreview,
          hasArtifact: node?.artifact !== undefined,
          preview,
          previewError: previewErrors[id],
        }),
        // A generous head, not the LOD's line count: the card clamps with CSS so it can
        // tell whether the text actually overflows (and only then fade its last line).
        textLines: lod === 'overview' ? OVERVIEW_TEXT_LINES : PREVIEW_TEXT_LINES,
        fromCache: stream?.fromCache === true || node?.fromCache === true,
      }),
    [
      data.media,
      node?.artifact,
      node?.artifactUrl,
      node?.downloadUrl,
      preview,
      previewErrors,
      id,
      wantsPreview,
      lod,
      stream?.fromCache,
      node?.fromCache,
    ],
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

  /*
   * The type switcher closes on an outside press or Escape. It is a popover rather than a
   * section of the card, so nothing else dismisses it — and a switcher left open over the
   * canvas would swallow the next click that was meant for the card underneath.
   */
  const switcherRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!switchingType) return;
    const onPointerDown = (event: PointerEvent): void => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      if (switcherRef.current?.contains(target) === true) return;
      // The floating bar's 切换类型 is the same switch but lives outside this subtree, so it
      // is recognised by its marker rather than by ancestry. The marker carries this card's
      // id: a trigger that belongs to a *different* card must fall through and close this
      // switcher, otherwise pressing card B's trigger would leave card A's popover open.
      const trigger = target.closest('[data-type-switcher-trigger]');
      if (trigger !== null && trigger.getAttribute('data-type-switcher-trigger') === id) return;
      setSwitchingType(false);
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') setSwitchingType(false);
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [switchingType, id]);

  // Overview zoom unmounts the footer and the floating bar, so a popover left open there
  // would be an orphan with nothing to anchor it. Reset the switch on crossing into it.
  useEffect(() => {
    if (lod === 'overview') {
      setSwitchingType(false);
      setMoreOpen(false);
    }
  }, [lod]);

  const applyType = useCallback(
    (patch: Partial<DataTypeSpec>) => {
      if (readOnly) return;
      /*
       * The flow data mirrors only media/cardinality, so rebuilding the type from `data`
       * silently dropped mediaConstraints and elementType on every switch. Read the real
       * ArtifactNode.dataType off the graph and merge the patch onto it, then drop the two
       * optional fields the new type can no longer honour: a different media cannot keep the
       * old frame/mime constraints, and a non-list cannot keep an element type. Keeping them
       * only when still applicable stops an incompatible dirty field from riding along.
       */
      const graphNode = graph?.nodes.find(
        (candidate): candidate is ArtifactNode =>
          candidate.id === id && candidate.nodeType === 'artifact',
      );
      const prev: DataTypeSpec =
        graphNode !== undefined
          ? graphNode.dataType
          : {
              media: data.media,
              cardinality: data.cardinality,
              ...(data.semanticTag === undefined ? {} : { semanticTag: data.semanticTag }),
              ...(data.requiredFields === undefined
                ? {}
                : { requiredFields: data.requiredFields }),
            };
      const next: DataTypeSpec = { ...prev, ...patch };
      if (next.media !== prev.media) delete next.mediaConstraints;
      if (next.cardinality !== 'list') delete next.elementType;
      runtime.onEditArtifactType(id, next);
      setSwitchingType(false);
    },
    [data, graph, id, runtime, readOnly],
  );

  const role = data.entry
    ? '入口'
    : data.deliverable
      ? '交付物'
      : data.requiresApproval
        ? '待确认'
        : null;
  const isWaiting = node?.awaitingApproval === true || state === 'waiting_approval';
  const manual = isManualArtifact(node?.artifact);
  /*
   * "对比/恢复 AI 原稿" only makes sense when there is an immutable AI original to fall
   * back to. A manual row can exist without one — a relay that was then hand-edited has no
   * AI row to compare against — so `manual` alone is not enough. `human_relay` is a
   * replacement, not an edit of a draft, and keeps its own badge instead.
   */
  const hasAiOriginal = node?.aiOriginalArtifactId !== undefined;
  const showCompareOriginal =
    manual &&
    hasAiOriginal &&
    (data.media === 'text' || data.media === 'markdown' || data.media === 'json');
  const showRestoreOriginal = manual && hasAiOriginal;
  /*
   * How many image options the producing step offers, so a multi-candidate card can offer a
   * side-by-side comparison. Two sources count as one group: the image artifacts that share
   * this card's producer step (its `step_to_artifact` siblings), and the branch candidates a
   * pending checkpoint lists. Duplicates are collapsed by id so a candidate that is already
   * a sibling is not counted twice.
   */
  const imageCandidateCount = useMemo(
    () => imageCandidateIdsFor(graph, id, data.media, node?.branchCandidates).length,
    [data.media, graph, id, node?.branchCandidates],
  );
  const showBranchCompare = data.media === 'image' && imageCandidateCount > 1;
  // A header badge row exists only for a special role or a type problem; when it is absent
  // the title is the first element and must not carry the gap the badge row would need.
  const showHeader = role !== null || data.typeState !== 'valid' || diffBadge !== null;

  /*
   * The border carries the run state, and only one thing at a time: a card that is both
   * failed and type-incompatible must not paint two outlines. Selection outranks state —
   * it is what the operator just did — and state outranks the type problem, which the edge
   * already draws in full.
   */
  const surface = selected
    ? 'border-2 border-accent ring-4 ring-accent/15'
    : isWaiting
      ? 'border border-warning ring-4 ring-warning/15'
      : status === 'aborted'
        ? 'border border-warning/50'
        : status === 'bad'
          ? 'border border-danger/50'
          : data.typeState === 'incompatible'
            ? 'border border-danger/60'
            : data.typeState === 'warning'
              ? 'border border-warning/60'
              : 'border border-border';

  /*
   * The 2px top edge names the card's role at a glance, the way a folder tab does. It sits
   * over the 1px frame so it never breaks the corner clip: a waiting decision takes amber,
   * a type mismatch red, an entry brand blue, a deliverable green, and a plain middle
   * artifact stays neutral. Selection still outranks it, because it is the live action.
   */
  const topAccent = selected
    ? ''
    : isWaiting || role === '待确认' || data.typeState === 'warning'
      ? 'border-t-2 border-t-warning'
      : status === 'aborted'
        ? 'border-t-2 border-t-warning'
        : status === 'bad'
          ? 'border-t-2 border-t-danger'
          : data.typeState === 'incompatible'
            ? 'border-t-2 border-t-danger'
            : role === '入口'
              ? 'border-t-2 border-t-accent'
              : role === '交付物'
                ? 'border-t-2 border-t-success'
                : 'border-t-2 border-t-border';

  if (foldedReason && !expandedPruned) {
    return (
      <div className="relative">
        <article
        className="slc-node--pruned group relative flex h-[44px] w-[276px] items-center rounded-[8px] border border-dashed border-border-step bg-surface-sunken/70 px-3"
        data-node-id={id}
        data-node-kind="artifact"
        data-lod={lod}
        data-pruned="true"
        aria-label={`${data.label} — 已跳过`}
        onClick={handleCardClick}
      >
        <div className="flex w-full items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-1.5">
            <CardIcon name="call_split" size={14} className="shrink-0 text-skip-ink" />
            <span
              className="truncate font-body-sm text-body-sm text-skip-ink"
              title={data.label}
            >
              {data.label}
            </span>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            {diffBadge === null ? null : (
              <span
                className={`inline-flex items-center rounded-[4px] border px-1.5 py-0.5 font-label-sm text-label-sm ${diffBadgeClass(diffBadge)}`}
              >
                {diffBadgeLabel(diffBadge)}
              </span>
            )}
            <span className="rounded-[4px] bg-skip-soft px-1.5 py-0.5 font-label-sm text-label-sm text-skip-ink">
              已跳过
            </span>
            <button
              type="button"
              className="nodrag nopan font-label-sm text-label-sm text-accent hover:underline"
              onClick={() => setExpandedPruned(true)}
            >
              展开
            </button>
          </div>
        </div>
        </article>
        <Handle
          type="target"
          position={Position.Left}
          style={{ top: NODE_ANCHOR_Y }}
          className="!h-2.5 !w-2.5 !border-2 !border-border-step !bg-surface"
        />
        <Handle
          type="source"
          position={Position.Right}
          style={{ top: NODE_ANCHOR_Y }}
          className="!h-2.5 !w-2.5 !border-2 !border-border-step !bg-surface"
        />
      </div>
    );
  }

  const canDownload = view.downloadUrl !== undefined;
  // 复制文案 is a prose action: a document, text or JSON card is what an operator copies out.
  const copyable = data.media === 'text' || data.media === 'markdown' || data.media === 'json';
  const floatingBarVisible =
    selected || moreOpen
      ? 'opacity-100'
      : 'opacity-0 pointer-events-none group-hover:opacity-100 group-hover:pointer-events-auto group-focus-within:opacity-100 group-focus-within:pointer-events-auto';
  const mediaCount = artifactMediaCount(node);
  const mediaBadge = mediaCornerBadge(data, mediaCount);
  const footerSuffix = data.cardinality === 'list' ? listSuffix(data.media, mediaCount) : null;

  const toolbarActions: CardToolbarAction[] = [];
  if (!data.entry) {
    toolbarActions.push({
      key: 'review',
      icon: 'open_in_full',
      label: readOnly ? '全屏查看' : '全屏审校',
      onClick: () => runtime.onOpenReview(id),
    });
  }
  if (copyable) {
    toolbarActions.push({
      key: 'copy',
      icon: 'description',
      label: '复制文案',
      onClick: () => runtime.onCopyArtifactText?.(id),
    });
  } else {
    toolbarActions.push({
      key: 'download',
      icon: 'download',
      label: '下载',
      disabled: !canDownload,
      onClick: () => openArtifactDownload(view.downloadUrl),
    });
  }
  const toolbarMoreItems: CardMoreMenuItem[] = [];
  if (copyable) {
    toolbarMoreItems.push({
      key: 'download',
      icon: 'download',
      label: '下载',
      disabled: !canDownload,
      onClick: () => openArtifactDownload(view.downloadUrl),
    });
  }
  if (data.media === 'image' && !readOnly) {
    toolbarMoreItems.push({
      key: 'replace-image',
      icon: 'upload_file',
      label: '替换本地图',
      onClick: () => replaceInput.current?.click(),
    });
  }
  if (showCompareOriginal) {
    toolbarMoreItems.push({
      key: 'compare-original',
      icon: 'swap_horiz',
      label: '对比 AI 原稿',
      onClick: () => runtime.onOpenCompareOriginal?.(id),
    });
  }
  if (showRestoreOriginal && !readOnly) {
    toolbarMoreItems.push({
      key: 'restore-original',
      icon: 'refresh',
      label: '恢复 AI 原稿',
      onClick: () => runtime.onRestoreOriginal?.(id),
    });
  }
  if (!readOnly) {
    if (data.cardinality === 'list' && runtime.onFreezeList !== undefined) {
      toolbarMoreItems.push({
        key: 'freeze-list',
        icon: 'data_object',
        label: frozenListId === undefined ? '冻结为测试数据' : '重新冻结为测试数据',
        disabled: runtime.runId === null,
        onClick: () => runtime.onFreezeList?.(id),
      });
    }
    if (status === 'bad' && errorLooksLikeModelConfig(rawError ?? '')) {
      toolbarMoreItems.push({
        key: 'open-settings',
        icon: 'tune',
        label: '去检查模型设置',
        disabled: runtime.onOpenSettings === undefined,
        onClick: () => runtime.onOpenSettings?.(),
      });
    }
    toolbarMoreItems.push({
      key: 'switch-type',
      icon: 'swap_horiz',
      label: '切换类型',
      triggerId: id,
      onClick: () => {
        setMoreOpen(false);
        setSwitchingType(true);
      },
    });
  }

  return (
    <div className="relative">
      <article
      className={[
        'group relative w-[276px] rounded-[6px] bg-card-artifact',
        surface,
        topAccent,
        pruned ? 'slc-node--pruned' : '',
        data.ghost ? 'slc-node--ghost' : '',
        portHint === 'incompatible' ? 'opacity-60' : '',
      ]
        .filter((name) => name.length > 0)
        .join(' ')}
      data-node-id={id}
      data-node-kind="artifact"
      data-lod={lod}
      data-type-state={data.typeState}
      aria-label={`${data.label} — ${MEDIA_LABEL[data.media]}`}
      onClick={handleCardClick}
    >
      {/*
       * The controlled floating action bar, hidden until the card is hovered or selected.
       * Only ≤3 high-frequency actions are exposed; every remaining action lives in 「更多 ⋯」.
       */}
      {lod === 'overview' ? null : (
        <CardToolbar
          actions={toolbarActions}
          moreItems={toolbarMoreItems}
          moreOpen={moreOpen}
          onMoreOpenChange={(open) => {
            setMoreOpen(open);
            if (open) setSwitchingType(false);
          }}
          moreTriggerId={id}
          visibleClass={floatingBarVisible}
          maxWidthClass="max-w-[276px]"
          ariaLabel="产物操作"
        />
      )}
      <input
        ref={replaceInput}
        type="file"
        accept="image/*"
        className="hidden"
        onChange={(event) => {
          const file = event.target.files?.[0];
          if (file !== undefined && !readOnly) replaceArtifact?.(id, file);
          event.target.value = '';
        }}
      />

      <div className="px-3 pb-3 pt-2.5">
        {showHeader ? (
          <div className="flex min-w-0 flex-wrap items-center gap-1">
            {role === null ? null : (
              <span
                className={`inline-flex items-center gap-1 rounded-[4px] border px-1.5 py-0.5 font-label-sm text-label-sm ${rolePillClass(role)}`}
              >
                {roleIcon(role) === null ? (
                  <span className="h-1.5 w-1.5 rounded-full bg-current" aria-hidden="true" />
                ) : (
                  <CardIcon name={roleIcon(role) as CardIconName} size={13} />
                )}
                {role}
              </span>
            )}
            {diffBadge === null ? null : (
              <span
                className={`inline-flex items-center rounded-[4px] border px-1.5 py-0.5 font-label-sm text-label-sm ${diffBadgeClass(diffBadge)}`}
              >
                {diffBadgeLabel(diffBadge)}
              </span>
            )}
            {frozenListId === undefined ? null : (
              <span
                data-frozen-list-badge={id}
                title="这个列表已冻结为测试数据，后续试跑可复用同一批条目"
                className="inline-flex items-center gap-1 rounded-[4px] border border-success/30 bg-success-soft px-1.5 py-0.5 font-label-sm text-label-sm text-success-ink"
              >
                已冻结
              </span>
            )}
            {data.typeState === 'valid' ? null : (
              <button
                type="button"
                disabled={readOnly}
                className={`nodrag nopan inline-flex items-center gap-1 rounded-[4px] border px-1.5 py-0.5 font-label-sm text-label-sm disabled:cursor-not-allowed disabled:opacity-60 ${
                  data.typeState === 'incompatible'
                    ? 'border-danger/30 bg-danger-soft text-danger-ink'
                    : 'border-warning/40 bg-warning-soft text-warning-ink'
                }`}
                title={
                  readOnly
                    ? '历史回看为只读，无法修改类型'
                    : data.typeState === 'incompatible'
                      ? '类型不匹配，查看修复方式'
                      : '字段需核对，查看差异'
                }
                onClick={() => {
                  if (readOnly) return;
                  // Issue #83 §1 / R2b P1-2: only a fields-layer gap (the card carries a
                  // `fieldFocus`) has an alignment entry. An incompatible / media / cardinality
                  // problem must keep the edge-warning repair path (`sync_neighbour_type`),
                  // otherwise it would open an empty alignment drawer with no action.
                  if (data.fieldFocus !== undefined) {
                    if (runtime.onOpenAlignment !== undefined) runtime.onOpenAlignment(id);
                    else runtime.onOpenEdgeWarning?.(id);
                  } else if (runtime.onOpenEdgeWarning !== undefined) {
                    runtime.onOpenEdgeWarning(id);
                  } else {
                    runtime.onOpenAlignment?.(id);
                  }
                }}
              >
                <CardIcon name="warning" size={13} />
                {data.typeState === 'incompatible' ? '不匹配' : '告警'}
              </button>
            )}
          </div>
        ) : null}

        <h3
          className={`${showHeader ? 'mt-1.5 ' : ''}min-w-0 break-words font-title-md text-title-md leading-snug text-text-primary ${
            lod === 'overview' ? 'line-clamp-1' : 'line-clamp-2'
          }`}
          title={data.label}
        >
          {data.label}
        </h3>

        {/*
         * 3A gentle stale mark (Issue #83 §5): the definition changed after this result was
         * produced. It is a quiet info chip on the accent token — never a type warning badge
         * and never the skip reason — and it keeps the old content readable for comparison
         * (nothing below is cleared).
         */}
        {data.definitionStale === true && !data.ghost ? (
          <span
            data-definition-stale="true"
            title="新改动已保存，当前显示的还是上次运行结果"
            className="mt-1.5 inline-flex w-fit max-w-full items-center gap-1 rounded-[4px] border border-stale/30 bg-stale-soft px-1.5 py-0.5 font-label-sm text-label-sm text-stale-ink"
          >
            <CardIcon name="info" size={12} className="shrink-0" />
            <span className="truncate">定义已更新 · 结果待刷新</span>
          </span>
        ) : null}

        {data.typeState === 'valid' || lod === 'overview' ? null : data.fieldFocus !== undefined &&
          data.fieldFocus.focusKind === 'artifact' ? (
          <button
            type="button"
            data-field-gap-warning="true"
            title={fieldGapMessage(data.fieldFocus)}
            className="nodrag nopan mt-1.5 flex w-full min-w-0 flex-row items-start gap-1.5 rounded-[4px] border border-warning/40 bg-warning-soft px-2 py-1 text-left font-body-sm text-body-sm text-warning-ink hover:brightness-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring"
            onClick={() => {
              if (readOnly) return;
              if (runtime.onOpenAlignment !== undefined) runtime.onOpenAlignment(id);
              else runtime.onOpenEdgeWarning?.(id);
            }}
          >
            <CardIcon name="warning" size={13} className="mt-0.5 shrink-0" />
            <span
              aria-hidden="true"
              className="mt-0.5 shrink-0 font-mono-sm text-mono-sm text-warning-ink"
            >
              →
            </span>
            <span className="line-clamp-2 min-w-0 flex-1 break-words">{fieldGapMessage(data.fieldFocus)}</span>
          </button>
        ) : (
          <p
            className={`mt-1.5 break-words font-body-sm text-body-sm leading-snug ${
              data.typeState === 'incompatible' ? 'text-danger-ink' : 'text-warning-ink'
            }`}
          >
            {data.typeState === 'incompatible'
              ? '上游输出的字段类型与这个产物不兼容，点上方「不匹配」查看修复方式。'
              : '上游输出的字段需要核对，点上方「告警」查看差异。'}
          </p>
        )}

        {/*
         * An entry card is the run's input, not a generated product: it never renders the
         * busy banner or its spinner, whatever state the backend hands us. The card stays
         * quiet — only the 入口 label and the input/material (SourceInputField) remain.
         */}
        {status === 'busy' && !data.entry ? (
          <div
            className="mt-2 flex items-center gap-1.5 rounded-[4px] border border-accent/30 bg-accent-soft px-2 py-1.5 font-body-sm text-body-sm text-accent-ink"
            data-busy="true"
          >
            <CardIcon
              name="refresh"
              size={14}
              className="animate-spin motion-reduce:animate-none"
            />
            <span>{state === 'queued' ? '等待中…' : '运行中…'}</span>
          </div>
        ) : null}

        <div className="mt-2">
          {data.entry ? (
            <SourceInputField id={id} data={data} runtime={runtime} lod={lod} readOnly={readOnly} />
          ) : (
            <ArtifactBody
              view={view}
              badge={mediaBadge}
              density={lod === 'overview' ? 'reference' : 'card'}
              hideWhenEmpty={!data.entry && (status === 'bad' || status === 'aborted' || pruned)}
              onRetry={() => onLoadPreview(id)}
              {...(lod === 'overview' ? {} : { onOpen: () => runtime.onOpenReview(id) })}
            />
          )}
        </div>

        {/*
         * The multi-candidate comparison, offered at the card itself so an operator does not
         * have to open a modal to discover the step gave them options. It is loud on purpose:
         * the comparison is the primary way to choose between images, and a quiet link next to
         * a footer would keep being missed.
         */}
        {showBranchCompare && lod !== 'overview' ? (
          <div className="nodrag nopan mt-2 flex items-center gap-1.5" data-branch-compare="true">
            <button
              type="button"
              className="flex h-8 flex-1 items-center justify-center gap-1 rounded-[6px] bg-accent-solid px-2 font-label-md text-label-md text-white hover:bg-accent-solid-hover"
              onClick={() => runtime.onOpenBranchCompare?.(id)}
            >
              <CardIcon name="call_split" size={14} />
              并排比稿 ({imageCandidateCount} 方案)
            </button>
            {readOnly ? null : (
              <button
                type="button"
                className="flex h-8 shrink-0 items-center justify-center gap-1 rounded-[6px] border border-border-step bg-card-artifact px-2 font-label-sm text-label-sm text-text-primary hover:bg-surface-sunken"
                onClick={() => replaceInput.current?.click()}
              >
                <CardIcon name="upload_file" size={13} />
                替换本地图
              </button>
            )}
          </div>
        ) : null}

        {node?.awaitingApproval === true && lod !== 'overview' && !readOnly ? (
          <div className="nodrag nopan mt-2 space-y-1.5">
            {node?.branchCandidates !== undefined && node.branchCandidates.length > 0 ? (
              <div className="flex flex-wrap gap-1">
                {node.branchCandidates.map((candidate) => (
                  <button
                    key={candidate}
                    type="button"
                    className="h-7 flex-1 rounded-[4px] border border-border-step bg-surface-sunken font-label-sm text-label-sm text-text-primary hover:bg-card-artifact"
                    onClick={() => decide('branch_select', candidate)}
                  >
                    选此方案
                  </button>
                ))}
              </div>
            ) : null}
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                className="h-7 flex-1 rounded-[4px] bg-accent-solid font-label-md text-label-md text-white hover:bg-accent-solid-hover"
                onClick={() => decide('approve')}
              >
                采纳放行
              </button>
              {/*
                * Its readable name is its visible label. It used to carry
                * `aria-label="全屏审校"` to match the floating bar's button, which gave the
                * card two controls with one accessible name — a strict-mode locator
                * conflict, and a name that did not match the text a sighted operator reads.
                */}
              <button
                type="button"
                className="h-7 rounded-[4px] border border-border-step bg-card-artifact px-2.5 font-label-md text-label-md text-text-primary hover:bg-surface-sunken"
                onClick={() => runtime.onOpenReview(id)}
              >
                审校
              </button>
              <button
                type="button"
                className="h-7 rounded-[4px] border border-border-step bg-card-artifact px-2.5 font-label-md text-label-md text-danger-ink hover:bg-danger-soft"
                onClick={() => decide('reject', undefined, '请重做这一版')}
              >
                驳回
              </button>
            </div>
          </div>
        ) : null}

        {status === 'bad' ? (
          <div className="mt-2 space-y-1.5">
            {upstreamFailure && producerId !== undefined ? (
              <button
                type="button"
                data-artifact-upstream-failure="true"
                className="nodrag nopan flex w-full items-center justify-between gap-2 rounded-[4px] bg-danger-soft px-2 py-1.5 text-left font-body-sm text-body-sm leading-snug text-danger-ink hover:brightness-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring"
                onClick={() => runtime.onSelectNode(producerId)}
              >
                <span className="min-w-0 truncate">上游未成功 · 查看原因</span>
              </button>
            ) : (
              <p className="line-clamp-3 break-words rounded-[4px] bg-danger-soft px-2 py-1.5 font-body-sm text-body-sm leading-snug text-danger-ink">
                {failureMessage}
              </p>
            )}
            {lod === 'overview' || readOnly ? null : (
              <div className="nodrag nopan flex flex-wrap gap-1">
                <button
                  type="button"
                  className="flex h-6 items-center justify-center gap-1 whitespace-nowrap rounded-[4px] bg-danger-solid px-2 font-label-sm text-label-sm text-white hover:opacity-90"
                  onClick={() => runtime.onRerun(id, 'single')}
                >
                  <CardIcon name="refresh" size={12} />
                  仅重试此步
                </button>
                <button
                  type="button"
                  className="flex h-6 items-center justify-center gap-1 whitespace-nowrap rounded-[4px] border border-danger/40 bg-card-artifact px-2 font-label-sm text-label-sm text-danger-ink hover:bg-danger-soft"
                  onClick={() => runtime.onRerun(id, 'downstream')}
                >
                  <CardIcon name="fast_forward" size={12} />
                  重跑下游
                </button>
              </div>
            )}
          </div>
        ) : null}

        {/*
         * An aborted product is not a failure. It mirrors the StepCard's gentle amber stop
         * (Issue #25 UX R1): amber frame, amber hint box, soft amber retry buttons — never a
         * red border/ground/solid button and never "这个产物没有生成成功".
         */}
        {status === 'aborted' ? (
          <div className="mt-2 space-y-1.5" data-artifact-aborted="true">
            <p className="rounded-[4px] border border-warning/40 bg-warning-soft/50 px-2 py-1.5 font-body-sm text-body-sm leading-snug text-warning-ink">
              已中止，未生成
            </p>
            {lod === 'overview' || readOnly ? null : (
              <div className="nodrag nopan flex flex-wrap gap-1">
                <button
                  type="button"
                  className="flex h-6 items-center justify-center gap-1 whitespace-nowrap rounded-[4px] bg-warning-soft px-2 font-label-sm text-label-sm text-warning-ink hover:opacity-90"
                  onClick={() => runtime.onRerun(id, 'single')}
                >
                  <CardIcon name="refresh" size={12} />
                  仅重试此步
                </button>
                <button
                  type="button"
                  className="flex h-6 items-center justify-center gap-1 whitespace-nowrap rounded-[4px] border border-warning/50 bg-card-artifact px-2 font-label-sm text-label-sm text-warning-ink hover:bg-warning-soft"
                  onClick={() => runtime.onRerun(id, 'downstream')}
                >
                  <CardIcon name="fast_forward" size={12} />
                  重跑下游
                </button>
              </div>
            )}
          </div>
        ) : null}

        {pruned && !foldedReason && node?.skipReason !== undefined ? (
          <p className="mt-2 rounded-[4px] border border-dashed border-border-step px-2 py-1 font-body-sm text-body-sm text-skip-ink">
            已跳过：{describeSkipReason(node.skipReason)}
          </p>
        ) : null}

        {foldedReason ? (
          <div className="nodrag nopan mt-2 rounded-[4px] border border-dashed border-border-step px-2 py-1 font-body-sm text-body-sm text-skip-ink">
            <div className="flex items-center justify-between gap-1">
              <span>
                已跳过
                {node?.skipReason === undefined ? '' : `：${describeSkipReason(node.skipReason)}`}
              </span>
              <button
                type="button"
                className="shrink-0 rounded-[4px] border border-border-step bg-card-artifact px-1.5 py-0.5 font-label-sm text-label-sm text-text-primary hover:bg-surface-sunken"
                onClick={() => setExpandedPruned(false)}
              >
                收起
              </button>
            </div>
          </div>
        ) : null}

      </div>

      {/*
       * The footer strip: the media format word on the left (the same switch the floating bar
       * opens, so it stays a deliberate click away), a restrained status slip on the right. It
       * is the one place the "what is this file" word lives now — pulled out of the card head
       * so the two card kinds no longer share a top-right badge. Hidden at overview zoom to
       * keep the bird's-eye map clean.
       */}
      {lod === 'overview' ? null : (
        <footer className="flex min-w-0 items-center justify-between gap-1.5 rounded-b-[5px] border-t border-border-footer bg-card-footer px-3 py-1.5">
          <div className="relative min-w-0 shrink-0" ref={switcherRef}>
            <button
              type="button"
              data-type-switcher-trigger={id}
              aria-expanded={switchingType}
              disabled={readOnly}
              className="nodrag nopan whitespace-nowrap shrink-0 font-mono-sm text-mono-sm text-text-secondary hover:text-accent disabled:cursor-not-allowed disabled:opacity-60 disabled:hover:text-text-secondary"
              title={readOnly ? '历史回看为只读' : '切换产物类型'}
              onClick={() => {
                if (!readOnly) {
                  setMoreOpen(false);
                  setSwitchingType((open) => !open);
                }
              }}
            >
              {FORMAT_LABEL[data.media]}
              {footerSuffix === null ? '' : ` · ${footerSuffix}`}
            </button>
            {switchingType && !readOnly ? (
              <TypeSwitcher media={data.media} cardinality={data.cardinality} onApply={applyType} />
            ) : null}
          </div>
          <div className="flex shrink-0 items-center gap-1 whitespace-nowrap">
            {manual ? (
              <span className="inline-flex shrink-0 items-center whitespace-nowrap rounded-[4px] bg-accent-soft px-1.5 py-0.5 font-label-sm text-label-sm text-accent-ink">
                已手动改稿
              </span>
            ) : node?.artifact?.origin === 'human_relay' ? (
              <span className="inline-flex shrink-0 items-center whitespace-nowrap rounded-[4px] bg-surface-sunken px-1.5 py-0.5 font-label-sm text-label-sm text-text-secondary">
                已人工接力
              </span>
            ) : view.fromCache ? (
              <span
                data-cache-badge="true"
                title="已复用上次缓存结果，未重新计费"
                className="inline-flex shrink-0 items-center gap-0.5 whitespace-nowrap font-mono-sm text-mono-sm font-medium text-success-ink"
              >
                <CardIcon name="bolt" size={12} className="shrink-0" />
                <span>缓存</span>
              </span>
            ) : null}
            {concurrencyBadge === null ? null : (
              <ConcurrencyBadge
                badge={concurrencyBadge}
                readOnly={concurrency.readOnly}
                {...(concurrency.onOpenConcurrency === undefined
                  ? {}
                  : { onOpenConcurrency: concurrency.onOpenConcurrency })}
                {...(concurrency.onHoverLane === undefined
                  ? {}
                  : { onHoverLane: concurrency.onHoverLane })}
              />
            )}
          </div>
        </footer>
      )}

      </article>

      {/*
       * Handles live beside the bordered article in a borderless relative wrapper, so their
       * fixed top offset is measured from the node's outer top edge and a 1px/2px border
       * (or the selected state's wider border) cannot shift the anchor.
       */}
      <Handle
        type="target"
        position={Position.Left}
        className="!h-2.5 !w-2.5 !border-2 !border-success !bg-surface"
        style={{
          top: NODE_ANCHOR_Y,
          ...(receivesConnection
            ? { boxShadow: '0 0 0 3px var(--sl-success-soft), 0 0 0 1px var(--sl-success)' }
            : {}),
        }}
      />
      <Handle
        type="source"
        position={Position.Right}
        style={{ top: NODE_ANCHOR_Y }}
        className="!h-2.5 !w-2.5 !border-2 !border-success !bg-surface"
      />
    </div>
  );
}

/** The diff badge's ground and ink, shared by both card kinds. */
function diffBadgeClass(badge: 'added' | 'modified' | 'removed'): string {
  if (badge === 'added') return 'border-success/30 bg-success-soft text-success-ink';
  if (badge === 'modified') return 'border-warning/40 bg-warning-soft text-warning-ink';
  return 'border-danger/40 bg-danger-soft text-danger-ink';
}

function diffBadgeLabel(badge: 'added' | 'modified' | 'removed'): string {
  if (badge === 'added') return '新增';
  if (badge === 'modified') return '已修改';
  return '将移除';
}

/** The role badge's ground and ink: a special role is the only thing allowed to be loud. */
function rolePillClass(role: string): string {
  if (role === '入口') return 'border-accent/30 bg-accent-soft text-accent-ink';
  if (role === '交付物') return 'border-success/30 bg-success-soft text-success-ink';
  return 'border-warning/30 bg-warning-soft text-warning-ink';
}

function roleIcon(role: string): CardIconName | null {
  if (role === '入口') return 'login';
  if (role === '交付物') return 'inventory_2';
  // 待确认 is a state, not a kind of artifact: a dot says "look here" without naming a
  // category the card does not have.
  return null;
}

/**
 * The corner stamp on a media frame: the source aspect ratio and the real produced count.
 *
 * Both are things the operator cannot read off a cropped `object-cover` frame, and neither
 * is worth a line of its own. The count half mirrors the footer: nothing produced yet says
 * 「多张/多段/多份」, exactly one file says nothing, and two or more spell the number.
 */
function mediaCornerBadge(data: ArtifactFlowData, count: number): string | null {
  const parts = [
    data.aspectRatio === undefined ? null : `原图 ${data.aspectRatio}`,
    data.cardinality === 'list' ? listSuffix(data.media, count) : null,
  ].filter((part): part is string => part !== null);
  return parts.length === 0 ? null : parts.join(' · ');
}

/**
 * Open an artifact download in a new tab, without handing it the opener.
 *
 * The URL is a server-signed path today, but it arrives through the run view and the card
 * must not be the place where a `javascript:` or `data:` URL gets executed: only an
 * http(s) URL or a same-origin path is opened, and the new tab never gets `window.opener`.
 */
function openArtifactDownload(url: string | undefined): void {
  if (url === undefined) return;
  /*
   * Only a single-slash same-origin path or an explicit http(s) URL. `startsWith('/')` alone
   * also let a protocol-relative `//evil.example` through, which the browser resolves against
   * the page's scheme and hands to a third-party host — the same opener risk the guard means
   * to close.
   */
  const allowed = /^\/(?![\/\\])/u.test(url) || /^https?:\/\//iu.test(url);
  if (!allowed) return;
  globalThis.open(url, '_blank', 'noopener,noreferrer');
}

/**
 * The media/cardinality switcher, as a popover rather than a permanently open `<select>`.
 *
 * A select inside every card put a form control on the canvas and let one click rewrite an
 * artifact's type from a control that looked like a label. The switcher keeps the same edit
 * and the same mutation, but it is behind a deliberate click and it closes again.
 */
/**
 * The type switcher stays an `absolute` popover anchored to the footer trigger rather than a
 * `fixed` body portal: unlike the 「更多 ⋯」 menu it is positioned relative to the card
 * subtree, so React Flow's node transform moves it with the footer and cannot offset it.
 * Opening one of the two popovers always closes the other.
 */
function TypeSwitcher(props: {
  media: MediaKind;
  cardinality: DataTypeSpec['cardinality'];
  onApply(patch: Partial<DataTypeSpec>): void;
}) {
  const { media, cardinality, onApply } = props;
  return (
    <div
      className="floating-shadow nodrag nopan absolute bottom-full left-0 z-30 mb-1 w-[220px] space-y-1.5 rounded-[4px] border border-border-step bg-surface p-1.5"
      role="group"
      aria-label="产物类型"
    >
      <div className="flex flex-wrap gap-1">
        {MEDIA_OPTIONS.map((option) => (
          <button
            key={option}
            type="button"
            aria-pressed={option === media}
            className={`rounded-[4px] px-1.5 py-0.5 font-label-sm text-label-sm ${
              option === media
                ? 'bg-accent-soft text-accent-ink'
                : 'bg-card-artifact text-text-secondary hover:text-text-primary'
            }`}
            onClick={() => onApply({ media: option })}
          >
            {FORMAT_LABEL[option]}
          </button>
        ))}
      </div>
      <div className="flex items-center gap-1">
        {(['single', 'list'] as const).map((option) => (
          <button
            key={option}
            type="button"
            aria-pressed={option === cardinality}
            className={`rounded-[4px] px-1.5 py-0.5 font-label-sm text-label-sm ${
              option === cardinality
                ? 'bg-accent-soft text-accent-ink'
                : 'bg-card-artifact text-text-secondary hover:text-text-primary'
            }`}
            onClick={() => onApply({ cardinality: option })}
          >
            {option === 'single' ? '单份' : listOptionLabel(media)}
          </button>
        ))}
      </div>
    </div>
  );
}

/**
 * The body of a card.
 *
 * The reading of each artifact kind — markdown typeset, JSON summarised, media framed, a
 * file/bundle row, plain text — is what `ArtifactPreview` draws at `card` density, so the
 * card no longer keeps its own copy of that dispatch. What stays here is the *shell* around
 * the body: the loading / failed-preview states with their retry, the terminal-empty
 * suppression, the click-through to the full review, the media corner stamp, and the image
 * retry (the shared `MediaFrame` has no error hook, so the card wraps it).
 *
 * `onOpen` makes the reading itself the way into the full-screen review: the body is what
 * the operator is looking at, so it is what they click to look closer.
 */
function ArtifactBody(props: {
  view: ArtifactPreviewView;
  /** The media frame's corner stamp: source ratio and whether there is more than one. */
  badge: string | null;
  /** Card at detail zoom, compact reference at overview zoom. */
  density: PreviewDensity;
  /**
   * When true, a body with nothing to show is skipped. Failed/aborted/skipped products have
   * no artifact yet, so the empty box would just be a dead strip between the title and the
   * status box; only real preview content keeps it.
   */
  hideWhenEmpty?: boolean;
  onRetry(): void;
  onOpen?(): void;
}) {
  const { view, badge, density, hideWhenEmpty = false, onRetry, onOpen } = props;
  const openClick =
    onOpen === undefined
      ? undefined
      : (event: ReactMouseEvent<HTMLElement>): void => {
          // A link inside markdown owns its click; never also open the review modal.
          if (isLinkClick(event.target)) {
            event.stopPropagation();
            return;
          }
          onOpen();
        };
  const openProps =
    openClick === undefined
      ? {}
      : {
          onClick: openClick,
          title: '打开全屏审校',
          className: 'nodrag nopan cursor-pointer',
        };

  if (view.loading) {
    return (
      <div className="flex h-10 items-center justify-center rounded-[4px] border border-border-step/60 bg-surface-sunken font-body-sm text-body-sm text-text-secondary">
        读取中…
      </div>
    );
  }

  if (view.error !== undefined) {
    return (
      <div className="rounded-[4px] border border-danger/40 bg-danger-soft px-2 py-1.5 font-body-sm text-body-sm leading-snug text-danger-ink">
        <p className="line-clamp-3 break-words">{describeRunError(view.error)}</p>
        <button
          type="button"
          className="nodrag nopan mt-1 h-6 rounded-[4px] border border-danger/40 bg-card-artifact px-2 font-label-sm text-label-sm text-danger-ink hover:bg-danger-soft"
          onClick={(event) => {
            event.stopPropagation();
            onRetry();
          }}
        >
          重试
        </button>
      </div>
    );
  }

  if (view.kind === 'image') {
    return (
      <ImageArtifactBody
        view={view}
        badge={badge}
        density={density}
        onRetry={onRetry}
        {...openProps}
      />
    );
  }

  if (view.kind === 'text') {
    const full = view.content ?? (view.lines ?? []).join('\n');
    // No real preview and the card is in a terminal-but-empty state: draw nothing rather
    // than an empty strip under the title.
    if (hideWhenEmpty && full.trim() === '') return null;
    // A plain-text body is not typeset, so its full source is the only faithful way back
    // from a clamped preview: the native title restores the whole text on hover.
    const titleProps = view.media === 'markdown' ? {} : { title: full };
    return (
      <div
        className={openProps.className ?? ''}
        {...(openClick === undefined ? {} : { onClick: openClick, title: '打开全屏审校' })}
      >
        <div data-artifact-prose="true" {...titleProps}>
          <ArtifactPreview view={view} density={density} />
        </div>
      </div>
    );
  }

  // video / audio / file / json share the same wrapper. Every media kind that owns a
  // corner stamp (video, audio, file/bundle) draws it here; json/text never do.
  return (
    <div
      className={`relative ${openProps.className ?? ''}`}
      {...(openClick === undefined ? {} : { onClick: openClick, title: '打开全屏审校' })}
    >
      <ArtifactPreview view={view} density={density} />
      {view.kind === 'video' || view.kind === 'audio' || view.kind === 'file' ? (
        <MediaBadge text={badge} />
      ) : null}
    </div>
  );
}

/**
 * A prose preview that fades only when there is more text than it shows.
 *
 * The height comes from a `line-clamp` class rather than from `lines × 18px`: a single long
 * Chinese paragraph wraps into more visual lines than the string has newlines, so the old
 * arithmetic both under- and over-counted. The fade is applied after measuring the element,
 * because fading a three-line preview that fits in four lines made its last line look
 * washed out for no reason.
 */
function TextPreview(props: { text: string; lines: number }) {
  const { text, lines } = props;
  // A span, not a paragraph: the entry card puts this preview inside its edit button, and
  // a `<p>` inside a `<button>` is not valid content. `line-clamp-*` sets its own display,
  // so the element is a block box either way.
  const ref = useRef<HTMLSpanElement>(null);
  const [overflowing, setOverflowing] = useState(false);

  useEffect(() => {
    const element = ref.current;
    if (element === null) return;
    const measure = (): void => setOverflowing(element.scrollHeight > element.clientHeight + 1);
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [text, lines]);

  return (
    <span
      ref={ref}
      className={`overflow-hidden whitespace-pre-line break-words ${
        TEXT_CLAMP[lines] ?? 'line-clamp-4'
      } ${overflowing ? 'card-text-fade' : ''}`}
    >
      {text}
    </span>
  );
}

/**
 * An image that can say it failed.
 *
 * The picture itself is `ArtifactPreview`'s `MediaFrame` — the shared card frame — but that
 * component has no error hook. A signed storage URL can answer 404/500 long after the card
 * first rendered (the row behind it was replaced or deleted), and an `<img>` with no error
 * handling just stays broken. The card therefore wraps the frame, catches the media `error`
 * event in the capture phase (it does not bubble), and offers a retry that re-requests the
 * same URL with a cache-busting parameter so the browser asks again.
 */
function ImageArtifactBody(props: {
  view: ArtifactPreviewView;
  badge: string | null;
  density: PreviewDensity;
  onRetry(): void;
  onClick?(event: ReactMouseEvent<HTMLElement>): void;
  title?: string;
  className?: string;
}) {
  const { view, badge, density, onRetry, onClick, title, className } = props;
  const [imageFailed, setImageFailed] = useState(false);
  const [retryNonce, setRetryNonce] = useState(0);
  const frameRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setImageFailed(false);
    setRetryNonce(0);
  }, [view.imageUrl]);

  useEffect(() => {
    const element = frameRef.current;
    if (element === null) return;
    const onImageError = (): void => setImageFailed(true);
    element.addEventListener('error', onImageError, true);
    return () => element.removeEventListener('error', onImageError, true);
  }, [view.imageUrl, retryNonce]);

  if (view.imageUrl === undefined) {
    return <ArtifactPreview view={view} density={density} />;
  }

  if (imageFailed) {
    return (
      <div className="flex aspect-[16/10] max-h-[156px] w-full flex-col items-center justify-center gap-1.5 overflow-hidden rounded-[4px] border border-danger/40 bg-danger-soft px-2 text-center">
        <p className="break-words font-body-sm text-body-sm leading-snug text-danger-ink">
          图片加载失败，请重试
        </p>
        <button
          type="button"
          className="nodrag nopan h-6 rounded-[4px] border border-danger/40 bg-card-artifact px-2 font-label-sm text-label-sm text-danger-ink hover:bg-danger-soft"
          onClick={(event) => {
            event.stopPropagation();
            setImageFailed(false);
            setRetryNonce((value) => value + 1);
            onRetry();
          }}
        >
          重试
        </button>
      </div>
    );
  }

  return (
    <div
      ref={frameRef}
      className={`relative ${className ?? ''}`}
      {...(onClick === undefined ? {} : { onClick, title })}
    >
      <ArtifactPreview
        view={{ ...view, imageUrl: withRetryParam(view.imageUrl, retryNonce) }}
        density={density}
      />
      <MediaBadge text={badge} />
    </div>
  );
}

/**
 * The corner stamp on a media frame.
 *
 * Both halves are facts the crop destroys — the source ratio and the count — so the frame
 * carries them, and nothing else on the card does. `bg-text-primary` inverts with the theme
 * for free, which is what keeps the stamp legible on a photo in either mode.
 */
function MediaBadge(props: { text: string | null }) {
  if (props.text === null) return null;
  return (
    <span
      data-media-badge="true"
      className="pointer-events-none absolute bottom-1.5 right-1.5 rounded-[4px] bg-text-primary/85 px-1.5 py-0.5 font-mono-sm text-mono-sm text-card-artifact backdrop-blur-sm"
    >
      {props.text}
    </span>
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
 * The editor is *behind* a click. A permanently open `<textarea>` made the entry card three
 * times the height of every other card on the canvas, and the card is a card first: it shows
 * what the run will start with, and clicking that preview opens the editor. Editing is
 * committed on blur and on Enter rather than on each keystroke: every commit is a graph
 * mutation with its own revision and undo entry, so per-keystroke writes would bury the undo
 * stack under one entry per character.
 */
function SourceInputField(props: {
  id: string;
  data: ArtifactFlowData;
  runtime: CanvasActions;
  /** Zoom tier: the upload row is chrome, and chrome is not drawn at overview zoom. */
  lod: LodTier;
  /** A frozen history snapshot cannot accept input changes; upload/drag are disabled. */
  readOnly?: boolean;
}) {
  const { id, data, runtime, lod, readOnly = false } = props;
  const stored = typeof data.sourceInput?.value === 'string' ? data.sourceInput.value : '';
  const [dragging, setDragging] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  // An entry may carry several supporting files. The card shows the text summary plus each
  // file's readable name, so a multi-attachment entry reads correctly at a glance instead of
  // collapsing to one hard-coded filename. Deeper editing lives in the 400px drawer.
  const attachments = sourceInputAttachments(data.sourceInput);
  const attachedNames = attachments.map(
    (attachment) =>
      attachment.name ??
      attachment.assetUri.split('/').at(-1) ??
      attachment.assetUri,
  );

  return (
    <div
      className={`nodrag nopan rounded-[4px] border ${
        dragging ? 'border-accent bg-accent-soft' : 'border-border-step bg-surface-sunken/50'
      }`}
      onDragOver={(event) => {
        if (readOnly) return;
        event.preventDefault();
        setDragging(true);
      }}
      onDragLeave={() => setDragging(false)}
      onDrop={(event) => {
        event.preventDefault();
        setDragging(false);
        if (readOnly) return;
        // Upload every dropped file in one batch: an entry can hold several attachments.
        const dropped = Array.from(event.dataTransfer.files);
        if (dropped.length > 0) void runtime.onUploadSourceAsset?.(id, dropped);
      }}
      data-source-input="true"
    >
      {stored.trim().length === 0 && attachments.length === 0 ? (
        <button
          type="button"
          className={`flex w-full items-center justify-center gap-1 rounded-[4px] border border-dashed px-2 py-3 font-body-sm text-body-sm text-text-muted hover:text-text-secondary ${
            dragging ? 'border-accent bg-accent-soft' : 'border-border-step'
          }`}
          onClick={() => runtime.onSelectNode(id)}
        >
          点击填写内容或拖入文件
        </button>
      ) : (
        <button
          type="button"
          className="block w-full px-2 py-1.5 text-left"
          onClick={() => runtime.onSelectNode(id)}
        >
          {stored.trim().length === 0 ? null : (
            <div className="font-body-sm text-body-sm leading-relaxed text-text-primary">
              <TextPreview text={stored} lines={3} />
            </div>
          )}
          {attachedNames.length === 0 ? null : (
            <div className="mt-1 space-y-0.5" data-entry-attachments={attachedNames.length}>
              {attachedNames.slice(0, 2).map((name) => (
                <span
                  key={name}
                  className="flex items-center gap-1.5 rounded-[4px] border border-border-step/60 bg-card-artifact px-1.5 py-0.5"
                >
                  <CardIcon name="description" size={14} className="shrink-0 text-accent" />
                  <span className="truncate font-mono-sm text-mono-sm text-text-secondary">
                    {name}
                  </span>
                </span>
              ))}
              {attachedNames.length > 2 ? (
                <span className="font-label-sm text-label-sm text-text-muted">
                  等共 {attachedNames.length} 个附件
                </span>
              ) : null}
            </div>
          )}
        </button>
      )}

      <div
        className={`flex items-center justify-between gap-1 border-t border-border-step/60 px-2 py-1 ${
          lod === 'overview' ? 'hidden' : ''
        }`}
      >
        <span className="truncate font-label-sm text-label-sm text-text-muted">
          拖拽或点击上传参考文件
        </span>
        <input
          ref={fileInput}
          type="file"
          multiple
          className="hidden"
          onChange={(event) => {
            const picked = Array.from(event.target.files ?? []);
            if (picked.length > 0 && !readOnly) void runtime.onUploadSourceAsset?.(id, picked);
            event.target.value = '';
          }}
        />
        <button
          type="button"
          onClick={() => {
            if (!readOnly) fileInput.current?.click();
          }}
          disabled={readOnly}
          className="nodrag nopan flex h-5 shrink-0 items-center gap-1 rounded-[4px] border border-border-step bg-card-artifact px-1.5 font-label-sm text-label-sm text-text-secondary hover:bg-surface-sunken disabled:cursor-not-allowed disabled:opacity-60 disabled:hover:bg-card-artifact"
        >
          <CardIcon name="upload_file" size={12} />
          <span>上传</span>
        </button>
      </div>
    </div>
  );
}
