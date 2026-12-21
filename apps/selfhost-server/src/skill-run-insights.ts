import { and, eq } from 'drizzle-orm';
import type {
  CanvasStreamEvent,
  SkillProcessSummary,
  SkillProcessSummaryStep,
  SkillRunInsights,
  SkillRunOutcome,
  SkillRunSignals,
} from '@secondloop/core';
import { scrubKnownSecrets, scrubPatterns, shouldEvolve } from '@secondloop/core';
import { knownRunSecrets, scrubRunText } from '@secondloop/adapters-selfhost';
import type { RepositoryDb } from '@secondloop/db';
import { canvasEvents, sandboxResults, skillRunInsights } from '@secondloop/db/schema';

/**
 * Issue #42 "2A": aggregate one finished Skill attempt into a compact, desensitised
 * `skill_run_insights` row, then decide whether it should request evolution.
 *
 * What this module reads (and what it deliberately never reads):
 * - `sandbox_results.process_summary` — the container-level step summary produced by the
 *   runner (tool/script steps, retries, output shape, repeated-work hint). This is the
 *   primary source of the process trajectory.
 * - `canvas_events` for the same `(runId, nodeId, attempt)` — checkpoint/stall/takeover/hint
 *   marks and tool error details.
 * - the node's terminal outcome/error.
 *
 * It never reads artifacts, stored binary objects, the raw container log, or any decrypted
 * secret plaintext. Every string placed into the summary passes through the Issue #33 write
 * boundary (`scrubRunText` + `scrubPatterns`) before persistence, and again at the upsert
 * boundary so a caller cannot write an unredacted summary by accident.
 */

export type NodeOutcomeStatus = 'succeeded' | 'failed' | 'timed_out' | 'aborted';

export interface NodeOutcomeFacts {
  status: NodeOutcomeStatus;
  error?: string;
}

export interface BuildSkillRunInsightsInput {
  runId: string;
  workspaceId: string;
  nodeId: string;
  attempt: number;
  /** Per-item identity (Issue #52 stage B); absent for whole-step attempts. */
  itemKey?: string;
  skillId: string;
  skillVersion: string;
  variantId: string | null;
  /** Number of companion scripts the node's variant already carried when the attempt ran. */
  existingScriptCount: number;
  nodeOutcome: NodeOutcomeFacts;
  /** The recorded container summary for this attempt, if any. */
  processSummary?: SkillProcessSummary | null;
  /** The recorded sandbox result status/error for this attempt, if any. */
  sandboxStatus?: string | null;
  sandboxError?: string | null;
  /** The run's canvas event log (filtered to this node+attempt internally). */
  events?: readonly CanvasStreamEvent[];
  /** The run's current stored status, when known. */
  runStatus?: string | null;
}

/** A ready-to-persist insights row (before the database stamps `createdAt`). */
export type SkillRunInsightsDraft = Omit<SkillRunInsights, 'createdAt'> & { itemKey?: string };

export interface SandboxAttemptEvidence {
  status: string | null;
  error: string | null;
  processSummary: SkillProcessSummary | null;
}

/** Deterministic row id: the unique `(runId,nodeId,attempt)` tuple is the identity. */
export function skillRunInsightsId(
  runId: string,
  nodeId: string,
  attempt: number,
  itemKey?: string,
): string {
  return itemKey === undefined || itemKey === ''
    ? `sri:${runId}:${nodeId}:${attempt}`
    : `sri:${runId}:${nodeId}:${itemKey}:${attempt}`;
}

/** Deterministic Inngest event id for the evolution request of one attempt. */
export function skillEvolveEventId(
  runId: string,
  nodeId: string,
  attempt: number,
  itemKey?: string,
): string {
  // The item dimension is part of the identity (Issue #52 stage B review P0-3): two items of
  // one node both run attempt 1, and without it Inngest deduplicated the second item's request
  // against the first's and dropped it entirely.
  return itemKey === undefined || itemKey === ''
    ? `skill-evolve:${runId}:${nodeId}:${attempt}`
    : `skill-evolve:${runId}:${nodeId}:${itemKey}:${attempt}`;
}

/**
 * The Inngest concurrency key of one node's evolution (Issue #52 stage B, strategy B).
 *
 * Evolution serializes per `(run, node)`, not per run: two items of the same node must never
 * execute and write an evolution at the same time, while two different nodes of one run may.
 * Computed here, next to the event id, because both are the identity of "one attempt's
 * evolution request" and must agree on what a run/node pair is.
 */
export function skillEvolveNodeKey(runId: string, nodeId: string): string {
  return `${runId}:${nodeId}`;
}

function makeScrub(runId: string): (text: string) => string {
  return (text: string) => scrubPatterns(scrubRunText(runId, text));
}

/**
 * Shape strings (e.g. `{token:string}`) are structural keys/types, not values: applying the
 * credential-assignment pattern would corrupt `token:string` into `token=***`. Only scrub
 * registered known-secret values from them, matching WP3's shape contract.
 */
function makeShapeScrub(runId: string): (text: string) => string {
  return (text: string) => scrubKnownSecrets(text, knownRunSecrets(runId));
}

function stringField(
  record: Record<string, unknown> | undefined,
  key: string,
): string | undefined {
  const value = record?.[key];
  return typeof value === 'string' && value !== '' ? value : undefined;
}

function isToolEndFailed(event: CanvasStreamEvent): boolean {
  return event.payload?.['ok'] === false || event.payload?.['status'] === 'failed';
}

function scrubStep(
  step: SkillProcessSummaryStep,
  scrub: (text: string) => string,
  scrubShape: (text: string) => string = scrub,
): SkillProcessSummaryStep {
  const next: SkillProcessSummaryStep = {
    kind: step.kind,
    name: scrub(step.name),
  };
  if (step.ok !== undefined) next.ok = step.ok;
  if (step.error !== undefined) next.error = scrub(step.error);
  if (step.inputShape !== undefined) next.inputShape = scrubShape(step.inputShape);
  if (step.resultShape !== undefined) next.resultShape = scrubShape(step.resultShape);
  return next;
}

function scrubUnknownWith(
  value: unknown,
  scrub: (text: string) => string,
  depth = 0,
): unknown {
  if (typeof value === 'string') return scrub(value);
  if (Array.isArray(value)) return value.map((item) => scrubUnknownWith(item, scrub, depth + 1));
  if (value !== null && typeof value === 'object') {
    // Guard against pathological nesting without dropping the rest of the shape.
    if (depth > 32) return null;
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      out[scrub(key)] = scrubUnknownWith(item, scrub, depth + 1);
    }
    return out;
  }
  return value;
}

function scrubSummary(summary: SkillProcessSummary, runId: string): SkillProcessSummary {
  const scrub = makeScrub(runId);
  const scrubShape = makeShapeScrub(runId);
  return {
    version: 1,
    steps: summary.steps.map((step) => scrubStep(step, scrub, scrubShape)),
    ...(summary.retries === undefined ? {} : { retries: summary.retries }),
    ...(summary.outputStructure === undefined
      ? {}
      : { outputStructure: scrubUnknownWith(summary.outputStructure, scrub) }),
    ...(summary.repeatedMechanicalOpsHint === undefined
      ? {}
      : { repeatedMechanicalOpsHint: summary.repeatedMechanicalOpsHint }),
  };
}

interface NormalizedProcessSummary {
  steps: SkillProcessSummaryStep[];
  retries?: number;
  outputStructure?: unknown;
  repeatedMechanicalOpsHint: boolean;
}

/**
 * Defensive read of the jsonb summary. A malformed/legacy payload degrades to an empty
 * summary rather than throwing inside the run function.
 */
function normalizeProcessSummary(raw: unknown): NormalizedProcessSummary | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const rawSteps = Array.isArray(record['steps']) ? record['steps'] : [];
  const steps: SkillProcessSummaryStep[] = [];
  for (const item of rawSteps) {
    if (typeof item !== 'object' || item === null) continue;
    const entry = item as Record<string, unknown>;
    const kind = entry['kind'];
    if (kind !== 'tool' && kind !== 'script' && kind !== 'assistant') continue;
    const name = entry['name'];
    if (typeof name !== 'string' || name === '') continue;
    const step: SkillProcessSummaryStep = { kind, name };
    if (typeof entry['ok'] === 'boolean') step.ok = entry['ok'];
    if (typeof entry['error'] === 'string' && entry['error'] !== '') step.error = entry['error'];
    if (typeof entry['inputShape'] === 'string' && entry['inputShape'] !== '') {
      step.inputShape = entry['inputShape'];
    }
    if (typeof entry['resultShape'] === 'string' && entry['resultShape'] !== '') {
      step.resultShape = entry['resultShape'];
    }
    steps.push(step);
  }
  const normalized: NormalizedProcessSummary = {
    steps,
    repeatedMechanicalOpsHint: record['repeatedMechanicalOpsHint'] === true,
  };
  if (typeof record['retries'] === 'number' && Number.isFinite(record['retries'])) {
    normalized.retries = Math.max(0, Math.trunc(record['retries']));
  }
  if (record['outputStructure'] !== undefined) {
    normalized.outputStructure = record['outputStructure'];
  }
  return normalized;
}

const EXTERNAL_NOISE_PATTERNS: readonly RegExp[] = [
  // Network / offline / DNS / TLS failures.
  /\b(?:ENOTFOUND|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN)\b/i,
  /\bnet::ERR_[A-Z_]+\b/i,
  /\b(?:fetch failed|socket hang up|network (?:error|is unreachable|unavailable)|offline|dns (?:error|resolution))\b/i,
  /断网|网络(?:错误|异常|不可用|连接(?:失败|超时)|不通)|无法连接|连接(?:超时|被重置)|服务器不可达/iu,
  // Transient 5xx / rate limit / gateway noise.
  /\b(?:http|status|code|响应)\s*[:=]?\s*5\d\d\b/iu,
  /\b(?:502|503|504|429)\b/u,
  /\b(?:bad gateway|service unavailable|gateway time-?out|too many requests)\b/i,
  /rate[ -]?limit(?:ed|ing)?|throttl(?:ed|ing)/i,
  /服务(?:暂时)?不可用|请求(?:过多|过频)|限流|网关超时|临时(?:性)?(?:错误|失败|不可用)/u,
  // Login walls / captcha / auth barriers.
  /\b(?:login\s+(?:required|wall)|sign\s+in\s+required|not\s+logged\s+in|authentication\s+required|unauthorized|forbidden|access\s+denied)\b/i,
  /\b(?:captcha|verify (?:that )?you are human|human verification)\b/i,
  /\b(?:http|status|code)\s*[:=]?\s*(?:401|403)\b/iu,
  /登录(?:墙|已过期|失效|失败)|需要登录|请先登录|未登录|未授权|无权限访问|验证码|人机验证|滑块验证|安全验证/u,
  // Shared parameters not filled in (Issue #33 shared settings).
  /共享参数[^\n]{0,24}(?:未填|未配置|待填|缺失|为空)/u,
  /(?:未填|未配置|待填|缺失)[^\n]{0,16}共享参数/u,
  /\bshared\s+param(?:eter)?s?[^\n.]{0,24}(?:missing|not\s+(?:set|filled|configured)|unfilled)/i,
  /\b(?:missing|unfilled|empty)\s+(?:shared\s+)?param(?:eter)?s?\b/i,
  /待填写/u,
];

/**
 * Heuristic classifier for upstream/external noise. It inspects error text only: error
 * messages, tool errors and script errors. A skill bug with no matching external feature
 * stays internal (`false`).
 */
export function isExternalNoiseText(text: string): boolean {
  if (text === '') return false;
  return EXTERNAL_NOISE_PATTERNS.some((pattern) => pattern.test(text));
}

const MECHANICAL_OP_NAME = /calc|convert|format|transform|batch|bulk|aggregate|summar|dedup|换算|转换|批处理|批量|整理|汇总|去重|格式化|重算/iu;

/**
 * Repeated mechanical work heuristic for Case B (first-time script consolidation):
 * only considered when the variant had no scripts yet and the attempt succeeded. A run
 * with a working script is never re-classified as "needs a script".
 */
function looksRepeatedMechanical(
  steps: readonly SkillProcessSummaryStep[],
  outcome: SkillRunOutcome,
  existingScriptCount: number,
): boolean {
  if (outcome !== 'succeeded' || existingScriptCount > 0) return false;
  if (steps.some((step) => step.kind === 'script')) return false;
  const activity = steps.filter((step) => step.kind === 'tool' || step.kind === 'assistant');
  const nameCounts = new Map<string, number>();
  const shapeCounts = new Map<string, number>();
  let mechanicalNames = 0;
  for (const step of activity) {
    nameCounts.set(step.name, (nameCounts.get(step.name) ?? 0) + 1);
    if (step.inputShape !== undefined && step.resultShape !== undefined) {
      const key = `${step.name}\u0000${step.inputShape}\u0000${step.resultShape}`;
      shapeCounts.set(key, (shapeCounts.get(key) ?? 0) + 1);
    }
    if (MECHANICAL_OP_NAME.test(step.name)) mechanicalNames += 1;
  }
  if ([...nameCounts.values()].some((count) => count >= 3)) return true;
  if ([...shapeCounts.values()].some((count) => count >= 2)) return true;
  return mechanicalNames >= 2;
}

function firstNonEmpty(...values: Array<string | null | undefined>): string | undefined {
  for (const value of values) {
    if (typeof value === 'string' && value.trim() !== '') return value;
  }
  return undefined;
}

function evolveTriggerReason(
  outcome: SkillRunOutcome,
  signals: SkillRunSignals,
): string | null {
  if (!shouldEvolve({ outcome, signals })) return null;
  const caseBOnly =
    outcome === 'succeeded' &&
    signals.existingScriptCount === 0 &&
    signals.repeatedMechanicalOps &&
    !signals.hasToolError &&
    !signals.hasScriptErrorOrTimeout &&
    !signals.hadStall &&
    !signals.hadTakeoverOrHint;
  if (caseBOnly) return 'repeated_mechanical_ops';
  const reasons: string[] = [];
  if (signals.hasToolError) reasons.push('tool_error');
  if (signals.hasScriptErrorOrTimeout) reasons.push('script_error');
  if (signals.hadStall || outcome === 'stalled_resumed') reasons.push('stalled');
  if (signals.hadTakeoverOrHint || outcome === 'takeover_resumed') {
    reasons.push('takeover_or_hint');
  }
  if (outcome === 'failed') reasons.push('failed');
  if (outcome === 'timed_out') reasons.push('timed_out');
  if (reasons.length === 0 && signals.repeatedMechanicalOps) reasons.push('repeated_mechanical_ops');
  return reasons.length === 0 ? 'evolve' : reasons.join(',');
}

/**
 * Pure-ish aggregation from recorded facts to one insights draft. Scrubbing runs before
 * anything is returned, so no free-text secret survives into the persisted row.
 */
export function buildSkillRunInsights(params: BuildSkillRunInsightsInput): SkillRunInsightsDraft {
  const scrub = makeScrub(params.runId);
  const scrubShape = makeShapeScrub(params.runId);
  const attemptEvents = (params.events ?? []).filter(
    (event) =>
      event.nodeId === params.nodeId &&
      event.attempt === params.attempt &&
      (params.itemKey === undefined ||
        params.itemKey === '' ||
        (event as { itemKey?: string }).itemKey === params.itemKey),
  );
  const normalized = normalizeProcessSummary(params.processSummary);
  const baseSteps: SkillProcessSummaryStep[] = (normalized?.steps ?? []).map((step) =>
    scrubStep(step, scrub, scrubShape),
  );

  const toolEndEvents = attemptEvents.filter((event) => event.kind === 'tool_end');
  const canvasToolSteps: SkillProcessSummaryStep[] = toolEndEvents.map((event) => {
    const failed = isToolEndFailed(event);
    const name = scrub(stringField(event.payload, 'toolName') ?? 'tool');
    const error = stringField(event.payload, 'error');
    const step: SkillProcessSummaryStep = { kind: 'tool', name, ok: !failed };
    if (error !== undefined) step.error = scrub(error);
    return step;
  });

  const steps: SkillProcessSummaryStep[] = [...baseSteps];
  if (normalized !== null) {
    // Process summary is the primary trajectory; only failed canvas tool calls missing from
    // it are folded in so an error is never lost to a summary-less emitter.
    for (const candidate of canvasToolSteps) {
      if (candidate.ok !== false) continue;
      const duplicate = steps.some(
        (existing) =>
          existing.kind === 'tool' &&
          existing.name === candidate.name &&
          (existing.ok === false || existing.error !== undefined),
      );
      if (!duplicate) steps.push(candidate);
    }
  } else {
    // Fallback trajectory when the container emitted no process summary at all.
    for (const candidate of canvasToolSteps) steps.push(candidate);
  }

  const eventErrors: string[] = [];
  for (const event of attemptEvents) {
    const error = stringField(event.payload, 'error');
    if (error !== undefined) eventErrors.push(error);
  }
  const processErrors = (normalized?.steps ?? [])
    .map((step) => step.error)
    .filter((error): error is string => error !== undefined && error !== '');
  const errorTexts = [
    params.nodeOutcome.error,
    params.sandboxError ?? undefined,
    ...eventErrors,
    ...processErrors,
  ].filter((text): text is string => typeof text === 'string' && text.trim() !== '');
  const outcomeError = firstNonEmpty(
    params.nodeOutcome.error,
    params.sandboxError ?? undefined,
    ...eventErrors,
  );

  const stalled = attemptEvents.some((event) => {
    if (event.kind !== 'checkpoint_waiting' && event.kind !== 'checkpoint_resolved') return false;
    return stringField(event.payload, 'checkpointKind') === 'stalled';
  });
  const takeover = attemptEvents.some((event) => {
    if (event.kind !== 'checkpoint_waiting' && event.kind !== 'checkpoint_resolved') return false;
    return stringField(event.payload, 'checkpointKind') === 'operator_takeover';
  });
  const hint = attemptEvents.some((event) => {
    if (event.kind === 'steering_applied') return true;
    if (event.kind !== 'checkpoint_resolved') return false;
    return (
      stringField(event.payload, 'hint') !== undefined ||
      stringField(event.payload, 'instruction') !== undefined ||
      stringField(event.payload, 'decision') === 'hint'
    );
  });

  const hasNodeAbortedEvent = attemptEvents.some((event) => event.kind === 'node_aborted');
  const sandboxStatus = params.sandboxStatus ?? null;
  const aborted =
    params.nodeOutcome.status === 'aborted' ||
    sandboxStatus === 'aborted' ||
    hasNodeAbortedEvent ||
    (params.runStatus === 'aborted' && params.nodeOutcome.status !== 'succeeded');

  const sandboxError = params.sandboxError ?? undefined;
  const errorLooksTimeout = /(?:\bETIMEDOUT\b|\btime[ _-]?out\b|\btimed[ _-]?out\b|超时)/iu.test(
    [params.nodeOutcome.error, sandboxError, ...eventErrors, ...processErrors]
      .filter((text): text is string => typeof text === 'string')
      .join('\n'),
  );
  const timedOut =
    !aborted &&
    (params.nodeOutcome.status === 'timed_out' ||
      sandboxStatus === 'timed_out' ||
      errorLooksTimeout);

  let outcome: SkillRunOutcome;
  const succeeded =
    params.nodeOutcome.status === 'succeeded' ||
    (params.nodeOutcome.status !== 'failed' &&
      params.nodeOutcome.status !== 'aborted' &&
      params.nodeOutcome.status !== 'timed_out' &&
      sandboxStatus === 'succeeded');
  if (aborted) outcome = 'aborted';
  else if (succeeded) {
    if (takeover) outcome = 'takeover_resumed';
    else if (stalled) outcome = 'stalled_resumed';
    else outcome = 'succeeded';
  } else if (timedOut) outcome = 'timed_out';
  else outcome = 'failed';

  const repeatedMechanicalOps =
    normalized?.repeatedMechanicalOpsHint === true ||
    looksRepeatedMechanical(steps, outcome, params.existingScriptCount);

  const syntheticSeen = new Set<string>();
  const addSynthetic = (step: SkillProcessSummaryStep): void => {
    const key = `${step.kind}\u0000${step.name}\u0000${String(step.ok ?? '')}\u0000${step.error ?? ''}`;
    if (syntheticSeen.has(key)) return;
    syntheticSeen.add(key);
    steps.push(scrubStep(step, scrub, scrubShape));
  };
  for (const event of attemptEvents) {
    if (event.kind === 'checkpoint_waiting') {
      const kind = stringField(event.payload, 'checkpointKind') ?? 'checkpoint';
      addSynthetic({ kind: 'assistant', name: `checkpoint:${kind}` });
    } else if (event.kind === 'checkpoint_resolved') {
      const kind = stringField(event.payload, 'checkpointKind') ?? 'checkpoint';
      const decision = stringField(event.payload, 'decision');
      const synthetic: SkillProcessSummaryStep = {
        kind: 'assistant',
        name: `checkpoint_resolved:${kind}`,
      };
      if (decision !== undefined) synthetic.ok = decision !== 'stopped';
      addSynthetic(synthetic);
    } else if (event.kind === 'steering_applied') {
      addSynthetic({ kind: 'assistant', name: 'hint' });
    }
  }
  if (outcome !== 'succeeded' && outcomeError !== undefined) {
    const name =
      outcome === 'aborted'
        ? 'node_aborted'
        : outcome === 'timed_out'
          ? 'node_timeout'
          : 'node_failed';
    addSynthetic({ kind: 'assistant', name, ok: false, error: scrub(outcomeError) });
  }

  const hasToolError =
    baseSteps.some(
      (step) =>
        step.kind === 'tool' && (step.ok === false || step.error !== undefined),
    ) ||
    toolEndEvents.some((event) => isToolEndFailed(event));
  const hasScriptErrorOrTimeout = baseSteps.some(
    (step) =>
      step.kind === 'script' && (step.ok === false || step.error !== undefined),
  );
  const externalNoise = errorTexts.some((text) => isExternalNoiseText(text));

  const signals: SkillRunSignals = {
    outcome,
    hasToolError,
    hasScriptErrorOrTimeout,
    hadStall: stalled,
    hadTakeoverOrHint: takeover || hint,
    aborted,
    externalNoise,
    repeatedMechanicalOps,
    existingScriptCount: params.existingScriptCount,
  };

  const summary: SkillProcessSummary = {
    version: 1,
    steps,
    ...(normalized?.retries === undefined ? {} : { retries: normalized.retries }),
    ...(normalized?.outputStructure === undefined
      ? {}
      : { outputStructure: scrubUnknownWith(normalized.outputStructure, scrub) }),
    repeatedMechanicalOpsHint: repeatedMechanicalOps,
  };

  return {
    id: skillRunInsightsId(params.runId, params.nodeId, params.attempt, params.itemKey),
    workspaceId: params.workspaceId,
    runId: params.runId,
    nodeId: params.nodeId,
    attempt: params.attempt,
    ...(params.itemKey === undefined || params.itemKey === '' ? {} : { itemKey: params.itemKey }),
    skillId: params.skillId,
    skillVersion: params.skillVersion,
    variantId: params.variantId,
    outcome,
    triggerReason: evolveTriggerReason(outcome, signals),
    summary,
    signals,
  };
}

/**
 * Read the recorded sandbox evidence for one attempt. `null` means no callback row was ever
 * written (e.g. a fast-tier node that never touched a container).
 */
export async function loadSandboxAttemptEvidence(
  db: RepositoryDb,
  runId: string,
  nodeId: string,
  attempt: number,
  itemKey?: string,
): Promise<SandboxAttemptEvidence | null> {
  const rows = await db
    .select({
      status: sandboxResults.status,
      error: sandboxResults.error,
      processSummary: sandboxResults.processSummary,
    })
    .from(sandboxResults)
    .where(
      and(
        eq(sandboxResults.runId, runId),
        eq(sandboxResults.nodeId, nodeId),
        eq(sandboxResults.itemKey, itemKey ?? ''),
        eq(sandboxResults.attempt, attempt),
      ),
    )
    .limit(1);
  const row = rows[0];
  if (row === undefined) return null;
  return {
    status: row.status ?? null,
    error: row.error ?? null,
    processSummary: row.processSummary ?? null,
  };
}

/** Read the canvas event log rows for one `(runId, nodeId, attempt)`, in seq order. */
export async function loadAttemptCanvasEvents(
  db: RepositoryDb,
  runId: string,
  nodeId: string,
  attempt: number,
  itemKey?: string,
): Promise<CanvasStreamEvent[]> {
  const rows = await db
    .select()
    .from(canvasEvents)
    .where(
      and(
        eq(canvasEvents.runId, runId),
        eq(canvasEvents.nodeId, nodeId),
        eq(canvasEvents.attempt, attempt),
        ...(itemKey === undefined || itemKey === ''
          ? []
          : [eq(canvasEvents.itemKey, itemKey)]),
      ),
    )
    .orderBy(canvasEvents.seq);
  return rows.map((row) => ({
    runId: row.runId,
    nodeId: row.nodeId,
    attempt: row.attempt,
    ...(row.itemKey === null || row.itemKey === undefined ? {} : { itemKey: row.itemKey }),
    seq: row.seq,
    ts: row.ts,
    kind: row.kind as CanvasStreamEvent['kind'],
    payload: (row.payload ?? {}) as Record<string, unknown>,
  }));
}

/**
 * Idempotent write of one attempt's insights. The unique `(runId,nodeId,attempt)` index
 * makes a replayed callback/insights step update the same row instead of double-counting.
 * Scrubbing is applied again here as the final write boundary.
 */
export async function upsertSkillRunInsights(
  db: RepositoryDb,
  draft: SkillRunInsightsDraft,
): Promise<void> {
  const summary = scrubSummary(draft.summary, draft.runId);
  await db
    .insert(skillRunInsights)
    .values({
      id: draft.id,
      workspaceId: draft.workspaceId,
      runId: draft.runId,
      nodeId: draft.nodeId,
      itemKey: draft.itemKey ?? '',
      attempt: draft.attempt,
      skillId: draft.skillId,
      skillVersion: draft.skillVersion,
      variantId: draft.variantId,
      outcome: draft.outcome,
      triggerReason: draft.triggerReason,
      summary,
      signals: draft.signals,
    })
    .onConflictDoUpdate({
      // Issue #52 stage B: the skill_run_insights unique key widened to include item_key (the
      // whole-step case writes ''), so the conflict target must name it too.
      target: [
        skillRunInsights.runId,
        skillRunInsights.nodeId,
        skillRunInsights.itemKey,
        skillRunInsights.attempt,
      ],
      set: {
        workspaceId: draft.workspaceId,
        skillId: draft.skillId,
        skillVersion: draft.skillVersion,
        variantId: draft.variantId,
        outcome: draft.outcome,
        triggerReason: draft.triggerReason,
        summary,
        signals: draft.signals,
      },
    });
}

export interface RecordNodeInsightsInput {
  runId: string;
  workspaceId: string;
  nodeId: string;
  attempt: number;
  itemKey?: string;
  skillId: string;
  skillVersion: string;
  variantId: string | null;
  existingScriptCount: number;
  nodeOutcome: NodeOutcomeFacts;
}

/**
 * Node-end collector used by the run function: load the recorded evidence, aggregate it,
 * and upsert the insights row. Best effort — any failure is logged and returns `null` so
 * evidence collection can never fail the main run or its downstream.
 */
export async function recordSkillRunInsightsAtNodeEnd(
  db: RepositoryDb,
  input: RecordNodeInsightsInput,
): Promise<SkillRunInsightsDraft | null> {
  try {
    const [sandbox, events] = await Promise.all([
      loadSandboxAttemptEvidence(db, input.runId, input.nodeId, input.attempt, input.itemKey),
      loadAttemptCanvasEvents(db, input.runId, input.nodeId, input.attempt, input.itemKey),
    ]);
    const draft = buildSkillRunInsights({
      ...input,
      processSummary: sandbox?.processSummary ?? null,
      sandboxStatus: sandbox?.status ?? null,
      sandboxError: sandbox?.error ?? null,
      events,
    });
    await upsertSkillRunInsights(db, draft);
    return draft;
  } catch (error) {
    console.error(
      `[skill-evolve] failed to record insights for ${input.runId}/${input.nodeId}#${input.attempt}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return null;
  }
}
