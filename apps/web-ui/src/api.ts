import type {
  ApprovalDecision,
  NodeTraceResponse,
  RunSummary,
  RunView,
  SaveWorkbenchRequest,
  SaveWorkbenchResponse,
  SkillSummary,
  StartRunRequest,
  StartRunResponse,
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

async function failure(response: Response): Promise<ApiRequestError> {
  const body = await response.text();
  const status = `request failed with status ${String(response.status)}`;
  if (body.length === 0) return new ApiRequestError(response.status, { error: status });

  try {
    const parsed: unknown = JSON.parse(body);
    if (typeof parsed === 'object' && parsed !== null) {
      const message = (parsed as { error?: unknown }).error;
      if (typeof message === 'string' && message.length > 0) {
        return new ApiRequestError(response.status, { error: message });
      }
    }
  } catch {
    // Not JSON. The raw body is still the most useful thing to show, so fall through.
  }

  return new ApiRequestError(response.status, { error: `${status}: ${body.slice(0, 200)}` });
}

async function send(
  path: string,
  method: string,
  body?: unknown,
): Promise<Response> {
  const token = operatorToken();
  const headers: Record<string, string> = {};
  if (token !== '') headers['authorization'] = `Bearer ${token}`;
  if (body !== undefined) headers['content-type'] = 'application/json';

  const response = await fetch(`${BASE}${path}`, {
    method,
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!response.ok) throw await failure(response);
  return response;
}

async function sendJson<T>(path: string, method: string, body?: unknown): Promise<T> {
  const response = await send(path, method, body);
  const parsed: unknown = await response.json();
  return parsed as T;
}

export function getWorkbench(): Promise<WorkbenchState> {
  return sendJson<WorkbenchState>('/workbench', 'GET');
}

export function saveWorkbench(body: SaveWorkbenchRequest): Promise<SaveWorkbenchResponse> {
  return sendJson<SaveWorkbenchResponse>('/workbench', 'PUT', body);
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

export function startRun(body: StartRunRequest): Promise<StartRunResponse> {
  return sendJson<StartRunResponse>('/runs', 'POST', body);
}

export interface ApprovalBody {
  decision: ApprovalDecision;
  actorId: string;
  idempotencyKey: string;
  selectedBranchNodeId?: string;
  revisionInstruction?: string;
}

function nodePath(runId: string, nodeId: string, action: string): string {
  return `/runs/${encodeURIComponent(runId)}/nodes/${encodeURIComponent(nodeId)}/${action}`;
}

/** The node endpoints answer 202 with no body; only acceptance matters. */
export async function submitApproval(
  runId: string,
  nodeId: string,
  body: ApprovalBody,
): Promise<void> {
  await send(nodePath(runId, nodeId, 'approval'), 'POST', body);
}

export async function steerNode(
  runId: string,
  nodeId: string,
  instruction: string,
): Promise<void> {
  await send(nodePath(runId, nodeId, 'steer'), 'POST', { instruction });
}

export async function abortNode(runId: string, nodeId: string): Promise<void> {
  await send(nodePath(runId, nodeId, 'abort'), 'POST');
}

export async function rerunNode(runId: string, nodeId: string): Promise<void> {
  await send(nodePath(runId, nodeId, 'rerun'), 'POST');
}

export function getNodeTrace(runId: string, nodeId: string): Promise<NodeTraceResponse> {
  return sendJson<NodeTraceResponse>(nodePath(runId, nodeId, 'trace'), 'GET');
}
