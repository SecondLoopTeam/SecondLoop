import { createHash, randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { and, desc, eq, inArray, isNotNull, lte, notExists, notInArray, sql } from 'drizzle-orm';
import {
  activeJobs,
  approvals,
  artifacts as artifactsTable,
  frozenLists,
  nodeExecutions,
  runItems,
  runNodeAutoRelease,
  runs,
  sandboxResults,
  skillRunInsights,
  workflowRuns,
} from '@secondloop/db/schema';
import {
  RUN_ABORTED_EVENT,
  RUN_REQUESTED_EVENT,
  SANDBOX_SIGNATURE_HEADER,
  clearRunSecrets,
  describeMcpFailureForOperator,
  equalText,
  hmacSha256Hex,
  parseContainerOutput,
  scrubRunValue,
} from '@secondloop/adapters-selfhost';
import type {
  AbortRunResponse,
  AgentMutateRequest,
  AgentMutateResponse,
  ApprovalPayload,
  ArtifactEnvelope,
  ArtifactItem,
  CanvasStreamEvent,
  FreezeListResponse,
  MediaKind,
  GraphIR,
  ItemApprovalAction,
  ItemApprovalRequest,
  BatchItemApprovalRequest,
  RetryFailedItemsResponse,
  NodeItemsResponse,
  RunItemState,
  RunNodeEvolutionStatusResponse,
  RunNodeItemView,
  SampleTrialResponse,
  TrialScope,
  GraphMutation,
  MutateWorkbenchRequest,
  MutateWorkbenchResponse,
  ListRunsResponse,
  ModelPreflightFailedErrorPayload,
  ModelReadiness,
  ModelReadySet,
  ModelView,
  ProviderView,
  RerunNodeRequest,
  RerunScope,
  RelayStepRequest,
  RelayStepResponse,
  RunModelCatalog,
  RunModelCatalogEntry,
  RunNodeState,
  SkillProcessSummary,
  UsageReport,
  RunNodeView,
  RunView,
  RunMcpSnapshotV1,
  McpAgenticPreflightInput,
  McpClientPort,
  McpPreflightInput,
  McpPreflightServerMount,
  McpPreflightServerState,
  McpPreflightStep,
  McpPreflightToolState,
  McpServerRecord,
  StartRunModelOverrides,
  StartRunRequest,
  StartRunResponse,
  StepModelOverride,
  StallReport,
  StallDecision,
  SubmitApprovalRequest,
  UndoWorkbenchRequest,
  UndoWorkbenchResponse,
  WorkbenchState,
  SourceInput,
  BlackboardSnapshot,
} from '@secondloop/core';
import {
  MEDIA_EXTENSIONS,
  MEDIA_MIME_TYPES,
  applyModelOverridesToSteps,
  applyItemSeed,
  applyTrialScope,
  canRun,
  computeBlackboardContentHash,
  evaluateAgenticMcpAvailability,
  evaluateModelPreflight,
  evaluateMcpPreflight,
  elementSourceEdge,
  mcpToolSchemaSignature,
  isArtifactNode,
  lineageRootArtifactNode,
  mergeSourceInput,
  normalizeBlackboard,
  manualInputHash,
  pickArtifactRow,
  registrableDomain,
  relayInputHash,
  resolveRunModels,
  sourceInputAttachments,
  classifyStepFailure,
  interpolate,
  secretParamKeys,
} from '@secondloop/core';
import type { SandboxResultStatus, SkillRunSignals } from '@secondloop/core';
import { NodeRerunError, triggerNodeRerun } from './node-rerun.js';
import { hydrateListArtifactItems } from './artifact-items.js';
import type { Dependencies } from './deps.js';
import { STALLED_QUEUED_RUN_TIMEOUT_SEC } from './config.js';
import { listSkills } from './skills.js';
import {
  artifactsForSeed,
  deriveRunModelStepNeeds,
  resolveRerunGraph,
  type SkillDerivedStepNeeds,
} from './run-graph-helpers.js';

// Re-exported so existing `import { resolveRerunGraph } from './routes.js'` call sites/tests keep working.
export { resolveRerunGraph, artifactsForSeed } from './run-graph-helpers.js';
import {
  DraftMissing,
  RevisionConflict,
  agentMutate,
  artifactPreview,
  loadDraft,
  loadEnvironmentAndAccountSummaries,
  mutateDraft,
  registerSkillEvolutionRoutes,
  undoDraft,
  validateBlackboardForStore,
} from './workbench-routes.js';
import { SkillEvolutionGateError } from './skill-evolve-guard.js';
import { isOptionalVersionSchemaError } from './skill-version-state.js';
import { injectNextNCanaryForRun, releaseNextNCanaryRun } from './skill-version-trial.js';
import { computeArtifactDefinitionStale } from './linkage-stale.js';
import {
  findForbiddenAgentPayload,
  validateEnvBindingKinds,
  validateProposalAccountBindings,
  validateStepConfigForAgent,
} from './graph-mutation-contract.js';
import { registerSecretRoutes } from './secret-routes.js';
import { registerEnvironmentRoutes } from './environment-routes.js';
import { registerProxyRoutes } from './proxy-routes.js';
import { registerApprovalRoutes } from './approval-routes.js';
import { registerArtifactRoutes } from './artifact-routes.js';
import { listRunHistory, runNumberFor } from './run-history.js';
import {
  countPendingAbsorbEntries,
  evolutionClaimHeld,
  loadRunNodeVariantOverride,
} from './skill-evolve-runtime.js';
import {
  checkpointStatus,
  deriveArtifactNodeState,
  deriveRunStatus,
  entryArtifactIdSet,
  hasOwnTerminalEvent,
  isWholeStepEvent,
  stateFromEvents,
  stateFromProducedArtifacts,
  withRunModelSnapshotDto,
  readRunModelSnapshot,
} from './run-status.js';
import { registerRedoRoutes } from './redo-routes.js';
import { registerSettingsRoutes } from './settings-routes.js';
import { registerWorkflowRoutes } from './workflow-routes.js';
import { registerStorageRoutes } from './storage-routes.js';
import { humanizeAgentError, registerAgentChat } from './agent-chat.js';
import { buildZip } from './zip.js';
import { deleteRunCascade } from './run-cleanup.js';
import type { ZipEntry } from './zip.js';

// `stateFromEvents` now lives in `run-status.ts` so the history list can share it; the
// re-export keeps the existing `import { stateFromEvents } from './routes.js'` callers whole.
export { stateFromEvents };

/**
 * Caps for the container agent-event ingest endpoint (Issue #23 WP5).
 *
 * The reporter is fire-and-forget, so a bug in the container must be unable to translate
 * into an unbounded write into `canvas_events`. A per-run total bounds one runaway step; a
 * per-window rate bounds a burst; a per-request cap keeps one POST from being a mass insert.
 */
export interface AgentEventRateLimits {
  /** Total events one run may ever publish. */
  maxPerRun: number;
  /** Events allowed per run inside one window. */
  maxPerWindow: number;
  /** Window length in milliseconds. */
  windowMs: number;
  /** Largest single request body. */
  maxBatch: number;
}

export const DEFAULT_AGENT_EVENT_LIMITS: AgentEventRateLimits = {
  maxPerRun: 5000,
  maxPerWindow: 300,
  windowMs: 1000,
  maxBatch: 200,
};

/** Coalesce identical `assistant_delta` phases arriving within this window into one row. */
const AGENT_DELTA_COALESCE_MS = 800;

/**
 * Hard cap on the truncated tool result summary carried on a `tool_start`/`tool_end` row
 * (Issue #52). The container may report a tool's output; only a short, single-line excerpt is
 * persisted so a chatty tool cannot bloat `canvas_events` or the node drawer that renders it.
 */
const AGENT_TOOL_RESULT_SUMMARY_MAX = 500;

/**
 * Hard cap on the container log echoed into `sandbox_results.logs` (Issue #52). The container
 * sends the scrub-and-bounded log on the callback; this is the second cap at the persistence
 * boundary so a callback that somehow carried a huge log cannot bloat the row or the view.
 */
const CONTAINER_LOG_MAX_CHARS = 32_000;

/** The coarse phases the container may report; anything else is rejected. */
const AGENT_EVENT_PHASES = new Set(['analyzing', 'generating', 'tool_call', 'waiting_human']);

export interface AgentEventQuotaResult {
  ok: boolean;
  reason?: 'run_cap' | 'rate';
}

export interface AgentEventLimiter {
  /** Account for `count` events for `runId`; false when the run is over its caps. */
  tryConsume(runId: string, count: number, now?: number): AgentEventQuotaResult;
}

/** A per-run fixed-window rate limiter plus a per-run lifetime cap. */
/** Hard ceiling on limiter / delta-coalescing entries so a burst of ids cannot leak memory. */
const MAX_AGENT_EVENT_KEYS = 10_000;

/** Insert with a bounded map size, evicting the oldest key when full (P2-2). */
function setBounded<K, V>(map: Map<K, V>, key: K, value: V): void {
  if (!map.has(key) && map.size >= MAX_AGENT_EVENT_KEYS) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

export function createAgentEventLimiter(
  limits: AgentEventRateLimits = DEFAULT_AGENT_EVENT_LIMITS,
): AgentEventLimiter {
  const state = new Map<string, { total: number; windowStart: number; windowCount: number }>();
  return {
    tryConsume(runId, count, now = Date.now()) {
      if (count <= 0) return { ok: true };
      const entry = state.get(runId) ?? { total: 0, windowStart: now, windowCount: 0 };
      if (now - entry.windowStart >= limits.windowMs) {
        entry.windowStart = now;
        entry.windowCount = 0;
      }
      if (entry.total + count > limits.maxPerRun) {
        setBounded(state, runId, entry);
        return { ok: false, reason: 'run_cap' };
      }
      if (entry.windowCount + count > limits.maxPerWindow) {
        setBounded(state, runId, entry);
        return { ok: false, reason: 'rate' };
      }
      entry.total += count;
      entry.windowCount += count;
      setBounded(state, runId, entry);
      return { ok: true };
    },
  };
}

/**
 * A path safe to show the operator: relative, no `..`, no host absolute path.
 *
 * The container already sends relative paths, but it is untrusted, so a path that escapes or
 * is absolute is dropped rather than partially redacted — a half-path can still leak a host
 * directory name.
 */
function sanitizeAgentEventPath(value: unknown): string | undefined {
  if (typeof value !== 'string' || value === '') return undefined;
  const normalized = value.replace(/\\/gu, '/').trim();
  if (normalized === '' || normalized.startsWith('/')) return undefined;
  if (/^[A-Za-z]:\//u.test(normalized)) return undefined;
  if (normalized.split('/').includes('..')) return undefined;
  return normalized.slice(0, 512);
}

/**
 * Redact host absolute paths and credential shapes before a container-supplied error or
 * detail can be persisted (Issue #23 P1-2). Runs before slicing so a secret or path placed
 * at the very start cannot survive while one past the truncation boundary happens to vanish.
 */
function redactAgentEventText(text: string): string {
  return text
    // Host absolute paths (macOS/Linux/Windows); a partial path still leaks a user name.
    .replace(/\/(?:Users|Volumes|home|root|private|etc|var|opt)\/[^\s"'`<>),;]*/gu, '[path]')
    .replace(/[A-Za-z]:[\\/][^\s"'`<>),;]*/gu, '[path]')
    // Authorization / bearer tokens.
    .replace(/\b(Bearer)\s+[A-Za-z0-9._~+/=-]+/giu, '$1 [redacted]')
    // Common provider / API key prefixes.
    .replace(/\b(?:sk|pk|rk)-[A-Za-z0-9_-]{6,}\b/gu, '[redacted]')
    .replace(/\b(?:ghp|gho|ghu|ghs|github_pat|xox[abpr])[_-][A-Za-z0-9_-]{6,}\b/gu, '[redacted]')
    // Cookie headers (including `a=b; c=d` lists).
    .replace(/\b((?:set-)?cookie)\s*[:=]\s*[^\s;]+(?:\s*;\s*[^\s=;]+=[^\s;]+)*/giu, '$1=[redacted]')
    // Placeholder-style secret keys (`{{PASSWORD_x}}=value`).
    .replace(/\{\{[A-Za-z0-9_]+\}\}\s*[:=：]\s*[^\s,;]+/gu, '[redacted]')
    // key=value / key: value credential pairs: any key containing a credential word, plus
    // the Chinese key names (covers `password=`, `api_key=`, `access_token=`, `cookie=` ...).
    .replace(
      /\b([A-Za-z0-9_.-]*(?:pass|pwd|secret|token|key|auth|cookie|credential)[A-Za-z0-9_.-]*)\b(\s*[:=：]\s*)([^\s,;]+)/giu,
      '$1$2[redacted]',
    )
    .replace(/\b(密码|口令|令牌)(\s*[:=：]\s*)([^\s,;]+)/gu, '$1$2[redacted]');
}

/** A single-line, length-bounded text field (tool name, error summary, phase detail). */
function sanitizeAgentEventText(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const cleaned = redactAgentEventText(value.replace(/\s+/gu, ' ').trim()).trim();
  return cleaned === '' ? undefined : cleaned.slice(0, max);
}

interface ParsedAgentEvent {
  kind: 'tool_start' | 'tool_end' | 'assistant_delta' | 'vision_downgraded';
  payload: Record<string, unknown>;
}

/** Validate + redact one wire event; `null` when it is not a recognised, well-formed event. */
function parseAgentEvent(raw: unknown): ParsedAgentEvent | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const record = raw as Record<string, unknown>;
  const kind = record['kind'];
  if (kind === 'tool_start' || kind === 'tool_end') {
    const toolName = sanitizeAgentEventText(record['toolName'], 80);
    if (toolName === undefined) return null;
    const path = sanitizeAgentEventPath(record['path']);
    const payload: Record<string, unknown> = { toolName, ...(path === undefined ? {} : { path }) };
    // Issue #52: persist a truncated, redacted tool result summary alongside the existing
    // fields so a node drawer / Trace can show what a tool returned without the run. The wire
    // event may carry it as `resultSummary` (preferred), `summary` or `detail`; a value that
    // is missing stays absent rather than becoming an empty string. The original fields above
    // (toolName/path/ok/error) are unchanged — this only adds one bounded field.
    const toolResultSummary = sanitizeAgentEventText(
      record['resultSummary'] ?? record['summary'] ?? record['detail'],
      AGENT_TOOL_RESULT_SUMMARY_MAX,
    );
    if (toolResultSummary !== undefined) payload['toolResultSummary'] = toolResultSummary;
    if (kind === 'tool_end') {
      const ok = record['ok'] !== false;
      payload['ok'] = ok;
      const error = ok ? undefined : sanitizeAgentEventText(record['error'], 240);
      if (error !== undefined) payload['error'] = error;
    }
    return { kind, payload };
  }
  if (kind === 'vision_downgraded') {
    // Issue #25 Cap1: the container reports a real image→text downgrade here so the node's
    // execution record can show a Chinese explanation instead of a silent switch. The
    // reason is redacted and length-bounded like every other text field on this channel.
    const reason = sanitizeAgentEventText(record['reason'], 240);
    if (reason === undefined) return null;
    return { kind: 'vision_downgraded', payload: { reason } };
  }
  if (kind === 'assistant_delta') {
    const phase = record['phase'];
    if (typeof phase !== 'string' || !AGENT_EVENT_PHASES.has(phase)) return null;
    const detail = sanitizeAgentEventText(record['detail'], 120);
    return {
      kind: 'assistant_delta',
      payload: { phase, ...(detail === undefined ? {} : { detail }) },
    };
  }
  return null;
}


/**
 * The control-plane HTTP surface.
 *
 * Every route is written against the frozen contract in `packages/core/src/api`, which
 * the browser bundle imports too — so a field renamed on one side fails the build on the
 * other instead of surfacing as a blank panel at runtime.
 */

/**
 * Order-insensitive deep equality for step configs, used by `PUT /workbench` to tell whether a
 * browser step's config was actually changed by this save (R2-P1-2). A layout flush resends
 * the same config object; key order must not make it look modified.
 */
function configsEqual(a: unknown, b: unknown): boolean {
  const canonical = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(canonical);
    if (value !== null && typeof value === 'object') {
      const record = value as Record<string, unknown>;
      const out: Record<string, unknown> = {};
      for (const key of Object.keys(record).sort()) out[key] = canonical(record[key]);
      return out;
    }
    return value;
  };
  return JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));
}

/** Issue #83 2A: structural validation for `scriptsPatches`; returns an error string or null. */
function validateScriptsPatches(value: unknown): string | null {
  if (!Array.isArray(value)) return 'scriptsPatches 必须是数组';
  for (const entry of value) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      return 'scriptsPatches 的每一项必须是对象';
    }
    const patch = entry as Record<string, unknown>;
    if (typeof patch['nodeId'] !== 'string' || patch['nodeId'].trim() === '') {
      return 'scriptsPatches 的 nodeId 必须是非空字符串';
    }
    if (patch['upsert'] !== undefined) {
      const upsert = patch['upsert'];
      if (typeof upsert !== 'object' || upsert === null || Array.isArray(upsert)) {
        return 'scriptsPatches 的 upsert 必须是文件名到源码的字符串映射';
      }
      for (const source of Object.values(upsert as Record<string, unknown>)) {
        if (typeof source !== 'string') {
          return 'scriptsPatches 的 upsert 值必须是字符串';
        }
      }
    }
    if (patch['delete'] !== undefined) {
      const del = patch['delete'];
      if (!Array.isArray(del) || del.some((name) => typeof name !== 'string')) {
        return 'scriptsPatches 的 delete 必须是字符串数组';
      }
    }
  }
  return null;
}

export function createApiRoutes(deps: Dependencies): Hono {
  const api = new Hono();

  // The agent-event ingest limiter (Issue #23 WP5) lives for the life of the app, so a run's
  // total volume is tracked across requests, not per call. The delta map coalesces repeated
  // phases across requests for the same run.
  const agentEventLimits = deps.agentEventLimits ?? DEFAULT_AGENT_EVENT_LIMITS;
  const agentEventLimiter = createAgentEventLimiter(agentEventLimits);
  // Keyed per step (run + node + attempt), not just per run: two nodes in one parallel wave
  // emitting the same phase must not swallow each other's row (P2-2). Bounded like the limiter.
  const lastDeltaPhase = new Map<string, { phase: string; ts: number }>();

  /** Resolve the caller, or answer 401. Self-hosted has one operator, but the shape is
   * the same as the cloud build so the routes do not need rewriting later. */
  const requireIdentity = async (context: {
    req: { raw: Request };
    json: (body: unknown, status?: 400 | 401 | 403 | 404 | 409 | 500) => Response;
  }) => {
    const identity = await deps.auth.verifyRequest(context.req.raw);
    if (identity === null) return { identity: null, response: context.json({ error: 'unauthorized' }, 401) };
    return { identity, response: null };
  };

  /**
   * True when `runId` is a run of the configured workspace. Every `/runs/:runId/...` route
   * that reads or acts on a run uses this so a guessed id from another tenant answers 404 —
   * the same "not found" as an id that does not exist, leaking no existence signal.
   */
  const runInWorkspace = async (runId: string): Promise<boolean> => {
    const rows = await deps.db
      .select({ id: runs.id })
      .from(runs)
      .where(and(eq(runs.id, runId), eq(runs.workspaceId, deps.config.workspaceId)))
      .limit(1);
    return rows.length > 0;
  };

  api.get('/workbench', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;

    // The workflow the client is looking at, when it named one. Without this the answer was
    // always the *most recently updated* workflow, so switching to B and refreshing handed
    // back A — and the canvas then silently edited the wrong draft.
    const requestedGraphId = c.req.query('graphId');
    try {
      return c.json(await loadDraft(deps, requestedGraphId));
    } catch (error) {
      // A fresh workspace legitimately has no draft yet. The client's job is to offer a
      // starting graph, so this is a 404 with a stable body rather than an error page.
      if (error instanceof DraftMissing) return c.json({ error: 'no draft' }, 404);
      throw error;
    }
  });

  /**
   * A batch of graph changes, applied atomically or previewed.
   *
   * `dryRun` returns the diff and the type diagnostics the batch *would* produce without
   * writing. It is the same code path as a real apply, so a preview can never promise
   * something the apply would refuse.
   */
  api.post('/workbench/mutations', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;

    const body = (await c.req.json()) as MutateWorkbenchRequest;
    if (!Array.isArray(body.mutations)) return c.json({ error: 'mutations required' }, 400);
    // P2-1: validate the origin enum at the boundary. A typo like 'Agent'/'ai' must be a 400, not a
    // silent fall-through to the 'user' channel that skips the §2 agent-origin safety gate.
    if (
      body.origin !== undefined &&
      body.origin !== 'agent' &&
      body.origin !== 'user'
    ) {
      return c.json({ error: "origin must be 'agent' or 'user'" }, 400);
    }
    // Issue #83 2A: filename-scoped script patches ride alongside the batch (not inside it).
    // Validate the shape here so a bad payload is a 400, never a TypeError deeper in the merge.
    if (body.scriptsPatches !== undefined) {
      const invalid = validateScriptsPatches(body.scriptsPatches);
      if (invalid !== null) return c.json({ error: invalid }, 400);
    }

    try {
      const result: MutateWorkbenchResponse = await mutateDraft(deps, {
        mutations: body.mutations,
        baseRevision: body.baseRevision,
        ...(body.dryRun === undefined ? {} : { dryRun: body.dryRun }),
        ...(body.label === undefined ? {} : { label: body.label }),
        ...(body.graphId === undefined ? {} : { graphId: body.graphId }),
        ...(body.origin === undefined ? {} : { origin: body.origin }),
        ...(body.scriptsPatches === undefined ? {} : { scriptsPatches: body.scriptsPatches }),
        ...(body.changeSummary === undefined ? {} : { changeSummary: body.changeSummary }),
      });
      return c.json(result);
    } catch (error) {
      if (error instanceof DraftMissing) return c.json({ error: 'no draft' }, 404);
      if (error instanceof RevisionConflict) {
        return c.json({ error: 'revision_conflict', revision: error.revision }, 409);
      }
      // Issue #83 2A: a failed script gate is a 400 carrying the structural failures, so the
      // drawer can show which file/line failed instead of a generic save error.
      if (error instanceof SkillEvolutionGateError) {
        return c.json(
          {
            error: 'script_gate_failed',
            message: error.message,
            gateSummary: { failures: error.failures },
          },
          400,
        );
      }
      // A structurally invalid batch is the operator's mistake, not a server fault: 400
      // with the reason, so the drawer can show it against the field they just changed.
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
  });

  api.post('/workbench/undo', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;

    const body = (await c.req.json()) as UndoWorkbenchRequest & { graphId?: string };
    try {
      const result: UndoWorkbenchResponse = await undoDraft(
        deps,
        body.baseRevision,
        body.graphId,
      );
      return c.json(result);
    } catch (error) {
      if (error instanceof DraftMissing) return c.json({ error: 'no draft' }, 404);
      if (error instanceof RevisionConflict) {
        // `error.reason` is `revision_conflict` for a real race, and
        // `nothing_to_undo` / `nothing_to_redo` when the cursor is already at the end of
        // the stack in that direction.
        return c.json({ error: error.reason, revision: error.revision }, 409);
      }
      throw error;
    }
  });

  /**
   * The workbench's own agent, scoped to one node or the whole graph.
   *
   * It returns mutations, never a saved graph: the client previews them and posts back to
   * `/workbench/mutations`. A runtime-scoped request carries no mutations at all — it
   * carries the steering text, which belongs to the run, not the draft.
   */
  api.post('/workbench/agent', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;

    const body = (await c.req.json()) as AgentMutateRequest;
    if (typeof body.instruction !== 'string' || body.instruction.trim() === '') {
      return c.json({ error: 'instruction required' }, 400);
    }
    // `scope` decides what the agent is allowed to touch, so a request without one has no
    // safe default: widening it to the whole graph would hand a node-scoped caller more
    // authority than it asked for, and `collectConflicts` reads `scope.kind` directly, so
    // the omission used to surface as a 500 from inside the conflict pass.
    const scope = body.scope;
    if (
      scope === undefined ||
      scope === null ||
      (scope.kind !== 'graph' && scope.kind !== 'node' && scope.kind !== 'subtree')
    ) {
      return c.json({ error: 'scope required' }, 400);
    }
    // A subtree request is only safe through a real root: the server recomputes the editable
    // set from it, so a missing root has no authority to grant.
    if (
      scope.kind === 'subtree' &&
      (typeof scope.rootNodeId !== 'string' || scope.rootNodeId.trim() === '')
    ) {
      return c.json({ error: 'scope required' }, 400);
    }

    try {
      const result: AgentMutateResponse = await agentMutate(deps, {
        scope,
        instruction: body.instruction,
        baseRevision: body.baseRevision,
        ...(body.graphId === undefined ? {} : { graphId: body.graphId }),
        signal: c.req.raw.signal,
      });
      // A runtime-scope reply is a steering instruction. Deliver it to the live container
      // here so the browser does not have to make a second call it could forget.
      if (result.steering !== undefined) {
        deps.queueSteering(result.steering.runId, result.steering.nodeId, result.steering.instruction);
      }
      return c.json(result);
    } catch (error) {
      if (error instanceof DraftMissing) return c.json({ error: 'no draft' }, 404);
      if (error instanceof RevisionConflict) {
        return c.json({ error: 'revision_conflict', revision: error.revision }, 409);
      }
      // Any other failure (a model that timed out, an upstream that 401'd, a gateway that
      // threw) used to escape as Hono's plain-text 500, so the browser saw a status with no
      // body to explain it. Answer structured JSON here so the client has a message to show.
      return c.json(
        {
          error: 'agent_failed',
          // Reuse the same humanizer as the streaming path so a node-scoped 5xx/401/429 or a
          // dropped connection reads as one plain Chinese sentence, never a raw upstream body.
          message: humanizeAgentError(error),
        },
        500,
      );
    }
  });

  api.put('/workbench', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;

    const body = (await c.req.json()) as {
      graph: GraphIR;
      blackboard: WorkbenchState['blackboard'];
      positions: WorkbenchState['positions'];
      baseRevision?: number;
      graphId?: string;
      pushUndo?: boolean;
    };

    // The draft's own `graphId` is authoritative: a client saving a graph it edited is
    // saving *that* workflow, and a mismatched id would write one workflow's body under
    // another's key.
    const graphId = body.graphId ?? body.graph.graphId;

    // R2-P1-1: the draft is bound to this deployment's single workspace.
    if (guard.identity.workspaceId !== deps.config.workspaceId) {
      return c.json({ error: 'forbidden' }, 403);
    }

    // Loaded once here because both the version bump and the 3A "did this PUT change the
    // step's config?" check below need the previously stored draft.
    const existing = await deps.workbench.load(deps.config.workspaceId, graphId).catch(() => null);

    // P1-1: a whole-draft PUT must enforce the same hard payload + step-config + 3A gates as
    // `/workbench/mutations`, or it becomes a bypass that can write `encrypted_state_blob` /
    // `process.env` into a node config or leave a browser step unbound on a multi-account site.
    if (body.graph !== null && typeof body.graph === 'object' && Array.isArray(body.graph.nodes)) {
      const forbidden = findForbiddenAgentPayload(body.graph, { actionIntent: false });
      if (forbidden !== null) return c.json({ error: forbidden.reason }, 403);
      const stepNodes = body.graph.nodes.filter((node) => node.nodeType === 'step');
      for (const node of stepNodes) {
        const nodeConfig = (node as { config?: unknown }).config;
        const configError = validateStepConfigForAgent(nodeConfig);
        if (configError !== null) return c.json({ error: configError }, 400);
        // Issue #57 R9 P2: device-trust profiles (`device.<domain>`) belong to the proxy/anti-bot
        // partition, never a workflow account. This is unconditional — NOT gated on
        // `accounts.length > 0` — so a hand-written or old draft cannot store the binding while
        // an empty account list makes the 3A selection check below a no-op.
        if (nodeConfig !== null && typeof nodeConfig === 'object' && !Array.isArray(nodeConfig)) {
          const boundKey = (nodeConfig as Record<string, unknown>)['browserProfileKey'];
          if (typeof boundKey === 'string' && boundKey.trim().startsWith('device.')) {
            return c.json(
              {
                error: `设备信任态由网络代理与反爬分区管理，不能绑定到工作流步骤（节点 ${String((node as { id?: unknown }).id ?? '?')} 绑定 ${boundKey.trim()}）`,
              },
              400,
            );
          }
        }
      }
      const stepMutations = stepNodes.map((node) => ({
        kind: 'updateStep' as const,
        nodeId: node.id,
        patch: { config: (node as { config?: unknown }).config ?? {} },
      })) as unknown as GraphMutation[];
      const { accounts, environment } = await loadEnvironmentAndAccountSummaries(deps);
      const envKindError = validateEnvBindingKinds(stepMutations, environment);
      if (envKindError !== null) return c.json({ error: envKindError }, 400);
      if (accounts !== undefined && accounts.length > 0) {
        // R2-P1-2: only gate the browser steps whose `config` this PUT newly added or changed.
        // The 3A selection rule protects the *draft*, so a layout flush (`pushUndo:false`) or an
        // edit elsewhere must not be blocked by a pre-existing unbound step. Those are caught by
        // Preflight and the runtime gateway instead.
        const storedStepConfigs = new Map<string, unknown>();
        if (existing !== null && existing.graph !== null && typeof existing.graph === 'object') {
          const storedNodes = (existing.graph as { nodes?: unknown }).nodes;
          if (Array.isArray(storedNodes)) {
            for (const node of storedNodes) {
              if (
                node !== null &&
                typeof node === 'object' &&
                (node as { nodeType?: unknown }).nodeType === 'step'
              ) {
                const id = (node as { id?: unknown }).id;
                if (typeof id === 'string') {
                  storedStepConfigs.set(id, (node as { config?: unknown }).config);
                }
              }
            }
          }
        }
        const touchedStepMutations = stepMutations.filter((mutation) => {
          const nodeId = (mutation as { nodeId: string }).nodeId;
          const nextConfig = (mutation as { patch: { config: unknown } }).patch.config;
          if (!storedStepConfigs.has(nodeId)) return true;
          return !configsEqual(nextConfig, storedStepConfigs.get(nodeId));
        });
        if (touchedStepMutations.length > 0) {
          const skills = await listSkills(deps.config.skillsRoot);
          const violations = validateProposalAccountBindings({
            graph: body.graph,
            mutations: touchedStepMutations,
            accounts,
            skills,
          });
          if (violations.length > 0) {
            return c.json(
              {
                error: `浏览器步骤需要先指定要使用的网站账号：${violations
                  .map((violation) => violation.error)
                  .join('；')}`,
              },
              400,
            );
          }
        }
      }
    }

    // Validate and normalise the client's snapshot before it touches the draft (Issue #33):
    // an illegal shape is a 400 and is never stored; a valid one becomes the canonical V2
    // snapshot (a v1 `{entries, assetUris}` body is upgraded on the way in). This is the save
    // path WP4's whole-draft sensitive save uses, so `secretRefs` / `assets` metadata must be
    // persisted — normalisation preserves them and `save` writes the object verbatim.
    const validation = validateBlackboardForStore(body.blackboard);
    if (!validation.ok) return c.json({ error: validation.error }, 400);
    const normalizedBlackboard = validation.blackboard;

    // Keep the blackboard `version` monotonic across saves: step past both the stored version
    // (0 when the draft does not exist yet) and whatever the client sent. `contentHash` is then
    // recomputed over the V2 fields — params, each secretRef's `version`, and each asset's
    // `contentSha256`/`uploaded` — so a changed secret or swapped asset invalidates exactly the
    // steps the hash rules select. The version never enters the hash, so an unchanged payload
    // keeps its contentHash even as the version advances.
    const storedVersion = existing === null ? 0 : normalizeBlackboard(existing.blackboard).version;
    const blackboard = {
      ...normalizedBlackboard,
      version: Math.max(storedVersion, normalizedBlackboard.version) + 1,
      contentHash: computeBlackboardContentHash(
        normalizedBlackboard.entries,
        normalizedBlackboard.assetUris,
        {
          params: normalizedBlackboard.params,
          secretRefs: normalizedBlackboard.secretRefs,
          assets: normalizedBlackboard.assets,
        },
      ),
    };

    const saved = await deps.workbench.save({
      workspaceId: deps.config.workspaceId,
      graphId,
      graph: body.graph,
      blackboard,
      positions: body.positions,
      ...(body.baseRevision === undefined ? {} : { baseRevision: body.baseRevision }),
      // Saving a whole draft from the client is an edit like any other, so it belongs on
      // the undo stack by default; otherwise "undo" would silently skip the biggest change
      // of all. The one exception is the layout-only flush the canvas sends after a card
      // drag: it names `pushUndo: false` because moving a card must not cost an undo step.
      pushUndo: body.pushUndo !== false,
      undoLabel: 'save draft',
    });

    if (!saved.ok) {
      // 409, not 200-with-a-flag: a stale save is a failed write, and the browser needs
      // to distinguish it from a save that landed.
      return c.json({ error: 'revision_conflict', revision: saved.revision }, 409);
    }
    return c.json({
      revision: saved.revision,
      // Echo the normalised snapshot actually stored, not the client's raw body: the UI then
      // settles on the canonical V2 shape (version bumped, hash recomputed, secretRefs kept)
      // instead of snapping back to a stale local value.
      blackboard,
      canRedo: saved.canRedo,
    });
  });

  api.post('/runs', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;
    // Tenant isolation (P1-2): a token from another workspace must not start a run here.
    const runIdentity = guard.identity as NonNullable<typeof guard.identity>;
    if (runIdentity.workspaceId !== deps.config.workspaceId) {
      return c.json({ error: 'forbidden' }, 403);
    }

    const body = (await c.req.json().catch(() => ({}))) as StartRunRequest;
    const trialValidation = validateTrialScope(body.trialScope);
    if (!trialValidation.ok) return c.json({ error: trialValidation.error }, 400);
    const trialScope = trialValidation.value;
    const frozenListsBody = validateFrozenListRefs(body.frozenLists);
    if (!frozenListsBody.ok) return c.json({ error: frozenListsBody.error }, 400);

    const draft = await loadDraft(deps, body.graphId);

    // Validate this run's browser-account overrides before anything is frozen or triggered.
    // A per-run pick must name a real account in this workspace whose login state is usable;
    // rejecting here is a readable 400 the pre-run dialog can show, instead of a browser step
    // that silently falls back to the implicit site session halfway through the run.
    if (body.accountSelections !== undefined) {
      if (
        body.accountSelections === null ||
        typeof body.accountSelections !== 'object' ||
        Array.isArray(body.accountSelections)
      ) {
        return c.json({ error: 'accountSelections 必须是 { 步骤ID: 账号 } 形式的对象' }, 400);
      }
      const accountPort = deps.browserAccount;
      if (accountPort !== undefined) {
        const accounts = await accountPort.list();
        const selectionError = validateAccountSelections(
          draft.graph,
          accounts,
          body.accountSelections,
          Date.now(),
        );
        if (selectionError !== null) return c.json({ error: selectionError }, 400);
      }
    }

    // The gate the canvas mirrors: a red connection blocks. Warnings are `suggest`-level
    // (Issue #33 2A) and never reach here — `canRun` only lists hard structural and
    // `incompatible` reasons, never `warning` diagnostics — so there is no "warnings not
    // acknowledged" 409 to serve. `acknowledgeWarnings` still rides on the request body for
    // the client's own pre-flight flow and is intentionally a server no-op: the operator's
    // "ignore and continue" already means proceed. Letting a red graph through would start a
    // run that is guaranteed to feed a step an input it cannot read.
    const gate = canRun(draft.graph);
    if (!gate.ok) {
      return c.json({ error: 'graph is not runnable', reasons: gate.reasons }, 400);
    }

    // Issue #64 service-side model hard gate: even a caller bypassing the browser preflight
    // dialog must not start a run whose step models are missing, disabled, on an incomplete
    // channel or of the wrong kind. The catalogue + readiness facts are fetched in one batch
    // (never per step) and the exact same pure resolution backs the UI preflight.
    const modelCatalog = deps.catalog;
    if (modelCatalog === undefined) {
      return c.json(
        { code: 'internal_error', message: '模型目录不可用，无法校验运行模型。' },
        500,
      );
    }
    const stepNeeds = await deriveRunModelStepNeeds(deps.config.skillsRoot, draft.graph);
    const modelGate = await loadRunModelCatalog(modelCatalog, stepNeeds);
    const overrideValidation = validateModelOverrides({
      graph: draft.graph,
      raw: body.modelOverrides,
      catalog: modelGate.catalog,
      readySet: modelGate.readySet,
    });
    if (!overrideValidation.ok) {
      return c.json({ code: 'invalid_request', message: overrideValidation.message }, 422);
    }
    const modelOverrides = overrideValidation.overrides;
    const modelPreflight = evaluateModelPreflight({
      graph: draft.graph,
      catalog: modelGate.catalog,
      readySet: modelGate.readySet,
      ...(modelOverrides === undefined ? {} : { modelOverrides }),
    });
    if (modelPreflight.blocks.length > 0) {
      const payload: ModelPreflightFailedErrorPayload = {
        code: 'model_preflight_failed',
        message: `运行前模型体检未通过：${modelPreflight.blocks
          .map((block) => block.message)
          .join('；')}`,
        details: { steps: modelPreflight.affectedSteps },
      };
      return c.json(payload, 409);
    }

    // Issue #89 3A + Issue #93: MCP preflight runs beside the model gate. It blocks on
    // availability failures (server disabled/deleted, OAuth expired, missing env, unreachable)
    // for both deterministic `kind:'mcp'` steps and `kind:'skill'` dynamic mounts, and — for
    // the deterministic path only — on a destructive tool-structure drift, while a compatible
    // upgrade passes silently. A skill mount's `toolListHash` change never blocks. The baseline
    // compared against is the last run's frozen `mcp_snapshot` for this graph.
    const mcpPreflight = await loadMcpPreflightInput(deps, draft.graph);
    if (mcpPreflight !== null) {
      const mcpBlocks = [
        ...(mcpPreflight.deterministic === null
          ? []
          : evaluateMcpPreflight(mcpPreflight.deterministic)),
        ...(mcpPreflight.agentic === null
          ? []
          : evaluateAgenticMcpAvailability(mcpPreflight.agentic)),
      ];
      if (mcpBlocks.length > 0) {
        return c.json(
          {
            code: 'mcp_preflight_failed',
            message: `运行前 MCP 体检未通过：${mcpBlocks.map((block) => block.message).join('；')}`,
            details: { items: mcpBlocks },
          },
          409,
        );
      }
    }

    const runId = randomUUID();

    // `triggerRun` writes the frozen snapshot row itself, and treats an existing row as
    // "already triggered" — so inserting here first would make it a silent no-op and the
    // event would never be sent.
    const startNodeIds =
      body.startNodeIds ??
      (body.fromNodeId === undefined ? undefined : [body.fromNodeId]);

    // Entry material arrives per run and is merged into the frozen snapshot, never saved
    // back to the draft: the same pipeline runs on a new topic each time, and writing the
    // value into the draft would churn its undo history and make every run overwrite the
    // last run's input. Only nodes that exist in the graph and are actually entries (no
    // producing step) accept a value, so a stray key is ignored rather than creating a node.
    const baseGraphSnapshot = applyModelOverridesToSteps(
      applyAccountSelections(
        applyEntryInputs(draft.graph, body.entryInputs),
        body.accountSelections,
      ),
      modelOverrides,
    );

    // Issue #110 A3: nextN canary injection happens ONLY here, while POST /runs assembles
    // its frozen snapshot (reruns and sample-trials never participate). A slot claim is an
    // atomic `run_ids` append guarded by `jsonb_array_length(run_ids) < target_samples`;
    // over-capacity runs keep the base snapshot unchanged.
    let graphSnapshot = baseGraphSnapshot;
    if (deps.db !== undefined && trialScope === undefined) {
      try {
        const injected = await injectNextNCanaryForRun(deps, {
          workspaceId: deps.config.workspaceId,
          graphId: draft.graph.graphId,
          runId,
          graph: baseGraphSnapshot,
          ...(startNodeIds === undefined ? {} : { startNodeIds }),
        });
        graphSnapshot = injected.graph;
      } catch (injectionError) {
        if (!isOptionalVersionSchemaError(injectionError)) throw injectionError;
      }
    }

    // Write the entry artifacts *before* the durable function starts.
    //
    // Doing this inside the run function looks simpler but breaks the run: seeding artifacts
    // changes which nodes the walk considers done, so the second execution of the same run
    // asks for steps the first one never created and Inngest fails it with "could not find
    // step ... to run". Materialising them here keeps every execution of the function looking
    // at an identical artifact set.
    try {
      await seedEntryArtifacts(deps, runId, graphSnapshot, draft.blackboard);

      await deps.durableRunner.runner.triggerRun({
        runId,
        graphSnapshot,
        blackboardSnapshot: draft.blackboard,
        ...(stepNeeds.imageStepIds.length === 0 ? {} : { imageStepIds: stepNeeds.imageStepIds }),
        ...(startNodeIds === undefined ? {} : { startNodeIds }),
        ...(trialScope === undefined ? {} : { trialScope }),
        ...(frozenListsBody.value === undefined ? {} : { frozenLists: frozenListsBody.value }),
      });
    } catch (triggerError) {
      if (deps.db !== undefined && trialScope === undefined) {
        await releaseNextNCanaryRun(deps, {
          workspaceId: deps.config.workspaceId,
          graphId: draft.graph.graphId,
          runId,
        });
      }
      throw triggerError;
    }

    const response: StartRunResponse = { runId, status: 'queued' };
    return c.json(response, 201);
  });

  /**
   * Run history for one workflow, newest first.
   *
   * `graphId` defaults to the workflow the operator was last editing, so a bare `/runs`
   * keeps meaning "the runs of what is on screen" rather than listing every workflow's
   * runs together. The page is a `{ runs, nextCursor }` object rather than a bare array:
   * the history switcher has to know whether a "load more" exists, and an array cannot
   * say that.
   */
  api.get('/runs', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;

    const requestedGraphId = c.req.query('graphId');
    const graphId =
      requestedGraphId !== undefined && requestedGraphId !== ''
        ? requestedGraphId
        : (await deps.workflows.latest(deps.config.workspaceId))?.graphId;

    // No workflow at all is a legitimate empty page, not an error: a fresh workspace has
    // no runs and the switcher simply shows nothing until one is created.
    if (graphId === undefined) {
      const empty: ListRunsResponse = { runs: [] };
      return c.json(empty);
    }

    // A run whose trigger never reached the executor stays `queued` forever: nothing in the
    // run itself is running. Close those out in one atomic UPDATE so a concurrent terminal
    // write is never overwritten, and exclude every live workflow-run window (waiting,
    // matched/pending, running) for this business run.
    const stalledBefore = new Date(Date.now() - STALLED_QUEUED_RUN_TIMEOUT_SEC * 1000);
    await deps.db
      .update(runs)
      .set({ status: 'failed', updatedAt: new Date() })
      .where(
        and(
          eq(runs.workspaceId, deps.config.workspaceId),
          eq(runs.graphId, graphId),
          eq(runs.status, 'queued'),
          lte(runs.createdAt, stalledBefore),
          notExists(
            deps.db
              .select({ one: sql`1` })
              .from(workflowRuns)
              .where(
                and(
                  eq(workflowRuns.triggerEventName, RUN_REQUESTED_EVENT),
                  sql`${workflowRuns.eventData}->>'runId' = ${runs.id}`,
                  inArray(workflowRuns.status, ['pending', 'running', 'waiting']),
                ),
              ),
          ),
        ),
      );

    return c.json(
      await listRunHistory(deps, {
        graphId,
        ...(c.req.query('status') === undefined ? {} : { status: c.req.query('status') }),
        ...(c.req.query('cursor') === undefined ? {} : { cursor: c.req.query('cursor') }),
        ...(c.req.query('limit') === undefined ? {} : { limit: c.req.query('limit') }),
      }),
    );
  });

  api.get('/runs/:runId', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;

    const runId = c.req.param('runId');
    const view = await buildRunView(deps, runId);
    if (view === null) return c.json({ error: 'not found' }, 404);
    return c.json(view);
  });

  /**
   * A historical run's frozen graph, for replaying/auditing it (Issue #52).
   *
   * Read-only: it returns exactly what `runs.graph_snapshot` froze at trigger time and never
   * writes to the draft, so opening an old run cannot mutate the workflow the operator is on.
   */
  api.get('/runs/:runId/graph', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;

    const runId = c.req.param('runId');
    const found = await deps.db
      .select({
        graphId: runs.graphId,
        graphVersion: runs.graphVersion,
        graph: runs.graphSnapshot,
      })
      .from(runs)
      .where(and(eq(runs.id, runId), eq(runs.workspaceId, deps.config.workspaceId)))
      .limit(1);
    const row = found[0];
    if (row === undefined) return c.json({ error: 'not found' }, 404);
    return c.json({
      runId,
      graphId: row.graphId,
      graphVersion: row.graphVersion,
      graph: row.graph,
    });
  });

  /**
   * Delete one run and everything hanging off it (Issue #52).
   *
   * The client owns the second-confirm dialog; the backend only refuses a *locked* run — the
   * operator must unlock it first, which is why that is a distinct 409 rather than a 404. The
   * actual cascade is shared with the workflow delete and the retention sweep (`run-cleanup`).
   */
  api.delete('/runs/:runId', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;

    const runId = c.req.param('runId');
    const found = await deps.db
      .select({ lockedAt: runs.lockedAt, status: runs.status })
      .from(runs)
      .where(and(eq(runs.id, runId), eq(runs.workspaceId, deps.config.workspaceId)))
      .limit(1);
    const row = found[0];
    if (row === undefined) return c.json({ error: 'not found' }, 404);
    if (row.lockedAt != null) {
      return c.json(
        { error: 'run_locked', message: '该运行已锁定，请先解锁后再删除' },
        409,
      );
    }
    // A run that has not reached a terminal state still owns a live workdir and possibly a
    // running container; deleting it here would strand a late sandbox callback. Refuse it and
    // let the operator abort/stop it first (the same distinction the retention sweep makes).
    if (!TERMINAL_RUN_STATUSES.has(row.status)) {
      return c.json(
        { error: 'run_active', message: '该运行仍在进行中，请先中止/等待结束后再删除' },
        409,
      );
    }

    const result = await deleteRunCascade(
      { db: deps.db, storage: deps.storage, workdirRoot: deps.config.workdirRoot },
      runId,
    );
    return c.json({ runId, ...result });
  });

  /**
   * Bookmark / lock one run (Issue #52).
   *
   * `{ favorite: boolean }` toggles the retention exemption; `{ locked: boolean }` sets or
   * clears `locked_at`, which both exempts the run from pruning and makes `DELETE /runs/:runId`
   * answer 409 `run_locked` until it is cleared. A single-statement `UPDATE` (no read-modify-
   * write); the caller gets the persisted state back so its star/lock toggle cannot drift.
   */
  api.put('/runs/:runId/favorite', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;

    const runId = c.req.param('runId');
    const body = (await c.req.json().catch(() => ({}))) as {
      favorite?: unknown;
      locked?: unknown;
    };
    const patch: { favorite?: boolean; lockedAt?: Date | null } = {};
    if (typeof body.favorite === 'boolean') patch.favorite = body.favorite;
    if (typeof body.locked === 'boolean') patch.lockedAt = body.locked ? new Date() : null;
    if (patch.favorite === undefined && patch.lockedAt === undefined) {
      return c.json({ error: 'favorite or locked required' }, 400);
    }

    const found = await deps.db
      .select({ id: runs.id })
      .from(runs)
      .where(and(eq(runs.id, runId), eq(runs.workspaceId, deps.config.workspaceId)))
      .limit(1);
    if (found[0] === undefined) return c.json({ error: 'not found' }, 404);

    const updated = await deps.db
      .update(runs)
      .set(patch)
      .where(and(eq(runs.id, runId), eq(runs.workspaceId, deps.config.workspaceId)))
      .returning({ favorite: runs.favorite, lockedAt: runs.lockedAt });
    const row = updated[0];
    return c.json({
      runId,
      favorite: row?.favorite ?? false,
      lockedAt: row?.lockedAt === null || row?.lockedAt === undefined ? null : row.lockedAt.toISOString(),
    });
  });

  api.post('/runs/:runId/approvals', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;

    const runId = c.req.param('runId');
    const body = (await c.req.json()) as SubmitApprovalRequest;
    const nodeId = (body as SubmitApprovalRequest & { nodeId?: string }).nodeId;
    if (typeof nodeId !== 'string') return c.json({ error: 'nodeId required' }, 400);

    // A decision for a run that does not exist must not reach the durable layer: the
    // approvals table has no foreign key back to `runs`, so an unguarded signal inserts an
    // orphan row and answers 200 for a run nobody can see. `runInWorkspace` is the lightweight
    // existence+ownership check (a full run view would also list storage for nothing).
    if (!(await runInWorkspace(runId))) {
      return c.json({ error: 'not found' }, 404);
    }

    // The attempt must come from the client: the panel knows which checkpoint it is
    // answering, and defaulting to 1 would let a decision for attempt 1 satisfy a wait for
    // attempt 2 after a rejection.
    const attempt = (body as { attempt?: number }).attempt;
    if (typeof attempt !== 'number') return c.json({ error: 'attempt required' }, 400);
    const decision: ApprovalPayload = {
      decision: body.decision,
      ...(body.selectedBranchNodeId === undefined
        ? {}
        : { selectedBranchNodeId: body.selectedBranchNodeId }),
      ...(body.annotations === undefined ? {} : { annotations: body.annotations }),
      ...(body.revisionInstruction === undefined
        ? {}
        : { revisionInstruction: body.revisionInstruction }),
      actorId: guard.identity.actorId,
      // Client-supplied when present so a double-click resolves to the same decision;
      // generated otherwise, because a missing key would let the same click apply twice.
      idempotencyKey: body.idempotencyKey ?? randomUUID(),
    };

    await deps.durableRunner.runner.sendHumanSignal(runId, nodeId, attempt, decision);
    // A human decision ends any pause this node was charging against its active wall-clock.
    // No-op when the node has no live job (the ordinary artifact checkpoint's usual case).
    const rawItemKey = (body as { itemKey?: unknown }).itemKey;
    const itemKey =
      typeof rawItemKey === 'string' && rawItemKey !== '' ? rawItemKey : undefined;
    deps.sandbox.resumeJobClockByRun?.(runId, nodeId, attempt, itemKey);
    return c.json({ ok: true });
  });

  /**
   * Two-tier correction. `hard` aborts the running container and re-runs the node with
   * the instruction folded into its `inputHash`; `soft` injects into the live agent and
   * costs nothing. Which one applies is the caller's choice, not an inference.
   */
  api.post('/runs/:runId/nodes/:nodeId/steer', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;

    const runId = c.req.param('runId');
    const nodeId = c.req.param('nodeId');
    const body = (await c.req.json()) as { instruction: string; mode?: 'soft' | 'hard' };

    if (!(await runInWorkspace(runId))) return c.json({ error: 'not found' }, 404);
    const jobId = await deps.repository.getActiveJobId(runId, nodeId);
    if (jobId === null) return c.json({ error: 'node has no running job' }, 409);

    if (body.mode === 'hard') {
      await deps.sandbox.abortJob(jobId);
      await deps.sandbox.killJob(jobId);
      // Issue #93 P0-5: the killed container's MCP stdio children belong to this step only.
      await releaseItemMcpStdio(deps, runId, nodeId, undefined).catch(() => undefined);
    } else {
      // Soft steer: queue it for the container's next poll. The job keeps running, so
      // the work already done is not thrown away.
      deps.queueSteering(runId, nodeId, body.instruction);
    }
    return c.json({ ok: true });
  });

  /** Resume one node and everything downstream of it, without touching the rest. */
  api.post('/runs/:runId/nodes/:nodeId/rerun', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;

    const runId = c.req.param('runId');
    const nodeId = c.req.param('nodeId');

    // Preserve the historical ordering: run/node existence is reported before body validation.
    const found = await deps.db
      .select()
      .from(runs)
      .where(and(eq(runs.id, runId), eq(runs.workspaceId, deps.config.workspaceId)))
      .limit(1);
    const row = found[0];
    if (row === undefined) return c.json({ error: 'not found' }, 404);
    const graph = row.graphSnapshot as GraphIR;
    if (!graph.nodes.some((node) => node.id === nodeId)) {
      return c.json({ error: 'unknown node' }, 404);
    }

    // Absent means `downstream`: the behaviour this route had before the field existed, so
    // an older client that never sends it keeps re-running the whole subtree.
    const body = (await c.req.json().catch(() => ({}))) as Partial<RerunNodeRequest>;
    const scope = body.scope ?? 'downstream';
    if (scope !== 'single' && scope !== 'downstream') {
      return c.json({ error: 'scope must be single or downstream' }, 400);
    }
    // Blank or whitespace-only means "no steer": passing it on would fold an empty
    // instruction into the input hash and change it for nothing.
    const revisionInstruction =
      typeof body.revisionInstruction === 'string' && body.revisionInstruction.trim() !== ''
        ? body.revisionInstruction.trim()
        : undefined;

    // Issue #68 D1 / Issue #95 WP2: run with the latest draft definition of the target step,
    // reusing the shared trigger helper so the skill-fix apply path behaves identically.
    try {
      const result = await triggerNodeRerun(deps, {
        sourceRunId: runId,
        nodeId,
        scope,
        ...(revisionInstruction === undefined ? {} : { revisionInstruction }),
      });
      return c.json(result, 201);
    } catch (error: unknown) {
      if (error instanceof NodeRerunError) {
        if (error.code === 'step_ports_changed') {
          return c.json({ error: 'step_ports_changed', message: error.message }, 400);
        }
        if (error.code === 'unknown_node') return c.json({ error: 'unknown node' }, 404);
        return c.json({ error: 'not found' }, 404);
      }
      throw error;
    }
  });

  /**
   * Freeze one node's produced intermediate list as immutable test data (Issue #52 stage B).
   *
   * The row copies the list artifact (items + envelope) so a later downstream trial or a
   * single-step sample trial can skip the producer and reuse the exact bytes.
   */
  api.post('/runs/:runId/freeze-list', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;

    const runId = c.req.param('runId');
    const body = (await c.req.json().catch(() => ({}))) as { nodeId?: unknown };
    if (typeof body.nodeId !== 'string' || body.nodeId === '') {
      return c.json({ error: 'nodeId required' }, 400);
    }
    const found = await deps.db
      .select()
      .from(runs)
      .where(and(eq(runs.id, runId), eq(runs.workspaceId, deps.config.workspaceId)))
      .limit(1);
    const runRow = found[0];
    if (runRow === undefined) return c.json({ error: 'not found' }, 404);

    const graph = runRow.graphSnapshot as GraphIR;
    const addressed = graph.nodes.find((node) => node.id === body.nodeId);
    if (addressed === undefined) return c.json({ error: 'unknown node' }, 404);
    let artifactNodeId = addressed.id;
    if (!isArtifactNode(addressed)) {
      const produced = graph.edges.find(
        (edge) =>
          edge.source === addressed.id &&
          edge.direction === 'step_to_artifact' &&
          edge.kind === 'data',
      );
      if (produced === undefined) {
        return c.json({ error: 'step produces no artifact to freeze' }, 400);
      }
      artifactNodeId = produced.target;
    }

    const rows = await deps.db
      .select()
      .from(artifactsTable)
      .where(
        and(eq(artifactsTable.runId, runId), eq(artifactsTable.nodeId, artifactNodeId)),
      );
    const envelopes = rows.map(toEnvelope);
    const aggregate = pickArtifactRow(envelopes.filter((entry) => !entry.itemKey));
    const artifact = aggregate ?? pickArtifactRow(envelopes);
    if (artifact === undefined) return c.json({ error: 'no artifact to freeze' }, 404);

    const frozenListId = randomUUID();
    const count = artifact.items?.length ?? 0;
    await deps.db.insert(frozenLists).values({
      id: frozenListId,
      workspaceId: deps.config.workspaceId,
      sourceRunId: runId,
      sourceNodeId: artifactNodeId,
      artifact,
      itemCount: count,
    });
    return c.json(
      { frozenListId, nodeId: artifactNodeId, count } satisfies FreezeListResponse,
      201,
    );
  });

  /**
   * Single-step sample trial for one item (Issue #52 stage B).
   *
   * Starts a `baseRunId` child run seeded at the addressed step with a single itemKey and an
   * optional step patch, so an operator can compare a before/after edit on one sample without
   * paying for the whole list. Upstream artifacts come from the base run; a frozen upstream
   * list is preferred when one exists.
   */
  api.post('/runs/:runId/nodes/:nodeId/sample-trial', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;

    const runId = c.req.param('runId');
    const nodeId = c.req.param('nodeId');
    const body = (await c.req.json().catch(() => ({}))) as {
      itemKey?: unknown;
      patch?: unknown;
    };
    if (typeof body.itemKey !== 'string' || body.itemKey === '') {
      return c.json({ error: 'itemKey required' }, 400);
    }
    if (
      body.patch !== undefined &&
      (typeof body.patch !== 'object' || body.patch === null || Array.isArray(body.patch))
    ) {
      return c.json({ error: 'patch must be an object' }, 400);
    }

    const found = await deps.db
      .select()
      .from(runs)
      .where(and(eq(runs.id, runId), eq(runs.workspaceId, deps.config.workspaceId)))
      .limit(1);
    const runRow = found[0];
    if (runRow === undefined) return c.json({ error: 'not found' }, 404);
    const graph = runRow.graphSnapshot as GraphIR;
    const addressed = graph.nodes.find((node) => node.id === nodeId);
    if (addressed === undefined) return c.json({ error: 'unknown node' }, 404);
    let stepId = addressed.id;
    if (isArtifactNode(addressed)) {
      const producer = graph.edges.find(
        (edge) =>
          edge.target === addressed.id &&
          edge.direction === 'step_to_artifact' &&
          edge.kind === 'data',
      )?.source;
      if (producer === undefined) return c.json({ error: 'artifact has no producer step' }, 400);
      stepId = producer;
    }
    const patchedGraph =
      body.patch === undefined
        ? graph
        : applyStepPatch(graph, stepId, body.patch as Record<string, unknown>);

    const elementEdge = graph.edges.find(
      (edge) =>
        edge.target === stepId &&
        edge.direction === 'artifact_to_step' &&
        edge.fanout === 'element',
    );
    let frozenRefs: Record<string, string> | undefined;
    if (elementEdge !== undefined) {
      const itemKey = body.itemKey;
      const sourceNodeId = elementEdge.source;
      const frozenRows = await deps.db
        .select()
        .from(frozenLists)
        .where(
          and(
            eq(frozenLists.workspaceId, deps.config.workspaceId),
            eq(frozenLists.sourceNodeId, sourceNodeId),
          ),
        )
        // Newest first (review P2-3): without an order the row was whatever the planner
        // returned first, so a trial could silently run against an older frozen upstream list.
        .orderBy(desc(frozenLists.createdAt));
      // Only a frozen list that actually carries the selected item is usable; an older/newer
      // snapshot missing this key would otherwise plan zero steps and "succeed" empty.
      const frozenMatch = frozenRows.find((row) =>
        artifactItemsInclude(
          ((row.artifact as ArtifactEnvelope | null)?.items ?? []) as ArtifactItem[],
          itemKey,
        ),
      );
      if (frozenMatch !== undefined) {
        frozenRefs = { [sourceNodeId]: frozenMatch.id };
      } else {
        const rawBaseSourceRows = await deps.db
          .select()
          .from(artifactsTable)
          .where(and(eq(artifactsTable.runId, runId), eq(artifactsTable.nodeId, sourceNodeId)));
        const baseSourceRows = await hydrateArtifactRows(
          deps,
          graph.nodes.find((node) => node.id === sourceNodeId),
          rawBaseSourceRows,
        );
        let derivedRows: typeof baseSourceRows | undefined;
        let derivedItems = artifactItemsOfRows(baseSourceRows);
        if (!artifactItemsInclude(derivedItems, itemKey)) {
          // The base run's source artifact is missing its items (e.g. a demo fixture whose
          // entry list was never materialised). An element step preserves elementIds, so the
          // base run's own produced output list still names every item this step consumed.
          const outputArtifactId = graph.edges.find(
            (edge) =>
              edge.source === stepId &&
              edge.direction === 'step_to_artifact' &&
              edge.kind === 'data',
          )?.target;
          if (outputArtifactId !== undefined) {
            const rawOutRows = await deps.db
              .select()
              .from(artifactsTable)
              .where(
                and(eq(artifactsTable.runId, runId), eq(artifactsTable.nodeId, outputArtifactId)),
              );
            const outRows = await hydrateArtifactRows(
              deps,
              graph.nodes.find((node) => node.id === outputArtifactId),
              rawOutRows,
            );
            const outItems = artifactItemsOfRows(outRows);
            if (artifactItemsInclude(outItems, itemKey)) {
              derivedRows = outRows;
              derivedItems = outItems;
            }
          }
          if (derivedRows === undefined) {
            // Last resort: the base run recorded a per-item row for this very step even when
            // its artifact failed before writing bytes (failed / rejected samples).
            const itemRows = await deps.db
              .select()
              .from(runItems)
              .where(
                and(
                  eq(runItems.runId, runId),
                  eq(runItems.nodeId, stepId),
                  eq(runItems.itemKey, itemKey),
                ),
              )
              .limit(1);
            if (itemRows[0] !== undefined) {
              derivedRows = [];
              derivedItems = [{ elementId: itemKey }];
            }
          }
        }
        if (!artifactItemsInclude(derivedItems, itemKey)) {
          return c.json(
            {
              error: `sample trial cannot run ${stepId}: upstream list ${sourceNodeId} for item ${itemKey} is unavailable`,
            },
            400,
          );
        }
        if (derivedRows !== undefined) {
          // Freeze the derived list through the existing frozen_lists plumbing so the durable
          // run function receives the exact upstream bytes on every replay.
          const sourceNode = graph.nodes.find((node) => node.id === sourceNodeId);
          const media =
            sourceNode?.nodeType === 'artifact' ? sourceNode.dataType.media : 'markdown';
          const baseRow = derivedRows.find((row) => row.itemKey === '') ?? derivedRows[0];
          const artifact: ArtifactEnvelope = {
            artifactId: `derived:${runId}:${sourceNodeId}`,
            runId,
            nodeId: sourceNodeId,
            attempt: 1,
            inputHash: `derived:${runId}:${sourceNodeId}`,
            type: (baseRow?.type as ArtifactEnvelope['type'] | undefined) ?? media,
            summary:
              baseRow?.summary ??
              derivedItems.find((item) => item.elementId === itemKey)?.title ??
              `${String(derivedItems.length)} items`,
            storageUri:
              baseRow?.storageUri ?? `artifact://derived/${runId}/${sourceNodeId}`,
            sizeBytes: baseRow?.sizeBytes ?? 0,
            ...(baseRow?.previewMeta == null
              ? {}
              : { previewMeta: baseRow.previewMeta as Record<string, unknown> }),
            items: derivedItems,
            origin: 'run',
          };
          const frozenListId = randomUUID();
          await deps.db.insert(frozenLists).values({
            id: frozenListId,
            workspaceId: deps.config.workspaceId,
            sourceRunId: runId,
            sourceNodeId,
            artifact,
            itemCount: derivedItems.length,
          });
          frozenRefs = { [sourceNodeId]: frozenListId };
        }
      }
    }

    const newRunId = randomUUID();
    // A single-step sample trial is a debugging preview, not a production checkpoint: the
    // target step's output must land as a terminal succeeded item instead of parking on its
    // requiresApproval gate (Issue #52 stage B UX R2 P1-B). Seed the existing per-run
    // auto-release row before the durable function starts so a replay reads the same marker.
    await deps.db.insert(runNodeAutoRelease).values({
      runId: newRunId,
      nodeId: stepId,
      enabled: true,
      updatedAt: new Date(),
    });
    // P2-5(a): derive image steps from the patched graph the snapshot will freeze so a legacy
    // run rebuilt from a null snapshot still carries the image slot for a generate_image step.
    const stepNeeds = await deriveRunModelStepNeeds(deps.config.skillsRoot, patchedGraph);
    await deps.durableRunner.runner.triggerRun({
      runId: newRunId,
      graphSnapshot: patchedGraph,
      blackboardSnapshot: runRow.blackboardSnapshot as WorkbenchState['blackboard'],
      startNodeIds: [stepId],
      scope: 'single',
      baseRunId: runId,
      trialScope: { mode: 'specific', itemKeys: [body.itemKey] },
      itemSeedKeys: [body.itemKey],
      ...(stepNeeds.imageStepIds.length === 0 ? {} : { imageStepIds: stepNeeds.imageStepIds }),
      ...(frozenRefs === undefined ? {} : { frozenLists: frozenRefs }),
    });
    return c.json({ runId: newRunId } satisfies SampleTrialResponse, 201);
  });

  /**
   * Per-item state for one node's progress matrix / review console (Issue #52 stage B).
   *
   * Reads `run_items` (latest attempt per itemKey) joined with the node's item artifacts and
   * event usage so the client gets state, attempt, duration, tokens, variant hash, error and
   * a preview pointer in one call. Approval actions themselves live in B3's routes.
   */
  api.get('/runs/:runId/nodes/:nodeId/items', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;

    const runId = c.req.param('runId');
    const nodeId = c.req.param('nodeId');
    const found = await deps.db
      .select()
      .from(runs)
      .where(and(eq(runs.id, runId), eq(runs.workspaceId, deps.config.workspaceId)))
      .limit(1);
    const runRow = found[0];
    if (runRow === undefined) return c.json({ error: 'not found' }, 404);
    const graph = runRow.graphSnapshot as GraphIR;
    const addressed = graph.nodes.find((node) => node.id === nodeId);
    if (addressed === undefined) return c.json({ error: 'unknown node' }, 404);
    let stepId = addressed.id;
    if (isArtifactNode(addressed)) {
      const producer = graph.edges.find(
        (edge) =>
          edge.target === addressed.id &&
          edge.direction === 'step_to_artifact' &&
          edge.kind === 'data',
      )?.source;
      if (producer !== undefined) stepId = producer;
    }
    const outputArtifactId = isArtifactNode(addressed)
      ? addressed.id
      : graph.edges.find(
          (edge) =>
            edge.source === stepId &&
            edge.direction === 'step_to_artifact' &&
            edge.kind === 'data',
        )?.target;
    const outputNode = graph.nodes.find((node) => node.id === outputArtifactId);
    const requiresApproval =
      outputNode !== undefined && isArtifactNode(outputNode) && outputNode.requiresApproval === true;
    const configAutoRelease =
      (graph.nodes.find((node) => node.id === stepId) as { config?: Record<string, unknown> } | undefined)
        ?.config?.['autoRelease'] === true;
    // The persisted per-node gate is the operator's explicit override (Issue #52 stage B, B3);
    // it applies to items the node produces after the toggle, across a replay.
    const autoReleaseRows = await deps.db
      .select()
      .from(runNodeAutoRelease)
      .where(and(eq(runNodeAutoRelease.runId, runId), eq(runNodeAutoRelease.nodeId, stepId)))
      .limit(1);
    const autoRelease =
      !requiresApproval || configAutoRelease || autoReleaseRows[0]?.enabled === true;

    const rows = await deps.db
      .select()
      .from(runItems)
      .where(and(eq(runItems.runId, runId), eq(runItems.nodeId, stepId)));
    const latest = new Map<string, (typeof rows)[number]>();
    for (const row of rows) {
      const previous = latest.get(row.itemKey);
      if (previous === undefined || row.attempt >= previous.attempt) latest.set(row.itemKey, row);
    }

    const artifactRows =
      outputArtifactId === undefined
        ? []
        : await deps.db
            .select()
            .from(artifactsTable)
            .where(
              and(
                eq(artifactsTable.runId, runId),
                eq(artifactsTable.nodeId, outputArtifactId),
              ),
            );
    const artifactsByItem = new Map<string, ArtifactEnvelope>();
    for (const row of artifactRows) {
      if (row.itemKey !== '') artifactsByItem.set(row.itemKey, toEnvelope(row));
    }
    // A cache-hit trial item writes no artifact row of its own: the interpreter records
    // `run_items.input_hash` pointing at the cached artifact (unique per workspace,inputHash).
    // Resolve those rows here so repeated trials still render their real 改后 preview instead
    // of the frontend's 「无预览」 failure (Issue #52 stage B UX R2 P1-A).
    const itemKeyByInputHash = new Map<string, string>();
    for (const row of latest.values()) {
      if (
        row.itemKey !== '' &&
        !artifactsByItem.has(row.itemKey) &&
        row.inputHash !== null &&
        row.inputHash !== ''
      ) {
        itemKeyByInputHash.set(row.inputHash, row.itemKey);
      }
    }
    const cachedByInputHash = new Map<string, ArtifactEnvelope>();
    if (itemKeyByInputHash.size > 0) {
      const cachedRows = await deps.db
        .select()
        .from(artifactsTable)
        .where(
          and(
            eq(artifactsTable.workspaceId, deps.config.workspaceId),
            inArray(artifactsTable.inputHash, [...itemKeyByInputHash.keys()]),
          ),
        );
      for (const row of cachedRows) {
        const envelope = toEnvelope(row);
        if (outputArtifactId !== undefined && envelope.nodeId !== outputArtifactId) continue;
        const expectedItemKey = itemKeyByInputHash.get(envelope.inputHash);
        if (expectedItemKey === undefined) continue;
        // Keep the strict item identity: a cached sibling must not preview this item.
        if (
          envelope.itemKey !== undefined &&
          envelope.itemKey !== '' &&
          envelope.itemKey !== expectedItemKey
        ) {
          continue;
        }
        cachedByInputHash.set(envelope.inputHash, envelope);
      }
    }
    const events = await deps.eventBus.replayAfterSeq(runId, 0);

    const items: RunNodeItemView[] = await Promise.all(
      [...latest.values()]
        .filter((row) => row.itemKey !== '')
        .sort((left, right) => left.itemKey.localeCompare(right.itemKey))
        .map(async (row) => {
          const artifact =
            artifactsByItem.get(row.itemKey) ??
            (row.inputHash === null || row.inputHash === ''
              ? undefined
              : cachedByInputHash.get(row.inputHash));
          const eventItemKeyOf = (event: (typeof events)[number]): string | undefined => {
            if (typeof event.itemKey === 'string' && event.itemKey !== '') return event.itemKey;
            const payloadKey = event.payload?.['itemKey'];
            return typeof payloadKey === 'string' && payloadKey !== '' ? payloadKey : undefined;
          };
          const itemEvents = events.filter((event) => eventItemKeyOf(event) === row.itemKey);
          // Derive browser-queue waiting state from the event log (Issue #158): the item state
          // enum stays closed, and replay works because the producer double-writes waitingAhead
          // into payload (event-bus replay drops the top-level copy). Match this node, item,
          // attempt and latest seq strictly, and never report waiting once the item/node ended.
          const terminalItemStates = new Set([
            'succeeded',
            'failed',
            'awaiting_approval',
            'approved',
            'rejected',
            'excluded',
            'aborted',
          ]);
          const runEnded =
            runRow.status === 'succeeded' ||
            runRow.status === 'failed' ||
            runRow.status === 'aborted';
          const eventMatchesItemAttempt = (event: (typeof events)[number]): boolean =>
            typeof event.attempt !== 'number' || event.attempt === row.attempt;
          const nodeEnded =
            runEnded ||
            events.some((event) => {
              if (!eventMatchesItemAttempt(event)) return false;
              const key = eventItemKeyOf(event);
              if (key !== undefined && key !== row.itemKey) return false;
              const eventKind = event.kind as string;
              if (
                event.nodeId === stepId &&
                (eventKind === 'node_failed' ||
                  eventKind === 'node_aborted' ||
                  eventKind === 'node_skipped')
              ) {
                return true;
              }
              return (
                outputArtifactId !== undefined &&
                event.nodeId === outputArtifactId &&
                eventKind === 'artifact_ready'
              );
            });
          let waitingForBrowser = false;
          let waitingAhead: number | undefined;
          if (!nodeEnded && !terminalItemStates.has(row.state)) {
            const queueEvents = events
              .filter((event) => {
                const eventKind = event.kind as string;
                if (
                  eventKind !== 'browser_queue_waiting' &&
                  eventKind !== 'browser_queue_acquired' &&
                  eventKind !== 'browser_queue_abandoned'
                ) {
                  return false;
                }
                if (event.nodeId !== stepId) return false;
                if (eventItemKeyOf(event) !== row.itemKey) return false;
                return eventMatchesItemAttempt(event);
              })
              .sort((left, right) => left.seq - right.seq);
            const last = queueEvents.at(-1);
            if (last !== undefined && (last.kind as string) === 'browser_queue_waiting') {
              waitingForBrowser = true;
              const payloadAhead = last.payload?.['waitingAhead'];
              const envelopeAhead = (last as { waitingAhead?: unknown }).waitingAhead;
              waitingAhead =
                typeof payloadAhead === 'number' && Number.isFinite(payloadAhead)
                  ? payloadAhead
                  : typeof envelopeAhead === 'number' && Number.isFinite(envelopeAhead)
                    ? envelopeAhead
                    : undefined;
            }
          }
          const usage = usageFromEvents(
            itemEvents,
            stepId,
            outputArtifactId === undefined ? [] : [outputArtifactId],
          );
          const preview = artifact === undefined ? undefined : await itemPreviewOf(deps, artifact);
          const title =
            artifact?.items?.[0]?.title ?? (artifact?.summary === '' ? undefined : artifact?.summary);
          return {
            itemKey: row.itemKey,
            elementId: row.itemKey,
            ...(title === undefined ? {} : { title }),
            state: row.state as RunItemState,
            attempt: row.attempt,
            ...(row.lineageId === null ? {} : { lineageId: row.lineageId }),
            ...(usage?.durationMs === undefined ? {} : { durationMs: usage.durationMs }),
            ...(usage === undefined
              ? {}
              : { tokens: usage.promptTokens + usage.completionTokens }),
            ...(row.variantHash === null ? {} : { variantHash: row.variantHash }),
            ...(row.error === null ? {} : { error: row.error }),
            ...(preview === undefined ? {} : { preview }),
            ...(artifact === undefined ? {} : { artifactId: artifact.artifactId }),
            ...(waitingForBrowser
              ? {
                  waitingForBrowser: true,
                  ...(waitingAhead === undefined ? {} : { waitingAhead }),
                }
              : {}),
          };
        }),
    );

    const plannedTotal = await resolvePlannedItemTotal(deps, {
      runId,
      runRow,
      graph,
      stepId,
      events,
    });

    return c.json({
      nodeId: stepId,
      autoRelease,
      items,
      ...(plannedTotal === undefined ? {} : { plannedTotal }),
    } satisfies NodeItemsResponse);
  });

  /**
   * Hot-inheritance status for one node of a live run (Issue #52 stage B, WP-B4).
   *
   * The step drawer's status line needs three facts and nothing else: the variant the queued
   * items of this run will inherit (or `null` when the run still runs its frozen snapshot),
   * how many evolution requests are parked in the absorb queue, and whether an evolution for
   * this node is executing right now. Workspace-scoped like every other run route, so a
   * guessed run id from another tenant answers 404.
   */
  api.get('/runs/:runId/nodes/:nodeId/evolution-status', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;

    const runId = c.req.param('runId');
    const requestedNodeId = c.req.param('nodeId');
    const found = await deps.db
      .select()
      .from(runs)
      .where(and(eq(runs.id, runId), eq(runs.workspaceId, deps.config.workspaceId)))
      .limit(1);
    const runRow = found[0];
    if (runRow === undefined) return c.json({ error: 'not found' }, 404);
    const graph = runRow.graphSnapshot as GraphIR;
    // Accept either the step or the artifact node it fills, like the item routes do: the
    // drawer addresses whichever card the operator opened.
    const addressed = graph.nodes.find((node) => node.id === requestedNodeId);
    if (addressed === undefined) return c.json({ error: 'unknown node' }, 404);
    const nodeId = isArtifactNode(addressed)
      ? (graph.edges.find(
          (edge) =>
            edge.target === addressed.id &&
            edge.direction === 'step_to_artifact' &&
            edge.kind === 'data',
        )?.source ?? addressed.id)
      : addressed.id;

    const override = await loadRunNodeVariantOverride(deps.db, runId, nodeId);
    const pendingAbsorbCount = await countPendingAbsorbEntries(deps.db, runId, nodeId);
    const running = await evolutionClaimHeld(deps.db, runId, nodeId);
    return c.json({
      runId,
      nodeId,
      applied:
        override === null
          ? null
          : {
              proposalId: override.proposalId,
              variantHash: override.variantHash,
              appliedRevision: override.appliedRevision,
              appliedAt: override.appliedAt.toISOString(),
            },
      pendingAbsorbCount,
      running,
    } satisfies RunNodeEvolutionStatusResponse);
  });

  // ---------------------------------------------------------------------------------------
  // Per-item review protocol (Issue #52 stage B, WP-B3).
  //
  // The four routes below are the server half of the full-screen batch review console: a
  // per-item checkpoint decision, a bulk adopt/exclude, a persisted auto-release toggle, and
  // a one-click retry of a node's failed items. Every one is workspace-scoped (a guessed run
  // id from another tenant answers 404, matching `runInWorkspace`), and each releases exactly
  // the addressed item — the interpreter schedules that item's downstream on its own.
  // ---------------------------------------------------------------------------------------

  /** Resolve a canvas node id (step or its produced artifact) to both ids. */
  const resolveStepArtifactIds = (
    graph: GraphIR,
    nodeId: string,
  ): { stepId: string; outputArtifactId?: string } | undefined => {
    const addressed = graph.nodes.find((node) => node.id === nodeId);
    if (addressed === undefined) return undefined;
    let stepId = addressed.id;
    if (isArtifactNode(addressed)) {
      const producer = graph.edges.find(
        (edge) =>
          edge.target === addressed.id &&
          edge.direction === 'step_to_artifact' &&
          edge.kind === 'data',
      )?.source;
      if (producer !== undefined) stepId = producer;
    }
    const outputArtifactId = isArtifactNode(addressed)
      ? addressed.id
      : graph.edges.find(
          (edge) =>
            edge.source === stepId &&
            edge.direction === 'step_to_artifact' &&
            edge.kind === 'data',
        )?.target;
    return { stepId, outputArtifactId };
  };

  /**
   * Write the single `manual` row for one item (adjust), scoped to its itemKey.
   *
   * Mirrors the whole-artifact save path: the AI row is the cache entry and is never touched,
   * so this replaces any previous manual row for the same item and carries an
   * `items: [{ elementId }]` so the fan-in aggregate can still read the edited element.
   *
   * The edited body is written to the object store under its own key (Issue #52 stage B review
   * P0-2). Every downstream tier — `fast`, `builtin_transform` and the agentic sandbox — reads
   * the body from `artifact.storageUri`, so reusing the AI row's URI made an operator's edit
   * visible on the card while the next step consumed the unedited AI original.
   */
  const writeManualItemArtifact = async (params: {
    runId: string;
    outputArtifactId: string;
    itemKey: string;
    attempt: number;
    editedContent: string;
  }): Promise<ArtifactEnvelope> => {
    const rows = await deps.db
      .select()
      .from(artifactsTable)
      .where(
        and(
          eq(artifactsTable.runId, params.runId),
          eq(artifactsTable.nodeId, params.outputArtifactId),
          eq(artifactsTable.itemKey, params.itemKey),
        ),
      );
    const ai = rows.find((row) => row.origin !== 'manual' && row.origin !== 'human_relay');
    const manualId = randomUUID();
    const inputHash = manualInputHash(ai?.id ?? `${params.outputArtifactId}#${params.itemKey}`, 1);
    const type = (ai?.type as ArtifactEnvelope['type'] | undefined) ?? 'text';
    // `adjust` carries free text, so a step that normally produces an image keeps its row type
    // but the bytes are stored as plain text; anything text-shaped keeps its own media kind so
    // a JSON consumer still sees `application/json`.
    const textLike = type === 'text' || type === 'markdown' || type === 'json';
    const storageType: ArtifactEnvelope['type'] = textLike ? type : 'text';
    const summary = params.editedContent;
    const items = [{ elementId: params.itemKey, title: summary, inline: params.editedContent }];
    const encoder = new TextEncoder();
    const editedBytes = encoder.encode(params.editedContent);
    const storageKey = `runs/${params.runId}/${params.outputArtifactId}-manual-${params.itemKey}-${String(
      ai?.attempt ?? params.attempt,
    )}.${MEDIA_EXTENSIONS[storageType]}`;
    const storageUri = await deps.storage.putObject(
      storageKey,
      editedBytes.buffer.slice(
        editedBytes.byteOffset,
        editedBytes.byteOffset + editedBytes.byteLength,
      ) as ArrayBuffer,
      MEDIA_MIME_TYPES[storageType],
    );
    const persisted = {
      id: manualId,
      workspaceId: deps.config.workspaceId,
      runId: params.runId,
      nodeId: params.outputArtifactId,
      attempt: ai?.attempt ?? params.attempt,
      inputHash,
      type,
      summary,
      storageUri,
      sizeBytes: editedBytes.byteLength,
      origin: 'manual',
      itemKey: params.itemKey,
      items,
      previewMeta: { text: params.editedContent },
    };
    // Replace after the bytes are durable: a failed upload must not destroy the previous manual
    // version and leave the item with no edit at all.
    await deps.db
      .delete(artifactsTable)
      .where(
        and(
          eq(artifactsTable.runId, params.runId),
          eq(artifactsTable.nodeId, params.outputArtifactId),
          eq(artifactsTable.itemKey, params.itemKey),
          eq(artifactsTable.origin, 'manual'),
        ),
      );
    await deps.db.insert(artifactsTable).values(persisted);
    return {
      artifactId: manualId,
      runId: params.runId,
      nodeId: params.outputArtifactId,
      attempt: persisted.attempt,
      inputHash,
      type,
      summary,
      storageUri,
      sizeBytes: persisted.sizeBytes,
      origin: 'manual',
      itemKey: params.itemKey,
      items,
      previewMeta: persisted.previewMeta,
    };
  };

  /** Latest persisted item row per itemKey for a step. */
  const latestItemRows = async (runId: string, stepId: string) => {
    const rows = await deps.db
      .select()
      .from(runItems)
      .where(and(eq(runItems.runId, runId), eq(runItems.nodeId, stepId)));
    const latest = new Map<string, (typeof rows)[number]>();
    for (const row of rows) {
      if (row.itemKey === '') continue;
      const previous = latest.get(row.itemKey);
      if (previous === undefined || row.attempt >= previous.attempt) latest.set(row.itemKey, row);
    }
    return latest;
  };

  /**
   * Move one item's persisted state, but only while it is still `awaiting_approval`.
   *
   * The compare-and-set is the conflict guard (Issue #52 stage B review P1-4): a second
   * submission for the same item — including one carrying a different action — must not
   * overwrite the state the first decision left behind and split the row from the `approvals`
   * decision the durable layer already holds. Returns false when nothing moved, which is the
   * caller's signal that the item was already decided.
   */
  const markItemState = async (
    runId: string,
    stepId: string,
    itemKey: string,
    attempt: number,
    state: RunItemState,
  ): Promise<boolean> => {
    const updated = await deps.db
      .update(runItems)
      .set({ state, updatedAt: new Date() })
      .where(
        and(
          eq(runItems.runId, runId),
          eq(runItems.nodeId, stepId),
          eq(runItems.itemKey, itemKey),
          eq(runItems.attempt, attempt),
          eq(runItems.state, 'awaiting_approval'),
        ),
      )
      .returning({ itemKey: runItems.itemKey });
    return updated.length > 0;
  };

  /** Whether this item's attempt already carries a decision in `approvals`. */
  const itemAlreadyDecided = async (
    runId: string,
    outputArtifactId: string,
    itemKey: string,
    attempt: number,
  ): Promise<boolean> => {
    const rows = await deps.db
      .select({ decision: approvals.decision })
      .from(approvals)
      .where(
        and(
          eq(approvals.runId, runId),
          eq(approvals.nodeId, outputArtifactId),
          eq(approvals.itemKey, itemKey),
          eq(approvals.attempt, attempt),
        ),
      )
      .limit(1);
    return rows[0] !== undefined;
  };

  /**
   * Decide one item's checkpoint: adopt / adjust / reject / exclude.
   *
   * adopt and adjust release the item downstream (adjust first persists the edited content as
   * the item's manual version, which `run-function` reads back onto the decision); reject
   * re-runs only this item with the correction; exclude drops it from downstream and the
   * fan-in. The durable signal carries the itemKey so it wakes exactly this item's wait.
   */
  api.post('/runs/:runId/nodes/:nodeId/items/:itemKey/approval', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;
    if (!(await runInWorkspace(c.req.param('runId')))) {
      return c.json({ error: 'not found' }, 404);
    }

    const runId = c.req.param('runId');
    const itemKey = c.req.param('itemKey');
    if (itemKey === '') return c.json({ error: 'itemKey required' }, 400);
    const body = (await c.req.json().catch(() => ({}))) as ItemApprovalRequest;
    if (!['adopt', 'adjust', 'reject', 'exclude'].includes(body.action)) {
      return c.json({ error: 'action must be adopt, adjust, reject or exclude' }, 400);
    }

    const found = await deps.db
      .select()
      .from(runs)
      .where(and(eq(runs.id, runId), eq(runs.workspaceId, deps.config.workspaceId)))
      .limit(1);
    const runRow = found[0];
    if (runRow === undefined) return c.json({ error: 'not found' }, 404);
    const graph = runRow.graphSnapshot as GraphIR;
    const resolved = resolveStepArtifactIds(graph, c.req.param('nodeId'));
    if (resolved === undefined) return c.json({ error: 'unknown node' }, 404);
    if (resolved.outputArtifactId === undefined) {
      return c.json({ error: 'node produces no artifact' }, 400);
    }

    const latest = await latestItemRows(runId, resolved.stepId);
    const row = latest.get(itemKey);
    if (row === undefined) return c.json({ error: 'unknown item' }, 404);
    // A decision is only meaningful while the item is parked on its checkpoint. Without this
    // precondition an already approved/rejected/excluded item accepted a second, contradictory
    // action and rewrote its state while the durable layer kept the first decision (P1-4).
    if (row.state !== 'awaiting_approval') {
      return c.json({ error: 'item is not awaiting approval' }, 409);
    }
    if (await itemAlreadyDecided(runId, resolved.outputArtifactId, itemKey, row.attempt)) {
      return c.json({ error: 'item already decided' }, 409);
    }
    const attempt = row.attempt;

    const decisionBase = {
      actorId: guard.identity.actorId,
      idempotencyKey: randomUUID(),
    } as const;
    let decision: ApprovalPayload;
    let nextState: RunItemState;
    if (body.action === 'reject') {
      decision = {
        decision: 'reject',
        ...(typeof body.instruction === 'string' && body.instruction.trim() !== ''
          ? { revisionInstruction: body.instruction.trim() }
          : {}),
        ...decisionBase,
      };
      nextState = 'rejected';
    } else if (body.action === 'exclude') {
      decision = { decision: 'exclude', ...decisionBase };
      nextState = 'excluded';
    } else {
      if (body.action === 'adjust') {
        await writeManualItemArtifact({
          runId,
          outputArtifactId: resolved.outputArtifactId,
          itemKey,
          attempt,
          editedContent:
            typeof body.editedContent === 'string' ? body.editedContent : '',
        });
      }
      decision = { decision: 'approve', ...decisionBase };
      nextState = 'approved';
    }

    await deps.durableRunner.runner.sendHumanSignal(
      runId,
      resolved.outputArtifactId,
      attempt,
      decision,
      itemKey,
    );
    // A rejection is driven entirely by the durable layer: it records the item as `rejected`
    // and immediately re-runs it as attempt+1 (Issue #52 stage B review P0-1). Writing
    // `rejected` here would be read back by the replay guard before that re-run and the retry
    // would never happen — the item would simply be aggregated as a failure.
    if (body.action !== 'reject') {
      const applied = await markItemState(runId, resolved.stepId, itemKey, attempt, nextState);
      if (!applied) return c.json({ error: 'item is not awaiting approval' }, 409);
    }
    return c.json({ ok: true });
  });

  /**
   * Bulk adopt or exclude. `itemKeys` absent means every item currently awaiting approval on
   * the node; an explicit list is used as given (already-filtered by the console's selection).
   */
  api.post('/runs/:runId/nodes/:nodeId/items/batch-approval', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;
    if (!(await runInWorkspace(c.req.param('runId')))) {
      return c.json({ error: 'not found' }, 404);
    }
    const runId = c.req.param('runId');
    const body = (await c.req.json().catch(() => ({}))) as BatchItemApprovalRequest;
    if (body.action !== 'adopt' && body.action !== 'exclude') {
      return c.json({ error: 'action must be adopt or exclude' }, 400);
    }

    const found = await deps.db
      .select()
      .from(runs)
      .where(and(eq(runs.id, runId), eq(runs.workspaceId, deps.config.workspaceId)))
      .limit(1);
    const runRow = found[0];
    if (runRow === undefined) return c.json({ error: 'not found' }, 404);
    const graph = runRow.graphSnapshot as GraphIR;
    const resolved = resolveStepArtifactIds(graph, c.req.param('nodeId'));
    if (resolved === undefined) return c.json({ error: 'unknown node' }, 404);
    if (resolved.outputArtifactId === undefined) {
      return c.json({ error: 'node produces no artifact' }, 400);
    }

    const latest = await latestItemRows(runId, resolved.stepId);
    const requested =
      Array.isArray(body.itemKeys) && body.itemKeys.length > 0 ? new Set(body.itemKeys) : undefined;
    let count = 0;
    for (const [key, row] of latest) {
      // An explicit list is still validated (P1-4): a bulk adopt must not release an item that
      // is running, failed or already decided just because the console listed it.
      if (requested !== undefined && !requested.has(key)) continue;
      if (row.state !== 'awaiting_approval') continue;
      if (
        await itemAlreadyDecided(runId, resolved.outputArtifactId, key, row.attempt)
      ) {
        continue;
      }
      const decision: ApprovalPayload = {
        decision: body.action === 'adopt' ? 'approve' : 'exclude',
        actorId: guard.identity.actorId,
        idempotencyKey: randomUUID(),
      };
      await deps.durableRunner.runner.sendHumanSignal(
        runId,
        resolved.outputArtifactId,
        row.attempt,
        decision,
        key,
      );
      const applied = await markItemState(
        runId,
        resolved.stepId,
        key,
        row.attempt,
        body.action === 'adopt' ? 'approved' : 'excluded',
      );
      if (applied) count += 1;
    }
    return c.json({ ok: true, count });
  });

  /** Persist the per-node auto-release gate; items this node produces afterwards skip review. */
  api.put('/runs/:runId/nodes/:nodeId/auto-release', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;
    if (!(await runInWorkspace(c.req.param('runId')))) {
      return c.json({ error: 'not found' }, 404);
    }
    const runId = c.req.param('runId');
    const body = (await c.req.json().catch(() => ({}))) as { enabled?: unknown };
    if (typeof body.enabled !== 'boolean') {
      return c.json({ error: 'enabled must be a boolean' }, 400);
    }
    const found = await deps.db
      .select()
      .from(runs)
      .where(and(eq(runs.id, runId), eq(runs.workspaceId, deps.config.workspaceId)))
      .limit(1);
    const runRow = found[0];
    if (runRow === undefined) return c.json({ error: 'not found' }, 404);
    const graph = runRow.graphSnapshot as GraphIR;
    const resolved = resolveStepArtifactIds(graph, c.req.param('nodeId'));
    if (resolved === undefined) return c.json({ error: 'unknown node' }, 404);

    await deps.db
      .insert(runNodeAutoRelease)
      .values({ runId, nodeId: resolved.stepId, enabled: body.enabled, updatedAt: new Date() })
      .onConflictDoUpdate({
        target: [runNodeAutoRelease.runId, runNodeAutoRelease.nodeId],
        set: { enabled: body.enabled, updatedAt: new Date() },
      });
    return c.json({ ok: true, enabled: body.enabled });
  });

  /**
   * Retry only a node's failed items as a fresh child run.
   *
   * Reuses the stage-B seed plumbing: the child run continues `baseRunId`, so the successful
   * items are served from cache and only `itemSeedKeys` execute fresh. `itemKeys` absent means
   * every failed/rejected/aborted item of the node.
   */
  api.post('/runs/:runId/nodes/:nodeId/items/retry-failed', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;
    if (!(await runInWorkspace(c.req.param('runId')))) {
      return c.json({ error: 'not found' }, 404);
    }
    const runId = c.req.param('runId');
    const body = (await c.req.json().catch(() => ({}))) as { itemKeys?: unknown };

    const found = await deps.db
      .select()
      .from(runs)
      .where(and(eq(runs.id, runId), eq(runs.workspaceId, deps.config.workspaceId)))
      .limit(1);
    const runRow = found[0];
    if (runRow === undefined) return c.json({ error: 'not found' }, 404);
    const graph = runRow.graphSnapshot as GraphIR;
    const resolved = resolveStepArtifactIds(graph, c.req.param('nodeId'));
    if (resolved === undefined) return c.json({ error: 'unknown node' }, 404);

    const latest = await latestItemRows(runId, resolved.stepId);
    const failedStates = new Set<RunItemState>(['failed', 'rejected', 'aborted']);
    const requested =
      Array.isArray(body.itemKeys) && body.itemKeys.length > 0
        ? new Set(body.itemKeys.filter((key): key is string => typeof key === 'string'))
        : undefined;
    const itemKeys: string[] = [];
    for (const [key, row] of latest) {
      if (requested !== undefined) {
        if (requested.has(key)) itemKeys.push(key);
      } else if (failedStates.has(row.state as RunItemState)) {
        itemKeys.push(key);
      }
    }
    if (itemKeys.length === 0) return c.json({ error: 'no failed items' }, 400);

    const nextRunId = randomUUID();
    // The child run continues the same experiment (Issue #52 stage B review P1-3): dropping the
    // trial scope made the retry aggregate against the full list and fail for the items the
    // trial never ran, and dropping the frozen lists re-read upstream from the live draft
    // instead of the bytes this run was judged against.
    const trialScope = (runRow.trialScope ?? undefined) as TrialScope | undefined;
    const frozenLists = (runRow.frozenLists ?? undefined) as Record<string, string> | undefined;
    // P2-5(a): the retried child continues a pre-0022 run with no snapshot, so pass the derived
    // image steps for the fresh rebuild just like the primary trigger.
    const stepNeeds = await deriveRunModelStepNeeds(deps.config.skillsRoot, graph);
    await deps.durableRunner.runner.triggerRun({
      runId: nextRunId,
      graphSnapshot: graph,
      blackboardSnapshot: runRow.blackboardSnapshot as WorkbenchState['blackboard'],
      startNodeIds: [resolved.stepId],
      scope: 'downstream',
      baseRunId: runId,
      itemSeedKeys: itemKeys,
      ...(stepNeeds.imageStepIds.length === 0 ? {} : { imageStepIds: stepNeeds.imageStepIds }),
      ...(trialScope === undefined ? {} : { trialScope }),
      ...(frozenLists === undefined || Object.keys(frozenLists).length === 0
        ? {}
        : { frozenLists }),
    });
    return c.json({ runId: nextRunId, itemKeys } satisfies RetryFailedItemsResponse, 201);
  });


  /**
   * Skip a failed step and continue its downstream from an operator-supplied artifact.
   *
   * The step that would produce `targetArtifactNodeId` deliberately does not run: the
   * operator is supplying the bytes it should have produced, so re-executing it would
   * overwrite the substitute and pay for the work the relay exists to avoid. The relay row is
   * written as `origin: 'human_relay'` on a *new* run seeded at that producer step; the
   * interpreter sees the seeded relay artifact, emits a `relayed` skip instead of executing,
   * and lets the downstream subtree consume it.
   *
   * Two details are load-bearing:
   *  - the target artifact node does NOT need a failed artifact row to exist yet. A step that
   *    failed before it recorded anything has no row, and requiring one would make relay
   *    unreachable exactly when it is needed most.
   *  - `nodeId` may be the failed *step* id (what the canvas actually sends), so it is resolved
   *    to that step's produced artifact node; a multi-output step must name the artifact via
   *    `artifactNodeId`.
   *  - the write and the trigger are sequenced without a transaction: insert the relay row
   *    first so the run, once it starts, already reads it; if the trigger throws, compensate
   *    by deleting the row just written. A relay row on a run that never started is an orphan.
   */
  api.post('/runs/:runId/nodes/:nodeId/relay', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;

    const runId = c.req.param('runId');
    const nodeId = c.req.param('nodeId');

    const found = await deps.db
      .select()
      .from(runs)
      .where(and(eq(runs.id, runId), eq(runs.workspaceId, deps.config.workspaceId)))
      .limit(1);
    const row = found[0];
    if (row === undefined) return c.json({ error: 'not found' }, 404);

    // Defence in depth: the query is workspace-scoped above, but a supplied id from another
    // workspace must read as "not found" even against a DB layer that does not filter.
    if (row.workspaceId !== deps.config.workspaceId) {
      return c.json({ error: 'not found' }, 404);
    }

    const body = (await c.req.json().catch(() => ({}))) as Partial<RelayStepRequest>;
    if (
      typeof body.storageUri !== 'string' ||
      typeof body.summary !== 'string' ||
      typeof body.sizeBytes !== 'number' ||
      body.type === undefined
    ) {
      return c.json({ error: 'storageUri, type, summary and sizeBytes are required' }, 400);
    }

    // The relay only accepts a file the operator uploaded through our own upload channel:
    // the key is always minted under `uploads/<workspace>/`, so any other `sl://local/...`
    // key (a crafted path, another run's artifact, another workspace's object) is rejected
    // rather than trusted.
    const uploadPrefix = `sl://local/uploads/${deps.config.workspaceId}/`;
    if (!body.storageUri.startsWith(uploadPrefix)) {
      return c.json({ error: 'storageUri must be an uploaded file for this workspace' }, 400);
    }
    // The same ceiling the upload channel enforces, and a positive finite byte count: a
    // relay replaces one artifact, not a bulk import.
    if (
      !Number.isFinite(body.sizeBytes) ||
      body.sizeBytes <= 0 ||
      body.sizeBytes > 64 * 1024 * 1024
    ) {
      return c.json({ error: 'sizeBytes must be between 1 and 67108864' }, 400);
    }
    // The media kind is a closed set the canvas and the download path both branch on; an
    // unknown string would become an artifact nothing can render.
    if (!Object.prototype.hasOwnProperty.call(MEDIA_MIME_TYPES, body.type)) {
      return c.json({ error: 'type must be a known media kind' }, 400);
    }

    const graph = row.graphSnapshot as GraphIR;

    // Resolve which produced artifact node the relay replaces, and the step it stands in for.
    // The canvas addresses a failed node by the id of whatever failed, which for a failed step
    // is the *step* id, not its output artifact. So a step id has to be mapped to the artifact
    // node it produces; only then can the interpreter's `human_relay` skip land on the right
    // node. Three cases, in order:
    //   (1) `artifactNodeId` is explicit — use it (a multi-output step must pass this).
    //   (2) `nodeId` is itself a produced artifact node — use it.
    //   (3) `nodeId` is a step — use its single `step_to_artifact` output.
    let targetArtifactNodeId: string;
    let producerStepId: string;
    if (body.artifactNodeId !== undefined) {
      const node = graph.nodes.find((candidate) => candidate.id === body.artifactNodeId);
      const inEdge = graph.edges.find(
        (edge) =>
          edge.direction === 'step_to_artifact' && edge.target === body.artifactNodeId,
      );
      if (node === undefined || !isArtifactNode(node) || inEdge === undefined) {
        return c.json({ error: 'artifactNodeId is not a produced artifact node' }, 400);
      }
      // The explicit artifact node must belong to the node the URL addressed: either the URL
      // names the artifact itself, or it names the step that produces it. Without this the
      // route would silently relay an unrelated step whenever the two disagree (P0-3).
      if (nodeId !== body.artifactNodeId && inEdge.source !== nodeId) {
        return c.json({ error: 'artifactNodeId does not belong to the addressed node' }, 400);
      }
      targetArtifactNodeId = body.artifactNodeId;
      producerStepId = inEdge.source;
    } else {
      const addressed = graph.nodes.find((candidate) => candidate.id === nodeId);
      if (addressed === undefined) return c.json({ error: 'unknown node' }, 400);
      const producingEdge = graph.edges.find(
        (edge) => edge.direction === 'step_to_artifact' && edge.target === nodeId,
      );
      if (isArtifactNode(addressed)) {
        // An artifact addressed directly: its producing in-edge names the step to skip. A
        // node with no such edge is an entry, which has nothing to relay.
        if (producingEdge === undefined) {
          return c.json({ error: 'target artifact has no producing step' }, 400);
        }
        targetArtifactNodeId = nodeId;
        producerStepId = producingEdge.source;
      } else {
        // A step addressed by its own id: its out-edges name the artifact(s) it produces.
        const outputs = graph.edges.filter(
          (edge) => edge.direction === 'step_to_artifact' && edge.source === nodeId,
        );
        if (outputs.length === 0) {
          return c.json({ error: 'step produces no artifact to relay' }, 400);
        }
        if (outputs.length > 1) {
          return c.json(
            {
              error:
                'multi-output step requires explicit artifactNodeId（多产出步骤需显式指定 artifactNodeId）',
            },
            400,
          );
        }
        targetArtifactNodeId = outputs[0]!.target;
        producerStepId = nodeId;
      }
    }

    // A relay only stands in for a step that is actually in a failed state. Relaying a step
    // that already succeeded would silently replace a good output; relaying one that is still
    // running races the container about to write that very artifact, and one parked on an
    // approval is waiting for a decision rather than a substitute. `queued`/`skipped` have
    // produced nothing to replace either, so this is a whitelist: only `failed` or `aborted`
    // may be relayed. The state is read from the event log via the run view, never from the
    // artifact table: a step can fail before it records any row, and requiring one would make
    // relay unreachable exactly when it is needed most (ruling 8).
    const view = await buildRunView(deps, runId);
    const targetState =
      view?.nodes.find((entry) => entry.nodeId === producerStepId)?.state ??
      view?.nodes.find((entry) => entry.nodeId === targetArtifactNodeId)?.state;
    if (targetState !== 'failed' && targetState !== 'aborted') {
      return c.json({ error: '只能对失败的步骤发起接力' }, 400);
    }

    const newRunId = randomUUID();
    const relayArtifactId = randomUUID();
    const inputHash = relayInputHash(targetArtifactNodeId, newRunId);
    const relayEnvelope: ArtifactEnvelope = {
      artifactId: relayArtifactId,
      runId: newRunId,
      nodeId: targetArtifactNodeId,
      attempt: 1,
      inputHash,
      type: body.type,
      summary: body.summary,
      storageUri: body.storageUri,
      sizeBytes: body.sizeBytes,
      origin: 'human_relay',
    };

    // The row is keyed by a private `relay:<run>:<node>:1` hash, so it can never collide
    // with a real cache key; `onConflictDoNothing` turns a replayed insert of the same row
    // into a no-op instead of a unique-index error.
    await deps.db
      .insert(artifactsTable)
      .values({
        id: relayArtifactId,
        workspaceId: deps.config.workspaceId,
        runId: newRunId,
        nodeId: targetArtifactNodeId,
        attempt: 1,
        inputHash,
        type: body.type,
        summary: body.summary,
        storageUri: body.storageUri,
        sizeBytes: body.sizeBytes,
        origin: 'human_relay',
      })
      .onConflictDoNothing();

    try {
      // P2-5(a): a relay child of a pre-0022 run has no snapshot to inherit, so derive the image
      // steps for the fresh rebuild. Declared inside the try so a skills-read failure surfaces
      // through the same compensation path as a trigger failure.
      const stepNeeds = await deriveRunModelStepNeeds(deps.config.skillsRoot, graph);
      await deps.durableRunner.runner.triggerRun({
        runId: newRunId,
        graphSnapshot: graph,
        blackboardSnapshot: row.blackboardSnapshot as WorkbenchState['blackboard'],
        startNodeIds: [producerStepId],
        scope: 'downstream',
        baseRunId: runId,
        humanRelay: { nodeId: targetArtifactNodeId, artifact: relayEnvelope },
        ...(stepNeeds.imageStepIds.length === 0 ? {} : { imageStepIds: stepNeeds.imageStepIds }),
      });
    } catch (error) {
      // Compensate: the relay row was attached to a run that was never triggered.
      try {
        await deps.db
          .delete(artifactsTable)
          .where(
            and(
              eq(artifactsTable.runId, newRunId),
              eq(artifactsTable.nodeId, targetArtifactNodeId),
              eq(artifactsTable.origin, 'human_relay'),
            ),
          );
      } catch {
        // Best effort; the trigger error is what the caller needs to see.
      }
      // `triggerRun` inserts a `queued` run row before it sends the Inngest event. If the
      // send is what failed, that row is an orphan: a run in the history that never started.
      // Delete it only while it is still `queued`, so a run that somehow did start is never
      // removed out from under it.
      try {
        await deps.db
          .delete(runs)
          .where(and(eq(runs.id, newRunId), eq(runs.status, 'queued')));
      } catch {
        // Best effort; the trigger error is what the caller needs to see.
      }
      const message = error instanceof Error ? error.message : 'failed to trigger run';
      return c.json({ error: message }, 500);
    }

    return c.json({ runId: newRunId, status: 'queued' } satisfies RelayStepResponse, 201);
  });

  /**
   * Hard abort of one node's live container.
   *
   * Separate from `steer`: steering keeps the job and nudges it, aborting kills the work
   * and lets the run re-enter the node. The two are different operator intents and must
   * not be reachable only by a `mode` string a caller can mistype.
   */
  /**
   * Stop a run entirely. The canvas's global stop calls this, not the per-node one.
   *
   * Three things have to happen and none of them can be left to `cancelOn` alone: the
   * orchestration must be cancelled, the stored status must become `aborted` so `deriveRunStatus`
   * stops recomputing it from node states, and any live sandbox container must be killed so
   * a stopped run leaves nothing consuming resources. `cancelOn` only does the first — it
   * halts the function without running any handler of its own.
   */
  api.post('/runs/:runId/abort', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;

    const runId = c.req.param('runId');
    const result = await abortRunById(deps, runId);
    if (result === null) return c.json({ error: 'not found' }, 404);
    return c.json(result);
  });

  api.post('/runs/:runId/nodes/:nodeId/abort', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;

    const runId = c.req.param('runId');
    const nodeId = c.req.param('nodeId');
    const abortBody = (await c.req.json().catch(() => ({}))) as { itemKey?: unknown };
    const rawItemKey =
      typeof abortBody.itemKey === 'string' && abortBody.itemKey !== ''
        ? abortBody.itemKey
        : c.req.query('itemKey');
    const itemKey =
      rawItemKey !== undefined && rawItemKey !== '' ? rawItemKey : undefined;

    // A missing run is a 404, not a 409: "there is no such run" and "this node is not
    // running" are different answers, and only the second one is worth retrying.
    const runRows = await deps.db
      .select()
      .from(runs)
      .where(and(eq(runs.id, runId), eq(runs.workspaceId, deps.config.workspaceId)))
      .limit(1);
    const runRow = runRows[0];
    if (runRow === undefined) return c.json({ error: 'not found' }, 404);

    // Aborting is idempotent while a run is live, but a finished run is a record.
    if (['succeeded', 'failed', 'aborted'].includes(runRow.status)) {
      return c.json({ ok: true });
    }

    const priorEvents = await deps.eventBus.replayAfterSeq(runId, 0);
    const graph = (runRow.graphSnapshot ?? undefined) as GraphIR | undefined;
    const activeRows = await deps.db
      .select()
      .from(activeJobs)
      .where(eq(activeJobs.runId, runId));
    /**
     * Every live row of the addressed node, not just the first one (Issue #52 stage B review
     * P1-5). An element step runs one container per item, so `find` used to finalize a single
     * item and leave every sibling container running with its `active_jobs` row behind.
     */
    const activeMatches = activeRows.filter(
      (row) =>
        row.nodeId === nodeId && (itemKey === undefined || row.itemKey === itemKey),
    );
    const attemptFromEvents = (key: string | undefined): number => {
      const events = priorEvents.filter(
        (event) =>
          event.nodeId === nodeId &&
          (key === undefined || event.itemKey === key || event.payload?.['itemKey'] === key),
      );
      return events.reduce((max, event) => Math.max(max, event.attempt), 0) || 1;
    };
    /** One abort target per live item; a node with no live row still closes the log's attempt. */
    const abortTargets: Array<{
      itemKey: string | undefined;
      attempt: number;
      jobId: string | undefined;
      startedAtMs: number | undefined;
    }> = activeMatches.map((row) => ({
      itemKey: row.itemKey === '' ? undefined : row.itemKey,
      attempt: row.attempt,
      jobId: row.jobId,
      startedAtMs: row.updatedAt instanceof Date ? row.updatedAt.getTime() : undefined,
    }));
    if (abortTargets.length === 0) {
      abortTargets.push({
        itemKey,
        attempt: attemptFromEvents(itemKey),
        jobId: undefined,
        startedAtMs: undefined,
      });
    } else {
      const wholeStepRow = abortTargets.length === 1 ? abortTargets[0] : undefined;
      // A whole-step row's own attempt is a dispatch-time value; the event log is what the
      // abort's terminal events are matched on, so prefer it when the two disagree.
      if (wholeStepRow !== undefined && wholeStepRow.itemKey === undefined) {
        wholeStepRow.attempt = attemptFromEvents(undefined);
      }
    }
    const producedIds = producedArtifactIds(graph, nodeId);

    const otherLiveJobs = activeRows.filter(
      (row) =>
        !(row.nodeId === nodeId && (itemKey === undefined || row.itemKey === itemKey)),
    );
    const inFlight = inFlightNodesFromEvents(priorEvents, graph);
    const otherInFlight = [...inFlight].filter(
      (candidate) =>
        candidate !== nodeId &&
        !nodeReachedTerminal(priorEvents, candidate, producedArtifactIds(graph, candidate)),
    );
    const hasOtherLiveNodes = otherLiveJobs.length > 0 || otherInFlight.length > 0;

    // Single-node abort only stops this node. With sibling nodes still live, flipping
    // `runs.status` to `aborted` or sending the run-level cancel event would orphan their
    // containers and lock the run terminal so they could never be stopped afterwards
    // (Issue #25 P0 #2). Only when this was the last live node does it collapse into a
    // run-level stop. A single-item abort never stops the whole run.
    if (itemKey === undefined && !hasOtherLiveNodes) {
      const claimed = await claimRunAborted(deps, runId);
      if (!claimed) return c.json({ ok: true });
    }

    for (const target of abortTargets) {
      // A step that already reached a terminal state — including `artifact_ready` emitted on
      // the artifact node named by its `step_to_artifact` edge — must never be overwritten
      // with `node_aborted` (Issue #25 P0 #2). Per-item abort checks only that item's events.
      if (
        itemKey === undefined &&
        target.itemKey === undefined &&
        nodeReachedTerminal(priorEvents, nodeId, producedIds, target.attempt)
      ) {
        continue;
      }
      await finalizeAbortedNode(deps, {
        runId,
        nodeId,
        attempt: target.attempt,
        ...(target.itemKey === undefined ? {} : { itemKey: target.itemKey }),
        reason: 'operator_aborted',
        error: 'operator aborted',
        releaseReason: 'node_aborted',
        ...(target.jobId === undefined ? {} : { jobId: target.jobId }),
        priorEvents,
        producedIds,
        ...(target.startedAtMs === undefined ? {} : { startedAtMs: target.startedAtMs }),
      });
    }

    if (itemKey === undefined && !hasOtherLiveNodes) {
      // Interrupt the orchestration itself. Without this `cancelOn` never fires and
      // `awaitSandboxResult` spins to the node's whole budget before reporting `timed_out`.
      if (deps.scheduler?.runtime !== undefined) {
        await deps.scheduler.runtime.send({ name: RUN_ABORTED_EVENT, data: { runId } });
      }
    }

    return c.json({ ok: true });
  });

  /** Reconnect with `?afterSeq=`; the browser passes the highest seq it has applied. */
  api.get('/runs/:runId/events', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;

    const runId = c.req.param('runId');
    const afterSeq = Number(c.req.query('afterSeq') ?? '0');
    if (!(await runInWorkspace(runId))) return c.json({ error: 'not found' }, 404);
    const events = await deps.eventBus.replayAfterSeq(runId, Number.isFinite(afterSeq) ? afterSeq : 0);
    return c.json(events);
  });

  /**
   * The live canvas stream.
   *
   * `EventSource` cannot set an Authorization header, so the operator token arrives as a
   * query parameter. It is checked against the same operator list as every other route;
   * a missing or wrong token is a plain 401 and the client stops retrying.
   *
   * Replay-then-subscribe is deliberate: the gap between `afterSeq` and the live tail is
   * closed by replaying first, so a reconnecting tab neither loses nor duplicates frames.
   */
  api.get('/runs/:runId/stream', async (c) => {
    const token = c.req.query('token') ?? '';
    if (token === '') return c.json({ error: 'unauthorized' }, 401);
    const identity = await deps.auth.verifyRequest(
      new Request(c.req.url, { headers: { authorization: `Bearer ${token}` } }),
    );
    if (identity === null) return c.json({ error: 'unauthorized' }, 401);

    const runId = c.req.param('runId');
    const afterSeq = Number(c.req.query('afterSeq') ?? '0');
    if (!(await runInWorkspace(runId))) return c.json({ error: 'not found' }, 404);
    const backlog = await deps.eventBus.replayAfterSeq(
      runId,
      Number.isFinite(afterSeq) ? afterSeq : 0,
    );

    const encoder = new TextEncoder();
    let unsubscribe: () => void = () => {};
    let heartbeat: ReturnType<typeof setInterval> | null = null;

    const body = new ReadableStream<Uint8Array>({
      async start(controller) {
        const write = (event: unknown): void => {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
        };
        for (const event of backlog) write(event);

        unsubscribe = await deps.eventBus.subscribe(runId, (event) => {
          try {
            write(event);
          } catch {
            // The client went away between frames; `cancel` handles cleanup.
          }
        });

        // A comment frame keeps proxies from closing an idle connection.
        heartbeat = setInterval(() => {
          try {
            controller.enqueue(encoder.encode(': keep-alive\n\n'));
          } catch {
            // Ignore: the stream is already closing.
          }
        }, 15_000);
      },
      cancel() {
        unsubscribe();
        if (heartbeat !== null) clearInterval(heartbeat);
      },
    });

    return new Response(body, {
      headers: {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      },
    });
  });

  api.get('/runs/:runId/nodes/:nodeId/trace', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;

    const runId = c.req.param('runId');
    const nodeId = c.req.param('nodeId');
    if (!(await runInWorkspace(runId))) return c.json({ error: 'not found' }, 404);
    const events: CanvasStreamEvent[] = (await deps.eventBus.replayAfterSeq(runId, 0))
      .filter((event) => event.nodeId === nodeId)
      // Read-side defence in depth (Issue #33 WP5): the write path already scrubs at the
      // event bus, but a trace is a redaction boundary of its own — scrub again against the
      // run's known secrets + credential patterns so a legacy row or a re-registered value
      // can never surface a plaintext here.
      .map((event) => ({ ...event, payload: scrubRunValue(runId, event.payload) }));
    return c.json({ nodeId, events });
  });

  api.get('/skills', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;
    return c.json(await listSkills(deps.config.skillsRoot));
  });

  /**
   * The real content of one artifact, for the card's preview.
   *
   * Text-like bodies are decoded here rather than in the browser: the browser cannot read
   * a `sl://` URI, and a signed URL for a 40KB markdown file would only be fetched to be
   * decoded again on the other side.
   */
  api.get('/artifacts/:artifactId/preview', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;

    const preview = await artifactPreview(deps, c.req.param('artifactId'));
    if (preview === null) return c.json({ error: 'not found' }, 404);
    return c.json(preview);
  });

  /**
   * The container's step-internal control channel (Issue #23 WP2).
   *
   * Returns both the legacy `instructions` array (soft steering, drained once) and the typed
   * `commands` queue (`steer | pause | resume | stop | hint`). The container polls this at
   * every tool boundary; a `pause` parks it, a `stop` ends it, a `hint` resumes a stall.
   */
  api.get('/internal/control', async (c) => {
    const authorization = c.req.header('authorization') ?? '';
    const token = authorization.startsWith('Bearer ') ? authorization.slice(7) : '';
    const claims = await deps.verifyProxyToken(token);
    if (claims === null) return c.json({ error: 'unauthorized' }, 401);

    const instructions = deps.drainSteering(claims.runId, claims.nodeId);
    // The command queue is per item (review P0-4): the job token names which item this
    // container is, so a stop/hint aimed at one item never reaches a sibling's container.
    const commands = deps.stepControl?.drainCommands({
      runId: claims.runId,
      nodeId: claims.nodeId,
      ...(claims.itemKey === undefined ? {} : { itemKey: claims.itemKey }),
      attempt: claims.attempt,
    }) ?? [];
    return c.json({ instructions, commands });
  });

  /**
   * A running step reports a suspected stall (Issue #23 WP2).
   *
   * The run location is taken from the job token, never the body: the container is not
   * trusted to name its own run. The hub pauses the step clock and publishes a
   * `checkpoint_waiting` (kind `stalled`); it waits indefinitely for the operator (Issue #30).
   */
  api.post('/internal/stall', async (c) => {
    const authorization = c.req.header('authorization') ?? '';
    const token = authorization.startsWith('Bearer ') ? authorization.slice(7) : '';
    const claims = await deps.verifyProxyToken(token);
    if (claims === null) return c.json({ error: 'unauthorized' }, 401);
    if (deps.stepControl === undefined) return c.json({ error: 'stall detection unavailable' }, 503);

    const body = (await c.req.json().catch(() => ({}))) as Partial<StallReport>;
    if (typeof body.stallReason !== 'string' || body.stallReason.trim() === '') {
      return c.json({ error: 'stallReason required' }, 400);
    }
    const recentActions = Array.isArray(body.recentActions)
      ? body.recentActions.filter((entry): entry is string => typeof entry === 'string')
      : [];
    const { checkpointId } = await deps.stepControl.reportStall(
      {
        stallReason: body.stallReason,
        recentActions,
        ...(typeof body.currentUrl === 'string' ? { currentUrl: body.currentUrl } : {}),
        ...(typeof body.browserSessionId === 'string'
          ? { browserSessionId: body.browserSessionId }
          : {}),
      },
      {
        runId: claims.runId,
        nodeId: claims.nodeId,
        ...(claims.itemKey === undefined ? {} : { itemKey: claims.itemKey }),
        attempt: claims.attempt,
      },
    );
    return c.json({ checkpointId }, 202);
  });

  /**
   * Harness-first freeze receipt (Issue #23 P0-1).
   *
   * When the container drains a `pause` command at its own tool boundary before the browser
   * gateway reaches a browser tool boundary, it POSTs here so the control plane can still
   * open the `operator_takeover` checkpoint, pause the sandbox clock and mark the browser
   * session `awaiting_human_login`. The reply tells the harness which wait mode it is in.
   */
  api.post('/internal/control/paused', async (c) => {
    const authorization = c.req.header('authorization') ?? '';
    const token = authorization.startsWith('Bearer ') ? authorization.slice(7) : '';
    const claims = await deps.verifyProxyToken(token);
    if (claims === null) return c.json({ error: 'unauthorized' }, 401);
    if (deps.stepControl === undefined) {
      return c.json({ error: 'stall detection unavailable' }, 503);
    }
    const body = (await c.req.json().catch(() => ({}))) as { currentUrl?: unknown } | null;
    const currentUrl =
      body !== null && typeof body.currentUrl === 'string' && body.currentUrl !== ''
        ? body.currentUrl
        : undefined;
    const result = await deps.stepControl.reportHarnessPaused(
      {
        runId: claims.runId,
        nodeId: claims.nodeId,
        ...(claims.itemKey === undefined ? {} : { itemKey: claims.itemKey }),
        attempt: claims.attempt,
      },
      currentUrl === undefined ? undefined : { currentUrl },
    );
    return c.json({
      ok: true,
      mode: result.mode,
      ...(result.checkpointId === undefined ? {} : { checkpointId: result.checkpointId }),
    });
  });

  /**
   * Container → control-plane tool/phase event ingest (Issue #23 WP5).
   *
   * The non-browser tools and the model's coarse phase never pass through the browser MCP
   * gateway, so nothing else reports them. The body only carries events; the run identity
   * comes from the job token, so a container cannot write another run's stream by naming it
   * in the body. Events are validated/redacted, rate/volume limited per run, and the repeated
   * `assistant_delta` phases are coalesced — a generation is a phase, never a row per token.
   */
  api.post('/internal/agent-event', async (c) => {
    const authorization = c.req.header('authorization') ?? '';
    const token = authorization.startsWith('Bearer ') ? authorization.slice(7) : '';
    const claims = await deps.verifyProxyToken(token);
    if (claims === null) return c.json({ error: 'unauthorized' }, 401);

    const body = (await c.req.json().catch(() => null)) as { events?: unknown } | null;
    if (body === null || typeof body !== 'object' || !Array.isArray(body.events)) {
      return c.json({ error: 'events required' }, 400);
    }
    const rawEvents: unknown[] = body.events;
    if (rawEvents.length > agentEventLimits.maxBatch) {
      return c.json({ error: 'too many events' }, 400);
    }
    if (rawEvents.length === 0) return c.json({ ok: true }, 202);

    const quota = agentEventLimiter.tryConsume(claims.runId, rawEvents.length);
    if (!quota.ok) return c.json({ error: 'rate_limited', reason: quota.reason }, 429);

    const now = Date.now();
    const toPublish: CanvasStreamEvent[] = [];
    for (const raw of rawEvents) {
      const parsed = parseAgentEvent(raw);
      if (parsed === null) continue;
      if (parsed.kind === 'assistant_delta') {
        const phase = String(parsed.payload['phase']);
        const deltaKey = `${claims.runId}\u0000${claims.nodeId}\u0000${String(claims.attempt)}`;
        const previous = lastDeltaPhase.get(deltaKey);
        if (
          previous !== undefined &&
          previous.phase === phase &&
          now - previous.ts < AGENT_DELTA_COALESCE_MS
        ) {
          continue;
        }
        setBounded(lastDeltaPhase, deltaKey, { phase, ts: now });
      }
      toPublish.push({
        runId: claims.runId,
        nodeId: claims.nodeId,
        attempt: claims.attempt,
        seq: 0,
        ts: now,
        kind: parsed.kind,
        payload: parsed.payload,
      });
    }

    for (const event of toPublish) {
      await deps.eventBus.publish(claims.runId, event);
    }
    return c.json({ ok: true }, 202);
  });

  /**
   * An operator answers a `stalled` checkpoint (Issue #23 WP2).
   *
   * `continue` takes an optional `hint` (injected into the next turn); `takeover` keeps the
   * step paused for interactive control; `stop` ends the run with its record preserved.
   */
  api.post('/runs/:runId/nodes/:nodeId/stalled-decision', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;

    const runId = c.req.param('runId');
    const nodeId = c.req.param('nodeId');
    if (!(await runInWorkspace(runId))) return c.json({ error: 'not found' }, 404);

    const body = (await c.req.json().catch(() => ({}))) as {
      decision?: unknown;
      attempt?: unknown;
      hint?: unknown;
      itemKey?: unknown;
    };
    const decision = body.decision;
    if (decision !== 'continue' && decision !== 'takeover' && decision !== 'stop') {
      return c.json({ error: 'decision must be continue|takeover|stop' }, 400);
    }
    if (typeof body.attempt !== 'number') return c.json({ error: 'attempt required' }, 400);
    if (deps.stepControl === undefined) return c.json({ error: 'stall detection unavailable' }, 503);

    const applied = await deps.stepControl.decide(
      {
        runId,
        nodeId,
        // Optional (review P0-4): when the console names the item the stop is scoped to it,
        // and when it does not the hub resolves the item from the live checkpoint. With two
        // items of one node parked on the same attempt the hub refuses rather than releasing a
        // sibling's container.
        ...(typeof body.itemKey === 'string' && body.itemKey !== ''
          ? { itemKey: body.itemKey }
          : {}),
        attempt: body.attempt,
      },
      decision as StallDecision,
      typeof body.hint === 'string' ? body.hint : undefined,
    );
    if (!applied) return c.json({ error: 'no stalled checkpoint for this step' }, 409);
    return c.json({ ok: true });
  });

  /**
   * The sandbox callback. Signature-checked before the body is trusted, and idempotent
   * on `idempotencyKey` so a retried delivery from a container that already reported
   * cannot apply twice.
   */
  api.post('/internal/sandbox-callback', async (c) => {
    const raw = await c.req.text();
    const signature = c.req.header(SANDBOX_SIGNATURE_HEADER) ?? '';
    const body = JSON.parse(raw) as {
      runId: string;
      nodeId: string;
      attempt: number;
      itemKey?: string;
      idempotencyKey: string;
      status: 'succeeded' | 'failed' | 'timed_out' | 'aborted';
      logs?: string;
      artifacts?: unknown;
      usage?: {
        promptTokens?: number;
        completionTokens?: number;
        sandboxSeconds?: number;
        modelCalls?: number;
        durationMs?: number;
      };
      error?: string;
      processSummary?: SkillProcessSummary;
    };

    // The secret is derived here, from the same inputs the dispatcher derived it from,
    // rather than read out of the body: the dispatcher signs with it but never ships it,
    // and trusting a body-supplied secret would let any caller sign its own request.
    const callbackSecret =
      body.itemKey === undefined || body.itemKey === ''
        ? `${deps.config.signingSecret}:${body.runId}:${body.nodeId}:${String(body.attempt)}`
        : `${deps.config.signingSecret}:${body.runId}:${body.nodeId}:${body.itemKey}:${String(body.attempt)}`;
    const expected = `sha256=${hmacSha256Hex(callbackSecret, raw)}`;
    // Constant-time compare: a byte-by-byte early return would leak the expected digest
    // to a caller that can time the endpoint.
    if (!equalText(expected, signature)) {
      return c.json({ error: 'bad signature' }, 401);
    }

    // `body.artifacts` is what the dispatcher uploaded (storage URIs and all); `parsed` is
    // only the raw in-container manifest, which has paths but no storage location. Using
    // the parsed list here would drop every artifact on the floor.
    const parsed = parseContainerOutput(body.logs ?? '');
    const reported = Array.isArray(body.artifacts) ? body.artifacts : parsed.artifacts;
    // Issue #52 A-3: capture the terminal page as a key screenshot while the browser session
    // still lives (it is released just below). Best-effort; never blocks the result write.
    await deps.browserGateway
      ?.captureStepShots({
        workspaceId: deps.config.workspaceId,
        runId: body.runId,
        nodeId: body.nodeId,
        attempt: body.attempt,
        ...(body.itemKey === undefined || body.itemKey === ''
          ? {}
          : { itemKey: body.itemKey }),
        status: body.status,
      })
      .catch(() => undefined);
    await deps.durableRunner.runner.sendSandboxResult({
      runId: body.runId,
      nodeId: body.nodeId,
      attempt: body.attempt,
      ...(body.itemKey === undefined || body.itemKey === ''
        ? {}
        : { itemKey: body.itemKey }),
      idempotencyKey: body.idempotencyKey,
      status: body.status,
      artifacts: (reported ?? []) as ArtifactEnvelope[],
      ...(body.usage === undefined
        ? {}
        : {
            usage: {
              promptTokens: body.usage.promptTokens ?? 0,
              completionTokens: body.usage.completionTokens ?? 0,
              sandboxSeconds: body.usage.sandboxSeconds ?? 0,
              modelCalls: body.usage.modelCalls ?? 0,
              ...(body.usage.durationMs === undefined
                ? {}
                : { durationMs: body.usage.durationMs }),
            },
          }),
      ...(body.error === undefined ? {} : { error: body.error }),
      ...(body.processSummary === undefined ? {} : { processSummary: body.processSummary }),
      // Issue #52 A-3: persist the container's (already scrubbed) log, capped here so a
      // historical run's node drawer/Trace can show what the step printed. The runner scrubs
      // it once more against the run's known secrets before it lands on `sandbox_results.logs`.
      ...(body.logs === undefined
        ? {}
        : { logs: body.logs.slice(0, CONTAINER_LOG_MAX_CHARS) }),
    });

    // The step is over, so its browser container has no more work: release it here rather
    // than leaving it to the idle reaper. Two consecutive browser steps otherwise hit the
    // global concurrency ceiling with containers nobody is using.
    await deps.browserGateway
      ?.releaseJobSession(
        deps.config.workspaceId,
        body.runId,
        body.nodeId,
        body.attempt,
        'step_finished',
        // Scoped to this item (Issue #52 stage B review P0-4): a node-wide release here killed
        // the container a sibling item was still using.
        body.itemKey,
      )
      .catch(() => undefined);

    // Issue #93: release the stdio children this item opened. A list-fanout item otherwise
    // keeps its per-item child alive until the whole job finishes, so the next queued item
    // waits its full job for a pool slot (#52). Closing is best-effort: a stale handle must
    // never fail the result write.
    await releaseItemMcpStdio(deps, body.runId, body.nodeId, body.itemKey).catch(() => undefined);

    return c.json({ ok: true });
  });

  // Registered as their own modules: each owns a domain (workflows, credentials, run
  // history, approvals, artifacts and uploads) and keeping them out of this file stops it
  // from becoming the place every route lands.
  registerWorkflowRoutes(api, deps);
  registerStorageRoutes(api, deps);
  registerSecretRoutes(api, deps);
  registerEnvironmentRoutes(api, deps);
  registerProxyRoutes(api, deps);
  registerApprovalRoutes(api, deps);
  registerArtifactRoutes(api, deps);
  registerRedoRoutes(api, deps);
  registerSettingsRoutes(api, deps);
  registerAgentChat(api, deps);
  registerSkillEvolutionRoutes(api, deps);

  return api;
}

/** Human labels for a browser step's key screenshots (Issue #52 A-3). */
const KEY_SHOT_LABEL: Record<'login_wall' | 'final' | 'failure', string> = {
  login_wall: '登录墙/验证码',
  final: '步骤完成页面',
  failure: '步骤失败页面',
};
/** Priority for the single compatibility `screenshotUrl`: failure is the most diagnostic. */
const KEY_SHOT_PRIORITY = ['failure', 'login_wall', 'final'] as const;
/** Statuses a run can be deleted from; anything else is still active. */
const TERMINAL_RUN_STATUSES: ReadonlySet<string> = new Set(['succeeded', 'failed', 'aborted']);
/**
 * Matches `<kind>-<seq>.<ext>`, the filename the gateway writes under `.../shots/`.
 *
 * The extension is not pinned to `.png`: the real browser provider captures JPEG, and the
 * gateway is being changed to name the file with its true extension. Accepting the common
 * image extensions keeps a run view from silently losing every key screenshot when that
 * happens; the served `Content-Type` comes from the object's stored metadata, not this name.
 */
const KEY_SHOT_FILENAME = /^(login_wall|final|failure)-\d+\.(?:png|jpe?g|webp)$/i;

async function buildRunView(deps: Dependencies, runId: string): Promise<RunView | null> {
  const found = await deps.db
    .select()
    .from(runs)
    .where(and(eq(runs.id, runId), eq(runs.workspaceId, deps.config.workspaceId)))
    .limit(1);
  const row = found[0];
  if (row === undefined) return null;

  const graph = row.graphSnapshot as GraphIR;
  // Issue #83 3A: derive read-only `definitionStale` for artifacts by comparing each step's
  // snapshot definition fingerprint with the live draft. No draft (or no workbench wired)
  // means nothing can be proven stale, so leave every artifact unmarked.
  let staleArtifactIds = new Set<string>();
  if (deps.workbench !== undefined) {
    const draft = await deps.workbench.load(row.workspaceId, row.graphId).catch(() => null);
    if (draft !== null) staleArtifactIds = computeArtifactDefinitionStale(graph, draft.graph);
  }
  const executions = await deps.db
    .select()
    .from(nodeExecutions)
    .where(eq(nodeExecutions.runId, runId));

  const resultRows = await deps.db
    .select()
    .from(sandboxResults)
    .where(eq(sandboxResults.runId, runId));

  // Issue #95 WP2: the per-attempt failure signals feed the read-only `failureClass` projection.
  const insightRows = await deps.db
    .select()
    .from(skillRunInsights)
    .where(eq(skillRunInsights.runId, runId));

  const approvalRows = await deps.db.select().from(approvals).where(eq(approvals.runId, runId));

  // A fast node's artifact row is written inside a memoized Inngest step. If that step
  // replays, the `artifact_ready` event it emitted the first time is not re-emitted, so
  // the event log alone can show a finished node as still `running`. The artifact table is
  // the durable record, so it is consulted as the tie-breaker.
  const artifactRows = await deps.db.select().from(artifactsTable).where(eq(artifactsTable.runId, runId));

  // Issue #52 A-3: a browser step persists key screenshots under
  // `ws/<ws>/runs/<runId>/<nodeId>/<attempt>/shots/<kind>-<seq>.png`. Listing once for the
  // whole run lets each node pick its own attempt's frames without a per-node round trip.
  // A storage adapter without `listObjects` (a minimal test fake) simply yields none.
  const runShotsPrefix = `ws/${row.workspaceId}/runs/${runId}/`;
  let runShotObjects: Array<{ key: string; size: number }> = [];
  try {
    runShotObjects = await deps.storage.listObjects(runShotsPrefix);
  } catch {
    runShotObjects = [];
  }

  const events = await deps.eventBus.replayAfterSeq(runId, 0);
  const lastSeq = events.reduce((max, event) => Math.max(max, event.seq), 0);

  // Artifact-node states first, so a step node can borrow its output's state.
  //
  // A step emits `node_queued`/`node_started` under its own id, but the terminal
  // `artifact_ready` under the id of the artifact it fills. Deriving every node from its
  // own events alone therefore left a step that succeeded reporting `running` forever —
  // and `running` reads as "still working", so the card pulsed indefinitely.
  const artifactNodeIds = new Set(
    graph.nodes.filter((node) => isArtifactNode(node)).map((node) => node.id),
  );
  // Entry artifacts never run, so they must never be derived as busy — see run-status.ts.
  const entryIds = entryArtifactIdSet(graph);
  // Only `data` step_to_artifact edges name a real producer: a loop edge points from the
  // checking step back at the artifact to redo, and branch/prune edges are structural
  // markers, so filtering on direction alone lets a loop step shadow the true producer.
  const producersByArtifact = new Map<string, string[]>();
  for (const edge of graph.edges) {
    if (edge.direction !== 'step_to_artifact' || edge.kind !== 'data') continue;
    const list = producersByArtifact.get(edge.target);
    if (list === undefined) producersByArtifact.set(edge.target, [edge.source]);
    else list.push(edge.source);
  }
  const artifactStateById = new Map<string, string>();
  for (const node of graph.nodes) {
    if (!isArtifactNode(node)) continue;
    // Parent artifact state only trusts the whole-step row (no itemKey); per-item rows
    // belong to the concurrent children and must not close the aggregate early (Issue #133).
    const recorded =
      pickArtifactRow(
        artifactRows
          .filter((entry) => entry.nodeId === node.id && (entry.itemKey ?? '') === '')
          .map(toEnvelope),
      ) ?? (await resolveCachedArtifact(deps, events, node.id));
    const execution = executions.find((entry) => entry.nodeId === node.id);
    const { awaiting, answered } = checkpointStatus(events, approvalRows, node.id);
    const producerNodeIds = producersByArtifact.get(node.id);
    artifactStateById.set(
      node.id,
      deriveArtifactNodeState({
        events,
        nodeId: node.id,
        awaiting,
        answered,
        hasRecordedArtifact: recorded !== undefined,
        isEntry: entryIds.has(node.id),
        approvals: approvalRows,
        ...(execution?.state === undefined ? {} : { executionState: execution.state }),
        ...(producerNodeIds === undefined ? {} : { producerNodeIds }),
      }),
    );
  }

  const nodes: RunNodeView[] = await Promise.all(graph.nodes.map(async (node) => {
    const execution = executions.find((entry) => entry.nodeId === node.id);
    const result = resultRows.find((entry) => entry.nodeId === node.id);
    const reported = (result?.artifacts ?? []) as ArtifactEnvelope[];

    const { awaiting, answered } = checkpointStatus(events, approvalRows, node.id);

    // State is derived from the event log, which is the record the interpreter actually
    // writes. `node_executions` is a cache-fill table nothing populates per run, so
    // reading it alone reported every node as `queued` even after the run succeeded.
    //
    // The artifact table is keyed by the *artifact node*, which is what the interpreter
    // stamps. Looking it up by step id found nothing, so a finished node kept reporting
    // `queued` — the M1 leftover this lookup fixes.
    // Grouped then picked, rather than `find`: a node can carry both an AI row and a
    // manual one, and `find` returns whichever the database happened to order first. The
    // canvas would then show one version while a downstream step consumed the other.
    const picked = pickArtifactRow(
      artifactRows
        .filter((entry) => entry.nodeId === node.id && (entry.itemKey ?? '') === '')
        .map(toEnvelope),
    );
    const recorded = picked ?? (await resolveCachedArtifact(deps, events, node.id));
    // A step reports through its artifacts: if it recorded no terminal event of its own,
    // its state is the state of everything it produced. `running` is kept when the step
    // has started but no output has resolved yet, which is the honest reading.
    //
    // Shared with the history list (`run-status.ts`) rather than duplicated here: the two
    // surfaces drifted apart once already, which is how a finished run kept reading 运行中
    // in the switcher while its detail said `succeeded`.
    const ownEvents = events.filter((event) => event.nodeId === node.id);
    const producedIds = graph.edges
      .filter(
        (edge) =>
          edge.source === node.id && edge.direction === 'step_to_artifact' && edge.kind === 'data',
      )
      .map((edge) => edge.target);
    const producedStates = producedIds
      .map((id) => artifactStateById.get(id))
      .filter((value): value is string => value !== undefined);
    const derivedState =
      !isArtifactNode(node) && !hasOwnTerminalEvent(events, node.id) && producedStates.length > 0
        ? stateFromProducedArtifacts(producedStates, ownEvents)
        : undefined;

    const state = isArtifactNode(node)
      ? // Artifact nodes use the entry/producer-aware derivation computed above, which already
        // folds in any (possibly stale) `node_executions.state`.
        (artifactStateById.get(node.id) ??
        execution?.state ??
        stateFromEvents(events, node.id, awaiting, answered, recorded !== undefined, entryIds.has(node.id)))
      : (derivedState ??
        execution?.state ??
        stateFromEvents(events, node.id, awaiting, answered, recorded !== undefined));
    const attemptForNode =
      execution?.attempt ??
      events.filter((event) => event.nodeId === node.id).reduce((max, event) => Math.max(max, event.attempt ?? 0), 0);

    // Prefer the durable row: the callback's artifact list is what the container reported,
    // while the row is what the control plane actually recorded and what a downstream step
    // will be handed.
    //
    // The fallback is normalised rather than passed through. A container's payload is
    // whatever the skill wrote, so it carries no `origin` — and `origin` is what tells the
    // card whether this is a step's output or a human's edit. Passing it through raw left
    // one artifact in a real run without the field while every other one had it, so a
    // reader that branches on `origin === 'manual'` saw `undefined` and treated a step
    // output as neither. A sandbox artifact is always a run output by definition.
    const primary =
      recorded === undefined
        ? reported[0] === undefined
          ? undefined
          : { ...reported[0], origin: reported[0].origin ?? ('run' as const) }
        : recorded;
    // The canvas needs a URL it can put straight into an <img>/<audio>/<video>/<iframe>; the
    // envelope only carries a storage URI, which is not fetchable from a browser.
    //
    // Every binary media kind gets one, not just `image`: an audio or video deliverable that
    // only had a storage URI could be listed but never played, and a `bundle` (PDF included)
    // could never be opened — both gates the canvas already renders a slot for.
    const browserUrlFor = async (storageUri: string): Promise<string | undefined> =>
      deps.storage
        .getDownloadUrl(storageUri.slice('sl://local/'.length))
        // The signature covers key+expiry, not the host, so the URL can be handed to
        // the browser as a path: it then resolves against whichever origin served the
        // SPA. The absolute form names the *sandbox-facing* host (e.g. app:3080),
        // which no browser can resolve.
        .then((url) => new URL(url).pathname + new URL(url).search)
        .catch(() => undefined);

    // A save-as URL for any artifact kind. `browserUrlFor` is deliberately limited to
    // browser-fetchable media (text kinds have no inline `<img>`), but a *download* works
    // for every kind: same signed key, plus `download=1` so storage answers with
    // `Content-Disposition: attachment` and the human file name. Mirrors `downloadPath`
    // in artifact-routes.ts so the two download surfaces mint the same URL.
    const downloadUrlFor = async (
      storageUri: string,
      name: string,
    ): Promise<string | undefined> =>
      deps.storage
        .getDownloadUrl(storageUri.slice('sl://local/'.length))
        .then((signed) => {
          const url = new URL(signed);
          url.searchParams.set('download', '1');
          url.searchParams.set('name', name);
          return url.pathname + url.search;
        })
        .catch(() => undefined);

    // Issue #52 A-3: collect this node's attempt's key screenshots (login wall / final /
    // failure) as browser-loadable URLs. Only the shown attempt counts; a retried step keeps
    // its older attempt's frames under that attempt's directory and they are not mixed in.
    const shotBase =
      attemptForNode > 0 ? `${runShotsPrefix}${node.id}/${String(attemptForNode)}/shots/` : undefined;
    const screenshots: Array<{ kind: 'login_wall' | 'final' | 'failure'; label: string; url: string }> = [];
    if (shotBase !== undefined) {
      for (const object of runShotObjects) {
        if (!object.key.startsWith(shotBase)) continue;
        const match = KEY_SHOT_FILENAME.exec(object.key.slice(shotBase.length));
        if (match === null) continue;
        const kind = match[1] as 'login_wall' | 'final' | 'failure';
        const url = await browserUrlFor(`sl://local/${object.key}`);
        if (url === undefined) continue;
        screenshots.push({ kind, label: KEY_SHOT_LABEL[kind], url });
      }
    }
    const screenshotUrl = screenshots.length === 0
      ? undefined
      : KEY_SHOT_PRIORITY.map((kind) => screenshots.find((shot) => shot.kind === kind)).find(
          (shot) => shot !== undefined,
        )?.url;

    const artifactUrl =
      primary === undefined || !BROWSER_FETCHABLE_MEDIA.has(primary.type)
        ? undefined
        : await browserUrlFor(primary.storageUri);

    // The save-as URL, for every kind including the text kinds `artifactUrl` skips. The
    // name is the node's label plus its canonical extension, so a saved json/markdown/text
    // file downloads as `<label>.json|md|txt` instead of an opaque storage key.
    const downloadUrl =
      primary === undefined
        ? undefined
        : await downloadUrlFor(
            primary.storageUri,
            `${node.label || node.id}.${MEDIA_EXTENSIONS[primary.type]}`,
          );

    // When the shown version is a `manual` edit, the immutable AI original it was made over
    // stays a separate row. The card offers "restore the AI original", so it needs the id and
    // a download URL for it — derived here from the rows already read for this run, never a
    // fresh query. Read off `picked` (the same selector the interpreter uses), not the cache
    // fallback: an AI draft never lives at `origin === 'manual'`.
    //
    // Product rule 7: only set it when a real AI row exists. An edit with no surviving AI
    // row has nothing to restore to, and fabricating an id by parsing `inputHash` would
    // hand the card a link to a row that is not there.
    const aiOriginalRow =
      isArtifactNode(node) && picked?.origin === 'manual'
        ? artifactRows
            .filter((entry) => entry.nodeId === node.id)
            .map(toEnvelope)
            .filter((entry) => entry.origin !== 'manual' && entry.origin !== 'human_relay')
            .reduce<ArtifactEnvelope | undefined>((best, candidate) => {
              if (best === undefined) return candidate;
              if (candidate.attempt !== best.attempt) {
                return candidate.attempt > best.attempt ? candidate : best;
              }
              return candidate.artifactId > best.artifactId ? candidate : best;
            }, undefined)
        : undefined;
    const aiOriginalArtifactId = aiOriginalRow?.artifactId;
    const aiOriginalArtifactUrl =
      aiOriginalRow === undefined ? undefined : await browserUrlFor(aiOriginalRow.storageUri);

    // Every fetchable file of the *version being shown* (same origin + attempt), so a
    // list-cardinality product — several artifact rows sharing one node — can be drawn as an
    // album. `artifactUrl` stays the single-value compatibility field a simple card reads.
    const versionRows =
      primary === undefined
        ? []
        : artifactRows
            .filter(
              (entry) =>
                entry.nodeId === node.id &&
                entry.origin === (primary.origin ?? 'run') &&
                entry.attempt === primary.attempt,
            )
            .map(toEnvelope)
            .filter((entry) => BROWSER_FETCHABLE_MEDIA.has(entry.type));
    const resolvedRowUrls = await Promise.all(
      versionRows.map(async (entry) => ({ entry, url: await browserUrlFor(entry.storageUri) })),
    );
    const fetchableRows = resolvedRowUrls.filter(
      (row): row is { entry: ArtifactEnvelope; url: string } => row.url !== undefined,
    );
    const mediaUrls =
      fetchableRows.length > 0
        ? fetchableRows.map((row) => row.url)
        : artifactUrl === undefined
          ? undefined
          : [artifactUrl];
    const items =
      fetchableRows.length > 0
        ? fetchableRows.map((row) => ({
            url: row.url,
            ...(row.entry.summary === '' ? {} : { name: row.entry.summary }),
            mimeType: MEDIA_MIME_TYPES[row.entry.type],
            sizeBytes: row.entry.sizeBytes,
          }))
        : undefined;

    // A cache hit still ends `succeeded`, so "缓存命中" cannot be inferred from state. The
    // `artifact_ready` event carries `fromCache: true`; a step node borrows the flag from the
    // artifacts it produced because its terminal event lands under the artifact's id.
    const fromCacheEvent =
      cachedArtifactIdFromEvents(events, node.id) !== undefined ||
      producedIds.some((id) => cachedArtifactIdFromEvents(events, id) !== undefined);
    let fromCache = fromCacheEvent;
    let cacheSourceRunId = fromCache
      ? await resolveCacheSourceRunId(deps, events, node.id, producedIds)
      : undefined;
    // A durable replay of this same run looks its own earlier row up; that is not a cache hit
    // from an earlier run and must not render the "reused previous result" pill (P0-4).
    if (cacheSourceRunId === runId) {
      fromCache = false;
      cacheSourceRunId = undefined;
    }

    // The node's own `node_succeeded` event is where the executor's usage report landed.
    // Read from the log rather than from a live stream so a refresh keeps showing what the
    // step actually cost; without this the card went blank on reload.
    const usage = usageFromEvents(events, node.id, producedIds);

    // The reason a skipped node was skipped has to travel with the view, or the card can
    // only say "skipped" without saying why — which is the part the operator needs.
    const skippedEvent = events
      .filter((event) => event.nodeId === node.id && event.kind === 'node_skipped')
      .at(-1);
    const skipReason =
      typeof skippedEvent?.payload['reason'] === 'string'
        ? (skippedEvent.payload['reason'] as string)
        : undefined;

    const error = failureReasonFromEvents(events, node.id);

    // Timing for the run-data panel. A node's own `node_started` and terminal event carry
    // the wall-clock `ts`, so the pair gives a real elapsed time. A step reports its terminal
    // (`artifact_ready`) under the artifact it fills, not under its own id, so its log often
    // has only the start; in that case the executed duration lives in the usage report and
    // is used instead of fabricating a finish.
    const TERMINAL_KINDS = new Set(['artifact_ready', 'node_failed', 'node_aborted', 'node_skipped']);
    // Both ends of the pair come from the attempt being shown. A retried node keeps the failed
    // attempt's terminal event in the log while the fresh `node_started` carries `attempt + 1`,
    // so "last start" against "last terminal" read across two attempts and could hand back a
    // `finishedAt` earlier than the `startedAt` the panel then drew as a negative duration.
    // `attemptForNode === 0` means the log has no attempt information (no events at all, or
    // only attempt-less legacy rows), and then there is nothing to disambiguate.
    const attemptLog =
      attemptForNode > 0
        ? events.filter((event) => event.nodeId === node.id && event.attempt === attemptForNode)
        : events.filter((event) => event.nodeId === node.id);
    const startedEvent = attemptLog.filter((event) => event.kind === 'node_started').at(-1);
    const finishedEvent = attemptLog.filter((event) => TERMINAL_KINDS.has(event.kind)).at(-1);
    const startedTs = startedEvent?.ts;
    const finishedTs = finishedEvent?.ts;
    const startedAt = typeof startedTs === 'number' ? new Date(startedTs).toISOString() : undefined;
    const finishedAt = typeof finishedTs === 'number' ? new Date(finishedTs).toISOString() : undefined;
    const durationMs =
      typeof startedTs === 'number' && typeof finishedTs === 'number' && finishedTs >= startedTs
        ? finishedTs - startedTs
        : usage?.durationMs;

    // A step's inputs are its `artifact_to_step` upstream artifacts, read straight off the
    // frozen snapshot so the panel can name what it consumed without re-deriving the graph.
    // A step with no inputs still gets the (empty) array: `undefined` is what tells the panel
    // "this is an artifact node", so the discriminator has to be the node kind, not emptiness.
    const inputArtifactNodeIds = isArtifactNode(node)
      ? undefined
      : graph.edges
          .filter((edge) => edge.direction === 'artifact_to_step' && edge.target === node.id)
          .map((edge) => edge.source);

    // An artifact names the step that produced it so the panel can say “由「…」生成”. An
    // entry artifact has no producing step; it carries the run's `sourceInput` instead, which
    // is what a replay samples.
    const producerStepId = isArtifactNode(node)
      ? graph.edges.find(
          (edge) =>
            edge.direction === 'step_to_artifact' && edge.kind === 'data' && edge.target === node.id,
        )?.source
      : undefined;
    const stepToArtifactTargets = new Set(
      graph.edges.filter((edge) => edge.direction === 'step_to_artifact').map((edge) => edge.target),
    );
    const isEntryArtifact =
      isArtifactNode(node) &&
      // Entry when nothing points at it, or when the only thing that could (a producing
      // step) does not — i.e. it is not a `step_to_artifact` target. Either is enough.
      (!graph.edges.some((edge) => edge.target === node.id) ||
        !stepToArtifactTargets.has(node.id));
    const entrySourceInput =
      isEntryArtifact && isArtifactNode(node) && node.sourceInput !== undefined
        ? node.sourceInput
        : undefined;

    // Issue #52: the node drawer / Trace shows what the step printed and what its tools
    // returned. The log comes from this node's result row for the attempt being shown,
    // falling back to its newest attempt; it is already scrubbed and capped at the
    // persistence boundary, so this only selects it. The tool summary is reconstructed from
    // the event log (the durable record), so a refresh keeps showing it.
    const nodeResultRows = resultRows
      .filter((entry) => entry.nodeId === node.id)
      .sort((a, b) => b.attempt - a.attempt);
    const logResult =
      nodeResultRows.find((entry) => entry.attempt === attemptForNode) ?? nodeResultRows[0];
    const nodeLogs = logResult?.logs ?? undefined;
    const nodeToolResultSummary = toolResultSummaryFromEvents(events, node.id);

    // Issue #95 WP2: read-only failure attribution for a failed step, from the same single-source
    // classifier the diagnosis entry and the runtime use. External failures hide the
    // 「AI 诊断并修复」 entry in the UI; skill/unknown allow it. Never writes the row.
    const insight = insightRows
      .filter((entry) => entry.nodeId === node.id)
      .sort((a, b) => b.attempt - a.attempt)
      .find((entry) => entry.attempt === attemptForNode) ??
      insightRows.filter((entry) => entry.nodeId === node.id).sort((a, b) => b.attempt - a.attempt)[0];
    const failureClass = deriveStepFailureClassForView({
      nodeType: node.nodeType,
      state,
      ...(error === undefined ? {} : { error }),
      ...(nodeLogs === undefined ? {} : { logs: nodeLogs }),
      ...(logResult?.status === undefined
        ? {}
        : { sandboxStatus: logResult.status as SandboxResultStatus }),
      ...(insight?.signals === undefined ? {} : { signals: insight.signals }),
    });

    return {
      nodeId: node.id,
      nodeType: node.nodeType,
      state: state as RunNodeState,
      attempt: attemptForNode,
      ...(usage === undefined ? {} : { usage }),
      ...(skipReason === undefined ? {} : { skipReason }),
      ...(error === undefined ? {} : { error }),
      ...(failureClass === undefined ? {} : { failureClass }),
      ...(primary === undefined ? {} : { artifact: primary }),
      ...(artifactUrl === undefined ? {} : { artifactUrl }),
      ...(downloadUrl === undefined ? {} : { downloadUrl }),
      ...(mediaUrls === undefined ? {} : { mediaUrls }),
      ...(items === undefined ? {} : { items }),
      ...(fromCache ? { fromCache: true } : {}),
      ...(cacheSourceRunId === undefined ? {} : { cacheSourceRunId }),
      ...(startedAt === undefined ? {} : { startedAt }),
      ...(finishedAt === undefined ? {} : { finishedAt }),
      ...(durationMs === undefined ? {} : { durationMs }),
      ...(inputArtifactNodeIds === undefined ? {} : { inputArtifactNodeIds }),
      ...(producerStepId === undefined ? {} : { producerStepId }),
      ...(isArtifactNode(node) && staleArtifactIds.has(node.id) ? { definitionStale: true } : {}),
      ...(entrySourceInput === undefined ? {} : { entrySourceInput }),
      ...(nodeLogs === undefined ? {} : { logs: nodeLogs }),
      ...(nodeToolResultSummary === undefined
        ? {}
        : { toolResultSummary: nodeToolResultSummary }),
      ...(screenshots.length === 0 ? {} : { screenshots }),
      ...(screenshotUrl === undefined ? {} : { screenshotUrl }),
      ...(aiOriginalArtifactId === undefined ? {} : { aiOriginalArtifactId }),
      ...(aiOriginalArtifactUrl === undefined ? {} : { aiOriginalArtifactUrl }),
      ...(awaiting && !answered
        ? {
            awaitingApproval: {
              attempt: attemptForNode || 1,
              branchCandidates: branchCandidatesOf(graph, node.id),
            },
          }
        : {}),
      ...(branchOutcomeOf(graph, approvalRows, node.id) === undefined
        ? {}
        : { branchOutcome: branchOutcomeOf(graph, approvalRows, node.id) }),
    };
  }));

  // The ordinal the top bar shows, counted in SQL against the run's stored microsecond
  // `created_at`. Comparing a JS `Date` (millisecond truncation) against Postgres'
  // timestamptz excluded the row itself, so a freshly replayed run reported one short.
  // `runNumberFor` is the same computation the history list uses, so the two agree.
  const runNumber = await runNumberFor(deps, row.id);

  // Global terminal invariant: once the run has reached a terminal state, no card may keep
  // spinning or ask for a decision that can no longer matter.
  //
  //  - A node whose own log never produced a terminal event — a step the abort caught mid-wave,
  //    or one downstream of the failing step that never started — would derive `queued`/
  //    `running` and pulse forever. Closing it as `skipped` is the honest read (“it did not
  //    produce”); this is not forced onto pruned cards, only busy ones.
  //  - A `waiting_approval` node on an already-terminal run is a dead wait: the run ended
  //    before its checkpoint was answered (an operator abort, typically). It is not a prune,
  //    so it is not `skipped`; it takes the run's own outcome and its stale decision prompt is
  //    dropped, so a finished run cannot show a live “待拍板” bar.
  //
  // Read-only: the stored rows are untouched, so reopening a historical run recovers when the
  // view is rebuilt.
  if (row.status === 'succeeded' || row.status === 'failed' || row.status === 'aborted') {
    for (const node of nodes) {
      if (node.state === 'queued' || node.state === 'running') {
        node.state = 'skipped';
      } else if (node.state === 'waiting_approval') {
        node.state = row.status;
        delete node.awaitingApproval;
      }
    }
  }

  return withRunModelSnapshotDto({
    runId: row.id,
    workspaceId: row.workspaceId,
    graphId: row.graphId,
    graphVersion: row.graphVersion,
    runNumber,
    baseRunId: row.baseRunId ?? undefined,
    // The stored column only records terminal transitions, so a run parked on a checkpoint
    // (or one that just started) would report the stale `queued` it was inserted with.
    // The node states are derived from events, so they are the authoritative summary.
    status: deriveRunStatus(
      row.status,
      nodes.map((node) => node.state),
    ),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    nodes,
    lastSeq,
    // Issue #52: the bookmark/lock state so the ⭐/🔒 toggles survive a reload.
    favorite: row.favorite ?? false,
    lockedAt: row.lockedAt == null ? null : row.lockedAt.toISOString(),
    // Issue #52 stage B: echo the frozen trial scope so the 「试跑预览」 badge survives a
    // refresh / history reopen, not only the in-session POST response.
    ...(row.trialScope == null ? {} : { trialScope: row.trialScope }),
  }, readRunModelSnapshot(row));
}



/**
 * Issue #95 WP2: read-only `failureClass` projection for a run-view node. Only a *failed step*
 * gets a class; artifact/succeeded nodes return `undefined`. Delegates to the single-source
 * `classifyStepFailure` so the UI entrance and the server-side diagnosis agree exactly.
 */
export function deriveStepFailureClassForView(input: {
  nodeType?: 'artifact' | 'step';
  state: string;
  error?: string;
  logs?: string;
  sandboxStatus?: SandboxResultStatus;
  signals?: Partial<SkillRunSignals>;
}): 'skill' | 'external' | 'unknown' | undefined {
  if (input.nodeType !== 'step' || input.state !== 'failed') return undefined;
  return classifyStepFailure({
    outcome: 'failed',
    ...(input.error === undefined ? {} : { errorText: input.error }),
    ...(input.logs === undefined ? {} : { logsTail: input.logs }),
    ...(input.sandboxStatus === undefined ? {} : { sandboxStatus: input.sandboxStatus }),
    ...(input.signals === undefined ? {} : { signals: input.signals }),
  });
}

/**
 * Why a node failed, in the words the executor or the sandbox reported.
 *
 * Read from the event log rather than the artifact row so the reason survives a refresh: before
 * this the card could only ever say `Failed`, which tells an operator nothing about what to fix.
 * An executor's own message wins over a bare `reason` such as `rejected`, because "why" is the
 * part worth showing.
 */
export function failureReasonFromEvents(
  events: readonly { nodeId: string; kind: string; payload: Record<string, unknown> }[],
  nodeId: string,
): string | undefined {
  const failed = events
    .filter((event) => event.nodeId === nodeId && event.kind === 'node_failed')
    .at(-1);
  const payload = failed?.payload;
  const message = payload?.['error'];
  if (typeof message === 'string' && message !== '') return message;
  const reason = payload?.['reason'];
  return typeof reason === 'string' && reason !== '' ? reason : undefined;
}

/**
 * The truncated tool result summary for one node, reconstructed from its event log (Issue #52).
 *
 * A node's tools each end with a `tool_end` (or start with `tool_start`) event; the latest one
 * that carries a summary — `toolResultSummary` written at ingest, or the browser gateway's
 * `detail` — is what the node drawer / Trace shows. `undefined` when none of the node's tool
 * events carried a summary, so the field stays absent rather than an empty string. Capped again
 * here so a hand-built event can never blow up the response.
 */
export function toolResultSummaryFromEvents(
  events: readonly { nodeId: string; kind: string; payload: Record<string, unknown> }[],
  nodeId: string,
): string | undefined {
  const nodeEvents = events.filter(
    (event) =>
      event.nodeId === nodeId && (event.kind === 'tool_end' || event.kind === 'tool_start'),
  );
  for (let index = nodeEvents.length - 1; index >= 0; index -= 1) {
    const payload = nodeEvents[index]!.payload;
    const summary = payload['toolResultSummary'] ?? payload['detail'];
    if (typeof summary === 'string' && summary !== '') return summary.slice(0, 500);
  }
  return undefined;
}

/**
 * Media kinds a browser can fetch and render from a signed URL.
 *
 * Text kinds are excluded on purpose: the canvas renders their bytes as prose, not through
 * a URL, and minting one would tempt a caller into an `<img src>` on a markdown file.
 */
const BROWSER_FETCHABLE_MEDIA: ReadonlySet<MediaKind> = new Set([
  'image',
  'audio',
  'video',
  'bundle',
]);

/**
 * The usage an executor reported on `node_succeeded`, or undefined when it reported none.
 *
 * Defensive because the payload crosses a container boundary: a malformed number must not
 * turn into `NaN` on the card, and an absent report must stay absent rather than become a
 * row of zeroes that claims a measurement nobody took.
 */
/**
 * What a node cost, read from the events that can carry a usage report.
 *
 * A step's cost does not live on the step's own id: the interpreter emits `artifact_ready`
 * under the *artifact* node it filled. Reading only `node.id` therefore found nothing, and a
 * step that spent a minute in a container showed no duration and no tokens on its card —
 * the same step/artifact split that once left it stuck at `running`.
 */
export function usageFromEvents(
  events: readonly CanvasStreamEvent[],
  nodeId: string,
  producedIds: readonly string[],
): UsageReport | undefined {
  const scope = new Set<string>([nodeId, ...producedIds]);
  // The newest *reporting* event wins, not simply the newest event in scope.
  //
  // A node is re-entered several times in one run: the first pass executes it and reports
  // what that cost, then a later pass hits the cache and emits `artifact_ready` with no
  // usage at all — the run did no work, so it reported none. Taking `.at(-1)` over every
  // candidate let that empty re-emit erase the real measurement, so a step that had spent
  // tokens showed no cost line after a refresh. A cache hit is not a new measurement; the
  // last event that actually carried numbers is.
  const reported = events
    .filter(
      (candidate) =>
        scope.has(candidate.nodeId) &&
        (candidate.kind === 'artifact_ready' ||
          candidate.kind === 'node_failed' ||
          candidate.kind === 'node_aborted') &&
        readUsageReport(candidate.payload) !== undefined,
    )
    .at(-1);
  return readUsageReport(reported?.payload);
}

function readUsageReport(payload: Record<string, unknown> | undefined): UsageReport | undefined {
  if (payload === undefined) return undefined;
  const raw = payload['usage'];
  if (typeof raw !== 'object' || raw === null) return undefined;
  const source = raw as Record<string, unknown>;
  const num = (key: string): number | undefined => {
    const value = source[key];
    return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
  };
  const promptTokens = num('promptTokens');
  const completionTokens = num('completionTokens');
  const sandboxSeconds = num('sandboxSeconds');
  const modelCalls = num('modelCalls');
  const durationMsEarly = num('durationMs');
  if (
    promptTokens === undefined &&
    completionTokens === undefined &&
    sandboxSeconds === undefined &&
    modelCalls === undefined &&
    durationMsEarly === undefined
  ) {
    return undefined;
  }
  const estimatedCostUsdMicros = num('estimatedCostUsdMicros');
  // The harness reports both; `sandboxSeconds` alone loses the elapsed time of a step that
  // ran without a container, which is most of them.
  const durationMs = durationMsEarly;
  return {
    promptTokens: promptTokens ?? 0,
    completionTokens: completionTokens ?? 0,
    sandboxSeconds: sandboxSeconds ?? 0,
    modelCalls: modelCalls ?? 0,
    ...(durationMs === undefined ? {} : { durationMs }),
    ...(estimatedCostUsdMicros === undefined ? {} : { estimatedCostUsdMicros }),
  };
}

/**
 * The human-readable actions a node took, for the abort record.
 *
 * Reuses the same `canvas_events` tool rows the execution log renders, so an aborted node
 * keeps "what it had already done" without a second source of truth. Only tool starts are
 * kept, newest last, capped so a long browsing step cannot bloat the row.
 */
function recentActionsOf(events: readonly CanvasStreamEvent[]): string[] {
  const actions: string[] = [];
  for (const event of events) {
    if (event.kind !== 'tool_start') continue;
    const name = typeof event.payload['toolName'] === 'string' ? event.payload['toolName'] : 'tool';
    const path = typeof event.payload['path'] === 'string' ? ` ${event.payload['path']}` : '';
    actions.push(`${name}${path}`);
  }
  return actions.slice(-10);
}

/** Step-to-artifact edges: the artifact nodes a step produces, whose terminal event counts. */
function producedArtifactIds(graph: GraphIR | undefined, stepId: string): string[] {
  if (graph === undefined) return [];
  return (graph.edges ?? [])
    .filter((edge) => edge.source === stepId && edge.direction === 'step_to_artifact')
    .map((edge) => edge.target);
}

const TERMINAL_STEP_EVENT_KINDS: ReadonlySet<string> = new Set([
  'artifact_ready',
  'node_failed',
  'node_aborted',
  'node_skipped',
]);

/**
 * Whether a step already finished, including through the artifact node it produced.
 *
 * A step's success is emitted as `artifact_ready` under the *artifact* node id named by its
 * `step_to_artifact` edge, never under the step's own id (the same rule `browser-routes.ts`
 * applies before aborting a login checkpoint). Checking only the step's own events let a
 * node abort relabel a succeeded step as `node_aborted`.
 */
function nodeReachedTerminal(
  events: readonly CanvasStreamEvent[],
  nodeId: string,
  producedIds: readonly string[],
  attempt?: number,
): boolean {
  const produced = new Set(producedIds);
  return events.some((event) => {
    if (attempt !== undefined && event.attempt !== attempt) return false;
    if (event.nodeId === nodeId && TERMINAL_STEP_EVENT_KINDS.has(event.kind)) return true;
    return produced.has(event.nodeId) && event.kind === 'artifact_ready';
  });
}

/** The steps whose phase-defining last event says they are still in flight. */
function inFlightNodesFromEvents(
  events: readonly CanvasStreamEvent[],
  graph: GraphIR | undefined,
): Set<string> {
  const stepByProduced = new Map<string, string[]>();
  for (const edge of graph?.edges ?? []) {
    if (edge.direction !== 'step_to_artifact') continue;
    const steps = stepByProduced.get(edge.target) ?? [];
    steps.push(edge.source);
    stepByProduced.set(edge.target, steps);
  }
  const inFlight = new Set<string>();
  for (const event of events) {
    switch (event.kind) {
      case 'node_started':
      case 'node_queued':
      case 'assistant_delta':
      case 'tool_start':
      case 'tool_update':
      case 'tool_end':
        inFlight.add(event.nodeId);
        break;
      case 'artifact_ready':
        inFlight.delete(event.nodeId);
        for (const step of stepByProduced.get(event.nodeId) ?? []) inFlight.delete(step);
        break;
      case 'node_failed':
      case 'node_aborted':
      case 'node_skipped':
        inFlight.delete(event.nodeId);
        break;
      default:
        break;
    }
  }
  return inFlight;
}

/**
 * Fallback usage figure for an abort when no container metrics could be read.
 *
 * Used for light steps (no job id), fakes without `abortAndReadUsage`, and adapters whose
 * container output carried no metrics: reads the usage report an earlier terminal event
 * carried (Issue #30 removed the in-process gateway counters and the dead
 * `budget_soft_exceeded` cumulative total). `durationMs` (already net of paused-for-human
 * time) is always passed through when known so the card still shows real elapsed time.
 * Undefined only when there is nothing to say.
 */
function usageAtAbort(
  _deps: Dependencies,
  events: readonly CanvasStreamEvent[],
  _runId: string,
  nodeId: string,
  _attempt: number,
  producedIds: readonly string[],
  durationMs: number | undefined,
): UsageReport | undefined {
  const reported = usageFromEvents(events, nodeId, producedIds);
  if (reported === undefined && durationMs === undefined) return undefined;
  return {
    promptTokens: reported?.promptTokens ?? 0,
    completionTokens: reported?.completionTokens ?? 0,
    sandboxSeconds: reported?.sandboxSeconds ?? 0,
    modelCalls: reported?.modelCalls ?? 0,
    ...(durationMs === undefined ? {} : { durationMs }),
    ...(reported?.estimatedCostUsdMicros === undefined
      ? {}
      : { estimatedCostUsdMicros: reported.estimatedCostUsdMicros }),
  };
}

/** Parameters for one node's abort close-out. */
export interface FinalizeAbortParams {
  runId: string;
  nodeId: string;
  attempt: number;
  /** Per-item abort identity (Issue #52 stage B); absent for a whole-step abort. */
  itemKey?: string;
  reason: string;
  error: string;
  releaseReason: string;
  jobId?: string;
  priorEvents: readonly CanvasStreamEvent[];
  producedIds: readonly string[];
  startedAtMs?: number;
  now?: number;
}

/**
 * The single atomic close-out for an aborted node, shared by the global stop and the
 * node-level abort (Issue #25 P1 #1).
 *
 * Aborts the live container and reads the metrics it flushes on SIGTERM (falling back to
 * event usage for light steps or containers without metrics), writes the `sandbox_results`
 * row, releases its browser session, publishes `node_aborted` carrying `usage` and
 * `recentActions` (unless the step already reached a terminal state), and clears the
 * active-job marker through the repository port. The wall-clock `durationMs` used as a
 * fallback is net of paused-for-human time; a container-reported `durationMs` is used
 * verbatim (the harness does not subtract pauses), and only supplied when the container
 * omitted it.
 */
const abortFinalizations = new WeakMap<Dependencies, Map<string, Promise<void>>>();

/** Short bound for the abort-time key screenshot: Stop must never hang on a dead page. */
export const ABORT_SCREENSHOT_TIMEOUT_MS = 4_000;

/**
 * Best-effort terminal screenshot for an aborted node.
 *
 * Skips entirely when the session is already gone/aborted or the attempt already has a
 * terminal abort event, and always races a 4s timeout: a crashed renderer can leave
 * Playwright's screenshot pending indefinitely (the ba9abf0b Stop path blocked ~216s here,
 * keeping the browser container and the HTTP Stop request alive for 3.5 extra minutes).
 */
async function captureAbortedStepShot(
  deps: Dependencies,
  params: {
    runId: string;
    nodeId: string;
    attempt: number;
    itemKey?: string;
    priorEvents: readonly CanvasStreamEvent[];
  },
): Promise<void> {
  const gateway = deps.browserGateway;
  if (gateway === undefined) return;
  const matchesItem = (event: CanvasStreamEvent): boolean =>
    params.itemKey === undefined ||
    event.itemKey === params.itemKey ||
    event.payload?.['itemKey'] === params.itemKey;
  const alreadyAborted = params.priorEvents.some(
    (event) =>
      event.nodeId === params.nodeId &&
      event.attempt === params.attempt &&
      event.kind === 'node_aborted' &&
      matchesItem(event),
  );
  if (alreadyAborted) return;
  const listSessions = (
    gateway as {
      listSessions?: () => Array<{
        workspaceId: string;
        runId: string;
        nodeId: string;
        attempt: number;
        itemKey?: string;
      }>;
    }
  ).listSessions;
  if (typeof listSessions === 'function') {
    const live = listSessions.call(gateway).some(
      (session) =>
        session.workspaceId === deps.config.workspaceId &&
        session.runId === params.runId &&
        session.nodeId === params.nodeId &&
        session.attempt === params.attempt &&
        (params.itemKey === undefined || (session.itemKey ?? '') === params.itemKey),
    );
    if (!live) return;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      gateway
        .captureStepShots({
          workspaceId: deps.config.workspaceId,
          runId: params.runId,
          nodeId: params.nodeId,
          attempt: params.attempt,
          ...(params.itemKey === undefined ? {} : { itemKey: params.itemKey }),
          status: 'aborted',
        })
        .catch(() => undefined),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, ABORT_SCREENSHOT_TIMEOUT_MS);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export async function finalizeAbortedNode(
  deps: Dependencies,
  params: FinalizeAbortParams,
): Promise<void> {
  // Coalesce concurrent close-outs for the same step: with parallel steps a single-node
  // abort does not take the run-level CAS, so two clicks would otherwise both stop the
  // container and publish a duplicate `node_aborted`.
  const key = `${params.runId}\u0000${params.nodeId}\u0000${params.itemKey ?? ''}\u0000${String(params.attempt)}`;
  let inFlight = abortFinalizations.get(deps);
  if (inFlight === undefined) {
    inFlight = new Map();
    abortFinalizations.set(deps, inFlight);
  }
  const existing = inFlight.get(key);
  if (existing !== undefined) return existing;
  let pending: Promise<void>;
  pending = finalizeAbortedNodeOnce(deps, params).finally(() => {
    if (inFlight.get(key) === pending) inFlight.delete(key);
  });
  inFlight.set(key, pending);
  return pending;
}

async function finalizeAbortedNodeOnce(
  deps: Dependencies,
  params: FinalizeAbortParams,
): Promise<void> {
  const { runId, nodeId, attempt, priorEvents, producedIds } = params;
  const now = params.now ?? Date.now();
  const nodeEvents = priorEvents.filter(
    (event) =>
      event.nodeId === nodeId &&
      event.attempt === attempt &&
      (params.itemKey === undefined ||
        event.itemKey === params.itemKey ||
        event.payload?.['itemKey'] === params.itemKey),
  );
  const startedTs =
    nodeEvents.filter((event) => event.kind === 'node_started').at(-1)?.ts ??
    params.startedAtMs;
  const pausedMs = Math.max(
    0,
    deps.sandbox.pausedMsByRun?.(runId, nodeId, attempt, params.itemKey) ?? 0,
  );
  const durationMs =
    typeof startedTs === 'number' && now >= startedTs
      ? Math.max(0, now - startedTs - pausedMs)
      : undefined;
  const recentActions = recentActionsOf(nodeEvents);

  // Abort the container first and read the metrics it flushes on SIGTERM. The usage on
  // canvas_events is empty for a live step, so writing the row before this captured zeroes
  // and won the unique (run,node,attempt) key against the container's real report.
  const containerUsage =
    params.jobId !== undefined && deps.sandbox.abortAndReadUsage !== undefined
      ? await deps.sandbox.abortAndReadUsage(params.jobId).catch(() => undefined)
      : undefined;
  const usage =
    containerUsage === undefined
      ? usageAtAbort(deps, priorEvents, runId, nodeId, attempt, producedIds, durationMs)
      : containerUsage.durationMs !== undefined || durationMs === undefined
        ? containerUsage
        : { ...containerUsage, durationMs };

  // Write the row after the container is gone: abort posts no callback, so without it an
  // aborted node would leave no result record at all. The unique (run,node,attempt) index
  // makes a repeated/racing abort idempotent.
  // Issue #52 A-3: grab the page at abort while the browser session still lives; best-effort,
  // skipped for a dead/aborted session and bounded by a short timeout so Stop cannot hang.
  await captureAbortedStepShot(deps, {
    runId,
    nodeId,
    attempt,
    ...(params.itemKey === undefined ? {} : { itemKey: params.itemKey }),
    priorEvents,
  });
  try {
    await deps.durableRunner?.runner?.sendSandboxResult?.({
      runId,
      nodeId,
      attempt,
      ...(params.itemKey === undefined ? {} : { itemKey: params.itemKey }),
      idempotencyKey:
        params.itemKey === undefined
          ? `sandbox-result:abort:${runId}:${nodeId}:${attempt}`
          : `sandbox-result:abort:${runId}:${nodeId}:${params.itemKey}:${attempt}`,
      status: 'aborted',
      artifacts: [],
      ...(usage === undefined ? {} : { usage }),
      error: params.error,
    });
  } catch {
    // Best effort: the terminal event and active-job cleanup still run.
  }

  // Adapters/fakes without the read-and-abort method keep the old kill path; when it is
  // present `abortAndReadUsage` already stopped and removed the container.
  if (params.jobId !== undefined && deps.sandbox.abortAndReadUsage === undefined) {
    await deps.sandbox.abortJob(params.jobId).catch(() => undefined);
    await deps.sandbox.killJob(params.jobId).catch(() => undefined);
  }
  await deps.browserGateway
    ?.releaseJobSession(
      deps.config.workspaceId,
      runId,
      nodeId,
      attempt,
      params.releaseReason,
      params.itemKey,
    )
    .catch(() => undefined);
  // Issue #93 P0-5: timeout/abort/run-stop close-out releases this owner's MCP stdio children
  // too; remote HTTP/SSE connections and other owners/items stay untouched.
  await releaseItemMcpStdio(deps, runId, nodeId, params.itemKey).catch(() => undefined);

  // Re-read the log before publishing: the container may have finished normally during the
  // SIGTERM grace (its `artifact_ready` arrived after the snapshot this close-out started
  // with), and publishing onto a stale view would overwrite a real terminal state with an
  // aborted zero. `browser-routes.ts` re-reads for the same reason.
  const latestEvents = await deps.eventBus.replayAfterSeq(runId, 0).catch(() => priorEvents);
  // Only this attempt's events decide whether to publish. A retried step keeps attempt 1's
  // terminal events in the log, and `usageFromEvents` does not filter by attempt: judging the
  // current attempt against them would suppress its abort (and its real usage) entirely.
  const attemptEvents = latestEvents.filter(
    (event) =>
      event.attempt === attempt &&
      (params.itemKey === undefined ||
        event.itemKey === params.itemKey ||
        event.payload?.['itemKey'] === params.itemKey),
  );
  // `node_aborted` is deliberately not a protected terminal here: during the grace window
  // `awaitSandboxResult` may already have emitted a usage-less `node_aborted`, and refusing
  // to publish over it would leave the run view showing zero.
  const produced = new Set(producedIds);
  const nonAbortTerminal = attemptEvents.some((event) => {
    // A step's success lands as `artifact_ready` on the artifact node it produced.
    if (event.kind === 'artifact_ready') return event.nodeId === nodeId || produced.has(event.nodeId);
    return (
      event.nodeId === nodeId && (event.kind === 'node_failed' || event.kind === 'node_skipped')
    );
  });
  const existingUsage = usageFromEvents(attemptEvents, nodeId, producedIds) !== undefined;
  const existingAttemptAborted = attemptEvents.some(
    (event) => event.nodeId === nodeId && event.kind === 'node_aborted',
  );
  // With real usage: publish even over a usage-less abort from the grace window. Without it:
  // only when this attempt has not emitted any node_aborted, so a plain duplicate is skipped.
  const shouldPublish =
    !nonAbortTerminal && !existingUsage && (usage !== undefined || !existingAttemptAborted);
  if (shouldPublish) {
    try {
      await deps.eventBus.publish(runId, {
        runId,
        nodeId,
        attempt,
        ...(params.itemKey === undefined ? {} : { itemKey: params.itemKey }),
        seq: 0,
        ts: now,
        kind: 'node_aborted',
        payload: {
          ...(params.itemKey === undefined ? {} : { itemKey: params.itemKey }),
          reason: params.reason,
          ...(recentActions.length === 0 ? {} : { recentActions }),
          ...(usage === undefined ? {} : { usage }),
        },
      });
    } catch {
      // Best effort: the active marker is still cleared below.
    }
  }

  try {
    await deps.repository.clearActiveJob?.(runId, nodeId, params.itemKey);
  } catch {
    // Best effort: a stale marker must not fail the abort response.
  }
}

/**
 * CAS claim for a run-level abort. Returns true only for the caller that flipped the run
 * out of a live state; a racing second caller gets false and does nothing.
 */
export async function claimRunAborted(deps: Dependencies, runId: string): Promise<boolean> {
  const query = deps.db
    .update(runs)
    .set({ status: 'aborted', updatedAt: new Date() })
    .where(and(eq(runs.id, runId), notInArray(runs.status, ['succeeded', 'failed', 'aborted'])));
  const returning = (query as unknown as { returning?: unknown }).returning;
  if (typeof returning === 'function') {
    const rows = await (
      query as unknown as {
        returning: (cols: { id: unknown }) => Promise<Array<Record<string, unknown>>>;
      }
    ).returning({ id: runs.id });
    return rows.length > 0;
  }
  // Older test doubles return a bare promise from `.where`; treat the write as claimed.
  await (query as unknown as PromiseLike<unknown>);
  return true;
}

/**
 * Stop a run and clean up everything it left live (Issue #203 shared helper).
 *
 * Returns `null` when the run does not exist in this workspace, an idempotent
 * `{ ok: true, status }` for a run that already ended, and `{ ok: true }` once an active run
 * has been atomically claimed and its live jobs, stdio children and decrypted secrets cleaned up.
 */
export async function abortRunById(
  deps: Dependencies,
  runId: string,
): Promise<AbortRunResponse | null> {
  const found = await deps.db
    .select()
    .from(runs)
    .where(and(eq(runs.id, runId), eq(runs.workspaceId, deps.config.workspaceId)))
    .limit(1);
  const runRow = found[0];
  if (runRow === undefined) return null;

  /*
   * A run that already ended must not be relabelled.
   *
   * Aborting is idempotent while a run is live — a second click, or two operators racing,
   * both mean "stop this" — but a run that already succeeded, failed or aborted is a
   * finished record. Rewriting `failed` to `aborted` erased *why* it failed: the canvas
   * stopped showing the upstream error and the history claimed a human stopped it. The
   * plan's "状态锁定 aborted 不被覆写" is the same rule from the other side.
   */
  const terminal = ['succeeded', 'failed', 'aborted'].includes(runRow.status);
  if (terminal) {
    const status = runRow.status as NonNullable<AbortRunResponse['status']>;
    return { ok: true, status };
  }

  // Atomic claim: of two racing stop requests exactly one wins the status flip and runs
  // the finalisation pass; the loser is a no-op. This is the same CAS the node route
  // uses, moved to the shared abort finalisation so a second click cannot publish a
  // duplicate `node_aborted` or write a second result row.
  const claimed = await claimRunAborted(deps, runId);
  if (!claimed) return { ok: true };

  // Once the status flips to aborted, every cleanup step must run even when a later step
  // (e.g. scheduler.send) rejects: a retry would see terminal status and skip cleanup forever.
  try {
    // Kill every live job: cancelling the event stops the *next* step from starting, but a
    // step already inside `waitForEvent` would otherwise leave its container running until
    // its own timeout. Query `activeJobs` rather than `sandboxResults` — a running job has
    // no result row yet, so reading `sandboxResults` left every live container alive.
    const liveJobs = await deps.db
      .select()
      .from(activeJobs)
      .where(eq(activeJobs.runId, runId));
    const priorEvents = await deps.eventBus.replayAfterSeq(runId, 0);
    const graph = (runRow.graphSnapshot ?? undefined) as GraphIR | undefined;
    const now = Date.now();
    const handled = new Set<string>();

    for (const live of liveJobs) {
      handled.add(live.nodeId);
      const startedAtMs =
        live.updatedAt instanceof Date ? live.updatedAt.getTime() : undefined;
      await finalizeAbortedNode(deps, {
        runId,
        nodeId: live.nodeId,
        attempt: live.attempt,
        ...(live.itemKey === '' ? {} : { itemKey: live.itemKey }),
        reason: 'run_aborted',
        error: 'run aborted',
        releaseReason: 'run_aborted',
        jobId: live.jobId,
        priorEvents,
        producedIds: producedArtifactIds(graph, live.nodeId),
        ...(startedAtMs === undefined ? {} : { startedAtMs }),
        now,
      });
    }

    // A step that is mid-flight but has no sandbox job — a light step, which runs in-process
    // — leaves no `active_jobs` row, so the loop above found nothing to stop and the node
    // stayed `running` on a run whose badge already said `aborted`. `cancelOn` halts the
    // orchestration without running any handler of its own, so the terminal event has to be
    // written here; the interpreter can never get the chance.
    //
    // Derived from the log rather than from `node_executions`: the last phase-defining event
    // is what the canvas reads, and that is the same rule used everywhere else.
    const lastSeqFor = new Map<string, { attempt: number }>();
    for (const event of priorEvents) lastSeqFor.set(event.nodeId, { attempt: event.attempt });
    const inFlight = inFlightNodesFromEvents(priorEvents, graph);
    for (const nodeId of inFlight) {
      if (handled.has(nodeId)) continue;
      const producedIds = producedArtifactIds(graph, nodeId);
      const attempt = lastSeqFor.get(nodeId)?.attempt ?? 1;
      if (nodeReachedTerminal(priorEvents, nodeId, producedIds, attempt)) continue;
      await finalizeAbortedNode(deps, {
        runId,
        nodeId,
        attempt,
        reason: 'run_aborted',
        error: 'run aborted',
        releaseReason: 'run_aborted',
        priorEvents,
        producedIds,
        now,
      });
    }

    // Broadcast the cancel event the function's `cancelOn` matches on.
    if (deps.scheduler?.runtime !== undefined) {
      await deps.scheduler.runtime.send({ name: RUN_ABORTED_EVENT, data: { runId } });
    }

    return { ok: true };
  } finally {
    // Issue #93 P0-5: `cancelOn` also bypasses the run function's `finally`, so release this
    // run's stdio children here; remote HTTP/SSE connections and other runs stay untouched.
    try {
      await deps.mcpExecution?.closeStdioForRun?.(runId).catch(() => undefined);
    } catch {
      // Cleanup is best-effort; never mask the original abort error.
    }
    // Issue #33 WP5: `cancelOn` halts the run function without running its own handler, so its
    // `finally` may never clear the registry. Drop this run's decrypted secrets here, now that
    // every node has been finalised and no further plaintext-bearing event can be produced.
    clearRunSecrets(runId);
  }
}

/**
 * Validate this run's browser-account overrides before anything is frozen or triggered.
 *
 * Each per-run pick must name a real account in the current workspace whose login state is
 * usable. Returning a readable Chinese reason (instead of letting the browser step silently
 * fall back to the implicit site session) is what makes the 400 actionable for the operator.
 */
/** The registrable domains a browser step declares it targets (P1-3), mirroring preflight. */
function stepTargetDomains(node: GraphIR['nodes'][number]): string[] {
  if (node.nodeType !== 'step') return [];
  const config = (node as { config?: Record<string, unknown> }).config ?? {};
  const hosts: string[] = [];
  for (const key of ['targetUrl', 'url'] as const) {
    const raw = config[key];
    if (typeof raw === 'string' && raw.trim() !== '') hosts.push(raw.trim());
  }
  for (const key of ['domainBindings', 'allowedDomains'] as const) {
    const raw = config[key];
    if (Array.isArray(raw)) for (const entry of raw) if (typeof entry === 'string') hosts.push(entry);
  }
  const out: string[] = [];
  for (const host of hosts) {
    const domain = registrableDomain(host);
    if (domain !== null && !out.includes(domain)) out.push(domain);
  }
  return out;
}

/** Whether an account is bound to a registrable domain (P1-3). */
function accountCoversDomain(
  account: { profileKey: string; domainBindings?: readonly string[]; legacyAuto?: boolean },
  domain: string,
): boolean {
  const hosts: string[] = [...(account.domainBindings ?? [])];
  if (account.legacyAuto === true && account.profileKey.startsWith('auto.')) {
    hosts.push(account.profileKey.slice('auto.'.length));
  }
  for (const host of hosts) {
    const d = registrableDomain(host.trim());
    if (d === domain) return true;
  }
  return false;
}

export function validateAccountSelections(
  graph: GraphIR,
  accounts: readonly {
    profileKey: string;
    alias: string;
    status: 'active' | 'expired' | 'pending_login';
    expiresAt?: string;
    /** Bound site domains (P1-3 domain-coverage check). */
    domainBindings?: readonly string[];
    /** Legacy `auto.<domain>` rows carry their site in the profileKey. */
    legacyAuto?: boolean;
  }[],
  selections: Record<string, unknown> | undefined,
  now: number,
): string | null {
  if (selections === undefined) return null;
  const byKey = new Map(accounts.map((account) => [account.profileKey, account]));
  for (const [nodeId, rawKey] of Object.entries(selections)) {
    if (typeof rawKey !== 'string' || rawKey.trim() === '') {
      return `步骤 ${nodeId} 的网站账号选择无效`;
    }
    const profileKey = rawKey.trim();
    const node = graph.nodes.find((candidate) => candidate.id === nodeId);
    if (node === undefined || node.nodeType !== 'step') {
      return `步骤 ${nodeId} 不存在，无法为其指定网站账号`;
    }
    const account = byKey.get(profileKey);
    if (account === undefined) {
      return `为步骤「${node.label}」指定的网站账号 ${profileKey} 不存在或已被删除，请重新选择`;
    }
    if (account.status === 'pending_login') {
      return `网站账号「${account.alias}」尚未登录，请先完成交互式登录后再运行`;
    }
    if (account.status !== 'active') {
      return `网站账号「${account.alias}」登录态已过期，请重新登录后再运行`;
    }
    // P1-3: when the node declares a target site, the chosen account must belong to it, so a
    // cross-site same-named account can never be handed to the wrong step.
    const targetDomains = stepTargetDomains(node);
    if (targetDomains.length > 0) {
      const covers = targetDomains.some((domain) => accountCoversDomain(account, domain));
      if (!covers) {
        return `为步骤「${node.label}」选择的网站账号「${account.alias}」不属于该步骤的目标站点，请重新选择`;
      }
    }
    if (account.expiresAt !== undefined && account.expiresAt !== '') {
      const ms = Date.parse(account.expiresAt);
      if (Number.isFinite(ms) && ms <= now) {
        return `网站账号「${account.alias}」登录态已过期，请重新登录后再运行`;
      }
    }
  }
  return null;
}

/**
 * Fold this run's browser-account overrides into the graph snapshot.
 *
 * Returns a new graph; the draft is left untouched (the same contract as
 * {@link applyEntryInputs}). The override lands on the step's `config.browserProfileKey`, which
 * is exactly what the executor resolves, so it wins over the step's unbound / default binding
 * for this run only. Keeping it in the frozen snapshot is also what preserves the choice when
 * the same run is rerun or a node is retried.
 */
export function applyAccountSelections(
  graph: GraphIR,
  selections: Record<string, unknown> | undefined,
): GraphIR {
  if (selections === undefined) return graph;
  const overrides = new Map<string, string>();
  for (const [nodeId, rawKey] of Object.entries(selections)) {
    if (typeof rawKey === 'string' && rawKey.trim() !== '') overrides.set(nodeId, rawKey.trim());
  }
  if (overrides.size === 0) return graph;
  const nodes = graph.nodes.map((node) => {
    if (node.nodeType !== 'step') return node;
    const key = overrides.get(node.id);
    if (key === undefined) return node;
    return { ...node, config: { ...(node.config ?? {}), browserProfileKey: key } };
  });
  return { ...graph, nodes };
}

/**
 * Fold this run's entry values into the graph snapshot.
 *
 * Returns a new graph; the draft is left untouched. An input for a node that is not an entry
 * (it has a producing step) is dropped rather than applied: the node's value comes from that
 * step, and honouring a caller-supplied value would let a run ignore its own producer.
 */
export function applyEntryInputs(
  graph: GraphIR,
  entryInputs: Record<string, SourceInput> | undefined,
): GraphIR {
  if (entryInputs === undefined) return graph;
  const produced = new Set(
    graph.edges
      .filter((edge) => edge.direction === 'step_to_artifact')
      .map((edge) => edge.target),
  );

  const nodes = graph.nodes.map((node) => {
    if (node.nodeType !== 'artifact' || produced.has(node.id)) return node;
    const input = entryInputs[node.id];
    if (input === undefined) return node;
    return {
      ...node,
      sourceInput: mergeSourceInput(node.sourceInput, { kind: 'setSourceInput', nodeId: node.id, ...input }),
    };
  });

  return { ...graph, nodes };
}

/** One batched snapshot of the model catalogue and readiness the run gate reasons about. */
async function loadRunModelCatalog(
  catalog: NonNullable<Dependencies['catalog']>,
  stepNeeds: SkillDerivedStepNeeds,
): Promise<{ catalog: RunModelCatalog; readySet: ModelReadySet }> {
  const [providers, models, defaults] = await Promise.all([
    catalog.listProviders(),
    catalog.listModels(),
    catalog.readDefaults(),
  ]);
  const providerEnabled = new Map<string, boolean>(
    providers.map((provider: ProviderView) => [provider.id, provider.enabled]),
  );
  const runModels: RunModelCatalogEntry[] = models.map((model: ModelView) => ({
    modelId: model.id,
    modelKey: model.modelKey,
    displayName: model.displayName,
    kind: model.kind,
    providerId: model.providerId,
    providerName: model.providerName,
    protocol: model.protocol,
    enabled: model.enabled,
    ...(providerEnabled.has(model.providerId)
      ? { providerEnabled: providerEnabled.get(model.providerId) }
      : {}),
    capabilities: model.capabilities,
    defaults: model.defaults,
    visionState: model.visionState,
  }));
  const runDefaults: RunModelCatalog['defaults'] = {
    ...(typeof defaults.llmModelId === 'string' && defaults.llmModelId !== ''
      ? { llm: defaults.llmModelId }
      : {}),
    ...(typeof defaults.imageModelId === 'string' && defaults.imageModelId !== ''
      ? { image: defaults.imageModelId }
      : {}),
  };
  const readySet = await catalog.ready(runModels.map((model) => model.modelId));
  return {
    catalog: {
      models: runModels,
      defaults: runDefaults,
      ...(stepNeeds.imageStepIds.length === 0 ? {} : { imageStepIds: stepNeeds.imageStepIds }),
      ...(stepNeeds.visionStepIds.length === 0 ? {} : { visionStepIds: stepNeeds.visionStepIds }),
    },
    readySet,
  };
}

/**
 * Release the MCP stdio children one finished sandbox job/item opened (Issue #93).
 *
 * The runtime now isolates every stdio child by its owner
 * `(workspace, server, runId, nodeId, itemKey ?? '__step__')`; `closeStdioForJob` closes only
 * those owner-owned stdio children. It never calls the administrative `close(serverId)`, which
 * would kill remote HTTP/SSE connections shared across runs and other owners' stdio children.
 * Best-effort: a stale handle must never fail the result write or abort response.
 */
async function releaseItemMcpStdio(
  deps: Dependencies,
  runId: string,
  nodeId: string,
  itemKey: string | undefined,
): Promise<void> {
  const execution = deps.mcpExecution;
  if (execution === undefined) return;
  if (typeof execution.closeStdioForJob !== 'function') return;
  await execution
    .closeStdioForJob({
      runId,
      nodeId,
      ...(itemKey === undefined || itemKey === '' ? {} : { itemKey }),
    })
    .catch(() => undefined);
}

/* ------------------------------------------------------- MCP reachability probe (Issue #89 R1) */

const DEFAULT_MCP_PROBE_TIMEOUT_MS = 3000;
const DEFAULT_MCP_PROBE_CACHE_TTL_MS = 20_000;

interface McpProbeOutcome {
  reachable: boolean;
  reason?: string;
}

interface McpProbeCacheEntry extends McpProbeOutcome {
  expiresAt: number;
}

/** Per-deps short-lived probe cache (workspace + serverId + version keyed). */
const mcpProbeCaches = new WeakMap<Dependencies, Map<string, McpProbeCacheEntry>>();

function positiveNumberOption(...candidates: Array<unknown>): number | undefined {
  for (const candidate of candidates) {
    if (typeof candidate === 'number' && Number.isFinite(candidate) && candidate > 0) {
      return candidate;
    }
  }
  return undefined;
}

function mcpProbeSettings(deps: Dependencies): {
  timeoutMs: number;
  cacheTtlMs: number;
  now: () => number;
} {
  const options = deps.mcpPreflightProbeOptions;
  const timeoutMs =
    positiveNumberOption(
      options?.timeoutMs,
      Number(process.env['SECONDLOOP_MCP_PREFLIGHT_TIMEOUT_MS']),
    ) ?? DEFAULT_MCP_PROBE_TIMEOUT_MS;
  const cacheTtlMs =
    positiveNumberOption(
      options?.cacheTtlMs,
      Number(process.env['SECONDLOOP_MCP_PREFLIGHT_CACHE_TTL_MS']),
    ) ?? DEFAULT_MCP_PROBE_CACHE_TTL_MS;
  return { timeoutMs, cacheTtlMs, now: options?.now ?? Date.now };
}

function withProbeTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      const error = new Error('MCP reachability probe timed out');
      (error as Error & { code?: string }).code = 'ETIMEDOUT';
      error.name = 'TimeoutError';
      reject(error);
    }, timeoutMs);
    timer.unref?.();
  });
  return Promise.race([promise, timeoutPromise]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

/**
 * One lightweight connect + listTools probe for a referenced, enabled MCP server.
 *
 * Outcomes (reachable or not) are cached for a very short TTL keyed by workspace + server id +
 * config version, so double-clicking 运行 does not re-dial every time while first/expired checks
 * always hit the wire. The connection is closed in `finally` — including a connect that resolves
 * after the timeout — so a stdio child can never be orphaned by cancellation.
 */
async function probeMcpServerReachability(
  deps: Dependencies,
  record: McpServerRecord,
  settings: { timeoutMs: number; cacheTtlMs: number; now: () => number },
): Promise<McpProbeOutcome> {
  const execution = deps.mcpExecution;
  if (execution === undefined) return { reachable: true };
  let cache = mcpProbeCaches.get(deps);
  if (cache === undefined) {
    cache = new Map();
    mcpProbeCaches.set(deps, cache);
  }
  const key = `${record.workspaceId}\u0000${record.id}\u0000${String(record.version)}`;
  const nowMs = settings.now();
  const cached = cache.get(key);
  if (cached !== undefined && cached.expiresAt > nowMs) {
    return cached.reachable
      ? { reachable: true }
      : { reachable: false, ...(cached.reason === undefined ? {} : { reason: cached.reason }) };
  }
  // Drop stale entries opportunistically so the per-process map cannot grow without bound.
  for (const [entryKey, entry] of cache) {
    if (entry.expiresAt <= nowMs) cache.delete(entryKey);
  }

  let client: McpClientPort | null = null;
  const operation = (async () => {
    const connected = await execution.connect(record);
    client = connected;
    await connected.listTools();
    return connected;
  })();
  let outcome: McpProbeOutcome;
  try {
    await withProbeTimeout(operation, settings.timeoutMs);
    outcome = { reachable: true };
  } catch (error) {
    // The timed-out connect may still resolve later; close whatever it eventually returns.
    void operation
      .then(async (lateClient) => {
        await lateClient.close().catch(() => undefined);
        await execution.close(record.id).catch(() => undefined);
      })
      .catch(() => undefined);
    outcome = { reachable: false, reason: describeMcpFailureForOperator(error) };
  } finally {
    const active = client as McpClientPort | null;
    if (active !== null) await active.close().catch(() => undefined);
    await execution.close(record.id).catch(() => undefined);
  }
  cache.set(key, {
    ...outcome,
    expiresAt: settings.now() + settings.cacheTtlMs,
  });
  return outcome;
}

/**
 * The assembled inputs for both halves of the `POST /api/runs` MCP gate: deterministic
 * `kind:'mcp'` steps (availability + structural drift against the frozen snapshot) and
 * `kind:'skill'` dynamic server mounts (availability only — a whole-server mount has no frozen
 * per-tool schema, so a `toolListHash` change never blocks).
 */
interface LoadedMcpPreflight {
  deterministic: McpPreflightInput | null;
  agentic: McpAgenticPreflightInput | null;
}

/**
 * Assemble the MCP preflight input for the `POST /api/runs` gate (Issue #89 3A / Issue #93).
 *
 * Returns `null` when MCP is not wired or the graph references no MCP step or mount, so the gate
 * is a no-op for every graph without MCP. The baseline is the last run's frozen `mcp_snapshot`
 * for this graph; when none exists the current state doubles as baseline (no phantom drift).
 */
export async function loadMcpPreflightInput(
  deps: Dependencies,
  graph: GraphIR,
): Promise<LoadedMcpPreflight | null> {
  const store = deps.mcpServerStore;
  const catalog = deps.mcpCatalog;
  if (store === undefined || catalog === undefined) return null;

  const steps: McpPreflightStep[] = [];
  const mounts: McpPreflightServerMount[] = [];
  for (const node of graph.nodes) {
    if (node.nodeType !== 'step') continue;
    if (node.kind === 'mcp' && node.mcp !== undefined) {
      steps.push({
        nodeId: node.id,
        nodeLabel: node.label,
        serverId: node.mcp.serverId,
        toolName: node.mcp.toolName,
        arguments: node.mcp.arguments ?? {},
      });
      continue;
    }
    // Issue #93: a skill step's dynamic mounts are availability-checked, never drift-checked.
    if (node.kind === 'skill' && node.mcpServers !== undefined && node.mcpServers.length > 0) {
      for (const mount of node.mcpServers) {
        mounts.push({
          nodeId: node.id,
          nodeLabel: node.label,
          serverId: mount.serverId,
          ...(mount.allowedTools === undefined ? {} : { allowedTools: [...mount.allowedTools] }),
        });
      }
    }
  }
  if (steps.length === 0 && mounts.length === 0) return null;

  const workspaceId = deps.config.workspaceId;
  const serverIds = [
    ...new Set([...steps.map((step) => step.serverId), ...mounts.map((mount) => mount.serverId)]),
  ];
  const records = new Map<string, McpServerRecord | null>();
  await Promise.all(
    serverIds.map(async (serverId) => {
      records.set(serverId, await store.describe(workspaceId, serverId).catch(() => null));
    }),
  );

  // Credential readiness is part of availability: read the environment keys once, then check
  // every credential slot by its own backing store. A vault-backed slot is satisfied by a
  // filled vault row — never by the environment store — so vault-stored MCP secrets are not
  // falsely reported as missing env vars.
  const environment = deps.environment;
  const envMetas =
    environment !== undefined && typeof environment.list === 'function'
      ? await environment.list().catch(() => [])
      : null;
  const filledEnvKeys =
    envMetas === null
      ? null
      : new Set(
          (Array.isArray(envMetas) ? envMetas : [])
            .filter((meta) => meta?.filled !== false && typeof meta?.key === 'string')
            .map((meta) => meta.key),
        );
  const isVaultFilled = async (
    targetWorkspaceId: string,
    vaultId: string | undefined,
  ): Promise<boolean> => {
    if (vaultId === undefined || vaultId.trim() === '') return false;
    if (deps.secretVault === undefined) return false;
    const description = await deps.secretVault
      .describe(targetWorkspaceId, vaultId)
      .catch(() => null);
    return description?.filled === true;
  };
  const missingEnvByServer = new Map<string, string[]>();
  const missingCredentialsByServer = new Map<string, string[]>();
  for (const serverId of serverIds) {
    const record = records.get(serverId) ?? null;
    if (record === null) continue;
    const missingEnv: string[] = [];
    const missingCredentials: string[] = [];
    const headersRefs =
      record.config.transport === 'stdio' ? undefined : record.config.headersRefs;
    for (const slot of record.credentialRefs ?? []) {
      if (slot.slot.startsWith('env:')) {
        const key = slot.slot.slice('env:'.length);
        if (key === '') continue;
        if (slot.kind === 'vault') {
          if (!(await isVaultFilled(workspaceId, slot.vaultId))) missingEnv.push(key);
        } else {
          // Readiness is judged on the SOURCE env key: an alias slot (`env:TARGET` + `envKey:
          // SOURCE`) is ready only when SOURCE is filled in the workspace env store.
          const sourceKey = slot.envKey ?? key;
          if (filledEnvKeys !== null && !filledEnvKeys.has(sourceKey)) {
            missingEnv.push(sourceKey);
          }
        }
        continue;
      }
      if (slot.slot.startsWith('header:')) {
        const headerName = slot.slot.slice('header:'.length);
        if (slot.kind === 'vault') {
          if (!(await isVaultFilled(workspaceId, slot.vaultId))) {
            missingCredentials.push(`请求头「${headerName}」`);
          }
        } else {
          const ref = headersRefs?.[headerName];
          if (ref?.kind === 'env') {
            if (filledEnvKeys !== null && !filledEnvKeys.has(ref.key)) missingEnv.push(ref.key);
          } else if (filledEnvKeys !== null) {
            // An env-backed header slot whose env key cannot be resolved is not ready.
            missingCredentials.push(`请求头「${headerName}」`);
          }
        }
      }
      // OAuth slots are judged by the connection status below: needs-auth / expired block.
    }
    if (missingEnv.length > 0) missingEnvByServer.set(serverId, missingEnv);
    if (missingCredentials.length > 0) missingCredentialsByServer.set(serverId, missingCredentials);
  }

  const metadata = new Map<
    string,
    {
      record: McpServerRecord | null;
      oauthStatus: McpPreflightServerState['oauthStatus'];
      missingCredentials: string[];
    }
  >();
  for (const serverId of serverIds) {
    const record = records.get(serverId) ?? null;
    let oauthStatus: McpPreflightServerState['oauthStatus'];
    const missingCredentials = [...(missingCredentialsByServer.get(serverId) ?? [])];
    if (
      record !== null &&
      record.config.transport !== 'stdio' &&
      record.config.oauthConnectionId !== undefined
    ) {
      const conn = await deps.mcpOAuthStore
        ?.describe(workspaceId, record.config.oauthConnectionId)
        .catch(() => null);
      if (conn !== null && conn !== undefined) oauthStatus = conn.status;
      else missingCredentials.push('OAuth 授权连接');
    }
    metadata.set(serverId, { record, oauthStatus, missingCredentials });
  }

  // Probe every referenced, enabled server that is not already deterministically blocked by a
  // missing credential / OAuth state, concurrently so one slow host cannot serialize the gate.
  const probeSettings = mcpProbeSettings(deps);
  const probes = new Map<string, McpProbeOutcome>();
  await Promise.all(
    serverIds.map(async (serverId) => {
      const entry = metadata.get(serverId);
      const record = entry?.record ?? null;
      if (record === null || !record.enabled) return;
      if ((missingEnvByServer.get(serverId)?.length ?? 0) > 0) return;
      if ((entry?.missingCredentials.length ?? 0) > 0) return;
      if (entry?.oauthStatus !== undefined && entry.oauthStatus !== 'authorized') return;
      probes.set(serverId, await probeMcpServerReachability(deps, record, probeSettings));
    }),
  );

  const servers: McpPreflightServerState[] = [];
  const tools: McpPreflightToolState[] = [];
  for (const serverId of serverIds) {
    const entry = metadata.get(serverId);
    const record = entry?.record ?? null;
    const oauthStatus = entry?.oauthStatus;
    const missingCredentials = entry?.missingCredentials ?? [];
    const probe = probes.get(serverId);
    servers.push({
      serverId,
      ...(record === null ? { missing: true } : { name: record.name, enabled: record.enabled }),
      ...(oauthStatus === undefined ? {} : { oauthStatus }),
      ...(missingEnvByServer.has(serverId)
        ? { missingEnvKeys: missingEnvByServer.get(serverId) }
        : {}),
      ...(missingCredentials.length > 0
        ? { missingCredentialSlots: missingCredentials }
        : {}),
      ...(probe === undefined || probe.reachable
        ? {}
        : {
            unreachable: true,
            ...(probe.reason === undefined ? {} : { unreachableReason: probe.reason }),
          }),
    });

    const serverSteps = steps.filter((step) => step.serverId === serverId);
    let detailed: Awaited<ReturnType<typeof catalog.listToolsDetailed>> | undefined;
    for (const step of serverSteps) {
      const schema = await catalog
        .getToolSchema(workspaceId, serverId, step.toolName)
        .catch(() => null);
      if (schema === null) continue;
      detailed = detailed ?? (await catalog.listToolsDetailed(workspaceId, serverId).catch(() => []));
      const view = detailed.find((entry) => entry.name === step.toolName);
      const signature = mcpToolSchemaSignature(schema.inputSchema);
      tools.push({
        serverId,
        toolName: step.toolName,
        enabled: view?.enabled ?? true,
        schemaHash: signature.schemaHash,
        requiredParamsHash: signature.requiredParamsHash,
        inputSchema: schema.inputSchema,
      });
    }
  }

  const snapshot = steps.length === 0 ? null : await loadLatestMcpSnapshot(deps, graph.graphId);
  return {
    deterministic:
      steps.length === 0
        ? null
        : { steps, servers, tools, ...(snapshot === null ? {} : { snapshot }) },
    agentic: mounts.length === 0 ? null : { mounts, servers },
  };
}

/** The most recent run's frozen `mcp_snapshot` for a graph, or null when none exists yet. */
async function loadLatestMcpSnapshot(
  deps: Dependencies,
  graphId: string,
): Promise<RunMcpSnapshotV1 | null> {
  const rows = await deps.db
    .select({ mcpSnapshot: runs.mcpSnapshot })
    .from(runs)
    .where(
      and(
        eq(runs.workspaceId, deps.config.workspaceId),
        eq(runs.graphId, graphId),
        isNotNull(runs.mcpSnapshot),
      ),
    )
    .orderBy(desc(runs.createdAt))
    .limit(1);
  const value = rows[0]?.mcpSnapshot;
  if (value === null || value === undefined) return null;
  const candidate = value as Partial<RunMcpSnapshotV1>;
  return candidate.version === 1 && Array.isArray(candidate.servers)
    ? (candidate as RunMcpSnapshotV1)
    : null;
}

type ModelOverrideValidation =
  | { ok: true; overrides?: StartRunModelOverrides }
  | { ok: false; message: string };

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Validate `StartRunRequest.modelOverrides` before it can touch the run graph view.
 *
 * Only existing step ids and slots the step actually resolves may be overridden, and every
 * replacement must be enabled, ready and of the matching kind. Invalid payloads answer 422
 * with a readable Chinese line instead of silently being ignored or failing mid-run.
 */
function validateModelOverrides(params: {
  graph: GraphIR;
  raw: unknown;
  catalog: RunModelCatalog;
  readySet: ModelReadySet;
}): ModelOverrideValidation {
  const { graph, raw, catalog, readySet } = params;
  if (raw === undefined) return { ok: true };
  if (!isPlainRecord(raw)) {
    return {
      ok: false,
      message: 'modelOverrides 必须是 { 步骤ID: { llmModelId?, imageModelId? } } 形式的对象',
    };
  }
  const base = resolveRunModels(graph, catalog, readySet);
  const modelsById = new Map(catalog.models.map((entry) => [entry.modelId, entry]));
  const readiness = new Map<string, ModelReadiness>();
  if (typeof (readySet as ReadonlyMap<string, ModelReadiness>).get === 'function') {
    for (const [ref, reading] of readySet as ReadonlyMap<string, ModelReadiness>) {
      readiness.set(ref, reading);
    }
  } else {
    for (const reading of readySet as readonly ModelReadiness[]) {
      readiness.set(reading.ref, reading);
    }
  }

  const slotKeys: ReadonlyArray<['llm' | 'image', 'llmModelId' | 'imageModelId', string]> = [
    ['llm', 'llmModelId', '语言模型'],
    ['image', 'imageModelId', '生图模型'],
  ];
  const allowedKeys = new Set<string>(slotKeys.map(([, key]) => key));
  const normalized: StartRunModelOverrides = {};

  for (const [stepId, value] of Object.entries(raw)) {
    const resolvedStep = base.byStepId[stepId];
    if (resolvedStep === undefined) {
      return { ok: false, message: `modelOverrides 指向的步骤「${stepId}」不存在于当前工作流` };
    }
    if (!isPlainRecord(value)) {
      return { ok: false, message: `步骤「${resolvedStep.stepLabel}」的 modelOverrides 必须是对象` };
    }
    const keys = Object.keys(value);
    if (keys.length === 0) {
      return {
        ok: false,
        message: `步骤「${resolvedStep.stepLabel}」的 modelOverrides 至少需要指定 llmModelId 或 imageModelId`,
      };
    }
    for (const key of keys) {
      if (!allowedKeys.has(key)) {
        return {
          ok: false,
          message: `步骤「${resolvedStep.stepLabel}」的 modelOverrides 包含不支持的槽位「${key}」`,
        };
      }
    }
    const override: StepModelOverride = {};
    for (const [slot, key, slotLabel] of slotKeys) {
      const rawId = value[key];
      if (rawId === undefined) continue;
      if (typeof rawId !== 'string' || rawId.trim() === '') {
        return {
          ok: false,
          message: `步骤「${resolvedStep.stepLabel}」的${slotLabel}模型 ID 必须是非空字符串`,
        };
      }
      const modelId = rawId.trim();
      if (resolvedStep[slot] === undefined) {
        return {
          ok: false,
          message: `步骤「${resolvedStep.stepLabel}」没有${slotLabel}槽位，不能覆盖`,
        };
      }
      const entry = modelsById.get(modelId);
      if (entry === undefined) {
        return {
          ok: false,
          message: `步骤「${resolvedStep.stepLabel}」选择的${slotLabel}模型「${modelId}」不存在`,
        };
      }
      if (entry.kind !== slot) {
        return {
          ok: false,
          message: `模型「${entry.displayName}」的类型与步骤「${resolvedStep.stepLabel}」的${slotLabel}槽位不匹配`,
        };
      }
      if (!entry.enabled) {
        return {
          ok: false,
          message: `模型「${entry.displayName}」已停用，不能作为本次运行的替换模型`,
        };
      }
      if (entry.providerEnabled === false) {
        return {
          ok: false,
          message: `模型「${entry.displayName}」所在的渠道「${entry.providerName}」已停用，不能作为本次运行的替换模型`,
        };
      }
      const reading = readiness.get(modelId);
      if (reading === undefined || !reading.ok) {
        const detail = reading?.message ?? '模型当前未就绪';
        return {
          ok: false,
          message: `步骤「${resolvedStep.stepLabel}」选择的${slotLabel}模型「${entry.displayName}」未就绪：${detail}`,
        };
      }
      override[key] = modelId;
    }
    normalized[stepId] = override;
  }

  return Object.keys(normalized).length === 0
    ? { ok: true }
    : { ok: true, overrides: normalized };
}

/**
 * Resolve `{{param:key}}` tokens in trusted entry text against the run's frozen blackboard.
 *
 * Only explicitly referenced **non-sensitive** parameters are expanded; a secret, missing or
 * empty value keeps its literal token (`interpolate` yields the token plus a warning), so a
 * sensitive plaintext can never land in an entry file, its summary or its `inputHash`.
 */
function interpolateNonSecretParams(text: string, blackboard: BlackboardSnapshot): string {
  if (!text.includes('{{')) return text;
  const normalized = normalizeBlackboard(blackboard);
  const secretKeys = secretParamKeys(normalized);
  return interpolate(text, {
    resolveParam: (key) => {
      if (secretKeys.has(key)) return undefined;
      if (!Object.prototype.hasOwnProperty.call(normalized.entries, key)) return undefined;
      const value = normalized.entries[key];
      if (typeof value === 'string') return value;
      if (typeof value === 'number' || typeof value === 'boolean') return String(value);
      if (value === null || value === undefined) return undefined;
      return JSON.stringify(value);
    },
  }).text;
}

/**
 * Recursively resolve non-sensitive `{{param:key}}` tokens in a JSON entry value's string leaves.
 * Arrays and **plain** objects are rebuilt with the same shape; a non-plain object (e.g. `Date`,
 * `Map`, a class instance) and every non-string primitive (number/boolean/null/undefined) are
 * kept untouched so types never drift. A `__proto__` key is written as an own data property
 * via `Object.defineProperty` (never the prototype setter) so it cannot pollute the rebuilt
 * object's prototype. Each original string leaf is visited once, so a substituted value that
 * itself contains `{{param:...}}` is never re-scanned (single-pass, no double interpolation).
 */
function interpolateJsonValue(
  value: unknown,
  blackboard: BlackboardSnapshot,
  seen: WeakSet<object> = new WeakSet(),
): unknown {
  if (typeof value === 'string') return interpolateNonSecretParams(value, blackboard);
  if (Array.isArray(value)) {
    if (seen.has(value)) return value;
    seen.add(value);
    const out = value.map((item) => interpolateJsonValue(item, blackboard, seen));
    seen.delete(value);
    return out;
  }
  if (value !== null && typeof value === 'object') {
    const proto = Object.getPrototypeOf(value);
    // Only plain objects (Object.prototype or null prototype) are rebuilt; a Date or other
    // non-plain object is kept by reference so a later JSON.stringify still sees its real value.
    if (proto !== Object.prototype && proto !== null) return value;
    if (seen.has(value)) return value;
    seen.add(value);
    const out: Record<string, unknown> = proto === null ? Object.create(null) : {};
    for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
      Object.defineProperty(out, key, {
        value: interpolateJsonValue(nested, blackboard, seen),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    seen.delete(value);
    return out;
  }
  return value;
}

/**
 * Turn every entry artifact's `sourceInput` into a stored artifact.
 *
 * An entry artifact is where a run begins: it has no producing step, so its value lives in the
 * node's `sourceInput` rather than in an `artifacts` row. Without writing that value out, the
 * first step reads an empty slot and the chain runs on nothing — which is what a run reported
 * as `{"error":"no topic"}` before this existed.
 *
 * The row goes through the same `recordArtifact` path a step uses, so an entry is a first-class
 * cache entry too: previewable, downloadable and matchable by `pickArtifactRow`.
 */
async function seedEntryArtifacts(
  deps: Dependencies,
  runId: string,
  graph: GraphIR,
  blackboard: BlackboardSnapshot,
): Promise<void> {
  const produced = new Set(
    graph.edges
      .filter((edge) => edge.direction === 'step_to_artifact')
      .map((edge) => edge.target),
  );

  for (const node of graph.nodes) {
    if (node.nodeType !== 'artifact') continue;
    // Only entries: an artifact filled by a step is produced during the walk.
    if (produced.has(node.id)) continue;
    const input = node.sourceInput;
    if (input === undefined) continue;

    const body = await encodeEntryBody(deps, node.dataType.media, input, blackboard);
    if (body === null) continue;

    const key = `runs/${runId}/${node.id}-source.${MEDIA_EXTENSIONS[body.type]}`;
    const storageUri = await deps.storage.putObject(key, body.bytes, body.contentType);

    const artifact: ArtifactEnvelope = {
      artifactId: randomUUID(),
      runId,
      nodeId: node.id,
      attempt: 1,
      // An entry has no upstream, so its identity is its own content. The blackboard hash is
      // deliberately not folded in: editing a blackboard entry should not stale the value a
      // human typed straight into a card. A multi-attachment entry's bytes are the packed
      // bundle, so this hash covers the text and every attachment in one value.
      inputHash: createHash('sha256').update(new Uint8Array(body.bytes)).digest('hex'),
      type: body.type,
      summary: body.summary,
      storageUri,
      sizeBytes: body.bytes.byteLength,
      origin: 'run',
    };
    // A JSON list entry used as an element source needs its `items` too; derive them from the
    // body we just stored so the row is consistent with a produced list.
    await deps.recordArtifact(await hydrateListArtifactItems(deps, node, artifact));
  }
}

/** A short, safe file name for an attachment stored inside the entry bundle. */
function sanitizeAttachmentName(name: string | undefined, index: number, attachmentAssetUri: string): string {
  const base = name?.trim();
  if (base !== undefined && base !== '') {
    // Strip any directory part and unsafe characters; the archive name becomes a path. Keep
    // the original extension so a downstream unzip still sees the right file type.
    const leaf = base.split(/[\\/]/u).pop() ?? base;
    const safe = leaf.replace(/[^\p{L}\p{N}._-]+/gu, '_');
    if (safe !== '' && safe !== '.' && safe !== '..') return safe;
  }
  // The fallback extension must come from the *file name* (the last path segment), not the
  // whole URI: a directory with a dot (`foo.bar/attachment`) would otherwise yield `/` in the
  // extension. Keep it to a short alphanumeric run so a weird URI cannot smuggle one in.
  const leaf = attachmentAssetUri.slice(attachmentAssetUri.lastIndexOf('/') + 1);
  const dot = leaf.lastIndexOf('.');
  const rawExt = dot > 0 ? leaf.slice(dot + 1) : undefined;
  const ext = rawExt !== undefined && /^[a-zA-Z0-9]{1,8}$/u.test(rawExt) ? rawExt : undefined;
  return `attachment-${index}${ext === undefined ? '' : `.${ext}`}`;
}

/** Append ` (n)` before the extension until the name is unique within the archive. */
function dedupeAttachmentName(name: string, used: Set<string>): string {
  if (!used.has(name)) {
    used.add(name);
    return name;
  }
  const dot = name.lastIndexOf('.');
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : '';
  for (let n = 2; ; n += 1) {
    const candidate = `${stem} (${String(n)})${ext}`;
    if (!used.has(candidate)) {
      used.add(candidate);
      return candidate;
    }
  }
}

/** Cap for a single entry's packed attachments; bounds the temporary memory a bundle can use. */
const MAX_ENTRY_BUNDLE_BYTES = 64 * 1024 * 1024;

/** Text-like media that can be packed as an inline body inside an entry bundle. */
function inlineTextExtension(type: MediaKind): string {
  return type === 'json' ? MEDIA_EXTENSIONS.json : type === 'text' ? MEDIA_EXTENSIONS.text : MEDIA_EXTENSIONS.markdown;
}

/**
 * The bytes, summary and effective media a run's entry artifact contributes.
 *
 * Three shapes, in order:
 *
 * - **No attachments**: text-like media are stored as their own text; a lone legacy
 *   `assetUri` is copied through untouched; a binary slot with neither is skipped rather than
 *   written as `[object Object]`. Unchanged from before.
 * - **One attachment, no text**: the classic "drag one image onto the entry card" case, kept
 *   byte-for-byte with the legacy single-file path so an image step still receives an `image`
 *   artifact, not a zip.
 * - **Text plus files, or several files**: packed into one store-only ZIP (the typed text as a
 *   `content.*` entry, each readable attachment under `attachments/`), reported as a `bundle`.
 *   This is what lets an entry carry a brief *and* reference files a downstream agentic step
 *   can unpack from its input slot; the artifact's `inputHash` covers the whole archive, so a
 *   change to any attached byte misses the cache.
 */
export async function encodeEntryBody(
  deps: Dependencies,
  type: MediaKind,
  input: SourceInput,
  blackboard?: BlackboardSnapshot,
): Promise<{
  bytes: ArrayBuffer;
  contentType: string;
  summary: string;
  type: MediaKind;
} | null> {
  const attachments = sourceInputAttachments(input);
  // Issue #145: resolve non-sensitive `{{param:key}}` tokens in the entry value before it is
  // stored. A string entry is interpolated directly; a JSON object/array has only its string
  // leaves interpolated (types preserved, structure intact); numbers/booleans/null are kept as
  // is. This happens before serialisation, so the resolved value reaches the entry file (e.g.
  // account.txt), the artifact summary and the content-derived `inputHash` — a changed parameter
  // therefore misses the cache. Secret params stay literal and never leak.
  const resolvedValue =
    blackboard === undefined ? input.value : interpolateJsonValue(input.value, blackboard);
  const inlineText =
    typeof resolvedValue === 'string'
      ? resolvedValue
      : resolvedValue === undefined
        ? ''
        : JSON.stringify(resolvedValue, null, 2);
  const summary =
    inlineText.trim() !== ''
      ? inlineText.slice(0, 200)
      : attachments.length > 0
        ? `entry with ${String(attachments.length)} attachment${attachments.length === 1 ? '' : 's'}`
        : `uploaded ${type} entry`;

  const legacySingleFile =
    attachments.length <= 1 && inlineText.trim() === '' && attachments[0] !== undefined;

  // The classic single-file entry: preserve the declared media so an image/audio/video step
  // receives a directly usable artifact rather than a zip it never asked for.
  if (legacySingleFile && attachments[0]!.assetUri.startsWith('sl://local/')) {
    const stored = await deps.storage
      .readObject(attachments[0]!.assetUri.slice('sl://local/'.length))
      .catch(() => null);
    if (stored === null) return null;
    const bytes = new ArrayBuffer(stored.byteLength);
    new Uint8Array(bytes).set(stored);
    return { bytes, contentType: MEDIA_MIME_TYPES[type], summary, type };
  }

  // No attachments at all: store the typed text (or skip a binary slot with nothing to store).
  if (attachments.length === 0) {
    if (type === 'image' || type === 'audio' || type === 'video' || type === 'bundle') return null;
    if (inlineText.trim() === '') return null;
    return {
      bytes: new TextEncoder().encode(inlineText).buffer as ArrayBuffer,
      contentType: MEDIA_MIME_TYPES[type],
      summary,
      type,
    };
  }

  // Multi-attachment (or text + file): pack everything into one store-only zip.
  const entries: ZipEntry[] = [];
  if (inlineText.trim() !== '') {
    entries.push({
      name: `content.${inlineTextExtension(type)}`,
      bytes: new TextEncoder().encode(inlineText),
    });
  }
  let readCount = 0;
  let index = 0;
  let totalBytes = 0;
  const usedNames = new Set<string>();
  if (inlineText.trim() !== '') {
    usedNames.add(`content.${inlineTextExtension(type)}`);
  }
  for (const attachment of attachments) {
    if (!attachment.assetUri.startsWith('sl://local/')) continue;
    const stored = await deps.storage
      .readObject(attachment.assetUri.slice('sl://local/'.length))
      .catch(() => null);
    if (stored === null) continue;
    totalBytes += stored.byteLength;
    if (totalBytes > MAX_ENTRY_BUNDLE_BYTES) {
      // Refuse an unbounded bundle rather than reading gigabytes into memory (buildZip peaks
      // at ~3x). The typed text still survives as a plain artifact, matching the other
      // "could not pack the attachments" fallbacks below.
      if (type === 'image' || type === 'audio' || type === 'video' || type === 'bundle') return null;
      if (inlineText.trim() === '') return null;
      return {
        bytes: new TextEncoder().encode(inlineText).buffer as ArrayBuffer,
        contentType: MEDIA_MIME_TYPES[type],
        summary,
        type,
      };
    }
    const baseName = sanitizeAttachmentName(attachment.name, index, attachment.assetUri);
    const name = dedupeAttachmentName(baseName, usedNames);
    entries.push({
      name: `attachments/${name}`,
      bytes: new Uint8Array(stored),
    });
    readCount += 1;
    index += 1;
  }
  // No attachment bytes could be read. Fall back to whatever text there is rather than shipping
  // an archive that silently lost every file: a text-only entry stays a plain text artifact, and
  // a binary entry with nothing readable has nothing to store.
  if (readCount === 0) {
    if (type === 'image' || type === 'audio' || type === 'video' || type === 'bundle') return null;
    if (inlineText.trim() === '') return null;
    return {
      bytes: new TextEncoder().encode(inlineText).buffer as ArrayBuffer,
      contentType: MEDIA_MIME_TYPES[type],
      summary,
      type,
    };
  }
  const zip = buildZip(entries);
  const bytes = new ArrayBuffer(zip.byteLength);
  new Uint8Array(bytes).set(zip);
  return { bytes, contentType: MEDIA_MIME_TYPES.bundle, summary, type: 'bundle' };
}


/**
 * The run a cached artifact row came from, for a node whose artifact hit the cache.
 *
 * The `artifact_ready` event names the source artifact id; its row still carries the `run_id`
 * that produced it. Older logs without the event-level `sourceRunId` therefore still resolve,
 * and the event payload is the fallback when the row is gone.
 */
async function resolveCacheSourceRunId(
  deps: Dependencies,
  events: readonly { nodeId: string; kind: string; payload: Record<string, unknown> }[],
  nodeId: string,
  producedIds: readonly string[],
): Promise<string | undefined> {
  const ownArtifactId = cachedArtifactIdFromEvents(events, nodeId);
  const producedArtifactId =
    ownArtifactId === undefined
      ? producedIds
          .map((id) => cachedArtifactIdFromEvents(events, id))
          .find((id) => id !== undefined)
      : undefined;
  const artifactId = ownArtifactId ?? producedArtifactId;
  if (artifactId === undefined) return undefined;
  try {
    const rows = await deps.db
      .select()
      .from(artifactsTable)
      .where(eq(artifactsTable.id, artifactId))
      .limit(1);
    const runId = rows[0]?.runId;
    if (typeof runId === 'string' && runId !== '') return runId;
  } catch {
    // Fall through to the event payload below.
  }
  return ownArtifactId !== undefined
    ? cachedSourceRunIdFromEvents(events, nodeId)
    : producedIds
        .map((id) => cachedSourceRunIdFromEvents(events, id))
        .find((value) => value !== undefined);
}

function cachedSourceRunIdFromEvents(
  events: readonly {
    nodeId: string;
    kind: string;
    itemKey?: string;
    payload: Record<string, unknown>;
  }[],
  nodeId: string,
): string | undefined {
  const last = events
    .filter(
      (event) =>
        event.nodeId === nodeId &&
        event.kind === 'artifact_ready' &&
        isWholeStepEvent(event),
    )
    .at(-1);
  if (last === undefined || last.payload['fromCache'] !== true) return undefined;
  const sourceRunId = last.payload['sourceRunId'];
  return typeof sourceRunId === 'string' && sourceRunId !== '' ? sourceRunId : undefined;
}

/**
 * A cached artifact, resolved from the id the `artifact_ready` event named.
 *
 * A cache hit emits `artifact_ready` with `fromCache: true` and the *original* artifact id, and
 * deliberately writes no row for this run — that is the whole point of a hit. Reading only
 * `artifacts.run_id = thisRun` therefore found nothing and the card went blank exactly when the
 * cache did its job. The event is the link back to the row.
 */
async function resolveCachedArtifact(
  deps: Dependencies,
  events: readonly { nodeId: string; kind: string; payload: Record<string, unknown> }[],
  nodeId: string,
): Promise<ArtifactEnvelope | undefined> {
  const artifactId = cachedArtifactIdFromEvents(events, nodeId);
  if (artifactId === undefined) return undefined;

  const found = await deps.db
    .select()
    .from(artifactsTable)
    .where(eq(artifactsTable.id, artifactId))
    .limit(1);
  const row = found[0];
  return row === undefined ? undefined : toEnvelope(row);
}

/**
 * The artifact id a run's cache hit points back at, for one node.
 *
 * The last hit wins: a node that was rerun and hit the cache again should show what was
 * consumed on the latest attempt, not the first.
 */
export function cachedArtifactIdFromEvents(
  events: readonly {
    nodeId: string;
    kind: string;
    itemKey?: string;
    payload: Record<string, unknown>;
  }[],
  nodeId: string,
): string | undefined {
  // Only the last whole-step artifact event decides the parent's cache flag: an earlier
  // cache hit cannot stick past a fresh aggregate, and item-scoped hits belong to children.
  const last = events
    .filter(
      (event) =>
        event.nodeId === nodeId &&
        event.kind === 'artifact_ready' &&
        isWholeStepEvent(event),
    )
    .at(-1);
  if (last === undefined || last.payload['fromCache'] !== true) return undefined;
  const artifactId = last.payload['artifactId'];
  return typeof artifactId === 'string' ? artifactId : undefined;
}

/** A stored artifact row as the envelope the client renders. */

function toEnvelope(row: typeof artifactsTable.$inferSelect): ArtifactEnvelope {
  return {
    artifactId: row.id,
    runId: row.runId,
    nodeId: row.nodeId,
    attempt: row.attempt,
    inputHash: row.inputHash,
    type: row.type as ArtifactEnvelope['type'],
    summary: row.summary,
    storageUri: row.storageUri,
    sizeBytes: row.sizeBytes,
    origin: row.origin as ArtifactEnvelope['origin'],
    ...(row.manifestUri === null ? {} : { manifestUri: row.manifestUri }),
    ...(row.previewMeta === null
      ? {}
      : { previewMeta: row.previewMeta as Record<string, unknown> }),
    ...(row.itemKey === undefined || row.itemKey === '' ? {} : { itemKey: row.itemKey }),
    ...(row.items === null || row.items === undefined ? {} : { items: row.items }),
    ...(row.partial ? { partial: true } : {}),
  };
}

/** Validate the optional `trialScope` body of `POST /runs` (Issue #52 stage B). */
function validateTrialScope(
  raw: unknown,
): { ok: true; value?: TrialScope } | { ok: false; error: string } {
  if (raw === undefined || raw === null) return { ok: true };
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'trialScope must be an object' };
  }
  const candidate = raw as { mode?: unknown; n?: unknown; itemKeys?: unknown };
  if (candidate.mode === 'all') return { ok: true };
  if (
    candidate.mode !== 'firstN' &&
    candidate.mode !== 'sample' &&
    candidate.mode !== 'specific' &&
    candidate.mode !== 'single' &&
    candidate.mode !== 'first_n' &&
    candidate.mode !== 'selected'
  ) {
    return { ok: false, error: 'trialScope.mode must be firstN, sample or specific' };
  }
  if (candidate.n !== undefined) {
    if (
      typeof candidate.n !== 'number' ||
      !Number.isInteger(candidate.n) ||
      candidate.n < 1
    ) {
      return { ok: false, error: 'trialScope.n must be a positive integer' };
    }
  }
  if (candidate.itemKeys !== undefined) {
    if (
      !Array.isArray(candidate.itemKeys) ||
      candidate.itemKeys.some((key) => typeof key !== 'string' || key === '')
    ) {
      return { ok: false, error: 'trialScope.itemKeys must be a string array' };
    }
  }
  const canonical =
    candidate.mode === 'first_n' || candidate.mode === 'single'
      ? 'firstN'
      : candidate.mode === 'selected'
        ? 'specific'
        : candidate.mode;
  if (
    canonical === 'specific' &&
    (!Array.isArray(candidate.itemKeys) || candidate.itemKeys.length === 0)
  ) {
    return { ok: false, error: 'trialScope.itemKeys required for specific mode' };
  }
  if (
    (canonical === 'firstN' || canonical === 'sample') &&
    candidate.n === undefined &&
    candidate.mode !== 'single'
  ) {
    return { ok: false, error: 'trialScope.n required for firstN/sample mode' };
  }
  const n = candidate.mode === 'single' ? 1 : (candidate.n as number | undefined);
  return {
    ok: true,
    value: {
      mode: canonical as TrialScope['mode'],
      ...(n === undefined ? {} : { n }),
      ...(candidate.itemKeys === undefined ? {} : { itemKeys: candidate.itemKeys as string[] }),
    },
  };
}

/** Validate optional `frozenLists` refs on `POST /runs` (artifact node id -> frozen list id). */
function validateFrozenListRefs(
  raw: unknown,
): { ok: true; value?: Record<string, string> } | { ok: false; error: string } {
  if (raw === undefined || raw === null) return { ok: true };
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'frozenLists must be an object' };
  }
  const out: Record<string, string> = {};
  for (const [nodeId, frozenId] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof frozenId !== 'string' || frozenId === '') {
      return { ok: false, error: 'frozenLists values must be frozen list ids' };
    }
    out[nodeId] = frozenId;
  }
  return { ok: true, value: out };
}

/** Whether a list artifact's items include the selected element key. */
function artifactItemsInclude(items: readonly ArtifactItem[], itemKey: string): boolean {
  return items.some((item) => item.elementId === itemKey);
}

/**
 * Rebuild a list artifact's items from the stored rows of one node.
 *
 * The aggregate row carries the ordered `items` array; per-item rows may only carry
 * `item_key` plus summary/storage URI (older rows and failed samples). Combining both keeps
 * the lineage elementIds intact for a sample trial that has to derive its upstream list.
 */
function artifactItemsOfRows(
  rows: ReadonlyArray<{
    itemKey?: string | null;
    items?: unknown;
    summary?: string | null;
    storageUri?: string | null;
  }>,
): ArtifactItem[] {
  const byId = new Map<string, ArtifactItem>();
  const ordered: ArtifactItem[] = [];
  const add = (item: ArtifactItem): void => {
    if (byId.has(item.elementId)) return;
    byId.set(item.elementId, item);
    ordered.push(item);
  };
  for (const row of rows) {
    if (!Array.isArray(row.items)) continue;
    for (const raw of row.items) {
      if (
        raw !== null &&
        typeof raw === 'object' &&
        typeof (raw as { elementId?: unknown }).elementId === 'string'
      ) {
        add(raw as ArtifactItem);
      }
    }
  }
  for (const row of rows) {
    const key = row.itemKey;
    if (typeof key !== 'string' || key === '' || byId.has(key)) continue;
    add({
      elementId: key,
      ...(typeof row.summary === 'string' && row.summary !== '' ? { title: row.summary } : {}),
      ...(typeof row.storageUri === 'string' && row.storageUri !== ''
        ? { payloadRef: row.storageUri }
        : {}),
    });
  }
  return ordered;
}

/**
 * Backfill the `items` of a stored list-artifact node's rows from the real stored body.
 *
 * Older rows (written before the item dimension was wired) carry `items = NULL` even though
 * the bytes in storage are a real JSON array. The sample-trial / single-item path derives its
 * upstream list from these rows, so without this an old cached list yields zero items and the
 * route returns `400 upstream list ... unavailable` (or plans zero steps). Reusing the one
 * production hydrator keeps the elementIds identical to what a fresh run would derive.
 */
async function hydrateArtifactRows(
  deps: Dependencies,
  graphNode: GraphIR['nodes'][number] | undefined,
  rows: ReadonlyArray<typeof artifactsTable.$inferSelect>,
): Promise<Array<typeof artifactsTable.$inferSelect>> {
  if (graphNode === undefined || graphNode.nodeType !== 'artifact') return [...rows];
  const out: Array<typeof artifactsTable.$inferSelect> = [];
  for (const row of rows) {
    if (row.items !== null && row.items !== undefined) {
      out.push(row);
      continue;
    }
    const hydrated = await hydrateListArtifactItems(deps, graphNode, toEnvelope(row));
    out.push(hydrated.items === undefined ? row : { ...row, items: hydrated.items });
  }
  return out;
}

/** Apply a partial step patch to a copied graph snapshot for a sample trial only. */
function applyStepPatch(
  graph: GraphIR,
  stepId: string,
  patch: Record<string, unknown>,
): GraphIR {
  const nodes = graph.nodes.map((node) => {
    if (node.id !== stepId || node.nodeType !== 'step') return node;
    const baseConfig = node.config ?? {};
    const patchConfig =
      patch['config'] !== undefined &&
      typeof patch['config'] === 'object' &&
      patch['config'] !== null &&
      !Array.isArray(patch['config'])
        ? (patch['config'] as Record<string, unknown>)
        : {};
    const rest = { ...patch };
    delete rest['id'];
    delete rest['nodeType'];
    delete rest['config'];
    return {
      ...node,
      ...rest,
      config: { ...baseConfig, ...patchConfig },
    } as typeof node;
  });
  return { ...graph, nodes };
}

/** Cap for the per-item preview body that the review drawer renders inline. */
const ITEM_PREVIEW_TEXT_LIMIT = 4000;

/**
 * Whether the preview we are about to return is shorter than the real stored body (Issue #167).
 *
 * `executors.ts` persists `previewMeta.text` as `params.text.slice(0, 4000)`, so a preview that
 * is itself exactly 4000 code units may already be a clipped body — its own length cannot prove
 * completeness. The envelope's `sizeBytes` is the UTF-8 byte length of the full stored body, so
 * compare it against the bytes of the preview slice: any surplus means the real body is longer.
 * When `sizeBytes` is missing we fail safe and treat an at-or-over-limit preview as truncated.
 */
function isPreviewTruncated(sizeBytes: number | undefined, previewText: string): boolean {
  const previewBytes = Buffer.byteLength(previewText, 'utf8');
  if (typeof sizeBytes === 'number' && Number.isFinite(sizeBytes)) {
    return sizeBytes > previewBytes;
  }
  return previewText.length >= ITEM_PREVIEW_TEXT_LIMIT;
}

/**
 * Build the small preview pointer for one item row (Issue #52 stage B).
 *
 * A text-like artifact carries its preview in `previewMeta.text` (fast/builtin/manual rows);
 * older or sandbox-produced rows may not, so this falls back to the stored body and finally
 * to the row summary. The trial item must therefore have a real 改后 preview instead of the
 * frontend's 「没有返回预览」 placeholder.
 */
async function itemPreviewOf(
  deps: Dependencies,
  artifact: ArtifactEnvelope,
): Promise<RunNodeItemView['preview']> {
  const kind = artifact.type;
  if (kind === 'markdown' || kind === 'text' || kind === 'json') {
    const metaText = (artifact.previewMeta as Record<string, unknown> | undefined)?.['text'];
    if (typeof metaText === 'string' && metaText !== '') {
      // Issue #167: judge truncation from the *real* body size, not the preview string, because
      // `executors.ts` already capped `previewMeta.text` at 4000 code units. `sizeBytes` covers
      // the whole body, so a surplus over the preview slice's bytes means it was clipped.
      const text = metaText.slice(0, ITEM_PREVIEW_TEXT_LIMIT);
      return {
        kind: 'text',
        text,
        ...(isPreviewTruncated(artifact.sizeBytes, text) ? { truncated: true } : {}),
      };
    }
    let text: string | undefined;
    if (artifact.storageUri.startsWith('sl://local/')) {
      const bytes = await deps.storage
        .readObject(artifact.storageUri.slice('sl://local/'.length))
        .catch(() => null);
      if (bytes !== null) text = Buffer.from(bytes).toString('utf8');
    }
    // When storage cannot be read we fall back to the short summary; `sizeBytes` still proves
    // the full body was longer, so the caller is told the preview is incomplete.
    if (text === undefined || text === '') text = artifact.summary;
    const previewText = text.slice(0, ITEM_PREVIEW_TEXT_LIMIT);
    return {
      kind: 'text',
      ...(previewText === '' ? {} : { text: previewText }),
      ...(isPreviewTruncated(artifact.sizeBytes, previewText) ? { truncated: true } : {}),
    };
  }
  const url = await deps.storage
    .getDownloadUrl(artifact.storageUri.slice('sl://local/'.length))
    .then((signed) => new URL(signed).pathname + new URL(signed).search)
    .catch(() => undefined);
  return { kind, ...(url === undefined ? {} : { url }) };
}

/**
 * The authoritative planned item count for a step, or `undefined` when it cannot be stated.
 *
 * Primary source (Issue #167): the interpreter stamps the deduped planned total onto every
 * per-item `node_queued` payload, so the latest such event on this step is the truth across a
 * replay. Only when a historical run predates that payload do we fall back to a back-computed
 * count, and only when the source list and activation scope are unambiguous.
 */
async function resolvePlannedItemTotal(
  deps: Dependencies,
  params: {
    runId: string;
    runRow: typeof runs.$inferSelect;
    graph: GraphIR;
    stepId: string;
    events: readonly CanvasStreamEvent[];
  },
): Promise<number | undefined> {
  let best: { seq: number; value: number } | undefined;
  for (const event of params.events) {
    if ((event.kind as string) !== 'node_queued') continue;
    if (event.nodeId !== params.stepId) continue;
    const value = event.payload?.['plannedTotal'];
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) continue;
    if (best === undefined || event.seq > best.seq) best = { seq: event.seq, value };
  }
  if (best !== undefined) return best.value;
  return backfillPlannedItemTotal(deps, params);
}

/**
 * Back-compute a step's planned item total for a run whose events predate the payload.
 *
 * Only an element fan-out step with an unambiguous, already-produced source list qualifies:
 * source items come from a frozen list, an ancestor base run, or this run's own artifact,
 * then the run's trial scope and retry seed narrow them exactly as the planner would. A
 * non-fan-out step, a missing/unready source, or a source whose items cannot be derived all
 * return `undefined` — never the number of rows that happen to exist.
 */
async function backfillPlannedItemTotal(
  deps: Dependencies,
  params: {
    runId: string;
    runRow: typeof runs.$inferSelect;
    graph: GraphIR;
    stepId: string;
    events: readonly CanvasStreamEvent[];
  },
): Promise<number | undefined> {
  const elementEdge = elementSourceEdge(params.graph, params.stepId);
  if (elementEdge === undefined) return undefined;
  const sourceNodeId = elementEdge.source;
  const sourceNode = params.graph.nodes.find((node) => node.id === sourceNodeId);

  const sourceItems = await resolvePlannedSourceItems(deps, {
    runId: params.runId,
    runRow: params.runRow,
    graph: params.graph,
    sourceNode,
    sourceNodeId,
    events: params.events,
  });
  if (sourceItems === undefined) return undefined;

  const scoped = applyTrialScope(sourceItems, params.runRow.trialScope ?? undefined).items;
  const startNodeIds = params.runRow.startNodeIds ?? null;
  const appliesAtStep =
    startNodeIds === null || startNodeIds.length === 0 || startNodeIds.includes(params.stepId);
  const seeded = appliesAtStep
    ? applyItemSeed(scoped, params.runRow.retryItemKeys ?? undefined)
    : scoped;
  // A genuinely empty array is a known zero; anything still in scope is counted.
  return seeded.length;
}

/**
 * Resolve the element items feeding a fan-out step, using only an authoritative *whole* list.
 *
 * Candidates: the direct source node, then its lineage root (matching
 * `resolveElementSourceArtifact` in item-dimension.ts:223-232 — an element step's aggregate may
 * not exist yet, so we walk back to the already-available root list). For each node we accept,
 * in order: a frozen list ref, an aggregate (`!itemKey`) cache-ready `artifact_ready` reference,
 * or an already-produced whole-list row. Per-item events/rows, several versions, or rows under a
 * different workspace never qualify — an ambiguous source yields `undefined`.
 */
async function resolvePlannedSourceItems(
  deps: Dependencies,
  params: {
    runId: string;
    runRow: typeof runs.$inferSelect;
    graph: GraphIR;
    sourceNode: GraphIR['nodes'][number] | undefined;
    sourceNodeId: string;
    events: readonly CanvasStreamEvent[];
  },
): Promise<ArtifactItem[] | undefined> {
  const workspaceId = deps.config.workspaceId;
  const candidateNodeIds: string[] = [];
  for (const id of [
    params.sourceNodeId,
    lineageRootArtifactNode(params.graph, params.sourceNodeId),
  ]) {
    if (typeof id === 'string' && id !== '' && !candidateNodeIds.includes(id)) {
      candidateNodeIds.push(id);
    }
  }
  const runIds = await plannedSourceRunIds(deps, params.runId, params.runRow);

  for (const nodeId of candidateNodeIds) {
    const hydrateNode =
      params.graph.nodes.find((node) => node.id === nodeId) ?? params.sourceNode;

    // (1) A frozen list bound to this node id is the most explicit whole-list source.
    const frozenRef = params.runRow.frozenLists?.[nodeId];
    if (typeof frozenRef === 'string' && frozenRef !== '') {
      const frozenRows = await deps.db
        .select()
        .from(frozenLists)
        .where(
          and(
            eq(frozenLists.id, frozenRef),
            eq(frozenLists.workspaceId, workspaceId),
          ),
        )
        .limit(1);
      const frozenItems = (frozenRows[0]?.artifact as ArtifactEnvelope | null)?.items;
      if (Array.isArray(frozenItems)) return frozenItems as ArtifactItem[];
    }

    // (2) Cache-ready aggregate reference (interpreter.ts cache-hit path). ONLY a whole-list
    // event (no `itemKey`) may seed a whole-list count — a per-item artifact_ready must not be
    // mistaken for the aggregate (interpreter.ts:1548-1557 emits those for fanned-out outputs).
    const readyEvent = [...params.events]
      .reverse()
      .find(
        (event) =>
          (event.kind as string) === 'artifact_ready' &&
          event.nodeId === nodeId &&
          (event.itemKey === undefined || event.itemKey === '') &&
          (typeof event.payload?.['itemKey'] !== 'string' || event.payload['itemKey'] === '') &&
          typeof event.payload?.['artifactId'] === 'string' &&
          (event.payload['artifactId'] as string) !== '',
      );
    if (readyEvent !== undefined) {
      const referenced = await listItemsOfArtifactId(
        deps,
        hydrateNode,
        readyEvent.payload?.['artifactId'] as string,
        nodeId,
      );
      if (referenced !== undefined) return referenced;
    }

    // (3) Stored rows for this node, newest whole-list version only.
    for (const candidateRunId of runIds) {
      const rawRows = await deps.db
        .select()
        .from(artifactsTable)
        .where(
          and(
            eq(artifactsTable.workspaceId, workspaceId),
            eq(artifactsTable.runId, candidateRunId),
            eq(artifactsTable.nodeId, nodeId),
          ),
        );
      if (rawRows.length === 0) continue;
      const rows = await hydrateArtifactRows(deps, hydrateNode, rawRows);
      const answer = authoritativeListItemsOfRows(rows, nodeId);
      if (answer.kind === 'ok') return answer.items;
      if (answer.kind === 'conflict') {
        // A direct aggregate for this node/attempt exists but disagrees (e.g. 2 vs 3 rows):
        // the count is genuinely ambiguous. Never fall back to the lineage root, which would
        // mask the conflict as a confident whole-list total.
        return undefined;
      }
      // `missing`: this run has no whole-list aggregate (only per-item rows, if any). Keep
      // walking the legal ancestor runs — a parent/grandparent may hold the aggregate or a
      // conflict. Only if every run is `missing` do we fall through to the lineage root list.
      continue;
    }
  }
  return undefined;
}

/**
 * Load one whole-list artifact row by id (workspace-scoped) and return its items.
 *
 * Strictly validates that the referenced row is the aggregate for the expected source node in
 * this workspace and carries no `itemKey`, so a per-item or cross-workspace artifact can never
 * be read as the whole list.
 */
async function listItemsOfArtifactId(
  deps: Dependencies,
  graphNode: GraphIR['nodes'][number] | undefined,
  artifactId: string,
  expectedNodeId: string,
): Promise<ArtifactItem[] | undefined> {
  const rows = await deps.db
    .select()
    .from(artifactsTable)
    .where(
      and(
        eq(artifactsTable.id, artifactId),
        eq(artifactsTable.workspaceId, deps.config.workspaceId),
      ),
    )
    .limit(1);
  const row = rows[0];
  if (row === undefined) return undefined;
  if (row.nodeId !== expectedNodeId) return undefined;
  if ((row.itemKey ?? '') !== '') return undefined;
  const hydrated = await hydrateArtifactRows(deps, graphNode, [row]);
  const hydratedRow = hydrated[0];
  return Array.isArray(hydratedRow?.items) ? (hydratedRow.items as ArtifactItem[]) : undefined;
}

/**
 * The one authoritative whole-list item set for `expectedNodeId` among a node's rows.
 *
 * Distinguishes two very different non-answers so the caller never guesses:
 * - `missing`: no aggregate row (`itemKey` empty) exists for this node — the source list may not
 *   have been produced here yet, so the caller may legitimately walk back to the lineage root.
 * - `conflict`: an aggregate row does exist at the latest attempt but the rows disagree (or no
 *   latest row carries usable items), so the count cannot be uniquely determined. The caller
 *   must omit `plannedTotal` rather than fall back to the root.
 * Retries only ever supersede earlier attempts (versions are never unioned).
 */
type WholeListResult =
  | { kind: 'missing' }
  | { kind: 'conflict' }
  | { kind: 'ok'; items: ArtifactItem[] };

function authoritativeListItemsOfRows(
  rows: ReadonlyArray<typeof artifactsTable.$inferSelect>,
  expectedNodeId: string,
): WholeListResult {
  const wholeRows = rows.filter(
    (row) => row.nodeId === expectedNodeId && (row.itemKey ?? '') === '',
  );
  if (wholeRows.length === 0) return { kind: 'missing' };
  const maxAttempt = wholeRows.reduce((max, row) => Math.max(max, row.attempt), -1);
  const latest = wholeRows.filter((row) => row.attempt === maxAttempt);
  const withItems = latest.filter((row) => Array.isArray(row.items));
  const first = withItems[0];
  if (first === undefined || withItems.length !== latest.length) return { kind: 'conflict' };
  const firstItems = JSON.stringify(first.items);
  if (!withItems.every((row) => JSON.stringify(row.items) === firstItems)) {
    return { kind: 'conflict' };
  }
  return { kind: 'ok', items: first.items as ArtifactItem[] };
}

/**
 * The run ids to inspect for a fan-out step's source list: this run first, then each
 * `baseRunId` ancestor up its chain. An ancestor is only followed after it is confirmed to live
 * in the same workspace and graph (never a cross-workspace / cross-graph link), and the walk is
 * visited-set guarded so a cyclic base link cannot loop.
 */
async function plannedSourceRunIds(
  deps: Dependencies,
  runId: string,
  runRow: typeof runs.$inferSelect,
): Promise<string[]> {
  const ids: string[] = [runId];
  const visited = new Set<string>([runId]);
  let nextBase: string | null = runRow.baseRunId;
  while (typeof nextBase === 'string' && nextBase !== '' && !visited.has(nextBase)) {
    const parents = await deps.db
      .select({ baseRunId: runs.baseRunId, graphId: runs.graphId })
      .from(runs)
      .where(
        and(
          eq(runs.id, nextBase),
          eq(runs.workspaceId, deps.config.workspaceId),
        ),
      )
      .limit(1);
    const parent = parents[0];
    if (parent === undefined) break;
    // Reject an ancestor from a different graph: its source list is not this run's lineage.
    if (parent.graphId !== runRow.graphId) break;
    visited.add(nextBase);
    ids.push(nextBase);
    nextBase = parent.baseRunId;
  }
  return ids;
}

/**
 * Reconstruct a node's lifecycle state from its stream events.
 *
 * The last phase-defining event wins: a node that started and then failed is `failed`,
 * not `running`. `checkpoint_waiting` means `waiting_approval` until a matching decision
 * exists. A node with no events never ran, which is what `queued` means.
 */
/**
 * The candidate artifacts a checkpoint artifact's operator may pick between.
 *
 * The `branch` edges leave from the *step* that filled the artifact, not from the artifact
 * itself: on the bipartite graph an artifact cannot point at another artifact. Reading them
 * off the artifact therefore always returned an empty list, so the picker had nothing to
 * offer even though the graph declared candidates.
 */
/**
 * Whether this candidate was the one the operator picked at its checkpoint.
 *
 * Only meaningful for a candidate artifact: the checkpoint's own artifact carries the
 * decision, and the candidates sit beside it on `branch` edges. A losing candidate keeps
 * its artifact — it had to exist for the comparison — so the canvas needs this flag to
 * fold it away rather than present it as live output.
 */
export function branchOutcomeOf(
  graph: GraphIR,
  approvalRows: readonly { nodeId: string; selectedBranchNodeId?: string | null }[],
  candidateNodeId: string,
): 'selected' | 'rejected' | undefined {
  for (const edge of graph.edges) {
    if (edge.kind !== 'branch' || edge.target !== candidateNodeId) continue;
    // The decision is recorded against the artifact the checkpoint filled, which is the
    // step's `step_to_artifact` output. Find that row and read its selection.
    const checkpointArtifact = graph.edges.find(
      (into) =>
        into.direction === 'step_to_artifact' &&
        into.source === edge.source &&
        into.kind === 'data',
    )?.target;
    if (checkpointArtifact === undefined) continue;
    const row = approvalRows.find((entry) => entry.nodeId === checkpointArtifact);
    const chosen = row?.selectedBranchNodeId ?? null;
    if (chosen === null) continue;
    return chosen === candidateNodeId ? 'selected' : 'rejected';
  }
  return undefined;
}

export function branchCandidatesOf(graph: GraphIR, artifactNodeId: string): string[] {
  const producers = new Set(
    graph.edges
      .filter(
        (edge) => edge.direction === 'step_to_artifact' && edge.target === artifactNodeId,
      )
      .map((edge) => edge.source),
  );
  return graph.edges
    .filter((edge) => edge.kind === 'branch' && producers.has(edge.source))
    .map((edge) => edge.target);
}
