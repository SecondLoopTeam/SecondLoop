export type ExecutionTier = 'fast' | 'agentic';

export type EdgeKind = 'data' | 'branch' | 'loop' | 'prune';

export type ArtifactType = 'markdown' | 'image' | 'video' | 'audio' | 'json' | 'bundle';

export type CanvasStreamEventKind =
  | 'node_queued'
  | 'node_started'
  | 'assistant_delta'
  | 'tool_start'
  | 'tool_update'
  | 'tool_end'
  | 'steering_applied'
  | 'checkpoint_waiting'
  | 'artifact_ready'
  | 'node_failed'
  | 'node_aborted';

export type ApprovalDecision = 'approve' | 'reject' | 'branch_select';

export type SandboxResultStatus = 'succeeded' | 'failed' | 'timed_out' | 'aborted';

export type LifecycleMode = 'ephemeral' | 'session_reuse';

export type ReservationReleaseReason = 'failed' | 'aborted' | 'timed_out' | 'cache_hit';

export interface NodeBudget {
  /** Hard circuit breaker. Default 15. */
  maxSteps: number;
  maxTokens: number;
  /** Default 180. */
  timeoutSec: number;
}

export interface SkillNode {
  id: string;
  /** Logical identifier, e.g. "storyboard-writer". */
  skillId: string;
  /** Semver or content digest, e.g. "1.2.0" or "sha256:...". */
  skillVersion: string;
  executionTier: ExecutionTier;
  config: Record<string, unknown>;
  /** Suspend for a human decision once this node finishes. */
  checkpointAfter?: boolean;
  budget: NodeBudget;
}

export interface GraphEdge {
  id: string;
  source: string;
  target: string;
  /**
   * `data` carries an artifact downstream. `branch` is a data edge that additionally
   * marks its target as one alternative a human may choose, so it runs from the fork
   * point to the candidate. `loop` is a bounded back-edge. `prune` marks a subtree as
   * conditional.
   */
  kind: EdgeKind;
  /** Decides the fan-in landing point at /workspace/input/upstream/<inputSlot>. */
  inputSlot: string;
  /** Restricted expression key for quality loops and conditional routing. */
  condition?: string;
  /** Required when kind === 'loop'. Default ceiling 20. */
  maxIterations?: number;
}

export interface GraphIR {
  graphId: string;
  version: number;
  nodes: SkillNode[];
  edges: GraphEdge[];
  entryNodeIds: string[];
  blackboardSchemaVersion: number;
}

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
  nodeId: string;
  attempt: number;
  /**
   * SHA256 over sortedUpstreamArtifactHashes + skillId + skillVersion +
   * canonicalNodeConfig + blackboardContentHash + humanRevisionInstructions +
   * loopIteration.
   */
  inputHash: string;
  type: ArtifactType;
  /** Condensed summary for downstream Skills and result cards. */
  summary: string;
  /** IStorage object key — never a temporary signed URL. */
  storageUri: string;
  sizeBytes: number;
  manifestUri?: string;
  previewMeta?: Record<string, unknown>;
}

export interface ApprovalPayload {
  decision: ApprovalDecision;
  /** Required when decision === 'branch_select'. */
  selectedBranchNodeId?: string;
  annotations?: string;
  /** Injected into the next attempt's inputHash when a rejection re-runs the node. */
  revisionInstruction?: string;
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

export interface UsageReport {
  promptTokens: number;
  completionTokens: number;
  sandboxSeconds: number;
  modelCalls: number;
  estimatedCostUsdMicros?: number;
}

export interface OutputManifestArtifact {
  /** Relative path inside /workspace/output only; path traversal is rejected. */
  relativePath: string;
  type: ArtifactType;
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
