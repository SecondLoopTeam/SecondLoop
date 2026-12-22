#!/usr/bin/env node
/**
 * Seed and remove the fixed Issue #57 M5 "Live Watch 安全验证接管" scenario.
 *
 * The flow under test is `.ux-audit/flows/liveview-challenge-handoff.json`: a browser step is
 * parked on a slider/captcha `challenge` checkpoint and the Live Watch panel has to show the
 * amber takeover bar, its two continue buttons, the truncated-but-complete URL and the
 * reconnect/abandon affordances, in both themes at two widths.
 *
 * ## What this fixture can and cannot reproduce (read before trusting the flow)
 *
 * A real `challenge` needs a browser container that is actually served a slider/captcha page,
 * which means a real run, a real skill-runner and a real external site — none of which is
 * deterministic enough to keep a regression flow on. So this fixture seeds the **observable
 * state** instead of the browser: the graph, a `running` run, and the `canvas_events` log the
 * control plane publishes when a challenge is detected
 * (`browser_session_started` → `checkpoint_waiting` with `checkpointKind: "challenge"` →
 * `challenge_detected`, the exact payload shapes from `packages/core/src/ports/browser.ts`).
 *
 * What that buys: the app's own event reducer and the app's own auto-open effect
 * (`challenge_detected` → Live Watch) drive the panel exactly as they would on a live run, so
 * every assertion in the flow reads a real component, not a mock. What it does NOT buy: there
 * is no live container behind the seeded `browserSessionId`, so
 *  - the video frame never shows pixels (the ticket request 404s and the panel stays in its
 *    "连接中" state), and
 *  - the flow deliberately never clicks 「已完成验证/仅本次继续/放弃等待」: those three call
 *    `POST /browser/sessions/:id/...` for a session that does not exist, so a click could only
 *    prove the 404 path. The copy, both buttons, the footer privacy note and 放弃等待 are
 *    asserted as rendered; the trust-writing half of the milestone is covered by
 *    `apps/web-ui/src/shell/live-watch-challenge.test.tsx` (state machine + client contract).
 *
 * Isolation: every row uses a fixed `p57-*` id; the fixture never selects another workflow and
 * never touches provider_credentials, proxy tables or browser profiles. `seed` deletes its own
 * previous rows first (idempotent); `clean` removes them all.
 *
 * Side-effect avoidance: the fixture workflow is written with a *pinned old* `updated_at`
 * (2026-01-01). `GET /workbench` without a `?graph=` answers the most recently updated workflow
 * (`packages/db/src/workflows.ts` `latest()`), so a freshly seeded challenge graph would
 * otherwise become the workbench fallback — and the proxy flows, which enter at `{{baseUrl}}/`,
 * would land on it and auto-open the Live Watch overlay over the settings centre. Pinning the
 * date keeps this scenario reachable only through its explicit `?graph=`/`?run=` link.
 *
 *   node .ux-audit/p57-fixtures.mjs seed
 *   node .ux-audit/p57-fixtures.mjs clean
 *   node .ux-audit/p57-fixtures.mjs --help
 *
 * Default database: postgres://secondloop:secondloop@127.0.0.1:55432/secondloop (the isolated
 * Issue #57 stack overrides it with DATABASE_URL=…@127.0.0.1:55434/secondloop_i57).
 */
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '..');
const DATABASE_URL =
  process.env.DATABASE_URL ?? 'postgres://secondloop:secondloop@127.0.0.1:55432/secondloop';
const WORKSPACE_ID = process.env.SECONDLOOP_WORKSPACE_ID ?? 'workspace-selfhost';

const requireFromServer = createRequire(join(REPO_ROOT, 'apps/selfhost-server/package.json'));
const postgres = requireFromServer('postgres').default;

const GRAPH_ID = 'p57-challenge-handoff';
const RUN_ID = 'p57-challenge-handoff-run';
const GRAPHS = [GRAPH_ID];
const RUNS = [RUN_ID];
const GRAPH_NAMES = { [GRAPH_ID]: 'Issue #57 M5 验收 · Live Watch 安全验证接管' };
/**
 * Pinned, old `workflows.updated_at` so this scenario never becomes the workbench fallback
 * (see the header note). The run and its events stay recent: runs are pruned by `created_at`.
 */
const PINNED_UPDATED_AT = new Date('2026-01-01T00:00:00.000Z');

/** A real douyin video page: long enough that the Live Watch URL line has to truncate it. */
const CHALLENGE_URL =
  'https://www.douyin.com/user/p57-challenge-fixture-user?modal_id=7451234567890123456&previous_page=homepage&enter_from=search_result';
const CHALLENGE_DOMAIN = 'www.douyin.com';
/** The session id the seeded telemetry names; there is no container behind it (see header). */
const SESSION_ID = 'p57-challenge-session';
const CHECKPOINT_ID = 'p57-challenge-checkpoint';
const STEP_LABEL = '打开视频页并读取标题';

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

function challengeGraph() {
  const briefId = 'p57-brief';
  const stepId = 'p57-step';
  const outId = 'p57-out';
  const nodes = [
    {
      id: briefId,
      nodeType: 'artifact',
      label: '任务对象',
      dataType: { media: 'markdown', cardinality: 'single' },
      sourceInput: { value: CHALLENGE_URL },
    },
    {
      id: stepId,
      nodeType: 'step',
      label: STEP_LABEL,
      kind: 'skill',
      executionTier: 'agentic',
      skillRef: { skillId: 'browser-agent', skillVersion: '1.0.0' },
      inputs: [port('target', '任务对象', 'markdown')],
      outputs: [port('report', '抓取结果', 'json')],
      config: { objective: `打开 ${CHALLENGE_URL} ，读取视频标题` },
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

/**
 * The event log the control plane writes for a parked challenge.
 *
 * The shapes are copied from the publishers, not invented: `browser_session_started` and
 * `checkpoint_waiting` from `apps/selfhost-server/src/deps.ts` (`onSessionCreated`, the
 * checkpoint publisher) and `challenge_detected` from `ChallengeDetectedPayload`
 * (`packages/core/src/ports/browser.ts`). The app's `deriveNodeStreams` folds this log into
 * `browserSessionId` + `checkpoint`, which is exactly what opens the panel.
 */
function challengeEvents(ids, detectedAt) {
  return [
    event(1, ids.briefId, 'artifact_ready', {}),
    event(2, ids.stepId, 'node_started', {}),
    event(3, ids.stepId, 'tool_start', {
      toolName: 'browser_goto',
      toolCallId: 'p57-t-goto',
      detail: `打开 ${CHALLENGE_URL}`,
    }),
    event(4, ids.stepId, 'tool_end', {
      toolName: 'browser_goto',
      toolCallId: 'p57-t-goto',
      status: 'succeeded',
      ok: true,
      currentUrl: CHALLENGE_URL,
    }),
    event(5, ids.stepId, 'browser_session_started', {
      browserSessionId: SESSION_ID,
      currentUrl: CHALLENGE_URL,
    }),
    event(6, ids.stepId, 'checkpoint_waiting', {
      checkpointKind: 'challenge',
      checkpointId: CHECKPOINT_ID,
      browserSessionId: SESSION_ID,
      currentUrl: CHALLENGE_URL,
      siteDomain: CHALLENGE_DOMAIN,
      stepLabel: STEP_LABEL,
    }),
    event(7, ids.stepId, 'challenge_detected', {
      sessionId: SESSION_ID,
      kind: 'slider',
      siteDomain: CHALLENGE_DOMAIN,
      url: CHALLENGE_URL,
      vendor: 'geetest',
      confidence: 0.93,
      detectedAt,
      handoffTicket: {
        ticketId: 'p57-challenge-ticket',
        interactive: true,
        deadline: detectedAt,
        ticketKind: 'challenge_resolution',
        url: CHALLENGE_URL,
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
    values (${WORKSPACE_ID}, ${graph.graphId}, ${name}, ${createdAt}, ${PINNED_UPDATED_AT})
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
       null, null, 'running', ${createdAt}, ${createdAt})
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

  const spec = challengeGraph();
  const createdAt = new Date(Date.now() - 60 * 1000);
  const detectedAt = new Date(createdAt.getTime() + 6000).toISOString();
  await insertWorkflow(sql, spec.graph, GRAPH_NAMES[GRAPH_ID], spec.positions, createdAt);
  await insertRun(sql, spec.graph, createdAt);
  await insertEvents(sql, challengeEvents(spec.ids, detectedAt), createdAt.getTime());

  return { graphs: GRAPHS, runs: RUNS };
}

export async function clean(sql) {
  await deleteFixtureRows(sql);
  console.log('p57-challenge-handoff fixtures cleaned');
  console.log(`  database:  ${DATABASE_URL}`);
  console.log(`  workspace: ${WORKSPACE_ID}`);
  console.log(
    '  removed:   graph/draft/undo, run (+events); provider_credentials / proxy / browser profiles untouched',
  );
}

export const cases = {
  'liveview-challenge-handoff': {
    graphId: GRAPH_ID,
    runId: RUN_ID,
    flow: ['.ux-audit/flows/liveview-challenge-handoff.json'],
    note: 'Live Watch 安全验证接管琥珀条 + 两个继续按钮 + 放弃等待（无真实容器，见文件头局限）',
  },
};

function printSeedSummary({ graphs, runs }) {
  const base = 'http://127.0.0.1:5174';
  console.log('p57-challenge-handoff fixtures seeded');
  console.log(`  database:  ${DATABASE_URL}`);
  console.log(`  workspace: ${WORKSPACE_ID}`);
  console.log('');
  console.log('Scenario:');
  for (const graphId of graphs) {
    console.log(`  ${graphId.padEnd(24)} ${base}/?graph=${graphId}&run=${RUN_ID}`);
  }
  console.log('');
  console.log('Fixed run:');
  console.log(`  ${RUN_ID}  running · challenge 断点（session ${SESSION_ID}）`);
  console.log(`  runs: ${runs.join(', ')}`);
  console.log('');
  console.log('Prerequisites / limits:');
  console.log('  1. Start the stack and open the URL above; the panel auto-opens on the run stream.');
  console.log('     The workflow is pinned to an old updated_at, so it never becomes the fallback');
  console.log('     workflow that a bare {{baseUrl}}/ opens (that stays on the previous fixture).');
  console.log('  2. No container sits behind the seeded session id: the video frame stays empty and');
  console.log('     the three continue buttons would 404, so the flow never clicks them.');
  console.log('  3. No model or browser call is made by this fixture; provider_credentials untouched.');
  console.log('');
  console.log('Cleanup:');
  console.log('  node .ux-audit/p57-fixtures.mjs clean');
}

function usage() {
  console.log(`Usage: node .ux-audit/p57-fixtures.mjs <command>

Commands:
  seed        Create the p57-challenge-handoff workflow, its running run and the challenge
              telemetry (browser_session_started + checkpoint_waiting + challenge_detected).
              Does not touch provider_credentials, proxy tables or browser profiles.
  clean       Remove every p57 fixture row (graph/draft/undo, run, events).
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
    console.error('p57 fixtures failed:', error instanceof Error ? error.message : error);
    process.exitCode = 1;
  } finally {
    await sql.end({ timeout: 5 }).catch(() => {});
  }
}