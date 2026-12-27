import { createHash } from 'node:crypto';
import type {
  AgentMutateResponse,
  AgentScope,
  ArtifactNode,
  BlackboardSnapshot,
  BrowserAccountEnvironment,
  BrowserProfileSummary,
  BuildDraftSnapshot,
  EnvironmentVariableMeta,
  BuildPhase,
  DataTypeSpec,
  DescribeDefaults,
  GraphIR,
  GraphMutation,
  LightTransformOp,
  MediaKind,
  ModelDescriptor,
  ModelKind,
  ModelView,
  ScriptsPatch,
  SkillSummary,
  StepModelBinding,
  StepModelIndex,
  StepModelIndexEntry,
  StepModelPatchErrorCode,
  StepModelSlot,
  StepModelSource,
  StepNode,
  UsageReport,
  VisionState,
} from '@secondloop/core';
import {
  allowsMetaSkill,
  collectDataDownstream,
  applyMutations,
  applyMutationsLenient,
  artifactNodes,
  assertNoRemoveReaddSameNode,
  buildSharedContextForAgent,
  consumersOf,
  describeModelCatalog,
  dropArtifactOnlyMutationsOnSteps,
  enforceStepProvenance,
  isArtifactNode,
  isStepNode,
  maskSensitive,
  normalizeBlackboard,
  producerOf,
  ProvenanceError,
  secretParamKeys,
  scrubPatterns,
  skillDeclaresBrowserTools,
  skillRole,
  stepNodes,
  STEP_MODEL_SLOTS,
  STEP_MODEL_SLOT_KIND,
  STEP_MODEL_SLOT_LABEL,
  validateGraph,
  validateTypes,
  MutationError,
} from '@secondloop/core';
import type { ApplyMutationsOptions, ProvenanceSkill } from '@secondloop/core';
import type { ServerConfig } from './config.js';
import { listProvenanceSkills, provenanceSkillsFromSummaries } from './skills.js';
import { SKILL_AUTHORING_RULES } from './skill-authoring.js';
import { SKILL_CREATOR_METHODOLOGY } from './skill-creator-rules.js';
import {
  describeMcpDirectoryForAgent,
  describeStepMcpMounts,
  findForbiddenAgentPayload,
  GRAPH_MUTATION_HARD_RULES,
  graphMutationShapesForScope,
  ITEM_EXECUTION_GUIDANCE,
  MCP_STEP_SELECTION_GUIDANCE,
  NODE_SCOPED_MUTATION_KINDS,
  SUBTREE_MUTATION_KINDS,
  SUBTREE_LINKAGE_RULES,
  SET_BLACKBOARD_USAGE,
  OBJECTIVE_FIDELITY_RULES,
  STEP_PROVENANCE_RULES,
  renderGraphMutationExample,
  validateEnvBindingKinds,
  validateProposalAccountBindings,
  validateSetBlackboardShape,
} from './graph-mutation-contract.js';
import type { McpDirectoryServer } from './graph-mutation-contract.js';
import type { LlmGatewayPort } from '@secondloop/core';

/**
 * The workbench's built-in agent.
 *
 * It is a *proposer*, not an editor: every response is a list of mutations the client
 * previews and then posts to `/mutations`. That separation is what makes an instruction
 * reviewable, cancellable, and undoable — an agent that wrote the graph directly would
 * have no moment at which the operator could say no.
 *
 * It never edits a neighbouring node's definition. Changing a downstream step's type to
 * match a changed upstream artifact is exactly the "silent cascade" the plan forbids, so
 * the agent reports a conflict and offers the operator the three explicit repairs instead.
 */

export interface ProposeParams {
  llmGateway: LlmGatewayPort;
  config: ServerConfig;
  graph: GraphIR;
  blackboard: BlackboardSnapshot;
  skills: readonly SkillSummary[];
  /** Provenance view of the palette (role + SKILL.md text); loaded from `config.skillsRoot` if omitted. */
  provenanceSkills?: readonly ProvenanceSkill[];
  scope: AgentScope;
  instruction: string;
  /**
   * The operator's real website-account connections, so the model can bind a browser step to
   * one instead of inventing a key. Absent in callers that build no browser context.
   */
  browserProfiles?: readonly BrowserProfileSummary[];
  /** Redacted global environment-variable metadata (Issue #47); never carries secret values. */
  environment?: readonly EnvironmentVariableSummary[];
  /** Redacted named browser-account metadata (Issue #47 3A); never carries login state. */
  accounts?: readonly BrowserAccountSummary[];
  /**
   * The model centre view (Issue #63): the allow-list the prompt renders and the index the
   * mutation layer validates `models` patches against. Absent on hand-built test deps.
   */
  modelContext?: AgentModelContext;
  /** Issue #89: the compact enabled-MCP server directory injected into the prompt. */
  mcpServers?: readonly McpDirectoryServer[];
  /** Issue #89: the MCP tool the edited step already binds, with its full schema. */
  mcpBoundTool?: AgentMcpBoundTool;
  /** Request cancellation boundary (client disconnect / operator stop), threaded upstream. */
  signal?: AbortSignal;
}

/** A stable, short hash of a mutation batch, for A<->B oscillation detection. */
function hashMutations(mutations: readonly GraphMutation[]): string {
  return createHash('sha256').update(JSON.stringify(mutations)).digest('hex').slice(0, 32);
}

/**
 * The pure "how do I describe the prompt to the model" input, split out from
 * {@link ProposeParams} so both the one-shot proposer and the pausable build agent share it.
 */
export interface PromptInput {
  graph: GraphIR;
  blackboard: BlackboardSnapshot;
  skills: readonly SkillSummary[];
  /** Role + full SKILL.md text for the deterministic provenance gate. */
  provenanceSkills: readonly ProvenanceSkill[];
  /** True only when the instruction explicitly asks for skill-package authoring. */
  allowMeta: boolean;
  scope: AgentScope;
  instruction: string;
  browserProfiles?: readonly BrowserProfileSummary[];
  environment?: readonly EnvironmentVariableSummary[];
  accounts?: readonly BrowserAccountSummary[];
  /** The model centre view (Issue #63): the prompt list and the mutation-layer index. */
  models?: readonly ModelDescriptor[];
  /** Issue #89: the compact enabled-MCP server directory (name/purpose/status/tool count only). */
  mcpServers?: readonly McpDirectoryServer[];
  /** Issue #89: the MCP tool the edited/target step already binds, with its full schema. */
  mcpBoundTool?: AgentMcpBoundTool;
  /** A scrubbed summary of the last valid draft, so a `continue` can repair the actual graph. */
  previousDraftSummary?: string;
  /** Issue #95: the failure-diagnosis evidence section (see {@link RunBuildAgentParams.diagnosisContext}). */
  diagnosisContext?: string;
}

/**
 * The MCP tool a single-step edit is tuning (Issue #89). The full `inputSchema` is injected so a
 * natural-language tweak can rename / retarget arguments or switch tools without guessing the
 * parameter shape. Never carries a credential, URL or command.
 */
export interface AgentMcpBoundTool {
  serverId: string;
  serverName?: string;
  toolName: string;
  inputSchema: Record<string, unknown>;
}

/** One repair round's outcome, handed to the build orchestrator for persistence. */
export interface BuildRoundOutcome {
  /** One-based attempt index (Protocol #1: all build events use 1-based rounds). */
  round: number;
  ok: boolean;
  validatorReason?: string;
  mutationHash?: string;
  lastValidDraft?: BuildDraftSnapshot;
  /** Raw model reply prefix; the orchestrator scrubs it before it is stored. */
  excerpt: string;
  usage: UsageReport;
}

/** Parameters for one run of the pausable build agent (Issue #35 WP-B). */
export interface RunBuildAgentParams {
  llmGateway: LlmGatewayPort;
  config: ServerConfig;
  /** The base graph each round's complete-replacement mutations are applied onto. */
  graph: GraphIR;
  blackboard: BlackboardSnapshot;
  skills: readonly SkillSummary[];
  /** Provenance view of the palette (role + SKILL.md text); falls back to roles from `skills`. */
  provenanceSkills?: readonly ProvenanceSkill[];
  instruction: string;
  scope?: AgentScope;
  /**
   * Force the meta-skill gate instead of deriving it from the instruction (Issue #82 P1-5).
   * The single-step runner passes `false` so its proposer enforces exactly what the apply path
   * (`mutateDraft`, hard-coded `allowMeta: false`) enforces — otherwise an instruction that
   * merely mentions authoring a skill could propose a batch the preview then rejects.
   */
  allowMeta?: boolean;
  browserProfiles?: readonly BrowserProfileSummary[];
  environment?: readonly EnvironmentVariableSummary[];
  accounts?: readonly BrowserAccountSummary[];
  /**
   * The model centre view (Issue #63): the allow-list the prompt renders and the index the
   * mutation layer validates `models` patches against. Absent on hand-built test deps.
   */
  modelContext?: AgentModelContext;
  /** Issue #89: the compact enabled-MCP server directory injected into the prompt. */
  mcpServers?: readonly McpDirectoryServer[];
  /** Issue #89: the MCP tool the edited step already binds, with its full schema. */
  mcpBoundTool?: AgentMcpBoundTool;
  /** Caller-owned cancellation threaded all the way to the upstream fetch. */
  signal?: AbortSignal;
  /** Continue: keep round numbering (1-based) and seed the first repair hint from the last pause. */
  initialRound?: number;
  initialRepair?: string;
  /** A scrubbed summary of the last valid draft, injected into a `continue` prompt. */
  previousDraftSummary?: string;
  /**
   * Issue #95: the scrubbed failure-diagnosis evidence (error/logs/insights/port contracts/current
   * SKILL.md+scripts + triage root cause + chosen direction). Injected as a dedicated prompt
   * section so the repair agent fixes the real failure. Never carries credentials or binaries.
   */
  diagnosisContext?: string;
  onStage?: (
    phase: BuildPhase,
    status: 'started' | 'done' | 'error',
    detail?: string,
    durationMs?: number,
  ) => Promise<void> | void;
  /** Real reasoning/thinking deltas (only when the model streams them). */
  onReasoning?: (text: string) => Promise<void> | void;
  /** Content delta length (real received-character activity, no fabricated progress). */
  onDelta?: (chars: number) => Promise<void> | void;
  /** Emitted before each round's model call (Protocol #1: `round_started` precedes the invoke). */
  onRoundStarted?: (round: number) => Promise<void> | void;
  /** A parsed draft batch, emitted before it is validated. `scriptsPatches` is Issue #83 2A. */
  onDraft?: (
    mutations: GraphMutation[],
    round: number,
    scriptsPatches: ScriptsPatch[],
  ) => Promise<void> | void;
  /** The validation verdict for one round. */
  onValidation?: (
    round: number,
    ok: boolean,
    conflicts: string[],
    reason?: string,
  ) => Promise<void> | void;
  /** A failed round's human-readable repair reason (emitted for every failed round, Protocol #2). */
  onRepairRound?: (round: number, reason: string) => Promise<void> | void;
  /**
   * A model slot write the agent may not make was dropped (Issue #63). Each notice is already
   * operator-facing Chinese, so the caller only has to put it on its own visible channel.
   */
  onModelNotice?: (notice: string, round: number) => Promise<void> | void;
  /** End-of-round summary for persistence (draft snapshot + audit log). */
  onRoundResult?: (outcome: BuildRoundOutcome) => Promise<void> | void;
}

/** The terminal outcome of {@link runBuildAgent}. */
export interface RunBuildAgentResult {
  status: 'completed' | 'paused_duplicate' | 'paused_max_rounds' | 'failed';
  finalMutations?: GraphMutation[];
  /** Issue #83 2A: filename-scoped script patches accompanying `finalMutations`. */
  scriptsPatches?: ScriptsPatch[];
  failureReason?: string;
  /**
   * Which `failed` shape this is: an empty upstream reply / a reply truncated by the
   * provider's output limit / malformed JSON / a valid-but-empty batch. The one-shot wrapper
   * maps each to its established surface.
   */
  failureKind?: 'empty_output' | 'truncated' | 'malformed_json' | 'no_mutations' | 'blackboard';
  /** Last parsed summary, so callers can echo it. */
  summary?: string;
  /** Number of rounds actually attempted (1 for a first-round pass). */
  rounds: number;
}

/**
 * The workbench's built-in agent, as a pausable step function.
 *
 * The loop exits when the proposal passes validation (`completed`), when the next round would
 * repeat an earlier failure/mutation set (`paused_duplicate`), or when the upstream reply is
 * unusable (empty/truncated/malformed/no mutations). There is no fixed round cap: the model
 * keeps repairing until it converges, repeats itself, or fails at the reply level. Every
 * callback is awaited so the caller can persist/publish before the next delta arrives.
 */
export async function runBuildAgent(params: RunBuildAgentParams): Promise<RunBuildAgentResult> {
  const scope = params.scope ?? { kind: 'graph' };
  const provenanceSkills =
    params.provenanceSkills ?? provenanceSkillsFromSummaries(params.skills);
  const allowMeta = params.allowMeta ?? allowsMetaSkill(params.instruction);
  const input: PromptInput = {
    graph: params.graph,
    blackboard: params.blackboard,
    skills: params.skills,
    provenanceSkills,
    allowMeta,
    scope,
    instruction: params.instruction,
    ...(params.browserProfiles === undefined ? {} : { browserProfiles: params.browserProfiles }),
    ...(params.environment === undefined ? {} : { environment: params.environment }),
    ...(params.accounts === undefined ? {} : { accounts: params.accounts }),
    ...(params.modelContext === undefined ? {} : { models: params.modelContext.descriptors }),
    ...(params.mcpServers === undefined ? {} : { mcpServers: params.mcpServers }),
    ...(params.mcpBoundTool === undefined ? {} : { mcpBoundTool: params.mcpBoundTool }),
    ...(params.previousDraftSummary === undefined
      ? {}
      : { previousDraftSummary: params.previousDraftSummary }),
    ...(params.diagnosisContext === undefined
      ? {}
      : { diagnosisContext: params.diagnosisContext }),
  };
  const modelIndex = params.modelContext?.index;
  const context = describeScope({ graph: params.graph, scope });
  const secretKeys = secretParamKeys(normalizeBlackboard(params.blackboard));

  let repair = params.initialRepair;
  // Protocol #1: rounds are 1-based. `initialRound` (continue) is the next 1-based round.
  let round = params.initialRound ?? 1;

  // Historical (not merely adjacent) repeat detection: any earlier identical failure reason or
  // mutation set means the model is oscillating, so a pause spares a pointless extra round.
  const seenFailures = new Set<string>();
  const seenMutationHashes = new Set<string>();

  // The safe base blackboard for every round's draft snapshot (secret values already masked).
  const baseDraftBlackboard = maskSensitive(normalizeBlackboard(params.blackboard));

  await params.onStage?.('drafting', 'started', `开始起草（第 ${round} 轮）`);

  for (;;) {
    // Emit `round_started` BEFORE the round's model call (Protocol #1), so the UI can open the
    // round while the model is still thinking.
    await params.onRoundStarted?.(round);

    const prompt = buildPrompt(input, context, repair);
    const reply = await params.llmGateway.invokeFastNode({
      actorId: params.config.actorId,
      modelRef: '',
      messages: [{ role: 'user', content: prompt }],
      // No artificial output cap: the model/harness decides how many tokens reasoning and
      // the final JSON need. The gateway omits `max_tokens` for an empty budget.
      budget: {},
      onDelta: async (delta) => {
        await params.onDelta?.(delta.length);
      },
      ...(params.onReasoning === undefined
        ? {}
        : { onReasoning: async (delta: string) => {
            await params.onReasoning?.(delta);
          } }),
      ...(params.signal === undefined ? {} : { signal: params.signal }),
    });

    const usage: UsageReport = reply.usage ?? {
      promptTokens: 0,
      completionTokens: 0,
      sandboxSeconds: 0,
      modelCalls: 1,
    };
    const recordEarlyFailure = async (reason: string): Promise<void> => {
      await params.onRoundResult?.({
        round,
        ok: false,
        validatorReason: reason,
        excerpt: reply.outputText.slice(0, 2000),
        usage,
      });
    };
    const truncated = reply.finishReason === 'length';

    // An upstream that streams nothing is a failure, not a repairable proposal.
    if (reply.outputText.trim() === '') {
      const failureKind = truncated ? 'truncated' : 'empty_output';
      const failureReason = truncated
        ? '模型输出达到上游长度上限被截断，请重试。'
        : '模型没有返回任何内容，请重试或换一个模型。';
      await recordEarlyFailure(failureReason);
      return {
        status: 'failed',
        failureKind,
        failureReason,
        rounds: round,
      };
    }

    const parsed = parseAgentReply(reply.outputText);
    if (parsed.error !== undefined) {
      const failureKind = truncated ? 'truncated' : 'malformed_json';
      const failureReason = truncated
        ? '模型输出达到上游长度上限被截断，工作流 JSON 不完整，请重试。'
        : '模型返回的工作流 JSON 不完整或格式错误，请重试。';
      await recordEarlyFailure(failureReason);
      return {
        status: 'failed',
        failureKind,
        failureReason,
        summary: parsed.summary,
        rounds: round,
      };
    }
    // Issue #83 1B: a subtree linkage proposal may only update existing nodes in its own
    // subtree, in place. A forbidden structural verb, an out-of-subtree target or an
    // out-of-subtree `scriptsPatches` entry must NOT be silently dropped and then let a
    // half-applied batch through; it becomes this round's validation failure and repair
    // reason. Computed from the raw reply, before `sanitizeMutations` filters those away.
    const subtreeScopeViolation = detectSubtreeScopeViolation(parsed.mutations, scope, {
      graph: params.graph,
      ...(parsed.scriptsPatches === undefined ? {} : { rawScriptsPatches: parsed.scriptsPatches }),
    });
    const sanitizedMutations = sanitizeMutations(parsed.mutations, params.graph, scope, secretKeys);
    let sanitizedScriptsPatches = sanitizeScriptsPatches(parsed.scriptsPatches, params.graph, scope);
    let sanitized = sanitizedMutations;
    if (scope.kind === 'subtree') {
      // Issue #83 2A: whole-map `scripts` writes are folded into filename patches, so a file the
      // model did not name is preserved instead of silently deleted.
      const folded = foldExplicitScriptsIntoPatches(
        params.graph,
        sanitized,
        sanitizedScriptsPatches,
      );
      sanitized = folded.mutations;
      sanitizedScriptsPatches = folded.patches;
    }
    if (sanitized.length === 0 && sanitizedScriptsPatches.length === 0 && subtreeScopeViolation === null) {
      // Valid JSON but nothing usable survived: the model answered "no change" or used shapes
      // the mutation layer drops. Not repairable — report it so the caller keeps its 400.
      const failureReason = '模型没有生成有效工作流，请重试或换一个模型。';
      await recordEarlyFailure(failureReason);
      return {
        status: 'failed',
        failureKind: 'no_mutations',
        failureReason,
        summary: parsed.summary,
        rounds: round,
      };
    }

    // Issue #51: deterministic step-provenance gate. Runs after sanitising and before
    // `checkProposal`; a base step without a variant is forked in the same batch (zero extra
    // model round-trips), while an unknown/meta skill becomes a repairable Chinese reason.
    // Issue #82 P1-5: the proposer must make the SAME decision the apply path does. Drop the
    // artifact-only verbs that strict `applyMutations` rejects but the lenient `checkProposal`
    // would have skipped, and refuse a delete+recreate of the same node (the #63 model-slot
    // bypass). Both are done before anything is published so a later apply cannot disagree.
    let mutations = dropArtifactOnlyMutationsOnSteps(params.graph, sanitized);
    let provenanceError: string | null = subtreeScopeViolation;
    try {
      assertNoRemoveReaddSameNode(mutations);
    } catch (error) {
      if (error instanceof Error) provenanceError = error.message;
      else throw error;
    }
    if (provenanceError === null) {
      try {
        mutations = enforceStepProvenance(mutations, {
          skills: provenanceSkills,
          allowMeta,
          graph: params.graph,
        }).mutations;
      } catch (error) {
        if (error instanceof ProvenanceError) provenanceError = error.message;
        else throw error;
      }
    }

    // Tester P2-1: a provenance-rejected round must not publish `draft_ready` or persist a
    // `last_valid_draft` — the un-gated mutations (unknown/meta skill, mismatched variant)
    // would otherwise reach the canvas as if they were a usable draft.
    //
    // Issue #63: the model-slot pass runs *before* the draft is published, so the preview the
    // canvas draws is exactly the batch that can persist — a `user_selected` slot the agent tried
    // to rewrite is gone from the preview too, and the operator gets a notice saying so.
    if (provenanceError === null) {
      const resolved = resolveAgentModelMutations(params.graph, mutations, modelIndex);
      mutations = resolved.mutations;
      for (const notice of resolved.notices) await params.onModelNotice?.(notice, round);
      await params.onDraft?.(mutations, round, sanitizedScriptsPatches);
    }

    // A draft snapshot lets a refresh / continue rebuild the canvas before anything is
    // persisted to `workbench_drafts` / `workflows` (the anti-orphan rule).
    let draftGraph: GraphIR | null = null;
    if (provenanceError === null) {
      try {
        draftGraph = applyMutationsLenient(params.graph, mutations, {
          validate: false,
          origin: 'agent',
          ...(modelIndex === undefined ? {} : { modelIndex }),
        }).graph;
      } catch {
        draftGraph = null;
      }
    }
    const lastValidDraft: BuildDraftSnapshot | undefined =
      draftGraph === null
        ? undefined
        : { graph: draftGraph, positions: {}, blackboard: baseDraftBlackboard };

    let check: ProposalCheck;
    if (provenanceError !== null) {
      check = { ok: false, reason: provenanceError, conflicts: [provenanceError] };
    } else {
      // P0-1 #3: reject a step binding whose declared kind disagrees with the real variable type.
      const envKindError = validateEnvBindingKinds(mutations, params.environment);
      const baseCheck = checkProposal(params.graph, scope, mutations, modelIndex);
      check = envKindError !== null ? { ok: false, reason: envKindError, conflicts: [envKindError] } : baseCheck;
      if (check.ok) {
        // 3A: a browser step left unbound on a multi-account site must be an explicit choice, not
        // a silent pick. Turning it into a validation failure makes the repair loop ask the model
        // to bind one of the real candidates. Skipped when no account metadata is supplied.
        const accountViolations = validateProposalAccountBindings({
          graph: params.graph,
          mutations,
          ...(params.accounts === undefined ? {} : { accounts: params.accounts }),
          skills: params.skills,
        });
        if (accountViolations.length > 0) {
          check = {
            ok: false,
            reason: accountViolations.map((violation) => violation.error).join('；'),
            conflicts: accountViolations.map((violation) => `node:${violation.nodeId}：${violation.error}`),
          };
        }
      }
    }
    // Success reports out-of-scope damage via `collectConflicts`; a failure reports the concrete
    // node/edge diagnostics (P0-1) so the canvas can highlight them (never an empty array when
    // the round failed).
    const conflicts = check.ok
      ? collectConflicts(params.graph, mutations, scope)
      : check.conflicts;
    await params.onValidation?.(round, check.ok, conflicts, check.ok ? undefined : check.reason);

    const mutationHash = hashMutations(mutations);
    const outcome: BuildRoundOutcome = {
      round,
      ok: check.ok,
      ...(check.ok ? {} : { validatorReason: check.reason }),
      mutationHash,
      ...(lastValidDraft === undefined ? {} : { lastValidDraft }),
      excerpt: reply.outputText.slice(0, 2000),
      usage,
    };
    await params.onRoundResult?.(outcome);

    if (check.ok) {
      return {
        status: 'completed',
        finalMutations: mutations,
        ...(sanitizedScriptsPatches.length === 0
          ? {}
          : { scriptsPatches: sanitizedScriptsPatches }),
        summary: parsed.summary,
        rounds: round,
      };
    }

    // Every failed round announces its repair reason (Protocol #2), including the last one
    // before a duplicate no-progress pause.
    await params.onRepairRound?.(round, check.reason);

    const repeated = seenFailures.has(check.reason) || seenMutationHashes.has(mutationHash);
    seenFailures.add(check.reason);
    seenMutationHashes.add(mutationHash);
    if (repeated) {
      return {
        status: 'paused_duplicate',
        finalMutations: mutations,
        failureReason: check.reason,
        summary: parsed.summary,
        rounds: round,
      };
    }

    repair = check.reason;
    round += 1;
  }
}

/**
 * Load the provenance view of the palette for the one-shot path.
 *
 * Callers that already loaded it pass `provenanceSkills` directly; the legacy `/workbench/agent`
 * path passes only `skills`, so the markdown is read from `config.skillsRoot` here (falling back
 * to role-only entries when the root is unavailable, e.g. in unit tests).
 */
async function resolveProvenanceSkills(params: {
  provenanceSkills?: readonly ProvenanceSkill[];
  skills: readonly SkillSummary[];
  config: ServerConfig;
}): Promise<readonly ProvenanceSkill[]> {
  if (params.provenanceSkills !== undefined) return params.provenanceSkills;
  const skillsRoot = (params.config as { skillsRoot?: unknown }).skillsRoot;
  if (typeof skillsRoot === 'string' && skillsRoot !== '') {
    const loaded = await listProvenanceSkills(skillsRoot);
    if (loaded.length > 0) return loaded;
  }
  return provenanceSkillsFromSummaries(params.skills);
}

/**
 * The one-shot proposer, kept for the drawer's single-turn mutate and the streaming chat.
 *
 * It is a thin wrapper over {@link runBuildAgent}: a completed build returns its mutations; a
 * soft pause returns the last attempt so the caller's `applyMutationsLenient` gate renders its
 * established Chinese 4xx; an empty upstream reply still throws (route 502) and a valid-but-
 * empty batch still returns empty (route 400), exactly as before the build-agent refactor.
 */
export async function proposeMutations(params: ProposeParams): Promise<AgentMutateResponse> {
  if (params.scope.kind === 'node' && params.scope.mode === 'runtime') {
    // Runtime steering is not a graph edit at all. Saying so explicitly is the whole point
    // of separating the two scopes: an operator who meant "fix this run" must never end up
    // with a changed template, and vice versa.
    return {
      mutations: [],
      summary: 'This is a runtime correction, so it steers the running node instead of the draft.',
      conflicts: [],
      steering: {
        runId: params.scope.runId,
        nodeId: params.scope.nodeId,
        instruction: params.instruction,
      },
    };
  }

  const provenanceSkills = await resolveProvenanceSkills(params);
  // Issue #63: a dropped model-slot write has no place in the mutation list, so it is reported
  // on the response's existing visible `conflicts` channel instead of disappearing silently.
  const modelNotices: string[] = [];
  const result = await runBuildAgent({
    llmGateway: params.llmGateway,
    config: params.config,
    graph: params.graph,
    blackboard: params.blackboard,
    skills: params.skills,
    provenanceSkills,
    instruction: params.instruction,
    scope: params.scope,
    ...(params.browserProfiles === undefined ? {} : { browserProfiles: params.browserProfiles }),
    ...(params.environment === undefined ? {} : { environment: params.environment }),
    ...(params.accounts === undefined ? {} : { accounts: params.accounts }),
    ...(params.modelContext === undefined ? {} : { modelContext: params.modelContext }),
    onModelNotice: (notice) => {
      if (!modelNotices.includes(notice)) modelNotices.push(notice);
    },
    ...(params.signal === undefined ? {} : { signal: params.signal }),
  });

  if (result.status === 'failed') {
    if (result.failureKind === 'no_mutations') {
      return { mutations: [], summary: result.summary ?? 'Proposed change', conflicts: [] };
    }
    throw new Error(result.failureReason ?? '模型没有返回任何内容，请重试或换一个模型。');
  }

  let mutations = result.finalMutations ?? [];
  if (result.status !== 'completed') {
    // P0-1: a soft pause hands the last attempt back so the route gate can render its
    // Chinese 4xx, but that attempt must still satisfy the deterministic provenance gate.
    // A paused batch stuck on an unknown/meta skill or a mismatched variant must never be
    // returned as applicable mutations.
    try {
      mutations = enforceStepProvenance(mutations, {
        skills: provenanceSkills,
        allowMeta: allowsMetaSkill(params.instruction),
        graph: params.graph,
      }).mutations;
    } catch (error) {
      if (error instanceof ProvenanceError) {
        return {
          mutations: [],
          summary: error.message,
          conflicts: [error.message],
        };
      }
      throw error;
    }
  }
  return {
    mutations,
    summary: result.summary ?? 'Proposed change',
    conflicts: [...collectConflicts(params.graph, mutations, params.scope), ...modelNotices],
  };
}

interface ProposalCheck {
  ok: boolean;
  reason: string;
  /** Non-empty whenever `ok` is false: the node/edge ids + diagnostics to highlight (P0-1). */
  conflicts: string[];
}

/** One concrete problem plus the node/edge ids it touches. */
interface ProblemDetail {
  message: string;
  refs: string[];
}

/**
 * Validate a proposal exactly the way the route will apply it.
 *
 * `applyMutationsLenient({ validate: false })` first, so wrong-node-kind mutations (a
 * `setApproval` hung on a step) are skipped rather than failing the whole batch — matching
 * the route. Then the two checks the route's final `applyMutationsLenient` relies on:
 * `validateGraph` for topology (entry artifact / orphan step / cycles) and `validateTypes`
 * for incompatible ports inside the editable scope. A failure carries the concrete conflicts so
 * the canvas can highlight the offending nodes/edges (P0-1).
 */
function checkProposal(
  graph: GraphIR,
  scope: AgentScope,
  mutations: readonly GraphMutation[],
  modelIndex?: StepModelIndex,
): ProposalCheck {
  let next: GraphIR;
  try {
    // Issue #63: the preview must apply under the agent's origin, exactly like the final apply,
    // or a `models` write that the real apply will reject would preview as a clean change.
    next = applyMutationsLenient(graph, mutations, {
      validate: false,
      origin: 'agent',
      ...(modelIndex === undefined ? {} : { modelIndex }),
    }).graph;
  } catch (error) {
    if (error instanceof MutationError) {
      return { ok: false, reason: error.message, conflicts: [error.message] };
    }
    throw error;
  }

  // Only *newly introduced* problems count. A node-scoped edit on a draft that already had an
  // unrelated diagnostic must not be rejected for something the proposal never touched, so
  // the input graph's own problems are subtracted before deciding whether to repair.
  const before = new Set(problemMessages(graph, scope));
  const introduced = problemDetails(next, scope).filter((detail) => !before.has(detail.message));

  if (introduced.length > 0) {
    return {
      ok: false,
      reason: introduced.map((detail) => detail.message).join('；'),
      conflicts: introduced.map(formatProblemDetail),
    };
  }
  return { ok: true, reason: '', conflicts: [] };
}

/** Topology + in-scope type-incompatibility messages for one graph (used only for subtraction). */
function problemMessages(graph: GraphIR, scope: AgentScope): string[] {
  return problemDetails(graph, scope).map((detail) => detail.message);
}

/**
 * Concrete topology/type problems with the node/edge ids they touch (P0-1).
 *
 * Whole-graph scope sees every edge, so a build-from-scratch failure highlights every defect
 * instead of the empty array the old `collectConflicts` produced. Node scope keeps the previous
 * "only edges whose both ends are the edited node" rule, so a one-node edit is not rejected for
 * a neighbour's unrelated problem.
 */
function problemDetails(graph: GraphIR, scope: AgentScope): ProblemDetail[] {
  const scopeIds =
    scope.kind === 'node'
      ? new Set([scope.nodeId])
      : scope.kind === 'subtree'
        ? subtreeEditableNodeIds(graph, scope.rootNodeId)
        : null;
  const details: ProblemDetail[] = [];
  for (const issue of validateGraph(graph)) {
    const refs: string[] = [];
    if (issue.nodeId !== undefined) refs.push(`node:${issue.nodeId}`);
    if (issue.edgeId !== undefined) refs.push(`edge:${issue.edgeId}`);
    details.push({ message: issue.message, refs });
  }
  for (const diagnostic of validateTypes(graph)) {
    if (diagnostic.state !== 'incompatible') continue;
    const edge = graph.edges.find((candidate) => candidate.id === diagnostic.edgeId);
    if (edge === undefined) continue;
    if (scopeIds !== null && !(scopeIds.has(edge.source) && scopeIds.has(edge.target))) continue;
    const refs: string[] = [];
    if (diagnostic.edgeId !== null) refs.push(`edge:${diagnostic.edgeId}`);
    if (diagnostic.nodeId !== undefined) refs.push(`node:${diagnostic.nodeId}`);
    details.push({ message: diagnostic.message, refs });
  }
  return details;
}

/** One `ProblemDetail` as a single canvas-parseable string (ids + diagnosis). */
function formatProblemDetail(detail: ProblemDetail): string {
  return detail.refs.length === 0 ? detail.message : `${detail.refs.join(' ')}：${detail.message}`;
}

interface ScopeContext {
  /** The nodes the agent may touch. A node-scoped edit sees only that node. */
  editableNodeIds: string[];
  neighbours: Array<{ nodeId: string; summary: string }>;
}

function describeScope(input: { graph: GraphIR; scope: AgentScope }): ScopeContext {
  const { graph, scope } = input;
  if (scope.kind === 'node') {
    // Hoisted: the narrowing does not survive into the callbacks below.
    const scopedNodeId = scope.nodeId;
    const node = graph.nodes.find((candidate) => candidate.id === scopedNodeId);
    const neighbours: ScopeContext['neighbours'] = [];
    if (node !== undefined && isStepNode(node)) {
      for (const consumer of consumersOf(graph, neighbourArtifactOf(graph, node))) {
        neighbours.push({ nodeId: consumer.id, summary: describeNode(consumer) });
      }
    }
    if (node !== undefined && isArtifactNode(node)) {
      const producer = producerOf(graph, node.id);
      if (producer !== undefined) {
        neighbours.push({ nodeId: producer.id, summary: describeNode(producer) });
      }
      for (const consumer of consumersOf(graph, node.id)) {
        neighbours.push({ nodeId: consumer.id, summary: describeNode(consumer) });
      }
    }
    return {
      editableNodeIds: [scopedNodeId],
      // Neighbours are described, never editable: the agent may *report* that they would
      // break, and the operator decides whether to widen the scope.
      neighbours,
    };
  }
  if (scope.kind === 'subtree') {
    // Issue #83: the editable set is *recomputed here* from the root over data edges. The
    // client's `editableNodeIds` is deliberately ignored, so a caller cannot widen the
    // subtree to upstream nodes or an unrelated branch. Every non-editable node is shown as
    // read-only context, so the model can see what it must not touch.
    const editableSet = subtreeEditableNodeIds(graph, scope.rootNodeId);
    const neighbours: ScopeContext['neighbours'] = graph.nodes
      .filter((node) => !editableSet.has(node.id))
      .map((node) => ({ nodeId: node.id, summary: describeNode(node) }));
    return {
      editableNodeIds: [...editableSet],
      neighbours,
    };
  }
  return {
    editableNodeIds: graph.nodes.map((node) => node.id),
    neighbours: [],
  };
}

function neighbourArtifactOf(graph: GraphIR, step: StepNode): string {
  return graph.edges.find((edge) => edge.source === step.id && edge.direction === 'step_to_artifact')
    ?.target ?? '';
}

export function describeNode(node: StepNode | ArtifactNode): string {
  if (isArtifactNode(node)) {
    const { media, cardinality, semanticTag, requiredFields } = node.dataType;
    const parts = [`artifact "${node.id}" (${node.label})`, `${media}/${cardinality}`];
    if (semanticTag !== undefined) parts.push(`tag=${semanticTag}`);
    if (requiredFields !== undefined && Object.keys(requiredFields).length > 0) {
      parts.push(`fields=${Object.keys(requiredFields).join(',')}`);
    }
    if (node.requiresApproval === true) parts.push('requires approval');
    if (node.deliverable === true) parts.push('deliverable');
    return parts.join(' | ');
  }

  const source =
    node.kind === 'light'
      ? `light:${node.lightSpec?.mode ?? 'unknown'}${
          node.lightSpec?.transformOp === undefined ? '' : `/${node.lightSpec.transformOp}`
        }`
      : node.kind === 'mcp'
        ? `mcp:${node.mcp?.serverId ?? '?'}/${node.mcp?.toolName ?? '?'}`
        : node.skillRef?.variant === undefined
          ? `skill:${node.skillRef?.skillId ?? '?'}@${node.skillRef?.skillVersion ?? '?'}`
          : `variant of ${node.skillRef.variant.baseSkillId}`;
  const formatPort = (port: StepNode['inputs'][number]): string => {
    const fields = port.dataType.requiredFields;
    const fieldPart =
      fields === undefined || Object.keys(fields).length === 0
        ? ''
        : `{${Object.keys(fields).join(',')}}`;
    return `${port.slot}:${port.dataType.media}${fieldPart}`;
  };
  const ins = node.inputs.map(formatPort).join(',');
  const outs = node.outputs.map(formatPort).join(',');
  // Issue #83: surface the companion scripts the model must keep in sync. A private step's
  // variant carries the authoritative whole script set; the model otherwise cannot know a
  // script exists and would leave it emitting the old, now-incomplete fields.
  const scriptNames = Object.keys(node.skillRef?.variant?.scripts ?? {});
  const scriptsPart = scriptNames.length === 0 ? '' : ` | scripts=[${scriptNames.join(',')}]`;
  const executionModePart =
    node.itemExecutionMode === undefined
      ? ''
      : ` | itemExecutionMode=${node.itemExecutionMode}`;
  return `step "${node.id}" (${node.label}) | ${source} | tier=${node.executionTier} | in=[${ins}] out=[${outs}]${scriptsPart}${executionModePart}`;
}

/**
 * A zero-sensitive projection of a website-account connection, for the model's context.
 *
 * Deliberately not the whole {@link BrowserProfileSummary}: id, owner, state version and any
 * login material stay out of the prompt. Only what a person would recognise (name, key, site,
 * allowlisted domains, status) travels, which is exactly what the model needs to match a
 * request like "用我的抖音测试号抓数据" to a real profileKey.
 */
export interface AccountConnectionSummary {
  profileKey: string;
  displayName: string;
  host: string;
  allowedDomains: string[];
  status: string;
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
}

/** Project stored browser profiles into the safe summary the prompt and tools may show. */
export function summarizeBrowserProfiles(
  profiles: readonly BrowserProfileSummary[],
): AccountConnectionSummary[] {
  return profiles.map((profile) => ({
    profileKey: profile.profileKey,
    displayName: profile.displayName,
    host: hostOf(profile.startUrl),
    allowedDomains: [...profile.allowedDomains],
    status: profile.status,
  }));
}

/**
 * How to keep a private step's `skillMarkdown` consistent with its `objective` when the
 * operator tunes how an existing custom step should execute. Shared verbatim by the one-shot
 * builder prompt and the streaming chat prompt.
 *
 * Only private/custom steps (those that carry a `variant.skillMarkdown`) may be reworded this
 * way; a public read-only step keeps its shared skill body untouched.
 */
export const PRIVATE_STEP_TUNING_RULES: readonly string[] = [
  '微调私有/定制步骤时的正文一致性（仅针对已带 variant / skillMarkdown 的本图私有步骤）：',
  '- 当用户改变某个私有步骤的具体执行做法（例如「不要搜索，直接把 URL 拼好访问」），不能只改 config.objective：必须在同一批 mutations 中同步修订该步骤的私有 skillMarkdown，删除或改写其中与新做法相矛盾的旧操作步骤，使正文步骤与 objective 表达一致。修订正文统一用 forkSkillVariant（即使该步骤已有 variant，也再次用 forkSkillVariant 覆盖）：系统会自动保留原随附脚本与端口、复用 baseSkillId 与确定性 variantId，无需也不要传 scripts。不要用 updateStep 的 patch.variant 改写正文（那是整对象覆盖，且会丢失未传的 scripts）。',
  '- 只对私有/定制步骤（skillRef.variant 存在且 skillMarkdown 非空）适用。公共只读步骤（无 variant、直接复用公共技能原文）保持只读：不得改写其正文；若用户要对某公共步骤改执行做法，按「步骤来源三态分流」用 forkSkillVariant 落为本图私有副本后再改，公共原文保持不变。',
];

/**
 * The port field contract (`requiredFields`) shared verbatim by the one-shot builder and the
 * streaming chat prompts. Only declarations on both ends are compared deterministically, so a
 * downstream need left out of `inputs[].dataType.requiredFields` is silently unchecked.
 */
export const REQUIRED_FIELDS_CONTRACT_RULES: readonly string[] = [
  '端口字段契约（requiredFields，只检查两端都声明的字段）：',
  '- 若某步骤的指令/输出需要用到上游产物中的具体字段（例如表格要「链接」列），必须把该字段写进这个步骤对应输入端口 `inputs[].dataType.requiredFields`，不能只写在 prompt/objective 文字里。',
  '- 数组元素内部的字段统一用路径写法 `videos[].link`（`[]` 表示数组元素内部，不写 `videos.link`）；值只能是 5 种类型之一：string、number、boolean、array、object。',
  '- 上游步骤若承诺产出这些字段，应同步写入自己对应输出端口 `outputs[].dataType.requiredFields`（两端都声明才会做字段缺口检查；上游只声明父级 `videos` 不算满足 `videos[].link`，需声明同一路径或更具体的后代路径）。',
];

/**
 * The "可用账号连接" block shared by the one-shot and streaming agents, so both tell the model
 * the same thing: browser steps need no pre-bound account by default (login state is matched
 * and reused by site domain at run time), and only an explicit operator request binds a real
 * active profileKey.
 */
export function describeAccountConnections(
  connections: readonly AccountConnectionSummary[],
): string {
  const rules =
    '浏览器步骤绑定规则：默认不绑账号（browserProfileKey 留空），登录态会在运行时按网站主域自动记忆与复用；仅当操作者明确要求使用某个已登录的网站会话（状态为 active）时，才在 addStep 的 node.config.browserProfileKey 或 updateStep 的 patch.config.browserProfileKey 上绑定该真实 profileKey，一个步骤只绑定一个；绝不绑定 pending_login、expired、revoked 等未登录或已失效的账号。浏览器步骤只需在 node.config.objective 写清目标（可含起始网址/站点名；需求没有给出网址时不要编造固定网址，写站点名让浏览器步骤自行搜索）；不要再填 targetUrl、maxPages、scope。浏览器类任务：若已有精确匹配的业务公共浏览器步骤优先直用；使用通用底板 `browser-agent` 时必须同批 `forkSkillVariant`。';
  if (connections.length === 0) {
    return [
      '可用账号连接：（暂无）',
      '不要凭空编造 profileKey，也不要给步骤绑定不存在的账号。',
      rules,
    ].join('\n');
  }
  const lines = connections.map(
    (connection) =>
      `- profileKey=${connection.profileKey} | 名称=${connection.displayName} | 站点=${
        connection.host === '' ? '(未知)' : connection.host
      } | 允许域名=${connection.allowedDomains.join(',')} | 状态=${connection.status}`,
  );
  return [
    '可用账号连接（真实存在，默认无需绑定，仅作操作者明确指定时参考）：',
    ...lines,
    rules,
  ].join('\n');
}

/**
 * Redacted metadata for one global environment variable (Issue #47).
 *
 * Deliberately has no `plainValue` / vault pointer: the builder prompt and inspect tools only
 * see key, kind, filled state, description and reference count. A secret's value is unreachable
 * here by construction, and a plain value is read only through the audited runtime tool.
 */
export interface EnvironmentVariableSummary {
  key: string;
  kind: 'plain' | 'secret';
  status: 'ready' | 'pending';
  filled: boolean;
  description?: string;
  referencedWorkflowCount: number;
}

/** Redacted metadata for one named browser account environment (Issue #47 3A). */
export interface BrowserAccountSummary {
  profileKey: string;
  alias: string;
  description?: string;
  domainBindings: string[];
  status: 'active' | 'expired' | 'pending_login';
  lastVerifiedAt?: string;
  legacyAuto: boolean;
  referencedWorkflowCount: number;
}

/**
 * Project store metadata into the metadata-only summary every prompt / tool sees.
 *
 * Builds a fresh object from an explicit allow-list; `plainValue` is never copied even if a
 * buggy adapter populated it for a secret.
 */
export function summarizeEnvironmentVariables(
  variables: readonly EnvironmentVariableMeta[],
): EnvironmentVariableSummary[] {
  return variables.map((variable) => ({
    key: variable.key,
    kind: variable.kind,
    status: variable.status,
    filled: variable.filled,
    ...(variable.description === undefined ? {} : { description: variable.description }),
    referencedWorkflowCount: variable.referencedWorkflows?.length ?? 0,
  }));
}

/** Project account environments into the allow-listed metadata summary (never login state). */
export function summarizeBrowserAccounts(
  accounts: readonly BrowserAccountEnvironment[],
): BrowserAccountSummary[] {
  return accounts.map((account) => ({
    profileKey: account.profileKey,
    alias: account.alias,
    ...(account.description === undefined ? {} : { description: account.description }),
    domainBindings: [...account.domainBindings],
    status: account.status,
    ...(account.lastVerifiedAt === undefined ? {} : { lastVerifiedAt: account.lastVerifiedAt }),
    legacyAuto: account.legacyAuto,
    referencedWorkflowCount: account.referencedWorkflows?.length ?? 0,
  }));
}

const ENVIRONMENT_VARIABLE_RULES: readonly string[] = [
  '环境变量使用规则（代码层已强制）：',
  '- 敏感环境变量的明文在此不可见，永远不得向用户索要、读取、打印、导出或尝试写入其值；需要新的敏感配置时只能创建「敏感 + 空值」的待填写占位（create_environment_variable），并引导用户前往 设置中心 → 环境变量 填写。',
  '- 普通环境变量可按需用 create_environment_variable / update_environment_variable 自动创建或更新，写入自动落设置中心变更历史（可一键回退）；值不确定时先创建待填写占位。',
  '- 在步骤中引用全局变量：用 bind_step_environment 绑定，或在步骤 config.envBindings 写 { "KEY": { "kind": "plain"|"secret", "ref": "KEY" } }（引用可写 {{env:KEY}}）。',
  '- 绝不引用或透传宿主机进程环境变量（process.env / PATH / DATABASE_URL 等）。',
];

/** Render the “可用环境变量” block shown to both the builder and the chat agent. */
export function describeEnvironmentVariables(
  variables: readonly EnvironmentVariableSummary[],
): string {
  const header = '可用环境变量（全局，仅元数据；敏感变量明文与网站登录态在此不可见）：';
  if (variables.length === 0) {
    return [header, '- （暂无）', ...ENVIRONMENT_VARIABLE_RULES].join('\n');
  }
  const lines = variables.map((variable) => {
    const kind = variable.kind === 'secret' ? '敏感' : '普通';
    const state = variable.filled ? '已填写' : '待填写';
    const description = variable.description?.trim() ? variable.description.trim() : '(未填写)';
    return `- ${variable.key} | 类型=${kind} | 状态=${state} | 用途=${description} | 引用工作流=${variable.referencedWorkflowCount}`;
  });
  return [header, ...lines, ...ENVIRONMENT_VARIABLE_RULES].join('\n');
}

const BROWSER_ACCOUNT_RULES: readonly string[] = [
  '网站账号环境规则（代码层已强制）：',
  '- 仅能绑定上面真实存在的 profileKey（用 bind_step_environment 或步骤 config.browserProfileKey），绝不编造 profileKey。',
  '- 同一网站只有 1 个账号时无需绑定，运行时会自动沿用该账号；同一网站有 2 个及以上账号时必须先让用户明确选择要绑定的账号，严禁自行猜测或静默选用最近/最新账号。',
  '- 登录态（Cookie / localStorage / Token）永远不可见也不可编辑；绝不读取、写入、导出或伪造登录态，也不得伪造「已完成登录」。',
  '- 账号为 pending_login / expired 时，引导用户前往 设置中心 → 网站账号环境 完成「一键登录 / 重新登录」；缺少账号时用 request_browser_account_login 创建「待登录」占位后再引导用户登录，Agent 不得删除账号或修改已有账号的 profileKey。',
];

function accountDisplayDomains(account: BrowserAccountSummary): string[] {
  if (account.domainBindings.length > 0) return account.domainBindings;
  if (account.legacyAuto && account.profileKey.startsWith('auto.')) {
    return [account.profileKey.slice('auto.'.length)];
  }
  return [];
}

const BROWSER_ACCOUNT_STATUS_LABEL: Record<BrowserAccountSummary['status'], string> = {
  active: '有效',
  expired: '已过期',
  pending_login: '待登录',
};

/** Render the “网站账号环境” block shown to both the builder and the chat agent. */
export function describeBrowserAccountEnvironments(
  accounts: readonly BrowserAccountSummary[],
): string {
  const header = '网站账号环境（具名多账号，仅元数据；登录态 / Cookie / Token 永远不可见）：';
  if (accounts.length === 0) {
    return [header, '- （暂无）', ...BROWSER_ACCOUNT_RULES].join('\n');
  }
  const lines = accounts.map((account) => {
    const domains = accountDisplayDomains(account);
    const parts = [
      `profileKey=${account.profileKey}`,
      `别名=${account.alias}`,
      `域名=${domains.length > 0 ? domains.join(',') : '(未知)'}`,
      `状态=${BROWSER_ACCOUNT_STATUS_LABEL[account.status]}`,
      `最近验证=${account.lastVerifiedAt ?? '未验证'}`,
    ];
    if (account.description?.trim()) parts.push(`用途=${account.description.trim()}`);
    if (account.legacyAuto) parts.push('遗留自动会话=是');
    parts.push(`引用工作流=${account.referencedWorkflowCount}`);
    return `- ${parts.join(' | ')}`;
  });
  return [header, ...lines, ...BROWSER_ACCOUNT_RULES].join('\n');
}

/* ------------------------------------------------------------------------------------------
 * Issue #63 — model catalogue projection, the model index, and agent-originated model edits.
 *
 * Three things live here because all three agent entry points need them and each must answer the
 * same way: what models exist (a credential-free allow-list), how a `models.<slot>.modelId` maps
 * to a real model (the pure mutation layer's index), and which slot writes an agent may make at
 * all (`user_selected` belongs to the operator).
 * ---------------------------------------------------------------------------------------- */

/** The `Dependencies['catalog']` members this file reads, structural so no deps import is needed. */
export interface AgentModelCatalogPort {
  listForAgent(): Promise<ModelDescriptor[]>;
  /** Optional so a hand-built test catalogue that only answers `listForAgent` still works. */
  listModels?(): Promise<ModelView[]>;
}

/** Everything the agents need to know about the model centre, loaded once per entry point. */
export interface AgentModelContext {
  /** The allow-list projection rendered into every prompt and returned by `list_models`. */
  descriptors: readonly ModelDescriptor[];
  /** Existence/kind index for the mutation layer; absent when the catalogue cannot answer. */
  index?: StepModelIndex;
}

/**
 * Build the mutation layer's two-way lookup from the management projection.
 *
 * Every model is indexed, disabled ones included: "exists but is switched off" is the resolution
 * layer's issue to report, not a rejection of the binding the operator already made.
 */
export function buildStepModelIndex(views: readonly ModelView[]): StepModelIndex {
  const byId = new Map<string, StepModelIndexEntry>();
  const byKey = new Map<string, StepModelIndexEntry>();
  for (const view of views) {
    const entry: StepModelIndexEntry = {
      modelId: view.id,
      modelKey: view.modelKey,
      kind: view.kind,
      enabled: view.enabled,
      capabilities: view.capabilities,
    };
    byId.set(entry.modelId, entry);
    // First writer wins: two channels may carry the same wire name, and a legacy `config.model`
    // match should stay pointed at whichever one the operator sees first.
    if (!byKey.has(entry.modelKey)) byKey.set(entry.modelKey, entry);
  }
  return { byId, byKey };
}

/**
 * Load the model centre's agent view, never failing a prompt on a catalogue read.
 *
 * A missing or broken catalogue degrades to "no models" rather than to "no agent": the prompt
 * simply carries no model list, which the selection rules turn into "write no model slots".
 */
export async function loadAgentModelContext(
  catalog: AgentModelCatalogPort | undefined,
): Promise<AgentModelContext> {
  if (catalog === undefined) return { descriptors: [] };
  let descriptors: readonly ModelDescriptor[] = [];
  try {
    descriptors = await catalog.listForAgent();
  } catch {
    descriptors = [];
  }
  if (typeof catalog.listModels !== 'function') return { descriptors };
  let views: readonly ModelView[] = [];
  try {
    views = await catalog.listModels();
  } catch {
    views = [];
  }
  return { descriptors, index: buildStepModelIndex(views) };
}

const MODEL_SELECTION_RULES: readonly string[] = [
  '模型选型规则（代码层已强制）：',
  '- 只有清单里的模型可用：写 modelId 时必须取上面清单的 modelId，绝不编造 id 或写 wire 名。',
  '- 按任务复杂度选语言模型：简单抽取/改写/格式转换用轻量模型，复杂规划、多轮工具调用、长链路推理用强模型。',
  '- 步骤要看图（上游产物是图片或用户上传了参考图）时，只能选「看图 支持」的语言模型；「看图 未知」按不支持处理。',
  '- 输入规模必须小于所选模型的「上下文」：清单给了上下文 token 数的模型按该值估算，没给上下文的按小上下文对待。',
  '- 只有该步骤确实启用了生图工具（技能 allowedTools 含 generate_image 一类工具）时才能写 models.image；否则不要写生图模型槽位。',
  '- 确定性变换步骤（lightSpec.mode = "builtin_transform"，如拼接、切分、格式化）不调用模型，禁止为它写任何模型槽位。',
  '- 写模型槽位只用 { "llm": { "modelId": "..." } } / { "image": { "modelId": "..." } }，不要写 source（保存时服务端自动标记为「主 Agent 推荐」）。',
  '- 操作者已在步骤抽屉里手动指定的模型槽位（source=操作者手动指定，见 inspect_workflow 的 nodes[].models 与下方「当前各步骤已绑定的模型槽位」）不可修改：不要在 updateStep 的 models 里提到这些槽位（连原样回传也不行），需要时只改该步骤的其它字段；可以整槽写 null 让它回到默认。',
  '- 没有明确理由就让步骤跟随默认模型（不写 models），只有选型确有差别时才写槽位。',
];

/** The default markers `describeModelCatalog` needs, read off the descriptors' own verdicts. */
function agentModelDefaults(models: readonly ModelDescriptor[]): DescribeDefaults {
  const llm = models.find((model) => model.isDefaultLlm === true);
  const image = models.find((model) => model.isDefaultImage === true);
  return {
    ...(llm === undefined ? {} : { llmModelId: llm.modelId }),
    ...(image === undefined ? {} : { imageModelId: image.modelId }),
  };
}

/**
 * Render the allow-listed model catalogue plus the selection rules, for every agent prompt.
 *
 * The list itself comes from {@link describeModelCatalog}, the frozen #62 projector: it renders
 * display name, wire name, kind, channel display name, vision, tool calling, thinking tiers,
 * context window, purpose note and the default marker — and structurally cannot render a base
 * URL or a key because neither is on `ModelDescriptor`.
 */
export function describeModelsForAgent(models: readonly ModelDescriptor[]): string {
  return [describeModelCatalog([...models], agentModelDefaults(models)), ...MODEL_SELECTION_RULES].join(
    '\n',
  );
}

/** One model as the `list_models` tool returns it: the same allow-list, as structured data. */
export interface AgentModelSummary {
  modelId: string;
  displayName: string;
  modelKey: string;
  kind: ModelKind;
  /** The channel's display name; never its endpoint. */
  providerName: string;
  vision: VisionState;
  contextWindow?: number;
  purposeNote?: string;
  isDefault: boolean;
}

/** Project one descriptor onto the allow-list, built field by field so nothing rides along. */
export function summarizeModelForAgent(model: ModelDescriptor): AgentModelSummary {
  return {
    modelId: model.modelId,
    displayName: model.displayName,
    modelKey: model.modelKey,
    kind: model.kind,
    providerName: model.providerName,
    vision: model.capabilities.vision,
    ...(model.capabilities.contextWindow === undefined
      ? {}
      : { contextWindow: model.capabilities.contextWindow }),
    ...(model.purposeNote === undefined || model.purposeNote === ''
      ? {}
      : { purposeNote: model.purposeNote }),
    isDefault:
      (model.kind === 'llm' && model.isDefaultLlm === true) ||
      (model.kind === 'image' && model.isDefaultImage === true),
  };
}

/**
 * A step's pinned slots as `inspect_workflow` shows them: which model, and who chose it.
 *
 * The agent needs `source` to know that a `user_selected` slot is off limits (a rule this same
 * module enforces server-side) and it carries no credential — a model id and a source label only.
 */
export function describeStepModelsForAgent(
  models: StepModelBinding,
): Record<string, { modelId?: string; source: string }> {
  const out: Record<string, { modelId?: string; source: string }> = {};
  for (const slot of STEP_MODEL_SLOTS) {
    const binding = models[slot];
    if (binding === undefined) continue;
    const modelId = typeof binding.modelId === 'string' ? binding.modelId.trim() : '';
    out[slot] = {
      ...(modelId === '' ? {} : { modelId }),
      source: binding.source,
    };
  }
  return out;
}

const MODEL_SOURCE_LABEL: Record<string, string> = {
  default: '跟随默认',
  agent_recommended: '主 Agent 推荐',
  user_selected: '操作者手动指定',
};

/**
 * Render the step-level bindings already in the graph, so the agent can see what it must not touch.
 *
 * The `user_selected` marker is the whole point: the mutation layer rejects an agent write to such
 * a slot, and a prompt that hides the existing bindings would only guarantee rejected rounds.
 */
export function describeStepModelBindings(graph: GraphIR): string {
  const lines: string[] = [
    '当前各步骤已绑定的模型槽位（source=操作者手动指定 的槽位主 Agent 不得改动）：',
  ];
  let any = false;
  for (const node of graph.nodes) {
    if (!isStepNode(node) || node.models === undefined) continue;
    const slots = describeStepModelsForAgent(node.models);
    const parts = Object.entries(slots).map(
      ([slot, binding]) =>
        `${slot}=${binding.modelId ?? '（跟随默认）'}（${MODEL_SOURCE_LABEL[binding.source] ?? binding.source}）`,
    );
    if (parts.length === 0) continue;
    any = true;
    lines.push(`- 步骤「${node.id}」（${node.label}）：${parts.join('；')}`);
  }
  if (!any) lines.push('- （暂无步骤单独绑定模型）');
  return lines.join('\n');
}

/**
 * The mounted-MCP现状 for the single step being edited (Issue #93): its external MCP servers
 * (server id + allowed tool range) and the allowCache switch. Lets a step-edit agent see what a
 * skill step currently mounts before it proposes a change. Empty when there is no scoped step or
 * it mounts nothing.
 */
export function describeScopedStepMcpMount(params: PromptInput): string[] {
  const nodeId =
    params.scope.kind === 'node'
      ? params.scope.nodeId
      : params.scope.kind === 'subtree'
        ? params.scope.rootNodeId
        : undefined;
  if (nodeId === undefined) return [];
  const node = params.graph.nodes.find(
    (candidate): candidate is StepNode => candidate.id === nodeId && isStepNode(candidate),
  );
  if (node === undefined) return [];
  const mounts = describeStepMcpMounts(node);
  if (mounts === '') return [];
  return [
    '',
    '当前步骤的 MCP 挂载现状（改挂载用 updateStep 的 patch.mcpServers / patch.allowCache，改动会改变步骤定义并联动下游重算）：',
    `- ${mounts}`,
  ];
}

/**
 * The MCP context a single-step edit prompt injects (Issue #89): the compact enabled-server
 * directory plus the full schema of the tool the edited step already binds. Exported so its
 * units are easy to assert without running the whole build loop.
 */
export function describeMcpForStepEdit(
  mcpServers: readonly McpDirectoryServer[] | undefined,
  mcpBoundTool: AgentMcpBoundTool | undefined,
): string[] {
  const blocks: string[] = [];
  if (mcpServers !== undefined) blocks.push('', describeMcpDirectoryForAgent(mcpServers));
  if (mcpBoundTool !== undefined) {
    blocks.push(
      '',
      `当前步骤已绑定的 MCP 工具：服务器 ${mcpBoundTool.serverName ?? mcpBoundTool.serverId} · 工具 ${mcpBoundTool.toolName}。完整参数结构如下（供自然语言微调参数或切换工具）：`,
      JSON.stringify(mcpBoundTool.inputSchema),
      '需要切换成其他工具时，先从可用目录确认目标工具，再用 updateStep 的 patch.mcp 写回 { serverId, toolName, arguments, noCache? }；切勿写入 config.mcp。',
    );
  }
  return blocks;
}

/** The `list_models` tool body: the allow-list, optionally filtered to one kind. */
export function listModelsForAgent(
  models: readonly ModelDescriptor[],
  kind?: ModelKind,
): { models: AgentModelSummary[] } {
  return {
    models: models
      .filter((model) => kind === undefined || model.kind === kind)
      .map((model) => summarizeModelForAgent(model)),
  };
}

/**
 * The only rejections {@link resolveAgentModelMutations} recovers from.
 *
 * All four come from `applyStepModelPatch`: the two protection codes and the two "that model is
 * not bindable here" codes. Everything else is a real proposal error and must still fail.
 */
const MODEL_PATCH_REJECTION_CODES: ReadonlySet<StepModelPatchErrorCode> = new Set<StepModelPatchErrorCode>([
  'user_selected_protected',
  'invalid_source_for_agent',
  'model_not_found',
  'model_kind_mismatch',
]);

/** One agent-authored slot after normalization: what may persist, and why it was dropped. */
interface AgentSlotDecision {
  /** `false` means the slot is dropped from the patch entirely. */
  keep: boolean;
  /** The value to store under the slot key (`null`/`undefined` mean "return to default"). */
  value?: unknown;
  notice?: string;
}

/**
 * Normalize one slot an agent wrote.
 *
 * The model is checked against the index, a `user_selected` claim is discarded (the agent cannot
 * speak for the operator), and the source is written **explicitly** as `agent_recommended`.
 *
 * That last point is not cosmetic: the operator's client applies a proposal through
 * `POST /workbench/mutations`, where the mutation layer's `origin` defaults to `'user'` and an
 * omitted `source` is stamped `user_selected`. Leaving the source implicit therefore turned every
 * agent recommendation into "the operator picked this" the moment it was persisted — and locked
 * the slot against all later agent edits.
 */
function normalizeAgentSlot(params: {
  nodeId: string;
  slot: StepModelSlot;
  incoming: unknown;
  existingSource: StepModelSource | undefined;
  index: StepModelIndex | undefined;
}): AgentSlotDecision {
  const { nodeId, slot, incoming, existingSource, index } = params;
  const label = STEP_MODEL_SLOT_LABEL[slot];
  if (incoming === null || incoming === undefined) {
    // "Return to default" is always allowed: it can only move the step toward the default.
    return { keep: true, value: incoming };
  }
  if (typeof incoming !== 'object' || Array.isArray(incoming)) return { keep: false };
  if (existingSource === 'user_selected') {
    return {
      keep: false,
      notice: `步骤「${nodeId}」的${label}由操作者手动指定，本次未改动它的模型`,
    };
  }

  const binding = { ...(incoming as Record<string, unknown>) };
  const rawModelId = binding['modelId'];
  const modelId = typeof rawModelId === 'string' ? rawModelId.trim() : '';
  if (modelId !== '' && index !== undefined) {
    const entry = index.byId.get(modelId);
    if (entry === undefined) {
      return {
        keep: false,
        notice: `步骤「${nodeId}」引用的${label}模型（${modelId}）不存在，本次未绑定该模型`,
      };
    }
    if (entry.kind !== STEP_MODEL_SLOT_KIND[slot]) {
      return {
        keep: false,
        notice: `步骤「${nodeId}」的${label}槽位不能绑定「${entry.modelKey}」（它是${STEP_MODEL_SLOT_LABEL[entry.kind]}），本次未绑定该模型`,
      };
    }
  }
  // Explicit, never implicit: see the doc comment above.
  binding['source'] = 'agent_recommended';
  return { keep: true, value: binding };
}

/** Normalize every slot of one `models` object; `undefined` when nothing survives. */
function normalizeAgentSlots(params: {
  nodeId: string;
  models: Record<string, unknown>;
  existing?: StepModelBinding;
  index: StepModelIndex | undefined;
  notices: string[];
}): Record<string, unknown> | undefined {
  const { nodeId, models, existing, index, notices } = params;
  const kept: Record<string, unknown> = {};
  for (const slot of STEP_MODEL_SLOTS) {
    if (!Object.prototype.hasOwnProperty.call(models, slot)) continue;
    const decision = normalizeAgentSlot({
      nodeId,
      slot,
      incoming: models[slot],
      existingSource: existing?.[slot]?.source,
      index,
    });
    if (decision.notice !== undefined) notices.push(decision.notice);
    if (decision.keep) kept[slot] = decision.value;
  }
  return Object.keys(kept).length === 0 ? undefined : kept;
}

/**
 * Remove every model slot write the agent may not make, before anything is applied.
 *
 * The agent is told not to touch a `user_selected` slot at all, but it is a model: the server
 * enforces the rule instead of trusting the instruction. Slot by slot:
 *
 * - a slot the step currently owns as `user_selected` is dropped whole (model, source and the
 *   thinking override) with a visible Chinese notice — the rest of the same `updateStep` still
 *   lands, so "change this step's prompt" keeps working;
 * - a kept slot is stamped `source: 'agent_recommended'` explicitly. An omitted source would be
 *   read as the operator's own choice by the client-side `/workbench/mutations` apply, whose
 *   origin defaults to `'user'` — the recommendation would be persisted as `user_selected` and
 *   locked against every later agent edit;
 * - a `modelId` that does not exist in the index, or whose kind does not match the slot, is
 *   dropped with a notice instead of failing the whole batch on an English stack;
 * - `null`/`undefined` (return to default) is always kept: it only moves the step toward default.
 *
 * Both places an agent can write bindings are covered: `updateStep.patch.models` (validated by
 * `applyStepModelPatch` at apply time) and `addStep.node.models`, which `applyMutations` copies
 * verbatim and therefore never validates or stamps — a sourceless slot there would persist as an
 * invalid binding forever.
 *
 * A patch left with no slots loses its `models` key entirely, so `updateStep` never carries an
 * empty binding object into the graph's jsonb.
 */
export function stripAgentModelSlots(
  graph: GraphIR,
  mutations: readonly GraphMutation[],
  index: StepModelIndex | undefined,
): { mutations: GraphMutation[]; notices: string[] } {
  const notices: string[] = [];
  const resolved = mutations.map((mutation) => {
    if (mutation.kind === 'addStep') {
      const models = (mutation.node as { models?: unknown }).models;
      if (typeof models !== 'object' || models === null || Array.isArray(models)) return mutation;
      const kept = normalizeAgentSlots({
        nodeId: mutation.node.id,
        models: models as Record<string, unknown>,
        index,
        notices,
      });
      if (kept === undefined) {
        const { models: _dropped, ...node } = mutation.node as StepNode;
        return { kind: 'addStep', node } as GraphMutation;
      }
      return {
        kind: 'addStep',
        node: { ...mutation.node, models: kept as StepModelBinding },
      } as GraphMutation;
    }
    if (mutation.kind !== 'updateStep') return mutation;
    const patched = mutation.patch.models;
    if (patched === undefined || patched === null) return mutation;

    const step = graph.nodes.find((node) => node.id === mutation.nodeId);
    const existing = step !== undefined && isStepNode(step) ? step.models : undefined;
    const kept = normalizeAgentSlots({
      nodeId: mutation.nodeId,
      models: patched as Record<string, unknown>,
      ...(existing === undefined ? {} : { existing }),
      index,
      notices,
    });

    if (kept === undefined) {
      const { models: _dropped, ...patch } = mutation.patch;
      return { kind: 'updateStep', nodeId: mutation.nodeId, patch } as GraphMutation;
    }
    return {
      kind: 'updateStep',
      nodeId: mutation.nodeId,
      patch: { ...mutation.patch, models: kept as StepModelBinding },
    } as GraphMutation;
  });

  return { mutations: resolved, notices };
}

/** Drop a mutation's `models` patch; `null` when it carries none to drop. */
function withoutModelsPatch(mutation: GraphMutation): GraphMutation | null {
  if (mutation.kind !== 'updateStep') return null;
  if (mutation.patch.models === undefined) return null;
  const { models: _dropped, ...patch } = mutation.patch;
  return { kind: 'updateStep', nodeId: mutation.nodeId, patch };
}

/**
 * The one-shot remedy for a model rejection that escaped the pre-pass: drop that *single*
 * mutation's `models` patch and keep the rest of the batch.
 *
 * `null` means the rejection is not one this can fix (a non-model code, or a mutation that carries
 * no `models` patch to drop), which the caller turns into the original error.
 */
export function dropRejectedModelPatch(
  mutations: readonly GraphMutation[],
  error: MutationError,
): { mutations: GraphMutation[]; notice: string } | null {
  if (error.code === undefined || !MODEL_PATCH_REJECTION_CODES.has(error.code)) return null;
  const replacement = withoutModelsPatch(error.mutation);
  const at = mutations.indexOf(error.mutation);
  if (replacement === null || at < 0) return null;
  return {
    mutations: [...mutations.slice(0, at), replacement, ...mutations.slice(at + 1)],
    notice: `${error.message}（本次未改动它的模型）`,
  };
}

/**
 * Resolve a batch into the mutations that may actually land, as `origin: 'agent'`.
 *
 * Two passes, because the pre-pass above can only reason about one step at a time:
 *
 * 1. {@link stripAgentModelSlots} removes everything recognisably unwritable up front, so the
 *    draft the canvas previews is already the graph that will persist;
 * 2. the batch is applied once with the agent origin and the model index, and if a model
 *    rejection still escapes it, that *one* mutation loses its `models` patch and the batch is
 *    retried — the rest of the proposal still lands instead of the whole edit being thrown away.
 *
 * Every dropped write yields a Chinese notice the caller publishes (build event / tool result),
 * so the operator is told the model was not changed rather than discovering it silently later.
 *
 * The retry (2) starts from the list (1) already normalized, so a slot that survives a fallback
 * still declares `source: 'agent_recommended'`; the fallback only ever *removes* a `models` patch,
 * it never introduces a sourceless slot.
 */
export function resolveAgentModelMutations(
  graph: GraphIR,
  mutations: readonly GraphMutation[],
  index: StepModelIndex | undefined,
): { mutations: GraphMutation[]; notices: string[] } {
  const stripped = stripAgentModelSlots(graph, mutations, index);
  const notices = [...stripped.notices];
  const options: ApplyMutationsOptions = {
    validate: false,
    origin: 'agent',
    ...(index === undefined ? {} : { modelIndex: index }),
  };

  let current = stripped.mutations;
  // Each iteration drops one mutation's models patch, and a mutation that already carries none
  // rethrows below, so this terminates even for a pathological batch.
  for (;;) {
    try {
      applyMutationsLenient(graph, current, options);
      return { mutations: current, notices };
    } catch (error) {
      if (!(error instanceof MutationError)) throw error;
      const remedy = dropRejectedModelPatch(current, error);
      if (remedy === null) throw error;
      current = remedy.mutations;
      notices.push(remedy.notice);
    }
  }
}

/** One config field as the prompt shows it: key, type, required/default and description. */
export function describeConfigField(field: SkillSummary['configSchema'][number]): string {
  const parts = [`${field.key}:${field.type}`];
  if (field.required) parts.push('required');
  if (field.default !== undefined) parts.push(`default=${JSON.stringify(field.default)}`);
  if (field.description !== undefined && field.description !== '') {
    parts.push(`(${field.description})`);
  }
  return parts.join(' ');
}

function describeSkillForPrompt(skill: SkillSummary): string {
  const ports = (items: SkillSummary['inputs']) =>
    items
      .map((port) => {
        const fields = port.dataType.requiredFields;
        const fieldPart =
          fields === undefined || Object.keys(fields).length === 0
            ? ''
            : `{${Object.keys(fields).join(',')}}`;
        return `${port.slot}:${port.dataType.media}/${port.dataType.cardinality}${fieldPart}`;
      })
      .join(',');
  return `- ${skill.name} (${skill.executionTier}) | 描述=${skill.description} | in=[${ports(
    skill.inputs,
  )}] out=[${ports(skill.outputs)}] config=[${skill.configSchema
    .map(describeConfigField)
    .join(',')}]${skillDeclaresBrowserTools(skill.allowedTools) ? ' browser' : ''}`;
}

/**
 * Render the server-grouped public-step palette (Issue #51).
 *
 * `meta` skills stay out of the prompt entirely unless the instruction explicitly asks for
 * skill-package authoring (`allowMeta`). The business group states its emptiness explicitly so
 * the model never binds an unrelated skill just to fill the slot.
 */
function buildSkillPalette(skills: readonly SkillSummary[], allowMeta: boolean): string {
  const business = skills.filter((skill) => skillRole(skill) === 'business');
  const base = skills.filter((skill) => skillRole(skill) === 'base');
  const meta = allowMeta ? skills.filter((skill) => skillRole(skill) === 'meta') : [];

  const lines: string[] = ['可用公共步骤（服务端按 role 分组；规划步骤前先检索匹配，禁止编造 skillId）：'];
  lines.push('', '业务公共步骤（role=business）：');
  if (business.length === 0) lines.push('当前暂无已发布的业务公共步骤');
  else lines.push(...business.map(describeSkillForPrompt));
  lines.push(
    '',
    '通用能力底板（role=base）（仅作底板：用于具体任务时必须落为本图定制（同批 forkSkillVariant））：',
  );
  if (base.length === 0) lines.push('（暂无）');
  else lines.push(...base.map(describeSkillForPrompt));
  if (allowMeta) {
    lines.push('', '元技能（仅技能包任务）：');
    if (meta.length === 0) lines.push('（暂无）');
    else lines.push(...meta.map(describeSkillForPrompt));
  }
  return lines.join('\n');
}

/**
 * Issue #83 2A: render the companion scripts of every editable subtree step into the prompt.
 *
 * The model has to see the actual script source to update it coherently (a filename alone leaves
 * it guessing). Content is credential-scrubbed and capped per file and in total so one huge
 * script cannot crowd out the rest of the prompt. A step with no variant scripts is simply not
 * listed: linkage must never fabricate a script for a step that has none.
 */
export function describeEditableScripts(graph: GraphIR, scope: AgentScope): string {
  if (scope.kind !== 'subtree') return '';
  const editable = subtreeEditableNodeIds(graph, scope.rootNodeId);
  const perFile = 6000;
  const total = 18000;
  const sections: string[] = [];
  let used = 0;
  for (const node of graph.nodes) {
    if (!isStepNode(node) || !editable.has(node.id)) continue;
    const scripts = node.skillRef?.variant?.scripts ?? {};
    const names = Object.keys(scripts);
    if (names.length === 0) continue;
    const lines = [`- step "${node.id}" (${node.label}) companion scripts:`];
    let rendered = 0;
    for (const name of names) {
      if (used >= total) break;
      const raw = scripts[name] ?? '';
      const scrubbed = scrubPatterns(raw);
      const budget = Math.min(perFile, total - used);
      const shown =
        scrubbed.length > budget
          ? `${scrubbed.slice(0, budget)}\n/* …已截断（原文 ${String(scrubbed.length)} 字符） */`
          : scrubbed;
      used += shown.length;
      rendered += 1;
      lines.push(`  - file "${name}" (${String(Buffer.byteLength(raw, 'utf8'))} bytes):`);
      lines.push('    ```');
      for (const line of shown.split('\n')) lines.push(`    ${line}`);
      lines.push('    ```');
    }
    // P2-3: if the global budget was exhausted before this step's first file, do not emit an
    // empty "step ... companion scripts:" heading.
    if (rendered === 0) continue;
    if (used >= total && rendered < names.length) {
      lines.push('  - （其余脚本因长度上限省略）');
    }
    sections.push(lines.join('\n'));
  }
  if (sections.length === 0) return '';
  return [
    'Companion scripts in the editable subtree (read them before changing a step whose requirements or output fields change):',
    ...sections,
  ].join('\n');
}

/** Rules shared by the prompt section and the reply-shape description. */
const SSubtreeScriptRules: string = [
  '脚本联动规则（仅子树联动模式）：',
  '- 只修改上面已经列出的、步骤原本就有的伴随脚本；原本没有脚本的步骤不要凭空创建脚本。',
  '- 脚本改动必须放在顶层 "scriptsPatches" 数组里（不是放进 mutations）：[{"nodeId":"步骤id","upsert":{"文件名":"完整源码"},"delete":["可选要删的文件名"]}]。',
  '- 只列出你真正要改或要删的文件；未提及的文件会被自动保留，绝不会因漏回传而误删。',
  '- 需要改步骤正文/端口时优先且只用 forkSkillVariant（同一批会自动保留原脚本与端口）；不要用 updateStep.patch.variant 改写正文，也绝不要在 forkSkillVariant.scripts 或 updateStep.patch.variant.scripts 里整包回传脚本（那会覆盖其它未提及的辅助脚本）。',
].join('\n');

/**
 * Issue #83 2A: validate the model's raw `scriptsPatches`.
 *
 * Only subtree scopes may patch scripts, only steps inside the server-computed editable set,
 * and only steps that already have companion scripts (never fabricate one). Malformed entries
 * are dropped rather than failing the whole proposal.
 */
export function sanitizeScriptsPatches(
  raw: unknown,
  graph: GraphIR,
  scope?: AgentScope,
): ScriptsPatch[] {
  if (scope === undefined || scope.kind !== 'subtree' || !Array.isArray(raw)) return [];
  const editable = subtreeEditableNodeIds(graph, scope.rootNodeId);
  const nodes = new Map(graph.nodes.map((node) => [node.id, node]));
  const byNode = new Map<string, ScriptsPatch>();
  for (const entry of raw) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) continue;
    const record = entry as Record<string, unknown>;
    const nodeId = typeof record['nodeId'] === 'string' ? record['nodeId'].trim() : '';
    if (nodeId === '' || !editable.has(nodeId)) continue;
    const node = nodes.get(nodeId);
    if (node === undefined || !isStepNode(node)) continue;
    const existing = node.skillRef?.variant?.scripts ?? {};
    if (Object.keys(existing).length === 0) continue;
    let patch = byNode.get(nodeId) ?? { nodeId };
    const upsert: Record<string, string> = { ...(patch.upsert ?? {}) };
    const deletes = new Set<string>(patch.delete ?? []);
    const rawUpsert = record['upsert'];
    if (typeof rawUpsert === 'object' && rawUpsert !== null && !Array.isArray(rawUpsert)) {
      for (const [name, source] of Object.entries(rawUpsert as Record<string, unknown>)) {
        const trimmed = name.trim();
        if (trimmed === '' || typeof source !== 'string') continue;
        upsert[trimmed] = source;
        deletes.delete(trimmed);
      }
    }
    if (Array.isArray(record['delete'])) {
      for (const name of record['delete']) {
        if (typeof name === 'string' && name.trim() !== '') deletes.add(name.trim());
      }
    }
    if (Object.keys(upsert).length === 0 && deletes.size === 0) continue;
    patch = {
      nodeId,
      ...(Object.keys(upsert).length === 0 ? {} : { upsert }),
      ...(deletes.size === 0 ? {} : { delete: [...deletes] }),
    };
    byNode.set(nodeId, patch);
  }
  return [...byNode.values()];
}

/**
 * Issue #83 2A: never let a subtree proposal overwrite a whole scripts map.
 *
 * A model that still puts `scripts` on a variant mutation had the old whole-map contract in
 * mind. Treat those entries as upserts for the files it named (preserving every unmentioned
 * file) and strip the map from the mutation so `applyScriptsPatches` remains the single writer.
 * A step without existing scripts is left alone: no script is fabricated.
 */
export function foldExplicitScriptsIntoPatches(
  graph: GraphIR,
  mutations: readonly GraphMutation[],
  patches: readonly ScriptsPatch[],
): { mutations: GraphMutation[]; patches: ScriptsPatch[] } {
  const nodes = new Map(graph.nodes.map((node) => [node.id, node]));
  const byNode = new Map<string, ScriptsPatch>();
  for (const patch of patches) {
    const upsert = { ...(patch.upsert ?? {}) };
    const deletes = new Set(patch.delete ?? []);
    for (const name of Object.keys(upsert)) deletes.delete(name);
    byNode.set(patch.nodeId, {
      nodeId: patch.nodeId,
      ...(Object.keys(upsert).length === 0 ? {} : { upsert }),
      ...(deletes.size === 0 ? {} : { delete: [...deletes] }),
    });
  }
  const next: GraphMutation[] = [];
  for (const mutation of mutations) {
    if (mutation.kind === 'forkSkillVariant') {
      const explicit = mutation.scripts;
      const node = nodes.get(mutation.nodeId);
      const hasExisting =
        node !== undefined && isStepNode(node) && Object.keys(node.skillRef?.variant?.scripts ?? {}).length > 0;
      if (explicit !== undefined && hasExisting) addUpserts(byNode, mutation.nodeId, explicit);
      const { scripts: _scripts, ...rest } = mutation;
      next.push(rest as GraphMutation);
      continue;
    }
    if (
      mutation.kind === 'updateStep' &&
      mutation.patch?.variant !== undefined &&
      mutation.patch.variant !== null
    ) {
      const explicit = (mutation.patch.variant as { scripts?: unknown }).scripts;
      const node = nodes.get(mutation.nodeId);
      const existingScripts =
        node !== undefined && isStepNode(node) ? { ...(node.skillRef?.variant?.scripts ?? {}) } : {};
      const hasExisting = Object.keys(existingScripts).length > 0;
      const explicitUpserts: Record<string, string> = {};
      if (hasExisting && typeof explicit === 'object' && explicit !== null) {
        for (const [name, source] of Object.entries(explicit as Record<string, unknown>)) {
          if (typeof source === 'string' && name.trim() !== '') explicitUpserts[name.trim()] = source;
        }
      }
      const variantRest = { ...mutation.patch.variant };
      if (hasExisting && !byNode.has(mutation.nodeId) && Object.keys(explicitUpserts).length === 0) {
        // Issue #83 P0-1: `updateStep.patch.variant` replaces the variant WHOLESALE, so an omitted
        // (or empty) scripts map would delete every existing companion script. There is no script
        // patch for this node, so write the current files straight back onto the variant. We do
        // NOT inject a synthetic scriptsPatch: that would make the applied event claim a script
        // update that never happened.
        variantRest.scripts = { ...existingScripts };
      } else {
        // R3-P1-1: if the model already submitted a scriptsPatch for this node (or folded explicit
        // upserts), never merge the OLD files into it — that would overwrite the new source and
        // cancel an explicit delete. Let applyScriptsPatches merge onto the current map instead.
        if (Object.keys(explicitUpserts).length > 0) {
          addUpserts(byNode, mutation.nodeId, explicitUpserts);
        }
        delete (variantRest as { scripts?: unknown }).scripts;
      }
      next.push({ ...mutation, patch: { ...mutation.patch, variant: variantRest } });
      continue;
    }
    next.push(mutation);
  }
  return { mutations: next, patches: [...byNode.values()].filter((patch) => patchHasContent(patch)) };
}

function addUpserts(
  byNode: Map<string, ScriptsPatch>,
  nodeId: string,
  entries: Record<string, string>,
): void {
  const patch = byNode.get(nodeId) ?? { nodeId };
  const upsert = { ...(patch.upsert ?? {}) };
  for (const [name, source] of Object.entries(entries)) {
    if (typeof source === 'string' && name.trim() !== '') upsert[name.trim()] = source;
  }
  const deletes = new Set(patch.delete ?? []);
  for (const name of Object.keys(upsert)) deletes.delete(name);
  byNode.set(nodeId, {
    nodeId,
    ...(Object.keys(upsert).length === 0 ? {} : { upsert }),
    ...(deletes.size === 0 ? {} : { delete: [...deletes] }),
  });
}

function patchHasContent(patch: ScriptsPatch): boolean {
  return Object.keys(patch.upsert ?? {}).length > 0 || (patch.delete ?? []).length > 0;
}

function buildPrompt(params: PromptInput, context: ScopeContext, repair?: string): string {
  const scopeLine =
    params.scope.kind === 'node'
      ? `Scope: ONE node only ("${params.scope.nodeId}"). You may change this node's label, its data type, its config, its ports, or its instructions. You may NOT modify any other node.`
      : params.scope.kind === 'subtree'
        ? `Scope: node "${params.scope.rootNodeId}" and its downstream subtree only. You may edit that node and every downstream step/artifact reachable through data edges, but you may NOT touch upstream nodes or unrelated branches.`
        : 'Scope: the whole graph. You may add, remove, or rewire nodes and edges.';

  // Issue #83: show the current type diagnostics up front so a linkage edit plans against
  // real field gaps instead of only the prose instruction. `incompatible` is a hard block,
  // `warning` is a field gap the edit is expected to close; healthy graphs add no noise.
  // A malformed historical draft (a port missing `dataType`) could make `validateTypes` throw;
  // diagnostics are advisory here, so a failure must degrade to "no diagnostics", not 500.
  let graphDiagnostics: ReturnType<typeof validateTypes> = [];
  try {
    graphDiagnostics = validateTypes(params.graph);
  } catch {
    graphDiagnostics = [];
  }
  const diagnostics = graphDiagnostics.filter(
    (diagnostic) => diagnostic.state === 'incompatible' || diagnostic.state === 'warning',
  );
  const diagnosticsSection =
    diagnostics.length === 0
      ? []
      : [
          'Current diagnostics (fix every incompatible one; warnings are field gaps to close):',
          ...diagnostics.map(
            (diagnostic) => `- [${diagnostic.state}/${diagnostic.layer}] ${diagnostic.message}`,
          ),
          '',
        ];

  // Issue #95: the failure-diagnosis evidence (root cause + real error/logs/insights + the
  // current SKILL.md/scripts + chosen direction). The repair MUST preserve the port contract and
  // may only rewrite the step's private skill/scripts — never other nodes or the frozen ports.
  const diagnosisSection =
    params.diagnosisContext === undefined || params.diagnosisContext === ''
      ? []
      : [
          'The step failed at runtime. Fix the ROOT CAUSE below by only updating this step’s private skill (SKILL.md) and companion scripts:',
          params.diagnosisContext,
          '',
          'Diagnosis repair rules:',
          '- Only change THIS step’s private skill package (SKILL.md body and scripts/) via updateStep / scriptsPatches; never edit other nodes.',
          '- Keep the input/output port contract unchanged (requiredFields, media, cardinality). If a contract change is truly required, explain why in the summary.',
          '- Fix the real failure evidenced above; do not merely restate the same skill.',
          '',
        ];

  const palette = buildSkillPalette(params.skills, params.allowMeta);

  const nodes = params.graph.nodes.map((node) => `- ${describeNode(node)}`).join('\n');
  const scriptContext = describeEditableScripts(params.graph, params.scope);
  const edges = params.graph.edges
    .map((edge) => `- ${edge.id}: ${edge.source} -> ${edge.target} slot=${edge.slot} kind=${edge.kind}`)
    .join('\n');
  const shared = buildSharedContextForAgent(params.blackboard);

  const neighbours =
    context.neighbours.length === 0
      ? ''
      : `\nNeighbouring nodes (READ ONLY — you may report that they would break, but must not edit them):\n${context.neighbours
          .map((entry) => `- ${entry.summary}`)
          .join('\n')}`;

  return [
    'You are editing a typed bipartite workflow graph.',
    '',
    scopeLine,
    '',
    ...diagnosticsSection,
    ...diagnosisSection,
    'Nodes:',
    nodes === '' ? '(none)' : nodes,
    '',
    'Edges:',
    edges === '' ? '(none)' : edges,
    ...(scriptContext === '' ? [] : ['', scriptContext]),
    '',
    'Shared settings (cross-step params & assets; sensitive params show only key + filled state, never plaintext):',
    shared.summary,
    '',
    shared.usageGuide,
    'Proactively plan shared settings:',
    '- If the request carries a value reused across steps (brand name, tone, banned words, target account/URL, unified language/output rules), extract it into a setBlackboard param: put a value the user actually gave into `entries`; otherwise register it in `params` only and leave `entries` empty (secret:false). For passwords/keys/tokens mark `secret:true` and DO NOT write a value — leave it for the operator to fill in the shared-settings rail.',
    '- If the request needs a reusable reference file (reference image, brand logo, style guide, template doc), reuse an existing shared asset, or create a pending slot via setBlackboard `assetSlots` (uploaded:false, with a clear name/purpose).',
    '- In the relevant steps\' prompt/config, reference shared settings with {{param:key}} / {{asset:name}} instead of hardcoding them.',
    '- Never ask the user for a password, key or token in plaintext and never write a sensitive value into `entries`.',
    ...SET_BLACKBOARD_USAGE,
    '',
    describeAccountConnections(summarizeBrowserProfiles(params.browserProfiles ?? [])),
    '',
    describeEnvironmentVariables(params.environment ?? []),
    '',
    describeBrowserAccountEnvironments(params.accounts ?? []),
    ...(params.models === undefined
      ? []
      : [
          '',
          '模型选择（清单仅元数据；渠道地址与密钥在此不可见）：',
          describeModelsForAgent(params.models),
          '',
          describeStepModelBindings(params.graph),
        ]),
    ...describeMcpForStepEdit(params.mcpServers, params.mcpBoundTool),
    ...describeScopedStepMcpMount(params),
    '',
    ...MCP_STEP_SELECTION_GUIDANCE,
    '',
    '## 逐条步骤与串并行决策准则',
    ...ITEM_EXECUTION_GUIDANCE,
    neighbours,
    '',
    palette,
    '',
    'Reply with ONE JSON object and nothing else, in this exact shape:',
    '{',
    '  "summary": "one sentence in the operator\'s language describing what you changed",',
    '  "mutations": [ ... ]' + (params.scope.kind === 'subtree' ? ',' : ''),
    ...(params.scope.kind === 'subtree'
      ? ['  "scriptsPatches": [ { "nodeId": "...", "upsert": { "file.mjs": "完整源码" }, "delete": ["可选"] } ]']
      : []),
    '}',
    '',
    ...(params.scope.kind === 'subtree' ? [SSubtreeScriptRules, ''] : []),
    ...(params.scope.kind === 'subtree' ? ['Subtree linkage rules:', ...SUBTREE_LINKAGE_RULES, ''] : []),
    'Mutation shapes you may use:',
    ...graphMutationShapesForScope(params.scope.kind),
    '',
    'Hard rules:',
    ...GRAPH_MUTATION_HARD_RULES,
    '',
    ...STEP_PROVENANCE_RULES,
    '',
    ...OBJECTIVE_FIDELITY_RULES,
    '',
    ...PRIVATE_STEP_TUNING_RULES,
    '',
    ...REQUIRED_FIELDS_CONTRACT_RULES,
    '',
    'Well-formedness rules (the resulting graph is validated; a violation rejects the whole proposal):',
    '- The graph must contain at least one ENTRY artifact: an artifact node that no edge feeds (normally with a sourceInput) and that feeds a downstream step. Without one the graph cannot start running.',
    '- Every step must declare at least one input port AND be connected from an upstream artifact into that input port. A step with `inputs: []` and no incoming edge is an orphan the validator rejects.',
    '- A skill whose palette entry shows `in=[]` declares no input ports of its own. If you place such a skill in the pipeline you MUST add an input port to that step (dataType matching the upstream artifact) and connect an upstream artifact into it — do not leave `inputs: []`.',
    '- Wire each link as: entry artifact → step (artifact→step, slot = the step input port) → output artifact (step→artifact, slot = the step output port).',
    '- Browser steps: do NOT write a "no login" / "must not log in" prohibition into a step\'s `objective` unless the operator explicitly demands it. At runtime a login wall pauses the step for a human to log in and then continues; baking in that prohibition only deadlocks the step at the wall.',
    '',
    ...(params.scope.kind === 'subtree'
      ? []
      : [
          'Minimal end-to-end example — a complete, valid proposal; copy this shape (adapt skill/config as needed):',
          renderGraphMutationExample(),
          '',
        ]),
    ...(repair === undefined
      ? []
      : [
          'The previous proposal was REJECTED by the validator for this exact reason:',
          repair,
          'Fix that specific problem and return a COMPLETE replacement mutations array (not a diff, not only the changed nodes). Do not repeat the same mistake.',
          '',
        ]),
    SKILL_AUTHORING_RULES,
    '',
    ...(params.previousDraftSummary === undefined || params.previousDraftSummary === ''
      ? []
      : [
          'Previous valid draft (CONTINUE from this — repair it and return a COMPLETE replacement mutations array):',
          params.previousDraftSummary,
          '',
        ]),
    SKILL_CREATOR_METHODOLOGY,
    '',
    `Instruction: ${params.instruction}`,
  ].join('\n');
}

interface ParsedReply {
  summary: string;
  mutations: GraphMutation[];
  /** Issue #83 2A: raw filename-scoped script patches (validated later, subtree only). */
  scriptsPatches?: unknown;
  /** Set when the reply could not be parsed as a JSON proposal object. */
  error?: 'no_json' | 'invalid_json';
}

/**
 * Parse the model's reply.
 *
 * A reply that is not JSON is reported as a parse error, not silently turned into an empty
 * proposal: the caller distinguishes a truncated/malformed reply from a complete "no change"
 * so the user sees the real reason.
 */
function parseAgentReply(raw: string): ParsedReply {
  const trimmed = raw.trim();
  const fenced = /^```(?:json)?\s*\n([\s\S]*?)\n?```$/u.exec(trimmed);
  const body = fenced?.[1] === undefined ? trimmed : fenced[1].trim();
  const start = body.indexOf('{');
  const end = body.lastIndexOf('}');
  if (start < 0 || end <= start) {
    return {
      summary: 'The agent did not return a usable change.',
      mutations: [],
      error: 'no_json',
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(body.slice(start, end + 1));
  } catch {
    return {
      summary: 'The agent returned malformed JSON, so nothing was proposed.',
      mutations: [],
      error: 'invalid_json',
    };
  }

  if (typeof parsed !== 'object' || parsed === null) {
    return { summary: 'The agent returned no change.', mutations: [] };
  }
  const record = parsed as Record<string, unknown>;
  const summary = typeof record['summary'] === 'string' ? record['summary'] : 'Proposed change';
  const rawMutations = Array.isArray(record['mutations']) ? record['mutations'] : [];
  return {
    summary,
    mutations: rawMutations as GraphMutation[],
    ...(record['scriptsPatches'] === undefined
      ? {}
      : { scriptsPatches: record['scriptsPatches'] }),
  };
}

/** Mutation kinds that only make sense on a step node; applying them to an artifact throws. */
const STEP_TARGETED_MUTATION_KINDS: ReadonlySet<string> = new Set([
  'updateStep',
  'forkSkillVariant',
  'promoteVariantToSkill',
  'exportLightToSkill',
]);

/** Mutation kinds that only make sense on an artifact node. */
const ARTIFACT_TARGETED_MUTATION_KINDS: ReadonlySet<string> = new Set([
  'updateArtifactType',
  'setApproval',
  'setSourceInput',
]);

/**
 * The node ids a subtree scope may edit: the root plus everything reachable from it over data
 * edges. Computed server-side so the client's `editableNodeIds` never widens authority, and so
 * an upstream node or unrelated branch can never be edited through a subtree request.
 */
export function subtreeEditableNodeIds(graph: GraphIR, rootNodeId: string): Set<string> {
  const existing = new Set(graph.nodes.map((node) => node.id));
  const editable = new Set<string>();
  for (const id of collectDataDownstream(graph, [rootNodeId])) {
    if (existing.has(id)) editable.add(id);
  }
  return editable;
}

/** The node kind a mutation kind can legally target, or `null` when it is kind-agnostic. */
export function mutationTargetNodeType(kind: string): 'step' | 'artifact' | null {
  if (STEP_TARGETED_MUTATION_KINDS.has(kind)) return 'step';
  if (ARTIFACT_TARGETED_MUTATION_KINDS.has(kind)) return 'artifact';
  return null;
}

/**
 * Whether a node-scoped mutation fits the target node's actual kind. A `forkSkillVariant` on
 * an artifact, for example, would throw `requireStep` only at apply time — rejecting it here
 * keeps a bad proposal out of the graph instead of surfacing an English 500.
 */
export function mutationFitsNodeType(graph: GraphIR, nodeId: string, kind: string): boolean {
  const required = mutationTargetNodeType(kind);
  if (required === null) return true;
  const node = graph.nodes.find((candidate) => candidate.id === nodeId);
  if (node === undefined) return false;
  return node.nodeType === required;
}

/**
 * Issue #83 1B: report a subtree-scope overreach in a linkage proposal.
 *
 * Under `scope.kind === 'subtree'` the model may only update existing nodes *in place* inside
 * the server-computed editable subtree (`SUBTREE_MUTATION_KINDS` + target in set).
 * `sanitizeMutations` / `sanitizeScriptsPatches` still filter out-of-scope entries for safety,
 * but a round that asked for `removeNode` + `addArtifact` + rewire, or edited an upstream node
 * / script, must not quietly continue with the leftover in-scope edits — that is exactly how a
 * 1-warning graph became 2 warnings while still reporting `validation ok`. This function turns
 * such a batch into a repairable Chinese reason so the model is told the correct in-place shape.
 *
 * Returns `null` for every other scope, so node/graph behaviour is untouched.
 */
export function detectSubtreeScopeViolation(
  mutations: readonly GraphMutation[],
  scope: AgentScope,
  options: { graph?: GraphIR; rawScriptsPatches?: unknown } = {},
): string | null {
  if (scope.kind !== 'subtree') return null;
  const editable =
    options.graph === undefined
      ? undefined
      : subtreeEditableNodeIds(options.graph, scope.rootNodeId);
  const forbidden: string[] = [];
  const outOfScopeTargets: string[] = [];
  const kindMismatches: string[] = [];
  for (const mutation of mutations) {
    if (typeof mutation !== 'object' || mutation === null) continue;
    const kind = (mutation as { kind?: unknown }).kind;
    if (typeof kind !== 'string') continue;
    if (!SUBTREE_MUTATION_KINDS.has(kind)) {
      if (!forbidden.includes(kind)) forbidden.push(kind);
      continue;
    }
    if (editable === undefined) continue;
    const target = (mutation as { nodeId?: unknown }).nodeId;
    if (typeof target !== 'string' || target.trim() === '' || !editable.has(target)) {
      const label = typeof target === 'string' && target.trim() !== '' ? `「${target}」` : '（缺少 nodeId）';
      outOfScopeTargets.push(`${kind}${label}`);
      continue;
    }
    // In-subtree but the verb does not fit the target's node kind (e.g. updateArtifactType on a
    // step, updateStep on an artifact). `sanitizeMutations` would silently drop it; instead this
    // is a repair-worthy shape error so the model does not keep a half-applied batch.
    if (options.graph !== undefined && !mutationFitsNodeType(options.graph, target, kind)) {
      const required = mutationTargetNodeType(kind);
      kindMismatches.push(
        `${kind} 目标「${target}」类型不匹配（该操作只能作用于${required === 'step' ? '步骤' : '产物'}节点）`,
      );
    }
  }
  const outOfScopeScripts: string[] = [];
  if (editable !== undefined && Array.isArray(options.rawScriptsPatches)) {
    for (const entry of options.rawScriptsPatches) {
      if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) continue;
      const nodeId = (entry as Record<string, unknown>)['nodeId'];
      if (typeof nodeId !== 'string' || nodeId.trim() === '') continue;
      if (!editable.has(nodeId.trim())) outOfScopeScripts.push(nodeId.trim());
    }
  }
  if (
    forbidden.length === 0 &&
    outOfScopeTargets.length === 0 &&
    outOfScopeScripts.length === 0 &&
    kindMismatches.length === 0
  ) {
    return null;
  }
  const parts: string[] = [];
  if (forbidden.length > 0) parts.push(`禁止的图级结构改动：${forbidden.join('、')}`);
  if (outOfScopeTargets.length > 0) parts.push(`越权修改子树外节点：${outOfScopeTargets.join('、')}`);
  if (outOfScopeScripts.length > 0) parts.push(`越权修改子树外脚本：${outOfScopeScripts.join('、')}`);
  if (kindMismatches.length > 0) parts.push(`动词与节点类型不匹配：${kindMismatches.join('、')}`);
  return `子树对齐只允许原地更新根「${scope.rootNodeId}」及其下游子图内的已有节点（updateStep / updateArtifactType / forkSkillVariant / setApproval / setSourceInput），不得改动上游或无关旁路节点，也不得新增/删除节点、改连线或改黑板。本轮提交存在：${parts.join('；')}。请只在该子树内原地更新：用 updateArtifactType 给产物补 requiredFields、用 updateStep 补下游 inputs，并同步更新已有自动化脚本。`;
}

/**
 * Drop anything the mutation layer would reject outright, and anything out of scope.
 *
 * Scope filtering happens here rather than in the prompt alone: a model that ignores its
 * instructions must not be able to widen its own authority.
 *
 * Exported so the streaming chat endpoint reuses this exact filter instead of writing a
 * second definition of "which proposals are in scope".
 */
export function sanitizeMutations(
  mutations: readonly GraphMutation[],
  graph: GraphIR,
  scope?: AgentScope,
  secretKeys?: Iterable<string>,
): GraphMutation[] {
  const allowed = new Set(graph.nodes.map((node) => node.id));
  const subtreeEditable =
    scope?.kind === 'subtree' ? subtreeEditableNodeIds(graph, scope.rootNodeId) : undefined;
  const result: GraphMutation[] = [];
  // Accumulate secret keys *across* the batch (P1-4): a model that splits `secret:true` in one
  // `setBlackboard` and the plaintext entry in a later one must not slip past the check. Mirror
  // the merge semantics: a param marked `secret:true` adds its key, `secret:false` downgrades.
  const activeSecretKeys = new Set<string>(secretKeys ?? []);

  for (const mutation of mutations) {
    if (typeof mutation !== 'object' || mutation === null) continue;
    // Never let a login-state / encrypted-blob / process.env field ride into a draft through
    // the one-shot path: drop the whole mutation like any other malformed shape.
    if (findForbiddenAgentPayload(mutation, { actionIntent: false }) !== null) continue;
    const kind = (mutation as { kind?: unknown }).kind;
    if (typeof kind !== 'string') continue;

    // A node-scoped edit uses an explicit allow-list: only single-node change verbs that
    // name exactly this node survive. Graph-level verbs — add/remove nodes, rewire, edit
    // the blackboard — are rejected regardless of their fields. Checked before the
    // add-node branch below so a node edit can never widen `allowed` or the draft itself.
    if (scope !== undefined && scope.kind === 'node') {
      if (!NODE_SCOPED_MUTATION_KINDS.has(kind)) continue;
      const target = (mutation as { nodeId?: unknown }).nodeId;
      if (typeof target !== 'string' || target !== scope.nodeId) continue;
    }

    // A subtree linkage edit (Issue #83) is the same allow-list plus two extra constraints:
    // the target must be inside the server-computed editable set, and the verb must fit the
    // node's actual kind (a `forkSkillVariant` points a step, an `updateArtifactType` an
    // artifact). Both are enforced here so neither the one-shot nor the streaming path can
    // widen past the subtree or reach an upstream / unrelated branch.
    if (scope !== undefined && scope.kind === 'subtree') {
      if (!SUBTREE_MUTATION_KINDS.has(kind)) continue;
      const target = (mutation as { nodeId?: unknown }).nodeId;
      if (typeof target !== 'string' || subtreeEditable === undefined || !subtreeEditable.has(target)) {
        continue;
      }
      if (!mutationFitsNodeType(graph, target, kind)) continue;
    }

    // A proposal may build its own context: on a blank canvas the nodes and the edges
    // between them all arrive in one list, and a `connect` names ids that only the
    // preceding `addArtifact`/`addStep` in *this* proposal created. Checking every edge
    // against the graph as it stands before the proposal therefore dropped all of them —
    // "generate a workflow from one sentence" produced nodes with no connections.
    if (kind === 'addArtifact' || kind === 'addStep') {
      const added = (mutation as { node?: { id?: unknown } }).node?.id;
      if (typeof added === 'string') allowed.add(added);
    }

    if (kind === 'removeNode' || kind === 'updateArtifactType' || kind === 'updateStep') {
      const nodeId = (mutation as { nodeId?: unknown }).nodeId;
      if (typeof nodeId !== 'string' || !allowed.has(nodeId)) continue;
    }
    if (kind === 'connect') {
      const edge = (mutation as { edge?: { source?: unknown; target?: unknown } }).edge;
      if (
        edge === undefined ||
        typeof edge.source !== 'string' ||
        typeof edge.target !== 'string' ||
        !allowed.has(edge.source) ||
        !allowed.has(edge.target)
      ) {
        continue;
      }
    }
    // `setBlackboard` carries shared-settings state that lives outside the graph, so it has
    // its own field-level contract. A malformed payload is dropped here rather than persisted;
    // this is the one-shot analogue of the streaming `validateMutationStructure` check.
    if (kind === 'setBlackboard') {
      if (
        validateSetBlackboardShape(mutation as Record<string, unknown>, {
          secretKeys: activeSecretKeys,
        }) !== null
      ) {
        continue;
      }
      // Only after the shape passes: fold this batch's secret declarations into the running set
      // so a later mutation cannot write a plaintext entry for a key declared secret here.
      const params = (mutation as { params?: unknown }).params;
      if (Array.isArray(params)) {
        for (const candidate of params) {
          if (typeof candidate !== 'object' || candidate === null) continue;
          const entry = candidate as { key?: unknown; secret?: unknown };
          if (typeof entry.key !== 'string') continue;
          if (entry.secret === true) activeSecretKeys.add(entry.key);
          else if (entry.secret === false) activeSecretKeys.delete(entry.key);
        }
      }
    }
    result.push(mutation);
  }

  return result;
}

/**
 * Report what the proposal would break in the *rest* of the graph.
 *
 * This is the agent's answer to "does fixing this node break its neighbour?". It computes
 * the resulting graph, then names every incompatible connection the proposal would create,
 * so the operator can choose to widen the scope instead of discovering the damage at run
 * time.
 *
 * Exported alongside `sanitizeMutations` so the streaming chat tool previews the same
 * conflicts the one-shot agent reports.
 */
export function collectConflicts(
  graph: GraphIR,
  mutations: readonly GraphMutation[],
  scope: AgentScope,
): string[] {
  if (mutations.length === 0) return [];

  let next: GraphIR;
  try {
    // Previewed with the same primitive the client will apply, so a conflict reported here
    // is a conflict the apply will actually produce.
    next = applyMutations(graph, mutations).graph;
  } catch (error) {
    return [error instanceof Error ? error.message : String(error)];
  }

  const scopeIds =
    scope.kind === 'node'
      ? new Set([scope.nodeId])
      : scope.kind === 'subtree'
        ? subtreeEditableNodeIds(next, scope.rootNodeId)
        : new Set(next.nodes.map((node) => node.id));

  const conflicts: string[] = [];
  for (const diagnostic of validateTypes(next)) {
    if (diagnostic.state !== 'incompatible') continue;
    const edge = next.edges.find((candidate) => candidate.id === diagnostic.edgeId);
    if (edge === undefined) continue;
    // A conflict *inside* the edited scope is the edit's own problem, which the normal
    // type diagnostics already show. Only damage outside the scope is a conflict.
    if (scopeIds.has(edge.source) && scopeIds.has(edge.target)) continue;
    conflicts.push(diagnostic.message);
  }
  return conflicts;
}

/** Media kinds an artifact or port can carry; used by the prompt builder's palette. */
export const MEDIA_KINDS: readonly MediaKind[] = [
  'markdown',
  'text',
  'json',
  'image',
  'audio',
  'video',
  'bundle',
];

/** The transform ops a light step may name, for the prompt builder. */
export const TRANSFORM_OPS: readonly LightTransformOp[] = [
  'extract_fields',
  'merge_inputs',
  'format_transform',
];

/** Exported for the routes' palette response, so the drawer and the prompt agree. */
export function describeDataType(dataType: DataTypeSpec): string {
  const parts = [`${dataType.media}/${dataType.cardinality}`];
  if (dataType.semanticTag !== undefined) parts.push(`tag=${dataType.semanticTag}`);
  if (dataType.requiredFields !== undefined) {
    parts.push(`fields=${Object.keys(dataType.requiredFields).join(',')}`);
  }
  return parts.join(' ');
}

/** Every artifact with an explicit human checkpoint, for the canvas' approval badges. */
export function approvalArtifacts(graph: GraphIR): ArtifactNode[] {
  return artifactNodes(graph).filter((node) => node.requiresApproval === true);
}

/** Every step that consumes a given artifact, for the linking panel. */
export function consumingSteps(graph: GraphIR, artifactId: string): StepNode[] {
  return consumersOf(graph, artifactId);
}

/** Every step in the graph, for callers that only need the executable half. */
export function allSteps(graph: GraphIR): StepNode[] {
  return stepNodes(graph);
}
