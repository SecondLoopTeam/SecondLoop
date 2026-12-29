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

import type { ReasoningEffort } from '../models/types.js';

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
  /**
   * Fields a downstream step needs to find in a structured artifact.
   *
   * A key is either a plain field name (`title`) or a field path addressing a field inside
   * an array element: the single canonical spelling is `videos[].link`, where `[]` means
   * "inside each element". Keys are compared case-insensitively after trimming. A downstream
   * requirement is satisfied only by an upstream declaration of the same path or a more
   * specific descendant path (`videos[].link` satisfies `videos`, and
   * `videos[].link.host` satisfies `videos[].link`); declaring only the parent `videos` does
   * NOT satisfy `videos[].link`.
   */
  requiredFields?: Record<string, FieldKind>;
  mediaConstraints?: {
    /** e.g. "3:4". Compared as a literal; no ratio arithmetic is implied. */
    aspectRatio?: string;
    mimeTypes?: string[];
  };
  /**
   * The declared type of one element when `cardinality` is `list` (Issue #52 stage B).
   *
   * When an `element`-fanout edge feeds this list into a per-item consumer, type checks run
   * against this element type (falling back to this spec's own media/fields when it is
   * absent). It is deliberately optional so a pre-stage-B list still reads back unchanged.
   */
  elementType?: DataTypeSpec;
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

/**
 * How a step reacts when some of its per-element work fails (Issue #52 stage B).
 *
 * `skip_failed` drops the failed elements; `keep_null` keeps their slots with a null result;
 * `pause_for_retry` parks the step so an operator can retry. A whole step (no per-element
 * fan-in) never needs it, so it lives as an optional field on {@link StepNode}.
 */
export type PartialFailurePolicy = 'skip_failed' | 'keep_null' | 'pause_for_retry';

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
  /**
   * The variant's companion `scripts/` files, keyed by file name (Issue #42).
   *
   * This map is the **authoritative whole set** for the variant — scripts are never overlaid
   * on the public skill's base directory and never expressed as a delta — so removing a key
   * deletes the script. Optional because a pre-Issue-#42 draft carries no scripts; when it is
   * absent or empty the step's source identity is byte-identical to the old fingerprint.
   * Non-empty scripts also auto-grant `run_skill_script` at run time (see
   * `SKILL_EVOLVE_TOOL_NAME` in `contracts/skill-evolution.ts`).
   */
  scripts?: Record<string, string>;
  inputs: PortSpec[];
  outputs: PortSpec[];
}

/**
 * One node's runtime effective variant, read at the moment a task actually starts.
 *
 * Issue #52 stage B (strategy B, hot inheritance): a running run never rewrites its frozen
 * `graphSnapshot`, so "the newest applied variant" for one `(runId, nodeId)` lives in a
 * per-run override record. The scheduler reads it exactly when an item leaves the queue and
 * folds `variantHash` into that item's `inputHash`; an item that has already started keeps
 * the snapshot variant it locked. `variantHash` is the same hash a run item records in
 * `run_items.variant_hash` (see `skillVariantHash`), so cache isolation and traceability read
 * the same number.
 */
export interface RuntimeVariantOverride {
  variantHash: string;
  variant: SkillVariantOverride;
}

/**
 * Where one step-level model binding came from.
 *
 * - `default`: no explicit model; the step follows the workspace default for that kind. The
 *   runtime applies ticket 1's 4B rule here (a light step runs the main agent's default llm at
 *   its lowest reasoning tier).
 * - `agent_recommended`: the main agent picked it while creating or editing the graph. A later
 *   agent edit may replace it.
 * - `user_selected`: the operator chose it in the node drawer. A later *agent* edit may not
 *   overwrite it (rejected at the mutation layer, see `applyStepModelPatch`); only an explicit
 *   request from the operator can change it.
 */
export type StepModelSource = 'default' | 'agent_recommended' | 'user_selected';

/**
 * The language-model slot of a step (Issue #63, 3A).
 *
 * `modelId` absent means "follow the default": the step then has no pinned model and the runtime
 * resolves the workspace default (light steps at the lowest reasoning tier, 4B).
 * `reasoningEffort`/`temperature` are single-step overrides that never leak into the global
 * settings.
 */
export interface StepLlmSlotBinding {
  /** `models.id`; absent = follow the default language model. */
  modelId?: string;
  reasoningEffort?: ReasoningEffort;
  temperature?: number;
  source: StepModelSource;
}

/**
 * A non-language model slot of a step: `image` today, `tts`/`asr`/`video` reserved (2A).
 *
 * Same shape as the language slot minus the per-step reasoning/temperature overrides, which have
 * no meaning for a media model.
 */
export interface StepMediaSlotBinding {
  /** `models.id`; absent = follow the default model of this kind. */
  modelId?: string;
  source: StepModelSource;
}

/**
 * A step's per-slot model bindings (Issue #63).
 *
 * Slots are additive: a pure language step binds only `llm`, a step that calls a `generate_image`
 * tool additionally binds `image`, and a deterministic `builtin_transform` step binds nothing.
 * `tts` / `asr` / `video` are declared now so the shape never needs a migration when those tools
 * land (2A); nothing reads them this cycle.
 *
 * The whole object is optional: a graph authored before the model centre carried no bindings at
 * all and must keep reading back unchanged. Legacy `config.model` is deliberately kept untouched
 * beside this field — see `resolveStepModels` for how the two are reconciled.
 */
export interface StepModelBinding {
  llm?: StepLlmSlotBinding;
  image?: StepMediaSlotBinding;
  /** Reserved for 2A: no UI, no runtime yet. */
  tts?: StepMediaSlotBinding;
  /** Reserved for 2A: no UI, no runtime yet. */
  asr?: StepMediaSlotBinding;
  /** Reserved for 2A: no UI, no runtime yet. */
  video?: StepMediaSlotBinding;
}

/**
 * The binding of a deterministic MCP step (Issue #89).
 *
 * The single canonical field (locked): a MCP step stores its configuration only here, on the
 * top-level `StepNode.mcp` — never in `config.mcp` / `effectiveConfig` — so the server URL or a
 * local command can never leak into a model prompt. `arguments` values may reuse the existing
 * interpolation syntax (`{{param:key}}` / `{{asset:name}}` / `{{env:KEY}}`); `noCache` forces a
 * live call every run (reusing the #68 `forcedRerunToken` mechanism).
 */
export interface McpStepBinding {
  serverId: string;
  toolName: string;
  arguments: Record<string, unknown>;
  noCache?: boolean;
}

/**
 * One dynamic MCP server mounted on a `kind: 'skill'` step (Issue #93).
 *
 * A skill step with `mcpServers` lets the model compose several tools of those servers via the
 * runtime's constant meta-tools, rather than a single fixed `kind: 'mcp'` call. `allowedTools`
 * narrows the server down to a subset of its tools; absent means "every operator-enabled tool".
 * The mount is a *top-level* field (never in `config` / `effectiveConfig`) so it cannot leak
 * into a prompt, and `kind: 'mcp'` uses `mcp` instead — the two are mutually exclusive.
 */
export interface McpServerMount {
  serverId: string;
  /** Tool names the step may call on this server; absent means all enabled tools. */
  allowedTools?: string[];
}

/**
 * A step: the only executable node kind.
 *
 * `kind: 'skill'` binds a public skill or a draft-private variant of one.
 * `kind: 'light'` is the directory-free glue form — one inline prompt, or one of three
 * deterministic data actions. `kind: 'mcp'` is a deterministic MCP tool call (Issue #89) whose
 * binding lives in {@link StepNode.mcp} and consumes zero model tokens.
 */
export interface StepNode {
  id: string;
  nodeType: 'step';
  label: string;
  kind: 'skill' | 'light' | 'mcp';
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
  /** How this step reacts when some of its per-element inputs fail (Issue #52 stage B). */
  partialFailurePolicy?: PartialFailurePolicy;
  /**
   * How per-item work inside a fan-out step is scheduled (Issue #156).
   *
   * `parallel` lets items run concurrently; `serial` runs one item at a time. Lives on the
   * top-level node, never in `config`; absent on legacy graphs and defaults at runtime.
   */
  itemExecutionMode?: 'parallel' | 'serial';
  /**
   * Per-slot model bindings (Issue #63). Absent = every slot follows the workspace default.
   *
   * Only `llm`/`image` are honoured this cycle; the remaining keys are reserved for 2A.
   */
  models?: StepModelBinding;
  /**
   * Deterministic MCP binding (Issue #89). Present only when `kind === 'mcp'`; the single
   * canonical home for a MCP step's server/tool/arguments (see {@link McpStepBinding}).
   */
  mcp?: McpStepBinding;
  /**
   * Dynamic MCP servers mounted on a `kind: 'skill'` step (Issue #93). Present only when
   * `kind === 'skill'`; at most one of `mcp`/`mcpServers` is ever set. Folded into the step's
   * cache identity (the mount scope), never into `config` (see {@link McpServerMount}).
   */
  mcpServers?: McpServerMount[];
  /**
   * Whether this step may reuse a cached result (Issue #93). An execution-time switch only —
   * it is deliberately NOT folded into `inputHash`, because toggling it must not invalidate the
   * cache it controls. Optional and absent on every legacy graph; defaults to not-allowed.
   */
  allowCache?: boolean;
  /** Optional; legacy graphs may omit it and the runtime falls back to defaults. */
  budget?: NodeBudget;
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
  /**
   * Optional explicit iteration cap for a `loop` edge. When omitted the loop runs until its
   * condition stops holding (Issue #30 removed the hard ceiling and default injection).
   */
  maxIterations?: number;
  /**
   * How a list edge fans out into its consumer (Issue #52 stage B).
   *
   * - `whole` (the default when omitted): the entire list is one value. This is the old-graph
   *   semantics, so leaving it absent never changes a pre-stage-B graph.
   * - `element`: each element of the source list is processed individually; type checks then
   *   run against the *element* type (`DataTypeSpec.elementType`, else the source's own
   *   media/requiredFields) rather than the list as a whole.
   */
  fanout?: 'element' | 'whole';
  /**
   * Intent bit for same-source derived output ids (Issue #52 stage B).
   *
   * When true, the artifacts produced from an `element` edge keep the source item's identity
   * — every output `items[].elementId` must be one of the source items' ids, which is what
   * makes reordering and filtered subsets checkable and lets a hallucinated id fail closed.
   * Only meaningful together with `fanout: 'element'`. It carries no concrete lineage id; the
   * runtime derives `lineageId`/`itemKey` and never puts them on the canvas.
   */
  lineageInherit?: boolean;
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
   * A human pause is pending. `payload.checkpointKind` names which kind: the browser kinds
   * (`browser_login` / `local_network_access` / `sensitive_action` / `account_selection` /
   * `challenge`) or the step kinds {@link StepCheckpointKind} (`stalled` since Issue #23 WP2,
   * `operator_takeover` reserved for WP4). A `stalled` payload carries `stallReason`,
   * `recentActions`, `currentUrl?`, `browserSessionId?` and `deadlineAtMs` (now + the
   * unattended timeout). A `challenge` payload carries `challengeKind` (slider / captcha / …),
   * `vendor?`, `confidence?`, `frameUrl?` (Issue #57 M5).
   */
  | 'checkpoint_waiting'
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
   * where `decision` is a {@link BrowserCheckpointDecision} (including the Issue #57 M5
   * `challenge_solved_trust` / `challenge_solved_once` outcomes). Payload stays
   * `Record<string, unknown>`; the server and canvas match on `checkpointId` to clear the
   * waiting badge/card without waiting for the step's artifact.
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
  /**
   * A deterministic challenge (slider / captcha / human-check) was detected on the page
   * (Issue #57 M5). Payload: `{ sessionId, kind, vendor?, confidence?, frameUrl?, url?,
   * siteDomain? }`. Drives the amber "安全验证接管" bar; never enters the model's tool result.
   */
  | 'challenge_detected'
  /**
   * A detected challenge was resolved by a human (Issue #57 M5). Payload:
   * `{ sessionId, method: 'human', decision, trustSaved, vendor? }` where `decision` is
   * `'challenge_solved_trust' | 'challenge_solved_once' | 'stopped'`.
   */
  | 'challenge_resolution'
  /**
   * A sticky egress pool switched exit nodes and invalidated the site's device trust
   * (Issue #57 M3a). Payload: `{ sessionId, siteDomain, fromNodeId?, toNodeId? }`.
   */
  | 'proxy_identity_changed'
  /**
   * An item entered the shared browser queue and is waiting for a slot (Issue #156).
   *
   * Payload convention: `{ itemKey?, waitingAhead? }`; the event envelope carries the
   * step's `nodeId`/`attempt` and `itemKey`. `browser_queue_acquired` announces that the
   * item acquired the browser, and `browser_queue_abandoned` that it left the queue
   * without acquiring one.
   */
  | 'browser_queue_waiting'
  | 'browser_queue_acquired'
  | 'browser_queue_abandoned'
  /**
   * A desktop local browser window's lifecycle changed (Issue #183). Payload convention:
   * `{ sessionId, state, available, visible, platform?, reason?, frameStalled?,
   * stalledSinceMs? }`, derived from {@link BrowserWindowState}. Published only for
   * run-scoped sessions (a settings-page pre-login session has no run SSE) and consumed by
   * the canvas as an independent per-session state overlay, NOT as a checkpoint. Never
   * carries cookies, storage, a CDP endpoint or a user-data-dir path.
   */
  | 'browser_window_state'
  /**
   * A gateway-mediated MCP tool call started (Issue #93). Published before the tool runs so
   * the step's execution record can render the call timeline; payload carries the scrubbed
   * server/tool names and input summary. Paired with `mcp_tool_finished`.
   */
  | 'mcp_tool_started'
  /**
   * A gateway-mediated MCP tool call finished (Issue #93). Published after the tool returns
   * or throws; payload carries the scrubbed output/error summary and `durationMs`/`isError`.
   */
  | 'mcp_tool_finished'
  | 'artifact_ready'
  | 'artifact_edited'
  | 'node_failed'
  | 'node_aborted'
  | 'node_skipped';

export type ApprovalDecision = 'approve' | 'reject' | 'branch_select' | 'exclude';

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

/**
 * Legacy per-step execution budget (Issue #30 and the agent-limit removal).
 *
 * There is no step ceiling, cumulative token total, active wall-clock or single-request
 * output cap imposed by SecondLoop any more: the underlying model/harness decides. Legacy
 * graphs may still carry `maxTokens`, `maxSteps`, `maxTotalTokens` or `timeoutSec` in jsonb;
 * the runtime tolerates and ignores all of them (the gateway sends no `max_tokens`).
 */
export interface NodeBudget {
  /** Legacy single-request output cap; retained only so old graphs still type-check. Ignored. */
  maxTokens?: number;
}

/**
 * The value type of one shared parameter (Issue #33 V2 blackboard).
 *
 * Secret parameters are constrained to `string` at the storage layer: a JSON object cannot be
 * partially masked or interpolated unambiguously, so a sensitive value is always a scalar.
 */
export type SharedParamType = 'string' | 'number' | 'boolean' | 'json';

/**
 * Metadata for one shared parameter of the V2 blackboard.
 *
 * The value itself never lives in the snapshot JSON: a non-secret value rides in
 * {@link BlackboardSnapshot.entries}, while a secret value lives encrypted behind
 * {@link SecretRef} and only its `version`/`filled` state is echoed here. That physical split
 * is what keeps a sensitive plaintext out of every draft / run / undo JSON by construction.
 */
export interface SharedParamMeta {
  /** Stable key referenced from prompts as `{{param:key}}`. */
  key: string;
  label?: string;
  type?: SharedParamType;
  description?: string;
  /** When true the value is stored encrypted in the vault, never in `entries`. */
  secret: boolean;
}

/**
 * A pointer to an encrypted secret in the vault.
 *
 * `version` is the only mutable component folded into a step's referenced hash, so bumping a
 * secret invalidates exactly the steps that explicitly reference it. `filled` lets the UI and
 * pre-flight degrade gracefully to "待填写" when the vault entry was deleted (e.g. after an
 * undo resurrected a `secretRefs` row).
 */
export interface SecretRef {
  vaultId: string;
  version: number;
  filled: boolean;
}

/**
 * Metadata for one shared asset (uploaded file or a not-yet-uploaded slot).
 *
 * `slotId` is the stable identity; `name` is the readable filename shown to the operator.
 * `uploaded:false` marks a pending slot created by the AI or the user, which the UI renders as
 * a dashed "上传文件" card. `contentSha256` is what makes replacing a file invalidate the
 * downstream cache even when the slot id and name are unchanged.
 */
export interface SharedAssetMeta {
  slotId: string;
  name: string;
  mimeType?: string;
  sizeBytes?: number;
  purpose?: string;
  uploaded: boolean;
  /** Internal storage key — never surfaced to the model or the operator. */
  uri?: string;
  contentSha256?: string;
}

export interface BlackboardSnapshot {
  version: number;
  /** SHA256 of canonicalized JSON plus the hashes of every referenced asset. */
  contentHash: string;
  /** Non-sensitive shared parameters only, keyed by name. A secret value never lands here. */
  entries: Record<string, unknown>;
  /** Compat view of uploaded asset storage keys; always kept in sync with `assets`. */
  assetUris: Record<string, string>;
  /**
   * V2 additions. Optional on a raw v1 snapshot and always populated after
   * {@link normalizeBlackboard}; every read path normalises first, so consumers may treat a
   * normalised {@link BlackboardSnapshotV2} as authoritative.
   */
  params?: SharedParamMeta[];
  secretRefs?: Record<string, SecretRef>;
  assets?: SharedAssetMeta[];
}

/**
 * A snapshot that has been through {@link normalizeBlackboard}: every V2 field is present.
 *
 * Kept as a distinct type so hashing / sandbox-writing / API entry points can require the
 * fully-populated shape while persistence still round-trips v1 drafts unchanged.
 */
export interface BlackboardSnapshotV2 extends BlackboardSnapshot {
  params: SharedParamMeta[];
  secretRefs: Record<string, SecretRef>;
  assets: SharedAssetMeta[];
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
  /**
   * Structured per-element rows when the artifact is a list (Issue #52 stage B). Each row's
   * `elementId` is the stable id of the source entry it derives from, so a downstream list
   * can be validated against its source (no hallucinated or dropped items). Never on canvas.
   */
  items?: ArtifactItem[];
  /** `manual` marks an artifact a human edited or adopted instead of a step output;
   * `human_relay` marks an artifact a human supplied in place of a failed step's output. */
  origin?: 'run' | 'manual' | 'human_relay';
  /**
   * Per-item identity of an element-fanout artifact (Issue #52 stage B). `''`/absent is the
   * whole-step (or aggregated list) case. Runtime-derived; never on the canvas.
   */
  itemKey?: string;
  /**
   * True when the artifact covers only part of its source list (a trial scope or a partial
   * failure policy dropped some items). Marked so it is never mistaken for a complete result.
   */
  partial?: boolean;
}

/**
 * One structured element of a list artifact (Issue #52 stage B).
 *
 * `elementId` names the stable source entry this element derives from. The other fields are
 * optional display/payload pointers so a list artifact can be rendered and read element by
 * element without loading the whole blob. It never appears on the canvas.
 */
export interface ArtifactItem {
  elementId: string;
  title?: string;
  thumbnail?: string;
  payloadRef?: string;
  inline?: unknown;
}

export interface ApprovalPayload {
  decision: ApprovalDecision;
  /**
   * Runtime-only resolution: the checkpoint was abandoned because the run/attempt was aborted
   * (Issue #52 stage B review P0-5). Never persisted — it exists so an aborted wait can be
   * told apart from `null` ("no human is attached"), which the interpreter treats as approved.
   */
  aborted?: true;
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
  /**
   * Per-item annotation for element-fanout work (Issue #52 stage B). Absent on whole-step
   * events; carried so the progress matrix and review console can match one item's stream.
   */
  itemKey?: string;
  /**
   * Position in the browser queue when this event is `browser_queue_waiting` (Issue #156):
   * how many items are ahead of this one. Absent on every other event kind.
   */
  waitingAhead?: number;
  /** Monotonic per Run; lets a reconnecting client replay with afterSeq. */
  seq: number;
  ts: number;
  kind: CanvasStreamEventKind;
  payload: Record<string, unknown>;
}

/**
 * Trial-run scope (Issue #52 stage B). Frozen onto `runs.trial_scope` at trigger time and
 * applied when a list fans out into per-element work, so a trial only pays for a slice.
 */
export type TrialScopeMode =
  | 'firstN'
  | 'sample'
  | 'specific'
  // Compatibility aliases the stage-B UI may send; normalised by the server before freezing.
  | 'single'
  | 'first_n'
  | 'selected'
  | 'all';

export interface TrialScope {
  mode: TrialScopeMode;
  /** `firstN` / `sample`: how many items to take. */
  n?: number;
  /** `specific`: the exact source item keys to run. */
  itemKeys?: string[];
}

/**
 * Per-item lifecycle state (Issue #52 stage B), matching the closed set persisted in
 * `run_items.state`. `awaiting_approval`/`approved`/`rejected` are the human-checkpoint states.
 */
export type RunItemState =
  | 'queued'
  | 'running'
  | 'succeeded'
  | 'failed'
  | 'awaiting_approval'
  | 'approved'
  | 'rejected'
  | 'excluded'
  | 'aborted';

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
  /**
   * Structured per-element rows when this output is a list (Issue #52 stage B). Same shape as
   * {@link ArtifactEnvelope.items}: `elementId` ties each produced element back to its source
   * entry so a downstream same-source list can be validated.
   */
  items?: ArtifactItem[];
  metrics: UsageReport & {
    stepsUsed: number;
    durationMs: number;
  };
}
