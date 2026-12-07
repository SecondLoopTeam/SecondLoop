import { useEffect, useRef } from 'react';
import type { ArtifactPreviewResponse, GraphIR, RunView } from '@secondloop/core';
import { ImageReviewModal } from './ImageReviewModal.js';
import { TextReviewModal } from './TextReviewModal.js';
import { FileReviewModal } from './FileReviewModal.js';
import { artifactPreviewView } from '@secondloop/ui-canvas';

/**
 * Media whose full-screen review is "read the body and edit it".
 *
 * JSON belongs here: a note or a brief is a JSON document in this pipeline, and the card's
 * key-fields view is a summary. Leaving it out meant the card offered a 全屏审校 button that
 * did nothing at all — the dispatcher fell through every branch and returned `null`, so the
 * click was swallowed with no error and no modal.
 */
const REVIEWABLE_AS_TEXT: ReadonlySet<string> = new Set(['markdown', 'text', 'json']);

/**
 * Which review modal an artifact gets.
 *
 * The choice is by *media*, not by node type or by a flag: an image artifact is reviewed by
 * looking at pictures and a text artifact by reading and editing words, and there is no
 * third kind. Anything that is neither (a bundle, an audio clip) has no review modal at all —
 * the card's own buttons are the whole interface for those, because "approve this MP3" needs
 * no larger surface than the card.
 *
 * Keeping the dispatch in one small component means neither modal knows the other exists.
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
}

export function ReviewModal(props: ReviewModalProps) {
  const { nodeId, graph, run, previews, previewErrors, onLoadPreview, onRetryPreview } = props;
  const node = graph.nodes.find((candidate) => candidate.id === nodeId);
  const runtime = run?.nodes.find((candidate) => candidate.nodeId === nodeId);
  const preview = previews[nodeId];
  const previewError = previewErrors[nodeId];
  const isTextArtifact =
    node?.nodeType === 'artifact' && REVIEWABLE_AS_TEXT.has(node.dataType.media);
  const isImageArtifact = node?.nodeType === 'artifact' && node.dataType.media === 'image';
  const currentArtifactId = run?.nodes.find((candidate) => candidate.nodeId === nodeId)?.artifact
    ?.artifactId;
  const requestedText = useRef<Set<string>>(new Set());
  const requestedImages = useRef<Set<string>>(new Set());

  // Esc closes every review modal: they are full-screen and the close button is a corner
  // away from where the operator is reading.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') props.onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [props.onClose]);

  useEffect(() => {
    // JSON is reviewed as text: its preview already carries the decoded body, and the
    // key-fields view on the card is a summary, not something an operator can edit against.
    if (!isTextArtifact) return;
    if (preview?.text !== undefined) return;
    if (previewError !== undefined) return;
    if (currentArtifactId === undefined) return;
    const key = `${run?.runId ?? ''}:${currentArtifactId}`;
    if (requestedText.current.has(key)) return;
    requestedText.current.add(key);
    onLoadPreview(nodeId);
  }, [
    currentArtifactId,
    isTextArtifact,
    nodeId,
    preview?.text,
    previewError,
    onLoadPreview,
    run?.runId,
  ]);

  /*
   * An image branch reviews by comparison, so every candidate needs its picture. Only text
   * previews used to be fetched, which left the losing candidates as blank panels reading
   * "暂无图片" beside the one real image — the operator cannot pick between what they
   * cannot see. Guarded on `url` so the effect settles once each candidate has loaded.
   */
  useEffect(() => {
    if (!isImageArtifact) return;
    const producer = graph.edges
      .filter((edge) => edge.target === nodeId)
      .map((edge) => edge.source);
    for (const sibling of graph.nodes) {
      if (sibling.nodeType !== 'artifact' || sibling.dataType.media !== 'image') continue;
      const sharesProducer = graph.edges.some(
        (edge) => edge.target === sibling.id && producer.includes(edge.source),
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
  }, [graph, isImageArtifact, nodeId, previews, previewErrors, onLoadPreview, run]);

  if (node === undefined || node.nodeType !== 'artifact') return null;

  const manual = runtime?.artifact?.origin === 'manual';

  if (node.dataType.media === 'image') {
    /*
     * Every sibling artifact of the same *label family* is a candidate. That is the fork
     * rule the graph already uses: branches produce artifacts that share a step and differ
     * by candidate id, so the alternatives are the artifacts whose producing step matches.
     */
    const producer = graph.edges
      .filter((edge) => edge.target === nodeId)
      .map((edge) => edge.source);

    const siblings = graph.nodes.filter(
      (candidate) =>
        candidate.nodeType === 'artifact' &&
        candidate.dataType.media === 'image' &&
        graph.edges.some(
          (edge) => edge.target === candidate.id && producer.includes(edge.source),
        ),
    );
    const candidates = (siblings.length === 0 ? [node] : siblings).map((candidate) => {
      const candidateRuntime = run?.nodes.find((entry) => entry.nodeId === candidate.id);
      return {
        nodeId: candidate.id,
        label: candidate.label,
        artifact: candidateRuntime?.artifact ?? null,
        preview: props.previews[candidate.id] ?? null,
        current: candidateRuntime?.artifact !== null && candidateRuntime?.artifact !== undefined,
      };
    });

    return (
      <ImageReviewModal
        label={node.label}
        candidates={candidates}
        activeNodeId={nodeId}
        manual={manual}
        onSelect={(id) => {
          if (id !== nodeId) props.onDecision(id, 'branch_select', {
            idempotencyKey: `review-select-${id}-${String(Date.now())}`,
            selectedBranchNodeId: id,
          });
        }}
        onApprove={(id) =>
          props.onDecision(id, 'approve', {
            idempotencyKey: `review-approve-${id}-${String(Date.now())}`,
          })
        }
        onReject={(id, instruction) =>
          props.onDecision(id, 'reject', {
            idempotencyKey: `review-reject-${id}-${String(Date.now())}`,
            revisionInstruction: instruction === '' ? '请重做这一版' : instruction,
          })
        }
        onReplace={props.onReplace}
        onRestore={props.onRestore}
        onClose={props.onClose}
        busy={props.busy}
      />
    );
  }

  /*
   * A file artifact (a PDF today) reviews in the browser's own viewer. It has no text to
   * edit and no group of pictures to compare, so the only faithful preview is the document
   * itself.
   */
  const fileView = artifactPreviewView({
    media: node.dataType.media,
    sizeBytes: preview?.sizeBytes ?? runtime?.artifact?.sizeBytes ?? 0,
    ...(runtime?.artifact?.summary === undefined ? {} : { summary: runtime.artifact.summary }),
    ...(preview === undefined ? {} : { preview }),
  });
  if (fileView.kind === 'file') {
    return (
      <FileReviewModal
        label={node.label}
        url={preview?.url}
        fileName={fileView.fileName ?? node.label}
        sizeLabel={fileView.sizeLabel}
        manual={manual}
        completed={runtime?.state === 'succeeded' && !runtime.awaitingApproval}
        busy={props.busy}
        onApprove={() =>
          props.onDecision(nodeId, 'approve', {
            idempotencyKey: `review-approve-${nodeId}-${String(Date.now())}`,
          })
        }
        onReject={() =>
          props.onDecision(nodeId, 'reject', {
            idempotencyKey: `review-reject-${nodeId}-${String(Date.now())}`,
            revisionInstruction: '请重做这一版',
          })
        }
        onClose={props.onClose}
      />
    );
  }

  if (REVIEWABLE_AS_TEXT.has(node.dataType.media)) {
    // The upstream material a text review is judged against: the artifacts feeding this
    // step, flattened to label plus a short body.
    const upstream = graph.edges
      .filter((edge) => edge.target === nodeId)
      .map((edge) => graph.nodes.find((candidate) => candidate.id === edge.source))
      .filter((candidate): candidate is NonNullable<typeof candidate> => candidate !== undefined)
      .map((candidate) => ({
        label: candidate.label,
        value: props.previews[candidate.id]?.text?.slice(0, 240) ?? '（尚未读取正文）',
      }));

    return (
      <TextReviewModal
        label={node.label}
        text={preview?.text ?? ''}
        manual={manual}
        previewError={previewErrors[nodeId]}
        onRetryPreview={() => {
          if (currentArtifactId !== undefined) {
            requestedText.current.add(`${run?.runId ?? ''}:${currentArtifactId}`);
          }
          onRetryPreview(nodeId);
        }}
        upstream={upstream}
        sharedSettings={props.sharedSettings}
        completed={runtime?.state === 'succeeded' && !runtime.awaitingApproval}
        onChange={(text) => props.onChange(nodeId, text)}
        onApprove={() =>
          props.onDecision(nodeId, 'approve', {
            idempotencyKey: `review-approve-${nodeId}-${String(Date.now())}`,
          })
        }
        onReject={() =>
          props.onDecision(nodeId, 'reject', {
            idempotencyKey: `review-reject-${nodeId}-${String(Date.now())}`,
            revisionInstruction: '请重做这一版',
          })
        }
        onSaveOnly={() => props.onSaveOnly(nodeId)}
        onRestore={() => props.onRestore(nodeId)}
        onClose={props.onClose}
        busy={props.busy}
      />
    );
  }

  return null;
}
