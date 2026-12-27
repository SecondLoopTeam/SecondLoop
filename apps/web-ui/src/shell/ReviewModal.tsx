import { useEffect, useRef } from 'react';
import type { ArtifactPreviewResponse, GraphIR, RunView } from '@secondloop/core';
import { ImageReviewModal } from './ImageReviewModal.js';
import { TextReviewModal } from './TextReviewModal.js';
import { JsonReviewModal } from './JsonReviewModal.js';
import { FileReviewModal } from './FileReviewModal.js';
import { MediaReviewModal } from './MediaReviewModal.js';
import type { UpstreamReferenceView } from './ReviewReferenceSidebar.js';
import { artifactPreviewView } from '@secondloop/ui-canvas';

/**
 * Which review modal an artifact gets.
 *
 * The choice is by *media*: an image is reviewed by looking at pictures, a structured JSON by
 * its field form, a paragraph by reading and editing words, a file by the browser's viewer,
 * and audio/video by a player. Every branch reuses the shared shell and footer, so the frame,
 * paddings and the approval bar are identical across all six.
 */

export interface ReviewModalProps {
  nodeId: string;
  run: RunView | null;
  graph: GraphIR;
  previews: Record<string, ArtifactPreviewResponse>;
  previewErrors: Record<string, string>;
  onLoadPreview(nodeId: string): void;
  onRetryPreview(nodeId: string): void;
  onDecision(
    nodeId: string,
    decision: 'approve' | 'reject' | 'branch_select',
    options: { idempotencyKey: string; selectedBranchNodeId?: string; revisionInstruction?: string },
  ): void;
  onReplace(nodeId: string, file: File): void;
  onRestore(nodeId: string): void;
  /** Report the current draft to the shell just before a save action persists it. */
  onChange(nodeId: string, text: string): void;
  /** Persist the draft the operator last reported through `onChange`. */
  onSaveOnly(nodeId: string): void;
  onClose(): void;
  busy: boolean;
  sharedSettings: Array<{ key: string; value: string }>;
  /** Read-only shared material list shown in the reference column (Issue #33, optional). */
  sharedAssets?: Array<import('./ReviewReferenceSidebar.js').SharedAssetView>;
  /** 打开即定位到的页签（例如从画布直接打开「对比 AI 原稿」）。 */
  initialTab?: 'readable' | 'raw' | 'compare';
  /** 已由 App 拉取的 AI 原稿内容，供文本/JSON 审校对比。 */
  aiOriginal?: { text?: string; json?: unknown } | null;
  /** AI 原稿仍在读取中。 */
  aiOriginalLoading?: boolean;
  /** 该节点是否存在不可变 AI 原稿（`aiOriginalArtifactId !== undefined`）。 */
  hasAiOriginal?: boolean;
  /** Local IndexedDB draft key for unsaved review edits (Issue #52 §2). */
  draftKey?: string;
  /**
   * Issue #170: render the whole review as a read-only viewer even when the runtime snapshot
   * still carries a historical `awaitingApproval`. Every child modal then drops its write /
   * save / replace / restore / adopt / reject controls and shows the shared read-only banner.
   */
  readOnly?: boolean;
}

/** Media whose body is fetched as text and reviewed by reading / editing. */
const TEXT_MEDIA: ReadonlySet<string> = new Set(['markdown', 'text']);

export function ReviewModal(props: ReviewModalProps) {
  const { nodeId, graph, run, previews, previewErrors, onLoadPreview, onRetryPreview } = props;
  const node = graph.nodes.find((candidate) => candidate.id === nodeId);
  const runtime = run?.nodes.find((candidate) => candidate.nodeId === nodeId);
  const preview = previews[nodeId];
  const previewError = previewErrors[nodeId];
  const media = node?.nodeType === 'artifact' ? node.dataType.media : undefined;
  const isTextArtifact = node?.nodeType === 'artifact' && media !== undefined && TEXT_MEDIA.has(media);
  const isJsonArtifact = node?.nodeType === 'artifact' && media === 'json';
  const isImageArtifact = node?.nodeType === 'artifact' && media === 'image';
  const currentArtifactId = runtime?.artifact?.artifactId;

  const waitingApproval = runtime?.awaitingApproval !== undefined;

  /*
   * The reference column reads two hops upstream: the target artifact is written by a step,
   * and that step's own inputs are the artifacts worth checking the rewrite against. Reading
   * only the direct producer (a step node) is why the old column always said "尚未读取正文".
   */
  const producerStepIds = graph.edges
    .filter((edge) => edge.target === nodeId)
    .map((edge) => edge.source);
  const upstreamNodeIds = graph.edges
    .filter((edge) => producerStepIds.includes(edge.target))
    .map((edge) => edge.source);
  const upstreamArtifacts = graph.nodes.filter(
    (candidate) => candidate.nodeType === 'artifact' && upstreamNodeIds.includes(candidate.id),
  );
  const producerLabels = producerStepIds
    .map((id) => graph.nodes.find((candidate) => candidate.id === id)?.label)
    .filter((label): label is string => label !== undefined && label !== '');
  const sourceLabel = producerLabels.length === 0 ? undefined : `由「${producerLabels.join('、')}」生成`;

  const requestedText = useRef<Set<string>>(new Set());
  const requestedImages = useRef<Set<string>>(new Set());
  const requestedUpstream = useRef<Set<string>>(new Set());

  const wantFetch = isTextArtifact || isJsonArtifact;
  useEffect(() => {
    if (!wantFetch) return;
    if (preview?.text !== undefined) return;
    if (previewError !== undefined) return;
    if (currentArtifactId === undefined) return;
    const key = `${run?.runId ?? ''}:${currentArtifactId}`;
    if (requestedText.current.has(key)) return;
    requestedText.current.add(key);
    onLoadPreview(nodeId);
  }, [currentArtifactId, wantFetch, nodeId, preview?.text, previewError, onLoadPreview, run?.runId]);

  /*
   * An image branch reviews by comparison, so every candidate needs its picture. Guarded on
   * `url` so the effect settles once each candidate has loaded.
   */
  useEffect(() => {
    if (!isImageArtifact) return;
    for (const sibling of graph.nodes) {
      if (sibling.nodeType !== 'artifact' || sibling.dataType.media !== 'image') continue;
      const sharesProducer = graph.edges.some(
        (edge) => edge.target === sibling.id && producerStepIds.includes(edge.source),
      );
      if (!sharesProducer) continue;
      if (previews[sibling.id]?.url !== undefined) continue;
      if (previewErrors[sibling.id] !== undefined) continue;
      const siblingArtifactId = run?.nodes.find((node) => node.nodeId === sibling.id)?.artifact
        ?.artifactId;
      if (siblingArtifactId === undefined) continue;
      const key = `${run?.runId ?? ''}:${siblingArtifactId}`;
      if (requestedImages.current.has(key)) continue;
      requestedImages.current.add(key);
      onLoadPreview(sibling.id);
    }
  }, [graph, isImageArtifact, nodeId, previews, previewErrors, onLoadPreview, run, producerStepIds]);

  /*
   * Fetch the two-hop upstream artifacts' bodies / thumbnails so the reference column has
   * something to show. Text and JSON carry a `text`; images carry a `url` used as a thumbnail.
   */
  useEffect(() => {
    for (const upstream of upstreamArtifacts) {
      const upstreamPreview = previews[upstream.id];
      if (upstreamPreview !== undefined) continue;
      if (previewErrors[upstream.id] !== undefined) continue;
      const upstreamArtifactId = run?.nodes.find((entry) => entry.nodeId === upstream.id)?.artifact
        ?.artifactId;
      if (upstreamArtifactId === undefined) continue;
      const key = `${run?.runId ?? ''}:${upstreamArtifactId}`;
      if (requestedUpstream.current.has(key)) continue;
      requestedUpstream.current.add(key);
      onLoadPreview(upstream.id);
    }
  }, [upstreamArtifacts, previews, previewErrors, onLoadPreview, run]);

  if (node === undefined || node.nodeType !== 'artifact') return null;

  const manual = runtime?.artifact?.origin === 'manual';
  const approve = (targetId: string) =>
    props.onDecision(targetId, 'approve', {
      idempotencyKey: `review-approve-${targetId}-${String(Date.now())}`,
    });
  const reject = (targetId: string, instruction: string) =>
    props.onDecision(targetId, 'reject', {
      idempotencyKey: `review-reject-${targetId}-${String(Date.now())}`,
      revisionInstruction: instruction,
    });

  const upstream: ReadonlyArray<UpstreamReferenceView> = upstreamArtifacts.map((candidate) => {
    const candidatePreview = previews[candidate.id];
    const candidateError = previewErrors[candidate.id];
    const candidateMedia =
      candidate.nodeType === 'artifact' ? candidate.dataType.media : undefined;
    const isImage = candidateMedia === 'image';
    const json = candidatePreview?.json;
    const bodyText =
      candidatePreview?.text ?? (json === undefined ? undefined : JSON.stringify(json));
    /*
     * A body that has not landed yet is not malformed: distinguish "still loading" (an
     * artifact exists and its preview is on the way) from "failed" (`previewErrors`), so
     * the reference column never shouts 「JSON 格式异常」 at a pending or failed request.
     */
    const pending = candidatePreview === undefined && candidateError === undefined;
    const artifactExists =
      run?.nodes.find((entry) => entry.nodeId === candidate.id)?.artifact !== undefined;
    return {
      label: candidate.label,
      media: candidateMedia,
      /*
       * The body travels whole. A 240-character cut here used to slice a legal upstream JSON
       * in the middle of a bracket and hand the sidebar a malformed fragment; the column's
       * own renderer clamps what it draws, so the cut belongs there, not in the data.
       */
      value: isImage
        ? '上游视觉素材'
        : bodyText ?? (candidateMedia === 'json' ? '' : '（尚未读取正文）'),
      ...(json === undefined ? {} : { json }),
      ...(pending && artifactExists && !isImage ? { loading: true } : {}),
      ...(candidateError === undefined ? {} : { error: candidateError }),
      ...(isImage && candidatePreview?.url !== undefined
        ? { thumbnailUrl: candidatePreview.url }
        : {}),
    };
  });

  if (media === 'image') {
    const siblings = graph.nodes.filter(
      (candidate) =>
        candidate.nodeType === 'artifact' &&
        candidate.dataType.media === 'image' &&
        graph.edges.some((edge) => edge.target === candidate.id && producerStepIds.includes(edge.source)),
    );
    const candidates = (siblings.length === 0 ? [node] : siblings).map((candidate) => {
      const candidateRuntime = run?.nodes.find((entry) => entry.nodeId === candidate.id);
      const basePreview = props.previews[candidate.id] ?? null;
      /*
       * A `list` artifact's full album lives on the run view (`mediaUrls`/`items`). The
       * single-row preview endpoint only describes one stored object, so fold the run view's
       * collection into the preview the album reads — otherwise a real multi-image product
       * shows only its first picture in the review modal.
       */
      const runtimeMediaUrls = candidateRuntime?.mediaUrls;
      const preview =
        runtimeMediaUrls !== undefined && runtimeMediaUrls.length > 0
          ? {
              ...(basePreview ?? {
                artifactId: candidateRuntime?.artifact?.artifactId ?? candidate.id,
                media: 'image' as const,
                url: runtimeMediaUrls[0] ?? '',
                sizeBytes: candidateRuntime?.artifact?.sizeBytes ?? 0,
              }),
              mediaUrls: runtimeMediaUrls,
              ...(candidateRuntime?.items === undefined ? {} : { items: candidateRuntime.items }),
            }
          : basePreview;
      return {
        nodeId: candidate.id,
        label: candidate.label,
        artifact: candidateRuntime?.artifact ?? null,
        preview,
        current: candidateRuntime?.artifact !== null && candidateRuntime?.artifact !== undefined,
      };
    });

    return (
      <ImageReviewModal
        label={node.label}
        candidates={candidates}
        activeNodeId={nodeId}
        manual={manual}
        waitingApproval={waitingApproval}
        hasAiOriginal={props.hasAiOriginal === true}
        readOnly={props.readOnly === true}
        {...(sourceLabel === undefined ? {} : { sourceLabel })}
        onSelect={(id) => {
          if (id !== nodeId) {
            props.onDecision(id, 'branch_select', {
              idempotencyKey: `review-select-${id}-${String(Date.now())}`,
              selectedBranchNodeId: id,
            });
          }
        }}
        onApprove={(id) => approve(id)}
        onReject={(id, instruction) => reject(id, instruction)}
        onReplace={props.onReplace}
        onRestore={props.onRestore}
        onClose={props.onClose}
        busy={props.busy}
      />
    );
  }

  if (media === 'audio' || media === 'video') {
    const mediaView = artifactPreviewView({
      media,
      sizeBytes: preview?.sizeBytes ?? runtime?.artifact?.sizeBytes ?? 0,
      ...(runtime?.artifactUrl === undefined ? {} : { artifactUrl: runtime.artifactUrl }),
      ...(preview === undefined ? {} : { preview }),
    });
    return (
      <MediaReviewModal
        label={node.label}
        media={media}
        url={mediaView.mediaUrl ?? preview?.url}
        {...(mediaView.fileName === undefined ? {} : { fileName: mediaView.fileName })}
        sizeLabel={mediaView.sizeLabel}
        manual={manual}
        waitingApproval={waitingApproval}
        hasAiOriginal={props.hasAiOriginal === true}
        readOnly={props.readOnly === true}
        {...(sourceLabel === undefined ? {} : { sourceLabel })}
        busy={props.busy}
        onApprove={() => approve(nodeId)}
        onReject={(instruction) => reject(nodeId, instruction)}
        onReplace={(file) => props.onReplace(nodeId, file)}
        onRestore={() => props.onRestore(nodeId)}
        onClose={props.onClose}
      />
    );
  }

  const fileView = artifactPreviewView({
    media: media ?? 'bundle',
    sizeBytes: preview?.sizeBytes ?? runtime?.artifact?.sizeBytes ?? 0,
    ...(runtime?.artifactUrl === undefined ? {} : { artifactUrl: runtime.artifactUrl }),
    ...(runtime?.artifact?.summary === undefined ? {} : { summary: runtime.artifact.summary }),
    ...(preview === undefined ? {} : { preview }),
  });
  if (fileView.kind === 'file') {
    return (
      <FileReviewModal
        label={node.label}
        url={preview?.url ?? runtime?.artifactUrl}
        fileName={fileView.fileName ?? node.label}
        sizeLabel={fileView.sizeLabel}
        {...(preview?.items?.[0]?.mimeType === undefined ? {} : { mimeType: preview.items[0].mimeType })}
        manual={manual}
        waitingApproval={waitingApproval}
        hasAiOriginal={props.hasAiOriginal === true}
        readOnly={props.readOnly === true}
        {...(sourceLabel === undefined ? {} : { sourceLabel })}
        busy={props.busy}
        onApprove={() => approve(nodeId)}
        onReject={(instruction) => reject(nodeId, instruction)}
        onReplace={(file) => props.onReplace(nodeId, file)}
        onRestore={() => props.onRestore(nodeId)}
        onClose={props.onClose}
      />
    );
  }

  if (isJsonArtifact) {
    return (
      <JsonReviewModal
        label={node.label}
        text={preview?.text ?? (preview?.json === undefined ? '' : JSON.stringify(preview.json, null, 2))}
        manual={manual}
        waitingApproval={waitingApproval}
        readOnly={props.readOnly === true}
        {...(previewError === undefined ? {} : { previewError })}
        onRetryPreview={() => {
          if (currentArtifactId !== undefined) {
            requestedText.current.add(`${run?.runId ?? ''}:${currentArtifactId}`);
          }
          onRetryPreview(nodeId);
        }}
        upstream={upstream}
        sharedSettings={props.sharedSettings}
        {...(props.sharedAssets === undefined ? {} : { sharedAssets: props.sharedAssets })}
        {...(sourceLabel === undefined ? {} : { sourceLabel })}
        onChange={(text) => props.onChange(nodeId, text)}
        onApprove={() => approve(nodeId)}
        onReject={(instruction) => reject(nodeId, instruction)}
        onSaveOnly={() => props.onSaveOnly(nodeId)}
        onRestore={() => props.onRestore(nodeId)}
        onClose={props.onClose}
        busy={props.busy}
        {...(props.initialTab === undefined ? {} : { initialTab: props.initialTab })}
        aiOriginal={props.aiOriginal ?? null}
        hasAiOriginal={props.hasAiOriginal === true}
        {...(props.aiOriginalLoading === undefined
          ? {}
          : { aiOriginalLoading: props.aiOriginalLoading })}
      />
    );
  }

  if (isTextArtifact) {
    return (
      <TextReviewModal
        label={node.label}
        text={preview?.text ?? ''}
        media={media}
        manual={manual}
        waitingApproval={waitingApproval}
        readOnly={props.readOnly === true}
        {...(previewError === undefined ? {} : { previewError })}
        onRetryPreview={() => {
          if (currentArtifactId !== undefined) {
            requestedText.current.add(`${run?.runId ?? ''}:${currentArtifactId}`);
          }
          onRetryPreview(nodeId);
        }}
        upstream={upstream}
        sharedSettings={props.sharedSettings}
        {...(props.sharedAssets === undefined ? {} : { sharedAssets: props.sharedAssets })}
        {...(sourceLabel === undefined ? {} : { sourceLabel })}
        onChange={(text) => props.onChange(nodeId, text)}
        onApprove={() => approve(nodeId)}
        onReject={(instruction) => reject(nodeId, instruction)}
        onSaveOnly={() => props.onSaveOnly(nodeId)}
        onRestore={() => props.onRestore(nodeId)}
        onClose={props.onClose}
        busy={props.busy}
        {...(props.initialTab === undefined ? {} : { initialTab: props.initialTab })}
        aiOriginal={props.aiOriginal ?? null}
        hasAiOriginal={props.hasAiOriginal === true}
        {...(props.aiOriginalLoading === undefined
          ? {}
          : { aiOriginalLoading: props.aiOriginalLoading })}
        {...(props.draftKey === undefined ? {} : { draftKey: props.draftKey })}
      />
    );
  }

  return null;
}
