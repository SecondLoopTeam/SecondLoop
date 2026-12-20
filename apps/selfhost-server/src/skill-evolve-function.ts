import { and, eq } from 'drizzle-orm';
import { artifacts, runs, skillRunInsights } from '@secondloop/db/schema';
import { knownRunSecrets } from '@secondloop/adapters-selfhost';
import type { SkillSelfTestRunner } from '@secondloop/adapters-selfhost';
import {
  SKILL_EVOLVE_MAX_AUTO_FIXES,
  SKILL_EVOLVE_REQUESTED_EVENT,
  diffSkillVariants,
  normalizeBlackboard,
  type SkillVariantPackage,
} from '@secondloop/core';
import type { Dependencies } from './deps.js';
import {
  applyOrStageSkillEvolution,
  evaluateSkillEvolutionGates,
  type SkillEvolutionCandidate,
  type SkillEvolutionGateFailure,
  type SkillEvolutionGateOptions,
} from './skill-evolve-guard.js';
import {
  buildSkillEvolvePrompt,
  normalizeProposedSkillVariant,
  parseSkillEvolveOutput,
  SkillEvolveOutputError,
} from './skill-evolve-prompt.js';

/**
 * Issue #42 WP5: the background, asynchronous Skill evolution engine.
 *
 * One Inngest function consumes `secondloop/skill.evolve.requested` for one finished attempt
 * (`runId`, `nodeId`, `attempt`), reads the recorded desensitised insights plus the node's
 * current draft variant, asks the fast-tier model for one complete candidate package, and
 * runs the WP6 four-gate pipeline. A failing candidate gets at most
 * {@link SKILL_EVOLVE_MAX_AUTO_FIXES} repair rounds with the gate failures fed back; a passing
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
}

export type SkillEvolutionRunStatus =
  | 'applied'
  | 'pending'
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

function formatGateFailure(failure: SkillEvolutionGateFailure): string {
  return `[${failure.gate}${failure.script === undefined ? '' : `:${failure.script}`}] ${failure.message}`;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function parseSkillEvolutionRequest(data: unknown): SkillEvolutionRequest | null {
  if (data === null || typeof data !== 'object' || Array.isArray(data)) return null;
  const record = data as Record<string, unknown>;
  const runId = record['runId'];
  const nodeId = record['nodeId'];
  const attempt = record['attempt'];
  if (typeof runId !== 'string' || runId === '') return null;
  if (typeof nodeId !== 'string' || nodeId === '') return null;
  if (typeof attempt !== 'number' || !Number.isInteger(attempt) || attempt < 0) return null;
  return { runId, nodeId, attempt };
}

function attemptKey(request: SkillEvolutionRequest): string {
  return `${request.runId}\u0000${request.nodeId}\u0000${String(request.attempt)}`;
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

  const pending = runSkillEvolutionOnce(deps, request, options)
    .catch((error: unknown): SkillEvolutionRunResult => {
      console.error(
        `[skill-evolve] evolution failed for ${request.runId}/${request.nodeId}#${request.attempt}: ${errorMessage(error)}`,
      );
      return { status: 'failed', reason: errorMessage(error) };
    })
    .then((result) => {
      if (result.status === 'failed') bucket.delete(key);
      return result;
    });
  bucket.set(key, pending);
  return await pending;
}

async function runSkillEvolutionOnce(
  deps: Dependencies,
  request: SkillEvolutionRequest,
  options: SkillEvolutionEngineOptions,
): Promise<SkillEvolutionRunResult> {
  const { runId, nodeId, attempt } = request;

  const insightRows = await deps.db
    .select()
    .from(skillRunInsights)
    .where(
      and(
        eq(skillRunInsights.runId, runId),
        eq(skillRunInsights.nodeId, nodeId),
        eq(skillRunInsights.attempt, attempt),
      ),
    )
    .limit(1);
  const insight = insightRows[0];
  if (insight === undefined) {
    return { status: 'skipped', reason: 'no skill_run_insights row for attempt' };
  }

  const runRows = await deps.db.select().from(runs).where(eq(runs.id, runId)).limit(1);
  const run = runRows[0];
  if (run === undefined) {
    return { status: 'skipped', reason: 'run row missing' };
  }

  const draft = await deps.workbench.load(run.workspaceId, run.graphId);
  if (draft === null) {
    return { status: 'skipped', reason: 'workbench draft missing' };
  }
  const node = draft.graph.nodes.find((candidate) => candidate.id === nodeId);
  if (node === undefined || node.nodeType !== 'step') {
    return { status: 'skipped', reason: 'step node missing from draft' };
  }
  const variant = node.skillRef?.variant;
  if (variant === undefined) {
    return { status: 'skipped', reason: 'step node has no draft-private variant' };
  }

  const previousVariant: SkillVariantPackage = {
    skillMarkdown: variant.skillMarkdown,
    scripts: { ...(variant.scripts ?? {}) },
  };
  // The draft revision this `previousVariant` was read at: the model call and the gates run
  // after this point, so an operator edit landing meanwhile must make apply stage `pending`
  // instead of overwriting that edit.
  const expectedBaseRevision = draft.revision;
  const knownOneTimeValues = await collectKnownOneTimeValues(deps, {
    runId,
    workspaceId: run.workspaceId,
    blackboard: run.blackboardSnapshot,
    previousSkillMarkdown: previousVariant.skillMarkdown,
  });

  const maxRounds = 1 + SKILL_EVOLVE_MAX_AUTO_FIXES;
  let feedback: string[] = [];
  let lastFailure = '未能生成候选变体';

  for (let round = 0; round < maxRounds; round += 1) {
    const prompt = buildSkillEvolvePrompt({
      previousVariant,
      insights: {
        summary: insight.summary,
        signals: insight.signals,
        outcome: insight.outcome,
        triggerReason: insight.triggerReason,
      },
      ...(feedback.length === 0 ? {} : { feedback }),
    });

    let outputText: string;
    try {
      const reply = await deps.llmGateway.invokeFastNode({
        actorId: deps.config.actorId ?? 'operator',
        // The gateway resolves the operator's configured fast-text model at call time.
        modelRef: '',
        role: 'fast_text',
        messages: [{ role: 'user', content: prompt }],
        budget: { maxTokens: 16_384 },
        onDelta: async () => {},
      });
      outputText = reply.outputText;
    } catch (error) {
      const message = errorMessage(error);
      lastFailure = `模型调用失败：${message}`;
      console.error(
        `[skill-evolve] model call failed for ${runId}/${nodeId}#${attempt}: ${message}`,
      );
      feedback = [lastFailure];
      continue;
    }

    let parsed;
    try {
      parsed = parseSkillEvolveOutput(outputText);
    } catch (error) {
      const message =
        error instanceof SkillEvolveOutputError ? error.message : errorMessage(error);
      lastFailure = `结构化输出解析失败：${message}`;
      console.warn(
        `[skill-evolve] invalid candidate output for ${runId}/${nodeId}#${attempt}: ${message}`,
      );
      feedback = [lastFailure];
      continue;
    }

    if (parsed.noChange === true) {
      console.info(
        `[skill-evolve] skipped evolution for ${runId}/${nodeId}#${attempt}: noChange${parsed.summary === '' ? '' : ` (${parsed.summary})`}`,
      );
      return { status: 'skipped', reason: 'no_change_needed' };
    }

    const normalized = normalizeProposedSkillVariant({
      skillMarkdown: parsed.skillMarkdown,
      scripts: parsed.scripts,
    });
    if (!normalized.ok) {
      lastFailure = `候选包规范化校验失败：${normalized.errors.join('；')}`;
      console.warn(
        `[skill-evolve] candidate rejected during normalization for ${runId}/${nodeId}#${attempt}: ${lastFailure}`,
      );
      feedback = [lastFailure];
      continue;
    }

    const diff = diffSkillVariants(previousVariant, normalized.variant);
    const hasScriptChange =
      diff.scripts.added.length > 0 ||
      diff.scripts.updated.length > 0 ||
      diff.scripts.removed.length > 0;
    if (!diff.skillMarkdownChanged && !hasScriptChange) {
      console.info(
        `[skill-evolve] skipped evolution for ${runId}/${nodeId}#${attempt}: empty diff (${parsed.summary})`,
      );
      return { status: 'skipped', reason: 'no_change_needed' };
    }

    const candidate: SkillEvolutionCandidate = {
      graphId: run.graphId,
      nodeId,
      workspaceId: run.workspaceId,
      previousVariant,
      proposedVariant: normalized.variant,
      summary: parsed.summary,
    };
    const gateOptions: SkillEvolutionGateOptions = {
      knownOneTimeValues,
      deps,
      ...(options.selfTestRunner === undefined
        ? {}
        : { selfTestRunner: options.selfTestRunner }),
    };

    const gateResult = await evaluateSkillEvolutionGates(candidate, gateOptions);
    if (!gateResult.ok) {
      const failures = gateResult.failures.map(formatGateFailure);
      lastFailure = failures.join('; ');
      console.warn(
        `[skill-evolve] candidate failed gates for ${runId}/${nodeId}#${attempt} (round ${String(round + 1)}/${String(maxRounds)}): ${lastFailure}`,
      );
      feedback = failures;
      continue;
    }

    const applied = await applyOrStageSkillEvolution(candidate, {
      ...gateOptions,
      gateResult,
      expectedBaseRevision,
    });
    console.info(
      `[skill-evolve] ${applied.status} evolution for ${runId}/${nodeId}#${attempt}: proposal=${applied.proposalId} summary=${parsed.summary}`,
    );
    return {
      status: applied.status,
      proposalId: applied.proposalId,
      attempts: round + 1,
      summary: parsed.summary,
    };
  }

  console.warn(
    `[skill-evolve] abandoned evolution for ${runId}/${nodeId}#${attempt} after ${String(maxRounds)} round(s): ${lastFailure}`,
  );
  return {
    status: 'abandoned',
    reason: lastFailure,
    attempts: maxRounds,
  };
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
  return deps.inngest.createFunction(
    {
      id: 'secondloop-skill-evolve',
      // Serialize per run; duplicate deliveries are additionally absorbed by step memoization
      // and the in-process idempotency cache.
      concurrency: { limit: 1, key: 'event.data.runId' },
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
        return (await step.run('skill-evolve', async () =>
          await executeSkillEvolution(deps, request),
        )) as SkillEvolutionRunResult;
      } catch (error) {
        console.error(
          `[skill-evolve] durable wrapper failed for ${request.runId}/${request.nodeId}#${request.attempt}: ${errorMessage(error)}`,
        );
        return { status: 'failed', reason: errorMessage(error) } satisfies SkillEvolutionRunResult;
      }
    },
  );
}
