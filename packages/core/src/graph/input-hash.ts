import type {
  ArtifactEnvelope,
  ArtifactNode,
  BlackboardSnapshot,
  GraphIR,
  McpServerMount,
  MediaKind,
  SecretRef,
  SharedAssetMeta,
  SharedParamMeta,
  SkillVariantOverride,
  StepNode,
} from '../contracts/graph.js';
import { canonicalJson, sha256Hex } from '../crypto/index.js';
import { normalizeBlackboard, secretParamKeys } from './blackboard.js';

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
  /**
   * Stable identity of what will actually run: `skill:<id>@<ver>`, `variant:<id>@<hash>`, `light:<mode>:<hash>`. */
  sourceIdentity: string;
  /** The step's effective config: skill-declared defaults already merged with overrides. */
  nodeConfig: Record<string, unknown>;
  blackboardContentHash: string;
  /** Soft-steer instructions folded into the next attempt, in application order. */
  humanRevisionInstructions: readonly string[];
  /** 0 for the first pass; incremented per quality-loop iteration. */
  loopIteration: number;
  /**
   * The step's effective model bindings, folded so a re-bound model (e.g. `mid-text` →
   * `mid-vision`) misses the cache instead of reusing the old model's artifact while the
   * snapshot claims the new model. Canonicalized like every other component; omitted callers
   * (and a step with no binding at all) keep the pre-#64 hash byte-identical.
   */
  modelBinding?: unknown;
  /**
   * The deterministic MCP binding folded into the hash (Issue #89). Canonicalized like every
   * other component; omitted callers (and every pre-#89 graph) keep the old hash byte-identical.
   * Folded as `{ serverId, toolName, configVersion, toolSchemaHash }` by the caller (WP2).
   */
  mcpBinding?: unknown;
  /**
   * Item-dimension identity (Issue #52 stage B). Derived by the runtime from the source item;
   * never on the canvas / in a mutation. Two runs of the same step over different items must
   * not share a cache entry even when everything else is byte-identical, so each is folded in
   * when present. Omitted by whole-step callers, keeping their hash byte-identical to before.
   */
  lineageId?: string;
  itemKey?: string;
  /**
   * 1-based attempt of an item, folded only from attempt 2 onwards (review P0-1).
   *
   * A rejection with no correction produces the same hash as the attempt it rejected, so the
   * retry would hit attempt 1's cache entry and be released carrying the bytes the operator
   * threw away. Attempt 1 is omitted so every existing cache key stays byte-identical.
   */
  attempt?: number;
  /** Hash of the concrete skill variant that actually ran, when one was used. */
  actualVariantHash?: string;
  /**
   * Cache namespace for trial/partial aggregates (Issue #52 stage B). Present only on a
   * trial aggregate so its bytes never satisfy a formal full-list cache lookup; omitted
   * everywhere else keeps existing hashes byte-identical.
   */
  trialNamespace?: string;
  /**
   * Cache namespace for an aggregate that deliberately dropped items (review P1-2).
   *
   * An excluded item leaves the fan-in by the operator's choice, so the aggregate covers a
   * subset of the list. Hashing only the retained items already separates two different
   * exclusion sets; this namespace additionally keeps a subset aggregate from ever satisfying a
   * full-list lookup, which is what would let a cache hit resurrect the excluded item.
   */
  partialNamespace?: string;
  /**
   * Cache namespace for a forced re-run of a step (Issue #68 D1). Folded only for nodes in the
   * run's `forceExecuteNodeIds`, with a fresh per-run token, so a forced re-execution writes a
   * new artifact row instead of overwriting the cached one through `(workspace_id, input_hash)`.
   */
  forcedRerunToken?: string;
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
      // `canonicalJson` drops `undefined` entries, so whole-step callers that omit these
      // produce exactly the pre-stage-B bytes while item callers fold their identity in.
      modelBinding: components.modelBinding,
      mcpBinding: components.mcpBinding,
      lineageId: components.lineageId,
      itemKey: components.itemKey,
      attempt:
        components.attempt !== undefined && components.attempt > 1
          ? components.attempt
          : undefined,
      actualVariantHash: components.actualVariantHash,
      trialNamespace: components.trialNamespace,
      partialNamespace: components.partialNamespace,
      forcedRerunToken: components.forcedRerunToken,
    }),
  );
}

/**
 * The hash of a draft-private skill variant that actually ran, or `undefined` for a public
 * skill / light step. Folded into an item's `inputHash` so two variants of the same item never
 * share a cache entry even when the node identity and config are identical.
 */
export function actualVariantHash(node: StepNode): string | undefined {
  const variant = node.skillRef?.variant;
  if (variant === undefined) return undefined;
  return skillVariantHash(variant);
}

/**
 * The hash identifying one concrete variant body (Issue #52 stage B).
 *
 * The single definition of "which variant ran": `actualVariantHash` derives it from a node,
 * a run item records it in `run_items.variant_hash`, and a runtime hot-inheritance override
 * stores it so the scheduler can compare a recorded variant with the draft without re-deriving
 * it from a graph it did not load. Two implementations would let a cache key and a trace record
 * disagree about the same body.
 */
export function skillVariantHash(variant: SkillVariantOverride): string {
  const scripts = variant.scripts;
  const hasScripts = scripts !== undefined && Object.keys(scripts).length > 0;
  return sha256Hex(
    canonicalJson({
      body: variant.skillMarkdown,
      ...(hasScripts ? { scripts } : {}),
      inputs: variant.inputs,
      outputs: variant.outputs,
    }),
  );
}

/**
 * The cache-identity suffix for a `kind:'skill'` step's dynamic MCP mounts (Issue #93).
 *
 * Only the *mount scope* — the set of servers and each one's `allowedTools` — matters for the
 * cache: a different set of mounted servers or a narrowed tool range must miss the cache, while
 * per-tool schemas are intentionally not the step's concern here. Servers are sorted by
 * `serverId` and each `allowedTools` list is sorted, then hashed, so merely reordering the
 * mounts is byte-identical. Returns `''` when no server is mounted, so every pre-#93 skill step
 * keeps its exact old `sourceIdentity`.
 */
function mcpServersSuffix(servers: readonly McpServerMount[] | undefined): string {
  if (servers === undefined || servers.length === 0) return '';
  const canonical = [...servers]
    .map((mount) => ({
      serverId: mount.serverId,
      allowedTools:
        mount.allowedTools === undefined ? undefined : [...mount.allowedTools].sort(),
    }))
    .sort((left, right) => left.serverId.localeCompare(right.serverId));
  return `#mcp:${sha256Hex(canonicalJson(canonical))}`;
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

  if (node.kind === 'mcp') {
    // Issue #89 WP2: fold the deterministic binding into the source identity — the target
    // server/tool and a stable hash of the interpolated-arguments shape. The tool's schema
    // version and the server's config version are frozen separately (see `mcpBinding` on
    // `InputHashComponents`, sourced from `runs.mcp_snapshot`) so a draft authored before a
    // tool upgrade and the frozen run that captured that upgrade still resolve a cache miss
    // for the exact same reason a variant body does.
    const binding = node.mcp;
    if (binding === undefined) return 'mcp:missing';
    const argsHash = sha256Hex(canonicalJson(binding.arguments ?? {}));
    return `mcp:${binding.serverId}:${binding.toolName}:${argsHash}`;
  }
  const ref = node.skillRef;
  if (ref === undefined) return 'skill:missing';
  const variant = ref.variant;
  if (variant !== undefined) {
    // `scripts` joins the fingerprint only when the map is non-empty (Issue #42): a variant
    // authored before companion scripts existed must hash byte-identically to the old
    // `{ body, inputs, outputs }` form so its cached artifacts stay hits.
    const scripts = variant.scripts;
    const hasScripts = scripts !== undefined && Object.keys(scripts).length > 0;
    const base = `variant:${variant.baseSkillId}@${variant.baseSkillVersion}:${sha256Hex(
      canonicalJson({
        body: variant.skillMarkdown,
        ...(hasScripts ? { scripts } : {}),
        inputs: variant.inputs,
        outputs: variant.outputs,
      }),
    )}`;
    return base + mcpServersSuffix(node.mcpServers);
  }
  return `skill:${ref.skillId}@${ref.skillVersion}` + mcpServersSuffix(node.mcpServers);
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
 * The V2 pieces that extend a blackboard hash beyond the v1 `entries` + `assetUris`.
 *
 * All of these are optional so the two-argument call sites keep producing the exact v1 hash
 * they always did (`sha256Hex({ entries, assetUris })`), which is what keeps old drafts' cached
 * `contentHash` compatible.
 */
export interface BlackboardHashExtras {
  params?: readonly SharedParamMeta[];
  secretRefs?: Record<string, SecretRef>;
  assets?: readonly SharedAssetMeta[];
}

function extrasSecretKeys(extras: BlackboardHashExtras): Set<string> {
  const keys = new Set<string>();
  for (const param of extras.params ?? []) if (param.secret) keys.add(param.key);
  if (extras.secretRefs !== undefined) {
    for (const key of Object.keys(extras.secretRefs)) keys.add(key);
  }
  return keys;
}

/**
 * Hash a blackboard snapshot from its entries and asset URIs.
 *
 * The stored `contentHash` is trusted only when the caller froze the snapshot; a caller
 * that just mutated `entries` must recompute, otherwise a stale hash would make a changed
 * blackboard hit the cache.
 *
 * The optional `extras` fold in the V2 fields (Issue #33): parameter metadata (never a
 * sensitive plaintext), only the `version` of each secret ref, and each asset's identity +
 * `contentSha256`/`uploaded` state. When `extras` is omitted the result is byte-identical to
 * the v1 hash. Entries whose key is sensitive are always excluded so a plaintext can never
 * reach the hash.
 */
export function computeBlackboardContentHash(
  entries: Record<string, unknown>,
  assetUris: Record<string, string>,
  extras?: BlackboardHashExtras,
): string {
  if (extras === undefined) {
    return sha256Hex(canonicalJson({ entries, assetUris }));
  }

  const secretKeys = extrasSecretKeys(extras);
  const safeEntries: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(entries)) {
    if (secretKeys.has(key)) continue;
    safeEntries[key] = value;
  }
  const params = (extras.params ?? [])
    .map((param) => ({ key: param.key, type: param.type ?? 'string', secret: param.secret }))
    .sort((left, right) => left.key.localeCompare(right.key));
  const secretVersions: Record<string, number> = {};
  for (const [key, ref] of Object.entries(extras.secretRefs ?? {})) {
    secretVersions[key] = ref.version;
  }
  const assets = (extras.assets ?? [])
    .map((asset) => ({
      slotId: asset.slotId,
      uploaded: asset.uploaded,
      contentSha256: asset.contentSha256 ?? null,
    }))
    .sort((left, right) => left.slotId.localeCompare(right.slotId));

  return sha256Hex(
    canonicalJson({ entries: safeEntries, assetUris, params, secretRefs: secretVersions, assets }),
  );
}

/** The explicit `{{param:key}}` / `{{asset:name}}` references a single step makes. */
export interface BlackboardReferenceSet {
  params?: Iterable<string>;
  assets?: Iterable<string>;
}

/**
 * The per-step blackboard hash used inside a step's `inputHash` (Issue #33 caching rules).
 *
 * Everything that is globally injected into every step's context is covered for every step —
 * non-sensitive `entries`, all uploaded asset identities/`contentSha256`, and parameter
 * metadata — so changing a brand tone or swapping a reference image invalidates the whole
 * unlocked downstream subtree.
 *
 * The one thing that must *not* leak across steps is a sensitive secret: its `version` enters
 * the hash only when the step explicitly references that key, so re-filling a secret only
 * re-runs the steps that name it.
 *
 * Sensitive plaintext is never in `entries`; any such key is filtered defensively so it can
 * never reach the hash regardless.
 */
export function computeReferencedBlackboardHash(
  snapshot: BlackboardSnapshot,
  refs: BlackboardReferenceSet = {},
): string {
  const normalized = normalizeBlackboard(snapshot);
  const secretKeys = secretParamKeys(normalized);

  const safeEntries: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(normalized.entries)) {
    if (secretKeys.has(key)) continue;
    safeEntries[key] = value;
  }

  const params = normalized.params
    .map((param) => ({ key: param.key, type: param.type ?? 'string', secret: param.secret }))
    .sort((left, right) => left.key.localeCompare(right.key));
  const assets = normalized.assets
    .map((asset) => ({
      slotId: asset.slotId,
      uploaded: asset.uploaded,
      contentSha256: asset.contentSha256 ?? null,
    }))
    .sort((left, right) => left.slotId.localeCompare(right.slotId));

  const referencedSecretVersions: Record<string, number> = {};
  for (const key of [...refs.params ?? []].sort()) {
    const ref = normalized.secretRefs[key];
    if (ref !== undefined) referencedSecretVersions[key] = ref.version;
  }

  return sha256Hex(
    canonicalJson({
      entries: safeEntries,
      assetUris: normalized.assetUris,
      params,
      assets,
      secretRefs: referencedSecretVersions,
    }),
  );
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
