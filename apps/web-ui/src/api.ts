import type {
  AgentMutateRequest,
  AgentMutateResponse,
  ApprovalDecision,
  ArtifactPreviewResponse,
  GraphDiff,
  GraphMutation,
  MutateWorkbenchRequest,
  MutateWorkbenchResponse,
  NodeTraceResponse,
  RunSummary,
  RunView,
  SaveWorkbenchRequest,
  SaveWorkbenchResponse,
  SkillSummary,
  StartRunRequest,
  StartRunResponse,
  SteerRequest,
  UndoWorkbenchRequest,
  UndoWorkbenchResponse,
  WorkbenchState,
} from '@secondloop/core';
import { ApiRequestError } from '@secondloop/ui-canvas';

/**
 * Every HTTP call the workbench makes.
 *
 * All URLs are relative: the control plane serves this bundle, so the app must not care
 * which host or port it was loaded from.
 */

const BASE = '/api';

/**
 * The operator token, injected by the control plane into `index.html`.
 *
 * Self-hosted has exactly one operator, so asking a human to paste a secret into a form
 * would be ceremony without a benefit. The server writes it into the served page and the
 * browser sends it back as a Bearer header; the token never appears in this bundle's
 * source or in a build artifact.
 */
export function operatorToken(): string {
  const injected = (globalThis as { __SECONDLOOP_TOKEN__?: unknown }).__SECONDLOOP_TOKEN__;
  return typeof injected === 'string' ? injected : '';
}

function headers(json: boolean): HeadersInit {
  const token = operatorToken();
  return {
    ...(json ? { 'content-type': 'application/json' } : {}),
    ...(token.length === 0 ? {} : { authorization: `Bearer ${token}` }),
  };
}

async function failure(response: Response): Promise<ApiRequestError> {
  let body: { error?: string } = {};
  try {
    body = (await response.json()) as { error?: string };
  } catch {
    // A proxy or a crash can answer with a non-JSON body; the status is still the fact
    // that matters, so the message falls back to it rather than throwing a parse error.
  }
  return new ApiRequestError(response.status, { error: body.error ?? response.statusText });
}

async function sendJson<T>(path: string, method: string, body?: unknown): Promise<T> {
  const response = await fetch(`${BASE}${path}`, {
    method,
    headers: headers(body !== undefined),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!response.ok) throw await failure(response);
  return (await response.json()) as T;
}

async function send(path: string, method: string, body?: unknown): Promise<void> {
  const response = await fetch(`${BASE}${path}`, {
    method,
    headers: headers(body !== undefined),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!response.ok) throw await failure(response);
}

export function getWorkbench(): Promise<WorkbenchState> {
  return sendJson<WorkbenchState>('/workbench', 'GET');
}

export function saveWorkbench(request: SaveWorkbenchRequest): Promise<SaveWorkbenchResponse> {
  return sendJson<SaveWorkbenchResponse>('/workbench', 'PUT', request);
}

/**
 * A batch of graph edits.
 *
 * `dryRun` and the real apply are the same call with one flag flipped, which is what makes
 * the preview trustworthy: the diff the operator approves is produced by the code path that
 * will write it.
 */
export function mutateWorkbench(request: MutateWorkbenchRequest): Promise<MutateWorkbenchResponse> {
  return sendJson<MutateWorkbenchResponse>('/workbench/mutations', 'POST', request);
}

export function undoWorkbench(request: UndoWorkbenchRequest): Promise<UndoWorkbenchResponse> {
  return sendJson<UndoWorkbenchResponse>('/workbench/undo', 'POST', request);
}

export function agentMutate(request: AgentMutateRequest): Promise<AgentMutateResponse> {
  return sendJson<AgentMutateResponse>('/workbench/agent', 'POST', request);
}

export function getArtifactPreview(artifactId: string): Promise<ArtifactPreviewResponse> {
  return sendJson<ArtifactPreviewResponse>(
    `/artifacts/${encodeURIComponent(artifactId)}/preview`,
    'GET',
  );
}

export function listSkills(): Promise<SkillSummary[]> {
  return sendJson<SkillSummary[]>('/skills', 'GET');
}

export function listRuns(): Promise<RunSummary[]> {
  return sendJson<RunSummary[]>('/runs', 'GET');
}

export function getRun(runId: string): Promise<RunView> {
  return sendJson<RunView>(`/runs/${encodeURIComponent(runId)}`, 'GET');
}

export function startRun(request: StartRunRequest): Promise<StartRunResponse> {
  return sendJson<StartRunResponse>('/runs', 'POST', request);
}

/**
 * One human decision on one open checkpoint.
 *
 * The node id and the attempt are in the *body* and the path ends in the plural
 * `approvals`: a decision is a fact about a run, keyed by what is being decided, not a
 * property of a node. The attempt is required because a retried node reopens the same
 * checkpoint, and a decision aimed at the previous attempt must not be applied to this one.
 */
export function submitApproval(request: {
  runId: string;
  nodeId: string;
  attempt: number;
  decision: ApprovalDecision;
  selectedBranchNodeId?: string;
  revisionInstruction?: string;
  idempotencyKey: string;
  actorId: string;
}): Promise<void> {
  const { runId, ...body } = request;
  return send(`/runs/${encodeURIComponent(runId)}/approvals`, 'POST', body);
}

/** Hard abort: stop this node's job now. */
export function abortNode(runId: string, nodeId: string): Promise<void> {
  return send(
    `/runs/${encodeURIComponent(runId)}/nodes/${encodeURIComponent(nodeId)}/abort`,
    'POST',
    {},
  );
}

/** Soft steer: keep the work already done and change the direction of the rest. */
export function steerNode(runId: string, nodeId: string, request: SteerRequest): Promise<void> {
  return send(
    `/runs/${encodeURIComponent(runId)}/nodes/${encodeURIComponent(nodeId)}/steer`,
    'POST',
    request,
  );
}

export function rerunNode(runId: string, nodeId: string): Promise<void> {
  return send(
    `/runs/${encodeURIComponent(runId)}/nodes/${encodeURIComponent(nodeId)}/rerun`,
    'POST',
  );
}

export function getNodeTrace(runId: string, nodeId: string): Promise<NodeTraceResponse> {
  return sendJson<NodeTraceResponse>(
    `/runs/${encodeURIComponent(runId)}/nodes/${encodeURIComponent(nodeId)}/trace`,
    'GET',
  );
}

/** A 409 on a draft write: another tab moved the revision. */
export function isRevisionConflict(error: unknown): boolean {
  return error instanceof ApiRequestError && error.status === 409;
}

export type { GraphDiff, GraphMutation };
