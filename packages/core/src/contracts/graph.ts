/**
 * The M1.5 typed bipartite graph.
 *
 * Two kinds of node are first class and nothing else is: an `ArtifactNode` is a piece of
 * data (an entry material, an intermediate product, or a marked deliverable), and a
 * `StepNode` is the work that turns artifacts into artifacts. The global blackboard is
 * not a node — it is side state shared by every step, kept out of the canvas so that
 * editing one entry material invalidates only its own downstream subtree.
 *
 * The shape is frozen here rather than in the interpreter because three consumers must
 * agree on it byte for byte: the browser bundle, the control plane, and the cloud build.
 */

/** The carrier of an artifact. Layer 1 of the two-layer type contract. */
export type MediaKind = 'markdown' | 'text' | 'json' | 'image' | 'audio' | 'video' | 'bundle';

/**
 * The pre-M1.5 name for `MediaKind`, kept because the sandbox harness, the output-manifest
 * collector and every `SKILL.md`'s `manifest.json` example use it. It is the same closed
 * set, so an alias is honest; a second type would let the two drift.
 */
export type ArtifactType = MediaKind;

/** Whether a port carries one value or a list of them. Layer 1, like `media`. */
export type Cardinality = 'single' | 'list';

/** The primitive kind of one field inside a structured (`json`) artifact. */
export type FieldKind = 'string' | 'number' | 'boolean' | 'array' | 'object';

/**
 * The two-layer type contract of an artifact.
 *
 * Layer 1 (`media` + `cardinality`) decides whether two ports may be connected at all.
 * Layer 2 (`semanticTag`, `requiredFields`, `mediaConstraints`) decides whether the
 * connection is actually usable — a mismatch there is a warning, not a hard block,
 * because a human may know the producer does emit the field even though it did not
 * declare it.
 */
export interface DataTypeSpec {
  media: MediaKind;
  cardinality: Cardinality;
  /** Free-form semantic contract, e.g. "xhs-note". Matched when both sides declare one. */
  semanticTag?: string;
  /** Fields a downstream step needs to find in a structured artifact. */
  requiredFields?: Record<string, FieldKind>;
  mediaConstraints?: {
    /** e.g. "3:4". Compared as a literal; no ratio arithmetic is implied. */
    aspectRatio?: string;
    mimeTypes?: string[];
  };
}

/**
 * One declared input or output of a step.
 *
 * `slot` is both the graph-side binding key and the sandbox-side directory name
 * (`/workspace/input/upstream/<slot>/`), which is why it is validated as a single safe
 * path segment rather than trusted.
 */
export interface PortSpec {
  slot: string;
  label: string;
  required: boolean;
  dataType: DataTypeSpec;
}

/** Execution tier is decided by the step's source and is read-only on the canvas. */
export type ExecutionTier = 'fast' | 'agentic';

export type EdgeKind = 'data' | 'branch' | 'loop' | 'prune';

/**
 * Which way an edge runs.
 *
 * `data`, `branch` and `prune` edges are strictly bipartite: they carry (or condition)
 * an artifact between the two node kinds, never between two nodes of the same kind.
 * A `loop` edge is control flow, not data — it points from a quality-check step back at
 * the artifact it wants regenerated, so it stays `step_to_artifact` too.
 */
export type EdgeDirection = 'artifact_to_step' | 'step_to_artifact';

/**
 * An artifact: the only thing that can be an entry material, an intermediate product, or
 * a deliverable. Being explicit about `deliverable` is what keeps a branch endpoint from
 * being mistaken for the thing the user actually wanted.
 */
export interface ArtifactNode {
  id: string;
  nodeType: 'artifact';
  label: string;
  dataType: DataTypeSpec;
  /** Persisted human decision point: the run parks here once the artifact exists. */
  requiresApproval?: boolean;
  /** Explicitly marked as a final deliverable. Never inferred from graph shape. */
  deliverable?: boolean;
  /** Only meaningful on an entry artifact (one with no incoming edge). */
  sourceInput?: SourceInput;
}

/**
 * One file attached to an entry's source input.
 *
 * An entry card is more than a text box: an operator may attach supporting files (a brief,
 * a reference image, a data sheet) alongside the typed text. Each attachment is described
 * here and its bytes live behind `assetUri`; `id`, `name`, `mimeType` and `sizeBytes` are
 * display/packaging metadata, not part of the artifact's identity.
 */
export interface SourceAttachment {
  /** Stable within the source input; lets the UI add/remove one without renumbering. */
  id?: string;
  assetUri: string;
  name?: string;
  mimeType?: string;
  sizeBytes?: number;
}

/**
 * The value an entry artifact starts a run with.
 *
 * `attachments` is the modern multi-file shape. `assetUri` is the pre-M1.5 single-file form,
 * kept so an old draft restored from jsonb still reads back as one attachment. New code must
 * go through {@link sourceInputAttachments} rather than counting the two fields separately,
 * or a graph that carries both would double-count a single file.
 */
export interface SourceInput {
  value?: unknown;
  /** @deprecated single legacy attachment; prefer `attachments`. */
  assetUri?: string;
  attachments?: SourceAttachment[];
}

/**
 * Read a source input's attachments regardless of which shape wrote them.
 *
 * `attachments` wins when present (an explicit list is the authority). Otherwise a lone
 * `assetUri` is reported as a one-element list, so every consumer — hashing, packaging, the
 * UI — sees the same "zero or more files" model without branching on legacy drafts.
 */
export function sourceInputAttachments(input: SourceInput | undefined): SourceAttachment[] {
  if (input === undefined) return [];
  if (input.attachments !== undefined) return input.attachments;
  if (input.assetUri !== undefined) return [{ assetUri: input.assetUri }];
  return [];
}

/** The three deterministic glue actions a light step may perform. */
export type LightTransformOp = 'extract_fields' | 'merge_inputs' | 'format_transform';

/**
 * A private, draft-scoped copy of a public skill.
 *
 * Public `skills/` stays read-only while a canvas is edited, so two graphs that both use
 * `xhs-note-writer` cannot corrupt each other. Any change to the instructions or the port
 * contract produces one of these; the body and the ports are both folded into the
 * step's `inputHash`, which is what makes a variant reproducible.
 */
export interface SkillVariantOverride {
  baseSkillId: string;
  baseSkillVersion: string;
  /** Stable within the draft; travels with the draft's revision history. */
  variantId: string;
  /** The derived SKILL.md body. Part of the hash, not a display detail. */
  skillMarkdown: string;
  inputs: PortSpec[];
  outputs: PortSpec[];
}

/**
 * A step: the only executable node kind.
 *
 * `kind: 'skill'` binds a public skill or a draft-private variant of one.
 * `kind: 'light'` is the directory-free glue form — one inline prompt, or one of three
 * deterministic data actions. There is deliberately no third form: arbitrary scripts and
 * general control-flow operators are out of scope for this milestone.
 */
export interface StepNode {
  id: string;
  nodeType: 'step';
  label: string;
  kind: 'skill' | 'light';
  /** Derived from the execution source; the canvas shows it and never edits it. */
  executionTier: ExecutionTier;
  skillRef?: {
    skillId: string;
    skillVersion: string;
    variant?: SkillVariantOverride;
  };
  lightSpec?: {
    mode: 'inline_prompt' | 'builtin_transform';
    /** `inline_prompt` only: run as a single fast-tier model turn. */
    prompt?: string;
    /** `builtin_transform` only: a closed set, executed deterministically. */
    transformOp?: LightTransformOp;
    transformConfig?: Record<string, unknown>;
  };
  inputs: PortSpec[];
  outputs: PortSpec[];
  /** Overrides of the skill's declared config defaults. */
  config: Record<string, unknown>;
  budget: NodeBudget;
}

export type GraphNode = ArtifactNode | StepNode;

/**
 * One connection. Which endpoint names a port depends on the direction: an
 * `artifact_to_step` edge binds the target step's input slot, a `step_to_artifact` edge
 * binds the source step's output slot.
 */
export interface BipartiteEdge {
  id: string;
  source: string;
  target: string;
  direction: EdgeDirection;
  slot: string;
  kind: EdgeKind;
  /** Restricted expression key for quality loops and conditional routing. */
  condition?: string;
  /** Required when kind === 'loop'; the hard ceiling is 20. */
  maxIterations?: number;
}

/**
 * The frozen orchestration contract.
 *
 * Entry nodes are not stored: an artifact with no incoming edge *is* an entry material.
 * Deriving it removes a field that could disagree with the edges it describes.
 */
export interface GraphIR {
  graphId: string;
  version: number;
  nodes: GraphNode[];
  edges: BipartiteEdge[];
  blackboardSchemaVersion: number;
}

export type CanvasStreamEventKind =
  | 'node_queued'
  | 'node_started'
  | 'assistant_delta'
  | 'tool_start'
  | 'tool_update'
  | 'tool_end'
  | 'steering_applied'
  /**
   * A human pause is pending. `payload.checkpointKind` names which kind: the three browser
   * kinds (`browser_login` / `local_network_access` / `sensitive_action`) or the step kinds
   * {@link StepCheckpointKind} (`stalled` since Issue #23 WP2, `operator_takeover` reserved
   * for WP4). A `stalled` payload carries `stallReason`, `recentActions`, `currentUrl?`,
   * `browserSessionId?` and `deadlineAtMs` (now + the unattended timeout).
   */
  | 'checkpoint_waiting'
  /**
   * A cumulative token soft limit was crossed for one step (Issue #23 WP1).
   *
   * Payload convention: `{ runId, nodeId, attempt, tokens, softLimit, hardLimit }`. WP2
   * turns this into the 2A soft-pause prompt; WP1 only publishes the signal.
   */
  | 'budget_soft_exceeded'
  /**
   * A browser click is about to land at a normalized viewport coordinate (Issue #26).
   *
   * Emitted by the gateway for `browser_click` / `browser_click_at` so Live Watch can draw
   * a transient target highlight. Payload is {@link BrowserPointerPayload}. Never surfaces
   * in model-visible tool results; consumers filter strictly by `browserSessionId`.
   */
  | 'browser_pointer'
  /**
   * A previously published browser checkpoint was answered or abandoned.
   *
   * Payload convention: `{ checkpointId, checkpointKind, decision, nodeId?, attempt? }`
   * (payload stays `Record<string, unknown>`; the server and canvas match on `checkpointId`
   * to clear the waiting badge/card without waiting for the step's artifact).
   */
  | 'checkpoint_resolved'
  /**
   * A browser session for a running step was created (Issue #23 WP3, "即建即见").
   *
   * Published the moment `ensureSession` returns a brand-new container, so the canvas can
   * open a read-only Live Watch for the running step without waiting for a checkpoint. Payload
   * convention: `{ browserSessionId, currentUrl? }`; the `nodeId`/`attempt` are the step's,
   * carried on the event envelope.
   */
  | 'browser_session_started'
  /**
   * The runtime switched a job from multimodal to text-only because the model rejected an
   * image (Issue #25 Cap1). Payload convention: `{ reason }` (a plain Chinese explanation).
   * The node's execution record renders it so a real downgrade is never silent.
   */
  | 'vision_downgraded'
  | 'artifact_ready'
  | 'artifact_edited'
  | 'node_failed'
  | 'node_aborted'
  | 'node_skipped';

export type ApprovalDecision = 'approve' | 'reject' | 'branch_select';

/**
 * How much of the graph a re-run covers.
 *
 * `single` recomputes only the node the operator pointed at and leaves everything
 * downstream showing the result of the previous attempt; `downstream` continues through
 * them. They are different intents — "redo this one card so I can compare attempts" versus
 * "redo this and everything that consumed it" — and the second one costs real money, so it
 * is a choice rather than an inference. `downstream` is the default because it is what a
 * re-run meant before the field existed.
 */
export type RerunScope = 'single' | 'downstream';

export type SandboxResultStatus = 'succeeded' | 'failed' | 'timed_out' | 'aborted';

export type LifecycleMode = 'ephemeral' | 'session_reuse';

export type ReservationReleaseReason = 'failed' | 'aborted' | 'timed_out' | 'cache_hit';

export interface NodeBudget {
  /**
   * @deprecated The execution layer ignores this field since Issue #23 WP1.
   *
   * Retained only so old graphs (and the graph-mutation contract) keep validating. A step
   * has no fixed step ceiling; runaway cost is bounded by cumulative token limits and the
   * active wall-clock, not by a count of tool calls.
   */
  maxSteps: number;
  /** Single-request output cap passed to the provider's `max_tokens`. */
  maxTokens: number;
  /**
   * Cumulative prompt+completion token soft limit for the whole step (all requests).
   *
   * Crossing it raises the `budget_soft_exceeded` signal; the hard stop is
   * {@link STEP_TOKEN_HARD_LIMIT_FACTOR} times this value. Absent falls back to
   * `SECONDLOOP_STEP_MAX_TOTAL_TOKENS` and then {@link DEFAULT_STEP_MAX_TOTAL_TOKENS}.
   */
  maxTotalTokens?: number;
  /** Active execution wall-clock, excluding time paused for human intervention. */
  timeoutSec: number;
}

/** Default cumulative token soft limit for one step (1.5M tokens). */
export const DEFAULT_STEP_MAX_TOTAL_TOKENS = 1_500_000;

/** The hard stop is this multiple of the soft limit (2.25M tokens by default). */
export const STEP_TOKEN_HARD_LIMIT_FACTOR = 1.5;

/** Default active execution wall-clock for one step, excluding human-wait pauses. */
export const DEFAULT_STEP_ACTIVE_WALLCLOCK_SEC = 900;

/** Env override for {@link DEFAULT_STEP_MAX_TOTAL_TOKENS}. */
export const STEP_MAX_TOTAL_TOKENS_ENV = 'SECONDLOOP_STEP_MAX_TOTAL_TOKENS';

/** Env override for {@link DEFAULT_STEP_ACTIVE_WALLCLOCK_SEC}. */
export const STEP_MAX_ACTIVE_WALLCLOCK_SEC_ENV = 'SECONDLOOP_STEP_MAX_ACTIVE_WALLCLOCK_SEC';

export interface BlackboardSnapshot {
  version: number;
  /** SHA256 of canonicalized JSON plus the hashes of every referenced asset. */
  contentHash: string;
  entries: Record<string, unknown>;
  assetUris: Record<string, string>;
}

export interface ArtifactEnvelope {
  artifactId: string;
  runId: string;
  /** The artifact *node* this envelope fills, not the step that produced it. */
  nodeId: string;
  attempt: number;
  /**
   * SHA256 over sortedUpstreamArtifactHashes + execution source identity +
   * effectiveNodeConfig + blackboardContentHash + humanRevisionInstructions +
   * loopIteration.
   */
  inputHash: string;
  /** The artifact's carrier. Same closed set as `DataTypeSpec.media`, named `type` here
   * because a Skill writes it into `manifest.json` and every existing package reads it. */
  type: MediaKind;
  /** Condensed summary for downstream Skills and result cards. */
  summary: string;
  /** IStorage object key — never a temporary signed URL. */
  storageUri: string;
  sizeBytes: number;
  manifestUri?: string;
  previewMeta?: Record<string, unknown>;
  /** `manual` marks an artifact a human edited or adopted instead of a step output;
   * `human_relay` marks an artifact a human supplied in place of a failed step's output. */
  origin?: 'run' | 'manual' | 'human_relay';
}

export interface ApprovalPayload {
  decision: ApprovalDecision;
  /** Required when decision === 'branch_select'. */
  selectedBranchNodeId?: string;
  annotations?: string;
  /** Folded into the next attempt's inputHash when a rejection re-runs the producer. */
  revisionInstruction?: string;
  /**
   * The manual version an operator saved while answering this checkpoint, if any.
   *
   * "Save edits and release" writes a `manual` row and then approves. Without carrying that
   * row back, the interpreter would keep the AI draft it parked on and resume downstream on
   * it, so the edit would show on the canvas but never reach the next step.
   */
  artifact?: ArtifactEnvelope;
  actorId: string;
  idempotencyKey: string;
}

export interface CanvasStreamEvent {
  runId: string;
  nodeId: string;
  attempt: number;
  /** Monotonic per Run; lets a reconnecting client replay with afterSeq. */
  seq: number;
  ts: number;
  kind: CanvasStreamEventKind;
  payload: Record<string, unknown>;
}

/**
 * Payload of a `browser_pointer` canvas event (Issue #26).
 *
 * Coordinates are normalized to the viewport (`0..1`), so the front-end can map them onto
 * the decoded frame's natural size regardless of the read-only hub (960×600) versus the
 * interactive bridge (1280×800). `vw`/`vh` record the viewport pixel size at click time for
 * cross-checking.
 */
export interface BrowserPointerPayload {
  browserSessionId: string;
  /** Which tool produced the pointer: ref click or vision coordinate click. */
  tool: 'browser_click' | 'browser_click_at';
  /** Normalized x in the viewport, 0..1 from the left edge. */
  nx: number;
  /** Normalized y in the viewport, 0..1 from the top edge. */
  ny: number;
  /** Viewport width in CSS pixels at click time. */
  vw: number;
  /** Viewport height in CSS pixels at click time. */
  vh: number;
  /** MCP tool-call id, when the caller wants to correlate the highlight with a log row. */
  toolCallId?: string;
}

export interface UsageReport {
  promptTokens: number;
  completionTokens: number;
  sandboxSeconds: number;
  modelCalls: number;
  /**
   * Wall-clock time the step took, as the harness measured it.
   *
   * `sandboxSeconds` is time inside the container, which is zero for a step that never got
   * one (an LLM-only step, a cache hit). The card shows elapsed time, so it needs this:
   * without it the duration was visible while the stream was live and gone after a refresh,
   * which is the one thing the step card is supposed to survive.
   */
  durationMs?: number;
  estimatedCostUsdMicros?: number;
}

export interface OutputManifestArtifact {
  /** Relative path inside /workspace/output only; path traversal is rejected. */
  relativePath: string;
  type: MediaKind;
  mimeType: string;
  previewMeta?: Record<string, unknown>;
}

export interface OutputManifest {
  schemaVersion: 1;
  summary: string;
  artifacts: OutputManifestArtifact[];
  metrics: UsageReport & {
    stepsUsed: number;
    durationMs: number;
  };
}
