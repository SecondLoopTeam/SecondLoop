import type {
  AcceptSkillEvolutionProposalRequest,
  AcceptSkillEvolutionProposalResponse,
  AgentMutateResponse,
  AgentScope,
  ArtifactPreviewResponse,
  BlackboardSnapshot,
  BlackboardSnapshotV2,
  BrowserProfileSummary,
  FieldChange,
  GetSkillEvolutionStateResponse,
  GraphIR,
  GraphDiff,
  GraphMutation,
  MutateWorkbenchResponse,
  RejectSkillEvolutionProposalResponse,
  RestoreSkillEvolutionRequest,
  RestoreSkillEvolutionResponse,
  SecretRef,
  SkillSummary,
  StepModelIndex,
  StepNode,
  TypeDiagnostic,
  UndoWorkbenchResponse,
  WorkbenchState,
} from '@secondloop/core';
import type { MediaKind } from '@secondloop/core';
import {
  MEDIA_MIME_TYPES,
  MutationError,
  ProvenanceError,
  SKILL_EVOLUTION_ROUTES,
  SKILL_PROPOSAL_ORIGINS,
  SKILL_VERSION_ORIGINS,
  applyMutations,
  assertNoRemoveReaddSameNode,
  canRun,
  computeSkillVersionId,
  skillVariantHash,
  dropArtifactOnlyMutationsOnSteps,
  enforceStepProvenance,
  isStepNode,
  mergeSharedSettings,
  normalizeBlackboard,
  projectStepFieldDiff,
  validateGraph,
  validateTypes,
} from '@secondloop/core';
import type { Hono } from 'hono';
import type { Dependencies } from './deps.js';
import {
  ProposalNotFound,
  ProposalNotPending,
  ProposalReviewError,
  SkillEvolutionGateError,
  bindSkillEvolutionDeps,
  buildSkillVariantOverride,
  computeSkillEvolutionState,
  evaluateStaticGates,
  evaluateSyntaxGate,
  getSkillEvolutionRecord,
  latestAppliedSkillEvolutionProposal,
  listSkillEvolutionRecords,
  loadSkillEvolutionNodeState,
  loadSkillEvolutionProposal,
  markSkillEvolutionProposalsRead,
  setSkillEvolutionProposalStatus,
  toSkillEvolutionProposalView,
} from './skill-evolve-guard.js';
import type { SkillEvolutionGateFailure } from './skill-evolve-guard.js';
import type { SkillVariantPackage } from '@secondloop/core';
import type { SkillVariantApplySummary, SkillVersionOrigin } from '@secondloop/core';
import { applyScriptsPatches, variantGateCandidates, type ScriptsPatch } from './linkage-scripts.js';
import { planDeterministicFieldSyncDetailed, planStepOutputSync } from './linkage-sync.js';
import { computeStepDefinitionFingerprint } from './skill-evolution-fingerprint.js';
import {
  ActiveFallbackRequiredError,
  SkillVersionNotFoundError,
  SkillVersionPointerConflictError,
  SkillVersionTransitionError,
  TrialIneligibleError,
  TrialNotFoundError,
  TrialRequestError,
  backfillHistoricalAppliedProposals,
  decorateVersionNodeStates,
  ensureStableVersionForRollback,
  healDivergedPointers,
  isOptionalVersionSchemaError,
  applyVariantsWithPointer,
  listSkillVersionsWithStats,
  promoteVersion,
  registerVersionCandidate,
  retireVersion,
  rollbackToVersion,
  sanitizeSkillVersionSummary,
  syncPointersToDraft,
} from './skill-version-state.js';
import {
  listSkillVersionTrials,
  reconcileActiveTrials,
  reconcileTrialProgress,
  startSkillVersionTrial,
} from './skill-version-trial.js';
import { and, asc, eq } from 'drizzle-orm';
import { artifacts } from '@secondloop/db/schema';
import { listSkillCatalog, listSkills } from './skills.js';
import {
  loadAgentModelContext,
  proposeMutations,
  stripAgentModelSlots,
  summarizeBrowserAccounts,
  summarizeEnvironmentVariables,
} from './agent.js';
import {
  findForbiddenAgentPayload,
  validateEnvBindingKinds,
  validateProposalAccountBindings,
  validateSetBlackboardShape,
  validateStepConfigForAgent,
} from './graph-mutation-contract.js';
import type { BrowserAccountSummary, EnvironmentVariableSummary } from './agent.js';

/**
 * The draft-editing half of the control plane.
 *
 * Every edit lands through `applyMutations`, so a hand-drawn connection and an agent's
 * proposed batch go through one implementation of "what a legal change is". The HTTP layer
 * adds three things the pure function cannot know: the compare-and-set revision, the undo
 * push, and the promotion write that touches `skills/`.
 */

export interface MutationContext {
  deps: Dependencies;
}

export class RevisionConflict extends Error {
  readonly revision: number;
  /**
   * Which kind of "did not move" this was.
   *
   * `nothing_to_undo` / `nothing_to_redo` are not conflicts at all: the caller held the
   * right revision and simply asked to move past the end of the stack in that direction.
   * All three still answer 409, but the body has to tell them apart or the client can only
   * ever say "reload", which fixes nothing when the cursor is already at the end.
   */
  readonly reason: 'revision_conflict' | 'nothing_to_undo' | 'nothing_to_redo';

  constructor(
    revision: number,
    reason: 'revision_conflict' | 'nothing_to_undo' | 'nothing_to_redo' = 'revision_conflict',
  ) {
    super(reason);
    this.name = 'RevisionConflict';
    this.revision = revision;
    this.reason = reason;
  }
}

export class DraftMissing extends Error {
  constructor() {
    super('no draft');
    this.name = 'DraftMissing';
  }
}

/**
 * Which workflow a request is about.
 *
 * An explicit `graphId` wins. Without one the answer is the workspace's most recently
 * updated workflow, which is what keeps an old bookmark to a bare `/workbench` pointing at
 * something real instead of 404ing after multi-workflow landed.
 */
export async function resolveGraphId(
  deps: Dependencies,
  requested: string | undefined,
): Promise<string | null> {
  if (requested !== undefined && requested !== '') return requested;
  const latest = await deps.workflows.latest(deps.config.workspaceId);
  return latest === null ? null : latest.graphId;
}

/**
 * Read the operator's real website-account connections for the model's context.
 *
 * Shared by every agent entry point (one-sentence build, streaming chat, the drawer's
 * one-shot mutate) so they all tell the model the same thing: which real profileKey a
 * browser step may bind. A missing store (hand-built deps in tests) or a listing failure
 * yields none rather than failing the caller — account context is a convenience.
 */
export async function readBrowserProfiles(deps: Dependencies): Promise<BrowserProfileSummary[]> {
  const store = deps.browserProfileStore;
  if (store === undefined) return [];
  try {
    return await store.listProfiles(deps.config.workspaceId, deps.config.actorId);
  } catch {
    return [];
  }
}

/**
 * Redacted env-var / named-account metadata for the builder prompt (Issue #47 WP-INT).
 *
 * Shared by the drawer's one-shot mutate and the direct `/workbench/mutations` 3A gate so both
 * see the same metadata. A missing port (hand-built test deps) leaves the field absent, which
 * keeps `validateProposalAccountBindings` and the prompt builder on their legacy path.
 */
export async function loadEnvironmentAndAccountSummaries(deps: Dependencies): Promise<{
  environment?: EnvironmentVariableSummary[];
  accounts?: BrowserAccountSummary[];
}> {
  const environmentPort = deps.environment;
  const accountPort = deps.browserAccount;
  const [environment, accounts] = await Promise.all([
    environmentPort === undefined
      ? Promise.resolve<EnvironmentVariableSummary[] | undefined>(undefined)
      : environmentPort.list().then((rows) => summarizeEnvironmentVariables(rows)),
    accountPort === undefined
      ? Promise.resolve<BrowserAccountSummary[] | undefined>(undefined)
      : accountPort.list().then((rows) => summarizeBrowserAccounts(rows)),
  ]);
  return {
    ...(environment === undefined ? {} : { environment }),
    ...(accounts === undefined ? {} : { accounts }),
  };
}

export async function loadDraft(
  deps: Dependencies,
  requestedGraphId?: string,
): Promise<WorkbenchState> {
  const graphId = await resolveGraphId(deps, requestedGraphId);
  if (graphId === null) throw new DraftMissing();
  const draft = await deps.workbench.load(deps.config.workspaceId, graphId);
  if (draft === null) throw new DraftMissing();
  // Every read path normalises the snapshot to V2 so v1 drafts / templates / fixtures with
  // only `entries` + `assetUris` come back complete (params/assets/secretRefs populated).
  const blackboard = await reconcileSecretFilled(deps, normalizeBlackboard(draft.blackboard));
  return {
    graph: draft.graph,
    blackboard,
    positions: draft.positions,
    revision: draft.revision,
    canUndo: await deps.workbench.canUndo(deps.config.workspaceId, graphId),
    canRedo: await deps.workbench.canRedo(deps.config.workspaceId, graphId),
  };
}

/**
 * Align a normalised snapshot's secret pointers with the live vault (Issue #33 §1.4).
 *
 * A draft can carry a pointer whose vault row was deleted — most often after Undo resurrects a
 * `secretRefs` entry the operator had already deleted. `reveal` already degrades such a ref to
 * `{value:null}`; without this reconciliation the snapshot would keep claiming `filled:true`,
 * so `evaluatePreflight` would stay silent about the now-missing value. Here every pointer is
 * re-described and downgraded to `filled:false` when the vault has no live row. Hand-built
 * deps with no vault skip this, leaving the snapshot unchanged.
 */
export async function reconcileSecretFilled(
  deps: Dependencies,
  blackboard: BlackboardSnapshotV2,
): Promise<BlackboardSnapshotV2> {
  const vault = deps.secretVault;
  if (vault === undefined) return blackboard;
  const keys = Object.keys(blackboard.secretRefs);
  if (keys.length === 0) return blackboard;
  const secretRefs: Record<string, SecretRef> = { ...blackboard.secretRefs };
  let changed = false;
  for (const key of keys) {
    const ref = secretRefs[key];
    if (ref === undefined) continue;
    const description = await vault.describe(deps.config.workspaceId, ref.vaultId);
    const filled = description !== null && description.filled === true;
    if (ref.filled !== filled) {
      secretRefs[key] = { ...ref, filled };
      changed = true;
    }
  }
  return changed ? { ...blackboard, secretRefs } : blackboard;
}

/**
 * Issue #83 2A: run the synchronous static gate (Gate 1 syntax + Gate 2 sensitive) over every
 * variant-touching mutation in a batch. Gate 3 (a container self-test) is intentionally NOT run
 * here — this is the fast pre-write check, not the evolution self-test.
 */
export async function assertScriptsPassStaticGates(
  graph: GraphIR,
  mutations: readonly GraphMutation[],
): Promise<void> {
  // P2-4: one candidate extractor shared with the step-edit runner (including the addStep
  // variant branch), so the fast gate can never drift from what will actually be written.
  const failures: SkillEvolutionGateFailure[] = [];
  for (const candidate of variantGateCandidates(graph, mutations)) {
    failures.push(...(await evaluateStaticGates(candidate.proposed, undefined, candidate.previousVariant)));
  }
  if (failures.length > 0) throw new SkillEvolutionGateError(failures);
}

/**
 * Issue #146: collect every step node whose variant package changed between the pre- and
 * post-apply graphs, as targets for the unified version/pointer apply service.
 */
function collectVariantApplyTargets(
  before: GraphIR,
  after: GraphIR,
): Array<{
  nodeId: string;
  variant: SkillVariantPackage;
  contentHash: string;
  node: StepNode;
  summary?: string;
}> {
  const targets: Array<{
    nodeId: string;
    variant: SkillVariantPackage;
    contentHash: string;
    node: StepNode;
    summary?: string;
  }> = [];
  for (const afterNode of after.nodes) {
    if (afterNode.nodeType !== 'step' || afterNode.skillRef?.variant === undefined) continue;
    const beforeNode = before.nodes.find((node) => node.id === afterNode.id);
    if (beforeNode === undefined || beforeNode.nodeType !== 'step') continue;
    const beforeVariant = beforeNode.skillRef?.variant;
    const afterVariant = afterNode.skillRef.variant;
    const afterHash = skillVariantHash(afterVariant);
    const beforeHash = beforeVariant === undefined ? undefined : skillVariantHash(beforeVariant);
    if (beforeHash === afterHash) continue;
    targets.push({
      nodeId: afterNode.id,
      variant: {
        skillMarkdown: afterVariant.skillMarkdown ?? '',
        scripts: { ...(afterVariant.scripts ?? {}) },
      },
      contentHash: afterHash,
      node: beforeNode,
    });
  }
  return targets;
}

/**
 * Apply a batch, optionally as a dry run.
 *
 * A dry run computes the same diff and the same diagnostics and then throws the result
 * away. It is deliberately the *same* code path: a preview that ran a cheaper
 * approximation would show the operator something the real apply does not do.
 */
export async function mutateDraft(
  deps: Dependencies,
  params: {
    mutations: GraphMutation[];
    baseRevision: number;
    dryRun?: boolean;
    label?: string;
    graphId?: string;
    /** `'agent'` marks a single-step AI proposal; `'user'` (default) is the operator's own edit. */
    origin?: 'agent' | 'user';
    /** Issue #83 2A: filename-scoped script patches merged into the batch's variant writes. */
    scriptsPatches?: ScriptsPatch[];
    /**
     * Issue #146: explicit source origin for any skill version this batch registers. When omitted
     * it derives from `origin` (`agent`→`step_edit`, `user`→`manual_edit`).
     */
    variantOrigin?: SkillVersionOrigin;
    /**
     * Issue #146: internal callers that already own version/pointer handling (promote/retire/
     * rollback/restore) set this so `mutateDraft` does not run the unified apply service again.
     */
    skipVariantSync?: boolean;
    /**
     * Issue #152: optional human-readable summary of this batch's change. Sanitised and truncated
     * to ≤ 300 code points, then written to `skill_versions.summary` for every variant this batch
     * registers, so the manual `/workbench/mutations` apply records the same real summary as the
     * automatic-apply path.
     */
    changeSummary?: string;
  },
): Promise<MutateWorkbenchResponse & { applySummary?: SkillVariantApplySummary }> {
  const graphId = await resolveGraphId(deps, params.graphId);
  if (graphId === null) throw new DraftMissing();
  const draft = await deps.workbench.load(deps.config.workspaceId, graphId);
  if (draft === null) throw new DraftMissing();
  if (draft.revision !== params.baseRevision) throw new RevisionConflict(draft.revision);

  // P1-1: a client posting mutations straight to `/workbench/mutations` bypasses the agent
  // proposal path, so enforce the same hard payload + step-config gates here.
  const forbidden = findForbiddenAgentPayload(params.mutations, { actionIntent: false });
  if (forbidden !== null) throw new Error(forbidden.reason);
  for (const mutation of params.mutations) {
    const config =
      mutation.kind === 'addStep'
        ? (mutation as { node?: { config?: unknown } }).node?.config
        : mutation.kind === 'updateStep'
          ? (mutation as { patch?: { config?: unknown } }).patch?.config
          : undefined;
    if (config !== undefined) {
      const configError = validateStepConfigForAgent(config);
      if (configError !== null) throw new Error(configError);
    }
  }

  const origin = params.origin ?? 'user';
  // Issue #82 §2: when the caller marks the batch agent-originated, re-run the SAME protection
  // chain the proposer ran, so a client posting the AI's mutations straight to
  // `/workbench/mutations` cannot bypass it: drop unwritable model slot writes
  // (`user_selected` / invalid), enforce public-step provenance (auto-fork base steps, reject
  // meta), then apply as `origin: 'agent'`. Preview and apply share this one gate, so a clean
  // preview is exactly a landable batch.
  let modelIndex: StepModelIndex | undefined;
  let agentGatedMutations = params.mutations;
  let modelNotices: string[] | undefined;
  if (origin === 'agent') {
    const modelContext = await loadAgentModelContext(deps.catalog);
    modelIndex = modelContext.index;
    // P1-5/P0-1: apply the SAME pre-gates the proposer runs (drop artifact-only verbs that strict
    // apply rejects, and refuse a delete+recreate of the same node) so nothing can differ between
    // the preview and the real apply.
    const preGated = dropArtifactOnlyMutationsOnSteps(draft.graph, params.mutations);
    // Issue #83 P1-4: a linkage/single-step AI batch must never promote/export a skill package:
    // those write `skills/` after the save and undoDraft cannot roll them back.
    const promotionVerb = preGated.find(
      (mutation) =>
        mutation.kind === 'promoteVariantToSkill' || mutation.kind === 'exportLightToSkill',
    );
    if (promotionVerb !== undefined) {
      throw new Error(
        'AI 修改不允许 promoteVariantToSkill / exportLightToSkill 自动写入公共技能目录；请在步骤抽屉中手动确认后再执行。',
      );
    }
    assertNoRemoveReaddSameNode(preGated);
    const { mutations: stripped, notices } = stripAgentModelSlots(
      draft.graph,
      preGated,
      modelIndex,
    );
    let gated = stripped;
    try {
      const { provenanceSkills } = await listSkillCatalog(deps.config.skillsRoot);
      gated = enforceStepProvenance(stripped, {
        skills: provenanceSkills,
        allowMeta: false,
        graph: draft.graph,
      }).mutations;
    } catch (error: unknown) {
      if (error instanceof ProvenanceError) throw new Error(error.message);
      throw error;
    }
    agentGatedMutations = gated;
    // P1-4: surface which `user_selected` slots were protected so the drawer can render the
    // 「已保护你的手动指定模型」 notice instead of silently showing no change.
    if (notices.length > 0) modelNotices = notices;
  }

  // Issue #83 2A: merge each filename patch onto the node's current variant scripts (so a file
  // nobody names is preserved), then gate the effective package before anything is applied.
  const workingMutations = applyScriptsPatches(
    agentGatedMutations,
    params.scriptsPatches,
    draft.graph,
  );
  await assertScriptsPassStaticGates(draft.graph, workingMutations);

  const applyOptions =
    origin === 'agent'
      ? { origin: 'agent' as const, ...(modelIndex === undefined ? {} : { modelIndex }) }
      : undefined;
  const applied = applyMutations(draft.graph, workingMutations, applyOptions);

  // Issue #83 §2: fold purely-additive output-field syncs into the same batch. The planner is
  // conservative — a removal, rename, media/cardinality change or broken downstream dependency
  // yields no extra mutation, leaving the mismatch for the AI linkage path instead of faking it.
  const fieldSync = planDeterministicFieldSyncDetailed(draft.graph, applied.graph, workingMutations);
  // Issue #83 P2-3: keep `step.outputs` in lockstep with an `updateStep.patch.variant` that did
  // not also pass `patch.outputs`, so the runtime and canvas never read diverging ports.
  const outputSync = planStepOutputSync(applied.graph, workingMutations);
  const extraMutations = [...outputSync, ...fieldSync.mutations];
  const combinedMutations =
    extraMutations.length === 0 ? workingMutations : [...workingMutations, ...extraMutations];
  const finalApply =
    extraMutations.length === 0
      ? applied
      : applyMutations(draft.graph, combinedMutations, applyOptions);

  // `setBlackboard` is the one mutation whose payload lives outside the graph, so
  // `applyMutations` can only flag it (`diff.blackboardChanged`) and the values have to be
  // merged here. Leaving that to the caller's `draft.blackboard` made the mutation a no-op:
  // the operator's entries were accepted with a new revision and silently dropped, and the
  // next run read the old blackboard — a skill that reads `topic` from it answered
  // `{"error":"no topic"}` against a blackboard the UI said had one.
  const baseBlackboard = normalizeBlackboard(draft.blackboard);
  const blackboard = applied.diff.blackboardChanged
    ? mergeBlackboard(baseBlackboard, workingMutations)
    : baseBlackboard;

  // Promotion and export write a skill package. They are part of the same batch so a
  // preview can show "this will create skill X" before anything touches disk.
  const promotions = workingMutations.filter(
    (mutation) => mutation.kind === 'promoteVariantToSkill' || mutation.kind === 'exportLightToSkill',
  );

  const diagnostics = validateTypes(finalApply.graph);
  const run = canRun(finalApply.graph);
  const graphIssues = validateGraph(finalApply.graph);
  const issues = graphIssues.map((issue) => issue.message);
  const autoSynced =
    fieldSync.autoSynced.length === 0 ? undefined : fieldSync.autoSynced;

  // Issue #82: for an agent-originated batch, attach the field-level before/after projection
  // that the single-step drawer renders. The operator's own edits keep the raw diff only.
  const fieldChanges =
    origin === 'agent'
      ? projectEditedStepFieldChanges(
          draft.graph,
          finalApply.graph,
          finalApply.diff,
          diagnostics,
          combinedMutations,
        )
      : undefined;

  // 3A direct-submit gate (Issue #47 WP-INT): a client that posts mutations straight to
  // `/workbench/mutations` bypasses the agent's own proposal check, so enforce the same
  // "never leave a browser step unbound on a multi-account site" rule here. Only step-touching
  // batches need the account metadata, so an edge/artifact-only edit skips the extra reads.
  const touchesStep = workingMutations.some(
    (mutation) => mutation.kind === 'addStep' || mutation.kind === 'updateStep',
  );
  if (touchesStep) {
    const { accounts, environment } = await loadEnvironmentAndAccountSummaries(deps);
    // P0-1 #3: a step binding may not relabel a real secret as plain.
    const envKindError = validateEnvBindingKinds(workingMutations, environment);
    if (envKindError !== null) throw new Error(envKindError);
    if (accounts !== undefined && accounts.length > 0) {
      const skills = await listSkills(deps.config.skillsRoot);
      const violations = validateProposalAccountBindings({
        graph: draft.graph,
        mutations: workingMutations,
        accounts,
        skills,
      });
      if (violations.length > 0) {
        throw new Error(
          `浏览器步骤需要先指定要使用的网站账号：${violations
            .map((violation) => violation.error)
            .join('；')}。请在步骤详情中选择网站账号，或前往「设置中心 → 网站账号环境」完成选择后重试。`,
        );
      }
    }
  }

  if (params.dryRun === true) {
    return {
      graph: finalApply.graph,
      blackboard,
      diff: finalApply.diff,
      diagnostics,
      issues,
      graphIssues,
      ...(fieldChanges === undefined ? {} : { fieldChanges }),
      ...(modelNotices === undefined ? {} : { modelNotices }),
      canUndo: await deps.workbench.canUndo(deps.config.workspaceId, graphId),
      // A preview is not an edit, so the redo cursor cannot have moved: reporting the
      // stored value keeps the button's state honest without a second round trip.
      canRedo: await deps.workbench.canRedo(deps.config.workspaceId, graphId),
      ...(autoSynced === undefined ? {} : { autoSynced }),
    };
  }

  const doSave = async () => {
    const result = await deps.workbench.save({
      workspaceId: deps.config.workspaceId,
      graphId,
      graph: finalApply.graph,
      blackboard,
      positions: draft.positions,
      baseRevision: params.baseRevision,
      pushUndo: true,
      undoLabel: params.label ?? 'edit',
    });
    if (!result.ok) throw new RevisionConflict(result.revision);
    return result;
  };

  // Issue #146: any variant change lands through the unified version/pointer apply service so the
  // new baseline is registered with an explicit origin, the pointer advances atomically, and
  // stale automatic-optimisation proposals / trials expire. Internal callers that already own
  // version handling (promote/retire/rollback/restore) opt out with `skipVariantSync`.
  const variantTargets =
    params.skipVariantSync === true || (deps as { db?: unknown }).db === undefined
      ? []
      : collectVariantApplyTargets(draft.graph, finalApply.graph);
  // Issue #152: stamp the batch's human summary onto every registered variant version.
  const changeSummary = sanitizeSkillVersionSummary(params.changeSummary);
  if (changeSummary !== undefined) {
    for (const target of variantTargets) target.summary = changeSummary;
  }
  let saved!: Awaited<ReturnType<typeof doSave>>;
  let applySummary: SkillVariantApplySummary | undefined;
  if (variantTargets.length > 0) {
    try {
      const outcome = await applyVariantsWithPointer(deps, {
        graphId,
        origin: params.variantOrigin ?? (origin === 'agent' ? 'step_edit' : 'manual_edit'),
        targets: variantTargets,
        ...(params.label === undefined ? {} : { label: params.label }),
        saveDraft: async () => {
          saved = await doSave();
        },
      });
      applySummary = outcome.applySummary;
    } catch (versionError) {
      if (!isOptionalVersionSchemaError(versionError)) throw versionError;
      // Minimal pre-#146 fixture schemas lack the version tables: plain save is still correct.
      saved = await doSave();
    }
  } else {
    saved = await doSave();
  }

  // Only after the draft is durably saved: writing the skill package first would leave a
  // promoted skill on disk for a batch that then lost the CAS race and was never applied.
  for (const mutation of promotions) {
    if (mutation.kind !== 'promoteVariantToSkill' && mutation.kind !== 'exportLightToSkill') {
      continue;
    }
    await deps.writeSkillPackage(mutation.nodeId, mutation.targetSkillId, finalApply.graph);
  }

  return {
    revision: saved.revision,
    graph: finalApply.graph,
    // The merged blackboard, not the pre-apply `draft.blackboard`: returning the old value
    // made the UI snap back to the stale state after a successful save.
    blackboard,
    diff: finalApply.diff,
    diagnostics,
    issues,
    graphIssues,
    ...(fieldChanges === undefined ? {} : { fieldChanges }),
    ...(modelNotices === undefined ? {} : { modelNotices }),
    canUndo: saved.canUndo,
    // A new edit deletes everything past the cursor, so this is false unless the batch
    // itself was a no-op save.
    canRedo: saved.canRedo,
    ...(autoSynced === undefined ? {} : { autoSynced }),
    ...(applySummary === undefined ? {} : { applySummary }),
  };
}

/**
 * Project a batch's diff into the single edited step's field-level changes (Issue #82).
 *
 * A single-step AI edit touches exactly one step, so pick the modified step node the batch
 * mutated (updateStep / forkSkillVariant / addStep) and hand it — with the diff edges, the
 * removed edges reconstructed from the pre-apply graph, the touched edge ids and the resulting
 * type diagnostics — to the pure {@link projectStepFieldDiff} projector.
 */
function projectEditedStepFieldChanges(
  beforeGraph: GraphIR,
  afterGraph: GraphIR,
  diff: GraphDiff,
  diagnostics: TypeDiagnostic[],
  mutations: readonly GraphMutation[],
): FieldChange[] {
  const touched = new Set<string>();
  for (const mutation of mutations) {
    if (
      mutation.kind === 'updateStep' ||
      mutation.kind === 'forkSkillVariant' ||
      mutation.kind === 'promoteVariantToSkill' ||
      mutation.kind === 'exportLightToSkill'
    ) {
      touched.add(mutation.nodeId);
    } else if (mutation.kind === 'addStep') {
      touched.add(mutation.node.id);
    }
  }

  // Issue #83 P1-3: a subtree linkage batch can touch several steps; project EVERY touched step
  // (not just the first) so the applied drawer's fieldChanges cover the root + downstream steps.
  const removedEdges = beforeGraph.edges.filter((edge) => diff.removedEdgeIds.includes(edge.id));
  const changes: FieldChange[] = [];
  for (const nodeId of touched) {
    const finalNode = afterGraph.nodes.find((node) => node.id === nodeId);
    if (finalNode === undefined || !isStepNode(finalNode)) continue;
    const firstModify = diff.modifiedNodes.find((entry) => entry.nodeId === nodeId);
    const before = firstModify?.before;
    if (before !== undefined && !isStepNode(before)) continue;
    const relatedEdgeIds = afterGraph.edges
      .filter((edge) => edge.source === nodeId || edge.target === nodeId)
      .map((edge) => edge.id);
    changes.push(
      ...projectStepFieldDiff(before as StepNode | undefined, finalNode, {
        diff,
        removedEdges,
        relatedEdgeIds,
        diagnostics,
      }),
    );
  }
  return changes;
}

export async function undoDraft(
  deps: Dependencies,
  baseRevision: number,
  requestedGraphId?: string,
): Promise<UndoWorkbenchResponse> {
  const graphId = await resolveGraphId(deps, requestedGraphId);
  if (graphId === null) throw new DraftMissing();
  const before = await deps.workbench.load(deps.config.workspaceId, graphId);
  if (before === null) throw new DraftMissing();

  const undone = await deps.workbench.undo({
    workspaceId: deps.config.workspaceId,
    graphId,
    baseRevision,
  });
  if (!undone.ok || undone.restored === undefined) {
    throw new RevisionConflict(undone.revision, undone.reason);
  }

  // The restored state is a whole snapshot, so the diff is computed against what was on
  // screen rather than stored: the canvas needs to highlight what came *back*.
  const applied = applyMutations(undone.restored.graph, []);
  // Issue #146: keep `skill_version_pointers` in lockstep with the restored draft so an undo
  // never leaves the pointer ahead of the canvas (or a phantom candidate behind). Best effort —
  // a minimal fixture without the version tables degrades to a no-op.
  try {
    if ((deps as { db?: unknown }).db !== undefined) {
      await syncPointersToDraft(deps, {
        graphId,
        beforeGraph: before.graph,
        afterGraph: undone.restored.graph,
        summary: '撤销修改',
      });
    }
  } catch (versionError) {
    if (!isOptionalVersionSchemaError(versionError)) throw versionError;
  }
  // Undo can resurrect a pointer to a vault row deleted since: reconcile before returning so
  // the pre-flight and UI see `filled:false` (待填写) instead of a stale `filled:true`.
  const blackboard = await reconcileSecretFilled(deps, normalizeBlackboard(undone.restored.blackboard));

  return {
    revision: undone.revision,
    graph: undone.restored.graph,
    blackboard,
    positions: undone.restored.positions,
    diff: applied.diff,
    canUndo: undone.canUndo,
    canRedo: undone.canRedo,
  };
}

/**
 * Ask the workbench's own agent to propose a change.
 *
 * The response never contains a saved graph: it contains mutations the client previews and
 * then posts back to `/mutations`. Keeping the two apart is what makes "cancel" free and
 * what stops a model's proposal from being applied without the operator seeing it.
 */
export async function agentMutate(
  deps: Dependencies,
  params: {
    scope: AgentScope;
    instruction: string;
    baseRevision: number;
    graphId?: string;
    /** Request cancellation boundary forwarded to the agent's upstream calls. */
    signal?: AbortSignal;
  },
): Promise<AgentMutateResponse> {
  const graphId = await resolveGraphId(deps, params.graphId);
  if (graphId === null) throw new DraftMissing();
  const draft = await deps.workbench.load(deps.config.workspaceId, graphId);
  if (draft === null) throw new DraftMissing();
  if (draft.revision !== params.baseRevision) throw new RevisionConflict(draft.revision);

  const { skills, provenanceSkills } = await listSkillCatalog(deps.config.skillsRoot);
  const { environment, accounts } = await loadEnvironmentAndAccountSummaries(deps);
  return await proposeMutations({
    llmGateway: deps.llmGateway,
    config: deps.config,
    graph: draft.graph,
    blackboard: draft.blackboard,
    skills,
    provenanceSkills,
    scope: params.scope,
    instruction: params.instruction,
    // Issue #63: the drawer's single-node / whole-graph proposer plans against the same model
    // list and index the streaming chat does, so its `models` writes are checked the same way.
    modelContext: await loadAgentModelContext(deps.catalog),
    // Without this the drawer's "bind the douyin test account" instruction ran against an
    // empty account context and the model could never pick a real profileKey.
    browserProfiles: await readBrowserProfiles(deps),
    ...(environment === undefined ? {} : { environment }),
    ...(accounts === undefined ? {} : { accounts }),
    ...(params.signal === undefined ? {} : { signal: params.signal }),
  });
}

/**
 * The download MIME type to advertise for one preview item (Issue #176).
 *
 * Only a `bundle` can carry a real type different from its canonical one: a stored `.zip`
 * bundle is `application/zip`, but a real PDF saved under a bundle row must advertise
 * `application/pdf` so the browser renders it inline. The check reads the sidecar and the
 * header of *that* object only — never the whole file — and any failure falls back to the
 * canonical type, so a missing/unreadable/fake object stays a safe download card.
 */
async function previewMimeType(
  deps: Dependencies,
  type: MediaKind,
  storageUri: string,
): Promise<string> {
  const canonical = MEDIA_MIME_TYPES[type] ?? 'application/octet-stream';
  if (type !== 'bundle') return canonical;
  const key = storageUri.slice('sl://local/'.length);
  const trusted =
    typeof deps.storage.isTrustedPdfObject === 'function'
      ? await deps.storage.isTrustedPdfObject(key).catch(() => false)
      : false;
  return trusted ? 'application/pdf' : canonical;
}

/**
 * The real content of one artifact, for the card's preview.
 *
 * Text-like bodies are decoded here rather than in the browser: the browser cannot read a
 * `sl://` URI, and handing it a signed URL for a 40KB markdown file only to have it fetch
 * and decode it is a round trip for nothing.
 */
export async function artifactPreview(
  deps: Dependencies,
  artifactId: string,
): Promise<ArtifactPreviewResponse | null> {
  const row = await deps.artifactById(artifactId);
  if (row === null) return null;

  const key = row.storageUri.slice('sl://local/'.length);
  const url = await deps.storage
    .getDownloadUrl(key)
    .then((signed) => new URL(signed).pathname + new URL(signed).search)
    .catch(() => '');

  /*
   * A list/bundle artifact is several stored objects that the run view aggregates by
   * `(runId, nodeId, origin, attempt)`. This single-row preview has to answer the same album
   * question, or opening the review modal on a multi-image product shows only the first
   * picture. Read every current-version sibling row in write order and map each to a signed
   * URL — the requested row's URL stays first so `url` still names the body the caller asked
   * for.
   */
  const siblings = await deps.db
    .select()
    .from(artifacts)
    .where(
      and(
        eq(artifacts.runId, row.runId),
        eq(artifacts.nodeId, row.nodeId),
        eq(artifacts.origin, row.origin ?? 'run'),
        eq(artifacts.attempt, row.attempt),
      ),
    )
    .orderBy(asc(artifacts.createdAt))
    .catch(() => []);

  const mediaItems: { url: string; name?: string; mimeType?: string; sizeBytes?: number }[] = [];
  for (const sibling of siblings) {
    if (sibling.id === row.artifactId) continue;
    const siblingUrl = await deps.storage
      .getDownloadUrl(sibling.storageUri.slice('sl://local/'.length))
      .then((signed) => new URL(signed).pathname + new URL(signed).search)
      .catch(() => '');
    if (siblingUrl === '') continue;
    const siblingType = sibling.type as MediaKind;
    mediaItems.push({
      url: siblingUrl,
      name: sibling.storageUri.slice(sibling.storageUri.lastIndexOf('/') + 1),
      mimeType: await previewMimeType(deps, siblingType, sibling.storageUri),
      sizeBytes: sibling.sizeBytes,
    });
  }
  // The requested artifact is always the first album entry, whether or not siblings exist.
  const mediaUrls: string[] =
    url === ''
      ? mediaItems.map((item) => item.url)
      : [url, ...mediaItems.map((item) => item.url).filter((candidate) => candidate !== url)];
  const items =
    url === ''
      ? mediaItems
      : [
          {
            url,
            name: row.storageUri.slice(row.storageUri.lastIndexOf('/') + 1),
            mimeType: await previewMimeType(deps, row.type, row.storageUri),
            sizeBytes: row.sizeBytes,
          },
          ...mediaItems.filter((item) => item.url !== url),
        ];

  const base: ArtifactPreviewResponse = {
    artifactId: row.artifactId,
    media: row.type,
    url,
    sizeBytes: row.sizeBytes,
    // A single stored object is still a one-element media list: the album/`mediaUrls` field a
    // multi-file product uses is always present so the client has one shape to read. A richer
    // list (a bundle unpacked into images) can fill `items` without changing `url`.
    mediaUrls,
    ...(mediaUrls.length === 0 ? {} : { items }),
  };

  if (row.type === 'image' || row.type === 'video' || row.type === 'audio' || row.type === 'bundle') {
    return base;
  }

  const bytes = await deps.storage.readObject(key);
  const text = Buffer.from(bytes).toString('utf8');
  if (row.type === 'json') {
    try {
      return { ...base, text, json: JSON.parse(text) as unknown };
    } catch {
      // A `json`-typed artifact whose body does not parse is still worth showing as text:
      // that is exactly the case an operator needs to see to fix the producing step.
      return { ...base, text };
    }
  }
  return { ...base, text };
}

/** The skill palette, with the declared contracts the step drawer renders. */
export async function skillPalette(deps: Dependencies): Promise<SkillSummary[]> {
  return await listSkills(deps.config.skillsRoot);
}

/**
 * Fold a batch's `setBlackboard` payloads into the stored snapshot (Issue #33 V2).
 *
 * Later mutations win, and an omitted field keeps its previous value: a caller that only
 * means to add one entry must not have to resend the whole blackboard, and a caller that
 * clears one must be able to do so without dropping the rest. The merge itself is the pure
 * `mergeSharedSettings` fold, so a dry run and a real save compute byte-identical results.
 *
 * The `contentHash` is recomputed inside the fold (it is what the interpreter keys cache
 * identity on), and `version` is bumped once per applied `setBlackboard` so it is monotonic.
 * A sensitive value may never be written into `entries`: doing so is rejected rather than
 * silently stored, because `entries` lands in every draft / run / undo JSON.
 */
export function mergeBlackboard(
  current: BlackboardSnapshot | undefined,
  mutations: readonly GraphMutation[],
): BlackboardSnapshotV2 {
  const base = normalizeBlackboard(current);
  let board: BlackboardSnapshotV2 = base;
  let applied = 0;
  for (const mutation of mutations) {
    if (mutation.kind !== 'setBlackboard') continue;
    rejectSecretEntries(mutation, board);
    board = mergeSharedSettings(board, {
      entries: mutation.entries,
      assetUris: mutation.assetUris,
      params: mutation.params,
      assets: mutation.assets,
      assetSlots: mutation.assetSlots,
      removeKeys: mutation.removeKeys,
    });
    applied += 1;
  }
  if (applied === 0) return base;
  return { ...board, version: base.version + applied };
}

/**
 * Throw if a `setBlackboard` patch writes a value into `entries` under a key that is (or is
 * being declared) secret. The V2 contract keeps secret plaintext out of the snapshot; a value
 * belongs in the vault, referenced only by `secretRefs`.
 */
function rejectSecretEntries(mutation: GraphMutation, base: BlackboardSnapshotV2): void {
  if (mutation.kind !== 'setBlackboard' || mutation.entries === undefined) return;
  // The decision is the *merged* secret mark, not the pre-existing pointer: a param this same
  // batch explicitly downgrades to `secret:false` must be allowed to write its value into
  // `entries`, even though `base.secretRefs` still names the old pointer.
  const secretKeys = new Set<string>();
  for (const param of base.params) if (param.secret) secretKeys.add(param.key);
  for (const key of Object.keys(base.secretRefs)) secretKeys.add(key);
  for (const param of mutation.params ?? []) {
    if (param.secret) secretKeys.add(param.key);
    else secretKeys.delete(param.key);
  }
  for (const key of mutation.removeKeys ?? []) secretKeys.delete(key);
  for (const key of Object.keys(mutation.entries)) {
    if (!secretKeys.has(key)) continue;
    const value = mutation.entries[key];
    if (value !== undefined && value !== null && value !== '') {
      throw new MutationError(
        mutation,
        `敏感参数 "${key}" 的值不能写入 entries，请改用共享设定栏填写。`,
      );
    }
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Result of validating a blackboard about to be persisted through `PUT /workbench`. */
export type BlackboardStoreValidation =
  | { ok: true; blackboard: BlackboardSnapshotV2 }
  | { ok: false; error: string };

/**
 * Validate a raw blackboard payload before it is stored by `PUT /workbench`.
 *
 * The `PUT /workbench` route lives in `routes.ts` (owned by another work package); this
 * function is exported so that route can reject a malformed / plaintext-leaking snapshot and
 * normalise what it does store instead of trusting the client's JSON. A v1 `{entries,
 * assetUris}` body is still accepted — it is normalised to V2 on the way in.
 */
export function validateBlackboardForStore(raw: unknown): BlackboardStoreValidation {
  if (!isPlainRecord(raw)) return { ok: false, error: 'blackboard 必须是 JSON 对象。' };

  if (raw.version !== undefined && !(typeof raw.version === 'number' && Number.isFinite(raw.version))) {
    return { ok: false, error: 'blackboard.version 必须是数字。' };
  }

  if (raw.assetUris !== undefined) {
    if (!isPlainRecord(raw.assetUris)) {
      return { ok: false, error: 'blackboard.assetUris 必须是 {名称: 存储键} 对象。' };
    }
    for (const [key, value] of Object.entries(raw.assetUris)) {
      if (typeof value !== 'string') {
        return { ok: false, error: `blackboard.assetUris["${key}"] 必须是字符串。` };
      }
    }
  }

  if (raw.secretRefs !== undefined) {
    if (!isPlainRecord(raw.secretRefs)) {
      return { ok: false, error: 'blackboard.secretRefs 必须是对象。' };
    }
    for (const [key, ref] of Object.entries(raw.secretRefs)) {
      if (!isPlainRecord(ref)) {
        return { ok: false, error: `blackboard.secretRefs["${key}"] 必须是对象。` };
      }
      if (typeof ref.vaultId !== 'string' || ref.vaultId === '') {
        return { ok: false, error: `blackboard.secretRefs["${key}"].vaultId 必须是非空字符串。` };
      }
      if (typeof ref.version !== 'number' || !Number.isFinite(ref.version)) {
        return { ok: false, error: `blackboard.secretRefs["${key}"].version 必须是数字。` };
      }
      if (typeof ref.filled !== 'boolean') {
        return { ok: false, error: `blackboard.secretRefs["${key}"].filled 必须是布尔值。` };
      }
    }
  }

  // entries/params/assets share their field rules with the model-facing `setBlackboard`
  // validator; pass the secret keys so a plaintext under a secret key is refused here too.
  const secretKeys = new Set<string>();
  if (Array.isArray(raw.params)) {
    for (const param of raw.params) {
      if (isPlainRecord(param) && param.secret === true && typeof param.key === 'string') {
        secretKeys.add(param.key);
      }
    }
  }
  if (isPlainRecord(raw.secretRefs)) {
    for (const key of Object.keys(raw.secretRefs)) secretKeys.add(key);
  }
  const shapeError = validateSetBlackboardShape(
    { entries: raw.entries, params: raw.params, assets: raw.assets },
    { secretKeys },
  );
  if (shapeError !== null) return { ok: false, error: shapeError };

  return { ok: true, blackboard: normalizeBlackboard(raw) };
}

// ---------------------------------------------------------------------------
// Issue #42 WP6: Skill evolution routes (state / accept / reject / restore)
// ---------------------------------------------------------------------------

function requireEvolutionStepNode(graph: GraphIR, nodeId: string): StepNode {
  const found = graph.nodes.find((node) => node.id === nodeId);
  if (found === undefined || found.nodeType !== 'step') {
    throw new Error(`step node "${nodeId}" does not exist in graph "${graph.graphId}"`);
  }
  if (found.skillRef === undefined) {
    throw new Error(`step node "${nodeId}" has no skill binding`);
  }
  return found;
}


/**
 * Force the draft to a specific version package. Used by accept/restore when the pointer is
 * already at the target (or the target row exists in a stable state) so idempotent service
 * calls return `changed:false` without a mutation; the operator still needs a response graph.
 */
async function applyPackageToDraft(
  deps: Dependencies,
  params: {
    graphId: string;
    nodeId: string;
    variant: SkillVariantPackage;
    label: string;
    baseRevision: number;
  },
): Promise<MutateWorkbenchResponse & { revision: number }> {
  const draft = await deps.workbench.load(deps.config.workspaceId, params.graphId);
  if (draft === null) throw new DraftMissing();
  if (draft.revision !== params.baseRevision) throw new RevisionConflict(draft.revision);
  const node = requireEvolutionStepNode(draft.graph, params.nodeId);
  const applied = await mutateDraft(deps, {
    graphId: params.graphId,
    baseRevision: draft.revision,
    mutations: [
      {
        kind: 'updateStep',
        nodeId: params.nodeId,
        patch: { variant: buildSkillVariantOverride(node, params.variant) },
      },
    ],
    label: params.label,
    // Accept/restore/promote already own version + pointer handling; skip the generic sync.
    skipVariantSync: true,
  });
  if (applied.revision === undefined) throw new Error('mutateDraft returned no revision');
  return { ...applied, revision: applied.revision };
}

/**
 * Accept one pending proposal: apply its `proposedVariant` to that single node through the
 * ordinary mutation path (CAS + undo) and mark the proposal `applied`.
 *
 * Explicit adoption works even when the draft has moved past the proposal's own
 * `baseRevision` (that revision is the auto-apply baseline, not the explicit-accept
 * baseline): a pending suggestion staged after a concurrent edit must stay adoptable. Only a
 * stale `baseRevision` supplied by the caller, or a CAS loss while saving, answers 409.
 */
export async function acceptSkillEvolutionProposal(
  deps: Dependencies,
  proposalId: string,
  body: AcceptSkillEvolutionProposalRequest,
): Promise<AcceptSkillEvolutionProposalResponse> {
  if (
    body.baseRevision !== undefined &&
    (typeof body.baseRevision !== 'number' || !Number.isInteger(body.baseRevision))
  ) {
    throw new Error('baseRevision 必须是整数');
  }
  const workspaceId = deps.config.workspaceId;
  const row = await loadSkillEvolutionProposal(deps, workspaceId, proposalId);
  if (row === null) throw new ProposalNotFound();
  if (row.status !== 'pending') throw new ProposalNotPending(row.status);
  // Issue #146: only `auto_evolution` proposals belong to the automatic-optimisation accept
  // path. A `step_fix` (or any non-auto) proposal is applied at its own call site, so adopting
  // it here would mislabel its version as `auto_evolution` and wrongly expose it to auto-rollback.
  if (row.origin !== 'auto_evolution') throw new ProposalNotPending(row.status);

  const draft = await deps.workbench.load(workspaceId, row.graphId);
  if (draft === null) throw new DraftMissing();
  if (body.baseRevision !== undefined && body.baseRevision !== draft.revision) {
    throw new RevisionConflict(draft.revision);
  }

  const node = requireEvolutionStepNode(draft.graph, row.nodeId);
  // Issue #68 accept re-check, before any mutation: the suggestion must still belong to the
  // current step definition, its package must pass the pure syntax gate, and it must not
  // silently rewrite the output data contract. No container or DB mutation is involved.
  const currentFingerprint = computeStepDefinitionFingerprint(node);
  if (
    row.definitionFingerprint !== null &&
    row.definitionFingerprint !== undefined &&
    row.definitionFingerprint !== currentFingerprint
  ) {
    throw new ProposalReviewError('proposal_stale', '该建议基于旧版步骤，请先重新优化');
  }
  const syntaxFailures = await evaluateSyntaxGate(row.proposedVariant);
  if (syntaxFailures.length > 0) {
    throw new ProposalReviewError(
      'proposal_syntax_invalid',
      `候选包未通过语法复核：${syntaxFailures
        .map((failure) => `${failure.script === undefined ? '' : `${failure.script}：`}${failure.message}`)
        .join('；')}`,
    );
  }
  // Contract changes are the very reason the engine stages a proposal as `pending` for the
  // operator to adopt, so accept must allow them. A port edit that landed in the draft after
  // generation is already rejected by the definition-fingerprint drift check above.

  // Capture the node's actual package *before* overwriting it: when a pending proposal is
  // accepted after the operator hand-edited the node, "恢复上一版" must return to that hand
  // edit rather than the stale snapshot the proposal was originally computed against.
  const currentVariant = node.skillRef?.variant;
  const currentPackage = {
    skillMarkdown: currentVariant?.skillMarkdown ?? '',
    scripts: { ...(currentVariant?.scripts ?? {}) },
  };
  const preChangeRevision = draft.revision;
  const mutation: GraphMutation = {
    kind: 'updateStep',
    nodeId: row.nodeId,
    patch: {
      variant: buildSkillVariantOverride(node, row.proposedVariant),
    },
  };
  // Claim the proposal atomically BEFORE touching the draft (P1-5): a concurrent reject or
  // supersede between the status read above and this CAS makes the guarded update return null,
  // which must answer 409 without any draft mutation. Only after the claim succeeds do we save
  // the variant; if that save fails (e.g. a concurrent edit moved the revision) the claim is
  // rolled back with its own CAS so neither a silent draft overwrite nor a wrong status remains.
  const claimedRow = await setSkillEvolutionProposalStatus(deps, workspaceId, proposalId, 'applied', {
    expectedStatus: 'pending',
    previousVariant: currentPackage,
    preChangeRevision,
  });
  if (claimedRow === null) {
    const latest = await loadSkillEvolutionProposal(deps, workspaceId, proposalId);
    throw new ProposalNotPending(latest?.status ?? 'applied');
  }
  let applied: MutateWorkbenchResponse;
  let acceptApplySummary: SkillVariantApplySummary | undefined;
  try {
    try {
      // Issue #110 A3: delegate to the unified version service — register the immutable
      // content-addressed candidate and promote it to active (pointer CAS + draft apply).
      const override = buildSkillVariantOverride(node, row.proposedVariant);
      const contentHash = skillVariantHash(override);
      const targetVersionId = computeSkillVersionId(row.graphId, row.nodeId, contentHash);
      // P1-1: the package being replaced must become a stable `retired` row so the first
      // accept can still be auto-rolled-back by R6 after the new active version degrades.
      let parentVersionId: string | undefined;
      if (currentVariant !== undefined) {
        const previousHash = skillVariantHash(currentVariant);
        if (previousHash !== contentHash) {
          const previousStable = await ensureStableVersionForRollback(deps, {
            workspaceId,
            graphId: row.graphId,
            nodeId: row.nodeId,
            variant: currentPackage,
            contentHash: previousHash,
            node,
          });
          if (previousStable.id !== targetVersionId) parentVersionId = previousStable.id;
        }
      }
      const registered = await registerVersionCandidate(deps, {
        workspaceId,
        graphId: row.graphId,
        nodeId: row.nodeId,
        variant: row.proposedVariant,
        contentHash,
        node,
        summary: row.summary,
        sourceProposalId: proposalId,
        ...(parentVersionId === undefined ? {} : { parentVersionId }),
        ...(node.skillRef?.skillId === undefined ? {} : { skillId: node.skillRef.skillId }),
        ...(node.skillRef?.skillVersion === undefined
          ? {}
          : { baseSkillVersion: node.skillRef.skillVersion }),
        now: new Date(),
      });
      const status = registered.version.status;
      if (status === 'candidate' || status === 'trial' || status === 'canary') {
        const promoted = await promoteVersion(deps, {
          versionId: registered.version.id,
          workspaceId,
          graphId: row.graphId,
          nodeId: row.nodeId,
          node,
          draftRevision: draft.revision,
          label: 'skill evolution accept',
          actor: 'manual',
          detail: { proposalId },
          // Adopting an auto candidate is NOT a user edit that supersedes it: keep its own trial
          // alive and label the expired stale proposals neutrally (R2 P1-3).
          landingLinkage: {
            excludeTrialVersionId: registered.version.id,
            expiredReason: 'superseded_by_accept',
          },
        });
        acceptApplySummary = promoted.applySummary;
        applied =
          promoted.mutate === undefined
            ? await applyPackageToDraft(deps, {
                graphId: row.graphId,
                nodeId: row.nodeId,
                variant: row.proposedVariant,
                label: 'skill evolution accept',
                baseRevision: draft.revision,
              })
            : promoted.mutate;
      } else {
        // P1-2: content-addressed collision with an existing active/retired/rolled_back row.
        // Rolling back to it keeps the label/event semantics; when the pointer is already
        // there (changed:false) we still synchronise the draft so the response has a graph.
        const rolled = await rollbackToVersion(deps, {
          workspaceId,
          graphId: row.graphId,
          nodeId: row.nodeId,
          targetVersionId: registered.version.id,
          actor: 'manual',
          reasonCode: 'skill_evolution_accept',
          baseRevision: draft.revision,
          label: 'skill evolution accept',
          detail: { proposalId },
          excludeTrialVersionId: registered.version.id,
          expiredReason: 'superseded_by_accept',
        });
        acceptApplySummary = rolled.applySummary;
        applied =
          rolled.mutate === undefined
            ? await applyPackageToDraft(deps, {
                graphId: row.graphId,
                nodeId: row.nodeId,
                variant: row.proposedVariant,
                label: 'skill evolution accept',
                baseRevision: draft.revision,
              })
            : rolled.mutate;
      }
      if (applied.revision === undefined) {
        throw new Error('mutateDraft returned no revision');
      }
    } catch (versionError) {
      // Backward compatibility for minimal pre-#107 test databases without version tables:
      // fall back to the plain draft apply while keeping the exact legacy response/label.
      if (!isOptionalVersionSchemaError(versionError)) throw versionError;
      applied = await mutateDraft(deps, {
        graphId: row.graphId,
        baseRevision: draft.revision,
        mutations: [mutation],
        label: 'skill evolution accept',
        skipVariantSync: true,
      });
      if (applied.revision === undefined) throw new Error('mutateDraft returned no revision');
    }
  } catch (error) {
    await setSkillEvolutionProposalStatus(deps, workspaceId, proposalId, 'pending', {
      expectedStatus: 'applied',
      previousVariant: row.previousVariant,
      preChangeRevision: row.preChangeRevision,
    }).catch(() => null);
    throw error;
  }
  const appliedNode = applied.graph.nodes.find(
    (candidate): candidate is StepNode =>
      candidate.id === row.nodeId && candidate.nodeType === 'step',
  );
  let updatedRow = claimedRow;
  if (appliedNode !== undefined) {
    const fingerprinted = await setSkillEvolutionProposalStatus(
      deps,
      workspaceId,
      proposalId,
      'applied',
      {
        expectedStatus: 'applied',
        definitionFingerprint: computeStepDefinitionFingerprint(appliedNode),
      },
    );
    if (fingerprinted !== null) updatedRow = fingerprinted;
  }
  let nodeState = await loadSkillEvolutionNodeState(
    deps,
    workspaceId,
    row.graphId,
    row.nodeId,
  );
  nodeState =
    (await decorateVersionNodeStates(deps, applied.graph, {
      [row.nodeId]: nodeState,
    }))[row.nodeId] ?? nodeState;
  const record = (await getSkillEvolutionRecord(deps, workspaceId, proposalId))?.record;
  const proposalView =
    record?.kind === 'proposal' ? record : toSkillEvolutionProposalView(updatedRow);
  return {
    revision: applied.revision,
    graph: applied.graph,
    blackboard: applied.blackboard,
    diff: applied.diff,
    canUndo: applied.canUndo,
    canRedo: applied.canRedo,
    proposal: proposalView,
    node: nodeState,
    ...(acceptApplySummary === undefined ? {} : { applySummary: acceptApplySummary }),
  };
}

/** Reject one pending proposal without touching the draft. */
export async function rejectSkillEvolutionProposal(
  deps: Dependencies,
  proposalId: string,
): Promise<RejectSkillEvolutionProposalResponse> {
  const workspaceId = deps.config.workspaceId;
  const row = await loadSkillEvolutionProposal(deps, workspaceId, proposalId);
  if (row === null) throw new ProposalNotFound();
  if (row.status !== 'pending') throw new ProposalNotPending(row.status);
  const updatedRow =
    (await setSkillEvolutionProposalStatus(deps, workspaceId, proposalId, 'rejected')) ?? {
      ...row,
      status: 'rejected' as const,
    };
  let node = await loadSkillEvolutionNodeState(deps, workspaceId, row.graphId, row.nodeId);
  const draftAfter = await deps.workbench.load(workspaceId, row.graphId).catch(() => null);
  if (draftAfter !== null) {
    node =
      (await decorateVersionNodeStates(deps, draftAfter.graph, {
        [row.nodeId]: node,
      }))[row.nodeId] ?? node;
  }
  const record = (await getSkillEvolutionRecord(deps, workspaceId, proposalId))?.record;
  const proposalView =
    record?.kind === 'proposal' ? record : toSkillEvolutionProposalView(updatedRow);
  return {
    proposal: proposalView,
    node,
  };
}

export interface ApplyEvolutionRestoreParams {
  graphId: string;
  nodeId: string;
  /** Draft revision the restore is CASed against; a concurrent edit throws RevisionConflict. */
  baseRevision: number;
  /** The package to put back on the node (single-node `updateStep` variant replacement). */
  previousVariant: SkillVariantPackage;
  /** Optional applied proposal to mark `rolled_back` once the draft save succeeded. */
  proposalId?: string;
  label?: string;
}

/**
 * The reusable low-level restore (Issue #108 L5): replace ONE node's variant package through
 * `mutateDraft`, which enforces the `baseRevision` CAS and pushes an ordinary undo entry. A
 * concurrent manual edit surfaces as `RevisionConflict` before any draft change, so callers
 * (the manual restore route and the auto-rollback monitor) can yield instead of overwriting.
 */
export async function applyEvolutionRestore(
  deps: Dependencies,
  params: ApplyEvolutionRestoreParams,
): Promise<MutateWorkbenchResponse & { revision: number }> {
  const workspaceId = deps.config.workspaceId;
  const draft = await deps.workbench.load(workspaceId, params.graphId);
  if (draft === null) throw new DraftMissing();
  if (draft.revision !== params.baseRevision) throw new RevisionConflict(draft.revision);
  const node = requireEvolutionStepNode(draft.graph, params.nodeId);
  const mutation: GraphMutation = {
    kind: 'updateStep',
    nodeId: params.nodeId,
    patch: {
      variant: buildSkillVariantOverride(node, params.previousVariant),
    },
  };
  const applied = await mutateDraft(deps, {
    graphId: params.graphId,
    baseRevision: params.baseRevision,
    mutations: [mutation],
    label: params.label ?? 'skill evolution restore',
    skipVariantSync: true,
  });
  if (applied.revision === undefined) throw new Error('mutateDraft returned no revision');
  if (params.proposalId !== undefined) {
    await setSkillEvolutionProposalStatus(deps, workspaceId, params.proposalId, 'rolled_back');
  }
  return { ...applied, revision: applied.revision };
}

/**
 * Restore the node's most recent applied proposal's `previousVariant`.
 *
 * This is a single-node `updateStep` whole-object replacement through `mutateDraft` + undo,
 * never the global draft undo: other nodes edited after the evolution stay exactly as they
 * are. The restored proposal is marked `rolled_back` because it is no longer in effect.
 */
export async function restoreSkillEvolution(
  deps: Dependencies,
  request: RestoreSkillEvolutionRequest,
): Promise<RestoreSkillEvolutionResponse> {
  if (typeof request.graphId !== 'string' || request.graphId === '') {
    throw new Error('graphId 必填');
  }
  if (typeof request.nodeId !== 'string' || request.nodeId === '') {
    throw new Error('nodeId 必填');
  }
  if (
    request.baseRevision !== undefined &&
    (typeof request.baseRevision !== 'number' || !Number.isInteger(request.baseRevision))
  ) {
    throw new Error('baseRevision 必须是整数');
  }
  const workspaceId = deps.config.workspaceId;
  const draft = await deps.workbench.load(workspaceId, request.graphId);
  if (draft === null) throw new DraftMissing();
  if (request.baseRevision !== undefined && request.baseRevision !== draft.revision) {
    throw new RevisionConflict(draft.revision);
  }
  const appliedRow = await latestAppliedSkillEvolutionProposal(
    deps,
    workspaceId,
    request.graphId,
    request.nodeId,
  );
  if (appliedRow === null) throw new ProposalNotFound();

  let applied: MutateWorkbenchResponse & { revision: number };
  let restoreApplySummary: SkillVariantApplySummary | undefined;
  try {
    const restoreNode = requireEvolutionStepNode(draft.graph, request.nodeId);
    const previousHash = skillVariantHash(
      buildSkillVariantOverride(restoreNode, appliedRow.previousVariant),
    );
    const targetVersionId = computeSkillVersionId(
      request.graphId,
      request.nodeId,
      previousHash,
    );
    await ensureStableVersionForRollback(deps, {
      workspaceId,
      graphId: request.graphId,
      nodeId: request.nodeId,
      variant: appliedRow.previousVariant,
      contentHash: previousHash,
      node: restoreNode,
    });
    const rolled = await rollbackToVersion(deps, {
      workspaceId,
      graphId: request.graphId,
      nodeId: request.nodeId,
      targetVersionId,
      actor: 'manual',
      reasonCode: 'skill_evolution_restore',
      baseRevision: draft.revision,
      proposalId: appliedRow.id,
      label: 'skill evolution restore',
    });
    restoreApplySummary = rolled.applySummary;
    if (rolled.mutate === undefined || rolled.mutate.revision === undefined) {
      applied = await applyPackageToDraft(deps, {
        graphId: request.graphId,
        nodeId: request.nodeId,
        variant: appliedRow.previousVariant,
        label: 'skill evolution restore',
        baseRevision: draft.revision,
      });
      // rollbackToVersion's idempotent pointer-already-target branch skips its proposal
      // write; close the applied proposal here so restore still records rolled_back.
      await setSkillEvolutionProposalStatus(
        deps,
        workspaceId,
        appliedRow.id,
        'rolled_back',
      );
    } else {
      applied = { ...rolled.mutate, revision: rolled.mutate.revision };
    }
  } catch (versionError) {
    if (!isOptionalVersionSchemaError(versionError)) throw versionError;
    applied = await applyEvolutionRestore(deps, {
      graphId: request.graphId,
      nodeId: request.nodeId,
      baseRevision: draft.revision,
      previousVariant: appliedRow.previousVariant,
      proposalId: appliedRow.id,
      label: 'skill evolution restore',
    });
  }
  let nodeState = await loadSkillEvolutionNodeState(
    deps,
    workspaceId,
    request.graphId,
    request.nodeId,
  );
  nodeState =
    (await decorateVersionNodeStates(deps, applied.graph, {
      [request.nodeId]: nodeState,
    }))[request.nodeId] ?? nodeState;
  return {
    revision: applied.revision,
    graph: applied.graph,
    blackboard: applied.blackboard,
    diff: applied.diff,
    canUndo: applied.canUndo,
    canRedo: applied.canRedo,
    node: nodeState,
    ...(restoreApplySummary === undefined ? {} : { applySummary: restoreApplySummary }),
  };
}

/**
 * Register the four locked evolution routes on the workbench API.
 *
 * Kept as its own `register*` function like the other domain modules; the caller mounts it
 * with a single `registerSkillEvolutionRoutes(api, deps)` line. Registering also binds the
 * server deps for the two-argument `applyOrStageSkillEvolution` contract.
 */
export function registerSkillEvolutionRoutes(api: Hono, deps: Dependencies): void {
  bindSkillEvolutionDeps(deps);

  const requireIdentity = async (context: {
    req: { raw: Request };
    json: (body: unknown, status?: 400 | 401 | 403 | 404 | 409 | 500) => Response;
  }) => {
    const identity = await deps.auth.verifyRequest(context.req.raw);
    if (identity === null) {
      return { identity: null, response: context.json({ error: 'unauthorized' }, 401) };
    }
    return { identity, response: null };
  };

  const errorResponse = (
    c: {
      json: (body: unknown, status?: 400 | 401 | 403 | 404 | 409 | 500) => Response;
    },
    error: unknown,
  ): Response => {
    if (error instanceof DraftMissing) return c.json({ error: 'no draft' }, 404);
    if (error instanceof ProposalNotFound) {
      return c.json({ error: 'proposal_not_found' }, 404);
    }
    if (error instanceof ProposalNotPending) {
      return c.json({ error: 'proposal_not_pending', status: error.status }, 409);
    }
    if (error instanceof RevisionConflict) {
      return c.json({ error: error.reason, revision: error.revision }, 409);
    }
    if (error instanceof ProposalReviewError) {
      return c.json({ error: error.code, message: error.message }, 400);
    }
    if (error instanceof SkillVersionNotFoundError || error instanceof TrialNotFoundError) {
      return c.json({ error: error.code, message: error.message }, 404);
    }
    if (error instanceof ActiveFallbackRequiredError) {
      return c.json({ error: 'active_fallback_required', message: error.message }, 400);
    }
    if (error instanceof SkillVersionTransitionError) {
      return c.json({ error: error.code, message: error.message }, 400);
    }
    if (error instanceof SkillVersionPointerConflictError) {
      return c.json(
        {
          error: 'version_conflict',
          message: error.message,
          ...(error.expectedEpoch === undefined ? {} : { expectedEpoch: error.expectedEpoch }),
          ...(error.actualEpoch === undefined ? {} : { epoch: error.actualEpoch }),
          ...(error.actualActiveVersionId === undefined
            ? {}
            : { activeVersionId: error.actualActiveVersionId }),
        },
        409,
      );
    }
    if (error instanceof TrialIneligibleError) {
      return c.json(
        { error: 'trial_ineligible', reasons: error.reasons, message: error.message },
        400,
      );
    }
    if (error instanceof TrialRequestError) {
      return c.json({ error: error.code, message: error.message }, error.status);
    }
    return c.json(
      { error: error instanceof Error ? error.message : String(error) },
      400,
    );
  };

  api.get(SKILL_EVOLUTION_ROUTES.state, async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;

    const resolvedGraphId = await resolveGraphId(deps, c.req.query('graphId'));
    if (resolvedGraphId === null) return c.json({ error: 'no draft' }, 404);
    try {
      const draft = await loadDraft(deps, resolvedGraphId);
      try {
        // Issue #146: heal a historical fork (pointer active hash !== draft variant hash) first,
        // then backfill nodes that never had a pointer at all.
        await healDivergedPointers(deps, {
          workspaceId: deps.config.workspaceId,
          graphId: resolvedGraphId,
          graph: draft.graph,
        });
      } catch (healError) {
        if (!isOptionalVersionSchemaError(healError)) throw healError;
      }
      try {
        await backfillHistoricalAppliedProposals(deps, {
          workspaceId: deps.config.workspaceId,
          graphId: resolvedGraphId,
          graph: draft.graph,
        });
      } catch (backfillError) {
        if (!isOptionalVersionSchemaError(backfillError)) throw backfillError;
      }
      const state: GetSkillEvolutionStateResponse = await computeSkillEvolutionState(
        deps,
        deps.config.workspaceId,
        resolvedGraphId,
        draft.graph,
      );
      const decorated = await decorateVersionNodeStates(deps, draft.graph, state.nodes);
      return c.json({ nodes: decorated } satisfies GetSkillEvolutionStateResponse);
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  api.get(SKILL_EVOLUTION_ROUTES.records, async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;

    const resolvedGraphId = await resolveGraphId(deps, c.req.query('graphId'));
    if (resolvedGraphId === null) return c.json({ error: 'no draft' }, 404);
    const cursor = c.req.query('cursor');
    const unreadOnly = c.req.query('unreadOnly');
    const limitRaw = c.req.query('limit');
    const parsedLimit = limitRaw === undefined ? undefined : Number(limitRaw);
    try {
      const response = await listSkillEvolutionRecords(deps, deps.config.workspaceId, {
        graphId: resolvedGraphId,
        ...(cursor === undefined || cursor === '' ? {} : { cursor }),
        ...(unreadOnly === 'true' || unreadOnly === '1' ? { unreadOnly: true } : {}),
        ...(parsedLimit !== undefined && Number.isInteger(parsedLimit) && parsedLimit > 0
          ? { limit: parsedLimit }
          : {}),
      });
      return c.json(response);
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  api.get(SKILL_EVOLUTION_ROUTES.record, async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;

    const id = c.req.query('id');
    if (typeof id !== 'string' || id === '') {
      return c.json({ error: 'id 必填' }, 400);
    }
    // Issue #146: the automatic-evolution record detail defaults to `auto_evolution`; a
    // `step_fix` proposal is only returned when the caller explicitly asks for it (`origin=all`
    // or `origin=step_fix`).
    const originRaw = c.req.query('origin');
    const validProposalOrigins: readonly string[] = SKILL_PROPOSAL_ORIGINS;
    if (
      originRaw !== undefined &&
      originRaw !== '' &&
      originRaw !== 'all' &&
      !validProposalOrigins.includes(originRaw)
    ) {
      return c.json({ error: 'origin 非法' }, 400);
    }
    try {
      const response = await getSkillEvolutionRecord(deps, deps.config.workspaceId, id);
      if (response === null) return c.json({ error: 'proposal_not_found' }, 404);
      const record = response.record;
      if (record.kind === 'proposal' && originRaw !== 'all') {
        const wanted = originRaw === undefined || originRaw === '' ? 'auto_evolution' : originRaw;
        if (record.origin !== wanted) return c.json({ error: 'proposal_not_found' }, 404);
      }
      return c.json(response);
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  api.post(SKILL_EVOLUTION_ROUTES.markRecordsRead, async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;

    const raw = await c.req.json().catch(() => null);
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      return c.json({ error: '请求体必须是 JSON 对象' }, 400);
    }
    const body = raw as { ids?: unknown; graphId?: unknown };
    if (
      body.ids !== undefined &&
      (!Array.isArray(body.ids) || body.ids.some((id) => typeof id !== 'string' || id === ''))
    ) {
      return c.json({ error: 'ids 必须是字符串数组' }, 400);
    }
    if (body.graphId !== undefined && typeof body.graphId !== 'string') {
      return c.json({ error: 'graphId 必须是字符串' }, 400);
    }
    if (
      body.ids === undefined &&
      (typeof body.graphId !== 'string' || body.graphId === '')
    ) {
      return c.json({ error: 'ids 或 graphId 必填' }, 400);
    }
    try {
      const result = await markSkillEvolutionProposalsRead(deps, {
        workspaceId: deps.config.workspaceId,
        ...(body.ids === undefined ? {} : { ids: body.ids as string[] }),
        ...(typeof body.graphId === 'string' ? { graphId: body.graphId } : {}),
      });
      return c.json(result);
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  api.post(SKILL_EVOLUTION_ROUTES.accept, async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;

    const proposalId = c.req.param('id');
    const body = (await c.req.json().catch(() => ({}))) as AcceptSkillEvolutionProposalRequest;
    if (
      body !== null &&
      typeof body === 'object' &&
      body.baseRevision !== undefined &&
      (typeof body.baseRevision !== 'number' || !Number.isInteger(body.baseRevision))
    ) {
      return c.json({ error: 'baseRevision 必须是整数' }, 400);
    }
    try {
      const result = await acceptSkillEvolutionProposal(
        deps,
        proposalId,
        body !== null && typeof body === 'object' ? body : {},
      );
      return c.json(result);
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  api.post(SKILL_EVOLUTION_ROUTES.reject, async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;

    const proposalId = c.req.param('id');
    try {
      return c.json(await rejectSkillEvolutionProposal(deps, proposalId));
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  api.post(SKILL_EVOLUTION_ROUTES.restore, async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;

    const raw = await c.req.json().catch(() => null);
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      return c.json({ error: '请求体必须是 JSON 对象' }, 400);
    }
    const body = raw as Partial<RestoreSkillEvolutionRequest>;
    if (typeof body.graphId !== 'string' || body.graphId === '' || typeof body.nodeId !== 'string' || body.nodeId === '') {
      return c.json({ error: 'graphId 和 nodeId 必填' }, 400);
    }
    if (
      body.baseRevision !== undefined &&
      (typeof body.baseRevision !== 'number' || !Number.isInteger(body.baseRevision))
    ) {
      return c.json({ error: 'baseRevision 必须是整数' }, 400);
    }
    try {
      const result = await restoreSkillEvolution(deps, {
        graphId: body.graphId,
        nodeId: body.nodeId,
        ...(body.baseRevision === undefined ? {} : { baseRevision: body.baseRevision }),
      });
      return c.json(result);
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  // -------------------------------------------------------------------------
  // Issue #110 A3: version state machine, controlled trials and read model
  // -------------------------------------------------------------------------

  const parseObjectBody = async (c: {
    req: { json: () => Promise<unknown> };
    json: (body: unknown, status?: 400 | 401 | 403 | 404 | 409 | 500) => Response;
  }): Promise<Record<string, unknown> | Response> => {
    const raw = await c.req.json().catch(() => null);
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      return c.json({ error: '请求体必须是 JSON 对象' }, 400);
    }
    return raw as Record<string, unknown>;
  };

  api.get(SKILL_EVOLUTION_ROUTES.versions, async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;
    const graphId = c.req.query('graphId');
    const nodeId = c.req.query('nodeId');
    if (typeof graphId !== 'string' || graphId === '' || typeof nodeId !== 'string' || nodeId === '') {
      return c.json({ error: 'graphId 和 nodeId 必填' }, 400);
    }
    // Issue #146: optional `origin` source filter; reject an unknown value explicitly.
    const originRaw = c.req.query('origin');
    const validOrigins: readonly string[] = SKILL_VERSION_ORIGINS;
    if (originRaw !== undefined && originRaw !== '' && !validOrigins.includes(originRaw)) {
      return c.json({ error: 'origin 非法' }, 400);
    }
    try {
      try {
        await backfillHistoricalAppliedProposals(deps, {
          workspaceId: deps.config.workspaceId,
          graphId,
          nodeId,
        });
      } catch (backfillError) {
        if (!isOptionalVersionSchemaError(backfillError)) throw backfillError;
      }
      const versionsResult = await listSkillVersionsWithStats(deps, {
        workspaceId: deps.config.workspaceId,
        graphId,
        nodeId,
        ...(originRaw === undefined || originRaw === ''
          ? {}
          : { origin: originRaw as (typeof SKILL_VERSION_ORIGINS)[number] }),
      });
      return c.json(versionsResult);
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  api.post(SKILL_EVOLUTION_ROUTES.promote, async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;
    const versionId = c.req.param('id');
    const parsed = await parseObjectBody(c);
    if (parsed instanceof Response) return parsed;
    const { graphId, nodeId } = parsed;
    if (typeof graphId !== 'string' || graphId === '' || typeof nodeId !== 'string' || nodeId === '') {
      return c.json({ error: 'graphId 和 nodeId 必填' }, 400);
    }
    const rawEpoch = parsed['epoch'] ?? parsed['expectedEpoch'];
    if (
      rawEpoch !== undefined &&
      (typeof rawEpoch !== 'number' || !Number.isInteger(rawEpoch) || rawEpoch < 0)
    ) {
      return c.json({ error: 'epoch 必须是非负整数' }, 400);
    }
    const rawExpectedActive = parsed['expectedActiveVersionId'];
    if (
      rawExpectedActive !== undefined &&
      rawExpectedActive !== null &&
      typeof rawExpectedActive !== 'string'
    ) {
      return c.json({ error: 'expectedActiveVersionId 必须是字符串' }, 400);
    }
    try {
      const result = await promoteVersion(deps, {
        versionId,
        workspaceId: deps.config.workspaceId,
        graphId,
        nodeId,
        ...(rawEpoch === undefined ? {} : { expectedEpoch: rawEpoch as number }),
        ...(rawExpectedActive === undefined
          ? {}
          : { expectedActiveVersionId: rawExpectedActive as string | null }),
        actor: 'manual',
      });
      return c.json({
        changed: result.changed,
        version: result.version,
        ...(result.revision === undefined ? {} : { revision: result.revision }),
        ...(result.mutate === undefined
          ? {}
          : {
              graph: result.mutate.graph,
              blackboard: result.mutate.blackboard,
              diff: result.mutate.diff,
              canUndo: result.mutate.canUndo,
              canRedo: result.mutate.canRedo,
            }),
        ...(result.epoch === undefined ? {} : { epoch: result.epoch }),
        ...(result.applySummary === undefined ? {} : { applySummary: result.applySummary }),
      });
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  api.post(SKILL_EVOLUTION_ROUTES.retire, async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;
    const versionId = c.req.param('id');
    const parsed = await parseObjectBody(c);
    if (parsed instanceof Response) return parsed;
    const { graphId, nodeId } = parsed;
    if (typeof graphId !== 'string' || graphId === '' || typeof nodeId !== 'string' || nodeId === '') {
      return c.json({ error: 'graphId 和 nodeId 必填' }, 400);
    }
    const reason = parsed['reason'];
    if (reason !== undefined && typeof reason !== 'string') {
      return c.json({ error: 'reason 必须是字符串' }, 400);
    }
    const fallbackVersionId = parsed['fallbackVersionId'];
    if (
      fallbackVersionId !== undefined &&
      fallbackVersionId !== null &&
      (typeof fallbackVersionId !== 'string' || fallbackVersionId === '')
    ) {
      return c.json({ error: 'fallbackVersionId 必须是非空字符串' }, 400);
    }
    const restoreBase = parsed['restoreBase'];
    if (restoreBase !== undefined && typeof restoreBase !== 'boolean') {
      return c.json({ error: 'restoreBase 必须是布尔值' }, 400);
    }
    const rawEpoch = parsed['epoch'] ?? parsed['expectedEpoch'];
    if (
      rawEpoch !== undefined &&
      (typeof rawEpoch !== 'number' || !Number.isInteger(rawEpoch) || rawEpoch < 0)
    ) {
      return c.json({ error: 'epoch 必须是非负整数' }, 400);
    }
    try {
      const result = await retireVersion(deps, {
        versionId,
        workspaceId: deps.config.workspaceId,
        graphId,
        nodeId,
        ...(reason === undefined ? {} : { reason: reason as string }),
        ...(fallbackVersionId === undefined || fallbackVersionId === null
          ? {}
          : { fallbackVersionId: fallbackVersionId as string }),
        ...(restoreBase === undefined ? {} : { restoreBase: restoreBase as boolean }),
        ...(rawEpoch === undefined ? {} : { expectedEpoch: rawEpoch as number }),
        actor: 'manual',
      });
      return c.json({
        changed: result.changed,
        version: result.version,
        ...(result.revision === undefined ? {} : { revision: result.revision }),
        ...(result.mutate === undefined
          ? {}
          : {
              graph: result.mutate.graph,
              blackboard: result.mutate.blackboard,
              diff: result.mutate.diff,
              canUndo: result.mutate.canUndo,
              canRedo: result.mutate.canRedo,
            }),
        ...(result.epoch === undefined ? {} : { epoch: result.epoch }),
        ...(result.toVersionId === undefined ? {} : { toVersionId: result.toVersionId }),
      });
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  api.post(SKILL_EVOLUTION_ROUTES.rollbackTo, async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;
    const parsed = await parseObjectBody(c);
    if (parsed instanceof Response) return parsed;
    const { graphId, nodeId, targetVersionId } = parsed;
    if (
      typeof graphId !== 'string' ||
      graphId === '' ||
      typeof nodeId !== 'string' ||
      nodeId === '' ||
      typeof targetVersionId !== 'string' ||
      targetVersionId === ''
    ) {
      return c.json({ error: 'graphId、nodeId 和 targetVersionId 必填' }, 400);
    }
    const reasonRaw = parsed['reason'] ?? parsed['reasonCode'];
    if (reasonRaw !== undefined && typeof reasonRaw !== 'string') {
      return c.json({ error: 'reason 必须是字符串' }, 400);
    }
    const rawEpoch = parsed['epoch'] ?? parsed['expectedEpoch'];
    if (
      rawEpoch !== undefined &&
      (typeof rawEpoch !== 'number' || !Number.isInteger(rawEpoch) || rawEpoch < 0)
    ) {
      return c.json({ error: 'epoch 必须是非负整数' }, 400);
    }
    try {
      const result = await rollbackToVersion(deps, {
        workspaceId: deps.config.workspaceId,
        graphId,
        nodeId,
        targetVersionId,
        actor: 'manual',
        reasonCode:
          typeof reasonRaw === 'string' && reasonRaw !== '' ? reasonRaw : 'manual_rollback',
        ...(rawEpoch === undefined ? {} : { expectedEpoch: rawEpoch as number }),
      });
      return c.json({
        changed: result.changed,
        version: result.version,
        ...(result.fromVersionId === undefined ? {} : { fromVersionId: result.fromVersionId }),
        ...(result.toVersionId === undefined ? {} : { toVersionId: result.toVersionId }),
        ...(result.revision === undefined ? {} : { revision: result.revision }),
        ...(result.mutate === undefined
          ? {}
          : {
              graph: result.mutate.graph,
              blackboard: result.mutate.blackboard,
              diff: result.mutate.diff,
              canUndo: result.mutate.canUndo,
              canRedo: result.mutate.canRedo,
            }),
        ...(result.epoch === undefined ? {} : { epoch: result.epoch }),
        ...(result.applySummary === undefined ? {} : { applySummary: result.applySummary }),
      });
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  api.post(SKILL_EVOLUTION_ROUTES.trials, async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;
    const parsed = await parseObjectBody(c);
    if (parsed instanceof Response) return parsed;
    const { graphId, nodeId, candidateVersionId, mode } = parsed;
    if (
      typeof graphId !== 'string' ||
      graphId === '' ||
      typeof nodeId !== 'string' ||
      nodeId === '' ||
      typeof candidateVersionId !== 'string' ||
      candidateVersionId === ''
    ) {
      return c.json({ error: 'graphId、nodeId 和 candidateVersionId 必填' }, 400);
    }
    if (mode !== 'shadow' && mode !== 'nextN') {
      return c.json({ error: 'mode 必须是 shadow 或 nextN' }, 400);
    }
    const baselineVersionId = parsed['baselineVersionId'];
    if (
      baselineVersionId !== undefined &&
      baselineVersionId !== null &&
      (typeof baselineVersionId !== 'string' || baselineVersionId === '')
    ) {
      return c.json({ error: 'baselineVersionId 必须是非空字符串' }, 400);
    }
    const sourceRunId = parsed['sourceRunId'];
    if (
      sourceRunId !== undefined &&
      sourceRunId !== null &&
      (typeof sourceRunId !== 'string' || sourceRunId === '')
    ) {
      return c.json({ error: 'sourceRunId 必须是非空字符串' }, 400);
    }
    const itemKey = parsed['itemKey'];
    if (itemKey !== undefined && itemKey !== null && typeof itemKey !== 'string') {
      return c.json({ error: 'itemKey 必须是字符串' }, 400);
    }
    const itemKeys = parsed['itemKeys'];
    if (
      itemKeys !== undefined &&
      (!Array.isArray(itemKeys) ||
        itemKeys.some((key) => typeof key !== 'string' || key === ''))
    ) {
      return c.json({ error: 'itemKeys 必须是字符串数组' }, 400);
    }
    const sampleN = parsed['sampleN'];
    if (
      sampleN !== undefined &&
      (typeof sampleN !== 'number' || !Number.isInteger(sampleN) || sampleN < 1)
    ) {
      return c.json({ error: 'sampleN 必须是正整数' }, 400);
    }
    try {
      const result = await startSkillVersionTrial(deps, {
        workspaceId: deps.config.workspaceId,
        graphId,
        nodeId,
        candidateVersionId,
        mode,
        ...(baselineVersionId === undefined || baselineVersionId === null
          ? {}
          : { baselineVersionId: baselineVersionId as string }),
        ...(sourceRunId === undefined || sourceRunId === null
          ? {}
          : { sourceRunId: sourceRunId as string }),
        ...(typeof itemKey === 'string' ? { itemKey } : {}),
        ...(itemKeys === undefined ? {} : { itemKeys: itemKeys as string[] }),
        ...(sampleN === undefined ? {} : { sampleN: sampleN as number }),
      });
      return c.json({
        trial: result.trial,
        ...(result.runId === undefined ? {} : { runId: result.runId }),
      });
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  api.get(SKILL_EVOLUTION_ROUTES.trials, async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;
    const graphId = c.req.query('graphId');
    if (typeof graphId !== 'string' || graphId === '') {
      return c.json({ error: 'graphId 必填' }, 400);
    }
    const nodeId = c.req.query('nodeId');
    try {
      await reconcileActiveTrials(deps, {
        workspaceId: deps.config.workspaceId,
        graphId,
        ...(typeof nodeId === 'string' && nodeId !== '' ? { nodeId } : {}),
      });
      const trials = await listSkillVersionTrials(deps, {
        workspaceId: deps.config.workspaceId,
        graphId,
        ...(typeof nodeId === 'string' && nodeId !== '' ? { nodeId } : {}),
      });
      return c.json({ trials });
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  api.get(SKILL_EVOLUTION_ROUTES.trial, async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;
    const trialId = c.req.param('id');
    try {
      const result = await reconcileTrialProgress(deps, trialId, {
        workspaceId: deps.config.workspaceId,
      });
      return c.json({
        trial: result.trial,
        ...(result.comparison === undefined ? {} : { comparison: result.comparison }),
      });
    } catch (error) {
      return errorResponse(c, error);
    }
  });
}
