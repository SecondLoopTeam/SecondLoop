import type {
  BipartiteEdge,
  DataTypeSpec,
  ExecutionTier,
  GraphNode,
  LightTransformOp,
  McpServerMount,
  McpStepBinding,
  MediaKind,
  PortSpec,
  SharedAssetMeta,
  SharedParamMeta,
  SkillVariantOverride,
  SourceAttachment,
  StepModelBinding,
} from './graph.js';
import type { SkillPackageDiff } from './skill-evolution.js';

/**
 * Graph mutations and the diagnostics they produce.
 *
 * The canvas and the workbench's built-in agent share exactly these primitives: a
 * hand-drag that adds an edge and a natural-language instruction that adds one both end
 * up here, so there is one implementation of "what a legal change is" instead of two that
 * drift. Everything is plain JSON in and plain JSON out — no class instances, no
 * frontend coupling — which is what keeps a thin MCP wrapper possible later.
 */

/** How well a connection satisfies the two-layer type contract. */
export type TypeMatchState = 'valid' | 'warning' | 'incompatible';

export interface TypeDiagnostic {
  /** `null` when the problem is a node in isolation rather than a connection. */
  edgeId: string | null;
  nodeId?: string;
  state: TypeMatchState;
  /** Operator-facing explanation; never a bare error code. */
  message: string;
  /** Which layer failed, so the canvas can offer the right repair. */
  layer: 'media' | 'cardinality' | 'fields' | 'media_constraints' | 'slot';
  /** The fields the downstream step declared and the upstream type does not carry. */
  missingFields?: string[];
}

export interface NodeTypeDiagnostic {
  nodeId: string;
  state: TypeMatchState;
  diagnostics: TypeDiagnostic[];
}

/**
 * The fields an `updateStep` mutation may patch.
 *
 * `executionTier` is optional so existing callers keep compiling; the provenance gate uses
 * it to align a step with the base skill's declared tier when a node switches to a base
 * plate (for example a light `fast` step becoming `browser-agent`).
 */
export interface UpdateStepPatch {
  label?: string;
  skillId?: string;
  skillVersion?: string;
  /**
   * Whole-object replacement of the node's private variant (`null` drops it).
   *
   * This is the one atomic edit that carries `{ skillMarkdown, scripts }` together:
   * `variant.scripts` is the authoritative whole set (see `SkillVariantOverride`), so
   * the supplied object's `scripts` replace the stored map outright — a file missing
   * from it is deleted. Omitting `scripts` on the supplied object therefore clears the
   * node's scripts, which is why a caller that only edits the body must carry the
   * existing `scripts` forward itself.
   */
  variant?: SkillVariantOverride | null;
  lightPrompt?: string;
  transformOp?: LightTransformOp;
  transformConfig?: Record<string, unknown>;
  inputs?: PortSpec[];
  outputs?: PortSpec[];
  config?: Record<string, unknown>;
  executionTier?: ExecutionTier;
  /**
   * Per-slot model bindings (Issue #63), patched slot by slot.
   *
   * - omitted: bindings unchanged;
   * - `null`: every slot returns to "follow the default" (always allowed, whoever asks);
   * - an object: only the slot keys it actually carries are edited. A slot whose value is
   *   `null`/`undefined` returns to "follow the default"; a slot object replaces that slot.
   *
   * The patch is validated at apply time against the model index and the requesting origin
   * (see `applyStepModelPatch`): a model id that does not exist or whose kind does not match
   * the slot is rejected, and an agent-originated patch may not overwrite a `user_selected`
   * slot.
   */
  models?: StepModelBinding | null;
  /**
   * Deterministic MCP binding (Issue #89). Supplying an object converts the step to
   * `kind: 'mcp'` and writes `mcp` onto the top-level `StepNode.mcp` field — never into
   * `config.mcp` (a batch that tries to double-write there is rejected). Omit it to leave the
   * binding untouched.
   */
  mcp?: McpStepBinding;
  /**
   * Dynamic MCP server mounts for a `kind:'skill'` step (Issue #93). Supplying an array writes it
   * onto the top-level `StepNode.mcpServers` field (never `config`). A `kind:'mcp'` step rejects
   * it: `mcp` and `mcpServers` are mutually exclusive. Omit to leave the mounts untouched.
   */
  mcpServers?: McpServerMount[];
  /**
   * Whether this step may reuse a cached result (Issue #93). A top-level execution switch that is
   * never written into `config`; omit to leave it untouched.
   */
  allowCache?: boolean;
  /**
   * How per-item work inside a fan-out step is scheduled (Issue #156). A top-level execution
   * switch written to `StepNode.itemExecutionMode`, never into `config`; omit to leave it
   * untouched.
   */
  itemExecutionMode?: 'parallel' | 'serial';
}

export type GraphMutationKind =
  | 'addArtifact'
  | 'addStep'
  | 'removeNode'
  | 'updateArtifactType'
  | 'updateStep'
  | 'forkSkillVariant'
  | 'promoteVariantToSkill'
  | 'exportLightToSkill'
  | 'connect'
  | 'disconnect'
  | 'setApproval'
  | 'setSourceInput'
  | 'setBlackboard';

/**
 * One atomic change.
 *
 * A batch of these is applied in order, and either the whole batch validates or nothing
 * lands — which is what makes "preview the diff, then apply" honest.
 */
export type GraphMutation =
  | { kind: 'addArtifact'; node: GraphNode & { nodeType: 'artifact' } }
  | { kind: 'addStep'; node: GraphNode & { nodeType: 'step' } }
  | { kind: 'removeNode'; nodeId: string }
  | { kind: 'updateArtifactType'; nodeId: string; dataType: DataTypeSpec; label?: string }
  /**
   * Set the value an entry artifact starts a run with.
   *
   * The entry card is where an operator types what they want produced, and the value has to
   * live on the *node*: `sourceInput` is what the trigger reads to materialise the entry
   * artifact before the run function starts. Without a way to write it the entry stayed
   * empty and every downstream step ran on `{"error": "no topic"}` — the card looked
   * editable, the graph looked wired, and nothing reached the model.
   */
  | { kind: 'setSourceInput'; nodeId: string; value?: unknown; assetUri?: string; attachments?: SourceAttachment[] }
  | {
      kind: 'updateStep';
      nodeId: string;
      patch: UpdateStepPatch;
    }
  | {
      kind: 'forkSkillVariant';
      nodeId: string;
      /** The derived body. Everything else is taken from the node and its skill. */
      skillMarkdown: string;
      /**
       * The variant's companion scripts (whole set, Issue #42). Omitted keeps whatever the
       * node's existing variant carried; `{}` clears them; a supplied map replaces them.
       */
      scripts?: Record<string, string>;
      inputs?: PortSpec[];
      outputs?: PortSpec[];
    }
  | {
      kind: 'promoteVariantToSkill';
      nodeId: string;
      /** Name of the public skill to write. The control plane owns the write itself. */
      targetSkillId: string;
    }
  | { kind: 'exportLightToSkill'; nodeId: string; targetSkillId: string }
  | {
      kind: 'connect';
      edge: Pick<BipartiteEdge, 'source' | 'target' | 'slot'> & {
        kind?: BipartiteEdge['kind'];
        condition?: string;
        maxIterations?: number;
        id?: string;
        /**
         * Requested fan-out *intent* only (Issue #52 stage B). `element` asks to process each
         * source list item individually; the applied graph stores `fanout: 'element'` only when
         * the endpoints are genuinely `list -> single`, otherwise it is downgraded to `whole`.
         * Omitted means `whole`, which keeps every pre-stage-B connection unchanged.
         */
        fanout?: BipartiteEdge['fanout'];
        /**
         * Intent bit: the outputs keep the source item's identity (`elementId`) so reordering
         * and filtered subsets stay traceable. Only meaningful with an `element` fan-out. It is
         * a boolean intent; a concrete lineage id is derived at runtime and never travels here.
         */
        lineageInherit?: boolean;
      };
    }
  | { kind: 'disconnect'; edgeId: string }
  | { kind: 'setApproval'; nodeId: string; requiresApproval: boolean; deliverable?: boolean }
  | {
      kind: 'setBlackboard';
      /** Merge these non-sensitive parameters into `entries`. */
      entries?: Record<string, unknown>;
      /** Merge these uploaded asset storage keys into `assetUris` (compat view). */
      assetUris?: Record<string, string>;
      /** Upsert these shared-parameter metadata rows (keyed by `key`). */
      params?: SharedParamMeta[];
      /** Upsert these shared assets (keyed by `slotId`), uploaded or not. */
      assets?: SharedAssetMeta[];
      /** Create/update pending "待上传" slots (`uploaded:false`), keyed by `slotId`. */
      assetSlots?: SharedAssetMeta[];
      /** Keys/slotIds to drop from entries, params and assets in the same batch. */
      removeKeys?: string[];
    };

/**
 * A structured, previewable description of what a batch changed.
 *
 * It is a value rather than a log line because the canvas highlights it: added and
 * modified nodes must be distinguishable from deleted ones, and a type change has to be
 * shown as before/after rather than as "node X modified".
 */
export interface GraphDiff {
  addedNodes: GraphNode[];
  removedNodeIds: string[];
  modifiedNodes: Array<{ nodeId: string; before: GraphNode; after: GraphNode }>;
  addedEdges: BipartiteEdge[];
  removedEdgeIds: string[];
  modifiedEdges: Array<{ edgeId: string; before: BipartiteEdge; after: BipartiteEdge }>;
  /** Variants created or replaced by this batch, keyed by the node that owns them. */
  variants: Array<{ nodeId: string; variantId: string; baseSkillId: string }>;
  /**
   * File-level variant package changes written by this batch (Issue #42): which scripts were
   * added/updated/removed and whether the `SKILL.md` body changed, one entry per affected
   * node. Optional so diff literals built before the field existed stay valid; every
   * `applyMutations` call fills it for a variant write.
   */
  variantChanges?: VariantPackageChange[];
  /** Skill packages a promotion or export wrote, for the confirmation panel. */
  promotedSkillIds: string[];
  blackboardChanged: boolean;
}

/** One variant package a mutation batch wrote, with its file-level change set. */
export interface VariantPackageChange {
  nodeId: string;
  variantId: string;
  packageDiff: SkillPackageDiff;
}

/** A media kind paired with the canonical extension a rendered artifact gets on disk. */
export const MEDIA_EXTENSIONS: Record<MediaKind, string> = {
  markdown: 'md',
  text: 'txt',
  json: 'json',
  image: 'png',
  audio: 'wav',
  video: 'mp4',
  bundle: 'zip',
};

export const MEDIA_MIME_TYPES: Record<MediaKind, string> = {
  markdown: 'text/markdown',
  text: 'text/plain',
  json: 'application/json',
  image: 'image/png',
  audio: 'audio/wav',
  video: 'video/mp4',
  bundle: 'application/zip',
};
