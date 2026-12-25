import type {
  ArtifactEnvelope,
  ArtifactItem,
  BipartiteEdge,
  GraphIR,
  StepNode,
  TrialScope,
} from '../contracts/graph.js';
import { canonicalJson, sha256Hex } from '../crypto/index.js';

/**
 * The runtime item dimension (Issue #52 stage B).
 *
 * Pure helpers shared by the planner, the interpreter and the run function. Nothing here
 * writes `itemKey`/`lineageId` back into the graph or a draft: those identities are derived
 * from the frozen snapshot at runtime, and a virtual node id (`<nodeId>#<itemKey>`) exists
 * only inside one execution.
 */

export const WHOLE_ITEM_KEY = '';

/** The runtime-only virtual id of one item of a step. Never stored on the canvas. */
export function virtualNodeId(nodeId: string, itemKey: string | undefined): string {
  if (itemKey === undefined || itemKey === '') return nodeId;
  return `${nodeId}#${itemKey}`;
}

export function isVirtualNodeId(id: string): boolean {
  return id.includes('#');
}

export function splitVirtualNodeId(id: string): { nodeId: string; itemKey: string } {
  const index = id.indexOf('#');
  if (index < 0) return { nodeId: id, itemKey: WHOLE_ITEM_KEY };
  return { nodeId: id.slice(0, index), itemKey: id.slice(index + 1) };
}

/** Composite key of one artifact row / seed entry in the item dimension. */
export function itemArtifactKey(nodeId: string, itemKey: string | undefined): string {
  return virtualNodeId(nodeId, itemKey);
}

/** The incoming edge that makes a step an element-fanout consumer, if any. */
export function elementSourceEdge(graph: GraphIR, stepId: string): BipartiteEdge | undefined {
  return graph.edges.find(
    (edge) =>
      edge.target === stepId &&
      edge.direction === 'artifact_to_step' &&
      edge.fanout === 'element',
  );
}

export function isElementStep(graph: GraphIR, stepId: string): boolean {
  return elementSourceEdge(graph, stepId) !== undefined;
}

/** The step that produces one artifact node through a real `data` edge, if any. */
function producerStepOfArtifact(graph: GraphIR, artifactNodeId: string): StepNode | undefined {
  const edge = graph.edges.find(
    (candidate) =>
      candidate.target === artifactNodeId &&
      candidate.direction === 'step_to_artifact' &&
      candidate.kind === 'data',
  );
  if (edge === undefined) return undefined;
  const node = graph.nodes.find((candidate) => candidate.id === edge.source);
  return node !== undefined && node.nodeType === 'step' ? node : undefined;
}

/**
 * The root source artifact node of a lineage.
 *
 * A list artifact produced by an element step inherits its source lineage, so the root is
 * found by walking back through element edges until reaching a list that is an entry or a
 * whole-step product. Two steps consuming the same root source therefore share one lineage.
 */
export function lineageRootArtifactNode(
  graph: GraphIR,
  sourceArtifactNodeId: string,
  seen: Set<string> = new Set(),
): string {
  if (seen.has(sourceArtifactNodeId)) return sourceArtifactNodeId;
  seen.add(sourceArtifactNodeId);
  const producer = producerStepOfArtifact(graph, sourceArtifactNodeId);
  if (producer === undefined) return sourceArtifactNodeId;
  const incoming = elementSourceEdge(graph, producer.id);
  if (incoming === undefined) return sourceArtifactNodeId;
  return lineageRootArtifactNode(graph, incoming.source, seen);
}

/**
 * The runtime `lineageId` for an element edge sourced at `sourceArtifactNodeId`.
 *
 * Derived from the root source artifact node plus the upstream lineage chain (the graph
 * topology), never from user input or a model. Stable across replays of the frozen graph.
 */
export function deriveLineageId(graph: GraphIR, sourceArtifactNodeId: string): string {
  const root = lineageRootArtifactNode(graph, sourceArtifactNodeId);
  return `lineage:${root}`;
}

/** The stable item key of one source item: its `elementId`. */
export function itemKeyOf(item: ArtifactItem): string {
  return item.elementId;
}

/** Slice a list artifact envelope down to one element, for a per-item upstream slot. */
export function sliceArtifactToItem(
  source: ArtifactEnvelope,
  item: ArtifactItem,
): ArtifactEnvelope {
  // The item hash covers both the source artifact hash and the item's own identity/payload,
  // so changing one item only invalidates that item while two identical-content items under
  // different elementIds still never collide.
  const itemHash = sha256Hex(
    canonicalJson({
      source: source.inputHash,
      elementId: item.elementId,
      title: item.title,
      payloadRef: item.payloadRef,
      inline: item.inline,
      thumbnail: item.thumbnail,
    }),
  );
  return {
    ...source,
    artifactId: `${source.artifactId}#${item.elementId}`,
    inputHash: itemHash,
    items: [item],
    summary: item.title ?? source.summary,
  };
}

/**
 * Apply a trial scope to a source list's items (Issue #52 stage B).
 *
 * `firstN` takes the first `n` in source order; `sample` takes `n` items chosen by a
 * deterministic hash ranking (so an Inngest replay selects the same slice); `specific` keeps
 * exactly the named keys in source order. Never random: a trial's slice must be reproducible.
 */
export function applyTrialScope(
  items: readonly ArtifactItem[],
  scope: TrialScope | undefined,
): { items: ArtifactItem[]; truncated: boolean } {
  if (scope === undefined || scope.mode === 'all') {
    return { items: [...items], truncated: false };
  }
  if (scope.mode === 'specific' || scope.mode === 'selected') {
    const keys = new Set(scope.itemKeys ?? []);
    const selected = items.filter((item) => keys.has(item.elementId));
    return { items: selected, truncated: selected.length < items.length };
  }
  const requested = scope.mode === 'single' ? 1 : scope.n;
  const n =
    requested !== undefined && Number.isFinite(requested) && requested > 0
      ? Math.floor(requested)
      : 1;
  if (items.length <= n) return { items: [...items], truncated: false };
  if (scope.mode === 'firstN' || scope.mode === 'first_n' || scope.mode === 'single') {
    return { items: items.slice(0, n), truncated: true };
  }
  // Deterministic sample: rank by hash(elementId), take the n smallest, then restore source
  // order so downstream list order stays predictable.
  const ranked = [...items].sort((left, right) => {
    const hl = sha256Hex(left.elementId);
    const hr = sha256Hex(right.elementId);
    return hl === hr ? left.elementId.localeCompare(right.elementId) : hl.localeCompare(hr);
  });
  const chosen = new Set(ranked.slice(0, n).map((item) => item.elementId));
  return { items: items.filter((item) => chosen.has(item.elementId)), truncated: true };
}

/**
 * Restrict an element step to a retry seed set (the failed item keys of a previous run).
 * Omitted/empty means every item is in scope.
 */
export function applyItemSeed(
  items: readonly ArtifactItem[],
  seedKeys: readonly string[] | undefined,
): ArtifactItem[] {
  if (seedKeys === undefined || seedKeys.length === 0) return [...items];
  const keys = new Set(seedKeys);
  return items.filter((item) => keys.has(item.elementId));
}

/** The element items of an artifact envelope, or an empty list. */
export function itemsOfArtifact(artifact: ArtifactEnvelope | undefined): ArtifactItem[] {
  return artifact?.items ?? [];
}

/**
 * Materialise a raw list body (a JSON array) into its per-element rows.
 *
 * A list-producing step writes a JSON array but has no notion of `elementId`; the item
 * dimension needs one id per row so a downstream fan-out can address and re-run a single
 * entry. The id must be reproducible: the same entry keeps its id across re-runs, sample
 * trials and single-item retries, even when the list is reordered, so it is derived from the
 * entry's canonical content rather than its position. Two byte-identical entries are
 * disambiguated by occurrence order so they still get two distinct ids (a value that appears
 * twice cannot be told apart by content alone).
 */
export function materializeListItems(entries: readonly unknown[]): ArtifactItem[] {
  const occurrences = new Map<string, number>();
  const items: ArtifactItem[] = [];
  for (const entry of entries) {
    const digest = sha256Hex(canonicalJson(entry)).slice(0, 16);
    const occurrence = (occurrences.get(digest) ?? 0) + 1;
    occurrences.set(digest, occurrence);
    items.push({
      elementId: occurrence === 1 ? digest : `${digest}-${String(occurrence)}`,
      inline: entry,
    });
  }
  return items;
}

/**
 * Resolve the artifact that carries the element items for a source artifact node.
 *
 * When the immediate source is produced by an element step its aggregate may not exist yet
 * at planning time, so we walk back to the root list artifact that is already available.
 */
export function resolveElementSourceArtifact(
  graph: GraphIR,
  sourceArtifactNodeId: string,
  artifactsByNode: ReadonlyMap<string, ArtifactEnvelope>,
): { artifact: ArtifactEnvelope; nodeId: string } | undefined {
  const direct = artifactsByNode.get(sourceArtifactNodeId);
  if (direct !== undefined) return { artifact: direct, nodeId: sourceArtifactNodeId };
  const root = lineageRootArtifactNode(graph, sourceArtifactNodeId);
  const rootArtifact = artifactsByNode.get(root);
  return rootArtifact === undefined ? undefined : { artifact: rootArtifact, nodeId: root };
}

/**
 * The lineage output validation mode declared by an executor's artifact metadata.
 *
 * `one_to_one` is the fail-closed default (every source id must appear exactly once);
 * a filtering step declares `subset` and passes `filteredCount`/`totalCount` through.
 */
export function lineageMetaOf(artifact: ArtifactEnvelope | undefined): {
  mode: 'one_to_one' | 'subset';
  filteredCount?: number;
  totalCount?: number;
} {
  const meta = (artifact?.previewMeta ?? {}) as Record<string, unknown>;
  const mode = meta['lineageMode'] === 'subset' ? 'subset' : 'one_to_one';
  const filteredCount =
    typeof meta['filteredCount'] === 'number' ? meta['filteredCount'] : undefined;
  const totalCount = typeof meta['totalCount'] === 'number' ? meta['totalCount'] : undefined;
  return {
    mode,
    ...(filteredCount === undefined ? {} : { filteredCount }),
    ...(totalCount === undefined ? {} : { totalCount }),
  };
}
