import type { BipartiteEdge, GraphNode } from '@secondloop/core';

/**
 * One set of image artifacts that share a producer step and therefore can be compared
 * side by side.
 *
 * A step that emitted several images produced alternatives — the operator picks one or
 * compares them before committing. Grouping by the producer is what turns "the graph has
 * four image cards" into "this step gave you four options", which is the question the
 * comparison surface answers.
 */
export interface ImageCandidateGroup {
  /** The step that produced every artifact in `nodeIds`. */
  producerStepId: string;
  /** Image artifact node ids of that step, in graph order, without duplicates. */
  nodeIds: string[];
}

/**
 * Group the graph's image artifacts by the step that produced them.
 *
 * An artifact's producer is the source of the `step_to_artifact` edge that lands on it: a
 * step may write several output artifacts, and each is a candidate for the same comparison.
 * Only `image` media take part — prose, JSON and files have no side-by-side story here — and
 * an artifact with no producer edge is dropped, because there is nothing to compare it with.
 *
 * `branchCandidatesByNode` folds a checkpoint's listed candidate ids into its owner's
 * producer group. The run view knows the options a branch decision offers before the sibling
 * edges exist on the saved graph, so passing them here keeps an awaiting-approval card and
 * its options in one group instead of two half-groups.
 */
export function groupImageCandidates(
  nodes: readonly GraphNode[],
  edges: readonly BipartiteEdge[],
  branchCandidatesByNode: Readonly<Record<string, readonly string[]>> = {},
): ImageCandidateGroup[] {
  const mediaByArtifact = new Map<string, string>();
  for (const node of nodes) {
    if (node.nodeType === 'artifact') mediaByArtifact.set(node.id, node.dataType.media);
  }

  const producerByArtifact = new Map<string, string>();
  for (const edge of edges) {
    if (edge.direction === 'step_to_artifact') producerByArtifact.set(edge.target, edge.source);
  }

  // Keep producer order stable (first appearance in the node list) so the returned groups —
  // and the cards drawn from them — do not reshuffle between renders.
  const producerOrder: string[] = [];
  const idsByProducer = new Map<string, string[]>();
  const add = (producerStepId: string, artifactId: string): void => {
    let ids = idsByProducer.get(producerStepId);
    if (ids === undefined) {
      ids = [];
      idsByProducer.set(producerStepId, ids);
      producerOrder.push(producerStepId);
    }
    if (!ids.includes(artifactId)) ids.push(artifactId);
  };

  for (const node of nodes) {
    if (node.nodeType !== 'artifact' || node.dataType.media !== 'image') continue;
    const producer = producerByArtifact.get(node.id);
    if (producer === undefined) continue;
    add(producer, node.id);
  }

  for (const [ownerId, candidates] of Object.entries(branchCandidatesByNode)) {
    const ownerProducer = producerByArtifact.get(ownerId);
    if (ownerProducer === undefined) continue;
    for (const candidateId of candidates) {
      if (mediaByArtifact.get(candidateId) !== 'image') continue;
      add(ownerProducer, candidateId);
    }
  }

  return producerOrder.map((producerStepId) => ({
    producerStepId,
    nodeIds: idsByProducer.get(producerStepId) ?? [],
  }));
}

/**
 * The comparison group an artifact belongs to, or `undefined` when it is not an image
 * candidate. A single-member group is a real group — the caller decides that one option is
 * not worth a comparison button — so this does not hide it.
 */
export function groupForArtifact(
  groups: readonly ImageCandidateGroup[],
  artifactId: string,
): ImageCandidateGroup | undefined {
  return groups.find((group) => group.nodeIds.includes(artifactId));
}

/** How many image options the artifact's producer offers; `0` when it is not an image candidate. */
export function branchCandidateCount(
  groups: readonly ImageCandidateGroup[],
  artifactId: string,
): number {
  return groupForArtifact(groups, artifactId)?.nodeIds.length ?? 0;
}
