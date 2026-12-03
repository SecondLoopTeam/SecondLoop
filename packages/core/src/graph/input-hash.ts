import type {
  ArtifactEnvelope,
  ArtifactNode,
  GraphIR,
  MediaKind,
  StepNode,
} from '../contracts/graph.js';
import { canonicalJson, sha256Hex } from '../crypto/index.js';

/**
 * The multi-dimensional `inputHash`.
 *
 * The point is invalidation precision: a change to *any* of these inputs must miss the
 * cache, and a change to nothing must hit it. Two consequences drive the shape below:
 *
 * - Upstream hashes are sorted, so re-ordering fan-in edges does not invalidate a node
 *   whose actual inputs are unchanged.
 * - Every component is canonicalized, so a config that round-tripped through jsonb hashes
 *   identically to the object the user typed.
 *
 * The execution source identity is a single string rather than a skill id and version:
 * a light step has no skill, and a private variant has a *body* that matters as much as
 * the id it derives from. Folding the variant body in is what makes "the operator edited
 * this step's instructions" invalidate exactly that step and its subtree.
 */
export interface InputHashComponents {
  /** `ArtifactEnvelope.inputHash` of every upstream artifact. Order-insensitive. */
  upstreamArtifactHashes: readonly string[];
  /** Stable identity of what will actually run: `skill:<id>@<ver>`, `variant:<id>@<hash>`, `light:<mode>:<hash>`. */
  sourceIdentity: string;
  /** The step's effective config: skill-declared defaults already merged with overrides. */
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
      sourceIdentity: components.sourceIdentity,
      nodeConfig: components.nodeConfig,
      blackboardContentHash: components.blackboardContentHash,
      revisionInstructions: components.humanRevisionInstructions,
      loopIteration: components.loopIteration,
    }),
  );
}

/**
 * The identity string of whatever a step will run.
 *
 * A private variant hashes its *body*, not just its id: two drafts that forked the same
 * public skill and then diverged must not share a cache entry, and the variant id alone
 * (`<nodeId>-variant`) is identical in both.
 */
export function stepSourceIdentity(node: StepNode): string {
  if (node.kind === 'light') {
    const spec = node.lightSpec;
    if (spec === undefined) return 'light:missing';
    if (spec.mode === 'inline_prompt') {
      return `light:prompt:${sha256Hex(canonicalJson({ prompt: spec.prompt ?? '' }))}`;
    }
    return `light:transform:${sha256Hex(
      canonicalJson({
        op: spec.transformOp ?? '',
        config: spec.transformConfig ?? {},
      }),
    )}`;
  }

  const ref = node.skillRef;
  if (ref === undefined) return 'skill:missing';
  const variant = ref.variant;
  if (variant !== undefined) {
    return `variant:${variant.baseSkillId}@${variant.baseSkillVersion}:${sha256Hex(
      canonicalJson({
        body: variant.skillMarkdown,
        inputs: variant.inputs,
        outputs: variant.outputs,
      }),
    )}`;
  }
  return `skill:${ref.skillId}@${ref.skillVersion}`;
}

/**
 * The config a step actually runs with.
 *
 * The skill's declared defaults are overlaid by the step's own overrides. Kept as a
 * function here rather than read off the node so the planner and the executor cannot
 * disagree about which value won: a mismatch would produce a cache hit for a run that
 * would have executed differently.
 *
 * `defaults` comes from the parsed `SKILL.md` `configSchema`; the control plane owns that
 * parse, so this function takes the resolved map rather than importing the parser (which
 * lives in a Node-only package and must not enter `packages/core`).
 */
export function effectiveNodeConfig(
  node: StepNode,
  defaults: Record<string, unknown> = {},
): Record<string, unknown> {
  return { ...defaults, ...node.config };
}

/**
 * Hash a blackboard snapshot from its entries and asset URIs.
 *
 * The stored `contentHash` is trusted only when the caller froze the snapshot; a caller
 * that just mutated `entries` must recompute, otherwise a stale hash would make a changed
 * blackboard hit the cache.
 */
export function computeBlackboardContentHash(
  entries: Record<string, unknown>,
  assetUris: Record<string, string>,
): string {
  return sha256Hex(canonicalJson({ entries, assetUris }));
}

/**
 * Collect the upstream artifacts feeding one step, grouped by input slot.
 *
 * Only `data` and `branch` edges carry a value: a `branch` edge is a data edge that
 * additionally marks its target as one alternative a human may choose between. `loop` and
 * `prune` are pure control flow and carry nothing, so including them here would make a
 * step's input hash depend on a decision rather than on its inputs.
 */
export function groupUpstreamByInputSlot(
  graph: GraphIR,
  nodeId: string,
  artifactsByNode: ReadonlyMap<string, ArtifactEnvelope>,
): Map<string, ArtifactEnvelope[]> {
  const slots = new Map<string, ArtifactEnvelope[]>();
  for (const edge of graph.edges) {
    if (edge.target !== nodeId) continue;
    if (edge.kind !== 'data' && edge.kind !== 'branch') continue;
    const artifact = artifactsByNode.get(edge.source);
    if (artifact === undefined) continue;
    const existing = slots.get(edge.slot);
    if (existing) existing.push(artifact);
    else slots.set(edge.slot, [artifact]);
  }
  return slots;
}

/**
 * The media kinds a step can produce, from its declared output ports.
 *
 * Used by the bidirectional-linking state machine to answer "can this step be made to
 * emit an image at all?" before proposing an adaptation that could never work.
 */
export function stepOutputMedia(node: StepNode): MediaKind[] {
  return [...new Set(node.outputs.map((port) => port.dataType.media))];
}

/** The media kinds a step can consume. */
export function stepInputMedia(node: StepNode): MediaKind[] {
  return [...new Set(node.inputs.map((port) => port.dataType.media))];
}

/**
 * Whether a step is capable of emitting a given media kind without changing its
 * instructions — the "capability-preserving tweak" branch of the linking state machine.
 */
export function stepSupportsOutput(node: StepNode, media: MediaKind): boolean {
  return node.outputs.some((port) => port.dataType.media === media);
}

/**
 * The step that produces one artifact, if any.
 *
 * An artifact has exactly one producer by construction (the bipartite rule plus one output
 * port per slot), so a fan-in artifact reached from two steps is a malformed graph rather
 * than a merge point — which is what `validateGraph` reports.
 */
export function producerOf(graph: GraphIR, artifactId: string): StepNode | undefined {
  const edge = graph.edges.find(
    (candidate) => candidate.target === artifactId && candidate.direction === 'step_to_artifact',
  );
  if (edge === undefined) return undefined;
  const node = graph.nodes.find((candidate) => candidate.id === edge.source);
  return node?.nodeType === 'step' ? node : undefined;
}

/** The consumers of one artifact, in graph order. */
export function consumersOf(graph: GraphIR, artifactId: string): StepNode[] {
  return graph.edges
    .filter((edge) => edge.source === artifactId && edge.direction === 'artifact_to_step')
    .map((edge) => graph.nodes.find((node) => node.id === edge.target))
    .filter((node): node is StepNode => node?.nodeType === 'step');
}

/** Every artifact node, for callers that only need that half of the graph. */
export function artifactNodes(graph: GraphIR): ArtifactNode[] {
  return graph.nodes.filter((node): node is ArtifactNode => node.nodeType === 'artifact');
}

/** Every step node. */
export function stepNodes(graph: GraphIR): StepNode[] {
  return graph.nodes.filter((node): node is StepNode => node.nodeType === 'step');
}
