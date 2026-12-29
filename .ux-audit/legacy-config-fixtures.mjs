#!/usr/bin/env node
/**
 * Seed and remove the fixed Issue #30 legacy-config compatibility scenario.
 *
 * Pre-Issue-#30 browser workflows stored `targetUrl`, `maxPages` and `scope` next to
 * `objective` in `node.config`. Issue #30 collapses the step parameter to the single
 * `objective` key: the runtime projects the legacy keys into `objective` (dropping
 * `maxPages`, never turning `scope` into a domain allow-list) and the step drawer must
 * show only the `objective` input (with its description), never the old keys as JSON text
 * fields (which used to trigger array parse errors on a natural-language `scope`).
 *
 * What this fixture writes (zero quota, no browser, no credentials):
 *
 *   legacy-config  graph `legacy-config`, run `legacy-config-run` (succeeded)
 *                  one browser-capable step whose config carries all three legacy keys
 *                  (`targetUrl`, `maxPages`, natural-language `scope`) plus `objective`,
 *                  and a finished run so opening the workflow and its run is error-free.
 *                  The flow asserts the workflow opens, the drawer renders the single
 *                  `objective` parameter with its description, and no layout overlaps.
 *
 * The run-level projection itself is unit-tested in
 * `packages/core/src/graph/config-compat.test.ts` (no model call is made here).
 *
 * Isolation: every row uses a fixed `legacy-config*` id; the fixture never selects another
 * workflow and never edits provider_credentials. `seed` deletes its own previous rows first
 * (idempotent); `clean` removes them all.
 *
 *   node .ux-audit/legacy-config-fixtures.mjs seed
 *   node .ux-audit/legacy-config-fixtures.mjs clean
 *   node .ux-audit/legacy-config-fixtures.mjs --help
 *
 * Archived seeder: postgres-js was removed in Stage B0; zero-Docker DB is embedded PGlite at .secondloop/dev/pglite (pixi run dev-local). Invoking fails fast; see .ux-audit/README.md.
 */
import { createHash } from 'node:crypto';
import { archivedFixtureDatabase as postgres } from './archived-fixture-db.mjs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '..');
const DATABASE_URL =
  process.env.SECONDLOOP_DATABASE_URL ?? 'pglite:.secondloop/dev/pglite';
const WORKSPACE_ID = process.env.SECONDLOOP_WORKSPACE_ID ?? 'workspace-selfhost';

const GRAPH_ID = 'legacy-config';
const RUN_ID = 'legacy-config-run';
const GRAPHS = [GRAPH_ID];
const RUNS = [RUN_ID];
const GRAPH_NAMES = { [GRAPH_ID]: 'Issue #30 验收 · 旧版浏览器参数兼容' };

const LEGACY_URL = 'https://www.douyin.com/user/example';
const LEGACY_OBJECTIVE =
  '起始网址参考：https://www.douyin.com/user/example 。读取列表页最近 20 条视频标题与点赞数并汇总。';
const LEGACY_SCOPE = '仅抓取公开视频，不登录、不点赞';
const LEGACY_MAX_PAGES = 25;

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

function port(slot, label, media, cardinality = 'single') {
  return { slot, label, required: true, dataType: { media, cardinality } };
}

function legacyGraph() {
  const briefId = 'legacy-brief';
  const stepId = 'legacy-step';
  const outId = 'legacy-out';
  const nodes = [
    {
      id: briefId,
      nodeType: 'artifact',
      label: '任务对象（旧版工作流）',
      dataType: { media: 'markdown', cardinality: 'single' },
      sourceInput: { value: LEGACY_URL },
    },
    {
      id: stepId,
      nodeType: 'step',
      label: '读取列表页最近20个视频点赞数',
      kind: 'skill',
      executionTier: 'agentic',
      skillRef: { skillId: 'browser-agent', skillVersion: '1.0.0' },
      inputs: [port('target', '任务对象', 'markdown')],
      outputs: [port('report', '抓取结果', 'json')],
      // All three pre-Issue-#30 keys are present: the drawer must hide them and show only
      // the objective input with its description.
      config: {
        objective: LEGACY_OBJECTIVE,
        targetUrl: LEGACY_URL,
        maxPages: LEGACY_MAX_PAGES,
        scope: LEGACY_SCOPE,
      },
      budget: { maxTokens: 8192 },
    },
    {
      id: outId,
      nodeType: 'artifact',
      label: '抓取结果',
      dataType: { media: 'json', cardinality: 'single' },
    },
  ];
  const edges = [
    {
      id: `e-${briefId}-${stepId}-target`,
      source: briefId,
      target: stepId,
      slot: 'target',
      kind: 'data',
      direction: 'artifact_to_step',
    },
    {
      id: `e-${stepId}-${outId}-report`,
      source: stepId,
      target: outId,
      slot: 'report',
      kind: 'data',
      direction: 'step_to_artifact',
    },
  ];
  return {
    graph: { graphId: GRAPH_ID, version: 1, blackboardSchemaVersion: 1, nodes, edges },
    ids: { briefId, stepId, outId },
    positions: {
      [briefId]: { x: 0, y: 0 },
      [stepId]: { x: 360, y: 0 },
      [outId]: { x: 720, y: 0 },
    },
  };
}

function event(seq, nodeId, kind, payload = {}, attempt = 1) {
  return { runId: RUN_ID, seq, nodeId, attempt, kind, payload };
}

function legacyEvents(ids) {
  return [
    event(1, ids.briefId, 'artifact_ready', {}),
    event(2, ids.stepId, 'node_started', {}),
    event(3, ids.stepId, 'tool_start', {
      toolName: 'browser_goto',
      toolCallId: 'legacy-t-goto',
      detail: `打开 ${LEGACY_URL}`,
    }),
    event(4, ids.stepId, 'tool_end', {
      toolName: 'browser_goto',
      toolCallId: 'legacy-t-goto',
      status: 'succeeded',
      ok: true,
    }),
    event(5, ids.outId, 'artifact_ready', {
      usage: {
        promptTokens: 300,
        completionTokens: 120,
        sandboxSeconds: 4,
        modelCalls: 1,
        durationMs: 4200,
        estimatedCostUsdMicros: 900,
      },
    }),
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
}

async function insertWorkflow(sql, graph, name, positions, createdAt) {
  const blackboard = emptyBlackboard();
  await sql`
    insert into workflows (workspace_id, graph_id, name, created_at, updated_at)
    values (${WORKSPACE_ID}, ${graph.graphId}, ${name}, now(), ${createdAt})
  `;
  await sql`
    insert into workbench_drafts
      (workspace_id, graph_id, graph, blackboard, positions, revision, undo_seq, updated_at)
    values
      (${WORKSPACE_ID}, ${graph.graphId}, ${sql.json(graph)},
       ${sql.json(blackboard)}, ${sql.json(positions)},
       1, 0, now())
  `;
  await sql`
    insert into workbench_undo
      (workspace_id, graph_id, seq, graph, blackboard, positions, revision, label, created_at)
    values
      (${WORKSPACE_ID}, ${graph.graphId}, 0, ${sql.json(graph)},
       ${sql.json(blackboard)}, ${sql.json(positions)}, 1, 'create', now())
  `;
}

async function insertRun(sql, graph, createdAt) {
  const blackboard = emptyBlackboard();
  await sql`
    insert into runs
      (id, workspace_id, graph_id, graph_version, graph_snapshot, blackboard_snapshot,
       start_node_ids, base_run_id, status, created_at, updated_at)
    values
      (${RUN_ID}, ${WORKSPACE_ID}, ${graph.graphId}, 1,
       ${sql.json(graph)}, ${sql.json(blackboard)},
       null, null, 'succeeded', ${createdAt}, ${createdAt})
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

export async function seed(sql) {
  await ensureWorkspace(sql);
  await deleteFixtureRows(sql);

  const spec = legacyGraph();
  const createdAt = new Date(Date.now() - 2 * 60 * 1000);
  await insertWorkflow(sql, spec.graph, GRAPH_NAMES[GRAPH_ID], spec.positions, createdAt);
  await insertRun(sql, spec.graph, createdAt);
  await insertEvents(sql, legacyEvents(spec.ids), createdAt.getTime());

  return { graphs: GRAPHS, runs: RUNS };
}

export async function clean(sql) {
  await deleteFixtureRows(sql);
  console.log('legacy-config fixtures cleaned');
  console.log(`  database: ${DATABASE_URL}`);
  console.log(`  workspace: ${WORKSPACE_ID}`);
  console.log(
    '  removed:   legacy-config graph/draft/undo, one run (+events); provider_credentials untouched',
  );
}

export const cases = {
  'legacy-config': {
    graphId: GRAPH_ID,
    runId: RUN_ID,
    flow: ['.ux-audit/flows/legacy-config-compat.json'],
    note: '旧版 targetUrl/maxPages/自然语言 scope 工作流打开不报错，抽屉只显示 objective（含 description）',
  },
};

function printSeedSummary({ graphs, runs }) {
  const base = 'http://127.0.0.1:5174';
  console.log('legacy-config fixtures seeded');
  console.log(`  database: ${DATABASE_URL}`);
  console.log(`  workspace: ${WORKSPACE_ID}`);
  console.log('');
  console.log('Scenario:');
  for (const graphId of graphs) {
    console.log(`  ${graphId.padEnd(14)} ${base}/?graph=${graphId}`);
  }
  console.log('');
  console.log('Fixed runs:');
  console.log('  legacy-config-run  succeeded · 旧版三键 config + 已完成的固定运行');
  console.log(`  runs: ${runs.join(', ')}`);
  console.log('');
  console.log('Prerequisites:');
  console.log('  1. Start the stack: pixi run dev-local  (open http://127.0.0.1:5174)');
  console.log('  2. No model or browser call is made by this fixture; provider_credentials are untouched.');
  console.log('');
  console.log('Cleanup:');
  console.log('  node .ux-audit/legacy-config-fixtures.mjs clean');
}

function usage() {
  console.log(`Usage: node .ux-audit/legacy-config-fixtures.mjs <command>

Commands:
  seed        Create the legacy-config workflow and its finished run (+ canvas_events).
              Does not touch provider_credentials.
  clean       Remove every legacy-config fixture row (graph/draft/undo, run, events).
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
    console.error('legacy-config fixtures failed:', error instanceof Error ? error.message : error);
    process.exitCode = 1;
  } finally {
    await sql.end({ timeout: 5 }).catch(() => {});
  }
}
