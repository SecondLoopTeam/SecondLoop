import type {
  AbortRunResponse,
  AcceptSkillEvolutionProposalRequest,
  AcceptSkillEvolutionProposalResponse,
  AgentMutateRequest,
  AgentMutateResponse,
  ApprovalDecision,
  ArtifactPreviewResponse,
  CreateWorkflowRequest,
  CreateWorkflowResponse,
  BuildJobStatus,
  SourceAttachment,
  GraphDiff,
  GraphIR,
  GraphMutation,
  ListDeliverablesResponse,
  ListPendingApprovalsResponse,
  ListRunsResponse,
  ListWorkflowsResponse,
  PromoteSkillVersionRequest,
  RetireSkillVersionRequest,
  RollbackSkillVersionRequest,
  SkillVersionTrialMode,
  SkillVersionTrialView,
  SkillVersionView,
  ListSkillVersionsResponse,
  GetSkillEvolutionStateResponse,
  GetSkillEvolutionRecordRequest,
  GetSkillEvolutionRecordResponse,
  ListSkillEvolutionRecordsRequest,
  ListSkillEvolutionRecordsResponse,
  SkillEvolutionRecordView,
  MarkSkillEvolutionRecordsReadRequest,
  MarkSkillEvolutionRecordsReadResponse,
  RejectSkillEvolutionProposalResponse,
  RestoreSkillEvolutionRequest,
  RestoreSkillEvolutionResponse,
  RunHistoryEntry,
  RerunNodeResponse,
  RelayStepRequest,
  RelayStepResponse,
  MutateWorkbenchRequest,
  MutateWorkbenchResponse,
  NodeTraceResponse,
  SaveArtifactVersionRequest,
  SaveArtifactVersionResponse,
  SaveWorkbenchRequest,
  SaveWorkbenchResponse,
  SettingsResponse,
  SkillDetailResponse,
  SkillSummary,
  StartRunRequest,
  StartRunResponse,
  RunNodeEvolutionStatusResponse,
  StepNode,
  TrialScope,
  SteerRequest,
  RunView,
  UndoWorkbenchRequest,
  UndoWorkbenchResponse,
  WorkbenchState,
  ListWorkflowTemplatesResponse,
  BrowserProfileSummary,
  BrowserCheckpointKind,
  LocalAccessGrant,
  ImportWorkflowRequest,
  ImportWorkflowResult,
  PreflightAction,
  PreflightItem,
  ModelDefaultsResponse,
  ModelPreflightAffectedStep,
  ModelReadiness,
  ModelsResponse,
  EnvironmentVariableMeta,
  EnvironmentVariableHistoryEntry,
  EnvKind,
  EnvScope,
  EnvStatus,
  BrowserAccountEnvironment,
  BrowserAccountVerifyResult,
  CreatePendingBrowserAccountParams,
  UpdateBrowserAccountMetadataParams,
  BrowserLiveViewTicket,
  BrowserWindowLifecycleState,
  DesktopBrowserInstallLogEntry,
  DesktopBrowserInstallSnapshot,
  DesktopBrowserStatus,
  DesktopDownloadProgress,
  ProxyGlobalSettingsInput,
  ProxyGlobalSettingsView,
  ProxyNodeInput,
  ProxyNodeView,
  ProxyPoolMode,
  ProxyPoolStrategy,
  ProxyPoolView,
  ProxyProtocol,
  ProxyRuleView,
  ProxyOnNodeFailure,
  ProxyRuleScope,
  ProxyEgressKind,
  ProxyProbeStage,
  StartRunModelOverrides,
  WorkflowExportV1,
  WorkflowExportV2,
} from '@secondloop/core';
import { SKILL_EVOLUTION_ROUTES } from '@secondloop/core';
import { ApiRequestError } from '@secondloop/ui-canvas';
import type { TrialBlockedReason } from './lib/evolution-status.js';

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

export type ApiRequestFailure = ApiRequestError & {
  code?: string;
  details?: unknown;
  /** Top-level `reasons` field used by fail-closed trial_ineligible responses. */
  reasons?: unknown;
};

export async function parseFailure(response: Response): Promise<ApiRequestError> {
  let body: {
    error?: string;
    message?: string;
    code?: string;
    details?: unknown;
    reasons?: unknown;
  } = {};
  try {
    body = (await response.json()) as {
      error?: string;
      message?: string;
      code?: string;
      details?: unknown;
      reasons?: unknown;
    };
  } catch {
    // A proxy or a crash can answer with a non-JSON body; the status is still the fact
    // that matters, so the message falls back to it rather than throwing a parse error.
  }
  // Prefer the human-readable `message` the control plane now attaches (e.g. a 500 from the
  // agent endpoint), but fall back to the stable `error` code so callers that branch on it
  // (nothing_to_undo / revision_conflict) keep working. Only when the body carries neither
  // do we fall back to the HTTP status — mapped to a Chinese phrase, never the English
  // `response.statusText` (`Internal Server Error`) that used to leak to the operator.
  const failure = new ApiRequestError(response.status, {
    error: body.message ?? body.error ?? statusMessageZh(response.status),
  }) as ApiRequestFailure;
  // Preserve the stable machine code so callers can branch on it (e.g. `step_ports_changed`),
  // even though the human-readable `message` is what lands in `error.message`. The control
  // plane sends `{ "error": "<code>", "message": "<中文>" }`; a few endpoints also add a
  // dedicated `code`. Prefer the explicit `code`, then the legacy `error` code.
  if (typeof body.code === 'string') failure.code = body.code;
  else if (typeof body.error === 'string') failure.code = body.error;
  if (body.details !== undefined) failure.details = body.details;
  if (body.reasons !== undefined) failure.reasons = body.reasons;
  return failure;
}

/** Stable machine code carried by a failed request, when the server sent one. */
export function requestFailureCode(error: unknown): string | undefined {
  return error instanceof ApiRequestError ? (error as ApiRequestFailure).code : undefined;
}

/** Machine-readable details object carried by a failed request, when present. */
export function requestFailureDetails(error: unknown): unknown {
  return error instanceof ApiRequestError ? (error as ApiRequestFailure).details : undefined;
}

/**
 * The affected steps carried by a 409 `model_preflight_failed` response.
 *
 * Returning `null` for every other failure keeps callers from mistaking a revision conflict or
 * a 500 for the model gate; a server preflight rejection always carries `details.steps`.
 */
export function modelPreflightFailureSteps(
  error: unknown,
): ModelPreflightAffectedStep[] | null {
  if (!(error instanceof ApiRequestError) || error.status !== 409) return null;
  if (requestFailureCode(error) !== 'model_preflight_failed') return null;
  const details = requestFailureDetails(error);
  if (typeof details !== 'object' || details === null) return null;
  const steps = (details as { steps?: unknown }).steps;
  if (!Array.isArray(steps) || steps.length === 0) return null;
  return steps as ModelPreflightAffectedStep[];
}

/**
 * The MCP preflight blocks carried by a 409 `mcp_preflight_failed` response.
 *
 * `null` for every other failure (including `model_preflight_failed`) so callers never route a
 * model rejection through the MCP path or vice versa. Parses the server's `details.items`
 * verbatim; a response that carried no usable items still yields one synthetic block so the
 * operator sees the server's Chinese message in the dialog instead of a bare error banner.
 */
export function mcpPreflightFailureItems(error: unknown): PreflightItem[] | null {
  if (!(error instanceof ApiRequestError) || error.status !== 409) return null;
  if (requestFailureCode(error) !== 'mcp_preflight_failed') return null;
  const details = requestFailureDetails(error);
  const rawItems =
    typeof details === 'object' && details !== null
      ? (details as { items?: unknown }).items
      : undefined;
  const items: PreflightItem[] = [];
  if (Array.isArray(rawItems)) {
    for (const entry of rawItems) {
      if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) continue;
      const record = entry as Record<string, unknown>;
      if (
        typeof record['id'] !== 'string' ||
        typeof record['title'] !== 'string' ||
        typeof record['message'] !== 'string'
      ) {
        continue;
      }
      const severity = record['severity'] === 'suggest' ? 'suggest' : 'block';
      const category =
        typeof record['category'] === 'string'
          ? (record['category'] as PreflightItem['category'])
          : 'mcp';
      const action = record['action'];
      items.push({
        id: record['id'],
        severity,
        category,
        title: record['title'],
        message: record['message'],
        ...(typeof action === 'object' && action !== null && !Array.isArray(action)
          ? { action: action as PreflightAction }
          : {}),
      });
    }
  }
  if (items.length > 0) return items;
  return [
    {
      id: 'block:mcp:preflight-failed',
      severity: 'block',
      category: 'mcp',
      title: 'MCP 运行前检查未通过',
      message: error.message || 'MCP 服务器检查未通过，请到设置中心修复后再运行',
      action: { kind: 'open-mcp' },
    },
  ];
}

/** A Chinese, operator-readable line for a failure body that carries no message of its own. */
function statusMessageZh(status: number): string {
  if (status === 500 || status === 502 || status === 503 || status === 504) {
    return '服务暂时不可用，请稍后重试';
  }
  if (status === 429) return '请求过于频繁，请稍后再试';
  return '请求失败，请重试';
}

async function sendJson<T>(
  path: string,
  method: string,
  body?: unknown,
  signal?: AbortSignal,
): Promise<T> {
  const response = await fetch(`${BASE}${path}`, {
    method,
    headers: headers(body !== undefined),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    ...(signal === undefined ? {} : { signal }),
  });
  if (!response.ok) throw await parseFailure(response);
  return (await response.json()) as T;
}

async function send(
  path: string,
  method: string,
  body?: unknown,
  signal?: AbortSignal,
): Promise<void> {
  const response = await fetch(`${BASE}${path}`, {
    method,
    headers: headers(body !== undefined),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    ...(signal === undefined ? {} : { signal }),
  });
  if (!response.ok) throw await parseFailure(response);
}

/**
 * The draft, optionally for one workflow.
 *
 * `graphId` is a query parameter rather than a path segment because the route predates
 * multi-workflow: a bare `/workbench` still means "the most recently updated workflow", so
 * an old bookmark keeps working instead of 404ing.
 */
export function getWorkbench(graphId?: string): Promise<WorkbenchState> {
  return sendJson<WorkbenchState>(
    graphId === undefined ? '/workbench' : `/workbench?graphId=${encodeURIComponent(graphId)}`,
    'GET',
  );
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

/**
 * Move the undo cursor forward again.
 *
 * Same request and response shape as undo: the cursor lives on the server, so redo is a
 * direction on one endpoint pair rather than a client-held replay buffer.
 */
export function redoWorkbench(request: UndoWorkbenchRequest): Promise<UndoWorkbenchResponse> {
  return sendJson<UndoWorkbenchResponse>('/workbench/redo', 'POST', request);
}

export function agentMutate(request: AgentMutateRequest): Promise<AgentMutateResponse> {
  return sendJson<AgentMutateResponse>('/workbench/agent', 'POST', request);
}

export async function getArtifactPreview(artifactId: string): Promise<ArtifactPreviewResponse> {
  const response = await fetch(`${BASE}/artifacts/${encodeURIComponent(artifactId)}/preview`, {
    headers: headers(false),
    cache: 'no-store',
  });
  if (!response.ok) throw await parseFailure(response);
  return (await response.json()) as ArtifactPreviewResponse;
}

export function listSkills(): Promise<SkillSummary[]> {
  return sendJson<SkillSummary[]>('/skills', 'GET');
}

/**
 * Per-node Skill evolution state for the draft on screen (Issue #42).
 *
 * The canvas reads this alongside the graph so a step that was auto-optimised or has a
 * pending suggestion can show a quiet badge without a second request per card.
 */
export function getSkillEvolutionState(graphId: string): Promise<GetSkillEvolutionStateResponse> {
  return sendJson<GetSkillEvolutionStateResponse>(
    `${SKILL_EVOLUTION_ROUTES.state}?graphId=${encodeURIComponent(graphId)}`,
    'GET',
  );
}

/** Accept a pending evolution proposal; the server applies the proposed variant to its node. */
export function acceptSkillEvolutionProposal(
  proposalId: string,
  request: AcceptSkillEvolutionProposalRequest = {},
): Promise<AcceptSkillEvolutionProposalResponse> {
  return sendJson<AcceptSkillEvolutionProposalResponse>(
    SKILL_EVOLUTION_ROUTES.accept.replace(':id', encodeURIComponent(proposalId)),
    'POST',
    request,
  );
}

/** Ignore a pending evolution proposal without touching the node. */
export function rejectSkillEvolutionProposal(
  proposalId: string,
): Promise<RejectSkillEvolutionProposalResponse> {
  return sendJson<RejectSkillEvolutionProposalResponse>(
    SKILL_EVOLUTION_ROUTES.reject.replace(':id', encodeURIComponent(proposalId)),
    'POST',
    {},
  );
}

/** One-click restore of the node's applied variant back to its previous package. */
export function restoreSkillEvolutionNode(
  request: RestoreSkillEvolutionRequest,
): Promise<RestoreSkillEvolutionResponse> {
  return sendJson<RestoreSkillEvolutionResponse>(SKILL_EVOLUTION_ROUTES.restore, 'POST', request);
}


/* ---- Issue #110: immutable skill versions, controlled trials and rollback ---- */

/** The single-line CAS conflict copy shared by the drawer, the panel and the retire dialog. */
export const SKILL_VERSION_CONFLICT_MESSAGE = '版本已被其他操作更新，请刷新后重试';

export interface StartSkillVersionTrialRequest {
  graphId: string;
  nodeId: string;
  /** The candidate version being trialled. */
  candidateVersionId: string;
  /** Current active version the candidate is compared against. */
  baselineVersionId?: string;
  mode: SkillVersionTrialMode;
  /** Requested number of trial samples (default 3, hard cap 10). */
  sampleN: number;
  /**
   * Optional shadow sample item keys. When omitted the server derives the first `sampleN`
   * items from the most recent run; a single key is also accepted as `itemKey` by the server.
   */
  itemKeys?: string[];
  /** Source run the shadow sample inputs are frozen from; absent uses the latest run. */
  sourceRunId?: string;
}

/** Retire request: the contract shape plus the safety fallback target the server requires. */
export interface RetireSkillVersionClientRequest extends RetireSkillVersionRequest {
  /** Historical stable version to fall back to when retiring the active version. */
  fallbackVersionId?: string;
  /** Restore the public skill baseline instead of another version. */
  restoreBase?: boolean;
  /** Optional pointer epoch CAS guard. */
  epoch?: number;
}

function unwrapSkillVersion(
  value: SkillVersionView | { version?: SkillVersionView; activeVersion?: SkillVersionView },
): SkillVersionView {
  if (typeof value === 'object' && value !== null && 'version' in value && value.version !== undefined) {
    return value.version;
  }
  return value as SkillVersionView;
}

function unwrapSkillVersionTrial(
  value: SkillVersionTrialView | { trial?: SkillVersionTrialView },
): SkillVersionTrialView {
  if (typeof value === 'object' && value !== null && 'trial' in value && value.trial !== undefined) {
    return value.trial;
  }
  return value as SkillVersionTrialView;
}

function unwrapSkillVersionTrialList(
  value: SkillVersionTrialView[] | { trials?: SkillVersionTrialView[] },
): SkillVersionTrialView[] {
  if (Array.isArray(value)) return value;
  return Array.isArray(value?.trials) ? value.trials : [];
}

/** List a node's immutable versions, newest first (`GET /workbench/evolution/versions`).
 *
 * Issue #153: returns the full {@link ListSkillVersionsResponse} — `versions` plus the
 * node-local `totalVersions` (independent of the limit) and the bounded `events[]` restore
 * audit trail — so the 修改历史 timeline can show true numbers and restore history.
 */
export async function listSkillVersions(
  graphId: string,
  nodeId: string,
): Promise<ListSkillVersionsResponse> {
  const query = new URLSearchParams({ graphId, nodeId });
  const result = await sendJson<
    SkillVersionView[] | ListSkillVersionsResponse
  >(`${SKILL_EVOLUTION_ROUTES.versions}?${query.toString()}`, 'GET');
  if (Array.isArray(result)) return { versions: result };
  return {
    versions: Array.isArray(result?.versions) ? result.versions : [],
    ...(typeof result.totalVersions === 'number' ? { totalVersions: result.totalVersions } : {}),
    ...(Array.isArray(result.events) ? { events: result.events } : {}),
  };
}

/** Promote one immutable version to be the node's active version (`POST .../versions/:id/promote`). */
export async function promoteSkillVersion(
  versionId: string,
  request: PromoteSkillVersionRequest,
): Promise<SkillVersionView> {
  const result = await sendJson<
    SkillVersionView | { version?: SkillVersionView; activeVersion?: SkillVersionView }
  >(SKILL_EVOLUTION_ROUTES.promote.replace(':id', encodeURIComponent(versionId)), 'POST', request);
  return unwrapSkillVersion(result);
}

/** Retire a version; retiring the active one requires a fallback target or baseline restore. */
export async function retireSkillVersion(
  versionId: string,
  request: RetireSkillVersionClientRequest,
): Promise<SkillVersionView> {
  const result = await sendJson<
    SkillVersionView | { version?: SkillVersionView; activeVersion?: SkillVersionView }
  >(SKILL_EVOLUTION_ROUTES.retire.replace(':id', encodeURIComponent(versionId)), 'POST', request);
  return unwrapSkillVersion(result);
}

/** Manually roll the node back to a retired/rolled-back/active version. */
export async function rollbackSkillVersion(
  request: RollbackSkillVersionRequest,
): Promise<SkillVersionView> {
  const result = await sendJson<
    SkillVersionView | { version?: SkillVersionView; activeVersion?: SkillVersionView }
  >(SKILL_EVOLUTION_ROUTES.rollbackTo, 'POST', request);
  return unwrapSkillVersion(result);
}

/** Start a controlled shadow/nextN trial for one candidate version. */
export async function startSkillVersionTrial(
  request: StartSkillVersionTrialRequest,
): Promise<SkillVersionTrialView> {
  const result = await sendJson<
    SkillVersionTrialView | { trial?: SkillVersionTrialView }
  >(SKILL_EVOLUTION_ROUTES.trials, 'POST', request);
  return unwrapSkillVersionTrial(result);
}

/** List a node's controlled trials, newest first (`GET /workbench/evolution/trials`). */
export async function listSkillVersionTrials(
  graphId: string,
  nodeId: string,
): Promise<SkillVersionTrialView[]> {
  const query = new URLSearchParams({ graphId, nodeId });
  const result = await sendJson<
    SkillVersionTrialView[] | { trials?: SkillVersionTrialView[] }
  >(`${SKILL_EVOLUTION_ROUTES.trials}?${query.toString()}`, 'GET');
  return unwrapSkillVersionTrialList(result);
}

/** Whether a failed version action lost the pointer CAS race (409). */
export function isSkillVersionConflict(cause: unknown): boolean {
  if (cause instanceof ApiRequestError && cause.status === 409) return true;
  if (!(cause instanceof Error)) return false;
  return /version_conflict|epoch_conflict|版本已被其他操作更新/i.test(cause.message);
}

/**
 * Extract the fail-closed safety blockers from a 400 `trial_ineligible` response.
 *
 * Returns `null` for any other failure so callers can rethrow it as a normal error. The
 * dialog renders these exact reasons and never triggers a run when present.
 */
export function trialIneligibleReasons(cause: unknown): TrialBlockedReason[] | null {
  const code = cause instanceof ApiRequestError ? (cause as ApiRequestFailure).code : undefined;
  const message = cause instanceof Error ? cause.message : '';
  const ineligible =
    code === 'trial_ineligible' ||
    message === 'trial_ineligible' ||
    /不可自动试跑|trial_ineligible/i.test(message);
  if (!ineligible) return null;
  const details = cause instanceof ApiRequestError ? (cause as ApiRequestFailure).details : undefined;
  const topLevel = cause instanceof ApiRequestError ? (cause as ApiRequestFailure).reasons : undefined;
  const raw =
    topLevel !== undefined
      ? topLevel
      : typeof details === 'object' && details !== null
        ? (details as { reasons?: unknown }).reasons
        : undefined;
  const list = Array.isArray(raw)
    ? raw.filter((item): item is string => typeof item === 'string' && item.trim() !== '')
    : [];
  if (list.length > 0) return list.map((message) => ({ message }));
  return [
    {
      message:
        message !== '' && message !== 'trial_ineligible'
          ? message
          : '当前步骤存在外部副作用或不受支持的脚本原语，已按 fail-closed 拦截，0 次触发实际运行',
    },
  ];
}

/**
 * Evolution history records for the draft graph, newest first (Issue #68 D6).
 *
 * `cursor` and `unreadOnly` are optional; the default lists every record of the graph.
 */
export function listSkillEvolutionRecords(
  request: ListSkillEvolutionRecordsRequest,
): Promise<ListSkillEvolutionRecordsResponse> {
  const query = new URLSearchParams();
  query.set('graphId', request.graphId);
  if (request.cursor !== undefined) query.set('cursor', request.cursor);
  if (request.unreadOnly === true) query.set('unreadOnly', 'true');
  return sendJson<ListSkillEvolutionRecordsResponse>(
    `${SKILL_EVOLUTION_ROUTES.records}?${query.toString()}`,
    'GET',
  );
}

/** Hard cap on pages walked by {@link listAllSkillEvolutionRecords} (safety guard). */
export const SKILL_EVOLUTION_RECORDS_MAX_PAGES = 20;

/**
 * Every evolution record of one draft graph, walking `nextCursor` to the end (Issue #68
 * F2c P1-4).
 *
 * The server pages the merged records list (default 20 rows). The drawer's unread total,
 * focus-by-record lookup and per-node mark-read all need the whole history, and the records
 * volume is small, so the client collects every page instead of silently dropping
 * `nextCursor`. Duplicate ids across offset pages (a row inserted between requests) are
 * removed; the page count is capped as a runaway guard.
 */
export async function listAllSkillEvolutionRecords(request: {
  graphId: string;
  unreadOnly?: boolean;
}): Promise<{ records: SkillEvolutionRecordView[] }> {
  const records: SkillEvolutionRecordView[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  for (let pageIndex = 0; pageIndex < SKILL_EVOLUTION_RECORDS_MAX_PAGES; pageIndex += 1) {
    const page = await listSkillEvolutionRecords({
      graphId: request.graphId,
      ...(request.unreadOnly === true ? { unreadOnly: true } : {}),
      ...(cursor === undefined ? {} : { cursor }),
    });
    for (const record of page.records ?? []) {
      if (seen.has(record.id)) continue;
      seen.add(record.id);
      records.push(record);
    }
    const next = page.nextCursor;
    if (next === undefined || next === '' || next === cursor) break;
    cursor = next;
  }
  return { records };
}

/** One evolution record plus its attempt detail (Issue #68 D6). */
export function getSkillEvolutionRecord(
  request: GetSkillEvolutionRecordRequest,
): Promise<GetSkillEvolutionRecordResponse> {
  return sendJson<GetSkillEvolutionRecordResponse>(
    `${SKILL_EVOLUTION_ROUTES.record}?id=${encodeURIComponent(request.id)}`,
    'GET',
  );
}

/**
 * Batch mark evolution records read (Issue #68 D6).
 *
 * `ids` marks just those records; omitting it marks every unread record of `graphId`
 * (「全部标为已读」).
 */
export function markSkillEvolutionRecordsRead(
  request: MarkSkillEvolutionRecordsReadRequest,
): Promise<MarkSkillEvolutionRecordsReadResponse> {
  return sendJson<MarkSkillEvolutionRecordsReadResponse>(
    SKILL_EVOLUTION_ROUTES.markRecordsRead,
    'POST',
    request,
  );
}

export function listRuns(params?: {
  graphId?: string;
  status?: string;
  cursor?: string;
  limit?: number;
}): Promise<ListRunsResponse> {
  const query = new URLSearchParams();
  if (params?.graphId !== undefined) query.set('graphId', params.graphId);
  if (params?.status !== undefined) query.set('status', params.status);
  if (params?.cursor !== undefined) query.set('cursor', params.cursor);
  if (params?.limit !== undefined) query.set('limit', String(params.limit));
  const suffix = query.size === 0 ? '' : `?${query.toString()}`;
  return sendJson<ListRunsResponse>(`/runs${suffix}`, 'GET').then(normaliseRunPage);
}

/**
 * Accept either page shape from `/runs`.
 *
 * The route returned a bare array before this cycle, and a control plane built from an older
 * commit can still be serving one. Reading `.runs` off an array yields `undefined`, and the
 * shell then indexes it — which unmounts the whole app to a blank page over a shape
 * mismatch in one list. Normalising here keeps that failure a missing run list instead of a
 * dead workbench.
 */
function normaliseRunPage(page: ListRunsResponse | RunHistoryEntry[]): ListRunsResponse {
  if (Array.isArray(page)) return { runs: page };
  return page;
}

export function listPendingApprovals(graphId?: string): Promise<ListPendingApprovalsResponse> {
  return sendJson<ListPendingApprovalsResponse>(
    graphId === undefined
      ? '/approvals/pending'
      : `/approvals/pending?graphId=${encodeURIComponent(graphId)}`,
    'GET',
  );
}

/** Stop the whole run: every live job, plus the orchestration itself. */
export function abortRun(runId: string): Promise<AbortRunResponse> {
  return sendJson<AbortRunResponse>(`/runs/${encodeURIComponent(runId)}/abort`, 'POST', {});
}

export function listDeliverables(runId: string): Promise<ListDeliverablesResponse> {
  return sendJson<ListDeliverablesResponse>(
    `/runs/${encodeURIComponent(runId)}/deliverables`,
    'GET',
  );
}

export function listWorkflows(): Promise<ListWorkflowsResponse> {
  return sendJson<ListWorkflowsResponse>('/workflows', 'GET');
}

export function createWorkflow(request: CreateWorkflowRequest): Promise<CreateWorkflowResponse> {
  return sendJson<CreateWorkflowResponse>('/workflows', 'POST', request);
}

/** Credential-free v2 export of one workflow for the download entry. */
export function exportWorkflow(graphId: string): Promise<WorkflowExportV2> {
  return sendJson<WorkflowExportV2>(
    `/workflows/${encodeURIComponent(graphId)}/export`,
    'GET',
  );
}

/**
 * `POST /api/workflows/import` accepts a top-level `dryRun`: with `dryRun: true` it only
 * returns the match plan and creates no workflow, so the wizard can discover which slots
 * need a decision before anything is persisted. The real import keeps the old behaviour.
 */
export interface ImportWorkflowRequestWithDryRun extends ImportWorkflowRequest {
  dryRun?: boolean;
}

/**
 * A `dryRun: true` response mirrors a real import and only adds `dryRun: true`: its
 * `graphId`/`name` are placeholders, and no workflow or draft was written.
 */
export type ImportWorkflowPreviewResult = ImportWorkflowResult & { dryRun: true };

/** Create a new workflow from a v1/v2 export document, optionally previewing or remapping. */
export function importWorkflow(
  request: ImportWorkflowRequest & { dryRun: true },
): Promise<ImportWorkflowPreviewResult>;
export function importWorkflow(
  request: ImportWorkflowRequest & { dryRun?: false },
): Promise<ImportWorkflowResult>;
export function importWorkflow(
  request: ImportWorkflowRequestWithDryRun,
): Promise<ImportWorkflowResult | ImportWorkflowPreviewResult>;
export function importWorkflow(
  request: ImportWorkflowRequestWithDryRun,
): Promise<ImportWorkflowResult | ImportWorkflowPreviewResult> {
  return sendJson<ImportWorkflowResult | ImportWorkflowPreviewResult>(
    '/workflows/import',
    'POST',
    request,
  );
}

/* ------------------------------------------------------------------ *
 * Build jobs (Issue #35): the background, resumable "build a workflow
 * from a sentence" task. The prompt path POSTs a job, subscribes to its
 * SSE stream, and drives the progress UI from the projected events.
 * ------------------------------------------------------------------ */

export interface CreateBuildJobRequest {
  name: string;
  instruction: string;
  attachments?: SourceAttachment[];
}

export interface CreateBuildJobResponse {
  creationId: string;
  graphId: string;
}

/** One active/recoverable job, as the 2B top-bar badge reads it. */
export interface ActiveBuildJobSummary {
  creationId: string;
  graphId: string;
  status: BuildJobStatus;
  round: number;
  updatedAt: number;
  /** The original (already scrubbed) request, so resuming can restore it into the card/card box. */
  instruction: string;
}

/** Start a build job. 202 with the ids the stream and canvas key off. */
export function createBuildJob(request: CreateBuildJobRequest): Promise<CreateBuildJobResponse> {
  return sendJson<CreateBuildJobResponse>('/build-jobs', 'POST', request);
}

/** Jobs still running or awaiting recovery — the source of the resume badge. */
export function listActiveBuildJobs(): Promise<ActiveBuildJobSummary[]> {
  return sendJson<ActiveBuildJobSummary[]>('/build-jobs?status=active', 'GET');
}

/** Stop a running job; it keeps its last valid draft as a recoverable scene. */
export function stopBuildJob(creationId: string): Promise<void> {
  return send(`/build-jobs/${encodeURIComponent(creationId)}/stop`, 'POST', {});
}

/** Continue a soft-paused job with a fresh repair budget on the current draft. */
export function continueBuildJob(creationId: string): Promise<void> {
  return send(`/build-jobs/${encodeURIComponent(creationId)}/continue`, 'POST', {});
}

/** Retry: with an instruction it regenerates from the edited request, without it retries as-is. */
export function retryBuildJob(
  creationId: string,
  instruction?: string,
  name?: string,
): Promise<void> {
  const body: { instruction?: string; name?: string } = {};
  if (instruction !== undefined) body.instruction = instruction;
  if (name !== undefined) body.name = name;
  return send(`/build-jobs/${encodeURIComponent(creationId)}/retry`, 'POST', body);
}

/** Abandon the draft and return to an empty workbench; no workflow is written. */
export function abandonBuildJob(creationId: string): Promise<void> {
  return send(`/build-jobs/${encodeURIComponent(creationId)}/abandon`, 'POST', {});
}

export function listWorkflowTemplates(): Promise<ListWorkflowTemplatesResponse> {
  return sendJson<ListWorkflowTemplatesResponse>('/workflow-templates', 'GET');
}

export function renameWorkflow(graphId: string, name: string): Promise<ListWorkflowsResponse> {
  return sendJson<ListWorkflowsResponse>(
    `/workflows/${encodeURIComponent(graphId)}`,
    'PUT',
    { name },
  );
}

export function deleteWorkflow(graphId: string): Promise<ListWorkflowsResponse> {
  return sendJson<ListWorkflowsResponse>(
    `/workflows/${encodeURIComponent(graphId)}`,
    'DELETE',
  );
}

export function getSettings(): Promise<SettingsResponse> {
  return sendJson<SettingsResponse>('/settings', 'GET');
}

/**
 * Save a manual artifact version.
 *
 * Metadata only. The bytes go through the signed upload target first, so this call never
 * carries an image or a text body inside JSON.
 */
export function saveArtifactVersion(
  artifactId: string,
  request: SaveArtifactVersionRequest,
): Promise<SaveArtifactVersionResponse> {
  return sendJson<SaveArtifactVersionResponse>(
    `/artifacts/${encodeURIComponent(artifactId)}`,
    'PUT',
    request,
  );
}

/**
 * Drop a manual artifact version so the AI original is what downstream sees again.
 *
 * The restore is a delete rather than a write: there is only ever one manual row, and
 * "restored" is the absence of it.
 */
export function restoreArtifactVersion(artifactId: string): Promise<void> {
  return send(`/artifacts/${encodeURIComponent(artifactId)}/manual-version`, 'DELETE');
}

export function getSkill(skillId: string): Promise<SkillDetailResponse> {
  return sendJson<SkillDetailResponse>(`/skills/${encodeURIComponent(skillId)}`, 'GET');
}

/** A signed upload target for entry files and for artifact replacement bytes. */
export interface UploadTarget {
  uploadUrl: string;
  storageUri: string;
  key: string;
}

export function createUploadTarget(request: {
  fileName: string;
  contentType: string;
}): Promise<UploadTarget> {
  return sendJson<UploadTarget>('/storage/upload-target', 'POST', request);
}

export function getRun(runId: string): Promise<RunView> {
  return sendJson<RunView>(`/runs/${encodeURIComponent(runId)}`, 'GET');
}

/**
 * The frozen graph a run was triggered from (Issue #52 milestone 1).
 *
 * A run snapshots its `GraphIR` at trigger time; the editor's draft may have moved on since.
 * The canvas compares this against the current draft to decide whether it is replaying a
 * historical shape and should render read-only.
 */
export interface RunGraphResponse {
  graph: GraphIR;
  graphVersion: number;
  /** The run the frozen graph belongs to (Issue #122); the server already returns it. */
  runId?: string;
  /** The workflow the run belongs to, for cross-workflow ownership checks. */
  graphId?: string;
}

export function getRunGraph(runId: string): Promise<RunGraphResponse> {
  return sendJson<RunGraphResponse>(`/runs/${encodeURIComponent(runId)}/graph`, 'GET');
}

/**
 * Delete one run and everything it left behind.
 *
 * A locked (favorited) run answers with a 4xx whose body carries a 「锁定」 hint; the caller
 * surfaces that message and leaves the row in place.
 */
export interface DeleteRunResponse {
  /** `true` from the frozen contract; the self-host route instead returns counters. */
  deleted?: true;
  freedBytes?: number;
  runsDeleted?: number;
  objectsDeleted?: number;
  bytesFreed?: number;
  workdirsDeleted?: number;
}

export function deleteRun(runId: string): Promise<DeleteRunResponse> {
  return sendJson<DeleteRunResponse>(`/runs/${encodeURIComponent(runId)}`, 'DELETE');
}

/** The persisted bookmark/lock state returned by `PUT /runs/:runId/favorite`. */
export interface RunFavoriteResponse {
  runId: string;
  favorite: boolean;
  /** ISO timestamp when locked, or `null` when unlocked. */
  lockedAt: string | null;
}

/**
 * Bookmark / lock one run (`PUT /runs/:runId/favorite`).
 *
 * `favorite` drives the ⭐ star; `locked` sets or clears `locked_at`, which makes DELETE answer
 * 409 `run_locked` until cleared. At least one field is required by the route. The persisted
 * state comes back so the toggle reconciles to the server instead of drifting.
 */
export function setRunFavorite(
  runId: string,
  patch: { favorite?: boolean; locked?: boolean },
): Promise<RunFavoriteResponse> {
  return sendJson<RunFavoriteResponse>(
    `/runs/${encodeURIComponent(runId)}/favorite`,
    'PUT',
    patch,
  );
}

/* ------------------------------------------------------------------ *
 * Storage & cleanup (Issue #52 settings centre 「存储与清理」)
 * ------------------------------------------------------------------ */

/**
 * This workspace's footprint, as the settings centre reads it.
 *
 * The frozen contract names are `artifactsBytes` / `workdirsBytes` / `runCount`; the self-host
 * route currently returns the same three facts as `artifactBytes` / `tempWorkdirBytes` /
 * `historyRuns` (plus object/dir counts). Both are optional here and normalised in the UI, so
 * the section works against either naming without a second round-trip change.
 */
export interface StorageUsage {
  artifactsBytes?: number;
  workdirsBytes?: number;
  runCount?: number;
  artifactBytes?: number;
  tempWorkdirBytes?: number;
  historyRuns?: number;
  artifactObjects?: number;
  tempWorkdirDirs?: number;
  totalBytes?: number;
}

/** The effective retention policy the settings centre edits. */
export interface StorageRetention {
  keepLastN: number | null;
  keepDays: number | null;
  permanent: boolean;
  /** Master opt-in for the automatic sweep (Issue #52 safety fix). Default `false`. */
  autoPruneEnabled?: boolean;
  workdirSuccessTtlHours: number;
  workdirFailTtlHours: number;
}

export function getStorageUsage(): Promise<StorageUsage> {
  return sendJson<StorageUsage>('/storage/usage', 'GET');
}

export function getStorageRetention(): Promise<StorageRetention> {
  return sendJson<StorageRetention>('/storage/retention', 'GET');
}

export function putStorageRetention(
  patch: Partial<StorageRetention>,
): Promise<StorageRetention> {
  return sendJson<StorageRetention>('/storage/retention', 'PUT', patch);
}

export interface CleanupStorageResponse {
  /** The frozen contract's field. */
  freedBytes?: number;
  /** The self-host route's field; the UI reads whichever is present. */
  bytesFreed?: number;
  runsDeleted?: number;
  objectsDeleted?: number;
}

export function cleanupStorage(mode: 'temp_dirs' | 'expired_runs'): Promise<CleanupStorageResponse> {
  return sendJson<CleanupStorageResponse>('/storage/cleanup', 'POST', { mode });
}

/**
 * `POST /runs` with the stage-B trial scope + frozen list refs (both are on the frozen
 * `StartRunRequest` contract now; re-exporting TrialScope keeps existing imports working).
 */
export type StartRunRequestWithTrial = StartRunRequest & {
  trialScope?: TrialScope;
  modelOverrides?: StartRunModelOverrides;
};
export type { TrialScope };
export type { RunNodeEvolutionStatusResponse };
export type {
  ImportWorkflowRequest,
  ImportWorkflowResult,
  ModelDefaultsResponse,
  ModelPreflightAffectedStep,
  ModelReadiness,
  ModelsResponse,
  StartRunModelOverrides,
  WorkflowExportV1,
  WorkflowExportV2,
};

export function startRun(request: StartRunRequestWithTrial): Promise<StartRunResponse> {
  return sendJson<StartRunResponse>('/runs', 'POST', request);
}

/* ------------------------------------------------------------------ *
 * Per-item concurrency / batch review (Issue #52 stage B)
 * ------------------------------------------------------------------ */

/** One per-item row the items API returns. Field names mirror the B3 contract verbatim. */
export interface RunNodeItem {
  itemKey: string;
  elementId?: string;
  title?: string;
  state: string;
  attempt: number;
  /**
   * The run's lineage grouping for this item (`run_items.lineage_id`), e.g. `lineage:videos`.
   *
   * Optional because the items route may not echo it yet; when present the canvas groups
   * swimlane families by it instead of re-deriving the chain from the graph.
   */
  lineageId?: string;
  durationMs?: number;
  tokens?: number;
  variantHash?: string;
  error?: string;
  preview?: { kind: string; url?: string; text?: string; truncated?: boolean };
  /** The artifact row this item produced, for fetching the full body when truncated. */
  artifactId?: string;
  /** True while this item is queued waiting for a free browser window (Issue #156/#159). */
  waitingForBrowser?: boolean;
  /** How many queued items are ahead of this one in the browser queue. */
  waitingAhead?: number;
}

export interface NodeItemsResponse {
  nodeId: string;
  autoRelease: boolean;
  items: RunNodeItem[];
  /** Authoritative planned item count for the step (Issue #167); absent means unknown. */
  plannedTotal?: number;
}

export type ItemApprovalAction = 'adopt' | 'adjust' | 'reject' | 'exclude';

export interface ItemApprovalBody {
  action: ItemApprovalAction;
  instruction?: string;
  editedContent?: string;
}

/** `GET /runs/:runId/nodes/:nodeId/items` */
export function getNodeItems(runId: string, nodeId: string): Promise<NodeItemsResponse> {
  return sendJson<NodeItemsResponse>(
    `/runs/${encodeURIComponent(runId)}/nodes/${encodeURIComponent(nodeId)}/items`,
    'GET',
  );
}

/**
 * `GET /runs/:runId/nodes/:nodeId/evolution-status` (Issue #52 stage B, WP-B4).
 *
 * Failure is tolerated by the drawer: a 404 on a run without guarantees or a transient
 * network error simply leaves the hot-inheritance bar hidden.
 */
export function getNodeEvolutionStatus(
  runId: string,
  nodeId: string,
): Promise<RunNodeEvolutionStatusResponse> {
  return sendJson<RunNodeEvolutionStatusResponse>(
    `/runs/${encodeURIComponent(runId)}/nodes/${encodeURIComponent(nodeId)}/evolution-status`,
    'GET',
  );
}

/** `POST /runs/:runId/nodes/:nodeId/items/:itemKey/approval` → `{ ok: true }`. */
export interface ItemApprovalResponse {
  ok: true;
}

export function submitItemApproval(
  runId: string,
  nodeId: string,
  itemKey: string,
  body: ItemApprovalBody,
): Promise<ItemApprovalResponse> {
  return sendJson<ItemApprovalResponse>(
    `/runs/${encodeURIComponent(runId)}/nodes/${encodeURIComponent(nodeId)}/items/${encodeURIComponent(itemKey)}/approval`,
    'POST',
    body,
  );
}

/** `POST /runs/:runId/nodes/:nodeId/items/batch-approval` → `{ ok: true, count }`. */
export interface BatchApprovalResponse {
  ok: true;
  count: number;
}

export function submitBatchApproval(
  runId: string,
  nodeId: string,
  body: { action: 'adopt' | 'exclude'; itemKeys?: string[] },
): Promise<BatchApprovalResponse> {
  return sendJson<BatchApprovalResponse>(
    `/runs/${encodeURIComponent(runId)}/nodes/${encodeURIComponent(nodeId)}/items/batch-approval`,
    'POST',
    body,
  );
}

/** `PUT /runs/:runId/nodes/:nodeId/auto-release` → `{ ok: true, enabled }`. */
export interface AutoReleaseResponse {
  ok: true;
  enabled: boolean;
}

export function putAutoRelease(
  runId: string,
  nodeId: string,
  enabled: boolean,
): Promise<AutoReleaseResponse> {
  return sendJson<AutoReleaseResponse>(
    `/runs/${encodeURIComponent(runId)}/nodes/${encodeURIComponent(nodeId)}/auto-release`,
    'PUT',
    { enabled },
  );
}

/**
 * `POST /runs/:runId/nodes/:nodeId/items/retry-failed`
 *
 * Without `itemKeys` this is the contract's one-click "retry only the failed items"; the
 * progress matrix's per-row retry passes one key in the same body so a single row can be
 * retried through the same route.
 */
export interface RetryFailedItemsResponse {
  runId: string;
  itemKeys: string[];
}

export function retryFailedItems(
  runId: string,
  nodeId: string,
  itemKeys?: string[],
): Promise<RetryFailedItemsResponse> {
  return sendJson<RetryFailedItemsResponse>(
    `/runs/${encodeURIComponent(runId)}/nodes/${encodeURIComponent(nodeId)}/items/retry-failed`,
    'POST',
    itemKeys === undefined ? {} : { itemKeys },
  );
}

/** `POST /runs/:runId/freeze-list` body `{ nodeId }` — freeze any upstream list as test data. */
export interface FreezeListResponse {
  /** The created immutable list id, passed back as `frozenLists[nodeId]` on later runs. */
  frozenListId?: string;
  /** The resolved artifact node whose list was frozen. */
  nodeId?: string;
  /** How many items the frozen list holds. */
  count?: number;
  frozen?: boolean;
  frozenCount?: number;
  itemKeys?: string[];
}

export function freezeList(runId: string, nodeId: string): Promise<FreezeListResponse> {
  return sendJson<FreezeListResponse>(`/runs/${encodeURIComponent(runId)}/freeze-list`, 'POST', {
    nodeId,
  });
}

/**
 * `GET /workflows/:graphId/frozen-lists` — the frozen lists this workflow already has.
 *
 * The body shape is left to `parseFrozenLists`, because the route is shared with the control
 * plane's own implementation and a page load must not break just because the envelope is an
 * array rather than `{ frozenLists: [...] }`. A failure here is tolerated by the caller: the
 * badge simply stays off.
 */
export function getWorkflowFrozenLists(graphId: string): Promise<unknown> {
  return sendJson<unknown>(`/workflows/${encodeURIComponent(graphId)}/frozen-lists`, 'GET');
}

/**
 * What a sample trial returns.
 *
 * The B1 route starts a child run seeded with one item and answers `{ runId }`; the UI
 * enriches that with the child's item preview when it becomes available. The optional
 * before/after fields keep the drawer's compare card testable with a direct result too.
 */
export interface SampleTrialResponse {
  runId?: string;
  itemKey?: string;
  state?: string;
  before?: { kind?: string; url?: string; text?: string; error?: string };
  after?: { kind?: string; url?: string; text?: string; error?: string };
  preview?: { kind: string; url?: string; text?: string };
  error?: string;
}

/** `POST /runs/:runId/nodes/:nodeId/sample-trial` — run one picked sample through the step. */
export function sampleTrial(
  runId: string,
  nodeId: string,
  body: { itemKey: string; patch?: Partial<StepNode> },
): Promise<SampleTrialResponse> {
  return sendJson<SampleTrialResponse>(
    `/runs/${encodeURIComponent(runId)}/nodes/${encodeURIComponent(nodeId)}/sample-trial`,
    'POST',
    body,
  );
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

/**
 * Re-run one node.
 *
 * `scope` is the difference between "recompute this card" and "recompute this card and
 * everything downstream of it". `single` deliberately leaves the dependants stale — the
 * canvas marks them — because an operator comparing two attempts at one step does not want
 * the whole tail re-billed.
 */
export function rerunNode(
  runId: string,
  nodeId: string,
  options: { scope: 'single' | 'downstream'; revisionInstruction?: string },
): Promise<RerunNodeResponse> {
  return sendJson<RerunNodeResponse>(
    `/runs/${encodeURIComponent(runId)}/nodes/${encodeURIComponent(nodeId)}/rerun`,
    'POST',
    options,
  );
}

/**
 * 人工接力：用人工提供的产物替代某失败步骤的产出产物，并让运行从那里继续。
 */
export function submitRelay(
  runId: string,
  nodeId: string,
  body: RelayStepRequest,
): Promise<RelayStepResponse> {
  return sendJson<RelayStepResponse>(
    `/runs/${encodeURIComponent(runId)}/nodes/${encodeURIComponent(nodeId)}/relay`,
    'POST',
    body,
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

// ---------------------------------------------------------------------------
// Browser Use: profiles, settings pre-login and the canvas login drawer
// ---------------------------------------------------------------------------

export interface CreateBrowserProfileRequest {
  profileKey: string;
  displayName: string;
  startUrl: string;
  allowedDomains: string[];
}

/**
 * A Live View session: the iframe URL and, for a short-lived ticket, its expiry.
 *
 * `issueBrowserLiveViewTicket` still returns `expiresAt` (the handshake ticket clock), but a
 * settings-page pre-login session (`startBrowserLoginSession`) no longer does — human login
 * waits indefinitely (Issue #30), so that route omits the field.
 */
export interface BrowserLoginSession {
  sessionId: string;
  embedUrl: string;
  expiresAt?: string;
  /** Whether the minted ticket blocks keyboard/mouse input (Issue #23 WP3 read-only watch). */
  readOnly?: boolean;
}

export function listBrowserProfiles(): Promise<{ profiles: BrowserProfileSummary[] }> {
  return sendJson<{ profiles: BrowserProfileSummary[] }>('/browser/profiles', 'GET');
}

export function createBrowserProfile(
  request: CreateBrowserProfileRequest,
): Promise<{ profile: BrowserProfileSummary }> {
  return sendJson<{ profile: BrowserProfileSummary }>('/browser/profiles', 'POST', request);
}

export function updateBrowserProfile(
  profileKey: string,
  request: { displayName?: string; startUrl?: string; allowedDomains?: string[] },
): Promise<{ profile: BrowserProfileSummary }> {
  return sendJson<{ profile: BrowserProfileSummary }>(
    `/browser/profiles/${encodeURIComponent(profileKey)}`,
    'PUT',
    request,
  );
}

export function deleteBrowserProfile(profileKey: string): Promise<void> {
  return send(`/browser/profiles/${encodeURIComponent(profileKey)}`, 'DELETE');
}

/** Open a settings-page pre-login session for a profile (starts a fresh browser container). */
export function startBrowserLoginSession(profileKey: string): Promise<BrowserLoginSession> {
  return sendJson<BrowserLoginSession>(
    `/browser/profiles/${encodeURIComponent(profileKey)}/login-session`,
    'POST',
    {},
  );
}

/** Issue a Live View ticket for an already-open session (path A: online in-place login). */
export function issueBrowserLiveViewTicket(
  sessionId: string,
  options: { readOnly?: boolean } = {},
): Promise<BrowserLoginSession> {
  // Default interactive (readOnly:false): this is the login path, where the operator must be
  // able to type. Read-only Live Watch (Issue #23 WP3) passes `readOnly:true` explicitly so the
  // server-side gate blocks keyboard/mouse while merely watching.
  const readOnly = options.readOnly ?? false;
  return sendJson<BrowserLoginSession>(
    `/browser/sessions/${encodeURIComponent(sessionId)}/live-view-ticket`,
    'POST',
    { readOnly },
  );
}

/**
 * `GET/POST /api/browser/sessions/:id/window` — the desktop local browser window state.
 *
 * Mirrors the control-plane route (Issue #183): optional runtime telemetry (`frameStalled`,
 * `activeUrl`, …) and live hand-back queue fields ride along with the lifecycle state.
 */
export interface BrowserSessionWindowState {
  available: boolean;
  visible: boolean;
  state: BrowserWindowLifecycleState;
  platform?: string;
  reason?: string;
  frameStalled?: boolean;
  stalledSinceMs?: number;
  lastFrameAtMs?: number | null;
  activeUrl?: string;
  tabCount?: number;
  queued?: boolean;
  waitingAhead?: number;
  queuePosition?: number;
}

export interface BrowserSessionWindowResponse {
  window: BrowserSessionWindowState;
  ticket?: BrowserLiveViewTicket;
}

export type BrowserSessionWindowAction = 'show' | 'hide' | 'reopen';

export interface BrowserSessionWindowActionRequest {
  action: BrowserSessionWindowAction;
  focus?: boolean;
}

const WINDOW_STATES: readonly BrowserWindowLifecycleState[] = [
  'normal',
  'minimized',
  'hidden',
  'closed',
  'unavailable',
];

function normalizeBrowserSessionWindow(payload: unknown): BrowserSessionWindowResponse {
  const record =
    payload !== null && typeof payload === 'object' && !Array.isArray(payload)
      ? (payload as Record<string, unknown>)
      : {};
  const rawWindow =
    record['window'] !== null &&
    typeof record['window'] === 'object' &&
    !Array.isArray(record['window'])
      ? (record['window'] as Record<string, unknown>)
      : record;
  const rawState = rawWindow['state'];
  const state = WINDOW_STATES.includes(rawState as BrowserWindowLifecycleState)
    ? (rawState as BrowserWindowLifecycleState)
    : 'unavailable';
  const window: BrowserSessionWindowState = {
    available: rawWindow['available'] === true,
    visible: rawWindow['visible'] === true,
    state,
  };
  if (typeof rawWindow['platform'] === 'string') window.platform = rawWindow['platform'];
  if (typeof rawWindow['reason'] === 'string') window.reason = rawWindow['reason'];
  if (typeof rawWindow['frameStalled'] === 'boolean') {
    window.frameStalled = rawWindow['frameStalled'];
  }
  if (
    typeof rawWindow['stalledSinceMs'] === 'number' &&
    Number.isFinite(rawWindow['stalledSinceMs'])
  ) {
    window.stalledSinceMs = rawWindow['stalledSinceMs'];
  }
  if (
    typeof rawWindow['lastFrameAtMs'] === 'number' ||
    rawWindow['lastFrameAtMs'] === null
  ) {
    window.lastFrameAtMs = rawWindow['lastFrameAtMs'] as number | null;
  }
  if (typeof rawWindow['activeUrl'] === 'string') window.activeUrl = rawWindow['activeUrl'];
  if (typeof rawWindow['tabCount'] === 'number' && Number.isFinite(rawWindow['tabCount'])) {
    window.tabCount = rawWindow['tabCount'];
  }
  if (typeof rawWindow['queued'] === 'boolean') window.queued = rawWindow['queued'];
  if (
    typeof rawWindow['waitingAhead'] === 'number' &&
    Number.isFinite(rawWindow['waitingAhead'])
  ) {
    window.waitingAhead = rawWindow['waitingAhead'];
  }
  if (
    typeof rawWindow['queuePosition'] === 'number' &&
    Number.isFinite(rawWindow['queuePosition'])
  ) {
    window.queuePosition = rawWindow['queuePosition'];
  }
  const rawTicket = record['ticket'];
  const ticket =
    rawTicket !== null && typeof rawTicket === 'object' && !Array.isArray(rawTicket)
      ? (rawTicket as BrowserLiveViewTicket)
      : undefined;
  return ticket === undefined ? { window } : { window, ticket };
}

/** Read the local browser window state for one session. */
export async function getBrowserSessionWindow(
  sessionId: string,
  signal?: AbortSignal,
): Promise<BrowserSessionWindowResponse> {
  const payload = await sendJson<unknown>(
    `/browser/sessions/${encodeURIComponent(sessionId)}/window`,
    'GET',
    undefined,
    signal,
  );
  return normalizeBrowserSessionWindow(payload);
}

/**
 * Drive the local browser window: `show` (optionally focused), `hide`, or `reopen` a closed
 * session. `reopen` may return a fresh Live View `ticket` whose `embedUrl` replaces the frame.
 */
export async function postBrowserSessionWindow(
  sessionId: string,
  body: BrowserSessionWindowActionRequest,
  signal?: AbortSignal,
): Promise<BrowserSessionWindowResponse> {
  const payload = await sendJson<unknown>(
    `/browser/sessions/${encodeURIComponent(sessionId)}/window`,
    'POST',
    body,
    signal,
  );
  return normalizeBrowserSessionWindow(payload);
}

/** Gentle operator-facing Chinese copy for a failed window action (409 not_parked / unavailable). */
export function describeBrowserWindowActionError(error: unknown): string {
  const code = requestFailureCode(error);
  if (code === 'not_parked') {
    return '当前会话尚未暂停等待人工操作，暂时不能弹出窗口接管，请等待界面提示后再试。';
  }
  if (code === 'window_unavailable') {
    return '当前浏览器窗口暂不可用，可继续在内嵌画面中查看操作。';
  }
  if (error instanceof ApiRequestError) {
    return error.message === '' ? '窗口操作未成功，请稍后重试。' : error.message;
  }
  return '窗口操作未成功，请稍后重试。';
}

/**
 * The result of asking the gateway to pause a running browser step for a human takeover
 * (Issue #23 WP4). `pausing` means the current atomic action is still finishing; the
 * `operator_takeover` checkpoint fires when it parks. `paused` comes back with a ready
 * interactive ticket when a wait was already parked.
 */
export interface BrowserTakeoverResponse {
  status: 'pausing' | 'paused';
  sessionId: string;
  embedUrl?: string;
  expiresAt?: string;
}

/** Ask a running browser step to pause and hand control to the operator. */
export function requestBrowserTakeover(sessionId: string): Promise<BrowserTakeoverResponse> {
  return sendJson<BrowserTakeoverResponse>(
    `/browser/sessions/${encodeURIComponent(sessionId)}/request-takeover`,
    'POST',
    {},
  );
}

/**
 * Resolve an `operator_takeover` checkpoint (Issue #23 WP4):
 * - `takeover` keeps the step parked and hands back an interactive ticket;
 * - `continue` resumes the AI in place, optionally with a one-line hint;
 * - `stop` ends the step cleanly with its record preserved.
 */
export function submitOperatorTakeoverDecision(
  sessionId: string,
  request: { decision: 'takeover' | 'continue' | 'stop'; checkpointId?: string; hint?: string },
): Promise<BrowserInterruptionDecisionResponse & { embedUrl?: string; expiresAt?: string }> {
  return sendJson<BrowserInterruptionDecisionResponse & { embedUrl?: string; expiresAt?: string }>(
    `/browser/sessions/${encodeURIComponent(sessionId)}/interruption-decision`,
    'POST',
    {
      checkpointKind: 'operator_takeover',
      decision: request.decision,
      ...(request.checkpointId === undefined ? {} : { checkpointId: request.checkpointId }),
      ...(request.hint === undefined ? {} : { hint: request.hint }),
    },
  );
}

/**
 * Answer a `stalled` (2A) step checkpoint (Issue #23 WP2): `continue` (optional hint),
 * `takeover` (keeps it paused for interactive control), or `stop`.
 */
export function submitStalledDecision(
  runId: string,
  nodeId: string,
  request: { decision: 'continue' | 'takeover' | 'stop'; attempt: number; hint?: string },
): Promise<{ ok: boolean }> {
  return sendJson<{ ok: boolean }>(
    `/runs/${encodeURIComponent(runId)}/nodes/${encodeURIComponent(nodeId)}/stalled-decision`,
    'POST',
    {
      decision: request.decision,
      attempt: request.attempt,
      ...(request.hint === undefined ? {} : { hint: request.hint }),
    },
  );
}

/** Export 4/4 state, encrypt-save it, and resume a waiting tool or release the container. */
export function completeBrowserLogin(
  sessionId: string,
  profileKey?: string,
): Promise<{
  status: string;
  resumed: boolean;
  lastVerifiedAt?: string;
  profileKey?: string;
  queuePosition?: number;
  waitingAhead?: number;
}> {
  return sendJson<{
    status: string;
    resumed: boolean;
    lastVerifiedAt?: string;
    profileKey?: string;
    queuePosition?: number;
    waitingAhead?: number;
  }>(
    `/browser/sessions/${encodeURIComponent(sessionId)}/complete-login`,
    'POST',
    profileKey === undefined ? {} : { profileKey },
  );
}

/** Clear a remembered site session's saved state while keeping its row (status → revoked). */
export function revokeBrowserProfile(
  profileKey: string,
): Promise<{ ok: boolean; profile?: BrowserProfileSummary }> {
  return sendJson<{ ok: boolean; profile?: BrowserProfileSummary }>(
    `/browser/profiles/${encodeURIComponent(profileKey)}/revoke`,
    'POST',
    {},
  );
}

export type BrowserInterruptionDecision =
  | 'login_completed'
  | 'allow_once'
  | 'allow_remember'
  | 'deny'
  | 'approve'
  | 'cancel'
  // Issue #57 M5: slider/captcha challenge handoff.
  | 'challenge_solved_trust'
  | 'challenge_solved_once';

export interface BrowserInterruptionDecisionRequest {
  checkpointId?: string;
  checkpointKind: BrowserCheckpointKind;
  decision: BrowserInterruptionDecision;
  remember?: boolean;
  profileKey?: string;
}

export interface BrowserInterruptionDecisionResponse {
  ok?: boolean;
  status?: string;
  resumed?: boolean;
  resolved?: boolean;
  decision?: string;
  lastVerifiedAt?: string;
  profileKey?: string;
  /** Hand-back queue telemetry: present when a resume waits for a free browser slot. */
  queuePosition?: number;
  waitingAhead?: number;
}

/**
 * One human decision for any browser interruption checkpoint (login / local access / sensitive
 * action). The server routes it to the waiting tool call and answers whether it resumed.
 */
export function submitInterruptionDecision(
  sessionId: string,
  request: BrowserInterruptionDecisionRequest,
): Promise<BrowserInterruptionDecisionResponse> {
  return sendJson<BrowserInterruptionDecisionResponse>(
    `/browser/sessions/${encodeURIComponent(sessionId)}/interruption-decision`,
    'POST',
    request,
  );
}

/**
 * Live View primary button for a `challenge` checkpoint (Issue #57 M5): "已完成验证，记住信任态并继续".
 * Encrypts the site's device trust under `device.<domain>` and resumes the parked challenge.
 */
export function trustBrowserDeviceNow(
  sessionId: string,
  request: { saveTrust?: boolean; checkpointId?: string } = {},
): Promise<{ ok?: boolean; resolved?: boolean; decision?: string; trustSaved?: boolean; profileKey?: string }> {
  return sendJson(
    `/browser/sessions/${encodeURIComponent(sessionId)}/trust-now`,
    'POST',
    {
      saveTrust: request.saveTrust !== false,
      ...(request.checkpointId === undefined ? {} : { checkpointId: request.checkpointId }),
    },
  );
}

/** Persisted "allow and remember" local/private origins shown in the settings dialog. */
export function listLocalAccessGrants(): Promise<{ grants: LocalAccessGrant[] }> {
  return sendJson<{ grants: LocalAccessGrant[] }>('/browser/local-access-grants', 'GET');
}

export function addLocalAccessGrant(origin: string): Promise<{ grant: LocalAccessGrant }> {
  return sendJson<{ grant: LocalAccessGrant }>('/browser/local-access-grants', 'POST', {
    origin,
  });
}

export function deleteLocalAccessGrant(origin: string): Promise<void> {
  return send(`/browser/local-access-grants?origin=${encodeURIComponent(origin)}`, 'DELETE');
}

export function releaseBrowserSession(sessionId: string): Promise<void> {
  return send(`/browser/sessions/${encodeURIComponent(sessionId)}/release`, 'POST', {});
}

/** Wake a suspended browser-login checkpoint: record the resolution and re-run the step. */
export function resumeBrowserCheckpoint(
  runId: string,
  nodeId: string,
  attempt: number,
): Promise<{ ok: boolean; runId: string }> {
  return sendJson<{ ok: boolean; runId: string }>(
    `/browser/checkpoints/${encodeURIComponent(runId)}/${encodeURIComponent(nodeId)}/resume`,
    'POST',
    { attempt },
  );
}

/**
 * Abandon a browser-login checkpoint ("放弃等待").
 *
 * Releases the live browser container / wait for Path A and records a rejecting decision for
 * Path B, so the checkpoint leaves `pendingApprovals` and the step card stops asking to log in.
 */
export function abortBrowserCheckpoint(
  runId: string,
  nodeId: string,
  attempt?: number,
): Promise<{ ok: boolean }> {
  return sendJson<{ ok: boolean }>(
    `/browser/checkpoints/${encodeURIComponent(runId)}/${encodeURIComponent(nodeId)}/abort`,
    'POST',
    attempt === undefined ? {} : { attempt },
  );
}

/**
 * The shared-secret vault (Issue #33, 1B).
 *
 * A sensitive shared parameter's plaintext never travels through the draft JSON: the client
 * writes it to the vault here and only a `{vaultId, version, filled}` pointer ever lands in
 * the blackboard's `secretRefs` (persisted separately through `saveWorkbench`). The response
 * carries the bumped `version`, which the caller folds back into the reference so the step's
 * referenced hash invalidates on the next run.
 *
 * Paths/body match WP1's `secret-routes`: `PUT /workbench/secrets/:vaultId` writes a value and
 * `POST /workbench/secrets/reveal` decrypts one by **key** (never by vaultId). Deleting a
 * shared parameter removes its `secretRefs` pointer only and deliberately leaves the vault row
 * in place, so Undo can restore a still-filled pointer; the client therefore has no vault
 * delete call. A control plane without these endpoints fails the call, never the blackboard
 * edit itself.
 */
export interface SaveSharedSecretResponse {
  vaultId: string;
  version: number;
  filled: boolean;
}

export interface RevealSharedSecretResponse {
  value: string | null;
}

export function saveSharedSecret(
  vaultId: string,
  value: string,
): Promise<SaveSharedSecretResponse> {
  return sendJson<SaveSharedSecretResponse>(
    `/workbench/secrets/${encodeURIComponent(vaultId)}`,
    'PUT',
    { value },
  );
}

/**
 * Reveal one secret's plaintext for the transient eye-toggle. Never cached (`no-store`).
 * Addressed by parameter *key* — the vaultId-to-key mapping is the draft's to know, not the
 * caller's, so a deleted/undo-resurrected pointer simply resolves to `{ value: null }`.
 */
export function revealSharedSecret(
  key: string,
  graphId?: string,
): Promise<RevealSharedSecretResponse> {
  return sendJson<RevealSharedSecretResponse>('/workbench/secrets/reveal', 'POST', {
    key,
    ...(graphId === undefined ? {} : { graphId }),
  });
}

// ---------------------------------------------------------------------------
// Environment variables (Issue #47 §1 / WP4 data layer)
// ---------------------------------------------------------------------------

/**
 * Request to create a variable. `kind` is fixed at creation (the routes reject a later
 * change), so the create body carries it and the update body does not.
 */
export interface CreateEnvironmentVariableRequest {
  key: string;
  kind: EnvKind;
  value?: string;
  description?: string;
  status?: EnvStatus;
  expectedVersion?: number;
  workflowId?: string;
}

/** Request to update an existing variable. Values are optional; an absent value keeps the
 * stored one (for a secret, an absent value keeps the vault entry). */
export interface UpdateEnvironmentVariableRequest {
  value?: string;
  description?: string;
  status?: EnvStatus;
  expectedVersion?: number;
  workflowId?: string;
}

/** All variables in the workspace (optionally one scope). Never carries a secret value. */
export function listEnvironmentVariables(
  scope?: EnvScope,
): Promise<{ variables: EnvironmentVariableMeta[] }> {
  const suffix = scope === undefined ? '' : `?scope=${encodeURIComponent(scope)}`;
  return sendJson<{ variables: EnvironmentVariableMeta[] }>(
    `/environment-variables${suffix}`,
    'GET',
  );
}

/** Metadata for a single variable. Never carries a secret value. */
export function getEnvironmentVariable(
  key: string,
): Promise<{ variable: EnvironmentVariableMeta }> {
  return sendJson<{ variable: EnvironmentVariableMeta }>(
    `/environment-variables/${encodeURIComponent(key)}`,
    'GET',
  );
}

/** Create a new variable (409 when the key already exists). */
export function createEnvironmentVariable(
  request: CreateEnvironmentVariableRequest,
): Promise<{ variable: EnvironmentVariableMeta }> {
  return sendJson<{ variable: EnvironmentVariableMeta }>(
    '/environment-variables',
    'POST',
    request,
  );
}

/** Update an existing variable in place. */
export function updateEnvironmentVariable(
  key: string,
  request: UpdateEnvironmentVariableRequest,
): Promise<{ variable: EnvironmentVariableMeta }> {
  return sendJson<{ variable: EnvironmentVariableMeta }>(
    `/environment-variables/${encodeURIComponent(key)}`,
    'PUT',
    request,
  );
}

/** Delete a variable (and, for a secret, its vault entry). */
export function deleteEnvironmentVariable(
  key: string,
  expectedVersion?: number,
): Promise<void> {
  return send(
    `/environment-variables/${encodeURIComponent(key)}`,
    'DELETE',
    expectedVersion === undefined ? undefined : { expectedVersion },
  );
}

/** Roll a plain variable back to a previous version; secrets are not value-rollback-able. */
export function rollbackEnvironmentVariable(
  key: string,
  version: number,
): Promise<{ variable: EnvironmentVariableMeta }> {
  return sendJson<{ variable: EnvironmentVariableMeta }>(
    `/environment-variables/${encodeURIComponent(key)}/rollback`,
    'POST',
    { version },
  );
}

/** Change history for a key, newest first. Secret values are never recorded. */
export function getEnvironmentVariableHistory(
  key: string,
): Promise<{ history: EnvironmentVariableHistoryEntry[] }> {
  return sendJson<{ history: EnvironmentVariableHistoryEntry[] }>(
    `/environment-variables/${encodeURIComponent(key)}/history`,
    'GET',
  );
}

/** Reveal one secret's plaintext for the transient eye toggle (user-initiated, audited). */
export function revealEnvironmentVariable(
  key: string,
): Promise<{ key: string; value: string }> {
  return sendJson<{ key: string; value: string }>(
    `/environment-variables/${encodeURIComponent(key)}/reveal`,
    'POST',
    {},
  );
}

// ---------------------------------------------------------------------------
// Named browser account environments (Issue #47 §1 / WP4 data layer)
// ---------------------------------------------------------------------------
//
// Metadata only: no request or response here can read, write or export login state. Login
// state is produced only by the interactive login flow.

/** All named account environments in the workspace. */
export function listBrowserAccounts(): Promise<{ accounts: BrowserAccountEnvironment[] }> {
  return sendJson<{ accounts: BrowserAccountEnvironment[] }>('/browser/accounts', 'GET');
}

/** Create a `pending_login` placeholder the operator later completes via interactive login. */
export function createPendingBrowserAccount(
  request: CreatePendingBrowserAccountParams,
): Promise<{ account: BrowserAccountEnvironment }> {
  return sendJson<{ account: BrowserAccountEnvironment }>('/browser/accounts', 'POST', request);
}

/** Edit alias / description / domain bindings. `profileKey` is immutable. */
export function updateBrowserAccountMetadata(
  profileKey: string,
  request: UpdateBrowserAccountMetadataParams,
): Promise<{ account: BrowserAccountEnvironment }> {
  return sendJson<{ account: BrowserAccountEnvironment }>(
    `/browser/accounts/${encodeURIComponent(profileKey)}`,
    'PATCH',
    request,
  );
}

/** Actively probe whether the stored login state still works (read-only navigation). */
export function verifyBrowserAccount(
  profileKey: string,
): Promise<BrowserAccountVerifyResult> {
  return sendJson<BrowserAccountVerifyResult>(
    `/browser/accounts/${encodeURIComponent(profileKey)}/verify`,
    'POST',
    {},
  );
}

/** Issue an interactive Live View / login-wall takeover ticket for a re-login. */
export function requestBrowserAccountLogin(
  profileKey: string,
): Promise<BrowserLiveViewTicket> {
  return sendJson<BrowserLiveViewTicket>(
    `/browser/accounts/${encodeURIComponent(profileKey)}/login`,
    'POST',
    {},
  );
}

/**
 * Clear an account's saved login state without deleting the account row.
 *
 * The server erases the underlying encrypted login blob and marks the account expired, so the
 * metadata (alias / note / domain bindings) survives and the next use requires a fresh login.
 */
export function revokeBrowserAccount(
  profileKey: string,
): Promise<{ ok: boolean; account?: BrowserAccountEnvironment }> {
  return sendJson<{ ok: boolean; account?: BrowserAccountEnvironment }>(
    `/browser/accounts/${encodeURIComponent(profileKey)}/revoke`,
    'POST',
    {},
  );
}

/** Delete the account environment and, immediately, its underlying encrypted login state. */
export function deleteBrowserAccount(profileKey: string): Promise<void> {
  return send(`/browser/accounts/${encodeURIComponent(profileKey)}`, 'DELETE');
}

/* ------------------------------------------------------------------ *
 * Proxy / anti-bot (Issue #57 settings centre 「网络代理与反爬」)
 * ------------------------------------------------------------------ */

/**
 * One site's remembered device-trust state, as the settings centre lists it.
 *
 * The trust blob itself is encrypted on the server under the `device.<domain>` profile key and
 * is never readable here — only when it was last written and when it expires, which is what the
 * rule row shows next to 「清除信任态」.
 */
export interface ProxyTrustView {
  domain: string;
  /** ISO timestamp of the last encrypted save. A site never recorded has no row at all. */
  updatedAt: string;
  expiresAt: string | null;
}

/** `GET /api/proxy/overview` — everything the section draws, in one read. */
export interface ProxyOverviewResponse {
  settings: ProxyGlobalSettingsView;
  nodes: ProxyNodeView[];
  pools: ProxyPoolView[];
  rules: ProxyRuleView[];
  trust: ProxyTrustView[];
  /** Desktop self-host mode: tunnels are unsupported, egress is always direct. */
  localEgressOnly?: boolean;
}

/**
 * A pool as the form writes it.
 *
 * The read side is frozen in `@secondloop/core` (`ProxyPoolView`), whose `nodes` carry the
 * server-assigned `position`; the write side has no such field, so the form sends `weight` only
 * and the server owns the order.
 */
export interface ProxyPoolInput {
  name: string;
  mode: ProxyPoolMode;
  templateNodeId?: string;
  sessionUsernameTemplate?: string;
  strategy: ProxyPoolStrategy;
  stickyWindowSec: number;
  onNodeFailure: ProxyOnNodeFailure;
  enabled?: boolean;
  nodes?: Array<{ nodeId: string; weight: number }>;
}

/**
 * A rule as the form writes it (`PUT /api/proxy/rules` replaces the whole set).
 *
 * `id` is the **existing row's** id, echoed back for one purpose: the route recognises an
 * unchanged rule by it, so a rule whose proxy node/pool was deleted stays savable instead of
 * being re-validated as a new (dangling) target. The server never stores the incoming id — it
 * allocates a fresh row id for every batch — so this is a correlation key, not a primary key.
 * A newly added rule omits it.
 */
export interface ProxyRuleInput {
  /** Present when the payload describes a rule that already exists. */
  id?: string;
  scope: ProxyRuleScope;
  pattern: string;
  targetKind: ProxyEgressKind;
  targetId: string | null;
  humanizePacing: boolean;
  trustCookieDomains?: string[];
  enabled?: boolean;
}

/**
 * One probe answer, node or pool.
 *
 * The single-node route strips its `nodeId` bookkeeping before answering (`probeResponse` in
 * `proxy-routes.ts`), so this is the shape both test calls return; the pool sweep's extra
 * per-member detail rides in {@link ProxyPoolTestResult}.
 */
export interface ProxyProbeResponse {
  ok: boolean;
  latencyMs: number | null;
  stage: ProxyProbeStage;
  message?: string;
  /** The exit IP the probe observed, when the operator opted into looking it up. */
  exitIp?: string;
  checkedAt?: string;
}

/** One member's answer inside a pool sweep. */
export interface ProxyPoolNodeProbe {
  ok: boolean;
  latencyMs: number | null;
  stage: ProxyProbeStage;
  message?: string;
}

/** A pool sweep: whether anything answered, how many did, and each member's answer. */
export interface ProxyPoolTestResult {
  ok: boolean;
  onlineNodes: number;
  totalNodes: number;
  results: ProxyPoolNodeProbe[];
}

/**
 * Read the list out of either envelope.
 *
 * The self-host routes are written by a parallel lane, so a list may arrive bare (`[...]`) or
 * wrapped (`{ rules: [...] }`); both are accepted here rather than forcing one spelling on a
 * route this bundle does not own.
 */
function unwrapList<T>(payload: T[] | Record<string, T[] | undefined>, key: string): T[] {
  if (Array.isArray(payload)) return payload;
  return payload[key] ?? [];
}

function unwrapItem<T>(payload: T | Record<string, T | undefined>, key: string): T {
  if (payload === null || typeof payload !== 'object') return payload;
  const wrapped = payload as Record<string, T | undefined>;
  const value = wrapped[key];
  return value === undefined ? (payload as T) : value;
}

/** The workspace egress policy plus every node/pool/rule, in one request (no read races). */
export function getProxyOverview(): Promise<ProxyOverviewResponse> {
  return sendJson<ProxyOverviewResponse>('/proxy/overview', 'GET');
}

export function createProxyNode(request: ProxyNodeInput): Promise<ProxyNodeView> {
  return sendJson<ProxyNodeView | Record<string, ProxyNodeView | undefined>>(
    '/proxy/nodes',
    'POST',
    request,
  ).then((payload) => unwrapItem(payload, 'node'));
}

export function updateProxyNode(
  nodeId: string,
  request: ProxyNodeInput,
): Promise<ProxyNodeView> {
  return sendJson<ProxyNodeView | Record<string, ProxyNodeView | undefined>>(
    `/proxy/nodes/${encodeURIComponent(nodeId)}`,
    'PATCH',
    request,
  ).then((payload) => unwrapItem(payload, 'node'));
}

export function deleteProxyNode(nodeId: string): Promise<void> {
  return send(`/proxy/nodes/${encodeURIComponent(nodeId)}`, 'DELETE');
}

/** Probe one node through the control plane's dial path; a failed probe is a 200 answer. */
export function testProxyNode(nodeId: string): Promise<ProxyProbeResponse> {
  return sendJson<ProxyProbeResponse | Record<string, ProxyProbeResponse | undefined>>(
    `/proxy/nodes/${encodeURIComponent(nodeId)}/test`,
    'POST',
    {},
  ).then((payload) => unwrapItem(payload, 'result'));
}

export function getProxyPools(): Promise<ProxyPoolView[]> {
  return sendJson<ProxyPoolView[] | Record<string, ProxyPoolView[] | undefined>>(
    '/proxy/pools',
    'GET',
  ).then((payload) => unwrapList(payload, 'pools'));
}

export function createProxyPool(request: ProxyPoolInput): Promise<ProxyPoolView> {
  return sendJson<ProxyPoolView | Record<string, ProxyPoolView | undefined>>(
    '/proxy/pools',
    'POST',
    request,
  ).then((payload) => unwrapItem(payload, 'pool'));
}

export function updateProxyPool(
  poolId: string,
  request: ProxyPoolInput,
): Promise<ProxyPoolView> {
  return sendJson<ProxyPoolView | Record<string, ProxyPoolView | undefined>>(
    `/proxy/pools/${encodeURIComponent(poolId)}`,
    'PATCH',
    request,
  ).then((payload) => unwrapItem(payload, 'pool'));
}

export function deleteProxyPool(poolId: string): Promise<void> {
  return send(`/proxy/pools/${encodeURIComponent(poolId)}`, 'DELETE');
}

export function testProxyPool(poolId: string): Promise<ProxyPoolTestResult> {
  return sendJson<ProxyPoolTestResult | Record<string, ProxyPoolTestResult | undefined>>(
    `/proxy/pools/${encodeURIComponent(poolId)}/test`,
    'POST',
    {},
  ).then((payload) => unwrapItem(payload, 'result'));
}

export function getProxyRules(): Promise<ProxyRuleView[]> {
  return sendJson<ProxyRuleView[] | Record<string, ProxyRuleView[] | undefined>>(
    '/proxy/rules',
    'GET',
  ).then((payload) => unwrapList(payload, 'rules'));
}

/** Replace the whole rule set (the route has no per-rule path). */
export function putProxyRules(rules: ProxyRuleInput[]): Promise<ProxyRuleView[]> {
  return sendJson<ProxyRuleView[] | Record<string, ProxyRuleView[] | undefined>>(
    '/proxy/rules',
    'PUT',
    { rules },
  ).then((payload) => unwrapList(payload, 'rules'));
}

export function getProxySettings(): Promise<ProxyGlobalSettingsView> {
  return sendJson<ProxyGlobalSettingsView | Record<string, ProxyGlobalSettingsView | undefined>>(
    '/proxy/settings',
    'GET',
  ).then((payload) => unwrapItem(payload, 'settings'));
}

/**
 * Write the workspace proxy policy.
 *
 * This is the **only** place the default egress is written; `PUT /proxy/rules` carries site
 * rules alone. The request is flattened (`defaultEgressKind` / `defaultEgressTargetId`) because
 * that is the route's request shape, while the answer is the frozen nested `ProxyGlobalSettingsView`
 * — the port type stays the shared vocabulary and the wire shape stays the route's.
 */
export function putProxySettings(
  request: ProxyGlobalSettingsInput,
): Promise<ProxyGlobalSettingsView> {
  const body: Record<string, unknown> = {};
  if (request.defaultEgress !== undefined) {
    body['defaultEgressKind'] = request.defaultEgress.kind;
    if (request.defaultEgress.kind !== 'direct' && request.defaultEgress.targetId !== undefined) {
      body['defaultEgressTargetId'] = request.defaultEgress.targetId;
    }
  }
  if (request.headfulModeAck !== undefined) body['headfulModeAck'] = request.headfulModeAck;
  if (request.humanizeDefault !== undefined) body['humanizeDefault'] = request.humanizeDefault;
  if (request.browserMaxConcurrency !== undefined) {
    body['browserMaxConcurrency'] = request.browserMaxConcurrency;
  }
  return sendJson<ProxyGlobalSettingsView | Record<string, ProxyGlobalSettingsView | undefined>>(
    '/proxy/settings',
    'PUT',
    body,
  ).then((payload) => unwrapItem(payload, 'settings'));
}

/** Forget one site's device-trust state (the encrypted blob, never the site rule). */
export function clearProxyTrust(domain: string): Promise<void> {
  return send(`/proxy/trust/${encodeURIComponent(domain)}/clear`, 'POST', {});
}

/* -------------------------------------------------------------------------- *
 * Desktop shell management APIs (Issue #184)
 * -------------------------------------------------------------------------- */

function normalizeDesktopBrowserStatus(payload: unknown): DesktopBrowserStatus | null {
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const record = payload as Record<string, unknown>;
  const candidate =
    record['status'] !== null &&
    typeof record['status'] === 'object' &&
    !Array.isArray(record['status'])
      ? (record['status'] as Record<string, unknown>)
      : record;
  if (typeof candidate['available'] !== 'boolean' && candidate['install'] === undefined) {
    return null;
  }
  return candidate as unknown as DesktopBrowserStatus;
}

function normalizeInstallSnapshot(payload: unknown): DesktopBrowserInstallSnapshot | null {
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const record = payload as Record<string, unknown>;
  const raw =
    record['snapshot'] !== null &&
    typeof record['snapshot'] === 'object' &&
    !Array.isArray(record['snapshot'])
      ? (record['snapshot'] as Record<string, unknown>)
      : record;
  if (
    !('active' in raw) &&
    !('progress' in raw) &&
    !('logs' in raw) &&
    !('errorCode' in raw) &&
    !('errorMessage' in raw)
  ) {
    return null;
  }
  const rawProgress = raw['progress'];
  const progress =
    rawProgress !== null && typeof rawProgress === 'object' && !Array.isArray(rawProgress)
      ? (rawProgress as DesktopDownloadProgress)
      : null;
  const logs = Array.isArray(raw['logs'])
    ? (raw['logs'].filter(
        (entry): entry is DesktopBrowserInstallLogEntry =>
          entry !== null && typeof entry === 'object' && !Array.isArray(entry),
      ) as DesktopBrowserInstallLogEntry[])
    : [];
  return {
    active: raw['active'] === true,
    progress,
    speedBytesPerSec:
      typeof raw['speedBytesPerSec'] === 'number' && Number.isFinite(raw['speedBytesPerSec'])
        ? raw['speedBytesPerSec']
        : null,
    etaSeconds:
      typeof raw['etaSeconds'] === 'number' && Number.isFinite(raw['etaSeconds'])
        ? raw['etaSeconds']
        : null,
    mirrorLabel: typeof raw['mirrorLabel'] === 'string' ? raw['mirrorLabel'] : null,
    logs,
    resumable: raw['resumable'] !== false,
    errorCode: typeof raw['errorCode'] === 'string' ? raw['errorCode'] : null,
    errorMessage: typeof raw['errorMessage'] === 'string' ? raw['errorMessage'] : null,
  };
}

/** Read the desktop browser engine status (availability, channel, cache, install snapshot). */
export async function getDesktopBrowserStatus(): Promise<DesktopBrowserStatus> {
  const payload = await sendJson<unknown>('/desktop/browser/status', 'GET');
  const status = normalizeDesktopBrowserStatus(payload);
  if (status === null) throw new Error('桌面端浏览器状态响应无效');
  return status;
}

/** Re-run local Chrome/Edge detection. */
export async function detectDesktopBrowser(): Promise<DesktopBrowserStatus> {
  const payload = await sendJson<unknown>('/desktop/browser/detect', 'POST', {});
  const status = normalizeDesktopBrowserStatus(payload);
  if (status === null) throw new Error('桌面端浏览器检测响应无效');
  return status;
}

/** Start (or resume) the managed isolated-browser download. */
export async function startDesktopBrowserInstall(): Promise<DesktopBrowserStatus | null> {
  const payload = await sendJson<unknown>('/desktop/browser/install', 'POST', {});
  return normalizeDesktopBrowserStatus(payload);
}

export interface DesktopCancelBrowserInstallResult {
  cancelled: boolean;
  install: DesktopBrowserInstallSnapshot | null;
}

/** Cancel an in-flight managed browser download (returns the still-active snapshot when settling). */
export async function cancelDesktopBrowserInstall(): Promise<DesktopCancelBrowserInstallResult> {
  const payload = await sendJson<unknown>('/desktop/browser/install/cancel', 'POST', {});
  const record =
    payload !== null && typeof payload === 'object' && !Array.isArray(payload)
      ? (payload as Record<string, unknown>)
      : {};
  const install =
    normalizeInstallSnapshot(record['install']) ?? normalizeInstallSnapshot(record);
  return {
    cancelled: record['cancelled'] === true,
    install,
  };
}

/** Persisted managed-browser preference (T2 contract: auto | system | managed). */
export type DesktopBrowserEnginePreference = 'auto' | 'system' | 'managed';

/**
 * Switch which browser engine the desktop runtime prefers. T2 owns the route; this client
 * only carries the explicit preference, never URL credentials.
 */
export async function selectDesktopBrowserEngine(
  preference: DesktopBrowserEnginePreference,
): Promise<DesktopBrowserStatus | null> {
  const payload = await sendJson<unknown>('/desktop/browser/select', 'POST', { preference });
  return normalizeDesktopBrowserStatus(payload);
}

export interface DesktopClearBrowserCacheFailure {
  path?: string;
  error?: string;
  [key: string]: unknown;
}

export interface DesktopClearBrowserCacheResult {
  ok: boolean;
  clearedBytes: number;
  failures: DesktopClearBrowserCacheFailure[];
  status: DesktopBrowserStatus | null;
}

/** Clear the isolated browser cache, optionally removing the managed browser binary too. */
export async function clearDesktopBrowserCache(
  opts?: { removeManaged?: boolean },
): Promise<DesktopClearBrowserCacheResult> {
  const payload = await sendJson<unknown>('/desktop/browser/clear-cache', 'POST', {
    removeManaged: opts?.removeManaged === true,
  });
  const record =
    payload !== null && typeof payload === 'object' && !Array.isArray(payload)
      ? (payload as Record<string, unknown>)
      : {};
  const failures = Array.isArray(record['failures'])
    ? record['failures'].map((failure) => {
        if (failure !== null && typeof failure === 'object' && !Array.isArray(failure)) {
          return failure as DesktopClearBrowserCacheFailure;
        }
        return { error: String(failure) };
      })
    : [];
  const clearedBytes =
    typeof record['clearedBytes'] === 'number' && Number.isFinite(record['clearedBytes'])
      ? record['clearedBytes']
      : 0;
  const status = normalizeDesktopBrowserStatus(record['status']);
  return {
    ok: record['ok'] !== false && failures.length === 0,
    clearedBytes,
    failures,
    status,
  };
}

export interface DesktopBrowserInstallHandlers {
  onSnapshot?(snapshot: DesktopBrowserInstallSnapshot): void;
  onProgress?(snapshot: DesktopBrowserInstallSnapshot): void;
  onDone?(snapshot: DesktopBrowserInstallSnapshot): void;
  onError?(message: string): void;
  onClose?(): void;
}

const DESKTOP_INSTALL_STREAM_PATH = '/api/desktop/browser/install/stream';
const DESKTOP_INSTALL_MAX_RECONNECTS = 3;
const DESKTOP_INSTALL_RECONNECT_BASE_MS = 250;

function isTerminalInstallSnapshot(snapshot: DesktopBrowserInstallSnapshot): boolean {
  const status = snapshot.progress?.status;
  return status === 'completed' || status === 'failed' || status === 'cancelled';
}

/**
 * Subscribe to the desktop browser install SSE stream.
 *
 * P1-3 / B2: the stream is fetched as an authenticated `fetch` body with a Bearer header — the
 * operator token never enters the URL (unlike `EventSource`, which cannot set headers). The
 * reader handles partial lines/chunks, stops immediately on a terminal snapshot or unsubscribe,
 * and on an abnormal disconnect re-reads status and reconnects a bounded number of times with
 * exponential backoff.
 */
export function subscribeDesktopBrowserInstall(
  handlers: DesktopBrowserInstallHandlers,
): () => void {
  if (typeof fetch !== 'function') {
    handlers.onError?.('当前环境不支持实时进度推送');
    return () => undefined;
  }
  let closed = false;
  let terminal = false;
  let reconnectAttempts = 0;
  let controller: AbortController | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

  const close = (): void => {
    if (closed) return;
    closed = true;
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    controller?.abort();
    controller = null;
    handlers.onClose?.();
  };

  const emitSnapshot = (snapshot: DesktopBrowserInstallSnapshot, doneEvent: boolean): void => {
    handlers.onSnapshot?.(snapshot);
    handlers.onProgress?.(snapshot);
    // P1-11 (R2): a terminal progress status alone is not enough to close a late subscriber;
    // only the authoritative `done` event or a snapshot with `active === false` is terminal.
    // In particular a status catch-up with `active: true, progress.status: 'completed'` must
    // keep the stream open until the install settles.
    const settled =
      doneEvent || (snapshot.active === false && isTerminalInstallSnapshot(snapshot));
    if (settled) {
      terminal = true;
      handlers.onDone?.(snapshot);
      close();
    }
  };

  const parseEventBlock = (block: string): void => {
    let eventName = 'message';
    const dataLines: string[] = [];
    for (const rawLine of block.split('\n')) {
      const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
      if (line === '' || line.startsWith(':')) continue;
      const colon = line.indexOf(':');
      const field = colon === -1 ? line : line.slice(0, colon);
      let value = colon === -1 ? '' : line.slice(colon + 1);
      if (value.startsWith(' ')) value = value.slice(1);
      if (field === 'event') eventName = value;
      else if (field === 'data') dataLines.push(value);
    }
    if (dataLines.length === 0) return;
    if (eventName !== 'progress' && eventName !== 'done' && eventName !== 'message') return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(dataLines.join('\n')) as unknown;
    } catch {
      return;
    }
    const snapshot = normalizeInstallSnapshot(parsed);
    if (snapshot === null) return;
    emitSnapshot(snapshot, eventName === 'done');
  };

  const consumeResponse = async (response: Response): Promise<void> => {
    const reader = response.body?.getReader();
    if (reader === undefined) throw new Error('响应没有可读流');
    const decoder = new TextDecoder();
    let buffer = '';
    while (!closed && !terminal) {
      const { value, done } = await reader.read();
      if (closed || terminal) {
        void reader.cancel().catch(() => undefined);
        return;
      }
      if (done) break;
      buffer = `${buffer}${decoder.decode(value, { stream: true })}`.replace(/\r\n/gu, '\n');
      let separator = buffer.indexOf('\n\n');
      while (separator !== -1) {
        const block = buffer.slice(0, separator);
        buffer = buffer.slice(separator + 2);
        parseEventBlock(block);
        if (closed || terminal) {
          void reader.cancel().catch(() => undefined);
          return;
        }
        separator = buffer.indexOf('\n\n');
      }
    }
    if (!closed && !terminal) throw new Error('SSE 连接已断开');
  };

  const failAfterRetries = (): void => {
    if (closed) return;
    handlers.onError?.('实时进度连接中断，请稍后重试。');
    close();
  };

  const scheduleReconnect = async (): Promise<void> => {
    if (closed || terminal) return;
    reconnectAttempts += 1;
    // Always refresh the authoritative status first: a terminal snapshot recovered from the
    // status poll ends the stream cleanly even if this was the last allowed reconnect.
    try {
      const status = await getDesktopBrowserStatus();
      if (closed || terminal) return;
      const snapshot = status.install;
      if (snapshot !== null && snapshot !== undefined) {
        emitSnapshot(snapshot, false);
        if (closed || terminal) return;
      }
    } catch {
      if (closed || terminal) return;
    }
    if (closed || terminal) return;
    if (reconnectAttempts > DESKTOP_INSTALL_MAX_RECONNECTS) {
      failAfterRetries();
      return;
    }
    const delay = DESKTOP_INSTALL_RECONNECT_BASE_MS * 2 ** (reconnectAttempts - 1);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      if (!closed && !terminal) void connect();
    }, delay);
  };

  const connect = async (): Promise<void> => {
    if (closed || terminal) return;
    controller?.abort();
    const currentController = new AbortController();
    controller = currentController;
    try {
      const response = await fetch(DESKTOP_INSTALL_STREAM_PATH, {
        headers: { Authorization: `Bearer ${operatorToken()}` },
        signal: currentController.signal,
      });
      if (closed || terminal) return;
      if (!response.ok) throw new Error('SSE 请求失败');
      await consumeResponse(response);
      if (!closed && !terminal) void scheduleReconnect();
    } catch {
      if (closed || terminal || currentController.signal.aborted) return;
      void scheduleReconnect();
    }
  };

  void connect();
  return close;
}
