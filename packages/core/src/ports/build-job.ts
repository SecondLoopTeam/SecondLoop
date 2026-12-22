import type { BuildEvent, BuildStreamEvent } from '../contracts/build.js';
import type {
  BlackboardSnapshot,
  GraphIR,
  SourceAttachment,
  UsageReport,
} from '../contracts/graph.js';

/**
 * The persisted lifecycle of one background workflow-build job (Issue #35 1B+2B).
 *
 * A job is created the moment an operator asks the agent to build a workflow from a prompt
 * and lives independently of any HTTP request, so a browser refresh cannot orphan or abort
 * it. Terminal states (`completed` / `stopped` / `failed` / `abandoned`) are pruned after a
 * TTL; the two `paused_*` states are recoverable and keep their last valid draft.
 *
 * - `paused_duplicate`: the next round would repeat the previous failure/mutation set.
 * - `paused_max_rounds`: legacy soft-pause status kept for existing rows/UI; the build agent
 *   no longer imposes a fixed round cap (it only pauses on repeated no-progress).
 */
export type BuildJobStatus =
  | 'queued'
  | 'running'
  | 'drafting'
  | 'repairing'
  | 'paused_duplicate'
  | 'paused_max_rounds'
  | 'completed'
  | 'stopped'
  | 'failed'
  | 'abandoned';

/**
 * A desensitized snapshot of the last valid draft, kept on the job so a refresh or a
 * `continue` can rebuild the canvas preview without ever having written `workbench_drafts`
 * or `workflows` before the job settles (the anti-orphan rule).
 *
 * Every field must be scrubbed before it is stored: no plaintext secrets may appear here.
 */
export interface BuildDraftSnapshot {
  /** The full graph the agent has drafted so far. */
  graph: GraphIR;
  /** Canvas card positions, mirroring `workbench_drafts.positions`. */
  positions: Record<string, unknown>;
  /** A safe (secret-free) blackboard snapshot folded in from shared settings. */
  blackboard?: BlackboardSnapshot;
}

/**
 * One repair round's audit trail (persisted in `build_jobs.round_log`).
 *
 * `scrubbedExcerpt` and `usage` are what a "view rounds" expander shows; `validatorReason`
 * and `mutationHash` drive the duplicate-detection soft pause. All text is scrubbed.
 */
export interface BuildRoundLogEntry {
  /** Zero-based attempt index this entry describes. */
  round: number;
  /** Epoch milliseconds the round finished. */
  atMs: number;
  /** Human-readable validator failure, when the round failed validation. */
  validatorReason?: string;
  /** Stable hash of the mutation set, for A<->B oscillation detection. */
  mutationHash?: string;
  /** Scrubbed excerpt of the model's response for this round. */
  scrubbedExcerpt: string;
  /** Token/time usage for the round's model call. */
  usage: UsageReport;
}

/** Parameters for creating a build job. */
export interface CreateBuildJobParams {
  workspaceId: string;
  graphId: string;
  /** The operator's natural-language request. */
  instruction: string;
  /** Optional supporting attachments carried from the prompt. Defaults to none. */
  attachments?: SourceAttachment[];
}

/**
 * The mutable fields a status transition may also patch.
 *
 * Kept as a single narrow bag rather than one method per field, so the store can apply a
 * status change and the counter/pointer updates that ride with it atomically.
 */
export interface BuildJobPatch {
  round?: number;
  /** Highest event seq published so far. */
  seq?: number;
  failureReason?: string | null;
  /** Terminal-state TTL as epoch ms; `null` clears it (job still active). */
  expiresAt?: number | null;
}

/** A full build-job row, as read back for the store and the 2B resume badge. */
export interface BuildJobRecord {
  creationId: string;
  workspaceId: string;
  graphId: string;
  instruction: string;
  attachments: SourceAttachment[];
  status: BuildJobStatus;
  /** Zero-based repair-round counter. */
  round: number;
  /** Highest published event seq; `afterSeq` replay starts after this bound on reconnect. */
  seq: number;
  lastValidDraft: BuildDraftSnapshot | null;
  roundLog: BuildRoundLogEntry[];
  failureReason: string | null;
  /** Epoch milliseconds. */
  createdAt: number;
  updatedAt: number;
  /** Terminal-state TTL as epoch ms; `null` while still active. */
  expiresAt: number | null;
}

/**
 * Persistence port for build jobs.
 *
 * The self-hosted adapter backs this with Postgres (`build_jobs`); the future M2 cloud
 * adapter (#36) is expected to swap in serverless task hosting without changing this shape.
 */
export interface BuildJobPort {
  create(params: CreateBuildJobParams): Promise<BuildJobRecord>;
  get(creationId: string): Promise<BuildJobRecord | null>;
  /** Active and recoverable jobs for a workspace — the 2B top-bar badge source. */
  listActive(workspaceId: string): Promise<BuildJobRecord[]>;
  updateStatus(creationId: string, status: BuildJobStatus, patch?: BuildJobPatch): Promise<void>;
  /** Persist the latest valid draft snapshot + round pointer (2B resume). */
  saveLastValidDraft(creationId: string, draft: BuildDraftSnapshot, round: number): Promise<void>;
  appendRoundLog(creationId: string, entry: BuildRoundLogEntry): Promise<void>;
  /** Flag the job for abort; the in-process runner turns this into a real AbortController.abort(). */
  requestAbort(creationId: string): Promise<void>;
  /** Delete terminal jobs past their TTL; returns the number removed. */
  prune(nowMs: number): Promise<number>;
}

/**
 * Append-only, sequence-numbered event log for one build job.
 *
 * Mirrors `EventBusPort` but on its own `build_events` table so live-run semantics stay
 * uncontaminated. `append` returns the seq it assigned; `replayAfterSeq` powers the
 * `afterSeq` reconnection dedupe; `subscribe` fans out live events in-process.
 */
export interface BuildEventPort {
  append(creationId: string, event: BuildEvent): Promise<number>;
  replayAfterSeq(creationId: string, afterSeq: number): Promise<BuildStreamEvent[]>;
  subscribe(creationId: string, onEvent: (event: BuildStreamEvent) => void): () => void;
}

/** Documentation-alignment alias (mirrors the `I*` aliases for the other ports). */
export type IBuildJob = BuildJobPort;
export type IBuildEvent = BuildEventPort;
