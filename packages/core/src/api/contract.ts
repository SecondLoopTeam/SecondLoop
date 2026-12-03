import type {
  ApprovalPayload,
  ArtifactEnvelope,
  ArtifactType,
  BlackboardSnapshot,
  CanvasStreamEvent,
  GraphIR,
} from '../contracts/graph.js';

/**
 * The HTTP surface the workbench and the control plane agree on.
 *
 * These are types only, and they live in `packages/core` on purpose: the browser bundle
 * and the Node control plane import the same declarations, so a renamed field breaks
 * `tsc` on both sides instead of silently returning `undefined` at runtime.
 */

/** Node lifecycle as the canvas renders it. */
export type RunNodeState =
  | 'queued'
  | 'running'
  | 'waiting_approval'
  | 'succeeded'
  | 'failed'
  | 'aborted'
  | 'skipped';

export interface RunNodeView {
  nodeId: string;
  state: RunNodeState;
  attempt: number;
  /** Present once the node produced (or reused) an artifact. */
  artifact?: ArtifactEnvelope;
  /** Short-lived URL the canvas can load directly for an image artifact. */
  artifactUrl?: string;
  /** Why the node did not run, when `state === 'skipped'`. */
  skipReason?: string;
  error?: string;
  /** Set when the node is waiting for a human, so the panel can key its decision. */
  awaitingApproval?: {
    attempt: number;
    /** Candidate node ids the operator may pick, for a `branch_select` checkpoint. */
    branchCandidates: string[];
  };
}

export interface RunView {
  runId: string;
  workspaceId: string;
  graphId: string;
  graphVersion: number;
  status: 'queued' | 'running' | 'waiting_approval' | 'succeeded' | 'failed' | 'aborted';
  createdAt: string;
  updatedAt: string;
  nodes: RunNodeView[];
  /** Highest `seq` published so far; the SSE client resumes from here. */
  lastSeq: number;
}

export interface RunSummary {
  runId: string;
  graphId: string;
  status: RunView['status'];
  createdAt: string;
  updatedAt: string;
}

/**
 * Canvas positions live beside the graph, never inside it: `GraphIR` is the frozen
 * orchestration contract shared with the cloud build, and where a card sits on screen
 * is not part of it.
 */
export type CanvasPositions = Record<string, { x: number; y: number }>;

/** The editable draft. Never the in-flight run: a run is frozen at trigger time. */
export interface WorkbenchState {
  graph: GraphIR;
  blackboard: BlackboardSnapshot;
  positions: CanvasPositions;
  /** Bumped on every save; a stale client save is rejected with 409. */
  revision: number;
}

export interface SaveWorkbenchRequest {
  graph: GraphIR;
  blackboard: BlackboardSnapshot;
  positions: CanvasPositions;
  /** Revision the client edited from. Omitted means "overwrite unconditionally". */
  baseRevision?: number;
}

export interface SaveWorkbenchResponse {
  revision: number;
  blackboard: BlackboardSnapshot;
}

export interface StartRunRequest {
  /** Omitted means every entry node. */
  startNodeIds?: string[];
  /** Re-run one node and everything downstream of it. */
  fromNodeId?: string;
}

export interface StartRunResponse {
  runId: string;
  status: RunView['status'];
}

export interface SubmitApprovalRequest extends ApprovalPayload {}

export interface SteerRequest {
  instruction: string;
}

export interface SkillSummary {
  /** `skill://<name>` target a node's `skillUri`-bearing config points at. */
  uri: string;
  name: string;
  description: string;
  allowedTools: string[];
  /** Artifact types this Skill declares it can consume, from SKILL.md `accepts`. */
  accepts: ArtifactType[];
}

export interface ApiError {
  error: string;
}

/** One node's event log, for the expert drill-down view. */
export interface NodeTraceResponse {
  nodeId: string;
  events: CanvasStreamEvent[];
}
