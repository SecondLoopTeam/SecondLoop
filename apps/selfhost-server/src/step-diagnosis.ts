import type {
  CanvasStreamEvent,
  GraphIR,
  PortSpec,
  SandboxResultStatus,
  SkillRunSignals,
  SkillVariantOverride,
  StepNode,
} from '@secondloop/core';
import { classifyStepFailure, type StepFailureClass } from '@secondloop/core';
import { scrubRunText } from '@secondloop/adapters-selfhost';
import { and, eq } from 'drizzle-orm';
import { runs, sandboxResults, skillRunInsights } from '@secondloop/db/schema';
import type { Dependencies } from './deps.js';

/**
 * Issue #95 WP2: server-side, read-only failure-evidence collection for the
 * 「按本次报错 AI 诊断并修复」 flow.
 *
 * The diagnosis agent never trusts client-supplied failure text — it is fed only what the
 * control plane re-reads here (the real `node_failed` error, the container log tail, the run
 * insight summary/signals, the current step's private SKILL.md + scripts, and the port
 * contracts). Every string is scrubbed of registered secrets and byte-budgeted before it can
 * reach a prompt. Screenshots, binary payloads and credentials are never collected.
 */

/** The structured evidence a triage/repair prompt is built from (all already scrubbed+budgeted). */
export interface FailureEvidence {
  runId: string;
  graphId: string;
  nodeId: string;
  attempt: number | null;
  /** Deterministic attribution from the single-source classifier. */
  failureClass: StepFailureClass;
  errorText: string;
  logsTail: string;
  insightSummary: string;
  signals: Partial<SkillRunSignals> | undefined;
  sandboxStatus: SandboxResultStatus | undefined;
  inputContract: string;
  outputContract: string;
  skillMarkdown: string;
  scripts: Array<{ name: string; source: string }>;
  configText: string;
  modelText: string;
}

export interface CollectFailureEvidenceParams {
  workspaceId: string;
  graphId: string;
  nodeId: string;
  runId: string;
  attempt?: number;
}

/**
 * The fixed Chinese instruction a failure-diagnosis task is created with (and the degradation
 * instruction Phase C uses when triage is unusable). Shared by the route and the runner.
 */
export const FAILURE_DIAGNOSIS_INSTRUCTION =
  '请根据本次失败报错诊断并修复该步骤的私有技能规范或伴随脚本；修复必须保持输入/输出端口契约不变。';

/** Evidence budgets (Spec §4.2). Kept explicit so the prompt never balloons. */
const ERROR_MAX = 2000;
const LOGS_MAX = 4000;
const INSIGHT_MAX = 1500;
const SCRIPT_MAX_FILES = 8;
const SCRIPT_MAX_BYTES = 16 * 1024;
const CONFIG_MAX = 1200;
const MODEL_MAX = 800;

function truncate(text: string, max: number): string {
  const chars = [...text];
  if (chars.length <= max) return text;
  return `${chars.slice(0, max).join('')}\n…（已截断）`;
}

function safeString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

/** Render one node's ports as a compact human contract (slot + media/cardinality + requiredFields). */
function describePorts(ports: readonly PortSpec[] | undefined): string {
  if (ports === undefined || ports.length === 0) return '（无）';
  return ports
    .map((port) => {
      const fields = port.dataType?.requiredFields;
      const fieldList =
        fields === undefined || Object.keys(fields).length === 0
          ? ''
          : ` 字段=${Object.keys(fields).join(',')}`;
      const media = port.dataType?.media ?? '?';
      const cardinality = port.dataType?.cardinality ?? '?';
      return `- ${port.slot}（${media}/${cardinality}${fieldList}）`;
    })
    .join('\n');
}

function normalizePackage(variant: SkillVariantOverride | undefined): {
  skillMarkdown: string;
  scripts: Record<string, string>;
} | null {
  if (variant === undefined || variant === null) return null;
  return {
    skillMarkdown: safeString(variant.skillMarkdown),
    scripts: variant.scripts ?? {},
  };
}

/**
 * Collect the failure evidence for one `(run, node, attempt)` inside the workspace boundary.
 * Returns `null` when the run (or the node in its frozen snapshot) does not exist — the caller
 * maps that to a 404, never a partial diagnosis.
 */
export async function collectFailureEvidence(
  deps: Dependencies,
  params: CollectFailureEvidenceParams,
): Promise<FailureEvidence | null> {
  const { workspaceId, nodeId, runId } = params;
  const runRows = await deps.db
    .select()
    .from(runs)
    .where(and(eq(runs.id, runId), eq(runs.workspaceId, workspaceId)))
    .limit(1);
  const runRow = runRows[0];
  if (runRow === undefined) return null;

  const snapshotGraph = runRow.graphSnapshot as GraphIR;
  const snapshotNode = snapshotGraph.nodes.find((node) => node.id === nodeId);
  if (snapshotNode === undefined) return null;
  const graphId = runRow.graphId;

  const events: CanvasStreamEvent[] = await deps.eventBus.replayAfterSeq(runId, 0).catch(() => []);
  const nodeEvents = events.filter((event) => event.nodeId === nodeId);
  const failedEvent = nodeEvents.filter((event) => event.kind === 'node_failed').at(-1);
  const errorRaw =
    safeString(failedEvent?.payload['error']) || safeString(failedEvent?.payload['reason']);
  const attempt =
    params.attempt ??
    failedEvent?.attempt ??
    (nodeEvents.reduce((max, event) => Math.max(max, event.attempt ?? 0), 0) || undefined) ??
    undefined;

  const resultRows = await deps.db
    .select()
    .from(sandboxResults)
    .where(eq(sandboxResults.runId, runId))
    .catch(() => []);
  const nodeResults = resultRows
    .filter((row) => row.nodeId === nodeId)
    .sort((a, b) => b.attempt - a.attempt);
  const logRow =
    (attempt === undefined ? undefined : nodeResults.find((row) => row.attempt === attempt)) ??
    nodeResults[0];
  const logsTail = safeString(logRow?.logs);
  const sandboxStatus = (logRow?.status as SandboxResultStatus | undefined) ?? undefined;

  const insightRows = await deps.db
    .select()
    .from(skillRunInsights)
    .where(eq(skillRunInsights.runId, runId))
    .catch(() => []);
  const nodeInsights = insightRows
    .filter((row) => row.nodeId === nodeId)
    .sort((a, b) => b.attempt - a.attempt);
  const insightRow =
    (attempt === undefined ? undefined : nodeInsights.find((row) => row.attempt === attempt)) ??
    nodeInsights[0];
  const signals = (insightRow?.signals ?? undefined) as Partial<SkillRunSignals> | undefined;
  const insightSummary = insightRow === undefined
    ? ''
    : safeString(
        [
          `结局：${insightRow.outcome}`,
          insightRow.triggerReason === null || insightRow.triggerReason === undefined
            ? ''
            : `触发：${insightRow.triggerReason}`,
          `信号：${JSON.stringify(insightRow.signals ?? {})}`,
          `摘要：${JSON.stringify(insightRow.summary ?? {})}`,
        ]
          .filter((line) => line !== '')
          .join('\n'),
      );

  // The current DRAFT's private variant is the "skill as it stands now" — that is what a fix
  // rewrites. Fall back to the run snapshot when the draft (or its node) is gone.
  const draft = await deps.workbench.load(workspaceId, graphId).catch(() => null);
  const draftNode = draft?.graph.nodes.find((node) => node.id === nodeId);
  const variant =
    (draftNode as StepNode | undefined)?.skillRef?.variant ??
    (snapshotNode as StepNode).skillRef?.variant;
  const pkg = normalizePackage(variant);
  const skillMarkdown = pkg === null ? '' : pkg.skillMarkdown;
  const scripts =
    pkg === null
      ? []
      : Object.entries(pkg.scripts)
          .slice(0, SCRIPT_MAX_FILES)
          .map(([name, source]) => ({ name, source: truncate(source, SCRIPT_MAX_BYTES / 4) }));

  const targetNode = (draftNode ?? snapshotNode) as StepNode;
  const modelSnapshot = runRow.modelSnapshot;
  const modelStepText =
    modelSnapshot !== null && modelSnapshot !== undefined && typeof modelSnapshot === 'object'
      ? JSON.stringify((modelSnapshot as { steps?: Record<string, unknown> }).steps?.[nodeId] ?? null)
      : '';

  const errorText = truncate(scrubRunText(runId, errorRaw), ERROR_MAX);
  const scrubbedLogs = truncate(scrubRunText(runId, logsTail), LOGS_MAX);
  const failureClass = classifyStepFailure({
    outcome: 'failed',
    ...(errorText === '' ? {} : { errorText }),
    ...(scrubbedLogs === '' ? {} : { logsTail: scrubbedLogs }),
    ...(sandboxStatus === undefined ? {} : { sandboxStatus }),
    ...(signals === undefined ? {} : { signals }),
  });

  return {
    runId,
    graphId,
    nodeId,
    attempt: attempt ?? null,
    failureClass,
    errorText,
    logsTail: scrubbedLogs,
    insightSummary: truncate(scrubRunText(runId, insightSummary), INSIGHT_MAX),
    signals,
    sandboxStatus,
    inputContract: describePorts(targetNode?.inputs),
    outputContract: describePorts(targetNode?.outputs),
    skillMarkdown: truncate(scrubRunText(runId, skillMarkdown), SCRIPT_MAX_BYTES),
    scripts: scripts.map((script) => ({ name: script.name, source: scrubRunText(runId, script.source) })),
    configText: truncate(scrubRunText(runId, JSON.stringify(targetNode?.config ?? {}, null, 0)), CONFIG_MAX),
    modelText: truncate(scrubRunText(runId, modelStepText), MODEL_MAX),
  };
}

/** Render the evidence as the human-readable section injected into a diagnosis/repair prompt. */
export function renderFailureEvidence(evidence: FailureEvidence): string {
  const scriptsSection =
    evidence.scripts.length === 0
      ? '（无伴随脚本）'
      : evidence.scripts
          .map((script) => `### scripts/${script.name}\n\`\`\`\n${script.source}\n\`\`\``)
          .join('\n');
  return [
    `## 本次失败证据（run=${evidence.runId} node=${evidence.nodeId} attempt=${evidence.attempt ?? '?'}）`,
    `失败归因分类：${evidence.failureClass}`,
    '',
    '### 报错原文',
    evidence.errorText === '' ? '（无报错文本）' : evidence.errorText,
    '',
    '### 容器日志尾部',
    evidence.logsTail === '' ? '（无日志）' : evidence.logsTail,
    '',
    '### 运行摘要（skill_run_insights）',
    evidence.insightSummary === '' ? '（无运行摘要）' : evidence.insightSummary,
    '',
    '### 输入端口契约',
    evidence.inputContract,
    '',
    '### 输出端口契约',
    evidence.outputContract,
    '',
    '### 当前步骤 SKILL.md',
    evidence.skillMarkdown === '' ? '（无 SKILL.md 正文）' : evidence.skillMarkdown,
    '',
    '### 当前步骤伴随脚本',
    scriptsSection,
    '',
    '### 步骤配置',
    evidence.configText,
    ...(evidence.modelText === '' ? [] : ['', '### 本次模型快照（仅显示名）', evidence.modelText]),
  ].join('\n');
}

// ---------------------------------------------------------------------------
// Phase A triage: strict JSON contract + tolerant parse
// ---------------------------------------------------------------------------

export interface TriageDirection {
  id: string;
  label: string;
  description?: string;
  recommended?: boolean;
  /** Executable Chinese instruction handed to the repair agent for this direction. */
  instruction: string;
}

export interface TriageResult {
  failureClass: 'skill' | 'external' | 'unknown';
  rootCause: string;
  summary: string;
  directions: TriageDirection[];
}

export type ParseTriageResult =
  | { ok: true; value: TriageResult }
  | { ok: false; reason: string };

const TRIAGE_PARSE_ERROR =
  '上一次的分诊结果不是合法的约定 JSON。请只输出符合约定结构的 JSON 对象，不要输出解释文字或代码围栏之外的内容。';

/** The triage prompt: given the evidence, emit a strict JSON verdict. */
export function buildTriagePrompt(evidence: FailureEvidence): string {
  return [
    '你是一名步骤失败分诊专家。下面是某个工作流步骤本次运行失败的证据。',
    '请判断失败根因，并给出修复方向。仅输出一个 JSON 对象，不要输出任何其它文字或代码围栏。',
    '',
    'JSON 结构（严格）：',
    '{',
    '  "failureClass": "skill" | "external" | "unknown",',
    '  "rootCause": "一句话中文根因（<=200 字，人话）",',
    '  "summary": "一句话诊断结论（<=120 字）",',
    '  "directions": [',
    '    { "id": "简短英文标识", "label": "方案标题（<=40 字）", "description": "怎么做/影响（<=120 字）", "recommended": true, "instruction": "给修复 Agent 的可执行中文指令（<=300 字）" }',
    '  ]',
    '}',
    '',
    '判定规则：',
    '- failureClass：技能规范/脚本/选择器/工具参数/输出字段等「技能侧」问题填 skill；网络/限流/鉴权墙/验证码/模型不可用/容器 OOM/容器崩溃/镜像或结果缺失等「平台外部」问题填 external；无法定性填 unknown。',
    '- directions：若根因明确、只需一个修复方向，返回 0 或 1 项；若存在多种可选修复方向（例如改字段提取规则 vs 改用翻页兜底 vs 补齐缺失参数），返回 2~5 项。每项 instruction 必须可被修复 Agent 直接执行。',
    '- external 时 directions 可为空数组。',
    '',
    renderFailureEvidence(evidence),
  ].join('\n');
}

function clampText(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (trimmed === '') return undefined;
  const chars = [...trimmed];
  return chars.length <= max ? trimmed : chars.slice(0, max).join('');
}

/**
 * Tolerant parse + validate of a triage reply. Never leaks the raw parse error: a failure is a
 * fixed Chinese reason the runner feeds back for one self-repair attempt.
 */
export function parseTriageResult(text: string): ParseTriageResult {
  let body = text.trim();
  const fence = /^```[a-zA-Z]*\s*([\s\S]*?)\s*```$/u.exec(body);
  if (fence !== null && fence[1] !== undefined) body = fence[1].trim();
  if (!body.startsWith('{')) {
    const start = body.indexOf('{');
    const end = body.lastIndexOf('}');
    if (start === -1 || end === -1 || end <= start) return { ok: false, reason: TRIAGE_PARSE_ERROR };
    body = body.slice(start, end + 1);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(body) as unknown;
  } catch {
    return { ok: false, reason: TRIAGE_PARSE_ERROR };
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { ok: false, reason: TRIAGE_PARSE_ERROR };
  }
  const record = raw as Record<string, unknown>;
  const failureClassRaw = record['failureClass'];
  const failureClass =
    failureClassRaw === 'skill' || failureClassRaw === 'external' || failureClassRaw === 'unknown'
      ? failureClassRaw
      : 'unknown';
  const rootCause = clampText(record['rootCause'], 200);
  const summary = clampText(record['summary'], 120);
  if (rootCause === undefined || summary === undefined) {
    return { ok: false, reason: TRIAGE_PARSE_ERROR };
  }
  const directionsRaw = record['directions'];
  if (directionsRaw !== undefined && !Array.isArray(directionsRaw)) {
    return { ok: false, reason: TRIAGE_PARSE_ERROR };
  }
  const directions: TriageDirection[] = [];
  for (const entry of Array.isArray(directionsRaw) ? directionsRaw.slice(0, 5) : []) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) continue;
    const direction = entry as Record<string, unknown>;
    const label = clampText(direction['label'], 40);
    const instruction = clampText(direction['instruction'], 300);
    if (label === undefined || instruction === undefined) continue;
    const description = clampText(direction['description'], 120);
    directions.push({
      id: '', // assigned a safe id by the caller
      label,
      ...(description === undefined ? {} : { description }),
      ...(direction['recommended'] === true ? { recommended: true } : {}),
      instruction,
    });
  }
  return { ok: true, value: { failureClass, rootCause, summary, directions } };
}
