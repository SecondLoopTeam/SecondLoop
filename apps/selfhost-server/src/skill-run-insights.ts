import { and, desc, eq, sql } from 'drizzle-orm';
import type {
  CanvasStreamEvent,
  GraphIR,
  SkillProcessSummary,
  SkillProcessSummaryStep,
  SkillRunInsights,
  SkillRunOutcome,
  SkillRunSignals,
  SkillSampleFailureCategory,
  SkillVariantPackage,
  StepNode,
  UsageReport,
  VersionRollingStats,
} from '@secondloop/core';
import {
  SKILL_EVOLVE_TOOL_NAME,
  computeSkillVersionId,
  scrubKnownSecrets,
  scrubPatterns,
  shouldEvolve,
  skillVariantHash,
} from '@secondloop/core';
import { knownRunSecrets, scrubRunText } from '@secondloop/adapters-selfhost';
import { createWorkbenchStore } from '@secondloop/db';
import type { RepositoryDb, WorkbenchStore } from '@secondloop/db';
import {
  canvasEvents,
  runNodeVariantOverrides,
  runs,
  sandboxResults,
  skillEvolutionAttempts,
  skillEvolutionProposals,
  skillRunInsights,
  skillVersionPointers,
  skillVersionSamples,
  skillVersions,
} from '@secondloop/db/schema';
import { supersedeStalePendingProposals } from './skill-evolve-runtime.js';
import { computeStepDefinitionFingerprint } from './skill-evolution-fingerprint.js';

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
  /**
   * Number of companion scripts the latest draft variant already carries (Issue #68);
   * falls back to the frozen snapshot when the draft lacks the node.
   */
  existingScriptCount: number;
  /** Script count in the frozen run snapshot, for diagnosis. */
  snapshotScriptCount?: number;
  /** Definition-fingerprint change unlock (Issue #68); when true Case B may fire once more. */
  unlockedByDefinitionChange?: boolean;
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
  usage: UsageReport | null;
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

const NON_SKILL_INFRA_PATTERNS: readonly RegExp[] = [
  // Model provider / credential / configuration faults. Provider messages must name a
  // credential, a model identifier, or the provider service itself; a bare "invalid model
  // output" or "模型输出中的字段不存在" is a skill/script validation error, not infra noise.
  /\b(?:invalid|incorrect|missing|expired|revoked|empty)\s+api[\s_-]?key\b/i,
  /\bapi[\s_-]?key\s+(?:is\s+)?(?:invalid|missing|required|expired|revoked|incorrect|not\s+(?:set|configured|valid))\b/i,
  /\b(?:incorrect|invalid)\s+api key provided\b/i,
  /\b(?:invalid|unknown|unsupported|unrecognized)\s+model(?:\s+(?:id|name|identifier)|['"`][^'"`\n]+['"`])?\s*(?:$|[.,;:])/i,
  /\bmodel_not_found\b/i,
  /\bno\s+such\s+model\b/i,
  /\bmodel\s+(?:provider|service|api)\b[^\n]{0,24}\b(?:unavailable|not\s+found|does\s+not\s+exist|rate[\s_-]?limit\w*|quota|timeout|timed\s+out|unauthorized|forbidden|authentication|connection|5\d\d|429|401|403|failed|error)\b/i,
  /\bmodel(?!\s+(?:output|response|result|field|fields|content|format|schema|data|message|text)\b)(?:\s+(?:id|name|identifier))?\s+(?:['"`][^'"`\n]+['"`]|[\w./:-]+)\s+(?:was\s+)?(?:not\s+found|does\s+not\s+exist|doesn't\s+exist|is\s+not\s+available|is\s+not\s+supported|is\s+unsupported|is\s+invalid|is\s+unknown)\b/i,
  /\b(?:maximum|max)\s+context\s+(?:length|window|tokens?)\b/i,
  /\bcontext\s+(?:length|window|token\s+limit|limit)\s+(?:exceeded|is\s+too\s+long|too\s+long)\b/i,
  /\bcontext_length_exceeded\b/i,
  // `input too long for the table cell` is a skill input-validation error: only prompt/context/
  // token language marks a model-context overflow.
  /\b(?:prompt|context|tokens?)\s+(?:is\s+)?too\s+long\b/i,
  /\binput\b[^\n]{0,24}\b(?:prompt|context|tokens?)\b[^\n]{0,24}\btoo\s+long\b/i,
  /\btoo\s+many\s+tokens\b/i,
  /\b(?:token|context)\s+limit\s+(?:exceeded|reached)\b/i,
  /\b(?:exceeds?|exceeded)\s+(?:the\s+)?(?:maximum\s+)?context\b/i,
  /\bmodel_unavailable_at_runtime\b/i,
  /\bLLM\s+(?:proxy responded|stream failed|upstream responded)\b/i,
  /\b(?:provider|upstream)\b[^\n]{0,30}\b(?:overloaded|unavailable|rate[\s_-]?limited|responded\s+5\d\d)\b/i,
  /\b(?:insufficient[_ ]quota|exceeded\s+(?:your\s+)?current\s+quota)\b/i,
  /\b(?:api_key_invalid|invalid_api_key|authentication_error|permission_error)\b/i,
  /API\s*Key[^\n]{0,24}(?:无效|缺失|未配置|错误|过期)|(?:缺少|无效的?)\s*(?:API\s*Key|密钥)/iu,
  /模型(?:服务|供应商|接口|API|调用)[^\n]{0,16}(?:不可用|不存在|未找到|限流|配额|超限|超时|鉴权|认证|鉴权失败|连接失败|连接超时|5\d\d|429|401|403|无效|不支持|已停用)/iu,
  /所选模型当前不可用|上下文[^\n]{0,12}(?:超长|过长|超限|超出)/iu,
  // Container / image / sandbox infrastructure failures. Bare `image` is a media kind in this
  // project (`image thumbnail`), so image wording only counts alongside a docker/container/
  // sandbox/镜像/pull context.
  /\b(?:out of memory|oom[- ]killed)\b/i,
  /\bSIGKILL\b/i,
  /\b(?:exit(?:ed)?\s*(?:with\s*)?(?:code|status)?\s*[:=]?\s*137|code\s*137|status\s*137)\b/i,
  /\b(?:no such image|image not found|pull access denied|manifest unknown)\b/i,
  /\bcontainer\s+(?:produced no result JSON|disappeared before reporting|failed to start|start failed)\b/i,
  /\bcontainer\b[^\n]{0,40}\b(?:oom|out of memory|oom[- ]killed|start(?:ing|ed)? failed|failed to start|create failed|create(?:ing|d)? failed|cannot start|disappeared|exited with (?:code|status)\s*137)\b/i,
  /\b(?:docker|sandbox|job)\b[^\n]{0,40}\b(?:oom|out of memory|container (?:start|create|run)?\s*failed|image not found|no such image|pull access denied)\b/i,
  /\b(?:failed|error|unable|cannot)\b[^\n]{0,30}\b(?:create|start|pull|run)\b[^\n]{0,20}\b(?:container|sandbox|docker)\b/i,
  /\b(?:docker|container|sandbox)\b[^\n]{0,40}\b(?:failed|error|unable|cannot)\b[^\n]{0,30}\b(?:create|start|pull|run)\b[^\n]{0,20}\b(?:image|container|sandbox)\b/i,
  /(?:容器|镜像|沙箱)(?:启动|拉取|创建|运行)(?:失败|超时|异常)|(?:容器|镜像|沙箱)(?:OOM|SIGKILL|crash|崩溃|已退出|退出码\s*137)|(?:容器|镜像|沙箱)不存在|镜像(?:不存在|拉取失败)|内存溢出|内存不足|容器\s*OOM|退出码\s*137/iu,
  // CDP / browser process / page crashes.
  /\b(?:Target|Page) crashed\b/i,
  /\b(?:Target page, context or browser|browser|Target|Session|CDP)\b[^\n]{0,40}\b(?:has been closed|closed|disconnected|crashed|terminated|exited)\b/i,
  /浏览器(?:进程)?(?:崩溃|已退出|断开|已关闭|不可用)|页面崩溃|连接已断开|CDP[^\n]{0,20}(?:断开|关闭|崩溃)/iu,
];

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
  ...NON_SKILL_INFRA_PATTERNS,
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

/** True for infrastructure faults that are never evidence about the skill's own logic. */
function isNonSkillInfraFailureText(text: string): boolean {
  if (text === '') return false;
  return NON_SKILL_INFRA_PATTERNS.some((pattern) => pattern.test(text));
}

/** Issue #108 L0 failure taxonomy stored on long-term samples. */
export type SkillFailureClass =
  | 'none'
  | 'external_noise'
  | 'non_skill_failure'
  | 'skill_internal'
  | 'aborted'
  | 'unknown';

/**
 * Classify one attempt into the long-term failure taxonomy. Pure and deterministic so the
 * sample row, the rolling stats exclusion rule and the evolution gate agree on what "noise"
 * means. Succeeded attempts are `none`; aborted, infra and external-noise attempts are
 * excluded from the effective denominator; the rest are skill evidence.
 */
export function classifyFailure(
  signals: SkillRunSignals,
  outcome: SkillRunOutcome,
): SkillFailureClass {
  if (signals.aborted || outcome === 'aborted' || signals.outcome === 'aborted') {
    return 'aborted';
  }
  if (outcome === 'succeeded') return 'none';
  if (signals.nonSkillFailure === true) return 'non_skill_failure';
  if (signals.externalNoise === true) return 'external_noise';
  if (
    signals.fatalToolError === true ||
    signals.hasScriptErrorOrTimeout ||
    signals.hadStall ||
    signals.hadTakeoverOrHint ||
    outcome === 'failed' ||
    outcome === 'timed_out' ||
    outcome === 'stalled_resumed' ||
    outcome === 'takeover_resumed'
  ) {
    return 'skill_internal';
  }
  return 'unknown';
}

/**
 * Map the Issue #108 six-value gate taxonomy onto the frozen T0 `skill_version_samples`
 * closed set (or null for a clean success). Keeping this translation at the persistence
 * boundary lets the pure gate stay expressive without ever writing outside the DB contract.
 */
export function toSampleFailureCategory(
  signals: SkillRunSignals,
  outcome: SkillRunOutcome,
): SkillSampleFailureCategory | null {
  const classification = classifyFailure(signals, outcome);
  switch (classification) {
    case 'none':
      return null;
    case 'external_noise':
      return 'upstream_noise';
    case 'non_skill_failure':
      return 'infra';
    case 'aborted':
      return 'aborted';
    case 'skill_internal':
      if (signals.hasScriptErrorOrTimeout) return 'script_error';
      if (outcome === 'timed_out') return 'timeout';
      if (signals.hadStall || outcome === 'stalled_resumed') return 'stalled';
      if (signals.hadTakeoverOrHint || outcome === 'takeover_resumed') return 'takeover';
      if (signals.fatalToolError === true || signals.hasToolError === true) return 'tool_error';
      return 'other';
    case 'unknown':
      return 'other';
  }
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
  unlockedByDefinitionChange = false,
): boolean {
  if (outcome !== 'succeeded' || (existingScriptCount > 0 && !unlockedByDefinitionChange)) {
    return false;
  }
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
    (signals.existingScriptCount === 0 || signals.unlockedByDefinitionChange === true) &&
    signals.repeatedMechanicalOps &&
    signals.fatalToolError !== true &&
    !signals.hasScriptErrorOrTimeout &&
    !signals.hadStall &&
    !signals.hadTakeoverOrHint;
  if (caseBOnly) return 'repeated_mechanical_ops';
  const reasons: string[] = [];
  if (signals.fatalToolError === true) reasons.push('tool_error');
  if (signals.hasScriptErrorOrTimeout) reasons.push('script_error');
  if (signals.hadStall || outcome === 'stalled_resumed') reasons.push('stalled');
  if (signals.hadTakeoverOrHint || outcome === 'takeover_resumed') {
    reasons.push('takeover_or_hint');
  }
  if (outcome === 'failed') reasons.push('failed');
  if (outcome === 'timed_out') reasons.push('timed_out');
  if (reasons.length === 0 && signals.repeatedMechanicalOps) reasons.push('repeated_mechanical_ops');
  // Issue #68 P1-1: a clean success right after the step definition changed is its own
  // reason — the mechanical-repeat heuristic is intentionally quiet once a script exists.
  if (reasons.length === 0 && signals.unlockedByDefinitionChange === true && outcome === 'succeeded') {
    reasons.push('definition_changed');
  }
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

  const unlockedByDefinitionChange = params.unlockedByDefinitionChange === true;
  const repeatedMechanicalOps =
    normalized?.repeatedMechanicalOpsHint === true ||
    looksRepeatedMechanical(
      steps,
      outcome,
      params.existingScriptCount,
      unlockedByDefinitionChange,
    );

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
  const nonSkillFailure = errorTexts.some((text) => isNonSkillInfraFailureText(text));

  // Issue #68 fatal tool error classification: a failed tool call is fatal when the node's
  // final outcome was not `succeeded`, no successful tool call followed it on the same node
  // (not self-healed), or it is a script/stall/takeover error. A bypassed probe error in a
  // succeeded run (e.g. `read_file ENOENT` followed by a successful write) is recoverable.
  const toolEndEntries = [...attemptEvents]
    .sort((left, right) => left.seq - right.seq)
    .filter((event) => event.kind === 'tool_end')
    .map((event) => ({
      ok: !isToolEndFailed(event),
      name: stringField(event.payload, 'toolName') ?? 'tool',
    }));
  const summaryToolEntries = (normalized?.steps ?? [])
    .filter((step) => step.kind === 'tool')
    .map((step) => ({
      ok: !(step.ok === false || step.error !== undefined),
      name: step.name,
    }));
  let toolTimeline = toolEndEntries.length > 0 ? toolEndEntries : summaryToolEntries;
  if (hasToolError && !toolTimeline.some((entry) => !entry.ok)) {
    // The summary reported a failed tool call but the event log only carried successes; do
    // not silently treat that error as self-healed.
    toolTimeline = [...toolTimeline, { ok: false, name: 'tool' }];
  }
  let fatalToolError = false;
  let recoverableProbeErrors = 0;
  if (hasToolError) {
    const scriptOrInterrupted =
      hasScriptErrorOrTimeout || stalled || takeover || hint;
    for (let index = 0; index < toolTimeline.length; index += 1) {
      const entry = toolTimeline[index];
      if (entry === undefined || entry.ok) continue;
      const followedBySuccess = toolTimeline
        .slice(index + 1)
        .some((candidate) => candidate.ok);
      const isScriptTool =
        entry.name === SKILL_EVOLVE_TOOL_NAME || /script/iu.test(entry.name);
      if (
        outcome !== 'succeeded' ||
        !followedBySuccess ||
        isScriptTool ||
        scriptOrInterrupted
      ) {
        fatalToolError = true;
      } else {
        recoverableProbeErrors += 1;
      }
    }
    if (!fatalToolError && recoverableProbeErrors === 0) fatalToolError = true;
  }

  const signals: SkillRunSignals = {
    outcome,
    hasToolError,
    fatalToolError,
    recoverableProbeErrors,
    hasScriptErrorOrTimeout,
    hadStall: stalled,
    hadTakeoverOrHint: takeover || hint,
    aborted,
    externalNoise,
    ...(nonSkillFailure ? { nonSkillFailure: true } : {}),
    repeatedMechanicalOps,
    existingScriptCount: params.existingScriptCount,
    snapshotScriptCount: params.snapshotScriptCount ?? params.existingScriptCount,
    unlockedByDefinitionChange,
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
      usage: sandboxResults.usage,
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
    usage: (row.usage as UsageReport | null) ?? null,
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

export interface LatestVariantScriptCount {
  /** Scripts carried by the latest draft (or its landed runtime override), snapshot fallback. */
  existingScriptCount: number;
  /** Scripts in the frozen snapshot that was passed in. */
  snapshotScriptCount: number;
}

export interface ResolveLatestVariantScriptCountInput {
  workspaceId: string;
  graphId: string;
  nodeId: string;
  snapshotVariant?: { scripts?: Record<string, string> } | null;
}

/**
 * Resolve the latest draft's companion-script count for Issue #68's Case B convergence rule.
 *
 * The latest landed runtime override for the node wins when one exists; otherwise the draft
 * node's current variant is the latest definition. A draft that lacks the node (deleted /
 * not yet saved) falls back to the snapshot count.
 */
export async function resolveLatestVariantScriptCount(
  deps: { db: RepositoryDb; workbench: WorkbenchStore },
  input: ResolveLatestVariantScriptCountInput,
): Promise<LatestVariantScriptCount> {
  const snapshotScriptCount = Object.keys(input.snapshotVariant?.scripts ?? {}).length;
  try {
    const draft = await deps.workbench.load(input.workspaceId, input.graphId);
    if (draft === null) {
      return { existingScriptCount: snapshotScriptCount, snapshotScriptCount };
    }
    const node = draft.graph.nodes.find(
      (candidate): candidate is StepNode =>
        candidate.id === input.nodeId && candidate.nodeType === 'step',
    );
    if (node === undefined) {
      return { existingScriptCount: snapshotScriptCount, snapshotScriptCount };
    }
    const overrideRows = await deps.db
      .select({
        variant: runNodeVariantOverrides.variant,
        appliedRevision: runNodeVariantOverrides.appliedRevision,
      })
      .from(runNodeVariantOverrides)
      .where(
        and(
          eq(runNodeVariantOverrides.workspaceId, input.workspaceId),
          eq(runNodeVariantOverrides.graphId, input.graphId),
          eq(runNodeVariantOverrides.nodeId, input.nodeId),
        ),
      )
      .orderBy(
        desc(runNodeVariantOverrides.appliedRevision),
        desc(runNodeVariantOverrides.appliedAt),
      )
      .limit(1);
    const override = overrideRows[0];
    // An override only describes the latest draft while it was applied at the current draft
    // revision. A restore (revision moves past it, scripts reset) or a manual script delete
    // must not keep the old override's count alive (P1-2).
    if (override !== undefined && override.appliedRevision === draft.revision) {
      return {
        existingScriptCount: Object.keys(override.variant.scripts ?? {}).length,
        snapshotScriptCount,
      };
    }
    const draftVariant = node.skillRef?.variant;
    if (draftVariant === undefined) {
      return { existingScriptCount: 0, snapshotScriptCount };
    }
    return {
      existingScriptCount: Object.keys(draftVariant.scripts ?? {}).length,
      snapshotScriptCount,
    };
  } catch (error) {
    console.warn(
      `[skill-evolve] failed to resolve latest variant script count for ${input.workspaceId}/${input.graphId}/${input.nodeId}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return { existingScriptCount: snapshotScriptCount, snapshotScriptCount };
  }
}

function average(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[middle] ?? null;
  const left = sorted[middle - 1];
  const right = sorted[middle];
  return left === undefined || right === undefined ? null : (left + right) / 2;
}

type SampleRow = typeof skillVersionSamples.$inferSelect;

function summarizeVersionSamples(rows: readonly SampleRow[]): VersionRollingStats {
  const durations: number[] = [];
  const promptTokens: number[] = [];
  const completionTokens: number[] = [];
  const modelCalls: number[] = [];
  const failureCounts: Record<string, number> = {};
  let successCount = 0;
  let consecutiveFailures = 0;
  let stillConsecutive = true;
  let repeatedMechanicalCount = 0;
  for (const row of rows) {
    const succeeded = row.outcome === 'succeeded';
    if (succeeded) {
      successCount += 1;
      stillConsecutive = false;
    } else {
      if (stillConsecutive) consecutiveFailures += 1;
      const category = row.failureCategory ?? 'unknown';
      failureCounts[category] = (failureCounts[category] ?? 0) + 1;
    }
    if (row.durationMs !== null && row.durationMs !== undefined) durations.push(row.durationMs);
    if (row.promptTokens !== null && row.promptTokens !== undefined) {
      promptTokens.push(row.promptTokens);
    }
    if (row.completionTokens !== null && row.completionTokens !== undefined) {
      completionTokens.push(row.completionTokens);
    }
    if (row.modelCalls !== null && row.modelCalls !== undefined) modelCalls.push(row.modelCalls);
    if ((row.signals as SkillRunSignals | null)?.repeatedMechanicalOps === true) {
      repeatedMechanicalCount += 1;
    }
  }
  const sampleCount = rows.length;
  return {
    sampleCount,
    successCount,
    successRate: sampleCount === 0 ? 0 : successCount / sampleCount,
    meanDurationMs: average(durations),
    p50DurationMs: median(durations),
    meanPromptTokens: average(promptTokens),
    meanCompletionTokens: average(completionTokens),
    meanModelCalls: average(modelCalls),
    consecutiveFailures,
    failureCounts,
    repeatedMechanicalCount,
  };
}

export interface LoadVersionStatsInput {
  workspaceId: string;
  graphId: string;
  nodeId: string;
  versionId?: string;
  windowN?: number;
}

/**
 * Issue #108 L0: the unified rolling-stats reader over long-term `skill_version_samples`.
 *
 * Noise/fault/abort samples are excluded in SQL before the window is applied, so the window
 * is always N effective samples. Rows are read newest-first, which makes
 * `consecutiveFailures` a simple leading run of non-success outcomes.
 */
export async function loadVersionStats(
  db: RepositoryDb,
  input: LoadVersionStatsInput,
): Promise<VersionRollingStats> {
  const conditions = [
    eq(skillVersionSamples.workspaceId, input.workspaceId),
    eq(skillVersionSamples.graphId, input.graphId),
    eq(skillVersionSamples.nodeId, input.nodeId),
    sql`coalesce(${skillVersionSamples.failureCategory}, '') not in ('upstream_noise', 'infra', 'aborted', 'external_noise', 'non_skill_failure') and ${skillVersionSamples.outcome} <> 'aborted'`,
  ];
  if (input.versionId !== undefined) {
    conditions.push(eq(skillVersionSamples.versionId, input.versionId));
  }
  const rows = await db
    .select()
    .from(skillVersionSamples)
    .where(and(...conditions))
    .orderBy(desc(skillVersionSamples.createdAt), desc(skillVersionSamples.id))
    .limit(input.windowN ?? 10);
  return summarizeVersionSamples(rows);
}

interface RunVersionContext {
  graphId: string;
  contentHash?: string;
  versionId?: string;
  variant?: SkillVariantPackage;
}

/**
 * Resolve which immutable content version an attempt ran: a landed runtime override wins,
 * otherwise the frozen run snapshot's variant package is hashed. Missing tables/draft (old
 * fixtures) degrade to an empty context so the insights write still succeeds.
 */
async function resolveRunVersionContext(
  db: RepositoryDb,
  input: { runId: string; nodeId: string },
): Promise<RunVersionContext> {
  const runRows = await db
    .select({ graphId: runs.graphId, graphSnapshot: runs.graphSnapshot })
    .from(runs)
    .where(eq(runs.id, input.runId))
    .limit(1);
  const run = runRows[0];
  const graphId = run?.graphId ?? '';
  const overrideRows = await db
    .select({
      variantHash: runNodeVariantOverrides.variantHash,
      variant: runNodeVariantOverrides.variant,
    })
    .from(runNodeVariantOverrides)
    .where(
      and(
        eq(runNodeVariantOverrides.runId, input.runId),
        eq(runNodeVariantOverrides.nodeId, input.nodeId),
      ),
    )
    .limit(1);
  const override = overrideRows[0];
  let contentHash: string | undefined = override?.variantHash;
  let packageVariant: SkillVariantPackage | undefined;
  if (override !== undefined) {
    packageVariant = {
      skillMarkdown: override.variant.skillMarkdown,
      scripts: { ...(override.variant.scripts ?? {}) },
    };
  }
  if (contentHash === undefined) {
    const snapshot = run?.graphSnapshot as GraphIR | null | undefined;
    const node = snapshot?.nodes?.find(
      (candidate): candidate is StepNode =>
        candidate.id === input.nodeId && candidate.nodeType === 'step',
    );
    const baseVariant = node?.skillRef?.variant;
    if (baseVariant !== undefined) {
      contentHash = skillVariantHash(baseVariant);
      packageVariant = {
        skillMarkdown: baseVariant.skillMarkdown,
        scripts: { ...(baseVariant.scripts ?? {}) },
      };
    }
  }
  const versionId =
    contentHash !== undefined && graphId !== ''
      ? computeSkillVersionId(graphId, input.nodeId, contentHash)
      : undefined;
  return {
    graphId,
    ...(contentHash === undefined ? {} : { contentHash }),
    ...(versionId === undefined ? {} : { versionId }),
    ...(packageVariant === undefined ? {} : { variant: packageVariant }),
  };
}

function finiteInt(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.max(0, Math.round(value))
    : null;
}

function finiteNonNegative(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(0, value) : null;
}

async function recordSkillVersionSample(
  db: RepositoryDb,
  params: {
    draft: SkillRunInsightsDraft;
    version: RunVersionContext;
    usage: UsageReport | null;
  },
): Promise<void> {
  const { draft, version, usage } = params;
  const itemKey = draft.itemKey ?? '';
  if (version.graphId !== '' && version.contentHash !== undefined && version.versionId !== undefined) {
    // Issue #146 anti-pollution: never let a run snapshot *backfill* a candidate version that
    // would leak into automatic evolution. If the content is already a known baseline (an
    // existing version row, or the pointer's active version), record only the sample. Only a
    // genuinely unattributed new snapshot is registered, and then as `observed_unattributed`
    // (excluded from automatic optimisation candidates / degradation alerts).
    const existingRows = await db
      .select({ id: skillVersions.id })
      .from(skillVersions)
      .where(
        and(
          eq(skillVersions.graphId, version.graphId),
          eq(skillVersions.nodeId, draft.nodeId),
          eq(skillVersions.contentHash, version.contentHash),
        ),
      )
      .limit(1);
    let alreadyKnown = existingRows.length > 0;
    if (!alreadyKnown) {
      // A minimal fixture may not create `skill_version_pointers`; a missing table means
      // "no pointer", never a reason to skip recording the sample.
      try {
        const pointerRows = await db
          .select({ activeVersionId: skillVersionPointers.activeVersionId })
          .from(skillVersionPointers)
          .where(
            and(
              eq(skillVersionPointers.workspaceId, draft.workspaceId),
              eq(skillVersionPointers.graphId, version.graphId),
              eq(skillVersionPointers.nodeId, draft.nodeId),
            ),
          )
          .limit(1);
        const activeVersionId = pointerRows[0]?.activeVersionId ?? null;
        if (activeVersionId !== null) {
          const activeRows = await db
            .select({ contentHash: skillVersions.contentHash })
            .from(skillVersions)
            .where(eq(skillVersions.id, activeVersionId))
            .limit(1);
          if (activeRows[0]?.contentHash === version.contentHash) alreadyKnown = true;
        }
      } catch {
        // No pointer table in this fixture — treat as unattributed.
      }
    }
    if (!alreadyKnown) {
      await db
        .insert(skillVersions)
        .values({
          id: version.versionId,
          workspaceId: draft.workspaceId,
          graphId: version.graphId,
          nodeId: draft.nodeId,
          contentHash: version.contentHash,
          status: 'candidate',
          origin: 'observed_unattributed',
          skillId: draft.skillId,
          baseSkillVersion: draft.skillVersion,
          ...(version.variant === undefined ? {} : { variant: version.variant }),
        })
        .onConflictDoNothing({
          target: [skillVersions.graphId, skillVersions.nodeId, skillVersions.contentHash],
        });
    }
  }
  const failureCategory = toSampleFailureCategory(draft.signals, draft.outcome);
  await db
    .insert(skillVersionSamples)
    .values({
      id: `svs:${draft.runId}:${draft.nodeId}:${itemKey}:${draft.attempt}`,
      workspaceId: draft.workspaceId,
      graphId: version.graphId,
      nodeId: draft.nodeId,
      contentHash: version.contentHash ?? null,
      versionId: version.versionId ?? null,
      runId: draft.runId,
      itemKey,
      attempt: draft.attempt,
      skillId: draft.skillId,
      skillVersion: draft.skillVersion,
      outcome: draft.outcome,
      failureCategory,
      durationMs: finiteInt(usage?.durationMs),
      promptTokens: finiteInt(usage?.promptTokens),
      completionTokens: finiteInt(usage?.completionTokens),
      sandboxSeconds: finiteNonNegative(usage?.sandboxSeconds),
      modelCalls: finiteInt(usage?.modelCalls),
      stepCount: draft.summary.steps.length,
      retries: draft.summary.retries ?? 0,
      signals: draft.signals,
    })
    .onConflictDoNothing({
      target: [
        skillVersionSamples.runId,
        skillVersionSamples.nodeId,
        skillVersionSamples.itemKey,
        skillVersionSamples.attempt,
      ],
    });
}

export interface RecordedSkillRunInsights extends SkillRunInsightsDraft {
  graphId?: string;
  contentHash?: string;
  versionId?: string;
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
  /** Snapshot script count for diagnostic signals; defaults to `existingScriptCount`. */
  snapshotScriptCount?: number;
  nodeOutcome: NodeOutcomeFacts;
}

interface DefinitionChangeForRun {
  unlockedByDefinitionChange: boolean;
}

/**
 * Compare the node's current definition fingerprint with the node's latest applied
 * proposal (Issue #68). A mismatch means the operator edited the step after the last
 * evolution, which unlocks one Case B pass and supersedes stale pending suggestions.
 */
async function resolveDefinitionChangeForRun(
  db: RepositoryDb,
  input: { runId: string; workspaceId: string; nodeId: string },
): Promise<DefinitionChangeForRun> {
  const runRows = await db
    .select({ graphId: runs.graphId, graphSnapshot: runs.graphSnapshot })
    .from(runs)
    .where(eq(runs.id, input.runId))
    .limit(1);
  const run = runRows[0];
  if (run === undefined) return { unlockedByDefinitionChange: false };
  const graphSnapshot = run.graphSnapshot as GraphIR | null;
  let draftNode: StepNode | undefined;
  try {
    const draft = await createWorkbenchStore(db).load(input.workspaceId, run.graphId);
    const found = draft?.graph.nodes.find(
      (candidate): candidate is StepNode =>
        candidate.id === input.nodeId && candidate.nodeType === 'step',
    );
    draftNode = found;
  } catch {
    draftNode = undefined;
  }
  const snapshotNode = graphSnapshot?.nodes?.find(
    (candidate): candidate is StepNode =>
      candidate.id === input.nodeId && candidate.nodeType === 'step',
  );
  const node = draftNode ?? snapshotNode;
  if (node === undefined) return { unlockedByDefinitionChange: false };
  const currentFingerprint = computeStepDefinitionFingerprint(node);
  await supersedeStalePendingProposals(db, {
    workspaceId: input.workspaceId,
    graphId: run.graphId,
    nodeId: input.nodeId,
    currentFingerprint,
  });
  const appliedRows = await db
    .select({ definitionFingerprint: skillEvolutionProposals.definitionFingerprint })
    .from(skillEvolutionProposals)
    .where(
      and(
        eq(skillEvolutionProposals.workspaceId, input.workspaceId),
        eq(skillEvolutionProposals.graphId, run.graphId),
        eq(skillEvolutionProposals.nodeId, input.nodeId),
        eq(skillEvolutionProposals.status, 'applied'),
      ),
    )
    .orderBy(desc(skillEvolutionProposals.createdAt), desc(skillEvolutionProposals.id))
    .limit(1);
  const lastAppliedFingerprint = appliedRows[0]?.definitionFingerprint ?? null;
  if (lastAppliedFingerprint === null || lastAppliedFingerprint === currentFingerprint) {
    return { unlockedByDefinitionChange: false };
  }
  // A `no_change_needed` attempt means this definition fingerprint was already evaluated and
  // the model chose not to change it. Treat it as evaluated so the unlock is one-shot and
  // does not call the model on every later successful run (P1-1).
  const noChangeRows = await db
    .select({ gateSummary: skillEvolutionAttempts.gateSummary })
    .from(skillEvolutionAttempts)
    .where(
      and(
        eq(skillEvolutionAttempts.workspaceId, input.workspaceId),
        eq(skillEvolutionAttempts.graphId, run.graphId),
        eq(skillEvolutionAttempts.nodeId, input.nodeId),
        eq(skillEvolutionAttempts.reasonCode, 'no_change_needed'),
      ),
    );
  const alreadyEvaluated = noChangeRows.some(
    (row) => row.gateSummary?.definitionFingerprint === currentFingerprint,
  );
  return {
    unlockedByDefinitionChange: !alreadyEvaluated,
  };
}

/**
 * Node-end collector used by the run function: load the recorded evidence, aggregate it,
 * and upsert the insights row. Best effort — any failure is logged and returns `null` so
 * evidence collection can never fail the main run or its downstream.
 */
export async function recordSkillRunInsightsAtNodeEnd(
  db: RepositoryDb,
  input: RecordNodeInsightsInput,
): Promise<RecordedSkillRunInsights | null> {
  try {
    const [sandbox, events, definitionChange, version] = await Promise.all([
      loadSandboxAttemptEvidence(db, input.runId, input.nodeId, input.attempt, input.itemKey),
      loadAttemptCanvasEvents(db, input.runId, input.nodeId, input.attempt, input.itemKey),
      resolveDefinitionChangeForRun(db, input).catch((error: unknown) => {
        console.warn(
          `[skill-evolve] failed to evaluate definition fingerprint change for ${input.runId}/${input.nodeId}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
        return { unlockedByDefinitionChange: false };
      }),
      resolveRunVersionContext(db, input).catch((error: unknown): RunVersionContext => {
        console.warn(
          `[skill-evolve] failed to resolve run version for ${input.runId}/${input.nodeId}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
        return { graphId: '' };
      }),
    ]);
    const draft = buildSkillRunInsights({
      ...input,
      unlockedByDefinitionChange: definitionChange.unlockedByDefinitionChange,
      processSummary: sandbox?.processSummary ?? null,
      sandboxStatus: sandbox?.status ?? null,
      sandboxError: sandbox?.error ?? null,
      events,
    });
    await upsertSkillRunInsights(db, draft);
    if (version.graphId !== '') {
      try {
        await recordSkillVersionSample(db, {
          draft,
          version,
          usage: sandbox?.usage ?? null,
        });
      } catch (error) {
        // The long-term sample table may be absent on an older local database; insights
        // collection must never fail because of it.
        console.warn(
          `[skill-evolve] failed to record long-term sample for ${input.runId}/${input.nodeId}#${input.attempt}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }
    return {
      ...draft,
      ...(version.graphId === '' ? {} : { graphId: version.graphId }),
      ...(version.contentHash === undefined ? {} : { contentHash: version.contentHash }),
      ...(version.versionId === undefined ? {} : { versionId: version.versionId }),
    };
  } catch (error) {
    console.error(
      `[skill-evolve] failed to record insights for ${input.runId}/${input.nodeId}#${input.attempt}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return null;
  }
}
