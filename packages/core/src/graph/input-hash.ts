import type { ArtifactEnvelope, GraphIR, SkillNode } from '../contracts/graph.js';
import { canonicalJson, sha256Hex } from '../crypto/index.js';

/**
 * The multi-dimensional `inputHash` from the plan.
 *
 * The point is invalidation precision: a change to *any* of these seven inputs
 * must miss the cache, and a change to nothing must hit it. Two consequences drive
 * the shape below:
 *
 * - Upstream hashes are sorted, so re-ordering fan-in edges does not invalidate
 *   a node whose actual inputs are unchanged.
 * - Every component is canonicalized, so a config that round-tripped through
 *   jsonb hashes identically to the object the user typed.
 */
export interface InputHashComponents {
  /** `ArtifactEnvelope.inputHash` of every upstream artifact. Order-insensitive. */
  upstreamArtifactHashes: readonly string[];
  skillId: string;
  skillVersion: string;
  /** The node's effective config: graph-level config already merged with overrides. */
  nodeConfig: Record<string, unknown>;
  blackboardContentHash: string;
  /** Soft-steer instructions folded into the next attempt, in application order. */
  humanRevisionInstructions: readonly string[];
  /** 0 for the first pass; incremented per quality-loop iteration. */
  loopIteration: number;
}

export function computeInputHash(components: InputHashComponents): string {
  const sortedUpstream = [...components.upstreamArtifactHashes].sort();
  return sha256Hex(
    canonicalJson({
      upstream: sortedUpstream,
      skillId: components.skillId,
      skillVersion: components.skillVersion,
      nodeConfig: components.nodeConfig,
      blackboardContentHash: components.blackboardContentHash,
      revisionInstructions: components.humanRevisionInstructions,
      loopIteration: components.loopIteration,
    }),
  );
}

/** Resolve the config a node actually runs with: skill defaults overlaid by node overrides. */
export function effectiveNodeConfig(node: SkillNode): Record<string, unknown> {
  return node.config;
}

/**
 * Hash a blackboard snapshot from its entries and asset URIs.
 *
 * The stored `contentHash` is trusted only when the caller froze the snapshot;
 * a caller that just mutated `entries` must recompute, otherwise a stale hash
 * would make a changed blackboard hit the cache.
 */
export function computeBlackboardContentHash(
  entries: Record<string, unknown>,
  assetUris: Record<string, string>,
): string {
  return sha256Hex(canonicalJson({ entries, assetUris }));
}

/** Collect the input hashes of the upstream artifacts feeding one input slot. */
export function groupUpstreamByInputSlot(
  graph: GraphIR,
  nodeId: string,
  artifactsByNode: ReadonlyMap<string, ArtifactEnvelope>,
): Map<string, ArtifactEnvelope[]> {
  const slots = new Map<string, ArtifactEnvelope[]>();
  for (const edge of graph.edges) {
    if (edge.target !== nodeId) continue;
    // `data` and `branch` edges carry artifacts: a branch edge is a data edge that
    // additionally marks its target as one alternative a human may choose. `loop`
    // and `prune` are pure control flow and carry nothing.
    if (edge.kind !== 'data' && edge.kind !== 'branch') continue;
    const artifact = artifactsByNode.get(edge.source);
    if (artifact === undefined) continue;
    const existing = slots.get(edge.inputSlot);
    if (existing) existing.push(artifact);
    else slots.set(edge.inputSlot, [artifact]);
  }
  return slots;
}
