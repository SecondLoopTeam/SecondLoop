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
  InterpolateResolver,
  InterpolateWarning,
  MediaKind,
  NodeBudget,
  SecretVaultPort,
  SharedAssetMeta,
  StepNode,
} from '@secondloop/core';
import type { NodeExecutionContext, NodeOutcome } from '@secondloop/core';
import { registerRunSecret } from '@secondloop/adapters-selfhost';
import {
  MEDIA_EXTENSIONS,
  MEDIA_MIME_TYPES,
  SKILL_EVOLVE_TOOL_NAME,
  buildSharedContextForAgent,
  collectInterpolationReferences,
  interpolate,
  normalizeBlackboard,
  runBuiltinTransform,
  scrubKnownSecrets,
  scrubPatterns,
  secretParamKeys,
  skillDeclaresBrowserTools,
} from '@secondloop/core';
import type { TransformInput } from '@secondloop/core';
import type { Dependencies } from './deps.js';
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

// There is no step ceiling, cumulative token budget or active wall-clock any more (Issue
// #30). Only the single-request output cap remains; long steps end when the work finishes
// or the operator stops them.
export const DEFAULT_BUDGET: NodeBudget = {
  maxTokens: 8192,
};

export type StepPath = 'fast' | 'builtin_transform' | 'agentic';

/**
 * Which path a step runs on.
 *
 * Derived, never stored as a choice: a light step's form decides it, and a skill step's
 * declared `executionTier` does. The canvas shows the result read-only for the same reason.
 */
export function stepPath(step: StepNode): StepPath {
  if (step.kind === 'light') {
    return step.lightSpec?.mode === 'builtin_transform' ? 'builtin_transform' : 'fast';
  }
  return step.executionTier === 'fast' ? 'fast' : 'agentic';
}

/**
 * The budget a step actually runs with: only the single-request output cap.
 * Legacy `maxSteps` / `maxTotalTokens` / `timeoutSec` fields on old graphs are ignored.
 */
function budgetFor(context: NodeExecutionContext): NodeBudget {
  const base = context.planned.node.budget ?? DEFAULT_BUDGET;
  return { maxTokens: base.maxTokens };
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

/** Render one blackboard/param value as prompt text (strings stay raw, everything else JSON). */
function renderValue(value: unknown): string {
  return typeof value === 'string' ? value : JSON.stringify(value);
}

/** Text asset extensions inlinable into a fast-step prompt, and the size budgets (Issue #33). */
const SHARED_TEXT_EXTENSIONS = new Set(['.md', '.txt', '.json', '.csv']);
const SHARED_TEXT_MAX_FILE_BYTES = 64 * 1024;
const SHARED_TEXT_TOTAL_BUDGET_BYTES = 256 * 1024;

function assetExtension(asset: SharedAssetMeta): string {
  const name = asset.name.toLowerCase();
  const dot = name.lastIndexOf('.');
  return dot >= 0 ? name.slice(dot) : '';
}

/** A human description of a shared asset; never a fabricated local path in the fast tier. */
function describeAsset(asset: SharedAssetMeta): string {
  const meta: string[] = [];
  if (asset.mimeType !== undefined) meta.push(asset.mimeType);
  if (asset.sizeBytes !== undefined) meta.push(`${String(asset.sizeBytes)} bytes`);
  if (asset.purpose !== undefined) meta.push(`用途：${asset.purpose}`);
  const suffix = meta.length > 0 ? `（${meta.join('，')}）` : '';
  return `${asset.name}${suffix}`;
}

/**
 * Resolve the explicitly referenced shared parameters into a value map.
 *
 * A non-sensitive key reads straight from `entries`. A sensitive key is decrypted **only**
 * when the text actually names it (`{{param:key}}`), which is the "explicit reference" rule:
 * nothing secret is ever placed into a prompt merely because it exists. Decrypted values are
 * also returned in `knownSecrets` so the caller can scrub every output/error.
 */
async function resolveExplicitParams(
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
async function emitInterpolationWarnings(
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

  if (context.planned.upstreamArtifacts.length > 0) {
    lines.push('Upstream artifacts:');
    for (const artifact of context.planned.upstreamArtifacts) {
      lines.push(`- ${artifact.nodeId} (${artifact.type}): ${artifact.summary}`);
    }
  }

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
  const { values, knownSecrets, warnings } = await resolveExplicitParams(deps, context, normalized, [
    promptText,
    ...configStrings,
  ]);

  const assetByName = new Map(normalized.assets.map((asset) => [asset.name, asset]));
  const resolver: InterpolateResolver = {
    resolveParam: (key) => values.get(key),
    resolveAsset: (name) => {
      const asset = assetByName.get(name);
      return asset === undefined ? undefined : describeAsset(asset);
    },
  };
  const interpolateOne = (text: string): string => {
    if (text === '') return text;
    const result = interpolate(text, resolver);
    warnings.push(...result.warnings);
    return result.text;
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
async function persistArtifact(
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
    origin: 'run',
  };
}

export async function executeFastStep(
  deps: Dependencies,
  context: NodeExecutionContext,
): Promise<NodeOutcome> {
  const step = context.planned.node;
  const configured = context.planned.effectiveConfig['model'];
  // Empty unless the step pins one: the gateway resolves the role's configured model at
  // call time, and filling in the boot-time default here would silently override a model
  // the operator saved in the settings dialog.
  const modelRef = typeof configured === 'string' ? configured : '';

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
      modelRef,
      // A fast step is the workbench's own summarising turn, so it spends the operator's
      // fast-text role when they configured one. The model ref above still wins when the
      // step named a model explicitly.
      role: 'fast_text',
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
    const resolved = await resolveExplicitParams(
      deps,
      context,
      normalized,
      [...configStrings, ...inputStrings],
      // Only the step's own config/transformConfig may authorise decrypting a sensitive key.
      configStrings,
    );
    const { values, warnings } = resolved;
    knownSecrets = resolved.knownSecrets;
    const assetByName = new Map(normalized.assets.map((asset) => [asset.name, asset]));
    const resolver: InterpolateResolver = {
      resolveParam: (key) => values.get(key),
      resolveAsset: (name) => {
        const asset = assetByName.get(name);
        return asset === undefined ? undefined : describeAsset(asset);
      },
    };

    const result = runBuiltinTransform(spec.transformOp, inputs, {
      config,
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

  // Cap1 (Issue #25): the agent model's probed vision capability travels with the job so a
  // known text-only model's container skips image blocks from the very first turn. It is
  // resolved here (not at boot) for the same reason the model name is: a save is live.
  const agentCredential =
    deps.credentialResolver === undefined
      ? null
      : await deps.credentialResolver.resolve('agent').catch(() => null);
  const supportsVision = agentCredential?.supportsVision ?? 'unknown';

  // Resolve the browser capability first; there is no browser-specific step ceiling any
  // more (Issue #23 WP1, Issue #30).
  const browserMcp = await maybeIssueBrowserMcp(deps, context, supportsVision);
  const budget = budgetFor(context);

  const llmProxyToken = await deps.llmGateway.issueSandboxProxyToken({
    actorId: deps.config.actorId,
    runId: context.runId,
    nodeId: step.id,
    attempt,
    budget,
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
  const secretParams = await resolveExplicitSecretDelivery(deps, normalizedBlackboard, [
    JSON.stringify(context.planned.effectiveConfig),
    variant?.skillMarkdown ?? '',
    scanBody ?? '',
  ]);
  // Issue #33 WP5: register each plaintext delivered through the controlled channel so any
  // event/result the container reports that echoes it is scrubbed at the write boundary. The
  // plaintext is delivered to the container, not written into the prompt or `blackboard.json`.
  for (const value of Object.values(secretParams)) registerRunSecret(context.runId, value);

  // Claim the active-job row before the container can issue its first model/browser call
  // (Issue #30 rework P1-4): the gateways check `isJobActive` unconditionally, so waiting
  // until dispatch returns would race the first request into a spurious 401. The row is
  // re-keyed to the real job id below, or rolled back when dispatch fails.
  const provisionalJobId = `pending:${context.runId}:${step.id}:${String(attempt)}`;
  await deps.repository.recordActiveJob(context.runId, step.id, attempt, provisionalJobId);

  // A browser-capable skill gets a short-lived, job-scoped MCP token instead of any Cookie
  // or CDP endpoint. Non-browser steps get nothing and their container env is unchanged.
  const dispatchPayload: DispatchSkillJobParamsWithSecrets = {
    runId: context.runId,
    nodeId: step.id,
    attempt,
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
    callbackSecret: `${deps.config.signingSecret}:${context.runId}:${step.id}:${attempt}`,
    lifecycleMode: 'ephemeral',
    // Carry the operator's correction notes onto the dispatch payload. The fast tier folds
    // them into its prompt; the sandbox tier receives them here so a "retry with a revision
    // note" on an agentic step is no longer silently dropped (P1-12).
    ...(context.revisionInstructions.length === 0
      ? {}
      : { revisionInstructions: context.revisionInstructions }),
    ...(browserMcp === undefined ? {} : browserMcp),
    ...(Object.keys(secretParams).length === 0 ? {} : { secretParams }),
  };

  const dispatched = await deps.sandbox
    .dispatchSkillJob(dispatchPayload)
    .catch(async (error: unknown) => {
      await deps.repository.clearActiveJob?.(context.runId, step.id).catch(() => undefined);
      throw error;
    });

  await deps.repository.recordActiveJob(context.runId, step.id, attempt, dispatched.jobId);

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
async function resolveExplicitBrowserProfileKey(
  deps: Dependencies,
  config: Record<string, unknown>,
): Promise<string | undefined> {
  const rawProfileKey = config['browserProfileKey'];
  const explicit =
    typeof rawProfileKey === 'string' && rawProfileKey.trim() !== ''
      ? rawProfileKey.trim()
      : undefined;
  if (explicit === undefined) return undefined;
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
 * Issue a job-scoped Browser MCP token when a step's skill declares the controlled browser
 * tools. Returns undefined for every non-browser step, so their container env stays identical.
 *
 * The token carries no Cookie, storage or CDP endpoint — only the semantic tool surface and
 * an optional explicitly-bound profileKey. There is no step-level domain allowlist
 * (Issue #30): `allowedDomains` is always `[]` (public-open, profile whitelist still applies).
 */
async function maybeIssueBrowserMcp(
  deps: Dependencies,
  context: NodeExecutionContext,
  supportsVision: 'true' | 'false' | 'unknown',
): Promise<{ browserMcpUrl: string; browserMcpToken: string } | undefined> {
  const gateway = deps.browserGateway;
  if (gateway === undefined) return undefined;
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
    allowedTools = [...allowedTools, SKILL_EVOLVE_TOOL_NAME];
  }
  if (!skillDeclaresBrowserTools(allowedTools)) return undefined;

  const config = context.planned.effectiveConfig;
  const profileKey = await resolveExplicitBrowserProfileKey(deps, config);

  const issued = gateway.issueToken({
    actorId: deps.config.actorId,
    workspaceId: deps.config.workspaceId,
    runId: context.runId,
    nodeId: step.id,
    attempt: context.attempt,
    ...(profileKey === undefined ? {} : { profileKey }),
    // Issue #30 (2A): no step-level domain allowlist; public-open, profile whitelist applies.
    allowedDomains: [],
    // Issue #26: the gateway gates SoM annotation / coordinate click on this per-step value.
    supportsVision,
    ttlSec: browserMcpTokenTtlSec(),
  });
  return {
    browserMcpUrl: `${deps.config.publicBaseUrl.replace(/\/+$/u, '')}/api/browser/mcp`,
    browserMcpToken: issued.token,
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
