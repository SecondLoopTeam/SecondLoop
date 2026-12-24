#!/usr/bin/env node
/**
 * Issue #95 WP6 acceptance fixtures (interaction cards + failure-diagnosis chain).
 *
 *   node .ux-audit/issue95-fixtures.mjs seed
 *   node .ux-audit/issue95-fixtures.mjs clean
 *
 * Default database is the isolated WP6 stack (PG 55436), NOT the owner's 55432:
 *   postgres://secondloop:secondloop@127.0.0.1:55436/secondloop
 * Override with DATABASE_URL if needed. Every row uses an `issue95-*` id; nothing else is
 * touched. Re-running `seed` deletes its own previous rows first, so it is idempotent.
 */
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '..');
const STORAGE_ROOT = process.env.SECONDLOOP_STORAGE_ROOT
  ? resolve(REPO_ROOT, process.env.SECONDLOOP_STORAGE_ROOT)
  : join(REPO_ROOT, '.secondloop', 'wp6-storage');
const FIXTURE_STORAGE = join(STORAGE_ROOT, 'issue95-fixtures');
const DATABASE_URL =
  process.env.DATABASE_URL ?? 'postgres://secondloop:secondloop@127.0.0.1:55436/secondloop';
const WORKSPACE_ID = process.env.SECONDLOOP_WORKSPACE_ID ?? 'workspace-selfhost';

const requireFromServer = createRequire(join(REPO_ROOT, 'apps/selfhost-server/package.json'));
const postgres = requireFromServer('postgres').default;

const CHAT_LIGHT = 'issue95-chat-light';
const CHAT_DARK = 'issue95-chat-dark';
const CHAT_REFRESH = 'issue95-chat-refresh';
const DIAGNOSIS = 'issue95-diagnosis';
const EXTERNAL = 'issue95-external';
const AWAITING = 'issue95-awaiting';
const ENTRIES = 'issue95-entries';
const DIFF_DISCUSS = 'issue95-diff-discuss';
const GRAPHS = [CHAT_LIGHT, CHAT_DARK, CHAT_REFRESH, DIAGNOSIS, EXTERNAL, AWAITING, ENTRIES, DIFF_DISCUSS];

const RUNS = {
  [DIAGNOSIS]: 'issue95-diagnosis-run',
  [EXTERNAL]: 'issue95-external-run',
  [AWAITING]: 'issue95-awaiting-run',
  [ENTRIES]: 'issue95-entries-run',
  [DIFF_DISCUSS]: 'issue95-diff-discuss-run',
};
const TASK_AWAITING = 'issue95-task-awaiting';
const TASK_DIFF = 'issue95-task-diff';

const BUDGET = { maxSteps: 15, maxTokens: 8192, timeoutSec: 600 };

const BASE_SKILL = readFileSync(join(REPO_ROOT, 'skills/browser-agent/SKILL.md'), 'utf8')
  // The upstream skill body mentions two forbidden URL schemes on one line; interaction-card
  // validation rejects those tokens, so the fixture uses the same sanitized body as the mock.
  .replace(/javascript:/gi, 'unsafe-scheme')
  .replace(/data:/gi, 'unsafe-scheme');
const BEFORE_MARKER = '\n<!-- issue95: 修复前：按列表页直接提取，未说明 frontmatter 缩进约束 -->\n';
const AFTER_MARKER = '\n<!-- issue95: 修复后：已修正 frontmatter 缩进，并补齐 report 字段提取说明 -->\n';
const BEFORE_SKILL = `${BASE_SKILL}${BEFORE_MARKER}`;
const AFTER_SKILL = `${BASE_SKILL}${AFTER_MARKER}`;

const INPUT_PORTS = [
  { slot: 'target', label: '任务对象', required: true, dataType: { media: 'markdown', cardinality: 'single' } },
];

const REPORT_OUTPUTS = [
  {
    slot: 'report',
    label: 'Report',
    required: true,
    dataType: {
      media: 'json',
      cardinality: 'single',
      requiredFields: {
        target: 'string',
        summary: 'string',
        findings: 'array',
        citations: 'array',
      },
    },
  },
];
const REPORT_ARTIFACT_TYPE = {
  media: 'json',
  cardinality: 'single',
  requiredFields: { target: 'string', summary: 'string', findings: 'array', citations: 'array' },
};

const SKILL_ERROR = 'SKILL.md frontmatter 解析失败：unexpected indentation（第 4 行）';
const EXTERNAL_ERROR = 'Target crashed: browser page crashed (external)';

function canonicalJson(value) {
  if (value === null) return 'null';
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number') return JSON.stringify(value);
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (Array.isArray(value)) return `[${value.map((entry) => canonicalJson(entry)).join(',')}]`;
  if (typeof value === 'object') {
    const parts = Object.keys(value)
      .sort()
      .filter((key) => value[key] !== undefined)
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`);
    return `{${parts.join(',')}}`;
  }
  return 'null';
}

function sha256Hex(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function emptyBlackboard() {
  const entries = {};
  const assetUris = {};
  return {
    version: 1,
    contentHash: sha256Hex(canonicalJson({ entries, assetUris })),
    entries,
    assetUris,
  };
}

function artifactNode(id, label, media, cardinality = 'single', extra = {}) {
  return { id, nodeType: 'artifact', label, dataType: { media, cardinality }, ...extra };
}

function port(slot, label, media, cardinality = 'single', extra = {}) {
  return { slot, label, required: true, dataType: { media, cardinality, ...extra } };
}

function lightStep(id, label, prompt, inputs, outputs) {
  return {
    id,
    nodeType: 'step',
    label,
    kind: 'light',
    executionTier: 'fast',
    lightSpec: { mode: 'inline_prompt', prompt },
    inputs,
    outputs,
    config: {},
    budget: { ...BUDGET },
  };
}

function edgeId(source, target, slot) {
  return `e-${source}-${target}-${slot}`;
}

function dataEdge(nodes, source, target, slot) {
  const sourceNode = nodes.find((node) => node.id === source);
  const direction = sourceNode?.nodeType === 'artifact' ? 'artifact_to_step' : 'step_to_artifact';
  return { id: edgeId(source, target, slot), source, target, slot, kind: 'data', direction };
}

/** A small healthy light-step graph used only as the canvas behind the chat card gallery. */
function simpleGraph(graphId) {
  const nodes = [
    artifactNode(`${graphId}-brief`, '选题简报', 'markdown', 'single', {
      sourceInput: { value: '冷萃咖啡液，冰箱放一夜早上直接喝' },
    }),
    lightStep(
      `${graphId}-write`,
      '写文案',
      '把选题写成一段小红书文案',
      [port('brief', '选题简报', 'markdown', 'single')],
      [port('note', '文案初稿', 'markdown', 'single')],
    ),
    artifactNode(`${graphId}-note`, '文案初稿', 'markdown', 'single'),
  ];
  const edges = [
    dataEdge(nodes, `${graphId}-brief`, `${graphId}-write`, 'brief'),
    dataEdge(nodes, `${graphId}-write`, `${graphId}-note`, 'note'),
  ];
  return { graphId, version: 1, blackboardSchemaVersion: 1, nodes, edges };
}

const BEFORE_VARIANT = {
  baseSkillId: 'browser-agent',
  baseSkillVersion: '1.0.0',
  variantId: 'fix-variant-1',
  skillMarkdown: BEFORE_SKILL,
  scripts: {},
  inputs: INPUT_PORTS,
  outputs: REPORT_OUTPUTS,
};

const AFTER_VARIANT = {
  baseSkillId: 'browser-agent',
  baseSkillVersion: '1.0.0',
  variantId: 'fix-variant-2',
  skillMarkdown: AFTER_SKILL,
  scripts: {},
  inputs: INPUT_PORTS,
  outputs: REPORT_OUTPUTS,
};

const UPDATE_FIX_MUTATION = {
  kind: 'updateStep',
  nodeId: 'fix',
  patch: { variant: AFTER_VARIANT },
};

/** A browser-agent skill step with a draft-private variant + its json report artifact. */
function skillGraph(graphId) {
  const nodes = [
    artifactNode('brief', '任务对象', 'markdown', 'single', {
      sourceInput: { value: 'https://example.com/product/issue95' },
    }),
    {
      id: 'fix',
      nodeType: 'step',
      label: '抓取商品详情',
      kind: 'skill',
      executionTier: 'agentic',
      skillRef: {
        skillId: 'browser-agent',
        skillVersion: '1.0.0',
        variant: BEFORE_VARIANT,
      },
      inputs: INPUT_PORTS,
      outputs: REPORT_OUTPUTS,
      config: { objective: '抓取商品详情页的标题、价格与卖点，并输出 report.json' },
      budget: { ...BUDGET },
    },
    artifactNode('report', '抓取结果', 'json', 'single', {
      dataType: REPORT_ARTIFACT_TYPE,
    }),
  ];
  const edges = [
    dataEdge(nodes, 'brief', 'fix', 'target'),
    dataEdge(nodes, 'fix', 'report', 'report'),
  ];
  return { graphId, version: 1, blackboardSchemaVersion: 1, nodes, edges };
}

const POSITIONS = {};
for (const graphId of GRAPHS) {
  if ([DIAGNOSIS, EXTERNAL, AWAITING, ENTRIES, DIFF_DISCUSS].includes(graphId)) {
    POSITIONS[graphId] = {
      brief: { x: 0, y: 0 },
      fix: { x: 360, y: 0 },
      report: { x: 720, y: 0 },
    };
  } else {
    POSITIONS[graphId] = {
      [`${graphId}-brief`]: { x: 0, y: 0 },
      [`${graphId}-write`]: { x: 360, y: 0 },
      [`${graphId}-note`]: { x: 680, y: 0 },
    };
  }
}

const GRAPH_NAMES = {
  [CHAT_LIGHT]: 'Issue95 验收 · 对话卡片（明）',
  [CHAT_DARK]: 'Issue95 验收 · 对话卡片（暗）',
  [CHAT_REFRESH]: 'Issue95 验收 · 刷新恢复与打断',
  [DIAGNOSIS]: 'Issue95 验收 · 失败诊断修复闭环',
  [EXTERNAL]: 'Issue95 验收 · 外部故障提示',
  [AWAITING]: 'Issue95 验收 · 待你选择徽章与胶囊',
  [ENTRIES]: 'Issue95 验收 · 画布与详情诊断入口',
  [DIFF_DISCUSS]: 'Issue95 验收 · 技能 Diff 继续讨论',
};

// --- card payloads (all must pass core validateInteractionCard) ---------------------------

const SINGLE_CARD = (title) => ({
  version: 1,
  kind: 'single_choice',
  title,
  description: '请选择一个方向，确认后继续。',
  options: [
    { id: 'warm', label: '温暖治愈', description: '更口语、更有陪伴感', recommended: true },
    { id: 'sharp', label: '犀利直接', description: '观点更鲜明' },
  ],
  allowOther: true,
  otherPlaceholder: '其他方向补充说明',
});

const MULTI_CARD = (title) => ({
  version: 1,
  kind: 'multi_choice',
  title,
  description: '可多选，至少选 1 项。',
  options: [
    { id: 'cold', label: '冰箱冷萃' },
    { id: 'commute', label: '通勤方便' },
    { id: 'price', label: '性价比' },
  ],
  minSelect: 1,
  maxSelect: 3,
  allowOther: true,
});

const CONFIRM_CARD = (title) => ({
  version: 1,
  kind: 'confirm',
  title,
  description: '清空后需要重新生成，是否继续？',
  confirmLabel: '确认清空',
  cancelLabel: '先不清空',
  tone: 'danger',
});

const MINI_FORM_CARD = (title) => ({
  version: 1,
  kind: 'mini_form',
  title,
  description: '填写后应用到本次文案生成。',
  fields: [
    {
      id: 'tone',
      label: '文案语气',
      type: 'select',
      required: true,
      options: [
        { value: 'warm', label: '温暖治愈' },
        { value: 'sharp', label: '犀利直接' },
      ],
      defaultValue: 'warm',
    },
    { id: 'length', label: '目标字数', type: 'short_text', required: true, placeholder: '例如 300', defaultValue: '300' },
    { id: 'tags', label: '附带话题标签', type: 'switch', defaultValue: true },
    { id: 'notes', label: '补充说明', type: 'long_text', placeholder: '可选' },
  ],
  submitLabel: '保存参数',
});

const SKILL_DIFF_CARD = (title) => ({
  version: 1,
  kind: 'skill_diff_confirm',
  title,
  description: '本次修复将修改步骤私有技能规范，请确认。',
  nodeId: 'fix',
  stepLabel: '抓取商品详情',
  reason: '修复 SKILL.md frontmatter 缩进问题，并补齐 report 字段提取说明。',
  diff: {
    files: [
      {
        path: 'SKILL.md',
        change: 'modified',
        beforeExcerpt: '---\nname: browser-agent\ndescription: 通用浏览器技能\n---\n\n# Role\n按列表页直接提取。',
        afterExcerpt: '---\nname: browser-agent\ndescription: 通用浏览器技能\n---\n\n# Role\n按列表页直接提取并补齐 report 字段。',
        byteDelta: 42,
      },
    ],
  },
  actions: ['apply_and_rerun', 'apply_only', 'discuss', 'skip'],
  defaultAction: 'apply_and_rerun',
});

const AWAITING_CARD = {
  version: 1,
  kind: 'single_choice',
  title: '选择修复方向',
  description: '修复 SKILL.md frontmatter 缩进，并补齐 report 字段提取说明。',
  options: [
    { id: 'dir-0', label: '修改提取字段规则', description: '修正 frontmatter 缩进并明确 report 字段提取规则。', recommended: true },
    { id: 'dir-1', label: '改用翻页兜底', description: '在技能规范里增加列表页翻页兜底策略。' },
  ],
  allowOther: true,
  otherPlaceholder: '其他修复方向补充说明',
};

const AWAITING_PLAN = {
  rootCause: '步骤私有技能规范的 frontmatter 缩进损坏，导致技能清单解析失败。',
  summary: '修复 SKILL.md frontmatter 缩进，并补齐 report 字段提取说明。',
  directions: [
    { id: 'dir-0', label: '修改提取字段规则', instruction: '修正 SKILL.md frontmatter 缩进，并补充 report 字段提取说明。' },
    { id: 'dir-1', label: '改用翻页兜底', instruction: '在 SKILL.md 中增加列表页翻页兜底策略，并保留现有字段契约。' },
  ],
};

// --- DB helpers ---------------------------------------------------------------------------

async function ensureWorkspace(sql) {
  await sql`
    insert into workspaces (id, name)
    values (${WORKSPACE_ID}, ${'SecondLoop selfhost'})
    on conflict (id) do nothing
  `;
}

async function fixtureRunIds(sql) {
  const rows = await sql`
    select id from runs
    where workspace_id = ${WORKSPACE_ID}
      and (id in ${sql(Object.values(RUNS))} or graph_id in ${sql(GRAPHS)})
  `;
  return [...new Set([...Object.values(RUNS), ...rows.map((row) => row.id)])];
}

async function deleteFixtureRows(sql) {
  await sql`
    delete from step_edit_events
    where task_id in (
      select id from step_edit_tasks
      where workspace_id = ${WORKSPACE_ID} and (graph_id in ${sql(GRAPHS)} or id in ${sql([TASK_AWAITING, TASK_DIFF])})
    )
  `;
  await sql`
    delete from agent_interaction_cards
    where workspace_id = ${WORKSPACE_ID}
      and (graph_id in ${sql(GRAPHS)} or task_id in ${sql([TASK_AWAITING, TASK_DIFF])})
  `;
  await sql`
    delete from step_edit_tasks
    where workspace_id = ${WORKSPACE_ID}
      and (graph_id in ${sql(GRAPHS)} or id in ${sql([TASK_AWAITING, TASK_DIFF])})
  `;
  await sql`delete from skill_evolution_proposals where workspace_id = ${WORKSPACE_ID} and graph_id in ${sql(GRAPHS)}`;
  const runIds = await fixtureRunIds(sql);
  for (const runId of runIds) {
    await sql`delete from approvals where run_id = ${runId}`;
    await sql`delete from canvas_events where run_id = ${runId}`;
    await sql`delete from sandbox_results where run_id = ${runId}`;
    await sql`delete from node_executions where run_id = ${runId}`;
    await sql`delete from active_jobs where run_id = ${runId}`;
    await sql`delete from skill_run_insights where run_id = ${runId}`;
    await sql`delete from artifacts where run_id = ${runId}`;
    await sql`delete from runs where id = ${runId}`;
  }
  for (const graphId of GRAPHS) {
    await sql`delete from workbench_undo where workspace_id = ${WORKSPACE_ID} and graph_id = ${graphId}`;
    await sql`delete from workbench_drafts where workspace_id = ${WORKSPACE_ID} and graph_id = ${graphId}`;
    await sql`delete from workflows where workspace_id = ${WORKSPACE_ID} and graph_id = ${graphId}`;
  }
  await rm(FIXTURE_STORAGE, { recursive: true, force: true });
}

async function insertWorkflow(sql, graph, updatedAt) {
  const blackboard = emptyBlackboard();
  const positions = POSITIONS[graph.graphId];
  await sql`
    insert into workflows (workspace_id, graph_id, name, created_at, updated_at)
    values (${WORKSPACE_ID}, ${graph.graphId}, ${GRAPH_NAMES[graph.graphId]}, now(), ${updatedAt})
  `;
  await sql`
    insert into workbench_drafts
      (workspace_id, graph_id, graph, blackboard, positions, revision, undo_seq, updated_at)
    values
      (${WORKSPACE_ID}, ${graph.graphId}, ${sql.json(graph)}, ${sql.json(blackboard)},
       ${sql.json(positions)}, 1, 0, now())
  `;
  await sql`
    insert into workbench_undo
      (workspace_id, graph_id, seq, graph, blackboard, positions, revision, label, created_at)
    values
      (${WORKSPACE_ID}, ${graph.graphId}, 0, ${sql.json(graph)}, ${sql.json(blackboard)},
       ${sql.json(positions)}, 1, 'create', now())
  `;
}

async function insertFailedRun(sql, graph, runId, errorText, logsText, createdAt) {
  const blackboard = emptyBlackboard();
  await sql`
    insert into runs
      (id, workspace_id, graph_id, graph_version, graph_snapshot, blackboard_snapshot,
       start_node_ids, base_run_id, status, created_at, updated_at)
    values
      (${runId}, ${WORKSPACE_ID}, ${graph.graphId}, 1, ${sql.json(graph)}, ${sql.json(blackboard)},
       null, null, 'failed', ${createdAt}, ${createdAt})
  `;
  const baseTs = createdAt.getTime();
  const events = [
    { seq: 1, nodeId: 'fix', attempt: 1, kind: 'node_started', payload: {} },
    { seq: 2, nodeId: 'fix', attempt: 1, kind: 'node_failed', payload: { error: errorText } },
  ];
  for (const item of events) {
    await sql`
      insert into canvas_events (run_id, seq, node_id, attempt, ts, kind, payload)
      values (${runId}, ${item.seq}, ${item.nodeId}, ${item.attempt},
              ${BigInt(baseTs + item.seq * 1000)}, ${item.kind}, ${sql.json(item.payload)})
    `;
  }
  await sql`
    insert into node_executions (run_id, node_id, state, attempt, patch, updated_at)
    values (${runId}, 'fix', 'failed', 1, ${sql.json({})}, now())
  `;
  await sql`
    insert into node_executions (run_id, node_id, state, attempt, patch, updated_at)
    values (${runId}, 'report', 'failed', 0, ${sql.json({})}, now())
  `;
  await sql`
    insert into sandbox_results
      (run_id, node_id, item_key, attempt, idempotency_key, status, artifacts, usage, error, logs)
    values
      (${runId}, 'fix', '', 1, ${`issue95-idem-${runId}`}, 'failed', ${sql.json([])}, null,
       ${errorText}, ${logsText})
  `;
}

async function insertCard(sql, params) {
  const now = params.createdAt ?? Date.now();
  const updatedAt = params.updatedAt ?? now;
  await sql`
    insert into agent_interaction_cards
      (id, workspace_id, graph_id, scope, kind, version, status, conversation_key,
       node_id, task_id, run_id, tool_call_id, payload, response, answer_summary,
       submitting_at, consumed_at, created_at, updated_at, expires_at)
    values
      (${params.id}, ${WORKSPACE_ID}, ${params.graphId}, ${params.scope ?? 'chat'},
       ${params.payload.kind}, 1, ${params.status ?? 'pending'}, ${params.conversationKey},
       ${params.nodeId ?? null}, ${params.taskId ?? null}, ${params.runId ?? null}, null,
       ${sql.json(params.payload)}, ${params.response ? sql.json(params.response) : null},
       ${params.answerSummary ?? null}, ${params.submittingAt ?? null}, null,
       ${now}, ${updatedAt}, null)
  `;
}

async function insertTask(sql, params) {
  const now = params.createdAt ?? Date.now();
  await sql`
    insert into step_edit_tasks
      (id, workspace_id, graph_id, node_id, status, round, base_revision, instruction,
       trigger_kind, source_run_id, source_attempt, diagnosis_plan, sync_downstream, auto_apply,
       last_valid_draft, last_valid_scripts_patches, prev_draft_summary, error_code,
       created_at, updated_at, expires_at)
    values
      (${params.id}, ${WORKSPACE_ID}, ${params.graphId}, ${params.nodeId}, ${params.status},
       ${params.round ?? 1}, ${params.baseRevision ?? 1}, ${params.instruction},
       ${params.triggerKind ?? 'failure_diagnosis'}, ${params.sourceRunId ?? null},
       ${params.sourceAttempt ?? null},
       ${params.diagnosisPlan ? sql.json(params.diagnosisPlan) : null},
       false, false,
       ${params.lastValidDraft ? sql.json(params.lastValidDraft) : null},
       ${params.lastValidScriptsPatches ? sql.json(params.lastValidScriptsPatches) : null},
       ${params.prevDraftSummary ? sql.json(params.prevDraftSummary) : null},
       ${params.errorCode ?? null}, ${now}, ${now}, null)
  `;
}

async function insertTaskEvent(sql, taskId, seq, kind, phase, payload, ts) {
  await sql`
    insert into step_edit_events (task_id, seq, ts, kind, phase, payload)
    values (${taskId}, ${seq}, ${BigInt(ts)}, ${kind}, ${phase}, ${sql.json(payload)})
  `;
}

// --- seed ---------------------------------------------------------------------------------

async function seed(sql) {
  await ensureWorkspace(sql);
  await deleteFixtureRows(sql);
  await mkdir(FIXTURE_STORAGE, { recursive: true });

  const now = new Date();
  let offset = 8;
  const nextTime = () => new Date(now.getTime() - offset-- * 60 * 1000);

  // Chat gallery graphs (no runs needed; the canvas shows the draft).
  for (const graphId of [CHAT_LIGHT, CHAT_DARK, CHAT_REFRESH]) {
    await insertWorkflow(sql, simpleGraph(graphId), nextTime());
  }

  // Skill graphs + failed runs.
  for (const graphId of [DIAGNOSIS, EXTERNAL, AWAITING, ENTRIES, DIFF_DISCUSS]) {
    const graph = skillGraph(graphId);
    const at = nextTime();
    await insertWorkflow(sql, graph, at);
    const errorText = graphId === EXTERNAL ? EXTERNAL_ERROR : SKILL_ERROR;
    const logsText =
      graphId === EXTERNAL
        ? 'container runtime: OOMKilled (memory limit exceeded)'
        : 'skill-manifest: unexpected indentation at line 4';
    await insertFailedRun(sql, graph, RUNS[graphId], errorText, logsText, at);
  }

  const stamp = Date.now();

  // --- chat light: 5 kinds pending + 1 submitting --------------------------------------
  const lightCards = [
    ['issue95-card-light-single', SINGLE_CARD('选择文案语气'), 'pending'],
    ['issue95-card-light-multi', MULTI_CARD('选择要保留的卖点'), 'pending'],
    ['issue95-card-light-confirm', CONFIRM_CARD('确认清空当前草稿'), 'pending'],
    ['issue95-card-light-form', MINI_FORM_CARD('补充发布参数'), 'pending'],
    ['issue95-card-light-diff', SKILL_DIFF_CARD('技能改动确认'), 'pending'],
    ['issue95-card-light-submitting', SINGLE_CARD('选择导出格式'), 'submitting'],
  ];
  for (const [id, payload, status] of lightCards) {
    await insertCard(sql, {
      id,
      graphId: CHAT_LIGHT,
      scope: 'chat',
      status,
      conversationKey: `${CHAT_LIGHT}:${id}`,
      payload,
      ...(status === 'submitting' ? { submittingAt: stamp } : {}),
      createdAt: stamp,
      updatedAt: stamp,
    });
  }

  // --- chat dark: 5 kinds pending -------------------------------------------------------
  const darkCards = [
    ['issue95-card-dark-single', SINGLE_CARD('选择文案语气')],
    ['issue95-card-dark-multi', MULTI_CARD('选择要保留的卖点')],
    ['issue95-card-dark-confirm', CONFIRM_CARD('确认清空当前草稿')],
    ['issue95-card-dark-form', MINI_FORM_CARD('补充发布参数')],
    ['issue95-card-dark-diff', SKILL_DIFF_CARD('技能改动确认')],
  ];
  for (const [id, payload] of darkCards) {
    await insertCard(sql, {
      id,
      graphId: CHAT_DARK,
      scope: 'chat',
      status: 'pending',
      conversationKey: `${CHAT_DARK}:${id}`,
      payload,
      createdAt: stamp,
      updatedAt: stamp,
    });
  }

  // --- chat refresh: one pending card for reload + free-text supersede ------------------
  await insertCard(sql, {
    id: 'issue95-card-refresh-single',
    graphId: CHAT_REFRESH,
    scope: 'chat',
    status: 'pending',
    conversationKey: `${CHAT_REFRESH}:refresh`,
    payload: SINGLE_CARD('刷新恢复卡片'),
    createdAt: stamp,
    updatedAt: stamp,
  });

  // --- awaiting_input task + pending direction card + SSE replay events -----------------
  await insertTask(sql, {
    id: TASK_AWAITING,
    graphId: AWAITING,
    nodeId: 'fix',
    status: 'awaiting_input',
    round: 1,
    baseRevision: 1,
    instruction: '请根据本次失败报错诊断并修复该步骤的私有技能规范或伴随脚本；修复必须保持输入/输出端口契约不变。',
    triggerKind: 'failure_diagnosis',
    sourceRunId: RUNS[AWAITING],
    sourceAttempt: 1,
    diagnosisPlan: AWAITING_PLAN,
    prevDraftSummary: { round: 1, summary: AWAITING_PLAN.rootCause, instruction: '请根据本次失败报错诊断并修复该步骤的私有技能规范或伴随脚本。' },
    createdAt: stamp,
  });
  await insertCard(sql, {
    id: 'issue95-card-awaiting-direction',
    graphId: AWAITING,
    scope: 'step_edit',
    status: 'pending',
    conversationKey: TASK_AWAITING,
    nodeId: 'fix',
    taskId: TASK_AWAITING,
    runId: RUNS[AWAITING],
    payload: AWAITING_CARD,
    createdAt: stamp,
    updatedAt: stamp,
  });
  await insertTaskEvent(
    sql,
    TASK_AWAITING,
    1,
    'interaction_requested',
    'awaiting_input',
    { cardId: 'issue95-card-awaiting-direction', kind: 'single_choice' },
    stamp,
  );

  // --- ready task + pending skill_diff_confirm card + replay events (discuss flow) ------
  const diffPayload = SKILL_DIFF_CARD('技能改动确认');
  await insertTask(sql, {
    id: TASK_DIFF,
    graphId: DIFF_DISCUSS,
    nodeId: 'fix',
    status: 'ready',
    round: 1,
    baseRevision: 1,
    instruction: '按所选修复方向「修改提取字段规则」修复：修正 SKILL.md frontmatter 缩进，并补充 report 字段提取说明。',
    triggerKind: 'failure_diagnosis',
    sourceRunId: RUNS[DIFF_DISCUSS],
    sourceAttempt: 1,
    diagnosisPlan: AWAITING_PLAN,
    lastValidDraft: [UPDATE_FIX_MUTATION],
    prevDraftSummary: { round: 1, summary: diffPayload.reason, instruction: '按所选修复方向「修改提取字段规则」修复。' },
    createdAt: stamp,
  });
  await insertCard(sql, {
    id: 'issue95-card-diff-discuss',
    graphId: DIFF_DISCUSS,
    scope: 'step_edit',
    status: 'pending',
    conversationKey: TASK_DIFF,
    nodeId: 'fix',
    taskId: TASK_DIFF,
    runId: RUNS[DIFF_DISCUSS],
    payload: diffPayload,
    createdAt: stamp,
    updatedAt: stamp,
  });
  await insertTaskEvent(
    sql,
    TASK_DIFF,
    1,
    'draft_ready',
    'ready',
    { mutations: [UPDATE_FIX_MUTATION], summary: diffPayload.reason, cardId: 'issue95-card-diff-discuss' },
    stamp,
  );
  await insertTaskEvent(
    sql,
    TASK_DIFF,
    2,
    'interaction_requested',
    'ready',
    { cardId: 'issue95-card-diff-discuss', kind: 'skill_diff_confirm' },
    stamp + 1,
  );

  return {
    graphs: GRAPHS,
    runs: Object.values(RUNS),
    tasks: [TASK_AWAITING, TASK_DIFF],
  };
}

async function clean(sql) {
  await deleteFixtureRows(sql);
}

const command = process.argv[2] ?? 'seed';
const sql = postgres(DATABASE_URL, { max: 1 });
try {
  if (command === 'seed') {
    const result = await seed(sql);
    console.log('Issue95 fixtures seeded:');
    console.log(`  graphs: ${result.graphs.join(', ')}`);
    console.log(`  runs:   ${result.runs.join(', ')}`);
    console.log(`  tasks:  ${result.tasks.join(', ')}`);
  } else if (command === 'clean') {
    await clean(sql);
    console.log('Issue95 fixtures cleaned.');
  } else {
    console.error(`usage: node .ux-audit/issue95-fixtures.mjs {seed|clean}`);
    process.exitCode = 1;
  }
} finally {
  await sql.end({ timeout: 5 });
}
