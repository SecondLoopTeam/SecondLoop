import { randomUUID } from 'node:crypto';
import { lstat, readFile, readdir, realpath, stat } from 'node:fs/promises';
import { join, sep } from 'node:path';
import { and, desc, eq } from 'drizzle-orm';
import {
  artifacts,
  runs,
  skillEvolutionProposals,
  skillRunInsights,
} from '@secondloop/db/schema';
import { knownRunSecrets } from '@secondloop/adapters-selfhost';
import type { SkillSelfTestRunner } from '@secondloop/adapters-selfhost';
import {
  SKILL_EVOLVE_REQUESTED_EVENT,
  canonicalJson,
  computeSkillVersionId,
  diffSkillVariants,
  normalizeBlackboard,
  sha256Hex,
  skillVariantHash,
  type GraphIR,
  type SkillVariantOverride,
  type SkillVariantPackage,
  type StepNode,
} from '@secondloop/core';
import type { Dependencies } from './deps.js';
import {
  applyOrStageSkillEvolution,
  buildSkillVariantOverride,
  evaluateSkillEvolutionGates,
  evaluateStaticGates,
  variantDeclaresExternalTools,
  type SkillEvolutionCandidate,
  type SkillEvolutionGateFailure,
  type SkillEvolutionGateOptions,
  type SkillEvolutionGateResult,
  type SkillEvolutionSelfTestReplay,
} from './skill-evolve-guard.js';
import { computeStepDefinitionFingerprint } from './skill-evolution-fingerprint.js';
import {
  buildSkillEvolvePrompt,
  normalizeProposedSkillVariant,
  parseSkillEvolveOutput,
  SkillEvolveOutputError,
  type SkillEvolveBaselineStats,
  type SkillEvolveFailureCluster,
} from './skill-evolve-prompt.js';
import { loadVersionStats } from './skill-run-insights.js';
import { defineDepsWorkflowFunction, sendDepsWorkflowEvent } from './factories/scheduler.js';
import {
  EVOLUTION_BRAKE_FAILURE_THRESHOLD,
  EVOLUTION_MIN_INTERVAL_MS,
  appliedProposalForFingerprint,
  claimNextAbsorbEntry,
  enqueueAbsorbEntry,
  finishSkillEvolutionAttempt,
  insightFingerprint,
  listRecentSkillEvolutionAttempts,
  loadAbsorbEntryStatus,
  loadRunNodeVariantOverride,
  markAbsorbEntry,
  oldestPendingAbsorbEntry,
  recordRunNodeVariantOverride,
  releaseEvolutionClaim,
  renewEvolutionClaim,
  startSkillEvolutionAttempt,
  supersedeStalePendingProposals,
  tryAcquireEvolutionClaim,
  type AbsorbEntryStatus,
} from './skill-evolve-runtime.js';

export { EVOLUTION_MIN_INTERVAL_MS } from './skill-evolve-runtime.js';

/**
 * Issue #42 WP5: the background, asynchronous Skill evolution engine.
 *
 * One Inngest function consumes `secondloop/skill.evolve.requested` for one finished attempt
 * (`runId`, `nodeId`, `attempt`), reads the recorded desensitised insights plus the node's
 * current draft variant, asks the fast-tier model for one complete candidate package, and
 * runs the WP6 four-gate pipeline. A failing candidate gets the gate failures fed back and
 * retries until it passes or repeats the same failure (no fixed round cap); a passing
 * candidate is applied (or staged on a draft revision conflict) and recorded as a proposal.
 *
 * Every failure — missing insights, missing draft node, model error, parse error, gate
 * rejection or a DB hiccup — is logged and returned as a result object; nothing here throws
 * into the run function or the main workflow.
 */

export interface SkillEvolutionRequest {
  runId: string;
  nodeId: string;
  attempt: number;
  /**
   * Per-item identity (Issue #52 stage B review P0-3); absent for a whole-step attempt.
   *
   * Two items of one node run attempt 1 at the same time, so every identity built from a
   * request — the in-process idempotency key, the absorb-pool row, the insights lookup — has to
   * carry it or the second item's evolution is silently folded into the first's.
   */
  itemKey?: string;
}

/**
 * `queued` is not a failure: another evolution for the same `(run, node)` held the single-writer
 * claim, so this attempt was parked in the absorb queue and will be drained (deduplicated or
 * merged) as soon as the active writer lands.
 */
export type SkillEvolutionRunStatus =
  | 'applied'
  | 'pending'
  | 'queued'
  | 'abandoned'
  | 'skipped'
  | 'failed';

export interface SkillEvolutionRunResult {
  status: SkillEvolutionRunStatus;
  reason?: string;
  proposalId?: string;
  attempts?: number;
  summary?: string;
}

export interface SkillEvolutionEngineOptions {
  /** Test seam / custom self-test runner forwarded to the WP6 gate evaluator. */
  selfTestRunner?: SkillSelfTestRunner;
  /**
   * The summary of the version this candidate is merging into (Issue #52 stage B).
   *
   * Set only by the absorb-queue drain: the node already landed one evolution, so the new
   * evidence must be folded into that newest version rather than re-derived from the older
   * one it was originally observed against.
   */
  mergeWith?: string;
  /** Cap on how many queued entries one drain absorbs (protects a single Inngest step). */
  maxAbsorbEntries?: number;
}

const MAX_KNOWN_VALUE_LENGTH = 8_192;
const MAX_KNOWN_VALUES = 500;
/** Minimum length for a non-secret blackboard/asset value to count as one-time evidence. */
const MIN_ONE_TIME_VALUE_LENGTH = 6;
/** Known secrets must still be scrubbed from length 4 (scrubKnownSecrets' own floor). */
const MIN_SECRET_VALUE_LENGTH = 4;

/**
 * Low-information generic tokens that appear in ordinary blackboards (`format: "json"`,
 * `platform: "douyin"`, `"true"`, `"markdown"`, …). Treating them as one-time evidence made
 * gate 2 reject any candidate that happened to mention the same word (Issue #42 P1-2).
 */
const LOW_SIGNAL_ONE_TIME_VALUES = new Set([
  'json',
  'douyin',
  'true',
  'false',
  'text',
  'markdown',
  'html',
  'csv',
  'xml',
  'yaml',
  'yml',
  'plain',
  'string',
  'number',
  'boolean',
  'object',
  'array',
  'null',
  'undefined',
  'none',
  'empty',
  'default',
  'test',
  'demo',
  'example',
  'sample',
  'todo',
  'success',
  'failed',
  'error',
  'image',
  'video',
  'audio',
  'file',
  'list',
  'item',
  'items',
  'data',
  'content',
  'title',
  'body',
  'summary',
  'status',
  'result',
  'page',
  'web',
  'browser',
  'pdf',
  'png',
  'jpg',
  'jpeg',
  'gif',
  'webp',
  'txt',
  'md',
  'ts',
  'js',
  'mjs',
  'cjs',
  'sh',
  'py',
  'doc',
  'docx',
  'xlsx',
  'utf-8',
  'utf8',
]);

function genericDeliverableFileName(value: string): boolean {
  const segments = value.trim().split(/[\\/]/u).filter((segment) => segment !== '');
  const base = (segments.at(-1) ?? value).toLowerCase();
  if (base === 'manifest.json' || base === 'report.json') return true;
  return /^output\.[a-z0-9]+$/u.test(base);
}

/** Whether a value carries enough signal to be a run-specific, one-time value. */
function looksHighSignalOneTimeValue(value: string): boolean {
  const lower = value.toLowerCase();
  if (LOW_SIGNAL_ONE_TIME_VALUES.has(lower)) return false;
  if (genericDeliverableFileName(value)) return false;
  // Full URLs / storage URIs and anything with a unique id or timestamp-like number.
  if (/^[a-z][a-z0-9+.-]*:\/\//iu.test(value)) return true;
  if (/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/iu.test(value)) return true;
  if (/\d{4,}/u.test(value)) return true;
  // Short account-like ids (e.g. `wxid_abc123`) still carry a numeric suffix.
  if (value.length >= 8 && /\d{3,}/u.test(value)) return true;
  // Long business values (names, phrases, ids) are specific enough to be one-time.
  return value.length >= 12;
}

interface KnownValueContext {
  previousSkillMarkdown?: string;
  force?: boolean;
}

function addKnownValue(
  out: Set<string>,
  candidate: unknown,
  context: KnownValueContext = {},
): void {
  if (typeof candidate !== 'string') return;
  const trimmed = candidate.trim();
  if (trimmed === '') return;
  const force = context.force === true;
  if (trimmed.length < (force ? MIN_SECRET_VALUE_LENGTH : MIN_ONE_TIME_VALUE_LENGTH)) return;
  if (!force) {
    if (context.previousSkillMarkdown?.includes(trimmed) === true) return;
    if (!looksHighSignalOneTimeValue(trimmed)) return;
  }
  if (out.size >= MAX_KNOWN_VALUES) return;
  out.add(trimmed.length > MAX_KNOWN_VALUE_LENGTH ? trimmed.slice(0, MAX_KNOWN_VALUE_LENGTH) : trimmed);
}

function visitKnownValues(
  out: Set<string>,
  value: unknown,
  context: KnownValueContext,
  depth = 0,
): void {
  if (out.size >= MAX_KNOWN_VALUES || depth > 8) return;
  if (typeof value === 'string' || typeof value === 'number') {
    addKnownValue(out, String(value), context);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) visitKnownValues(out, item, context, depth + 1);
    return;
  }
  if (value !== null && typeof value === 'object') {
    for (const item of Object.values(value as Record<string, unknown>)) {
      visitKnownValues(out, item, context, depth + 1);
    }
  }
}

function fileNameOf(uri: string): string | undefined {
  const withoutQuery = uri.trim().split(/[?#]/u)[0] ?? '';
  const segments = withoutQuery.split(/[\\/]/u).filter((segment) => segment !== '');
  const last = segments.at(-1);
  return last === undefined || last === '' ? undefined : last;
}

/**
 * Collect the one-time business values that must never be baked into a candidate variant.
 *
 * Sources, all read-only and memory-only (never written to a prompt or skill):
 * - the run's blackboard `entries` values (the shared non-sensitive parameters);
 * - shared asset names / URIs and their file names;
 * - text artifact summaries and artifact file names (`artifacts.storageUri` basename) for the run;
 * - the in-memory known-secret registry for the run (`knownRunSecrets`);
 * - decrypted vault values for the blackboard's filled `secretRefs`, when a vault is wired.
 *
 * Low-signal values are excluded so gate 2 does not reject ordinary skill wording (Issue #42
 * P1-2): generic deliverable file names (`report.json`, `manifest.json`, `output.*`), common
 * format/type/platform words, short tokens, and words already present in the current
 * `SKILL.md` template. Known secrets/vault plaintext are always kept. Anything unavailable
 * degrades to the remaining sources rather than failing the evolution attempt.
 */
export async function collectKnownOneTimeValues(
  deps: Dependencies,
  input: {
    runId: string;
    workspaceId: string;
    blackboard: unknown;
    /** Current template body; existing words in it are not new one-time values. */
    previousSkillMarkdown?: string;
  },
): Promise<string[]> {
  const values = new Set<string>();
  const blackboard = normalizeBlackboard(input.blackboard);
  const context: KnownValueContext = {
    ...(input.previousSkillMarkdown === undefined
      ? {}
      : { previousSkillMarkdown: input.previousSkillMarkdown }),
  };
  const secretContext: KnownValueContext = { force: true };

  for (const entry of Object.values(blackboard.entries)) {
    visitKnownValues(values, entry, context);
  }
  for (const uri of Object.values(blackboard.assetUris)) {
    addKnownValue(values, uri, context);
    const name = fileNameOf(uri);
    if (name !== undefined) addKnownValue(values, name, context);
  }
  for (const asset of blackboard.assets) {
    addKnownValue(values, asset.name, context);
    if (asset.uri !== undefined) {
      addKnownValue(values, asset.uri, context);
      const name = fileNameOf(asset.uri);
      if (name !== undefined) addKnownValue(values, name, context);
    }
  }

  for (const secret of knownRunSecrets(input.runId)) addKnownValue(values, secret, secretContext);
  const vault = deps.secretVault;
  if (vault !== undefined) {
    for (const ref of Object.values(blackboard.secretRefs)) {
      if (!ref.filled) continue;
      try {
        const plaintext = await vault.get(input.workspaceId, ref.vaultId);
        if (plaintext !== null) addKnownValue(values, plaintext, secretContext);
      } catch {
        // A missing/deleted vault row is not fatal: the remaining sources still apply.
      }
    }
  }

  try {
    const artifactRows = await deps.db
      .select({ summary: artifacts.summary, storageUri: artifacts.storageUri })
      .from(artifacts)
      .where(
        and(
          eq(artifacts.runId, input.runId),
          eq(artifacts.workspaceId, input.workspaceId),
        ),
      );
    for (const row of artifactRows) {
      addKnownValue(values, row.summary, context);
      addKnownValue(values, row.storageUri, context);
      const name = fileNameOf(row.storageUri);
      if (name !== undefined) addKnownValue(values, name, context);
    }
  } catch (error) {
    console.error(
      `[skill-evolve] failed to read artifacts for known-value collection (${input.runId}): ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }

  return [...values];
}

/**
 * Load the desensitised long-term baseline for the reflection prompt (Issue #109 L2).
 *
 * Uses A1's `loadVersionStats`, which already excludes noise/fault/abort samples and returns
 * aggregate rates/means and per-category failure counts — never a raw payload. This is
 * advisory context, so a missing table (older/partial DB) or a read error degrades to no
 * baseline instead of failing the evolution.
 */
async function loadEvolutionPromptBaseline(
  deps: Dependencies,
  params: { workspaceId: string; graphId: string; nodeId: string; versionId?: string },
): Promise<{
  baselineStats?: SkillEvolveBaselineStats;
  failureClusters?: SkillEvolveFailureCluster[];
}> {
  const query = async (versionId?: string): Promise<Awaited<ReturnType<typeof loadVersionStats>>> =>
    await loadVersionStats(deps.db, {
      workspaceId: params.workspaceId,
      graphId: params.graphId,
      nodeId: params.nodeId,
      ...(versionId === undefined ? {} : { versionId }),
    });
  try {
    // Prefer the current stable version's own samples; fall back to the node aggregate when it
    // has none yet so a fresh version still sees the node's recent history (P2-1).
    let stats = params.versionId === undefined ? await query() : await query(params.versionId);
    if (stats.sampleCount <= 0 && params.versionId !== undefined) stats = await query();
    if (stats.sampleCount <= 0) return {};
    const baselineStats: SkillEvolveBaselineStats = {
      successRate: stats.successRate,
      sampleCount: stats.sampleCount,
      meanDurationMs: stats.meanDurationMs,
      meanPromptTokens: stats.meanPromptTokens,
      meanCompletionTokens: stats.meanCompletionTokens,
      meanModelCalls: stats.meanModelCalls,
    };
    const failureClusters: SkillEvolveFailureCluster[] = Object.entries(stats.failureCounts)
      .map(([category, count]) => ({ category, count }))
      .filter((cluster) => cluster.count > 0);
    return {
      baselineStats,
      ...(failureClusters.length === 0 ? {} : { failureClusters }),
    };
  } catch {
    // No long-term samples table / no rows; the prompt omits the (advisory) baseline block.
    return {};
  }
}

function formatGateFailure(failure: SkillEvolutionGateFailure): string {
  return `[${failure.gate}${failure.script === undefined ? '' : `:${failure.script}`}] ${failure.message}`;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Stable no-progress key for a model-call failure.
 *
 * Upstream error bodies can carry dynamic request/trace ids, so the raw message must not be
 * the loop's only repeat signal; the HTTP status/error name/code is stable across retries.
 */
function modelCallErrorKey(error: unknown, message: string): string {
  const statusFromMessage = /llm upstream responded (\d{3})/u.exec(message)?.[1];
  const record =
    typeof error === 'object' && error !== null
      ? (error as { name?: unknown; statusCode?: unknown; status?: unknown; code?: unknown })
      : {};
  const status =
    statusFromMessage ??
    (typeof record.statusCode === 'number'
      ? String(record.statusCode)
      : typeof record.status === 'number'
        ? String(record.status)
        : undefined);
  const name =
    typeof record.name === 'string' && record.name !== ''
      ? record.name
      : error instanceof Error
        ? error.name
        : 'Error';
  const code = typeof record.code === 'string' && record.code !== '' ? `/${record.code}` : '';
  return `模型调用失败：${status === undefined ? name : `HTTP ${status}`}${code}`;
}

export function parseSkillEvolutionRequest(data: unknown): SkillEvolutionRequest | null {
  if (data === null || typeof data !== 'object' || Array.isArray(data)) return null;
  const record = data as Record<string, unknown>;
  const runId = record['runId'];
  const nodeId = record['nodeId'];
  const attempt = record['attempt'];
  const itemKey = record['itemKey'];
  if (typeof runId !== 'string' || runId === '') return null;
  if (typeof nodeId !== 'string' || nodeId === '') return null;
  if (typeof attempt !== 'number' || !Number.isInteger(attempt) || attempt < 0) return null;
  if (itemKey !== undefined && typeof itemKey !== 'string') return null;
  return {
    runId,
    nodeId,
    attempt,
    ...(itemKey === undefined || itemKey === '' ? {} : { itemKey }),
  };
}

function attemptKey(request: SkillEvolutionRequest): string {
  return `${request.runId}\u0000${request.nodeId}\u0000${request.itemKey ?? ''}\u0000${String(request.attempt)}`;
}

/**
 * In-process idempotency cache, scoped per `Dependencies` instance.
 *
 * A duplicate delivery (same `runId`/`nodeId`/`attempt`) within one process returns the first
 * result and never asks the model or mutates the draft twice; concurrent duplicates share the
 * same in-flight promise. Inngest's memoized step adds cross-restart idempotency for the same
 * function run. A failed attempt is evicted so a transport failure can still be retried.
 */
const evolutionRuns = new WeakMap<object, Map<string, Promise<SkillEvolutionRunResult>>>();

function bucketFor(deps: Dependencies): Map<string, Promise<SkillEvolutionRunResult>> {
  const key = deps as unknown as object;
  let bucket = evolutionRuns.get(key);
  if (bucket === undefined) {
    bucket = new Map();
    evolutionRuns.set(key, bucket);
  }
  return bucket;
}

/**
 * Execute (or reuse) the evolution for one `(runId, nodeId, attempt)`.
 *
 * Never throws: any exception is logged and mapped to `{ status: 'failed' }`. The returned
 * promise is cached per deps instance so duplicate triggers are idempotent.
 */
export async function executeSkillEvolution(
  deps: Dependencies,
  request: SkillEvolutionRequest,
  options: SkillEvolutionEngineOptions = {},
): Promise<SkillEvolutionRunResult> {
  const bucket = bucketFor(deps);
  const key = attemptKey(request);
  const existing = bucket.get(key);
  if (existing !== undefined) return await existing;

  const pending = runSerializedEvolution(deps, request, options)
    .catch((error: unknown): SkillEvolutionRunResult => {
      console.error(
        `[skill-evolve] evolution failed for ${request.runId}/${request.nodeId}#${request.attempt}: ${errorMessage(error)}`,
      );
      return { status: 'failed', reason: errorMessage(error) };
    })
    .then((result) => {
      // `queued` is evicted too (review P1-1): the request is parked in the absorb pool, so a
      // later delivery for the same attempt must be able to try again — keeping the cached
      // "another evolution is in flight" result made this process never drain the row it had
      // just written, even after the winner released the lease.
      if (result.status === 'failed' || result.status === 'queued') bucket.delete(key);
      return result;
    });
  bucket.set(key, pending);
  return await pending;
}

/**
 * Run one evolution under the per-`(run, node)` single-writer claim, then drain the queue
 * (Issue #52 stage B, strategy B).
 *
 * Two items of the same node can finish at almost the same instant and each ask for an
 * evolution; the claim is a single `INSERT ... ON CONFLICT DO UPDATE ... WHERE` statement, so
 * exactly one of them executes and writes. The losers are parked in the absorb queue with the
 * fingerprint of their evidence and are drained by the winner in arrival order — deduplicated
 * when an applied proposal already answers the same evidence, merged into the newest variant
 * otherwise. A failed drain never changes the caller's own result.
 */
interface AttemptContext {
  id: string;
  startedAt: Date;
  finished: boolean;
  /** Step-definition fingerprint the attempt ran against (cached for exception summaries). */
  definitionFingerprint?: string;
}

async function beginEvolutionAttempt(
  deps: Dependencies,
  request: SkillEvolutionRequest,
): Promise<AttemptContext | null> {
  const runRows = await deps.db
    .select({ workspaceId: runs.workspaceId, graphId: runs.graphId })
    .from(runs)
    .where(eq(runs.id, request.runId))
    .limit(1);
  const run = runRows[0];
  if (run === undefined) return null;
  const fingerprint = await fingerprintForRequest(deps, request).catch(() => null);
  const started = await startSkillEvolutionAttempt(deps.db, {
    workspaceId: run.workspaceId,
    graphId: run.graphId,
    nodeId: request.nodeId,
    runId: request.runId,
    attempt: request.attempt,
    ...(request.itemKey === undefined ? {} : { itemKey: request.itemKey }),
    ...(fingerprint === null ? {} : { insightFingerprint: fingerprint }),
  });
  return { id: started.id, startedAt: started.startedAt, finished: false };
}

async function finishAttemptContext(
  deps: Dependencies,
  context: AttemptContext,
  params: {
    status: 'applied' | 'pending' | 'failed' | 'skipped';
    reasonCode?: string;
    reasonMessage?: string;
    gateStatus?: string;
    gateSummary?: Record<string, unknown>;
    rounds?: number;
    durationMs?: number;
  },
): Promise<void> {
  if (context.finished) return;
  context.finished = true;
  await finishSkillEvolutionAttempt(deps.db, {
    id: context.id,
    ...params,
    durationMs: params.durationMs ?? Date.now() - context.startedAt.getTime(),
    finishedAt: new Date(),
  }).catch((error: unknown) => {
    console.error(
      `[skill-evolve] failed to record attempt ${context.id}: ${errorMessage(error)}`,
    );
  });
}

async function runSerializedEvolution(
  deps: Dependencies,
  request: SkillEvolutionRequest,
  options: SkillEvolutionEngineOptions,
): Promise<SkillEvolutionRunResult> {
  const token = randomUUID();

  /** The body a claim holder runs: settle-or-evolve this attempt, then drain the queue. */
  const runAsClaimHolder = async (
    context: AttemptContext | null,
  ): Promise<SkillEvolutionRunResult> => {
    // A replayed delivery of an attempt the previous writer's drain already settled must not
    // evolve the same evidence a second time on the newer base: the queue row is the record of
    // that decision, and it is only written by a claim holder.
    const settled = await loadAbsorbEntryStatus(deps.db, {
      runId: request.runId,
      nodeId: request.nodeId,
      ...(request.itemKey === undefined ? {} : { itemKey: request.itemKey }),
      attempt: request.attempt,
    });
    if (settled !== null && settled !== 'pending' && settled !== 'absorbing') {
      if (context !== null) {
        await finishAttemptContext(deps, context, {
          status: 'skipped',
          reasonCode: 'already_settled',
          reasonMessage: `该尝试已由之前的优化处理（${settled}）`,
        });
      }
      return { status: 'skipped', reason: `already ${settled} by an earlier evolution` };
    }
    const result = await runSkillEvolutionOnce(deps, request, options, token, context);
    return await drainAbsorbPool(
      deps,
      request,
      options,
      {
        firstResult: result,
        ownAttempt: { itemKey: request.itemKey ?? '', attempt: request.attempt },
      },
      token,
    );
  };

  const acquired = await tryAcquireEvolutionClaim(deps.db, {
    runId: request.runId,
    nodeId: request.nodeId,
    token,
  });
  if (acquired) {
    try {
      const context = await beginEvolutionAttempt(deps, request);
      try {
        return await runAsClaimHolder(context);
      } catch (error) {
        if (context !== null && !context.finished) {
          await finishAttemptContext(deps, context, {
            status: 'failed',
            reasonCode: 'exception',
            reasonMessage: `优化执行异常：${errorMessage(error)}`,
            ...(context.definitionFingerprint === undefined
              ? {}
              : { gateSummary: { definitionFingerprint: context.definitionFingerprint } }),
            durationMs: Date.now() - context.startedAt.getTime(),
          });
        }
        throw error;
      }
    } finally {
      await releaseEvolutionClaim(deps.db, {
        runId: request.runId,
        nodeId: request.nodeId,
        token,
      }).catch((error: unknown) => {
        console.error(
          `[skill-evolve] failed to release evolution claim for ${request.runId}/${request.nodeId}: ${errorMessage(error)}`,
        );
      });
    }
  }

  // Park it instead of racing: the in-flight writer will drain this entry through the same
  // apply/gate pipeline, on top of whatever version it just landed.
  const fingerprint = await fingerprintForRequest(deps, request);
  if (fingerprint !== null) {
    await enqueueAbsorbEntry(deps.db, {
      runId: request.runId,
      nodeId: request.nodeId,
      ...(request.itemKey === undefined ? {} : { itemKey: request.itemKey }),
      attempt: request.attempt,
      fingerprint,
    });
  }

  // Lost-wakeup guard (review P1-1): the winner may have finished draining between our failed
  // acquire and the enqueue above, leaving this row `pending` with no writer left to pick it up.
  // Re-check the lease and, when it is now free, drain the queue ourselves.
  if (
    fingerprint !== null &&
    (await tryAcquireEvolutionClaim(deps.db, {
      runId: request.runId,
      nodeId: request.nodeId,
      token,
    }))
  ) {
    try {
      const drained = await drainAbsorbPool(deps, request, options, {}, token);
      console.info(
        `[skill-evolve] drained the absorb pool for ${request.runId}/${request.nodeId} after losing the claim race: ${drained.status}`,
      );
      return drained;
    } finally {
      await releaseEvolutionClaim(deps.db, {
        runId: request.runId,
        nodeId: request.nodeId,
        token,
      }).catch(() => undefined);
    }
  }

  console.info(
    `[skill-evolve] queued evolution for ${request.runId}/${request.nodeId}${request.itemKey === undefined ? '' : `#${request.itemKey}`}#${request.attempt}: another evolution for this node is in flight`,
  );
  return {
    status: 'queued',
    reason: 'another evolution for this node is in flight; parked in the absorb pool',
  };
}

/** The evidence fingerprint of one attempt, or `null` when no insights row exists. */
async function fingerprintForRequest(
  deps: Dependencies,
  request: SkillEvolutionRequest,
): Promise<string | null> {
  const rows = await deps.db
    .select()
    .from(skillRunInsights)
    .where(
      and(
        eq(skillRunInsights.runId, request.runId),
        eq(skillRunInsights.nodeId, request.nodeId),
        eq(skillRunInsights.itemKey, request.itemKey ?? ''),
        eq(skillRunInsights.attempt, request.attempt),
      ),
    )
    .limit(1);
  const insight = rows[0];
  if (insight === undefined) return null;
  return insightFingerprint({
    outcome: insight.outcome,
    triggerReason: insight.triggerReason,
    signals: insight.signals,
    summary: insight.summary,
  });
}

/** How one drained attempt's engine result is recorded in the queue. */
const DRAIN_STATUS_FOR: Record<SkillEvolutionRunStatus, AbsorbEntryStatus> = {
  applied: 'absorbed',
  pending: 'absorbed',
  skipped: 'skipped',
  queued: 'skipped',
  abandoned: 'skipped',
  failed: 'skipped',
};

/**
 * Drain the node's absorb queue after the active evolution landed.
 *
 * Order is the entry's arrival order. Each entry is deduplicated first: an applied proposal for
 * this node carrying the same evidence fingerprint means the old problem was already fixed by
 * the version that just landed, so re-evolving it would either produce nothing or revert that
 * fix. Everything still open is run through the ordinary model + gate + apply pipeline with the
 * newest variant as its base and a merge note in the prompt.
 */
async function drainAbsorbPool(
  deps: Dependencies,
  request: SkillEvolutionRequest,
  options: SkillEvolutionEngineOptions,
  params: {
    /**
     * The result of the caller's own evolution, when it ran one. Absent when the caller merely
     * took over the queue after losing the claim race and the winner had already released it.
     */
    firstResult?: SkillEvolutionRunResult;
    /** The attempt's entry the caller's own result answers, so it is not evolved twice. */
    ownAttempt?: { itemKey: string; attempt: number };
  },
  claimToken?: string,
): Promise<SkillEvolutionRunResult> {
  const maxEntries = Math.max(0, options.maxAbsorbEntries ?? 5);
  if (maxEntries === 0) return params.firstResult ?? { status: 'skipped', reason: 'drain disabled' };
  let drained = 0;
  let ownResult: SkillEvolutionRunResult | undefined = params.firstResult;
  const own = params.ownAttempt;
  for (; drained < maxEntries; drained += 1) {
    const entry = await claimNextAbsorbEntry(deps.db, {
      runId: request.runId,
      nodeId: request.nodeId,
    });
    if (entry === null) break;
    if (own !== undefined && entry.attempt === own.attempt && entry.itemKey === own.itemKey) {
      // Our own attempt's row can only exist from a delivery that was parked before this one
      // won the claim; it is already answered by the result above.
      await markAbsorbEntry(deps.db, {
        ...entry,
        status: 'absorbed',
        reason: "answered by this attempt's own evolution",
      });
      continue;
    }
    try {
      const runRows = await deps.db
        .select({ workspaceId: runs.workspaceId, graphId: runs.graphId })
        .from(runs)
        .where(eq(runs.id, request.runId))
        .limit(1);
      const run = runRows[0];
      if (run === undefined) {
        await markAbsorbEntry(deps.db, { ...entry, status: 'skipped', reason: 'run row missing' });
        continue;
      }
      const alreadyFixed = await appliedProposalForFingerprint(deps.db, {
        workspaceId: run.workspaceId,
        graphId: run.graphId,
        nodeId: request.nodeId,
        fingerprint: entry.fingerprint,
      });
      if (alreadyFixed) {
        await markAbsorbEntry(deps.db, {
          ...entry,
          status: 'deduped',
          reason: 'this evidence is already answered by an applied proposal',
        });
        continue;
      }
      const entryRequest = {
        runId: request.runId,
        nodeId: request.nodeId,
        attempt: entry.attempt,
        ...(entry.itemKey === '' ? {} : { itemKey: entry.itemKey }),
      };
      const context = await beginEvolutionAttempt(deps, entryRequest);
      let absorbed: SkillEvolutionRunResult;
      try {
        absorbed = await runSkillEvolutionOnce(
          deps,
          entryRequest,
          options.mergeWith === undefined && ownResult?.summary === undefined
            ? options
            : {
                ...options,
                ...(ownResult?.summary === undefined ? {} : { mergeWith: ownResult.summary }),
              },
          claimToken,
          context,
        );
      } catch (error) {
        if (context !== null && !context.finished) {
          await finishAttemptContext(deps, context, {
            status: 'failed',
            reasonCode: 'exception',
            reasonMessage: `优化执行异常：${errorMessage(error)}`,
            ...(context.definitionFingerprint === undefined
              ? {}
              : { gateSummary: { definitionFingerprint: context.definitionFingerprint } }),
            durationMs: Date.now() - context.startedAt.getTime(),
          });
        }
        throw error;
      }
      if (own === undefined) ownResult = absorbed;
      await markAbsorbEntry(deps.db, {
        ...entry,
        status: DRAIN_STATUS_FOR[absorbed.status],
        ...(absorbed.reason === undefined ? {} : { reason: absorbed.reason }),
      });
    } catch (error) {
      console.error(
        `[skill-evolve] failed to absorb ${request.runId}/${request.nodeId}#${entry.itemKey}#${entry.attempt}: ${errorMessage(error)}`,
      );
      await markAbsorbEntry(deps.db, {
        ...entry,
        status: 'skipped',
        reason: errorMessage(error).slice(0, 200),
      });
    }
  }

  // Cap-orphan guard (review P1-1): hitting the per-event entry cap with rows still `pending`
  // used to leave them waiting for a writer that would never exist. Send one deduplicated
  // follow-up request for the oldest remaining entry so the next delivery picks the queue up.
  if (drained >= maxEntries) {
    const oldest = await oldestPendingAbsorbEntry(deps.db, {
      runId: request.runId,
      nodeId: request.nodeId,
    });
    if (oldest !== null) {
      const continuation = {
        // Deterministic on the entry it answers: a replayed drain re-sends the same id and the
        // server's dedupe window absorbs it, while the next oldest entry differs.
        id: `skill-evolve:absorb:${request.runId}:${request.nodeId}:${oldest.itemKey}:${String(oldest.attempt)}`,
        name: SKILL_EVOLVE_REQUESTED_EVENT,
        data: {
          runId: request.runId,
          nodeId: request.nodeId,
          attempt: oldest.attempt,
          ...(oldest.itemKey === '' ? {} : { itemKey: oldest.itemKey }),
          nodeKey: `${request.runId}:${request.nodeId}`,
        },
      };
      try {
        await sendDepsWorkflowEvent(deps, continuation);
      } catch (error) {
        console.error(
          `[skill-evolve] failed to re-queue the absorb pool for ${request.runId}/${request.nodeId}: ${errorMessage(error)}`,
        );
      }
    }
  }
  return ownResult ?? { status: 'skipped', reason: 'absorb pool drained' };
}

/** Find the newest real-run workdir `<runId>-<nodeId>-<attempt>-…` and its `input/` dir. */
async function findLatestReplayRunDir(
  workdirRoot: string,
  runId: string,
  nodeId: string,
  attempt: number,
): Promise<{ runDir: string; inputDir: string } | null> {
  const prefix = `${runId}-${nodeId}-${attempt}-`;
  let entries;
  try {
    entries = await readdir(workdirRoot, { withFileTypes: true });
  } catch {
    return null;
  }
  const candidates: Array<{ dir: string; mtimeMs: number }> = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith(prefix)) continue;
    const dir = join(workdirRoot, entry.name);
    const info = await stat(dir).catch(() => null);
    if (info !== null && info.isDirectory()) candidates.push({ dir, mtimeMs: info.mtimeMs });
  }
  candidates.sort((left, right) => {
    if (right.mtimeMs !== left.mtimeMs) return right.mtimeMs - left.mtimeMs;
    return right.dir.localeCompare(left.dir);
  });
  for (const candidate of candidates) {
    const inputDir = join(candidate.dir, 'input');
    const info = await stat(inputDir).catch(() => null);
    if (info !== null && info.isDirectory()) return { runDir: candidate.dir, inputDir };
  }
  return null;
}

/** Find the newest real-run workdir's `input/` directory for `<runId>-<nodeId>-<attempt>-`. */
export async function findLatestReplayInputDir(
  workdirRoot: string,
  runId: string,
  nodeId: string,
  attempt: number,
): Promise<string | null> {
  const found = await findLatestReplayRunDir(workdirRoot, runId, nodeId, attempt);
  return found === null ? null : found.inputDir;
}

/** Max size of a replay sidecar / previous manifest we will read from the run workdir. */
const REPLAY_EXTRAS_MAX_BYTES = 1024 * 1024;

/**
 * Read a JSON file strictly inside the run workdir, refusing symlinks, non-regular files,
 * oversized files and any path that escapes the run directory (P1-1). The live run's
 * workspace and `output/` are writable by the container, so this mirrors the `input/` copy
 * hardening in `skill-selftest.ts` before the control plane reads a file the container wrote.
 */
async function readSafeJsonWithinRunDir(runDir: string, relPath: string): Promise<unknown | null> {
  const rootReal = await realpath(runDir).catch(() => null);
  if (rootReal === null) return null;
  const target = join(runDir, relPath);
  const info = await lstat(target).catch(() => null);
  if (info === null || info.isSymbolicLink() || !info.isFile()) return null;
  if (info.size > REPLAY_EXTRAS_MAX_BYTES) return null;
  const targetReal = await realpath(target).catch(() => null);
  if (targetReal === null) return null;
  const rootPrefix = rootReal.endsWith(sep) ? rootReal : `${rootReal}${sep}`;
  if (!targetReal.startsWith(rootPrefix)) return null; // escapes the run dir
  try {
    return JSON.parse(await readFile(targetReal, 'utf8')) as unknown;
  } catch {
    return null;
  }
}

/**
 * Read optional real-run replay extras from the run workdir (Issue #109 L3): recorded
 * stdin/args (a `replay.json` sidecar, when a producer writes one) and the previous stable
 * version's produced artifact set (from `output/manifest.json`). Both are best-effort and
 * hardened against container-written symlinks / oversized files (P1-1): a missing/invalid file
 * degrades to "unavailable" and never fails the evolution.
 */
async function readReplayExtras(runDir: string): Promise<{
  stdin?: string;
  args?: string[];
  baselineArtifacts?: Array<{ type: string; relativePath: string }>;
}> {
  const extras: {
    stdin?: string;
    args?: string[];
    baselineArtifacts?: Array<{ type: string; relativePath: string }>;
  } = {};
  const sidecar = (await readSafeJsonWithinRunDir(runDir, 'replay.json')) as {
    stdin?: unknown;
    args?: unknown;
  } | null;
  if (sidecar !== null) {
    if (typeof sidecar.stdin === 'string') extras.stdin = sidecar.stdin;
    if (Array.isArray(sidecar.args) && sidecar.args.every((entry) => typeof entry === 'string')) {
      extras.args = sidecar.args as string[];
    }
  }
  const manifest = (await readSafeJsonWithinRunDir(runDir, join('output', 'manifest.json'))) as {
    artifacts?: unknown;
  } | null;
  if (manifest !== null && Array.isArray(manifest.artifacts)) {
    const artifacts = manifest.artifacts.filter(
      (artifact): artifact is { type: string; relativePath: string } =>
        artifact !== null &&
        typeof artifact === 'object' &&
        typeof (artifact as Record<string, unknown>)['type'] === 'string' &&
        typeof (artifact as Record<string, unknown>)['relativePath'] === 'string',
    );
    if (artifacts.length > 0) {
      extras.baselineArtifacts = artifacts.map((artifact) => ({
        type: artifact.type,
        relativePath: artifact.relativePath,
      }));
    }
  }
  return extras;
}

/**
 * Resolve Gate 3 replay input (Issue #68 / #109 L3).
 *
 * A workdir root that is not configured at all (`workdir_unconfigured`, e.g. a platform
 * without workdirs) degrades to empty input and is only recorded. A configured root whose
 * run input cannot be found (`input_missing`) is degraded *and* forces the candidate to
 * `stage pending`, since real data was expected but unavailable.
 */
export async function resolveSelfTestReplay(
  deps: Dependencies,
  params: { runId: string; nodeId: string; attempt: number },
): Promise<SkillEvolutionSelfTestReplay> {
  const root = deps.config.workdirRoot;
  if (typeof root !== 'string' || root === '') {
    return { degraded: true, degradedReason: 'workdir_unconfigured' };
  }
  const found = await findLatestReplayRunDir(
    root,
    params.runId,
    params.nodeId,
    params.attempt,
  ).catch(() => null);
  if (found === null) return { degraded: true, degradedReason: 'input_missing' };
  const extras = await readReplayExtras(found.runDir);
  return { inputDir: found.inputDir, ...extras };
}

function buildAttemptGateSummary(params: {
  gateResult?: SkillEvolutionGateResult;
  replay?: SkillEvolutionSelfTestReplay;
  definitionFingerprint: string;
}): Record<string, unknown> {
  const gateSummary = params.gateResult?.summary ?? {};
  const summary: Record<string, unknown> = {
    ...gateSummary,
    manifestChecked: gateSummary.manifestChecked ?? false,
    ...(params.replay?.degraded === true ? { degraded: true } : {}),
    definitionFingerprint: params.definitionFingerprint,
  };
  if (params.gateResult !== undefined && !params.gateResult.ok) {
    summary.failures = params.gateResult.failures.map((failure) => ({
      gate: failure.gate,
      ...(failure.script === undefined ? {} : { script: failure.script }),
      message: failure.message,
    }));
  }
  return summary;
}

async function runSkillEvolutionOnce(
  deps: Dependencies,
  request: SkillEvolutionRequest,
  options: SkillEvolutionEngineOptions,
  claimToken?: string,
  context?: AttemptContext | null,
): Promise<SkillEvolutionRunResult> {
  const { runId, nodeId, attempt, itemKey } = request;
  let currentFingerprint: string | undefined;
  const finish = async (
    status: 'applied' | 'pending' | 'failed' | 'skipped',
    details: {
      reasonCode?: string;
      reasonMessage?: string;
      gateStatus?: string;
      gateSummary?: Record<string, unknown>;
      rounds?: number;
      durationMs?: number;
    },
  ): Promise<void> => {
    if (context === undefined || context === null) return;
    await finishAttemptContext(deps, context, { status, ...details });
  };

  try {
    const insightRows = await deps.db
      .select()
      .from(skillRunInsights)
      .where(
        and(
          eq(skillRunInsights.runId, runId),
          eq(skillRunInsights.nodeId, nodeId),
          eq(skillRunInsights.itemKey, itemKey ?? ''),
          eq(skillRunInsights.attempt, attempt),
        ),
      )
      .limit(1);
    const insight = insightRows[0];
    if (insight === undefined) {
      await finish('skipped', {
        reasonCode: 'missing_insight',
        reasonMessage: '未找到本次运行的技能优化证据记录',
      });
      return { status: 'skipped', reason: 'no skill_run_insights row for attempt' };
    }

    const runRows = await deps.db.select().from(runs).where(eq(runs.id, runId)).limit(1);
    const run = runRows[0];
    if (run === undefined) {
      await finish('skipped', {
        reasonCode: 'missing_run',
        reasonMessage: '未找到对应的运行记录',
      });
      return { status: 'skipped', reason: 'run row missing' };
    }

    const draft = await deps.workbench.load(run.workspaceId, run.graphId);
    if (draft === null) {
      await finish('skipped', {
        reasonCode: 'missing_draft',
        reasonMessage: '草稿不存在，无法优化技能',
      });
      return { status: 'skipped', reason: 'workbench draft missing' };
    }
    const node = draft.graph.nodes.find((candidate) => candidate.id === nodeId);
    if (node === undefined || node.nodeType !== 'step') {
      await finish('skipped', {
        reasonCode: 'missing_step_node',
        reasonMessage: '草稿中未找到对应步骤',
      });
      return { status: 'skipped', reason: 'step node missing from draft' };
    }

    // Base version selection (Issue #52 stage B). The evolution must start from the variant the
    // RUN is actually executing — plus anything this run already landed — not from whatever the
    // draft happens to hold now. Reading the draft made an operator edit made *before* the run
    // the base of an auto-apply, which then overwrote the version the batch was running on.
    const snapshotNode = (run.graphSnapshot as GraphIR | null)?.nodes?.find(
      (candidate) => candidate.id === nodeId,
    );
    if (snapshotNode === undefined || snapshotNode.nodeType !== 'step') {
      await finish('skipped', {
        reasonCode: 'missing_snapshot_node',
        reasonMessage: '运行快照中未找到对应步骤',
      });
      return { status: 'skipped', reason: 'step node missing from the run snapshot' };
    }
    const snapshotVariant = (snapshotNode as StepNode).skillRef?.variant;
    const appliedOverride = await loadRunNodeVariantOverride(deps.db, runId, nodeId);
    // The draft is only a fallback for a run whose snapshot froze the public skill before the
    // step was given its private variant; whenever the snapshot carries one, that is the base.
    const baseVariant: SkillVariantOverride | undefined =
      appliedOverride?.variant ?? snapshotVariant ?? node.skillRef?.variant;
    if (baseVariant === undefined) {
      await finish('skipped', {
        reasonCode: 'no_variant',
        reasonMessage: '该步骤没有可优化的私有技能变体',
      });
      return { status: 'skipped', reason: 'step node has no draft-private variant' };
    }

    const previousVariant: SkillVariantPackage = {
      skillMarkdown: baseVariant.skillMarkdown,
      scripts: { ...(baseVariant.scripts ?? {}) },
    };
    const baseVariantHash = appliedOverride?.variantHash ?? skillVariantHash(baseVariant);
    const draftVariant = node.skillRef?.variant;
    /**
     * The draft no longer carries the version this candidate is derived from — a manual edit, a
     * rollback, or a draft that never matched the frozen snapshot. The candidate is then staged
     * `pending` instead of applied (Issue #42 hand-edit protection, extended in stage B): the
     * operator's version always wins, and adopting the suggestion stays an explicit act.
     */
    const manualEditDetected =
      draftVariant === undefined || skillVariantHash(draftVariant) !== baseVariantHash;
    // The draft revision this `previousVariant` was read at: the model call and the gates run
    // after this point, so an operator edit landing meanwhile must make apply stage `pending`
    // instead of overwriting that edit.
    const expectedBaseRevision = draft.revision;
    /**
     * The output data contract the batch is frozen with (red line, Issue #52 stage B): the run
     * snapshot's ports, compared against what an apply would write (the draft variant's ports).
     */
    const runtimeOutputs = (snapshotNode as StepNode).outputs;
    const proposedOutputs = draftVariant?.outputs ?? node.outputs;
    const evidenceFingerprint = insightFingerprint({
      outcome: insight.outcome,
      triggerReason: insight.triggerReason,
      signals: insight.signals,
      summary: insight.summary,
    });
    currentFingerprint = computeStepDefinitionFingerprint(node);
    if (context !== undefined && context !== null) {
      context.definitionFingerprint = currentFingerprint;
    }

    // Issue #68 entry guards, all before any model call. Stale pending suggestions from an
    // edited step definition are superseded first; a pending suggestion for the unchanged
    // definition blocks this attempt without superseding it.
    await supersedeStalePendingProposals(deps.db, {
      workspaceId: run.workspaceId,
      graphId: run.graphId,
      nodeId,
      currentFingerprint,
    });
    const pendingRows = await deps.db
      .select({ id: skillEvolutionProposals.id })
      .from(skillEvolutionProposals)
      .where(
        and(
          eq(skillEvolutionProposals.workspaceId, run.workspaceId),
          eq(skillEvolutionProposals.graphId, run.graphId),
          eq(skillEvolutionProposals.nodeId, nodeId),
          eq(skillEvolutionProposals.status, 'pending'),
        ),
      )
      .limit(1);
    if (pendingRows.length > 0) {
      await finish('skipped', {
        reasonCode: 'pending_unreviewed',
        reasonMessage: '该步骤存在未处理的优化建议，请先确认或忽略',
      });
      return { status: 'skipped', reason: 'pending_unreviewed' };
    }

    const latestProposalRows = await deps.db
      .select()
      .from(skillEvolutionProposals)
      .where(
        and(
          eq(skillEvolutionProposals.workspaceId, run.workspaceId),
          eq(skillEvolutionProposals.graphId, run.graphId),
          eq(skillEvolutionProposals.nodeId, nodeId),
        ),
      )
      .orderBy(desc(skillEvolutionProposals.createdAt), desc(skillEvolutionProposals.id))
      .limit(1);
    const latestProposal = latestProposalRows[0];
    const insightSignals = insight.signals;
    const successClass =
      insight.outcome === 'succeeded' &&
      insightSignals.fatalToolError !== true &&
      insightSignals.hasScriptErrorOrTimeout !== true &&
      insightSignals.hadStall !== true &&
      insightSignals.hadTakeoverOrHint !== true;

    // Unread non-stacking: an unread applied/pending proposal suppresses only the success class,
    // and only while it belongs to the same step definition (Issue #68 fingerprint guard).
    if (
      successClass &&
      latestProposal !== undefined &&
      (latestProposal.status === 'applied' || latestProposal.status === 'pending') &&
      latestProposal.acknowledgedAt == null &&
      latestProposal.definitionFingerprint === currentFingerprint
    ) {
      await finish('skipped', {
        reasonCode: 'unread_unacknowledged',
        reasonMessage: '上一条优化结果尚未查看，暂不重复叠加优化',
      });
      return { status: 'skipped', reason: 'unread_unacknowledged' };
    }

    const recentAttempts = await listRecentSkillEvolutionAttempts(deps.db, {
      workspaceId: run.workspaceId,
      graphId: run.graphId,
      nodeId,
      limit: 20,
    });

    // Minimum interval: suppress the success class only; failure-class evolution may break it.
    // A skipped row is this guard's own footprint — counting it as "the previous attempt"
    // pushed the window forward on every run, so a workflow running more often than the
    // interval could never evaluate again (Issue #68 P1-1). Only real attempts count, and a
    // step-definition unlock is treated like a failure: it may break the cooldown.
    const unlockedByDefinitionChange = insightSignals.unlockedByDefinitionChange === true;
    if (successClass) {
      // A step-definition unlock lets the first evaluation of the new fingerprint past the
      // cooldown, but it is not a blanket bypass: attempts already recorded for the *current*
      // fingerprint (e.g. a `no_change_needed` evaluation) still enforce the interval (P1-1).
      const attemptFingerprint = (row: (typeof recentAttempts)[number]): string | undefined => {
        const value = (row.gateSummary as Record<string, unknown> | null | undefined)
          ?.definitionFingerprint;
        return typeof value === 'string' ? value : undefined;
      };
      const previousAttempt = recentAttempts.find(
        (row) =>
          row.id !== context?.id &&
          (row.status === 'running' ||
            row.status === 'applied' ||
            row.status === 'pending' ||
            row.status === 'failed' ||
            (row.status === 'skipped' && row.reasonCode === 'no_change_needed')) &&
          (!unlockedByDefinitionChange || attemptFingerprint(row) === currentFingerprint),
      );
      if (previousAttempt !== undefined) {
        const previousTime =
          previousAttempt.createdAt instanceof Date
            ? previousAttempt.createdAt.getTime()
            : new Date(previousAttempt.createdAt).getTime();
        if (Number.isFinite(previousTime) && Date.now() - previousTime < EVOLUTION_MIN_INTERVAL_MS) {
          await finish('skipped', {
            reasonCode: 'min_interval',
            reasonMessage: `距离上次自动优化不足 ${String(EVOLUTION_MIN_INTERVAL_MS / 60_000)} 分钟，已跳过本次优化`,
          });
          return { status: 'skipped', reason: 'min_interval' };
        }
      }
    }

    // Repair brake: two consecutive failed attempts on the same insight fingerprint stop the
    // loop; a stored definition-fingerprint mismatch resets the count after a step edit.
    let consecutiveFailed = 0;
    for (const row of recentAttempts) {
      if (row.id === context?.id) continue;
      if (row.insightFingerprint !== evidenceFingerprint) continue;
      if (row.status === 'failed') {
        const storedFingerprint = (row.gateSummary as Record<string, unknown> | null)
          ?.definitionFingerprint;
        // A fingerprint change starts a fresh history: `break`, not `continue`, so reverting
        // fp2 back to fp1 cannot resurrect fp1's older failures across the fp2 segment (P1-6).
        if (storedFingerprint !== currentFingerprint) break;
        consecutiveFailed += 1;
        if (consecutiveFailed >= EVOLUTION_BRAKE_FAILURE_THRESHOLD) break;
      } else if (row.status === 'applied' || row.status === 'pending') {
        break;
      }
    }
    if (consecutiveFailed >= EVOLUTION_BRAKE_FAILURE_THRESHOLD) {
      await finish('failed', {
        reasonCode: 'repair_brake',
        reasonMessage: '连续自动修复未解决，请人工介入检查',
        gateSummary: buildAttemptGateSummary({
          definitionFingerprint: currentFingerprint,
        }),
      });
      return { status: 'failed', reason: 'repair_brake' };
    }

    const replay = await resolveSelfTestReplay(deps, { runId, nodeId, attempt });
    const knownOneTimeValues = await collectKnownOneTimeValues(deps, {
      runId,
      workspaceId: run.workspaceId,
      blackboard: run.blackboardSnapshot,
      previousSkillMarkdown: previousVariant.skillMarkdown,
    });
    // Issue #109 L2: desensitised long-term baseline + failure clusters for the reflection.
    // Scope to the current stable version first (P2-1), falling back to the node aggregate.
    const promptBaseline = await loadEvolutionPromptBaseline(deps, {
      workspaceId: run.workspaceId,
      graphId: run.graphId,
      nodeId,
      versionId: computeSkillVersionId(run.graphId, nodeId, baseVariantHash),
    });

    let feedback: string[] = [];
    let lastFailure = '未能生成候选变体';
    let lastFailureCode = 'abandoned';
    let lastGateResult: SkillEvolutionGateResult | undefined;
    let attempts = 0;
    // No fixed repair-round cap: keep feeding failures back until the model converges or
    // repeats a failure it already produced (a no-progress loop), which is not an artificial
    // count limit but a guard against burning calls forever on an identical answer.
    const seenFailures = new Set<string>();
    const seenOutputs = new Set<string>();
    const seenVariantHashes = new Set<string>();
    const normalizeFailureKey = (failure: string): string =>
      failure
        .replace(/sl-skill-syntax-[A-Za-z0-9_-]+/gu, 'sl-skill-syntax-<tmp>')
        // Gate 3 self-test temp paths carry a random suffix too; normalize the same way.
        .replace(/selftest-[A-Za-z0-9_-]+/gu, 'selftest-<tmp>');
    const recordFailure = (
      failure: string,
      entries: string[],
      keyOverride?: string,
      code = 'abandoned',
    ): boolean => {
      lastFailure = failure;
      lastFailureCode = code;
      const key = keyOverride ?? normalizeFailureKey(failure);
      if (seenFailures.has(key)) return false;
      seenFailures.add(key);
      feedback = entries;
      return true;
    };
    const ensureClaim = async (phase: string): Promise<void> => {
      if (claimToken === undefined) return;
      const renewed = await renewEvolutionClaim(deps.db, { runId, nodeId, token: claimToken });
      if (!renewed) throw new Error(`evolution claim lost before ${phase}`);
    };

    for (let round = 0; ; round += 1) {
      attempts = round + 1;
      // Renew before each potentially long round so the single-writer lease never expires
      // under a legitimate multi-round repair loop; a lost claim stops before writing.
      await ensureClaim(`round ${String(attempts)}`);
      const prompt = buildSkillEvolvePrompt({
        previousVariant,
        insights: {
          summary: insight.summary,
          signals: insight.signals,
          outcome: insight.outcome,
          triggerReason: insight.triggerReason,
        },
        ...promptBaseline,
        ...(feedback.length === 0 ? {} : { feedback }),
        ...(options.mergeWith === undefined || options.mergeWith === ''
          ? {}
          : { mergeWith: options.mergeWith }),
      });

      let outputText: string;
      try {
        const reply = await deps.llmGateway.invokeFastNode({
          actorId: deps.config.actorId ?? 'operator',
          // Issue #62/4B: post-run optimisation is a light step on the main agent's default llm at
          // its lowest reasoning tier; the separate fast-text slot is gone.
          modelRef: '',
          profile: 'light',
          messages: [{ role: 'user', content: prompt }],
          // No artificial output cap: the model/harness decides.
          budget: {},
          onDelta: async () => {},
        });
        outputText = reply.outputText;
        // Repeating the exact same answer after it failed is no progress; stop instead of
        // re-running the gates forever.
        if (seenOutputs.has(outputText)) break;
        seenOutputs.add(outputText);
      } catch (error) {
        const message = errorMessage(error);
        const failure = `模型调用失败：${message}`;
        console.error(
          `[skill-evolve] model call failed for ${runId}/${nodeId}#${attempt}: ${message}`,
        );
        if (
          !recordFailure(failure, [failure], modelCallErrorKey(error, message), 'model_call_failed')
        ) {
          break;
        }
        continue;
      }

      let parsed;
      try {
        parsed = parseSkillEvolveOutput(outputText, previousVariant);
      } catch (error) {
        const message =
          error instanceof SkillEvolveOutputError ? error.message : errorMessage(error);
        const failure = `结构化输出解析失败：${message}`;
        console.warn(
          `[skill-evolve] invalid candidate output for ${runId}/${nodeId}#${attempt}: ${message}`,
        );
        if (!recordFailure(failure, [failure], undefined, 'parse_failed')) break;
        continue;
      }

      if (parsed.noChange === true) {
        console.info(
          `[skill-evolve] skipped evolution for ${runId}/${nodeId}#${attempt}: noChange${parsed.summary === '' ? '' : ` (${parsed.summary})`}`,
        );
        await finish('skipped', {
          reasonCode: 'no_change_needed',
          reasonMessage: '模型判断当前技能无需修改',
          rounds: attempts,
          gateSummary: buildAttemptGateSummary({
            replay,
            definitionFingerprint: currentFingerprint,
          }),
        });
        return { status: 'skipped', reason: 'no_change_needed' };
      }

      const normalized = normalizeProposedSkillVariant({
        skillMarkdown: parsed.skillMarkdown,
        scripts: parsed.scripts,
      });
      if (!normalized.ok) {
        const failure = `候选包规范化校验失败：${normalized.errors.join('；')}`;
        console.warn(
          `[skill-evolve] candidate rejected during normalization for ${runId}/${nodeId}#${attempt}: ${failure}`,
        );
        if (!recordFailure(failure, [failure], undefined, 'normalize_failed')) break;
        continue;
      }

      const candidateHash = sha256Hex(canonicalJson(normalized.variant));
      if (seenVariantHashes.has(candidateHash)) {
        lastFailure = '候选包与之前尝试的内容相同，无进展';
        lastFailureCode = 'no_progress';
        break;
      }
      seenVariantHashes.add(candidateHash);

      const diff = diffSkillVariants(previousVariant, normalized.variant);
      const hasScriptChange =
        diff.scripts.added.length > 0 ||
        diff.scripts.updated.length > 0 ||
        diff.scripts.removed.length > 0;
      if (!diff.skillMarkdownChanged && !hasScriptChange) {
        console.info(
          `[skill-evolve] skipped evolution for ${runId}/${nodeId}#${attempt}: empty diff (${parsed.summary})`,
        );
        await finish('skipped', {
          reasonCode: 'no_change_needed',
          reasonMessage: '候选与当前版本一致，无需修改',
          rounds: attempts,
          gateSummary: buildAttemptGateSummary({
            replay,
            definitionFingerprint: currentFingerprint,
          }),
        });
        return { status: 'skipped', reason: 'no_change_needed' };
      }

      const candidate: SkillEvolutionCandidate = {
        graphId: run.graphId,
        nodeId,
        workspaceId: run.workspaceId,
        previousVariant,
        proposedVariant: normalized.variant,
        summary: parsed.summary,
        runtimeOutputs,
        proposedOutputs,
        sourceOutcome: insight.outcome,
      };
      const gateOptions: SkillEvolutionGateOptions = {
        knownOneTimeValues,
        deps,
        replay,
        enforceCandidateQuality: true,
        ...(options.selfTestRunner === undefined
          ? {}
          : { selfTestRunner: options.selfTestRunner }),
      };

      // Issue #93 (review P2-4) / Issue #109 L3: a step mounting external MCP servers, or whose
      // skill declares a browser / qualified `mcp__*` tool, cannot be replayed offline in Gate 3.
      // Keep the static gates and stage the candidate proposal-only. Marking the gate summary
      // `selftestDegraded` is what guarantees the candidate is never auto-applied by reusing this
      // `gateResult` — even if the operator removed `mcpServers` from the draft mid-run (P0-2).
      const mountsExternalMcp =
        ((snapshotNode as StepNode).mcpServers?.length ?? 0) > 0 ||
        ((node as StepNode).mcpServers?.length ?? 0) > 0;
      const usesExternalTools =
        variantDeclaresExternalTools(previousVariant.skillMarkdown) ||
        variantDeclaresExternalTools(normalized.variant.skillMarkdown);
      const unrepeatableOffline = mountsExternalMcp || usesExternalTools;
      const gateResult: SkillEvolutionGateResult = unrepeatableOffline
        ? await (async () => {
            const failures = await evaluateStaticGates(
              normalized.variant,
              knownOneTimeValues,
              previousVariant,
              { enforceStableSegmentsAndBudget: true, requireFrontmatter: true },
            );
            return {
              ok: failures.length === 0,
              failures,
              summary: { manifestChecked: false, selftestDegraded: true },
            };
          })()
        : await evaluateSkillEvolutionGates(candidate, gateOptions);
      lastGateResult = gateResult;
      if (!gateResult.ok) {
        const failures = gateResult.failures.map(formatGateFailure);
        const failure = failures.join('; ');
        console.warn(
          `[skill-evolve] candidate failed gates for ${runId}/${nodeId}#${attempt} (round ${String(round + 1)}): ${failure}`,
        );
        if (!recordFailure(failure, failures, undefined, 'gate_failed')) break;
        continue;
      }

      await ensureClaim('apply');
      const applied = await applyOrStageSkillEvolution(candidate, {
        ...gateOptions,
        gateResult,
        expectedBaseRevision,
        insightFingerprint: evidenceFingerprint,
        manualEditDetected,
        ...(context === undefined || context === null ? {} : { sourceAttemptId: context.id }),
      });
      // The apply landed on the draft; queued items of this run must inherit it from here on.
      // `run_items.variant_hash` then records exactly this hash, so a cached item and the
      // variant it ran are traceable to the same bytes.
      if (applied.status === 'applied' && applied.revision !== undefined) {
        try {
          await recordRunNodeVariantOverride(deps.db, {
            runId,
            nodeId,
            workspaceId: run.workspaceId,
            graphId: run.graphId,
            proposalId: applied.proposalId,
            variant: buildSkillVariantOverride(node, candidate.proposedVariant),
            appliedRevision: applied.revision,
          });
        } catch (error) {
          console.error(
            `[skill-evolve] failed to record the runtime variant override for ${runId}/${nodeId}#${attempt}: ${errorMessage(error)}`,
          );
        }
      }
      await finish(applied.status, {
        reasonCode: applied.status,
        reasonMessage: parsed.summary,
        gateStatus: 'passed',
        gateSummary: buildAttemptGateSummary({
          gateResult,
          replay,
          definitionFingerprint: currentFingerprint,
        }),
        rounds: attempts,
      });
      console.info(
        `[skill-evolve] ${applied.status} evolution for ${runId}/${nodeId}#${attempt}: proposal=${applied.proposalId} summary=${parsed.summary}`,
      );
      return {
        status: applied.status,
        proposalId: applied.proposalId,
        attempts,
        summary: parsed.summary,
      };
    }

    console.warn(
      `[skill-evolve] abandoned evolution for ${runId}/${nodeId}#${attempt} after ${String(attempts)} round(s): ${lastFailure}`,
    );
    await finish('failed', {
      reasonCode: lastFailureCode,
      reasonMessage: lastFailure,
      ...(lastGateResult === undefined
        ? {}
        : { gateStatus: lastGateResult.ok ? 'passed' : 'failed' }),
      gateSummary: buildAttemptGateSummary({
        gateResult: lastGateResult,
        replay,
        definitionFingerprint: currentFingerprint,
      }),
      rounds: attempts,
    });
    return {
      status: 'abandoned',
      reason: lastFailure,
      attempts,
    };
  } catch (error) {
    await finish('failed', {
      reasonCode: 'exception',
      reasonMessage: `优化执行异常：${errorMessage(error)}`,
      ...(currentFingerprint === undefined
        ? {}
        : { gateSummary: { definitionFingerprint: currentFingerprint } }),
    });
    throw error;
  }
}

/**
 * The Inngest durable function for Skill evolution (Issue #42 WP5).
 *
 * The whole engine runs inside one memoized `step.run`: Inngest persists the result of that
 * step, so a replayed delivery of the same function run returns the recorded result instead of
 * asking the model or applying a second proposal. Errors thrown before/inside the step are
 * caught and returned as a serializable result; the main run is never coupled to this work.
 */
export function createSkillEvolveFunction(deps: Dependencies) {
  return defineDepsWorkflowFunction(
    deps,
    {
      id: 'secondloop-skill-evolve',
      // Serialize per `(run, node)` — the step, not the whole run (Issue #52 stage B, strategy
      // B): one node may have exactly one evolution executing and writing at a time, while two
      // different nodes of the same run may evolve independently. Duplicate deliveries are
      // additionally absorbed by step memoization and the in-process idempotency cache, and the
      // cross-process rule is the DB claim in `runSerializedEvolution`.
      concurrency: { limit: 1, key: 'event.data.nodeKey' },
      retries: 2,
      triggers: [{ event: SKILL_EVOLVE_REQUESTED_EVENT }],
    },
    async ({ event, step }) => {
      const request = parseSkillEvolutionRequest(event.data);
      if (request === null) {
        console.error('[skill-evolve] ignored evolution event with invalid data');
        return { status: 'skipped', reason: 'invalid-event-data' } satisfies SkillEvolutionRunResult;
      }
      try {
        return (await step.run('skill-evolve', async () => {
          const result = await executeSkillEvolution(deps, request);
          // `repair_brake` is a normal domain stop; every other failed result came from an
          // unexpected exception and must throw inside the step so the engine does not memoize
          // the failure and `retries` applies.
          if (result.status === 'failed' && result.reason !== 'repair_brake') {
            throw new Error(result.reason ?? 'skill evolution failed');
          }
          return result;
        })) as SkillEvolutionRunResult;
      } catch (error) {
        console.error(
          `[skill-evolve] durable wrapper failed for ${request.runId}/${request.nodeId}#${request.attempt}: ${errorMessage(error)}`,
        );
        throw error;
      }
    },
  );
}
