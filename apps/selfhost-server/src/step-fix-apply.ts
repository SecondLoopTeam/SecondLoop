import type {
  GraphIR,
  InteractionAnswerV1,
  InteractionCardRecord,
  InteractionCardV1,
  InteractionCardView,
  RespondInteractionCardResponse,
  SkillVariantOverride,
  SkillVariantPackage,
  StepEditTask,
  StepNode,
} from '@secondloop/core';
import { validateInteractionAnswer, validateInteractionCard, validateTypes } from '@secondloop/core';
import { scrubRunText } from '@secondloop/adapters-selfhost';
import type { SkillSelfTestRunner } from '@secondloop/adapters-selfhost';
import {
  STEP_EDIT_ACTIVE_STATUSES,
  STEP_EDIT_TASK_TTL_MS,
  claimAwaitingInputForAnswer,
  claimInteractionCardForSubmit,
  getInteractionCard,
  getStepEditTask,
  markInteractionCardApplied,
  revertInteractionCardToPending,
  settleInteractionCardAnswer,
  skipInteractionCard,
  updateStepEditTask,
  updateStepEditTaskStatusIf,
} from '@secondloop/db';
import type { InteractionIssue } from '@secondloop/core';
import type { Dependencies } from './deps.js';
import { applyScriptsPatches } from './linkage-scripts.js';
import { buildAppliedGraphs, evaluateFieldAlignmentGate, runStepEditJob } from './step-edit-runner.js';
import { FAILURE_DIAGNOSIS_INSTRUCTION } from './step-diagnosis.js';
import { NodeRerunError, triggerNodeRerun } from './node-rerun.js';
import { RevisionConflict, mutateDraft } from './workbench-routes.js';
import { evaluateSkillEvolutionGates, insertSkillEvolutionProposal } from './skill-evolve-guard.js';
import { computeStepDefinitionFingerprint } from './skill-evolution-fingerprint.js';
import { resolveRerunGraph } from './routes.js';

/**
 * Issue #95 WP2: applying a `skill_diff_confirm` decision atomically (draft + recovery snapshot +
 * optional single-step rerun), plus the step-edit respond seam the interaction-card route calls.
 *
 * The apply path never partially writes: every gate runs *before* `mutateDraft`, the rerun's port
 * compatibility is validated *before* the draft is written, and any gate/CAS failure reverts the
 * card to `pending` with a gentle human message. A `triggerRun` failure after a successful draft
 * write keeps the applied draft and returns `rerunError` (never rolls the operator's fix back).
 */

// ---------------------------------------------------------------------------
// applySkillFix
// ---------------------------------------------------------------------------

export interface ApplySkillFixParams {
  workspaceId: string;
  graphId: string;
  nodeId: string;
  taskId: string;
  cardId: string;
  action: 'apply_and_rerun' | 'apply_only';
  /** The failed source run to re-run (falls back to the task's `sourceRunId` when null). */
  sourceRunId: string | null;
  /** Test seam: inject the Gate 3 self-test runner so a unit test never boots a container. */
  selfTestRunner?: SkillSelfTestRunner;
}

export interface ApplySkillFixResult {
  revision: number;
  proposalId?: string;
  runId?: string;
  rerunError?: { message: string };
}

export class SkillFixApplyError extends Error {
  constructor(
    readonly httpStatus: 400 | 409 | 422,
    readonly code:
      | 'revision_conflict'
      | 'gate_failed'
      | 'not_ready'
      | 'no_op'
      | 'step_ports_changed'
      | 'apply_failed',
    message: string,
    readonly details?: {
      failures?: Array<{ gate: string; message: string }>;
      currentRevision?: number;
    },
  ) {
    super(message);
    this.name = 'SkillFixApplyError';
  }
}

function variantPackage(variant: SkillVariantOverride | undefined): SkillVariantPackage | undefined {
  if (variant === undefined || variant === null) return undefined;
  return { skillMarkdown: variant.skillMarkdown ?? '', scripts: { ...(variant.scripts ?? {}) } };
}

function gateFailureMessage(failures: readonly { gate: string; script?: string; message: string }[]): string {
  if (failures.length === 0) return '技能安检未通过，请重试。';
  return `技能安检未通过：${failures
    .map((failure) => (failure.script === undefined ? `[${failure.gate}] ${failure.message}` : `[${failure.gate}:${failure.script}] ${failure.message}`))
    .join('；')}`;
}

/**
 * Run the FULL write-time safety chain, then atomically apply the pending skill fix.
 *
 * Order (Spec §4.5): gates (Gate1 real-manifest syntax / Gate2 sensitive / Gate3 offline self-test
 * / field-alignment / type validity) → for `apply_and_rerun`, a non-writing `resolveRerunGraph`
 * port check → `mutateDraft` (one revision, one undo) → applied proposal row (best-effort) →
 * `triggerNodeRerun`. Throws {@link SkillFixApplyError} for every pre-write failure.
 */
export async function applySkillFix(
  deps: Dependencies,
  params: ApplySkillFixParams,
): Promise<ApplySkillFixResult> {
  const workspaceId = deps.config.workspaceId;
  const task = await getStepEditTask(deps.db, params.taskId);
  if (task === null) {
    throw new SkillFixApplyError(422, 'not_ready', '修改任务不存在或已结束，请刷新后重试。');
  }
  const draft = await deps.workbench.load(workspaceId, task.graphId);
  if (draft === null) {
    throw new SkillFixApplyError(422, 'not_ready', '当前工作流草稿不存在，请重新打开后再试。');
  }
  // Status + revision CAS: a moved draft must never be overwritten.
  if (task.status !== 'ready' || draft.revision !== task.baseRevision) {
    throw new SkillFixApplyError(
      409,
      'revision_conflict',
      '画布状态已变化（可能是新的手动修改或任务已结束），请刷新后重新诊断。',
      { currentRevision: draft.revision },
    );
  }

  const mutations = task.lastValidDraft ?? [];
  const scriptsPatches = task.lastValidScriptsPatches ?? [];
  const workingMutations = applyScriptsPatches(mutations, scriptsPatches, draft.graph);

  const nodeBefore = draft.graph.nodes.find((node) => node.id === task.nodeId);
  if (nodeBefore === undefined || nodeBefore.nodeType !== 'step') {
    throw new SkillFixApplyError(422, 'not_ready', '目标步骤已不存在，请刷新后重试。');
  }
  const before = variantPackage(nodeBefore.skillRef?.variant);
  const { candidateGraph, modelGraph } = buildAppliedGraphs(draft.graph, mutations, scriptsPatches);
  const nodeAfter = candidateGraph.nodes.find(
    (node): node is StepNode => node.id === task.nodeId && node.nodeType === 'step',
  );
  const after = nodeAfter === undefined ? undefined : variantPackage(nodeAfter.skillRef?.variant);
  if (before === undefined || after === undefined) {
    throw new SkillFixApplyError(422, 'no_op', '本次修改没有产生可应用的技能改动。');
  }
  const reason = (task.prevDraftSummary?.summary ?? '按本次报错修复该步骤的技能规范').slice(0, 300);

  // --- Full gate chain (Gate1 incl. real parseSkillManifest, Gate2 sensitive, Gate3 self-test) ---
  const gateResult = await evaluateSkillEvolutionGates(
    {
      workspaceId,
      graphId: task.graphId,
      nodeId: task.nodeId,
      previousVariant: before,
      proposedVariant: after,
      summary: reason,
      proposedOutputs: nodeAfter?.outputs,
      runtimeOutputs: nodeBefore.outputs,
    },
    { deps, knownOneTimeValues: [], ...(params.selfTestRunner === undefined ? {} : { selfTestRunner: params.selfTestRunner }) },
  );
  if (!gateResult.ok) {
    throw new SkillFixApplyError(422, 'gate_failed', gateFailureMessage(gateResult.failures), {
      failures: gateResult.failures.map((failure) => ({
        gate: failure.gate,
        message: failure.script === undefined ? failure.message : `${failure.script}：${failure.message}`,
      })),
    });
  }

  // --- Field alignment / output-contract gate + type validity ---
  const alignment = evaluateFieldAlignmentGate(draft.graph, candidateGraph, task.nodeId, {
    requireReduction: false,
    modelGraph,
  });
  if (!alignment.ok) {
    throw new SkillFixApplyError(422, 'gate_failed', alignment.reason, {
      failures: [{ gate: 'alignment', message: alignment.reason }],
    });
  }
  const incompatible = validateTypes(candidateGraph).filter((diagnostic) => diagnostic.state === 'incompatible');
  if (incompatible.length > 0) {
    const message = `改动后的工作流存在类型不兼容：${incompatible.map((diagnostic) => diagnostic.message).join('；')}`;
    throw new SkillFixApplyError(422, 'gate_failed', message, {
      failures: incompatible.map((diagnostic) => ({ gate: 'alignment', message: diagnostic.message })),
    });
  }

  // --- For apply_and_rerun: validate the rerun graph (no write) BEFORE mutating the draft ---
  const sourceRunId = params.sourceRunId ?? task.sourceRunId ?? null;
  if (params.action === 'apply_and_rerun') {
    if (sourceRunId === null) {
      throw new SkillFixApplyError(422, 'not_ready', '找不到本次失败的运行，无法重跑。');
    }
    const resolved = await resolveRerunGraph(deps, {
      sourceRunId,
      nodeId: task.nodeId,
      scope: 'single',
    });
    if (resolved.status === 'step_ports_changed') {
      throw new SkillFixApplyError(422, 'step_ports_changed', resolved.message);
    }
    if (resolved.status !== 'ok') {
      throw new SkillFixApplyError(422, 'not_ready', '找不到本次失败的运行或节点，无法重跑。');
    }
  }

  // --- Write the draft (single revision bump + single undo snapshot, default origin) ---
  let applied;
  try {
    applied = await mutateDraft(deps, {
      graphId: task.graphId,
      baseRevision: draft.revision,
      mutations: workingMutations,
      label: 'AI 按报错修复技能',
    });
  } catch (error: unknown) {
    if (error instanceof RevisionConflict) {
      throw new SkillFixApplyError(409, 'revision_conflict', '画布已有新的手动修改（版本冲突），请刷新后重新诊断。', {
        currentRevision: error.revision,
      });
    }
    throw new SkillFixApplyError(422, 'apply_failed', '未能写入修改，请重试。');
  }
  const revision = applied.revision;
  if (revision === undefined) {
    throw new SkillFixApplyError(422, 'apply_failed', '未能写入修改，请重试。');
  }

  // --- Record an `applied` proposal so the existing single-node restore can revert it ---
  const appliedNode = applied.graph.nodes.find(
    (node): node is StepNode => node.id === task.nodeId && node.nodeType === 'step',
  );
  const definitionFingerprint = computeStepDefinitionFingerprint(appliedNode ?? nodeBefore);
  let proposalId: string | undefined;
  try {
    const row = await insertSkillEvolutionProposal(deps, {
      workspaceId,
      graphId: task.graphId,
      nodeId: task.nodeId,
      baseRevision: draft.revision,
      preChangeRevision: draft.revision,
      previousVariant: before,
      proposedVariant: after,
      summary: reason,
      status: 'applied',
      definitionFingerprint,
      baseVariant: before,
    });
    proposalId = row.id;
  } catch (error: unknown) {
    // The draft is already applied and undoable; a proposal-row failure must not roll it back.
    console.error('[step-fix-apply] proposal insert failed after apply', {
      taskId: task.id,
      error: error instanceof Error ? error.message : String(error),
    });
  }

  // --- Rerun (only apply_and_rerun); triggerRun failure keeps the applied draft ---
  let runId: string | undefined;
  let rerunError: { message: string } | undefined;
  if (params.action === 'apply_and_rerun' && sourceRunId !== null) {
    try {
      const result = await triggerNodeRerun(deps, {
        sourceRunId,
        nodeId: task.nodeId,
        scope: 'single',
      });
      runId = result.runId;
    } catch (error: unknown) {
      const detail = error instanceof NodeRerunError ? error.message : '启动重跑失败';
      rerunError = { message: `已应用修改，但重跑启动失败（${detail}），可稍后点击「重新单步重跑」重试。` };
      console.error('[step-fix-apply] rerun failed after apply', {
        taskId: task.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return {
    revision,
    ...(proposalId === undefined ? {} : { proposalId }),
    ...(runId === undefined ? {} : { runId }),
    ...(rerunError === undefined ? {} : { rerunError }),
  };
}

// ---------------------------------------------------------------------------
// Respond seam for step_edit-scope cards
// ---------------------------------------------------------------------------

export interface RespondStepEditParams {
  workspaceId: string;
  cardId: string;
  request: { answer?: unknown; skip?: boolean };
  /** Test seam: forwarded to Gate 3 so a unit test never boots a container. */
  selfTestRunner?: SkillSelfTestRunner;
}

export type RespondStepEditOutcome =
  | { ok: true; response: RespondInteractionCardResponse }
  | { ok: false; httpStatus: 400 | 404 | 409 | 422; body: Record<string, unknown> };

function ok(response: Omit<RespondInteractionCardResponse, 'ok'>): RespondStepEditOutcome {
  return { ok: true, response: { ok: true, ...response } };
}

function err(
  httpStatus: 400 | 404 | 409 | 422,
  body: Record<string, unknown>,
): RespondStepEditOutcome {
  return { ok: false, httpStatus, body };
}

/** Map a persisted card to the wire view, re-validating its payload at the exit (never leaks bad data). */
function toView(record: InteractionCardRecord): InteractionCardView {
  const validation = validateInteractionCard(record.payload);
  return {
    id: record.id,
    graphId: record.graphId,
    scope: record.scope,
    kind: record.kind,
    version: record.version,
    status: record.status,
    ...(validation.ok ? { card: validation.card } : {}),
    response: record.response,
    answerSummary: record.answerSummary,
    nodeId: record.nodeId,
    taskId: record.taskId,
    runId: record.runId,
    errorMessage: record.errorMessage,
    consumedAt: record.consumedAt,
    submittingAt: record.submittingAt,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

type ClaimOutcome =
  | { kind: 'claimed' }
  | { kind: 'replayed'; view: InteractionCardView }
  | { kind: 'error'; outcome: RespondStepEditOutcome };

/** CAS the card `pending → submitting`; classify the reject so a double-submit is honest. */
async function claimCardForAnswer(
  deps: Dependencies,
  record: InteractionCardRecord,
  answer: InteractionAnswerV1,
): Promise<ClaimOutcome> {
  const claimed = await claimInteractionCardForSubmit(deps.db, record.id, Date.now());
  if (claimed !== null) return { kind: 'claimed' };
  const current = await getInteractionCard(deps.db, record.workspaceId, record.id);
  if (current === null) return { kind: 'error', outcome: err(404, { error: 'not_found' }) };
  if (current.status === 'submitting') {
    return { kind: 'error', outcome: err(409, { error: 'interaction_submitting' }) };
  }
  if (current.status === 'answered' || current.status === 'applied' || current.status === 'skipped') {
    if (JSON.stringify(current.response) === JSON.stringify(answer)) {
      return { kind: 'replayed', view: toView(current) };
    }
    return { kind: 'error', outcome: err(409, { error: 'interaction_already_settled' }) };
  }
  return { kind: 'error', outcome: err(409, { error: 'interaction_not_pending' }) };
}

/** Stop a task bound to a skipped *direction* card so the single-active slot is released. */
async function stopTaskForSkip(deps: Dependencies, taskId: string): Promise<void> {
  await updateStepEditTaskStatusIf(
    deps.db,
    taskId,
    'stopped',
    STEP_EDIT_ACTIVE_STATUSES,
    { expiresAt: Date.now() + STEP_EDIT_TASK_TTL_MS },
    Date.now(),
  ).catch(() => undefined);
}

/** Compose the Phase C instruction + diagnosis context from the stored plan + the chosen answer. */
function composeResume(
  task: StepEditTask,
  answer: InteractionAnswerV1,
): { instruction: string; context: string } {
  const plan = task.diagnosisPlan ?? null;
  const optionId = answer.kind === 'single_choice' ? answer.optionId : undefined;
  const other = answer.kind === 'single_choice' ? answer.other : undefined;
  const direction = optionId === undefined ? undefined : plan?.directions.find((entry) => entry.id === optionId);
  let instruction: string;
  if (direction !== undefined) {
    instruction = `按所选修复方向「${direction.label}」修复：${direction.instruction}`;
  } else if (other !== undefined) {
    instruction = `按用户补充的修复方向修复：${other}`;
  } else {
    instruction = FAILURE_DIAGNOSIS_INSTRUCTION;
  }
  if (direction !== undefined && other !== undefined) instruction = `${instruction}；用户补充：${other}`;

  const rootCause = plan?.rootCause ?? '（未记录根因）';
  const context = [
    '## 分诊根因',
    rootCause,
    ...(plan?.summary === undefined || plan.summary === '' ? [] : ['', '## 分诊结论', plan.summary]),
    ...(other === undefined ? [] : ['', '## 用户补充', other]),
  ].join('\n');
  return { instruction, context };
}

async function resumePhaseC(
  deps: Dependencies,
  task: StepEditTask,
  instruction: string,
  diagnosisContext: string,
): Promise<void> {
  // Refresh the CAS baseline to the latest draft revision before resuming (P2-6).
  const draft = await deps.workbench.load(deps.config.workspaceId, task.graphId).catch(() => null);
  const latestRevision = draft?.revision;
  await updateStepEditTask(
    deps.db,
    task.id,
    'running',
    { instruction, ...(latestRevision === undefined ? {} : { baseRevision: latestRevision }) },
    Date.now(),
  );
  const resumeTask: StepEditTask = {
    ...task,
    instruction,
    ...(latestRevision === undefined ? {} : { baseRevision: latestRevision }),
  };
  void runStepEditJob({ task: resumeTask, deps, instructionOverride: instruction, diagnosisContext }).catch(
    (error: unknown) => {
      console.error('[step-fix-apply] resume runner crashed', {
        taskId: task.id,
        error: error instanceof Error ? error.message : String(error),
      });
    },
  );
}

async function respondSingleChoice(
  deps: Dependencies,
  record: InteractionCardRecord,
  answer: InteractionAnswerV1,
  summary: string,
): Promise<RespondStepEditOutcome> {
  const claim = await claimCardForAnswer(deps, record, answer);
  if (claim.kind === 'replayed') return ok({ replayed: true, card: claim.view });
  if (claim.kind === 'error') return claim.outcome;

  const taskId = record.taskId;
  if (taskId === null) {
    await revertInteractionCardToPending(deps.db, record.id, '任务已失效', Date.now()).catch(() => undefined);
    return err(409, { error: 'task_not_awaiting_input' });
  }
  const claimedTask = await claimAwaitingInputForAnswer(deps.db, taskId, record.id, Date.now());
  if (claimedTask === null) {
    await revertInteractionCardToPending(deps.db, record.id, '任务已不在等待作答状态，请刷新后重试。', Date.now()).catch(
      () => undefined,
    );
    return err(409, { error: 'task_not_awaiting_input' });
  }
  const settled = await settleInteractionCardAnswer(
    deps.db,
    record.id,
    { response: answer, answerSummary: summary },
    Date.now(),
  );
  if (settled === null) return err(409, { error: 'interaction_not_pending' });
  await deps.stepEditEvents
    .append(taskId, { kind: 'interaction_answered', phase: 'awaiting_input', payload: { cardId: record.id, summary } })
    .catch(() => undefined);

  const { instruction, context } = composeResume(claimedTask, answer);
  await resumePhaseC(deps, claimedTask, instruction, context);
  return ok({ card: toView(settled), continuation: { kind: 'step_edit_resume', taskId } });
}

async function respondSkillDiffConfirm(
  deps: Dependencies,
  record: InteractionCardRecord,
  answer: InteractionAnswerV1,
  summary: string,
  selfTestRunner?: SkillSelfTestRunner,
): Promise<RespondStepEditOutcome> {
  const action = answer.kind === 'skill_diff_confirm' ? answer.action : 'skip';
  const note = answer.kind === 'skill_diff_confirm' ? answer.note : undefined;

  if (action === 'discuss') {
    const claim = await claimCardForAnswer(deps, record, answer);
    if (claim.kind === 'replayed') return ok({ replayed: true, card: claim.view });
    if (claim.kind === 'error') return claim.outcome;
    const settled = await settleInteractionCardAnswer(
      deps.db,
      record.id,
      { response: answer, answerSummary: summary },
      Date.now(),
    );
    if (settled === null) return err(409, { error: 'interaction_not_pending' });
    const taskId = record.taskId;
    if (taskId !== null && note !== undefined && note.trim() !== '') {
      const claimed = await deps.stepEditTasks.claimForContinue(taskId, note.trim());
      if (claimed !== null) {
        await resumePhaseC(deps, claimed, note.trim(), `## 用户补充讨论\n${note.trim()}`);
        return ok({ card: toView(settled), continuation: { kind: 'step_edit_resume', taskId } });
      }
    }
    // Q3: discuss with no note keeps the task `ready` — the drawer just focuses the input box.
    return ok({ card: toView(settled) });
  }

  if (action !== 'apply_and_rerun' && action !== 'apply_only') {
    return err(400, { error: 'bad_action' });
  }

  const claim = await claimCardForAnswer(deps, record, answer);
  if (claim.kind === 'replayed') return ok({ replayed: true, card: claim.view });
  if (claim.kind === 'error') return claim.outcome;

  const taskId = record.taskId;
  if (taskId === null || record.nodeId === null) {
    await revertInteractionCardToPending(deps.db, record.id, '任务已失效', Date.now()).catch(() => undefined);
    return err(409, { error: 'task_not_ready' });
  }

  let result: ApplySkillFixResult;
  try {
    result = await applySkillFix(deps, {
      workspaceId: record.workspaceId,
      graphId: record.graphId,
      nodeId: record.nodeId,
      taskId,
      cardId: record.id,
      action,
      sourceRunId: record.runId,
      ...(selfTestRunner === undefined ? {} : { selfTestRunner }),
    });
  } catch (error: unknown) {
    const message = error instanceof SkillFixApplyError ? error.message : '应用修改失败，请重试。';
    await revertInteractionCardToPending(deps.db, record.id, message, Date.now()).catch(() => undefined);
    if (error instanceof SkillFixApplyError) {
      return {
        ok: false,
        httpStatus: error.httpStatus,
        body: {
          error: error.code,
          message: error.message,
          ...(error.details?.failures === undefined ? {} : { failures: error.details.failures }),
          ...(error.details?.currentRevision === undefined ? {} : { currentRevision: error.details.currentRevision }),
        },
      };
    }
    return err(422, { error: 'apply_failed', message });
  }

  const applied = await markInteractionCardApplied(
    deps.db,
    record.id,
    {
      response: answer,
      answerSummary: summary,
      proposalId: result.proposalId ?? null,
      appliedRevision: result.revision,
      rerunId: result.runId ?? null,
    },
    Date.now(),
  );
  await updateStepEditTaskStatusIf(
    deps.db,
    taskId,
    'applied',
    ['ready'],
    { expiresAt: Date.now() + STEP_EDIT_TASK_TTL_MS },
    Date.now(),
  ).catch(() => undefined);
  await deps.stepEditEvents
    .append(taskId, {
      kind: 'applied',
      phase: 'ready',
      payload: {
        summary,
        mutations: [],
        affectedNodeIds: [record.nodeId],
        singleUndo: true,
        revision: result.revision,
        ...(result.proposalId === undefined ? {} : { proposalId: result.proposalId }),
        ...(result.runId === undefined ? {} : { runId: result.runId }),
        ...(result.rerunError === undefined ? {} : { rerunError: result.rerunError }),
      },
    })
    .catch(() => undefined);

  const cardView = applied === null ? toView({ ...record, status: 'applied' }) : toView(applied);
  return ok({
    card: cardView,
    continuation: { kind: 'step_edit_resume', taskId },
    result: {
      revision: result.revision,
      ...(result.proposalId === undefined ? {} : { proposalId: result.proposalId }),
      ...(result.runId === undefined ? {} : { runId: result.runId }),
      ...(result.rerunError === undefined ? {} : { rerunError: result.rerunError }),
    },
  });
}

/**
 * The step-edit respond seam (WP1's interaction-card route delegates `scope='step_edit'` cards here).
 *
 * Loads + validates the card, applies `{skip:true}` universally, then dispatches a `single_choice`
 * (resume Phase C from the chosen direction) or `skill_diff_confirm` (apply/discuss/skip). All CAS
 * is on the durable card row, so a double-submit replays or 409s honestly.
 */
export async function respondStepEditInteraction(
  deps: Dependencies,
  params: RespondStepEditParams,
): Promise<RespondStepEditOutcome> {
  const { workspaceId, cardId } = params;
  const record = await getInteractionCard(deps.db, workspaceId, cardId);
  if (record === null || record.scope !== 'step_edit') return err(404, { error: 'not_found' });

  // Universal skip.
  if (params.request.skip === true) {
    const skipped = await skipInteractionCard(deps.db, record.id, Date.now());
    if (skipped === null) {
      const current = await getInteractionCard(deps.db, workspaceId, record.id);
      if (
        current !== null &&
        (current.status === 'skipped' || current.status === 'answered' || current.status === 'applied')
      ) {
        return ok({ replayed: true, card: toView(current) });
      }
      return err(409, { error: 'interaction_not_pending' });
    }
    // Skip semantics (WP1 seam contract):
    // - a direction card belongs to an `awaiting_input` task -> stop it so the single-active slot is
    //   released (the user abandoned this diagnosis);
    // - a skill_diff_confirm card belongs to a `ready` task -> keep it `ready` (the user declined to
    //   apply this round but the preview stays; they can still apply/continue/discard from the drawer).
    if (record.taskId !== null && record.kind === 'single_choice') {
      await stopTaskForSkip(deps, record.taskId);
    }
    return ok({ card: toView(skipped) });
  }

  const payload: InteractionCardV1 = record.payload;
  const validation = validateInteractionAnswer(payload, params.request.answer);
  if (!validation.ok) {
    return err(400, { error: 'invalid_answer', issues: validation.issues as InteractionIssue[] });
  }

  if (payload.kind === 'single_choice') {
    return respondSingleChoice(deps, record, validation.answer, validation.summary);
  }
  if (payload.kind === 'skill_diff_confirm') {
    return respondSkillDiffConfirm(deps, record, validation.answer, validation.summary, params.selfTestRunner);
  }
  return err(400, { error: 'unsupported_card_kind' });
}
