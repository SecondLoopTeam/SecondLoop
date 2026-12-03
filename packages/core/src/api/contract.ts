import type {
  ApprovalPayload,
  ArtifactEnvelope,
  BlackboardSnapshot,
  CanvasStreamEvent,
  ExecutionTier,
  GraphIR,
  MediaKind,
  PortSpec,
  StepNode,
} from '../contracts/graph.js';
import type { GraphDiff, GraphMutation, TypeDiagnostic } from '../contracts/mutation.js';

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
  /** The *artifact* node id for a produced artifact; the step id for a step event. */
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
  /** Whether the draft has an undo step available. */
  canUndo: boolean;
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

/**
 * A batch of graph changes.
 *
 * `dryRun` is the whole reason this endpoint exists rather than a `PUT /workbench`: the
 * canvas must show a highlighted diff of what an agent *would* do, with the type
 * diagnostics that would result, before anything is written.
 */
export interface MutateWorkbenchRequest {
  mutations: GraphMutation[];
  /** The revision the client edited from. A stale value is a 409, never a silent overwrite. */
  baseRevision: number;
  /** Apply nothing; return the diff and the diagnostics that would result. */
  dryRun?: boolean;
  /** Shown in the undo stack so an operator can tell an agent's edit from their own. */
  label?: string;
}

export interface MutateWorkbenchResponse {
  /** Present only when `dryRun` was false and the batch landed. */
  revision?: number;
  graph: GraphIR;
  blackboard: BlackboardSnapshot;
  diff: GraphDiff;
  /** Type diagnostics of the *resulting* graph, so a warning can be shown before applying. */
  diagnostics: TypeDiagnostic[];
  /** Structural problems that would block a run. Empty for a clean batch. */
  issues: string[];
  canUndo: boolean;
}

export interface UndoWorkbenchRequest {
  baseRevision: number;
}

export interface UndoWorkbenchResponse {
  revision: number;
  graph: GraphIR;
  blackboard: BlackboardSnapshot;
  /** What the undone batch changed, so the canvas can re-highlight it. */
  diff: GraphDiff;
  canUndo: boolean;
}

/**
 * A natural-language edit request.
 *
 * Two scopes, deliberately separated: `node` edits one node's definition and is told it may
 * not touch its neighbours, `graph` edits the whole draft. Neither can touch an in-flight
 * run — those read a frozen snapshot.
 */
export type AgentScope =
  | { kind: 'node'; nodeId: string; mode: 'design' }
  | { kind: 'node'; nodeId: string; mode: 'runtime'; runId: string }
  | { kind: 'graph' };

export interface AgentMutateRequest {
  scope: AgentScope;
  instruction: string;
  baseRevision: number;
  /** The run an operator is looking at, so runtime steering has somewhere to go. */
  runId?: string;
}

export interface AgentMutateResponse {
  /** What the agent proposed; the client previews it and posts it to `/mutations`. */
  mutations: GraphMutation[];
  /** The agent's own words about the change, shown above the diff. */
  summary: string;
  /** Conflicts it found but was not allowed to fix, e.g. a neighbour's contract. */
  conflicts: string[];
  /** A runtime-scope reply carries no mutations; it carries the steer text instead. */
  steering?: { runId: string; nodeId: string; instruction: string };
}

export interface StartRunRequest {
  /** Omitted means every entry artifact. */
  startNodeIds?: string[];
  /** Re-run one node and everything downstream of it. */
  fromNodeId?: string;
  /**
   * Acknowledge yellow type diagnostics and run anyway. Without it a warning blocks the
   * run, which is what makes "force run after confirming the risk" an explicit act.
   */
  acknowledgeWarnings?: boolean;
}

export interface StartRunResponse {
  runId: string;
  status: RunView['status'];
}

export interface SubmitApprovalRequest extends ApprovalPayload {}

export interface SteerRequest {
  instruction: string;
  mode?: 'soft' | 'hard';
}

/** One skill's declaration, parsed from its `SKILL.md`. */
export interface SkillSummary {
  /** `skill://<name>` target a step's `skillRef` points at. */
  uri: string;
  name: string;
  description: string;
  allowedTools: string[];
  /** Derived from the skill's declaration; the canvas shows it and never edits it. */
  executionTier: ExecutionTier;
  inputs: PortSpec[];
  outputs: PortSpec[];
  /** Declared config fields, with defaults, so the step drawer can render a real form. */
  configSchema: Array<{
    key: string;
    label: string;
    type: 'string' | 'number' | 'boolean' | 'array' | 'object';
    required: boolean;
    default?: unknown;
    description?: string;
  }>;
}

export interface ApiError {
  error: string;
}

/** One node's event log, for the expert drill-down view. */
export interface NodeTraceResponse {
  nodeId: string;
  events: CanvasStreamEvent[];
}

/** A rendered preview of one artifact, for the artifact card's real content view. */
export interface ArtifactPreviewResponse {
  artifactId: string;
  media: MediaKind;
  /** Markdown/plain text body, already decoded. Absent for binary media. */
  text?: string;
  /** Parsed JSON, for the key-fields view. Absent when the body is not JSON. */
  json?: unknown;
  /** Signed download URL, always present. */
  url: string;
  sizeBytes: number;
}

/** A new node a canvas gesture or an agent asked for. */
export interface CreateNodeRequest {
  nodeType: StepNode['nodeType'];
  /** Which side of the bipartite graph to create; the canvas knows its own gesture. */
  media?: MediaKind;
  label: string;
  skillId?: string;
  nearNodeId?: string;
}
