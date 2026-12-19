#!/usr/bin/env node
/**
 * Seed and remove the fixed Issue #23 Live Watch / 2A stall / full-action execution-log
 * acceptance scenarios.
 *
 * The `.ux-audit/flows/p23-*.json` flows need deterministic graphs, runs and event logs so
 * the UX auditor can exercise — in a real browser, light and dark themes, 1280/1440 — every
 * new operator-visible state without starting a real browser or a real model run:
 *
 *   p23-live      graph `p23-live`, run `p23-live-run` (running, browser step)
 *                 `browser_session_started` gives the step a live session + a long current URL,
 *                 and a running Chinese tool action feeds the card/drawer entry and the
 *                 read-only Live Watch top bar.
 *
 *   p23-takeover  graph `p23-takeover`, run `p23-takeover-run` (running)
 *                 parked on an `operator_takeover` checkpoint, so the step card's
 *                 「打开接管画面」 opens the interactive Live Watch (人工接管中 + hint input +
 *                 「交回 AI 继续」/「停止运行」) without needing a live gateway.
 *
 *   p23-stalled   graph `p23-stalled`, run `p23-stalled-run` (running)
 *                 parked on a `checkpoint_waiting(kind=stalled)` with Chinese stallReason,
 *                 recentActions, browserSessionId, currentUrl and deadlineAtMs. The shell
 *                 auto-opens the 2A decision window (原因 / 最近动作 / 三个选择 / deadline).
 *
 *   p23-timeout   graph `p23-timeout`, run `p23-timeout-run` (failed)
 *                 the stalled checkpoint was answered by the unattended `stalled_timeout`,
 *                 leaving a `checkpoint_resolved` + `node_failed` trail with the Chinese timeout
 *                 error so 「执行记录」 shows 疑似卡住 → 人工处理已完成 → 执行失败.
 *
 *   p23-log       graph `p23-log`, run `p23-log-run` (succeeded)
 *                 browser + sandbox-local tool pairs (browser_goto/browser_snapshot,
 *                 read_file/write_file/copy_file/check_control), a failed copy_file, all four
 *                 `assistant_delta` phases, and a usage report on `artifact_ready`.
 *
 *   p23-fail      graph `p23-fail`, run `p23-fail-run` (failed)
 *                 the same Chinese action trail ending in `node_failed` with a full usage
 *                 report and an upstream 500 error that `describeRunError` renders in Chinese,
 *                 so the failure is visible on the card, in 「执行记录」 and in the run-data
 *                 panel's total duration.
 *
 *   p23-budget    graph `p23-budget`, run `p23-budget-run` (running)
 *                 P1-1 cumulative-token soft limit: `budget_soft_exceeded` (1,500,000 /
 *                 1,500,000, hard 2,250,000) followed by the associated
 *                 `checkpoint_waiting(kind=stalled)` naming the soft limit and asking
 *                 continue / takeover / stop, so 「执行记录」 and the 2A decision window both
 *                 show the Chinese budget prompt.
 *
 *   p23-resumed   graph `p23-resumed`, run `p23-resumed-run` (succeeded)
 *                 P2-6 normal hand-back: an `operator_takeover` checkpoint resolved with
 *                 `decision=resumed`, then a successful `tool_end(ok=true)` and
 *                 `artifact_ready`, so 「执行记录」 shows 人工接管中 → 人工处理已完成 and
 *                 normal completed actions (no failure/red entry).
 *
 * Isolation: every row uses a fixed `p23-*` graph/run id and the `p23-fixtures` storage
 * namespace. The fixture never selects or edits `douyin-test`, `xhs-card-pipeline` or any
 * other workflow, never touches real provider credentials (no model/browser call is made),
 * and never starts a real browser. `seed` deletes its own previous rows first, so repeating
 * it is idempotent; `clean` removes every fixture row and the storage namespace.
 *
 *   node .ux-audit/p23-fixtures.mjs seed
 *   node .ux-audit/p23-fixtures.mjs clean
 *   node .ux-audit/p23-fixtures.mjs --help
 *
 * Default database: postgres://secondloop:secondloop@127.0.0.1:55432/secondloop
 */
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '..');
const STORAGE_ROOT = process.env.SECONDLOOP_STORAGE_ROOT
  ? resolve(process.env.SECONDLOOP_STORAGE_ROOT)
  : join(REPO_ROOT, '.secondloop', 'storage');
const FIXTURE_STORAGE = join(STORAGE_ROOT, 'p23-fixtures');
const DATABASE_URL =
  process.env.DATABASE_URL ?? 'postgres://secondloop:secondloop@127.0.0.1:55432/secondloop';
const WORKSPACE_ID = process.env.SECONDLOOP_WORKSPACE_ID ?? 'workspace-selfhost';

const requireFromServer = createRequire(join(REPO_ROOT, 'apps/selfhost-server/package.json'));
const postgres = requireFromServer('postgres').default;

const LIVE_GRAPH = 'p23-live';
const TAKEOVER_GRAPH = 'p23-takeover';
const STALLED_GRAPH = 'p23-stalled';
const TIMEOUT_GRAPH = 'p23-timeout';
const LOG_GRAPH = 'p23-log';
const FAIL_GRAPH = 'p23-fail';
const BUDGET_GRAPH = 'p23-budget';
const RESUMED_GRAPH = 'p23-resumed';
const GRAPHS = [
  LIVE_GRAPH,
  TAKEOVER_GRAPH,
  STALLED_GRAPH,
  TIMEOUT_GRAPH,
  LOG_GRAPH,
  FAIL_GRAPH,
  BUDGET_GRAPH,
  RESUMED_GRAPH,
];

const LIVE_RUN = 'p23-live-run';
const TAKEOVER_RUN = 'p23-takeover-run';
const STALLED_RUN = 'p23-stalled-run';
const TIMEOUT_RUN = 'p23-timeout-run';
const LOG_RUN = 'p23-log-run';
const FAIL_RUN = 'p23-fail-run';
const BUDGET_RUN = 'p23-budget-run';
const RESUMED_RUN = 'p23-resumed-run';
const RUNS = [
  LIVE_RUN,
  TAKEOVER_RUN,
  STALLED_RUN,
  TIMEOUT_RUN,
  LOG_RUN,
  FAIL_RUN,
  BUDGET_RUN,
  RESUMED_RUN,
];

const BUDGET = { maxSteps: 15, maxTokens: 8192, timeoutSec: 600 };

/** The long URL is intentionally wider than the Live Watch top bar. */
const LONG_LIVE_URL =
  'https://www.douyin.com/user/p23-example-user?from_tab_name=main&modal_id=7341122334455667788&enter_from=web_code_link&utm_source=secondloop_ux_audit&utm_medium=fixture&utm_campaign=live_watch_top_bar_overflow_guard';
const LIVE_ACTION = '打开抖音用户主页并定位最近作品列表';
const TAKEOVER_ACTION = '打开小红书创作者中心作品列表';
const TAKEOVER_URL = 'https://creator.xiaohongshu.com/creator/notes';
const STALL_REASON = '连续 6 次操作后页面没有实质变化，可能被登录弹窗挡住了。';
const STALL_ACTIONS = ['向下滚动页面 3 次', '点击「我知道了」', '等待页面加载'];
const TIMEOUT_ERROR = '疑似卡死且等待人工确认超时（10 分钟），已自动停止并已释放资源';
const FAIL_ERROR = 'llm upstream responded 500: stub upstream failure';
const BUDGET_STALL_REASON =
  '本步骤累计用量已达保护软上限（1,500,000 / 1,500,000 tokens），请确认是否继续、人工接管或停止';
const BUDGET_RECENT_ACTION =
  '累计使用 1,500,000 tokens（软上限 1,500,000，硬停止 2,250,000）';
const BRIEF_TEXT = 'P23 验收输入：抖音用户 example 的主页链接\n';
const LOG_OUT_TEXT = 'P23 执行记录产出：最近 20 条视频点赞清单\n';

const GRAPH_NAMES = {
  [LIVE_GRAPH]: 'P23 验收 · 实时观看入口',
  [TAKEOVER_GRAPH]: 'P23 验收 · 人工接管状态',
  [STALLED_GRAPH]: 'P23 验收 · 卡住决策窗口',
  [TIMEOUT_GRAPH]: 'P23 验收 · 卡住超时留痕',
  [LOG_GRAPH]: 'P23 验收 · 全动作执行记录',
  [FAIL_GRAPH]: 'P23 验收 · 失败留痕自证',
  [BUDGET_GRAPH]: 'P23 验收 · 累计用量软上限',
  [RESUMED_GRAPH]: 'P23 验收 · 正常交回继续',
};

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

function edgeId(source, target, slot) {
  return `e-${source}-${target}-${slot}`;
}

function dataEdge(graphNodes, source, target, slot) {
  const sourceNode = graphNodes.find((node) => node.id === source);
  const direction = sourceNode?.nodeType === 'artifact' ? 'artifact_to_step' : 'step_to_artifact';
  return { id: edgeId(source, target, slot), source, target, slot, kind: 'data', direction };
}

/**
 * One browser-capable step graph:
 *   <prefix>-brief (markdown entry) → <prefix>-step (skill) → <prefix>-out (artifact)
 */
function browserFlowGraph(graphId, prefix, stepLabel, sourceUrl, outLabel = '抓取结果', outType = 'json') {
  const briefId = `${prefix}-brief`;
  const stepId = `${prefix}-step`;
  const outId = `${prefix}-out`;
  const nodes = [
    artifactNode(briefId, '任务对象（抖音主页）', 'markdown', 'single', {
      sourceInput: { value: sourceUrl },
    }),
    skillStep(
      stepId,
      stepLabel,
      'web-researcher',
      [port('target', '任务对象', 'markdown', 'single')],
      [port('report', outLabel, outType, 'single')],
      { targetUrl: sourceUrl },
    ),
    artifactNode(outId, outLabel, outType, 'single'),
  ];
  const edges = [
    dataEdge(nodes, briefId, stepId, 'target'),
    dataEdge(nodes, stepId, outId, 'report'),
  ];
  return {
    graph: { graphId, version: 1, blackboardSchemaVersion: 1, nodes, edges },
    ids: { briefId, stepId, outId },
    positions: {
      [briefId]: { x: 0, y: 0 },
      [stepId]: { x: 360, y: 0 },
      [outId]: { x: 720, y: 0 },
    },
  };
}

function graphSpec(graphId) {
  switch (graphId) {
    case LIVE_GRAPH:
      return browserFlowGraph(
        LIVE_GRAPH,
        'p23live',
        '打开抖音用户主页抓取最近20个视频点赞数',
        LONG_LIVE_URL,
      );
    case TAKEOVER_GRAPH:
      return browserFlowGraph(
        TAKEOVER_GRAPH,
        'p23take',
        '打开小红书创作者中心进入作品列表',
        TAKEOVER_URL,
      );
    case STALLED_GRAPH:
      return browserFlowGraph(
        STALLED_GRAPH,
        'p23st',
        '打开抖音用户主页抓取最近20个视频点赞数',
        'https://www.douyin.com/user/example',
      );
    case TIMEOUT_GRAPH:
      return browserFlowGraph(
        TIMEOUT_GRAPH,
        'p23to',
        '打开抖音用户主页抓取最近20个视频点赞数',
        'https://www.douyin.com/user/example',
      );
    case LOG_GRAPH:
      return browserFlowGraph(
        LOG_GRAPH,
        'p23log',
        '打开网页读取输入并整理产出',
        'https://www.douyin.com/user/example',
        '执行记录产出',
        'markdown',
      );
    case FAIL_GRAPH:
      return browserFlowGraph(
        FAIL_GRAPH,
        'p23f',
        '打开抖音主页并提取点赞清单',
        'https://www.douyin.com/user/example',
        '点赞清单',
        'markdown',
      );
    case BUDGET_GRAPH:
      return browserFlowGraph(
        BUDGET_GRAPH,
        'p23bg',
        '读取抖音主页并生成点赞清单',
        'https://www.douyin.com/user/example',
        '点赞清单',
        'markdown',
      );
    case RESUMED_GRAPH:
      return browserFlowGraph(
        RESUMED_GRAPH,
        'p23rs',
        '人工接管后继续抓取点赞清单',
        'https://www.douyin.com/user/example',
        '点赞清单',
        'markdown',
      );
    default:
      throw new Error(`unknown graph ${graphId}`);
  }
}

function event(runId, seq, nodeId, kind, payload = {}, attempt = 1) {
  return { runId, seq, nodeId, attempt, kind, payload };
}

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

function liveEvents(ids) {
  return [
    event(LIVE_RUN, 1, ids.briefId, 'artifact_ready', {}),
    event(LIVE_RUN, 2, ids.stepId, 'node_started', {}),
    event(LIVE_RUN, 3, ids.stepId, 'browser_session_started', {
      browserSessionId: 'p23-live-session',
      currentUrl: LONG_LIVE_URL,
    }),
    event(LIVE_RUN, 4, ids.stepId, 'tool_start', {
      toolName: 'browser_goto',
      toolCallId: 'p23-live-tool-1',
      detail: LIVE_ACTION,
    }),
  ];
}

function takeoverEvents(ids, deadlineAtMs) {
  return [
    event(TAKEOVER_RUN, 1, ids.briefId, 'artifact_ready', {}),
    event(TAKEOVER_RUN, 2, ids.stepId, 'node_started', {}),
    event(TAKEOVER_RUN, 3, ids.stepId, 'browser_session_started', {
      browserSessionId: 'p23-takeover-session',
      currentUrl: TAKEOVER_URL,
    }),
    event(TAKEOVER_RUN, 4, ids.stepId, 'tool_start', {
      toolName: 'browser_goto',
      toolCallId: 'p23-takeover-tool-1',
      detail: TAKEOVER_ACTION,
    }),
    checkpointEvent(TAKEOVER_RUN, 5, ids.stepId, 'operator_takeover', {
      checkpointId: `${ids.stepId}-cp-operator-takeover`,
      stallReason: '你已暂停自动操作并接管浏览器，正在手动检查作品列表。',
      recentActions: [TAKEOVER_ACTION, '等待人工接管'],
      browserSessionId: 'p23-takeover-session',
      currentUrl: TAKEOVER_URL,
      stepLabel: '打开小红书创作者中心进入作品列表',
      deadlineAtMs,
    }),
  ];
}

function stalledEvents(ids, deadlineAtMs) {
  return [
    event(STALLED_RUN, 1, ids.briefId, 'artifact_ready', {}),
    event(STALLED_RUN, 2, ids.stepId, 'node_started', {}),
    event(STALLED_RUN, 3, ids.stepId, 'browser_session_started', {
      browserSessionId: 'p23-stalled-session',
      currentUrl: 'https://www.douyin.com/user/example',
    }),
    event(STALLED_RUN, 4, ids.stepId, 'tool_start', {
      toolName: 'browser_scroll',
      toolCallId: 'p23-stalled-tool-1',
      detail: '向下滚动页面 3 次',
    }),
    event(STALLED_RUN, 5, ids.stepId, 'tool_end', {
      toolName: 'browser_scroll',
      toolCallId: 'p23-stalled-tool-1',
      status: 'succeeded',
      ok: true,
    }),
    checkpointEvent(STALLED_RUN, 6, ids.stepId, 'stalled', {
      checkpointId: `${ids.stepId}-cp-stalled`,
      stallReason: STALL_REASON,
      recentActions: STALL_ACTIONS,
      browserSessionId: 'p23-stalled-session',
      currentUrl: 'https://www.douyin.com/user/example',
      stepLabel: '打开抖音用户主页抓取最近20个视频点赞数',
      deadlineAtMs,
    }),
  ];
}

function timeoutEvents(ids, deadlineAtMs) {
  return [
    event(TIMEOUT_RUN, 1, ids.briefId, 'artifact_ready', {}),
    event(TIMEOUT_RUN, 2, ids.stepId, 'node_started', {}),
    event(TIMEOUT_RUN, 3, ids.stepId, 'browser_session_started', {
      browserSessionId: 'p23-timeout-session',
      currentUrl: 'https://www.douyin.com/user/example',
    }),
    event(TIMEOUT_RUN, 4, ids.stepId, 'tool_start', {
      toolName: 'browser_scroll',
      toolCallId: 'p23-timeout-tool-1',
      detail: '向下滚动页面 3 次',
    }),
    checkpointEvent(TIMEOUT_RUN, 5, ids.stepId, 'stalled', {
      checkpointId: `${ids.stepId}-cp-stalled`,
      stallReason: STALL_REASON,
      recentActions: STALL_ACTIONS,
      browserSessionId: 'p23-timeout-session',
      currentUrl: 'https://www.douyin.com/user/example',
      stepLabel: '打开抖音用户主页抓取最近20个视频点赞数',
      deadlineAtMs,
    }),
    event(TIMEOUT_RUN, 6, ids.stepId, 'checkpoint_resolved', {
      checkpointId: `${ids.stepId}-cp-stalled`,
      checkpointKind: 'stalled',
      decision: 'stalled_timeout',
      nodeId: ids.stepId,
      attempt: 1,
    }),
    event(TIMEOUT_RUN, 7, ids.stepId, 'node_failed', { error: TIMEOUT_ERROR }),
  ];
}

function logEvents(ids) {
  const step = ids.stepId;
  return [
    event(LOG_RUN, 1, ids.briefId, 'artifact_ready', {}),
    event(LOG_RUN, 2, step, 'node_started', {}),
    event(LOG_RUN, 3, step, 'browser_session_started', {
      browserSessionId: 'p23-log-session',
      currentUrl: 'https://www.douyin.com/user/example',
    }),
    event(LOG_RUN, 4, step, 'assistant_delta', {
      phase: 'analyzing',
      detail: '先确认页面已加载',
    }),
    event(LOG_RUN, 5, step, 'tool_start', {
      toolName: 'browser_goto',
      toolCallId: 'p23log-t-goto',
      detail: '打开 www.douyin.com/user/example',
    }),
    event(LOG_RUN, 6, step, 'tool_end', {
      toolName: 'browser_goto',
      toolCallId: 'p23log-t-goto',
      status: 'succeeded',
      ok: true,
    }),
    event(LOG_RUN, 7, step, 'assistant_delta', {
      phase: 'generating',
      detail: '整理下一步要读取的输入',
    }),
    event(LOG_RUN, 8, step, 'tool_start', {
      toolName: 'read_file',
      toolCallId: 'p23log-t-read',
      path: 'input/brief.json',
    }),
    event(LOG_RUN, 9, step, 'tool_end', {
      toolName: 'read_file',
      toolCallId: 'p23log-t-read',
      ok: true,
    }),
    event(LOG_RUN, 10, step, 'tool_start', {
      toolName: 'write_file',
      toolCallId: 'p23log-t-write',
      path: 'output/draft.md',
    }),
    event(LOG_RUN, 11, step, 'tool_end', {
      toolName: 'write_file',
      toolCallId: 'p23log-t-write',
      ok: true,
    }),
    event(LOG_RUN, 12, step, 'tool_start', {
      toolName: 'copy_file',
      toolCallId: 'p23log-t-copy',
      path: 'output/cover.png',
    }),
    event(LOG_RUN, 13, step, 'tool_end', {
      toolName: 'copy_file',
      toolCallId: 'p23log-t-copy',
      ok: false,
      error: 'output/cover.png 不存在，可能尚未生成',
    }),
    event(LOG_RUN, 14, step, 'assistant_delta', {
      phase: 'tool_call',
      detail: '检查人工指令队列',
    }),
    event(LOG_RUN, 15, step, 'tool_start', {
      toolName: 'check_control',
      toolCallId: 'p23log-t-check',
      path: 'control/inbox',
    }),
    event(LOG_RUN, 16, step, 'tool_end', {
      toolName: 'check_control',
      toolCallId: 'p23log-t-check',
      ok: true,
    }),
    event(LOG_RUN, 17, step, 'assistant_delta', {
      phase: 'waiting_human',
      detail: '等待人工确认后继续',
    }),
    event(LOG_RUN, 18, step, 'tool_start', {
      toolName: 'browser_snapshot',
      toolCallId: 'p23log-t-snap',
      detail: '读取页面快照',
    }),
    event(LOG_RUN, 19, step, 'tool_end', {
      toolName: 'browser_snapshot',
      toolCallId: 'p23log-t-snap',
      status: 'succeeded',
      ok: true,
    }),
    event(LOG_RUN, 20, ids.outId, 'artifact_ready', {
      artifactId: 'p23log-out-art',
      usage: {
        promptTokens: 320,
        completionTokens: 160,
        sandboxSeconds: 12,
        modelCalls: 2,
        durationMs: 4200,
        estimatedCostUsdMicros: 1200,
      },
    }),
  ];
}

function failEvents(ids) {
  const step = ids.stepId;
  return [
    event(FAIL_RUN, 1, ids.briefId, 'artifact_ready', {}),
    event(FAIL_RUN, 2, step, 'node_started', {}),
    event(FAIL_RUN, 3, step, 'browser_session_started', {
      browserSessionId: 'p23-fail-session',
      currentUrl: 'https://www.douyin.com/user/example',
    }),
    event(FAIL_RUN, 4, step, 'tool_start', {
      toolName: 'browser_goto',
      toolCallId: 'p23f-t-goto',
      detail: '打开 www.douyin.com/user/example',
    }),
    event(FAIL_RUN, 5, step, 'tool_end', {
      toolName: 'browser_goto',
      toolCallId: 'p23f-t-goto',
      status: 'succeeded',
      ok: true,
    }),
    event(FAIL_RUN, 6, step, 'assistant_delta', {
      phase: 'analyzing',
      detail: '判断需要读取输入简报',
    }),
    event(FAIL_RUN, 7, step, 'tool_start', {
      toolName: 'read_file',
      toolCallId: 'p23f-t-read',
      path: 'input/brief.json',
    }),
    event(FAIL_RUN, 8, step, 'tool_end', {
      toolName: 'read_file',
      toolCallId: 'p23f-t-read',
      ok: true,
    }),
    event(FAIL_RUN, 9, step, 'assistant_delta', {
      phase: 'generating',
      detail: '生成点赞清单',
    }),
    event(FAIL_RUN, 10, step, 'tool_start', {
      toolName: 'browser_snapshot',
      toolCallId: 'p23f-t-snap',
      detail: '读取页面快照',
    }),
    event(FAIL_RUN, 11, step, 'tool_end', {
      toolName: 'browser_snapshot',
      toolCallId: 'p23f-t-snap',
      status: 'succeeded',
      ok: true,
    }),
    event(FAIL_RUN, 12, step, 'tool_start', {
      toolName: 'write_file',
      toolCallId: 'p23f-t-write',
      path: 'output/likes.md',
    }),
    event(FAIL_RUN, 13, step, 'tool_end', {
      toolName: 'write_file',
      toolCallId: 'p23f-t-write',
      ok: false,
      error: '写入失败：output/likes.md 目录不存在',
    }),
    // seq 2 → seq 14 is 12 one-second slots, so the run-data panel reports 总耗时 12.0 秒.
    event(FAIL_RUN, 14, step, 'node_failed', {
      error: FAIL_ERROR,
      usage: {
        promptTokens: 1200,
        completionTokens: 340,
        sandboxSeconds: 12,
        modelCalls: 2,
        durationMs: 12000,
        estimatedCostUsdMicros: 4200,
      },
    }),
  ];
}

function budgetEvents(ids, deadlineAtMs) {
  return [
    event(BUDGET_RUN, 1, ids.briefId, 'artifact_ready', {}),
    event(BUDGET_RUN, 2, ids.stepId, 'node_started', {}),
    event(BUDGET_RUN, 3, ids.stepId, 'tool_start', {
      toolName: 'read_file',
      toolCallId: 'p23bg-t-read',
      path: 'input/brief.json',
    }),
    event(BUDGET_RUN, 4, ids.stepId, 'tool_end', {
      toolName: 'read_file',
      toolCallId: 'p23bg-t-read',
      ok: true,
    }),
    event(BUDGET_RUN, 5, ids.stepId, 'budget_soft_exceeded', {
      runId: BUDGET_RUN,
      nodeId: ids.stepId,
      attempt: 1,
      tokens: 1500000,
      softLimit: 1500000,
      hardLimit: 2250000,
    }),
    checkpointEvent(BUDGET_RUN, 6, ids.stepId, 'stalled', {
      checkpointId: `${ids.stepId}-cp-budget-stalled`,
      stallReason: BUDGET_STALL_REASON,
      recentActions: [BUDGET_RECENT_ACTION],
      stepLabel: '读取抖音主页并生成点赞清单',
      deadlineAtMs,
    }),
  ];
}

function resumedEvents(ids, deadlineAtMs) {
  const stepLabel = '人工接管后继续抓取点赞清单';
  const takeoverCheckpointId = `${ids.stepId}-cp-operator-takeover`;
  return [
    event(RESUMED_RUN, 1, ids.briefId, 'artifact_ready', {}),
    event(RESUMED_RUN, 2, ids.stepId, 'node_started', {}),
    event(RESUMED_RUN, 3, ids.stepId, 'browser_session_started', {
      browserSessionId: 'p23-resumed-session',
      currentUrl: 'https://www.douyin.com/user/example',
    }),
    event(RESUMED_RUN, 4, ids.stepId, 'tool_start', {
      toolName: 'browser_goto',
      toolCallId: 'p23rs-t-goto',
      detail: '打开 www.douyin.com/user/example',
    }),
    checkpointEvent(RESUMED_RUN, 5, ids.stepId, 'operator_takeover', {
      checkpointId: takeoverCheckpointId,
      stallReason: '你已暂停自动操作并接管浏览器，正在手动检查作品列表。',
      recentActions: ['打开抖音用户主页'],
      browserSessionId: 'p23-resumed-session',
      currentUrl: 'https://www.douyin.com/user/example',
      stepLabel,
      deadlineAtMs,
    }),
    event(RESUMED_RUN, 6, ids.stepId, 'checkpoint_resolved', {
      checkpointId: takeoverCheckpointId,
      checkpointKind: 'operator_takeover',
      decision: 'resumed',
      nodeId: ids.stepId,
      attempt: 1,
    }),
    // P2-6: a normal hand-back keeps the in-flight tool call successful (`ok=true`), so the
    // timeline shows a normal completed action, never a failure or red entry.
    event(RESUMED_RUN, 7, ids.stepId, 'tool_end', {
      toolName: 'browser_goto',
      toolCallId: 'p23rs-t-goto',
      status: 'succeeded',
      ok: true,
    }),
    event(RESUMED_RUN, 8, ids.stepId, 'assistant_delta', {
      phase: 'generating',
      detail: '整理点赞清单',
    }),
    event(RESUMED_RUN, 9, ids.stepId, 'tool_start', {
      toolName: 'browser_snapshot',
      toolCallId: 'p23rs-t-snap',
      detail: '读取页面快照',
    }),
    event(RESUMED_RUN, 10, ids.stepId, 'tool_end', {
      toolName: 'browser_snapshot',
      toolCallId: 'p23rs-t-snap',
      status: 'succeeded',
      ok: true,
    }),
    event(RESUMED_RUN, 11, ids.outId, 'artifact_ready', {
      artifactId: 'p23rs-out-art',
      usage: {
        promptTokens: 400,
        completionTokens: 180,
        sandboxSeconds: 8,
        modelCalls: 2,
        durationMs: 5200,
        estimatedCostUsdMicros: 1500,
      },
    }),
  ];
}

function artifactsFor(logIds, failIds, resumedIds) {
  const briefBytes = Buffer.byteLength(BRIEF_TEXT);
  const outBytes = Buffer.byteLength(LOG_OUT_TEXT);
  return [
    {
      id: 'p23log-brief-art',
      runId: LOG_RUN,
      nodeId: logIds.briefId,
      attempt: 1,
      type: 'markdown',
      summary: '任务对象（抖音主页）',
      storageUri: 'sl://local/p23-fixtures/brief.md',
      sizeBytes: briefBytes,
      origin: 'run',
      key: 'p23-brief',
    },
    {
      id: 'p23log-out-art',
      runId: LOG_RUN,
      nodeId: logIds.outId,
      attempt: 1,
      type: 'markdown',
      summary: '执行记录产出',
      storageUri: 'sl://local/p23-fixtures/out.md',
      sizeBytes: outBytes,
      origin: 'run',
      key: 'p23-log-out',
    },
    {
      id: 'p23f-brief-art',
      runId: FAIL_RUN,
      nodeId: failIds.briefId,
      attempt: 1,
      type: 'markdown',
      summary: '任务对象（抖音主页）',
      storageUri: 'sl://local/p23-fixtures/brief.md',
      sizeBytes: briefBytes,
      origin: 'run',
      key: 'p23-fail-brief',
    },
    {
      id: 'p23rs-out-art',
      runId: RESUMED_RUN,
      nodeId: resumedIds.outId,
      attempt: 1,
      type: 'markdown',
      summary: '点赞清单',
      storageUri: 'sl://local/p23-fixtures/out.md',
      sizeBytes: outBytes,
      origin: 'run',
      key: 'p23-resumed-out',
    },
  ];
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
  await rm(FIXTURE_STORAGE, { recursive: true, force: true });
}

async function writeStorage() {
  await mkdir(FIXTURE_STORAGE, { recursive: true });
  await writeFile(join(FIXTURE_STORAGE, 'brief.md'), BRIEF_TEXT, 'utf8');
  await writeFile(join(FIXTURE_STORAGE, 'out.md'), LOG_OUT_TEXT, 'utf8');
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
  await sql`
    insert into workbench_undo
      (workspace_id, graph_id, seq, graph, blackboard, positions, revision, label, created_at)
    values
      (${WORKSPACE_ID}, ${graph.graphId}, 0, ${sql.json(graph)},
       ${sql.json(blackboard)}, ${sql.json(positions)}, ${revision}, 'create', now())
  `;
}

async function insertRun(sql, runId, graph, createdAt, status, graphVersion = 1) {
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

async function insertArtifacts(sql, rows) {
  for (const row of rows) {
    const inputHash = sha256Hex(`p23:${row.key}`);
    await sql`
      insert into artifacts
        (id, workspace_id, run_id, node_id, attempt, input_hash, type, summary,
         storage_uri, size_bytes, manifest_uri, preview_meta, origin, created_at)
      values
        (${row.id}, ${WORKSPACE_ID}, ${row.runId}, ${row.nodeId}, ${row.attempt},
         ${inputHash}, ${row.type}, ${row.summary}, ${row.storageUri},
         ${row.sizeBytes}, null, null, ${row.origin}, now())
    `;
  }
}

export async function seed(sql) {
  await ensureWorkspace(sql);
  await deleteFixtureRows(sql);
  await writeStorage();

  const now = Date.now();
  const specs = Object.fromEntries(GRAPHS.map((graphId) => [graphId, graphSpec(graphId)]));
  // Distinct creation timestamps keep the fixed ids deterministic per workflow.
  const times = {
    [LIVE_GRAPH]: new Date(now - 8 * 60 * 1000),
    [TAKEOVER_GRAPH]: new Date(now - 7 * 60 * 1000),
    [STALLED_GRAPH]: new Date(now - 6 * 60 * 1000),
    [TIMEOUT_GRAPH]: new Date(now - 5 * 60 * 1000),
    [LOG_GRAPH]: new Date(now - 4 * 60 * 1000),
    [FAIL_GRAPH]: new Date(now - 3 * 60 * 1000),
    [BUDGET_GRAPH]: new Date(now - 2 * 60 * 1000),
    [RESUMED_GRAPH]: new Date(now - 1 * 60 * 1000),
  };
  for (const graphId of GRAPHS) {
    await insertWorkflow(
      sql,
      specs[graphId].graph,
      GRAPH_NAMES[graphId],
      specs[graphId].positions,
      1,
      times[graphId],
    );
  }

  const deadlineIn = Date.now() + 10 * 60 * 1000;

  await insertRun(sql, LIVE_RUN, specs[LIVE_GRAPH].graph, times[LIVE_GRAPH], 'running');
  await insertEvents(sql, liveEvents(specs[LIVE_GRAPH].ids), times[LIVE_GRAPH].getTime());

  await insertRun(sql, TAKEOVER_RUN, specs[TAKEOVER_GRAPH].graph, times[TAKEOVER_GRAPH], 'running');
  await insertEvents(
    sql,
    takeoverEvents(specs[TAKEOVER_GRAPH].ids, deadlineIn),
    times[TAKEOVER_GRAPH].getTime(),
  );

  await insertRun(sql, STALLED_RUN, specs[STALLED_GRAPH].graph, times[STALLED_GRAPH], 'running');
  await insertEvents(
    sql,
    stalledEvents(specs[STALLED_GRAPH].ids, deadlineIn),
    times[STALLED_GRAPH].getTime(),
  );

  await insertRun(sql, TIMEOUT_RUN, specs[TIMEOUT_GRAPH].graph, times[TIMEOUT_GRAPH], 'failed');
  await insertEvents(
    sql,
    timeoutEvents(specs[TIMEOUT_GRAPH].ids, Date.now() - 60 * 1000),
    times[TIMEOUT_GRAPH].getTime(),
  );

  await insertRun(sql, LOG_RUN, specs[LOG_GRAPH].graph, times[LOG_GRAPH], 'succeeded');
  await insertEvents(sql, logEvents(specs[LOG_GRAPH].ids), times[LOG_GRAPH].getTime());

  await insertRun(sql, FAIL_RUN, specs[FAIL_GRAPH].graph, times[FAIL_GRAPH], 'failed');
  await insertEvents(sql, failEvents(specs[FAIL_GRAPH].ids), times[FAIL_GRAPH].getTime());

  await insertRun(sql, BUDGET_RUN, specs[BUDGET_GRAPH].graph, times[BUDGET_GRAPH], 'running');
  await insertEvents(
    sql,
    budgetEvents(specs[BUDGET_GRAPH].ids, deadlineIn),
    times[BUDGET_GRAPH].getTime(),
  );

  await insertRun(sql, RESUMED_RUN, specs[RESUMED_GRAPH].graph, times[RESUMED_GRAPH], 'succeeded');
  await insertEvents(
    sql,
    resumedEvents(specs[RESUMED_GRAPH].ids, deadlineIn),
    times[RESUMED_GRAPH].getTime(),
  );

  await insertArtifacts(
    sql,
    artifactsFor(specs[LOG_GRAPH].ids, specs[FAIL_GRAPH].ids, specs[RESUMED_GRAPH].ids),
  );

  return { graphs: GRAPHS, runs: RUNS };
}

export async function clean(sql) {
  await deleteFixtureRows(sql);
  console.log('p23 fixtures cleaned');
  console.log(`  database: ${DATABASE_URL}`);
  console.log(`  workspace: ${WORKSPACE_ID}`);
  console.log(`  storage:   ${FIXTURE_STORAGE} (removed)`);
  console.log(
    '  removed:   p23-* graphs/drafts/undo, eight runs (+events/artifacts); provider_credentials untouched',
  );
}

export const cases = {
  'p23-live': {
    graphId: LIVE_GRAPH,
    runId: LIVE_RUN,
    flow: [
      '.ux-audit/flows/p23-live-entry.json',
      '.ux-audit/flows/p23-live-watch.json',
    ],
    note: '运行中浏览器步骤 + browser_session_started + 长 URL → 卡片/抽屉「观看实时画面」与只读 Live Watch',
  },
  'p23-takeover': {
    graphId: TAKEOVER_GRAPH,
    runId: TAKEOVER_RUN,
    checkpoint: 'operator_takeover',
    flow: ['.ux-audit/flows/p23-takeover.json'],
    note: 'operator_takeover 断点 → 交互式接管视窗（人工接管中 / 交回 AI 继续 / 停止运行）',
  },
  'p23-stalled': {
    graphId: STALLED_GRAPH,
    runId: STALLED_RUN,
    checkpoint: 'stalled',
    flow: ['.ux-audit/flows/p23-stalled-decision.json'],
    note: 'stalled 断点 → 2A 决策窗（中文原因 / 最近动作 / 三按钮 / deadline）',
  },
  'p23-timeout': {
    graphId: TIMEOUT_GRAPH,
    runId: TIMEOUT_RUN,
    checkpoint: 'stalled_timeout',
    flow: ['.ux-audit/flows/p23-stalled-decision.json'],
    note: 'stalled_timeout checkpoint_resolved + node_failed → 关闭/超时留痕',
  },
  'p23-log': {
    graphId: LOG_GRAPH,
    runId: LOG_RUN,
    flow: ['.ux-audit/flows/p23-execution-log.json'],
    note: '浏览器 + 沙箱工具 + 四阶段 → 全动作中文「执行记录」',
  },
  'p23-fail': {
    graphId: FAIL_GRAPH,
    runId: FAIL_RUN,
    flow: ['.ux-audit/flows/p23-failure-log.json'],
    note: '失败 run usage/metrics + 中文错误 → 卡/抽屉/执行记录/运行数据总耗时',
  },
  'p23-budget': {
    graphId: BUDGET_GRAPH,
    runId: BUDGET_RUN,
    checkpoint: 'stalled',
    flow: ['.ux-audit/flows/p23-budget-limit.json'],
    note: 'budget_soft_exceeded 1,500,000 + stalled 断点 → 执行记录中文提示 + 2A 决策窗',
  },
  'p23-resumed': {
    graphId: RESUMED_GRAPH,
    runId: RESUMED_RUN,
    checkpoint: 'resumed',
    flow: ['.ux-audit/flows/p23-resumed.json'],
    note: 'operator_takeover 正常交回（resumed）+ tool_end ok=true → 执行记录正常留痕',
  },
};

function printSeedSummary({ graphs, runs }) {
  const base = 'http://127.0.0.1:5174';
  console.log('p23 fixtures seeded');
  console.log(`  database: ${DATABASE_URL}`);
  console.log(`  workspace: ${WORKSPACE_ID}`);
  console.log(`  storage:   ${FIXTURE_STORAGE}`);
  console.log('');
  console.log('Scenarios:');
  for (const graphId of graphs) {
    console.log(`  ${graphId.padEnd(14)} ${base}/?graph=${graphId}`);
  }
  console.log('');
  console.log('Fixed runs:');
  console.log('  p23-live-run      running   · browser_session_started + 长 URL + 中文动作（Live Watch 入口/只读）');
  console.log('  p23-takeover-run  running   · operator_takeover 断点（人工接管中视窗）');
  console.log('  p23-stalled-run   running   · stalled 断点（2A 决策窗自动弹出）');
  console.log('  p23-timeout-run   failed    · stalled → stalled_timeout → node_failed 中文超时');
  console.log('  p23-log-run       succeeded · 浏览器/沙箱工具 + 4 阶段 + usage');
  console.log('  p23-fail-run      failed    · usage/metrics + 上游 500 中文错误');
  console.log('  p23-budget-run    running   · budget_soft_exceeded 1,500,000 + stalled 软上限断点');
  console.log('  p23-resumed-run   succeeded · operator_takeover resumed + tool_end ok=true');
  console.log(`  runs: ${runs.join(', ')}`);
  console.log('');
  console.log('Prerequisites:');
  console.log('  1. Start the stack: pixi run dev-local  (open http://127.0.0.1:5174)');
  console.log('  2. No model or browser call is made by these fixtures; provider_credentials are untouched.');
  console.log('  3. Clicking 观看实时画面 / 打开接管画面 mints a ticket from the live gateway. Without a real');
  console.log('     browser session the frame area shows the ticket error, while the top bar/state/buttons');
  console.log('     render from the seeded events. See README for this known limitation.');
  console.log('');
  console.log('Cleanup:');
  console.log('  node .ux-audit/p23-fixtures.mjs clean');
}

function usage() {
  console.log(`Usage: node .ux-audit/p23-fixtures.mjs <command>

Commands:
  seed        Create the eight p23-* workflows and runs (20 canvas_events max), the two
              p23-fixtures storage files and four artifacts. Does not touch provider_credentials.
  clean       Remove every p23 fixture row (graphs/drafts/undo, runs, events, artifacts) and
              the p23-fixtures storage namespace.
  --help      Show this help.

DATABASE_URL defaults to postgres://secondloop:secondloop@127.0.0.1:55432/secondloop.`);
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
    console.error('p23 fixtures failed:', error instanceof Error ? error.message : error);
    process.exitCode = 1;
  } finally {
    await sql.end({ timeout: 5 }).catch(() => {});
  }
}
