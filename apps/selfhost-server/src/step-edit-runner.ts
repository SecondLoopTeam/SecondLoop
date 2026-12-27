import type {
  BuildPhase,
  DataTypeSpec,
  FieldKind,
  GraphIR,
  GraphMutation,
  ScriptsPatch,
  StepEditEventKind,
  StepEditGateSummary,
  StepEditPhase,
  StepEditScriptGateFailure,
  StepEditTask,
  StepNode,
} from '@secondloop/core';
import { scrubRunText, scrubRunValue } from '@secondloop/adapters-selfhost';
import {
  INTERACTION_CARD_VERSION,
  INTERACTION_CARD_MAX_DIFF_FILES,
  INTERACTION_CARD_MAX_EXCERPT,
  applyMutationsLenient,
  buildAlignmentItems,
  diffSkillVariants,
  validateInteractionCard,
} from '@secondloop/core';
import type {
  InteractionCardV1,
  SingleChoiceCardV1,
  SkillDiffAction,
  SkillDiffConfirmCardV1,
  SkillDiffFile,
  SkillVariantOverride,
  SkillVariantPackage,
} from '@secondloop/core';
import { STEP_EDIT_TASK_TTL_MS, createPendingInteractionCard, expireCardsForTask } from '@secondloop/db';
import { humanizeAgentError, loadMcpDirectory } from './agent-chat.js';
import { loadAgentModelContext, runBuildAgent, subtreeEditableNodeIds } from './agent.js';
import type { AgentMcpBoundTool } from './agent.js';
import { applyScriptsPatches, variantGateCandidates } from './linkage-scripts.js';
import { planDeterministicFieldSyncDetailed, planStepOutputSync } from './linkage-sync.js';
import { listSkillCatalog } from './skills.js';
import {
  FAILURE_DIAGNOSIS_INSTRUCTION,
  buildTriagePrompt,
  collectFailureEvidence,
  parseTriageResult,
  renderFailureEvidence,
} from './step-diagnosis.js';
import {
  evaluateStaticGates,
  SkillEvolutionGateError,
} from './skill-evolve-guard.js';
import {
  RevisionConflict,
  loadEnvironmentAndAccountSummaries,
  mutateDraft,
  readBrowserProfiles,
} from './workbench-routes.js';
import type { SkillEvolutionGateFailure } from './skill-evolve-guard.js';
import { sanitizeSkillVersionSummary } from './skill-version-state.js';
import type { Dependencies } from './deps.js';

/**
 * The single-step edit runner (Issue #82 WP1).
 *
 * A request-independent background task, aligned with {@link runBuildJob} (#35): once
 * `POST /api/step-edit-tasks` kicks it, the request has already returned, so a drawer close or a
 * browser refresh cannot orphan it. It loads the current draft, runs the SAME pausable
 * {@link runBuildAgent} at `node` scope (so the whole `stripAgentModelSlots` /
 * `resolveAgentModelMutations` / `enforceStepProvenance` protection chain already applies inside
 * the loop), maps every real callback to a persisted event, and NEVER writes `workflows` /
 * `workbench_drafts` — at `ready` it only publishes the cleaned proposal for the operator to
 * preview and apply (through the agent-origin gate in `mutateDraft`).
 */

const TERMINAL_STATUSES = ['ready', 'stopped', 'failed', 'applied', 'abandoned', 'expired'];

/**
 * Issue #83 2A: the runner's OWN hard cap on targeted script-gate repair rounds. Deliberately
 * independent of the evolution engine's cross-attempt `repair_brake`: a linkage edit may repair
 * its scripts at most twice, then it must stop rather than spend more model calls.
 */
const MAX_SCRIPT_REPAIR_ROUNDS = 2;
/**
 * Issue #83 1B regression: the runner's own hard cap on targeted field-alignment repair rounds.
 * A subtree linkage edit must make the target field gaps better, never worse; after two repair
 * attempts without progress it pauses for the operator instead of auto-applying a worse graph.
 */
const MAX_ALIGNMENT_REPAIR_ROUNDS = 2;
/** Undo-stack label for a 1B auto-applied linkage batch (one snapshot the operator can revert). */
const AUTO_APPLY_UNDO_LABEL = 'AI 联动修改';

function formatGateFailure(failure: StepEditScriptGateFailure): string {
  return failure.script === undefined ? failure.message : `${failure.script}：${failure.message}`;
}

/** Plain-language reason for a script-gate failure, exact enough for the model to repair. */
function gateReason(failures: readonly StepEditScriptGateFailure[]): string {
  return `脚本安检未通过：${failures.map(formatGateFailure).join('；')}`;
}

/** The targeted repair hint fed back as `initialRepair` on the next model round. */
function gateRepairHint(failures: readonly StepEditScriptGateFailure[]): string {
  return [
    '上一轮联动方案里的伴随脚本没有通过写前静态安检（语法 / 敏感信息）。',
    ...failures.map((failure) => `- ${formatGateFailure(failure)}`),
    '请只修复这些脚本问题，返回完整替换的 mutations 与 scriptsPatches；未提及的脚本文件必须保持原样，不要删除，也不要把脚本整包塞进 forkSkillVariant.scripts。',
  ].join('\n');
}

function toGateFailures(failures: readonly SkillEvolutionGateFailure[]): StepEditScriptGateFailure[] {
  return failures.map((failure) => ({
    gate: failure.gate,
    ...(failure.script === undefined ? {} : { script: failure.script }),
    message: failure.message,
  }));
}

/**
 * Run Gate 1 (syntax) + Gate 2 (sensitive) over every variant-touching mutation and script
 * patch in a linkage candidate. Gate 3 (container self-test) is intentionally not run here.
 */
async function evaluateCandidateScriptGate(
  graph: GraphIR,
  mutations: readonly GraphMutation[],
  scriptsPatches: readonly ScriptsPatch[],
): Promise<{ effectiveMutations: GraphMutation[]; failures: StepEditScriptGateFailure[] }> {
  let effectiveMutations: GraphMutation[];
  try {
    effectiveMutations = applyScriptsPatches(mutations, scriptsPatches, graph);
  } catch (error) {
    return {
      effectiveMutations: [...mutations],
      failures: [
        {
          gate: 'structure',
          message: error instanceof Error ? error.message : String(error),
        },
      ],
    };
  }
  const failures: SkillEvolutionGateFailure[] = [];
  for (const candidate of variantGateCandidates(graph, effectiveMutations)) {
    failures.push(...(await evaluateStaticGates(candidate.proposed, undefined, candidate.previousVariant)));
  }
  return { effectiveMutations, failures: toGateFailures(failures) };
}

/** One field-alignment gap on a single edge: the focused node and the fields it still misses. */
interface AlignmentGapSnapshot {
  focusNodeId: string;
  missingFields: string[];
}

/** The verdict of the 1B field-alignment gate before anything is written. */
interface FieldAlignmentGate {
  ok: boolean;
  reason: string;
  issues: string[];
}

function normalizeAlignmentField(field: string): string {
  return field.trim().toLowerCase();
}

/**
 * Issue #83 1B regression: fold the shared `buildAlignmentItems` projection into a per-edge
 * snapshot, restricted to the server-computed editable subtree (upstream/out-of-scope gaps are
 * not this edit's to fix and must not force it to fail).
 */
function alignmentGapSnapshot(
  graph: GraphIR,
  editable: ReadonlySet<string>,
): Map<string, AlignmentGapSnapshot> {
  const snapshot = new Map<string, AlignmentGapSnapshot>();
  for (const item of buildAlignmentItems(graph)) {
    if (!editable.has(item.focusNodeId)) continue;
    snapshot.set(item.key, { focusNodeId: item.focusNodeId, missingFields: item.missingFields });
  }
  return snapshot;
}

/**
 * Rebuild the graphs the apply path works with.
 *
 * - `modelGraph`: the graph after ONLY the model's mutations (+ folded script patches). This is
 *   the right base for the "existing `requiredFields` may not be deleted" check, because it
 *   isolates what the model actually removed from the server's own corrective sync below.
 * - `candidateGraph`: the graph `mutateDraft` actually saves — `modelGraph` plus the deterministic
 *   additive output-field sync and step-output sync it folds into the same batch. This is the
 *   right graph for the field-gap check, so a legitimate step→artifact fix completed by that
 *   deterministic sync is not falsely rejected.
 */
export function buildAppliedGraphs(
  graph: GraphIR,
  mutations: readonly GraphMutation[],
  scriptsPatches: readonly ScriptsPatch[],
): { modelGraph: GraphIR; candidateGraph: GraphIR } {
  const workingMutations = applyScriptsPatches(mutations, scriptsPatches, graph);
  const modelGraph = applyMutationsLenient(graph, workingMutations, { validate: false }).graph;
  const fieldSync = planDeterministicFieldSyncDetailed(graph, modelGraph, workingMutations);
  const outputSync = planStepOutputSync(modelGraph, workingMutations);
  const extra = [...outputSync, ...fieldSync.mutations];
  const candidateGraph =
    extra.length === 0
      ? modelGraph
      : applyMutationsLenient(graph, [...workingMutations, ...extra], { validate: false }).graph;
  return { modelGraph, candidateGraph };
}

/**
 * Whether an operator instruction is the 1B 「上下游联动对齐」 one.
 *
 * The drawer starts an alignment task with the exact sentence built by
 * `alignmentInstruction()` (`请按上下游联动对齐以下字段缺口：…`). We match its
 * distinctive body rather than any tweak of `syncDownstream`, so a normal single-step
 * edit on a canvas that already carries an unrelated field warning is NOT treated as an
 * alignment task (and thus is not required to reduce those gaps). Deliberately narrow:
 * a bare mention of 「对齐」 or 「联动」 in ordinary copy does not qualify.
 */
export function isAlignmentInstruction(instruction: string): boolean {
  return (
    instruction.includes('按上下游联动对齐以下字段缺口') ||
    instruction.includes('上下游联动对齐以下字段缺口')
  );
}

interface DeclaredFieldEntry {
  rawKey: string;
  kind: FieldKind;
}

/**
 * Every declared `requiredFields` channel (artifact / step port / variant port) inside the
 * editable set — including nested `elementType.requiredFields` (element-fanout contracts).
 *
 * `elementType` is itself a `DataTypeSpec`, so it can carry its own `requiredFields` and nest
 * further; an element-fanout gap is declared there and must be protected from deletion too.
 */
function requiredFieldsSnapshot(
  graph: GraphIR,
  editable: ReadonlySet<string>,
): Map<string, { label: string; fields: Map<string, DeclaredFieldEntry> }> {
  const channels = new Map<string, { label: string; fields: Map<string, DeclaredFieldEntry> }>();
  const visit = (key: string, label: string, spec: DataTypeSpec | undefined): void => {
    if (spec === undefined) return;
    const fields = spec.requiredFields;
    if (fields !== undefined && Object.keys(fields).length > 0) {
      const map = channels.get(key)?.fields ?? new Map<string, DeclaredFieldEntry>();
      for (const [rawKey, kind] of Object.entries(fields)) {
        map.set(normalizeAlignmentField(rawKey), { rawKey, kind });
      }
      channels.set(key, { label, fields: map });
    }
    if (spec.elementType !== undefined) {
      visit(`${key}:element`, `${label} 的元素`, spec.elementType);
    }
  };
  for (const node of graph.nodes) {
    if (!editable.has(node.id)) continue;
    if (node.nodeType === 'artifact') {
      visit(`artifact:${node.id}`, `产物「${node.id}」`, node.dataType);
      continue;
    }
    for (const port of node.inputs ?? []) {
      visit(`step:${node.id}:in:${port.slot}`, `步骤「${node.id}」输入端口「${port.slot}」`, port.dataType);
    }
    for (const port of node.outputs ?? []) {
      visit(`step:${node.id}:out:${port.slot}`, `步骤「${node.id}」输出端口「${port.slot}」`, port.dataType);
    }
    const variant = node.skillRef?.variant;
    if (variant !== undefined) {
      for (const port of variant.inputs ?? []) {
        visit(`variant:${node.id}:in:${port.slot}`, `步骤「${node.id}」私有输入端口「${port.slot}」`, port.dataType);
      }
      for (const port of variant.outputs ?? []) {
        visit(`variant:${node.id}:out:${port.slot}`, `步骤「${node.id}」私有输出端口「${port.slot}」`, port.dataType);
      }
    }
  }
  return channels;
}

/**
 * Issue #83 alignment bypass guard: an alignment edit may ADD field declarations but may not
 * DELETE (or re-type) any pre-existing `requiredFields` key inside the editable subtree —
 * otherwise deleting an upstream step's output declarations or a downstream input's fields
 * would make the gap count drop to 0 without actually补齐 anything. Case-insensitive on keys.
 */
export function checkRequiredFieldsPreserved(
  beforeGraph: GraphIR,
  candidateGraph: GraphIR,
  editable: ReadonlySet<string>,
): string[] {
  const before = requiredFieldsSnapshot(beforeGraph, editable);
  const after = requiredFieldsSnapshot(candidateGraph, editable);
  const violations: string[] = [];
  for (const [channelKey, channel] of before) {
    const next = after.get(channelKey)?.fields;
    for (const [normalized, entry] of channel.fields) {
      if (next === undefined || !next.has(normalized)) {
        violations.push(`${channel.label} 原有字段 ${entry.rawKey} 被删除`);
      } else if (next.get(normalized)?.kind !== entry.kind) {
        violations.push(`${channel.label} 原有字段 ${entry.rawKey} 的类型被改动`);
      }
    }
  }
  return violations;
}

/**
 * Deterministic field-alignment gate (Issue #83 regression).
 *
 * Compares the editable-subtree field gaps before vs after the candidate mutations:
 * - the new graph may NEVER add a field warning (per-gap edge key + missing field, not a count);
 *   this is always-on for every step-edit task;
 * - only when the task is an *alignment* task (`requireReduction`) must the edit strictly
 *   reduce the existing target gaps AND preserve every pre-existing `requiredFields` key on
 *   both the step ports and their variant ports, including nested `elementType.requiredFields`
 *   (so a gap cannot be "fixed" by deleting declarations). The retention check compares
 *   against `modelGraph` (the model's own edits before the server's corrective syncs), so a
 *   server-side `planStepOutputSync` never reads as a model deletion;
 * - a plain single-step edit on a canvas that already happens to carry an unrelated field
 *   warning still passes, otherwise a normal edit gets falsely paused after two repair rounds.
 * A failure is a repairable Chinese reason, never a silent pass.
 */
export function evaluateFieldAlignmentGate(
  beforeGraph: GraphIR,
  candidateGraph: GraphIR,
  rootNodeId: string,
  options: { requireReduction?: boolean; modelGraph?: GraphIR } = {},
): FieldAlignmentGate {
  const requireReduction = options.requireReduction ?? false;
  const retentionGraph = options.modelGraph ?? candidateGraph;
  const editable = subtreeEditableNodeIds(beforeGraph, rootNodeId);
  const before = alignmentGapSnapshot(beforeGraph, editable);
  const after = alignmentGapSnapshot(candidateGraph, editable);

  const added: string[] = [];
  for (const [key, gap] of after) {
    const priorFields = new Set(
      (before.get(key)?.missingFields ?? []).map(normalizeAlignmentField),
    );
    const extra = gap.missingFields.filter(
      (field) => !priorFields.has(normalizeAlignmentField(field)),
    );
    if (extra.length > 0) added.push(`${gap.focusNodeId} 新增缺失字段 ${extra.join('、')}`);
  }
  const total = (snapshot: Map<string, AlignmentGapSnapshot>): number =>
    [...snapshot.values()].reduce((sum, gap) => sum + gap.missingFields.length, 0);
  const beforeTotal = total(before);
  const afterTotal = total(after);

  if (added.length > 0) {
    return {
      ok: false,
      reason: `上下游字段对齐未通过：本轮改动新增了字段告警（${added.join('；')}）。请保持上游声明不变，用 updateArtifactType 为缺失字段的产物补 requiredFields、用 updateStep 补下游 inputs，并同步更新已有自动化脚本，确保不再新增任何字段告警。`,
      issues: added,
    };
  }
  if (requireReduction) {
    const removedFields = checkRequiredFieldsPreserved(beforeGraph, retentionGraph, editable);
    if (removedFields.length > 0) {
      return {
        ok: false,
        reason: `上下游字段对齐未通过：不得通过删除已有字段声明来消除缺口（${removedFields.join('；')}），必须真实补齐产物/下游输入字段（原有 requiredFields 键与类型须保留）。`,
        issues: removedFields,
      };
    }
  }
  if (requireReduction && beforeTotal > 0 && afterTotal >= beforeTotal) {
    const remaining = [...after.values()]
      .map((gap) => `${gap.focusNodeId} 仍缺 ${gap.missingFields.join('、')}`)
      .join('；');
    return {
      ok: false,
      reason: `上下游字段对齐未通过：本轮改动没有减少已有的目标字段缺口（${remaining}）。这些缺口正是本次联动要消除的目标，请用 updateArtifactType 给产物补 requiredFields、用 updateStep 补下游 inputs 并同步脚本，至少消除一个目标缺口，不要原样重发同一批改动。`,
      issues: remaining === '' ? [] : [remaining],
    };
  }
  return { ok: true, reason: '', issues: [] };
}

/** The targeted repair hint fed back on an alignment-gate failure. */
function alignmentRepairHint(gate: FieldAlignmentGate): string {
  return [
    '上一轮上下游联动方案没有通过字段对齐校验：',
    ...gate.issues.map((issue) => `- ${issue}`),
    '请保持上游与无关分支不变：用 updateArtifactType 给产物补完整 dataType（含 requiredFields），用 updateStep 给下游步骤输入端口补 inputs[].dataType.requiredFields，并同步更新已有自动化脚本；不要新增任何字段告警，不要删除或改动任何已有 requiredFields 声明，并至少消除一个目标缺口。返回完整替换的 mutations 与 scriptsPatches，未提及的脚本文件保持原样。',
  ].join('\n');
}

/** Every node a 1B batch touched, for the drawer's "受影响节点" list. */
function affectedNodeIds(
  mutations: readonly GraphMutation[],
  scriptsPatches: readonly ScriptsPatch[],
  autoSynced: readonly { artifactId: string }[],
): string[] {
  const ids = new Set<string>();
  for (const mutation of mutations) {
    if (mutation.kind === 'addStep' || mutation.kind === 'addArtifact') ids.add(mutation.node.id);
    else if ('nodeId' in mutation && typeof mutation.nodeId === 'string') ids.add(mutation.nodeId);
  }
  for (const patch of scriptsPatches) ids.add(patch.nodeId);
  for (const synced of autoSynced) ids.add(synced.artifactId);
  return [...ids].sort();
}

/** Active statuses a runner may settle a stop from (never overwrite a terminal row — P0-3). */
const RUNNING_STATUSES = ['queued', 'running', 'paused_repair', 'stopping'] as const;

export interface RunStepEditJobParams {
  task: StepEditTask;
  deps: Dependencies;
  /** Caller-owned cancellation (tests may force-abort); the runner also owns its own controller. */
  signal?: AbortSignal;
  /**
   * Seed the first round's repair hint (P1-2). Set when resuming a `paused_repair` task so the model
   * is asked to fix the recorded failure instead of starting blind.
   */
  initialRepair?: string;
  /** Issue #95: resume Phase C with the instruction chosen on the direction card (overrides `task.instruction`). */
  instructionOverride?: string;
  /** Issue #95: the failure-diagnosis evidence section to inject into the repair prompt. */
  diagnosisContext?: string;
}

/** The number of nodes directly connected to `nodeId` (either direction) — the "相邻节点" count. */
function neighborCount(graph: GraphIR, nodeId: string): number {
  const neighbors = new Set<string>();
  for (const edge of graph.edges) {
    if (edge.source === nodeId) neighbors.add(edge.target);
    else if (edge.target === nodeId) neighbors.add(edge.source);
  }
  return neighbors.size;
}

/** Map a build-agent stage phase onto the step-edit phase vocabulary (`done` → `ready`). */
function phaseForStage(phase: BuildPhase): StepEditPhase {
  return phase === 'done' ? 'ready' : phase;
}

/** One triage model call. Returns the raw output text, or `null` when the call failed/was aborted. */
async function invokeTriage(
  deps: Dependencies,
  taskId: string,
  prompt: string,
  signal: AbortSignal | undefined,
  emit: (kind: StepEditEventKind, phase: StepEditPhase, payload: unknown) => Promise<number>,
): Promise<string | null> {
  try {
    const reply = await deps.llmGateway.invokeFastNode({
      actorId: deps.config.actorId ?? 'operator',
      modelRef: '',
      profile: 'light',
      messages: [{ role: 'user', content: prompt }],
      budget: {},
      onDelta: async () => {},
      onReasoning: async (text: string) => {
        await emit('reasoning_delta', 'diagnosing', { text: scrubRunText(taskId, text) });
      },
      ...(signal === undefined ? {} : { signal }),
    });
    return reply.outputText;
  } catch {
    return null;
  }
}

type DiagnosisPhaseOutcome =
  | { kind: 'external'; message: string }
  | { kind: 'awaiting' }
  | { kind: 'proceed'; instruction: string; context: string };

interface DiagnosisPhaseArgs {
  deps: Dependencies;
  task: StepEditTask;
  taskId: string;
  signal: AbortSignal;
  emit: (kind: StepEditEventKind, phase: StepEditPhase, payload: unknown) => Promise<number>;
  aborted: () => boolean;
}

/**
 * Phase A of the failure-diagnosis chain: gather server-side evidence, run ONE strict-JSON triage
 * model call (with a single self-repair retry), then either
 * - classify it as external (never enter Phase C), or
 * - persist a `single_choice` direction card and park the task at `awaiting_input`, or
 * - return the chosen/fixed instruction + evidence so Phase C can repair.
 *
 * A malformed triage never leaks a JSON error: it degrades to the fixed Chinese repair instruction.
 */
async function runFailureDiagnosisPhase(args: DiagnosisPhaseArgs): Promise<DiagnosisPhaseOutcome> {
  const { deps, task, taskId, signal, emit, aborted } = args;
  const evidence =
    task.sourceRunId === null || task.sourceRunId === undefined
      ? null
      : await collectFailureEvidence(deps, {
          workspaceId: deps.config.workspaceId,
          graphId: task.graphId,
          nodeId: task.nodeId,
          runId: task.sourceRunId,
          ...(task.sourceAttempt === null || task.sourceAttempt === undefined
            ? {}
            : { attempt: task.sourceAttempt }),
        }).catch(() => null);

  await emit('stage', 'diagnosing', { status: 'started' });
  const evidenceText =
    evidence === null
      ? '（无法读取本次失败证据，请依据固定指令修复该步骤的私有技能规范或伴随脚本）'
      : renderFailureEvidence(evidence);

  let triage: ReturnType<typeof parseTriageResult> | null = null;
  if (evidence !== null) {
    const first = await invokeTriage(deps, taskId, buildTriagePrompt(evidence), signal, emit);
    if (first !== null) {
      triage = parseTriageResult(first);
      if (!triage.ok) {
        // One self-repair retry: feed the fixed Chinese validation reason back, restate JSON-only.
        const retry = await invokeTriage(
          deps,
          taskId,
          `${buildTriagePrompt(evidence)}\n\n${triage.reason}`,
          signal,
          emit,
        );
        if (retry !== null) triage = parseTriageResult(retry);
      }
    }
  }

  if (aborted()) {
    return { kind: 'proceed', instruction: FAILURE_DIAGNOSIS_INSTRUCTION, context: evidenceText };
  }

  // External failure (deterministic classifier or triage verdict) never enters Phase C.
  const deterministicExternal = evidence !== null && evidence.failureClass === 'external';
  const triageValue = triage !== null && triage.ok ? triage.value : null;
  if (deterministicExternal || triageValue?.failureClass === 'external') {
    return {
      kind: 'external',
      message:
        '这是模型服务、网络、浏览器环境或容器等外部故障，通常不需要修改技能。请先重试该步骤；如持续失败，请检查模型、网络或运行环境。',
    };
  }

  // Malformed triage (still not valid JSON/fields) -> degrade to the fixed instruction.
  if (triageValue === null) {
    return { kind: 'proceed', instruction: FAILURE_DIAGNOSIS_INSTRUCTION, context: evidenceText };
  }

  const { rootCause, summary, directions } = triageValue;

  if (directions.length >= 2) {
    const options = directions.slice(0, 5).map((direction, index) => ({
      id: `dir-${index}`,
      label: direction.label,
      ...(direction.description === undefined ? {} : { description: direction.description }),
      ...(direction.recommended === true ? { recommended: true } : {}),
    }));
    const card: SingleChoiceCardV1 = {
      version: INTERACTION_CARD_VERSION,
      kind: 'single_choice',
      title: '选择修复方向',
      description: summary,
      options,
      allowOther: true,
      otherPlaceholder: '其他修复方向补充说明',
    };
    const validation = validateInteractionCard(card);
    if (!validation.ok) {
      return { kind: 'proceed', instruction: FAILURE_DIAGNOSIS_INSTRUCTION, context: evidenceText };
    }
    const diagnosisPlan = {
      rootCause,
      summary,
      directions: directions.slice(0, 5).map((direction, index) => ({
        id: `dir-${index}`,
        label: direction.label,
        instruction: direction.instruction,
      })),
    };
    const now = Date.now();
    const created = await createPendingInteractionCard(
      deps.db,
      {
        workspaceId: deps.config.workspaceId,
        graphId: task.graphId,
        scope: 'step_edit',
        conversationKey: taskId,
        nodeId: task.nodeId,
        taskId,
        ...(task.sourceRunId === null || task.sourceRunId === undefined
          ? {}
          : { runId: task.sourceRunId }),
        payload: validation.card,
      },
      now,
    );
    const updated = await deps.stepEditTasks.updateStatusIfActive(taskId, 'awaiting_input', {
      round: task.round,
      prevDraftSummary: { round: task.round, summary: rootCause, instruction: task.instruction },
      errorCode: null,
      expiresAt: null,
      diagnosisPlan,
    });
    if (!updated) {
      // Task was stopped/abandoned while triaging: never leave an orphan live card behind.
      await expireCardsForTask(deps.db, taskId, now).catch(() => undefined);
      return { kind: 'awaiting' };
    }
    await emit('interaction_requested', 'awaiting_input', {
      cardId: created.id,
      kind: 'single_choice',
    });
    return { kind: 'awaiting' };
  }

  // 0 or 1 direction -> straight to Phase C.
  if (directions.length === 1 && directions[0] !== undefined) {
    const only = directions[0];
    return {
      kind: 'proceed',
      instruction: only.instruction,
      context: `${evidenceText}\n\n## 分诊根因\n${rootCause}\n\n## 采用修复方向\n${only.label}：${only.instruction}`,
    };
  }
  return {
    kind: 'proceed',
    instruction: `${FAILURE_DIAGNOSIS_INSTRUCTION}\n根因：${rootCause}`,
    context: `${evidenceText}\n\n## 分诊根因\n${rootCause}\n\n## 分诊结论\n${summary}`,
  };
}

/**
 * Run one single-step edit task to a terminal state.
 *
 * Every event/status write is guarded against an operator stop that landed while the model was
 * finishing, so a late callback can never resurrect a stopped task. Terminal states expire after
 * 24h (`STEP_EDIT_TASK_TTL_MS`); `paused_repair` and `ready` keep NO TTL (recoverable).
 */
export async function runStepEditJob(params: RunStepEditJobParams): Promise<void> {
  const { deps } = params;
  const taskId = params.task.id;

  // Atomic re-entry guard: a second runner for the same task (a double continue/retry) must not
  // overwrite this run's AbortController. The store claims the task before kicking us.
  if (deps.stepEditTasks.hasActiveController(taskId)) return;

  const controller = new AbortController();
  const onExternalAbort = (): void => controller.abort(params.signal?.reason);
  if (params.signal !== undefined) {
    if (params.signal.aborted) controller.abort(params.signal.reason);
    else params.signal.addEventListener('abort', onExternalAbort, { once: true });
  }
  deps.stepEditTasks.registerAbortController(taskId, controller);

  const task = await deps.stepEditTasks.load(taskId);
  if (task === null || TERMINAL_STATUSES.includes(task.status)) {
    deps.stepEditTasks.releaseAbortController(taskId, controller);
    return;
  }

  const aborted = (): boolean =>
    controller.signal.aborted || deps.stepEditTasks.wasStopRequested(taskId);

  const emit = async (
    kind: StepEditEventKind,
    phase: StepEditPhase,
    payload: unknown,
  ): Promise<number> => {
    // Late streaming events after a stop are dropped; the explicit `stopped` terminal event is
    // the only thing that still goes out (published on the stop path directly).
    if (aborted() && kind !== 'stopped') return 0;
    return deps.stepEditEvents.append(taskId, { kind, phase, payload });
  };

  // Issue #83 P1-1: a terminal `applied` event describes a save that already happened and is
  // irreversible, so it must NOT be dropped by the abort guard above when a `/stop` raced the
  // write. Callers only invoke this after the `applied` status transition succeeded.
  const emitTerminal = async (
    kind: StepEditEventKind,
    phase: StepEditPhase,
    payload: unknown,
  ): Promise<number> => deps.stepEditEvents.append(taskId, { kind, phase, payload });

  const failTask = async (code: string, message: string): Promise<void> => {
    // Never let a late failure overwrite a task the operator already applied / abandoned / stopped.
    const settled = await deps.stepEditTasks.updateStatusIfActive(taskId, 'failed', {
      round: task.round,
      errorCode: code,
      expiresAt: Date.now() + STEP_EDIT_TASK_TTL_MS,
    });
    if (!settled) return;
    await emit('failed', 'failed', { code, message: scrubRunText(taskId, message) }).catch(
      () => undefined,
    );
  };

  // Settle a stopped task exactly once: publish the terminal `stopped` and mark it stopped with a
  // TTL. Used by the early-abort path (a stop that lands before the first round) and by the
  // post-run / catch abort paths, so no abort leaves a task stuck `queued`/`running`.
  const finalizeStopped = async (): Promise<void> => {
    // Guarded: a concurrent `finalize(discard)` may already have set `abandoned`, or the operator
    // may already have stopped it — do not overwrite a terminal row (P0-3).
    const settled = await deps.stepEditTasks.updateStatusIf(taskId, 'stopped', RUNNING_STATUSES, {
      round: task.round,
      errorCode: null,
      expiresAt: Date.now() + STEP_EDIT_TASK_TTL_MS,
    });
    if (!settled) return;
    await emit('stopped', 'stopped', {}).catch(() => undefined);
  };

  let contentChars = 0;
  let reasoningChars = 0;
  let lastActivityAt = Date.now();
  let heartbeat: ReturnType<typeof setInterval> | null = null;
  const startedAt = Date.now();
  // P2-2: content deltas are accumulated and flushed at most every ~200ms (mirroring
  // build-runner) instead of one INSERT per token. Heartbeat counters stay exact.
  let pendingContentChars = 0;
  let lastContentEmitAt = Date.now();
  const flushContentDelta = async (): Promise<void> => {
    if (pendingContentChars <= 0) return;
    const chars = pendingContentChars;
    pendingContentChars = 0;
    lastContentEmitAt = Date.now();
    if (aborted()) return;
    await emit('content_delta', 'drafting', { chars });
  };

  try {
    if (aborted()) {
      await finalizeStopped();
      return;
    }

    const draft = await deps.workbench.load(deps.config.workspaceId, task.graphId);
    if (draft === null) {
      await failTask('draft_missing', '当前工作流草稿不存在，请重新打开工作流后再试。');
      return;
    }
    const targetNode = draft.graph.nodes.find((node) => node.id === task.nodeId);
    if (targetNode === undefined) {
      await failTask('node_missing', '这条工作流里已找不到要修改的步骤，可能已被删除。');
      return;
    }

    await deps.stepEditTasks.updateStatusIfActive(taskId, 'running', {
      errorCode: null,
      expiresAt: null,
    });

    // --- Phase 1: read context + available capabilities (honest counts) ---
    await emit('stage', 'loading_capabilities', { status: 'started' });
    const capStart = Date.now();
    const [catalog, profiles, envAccount, agentModels, mcpDirectory] = await Promise.all([
      listSkillCatalog(deps.config.skillsRoot),
      readBrowserProfiles(deps),
      loadEnvironmentAndAccountSummaries(deps),
      loadAgentModelContext(deps.catalog),
      // Issue #89: compact enabled-MCP directory + the target step's bound tool schema.
      loadMcpDirectory(deps.mcpCatalog, deps.config.workspaceId),
    ]);
    // The step's own bound MCP tool (when it is an MCP step) gets its full schema injected so a
    // natural-language tweak can retarget arguments or switch tools without guessing shapes.
    let mcpBoundTool: AgentMcpBoundTool | undefined;
    if (
      targetNode.nodeType === 'step' &&
      targetNode.kind === 'mcp' &&
      targetNode.mcp !== undefined &&
      deps.mcpCatalog !== undefined
    ) {
      try {
        const schema = await deps.mcpCatalog.getToolSchema(
          deps.config.workspaceId,
          targetNode.mcp.serverId,
          targetNode.mcp.toolName,
        );
        if (schema !== null) {
          mcpBoundTool = {
            serverId: targetNode.mcp.serverId,
            toolName: targetNode.mcp.toolName,
            inputSchema: schema.inputSchema,
          };
        }
      } catch {
        mcpBoundTool = undefined;
      }
    }
    const { skills, provenanceSkills } = catalog;
    const capDuration = Date.now() - capStart;
    await emit('ability_loaded', 'loading_capabilities', {
      stepCount: 1,
      neighborCount: neighborCount(draft.graph, task.nodeId),
      skillCount: skills.length,
      accountCount: profiles.length,
      durationMs: capDuration,
    });
    await emit('stage', 'loading_capabilities', { status: 'done', durationMs: capDuration });

    // Issue #95: failure-diagnosis tasks run Phase A triage first. A resume supplies
    // `instructionOverride`/`diagnosisContext`; a fresh task triages here. The triage may park
    // the task at `awaiting_input` (direction card) or refuse an external failure — both end
    // this runner without entering Phase C.
    let effectiveInstruction = params.instructionOverride ?? task.instruction;
    let diagnosisContext = params.diagnosisContext;
    if (task.triggerKind === 'failure_diagnosis' && diagnosisContext === undefined) {
      if (task.diagnosisPlan === null || task.diagnosisPlan === undefined) {
        const outcome = await runFailureDiagnosisPhase({
          deps,
          task,
          taskId,
          signal: controller.signal,
          emit,
          aborted,
        });
        if (outcome.kind === 'external') {
          await failTask('external_failure', outcome.message);
          return;
        }
        if (outcome.kind === 'awaiting') return;
        effectiveInstruction = outcome.instruction;
        diagnosisContext = outcome.context;
      } else {
        // A retry reached here with a stored plan but no explicit choice: repair from the root cause.
        effectiveInstruction = `${FAILURE_DIAGNOSIS_INSTRUCTION}\n根因：${task.diagnosisPlan.rootCause}`;
        diagnosisContext = `## 分诊根因\n${task.diagnosisPlan.rootCause}\n\n## 分诊结论\n${task.diagnosisPlan.summary}`;
      }
    }

    // --- Heartbeat: 2s real-activity pulse, never a fake percentage/ETA ---
    heartbeat = setInterval(() => {
      if (aborted()) return;
      void deps.stepEditEvents
        .append(taskId, {
          kind: 'heartbeat',
          phase: 'drafting',
          payload: {
            elapsedMs: Date.now() - startedAt,
            contentChars,
            reasoningChars,
            idleMs: Date.now() - lastActivityAt,
          },
        })
        .catch(() => undefined);
    }, 2000);
    if (typeof heartbeat === 'object' && heartbeat !== null && 'unref' in heartbeat) {
      (heartbeat as { unref?: () => void }).unref?.();
    }

    const initialRound = task.round + 1;
    const initialRepair = params.initialRepair;
    // On a paused resume the stored summary is the pause reason (fed via `initialRepair`), so do
    // not also inject it as the "previous draft summary" — otherwise the model anchors on the error.
    const previousDraftSummary = initialRepair === undefined ? task.prevDraftSummary?.summary : undefined;
    let latestDraftMutations: GraphMutation[] = [];
    let latestDraftScriptsPatches: ScriptsPatch[] = [];

    // Issue #83 1B: `syncDownstream` widens the scope to the root + server-computed downstream
    // subtree; every other task keeps #82's single-node design scope unchanged.
    const scope: import('@secondloop/core').AgentScope = task.syncDownstream
      ? { kind: 'subtree', rootNodeId: task.nodeId, editableNodeIds: [] }
      : { kind: 'node', nodeId: task.nodeId, mode: 'design' };

    const runAgent = (extra: {
      initialRound: number;
      initialRepair?: string;
      previousDraftSummary?: string;
    }) =>
      runBuildAgent({
        llmGateway: deps.llmGateway,
        config: deps.config,
        graph: draft.graph,
        blackboard: draft.blackboard,
        skills,
        provenanceSkills,
        instruction: effectiveInstruction,
        scope,
        browserProfiles: profiles,
        ...(envAccount.environment === undefined ? {} : { environment: envAccount.environment }),
        ...(envAccount.accounts === undefined ? {} : { accounts: envAccount.accounts }),
        modelContext: agentModels,
        ...(mcpDirectory === undefined ? {} : { mcpServers: mcpDirectory }),
        ...(mcpBoundTool === undefined ? {} : { mcpBoundTool }),
        signal: controller.signal,
        initialRound: extra.initialRound,
        // Issue #82 P1-5: the single-step runner enforces the same `allowMeta: false` the apply path
        // (`mutateDraft`) does, so a proposal that merely mentions authoring never diverges from apply.
        allowMeta: false,
        ...(extra.initialRepair === undefined || extra.initialRepair === ''
          ? {}
          : { initialRepair: scrubRunText(taskId, extra.initialRepair) }),
        ...(extra.previousDraftSummary === undefined || extra.previousDraftSummary === ''
          ? {}
          : { previousDraftSummary: scrubRunText(taskId, extra.previousDraftSummary) }),
        ...(diagnosisContext === undefined
          ? {}
          : { diagnosisContext: scrubRunText(taskId, diagnosisContext) }),
        onRoundStarted: async (round) => {
          if (aborted()) return;
          await deps.stepEditTasks.updateStatusIfActive(taskId, 'running', { round });
          await emit('round_started', 'drafting', { round });
        },
        onStage: async (phase, status, detail, durationMs) => {
          if (aborted()) return;
          await emit('stage', phaseForStage(phase), {
            status,
            ...(detail === undefined ? {} : { detail: scrubRunText(taskId, detail) }),
            ...(durationMs === undefined ? {} : { durationMs }),
          });
        },
        onReasoning: async (text) => {
          if (aborted()) return;
          reasoningChars += text.length;
          lastActivityAt = Date.now();
          await emit('reasoning_delta', 'drafting', { text: scrubRunText(taskId, text) });
        },
        onDelta: async (chars) => {
          if (aborted()) return;
          contentChars += chars;
          pendingContentChars += chars;
          lastActivityAt = Date.now();
          if (Date.now() - lastContentEmitAt >= 200) await flushContentDelta();
        },
        onDraft: async (mutations, round, scriptsPatches) => {
          if (aborted()) return;
          // Keep the (already model-slot-cleaned + provenance-gated) batch; the terminal
          // `draft_ready` / `applied` publishes it once validation and any script gate pass.
          latestDraftMutations = mutations;
          latestDraftScriptsPatches = scriptsPatches;
          void round;
        },
        onValidation: async (round, ok, conflicts, reason) => {
          if (aborted()) return;
          await flushContentDelta();
          await emit('validation', 'validating', {
            ok,
            issues: conflicts.map((conflict) => scrubRunText(taskId, conflict)),
            ...(reason === undefined ? {} : { reason: scrubRunText(taskId, reason) }),
            round,
          });
        },
        onRepairRound: async (round, reason) => {
          if (aborted()) return;
          await emit('repair_round', 'repairing', { round, reason: scrubRunText(taskId, reason) });
        },
        onModelNotice: async (notice) => {
          if (aborted()) return;
          await emit('model_notice', 'drafting', { message: scrubRunText(taskId, notice) });
        },
      });

    const result = await runAgent({
      initialRound,
      ...(initialRepair === undefined ? {} : { initialRepair }),
      ...(previousDraftSummary === undefined ? {} : { previousDraftSummary }),
    });

    // P2-1: keep the heartbeat alive through the script-gate repair loop; the outer `finally`
    // clears it on every terminal path. Flush any residual content from the initial round.
    await flushContentDelta();

    // --- Terminal handling ---
    if (aborted()) {
      await finalizeStopped();
      return;
    }

    if (result.status === 'completed') {
      let mutations = result.finalMutations ?? latestDraftMutations;
      let scriptsPatches = result.scriptsPatches ?? latestDraftScriptsPatches;
      let summary = result.summary ?? '';
      let rounds = result.rounds;

      // Issue #83 2A pre-write static gate (Gate 1 syntax + Gate 2 sensitive) and Issue #83 1B
      // field-alignment gate, evaluated together so any targeted repair re-runs BOTH gates
      // before the batch can be previewed or auto-applied. Script gate keeps its 2-round cap;
      // the alignment gate has its own 2-round cap and pauses for the operator on no progress.
      const gateApplies = task.syncDownstream || task.autoApply || scriptsPatches.length > 0;
      const settleRepairFailure = async (
        repaired: Awaited<ReturnType<typeof runAgent>>,
        errorCode: string,
        gateSummary?: StepEditGateSummary,
      ): Promise<void> => {
        // A repair round that itself did not produce a draft: keep the original instruction and
        // settle honestly instead of pretending the linkage succeeded.
        if (repaired.status === 'paused_duplicate' || repaired.status === 'paused_max_rounds') {
          const reasonType = repaired.status === 'paused_duplicate' ? 'duplicate' : 'max_rounds';
          const pauseReason =
            repaired.failureReason ?? '联动定向自修未收敛，已暂停；可继续尝试或调整需求后重试。';
          const paused = await deps.stepEditTasks.updateStatusIfActive(taskId, 'paused_repair', {
            round: repaired.rounds,
            lastValidDraft: scrubRunValue(taskId, latestDraftMutations) as GraphMutation[],
            lastValidScriptsPatches: null,
            prevDraftSummary: {
              round: repaired.rounds,
              summary: scrubRunText(taskId, pauseReason),
              instruction: task.instruction,
            },
            errorCode,
            expiresAt: null,
          });
          if (!paused) return;
          await emit('paused', 'paused_repair', {
            round: repaired.rounds,
            reasonType,
            reason: scrubRunText(taskId, pauseReason),
            ...(gateSummary === undefined ? {} : { gateSummary }),
          });
          return;
        }
        await failTask(
          repaired.failureKind ?? 'failed',
          repaired.failureReason ?? '联动定向自修失败，请调整需求后重试。',
        );
      };

      {
        let scriptRepairRounds = 0;
        let alignmentRepairRounds = 0;
        for (;;) {
          if (aborted()) {
            await finalizeStopped();
            return;
          }

          // --- Gate 1/2: script static gate over every variant-touching mutation + patch ---
          const gate = gateApplies
            ? await evaluateCandidateScriptGate(draft.graph, mutations, scriptsPatches)
            : { effectiveMutations: [...mutations], failures: [] as StepEditScriptGateFailure[] };
          if (gate.failures.length > 0) {
            const reason = gateReason(gate.failures);
            const gateSummary: StepEditGateSummary = { failures: gate.failures };
            await emit('validation', 'validating', {
              ok: false,
              issues: gate.failures
                .map(formatGateFailure)
                .map((issue) => scrubRunText(taskId, issue)),
              reason: scrubRunText(taskId, reason),
              round: rounds,
              gateSummary,
            });
            if (scriptRepairRounds >= MAX_SCRIPT_REPAIR_ROUNDS) {
              // Hard stop: never write a damaged script. Keep the operator's original instruction
              // and leave the task continuable/retryable.
              const pausedDraft = scrubRunValue(taskId, mutations) as GraphMutation[];
              const paused = await deps.stepEditTasks.updateStatusIfActive(taskId, 'paused_repair', {
                round: rounds,
                lastValidDraft: pausedDraft,
                lastValidScriptsPatches: null,
                prevDraftSummary: {
                  round: rounds,
                  summary: scrubRunText(taskId, reason),
                  instruction: task.instruction,
                },
                errorCode: 'script_gate_failed',
                expiresAt: null,
              });
              if (!paused) return;
              await emit('paused', 'paused_repair', {
                round: rounds,
                reasonType: 'script_gate',
                reason: scrubRunText(taskId, reason),
                gateSummary,
              });
              return;
            }
            scriptRepairRounds += 1;
            await emit('repair_round', 'repairing', {
              round: rounds,
              reason: scrubRunText(taskId, reason),
            });
            const repaired = await runAgent({
              initialRound: rounds + 1,
              initialRepair: gateRepairHint(gate.failures),
            });
            await flushContentDelta();
            if (aborted()) {
              await finalizeStopped();
              return;
            }
            if (repaired.status !== 'completed') {
              await settleRepairFailure(repaired, 'script_gate_failed', gateSummary);
              return;
            }
            mutations = repaired.finalMutations ?? [];
            scriptsPatches = repaired.scriptsPatches ?? [];
            summary = repaired.summary ?? summary;
            rounds = repaired.rounds;
            continue;
          }

          // --- Issue #83 field-alignment gate (always-on no-new-gap; strict reduce only alignment) ---
          {
            let alignment: FieldAlignmentGate;
            try {
              const { modelGraph, candidateGraph } = buildAppliedGraphs(
                draft.graph,
                mutations,
                scriptsPatches,
              );
              alignment = evaluateFieldAlignmentGate(draft.graph, candidateGraph, task.nodeId, {
                requireReduction: task.syncDownstream && isAlignmentInstruction(task.instruction),
                modelGraph,
              });
            } catch (error) {
              alignment = {
                ok: false,
                reason: `无法评估字段对齐结果：${error instanceof Error ? error.message : String(error)}`,
                issues: [],
              };
            }
            if (!alignment.ok) {
              const reason = alignment.reason;
              await emit('validation', 'validating', {
                ok: false,
                issues: alignment.issues.map((issue) => scrubRunText(taskId, issue)),
                reason: scrubRunText(taskId, reason),
                round: rounds,
              });
              if (alignmentRepairRounds >= MAX_ALIGNMENT_REPAIR_ROUNDS) {
                // Never auto-apply a graph that made the field gaps worse / did not reduce them.
                const pausedDraft = scrubRunValue(taskId, mutations) as GraphMutation[];
                const paused = await deps.stepEditTasks.updateStatusIfActive(taskId, 'paused_repair', {
                  round: rounds,
                  lastValidDraft: pausedDraft,
                  lastValidScriptsPatches: null,
                  prevDraftSummary: {
                    round: rounds,
                    summary: scrubRunText(taskId, reason),
                    instruction: task.instruction,
                  },
                  errorCode: 'alignment_gate_failed',
                  expiresAt: null,
                });
                if (!paused) return;
                await emit('paused', 'paused_repair', {
                  round: rounds,
                  reasonType: 'alignment_gate',
                  reason: scrubRunText(taskId, reason),
                });
                return;
              }
              alignmentRepairRounds += 1;
              await emit('repair_round', 'repairing', {
                round: rounds,
                reason: scrubRunText(taskId, reason),
              });
              const repaired = await runAgent({
                initialRound: rounds + 1,
                initialRepair: alignmentRepairHint(alignment),
              });
              await flushContentDelta();
              if (aborted()) {
                await finalizeStopped();
                return;
              }
              if (repaired.status !== 'completed') {
                await settleRepairFailure(repaired, 'alignment_gate_failed');
                return;
              }
              mutations = repaired.finalMutations ?? [];
              scriptsPatches = repaired.scriptsPatches ?? [];
              summary = repaired.summary ?? summary;
              rounds = repaired.rounds;
              continue;
            }
          }

          break;
        }
      }


      const safeMutations = scrubRunValue(taskId, mutations) as GraphMutation[];
      const safeScriptsPatches = scrubRunValue(taskId, scriptsPatches) as ScriptsPatch[];
      const safeSummary = scrubRunText(taskId, summary);

      if (task.autoApply) {
        // Issue #83 1B: apply the whole validated batch atomically against the task's own
        // `baseRevision` (CAS), as one `origin:'agent'` save => exactly one undo snapshot.
        if (aborted()) {
          await finalizeStopped();
          return;
        }
        if (safeMutations.length === 0 && safeScriptsPatches.length === 0) {
          const applied = await deps.stepEditTasks.updateStatusIf(taskId, 'applied', ['running'], {
            round: rounds,
            lastValidDraft: [],
            lastValidScriptsPatches: null,
            prevDraftSummary: {
              round: rounds,
              summary: safeSummary,
              instruction: task.instruction,
            },
            errorCode: null,
            expiresAt: Date.now() + STEP_EDIT_TASK_TTL_MS,
          });
          if (!applied) {
            if (aborted()) await finalizeStopped();
            return;
          }
          await emit('applied', 'ready', {
            summary: safeSummary,
            mutations: [],
            affectedNodeIds: [],
            singleUndo: false,
          });
          return;
        }
        let response;
        try {
          response = await mutateDraft(deps, {
            graphId: task.graphId,
            baseRevision: task.baseRevision,
            mutations: safeMutations,
            origin: 'agent',
            label: AUTO_APPLY_UNDO_LABEL,
            // Issue #152: both the AI summary and the raw instruction can carry credentials, so
            // scrub BOTH before sanitising; a blank/whitespace AI summary must fall back to the
            // (also scrubbed) instruction rather than persisting an empty or sensitive blurb.
            changeSummary:
              sanitizeSkillVersionSummary(safeSummary) ??
              sanitizeSkillVersionSummary(task.instruction),
            ...(safeScriptsPatches.length === 0 ? {} : { scriptsPatches: safeScriptsPatches }),
          });
        } catch (error: unknown) {
          if (aborted()) {
            const current = await deps.stepEditTasks.load(taskId).catch(() => null);
            if (current === null || current.status !== 'abandoned') await finalizeStopped();
            return;
          }
          if (error instanceof RevisionConflict) {
            const reason =
              '画布上已有新的手动修改（版本冲突），本次联动没有自动写入，你的原始指令已保留；请查看最新画布后重试或继续微调。';
            const paused = await deps.stepEditTasks.updateStatusIfActive(taskId, 'paused_repair', {
              round: rounds,
              // Regenerate against the current canvas on a later continue/retry; applying this
              // stale candidate onto the newer draft would silently overwrite the operator's edit.
              baseRevision: error.revision,
              lastValidDraft: safeMutations,
              lastValidScriptsPatches: safeScriptsPatches,
              prevDraftSummary: {
                round: rounds,
                summary: scrubRunText(taskId, reason),
                instruction: task.instruction,
              },
              errorCode: 'revision_conflict',
              expiresAt: null,
            });
            if (!paused) return;
            await emit('paused', 'paused_repair', {
              round: rounds,
              reasonType: 'revision_conflict',
              reason,
            });
            return;
          }
          if (error instanceof SkillEvolutionGateError) {
            const failures = toGateFailures(error.failures);
            const reason = gateReason(failures);
            const paused = await deps.stepEditTasks.updateStatusIfActive(taskId, 'paused_repair', {
              round: rounds,
              lastValidDraft: safeMutations,
              lastValidScriptsPatches: null,
              prevDraftSummary: {
                round: rounds,
                summary: scrubRunText(taskId, reason),
                instruction: task.instruction,
              },
              errorCode: 'script_gate_failed',
              expiresAt: null,
            });
            if (!paused) return;
            await emit('paused', 'paused_repair', {
              round: rounds,
              reasonType: 'script_gate',
              reason: scrubRunText(taskId, reason),
              gateSummary: { failures },
            });
            return;
          }
          await failTask('apply_failed', humanizeAgentError(error));
          return;
        }
        // P1-1: the draft is already saved, so a concurrent `/stop` that moved the row to
        // `stopping` must still resolve to `applied` (never `stopped` + lost applied event).
        const applied = await deps.stepEditTasks.updateStatusIf(taskId, 'applied', ['running', 'stopping'], {
          round: rounds,
          lastValidDraft: safeMutations,
          lastValidScriptsPatches:
            safeScriptsPatches.length === 0 ? null : safeScriptsPatches,
          prevDraftSummary: {
            round: rounds,
            summary: safeSummary,
            instruction: task.instruction,
          },
          errorCode: null,
          expiresAt: Date.now() + STEP_EDIT_TASK_TTL_MS,
        });
        if (!applied) return;
        const autoSynced = response.autoSynced ?? [];
        await emitTerminal('applied', 'ready', {
          summary: safeSummary,
          mutations: safeMutations,
          ...(safeScriptsPatches.length === 0 ? {} : { scriptsPatches: safeScriptsPatches }),
          diff: response.diff,
          ...(response.fieldChanges === undefined ? {} : { fieldChanges: response.fieldChanges }),
          ...(response.revision === undefined ? {} : { revision: response.revision }),
          affectedNodeIds: affectedNodeIds(safeMutations, safeScriptsPatches, autoSynced),
          ...(autoSynced.length === 0 ? {} : { autoSynced }),
          singleUndo: true,
          undoLabel: AUTO_APPLY_UNDO_LABEL,
          ...(response.modelNotices === undefined ? {} : { modelNotices: response.modelNotices }),
        });
        return;
      }

      await finishReady(deps, taskId, {
        mutations: safeMutations,
        scriptsPatches: safeScriptsPatches,
        summary: safeSummary,
        round: rounds,
        instruction: task.instruction,
      });
      return;
    }

    // An empty "no change" reply is a valid, gentle outcome — not a failure. The model answered
    // "nothing to change"; the UI shows a soft info card and keeps the operator's input.
    if (result.status === 'failed' && result.failureKind === 'no_mutations') {
      await finishReady(deps, taskId, {
        mutations: [],
        summary: result.summary ?? '当前步骤已满足要求，无需修改。',
        round: result.rounds,
        instruction: task.instruction,
      });
      return;
    }

    if (result.status === 'paused_duplicate' || result.status === 'paused_max_rounds') {
      const reasonType = result.status === 'paused_duplicate' ? 'duplicate' : 'max_rounds';
      const reason =
        result.failureReason ??
        (reasonType === 'duplicate'
          ? '检测到相邻轮次重复的修复方案，已暂停以免空耗轮次；可继续尝试修复或调整需求后重试。'
          : '连续多轮自动修复仍未通过校验，已暂停；可继续尝试修复或调整需求后重试。');
      // P1-5: only ever persist the ALREADY-GATED draft (`latestDraftMutations`, set from
      // `onDraft` after `enforceStepProvenance` + `resolveAgentModelMutations`).
      // `result.finalMutations` on a duplicate pause is the raw `sanitized` batch that never went
      // through those gates, so writing it would poison `last_valid_draft`.
      const pausedDraft = scrubRunValue(taskId, latestDraftMutations) as GraphMutation[];
      // Guarded: do not resurrect a task a concurrent stop/discard already settled (P0-3).
      const paused = await deps.stepEditTasks.updateStatusIfActive(taskId, 'paused_repair', {
        round: result.rounds,
        lastValidDraft: pausedDraft,
        // P2-2: a new paused draft must not inherit the previous round's script patches.
        lastValidScriptsPatches: null,
        prevDraftSummary: {
          round: result.rounds,
          summary: scrubRunText(taskId, reason),
          instruction: task.instruction,
        },
        errorCode: null,
        expiresAt: null,
      });
      if (!paused) return;
      await emit('paused', 'paused_repair', {
        round: result.rounds,
        reasonType,
        reason: scrubRunText(taskId, reason),
      });
      return;
    }

    // result.status === 'failed' — a controlled Chinese reason from the agent.
    const message = result.failureReason ?? '修改失败，请调整需求后重试。';
    await failTask(result.failureKind ?? 'failed', message);
  } catch (error: unknown) {
    if (heartbeat !== null) {
      clearInterval(heartbeat);
      heartbeat = null;
    }
    if (controller.signal.aborted) {
      const current = await deps.stepEditTasks.load(taskId).catch(() => null);
      const abandoned = current !== null && current.status === 'abandoned';
      if (!abandoned) await finalizeStopped();
      return;
    }
    const failureMessage = humanizeAgentError(error);
    await failTask('failed', failureMessage).catch(() => undefined);
  } finally {
    if (heartbeat !== null) clearInterval(heartbeat);
    if (params.signal !== undefined) params.signal.removeEventListener('abort', onExternalAbort);
    deps.stepEditTasks.releaseAbortController(taskId, controller);
  }
}

/** Reduce a step's private variant to the `{ skillMarkdown, scripts }` package the diff compares. */
function variantPackage(variant: SkillVariantOverride | undefined): SkillVariantPackage | undefined {
  if (variant === undefined || variant === null) return undefined;
  return { skillMarkdown: variant.skillMarkdown ?? '', scripts: { ...(variant.scripts ?? {}) } };
}

function excerptOf(taskId: string, text: string | undefined): string | undefined {
  if (text === undefined) return undefined;
  const chars = [...scrubRunText(taskId, text)];
  return chars.length <= INTERACTION_CARD_MAX_EXCERPT ? chars.join('') : chars.slice(0, INTERACTION_CARD_MAX_EXCERPT).join('');
}

function byteLen(text: string | undefined): number {
  return typeof text === 'string' ? Buffer.byteLength(text, 'utf8') : 0;
}

/**
 * Issue #95 Phase C: build + persist the `skill_diff_confirm` card for a failure-diagnosis task.
 * The diff is computed server-side from before/after variant packages (never model-authored).
 * Returns the card id, or `undefined` when there is nothing to show (no draft/variant change).
 */
async function createSkillDiffConfirmCard(
  deps: Dependencies,
  taskId: string,
  task: StepEditTask,
  mutations: readonly GraphMutation[],
  scriptsPatches: readonly ScriptsPatch[],
  summary: string,
  draft: { graph: GraphIR } | null,
): Promise<string | undefined> {
  if (draft === null) return undefined;
  const node = draft.graph.nodes.find((candidate) => candidate.id === task.nodeId);
  if (node === undefined || node.nodeType !== 'step') return undefined;
  const before = variantPackage(node.skillRef?.variant);
  const { candidateGraph } = buildAppliedGraphs(draft.graph, mutations, scriptsPatches);
  const afterNode = candidateGraph.nodes.find((candidate) => candidate.id === task.nodeId);
  const after =
    afterNode !== undefined && afterNode.nodeType === 'step'
      ? variantPackage(afterNode.skillRef?.variant)
      : undefined;
  if (before === undefined || after === undefined) return undefined;

  const diff = diffSkillVariants(before, after);
  const files: SkillDiffFile[] = [];
  if (diff.skillMarkdownChanged) {
    files.push({
      path: 'SKILL.md',
      change: 'modified',
      beforeExcerpt: excerptOf(taskId, before.skillMarkdown),
      afterExcerpt: excerptOf(taskId, after.skillMarkdown),
      byteDelta: byteLen(after.skillMarkdown) - byteLen(before.skillMarkdown),
    });
  }
  for (const name of diff.scripts.added) {
    files.push({
      path: `scripts/${name}`,
      change: 'added',
      afterExcerpt: excerptOf(taskId, after.scripts[name]),
      byteDelta: byteLen(after.scripts[name]),
    });
  }
  for (const name of diff.scripts.updated) {
    files.push({
      path: `scripts/${name}`,
      change: 'modified',
      beforeExcerpt: excerptOf(taskId, before.scripts[name]),
      afterExcerpt: excerptOf(taskId, after.scripts[name]),
      byteDelta: byteLen(after.scripts[name]) - byteLen(before.scripts[name]),
    });
  }
  for (const name of diff.scripts.removed) {
    files.push({
      path: `scripts/${name}`,
      change: 'removed',
      beforeExcerpt: excerptOf(taskId, before.scripts[name]),
      byteDelta: -byteLen(before.scripts[name]),
    });
  }
  if (files.length === 0) return undefined;

  const reason = [...summary].slice(0, 300).join('') || '按本次报错修复该步骤的技能规范';
  const card: SkillDiffConfirmCardV1 = {
    version: INTERACTION_CARD_VERSION,
    kind: 'skill_diff_confirm',
    title: '技能改动确认',
    stepLabel: [...node.label].slice(0, 80).join('') || node.id,
    nodeId: node.id,
    reason,
    diff: { files: files.slice(0, INTERACTION_CARD_MAX_DIFF_FILES) },
    actions: ['apply_and_rerun', 'apply_only', 'discuss', 'skip'],
    defaultAction: 'apply_and_rerun',
  };
  const validation = validateInteractionCard(card);
  if (!validation.ok) return undefined;
  const created = await createPendingInteractionCard(
    deps.db,
    {
      workspaceId: deps.config.workspaceId,
      graphId: task.graphId,
      scope: 'step_edit',
      conversationKey: taskId,
      nodeId: task.nodeId,
      taskId,
      ...(task.sourceRunId === null || task.sourceRunId === undefined ? {} : { runId: task.sourceRunId }),
      payload: validation.card,
    },
    Date.now(),
  );
  return created.id;
}

/**
 * Persist a successful cycle: publish the terminal `draft_ready`, store the (scrubbed) draft +
 * summary for the preview / continue, and mark the task `ready`. The task never writes the draft.
 */
async function finishReady(
  deps: Dependencies,
  taskId: string,
  outcome: {
    mutations: GraphMutation[];
    scriptsPatches?: ScriptsPatch[];
    summary: string;
    round: number;
    instruction: string;
  },
): Promise<void> {
  // A `finalize`/stop that landed while the model was finishing must win: never resurrect a
  // preview for a task the operator already applied / abandoned / stopped. The guarded update is
  // the atomic form of that check (P0-3).
  const current = await deps.stepEditTasks.load(taskId).catch(() => null);
  if (
    current === null ||
    ['applied', 'abandoned', 'expired', 'stopped', 'failed'].includes(current.status)
  ) {
    return;
  }
  const safeMutations = scrubRunValue(taskId, outcome.mutations) as GraphMutation[];
  const safeScriptsPatches = scrubRunValue(
    taskId,
    outcome.scriptsPatches ?? [],
  ) as ScriptsPatch[];
  const summary = scrubRunText(taskId, outcome.summary);

  // Issue #95 Phase C: a failure-diagnosis task always touches the skill, so build the
  // `skill_diff_confirm` card from the before/after variant package. A card build failure must
  // never block the `ready` preview (drawer falls back to the plain apply button).
  let cardId: string | undefined;
  // P2-4: refresh the CAS baseline to the *current* draft so the diff card and the later apply
  // agree — otherwise the bot's own Phase-C round (which does not write the draft) can leave the
  // task at a stale `baseRevision` and every apply 409s. Only for the diagnosis flow.
  let refreshedBaseRevision: number | undefined;
  if (current.triggerKind === 'failure_diagnosis') {
    const draft = await deps.workbench.load(deps.config.workspaceId, current.graphId).catch(() => null);
    if (draft !== null) refreshedBaseRevision = draft.revision;
    cardId = await createSkillDiffConfirmCard(
      deps,
      taskId,
      current,
      safeMutations,
      safeScriptsPatches,
      summary,
      draft,
    ).catch((error: unknown) => {
      console.error('[step-edit] failed to build skill diff card', {
        taskId,
        error: error instanceof Error ? error.message : String(error),
      });
      return undefined;
    });
  }

  const ready = await deps.stepEditTasks.updateStatusIfActive(taskId, 'ready', {
    round: outcome.round,
    ...(refreshedBaseRevision === undefined ? {} : { baseRevision: refreshedBaseRevision }),
    lastValidDraft: safeMutations,
    lastValidScriptsPatches:
      safeScriptsPatches.length === 0 ? null : safeScriptsPatches,
    prevDraftSummary: { round: outcome.round, summary, instruction: outcome.instruction },
    errorCode: null,
    // `ready` keeps NO TTL: it is a recoverable pending preview (refresh must resurrect it).
    expiresAt: null,
  });
  if (!ready) {
    if (cardId !== undefined) await expireCardsForTask(deps.db, taskId, Date.now()).catch(() => undefined);
    return;
  }
  await deps.stepEditEvents.append(taskId, {
    kind: 'draft_ready',
    phase: 'ready',
    payload: {
      mutations: safeMutations,
      summary,
      ...(safeScriptsPatches.length === 0 ? {} : { scriptsPatches: safeScriptsPatches }),
      ...(cardId === undefined ? {} : { cardId }),
    },
  });
  if (cardId !== undefined) {
    await deps.stepEditEvents
      .append(taskId, { kind: 'interaction_requested', phase: 'ready', payload: { cardId, kind: 'skill_diff_confirm' } })
      .catch(() => undefined);
  }
}
