import type {
  InteractionAnswerV1,
  InteractionCardRecord,
  InteractionCardV1,
  SkillVariantApplySummary,
  SkillVariantOverride,
  SkillVariantPackage,
  StepEditTask,
  StepNode,
} from '@secondloop/core';
import { summarizeInteractionAnswer, validateTypes } from '@secondloop/core';
import type { SkillSelfTestRunner } from '@secondloop/adapters-selfhost';
import {
  STEP_EDIT_ACTIVE_STATUSES,
  STEP_EDIT_TASK_TTL_MS,
  claimAwaitingInputForAnswer,
  getStepEditTask,
  updateStepEditTask,
  updateStepEditTaskStatusIf,
} from '@secondloop/db';
import type {
  Dependencies,
  StepEditInteractionResponder,
  StepEditInteractionRespondParams,
  StepEditInteractionRespondResult,
} from './deps.js';
import { subtreeEditableNodeIds } from './agent.js';
import { applyScriptsPatches } from './linkage-scripts.js';
import {
  buildAppliedGraphs,
  checkRequiredFieldsPreserved,
  evaluateFieldAlignmentGate,
  runStepEditJob,
} from './step-edit-runner.js';
import {
  FAILURE_DIAGNOSIS_INSTRUCTION,
  collectFailureEvidence,
  renderFailureEvidence,
} from './step-diagnosis.js';
import { NodeRerunError, triggerNodeRerun } from './node-rerun.js';
import { RevisionConflict, mutateDraft } from './workbench-routes.js';
import { sanitizeSkillVersionSummary } from './skill-version-state.js';
import {
  detectOutputContractChanges,
  evaluateSkillEvolutionGates,
  insertSkillEvolutionProposal,
} from './skill-evolve-guard.js';
import { computeStepDefinitionFingerprint } from './skill-evolution-fingerprint.js';
import { resolveRerunGraph } from './run-graph-helpers.js';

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
  /** Issue #147 P1-4: the #146 apply-linkage summary (expired proposals / cancelled trials / unfrozen). */
  applySummary?: SkillVariantApplySummary;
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
 * / field-alignment / port-contract retention / type validity) → for `apply_and_rerun`, a
 * non-writing `resolveRerunGraph` port check → `mutateDraft` (one revision, one undo) → applied
 * proposal row (best-effort) → `triggerNodeRerun`. Throws {@link SkillFixApplyError} for every
 * pre-write failure.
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
  // Issue #152: scrub raw failure text unconditionally (cross-run scrubber inside
  // `sanitizeSkillVersionSummary`), sanitise each candidate and skip empty/whitespace values so a
  // blank `prevDraftSummary` cannot mask the diagnosis rootCause. No UTF-16 .slice, so a 299-hanzi
  // + emoji string never leaves a lone high surrogate.
  const reason =
    sanitizeSkillVersionSummary(task.prevDraftSummary?.summary ?? '') ??
    sanitizeSkillVersionSummary(task.diagnosisPlan?.rootCause ?? '') ??
    '按本次报错修复该步骤的技能规范';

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

  // --- Field alignment / no-new-gap (always-on) + type validity ---
  const alignment = evaluateFieldAlignmentGate(draft.graph, candidateGraph, task.nodeId, {
    requireReduction: false,
    modelGraph,
  });
  if (!alignment.ok) {
    throw new SkillFixApplyError(422, 'gate_failed', alignment.reason, {
      failures: [{ gate: 'alignment', message: alignment.reason }],
    });
  }

  // --- P1-1: the port contract is frozen during a fix. Decoupled from `requireReduction` (which is
  // only for alignment tasks), the model may NOT delete or re-type a pre-existing `requiredFields`
  // key (step ports or their variant ports), nor narrow a frozen output port's media/cardinality/
  // requiredFields. Without this a fix could silently shrink a port contract that the diff card
  // never showed and `validateTypes` only warns about. Retention is checked against `modelGraph`
  // (the model's own edits before the server's corrective syncs), so a server-side sync never
  // reads as a model deletion.
  const editable = subtreeEditableNodeIds(draft.graph, task.nodeId);
  const removedFields = checkRequiredFieldsPreserved(draft.graph, modelGraph, editable);
  if (removedFields.length > 0) {
    const message = `不得删除或改动既有端口字段：${removedFields.join('；')}`;
    throw new SkillFixApplyError(422, 'gate_failed', message, {
      failures: [{ gate: 'alignment', message }],
    });
  }
  const contractChanges = detectOutputContractChanges(nodeBefore.outputs, nodeAfter?.outputs);
  if (contractChanges.length > 0) {
    const message = `输出端口契约发生变化（${contractChanges
      .map((change) => `${change.slot}.${change.field}: ${change.before || '∅'} → ${change.after || '∅'}`)
      .join('；')}），修复必须保持端口契约不变。`;
    throw new SkillFixApplyError(422, 'gate_failed', message, {
      failures: [{ gate: 'contract', message }],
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
      // Issue #152: persist the same human-readable reason as the version summary.
      changeSummary: reason,
      // Issue #146: a failure-diagnosis fix registers a `step_fix` version, never polluting the
      // automatic-evolution surface.
      variantOrigin: 'step_fix',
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
      origin: 'step_fix',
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
    ...(applied.applySummary === undefined ? {} : { applySummary: applied.applySummary }),
  };
}

// ---------------------------------------------------------------------------
// Respond seam for step_edit-scope cards (frozen WP1 contract in `deps.ts`)
// ---------------------------------------------------------------------------

function requireCardStore(deps: Dependencies) {
  const store = deps.interactionCards;
  if (store === undefined) {
    throw new SkillFixApplyError(422, 'not_ready', '交互卡片功能暂不可用，请稍后重试。');
  }
  return store;
}

/**
 * Skip the task bound to a skipped card, releasing (or preserving) the single-active slot.
 *
 * - direction card (`single_choice`) → the task MUST still be `awaiting_input`; stop it.
 * - `skill_diff_confirm` → the task MUST still be `ready`; keep it `ready` (the user declined to
 *   apply this round, but the preview stays reopenable).
 *
 * Requiring the expected status (P2-3) turns a concurrent answer/apply into a throw the WP1 route
 * turns into a revert-to-pending, instead of stranding a `running` task with no runner or showing
 * "skipped" over an already-applied draft.
 */
async function handleSkipTask(deps: Dependencies, record: InteractionCardRecord): Promise<void> {
  if (record.taskId === null) return;
  const task = await deps.stepEditTasks.load(record.taskId).catch(() => null);
  if (record.kind === 'single_choice') {
    if (task === null || task.status !== 'awaiting_input') {
      throw new SkillFixApplyError(409, 'not_ready', '该方向卡对应的诊断任务已不在等待作答状态，无法跳过。');
    }
    await updateStepEditTaskStatusIf(
      deps.db,
      record.taskId,
      'stopped',
      ['awaiting_input'],
      { expiresAt: Date.now() + STEP_EDIT_TASK_TTL_MS },
      Date.now(),
    );
    return;
  }
  if (task === null || task.status !== 'ready') {
    throw new SkillFixApplyError(409, 'not_ready', '该技能改动卡对应的任务已不在待确认状态，无法跳过。');
  }
  // skill_diff_confirm: keep `ready`.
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

/**
 * Resume Phase C with a diagnosis context that keeps THIS failure's evidence (P2-1). A discuss
 * follow-up must not shrink the model's view to the user's note alone.
 */
async function buildDiscussContext(
  deps: Dependencies,
  task: StepEditTask,
  note: string,
): Promise<string> {
  const parts: string[] = [];
  if (task.sourceRunId !== null && task.sourceRunId !== undefined) {
    const evidence = await collectFailureEvidence(deps, {
      workspaceId: deps.config.workspaceId,
      graphId: task.graphId,
      nodeId: task.nodeId,
      runId: task.sourceRunId,
      ...(task.sourceAttempt === null || task.sourceAttempt === undefined
        ? {}
        : { attempt: task.sourceAttempt }),
    }).catch(() => null);
    if (evidence !== null) parts.push(renderFailureEvidence(evidence));
  }
  const rootCause = task.diagnosisPlan?.rootCause;
  if (rootCause !== undefined && rootCause !== '') parts.push(`## 分诊根因\n${rootCause}`);
  parts.push(`## 用户补充讨论\n${note}`);
  return parts.join('\n\n');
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
  nowMs: number,
): Promise<StepEditInteractionRespondResult> {
  const store = requireCardStore(deps);
  const taskId = record.taskId;
  if (taskId === null) {
    throw new SkillFixApplyError(422, 'not_ready', '任务已失效，请刷新后重试。');
  }
  const claimedTask = await claimAwaitingInputForAnswer(deps.db, taskId, record.id, nowMs);
  if (claimedTask === null) {
    throw new SkillFixApplyError(409, 'not_ready', '任务已不在等待作答状态，请刷新后重试。');
  }
  const settled = await store.settleAnswer(record.id, { response: answer, answerSummary: summary }, nowMs);
  if (settled === null) {
    throw new SkillFixApplyError(409, 'not_ready', '交互卡片状态已变化，请刷新后重试。');
  }
  await deps.stepEditEvents
    .append(taskId, { kind: 'interaction_answered', phase: 'awaiting_input', payload: { cardId: record.id, summary } })
    .catch(() => undefined);

  const { instruction, context } = composeResume(claimedTask, answer);
  await resumePhaseC(deps, claimedTask, instruction, context);
  return { status: 'answered' };
}

async function respondSkillDiffConfirm(
  deps: Dependencies,
  record: InteractionCardRecord,
  answer: InteractionAnswerV1,
  summary: string,
  nowMs: number,
  selfTestRunner?: SkillSelfTestRunner,
): Promise<StepEditInteractionRespondResult> {
  const store = requireCardStore(deps);
  const action = answer.kind === 'skill_diff_confirm' ? answer.action : 'skip';
  const note = answer.kind === 'skill_diff_confirm' ? answer.note : undefined;
  const taskId = record.taskId;

  // P2-5: a legal `skip` answer (the card declares `skip`) means the same as `{skip:true}`. WP1
  // passes it through as an answer, so settle the card to `skipped` here.
  if (action === 'skip') {
    await handleSkipTask(deps, record);
    const skipped = await store.skip(record.id, nowMs);
    if (skipped === null) {
      throw new SkillFixApplyError(409, 'not_ready', '交互卡片状态已变化，请刷新后重试。');
    }
    return { status: 'skipped' };
  }

  if (action === 'discuss') {
    const settled = await store.settleAnswer(record.id, { response: answer, answerSummary: summary }, nowMs);
    if (settled === null) {
      throw new SkillFixApplyError(409, 'not_ready', '交互卡片状态已变化，请刷新后重试。');
    }
    if (taskId !== null && note !== undefined && note.trim() !== '') {
      const claimed = await deps.stepEditTasks.claimForContinue(taskId, note.trim());
      if (claimed !== null) {
        const context = await buildDiscussContext(deps, claimed, note.trim());
        await resumePhaseC(deps, claimed, note.trim(), context);
      }
    }
    // Q3: discuss with no note keeps the task `ready` — the drawer just focuses the input box.
    return { status: 'answered' };
  }

  if (action !== 'apply_and_rerun' && action !== 'apply_only') {
    throw new SkillFixApplyError(400, 'not_ready', '不支持的确认动作。');
  }
  if (taskId === null || record.nodeId === null) {
    throw new SkillFixApplyError(422, 'not_ready', '任务已失效，请刷新后重试。');
  }

  // On any pre-write failure we throw: the WP1 route reverts the card to `pending` (never a
  // partial draft write). The task is left untouched at `ready`.
  const result = await applySkillFix(deps, {
    workspaceId: deps.config.workspaceId,
    graphId: record.graphId,
    nodeId: record.nodeId,
    taskId,
    cardId: record.id,
    action,
    sourceRunId: record.runId,
    ...(selfTestRunner === undefined ? {} : { selfTestRunner }),
  });

  const applied = await store.markApplied(
    record.id,
    {
      response: answer,
      answerSummary: summary,
      proposalId: result.proposalId ?? null,
      appliedRevision: result.revision,
      rerunId: result.runId ?? null,
    },
    nowMs,
  );
  if (applied === null) {
    throw new SkillFixApplyError(409, 'not_ready', '交互卡片状态已变化，请刷新后重试。');
  }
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

  return {
    status: 'applied',
    result: {
      revision: result.revision,
      ...(result.proposalId === undefined ? {} : { proposalId: result.proposalId }),
      ...(result.runId === undefined ? {} : { runId: result.runId }),
      ...(result.rerunError === undefined ? {} : { rerunError: result.rerunError }),
      ...(result.applySummary === undefined ? {} : { applySummary: result.applySummary }),
    },
  };
}

/**
 * The step-edit respond seam (WP1's interaction-card route delegates `scope='step_edit'` cards here).
 *
 * The route has already validated the answer and CAS-claimed the card (`pending → submitting`); this
 * handler owns every side effect. For `action:'answer'` it MUST settle the card to a terminal status
 * itself (`answered` for discuss / single_choice, `applied` for apply, `skipped` for a skip answer).
 * For `action:'skip'` it moves the bound task (方向卡→`stopped`, `skill_diff_confirm`→keep `ready`)
 * and WP1 sets the card `skipped` after this returns. Errors are thrown; the route reverts the card
 * to `pending`.
 */
export async function respondStepEditInteraction(
  deps: Dependencies,
  params: StepEditInteractionRespondParams & { selfTestRunner?: SkillSelfTestRunner },
): Promise<StepEditInteractionRespondResult> {
  const record = params.card;
  if (record.scope !== 'step_edit') {
    throw new SkillFixApplyError(422, 'not_ready', '非步骤编辑交互卡片。');
  }

  if (params.action === 'skip') {
    await handleSkipTask(deps, record);
    return { status: 'skipped' };
  }

  const answer = params.answer;
  if (answer === undefined) {
    throw new SkillFixApplyError(400, 'not_ready', '缺少作答。');
  }
  const payload: InteractionCardV1 = record.payload;
  const summary = summarizeInteractionAnswer(payload, answer);

  if (payload.kind === 'single_choice') {
    return respondSingleChoice(deps, record, answer, summary, params.nowMs);
  }
  if (payload.kind === 'skill_diff_confirm') {
    return respondSkillDiffConfirm(deps, record, answer, summary, params.nowMs, params.selfTestRunner);
  }
  throw new SkillFixApplyError(422, 'not_ready', '不支持的交互卡片类型。');
}

/**
 * Bind {@link respondStepEditInteraction} to a concrete deps, producing the frozen
 * {@link StepEditInteractionResponder} the WP1 route calls. Wiring: `deps.stepEditInteractionResponder =
 * createStepEditInteractionResponder(deps)`.
 */
export function createStepEditInteractionResponder(
  deps: Dependencies,
  options?: { selfTestRunner?: SkillSelfTestRunner },
): StepEditInteractionResponder {
  return (params) =>
    respondStepEditInteraction(deps, {
      ...params,
      ...(options?.selfTestRunner === undefined
        ? {}
        : { selfTestRunner: options.selfTestRunner }),
    });
}
