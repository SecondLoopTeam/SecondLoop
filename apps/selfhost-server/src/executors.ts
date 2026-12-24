import { createHash } from 'node:crypto';
import { join } from 'node:path';
import {
  loadSkillManifest,
  parseSkillManifest,
  renderSystemMessage,
} from '@secondloop/skill-runner';
import type {
  ArtifactEnvelope,
  ArtifactNode,
  BlackboardSnapshotV2,
  EnvKind,
  EnvironmentRefCandidate,
  EnvironmentResolutionSource,
  EnvironmentStepConfig,
  EnvironmentStorePort,
  InterpolateResolver,
  InterpolateWarning,
  MediaKind,
  ModelTarget,
  NodeBudget,
  ProxyEgressRef,
  ProxyRuleView,
  SecretVaultPort,
  SharedAssetMeta,
  StepNode,
} from '@secondloop/core';
import type {
  NodeExecutionContext,
  NodeOutcome,
  ResolvedLlmSlot,
  ResolvedMediaSlot,
  ResolvedStepModels,
  RunModelSnapshotV1,
  RunStepModelSnapshot,
  StepModelIndex,
  StepModelIndexEntry,
  StepModelSnapshot,
} from '@secondloop/core';
import { ModelUnavailableAtRuntimeError, registerRunSecret } from '@secondloop/adapters-selfhost';
import type { EgressPolicySnapshot } from '@secondloop/adapters-selfhost';
import { eq } from 'drizzle-orm';
import { runs } from '@secondloop/db/schema';
import {
  MEDIA_EXTENSIONS,
  MEDIA_MIME_TYPES,
  SKILL_EVOLVE_TOOL_NAME,
  buildSharedContextForAgent,
  collectInterpolationReferences,
  interpolate,
  normalizeBlackboard,
  resolveEnvironmentRef,
  resolveStepModels,
  runBuiltinTransform,
  scrubKnownSecrets,
  scrubPatterns,
  secretParamKeys,
  skillDeclaresBrowserTools,
} from '@secondloop/core';
import type { TransformInput } from '@secondloop/core';
import type { Dependencies } from './deps.js';
import { executeMcpStep } from './mcp-step.js';
import { ensureRunSkillScriptAllowed } from './skill-allowed-tools.js';

/**
 * The three execution paths a step can take.
 *
 * `fast` runs in-process against the model gateway: no container, no filesystem, no
 * callback. `builtin_transform` runs entirely in this process and is deterministic. Both
 * exist for steps whose whole job is one turn or one data reshape, where paying container
 * startup would dominate the runtime. `agentic` dispatches a sandbox job and waits for the
 * signed callback.
 */

// There is no step ceiling, cumulative token budget, active wall-clock or single-request
// output cap any more (Issue #30 + agent-limit removal). Long steps end when the work
// finishes or the operator stops them, and the model/harness decides its own output budget.
export const DEFAULT_BUDGET: NodeBudget = {};

export type StepPath = 'fast' | 'builtin_transform' | 'agentic' | 'mcp';

/**
 * Which path a step runs on.
 *
 * Derived, never stored as a choice: a light step's form decides it, and a skill step's
 * declared `executionTier` does. The canvas shows the result read-only for the same reason.
 */
export function stepPath(step: StepNode): StepPath {
  if (step.kind === 'mcp') return 'mcp';
  if (step.kind === 'light') {
    return step.lightSpec?.mode === 'builtin_transform' ? 'builtin_transform' : 'fast';
  }
  return step.executionTier === 'fast' ? 'fast' : 'agentic';
}

/**
 * The budget a step actually runs with: empty. Legacy `maxTokens` / `maxSteps` /
 * `maxTotalTokens` / `timeoutSec` fields on old graphs are tolerated and ignored, so no
 * `max_tokens` is sent upstream and the model/harness decides.
 */
function budgetFor(_context: NodeExecutionContext): NodeBudget {
  return { ...DEFAULT_BUDGET };
}

/**
 * The model index a step's bindings resolve against, tagged with the run it was built for.
 *
 * Bounded by **run identity**, not by time. The first step of a run pays the two catalogue reads
 * (`listModels` + `listProviders`) and every later step of the same run reuses them, while a *new*
 * run always rebuilds: a model or channel switched off in the settings centre is honoured by the
 * very next run and by a manual re-run (which triggers a new run id), with no window in which a
 * stale index could route a step. A TTL was the wrong shape here — it left a time slice where the
 * operator's change was silently ignored — and one slot is deliberate: interleaved runs then merely
 * rebuild rather than growing an unbounded map.
 */
let stepModelIndexCache: { runId: string; index: StepModelIndex } | null = null;

/**
 * Issue #64: the frozen model snapshot of the run currently executing, read once from
 * `runs.model_snapshot` and reused for every step of that run (including a durable resume,
 * where the row is unchanged while settings may have moved on).
 */
let runModelSnapshotCache: { runId: string; snapshot: RunModelSnapshotV1 | null } | null = null;

/** Drop the cached index/snapshot: for tests, and for a caller that just wrote the model centre. */
export function resetStepModelIndexCache(): void {
  stepModelIndexCache = null;
  runModelSnapshotCache = null;
}

/**
 * The model index a step's bindings resolve against, or `null` when no catalogue is wired.
 *
 * `null` means "nothing to resolve against" — a hand-built test double, or a deployment with no
 * model rows — and every caller then behaves exactly as it did before #63: the fast channel runs
 * light and the sandbox token carries no model claims.
 */
async function stepModelIndex(
  deps: Dependencies,
  runId: string,
): Promise<StepModelIndex | null> {
  if (deps.catalog === undefined) return null;
  if (stepModelIndexCache !== null && stepModelIndexCache.runId === runId) {
    return stepModelIndexCache.index;
  }
  // A double wired with only `resolve` (hand-built test deps, or a resolution-only deployment) has
  // no list to index; the caller then keeps the pre-#63 behaviour instead of failing.
  const listModels = deps.catalog.listModels;
  if (typeof listModels !== 'function') return null;
  const views = await listModels.call(deps.catalog).catch(() => null);
  if (views === null) return null;
  // `ModelView.enabled` is the model row only. A model on a switched-off channel cannot be called
  // either, so the channel's own verdict has to join the index or the runtime silently falls back
  // to the default with no warning (R1 P1-2). Absent list (a partial double) means "unknown",
  // which is treated as usable rather than reported as a defect.
  const listProviders = deps.catalog.listProviders;
  const providers =
    typeof listProviders === 'function'
      ? await listProviders.call(deps.catalog).catch(() => null)
      : null;
  const providerEnabled = new Map<string, boolean>();
  for (const provider of providers ?? []) providerEnabled.set(provider.id, provider.enabled);

  const index: StepModelIndex = { byId: new Map(), byKey: new Map() };
  for (const view of views) {
    const channel = providerEnabled.get(view.providerId);
    const entry: StepModelIndexEntry = {
      modelId: view.id,
      modelKey: view.modelKey,
      kind: view.kind,
      enabled: view.enabled,
      ...(channel === undefined ? {} : { providerEnabled: channel }),
      capabilities: view.capabilities,
    };
    index.byId.set(entry.modelId, entry);
    index.byKey.set(entry.modelKey, entry);
  }
  stepModelIndexCache = { runId, index };
  return index;
}

/** One step's resolved slots, plus the index they came from (the caller may read capabilities). */
interface StepModels {
  index: StepModelIndex;
  resolved: ResolvedStepModels | undefined;
}

/**
 * Resolve one step's `models` slots (Issue #63).
 *
 * The resolver is fed a one-node graph rather than the run's: it is a pure per-step lookup, and
 * every caller here already knows which step it is executing.
 */
async function stepModelsFor(
  deps: Dependencies,
  step: StepNode,
  runId: string,
): Promise<StepModels | null> {
  const index = await stepModelIndex(deps, runId);
  if (index === null) return null;
  const { byStepId } = resolveStepModels({ nodes: [step] }, index);
  return { index, resolved: byStepId[step.id] };
}

function asRunModelSnapshot(value: unknown): RunModelSnapshotV1 | null {
  if (typeof value !== 'object' || value === null) return null;
  const candidate = value as Partial<RunModelSnapshotV1>;
  if (candidate.version !== 1 || typeof candidate.resolvedAt !== 'string') return null;
  if (typeof candidate.steps !== 'object' || candidate.steps === null) return null;
  if (typeof candidate.defaults !== 'object' || candidate.defaults === null) return null;
  return candidate as RunModelSnapshotV1;
}

/**
 * The frozen model snapshot for this run, or `null` for a pre-0022 run.
 *
 * Read once per run id and cached for the rest of that run's steps. The row is immutable once
 * written by `triggerRun`, so a settings change during the run — or a durable resume after a
 * human checkpoint — cannot move a step to a different model.
 */
async function runModelSnapshotFor(
  deps: Dependencies,
  runId: string,
): Promise<RunModelSnapshotV1 | null> {
  if (runModelSnapshotCache !== null && runModelSnapshotCache.runId === runId) {
    return runModelSnapshotCache.snapshot;
  }
  let snapshot: RunModelSnapshotV1 | null = null;
  const db = deps.db as unknown as
    | { select?: (...args: unknown[]) => unknown }
    | undefined;
  if (typeof db?.select === 'function') {
    const rows = (await deps.db
      .select({ modelSnapshot: runs.modelSnapshot })
      .from(runs)
      .where(eq(runs.id, runId))
      .limit(1)) as Array<{ modelSnapshot?: unknown }>;
    snapshot = asRunModelSnapshot(rows[0]?.modelSnapshot);
  }
  runModelSnapshotCache = { runId, snapshot };
  return snapshot;
}

/** One frozen slot plus the live catalogue target used to prove it is still runnable. */
interface FrozenSlotInfo {
  snapshot: StepModelSnapshot;
  target: ModelTarget | null;
}

/** Runtime model inputs for one step, from either the frozen snapshot or the legacy live path. */
interface RuntimeStepModels {
  index: StepModelIndex | null;
  resolved: ResolvedStepModels | undefined;
  frozen: {
    llm?: FrozenSlotInfo;
    image?: FrozenSlotInfo;
    usesAgentChannel?: boolean;
  } | null;
}

function stepUsesAgentLlmChannel(step: StepNode, frozen: StepModelSnapshot): boolean {
  const binding = step.models?.llm;
  if (binding?.modelId !== undefined && binding.modelId.trim() !== '') return true;
  if (binding?.reasoningEffort !== undefined || binding?.temperature !== undefined) return true;
  const legacy = typeof step.config?.['model'] === 'string' ? step.config['model'].trim() : '';
  if (step.executionTier === 'fast' && legacy !== '') {
    return legacy === frozen.modelKey || legacy === frozen.modelId;
  }
  return false;
}

function assertFrozenSlotAvailable(
  deps: Dependencies,
  step: StepNode,
  slot: 'llm' | 'image',
  frozen: StepModelSnapshot,
  target: ModelTarget | null,
): void {
  if (deps.catalog === undefined) return;
  if (target !== null) return;
  throw new ModelUnavailableAtRuntimeError({
    modelId: frozen.modelId,
    stepId: step.id,
    stepLabel: step.label,
    providerName: frozen.providerName,
    displayName: frozen.displayName,
    slot,
    reason: '模型或所在渠道已不存在或已停用',
  });
}

/**
 * Resolve one step's model inputs.
 *
 * With a frozen snapshot (Issue #64) the snapshot's model ids and thinking/temperature values
 * are authoritative; the catalogue is consulted only to prove the frozen model/channel still
 * exists and is enabled, and a miss throws `model_unavailable_at_runtime`. Without a snapshot
 * (pre-0022 run or a pure test double) the previous live-resolution path is preserved.
 */
async function stepModelsForContext(
  deps: Dependencies,
  step: StepNode,
  runId: string,
): Promise<RuntimeStepModels | null> {
  const snapshot = await runModelSnapshotFor(deps, runId);
  if (snapshot === null) {
    const legacy = await stepModelsFor(deps, step, runId);
    return legacy === null
      ? null
      : { index: legacy.index, resolved: legacy.resolved, frozen: null };
  }
  const frozenStep: RunStepModelSnapshot | undefined = snapshot.steps[step.id];
  const isTransform = step.kind === 'light' && step.lightSpec?.mode === 'builtin_transform';
  if (
    frozenStep === undefined ||
    (frozenStep.llm === undefined && frozenStep.image === undefined && !isTransform)
  ) {
    const legacy = await stepModelsFor(deps, step, runId);
    return legacy === null
      ? null
      : { index: legacy.index, resolved: legacy.resolved, frozen: null };
  }
  const frozen: NonNullable<RuntimeStepModels['frozen']> = {};
  if (frozenStep.llm !== undefined) {
    const llmSnapshot = frozenStep.llm;
    const target =
      deps.catalog === undefined
        ? null
        : await deps.catalog.resolve(llmSnapshot.modelId).catch(() => null);
    assertFrozenSlotAvailable(deps, step, 'llm', llmSnapshot, target);
    frozen.llm = { snapshot: llmSnapshot, target };
    frozen.usesAgentChannel = stepUsesAgentLlmChannel(step, llmSnapshot);
  }
  if (frozenStep.image !== undefined) {
    const imageSnapshot = frozenStep.image;
    const target =
      deps.catalog === undefined
        ? null
        : await deps.catalog.resolve(imageSnapshot.modelId).catch(() => null);
    assertFrozenSlotAvailable(deps, step, 'image', imageSnapshot, target);
    frozen.image = { snapshot: imageSnapshot, target };
  }
  return { index: null, resolved: undefined, frozen };
}

/**
 * Surface a slot that could not be used as bound.
 *
 * A fallback is never silent: an operator who pinned a model that is gone — or disabled, or of the
 * wrong kind — must see both that the step ran on the default and why. `message` is Chinese and
 * safe to render verbatim, because the resolver writes it for exactly this purpose.
 */
async function emitStepModelWarnings(
  context: NodeExecutionContext,
  resolved: ResolvedStepModels | undefined,
): Promise<void> {
  for (const issue of resolved?.issues ?? []) {
    await context.emit('tool_update', {
      toolName: 'model_binding',
      status: 'warning',
      message: issue.message,
    });
  }
}

/**
 * The SKILL.md body to run, honouring a draft-private variant.
 *
 * A variant's body wins over the public file: that is the whole point of copy-on-write —
 * the operator's edited instructions must be what actually runs, while `skills/` stays
 * untouched for every other draft.
 */
async function resolveSkillBody(
  deps: Dependencies,
  step: StepNode,
): Promise<string | null> {
  const variant = step.skillRef?.variant;
  if (variant !== undefined) {
    const body = stripFrontmatter(variant.skillMarkdown);
    return body === '' ? null : body;
  }

  const skillId = step.skillRef?.skillId;
  if (skillId === undefined) return null;
  const manifest = await loadSkillManifest(join(deps.config.skillsRoot, skillId)).catch(() => null);
  if (manifest === null) return null;
  const body = renderSystemMessage(manifest);
  return body === '' ? null : body;
}

/**
 * A variant body may be the full SKILL.md (frontmatter included) or just the prose the
 * operator edited in the drawer. The model must receive the instructions, not the YAML.
 */
function stripFrontmatter(markdown: string): string {
  const trimmed = markdown.trim();
  if (!trimmed.startsWith('---')) return trimmed;
  const end = trimmed.indexOf('\n---', 3);
  if (end < 0) return trimmed;
  return trimmed.slice(end + 4).trim();
}

/** Access the optional unified secret vault (WP1). Absent when WP1 has not been wired yet. */
function secretVaultOf(deps: Dependencies): SecretVaultPort | undefined {
  return (deps as { secretVault?: SecretVaultPort }).secretVault;
}

/** Access the optional global environment store (Issue #47 WP1). Absent until wired. */
function environmentStoreOf(deps: Dependencies): EnvironmentStorePort | undefined {
  return (deps as { environment?: EnvironmentStorePort }).environment;
}

/** Source/kind of each resolved environment key, for operator-facing annotations (no values). */
export interface StepEnvironmentSources {
  [key: string]: { source: EnvironmentResolutionSource; kind: EnvKind };
}

/** The one resolution result the executor produces per step (Issue #47 §3). */
export interface StepEnvironmentResolution {
  /** Winning plain variables, keyed by their original names. */
  plain: Record<string, string>;
  /** Explicitly referenced / bound secrets only; keyed by their original names. */
  secrets: Record<string, string>;
  /** Layer + kind for every key seen at any layer, including unauthorised secrets. */
  sources: StepEnvironmentSources;
}

/** Parse `config.envBindings` into the core step layer shape, ignoring malformed entries. */
function parseStepEnvBindings(
  config: Record<string, unknown> | undefined,
): Record<string, EnvironmentRefCandidate> {
  const raw = config?.['envBindings'];
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return {};
  const out: Record<string, EnvironmentRefCandidate> = {};
  for (const [key, candidate] of Object.entries(raw as Record<string, unknown>)) {
    if (key === '' || typeof candidate !== 'object' || candidate === null) continue;
    const kind = (candidate as { kind?: unknown }).kind;
    const ref = (candidate as { ref?: unknown }).ref;
    if ((kind === 'plain' || kind === 'secret') && typeof ref === 'string') {
      out[key] = { kind, ref };
    }
  }
  return out;
}

/** Project the workflow's shared parameters (#33 blackboard) onto the middle layer. */
function workflowEnvCandidates(
  normalized: BlackboardSnapshotV2,
): Record<string, EnvironmentRefCandidate> {
  const secretKeys = secretParamKeys(normalized);
  const out: Record<string, EnvironmentRefCandidate> = {};
  for (const key of Object.keys(normalized.entries)) {
    out[key] = { kind: 'plain', ref: key };
  }
  for (const key of secretKeys) {
    out[key] = {
      kind: 'secret',
      ref: normalized.secretRefs[key]?.vaultId ?? key,
    };
  }
  return out;
}

/**
 * Collect the keys explicitly referenced via `{{env:KEY}}` in a piece of text.
 *
 * Mirrors core's `collectInterpolationReferences` token scanner (including the `\{{` escape)
 * so an escaped token never authorises a secret decryption.
 */
export function collectEnvReferences(text: string | null | undefined): Set<string> {
  const keys = new Set<string>();
  if (text === undefined || text === null || text === '') return keys;
  let index = 0;
  while (index < text.length) {
    if (text[index] === '\\' && text.startsWith('{{', index + 1)) {
      index += 3;
      continue;
    }
    if (text[index] === '{' && text[index + 1] === '{') {
      const close = text.indexOf('}}', index + 2);
      if (close !== -1) {
        const inner = text.slice(index + 2, close).trim();
        if (inner.startsWith('env:')) {
          const key = inner.slice('env:'.length).trim();
          if (key !== '') keys.add(key);
          index = close + 2;
          continue;
        }
      }
    }
    index += 1;
  }
  return keys;
}

function collectEnvReferencesFromTexts(
  texts: readonly (string | null | undefined)[],
): Set<string> {
  const keys = new Set<string>();
  for (const text of texts) {
    for (const key of collectEnvReferences(text)) keys.add(key);
  }
  return keys;
}

/**
 * Replace `{{env:KEY}}` tokens with resolved values in a single non-recursive pass.
 * Escaped `\{{env:…}}` tokens and unknown keys are left untouched. Used by the fast tier's
 * prompt/config interpolation and the sandbox's config block.
 */
export function replaceEnvTokens(text: string, values: ReadonlyMap<string, string>): string {
  if (text === '' || !text.includes('{{')) return text;
  let out = '';
  let index = 0;
  while (index < text.length) {
    if (text[index] === '\\' && text.startsWith('{{', index + 1)) {
      out += '{{';
      index += 3;
      continue;
    }
    if (text[index] === '{' && text[index + 1] === '{') {
      const close = text.indexOf('}}', index + 2);
      if (close !== -1) {
        const inner = text.slice(index + 2, close).trim();
        if (inner.startsWith('env:')) {
          const key = inner.slice('env:'.length).trim();
          if (key !== '' && values.has(key)) {
            out += values.get(key) ?? '';
            index = close + 2;
            continue;
          }
        }
      }
    }
    out += text[index] ?? '';
    index += 1;
  }
  return out;
}

function plainEntryValue(entry: unknown): string | undefined {
  if (entry === undefined) return undefined;
  return renderValue(entry);
}

/**
 * The single environment-resolution point for one step (Issue #47 §3).
 *
 * Merges `step envBindings > workflow shared parameters (#33) > global environment variables`
 * through the core `resolveEnvironmentRef` rule. Plain values are always resolved (2A open);
 * a secret is decrypted only when the step's trusted texts explicitly reference `{{env:KEY}}`
 * or `config.envBindings` pins it. Every decrypted secret is registered in the run registry
 * so the downstream scrub boundaries redact it everywhere.
 */
export async function resolveStepEnvironment(
  deps: Dependencies,
  context: NodeExecutionContext,
  params: {
    normalized: BlackboardSnapshotV2;
    trustedTexts: readonly (string | null | undefined)[];
  },
): Promise<StepEnvironmentResolution> {
  const step = context.planned.node;
  const stepBindings: Record<string, EnvironmentRefCandidate> = {
    ...parseStepEnvBindings(step.config),
    ...parseStepEnvBindings(context.planned.effectiveConfig),
  };
  const stepConfig: EnvironmentStepConfig = { envBindings: stepBindings };
  const workflowParams = workflowEnvCandidates(params.normalized);
  const store = environmentStoreOf(deps);

  const globalMeta: Record<string, EnvironmentRefCandidate> = {};
  const globalPlainFallback = new Map<string, string>();
  if (store !== undefined) {
    const metas =
      typeof store.list === 'function' ? await store.list().catch(() => []) : [];
    for (const meta of Array.isArray(metas) ? metas : []) {
      if (typeof meta?.key !== 'string' || meta.key === '') continue;
      // A pending / unfilled placeholder has no usable value: keep it out of the candidate
      // map so it is never injected and a referenced secret is not decrypted.
      if (meta.filled === false) continue;
      const kind: EnvKind = meta.kind === 'secret' ? 'secret' : 'plain';
      globalMeta[meta.key] = { kind, ref: meta.key };
      if (kind === 'plain' && typeof meta.plainValue === 'string') {
        globalPlainFallback.set(meta.key, meta.plainValue);
      }
    }
  }

  const referencedKeys = collectEnvReferencesFromTexts(params.trustedTexts);
  const keys = new Set<string>([
    ...Object.keys(globalMeta),
    ...Object.keys(workflowParams),
    ...Object.keys(stepBindings),
    ...referencedKeys,
  ]);

  const resolutions: Array<{
    key: string;
    source: EnvironmentResolutionSource;
    kind: EnvKind;
    ref: string;
    authorized: boolean;
  }> = [];
  for (const key of [...keys].sort()) {
    const resolved = resolveEnvironmentRef({ key, stepConfig, workflowParams, globalMeta });
    if (resolved === null) continue;
    const authorized =
      referencedKeys.has(key) || Object.prototype.hasOwnProperty.call(stepBindings, key);
    resolutions.push({ key, ...resolved, authorized });
  }

  // One batch call for every value that may be needed: all plain values plus only the
  // secrets the step explicitly referenced or bound. Unreferenced secrets never enter
  // `requested`, so the store is never asked to decrypt them. A `step` binding also requests
  // its `ref` so the store can tell us the authoritative kind of the target variable.
  const requested = new Set<string>();
  for (const item of resolutions) {
    if (item.source === 'workflow') continue;
    if (item.kind === 'secret' && !item.authorized) continue;
    requested.add(item.key);
    if (item.source === 'step' && item.ref !== '' && item.ref !== item.key) {
      requested.add(item.ref);
    }
  }
  // `resolveForRun` is the authoritative source of truth for a variable's kind and value.
  // Keeping `{ kind, value }` (not just the value) is what lets us refuse to let a `step`
  // binding downgrade a stored secret into the plain channel below (P0-1).
  const resolvedValues = new Map<string, { kind: EnvKind; value: string }>();
  if (store !== undefined && requested.size > 0 && typeof store.resolveForRun === 'function') {
    const rows = await store
      .resolveForRun([...requested], {
        runId: context.runId,
        workspaceId: deps.config.workspaceId ?? '',
        actorId: deps.config.actorId,
        stepNodeId: step.id,
      })
      .catch(() => []);
    for (const row of Array.isArray(rows) ? rows : []) {
      if (typeof row?.key === 'string' && typeof row.value === 'string') {
        resolvedValues.set(row.key, {
          kind: row.kind === 'secret' ? 'secret' : 'plain',
          value: row.value,
        });
      }
    }
  }

  // The current workflow's own secret pointers. A `step` binding may name one of these
  // vaultIds (never an arbitrary one from another workflow) — that is the only non-global
  // secret a step binding is allowed to dereference.
  const workflowSecretVaultIds = new Set<string>();
  for (const secretRef of Object.values(params.normalized.secretRefs)) {
    if (typeof secretRef?.vaultId === 'string' && secretRef.vaultId !== '') {
      workflowSecretVaultIds.add(secretRef.vaultId);
    }
  }

  const vault = secretVaultOf(deps);
  const plain: Record<string, string> = {};
  const secrets: Record<string, string> = {};
  const sources: StepEnvironmentSources = {};

  const resolvedLookup = (name: string): string | undefined => resolvedValues.get(name)?.value;
  /**
   * A plain-channel read that refuses anything the store reports as a secret. The raw
   * `resolvedLookup` returns a decrypted secret for the same key, so the plain branch must
   * never use it (R2-P0-1): only an entry whose authoritative kind is `plain` may flow into
   * `plain`, `env.json`, `SECONDLOOP_ENV_*` or a prompt.
   */
  const plainLookup = (name: string): string | undefined => {
    const entry = resolvedValues.get(name);
    return entry !== undefined && entry.kind === 'plain' ? entry.value : undefined;
  };

  for (const item of resolutions) {
    const { key, source, kind, ref, authorized } = item;
    // An unreferenced/unbound secret is not "resolved" at all: leave it out of the source
    // map too, so its very key name never shows up in a prompt, event or annotation.
    if (kind === 'secret' && !authorized) continue;

    // Determine the authoritative kind. A stored secret must never be downgraded to plain by
    // a step's declared `kind` (P0-1); the store's kind wins.
    let effectiveKind: EnvKind = kind;
    let stepSecretVaultId: string | undefined;
    if (source === 'step') {
      if (ref !== '' && workflowSecretVaultIds.has(ref)) {
        // A step binding that points at a vaultId only ever resolves through the workflow's
        // own declared secrets, never an arbitrary cross-workflow `vault.get(ref)`.
        effectiveKind = 'secret';
        stepSecretVaultId = ref;
      } else if (resolvedValues.has(ref)) {
        effectiveKind = resolvedValues.get(ref)?.kind ?? kind;
      } else if (resolvedValues.has(key)) {
        effectiveKind = resolvedValues.get(key)?.kind ?? kind;
      }
      // A binding that explicitly declares `secret` is never treated as plain, even if the
      // store only has a plain value for it (over-classification is safe, downgrade is not).
      if (kind === 'secret') effectiveKind = 'secret';
    } else if (source === 'global') {
      effectiveKind = resolvedValues.get(key)?.kind ?? kind;
    }
    sources[key] = { source, kind: effectiveKind };

    if (effectiveKind === 'plain') {
      let value: string | undefined;
      if (source === 'workflow') {
        value = plainEntryValue(params.normalized.entries[key]);
      } else if (source === 'step') {
        // A step binding pins the variable at the highest layer. Prefer the bound `ref` — the
        // same key `effectiveKind` and the secret branch read — and only ever take values the
        // store reports as plain, so a `ref` to a plain variable can never fall back to a
        // same-named secret `key` (R2-P0-1).
        value =
          plainLookup(ref) ??
          globalPlainFallback.get(ref) ??
          plainLookup(key) ??
          globalPlainFallback.get(key);
        if (
          value === undefined &&
          ref !== '' &&
          Object.prototype.hasOwnProperty.call(params.normalized.entries, ref)
        ) {
          value = plainEntryValue(params.normalized.entries[ref]);
        }
      } else {
        value = plainLookup(key) ?? globalPlainFallback.get(key);
        if (value === undefined && ref !== key) value = plainLookup(ref);
      }
      if (value !== undefined) plain[key] = value;
      continue;
    }

    // Secret channel: always register for scrubbing and keep the value out of `plain`,
    // `env.json`, the `SECONDLOOP_ENV_*` manifest and any LLM prompt.
    let value: string | undefined;
    if (source === 'workflow') {
      const secretRef = params.normalized.secretRefs[key];
      if (secretRef !== undefined && secretRef.filled !== false && vault !== undefined) {
        const decrypted = await vault
          .get(deps.config.workspaceId ?? '', secretRef.vaultId ?? ref)
          .catch(() => null);
        if (decrypted !== null) value = decrypted;
      }
    } else if (source === 'step') {
      if (stepSecretVaultId !== undefined) {
        if (vault !== undefined) {
          const decrypted = await vault
            .get(deps.config.workspaceId ?? '', stepSecretVaultId)
            .catch(() => null);
          if (decrypted !== null) value = decrypted;
        }
      } else {
        value = resolvedLookup(ref) ?? resolvedLookup(key);
      }
    } else {
      value = resolvedLookup(key) ?? (ref !== key ? resolvedLookup(ref) : undefined);
    }
    if (value === undefined || value === '') continue;
    secrets[key] = value;
    registerRunSecret(context.runId, value);
  }

  return { plain, secrets, sources };
}

/** Add the non-sensitive "available plain environment variables" block for a light prompt. */
function buildEnvironmentSection(resolution: StepEnvironmentResolution): string[] {
  const keys = Object.keys(resolution.plain).sort();
  if (keys.length === 0) return [];
  const lines = ['可用普通环境变量：'];
  for (const key of keys) {
    const source = resolution.sources[key]?.source ?? 'global';
    const label =
      source === 'step'
        ? '步骤显式绑定'
        : source === 'workflow'
          ? '本工作流共享参数'
          : '全局环境变量';
    lines.push(`- ${key}: ${resolution.plain[key] ?? ''}（来源：${label}）`);
  }
  return lines;
}

/** Annotate the resolved layers on the run event stream without ever including a value. */
export async function emitEnvironmentSources(
  context: NodeExecutionContext,
  resolution: StepEnvironmentResolution,
): Promise<void> {
  const keys = Object.keys(resolution.sources).sort();
  if (keys.length === 0) return;
  const summary = keys
    .map((key) => `${key}（${resolution.sources[key]?.source ?? 'global'}/${resolution.sources[key]?.kind ?? 'plain'}）`)
    .join('、');
  await context.emit('tool_update', {
    toolName: 'environment',
    status: 'ok',
    message: `环境变量解析：${summary}`,
    envSources: resolution.sources,
  });
}

/** Render one blackboard/param value as prompt text (strings stay raw, everything else JSON). */
function renderValue(value: unknown): string {
  return typeof value === 'string' ? value : JSON.stringify(value);
}

/** Text asset extensions inlinable into a fast-step prompt, and the size budgets (Issue #33). */
const SHARED_TEXT_EXTENSIONS = new Set(['.md', '.txt', '.json', '.csv']);
const SHARED_TEXT_MAX_FILE_BYTES = 64 * 1024;
const SHARED_TEXT_TOTAL_BUDGET_BYTES = 256 * 1024;

/** Media kinds whose upstream artifact body can be inlined into a fast-step prompt. */
const UPSTREAM_TEXT_MEDIA = new Set<MediaKind>(['json', 'markdown', 'text']);

function assetExtension(asset: SharedAssetMeta): string {
  const name = asset.name.toLowerCase();
  const dot = name.lastIndexOf('.');
  return dot >= 0 ? name.slice(dot) : '';
}

/** A human description of a shared asset; never a fabricated local path in the fast tier. */
export function describeAsset(asset: SharedAssetMeta): string {
  const meta: string[] = [];
  if (asset.mimeType !== undefined) meta.push(asset.mimeType);
  if (asset.sizeBytes !== undefined) meta.push(`${String(asset.sizeBytes)} bytes`);
  if (asset.purpose !== undefined) meta.push(`用途：${asset.purpose}`);
  const suffix = meta.length > 0 ? `（${meta.join('，')}）` : '';
  return `${asset.name}${suffix}`;
}

/**
 * Interpolate a fast-step template in a SINGLE pass (R2-P2-1).
 *
 * Recognises `{{env:KEY}}`, `{{param:key}}`, `{{asset:name}}` and the `\{{` escape in one
 * scan of the ORIGINAL text; the value substituted for a token is never rescanned. That
 * closes both directions of double expansion at once — a shared parameter containing
 * `{{env:BOUND_SECRET}}` and a plain environment variable containing `{{param:SHARED_SECRET}}`
 * now stay literal instead of being expanded into a second value. A missing/empty
 * param/asset leaves the token literal and records a warning, matching `interpolate`.
 */
export function interpolateFastTemplate(
  text: string,
  envValues: ReadonlyMap<string, string>,
  params: ReadonlyMap<string, string>,
  assetByName: ReadonlyMap<string, SharedAssetMeta>,
  warnings: InterpolateWarning[],
): string {
  if (text === '') return text;
  let out = '';
  let index = 0;
  while (index < text.length) {
    // `\{{` escapes the brace pair so a literal `{{` survives and is not resolved.
    if (text[index] === '\\' && text.startsWith('{{', index + 1)) {
      out += '{{';
      index += 3;
      continue;
    }
    if (text[index] === '{' && text[index + 1] === '{') {
      const close = text.indexOf('}}', index + 2);
      if (close !== -1) {
        const inner = text.slice(index + 2, close).trim();
        const token = text.slice(index, close + 2);
        if (inner.startsWith('env:')) {
          const key = inner.slice('env:'.length).trim();
          if (key !== '' && envValues.has(key)) {
            out += envValues.get(key) ?? '';
            index = close + 2;
            continue;
          }
        } else if (inner.startsWith('param:')) {
          const key = inner.slice('param:'.length).trim();
          if (key !== '') {
            const value = params.get(key);
            if (value === undefined) {
              warnings.push({ kind: 'param', key, reason: 'missing', token });
            } else if (value === '') {
              warnings.push({ kind: 'param', key, reason: 'empty', token });
            } else {
              out += value;
              index = close + 2;
              continue;
            }
          }
        } else if (inner.startsWith('asset:')) {
          const name = inner.slice('asset:'.length).trim();
          if (name !== '') {
            const asset = assetByName.get(name);
            if (asset === undefined) {
              warnings.push({ kind: 'asset', key: name, reason: 'missing', token });
            } else {
              out += describeAsset(asset);
              index = close + 2;
              continue;
            }
          }
        }
      }
    }
    out += text[index] ?? '';
    index += 1;
  }
  return out;
}

/**
 * Resolve the explicitly referenced shared parameters into a value map.
 *
 * A non-sensitive key reads straight from `entries`. A sensitive key is decrypted **only**
 * when the text actually names it (`{{param:key}}`), which is the "explicit reference" rule:
 * nothing secret is ever placed into a prompt merely because it exists. Decrypted values are
 * also returned in `knownSecrets` so the caller can scrub every output/error.
 */
export async function resolveExplicitParams(
  deps: Dependencies,
  context: NodeExecutionContext,
  normalized: BlackboardSnapshotV2,
  texts: readonly string[],
  secretAuthorizingTexts: readonly string[] = texts,
): Promise<{ values: Map<string, string>; knownSecrets: string[]; warnings: InterpolateWarning[] }> {
  const referenced = new Set<string>();
  for (const text of texts) {
    for (const key of collectInterpolationReferences(text).params) referenced.add(key);
  }
  // A sensitive value may only be decrypted when a *trusted* text authorises it. For a
  // builtin_transform that is the step's own config/transformConfig — never the untrusted
  // upstream artifact body, whose external page could contain `{{param:secret}}` and trick
  // the step into decrypting something it never referenced (Issue #33 P1-4).
  const authorized = new Set<string>();
  for (const text of secretAuthorizingTexts) {
    for (const key of collectInterpolationReferences(text).params) authorized.add(key);
  }
  const secretKeys = secretParamKeys(normalized);
  const vault = secretVaultOf(deps);
  const values = new Map<string, string>();
  const knownSecrets: string[] = [];
  const warnings: InterpolateWarning[] = [];
  for (const key of referenced) {
    if (!secretKeys.has(key)) {
      if (Object.prototype.hasOwnProperty.call(normalized.entries, key)) {
        values.set(key, renderValue(normalized.entries[key]));
      }
      continue;
    }
    if (!authorized.has(key)) continue;
    const ref = normalized.secretRefs[key];
    if (ref === undefined || ref.filled !== true) continue;
    if (vault === undefined) {
      // No vault wired yet (WP1 pending): leave the token literal and emit a gentle hint.
      warnings.push({ kind: 'param', key, reason: 'missing', token: `{{param:${key}}}` });
      continue;
    }
    const plaintext = await vault.get(deps.config.workspaceId, ref.vaultId).catch(() => null);
    if (plaintext === null || plaintext === '') continue;
    values.set(key, plaintext);
    knownSecrets.push(plaintext);
    // Issue #33 WP5: remember this decrypted plaintext for the run so every later write/read
    // boundary (event bus, artifacts, sandbox results, trace) can scrub it. In memory only.
    registerRunSecret(context.runId, plaintext);
  }
  return { values, knownSecrets, warnings };
}

/** Build the non-sensitive shared-parameter + shared-asset sections for a fast prompt. */
async function buildSharedSections(
  deps: Dependencies,
  normalized: BlackboardSnapshotV2,
): Promise<string[]> {
  const blocks: string[] = [];
  const shared = buildSharedContextForAgent(normalized, { revealSecrets: false });
  if (shared.params.length > 0) {
    blocks.push('Shared parameters:');
    for (const param of shared.params) {
      if (param.secret) {
        const state = param.filled === true ? '已填值' : '待填写';
        blocks.push(
          `- ${param.key}: ${state}（敏感已隐藏，如需使用请显式引用 {{param:${param.key}}}）`,
        );
      } else {
        const value = param.value === undefined ? '（待填写）' : renderValue(param.value);
        blocks.push(`- ${param.key}: ${value}`);
      }
    }
  }

  if (shared.assets.length > 0) {
    blocks.push('Shared assets:');
    let totalBytes = 0;
    for (const asset of shared.assets) {
      const base = `- ${asset.name}${asset.purpose !== undefined ? `（用途：${asset.purpose}）` : ''}`;
      const extension = assetExtension(asset);
      const isText = SHARED_TEXT_EXTENSIONS.has(extension);
      // A v1 asset synthesised from `assetUris` carries no `sizeBytes` at all. The old check
      // required `size > 0`, so every v1 text asset was silently never inlined (Issue #33
      // P1-6). Read it and validate the *real* byte length instead of trusting a declared one.
      const declaredTooLarge =
        asset.sizeBytes !== undefined && asset.sizeBytes > SHARED_TEXT_MAX_FILE_BYTES;
      const declaredOverBudget =
        asset.sizeBytes !== undefined &&
        totalBytes + asset.sizeBytes > SHARED_TEXT_TOTAL_BUDGET_BYTES;
      if (
        asset.uploaded &&
        asset.uri !== undefined &&
        isText &&
        !declaredTooLarge &&
        !declaredOverBudget
      ) {
        const key = asset.uri.startsWith('sl://local/')
          ? asset.uri.slice('sl://local/'.length)
          : asset.uri;
        const bytes = await deps.storage.readObject(key).catch(() => null);
        // The declared size can lie (or be absent); the actual byte length is what the
        // 64KB-per-file / 256KB-total budget must be measured against.
        if (
          bytes !== null &&
          bytes.byteLength <= SHARED_TEXT_MAX_FILE_BYTES &&
          totalBytes + bytes.byteLength <= SHARED_TEXT_TOTAL_BUDGET_BYTES
        ) {
          totalBytes += bytes.byteLength;
          const content = Buffer.from(bytes).toString('utf8');
          blocks.push(`${base} 内容：`);
          blocks.push('  ```');
          for (const line of content.split('\n')) blocks.push(`  ${line}`);
          blocks.push('  ```');
          continue;
        }
      }
      blocks.push(
        `${base}（${asset.uploaded ? '已上传' : '待上传'}；本步骤无沙箱文件，仅提供元信息）`,
      );
    }
  }
  return blocks;
}

/** Surface interpolation warnings as gentle operator events; never throw on a missing value. */
export async function emitInterpolationWarnings(
  context: NodeExecutionContext,
  warnings: readonly InterpolateWarning[],
): Promise<void> {
  for (const warning of warnings) {
    await context.emit('tool_update', {
      toolName: 'shared_settings',
      status: 'warning',
      message: `共享设定引用未解析：${warning.token}（${warning.reason === 'empty' ? '值为空' : '缺失'}）`,
    });
  }
}

/** Builds the message a fast step sends: blackboard, shared settings, upstream summaries, steer. */
async function buildMessages(
  deps: Dependencies,
  context: NodeExecutionContext,
  skillBody: string | null,
): Promise<{ messages: unknown[]; knownSecrets: string[]; warnings: InterpolateWarning[] }> {
  const step = context.planned.node;
  const normalized = normalizeBlackboard(context.blackboard);
  const lines: string[] = [`Step: ${step.id} (${step.label})`];
  if (skillBody === null) lines.unshift(`Skill: ${step.skillRef?.skillId ?? 'light'}`);

  // Non-sensitive entries and their metadata are rendered once by `buildSharedSections`
  // (`Shared parameters:`); a separate `Blackboard:` block duplicated every value (P2-6).
  lines.push(...(await buildSharedSections(deps, normalized)));

  // Resolve every string that may carry a reference once, then interpolate each text so a
  // secret is decrypted at most once and the known-secret registry can scrub all output.
  const configEntries = Object.entries(context.planned.effectiveConfig).filter(
    ([, value]) => value !== undefined,
  );
  const promptText =
    step.kind === 'light' && step.lightSpec?.prompt !== undefined ? step.lightSpec.prompt : '';
  const configStrings = configEntries
    .map(([, value]) => (typeof value === 'string' ? value : ''))
    .filter((value) => value !== '');
  const environment = await resolveStepEnvironment(deps, context, {
    normalized,
    trustedTexts: [promptText, ...configStrings, skillBody ?? ''],
  });
  await emitEnvironmentSources(context, environment);
  lines.push(...buildEnvironmentSection(environment));

  if (context.planned.upstreamArtifacts.length > 0) {
    lines.push('Upstream artifacts:');
    let upstreamBytes = 0;
    for (const artifact of context.planned.upstreamArtifacts) {
      lines.push(`- ${artifact.nodeId} (${artifact.type}): ${artifact.summary}`);
      // A fast step has no workspace to read files from, so a text-like upstream artifact's
      // body has to be inlined here or the model never sees it. The summary alone is not
      // enough: an agentic producer records the file name as its summary, so the prompt used
      // to carry only "report.json" and the model answered that it had no data to work on.
      if (!UPSTREAM_TEXT_MEDIA.has(artifact.type)) continue;
      if (
        artifact.sizeBytes > SHARED_TEXT_MAX_FILE_BYTES ||
        upstreamBytes + artifact.sizeBytes > SHARED_TEXT_TOTAL_BUDGET_BYTES
      ) {
        continue;
      }
      const key = artifact.storageUri.startsWith('sl://local/')
        ? artifact.storageUri.slice('sl://local/'.length)
        : artifact.storageUri;
      const bytes = await deps.storage.readObject(key).catch(() => null);
      // The declared size can lie (or be absent); the actual byte length is what the
      // 64KB-per-file / 256KB-total budget must be measured against.
      if (
        bytes === null ||
        bytes.byteLength > SHARED_TEXT_MAX_FILE_BYTES ||
        upstreamBytes + bytes.byteLength > SHARED_TEXT_TOTAL_BUDGET_BYTES
      ) {
        continue;
      }
      upstreamBytes += bytes.byteLength;
      const content = Buffer.from(bytes).toString('utf8');
      lines.push('  内容：');
      lines.push('  ```');
      for (const line of content.split('\n')) lines.push(`  ${line}`);
      lines.push('  ```');
    }
  }

  const authored = await resolveExplicitParams(deps, context, normalized, [
    promptText,
    ...configStrings,
  ]);
  const { values, warnings } = authored;
  const knownSecrets = [...authored.knownSecrets, ...Object.values(environment.secrets)];
  const envValues = new Map<string, string>([
    ...Object.entries(environment.plain),
    ...Object.entries(environment.secrets),
  ]);

  const assetByName = new Map(normalized.assets.map((asset) => [asset.name, asset]));
  const interpolateOne = (text: string): string => {
    if (text === '') return text;
    // One scan over the original text (R2-P2-1): the substituted value is never rescanned,
    // so neither an `env -> param` nor a `param -> env` second expansion can occur.
    return interpolateFastTemplate(text, envValues, values, assetByName, warnings);
  };

  for (const [key, value] of configEntries) {
    lines.push(`${key}: ${typeof value === 'string' ? interpolateOne(value) : JSON.stringify(value)}`);
  }

  if (promptText !== '') {
    lines.push(`Instruction: ${interpolateOne(promptText)}`);
  }

  if (context.revisionInstructions.length > 0) {
    lines.push('Operator corrections (apply all of them):');
    for (const steer of context.revisionInstructions) lines.push(`- ${steer}`);
  }

  return { messages: [{ role: 'user', content: lines.join('\n') }], knownSecrets, warnings };
}

/** Scrub a step output/error before it is persisted or logged (known values + patterns). */
function scrubText(text: string, knownSecrets: readonly string[]): string {
  return scrubPatterns(scrubKnownSecrets(text, [...knownSecrets]));
}

/**
 * Decides the artifact's media kind for a fast step's raw output.
 *
 * The step's declared output port wins: it is a contract the canvas validated against, and
 * a model that answered in prose for a `json` port must be recorded as `json` so the
 * downstream step's declared type is not silently contradicted. Only when the step declares
 * no output type at all does the body decide, which is the old sniffing behaviour.
 */
function classifyFastOutput(
  declared: MediaKind | undefined,
  raw: string,
): { text: string; media: MediaKind } {
  const text = raw.trim();
  const fenced = /^```(?:json)?\s*\n([\s\S]*?)\n?```$/u.exec(text);
  const body = fenced?.[1] === undefined ? text : fenced[1].trim();

  if (declared !== undefined) return { text: body, media: declared };

  const looksJson = body.startsWith('{') || body.startsWith('[');
  if (looksJson) {
    try {
      JSON.parse(body);
      return { text: body, media: 'json' };
    } catch {
      // Not JSON after all; fall through and keep it as prose.
    }
  }
  return { text: body, media: 'markdown' };
}

/**
 * Persist a step's output.
 *
 * The bytes must land in storage even though the producing step ran in-process: a
 * downstream sandbox step receives its inputs as downloadable URLs, and an in-memory
 * artifact would make it fail with "object not found" only once the *next* step starts.
 */
export async function persistArtifact(
  deps: Dependencies,
  context: NodeExecutionContext,
  params: { text: string; media: MediaKind },
): Promise<ArtifactEnvelope> {
  const body = Buffer.from(params.text, 'utf8');
  const digest = createHash('sha256').update(body).digest('hex');
  const extension = MEDIA_EXTENSIONS[params.media];
  // The key carries the input hash: re-running the same step with different inputs must
  // not overwrite the earlier bytes, or a downstream step that planned against the old
  // envelope downloads the new file and trips its declared-size check.
  const key = `runs/${context.runId}/${context.outputArtifact.id}-${context.planned.inputHash.slice(0, 12)}.${extension}`;
  // `putObject` takes an ArrayBuffer, not a Buffer view: passing the Buffer would send
  // whatever the view happens to point at rather than the bytes written.
  const bytes = new Uint8Array(body).buffer;
  const storageUri = await deps.storage.putObject(key, bytes, MEDIA_MIME_TYPES[params.media]);

  return {
    artifactId: `artifact-${context.runId}-${context.outputArtifact.id}-${digest.slice(0, 12)}`,
    runId: context.runId,
    nodeId: context.outputArtifact.id,
    attempt: context.attempt,
    inputHash: context.planned.inputHash,
    type: params.media,
    // The summary is what downstream prompts and result cards read, so it must stand on
    // its own: a truncated first line beats an opaque storage key.
    summary: params.text.slice(0, 400),
    storageUri,
    sizeBytes: body.byteLength,
    // The review drawer's per-item preview reads this directly (Issue #52 stage B R1), so a
    // fast/builtin output is previewable without re-downloading its body row by row. Capped
    // because the row is list-rendered, not a document viewer; the full body stays in storage.
    ...(params.media === 'markdown' || params.media === 'text' || params.media === 'json'
      ? { previewMeta: { text: params.text.slice(0, 4000) } }
      : {}),
    origin: 'run',
  };
}

export async function executeFastStep(
  deps: Dependencies,
  context: NodeExecutionContext,
): Promise<NodeOutcome> {
  const step = context.planned.node;
  // Issue #63: the step's own model slot decides the call. A step with nothing bound keeps the 4B
  // light channel (the default llm at its lowest tier); one that binds a model runs that model at
  // its own channel default unless the step also overrode the thinking tier or temperature; and one
  // that only overrides the strength — 「跟随默认」+「思考强度：高」 — keeps the default model but must
  // run it *at that strength*, not on the light channel, or the drawer's switch is dead data.
  // A legacy `config.model` is matched against the model centre by the resolver instead of being
  // handed to the gateway as a raw string, which is what made an old pin silently dead.
  let models: RuntimeStepModels | null;
  try {
    models = await stepModelsForContext(deps, step, context.runId);
  } catch (error) {
    return { status: 'failed', error: error instanceof Error ? error.message : String(error) };
  }
  await emitStepModelWarnings(context, models?.resolved);
  const frozen = models?.frozen ?? null;
  const frozenLlm = frozen?.llm;
  const llm: ResolvedLlmSlot | undefined =
    frozenLlm === undefined
      ? models?.resolved?.llm
      : {
          modelId: frozenLlm.snapshot.modelId,
          modelKey: frozenLlm.snapshot.modelKey,
          source: 'user_selected',
          ...(frozenLlm.snapshot.reasoningEffort === undefined
            ? {}
            : { reasoningEffort: frozenLlm.snapshot.reasoningEffort as NonNullable<ResolvedLlmSlot['reasoningEffort']> }),
          ...(typeof frozenLlm.snapshot.temperature === 'number'
            ? { temperature: frozenLlm.snapshot.temperature }
            : {}),
        };
  const override: ResolvedStepModels['llmOverride'] =
    frozenLlm === undefined ? models?.resolved?.llmOverride : undefined;
  // An empty `modelRef` with `profile: 'agent'` asks the gateway to resolve `default:llm` itself —
  // one resolution path, no extra catalogue read here. A frozen snapshot always names the model
  // id, so the gateway resolves exactly what was frozen instead of the current default.
  const usesAgentChannel =
    frozenLlm !== undefined
      ? frozen?.usesAgentChannel === true
      : llm !== undefined || override !== undefined;
  const reasoningEffort: ResolvedLlmSlot['reasoningEffort'] =
    frozenLlm !== undefined
      ? usesAgentChannel
        ? (frozenLlm.snapshot.reasoningEffort as ResolvedLlmSlot['reasoningEffort'])
        : undefined
      : llm === undefined
        ? override?.reasoningEffort
        : llm.reasoningEffort;
  const temperature =
    frozenLlm !== undefined
      ? usesAgentChannel && typeof frozenLlm.snapshot.temperature === 'number'
        ? frozenLlm.snapshot.temperature
        : undefined
      : llm === undefined
        ? override?.temperature
        : llm.temperature;
  const omitTemperature =
    frozenLlm !== undefined && usesAgentChannel && frozenLlm.snapshot.temperature === null;

  const startedAtMs = Date.now();
  let knownSecrets: string[] = [];
  try {
    const skillBody = await resolveSkillBody(deps, step);
    const built = await buildMessages(deps, context, skillBody);
    knownSecrets = built.knownSecrets;
    await emitInterpolationWarnings(context, built.warnings);
    const messages = built.messages;
    const result = await deps.llmGateway.invokeFastNode({
      actorId: deps.config.actorId,
      modelRef: llm?.modelId ?? '',
      // Issue #62/4B: a step with no binding and no strength override runs on the main agent's
      // default llm at its *lowest* reasoning tier. Issue #63: a bound — or strength-overridden —
      // step runs the agent channel instead, so the tier/temperature reaches the model.
      profile: usesAgentChannel ? 'agent' : 'light',
      ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
      ...(temperature === undefined ? {} : { temperature }),
      ...(omitTemperature ? { omitTemperature: true } : {}),
      ...(frozenLlm === undefined
        ? {}
        : {
            modelInfo: {
              stepId: step.id,
              stepLabel: step.label,
              slot: 'llm' as const,
              providerName: frozenLlm.snapshot.providerName,
              displayName: frozenLlm.snapshot.displayName,
              protocol: frozenLlm.snapshot.protocol,
            },
          }),
      messages:
        skillBody === null ? messages : [{ role: 'system', content: skillBody }, ...messages],
      budget: budgetFor(context),
      onDelta: async () => {},
    });

    const declared = context.outputArtifact.dataType.media;
    const output = classifyFastOutput(declared, result.outputText);
    // An empty body is not a successful step. The upstream can answer HTTP 200 and then
    // stream no deltas — a quota-shaped response, a filtered completion, a proxy that
    // swallows the body — and treating that as success writes a zero-byte artifact that
    // reads as the step's real output. Every downstream step then plans against an empty
    // note and fails somewhere unrelated, which is why the cause has to be named here.
    if (output.text.trim() === '') {
      return {
        status: 'failed',
        error: `model returned an empty response (${String(result.usage.completionTokens)} completion tokens); the step produced no content`,
      };
    }
    // Issue #33: scrub known secret values (and credential-shaped patterns) before the output
    // is persisted or read by a downstream step. The plaintext only ever lived in memory.
    const scrubbedText = scrubText(output.text, knownSecrets);
    return {
      status: 'succeeded',
      artifact: await persistArtifact(deps, context, { text: scrubbedText, media: output.media }),
      // The gateway reports tokens only, so the elapsed time is measured here. A step that
      // never gets a container would otherwise show no duration at all once the page is
      // refreshed, and the card's whole point is to still say how long it took.
      usage: { ...result.usage, durationMs: Date.now() - startedAtMs },
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { status: 'failed', error: scrubText(message, knownSecrets) };
  }
}

/**
 * Run one of the three deterministic data actions.
 *
 * The inputs are the upstream artifacts' *content*, which for a text-like artifact is the
 * stored body and for a binary one is its envelope. A binary input to a text transform is
 * a graph-authoring mistake the type layer already warned about, so it is reported rather
 * than stringified into nonsense.
 */
export async function executeBuiltinTransform(
  deps: Dependencies,
  context: NodeExecutionContext,
): Promise<NodeOutcome> {
  const step = context.planned.node;
  const spec = step.lightSpec;
  if (spec === undefined || spec.mode !== 'builtin_transform' || spec.transformOp === undefined) {
    return { status: 'failed', error: `light step ${step.id} declares no transform to run` };
  }

  let knownSecrets: string[] = [];
  try {
    const inputs: TransformInput[] = [];
    for (const [slot, artifacts] of context.planned.upstreamBySlot) {
      for (const artifact of artifacts) {
        inputs.push({ slot, value: await readArtifactValue(deps, artifact) });
      }
    }

    const normalized = normalizeBlackboard(context.blackboard);
    const config = { ...(spec.transformConfig ?? {}), ...context.planned.effectiveConfig };
    const configStrings = Object.values(config).filter(
      (value): value is string => typeof value === 'string' && value !== '',
    );
    // References may also live in the artifact body (e.g. a merged template); collect them
    // too so a `{{param:key}}`/`{{asset:name}}` inside the input resolves, not just in config.
    const inputStrings = inputs
      .map((input) =>
        typeof input.value === 'string' ? input.value : JSON.stringify(input.value),
      )
      .filter((value) => value !== '');
    const environment = await resolveStepEnvironment(deps, context, {
      normalized,
      // Only the step's own config/transformConfig may authorise decrypting a sensitive key,
      // never an untrusted upstream artifact body (Issue #33 P1-4).
      trustedTexts: configStrings,
    });
    await emitEnvironmentSources(context, environment);
    const resolved = await resolveExplicitParams(
      deps,
      context,
      normalized,
      [...configStrings, ...inputStrings],
      // Only the step's own config/transformConfig may authorise decrypting a sensitive key.
      configStrings,
    );
    const { values, warnings } = resolved;
    knownSecrets = [...resolved.knownSecrets, ...Object.values(environment.secrets)];
    const envValues = new Map<string, string>([
      ...Object.entries(environment.plain),
      ...Object.entries(environment.secrets),
    ]);
    const resolvedConfig: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(config)) {
      resolvedConfig[key] =
        typeof value === 'string' ? replaceEnvTokens(value, envValues) : value;
    }
    const assetByName = new Map(normalized.assets.map((asset) => [asset.name, asset]));
    const resolver: InterpolateResolver = {
      resolveParam: (key) => values.get(key),
      resolveAsset: (name) => {
        const asset = assetByName.get(name);
        return asset === undefined ? undefined : describeAsset(asset);
      },
    };

    const result = runBuiltinTransform(spec.transformOp, inputs, {
      config: resolvedConfig,
      blackboard: normalized.entries,
      sharedBlackboard: normalized,
      resolver,
    });
    if (result.warnings !== undefined) warnings.push(...result.warnings);
    await emitInterpolationWarnings(context, warnings);

    const raw = typeof result.value === 'string' ? result.value : JSON.stringify(result.value, null, 2);
    const text = scrubText(raw, knownSecrets);
    return {
      status: 'succeeded',
      artifact: await persistArtifact(deps, context, { text, media: result.media }),
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { status: 'failed', error: scrubText(message, knownSecrets) };
  }
}

/** Read an artifact's body as JSON when it is JSON, as text otherwise. */
async function readArtifactValue(
  deps: Dependencies,
  artifact: ArtifactEnvelope,
): Promise<unknown> {
  if (artifact.type === 'image' || artifact.type === 'video' || artifact.type === 'audio') {
    return {
      artifactId: artifact.artifactId,
      type: artifact.type,
      storageUri: artifact.storageUri,
      sizeBytes: artifact.sizeBytes,
      summary: artifact.summary,
    };
  }
  const bytes = await deps.storage.readObject(artifact.storageUri.slice('sl://local/'.length));
  const text = Buffer.from(bytes).toString('utf8');
  if (artifact.type === 'json') {
    try {
      return JSON.parse(text) as unknown;
    } catch {
      // A `json`-typed artifact whose body does not parse is still readable as text; the
      // transform will then treat it as a string, which is the honest interpretation.
      return text;
    }
  }
  return text;
}

/** The dispatch payload plus the WP3-only controlled secret channel (structural, no core change). */
type DispatchSkillJobParamsWithSecrets = Parameters<
  Dependencies['sandbox']['dispatchSkillJob']
>[0] & { secretParams?: Record<string, string> };

/** Whether a draft-private variant carries any companion script (Issue #42). */
function variantHasScripts(
  variant: NonNullable<StepNode['skillRef']>['variant'] | undefined,
): boolean {
  return variant?.scripts !== undefined && Object.keys(variant.scripts).length > 0;
}

/** The variant SKILL.md to dispatch, with `run_skill_script` auto-granted when scripts exist. */
function effectiveVariantSkillMarkdown(
  variant: NonNullable<NonNullable<StepNode['skillRef']>['variant']>,
): string {
  return ensureRunSkillScriptAllowed(variant.skillMarkdown, variantHasScripts(variant));
}

/**
 * Resolve the sensitive parameters an agentic step **explicitly references** into a plaintext
 * map for the controlled delivery channel (env / `input/secrets/`). Only referenced secret
 * keys are decrypted; an unreferenced secret is never touched, and none ever reaches the
 * prompt text or `blackboard.json`.
 */
async function resolveExplicitSecretDelivery(
  deps: Dependencies,
  normalized: BlackboardSnapshotV2,
  texts: readonly string[],
): Promise<Record<string, string>> {
  const referenced = new Set<string>();
  for (const text of texts) {
    for (const key of collectInterpolationReferences(text).params) referenced.add(key);
  }
  if (referenced.size === 0) return {};
  const secretKeys = secretParamKeys(normalized);
  const vault = secretVaultOf(deps);
  if (vault === undefined) return {};
  const delivery: Record<string, string> = {};
  for (const key of referenced) {
    if (!secretKeys.has(key)) continue;
    const ref = normalized.secretRefs[key];
    if (ref === undefined || ref.filled !== true) continue;
    const plaintext = await vault.get(deps.config.workspaceId, ref.vaultId).catch(() => null);
    if (plaintext === null || plaintext === '') continue;
    delivery[key] = plaintext;
  }
  return delivery;
}

/**
 * Start a sandbox job. Returns the job id so the caller can memoize it; the artifact itself
 * arrives later over the callback and is read back from `sandbox_results`.
 */
export async function startSandboxStep(
  deps: Dependencies,
  context: NodeExecutionContext,
): Promise<{ jobId: string; sandboxSessionId?: string }> {
  const step = context.planned.node;
  const attempt = context.attempt;

  // Issue #63: the step's own model slots travel inside the signed proxy-token claims, so the
  // sandbox container stays byte-for-byte unchanged and cannot choose — let alone forge — its
  // model. Issue #64: a frozen snapshot's model ids and thinking/temperature/protocol are the
  // authoritative claims; a frozen model that disappeared or was disabled throws explicitly.
  const stepModels = await stepModelsForContext(deps, step, context.runId);
  await emitStepModelWarnings(context, stepModels?.resolved);
  const frozen = stepModels?.frozen ?? null;
  const frozenLlm = frozen?.llm;
  const frozenImage = frozen?.image;
  const stepLlm: ResolvedLlmSlot | undefined =
    frozenLlm === undefined
      ? stepModels?.resolved?.llm
      : {
          modelId: frozenLlm.snapshot.modelId,
          modelKey: frozenLlm.snapshot.modelKey,
          source: 'user_selected',
          ...(frozenLlm.snapshot.reasoningEffort === undefined
            ? {}
            : { reasoningEffort: frozenLlm.snapshot.reasoningEffort as NonNullable<ResolvedLlmSlot['reasoningEffort']> }),
          ...(typeof frozenLlm.snapshot.temperature === 'number'
            ? { temperature: frozenLlm.snapshot.temperature }
            : {}),
        };
  const stepOverride: ResolvedStepModels['llmOverride'] =
    frozenLlm === undefined ? stepModels?.resolved?.llmOverride : undefined;
  const stepImage: ResolvedMediaSlot | undefined =
    frozenImage === undefined
      ? stepModels?.resolved?.image
      : {
          modelId: frozenImage.snapshot.modelId,
          modelKey: frozenImage.snapshot.modelKey,
          source: 'user_selected',
        };
  // The claims carry whichever of the two applies: a pinned model, or "default model at the step's
  // own strength". The gateway resolves `default:llm` for the latter — see `handleProxyRequest`.
  const claimReasoningEffort: ResolvedLlmSlot['reasoningEffort'] =
    frozenLlm !== undefined
      ? (frozenLlm.snapshot.reasoningEffort as ResolvedLlmSlot['reasoningEffort'])
      : stepLlm === undefined
        ? stepOverride?.reasoningEffort
        : stepLlm.reasoningEffort;
  const claimTemperature =
    frozenLlm !== undefined
      ? typeof frozenLlm.snapshot.temperature === 'number'
        ? frozenLlm.snapshot.temperature
        : undefined
      : stepLlm === undefined
        ? stepOverride?.temperature
        : stepLlm.temperature;
  const claimOmitTemperature =
    frozenLlm !== undefined && frozenLlm.snapshot.temperature === null;

  // Cap1 (Issue #25): the agent model's probed vision capability travels with the job so a
  // known text-only model's container skips image blocks from the very first turn. It is read
  // from the model catalogue's resolved default llm (Issue #62 P1-4) — the same source the
  // settings centre writes — so a save is live without a restart. Issue #63: when the step binds
  // its own model, *that* model's verdict is what the container must obey; sending the workspace
  // default's verdict made a vision-capable step skip screenshots. Issue #64: a frozen step uses
  // its frozen model's target verdict, never the now-changed workspace default.
  const agentTarget =
    frozenLlm !== undefined
      ? null
      : deps.catalog === undefined
        ? null
        : await deps.catalog.resolve('default:llm').catch(() => null);
  const stepLlmCapabilities =
    frozenLlm !== undefined
      ? frozenLlm.target?.capabilities
      : stepLlm === undefined
        ? undefined
        : stepModels?.index?.byId.get(stepLlm.modelId)?.capabilities;
  const supportsVision =
    stepLlmCapabilities?.vision ?? agentTarget?.capabilities.vision ?? 'unknown';

  const budget = budgetFor(context);

  const llmProxyToken = await deps.llmGateway.issueSandboxProxyToken({
    actorId: deps.config.actorId,
    runId: context.runId,
    nodeId: step.id,
    ...(context.itemKey === undefined || context.itemKey === ''
      ? {}
      : { itemKey: context.itemKey }),
    attempt,
    budget,
    ...(stepLlm === undefined ? {} : { modelId: stepLlm.modelId }),
    ...(claimReasoningEffort === undefined ? {} : { reasoningEffort: claimReasoningEffort }),
    ...(claimTemperature === undefined ? {} : { temperature: claimTemperature }),
    ...(claimOmitTemperature ? { omitTemperature: true } : {}),
    ...(stepImage === undefined ? {} : { imageModelId: stepImage.modelId }),
    ...(frozenLlm === undefined
      ? {}
      : {
          stepLabel: step.label,
          providerName: frozenLlm.snapshot.providerName,
          displayName: frozenLlm.snapshot.displayName,
          protocol: frozenLlm.snapshot.protocol,
        }),
    ...(frozenImage === undefined
      ? {}
      : {
          imageProviderName: frozenImage.snapshot.providerName,
          imageDisplayName: frozenImage.snapshot.displayName,
          imageProtocol: frozenImage.snapshot.protocol,
        }),
  });

  // A private variant has no directory on disk, so its body is materialised into the job's
  // skill folder by the adapter from this markdown rather than from `skills/<id>`.
  const variant = step.skillRef?.variant;

  // Issue #33: normalise the blackboard so the sandbox receives the V2 asset/param metadata,
  // and resolve the sensitive params the step explicitly references into a controlled
  // delivery map (env `SECRET_PARAM_<KEY>` + `input/secrets/<key>`). Nothing sensitive reaches
  // the prompt text or `blackboard.json`; only referenced keys are decrypted.
  const normalizedBlackboard = normalizeBlackboard(context.blackboard);
  const scanBody = await resolveSkillBody(deps, step).catch(() => null);
  const trustedTexts = [
    JSON.stringify(context.planned.effectiveConfig),
    variant?.skillMarkdown ?? '',
    scanBody ?? '',
  ];
  // Issue #47 §3: the single resolution point. Plain variables are open (2A); secrets are
  // decrypted only when explicitly referenced by `{{env:KEY}}` or bound via `envBindings`.
  const environment = await resolveStepEnvironment(deps, context, {
    normalized: normalizedBlackboard,
    trustedTexts,
  });
  await emitEnvironmentSources(context, environment);
  const paramSecretParams = await resolveExplicitSecretDelivery(
    deps,
    normalizedBlackboard,
    trustedTexts,
  );
  const secretParams: Record<string, string> = {
    ...paramSecretParams,
    ...environment.secrets,
  };
  // Issue #33 WP5 / Issue #47: register each plaintext delivered through the controlled channel
  // so every write/read boundary scrubs it. The plaintext is delivered to the container, never
  // written into the prompt or `blackboard.json`.
  for (const value of Object.values(secretParams)) registerRunSecret(context.runId, value);

  // Resolve the browser capability after environment resolution so a browser step's MCP
  // context carries the same plain variable manifest (Issue #47 2A). Issue #57 M3a: the egress
  // policy is frozen first and handed to the token, so the container a browser step gets is
  // the one its proxy rules describe.
  const proxyPolicy = await resolveProxyPolicy(deps, context);
  const browserMcp = await maybeIssueBrowserMcp(
    deps,
    context,
    supportsVision,
    environment.plain,
    proxyPolicy,
  );
  // Issue #93: a skill step that mounts MCP servers gets a job-scoped token for the constant
  // meta-tool gateway; every other step gets nothing and its container env stays unchanged.
  const mcpGatewayEnv = await maybeIssueMcpGateway(deps, context);

  // Claim the active-job row before the container can issue its first model/browser call
  // (Issue #30 rework P1-4): the gateways check `isJobActive` unconditionally, so waiting
  // until dispatch returns would race the first request into a spurious 401. The row is
  // re-keyed to the real job id below, or rolled back when dispatch fails.
  const itemPart =
    context.itemKey === undefined || context.itemKey === '' ? '' : `:${context.itemKey}`;
  const provisionalJobId = `pending:${context.runId}:${step.id}${itemPart}:${String(attempt)}`;
  if (context.itemKey === undefined || context.itemKey === '') {
    await deps.repository.recordActiveJob(context.runId, step.id, attempt, provisionalJobId);
  } else {
    await deps.repository.recordActiveJob(
      context.runId,
      step.id,
      attempt,
      provisionalJobId,
      context.itemKey,
    );
  }

  // A browser-capable skill gets a short-lived, job-scoped MCP token instead of any Cookie
  // or CDP endpoint. Non-browser steps get nothing and their container env is unchanged.
  const dispatchPayload: DispatchSkillJobParamsWithSecrets = {
    runId: context.runId,
    nodeId: step.id,
    attempt,
    ...(context.itemKey === undefined || context.itemKey === ''
      ? {}
      : { itemKey: context.itemKey }),
    // A draft variant lives under its base skill's id on disk (`plan.ts` resolves the same
    // way), so references/ must be looked up via baseSkillId when it differs.
    skillUri: `skill://${step.skillRef?.variant?.baseSkillId ?? step.skillRef?.skillId ?? step.id}`,
    ...(variant === undefined
      ? {}
      : {
          skillMarkdown: effectiveVariantSkillMarkdown(variant),
          ...(variantHasScripts(variant) ? { scripts: variant.scripts } : {}),
        }),
    // Keyed by the *input slot*: the workspace contract reads
    // `/workspace/input/upstream/<slot>/`, and keying by artifact id made every prefetch
    // land in a directory the Skill was told to read from but nothing wrote to.
    upstream: [...context.planned.upstreamBySlot].flatMap(([slot, artifacts]) =>
      artifacts.map((artifact) => ({ slot, artifact })),
    ),
    blackboardSnapshot: normalizedBlackboard,
    // The step's projected effective config (a single `objective`, plus any skill-specific
    // keys) must reach the sandbox so the Skill can read it without a second lookup.
    effectiveConfig: context.planned.effectiveConfig,
    budget,
    llmProxyToken,
    // The model's vision capability (Cap1), so `SECONDLOOP_SUPPORTS_VISION` is populated in
    // the container and a text-only model never wastes tokens on a screenshot it cannot read.
    supportsVision,
    // `controlBaseUrl`, not `publicBaseUrl`: the watcher POSTs this from *this* process, and
    // `host.docker.internal` is a container-only name. Using the sandbox-facing origin here
    // made every callback fail with ENOTFOUND, which is why a finished job left its node at
    // `running` until the node budget expired.
    callbackUrl: `${deps.config.controlBaseUrl}/api/internal/sandbox-callback`,
    // Derived, not random: a replayed dispatch of the same attempt must present the same
    // secret, or the callback from the first container would fail verification.
    callbackSecret:
      context.itemKey === undefined || context.itemKey === ''
        ? `${deps.config.signingSecret}:${context.runId}:${step.id}:${attempt}`
        : `${deps.config.signingSecret}:${context.runId}:${step.id}:${context.itemKey}:${attempt}`,
    lifecycleMode: 'ephemeral',
    // Carry the operator's correction notes onto the dispatch payload. The fast tier folds
    // them into its prompt; the sandbox tier receives them here so a "retry with a revision
    // note" on an agentic step is no longer silently dropped (P1-12).
    ...(context.revisionInstructions.length === 0
      ? {}
      : { revisionInstructions: context.revisionInstructions }),
    ...(browserMcp === undefined ? {} : browserMcp),
    ...(mcpGatewayEnv === undefined ? {} : mcpGatewayEnv),
    ...(Object.keys(secretParams).length === 0 ? {} : { secretParams }),
    ...(Object.keys(environment.plain).length === 0 ? {} : { plainEnv: environment.plain }),
  };

  const dispatched = await deps.sandbox
    .dispatchSkillJob(dispatchPayload)
    .catch(async (error: unknown) => {
      await (context.itemKey === undefined || context.itemKey === ''
        ? deps.repository.clearActiveJob?.(context.runId, step.id)
        : deps.repository.clearActiveJob?.(context.runId, step.id, context.itemKey)
      )?.catch(() => undefined);
      throw error;
    });

  if (context.itemKey === undefined || context.itemKey === '') {
    await deps.repository.recordActiveJob(context.runId, step.id, attempt, dispatched.jobId);
  } else {
    await deps.repository.recordActiveJob(
      context.runId,
      step.id,
      attempt,
      dispatched.jobId,
      context.itemKey,
    );
  }

  return {
    jobId: dispatched.jobId,
    ...(dispatched.sandboxSessionId === undefined
      ? {}
      : { sandboxSessionId: dispatched.sandboxSessionId }),
  };
}

function profileIsExpired(expiresAt: string | undefined, now: number): boolean {
  if (expiresAt === undefined || expiresAt === '') return false;
  const ms = Date.parse(expiresAt);
  return Number.isFinite(ms) && ms <= now;
}

/**
 * Resolve only an explicitly configured browserProfileKey.
 *
 * A step with no `browserProfileKey` must NOT pin an implicit `auto.<domain>` session into the
 * token: doing so binds the whole run to the target URL's site and makes a later cross-site
 * login overwrite the wrong site session. Implicit per-domain sessions are injected lazily by
 * the gateway/provider from the page actually being navigated to, using the current page's
 * registrable domain. An explicit binding is honoured only when the profile exists, is active
 * and has not expired; otherwise it is ignored (preflight only warns) so the run still starts
 * and the gateway can lazily inject the right site session at navigation time.
 */
export async function resolveExplicitBrowserProfileKey(
  deps: Dependencies,
  config: Record<string, unknown>,
): Promise<string | undefined> {
  const rawProfileKey = config['browserProfileKey'];
  const explicit =
    typeof rawProfileKey === 'string' && rawProfileKey.trim() !== ''
      ? rawProfileKey.trim()
      : undefined;
  if (explicit === undefined) return undefined;
  // Issue #57 R9 P2: `device.*` is not a workflow account. The graph-save gate rejects it, but
  // an already-stored hand-written/old draft can still reach here; abort loudly rather than
  // loading a proxy-managed device-trust state into an automation session.
  if (explicit.startsWith('device.')) {
    throw new Error(`设备信任态由网络代理与反爬分区管理，不能绑定到工作流步骤（${explicit}）`);
  }
  const store = deps.browserProfileStore;
  if (store === undefined) return undefined;
  const profile = await store
    .getProfile(deps.config.workspaceId, deps.config.actorId, explicit)
    .catch(() => null);
  if (profile === null) return undefined;
  if (profile.status !== 'active') return undefined;
  if (profileIsExpired(profile.expiresAt, Date.now())) return undefined;
  return explicit;
}

/**
 * Fallback lifetime of a browser MCP token, independent of any step wall-clock.
 *
 * The gateway also accepts an expired token while its job is still active (Issue #30), so
 * this constant is only the ceiling when no active job can be confirmed.
 */
export const DEFAULT_BROWSER_MCP_TOKEN_TTL_SEC = 3600;

function browserMcpTokenTtlSec(): number {
  return DEFAULT_BROWSER_MCP_TOKEN_TTL_SEC;
}

/**
 * Fallback lifetime of an MCP runtime gateway token (Issue #93). Like the browser gateway, the
 * token is also accepted while its job stays active, so this is only the ceiling when no active
 * job can be confirmed.
 */
export const DEFAULT_MCP_GATEWAY_TOKEN_TTL_SEC = 3600;

/**
 * Issue a job-scoped Browser MCP token when a step's skill declares the controlled browser
 * tools. Returns undefined for every non-browser step, so their container env stays identical.
 *
 * The token carries no Cookie, storage or CDP endpoint — only the semantic tool surface and
 * an optional explicitly-bound profileKey. There is no step-level domain allowlist
 * (Issue #30): `allowedDomains` is always `[]` (public-open, profile whitelist still applies).
 */
/**
 * The browser tools a step's skill declares, or `undefined` when the step cannot use the
 * browser at all (no skill, unreadable manifest).
 *
 * Shared by {@link resolveProxyPolicy} and {@link maybeIssueBrowserMcp} so "is this a browser
 * step?" has exactly one answer: the egress policy must not be resolved for a text-only step
 * (Issue #57 M3a), and the token must be issued on the same condition.
 */
async function stepBrowserTools(
  deps: Dependencies,
  context: NodeExecutionContext,
): Promise<readonly string[] | undefined> {
  const step = context.planned.node;
  const skillId = step.skillRef?.skillId;
  if (skillId === undefined) return undefined;

  // A draft-private variant carries its own SKILL.md, and its `allowedTools` is what the
  // harness will actually filter against. Reading only the public file made a variant that
  // added browser tools look like it never asked for them.
  const variant = step.skillRef?.variant;
  let allowedTools: readonly string[] | undefined;
  if (variant !== undefined) {
    try {
      allowedTools = parseSkillManifest(variant.skillMarkdown, `${skillId}/SKILL.md`).frontmatter
        .allowedTools;
    } catch {
      allowedTools = undefined;
    }
  }
  if (allowedTools === undefined) {
    const manifest = await loadSkillManifest(join(deps.config.skillsRoot, skillId)).catch(() => null);
    if (manifest === null) return undefined;
    allowedTools = manifest.frontmatter.allowedTools;
  }
  if (variantHasScripts(variant) && !allowedTools.includes(SKILL_EVOLVE_TOOL_NAME)) {
    return [...allowedTools, SKILL_EVOLVE_TOOL_NAME];
  }
  return allowedTools;
}

/**
 * Resolve the egress policy for one browser step (Issue #57 M3a, Spec §6).
 *
 * Runs between environment resolution and browser-token issuance, so the frozen route travels
 * with the token into `ensureSession` / `createSession`. Three properties matter:
 *
 * - a non-browser step returns `undefined` without touching the proxy store, mirroring
 *   `maybeIssueBrowserMcp`'s early return, so a text-only step's dispatch is unchanged;
 * - a snapshot exists as soon as *anything* can route through a proxy (a non-direct global
 *   default, or an enabled site rule that names a node/pool) — a single proxied site is enough,
 *   because Chromium's proxy is per session and the relay decides per hostname; with no proxy
 *   configured there is no snapshot at all, which is what keeps the container byte-identical;
 * - the two version stamps are what the audit / event payloads quote, so a run can be traced
 *   back to the settings snapshot it was planned against.
 */
export async function resolveProxyPolicy(
  deps: Dependencies,
  context: NodeExecutionContext,
): Promise<EgressPolicySnapshot | undefined> {
  const store = deps.proxy;
  if (store === undefined) return undefined;
  if (deps.browserGateway === undefined) return undefined;
  if (!skillDeclaresBrowserTools((await stepBrowserTools(deps, context)) ?? [])) return undefined;

  const workspaceId = deps.config.workspaceId;
  // Issue #57 R4 P1-8 (fail-closed): a failed settings/rules read must abort the step rather
  // than silently degrade to a direct route — that would leak the host's real egress IP for a
  // step the operator configured to leave through a proxy.
  let settings: Awaited<ReturnType<typeof store.getGlobalSettings>>;
  let rules: Awaited<ReturnType<typeof store.listRules>>;
  try {
    [settings, rules] = await Promise.all([
      store.getGlobalSettings(workspaceId),
      store.listRules(workspaceId),
    ]);
  } catch (error) {
    throw new Error(
      `读取代理与反爬配置失败，已按 fail-closed 中止本次运行：${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const defaultEgress = settings?.defaultEgress ?? { kind: 'direct' as const };
  const enabledRules = rules.filter((rule) => rule.enabled !== false);
  const relayed =
    defaultEgress.kind !== 'direct' ||
    enabledRules.some((rule) => rule.targetKind !== 'direct');
  // No proxy anywhere: no snapshot, so the token carries no egress and the container is exactly
  // the pre-Issue-57 container (zero regression, not "direct mode".)
  if (!relayed) return undefined;
  // Issue #57 R4 P0-5: an explicit account binding names the sticky subject, so a pool keeps
  // one exit node per account instead of collapsing every site in the workspace onto
  // `workspace:<id>`.
  const subjectKey = await resolveExplicitBrowserProfileKey(deps, context.planned.effectiveConfig);
  const relayPort = deps.config.egressRelayPort;
  const ruleSetVersion = createHash('sha256')
    .update(JSON.stringify(enabledRules))
    .digest('hex')
    .slice(0, 16);
  // Issue #57 R4 P1-8: `remoteDns` describes every routed target (workspace default plus the
  // enabled site rules, including pool members), not just the global default. Only when every
  // routed node resolves DNS remotely is the session labelled class R; any local-DNS or pool
  // member keeps the stricter class L tier.
  const remoteDns = await routedTargetsUseRemoteDns(
    store,
    workspaceId,
    defaultEgress,
    enabledRules,
  );

  return {
    mode: 'relay',
    relayPort,
    ruleSetVersion,
    settingsVersion: settings?.updatedAt ?? 'unset',
    kind: defaultEgress.kind,
    ...(defaultEgress.kind === 'direct' || defaultEgress.targetId === undefined
      ? {}
      : { targetId: defaultEgress.targetId }),
    ...(subjectKey === undefined ? {} : { subjectKey }),
    ...(remoteDns ? { remoteDns: true } : {}),
  };
}

/**
 * Whether every routed proxy target (global default + enabled site rules, expanding pools to
 * their member nodes / template gateway) is a remote-DNS node (`remote_dns = true`).
 *
 * Any DB read error propagates so the caller fails closed instead of downgrading the session
 * tier silently. A missing/disabled target, an empty pool or an empty routed set answers
 * `false` — the conservative class L classification.
 */
export async function routedTargetsUseRemoteDns(
  store: NonNullable<Dependencies['proxy']>,
  workspaceId: string,
  defaultEgress: ProxyEgressRef,
  enabledRules: readonly ProxyRuleView[],
): Promise<boolean> {
  const targets: Array<{ kind: string; targetId: string }> = [];
  const addTarget = (kind: string, targetId: string | null | undefined): void => {
    if (targetId === null || targetId === undefined || targetId === '') return;
    if (kind === 'node' || kind === 'pool') targets.push({ kind, targetId });
  };
  addTarget(defaultEgress.kind, defaultEgress.targetId);
  for (const rule of enabledRules) addTarget(rule.targetKind, rule.targetId);
  if (targets.length === 0) return false;

  for (const target of targets) {
    if (!(await resolveTargetRemoteDns(store, workspaceId, target.kind, target.targetId))) {
      return false;
    }
  }
  return true;
}

/**
 * Whether *this one* routed target (node / pool / direct) is a remote-DNS route.
 *
 * Shared by the session-wide all-AND check above and the per-rule annotation `deps.ts` puts on
 * the relay rules, so the relay can stamp `remoteDns`/`tier` from the route a CONNECT actually
 * hit instead of from the session-level summary (Issue #57 R6 follow-up).
 */
export async function resolveTargetRemoteDns(
  store: NonNullable<Dependencies['proxy']>,
  workspaceId: string,
  targetKind: string,
  targetId: string | null | undefined,
): Promise<boolean> {
  if (targetId === null || targetId === undefined || targetId === '') return false;
  if (targetKind === 'node') {
    const node = await store.getNode(workspaceId, targetId);
    return node !== null && node.enabled && node.remoteDns === true;
  }
  if (targetKind === 'pool') {
    const pool = await store.getPool(workspaceId, targetId);
    if (pool === null || !pool.enabled) return false;
    if (pool.mode === 'dynamic_template') {
      if (pool.templateNodeId === undefined || pool.templateNodeId === '') return false;
      const node = await store.getNode(workspaceId, pool.templateNodeId);
      return node !== null && node.enabled && node.remoteDns === true;
    }
    const enabledMembers: string[] = [];
    for (const member of pool.nodes) {
      const node = await store.getNode(workspaceId, member.nodeId);
      if (node !== null && node.enabled) enabledMembers.push(member.nodeId);
    }
    if (enabledMembers.length === 0) return false;
    for (const memberId of enabledMembers) {
      const node = await store.getNode(workspaceId, memberId);
      if (node === null || !node.remoteDns) return false;
    }
    return true;
  }
  return false;
}

async function maybeIssueBrowserMcp(
  deps: Dependencies,
  context: NodeExecutionContext,
  supportsVision: 'true' | 'false' | 'unknown',
  plainEnv: Readonly<Record<string, string>> = {},
  egress?: EgressPolicySnapshot,
): Promise<{ browserMcpUrl: string; browserMcpToken: string } | undefined> {
  const gateway = deps.browserGateway;
  if (gateway === undefined) return undefined;
  const step = context.planned.node;
  if (step.skillRef?.skillId === undefined) return undefined;

  const allowedTools = await stepBrowserTools(deps, context);
  if (allowedTools === undefined) return undefined;
  if (!skillDeclaresBrowserTools(allowedTools)) return undefined;

  const config = context.planned.effectiveConfig;
  const profileKey = await resolveExplicitBrowserProfileKey(deps, config);
  // Issue #57 M5 / M3 final wiring: the enabled site rules ride the token to the gateway.
  // `humanizePacing` is the workspace-wide global default (`settings.humanizeDefault`), while
  // `pacingDomains` turns pacing on for specific sites; the gateway ORs the two. `trustCookieDomainsByPattern`
  // is the rule pattern → associated-domain cookie allowlist, so the gateway can pick the list
  // matching the session's actual target domain. All three come from the server-side snapshot
  // only — a tool argument can never widen any of them.
  // Issue #57 R4 P1-8: a failed settings/rules read fails closed rather than silently running
  // the step without its site-scoped protections.
  let siteRules: ProxyRuleView[];
  let humanizeDefault = false;
  if (deps.proxy === undefined) {
    siteRules = [];
  } else {
    try {
      const settings = await deps.proxy.getGlobalSettings(deps.config.workspaceId);
      humanizeDefault = settings?.humanizeDefault === true;
      siteRules = (await deps.proxy.listRules(deps.config.workspaceId)).filter(
        (rule) => rule.enabled !== false,
      );
    } catch (error) {
      throw new Error(
        `读取站点代理规则或全局拟人化设置失败，已按 fail-closed 中止浏览器会话创建：${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }
  const pacingDomains = siteRules
    .filter((rule) => rule.humanizePacing === true)
    .map((rule) => rule.pattern);
  const trustCookieDomainsByPattern: Record<string, string[]> = {};
  for (const rule of siteRules) {
    if (!Array.isArray(rule.trustCookieDomains) || rule.trustCookieDomains.length === 0) continue;
    trustCookieDomainsByPattern[rule.pattern] = [...rule.trustCookieDomains];
  }
  const hasTrustCookieDomains = Object.keys(trustCookieDomainsByPattern).length > 0;

  const issued = gateway.issueToken({
    actorId: deps.config.actorId,
    workspaceId: deps.config.workspaceId,
    runId: context.runId,
    nodeId: step.id,
    // Per-item identity (Issue #52 stage B review P0-4): two items of one node would otherwise
    // share one browser session, container and page.
    ...(context.itemKey === undefined || context.itemKey === ''
      ? {}
      : { itemKey: context.itemKey }),
    attempt: context.attempt,
    ...(profileKey === undefined ? {} : { profileKey }),
    // Issue #30 (2A): no step-level domain allowlist; public-open, profile whitelist applies.
    allowedDomains: [],
    // Issue #26: the gateway gates SoM annotation / coordinate click on this per-step value.
    supportsVision,
    // Issue #57 M3a: the frozen egress policy rides the token so `ensureSession` creates the
    // session with the route this step was planned for.
    ...(egress === undefined ? {} : { egress }),
    // R3 P1-7: the workspace global default; site `pacingDomains` below are OR'd with it.
    humanizePacing: humanizeDefault,
    ...(pacingDomains.length === 0 ? {} : { pacingDomains }),
    ...(hasTrustCookieDomains ? { trustCookieDomainsByPattern } : {}),
    ttlSec: browserMcpTokenTtlSec(),
    // Issue #47 2A: the Browser Agent sees the same resolved plain variable list as the step.
    ...(Object.keys(plainEnv).length === 0 ? {} : { plainEnv }),
  });
  return {
    browserMcpUrl: `${deps.config.publicBaseUrl.replace(/\/+$/u, '')}/api/browser/mcp`,
    browserMcpToken: issued.token,
  };
}

/**
 * Issue a job-scoped MCP runtime gateway token when a `kind:'skill'` step mounts MCP servers
 * (Issue #93). Returns undefined for every other step, so a step without mounts dispatches a
 * byte-for-byte unchanged payload.
 *
 * The token fixes the step's frozen mount allowlist (`servers`), so the gateway fail-closes to
 * `claims.servers ∩ per-tool enabled ∩ server enabled ∩ allowedTools ∩ !forbidden`. It carries
 * only ids — never a credential; the control plane resolves credentials by server id.
 */
async function maybeIssueMcpGateway(
  deps: Dependencies,
  context: NodeExecutionContext,
): Promise<{ mcpGatewayUrl: string; mcpGatewayToken: string } | undefined> {
  const gateway = deps.mcpGateway;
  if (gateway === undefined) return undefined;
  const step = context.planned.node;
  if (step.kind !== 'skill') return undefined;
  const mounts = step.mcpServers;
  if (mounts === undefined || mounts.length === 0) return undefined;

  const issued = gateway.issueToken({
    version: 1,
    actorId: deps.config.actorId,
    workspaceId: deps.config.workspaceId,
    runId: context.runId,
    nodeId: step.id,
    attempt: context.attempt,
    ...(context.itemKey === undefined || context.itemKey === ''
      ? {}
      : { itemKey: context.itemKey }),
    servers: mounts.map((mount) => ({
      serverId: mount.serverId,
      ...(mount.allowedTools === undefined ? {} : { allowedTools: [...mount.allowedTools] }),
    })),
    expiresAtSec: Math.floor(Date.now() / 1000) + DEFAULT_MCP_GATEWAY_TOKEN_TTL_SEC,
  });
  return {
    mcpGatewayUrl: `${deps.config.publicBaseUrl.replace(/\/+$/u, '')}/api/mcp/gateway`,
    mcpGatewayToken: issued.token,
  };
}

/** Route a step to the path its form or declared tier selects. */
export async function executeStep(
  deps: Dependencies,
  context: NodeExecutionContext,
): Promise<NodeOutcome> {
  switch (stepPath(context.planned.node)) {
    case 'builtin_transform':
      return executeBuiltinTransform(deps, context);
    case 'fast':
      return executeFastStep(deps, context);
    case 'mcp':
      return executeMcpStep(deps, context);
    case 'agentic':
      // Dispatch is not the whole story: the caller owns the durable wait, so this path is
      // reached only by the run function, never by `executeStep`.
      return { status: 'failed', error: 'agentic steps are dispatched by the run function' };
  }
}

/** The artifact node a step fills. Every step has exactly one output edge. */
export function outputArtifactOf(step: StepNode, artifact: ArtifactNode): ArtifactNode {
  return artifact;
}
