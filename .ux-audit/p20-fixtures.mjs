#!/usr/bin/env node
/**
 * Seed and remove the fixed Issue #20 browser-agent acceptance scenarios.
 *
 * The six new flows under `.ux-audit/flows/p20-browser-*.json` need deterministic graphs,
 * runs, browser checkpoints and a browser session so the UX auditor can exercise — in a real
 * browser, light and dark themes, 1280/1440 — the zero-gate preflight, the settings-page site
 * sessions list, the human-login Live View drawer, the local-address grant dialog, the
 * high-risk action confirmation dialog, and the fully-Chinese execution log. None of the six
 * flows starts a model run, so this fixture never touches `provider_credentials`.
 *
 *   node .ux-audit/p20-fixtures.mjs seed
 *   node .ux-audit/p20-fixtures.mjs clean
 *   node .ux-audit/p20-fixtures.mjs --help
 *
 * Archived seeder: postgres-js was removed in Stage B0; zero-Docker DB is embedded PGlite at .secondloop/dev/pglite (pixi run dev-local). Invoking fails fast; see .ux-audit/README.md.
 *
 * Two of the six flows (zero-gate, sessions) were authored against graphs that only existed
 * in one developer's local database (`d5f069d7-…` and the starter `xhs-card-pipeline`).
 * Fixtures may not rely on, or delete, those real workflows, so the flow files now point at
 * the fixture-owned ids `p20-zero-gate` and `p20-sessions` instead. Everything the flows
 * reference is seeded here with a fixed id and removed again by `clean`.
 *
 * One deterministic graph per flow, plus one fixed browser session (`p20-douyin-test`):
 *
 *   p20-zero-gate  graph `p20-zero-gate` (draft only, no run)
 *                  douyin-user-id → fetch-douyin-likes (skill browser-agent, config
 *                  browserProfileKey=p20-douyin-test) → likes-report → summarize-likes → summary.
 *                  Running preflight yields only the soft suggestion 「网站会话需重新登录」.
 *
 *   p20-sessions   graph `p20-sessions` (draft only, no run) + the same `p20-douyin-test`
 *                  session, so 设置 → 网站会话 shows 测试抖音会话 · 需重新登录, 最近验证/有效期至,
 *                  and the empty 「已放行的本地地址」 block.
 *
 *   p20-login      graph `p20-login`, run `p20-login-run` parked on a `browser_login`
 *                  checkpoint on step `p20login-fetch` (siteDomain douyin.com, 中文 reason/hint).
 *
 *   p20-local      graph `p20-local`, run `p20-local-run` parked on a `local_network_access`
 *                  checkpoint (origin http://localhost:3000) on step `p20local-fetch`.
 *
 *   p20-sensitive  graph `p20-sensitive`, run `p20-sensitive-run` parked on a
 *                  `sensitive_action` checkpoint on step `p20sens-checkout`.
 *
 *   p20-trace      graph `p20-trace`, run `p20-trace-run` (succeeded) whose node
 *                  `p20tr-browser` carries 17 browser-tool `tool_start`/`tool_end` pairs plus
 *                  the three interruption checkpoints, so 步骤详情 → 执行记录 renders the
 *                  browser actions in Chinese.
 *
 * Replay safety: none of the flows fires a model call; the login flow starts a real browser
 * session through the control plane, so a browser image must exist (same prerequisite the
 * auditor recorded). The fixture seeds no provider credentials and changes none, so `clean`
 * only removes rows.
 */
import { createHash } from 'node:crypto';
import { archivedFixtureDatabase as postgres } from './archived-fixture-db.mjs';
import { mkdir, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '..');
const STORAGE_ROOT = process.env.SECONDLOOP_STORAGE_ROOT
  ? resolve(process.env.SECONDLOOP_STORAGE_ROOT)
  : join(REPO_ROOT, '.secondloop', 'storage');
const FIXTURE_STORAGE = join(STORAGE_ROOT, 'p20-fixtures');
const DATABASE_URL =
  process.env.SECONDLOOP_DATABASE_URL ?? 'pglite:.secondloop/dev/pglite';
const WORKSPACE_ID = process.env.SECONDLOOP_WORKSPACE_ID ?? 'workspace-selfhost';
const ACTOR_ID = process.env.SECONDLOOP_ACTOR_ID ?? 'local-operator';

/** The one site session every browser flow reuses. Kept identical to the flow text. */
const BROWSER_PROFILE_KEY = 'p20-douyin-test';
const BROWSER_PROFILE_ID = 'p20-douyin-test-profile';
const BROWSER_PROFILE_NAME = '测试抖音会话';

const ZERO_GATE_GRAPH = 'p20-zero-gate';
const SESSIONS_GRAPH = 'p20-sessions';
const LOGIN_GRAPH = 'p20-login';
const LOCAL_GRAPH = 'p20-local';
const SENSITIVE_GRAPH = 'p20-sensitive';
const TRACE_GRAPH = 'p20-trace';
const GRAPHS = [ZERO_GATE_GRAPH, SESSIONS_GRAPH, LOGIN_GRAPH, LOCAL_GRAPH, SENSITIVE_GRAPH, TRACE_GRAPH];

const LOGIN_RUN = 'p20-login-run';
const LOCAL_RUN = 'p20-local-run';
const SENSITIVE_RUN = 'p20-sensitive-run';
const TRACE_RUN = 'p20-trace-run';
const RUNS = [LOGIN_RUN, LOCAL_RUN, SENSITIVE_RUN, TRACE_RUN];

const BUDGET = { maxSteps: 15, maxTokens: 8192, timeoutSec: 600 };

function canonicalJson(value) {
  if (value === null) return 'null';
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError(`non-finite number ${String(value)}`);
    return JSON.stringify(value);
  }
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

/** A step backed by a skill (the browser flows need a browser-capable skill to show a session). */
function skillStep(id, label, skillId, inputs, outputs, config = {}) {
  return {
    id,
    nodeType: 'step',
    label,
    kind: 'skill',
    executionTier: 'agentic',
    skillRef: { skillId, skillVersion: '1.0.0' },
    inputs,
    outputs,
    config,
    budget: { ...BUDGET },
  };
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

/**
 * The edge id the canvas derives for a connection (`e-<source>-<target>-<slot>`).
 * Mirrors `defaultEdgeId`; duplicated for the same reason p1/p15 duplicate it — `.ux-audit`
 * is not a workspace package, so `@secondloop/core` would not resolve under a plain `node`.
 */
function edgeId(source, target, slot) {
  return `e-${source}-${target}-${slot}`;
}

function dataEdge(graphNodes, source, target, slot) {
  const sourceNode = graphNodes.find((node) => node.id === source);
  const direction = sourceNode?.nodeType === 'artifact' ? 'artifact_to_step' : 'step_to_artifact';
  return { id: edgeId(source, target, slot), source, target, slot, kind: 'data', direction };
}

/**
 * The shared douyin card graph used by zero-gate, sessions and (as a snapshot) the browser
 * runs. `browserProfileKey` is the only field the preflight/session UI reads off the config.
 */
function douyinGraph(graphId) {
  const nodes = [
    artifactNode('douyin-user-id', '抖音用户ID', 'markdown', 'single', {
      sourceInput: { value: 'https://www.douyin.com/user/example' },
    }),
    skillStep(
      'fetch-douyin-likes',
      '打开抖音用户主页抓取最近20个视频点赞数',
      'browser-agent',
      [port('user-id', '抖音用户ID', 'markdown', 'single')],
      [port('report', '视频点赞数报告', 'json', 'single')],
      {
        objective:
          '起始网址参考：https://www.douyin.com/user/ 。根据输入中的抖音用户ID拼出用户主页地址，在浏览器中打开该用户首页，按发布时间倒序取最近 20 个视频，逐个记录标题/描述、发布时间、链接和点赞数。',
        browserProfileKey: BROWSER_PROFILE_KEY,
      },
    ),
    artifactNode('likes-report', '点赞数报告（JSON）', 'json', 'single'),
    lightStep(
      'summarize-likes',
      '整理点赞数清单',
      '读取上游 JSON 报告，输出一份按发布时间从新到旧的 Markdown 点赞数清单。',
      [port('report', '视频点赞数报告', 'json', 'single')],
      [port('summary', '点赞数清单', 'markdown', 'single')],
    ),
    artifactNode('likes-summary', '最近20个视频点赞数清单', 'markdown', 'single', {
      deliverable: true,
      requiresApproval: true,
    }),
  ];
  const edges = [
    dataEdge(nodes, 'douyin-user-id', 'fetch-douyin-likes', 'user-id'),
    dataEdge(nodes, 'fetch-douyin-likes', 'likes-report', 'report'),
    dataEdge(nodes, 'likes-report', 'summarize-likes', 'report'),
    dataEdge(nodes, 'summarize-likes', 'likes-summary', 'summary'),
  ];
  return { graphId, version: 1, blackboardSchemaVersion: 1, nodes, edges };
}

const DOUYIN_POSITIONS = {
  'douyin-user-id': { x: -48, y: -64 },
  'fetch-douyin-likes': { x: 322, y: 0 },
  'likes-report': { x: 638, y: 0 },
  'summarize-likes': { x: 962, y: 0 },
  'likes-summary': { x: 1264, y: -32 },
};

/** A one-step browser graph whose step id and label the checkpoint/step drawer target. */
function browserRunGraph(graphId, stepId, stepLabel, targetUrl, withProfileKey) {
  const nodes = [
    artifactNode(`${stepId}-target`, '任务对象', 'markdown', 'single', {
      sourceInput: { value: targetUrl },
    }),
    skillStep(
      stepId,
      stepLabel,
      'browser-agent',
      [port('target', '任务对象', 'markdown', 'single')],
      [port('report', '抓取结果', 'json', 'single')],
      {
        objective: `打开 ${targetUrl} 并按任务说明抓取网页内容`,
        ...(withProfileKey ? { browserProfileKey: BROWSER_PROFILE_KEY } : {}),
      },
    ),
    artifactNode(`${stepId}-report`, '抓取结果', 'json', 'single'),
  ];
  const edges = [
    dataEdge(nodes, `${stepId}-target`, stepId, 'target'),
    dataEdge(nodes, stepId, `${stepId}-report`, 'report'),
  ];
  return { graphId, version: 1, blackboardSchemaVersion: 1, nodes, edges };
}

function browserRunPositions(stepId) {
  return {
    [`${stepId}-target`]: { x: 0, y: 0 },
    [stepId]: { x: 360, y: 0 },
    [`${stepId}-report`]: { x: 700, y: 0 },
  };
}

const GRAPH_NAMES = {
  [ZERO_GATE_GRAPH]: '给定一个抖音用户id，打开浏览器进入这个用户的首页抓取最近20个视频点赞数',
  [SESSIONS_GRAPH]: 'P20 验收 · 网站会话',
  [LOGIN_GRAPH]: 'P20 验收 · 运行中人工登录',
  [LOCAL_GRAPH]: 'P20 验收 · 本地地址授权',
  [SENSITIVE_GRAPH]: 'P20 验收 · 高危操作确认',
  [TRACE_GRAPH]: 'P20 验收 · 执行记录',
};

function graphFor(graphId) {
  switch (graphId) {
    case ZERO_GATE_GRAPH:
    case SESSIONS_GRAPH:
      return douyinGraph(graphId);
    case LOGIN_GRAPH:
      return browserRunGraph(
        LOGIN_GRAPH,
        'p20login-fetch',
        '打开抖音用户主页抓取最近20个视频点赞数',
        'https://www.douyin.com/user/example',
        true,
      );
    case LOCAL_GRAPH:
      return browserRunGraph(
        LOCAL_GRAPH,
        'p20local-fetch',
        '检查本地首页标题与表单提交状态',
        'http://localhost:3000/',
        false,
      );
    case SENSITIVE_GRAPH:
      return browserRunGraph(
        SENSITIVE_GRAPH,
        'p20sens-checkout',
        '提交订单并完成支付',
        'https://shop.example.com/checkout',
        false,
      );
    case TRACE_GRAPH:
      return browserRunGraph(
        TRACE_GRAPH,
        'p20tr-browser',
        '打开抖音用户主页抓取最近20个视频点赞数',
        'https://www.douyin.com/user/example',
        true,
      );
    default:
      throw new Error(`unknown graph ${graphId}`);
  }
}

function positionsFor(graphId) {
  switch (graphId) {
    case ZERO_GATE_GRAPH:
    case SESSIONS_GRAPH:
      return DOUYIN_POSITIONS;
    case LOGIN_GRAPH:
      return browserRunPositions('p20login-fetch');
    case LOCAL_GRAPH:
      return browserRunPositions('p20local-fetch');
    case SENSITIVE_GRAPH:
      return browserRunPositions('p20sens-checkout');
    case TRACE_GRAPH:
      return browserRunPositions('p20tr-browser');
    default:
      throw new Error(`unknown graph ${graphId}`);
  }
}

function event(runId, seq, nodeId, kind, payload = {}, attempt = 1) {
  return { runId, seq, nodeId, attempt, kind, payload };
}

/** The browser checkpoints each run parks on. `stepLabel` rides in the payload the drawer reads. */
function checkpointEvent(runId, seq, nodeId, kind, payload) {
  return event(runId, seq, nodeId, 'checkpoint_waiting', {
    checkpointKind: kind,
    checkpointId: `${nodeId}-cp-${kind}`,
    runId,
    nodeId,
    attempt: 1,
    ...payload,
  });
}

const LOGIN_EVENTS = [
  event(LOGIN_RUN, 1, 'p20login-fetch', 'node_started', {}),
  checkpointEvent(LOGIN_RUN, 2, 'p20login-fetch', 'browser_login', {
    reason: '需要完成滑块验证后继续',
    hint: '请在窗口中完成拼图验证',
    siteDomain: 'douyin.com',
    loginUrl: 'https://www.douyin.com/',
    currentUrl: 'https://www.douyin.com/user/example',
    stepLabel: '打开抖音用户主页抓取最近20个视频点赞数',
    profileDisplayName: BROWSER_PROFILE_NAME,
    profileKey: BROWSER_PROFILE_KEY,
    waitTimeoutSec: 300,
  }),
];

const LOCAL_EVENTS = [
  event(LOCAL_RUN, 1, 'p20local-fetch', 'node_started', {}),
  checkpointEvent(LOCAL_RUN, 2, 'p20local-fetch', 'local_network_access', {
    reason: '该步骤需要访问本机地址，授权后才能继续运行。',
    origin: 'http://localhost:3000',
    host: 'localhost',
    port: 3000,
    protocol: 'http',
    siteDomain: 'localhost',
    stepLabel: '检查本地首页标题与表单提交状态',
    waitTimeoutSec: 300,
  }),
];

const SENSITIVE_EVENTS = [
  event(SENSITIVE_RUN, 1, 'p20sens-checkout', 'node_started', {}),
  checkpointEvent(SENSITIVE_RUN, 2, 'p20sens-checkout', 'sensitive_action', {
    reason: '即将点击「确认支付」，该操作可能不可撤销，请确认。',
    action: '点击「确认支付」',
    targetSite: 'shop.example.com',
    siteDomain: 'shop.example.com',
    intent: '完成订单支付',
    elementSummary: '按钮：确认支付',
    stepLabel: '提交订单并完成支付',
    waitTimeoutSec: 300,
  }),
];

/**
 * 17 browser actions, each a `tool_start` + `tool_end` pair, interleaved with the three
 * interruption checkpoints and their resolutions. `detail` is what `translateToolDetail`
 * turns into Chinese: a bare enum token like `(down)` becomes `（向下）`, and an
 * already-Chinese gateway summary passes through.
 */
const TRACE_TOOLS = [
  { name: 'browser_goto', detail: '打开 www.douyin.com/user/example' },
  { name: 'browser_scroll', detail: '(down)' },
  { name: 'browser_press_key', detail: '按下按键 Enter' },
  { name: 'browser_wait', detail: '(networkidle)' },
  { name: 'browser_extract', detail: '(table_json)' },
  { name: 'browser_switch_tab', detail: undefined },
  { name: 'browser_screenshot', detail: undefined },
  { name: 'browser_hover', detail: '悬停元素 #cta' },
  { name: 'browser_select', detail: '选择下拉选项 排序方式' },
  { name: 'browser_back', detail: '后退到上一页' },
  { name: 'browser_forward', detail: '前进到下一页' },
  { name: 'browser_snapshot', detail: '读取页面快照' },
  { name: 'browser_click', detail: '点击元素 #submit' },
  { name: 'browser_fill', detail: '填写 #search' },
  { name: 'browser_screenshot', detail: undefined },
  { name: 'browser_scroll', detail: '(down)' },
  { name: 'browser_wait', detail: '(networkidle)' },
];

function traceEvents() {
  const events = [];
  let seq = 1;
  events.push(event(TRACE_RUN, seq++, 'p20tr-browser', 'node_started', {}));

  // Positions where the three interruptions land in the timeline (0-based tool indices).
  const loginAt = 4;
  const localAt = 10;
  const sensitiveAt = 14;

  const interruption = (index) => {
    if (index === loginAt) {
      events.push(
        checkpointEvent(TRACE_RUN, seq++, 'p20tr-browser', 'browser_login', {
          reason: '需要完成滑块验证后继续',
          hint: '请在窗口中完成拼图验证',
          siteDomain: 'douyin.com',
          stepLabel: '打开抖音用户主页抓取最近20个视频点赞数',
          profileDisplayName: BROWSER_PROFILE_NAME,
          profileKey: BROWSER_PROFILE_KEY,
        }),
      );
      events.push(
        event(TRACE_RUN, seq++, 'p20tr-browser', 'checkpoint_resolved', {
          checkpointId: 'p20tr-browser-cp-browser_login',
          checkpointKind: 'browser_login',
          decision: 'completed',
        }),
      );
    }
    if (index === localAt) {
      events.push(
        checkpointEvent(TRACE_RUN, seq++, 'p20tr-browser', 'local_network_access', {
          reason: '该步骤需要访问本机地址，授权后才能继续。',
          origin: 'http://localhost:3000',
          host: 'localhost',
          port: 3000,
          protocol: 'http',
          siteDomain: 'localhost',
          stepLabel: '打开抖音用户主页抓取最近20个视频点赞数',
        }),
      );
      events.push(
        event(TRACE_RUN, seq++, 'p20tr-browser', 'checkpoint_resolved', {
          checkpointId: 'p20tr-browser-cp-local_network_access',
          checkpointKind: 'local_network_access',
          decision: 'allow_once',
        }),
      );
    }
    if (index === sensitiveAt) {
      events.push(
        checkpointEvent(TRACE_RUN, seq++, 'p20tr-browser', 'sensitive_action', {
          reason: '即将点击「确认支付」，该操作可能不可撤销，请确认。',
          action: '点击「确认支付」',
          targetSite: 'shop.example.com',
          siteDomain: 'shop.example.com',
          intent: '完成订单支付',
          elementSummary: '按钮：确认支付',
          stepLabel: '打开抖音用户主页抓取最近20个视频点赞数',
        }),
      );
      events.push(
        event(TRACE_RUN, seq++, 'p20tr-browser', 'checkpoint_resolved', {
          checkpointId: 'p20tr-browser-cp-sensitive_action',
          checkpointKind: 'sensitive_action',
          decision: 'approve',
        }),
      );
    }
  };

  TRACE_TOOLS.forEach((tool, index) => {
    interruption(index);
    const toolCallId = `p20tr-tool-${String(index + 1)}`;
    events.push(
      event(TRACE_RUN, seq++, 'p20tr-browser', 'tool_start', {
        toolName: tool.name,
        toolCallId,
        ...(tool.detail === undefined ? {} : { detail: tool.detail }),
      }),
    );
    events.push(
      event(TRACE_RUN, seq++, 'p20tr-browser', 'tool_end', {
        toolName: tool.name,
        toolCallId,
        status: 'succeeded',
      }),
    );
  });

  return events;
}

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
      and (id in ${sql(RUNS)} or graph_id in ${sql(GRAPHS)})
  `;
  return [...new Set([...RUNS, ...rows.map((row) => row.id)])];
}

async function deleteFixtureRows(sql) {
  const runIds = await fixtureRunIds(sql);
  for (const runId of runIds) {
    await sql`delete from approvals where run_id = ${runId}`;
    await sql`delete from canvas_events where run_id = ${runId}`;
    await sql`delete from sandbox_results where run_id = ${runId}`;
    await sql`delete from node_executions where run_id = ${runId}`;
    await sql`delete from active_jobs where run_id = ${runId}`;
    await sql`delete from artifacts where run_id = ${runId}`;
    await sql`delete from browser_sessions where run_id = ${runId}`;
    await sql`delete from runs where id = ${runId}`;
  }
  for (const graphId of GRAPHS) {
    await sql`delete from workbench_undo where workspace_id = ${WORKSPACE_ID} and graph_id = ${graphId}`;
    await sql`delete from workbench_drafts where workspace_id = ${WORKSPACE_ID} and graph_id = ${graphId}`;
    await sql`delete from workflows where workspace_id = ${WORKSPACE_ID} and graph_id = ${graphId}`;
  }
  await sql`
    delete from browser_profiles
    where workspace_id = ${WORKSPACE_ID}
      and owner_actor_id = ${ACTOR_ID}
      and profile_key = ${BROWSER_PROFILE_KEY}
  `;
  await rm(FIXTURE_STORAGE, { recursive: true, force: true });
}

async function seedBrowserProfile(sql) {
  await sql`
    insert into browser_profiles
      (id, workspace_id, owner_actor_id, profile_key, display_name, start_url,
       allowed_domains, status, state_version, last_verified_at, expires_at, created_at, updated_at)
    values
      (${BROWSER_PROFILE_ID}, ${WORKSPACE_ID}, ${ACTOR_ID}, ${BROWSER_PROFILE_KEY},
       ${BROWSER_PROFILE_NAME}, ${'https://www.douyin.com/'},
       ${sql.json(['douyin.com', '*.douyin.com'])},
       ${'pending_login'}, 1, ${new Date('2026-12-01T08:00:00.000Z')},
       ${new Date('2027-01-01T08:00:00.000Z')}, now(), now())
    on conflict (workspace_id, owner_actor_id, profile_key) do update set
      display_name = excluded.display_name,
      start_url = excluded.start_url,
      allowed_domains = excluded.allowed_domains,
      status = excluded.status,
      last_verified_at = excluded.last_verified_at,
      expires_at = excluded.expires_at,
      updated_at = now()
  `;
}

async function writeStorage() {
  // No binary bodies are referenced by the p20 flows; create the namespace so `clean`'s rm
  // is meaningful and points at a real directory rather than a stray path.
  await mkdir(FIXTURE_STORAGE, { recursive: true });
}

async function insertWorkflow(sql, graph, name, positions, revision, updatedAt) {
  const blackboard = emptyBlackboard();
  await sql`
    insert into workflows (workspace_id, graph_id, name, created_at, updated_at)
    values (${WORKSPACE_ID}, ${graph.graphId}, ${name}, now(), ${updatedAt})
  `;
  await sql`
    insert into workbench_drafts
      (workspace_id, graph_id, graph, blackboard, positions, revision, undo_seq, updated_at)
    values
      (${WORKSPACE_ID}, ${graph.graphId}, ${sql.json(graph)},
       ${sql.json(blackboard)}, ${sql.json(positions)},
       ${revision}, 0, now())
  `;
  // The baseline undo row the draft's `undo_seq = 0` pointer names, so 撤销 behaves like a
  // server-created draft (same row `createWorkbenchStore.save` writes).
  await sql`
    insert into workbench_undo
      (workspace_id, graph_id, seq, graph, blackboard, positions, revision, label, created_at)
    values
      (${WORKSPACE_ID}, ${graph.graphId}, 0, ${sql.json(graph)},
       ${sql.json(blackboard)}, ${sql.json(positions)}, ${revision}, 'create', now())
  `;
}

async function insertRun(sql, runId, graph, createdAt, status, graphVersion) {
  const blackboard = emptyBlackboard();
  await sql`
    insert into runs
      (id, workspace_id, graph_id, graph_version, graph_snapshot, blackboard_snapshot,
       start_node_ids, base_run_id, status, created_at, updated_at)
    values
      (${runId}, ${WORKSPACE_ID}, ${graph.graphId}, ${graphVersion},
       ${sql.json(graph)}, ${sql.json(blackboard)},
       null, null, ${status}, ${createdAt}, ${createdAt})
  `;
}

async function insertEvents(sql, items, baseTs) {
  for (const item of items) {
    await sql`
      insert into canvas_events (run_id, seq, node_id, attempt, ts, kind, payload)
      values
        (${item.runId}, ${item.seq}, ${item.nodeId}, ${item.attempt},
         ${BigInt(baseTs + item.seq * 1000)}, ${item.kind}, ${sql.json(item.payload)})
    `;
  }
}

async function insertExecution(sql, runId, nodeId, state, attempt) {
  await sql`
    insert into node_executions (run_id, node_id, state, attempt, patch, updated_at)
    values (${runId}, ${nodeId}, ${state}, ${attempt}, ${sql.json({})}, now())
  `;
}

export async function seed(sql) {
  await ensureWorkspace(sql);
  await deleteFixtureRows(sql);
  await seedBrowserProfile(sql);
  await writeStorage();

  const now = Date.now();
  // Distinct creation timestamps so history reads stay deterministic.
  const zeroAt = new Date(now - 6 * 60 * 1000);
  const sessionsAt = new Date(now - 5 * 60 * 1000);
  const loginAt = new Date(now - 4 * 60 * 1000);
  const localAt = new Date(now - 3 * 60 * 1000);
  const sensitiveAt = new Date(now - 2 * 60 * 1000);
  const traceAt = new Date(now - 1 * 60 * 1000);

  // Draft-only graphs: zero-gate and sessions.
  await insertWorkflow(
    sql,
    graphFor(ZERO_GATE_GRAPH),
    GRAPH_NAMES[ZERO_GATE_GRAPH],
    positionsFor(ZERO_GATE_GRAPH),
    1,
    zeroAt,
  );
  await insertWorkflow(
    sql,
    graphFor(SESSIONS_GRAPH),
    GRAPH_NAMES[SESSIONS_GRAPH],
    positionsFor(SESSIONS_GRAPH),
    1,
    sessionsAt,
  );

  // Browser checkpoint runs.
  const loginGraph = graphFor(LOGIN_GRAPH);
  await insertWorkflow(sql, loginGraph, GRAPH_NAMES[LOGIN_GRAPH], positionsFor(LOGIN_GRAPH), 1, loginAt);
  await insertRun(sql, LOGIN_RUN, loginGraph, loginAt, 'waiting_approval', 1);
  await insertEvents(sql, LOGIN_EVENTS, loginAt.getTime());

  const localGraph = graphFor(LOCAL_GRAPH);
  await insertWorkflow(sql, localGraph, GRAPH_NAMES[LOCAL_GRAPH], positionsFor(LOCAL_GRAPH), 1, localAt);
  await insertRun(sql, LOCAL_RUN, localGraph, localAt, 'waiting_approval', 1);
  await insertEvents(sql, LOCAL_EVENTS, localAt.getTime());

  const sensitiveGraph = graphFor(SENSITIVE_GRAPH);
  await insertWorkflow(
    sql,
    sensitiveGraph,
    GRAPH_NAMES[SENSITIVE_GRAPH],
    positionsFor(SENSITIVE_GRAPH),
    1,
    sensitiveAt,
  );
  await insertRun(sql, SENSITIVE_RUN, sensitiveGraph, sensitiveAt, 'waiting_approval', 1);
  await insertEvents(sql, SENSITIVE_EVENTS, sensitiveAt.getTime());

  // Execution-log run.
  const traceGraph = graphFor(TRACE_GRAPH);
  await insertWorkflow(sql, traceGraph, GRAPH_NAMES[TRACE_GRAPH], positionsFor(TRACE_GRAPH), 1, traceAt);
  await insertRun(sql, TRACE_RUN, traceGraph, traceAt, 'succeeded', 1);
  await insertEvents(sql, traceEvents(), traceAt.getTime());
  await insertExecution(sql, TRACE_RUN, 'p20tr-browser', 'succeeded', 1);

  return { graphs: GRAPHS, runs: RUNS };
}

/** Which flow reads which seeded rows — the seed/clean contract, mirrored in the README. */
export const cases = {
  'p20-browser-zero-gate': {
    graphId: ZERO_GATE_GRAPH,
    runId: null,
    flow: '.ux-audit/flows/p20-browser-zero-gate.json',
    note: 'draft + p20-douyin-test 会话 → 仅「建议检查（不阻断）」',
  },
  'p20-browser-sessions': {
    graphId: SESSIONS_GRAPH,
    runId: null,
    flow: '.ux-audit/flows/p20-browser-sessions.json',
    note: 'draft + p20-douyin-test 会话 → 设置页网站会话',
  },
  'p20-browser-login-drawer': {
    graphId: LOGIN_GRAPH,
    runId: LOGIN_RUN,
    checkpoint: 'browser_login',
    flow: '.ux-audit/flows/p20-browser-login-drawer.json',
    note: 'browser_login 断点 → Live View 登录抽屉',
  },
  'p20-browser-local-access-dialog': {
    graphId: LOCAL_GRAPH,
    runId: LOCAL_RUN,
    checkpoint: 'local_network_access',
    flow: '.ux-audit/flows/p20-browser-local-access-dialog.json',
    note: 'local_network_access 断点 → 本地地址授权弹窗',
  },
  'p20-browser-sensitive-action-dialog': {
    graphId: SENSITIVE_GRAPH,
    runId: SENSITIVE_RUN,
    checkpoint: 'sensitive_action',
    flow: '.ux-audit/flows/p20-browser-sensitive-action-dialog.json',
    note: 'sensitive_action 断点 → 高危操作确认弹窗',
  },
  'p20-browser-execution-log': {
    graphId: TRACE_GRAPH,
    runId: TRACE_RUN,
    flow: '.ux-audit/flows/p20-browser-execution-log.json',
    note: '17 个工具事件 + 3 类中断 → 全中文执行记录',
  },
};

function printSeedSummary({ graphs, runs }) {
  const base = 'http://127.0.0.1:5174';
  console.log('p20 fixtures seeded');
  console.log(`  database: ${DATABASE_URL}`);
  console.log(`  workspace: ${WORKSPACE_ID}`);
  console.log(`  actor:     ${ACTOR_ID}`);
  console.log(`  storage:   ${FIXTURE_STORAGE}`);
  console.log('');
  console.log('Scenarios:');
  for (const graphId of graphs) {
    console.log(`  ${graphId.padEnd(16)} ${base}/?graph=${graphId}`);
  }
  console.log('');
  console.log('Fixed runs / session:');
  console.log('  p20-login-run      waiting_approval · browser_login (douyin.com)');
  console.log('  p20-local-run      waiting_approval · local_network_access (http://localhost:3000)');
  console.log('  p20-sensitive-run  waiting_approval · sensitive_action (shop.example.com)');
  console.log('  p20-trace-run      succeeded · 17 tool pairs + 3 interruptions on p20tr-browser');
  console.log(`  browser session    ${BROWSER_PROFILE_KEY} / ${BROWSER_PROFILE_NAME} (pending_login)`);
  console.log('');
  console.log('Prerequisites:');
  console.log('  1. Start the stack: pixi run dev-local  (open http://127.0.0.1:5174)');
  console.log('  2. Agent / fast-text credentials must already be configured (zero-gate preflight');
  console.log('     reads readiness only; this fixture never touches provider_credentials).');
  console.log('  3. The login flow starts a real browser session, so a built selfhost browser image');
  console.log('     must be available.');
  console.log('');
  console.log('Cleanup:');
  console.log('  node .ux-audit/p20-fixtures.mjs clean');
}

export async function seedCommand(sql) {
  return seed(sql);
}

export async function clean(sql) {
  await deleteFixtureRows(sql);
  console.log('p20 fixtures cleaned');
  console.log(`  database: ${DATABASE_URL}`);
  console.log(`  workspace: ${WORKSPACE_ID}`);
  console.log(`  actor:     ${ACTOR_ID}`);
  console.log(`  storage:   ${FIXTURE_STORAGE} (removed)`);
  console.log('  removed:   p20-* graphs/drafts/undo, four runs (+events/executions), p20-douyin-test session');
}

function usage() {
  console.log(`Usage: node .ux-audit/p20-fixtures.mjs <command>

Commands:
  seed        Create the six p20-* scenarios: two draft-only graphs (zero-gate, sessions),
              four runs parked on browser checkpoints / carrying the execution log, and the
              shared ${BROWSER_PROFILE_KEY} / ${BROWSER_PROFILE_NAME} browser session.
  clean       Remove every p20 fixture row (and any browser_sessions the login flow opened)
              and the p20-fixtures storage namespace.
  --help      Show this help.

Archived seeder: postgres-js was removed in Stage B0; zero-Docker DB is embedded PGlite at .secondloop/dev/pglite (pixi run dev-local). This script fails fast; see .ux-audit/README.md.`);
}

const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  const command = process.argv[2];
  if (command === '--help' || command === 'help' || command === undefined) {
    usage();
    process.exit(command === undefined ? 1 : 0);
  }
  if (command !== 'seed' && command !== 'clean') {
    console.error(`unknown command: ${command}`);
    usage();
    process.exit(1);
  }

  const sql = postgres(DATABASE_URL, { max: 1, onnotice: () => {} });
  try {
    if (command === 'seed') {
      const result = await seed(sql);
      printSeedSummary(result);
    } else {
      await clean(sql);
    }
  } catch (error) {
    console.error('p20 fixtures failed:', error instanceof Error ? error.message : error);
    process.exitCode = 1;
  } finally {
    await sql.end({ timeout: 5 }).catch(() => {});
  }
}
