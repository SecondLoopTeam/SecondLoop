#!/usr/bin/env node
/**
 * Seed and remove the fixed P1 acceptance scenarios (Issue #14).
 *
 * The P1 UX flows under `.ux-audit/flows/p1-*.json` need one graph and two history runs that
 * are identical on every run: a frozen `succeeded` run with a cache hit, durations and artifact
 * rows for the run-data panel, plus an older `waiting_approval` run from yesterday so the
 * history menu shows different `第 N 次 · 今天/昨天` rows. This script writes exactly those rows
 * with fixed ids, and `clean` deletes them again without touching other workflows.
 *
 *   node .ux-audit/p1-fixtures.mjs seed
 *   node .ux-audit/p1-fixtures.mjs clean
 *   node .ux-audit/p1-fixtures.mjs --help
 *
 * Archived seeder: postgres-js was removed in Stage B0; zero-Docker DB is embedded PGlite at .secondloop/dev/pglite (pixi run dev-local). Invoking fails fast; see .ux-audit/README.md.
 *
 * Graph `p1-workbench`:
 *   p1-brief (entry, markdown, sourceInput)
 *     → p1-write (light step, markdown → json)
 *     → p1-draft (artifact json, requiresApproval: true)
 *     → p1-cover (light step, json → image)
 *     → p1-cover-out (artifact image, deliverable: true)
 *   p1-polish (light step, markdown input unconnected → compatible drop target)
 *     → p1-polished (artifact markdown)
 *
 * The unconnected `p1-polish` is deliberate: dragging from `p1-brief` to it shows the green
 * accept ring, while dragging to `p1-cover` (json-only input) dims the card and the drop is
 * refused with the Chinese toast. The seeded graph itself has no incompatible edges, so the
 * top bar reads 0 错误 / 0 告警.
 *
 * Runs (same graphId, newest first):
 *   p1-run-2 — today, succeeded, cache hit on p1-draft, usage.durationMs on both steps, two
 *              artifact rows and `artifact_ready` events. Selected by default on page load.
 *   p1-run-1 — yesterday 21:00, waiting_approval on p1-draft, so the history menu shows a
 *              second `第 1 次 · 昨天` row with 待拍板 and the top bar shows 1 处待拍板.
 *
 * Undo baseline: the draft is seeded with the `workbench_undo` row its `undo_seq = 0` pointer
 * names — the same row `createWorkbenchStore.save` writes for a draft it creates. Without it the
 * seeded canvas has an empty undo stack: 顶栏「撤销」 stays disabled and the first edit cannot
 * be undone. `clean` deletes it with the rest of `p1-workbench`'s undo rows.
 *
 * Replay safety: the CDP scenario for 「用这次的输入再跑一遍」 starts a real run, so `seed`
 * backs up `provider_credentials` to `.ux-audit/.p1-fixtures-backup.json` and points the three
 * roles' Base URL at `.ux-audit/mock-provider.mjs` (`http://127.0.0.1:4599/v1`, protocol
 * `openai`); `clean` restores the pre-seed rows. Existing API-key ciphertexts are preserved,
 * so Agent / fast-text credentials must already be configured (same prerequisite as p0).
 */
import { createHash } from 'node:crypto';
import { archivedFixtureDatabase as postgres } from './archived-fixture-db.mjs';
import { mkdir, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '..');
const STORAGE_ROOT = process.env.SECONDLOOP_STORAGE_ROOT
  ? resolve(process.env.SECONDLOOP_STORAGE_ROOT)
  : join(REPO_ROOT, '.secondloop', 'storage');
const FIXTURE_STORAGE = join(STORAGE_ROOT, 'p1-fixtures');
const BACKUP_PATH = join(HERE, '.p1-fixtures-backup.json');
const DATABASE_URL =
  process.env.SECONDLOOP_DATABASE_URL ?? 'pglite:.secondloop/dev/pglite';
const WORKSPACE_ID = process.env.SECONDLOOP_WORKSPACE_ID ?? 'workspace-selfhost';
const MOCK_BASE_URL = process.env.SECONDLOOP_MOCK_BASE_URL ?? 'http://127.0.0.1:4599/v1';

const GRAPH_ID = 'p1-workbench';
const GRAPHS = [GRAPH_ID];
const RUNS = ['p1-run-2', 'p1-run-1'];

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

const TOPIC = 'P1 验收选题：冷萃咖啡液，冰箱放一夜早上直接喝';

const NOTE = {
  title: '冰箱里放一夜，早上直接喝',
  body: '冷萃咖啡液前一晚放进冰箱，第二天拎起就能喝。通勤路上不用等，也不用找店。',
  hashtags: ['#冷萃咖啡', '#通勤早餐', '#懒人咖啡'],
  coverPrompt: 'A glass of cold brew on a wooden desk by a window, morning light, shallow depth of field',
};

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

function inputHash(key) {
  return sha256Hex(`p1-fixtures/${key}`);
}

function artifactNode(id, label, media, cardinality = 'single', extra = {}) {
  return { id, nodeType: 'artifact', label, dataType: { media, cardinality }, ...extra };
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

function port(slot, label, media, cardinality = 'single', extra = {}) {
  return { slot, label, required: true, dataType: { media, cardinality, ...extra } };
}

/**
 * The edge id the canvas derives for a connection.
 *
 * Mirrors `defaultEdgeId` in `packages/core/src/graph/mutations.ts` (`e-<source>-<target>-<slot>`).
 * It is duplicated rather than imported because `.ux-audit` is not a workspace package, so
 * `@secondloop/core` — a `.ts` source export — would not resolve under a plain `node` run.
 * The id is not cosmetic: `checkConnection` in `ui-canvas/src/edge-check.ts` refuses "this port
 * is already connected" only when it finds `defaultEdgeId(source, target, slot)`, and the
 * connect mutation dedupes on the same string. A hand-picked `p1-e-*` id was invisible to both,
 * so a seeded slot looked free: the drop was accepted, the card never dimmed, and the slot
 * ended up with two edges.
 */
function edgeId(source, target, slot) {
  return `e-${source}-${target}-${slot}`;
}

/** Build an edge whose direction and id are derived from the endpoints and the slot. */
function dataEdge(graphNodes, source, target, slot) {
  const sourceNode = graphNodes.find((node) => node.id === source);
  const direction = sourceNode?.nodeType === 'artifact' ? 'artifact_to_step' : 'step_to_artifact';
  return { id: edgeId(source, target, slot), source, target, slot, kind: 'data', direction };
}

function p1WorkbenchGraph() {
  const nodes = [
    artifactNode('p1-brief', '选题简报', 'markdown', 'single', {
      sourceInput: { value: TOPIC },
    }),
    lightStep(
      'p1-write',
      '写小红书文案',
      '把选题写成小红书文案',
      [port('brief', '选题简报', 'markdown', 'single')],
      [port('draft', '文案草稿', 'json', 'single')],
    ),
    artifactNode('p1-draft', '小红书文案', 'json', 'single', { requiresApproval: true }),
    lightStep(
      'p1-cover',
      '生成封面图',
      '根据文案生成一张封面配图',
      [port('source', '文案', 'json', 'single')],
      [port('cover', '封面配图', 'image', 'single')],
    ),
    artifactNode('p1-cover-out', '封面配图', 'image', 'single', { deliverable: true }),
    lightStep(
      'p1-polish',
      '排版润色',
      '把文案整理成可发布的排版稿',
      [port('brief', '文案素材', 'markdown', 'single')],
      [port('polished', '排版稿', 'markdown', 'single')],
    ),
    artifactNode('p1-polished', '排版稿', 'markdown', 'single'),
  ];
  const edges = [
    dataEdge(nodes, 'p1-brief', 'p1-write', 'brief'),
    dataEdge(nodes, 'p1-write', 'p1-draft', 'draft'),
    dataEdge(nodes, 'p1-draft', 'p1-cover', 'source'),
    dataEdge(nodes, 'p1-cover', 'p1-cover-out', 'cover'),
    dataEdge(nodes, 'p1-polish', 'p1-polished', 'polished'),
  ];
  return { graphId: GRAPH_ID, version: 1, blackboardSchemaVersion: 1, nodes, edges };
}

const POSITIONS = {
  'p1-brief': { x: 0, y: 0 },
  'p1-write': { x: 360, y: 0 },
  'p1-draft': { x: 680, y: 0 },
  'p1-cover': { x: 1040, y: 0 },
  'p1-cover-out': { x: 1360, y: 0 },
  'p1-polish': { x: 360, y: 340 },
  'p1-polished': { x: 680, y: 340 },
};

function event(runId, seq, nodeId, kind, payload = {}, attempt = 1) {
  return { runId, seq, nodeId, attempt, kind, payload };
}

const RUN_2_EVENTS = [
  event('p1-run-2', 1, 'p1-brief', 'artifact_ready', {}),
  event('p1-run-2', 2, 'p1-write', 'node_started', {}),
  event('p1-run-2', 3, 'p1-draft', 'artifact_ready', {
    artifactId: 'p1-draft-art',
    fromCache: true,
    usage: {
      promptTokens: 120,
      completionTokens: 80,
      sandboxSeconds: 0,
      modelCalls: 1,
      durationMs: 4200,
    },
  }),
  event('p1-run-2', 4, 'p1-cover', 'node_started', {}),
  event('p1-run-2', 5, 'p1-cover-out', 'artifact_ready', {
    artifactId: 'p1-cover-out-art',
    usage: {
      promptTokens: 90,
      completionTokens: 40,
      sandboxSeconds: 1,
      modelCalls: 1,
      durationMs: 6800,
    },
  }),
];

const RUN_1_EVENTS = [
  event('p1-run-1', 1, 'p1-brief', 'artifact_ready', {}),
  event('p1-run-1', 2, 'p1-write', 'node_started', {}),
  event('p1-run-1', 3, 'p1-draft', 'artifact_ready', {
    artifactId: 'p1-run1-draft-art',
    usage: {
      promptTokens: 100,
      completionTokens: 60,
      sandboxSeconds: 0,
      modelCalls: 1,
      durationMs: 3900,
    },
  }),
  event('p1-run-1', 4, 'p1-draft', 'checkpoint_waiting', { checkpointKind: 'approval' }),
];

function p1Artifacts() {
  const noteText = JSON.stringify(NOTE, null, 2);
  return [
    {
      id: 'p1-draft-art',
      runId: 'p1-run-2',
      nodeId: 'p1-draft',
      attempt: 1,
      type: 'json',
      summary: '小红书文案',
      storageUri: 'sl://local/p1-fixtures/draft.json',
      sizeBytes: Buffer.byteLength(noteText),
      origin: 'run',
      key: 'run2-draft',
    },
    {
      id: 'p1-cover-out-art',
      runId: 'p1-run-2',
      nodeId: 'p1-cover-out',
      attempt: 1,
      type: 'image',
      summary: '封面配图',
      storageUri: 'sl://local/p1-fixtures/cover.png',
      sizeBytes: PNG.length,
      origin: 'run',
      key: 'run2-cover',
    },
    {
      id: 'p1-run1-draft-art',
      runId: 'p1-run-1',
      nodeId: 'p1-draft',
      attempt: 1,
      type: 'json',
      summary: '小红书文案（待拍板）',
      storageUri: 'sl://local/p1-fixtures/draft.json',
      sizeBytes: Buffer.byteLength(noteText),
      origin: 'run',
      key: 'run1-draft',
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
    await sql`delete from runs where id = ${runId}`;
  }
  for (const graphId of GRAPHS) {
    await sql`delete from workbench_undo where workspace_id = ${WORKSPACE_ID} and graph_id = ${graphId}`;
    await sql`delete from workbench_drafts where workspace_id = ${WORKSPACE_ID} and graph_id = ${graphId}`;
    await sql`delete from workflows where workspace_id = ${WORKSPACE_ID} and graph_id = ${graphId}`;
  }
  await rm(FIXTURE_STORAGE, { recursive: true, force: true });
}

async function backupCredentials(sql) {
  try {
    await readFile(BACKUP_PATH, 'utf8');
    return false;
  } catch {
    // No backup yet: this is the first seed since the last clean.
  }
  const rows = await sql`
    select workspace_id, provider, protocol, base_url, api_key_ciphertext, default_model,
           inherit_agent, advanced_params_json, updated_at
    from provider_credentials
    where workspace_id = ${WORKSPACE_ID}
    order by provider
  `;
  await writeFile(BACKUP_PATH, JSON.stringify(rows, null, 2) + '\n', 'utf8');
  return true;
}

async function restoreCredentials(sql) {
  let raw;
  try {
    raw = await readFile(BACKUP_PATH, 'utf8');
  } catch {
    return false;
  }
  const rows = JSON.parse(raw);
  await sql`delete from provider_credentials where workspace_id = ${WORKSPACE_ID}`;
  for (const row of rows) {
    await sql`
      insert into provider_credentials
        (workspace_id, provider, protocol, base_url, api_key_ciphertext, default_model,
         inherit_agent, advanced_params_json, updated_at)
      values
        (${row.workspace_id}, ${row.provider}, ${row.protocol}, ${row.base_url},
         ${row.api_key_ciphertext}, ${row.default_model}, ${row.inherit_agent},
         ${sql.json(row.advanced_params_json ?? {})},
         ${row.updated_at ? new Date(row.updated_at) : new Date()})
    `;
  }
  await unlink(BACKUP_PATH);
  return true;
}

/**
 * Point every configured role's Base URL at the local mock provider.
 *
 * Only existing rows are updated: inserting a keyless row would make the resolver treat the
 * role as "saved without a key" and report it unready, which is the opposite of what a replay
 * needs. Agent and fast-text credentials are a prerequisite of this fixture set, same as p0.
 */
async function pointCredentialsAtMock(sql) {
  const rows = await sql`
    update provider_credentials
    set protocol = 'openai', base_url = ${MOCK_BASE_URL}, updated_at = now()
    where workspace_id = ${WORKSPACE_ID}
      and provider in ('agent', 'fast_text', 'image')
    returning provider
  `;
  return rows.map((row) => row.provider);
}

async function writeStorage() {
  await mkdir(FIXTURE_STORAGE, { recursive: true });
  await writeFile(join(FIXTURE_STORAGE, 'draft.json'), JSON.stringify(NOTE, null, 2) + '\n', 'utf8');
  await writeFile(join(FIXTURE_STORAGE, 'cover.png'), PNG);
}

async function insertWorkflow(sql, graphId, name, graph, positions, revision, updatedAt) {
  const blackboard = emptyBlackboard();
  await sql`
    insert into workflows (workspace_id, graph_id, name, created_at, updated_at)
    values (${WORKSPACE_ID}, ${graphId}, ${name}, now(), ${updatedAt})
  `;
  await sql`
    insert into workbench_drafts
      (workspace_id, graph_id, graph, blackboard, positions, revision, undo_seq, updated_at)
    values
      (${WORKSPACE_ID}, ${graphId}, ${sql.json(graph)},
       ${sql.json(blackboard)}, ${sql.json(positions)},
       ${revision}, 0, now())
  `;
  // The row the draft's `undo_seq = 0` pointer names.
  //
  // `createWorkbenchStore.save` writes this baseline for a draft it creates, because the
  // state a canvas starts in is the bottom of its undo stack. A draft inserted straight
  // into `workbench_drafts` has no such row, so the pointer names nothing: `canUndo` is
  // false (it checks for a row at `undoSeq - 1`, and `-1` never exists) and every undo is
  // refused with `nothing_to_undo`. The first edit of a session then gets no undo target at
  // all, so 顶栏「撤销」 stays disabled and Cmd+Z does nothing. Inserting the same row here
  // makes the seeded draft behave like one the server created, with the seeded graph as
  // the state the first undo restores.
  await sql`
    insert into workbench_undo
      (workspace_id, graph_id, seq, graph, blackboard, positions, revision, label, created_at)
    values
      (${WORKSPACE_ID}, ${graphId}, 0, ${sql.json(graph)},
       ${sql.json(blackboard)}, ${sql.json(positions)}, ${revision}, 'create', now())
  `;
}

async function insertRun(sql, run, graph, blackboard, createdAt, status, graphVersion) {
  await sql`
    insert into runs
      (id, workspace_id, graph_id, graph_version, graph_snapshot, blackboard_snapshot,
       start_node_ids, base_run_id, status, created_at, updated_at)
    values
      (${run}, ${WORKSPACE_ID}, ${graph.graphId}, ${graphVersion},
       ${sql.json(graph)}, ${sql.json(blackboard)},
       null, null, ${status}, ${createdAt}, ${createdAt})
  `;
}

async function insertArtifacts(sql, rows) {
  for (const row of rows) {
    await sql`
      insert into artifacts
        (id, workspace_id, run_id, node_id, attempt, input_hash, type, summary,
         storage_uri, size_bytes, manifest_uri, preview_meta, origin, created_at)
      values
        (${row.id}, ${WORKSPACE_ID}, ${row.runId}, ${row.nodeId}, ${row.attempt},
         ${inputHash(row.key)}, ${row.type}, ${row.summary}, ${row.storageUri},
         ${row.sizeBytes}, null, null, ${row.origin}, now())
    `;
  }
}

async function insertEvents(sql, events, baseTs) {
  for (const item of events) {
    await sql`
      insert into canvas_events (run_id, seq, node_id, attempt, ts, kind, payload)
      values
        (${item.runId}, ${item.seq}, ${item.nodeId}, ${item.attempt},
         ${BigInt(baseTs + item.seq * 1000)}, ${item.kind}, ${sql.json(item.payload)})
    `;
  }
}

/** Local midnight today, so the older run is always "昨天" regardless of seed time. */
function startOfToday(now) {
  return new Date(now.getFullYear(), now.getMonth(), now.getDate());
}

async function seed(sql) {
  const backedUp = await backupCredentials(sql);
  await ensureWorkspace(sql);
  await deleteFixtureRows(sql);
  const pointed = await pointCredentialsAtMock(sql);
  await writeStorage();

  const now = new Date();
  const empty = emptyBlackboard();
  const graph = p1WorkbenchGraph();

  await insertWorkflow(
    sql,
    GRAPH_ID,
    'P1 验收工作台',
    graph,
    POSITIONS,
    1,
    now,
  );

  const today = now;
  const yesterday = new Date(startOfToday(now).getTime() - 3 * 60 * 60 * 1000);

  await insertRun(sql, 'p1-run-1', graph, empty, yesterday, 'waiting_approval', 1);
  await insertEvents(sql, RUN_1_EVENTS, yesterday.getTime());

  await insertRun(sql, 'p1-run-2', graph, empty, today, 'succeeded', 1);
  await insertEvents(sql, RUN_2_EVENTS, today.getTime());
  await insertArtifacts(sql, p1Artifacts());

  return { backedUp, pointed };
}

function printSeedSummary({ backedUp, pointed }) {
  const base = 'http://127.0.0.1:5174';
  console.log('p1 fixtures seeded');
  console.log(`  database: ${DATABASE_URL}`);
  console.log(`  workspace: ${WORKSPACE_ID}`);
  console.log(`  storage:   ${FIXTURE_STORAGE}`);
  console.log('');
  console.log('Scenario:');
  console.log(`  ${GRAPH_ID.padEnd(14)} ${base}/?graph=${GRAPH_ID}`);
  console.log('');
  console.log('Fixed runs (same graphId, newest first):');
  console.log('  p1-run-2  今天 · succeeded · cache hit + usage.durationMs + 2 artifacts');
  console.log('  p1-run-1  昨天 · waiting_approval · 1 pending approval');
  console.log('');
  console.log('Prerequisites:');
  console.log('  1. Start the stack: pixi run dev-local  (open http://127.0.0.1:5174)');
  console.log('  2. Agent / fast-text credentials must already be configured (keys are preserved).');
  console.log('  3. For the replay CDP scenario, run .ux-audit/mock-provider.mjs (http://127.0.0.1:4599/v1).');
  console.log('');
  console.log(
    backedUp
      ? `  Provider credentials backed up to ${BACKUP_PATH}`
      : `  Provider credentials backup already existed at ${BACKUP_PATH} (not overwritten)`,
  );
  console.log(
    pointed.length > 0
      ? `  Base URL pointed at ${MOCK_BASE_URL} for: ${pointed.join(', ')}`
      : '  No provider_credentials rows found; the env fallback is used as-is (point it at the mock yourself).',
  );
  console.log('');
  console.log('Cleanup:');
  console.log('  node .ux-audit/p1-fixtures.mjs clean');
}

async function clean(sql) {
  await deleteFixtureRows(sql);
  const restored = await restoreCredentials(sql);
  console.log('p1 fixtures cleaned');
  console.log(`  database: ${DATABASE_URL}`);
  console.log(`  workspace: ${WORKSPACE_ID}`);
  console.log(`  storage:   ${FIXTURE_STORAGE} (removed)`);
  console.log(
    restored
      ? `  provider credentials restored from ${BACKUP_PATH}`
      : '  no credentials backup found; provider credentials left untouched',
  );
}

function usage() {
  console.log(`Usage: node .ux-audit/p1-fixtures.mjs <command>

Commands:
  seed        Create the p1-workbench workflow, p1-run-2 (today, succeeded, cache hit) and
              p1-run-1 (yesterday, waiting_approval). Also writes draft.json and cover.png
              under .secondloop/storage/p1-fixtures and points provider_credentials at
              ${MOCK_BASE_URL} after backing them up.
  clean       Remove every p1 fixture row and storage file, and restore the backed-up
              provider credentials.
  --help      Show this help.

Archived seeder: postgres-js was removed in Stage B0; zero-Docker DB is embedded PGlite at .secondloop/dev/pglite (pixi run dev-local). This script fails fast; see .ux-audit/README.md.`);
}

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
  console.error('p1 fixtures failed:', error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  await sql.end({ timeout: 5 }).catch(() => {});
}
