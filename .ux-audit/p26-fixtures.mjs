#!/usr/bin/env node
/**
 * Seed and remove the fixed Issue #26 Live Watch acceptance scenario.
 *
 * Issue #26 upgrades the browser layer's *structured snapshot* (bare `×`/`<svg>`/`<i>` icons,
 * Shadow DOM, same-origin iframes, per-element rect / occlusion / generation-quick-fail) and
 * adds a *multimodal* layer (SoM annotated screenshots, controlled coordinate clicks, and a
 * Live Watch click-location highlight ring). Almost all of that is exercised headlessly by the
 * real-Chromium contract suite (`browser-mcp-gateway.contract.test.ts`); the only operator-
 * visible surface is the **Live Watch overlay** and its transient highlight ring, so this flow
 * pins it in a real browser across light/dark × 1280×800 / 1440×900 with overlap probes.
 *
 * What this fixture writes (zero quota, no browser, no credentials):
 *
 *   p26-live  graph `p26-live`, run `p26-live-run` (running, browser step)
 *             `browser_session_started` gives the step a live-session identity + a long current
 *             URL so the step card / drawer show 「观看实时画面」 and the read-only Live Watch
 *             top bar (step name · 只读观看中 · truncated URL · 中文动作摘要 · 暂停并接管).
 *             A `browser_pointer` event carries the click-location highlight (nx/ny + vw/vh).
 *
 * The highlight ring is painted by the embed page (`renderLiveViewHtml`) only when a real
 * browser frame is streaming. A static fixture cannot start one, so the pointer event's `ts`
 * is placed just AHEAD of wall-clock time: `latestPointerHighlight` measures freshness as
 * `now - ts`, which is negative for a future-stamped event, so the overlay keeps forwarding the
 * highlight into whatever frame is present. With a live `dev-local` browser session the ring
 * paints on every render; with the ticket-error placeholder nothing can be painted — that is
 * the one part that still needs a live session (documented in README, same class of limit as
 * p23's "实时画面 iframe" note). No model, browser or real credential is touched.
 *
 * Isolation: every row uses a fixed `p26-*` graph/run id and the `p26-fixtures` storage
 * namespace; the fixture never selects another workflow and never edits provider_credentials.
 * `seed` deletes its own previous rows first (idempotent); `clean` removes them all.
 *
 *   node .ux-audit/p26-fixtures.mjs seed
 *   node .ux-audit/p26-fixtures.mjs clean
 *   node .ux-audit/p26-fixtures.mjs --help
 *
 * Archived seeder: postgres-js was removed in Stage B0; zero-Docker DB is embedded PGlite at .secondloop/dev/pglite (pixi run dev-local). Invoking fails fast; see .ux-audit/README.md.
 */
import { createHash } from 'node:crypto';
import { archivedFixtureDatabase as postgres } from './archived-fixture-db.mjs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '..');
const STORAGE_ROOT = process.env.SECONDLOOP_STORAGE_ROOT
  ? resolve(process.env.SECONDLOOP_STORAGE_ROOT)
  : join(REPO_ROOT, '.secondloop', 'storage');
const FIXTURE_STORAGE = join(STORAGE_ROOT, 'p26-fixtures');
const DATABASE_URL =
  process.env.SECONDLOOP_DATABASE_URL ?? 'pglite:.secondloop/dev/pglite';
const WORKSPACE_ID = process.env.SECONDLOOP_WORKSPACE_ID ?? 'workspace-selfhost';

const LIVE_GRAPH = 'p26-live';
const LIVE_RUN = 'p26-live-run';
const GRAPHS = [LIVE_GRAPH];
const RUNS = [LIVE_RUN];
const GRAPH_NAMES = { [LIVE_GRAPH]: 'P26 验收 · 实时观看落点高亮' };

const BUDGET = { maxSteps: 15, maxTokens: 8192, timeoutSec: 600 };

/** The long URL is intentionally wider than the Live Watch top bar. */
const LONG_LIVE_URL =
  'https://www.douyin.com/user/p26-example-user?from_tab_name=main&modal_id=7341122334455667788&enter_from=web_code_link&utm_source=secondloop_ux_audit&utm_medium=fixture&utm_campaign=live_watch_pointer_highlight';
const LIVE_ACTION = '打开抖音用户主页并定位最近作品列表';
const BRIEF_TEXT = 'P26 验收输入：含无文字关闭图标 / Shadow DOM / iframe / canvas 热区的复杂页面\n';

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

/** `<prefix>-brief` (markdown entry) → `<prefix>-step` (browser skill) → `<prefix>-out` (artifact). */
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
      'browser-agent',
      [port('target', '任务对象', 'markdown', 'single')],
      [port('report', outLabel, outType, 'single')],
      { objective: `打开 ${sourceUrl} 并按任务说明抓取网页内容` },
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
  if (graphId !== LIVE_GRAPH) throw new Error(`unknown graph ${graphId}`);
  return browserFlowGraph(
    LIVE_GRAPH,
    'p26live',
    '打开抖音用户主页抓取最近20个视频点赞数',
    LONG_LIVE_URL,
  );
}

function event(runId, seq, nodeId, kind, payload = {}, attempt = 1) {
  return { runId, seq, nodeId, attempt, kind, payload };
}

function liveEvents(ids) {
  return [
    event(LIVE_RUN, 1, ids.briefId, 'artifact_ready', {}),
    event(LIVE_RUN, 2, ids.stepId, 'node_started', {}),
    event(LIVE_RUN, 3, ids.stepId, 'browser_session_started', {
      browserSessionId: 'p26-live-session',
      currentUrl: LONG_LIVE_URL,
    }),
    event(LIVE_RUN, 4, ids.stepId, 'tool_start', {
      toolName: 'browser_click',
      toolCallId: 'p26-live-tool-1',
      detail: LIVE_ACTION,
    }),
  ];
}

/**
 * The click-location highlight as a `browser_pointer` canvas event. Its `ts` is placed ahead of
 * wall clock (see file header) so the overlay's 1.5s freshness window always accepts it.
 */
function pointerEvent(ids) {
  return event(LIVE_RUN, 5, ids.stepId, 'browser_pointer', {
    browserSessionId: 'p26-live-session',
    tool: 'browser_click',
    nx: 0.42,
    ny: 0.58,
    vw: 1280,
    vh: 800,
  });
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

async function insertEvents(sql, items, baseTs, tsOverrides = {}) {
  for (const item of items) {
    const ts = tsOverrides[item.seq] ?? baseTs + item.seq * 1000;
    await sql`
      insert into canvas_events (run_id, seq, node_id, attempt, ts, kind, payload)
      values
        (${item.runId}, ${item.seq}, ${item.nodeId}, ${item.attempt},
         ${BigInt(ts)}, ${item.kind}, ${sql.json(item.payload)})
    `;
  }
}

export async function seed(sql) {
  await ensureWorkspace(sql);
  await deleteFixtureRows(sql);
  await writeStorage();

  const now = Date.now();
  const spec = graphSpec(LIVE_GRAPH);
  const createdAt = new Date(now - 2 * 60 * 1000);
  await insertWorkflow(sql, spec.graph, GRAPH_NAMES[LIVE_GRAPH], spec.positions, 1, createdAt);

  await insertRun(sql, LIVE_RUN, spec.graph, createdAt, 'running');
  // Stamp the pointer event a day ahead so `latestPointerHighlight` never treats it as stale.
  const futureTs = Date.now() + 24 * 60 * 60 * 1000;
  await insertEvents(
    sql,
    [...liveEvents(spec.ids), pointerEvent(spec.ids)],
    createdAt.getTime(),
    { 5: futureTs },
  );

  return { graphs: GRAPHS, runs: RUNS };
}

export async function clean(sql) {
  await deleteFixtureRows(sql);
  console.log('p26 fixtures cleaned');
  console.log(`  database: ${DATABASE_URL}`);
  console.log(`  workspace: ${WORKSPACE_ID}`);
  console.log(`  storage:   ${FIXTURE_STORAGE} (removed)`);
  console.log('  removed:   p26-* graph/draft/undo, one run (+events); provider_credentials untouched');
}

export const cases = {
  'p26-live': {
    graphId: LIVE_GRAPH,
    runId: LIVE_RUN,
    flow: ['.ux-audit/flows/p26-live-watch.json'],
    note: '运行中浏览器步骤 + browser_session_started + browser_pointer → 只读 Live Watch 叠加层与落点高亮（明暗 × 1280/1440 + overlap）',
  },
};

function printSeedSummary({ graphs, runs }) {
  const base = 'http://127.0.0.1:5174';
  console.log('p26 fixtures seeded');
  console.log(`  database: ${DATABASE_URL}`);
  console.log(`  workspace: ${WORKSPACE_ID}`);
  console.log(`  storage:   ${FIXTURE_STORAGE}`);
  console.log('');
  console.log('Scenario:');
  for (const graphId of graphs) {
    console.log(`  ${graphId.padEnd(10)} ${base}/?graph=${graphId}`);
  }
  console.log('');
  console.log('Fixed runs:');
  console.log('  p26-live-run  running · browser_session_started + 长 URL + 中文动作 + browser_pointer（落点高亮）');
  console.log(`  runs: ${runs.join(', ')}`);
  console.log('');
  console.log('Prerequisites:');
  console.log('  1. Start the stack: pixi run dev-local  (open http://127.0.0.1:5174)');
  console.log('  2. No model or browser call is made by this fixture; provider_credentials are untouched.');
  console.log('  3. The highlight RING is painted by the embed page only while a real browser frame streams.');
  console.log('     Without a live session the frame area shows the ticket error and the top bar/state/');
  console.log('     buttons still render from the seeded events (see README known limitation).');
  console.log('');
  console.log('Cleanup:');
  console.log('  node .ux-audit/p26-fixtures.mjs clean');
}

function usage() {
  console.log(`Usage: node .ux-audit/p26-fixtures.mjs <command>

Commands:
  seed        Create the p26-live workflow and its running run (+ canvas_events) and the
              p26-fixtures storage file. Does not touch provider_credentials.
  clean       Remove every p26 fixture row (graph/draft/undo, run, events) and the
              p26-fixtures storage namespace.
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
    console.error('p26 fixtures failed:', error instanceof Error ? error.message : error);
    process.exitCode = 1;
  } finally {
    await sql.end({ timeout: 5 }).catch(() => {});
  }
}
