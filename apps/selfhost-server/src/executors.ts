import { createHash } from 'node:crypto';
import { isIP } from 'node:net';
import { join } from 'node:path';
import {
  loadSkillManifest,
  parseSkillManifest,
  renderSystemMessage,
} from '@secondloop/skill-runner';
import type {
  ArtifactEnvelope,
  ArtifactNode,
  MediaKind,
  NodeBudget,
  StepNode,
} from '@secondloop/core';
import type { NodeExecutionContext, NodeOutcome } from '@secondloop/core';
import {
  DEFAULT_STEP_ACTIVE_WALLCLOCK_SEC,
  DEFAULT_STEP_MAX_TOTAL_TOKENS,
  isBlockedHostLikelyInternal,
  MEDIA_EXTENSIONS,
  MEDIA_MIME_TYPES,
  normalizeHostname,
  runBuiltinTransform,
  skillDeclaresBrowserTools,
  STEP_MAX_ACTIVE_WALLCLOCK_SEC_ENV,
  STEP_MAX_TOTAL_TOKENS_ENV,
} from '@secondloop/core';
import type { TransformInput } from '@secondloop/core';
import type { Dependencies } from './deps.js';

/**
 * The three execution paths a step can take.
 *
 * `fast` runs in-process against the model gateway: no container, no filesystem, no
 * callback. `builtin_transform` runs entirely in this process and is deterministic. Both
 * exist for steps whose whole job is one turn or one data reshape, where paying container
 * startup would dominate the runtime. `agentic` dispatches a sandbox job and waits for the
 * signed callback.
 */

// Image generation is the slowest step the golden flow runs: one call takes 30-90s in the
// common case and has been observed near 6 minutes when the provider queues it, on top of
// the turns that write the manifest. There is no fixed step count any more (Issue #23 WP1):
// a step is bounded by cumulative tokens and by the active wall-clock, which excludes time
// the operator spends on a login/approval pause.
export const DEFAULT_BUDGET: NodeBudget = {
  // Kept only for old graphs' validation; the execution layer ignores it.
  maxSteps: 15,
  maxTokens: 8192,
  maxTotalTokens: DEFAULT_STEP_MAX_TOTAL_TOKENS,
  timeoutSec: DEFAULT_STEP_ACTIVE_WALLCLOCK_SEC,
};

function positiveInt(raw: string | undefined): number | undefined {
  if (raw === undefined || raw.trim() === '') return undefined;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
}

/** Default cumulative token soft limit, overridable by env. */
export function resolveDefaultMaxTotalTokens(
  env: Record<string, string | undefined> = process.env,
): number {
  return positiveInt(env[STEP_MAX_TOTAL_TOKENS_ENV]) ?? DEFAULT_STEP_MAX_TOTAL_TOKENS;
}

/** Default active execution wall-clock seconds, overridable by env. */
export function resolveDefaultActiveWallclockSec(
  env: Record<string, string | undefined> = process.env,
): number {
  return positiveInt(env[STEP_MAX_ACTIVE_WALLCLOCK_SEC_ENV]) ?? DEFAULT_STEP_ACTIVE_WALLCLOCK_SEC;
}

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
 * The budget a step actually runs with.
 *
 * It fills the two WP1 defaults when an old graph omits them, and it deliberately does NOT
 * raise `maxSteps` for a browser step any more: there is no step ceiling to raise.
 */
function budgetFor(context: NodeExecutionContext): NodeBudget {
  const base = context.planned.node.budget ?? DEFAULT_BUDGET;
  return {
    maxSteps: base.maxSteps,
    maxTokens: base.maxTokens,
    maxTotalTokens: base.maxTotalTokens ?? resolveDefaultMaxTotalTokens(),
    timeoutSec: base.timeoutSec ?? resolveDefaultActiveWallclockSec(),
  };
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

/** Builds the message a fast step sends: blackboard, upstream summaries, steer. */
function buildMessages(context: NodeExecutionContext, skillBody: string | null): unknown[] {
  const step = context.planned.node;
  const lines: string[] = [`Step: ${step.id} (${step.label})`];
  if (skillBody === null) lines.unshift(`Skill: ${step.skillRef?.skillId ?? 'light'}`);

  const blackboardEntries = Object.entries(context.blackboard.entries);
  if (blackboardEntries.length > 0) {
    lines.push('Blackboard:');
    for (const [key, value] of blackboardEntries) {
      lines.push(`- ${key}: ${typeof value === 'string' ? value : JSON.stringify(value)}`);
    }
  }

  if (context.planned.upstreamArtifacts.length > 0) {
    lines.push('Upstream artifacts:');
    for (const artifact of context.planned.upstreamArtifacts) {
      lines.push(`- ${artifact.nodeId} (${artifact.type}): ${artifact.summary}`);
    }
  }

  const config = context.planned.effectiveConfig;
  for (const [key, value] of Object.entries(config)) {
    if (value === undefined) continue;
    lines.push(`${key}: ${typeof value === 'string' ? value : JSON.stringify(value)}`);
  }

  if (step.kind === 'light' && step.lightSpec?.prompt !== undefined) {
    lines.push(`Instruction: ${step.lightSpec.prompt}`);
  }

  if (context.revisionInstructions.length > 0) {
    lines.push('Operator corrections (apply all of them):');
    for (const steer of context.revisionInstructions) lines.push(`- ${steer}`);
  }

  return [{ role: 'user', content: lines.join('\n') }];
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
  try {
    const skillBody = await resolveSkillBody(deps, step);
    const messages = buildMessages(context, skillBody);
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
    return {
      status: 'succeeded',
      artifact: await persistArtifact(deps, context, output),
      // The gateway reports tokens only, so the elapsed time is measured here. A step that
      // never gets a container would otherwise show no duration at all once the page is
      // refreshed, and the card's whole point is to still say how long it took.
      usage: { ...result.usage, durationMs: Date.now() - startedAtMs },
    };
  } catch (error) {
    return { status: 'failed', error: error instanceof Error ? error.message : String(error) };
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

  try {
    const inputs: TransformInput[] = [];
    for (const [slot, artifacts] of context.planned.upstreamBySlot) {
      for (const artifact of artifacts) {
        inputs.push({ slot, value: await readArtifactValue(deps, artifact) });
      }
    }

    const result = runBuiltinTransform(spec.transformOp, inputs, {
      config: { ...(spec.transformConfig ?? {}), ...context.planned.effectiveConfig },
      blackboard: context.blackboard.entries,
    });

    const text = typeof result.value === 'string' ? result.value : JSON.stringify(result.value, null, 2);
    return {
      status: 'succeeded',
      artifact: await persistArtifact(deps, context, { text, media: result.media }),
    };
  } catch (error) {
    return { status: 'failed', error: error instanceof Error ? error.message : String(error) };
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

  // Resolve the browser capability first; the LLM proxy budget and the browser token both
  // derive from the same effective budget. There is no browser-specific step ceiling any
  // more (Issue #23 WP1).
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

  // A browser-capable skill gets a short-lived, job-scoped MCP token instead of any Cookie
  // or CDP endpoint. Non-browser steps get nothing and their container env is unchanged.
  const dispatched = await deps.sandbox.dispatchSkillJob({
    runId: context.runId,
    nodeId: step.id,
    attempt,
    skillUri: `skill://${step.skillRef?.skillId ?? step.id}`,
    ...(variant === undefined ? {} : { skillMarkdown: variant.skillMarkdown }),
    // Keyed by the *input slot*: the workspace contract reads
    // `/workspace/input/upstream/<slot>/`, and keying by artifact id made every prefetch
    // land in a directory the Skill was told to read from but nothing wrote to.
    upstream: [...context.planned.upstreamBySlot].flatMap(([slot, artifacts]) =>
      artifacts.map((artifact) => ({ slot, artifact })),
    ),
    blackboardSnapshot: context.blackboard,
    // The step's complete effective config (targetUrl / objective / maxPages / optional
    // scope) must reach the sandbox so the Skill can read it without a second lookup.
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
  });

  await deps.repository.recordActiveJob(context.runId, step.id, attempt, dispatched.jobId);

  return {
    jobId: dispatched.jobId,
    ...(dispatched.sandboxSessionId === undefined
      ? {}
      : { sandboxSessionId: dispatched.sandboxSessionId }),
  };
}

/**
 * The optional domain restriction a browser step explicitly asked for.
 *
 * Browser steps browse the public web freely by default; only an explicit `scope` or
 * `allowedDomains` in the step config narrows navigation. Missing `targetUrl` no longer
 * produces an empty allowlist that would deny everything — no explicit scope returns `[]`,
 * meaning "no extra restriction" (the provider still enforces protocol and hard-block rules).
 *
 * Explicit entries are normalised and validated the same way as before: a URL becomes its
 * host + apex + wildcard, a bare domain/wildcard stays as written, non-http protocols and
 * internal hosts (loopback / private / link-local / bare service names) are rejected.
 */
export function deriveAllowedDomainsFromConfig(config: Record<string, unknown>): string[] {
  const entries = [
    ...scopeEntries(config['scope']),
    ...scopeEntries(config['allowedDomains']),
  ];
  const domains = new Set<string>();
  for (const entry of entries) {
    if (typeof entry !== 'string') continue;
    for (const domain of normalizeExplicitDomain(entry)) domains.add(domain);
  }
  return [...domains];
}

function scopeEntries(value: unknown): unknown[] {
  if (value === undefined || value === null) return [];
  if (typeof value === 'string') {
    return value.split(',').map((part) => part.trim()).filter((part) => part !== '');
  }
  if (Array.isArray(value)) return value;
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const inner = record['allowedDomains'] ?? record['domains'] ?? record['hosts'];
    if (inner !== undefined) return scopeEntries(inner);
  }
  return [];
}

function normalizeExplicitDomain(raw: string): string[] {
  const value = raw.trim();
  if (value === '') return [];
  if (value.includes('://')) {
    let parsed: URL;
    try {
      parsed = new URL(value);
    } catch {
      return [];
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return [];
    const host = normalizeHostname(parsed.hostname);
    if (host === '' || isBlockedHostLikelyInternal(host)) return [];
    if (isIP(host) !== 0) return [host];
    if (!host.includes('.')) return [];
    const apex = host.startsWith('www.') ? host.slice('www.'.length) : host;
    return [...new Set([host, apex, `*.${apex}`])];
  }
  const normalized = normalizeHostname(value);
  if (normalized === '') return [];
  if (normalized.startsWith('*.')) {
    const suffix = normalized.slice(2);
    if (suffix === '' || !suffix.includes('.') || isBlockedHostLikelyInternal(suffix)) return [];
    return [normalized];
  }
  if (isBlockedHostLikelyInternal(normalized)) return [];
  if (isIP(normalized) !== 0) return [normalized];
  if (!normalized.includes('.')) return [];
  return [normalized];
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
 * How long a browser MCP token must stay valid for one step.
 *
 * The token is checked on every MCP request, and a human pause now stops the step's active
 * clock without stopping wall-clock time. A token minted for only `timeoutSec` would expire
 * while the operator is still typing a login, and the first tool call after resume would
 * be a 401. Add the human-wait window plus a small buffer so resume always has a live token.
 */
function browserMcpTokenTtlSec(deps: Dependencies, budget: NodeBudget): number {
  const configured = (deps.config as { browserHumanLoginWaitSec?: number }).browserHumanLoginWaitSec;
  const waitSec = typeof configured === 'number' && configured > 0 ? configured : 300;
  return budget.timeoutSec + waitSec + 60;
}

/**
 * Issue a job-scoped Browser MCP token when a step's skill declares the controlled browser
 * tools. Returns undefined for every non-browser step, so their container env stays identical.
 *
 * The token carries no Cookie, storage or CDP endpoint — only the semantic tool surface, an
 * optional explicitly-bound profileKey, and the step's explicit scope constraints.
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
  if (!skillDeclaresBrowserTools(allowedTools)) return undefined;

  const config = context.planned.effectiveConfig;
  const profileKey = await resolveExplicitBrowserProfileKey(deps, config);
  const allowedDomains = deriveAllowedDomainsFromConfig(config);

  const issued = gateway.issueToken({
    actorId: deps.config.actorId,
    workspaceId: deps.config.workspaceId,
    runId: context.runId,
    nodeId: step.id,
    attempt: context.attempt,
    ...(profileKey === undefined ? {} : { profileKey }),
    allowedDomains,
    // Issue #26: the gateway gates SoM annotation / coordinate click on this per-step value.
    supportsVision,
    // Cover the active wall-clock AND a human-wait window, or a pause that is exempt from
    // the step clock would still let the token expire and every tool after resume would 401.
    ttlSec: browserMcpTokenTtlSec(deps, budgetFor(context)),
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
